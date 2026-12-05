/**
 * Batch 3 of the November review (December 2026): one inbox however it is
 * spelled (M7), a suppression the account holder can lift and that leaves
 * security notices alone after a spam click (M8), and an unsubscribe link
 * that still works in an old email (L23).
 */
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import * as db from '../../src/db.js';
import { initCounterKeys } from '../../src/counter/keys.js';
import { canonicalEmail, emailHash, emailLimitHash } from '../../src/domain/accounts.js';
import { signEmailToken, verifyEmailToken } from '../../src/email/tokens.js';
import { liftAddressSuppression } from '../../src/domain/counterOps.js';

const read = (f: string) => readFileSync(join(__dirname, '..', '..', f), 'utf8');

beforeAll(async () => {
  process.env.COUNTER_LINK_HMAC_KEY ??= 'ab'.repeat(32);
  process.env.COUNTER_COOKIE_KEY ??= 'cd'.repeat(32);
  await initCounterKeys({} as any);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('M7: one inbox, many spellings', () => {
  it('drops a +tag', () => {
    expect(canonicalEmail('Ann+shop@Example.com ')).toBe('ann@example.com');
    expect(canonicalEmail('ann+a+b@example.com')).toBe('ann@example.com');
  });
  it('drops Gmail dots and reads googlemail as gmail', () => {
    expect(canonicalEmail('A.n.n+x@googlemail.com')).toBe('ann@gmail.com');
    expect(canonicalEmail('a.nn@gmail.com')).toBe('ann@gmail.com');
  });
  it('keeps dots everywhere else', () => {
    expect(canonicalEmail('a.nn@example.com')).toBe('a.nn@example.com');
  });
  it('keeps the labels on the SES mailbox simulator, where each is its own address', () => {
    expect(canonicalEmail('success+a1@simulator.amazonses.com')).toBe('success+a1@simulator.amazonses.com');
  });
  it('leaves odd shapes alone', () => {
    expect(canonicalEmail('+x@example.com')).toBe('+x@example.com');
    expect(canonicalEmail('no-at-sign')).toBe('no-at-sign');
  });
  it('variants share a limit hash, and identity stays exact', () => {
    expect(emailLimitHash('ann+1@example.com')).toBe(emailLimitHash('ann+2@example.com'));
    expect(emailHash('ann+1@example.com')).not.toBe(emailHash('ann+2@example.com'));
  });
  it('the code limits count the inbox, with the exact hash for older rows', () => {
    const src = read('src/counter/verification.ts');
    expect(src).toContain("'(limit_hash = $1 OR (limit_hash IS NULL AND email_hash = $2))'");
    expect(src).toContain('[emailHash(email), emailLimitHash(email), enc, purpose');
    const held = src.slice(src.indexOf('export async function unusedCodesHeld'));
    expect(held.slice(0, held.indexOf('\n}\n')).match(/\$\{SAME_INBOX\}/g)?.length).toBe(2);
    expect(read('migrations/078_email_limit_hash.sql')).toContain('ADD COLUMN IF NOT EXISTS limit_hash');
  });
  it('bounces and complaints are recorded against the inbox', () => {
    const w = read('src/workers/emailEventsWorker.ts');
    expect(w).toContain('[emailLimitHash(email), reason]');
  });
});

describe('M8: the suppression list', () => {
  it('is read under both spellings, and a complaint row stops bulk mail only', () => {
    const s = read('src/email/send.ts');
    expect(s).toContain("AND (reason <> 'complaint' OR $2::boolean)");
    expect(s).toContain("[[emailHash(input.to), emailLimitHash(input.to)], input.kind === 'bulk']");
  });
  it('lifting deletes only the reason pressed, under both spellings', async () => {
    const q = vi.fn(async () => ({ rows: [], rowCount: 1 }));
    vi.spyOn(db, 'getPool').mockReturnValue({ query: q } as any);
    await liftAddressSuppression('Ann+x@example.com', 'complaint');
    const [sql, params] = q.mock.calls[0] as unknown as [string, any[]];
    expect(sql).toContain('DELETE FROM email_suppressions');
    expect(params[0]).toEqual([emailHash('Ann+x@example.com'), emailLimitHash('Ann+x@example.com')]);
    expect(params[1]).toBe('complaint');
  });
  it('re-verifying lifts a bounce, turning email on lifts a complaint', () => {
    const ops = read('src/domain/counterOps.ts');
    expect(ops).toContain("if (email) await liftAddressSuppression(email, 'bounce');");
    expect(ops).toContain("if (email) await liftAddressSuppression(email, 'complaint');");
    expect(read('src/counter/routes.ts')).toContain('ops.clearEmailUnreachable(s.accountId!, result.email!)');
  });
});

describe('L23: an old unsubscribe link still unsubscribes', () => {
  it('an expired, correctly signed unsubscribe token is honoured', () => {
    const t = signEmailToken('acct-1', 'unsubscribe');
    vi.useFakeTimers();
    vi.setSystemTime(Date.now() + 400 * 86_400_000);
    const v = verifyEmailToken(t, 'unsubscribe');
    expect(v.ok).toBe(true);
    expect(v.accountId).toBe('acct-1');
  });
  it('an expired renew-all token is still refused', () => {
    const t = signEmailToken('acct-1', 'renew-all');
    vi.useFakeTimers();
    vi.setSystemTime(Date.now() + 30 * 86_400_000);
    expect(verifyEmailToken(t, 'renew-all')).toMatchObject({ ok: false, reason: 'expired' });
  });
  it('a tampered unsubscribe token is still refused', () => {
    const t = signEmailToken('acct-1', 'unsubscribe');
    expect(verifyEmailToken(t.slice(0, -2) + 'xx', 'unsubscribe').ok).toBe(false);
  });
});
