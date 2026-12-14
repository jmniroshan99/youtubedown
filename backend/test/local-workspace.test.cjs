require('reflect-metadata');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { mkdtemp, rm, writeFile } = require('node:fs/promises');
const { join } = require('node:path');
const { tmpdir } = require('node:os');
const { randomUUID } = require('node:crypto');
const { Config } = require('../dist/config');
const { LocalAuth } = require('../dist/local-auth');
const { LocalStore } = require('../dist/local-store');
const { Store } = require('../dist/store.service');
const { SupabaseService } = require('../dist/supabase.service');
const { createApp } = require('../dist/bootstrap');
const localConfig = directory => Object.assign(new Config(), { localDevelopment: true, localDataDir: directory, workerSecret: 'a'.repeat(64) });

test('local tokens are signed, expire and are refused outside local mode', () => {
  const config = localConfig('.');
  const auth = new LocalAuth(config), session = auth.createSession();
  assert.equal(auth.verify(session.access_token).id, session.user.id);
  const parts = session.access_token.split('.');
  parts[1] = Buffer.from(JSON.stringify({ sub: randomUUID(), aud: 'local', exp: 9900000000 })).toString('base64url');
  assert.throws(() => auth.verify(parts.join('.')), error => error.getStatus() === 401);
  assert.throws(() => new LocalAuth(new Config()).verify(session.access_token), error => error.getStatus() === 401);
});

test('local mode refuses a production or Lambda runtime', () => {
  const saved = { LOCAL_DEVELOPMENT: process.env.LOCAL_DEVELOPMENT, NODE_ENV: process.env.NODE_ENV,
    AWS_LAMBDA_FUNCTION_NAME: process.env.AWS_LAMBDA_FUNCTION_NAME };
  try {
    process.env.LOCAL_DEVELOPMENT = 'true'; process.env.NODE_ENV = 'production';
    assert.throws(() => new Config(), /cannot run/);
    process.env.NODE_ENV = 'development'; process.env.AWS_LAMBDA_FUNCTION_NAME = 'hosted-function';
    assert.throws(() => new Config(), /cannot run/);
  } finally { for (const [key, value] of Object.entries(saved)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; } }
});

test('local reservations keep ownership, atomic idempotency and cancellation rules', async () => {
  const store = new LocalStore(localConfig('.'));
  const user = { id: randomUUID(), is_anonymous: true };
  const source = { url: 'https://example.org/video', title: 'Title', platform: 'Example' };
  const format = { id: 'video-0', kind: 'video', ext: 'mp4', label: 'MP4', _selector: '18' };
  const key = randomUUID();
  const jobs = await Promise.all(Array.from({ length: 5 }, () => store.reserve(user, source, format, key)));
  assert.equal(jobs.filter(result => result.created).length, 1);
  assert.equal(new Set(jobs.map(result => result.job.id)).size, 1);
  await assert.rejects(store.reserve(user, source, format, randomUUID()), error => error.getStatus() === 429);
  await assert.rejects(store.job(jobs[0].job.id, randomUUID()), error => error.getStatus() === 404);
  await store.update(jobs[0].job.id, { status: 'cancelled' });
  assert.equal(await store.update(jobs[0].job.id, { status: 'completed' }), null);
  assert.equal((await store.reserve(user, source, format, randomUUID())).created, true);
  assert.equal((await store.list(user.id, 0)).length, 2);
});

test('local HTTP workspace authenticates guests and serves only signed prepared files', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'nest-local-http-'));
  const saved = { LOCAL_DEVELOPMENT: process.env.LOCAL_DEVELOPMENT, LOCAL_DATA_DIR: process.env.LOCAL_DATA_DIR, WORKER_SECRET: process.env.WORKER_SECRET };
  process.env.LOCAL_DEVELOPMENT = 'true'; process.env.LOCAL_DATA_DIR = join(directory, '.local-data'); process.env.WORKER_SECRET = 'b'.repeat(64);
  let app;
  try {
    app = await createApp(); await app.listen(0, '127.0.0.1'); const base = await app.getUrl();
    const request = (path, options = {}) => fetch(base + path, { ...options, headers: { Origin: 'http://127.0.0.1:5173', 'Content-Type': 'application/json', ...options.headers } });
    assert.equal((await request('/api/local/session', { method: 'POST', body: '{}', headers: { Origin: 'https://evil.example' } })).status, 403);
    const session = await (await request('/api/local/session', { method: 'POST', body: '{}' })).json();
    assert.equal(session.user.is_anonymous, true); assert.equal(session.user.aud, 'local');
    assert.ok(app.get(Store) instanceof LocalStore);
    const auth = { Authorization: 'Bearer ' + session.access_token };
    assert.equal((await request('/api/providers', { headers: auth })).status, 200);
    assert.equal((await request('/api/providers', { headers: { Authorization: 'Bearer bad-token' } })).status, 401);
    const source = join(directory, 'input.mp4'); await writeFile(source, 'real fixture bytes');
    const expiry = Math.floor(Date.now() / 1000) + 7200;
    const path = `ephemeral/${session.user.id}__${randomUUID()}__${expiry}.mp4`;
    const storage = app.get(SupabaseService).localStorage;
    await storage.upload(path, source, 18, 'video/mp4', new AbortController().signal);
    const link = new URL(storage.sign(path, 'youtubedown - Fixture.mp4'));
    const file = await request(link.pathname + link.search);
    assert.equal(file.status, 200); assert.equal(await file.text(), 'real fixture bytes');
    link.searchParams.set('signature', '0'.repeat(64));
    assert.equal((await request(link.pathname + link.search)).status, 403);
  } finally {
    await app?.close(); await rm(directory, { recursive: true, force: true });
    for (const [key, value] of Object.entries(saved)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
  }
});
