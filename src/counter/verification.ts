/**
 * Email verification: 6-digit code + link token, single-use, 15-minute TTL,
 * 5 code attempts per verification. The email address is KMS-encrypted at
 * rest (no per-account data key exists yet at registration time).
 */
import { createHash, randomBytes, randomInt, timingSafeEqual } from 'node:crypto';
import { DecryptCommand, EncryptCommand } from '@aws-sdk/client-kms';
import { kms } from '../aws.js';
import { getPool } from '../db.js';
import { emailHash, emailLimitHash } from '../domain/accounts.js';
import type { Config } from '../config.js';

export const VERIFICATION_TTL_MINUTES = 15;
export const MAX_CODE_ATTEMPTS = 5;

const sha256hex = (s: string) => createHash('sha256').update(s).digest('hex');

export interface VerificationRow {
  id: string;
  email_hash: string;
  email_kms_enc: Buffer;
  purpose: 'register' | 'login';
  code_hash: string;
  attempts: number;
  used: boolean;
  expires_at: Date;
}

async function kmsEncryptEmail(cfg: Config, email: string): Promise<Buffer> {
  const r = await kms.send(
    new EncryptCommand({
      KeyId: cfg.identityKeyArn,
      Plaintext: Buffer.from(email, 'utf8'),
      EncryptionContext: { purpose: 'email-verification', env: cfg.envName },
    }),
  );
  return Buffer.from(r.CiphertextBlob!);
}

async function kmsDecryptEmail(cfg: Config, blob: Buffer): Promise<string> {
  const r = await kms.send(
    new DecryptCommand({
      CiphertextBlob: blob,
      EncryptionContext: { purpose: 'email-verification', env: cfg.envName },
    }),
  );
  return Buffer.from(r.Plaintext!).toString('utf8');
}

/** Create a verification. Returns the plaintext code + link token (for the email). */
export async function createVerification(
  cfg: Config,
  email: string,
  purpose: 'register' | 'login',
): Promise<{ id: string; code: string; linkToken: string }> {
  const code = String(randomInt(0, 1_000_000)).padStart(6, '0');
  const linkToken = `osb_ev_${randomBytes(24).toString('base64url')}`;
  const enc = await kmsEncryptEmail(cfg, email);
  const r = await getPool().query(
    `INSERT INTO email_verifications (email_hash, limit_hash, email_kms_enc, purpose, code_hash, link_token_hash, expires_at)
     VALUES ($1,$2,$3,$4,$5,$6, now() + make_interval(mins => ${VERIFICATION_TTL_MINUTES}))
     RETURNING id`,
    [emailHash(email), emailLimitHash(email), enc, purpose, '', sha256hex(linkToken)],
  );
  const id = r.rows[0].id as string;
  // Code hash is salted with the row id so equal codes hash differently.
  await getPool().query('UPDATE email_verifications SET code_hash = $2 WHERE id = $1', [
    id,
    sha256hex(`${code}:${id}`),
  ]);
  return { id, code, linkToken };
}

/**
 * Per-address rate limits: 3 in a quarter of an hour, and 10 in a day.
 *
 * THE SECOND ONE IS THE NEW HALF (2026-09-17 audit). Three per fifteen minutes
 * is the right shape for somebody who mistyped a code and asked again — and it
 * is also twelve an hour, two hundred and eighty-eight a day, every one of them
 * a mail into the inbox of whoever actually owns that address. A short window
 * paces a person; it does not stop someone using the sign-in door to post mail
 * at a stranger all day. Ten in twenty-four hours is more than anybody signing
 * in has ever needed and an order of magnitude less than a nuisance.
 *
 * Both windows count the same rows, so a caller who is inside one and outside
 * the other is refused, and the refusal never says which: the sentence on this
 * door is the same whether or not an account exists.
 */
export const VERIFICATIONS_PER_QUARTER_HOUR = 3;
export const VERIFICATIONS_PER_DAY = 10;

/**
 * Every code sent to the same inbox, however the address was spelled (review
 * M7, migration 078). Rows written before limit_hash existed are matched on
 * their exact hash.
 */
const SAME_INBOX = '(limit_hash = $1 OR (limit_hash IS NULL AND email_hash = $2))';
function sameInboxParams(email: string): [string, string] {
  return [emailLimitHash(email), emailHash(email)];
}

export async function verificationRateLimited(email: string): Promise<boolean> {
  const r = await getPool().query(
    `SELECT
       count(*) FILTER (WHERE created_at > now() - interval '15 minutes')::int AS recent,
       count(*) FILTER (WHERE created_at > now() - interval '24 hours')::int AS day
     FROM email_verifications
     WHERE ${SAME_INBOX}`,
    sameInboxParams(email),
  );
  const row = r.rows[0] ?? { recent: 0, day: 0 };
  return row.recent >= VERIFICATIONS_PER_QUARTER_HOUR || row.day >= VERIFICATIONS_PER_DAY;
}

/**
 * THREE CODES SENT AND NEVER USED, IN A WEEK (migration 071).
 *
 * The windows above pace somebody asking again. This one is for the address
 * whose owner never asked at all: every spam complaint prod email has drawn
 * was a code sent to an address that never opened an account, and enough of
 * them pause all of the switchboard's email. A person who is really signing in
 * uses a code, and using one clears the count; a person whose codes land in
 * spam has three chances and is then told where to look.
 *
 * Only codes that actually went out count (sent_at), so an email outage
 * never shuts anybody out. The refusal reads the same whether or not an
 * account exists. Signed-in doors (PIN recovery, confirming a change,
 * re-verifying after a bounce) do not ask this: their mail goes to the
 * account's own address, at the account holder's own press.
 */
export const UNUSED_CODES_HELD = 3;
export const UNUSED_CODES_SENTENCE =
  'We have sent several codes to that address and none was used, so no more will go out for a while. If it is your address, look for the last one in your spam folder, or write to info@openswitchboard.ai.';

export async function unusedCodesHeld(email: string): Promise<boolean> {
  const r = await getPool().query(
    `SELECT count(*)::int AS n
       FROM email_verifications
      WHERE ${SAME_INBOX}
        AND sent_at > now() - interval '7 days'
        AND NOT used
        AND created_at > COALESCE(
              (SELECT max(created_at) FROM email_verifications WHERE ${SAME_INBOX} AND used),
              '-infinity'::timestamptz)`,
    sameInboxParams(email),
  );
  return (r.rows[0]?.n ?? 0) >= UNUSED_CODES_HELD;
}

/** The code's email went out: from here it counts towards unusedCodesHeld. */
export async function markVerificationSent(id: string): Promise<void> {
  await getPool().query('UPDATE email_verifications SET sent_at = now() WHERE id = $1', [id]);
}

export interface VerifyResult {
  ok: boolean;
  reason?: 'expired' | 'used' | 'bad-code' | 'locked' | 'not-found';
  email?: string;
  purpose?: 'register' | 'login';
}

/** Consume a verification by 6-digit code. Single-use. */
export async function verifyByCode(
  cfg: Config,
  verificationId: string,
  code: string,
): Promise<VerifyResult> {
  // Every verification id is a uuid. Anything else was never handed out, and
  // carried into the query it would throw and come back as a 500; it is
  // answered the way an id nobody has is.
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(verificationId)) {
    return { ok: false, reason: 'not-found' };
  }
  // THE TRY IS COUNTED BEFORE THE CODE IS LOOKED AT (review M1, 4 December
  // 2026), in the same statement that checks the count, so a burst of
  // guesses sent at once cannot all read "four tries so far" and all be
  // compared. A try that finds no row to count is answered with why.
  const claimed = await getPool().query(
    `UPDATE email_verifications SET attempts = attempts + 1
      WHERE id = $1 AND NOT used AND expires_at >= now() AND attempts < $2
      RETURNING *`,
    [verificationId, MAX_CODE_ATTEMPTS],
  );
  const row: VerificationRow | undefined = claimed.rows[0];
  if (!row) {
    const r = await getPool().query('SELECT * FROM email_verifications WHERE id = $1', [
      verificationId,
    ]);
    const seen: VerificationRow | undefined = r.rows[0];
    if (!seen) return { ok: false, reason: 'not-found' };
    if (seen.used) return { ok: false, reason: 'used' };
    if (new Date(seen.expires_at) < new Date()) return { ok: false, reason: 'expired' };
    return { ok: false, reason: 'locked' };
  }
  const expected = Buffer.from(row.code_hash, 'utf8');
  const actual = Buffer.from(sha256hex(`${code.trim()}:${row.id}`), 'utf8');
  const match = expected.length === actual.length && timingSafeEqual(expected, actual);
  if (!match) return { ok: false, reason: 'bad-code' };
  const upd = await getPool().query(
    'UPDATE email_verifications SET used = true WHERE id = $1 AND NOT used RETURNING id',
    [verificationId],
  );
  if (!upd.rowCount) return { ok: false, reason: 'used' };
  const email = await kmsDecryptEmail(cfg, row.email_kms_enc);
  return { ok: true, email, purpose: row.purpose };
}

/** Consume a verification by emailed link token. Single-use. */
export async function verifyByLinkToken(cfg: Config, linkToken: string): Promise<VerifyResult> {
  const r = await getPool().query(
    'SELECT * FROM email_verifications WHERE link_token_hash = $1',
    [sha256hex(linkToken)],
  );
  const row: VerificationRow | undefined = r.rows[0];
  if (!row) return { ok: false, reason: 'not-found' };
  if (row.used) return { ok: false, reason: 'used' };
  if (new Date(row.expires_at) < new Date()) return { ok: false, reason: 'expired' };
  const upd = await getPool().query(
    'UPDATE email_verifications SET used = true WHERE id = $1 AND NOT used RETURNING id',
    [(row as any).id],
  );
  if (!upd.rowCount) return { ok: false, reason: 'used' };
  const email = await kmsDecryptEmail(cfg, row.email_kms_enc);
  return { ok: true, email, purpose: row.purpose };
}
