export type Site = {
  siteKey: string;
  accountId: string;
  siteTag: string;
  hostname: string;
  coverageStart: string;
};
export type Daily = {
  visitDate: string;
  visits: number;
  observedAt: string;
  finalizedAt: string | null;
};
export type PublicStats =
  | {
      status: 'available';
      todayVisits: number;
      lastThirtyDaysVisits: number | null;
      totalVisits: number | null;
      totalSince: string | null;
      checkedAt: string;
    }
  | { status: 'unavailable'; checkedAt: string };
export type DatasetSettings = {
  retentionSeconds: number;
  maxDurationSeconds: number;
};
