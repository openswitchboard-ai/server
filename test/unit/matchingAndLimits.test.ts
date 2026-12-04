/**
 * Batch 1c of the 10 November review (4 December 2026):
 *  - M18a: the introduction is inserted only while both postings are up and
 *    both people in good standing, read in the insert itself;
 *  - M9: what a person ruled out, and a raised bar, hold under Jev;
 *  - M5: someone still in line gets no details, names or figure page;
 *  - L11: the public pulse counts people, in four-character cells, and a bare
 *    geohash is kept to four characters;
 *  - L21: the state-changing tools all sit under the hourly write ceiling.
 * L3 is in identifiers.test.ts beside the other refine tests.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { judgeWithJev, jevTier, type JudgeRequest } from '../../src/domain/jevJudge.js';
import type { JevResult } from '../../src/shadow/jev.js';
import { normaliseGeo } from '../../src/geo/normalise.js';

const read = (f: string) => readFileSync(join(__dirname, '..', '..', f), 'utf8');

const WANT = { kind: 'sim racing brake spring', attributes: { brand: 'fanatec', model: 'csl elite' } };
const HAVE = { kind: 'upgraded Fanatec pedal spring', attributes: { brand: 'fanatec', model: 'csl elite' } };
const req = (over: Partial<JudgeRequest> = {}): JudgeRequest => ({
  key: 'k',
  score: 0.9,
  rulesTier: 'possible',
  want: { id: 'w', category: 'goods.x', ...WANT },
  have: { id: 'h', category: 'goods.x', ...HAVE },
  ...over,
});
const answer = (same: number, compatible: number, specific?: number): JevResult => ({
  ok: true,
  latencyMs: 1,
  answers: {
    same_kind_of_thing: { type: 'noul', noul: same },
    compatible: { type: 'noul', noul: compatible },
    ...(specific !== undefined ? { same_specific_item: { type: 'noul', noul: specific } } : {}),
  },
} as JevResult);

describe('M9: a ruled-out pair stays at most POSSIBLE under Jev', () => {
  it('Jev’s SURE is capped where one side said not_these', async () => {
    const ask = vi.fn(async () => answer(0.95, 0.95));
    const free = await judgeWithJev([req()], () => {}, { ask, enabled: true });
    expect(free.get('k')?.tier).toBe('sure');
    const capped = await judgeWithJev([req({ capAtPossible: true })], () => {}, { ask, enabled: true });
    expect(capped.get('k')?.tier).toBe('possible');
  });

  it('a shared identifier cannot settle a ruled-out pair to SURE either', async () => {
    const ask = vi.fn(async () => answer(0.6, 0.6, 0.99));
    const out = await judgeWithJev([req({ capAtPossible: true, sharedIdentifier: true })], () => {}, { ask, enabled: true });
    expect(out.get('k')?.tier).not.toBe('sure');
  });

  it('a raised bar is added to Jev’s SURE bars', () => {
    expect(jevTier({ same_kind: 0.75, compatible: 0.75, same_specific: null }, WANT, HAVE)).toBe('sure');
    expect(jevTier({ same_kind: 0.75, compatible: 0.75, same_specific: null }, WANT, HAVE, 0.1)).toBe('possible');
  });

  it('the matcher sends the cap and the bump', () => {
    const m = read('src/domain/matcher.ts');
    expect(m).toMatch(/p\.judged\.parts\.words\.negated \? \{ capAtPossible: true \}/);
    expect(m).toMatch(/bump: Math\.max\(Number\(p\.want\.threshold_bump/);
  });
});

describe('M18a: nothing is introduced to a posting that came down or a suspended person', () => {
  const m = read('src/domain/matcher.ts');
  it('the insert reads both postings and both people again, in the same statement', () => {
    const insert = m.slice(m.indexOf('const insertSql = `INSERT INTO matches'), m.indexOf('RETURNING id`;'));
    expect(insert).not.toContain('VALUES');
    expect(insert.match(/c\.lifecycle_state = 'PUBLISHED' AND c\.expires_at > now\(\)/g)).toHaveLength(2);
    expect(insert.match(/a\.suspended_at IS NULL/g)).toHaveLength(2);
    expect(insert).toContain('ON CONFLICT (card_want, card_hav');
  });
  it('a suspended person is never a candidate', () => {
    expect(m).toMatch(/AND a\.status = 'active'\n\s+AND a\.suspended_at IS NULL/);
  });
});

describe('M5: someone still in line', () => {
  it('gets no details or names', () => {
    const src = read('src/domain/matches.ts');
    const fn = src.slice(src.indexOf('export async function getStagePayload'));
    expect(fn.slice(0, fn.indexOf('switch (stage)'))).toMatch(
      /\(stage === 2 \|\| stage === 3\) && m\.state === 'open' && m\.live === false/,
    );
  });
  it('gets no figure page, from the tool or the page', () => {
    const links = read('src/domain/humanLinks.ts');
    const fn = links.slice(links.indexOf('export async function sendNumberLink'));
    expect(fn.slice(0, fn.indexOf('createApprovalLink'))).toContain('if (m.live === false)');
    expect(read('src/counter/routes.ts')).toMatch(/if \(m\.live === false\) return \{ error: "You're in line for this one\./);
  });
});

describe('L11: the public pulse', () => {
  it('a bare geohash is kept to four characters', () => {
    const g = normaliseGeo({ bucket: 'r3dp3g5xq', radius_km: 10 });
    expect(g.geo.bucket).toBe('r3dp');
    expect(g.radius_km).toBe(10);
  });
  it('counts people, not postings, in four-character cells', () => {
    const p = read('src/domain/pulse.ts');
    expect(p).toContain('WHERE c.people >= ${K_ANON}');
    expect(p).toContain('count(DISTINCT account_id)::int AS people');
    expect(p).toContain("THEN left(${geo}->>'bucket', 4)");
    expect(p).not.toMatch(/open_want_count \+ c\.open_have_count >=/);
  });
});

describe('L21: every state-changing tool is under the hourly ceiling', () => {
  it('lists the five that were missing', () => {
    const t = read('src/mcp/tools.ts');
    const set = t.slice(t.indexOf('const WRITE_TOOLS = new Set(['), t.indexOf(']);', t.indexOf('const WRITE_TOOLS')));
    for (const name of ['amend_intent', 'withdraw_intent', 'withdraw_list', 'standing_arrangement', 'open_conversation']) {
      expect(set).toContain(`'${name}'`);
    }
  });
});
