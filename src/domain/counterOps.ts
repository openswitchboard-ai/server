/**
 * Counter-side (human) domain operations: registration spine, kill switch,
 * ledger reads, pending approvals, human offer decline. Consent-bearing
 * transitions write to the WORM consent log FIRST.
 */
import { getPool } from '../db.js';
import { decryptFields, encryptField, generateAccountDataKey, writeConsentEvent } from '../crypto.js';
import { emailHash, emailHashes, emailLimitHash, getAccount } from './accounts.js';
import { describeStoredGeo, describeStoredReach, reachOfGeo } from '../geo/normalise.js';
import { countryNameOf } from '../geo/gazetteer.js';
import type { Config } from '../config.js';

/** Create a 'pending' account at email-verification time (counter registration). */
export async function createPendingAccount(email: string): Promise<{ id: string; status: string }> {
  const pool = getPool();
  const eh = emailHashes(email);
  const existing = await pool.query(
    'SELECT id, status FROM accounts WHERE email_hash_v2 = $1 OR email_hash = $2',
    [eh.v2, eh.v1],
  );
  if (existing.rowCount) return existing.rows[0];
  const idRow = await pool.query('SELECT gen_random_uuid() AS id');
  const id = idRow.rows[0].id as string;
  const wrapped = await generateAccountDataKey(id);
  const [emailEnc, nameEnc, locEnc] = await Promise.all([
    encryptField(id, wrapped, email, 'email'),
    encryptField(id, wrapped, '', 'first_name'),
    encryptField(id, wrapped, '', 'locality'),
  ]);
  await pool.query(
    `INSERT INTO accounts (id, email_hash, email_hash_v2, email_enc, first_name_enc, locality_enc,
                           data_key_enc, status)
     VALUES ($1,$2,$3,$4,$5,$6,$7,'pending')`,
    [id, eh.v1, eh.v2, emailEnc, nameEnc, locEnc, wrapped],
  );
  await pool.query('INSERT INTO reputation (account_id) VALUES ($1) ON CONFLICT DO NOTHING', [id]);
  return { id, status: 'pending' };
}

export async function setAccountPin(accountId: string, pinHash: string): Promise<void> {
  await getPool().query(
    `UPDATE accounts SET pin_hash = $2, pin_set_at = now(),
       pin_failed_attempts = 0, pin_locked_until = NULL WHERE id = $1`,
    [accountId, pinHash],
  );
}

/**
 * Stamp the onboarding question as answered. Idempotent, and it records only
 * that the page was passed — what was said on it went through setHearsVia and
 * saveSharedProfile, each of which writes its own consent event.
 */
export async function markOnboarded(accountId: string): Promise<void> {
  await getPool().query(
    'UPDATE accounts SET onboarded_at = COALESCE(onboarded_at, now()) WHERE id = $1',
    [accountId],
  );
}

/**
 * The registration consent step: 18+ assertion, the consent statement and
 * the terms (counter/terms.ts). WORM event first; only then does the account
 * go live. Returns the WORM object key.
 */
export async function activateAccountWithConsent(
  accountId: string,
  consentStatement: string,
  terms: { version: string; statement: string },
): Promise<string> {
  const key = await writeConsentEvent({
    event: 'registration-consent',
    account_id: accountId,
    adult_asserted: true,
    consent_statement: consentStatement,
    terms_version: terms.version,
    terms_statement: terms.statement,
    recorded_via: 'counter',
  });
  await getPool().query(
    `UPDATE accounts SET status = 'active', adult_asserted_at = now(), consented_at = now(),
       terms_version = $2, terms_accepted_at = now()
     WHERE id = $1 AND status = 'pending'`,
    [accountId, terms.version],
  );
  return key;
}

/**
 * An existing account agreeing to the terms as they stand now
 * (counter/terms.ts). WORM event first, then the stamp the pages read.
 */
export async function acceptTerms(
  accountId: string,
  terms: { version: string; statement: string },
): Promise<string> {
  const key = await writeConsentEvent({
    event: 'terms-acceptance',
    account_id: accountId,
    terms_version: terms.version,
    terms_statement: terms.statement,
    recorded_via: 'counter',
  });
  await getPool().query(
    'UPDATE accounts SET terms_version = $2, terms_accepted_at = now() WHERE id = $1',
    [accountId, terms.version],
  );
  return key;
}

/** Decrypt the account's own email for sending it mail (audit-logged). */
export async function accountEmail(accountId: string, purpose: string): Promise<string | undefined> {
  const a = await getAccount(accountId);
  if (!a) return undefined;
  const f = await decryptFields(
    accountId,
    a.data_key_enc,
    { email: (a as any).email_enc },
    { purpose, actor: 'system' },
  );
  return f.email;
}

// ---------------------------------------------------------------------------
// Kill switch.
// ---------------------------------------------------------------------------

export async function killSwitchOn(accountId: string): Promise<void> {
  const pool = getPool();
  await writeConsentEvent({ event: 'kill-switch-on', account_id: accountId, recorded_via: 'counter' });
  await pool.query(
    `UPDATE cards SET protocol_status = 'latent', paused_by_kill_switch = true, updated_at = now()
     WHERE account_id = $1 AND protocol_status = 'active'
       AND lifecycle_state IN ('PENDING_SCREENING','PUBLISHED')`,
    [accountId],
  );
  await pool.query(
    `UPDATE oauth_tokens SET suspended = true WHERE account_id = $1 AND NOT revoked`,
    [accountId],
  );
  await pool.query(`UPDATE accounts SET kill_switch_at = now() WHERE id = $1`, [accountId]);
}

export async function killSwitchOff(accountId: string): Promise<void> {
  const pool = getPool();
  await writeConsentEvent({ event: 'kill-switch-off', account_id: accountId, recorded_via: 'counter' });
  await pool.query(
    `UPDATE cards SET protocol_status = 'active', paused_by_kill_switch = false, updated_at = now()
     WHERE account_id = $1 AND paused_by_kill_switch`,
    [accountId],
  );
  await pool.query(`UPDATE oauth_tokens SET suspended = false WHERE account_id = $1`, [accountId]);
  await pool.query(`UPDATE accounts SET kill_switch_at = NULL WHERE id = $1`, [accountId]);
}

export async function setBlindMode(accountId: string, on: boolean): Promise<void> {
  await writeConsentEvent({
    event: 'blind-mode-changed',
    account_id: accountId,
    blind_mode: on,
    recorded_via: 'counter',
  });
  await getPool().query('UPDATE accounts SET blind_mode = $2 WHERE id = $1', [accountId, on]);
}

// ---------------------------------------------------------------------------
// Email frequency controls + suppression state (0.E). Consent-bearing
// changes write to the WORM consent log FIRST; every change is effective
// immediately (the send pipeline reads the row at send time).
// ---------------------------------------------------------------------------

export type EmailFrequency = 'immediate' | 'daily' | 'weekly' | 'off';
export const EMAIL_FREQUENCIES: EmailFrequency[] = ['immediate', 'daily', 'weekly', 'off'];

export interface EmailSettings {
  freqMatches: EmailFrequency;
  freqDigests: EmailFrequency;
  blindMode: boolean;
  unreachable: boolean;
  complaintSuppressed: boolean;
}

export async function emailSettings(accountId: string): Promise<EmailSettings> {
  const r = await getPool().query(
    `SELECT blind_mode, email_freq_matches, email_freq_digests,
            email_unreachable_at, email_complaint_suppressed_at
     FROM accounts WHERE id = $1`,
    [accountId],
  );
  const a = r.rows[0];
  if (!a) throw new Error('account not found');
  return {
    freqMatches: a.email_freq_matches,
    freqDigests: a.email_freq_digests,
    blindMode: !!a.blind_mode,
    unreachable: !!a.email_unreachable_at,
    complaintSuppressed: !!a.email_complaint_suppressed_at,
  };
}

export async function setEmailFrequency(
  accountId: string,
  freqMatches: EmailFrequency,
  freqDigests: EmailFrequency,
  recordedVia: string,
): Promise<void> {
  await writeConsentEvent({
    event: 'email-frequency-changed',
    account_id: accountId,
    email_freq_matches: freqMatches,
    email_freq_digests: freqDigests,
    recorded_via: recordedVia,
  });
  await getPool().query(
    `UPDATE accounts SET email_freq_matches = $2, email_freq_digests = $3 WHERE id = $1`,
    [accountId, freqMatches, freqDigests],
  );
}

/** RFC 8058 one-click unsubscribe: both non-transactional categories -> off. */
export async function unsubscribeAllNonTransactional(
  accountId: string,
  recordedVia: string,
): Promise<void> {
  await writeConsentEvent({
    event: 'email-unsubscribe',
    account_id: accountId,
    recorded_via: recordedVia,
  });
  await getPool().query(
    `UPDATE accounts SET email_freq_matches = 'off', email_freq_digests = 'off' WHERE id = $1`,
    [accountId],
  );
}

/** Human re-enables non-transactional mail after a complaint suppression. */
export async function resumeNonTransactionalEmail(accountId: string): Promise<void> {
  await writeConsentEvent({
    event: 'email-complaint-suppression-lifted',
    account_id: accountId,
    recorded_via: 'counter',
  });
  await getPool().query(
    `UPDATE accounts SET email_complaint_suppressed_at = NULL WHERE id = $1`,
    [accountId],
  );
  // The address list too (review M8): the page says email is back on.
  const email = await accountEmail(accountId, 'email-suppression-lift');
  if (email) await liftAddressSuppression(email, 'complaint');
}

/**
 * Take the account holder's own address off the suppression list (review M8).
 * Both spellings: the exact address (rows from before December 2026) and the
 * inbox (review M7). Only the reason the counter press answers: re-verifying
 * shows the address takes mail, and turning email back on is consent again.
 */
export async function liftAddressSuppression(
  email: string,
  reason: 'bounce' | 'complaint',
): Promise<void> {
  await getPool().query(
    `DELETE FROM email_suppressions WHERE email_hash = ANY($1::text[]) AND reason = $2`,
    [[emailHash(email), emailLimitHash(email)], reason],
  );
}

/** Address re-verified at the counter after a hard bounce. `email` is the
 *  address the code just went to, which the route has checked is this
 *  account's own. */
export async function clearEmailUnreachable(accountId: string, email?: string): Promise<void> {
  await writeConsentEvent({
    event: 'email-reverified',
    account_id: accountId,
    recorded_via: 'counter',
  });
  await getPool().query(`UPDATE accounts SET email_unreachable_at = NULL WHERE id = $1`, [
    accountId,
  ]);
  if (email) await liftAddressSuppression(email, 'bounce');
}

/**
 * "Still true?" renew-all: every open PUBLISHED card restarts its own TTL
 * clock from now. WORM consent event first (nothing-is-forever means renewal
 * is an explicit human act). Returns the renewed cards.
 *
 * `only` narrows it. 'lapsing' is the main page's "Keep them all": exactly the
 * ones whose clock runs out inside the week, the same set the lapsing tile
 * counts. A card id is the ledger row's "Keep it". Either way it is the one
 * statement, the one consent event, and the account's own cards only.
 */
export async function renewAllCards(
  accountId: string,
  recordedVia: string,
  only?: 'lapsing' | { cardId: string },
): Promise<{ id: string; type: string; category: string; expires_at: Date }[]> {
  const pool = getPool();
  const params: unknown[] = [accountId];
  let narrow = '';
  if (only === 'lapsing') {
    narrow = ` AND expires_at <= now() + interval '${LAPSING_DAYS} days'`;
  } else if (only && typeof only === 'object') {
    params.push(only.cardId);
    narrow = ' AND id = $2';
  }
  const open = await pool.query(
    `SELECT id FROM cards
     WHERE account_id = $1 AND lifecycle_state = 'PUBLISHED' AND expires_at > now()${narrow}`,
    params,
  );
  if (!open.rowCount) return [];
  await writeConsentEvent({
    event: 'cards-renewed',
    account_id: accountId,
    card_ids: open.rows.map((r) => r.id),
    recorded_via: recordedVia,
  });
  const r = await pool.query(
    `UPDATE cards SET expires_at = now() + make_interval(days => ttl_days),
            renewal_notified_at = NULL, updated_at = now()
     WHERE account_id = $1 AND lifecycle_state = 'PUBLISHED' AND expires_at > now()${narrow}
     RETURNING id, type, category, expires_at`,
    params,
  );
  return r.rows;
}

/** How close to its end a want or have counts as lapsing, on the main page and the ledger. */
export const LAPSING_DAYS = 7;

// ---------------------------------------------------------------------------
// Ledger.
// ---------------------------------------------------------------------------

export interface LedgerCard {
  id: string;
  type: 'WANT' | 'HAVE';
  category: string;
  /** Where the switchboard put this card, written out in full. */
  location: string;
  /** How far the card reaches, in km. Only meaningful on a radius reach. */
  radius_km: number;
  /** How far this card's owner will meet someone, in plain words: "matching
   *  within 25 km", "reaching all of Australia", "reaching anywhere". */
  reach_line: string;
  /** The same reach said from the person's own place, for their own ledger:
   *  "within 25 km of Braddon, Australian Capital Territory, Australia",
   *  "anywhere in Australia", "anywhere". A place the switchboard only holds
   *  as a map bucket is left out rather than shown as a code. */
  reach_words: string;
  /** The poster's own word for the thing (cards.kind), where there is one. */
  kind?: string | null;
  lifecycle_state: string;
  protocol_status: string;
  attributes: any;
  ask: any;
  urgency: string;
  ttl_days: number;
  expires_at: Date;
  price?: any; // decrypted for the OWNER only, server-side, audit-logged
  /** Introductions that reached this person: live now, or live once. One
   *  still waiting in line was never shown to anybody and is not counted. */
  matchCount: number;
  latestMatchState?: string;
  /** How many people this want or have takes at once (domain/sequencer.ts). */
  slots?: number;
  /** Haves only: 'straight' or 'best-offer'. */
  sale?: string;
  /** The stored screening verdict (cards.screening). Owner-only, by row. */
  screening?: any;
  /** Who writes this card's negotiating figures. 'relay' unless switched. */
  negotiation_mode: 'relay' | 'mandate';
}

// The per-card collection-window override lived here. The window is gone
// (migration 030); how many people a want or have takes at once is `slots`
// now, and it rides the ordinary amend rather than a setter of its own.

/**
 * THE PAGE NEVER SHOWS AN INTRODUCTION STILL IN LINE (domain/sequencer.ts).
 *
 * Only a live introduction surfaces; the rest are rows waiting their turn and
 * "the holder is never shown them at all". The person on the other side is
 * told one sentence by their assistant and nothing on this page either: there
 * is nothing on an in-line row a person can press. So every read that feeds
 * the main page, the match page or the ledger's counts carries one of these.
 *
 *  - NOT_IN_LINE_SQL: anything but an open row out of a slot. Closed,
 *    declined and archived rows keep whatever they showed before.
 *  - SURFACED_SQL: live now, or live once (live_at is kept when a row is
 *    filed away), for a count of who has actually been introduced.
 *
 * Both are written against the alias `m`.
 */
export const NOT_IN_LINE_SQL = `(m.state <> 'open' OR m.live)`;
export const SURFACED_SQL = `(m.live OR m.live_at IS NOT NULL)`;

/** Ids of this account's introductions still in line, for the page to drop. */
export async function inLineMatchIds(accountId: string): Promise<Set<string>> {
  const r = await getPool().query(
    `SELECT m.id::text AS id FROM matches m
      WHERE (m.account_want = $1 OR m.account_have = $1) AND NOT ${NOT_IN_LINE_SQL}`,
    [accountId],
  );
  return new Set((r.rows as { id: string }[]).map((x) => String(x.id)));
}

/** The reach line for the person's own ledger row, from their own place. */
export function reachFromOwnPlace(geo: any, country: string | null | undefined, radiusKm: number): string {
  const reach = reachOfGeo(geo);
  if (reach === 'anywhere') return 'anywhere';
  if (reach === 'country') {
    const name = countryNameOf(country);
    return name ? `anywhere in ${name}` : 'anywhere in its country';
  }
  const hasPlace = typeof geo?.place === 'string' && geo.place.trim() !== '';
  const km = `within ${Math.round(radiusKm)} km`;
  return hasPlace ? `${km} of ${describeStoredGeo(geo)}` : km;
}

export async function ledgerCards(
  cfg: Config,
  accountId: string,
  opts: { cardId?: string } = {},
): Promise<LedgerCard[]> {
  const pool = getPool();
  const account = await getAccount(accountId);
  if (!account) return [];
  // ORDINARY POSTINGS FIRST, THEN LIST ITEMS (review M16, 4 December 2026).
  // The page holds a hundred, newest first, and a collector's list of a
  // hundred cards pushed every ordinary want off it. And one posting asked for
  // by id is looked up by id, so its numbers and take-down pages never say
  // "not on your list" about something that is.
  const r = opts.cardId
    ? await pool.query(
        `SELECT c.*, (SELECT count(*)::int FROM matches m
                       WHERE (m.card_want = c.id OR m.card_have = c.id)
                         AND ${SURFACED_SQL}) AS match_count
         FROM cards c WHERE c.account_id = $1 AND c.id = $2`,
        [accountId, opts.cardId],
      )
    : await pool.query(
        `SELECT c.*, (SELECT count(*)::int FROM matches m
                       WHERE (m.card_want = c.id OR m.card_have = c.id)
                         AND ${SURFACED_SQL}) AS match_count
         FROM cards c WHERE c.account_id = $1
         ORDER BY (c.list_id IS NOT NULL), c.created_at DESC LIMIT 100`,
        [accountId],
      );
  // One decrypt OPERATION (one WORM audit line) for the whole ledger view.
  const encrypted: Record<string, Buffer> = {};
  for (const row of r.rows) if (row.price_enc) encrypted[row.id] = row.price_enc;
  let bands: Record<string, string> = {};
  if (Object.keys(encrypted).length) {
    bands = await decryptFields(accountId, account.data_key_enc, encrypted, {
      purpose: 'counter-ledger-view',
      actor: accountId,
    });
  }
  return r.rows.map((row: any) => ({
    id: row.id,
    type: row.type,
    category: row.category,
    location: describeStoredGeo(row.geo),
    radius_km: Number(row.geo_radius_km ?? row.geo?.radius_km ?? 0),
    reach_line: describeStoredReach(
      row.geo,
      row.geo_country,
      Number(row.geo_radius_km ?? row.geo?.radius_km ?? 0),
    ),
    reach_words: reachFromOwnPlace(row.geo, row.geo_country, Number(row.geo_radius_km ?? row.geo?.radius_km ?? 0)),
    kind: typeof row.kind === 'string' ? row.kind : null,
    lifecycle_state: row.lifecycle_state,
    protocol_status: row.protocol_status,
    attributes: row.attributes,
    ask: row.ask,
    urgency: row.urgency,
    ttl_days: row.ttl_days,
    expires_at: row.expires_at,
    price: bands[row.id] ? JSON.parse(bands[row.id]) : undefined,
    matchCount: row.match_count,
    slots: row.slots ?? 1,
    sale: row.sale ?? 'straight',
    screening: row.screening,
    negotiation_mode: row.negotiation_mode === 'mandate' ? 'mandate' : 'relay',
  }));
}

/**
 * Cards of this account's that screening turned away and that are still
 * sitting rejected. These are attention items on the main page: a card in
 * this state is off the board until the person edits it.
 */
export interface RejectedCard {
  id: string;
  category: string;
  kind?: string | null;
  screening: any;
}

/**
 * Cards whose clock runs out within the week. The renewal email says this too,
 * and a person who never opens email should still meet it on their own page —
 * a card lapsing is the one thing on the dashboard nobody else can act on.
 */
export async function cardsLapsingSoon(
  accountId: string,
): Promise<{ count: number; soonest: string } | undefined> {
  const r = await getPool().query(
    `SELECT count(*)::int AS n, min(expires_at) AS soonest FROM cards
     WHERE account_id = $1 AND lifecycle_state = 'PUBLISHED'
       AND expires_at > now() AND expires_at <= now() + interval '${LAPSING_DAYS} days'`,
    [accountId],
  );
  const row = r.rows[0];
  if (!row?.n) return undefined;
  // The whole instant, so the page can print the day in the reader's own clock
  // rather than in UTC.
  return { count: row.n, soonest: new Date(row.soonest).toISOString() };
}

export async function screeningRejectedCards(accountId: string): Promise<RejectedCard[]> {
  const r = await getPool().query(
    `SELECT id, category, kind, screening FROM cards
     WHERE account_id = $1 AND lifecycle_state = 'SCREENING_REJECTED'
     ORDER BY updated_at DESC LIMIT 20`,
    [accountId],
  );
  return r.rows as RejectedCard[];
}

// ---------------------------------------------------------------------------
// Pending approvals for the dashboard: offers awaiting this human, and
// stage-2 matches still missing this human's stage-3 opt-in.
// ---------------------------------------------------------------------------

export interface PendingOffer {
  offer_id: string;
  match_id: string;
  amount: string;
  ccy: string;
  category: string;
  proposer_account: string;
}

export async function pendingOffers(accountId: string): Promise<PendingOffer[]> {
  const r = await getPool().query(
    `SELECT o.id AS offer_id, o.match_id, o.amount, o.ccy, m.category, o.proposer_account
     FROM offers o JOIN matches m ON m.id = o.match_id
     WHERE o.state IN ('proposed', 'awaiting-human') AND o.proposer_account <> $1
       AND (m.account_want = $1 OR m.account_have = $1) AND m.state = 'open' AND m.live
       AND o.expiry > now()
     ORDER BY o.created_at DESC LIMIT 20`,
    [accountId],
  );
  return r.rows;
}

export interface PendingDisclosure {
  match_id: string;
  category: string;
  counterparty_account: string;
}

export async function pendingDisclosures(accountId: string): Promise<PendingDisclosure[]> {
  const r = await getPool().query(
    `SELECT m.id AS match_id, m.category,
            CASE WHEN m.account_want = $1 THEN m.account_have ELSE m.account_want END AS counterparty_account
     FROM matches m
     WHERE (m.account_want = $1 OR m.account_have = $1)
       AND m.state = 'open' AND m.live AND m.stage >= 2
       AND NOT EXISTS (SELECT 1 FROM consent_tokens t
                       WHERE t.match_id = m.id AND t.account_id = $1 AND t.kind = 'stage3-optin')
     ORDER BY m.updated_at DESC LIMIT 20`,
    [accountId],
  );
  return r.rows;
}

// ---------------------------------------------------------------------------
// 0.F: match-quality verdicts + collection windows.
//
// The verdict used to be a list on the front page, every row wearing a
// percentage. From 2026-09-11 the front page holds gates only, so the ask
// moved to the introduction's own page and this read is per-introduction.
// ---------------------------------------------------------------------------

/**
 * This person's own call on one introduction, for the quiet line at the foot
 * of that introduction's page. Undefined until they have made one.
 */
export async function verdictOnMatch(
  accountId: string,
  matchId: string,
): Promise<string | undefined> {
  const r = await getPool().query(
    `SELECT verdict FROM match_verdicts WHERE match_id = $1 AND account_id = $2`,
    [matchId, accountId],
  );
  return r.rows[0]?.verdict ?? undefined;
}

// The holder's list of open collection windows stood here, for the card the
// front page used to render. Nothing blocks a holder now (migration 030), so
// there is no window to list and no card to render.

// ---------------------------------------------------------------------------
// 1.E: the offers on one match, for the human whose match it is. This is the
// owner's own view of a negotiation — both sides' figures, and which of their
// own they typed themselves — so it is read straight from the rows rather than
// through the counterparty-facing serializer.
// ---------------------------------------------------------------------------

export interface MatchOfferRow {
  id: string;
  amount: string;
  ccy: string;
  state: string;
  expiry: Date;
  proposer_account: string;
  authored_by: 'human' | 'agent';
  message: any;
}

export interface MatchForHuman {
  match_id: string;
  category: string;
  stage: number;
  state: string;
  card_id: string;
  card_type: 'WANT' | 'HAVE';
  negotiation_mode: 'relay' | 'mandate';
}

/** The match, from the side of the human asking — or nothing if it is not theirs. */
export async function matchForHuman(
  accountId: string,
  matchId: string,
): Promise<MatchForHuman | undefined> {
  const r = await getPool().query(
    `SELECT m.id AS match_id, m.category, m.stage, m.state,
            c.id AS card_id, c.type AS card_type, c.negotiation_mode
     FROM matches m
     JOIN cards c ON c.id = CASE WHEN m.account_want = $1 THEN m.card_want ELSE m.card_have END
     WHERE m.id = $2 AND (m.account_want = $1 OR m.account_have = $1)
       AND ${NOT_IN_LINE_SQL}`,
    [accountId, matchId],
  );
  const row = r.rows[0];
  if (!row) return undefined;
  return { ...row, negotiation_mode: row.negotiation_mode === 'mandate' ? 'mandate' : 'relay' };
}

export async function offersOnMatch(matchId: string): Promise<MatchOfferRow[]> {
  // A figure that closed because its introduction ended (domain/
  // introductionEnds.ts) reads 'closed' on this page, which is the one place
  // that shows a state word to a person: 'withdrawn' would tell them somebody
  // took it back.
  const r = await getPool().query(
    `SELECT id, amount, ccy, state, expiry, proposer_account, authored_by, message,
            closed_with_introduction
     FROM offers WHERE match_id = $1 ORDER BY created_at ASC LIMIT 50`,
    [matchId],
  );
  return (r.rows as (MatchOfferRow & { closed_with_introduction?: boolean })[]).map(
    ({ closed_with_introduction, ...o }) =>
      closed_with_introduction === true ? { ...o, state: 'closed' } : o,
  );
}

// ---------------------------------------------------------------------------
// Two reads the dashboard needs, and nothing else does.
//
// The switchboard CARRIES a conversation and does not KEEP it, so the only
// thing that can be said about an uncollected message is that it exists, on
// which introduction, and what that introduction is about. No body, no
// excerpt, no length — the row is not even decrypted here. The person's own
// agent is what reads a message out, and the dashboard block says so.
// ---------------------------------------------------------------------------

export interface MessagesWaiting {
  match_id: string;
  category: string;
  count: number;
}

/** Conversations holding messages this human's agents have not collected. */
export async function messagesWaitingFor(accountId: string): Promise<MessagesWaiting[]> {
  const r = await getPool().query(
    `SELECT cm.match_id, m.category, count(*)::int AS count
     FROM channel_messages cm
     JOIN matches m ON m.id = cm.match_id
     WHERE cm.recipient_account = $1 AND cm.expires_at > now()
       AND ${NOT_IN_LINE_SQL}
     GROUP BY cm.match_id, m.category
     ORDER BY max(cm.created_at) DESC
     LIMIT 10`,
    [accountId],
  );
  return r.rows;
}

export interface AgreedMatch {
  match_id: string;
  category: string;
  amount: string;
  ccy: string;
}

/**
 * Matches where a human accepted an offer. 'accepted-by-human' is reachable
 * from one place only (the main page's ceremony), so a row here is a deal
 * a person agreed to with their PIN, on one side or the other.
 */
export async function agreedOnMatches(accountId: string): Promise<AgreedMatch[]> {
  const r = await getPool().query(
    `SELECT o.match_id, m.category, o.amount, o.ccy
     FROM offers o
     JOIN matches m ON m.id = o.match_id
     WHERE o.state = 'accepted-by-human'
       AND (m.account_want = $1 OR m.account_have = $1)
       AND m.state <> 'archived' AND ${NOT_IN_LINE_SQL}
     ORDER BY o.updated_at DESC
     LIMIT 10`,
    [accountId],
  );
  return r.rows;
}

// ---------------------------------------------------------------------------
// Past connections: matches this human filed away as finished. The row and its
// stage-3 linkage stay after archiving, so this is the retrieval read for the
// human's own page — the counterparty's disclosed first name and area (where
// the two reached stage 3), the category, and the date it was filed.
// ---------------------------------------------------------------------------

export interface ArchivedConnection {
  match_id: string;
  category: string;
  archived_at: Date | null;
  reachedDisclosure: boolean;
  counterparty?: { first_name: string; locality: string };
}

/**
 * The counterparty's disclosed first name, for a page that reads better with
 * it than with "the seller". Both first names are already mutually shared by
 * the time a settlement exists (settle needs the names step), so this releases
 * nothing new; it is the same envelope the archive view opens, under a purpose
 * of its own.
 *
 * Every decryption writes an audit line, so callers ask only where the name
 * changes what the page says — the settlement's handover notice, and not every
 * render of every settlement. Undefined when the profile has since been
 * cleared, and the page falls back to the role.
 */
export async function disclosedFirstName(
  viewerAccountId: string,
  counterpartyAccountId: string,
  refs: Record<string, string>,
  purpose = 'settlement-handover-view',
): Promise<string | undefined> {
  const account = await getAccount(counterpartyAccountId);
  if (!account?.first_name_enc) return undefined;
  try {
    const fields = await decryptFields(
      counterpartyAccountId,
      account.data_key_enc,
      { first_name: account.first_name_enc },
      { purpose, actor: viewerAccountId, refs },
    );
    return fields.first_name.trim() || undefined;
  } catch {
    return undefined;
  }
}

/** This human's archived (finished) connections, newest first, with retained
 *  details. Reads the counterparty's disclosed name/area straight from the
 *  envelope the same way the stage-3 builder does; a match that never reached
 *  stage 3 comes back with the category and date alone. */
export async function archivedConnections(accountId: string): Promise<ArchivedConnection[]> {
  const r = await getPool().query(
    `SELECT m.id AS match_id, m.category, m.stage, m.archived_at,
            CASE WHEN m.account_want = $1 THEN m.account_have ELSE m.account_want END
              AS counterparty_account
     FROM matches m
     WHERE (m.account_want = $1 OR m.account_have = $1) AND m.state = 'archived'
     ORDER BY m.archived_at DESC NULLS LAST LIMIT 50`,
    [accountId],
  );
  const out: ArchivedConnection[] = [];
  for (const row of r.rows) {
    const entry: ArchivedConnection = {
      match_id: row.match_id,
      category: row.category,
      archived_at: row.archived_at,
      reachedDisclosure: row.stage >= 3,
    };
    if (row.stage >= 3) {
      const account = await getAccount(row.counterparty_account);
      if (account?.first_name_enc && account?.locality_enc) {
        try {
          const fields = await decryptFields(
            row.counterparty_account,
            account.data_key_enc,
            { first_name: account.first_name_enc, locality: account.locality_enc },
            {
              purpose: 'archived-connection-view',
              actor: accountId,
              refs: { match_id: row.match_id },
            },
          );
          const first_name = fields.first_name.trim();
          const locality = fields.locality.trim();
          if (first_name && locality) entry.counterparty = { first_name, locality };
        } catch {
          // A profile since cleared leaves the record without the name; the
          // category and date still recall the connection.
        }
      }
    }
    out.push(entry);
  }
  return out;
}

/** Human decline of an offer at the counter. Carries NO reason, by design. */
export async function declineOfferByHuman(offerId: string, accountId: string): Promise<void> {
  const r = await getPool().query(
    `UPDATE offers o SET state = 'declined', updated_at = now()
     FROM matches m
     WHERE o.id = $1 AND m.id = o.match_id
       AND o.state IN ('proposed','awaiting-human') AND o.proposer_account <> $2
       AND (m.account_want = $2 OR m.account_have = $2)
     RETURNING o.id`,
    [offerId, accountId],
  );
  if (!r.rowCount) throw new Error('offer is not declinable by this account');
}
