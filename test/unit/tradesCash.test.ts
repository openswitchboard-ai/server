/**
 * MONEY ONE WAY ON A TRADE (the trades design, phase P3; migration 080;
 * src/domain/trades.ts, src/domain/receipt.ts).
 *
 * Held here, on the pure parts:
 *
 *  - the shape of the money on a call: one sum, its currency, who pays;
 *  - the sum held to the rules every figure keeps (negotiation.ts money);
 *  - money for things alone is a sale, refused in words;
 *  - who pays, read from each side, for the assistant, the page and the record;
 *  - the same draft again, and the walk a figure is watched for;
 *  - the record: the money line, the paying line, and a trade with no money
 *    reading exactly as it did before;
 *  - the tool, the per-family wording, the manual and the migration;
 *  - and the copy: every new sentence held to the house register.
 *
 * The money through the draft, the send, the accept and the pages, on a board
 * in memory, is in trades.test.ts ("money one way on top of the things").
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

import * as trades from '../../src/domain/trades.js';
import * as receipt from '../../src/domain/receipt.js';
import { CURRENCY_WORDS, MANDATE_AMOUNT_MAX, money } from '../../src/domain/negotiation.js';
import { isLadderPattern } from '../../src/domain/matchRules.js';
import { lintEmailCopy, lintHumanCopy } from '../../src/email/lint.js';
import { TOOLS, argumentComplaint, toolsFor } from '../../src/mcp/tools.js';
import { DESCRIPTION_OVERRIDES } from '../../src/mcp/clientFamilies.js';
import { MANUAL, MANUAL_CHANGELOG, MANUAL_SECTION_CAP, manualSection } from '../../src/mcp/instructions.js';

const ANA = 'aaaaaaaa-0000-4000-8000-000000000001';
const BEPPE = 'bbbbbbbb-0000-4000-8000-000000000002';
const root = join(__dirname, '..', '..');

const thrown = (f: () => unknown): string => {
  try {
    f();
  } catch (e: any) {
    return String(e?.message ?? e);
  }
  throw new Error('expected a refusal');
};

// ---------------------------------------------------------------------------
describe('the money on a call', () => {
  it('is absent, or one sum one way with its currency', () => {
    expect(trades.readTradeCash(undefined)).toBeUndefined();
    expect(trades.readTradeCash(null)).toBeUndefined();
    expect(trades.readTradeCash({ amount: 20, ccy: 'AUD', from: 'you' })).toEqual({ amount: 20, ccy: 'AUD', from: 'you' });
    expect(trades.readTradeCash({ amount: 7.5, ccy: 'nzd', from: 'them' })).toEqual({ amount: 7.5, ccy: 'NZD', from: 'them' });
  });

  it('refuses any other shape in words, and names the field', () => {
    for (const bad of [
      5,
      'twenty dollars',
      [{ amount: 20, ccy: 'AUD', from: 'you' }],
      { amount: 20, ccy: 'AUD' },
      { amount: 20, ccy: 'AUD', from: 'me' },
      { amount: 20, ccy: 'AUD', from: 'you', to: 'them' },
      { ccy: 'AUD', from: 'you' },
    ]) {
      expect(thrown(() => trades.readTradeCash(bad)), JSON.stringify(bad)).toBe(trades.TRADE_CASH_SHAPE_WORDS);
    }
    try {
      trades.readTradeCash({ amount: 20, ccy: 'AUD', from: 'us' });
    } catch (e: any) {
      expect(e.validation).toEqual(['cash']);
    }
  });

  it('holds the sum to the rules every figure keeps, through the same helper, in the same words', () => {
    const label = trades.TRADE_CASH_LABEL;
    for (const [amount, words] of [
      [0, `${label} needs to be more than nothing.`],
      [-3, `${label} needs to be more than nothing.`],
      ['lots', `${label} needs to be a number.`],
      [20.001, `${label} goes no finer than cents.`],
      [MANDATE_AMOUNT_MAX + 1, `${label} runs past what this switchboard carries.`],
    ] as [unknown, string][]) {
      expect(thrown(() => trades.readTradeCash({ amount, ccy: 'AUD', from: 'you' })), String(amount)).toBe(words);
      expect(money(label, amount)).toEqual({ ok: false, error: words });
    }
    expect(thrown(() => trades.readTradeCash({ amount: 20, ccy: 'A$', from: 'you' }))).toBe(CURRENCY_WORDS);
    expect(thrown(() => trades.readTradeCash({ amount: 20, ccy: '', from: 'you' }))).toBe(CURRENCY_WORDS);
    expect(trades.readTradeCash({ amount: 19.99, ccy: 'AUD', from: 'you' })!.amount).toBe(19.99);
  });

  it('money for things alone is a sale', () => {
    const cash = { amount: 20, ccy: 'AUD', from: 'you' };
    const one = [{ item_id: 'x' }];
    expect(trades.isCashOnly({ give: one, get: one, cash })).toBe(false);
    expect(trades.isCashOnly({ give: [], get: one, cash })).toBe(true);
    expect(trades.isCashOnly({ give: one, get: [], cash })).toBe(true);
    expect(trades.isCashOnly({ give: one, cash })).toBe(true);
    expect(trades.isCashOnly({ get: one, cash })).toBe(true);
    expect(trades.isCashOnly({ give: [], get: [] })).toBe(false);
    expect(trades.isCashOnly({ give: [], get: one, cash: null })).toBe(false);
  });

  it('the tool takes the money in exactly that shape', () => {
    const base = { pairing_id: ANA, give: [{ item_id: ANA }], get: [{ item_id: BEPPE }] };
    expect(argumentComplaint('propose_trade', { ...base, cash: { amount: 20, ccy: 'AUD', from: 'you' } })).toBeUndefined();
    expect(argumentComplaint('propose_trade', { ...base, cash: { amount: 20, ccy: 'AUD', from: 'them' } })).toBeUndefined();
    expect(argumentComplaint('propose_trade', { ...base, cash: { amount: 0, ccy: 'AUD', from: 'you' } })).toBeDefined();
    expect(argumentComplaint('propose_trade', { ...base, cash: { amount: 20, ccy: 'aud', from: 'you' } })).toBeDefined();
    expect(argumentComplaint('propose_trade', { ...base, cash: { amount: 20, from: 'you' } })).toBeDefined();
    expect(argumentComplaint('propose_trade', { ...base, cash: 20 })).toBeDefined();
    // An empty side with money is said in words before the shape check.
    expect(argumentComplaint('propose_trade', { ...base, give: [], cash: { amount: 20, ccy: 'AUD', from: 'you' } })).toBe(trades.TRADE_CASH_ONLY_WORDS);
    expect(argumentComplaint('propose_trade', { pairing_id: ANA, give: [{ item_id: ANA }], cash: { amount: 20, ccy: 'AUD', from: 'them' } })).toBe(trades.TRADE_CASH_ONLY_WORDS);
    expect(argumentComplaint('propose_trade', { ...base, give: [] })).not.toBe(trades.TRADE_CASH_ONLY_WORDS);
    const schema: any = TOOLS.find((t) => t.name === 'propose_trade')!.inputSchema;
    expect(schema.properties.cash).toMatchObject({
      type: 'object',
      required: ['amount', 'ccy', 'from'],
      additionalProperties: false,
      properties: {
        amount: { type: 'number', exclusiveMinimum: 0 },
        ccy: { type: 'string', pattern: '^[A-Z]{3}$' },
        from: { type: 'string', enum: ['you', 'them'] },
      },
    });
    expect(schema.required).toEqual(['pairing_id', 'give', 'get']);
  });
});

// ---------------------------------------------------------------------------
describe('who pays, from each side', () => {
  const row = { cash_amount: '20.50', cash_ccy: 'AUD', cash_from: ANA, proposer_account: ANA };

  it('reads the stored row for one reader', () => {
    expect(trades.cashFor(row, ANA)).toEqual({ amount: 20.5, ccy: 'AUD', readerPays: true });
    expect(trades.cashFor(row, BEPPE)).toEqual({ amount: 20.5, ccy: 'AUD', readerPays: false });
    expect(trades.cashFor({ cash_amount: null, cash_ccy: null, cash_from: null }, ANA)).toBeUndefined();
    expect(trades.cashFor({}, ANA)).toBeUndefined();
  });

  it('shows the assistant the sum, who pays, and a sentence to say', () => {
    expect(trades.cashView(row, ANA)).toEqual({
      amount: 20.5,
      ccy: 'AUD',
      from: 'you',
      note: { text: `On top of the things, you pay them $20.50 AUD. ${trades.LAST_TRADE_CASH_SENTENCE}`, provenance: 'switchboard-system' },
    });
    expect(trades.cashView(row, BEPPE)).toMatchObject({ from: 'them' });
    expect(trades.cashView(row, BEPPE)!.note.text).toBe(`On top of the things, they pay you $20.50 AUD. ${trades.LAST_TRADE_CASH_SENTENCE}`);
    expect(trades.cashView({ cash_amount: null }, ANA)).toBeUndefined();
  });

  it('says it on the page in plain words, which way round', () => {
    expect(trades.cashPageLine(20, 'AUD', true)).toBe('You pay $20 AUD to them.');
    expect(trades.cashPageLine(20, 'AUD', false)).toBe('They pay you $20 AUD.');
    expect(trades.cashPageLine(7.5, 'NZD', false)).toBe('They pay you $7.50 NZD.');
  });

  it('says it in the link’s sentence on the side that pays', () => {
    const v = { amount: 20, ccy: 'AUD', from: 'you' as const };
    expect(trades.cashLinkPhrase(v, 'you')).toBe(' and $20 AUD from you');
    expect(trades.cashLinkPhrase(v, 'them')).toBe('');
    expect(trades.cashLinkPhrase(undefined, 'you')).toBe('');
    expect(trades.tradeCashKey(row)).toBe(`20.5:AUD:${ANA}`);
    expect(trades.tradeCashKey({ cash_amount: null })).toBeUndefined();
  });

  it('names the payer on the record by what they did', () => {
    expect(trades.cashForRecord(row)).toEqual({ amount: 20.5, ccy: 'AUD', paidBy: 'proposer' });
    expect(trades.cashForRecord({ ...row, cash_from: BEPPE })).toEqual({ amount: 20.5, ccy: 'AUD', paidBy: 'accepter' });
    expect(trades.cashForRecord({ ...row, cash_amount: null })).toBeUndefined();
  });

  it('the same sum the same way is the same draft', () => {
    const cash = { amount: 20.5, ccy: 'AUD', from: ANA };
    expect(trades.sameCash(row, cash)).toBe(true);
    expect(trades.sameCash(row, { ...cash, amount: 20 })).toBe(false);
    expect(trades.sameCash(row, { ...cash, ccy: 'NZD' })).toBe(false);
    expect(trades.sameCash(row, { ...cash, from: BEPPE })).toBe(false);
    expect(trades.sameCash(row, undefined)).toBe(false);
    expect(trades.sameCash({ cash_amount: null }, undefined)).toBe(true);
    expect(trades.sameCash({ cash_amount: null }, cash)).toBe(false);
  });
});

// ---------------------------------------------------------------------------
describe('the walk a figure is watched for, over one side’s sums', () => {
  it('signs each sum by which way it goes, so paying more and asking less are the same walk', () => {
    const rows = (pairs: [number, string][]) => pairs.map(([cash_amount, cash_from]) => ({ cash_amount, cash_from }));
    expect(trades.signedCash(rows([[10, ANA], [20, ANA], [30, ANA]]), ANA)).toEqual([10, 20, 30]);
    expect(trades.signedCash(rows([[30, BEPPE], [20, BEPPE], [10, BEPPE]]), ANA)).toEqual([-30, -20, -10]);
    expect(isLadderPattern(trades.signedCash(rows([[10, ANA], [20, ANA], [30, ANA]]), ANA))).toBe(true);
    expect(isLadderPattern(trades.signedCash(rows([[30, BEPPE], [20, BEPPE], [10, BEPPE]]), ANA))).toBe(true);
    expect(isLadderPattern(trades.signedCash(rows([[30, ANA], [20, ANA], [10, ANA]]), ANA))).toBe(false);
    expect(isLadderPattern(trades.signedCash(rows([[10, ANA], [10, ANA], [30, ANA]]), ANA))).toBe(false);
  });

  it('reads only this side’s sums on this pairing, oldest first, without taken-back ones', () => {
    const sql = trades.TRADE_CASH_LADDER_SQL.replace(/\s+/g, ' ');
    expect(sql).toContain('pairing_id = $1 AND proposer_account = $2 AND cash_amount IS NOT NULL');
    expect(sql).toContain("state <> 'withdrawn'");
    expect(sql).toContain('ORDER BY created_at ASC');
    const src = readFileSync(join(root, 'src', 'domain', 'trades.ts'), 'utf8');
    expect(src).toContain('amounts.length === 3 && isLadderPattern(amounts)');
  });
});

// ---------------------------------------------------------------------------
describe('the record', () => {
  const items = {
    fromProposer: [{ thing: 'lever set', details: 'Used.', quantity: 2 }],
    fromAccepter: [{ thing: 'chain tool', quantity: 1 }],
  };

  it('a trade with no money reads exactly as it did before money could go in one', () => {
    expect(receipt.tradeTermsLines(items)).toEqual([
      'From the person who proposed it: lever set, quantity 2. As they posted it: Used.',
      'From the person who accepted it: chain tool, quantity 1.',
      receipt.TRADE_RECEIPT_NO_MONEY,
    ]);
  });

  it('says the sum, who pays whom, and that the two pay each other, in the terms the proposer pressed', () => {
    const lines = receipt.tradeTermsLines({ ...items, cash: { amount: 20, ccy: 'AUD', paidBy: 'proposer' }, note: 'thanks' });
    expect(lines).toEqual([
      'From the person who proposed it: lever set, quantity 2. As they posted it: Used.',
      'From the person who accepted it: chain tool, quantity 1.',
      'Money: the person who proposed it pays the person who accepted it $20 AUD.',
      receipt.TRADE_RECEIPT_PAID_BETWEEN,
      'Note the person who proposed it sent with the trade: "thanks"',
    ]);
    expect(receipt.tradeCashLine({ amount: 12.5, ccy: 'NZD', paidBy: 'accepter' })).toBe(
      'Money: the person who accepted it pays the person who proposed it $12.50 NZD.',
    );
  });

  it('fingerprints the money: another sum, another way or none is another set of terms', () => {
    const base = receipt.tradeTermsFrom({ ...items, cash: { amount: 20, ccy: 'AUD', paidBy: 'proposer' } });
    expect(receipt.tradeTermsFrom({ ...items, cash: { amount: 21, ccy: 'AUD', paidBy: 'proposer' } }).sha256).not.toBe(base.sha256);
    expect(receipt.tradeTermsFrom({ ...items, cash: { amount: 20, ccy: 'AUD', paidBy: 'accepter' } }).sha256).not.toBe(base.sha256);
    expect(receipt.tradeTermsFrom({ ...items, cash: { amount: 20, ccy: 'NZD', paidBy: 'proposer' } }).sha256).not.toBe(base.sha256);
    expect(receipt.tradeTermsFrom(items).sha256).not.toBe(base.sha256);
    const full = receipt.tradeReceiptFrom({ at: new Date(Date.UTC(2026, 11, 5, 1, 2)), ...items, cash: { amount: 20, ccy: 'AUD', paidBy: 'proposer' } });
    expect(full.block).toContain(base.block);
    expect(full.block).toBe(receipt.canonicalReceipt(full.block));
    expect(lintHumanCopy(full.block)).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
describe('the words', () => {
  const NEW = {
    TRADE_CASH_ONLY_WORDS: trades.TRADE_CASH_ONLY_WORDS,
    TRADE_CASH_SHAPE_WORDS: trades.TRADE_CASH_SHAPE_WORDS,
    FIGURE_IN_TRADE_NOTE_WORDS: trades.FIGURE_IN_TRADE_NOTE_WORDS,
    LAST_TRADE_CASH_SENTENCE: trades.LAST_TRADE_CASH_SENTENCE,
    TRADE_CASH_PAGE_LINE: trades.TRADE_CASH_PAGE_LINE,
    TRADE_HOW_SENTENCE: trades.TRADE_HOW_SENTENCE,
    TRADE_WHAT_TO_DO_NONE: trades.TRADE_WHAT_TO_DO_NONE,
    TRADE_RECEIPT_PAID_BETWEEN: receipt.TRADE_RECEIPT_PAID_BETWEEN,
    cashSentence: trades.cashSentence(20, 'AUD', true),
    cashSentenceTheirs: trades.cashSentence(20, 'AUD', false),
    pageYou: trades.cashPageLine(20, 'AUD', true),
    pageThem: trades.cashPageLine(20, 'AUD', false),
  };

  it('keeps the house register, names no kind of thing, and fits where it is said', () => {
    for (const [k, v] of Object.entries(NEW)) {
      expect(lintHumanCopy(v), k).toEqual([]);
      expect(v, k).not.toMatch(/pok[eé]mon|\bcards?\b|\blisting\b|\bfair\b/i);
    }
    // Refusals ride human_action, which the protocol holds to 300 characters.
    for (const k of ['TRADE_CASH_ONLY_WORDS', 'FIGURE_IN_TRADE_NOTE_WORDS']) {
      expect((NEW as any)[k].length, k).toBeLessThanOrEqual(300);
    }
  });

  it('points money for things alone at the sale road', () => {
    expect(trades.TRADE_CASH_ONLY_WORDS).toContain('respond(propose_offer)');
    expect(trades.TRADE_CASH_ONLY_WORDS).toContain('intro_id');
  });

  it('the note is still refused a sum, and says where the money goes', () => {
    expect(trades.FIGURE_IN_TRADE_NOTE_WORDS).toMatch(/^This one has not gone\./);
    expect(trades.FIGURE_IN_TRADE_NOTE_WORDS).not.toMatch(/no money in a trade/i);
  });
});

// ---------------------------------------------------------------------------
describe('the tool, the families and the manual move together', () => {
  it('every wording of propose_trade says the sum is the human’s, one way, and inside the budget', () => {
    const base = TOOLS.find((t) => t.name === 'propose_trade')!.description;
    expect(base.length).toBeLessThanOrEqual(1400);
    expect(base).not.toMatch(/no money goes in a trade/i);
    for (const family of ['default', 'chatgpt', 'claude', 'muse'] as const) {
      const d = toolsFor({ sealedContact: true } as any, family).find((t) => t.name === 'propose_trade')!.description;
      expect(d, family).toContain('`cash`');
      expect(d, family).toContain('`from`');
      expect(d, family).toContain('respond(propose_offer)');
      expect(d, family).not.toMatch(/no money (goes|is part of)/i);
      // Muse's own line about its browser predates this and is held in clientFamilies.test.ts.
      if (family !== 'muse') expect(lintHumanCopy(d), family).toEqual([]);
    }
    for (const family of ['chatgpt', 'claude'] as const) {
      expect(DESCRIPTION_OVERRIDES[family].answer_trade.description, family).toContain('any money and who pays it');
    }
    expect(TOOLS.find((t) => t.name === 'answer_trade')!.description).toContain('any money and who pays it');
  });

  it('the trades section says how, and the changelog says what changed', () => {
    const s = manualSection('trades')!;
    expect(s.text.length).toBeLessThanOrEqual(MANUAL_SECTION_CAP);
    expect(s.text).not.toMatch(/There is no money in a trade here/);
    expect(s.text).toContain('Money goes in cash, one sum one way');
    expect(s.text).toContain('the switchboard holds none of it, and there is no settle step for it');
    expect(MANUAL.version).toBeGreaterThanOrEqual(98);
    const entry = MANUAL_CHANGELOG.find((c) => c.version === 98)!;
    expect(entry.note).toContain('propose_trade takes an optional cash');
    expect(lintEmailCopy(entry.note)).toEqual([]);
    expect(MANUAL_CHANGELOG.at(-1)!.version).toBe(MANUAL.version);
    const published = readFileSync(join(root, 'docs', 'manual.md'), 'utf8');
    expect(published).toContain(s.text);
    expect(published).toContain(`version ${MANUAL.version}`);
  });

  it('the migration lets money in, one way, between the two people only', () => {
    const sql = readFileSync(join(root, 'migrations', '080_trade_cash_top_up.sql'), 'utf8');
    expect(sql).toMatch(/^-- MONEY ONE WAY ON A TRADE/);
    expect(sql).toContain('DROP CONSTRAINT IF EXISTS trade_proposals_no_cash_yet');
    expect(sql).toContain('ADD CONSTRAINT trade_proposals_cash_sane CHECK');
    expect(sql).toContain('cash_amount > 0');
    expect(sql).toContain("cash_ccy ~ '^[A-Z]{3}$'");
    expect(sql).toContain('cash_from = proposer_account OR cash_from = recipient_account');
    expect(sql).not.toMatch(/DROP CONSTRAINT IF EXISTS trade_proposals_cash_together/);
  });
});
