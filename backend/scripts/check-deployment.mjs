import { readFile } from 'node:fs/promises';
import { lookup } from 'node:dns/promises';
import { parseEnv } from 'node:util';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { Redis } = require('@upstash/redis');
const env = { ...parseEnv(await readFile(new URL('../.env', import.meta.url), 'utf8').catch(() => '')), ...process.env };
let failures = 0;
function report(ok, message) { console.log(`${ok ? 'PASS' : 'FAIL'} ${message}`); if (!ok) failures++; }
function configured(key) {
  const value = env[key]?.trim();
  return Boolean(value && !/replace-|your-project|your-database|your-supabase|your-upstash|SET_SERVER/i.test(value));
}
function publicHttps(value) {
  try { const url = new URL(value); return url.protocol === 'https:' && !url.username && !url.password && url.pathname === '/' && !url.search && !url.hash; }
  catch { return false; }
}
const queue = env.QUEUE_BACKEND?.trim().toLowerCase() || 'supabase';
report(['supabase', 'redis'].includes(queue), 'QUEUE_BACKEND is supabase or redis');
const required = ['SUPABASE_URL', 'SUPABASE_SECRET_KEY'];
if (queue === 'redis') required.push('UPSTASH_REDIS_REST_URL', 'UPSTASH_REDIS_REST_TOKEN');
for (const key of required) report(configured(key), `${key} configured`);
report(configured('WORKER_SECRET') && env.WORKER_SECRET.length >= 32, 'WORKER_SECRET contains at least 32 characters');
if (configured('SUPABASE_URL')) {
  const validUrl = publicHttps(env.SUPABASE_URL);
  report(validUrl, 'Supabase URL is an HTTPS origin');
  if (validUrl && configured('SUPABASE_SECRET_KEY')) {
    const base = env.SUPABASE_URL.replace(/\/$/, '');
    let resolved = false;
    try { await lookup(new URL(base).hostname); resolved = true; report(true, 'Supabase project hostname resolves'); }
    catch { report(false, 'Supabase project hostname does not resolve; check the active project URL'); }
    if (resolved) {
      const headers = { apikey: env.SUPABASE_SECRET_KEY,
        ...(env.SUPABASE_SECRET_KEY.startsWith('eyJ') ? { Authorization: 'Bearer ' + env.SUPABASE_SECRET_KEY } : {}) };
      const tables = [
        ['profiles', 'id,display_name'],
        ['user_settings', 'user_id,theme,language'],
        ['video_providers', 'id,domains,support_status'],
      ];
      const checks = await Promise.all(tables.map(async ([table, columns]) => {
        try {
          const response = await fetch(base + `/rest/v1/${table}?select=${columns}&limit=1`, { headers, signal: AbortSignal.timeout(10000) });
          await response.body?.cancel();
          return [response.ok, `${table} is accessible to the NestJS server (HTTP ${response.status})`];
        } catch { return [false, `${table} could not be reached securely`]; }
      }));
      for (const [ok, message] of checks) report(ok, message);
      if (queue === 'supabase') {
        try {
          const response = await fetch(base + '/rest/v1/rpc/nest_queue', {
            method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' },
            body: JSON.stringify({ p_action: 'ping', p_args: {} }), signal: AbortSignal.timeout(10000),
          });
          const result = await response.json().catch(() => null);
          const missing = result?.code === 'PGRST202' || result?.code === '42883';
          report(response.ok && result === true, missing
            ? 'Supabase queue is missing. Apply supabase/migrations/20261216000200_nestjs_queue.sql'
            : `Supabase queue is accessible to NestJS (HTTP ${response.status})`);
        } catch { report(false, 'The Supabase queue could not be reached securely'); }
      }
      try {
        const response = await fetch(base + '/storage/v1/bucket/downloads', { headers, signal: AbortSignal.timeout(10000) });
        const bucket = response.ok ? await response.json() : null;
        report(response.ok && bucket?.public === false, 'The downloads Storage bucket exists and is private');
        if (!response.ok) await response.body?.cancel();
      } catch { report(false, 'Private Storage configuration could not be verified'); }
    }
  }
}
if (queue === 'redis' && configured('UPSTASH_REDIS_REST_URL') && configured('UPSTASH_REDIS_REST_TOKEN')) {
  const validUrl = publicHttps(env.UPSTASH_REDIS_REST_URL);
  report(validUrl, 'Upstash REST URL is an HTTPS origin');
  if (validUrl) {
    try {
      const redis = new Redis({ url: env.UPSTASH_REDIS_REST_URL, token: env.UPSTASH_REDIS_REST_TOKEN, retry: false, signal: () => AbortSignal.timeout(10000) });
      report(await redis.ping() === 'PONG', 'Upstash Redis responds to PING');
    } catch { report(false, 'Upstash Redis is unreachable or rejected the REST credentials'); }
  }
}
console.log(failures ? `${failures} deployment check(s) need attention. No secrets were printed.` : 'All server configuration checks passed.');
process.exitCode = failures ? 1 : 0;
