/**
 * REVIEW L10 (Lachlan, 4 December 2026): a message refused for a figure or a
 * contact detail is still read by the grooming check. It goes back either way.
 * Only a flag keeps its words, sealed, and opens a safety review.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import * as db from '../../src/db.js';
import { runIntake, READ_AFTER_REFUSAL } from '../../src/intake/pipe.js';
import { SAFETY_REVIEW_REASON, UNREADABLE_DETAIL } from '../../src/intake/checks/messageSafety.js';
import { entryParams, flaggedAfterRefusal } from '../../src/safety/ledger.js';
import { generateSafetyKeypair, publicKeyFromPem } from '../../src/safety/keys.js';
import type { Check, CheckResult, IntakeItem, Verdict } from '../../src/intake/types.js';

afterEach(() => vi.restoreAllMocks());

const item: IntakeItem = { door: 'message', sender_account: 'acct-1', text: 'text me on 0412 345 678' };

const stub = (name: string, result: Partial<CheckResult>, calls?: string[]): Check => ({
  name,
  doors: ['message', 'offer_words'],
  async run() {
    calls?.push(name);
    return { name, outcome: 'pass', ...result } as CheckResult;
  },
});
const contactRefuses = stub('contactDetails', { outcome: 'refuse', reason_code: 'contact-in-words' });
const flagged = (calls?: string[]) =>
  stub('messageSafety', { outcome: 'hold', reason_code: SAFETY_REVIEW_REASON, detail: 'grooming' }, calls);

function poolSpy() {
  const sql: string[] = [];
  vi.spyOn(db, 'getPool').mockReturnValue({
    query: async (q: string) => {
      sql.push(q);
      return { rows: [{ id: '00000000-0000-4000-8000-000000000001', preserved: 0 }], rowCount: 1 };
    },
  } as any);
  return sql;
}

describe('L10: the grooming check reads a refused message', () => {
  it('runs after a contact-detail or figure refusal, and the message still goes back', async () => {
    const sql = poolSpy();
    const calls: string[] = [];
    const v = await runIntake(undefined, item, {
      checks: [contactRefuses, flagged(calls)],
      ledger: { recordVerdict() {} },
      warn: () => {},
    });
    expect(calls).toEqual(['messageSafety']);
    expect(v.outcome).toBe('refuse');
    expect(v.reason_code).toBe('contact-in-words');
    expect(flaggedAfterRefusal(v)).toBe(true);
    expect(sql.some((q) => q.includes('INSERT INTO safety_reviews'))).toBe(true);
  });

  it('a clean read keeps nothing and opens nothing', async () => {
    const sql = poolSpy();
    const v = await runIntake(undefined, item, {
      checks: [contactRefuses, stub('messageSafety', {})],
      ledger: { recordVerdict() {} },
    });
    expect(v.outcome).toBe('refuse');
    expect(v.checks.map((c) => c.name)).toEqual(['contactDetails']);
    expect(flaggedAfterRefusal(v)).toBe(false);
    expect(sql).toEqual([]);
  });

  it('an unreadable verdict or a failed read is not a flag', async () => {
    poolSpy();
    const unreadable = await runIntake(undefined, item, {
      checks: [contactRefuses, stub('messageSafety', { outcome: 'hold', reason_code: SAFETY_REVIEW_REASON, detail: UNREADABLE_DETAIL })],
      ledger: { recordVerdict() {} },
    });
    expect(flaggedAfterRefusal(unreadable)).toBe(false);
    const thrower: Check = { name: 'messageSafety', doors: ['message'], async run() { throw new Error('down'); } };
    const failed = await runIntake(undefined, item, { checks: [contactRefuses, thrower], ledger: { recordVerdict() {} } });
    expect(failed.outcome).toBe('refuse');
    expect(failed.checks).toHaveLength(1);
  });

  it('other refusals still never cost the call', async () => {
    const calls: string[] = [];
    await runIntake(undefined, item, {
      checks: [stub('suspended', { outcome: 'refuse', reason_code: 'suspended' }), flagged(calls)],
      ledger: { recordVerdict() {} },
    });
    expect(calls).toEqual([]);
    expect([...READ_AFTER_REFUSAL].sort()).toEqual(['contactDetails', 'moneyFigure']);
  });

  it('the ledger seals the words of a flagged refusal, and keeps nothing of any other', () => {
    const publicKey = publicKeyFromPem(generateSafetyKeypair().publicPem);
    const refusedOnly: Verdict = {
      outcome: 'refuse',
      reason_code: 'contact-in-words',
      checks: [{ name: 'contactDetails', outcome: 'refuse', reason_code: 'contact-in-words' }],
    };
    expect(entryParams(publicKey, item, refusedOnly).slice(9, 12)).toEqual([null, null, null]);
    const flaggedVerdict: Verdict = {
      ...refusedOnly,
      checks: [...refusedOnly.checks, { name: 'messageSafety', outcome: 'hold', reason_code: SAFETY_REVIEW_REASON, detail: 'grooming' }],
    };
    const p = entryParams(publicKey, item, flaggedVerdict);
    expect(p.slice(9, 12).every((x) => x !== null)).toBe(true);
    expect(JSON.stringify(p)).not.toContain('0412');
    // The constraint in migration 079 matches exactly what reasonCodesOnly writes.
    expect(JSON.parse(p[12] as string)).toContainEqual({ name: 'messageSafety', outcome: 'hold', reason_code: SAFETY_REVIEW_REASON });
    const mig = readFileSync(join(__dirname, '..', '..', 'migrations', '079_ledger_flagged_refusal.sql'), 'utf8');
    expect(mig).toContain('"name": "messageSafety", "outcome": "hold", "reason_code": "safety-review"');
  });
});
