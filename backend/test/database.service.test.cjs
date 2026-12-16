require('reflect-metadata');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { mkdtemp, rm, readdir } = require('node:fs/promises');
const { join } = require('node:path');
const { tmpdir } = require('node:os');
const { randomUUID } = require('node:crypto');
const http = require('node:http');
const { DatabaseService } = require('../dist/database.service');

async function localFixture(run) {
  const directory = await mkdtemp(join(tmpdir(), 'nest-database-'));
  const config = { localDevelopment: true, localDataDir: directory };
  const service = new DatabaseService(config);
  try { await run(service, config, directory); }
  finally { service.onModuleDestroy(); await rm(directory, { recursive: true, force: true }); }
}

test('local profiles and preferences persist across service restart and remain owner-scoped', async () => localFixture(async (service, config, directory) => {
  const first = randomUUID(), second = randomUUID();
  assert.deepEqual(await service.profile(first), { id: first, display_name: '' });
  assert.deepEqual(await service.settings(first), { user_id: first, theme: 'dark', language: 'en' });
  await service.updateProfile(first, "  ටෙස්ට් O'Brien  ");
  await service.updateSettings(first, { theme: 'light', language: 'si' });
  await service.updateProfile(second, "Robert'); DROP TABLE profiles;--");
  await service.updateSettings(second, { theme: 'dark' });
  service.onModuleDestroy(); service.onModuleDestroy();
  const reopened = new DatabaseService(config);
  try {
    assert.deepEqual(await reopened.profile(first), { id: first, display_name: "ටෙස්ට් O'Brien" });
    assert.deepEqual(await reopened.settings(first), { user_id: first, theme: 'light', language: 'si' });
    assert.deepEqual(await reopened.settings(second), { user_id: second, theme: 'dark', language: 'en' });
    assert.equal((await reopened.profile(second)).display_name, "Robert'); DROP TABLE profiles;--");
    await reopened.check();
    assert.ok((await readdir(directory)).includes('database.sqlite'));
  } finally { reopened.onModuleDestroy(); }
}));

test('independent local preference patches retain omitted fields under concurrent calls', async () => localFixture(async service => {
  const id = randomUUID();
  await Promise.all([service.updateSettings(id, { theme: 'light' }), service.updateSettings(id, { language: 'si' })]);
  assert.deepEqual(await service.settings(id), { user_id: id, theme: 'light', language: 'si' });
  await service.updateSettings(id, { theme: 'dark' });
  assert.deepEqual(await service.updateSettings(id, {}), { user_id: id, theme: 'dark', language: 'si' });
}));

test('service boundary rejects invalid identities, injected ownership and invalid preference values', async () => localFixture(async service => {
  const id = randomUUID();
  await assert.rejects(service.profile("id' OR 1=1--"), error => error.getStatus() === 401);
  await assert.rejects(service.updateProfile(id, 'x'.repeat(101)), error => error.getStatus() === 400);
  for (const patch of [{ user_id: randomUUID(), theme: 'light' }, { theme: null }, { theme: 'system' }, { language: 'fr' }, [], null]) {
    await assert.rejects(service.updateSettings(id, patch), error => error.getStatus() === 400);
  }
  assert.deepEqual(await service.settings(id), { user_id: id, theme: 'dark', language: 'en' });
}));

test('local provider registry is stored untested, returned independently and cannot be mutated by guests', async () => localFixture(async (service, config) => {
  const first = await service.providers();
  assert.equal(first.length, 8);
  assert.ok(first.every(provider => provider.support_status === 'untested' && provider.last_checked_at === null));
  first[0].enabled = false; first[0].domains.push('injected.example');
  const unchanged = await service.providers();
  assert.ok(unchanged.every(provider => provider.enabled));
  assert.equal(unchanged.some(provider => provider.domains.includes('injected.example')), false);
  await assert.rejects(service.saveProvider({ enabled: false }, first[0].id), error => error.getStatus() === 403);
  service.onModuleDestroy();
  const reopened = new DatabaseService(config);
  try { assert.equal((await reopened.providers()).length, 8); } finally { reopened.onModuleDestroy(); }
}));

async function cloudFixture(run) {
  const requests = [];
  const profiles = new Map(), settings = new Map();
  let failure = null;
  const server = http.createServer(async (request, response) => {
    const url = new URL(request.url, 'http://127.0.0.1');
    const chunks = []; for await (const chunk of request) chunks.push(chunk);
    const payload = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : null;
    requests.push({ method: request.method, table: url.pathname.split('/').at(-1), query: url.searchParams, payload, headers: request.headers });
    response.setHeader('Content-Type', 'application/json');
    if (failure) { response.statusCode = failure.status; response.end(JSON.stringify(failure.body)); return; }
    const table = url.pathname.split('/').at(-1);
    const rows = table === 'profiles' ? profiles : settings;
    const column = table === 'profiles' ? 'id' : 'user_id';
    let data;
    if (request.method === 'POST') {
      const owner = payload[column];
      const defaults = table === 'profiles' ? { id: owner, display_name: '' } : { user_id: owner, theme: 'dark', language: 'en' };
      data = { ...defaults, ...rows.get(owner), ...payload };
      rows.set(owner, data);
    } else {
      const owner = url.searchParams.get(column)?.replace(/^eq\./, '');
      data = owner ? rows.get(owner) : null;
    }
    const object = request.headers.accept?.includes('vnd.pgrst.object+json');
    response.end(JSON.stringify(object ? data || null : data ? [data] : []));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const service = new DatabaseService({ localDevelopment: false, supabaseUrl: `http://127.0.0.1:${server.address().port}`, supabaseKey: 'test-server-key' });
  try { await run(service, requests, value => { failure = value; }); }
  finally { service.onModuleDestroy(); server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
}

test('hosted requests use verified owner filters and sparse upserts through the server SDK', async () => cloudFixture(async (service, requests) => {
  const owner = randomUUID(), other = randomUUID();
  await service.updateProfile(owner, 'Owner');
  await service.updateSettings(owner, { language: 'si' });
  await service.updateSettings(owner, { theme: 'light' });
  assert.deepEqual(await service.settings(owner), { user_id: owner, theme: 'light', language: 'si' });
  assert.deepEqual(await service.profile(other), { id: other, display_name: '' });
  const themeWrite = requests.find(request => request.method === 'POST' && request.payload?.theme === 'light');
  assert.equal(themeWrite.payload.user_id, owner);
  assert.equal(Object.hasOwn(themeWrite.payload, 'language'), false);
  assert.equal(themeWrite.query.get('on_conflict'), 'user_id');
  assert.match(themeWrite.headers.prefer, /missing=default/);
  const otherRead = requests.find(request => request.method === 'GET' && request.query.get('id') === 'eq.' + other);
  assert.ok(otherRead);
  assert.ok(requests.every(request => request.headers.apikey === 'test-server-key'));
}));

test('hosted database failures are classified without exposing SQL, URLs or credentials', async () => cloudFixture(async (service, _requests, setFailure) => {
  const owner = randomUUID();
  for (const [status, code, expected] of [[404, 'PGRST205', 'DATABASE_SCHEMA_MISSING'], [403, '42501', 'DATABASE_ACCESS_DENIED'],
    [401, undefined, 'DATABASE_ACCESS_DENIED'], [403, undefined, 'DATABASE_ACCESS_DENIED'], [500, 'XX000', 'DATABASE_UNAVAILABLE']]) {
    setFailure({ status, body: { code, message: 'sensitive SQL and private server token', details: 'private URL' } });
    await assert.rejects(service.profile(owner), error => {
      const body = error.getResponse();
      assert.equal(body.error.code, expected);
      assert.doesNotMatch(JSON.stringify(body), /sensitive|private server token|private URL/);
      return error.getStatus() === 503;
    });
  }
}));
