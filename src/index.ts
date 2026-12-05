import { loadConfig, settlementsConfigured } from './config.js';
import { initDb, migrate } from './db.js';
import { initEnvelope } from './crypto.js';
import { ensureWebhookEndpoint, initStripe } from './stripe.js';
import { initCounterKeys } from './counter/keys.js';
import { useSharedLimiterStore } from './abuseLimit.js';
import { postgresLimiterStore } from './rateLimitStore.js';
import { buildApp } from './app.js';
import { startScreeningWorker } from './workers/screeningWorker.js';
import { startMatchingWorker } from './workers/matchingWorker.js';
import { startOpsWorker } from './workers/opsWorker.js';
import { startEmailEventsWorker } from './workers/emailEventsWorker.js';
import { warmCategoryCorpus } from './domain/categorySuggest.js';
import { fillIdentifierForms } from './domain/identifierBackfill.js';
import { warnIfLedgerDisabled } from './safety/ledger.js';
import { initKnownImageCheck, warnIfKnownImageCheckOff } from './safety/knownImageCheck.js';
import { initJev } from './shadow/jev.js';

async function main() {
  const cfg = loadConfig();
  // The DB may still be provisioning when the first task starts (initial
  // stack create) — retry with backoff instead of crash-looping into the
  // ECS deployment circuit breaker.
  const deadline = Date.now() + 10 * 60_000;
  for (;;) {
    try {
      await initDb(cfg);
      await migrate();
      break;
    } catch (e: any) {
      if (Date.now() > deadline) throw e;
      console.error(`db not ready (${e?.message}); retrying in 15s`);
      await new Promise((r) => setTimeout(r, 15_000));
    }
  }
  initEnvelope(cfg);
  await initCounterKeys(cfg);
  initStripe(cfg);
  initKnownImageCheck(cfg);

  const app = buildApp(cfg);
  const log = (msg: string, extra?: any) => app.log.info(extra ?? {}, msg);

  // The abuse limiters count in Postgres from here on, so every task shares
  // one window (N11; src/abuseLimit.ts). The keys are hashed under the counter
  // key, which is why this waits for initCounterKeys. A store error falls back
  // to this task's own count and is logged, never refused wholesale.
  useSharedLimiterStore(postgresLimiterStore, (msg, extra) => app.log.error(extra, msg));

  // The identifier lookup forms migration 073 left blank, written again from
  // the stored values (domain/identifierBackfill.ts). One empty read when
  // there are none; nothing waits on it, and a failure is retried next start.
  void fillIdentifierForms(log).catch((e: any) => app.log.error({ err: e?.message }, 'identifier-forms: pass failed'));

  if (settlementsConfigured(cfg)) {
    // Provision the Stripe webhook endpoint (idempotent). Settlements stay
    // unavailable (fail closed) until the signing secret is in hand; the
    // rest of the switchboard is unaffected by a Stripe outage at boot.
    const provision = async (attempt = 1): Promise<void> => {
      try {
        await ensureWebhookEndpoint(cfg);
        app.log.info('stripe webhook endpoint ready; settlements enabled');
      } catch (e: any) {
        app.log.error({ err: e?.message, attempt }, 'stripe webhook provisioning failed; retrying');
        setTimeout(() => void provision(attempt + 1), Math.min(60_000, 5_000 * attempt));
      }
    };
    void provision();
  } else {
    // Logged once at startup, by design: prod runs without a Stripe secret
    // until a prod Stripe account exists.
    app.log.info('settlements disabled: no Stripe secret configured for this deployment');
  }

  // One plain line where this deployment has no safety public key: everything
  // is still checked, and nothing that passes is kept.
  warnIfLedgerDisabled(cfg, (msg) => app.log.warn(msg));

  // And one where it has no known-image check, which is every deployment that
  // does not carry the optional module or has no secret for it. Nothing waits
  // on it: a photo arriving before the module is up simply asks again.
  void warnIfKnownImageCheckOff(cfg, (msg) => app.log.warn(msg));

  // And one line for the outside model this deployment may be quietly asking
  // for a second opinion. It says which of the two reasons it is off for,
  // because "nobody switched it on" and "a prod task somehow has the variable"
  // are very different things to find in a log (src/shadow/jev.ts).
  initJev(cfg, (msg) => app.log.info(msg));

  // Embed the taxonomy's open nodes once per process so a refused category
  // can name the closest open ones. Nothing waits on this: until it finishes,
  // suggestions come out of the lexical comparison instead.
  void warmCategoryCorpus(cfg, log);

  const stopScreening = startScreeningWorker(cfg, log);
  const stopMatching = startMatchingWorker(cfg, log);
  const stopOps = startOpsWorker(cfg, log);
  const stopEmailEvents = startEmailEventsWorker(cfg, log);

  const shutdown = async (sig: string) => {
    app.log.info({ sig }, 'shutting down');
    stopScreening();
    stopMatching();
    stopOps();
    stopEmailEvents();
    await app.close();
    process.exit(0);
  };
  // A promise nobody awaited that fails is logged, not left silent (review
  // M21). Node's default would end the task on it; a line in the log and the
  // task carrying on is what every other failure here does.
  process.on('unhandledRejection', (reason: any) => {
    app.log.error({ err: String(reason?.message ?? reason).slice(0, 300), code: reason?.code }, 'unhandled rejection');
  });
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGINT', () => void shutdown('SIGINT'));

  await app.listen({ port: cfg.port, host: '0.0.0.0' });
  app.log.info({ env: cfg.envName, port: cfg.port }, 'openswitchboard server up');
}

main().catch((e) => {
  console.error('fatal:', e);
  process.exit(1);
});
