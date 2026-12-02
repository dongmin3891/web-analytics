import test from 'node:test';
import assert from 'node:assert/strict';
import {
  dateRange,
  earliestCompleteDay,
  shiftDay,
  startKst,
  todayKst,
} from '../src/dates.js';
import { parseSiteConfig } from '../src/config.js';
import {
  cloudflareClient,
  parseSettings,
  parseVisits,
  ProviderError,
  retryAfter,
  withRetry,
} from '../src/cloudflare.js';
import { buildStats, isStale } from '../src/stats.js';
import { planDates } from '../src/plan.js';
import { UPSERT_SQL } from '../src/db.js';
import { createApi } from '../src/http.js';
import type { Daily, Site } from '../src/types.js';
const now = new Date('2026-12-02T05:04:50.223Z');
const site: Site = {
  siteKey: 'iwtc',
  hostname: 'iwtc.ddongmy.com',
  siteTag: 'a'.repeat(32),
  accountId: 'b'.repeat(32),
  coverageStart: '2026-06-02',
};
const cfg = { retentionSeconds: 184 * 86400, maxDurationSeconds: 93 * 86400 };
const daily = (date: string, visits = 1): Daily => ({
  visitDate: date,
  visits,
  observedAt: now.toISOString(),
  finalizedAt: date === '2026-12-02' ? null : now.toISOString(),
});
const rows = dateRange(site.coverageStart, todayKst(now)).map((d) => daily(d));
const data = (visits: unknown) => ({
  data: { viewer: { accounts: [{ visits }] } },
  errors: null,
});
test('KST midnight and half-open boundaries', () => {
  assert.equal(todayKst(new Date('2026-12-01T14:59:59Z')), '2026-12-01');
  assert.equal(todayKst(new Date('2026-12-01T15:00:00Z')), '2026-12-02');
  assert.equal(
    startKst('2026-12-02').toISOString(),
    '2026-12-01T15:00:00.000Z',
  );
});
test('leap day', () => assert.equal(shiftDay('2024-02-28', 1), '2024-02-29'));
test('retention excludes partial first day', () =>
  assert.equal(earliestCompleteDay(now, 184 * 86400), '2026-06-02'));
test('site configuration rejects duplicate and invalid date', () => {
  const x = {
    siteKey: 'iwtc',
    siteTag: site.siteTag,
    hostname: site.hostname,
    coverageStart: site.coverageStart,
  };
  assert.equal(
    parseSiteConfig(JSON.stringify([x]), site.accountId)[0]?.hostname,
    site.hostname,
  );
  assert.throws(() => parseSiteConfig(JSON.stringify([x, x]), site.accountId));
  assert.throws(() =>
    parseSiteConfig(
      JSON.stringify([{ ...x, coverageStart: '2026-02-31' }]),
      site.accountId,
    ),
  );
});
test('valid empty Cloudflare result is zero', () =>
  assert.equal(parseVisits(data([])), 0));
test('Cloudflare count parsed strictly', () => {
  assert.equal(parseVisits(data([{ sum: { visits: 12 } }])), 12);
  for (const v of [-1, 1.5, '12', null])
    assert.throws(() => parseVisits(data([{ sum: { visits: v } }])));
});
test('GraphQL errors and malformed response do not become zero', () => {
  assert.throws(() =>
    parseVisits({ ...data([]), errors: [{ message: 'forbidden' }] }),
  );
  assert.throws(() => parseVisits({ data: { viewer: { accounts: [] } } }));
});
test('Cloudflare dataset settings', () => {
  const result = {
    data: {
      viewer: {
        accounts: [
          {
            settings: {
              rumPageloadEventsAdaptiveGroups: {
                enabled: true,
                notOlderThan: 184 * 86400,
                maxDuration: 93 * 86400,
              },
            },
          },
        ],
      },
    },
  };
  assert.deepEqual(parseSettings(result), cfg);
  assert.throws(() => parseSettings({}));
});
test('retry recovers transient errors and honors Retry-After', async () => {
  let count = 0;
  const delays: number[] = [];
  const result = await withRetry(
    async () => {
      if (++count < 3) throw new ProviderError('http-error', true, 429, 1000);
      return 7;
    },
    {
      delay: async (ms) => {
        delays.push(ms);
      },
      random: () => 0,
    },
  );
  assert.equal(result, 7);
  assert.deepEqual(delays, [1000, 1000]);
});
test('permanent failures are not retried', async () => {
  let calls = 0;
  await assert.rejects(
    withRetry(
      async () => {
        calls++;
        throw new ProviderError('http-error', false, 403);
      },
      { delay: async () => {} },
    ),
  );
  assert.equal(calls, 1);
});
test('long Retry-After defers instead of overcalling', async () => {
  let calls = 0;
  await assert.rejects(
    withRetry(
      async () => {
        calls++;
        throw new ProviderError('http-error', true, 429, 120000);
      },
      {
        delay: async () => {
          throw new Error('must not sleep');
        },
      },
    ),
  );
  assert.equal(calls, 1);
  assert.equal(retryAfter('30'), 30000);
});
test('provider binds exact identity, bot exclusion, KST window', async () => {
  const cf = cloudflareClient('test-token', async (_url, init) => {
    const body = JSON.parse(String(init?.body));
    assert.match(body.query, /bot: 0/);
    assert.equal(body.variables.siteTag, site.siteTag);
    assert.equal(body.variables.hostname, site.hostname);
    assert.equal(body.variables.startsAt, '2026-12-01T15:00:00.000Z');
    return new Response(JSON.stringify(data([{ sum: { visits: 4 } }])));
  });
  assert.equal(await cf.visits(site, startKst('2026-12-02'), now, cfg, now), 4);
});
test('completed range stats, strict public shape', () => {
  assert.deepEqual(buildStats(site, rows, now), {
    status: 'available',
    todayVisits: 1,
    lastThirtyDaysVisits: 30,
    totalVisits: 184,
    totalSince: '2026-06-02',
    checkedAt: now.toISOString(),
  });
});
test('new site exposes observed totals before its first complete 30-day window', () => {
  const recent = rows.slice(-16);
  const newSite = { ...site, coverageStart: recent[0]!.visitDate };
  assert.deepEqual(buildStats(newSite, recent, now), {
    status: 'available',
    todayVisits: 1,
    lastThirtyDaysVisits: null,
    totalVisits: 16,
    totalSince: newSite.coverageStart,
    checkedAt: now.toISOString(),
  });
  assert.equal(buildStats(newSite, recent.slice(1), now).status, 'unavailable');
  const month = rows.slice(-30);
  const stats = buildStats({ ...site, coverageStart: month[0]!.visitDate }, month, now);
  assert.equal(stats.status === 'available' && stats.lastThirtyDaysVisits, 30);
});
test('today missing is unavailable, not zero', () =>
  assert.equal(buildStats(site, rows.slice(0, -1), now).status, 'unavailable'));
test('recent gap is unavailable', () =>
  assert.equal(
    buildStats(
      site,
      rows.filter((r) => r.visitDate !== '2026-11-30'),
      now,
    ).status,
    'unavailable',
  ));
test('historical gap nulls cumulative but keeps complete last 30 days', () => {
  const v = buildStats(site, rows.slice(1), now);
  assert.equal(v.status, 'available');
  if (v.status === 'available') {
    assert.equal(v.totalVisits, null);
    assert.equal(v.totalSince, null);
    assert.equal(v.lastThirtyDaysVisits, 30);
  }
});
test('known zero is available, not missing', () => {
  const v = buildStats(
    site,
    rows.map((r) => ({ ...r, visits: 0 })),
    now,
  );
  assert.equal(v.status, 'available');
  if (v.status === 'available') assert.equal(v.totalVisits, 0);
});
test('freshness uses observation time, not query time', () =>
  assert.equal(
    isStale(buildStats(site, rows, now), new Date(now.getTime() + 31 * 60000)),
    true,
  ));
test('backfill only missing/unfinalized completed dates', () => {
  const stored = [daily('2026-11-28')];
  assert.deepEqual(
    planDates('backfill', site, stored, cfg, now, {
      start: '2026-11-28',
      end: '2026-11-30',
    }),
    ['2026-11-29', '2026-11-30'],
  );
});
test('finalizer refreshes three completed days and caps old missing repairs', () => {
  const dates = planDates('finalize', site, [], cfg, now, undefined, 2);
  assert.deepEqual(dates, [
    '2026-11-29',
    '2026-11-30',
    '2026-12-01',
    '2026-06-02',
    '2026-06-03',
  ]);
});
test('out-of-retention backfill blocked', () =>
  assert.throws(() =>
    planDates('backfill', site, [], cfg, now, {
      start: '2026-06-01',
      end: '2026-06-02',
    }),
  ));
test('UPSERT preserves uniqueness and newer observations', () => {
  assert.match(
    UPSERT_SQL,
    /ON CONFLICT \(account_id,site_tag,hostname,visit_date\)/,
  );
  assert.match(UPSERT_SQL, /visits=EXCLUDED.visits/);
  assert.match(UPSERT_SQL, /observed_at < EXCLUDED.observed_at/);
});
test('HTTP compatibility, health, unknown site, unavailable', async () => {
  const stats = buildStats(site, rows, now);
  const server = createApi(
    async (key) =>
      key === 'iwtc'
        ? stats
        : key === 'main'
          ? { status: 'unavailable', checkedAt: now.toISOString() }
          : null,
    async () => true,
  );
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  try {
    const address = server.address();
    assert(address && typeof address === 'object');
    const base = `http://127.0.0.1:${address.port}`;
    const result = await fetch(base + '/api/traffic/iwtc');
    assert.equal(result.status, 200);
    assert.equal(result.headers.get('cache-control'), 'no-store');
    assert.deepEqual(await result.json(), stats);
    assert.equal((await fetch(base + '/api/traffic')).status, 503);
    assert.equal((await fetch(base + '/api/traffic/missing')).status, 404);
    assert.equal((await fetch(base + '/readyz')).status, 200);
    assert.equal(
      (await fetch(base + '/api/traffic/iwtc', { method: 'POST' })).status,
      405,
    );
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
  }
});
