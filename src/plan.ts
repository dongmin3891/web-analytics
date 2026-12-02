import { dateRange, earliestCompleteDay, shiftDay, todayKst } from './dates.js';
import type { Daily, DatasetSettings, Site } from './types.js';
export function planDates(
  mode: 'today' | 'finalize' | 'backfill',
  site: Site,
  stored: Daily[],
  settings: DatasetSettings,
  now: Date,
  range?: { start: string; end: string },
  repairLimit = 7,
): string[] {
  const today = todayKst(now),
    yesterday = shiftDay(today, -1);
  const earliest = earliestCompleteDay(now, settings.retentionSeconds);
  const start = site.coverageStart > earliest ? site.coverageStart : earliest;
  if (mode === 'today') return site.coverageStart <= today ? [today] : [];
  const known = new Map(stored.map((x) => [x.visitDate, x]));
  const missing = (d: string) => !known.get(d)?.finalizedAt;
  if (mode === 'backfill') {
    if (
      !range ||
      range.start < start ||
      range.end > yesterday ||
      range.start > range.end
    )
      throw new Error('Requested range outside full-day retention or coverage');
    return dateRange(range.start, range.end).filter(missing);
  }
  // Repair yesterday and preceding two dates first to catch delayed RUM observations.
  const recent = dateRange(
    start > shiftDay(today, -3) ? start : shiftDay(today, -3),
    yesterday,
  );
  const older = dateRange(start, yesterday)
    .filter((d) => missing(d) && !recent.includes(d))
    .slice(0, repairLimit);
  return [...new Set([...recent, ...older])];
}
