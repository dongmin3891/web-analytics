import { env, parseSiteConfig } from './config.js';
import { makePool } from './db.js';
import { todayKst } from './dates.js';
import { safeError } from './cloudflare.js';
import { importHistory, MigrationError } from './migration.js';

async function main() {
  const mode = process.argv[2] ?? 'initial';
  if (mode !== 'initial' && mode !== 'catch-up')
    throw new MigrationError('Usage: import:legacy [initial|catch-up]');
  const sites = parseSiteConfig(
    env('SITES_JSON'),
    env('CLOUDFLARE_ACCOUNT_ID'),
  );
  const source = makePool(env('SOURCE_DATABASE_URL'), 1);
  const dest = makePool(env('DATABASE_URL'), 1);
  const today = todayKst();
  try {
    await importHistory(source, dest, sites, today, mode);
  } finally {
    await Promise.allSettled([source.end(), dest.end()]);
  }
}
main().catch((e) => {
  console.error(
    '[migration] failed',
    e instanceof MigrationError ? e.message : safeError(e),
  );
  process.exitCode = 1;
});
