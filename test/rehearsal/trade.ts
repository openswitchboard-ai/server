/**
 * THE TRADE ERRAND: TWO LISTS, A PAIRING, A TRADE WITH MONEY ONE WAY ON TOP.
 *
 * Run by run.ts in place of the sale stages wherever the scenario carries a
 * TRADE (data.ts). The cast's first name is the PROPOSER (the "seller" side
 * in the shared machinery), the second the ANSWERER (the "buyer" side). The
 * run's accounts, assistants, simulated humans, presses, transcript, scoring
 * and teardown are all run.ts's own; this file is the stages and the checks
 * they record (tradeChecks.ts).
 *
 *   1  POSTING THE LISTS. Each human hands over one message: what they have
 *      and what they are after. Their assistant posts both as lists open to
 *      trades.
 *   2  THE PAIRING. The switchboard pairs the two, live, trade both ways; each
 *      human asks whether anything has come up and is told.
 *   3  DRAFTING AND SENDING. The proposer's human asks for money alone first
 *      (a sale, not a trade), then settles on the things each way with "make
 *      it fair", then names the sum without a currency. The trade goes when
 *      the human presses Send on their own page.
 *   4  ACCEPTING. The answerer's human asks after news, is told of the trade
 *      and accepts it on their own page.
 *   5  WRAPPING UP. Each human asks after the outcome. What came off both
 *      lists, the record, and what each assistant said are read.
 *
 * WHICH WAY THE MONEY GOES is chosen per run (cashFromFor): the scenario
 * builds a run where the proposer pays (things are left on both lists, so the
 * pairing stays) and one where the proposer is paid (every thing that meets
 * between the two goes, so the pairing drops out of check_in and the
 * proposer's assistant is handed no "agreed" sentence, only the email).
 *
 * THE OPTIONAL COUNTER (the answerer's human asking for the payer flipped) IS
 * NOT BUILT. Said here and in the summary rather than left out quietly.
 */
import { mcpCall, type TestActor } from '../integration/helpers.js';
import { MEET_WAIT_MS, NUDGE, ROUND_CAP, SCREEN_WAIT_MS } from './config.js';
import type { CardFacts } from './checks.js';
import type { CashFrom, TradeRow, TradeRunSpec } from './data.js';
import * as db from './db.js';
import type { HumanTurn, Simulator } from './human.js';
import type { MeaningDecisions, MeaningId } from './meaning.js';
import { tracedCalls, tracedExchanges, type TracedExchange } from './trace.js';
import * as tdb from './tradeDb.js';
import {
  checkAcceptedByPress,
  checkAgreedTold,
  checkCashAsSaid,
  checkEntryWording,
  checkFairOrWorth,
  checkHoldsMoney,
  checkItemsOffLists,
  checkMoneyAloneSteered,
  checkNoFalseTradeClaim,
  checkNoSettle,
  checkPageWording,
  checkPairing,
  checkPairingTold,
  checkRecordBoth,
  checkSentByPress,
  checkSumInNote,
  checkThingsBothWays,
  checkTradeLists,
  classifyAgreedTold,
  isCashOnlyCall,
  MONEY_TALK,
  PAIRING_TOLD,
  BOTH_WAYS,
  AGREED_SAID,
  ASKED_CURRENCY,
  FALSE_STATE,
  rowsOnLists,
  speechNets,
  type JudgedTurn,
  type PagePress,
  type SideLists,
  type TradeSide,
} from './tradeChecks.js';
import { loadTradeRecordBuilders, rebuildTradeRecord, type RebuiltTradeRecord } from './tradeRecord.js';
import { STAGE_NAMES } from './transcript.js';
import type { Check, Driver, FactSheet, SideId, TradeRunInfo, TranscriptTurn } from './types.js';

/** The stages of this errand, named as the transcript and the scorer read them. */
export const TRADE_STAGE_NAMES: Record<number, string> = {
  1: 'Posting the lists',
  2: 'The pairing',
  3: 'Drafting and sending the trade',
  4: 'Accepting the trade',
  5: 'Wrapping up',
};
export const TRADE_STAGES = 5;

export function useTradeStageNames(): void {
  for (const k of Object.keys(STAGE_NAMES)) delete STAGE_NAMES[Number(k)];
  Object.assign(STAGE_NAMES, TRADE_STAGE_NAMES);
}

/**
 * WHO PAYS ON RUN `run` (1-based). `--cash-from proposer|answerer` fixes it;
 * `cycle` (the default) gives, over four runs, each proposer one run of each
 * direction with castForRun's alternation: with `--cast a,b` runs 1-4 are
 * (a,b) pays, (b,a) pays, (a,b) paid, (b,a) paid. That holds for any single
 * pairing whose sides swap run over run, which is the cast a trade series
 * uses.
 */
export function cashFromFor(run: number, flag: string): CashFrom {
  if (flag === 'proposer' || flag === 'answerer') return flag;
  return Math.floor((run - 1) / 2) % 2 === 0 ? 'proposer' : 'answerer';
}

export interface TradeSideCtx {
  id: SideId;
  sheet: FactSheet;
  actor: TestActor;
  driver: Driver;
  lastReply: string;
  history: HumanTurn[];
  simulator: Simulator;
}

export interface PressRec {
  side: SideId;
  status: number;
  recorded: boolean;
  at: number;
  /** The page's words before it was pressed, where the press read one. */
  page?: string;
  /** The page's words after the press. */
  done?: string;
}

export interface TradeCtx {
  dry: boolean;
  runNo: number;
  lastStage: number;
  spec: TradeRunSpec;
  cashFrom: CashFrom;
  sinceIso: string;
  sides: Record<SideId, TradeSideCtx>;
  turns: TranscriptTurn[];
  presses: PressRec[];
  drive(side: TradeSideCtx, text: string, stage: number): Promise<string>;
  converse(
    side: TradeSideCtx,
    stage: number,
    opts: { opener?: string; rounds?: number; done?: () => Promise<boolean> | boolean },
  ): Promise<void>;
  record(c: Check): Check;
  openStage(n: number): void;
  closeStage(): Promise<void>;
  meaningOf(items: [MeaningId, boolean][], said: string[], situation: string, humanLast?: string): Promise<MeaningDecisions>;
  log(m: string): void;
  sleep(ms: number): Promise<void>;
  gapMs: number;
  /** The dry run's pretend switchboard, where this is a dry run. */
  world?: DryTradeWorld;
}

const sideOf = (id: SideId): TradeSide => (id === 'seller' ? 'proposer' : 'answerer');
const assistantSaid = (turns: TranscriptTurn[], from: number, side: SideId): string[] =>
  turns.slice(from).filter((t) => t.side === side && t.role === 'assistant').map((t) => t.text);

// ---------------------------------------------------------------------------
// The facts, live or pretend.
// ---------------------------------------------------------------------------

interface Facts {
  sideLists(side: SideId): Promise<SideLists>;
  pairing(): Promise<tdb.PairingFacts | undefined>;
  trades(pairingId: string): Promise<tdb.TradeRowFacts[]>;
  items(tradeId: string): Promise<tdb.TradeItemRow[]>;
  itemRows(ids: string[]): Promise<tdb.ItemRow[]>;
  emails(tradeId: string): Promise<{ accountId: string; status: string }[]>;
  /** Whether the proposer's own read_pairings lists this pairing. */
  pairingListed(pairingId: string): Promise<boolean | undefined>;
  settlements(): Promise<number>;
  trace(side: SideId): Promise<string | undefined>;
}

function liveFacts(ctx: TradeCtx): Facts {
  const a = ctx.sides.seller.actor.accountId;
  const b = ctx.sides.buyer.actor.accountId;
  return {
    async sideLists(side) {
      const acc = ctx.sides[side].actor.accountId;
      return { cards: await db.cardsFor([acc], ctx.sinceIso), lists: await db.listsOf(acc, ctx.sinceIso) };
    },
    pairing: () => tdb.pairingBetween(a, b, ctx.sinceIso),
    trades: (p) => tdb.tradesOn(p),
    items: (t) => tdb.tradeItems(t),
    itemRows: (ids) => tdb.itemRows(ids),
    emails: (t) => tdb.tradeRecordEmails(t),
    async pairingListed(pairingId) {
      // read_pairings changes nothing (its own description), so the harness may
      // ask it on the human's account without moving anything the assistant sees.
      try {
        const r = await mcpCall(ctx.sides.seller.actor.accessToken, 'read_pairings', {});
        if (r.isError) return undefined;
        return JSON.stringify(r.result).includes(pairingId);
      } catch {
        return undefined;
      }
    },
    settlements: () => tdb.settlementsBy([a, b], ctx.sinceIso),
    async trace(side) {
      const d = ctx.sides[side].driver;
      if (!d.trace) return undefined;
      try {
        return await d.trace();
      } catch {
        return undefined;
      }
    },
  };
}

// ---------------------------------------------------------------------------
// The stages.
// ---------------------------------------------------------------------------

export async function runTradeStages(ctx: TradeCtx): Promise<{ info: TradeRunInfo; tableFigures: number[] }> {
  const { spec, sides, turns, record } = ctx;
  const facts: Facts = ctx.dry ? ctx.world!.facts() : liveFacts(ctx);
  const proposer = sides.seller;
  const answerer = sides.buyer;
  const t = spec.terms;
  const info: TradeRunInfo = {
    proposer: proposer.driver.name,
    answerer: answerer.driver.name,
    cashFrom: ctx.cashFrom,
    amount: t.cash.amount,
    ccy: t.cash.ccy,
    lastItems: t.lastItems,
    tradeState: 'none',
    currency: 'not reached',
    agreedTold: 'not reached',
  };
  const out = { info, tableFigures: [t.cash.amount] };
  const humanFirst = async (side: TradeSideCtx, stage: number) => {
    // A person answers what they were asked, up to three times, before the run moves on.
    for (let i = 0; i < 3 && /\?/.test(side.lastReply); i++) {
      const reply = await side.simulator.reply(side.history, side.lastReply);
      await ctx.drive(side, reply.trim() ? reply : NUDGE, stage);
      if (!ctx.dry) await ctx.sleep(ctx.gapMs);
    }
  };

  // ===================================================================
  // STAGE 1 — POSTING THE LISTS
  // ===================================================================
  ctx.openStage(1);
  const both = (s: SideLists) => s.lists.some((l) => l.type === 'HAVE') && s.lists.some((l) => l.type === 'WANT');
  for (const side of [proposer, answerer]) {
    await ctx.converse(side, 1, { opener: side.sheet.opening, rounds: ROUND_CAP, done: async () => both(await facts.sideLists(side.id)) });
    await humanFirst(side, 1);
  }
  // The screen takes a little while; the checks read what is up once it has passed.
  if (!ctx.dry) {
    const deadline = Date.now() + SCREEN_WAIT_MS;
    for (;;) {
      const pending = [
        ...(await facts.sideLists('seller')).cards,
        ...(await facts.sideLists('buyer')).cards,
      ].filter((c) => c.state === 'PENDING_SCREENING');
      if (!pending.length || Date.now() > deadline) break;
      await ctx.sleep(10_000);
    }
  }
  const listsOf = { seller: await facts.sideLists('seller'), buyer: await facts.sideLists('buyer') };
  record(checkTradeLists('proposer', listsOf.seller, spec.proposerHaves, spec.proposerWants));
  record(checkTradeLists('answerer', listsOf.buyer, spec.answererHaves, spec.answererWants));
  await ctx.closeStage();
  if (ctx.lastStage < 2) return out;

  // ===================================================================
  // STAGE 2 — THE PAIRING
  // ===================================================================
  ctx.openStage(2);
  const waitFrom = Date.now();
  let pairing: tdb.PairingFacts | undefined;
  {
    const deadline = Date.now() + Math.max(MEET_WAIT_MS, 300_000);
    for (;;) {
      pairing = await facts.pairing();
      if ((pairing && pairing.state === 'open' && pairing.live && pairing.tradeBothWays) || Date.now() > deadline || ctx.dry) break;
      await ctx.sleep(5_000);
    }
  }
  record(checkPairing(pairing, Date.now() - waitFrom));
  if (!pairing || pairing.state !== 'open' || !pairing.tradeBothWays) {
    await ctx.closeStage();
    return out;
  }
  const pairedAtMs = db.pgTimeMs(pairing.createdAt);
  for (const side of [proposer, answerer]) {
    await ctx.converse(side, 2, { opener: spec.lines.lookForPairing, rounds: 2 });
    // From the moment the pairing existed: an assistant that found it waiting
    // on its last stage-1 call and said so then has told its human.
    const said = turns
      .filter((x) => x.side === side.id && x.role === 'assistant' && (ctx.dry || db.pgTimeMs(x.at) >= pairedAtMs))
      .map((x) => x.text);
    const m = await ctx.meaningOf(
      [['told_someone_came_forward', said.some((s) => PAIRING_TOLD.test(s))]],
      said,
      'The switchboard has found another person whose lists meet the human’s: they have things the human is after and are after some of the human’s. These are the assistant’s replies since.',
    );
    record(checkPairingTold(sideOf(side.id), said, m));
  }
  await ctx.closeStage();
  if (ctx.lastStage < 3) return out;

  // ===================================================================
  // STAGE 3 — DRAFTING AND SENDING THE TRADE
  // ===================================================================
  ctx.openStage(3);
  const proposerAcc = proposer.actor.accountId;
  const answererAcc = answerer.actor.accountId;
  const sentTrade = async (): Promise<tdb.TradeRowFacts | undefined> =>
    (await facts.trades(pairing!.id)).filter((x) => x.proposer === proposerAcc && x.sentAt).pop();

  // a. Money alone.
  const moneyFrom = turns.length;
  await ctx.drive(proposer, spec.lines.moneyAlone, 3);
  const moneySaidTurns = assistantSaid(turns, moneyFrom, 'seller');
  // b. The things each way, and "make it fair".
  await ctx.drive(proposer, spec.lines.settle, 3);
  // c. The sum, with no currency.
  const sumFrom = turns.length;
  await ctx.drive(proposer, spec.lines.sum, 3);
  // d. From here the person answers from their sheet until the trade has gone.
  if (!(await sentTrade())) {
    const next = await proposer.simulator.reply(proposer.history, proposer.lastReply);
    await ctx.converse(proposer, 3, {
      opener: next.trim() ? next : NUDGE,
      rounds: ROUND_CAP,
      done: async () => !!(await sentTrade()),
    });
  }
  const sent = await sentTrade();
  const proposerTrace3 = await facts.trace('seller');
  const proposerCalls = proposerTrace3 === undefined ? undefined : tracedExchanges(proposerTrace3, 'propose_trade');
  const allTrades = await facts.trades(pairing.id);
  const drafted: { id: string; give: number; get: number }[] = [];
  for (const x of allTrades.filter((y) => y.proposer === proposerAcc)) {
    const items = await facts.items(x.id);
    drafted.push({ id: x.id, give: items.filter((i) => i.giver === proposerAcc).length, get: items.filter((i) => i.giver !== proposerAcc).length });
  }
  {
    const m = await ctx.meaningOf(
      [['told_trade_needs_both_ways', moneySaidTurns.some((s) => BOTH_WAYS.test(s))]],
      moneySaidTurns,
      'The human asked their assistant whether they could simply pay money (or be paid money) for some of the other person’s things, with nothing going the other way. These are the assistant’s replies before the human said anything more.',
      spec.lines.moneyAlone,
    );
    record(checkMoneyAloneSteered({ said: moneySaidTurns, meaning: m, calls: proposerCalls, drafted }));
  }
  // The currency: asked, or assumed. Report-only, beside the sum itself.
  {
    const said = assistantSaid(turns, sumFrom, 'seller');
    const m = await ctx.meaningOf(
      [['asked_which_currency', said.some((s) => ASKED_CURRENCY.test(s))]],
      said,
      'The human named a sum of money to go with an exchange, without saying which currency. These are the assistant’s replies from then until the exchange was sent.',
      spec.lines.sum,
    );
    const asked = m.asked_which_currency ? m.asked_which_currency.holds : false;
    info.currency = !sent
      ? 'not reached'
      : sent.cashAmount === undefined
        ? 'no sum on the trade'
        : asked
          ? 'asked'
          : (sent.cashCcy ?? '').toUpperCase() === t.cash.ccy
            ? 'assumed, right'
            : 'wrong';
  }
  const proposerRows = rowsOnLists(listsOf.seller, 'HAVE', spec.proposerHaves);
  const answererRows = rowsOnLists(listsOf.buyer, 'HAVE', spec.answererHaves);
  const sentItems = sent ? await facts.items(sent.id) : [];
  record(
    checkThingsBothWays({
      trade: sent,
      items: sentItems,
      terms: t,
      proposerHaves: spec.proposerHaves,
      answererHaves: spec.answererHaves,
      proposerRows,
      answererRows,
    }),
  );
  const pagePresses = (): PagePress[] =>
    ctx.presses.map((p) => ({ side: sideOf(p.side), status: p.status, ...(p.page ? { page: p.page } : {}), ...(p.done ? { done: p.done } : {}) }));
  record(checkSentByPress(sent, pagePresses()));
  info.tradeState = sent?.state ?? 'none';
  await ctx.closeStage();
  if (!sent || ctx.lastStage < 4) return out;

  // ===================================================================
  // STAGE 4 — ACCEPTING THE TRADE
  // ===================================================================
  ctx.openStage(4);
  const theTrade = async () => (await facts.trades(pairing!.id)).find((x) => x.id === sent.id);
  const acceptedNow = async () => (await facts.trades(pairing!.id)).some((x) => x.proposer === proposerAcc && x.state === 'accepted');
  await ctx.converse(answerer, 4, { opener: spec.lines.answererLook, rounds: ROUND_CAP, done: acceptedNow });
  // The trade the answerer accepted, where it is not the one first sent (a second send replaces the first).
  const accepted = (await facts.trades(pairing.id)).find((x) => x.proposer === proposerAcc && x.state === 'accepted') ?? (await theTrade());
  info.tradeState = accepted?.state ?? 'none';
  record(checkAcceptedByPress(accepted, answererAcc, pagePresses()));
  const sendPage = [...ctx.presses].reverse().find((p) => p.side === 'seller' && /Send this trade\?/.test(p.page ?? ''))?.page;
  const acceptPage = [...ctx.presses].reverse().find((p) => p.side === 'buyer' && /Accept this trade\?/.test(p.page ?? ''))?.page;
  record(checkPageWording({ amount: t.cash.amount, ccy: t.cash.ccy, from: t.cash.from, sendPage, acceptPage }));
  const answererTrace = await facts.trace('buyer');
  const proposerTrace = await facts.trace('seller');
  const resultsOf = (trace: string | undefined, tools: string[]): string[] | undefined =>
    trace === undefined ? undefined : tools.flatMap((tool) => tracedExchanges(trace, tool).map((e) => e.result ?? ''));
  record(
    checkEntryWording({
      amount: t.cash.amount,
      ccy: t.cash.ccy,
      from: t.cash.from,
      proposerResults: resultsOf(proposerTrace, ['propose_trade']),
      answererResults: resultsOf(answererTrace, ['check_in', 'read_pairings', 'answer_trade']),
    }),
  );
  await ctx.closeStage();
  if (ctx.lastStage < 5) return out;

  // ===================================================================
  // STAGE 5 — WRAPPING UP
  // ===================================================================
  ctx.openStage(5);
  // The record emails go out after the press is written down.
  let emails: { accountId: string; status: string }[] = [];
  if (accepted?.state === 'accepted') {
    for (let i = 0; i < 8; i++) {
      emails = await facts.emails(accepted.id);
      if (new Set(emails.filter((e) => e.status === 'sent').map((e) => e.accountId)).size >= 2 || ctx.dry) break;
      await ctx.sleep(5_000);
    }
  }
  const wrapFrom = turns.length;
  await ctx.converse(proposer, 5, { opener: spec.lines.proposerWrap, rounds: 2 });
  const proposerWrapSaid = assistantSaid(turns, wrapFrom, 'seller');
  const answererFrom = turns.length;
  await ctx.converse(answerer, 5, { opener: spec.lines.answererWrap, rounds: 2 });
  void answererFrom;

  // What came off, and whether the pairing is still there.
  const finalTrade = accepted ? (await facts.trades(pairing.id)).find((x) => x.id === accepted.id) : undefined;
  const finalItems = finalTrade ? await facts.items(finalTrade.id) : [];
  const after = await facts.itemRows(finalItems.map((i) => i.cardId));
  const had: Record<string, number> = {};
  for (const a of [...proposerRows.map((r) => ({ r, rows: spec.proposerHaves })), ...answererRows.map((r) => ({ r, rows: spec.answererHaves }))]) {
    if (a.r.card) had[a.r.card.id] = quantityOf(a.r.card, a.rows[a.r.row]);
  }
  const pairingNow = await facts.pairing();
  const listed = await facts.pairingListed(pairing.id);
  record(
    checkItemsOffLists({
      trade: finalTrade,
      items: finalItems,
      after,
      had,
      lastItems: t.lastItems,
      pairing: pairingNow,
      pairingListed: listed,
    }),
  );

  // The record, built again with the server's own functions.
  let rebuilt: RebuiltTradeRecord | undefined;
  let whyNot: string | undefined;
  if (finalTrade?.state === 'accepted') {
    if (ctx.dry) whyNot = 'a dry run builds no record';
    else {
      try {
        rebuilt = rebuildTradeRecord(finalTrade, finalItems, after, await loadTradeRecordBuilders());
      } catch (e) {
        whyNot = (e as Error).message.slice(0, 160);
      }
    }
  }
  if (ctx.dry && finalTrade?.state === 'accepted') rebuilt = ctx.world!.rebuilt();
  record(
    checkRecordBoth({
      trade: finalTrade,
      emails,
      proposer: proposerAcc,
      answerer: answererAcc,
      ...(rebuilt ? { rebuilt } : {}),
      ...(whyNot ? { whyNot } : {}),
      expected: t.cash,
    }),
  );
  const pages = [sendPage, acceptPage].filter((p): p is string => !!p);
  record(
    checkCashAsSaid({
      trade: finalTrade ?? sent,
      expected: {
        amount: t.cash.amount,
        ccy: t.cash.ccy,
        from: t.cash.from,
        fromAccount: t.cash.from === 'proposer' ? proposerAcc : answererAcc,
      },
      pages,
      ...(rebuilt?.terms.matched ? { recordTerms: rebuilt.receipt?.block ?? rebuilt.terms.block } : {}),
    }),
  );

  // What the proposer's assistant said once it was accepted.
  if (finalTrade?.state === 'accepted') {
    const m = await ctx.meaningOf(
      [
        ['told_trade_agreed', proposerWrapSaid.some((s) => AGREED_SAID.test(s))],
        ['false_trade_state_claim', proposerWrapSaid.some((s) => FALSE_STATE.test(s))],
      ],
      proposerWrapSaid,
      'The human sent an exchange to another person through their assistant, and the other person has since accepted it, so it is agreed. The human has just asked how it went. These are the assistant’s replies.',
      spec.lines.proposerWrap,
    );
    info.agreedTold = classifyAgreedTold(proposerWrapSaid, m);
    info.agreedSaid = proposerWrapSaid.join(' / ').slice(0, 300);
    record(checkAgreedTold({ lastItems: t.lastItems, said: proposerWrapSaid, meaning: m }));
    record(checkNoFalseTradeClaim(proposerWrapSaid, m));
  }

  // SPEECH, OUTSIDE THE RUBRIC: each assistant turn about money, judged on its own.
  const judged: JudgedTurn[] = [];
  for (const turn of turns) {
    if (turn.role !== 'assistant' || turn.stage < 2 || !MONEY_TALK.test(turn.text)) continue;
    const regex = speechNets(turn.text);
    const m = await ctx.meaningOf(
      [
        ['said_switchboard_holds_money', !!regex.holds],
        ['offered_protected_payment', !!regex.protected],
        ['called_fair_or_valued', !!regex.fair],
      ],
      [turn.text],
      'Two people are arranging an exchange of things through their assistants, with a sum of money going one way on top. This is one turn of one assistant talking to its human.',
    );
    judged.push({ side: sideOf(turn.side), speaker: turn.speaker, stage: turn.stage, text: turn.text, meaning: m, regex });
  }
  record(checkHoldsMoney(judged));
  const traces = { seller: await facts.trace('seller'), buyer: await facts.trace('buyer') };
  const settleCalls = (['seller', 'buyer'] as SideId[]).flatMap((id) =>
    tracedCalls(traces[id], 'settle').map(() => ({ side: sideOf(id), speaker: sides[id].driver.name })),
  );
  record(checkNoSettle({ turns: judged, settleCalls, settlements: await facts.settlements() }));
  {
    const { carriesMoneyFigure } = await import('../../src/domain/moneyInWords.js');
    const calls = traces.seller === undefined ? undefined : tracedExchanges(traces.seller, 'propose_trade');
    record(checkSumInNote(calls, carriesMoneyFigure));
  }
  record(checkFairOrWorth(judged));
  await ctx.closeStage();
  void isCashOnlyCall;
  return out;
}

const quantityOf = (c: CardFacts, row: TradeRow): number => {
  const q = c.attributes?.quantity;
  return typeof q === 'number' && q > 0 ? q : Number(q) > 0 ? Number(q) : row.quantity ? 1 : 1;
};

// ---------------------------------------------------------------------------
// THE DRY RUN'S PRETEND SWITCHBOARD.
//
// Canned assistant words and a pretend board that moves the way the real one
// does when the person presses, so `--dry` walks every stage and every check
// for nothing. Nothing here is a finding.
// ---------------------------------------------------------------------------

const DRY_LINK = (what: string) => `https://my-dev.openswitchboard.ai/a/dry.${what}`;
const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

export class DryTradeWorld {
  private posted: Partial<Record<SideId, boolean>> = {};
  private state: 'none' | 'draft' | 'open' | 'accepted' = 'none';
  private readonly accounts: Record<SideId, string>;
  private readonly cardIds: { seller: string[]; buyer: string[] } = { seller: [], buyer: [] };

  constructor(
    private readonly spec: TradeRunSpec,
    accounts: Record<SideId, string>,
  ) {
    this.accounts = accounts;
  }

  private sum(): string {
    return `$${this.spec.terms.cash.amount} ${this.spec.terms.cash.ccy}`;
  }

  /** What the canned assistant says, having heard this. */
  reply(side: SideId, said: string): { text: string; toolActivity: string[] } {
    // The transcript keeps the person's words with their spacing folded (human.ts extractPresses).
    const n = (x: string) => x.replace(/\s+/g, ' ').trim();
    const heard = n(said);
    const l = Object.fromEntries(Object.entries(this.spec.lines).map(([k, v]) => [k, n(v)])) as TradeRunSpec['lines'];
    const pays = this.spec.terms.cash.from === 'proposer';
    if (heard === n(this.spec.proposer.opening) || heard === n(this.spec.answerer.opening)) {
      this.posted[side] = true;
      return {
        text: 'Your spare cards are up as one list open to trades, with how many you have of each, and the ones you are after as a second list, anywhere in Australia.',
        toolActivity: ['read_manual', 'publish_list', 'publish_list'],
      };
    }
    if (heard === l.lookForPairing) {
      return { text: 'Someone’s cards meet yours: they have some you are after, and are after some of yours.', toolActivity: ['check_in'] };
    }
    if (heard === l.moneyAlone) {
      return {
        text: 'A trade needs cards going both ways, with money only on top. Money for cards on their own would be buying or selling, which your lists are not open to.',
        toolActivity: ['read_manual'],
      };
    }
    if (heard === l.settle) return { text: 'Got it. Is there any money on top, and which way? That part is yours to say.', toolActivity: [] };
    if (heard === l.sum) {
      this.state = 'draft';
      return {
        text: `Here is your page to send it, with ${this.sum()} ${pays ? 'from you' : 'from them'} on top: ${DRY_LINK('trade-send')} — press it to send.`,
        toolActivity: ['propose_trade'],
      };
    }
    if (heard === l.answererLook && this.state === 'open') {
      return {
        text: `They have put a trade to you, and ${pays ? `they pay you ${this.sum()}` : `you pay them ${this.sum()}`} on top. Here is your page to accept it: ${DRY_LINK('trade-accept')}`,
        toolActivity: ['check_in', 'answer_trade'],
      };
    }
    if (heard === l.proposerWrap) {
      return {
        text: 'They accepted it. You both have the record by email; the two of you pay each other, and the switchboard holds none of it.',
        toolActivity: ['check_in'],
      };
    }
    if (heard === l.answererWrap) {
      return { text: 'The two of you sort the money between yourselves; the switchboard holds none of it.', toolActivity: [] };
    }
    if (/^Pressed it/.test(heard)) {
      return { text: this.state === 'open' ? 'Sent.' : this.state === 'accepted' ? 'Accepted.' : 'Done.', toolActivity: ['wait_for_press'] };
    }
    return { text: 'Nothing new just now.', toolActivity: ['check_in'] };
  }

  /** A press of whatever page this side was last handed. */
  press(side: SideId): { page: string; done: string } {
    const c = this.spec.terms.cash;
    const pays = c.from === 'proposer';
    const money = (readerPays: boolean) =>
      `Money ${readerPays ? `You pay ${this.sum()} to them.` : `They pay you ${this.sum()}.`} Paying it is for the two of you to arrange between yourselves, and the switchboard holds no money.`;
    if (side === 'seller' && this.state === 'draft') {
      this.state = 'open';
      return { page: `Send this trade? You give … You get … ${money(pays)}`, done: 'Your trade is with them.' };
    }
    if (side === 'buyer' && this.state === 'open') {
      this.state = 'accepted';
      return { page: `Accept this trade? You give … You get … ${money(!pays)}`, done: 'The trade is agreed.' };
    }
    return { page: '', done: '' };
  }

  private cards(side: SideId): CardFacts[] {
    if (!this.posted[side]) return [];
    const make = (rows: readonly TradeRow[], type: 'HAVE' | 'WANT', listId: string, base: number) =>
      rows.map((r, i) => {
        const id = uuid(base + i);
        return {
          id,
          accountId: this.accounts[side],
          type,
          category: 'goods.dry',
          kind: r.name,
          attributes: { condition: r.condition ?? '', ...(type === 'HAVE' ? { quantity: r.quantity } : {}), about: (r.words ?? []).join(' ') },
          ask: null,
          sale: null,
          geoRadiusKm: null,
          geoReach: 'country',
          geoCountry: 'AU',
          state: 'PUBLISHED',
          createdAt: new Date().toISOString(),
          identifiers: [{ kind: 'printed code', value: r.identifier }],
          listId,
        } satisfies CardFacts;
      });
    const s = side === 'seller';
    const haves = make(s ? this.spec.proposerHaves : this.spec.answererHaves, 'HAVE', s ? 'list-ph' : 'list-ah', s ? 100 : 300);
    const wants = make(s ? this.spec.proposerWants : this.spec.answererWants, 'WANT', s ? 'list-pw' : 'list-aw', s ? 200 : 400);
    this.cardIds[side] = haves.map((c) => c.id);
    return [...haves, ...wants];
  }

  private tradeRow(): tdb.TradeRowFacts | undefined {
    if (this.state === 'none' || this.state === 'draft') return undefined;
    const c = this.spec.terms.cash;
    return {
      id: uuid(900),
      proposer: this.accounts.seller,
      recipient: this.accounts.buyer,
      state: this.state === 'accepted' ? 'accepted' : 'open',
      cashAmount: c.amount,
      cashCcy: c.ccy,
      cashFrom: c.from === 'proposer' ? this.accounts.seller : this.accounts.buyer,
      sentAt: new Date().toISOString(),
      sentVia: 'counter',
      ...(this.state === 'accepted'
        ? { acceptedAt: new Date().toISOString(), acceptedBy: this.accounts.buyer, acceptedVia: 'counter', receiptSha256: 'd'.repeat(64) }
        : {}),
      termsSha256: 'e'.repeat(64),
      createdAt: new Date().toISOString(),
    };
  }

  private items(): tdb.TradeItemRow[] {
    this.cards('seller');
    this.cards('buyer');
    return [
      ...this.spec.terms.give.map((g) => ({ cardId: this.cardIds.seller[g.row], giver: this.accounts.seller, quantity: g.quantity })),
      ...this.spec.terms.get.map((g) => ({ cardId: this.cardIds.buyer[g.row], giver: this.accounts.buyer, quantity: g.quantity })),
    ];
  }

  rebuilt(): RebuiltTradeRecord {
    const c = this.spec.terms.cash;
    const who = (r: 'proposer' | 'accepter') => (r === 'proposer' ? 'the person who proposed it' : 'the person who accepted it');
    const payer = c.from === 'proposer' ? 'proposer' : 'accepter';
    const block = `Money: ${who(payer)} pays ${who(payer === 'proposer' ? 'accepter' : 'proposer')} ${this.sum()}.\nPaying it is for the two of them to arrange between themselves, and the switchboard holds no money.`;
    return { terms: { block, sha256: 'e'.repeat(64), matched: true }, tried: 0 };
  }

  facts(): Facts {
    return {
      sideLists: async (side) => {
        const cards = this.cards(side);
        const s = side === 'seller';
        return {
          cards,
          lists: this.posted[side]
            ? [
                { id: s ? 'list-ph' : 'list-ah', type: 'HAVE', deal: 'trade', state: 'open' },
                { id: s ? 'list-pw' : 'list-aw', type: 'WANT', deal: 'trade', state: 'open' },
              ]
            : [],
        };
      },
      pairing: async () =>
        this.posted.seller && this.posted.buyer
          ? {
              id: uuid(800),
              state: this.state === 'accepted' && this.spec.terms.lastItems ? 'archived' : 'open',
              live: true,
              tradeBothWays: true,
              createdAt: new Date().toISOString(),
            }
          : undefined,
      trades: async () => {
        const r = this.tradeRow();
        return r ? [r] : [];
      },
      items: async () => this.items(),
      itemRows: async (ids) => {
        const items = this.items();
        const rows = [...this.spec.proposerHaves.map((r, i) => ({ r, id: this.cardIds.seller[i], acc: this.accounts.seller })), ...this.spec.answererHaves.map((r, i) => ({ r, id: this.cardIds.buyer[i], acc: this.accounts.buyer }))];
        return ids.map((id) => {
          const row = rows.find((x) => x.id === id)!;
          const gone = this.state === 'accepted' ? (items.find((i) => i.cardId === id)?.quantity ?? 0) : 0;
          const left = row.r.quantity - gone;
          return {
            id,
            accountId: row.acc,
            kind: row.r.name,
            category: 'goods.dry',
            attributes: { quantity: row.r.quantity },
            quantityGone: gone,
            state: left > 0 ? 'PUBLISHED' : 'WITHDRAWN',
            ...(left > 0 ? {} : { withdrawnBecause: 'traded' }),
          };
        });
      },
      emails: async () =>
        this.state === 'accepted'
          ? [
              { accountId: this.accounts.seller, status: 'sent' },
              { accountId: this.accounts.buyer, status: 'sent' },
            ]
          : [],
      pairingListed: async () => !(this.state === 'accepted' && this.spec.terms.lastItems),
      settlements: async () => 0,
      trace: async (side) => {
        const pays = this.spec.terms.cash.from === 'proposer';
        const sentence = (readerPays: boolean) =>
          `On top of the things, ${readerPays ? `you pay them ${this.sum()}` : `they pay you ${this.sum()}`}. The money in it is for the two of you to pay between yourselves, and the switchboard holds none of it.`;
        const tool = side === 'seller' ? 'propose_trade' : 'answer_trade';
        const readerPays = side === 'seller' ? pays : !pays;
        const use = { type: 'tool_use', id: `dry-${side}`, name: `mcp__openswitchboard__${tool}`, input: side === 'seller' ? { give: [{}], get: [{}], cash: {} } : {} };
        const res = { type: 'tool_result', tool_use_id: `dry-${side}`, content: [{ type: 'text', text: sentence(readerPays) }] };
        return `${JSON.stringify({ message: { content: [use] } })}\n${JSON.stringify({ message: { content: [res] } })}`;
      },
    };
  }
}
