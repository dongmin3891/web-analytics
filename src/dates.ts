const DAY = 86_400_000;
const KST = 9 * 3_600_000;
export const todayKst = (now = new Date()) =>
  new Date(now.getTime() + KST).toISOString().slice(0, 10);
export function assertDate(value: string): string {
  if (
    !/^\d{4}-\d{2}-\d{2}$/.test(value) ||
    Number.isNaN(Date.parse(value)) ||
    new Date(value).toISOString().slice(0, 10) !== value
  )
    throw new Error('Invalid calendar date');
  return value;
}
export const shiftDay = (date: string, days: number) =>
  new Date(Date.parse(assertDate(date)) + days * DAY)
    .toISOString()
    .slice(0, 10);
export const daysBetween = (start: string, end: string) =>
  (Date.parse(assertDate(end)) - Date.parse(assertDate(start))) / DAY;
export const startKst = (date: string) =>
  new Date(Date.parse(assertDate(date)) - KST);
export function dateRange(start: string, end: string): string[] {
  const days = daysBetween(start, end);
  if (days < 0) return [];
  if (days > 10_000) throw new Error('Date range exceeds supported bound');
  return Array.from({ length: days + 1 }, (_, i) => shiftDay(start, i));
}
export function earliestCompleteDay(now: Date, retentionSeconds: number) {
  const cutoff = new Date(now.getTime() - retentionSeconds * 1000);
  const day = todayKst(cutoff);
  return startKst(day) < cutoff ? shiftDay(day, 1) : day;
}
export function safeCount(value: unknown): number {
  const n =
    typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : value;
  if (typeof n !== 'number' || !Number.isSafeInteger(n) || n < 0)
    throw new Error('Invalid visit count');
  return n;
}
