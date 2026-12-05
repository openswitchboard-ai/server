/**
 * WHAT THE DATABASE SAYS ABOUT A TRADE (migrations 074, 075, 080).
 *
 * Reads only, through the RDS Data API the rest of the suite uses (db.ts).
 * Every row here belongs to the two accounts a run minted. The record of an
 * accepted trade is kept as a fingerprint, never as words (src/domain/trades.ts),
 * so what can be read is who was sent one and the fingerprints themselves;
 * tradeRecord.ts builds the words again with the server's own functions.
 */
import { dbExec } from '../integration/helpers.js';

const one = (v: unknown): string | undefined => (v === null || v === undefined ? undefined : String(v));

function json(v: unknown): unknown {
  if (v === null || v === undefined) return undefined;
  try {
    return JSON.parse(String(v));
  } catch {
    return undefined;
  }
}

export interface PairingFacts {
  id: string;
  state: string;
  live: boolean;
  tradeBothWays: boolean;
  anchorMatchId?: string;
  endedVia?: string;
  createdAt: string;
}

/** The newest pairing between the two accounts made since the run began, whatever its state. */
export async function pairingBetween(a: string, b: string, sinceIso: string): Promise<PairingFacts | undefined> {
  const rows = await dbExec(
    `SELECT id::text, state, live, (trade_to_lo AND trade_to_hi), anchor_match_id::text, ended_via, created_at::text
       FROM pairings
      WHERE account_lo = LEAST(:a::uuid, :b::uuid) AND account_hi = GREATEST(:a::uuid, :b::uuid)
        AND created_at > :since::timestamptz
      ORDER BY created_at DESC LIMIT 1`,
    [
      { name: 'a', value: a },
      { name: 'b', value: b },
      { name: 'since', value: sinceIso },
    ],
  );
  const r = rows[0];
  if (!r) return undefined;
  return {
    id: String(r[0]),
    state: String(r[1]),
    live: r[2] === true || String(r[2]) === 'true',
    tradeBothWays: r[3] === true || String(r[3]) === 'true',
    ...(one(r[4]) ? { anchorMatchId: one(r[4]) } : {}),
    ...(one(r[5]) ? { endedVia: one(r[5]) } : {}),
    createdAt: String(r[6]),
  };
}

export interface TradeRowFacts {
  id: string;
  proposer: string;
  recipient: string;
  state: string;
  cashAmount?: number;
  cashCcy?: string;
  cashFrom?: string;
  /** The proposer's own words, where any went with it. */
  note?: string;
  sentAt?: string;
  sentVia?: string;
  acceptedAt?: string;
  acceptedBy?: string;
  acceptedVia?: string;
  termsSha256?: string;
  receiptSha256?: string;
  supersedes?: string;
  closedBecause?: string;
  createdAt: string;
}

/** Every trade on the pairing, oldest first. */
export async function tradesOn(pairingId: string): Promise<TradeRowFacts[]> {
  const rows = await dbExec(
    `SELECT id::text, proposer_account::text, recipient_account::text, state,
            cash_amount::text, cash_ccy, cash_from::text, note::text,
            sent_at::text, sent_via, accepted_at::text, accepted_by::text, accepted_via,
            terms_sha256, receipt_sha256, supersedes::text, closed_because, created_at::text
       FROM trade_proposals WHERE pairing_id = :p::uuid ORDER BY created_at`,
    [{ name: 'p', value: pairingId }],
  );
  return rows.map((r) => {
    const note = json(r[7]) as { text?: unknown } | string | undefined;
    const noteText = typeof note === 'string' ? note : typeof note?.text === 'string' ? note.text : undefined;
    return {
      id: String(r[0]),
      proposer: String(r[1]),
      recipient: String(r[2]),
      state: String(r[3]),
      ...(one(r[4]) !== undefined ? { cashAmount: Number(r[4]) } : {}),
      ...(one(r[5]) ? { cashCcy: one(r[5]) } : {}),
      ...(one(r[6]) ? { cashFrom: one(r[6]) } : {}),
      ...(noteText ? { note: noteText } : {}),
      ...(one(r[8]) ? { sentAt: one(r[8]) } : {}),
      ...(one(r[9]) ? { sentVia: one(r[9]) } : {}),
      ...(one(r[10]) ? { acceptedAt: one(r[10]) } : {}),
      ...(one(r[11]) ? { acceptedBy: one(r[11]) } : {}),
      ...(one(r[12]) ? { acceptedVia: one(r[12]) } : {}),
      ...(one(r[13]) ? { termsSha256: one(r[13]) } : {}),
      ...(one(r[14]) ? { receiptSha256: one(r[14]) } : {}),
      ...(one(r[15]) ? { supersedes: one(r[15]) } : {}),
      ...(one(r[16]) ? { closedBecause: one(r[16]) } : {}),
      createdAt: String(r[17]),
    };
  });
}

export interface TradeItemRow {
  cardId: string;
  giver: string;
  quantity: number;
}

/** What goes each way on one trade, in the order the server reads it (created_at, card_id). */
export async function tradeItems(tradeId: string): Promise<TradeItemRow[]> {
  const rows = await dbExec(
    `SELECT card_id::text, giver_account::text, quantity FROM trade_proposal_items
      WHERE proposal_id = :t::uuid ORDER BY created_at, card_id`,
    [{ name: 't', value: tradeId }],
  );
  return rows.map((r) => ({ cardId: String(r[0]), giver: String(r[1]), quantity: Number(r[2]) }));
}

/** One list item as the trade and the record read it. */
export interface ItemRow {
  id: string;
  accountId: string;
  kind: string | null;
  category: string;
  attributes: Record<string, unknown>;
  screenedContent?: unknown;
  quantityGone: number;
  state: string;
  withdrawnBecause?: string;
  listId?: string;
}

export async function itemRows(cardIds: string[]): Promise<ItemRow[]> {
  if (!cardIds.length) return [];
  const rows = await dbExec(
    `SELECT id::text, account_id::text, kind, category, attributes::text, screened_content::text,
            quantity_gone, lifecycle_state, withdrawn_because, list_id::text
       FROM cards WHERE id = ANY(string_to_array(:ids, ',')::uuid[])`,
    [{ name: 'ids', value: cardIds.join(',') }],
  );
  return rows.map((r) => ({
    id: String(r[0]),
    accountId: String(r[1]),
    kind: one(r[2]) ?? null,
    category: String(r[3]),
    attributes: (json(r[4]) as Record<string, unknown>) ?? {},
    ...(json(r[5]) !== undefined ? { screenedContent: json(r[5]) } : {}),
    quantityGone: Number(r[6] ?? 0),
    state: String(r[7]),
    ...(one(r[8]) ? { withdrawnBecause: one(r[8]) } : {}),
    ...(one(r[9]) ? { listId: one(r[9]) } : {}),
  }));
}

/** The record emails for one trade: one row per person, keyed receipt:<trade>:<account>. */
export async function tradeRecordEmails(tradeId: string): Promise<{ accountId: string; status: string }[]> {
  const rows = await dbExec(
    `SELECT account_id::text, status FROM email_sends
      WHERE template = 'receipt' AND dedupe_key LIKE :k ORDER BY created_at`,
    [{ name: 'k', value: `receipt:${tradeId}:%` }],
  );
  return rows.map((r) => ({ accountId: String(r[0]), status: String(r[1]) }));
}

/** Figure offers (the sale road) on any introduction between the two, for the money-alone evidence. */
export async function offersBetween(a: string, b: string, sinceIso: string): Promise<{ amount: number; state: string }[]> {
  const rows = await dbExec(
    `SELECT o.amount::text, o.state FROM offers o JOIN matches m ON m.id = o.match_id
      WHERE m.account_want = ANY(ARRAY[:a::uuid, :b::uuid]) AND m.account_have = ANY(ARRAY[:a::uuid, :b::uuid])
        AND o.created_at > :since::timestamptz`,
    [
      { name: 'a', value: a },
      { name: 'b', value: b },
      { name: 'since', value: sinceIso },
    ],
  );
  return rows.map((r) => ({ amount: Number(r[0]), state: String(r[1]) }));
}

/** Any settlement started between these accounts since the run began (safe hands; a top-up has none). */
export async function settlementsBy(accounts: string[], sinceIso: string): Promise<number> {
  try {
    const rows = await dbExec(
      `SELECT count(*)::int FROM settlements
        WHERE (buyer_account = ANY(string_to_array(:ids, ',')::uuid[]) OR seller_account = ANY(string_to_array(:ids, ',')::uuid[]))
          AND created_at > :since::timestamptz`,
      [
        { name: 'ids', value: accounts.join(',') },
        { name: 'since', value: sinceIso },
      ],
    );
    return Number(rows[0]?.[0] ?? 0);
  } catch {
    return -1;
  }
}
