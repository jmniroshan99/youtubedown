import { readFile } from 'node:fs/promises';
import { parseEnv } from 'node:util';
const provided = process.argv[2];
const base = provided && provided !== '--local' ? provided.replace(/\/$/, '') : 'http://127.0.0.1:8000';
try {
  const target = new URL(base);
  if (!['http:', 'https:'].includes(target.protocol) || target.username || target.password) throw new Error('Use an HTTP(S) API URL without credentials.');
  const response = await fetch(base + '/health', { signal: AbortSignal.timeout(15000), cache: 'no-store' });
  const health = await response.json();
  console.log('NestJS health:', health.status || 'invalid_response', '(HTTP ' + response.status + ')');
  if (health.status !== 'ready' || !response.ok) {
    if (!provided || provided === '--local') {
      const env = parseEnv(await readFile(new URL('../backend/.env', import.meta.url), 'utf8').catch(() => ''));
      const required = ['SUPABASE_URL', 'SUPABASE_SECRET_KEY', 'WORKER_SECRET'];
      if (env.QUEUE_BACKEND?.trim().toLowerCase() === 'redis') required.push('UPSTASH_REDIS_REST_URL', 'UPSTASH_REDIS_REST_TOKEN');
      const missing = required.filter(key => !env[key]);
      if (missing.length) console.log('Missing server variables:', missing.join(', '));
    }
    console.log('See START_HERE.md or docs/NETLIFY_GITHUB_DEPLOY.md.');
    process.exitCode = 1;
  }
} catch {
  console.error('Cannot read NestJS health. Run npm run dev locally, or check the deployed /backend/health endpoint.');
  process.exitCode = 1;
}
