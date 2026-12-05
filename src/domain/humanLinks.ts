/**
 * The links an assistant fetches and hands to its human.
 *
 * The principle this file exists for: the assistant does the talking and the
 * carrying, and the switchboard's own page does the confirming. So an agent
 * never acts on a formality — it asks here for its human's link, says in the
 * chat what the link will ask, and hands it over. The person opens one page,
 * reads one sentence, and presses one of two buttons.
 *
 * Every function below MINTS and RETURNS. None of them changes anything that
 * matters: nothing is sent, shared, closed or switched on until a human
 * presses the button on the page the link opens.
 *
 * Each link is single-use, lives fifteen minutes, and is HMAC-bound to the
 * exact figures and ids it was minted for (see counter/links.ts). A link that
 * has been tampered with, or pressed once already, fails plainly on the page.
 *
 * The refusals here are deliberate and happen at mint time rather than on the
 * page: an agent that asks for a link to an impossible question should learn
 * why while it is still talking to its human, not hand over a link that dies.
 */
import { getPool } from '../db.js';
import { OsbError } from '../protocol.js';
import { getHearsVia } from './accounts.js';
import { readLaneFacts, sayFor } from './lanes.js';
import { assertNotSwap, getMatch, inLineSentence, ownCardId, sideOf, type MatchRow } from './matches.js';
import { categoryPhrase, ownThingPhrase } from './matchRules.js';
import { validateMandate, validateOfferNote, type Mandate } from './negotiation.js';
import { APPROVAL_LINK_TTL_MINUTES, createApprovalLink, signLink } from '../counter/links.js';
import type { Config } from '../config.js';

/** What every one of these answers with, in the same five fields. */
export interface HumanLink {
  /**
   * THE SENTENCE TO SAY, and the reason this field exists.
   *
   * Dev, 20 September 2026: an assistant fetched a names link, waited on it,
   * fetched a second one, waited again, and across a quarter of an hour never
   * put a link in front of its human at all. It talked at length about a page
   * he had never been given and asked him whether it was loading. The manual
   * says the handover in three steps at great length, and both tool
   * descriptions say it again; it happened anyway.
   *
   * What has worked in this codebase is handing the agent a ready-made
   * sentence in the answer it is reading at that moment, which it then relays.
   * So every link answer now carries one: plain, in the house register, in the
   * second person, WITH THE LINK ALREADY IN IT and with what the page asks
   * already said. Leading with it is the whole of steps one and two, and it
   * cannot be led with while the link is still sitting in the answer.
   *
   * `what_it_does` below stays exactly what it was: the agent-facing half.
   */
  say: string;
  link: string;
  /**
   * The press itself, to wait on. An agent hands the link over and then calls
   * wait_for_press with this, so the answer reaches its human the moment they
   * press rather than when they remember to come back and say so.
   */
  press_id: string;
  expires_in_minutes: number;
  /** One plain sentence saying what the person will be asked. */
  what_it_does: string;
}

/**
 * The one shape every `say` wears. The lead-in is the same everywhere — it is
 * the lead-in `PRESS_SENTENCES.waiting` already uses — so an agent learns the
 * shape once, and the page itself always lands at the end where it is read out
 * last and stays clickable.
 *
 * `asks` is what the page asks, said to the person who will press it: it reads
 * after "it asks", so it is written as a clause rather than a sentence.
 */
const saySentence = (asks: string, link: string): string =>
  `Here is your page — it asks ${asks}: ${link}`;

/**
 * The two things that have to be true before an agent may even offer to
 * negotiate, and the sentence each one earns when it is not.
 *
 * Handing the wheel to an agent only makes sense when there is an agent there
 * to hold it, and that is two separate facts rather than one. The account has
 * to hear through an always-on assistant (hears_via), because a person who
 * only ever hears by email has nobody moving between conversations on their
 * behalf. AND the agent asking has to have said it runs on its own, in the
 * standing arrangement, because a chat assistant on that same account is still
 * a chat assistant — it wakes when spoken to, and a box it cannot act inside
 * is a box that does nothing but weaken the rule that numbers are the human's.
 *
 * Whichever is missing is the one named, so an agent knows what to do about it.
 */
export const AUTO_NEGOTIATE_NEEDS_ASSISTANT =
  'Auto-negotiate needs an assistant that runs on its own; this account hears by email.';

export const AUTO_NEGOTIATE_NEEDS_RUNS_ON_ITS_OWN =
  'Auto-negotiate is for an agent that runs between conversations. You have not said you are one, so the numbers stay with your human — bring them the figure instead.';

const url = (cfg: Config, token: string) => `${cfg.counterOrigin}/a/${encodeURIComponent(token)}`;

function money(amount: number, ccy: string): string {
  const n = Number(amount);
  return `$${Number.isInteger(n) ? String(n) : n.toFixed(2)} ${ccy.toUpperCase()}`;
}

/** The thing itself, in the words a person uses for it. */
async function thingOf(cardId: string): Promise<string> {
  const r = await getPool().query('SELECT category FROM cards WHERE id = $1', [cardId]);
  return r.rows[0] ? categoryPhrase(r.rows[0].category) : 'what you posted';
}

/**
 * The reader's own want or have, in their own words where they gave any, with
 * the first letter up the way the page's heading has it ("your Trek"). Only
 * ever the reader's own posting; the other side's words are theirs.
 */
async function ownThingWords(m: { account_want: string; card_want: string; card_have: string; category: string }, accountId: string): Promise<string> {
  const cardId = accountId === m.account_want ? m.card_want : m.card_have;
  const r = await getPool().query('SELECT category, kind FROM cards WHERE id = $1', [cardId]);
  const words = ownThingPhrase(r.rows[0]?.category ?? m.category, r.rows[0]?.kind ?? null).words;
  return words ? words[0].toUpperCase() + words.slice(1) : words;
}

/** This account's own card behind an introduction, or a refusal. */
async function ownCardFor(accountId: string, matchId: string): Promise<string> {
  const m = await getMatch(matchId);
  if (!m) throw Object.assign(new Error('introduction not found'), { notFound: true });
  sideOf(m, accountId);
  return ownCardId(m, accountId);
}

/** One of this account's own wants or haves, or a refusal. */
async function ownCard(
  accountId: string,
  cardId: string,
): Promise<{ id: string; type: 'WANT' | 'HAVE'; category: string }> {
  if (!cardId) throw Object.assign(new Error('which want or have?'), { validation: true });
  const r = await getPool().query(
    'SELECT id, type, category, account_id FROM cards WHERE id = $1',
    [cardId],
  );
  const row = r.rows[0];
  if (!row || row.account_id !== accountId) {
    throw Object.assign(new Error('want or have not found'), { notFound: true });
  }
  return { id: row.id, type: row.type, category: row.category };
}

// ---------------------------------------------------------------------------
// (b) Send a number. The figure an agent was carrying, parked against the
// introduction and bound into the link, so the page asks about that figure and
// no other.
// ---------------------------------------------------------------------------
export async function sendNumberLink(
  cfg: Config,
  accountId: string,
  matchId: string,
  input: { amount: number; ccy: string; message?: string; good_for_days?: number },
): Promise<HumanLink> {
  const m = await getMatch(matchId);
  if (!m) throw Object.assign(new Error('introduction not found'), { notFound: true });
  const side = sideOf(m, accountId);
  // No page for a figure on a swap (domain/swaps.ts): the refusal says why,
  // and no link is minted that could only ever be refused when pressed.
  assertNotSwap(m);
  // Nor on one that has ended, or one still in line (review M5, 4 December
  // 2026): the figure behind the page would be refused (domain/offers.ts).
  if (m.state !== 'open') throw new OsbError('NOT_UNLOCKED_YET');
  if (m.live === false) {
    const facts = await readLaneFacts(accountId);
    throw new OsbError('NOT_UNLOCKED_YET', {
      human_action: inLineSentence(facts.arrangement, facts.hearsVia),
    });
  }
  const amount = Number(input.amount);
  if (!Number.isFinite(amount) || amount <= 0) {
    throw Object.assign(new Error('a number to send is more than nothing'), { validation: true });
  }
  const ccy = String(input.ccy ?? '').trim().toUpperCase();
  if (!/^[A-Z]{3}$/.test(ccy)) {
    throw Object.assign(new Error('the currency is a three-letter code, like AUD'), {
      validation: true,
    });
  }
  const note = validateOfferNote(input.message);
  if (!note.ok) throw Object.assign(new Error(note.error), { validation: true });
  const days = [3, 7, 14].includes(Number(input.good_for_days)) ? Number(input.good_for_days) : 7;
  const counterparty = m.account_want === accountId ? m.account_have : m.account_want;
  const rounded = Math.round(amount * 100) / 100;
  const { token, id } = await createApprovalLink({
    accountId,
    action: 'offer-send',
    refId: matchId,
    amount: rounded,
    ccy,
    counterpartyAccount: counterparty,
    payload: {
      amount: rounded,
      ccy,
      good_for_days: days,
      ...(note.value ? { note: note.value } : {}),
    },
  });
  // A best offer is one number each, sealed until the seller sees them all, so
  // the page says so: this is the whole of your human's say on it, and nobody
  // is going to come back with a counter.
  const oneNumber =
    m.account_want === accountId && (await isBestOffer(matchId))
      ? ' This is your one number for this; it stays sealed until the seller sees them all.'
      : '';
  const sealed =
    oneNumber === ''
      ? ''
      : ' — this is your one number for this one, and it stays sealed until the seller sees them all';
  const page = url(cfg, token);
  // Where the buyer has asked this seller to confirm things in writing, the
  // page lists them, and the sentence says so in a clause (confirmLines.ts).
  const boxes = m.pairing_id
    ? await linesWaitingOnMe(m, accountId)
    : side === 'have' && (await sellerHasLinesToAnswer(matchId));
  // The same words the page's heading uses: a seller asks a price for their
  // own thing, a buyer offers one for the thing they are after.
  const thing = await ownThingWords(m, accountId);
  const figure = money(rounded, ccy);
  const short = `$${Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(2)}`;
  const asks =
    side === 'have'
      ? `whether to ask ${figure}${thing ? ` for your ${thing}` : ''}`
      : `whether to offer ${figure}${thing ? ` for the ${thing}` : ''}`;
  const button = side === 'have' ? `Offer it at ${short}` : `Offer ${short}`;
  const theirs = side === 'have' ? `for their ${thing}` : `for the ${thing}`;
  return {
    say: saySentence(
      `${asks}, and nothing goes until you press it${sealed}${boxes ? linesClause(!!m.pairing_id) : ''}`,
      page,
    ),
    link: page,
    press_id: id,
    expires_in_minutes: APPROVAL_LINK_TTL_MINUTES,
    what_it_does: `Opens one page asking your human whether to ${side === 'have' ? 'ask' : 'offer'} ${figure}${thing ? ` ${theirs}` : ''}. They press ${button} and it goes to the other side; nothing is agreed until one of them accepts.${oneNumber}${boxes ? ` ${linesForAgentLine(!!m.pairing_id)}` : ''} Once they press it, your next check_matches shows the result.`,
  };
}

/**
 * WHAT A FIGURE'S PAGE SAYS WHEN IT ALSO CARRIES BOXES (2 October 2026).
 *
 * The buyer may have asked the seller's human to confirm some things in
 * writing (domain/confirmLines.ts). They are listed on the seller's page for
 * sending a figure and for taking one, and the page's main button confirms
 * them. The assistant says so in one clause and leaves the lines themselves
 * to the page, which is where the person reads them.
 */
const LINES_ON_PAGE_CLAUSE =
  '. It also lists what the buyer has asked you to confirm in writing, and the same press confirms them';
const LINES_ON_PAGE_FOR_AGENT =
  'The page also lists what the buyer asked them to confirm in writing, and its main button confirms them all: only they can press it. If something asked is not true they press Not now, which changes nothing; ask them what is not right and say so to the other side in the conversation.';

/** Is anything waiting on this introduction for the seller's human to answer? */
async function sellerHasLinesToAnswer(matchId: string): Promise<boolean> {
  try {
    const { standingLines, unconfirmed } = await import('./confirmLines.js');
    return unconfirmed(await standingLines(matchId)).length > 0;
  } catch {
    return false;
  }
}

/**
 * Is anything waiting on this person to confirm, where the page about this
 * introduction lists lines? On a pairing the lines ride its anchor and go
 * both ways (domain/confirmLines.ts), so a member's page reads the anchor's.
 */
async function linesWaitingOnMe(m: MatchRow, accountId: string): Promise<boolean> {
  try {
    const { linesIntroOf, standingLines, waitingOn } = await import('./confirmLines.js');
    const at = await linesIntroOf(m);
    return waitingOn(await standingLines(at.id), accountId).length > 0;
  } catch {
    return false;
  }
}

/** The clause and the agent's line for a page that lists lines, with whose they are. */
const linesClause = (pairing: boolean) =>
  pairing ? LINES_ON_PAGE_CLAUSE.replace('the buyer has', 'the other side has') : LINES_ON_PAGE_CLAUSE;
const linesForAgentLine = (pairing: boolean) =>
  pairing ? LINES_ON_PAGE_FOR_AGENT.replace('what the buyer asked', 'what the other side asked') : LINES_ON_PAGE_FOR_AGENT;

/** Is the have behind this introduction being sold on best offer? */
async function isBestOffer(matchId: string): Promise<boolean> {
  const r = await getPool().query(
    `SELECT 1 FROM matches m JOIN cards c ON c.id = m.card_have
      WHERE m.id = $1 AND c.sale = 'best-offer'
        AND c.gather_until IS NOT NULL AND c.gather_until > now()
        AND c.gather_closed_at IS NULL`,
    [matchId],
  );
  return !!r.rowCount;
}

// ---------------------------------------------------------------------------
// (c) Accept a number. Works on a figure the other side's agent has brought
// over (proposed) and on one already parked for this human (awaiting-human):
// a live number is theirs to take whether or not anyone brought it to them.
// ---------------------------------------------------------------------------
export async function acceptNumberLink(
  cfg: Config,
  accountId: string,
  offerId: string,
): Promise<HumanLink> {
  if (!offerId) throw Object.assign(new Error('which number?'), { validation: true });
  const r = await getPool().query(
    `SELECT o.*, m.category, m.account_want, m.account_have, m.card_want, m.card_have,
            m.pairing_id, m.state AS match_state FROM offers o
     JOIN matches m ON m.id = o.match_id WHERE o.id = $1`,
    [offerId],
  );
  const o = r.rows[0];
  if (!o) throw Object.assign(new Error('offer not found'), { notFound: true });
  if (o.account_want !== accountId && o.account_have !== accountId) {
    throw Object.assign(new Error('offer not found'), { notFound: true });
  }
  if (o.proposer_account === accountId) {
    throw new OsbError('NOT_UNLOCKED_YET', {
      human_action: 'That figure is your own side\'s. Only the other person can accept it.',
    });
  }
  // And the introduction it is on (10 November 2026): a page to accept a
  // figure on one that has ended is a page whose press would be refused. Read
  // before the figure's own state since 14 November 2026, because the ending
  // closes the figure with it (domain/introductionEnds.ts) and the reason is
  // the introduction. An agreed figure keeps its own answer.
  const { INTRODUCTION_ENDED_WORDS } = await import('./offers.js');
  const ended = !!o.match_state && o.match_state !== 'open';
  if (ended && o.state !== 'accepted-by-human') {
    throw new OsbError('NOT_UNLOCKED_YET', { human_action: INTRODUCTION_ENDED_WORDS });
  }
  if (o.state !== 'proposed' && o.state !== 'awaiting-human') {
    throw new OsbError('NOT_UNLOCKED_YET', {
      human_action:
        o.state === 'accepted-by-human'
          ? 'That figure has already been accepted.'
          : 'That figure is no longer on the table.',
    });
  }
  // And its own clock, refused HERE rather than at the press: minting a page
  // for a human to accept something that has already run out is a page nobody
  // should be handed (2026-09-17 audit).
  const { OFFER_EXPIRED_WORDS, offerHasExpired } = await import('./offers.js');
  if (offerHasExpired(o)) {
    throw new OsbError('NOT_UNLOCKED_YET', { human_action: OFFER_EXPIRED_WORDS });
  }
  const { token, id } = await createApprovalLink({
    accountId,
    action: 'offer-accept',
    refId: offerId,
    amount: Number(o.amount),
    ccy: o.ccy,
    counterpartyAccount: o.proposer_account,
  });
  const page = url(cfg, token);
  const om = o.pairing_id ? await getMatch(o.match_id) : undefined;
  const boxes = om
    ? await linesWaitingOnMe(om, accountId)
    : o.account_have === accountId && (await sellerHasLinesToAnswer(o.match_id));
  // The same words the page's heading uses: "Accept $415 AUD for your Trek?"
  const thing = await ownThingWords(o, accountId);
  const forWhat = thing ? (o.account_have === accountId ? ` for your ${thing}` : ` for the ${thing}`) : '';
  return {
    say: saySentence(
      `whether to accept ${money(Number(o.amount), o.ccy)}${forWhat}, and saying yes takes your passkey or PIN${boxes ? linesClause(!!om) : ''}`,
      page,
    ),
    link: page,
    press_id: id,
    expires_in_minutes: APPROVAL_LINK_TTL_MINUTES,
    what_it_does: `Opens one page saying ${money(Number(o.amount), o.ccy)} is on the table${o.account_have === accountId ? ` for their ${categoryPhrase(o.category)}` : ` for the ${categoryPhrase(o.category)} they are after`}, with Accept and Not now. They press Accept and it is agreed, and that takes their PIN.${boxes ? ` ${linesForAgentLine(!!om)}` : ''} Once they press it, your next check_matches shows the result.`,
  };
}

// ---------------------------------------------------------------------------
// (c2) Confirm in writing, on a page of its own. For the seller whose human
// has no figure to send or take right now: the buyer asked after the figures
// were already out, or before any. The same list the figure pages carry, one
// press that confirms them all, and the press is the seller's own
// (domain/confirmLines.ts).
//
// Refused at mint time for the buying side, on an introduction where no money
// changes hands, and where nothing is waiting to be answered.
// ---------------------------------------------------------------------------
export async function confirmLinesLink(
  cfg: Config,
  accountId: string,
  matchId: string,
): Promise<HumanLink> {
  const found = await getMatch(matchId);
  if (!found) throw Object.assign(new Error('introduction not found'), { notFound: true });
  const side = sideOf(found, accountId);
  const lines = await import('./confirmLines.js');
  // On a pairing, lines go both ways and ride its anchor: either person may
  // have something waiting on them (domain/confirmLines.ts).
  if (side !== 'have' && !found.pairing_id) {
    throw new OsbError('NOT_UNLOCKED_YET', {
      human_action:
        'Confirming in writing is for the selling side, and your human is the one buying here. Ask for a line with respond(ask_confirmation); their human answers it.',
    });
  }
  const m = await lines.linesIntroOf(found);
  if (m.state !== 'open') {
    throw new OsbError('NOT_UNLOCKED_YET', { human_action: lines.LINES_NOT_OPEN });
  }
  if (!lines.waitingOn(await lines.standingLines(m.id), accountId).length) {
    throw new OsbError('NOT_UNLOCKED_YET', { human_action: lines.CONFIRM_NOTHING_WAITING });
  }
  const { token, id } = await createApprovalLink({
    accountId,
    action: 'lines-confirm',
    refId: m.id,
    counterpartyAccount: m.account_want === accountId ? m.account_have : m.account_want,
  });
  const page = url(cfg, token);
  const who = m.pairing_id ? 'the other side' : 'the buyer';
  return {
    say: saySentence(
      `you to confirm in writing what ${who} has asked about, in one press, and it takes your passkey or PIN`,
      page,
    ),
    link: page,
    press_id: id,
    expires_in_minutes: APPROVAL_LINK_TTL_MINUTES,
    what_it_does: `Opens one page listing what ${who} asked your human to confirm in writing. Its main button confirms them all, and they go on the record of a deal as confirmed by your human. You cannot confirm any of it for them. If something asked is not true they press Not now, which changes nothing: ask them what is not right and say so to the other side in the conversation. Once they press, your next check_in shows the result.`,
  };
}

// ---------------------------------------------------------------------------
// (c3) A trade between two lists (domain/trades.ts). The proposer's page to
// send the trade their assistant drafted, and the other human's page to
// accept it. Both bound to one trade at mint time, and both take the PIN or
// passkey at the press, as a figure does. Refused at mint time where the
// press could only be refused.
// ---------------------------------------------------------------------------
const things = (n: number) => (n === 1 ? '1 thing' : `${n} things`);

export async function tradeSendLink(cfg: Config, accountId: string, tradeId: string): Promise<HumanLink> {
  const trades = await import('./trades.js');
  const t = await trades.assertSendable(accountId, tradeId);
  const { mine, theirs, items, cash, cashKey } = await trades.tradeCounts(t.id, accountId);
  const { token, id } = await createApprovalLink({
    accountId,
    action: 'trade-send',
    refId: t.id,
    counterpartyAccount: t.recipient_account,
    payload: { items: trades.tradeItemsKey(items), ...(cashKey ? { cash: cashKey } : {}) },
  });
  const page = url(cfg, token);
  // Money one way, where there is any, said on the side that pays it.
  const ours = `${things(mine)} of yours${trades.cashLinkPhrase(cash, 'you')}`;
  const theirSide = `${things(theirs)} of theirs${trades.cashLinkPhrase(cash, 'them')}`;
  return {
    say: saySentence(
      `whether to send your trade, ${ours} for ${theirSide}, and nothing goes until you press it, which takes your passkey or PIN`,
      page,
    ),
    link: page,
    press_id: id,
    expires_in_minutes: APPROVAL_LINK_TTL_MINUTES,
    what_it_does:
      'Opens one page listing what goes each way, with how many, any money and which way it goes, and the note if there is one. They press Send this trade and it goes to the other side, replacing any trade open between the two of them. Nothing is agreed until the other human accepts it on their own page; if they do, what your human gives comes off their list, and the page says so. Once they press it, your next check_in shows the result.',
  };
}

export async function tradeAcceptLink(cfg: Config, accountId: string, tradeId: string): Promise<HumanLink> {
  const trades = await import('./trades.js');
  const { t } = await trades.assertAcceptable(accountId, tradeId);
  const { mine, theirs, items, cash, cashKey } = await trades.tradeCounts(t.id, accountId);
  const { token, id } = await createApprovalLink({
    accountId,
    action: 'trade-accept',
    refId: t.id,
    counterpartyAccount: t.proposer_account,
    payload: { items: trades.tradeItemsKey(items), ...(cashKey ? { cash: cashKey } : {}) },
  });
  const page = url(cfg, token);
  const theirSide = `${things(theirs)} of theirs${trades.cashLinkPhrase(cash, 'them')}`;
  const ours = `${things(mine)} of yours${trades.cashLinkPhrase(cash, 'you')}`;
  return {
    say: saySentence(
      `whether to accept their trade, ${theirSide} for ${ours}, and saying yes takes your passkey or PIN. It also lists what comes off your list if you accept`,
      page,
    ),
    link: page,
    press_id: id,
    expires_in_minutes: APPROVAL_LINK_TTL_MINUTES,
    what_it_does:
      'Opens one page with what goes each way, any money and which way it goes, their note marked as theirs, the lines confirmed in writing between the two of them, and what comes off your human’s list. They press Accept this trade and it is agreed, and that takes their passkey or PIN; anything the other side asked them to confirm in writing is confirmed by the same press. Once they press it, both of them are emailed the record and your next check_in shows the result.',
  };
}

// ---------------------------------------------------------------------------
// (a) Share your name. The same link the names step has always used, fetched
// on purpose rather than arriving with a refusal.
// ---------------------------------------------------------------------------
export async function shareNameLink(
  cfg: Config,
  accountId: string,
  matchId: string,
): Promise<HumanLink> {
  const m = await getMatch(matchId);
  if (!m) throw Object.assign(new Error('introduction not found'), { notFound: true });
  sideOf(m, accountId);
  if (m.state !== 'open') {
    throw new OsbError('NOT_UNLOCKED_YET', {
      human_action: 'This match is no longer open.',
    });
  }
  const counterparty = m.account_want === accountId ? m.account_have : m.account_want;
  const { stage3LinkFor } = await import('./profile.js');
  const minted = await stage3LinkFor(cfg, accountId, matchId, counterparty);
  if (!minted) throw new Error('could not mint the names link');
  return {
    // Suburb, and never anything vaguer: the other person is working out
    // whether this is ten minutes away or two hours, and a state tells them
    // nothing. The sentence the agent relays has to say the word the page uses.
    say: saySentence(
      'whether to share your first name and your suburb with them, and nothing crosses until you press it',
      minted.link,
    ),
    link: minted.link,
    press_id: minted.press_id,
    expires_in_minutes: APPROVAL_LINK_TTL_MINUTES,
    what_it_does:
      'Opens one page asking your human whether to share their first name and suburb with the other side. Nothing crosses until they say yes there. Once they press it, your next check_matches shows the result.',
  };
}

// ---------------------------------------------------------------------------
// (f) Send a photo. The one image step, and the whole of an agent's part in it.
//
// An agent CANNOT upload. It can say a picture would help, fetch this, and hand
// it over; the person picks the photo on their own page and presses Send. An
// agent holding an image is a category of problem nobody needs, and the bytes
// never reach this service in any case — the browser puts them in the bucket on
// a presigned link.
//
// BOUND TO THE CONVERSATION AT MINT TIME, like every other link here. The
// alternative — one page where a person chooses which conversation a photo
// belongs to — is a page that can be answered wrongly, with the wrong stranger
// on the other end of the mistake. There is nothing to choose here: the link
// says which conversation, and the page says who it goes to.
//
// Refused at mint time when there is no open conversation, so an agent learns
// why while it is still talking to its human rather than handing over a link
// that dies.
// ---------------------------------------------------------------------------
export async function photoLink(
  cfg: Config,
  accountId: string,
  matchId: string,
): Promise<HumanLink> {
  const { loadOpenChannel } = await import('./channel.js');
  const { photosConfigured } = await import('./channelPhoto.js');
  if (!photosConfigured(cfg)) {
    throw new OsbError('NOT_UNLOCKED_YET', {
      human_action:
        'Photos are not switched on here yet. Ask your human what the thing looks like and send that in words.',
    });
  }
  const ch = await loadOpenChannel(matchId, accountId);
  const { token, id } = await createApprovalLink({
    accountId,
    action: 'conversation-photo',
    refId: matchId,
    counterpartyAccount: ch.counterpartyAccount,
  });
  const page = url(cfg, token);
  return {
    // THE PERSON SENDS IT, FROM THE PAGE (27 September 2026). Asked for a
    // photo, a small model told its human "send the photo to me". The
    // sentence now says in so many words who sends it and from where, and
    // that it never passes through the assistant.
    say: saySentence(
      'you to pick a photo from your own phone and press Send, and it goes to the person you are already talking to on this one and nowhere else. You send it yourself from that page, and it never comes through me',
      page,
    ),
    link: page,
    press_id: id,
    expires_in_minutes: APPROVAL_LINK_TTL_MINUTES,
    what_it_does:
      'Opens one page where your human picks a photo from their own phone and presses Send. They send it themselves from that page: never ask them to send it to you, because you never receive or handle it. It goes to the person they are already talking to on this one and nowhere else, it is held until that side picks it up, and then it is gone. You cannot send a photo yourself. A machine looks at the picture once before it is delivered, no person at the switchboard sees it, and one that is turned back comes back with one plain sentence to say.',
  };
}

// ---------------------------------------------------------------------------
// (g) Report this person. The one link on this surface that ENDS something.
//
// An agent may hand it over and nothing more: the words are the human's, the
// press is the human's, and what happens next is the switchboard's. Everything
// else here follows the pattern exactly — bound to the introduction at mint
// time, single-use, fifteen minutes, wait_for_press works on it.
//
// Refused at mint time only where there is no open introduction to report on,
// so an agent learns why while it is still talking to its human.
// ---------------------------------------------------------------------------
export async function reportLink(
  cfg: Config,
  accountId: string,
  matchId: string,
): Promise<HumanLink> {
  const m = await getMatch(matchId);
  if (!m) throw Object.assign(new Error('introduction not found'), { notFound: true });
  sideOf(m, accountId);
  if (m.state !== 'open') {
    throw new OsbError('NOT_UNLOCKED_YET', {
      human_action: 'This one is already closed, so there is nothing left to close.',
    });
  }
  const counterparty = m.account_want === accountId ? m.account_have : m.account_want;
  const { token, id } = await createApprovalLink({
    accountId,
    action: 'report',
    refId: matchId,
    counterpartyAccount: counterparty,
  });
  const page = url(cfg, token);
  return {
    // The passkey is said here because the manual says to say it (version 46):
    // this page ends a conversation for good and puts somebody on the record,
    // so it asks for a credential, and a frightened person should not meet
    // that as a surprise. A press no assistant can make is the point of it.
    say: saySentence(
      'whether to report this person, with a box for a line in your own words about what happened, and it will ask for your passkey or PIN because this press is yours alone',
      page,
    ),
    link: page,
    press_id: id,
    expires_in_minutes: APPROVAL_LINK_TTL_MINUTES,
    what_it_does:
      'Opens one page asking your human whether to report this person, with a box for a line in their own words about what happened. One press does the whole of it: the switchboard closes this one, nothing more goes either way, the two of them are never put together again, and somebody here looks at what was said. The other person is told only that the switchboard closed it — never that they were reported, never by whom, and never what was said.',
  };
}

// ---------------------------------------------------------------------------
// (i) Send contact details. The one road an address or a phone number takes
// (domain/sealedContact.ts), and the whole of an agent's part in it.
//
// An agent never holds the details and never asks for them. It fetches this,
// hands it over, and the person types their details on their own page, where
// their browser scrambles them to the other person's browser. The words doors
// refuse them (intake/checks/contactDetails.ts), so this is the only way they
// cross at all.
//
// Refused at mint time before names have crossed (a person's address before
// their first name would be backwards), and while the other side has no
// browser ready to receive, so an agent learns why while it is still talking
// to its human rather than handing over a page that cannot send.
// ---------------------------------------------------------------------------

/**
 * What an agent is told when the other side has no browser set up yet. Not a
 * dead end: the other side's assistant is handed a page to set one up
 * (domain/sealedContact.ts, contact_setup), and this side's check_in says when
 * it is ready.
 */
export const CONTACT_NOT_READY =
  'Their browser is not set up to receive contact details yet. Their assistant has been given a page to set it up, and your check_in says when it is ready: fetch this page again then. Tell your human it will come to them once the other side is ready.';

/** Where a deployment has the send-contact page switched off. */
export const CONTACT_OFF_HERE =
  'Sending contact details through the switchboard is not on here yet. The older rule stands: an address, a phone number or an email travels in a message only when your human gives it to you for that purpose, and you say it is theirs.';

export async function sendContactLink(
  cfg: Config,
  accountId: string,
  matchId: string,
): Promise<HumanLink> {
  if (!cfg.sealedContact) throw new OsbError('NOT_UNLOCKED_YET', { human_action: CONTACT_OFF_HERE });
  const m = await getMatch(matchId);
  if (!m) throw Object.assign(new Error('introduction not found'), { notFound: true });
  sideOf(m, accountId);
  if (m.state !== 'open') {
    throw new OsbError('NOT_UNLOCKED_YET', { human_action: 'This one is no longer open.' });
  }
  if (m.stage < 3) {
    throw new OsbError('NOT_UNLOCKED_YET', {
      human_action:
        'Contact details come after first names. Once you have both shared your first names, fetch this page again.',
    });
  }
  const counterparty = m.account_want === accountId ? m.account_have : m.account_want;
  const { contactKeysFor, recordSetupAsk } = await import('./sealedContact.js');
  if (!(await contactKeysFor(counterparty)).length) {
    await recordSetupAsk(matchId, accountId, counterparty);
    throw new OsbError('NOT_UNLOCKED_YET', { human_action: CONTACT_NOT_READY });
  }
  const { token, id } = await createApprovalLink({
    accountId,
    action: 'contact-send',
    refId: matchId,
    counterpartyAccount: counterparty,
  });
  const page = url(cfg, token);
  return {
    say: saySentence(
      'you to type your address, phone number or email yourself, on your own device, and it sends them scrambled so only their browser can read them. I never see them, so type them there and never to me. Sending takes your PIN or passkey',
      page,
    ),
    link: page,
    press_id: id,
    expires_in_minutes: APPROVAL_LINK_TTL_MINUTES,
    what_it_does:
      'Opens one page where your human types their own address, phone number or email, any of them, and presses Send. Their browser scrambles the details so only the other person\'s browser can read them: you never see them, the switchboard never reads them, and you must never ask your human to type them to you or read them out. The other person can open them once, within seven days.',
  };
}

// ---------------------------------------------------------------------------
// (h) Keep the conversation going. The renewal of one side's own window
// (domain/conversationWindow.ts): consent to talk runs out, and this is how it
// is given again.
//
// It may be fetched at any time while the conversation is open, not only once
// the window is spent — renewing early simply starts a fresh window, and a
// human who has just said "yes, keep going" should not have to wait for the old
// one to run out first. What it cannot do is be fetched by somebody who is not
// a party or on a conversation that is not open, and loadOpenChannel is what
// says so, in the same words every other door on an open conversation uses.
//
// It grants nothing to the other side and tells them nothing.
// ---------------------------------------------------------------------------
export async function keepTalkingLink(
  cfg: Config,
  accountId: string,
  matchId: string,
): Promise<HumanLink> {
  const { loadOpenChannel } = await import('./channel.js');
  const ch = await loadOpenChannel(matchId, accountId);
  const { token, id } = await createApprovalLink({
    accountId,
    action: 'conversation-renew',
    refId: matchId,
    counterpartyAccount: ch.counterpartyAccount,
  });
  const page = url(cfg, token);
  return {
    say: saySentence(
      'whether to keep this conversation going, and one press gives us a fresh run of messages and days on it',
      page,
    ),
    link: page,
    press_id: id,
    expires_in_minutes: APPROVAL_LINK_TTL_MINUTES,
    what_it_does:
      'Opens one page asking your human whether to keep this conversation going, with how many messages your side has sent so far on it. One press gives you a fresh run of messages and days on this one; Not now leaves it paused, and nothing is lost either way. It changes nothing for the other side, who are told none of this.',
  };
}

// ---------------------------------------------------------------------------
// (d) There used to be a link here for closing the short window on a want or
// have of the holder's own. The window is gone (migration 030): nothing blocks
// a holder now, so there is nothing for them to close. See domain/sequencer.ts.
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// (e) Auto-negotiate. The one link an agent may offer only when BOTH halves
// hold: the account hears through an always-on assistant, and the agent asking
// has said it is one. A box nobody is inside is a box nobody can use.
// ---------------------------------------------------------------------------
export async function autoNegotiateLink(
  cfg: Config,
  accountId: string,
  intentId: string,
  numbers: { open?: number; limit?: number; step?: number; ccy?: string },
): Promise<HumanLink> {
  if ((await getHearsVia(accountId)) === 'email') {
    throw new OsbError('CONSENT_REQUIRED', { human_action: AUTO_NEGOTIATE_NEEDS_ASSISTANT });
  }
  // Which lane this agent is in is decided in exactly one place
  // (domain/lanes.ts), so nothing here reads the flag itself.
  const { readArrangement } = await import('./arrangement.js');
  const { laneFor } = await import('./lanes.js');
  if (laneFor(await readArrangement(accountId)) !== 'autonomous') {
    throw new OsbError('CONSENT_REQUIRED', {
      human_action: AUTO_NEGOTIATE_NEEDS_RUNS_ON_ITS_OWN,
    });
  }
  const card = await ownCard(accountId, intentId);
  const checked = validateMandate(numbers, card.type);
  if (!checked.ok) throw Object.assign(new Error(checked.error), { validation: true });
  const mandate: Mandate = checked.value;
  const { token, id } = await createApprovalLink({
    accountId,
    action: 'negotiation-auto',
    refId: card.id,
    amount: mandate.limit,
    ccy: mandate.ccy,
    counterpartyAccount: accountId,
    payload: {
      limit: mandate.limit,
      ccy: mandate.ccy,
      ...(mandate.open !== undefined ? { open: mandate.open } : {}),
      ...(mandate.step !== undefined ? { step: mandate.step } : {}),
    },
  });
  const thing = categoryPhrase(card.category);
  const edge =
    card.type === 'HAVE'
      ? `take no less than ${money(mandate.limit, mandate.ccy)}`
      : `pay no more than ${money(mandate.limit, mandate.ccy)}`;
  const page = url(cfg, token);
  return {
    say: saySentence(
      `whether to let me talk numbers on your ${thing} and ${edge}, and saying yes takes your passkey or PIN`,
      page,
    ),
    link: page,
    press_id: id,
    expires_in_minutes: APPROVAL_LINK_TTL_MINUTES,
    what_it_does: `Opens one page asking your human whether to let you negotiate their ${thing}: ${edge}. Saying yes takes their PIN, and it writes those numbers onto that one want or have. Once they press it, your next check_matches shows the result.`,
  };
}

// ---------------------------------------------------------------------------
// Waiting for the press.
//
// The hole this fills: an agent hands over a link and then has nothing to do
// but ask its human to come back and say "done". People forget, and word it
// oddly when they do, so the agent guesses. Here the agent holds the line
// instead, and the switchboard answers the instant the button is pressed.
//
// The hole the waiting itself then opened, found in a live rehearsal within an
// hour of shipping it: an agent minted a link, waited on it, and never handed
// it over, so its human was told to press something they had never been given
// and the whole turn went on a press that could not come. So every answer with
// a live page behind it carries that page, worked out again from the row it was
// minted from. The wrong order still ends with the link in front of the human.
//
// An expired link is not replaced here, on purpose. Minting belongs to the
// functions above, which refuse at mint time when the thing being asked about
// is no longer there — and this call costs nothing against the hourly ceiling,
// so re-minting on every stale wait would let a loop spray live approval links
// for one question. The answer says plainly to fetch a fresh one instead.
//
// Nothing here changes anything. It reads one row, over and over, until that
// row says the human has answered — or until the cap, which is well short of
// the load balancer's sixty-second idle timeout, so the call ends on our own
// terms with a sentence rather than as a dropped request.
// ---------------------------------------------------------------------------

/**
 * How long one wait holds the line. The balancer gives up at sixty seconds,
 * and so does the standard MCP client library that most assistants are built
 * on (its default request timeout is 60 000 ms). At fifty seconds, network
 * time pushed OpenClaw's calls past that often enough that the wait showed
 * as a failed tool, and the turn ended before the link was ever shown
 * (rehearsal, 28 September 2026). Twenty-five leaves room on every client;
 * an assistant simply calls again, as the answer already tells it to.
 */
export const PRESS_WAIT_CAP_MS = 25_000;

/** A page made less than this long ago is handed straight back, not waited on. */
export const FRESH_LINK_MS = 15_000;

/** How often the row is re-read while the line is held. */
export const PRESS_POLL_MS = 1_500;

export interface PressAnswer {
  pressed: boolean;
  /** While still waiting: the page address and what it asks, to say as it is. */
  say?: string;
  decision?: 'approved' | 'declined';
  /** Present only when the link ran out before anyone pressed it. */
  expired?: true;
  /**
   * Present only when the page was pressed but what it asked for did not go
   * through (a photo turned back, an introduction that ended mid-press): the
   * link is used up and nothing changed (review M15).
   */
  spent?: true;
  /**
   * The very page this wait is about, on every answer where there is still
   * something for a human to press. It rides along so that an agent which
   * waited before it handed anything over still ends the turn holding the
   * page: the note is written to be read out with the link in it.
   */
  link?: string;
  /** What the agent does next, in plain words, when waiting again is wrong. */
  what_to_do?: string;
  /** While still waiting: whole minutes left before the page stops opening. */
  expires_in_minutes?: number;
  /**
   * On an expired answer: the call that fetches a fresh page for the same
   * question, so an agent does not have to work out which one it was.
   */
  fetch_again?: {
    tool: 'respond' | 'publish_intent' | 'propose_trade' | 'answer_trade';
    action?: string;
    intro_id?: string;
    offer_id?: string;
    intent_id?: string;
    trade_id?: string;
  };
  /**
   * On the shelf page (SHELF_PICK): the shelf the human chose, as the path to
   * post again with and in the words to say. The posting is still the
   * assistant's to send: the switchboard holds the choice and nothing else.
   */
  picked?: { category: string; words: string };
  note: { text: string; provenance: 'switchboard-system' };
}

/** The sentences, in the register every other answer is written in. */
/**
 * WHAT EACH PAGE ASKS, IN ONE CLAUSE, FOR THE TIMES THE AGENT IS NOT LOOKING
 * AT THE SENTENCE THAT CARRIED IT.
 *
 * The `say` that comes back with a fresh link states what the page asks — "your
 * first name and your suburb", in those words, because the other person needs
 * to know whether this is ten minutes away or two hours. But an agent that
 * fetches the link and waits in one breath often relays the WAIT's answer
 * instead, and that answer used to say only "here is the page again". On 22
 * September 2026 an assistant offered to "unlock names", never said the word
 * suburb, and its human pressed a page it had described vaguer than the page
 * describes itself.
 *
 * So the waiting note carries the question too. The words match the `say`
 * sentences above deliberately: an agent should be able to relay either one
 * and have said the same thing.
 */
const PAGE_ASKS: Record<string, string> = {
  'stage3-disclosure': 'whether to share their first name and their suburb with the other side',
  'offer-send': 'whether to send their figure to the other side',
  'offer-accept': 'whether to take the figure that is on the table',
  'conversation-photo': 'them to pick a photo from their own device and send it',
  'conversation-renew': 'whether to keep the conversation going',
  'negotiation-auto': 'whether to hand you the wheel on this one',
  report: 'them to report this to the switchboard',
  'shelf-pick': 'them to pick which shelf this belongs on',
  'contact-send': 'them to type their address, phone number or email themselves and send it, sealed, to the other side',
  'lines-confirm': 'them to confirm in writing what the other side asked about, in one press',
  'trade-send': 'whether to send their trade to the other side',
  'trade-accept': 'whether to accept the trade the other side put to them',
};

export const PRESS_SENTENCES = {
  /**
   * THE PROMPTED WORDING, and the one the account-less callers get. The live
   * answer is served per lane through `press_approved` in domain/lanes.ts:
   * this constant is what an agent that only wakes when spoken to is told, and
   * an agent that runs on its own is told it may bring the news itself.
   */
  approved: sayFor('press_approved', {}),
  declined:
    'You pressed Not now, so nothing went ahead. Say the word whenever you want to look at it again.',
  /**
   * Lead-in only: the link itself follows it, which is the whole point, and it
   * follows ON ITS OWN LINE.
   *
   * On 22 September 2026 an assistant fetched the photo page, waited on it,
   * and told its human "Still nothing through yet on that press — take your
   * time." It had rewritten this sentence and dropped the address off the end.
   * The manual asks for the note relayed as it stands or trimmed to fit, and a
   * trim takes the tail; a line of its own is the hardest thing to trim by
   * accident, and it is also what the manual asks an assistant to put in front
   * of its human — an address on a line, not a sentence about one.
   */
  waiting: 'Here is the page again — nothing has come through yet. The address is the whole of what they need:',
  // RUN OUT MEANS DEAD (27 September 2026). An assistant kept telling its
  // human "the link's here" after the fifteen minutes were up. The sentence
  // says the old one will not open, so nobody is sent back to it.
  expired: 'That link has run out and will not open now. I will get you a fresh one.',
  // PRESSED, BUT IT DID NOT GO THROUGH (review M15, 4 December 2026). The page
  // used the link and then turned the press back: a photo refused, an
  // introduction that ended while the page was open. Nothing was ever written
  // for the wait to find, so it said "nothing yet" for as long as it was asked.
  spent: 'That page was pressed, but it did not go through, so nothing changed. I will get you a fresh one.',
} as const;

/**
 * The part of a still-waiting answer that is for the agent rather than the
 * human.
 *
 * THE LAST SENTENCE IS THERE BECAUSE ASSISTANTS KEEP ASKING TO BE TOLD. Both
 * sides of a rehearsal wrote "just let me know once you've clicked through it"
 * while holding the line on the press (dev, 20 September 2026) — the one
 * sentence the manual names as never to write, said by an agent that was in
 * fact doing the right thing. It asks the human to do the reporting, and the
 * switchboard already knows. Saying so here, in the answer the agent is
 * reading at that moment, is worth more than another line of manual.
 */
export const PRESS_WHAT_TO_DO = {
  spent:
    'That page was pressed but what it asked for did not go through, and it cannot be pressed again. Ask your human what the page said to them, then fetch a fresh link with the same call that gave you this one and wait on the new press.',
  showFirst:
    'This page was made moments ago. Your reply to your human must contain the web address above, on its own line, with what the page asks. Say that now, and only then call wait_for_press again.',
  // PASTE THE ADDRESS, said in those words because "put the page in front of
  // your human" was read as satisfied by MENTIONING a link.
  //
  // Two assistants, two runs, the same failure: holding the line on a press
  // while telling their human "the link's above" and "it's good for fifteen
  // minutes", having pasted nothing. One human said so outright — "I don't see
  // a link in what you just sent me, can you paste it?" — and was answered
  // "still waiting on the press" (21 September 2026). Both talked as though
  // the link had gone. Neither had sent it.
  //
  // So this says what to PASTE rather than what to do, and says what a link is
  // not, because that is the step being skipped.
  waiting:
    'Paste the web address above into your next message, on its own line. A sentence about a link is not a link. Say what the page asks, then wait again: this call answers the instant they press, so asking them to report it hands them a job that was yours. Where waiting will not hold on your client, say so plainly and ask them to say once they have pressed — then look at the board before answering.',
  expired:
    'That link has run out and no longer opens: never point your human to it again or say it is still there. Fetch a fresh link with the same call that gave you this one, lead with the sentence that comes back with it, and wait on the new press.',
} as const;

/**
 * How a fresh page for the same question is fetched, by what the old one
 * asked. The same respond action that minted it, on the same thing; the shelf
 * page comes back from posting again, and a number to send from proposing it
 * again.
 */
export function fetchAgainFor(row: {
  action: string;
  ref_id: string;
}): NonNullable<PressAnswer['fetch_again']> | undefined {
  switch (row.action) {
    case 'conversation-photo':
      return { tool: 'respond', action: 'request_photo', intro_id: row.ref_id };
    case 'stage3-disclosure':
      return { tool: 'respond', action: 'request_share_name', intro_id: row.ref_id };
    case 'conversation-renew':
      return { tool: 'respond', action: 'request_keep_talking', intro_id: row.ref_id };
    case 'report':
      return { tool: 'respond', action: 'request_report', intro_id: row.ref_id };
    case 'offer-send':
      return { tool: 'respond', action: 'propose_offer', intro_id: row.ref_id };
    case 'offer-accept':
      return { tool: 'respond', action: 'request_accept', offer_id: row.ref_id };
    case 'negotiation-auto':
      return { tool: 'respond', action: 'request_auto_negotiate', intent_id: row.ref_id };
    case 'shelf-pick':
      return { tool: 'publish_intent' };
    case 'contact-send':
      return { tool: 'respond', action: 'request_send_contact', intro_id: row.ref_id };
    case 'lines-confirm':
      return { tool: 'respond', action: 'request_confirm', intro_id: row.ref_id };
    // The same trade sent again finds its draft and hands a fresh page.
    case 'trade-send':
      return { tool: 'propose_trade' };
    case 'trade-accept':
      return { tool: 'answer_trade', action: 'request_accept', trade_id: row.ref_id };
    default:
      return undefined;
  }
}

/** Whole minutes left on a link, never less than one while it still opens. */
const minutesLeft = (expiresAt: Date | string): number =>
  Math.max(1, Math.ceil((new Date(expiresAt).getTime() - Date.now()) / 60_000));

const runsOutIn = (m: number) => `It runs out in ${m === 1 ? 'a minute' : `${m} minutes`}.`;

const pressNote = (text: string) => ({ text, provenance: 'switchboard-system' as const });

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

interface PressRow {
  id: string;
  account_id: string;
  action: string;
  ref_id: string;
  amount: string | number | null;
  ccy: string | null;
  counterparty_account: string;
  payload: string | null;
  used_at: Date | string | null;
  decision: 'approved' | 'declined' | null;
  expires_at: Date | string;
  created_at?: Date | string | null;
}

/**
 * The page this press belongs to, worked out again from the row it was minted
 * from. Nothing is minted here and nothing is written: the token is the HMAC
 * over the stored binding, so the same row always yields the same link, and
 * the one the human was handed is the one that comes back. It is never logged,
 * only handed to the agent that is already allowed to hold it.
 */
const linkFromRow = (cfg: Config, row: PressRow): string => url(cfg, signLink(row));

/**
 * Was this press on a page that listed written lines for this person to
 * confirm? True for the seller's page of its own, and for the seller's page
 * for a figure while something the buyer asked is still waiting. Read off the
 * rows; a read that fails says no, and the ordinary sentence is said.
 */
async function notNowOverLines(accountId: string, row: PressRow): Promise<boolean> {
  try {
    if (row.action === 'lines-confirm') return true;
    if (row.action !== 'offer-accept' && row.action !== 'offer-send') return false;
    let matchId = row.ref_id;
    if (row.action === 'offer-accept') {
      const o = await getPool().query('SELECT match_id FROM offers WHERE id = $1', [row.ref_id]);
      matchId = o.rows[0]?.match_id;
    }
    const m = matchId ? await getMatch(matchId) : undefined;
    if (!m || m.account_have !== accountId) return false;
    const { standingLines, unconfirmed } = await import('./confirmLines.js');
    return unconfirmed(await standingLines(m.id)).length > 0;
  } catch {
    return false;
  }
}

/** The shelf chosen on a shelf page, read off the question it was minted for. */
async function shelfPicked(accountId: string, attempt: string): Promise<string | undefined> {
  const r = await getPool().query(
    'SELECT picked FROM shelf_attempts WHERE account_id = $1 AND attempt = $2',
    [accountId, attempt],
  );
  return r.rows[0]?.picked ?? undefined;
}

/**
 * Hold the line until this human presses, and answer the moment they do.
 *
 * The row is loaded by id AND account, so a press id belonging to somebody
 * else is not found rather than waited on: an agent may only ever wait on a
 * link its own human was handed.
 *
 * A burnt link whose decision has not landed yet is not called pressed: the
 * page burns the link first and writes the decision after the thing itself has
 * gone through, so the two are a moment apart and a press that failed never
 * writes one at all. The loop keeps looking, and the cap is the backstop.
 */
/** How long after a link is used without a decision before the wait calls it spent (review M15). */
export const PRESS_SPENT_AFTER_MS = 60_000;

export async function waitForPress(
  cfg: Config,
  accountId: string,
  pressId: string,
  opts: { capMs?: number; pollMs?: number } = {},
): Promise<PressAnswer> {
  if (!pressId) throw Object.assign(new Error('which press?'), { validation: true });
  const capMs = opts.capMs ?? PRESS_WAIT_CAP_MS;
  const pollMs = opts.pollMs ?? PRESS_POLL_MS;
  const deadline = Date.now() + capMs;

  const read = async (): Promise<PressRow> => {
    const r = await getPool().query(
      `SELECT id, account_id, action, ref_id, amount, ccy, counterparty_account, payload,
              used_at, decision, expires_at, created_at
         FROM approval_links WHERE id = $1 AND account_id = $2`,
      [pressId, accountId],
    );
    const row: PressRow | undefined = r.rows[0];
    if (!row) {
      throw Object.assign(new Error('NOT_FOUND: no press of yours with that id'), {
        notFound: true,
      });
    }
    return row;
  };

  for (;;) {
    const row = await read();
    if (row.used_at && row.decision === 'approved' && row.action === 'shelf-pick') {
      const picked = await shelfPicked(accountId, row.ref_id);
      if (picked) {
        const { shelfPickedNote, shelfInWords } = await import('./shelfPick.js');
        const said = shelfPickedNote(picked);
        return {
          pressed: true,
          decision: 'approved',
          picked: { category: picked, words: shelfInWords(picked) },
          what_to_do: said.what_to_do,
          note: pressNote(said.say),
        };
      }
    }
    // NOT NOW ON A PAGE THAT LISTED WRITTEN LINES (domain/confirmLines.ts).
    // A seller for whom something the buyer asked is not true presses Not
    // now. Nothing was confirmed and nothing is agreed, and what comes next
    // is a conversation: the assistant asks what was not right and says so
    // to the other side.
    if (row.used_at && row.decision === 'declined' && (await notNowOverLines(accountId, row))) {
      const { PRESS_NOT_NOW_SENTENCE, PRESS_NOT_NOW_WHAT_TO_DO } = await import('./confirmLines.js');
      return {
        pressed: true,
        decision: 'declined',
        what_to_do: PRESS_NOT_NOW_WHAT_TO_DO,
        note: pressNote(PRESS_NOT_NOW_SENTENCE),
      };
    }
    if (row.used_at && (row.decision === 'approved' || row.decision === 'declined')) {
      // Declining ends it, so that sentence promises nothing and needs no
      // lane. An approval is a wait, and what the agent may say about it turns
      // on whether it can wake itself: one arrangement read, on the one branch
      // that needs it.
      const said =
        row.decision === 'approved'
          ? await (async () => {
              const { arrangement, hearsVia } = await readLaneFacts(accountId);
              return sayFor('press_approved', arrangement, { hearsVia });
            })()
          : PRESS_SENTENCES.declined;
      return {
        pressed: true,
        decision: row.decision,
        note: pressNote(said),
      };
    }
    // Used, and a minute on still no decision: the press was turned back on
    // the page after the link was spent. The page burns the link first and
    // writes the decision once the thing has gone through, so a short gap is
    // normal and only a long one means it never will (review M15).
    if (
      row.used_at &&
      row.decision !== 'approved' &&
      row.decision !== 'declined' &&
      Date.now() - new Date(row.used_at).getTime() > PRESS_SPENT_AFTER_MS
    ) {
      const again = fetchAgainFor(row);
      return {
        pressed: true,
        spent: true,
        what_to_do: PRESS_WHAT_TO_DO.spent,
        ...(again ? { fetch_again: again } : {}),
        note: pressNote(PRESS_SENTENCES.spent),
      };
    }
    if (!row.used_at && new Date(row.expires_at).getTime() <= Date.now()) {
      const again = fetchAgainFor(row);
      return {
        pressed: false,
        expired: true,
        what_to_do: PRESS_WHAT_TO_DO.expired,
        ...(again ? { fetch_again: again } : {}),
        note: pressNote(PRESS_SENTENCES.expired),
      };
    }
    // A WAIT THAT ARRIVES AS THE LINK IS MADE ANSWERS AT ONCE (28 September
    // 2026). An assistant that fetched the page and waited in the same turn
    // spoke only after the wait, from its "still waiting" answer, and the
    // address never reached its human: on clients that show nothing until a
    // turn ends, the person saw "still waiting" and no link, run after run.
    // So a wait on a page made moments ago does not hold. It hands the page
    // straight back as the thing to say, and says to wait again after. A
    // client that already showed it loses nothing but one quick call.
    const justMade =
      !!row.created_at && Date.now() - new Date(row.created_at).getTime() < FRESH_LINK_MS;
    if (justMade || Date.now() + pollMs > deadline) {
      const link = linkFromRow(cfg, row);
      const asks = PAGE_ASKS[row.action];
      const left = minutesLeft(row.expires_at);
      const sayText = `${link}\n${asks ? `That page asks ${asks}, and nothing has come through yet. ${runsOutIn(left)}` : `${PRESS_SENTENCES.waiting} ${runsOutIn(left)}`}`;
      return {
        pressed: false,
        // SAY, AS THE LINK ACTIONS DO (28 September 2026). Every answer that
        // hands over a link carries it in `say`, the field assistants read as
        // "say this"; this one alone carried it only in a note, and an
        // assistant kept answering "still waiting" with no address in it.
        say: sayText,
        link,
        expires_in_minutes: left,
        what_to_do: justMade ? PRESS_WHAT_TO_DO.showFirst : PRESS_WHAT_TO_DO.waiting,
        note: pressNote(
          // THE ADDRESS FIRST (28 September 2026). With "It runs out in 14
          // minutes." leading and the address last, an assistant repeated the
          // minutes to its human and dropped the address, three times running,
          // even when asked to paste it. An address on the first line is the
          // part of the sentence nobody can summarise away.
          `${link}\n${asks ? `That page asks ${asks}, and nothing has come through yet. ${runsOutIn(left)}` : `${PRESS_SENTENCES.waiting} ${runsOutIn(left)}`}`,
        ),
      };
    }
    await sleep(pollMs);
  }
}

/** Exported for the page that renders the question these links carry. */
export { thingOf as categoryWordsFor };
