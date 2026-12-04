/**
 * Demand-pulse aggregates: the data layer for 0.E digests and 0.G party
 * line/trends. PUBLIC: served at /public/pulse (publicApi.ts), so the floor
 * below is what stands between one person and the open web.
 *
 * K-ANONYMITY FLOOR (k >= 10, hard), counted in PEOPLE (review L11,
 * 4 December 2026; it counted postings, so one person's ten-card list made a
 * public cell on its own):
 *  - a (category, geo_bucket) cell is materialised ONLY when at least K_ANON
 *    different people hold open cards in it. Cells under the floor are
 *    ABSENT from the table - never zeroed, never rounded;
 *  - the cell is the first four characters of a geohash (a named place is
 *    stored at four already, and normalise.ts now keeps a bare one to four),
 *    so an old, more precise bucket never makes a cell of its own;
 *  - within a materialised row, matches_created and median_seconds_to_match
 *    are NULL unless the cell independently has >= K_ANON matches in the
 *    trailing 30 days (a small match count over a big card population would
 *    otherwise leak).
 * Counts are exact and real - the floor removes rows, it never fudges them.
 *
 * Cell definition: a card sits in the cell of its OWN (category, geo bucket).
 * A match is attributed to the cell of its WANT card (demand-oriented pulse),
 * and time-to-match is match.created_at - WANT card.created_at.
 */
import { getPool } from '../db.js';

export const K_ANON = 10;

/** A card's pulse cell: a geohash kept to four characters; any other bucket as it is. */
const CELL_SQL = (geo: string) =>
  `CASE WHEN (${geo}->>'bucket') ~ '^[0-9b-hjkmnp-z]+$' THEN left(${geo}->>'bucket', 4) ELSE ${geo}->>'bucket' END`;

/** Full rebuild, atomically, every 15 minutes (ops-queue 'pulse-refresh'). */
export async function refreshPulseAggregates(): Promise<number> {
  const pool = getPool();
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('DELETE FROM pulse_aggregates');
    const r = await client.query(
      `WITH open_cards AS (
         SELECT category, ${CELL_SQL('geo')} AS geo_bucket, type, account_id
         FROM cards
         WHERE lifecycle_state = 'PUBLISHED' AND expires_at > now()
           AND NOT paused_by_kill_switch
       ),
       cells AS (
         SELECT category, geo_bucket,
                count(*) FILTER (WHERE type = 'WANT')::int AS open_want_count,
                count(*) FILTER (WHERE type = 'HAVE')::int AS open_have_count,
                count(DISTINCT account_id)::int AS people
         FROM open_cards
         GROUP BY category, geo_bucket
       ),
       match_cells AS (
         SELECT w.category, ${CELL_SQL('w.geo')} AS geo_bucket,
                count(*)::int AS matches_created,
                count(DISTINCT m.account_want)::int AS wanting_people,
                percentile_cont(0.5) WITHIN GROUP
                  (ORDER BY EXTRACT(EPOCH FROM (m.created_at - w.created_at)))
                  AS median_seconds_to_match
         FROM matches m JOIN cards w ON w.id = m.card_want
         WHERE m.created_at > now() - interval '30 days'
         GROUP BY 1, 2
       )
       INSERT INTO pulse_aggregates
         (category, geo_bucket, open_want_count, open_have_count,
          matches_created, median_seconds_to_match, computed_at)
       SELECT c.category, c.geo_bucket, c.open_want_count, c.open_have_count,
              CASE WHEN mc.matches_created >= ${K_ANON} AND mc.wanting_people >= ${K_ANON} THEN mc.matches_created END,
              CASE WHEN mc.matches_created >= ${K_ANON} AND mc.wanting_people >= ${K_ANON} THEN mc.median_seconds_to_match END,
              now()
       FROM cells c
       LEFT JOIN match_cells mc
         ON mc.category = c.category AND mc.geo_bucket = c.geo_bucket
       WHERE c.people >= ${K_ANON}`,
    );
    await client.query('COMMIT');
    return r.rowCount ?? 0;
  } catch (e) {
    await client.query('ROLLBACK');
    throw e;
  } finally {
    client.release();
  }
}

export interface PulseRow {
  category: string;
  geo_bucket: string;
  open_want_count: number;
  open_have_count: number;
  matches_created: number | null;
  median_seconds_to_match: number | null;
  computed_at: Date;
}

/**
 * Internal read API. Every row returned already satisfies the k-floor by
 * construction (the refresh materialises nothing below it).
 */
export async function readPulse(filter?: {
  categoryPrefix?: string;
  geoBucket?: string;
  limit?: number;
}): Promise<PulseRow[]> {
  const clauses: string[] = [];
  const params: any[] = [];
  if (filter?.categoryPrefix) {
    params.push(`${filter.categoryPrefix}%`);
    clauses.push(`category LIKE $${params.length}`);
  }
  if (filter?.geoBucket) {
    params.push(filter.geoBucket);
    clauses.push(`geo_bucket = $${params.length}`);
  }
  const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
  const limit = Math.min(filter?.limit ?? 200, 1000);
  const r = await getPool().query(
    `SELECT * FROM pulse_aggregates ${where}
     ORDER BY open_want_count + open_have_count DESC LIMIT ${limit}`,
    params,
  );
  return r.rows;
}
