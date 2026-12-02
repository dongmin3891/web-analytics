import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { makePool, saveDaily, getDaily } from '../src/db.js';
import type { Site, Daily } from '../src/types.js';

// TEST_DATABASE_URL must point to a disposable DB (never production).
test(
  'PostgreSQL: actual schema, roles, idempotent writes, stale observations',
  { skip: !process.env.TEST_DATABASE_URL },
  async () => {
    const connectionString = process.env.TEST_DATABASE_URL!;
    assert.equal(
      new URL(connectionString).pathname,
      '/web_analytics_test',
      'Dedicated disposable DB required',
    );
    const pool = makePool(connectionString, 1);
    const c = await pool.connect();
    const site: Site = {
      siteKey: 'integration',
      accountId: 'a'.repeat(32),
      siteTag: 'b'.repeat(32),
      hostname: 'integration.example',
      coverageStart: '2026-06-01',
    };
    const snapshot: Daily = {
      visitDate: '2026-06-01',
      visits: 10,
      observedAt: '2026-06-02T00:00:00.000Z',
      finalizedAt: '2026-06-02T00:00:00.000Z',
    };
    try {
      await c.query('BEGIN');
      await c.query(
        'CREATE ROLE web_analytics_reader NOLOGIN; CREATE ROLE web_analytics_writer NOLOGIN',
      );
      const schema = await readFile(
        new URL('../../database/001_schema.sql', import.meta.url),
        'utf8',
      );
      await c.query(schema.replace(/^BEGIN;$/m, '').replace(/^COMMIT;$/m, ''));
      await c.query(
        'INSERT INTO public.sites (site_key,account_id,site_tag,hostname,coverage_start) VALUES ($1,$2,$3,$4,$5)',
        [
          site.siteKey,
          site.accountId,
          site.siteTag,
          site.hostname,
          site.coverageStart,
        ],
      );
      await c.query('SET ROLE web_analytics_writer');
      assert.equal(await saveDaily(c, site, snapshot), true);
      assert.equal(await saveDaily(c, site, snapshot), false);
      assert.equal(
        await saveDaily(c, site, { ...snapshot, visits: 99 }),
        false,
      );
      const precise = '2026-06-02T00:00:00.000123Z';
      assert.equal(
        await saveDaily(c, site, { ...snapshot, observedAt: precise }),
        true,
      );
      assert.equal(
        (await getDaily(c, site, snapshot.visitDate, snapshot.visitDate))[0]
          ?.observedAt,
        precise,
      );
      assert.equal(
        await saveDaily(c, site, {
          ...snapshot,
          visits: 99,
          observedAt: '2026-06-01T16:00:00.000Z',
        }),
        false,
      );
      assert.equal(
        await saveDaily(c, site, {
          ...snapshot,
          visits: 12,
          observedAt: '2026-06-02T01:00:00.000Z',
        }),
        true,
      );
      await c.query('SAVEPOINT denied');
      await assert.rejects(
        c.query(
          "UPDATE public.sites SET enabled=false WHERE site_key='integration'",
        ),
        /permission denied/,
      );
      await c.query('ROLLBACK TO denied');
      await c.query('RESET ROLE');
      await c.query('SET ROLE web_analytics_reader');
      assert.equal(
        (await getDaily(c, site, '2026-06-01', '2026-06-01'))[0]?.visits,
        12,
      );
      await c.query('SAVEPOINT denied');
      await assert.rejects(saveDaily(c, site, snapshot), /permission denied/);
      await c.query('ROLLBACK TO denied');
      await c.query('RESET ROLE');
    } finally {
      await c.query('ROLLBACK');
      c.release();
      await pool.end();
    }
  },
);
