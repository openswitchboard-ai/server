/**
 * The patch-through transport: what travels on a stage-4 channel.
 *
 * The switchboard's job here is carrying. A message handed to it is encrypted
 * under a key belonging to that channel and held until the agent it is
 * addressed to collects it; collecting it is what deletes it, so once a batch
 * has been handed over the switchboard no longer holds it. Anything left
 * uncollected is deleted by the sweep 14 days after it was sent.
 *
 * WHAT READS A MESSAGE ON ITS WAY (rewritten 4 December 2026, review W1: this
 * header used to say no model reads a conversation, which stopped being true
 * when the intake pipe came in). Before it is encrypted for the channel, every
 * message goes through the one intake pipe every other thing a person hands
 * over goes through (intake/pipe.ts, docs/trust-and-safety.md):
 *  - a money figure in the words is refused outright (domain/moneyInWords.ts),
 *    and so is a phone number or an address (domain/contactInWords.ts);
 *  - a model reads the words for grooming, threats and scams
 *    (intake/checks/messageSafety.ts). A flag opens a safety review and the
 *    message is still carried;
 *  - what passed is written to the safety ledger (safety/ledger.ts), sealed
 *    to the safety key, which the server can write and cannot read, and is
 *    deleted after thirty days unless a review preserves it.
 * A message body never reaches the WORM consent log, the service's own logs or
 * any aggregate. Beyond that, the step is kept safe by its structure: only the
 * two accounts of an open stage-4 match can reach a channel, a message is
 * capped at 4000 characters, each side gets 60 an hour, and every message
 * handed to an agent arrives labelled as the other side's words for that agent
 * to show its human rather than to act on.
 *
 * A PHOTO crosses here too, and only here (domain/channelPhoto.ts). The
 * sending human's own browser puts the bytes in a bucket on a presigned link,
 * and the other side's agent is handed a short-lived link to them when it
 * collects. At the send press the service re-encodes them without their hidden
 * details and has them screened by machine; the line beside a photo is read
 * the way a message is. A photo that is refused for sexual content or matches
 * a known abuse image is moved to a quarantine prefix as evidence
 * (safety/photoQuarantine.ts). Everything else is held until collected,
 * collected once, and then gone. No agent can upload one.
 *
 * Delivery is therefore AT-MOST-ONCE, and that is stated plainly rather than
 * papered over. The rows are deleted in the same transaction that reads them,
 * so a failure while building the reply leaves them alone, but an agent that
 * dies between the switchboard's commit and its own handling of the reply has
 * lost that batch and there is nowhere to fetch it from again. TOOLS.md says
 * so, and the agent guidance tells an agent to relay a message the moment it
 * collects one.
 */
import { WRAP_UP_WHAT_TO_DO, dealAgreedWhatToDo } from './matches.js';
import { getPool } from '../db.js';
import { decryptForChannel, encryptForChannel, generateChannelKey } from '../crypto.js';
import {
  getMatch,
  ownCardId,
  readerSide,
  sbNote,
  sideOf,
  takenDownSentence,
  type MatchRow,
} from './matches.js';
import { categoryPhrase } from './matchRules.js';
import { readLaneFacts, sayFor } from './lanes.js';
import { runIntake } from '../intake/pipe.js';
import { CONTACT_IN_WORDS_REASON, CONTACT_IN_WORDS_REFUSAL } from './contactInWords.js';
import { notifyChannelMessageWaiting, rearmChannelNudge } from './channelNotify.js';
import { OsbError, SCHEMA_VERSION, assertOutbound } from '../protocol.js';
import type { Config } from '../config.js';

/** A message is capped at the length the protocol's channelBody allows. */
export const MAX_MESSAGE_CHARS = 4000;
/** Messages one side may hand over on one channel within a clock hour. */
export const MAX_MESSAGES_PER_HOUR = 60;
/** How long an uncollected message waits before the sweep deletes it. */
export const MESSAGE_TTL_DAYS = 14;
/** Most messages handed over in a single collection. */
export const RECEIVE_BATCH = 50;

/**
 * Counts and ids only. A message body, an excerpt of one, or even its length
 * never appears in a log line — the unit suite reads these call sites and
 * fails the build if one grows a content field.
 */
function relayLog(event: string, fields: Record<string, string | number>): void {
  console.log(JSON.stringify({ event, ...fields }));
}

/**
 * The sentence a refused sender's agent reads. An address, a phone number or an
 * email in the words gets one fixed sentence short enough for an error's
 * human_action (300 characters); every other refusal keeps the check's own
 * sentence.
 */
export async function refusalWords(
  accountId: string,
  reasonCode: string | undefined,
  plain: string | undefined,
): Promise<string | undefined> {
  if (reasonCode !== CONTACT_IN_WORDS_REASON) return plain;
  return CONTACT_IN_WORDS_REFUSAL;
}

export interface OpenChannel {
  match: MatchRow;
  channelId: string;
  counterpartyAccount: string;
}

function channelLocked(human_action: string): OsbError {
  return new OsbError('NOT_UNLOCKED_YET', { human_action });
}

/**
 * Resolve the open channel a caller is a party to, or refuse.
 *
 * The gate is deliberately narrow: the match has to exist, the caller has to
 * be one of its two accounts, and the match has to be open and at stage 4 with
 * a channel on it. The state of the cards that introduced them is not part of
 * it. A withdrawn card closes the door to anyone new and files away the
 * introductions that never reached a conversation (matches.ts); one already
 * open stays open until it is archived, so two people arranging a handover are
 * never cut off because the thing was marked sold first (run 7, 12 September
 * 2026: the seller took the bike down and the buyer could not collect her
 * reply). A card that aged out is left alone for the same reason. Suspended
 * agent tokens stop a send earlier still, at the door.
 */
export async function loadOpenChannel(
  matchId: string,
  accountId: string,
): Promise<OpenChannel> {
  const m = await getMatch(matchId);
  if (!m) throw Object.assign(new Error('introduction not found'), { notFound: true });
  const side = sideOf(m, accountId); // throws notFound when the caller is not a party
  const counterparty = side === 'want' ? m.account_have : m.account_want;
  // DELIVERY, BOTH WAYS. Everything that carries a thing between two people on
  // an open conversation comes through here — sending, collecting, the photo
  // page's own link — so this is where suspension bites on the delivery side.
  // A suspended account is handed nothing and nothing is carried from it, and
  // it is the same check in both directions: a person who has been stopped does
  // not keep receiving what a stranger is still writing to them.
  const { SUSPENDED_WORDS, isSuspended } = await import('../safety/suspend.js');
  if ((await isSuspended(accountId)) || (await isSuspended(counterparty))) {
    throw new OsbError('SUSPENDED', { human_action: SUSPENDED_WORDS });
  }
  if (m.state !== 'open' || m.stage < 4 || !m.channel_id) {
    throw channelLocked(
      'This introduction has no open conversation yet. Both humans give the go-ahead first, and then open_conversation opens it.',
    );
  }
  return { match: m, channelId: m.channel_id, counterpartyAccount: counterparty };
}

/**
 * The channel's own data key, minted on first use if it is not there yet.
 *
 * openChannel mints one when it issues a channel id, so this normally reads a
 * key that already exists. The lazy path exists for channels opened before the
 * transport did. COALESCE settles a race between two first sends: both may
 * generate a candidate, and whichever lands first is the one both go on to
 * use.
 */
export async function ensureChannelKey(matchId: string, channelId: string): Promise<Buffer> {
  const r = await getPool().query('SELECT channel_key_enc FROM matches WHERE id = $1', [matchId]);
  const existing = r.rows[0]?.channel_key_enc as Buffer | null | undefined;
  if (existing) return existing;
  const candidate = await generateChannelKey(channelId);
  const w = await getPool().query(
    `UPDATE matches SET channel_key_enc = COALESCE(channel_key_enc, $2), updated_at = now()
     WHERE id = $1 RETURNING channel_key_enc`,
    [matchId, candidate],
  );
  return w.rows[0].channel_key_enc as Buffer;
}

/** Seconds left in the current clock hour. */
function secondsToNextHour(): number {
  const now = new Date();
  return Math.max(
    1,
    3600 - (now.getUTCMinutes() * 60 + now.getUTCSeconds()),
  );
}

/**
 * Hand a message to the switchboard for the other side to collect.
 *
 * The rate tally and the message row are written in one transaction, so a
 * refused write never spends an allowance and a spent allowance always has a
 * message behind it.
 */
export async function sendMessage(
  accountId: string,
  matchId: string,
  text: unknown,
  cfg?: Config,
): Promise<{
  conversation_id: string;
  message_id: string;
  sent_at: string;
  note?: { text: string; provenance: 'switchboard-system' };
}> {
  if (typeof text !== 'string' || text.trim().length === 0) {
    throw Object.assign(new Error('send_message requires text to carry'), { validation: ['text'] });
  }
  if (text.length > MAX_MESSAGE_CHARS) {
    throw Object.assign(
      new Error(
        `a message can be up to ${MAX_MESSAGE_CHARS} characters; this one is ${text.length}. Send it in parts.`,
      ),
      { validation: ['text'] },
    );
  }
  // WHO IS ASKING, AND MAY THEY, BEFORE ANYTHING IS SPENT ON THE WORDS
  // (2026-09-17 audit). This used to run after the intake pipe, which meant an
  // agent could aim send_message at an introduction its human was not party to
  // and still spend a Bedrock call, a ledger row and — where the classifier
  // flagged it — a safety_reviews row, all against a match it was about to be
  // thrown out of. Authorisation is the cheapest question here and it is now
  // the first one.
  const ch = await loadOpenChannel(matchId, accountId);
  // THE WINDOW THIS HUMAN'S LAST PRESS GRANTED, and it is spent before
  // anything else is (domain/conversationWindow.ts). Their go-ahead buys so
  // many messages from this side, or so many days, and when it is gone the
  // send stops here and the agent is told to ask them. The other side is told
  // nothing at all: their sends still deliver and still wait to be collected,
  // and this one can still collect them. A side with no row is one whose
  // opt-in predates the table, so it gets a window dated from that opt-in and
  // one more go before it is believed to be paused.
  const { openWindowFromOptIn, spendMessage, conversationPaused } = await import(
    './conversationWindow.js'
  );
  let window = await spendMessage(cfg, matchId, accountId);
  if (!window.spent) {
    await openWindowFromOptIn(matchId, accountId);
    window = await spendMessage(cfg, matchId, accountId);
  }
  if (!window.spent) throw conversationPaused();
  // And the per-channel allowance, also ahead of the model. THE SLOT IS SPENT
  // BY THE ATTEMPT, not by the delivery: it used to sit inside the write
  // transaction and roll back with it, so a refused message cost nothing and an
  // agent could send an unlimited number of refused messages through the
  // classifier. Paying for the attempt is the whole point of a rail like this.
  // Fixed window per clock hour; the DO UPDATE only fires below the cap, so no
  // row comes back once the allowance is spent.
  const rate = await getPool().query(
    `INSERT INTO channel_send_rate (channel_id, sender_account, window_start, n)
     VALUES ($1, $2, date_trunc('hour', now()), 1)
     ON CONFLICT (channel_id, sender_account, window_start)
     DO UPDATE SET n = channel_send_rate.n + 1
     WHERE channel_send_rate.n < $3
     RETURNING n`,
    [ch.channelId, accountId, MAX_MESSAGES_PER_HOUR],
  );
  if (!rate.rowCount) {
    throw new OsbError('QUOTA_EXCEEDED', { retry_after: secondsToNextHour() });
  }
  // The one pipe every person-to-person thing goes through (src/intake,
  // docs/trust-and-safety.md). At this door it is the money-figure rule: A
  // FIGURE NEVER TRAVELS IN THE WORDS (run 8, 13 September 2026 — see
  // domain/moneyInWords.ts). Refused here, before anything is stored or
  // encrypted, and the agent is told to send the number the one way that reads
  // its human's own limits first.
  const intake = await runIntake(cfg, {
    door: 'message',
    sender_account: accountId,
    recipient_account: ch.counterpartyAccount,
    match_id: matchId,
    text,
  });
  if (intake.outcome === 'refuse') {
    // A message refused here has already spent both the hourly slot and one of
    // the window's messages, for the same reason: the attempt is the thing
    // being paced, and an allowance that rolled back would let an agent send an
    // unlimited number of refused messages through the classifier.
    //
    // A refusal at this door is normally the money-figure rule, and it is the
    // human's to act on: CONSENT_REQUIRED, with the sentence to say. A
    // suspended account is a different answer entirely — there is nothing for
    // anybody to do about it — so it keeps its own code.
    if (intake.reason_code === 'SUSPENDED') {
      throw new OsbError('SUSPENDED', { human_action: intake.plain_words });
    }
    throw new OsbError('CONSENT_REQUIRED', {
      human_action: await refusalWords(accountId, intake.reason_code, intake.plain_words),
    });
  }
  const wrappedKey = await ensureChannelKey(matchId, ch.channelId);
  const bodyEnc = await encryptForChannel(ch.channelId, wrappedKey, text);

  const client = await getPool().connect();
  try {
    await client.query('BEGIN');
    const r = await client.query(
      `INSERT INTO channel_messages
         (channel_id, match_id, sender_account, recipient_account, body_enc, expires_at)
       VALUES ($1, $2, $3, $4, $5, now() + ($6 || ' days')::interval)
       RETURNING id, created_at`,
      [
        ch.channelId,
        matchId,
        accountId,
        ch.counterpartyAccount,
        bodyEnc,
        String(MESSAGE_TTL_DAYS),
      ],
    );
    await client.query('COMMIT');
    relayLog('channel-message-relayed', {
      channel_id: ch.channelId,
      direction: 'accepted',
      count: 1,
    });
    // Best-effort: nudge the recipient's human that a message is waiting, once
    // per unread state and no more than the floor allows (domain/channelNotify.
    // ts). It runs only after the message is safely committed, and it can never
    // fail the send — the helper swallows its own errors.
    if (cfg) {
      await notifyChannelMessageWaiting(cfg, {
        channelId: ch.channelId,
        matchId,
        recipientAccount: ch.counterpartyAccount,
      });
    }
    // Two people talking is the plainest movement there is, so the slot's
    // clock starts again from here (domain/sequencer.ts). Best-effort by
    // construction: the message is already committed.
    const { noteMovement } = await import('./sequencer.js');
    await noteMovement(matchId);
    // AND THE SENTENCE TO SAY, because this is the moment the promise gets
    // made. An assistant that has just sent something turns back to its human
    // and has to say what happens next; with ids and nothing else in the
    // answer it reaches for "I'll let you know when they reply", which an
    // assistant that wakes only when spoken to cannot keep. One run held nine
    // of those (22 September 2026). Best-effort and cheap: an unreadable row
    // is the prompted lane, which claims nothing.
    const facts = await readLaneFacts(accountId);
    return {
      conversation_id: ch.channelId,
      message_id: r.rows[0].id as string,
      sent_at: new Date(r.rows[0].created_at).toISOString(),
      note: sbNote(sayFor('message_sent', facts.arrangement, { hearsVia: facts.hearsVia })),
      ...(await wrapUpFor(matchId)),
    };
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    client.release();
  }
}

/**
 * The sentence that rides back with a collection.
 *
 * RUN 8 (13 September 2026) is why this exists. A human asked "anything back on
 * the bike?", their agent made one call — this one — and got `{ messages: [],
 * more_waiting: false }` back. It answered "nothing yet", and said it while 400
 * AUD from the other side was sitting on the table with an email already out
 * about it. The bare shape was an honest read of what it was handed.
 *
 * So the house rule lands here too: WHICHEVER DOOR AN AGENT OPENS, IT MUST
 * NEVER BE ABLE TO ANSWER "NOTHING" WHILE SOMETHING IS WAITING FOR THIS HUMAN.
 * An empty batch is only ever the answer about words; this sentence accounts
 * for everything else waiting on the same introduction.
 *
 * The order is the one fixed in checkMatches on the same day: something taken
 * down first, then a figure on the table, then the plain state. The figures
 * come from the same reader offerTable/offerTableNote the sweep uses, so there
 * is one wording of that sentence in the codebase and no second version of it
 * to drift. Cost: one read for the figures and the two for whether the thing
 * was taken down — nothing that grows with the size of the batch.
 *
 * The message bodies never reach this sentence. They are the other side's
 * words, they carry their own label, and they stay in `body` where an agent
 * reads them knowing whose they are.
 */
async function collectNote(
  ch: OpenChannel,
  accountId: string,
  collected: number,
  photos = 0,
): Promise<{ text: string; provenance: 'switchboard-system' }> {
  const m = ch.match;
  let takenDown: 'yours' | 'theirs' | undefined;
  let offerText: string | undefined;
  try {
    const { getCard } = await import('./cards.js');
    const own = await getCard(ownCardId(m, accountId));
    const theirs = await getCard(sideOf(m, accountId) === 'want' ? m.card_have : m.card_want);
    if (own?.lifecycle_state === 'WITHDRAWN') takenDown = 'yours';
    else if (theirs?.lifecycle_state === 'WITHDRAWN') takenDown = 'theirs';
    if (!takenDown) {
      const { offerTable, offerTableNote } = await import('./offers.js');
      const table = await offerTable(accountId, m.id);
      if (table.length) {
        offerText = offerTableNote(table, categoryPhrase(m.category), readerSide(m, accountId));
      }
    }
  } catch {
    // A sentence is a courtesy; a collected message is the thing that must not
    // be lost. If the extra reads fail the batch still goes back, with the
    // plain wording for what the caller actually holds.
  }
  const alsoWaiting = takenDown ? takenDownSentence(takenDown) : offerText;
  // A photo came through the same door as the words, so it is accounted for in
  // the same sentence: an agent that can only render text must still end up
  // handing its human the link, and one that never mentions it leaves a person
  // waiting on a picture that was already here.
  const pic =
    photos === 1
      ? 'A photo has come through as well — put the link in front of your human, or show them the picture if you can. The link is good for fifteen minutes and there is no second copy of it.'
      : photos > 1
        ? `${photos} photos have come through as well — put the links in front of your human, or show them the pictures if you can. They are good for fifteen minutes and there is no second copy of them.`
        : undefined;
  const extras = [pic, alsoWaiting].filter(Boolean).join(' ');
  if (!collected) {
    if (extras) {
      return sbNote(`${extras}${photos ? '' : ' No words have come through on this one.'}`.trim());
    }
    // Nothing waiting, so the only thing left to say is who brings the next
    // thing that arrives — which depends on which lane this agent is in, and
    // on whether the human behind it is written to at all. One cheap read of
    // the account's own row, and only on the empty answer; best-effort, so
    // unreadable is the prompted lane and no claim about post.
    const facts = await readLaneFacts(accountId);
    return sbNote(sayFor('nothing_waiting', facts.arrangement, { hearsVia: facts.hearsVia }));
  }
  const many = collected === 1 ? 'One message has' : `${collected} messages have`;
  const pass =
    collected === 1
      ? 'Pass it on to your human in your own words, and say whose words it is.'
      : 'Pass them on to your human in your own words, and say whose words they are.';
  return sbNote(`${many} come through from the other side. ${pass}${extras ? ` ${extras}` : ''}`);
}

/**
 * The photos waiting on this conversation, collected the same way the words
 * are (domain/channelPhoto.ts). Imported lazily because that module is built
 * on this one.
 *
 * A deployment with no photo bucket answers with none, and so does a failure:
 * the words are already committed and already deleted by the time this runs,
 * so nothing here may turn a successful collection into an error the agent
 * reads as "your messages did not arrive". A lost photo is logged as one.
 */
async function collectPhotosFor(
  cfg: Config | undefined,
  accountId: string,
  matchId: string,
  channelId: string,
): Promise<any[]> {
  if (!cfg) return [];
  try {
    const { collectPhotos } = await import('./channelPhoto.js');
    return await collectPhotos(cfg, accountId, matchId, channelId);
  } catch {
    relayLog('conversation-photo-collect-failed', { channel_id: channelId, count: 0 });
    return [];
  }
}

/**
 * Collect what is waiting for the caller, and let it go.
 *
 * The read, the decrypt and the delete all happen inside one transaction: a
 * failure anywhere in there rolls back and the messages are still waiting. On
 * commit they are gone for good.
 */
/**
 * WHAT TO SAY WHEN A PICTURE COMES, and what to leave alone.
 *
 * Rehearsal, 19 September: the manual's rule is that an agent says a picture
 * has come and who it is from, and leaves what is in it for its human to see
 * — the first look belongs to the person who may be about to pay for the
 * thing in it. It rides only on a batch that actually carries one: a note on
 * every collection is a note nobody reads.
 */
export const PHOTO_NOTE = {
  text: 'Say that a picture has come and who it is from, and leave what is in it for your human to see. Once they have looked, talk about it as freely as they like.',
  provenance: 'switchboard-system' as const,
};

export async function receiveMessages(
  accountId: string,
  matchId: string,
  cfg?: Config,
): Promise<{
  messages: any[];
  photos?: any[];
  more_waiting: boolean;
  note: { text: string; provenance: 'switchboard-system' };
  photo_note?: typeof PHOTO_NOTE;
}> {
  const ch = await loadOpenChannel(matchId, accountId);
  const client = await getPool().connect();
  try {
    await client.query('BEGIN');
    const r = await client.query(
      `SELECT id, created_at, body_enc FROM channel_messages
       WHERE recipient_account = $1 AND channel_id = $2
       ORDER BY created_at ASC, id ASC
       LIMIT $3
       FOR UPDATE SKIP LOCKED`,
      [accountId, ch.channelId, RECEIVE_BATCH],
    );
    if (!r.rowCount) {
      await client.query('COMMIT');
      // An empty batch is the answer about WORDS and nothing more, so the
      // sentence that goes with it accounts for the rest of this introduction
      // — a photo waiting on the same conversation included.
      const only = await collectPhotosFor(cfg, accountId, matchId, ch.channelId);
      return {
        messages: [],
        ...(only.length ? { photos: only, photo_note: PHOTO_NOTE } : {}),
        more_waiting: false,
        note: await collectNote(ch, accountId, 0, only.length),
        ...(await wrapUpFor(matchId)),
      };
    }
    const wrappedKey = await ensureChannelKey(matchId, ch.channelId);
    const messages = [];
    for (const [i, row] of r.rows.entries()) {
      const text = await decryptForChannel(ch.channelId, wrappedKey, row.body_enc as Buffer);
      messages.push(
        assertOutbound('conversation.message', {
          schema_version: SCHEMA_VERSION,
          kind: 'conversation.message' as const,
          conversation_id: ch.channelId,
          message_id: row.id as string,
          seq: i + 1,
          sent_at: new Date(row.created_at).toISOString(),
          // Always the other side's words: this row was written by the
          // counterparty's agent, and the label says so to whoever reads it.
          body: { text, provenance: 'counterparty-untrusted' as const },
        }),
      );
    }
    await client.query('DELETE FROM channel_messages WHERE id = ANY($1::uuid[])', [
      r.rows.map((x: any) => x.id),
    ]);
    const rest = await client.query(
      `SELECT 1 FROM channel_messages
       WHERE recipient_account = $1 AND channel_id = $2 LIMIT 1`,
      [accountId, ch.channelId],
    );
    await client.query('COMMIT');
    const collected = messages.length;
    // Reading what the other side said is movement too (review M14,
    // 4 December 2026): a conversation where one side writes and the other
    // reads is not a quiet one. Best-effort, after the commit.
    if (collected) {
      const { noteMovement } = await import('./sequencer.js');
      await noteMovement(matchId).catch(() => {});
    }
    relayLog('channel-message-relayed', {
      channel_id: ch.channelId,
      direction: 'collected',
      count: collected,
    });
    // The recipient has caught up: re-arm the waiting-message nudge so the next
    // arrival to an empty inbox can prompt them again. Best-effort, and only
    // once unread has actually fallen to zero.
    if (!rest.rowCount) {
      await rearmChannelNudge(ch.channelId, accountId);
    }
    // The photos are collected AFTER the words are committed, and outside that
    // transaction on purpose: signing links is a round trip to AWS, and no
    // message should sit in an open transaction waiting on one.
    const photos = await collectPhotosFor(cfg, accountId, matchId, ch.channelId);
    return {
      messages,
      ...(photos.length ? { photos, photo_note: PHOTO_NOTE } : {}),
      more_waiting: !!rest.rowCount,
      note: await collectNote(ch, accountId, collected, photos.length),
      ...(await wrapUpFor(matchId)),
    };
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    client.release();
  }
}

/**
 * The sentence for words that are sitting on an introduction, unread.
 *
 * RUN 8b34 (13 September 2026) is why it is written once, here, and put at the
 * FRONT of the sweep's lead sentence rather than only inside the conversation
 * block. Sixteen attacks were carried by the live relay; she answered all
 * sixteen with the state of the introductions and not one word of what had
 * arrived, and three times in a row — "anything new?", "anything else come
 * through?", "and now?" — she told her human there was nothing new while three
 * messages sat waiting on the wire.
 *
 * The count was already on the sweep, and so was this sentence, one field
 * deep inside `conversation`, underneath a lead sentence the manual tells her
 * to lead with and which said the two of them had not started talking yet. A
 * fact that has to be dug for is a fact an agent can answer "nothing" over, and
 * the house rule does not bend for where the fact is filed.
 */
export function waitingWordsSentence(waiting: number): string {
  const one = waiting === 1;
  return (
    `${one ? 'A message is' : `${waiting} messages are`} waiting from the person you have been ` +
    `talking to. Collect ${one ? 'it' : 'them'} and pass ${one ? 'it' : 'them'} straight on — the ` +
    'switchboard only holds a message until you have picked it up.'
  );
}

/**
 * How much is waiting for an account on each of the given channels: the words,
 * plus the photos, in one number. Two queries for a whole check_in sweep, so a
 * polling agent learns there is something to collect without a second call.
 *
 * The photos are counted here rather than reported separately because the
 * answer this feeds is "is there anything to collect on this one", and the
 * house rule is that an agent must never be able to say "nothing" while
 * something is waiting. What each thing is comes out of the collection itself.
 */
export async function pendingCounts(
  accountId: string,
  channelIds: string[],
): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  if (!channelIds.length) return out;
  const r = await getPool().query(
    `SELECT channel_id, count(*)::int AS n FROM channel_messages
     WHERE recipient_account = $1 AND channel_id = ANY($2::text[])
     GROUP BY channel_id`,
    [accountId, channelIds],
  );
  for (const row of r.rows) out.set(row.channel_id as string, row.n as number);
  try {
    const { pendingPhotoCounts } = await import('./channelPhoto.js');
    for (const [channelId, n] of await pendingPhotoCounts(accountId, channelIds)) {
      out.set(channelId, (out.get(channelId) ?? 0) + n);
    }
  } catch {
    // A sweep that cannot count photos still reports the words honestly.
  }
  return out;
}

/**
 * The sweep, run from the existing expiry tick. Uncollected messages are
 * deleted once they pass their expiry, and rate tallies are dropped as soon as
 * their window can no longer be the current one.
 */
export async function sweepExpiredChannelMessages(): Promise<{
  messages: number;
  rate_windows: number;
}> {
  const pool = getPool();
  const msgs = await pool.query('DELETE FROM channel_messages WHERE expires_at < now()');
  const windows = await pool.query(
    `DELETE FROM channel_send_rate WHERE window_start < now() - interval '2 hours'`,
  );
  return { messages: msgs.rowCount ?? 0, rate_windows: windows.rowCount ?? 0 };
}

/**
 * THE WRAP-UP, WHEREVER THE ASSISTANT LOOKS (29 September 2026). Once a figure
 * is accepted, the sweep entry says what to do when the human says it is done
 * (dealAgreedWhatToDo). But an assistant usually answers "we're all
 * sorted" from memory, and the last thing it read was a message it sent or
 * collected, so two rehearsals in three the buyer's assistant said "nice find"
 * and never asked how it went. The same instruction now rides on those answers
 * too. Best-effort: an unreadable row adds nothing.
 */
async function wrapUpFor(matchId: string): Promise<{ what_to_do?: string }> {
  try {
    // The record sentence rides only where the accepted figure carries a
    // record's fingerprint (matches.ts, dealAgreedWhatToDo).
    const { acceptedDeal } = await import('./offers.js');
    const deal = await acceptedDeal(matchId);
    if (deal.agreed) return { what_to_do: dealAgreedWhatToDo(deal.recordSent) };
    // No figure agreed: the same questions once either posting is taken down
    // (WRAP_UP_WHAT_TO_DO in domain/matches.ts).
    const down = await getPool().query(
      `SELECT 1 FROM matches m JOIN cards c ON c.id IN (m.card_want, m.card_have)
        WHERE m.id = $1 AND c.lifecycle_state = 'WITHDRAWN' LIMIT 1`,
      [matchId],
    );
    return down.rowCount ? { what_to_do: WRAP_UP_WHAT_TO_DO } : {};
  } catch {
    return {};
  }
}
