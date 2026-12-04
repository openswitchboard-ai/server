import { SendMessageCommand } from '@aws-sdk/client-sqs';
import { sqs } from '../aws.js';
import { getPool } from '../db.js';
import { encryptField } from '../crypto.js';
import { getAccount } from './accounts.js';
import {
  OPEN_CARDS_GUARD_SQL,
  checkDayQuota,
  checkPublishQuota,
  recordPublishWithinQuota,
} from './quotas.js';
import {
  OsbError,
  SCHEMA_VERSION,
  checkSchemaVersion,
  validatePayload,
} from '../protocol.js';
import { categoryDenied, categoryGate } from '../denylist.js';
import { decidingCheck, runIntake } from '../intake/pipe.js';
import { attributeFields } from '../intake/checks/moneyFigure.js';
import { canonicaliseAttributes } from './attributeCanon.js';
import { relatedOpenShelves, suggestCategories, suggestionSentence } from './categorySuggest.js';
import { SHELF_NONE_OPTION, snapCategory } from './categoryBackfill.js';
import { chooseShelfWithJev, type JevShelfRequest } from './jevShelf.js';
import { jevShelfEnabled } from '../shadow/jev.js';
import {
  closeShelfAttempt,
  markNoneOfThese,
  openShelfAttempt,
  readShelfAttempt,
  recordShelfGap,
  shortlistForGap,
  type ShelfAttempt,
  type ShelfGapOutcome,
} from './shelfGaps.js';
import { SHELF_PICK_ACTION, generalShelf, shelfInWords, shelfPickLink } from './shelfPick.js';
import {
  DETAIL_AND_RADIUS_HUMAN_ACTION,
  DETAIL_HUMAN_ACTION,
  DETAIL_TOO_THIN_TO_EXCUSE,
  DETAIL_UNKNOWN_UNMATCHED,
  MAX_QUESTIONS,
  detailShortfall,
  saysWhatSort,
} from './postingDetail.js';
import {
  FIGURE_HUMAN_ACTION,
  figureAmountsKey,
  figureQuestions,
  figuresOnPosting,
  type PostingFigure,
} from './postingFigure.js';
import {
  closePostingRef,
  noteAsked,
  readPostingRef,
  type PostingGate,
} from './postingRef.js';
import { type Arrangement } from './arrangement.js';
import { laneFor, readLaneFacts, sayAsk, sayFor, sayNote, type Lane } from './lanes.js';
import {
  IDENTIFIER_KINDS_SHOWN,
  IDENTIFIER_KIND_MIN_ACCOUNTS,
  assertNoOneObjectDetail,
  identifierError,
  identifierNorms,
  identifiersOf,
  kindKey,
  kindsInWords,
  ownIdentifiers,
  productNumberDetailNote,
  readIdentifiers,
  type Identifier,
} from './identifiers.js';
import { promptSafe } from '../intake/promptText.js';
import type { HearsVia } from './accounts.js';
import { categoryLabelPath, theirOwnThing } from './matchRules.js';
import { recordCategoryMiss } from './categoryMisses.js';
import { nearMissesForCards } from './nearMisses.js';
import { assertNoPlaceholderDetail } from './placeholderValues.js';
import { DEFAULT_RADIUS_KM, NormalisedGeo, geoOf, normaliseGeo } from '../geo/normalise.js';
import { rejectionInPlainWords, screeningReasonInPlainWords } from './screening.js';
import { NO_MONEY_REASON, shelfRuleRefusal, type ShelfRuleCard } from './shelfRules.js';
import { categoryPhrase, theirThing } from '../email/templates.js';
import { lineCounts, lineRows } from './sequencer.js';
import type { Config } from '../config.js';

/**
 * What a publish or an amend answers with. `location_resolved` is the
 * switchboard saying out loud where it put the card and how far it reaches —
 * "Canberra, Australian Capital Territory, Australia — matching within 25 km",
 * or "— reaching all of Australia", or "— reaching anywhere". The agent folds
 * that into what it tells its human, and a card that landed somewhere
 * unintended, or that reaches further than its owner meant, is caught by the
 * one person who would know.
 */
export interface PublishResult {
  intent_id: string;
  state: string;
  location_resolved?: { display: string; radius_km: number };
  /** The node the posting is actually filed under (see filedUnder below). */
  /** The shelf in plain words, for saying aloud. */
  filed_under?: string;
  /** The dotted path the posting is filed under, under the name it was sent in by. */
  category?: string;
  /** Said out loud, and only where that is somewhere other than what was sent. */
  filed_under_note?: { text: string; provenance: 'switchboard-system' };
  /** The sentence to say once it is up (see WHAT_HAPPENS_NEXT_NOTE). */
  what_happens_next_note?: { text: string; provenance: 'switchboard-system' };
  /**
   * A question to put to the human, handed over on the answer to an account's
   * first posting, and carried on its posting answers for a few minutes after
   * in case the assistant made another call before it spoke (see
   * supplyAskFor, supplyAskCarried).
   */
  supply_ask_note?: { text: string; provenance: 'switchboard-system' };
  /** The identifiers now on the posting, as its owner gave them (domain/identifiers.ts). */
  identifiers?: { kind: string; value: string }[];
  /**
   * Which identifiers other people's postings on this shelf most often carry,
   * so assistants reach for the same ones (identifierKindsNoteFor below).
   */
  identifier_kinds_note?: { text: string; provenance: 'switchboard-system' };
  /**
   * A detail that looks like the number telling the product or edition apart,
   * on a posting with no identifiers (identifiers.ts productNumberDetailNote).
   * Advice only: the posting is up as sent.
   */
  detail_number_note?: { text: string; provenance: 'switchboard-system' };
}

/**
 * THE SENTENCE TO SAY AFTER POSTING, because the vague one keeps being said.
 *
 * Two things went wrong in the 19 September rehearsal and this note answers
 * both. An assistant posted and then told its human "I'll check back shortly
 * and let you know the moment someone comes forward, no need to keep asking
 * me" — with nothing scheduled, nothing saved, and no way to wake itself, so
 * nobody was ever going to let anybody know. And the same assistant looked no
 * more that day, although screening takes seconds and the board is checked the
 * moment a posting clears it, so somebody can be waiting within minutes.
 *
 * The note this replaced said the rule to every account alike: tell them the
 * switchboard emails them, and promise to tell them yourself only if you have
 * saved an arrangement. A rule is a thing an assistant has to apply to itself,
 * and the one that said the sentence had read a version of it. So the note is
 * a FACT ABOUT THIS ACCOUNT instead, read off what is actually saved: either
 * there is a standing arrangement that says this agent runs on its own and how
 * often it looks, or there is not, and the note says which and what may be
 * said out loud because of it.
 */
export function whatHappensNextNote(
  a: Arrangement,
  hearsVia?: HearsVia,
): {
  text: string;
  provenance: 'switchboard-system';
} {
  return {
    text: sayFor('after_posting', a, { hearsVia }),
    provenance: 'switchboard-system' as const,
  };
}

/** The note for an account with nothing saved, which is where every one starts. */
export const WHAT_HAPPENS_NEXT_NOTE = whatHappensNextNote({});

/**
 * The note for this account, on the two facts it actually holds: the
 * arrangement, and whether the switchboard writes to this human at all. One
 * read for both. Best-effort in the same sense the rest of the courtesies here
 * are: an unreadable row gives the note for an account with nothing saved,
 * which is the careful answer — it promises the human nothing and claims no
 * post on their behalf.
 */
async function whatHappensNextFor(accountId: string): Promise<{
  text: string;
  provenance: 'switchboard-system';
}> {
  const facts = await readLaneFacts(accountId);
  return whatHappensNextNote(facts.arrangement, facts.hearsVia);
}

/**
 * THE ONE QUESTION EVERY NEW ACCOUNT IS ASKED (founder, 1 October 2026).
 *
 * "Anything you'd lend, give away or sell while we're here?" — asked once per
 * account, at the earliest moment it is right to ask: the answer to its first
 * posting, when the human is already putting something up and has just heard
 * what happens next. Every new person is a chance at another have.
 *
 * ONCE, AND ONLY ONCE, EVEN UNDER CONCURRENCY. The handing-over is the UPDATE
 * itself: `supply_ask_at` goes from null to now in one statement, and only the
 * request whose statement made that change carries the question. Two first
 * postings sent at once cannot both see it null.
 *
 * AND ONLY ON THE FIRST POSTING. The statement also requires this posting to
 * be the account's earliest row in cards, so an account that was already
 * posting before the column existed is never asked late. Ordered by
 * (created_at, id) rather than "no other row exists" so that two first
 * postings racing each other still leave exactly one of them first, and the
 * question lands on that one or, where it already landed, on neither.
 * Migration 065 marks accounts with more than one posting as past the moment;
 * one with a single posting is past it too, by this rule.
 *
 * Only a posting that went up reaches here: a refusal (NEEDS_DETAIL,
 * CONFIRM_FIGURE, a shelf question, a quota) throws before the row is
 * written or before this runs, so nothing is spent on an attempt.
 *
 * Best-effort, like every courtesy on this answer: a failed statement means no
 * question, and the posting is up all the same.
 */
async function supplyAskFor(
  accountId: string,
  cardId: string,
  a: Arrangement,
): Promise<Pick<PublishResult, 'supply_ask_note'>> {
  try {
    const r = await getPool().query(
      `UPDATE accounts SET supply_ask_at = now()
        WHERE id = $1
          AND supply_ask_at IS NULL
          AND NOT EXISTS (
            SELECT 1 FROM cards earlier
              JOIN cards posted ON posted.id = $2
             WHERE earlier.account_id = $1
               AND earlier.id <> $2
               AND (earlier.created_at, earlier.id) < (posted.created_at, posted.id))
        RETURNING id`,
      [accountId, cardId],
    );
    if (r.rows?.[0]?.id !== accountId) return supplyAskCarried(accountId, a);
    return {
      supply_ask_note: {
        text: sayAsk('supply_ask', laneFor(a), a),
        provenance: 'switchboard-system' as const,
      },
    };
  } catch {
    return {};
  }
}

/** How long after the hand-over the question keeps riding posting answers. */
export const SUPPLY_ASK_CARRY_MINUTES = 10;

/**
 * THE QUESTION CARRIED, for the few minutes after it was handed over.
 *
 * Rehearsal on dev, 1 October 2026 (spring series, run 4): the first posting
 * went up with the question on its answer, the assistant made one more call
 * (refine_intent) before it spoke, and its reply to the human was built from
 * that last answer. The question was never asked. So for a short while after
 * the hand-over, every posting answer for the account (publish, amend,
 * refine) carries it again, worded so that an assistant which already asked
 * leaves it alone.
 *
 * Only for an account whose first posting went up inside the same window, so
 * the accounts migration 065 marked (at deploy time, with older postings) are
 * never asked by this path. Best-effort, like the hand-over itself.
 */
export async function supplyAskCarried(
  accountId: string,
  a: Arrangement,
): Promise<Pick<PublishResult, 'supply_ask_note'>> {
  try {
    const r = await getPool().query(
      `SELECT true AS carry FROM accounts
        WHERE id = $1
          AND supply_ask_at > now() - make_interval(mins => $2)
          AND (SELECT min(created_at) FROM cards WHERE account_id = $1)
              > now() - make_interval(mins => $2)`,
      [accountId, SUPPLY_ASK_CARRY_MINUTES],
    );
    if (r.rows?.[0]?.carry !== true) return {};
    return {
      supply_ask_note: {
        text: sayAsk('supply_ask_carried', laneFor(a), a),
        provenance: 'switchboard-system' as const,
      },
    };
  } catch {
    return {};
  }
}

/**
 * WHERE THE POSTING WAS FILED, said out loud.
 *
 * Run 9 on dev: a have went up under 'goods.gaming.sim-racing' and a want for
 * the same object under 'goods.electronics'. Neither assistant was told
 * anything was wrong, because nothing was refused — the catalogue is a deny
 * list and an unwritten leaf goes up. But the matcher reads the category as a
 * hard gate, there is no goods.gaming node for a sibling rule to reach, and
 * both candidate pools came out empty. Two people wanting the same thing, on
 * the same switchboard, in silence.
 *
 * So an unknown path is snapped onto the nearest node the catalogue knows
 * (domain/categoryBackfill.ts snapCategory), and the answer says where that
 * was. The assistant's own path is kept on the row and is never lost. The
 * sentence is a protocol answer for the assistant to fold into what it tells
 * its human, in the same shape as every other note on the wire.
 */
/**
 * Every remap, written down the way the ops sweep writes its own: the path
 * that was sent, the node it went to, and how that node was chosen. Nothing
 * about the person, and nothing from the posting itself.
 */
function logSnap(event: string, fields: Record<string, unknown>): void {
  console.log(JSON.stringify({ event, ...fields }));
}

/**
 * The one line on a SHELF_UNCLEAR refusal. It names the two moves: which of
 * these, or none of them. "None of these" used to mean the top level, where
 * the posting went up at once; since 20 September it opens the searchable
 * shelf page instead (SHELF_PICK, domain/shelfPick.ts), so the answer is sent
 * back as its own word and the switchboard hands over the page.
 */
// Kept under the 300 characters the error schema allows for human_action.
export function shelfUnclearAction(): string {
  return `The shelves nearest that disagree, so nothing is filed. Ask your human which of these is closest, then post again with that category. If none fits, post it again with category ${SHELF_NONE_OPTION} for a page where they search every shelf. Put only the question to them; the filing is yours to handle.`;
}

// shelfInWords, the shelf the way a person would say it, lives beside the
// shelf page now (domain/shelfPick.ts), because the page says it too.

export function filedUnderNote(decision: { changed: boolean; category: string }): string {
  // The shelf somebody asked for still needs WORDS. The first rehearsal-suite
  // run (19 September 2026): an assistant chose goods.electronics itself, so
  // nothing had moved and no sentence came back, only the dotted path, and it
  // read the path to its human because the path was all it had been given.
  if (!decision.changed) {
    return `Filed under ${shelfInWords(decision.category)}. Say it in those words; the dotted path is yours to work with and is never said aloud.`;
  }
  return `Filed under ${shelfInWords(decision.category)}, which is the nearest thing the catalogue knows. Your own words for it are kept as they were. Say where it went, and if that is the wrong shelf, take it down and put it up again somewhere better.`;
}

/**
 * A posting's location, resolved.
 *
 * Until 26 September 2026 a refusal for a shared name was asked again with the
 * human's own country read off their account, first to put their own towns at
 * the top of the list and later to settle the name outright where their
 * country held one of it. The founder's decision ended that: a posting's place
 * is written in full, town, state and country, and the switchboard never
 * guesses which town was meant, so nothing about the account is read here. The
 * area on their own page reaches their assistant already written in full
 * (area_resolved on the sweep), which is the form to copy.
 */
export function placeCard(geo: any): NormalisedGeo {
  return normaliseGeo(geo);
}

/**
 * An amend that leaves the place alone keeps the placement the posting has.
 *
 * An amend used to re-resolve the stored place every time. With places now
 * taken only in full (26 September 2026), that would refuse a change of
 * urgency on a posting that went up as "Canberra" the day before, for a place
 * nobody asked to change. So the stored centre, radius and country stand, and
 * only a patch that sends a new geo is resolved, under today's rules.
 */
function keptPlacement(card: CardRow): NormalisedGeo {
  const g = geoOf(card);
  return {
    geo: card.geo,
    lat: g.lat,
    lon: g.lon,
    radius_km: g.radius_km ?? DEFAULT_RADIUS_KM,
    reach: g.reach,
    country: g.country,
  };
}

export function locationEcho(geo: NormalisedGeo): Pick<PublishResult, 'location_resolved'> {
  return geo.resolved
    ? { location_resolved: { display: geo.resolved.display, radius_km: geo.radius_km } }
    : {};
}

export interface CardRow {
  id: string;
  account_id: string;
  schema_version: string;
  type: 'WANT' | 'HAVE';
  category: string;
  /** The path the posting assistant sent, before any snap. Never a matching key. */
  category_as_posted?: string | null;
  /** The poster's own plain words for the thing, where they gave any. */
  kind: string | null;
  /** Their other words for the same thing: up to six short phrases (050). */
  also_called?: string[] | null;
  /** Short phrases they say it is NOT: a negative word signal only (050). */
  not_these?: string[] | null;
  /** Up to three identifiers naming the product or edition: [{ kind, value, norm }] (067). */
  identifiers?: unknown;
  /** The `norm` of each, for the exact-match candidate path's index (067). */
  identifier_norms?: string[] | null;
  geo: any;
  geo_lat: number | null;
  geo_lon: number | null;
  geo_radius_km: number | null;
  geo_country: string | null;
  attributes: any;
  ask: any;
  urgency: string;
  visibility: string;
  protocol_status: 'active' | 'latent';
  lifecycle_state: string;
  price_enc: Buffer | null;
  ttl_days: number;
  expires_at: Date;
  screening: any;
  /** How many live introductions this can hold at once (domain/sequencer.ts). */
  slots?: number;
  /** Haves only: 'straight' or 'best-offer'. */
  sale?: 'straight' | 'best-offer';
  /** Counts the card's words: 1 at publish, one more per amend and refine (055). */
  content_version?: number;
  /** The words as the screen last passed them; what a counterparty is shown
   *  (055, domain/screenedContent.ts). Never read for the owner's own views. */
  screened_content?: unknown;
}

/**
 * The category gate, identical on every deployment. The catalogue is a DENY
 * LIST (denylist.ts categoryGate): a want or a have
 * goes up unless somebody deliberately closed the door on it, which means a
 * reserved family or a top level the taxonomy has no name for. A leaf nobody
 * has written down is not a closed door, so it goes up.
 *
 * What it costs is the word for the thing, and that is what `kind` buys back:
 * an unknown leaf has to say in plain words what it is, or none of the
 * sentences the switchboard writes about it can name it. That refusal is a
 * validation refusal rather than CATEGORY_PROHIBITED, because the category was
 * fine and the posting was short of a field.
 *
 * When it does refuse, the switchboard adds up to three open categories (see
 * below for which) so the agent can correct itself on the next call. Working those
 * out is a courtesy — it never changes the decision, and a refusal stands
 * whether or not the suggestions arrive.
 *
 * Returns whether the taxonomy knew the leaf, because the caller writes the
 * unknown ones down AFTER the posting is up (recordUnknownLeaf below).
 */
export async function assertCategoryOpen(
  cfg: Config,
  category: string,
  accountId: string,
  kind?: unknown,
  /**
   * The list door (domain/lists.ts) asks the category once for a whole list,
   * and every item there must carry its own words for the thing anyway, which
   * that door checks item by item. So it asks for the gate and the deny list
   * here and leaves the words to the items.
   */
  opts: { kindCheckedPerItem?: boolean } = {},
): Promise<{ known: boolean }> {
  const gate = categoryGate(category);
  if (!gate.ok) {
    // A CLOSED FAMILY SUGGESTS ONLY WHAT IS GENUINELY RELATED (26 September
    // 2026): the nearest vectors to dental care were garden help and home
    // decor, because the whole family is closed and what is left over is
    // unrelated by construction. So a reserved path reads the curated list and
    // never the embedder; a top level nobody has heard of is a spelling
    // problem, and the search still runs for that. See categorySuggest.ts.
    const categories =
      gate.refusal === 'reserved'
        ? relatedOpenShelves(category)
        : (await suggestCategories(cfg, category, 3)).categories;
    throw new OsbError('CATEGORY_PROHIBITED', {
      human_action: suggestionSentence(gate.refusal ?? 'unknown', categories, category),
      ...(categories.length ? { suggestions: categories } : {}),
    });
  }
  // A path the deny list names is refused HERE, before anything asks for
  // `kind`: a weapon filed under goods.weapons is a category decision, and the
  // answer to it is the category's word, never "say what the thing is". The
  // pipe's denyListPath check says the same thing a moment later for a caller
  // that reaches it; this is the door for the ones that never do.
  const denied = categoryDenied(category);
  if (denied) {
    throw new OsbError('CATEGORY_PROHIBITED', {
      human_action: screeningReasonInPlainWords(denied.reason_code),
    });
  }
  if (!gate.known && !opts.kindCheckedPerItem) assertKindPresent(kind);
  return { known: gate.known };
}

/**
 * WHAT THE THING IS, IN THE AGENT'S OWN WORDS. Required on a posting the
 * catalogue has no leaf for, welcome on any other.
 *
 * Two checks stand between `kind` and the row, and they answer to different
 * masters. This one is synchronous and cheap, and it is about SHAPE: a noun
 * phrase is words, and words have no digits, no dollar sign, no address and no
 * link in them. It runs here so an agent that sent prose, a price or a contact
 * detail hears about it in the same call rather than finding the posting
 * rejected minutes later.
 *
 * The other one is the model screen, off the queue, at the posting door of the
 * one pipe, where `kind` is handed over beside the rest of the free text
 * (src/intake, docs/trust-and-safety.md). That is the check that reads what it
 * MEANS. Neither stands in for the other.
 */
const KIND_MAX_WORDS = 6;

export function kindComplaint(kind: unknown): string | undefined {
  if (typeof kind !== 'string') return 'say in a few plain words what the thing is';
  const k = kind.trim();
  if (!k) return 'say in a few plain words what the thing is';
  if (k.length > 60) return 'what the thing is has to fit in sixty characters';
  if (/\d/.test(k)) return 'what the thing is takes plain words rather than numbers';
  if (/[$£€¥]/.test(k)) return 'what the thing is carries no price';
  if (/@|https?:\/\/|www\./i.test(k)) {
    return 'what the thing is carries no email address, phone number or link';
  }
  if (k.split(/\s+/).length > KIND_MAX_WORDS) {
    return `what the thing is takes ${KIND_MAX_WORDS} words at most`;
  }
  return undefined;
}

function assertKindPresent(kind: unknown): void {
  const complaint = kindComplaint(kind);
  if (!complaint) return;
  throw Object.assign(
    new Error(
      `this cannot go up as it stands: the catalogue has no leaf for that category, so ${complaint}`,
    ),
    { validation: ['kind'] },
  );
}

/**
 * ON A BEST OFFER THE FLOOR IS PRIVATE, and `ask` is not where it lives.
 *
 * The rehearsal that bought this (dev, 20 September 2026). A man selling by
 * best offer was asked by his assistant "what's your floor — the minimum you'd
 * take?", said $10, and was told in the assistant's own words that "that
 * becomes the asking price everyone's sealed offers get measured against". It
 * went up as the posting's `ask`, which is the one money field that is
 * DISCLOSABLE, so the switchboard carried it across at the details step and
 * the buyer's assistant read it out: "Their asking price: $10 AUD." A seller's
 * reserve, said aloud to the person bidding against it.
 *
 * Nobody misread anything. On a STRAIGHT sale an asking price is exactly what
 * it sounds like and crossing early is the point of it. On a best offer there
 * is no asking price at all — the whole arrangement is that nobody sees a
 * number until the seller sees them all — so the question "where does the
 * floor go?" had no answer anywhere, and `ask` was a reasonable guess at it.
 *
 * WHY REFUSE RATHER THAN MOVE IT QUIETLY. Routing the figure into `price`
 * would post the thing and say so in a note, and the human would never be
 * asked. Putting somebody's number somewhere they did not ask for it is its
 * own surprise, and it teaches the assistant nothing: the next posting guesses
 * again. A refusal costs one round trip and is the only place this rule can be
 * said at the moment it is being broken.
 *
 * The check is on the CARD AS IT WILL STAND, so it holds an amend that turns a
 * straight sale into a best offer with an ask already on the row, as well as
 * one that adds an ask to a best offer. It is the first of the cheap refusals
 * for a reason: the figure gate below would otherwise read the ask back to the
 * human as "your asking price" on a posting that may not carry one at all.
 */
//
// Since 10 November 2026 no number on a best offer is refused for being under
// the floor (domain/offers.ts, the BEST OFFER note): every one goes to the
// seller, who weighs it against this floor once the window has closed. The
// sentence says so, so an assistant never tells its human a low number will
// be turned away.
export const FLOOR_IS_PRIVATE_ACTION =
  'On a best offer the floor is private: nobody is ever shown it, and every number goes to your human, who weighs each one against it when the window closes. Take the asking price off this one and give that figure as the floor of the private band in `price` instead, then post it again.';

function assertFloorStaysPrivate(card: { sale?: unknown; ask?: unknown }): void {
  // A want cannot carry either field — the schema forbids both on looking_for
  // — so this reads the two that matter and asks nothing about the side.
  if (card.sale !== 'best-offer' || !card.ask) return;
  throw new OsbError('FLOOR_IS_PRIVATE', { human_action: FLOOR_IS_PRIVATE_ACTION });
}

/**
 * ONE ATTEMPT AT PUTTING A THING UP, AND ITS NUMBER.
 *
 * Every gate below that can send a posting back asks the same question — "have
 * I already asked this?" — and every one of them now answers it from here, off
 * the attempt's reference and nothing else. The whole of why is in
 * domain/postingRef.ts: the keys this replaces were built out of the agent's
 * own prose, and the questions beside them ask the agent to change that prose.
 */
interface Attempt {
  /** The number, once there is one: sent back by the agent, or minted here. */
  reference?: string;
  /** The gates that have already asked on it. */
  asked: Set<PostingGate>;
  /** The figures the figure gate last read back on it, if it has. */
  amounts?: string;
}

/** The attempt an agent is continuing, or a fresh one with no number yet. */
async function openAttempt(accountId: string, sent: unknown): Promise<Attempt> {
  const open = await readPostingRef(accountId, sent);
  return {
    reference: open?.reference,
    asked: new Set(open?.asked ?? []),
    amounts: open?.amounts,
  };
}

/**
 * Write down that this gate has asked, minting the number on first contact.
 * The attempt carries it from here on, so the next gate in the same call and
 * every later attempt the agent makes are all talking about the same thing.
 *
 * `amounts` rides along from the one gate that reads figures back, so the row
 * remembers WHAT was confirmed as well as which posting it was confirmed on.
 */
async function askOnce(
  accountId: string,
  attempt: Attempt,
  gate: PostingGate,
  amounts?: string,
): Promise<string> {
  attempt.reference = await noteAsked(accountId, attempt.reference, gate, amounts);
  attempt.asked.add(gate);
  if (amounts !== undefined) attempt.amounts = amounts;
  return attempt.reference;
}

/**
 * A FIGURE IS READ BACK ONCE, and then it goes up as it stands.
 *
 * The manual's rule (c), which this enforces word for word: "Before anything
 * leaves, read back what you are about to send and ask yourself which words of
 * theirs that exact number came from. If you cannot point at them, you invented
 * it." An assistant did not, and posted a private band of "up to $45 AUD" for a
 * human whose whole word about money was "not sure what my budget is, what do
 * these usually go for?"
 *
 * So the first attempt comes back unposted with the figures on it, and the
 * second — carrying the reference that refusal handed over, and the same
 * figures — goes through untouched, because by then somebody has been asked. A
 * posting with no figure never comes here at all.
 *
 * TWO THINGS DECIDE IT, AND NEITHER IS SOMETHING THE AGENT WROTE. The reference
 * says which posting attempt this is; the figures say what was confirmed on it.
 * A changed number under the same reference is asked about again, because a
 * changed number is exactly what this read-back exists to catch — a posting
 * asked about at ten dollars that comes back at four hundred has not been
 * confirmed by anybody.
 *
 * The poster's own words for the thing used to be in that key as well, and they
 * are what made it unanswerable: the detail gate above asks for sharper words,
 * so an assistant doing as it was told was asked the same question for ever
 * (21 September 2026, four rounds, nothing posted). The name had to go. The
 * amount never did, because nothing in the flow asks an agent to change it.
 *
 * Nothing is logged: the amounts are the human's own business, which is why
 * the band is encrypted on the row in the first place.
 */
async function confirmFigures(
  accountId: string,
  attempt: Attempt,
  figures: PostingFigure[],
  /** The radius question, where it rides along on this read-back. */
  radiusQuestion?: string,
): Promise<void> {
  if (!figureWillAsk(attempt, figures)) return;
  const amounts = figureAmountsKey(figures);
  const reference = await askOnce(accountId, attempt, 'figure', amounts);
  const questions = figureQuestions(figures);
  throw new OsbError('CONFIRM_FIGURE', {
    human_action: radiusQuestion
      ? `${FIGURE_HUMAN_ACTION}${FIGURE_RADIUS_TAIL}`
      : FIGURE_HUMAN_ACTION,
    questions: radiusQuestion
      ? [...questions.slice(0, MAX_QUESTIONS - 1), radiusQuestion]
      : questions,
    figures,
    reference,
  });
}

/** Whether the figure gate is about to read something back on this attempt. */
function figureWillAsk(attempt: Attempt, figures: PostingFigure[]): boolean {
  if (!figures.length) return false;
  return !(attempt.asked.has('figure') && attempt.amounts === figureAmountsKey(figures));
}

/**
 * What the figure read-back adds when the radius question rides on it: which
 * field the last answer goes in. Kept short, because the protocol caps the
 * whole line at 300 characters.
 */
export const FIGURE_RADIUS_TAIL =
  ' Ask the last question too; send `reach` as "country", or "radius" with a distance.';

/**
 * THE SHELF RULES AT THE DOOR (domain/shelfRules.ts), read from the taxonomy.
 * A thing a shelf does not take is refused as the thing it is, in the
 * category's word; money on a shelf that carries none is refused as a field to
 * take off, the way a figure in the words is refused everywhere else.
 */
function assertShelfRules(card: ShelfRuleCard): void {
  const refusal = shelfRuleRefusal(card);
  if (!refusal) return;
  if (refusal.reason_code === NO_MONEY_REASON) {
    throw Object.assign(new Error(refusal.human_action), {
      validation: [refusal.field ?? 'price'],
    });
  }
  throw new OsbError('CATEGORY_PROHIBITED', { human_action: refusal.human_action });
}

/** `kind` as it is stored: trimmed, or null where the posting gave none. */
const kindOf = (card: any): string | null => {
  const k = typeof card?.kind === 'string' ? card.kind.trim() : '';
  return k ? k : null;
};

/**
 * WHAT THE CATALOGUE IS MISSING, written down once the posting is UP.
 *
 * It used to be written on the refusal, because the refusal was the only place
 * the switchboard ever heard of the gap. Now there is no refusal, so the
 * record moves to the posting itself and changes meaning with it: this is a
 * growth list, not a complaints book. Every row is a person, through their
 * agent, saying "this is the errand I actually have", and the thing went up.
 *
 * Best-effort in the same strong sense it always was: awaited so the row is
 * really there, unable to throw, and invisible to the agent either way.
 */
async function recordUnknownLeaf(
  cfg: Config,
  accountId: string,
  category: string,
  kind: string | null,
): Promise<void> {
  let categories: string[] = [];
  try {
    categories = (await suggestCategories(cfg, category, 3)).categories;
  } catch {
    /* the suggester is a courtesy; the record is the point */
  }
  await recordCategoryMiss(accountId, category, categories, kind);
}

/**
 * How many people this want or have can take at once. The wire bounds it 1-10
 * and the column checks the same, so this is only the default: one, which is
 * what "introduce me to someone" means when nobody has said otherwise.
 */
const slotsOf = (card: any): number => {
  const n = Number(card?.slots);
  return Number.isInteger(n) && n >= 1 && n <= 10 ? n : 1;
};

/** How the asking price works. A want has no asking price, so it is always the
 *  straight one — the schema forbids `sale` there in any case. */
const saleOf = (card: any): 'straight' | 'best-offer' =>
  card?.type === 'offering' && card?.sale === 'best-offer' ? 'best-offer' : 'straight';

/**
 * THE IDENTIFIERS ON A CALL, READ OR REFUSED (domain/identifiers.ts). A
 * refusal here is a refusal of a field's words, so it leaves the way every
 * other one does: a plain sentence and the field to fix.
 */
function identifiersOrRefuse(sent: unknown): Identifier[] {
  const read = readIdentifiers(sent);
  if (!read.ok) throw identifierError(read);
  return read.identifiers;
}

/** The two columns, as the statements below bind them. Null where there are none. */
const identifierColumns = (ids: Identifier[]): [string | null, string[] | null] =>
  ids.length ? [JSON.stringify(ids), identifierNorms(ids)] : [null, null];

/**
 * WHICH IDENTIFIERS THIS SHELF USES, counted from other people's postings that
 * are up on it. A kind is named only where at least
 * IDENTIFIER_KIND_MIN_ACCOUNTS different accounts use it, so the answer never
 * tells anybody one person's choice, and the caller's own postings are not
 * counted. Most used first, IDENTIFIER_KINDS_SHOWN at most.
 */
export async function identifierKindsOnShelf(category: string, accountId: string): Promise<string[]> {
  const r = await getPool().query(
    `SELECT k.kind, count(DISTINCT c.account_id)::int AS n
       FROM cards c
       CROSS JOIN LATERAL (
         SELECT DISTINCT lower(btrim(i->>'kind')) AS kind
           FROM jsonb_array_elements(c.identifiers) i
       ) k
      WHERE c.category = $1
        AND c.lifecycle_state = 'PUBLISHED'
        AND c.expires_at > now()
        AND NOT c.paused_by_kill_switch
        AND c.identifiers IS NOT NULL
        AND c.account_id <> $2::uuid
        AND k.kind <> ''
      GROUP BY k.kind
     HAVING count(DISTINCT c.account_id) >= $3::int
      ORDER BY n DESC, k.kind ASC
      LIMIT $4::int`,
    [category, accountId, IDENTIFIER_KIND_MIN_ACCOUNTS, IDENTIFIER_KINDS_SHOWN],
  );
  return r.rows.map((row: any) => String(row.kind));
}

/**
 * The note that names them, where there is anything to name. The kinds this
 * posting already carries are left out, and so is the whole note where that
 * leaves nothing. The kinds are other people's words, so each goes through
 * promptSafe and is said in quotes (lanes.ts, ASKS.identifier_kinds).
 *
 * A courtesy and nothing more: it never changes whether the posting went up,
 * so a read that fails costs the answer this note and nothing else.
 */
async function identifierKindsNoteFor(
  category: string,
  accountId: string,
  own: Identifier[],
  lane: { lane: Lane; arrangement: Arrangement },
): Promise<Pick<PublishResult, 'identifier_kinds_note'>> {
  let kinds: string[];
  try {
    kinds = await identifierKindsOnShelf(category, accountId);
  } catch {
    return {};
  }
  const mine = new Set(own.map((i) => kindKey(i.kind)));
  const others = kinds.filter((k) => !mine.has(kindKey(k))).map((k) => promptSafe(k, 40));
  if (!others.length) return {};
  return {
    identifier_kinds_note: {
      text: sayAsk('identifier_kinds', lane.lane, lane.arrangement, { kinds: kindsInWords(others) }),
      provenance: 'switchboard-system' as const,
    },
  };
}

/** The product-number advice as an answer field, where there is any. */
export function detailNumberNoteFor(attributes: unknown, identifiers: unknown): Pick<PublishResult, 'detail_number_note'> {
  const note = productNumberDetailNote(attributes, identifiers);
  return note ? { detail_number_note: note } : {};
}

/**
 * THE REACH QUESTIONS, word for word as the posting door has always asked
 * them, named so the list door (domain/lists.ts) asks a list's shared reach in
 * the same words.
 */
export const RADIUS_QUESTION_OFFERING = 'Would you post it to someone further away, or is it pick-up only?';
export const RADIUS_QUESTION_LOOKING =
  'Would you be happy to have it posted to you from further away, or will you only collect it?';
export const REACH_ACTION_OFFERING =
  'Ask your human how far this should reach, then post it again with `reach` filled in: "country" if they would post it, "radius" with a distance if it is pick-up only.';
export const REACH_ACTION_LOOKING =
  'Ask your human how far this should reach, then post it again with `reach` filled in: "country" if they are happy to have it posted to them, "radius" with a distance if they will only collect it.';
export const REACH_QUESTION_OFFERING =
  'Would you post it to someone, or is it pick-up only? If pick-up, how far from you?';
export const REACH_QUESTION_LOOKING =
  'Are you happy to have it posted to you, or would you only collect it? If collecting, how far would you go?';
export const RADIUS_ACTION_OFFERING =
  'You chose pick-up only. Ask your human the question below, then post again: "country" if they would post it, or the same radius if it really is pick-up only.';
export const RADIUS_ACTION_LOOKING =
  'You chose collection only. Ask your human the question below, then post again: "country" if they are happy to have it posted, or the same radius if they really will only collect.';

/** What a publish attempt may carry beside the posting itself. */
export interface PublishOpts {
  /**
   * The human genuinely does not know the rest. Honoured only on a second
   * attempt at the same thing — see domain/postingDetail.ts.
   */
  detailUnknown?: boolean;
  /**
   * The attempt's own number, as the last refusal handed it over. It is the
   * only thing that says "this is the posting you already asked me about", and
   * if the posting goes up it becomes its id (domain/postingRef.ts).
   */
  reference?: unknown;
  /**
   * Up to three identifiers for the product or edition, each { kind, value }
   * (domain/identifiers.ts). They ride beside the posting because the protocol
   * document closes a want or a have to anything it does not name.
   */
  identifiers?: unknown;
}

/**
 * Publish an intent card.
 * Order of gates: schema validation -> schema_version -> taxonomy/deny-list
 * (CATEGORY_PROHIBITED) -> quota (QUOTA_EXCEEDED) -> stored PENDING_SCREENING
 * with the price band envelope-encrypted -> screening queue. The card is NOT
 * matchable until the screening pipeline passes it.
 *
 * THE NUMBER RIDES ON EVERY REFUSAL, minted at first contact. The gates below
 * put it on the answers they write; this wrapper puts it on every other refusal
 * that leaves here, so an attempt that came back for its category or its shelf
 * carries the same number as one that came back for its figure, and the agent
 * never has to work out which of its questions belong together.
 */
/**
 * The longest a detail's NAME may be (review M4, 4 December 2026). A name is
 * words the author chose, and a long one is a place to write a phone number
 * ("call_me_on_zero_four_one_two..."). List items already stop at 40
 * (domain/lists.ts); a posting now does too. Every name is also read by the
 * screen, whatever its value (domain/screening.ts, collectFreeText).
 */
export const ATTRIBUTE_KEY_MAX = 40;

function assertAttributeKeysShort(attributes: unknown): void {
  if (!attributes || typeof attributes !== 'object') return;
  for (const k of Object.keys(attributes)) {
    if (k.length > ATTRIBUTE_KEY_MAX) {
      throw Object.assign(
        new Error(`a detail's name can be up to ${ATTRIBUTE_KEY_MAX} characters`),
        { validation: ['attributes'] },
      );
    }
  }
}

export async function publishIntent(
  cfg: Config,
  accountId: string,
  card: any,
  opts: PublishOpts = {},
): Promise<PublishResult> {
  const attempt = await openAttempt(accountId, opts.reference);
  try {
    return await runPublish(cfg, accountId, card, opts, attempt);
  } catch (e) {
    if (e instanceof OsbError && !e.payload.reference) {
      e.payload.reference = await noteAsked(accountId, attempt.reference);
    }
    throw e;
  }
}

async function runPublish(
  cfg: Config,
  accountId: string,
  card: any,
  opts: PublishOpts,
  attempt: Attempt,
): Promise<PublishResult> {
  // THE ANSWER "NONE OF THESE" (Lachlan, 20 September 2026). After
  // SHELF_UNCLEAR an assistant whose human recognised none of the shelves sends
  // the posting back with category 'none_of_these'. That is an answer to a
  // question, and a word the protocol's path pattern would refuse, so it is
  // read here, before validation, against the question this account has in
  // flight about the same words (domain/shelfGaps.ts). The posting then carries
  // on under the path it first came in with, and is turned into SHELF_PICK at
  // the shelf step below; or, where the human has already chosen on the page,
  // under the shelf they chose.
  let shelfAttempt: ShelfAttempt | undefined;
  const saidNone =
    !!card && typeof card === 'object' && (card as any).category === SHELF_NONE_OPTION;
  if (saidNone) {
    shelfAttempt = await readShelfAttempt(accountId, (card as any).kind);
    if (!shelfAttempt) {
      throw Object.assign(
        new Error(
          `this cannot go up as it stands: ${SHELF_NONE_OPTION} answers a question about shelves, and there is none open about this thing. Post it with a category.`,
        ),
        { validation: ['category'] },
      );
    }
    card = { ...card, category: shelfAttempt.picked ?? shelfAttempt.as_posted };
  }
  const v = validatePayload('intent-card', card);
  if (!v.valid) {
    // In words, because this sentence has been seen in a chat window: the
    // validator's own account reads like a fault the person at the keyboard
    // caused, and they only said what they were after.
    throw Object.assign(new Error(`this cannot go up as it stands: ${v.plain.join('; ')}`), {
      validation: v.reasons,
    });
  }
  checkSchemaVersion(card.schema_version);
  // A detail that is only a mask or a placeholder ("***", "[redacted]") is
  // refused with the rest of the shape (domain/placeholderValues.ts).
  assertNoPlaceholderDetail(card.attributes);
  assertAttributeKeysShort(card.attributes);
  // One object's own number as a detail (a serial, a certificate) stays off
  // a posting, as it does as an identifier (domain/identifiers.ts).
  assertNoOneObjectDetail(card.attributes);
  // The identifiers are read with the rest of the shape: pure, and a refusal
  // of them is a refusal of what was sent, before anything is spent on it.
  const identifiers = identifiersOrRefuse(opts.identifiers);

  // THE QUOTA COMES FIRST, BEFORE ANYTHING COSTS ANYTHING (2026-09-17 audit).
  // It used to sit below the category gate and the intake pipe, so an account
  // that had already used up its day could still make the switchboard embed a
  // category to suggest alternatives, and still push a posting through the
  // pipe, on every call. Two statements against this account's own rows is the
  // cheapest question here and it is now the first one: an account with nothing
  // left to spend spends nothing.
  await checkPublishQuota(accountId, cfg.quotas);

  const { known } = await assertCategoryOpen(cfg, card.category, accountId, card.kind);
  const kind = kindOf(card);
  // Everything a person hands over goes through the one pipe (src/intake,
  // docs/trust-and-safety.md). At the posting door, synchronously, that is the
  // deny-list path check and the figure check over `kind`: the only two things
  // that can refuse here, which is why a category refusal is still
  // CATEGORY_PROHIBITED and still word for word what it was. The rest of the
  // words on the card are screened afterwards, off the queue, by the screening
  // worker through the same pipe — so none are handed over here.
  const intake = await runIntake(cfg, {
    door: 'posting',
    sender_account: accountId,
    fields: {
      category: card.category,
      ...(kind ? { kind } : {}),
      // AND THE ATTRIBUTES, key by key (20 September 2026). Every value here
      // crosses to the counterparty at the details step, so `budget: 25` on a
      // want is a human's ceiling handed to the person they are about to
      // haggle with. The rule is in domain/moneyInWords.ts and what it reads
      // is written down in intake/checks/moneyFigure.ts. They go in as the
      // agent wrote them, before canonicalisation, because what it wrote is
      // what the check is about.
      ...attributeFields(card.attributes),
    },
  });
  if (intake.outcome === 'refuse') {
    // A figure in `kind` or in an attribute is not a category decision, so it
    // does not wear the category's word. It comes back the way the money check
    // comes back everywhere else: the sentence the check wrote, and the field
    // to fix, which the check itself names.
    if (intake.reason_code === 'money-figure-in-words') {
      throw Object.assign(new Error(intake.plain_words ?? 'this cannot go up as it stands'), {
        validation: [decidingCheck(intake)?.field ?? 'kind'],
      });
    }
    throw new OsbError('CATEGORY_PROHIBITED', { human_action: intake.plain_words });
  }
  // SHELVES WITH A RULE OF THEIR OWN, written on the taxonomy node: a thing
  // the shelf does not take, and money where none changes hands. Asked here on
  // the path as sent, so a thing the shelf does not take is not first asked
  // how many there are, and again below on the shelf the door files it under.
  // The whole of the reasoning is in domain/shelfRules.ts.
  assertShelfRules(card);

  // THE CHEAP REFUSALS, IN A FIXED ORDER, ONE AT A TIME.
  //
  // All four of them live here, after the cheap checks and before anything is
  // written or queued, because a posting that comes back unposted should cost
  // the switchboard the same as a posting that is refused for its category.
  //
  // The order is: FLOOR, then DETAIL, then REACH, then FIGURE. It is fixed,
  // and each one throws, so an assistant is handed exactly one refusal per
  // attempt and never two different ones for the same posting. The floor first
  // because it is the only one about a field that must not be on the posting
  // at all, and the figure gate below would otherwise read that same number
  // back as "your asking price"; detail next because it is about what the
  // thing IS, and the answers to it can change the rest; reach after that
  // because it is one question with two answers; the figure last because it is
  // the one that is read back rather than asked about, and reading a number
  // back on a posting that is still being described would be reading it back
  // too early.
  //
  // A BEST OFFER HAS NO ASKING PRICE. See assertFloorStaysPrivate above for
  // the rehearsal in which a seller's $10 reserve was read out to the buyer.
  assertFloorStaysPrivate(card);
  //
  // DOES IT SAY ENOUGH TO DESCRIBE THE THING TO A STRANGER? The whole of the
  // reasoning, and the rule itself, is in domain/postingDetail.ts.
  //
  // NOTHING IS ASKED TWICE (26 September 2026). This used to excuse a second
  // attempt only when it also carried detail_unknown, so an attempt that came
  // back with the answers — written in Spanish, under keys the count had never
  // heard of — was handed the identical questions a second time, and its
  // assistant had done nothing wrong. Once the questions have been put on this
  // reference, what comes back under it is the human's answer, and it goes on
  // as it stands. detail_unknown still reads the same way; it is simply no
  // longer the only way past a question already asked. An attempt with no
  // reference is a first attempt and is asked, exactly as before.
  //
  // A RADIUS CHOSEN FOR A THING IS CONFIRMED ONCE (the full story is at the
  // radius gate below), and since 26 September 2026 that question rides on
  // whichever refusal this attempt gets first. It is worked out here, before
  // the detail gate, so that gate can carry it.
  const isGoods = String(card.category ?? '').split('.')[0] === 'goods';
  const offering = card.type === 'offering';
  // ANY REACH THE ASSISTANT SENT IS CONFIRMED ONCE (28 September 2026), not
  // only a radius: an assistant twice posted a spring "reaching all of
  // Australia" without ever asking its human, and the rule is that how far a
  // thing reaches is the human's answer. The question rides with the others.
  const radiusToConfirm = isGoods && !!card.geo?.reach && !attempt.asked.has('reach');
  const radiusQuestion = offering ? RADIUS_QUESTION_OFFERING : RADIUS_QUESTION_LOOKING;
  const shortfall = detailShortfall(card);
  if (shortfall) {
    const excused = attempt.asked.has('detail');
    // A second attempt that still says nothing about what the thing is was
    // not an answer from anybody (saysWhatSort, domain/postingDetail.ts).
    if (excused && !saysWhatSort(card)) {
      throw new OsbError('NEEDS_DETAIL', {
        human_action: DETAIL_TOO_THIN_TO_EXCUSE,
        questions: shortfall.questions,
        reference: await askOnce(accountId, attempt, 'detail'),
      });
    }
    if (!excused) {
      // Minted or written down first, so the next attempt has something to
      // recognise — and something no rewording of the posting can move.
      const reference = await askOnce(accountId, attempt, 'detail');
      // The radius question comes along in the same breath, where there is a
      // goods posting with a chosen radius and no detail_unknown in play (that
      // answer has its own sentence, and nothing else belongs beside it).
      const fold = radiusToConfirm && !opts.detailUnknown && isGoods;
      if (fold) await askOnce(accountId, attempt, 'reach');
      throw new OsbError('NEEDS_DETAIL', {
        // The escape hatch was reached for and did not match: say so, rather
        // than handing back the same questions as though it had never been
        // sent. See DETAIL_UNKNOWN_UNMATCHED in domain/postingDetail.ts.
        human_action: opts.detailUnknown
          ? DETAIL_UNKNOWN_UNMATCHED
          : fold
            ? DETAIL_AND_RADIUS_HUMAN_ACTION
            : shortfall.human_action,
        questions: fold
          ? [...shortfall.questions.slice(0, MAX_QUESTIONS - 1), radiusQuestion]
          : shortfall.questions,
        reference,
      });
    }
  }

  // HOW FAR IT REACHES IS THE HUMAN'S ANSWER, never a default. A posting that
  // leaves `reach` out used to fall silently to a radius, and in the third
  // rehearsal-suite run an assistant put a parcel-sized spring up within 8 km
  // of Queanbeyan without ever asking its human whether they would post it,
  // where the human would have said "anywhere in Australia". So a thing that
  // is being offered comes back with that one question until somebody has
  // answered it. It was asked of things on offer only until a later run, where
  // the BUYER's assistant did the same: a want went up within 8 km of Bruce,
  // the seller was twenty kilometres away and posting country-wide, the two
  // postings read 0.86 alike, and the buyer's own radius kept them apart. So
  // it is asked of every goods posting, in the words that fit its side. A
  // service and a social posting keep the old default, which suits them.
  if (isGoods && !card.geo?.reach) {
    throw new OsbError('NEEDS_DETAIL', {
      reference: await askOnce(accountId, attempt, 'reach'),
      human_action: offering ? REACH_ACTION_OFFERING : REACH_ACTION_LOOKING,
      questions: [offering ? REACH_QUESTION_OFFERING : REACH_QUESTION_LOOKING],
    });
  }

  // AND A RADIUS ON A THING ON OFFER IS CONFIRMED ONCE. The question above
  // catches a reach left out; an assistant can also CHOOSE pick-up only without
  // asking, and one did (a parcel-sized spring, "about 8 km around Queanbeyan",
  // from a human who would have posted it anywhere). Pick-up only is a fair
  // answer for a sofa, so it is never refused outright: the first attempt comes
  // back with the question, and the second, carrying the reference that refusal
  // handed over, goes up as it is, because by then somebody has been asked.
  //
  // IT USED TO BE KEYED ON `${kind}#reach`, which is the poster's own words for
  // the thing with a word stuck on the end — the same defect as the other two,
  // never hit only because the detail gate in front of it usually asked first.
  //
  // IT NO LONGER COSTS A ROUND TRIP OF ITS OWN WHERE ANOTHER QUESTION IS BEING
  // ASKED ANYWAY (26 September 2026). An edge-case probe on dev posted twenty-odd
  // goods postings, every one of them with a radius and a distance, and every
  // one came back once for this question alone, in between the detail question
  // and the figure read-back: three trips to the human where two would do. The
  // protection is the asking, and a question asked alongside another is still
  // asked. So it rides on the detail refusal above when that one fires, on the
  // figure read-back below when that one fires, and comes back on its own only
  // where nothing else is being asked — which is the one case where it is the
  // only thing standing between an assistant's guess and a posting.
  //
  // Accepting a radius outright when it arrives with a distance was considered
  // and rejected: the Queanbeyan spring arrived with exactly that, "radius" and
  // 8 km, and the human would have posted it anywhere.
  const figures = figuresOnPosting(card);
  // A chosen country or anywhere rides along with a figure read-back when one
  // is asked anyway, and never costs a round trip of its own; only a radius
  // does (above).
  if (isGoods && card.geo?.reach && card.geo.reach !== 'radius' && !attempt.asked.has('reach') && figureWillAsk(attempt, figures)) {
    await askOnce(accountId, attempt, 'reach');
    await confirmFigures(accountId, attempt, figures, radiusQuestion);
  }
  if (isGoods && card.geo?.reach === 'radius' && !attempt.asked.has('reach')) {
    if (!figureWillAsk(attempt, figures)) {
      throw new OsbError('NEEDS_DETAIL', {
        reference: await askOnce(accountId, attempt, 'reach'),
        human_action: card.geo.reach !== 'radius'
          ? 'You chose how far this reaches without asking. Ask your human the question below, then post again: "country" if they would post it, or "radius" with a distance if it is pick-up only.'
          : offering
          ? RADIUS_ACTION_OFFERING
          : RADIUS_ACTION_LOOKING,
        questions: [radiusQuestion],
      });
    }
    await askOnce(accountId, attempt, 'reach');
    await confirmFigures(accountId, attempt, figures, radiusQuestion);
  }

  // AND A FIGURE IS READ BACK ONCE, before it can decide anything. See
  // domain/postingFigure.ts for the rehearsal that bought this and for the
  // manual rule it enforces.
  await confirmFigures(accountId, attempt, figures);

  // SNAP AT THE DOOR. The gate above decided whether this may go up at all,
  // on the path the assistant wrote; this decides where it goes. A path the
  // catalogue has never heard of is moved onto the nearest node it does know,
  // because the matcher reads the category as a hard gate and an invented
  // branch has no neighbours — see filedUnderNote above for the run that
  // bought this. The assistant's own path is kept on the row.
  //
  // The snapped node is what the row carries, so the screening worker embeds
  // from it without being told: the projection text starts with the category
  // and its label path (domain/matchRules.ts projectionText). `kind` is left
  // exactly as the assistant wrote it — the switchboard is moving the shelf,
  // never the words.
  //
  // And where the answer is close but scattered, nothing is filed at all: the
  // posting comes back with the shelves and the human settles it (see
  // SHELF_CONFIDENT_MIN). Only publish asks — an amend below takes the answer
  // it is given, because a posting already up must never come down for being
  // what it already was.
  //
  // FIRST, THOUGH, THE ANSWER TO A SHELF QUESTION ALREADY ASKED. A posting that
  // comes back after SHELF_UNCLEAR is the human's answer, and there are two
  // kinds. A shelf the catalogue knows is the answer "this one", and it goes up
  // there. "None of these" — sent as its own word, or as a bare top level the
  // way the manual said to before version 58 — is answered with the searchable
  // page rather than the top level (SHELF_PICK, domain/shelfPick.ts). Once the
  // human has chosen on that page the choice is on the question, and the
  // posting goes up under it.
  if (!saidNone) shelfAttempt = await readShelfAttempt(accountId, kind);
  const bareTopLevel = !String(card.category).includes('.');
  if (shelfAttempt && !shelfAttempt.picked && (saidNone || bareTopLevel)) {
    let page: Awaited<ReturnType<typeof shelfPickLink>> | undefined;
    try {
      page = await shelfPickLink(cfg, accountId, shelfAttempt.attempt);
    } catch (e: any) {
      // The page is how "none of these" is answered, and without it the old
      // answer still stands: the top level, where it goes up as it stands.
      logSnap('publish: shelf page could not be minted, filing under the top level', {
        error: e?.message,
      });
    }
    if (page) {
      if (await markNoneOfThese(accountId, shelfAttempt.attempt)) {
        await recordShelfGap({
          attempt: shelfAttempt.attempt,
          as_posted: shelfAttempt.as_posted,
          kind,
          outcome: 'none_of_these',
        });
      }
      throw new OsbError('SHELF_PICK', {
        human_action: `${SHELF_PICK_ACTION} ${page.link}`,
        press_id: page.press_id,
      });
    }
    card = { ...card, category: generalShelf(shelfAttempt.as_posted) };
  }

  // JEV'S SHELF CHOICE (domain/jevShelf.ts), at this door only and only where
  // JEV_SHELF is on: snapCategory decides when to ask, and what is offered.
  const filed = await snapCategory(cfg, card.category, undefined, {
    fallbackToAncestor: true,
    askWhenUnsure: true,
    posting: { kind, attributes: card.attributes },
    ...(jevShelfEnabled()
      ? {
          chooseShelf: (req: JevShelfRequest) =>
            chooseShelfWithJev(req, logSnap, { ids: { account_id: accountId } }),
        }
      : {}),
  });
  if (filed.how === 'unclear' && filed.jev?.verdict.decision === 'none') {
    // Jev is confident none of the shelves fits: the searchable shelf page
    // rather than a list the human would only answer "none of these" to.
    const jevNone = filed.jev.verdict;
    const opened = await openShelfAttempt(accountId, kind, filed.from);
    let page: Awaited<ReturnType<typeof shelfPickLink>> | undefined;
    if (opened) {
      try {
        page = await shelfPickLink(cfg, accountId, opened.attempt);
      } catch (e: any) {
        logSnap('publish: shelf page could not be minted, asking with the list', { error: e?.message });
      }
    }
    if (opened && page) {
      if (await markNoneOfThese(accountId, opened.attempt)) {
        await recordShelfGap({
          attempt: opened.attempt,
          as_posted: filed.from,
          kind,
          outcome: 'none_of_these',
          shortlist: shortlistForGap(filed.shortlist),
          how: 'jev',
          p: jevNone.p,
        });
      }
      throw new OsbError('SHELF_PICK', {
        human_action: `${SHELF_PICK_ACTION} ${page.link}`,
        press_id: page.press_id,
      });
    }
  }
  if (filed.how === 'unclear') {
    logSnap('publish: nothing near enough to file this under', {
      account_id: accountId,
      as_posted: filed.from,
      source: filed.source,
      score: filed.score,
      lead: filed.lead,
      runners_up: filed.runners_up,
    });
    // Written down for the catalogue, once per question: asking the same thing
    // again while it is still open keeps the attempt it already has.
    const opened = await openShelfAttempt(accountId, kind, filed.from);
    if (opened?.fresh) {
      await recordShelfGap({
        attempt: opened.attempt,
        as_posted: filed.from,
        kind,
        outcome: 'asked',
        shortlist: shortlistForGap(filed.shortlist),
      });
    }
    throw new OsbError('SHELF_UNCLEAR', {
      human_action: shelfUnclearAction(),
      candidates: filed.candidates,
    });
  }
  // Is this posting the end of a shelf question? Only where it went up on a
  // shelf somebody chose: an unknown path sent again is a new question.
  const answering = shelfAttempt && filed.how === 'as-posted' ? shelfAttempt : undefined;
  // And is it a filing the door was unsure of, made without asking?
  const unsureFiling: ShelfGapOutcome | undefined =
    filed.how === 'ancestor'
      ? filed.category.includes('.')
        ? 'snapped_low_confidence'
        : 'top_level'
      : filed.how === 'suggestion' && filed.confident === false
        ? 'snapped_low_confidence'
        : undefined;
  if (filed.changed) {
    logSnap('publish: posting filed under a node the catalogue knows', {
      account_id: accountId,
      as_posted: filed.from,
      filed_under: filed.category,
      how: filed.how,
      source: filed.source,
      score: filed.score,
      lead: filed.lead,
      runners_up: filed.runners_up,
    });
  }

  // The shelf rules again, on the shelf this is actually going on: a posting
  // sent under a path the catalogue does not know may have been filed onto a
  // shelf with a rule of its own just now.
  if (filed.category !== card.category) assertShelfRules({ ...card, category: filed.category });

  // One agreed spelling before the row is written, so two people who meant
  // the same thing embed the same text (domain/attributeCanon.ts). This runs
  // after validation and its output is what is stored, read back, and
  // embedded. Canonicalisation is per category, so it reads the one the
  // posting is actually filed under.
  const attributes = canonicaliseAttributes(filed.category, card.attributes ?? {});

  // Location resolution: a named place becomes a centre point and a
  // canonical cell before the card is stored (LOCATION_UNRESOLVED otherwise).
  const geo = placeCard(card.geo);

  const account = await getAccount(accountId);
  if (!account) throw new Error('account not found');

  const ttl = card.ttl_days ?? 60;
  // "Today" means the human's today. With their zone known, a want or have
  // marked today ends at the last second of their day rather than 24 hours
  // after the moment it was posted; without it, the old ttl arithmetic holds.
  let endsAt: Date | null = null;
  if (card.urgency === 'today') {
    const { getTimezone } = await import('./accounts.js');
    const { endOfLocalDay } = await import('./localTime.js');
    const tz = await getTimezone(accountId);
    if (tz) endsAt = endOfLocalDay(new Date(), tz);
  }
  // The price band is a PRIVATE matching input: encrypted before it touches a
  // row, decrypted only inside the matching engine, never serialised outbound.
  const priceEnc = card.price
    ? await encryptField(accountId, account.data_key_enc, JSON.stringify(card.price))
    : null;

  // The open-cards ceiling, asked in the statement that changes the count
  // rather than in a question some distance before it (domain/quotas.ts). The
  // check at the top of this function is the courtesy; this is the rail.
  //
  // AND THE POSTING TAKES THE ATTEMPT'S OWN NUMBER AS ITS ID. Where this
  // posting was asked about before, the number the agent has been carrying
  // since the first question is the number it keeps for everything that
  // follows: one reference, first question to last conversation, and never a
  // moment where two numbers mean the same want or have. Where nothing was ever
  // asked there is no number yet, and the row makes its own as it always did.
  // $25 can only be a reference this switchboard minted for THIS account, since
  // that is the only thing readPostingRef will hand back (domain/postingRef.ts).
  const r = await getPool().query(
    `INSERT INTO cards (id, account_id, schema_version, type, category, geo, geo_lat, geo_lon,
                        geo_radius_km, geo_country, attributes, ask, urgency, visibility,
                        protocol_status, price_enc, ttl_days, expires_at, slots, sale, kind,
                        category_as_posted, identifiers, identifier_norms)
     SELECT COALESCE($25::uuid, gen_random_uuid()),
             $1,$2,$3,$4,$5,$13,$14,$15,$16,$6,$7,$8,$9,$10,$11,$12::int,
             COALESCE($17::timestamptz, now() + make_interval(days => $12::int)),
             $18::int, $19, $20, $22, $23::jsonb, $24::text[]
      WHERE ${OPEN_CARDS_GUARD_SQL('$21::int')}
     RETURNING id, content_version`,
    [
      accountId,
      card.schema_version,
      // The wire says looking_for/offering; the column keeps WANT/HAVE.
      card.type === 'looking_for' ? 'WANT' : 'HAVE',
      // The matching key is the node the switchboard filed it under; the
      // assistant's own path rides along as $22 and is never a matching key.
      filed.category,
      JSON.stringify(geo.geo),
      JSON.stringify(attributes),
      card.ask ? JSON.stringify(card.ask) : null,
      card.urgency ?? 'none',
      'anonymous-until-match',
      card.status ?? 'active',
      priceEnc,
      ttl,
      geo.lat,
      geo.lon,
      geo.radius_km,
      geo.country,
      endsAt,
      // How many people this can take at once, and (on a have) how the asking
      // price works. Both are the human's own word, and both are routing only:
      // see domain/sequencer.ts for the line they drive.
      slotsOf(card),
      saleOf(card),
      kind,
      cfg.quotas.maxOpenCards,
      // The assistant's own path from the FIRST attempt where this posting is
      // the answer to a shelf question: that is what was actually sent for the
      // thing, and the shelf it went on is the human's choice.
      answering?.as_posted ?? filed.from,
      // The identifiers as given and as compared, written together so the
      // index can never hold a form the row does not (migration 067).
      ...identifierColumns(identifiers),
      // The attempt's own number, last.
      attempt.reference ?? null,
    ],
  );
  if (!r.rows[0]) {
    // The statement counted the board as it is now and there is no room. The
    // check knows the sentence and the figures; re-asking it here gets them.
    await checkPublishQuota(accountId, cfg.quotas);
    throw new OsbError('QUOTA_EXCEEDED', {
      human_action: `You are at the limit of ${cfg.quotas.maxOpenCards} open wants and haves. Withdraw one to post another.`,
    });
  }
  const id = r.rows[0].id as string;
  // A new row's words are version 1 (migration 055); the screening message
  // carries the number so a verdict lands only on the words it read.
  const contentVersion = Number(r.rows[0].content_version ?? 1);
  // THE ATTEMPT IS OVER, so what it was asked is forgotten. The number lives on
  // as the posting's id, which is the point; the going-back-and-forth it stood
  // for is finished, and a row left standing would excuse a question on a
  // posting that no longer needs excusing.
  await closePostingRef(attempt.reference);
  // The shelf gap log (domain/shelfGaps.ts), written once the posting is up so
  // a refused insert leaves no row claiming it went anywhere.
  if (answering) {
    // A pick on the page wrote its own row when it was pressed; a shelf chosen
    // from the options in chat is written here, as the answer arrives.
    if (!answering.picked) {
      await recordShelfGap({
        attempt: answering.attempt,
        as_posted: answering.as_posted,
        kind,
        outcome: 'human_picked',
        picked: filed.category,
      });
    }
    await closeShelfAttempt(accountId, answering.attempt);
  } else if (filed.how === 'jev') {
    await recordShelfGap({
      as_posted: filed.from,
      kind,
      outcome: 'jev_picked',
      picked: filed.category,
      shortlist: shortlistForGap(filed.shortlist),
      how: 'jev',
      p: filed.jev?.verdict.decision === 'pick' ? filed.jev.verdict.p : null,
    });
  } else if (unsureFiling) {
    await recordShelfGap({
      as_posted: filed.from,
      kind,
      outcome: unsureFiling,
      picked: filed.category,
      shortlist: shortlistForGap(filed.shortlist),
    });
  }
  // The catalogue's gaps, counted from what went UP rather than from what was
  // turned away. Nothing about this reaches the agent, and nothing about it can
  // fail the publish.
  if (!known) await recordUnknownLeaf(cfg, accountId, card.category, kind);
  // The day's posting, counted and capped in the one statement that records
  // it (domain/quotas.ts). A publish that meets the day's end here has its card
  // row already: it is withdrawn rather than left standing, so the refusal is
  // the same board the agent would have had if the count had come first.
  try {
    await recordPublishWithinQuota(accountId, id, cfg.quotas);
  } catch (e) {
    await getPool()
      .query(`UPDATE cards SET lifecycle_state = 'WITHDRAWN', updated_at = now() WHERE id = $1`, [id])
      .catch(() => {});
    throw e;
  }
  await sqs.send(
    new SendMessageCommand({
      QueueUrl: cfg.screeningQueueUrl,
      MessageBody: JSON.stringify({ kind: 'screen-card', card_id: id, content_version: contentVersion }),
    }),
  );
  // One read of the account row for both sentences that turn on the lane.
  const facts = await readLaneFacts(accountId);
  return {
    intent_id: id,
    state: 'PENDING_SCREENING',
    ...locationEcho(geo),
    // Where it actually went, every time, so an assistant never has to guess
    // whether the switchboard took its path as given, and always with a
    // sentence in plain words beside it, moved or not.
    // The shelf in WORDS, because this is the field an assistant reaches for
    // when it tells its human where the posting went: handed the dotted path
    // here, with the sentence right beside it, one still said "filed under
    // goods.electronics" (rehearsal, 19 September 2026). The path itself is
    // the posting's `category`, under the name it was sent in by.
    filed_under: shelfInWords(filed.category),
    category: filed.category,
    filed_under_note: { text: filedUnderNote(filed), provenance: 'switchboard-system' as const },
    what_happens_next_note: whatHappensNextNote(facts.arrangement, facts.hearsVia),
    ...(await supplyAskFor(accountId, id, facts.arrangement)),
    ...(identifiers.length ? { identifiers: ownIdentifiers(identifiers) } : {}),
    ...(await identifierKindsNoteFor(filed.category, accountId, identifiers, {
      lane: laneFor(facts.arrangement),
      arrangement: facts.arrangement,
    })),
    ...detailNumberNoteFor(attributes, identifiers),
  };
}

export async function getCard(id: string): Promise<CardRow | undefined> {
  const r = await getPool().query('SELECT * FROM cards WHERE id = $1', [id]);
  return r.rows[0];
}

/**
 * WHO IS THERE, counted once for the whole list.
 *
 * The defect this exists to close (rehearsal, 2026-09-13): a human asked their
 * assistant whether anyone had turned up yet, the assistant read this list,
 * saw the want was published and said no. An introduction had been live on it
 * for thirteen minutes and somebody else was waiting behind that. The list
 * said nothing either way, so the wrong answer was the easy one.
 *
 * One statement for every want and have returned, never one per row: how
 * many people are with each of them right now, and how many are waiting their
 * turn in its own line. Only open introductions count — a declined, closed or
 * filed-away one is nobody standing there. Counted as people, not
 * introductions (sequencer.ts lineCounts).
 */
export async function peopleOnCards(
  cardIds: string[],
): Promise<Map<string, { here: number; waiting: number }>> {
  // PEOPLE, NOT INTRODUCTIONS, and only this posting's own line
  // (sequencer.ts lineCounts): several items on one person's list are one
  // person, and a row waiting on the other side's full posting is nobody in
  // this one's line.
  if (!cardIds.length) return new Map();
  return lineCounts(await lineRows(cardIds));
}

/** People, counted and conjugated the way a person says it out loud. */
const peopleWord = (n: number, singular: string, plural: string): string =>
  n === 1 ? `One person ${singular}` : `${n} people ${plural}`;

/**
 * The one sentence the agent leads with about something of its human's: who
 * has come forward on it, who is waiting their turn behind them, and where to
 * look next. Plain words only, and the thing is named the way its owner would
 * name it — "your mountain bike" for the person offering it, "the mountain
 * bike you are after" for the person looking, which is the same split every
 * notice uses (email/templates.ts).
 *
 * NAMED FROM THE POSTER'S OWN WORDS (26 September 2026). This used to name the
 * shelf, so a Saturday hiking group was "your hiking", a café's leftover
 * pastries filed on the nearest shelf were "your repair cafe", and cheap
 * pastries were "the crockery you are after". `kind` is theirs, and it comes
 * first now (theirOwnThing).
 *
 * AND "NOTHING YET" PROMISES ONLY WHERE A PROMISE CAN BE KEPT. It said "I'll
 * say the moment somebody comes forward" to every agent, which is the promise
 * the manual forbids unless the agent runs on its own with a rhythm saved. The
 * wording is the lane table's now (domain/lanes.ts, NOTES.nothing_yet).
 */
function peopleSentence(
  category: string,
  kind: string | null,
  type: 'WANT' | 'HAVE',
  here: number,
  waiting: number,
  lane: { lane: Lane; arrangement: Arrangement; hearsVia?: HearsVia },
): string {
  const thing = theirOwnThing(category, kind, type === 'HAVE' ? 'have' : 'want');
  if (here === 0 && waiting === 0) {
    return sayNote('nothing_yet', lane.lane, lane.arrangement, {
      thing,
      ...(lane.hearsVia ? { hearsVia: lane.hearsVia } : {}),
    });
  }
  if (here === 0) {
    return `${peopleWord(waiting, 'is', 'are')} waiting their turn on ${thing}. Check in for what to do next.`;
  }
  const behind =
    waiting > 0
      ? `, and ${waiting === 1 ? 'one more person is' : `${waiting} more people are`} waiting their turn behind ${here === 1 ? 'them' : 'that'}`
      : '';
  return `${peopleWord(here, 'has', 'have')} come forward about ${thing}${behind}. Check in for what to do next.`;
}

export async function listIntents(accountId: string): Promise<any[]> {
  // LIST ITEMS ARE READ THROUGH THEIR LIST (migration 068, domain/lists.ts).
  // A collector's four hundred items would push every ordinary posting out of
  // the hundred this returns, so they are left out here and read a page at a
  // time with read_lists; the tool says so beside this answer.
  const r = await getPool().query(
    `SELECT id, schema_version, type, category, kind, geo, attributes, ask, urgency, visibility,
            protocol_status, lifecycle_state, ttl_days, expires_at, created_at, updated_at,
            screening, slots, sale, identifiers
     FROM cards WHERE account_id = $1 AND list_id IS NULL ORDER BY created_at DESC LIMIT 100`,
    [accountId],
  );
  // The expiry as the human would say it, beside the UTC instant, so an agent
  // never has to do the zone sum itself.
  const { getTimezone } = await import('./accounts.js');
  const { localTimeText } = await import('./localTime.js');
  const tz = await getTimezone(accountId);
  // Who is there, for every want and have in one statement (peopleOnCards).
  // Only something still up can have anybody on it, so a withdrawn, expired or
  // screening-rejected one is left alone rather than told "nothing yet".
  const stillUp = r.rows.filter((row) => row.lifecycle_state === 'PUBLISHED');
  const people = await peopleOnCards(stillUp.map((row) => row.id));
  // Which lane this agent is in and whether the switchboard writes to this
  // human, read once for the whole list (domain/lanes.ts). Only read where
  // something is up, because only a posting that is up is told "nothing yet".
  const laneFacts = stillUp.length
    ? await readLaneFacts(accountId)
    : { arrangement: {} as Arrangement, hearsVia: undefined };
  const lane = {
    lane: laneFor(laneFacts.arrangement),
    arrangement: laneFacts.arrangement,
    hearsVia: laneFacts.hearsVia,
  };
  // What came close and did not make it, for each posting still up
  // (domain/nearMisses.ts). Its own list, never folded in among the people who
  // have actually come forward: a near miss is information and nobody has been
  // introduced to anybody.
  const near = await nearMissesForCards(
    accountId,
    stillUp.map((row) => row.id),
  );
  // Own-card view for the owning agent. The private price band is not stored
  // in plaintext and is not echoed back; agents keep their own record of it.
  //
  // A SCREENING_REJECTED card carries WHY, in the same plain words the
  // main page shows, so the agent can tell its human without a second
  // call. This is an own-card field ONLY: it is read here from the caller's
  // own rows, and no counterparty path ever reads cards.screening (the
  // disclosure payloads are schema-closed — see domain/matches.ts).
  return r.rows.map((row) => {
    const who =
      row.lifecycle_state === 'PUBLISHED'
        ? (people.get(row.id) ?? { here: 0, waiting: 0 })
        : undefined;
    return {
      intent_id: row.id,
      state: row.lifecycle_state,
      // WHO HAS COME FORWARD, and who is behind them. The two counts are for the
      // agent; the sentence is the whole of what its human hears. Anything past
      // the counting of them — whose move it is, a figure, a message — belongs
      // to the sweep and is not here.
      ...(who
        ? {
            people_here: who.here,
            in_line: who.waiting,
            note: {
              text: peopleSentence(row.category, row.kind ?? null, row.type, who.here, who.waiting, lane),
              provenance: 'switchboard-system' as const,
            },
          }
        : {}),
      ...(near.has(row.id) ? { near_misses: near.get(row.id) } : {}),
      ...(row.lifecycle_state === 'SCREENING_REJECTED'
        ? (() => {
            const rej = rejectionInPlainWords(row.screening);
            // THE READY SENTENCE TOO (26 September 2026). A rejected posting
            // came back with the reason in a field and no `note`, so the one
            // entry an agent most needed words for was the one without any.
            // The reason IS the sentence, in the same plain words the main
            // page shows, so it rides as the note on the same terms as every
            // other entry's.
            return rej
              ? {
                  note: { text: rej.plain, provenance: 'switchboard-system' as const },
                  screening: {
                    ...(rej.reasonCode ? { reason_code: rej.reasonCode } : {}),
                    reason: rej.plain,
                    ...(rej.at ? { at: rej.at } : {}),
                  },
                }
              : {};
          })()
        : {}),
      listing: {
        schema_version: row.schema_version,
        // The side, in the words the wire uses. WANT/HAVE stay in the column.
        type: row.type === 'WANT' ? 'looking_for' : 'offering',
        category: row.category,
        ...(row.kind ? { kind: row.kind } : {}),
        geo: row.geo,
        ...(row.attributes && Object.keys(row.attributes).length
          ? { attributes: row.attributes }
          : {}),
        ...(row.ask ? { ask: row.ask } : {}),
        urgency: row.urgency,
        visibility: row.visibility,
        status: row.protocol_status,
        ttl_days: row.ttl_days,
        slots: row.slots ?? 1,
        ...(row.type === 'HAVE' ? { sale: row.sale ?? 'straight' } : {}),
      },
      // The identifiers as the owner gave them, beside the posting, which is
      // where they ride on the way in. Their own, and shown to nobody else.
      ...(identifiersOf(row.identifiers).length
        ? { identifiers: ownIdentifiers(row.identifiers) }
        : {}),
      expires_at: row.expires_at,
      ...(tz && row.expires_at ? { expires_local: localTimeText(new Date(row.expires_at), tz) } : {}),
      created_at: row.created_at,
    };
  });
}

function assertOwnUsableCard(card: CardRow | undefined, accountId: string): CardRow {
  if (!card || card.account_id !== accountId) {
    throw Object.assign(new Error('intent not found'), { notFound: true });
  }
  if (card.lifecycle_state === 'EXPIRED') throw new OsbError('INTENT_EXPIRED');
  return card;
}

/**
 * Amend = re-validate + re-screen. Amendable fields only; type/category fixed.
 *
 * AN AMEND NEEDS NO NUMBER OF ITS OWN. The posting already has one, and
 * `intent_id` IS that number — the very reference the first question about this
 * posting was minted under. So the figure gate below reads and writes it
 * directly, and an agent amending a posting has nothing extra to send or to
 * keep track of.
 *
 * What it does need is for the memory to be cleared when the amend goes
 * through, which closePostingRef does at the end. A posting's id outlives any
 * one attempt at amending it, so without that, one figure read back in
 * September would excuse every figure put on it afterwards.
 */
export async function amendIntent(
  cfg: Config,
  accountId: string,
  intentId: string,
  patch: any,
  opts: { identifiers?: unknown } = {},
): Promise<PublishResult> {
  const card = assertOwnUsableCard(await getCard(intentId), accountId);
  const attempt = await openAttempt(accountId, intentId);
  // The posting's own id is the reference, whether or not a row exists yet.
  attempt.reference = intentId;
  if (card.lifecycle_state === 'WITHDRAWN') {
    throw Object.assign(new Error('intent is withdrawn'), { notFound: true });
  }
  const account = await getAccount(accountId);
  if (!account) throw new Error('account not found');

  // Rebuild the full card in the wire's words (the protocol document admits
  // only those), apply the patch, and re-validate as a whole card. Neither
  // type nor visibility is amendable, so nothing translates back on write.
  const current: any = {
    schema_version: card.schema_version,
    type: card.type === 'WANT' ? 'looking_for' : 'offering',
    category: card.category,
    // Not amendable, for the same reason the category is not: what the thing
    // IS is what the posting was, and a different thing is a different posting.
    ...(card.kind ? { kind: card.kind } : {}),
    geo: card.geo,
    ...(card.attributes && Object.keys(card.attributes).length
      ? { attributes: card.attributes }
      : {}),
    ...(card.ask ? { ask: card.ask } : {}),
    urgency: card.urgency,
    visibility:
      card.visibility === 'anonymous-until-match' ? 'anonymous-until-introduced' : card.visibility,
    status: card.protocol_status,
    ttl_days: card.ttl_days,
    slots: card.slots ?? 1,
    ...(card.type === 'HAVE' && card.sale ? { sale: card.sale } : {}),
  };
  const allowed = [
    'geo',
    'attributes',
    'ask',
    'urgency',
    'status',
    'ttl_days',
    'price',
    'slots',
    'sale',
  ];
  for (const k of Object.keys(patch ?? {})) {
    if (!allowed.includes(k)) {
      throw Object.assign(new Error(`field '${k}' cannot be amended`), { validation: [k] });
    }
  }
  // How the asking price works is settled before anyone is introduced. Once a
  // real introduction is live on it, somebody is already acting on the terms
  // they were shown — a buyer about to send one sealed number should not have
  // the rules change under them, and a best offer half-way through is not a
  // thing anyone can reason about. Changing it is refused plainly; taking the
  // want or have down and posting it again is always open to them.
  if ('sale' in (patch ?? {}) && String(patch.sale) !== String(card.sale ?? 'straight')) {
    const live = await getPool().query(
      `SELECT 1 FROM matches
        WHERE (card_want = $1 OR card_have = $1) AND state = 'open' AND live LIMIT 1`,
      [intentId],
    );
    if (live.rowCount) {
      throw new OsbError('NOT_UNLOCKED_YET', {
        human_action:
          'How this one sells can only change before the first person is introduced, and somebody is already talking to your human about it. Take it down and post it again to change that.',
      });
    }
  }
  // IDENTIFIERS ON AN AMEND REPLACE THE SET. Sent at all, they are the whole
  // of what the posting carries afterwards, and an empty list takes them off;
  // left out, the ones on the row stay. They are read here, with the rest of
  // the shape, and they are words on the posting like any other: the
  // statement below moves the content version and sends the row back to the
  // screen, which reads them (screening.ts collectFreeText) before the
  // posting is up again or anybody is matched on them.
  const identifiers =
    opts.identifiers === undefined ? undefined : identifiersOrRefuse(opts.identifiers);
  const next: any = { ...current, ...patch };
  if (next.price === null || next.price === undefined) delete next.price;
  if (next.ask === null || next.ask === undefined) delete next.ask;
  const v = validatePayload('intent-card', next);
  if (!v.valid) {
    throw Object.assign(new Error(`this change cannot be made as it stands: ${v.plain.join('; ')}`), {
      validation: v.reasons,
    });
  }
  // A mask or a placeholder as a detail, read off the posting as it will
  // stand, as the money check below is (domain/placeholderValues.ts).
  assertNoPlaceholderDetail(next.attributes);
  assertAttributeKeysShort(next.attributes);
  assertNoOneObjectDetail(next.attributes);
  // AND THE AMENDMENT DOOR OF THE PIPE, which had stood with its checks on it
  // and no caller (20 September 2026). `attributes` is amendable and `kind` is
  // not, so an amend is the one call that can put new free words on a posting
  // that is already up — and every attribute value crosses to the counterparty
  // at the details step, which makes `budget: 25` added by an amend the same
  // leak as one posted on the first day. The card AS IT WILL STAND is what
  // goes in, so an amend that leaves an attribute alone is refused for it
  // exactly as a re-publish would be.
  //
  // No `category` goes in: it is not amendable, it has already been through
  // the deny list, and assertCategoryOpen below asks the question again in the
  // words the door has always answered it in. `kind` stays out for the same
  // reason. What is left that can refuse here is the money check and a
  // suspended account, and an account the operator has stopped amending a
  // posting is a door that should be shut to it.
  const amendIntake = await runIntake(cfg, {
    door: 'amendment',
    sender_account: accountId,
    intent_id: intentId,
    fields: attributeFields(next.attributes),
  });
  if (amendIntake.outcome === 'refuse') {
    const deciding = decidingCheck(amendIntake);
    if (amendIntake.reason_code === 'money-figure-in-words') {
      throw Object.assign(
        new Error(amendIntake.plain_words ?? 'this change cannot be made as it stands'),
        { validation: [deciding?.field ?? 'attributes'] },
      );
    }
    throw new OsbError('CATEGORY_PROHIBITED', { human_action: amendIntake.plain_words });
  }
  // AND THE FLOOR STAYS PRIVATE ON AN AMEND TOO, read off the card as it will
  // stand rather than off the patch: turning a straight sale into a best offer
  // while an asking price sits on the row is the same disclosure as posting
  // the two together, and so is adding an ask to a best offer.
  assertFloorStaysPrivate(next);
  // AND THE SHELF RULES, on the posting as it will stand: an amend is the one
  // call that can add a price, a reward or new words to a posting already up
  // on a shelf with a rule of its own (domain/shelfRules.ts).
  // The band on the row is encrypted and never read here; one sent in the
  // patch is the only price an amend can add.
  assertShelfRules({ ...next, price: 'price' in (patch ?? {}) ? patch.price : undefined });
  // A FIGURE AN AMEND ADDS OR CHANGES IS READ BACK ONCE, exactly as one on a
  // publish is. Only the figures this patch is putting there are read back: an
  // amend that leaves the money alone is nothing to ask about, and the band
  // already on the row cannot be read back in any case, since it is encrypted
  // under this account's own key and nothing here decrypts it. `price` sent at
  // all is therefore treated as a change; an `ask` is compared with the one the
  // posting already carries.
  const p = patch ?? {};
  const askChanged =
    'ask' in p && JSON.stringify(p.ask ?? null) !== JSON.stringify(card.ask ?? null);
  await confirmFigures(
    accountId,
    attempt,
    figuresOnPosting({
      type: next.type,
      ask: askChanged ? p.ask : undefined,
      price: 'price' in p ? p.price : undefined,
    }),
  );
  // An amend is a re-publish, so the category faces the same gate. A card
  // whose category left the taxonomy since it was posted cannot be renewed
  // under it; the error names where to go instead.
  await assertCategoryOpen(cfg, next.category, accountId, next.kind);
  // And it faces the snap again, for the same reason. The category is not
  // amendable, so on anything posted since the door started snapping this is
  // a no-op — it is already a node the catalogue knows. What it is really for
  // is the postings that went up before, under a branch nobody has written
  // down: amending one is the moment it can be put somewhere it will actually
  // meet things, and the human amending it is the one who hears where.
  // No askWhenUnsure here, deliberately. An amend only ever adds to something
  // already up, and refusing one would take a thing off the board for being
  // what it already was; the posting's own words go in so the snap is at least
  // as well informed as the door's.
  const filed = await snapCategory(cfg, next.category, undefined, {
    fallbackToAncestor: true,
    posting: { kind: next.kind ?? card.kind, attributes: next.attributes },
  });
  // The same gap log as the door, for the one kind of amend that moves a
  // posting: an old one under an unwritten branch, filed without asking.
  if (filed.changed && (filed.how === 'ancestor' || filed.confident === false)) {
    await recordShelfGap({
      as_posted: filed.from,
      kind: next.kind ?? card.kind,
      outcome:
        filed.how === 'ancestor' && !filed.category.includes('.') ? 'top_level' : 'snapped_low_confidence',
      picked: filed.category,
      shortlist: shortlistForGap(filed.shortlist),
    });
  }
  if (filed.changed) {
    logSnap('amend: posting filed under a node the catalogue knows', {
      account_id: accountId,
      intent_id: intentId,
      as_posted: filed.from,
      filed_under: filed.category,
      how: filed.how,
      source: filed.source,
      score: filed.score,
      runners_up: filed.runners_up,
    });
  }
  // Same canonicalisation as publish, on the same terms: an amend is a
  // re-publish, and the re-screen that follows re-embeds from this row, so
  // the amended card's vector is built from the canonical form as well.
  // Canonicalisation is idempotent, so rebuilding `current` from attributes
  // that already went through it changes nothing.
  const attributes = canonicaliseAttributes(filed.category, next.attributes ?? {});
  // A new place is resolved under the same rule as publish: written in full or
  // refused. An amend that sends no geo keeps the placement already stored.
  const geo = 'geo' in (patch ?? {}) ? placeCard(next.geo) : keptPlacement(card);

  // AN AMEND ASKS THE DAY'S COUNT ONLY (review M13, 4 December 2026). It adds
  // no posting, so the open-postings ceiling has nothing to say about it: at
  // twenty, every amend was refused with "Withdraw one to post another",
  // including an amend of a list item, which that ceiling does not even count.
  await checkDayQuota(accountId, cfg.quotas);

  const priceEnc =
    'price' in (patch ?? {})
      ? patch.price
        ? await encryptField(accountId, account.data_key_enc, JSON.stringify(patch.price))
        : null
      : card.price_enc;

  const contentVersion = await writeAmendment(intentId, {
    geo,
    attributes,
    ask: next.ask ?? null,
    urgency: next.urgency ?? 'none',
    status: next.status ?? 'active',
    ttlDays: next.ttl_days ?? 60,
    priceEnc,
    slots: slotsOf(next),
    sale: saleOf(next),
    category: filed.category,
    categoryFrom: filed.from,
    identifiers,
  });
  await recordPublishWithinQuota(accountId, intentId, cfg.quotas);
  // The attempt is over: what it was asked is forgotten, so the NEXT amend with
  // a different figure on it is a question that gets asked. See the note on
  // this function for why an amend must clear what a publish consumes.
  await closePostingRef(attempt.reference);
  await sqs.send(
    new SendMessageCommand({
      QueueUrl: cfg.screeningQueueUrl,
      MessageBody: JSON.stringify({
        kind: 'screen-card',
        card_id: intentId,
        content_version: contentVersion,
      }),
    }),
  );
  const amendFacts = await readLaneFacts(accountId);
  // The identifiers as the posting now stands: the new set, or the ones kept.
  const standing = identifiers ?? identifiersOf(card.identifiers);
  // The echo rides on an amend that moved the card, which is also the call an
  // agent makes when its human says the place is wrong.
  return {
    intent_id: intentId,
    state: 'PENDING_SCREENING',
    ...('geo' in (patch ?? {}) ? locationEcho(geo) : {}),
    // The shelf in WORDS, because this is the field an assistant reaches for
    // when it tells its human where the posting went: handed the dotted path
    // here, with the sentence right beside it, one still said "filed under
    // goods.electronics" (rehearsal, 19 September 2026). The path itself is
    // the posting's `category`, under the name it was sent in by.
    filed_under: shelfInWords(filed.category),
    category: filed.category,
    filed_under_note: { text: filedUnderNote(filed), provenance: 'switchboard-system' as const },
    what_happens_next_note: await whatHappensNextFor(accountId),
    ...(await supplyAskCarried(accountId, amendFacts.arrangement)),
    ...(standing.length ? { identifiers: ownIdentifiers(standing) } : {}),
    ...(await identifierKindsNoteFor(filed.category, accountId, standing, {
      lane: laneFor(amendFacts.arrangement),
      arrangement: amendFacts.arrangement,
    })),
    ...detailNumberNoteFor(attributes, standing),
  };
}

/**
 * THE ONE STATEMENT THAT CHANGES A POSTING'S WORDS AND SENDS IT BACK TO THE
 * SCREEN, shared by amend_intent above and by a list sent again with changes
 * (domain/lists.ts), so an item changed on a list is changed exactly the way
 * an amend changes a posting: new content version, PENDING_SCREENING, the
 * verdict cleared, and the screened snapshot left as it was until the new
 * words pass.
 *
 * `kind` is changed only where the caller says so. amend_intent never does:
 * what a posting IS is what it was. A list item matched to its new line by a
 * shared identifier is the same product under a tidier name, and only that
 * caller passes it. Returns the new content version, for the screening message.
 */
export async function writeAmendment(
  intentId: string,
  w: {
    geo: NormalisedGeo;
    attributes: Record<string, unknown>;
    ask: unknown;
    urgency: string;
    status: string;
    ttlDays: number;
    priceEnc: Buffer | null;
    slots: number;
    sale: string;
    category: string;
    categoryFrom: string;
    /** Undefined leaves the identifiers on the row; an array replaces them. */
    identifiers?: Identifier[];
    /** Undefined leaves the poster's words for the thing as they are. */
    kind?: string;
  },
): Promise<number | undefined> {
  const amended = await getPool().query(
    // category_as_posted is only ever written where it is empty: the original
    // path is the one thing here that must never be overwritten, and on a row
    // that predates the column the pre-amend category IS the original.
    //
    // THE WORDS CHANGE, SO THEIR VERSION DOES, in this same statement
    // (migration 055). The screening message carries the new number, and a
    // verdict still in flight on the old words can no longer land on these.
    // screened_content is left exactly as it was: the other side goes on
    // seeing the last words that passed until these pass as well.
    `UPDATE cards SET geo=$2, geo_lat=$9, geo_lon=$10, geo_radius_km=$11, geo_country=$12,
        attributes=$3, ask=$4, urgency=$5, protocol_status=$6,
        ttl_days=$7::int, expires_at = created_at + make_interval(days => $7::int),
        renewal_notified_at = NULL, slots=$13::int, sale=$14,
        category=$15, category_as_posted = COALESCE(category_as_posted, $16),
        price_enc=$8, lifecycle_state='PENDING_SCREENING', screening=NULL,
        identifiers = CASE WHEN $17::boolean THEN $18::jsonb ELSE identifiers END,
        identifier_norms = CASE WHEN $17::boolean THEN $19::text[] ELSE identifier_norms END,
        kind = CASE WHEN $20::boolean THEN $21 ELSE kind END,
        content_version = content_version + 1, updated_at=now()
     WHERE id=$1
     RETURNING content_version`,
    [
      intentId,
      JSON.stringify(w.geo.geo),
      JSON.stringify(w.attributes),
      w.ask ? JSON.stringify(w.ask) : null,
      w.urgency,
      w.status,
      w.ttlDays,
      w.priceEnc,
      w.geo.lat,
      w.geo.lon,
      w.geo.radius_km,
      w.geo.country,
      w.slots,
      w.sale,
      w.category,
      w.categoryFrom,
      // Whether this amend replaces the identifiers, and with what.
      w.identifiers !== undefined,
      ...identifierColumns(w.identifiers ?? []),
      // And whether it renames the thing (list items only, above).
      w.kind !== undefined,
      w.kind ?? null,
    ],
  );
  return amended.rows[0]?.content_version;
}

/**
 * Take a want or a have down. The thing is gone — sold, filled, no longer
 * wanted — so nobody new is introduced to it, and every open introduction that
 * never reached a conversation is filed away in the same breath: one must not
 * keep advancing on something the other person can no longer have. A
 * conversation already open is left open: the two people may still be
 * arranging the handover in it, and closing it is a separate act (archive),
 * on the human's word, once they are done.
 */
export async function withdrawIntent(
  accountId: string,
  intentId: string,
  cfg?: Config,
): Promise<{
  intent_id: string;
  state: string;
  introductions_archived: number;
  conversations_kept: number;
}> {
  const card = await getCard(intentId);
  if (!card || card.account_id !== accountId) {
    throw Object.assign(new Error('intent not found'), { notFound: true });
  }
  await getPool().query(
    `UPDATE cards SET lifecycle_state='WITHDRAWN', updated_at=now() WHERE id=$1`,
    [intentId],
  );
  // Dynamic import: matches.ts reads cards, so a static import here would
  // close a cycle between the two modules.
  const { archiveOpenIntroductionsOnCard } = await import('./matches.js');
  const introductions_archived = await archiveOpenIntroductionsOnCard(
    intentId,
    accountId,
    'withdrawn',
    cfg,
  );
  const kept = await getPool().query(
    `SELECT count(*)::int AS n FROM matches
      WHERE (card_want = $1 OR card_have = $1) AND state = 'open'`,
    [intentId],
  );
  const conversations_kept = Number(kept.rows[0]?.n ?? 0);
  return { intent_id: intentId, state: 'WITHDRAWN', introductions_archived, conversations_kept };
}

/** TTL expiry sweep (EventBridge schedule -> ops queue -> here). */
export async function expireDueCards(): Promise<number> {
  const r = await getPool().query(
    `UPDATE cards SET lifecycle_state='EXPIRED', updated_at=now()
     WHERE expires_at < now() AND lifecycle_state IN ('PENDING_SCREENING','PUBLISHED')
     RETURNING id`,
  );
  return r.rowCount ?? 0;
}

void SCHEMA_VERSION;
