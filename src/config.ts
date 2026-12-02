import { assertDate, todayKst } from './dates.js';
import type { Site } from './types.js';
export function env(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`Missing configuration: ${name}`);
  return value;
}
export function parseSiteConfig(raw: string, accountId: string): Site[] {
  const value: unknown = JSON.parse(raw);
  if (
    !/^[a-f0-9]{32}$/i.test(accountId) ||
    !Array.isArray(value) ||
    !value.length ||
    value.length > 100
  )
    throw new Error('Invalid site configuration');
  const keys = new Set<string>();
  const sources = new Set<string>();
  return value.map((v: unknown) => {
    if (!v || typeof v !== 'object')
      throw new Error('Invalid site configuration');
    const x = v as Record<string, unknown>;
    const { siteKey, siteTag, hostname, coverageStart } = x;
    if (
      typeof siteKey !== 'string' ||
      !/^[a-z][a-z0-9-]{0,62}$/.test(siteKey) ||
      typeof siteTag !== 'string' ||
      !/^[a-f0-9]{32}$/i.test(siteTag) ||
      typeof hostname !== 'string' ||
      !/^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/.test(hostname) ||
      !hostname.includes('.') ||
      hostname.includes('..') ||
      hostname.length > 253 ||
      typeof coverageStart !== 'string' ||
      assertDate(coverageStart) > todayKst()
    )
      throw new Error('Invalid site configuration');
    const source = `${siteTag}/${hostname}`;
    if (keys.has(siteKey) || sources.has(source))
      throw new Error('Duplicate site key or identity');
    keys.add(siteKey);
    sources.add(source);
    return { siteKey, accountId, siteTag, hostname, coverageStart };
  });
}
