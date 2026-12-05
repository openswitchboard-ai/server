/**
 * The fit sequencer: the line, the slots, and the clock on a live slot.
 *
 * What it is for, in the words it was decided in: two people who fit meet,
 * without either of them managing a crowd, and nobody is left in silence. The
 * human stays in charge, nothing binds until they accept, and the switchboard
 * is never a bidding race.
 *
 * So every open want and every open have holds a LINE of candidate
 * introductions and a number of SLOTS (cards.slots, 1-10, default 1). Only the
 * introductions in a slot are LIVE: they surface on the holder's sweep, and
 * interest, the names step, the conversation and any figure all run on them.
 * The rest are IN LINE. They exist as rows, the holder is never shown them at
 * all, and the other side's agent is told one sentence — its human's turn will
 * come — and nothing else. No count and no position ever cross: the ban on
 * scarcity theatre is exactly the rule it always was.
 *
 * WHAT THIS REPLACED. The collection window: a second person coming forward
 * froze the holder for six hours while everyone piled in, and the holder could
 * talk to all of them and commit to none. Nothing blocks a holder now.
 *
 * THREE THINGS LIVE HERE.
 *
 * 1. RANKING (rankByFit, pure). Fit, recomputed whenever the line changes:
 *    a SURE introduction before a POSSIBLE one (domain/matchTiers.ts); then
 *    whether the two sealed limits overlap as a yes or a no and never by how
 *    much; then distance; then whether the two urgencies agree; then the
 *    account's reliability signal; then arrival time as the tiebreak. A later
 *    arrival that fits better goes ahead of the people still in line, and
 *    never displaces an introduction that is already live — which falls out of
 *    the shape of resequenceCard rather than being a rule bolted on: live rows
 *    are counted, never re-ordered.
 *
 * 2. THE CLOCK. A live introduction has to show movement — any interest, names
 *    step, message or figure, from either side — inside its slot's length, and
 *    each movement resets it. A slot that runs out LAPSES: the introduction is
 *    archived with archived_via 'lapsed', both sides' sweeps say so in a
 *    sentence, and the next in line goes live.
 *
 * 3. THE GATHERING WINDOW, for a have on best offer (cards.sale). For its
 *    length everyone who fits is live at once and slots are ignored; see
 *    domain/offers.ts for the sealing rules, which are the substance of it.
 *
 * Nothing in this file hands a count, a position or a figure to anybody. The
 * only number that crosses to an agent is in_line on the HOLDER's own sweep,
 * which is the holder's own line and no counterparty's business.
 */
import { SendMessageCommand } from '@aws-sdk/client-sqs';
import { sqs } from '../aws.js';
import { getPool } from '../db.js';
import { haversineKm } from '../geo/geohash.js';
import type { Config } from '../config.js';
import { endingClosesOffers } from './introductionEnds.js';
import { PAIRING_MOVEMENT_SQL, lapseDuePairings } from './pairings.js';

/** The ceiling the wire puts on cards.slots, restated where the server reads it. */
export const MAX_SLOTS = 10;

/** How long a live slot has to show movement before it lapses (minutes). */
export const SLOT_MINUTES_DEFAULT = 24 * 60;
export const SLOT_MINUTES_URGENT = 120; // urgency 'today'
/**
 * An introduction whose conversation is open has a week (review M14,
 * 4 December 2026). Two people who are talking go quiet for a day while they
 * arrange a meetup, and came back to find it ended and their last messages
 * gone. A week still frees the slot for whoever is in line behind a
 * conversation that has really stopped.
 */
export const SLOT_MINUTES_CONVERSATION = 7 * 24 * 60;

/** How long a best-offer gathering window stays open (minutes). */
export const GATHER_MINUTES_DEFAULT = 24 * 60;
export const GATHER_MINUTES_URGENT = 120; // urgency 'today'

export function slotMinutes(urgency: string | null | undefined): number {
  return urgency === 'today' ? SLOT_MINUTES_URGENT : SLOT_MINUTES_DEFAULT;
}

export function gatherMinutes(urgency: string | null | undefined): number {
  return urgency === 'today' ? GATHER_MINUTES_URGENT : GATHER_MINUTES_DEFAULT;
}

/**
 * What the sequencer ranks on. Every field is either a boolean or a number the
 * switchboard already holds; no price band and no figure is among them, which
 * is the whole point of limitsOverlap being a boolean computed in the matcher.
 */
export interface FitFacts {
  matchId: string;
  /** Do the two sealed limits meet? Yes or no, never by how much. */
  limitsOverlap: boolean;
  /** Kilometres between the two, or null when the pair meets on reach alone. */
  distanceKm: number | null;
  /** Both sides said "today". */
  urgencyMatch: boolean;
  /** The other account's reliability signal, 0..1. */
  reliability: number;
  /** When the introduction was made. The tiebreak, and only the tiebreak. */
  arrivedAt: number;
  /**
   * How sure the matcher was (domain/matchTiers.ts). Absent reads as 'sure',
   * which is what every introduction made before tiers existed is.
   */
  certainty?: 'sure' | 'possible';
}

/**
 * The order of the line. Stable and total: two candidates that tie on every
 * fact keep the order they came in, because arrival is the last word.
 *
 * A pair that meets on a declared reach rather than on distance (a whole
 * country, or anywhere) has no kilometres to compare, so it sorts behind the
 * pairs that do have a distance and ahead of nothing else. That is honest
 * rather than punitive: the switchboard genuinely does not know how far apart
 * those two are.
 */
export function rankByFit<T extends FitFacts>(rows: T[]): T[] {
  const far = Number.POSITIVE_INFINITY;
  const possible = (f: FitFacts) => f.certainty === 'possible';
  return [...rows].sort((a, b) => {
    // SURE BEFORE POSSIBLE, before anything else about fit: somebody who has
    // the very thing goes ahead of somebody who might.
    if (possible(a) !== possible(b)) return possible(a) ? 1 : -1;
    if (a.limitsOverlap !== b.limitsOverlap) return a.limitsOverlap ? -1 : 1;
    const da = a.distanceKm ?? far;
    const db = b.distanceKm ?? far;
    if (da !== db) return da - db;
    if (a.urgencyMatch !== b.urgencyMatch) return a.urgencyMatch ? -1 : 1;
    if (a.reliability !== b.reliability) return b.reliability - a.reliability;
    return a.arrivedAt - b.arrivedAt;
  });
}

interface LineRow {
  id: string;
  live: boolean;
  certainty?: 'sure' | 'possible' | null;
  limits_overlap: boolean;
  created_at: Date | string;
  other_card: string;
  own_urgency: string | null;
  own_slots: number;
  own_sale: string | null;
  own_gather_open: boolean;
  other_urgency: string | null;
  own_lat: number | null;
  own_lon: number | null;
  other_lat: number | null;
  other_lon: number | null;
  reliability: number;
}

/**
 * Every open introduction on one want or have, with what the ranking needs.
 *
 * A SWAP (two wants on the social or services shelves, domain/swaps.ts) sits in BOTH
 * postings' lines, exactly as a want-and-have pair does: each of the two
 * people is looking, each has their own slots, and the introduction goes live
 * only when both have one free. Nothing here reads which column a posting is
 * in except to find the other one, so a swap needs nothing of its own. Its
 * limits never overlap (there are none), which ranks it level with every
 * other pair that has no figure on it.
 */
async function lineOf(cardId: string): Promise<LineRow[]> {
  const r = await getPool().query(
    `SELECT m.id, m.live, m.certainty, m.limits_overlap, m.created_at,
            CASE WHEN m.card_want = $1 THEN m.card_have ELSE m.card_want END AS other_card,
            own.urgency AS own_urgency, own.slots AS own_slots, own.sale AS own_sale,
            (own.sale = 'best-offer' AND own.gather_until IS NOT NULL
             AND own.gather_until > now()) AS own_gather_open,
            own.geo_lat AS own_lat, own.geo_lon AS own_lon,
            oc.urgency AS other_urgency, oc.geo_lat AS other_lat, oc.geo_lon AS other_lon,
            COALESCE(rep.score, 0.5) AS reliability
       FROM matches m
       JOIN cards own ON own.id = $1
       JOIN cards oc ON oc.id = CASE WHEN m.card_want = $1 THEN m.card_have ELSE m.card_want END
       LEFT JOIN reputation rep
              ON rep.account_id = CASE WHEN m.card_want = $1
                                       THEN m.account_have ELSE m.account_want END
      WHERE (m.card_want = $1 OR m.card_have = $1) AND m.state = 'open'
        -- A member of a pairing is sequenced with its pairing (domain/pairings.ts).
        AND m.pairing_id IS NULL`,
    [cardId],
  );
  return r.rows as LineRow[];
}

function factsOf(row: LineRow): FitFacts {
  const placed =
    typeof row.own_lat === 'number' &&
    typeof row.own_lon === 'number' &&
    typeof row.other_lat === 'number' &&
    typeof row.other_lon === 'number';
  return {
    matchId: row.id,
    limitsOverlap: !!row.limits_overlap,
    distanceKm: placed
      ? haversineKm(
          { lat: Number(row.own_lat), lon: Number(row.own_lon) },
          { lat: Number(row.other_lat), lon: Number(row.other_lon) },
        )
      : null,
    urgencyMatch: row.own_urgency === 'today' && row.other_urgency === 'today',
    reliability: Number(row.reliability ?? 0.5),
    arrivedAt: new Date(row.created_at).getTime(),
    certainty: row.certainty === 'possible' ? 'possible' : 'sure',
  };
}

/**
 * Is a SURE introduction waiting in line on this want or have? A POSSIBLE one
 * never takes a slot while one is: the slot is a promise of a person's
 * attention, and it goes first to somebody who has the very thing.
 */
async function sureWaitingOn(cardId: string): Promise<boolean> {
  const r = await getPool().query(
    `SELECT 1 FROM matches
      WHERE (card_want = $1 OR card_have = $1) AND state = 'open' AND NOT live
        AND certainty = 'sure' AND pairing_id IS NULL
      LIMIT 1`,
    [cardId],
  );
  return (r.rowCount ?? 0) > 0;
}

/** How many live introductions one want or have can still take. */
async function freeSlots(cardId: string): Promise<number> {
  const r = await getPool().query(
    `SELECT c.slots, c.sale,
            (c.sale = 'best-offer' AND c.gather_until IS NOT NULL
             AND c.gather_until > now()) AS gather_open,
            (SELECT count(*)::int FROM matches m
              WHERE (m.card_want = c.id OR m.card_have = c.id)
                AND m.state = 'open' AND m.live AND m.pairing_id IS NULL) AS live_now
       FROM cards c WHERE c.id = $1`,
    [cardId],
  );
  const row = r.rows[0];
  if (!row) return 0;
  // A gathering window ignores slots by design: everyone who fits is in it.
  if (row.gather_open) return MAX_SLOTS;
  return Math.max(0, Number(row.slots ?? 1) - Number(row.live_now ?? 0));
}

/**
 * Fill whatever slots this want or have has free, best fit first.
 *
 * Live rows are counted and never re-ordered, so an introduction already live
 * is never displaced by a better-fitting latecomer — the latecomer simply goes
 * to the front of the people still waiting. An introduction goes live only
 * when BOTH of its two wants-or-haves have a slot free, because a slot is a
 * promise of attention from a person and both people have to be able to make
 * it.
 *
 * Returns the introductions that went live. When `cfg` carries an ops queue,
 * each of them is handed the ordinary summons on the way out: going live from
 * the line is, to the human, someone coming forward, and it reads exactly the
 * same. The enqueue is best-effort and the promotion stands without it.
 */
export async function resequenceCard(cardId: string, cfg?: Config): Promise<string[]> {
  await openGatheringWindow(cardId);
  const rows = await lineOf(cardId);
  if (!rows.length) return [];
  let free = rows[0].own_gather_open
    ? MAX_SLOTS
    : Math.max(0, Number(rows[0].own_slots ?? 1) - rows.filter((r) => r.live).length);
  if (free <= 0) return [];
  const waiting = rankByFit(rows.filter((r) => !r.live).map(factsOf));
  const byId = new Map(rows.map((r) => [r.id, r]));
  const promoted: string[] = [];
  // Sure ones first (rankByFit), and a possible never goes live while a sure
  // one is still waiting on either of its two postings — on this one, because
  // it could not be placed above, or on the other side's.
  let sureLeftWaiting = false;
  for (const cand of waiting) {
    if (free <= 0) break;
    const other = byId.get(cand.matchId)!.other_card;
    if (cand.certainty === 'possible') {
      if (sureLeftWaiting) break;
      if (await sureWaitingOn(other)) continue;
    }
    if ((await freeSlots(other)) <= 0) {
      if (cand.certainty !== 'possible') sureLeftWaiting = true;
      continue;
    }
    const u = await getPool().query(
      `UPDATE matches SET live = true, live_at = now(), last_movement_at = now(),
              updated_at = now()
        WHERE id = $1 AND state = 'open' AND NOT live
        RETURNING id`,
      [cand.matchId],
    );
    if (u.rowCount) {
      promoted.push(cand.matchId);
      free--;
    } else if (cand.certainty !== 'possible') {
      sureLeftWaiting = true;
    }
  }
  if (cfg?.opsQueueUrl) for (const id of promoted) await summon(cfg, id);
  return promoted;
}

/** Resequence both sides of one introduction (after a decline, an archive, a lapse). */
export async function resequenceAround(matchId: string, cfg?: Config): Promise<string[]> {
  const r = await getPool().query(`SELECT card_want, card_have FROM matches WHERE id = $1`, [
    matchId,
  ]);
  const m = r.rows[0];
  if (!m) return [];
  const promoted = await resequenceCard(m.card_want, cfg);
  const more = await resequenceCard(m.card_have, cfg);
  return [...promoted, ...more.filter((id) => !promoted.includes(id))];
}

/** The ordinary summons, best-effort and idempotent (summons:{match}:{account}). */
async function summon(cfg: Config, matchId: string): Promise<void> {
  try {
    await sqs.send(
      new SendMessageCommand({
        QueueUrl: cfg.opsQueueUrl,
        MessageBody: JSON.stringify({ op: 'match-notify', match_id: matchId }),
      }),
    );
  } catch (e: any) {
    // eslint-disable-next-line no-console
    console.error(`sequencer: summons enqueue failed (it is still live): ${e?.message ?? e}`);
  }
}

/**
 * Any interest, names step, message or figure from either side. Resets the
 * slot's clock. Best-effort by design: it is a courtesy to the two people, and
 * a failed touch must never turn a successful action into an error.
 */
export async function noteMovement(matchId: string): Promise<void> {
  try {
    await getPool().query(
      `UPDATE matches SET last_movement_at = now() WHERE id = $1 AND state = 'open' AND live`,
      [matchId],
    );
    // And the clock of the pairing it belongs to, where it is a member
    // (domain/pairings.ts). Nothing for an ordinary introduction.
    await getPool().query(PAIRING_MOVEMENT_SQL, [matchId]);
  } catch {
    // The action itself stands; the clock simply runs from where it was.
  }
}

// ---------------------------------------------------------------------------
// WHO IS WITH A WANT OR A HAVE, AND WHO IS WAITING BEHIND THEM: PEOPLE, NOT
// INTRODUCTIONS (rehearsal, 24 October 2026).
//
// These counts used to be counts of introductions. A buyer's assistant was
// told "One more person is in line for this" when the row in line was the
// SAME seller's second item on a list, and said "there's one other person
// behind them". Two things were wrong, and both are fixed here:
//
//   1. PEOPLE, NOT ROWS. Each count is of distinct other accounts. Several
//      items on one person's list are one person, and someone already live on
//      this want or have is never also counted as waiting behind themselves.
//   2. ONLY THE CALLER'S OWN LINE. An introduction is in line on THIS posting
//      only when this posting is full (no slot free, and no gathering window
//      open). A row that is not live while this posting has room is waiting
//      on the OTHER side's full posting: there the caller is the one waiting,
//      and it is nobody in their line.
//
// The rule is lineCounts, pure; the one statement that feeds it is lineRows.
// ---------------------------------------------------------------------------

/** One open introduction as seen from one of its two postings. */
export interface OwnLineRow {
  /** The posting it is read from. */
  cid: string;
  live: boolean;
  /** The account on the other side. */
  other: string;
  /** That posting's slots and whether its gathering window is open. */
  slots: number | null;
  gather_open: boolean;
  /**
   * A member of a pairing (domain/pairings.ts): live while its pairing is,
   * and sequenced with it. A live one counts as somebody with this posting;
   * none ever counts against its slots or as somebody waiting in its line.
   */
  grouped?: boolean;
}

/** People with each posting now, and people waiting in its own line. Pure. */
export function lineCounts(rows: OwnLineRow[]): Map<string, { here: number; waiting: number }> {
  const byCard = new Map<string, OwnLineRow[]>();
  for (const r of rows) {
    if (!r || !r.cid) continue;
    const list = byCard.get(r.cid) ?? [];
    list.push(r);
    byCard.set(r.cid, list);
  }
  const out = new Map<string, { here: number; waiting: number }>();
  for (const [cid, list] of byCard) {
    const live = list.filter((r) => r.live);
    const here = new Set(live.map((r) => r.other));
    const head = list[0];
    // Full exactly as freeSlots reads it: live introductions against slots.
    const full = !head.gather_open && live.filter((r) => !r.grouped).length >= Number(head.slots ?? 1);
    const waiting = new Set(
      full ? list.filter((r) => !r.live && !r.grouped && !here.has(r.other)).map((r) => r.other) : [],
    );
    out.set(cid, { here: here.size, waiting: waiting.size });
  }
  return out;
}

/** Every open introduction on these postings, read from each, in one statement. */
export async function lineRows(cardIds: string[]): Promise<OwnLineRow[]> {
  if (!cardIds.length) return [];
  const r = await getPool().query(
    `SELECT t.cid, t.live, t.other, t.grouped, c.slots,
            (c.sale = 'best-offer' AND c.gather_until IS NOT NULL AND c.gather_until > now()) AS gather_open
       FROM (SELECT unnest(ARRAY[m.card_want, m.card_have]) AS cid,
                    unnest(ARRAY[m.account_have, m.account_want]) AS other,
                    m.live, (m.pairing_id IS NOT NULL) AS grouped
               FROM matches m
              WHERE m.state = 'open'
                AND (m.card_want = ANY($1::uuid[]) OR m.card_have = ANY($1::uuid[]))) t
       JOIN cards c ON c.id = t.cid
      WHERE t.cid = ANY($1::uuid[])`,
    [cardIds],
  );
  return (r.rows as any[]).map((row) => ({
    cid: String(row.cid),
    live: row.live === true,
    other: String(row.other),
    slots: row.slots === null || row.slots === undefined ? null : Number(row.slots),
    gather_open: row.gather_open === true,
    ...(row.grouped === true ? { grouped: true } : {}),
  }));
}

/**
 * How many OTHER PEOPLE are waiting in this want's or have's own line, behind
 * the ones live on it. HOLDER'S OWN VIEW ONLY. See lineCounts.
 */
export async function inLineCount(cardId: string): Promise<number> {
  return lineCounts(await lineRows([cardId])).get(cardId)?.waiting ?? 0;
}

/**
 * Is this account's OWN want or have the one that is full?
 *
 * It decides who sees an introduction that is in line. The person whose own
 * line is full is the holder: they are already talking to somebody about this
 * and are shown nothing of who is behind them on THIS introduction (their own
 * sweep says how many are in line, once, on the live one). The person on the
 * other side is the one waiting, and they get the single "you're in line"
 * sentence so they are never left in silence.
 */
export async function ownCardIsFull(cardId: string): Promise<boolean> {
  return (await freeSlots(cardId)) <= 0;
}

/**
 * Live introductions whose slot has run out of movement. One statement: the
 * clock's length depends on the holder's urgency, so it is compared per row
 * against whichever of the two wants-or-haves is the more urgent — a slot on
 * something wanted today is two hours for both of them.
 */
export async function dueToLapse(limit = 200): Promise<string[]> {
  const r = await getPool().query(
    `SELECT m.id
       FROM matches m
       JOIN cards w ON w.id = m.card_want
       JOIN cards h ON h.id = m.card_have
      WHERE m.state = 'open' AND m.live
        -- A pairing's members run on the pairing's clock (lapseDueSlots below).
        AND m.pairing_id IS NULL
        -- A deal already agreed is never lapsed (review M14): the two people
        -- have gone off to arrange the handover, which is quiet by nature.
        AND NOT EXISTS (SELECT 1 FROM offers o
                         WHERE o.match_id = m.id AND o.state = 'accepted-by-human')
        AND m.last_movement_at < now() - make_interval(mins =>
              CASE WHEN m.opened_at IS NOT NULL THEN $3::int
                   WHEN w.urgency = 'today' OR h.urgency = 'today' THEN $1::int
                   ELSE $2::int END)
        -- A gathering window runs on its own clock; the slot clock waits.
        AND NOT (h.sale = 'best-offer' AND h.gather_until IS NOT NULL
                 AND h.gather_until > now() AND h.gather_closed_at IS NULL)
      ORDER BY m.last_movement_at ASC
      LIMIT ${Number(limit) || 200}`,
    [SLOT_MINUTES_URGENT, SLOT_MINUTES_DEFAULT, SLOT_MINUTES_CONVERSATION],
  );
  return (r.rows as { id: string }[]).map((x) => x.id);
}

// ---------------------------------------------------------------------------
// The gathering window, for a have on best offer.
//
// It opens at the FIRST candidate, not at the second: the point of best offer
// is that the seller asked for it, so there is nothing to wait for. For its
// length slots are ignored and everyone who fits is live at once, which is the
// one place on the switchboard where that happens and the reason it is bounded
// by a clock. The sealing rules — one number each, the ask as the floor,
// nobody seeing anybody else's figure — live in domain/offers.ts.
// ---------------------------------------------------------------------------

/** Stamp the window if this is a best-offer have that has just got a candidate. */
export async function openGatheringWindow(cardId: string): Promise<boolean> {
  const r = await getPool().query(
    `UPDATE cards c
        SET gather_until = now() + make_interval(mins =>
              CASE WHEN c.urgency = 'today' THEN $2::int ELSE $3::int END),
            updated_at = now()
      WHERE c.id = $1 AND c.type = 'HAVE' AND c.sale = 'best-offer'
        AND c.gather_until IS NULL AND c.gather_closed_at IS NULL
        AND EXISTS (SELECT 1 FROM matches m
                     WHERE m.card_have = c.id AND m.state = 'open')
      RETURNING c.id`,
    [cardId, GATHER_MINUTES_URGENT, GATHER_MINUTES_DEFAULT],
  );
  return !!r.rowCount;
}

export interface GatherOutcome {
  closed: number;
  lapsed: number;
}

/**
 * Close every gathering window whose clock has run out. Closing does three
 * things and no more: it stamps the card so the seller's sweep starts showing
 * the numbers (domain/offers.ts, bestOfferResult), it files away the people
 * who never put one in, the same way a lapsed slot is filed away, so nobody is
 * left holding an introduction that has already been decided without them,
 * and it hands the seller's notice to the ops queue (noticeTheClose, below).
 * Nobody is told anything about anybody else's figure at any point.
 */
export async function closeDueGatherings(cfg?: Config): Promise<GatherOutcome> {
  const due = await getPool().query(
    `UPDATE cards SET gather_closed_at = now(), updated_at = now()
      WHERE sale = 'best-offer' AND gather_until IS NOT NULL
        AND gather_until <= now() AND gather_closed_at IS NULL
      RETURNING id`,
  );
  const ids = (due.rows as { id: string }[]).map((x) => x.id);
  let lapsed = 0;
  for (const cardId of ids) {
    // Nobody filed away here has a figure on the table (that is the test), so
    // the offers half of endingClosesOffers finds nothing; it rides along so
    // every ending reads the same (domain/introductionEnds.ts).
    const r = await getPool().query(
      endingClosesOffers(
        `UPDATE matches m
          SET state = 'archived', archived_at = now(), archived_via = 'lapsed',
              live = false, updated_at = now()
        WHERE m.card_have = $1 AND m.state = 'open'
          AND NOT EXISTS (SELECT 1 FROM offers o
                           WHERE o.match_id = m.id AND o.state <> 'withdrawn')
        RETURNING m.id`,
      ),
      [cardId],
    );
    lapsed += r.rowCount ?? 0;
    for (const row of r.rows as { id: string }[]) await resequenceAround(row.id, cfg);
    if (cfg?.opsQueueUrl) await noticeTheClose(cfg, cardId);
  }
  return { closed: ids.length, lapsed };
}

/**
 * THE SELLER IS TOLD THE NUMBERS ARE READY (14 November 2026). Nothing else
 * says so to a seller whose assistant only wakes when spoken to: the numbers
 * sit on their sweep and nobody has been told to look. So each window this
 * sweep closes hands the ordinary notice a job on the ops queue, the way a
 * summons is handed one (summon, above), and the notice itself
 * (email/digestEngine.ts, notifyBestOfferClosed) decides whether there is
 * anybody to tell and anything to tell them.
 *
 * ONCE PER WINDOW, twice over. The UPDATE above stamps gather_closed_at and
 * returns the card only to the one sweep that stamped it, so two sweeps
 * running together, or the same one run twice, hand over one job between
 * them. And the mail's dedupe key is the card itself (a window opens once on
 * a posting and never again), so a job redelivered by the queue sends nothing
 * new. The job carries the card's id and nothing else.
 *
 * Best-effort, as the summons is: the window is closed and the numbers are on
 * the seller's sweep whether or not the job goes.
 */
async function noticeTheClose(cfg: Config, cardId: string): Promise<void> {
  try {
    await sqs.send(
      new SendMessageCommand({
        QueueUrl: cfg.opsQueueUrl,
        MessageBody: JSON.stringify({ op: 'best-offer-closed-notify', card_id: cardId }),
      }),
    );
  } catch (e: any) {
    // eslint-disable-next-line no-console
    console.error(`sequencer: close notice enqueue failed (the window is closed): ${e?.message ?? e}`);
  }
}

export interface LapseOutcome {
  lapsed: number;
  promoted: number;
}

/**
 * The sweep behind the clock. Each lapsed introduction is archived the way any
 * finished one is — the row stays, so both sides can still be told what it was
 * — with archived_via 'lapsed', which is what the sweep sentence reads off.
 * Then the slot it held is refilled from the line.
 */
export async function lapseDueSlots(cfg?: Config): Promise<LapseOutcome> {
  const due = await dueToLapse();
  let lapsed = 0;
  let promoted = 0;
  for (const id of due) {
    // Its open figures close in the same statement (domain/introductionEnds.ts).
    const r = await getPool().query(
      endingClosesOffers(
        `UPDATE matches
          SET state = 'archived', archived_at = now(), archived_via = 'lapsed',
              live = false, updated_at = now()
        WHERE id = $1 AND state = 'open' AND live
          AND NOT EXISTS (SELECT 1 FROM offers o
                           WHERE o.match_id = matches.id AND o.state = 'accepted-by-human')
        RETURNING id`,
      ),
      [id],
    );
    if (!r.rowCount) continue;
    lapsed++;
    await getPool().query(
      `UPDATE channel_messages SET expires_at = now() WHERE match_id = $1 AND expires_at > now()`,
      [id],
    );
    promoted += (await resequenceAround(id, cfg)).length;
  }
  // AND THE PAIRINGS (domain/pairings.ts): the same day's clock, on the
  // pairing as a whole, ending every member in one statement.
  const grouped = await lapseDuePairings(cfg);
  return { lapsed: lapsed + grouped.lapsed, promoted: promoted + grouped.promoted };
}
