import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { GetSecretValueCommand } from '@aws-sdk/client-secrets-manager';
import { secretsManager } from './aws.js';
import type { Config } from './config.js';

const here = dirname(fileURLToPath(import.meta.url));

let pool: pg.Pool | undefined;

export async function initDb(cfg: Config): Promise<pg.Pool> {
  if (pool) return pool;
  if (process.env.DATABASE_URL) {
    // Local test harness only (never set in deployed task definitions).
    pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 10 });
    return pool;
  }
  // The secret rotates (single-user rotation); fetch fresh credentials for
  // every new connection (cached briefly) so rotation never strands the pool.
  let cached: { s: any; at: number } | undefined;
  const fetchSecret = async () => {
    if (cached && Date.now() - cached.at < 30_000) return cached.s;
    const sec = await secretsManager.send(
      new GetSecretValueCommand({ SecretId: cfg.dbSecretArn }),
    );
    const s = JSON.parse(sec.SecretString ?? '{}');
    if (!s.host || !s.username || !s.password) {
      throw new Error('DB secret is missing host/username/password');
    }
    cached = { s, at: Date.now() };
    return s;
  };
  const s = await fetchSecret();
  const caPath = process.env.RDS_CA_BUNDLE ?? '/etc/osb/rds-global-bundle.pem';
  let ssl: pg.PoolConfig['ssl'];
  try {
    ssl = { ca: readFileSync(caPath, 'utf8'), rejectUnauthorized: true };
  } catch {
    if (process.env.DB_ALLOW_PLAINTEXT === '1') {
      ssl = undefined; // local test container only
    } else {
      throw new Error(`RDS CA bundle not found at ${caPath}`);
    }
  }
  pool = new pg.Pool({
    host: s.host,
    port: Number(s.port ?? 5432),
    user: s.username,
    password: async () => (await fetchSecret()).password as string,
    database: s.dbname ?? 'osb',
    max: 10,
    ssl,
    // LIMITS, SO ONE STUCK THING CANNOT HOLD A CONNECTION FOR EVER (review
    // M21, 4 December 2026). Ten connections serve every request and worker
    // in this task: a failover, a lock nobody lets go of or a transaction left
    // open used to keep one of them until the task died. A minute is far past
    // any statement the service runs; the migrations lift it for themselves.
    //
    // THE CONNECT WAIT COVERS A RESUME (21 December 2026). Both databases may
    // pause when idle (minimum capacity 0), and the first connection after a
    // pause waits while the database wakes: about 15 seconds, and longer after
    // a day asleep. Ten seconds turned that wait into a failed request, so the
    // wait is 45 seconds: long enough for a resume, and still well inside the
    // load balancer's 60-second idle timeout.
    connectionTimeoutMillis: 45_000,
    statement_timeout: 60_000,
    idle_in_transaction_session_timeout: 60_000,
  });
  // An idle connection the database drops (a failover, a restart) is reported
  // here. Without a listener it was an unhandled 'error' event, which ends the
  // process. The pool replaces the connection on its own.
  pool.on('error', (e: any) => {
    // eslint-disable-next-line no-console
    console.error(JSON.stringify({ event: 'db-pool-error', code: e?.code ?? null, message: String(e?.message ?? e).slice(0, 200) }));
  });
  return pool;
}

export function getPool(): pg.Pool {
  if (!pool) throw new Error('db not initialised');
  return pool;
}

/**
 * Is there a database at all in this process?
 *
 * One caller, and it is a narrow one: the suspension check stands in front of
 * every door, and there are processes that legitimately run without a database
 * — the pure harnesses that exercise the pipe's own logic. Asking whether a
 * process HAS a database is a different question from asking a database that is
 * having a bad day, and this answers only the first: a query that fails against
 * a real pool still fails, and a failed check is a hold rather than a pass.
 */
export function dbConfigured(): boolean {
  return !!pool;
}

/** Run SQL migrations under an advisory lock (safe with multiple tasks). */
export async function migrate(): Promise<void> {
  const p = getPool();
  const client = await p.connect();
  try {
    // A migration may rebuild a table or an index: no statement limit here.
    await client.query('SET statement_timeout = 0');
    await client.query('SELECT pg_advisory_lock(772001)');
    await client.query(
      `CREATE TABLE IF NOT EXISTS schema_migrations (
         name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())`,
    );
    // Works compiled (dist/src/db.js), via tsx (src/db.ts), and from cwd.
    const candidates = [
      join(here, '..', '..', 'migrations'),
      join(here, '..', 'migrations'),
      join(process.cwd(), 'migrations'),
    ];
    const dir = candidates.find((d) => {
      try {
        return readdirSync(d).some((f) => f.endsWith('.sql'));
      } catch {
        return false;
      }
    });
    if (!dir) throw new Error('migrations directory not found');
    const files = readdirSync(dir).filter((f) => f.endsWith('.sql')).sort();
    for (const f of files) {
      const done = await client.query('SELECT 1 FROM schema_migrations WHERE name = $1', [f]);
      if (done.rowCount) continue;
      const sql = readFileSync(join(dir, f), 'utf8');
      await client.query('BEGIN');
      try {
        await client.query(sql);
        await client.query('INSERT INTO schema_migrations (name) VALUES ($1)', [f]);
        await client.query('COMMIT');
      } catch (e) {
        await client.query('ROLLBACK');
        throw e;
      }
    }
  } finally {
    await client.query('SELECT pg_advisory_unlock(772001)').catch(() => {});
    await client.query('RESET statement_timeout').catch(() => {});
    client.release();
  }
}
