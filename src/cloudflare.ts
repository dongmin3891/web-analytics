import { setTimeout as sleep } from 'node:timers/promises';
import { safeCount } from './dates.js';
import type { DatasetSettings, Site } from './types.js';
const ENDPOINT = 'https://api.cloudflare.com/client/v4/graphql';
const SETTINGS = `query Settings($accountTag: string!) { viewer { accounts(filter: {accountTag: $accountTag}) { settings { rumPageloadEventsAdaptiveGroups { enabled notOlderThan maxDuration } } } } }`;
const VISITS = `query Visits($accountTag: string!, $siteTag: string!, $hostname: string!, $startsAt: Time!, $endsAt: Time!) { viewer { accounts(filter: {accountTag: $accountTag}) { visits: rumPageloadEventsAdaptiveGroups(limit: 1, filter: {siteTag: $siteTag, requestHost: $hostname, bot: 0, datetime_geq: $startsAt, datetime_lt: $endsAt}) { sum { visits } } } } }`;
export class ProviderError extends Error {
  constructor(
    readonly kind: string,
    readonly retryable = false,
    readonly status?: number,
    readonly retryAfterMs?: number,
  ) {
    super(kind);
  }
}
function obj(v: unknown): Record<string, unknown> {
  if (!v || typeof v !== 'object' || Array.isArray(v))
    throw new ProviderError('invalid-response');
  return v as Record<string, unknown>;
}
function account(body: unknown) {
  const root = obj(body);
  if (root.errors !== undefined && root.errors !== null) {
    if (!Array.isArray(root.errors))
      throw new ProviderError('invalid-response');
    if (root.errors.length) {
      // Only classify internally; provider messages can contain request data.
      const transient = root.errors.every((e) => {
        if (!e || typeof e !== 'object') return false;
        const r = e as Record<string, unknown>;
        return (
          typeof r.message === 'string' &&
          /rate.?limit|too many requests|timed? ?out|temporar|service unavailable/i.test(
            r.message,
          )
        );
      });
      const throttled = root.errors.some(
        (e) =>
          e &&
          typeof e === 'object' &&
          typeof (e as Record<string, unknown>).message === 'string' &&
          /rate.?limit|too many requests/i.test(
            String((e as Record<string, unknown>).message),
          ),
      );
      throw new ProviderError(
        throttled ? 'rate-limit' : 'graphql-error',
        transient,
      );
    }
  }
  const accounts = obj(obj(root.data).viewer).accounts;
  if (!Array.isArray(accounts) || accounts.length !== 1)
    throw new ProviderError('invalid-account-response');
  return obj(accounts[0]);
}
export function parseVisits(body: unknown): number {
  const rows = account(body).visits;
  if (!Array.isArray(rows) || rows.length > 1)
    throw new ProviderError('invalid-visits-response');
  if (!rows.length) return 0; // Valid empty response only.
  const value = obj(obj(rows[0]).sum).visits;
  if (typeof value !== 'number')
    throw new ProviderError('invalid-visits-response');
  try {
    return safeCount(value);
  } catch {
    throw new ProviderError('invalid-visits-response');
  }
}
export function parseSettings(body: unknown): DatasetSettings {
  const s = obj(obj(account(body).settings).rumPageloadEventsAdaptiveGroups);
  if (
    s.enabled !== true ||
    typeof s.notOlderThan !== 'number' ||
    typeof s.maxDuration !== 'number' ||
    !Number.isSafeInteger(s.notOlderThan) ||
    !Number.isSafeInteger(s.maxDuration) ||
    s.notOlderThan < 1 ||
    s.maxDuration < 1
  )
    throw new ProviderError('dataset-unavailable');
  return {
    retentionSeconds: s.notOlderThan,
    maxDurationSeconds: s.maxDuration,
  };
}
export function retryAfter(
  value: string | null,
  now = Date.now(),
): number | undefined {
  if (!value) return undefined;
  if (/^\d+$/.test(value)) return Number(value) * 1000;
  const date = Date.parse(value);
  return Number.isFinite(date) ? Math.max(0, date - now) : undefined;
}
export function isThrottled(error: unknown) {
  return (
    error instanceof ProviderError &&
    (error.status === 429 ||
      error.kind === 'rate-limit' ||
      (error.retryAfterMs ?? 0) > 30_000)
  );
}
export function safeError(error: unknown) {
  if (error instanceof ProviderError)
    return {
      type: error.kind,
      status: error.status,
      retryable: error.retryable,
    };
  // Do not print connection strings, SQL parameters, or provider response text.
  return { type: error instanceof Error ? error.name : 'UnknownError' };
}
export async function withRetry<T>(
  fn: () => Promise<T>,
  opts: {
    attempts?: number;
    delay?: (ms: number) => Promise<unknown>;
    random?: () => number;
    onRetry?: (attempt: number, error: ProviderError, delayMs: number) => void;
  } = {},
): Promise<T> {
  const attempts = opts.attempts ?? 3;
  for (let attempt = 1; ; attempt++) {
    try {
      return await fn();
    } catch (e) {
      if (!(e instanceof ProviderError) || !e.retryable || attempt >= attempts)
        throw e;
      const wait = Math.max(
        e.retryAfterMs ?? 0,
        500 * 2 ** (attempt - 1) +
          Math.floor((opts.random ?? Math.random)() * 250),
      );
      if (!Number.isFinite(wait) || wait > 30_000) throw e; // Defer to next run rather than violate Retry-After.
      opts.onRetry?.(attempt, e, wait);
      await (opts.delay ?? sleep)(wait);
    }
  }
}
export function cloudflareClient(token: string, fetcher: typeof fetch = fetch) {
  async function request<T>(
    query: string,
    variables: Record<string, string>,
    parse: (v: unknown) => T,
  ): Promise<T> {
    return withRetry(
      async () => {
        let res: Response;
        try {
          res = await fetcher(ENDPOINT, {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${token}`,
              Accept: 'application/json',
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({ query, variables }),
            signal: AbortSignal.timeout(10_000),
            cache: 'no-store',
            redirect: 'error',
          });
        } catch {
          throw new ProviderError('network-or-timeout', true);
        }
        if (!res.ok) {
          await res.body?.cancel().catch(() => undefined);
          throw new ProviderError(
            'http-error',
            res.status === 429 || res.status === 408 || res.status >= 500,
            res.status,
            retryAfter(res.headers.get('retry-after')),
          );
        }
        let body: unknown;
        try {
          body = await res.json();
        } catch (e) {
          throw new ProviderError(
            e instanceof SyntaxError ? 'invalid-json' : 'response-read-error',
            !(e instanceof SyntaxError),
          );
        }
        return parse(body);
      },
      {
        onRetry: (attempt, e, delayMs) =>
          console.warn('[collector] retry', {
            attempt,
            ...safeError(e),
            delayMs,
          }),
      },
    );
  }
  return {
    settings: (accountId: string) =>
      request(SETTINGS, { accountTag: accountId }, parseSettings),
    async visits(
      site: Site,
      startsAt: Date,
      endsAt: Date,
      settings: DatasetSettings,
      now = new Date(),
    ) {
      if (
        startsAt.getTime() < now.getTime() - settings.retentionSeconds * 1000 ||
        endsAt > now ||
        startsAt >= endsAt
      )
        throw new ProviderError('invalid-or-expired-window');
      // Do not invent a partial-day aggregate if the provider cannot query a full day.
      if (
        endsAt.getTime() - startsAt.getTime() >
        settings.maxDurationSeconds * 1000
      )
        throw new ProviderError('window-exceeds-max-duration');
      return request(
        VISITS,
        {
          accountTag: site.accountId,
          siteTag: site.siteTag,
          hostname: site.hostname,
          startsAt: startsAt.toISOString(),
          endsAt: endsAt.toISOString(),
        },
        parseVisits,
      );
    },
  };
}
