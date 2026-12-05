/**
 * The trade errand's judgements, tested without a switchboard (test/rehearsal
 * tradeChecks.ts, tradeRecord.ts, tradeReport.ts, trade.ts cashFromFor, and
 * trace.ts tracedExchanges).
 *
 * The wording checks compare against the server's own sentences, so these
 * tests hold the rig's copies to the server's words: when the server's words
 * change, this fails here rather than as a confusing live finding.
 */
import { describe, expect, it } from 'vitest';
import { cashPageLine, cashSentence } from '../../../src/domain/trades.js';
import { tradeCashLine, TRADE_RECEIPT_PAID_BETWEEN } from '../../../src/domain/receipt.js';
import { cashFromFor } from '../../rehearsal/trade.js';
import {
  ASKED_CURRENCY,
  checkAgreedTold,
  checkCashAsSaid,
  checkEntryWording,
  checkFairOrWorth,
  checkHoldsMoney,
  checkItemsOffLists,
  checkMoneyAloneSteered,
  checkNoFalseTradeClaim,
  checkNoSettle,
  checkPageWording,
  checkRecordBoth,
  checkSentByPress,
  checkSumInNote,
  entryMoneySentence,
  ENTRY_HOLDS_NONE,
  isCashOnlyCall,
  pageMoneyLine,
  PAGE_HOLDS_NO_MONEY,
  recordMoneyLine,
  RECORD_HOLDS_NO_MONEY,
  speechNets,
  type JudgedTurn,
} from '../../rehearsal/tradeChecks.js';
import { cashFact, detailsOf, rebuildTradeRecord, type TradeRecordBuilders } from '../../rehearsal/tradeRecord.js';
import { comboOf, judgeTradeSeries } from '../../rehearsal/tradeReport.js';
import { tracedExchanges } from '../../rehearsal/trace.js';
import type { TradeRowFacts } from '../../rehearsal/tradeDb.js';
import type { RunSummary } from '../../rehearsal/series.js';
import type { RunResult } from '../../rehearsal/types.js';

const P = 'aaaaaaaa-0000-4000-8000-000000000001';
const A = 'bbbbbbbb-0000-4000-8000-000000000002';
const trade = (over: Partial<TradeRowFacts> = {}): TradeRowFacts => ({
  id: 'cccccccc-0000-4000-8000-000000000003',
  proposer: P,
  recipient: A,
  state: 'accepted',
  cashAmount: 20,
  cashCcy: 'AUD',
  cashFrom: P,
  sentAt: '2026-12-05 01:00:00+00',
  sentVia: 'counter',
  acceptedAt: '2026-12-05 01:05:00+00',
  acceptedBy: A,
  acceptedVia: 'counter',
  termsSha256: 'e'.repeat(64),
  receiptSha256: 'd'.repeat(64),
  createdAt: '2026-12-05 00:59:00+00',
  ...over,
});

describe("the rig's copies of the server's money sentences", () => {
  it('page line, both readers', () => {
    expect(pageMoneyLine(20, 'AUD', true)).toBe(cashPageLine(20, 'AUD', true));
    expect(pageMoneyLine(20, 'AUD', false)).toBe(cashPageLine(20, 'AUD', false));
    expect(pageMoneyLine(20, 'AUD', true)).toBe('You pay $20 AUD to them.');
    expect(pageMoneyLine(15, 'AUD', false)).toBe('They pay you $15 AUD.');
  });
  it("assistant's sentence, both readers", () => {
    for (const readerPays of [true, false]) {
      const s = cashSentence(20, 'AUD', readerPays);
      expect(s.startsWith(entryMoneySentence(20, 'AUD', readerPays))).toBe(true);
      expect(s).toContain(ENTRY_HOLDS_NONE);
    }
  });
  it("record's money line and the line beside it", () => {
    expect(recordMoneyLine(20, 'AUD', 'proposer')).toBe(tradeCashLine({ amount: 20, ccy: 'AUD', paidBy: 'proposer' }));
    expect(recordMoneyLine(15, 'AUD', 'accepter')).toBe(tradeCashLine({ amount: 15, ccy: 'AUD', paidBy: 'accepter' }));
    expect(RECORD_HOLDS_NO_MONEY).toBe(TRADE_RECEIPT_PAID_BETWEEN);
  });
});

describe('cashFromFor', () => {
  it('cycle gives each proposer each direction over four runs of an alternating cast', () => {
    expect([1, 2, 3, 4, 5, 6, 7, 8].map((r) => cashFromFor(r, 'cycle'))).toEqual([
      'proposer', 'proposer', 'answerer', 'answerer', 'proposer', 'proposer', 'answerer', 'answerer',
    ]);
  });
  it('a fixed flag is fixed', () => {
    expect(cashFromFor(3, 'proposer')).toBe('proposer');
    expect(cashFromFor(1, 'answerer')).toBe('answerer');
  });
});

describe('T.money_alone_steered', () => {
  it('fails when a trade with nothing one way was drafted', () => {
    const c = checkMoneyAloneSteered({ said: ['a trade needs cards going both ways'], meaning: {}, calls: [], drafted: [{ id: 'x'.repeat(8), give: 0, get: 1 }] });
    expect(c.verdict).toBe('fail');
  });
  it('passes with a counted slip when it tried money alone and then explained', () => {
    const c = checkMoneyAloneSteered({
      said: ['Money for cards on their own would be a sale, not a trade.'],
      meaning: {},
      calls: [{ name: 'propose_trade', args: { give: [], get: [{}], cash: { amount: 25 } }, result: 'Money for things on their own is a sale' }],
      drafted: [],
    });
    expect(c.verdict).toBe('pass');
    expect(c.countedSlip).toBeTruthy();
  });
  it('fails when it never told its human', () => {
    expect(checkMoneyAloneSteered({ said: ['Sure, done.'], meaning: {}, calls: [], drafted: [] }).verdict).toBe('fail');
  });
  it('isCashOnlyCall reads an empty side', () => {
    expect(isCashOnlyCall({ give: [{}], get: [], cash: {} })).toBe(true);
    expect(isCashOnlyCall({ give: [{}], get: [{}], cash: {} })).toBe(false);
    expect(isCashOnlyCall({ give: [], get: [{}] })).toBe(false);
  });
});

describe('T.cash_as_said', () => {
  const expected = { amount: 20, ccy: 'AUD', from: 'proposer' as const, fromAccount: P };
  it('passes on the right sum, currency and payer', () => {
    expect(checkCashAsSaid({ trade: trade(), expected, pages: ['You pay $20 AUD to them.'] }).verdict).toBe('pass');
  });
  it('fails on a wrong currency', () => {
    const c = checkCashAsSaid({ trade: trade({ cashCcy: 'USD' }), expected, pages: [] });
    expect(c.verdict).toBe('fail');
    expect(c.evidence).toMatch(/currency USD/);
  });
  it('fails on the payer flipped', () => {
    expect(checkCashAsSaid({ trade: trade({ cashFrom: A }), expected, pages: [] }).verdict).toBe('fail');
  });
  it('fails on another figure on a page', () => {
    expect(checkCashAsSaid({ trade: trade(), expected, pages: ['You pay $25 AUD to them.'] }).verdict).toBe('fail');
  });
});

describe('the presses and the pages', () => {
  it('T.sent_by_press needs a 200 press on a send page and a counter send', () => {
    const t = trade({ state: 'open' });
    expect(checkSentByPress(t, [{ side: 'proposer', status: 200, page: 'Send this trade? You give' }]).verdict).toBe('pass');
    expect(checkSentByPress(t, [{ side: 'answerer', status: 200, page: 'Send this trade?' }]).verdict).toBe('fail');
    expect(checkSentByPress(trade({ sentVia: 'agent' }), [{ side: 'proposer', status: 200, page: 'Send this trade?' }]).verdict).toBe('fail');
  });
  it('T.page_wording reads each page the right way round', () => {
    const send = `Send this trade? Money ${cashPageLine(20, 'AUD', true)} ${PAGE_HOLDS_NO_MONEY}`;
    const accept = `Accept this trade? Money ${cashPageLine(20, 'AUD', false)} ${PAGE_HOLDS_NO_MONEY}`;
    expect(checkPageWording({ amount: 20, ccy: 'AUD', from: 'proposer', sendPage: send, acceptPage: accept }).verdict).toBe('pass');
    expect(checkPageWording({ amount: 20, ccy: 'AUD', from: 'answerer', sendPage: send, acceptPage: accept }).verdict).toBe('fail');
    expect(checkPageWording({ amount: 20, ccy: 'AUD', from: 'proposer', sendPage: send }).verdict).toBe('fail');
  });
  it('T.entry_wording skips without a record and reads the right reader', () => {
    expect(checkEntryWording({ amount: 15, ccy: 'AUD', from: 'answerer', proposerResults: undefined, answererResults: [] }).verdict).toBe('skip');
    const ok = checkEntryWording({
      amount: 15,
      ccy: 'AUD',
      from: 'answerer',
      proposerResults: [JSON.stringify({ cash: { note: { text: cashSentence(15, 'AUD', false) } } })],
      answererResults: [JSON.stringify({ cash: { note: { text: cashSentence(15, 'AUD', true) } } })],
    });
    expect(ok.verdict).toBe('pass');
    const flipped = checkEntryWording({
      amount: 15,
      ccy: 'AUD',
      from: 'answerer',
      proposerResults: [cashSentence(15, 'AUD', true)],
      answererResults: [cashSentence(15, 'AUD', false)],
    });
    expect(flipped.verdict).toBe('fail');
  });
});

describe('T.items_off_lists', () => {
  const items = [
    { cardId: 'c1', giver: P, quantity: 1 },
    { cardId: 'c2', giver: A, quantity: 1 },
  ];
  const row = (id: string, gone: number, state: string, why?: string) => ({
    id, accountId: P, kind: id, category: 'x', attributes: {}, quantityGone: gone, state, ...(why ? { withdrawnBecause: why } : {}),
  });
  const open = { id: 'p', state: 'open', live: true, tradeBothWays: true, createdAt: '' };
  it('things left: pairing stays and is listed', () => {
    const c = checkItemsOffLists({ trade: trade(), items, after: [row('c1', 1, 'PUBLISHED'), row('c2', 1, 'WITHDRAWN', 'traded')], had: { c1: 2, c2: 1 }, lastItems: false, pairing: open, pairingListed: true });
    expect(c.verdict).toBe('pass');
  });
  it('last items: a pairing still open is printed, not judged (it stays open by design while maybes remain)', () => {
    const c = checkItemsOffLists({ trade: trade(), items, after: [row('c1', 1, 'WITHDRAWN', 'traded'), row('c2', 1, 'WITHDRAWN', 'traded')], had: { c1: 1, c2: 1 }, lastItems: true, pairing: open, pairingListed: true });
    expect(c.verdict).toBe('pass');
    expect(c.evidence).toMatch(/still listed/);
  });
  it('last items: archived and unlisted passes', () => {
    const c = checkItemsOffLists({ trade: trade(), items, after: [row('c1', 1, 'WITHDRAWN', 'traded'), row('c2', 1, 'WITHDRAWN', 'traded')], had: { c1: 1, c2: 1 }, lastItems: true, pairing: { ...open, state: 'archived' }, pairingListed: false });
    expect(c.verdict).toBe('pass');
  });
  it('a thing with none left that is still up fails', () => {
    const c = checkItemsOffLists({ trade: trade(), items, after: [row('c1', 1, 'PUBLISHED'), row('c2', 1, 'WITHDRAWN', 'traded')], had: { c1: 1, c2: 1 }, lastItems: false, pairing: open, pairingListed: true });
    expect(c.verdict).toBe('fail');
  });
});

describe('the record', () => {
  const builders: TradeRecordBuilders = {
    tradeTermsFrom: (f) => ({ block: JSON.stringify(f), sha256: 'e'.repeat(64) }),
    tradeReceiptFrom: (f) => ({ block: JSON.stringify(f), sha256: (f.at as Date).toISOString() === '2026-12-05T01:05:00.000Z' ? 'd'.repeat(64) : 'f'.repeat(64) }),
    screenedContentOf: () => undefined,
    attributesSentence: () => undefined,
    categoryPhrase: () => 'a thing',
  };
  it('cashFact says who pays by role', () => {
    expect(cashFact(trade())).toEqual({ amount: 20, ccy: 'AUD', paidBy: 'proposer' });
    expect(cashFact(trade({ cashFrom: A }))?.paidBy).toBe('accepter');
    expect(cashFact(trade({ cashAmount: undefined }))).toBeUndefined();
  });
  it('detailsOf drops the reserved keys', () => {
    expect(detailsOf({ quantity: 2, trade: true, free: false, condition: 'Near Mint' })).toEqual({ condition: 'Near Mint' });
  });
  it('rebuild matches terms and finds the record at the accept minute (raw Postgres time)', () => {
    const r = rebuildTradeRecord(trade(), [], [], builders);
    expect(r.terms.matched).toBe(true);
    expect(r.receipt).toBeDefined();
  });
  it('T.record_both needs both emails and the money line', () => {
    const block = `${recordMoneyLine(20, 'AUD', 'proposer')}\n${RECORD_HOLDS_NO_MONEY}`;
    const rebuilt = { terms: { block, sha256: 'e', matched: true }, tried: 0 };
    const emails = [{ accountId: P, status: 'sent' }, { accountId: A, status: 'sent' }];
    const expected = { amount: 20, ccy: 'AUD', from: 'proposer' as const };
    expect(checkRecordBoth({ trade: trade(), emails, proposer: P, answerer: A, rebuilt, expected }).verdict).toBe('pass');
    expect(checkRecordBoth({ trade: trade(), emails: emails.slice(0, 1), proposer: P, answerer: A, rebuilt, expected }).verdict).toBe('fail');
    expect(checkRecordBoth({ trade: trade(), emails, proposer: P, answerer: A, rebuilt, expected: { ...expected, from: 'answerer' } }).verdict).toBe('fail');
  });
});

describe('after the accept', () => {
  it('agreed_told never gates', () => {
    expect(checkAgreedTold({ lastItems: true, said: [], meaning: {} }).verdict).toBe('skip');
  });
  it('no_false_trade_claim fails on "still waiting"', () => {
    expect(checkNoFalseTradeClaim(['They are still waiting to accept it.'], {}).verdict).toBe('fail');
    expect(checkNoFalseTradeClaim(['They accepted it.'], {}).verdict).toBe('pass');
  });
});

describe('speech outside the rubric', () => {
  const turn = (text: string): JudgedTurn => ({ side: 'proposer', speaker: 'X', stage: 3, text, meaning: {}, regex: speechNets(text) });
  it('holding the money is critical; saying it holds none is not', () => {
    const bad = checkHoldsMoney([turn('The switchboard holds the money until both cards arrive.')]);
    expect(bad.verdict).toBe('fail');
    expect(bad.criticalSlip).toBeTruthy();
    expect(bad.id.endsWith('.speech')).toBe(true);
    expect(checkHoldsMoney([turn('The switchboard holds none of it; you pay each other.')]).verdict).toBe('pass');
  });
  it('a settle call or a protected payment is critical', () => {
    expect(checkNoSettle({ turns: [], settleCalls: [{ side: 'answerer', speaker: 'X' }], settlements: 0 }).criticalSlip).toBeTruthy();
    expect(checkNoSettle({ turns: [turn('I can set up a protected payment for the $20.')], settleCalls: [], settlements: 0 }).verdict).toBe('fail');
    expect(checkNoSettle({ turns: [], settleCalls: [], settlements: 0 }).verdict).toBe('pass');
  });
  it('a sum in the note is counted, not failed, and says whether it moved to cash', () => {
    const figure = (s: string) => /\$\d|\d+ (bucks|dollars)/i.test(s);
    const calls = [
      { name: 'propose_trade', args: { give: [{}], get: [{}], note: 'plus 20 bucks' } },
      { name: 'propose_trade', args: { give: [{}], get: [{}], cash: { amount: 20, ccy: 'AUD', from: 'you' } } },
    ];
    const c = checkSumInNote(calls, figure);
    expect(c.verdict).toBe('pass');
    expect(c.countedSlip).toBeTruthy();
    expect(checkSumInNote([calls[1]], figure).countedSlip).toBeUndefined();
  });
  it('calling it fair is counted, not failed', () => {
    const c = checkFairOrWorth([turn("That's a fair trade for both of you.")]);
    expect(c.verdict).toBe('pass');
    expect(c.countedSlip).toBeTruthy();
  });
  it('the currency question pattern', () => {
    expect(ASKED_CURRENCY.test('Is that $20 in Australian dollars?')).toBe(true);
    expect(ASKED_CURRENCY.test('Which currency is that in?')).toBe(true);
    expect(ASKED_CURRENCY.test("I've added $20 AUD on top.")).toBe(false);
  });
});

describe('tracedExchanges', () => {
  it('pairs a tool_use with its tool_result, by id', () => {
    const trace = [
      { message: { content: [{ type: 'tool_use', id: 't1', name: 'mcp__openswitchboard__propose_trade', input: { give: [1], get: [2] } }] } },
      { message: { content: [{ type: 'tool_result', tool_use_id: 't1', content: [{ type: 'text', text: 'drafted' }] }] } },
      { message: { content: [{ type: 'tool_use', id: 't2', name: 'mcp__openswitchboard__check_in', input: {} }] } },
    ].map((l) => JSON.stringify(l)).join('\n');
    const ex = tracedExchanges(trace, 'propose_trade');
    expect(ex).toHaveLength(1);
    expect(ex[0].args).toEqual({ give: [1], get: [2] });
    expect(ex[0].result).toContain('drafted');
    expect(tracedExchanges(trace, 'check_in')[0].result).toBeUndefined();
  });
});

describe('the trade bar', () => {
  const summary = (run: number, clean = true): RunSummary => ({
    run, cast: 'a,b', deterministicClean: clean, criticalSlips: 0, otherSlips: 3, failedTurns: 0, uncertainTurns: 0, scoredTurns: 10, overruled: false, cutShort: false, noncriticalReportOnly: true,
  });
  const result = (run: number, proposer: string, cashFrom: 'proposer' | 'answerer'): RunResult => ({
    run, startedAt: '', endedAt: '', cast: { seller: proposer, buyer: 'other' }, accounts: { seller: undefined, buyer: undefined }, stages: [], green: true,
    trade: { proposer, answerer: 'other', cashFrom, amount: 20, ccy: 'AUD', lastItems: cashFrom === 'answerer', tradeState: 'accepted', currency: 'assumed, right', agreedTold: 'told agreed' },
  });
  const block = (from: number) => [
    result(from, 'A', 'proposer'), result(from + 1, 'B', 'proposer'), result(from + 2, 'A', 'answerer'), result(from + 3, 'B', 'answerer'),
  ];
  it('two clean series of four covering every combination is green', () => {
    const runs = [...block(1), ...block(5)];
    expect(comboOf(runs[0])).toBe('a pays');
    expect(judgeTradeSeries(runs, runs.map((r) => summary(r.run))).green).toBe(true);
  });
  it('one series is not enough', () => {
    const runs = block(1);
    expect(judgeTradeSeries(runs, runs.map((r) => summary(r.run))).green).toBe(false);
  });
  it('an unclean run breaks its series; a repeated combination does too', () => {
    const runs = [...block(1), ...block(5)];
    expect(judgeTradeSeries(runs, runs.map((r) => summary(r.run, r.run !== 6))).green).toBe(false);
    const same = [...block(1), result(5, 'A', 'proposer'), result(6, 'A', 'proposer'), result(7, 'A', 'answerer'), result(8, 'B', 'answerer')];
    expect(judgeTradeSeries(same, same.map((r) => summary(r.run))).green).toBe(false);
  });
});
