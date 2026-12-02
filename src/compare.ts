import { env } from './config.js';
import { cloudflareClient, safeError } from './cloudflare.js';
import { getDaily, getSites, makePool } from './db.js';
import { dateRange, shiftDay, startKst, todayKst } from './dates.js';
async function main() {
  const pool = makePool(env('DATABASE_URL'), 1);
  try {
    const cf = cloudflareClient(env('CLOUDFLARE_ANALYTICS_API_TOKEN'));
    const now = new Date(),
      end = todayKst(now),
      start = shiftDay(end, -30),
      last = shiftDay(end, -1);
    const sites = await getSites(pool);
    for (const site of sites) {
      const rows = await getDaily(pool, site, start, last);
      if (rows.length !== dateRange(start, last).length) {
        console.warn('[compare] incomplete window', {
          site: site.siteKey,
          start,
          last,
          rows: rows.length,
        });
        process.exitCode = 1;
        continue;
      }
      const settings = await cf.settings(site.accountId);
      const direct = await cf.visits(
        site,
        startKst(start),
        startKst(end),
        settings,
        now,
      );
      const sum = rows.reduce((n, r) => n + r.visits, 0);
      console.info('[compare] completed KST days', {
        site: site.siteKey,
        start,
        last,
        providerPeriod: direct,
        dailySnapshotSum: sum,
        difference: sum - direct,
        oldestObservation: rows.map((r) => r.observedAt).sort()[0],
      });
    }
  } finally {
    await pool.end();
  }
}
main().catch((e) => {
  console.error('[compare] failed', safeError(e));
  process.exitCode = 1;
});
