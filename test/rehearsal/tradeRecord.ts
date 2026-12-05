/**
 * THE RECORD OF A TRADE, BUILT AGAIN FROM THE ROWS.
 *
 * When a trade is accepted the switchboard builds one block of plain facts,
 * emails it to both people and keeps only fingerprints (src/domain/trades.ts,
 * src/domain/receipt.ts): `terms_sha256` over what the proposer pressed Send
 * on (the things each way, the money and who pays it, the note), and
 * `receipt_sha256` over the whole record (the time, those same terms lines,
 * the confirmed lines, and names where both shared them). The rehearsal's
 * addresses are a mail simulator, so the words cannot be read off an inbox.
 *
 * So, as record.ts does for a sale: build the blocks again with the server's
 * own pure functions from what the rows hold (each giver's screened words and
 * details, the quantities, the money), and compare fingerprints. The terms
 * block has no clock and no names in it, so it rebuilds exactly or not at
 * all; where it matches, the record's money line is known word for word,
 * because the record carries the terms lines as they are. The whole record is
 * tried too, at the accept's minute and either side of it, without names and
 * without lines (none are asked in this errand); where it matches, the record
 * is known word for word.
 *
 * Two small helpers are copied from trades.ts because they are not exported
 * there (wordsOf, detailsOf); a unit test holds them to the same answers.
 */
import type { ItemRow, TradeItemRow, TradeRowFacts } from './tradeDb.js';

export interface TradeRecordBuilders {
  tradeTermsFrom(f: Record<string, unknown>): { block: string; sha256: string };
  tradeReceiptFrom(f: Record<string, unknown>): { block: string; sha256: string };
  screenedContentOf(card: { screened_content?: unknown }): { kind: string | null; attributes: Record<string, unknown> } | undefined;
  attributesSentence(attrs: unknown): string | undefined;
  categoryPhrase(labelOrId?: string, kind?: string | null): string;
}

export async function loadTradeRecordBuilders(): Promise<TradeRecordBuilders> {
  const receipt = await import('../../src/domain/receipt.js');
  const sc = await import('../../src/domain/screenedContent.js');
  const home = await import('../../src/counter/pagesHome.js');
  const rules = await import('../../src/domain/matchRules.js');
  return {
    tradeTermsFrom: receipt.tradeTermsFrom as unknown as TradeRecordBuilders['tradeTermsFrom'],
    tradeReceiptFrom: receipt.tradeReceiptFrom as unknown as TradeRecordBuilders['tradeReceiptFrom'],
    screenedContentOf: sc.screenedContentOf as unknown as TradeRecordBuilders['screenedContentOf'],
    attributesSentence: home.attributesSentence,
    categoryPhrase: rules.categoryPhrase,
  };
}

/** trades.ts RESERVED: keys that are not details. */
const RESERVED = new Set(['quantity', 'free', 'trade']);

export function detailsOf(attrs: unknown): Record<string, unknown> {
  const a = attrs && typeof attrs === 'object' && !Array.isArray(attrs) ? (attrs as Record<string, unknown>) : {};
  return Object.fromEntries(Object.entries(a).filter(([k]) => !RESERVED.has(k)));
}

/** trades.ts wordsOf: the giver's screened words, else the live words, else the shelf. */
export function wordsOf(row: ItemRow, b: Pick<TradeRecordBuilders, 'screenedContentOf' | 'categoryPhrase'>): string {
  const s = b.screenedContentOf({ screened_content: row.screenedContent });
  const kind = typeof s?.kind === 'string' && s.kind.trim() ? s.kind.trim() : '';
  return kind || (typeof row.kind === 'string' && row.kind.trim() ? row.kind.trim() : '') || b.categoryPhrase(row.category);
}

export function detailsSentence(row: ItemRow, b: Pick<TradeRecordBuilders, 'screenedContentOf' | 'attributesSentence'>): string | undefined {
  const s = b.screenedContentOf({ screened_content: row.screenedContent });
  return b.attributesSentence(detailsOf(s?.attributes ?? row.attributes));
}

/** trades.ts cashForRecord, from the row. */
export function cashFact(t: TradeRowFacts): { amount: number; ccy: string; paidBy: 'proposer' | 'accepter' } | undefined {
  if (t.cashAmount === undefined || !t.cashCcy || !t.cashFrom) return undefined;
  if (!Number.isFinite(t.cashAmount) || t.cashAmount <= 0) return undefined;
  return { amount: t.cashAmount, ccy: t.cashCcy, paidBy: t.cashFrom === t.proposer ? 'proposer' : 'accepter' };
}

function itemFacts(items: TradeItemRow[], rows: ItemRow[], giver: string, b: TradeRecordBuilders) {
  const byId = new Map(rows.map((r) => [r.id, r]));
  return items
    .filter((i) => i.giver === giver)
    .map((i) => {
      const row = byId.get(i.cardId);
      const details = row ? detailsSentence(row, b) : undefined;
      return { thing: row ? wordsOf(row, b) : 'a thing on their list', ...(details ? { details } : {}), quantity: i.quantity };
    });
}

export interface RebuiltTradeRecord {
  /** The terms block built again, and whether its fingerprint is the one on the trade. */
  terms: { block: string; sha256: string; matched: boolean };
  /** The whole record, where a candidate had the stored fingerprint. */
  receipt?: { block: string; sha256: string };
  /** How many whole-record candidates were tried. */
  tried: number;
}

/** Build the terms and the record again. Pure, given the builders. */
export function rebuildTradeRecord(
  t: TradeRowFacts,
  items: TradeItemRow[],
  rows: ItemRow[],
  b: TradeRecordBuilders,
): RebuiltTradeRecord {
  const fromProposer = itemFacts(items, rows, t.proposer, b);
  const fromAccepter = itemFacts(items, rows, t.recipient, b);
  const cash = cashFact(t);
  const facts = { fromProposer, fromAccepter, ...(cash ? { cash } : {}), ...(t.note ? { note: t.note } : {}) };
  const terms = b.tradeTermsFrom(facts);
  const out: RebuiltTradeRecord = { terms: { ...terms, matched: !!t.termsSha256 && terms.sha256 === t.termsSha256 }, tried: 0 };
  if (t.acceptedAt && t.receiptSha256) {
    // As db.ts pgTimeMs reads a Postgres time: the raw string first, the repair second.
    const raw = Date.parse(t.acceptedAt);
    const base = Number.isFinite(raw) ? raw : Date.parse(t.acceptedAt.replace(' ', 'T').replace(/([+-]\d{2})$/, '$1:00'));
    for (const ms of [base, base + 60_000, base - 60_000]) {
      if (!Number.isFinite(ms)) continue;
      out.tried++;
      const built = b.tradeReceiptFrom({ at: new Date(ms), ...facts, confirmed: [] });
      if (built.sha256 === t.receiptSha256) {
        out.receipt = built;
        break;
      }
    }
  }
  return out;
}
