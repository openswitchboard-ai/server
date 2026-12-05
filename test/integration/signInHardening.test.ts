/**
 * Batch 1a of the 10 November review against the live deployment
 * (4 December 2026):
 *  - M1: wrong codes sent all at once spend exactly five tries, and the right
 *    code after them is locked out;
 *  - M19: a visit to the emailed link spends nothing; only the page's button does;
 *  - M6: "sign out everywhere else" ends the other browser, and keeps this one;
 *  - L6: a private page goes out no-store.
 */
import { randomBytes } from 'node:crypto';
import { beforeAll, describe, expect, it } from 'vitest';
import { Jar, TestActor, counterFetch, counterLogin, dbExec, registerActor, sha256hex } from './helpers.js';

const RUN = process.env.RUN_INTEGRATION === '1';
const d = RUN ? describe : describe.skip;

const form = (o: Record<string, string>) => ({
  method: 'POST' as const,
  headers: { 'content-type': 'application/x-www-form-urlencoded' },
  body: new URLSearchParams(o).toString(),
});

async function startLogin(jar: Jar, email: string): Promise<string> {
  const res = await counterFetch(jar, '/login', form({ email }));
  expect(res.status).toBe(200);
  const id = (await res.text()).match(/name="verification_id" value="([^"]+)"/)?.[1];
  expect(id).toBeTruthy();
  return id!;
}

d('sign-in hardening (review batch 1a)', () => {
  // Two accounts: an address may be sent three codes a quarter hour, and the
  // first account spends all three (registration, M1, M19).
  let actor: TestActor;
  let second: TestActor;
  beforeAll(async () => {
    [actor, second] = await Promise.all([registerActor(), registerActor()]);
  }, 120_000);

  it('M1: twelve wrong codes at once spend five tries, then even the right code is locked', async () => {
    const jar = new Jar();
    const id = await startLogin(jar, actor.email);
    await dbExec(`UPDATE email_verifications SET code_hash = :h WHERE id = :id::uuid`, [
      { name: 'h', value: sha256hex(`424242:${id}`) },
      { name: 'id', value: id },
    ]);
    const tries = await Promise.all(
      Array.from({ length: 12 }, (_, i) =>
        counterFetch(new Jar(), '/verify', form({ verification_id: id, code: String(100000 + i) })).then((r) => r.text()),
      ),
    );
    expect(tries.filter((t) => t.includes('Wrong code'))).toHaveLength(5);
    expect(tries.filter((t) => t.includes('Too many wrong attempts'))).toHaveLength(7);
    const right = await counterFetch(jar, '/verify', form({ verification_id: id, code: '424242' }));
    expect(right.status).toBe(401);
    expect(await right.text()).toContain('Too many wrong attempts');
    const rows = await dbExec('SELECT attempts FROM email_verifications WHERE id = :id::uuid', [{ name: 'id', value: id }]);
    expect(Number(rows[0][0])).toBe(5);
  }, 60_000);

  it('M19: visiting the link spends nothing; the button signs in once', async () => {
    const jar = new Jar();
    const id = await startLogin(jar, actor.email);
    const token = randomBytes(24).toString('base64url');
    await dbExec(`UPDATE email_verifications SET link_token_hash = :h WHERE id = :id::uuid`, [
      { name: 'h', value: sha256hex(token) },
      { name: 'id', value: id },
    ]);
    const scanner = new Jar();
    for (let i = 0; i < 2; i++) {
      const visit = await counterFetch(scanner, `/verify?t=${encodeURIComponent(token)}`);
      expect(visit.status).toBe(200);
      expect(await visit.text()).toContain('action="/verify/link"');
    }
    const used = await dbExec('SELECT used FROM email_verifications WHERE id = :id::uuid', [{ name: 'id', value: id }]);
    expect(used[0][0]).toBe(false);
    const press = await counterFetch(jar, '/verify/link', form({ t: token }));
    expect(press.status).toBe(303);
    expect((await counterFetch(jar, '/security')).status).toBe(200);
    const again = await counterFetch(new Jar(), '/verify/link', form({ t: token }));
    expect(again.status).toBe(401);
  }, 60_000);

  it('M6 and L6: sign out everywhere else ends the other browser and keeps this one', async () => {
    const other = new Jar();
    await counterLogin(other, second.email);
    expect((await counterFetch(other, '/security')).status).toBe(200);
    const mine = await counterFetch(second.jar, '/security');
    expect(mine.status).toBe(200);
    expect(mine.headers.get('cache-control')).toBe('no-store');
    const press = await counterFetch(second.jar, '/security/sign-out-others', form({}));
    expect(press.status).toBe(303);
    const after = await counterFetch(second.jar, '/security?signed_out=1');
    expect(after.status).toBe(200);
    expect(await after.text()).toContain('Every other browser and device is signed out.');
    const gone = await counterFetch(other, '/security');
    expect(gone.status).toBe(303);
    expect(gone.headers.get('location')).toContain('/login');
  }, 60_000);
});
