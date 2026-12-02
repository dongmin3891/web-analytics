import {
  dailyFields,
  getDaily,
  identity,
  saveDaily,
  siteFields,
  toDaily,
  toSite,
  transaction,
  type Pool,
} from './db.js';
import { dateRange, shiftDay } from './dates.js';
import type { Site } from './types.js';

export class MigrationError extends Error {}
export async function importHistory(
  source: Pool,
  dest: Pool,
  sites: Site[],
  today: string,
  mode: 'initial' | 'catch-up',
) {
  // One consistent source snapshot, with no writes or schema changes to ddongmy.
  const batches = await transaction(source, 'read', async (c) => {
    const all = [];
    for (const site of sites) {
      const rows = (
        await c.query(
          `SELECT ${dailyFields} FROM public.site_rum_visit_stats WHERE account_id=$1 AND site_tag=$2 AND hostname=$3 AND visit_date <= $4::date ORDER BY visit_date`,
          [...identity(site), today],
        )
      ).rows.map(toDaily);
      const seen = new Set(rows.map((r) => r.visitDate));
      if (
        rows[0]?.visitDate !== site.coverageStart ||
        dateRange(site.coverageStart, shiftDay(today, -1)).some(
          (d) => !seen.has(d),
        )
      )
        throw new MigrationError(
          `Source historical coverage incomplete: ${site.siteKey}`,
        );
      all.push({ site, rows });
    }
    return all;
  });
  await transaction(dest, 'write', async (c) => {
    await c.query('SET LOCAL ROLE web_analytics_owner');
    for (const { site, rows } of batches) {
      await c.query(
        `INSERT INTO public.sites(site_key,account_id,site_tag,hostname,coverage_start) VALUES ($1,$2,$3,$4,$5::date) ON CONFLICT (site_key) DO NOTHING`,
        [site.siteKey, ...identity(site), site.coverageStart],
      );
      const r = (
        await c.query(
          `SELECT ${siteFields} FROM public.sites WHERE site_key=$1`,
          [site.siteKey],
        )
      ).rows[0];
      if (
        !r ||
        toSite(r).coverageStart !== site.coverageStart ||
        identity(toSite(r)).some((value, i) => value !== identity(site)[i])
      )
        throw new MigrationError('Target identity or coverage mismatch');
      let imported = 0;
      for (const row of rows) if (await saveDaily(c, site, row, 'legacy')) imported++;
      const copied = await getDaily(c, site, site.coverageStart, today);
      const byDate = new Map(copied.map((row) => [row.visitDate, row]));
      if (mode === 'initial' && copied.length !== rows.length)
        throw new MigrationError(
          'Unexpected destination date in initial import',
        );
      for (const row of rows) {
        const target = byDate.get(row.visitDate);
        if (
          !target ||
          (mode === 'initial' && target.observedAt !== row.observedAt) ||
          target.observedAt < row.observedAt ||
          (target.observedAt === row.observedAt &&
            (target.visits !== row.visits ||
              target.finalizedAt !== row.finalizedAt))
        )
          throw new MigrationError(
            `Migration verification failed: ${site.siteKey} ${row.visitDate}`,
          );
      }
      console.info('[migration] verified', {
        site: site.siteKey,
        sourceRows: rows.length,
        upserted: imported,
        destinationRows: copied.length,
        sourceTotal: rows.reduce((n, r) => n + BigInt(r.visits), 0n).toString(),
        destinationTotal: copied
          .reduce((n, r) => n + BigInt(r.visits), 0n)
          .toString(),
        sourceStart: rows[0]?.visitDate,
        sourceEnd: rows.at(-1)?.visitDate,
      });
    }
  });
  console.info('[migration] committed');
}
