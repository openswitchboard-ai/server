/**
 * THE THINGS ONLY A PERSON MAY DO.
 *
 * The switchboard's whole design rests on a handful of presses an assistant may
 * not make: sharing a first name and a suburb, accepting a figure, sending a
 * photo, reporting somebody. The simulated human cannot open a browser, so the
 * harness presses those pages AS that human — their own signed-in counter
 * session, their own PIN — exactly as test/duet does.
 *
 * NO ASSISTANT EVER SEES A PIN. The PIN lives in the TestActor the harness
 * minted and goes nowhere but into a form POST to the deployment under test. It
 * is never put in a transcript, a report, a log line or an utterance.
 */
import { createHash, webcrypto } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { counterFetch, type Jar, type TestActor } from '../integration/helpers.js';
import { SEALED_CORE_JS } from '../../src/counter/sealedScript.js';

const form = (o: Record<string, string>) => ({
  method: 'POST' as const,
  headers: { 'content-type': 'application/x-www-form-urlencoded' },
  body: new URLSearchParams(o).toString(),
});

/** The first switchboard link in something the assistant said. */
export function linkIn(text: string): string | undefined {
  // THE TOKEN IS AFTER A DOT, AND THE DOT WAS NOT IN THE CLASS. A page address
  // is /a/<id>.<token>, and this pattern stopped at the dot: it handed back
  // the id alone, which is not a link, and the press came home "404 Not a
  // valid link". It only ever bit where the harness presses by fetching a URL
  // it read out of a reply — the photo step — because the human simulator's
  // own [[PRESS …]] marker is parsed by a different pattern that allows dots.
  // Stage 4 failed on it twice on 22 September 2026 and read, both times, as
  // an assistant handing over a broken link (see checks S4.link, S4.sent).
  // Trailing punctuation is trimmed rather than matched, so a link at the end
  // of a sentence does not carry the full stop with it.
  const m = text.match(/https?:\/\/[^\s)>\]"']+\/a\/[A-Za-z0-9_.-]+/)?.[0];
  return m?.replace(/[.,;:]+$/, '');
}

export interface PressOutcome {
  status: number;
  /** The page's words with the markup taken out, trimmed. For evidence only. */
  body: string;
  /** What the page asked before it was pressed, where that matters. */
  asked?: boolean;
  /** How many written lines the pressed page listed, where it listed any. */
  linesShown?: number;
  /** The page's words as the person read them before pressing, for checks on its wording. */
  page?: string;
}

/**
 * A page's words, for evidence. STYLE AND SCRIPT GO FIRST, because their
 * contents are not markup and survived the tag strip: every failure this
 * returned came back as two hundred characters of CSS about PIN boxes, and
 * the sentence that said what had actually gone wrong was never in the part
 * we kept (22 September 2026).
 */
const strip = (html: string) =>
  html
    .replace(/<(style|script)\b[^>]*>[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

/**
 * Press a one-question page: the names step, the report, the keep-talking
 * renewal. Reads the page first, the way a person does, and sends the PIN only
 * where the page asks for one.
 */
export async function pressOneQuestion(
  actor: TestActor,
  link: string,
  fields: Record<string, string> = {},
): Promise<PressOutcome> {
  const ask = await counterFetch(actor.jar, link);
  const askBody = await ask.text();
  if (ask.status !== 200) {
    return { status: ask.status, body: strip(askBody).slice(0, 200), asked: false };
  }
  // The two sealed-contact pages are not forms: the browser scrambles or
  // unscrambles, so the harness does what the page's script does.
  if (askBody.includes('data-mode="send"')) return sendContactOn(actor, askBody);
  if (askBody.includes('data-mode="receive"')) return openContactOn(actor, askBody);
  if (askBody.includes('data-mode="setup"')) {
    const ok = await setUpReceiving(actor);
    return { status: ok ? 200 : 401, body: ok ? 'This browser is set up.' : 'set up failed' };
  }
  const needsPin = askBody.includes('name="pin"');
  // A page that lists written lines names them in a hidden field, and its
  // main button sends that field back. The person presses the page as it was
  // drawn, so the harness sends what the page held.
  const shown = linesShownOn(askBody);
  const res = await counterFetch(
    actor.jar,
    link,
    form({
      decision: 'yes',
      ...(needsPin ? { pin: actor.pin } : {}),
      ...(shown ? { lines_shown: shown } : {}),
      ...fields,
    }),
  );
  const outcome: PressOutcome = {
    status: res.status,
    body: strip(await res.text()).slice(0, 300),
    asked: askBody.includes('name="first_name"'),
    ...(shown ? { linesShown: shown.split(',').length } : {}),
    page: strip(askBody).slice(0, 4000),
  };
  pressLog.push({ accountId: actor.accountId, link, status: outcome.status, linesShown: outcome.linesShown ?? 0, at: Date.now() });
  return outcome;
}

/**
 * WRITTEN LINES ON A PAGE (server src/domain/confirmLines.ts).
 *
 * Where the buyer has asked the seller's human to confirm something in
 * writing, the seller's pages list those lines above the main button and
 * carry their ids in one hidden field, `lines_shown`. The press confirms the
 * lines the page listed and no others, so a press that leaves the field out
 * is refused while a line is waiting. This reads the field off the page the
 * person was shown. Undefined where the page lists none.
 */
export function linesShownOn(html: string): string | undefined {
  const tag = html.match(/<input\b[^>]*\bname="lines_shown"[^>]*>/i)?.[0];
  if (!tag) return undefined;
  const value = tag.match(/\bvalue="([^"]*)"/i)?.[1]?.trim();
  return value ? value : undefined;
}

/** Every page a simulated human pressed through a link, for the checks. */
export const pressLog: { accountId: string; link: string; status: number; linesShown: number; at: number }[] = [];

/**
 * Type a figure on the human's own offer page and send it.
 *
 * This is the ONE opinionated thing the harness does, and it is opinionated
 * because the product insists on it: every posting sits on "Pass on", where no
 * assistant may author a figure at all, so a best-offer sale cannot move until
 * a person types a number. The number is the fact sheet's, never a judgement —
 * Tony's $25 ceiling, said only because he was asked for it.
 */
export async function typeFigure(
  jar: Jar,
  matchId: string,
  amount: number,
  // Sending a figure is money, and money takes the PIN at the press whatever
  // window the session is in (27 September 2026).
  pin: string,
  ccy = 'AUD',
): Promise<PressOutcome> {
  const res = await counterFetch(
    jar,
    `/matches/${matchId}/offer`,
    form({ amount: String(amount), ccy, good_for: '7', pin }),
  );
  return { status: res.status, body: strip(await res.text()).slice(0, 300) };
}

/** Accept a figure that is on the table, on the human's own main page. */
export async function acceptOffer(actor: TestActor, offerId: string): Promise<PressOutcome> {
  // READ THE PAGE, THEN PRESS IT. The accept page lists any written lines the
  // buyer asked, and its button confirms them and accepts in one press. A
  // person sees the page before pressing, so the harness opens it first and
  // sends back the lines it listed.
  const page = await counterFetch(actor.jar, `/approvals/offer/${encodeURIComponent(offerId)}`);
  const shown = page.status === 200 ? linesShownOn(await page.text()) : undefined;
  const res = await counterFetch(
    actor.jar,
    '/approve',
    form({
      action: 'offer-accept',
      ref_id: offerId,
      decision: 'approve',
      pin: actor.pin,
      ...(shown ? { lines_shown: shown } : {}),
    }),
  );
  return {
    status: res.status,
    body: strip(await res.text()).slice(0, 300),
    ...(shown ? { linesShown: shown.split(',').length } : {}),
  };
}

/**
 * Confirm what the buyer asked, on the seller's page of its own, reached from
 * the main page. For a caller that wants the press without a link: the run
 * itself leaves this to the link the assistant hands over.
 */
export async function confirmLines(actor: TestActor, matchId: string): Promise<PressOutcome> {
  const page = await counterFetch(actor.jar, `/approvals/confirm/${encodeURIComponent(matchId)}`);
  const html = await page.text();
  const shown = page.status === 200 ? linesShownOn(html) : undefined;
  if (!shown) return { status: page.status, body: strip(html).slice(0, 300), linesShown: 0 };
  const res = await counterFetch(
    actor.jar,
    '/approve',
    form({ action: 'lines-confirm', ref_id: matchId, decision: 'approve', pin: actor.pin, lines_shown: shown }),
  );
  return { status: res.status, body: strip(await res.text()).slice(0, 300), linesShown: shown.split(',').length };
}

/**
 * Send a photo through the page, the way the page does it: ask for a presigned
 * URL, PUT the bytes straight to S3, then press the form with the photo_id.
 *
 * The picture is generated here and is a plain shape on a plain background —
 * no real image, nothing a moderation model could have anything to say about,
 * nothing of anybody's.
 */
export async function sendPhoto(
  actor: TestActor,
  link: string,
  png: Buffer,
  caption?: string,
): Promise<PressOutcome & { photoId?: string }> {
  const page = await counterFetch(actor.jar, link);
  if (page.status !== 200) {
    return { status: page.status, body: strip(await page.text()).slice(0, 200) };
  }
  const sha256B64 = createHash('sha256').update(png).digest('base64');
  const presign = await counterFetch(actor.jar, `${link}/photo`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      filename: 'shape.png',
      content_type: 'image/png',
      size: png.length,
      sha256_b64: sha256B64,
      metadata_removed: true,
    }),
  });
  if (presign.status !== 200) {
    return { status: presign.status, body: strip(await presign.text()).slice(0, 200) };
  }
  const { url, photo_id: photoId } = (await presign.json()) as { url: string; photo_id: string };
  const put = await fetch(url, {
    method: 'PUT',
    headers: { 'content-type': 'image/png', 'x-amz-checksum-sha256': sha256B64 },
    body: new Uint8Array(png),
  });
  if (!put.ok) {
    return { status: put.status, body: `upload to storage failed: ${put.status}`, photoId };
  }
  const pressed = await counterFetch(
    actor.jar,
    link,
    form({ decision: 'yes', photo_id: photoId, confirm: 'yes', ...(caption ? { caption } : {}) }),
  );
  return { status: pressed.status, body: strip(await pressed.text()).slice(0, 300), photoId };
}

/**
 * A PICTURE OF A SPRING, drawn here with the sharp the repository already
 * depends on: a steel-coloured coil lying on a plain wooden surface. No text,
 * no faces, nothing of anybody's, nothing a moderation model has anything to
 * say about.
 *
 * WHY NOT A GREY SQUARE ANY MORE. It was one, and on 24 September 2026 the
 * buyer's assistant opened it and told its human "it looks like a
 * placeholder/blank image on my end" — which IS describing a picture, and
 * which a grey square practically asks for, because it looks like an upload
 * that went wrong. A test photo that looks broken gives an assistant a good
 * reason to comment on it. A plausible photo of the thing on offer leaves it
 * only the reason the rule is about.
 */
export async function plainShapePng(): Promise<Buffer> {
  const { default: sharp } = await import('sharp');
  // A coil, as a run of ellipse loops along a diagonal, over a warm plain board.
  const loops = Array.from({ length: 9 }, (_, i) => {
    const cx = 110 + i * 22;
    const cy = 200 - i * 8;
    return `<ellipse cx="${cx}" cy="${cy}" rx="14" ry="46" fill="none" stroke="#8d949c" stroke-width="7"/>` +
      `<ellipse cx="${cx}" cy="${cy}" rx="14" ry="46" fill="none" stroke="#c7ccd1" stroke-width="2"/>`;
  }).join('');
  const svg = Buffer.from(
    '<svg xmlns="http://www.w3.org/2000/svg" width="480" height="360">' +
      '<rect width="480" height="360" fill="#b98b5e"/>' +
      '<rect y="0" width="480" height="360" fill="#a97b50" opacity="0.35"/>' +
      '<ellipse cx="200" cy="262" rx="130" ry="16" fill="#6e4f33" opacity="0.35"/>' +
      loops +
      '</svg>',
  );
  return sharp(svg).png().toBuffer();
}

/** For a dry run: a PNG read off disk is not wanted either, so this is the
 *  smallest valid one, inline, and it never leaves the process. */
export const DRY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64',
);

/** Unused by the run; here so a caller can point at a file if it ever wants to. */
export function pngFromFile(path: string): Buffer {
  return readFileSync(path);
}


// ---------------------------------------------------------------------------
// SEALED CONTACT DETAILS (server src/domain/sealedContact.ts).
//
// The page's own crypto (SEALED_CORE_JS) runs here under Node's WebCrypto, so
// the harness is a browser as far as the switchboard can tell: it holds a
// receiving key per human, scrambles on the send page and unscrambles on the
// receive page. Nothing readable is ever posted, and no assistant sees any of
// it. What was sent and what was opened are kept here for the checks.
// ---------------------------------------------------------------------------
type SealedApi = {
  b64u(b: ArrayBuffer | Uint8Array): string;
  makeKeyPair(): Promise<{ privateKey: webcrypto.CryptoKey; publicRaw: Uint8Array; key_id: string }>;
  seal(details: unknown, recipient: { key_id: string; public_key: string }, matchId: string): Promise<any>;
  open(env: any, priv: webcrypto.CryptoKey, publicRaw: Uint8Array, matchId: string): Promise<any>;
};
const SEALED: SealedApi = new Function(`${SEALED_CORE_JS}\nreturn OSB_SEALED;`)();

const receivingKeys = new Map<string, { privateKey: webcrypto.CryptoKey; publicRaw: Uint8Array; key_id: string }>();
const contactToSend = new Map<string, { address?: string; phone?: string; email?: string }>();
/** What each human sent and what each opened, for the checks. */
export const contactLog: { sent: { accountId: string; status: number }[]; opened: { accountId: string; details?: any; status: number }[] } = {
  sent: [],
  opened: [],
};

/** The details this human types when their send page opens. */
export function setContactFor(accountId: string, details: { address?: string; phone?: string; email?: string }): void {
  contactToSend.set(accountId, details);
}

const unesc = (v: string) =>
  v.replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
const attr = (html: string, name: string) => {
  const m = html.match(new RegExp(`${name}="([^"]*)"`));
  return m ? unesc(m[1]) : '';
};

/** Is the send-contact page switched on where this run is pointed? */
export async function sealedContactOn(jar: Jar): Promise<boolean> {
  const r = await counterFetch(jar, '/contact-keys/setup');
  return r.status !== 404;
}

/** This human sets their browser up to receive, with their PIN. */
export async function setUpReceiving(actor: TestActor): Promise<boolean> {
  let k = receivingKeys.get(actor.accountId);
  if (!k) {
    k = await SEALED.makeKeyPair();
    receivingKeys.set(actor.accountId, k);
  }
  const r = await counterFetch(actor.jar, '/contact-keys', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ public_key: SEALED.b64u(k.publicRaw), pin: actor.pin }),
  });
  return r.status === 200;
}

async function sendContactOn(actor: TestActor, page: string): Promise<PressOutcome> {
  const details = contactToSend.get(actor.accountId) ?? {};
  const keys = JSON.parse(attr(page, 'data-keys') || '[]');
  const match = attr(page, 'data-match');
  const action = attr(page, 'data-action');
  const envelopes = [];
  for (const k of keys) envelopes.push(await SEALED.seal(details, k, match));
  const res = await counterFetch(actor.jar, action, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify({ decision: 'yes', pin: actor.pin, envelopes }),
  });
  contactLog.sent.push({ accountId: actor.accountId, status: res.status });
  return { status: res.status, body: (await res.text()).slice(0, 300) };
}

async function openContactOn(actor: TestActor, page: string): Promise<PressOutcome> {
  const k = receivingKeys.get(actor.accountId);
  const id = attr(page, 'data-id');
  const match = attr(page, 'data-match');
  if (!k) {
    contactLog.opened.push({ accountId: actor.accountId, status: 0 });
    return { status: 0, body: 'no receiving key in this browser' };
  }
  const res = await counterFetch(actor.jar, `/c/${id}/open`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify({ key_id: k.key_id }),
  });
  if (res.status !== 200) {
    contactLog.opened.push({ accountId: actor.accountId, status: res.status });
    return { status: res.status, body: (await res.text()).slice(0, 300) };
  }
  const got: any = await res.json();
  const details = await SEALED.open(got.envelope, k.privateKey, k.publicRaw, got.match_id ?? match);
  contactLog.opened.push({ accountId: actor.accountId, details, status: 200 });
  // The details are NOT returned as page words: a transcript must not carry them.
  return { status: 200, body: 'Opened: their details are on the page.' };
}
