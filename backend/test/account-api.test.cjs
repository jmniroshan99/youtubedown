require('reflect-metadata');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { mkdtemp, rm, stat } = require('node:fs/promises');
const { join } = require('node:path');
const { tmpdir } = require('node:os');
const { createApp } = require('../dist/bootstrap');
const { Config } = require('../dist/config');
const { SupabaseService } = require('../dist/supabase.service');
const { DatabaseService } = require('../dist/database.service');

test('account API validates writes, isolates owners and persists through a NestJS restart', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'nest-database-http-'));
  const previous = Object.fromEntries(['LOCAL_DEVELOPMENT','LOCAL_DATA_DIR','WORKER_SECRET'].map(key => [key, process.env[key]]));
  process.env.LOCAL_DEVELOPMENT = 'true'; process.env.LOCAL_DATA_DIR = directory; process.env.WORKER_SECRET = 'test-secret-'.repeat(6);
  let app, base;
  const request = (path, token, method = 'GET', body) => fetch(base + path, { method,
    headers: { Origin: 'http://127.0.0.1:5173', 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  try {
    app = await createApp(); await app.listen(0, '127.0.0.1'); base = await app.getUrl();
    assert.equal((await request('/api/me/profile')).status, 401);
    const a = await (await request('/api/local/session', null, 'POST', {})).json();
    const b = await (await request('/api/local/session', null, 'POST', {})).json();
    const token = a.access_token;
    assert.deepEqual(await (await request('/api/me/profile', token)).json(), { id: a.user.id, display_name: '' });
    assert.deepEqual(await (await request('/api/me/settings', token)).json(), { user_id: a.user.id, theme: 'dark', language: 'en' });
    const saved = await request('/api/me/profile', token, 'PATCH', { display_name: "  Alice O'Brien  " });
    assert.equal(saved.status, 200);
    assert.equal((await saved.json()).display_name, "Alice O'Brien");
    const patched = await Promise.all([
      request('/api/me/settings', token, 'PATCH', { theme: 'light' }),
      request('/api/me/settings', token, 'PATCH', { language: 'si' }),
    ]);
    assert.ok(patched.every(response => response.status === 200));
    assert.deepEqual(await (await request('/api/me/settings', token)).json(), { user_id: a.user.id, theme: 'light', language: 'si' });
    assert.deepEqual(await (await request('/api/me/profile?user_id=' + a.user.id, b.access_token)).json(), { id: b.user.id, display_name: '' });
    assert.equal((await request('/api/me/profile', token, 'PATCH', { user_id: b.user.id, display_name: 'Other owner' })).status, 400);
    for (const value of [{ theme: null }, { theme: 'invalid' }, { language: 'xx' }, { user_id: b.user.id, theme: 'dark' }]) {
      const response = await request('/api/me/settings', token, 'PATCH', value);
      assert.equal(response.status, 400); assert.equal((await response.json()).error.code, 'INVALID_REQUEST');
    }
    assert.equal((await request('/api/me/profile', token, 'PATCH', { display_name: 'x'.repeat(101) })).status, 400);
    assert.equal((await request('/api/me/profile/' + b.user.id, token)).status, 404);
    const preflight = await fetch(base + '/api/me/settings', { method: 'OPTIONS', headers: {
      Origin: 'http://127.0.0.1:5173', 'Access-Control-Request-Method': 'PATCH', 'Access-Control-Request-Headers': 'Authorization,Content-Type',
    } });
    assert.match(preflight.headers.get('access-control-allow-methods'), /PATCH/);
    await app.close(); app = undefined;
    assert.ok((await stat(join(directory, 'database.sqlite'))).size > 0);
    app = await createApp(); await app.listen(0, '127.0.0.1'); base = await app.getUrl();
    assert.equal((await (await request('/api/me/profile', token)).json()).display_name, "Alice O'Brien");
    assert.equal((await (await request('/api/me/settings', token)).json()).theme, 'light');
  } finally {
    await app?.close(); await rm(directory, { recursive: true, force: true });
    for (const [key, value] of Object.entries(previous)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
  }
});

test('database account routes work when media queue configuration is incomplete', async () => {
  const app = await createApp();
  const config = app.get(Config);
  Object.defineProperty(config, 'authenticationConfigured', { value: true });
  Object.defineProperty(config, 'configured', { value: false });
  const owner = '11111111-1111-4111-8111-111111111111';
  app.get(SupabaseService).user = async () => ({ id: owner });
  app.get(DatabaseService).profile = async id => ({ id, display_name: 'Account' });
  try {
    await app.listen(0, '127.0.0.1'); const base = await app.getUrl();
    const headers = { Authorization: 'Bearer verified-test-token', 'Content-Type': 'application/json' };
    const profile = await fetch(base + '/api/me/profile', { headers });
    assert.equal(profile.status, 200); assert.equal((await profile.json()).id, owner);
    const download = await fetch(base + '/api/analyze', { method: 'POST', headers, body: JSON.stringify({ url: 'https://example.org/video' }) });
    assert.equal(download.status, 503); assert.equal((await download.json()).error.code, 'NOT_CONFIGURED');
  } finally { await app.close(); }
});
