import { readFile } from 'node:fs/promises';

const config = await readFile(new URL('../auth-worker/wrangler.jsonc', import.meta.url), 'utf8');
const databaseId = config.match(/"database_id"\s*:\s*"([^"]+)"/)?.[1];
if (!databaseId || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(databaseId)
  || databaseId === '00000000-0000-0000-0000-000000000000') {
  throw new Error(
    'Auth Worker deployment is blocked: create its D1 database and replace the placeholder database_id in auth-worker/wrangler.jsonc first.',
  );
}
