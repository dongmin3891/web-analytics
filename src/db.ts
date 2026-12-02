import { createRequire } from 'node:module';
import { safeCount } from './dates.js';
import type { Daily, Site } from './types.js';
export type Row = Record<string, unknown>;
export interface Queryable {
  query(
    sql: string,
    values?: unknown[],
  ): Promise<{ rows: Row[]; rowCount: number | null }>;
}
export interface Connection extends Queryable {
  release(): void;
}
export interface Pool extends Queryable {
  connect(): Promise<Connection>;
  end(): Promise<void>;
  on(name: 'error', callback: (error: Error) => void): void;
}
export function makePool(connectionString: string, max = 3): Pool {
  // The pg runtime is loaded lazily so pure logic and HTTP tests need no database.
  const require = createRequire(import.meta.url);
  const { Pool: PgPool } = require('pg') as {
    Pool: new (config: Record<string, unknown>) => Pool;
  };
  const pool = new PgPool({
    connectionString,
    max,
    connectionTimeoutMillis: 5000,
    idleTimeoutMillis: 10000,
    statement_timeout: 15000,
    query_timeout: 20000,
    application_name: 'web-analytics',
  });
  pool.on('error', (e) =>
    console.error('[db] idle pool error', { type: e.name }),
  );
  return pool;
}
function asString(v: unknown): string {
  if (typeof v !== 'string') throw new Error('Invalid DB value');
  return v;
}
export function toSite(r: Row): Site {
  return {
    siteKey: asString(r.site_key),
    accountId: asString(r.account_id),
    siteTag: asString(r.site_tag),
    hostname: asString(r.hostname),
    coverageStart: asString(r.coverage_start),
  };
}
export function toDaily(r: Row): Daily {
  return {
    visitDate: asString(r.visit_date),
    visits: safeCount(r.visits),
    observedAt: asString(r.observed_at),
    finalizedAt: r.finalized_at === null ? null : asString(r.finalized_at),
  };
}
export const siteFields =
  'site_key, account_id, site_tag, hostname, coverage_start::text AS coverage_start';
export async function getSites(db: Queryable): Promise<Site[]> {
  return (
    await db.query(
      `SELECT ${siteFields} FROM public.sites WHERE enabled ORDER BY site_key`,
    )
  ).rows.map(toSite);
}
export function identity(s: Site): string[] {
  return [s.accountId, s.siteTag, s.hostname];
}
// Keep all six fractional digits when copying or comparing source observations.
export const dailyFields = `visit_date::text AS visit_date, visits::text AS visits,
  to_char(observed_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS observed_at,
  to_char(finalized_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS finalized_at`;
export async function getDaily(
  db: Queryable,
  site: Site,
  start: string,
  end: string,
): Promise<Daily[]> {
  return (
    await db.query(
      `SELECT ${dailyFields} FROM public.cloudflare_rum_daily_visits WHERE account_id=$1 AND site_tag=$2 AND hostname=$3 AND visit_date BETWEEN $4::date AND $5::date ORDER BY visit_date`,
      [...identity(site), start, end],
    )
  ).rows.map(toDaily);
}
export const UPSERT_SQL = `INSERT INTO public.cloudflare_rum_daily_visits (account_id,site_tag,hostname,visit_date,visits,observed_at,finalized_at) VALUES ($1,$2,$3,$4::date,$5,$6::timestamptz,$7::timestamptz)
ON CONFLICT (account_id,site_tag,hostname,visit_date) DO UPDATE SET visits=EXCLUDED.visits, observed_at=EXCLUDED.observed_at, finalized_at=EXCLUDED.finalized_at
WHERE cloudflare_rum_daily_visits.observed_at < EXCLUDED.observed_at
  AND ($8::boolean OR EXCLUDED.finalized_at IS NOT NULL OR
       (cloudflare_rum_daily_visits.finalized_at IS NULL AND EXCLUDED.visits >= cloudflare_rum_daily_visits.visits))`;
// Legacy imports copy source snapshots verbatim for migration verification.
export async function saveDaily(
  db: Queryable,
  site: Site,
  row: Daily,
  source: 'collector' | 'legacy' = 'collector',
) {
  return (
    (
      await db.query(UPSERT_SQL, [
        ...identity(site),
        row.visitDate,
        row.visits,
        row.observedAt,
        row.finalizedAt,
        source === 'legacy',
      ])
    ).rowCount === 1
  );
}
export async function transaction<T>(
  pool: Pool,
  mode: 'read' | 'write',
  work: (c: Connection) => Promise<T>,
): Promise<T> {
  const c = await pool.connect();
  try {
    await c.query(
      mode === 'read'
        ? 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY'
        : 'BEGIN',
    );
    const out = await work(c);
    await c.query('COMMIT');
    return out;
  } catch (e) {
    await c.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    c.release();
  }
}
