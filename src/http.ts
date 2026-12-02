import { createServer } from 'node:http';
import { isStale } from './stats.js';
import type { PublicStats } from './types.js';
export type ReadStats = (key: string) => Promise<PublicStats | null>;
export function createApi(read: ReadStats, ready: () => Promise<boolean>) {
  return createServer(async (req, res) => {
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    const send = (status: number, body: unknown) => {
      res.statusCode = status;
      res.end(JSON.stringify(body));
    };
    const path = (req.url ?? '').split('?')[0];
    if (req.method !== 'GET') {
      res.setHeader('Allow', 'GET');
      return send(405, { error: 'method-not-allowed' });
    }
    if (path === '/healthz') return send(200, { status: 'ok' });
    if (path === '/readyz') {
      try {
        const ok = await ready();
        return send(ok ? 200 : 503, { status: ok ? 'ready' : 'unavailable' });
      } catch {
        return send(503, { status: 'unavailable' });
      }
    }
    const match = /^\/api\/traffic\/([a-z][a-z0-9-]{0,62})$/.exec(path ?? '');
    const key = path === '/api/traffic' ? 'main' : match?.[1];
    if (!key) return send(404, { error: 'not-found' });
    try {
      const stats = await read(key);
      if (!stats) return send(404, { error: 'unknown-site' });
      res.setHeader('X-Analytics-Stale', String(isStale(stats)));
      return send(stats.status === 'available' ? 200 : 503, stats);
    } catch (e) {
      console.error('[api] read failure', {
        type: e instanceof Error ? e.name : 'UnknownError',
      });
      return send(503, {
        status: 'unavailable',
        checkedAt: new Date().toISOString(),
      });
    }
  });
}
