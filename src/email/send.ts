/**
 * The one email send pipeline (phase 0.E). Every outgoing message — the 0.D
 * transactional set included — goes through sendEmail(), which enforces:
 *
 *  - IDEMPOTENCY: a send happens only when this call wins the INSERT of its
 *    dedupe_key into email_sends (or reclaims a terminally 'failed' row — an
 *    SES quota/outage failure must stay retryable — or a 'sending' row left
 *    stale by a crash mid-send). A redelivered queue job or double-submitted
 *    request can never double-send.
 *  - SUPPRESSION: a permanent bounce (email_unreachable_at) withholds every
 *    send except address re-verification; a spam complaint
 *    (email_complaint_suppressed_at) withholds all non-transactional mail
 *    until the human re-enables it from the counter.
 *  - VOICE: the banned-phrase lint runs on every subject + body in every env.
 *    It is a rule about the switchboard's own sentences; a passage a caller
 *    marks as a person's own words (`verbatim`) is left out of it.
 *  - THE NOTICE RULE (2026-09-11, see the top of templates.ts): everything
 *    that is not one of the four exemptions (a verification code, a security
 *    notice, an account message, the record of a deal) is a NOTICE. A notice
 *    carries no link and no button beyond the two footer controls, and it
 *    goes out only when the recipient's hears_via is 'email'. Both halves are enforced here rather than at each call site, so
 *    a new template cannot quietly opt itself out.
 *  - HEADERS: SES configuration set (bounce/complaint events), proper From,
 *    reply-to, RFC 8058 one-click List-Unsubscribe (mailto + URL) whenever
 *    the recipient has an account.
 *
 * SES SANDBOX NOTE (carried from 0.D): the account is in the SES sandbox
 * until production access lands. In DEV ONLY a MessageRejected for an
 * unverified recipient is logged loudly, recorded in the send log as
 * 'sandbox-rejected', and tolerated — that is SES's real sandbox behaviour
 * and the dev harness reads tokens from the test DB instead of an inbox.
 * In prod any send failure is a hard failure.
 */
import { SendEmailCommand } from '@aws-sdk/client-sesv2';
import { sesv2 } from '../aws.js';
import { getPool } from '../db.js';
import { emailHash, emailLimitHash, getHearsVia } from '../domain/accounts.js';
import { assertEmailCopyClean, assertNoticeClean } from './lint.js';
import { signEmailToken } from './tokens.js';
import {
  EXEMPT_TEMPLATES,
  escapeHtml,
  newsNotice,
  type EmailContent,
  type FooterLinks,
} from './templates.js';
import type { Config } from '../config.js';

export type EmailKind = 'transactional' | 'bulk';

export interface SendEmailInput {
  to: string;
  /** Account the mail belongs to (undefined only for pre-account
   *  registration verifications). */
  accountId?: string | null;
  /** Template name for the send log (e.g. 'verification', 'summons'). */
  template: string;
  kind: EmailKind;
  /** Idempotency key — unique per logical send event. */
  dedupeKey: string;
  content: EmailContent;
  /** '[SAMPLE] ' for the visual-review set. */
  subjectPrefix?: string;
  /**
   * Passages in the body that are A PERSON'S OWN WORDS, shown as theirs: what
   * a seller posted, a note beside a figure. The voice lint is a rule about
   * what the switchboard writes, and holding it against somebody else's
   * sentence would mean a record of a deal is never sent because the buyer
   * wrote "cash, not transfer". Each passage is taken out of the copy before
   * the lint reads it, as written and as it stands escaped in the HTML part.
   * Everything around the passages is linted as ever.
   */
  verbatim?: string[];
}

/** The copy with the caller's verbatim passages blanked, for the voice lint. */
export function withoutVerbatim(copy: string, verbatim: string[] | undefined): string {
  let out = copy;
  // Longest first, so a passage that sits inside another goes with it.
  for (const p of [...(verbatim ?? [])].sort((a, b) => b.length - a.length)) {
    if (!p) continue;
    out = out.split(escapeHtml(p)).join(' ').split(p).join(' ');
  }
  return out;
}

export type SendStatus =
  | 'sent'
  | 'sandbox-rejected'
  | 'suppressed'
  | 'duplicate'
  | 'failed';

/** Row states in email_sends. 'sending' marks an in-flight attempt; 'failed'
 *  is terminal for the attempt but reclaimable by a retry (see recordSend). */
type RowStatus = 'sent' | 'sandbox-rejected' | 'suppressed' | 'failed' | 'sending';

export interface SendOutcome {
  status: SendStatus;
  sesMessageId?: string;
  detail?: string;
}

/** Per-account email context: footer links + suppression + preferences. */
export interface EmailAccountContext {
  blind: boolean;
  freqMatches: 'immediate' | 'daily' | 'weekly' | 'off';
  freqDigests: 'immediate' | 'daily' | 'weekly' | 'off';
  unreachable: boolean;
  complaintSuppressed: boolean;
  links: FooterLinks;
}

export function baseFooterLinks(cfg: Config): FooterLinks {
  return { settingsUrl: `${cfg.counterOrigin}/settings` };
}

export async function emailAccountContext(
  cfg: Config,
  accountId: string,
): Promise<EmailAccountContext> {
  const r = await getPool().query(
    `SELECT blind_mode, email_freq_matches, email_freq_digests,
            email_unreachable_at, email_complaint_suppressed_at
     FROM accounts WHERE id = $1`,
    [accountId],
  );
  const a = r.rows[0];
  if (!a) throw new Error(`emailAccountContext: no account ${accountId}`);
  const links = baseFooterLinks(cfg);
  links.unsubUrl = `${cfg.counterOrigin}/email/unsub?t=${encodeURIComponent(
    signEmailToken(accountId, 'unsubscribe'),
  )}`;
  return {
    blind: !!a.blind_mode,
    freqMatches: a.email_freq_matches,
    freqDigests: a.email_freq_digests,
    unreachable: !!a.email_unreachable_at,
    complaintSuppressed: !!a.email_complaint_suppressed_at,
    links,
  };
}

async function recordSend(
  input: SendEmailInput,
  status: RowStatus,
  detail?: string,
): Promise<boolean> {
  // The INSERT is the idempotency lock. A terminal 'failed' row (SES quota /
  // throttle / outage) is RECLAIMED so the next tick can retry the send —
  // otherwise a throttled email consumes its dedupe key forever and is
  // silently lost. A 'sending' row STALE by 15+ minutes is reclaimed too: a
  // process that crashed mid-send would otherwise eat its dedupe key forever.
  // Fresh 'sending' and successful rows never reclaim, so a concurrently
  // redelivered job still reads 'duplicate' and cannot double-send. The
  // reclaim refreshes created_at — the row now records the new attempt, and a
  // second crash gets the full staleness window again. (This SQL is exercised
  // by the integration suite; the unit tests mock the pool.)
  const r = await getPool().query(
    `INSERT INTO email_sends (dedupe_key, account_id, email_hash, template, kind, subject, status, detail)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
     ON CONFLICT (dedupe_key) DO UPDATE
       SET status = EXCLUDED.status, detail = EXCLUDED.detail, created_at = now()
       WHERE email_sends.status = 'failed'
          OR (email_sends.status = 'sending'
              AND email_sends.created_at < now() - interval '15 minutes')
     RETURNING id`,
    [
      input.dedupeKey,
      input.accountId ?? null,
      emailHash(input.to),
      input.template,
      input.kind,
      (input.subjectPrefix ?? '') + input.content.subject,
      status,
      detail ?? null,
    ],
  );
  return !!r.rowCount;
}

async function updateSend(
  dedupeKey: string,
  status: RowStatus,
  sesMessageId?: string,
  detail?: string,
): Promise<void> {
  await getPool().query(
    `UPDATE email_sends SET status = $2, ses_message_id = COALESCE($3, ses_message_id),
            detail = $4
     WHERE dedupe_key = $1`,
    [dedupeKey, status, sesMessageId ?? null, detail ?? null],
  );
}

// ---------------------------------------------------------------------------
// SES rate pacing. The sandbox caps the account at 1 send/second; a digest
// tick's back-to-back loop trips "Maximum sending rate exceeded" without
// spacing. Serialise SES calls in this process with a minimum gap, and give a
// throttle that still slips through (another task sending concurrently) one
// spaced retry. Daily-quota failures are NOT retried here — they are terminal
// for the attempt and land as a reclaimable 'failed' row.
// ---------------------------------------------------------------------------
const SES_MIN_SEND_GAP_MS = 1100;

/**
 * AND THE QUEUE IN FRONT OF IT HAS AN END (2026-09-17 audit).
 *
 * The gate below is a promise chain with a 1.1 second link, and nothing counted
 * how long it had grown. Anything that could cause sends — a digest tick over a
 * large board, or a burst of verification requests — could put thousands of
 * them on the chain: the last one waited an hour, every one of them held a
 * database connection and its whole closure the entire time, and the process
 * ran out of memory long before SES ran out of quota. It was a queue with no
 * ceiling in front of a service with a rate limit, which is the shape of an
 * outage rather than of pacing.
 *
 * Two hundred waiting is roughly four minutes of sending. Past that the send is
 * refused, now, with something a caller can act on: the best-effort notifiers
 * swallow it and the send is simply not made, and the code and sign-in paths
 * turn it into a sentence telling the person to try again in a minute.
 */
export const SES_MAX_QUEUED = 200;

export class EmailQueueFull extends Error {
  readonly queueFull = true;
  constructor(waiting: number) {
    super(`email queue full (${waiting} sends waiting)`);
    this.name = 'EmailQueueFull';
  }
}

/** True for the refusal above, wherever it surfaces. */
export const isEmailQueueFull = (e: unknown): boolean => (e as any)?.queueFull === true;

let sesGate: Promise<void> = Promise.resolve();
let sesWaiting = 0;

/** How many sends are on the gate right now. Read by the ops metrics. */
export const sesQueueDepth = (): number => sesWaiting;

function paceSes(): Promise<void> {
  if (sesWaiting >= SES_MAX_QUEUED) throw new EmailQueueFull(sesWaiting);
  sesWaiting += 1;
  const turn = sesGate;
  sesGate = turn.then(() => new Promise((r) => setTimeout(r, SES_MIN_SEND_GAP_MS)));
  return turn.finally(() => {
    sesWaiting -= 1;
  });
}
// SESv2 raises TooManyRequestsException for the per-second throttle AND the
// daily quota; only the former is worth a quick retry.
const isSesThrottle = (e: any) => /sending rate exceeded/i.test(String(e?.message ?? ''));

export async function sendEmail(cfg: Config, input: SendEmailInput): Promise<SendOutcome> {
  // The queue in front of SES, asked before anything is written down: a send
  // that cannot be made should not consume its dedupe key or leave a row
  // behind saying it was tried.
  if (sesWaiting >= SES_MAX_QUEUED) {
    // eslint-disable-next-line no-console
    console.warn(
      `email queue full: ${sesWaiting} sends waiting, ceiling ${SES_MAX_QUEUED}; refusing template=${input.template}`,
    );
    throw new EmailQueueFull(sesWaiting);
  }
  // VOICE gate: banned phrases never leave the building, any env.
  const context = `template=${input.template}`;
  assertEmailCopyClean(input.content.subject, context);
  assertEmailCopyClean(withoutVerbatim(input.content.text, input.verbatim), context);
  assertEmailCopyClean(withoutVerbatim(input.content.html, input.verbatim), context);

  // THE NOTICE RULE (see the top of templates.ts). Everything that is not one
  // of the four exemptions (sign-in codes, security notices, the account
  // messages, the record of a deal) is a notice, and a notice carries no link
  // and no button beyond the two footer controls, and goes only to someone
  // whose assistant is not the one bringing them the news.
  const isNotice = !EXEMPT_TEMPLATES.has(input.template);
  if (isNotice) {
    assertNoticeClean(
      input.content,
      [`${cfg.counterOrigin}/settings`, `${cfg.counterOrigin}/email/unsub`],
      context,
    );
    if (input.accountId && (await getHearsVia(input.accountId)) !== 'email') {
      const won = await recordSend(input, 'suppressed', 'their assistant brings them the news');
      return { status: won ? 'suppressed' : 'duplicate' };
    }
  }

  // THE ONE NOTICE (26 September 2026): whatever the renderer wrote, a notice
  // goes out as the same fixed email (templates.ts, newsNotice). The detail is
  // the assistant's to tell.
  if (isNotice) {
    const links = baseFooterLinks(cfg);
    const account = input.accountId;
    if (account) {
      links.unsubUrl = `${cfg.counterOrigin}/email/unsub?t=${encodeURIComponent(
        signEmailToken(account, 'unsubscribe'),
      )}`;
    }
    input = { ...input, content: newsNotice(links) };
  }

  // THE SUPPRESSION LIST IS ABOUT THE ADDRESS, NOT THE ACCOUNT (2026-09-17
  // audit). Every suppression the switchboard had lived on an accounts row, so
  // a hard bounce or a complaint from an address with no account behind it was
  // logged and then forgotten: the registration door would mail that address
  // again on the next attempt, and again, and the bounce rate that decides
  // whether the switchboard can send mail at all is counted per DOMAIN rather
  // than per account. So the list is its own table, keyed on the hash of the
  // address, and it is asked FIRST — before the account gates below, which can
  // only answer for an address that has an account.
  //
  // Re-verification is the one send that still goes: it is the only way back,
  // and the whole point of a bounce suppression is to stop everything else.
  //
  // The row is found under either spelling: the exact address (rows written
  // before December 2026) or the inbox (review M7). A complaint row stops bulk
  // mail only, the same as a complaint on an account: one spam click must not
  // cut somebody off from the notice that their PIN changed (review M8).
  // Re-verifying lifts a bounce row and turning email back on lifts a
  // complaint row (domain/counterOps.ts).
  if (input.template !== 'verification') {
    const sup = await getPool().query(
      `SELECT reason FROM email_suppressions
        WHERE email_hash = ANY($1::text[])
          AND (reason <> 'complaint' OR $2::boolean)
        LIMIT 1`,
      [[emailHash(input.to), emailLimitHash(input.to)], input.kind === 'bulk'],
    );
    if (sup.rows[0]) {
      const won = await recordSend(
        input,
        'suppressed',
        `address on the suppression list (${sup.rows[0].reason})`,
      );
      return { status: won ? 'suppressed' : 'duplicate' };
    }
  }

  // Suppression gates (need an account to have state).
  if (input.accountId) {
    const r = await getPool().query(
      `SELECT email_unreachable_at, email_complaint_suppressed_at, status FROM accounts WHERE id = $1`,
      [input.accountId],
    );
    const a = r.rows[0];
    // A deleted account is sent nothing at all. Its one email, the
    // confirmation, goes out before the account is marked deleted; this is the
    // floor under that, for anything queued in the same moment.
    if (a?.status === 'deleted') {
      const won = await recordSend(input, 'suppressed', 'account deleted');
      return { status: won ? 'suppressed' : 'duplicate' };
    }
    if (a?.email_unreachable_at && input.template !== 'verification') {
      const won = await recordSend(input, 'suppressed', 'address flagged unreachable (hard bounce)');
      return { status: won ? 'suppressed' : 'duplicate' };
    }
    if (a?.email_complaint_suppressed_at && input.kind === 'bulk') {
      const won = await recordSend(input, 'suppressed', 'complaint suppression (re-enable at the counter)');
      return { status: won ? 'suppressed' : 'duplicate' };
    }
  }

  // Idempotency: the INSERT (or reclaim of a terminal 'failed' row) is the
  // lock. Record as 'sending' first; flip to a terminal state after SES
  // answers, so a crash mid-send reads truthfully.
  const won = await recordSend(input, 'sending', 'send in flight');
  if (!won) return { status: 'duplicate' };

  const headers: { Name: string; Value: string }[] = [];
  if (input.accountId) {
    const unsubToken = signEmailToken(input.accountId, 'unsubscribe');
    const unsubUrl = `${cfg.counterOrigin}/email/unsub?t=${encodeURIComponent(unsubToken)}`;
    headers.push(
      {
        Name: 'List-Unsubscribe',
        Value: `<mailto:unsubscribe@openswitchboard.ai?subject=unsubscribe>, <${unsubUrl}>`,
      },
      { Name: 'List-Unsubscribe-Post', Value: 'List-Unsubscribe=One-Click' },
    );
  }

  const command = new SendEmailCommand({
    FromEmailAddress: cfg.sesFrom,
    ReplyToAddresses: [cfg.sesReplyTo],
    Destination: { ToAddresses: [input.to] },
    ConfigurationSetName: cfg.sesConfigurationSet,
    Content: {
      Simple: {
        Subject: {
          Data: (input.subjectPrefix ?? '') + input.content.subject,
          Charset: 'UTF-8',
        },
        Body: {
          Text: { Data: input.content.text, Charset: 'UTF-8' },
          Html: { Data: input.content.html, Charset: 'UTF-8' },
        },
        Headers: headers.length ? headers : undefined,
      },
    },
  });

  try {
    let res;
    for (let attempt = 0; ; attempt++) {
      await paceSes();
      try {
        res = await sesv2.send(command);
        break;
      } catch (e: any) {
        if (attempt < 1 && isSesThrottle(e)) continue; // one spaced retry
        throw e;
      }
    }
    await updateSend(input.dedupeKey, 'sent', res.MessageId);
    return { status: 'sent', sesMessageId: res.MessageId };
  } catch (e: any) {
    const sandboxRejected =
      e?.name === 'MessageRejected' && /not verified|sandbox/i.test(String(e?.message ?? ''));
    // What SES says went wrong, without saying who it was going to. An SES
    // error message quotes the recipient address back — "Email address is not
    // verified: someone@example.com" — and that address would then sit in the
    // log stream and in the email_sends row forever. The name and the HTTP
    // status are enough to tell a throttle from a rejection from an outage.
    const detail = `${e?.name ?? 'Error'} (HTTP ${e?.$metadata?.httpStatusCode ?? '?'})`;
    if (cfg.envName === 'dev' && sandboxRejected) {
      // eslint-disable-next-line no-console
      console.error(
        `SES SANDBOX: send to unverified recipient rejected (dev tolerated; see email/send.ts): ` +
          `template=${input.template} ${detail}`,
      );
      await updateSend(input.dedupeKey, 'sandbox-rejected', undefined, detail);
      return { status: 'sandbox-rejected', detail };
    }
    await updateSend(input.dedupeKey, 'failed', undefined, detail);
    throw e;
  }
}
