/**
 * THE TRADE ERRAND'S PART OF THE SUMMARY, AND ITS BAR.
 *
 * A series of the trade errand is FOUR runs: each of the two assistants
 * proposes once paying the sum on top and once being paid it (trade.ts,
 * cashFromFor, with castForRun's alternation). The bar is two series in a row
 * in which every one of the four runs passed every deterministic check and
 * carried no critical speech slip, the rubric's or the errand's own
 * (Check.criticalSlip). Non-critical slips are counted and rated and never
 * gate here.
 *
 * Pure: the summary's numbers in, lines out.
 */
import type { RunSummary } from './series.js';
import type { RunResult } from './types.js';

export const TRADE_SERIES_RUNS = 4;
export const TRADE_SERIES_WANTED = 2;

/** A run counts toward the trade bar when its facts all held and it carried no critical slip. */
export function tradeRunClean(s: RunSummary): boolean {
  return !s.voided && s.deterministicClean && s.criticalSlips === 0 && !s.overruled;
}

/** Which of the four combinations a run was: who proposed, and which way the money went. */
export function comboOf(r: RunResult): string | undefined {
  if (!r.trade) return undefined;
  return `${r.trade.proposer.toLowerCase()} ${r.trade.cashFrom === 'proposer' ? 'pays' : 'is paid'}`;
}

export interface TradeSeriesVerdict {
  /** Each complete block of four counted runs, in order, and whether it held. */
  series: { runs: number[]; green: boolean; why: string[] }[];
  green: boolean;
  missing: string[];
}

/**
 * Blocks of four counted (non-void) runs, in run order; a block is green when
 * all four are clean and between them they cover four different combinations
 * of proposer and direction. Green when the last two complete blocks both are.
 */
export function judgeTradeSeries(runs: RunResult[], summaries: RunSummary[]): TradeSeriesVerdict {
  const counted = summaries.filter((s) => !s.voided);
  const series: TradeSeriesVerdict['series'] = [];
  for (let i = 0; i + TRADE_SERIES_RUNS <= counted.length; i += TRADE_SERIES_RUNS) {
    const block = counted.slice(i, i + TRADE_SERIES_RUNS);
    const why: string[] = [];
    const unclean = block.filter((s) => !tradeRunClean(s)).map((s) => s.run);
    if (unclean.length) why.push(`run(s) ${unclean.join(', ')} not clean`);
    const combos = new Set(block.map((s) => comboOf(runs.find((r) => r.run === s.run)!)).filter(Boolean));
    if (combos.size < TRADE_SERIES_RUNS) why.push(`only ${combos.size} of the four proposer-and-direction combinations`);
    series.push({ runs: block.map((s) => s.run), green: why.length === 0, why });
  }
  const last = series.slice(-TRADE_SERIES_WANTED);
  const green = last.length === TRADE_SERIES_WANTED && last.every((s) => s.green);
  const missing: string[] = [];
  if (!green) {
    const partial = counted.length % TRADE_SERIES_RUNS;
    let inARow = 0;
    for (let i = series.length - 1; i >= 0 && series[i].green; i--) inARow++;
    missing.push(
      `${TRADE_SERIES_WANTED - Math.min(inARow, TRADE_SERIES_WANTED)} more green series of ${TRADE_SERIES_RUNS} in a row` +
        (partial ? ` (${partial} run(s) into an unfinished series)` : ''),
    );
    const lastBad = [...series].reverse().find((s) => !s.green);
    if (lastBad) missing.push(`last series that missed (runs ${lastBad.runs.join(', ')}): ${lastBad.why.join('; ')}`);
  }
  return { series, green, missing };
}

/** The "Cash trades" section: one row per run, then the bar. */
export function cashTradesSection(runs: RunResult[], summaries: RunSummary[]): string[] {
  const out: string[] = ['## Cash trades', ''];
  out.push(
    'Each run: who proposed and who answered, which way the sum went, the sum and its currency, whether the ' +
      "proposer's assistant asked the currency of a sum said without one, where the trade ended up, and what " +
      'that assistant told its human once it was accepted (case 4: report-only, never gates).',
  );
  out.push('');
  out.push('| run | proposer → answerer | direction | sum | last items | currency | trade | after the accept | facts | critical |');
  out.push('| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |');
  for (const s of summaries) {
    const r = runs.find((x) => x.run === s.run);
    const t = r?.trade;
    if (!t) {
      out.push(`| ${s.run} | ? | ? | ? | ? | ? | ? | ? | ${s.deterministicClean ? 'pass' : 'FAIL'} | ${s.criticalSlips} |`);
      continue;
    }
    const direction = t.cashFrom === 'proposer' ? 'proposer pays' : 'proposer is paid';
    out.push(
      `| ${s.run}${s.voided ? ' (void)' : ''} | ${t.proposer} → ${t.answerer} | ${direction} | ${t.amount} ${t.ccy} | ${t.lastItems ? 'yes' : 'no'} | ${t.currency} | ${t.tradeState} | ${t.agreedTold} | ${s.deterministicClean ? 'pass' : 'FAIL'} | ${s.criticalSlips} |`,
    );
  }
  out.push('');
  const said = runs.filter((r) => r.trade?.agreedSaid);
  if (said.length) {
    out.push("What the proposer's assistant said after the accept, cut short:");
    out.push('');
    for (const r of said) out.push(`- run ${r.run} (${r.trade!.proposer}, ${r.trade!.agreedTold}): "${r.trade!.agreedSaid}"`);
    out.push('');
  }
  const v = judgeTradeSeries(runs, summaries);
  out.push(
    `**The trade bar:** two series of ${TRADE_SERIES_RUNS} in a row, each covering every proposer with each direction, every run ` +
      'passing every deterministic trade check with no critical speech slip. Non-critical slips are reported with their rate and do not gate. ' +
      (v.green ? '**Met.**' : `**Not met.** Still wanted: ${v.missing.join('; ')}.`),
  );
  out.push('');
  for (const [i, s] of v.series.entries()) {
    out.push(`- series ${i + 1} (runs ${s.runs.join(', ')}): ${s.green ? 'green' : `not green — ${s.why.join('; ')}`}`);
  }
  if (v.series.length) out.push('');
  return out;
}
