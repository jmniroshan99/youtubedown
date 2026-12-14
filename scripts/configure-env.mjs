import { readFile, writeFile, copyFile, access } from 'node:fs/promises';
import { parseEnv } from 'node:util';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
const root = fileURLToPath(new URL('../', import.meta.url));
async function exists(path) { try { await access(path); return true; } catch { return false; } }
const path = resolve(root, 'backend/.env');
if (!await exists(path)) await copyFile(resolve(root, 'backend/.env.example'), path);
const original = await readFile(path, 'utf8');
const env = parseEnv(original);
let result = original;
function set(key, value) {
  const pattern = new RegExp(`^${key}=.*$`, 'm');
  result = pattern.test(result) ? result.replace(pattern, () => `${key}=${value}`) : result.trimEnd() + `\n${key}=${value}\n`;
}
// Preserve identities/secrets, while migrating limits that exceed serverless budgets.
if (Number(env.MAX_FILE_SIZE_MB) > 100) set('MAX_FILE_SIZE_MB', '100');
if (Number(env.JOB_TIMEOUT_SECONDS) > 720) set('JOB_TIMEOUT_SECONDS', '720');
if (Number(env.MAX_VIDEO_DURATION_SECONDS) > 7200) set('MAX_VIDEO_DURATION_SECONDS', '1800');
if (!env.WORKER_SECRET || env.WORKER_SECRET.startsWith('replace-')) set('WORKER_SECRET', randomBytes(32).toString('hex'));
for (const key of ['UPSTASH_REDIS_REST_URL', 'UPSTASH_REDIS_REST_TOKEN']) if (!(key in env)) set(key, '');
if (result !== original) {
  const backup = path + '.pre-nestjs';
  if (!await exists(backup)) await writeFile(backup, original);
  await writeFile(path, result);
}
const frontend = resolve(root, 'frontend/.env.local');
if (!await exists(frontend)) await copyFile(resolve(root, 'frontend/.env.example'), frontend);
console.log('Local environment prepared; existing credentials preserved. Cloud settings are used by npm run dev:cloud and Netlify.');
