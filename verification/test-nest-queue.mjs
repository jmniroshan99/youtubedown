import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { PGlite } from '@electric-sql/pglite';
import { PostgresStore } from '../backend/dist/postgres-store.js';
import { DatabaseService } from '../backend/dist/database.service.js';
import { Config } from '../backend/dist/config.js';

// Exercise the actual SDK request and server adapter against an isolated
// PostgreSQL database. Only the PostgREST HTTP transport is simulated.
const db = new PGlite();
const migration = await readFile(new URL('../supabase/migrations/20261216000200_nestjs_queue.sql', import.meta.url), 'utf8');
const key = 'test-service-role';
const failures = [];
const server = createServer(async (request, response) => {
  try {
    assert.equal(request.method, 'POST');
    assert.equal(request.url, '/rest/v1/rpc/nest_queue');
    assert.equal(request.headers.apikey, key);
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const { p_action, p_args } = JSON.parse(Buffer.concat(chunks).toString());
    const { rows } = await db.query('SELECT public.nest_queue($1, $2::jsonb) AS value', [p_action, JSON.stringify(p_args)]);
    response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(rows[0].value));
  } catch (error) {
    failures.push(error);
    response.writeHead(500, { 'Content-Type': 'application/json' }).end('{}');
  }
});
try {
  await db.exec('CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role BYPASSRLS;');
  await db.exec(migration);
  for (const role of ['anon', 'authenticated']) {
    await db.exec('SET ROLE ' + role);
    await assert.rejects(db.exec("SELECT public.nest_queue('ping', '{}')"), /permission denied/);
    await assert.rejects(db.exec('SELECT * FROM nest_queue_private.entries'), /permission denied/);
    await db.exec('RESET ROLE');
  }
  await db.exec('SET ROLE service_role');
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const config = Object.assign(new Config(), { supabaseUrl: 'http://127.0.0.1:' + server.address().port, supabaseKey: key });
  const api = new PostgresStore(config, new DatabaseService(config));
  const worker = new PostgresStore(config, new DatabaseService(config));
  await api.check();
  const guest = { id: randomUUID(), is_anonymous: true };
  const other = { id: randomUUID(), is_anonymous: false };
  const id = randomUUID(), analysisKey = api.analysisKey(guest.id, id);
  const analysis = { analysis_id: id, user_id: guest.id, status: 'queued', created_at: new Date().toISOString() };
  await api.set(analysisKey, analysis, config.analysisTtl);
  assert.deepEqual(await worker.analysis(guest.id, id), analysis);
  await assert.rejects(worker.analysis(other.id, id), error => error.getStatus() === 404);
  const lock = 'nest:task:analyze:' + id;
  const claims = await Promise.all([worker.claim(lock, 900), api.claim(lock, 900)]);
  assert.equal(claims.filter(Boolean).length, 1);
  await api.rate(guest.id, 'analyze', 1, 86400);
  await assert.rejects(worker.rate(guest.id, 'analyze', 1, 86400), error => error.getStatus() === 429);
  await api.rate(other.id, 'analyze', 1, 86400);
  const request = randomUUID();
  const source = { url: 'https://example.org/video', title: "Example O'Brien", platform: 'Example' };
  const format = { id: 'video-0', kind: 'video', ext: 'mp4', label: 'MP4', _selector: '18' };
  const replies = await Promise.all([api, worker, api, worker].map(store => store.reserve(guest, source, format, request)));
  assert.equal(replies.filter(result => result.created).length, 1);
  const job = replies[0].job;
  assert.ok(replies.every(result => result.job.id === job.id));
  const status = name => error => error.getResponse().error.code === name;
  await assert.rejects(api.reserve(guest, { ...source, title: 'Changed' }, format, request), status('IDEMPOTENCY_CONFLICT'));
  await assert.rejects(api.reserve(guest, source, format, randomUUID()), status('QUOTA_LIMIT'));
  await assert.rejects(api.job(job.id, other.id), status('NOT_FOUND'));
  assert.deepEqual(await api.list(other.id, 0), []);
  await worker.update(job.id, { status: 'downloading' });
  await api.update(job.id, { status: 'cancelled' });
  assert.equal(await worker.update(job.id, { status: 'completed' }), null);
  assert.equal((await api.list(guest.id, 0))[0].status, 'cancelled');
  await api.forget({ ...job, user_id: other.id });
  assert.equal((await worker.job(job.id, guest.id)).status, 'cancelled');
  await api.forget(job);
  await assert.rejects(api.reserve(guest, source, format, request), status('REQUEST_EXPIRED'));
  for (let index = 1; index < 5; index++) {
    const next = await api.reserve(guest, source, format, randomUUID());
    await worker.update(next.job.id, { status: 'failed' });
  }
  await assert.rejects(api.reserve(guest, source, format, randomUUID()), status('QUOTA_LIMIT'));
  const first = (await api.reserve(other, source, format, request)).job;
  const second = (await api.reserve(other, source, format, randomUUID())).job;
  await assert.rejects(api.reserve(other, source, format, randomUUID()), status('QUOTA_LIMIT'));
  await worker.update(first.id, { status: 'completed', expires_at: new Date(0).toISOString() });
  assert.equal((await api.job(first.id, other.id)).status, 'expired');
  assert.equal((await api.list(other.id, 0))[0].id, second.id);
  assert.equal((await api.list(other.id, 1))[0].id, first.id);

  await db.exec('RESET ROLE');
  await db.exec(migration);
  await db.exec('SET ROLE service_role');
  assert.equal((await api.job(second.id, other.id)).status, 'queued');
  await db.query("UPDATE nest_queue_private.entries SET expires_at=now()-interval '1 second' WHERE item_key IN ($1,$2)", [lock, analysisKey]);
  assert.equal(await worker.get(analysisKey), null);
  assert.equal(await worker.claim(lock, 900), true);
  await api.sweep();
  assert.equal((await db.query('SELECT count(*)::int AS count FROM nest_queue_private.entries WHERE item_key=$1', [analysisKey])).rows[0].count, 0);
  assert.equal(await api.claim(lock, 900), false);
  console.log('PASS PostgreSQL queue migration, server-only access, SDK requests, worker claims, quotas, replay protection, isolation, cancellation, expiry and cleanup');
} catch (error) { throw failures[0] || error; }
finally {
  server.closeAllConnections();
  server.close();
  await db.close();
}
