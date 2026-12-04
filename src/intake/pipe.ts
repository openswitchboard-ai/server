/**
 * The pipe. Everything one person hands the switchboard for another person to
 * see goes through here: intake -> checks -> verdict -> ledger -> deliver
 * (docs/trust-and-safety.md).
 *
 * WHAT STEP ONE IS. The checks that already existed, in one place, deciding
 * exactly what they decided before. The wire-level answers at the three doors
 * that have callers — a posting refused for its category, a message refused
 * for carrying a figure, a photo refused because the page could not clean it —
 * are the same answers, word for word. The suite is the proof.
 */
import { contactDetails } from './checks/contactDetails.js';
import { denyListPath } from './checks/denyListPath.js';
import { messageSafety, SAFETY_REVIEW_REASON, UNREADABLE_DETAIL } from './checks/messageSafety.js';
import { modelScreen } from './checks/modelScreen.js';
import { moneyFigure } from './checks/moneyFigure.js';
import { photoHashMatch } from './checks/photoHashMatch.js';
import { photoMetadata } from './checks/photoMetadata.js';
import { photoModeration } from './checks/photoModeration.js';
import { SUSPENDED_REASON_CODE, suspended } from './checks/suspended.js';
import { ledgerFromConfig } from '../safety/ledger.js';
import { isSafetyReviewVerdict, openSafetyReview } from '../safety/reviews.js';
import { type Check, type CheckResult, type IntakeItem, type Ledger, type Verdict } from './types.js';
import type { Config } from '../config.js';

/**
 * Every check, in the order they run. Cheap and deterministic before slow and
 * paid for: a category the deny list already refuses never costs a model call.
 *
 * `suspended` is FIRST, at every door. It is the one check whose answer does
 * not depend on the item at all, and an account the operator has stopped must
 * not cost the switchboard a category lookup, let alone a model call.
 */
export const CHECKS: Check[] = [
  suspended,
  denyListPath,
  modelScreen,
  moneyFigure,
  // Deterministic like the figure rule and beside it: an address or a phone
  // number in a message goes back before any model is paid to read it.
  contactDetails,
  photoMetadata,
  // Before the moderation call, and not to save the money. A known-image match
  // is an identification rather than an opinion, and it must not depend on a
  // second machine having an opinion first: a photo Rekognition refused would
  // never have been hashed at all (checks/photoHashMatch.ts).
  photoHashMatch,
  photoModeration,
  // Last of all, and on purpose: it is the one check that cannot refuse, so
  // nothing is ever bought by running it ahead of a check that can. A message
  // going back for a figure or a contact detail is still read by it, after
  // the refusal (READ_AFTER_REFUSAL below); any other refusal never costs
  // this call.
  messageSafety,
];

/** The checks that stand at one door. */
export function checksForDoor(door: IntakeItem['door'], checks: Check[] = CHECKS): Check[] {
  return checks.filter((c) => c.doors.includes(door));
}

/**
 * The doors where a refusal becomes a HOLD (docs/trust-and-safety.md, step 5).
 *
 * One door is on this list, and the reason it is here rather than being an
 * exception buried in the report code: a report is never refused for its
 * words. The money-figure rule and the personal-details screen are worth
 * RUNNING on a report — somebody frightened enough to report a stranger may
 * well type a phone number or a price into the box — but the answer to either
 * of them is to hold the words for a person to read, never to hand the report
 * back and ask them to phrase it better. Refusing a report is the one refusal
 * this system must not make.
 *
 * A hold keeps the body in the ledger, where a refusal would have kept only
 * the reason code; so the words are still there to be read under the ordinary
 * two-keyholder ceremony, which is exactly where the words of a report belong.
 */
export const REFUSAL_FREE_DOORS: ReadonlySet<IntakeItem['door']> = new Set(['report']);

/**
 * THE REFUSALS THE GROOMING CHECK STILL READS (review L10; Lachlan, 4 December
 * 2026). "Text me on 04…" is refused for its phone number before the safety
 * classifier is paid to read it, and a refusal keeps no words. That is right
 * for almost every such message and wrong for the one aimed at a young person,
 * which used to leave no trace at all. So a message turned back for a figure or
 * a contact detail is still read by `messageSafety`. It goes back either way.
 * Only if the classifier FLAGS it are its words kept, sealed in the ledger, and
 * a safety review opened, the same as a flagged message that went through.
 * Anything else refused keeps the reason code and nothing more, as before. A
 * verdict the model could not give is not a flag here: nothing was delivered,
 * so there is nothing for the unreadable case to guard.
 */
export const READ_AFTER_REFUSAL: ReadonlySet<string> = new Set(['moneyFigure', 'contactDetails']);

export interface IntakeOptions {
  ledger?: Ledger;
  /** For the suite: run against a different set of checks. */
  checks?: Check[];
  /** Where the operator's one-line safety-review notice goes. Defaults to
   *  console.warn, which is where every other operator line in this system
   *  goes; the suite passes its own so it can read what was said. */
  warn?: (line: string) => void;
}

/**
 * Run the checks for this item's door and fold them into one verdict.
 *
 *  - The first refusal ends it. Nothing after a refusal can change the answer,
 *    and running it would spend money on an item that is already going back.
 *  - A check that THROWS is a HOLD, never a pass. A screen that could not
 *    reach its model has not said the item is fine, and the difference between
 *    "looked and found nothing" and "could not look" is the whole point.
 *  - Otherwise, any hold holds, and silence from every check is a pass.
 */
export async function runIntake(
  cfg: Config | undefined,
  item: IntakeItem,
  opts: IntakeOptions = {},
): Promise<Verdict> {
  // The thirty-day ledger where this deployment has a safety public key, and
  // nothing at all where it does not (src/safety/ledger.ts).
  const ledger = opts.ledger ?? ledgerFromConfig(cfg);
  const results: CheckResult[] = [];
  // At a refusal-free door a check that refuses is heard as a hold instead,
  // before anything else reads the result — so the run does not stop, the
  // verdict is a hold, and the ledger keeps the body.
  //
  // The one thing it does not soften is a suspended account: that refusal is
  // about who is at the door rather than about what they wrote, and a door
  // shut to an account is shut to its report as well.
  const soften = (r: CheckResult): CheckResult =>
    REFUSAL_FREE_DOORS.has(item.door) &&
    r.outcome === 'refuse' &&
    r.reason_code !== SUSPENDED_REASON_CODE
      ? { ...r, outcome: 'hold' }
      : r;
  for (const check of checksForDoor(item.door, opts.checks ?? CHECKS)) {
    let result: CheckResult;
    try {
      result = soften(await check.run(item, cfg));
    } catch (e: any) {
      result = {
        name: check.name,
        outcome: 'hold',
        reason_code: 'check-failed',
        detail: e?.message ? String(e.message) : 'the check threw',
        error: e,
      };
    }
    results.push(result);
    if (result.outcome === 'refuse') break;
  }
  const refusal = results.find((r) => r.outcome === 'refuse');
  if (refusal && READ_AFTER_REFUSAL.has(refusal.name)) {
    const safety = checksForDoor(item.door, opts.checks ?? CHECKS).find(
      (c) => c.name === 'messageSafety',
    );
    if (safety && !results.some((r) => r.name === 'messageSafety')) {
      try {
        const r = await safety.run(item, cfg);
        if (
          r.outcome === 'hold' &&
          r.reason_code === SAFETY_REVIEW_REASON &&
          r.detail !== UNREADABLE_DETAIL
        ) {
          results.push(r);
        }
      } catch {
        /* the message is going back either way; a read that failed keeps nothing */
      }
    }
  }
  const decisive =
    results.find((r) => r.outcome === 'refuse') ?? results.find((r) => r.outcome === 'hold');
  const verdict: Verdict = {
    outcome: decisive?.outcome ?? 'pass',
    ...(decisive?.reason_code ? { reason_code: decisive.reason_code } : {}),
    ...(decisive?.plain_words ? { plain_words: decisive.plain_words } : {}),
    checks: results,
  };
  // The ledger can never change the verdict, so it is awaited and its own
  // failure swallowed: losing evidence is bad, and refusing to carry something
  // because the evidence store hiccuped is worse.
  let entryId: string | undefined;
  try {
    entryId = (await ledger.recordVerdict(item, verdict)) || undefined;
  } catch {
    /* the verdict stands */
  }
  // A message the safety classifier flagged opens a review for a person, holds
  // the entries behind that introduction ninety days, and puts one line in
  // front of the operator (src/safety/reviews.ts). It happens HERE rather than
  // in the check because the ledger entry id — the only handle anybody has on
  // the words — is not known until the line above.
  //
  // It changes nothing about the verdict, and the message goes out either way:
  // a hold at the message door is a flag, never a stall.
  if (isSafetyReviewVerdict(verdict)) {
    try {
      await openSafetyReview(item, verdict, entryId, { warn: opts.warn });
    } catch {
      /* the message is already through; a flag that would not insert is not a reason to stop it */
    }
  }
  return verdict;
}

/** The check that decided the verdict, where one did. */
export function decidingCheck(verdict: Verdict): CheckResult | undefined {
  return (
    verdict.checks.find((r) => r.outcome === 'refuse') ??
    verdict.checks.find((r) => r.outcome === 'hold')
  );
}

export * from './types.js';
