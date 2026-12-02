import { env } from './config.js';
import { getDaily, makePool, siteFields, toSite, transaction } from './db.js';
import { todayKst } from './dates.js';
import { createApi } from './http.js';
import { buildStats } from './stats.js';
const pool = makePool(env('DATABASE_URL'));
const server = createApi(
  async (key) => {
    const now = new Date();
    return transaction(pool, 'read', async (c) => {
      const r = (
        await c.query(
          `SELECT ${siteFields} FROM public.sites WHERE site_key=$1 AND enabled`,
          [key],
        )
      ).rows[0];
      if (!r) return null;
      const site = toSite(r);
      return buildStats(
        site,
        await getDaily(c, site, site.coverageStart, todayKst(now)),
        now,
      );
    });
  },
  async () => {
    await pool.query('SELECT 1 FROM public.sites LIMIT 1');
    return true;
  },
);
const port = Number(process.env.PORT ?? 3000);
if (!Number.isInteger(port) || port < 1 || port > 65535)
  throw new Error('Invalid PORT');
server.requestTimeout = 15_000;
server.headersTimeout = 10_000;
server.listen(port, '0.0.0.0', () => console.info('[api] listening', { port }));
let stopping = false;
const stop = () => {
  if (stopping) return;
  stopping = true;
  server.close(() => {
    void pool.end().catch(() => {
      process.exitCode = 1;
    });
  });
};
process.on('SIGTERM', stop);
process.on('SIGINT', stop);
