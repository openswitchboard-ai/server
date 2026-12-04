/**
 * Digest engine (phase 0.E): assembles per-user email from real rows.
 *
 *  - Match summons: immediate sends fire per match (notifyMatchCreated, via
 *    the ops queue); daily/weekly settings batch the count on the matching
 *    tick; 'off' sends nothing.
 *  - Activity digest: per open card, movement in that card's (category, geo)
 *    cell — new opposite-side cards and the card's own near-misses — since
 *    the account's last digest. Cell-level counts are stated ONLY when the
 *    cell is materialised in pulse_aggregates, i.e. it clears the k-anonymity
 *    floor (k >= 10, see domain/pulse.ts). Quiet default: no activity, no
 *    email.
 *  - "Still true?" renewal: lands once per card expiry, 7 days before the
 *    account's next expiry batch. Cards whose expiry moves (amend/renew) get
 *    their notification stamp cleared and qualify again next cycle.
 *
 * Every send goes through email/send.ts (idempotent dedupe keys, suppression,
 * lint, configuration set). Counts are SQL counts — emails only ever state
 * true things from real rows.
 */
import { getPool } from '../db.js';
import { categoryLeafLabel } from '../domain/matchRules.js';
import { readersOwnThingLabel } from '../domain/matches.js';
import { accountEmail } from '../domain/counterOps.js';
import { bestOfferNumbersIn } from '../domain/offers.js';
import {
  renderBestOfferClosed,
  renderChannelWaiting,
  renderDigest,
  renderRenewal,
  renderSummons,
  renderYourMove,
  type DigestItem,
  type ReaderSide,
  type RenewalCardItem,
  type YourMoveStep,
} from './templates.js';
import { emailAccountContext, sendEmail } from './send.js';
import { signEmailToken } from './tokens.js';
import type { Config } from '../config.js';

export const RENEWAL_LEAD_DAYS = 7;

type Cadence = 'daily' | 'weekly';

const dayKey = (d = new Date()) => d.toISOString().slice(0, 10);

function isoWeekKey(d = new Date()): string {
  // ISO 8601 week number (UTC).
  const t = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
  const dayNum = t.getUTCDay() || 7;
  t.setUTCDate(t.getUTCDate() + 4 - dayNum);
  const yearStart = new Date(Date.UTC(t.getUTCFullYear(), 0, 1));
  const week = Math.ceil(((t.getTime() - yearStart.getTime()) / 86400000 + 1) / 7);
  return `${t.getUTCFullYear()}-W${String(week).padStart(2, '0')}`;
}

const periodKey = (cadence: Cadence) => (cadence === 'daily' ? dayKey() : isoWeekKey());

/**
 * Which side of a pairing this recipient is on, from the pairing row itself.
 * Every sentence that names the thing needs it: the person offering reads
 * "your mountain bike", the person looking reads "the mountain bike you are
 * after", and one email template served both until 2026-09-12. Worked out at
 * send time so nothing upstream has to carry it.
 */
function sideOf(row: { account_want: string; swap?: boolean | null }, accountId: string): ReaderSide {
  // A SWAP (domain/swaps.ts): both people posted wants, so both read "the
  // thing you are after", whichever column the row put them in.
  if (row.swap) return 'want';
  return accountId === row.account_want ? 'want' : 'have';
}

/**
 * Per-account isolation for the tick loops. One account whose send throws
 * (SES quota exhausted, throttle, bad row) must not starve every account
 * after it in the loop — in the 2026-09-01 dev incident a quota error on an
 * early account aborted the whole tick, so later accounts never even reached
 * sendEmail. Each loop catches per account, then rethrows AFTER the loop so
 * the queue job still redelivers and the failed sends retry (their 'failed'
 * rows are reclaimable — see email/send.ts), while accounts that already
 * succeeded are protected by their dedupe keys.
 */
function tickFailure(label: string, failures: number, pass?: TickPass): void {
  if (!failures) return;
  if (pass) throw new TickFailure(label, failures, pass);
  throw new Error(`${label}: ${failures} account(s) failed (will redeliver)`);
}

/**
 * A paged tick whose page finished with some accounts failed (review M20,
 * 4 December 2026). It carries the page's own result, cursor included, so the
 * ops worker can carry on to the next page AND try this one again, rather
 * than rethrowing: a rethrow lost the cursor, the same page failed on the same
 * account five times over, and every account after it got nothing, every tick.
 */
export class TickFailure extends Error {
  constructor(
    label: string,
    readonly failures: number,
    readonly pass: TickPass,
  ) {
    super(`${label}: ${failures} account(s) failed`);
  }
}

function logAccountFailure(label: string, accountId: string, e: any): void {
  // eslint-disable-next-line no-console
  console.error(
    `${label}: account ${accountId} failed (retries on redelivery): ${e?.message ?? e}`,
  );
}

// ---------------------------------------------------------------------------
// Immediate match summons (ops op 'match-notify', enqueued by the matcher).
// ---------------------------------------------------------------------------
export async function notifyMatchCreated(cfg: Config, matchId: string): Promise<void> {
  const r = await getPool().query(
    `SELECT account_want, account_have, card_want, card_have, category, created_at, certainty, swap FROM matches WHERE id = $1`,
    [matchId],
  );
  const m = r.rows[0];
  if (!m) return; // match vanished (withdrawn card cleanup) — nothing to say
  let failures = 0;
  for (const accountId of [m.account_want, m.account_have]) {
    try {
      const ctx = await emailAccountContext(cfg, accountId);
      if (ctx.freqMatches !== 'immediate') continue; // batched or off, by choice
      const to = await accountEmail(accountId, 'match-summons');
      if (!to) continue;
      // Which arrival this is on the person's own want or have. Two people
      // coming forward a minute apart used to produce two identical emails,
      // which reads as a duplicate; "a second person" says what happened.
      const ownCard = accountId === m.account_want ? m.card_want : m.card_have;
      // Compared inside SQL: a JS Date carries milliseconds, the column carries
      // microseconds, and a trimmed timestamp excludes the very match being
      // ranked, which made every arrival read as the first.
      const rank = await getPool().query(
        `SELECT count(*)::int AS n FROM matches
          WHERE (card_want = $1 OR card_have = $1) AND state = 'open'
            AND created_at <= (SELECT created_at FROM matches WHERE id = $2)`,
        [ownCard, matchId],
      );
      // The thing is named from the READER'S OWN posting — see
      // readersOwnThingLabel for why.
      const ownLabel = await readersOwnThingLabel(m, accountId);
      await sendEmail(cfg, {
        to,
        accountId,
        template: 'summons',
        kind: 'bulk',
        dedupeKey: `summons:${matchId}:${accountId}`,
        content: renderSummons(
          {
            count: 1,
            ordinal: Math.max(1, rank.rows[0]?.n ?? 1),
            categoryLabel: ctx.blind ? undefined : ownLabel,
            blind: ctx.blind,
            side: sideOf(m, accountId),
            possible: m.certainty === 'possible',
            swap: m.swap === true,
          },
          ctx.links,
        ),
      });
    } catch (e: any) {
      failures++;
      logAccountFailure('match-notify', accountId, e);
    }
  }
  tickFailure('match-notify', failures);
}

// ---------------------------------------------------------------------------
// Waiting-message nudge (ops op 'channel-nudge', enqueued by channel_send via
// domain/channelNotify.ts). Tells the recipient's human that a message is
// sitting uncollected on an open conversation, so the exchange does not stall.
// The throttle upstream decides WHETHER to enqueue; this only renders and
// sends. It respects the same suppression sendEmail enforces, and stays quiet
// for an account that has turned match mail off entirely. The nudge's own
// timestamp keys the dedupe, so a redelivered ops job coalesces while a later
// re-armed nudge (a fresh unread state) sends on its own.
// ---------------------------------------------------------------------------
export async function sendChannelWaitingNudge(
  cfg: Config,
  args: { matchId: string; channelId: string; recipientAccount: string; notifiedAt: string },
): Promise<void> {
  const r = await getPool().query(
    `SELECT category, account_want, card_want, card_have, swap FROM matches WHERE id = $1`,
    [args.matchId],
  );
  const m = r.rows[0];
  if (!m) return; // match vanished — nothing to say
  const ctx = await emailAccountContext(cfg, args.recipientAccount);
  if (ctx.freqMatches === 'off') return; // opted out of switchboard match mail
  const to = await accountEmail(args.recipientAccount, 'channel-waiting');
  if (!to) return;
  // Named from the reader's own posting, never the other side's.
  const ownLabel = await readersOwnThingLabel(m, args.recipientAccount);
  await sendEmail(cfg, {
    to,
    accountId: args.recipientAccount,
    template: 'channel-waiting',
    kind: 'bulk',
    dedupeKey: `channel-waiting:${args.channelId}:${args.recipientAccount}:${args.notifiedAt}`,
    content: renderChannelWaiting(
      {
        categoryLabel: ctx.blind ? undefined : ownLabel,
        blind: ctx.blind,
        side: sideOf(m, args.recipientAccount),
      },
      ctx.links,
    ),
  });
}

// ---------------------------------------------------------------------------
// "Your move" nudge (ops op 'your-move-notify'), at the two steps a passive
// human would otherwise sleep through. New-match is already summoned by
// notifyMatchCreated; these cover the progressions after it.
//
//   step 'names'   — one side recorded a stage-3 opt-in and the other has not,
//                    so the ball is in the far human's court.
//
// The 'details' step is retired (13 September 2026): it fired when interest
// became mutual, and interest is mutual from the introduction itself now, so
// nothing raises it any more. A job still on the queue from before the deploy
// is dropped here rather than sent — the summons already told that human the
// details were open, and a second mail saying "they are keen too" would be
// announcing something that never happened.
//
// One nudge per recipient (the dedupe key carries no timestamp), and quiet for
// an account that has turned match mail off.
//
//   step 'written' — a written line is waiting on this person
//                    (domain/confirmLines.ts): the buyer has asked the
//                    seller's human to confirm something.
//
// The names step happens once on an introduction, so one key per recipient was
// the whole of its throttle. A written line can happen more than once, and a
// key that had already been spent on the names step would swallow it. So this
// step carries an OCCASION that goes into the same key: the caller names the
// thing the notice is about (the oldest line still waiting to be confirmed),
// and everything that belongs to that one occasion, a burst of lines or a
// redelivered job, coalesces on it exactly as before. No occasion, no notice.
// ---------------------------------------------------------------------------
const OCCASION = /^asked:[0-9a-f-]{36}$/;

export async function notifyYourMove(
  cfg: Config,
  matchId: string,
  recipientAccount: string,
  step: YourMoveStep = 'names',
  occasion?: string,
): Promise<void> {
  if (step === 'details') return;
  if (step === 'written' && !(occasion && OCCASION.test(occasion))) return;
  const r = await getPool().query(
    `SELECT category, account_want, account_have, card_want, card_have, swap FROM matches WHERE id = $1`,
    [matchId],
  );
  const m = r.rows[0];
  if (!m) return;
  const ctx = await emailAccountContext(cfg, recipientAccount);
  if (ctx.freqMatches === 'off') return;
  const to = await accountEmail(recipientAccount, 'your-move');
  if (!to) return;
  // The step this nudge is about is the names step, and that step is reached
  // through a link the person's own assistant fetches and hands them. So the
  // mail says what happened and stops there.
  // Named from the reader's own posting, never the other side's.
  const ownLabel = await readersOwnThingLabel(m, recipientAccount);
  await sendEmail(cfg, {
    to,
    accountId: recipientAccount,
    template: 'your-move',
    kind: 'bulk',
    dedupeKey:
      step === 'written'
        ? `your-move:${matchId}:${recipientAccount}:${occasion}`
        : `your-move:${matchId}:${recipientAccount}`,
    content: renderYourMove(
      {
        categoryLabel: ctx.blind ? undefined : ownLabel,
        blind: ctx.blind,
        step,
        side: sideOf(m, recipientAccount),
      },
      ctx.links,
    ),
  });
}

// ---------------------------------------------------------------------------
// A TRADE BETWEEN TWO LISTS (ops op 'trade-notify', enqueued by
// domain/trades.ts). Three moments, each to one person:
//
//   'arrived'   a trade was sent: the person it was put to;
//   'accepted'  the trade was accepted: the person who put it;
//   'declined'  the trade was turned down: the person who put it.
//
// The same road as notifyYourMove: quiet for an account that has turned match
// mail off, held back by sendEmail for anyone whose assistant brings them the
// news, behind every suppression, complaint and deleted-account gate, and sent
// as the one fixed notice with nothing of the trade in it. One key per trade
// and moment, so a redelivered job, or a second one, finds it spent. The job
// carries ids only; who is told is read off the trade itself, never off the
// message, so a job naming somebody else tells nobody.
// ---------------------------------------------------------------------------
export type TradeMoment = 'arrived' | 'accepted' | 'declined';
const TRADE_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function notifyTrade(cfg: Config, tradeId: string, moment: string): Promise<void> {
  if (!TRADE_ID.test(String(tradeId ?? ''))) return;
  if (moment !== 'arrived' && moment !== 'accepted' && moment !== 'declined') return;
  const r = await getPool().query(
    `SELECT t.proposer_account, t.recipient_account, t.state,
            m.id AS match_id, m.category, m.account_want, m.account_have, m.card_want, m.card_have, m.swap
       FROM trade_proposals t
       JOIN pairings p ON p.id = t.pairing_id
       JOIN matches m ON m.id = p.anchor_match_id
      WHERE t.id = $1`,
    [tradeId],
  );
  const t = r.rows[0];
  if (!t) return;
  // Only what the trade's own state still says happened.
  const stillTrue =
    moment === 'arrived' ? ['open', 'accepted', 'declined', 'superseded'].includes(t.state) : t.state === moment;
  if (!stillTrue) return;
  const recipient = String(moment === 'arrived' ? t.recipient_account : t.proposer_account);
  const ctx = await emailAccountContext(cfg, recipient);
  if (ctx.freqMatches === 'off') return;
  const to = await accountEmail(recipient, 'your-move');
  if (!to) return;
  const ownLabel = await readersOwnThingLabel(t, recipient);
  await sendEmail(cfg, {
    to,
    accountId: recipient,
    template: 'your-move',
    kind: 'bulk',
    dedupeKey: `trade:${tradeId}:${moment}`,
    content: renderYourMove(
      {
        categoryLabel: ctx.blind ? undefined : ownLabel,
        blind: ctx.blind,
        step: moment === 'arrived' ? 'trade' : 'trade-news',
        side: sideOf(t, recipient),
      },
      ctx.links,
    ),
  });
}

// ---------------------------------------------------------------------------
// The numbers on a best offer are ready (ops op 'best-offer-closed-notify',
// enqueued by the sweep that closed the window: domain/sequencer.ts,
// closeDueGatherings). Told to the seller, once per window.
//
// The same notice as the rest, by the same road as notifyYourMove: quiet for
// an account that has turned match mail off, held back by sendEmail for
// anyone whose assistant brings them the news, behind every suppression and
// complaint gate, and sent as the one fixed notice with nothing of the numbers
// in it. Nothing at all where nobody put a number in: the window closing on
// nothing is not news, and the seller's sweep says nothing about it either.
//
// ONCE. The sweep hands over one job per window (its UPDATE stamps the close
// and returns the card to that sweep alone), and the dedupe key is the card:
// a window opens once on a posting and never again, so a redelivered job, or
// a second one, finds the key spent. A send that fails throws, so the queue
// redelivers it and the reclaimable 'failed' row lets the retry through.
// ---------------------------------------------------------------------------
const CARD_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function notifyBestOfferClosed(cfg: Config, cardId: string): Promise<void> {
  if (!CARD_ID.test(String(cardId ?? ''))) return;
  const closed = await bestOfferNumbersIn(cardId);
  if (!closed || closed.numbers < 1) return;
  const ctx = await emailAccountContext(cfg, closed.seller);
  if (ctx.freqMatches === 'off') return;
  const to = await accountEmail(closed.seller, 'best-offer-closed');
  if (!to) return;
  await sendEmail(cfg, {
    to,
    accountId: closed.seller,
    template: 'best-offer-closed',
    kind: 'bulk',
    dedupeKey: `best-offer-closed:${cardId}`,
    content: renderBestOfferClosed(
      {
        categoryLabel: ctx.blind ? undefined : categoryLeafLabel(closed.category, closed.kind),
        blind: ctx.blind,
      },
      ctx.links,
    ),
  });
}

// ---------------------------------------------------------------------------
// THE TICKS ARE PAGED (2026-09-17 audit).
//
// Every tick below used to select every account that qualified and walk the lot
// in one SQS message. That is fine at a hundred accounts and is an outage at a
// hundred thousand: the whole result set in memory, an unbounded walk inside a
// message with a visibility timeout, and — since each account is several
// queries and a send — a tick that cannot finish before the message is
// redelivered and started again from the top. The failures were not
// independent either: one account's bad row took the whole tick down with it,
// and the redelivery began again at the first account.
//
// So: twenty-five accounts a message, ordered by id, and a continuation message
// carrying the last id when the page was full. Same shape as backfill-geo
// (workers/opsWorker.ts), and the same reasoning — a long job is a sequence of
// short ones, each of which either finishes or is redelivered on its own.
// Per-account failures were already logged and skipped rather than rethrown;
// what changes is that a failure now costs one page's redelivery at most.
// ---------------------------------------------------------------------------
export const TICK_PAGE = 25;

/** What every tick hands back: what it sent, and where to pick up. */
export interface TickPass {
  sent: number;
  /** The last account on a full page; undefined when the tick is finished. */
  next?: string;
}

/** The cursor as SQL: nothing on the first page, "past this id" after that. */
const afterClause = (after: string | undefined, param: string) =>
  after ? `AND id > ${param}` : '';

/**
 * Where the next page starts, or nothing when this one was the last. A short
 * page means the tick is finished; a full one means there may be more, and one
 * extra message that finds nothing is cheaper than a page silently dropped.
 */
function pageEnd<T>(rows: T[], id: (row: T) => string): string | undefined {
  return rows.length === TICK_PAGE ? id(rows[rows.length - 1]) : undefined;
}

export async function runSummonsBatch(
  cfg: Config,
  cadence: Cadence,
  after?: string,
): Promise<TickPass> {
  const pool = getPool();
  const accounts = await pool.query(
    `SELECT id FROM accounts WHERE status = 'active' AND email_freq_matches = $1
       ${afterClause(after, '$2')}
     ORDER BY id LIMIT ${TICK_PAGE}`,
    after ? [cadence, after] : [cadence],
  );
  let sent = 0;
  let failures = 0;
  for (const { id: accountId } of accounts.rows) {
    try {
      const since = await pool.query(
        `SELECT COALESCE(email_last_summons_batch_at, created_at) AS since
         FROM accounts WHERE id = $1`,
        [accountId],
      );
      const c = await pool.query(
        `SELECT count(*)::int AS n FROM matches
         WHERE (account_want = $1 OR account_have = $1)
           AND state = 'open' AND created_at > $2`,
        [accountId, since.rows[0].since],
      );
      const n: number = c.rows[0].n;
      if (n === 0) continue; // quiet default
      const ctx = await emailAccountContext(cfg, accountId);
      const to = await accountEmail(accountId, 'match-summons-batch');
      if (!to) continue;
      const outcome = await sendEmail(cfg, {
        to,
        accountId,
        template: 'summons',
        kind: 'bulk',
        dedupeKey: `summons-batch:${cadence}:${accountId}:${periodKey(cadence)}`,
        content: renderSummons({ count: n, blind: ctx.blind }, ctx.links),
      });
      if (outcome.status === 'sent' || outcome.status === 'sandbox-rejected' || outcome.status === 'duplicate') {
        await pool.query(`UPDATE accounts SET email_last_summons_batch_at = now() WHERE id = $1`, [
          accountId,
        ]);
        if (outcome.status === 'sent') sent++;
      }
    } catch (e: any) {
      failures++;
      logAccountFailure(`summons-batch:${cadence}`, accountId, e);
    }
  }
  const pass: TickPass = { sent, next: pageEnd(accounts.rows, (r) => r.id) };
  tickFailure(`summons-batch:${cadence}`, failures, pass);
  return pass;
}

// ---------------------------------------------------------------------------
// Activity digest.
// ---------------------------------------------------------------------------
async function assembleDigestItems(
  accountId: string,
  since: Date,
): Promise<DigestItem[]> {
  const pool = getPool();
  const cards = await pool.query(
    // A list's items are left out (migration 068): a line and four statements
    // per item would make a digest of five hundred lines. Grouping them by
    // list is a later build.
    `SELECT id, type, category, geo->>'bucket' AS geo_bucket
     FROM cards
     WHERE account_id = $1 AND lifecycle_state = 'PUBLISHED' AND expires_at > now()
       AND NOT paused_by_kill_switch AND list_id IS NULL
     ORDER BY created_at`,
    [accountId],
  );
  const items: DigestItem[] = [];
  for (const card of cards.rows) {
    const opposite = card.type === 'WANT' ? 'HAVE' : 'WANT';
    // K-FLOOR: state a cell-level count only when the cell is materialised
    // in pulse_aggregates (>= K_ANON open cards). Absent cell -> null.
    const cell = await pool.query(
      `SELECT 1 FROM pulse_aggregates WHERE category = $1 AND geo_bucket = $2`,
      [card.category, card.geo_bucket],
    );
    let newOpposite: number | null = null;
    if (cell.rowCount) {
      const c = await pool.query(
        `SELECT count(*)::int AS n FROM cards
         WHERE lifecycle_state = 'PUBLISHED' AND expires_at > now()
           AND NOT paused_by_kill_switch
           AND type = $1 AND category = $2 AND geo->>'bucket' = $3
           AND account_id <> $4 AND created_at > $5`,
        [opposite, card.category, card.geo_bucket, accountId, since],
      );
      newOpposite = c.rows[0].n;
    }
    const nm = await pool.query(
      `SELECT count(*)::int AS n FROM near_misses
       WHERE (card_want = $1 OR card_have = $1) AND created_at > $2`,
      [card.id, since],
    );
    const nearMisses: number = nm.rows[0].n;
    // WHAT THE PERSON ACTUALLY WANTS TO KNOW: did anything come of it. The
    // counts above are about the corner their posting sits in — other people
    // posting the opposite side, and pairs that came close — and neither is a
    // match. Asked for plainly on 21 September 2026: "their vehicle parts have
    // has had no matches" is the whole of what a digest line should say.
    const mt = await pool.query(
      `SELECT count(*)::int AS n FROM matches
        WHERE (card_want = $1 OR card_have = $1) AND created_at > $2`,
      [card.id, since],
    );
    const matches: number = mt.rows[0].n;
    if ((newOpposite ?? 0) > 0 || nearMisses > 0 || matches > 0) {
      items.push({
        type: card.type,
        categoryLabel: categoryLeafLabel(card.category, card.kind),
        newOpposite,
        nearMisses,
        matches,
      });
    }
  }
  return items;
}

export async function runDigestTick(
  cfg: Config,
  cadence: Cadence,
  after?: string,
): Promise<TickPass> {
  const pool = getPool();
  const accounts = await pool.query(
    `SELECT id, COALESCE(email_last_digest_at, created_at) AS since
     FROM accounts WHERE status = 'active' AND email_freq_digests = $1
       ${afterClause(after, '$2')}
     ORDER BY id LIMIT ${TICK_PAGE}`,
    after ? [cadence, after] : [cadence],
  );
  let sent = 0;
  let failures = 0;
  for (const row of accounts.rows) {
    try {
      const items = await assembleDigestItems(row.id, row.since);
      if (items.length === 0) continue; // nothing happened -> no digest
      const ctx = await emailAccountContext(cfg, row.id);
      const to = await accountEmail(row.id, 'activity-digest');
      if (!to) continue;
      const outcome = await sendEmail(cfg, {
        to,
        accountId: row.id,
        template: 'digest',
        kind: 'bulk',
        dedupeKey: `digest:${cadence}:${row.id}:${periodKey(cadence)}`,
        content: renderDigest({ cadence, items, blind: ctx.blind }, ctx.links),
      });
      if (outcome.status === 'sent' || outcome.status === 'sandbox-rejected' || outcome.status === 'duplicate') {
        await pool.query(`UPDATE accounts SET email_last_digest_at = now() WHERE id = $1`, [row.id]);
        if (outcome.status === 'sent') sent++;
      }
    } catch (e: any) {
      failures++;
      logAccountFailure(`digest:${cadence}`, row.id, e);
    }
  }
  const pass: TickPass = { sent, next: pageEnd(accounts.rows, (r) => r.id) };
  tickFailure(`digest:${cadence}`, failures, pass);
  return pass;
}

// ---------------------------------------------------------------------------
// "Still true?" renewal — 7 days before the account's next expiry batch.
// ---------------------------------------------------------------------------
export async function runRenewalTick(cfg: Config, after?: string): Promise<TickPass> {
  const pool = getPool();
  const due = await pool.query(
    // List items renew with their list (sending it again), so they are not
    // listed one by one in a renewal email (migration 068).
    `SELECT DISTINCT account_id FROM cards
     WHERE lifecycle_state = 'PUBLISHED' AND list_id IS NULL
       AND expires_at > now()
       AND expires_at <= now() + make_interval(days => ${RENEWAL_LEAD_DAYS})
       AND renewal_notified_at IS NULL
       ${after ? 'AND account_id > $1' : ''}
     ORDER BY account_id LIMIT ${TICK_PAGE}`,
    after ? [after] : [],
  );
  let sent = 0;
  let failures = 0;
  for (const { account_id: accountId } of due.rows) {
    try {
      const status = await pool.query(`SELECT status FROM accounts WHERE id = $1`, [accountId]);
      if (status.rows[0]?.status !== 'active') continue;
      const cards = await pool.query(
        `SELECT id, type, category, expires_at,
                (expires_at <= now() + make_interval(days => ${RENEWAL_LEAD_DAYS})) AS expiring_soon
         FROM cards
         WHERE account_id = $1 AND lifecycle_state = 'PUBLISHED' AND expires_at > now()
           AND list_id IS NULL
         ORDER BY expires_at`,
        [accountId],
      );
      const expiring = cards.rows.filter((c: any) => c.expiring_soon);
      if (!expiring.length) continue;
      const ctx = await emailAccountContext(cfg, accountId);
      const to = await accountEmail(accountId, 'renewal');
      if (!to) continue;
      const items: RenewalCardItem[] = cards.rows.map((c: any) => ({
        type: c.type,
        categoryLabel: categoryLeafLabel(c.category, c.kind),
        expiresAt: new Date(c.expires_at),
        expiringSoon: !!c.expiring_soon,
      }));
      const outcome = await sendEmail(cfg, {
        to,
        accountId,
        template: 'renewal',
        kind: 'bulk',
        dedupeKey: `renewal:${accountId}:${expiring[0].id}`,
        content: renderRenewal({ cards: items, blind: ctx.blind }, ctx.links),
      });
      if (outcome.status !== 'failed') {
        await pool.query(
          `UPDATE cards SET renewal_notified_at = now()
           WHERE account_id = $1 AND lifecycle_state = 'PUBLISHED' AND list_id IS NULL
             AND expires_at > now()
             AND expires_at <= now() + make_interval(days => ${RENEWAL_LEAD_DAYS})
             AND renewal_notified_at IS NULL`,
          [accountId],
        );
        if (outcome.status === 'sent') sent++;
      }
    } catch (e: any) {
      failures++;
      logAccountFailure('renewal', accountId, e);
    }
  }
  const pass: TickPass = { sent, next: pageEnd(due.rows, (r) => r.account_id) };
  tickFailure('renewal', failures, pass);
  return pass;
}
