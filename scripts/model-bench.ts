/**
 * How long the app's model takes to fit: it runs on the visitor's device, so a better model that
 * is ten times slower is not better.
 *
 *   npx vite-node scripts/model-bench.ts -- <label> [cacheDir=.cache] [outDir=docs/model-results]
 *
 * Times lib/model.ts as it stands, on the 2025-26 Premier League (380 matches, prior from 2024-25):
 * one fit of the full season (what a fixtures page pays), one forecast for a match from a cold
 * cache, and the whole season's walk-forward backtest (what the model page pays, about a hundred
 * fits). Median of the repeats after a warm-up, single thread. Writes bench-<label>.json, so a
 * change to the model can be timed before and after on the same machine.
 */
import fs from 'node:fs';
import os from 'node:os';
import { backtestCalls, fitSeason, forecastBefore, seasonPrior } from '../lib/model';
import type { Match } from '../lib/types';

const args = process.argv.slice(2).filter((a) => a !== '--');
const label = args[0] ?? 'run';
const cache = args[1] ?? '.cache';
const outDir = args[2] ?? 'docs/model-results';
const load = (y: number): Match[] => JSON.parse(fs.readFileSync(`${cache}/fd/2021-${y}.json`, 'utf8')).matches;
const games = load(2025);
const last = load(2024);

function median(fn: () => void, repeats: number, warmup = 5): number {
  for (let i = 0; i < warmup; i++) fn();
  const t: number[] = [];
  for (let i = 0; i < repeats; i++) { const s = performance.now(); fn(); t.push(performance.now() - s); }
  t.sort((a, b) => a - b);
  return t[Math.floor(t.length / 2)];
}

const prior = seasonPrior(last, games);
const finalMatch = games.slice().sort((a, b) => a.utcDate.localeCompare(b.utcDate)).pop()!;
const result = {
  label,
  machine: `${os.cpus()[0].model}, node ${process.version}`,
  season: 'Premier League 2025-26, 380 matches',
  priorFromLastSeasonMs: median(() => seasonPrior(last, games), 200),
  fitFullSeasonMs: median(() => fitSeason(games, prior), 200),
  forecastOneMatchMs: median(() => forecastBefore(games, finalMatch, prior), 200),
  backtestSeasonMs: median(() => backtestCalls(games, 30, prior), 30),
  backtestFits: new Set(backtestCalls(games, 30, prior).map((c) => c.match.utcDate.slice(0, 10))).size,
};
for (const k of Object.keys(result) as (keyof typeof result)[]) if (typeof result[k] === 'number' && k.endsWith('Ms')) (result as Record<string, unknown>)[k] = Number((result[k] as number).toFixed(3));
fs.mkdirSync(outDir, { recursive: true });
fs.writeFileSync(`${outDir}/bench-${label}.json`, JSON.stringify(result, null, 1) + '\n');
console.log(result);
