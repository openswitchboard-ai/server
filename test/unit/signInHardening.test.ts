/**
 * Batch 1a of the 10 November review (4 December 2026):
 *  - M1: a code's five tries are counted before the comparison, in one
 *    statement, so a burst cannot race past the lock; a limiter stands in
 *    front of all three code doors;
 *  - M19: the emailed link signs in only from the page's button;
 *  - M6: a new PIN or passkey, or the button, ends every other session;
 *  - L6: no counter page is kept by the browser.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as db from '../../src/db.js';
import * as cpages from '../../src/counter/pages.js';
import { verifyByCode, MAX_CODE_ATTEMPTS } from '../../src/counter/verification.js';
import { endOtherSessions } from '../../src/counter/session.js';
import type { Config } from '../../src/config.js';

const SRC = readFileSync(join(__dirname, '..', '..', 'src', 'counter', 'routes.ts'), 'utf8');
const ID = '11111111-2222-4333-8444-555555555555';
const sha = (s: string) => createHash('sha256').update(s).digest('hex');

/** One verification row and a pool that runs the counting UPDATE as Postgres would. */
function fakeRow(attempts: number) {
  const row: any = {
    id: ID,
    code_hash: sha(`424242:${ID}`),
    used: false,
    expires_at: new Date(Date.now() + 600_000),
    attempts,
    email_kms_enc: 'x',
    purpose: 'login',
  };
  const query = vi.fn(async (sql: string, params: any[]) => {
    if (/SET attempts = attempts \+ 1/.test(sql)) {
      if (row.used || row.attempts >= params[1]) return { rows: [], rowCount: 0 };
      row.attempts += 1;
      return { rows: [{ ...row }], rowCount: 1 };
    }
    if (/SELECT \* FROM email_verifications/.test(sql)) return { rows: [{ ...row }], rowCount: 1 };
    if (/SET used = true/.test(sql)) {
      if (row.used) return { rows: [], rowCount: 0 };
      row.used = true;
      return { rows: [{ id: ID }], rowCount: 1 };
    }
    return { rows: [], rowCount: 0 };
  });
  vi.spyOn(db, 'getPool').mockReturnValue({ query } as any);
  return { row, query };
}

afterEach(() => vi.restoreAllMocks());

describe('M1: the five tries cannot be raced', () => {
  it('a burst of wrong codes sent at once spends exactly the tries left, then locks', async () => {
    const { row } = fakeRow(0);
    const results = await Promise.all(
      Array.from({ length: 20 }, (_, i) => verifyByCode({} as Config, ID, String(100000 + i))),
    );
    expect(results.filter((r) => r.reason === 'bad-code')).toHaveLength(MAX_CODE_ATTEMPTS);
    expect(results.filter((r) => r.reason === 'locked')).toHaveLength(20 - MAX_CODE_ATTEMPTS);
    expect(row.attempts).toBe(MAX_CODE_ATTEMPTS);
  });

  it('the right code after five wrong ones is still locked out', async () => {
    fakeRow(MAX_CODE_ATTEMPTS);
    expect(await verifyByCode({} as Config, ID, '424242')).toEqual({ ok: false, reason: 'locked' });
  });

  it('the count is taken in the statement that checks it, before the comparison', () => {
    const v = readFileSync(join(__dirname, '..', '..', 'src', 'counter', 'verification.ts'), 'utf8');
    const fn = v.slice(v.indexOf('export async function verifyByCode'), v.indexOf('export async function verifyByLinkToken'));
    expect(fn).toMatch(/SET attempts = attempts \+ 1\s+WHERE id = \$1 AND NOT used AND expires_at >= now\(\) AND attempts < \$2/);
    expect(fn.indexOf('attempts = attempts + 1')).toBeLessThan(fn.indexOf('timingSafeEqual'));
  });

  it('all three code doors stand behind the limiter', () => {
    for (const door of ["counter.post('/verify',", "counter.post('/pin/recover/verify',", "counter.post('/reverify/verify',"]) {
      const at = SRC.indexOf(door);
      expect(at).toBeGreaterThan(0);
      const body = SRC.slice(at, SRC.indexOf('verifyByCode(', at));
      expect(body).toContain('codeChecksSpent(req)');
    }
  });
});

describe('M19: the emailed link signs in only from the button', () => {
  it('a visit shows the button and spends nothing', () => {
    const at = SRC.indexOf("counter.get('/verify',");
    const get = SRC.slice(at, SRC.indexOf('});', at));
    expect(get).toContain('linkSignInPage(t)');
    expect(get).not.toContain('verifyByLinkToken');
    const post = SRC.slice(SRC.indexOf("counter.post('/verify/link',"));
    expect(post.slice(0, post.indexOf('});'))).toContain('verifyByLinkToken(cfg, t)');
  });

  it('the page posts the link back and escapes it', () => {
    const page = cpages.linkSignInPage('a"><b>');
    expect(page).toContain('action="/verify/link"');
    expect(page).toContain('name="t" value="a&quot;&gt;&lt;b&gt;"');
  });
});

describe('M6: every other session ends', () => {
  it('ends the account’s sessions but the one in front of the person', async () => {
    const query = vi.fn(async () => ({ rows: [], rowCount: 3 }));
    vi.spyOn(db, 'getPool').mockReturnValue({ query } as any);
    expect(await endOtherSessions('acct', 'keep')).toBe(3);
    expect(query).toHaveBeenCalledWith(
      'DELETE FROM counter_sessions WHERE account_id = $1 AND id <> $2',
      ['acct', 'keep'],
    );
  });

  it('a PIN set, a recovered PIN, a new passkey and the button all call it', () => {
    for (const door of ["counter.post('/pin/set',", "counter.post('/pin/recover',", "counter.post('/passkey/verify',", "counter.post('/security/sign-out-others',"]) {
      const at = SRC.indexOf(door);
      expect(at).toBeGreaterThan(0);
      const body = SRC.slice(at, SRC.indexOf('\n    });', at));
      expect(body).toContain('sess.endOtherSessions(s.accountId!, s.id)');
    }
  });

  it('the security page carries the button', () => {
    const page = cpages.securityPage({ hasPin: true, passkeyCount: 0 });
    expect(page).toContain('action="/security/sign-out-others"');
    expect(page).toContain('Sign out everywhere else');
  });
});

describe('L6: no counter page is kept', () => {
  it('every page goes out no-store', () => {
    expect(SRC).toMatch(/const html = \(reply: FastifyReply, body: string, code = 200\) =>\s+reply\.code\(code\)\.header\('cache-control', 'no-store'\)/);
  });
});
