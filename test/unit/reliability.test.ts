/**
 * Batch 2 of the 10 November review (4 December 2026):
 *  - M13: an amend asks the day's count only, never the open-postings ceiling;
 *  - M14: reading counts as movement, and an open conversation has a week;
 *  - M15: a press that used the link and failed is answered as spent;
 *  - M16: ordinary postings come first on the page, and one is found by id;
 *  - M20: a page with failed accounts carries on and is retried on its own;
 *  - M21: the pool has limits and an error listener; the process logs a
 *    stray rejection.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as db from '../../src/db.js';
import { PRESS_SPENT_AFTER_MS, waitForPress } from '../../src/domain/humanLinks.js';
import { SLOT_MINUTES_CONVERSATION } from '../../src/domain/sequencer.js';
import { TickFailure } from '../../src/email/digestEngine.js';
import { initCounterKeys } from '../../src/counter/keys.js';
import type { Config } from '../../src/config.js';

const read = (f: string) => readFileSync(join(__dirname, '..', '..', f), 'utf8');
const slice = (src: string, from: string, to: string) => src.slice(src.indexOf(from), src.indexOf(to, src.indexOf(from)));

afterEach(() => vi.restoreAllMocks());

describe('M13: an amend is not a new posting', () => {
  it('asks the day count only', () => {
    const fn = slice(read('src/domain/cards.ts'), 'export async function amendIntent', '\n}\n');
    expect(fn).toContain('await checkDayQuota(accountId, cfg.quotas)');
    expect(fn).not.toContain('checkPublishQuota');
  });
});

describe('M14: two people talking are not a quiet slot', () => {
  it('an open conversation runs on a week’s clock', () => {
    expect(SLOT_MINUTES_CONVERSATION).toBe(7 * 24 * 60);
    const fn = slice(read('src/domain/sequencer.ts'), 'export async function dueToLapse', '\n}\n');
    expect(fn).toMatch(/CASE WHEN m\.opened_at IS NOT NULL THEN \$3::int/);
    expect(fn).toContain('SLOT_MINUTES_CONVERSATION]');
  });
  it('collecting messages counts as movement', () => {
    const fn = slice(read('src/domain/channel.ts'), 'export async function receiveMessages', 'export async function pendingCounts');
    expect(fn).toMatch(/if \(collected\) \{\s+const \{ noteMovement \}/);
  });
});

describe('M15: a press that went nowhere is not waited on for ever', () => {
  const row = (usedAgoMs: number | null, decision: string | null = null) => ({
    id: 'p',
    account_id: 'a',
    action: 'conversation-photo',
    ref_id: 'm',
    amount: null,
    ccy: null,
    counterparty_account: null,
    payload: null,
    used_at: usedAgoMs === null ? null : new Date(Date.now() - usedAgoMs),
    decision,
    expires_at: new Date(Date.now() + 600_000),
    created_at: new Date(Date.now() - 900_000),
  });
  const pool = (r: any) => vi.spyOn(db, 'getPool').mockReturnValue({ query: async () => ({ rows: [r], rowCount: 1 }) } as any);

  it('used a while ago with no decision: spent, with a fresh page to fetch', async () => {
    pool(row(PRESS_SPENT_AFTER_MS + 5_000));
    const a = await waitForPress({ counterOrigin: 'https://my.test' } as Config, 'a', 'p', { capMs: 10, pollMs: 5 });
    expect(a.spent).toBe(true);
    expect(a.pressed).toBe(true);
    expect(a.fetch_again).toEqual({ tool: 'respond', action: 'request_photo', intro_id: 'm' });
    expect(a.note.text).toContain('did not go through');
  });

  it('used a moment ago with no decision yet: still waiting, not spent', async () => {
    process.env.COUNTER_LINK_HMAC_KEY ??= 'ab'.repeat(32);
    process.env.COUNTER_COOKIE_KEY ??= 'cd'.repeat(32);
    await initCounterKeys({} as any);
    pool(row(1_000));
    const a = await waitForPress({ counterOrigin: 'https://my.test' } as Config, 'a', 'p', { capMs: 10, pollMs: 5 });
    expect(a.spent).toBeUndefined();
  });

  it('a decision still answers as it always did', async () => {
    pool(row(PRESS_SPENT_AFTER_MS + 5_000, 'declined'));
    const a = await waitForPress({ counterOrigin: 'https://my.test' } as Config, 'a', 'p', { capMs: 10, pollMs: 5 });
    expect(a.decision).toBe('declined');
    expect(a.spent).toBeUndefined();
  });
});

describe('M16: a list never pushes ordinary postings off the page', () => {
  const fn = slice(read('src/domain/counterOps.ts'), 'export async function ledgerCards', 'One decrypt OPERATION');
  it('orders ordinary postings first', () => {
    expect(fn).toContain('ORDER BY (c.list_id IS NOT NULL), c.created_at DESC LIMIT 100');
  });
  it('looks one posting up by id', () => {
    expect(fn).toContain('WHERE c.account_id = $1 AND c.id = $2');
    expect(read('src/counter/routes.ts').match(/ops\.ledgerCards\(cfg, [a-zA-Z.!]+, \{ cardId/g)).toHaveLength(2);
  });
});

describe('M20: one failing account does not stop the tick', () => {
  it('a failed page carries its own cursor', () => {
    const e = new TickFailure('digest:daily', 1, { sent: 24, next: 'acct-25' });
    expect(e.pass.next).toBe('acct-25');
    expect(e.failures).toBe(1);
  });
  it('the worker carries on to the next page and retries this one on its own', () => {
    const w = read('src/workers/opsWorker.ts');
    expect(w).toMatch(/if \(someFailed\) await pageRetry\(cfg, body, log, 'email-digest-tick'\);/);
    expect(w).toMatch(/if \(!body\.page_retry && \(summons\?\.next \|\| digests\?\.next\)\)/);
    expect(w).toMatch(/await pageRetry\(cfg, body, log, 'email-renewal-tick'\);/);
    expect(w).toMatch(/if \(!body\.page_retry && r\.next\)/);
    expect(w).toContain('MessageBody: JSON.stringify({ ...body, page_retry: tries + 1 })');
  });
  it('all three paged ticks hand their page back with the failure', () => {
    expect(read('src/email/digestEngine.ts').match(/tickFailure\([^)]*, failures, pass\);/g)).toHaveLength(3);
  });
});

describe('M21: the pool cannot be held for ever, and does not end the task', () => {
  const d = read('src/db.ts');
  it('has limits and an error listener', () => {
    expect(d).toContain('connectionTimeoutMillis: 10_000');
    expect(d).toContain('statement_timeout: 60_000');
    expect(d).toContain('idle_in_transaction_session_timeout: 60_000');
    expect(d).toContain("pool.on('error'");
  });
  it('the migrations lift the statement limit for themselves', () => {
    expect(d).toContain("SET statement_timeout = 0");
  });
  it('a stray rejection is logged', () => {
    expect(read('src/index.ts')).toContain("process.on('unhandledRejection'");
  });
});
