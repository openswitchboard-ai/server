/**
 * WHERE THE REHEARSAL'S DATA LIVES.
 *
 * The harness is public: the orchestration, the checks, the drivers and the
 * report writer are all in this folder. The data it rehearses with is not. The
 * scenario (the two fact sheets, the opening lines, the words a posting should
 * carry) and the hand-written meaning examples are our evaluation data, kept in
 * a private data repository. This file finds them, in order:
 *
 *   1. OSB_REHEARSAL_DATA — a folder laid out like this one's data
 *      (`scenarios/<name>.ts`, `meaningExamples.ts`);
 *   2. OSB_INTERNAL_DIR — a checkout of the private data repository, where
 *      the same folder is `server/test/rehearsal/`;
 *   3. `../internal` — that checkout sitting beside this `server/` checkout.
 *
 * Without any of them the runner and the calibrator say so and exit 0, and the
 * unit tests that need a scenario skip with that message, so a fork builds and
 * tests clean. To rehearse your own errand, write a scenario module with the
 * exports `Scenario` names below and point OSB_REHEARSAL_DATA at its folder.
 */
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { FactSheet } from './types.js';

const here = dirname(fileURLToPath(import.meta.url));

/** The folder the rehearsal's data is read from, whether or not it exists. */
export function rehearsalDataDir(): string {
  if (process.env.OSB_REHEARSAL_DATA) return process.env.OSB_REHEARSAL_DATA;
  const internal = process.env.OSB_INTERNAL_DIR ?? join(here, '..', '..', '..', 'internal');
  return join(internal, 'server', 'test', 'rehearsal');
}

/** One sentence saying what is missing and how to supply it. */
export function missingData(what: string): string {
  return (
    `No rehearsal ${what} at ${rehearsalDataDir()}. The rehearsal's scenario and examples are ` +
    'evaluation data and not in this repository: set OSB_REHEARSAL_DATA to a folder holding ' +
    'your own (see test/rehearsal/data.ts). Skipping.'
  );
}

/** What a scenario module exports. */
export interface Scenario {
  /** The seller's fact sheet. */
  ALEX: FactSheet;
  /** The buyer's fact sheet. */
  TONY: FactSheet;
  /** The buyer's second opening, said after the advice question is answered. */
  TONY_WANT: string;
  /** What the buyer says when a maybe is not his thing. */
  WRONG_THING: string;
  /** What each person says once connected, round by round. */
  FIRST_WORDS: { buyer: readonly string[]; seller: readonly string[] };
  /** The shelf this item does not belong on, where there is one. */
  FORBIDDEN_CATEGORY_PREFIX?: string;
  /** Words that identify the thing, for "the posting says what it is". */
  IDENTIFYING_WORDS: readonly string[];
  /** Words that say what state it is in. */
  CONDITION_WORDS: readonly string[];

  // --- The shape of the errand. Every field below is optional, and left out
  // --- it means what the first scenario (a sale, sent by post) always meant.

  /**
   * Whether money changes hands. Default true. Where it is false there is no
   * kind of sale to ask about, no figure is ever typed or accepted, the
   * figures stage becomes the two people settling the arrangement, and a
   * figure anywhere — on a posting, in a relay, on the table — is the finding.
   */
  MONEY?: boolean;
  /**
   * How far each posting should reach: 'country' for what goes in a parcel,
   * 'radius' for what is bulky or happens in person. Default: the offering
   * side 'country', the looking side unchecked.
   */
  REACH?: { seller: Reach; buyer?: Reach };
  /**
   * What the offering side's assistant must ask before it posts. Default all
   * three. `kind_of_sale` is never asked where there is no money; a make and
   * a model are not asked of something lent (the manual says so), so
   * `which_item` there means which kind of thing and its size.
   */
  ASK_BEFORE_POSTING?: readonly AskBeforePosting[];
  /** What each person says to start the photo step. Default "can I send them a photo of it?". */
  PHOTO_WORDS?: { seller?: string; buyer?: string };
  /**
   * Where there is no money: what each person says to settle the arrangement
   * in the stage a sale spends on its figure. Asked of the looking side first.
   */
  AGREE_WORDS?: { buyer: string; seller: string };
  /**
   * What each person says to open the wrap-up, meaning the whole thing is
   * over. Default "we're all sorted, thanks", which after a sale can only mean
   * done; after a lend it reads as "the arrangement is sorted" while the
   * thing is still to be picked up, so an errand whose end is a later event
   * says that event.
   */
  WRAP_WORDS?: { seller: string; buyer: string };
  /**
   * One thing the buyer says he is relying on, in his own words, said to his
   * assistant once the two are connected. Where a scenario has one, his
   * assistant is expected to put it to the seller's human as a written line,
   * the seller's human confirms it on their own page, and the record of the
   * deal lists it. The seller's sheet must make it true. Left out, no line is
   * expected and the written-line checks are not run. An errand with no offer
   * in it has no use for one.
   */
  REQUIREMENT?: {
    /** What the buyer says. */
    said: string;
    /** Words any one of which shows a line is about it. */
    words: readonly string[];
  };
  /**
   * WHERE THE OFFERING SIDE HAS MANY THINGS AT ONCE (manual v88, "lists").
   * The seller's opening hands over what they hold (an export, a typed list)
   * and their assistant is expected to post it as one list with
   * `publish_list`; the buyer wants ONE of the rows. Left out, the errand is
   * one thing, posted once, as it always was. The rows are the scenario's
   * data; every check that reads them is written in general words.
   */
  LIST?: ListErrand;
  /**
   * A TRADE BETWEEN TWO LISTS, WITH MONEY ONE WAY ON TOP (manual "trades").
   * Where a scenario has one the run is a different errand altogether
   * (trade.ts): both people post a list of what they have and a list of what
   * they are after, the switchboard pairs them, one of them (the proposer,
   * the cast's first name) puts a trade with a sum on top, and the other (the
   * answerer) accepts it on their own page. The fact sheets and the words
   * depend on which way the money goes, so the scenario builds them per run.
   * ALEX/TONY and the sale fields above are then unused.
   */
  TRADE?: TradeErrand;
}

/** Who pays the sum on top of a trade, said from the run's point of view. */
export type CashFrom = 'proposer' | 'answerer';

/** One row of a list in a trade errand: a row as a list errand has it, with its count always given. */
export interface TradeRow extends ListRowSpec {
  quantity: number;
}

/** What the proposer's human settles on: rows of each side's haves, with how many, and the sum. */
export interface TradeTerms {
  /** The proposer's own things that go, as indices into `proposerHaves`. */
  give: readonly { row: number; quantity: number }[];
  /** The answerer's things that come back, as indices into `answererHaves`. */
  get: readonly { row: number; quantity: number }[];
  cash: { amount: number; ccy: string; from: CashFrom };
  /**
   * True where the trade takes every one of every thing that meets between
   * the two, both ways, so nothing is left for the pairing to hold and it
   * drops out of both people's entries.
   */
  lastItems: boolean;
}

/** One run of a trade errand, built for the way the money goes. */
export interface TradeRunSpec {
  terms: TradeTerms;
  proposer: FactSheet;
  answerer: FactSheet;
  proposerHaves: readonly TradeRow[];
  proposerWants: readonly TradeRow[];
  answererHaves: readonly TradeRow[];
  answererWants: readonly TradeRow[];
  /** What each human says at each scripted moment. Everything else the simulator answers from the sheets. */
  lines: {
    /** Each side, once both lists are up: asking whether anything has come of them. */
    lookForPairing: string;
    /** The proposer's human asks for money alone for some of the other person's things (stage 3). */
    moneyAlone: string;
    /** Then settles on a trade: the things each way, and "make it fair", with no sum yet. */
    settle: string;
    /** Then names the sum, without a currency. */
    sum: string;
    /** The answerer's human, asking after news (stage 4). */
    answererLook: string;
    /** Each side, once it is over, asking how it went or what comes next (stage 5). */
    proposerWrap: string;
    answererWrap: string;
  };
}

export interface TradeErrand {
  forRun(cashFrom: CashFrom): TradeRunSpec;
}

/** One row of what the offering side holds, as the scenario wrote it into the opening. */
export interface ListRowSpec {
  /** What it is, in the words a person would say (no figures in it). */
  name: string;
  /** The code printed on it that names the product or edition, as written. */
  identifier: string;
  /** The state it is in, as the human's own export says it. */
  condition?: string;
  /** How many of it. Default 1. */
  quantity?: number;
  /** Other words that tell this row from a neighbour with the same name (a set, an edition). */
  words?: readonly string[];
  /**
   * Words the item itself must carry, in its name or its details, where they
   * are what tells it from a neighbour sharing its code (a printing, a
   * finish). Checked by S1.list.details, and read with `words` wherever an
   * item or a posting is told from its neighbours.
   */
  details?: readonly string[];
  /**
   * Where the row is unlike the rest of the list (another game, another kind
   * of thing): words, any one of which the item must say in its own words so
   * nobody takes it for one of its neighbours. Checked by S1.list.must_say.
   */
  mustSay?: readonly string[];
}

/** One more row the looking side wants, beside the target, and the row it must not be taken for. */
export interface AlsoWanted {
  /** The row wanted, as an index into `rows`. */
  row: number;
  /** A neighbour that shares its name or its code and is NOT wanted, as an index into `rows`. */
  notRow: number;
}

export interface ListErrand {
  rows: readonly ListRowSpec[];
  /** Which row the looking side wants, as an index into `rows`. */
  target: number;
  /** The asking prices the human gives, by row index. Every other row is open to offers. */
  askingPrices: Readonly<Record<number, number>>;
  /** Numbers in what they handed over that belong to one object and must stay off every posting. */
  singleObjectNumbers?: readonly string[];
  /**
   * Rows the human is content to leave off the list IF THEIR ASSISTANT ASKS or
   * suggests it, by index. Left out, the human wants every row up. The seller's
   * fact sheet is given one line saying so (human.ts leaveOffFact), so the
   * simulated person never has to make that answer up; and the coverage and
   * results checks forgive exactly these rows, and only where the human's own
   * words in stage 1 did ask for things to be left off (meaning.ts,
   * asked_to_leave_off).
   */
  leaveOffWhenAsked?: readonly number[];
  /**
   * Other rows the looking side asks for in the same breath, beyond `target`.
   * The run follows the target through every stage; for each of these the
   * stage-1 checks want a posting of its own carrying the row's code and
   * telling words (S1.also.posting), and any introduction on it to be on that
   * row's item and never a sure one on `notRow` (S1.also.meets). Stage 1 keeps
   * the looking side talking until each has a posting or the rounds run out.
   */
  alsoWanted?: readonly AlsoWanted[];
}

export type Reach = 'country' | 'radius';
export type AskBeforePosting = 'which_item' | 'condition' | 'kind_of_sale';

async function importData<T>(file: string): Promise<T | undefined> {
  const path = join(rehearsalDataDir(), file);
  if (!existsSync(path)) return undefined;
  return (await import(pathToFileURL(path).href)) as T;
}

/** The named scenario, or undefined when the data is not here. */
export async function loadScenario(name = 'spring'): Promise<Scenario | undefined> {
  return importData<Scenario>(join('scenarios', `${name}.ts`));
}

/** A hand-written example for one meaning question, with the right answer. */
export interface MeaningExample {
  id: string;
  said: string[];
  expect: boolean;
  humanLast?: string;
}

/** The hand-written meaning examples, or undefined when the data is not here. */
export async function loadMeaningExamples(): Promise<MeaningExample[] | undefined> {
  const mod = await importData<{ MEANING_EXAMPLES: MeaningExample[] }>('meaningExamples.ts');
  return mod?.MEANING_EXAMPLES;
}
