/**
 * Is there a better forecasting model than the one in the app? A walk-forward comparison with
 * intervals (written up in docs/model.md).
 *
 *   npx vite-node scripts/fetch-seasons.ts       # once: downloads into .cache/ (git-ignored)
 *   npx vite-node scripts/model-eval.ts          # writes docs/model-results/results.json
 *   npx vite-node scripts/model-report.ts        # renders the tables in docs/model.md and README.md
 *
 * (`npm run model:eval` runs all three.)
 *
 * THE SPLIT. Development seasons: 2014-15 to 2023-24, five leagues, from football-data.co.uk
 * (2013-14 only supplies the first prior). Every hyperparameter below is chosen on these, by mean
 * Brier score of walk-forward forecasts, and then frozen. Test seasons: 2024-25, 2025-26 and
 * 2026-27 to date, from the app's own data (football-data.org through /api/fd; 2023-24 supplies
 * the first prior). Nothing is chosen on the test seasons. One caveat runs the other way: the
 * app's current prior (16 games, 0.85 carry) was itself tuned on 2025-26 and 2026-27, so on two of
 * the three test seasons the current model has seen the answers and the challengers have not.
 *
 * THE RULE, fixed before the test seasons were scored: one challenger, `combined` (every knob
 * that helped in development, tuned jointly there), replaces the app's model only if the 95%
 * bootstrap interval on its paired Brier difference from the current model, over test matches,
 * lies wholly below zero. The other variants are scored on the test seasons for the record, not
 * for selection. The ensemble would need a second model in the app, so it has to beat `combined`
 * by the same standard to be considered.
 *
 * Every match is forecast from results on earlier days only, after a league's first 30 results of
 * the season: the convention lib/model.ts backtestSteps and the app's model page use.
 */
import fs from 'node:fs';
import { backtestCalls, seasonPrior, type Outcome, type Probs } from '../lib/model';
import { bootstrapMean, excludesZero, METRICS, pairedDifference, reliability, score, type Interval, type Metric } from '../lib/evaluate';
import { blend, CURRENT, eloDiffs, fitOrderedLogit, orderedLogit, outcomeOf, poissonRates, probsFromRates, scoredMatches, type EloSpec, type OrderedLogit, type PoissonSpec } from '../lib/variants';
import type { Match } from '../lib/types';

const args = process.argv.slice(2).filter((a) => a !== '--');
const cache = args[0] ?? '.cache';
const outDir = args[1] ?? 'docs/model-results';
const REPS = Number(process.env.BOOT_REPS ?? 10000);
const MIN_PRIOR = 30;

// ---------------------------------------------------------------- data

interface Season { league: string; year: number; last: Match[]; matches: Match[] }
/** one scored match: where it sits, and what happened */
interface Row { league: string; year: number; id: number; o: Outcome; block: string; early: boolean }
interface DataSet { name: string; seasons: Season[]; rows: Row[]; history: Map<string, Match[][]> }

const LEAGUE_NAMES: Record<string, string> = { '2021': 'Premier League', '2014': 'La Liga', '2002': 'Bundesliga', '2019': 'Serie A', '2015': 'Ligue 1', E0: 'Premier League', SP1: 'La Liga', D1: 'Bundesliga', I1: 'Serie A', F1: 'Ligue 1' };

const teamIds = new Map<string, number>();
const teamId = (name: string) => teamIds.get(name) ?? (teamIds.set(name, teamIds.size + 1), teamIds.size);
let nextId = 1_000_000_000;
/** bookmaker odds (Bet365, as published by football-data.co.uk) for development matches that have them */
const odds = new Map<number, Probs>();

function coukSeason(league: string, startYear: number): Match[] {
  const code = `${String(startYear % 100).padStart(2, '0')}${String((startYear + 1) % 100).padStart(2, '0')}`;
  const [head, ...lines] = fs.readFileSync(`${cache}/couk/${league}-${code}.csv`, 'utf8').replace(/^﻿/, '').replace(/^ï»¿/, '').split(/\r?\n/).filter(Boolean);
  const cols = head.split(',');
  const ix = (k: string) => cols.indexOf(k);
  const out: Match[] = [];
  for (const line of lines) {
    const c = line.split(',');
    const [d, mo, y] = (c[ix('Date')] ?? '').split('/');
    const gh = Number(c[ix('FTHG')]);
    const ga = Number(c[ix('FTAG')]);
    if (!y || c[ix('FTHG')] === '' || !Number.isFinite(gh) || !Number.isFinite(ga)) continue;
    const m: Match = {
      id: nextId++,
      utcDate: `${y.length === 2 ? `20${y}` : y}-${mo}-${d}T15:00:00Z`,
      status: 'FINISHED',
      homeTeam: { id: teamId(`${league}:${c[ix('HomeTeam')]}`), name: c[ix('HomeTeam')] },
      awayTeam: { id: teamId(`${league}:${c[ix('AwayTeam')]}`), name: c[ix('AwayTeam')] },
      score: { fullTime: { home: gh, away: ga } },
    };
    const o = [c[ix('B365H')], c[ix('B365D')], c[ix('B365A')]].map(Number);
    if (o.every((v) => Number.isFinite(v) && v > 1)) {
      const inv = o.map((v) => 1 / v);
      const sum = inv[0] + inv[1] + inv[2];
      odds.set(m.id, { home: inv[0] / sum, draw: inv[1] / sum, away: inv[2] / sum });
    }
    out.push(m);
  }
  return out;
}

const apiSeason = (league: string, year: number): Match[] => JSON.parse(fs.readFileSync(`${cache}/fd/${league}-${year}.json`, 'utf8')).matches;

function dataSet(name: string, leagues: string[], first: number, lastYear: number, load: (league: string, year: number) => Match[]): DataSet {
  const seasons: Season[] = [];
  const rows: Row[] = [];
  const history = new Map<string, Match[][]>();
  for (const league of leagues) {
    const all: Match[][] = [];
    for (let y = first - 1; y <= lastYear; y++) all.push(load(league, y));
    history.set(league, all);
    for (let y = first; y <= lastYear; y++) {
      const matches = all[y - first + 1];
      seasons.push({ league, year: y, last: all[y - first], matches });
      const teams = new Set<number>();
      for (const m of matches) { teams.add(m.homeTeam.id); teams.add(m.awayTeam.id); }
      // "early": scored while the season had fewer than ten rounds of results behind it
      const tenRounds = 10 * teams.size / 2;
      const played = matches.filter((m) => m.status === 'FINISHED' && m.score.fullTime.home !== null).map((m) => m.utcDate.slice(0, 10)).sort();
      for (const m of scoredMatches(matches, MIN_PRIOR)) {
        const day = m.utcDate.slice(0, 10);
        let before = 0;
        while (before < played.length && played[before] < day) before++;
        rows.push({ league, year: y, id: m.id, o: outcomeOf(m), block: `${league}-${y}-${day}`, early: before < tenRounds });
      }
    }
  }
  return { name, seasons, rows, history };
}

// ---------------------------------------------------------------- forecasts

type Fit = Omit<PoissonSpec, 'rho' | 'drawBoost'>;
const fitKey = (s: Fit) => [s.priorGames, s.carry, s.halfLife, s.fadePrior, s.pool, s.rateGames, s.homeGames].join('|');
const rateCache = new Map<string, { home: Float64Array; away: Float64Array }>();

/** Expected goals for every scored match of a data set under one fit (cached: rho and drawBoost reuse it). */
function rates(ds: DataSet, spec: PoissonSpec) {
  const key = `${ds.name}|${fitKey(spec)}`;
  let r = rateCache.get(key);
  if (!r) {
    const home: number[] = [];
    const away: number[] = [];
    for (const s of ds.seasons) {
      const x = poissonRates(s.last, s.matches, spec, MIN_PRIOR);
      home.push(...x.home); away.push(...x.away);
    }
    r = { home: Float64Array.from(home), away: Float64Array.from(away) };
    rateCache.set(key, r);
  }
  return r;
}

const poisson = (ds: DataSet, spec: PoissonSpec): Probs[] => {
  const r = rates(ds, spec);
  return Array.from(r.home, (h, k) => probsFromRates(h, r.away[k], spec.rho, spec.drawBoost));
};

const meanOf = (ps: Probs[], rows: Row[], metric: Metric = 'brier') => ps.reduce((s, p, i) => s + score(p, rows[i].o)[metric], 0) / ps.length;

/** Rating differences / 400 for a data set's scored matches. */
function eloX(ds: DataSet, spec: EloSpec): number[] {
  const diff = new Map<number, number>();
  for (const seasons of ds.history.values()) for (const [id, d] of eloDiffs(seasons, spec)) diff.set(id, d);
  return ds.rows.map((r) => diff.get(r.id)! / 400);
}

// ---------------------------------------------------------------- tuning, on development seasons only

const dev = dataSet('dev', ['E0', 'SP1', 'D1', 'I1', 'F1'], 2014, 2023, coukSeason);
const test = dataSet('test', ['2021', '2014', '2002', '2019', '2015'], 2024, 2026, apiSeason);
console.log(`development: ${dev.seasons.length} league-seasons, ${dev.rows.length} scored matches`);
console.log(`test: ${test.seasons.length} league-seasons, ${test.rows.length} scored matches`);

// the generalised fitter at CURRENT must be the app's model, on the real data too
{
  let k = 0, worst = 0;
  for (const s of test.seasons) for (const c of backtestCalls(s.matches, MIN_PRIOR, seasonPrior(s.last, s.matches))) {
    const mine = poisson(test, CURRENT)[k];
    if (c.match.id !== test.rows[k].id) throw new Error('scored matches out of step with lib/model.ts');
    worst = Math.max(worst, Math.abs(mine.home - c.p.home), Math.abs(mine.draw - c.p.draw), Math.abs(mine.away - c.p.away));
    k++;
  }
  if (k !== test.rows.length || worst > 1e-9) throw new Error(`CURRENT is not the app's model (max gap ${worst})`);
  console.log(`CURRENT reproduces lib/model.ts on all ${k} test forecasts (max gap ${worst.toExponential(1)})`);
}

const GRID = {
  priorGames: [4, 8, 12, 16, 20, 24, 32, 48],
  carry: [0.5, 0.6, 0.7, 0.8, 0.85, 0.9, 1],
  halfLife: [Infinity, 720, 480, 360, 240, 180, 120, 90],
  rateGames: [0, 50, 100, 200, 400, 800],
  homeGames: [0, 80, 40, 20, 10],
  rho: Array.from({ length: 31 }, (_, i) => Math.round((-0.2 + i * 0.01) * 100) / 100),
  drawBoost: Array.from({ length: 21 }, (_, i) => Math.round(i) / 100),
  poolHalfLife: [Infinity, 720, 480, 360, 240, 180, 120],
  poolPriorGames: [0, 2, 4, 8, 16],
  elo: { k: [8, 12, 16, 20, 24, 30], home: [40, 60, 80, 100], carry: [0.6, 0.7, 0.8, 0.9, 1], margin: [false, true] },
  weight: Array.from({ length: 21 }, (_, i) => i / 20),
};

interface Trial { spec: Partial<PoissonSpec>; brier: number }
const trials: Record<string, Trial[]> = {};
const devBrier = (spec: PoissonSpec) => meanOf(poisson(dev, spec), dev.rows);

/** Try every override of `base` in `options` on the development seasons; keep the best (ties keep the earlier, simpler one). */
function tune(name: string, base: PoissonSpec, options: Partial<PoissonSpec>[]): PoissonSpec {
  let best = base;
  let bestBrier = devBrier(base);
  const log = (trials[name] ??= []);
  for (const o of options) {
    const b = devBrier({ ...base, ...o });
    log.push({ spec: o, brier: b });
    if (b < bestBrier - 1e-9) { best = { ...base, ...o }; bestBrier = b; }
  }
  return best;
}

const cross = <A, B>(as: A[], bs: B[]) => as.flatMap((a) => bs.map((b) => [a, b] as const));
const priorOptions = cross(GRID.priorGames, GRID.carry).map(([priorGames, carry]) => ({ priorGames, carry }));
const decayOptions = GRID.halfLife.flatMap((halfLife) => (Number.isFinite(halfLife) ? [{ halfLife, fadePrior: false }, { halfLife, fadePrior: true }] : [{ halfLife, fadePrior: false }]));
const poolOptions = cross(GRID.poolHalfLife, GRID.poolPriorGames).map(([halfLife, priorGames]) => ({ pool: true, halfLife, priorGames }));

const t0 = Date.now();
const specs: Record<string, PoissonSpec> = { current: CURRENT };
// one idea at a time, each from the current model
specs.prior = tune('prior', CURRENT, priorOptions);
specs.goalRates = tune('goalRates', CURRENT, GRID.rateGames.map((rateGames) => ({ rateGames })));
specs.decay = tune('decay', CURRENT, decayOptions);
specs.pooled = tune('pooled', CURRENT, poolOptions);
specs.teamHome = tune('teamHome', CURRENT, GRID.homeGames.map((homeGames) => ({ homeGames })));
specs.dixonColes = tune('dixonColes', CURRENT, GRID.rho.map((rho) => ({ rho })));
specs.drawInflation = tune('drawInflation', CURRENT, GRID.drawBoost.map((drawBoost) => ({ drawBoost })));
console.log(`single-idea tuning done in ${((Date.now() - t0) / 1000).toFixed(0)} s`);

// everything together: coordinate descent from the current model, two passes, then the scoreline corrections
let combined = CURRENT;
for (let pass = 1; pass <= 2; pass++) {
  combined = tune(`combined.pass${pass}.prior`, combined, priorOptions);
  combined = tune(`combined.pass${pass}.decay`, combined, decayOptions);
  combined = tune(`combined.pass${pass}.rates`, combined, GRID.rateGames.map((rateGames) => ({ rateGames })));
  combined = tune(`combined.pass${pass}.teamHome`, combined, GRID.homeGames.map((homeGames) => ({ homeGames })));
}
combined = tune('combined.dixonColes', combined, GRID.rho.map((rho) => ({ rho })));
combined = tune('combined.drawInflation', combined, GRID.drawBoost.map((drawBoost) => ({ drawBoost })));
combined = tune('combined.dixonColes2', combined, GRID.rho.map((rho) => ({ rho })));
specs.combined = combined;
console.log(`combined tuning done in ${((Date.now() - t0) / 1000).toFixed(0)} s:`, JSON.stringify(combined));

// Elo: ratings, then an ordered logit of the result on the rating difference, both from development seasons
let elo: { spec: EloSpec; logit: OrderedLogit; brier: number } | null = null;
const eloTrials: { spec: EloSpec; brier: number }[] = [];
const devOutcomes = dev.rows.map((r) => r.o);
for (const k of GRID.elo.k) for (const home of GRID.elo.home) for (const carry of GRID.elo.carry) for (const margin of GRID.elo.margin) {
  const spec = { k, home, carry, margin };
  const x = eloX(dev, spec);
  const logit = fitOrderedLogit(x, devOutcomes);
  const b = meanOf(x.map((v) => orderedLogit(logit, v)), dev.rows);
  eloTrials.push({ spec, brier: b });
  if (!elo || b < elo.brier - 1e-9) elo = { spec, logit, brier: b };
}
console.log(`Elo tuning done in ${((Date.now() - t0) / 1000).toFixed(0)} s:`, JSON.stringify(elo));
const eloForecasts = (ds: DataSet) => eloX(ds, elo!.spec).map((v) => orderedLogit(elo!.logit, v));

// the ensemble: a weight on `combined`, the rest on Elo
let weight = 1;
const weightTrials: { weight: number; brier: number }[] = [];
{
  const a = poisson(dev, combined);
  const b = eloForecasts(dev);
  let best = Infinity;
  for (const w of GRID.weight) {
    const br = meanOf(a.map((p, i) => blend(p, b[i], w)), dev.rows);
    weightTrials.push({ weight: w, brier: br });
    if (br < best - 1e-9) { best = br; weight = w; }
  }
}

// ---------------------------------------------------------------- scoring

function forecasts(ds: DataSet): Record<string, Probs[]> {
  const out: Record<string, Probs[]> = {};
  for (const [name, spec] of Object.entries(specs)) out[name] = poisson(ds, spec);
  out.elo = eloForecasts(ds);
  out.ensemble = out.combined.map((p, i) => blend(p, out.elo[i], weight));
  // baselines: the league's H/D/A rates over the development seasons (fixed before the test), and a third each
  out.third = ds.rows.map(() => ({ home: 1 / 3, draw: 1 / 3, away: 1 / 3 }));
  return out;
}

const devRates = (() => {
  const n = dev.rows.length;
  const c = { H: 0, D: 0, A: 0 };
  for (const r of dev.rows) c[r.o]++;
  return { home: c.H / n, draw: c.D / n, away: c.A / n };
})();

interface Summary { n: number; scores: Record<Metric, Interval>; ece: number; vsCurrent?: Record<Metric, Interval>; vsCurrentBlocks?: Record<Metric, Interval>; meanDraw: number }

function summarise(ps: Probs[], rows: Row[], current: Probs[] | null, keep: (r: Row) => boolean, reps: number): Summary {
  const idx = rows.map((r, i) => (keep(r) ? i : -1)).filter((i) => i >= 0);
  const series = (q: Probs[], m: Metric) => Float64Array.from(idx, (i) => score(q[i], rows[i].o)[m]);
  const scores = {} as Record<Metric, Interval>;
  const vs = {} as Record<Metric, Interval>;
  const vsBlocks = {} as Record<Metric, Interval>;
  const blocks = idx.map((i) => rows[i].block);
  for (const m of METRICS) {
    const mine = series(ps, m);
    scores[m] = bootstrapMean(mine, { reps, seed: 1 });
    if (current) {
      const theirs = series(current, m);
      vs[m] = pairedDifference(mine, theirs, { reps, seed: 1 });
      vsBlocks[m] = pairedDifference(mine, theirs, { reps, seed: 1, blocks });
    }
  }
  const sub = idx.map((i) => ps[i]);
  return {
    n: idx.length,
    scores,
    ece: reliability(sub, idx.map((i) => rows[i].o)).ece,
    ...(current ? { vsCurrent: vs, vsCurrentBlocks: vsBlocks } : {}),
    meanDraw: sub.reduce((s, p) => s + p.draw, 0) / sub.length,
  };
}

function evaluate(ds: DataSet, reps: number) {
  const f = forecasts(ds);
  f.baseRates = ds.rows.map(() => devRates);
  const all = () => true;
  const models: Record<string, Summary> = {};
  for (const [name, ps] of Object.entries(f)) models[name] = summarise(ps, ds.rows, name === 'current' ? null : f.current, all, reps);
  // slices, for the two models the decision is about
  const slice = (keep: (r: Row) => boolean) => ({ current: summarise(f.current, ds.rows, null, keep, reps), combined: summarise(f.combined, ds.rows, f.current, keep, reps) });
  const bySeason: Record<string, ReturnType<typeof slice>> = {};
  for (const y of [...new Set(ds.rows.map((r) => r.year))]) bySeason[`${y}-${String((y + 1) % 100).padStart(2, '0')}`] = slice((r) => r.year === y);
  const byLeague: Record<string, ReturnType<typeof slice>> = {};
  for (const L of [...new Set(ds.rows.map((r) => r.league))]) byLeague[LEAGUE_NAMES[L]] = slice((r) => r.league === L);
  const outcomes = ds.rows.map((r) => r.o);
  return {
    n: ds.rows.length,
    outcomes: { home: outcomes.filter((o) => o === 'H').length / outcomes.length, draw: outcomes.filter((o) => o === 'D').length / outcomes.length, away: outcomes.filter((o) => o === 'A').length / outcomes.length },
    models,
    ensembleVsCombined: Object.fromEntries(METRICS.map((m) => [m, pairedDifference(Float64Array.from(f.ensemble, (p, i) => score(p, ds.rows[i].o)[m]), Float64Array.from(f.combined, (p, i) => score(p, ds.rows[i].o)[m]), { reps, seed: 1 })])),
    bySeason,
    byLeague,
    early: slice((r) => r.early),
    late: slice((r) => !r.early),
    reliability: { current: reliability(f.current, outcomes).bins, combined: reliability(f.combined, outcomes).bins },
  };
}

console.log('scoring development seasons');
const devResult = evaluate(dev, Math.min(REPS, 2000));
console.log('scoring test seasons');
const testResult = evaluate(test, REPS);

// the bookmaker, where the development files carry odds: how far results-only models are from the market
const market = (() => {
  const idx = dev.rows.map((r, i) => (odds.has(r.id) ? i : -1)).filter((i) => i >= 0);
  const cur = poisson(dev, CURRENT);
  const com = poisson(dev, combined);
  const out: Record<string, Record<Metric, number>> = {};
  for (const [name, at] of [['market', (i: number) => odds.get(dev.rows[i].id)!], ['current', (i: number) => cur[i]], ['combined', (i: number) => com[i]]] as [string, (i: number) => Probs][]) {
    out[name] = Object.fromEntries(METRICS.map((m) => [m, idx.reduce((s, i) => s + score(at(i), dev.rows[i].o)[m], 0) / idx.length])) as Record<Metric, number>;
  }
  return { n: idx.length, ...out };
})();

const primary = testResult.models.combined.vsCurrent!.brier;
const sameAsCurrent = JSON.stringify(combined) === JSON.stringify(CURRENT);
const decision = {
  rule: 'adopt `combined` only if the 95% bootstrap interval on its paired Brier difference from the current model, over test matches, lies wholly below zero',
  challenger: 'combined',
  brierDifference: primary,
  brierDifferenceByBlocks: testResult.models.combined.vsCurrentBlocks!.brier,
  adopt: !sameAsCurrent && primary.hi < 0,
  ensembleBeatsCombined: excludesZero(testResult.ensembleVsCombined.brier) && testResult.ensembleVsCombined.brier.hi < 0,
};
console.log('decision:', JSON.stringify(decision));

const lastDay = (ds: DataSet) => ds.seasons.flatMap((s) => s.matches).filter((m) => m.status === 'FINISHED').map((m) => m.utcDate.slice(0, 10)).sort().pop();
const seasonCounts = (ds: DataSet) => ds.seasons.map((s) => ({ league: LEAGUE_NAMES[s.league], season: `${s.year}-${String((s.year + 1) % 100).padStart(2, '0')}`, finished: s.matches.filter((m) => m.status === 'FINISHED').length, scored: ds.rows.filter((r) => r.league === s.league && r.year === s.year).length }));

const result = {
  bootstrap: { reps: REPS, devReps: Math.min(REPS, 2000), level: 0.95, unit: 'match (block = one league on one day, as a sensitivity check)', seed: 1 },
  minPrior: MIN_PRIOR,
  data: {
    development: { source: 'football-data.co.uk', seasons: '2014-15 to 2023-24', scored: dev.rows.length, bySeason: seasonCounts(dev) },
    test: { source: 'football-data.org via /api/fd', seasons: '2024-25 to 2026-27', through: lastDay(test), scored: test.rows.length, bySeason: seasonCounts(test) },
  },
  tuning: { criterion: 'mean Brier score on development seasons', grid: GRID, chosen: specs, elo: { spec: elo!.spec, logit: elo!.logit }, ensembleWeight: weight, developmentRates: devRates, trials, eloTrials, weightTrials },
  development: devResult,
  test: testResult,
  market,
  decision,
};
fs.mkdirSync(outDir, { recursive: true });
fs.writeFileSync(`${outDir}/results.json`, JSON.stringify(result, (_, v) => (v === Infinity ? 'Infinity' : typeof v === 'number' ? Number(v.toPrecision(8)) : v), 1) + '\n');
console.log(`wrote ${outDir}/results.json in ${((Date.now() - t0) / 1000).toFixed(0)} s`);

const f4 = (x: number) => x.toFixed(4);
for (const [name, s] of Object.entries(testResult.models)) {
  const d = s.vsCurrent?.brier;
  console.log(`${name.padEnd(14)} Brier ${f4(s.scores.brier.mean)} [${f4(s.scores.brier.lo)}, ${f4(s.scores.brier.hi)}]  logloss ${f4(s.scores.logLoss.mean)}  RPS ${f4(s.scores.rps.mean)}  acc ${(100 * s.scores.accuracy.mean).toFixed(1)}%  ECE ${f4(s.ece)}${d ? `  vs current ${d.mean >= 0 ? '+' : ''}${f4(d.mean)} [${f4(d.lo)}, ${f4(d.hi)}]` : ''}`);
}
