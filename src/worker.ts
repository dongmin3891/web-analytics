import { env } from './config.js';
import { cloudflareClient, isThrottled, safeError } from './cloudflare.js';
import { getDaily, getSites, makePool, saveDaily } from './db.js';
import {
  assertDate,
  earliestCompleteDay,
  startKst,
  shiftDay,
  todayKst,
} from './dates.js';
import { planDates } from './plan.js';
import type { DatasetSettings } from './types.js';
async function main() {
  const mode = process.argv[2];
  if (mode !== 'today' && mode !== 'finalize' && mode !== 'backfill')
    throw new Error(
      'Usage: worker today|finalize|backfill [siteKey start end]',
    );
  const requested = mode === 'backfill' ? process.argv[3] : undefined;
  let range: { start: string; end: string } | undefined;
  if (mode === 'backfill') {
    if (!requested || !process.argv[4] || !process.argv[5])
      throw new Error('Backfill requires siteKey start end');
    range = {
      start: assertDate(process.argv[4]),
      end: assertDate(process.argv[5]),
    };
  }
  const pool = makePool(env('DATABASE_URL'), 2);
  const cf = cloudflareClient(env('CLOUDFLARE_ANALYTICS_API_TOKEN'));
  let failures = 0,
    saved = 0;
  try {
    const sites = (await getSites(pool)).filter(
      (s) => !requested || s.siteKey === requested,
    );
    if (!sites.length) throw new Error('No enabled site matches');
    const settingsByAccount = new Map<string, DatasetSettings>();
    sitesLoop: for (const site of sites) {
      try {
        let settings = settingsByAccount.get(site.accountId);
        if (!settings) {
          settings = await cf.settings(site.accountId);
          settingsByAccount.set(site.accountId, settings);
        }
        const now = new Date(),
          today = todayKst(now);
        const earliest = earliestCompleteDay(now, settings.retentionSeconds);
        const start =
          site.coverageStart > earliest ? site.coverageStart : earliest;
        const stored =
          mode === 'today'
            ? []
            : await getDaily(pool, site, start, shiftDay(today, -1));
        const days = planDates(mode, site, stored, settings, now, range);
        for (const day of days) {
          try {
            const observedAt = new Date();
            // A job crossing midnight must not query a partial new date for the old date.
            const end =
              day === todayKst(observedAt)
                ? observedAt
                : startKst(shiftDay(day, 1));
            const visits = await cf.visits(
              site,
              startKst(day),
              end,
              settings,
              observedAt,
            );
            const savedRow = await saveDaily(pool, site, {
              visitDate: day,
              visits,
              observedAt: observedAt.toISOString(),
              finalizedAt:
                day < todayKst(observedAt) ? observedAt.toISOString() : null,
            });
            if (!savedRow && day === todayKst(observedAt)) {
              console.info('[collector] kept existing snapshot', {
                site: site.siteKey,
                date: day,
                receivedVisits: visits,
                observedAt: observedAt.toISOString(),
              });
            }
            if (savedRow) saved++;
            console.info('[collector] date complete', {
              mode,
              site: site.siteKey,
              date: day,
              startsAt: startKst(day).toISOString(),
              endsAt: end.toISOString(),
              receivedVisits: visits,
              saved: savedRow,
            });
          } catch (e) {
            failures++;
            console.error('[collector] date failed', {
              mode,
              site: site.siteKey,
              date: day,
              ...safeError(e),
            });
            if (isThrottled(e)) break sitesLoop;
          }
        }
      } catch (e) {
        failures++;
        console.error('[collector] site failed', {
          mode,
          site: site.siteKey,
          ...safeError(e),
        });
        if (isThrottled(e)) break sitesLoop;
      }
    }
    console.info('[collector] finished', { mode, saved, failures });
    if (failures) process.exitCode = 1;
  } finally {
    await pool.end();
  }
}
main().catch((e) => {
  console.error('[collector] fatal', safeError(e));
  process.exitCode = 1;
});
