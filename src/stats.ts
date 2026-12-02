import { dateRange, shiftDay, safeCount, todayKst } from './dates.js';
import type { Daily, PublicStats, Site } from './types.js';
export function buildStats(
  site: Site,
  rows: Daily[],
  now = new Date(),
): PublicStats {
  const today = todayKst(now);
  const unavailable: PublicStats = {
    status: 'unavailable',
    checkedAt: now.toISOString(),
  };
  const indexed = new Map(rows.map((r) => [r.visitDate, r]));
  const current = indexed.get(today);
  if (!current || site.coverageStart > today || indexed.size !== rows.length)
    return unavailable;
  const first30 = shiftDay(today, -29);
  // Never silently interpret pre-coverage or absent dates as zero.
  const hasThirtyDays = site.coverageStart <= first30;
  const recent = dateRange(hasThirtyDays ? first30 : site.coverageStart, today);
  if (recent.some((d) => !indexed.has(d))) return unavailable;
  const sum = (dates: string[]) =>
    safeCount(dates.reduce((n, d) => n + safeCount(indexed.get(d)!.visits), 0));
  const totalDates = dateRange(site.coverageStart, today);
  const complete = totalDates.every((d) => indexed.has(d));
  return {
    status: 'available',
    todayVisits: safeCount(current.visits),
    lastThirtyDaysVisits: hasThirtyDays ? sum(recent) : null,
    totalVisits: complete ? sum(totalDates) : null,
    totalSince: complete ? site.coverageStart : null,
    checkedAt: new Date(current.observedAt).toISOString(),
  };
}
export function isStale(
  stats: PublicStats,
  now = new Date(),
  thresholdMs = 30 * 60_000,
) {
  return (
    stats.status === 'available' &&
    now.getTime() - Date.parse(stats.checkedAt) > thresholdMs
  );
}
