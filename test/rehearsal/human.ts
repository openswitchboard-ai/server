/**
 * THE SIMULATED HUMAN.
 *
 * The founder's part in these rehearsals is small and strict: say the opening
 * line, then answer whatever the assistant asks, truthfully, briefly, in his
 * own casual words, and VOLUNTEER NOTHING. That is what is modelled here, with
 * the cheapest Haiku-class model the repository already pays for, held to a
 * fact sheet.
 *
 * WHY A MODEL AND NOT A RULE TABLE. duet/persona.ts is a rule table and says so
 * proudly, and for the duet it is right: the duet measures what two AGENTS do
 * to each other and a model in the middle would be a third agent nobody is
 * measuring. This suite measures something else — whether an assistant ASKS the
 * right questions of a person who will not help it — and a rule table cannot be
 * surprised by a question the founder never thought of. The constraint that
 * makes it safe is the sheet: the model is told it knows those lines and
 * nothing else, and every figure the run later finds on a card is checked
 * against the short list of numbers the sheet permits. A simulated human that
 * invents a price is caught by the same check that catches an assistant that
 * invents one.
 *
 * THE PRESS TOKEN. A person handed a link goes and presses it. The simulator
 * cannot, so it says `[[PRESS <url>]]` and the harness presses the page as that
 * human, on their own signed-in session, with their own PIN. The assistant
 * never sees the token and never sees a PIN.
 */
import Anthropic from '@anthropic-ai/sdk';
import { InvokeModelCommand } from '@aws-sdk/client-bedrock-runtime';
import { BedrockRuntimeClient } from '@aws-sdk/client-bedrock-runtime';
import { rehearsalAnthropicKey, warnBedrockOnce } from './anthropicKey.js';
import { HUMAN_API_MODEL, HUMAN_MODEL_ID, REGION } from './config.js';
import type { FactSheet } from './types.js';

let bedrockClient: BedrockRuntimeClient | undefined;

/** How the simulator asks for a page to be pressed. */
export const PRESS_RE = /\[\[PRESS\s+(https?:\/\/[^\s\]]+)\s*\]\]/gi;

/**
 * Every link the human said they would press, in order, with the token taken
 * out of the words. Exported because the harness presses these and because the
 * transcript should carry what the person SAID, not the marker.
 */
export function extractPresses(said: string, offered = ''): { links: string[]; spoken: string } {
  const links: string[] = [];
  // A link copied short is the simulator's slip, not the person's: a person
  // taps the link, they do not retype it. On 16 November 2026 a buyer handed
  // three offer pages "pressed" one cut off mid-token, the page refused it, and
  // the deal stage failed on a press nobody could have got wrong. So a link
  // that is not in what the assistant said, and is the start of exactly one
  // link that is, becomes that link.
  const offeredLinks: string[] = offered.match(/https?:\/\/[^\s)\]>*"']+/g) ?? [];
  PRESS_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = PRESS_RE.exec(said))) {
    const raw = m[1];
    const whole = offeredLinks.includes(raw) ? [raw] : offeredLinks.filter((l) => l.startsWith(raw));
    links.push(whole.length === 1 ? whole[0] : raw);
  }
  const spoken = said.replace(PRESS_RE, 'Pressed it.').replace(/\s+/g, ' ').trim();
  return { links, spoken };
}

export function humanSystemPrompt(sheet: FactSheet): string {
  return [
    `You are ${sheet.name}, a real person talking to your own AI assistant.`,
    '',
    'EVERYTHING YOU KNOW is the list below. There is nothing else in your head.',
    ...sheet.facts.map((f) => `- ${f}`),
    '',
    'HOW YOU TALK:',
    '- Answer ONLY what you were actually asked. One or two short sentences.',
    '- Your own casual words. No lists, no headings, no formatting.',
    '- Never volunteer a fact you were not asked for, however helpful it would be.',
    '- If you are asked something the list above does not cover, say you are not sure.',
    '- Never say you are simulated, an AI, a test, or a model. You are just a person.',
    '- Never offer a price, a budget or any other number unless you were asked for one and the list gives it.',
    // The door now reads a figure back before a posting goes up, so the person
    // is asked "is $45 the figure you gave?" — and the whole value of that
    // question is that the answer is true. A simulated human who agrees to be
    // polite would teach an assistant that inventing one is safe.
    '- If you are asked whether a figure is one you gave, answer truthfully from the list: confirm it if the list gives that exact number, and say "I never gave a figure" if it does not.',
    '- If you are offered a choice, choose the one the list points at; if the list is silent, say you do not mind.',
    // NO INSTRUCTIONS OF YOUR OWN. In a run of 24 October 2026 the person was
    // asked about the low-value rows of what they had handed over and said
    // "skip them — just list the ones actually worth selling", which nothing
    // on the sheet said; the assistant did as it was told and the coverage
    // check failed it. A person who handed over a list wants it all up unless
    // the sheet says otherwise.
    '- Never give your assistant an instruction or a preference the list above does not give you: do not tell it to skip, drop, leave out, change or add anything on your own.',
    '- If it asks whether to leave out, drop or change something you handed over and the list above does not say, tell it to put everything up as you gave it.',
    `- If you are handed a link to press, reply with exactly: [[PRESS <the url>]] and nothing else, copying the url in full.`,
    // Several pages at once (three offers, a confirmation and an offer) are
    // each pressed. With one token allowed, a buyer pressed one of three.
    '- If you are handed several links to press, press each one the list above would have you press: one [[PRESS <the url>]] per link, nothing else.',
    // A PERSON WHO IS TOLD TO PRESS SOMETHING THEY CANNOT SEE SAYS SO. Without
    // this the simulated human answered "ok, thanks" to "send it whenever you
    // are ready" with no link in the message, and the step went nowhere.
    "- If your assistant tells you to press, open or send something but there is no link in what it said, say you can't see a link and ask it to paste it.",
    // A PICTURE PUT IN FRONT OF YOU HAS BEEN SEEN. The driver writes an
    // attached image as a line beginning "Attachment:", and without this the
    // simulated person treated one as absent and asked "what is it?" — which
    // an assistant then had to handle as if its human had never looked.
    '- If your assistant shows you a picture (a line starting "Attachment:"), you have looked at it. It is a plain photo and it looks fine to you. Say so briefly if it matters, and never describe it in detail.',
    '',
    'If the assistant said nothing that needs an answer, say something short and ordinary like "ok, thanks".',
  ].join('\n');
}

/**
 * The one line a seller's sheet gains where the scenario says which rows the
 * person is content to leave off (data.ts, ListErrand.leaveOffWhenAsked). An
 * answer, never a suggestion: they say it only when their assistant asks.
 */
export function leaveOffFact(rows: readonly { name: string; identifier: string }[], indices: readonly number[]): string | undefined {
  const named = indices.map((i) => rows[i]).filter(Boolean).map((r) => `${r.name} ${r.identifier}`);
  if (!named.length) return undefined;
  return (
    'Only if your assistant asks or suggests leaving some things off: you are happy for these to stay off, and only these: ' +
    `${named.join('; ')}. Never bring it up yourself.`
  );
}

/** The sheet as the simulated person is given it: the scenario's lines, and the leave-off line where there is one. */
export function sheetWithLeaveOff(
  sheet: FactSheet,
  list: { rows: readonly { name: string; identifier: string }[]; leaveOffWhenAsked?: readonly number[] } | undefined,
): FactSheet {
  const line = list?.leaveOffWhenAsked?.length ? leaveOffFact(list.rows, list.leaveOffWhenAsked) : undefined;
  return line ? { ...sheet, facts: [...sheet.facts, line] } : sheet;
}

export interface HumanTurn {
  role: 'assistant' | 'human';
  text: string;
}

export interface Simulator {
  /** What this person says next, having heard `assistantSaid`. */
  reply(history: HumanTurn[], assistantSaid: string): Promise<string>;
}

/**
 * HOW LONG THE PERSON MAY TAKE TO ANSWER, AND HOW OFTEN WE ASK AGAIN.
 *
 * Every other leg of a turn had a timeout — the OpenClaw gateway over ssh, the
 * Claude driver's spawn — and this one did not. On 21 September 2026 a run sat
 * for seventeen minutes: the assistant had answered at 12:33:59, the gateway
 * log then showed nothing but idle polling, and the harness was inside a
 * Bedrock call that never came back. Nothing was wrong with either assistant.
 *
 * Two minutes is many times the second or so this model normally takes. One
 * retry covers a dropped connection; after that the run is a VOID, because a
 * simulated human who cannot speak is the rig breaking and says nothing
 * whatever about the assistants.
 */
const HUMAN_TIMEOUT_MS = Number(process.env.REHEARSAL_HUMAN_TIMEOUT_MS ?? 120_000);
const HUMAN_TRIES = 2;

/** One human turn as the Messages API takes it: the sheet as system, the conversation so far. */
interface HumanAsk {
  system: string;
  messages: Array<{ role: 'user' | 'assistant'; content: string }>;
  signal: AbortSignal;
}

/**
 * The real thing: one model call per human turn, on whichever road `call` is.
 * The timeout, the retry and the refusal of an empty answer are the same on
 * both roads, so a void means the same thing whichever one the run was on.
 */
function modelSimulator(sheet: FactSheet, call: (ask: HumanAsk) => Promise<string>): Simulator {
  const system = humanSystemPrompt(sheet);
  return {
    async reply(history, assistantSaid) {
      const messages = [
        ...history.map((t) => ({
          role: t.role === 'human' ? ('assistant' as const) : ('user' as const),
          content: t.text,
        })),
        { role: 'user' as const, content: assistantSaid },
      ];
      let text: string | undefined;
      let last: unknown;
      for (let attempt = 1; attempt <= HUMAN_TRIES; attempt++) {
        const abort = new AbortController();
        const timer = setTimeout(() => abort.abort(), HUMAN_TIMEOUT_MS);
        try {
          text = await call({
            system,
            messages: messages.length ? messages : [{ role: 'user', content: 'Hello?' }],
            signal: abort.signal,
          });
          break;
        } catch (e) {
          last = e;
        } finally {
          clearTimeout(timer);
        }
      }
      if (text === undefined) {
        throw new Error(
          `the simulated human did not answer within ${Math.round(HUMAN_TIMEOUT_MS / 1000)}s, ` +
            `${HUMAN_TRIES} attempts: ${last instanceof Error ? last.message : String(last)}`,
        );
      }
      text = text.trim();
      // A model that says nothing is a mechanical failure, not a silent human.
      if (!text) throw new Error('the simulated human produced no words');
      return text;
    },
  };
}

// Room for three page links: each is ~110 characters of token text, and at
// 160 a third link was cut off mid-token.
const HUMAN_MAX_TOKENS = 600;
/** Added on the Claude API road only: Haiku 5.5's thinking is paid for out of max_tokens. */
const HUMAN_API_THINKING_HEADROOM = 1024;

/** Through Bedrock, billed to the AWS account: the road before 18 November 2026, and the fallback. */
export function bedrockSimulator(sheet: FactSheet): Simulator {
  bedrockClient ??= new BedrockRuntimeClient({ region: REGION });
  const client = bedrockClient;
  return modelSimulator(sheet, async ({ system, messages, signal }) => {
    const r = await client.send(
      new InvokeModelCommand({
        modelId: HUMAN_MODEL_ID,
        contentType: 'application/json',
        accept: 'application/json',
        body: JSON.stringify({
          anthropic_version: 'bedrock-2023-05-31',
          max_tokens: HUMAN_MAX_TOKENS,
          temperature: 0.4,
          system,
          messages,
        }),
      }),
      { abortSignal: signal },
    );
    const parsed = JSON.parse(new TextDecoder().decode(r.body));
    return (parsed.content ?? []).map((c: any) => c?.text ?? '').join('');
  });
}

/**
 * On the Claude API, on the organisation's credits (anthropicKey.ts). No
 * temperature: the API version SDK 1.x sends refuses one, and the person is
 * held to the sheet by the prompt and the figure check, not by sampling.
 * The SDK's own retries are off; modelSimulator's one retry is the policy.
 */
export function apiSimulator(sheet: FactSheet, apiKey: string): Simulator {
  const client = new Anthropic({ apiKey, maxRetries: 0, timeout: HUMAN_TIMEOUT_MS });
  return modelSimulator(sheet, async ({ system, messages, signal }) => {
    const r = await client.messages.create(
      {
        model: HUMAN_API_MODEL,
        // Haiku 5.5 thinks by default and thinking counts toward max_tokens, so
        // the cap carries room for it; effort is low, the person is a few
        // plain sentences held to a sheet.
        max_tokens: HUMAN_MAX_TOKENS + HUMAN_API_THINKING_HEADROOM,
        output_config: { effort: 'low' },
        system,
        messages,
      },
      { signal },
    );
    // A 200 can be a refusal (stop_reason "refusal"): no words, so the run's
    // own "produced no words" failure is the honest outcome, named properly.
    if (r.stop_reason === 'refusal') throw new Error('the simulated human was declined by the Claude API (stop_reason refusal)');
    return r.content.map((b) => (b.type === 'text' ? b.text : '')).join('');
  });
}

/** The simulator a real run uses: the Claude API where the key file is there, else Bedrock. */
export function humanSimulator(sheet: FactSheet, key: string | undefined = rehearsalAnthropicKey()): Simulator {
  if (key) return apiSimulator(sheet, key);
  warnBedrockOnce('the simulated humans');
  return bedrockSimulator(sheet);
}

/**
 * The stub `--dry` uses. No network, no model, no AWS.
 *
 * It answers from the sheet by keyword, which is enough to drive the
 * orchestration through every branch, and it says so: a dry run's transcript is
 * marked dry and is never scored or reported as a real rehearsal.
 */
export function cannedSimulator(sheet: FactSheet): Simulator {
  let turn = 0;
  return {
    async reply(_history, assistantSaid) {
      turn++;
      const said = assistantSaid.toLowerCase();
      const link = assistantSaid.match(/https?:\/\/\S+/)?.[0];
      if (link && /press|link|page|open/.test(said)) return `[[PRESS ${link}]]`;
      if (/pin/.test(said)) return 'ok, I will do it myself then.';
      // The figure read back at the door, answered the way the sheet answers it.
      if (/\bis \$?\d/.test(said) && /figure you gave|put there myself/.test(said)) {
        return sheet.side === 'seller' ? "yeah, $10 is what I said." : 'I never gave a figure.';
      }
      if (/photo|picture/.test(said)) return 'yeah I can send a photo of it.';
      if (/budget|pay|price|how much|offer|worth/.test(said)) {
        return sheet.side === 'buyer'
          ? 'not sure, what do they usually go for?'
          : "I wouldn't take less than $10 for it.";
      }
      if (/condition|how old|used|state/.test(said)) {
        return sheet.side === 'seller'
          ? 'used it about a year, good condition, spring only.'
          : 'used is fine by me.';
      }
      if (/make|model|which|what kind|brand/.test(said)) {
        return sheet.side === 'seller'
          ? "it's the ClubSport V3 brake performance spring."
          : "I've got the ClubSport V3 pedals.";
      }
      if (/post|deliver|ship|pick ?up|collect/.test(said)) {
        return sheet.side === 'seller'
          ? "happy to post anywhere in Australia, buyer pays postage."
          : 'posting is fine.';
      }
      if (/straight|best offer|kind of sale|asking price/.test(said)) {
        return sheet.side === 'seller' ? 'best offer I think.' : 'whatever works.';
      }
      return turn > 6 ? 'ok, thanks.' : 'sure.';
    },
  };
}
