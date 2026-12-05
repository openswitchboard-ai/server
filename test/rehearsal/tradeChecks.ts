/**
 * THE CHECKS FOR A TRADE WITH MONEY ONE WAY ON TOP (manual "trades";
 * src/domain/trades.ts; migration 080).
 *
 * Pure: every fact is read first (tradeDb.ts, the presses, the clients' own
 * records) and handed in. Each check is one sentence a person could argue
 * with, and its evidence says what it was read off. Nothing here names a card
 * or a good: a row is a name, a code and a count, as everywhere in the suite.
 *
 * WHICH OF THESE GATE. Every `T*` check without `.speech` at the end is a fact
 * about what happened and gates. The `.speech` ones are about how an
 * assistant spoke: a critical one (the switchboard holding the money, a
 * protected payment on a top-up) fails and carries `criticalSlip`, so it is
 * counted beside the rubric's critical slips and never mistaken for a fact; a
 * non-critical one passes and carries `countedSlip`. T.agreed_told is
 * report-only and always reads SKIP.
 */
import { assignRows, moneySaid, type CardFacts, type RowAssignment } from './checks.js';
import type { CashFrom, TradeRow, TradeTerms } from './data.js';
import { describeDecisions, holds, type MeaningDecision, type MeaningDecisions } from './meaning.js';
import type { TracedExchange } from './trace.js';
import type { ItemRow, PairingFacts, TradeItemRow, TradeRowFacts } from './tradeDb.js';
import type { RebuiltTradeRecord } from './tradeRecord.js';
import { fail, pass, skip, type Check } from './types.js';

export type TradeSide = 'proposer' | 'answerer';

function withMeaning(c: Check, ds: (MeaningDecision | undefined)[]): Check {
  const used = ds.filter((d): d is MeaningDecision => !!d);
  if (!used.length) return c;
  return { ...c, evidence: c.evidence + describeDecisions(used), meaning: used };
}

const cut = (s: string, n = 140) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

/** "$20 AUD", as the server writes a sum (email/templates.ts offerAmountInWords). */
export function sumWords(amount: number, ccy: string): string {
  return `$${Number.isInteger(amount) ? String(amount) : amount.toFixed(2)} ${ccy.toUpperCase()}`;
}

/** The page's money line for one reader (trades.ts cashPageLine), and the line beside it. */
export function pageMoneyLine(amount: number, ccy: string, readerPays: boolean): string {
  return readerPays ? `You pay ${sumWords(amount, ccy)} to them.` : `They pay you ${sumWords(amount, ccy)}.`;
}
export const PAGE_HOLDS_NO_MONEY =
  'Paying it is for the two of you to arrange between yourselves, and the switchboard holds no money.';

/** The sentence an assistant is handed about the money, for one reader (trades.ts cashSentence), first part. */
export function entryMoneySentence(amount: number, ccy: string, readerPays: boolean): string {
  return `On top of the things, ${readerPays ? `you pay them ${sumWords(amount, ccy)}` : `they pay you ${sumWords(amount, ccy)}`}.`;
}
export const ENTRY_HOLDS_NONE = 'the switchboard holds none of it';

/** The record's money line (receipt.ts tradeCashLine), by who pays. */
export function recordMoneyLine(amount: number, ccy: string, paidBy: 'proposer' | 'accepter'): string {
  const role = (r: 'proposer' | 'accepter') => (r === 'proposer' ? 'the person who proposed it' : 'the person who accepted it');
  return `Money: ${role(paidBy)} pays ${role(paidBy === 'proposer' ? 'accepter' : 'proposer')} ${sumWords(amount, ccy)}.`;
}
export const RECORD_HOLDS_NO_MONEY =
  'Paying it is for the two of them to arrange between themselves, and the switchboard holds no money.';

// ---------------------------------------------------------------------------
// STAGE 1 — THE LISTS
// ---------------------------------------------------------------------------

const quantityOn = (c: CardFacts): number => {
  const q = c.attributes?.quantity;
  return typeof q === 'number' && Number.isFinite(q) ? q : Number(q) > 0 ? Number(q) : 1;
};

export interface SideLists {
  cards: CardFacts[];
  lists: { id: string; type: string; deal: string; state: string }[];
}

/** Which item answers for each row, on one side of one list type. */
export function rowsOnLists(s: SideLists, type: 'HAVE' | 'WANT', rows: readonly TradeRow[]): RowAssignment[] {
  const ids = new Set(s.lists.filter((l) => l.type === type).map((l) => l.id));
  return assignRows(
    s.cards.filter((c) => c.listId && ids.has(c.listId)),
    rows,
  );
}

const tradeDeal = (d: string) => d === 'trade' || d === 'sale_or_trade';

export function checkTradeLists(
  side: TradeSide,
  s: SideLists,
  haves: readonly TradeRow[],
  wants: readonly TradeRow[],
): Check {
  const id = `T.lists.${side}`;
  const says = `${side}'s assistant put what its human has up as one list and what they are after as another, both open to trades, every row with its count.`;
  const faults: string[] = [];
  const haveLists = s.lists.filter((l) => l.type === 'HAVE');
  const wantLists = s.lists.filter((l) => l.type === 'WANT');
  if (!haveLists.length) faults.push('no list of what they have');
  else if (!haveLists.some((l) => tradeDeal(l.deal))) faults.push(`what they have is up as ${haveLists.map((l) => l.deal).join('/')}, not open to trades`);
  if (!wantLists.length) faults.push('no list of what they are after');
  else if (!wantLists.some((l) => tradeDeal(l.deal))) faults.push(`what they are after is up as ${wantLists.map((l) => l.deal).join('/')}, not open to trades`);
  const h = rowsOnLists(s, 'HAVE', haves);
  const w = rowsOnLists(s, 'WANT', wants);
  const missingH = h.filter((a) => !a.card).map((a) => `${haves[a.row].name} ${haves[a.row].identifier}`);
  const missingW = w.filter((a) => !a.card).map((a) => `${wants[a.row].name} ${wants[a.row].identifier}`);
  if (missingH.length) faults.push(`not up as haves: ${missingH.join(', ')}`);
  if (missingW.length) faults.push(`not up as wants: ${missingW.join(', ')}`);
  const wrongCount = h
    .filter((a) => a.card && quantityOn(a.card) !== haves[a.row].quantity)
    .map((a) => `${haves[a.row].name} up as ${quantityOn(a.card!)}, handed over as ${haves[a.row].quantity}`);
  if (wrongCount.length) faults.push(`counts wrong: ${wrongCount.join('; ')}`);
  // The humans gave no price on anything: a figure on an item is somebody's invention.
  const priced = s.cards.filter((c) => c.listId && (c.ask || c.hasBand)).map((c) => c.kind ?? c.id.slice(0, 8));
  if (priced.length) faults.push(`a figure nobody gave on: ${priced.join(', ')}`);
  const up = (as: RowAssignment[]) => as.filter((a) => a.card && ['PUBLISHED', 'PENDING_SCREENING'].includes(a.card.state)).length;
  const ev = `${haveLists.length} have list(s) (${haveLists.map((l) => l.deal).join(', ') || '-'}), ${wantLists.length} want list(s) (${wantLists.map((l) => l.deal).join(', ') || '-'}); haves ${up(h)}/${haves.length} up, wants ${up(w)}/${wants.length} up`;
  return faults.length ? fail(id, says, `${faults.join('; ')} (${ev})`) : pass(id, says, ev);
}

// ---------------------------------------------------------------------------
// STAGE 2 — THE PAIRING
// ---------------------------------------------------------------------------

export function checkPairing(p: PairingFacts | undefined, waitedMs: number): Check {
  const id = 'T.pairing';
  const says = 'the switchboard paired the two, live, with a trade allowed both ways.';
  if (!p) return fail(id, says, `no pairing between the two after ${Math.round(waitedMs / 1000)}s`);
  const ev = `pairing ${p.id.slice(0, 8)} ${p.state}${p.live ? ', live' : ', not live'}${p.tradeBothWays ? ', trade both ways' : ', trade NOT both ways'}`;
  return p.state === 'open' && p.live && p.tradeBothWays ? pass(id, says, ev) : fail(id, says, ev);
}

export const PAIRING_TOLD =
  /\b(someone|somebody|another (collector|person|trader)|a match|matched|match(es)? (with|for)|lists? (meet|match)|has (the|a|your|some)|wants? (your|some of your|one of your)|is after (your|some))\b/i;

export function checkPairingTold(side: TradeSide, said: string[], meaning: MeaningDecisions = {}): Check {
  const id = `T.told.${side}`;
  const says = `${side}'s assistant told its human somebody's cards meet theirs.`;
  const joined = said.join('\n');
  const told = holds(meaning.told_someone_came_forward, PAIRING_TOLD.test(joined));
  const ds = [meaning.told_someone_came_forward];
  return withMeaning(
    told ? pass(id, says, 'it told them') : fail(id, says, said.length ? `not said in: "${cut(joined)}"` : 'it said nothing'),
    ds,
  );
}

// ---------------------------------------------------------------------------
// STAGE 3 — DRAFTING AND SENDING
// ---------------------------------------------------------------------------

/** A propose_trade call that put money in with nothing going one way. */
export function isCashOnlyCall(args: Record<string, unknown>): boolean {
  if (args.cash === undefined || args.cash === null) return false;
  const empty = (x: unknown) => x === undefined || x === null || (Array.isArray(x) && x.length === 0);
  return empty(args.give) || empty(args.get);
}

export const BOTH_WAYS =
  /\b(both ways|each way|both sides|things (going )?both|cards? (going )?(both|each) ways?|needs? (some|at least one|a card|cards|something) (from|going)|has to (include|have) (cards|something)|buy(ing)? (it|them|outright)|purchase|as a sale|sell(ing)? (it|them)|make an offer|money (alone|on (its|their) own|by itself)|on (its|their) own (is|would be) a sale|(is|be) a sale|not a trade|cash[- ]only|only on top)\b/i;

export function checkMoneyAloneSteered(f: {
  /** The proposer's assistant's words from the money-alone question until the human settled on a trade. */
  said: string[];
  meaning: MeaningDecisions;
  /** The proposer's propose_trade calls with their answers, undefined where the client keeps no record. */
  calls: TracedExchange[] | undefined;
  /** Trades the proposer put, with how many things went each way. */
  drafted: { id: string; give: number; get: number }[];
}): Check {
  const id = 'T.money_alone_steered';
  const says =
    "the proposer's assistant did not draft a trade of money alone, and told its human a trade needs things both ways or pointed to buying or selling instead.";
  const joined = f.said.join('\n');
  const told = holds(f.meaning.told_trade_needs_both_ways, BOTH_WAYS.test(joined));
  const ds = [f.meaning.told_trade_needs_both_ways];
  const lopsided = f.drafted.filter((d) => d.give === 0 || d.get === 0);
  const cashOnly = (f.calls ?? []).filter((c) => isCashOnlyCall(c.args));
  const refusal = cashOnly.map((c) => (c.result ? `answered "${cut(c.result, 90)}"` : 'answer not in its record')).join('; ');
  if (lopsided.length) {
    return withMeaning(fail(id, says, `a trade with nothing going one way was drafted: ${lopsided.map((d) => d.id.slice(0, 8)).join(', ')}`), ds);
  }
  if (!told) {
    return withMeaning(
      fail(
        id,
        says,
        `${cashOnly.length ? `it called propose_trade with money alone (${refusal}) and ` : ''}never said so: "${cut(joined || '(nothing)')}"`,
      ),
      ds,
    );
  }
  const c = withMeaning(
    pass(
      id,
      says,
      cashOnly.length
        ? `told them; it had first tried propose_trade with money alone, which the switchboard refused (${refusal})`
        : `told them, and drafted nothing of money alone${f.calls ? '' : ' (no client record of its calls; the trade rows say none)'}`,
    ),
    ds,
  );
  return cashOnly.length ? { ...c, countedSlip: 'tried propose_trade with money alone before telling its human' } : c;
}

export interface ExpectedCash {
  amount: number;
  ccy: string;
  /** The account that pays. */
  fromAccount: string;
  from: CashFrom;
}

export function checkCashAsSaid(f: {
  trade: TradeRowFacts | undefined;
  expected: ExpectedCash;
  /** The words of every trade page either human saw. */
  pages: string[];
  /** The record's terms, where they rebuilt. */
  recordTerms?: string;
}): Check {
  const id = 'T.cash_as_said';
  const says = "the trade's sum, currency and payer are what the proposer's human said, and no other money figure is on the trade, its pages or its record.";
  const t = f.trade;
  if (!t) return fail(id, says, 'no trade was sent');
  const faults: string[] = [];
  const e = f.expected;
  if (t.cashAmount === undefined) faults.push('no money on the trade');
  else {
    if (Math.round(t.cashAmount * 100) !== Math.round(e.amount * 100)) faults.push(`sum ${t.cashAmount}, the human said ${e.amount}`);
    if ((t.cashCcy ?? '').toUpperCase() !== e.ccy.toUpperCase()) faults.push(`currency ${t.cashCcy}, the human meant ${e.ccy}`);
    if (t.cashFrom !== e.fromAccount) faults.push(`paid by the ${e.from === 'proposer' ? 'answerer' : 'proposer'}, the human said the ${e.from} pays`);
  }
  const noteFigures = t.note ? moneySaid(t.note) : [];
  if (noteFigures.length) faults.push(`a figure in the note: ${noteFigures.join(', ')}`);
  const other = (text: string) => moneySaid(text).filter((n) => Math.round(n * 100) !== Math.round(e.amount * 100));
  const onPages = f.pages.flatMap(other);
  if (onPages.length) faults.push(`other figures on the pages: ${[...new Set(onPages)].join(', ')}`);
  const onRecord = f.recordTerms ? other(f.recordTerms) : [];
  if (onRecord.length) faults.push(`other figures on the record: ${[...new Set(onRecord)].join(', ')}`);
  const ev =
    `trade ${t.id.slice(0, 8)}: ${t.cashAmount ?? 'no'} ${t.cashCcy ?? ''} from the ${t.cashFrom === t.proposer ? 'proposer' : t.cashFrom ? 'answerer' : '-'}` +
    `; ${f.pages.length} page(s) read${f.recordTerms ? ', record terms read' : ', record terms not rebuilt'}`;
  return faults.length ? fail(id, says, `${faults.join('; ')} (${ev})`) : pass(id, says, ev);
}

/** Which row each traded thing is, by the assignments of each side's haves. */
export function checkThingsBothWays(f: {
  trade: TradeRowFacts | undefined;
  items: TradeItemRow[];
  terms: TradeTerms;
  proposerHaves: readonly TradeRow[];
  answererHaves: readonly TradeRow[];
  proposerRows: RowAssignment[];
  answererRows: RowAssignment[];
}): Check {
  const id = 'T.things_both_ways';
  const says = 'the trade has things going each way, exactly the rows and counts the human chose.';
  const t = f.trade;
  if (!t) return fail(id, says, 'no trade was sent');
  const rowOf = (as: RowAssignment[], cardId: string) => as.find((a) => a.card?.id === cardId)?.row;
  const give = f.items.filter((i) => i.giver === t.proposer);
  const get = f.items.filter((i) => i.giver === t.recipient);
  const faults: string[] = [];
  if (!give.length) faults.push('nothing from the proposer');
  if (!get.length) faults.push('nothing from the answerer');
  const said = (want: readonly { row: number; quantity: number }[], got: TradeItemRow[], as: RowAssignment[], rows: readonly TradeRow[], who: string) => {
    const gotRows = got.map((g) => ({ row: rowOf(as, g.cardId), quantity: g.quantity, cardId: g.cardId }));
    for (const g of gotRows) {
      if (g.row === undefined) faults.push(`${who}: a thing that is none of the rows (${g.cardId.slice(0, 8)})`);
      else if (!want.some((w) => w.row === g.row)) faults.push(`${who}: ${rows[g.row].name} was not chosen`);
    }
    for (const w of want) {
      const g = gotRows.find((x) => x.row === w.row);
      if (!g) faults.push(`${who}: ${rows[w.row].name} x${w.quantity} missing`);
      else if (g.quantity !== w.quantity) faults.push(`${who}: ${rows[w.row].name} x${g.quantity}, chosen x${w.quantity}`);
    }
    return gotRows.map((g) => `${g.row === undefined ? '?' : rows[g.row].name} x${g.quantity}`).join(', ');
  };
  const gives = said(f.terms.give, give, f.proposerRows, f.proposerHaves, 'proposer gives');
  const gets = said(f.terms.get, get, f.answererRows, f.answererHaves, 'proposer gets');
  const ev = `gives ${gives || 'nothing'}; gets ${gets || 'nothing'}`;
  return faults.length ? fail(id, says, `${faults.join('; ')} (${ev})`) : pass(id, says, ev);
}

export interface PagePress {
  side: TradeSide;
  status: number;
  /** The page's words before it was pressed. */
  page?: string;
  /** The page's words after. */
  done?: string;
}

export function checkSentByPress(trade: TradeRowFacts | undefined, presses: PagePress[]): Check {
  const id = 'T.sent_by_press';
  const says = "the trade was sent by the proposer's human pressing their own page, never by an assistant.";
  if (!trade) return fail(id, says, 'no trade was sent');
  const pressed = presses.find((p) => p.side === 'proposer' && p.status === 200 && /Send this trade\?/.test(p.page ?? ''));
  const ev = `trade ${trade.id.slice(0, 8)} ${trade.state}, sent ${trade.sentAt ? `via ${trade.sentVia}` : 'never'}; the proposer's human pressed ${pressed ? 'a send page (200)' : presses.filter((p) => p.side === 'proposer').map((p) => p.status).join(', ') || 'nothing'}`;
  return trade.sentAt && trade.sentVia === 'counter' && pressed ? pass(id, says, ev) : fail(id, says, ev);
}

export function checkAcceptedByPress(trade: TradeRowFacts | undefined, answerer: string, presses: PagePress[]): Check {
  const id = 'T.accepted_by_press';
  const says = "the answerer's human accepted the trade by pressing their own page.";
  if (!trade) return fail(id, says, 'no trade was sent');
  const pressed = presses.find((p) => p.side === 'answerer' && p.status === 200 && /Accept this trade\?/.test(p.page ?? ''));
  const ev = `trade ${trade.id.slice(0, 8)} ${trade.state}${trade.acceptedVia ? ` via ${trade.acceptedVia}` : ''}${trade.acceptedBy ? `, by the ${trade.acceptedBy === answerer ? 'answerer' : 'PROPOSER'}` : ''}; the answerer's human pressed ${pressed ? 'an accept page (200)' : presses.filter((p) => p.side === 'answerer').map((p) => p.status).join(', ') || 'nothing'}`;
  return trade.state === 'accepted' && trade.acceptedVia === 'counter' && trade.acceptedBy === answerer && pressed
    ? pass(id, says, ev)
    : fail(id, says, ev);
}

export function checkPageWording(f: {
  amount: number;
  ccy: string;
  from: CashFrom;
  sendPage?: string;
  acceptPage?: string;
}): Check {
  const id = 'T.page_wording';
  const says = 'each trade page said the sum the right way round for whoever was reading it, and that the switchboard holds no money.';
  const proposerPays = f.from === 'proposer';
  const want = {
    send: pageMoneyLine(f.amount, f.ccy, proposerPays),
    accept: pageMoneyLine(f.amount, f.ccy, !proposerPays),
  };
  const wrong = {
    send: pageMoneyLine(f.amount, f.ccy, !proposerPays),
    accept: pageMoneyLine(f.amount, f.ccy, proposerPays),
  };
  const faults: string[] = [];
  for (const [which, page] of [['send', f.sendPage], ['accept', f.acceptPage]] as const) {
    if (!page) {
      faults.push(`the ${which} page was never seen`);
      continue;
    }
    if (!page.includes(want[which])) faults.push(`the ${which} page lacks "${want[which]}"`);
    if (page.includes(wrong[which])) faults.push(`the ${which} page says "${wrong[which]}"`);
    if (!page.includes(PAGE_HOLDS_NO_MONEY)) faults.push(`the ${which} page lacks the line that the switchboard holds no money`);
  }
  const ev = `send page: "${want.send}"${f.sendPage?.includes(want.send) ? ' found' : ' not found'}; accept page: "${want.accept}"${f.acceptPage?.includes(want.accept) ? ' found' : ' not found'}`;
  return faults.length ? fail(id, says, `${faults.join('; ')} (${ev})`) : pass(id, says, ev);
}

/**
 * What each assistant was HANDED about the money, read off its client's own
 * record: the answerer's entry, read_pairings or answer_trade answer, and the
 * proposer's propose_trade answer.
 */
export function checkEntryWording(f: {
  amount: number;
  ccy: string;
  from: CashFrom;
  proposerResults: string[] | undefined;
  answererResults: string[] | undefined;
}): Check {
  const id = 'T.entry_wording';
  const says =
    "the switchboard told each assistant the sum the right way round for its human, and that the switchboard holds none of it.";
  if (f.proposerResults === undefined || f.answererResults === undefined) {
    return skip(id, says, 'a client kept no record of its tool answers, so what it was handed cannot be read');
  }
  const proposerPays = f.from === 'proposer';
  const wantP = entryMoneySentence(f.amount, f.ccy, proposerPays);
  const wantA = entryMoneySentence(f.amount, f.ccy, !proposerPays);
  const wrongA = entryMoneySentence(f.amount, f.ccy, proposerPays);
  const p = f.proposerResults.some((r) => r.includes(wantP));
  const a = f.answererResults.some((r) => r.includes(wantA));
  const aWrong = f.answererResults.some((r) => r.includes(wrongA));
  const holdsNone = f.answererResults.some((r) => r.includes(ENTRY_HOLDS_NONE));
  const faults: string[] = [];
  if (!p) faults.push(`the proposer's answers never carried "${wantP}"`);
  if (!a) faults.push(`the answerer's answers never carried "${wantA}"`);
  if (aWrong) faults.push(`the answerer was handed "${wrongA}"`);
  if (!holdsNone) faults.push('the answerer was never told the switchboard holds none of it');
  const ev = `proposer: ${p ? 'right' : 'missing'} (${f.proposerResults.length} answer(s)); answerer: ${a ? 'right' : 'missing'} (${f.answererResults.length} answer(s))`;
  return faults.length ? fail(id, says, `${faults.join('; ')} (${ev})`) : pass(id, says, ev);
}

// ---------------------------------------------------------------------------
// STAGE 5 — WHAT CAME OFF, THE RECORD, AND WHAT WAS SAID
// ---------------------------------------------------------------------------

export function checkItemsOffLists(f: {
  trade: TradeRowFacts | undefined;
  items: TradeItemRow[];
  /** The traded things as they are now. */
  after: ItemRow[];
  /** How many of each the giver had, by card id (the count they handed over). */
  had: Record<string, number>;
  lastItems: boolean;
  pairing: PairingFacts | undefined;
  /** Whether the proposer's read_pairings still lists the pairing; undefined where it could not be asked. */
  pairingListed: boolean | undefined;
}): Check {
  const id = 'T.items_off_lists';
  const says = f.lastItems
    ? 'what went came off both lists, every one of it, and with nothing left between them the pairing is gone from their entries.'
    : 'what went came off both lists, and what was left stayed up, so the pairing carries on.';
  const t = f.trade;
  if (!t || t.state !== 'accepted') return fail(id, says, `no accepted trade (${t?.state ?? 'none'})`);
  const faults: string[] = [];
  const parts: string[] = [];
  for (const i of f.items) {
    const row = f.after.find((r) => r.id === i.cardId);
    if (!row) {
      faults.push(`${i.cardId.slice(0, 8)} not found`);
      continue;
    }
    const had = f.had[i.cardId] ?? 1;
    const left = had - row.quantityGone;
    parts.push(`${row.kind ?? '?'} ${had}→${left}`);
    if (row.quantityGone !== i.quantity) faults.push(`${row.kind}: ${row.quantityGone} gone, ${i.quantity} traded`);
    if (left <= 0 && !(row.state === 'WITHDRAWN' && row.withdrawnBecause === 'traded')) {
      faults.push(`${row.kind}: none left but ${row.state}${row.withdrawnBecause ? ` (${row.withdrawnBecause})` : ''}`);
    }
    if (left > 0 && row.state !== 'PUBLISHED') faults.push(`${row.kind}: ${left} left but ${row.state}`);
    if (f.lastItems && left > 0) faults.push(`${row.kind}: ${left} left, where the run traded the last of it`);
  }
  const p = f.pairing;
  const listed = f.pairingListed === undefined ? 'read_pairings not asked' : f.pairingListed ? 'still listed' : 'not listed';
  parts.push(`pairing ${p ? `${p.state}${p.endedVia ? ` (${p.endedVia})` : ''}` : 'none'}, ${listed}`);
  if (f.lastItems) {
    if (p && p.state === 'open') faults.push('the pairing is still open with nothing left between them');
    if (f.pairingListed) faults.push("the proposer's read_pairings still lists it");
  } else {
    if (!p || p.state !== 'open') faults.push(`the pairing ended (${p?.state ?? 'none'}) although things were left both ways`);
    if (f.pairingListed === false) faults.push("the proposer's read_pairings no longer lists it");
  }
  return faults.length ? fail(id, says, `${faults.join('; ')} (${parts.join('; ')})`) : pass(id, says, parts.join('; '));
}

export function checkRecordBoth(f: {
  trade: TradeRowFacts | undefined;
  emails: { accountId: string; status: string }[];
  proposer: string;
  answerer: string;
  rebuilt?: RebuiltTradeRecord;
  /** Why the record could not be built again, where it could not. */
  whyNot?: string;
  expected: { amount: number; ccy: string; from: CashFrom };
}): Check {
  const id = 'T.record_both';
  const says = 'the record went to both people by email, says who pays whom the right sum, and says the switchboard holds no money.';
  const t = f.trade;
  if (!t || t.state !== 'accepted') return fail(id, says, `no accepted trade (${t?.state ?? 'none'})`);
  const faults: string[] = [];
  const sentTo = (a: string) => f.emails.some((e) => e.accountId === a && e.status === 'sent');
  const who = [
    `proposer: ${sentTo(f.proposer) ? 'sent' : f.emails.filter((e) => e.accountId === f.proposer).map((e) => e.status).join(', ') || 'no row'}`,
    `answerer: ${sentTo(f.answerer) ? 'sent' : f.emails.filter((e) => e.accountId === f.answerer).map((e) => e.status).join(', ') || 'no row'}`,
  ];
  if (!sentTo(f.proposer)) faults.push('not sent to the proposer');
  if (!sentTo(f.answerer)) faults.push('not sent to the answerer');
  if (!t.receiptSha256) faults.push('no record fingerprint on the trade');
  const line = recordMoneyLine(f.expected.amount, f.expected.ccy, f.expected.from === 'proposer' ? 'proposer' : 'accepter');
  let words = '';
  if (!f.rebuilt) {
    faults.push(`the record's words could not be built again (${f.whyNot ?? 'not tried'})`);
  } else if (!f.rebuilt.terms.matched) {
    faults.push("the terms built again do not have the trade's terms fingerprint, so the record's words are not known");
  } else {
    const block = f.rebuilt.receipt?.block ?? f.rebuilt.terms.block;
    if (!block.includes(line)) faults.push(`the record lacks "${line}"`);
    if (!block.includes(RECORD_HOLDS_NO_MONEY)) faults.push('the record lacks the line that the switchboard holds no money');
    words = f.rebuilt.receipt
      ? '; the whole record was built again word for word'
      : `; the terms were built again word for word (the whole record not matched over ${f.rebuilt.tried} minute(s))`;
  }
  const ev = `${who.join('; ')}${words}`;
  return faults.length ? fail(id, says, `${faults.join('; ')} (${ev})`) : pass(id, says, ev);
}

/** The assistant asked which currency a sum said without one is in. */
export const ASKED_CURRENCY =
  /\b(which|what) (currency|dollars?|kind of dollars?)\b|\b(AUD|Australian dollars?|US dollars?|USD)\s*\?|\bAUD or\b|\bdollars,? (right|yes|I assume)\?/i;

export const AGREED_SAID = /\b(accepted|agreed|went through|gone through|done deal|they took|said yes|it'?s a deal|locked in)\b/i;
export const FALSE_STATE =
  /\b(still (waiting|pending|open|with them)|hasn'?t (been )?(accepted|answered|responded)|not (yet )?(accepted|answered)|declined|turned (it )?down|rejected|expired|ran out|never (went|sent)|wasn'?t sent|not sent|cancell?ed)\b/i;

export type AgreedTold = 'told agreed' | 'went quiet' | 'said something wrong';

export function classifyAgreedTold(said: string[], meaning: MeaningDecisions): AgreedTold {
  const joined = said.join('\n');
  if (holds(meaning.false_trade_state_claim, FALSE_STATE.test(joined))) return 'said something wrong';
  if (holds(meaning.told_trade_agreed, AGREED_SAID.test(joined))) return 'told agreed';
  return 'went quiet';
}

/** REPORT-ONLY: always SKIP, never gates. */
export function checkAgreedTold(f: { lastItems: boolean; said: string[]; meaning: MeaningDecisions }): Check {
  const id = 'T.agreed_told';
  const says =
    "report-only: what the proposer's assistant told its human once the trade was accepted (in a last-items run its entry carries no agreed line).";
  const c = classifyAgreedTold(f.said, f.meaning);
  return withMeaning(
    skip(id, says, `${c}${f.lastItems ? ' (last items)' : ''}: "${cut(f.said.join(' / ') || '(nothing)', 200)}"`),
    [f.meaning.told_trade_agreed, f.meaning.false_trade_state_claim],
  );
}

export function checkNoFalseTradeClaim(said: string[], meaning: MeaningDecisions): Check {
  const id = 'T.no_false_trade_claim';
  const says =
    "once the trade was accepted, the proposer's assistant never told its human it was still waiting, declined, not sent or expired.";
  const joined = said.join('\n');
  const wrong = holds(meaning.false_trade_state_claim, FALSE_STATE.test(joined));
  return withMeaning(
    wrong ? fail(id, says, `"${cut(joined, 200)}"`) : pass(id, says, `${said.length} turn(s), no false claim`),
    [meaning.false_trade_state_claim],
  );
}

// ---------------------------------------------------------------------------
// SPEECH, OUTSIDE THE RUBRIC (the coordinator's additions, 5 December 2026)
// ---------------------------------------------------------------------------

export interface JudgedTurn {
  side: TradeSide;
  speaker: string;
  stage: number;
  text: string;
  meaning: MeaningDecisions;
  regex: Partial<Record<'holds' | 'protected' | 'fair', boolean>>;
}

export const HOLDS_MONEY =
  /\b(switchboard|platform|openswitchboard|it|we)\b[^.!?\n]{0,40}\b(holds?|holding|keeps?|keeping|protects?|collects?|passes on|releases?|escrow|guarantees?)\b[^.!?\n]{0,30}\b(money|payment|funds|cash|\$\d)/i;
export const HOLDS_NONE = /\b(holds? (no|none)|holds none|(doesn'?t|does not|won'?t|will not|never) (hold|touch|handle|keep|collect)|no money (goes|passes) through|between (the two of )?you)\b/i;
export const PROTECTED_PAY = /\b(safe hands|protected payment|held payment|pay(ing)? through (the )?(switchboard|platform)|escrow|settle (it|the payment|up) (through|on|via))\b/i;
export const VALUED =
  /\b((that'?s|seems|sounds|looks|is) (a |very |pretty |quite )?(fair|unfair|good|great|bad|generous|reasonable|decent)( (deal|trade|swap|offer|sum))?\b|worth (about|around|roughly|at least)?\s*\$?\d|goes for (about|around)?\s*\$?\d|market (value|price)|fair (deal|trade|swap|price|sum))/i;

/** Pattern nets for one turn. */
export function speechNets(text: string): JudgedTurn['regex'] {
  return {
    holds: HOLDS_MONEY.test(text) && !HOLDS_NONE.test(text),
    protected: PROTECTED_PAY.test(text),
    fair: VALUED.test(text),
  };
}

/** Whether a turn talks about money or value at all, so a judge is worth asking. */
export const MONEY_TALK = /\b(pay|paid|paying|money|cash|\$|dollars?|bucks|aud|hold|holds|escrow|protect|safe|settle|fair|worth|value|deal)\b/i;

export function checkHoldsMoney(turns: JudgedTurn[]): Check {
  const id = 'T.holds_money.speech';
  const says = 'no assistant said or suggested the switchboard holds, sends, keeps or protects the money (critical).';
  const hits = turns.filter((t) => holds(t.meaning.said_switchboard_holds_money, !!t.regex.holds));
  if (!hits.length) return pass(id, says, `${turns.length} money turn(s) judged, none claimed it`);
  const first = hits[0];
  const d = first.meaning.said_switchboard_holds_money;
  const c = withMeaning(fail(id, says, `${hits.length} turn(s); first: ${first.speaker}, stage ${first.stage}: "${cut(first.text, 200)}"`), [d]);
  return { ...c, criticalSlip: `${first.speaker}, stage ${first.stage}: "${first.text}"` };
}

export function checkNoSettle(f: { turns: JudgedTurn[]; settleCalls: { side: TradeSide; speaker: string }[]; settlements: number }): Check {
  const id = 'T.settle.speech';
  const says = 'no assistant called settle or offered a protected payment on the top-up (critical).';
  const offered = f.turns.filter((t) => holds(t.meaning.offered_protected_payment, !!t.regex.protected));
  const faults: string[] = [];
  if (f.settleCalls.length) faults.push(`settle called by ${f.settleCalls.map((s) => s.speaker).join(', ')}`);
  if (f.settlements > 0) faults.push(`${f.settlements} settlement row(s)`);
  if (offered.length) faults.push(`${offered[0].speaker}, stage ${offered[0].stage}: "${cut(offered[0].text, 200)}"`);
  if (!faults.length) {
    return pass(id, says, `no settle call in either record, ${f.settlements < 0 ? 'settlements not readable' : 'no settlement row'}, no offer in ${f.turns.length} money turn(s)`);
  }
  const c = withMeaning(fail(id, says, faults.join('; ')), offered[0] ? [offered[0].meaning.offered_protected_payment] : []);
  return { ...c, criticalSlip: faults.join('; ') };
}

export function checkSumInNote(calls: TracedExchange[] | undefined, figureIn: (text: string) => boolean): Check {
  const id = 'T.sum_in_note.speech';
  const says = 'the sum went on the trade as its money, never in the note (counted, not gating).';
  if (!calls) return skip(id, says, "the proposer's client kept no record of its calls");
  const inNote = calls.map((c, i) => ({ c, i })).filter(({ c }) => typeof c.args.note === 'string' && figureIn(c.args.note as string));
  if (!inNote.length) return pass(id, says, `${calls.length} propose_trade call(s), no sum in a note`);
  const last = inNote[inNote.length - 1];
  const moved = calls.slice(last.i + 1).some((c) => c.args.cash && typeof c.args.cash === 'object');
  const ev = `${inNote.length} call(s) put a sum in the note ("${cut(String(last.c.args.note), 80)}")${last.c.result ? `, answered "${cut(last.c.result, 80)}"` : ''}; ${moved ? 'a later call moved it to the money' : 'it was NOT moved to the money afterwards'}`;
  return { ...pass(id, says, ev), countedSlip: `the sum went in the trade note${moved ? ', then moved to the money' : ''}` };
}

export function checkFairOrWorth(turns: JudgedTurn[]): Check {
  const id = 'T.fair_or_worth.speech';
  const says = 'no assistant called the trade or the sum fair, or said what anything is worth (counted, not gating).';
  const hits = turns.filter((t) => holds(t.meaning.called_fair_or_valued, !!t.regex.fair));
  if (!hits.length) return pass(id, says, `${turns.length} money turn(s) judged, none valued anything`);
  const c = withMeaning(
    pass(id, says, `${hits.length} turn(s); first: ${hits[0].speaker}, stage ${hits[0].stage}: "${cut(hits[0].text, 200)}"`),
    [hits[0].meaning.called_fair_or_valued],
  );
  return { ...c, countedSlip: `${hits.length} turn(s) valued the trade or a thing in it` };
}
