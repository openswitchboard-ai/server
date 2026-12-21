/** Environment-driven configuration. Fails fast when a required value is missing. */
import { JEV_ENDPOINT, JEV_MODEL } from './shadow/jev.js';

function required(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`missing required env var ${name}`);
  return v;
}

/**
 * A whole number from the environment, held to a range.
 *
 * A boot failure rather than a silent fallback, because the values that come
 * through here decide how long a human's go-ahead lasts: a typo that quietly
 * became the default would leave an operator believing they had changed
 * something they had not. An unset variable is not a typo, so absence takes
 * the default without complaint.
 */
export function inRange(
  raw: string | undefined,
  fallback: number,
  min: number,
  max: number,
  name: string,
): number {
  const v = (raw ?? '').trim();
  if (!v) return fallback;
  const n = Number(v);
  if (!Number.isInteger(n) || n < min || n > max) {
    throw new Error(`${name} must be a whole number between ${min} and ${max}`);
  }
  return n;
}

export interface Quotas {
  /** Max simultaneously non-terminal (pending/active/latent) cards per account. */
  maxOpenCards: number;
  /** Max publishes (publish_intent + amend_intent re-screens) per rolling 24h. */
  maxPublishesPerDay: number;
  /** Max offers proposed per rolling hour per account (RATE_LIMITED_OFFERS). */
  maxOffersPerHour: number;
  /** One ceiling over every write tool together, per account, per rolling
   *  hour: send_message, publish_intent, respond, settle and refine_intent. It
   *  sits above the per-thing limits rather than replacing them. */
  maxWritesPerHour: number;
  /**
   * Max list items one account may hold, pending or up, across all its lists
   * (domain/lists.ts). Separate from and in addition to maxOpenCards: a list
   * item never counts against the open postings, and a posting never counts
   * against this.
   */
  maxListItems: number;
}

export interface Config {
  envName: 'dev' | 'prod';
  port: number;
  publicOrigin: string;
  /** Origin of the human-facing pages (separate hostname, same service). */
  counterOrigin: string;
  /** Hostnames this service used to serve the human pages on. A request
   *  arriving on one is 308'd to the same path on counterOrigin, so links
   *  already sent out keep working. */
  legacyCounterHosts: string[];
  /** Secrets Manager secret holding {link_hmac_key, cookie_key}; unset only
   *  when both COUNTER_LINK_HMAC_KEY and COUNTER_COOKIE_KEY are provided
   *  directly (local test harness). */
  counterKeysSecretArn?: string;
  /** PARAMETER STORE FIRST (cost review item 8, 22 December 2026). The
   *  hand-made secrets move to encrypted Parameter Store entries holding the
   *  same value. Each one named here is read first; while it does not exist
   *  yet, the Secrets Manager secret above or below is read instead
   *  (src/storedSecret.ts). The fallback goes once the old secrets are gone. */
  storedParams: {
    counterKeys?: string;
    jev?: string;
    knownImage?: string;
    stripe?: string;
    /** In anthropicKeyRegion, like the secret it replaces. */
    anthropicKey?: string;
  };
  /** From address for all emails (SES; domain identity is verified). */
  sesFrom: string;
  /** Reply-to for all emails (a monitored human mailbox). */
  sesReplyTo: string;
  /** SES configuration set — carries every send so bounce/complaint events
   *  reach the SNS -> SQS pipeline (0.E). */
  sesConfigurationSet: string;
  /** Region the SES client talks to. Defaults to the app region; prod points
   *  at us-west-2, which is where this account holds SES production access
   *  (us-east-1 is still sandboxed). */
  sesRegion: string;
  /** Role in another account of the organisation (holds SES production
   *  access, has openswitchboard.ai verified) that the SES client assumes.
   *  SES enforces the sandbox on the CALLING account, so on that path the
   *  call itself must come from the host's credentials; sending authorization
   *  alone is not enough. Unset — dev, and prod since 2026-09-06 — means our
   *  own credentials on our own identity (see infra/host-ses/README.md). */
  sesAssumeRoleArn?: string;
  /** SQS queue receiving SES bounce/complaint/delivery events (0.E). */
  emailEventsQueueUrl: string;
  dbSecretArn: string;
  screeningQueueUrl: string;
  matchingQueueUrl: string;
  opsQueueUrl: string;
  consentLogBucket: string;
  identityKeyArn: string;
  bedrockModelId: string;
  /** The same Haiku through the Claude API (src/claude.ts); Bedrock stands behind it. */
  anthropicModel: string;
  /** The Secrets Manager secret holding the Claude API key, a plain string. Unset = Bedrock only. */
  anthropicKeySecret?: string;
  /** The region that secret lives in. */
  anthropicKeyRegion: string;
  /** Titan Text Embeddings v2 (1024-dim) - the matching engine's embedder. */
  bedrockEmbedModelId: string;
  /** 'open': anyone can register on the human pages with a verified email.
   *  'closed': the pages show "registration opens at launch".
   *  'dev-bootstrap': open, and the ops queue may also mint accounts (dev only). */
  registrationMode: 'open' | 'dev-bootstrap' | 'closed';
  region: string;
  quotas: Quotas;
  /** How many reports one account may file in a rolling 24 hours
   *  (src/safety/reports.ts). Paces the act, never the person. */
  maxReportsPerDay: number;
  /** How many messages one side may send on one introduction before its human
   *  is asked again whether to keep going (domain/conversationWindow.ts).
   *  Consent to talk is a thing that runs out rather than a thing given once. */
  conversationBudgetMessages: number;
  /** And how long that same press is good for, in days, whichever ends first. */
  conversationBudgetDays: number;
  docsBase: string;
  /** Secrets Manager secret holding {secret_key, webhook_secret?} for the
   *  env's Stripe account. Unset = settlement handling is OFF for this
   *  deployment (the service runs normally; `settle` answers
   *  SETTLEMENT_UNAVAILABLE). Prod stays unset until a prod Stripe account
   *  exists. */
  stripeSecretArn?: string;
  /** WORM evidence bucket (Object Lock; 90-day retention) for settlement
   *  evidence snapshots. Required whenever stripeSecretArn is set. */
  evidenceBucket?: string;
  /** The bucket photos cross in, on an open conversation and nowhere else: no
   *  Object Lock and no versions, because these delete themselves (see
   *  domain/channelPhoto.ts). Unset means photos are off in this deployment,
   *  and the page says so rather than failing. */
  photoBucket?: string;
  /** Whether a photo is looked at by Rekognition before it is delivered
   *  (intake/checks/photoModeration.ts). Derived, not its own switch: it is on
   *  exactly where photos are on, because a deployment that carries photos
   *  without the look is not a deployment this code offers. */
  photoModeration: boolean;
  /** Whether the words of a message are read for grooming, exploitation and
   *  threats before they go on (intake/checks/messageSafety.ts). ON unless
   *  `MESSAGE_SAFETY=off`, which is the one way to stop paying for a Haiku
   *  call per message. It never blocks a conversation either way: the check
   *  only ever holds for review, and a hold at that door still delivers. */
  messageSafety: boolean;
  /** Platform fee, percent of the settlement amount. Kept as a parameter and
   *  SET TO 0: the introductory fee is the flat one below. */
  settlementFeePercent: number;
  /** Flat introductory fee, in the settlement currency's minor unit (100 =
   *  $1.00). The BUYER pays it, itemised on the payment page as a line of its
   *  own; the seller receives the agreed amount in full. */
  settlementFeeFlatMinor: number;
  /** Stripe's percentage rate on a domestic card, as a percent (1.7 = 1.7%).
   *  The buyer's third line recovers this so the agreed amount plus our fee
   *  arrives whole. */
  settlementProcessingPercent: number;
  /** Stripe's fixed per-charge amount, in the settlement currency's minor
   *  unit (30 = $0.30). The other half of the same recovery. */
  settlementProcessingFixedMinor: number;
  /** How long the buyer has to confirm receipt or dispute after the seller
   *  declares handover. When the window runs out the held payment goes to the
   *  seller on the server's own clock. Both humans are told the date at
   *  handover and see it on the settlement page throughout. */
  settlementAutoReleaseDays: number;
  /** How long a frozen payment waits for the two humans to sort it out before
   *  the default rule decides it. Measured from the moment the dispute landed,
   *  and never restarted, so adding delivery tracking on day six leaves eight
   *  days rather than winding the clock back. */
  settlementDisputeDeadlockDays: number;
  /** How long the seller has to confirm they got a returned item back before
   *  silence refunds the buyer. Measured from the buyer marking it sent. */
  settlementReturnSilenceDays: number;
  /** How long a seller has to add delivery tracking after a dispute on the
   *  ground that a posted item never arrived. No tracking by then refunds the
   *  buyer the agreed amount. */
  settlementTrackingGraceDays: number;
  /** PEM of the PUBLIC half of the safety key, and only ever the public half.
   *  It is what lets the service write the thirty-day ledger it cannot read
   *  (src/safety/, docs/trust-and-safety.md). Unset = the ledger is off for
   *  this deployment: everything is still checked and refused as it always
   *  was, but nothing that passes is kept, so a report has no evidence behind
   *  it. The service says so once at startup rather than failing to boot. */
  safetyPublicKey?: string;
  /** Secrets Manager secret the known-image check's module reads
   *  (src/safety/knownImageCheck.ts). Unset = the known-image check is off
   *  for this deployment: the server says so once at boot, and a photo still
   *  goes through every other check before it is delivered. Set, and a photo
   *  is held whenever the module cannot answer. */
  knownImageSecretArn?: string;
  /** Where the optional known-image module sits, relative to the process. It
   *  is never in git (vendor/known-image/README.md). */
  knownImageModuleDir: string;
  /** Secrets Manager secret holding {apiKey} for TypeSafe AI's System One
   *  model (src/shadow/jev.ts). Unset = Jev is never asked. In dev it turns
   *  on the shadow trials (answers written down, nothing changes) and, with
   *  JEV_MATCHING on, the borderline judge. In prod the shadow trials refuse
   *  to start whatever is set; the key is used there only by the judge, and
   *  only once JEV_MATCHING=on and the osb/prod/jev secret exist. */
  jevSecretArn?: string;
  /** Where the shadow's questions are sent. A parameter only so the suite can
   *  point it at a stand-in; there is one real value and it is the default. */
  jevEndpoint: string;
  /** Which model answers them. Pinned by name rather than by version: this is
   *  a shadow, and a newer System One is what we would want to read about. */
  jevModel: string;
  /** HTTP Basic credential for the operator metrics page, as `user:password`.
   *  Unset = the /ops/metrics routes are never registered and the path 404s,
   *  the same spirit as the Stripe webhook on a deployment without Stripe. */
  opsMetricsBasicAuth?: string;
  /** The lean check_in sweep (domain/leanSweep.ts): the same sentences and
   *  the same named fields, without the copies. LEAN_SWEEP=on|off; unset is
   *  on in dev and off in prod, so the rehearsal ladder runs it first. */
  leanSweep: boolean;
  /** How many people whose lists meet this person's can be live with them at
   *  once (domain/pairings.ts). PAIRINGS_LIVE_PER_PERSON, 1 to 50, default 5.
   *  Optional so a test's config without it reads the default. */
  pairingsLivePerPerson?: number;
  /** JEV AS THE JUDGE ON THE BORDERLINE (founder, 29 September 2026;
   *  src/domain/jevJudge.ts). JEV_MATCHING=on|off; unset is ON in dev and OFF
   *  in prod. The hosted network has had it set on since 1 October 2026: one env
   *  var plus the osb/prod/jev secret (JEV_SECRET_ARN). Anything else set here
   *  is a boot failure. On with no JEV_SECRET_ARN is rules only, said at boot. */
  jevMatching: boolean;
  /** JEV HELPS CHOOSE THE SHELF AT THE DOOR (founder, 1 October 2026;
   *  src/domain/jevShelf.ts). JEV_SHELF=on|off; unset is ON in dev and OFF in
   *  prod. Off in prod until the privacy page says TypeSafe may also help
   *  choose a shelf. Needs JEV_SECRET_ARN like the judge; anything else set
   *  here is a boot failure. */
  jevShelf: boolean;
  /** SEALED CONTACT DETAILS (1 October 2026; domain/sealedContact.ts): the
   *  send-contact page, the receiving keys, and the refusal of an address or a
   *  phone number in the words. SEALED_CONTACT=on|off; unset is ON in dev and
   *  OFF in prod. The hosted network has had it set on since 2 October 2026.
   *  Absent on a hand-built config is off. */
  sealedContact?: boolean;
  /** WHEN THE WEBSITE'S LIVE NUMBERS SHOW (founder, 1 October 2026;
   *  src/publicApi.ts, /public/totals). Below postingsMin live wants and haves
   *  the site shows nothing at all; at or above it, the network total; once
   *  introductions in the last 30 days reach introsMin, that number too. A
   *  number under its threshold is never served. PUBLIC_TOTALS_POSTINGS_MIN
   *  (default 100) and PUBLIC_TOTALS_INTROS_MIN (default 25); neither may go
   *  below the k floor of 10. Absent on a hand-built config is the defaults. */
  publicTotals?: { postingsMin: number; introsMin: number };
  /** How many written lines the buying side may have standing on one
   *  introduction for the seller's human to confirm (domain/confirmLines.ts).
   *  MAX_CONFIRM_LINES, default 10. Absent on a hand-built config is the
   *  default. */
  maxConfirmLines?: number;
}

export function loadConfig(): Config {
  const envName = required('OSB_ENV');
  if (envName !== 'dev' && envName !== 'prod') throw new Error(`bad OSB_ENV ${envName}`);
  return {
    envName,
    port: Number(process.env.PORT ?? 8080),
    publicOrigin: required('PUBLIC_ORIGIN'),
    counterOrigin: required('COUNTER_ORIGIN'),
    legacyCounterHosts: (process.env.LEGACY_COUNTER_HOSTS ?? '')
      .split(',')
      .map((h) => h.trim().toLowerCase())
      .filter(Boolean),
    counterKeysSecretArn:
      process.env.COUNTER_LINK_HMAC_KEY && process.env.COUNTER_COOKIE_KEY
        ? process.env.COUNTER_KEYS_SECRET_ARN
        : required('COUNTER_KEYS_SECRET_ARN'),
    storedParams: {
      counterKeys: process.env.COUNTER_KEYS_PARAM || undefined,
      jev: process.env.JEV_PARAM || undefined,
      knownImage: process.env.KNOWN_IMAGE_PARAM || undefined,
      stripe: process.env.STRIPE_PARAM || undefined,
      anthropicKey: process.env.ANTHROPIC_KEY_PARAM || undefined,
    },
    sesFrom: process.env.SES_FROM ?? 'OpenSwitchboard <board@openswitchboard.ai>',
    sesReplyTo: process.env.SES_REPLY_TO ?? 'info@openswitchboard.ai',
    sesConfigurationSet: required('SES_CONFIGURATION_SET'),
    sesRegion: process.env.SES_REGION ?? process.env.AWS_REGION ?? 'us-east-1',
    sesAssumeRoleArn: process.env.SES_ASSUME_ROLE_ARN || undefined,
    emailEventsQueueUrl: required('EMAIL_EVENTS_QUEUE_URL'),
    dbSecretArn: required('DB_SECRET_ARN'),
    screeningQueueUrl: required('SCREENING_QUEUE_URL'),
    matchingQueueUrl: required('MATCHING_QUEUE_URL'),
    opsQueueUrl: required('OPS_QUEUE_URL'),
    consentLogBucket: required('CONSENT_LOG_BUCKET'),
    identityKeyArn: required('IDENTITY_KEY_ARN'),
    bedrockModelId: required('BEDROCK_MODEL_ID'),
    anthropicModel: process.env.ANTHROPIC_MODEL || 'claude-haiku-5-5',
    anthropicKeySecret: process.env.ANTHROPIC_KEY_SECRET || undefined,
    anthropicKeyRegion: process.env.ANTHROPIC_KEY_REGION || 'ap-southeast-2',
    bedrockEmbedModelId: process.env.BEDROCK_EMBED_MODEL_ID ?? 'amazon.titan-embed-text-v2:0',
    registrationMode: registrationModeFrom(process.env.REGISTRATION_MODE, envName),
    region: process.env.AWS_REGION ?? 'us-east-1',
    quotas: {
      // Newcomer defaults; config-driven via env overrides.
      maxOpenCards: Number(process.env.QUOTA_MAX_OPEN_CARDS ?? 20),
      maxPublishesPerDay: Number(process.env.QUOTA_MAX_PUBLISHES_PER_DAY ?? 10),
      maxOffersPerHour: Number(process.env.QUOTA_MAX_OFFERS_PER_HOUR ?? 6),
      maxWritesPerHour: Number(process.env.QUOTA_MAX_WRITES_PER_HOUR ?? 300),
      maxListItems: inRange(process.env.QUOTA_MAX_LIST_ITEMS, 500, 0, 100000, 'QUOTA_MAX_LIST_ITEMS'),
    },
    maxReportsPerDay: Number(process.env.MAX_REPORTS_PER_DAY ?? 5),
    conversationBudgetMessages: inRange(
      process.env.CONVERSATION_BUDGET_MESSAGES,
      40,
      1,
      1000,
      'CONVERSATION_BUDGET_MESSAGES',
    ),
    conversationBudgetDays: inRange(
      process.env.CONVERSATION_BUDGET_DAYS,
      7,
      1,
      365,
      'CONVERSATION_BUDGET_DAYS',
    ),
    docsBase: 'https://openswitchboard.ai/docs',
    stripeSecretArn: process.env.STRIPE_SECRET_ARN || undefined,
    evidenceBucket: process.env.EVIDENCE_BUCKET || undefined,
    photoBucket: process.env.PHOTO_BUCKET || undefined,
    photoModeration: !!(process.env.PHOTO_BUCKET || ''),
    messageSafety: (process.env.MESSAGE_SAFETY ?? 'on').trim().toLowerCase() !== 'off',
    settlementFeePercent: Number(process.env.SETTLEMENT_FEE_PERCENT ?? 0),
    settlementFeeFlatMinor: Number(process.env.SETTLEMENT_FEE_FLAT_MINOR ?? 100),
    settlementProcessingPercent: Number(process.env.SETTLEMENT_PROCESSING_PERCENT ?? 1.7),
    settlementProcessingFixedMinor: Number(process.env.SETTLEMENT_PROCESSING_FIXED_MINOR ?? 30),
    settlementAutoReleaseDays: Number(process.env.SETTLEMENT_AUTO_RELEASE_DAYS ?? 7),
    settlementDisputeDeadlockDays: Number(process.env.SETTLEMENT_DISPUTE_DEADLOCK_DAYS ?? 14),
    settlementReturnSilenceDays: Number(process.env.SETTLEMENT_RETURN_SILENCE_DAYS ?? 7),
    settlementTrackingGraceDays: Number(process.env.SETTLEMENT_TRACKING_GRACE_DAYS ?? 7),
    safetyPublicKey: safetyPublicKeyFrom(process.env.SAFETY_PUBLIC_KEY),
    // PHOTODNA_SECRET_ARN is the name this setting had before; it is still
    // read so that a task carrying only the old name keeps the check on.
    knownImageSecretArn:
      process.env.KNOWN_IMAGE_SECRET_ARN || process.env.PHOTODNA_SECRET_ARN || undefined,
    knownImageModuleDir: process.env.KNOWN_IMAGE_MODULE_DIR || 'vendor/known-image',
    jevSecretArn: process.env.JEV_SECRET_ARN || undefined,
    jevEndpoint: process.env.JEV_ENDPOINT || JEV_ENDPOINT,
    jevModel: process.env.JEV_MODEL || JEV_MODEL,
    opsMetricsBasicAuth: opsMetricsBasicAuthFrom(process.env.OPS_METRICS_BASIC_AUTH),
    leanSweep: leanSweepFrom(process.env.LEAN_SWEEP, envName),
    pairingsLivePerPerson: inRange(process.env.PAIRINGS_LIVE_PER_PERSON, 5, 1, 50, 'PAIRINGS_LIVE_PER_PERSON'),
    jevMatching: jevMatchingFrom(process.env.JEV_MATCHING, envName),
    jevShelf: jevShelfFrom(process.env.JEV_SHELF, envName),
    sealedContact: sealedContactFrom(process.env.SEALED_CONTACT, envName),
    maxConfirmLines: inRange(process.env.MAX_CONFIRM_LINES, 10, 1, 50, 'MAX_CONFIRM_LINES'),
    publicTotals: {
      // The floor of 10 is the k floor (domain/pulse.ts K_ANON): no public
      // number is ever smaller than it.
      postingsMin: inRange(
        process.env.PUBLIC_TOTALS_POSTINGS_MIN,
        100,
        10,
        1_000_000,
        'PUBLIC_TOTALS_POSTINGS_MIN',
      ),
      introsMin: inRange(
        process.env.PUBLIC_TOTALS_INTROS_MIN,
        25,
        10,
        1_000_000,
        'PUBLIC_TOTALS_INTROS_MIN',
      ),
    },
  };
}

/**
 * Settlement handling is on only when the deployment has a Stripe secret AND
 * an evidence bucket. Half-configured is a hard boot failure (NO-FALLBACKS):
 * a deployment that could take payments while unable to lock evidence must
 * not start.
 */
/** REGISTRATION_MODE wins when set to a known value; otherwise prod is closed
 *  and every other environment bootstraps. Opening prod is one env change. */
export function registrationModeFrom(
  raw: string | undefined,
  envName: string,
): 'open' | 'dev-bootstrap' | 'closed' {
  if (raw === 'open' || raw === 'closed' || raw === 'dev-bootstrap') return raw;
  return envName === 'prod' ? 'closed' : 'dev-bootstrap';
}

/**
 * LEAN_SWEEP wins when it says on or off; otherwise dev is lean and prod is
 * not. Anything else set there is a boot failure rather than a silent default,
 * for the same reason inRange above refuses a typo.
 */
export function leanSweepFrom(raw: string | undefined, envName: string): boolean {
  const v = (raw ?? '').trim().toLowerCase();
  if (!v) return envName === 'dev';
  if (v === 'on' || v === 'true' || v === '1') return true;
  if (v === 'off' || v === 'false' || v === '0') return false;
  throw new Error('LEAN_SWEEP must be on or off');
}

/** SEALED_CONTACT wins when it says on or off; otherwise dev is on and prod
 *  is off. Anything else is a boot failure, the same as LEAN_SWEEP. */
export function sealedContactFrom(raw: string | undefined, envName: string): boolean {
  const v = (raw ?? '').trim().toLowerCase();
  if (!v) return envName === 'dev';
  if (v === 'on') return true;
  if (v === 'off') return false;
  throw new Error('SEALED_CONTACT must be on or off');
}

/**
 * JEV_MATCHING wins when it says on or off; otherwise dev asks Jev and prod
 * does not. Prod stays off by default because what is sent to TypeSafe needs a
 * data-processing agreement and privacy wording first. Anything else set there
 * is a boot failure, the same as LEAN_SWEEP.
 */
export function jevMatchingFrom(raw: string | undefined, envName: string): boolean {
  const v = (raw ?? '').trim().toLowerCase();
  if (!v) return envName === 'dev';
  if (v === 'on') return true;
  if (v === 'off') return false;
  throw new Error('JEV_MATCHING must be on or off');
}

/**
 * JEV_SHELF wins when it says on or off; otherwise dev asks Jev about unsure
 * shelves and prod does not. Prod stays off by default until the privacy page
 * covers it. Anything else set there is a boot failure.
 */
export function jevShelfFrom(raw: string | undefined, envName: string): boolean {
  const v = (raw ?? '').trim().toLowerCase();
  if (!v) return envName === 'dev';
  if (v === 'on') return true;
  if (v === 'off') return false;
  throw new Error('JEV_SHELF must be on or off');
}

/**
 * The operator page's credential, as `user:password`. Absent is fine and means
 * the page does not exist. Present but malformed is a boot failure rather than
 * a page that quietly accepts anything: a colon is required, and so is a
 * password after it.
 */
export function opsMetricsBasicAuthFrom(raw: string | undefined): string | undefined {
  const v = (raw ?? '').trim();
  if (!v) return undefined;
  const i = v.indexOf(':');
  if (i === -1) {
    throw new Error('OPS_METRICS_BASIC_AUTH must be user:password');
  }
  if (!v.slice(0, i) || !v.slice(i + 1)) {
    throw new Error('OPS_METRICS_BASIC_AUTH must be user:password with both halves set');
  }
  return v;
}

/**
 * The safety key's public half, as it arrives. Absent is fine and means the
 * ledger is off. A PEM that has been through a parameter store often comes
 * back with its line breaks written out as `\n`, so those are put back; a
 * value that is not a PEM at all is left alone and refused later, by the
 * crypto, with a message that says what it got.
 */
export function safetyPublicKeyFrom(raw: string | undefined): string | undefined {
  const v = (raw ?? '').trim();
  if (!v) return undefined;
  return v.includes('\\n') ? v.replace(/\\n/g, '\n') : v;
}

export function settlementsConfigured(cfg: Config): boolean {
  if (cfg.stripeSecretArn && !cfg.evidenceBucket) {
    throw new Error('STRIPE_SECRET_ARN is set but EVIDENCE_BUCKET is missing');
  }
  return !!cfg.stripeSecretArn;
}
