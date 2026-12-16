require('reflect-metadata');
const { describe, test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { createApp } = require('../dist/bootstrap');
const { Config } = require('../dist/config');
const { Store } = require('../dist/store.service');
const { SupabaseService } = require('../dist/supabase.service');
const { Dispatch } = require('../dist/dispatch.service');
const { Cleanup } = require('../dist/cleanup.service');
const { publicAnalysis, publicJob } = require('../dist/types');

describe('NestJS HTTP contract', () => {
  let app, base, store, supabase, config, dispatch;
  const data = new Map();
  const owner = '11111111-1111-4111-8111-111111111111';
  const other = '22222222-2222-4222-8222-222222222222';
  const jobId = '33333333-3333-4333-8333-333333333333';
  const analysisId = '44444444-4444-4444-8444-444444444444';
  const format = { id: 'video-0', label: '720p · MP4', ext: 'mp4', kind: 'video', _selector: '18' };
  before(async () => {
    app = await createApp(); config = app.get(Config);
    Object.defineProperty(config, 'configured', { value: true, configurable: true });
    Object.defineProperty(config, 'authenticationConfigured', { value: true, configurable: true });
    store = app.get(Store); supabase = app.get(SupabaseService); dispatch = app.get(Dispatch);
    store.get = async key => data.get(key) || null;
    store.set = async (key, value) => { data.set(key, value); };
    store.rate = async () => {};
    supabase.user = async token => ({ id: token === 'other' ? other : owner, app_metadata: token === 'admin' ? { role: 'admin' } : {} });
    supabase.providers = async () => [];
    dispatch.send = async () => {};
    await app.listen(0, '127.0.0.1'); base = await app.getUrl();
    data.set(`nest:job:${jobId}`, { id: jobId, user_id: owner, source_url: 'https://example.org/video', title: 'Title',
      platform: 'Example', format_spec: format, selected_format: format.label, guest: false, status: 'completed',
      progress: 100, created_at: new Date().toISOString(), updated_at: new Date().toISOString() });
  });
  after(async () => app?.close());
  const request = async (path, options = {}, token = 'owner') => {
    const response = await fetch(base + path, { ...options, headers: { 'Content-Type': 'application/json',
      ...(token ? { Authorization: 'Bearer ' + token } : {}), ...options.headers } });
    return { response, body: await response.json() };
  };
  test('requires verified identities and emits private responses', async () => {
    const { response, body } = await request('/api/downloads', {}, '');
    assert.equal(response.status, 401); assert.equal(body.error.code, 'SIGN_IN_REQUIRED');
    assert.equal(response.headers.get('cache-control'), 'private, no-store');
  });
  test('validates bodies and URL parameters before starting work', async () => {
    for (const body of [{ url: 'https://example.org', format_spec: {} }, { url: 123 }, {}]) {
      assert.equal((await request('/api/analyze', { method: 'POST', body: JSON.stringify(body) })).response.status, 400);
    }
    assert.equal((await request('/api/downloads/not-a-uuid')).response.status, 400);
    assert.equal((await request('/api/downloads?offset=-1')).response.status, 400);
    assert.equal((await request('/api/downloads', { method: 'POST', body: JSON.stringify({ analysis_id: analysisId, format_id: 'video-0', idempotency_key: 'bad' }) })).response.status, 400);
  });
  test('rejects private source URLs and accepts public analysis as a queued background task', async () => {
    assert.equal((await request('/api/analyze', { method: 'POST', body: JSON.stringify({ url: 'http://169.254.169.254/' }) })).response.status, 400);
    let accepted = false;
    dispatch.send = async task => { accepted = task.kind === 'analyze'; };
    const { response, body } = await request('/api/analyze', { method: 'POST', body: JSON.stringify({ url: 'https://example.org/video' }) });
    assert.equal(response.status, 202); assert.equal(body.status, 'queued'); assert.equal(accepted, true);
    assert.ok(data.has(store.analysisKey(owner, body.analysis_id)));
  });
  test('invalid and oversized JSON keep client-error status and private CORS responses', async () => {
    for (const [payload, status, code] of [
      ['{"url":', 400, 'INVALID_REQUEST'],
      [JSON.stringify({ url: 'x'.repeat(17000) }), 413, 'PAYLOAD_TOO_LARGE'],
    ]) {
      const { response, body } = await request('/api/analyze', { method: 'POST', body: payload, headers: { Origin: 'http://localhost:5173' } });
      assert.equal(response.status, status);
      assert.equal(body.error.code, code);
      assert.equal(response.headers.get('cache-control'), 'private, no-store');
      assert.equal(response.headers.get('access-control-allow-origin'), 'http://localhost:5173');
    }
  });
  test('does not return success when background dispatch fails', async () => {
    dispatch.send = async () => { throw new Error('dispatch unavailable'); };
    const { response, body } = await request('/api/analyze', { method: 'POST', body: JSON.stringify({ url: 'https://example.org/video' }) });
    assert.equal(response.status, 503); assert.equal(body.error.code, 'SERVICE_UNAVAILABLE');
    dispatch.send = async () => {};
  });
  test('prevents cross-owner job and analysis access', async () => {
    assert.equal((await request(`/api/downloads/${jobId}`, {}, 'other')).response.status, 404);
    data.set(store.analysisKey(owner, analysisId), { analysis_id: analysisId, user_id: owner, url: 'https://example.org',
      status: 'completed', guest: false, title: 'Title', platform: 'Example', duration: 10, formats: [format], created_at: new Date().toISOString() });
    assert.equal((await request(`/api/analyze/${analysisId}`, {}, 'other')).response.status, 404);
    const own = await request(`/api/downloads/${jobId}`);
    assert.equal(own.response.status, 200); assert.equal(own.body.title, 'Title');
    assert.equal('format_spec' in own.body, false); assert.equal('storage_path' in own.body, false);
  });
  test('server selection rejects invented formats', async () => {
    const { response, body } = await request('/api/downloads', { method: 'POST', body: JSON.stringify({ analysis_id: analysisId, format_id: 'arbitrary-selector', idempotency_key: jobId }) });
    assert.equal(response.status, 400); assert.equal(body.error.code, 'INVALID_FORMAT');
  });
  test('provider mutations require verified admin metadata', async () => {
    const { response, body } = await request('/api/providers', { method: 'POST', body: JSON.stringify({ name: 'Example', domains: ['example.org'] }) });
    assert.equal(response.status, 403); assert.equal(body.error.code, 'ADMIN_REQUIRED');
  });
  test('never signs an object outside the verified owner and job namespace', async () => {
    const job = data.get(`nest:job:${jobId}`);
    job.storage_path = `ephemeral/${other}__${jobId}__1900000000.mp4`;
    job.expires_at = new Date(Date.now() + 100000).toISOString();
    const { response, body } = await request(`/api/downloads/${jobId}/file`);
    assert.equal(response.status, 403); assert.equal(body.error.code, 'FILE_FORBIDDEN');
    job.storage_path = `ephemeral/${owner}__${jobId}__1900000000.mp4`;
    job.expires_at = new Date(Date.now() - 1000).toISOString();
    const update = store.update;
    store.update = async (_id, delta) => Object.assign(job, delta);
    assert.equal((await request(`/api/downloads/${jobId}/file`)).response.status, 410);
    assert.equal(job.status, 'expired');
    store.update = update;
  });
  test('unknown routes and missing configuration return structured JSON errors', async () => {
    assert.equal((await request('/api/unknown')).response.status, 404);
    Object.defineProperty(config, 'configured', { value: false, configurable: true });
    Object.defineProperty(config, 'authenticationConfigured', { value: false, configurable: true });
    const health = await request('/health');
    assert.equal(health.response.status, 503); assert.equal(health.body.status, 'not_configured');
    assert.equal((await request('/api/providers')).body.error.code, 'NOT_CONFIGURED');
    Object.defineProperty(config, 'configured', { value: true, configurable: true });
    Object.defineProperty(config, 'authenticationConfigured', { value: true, configurable: true });
  });
  test('cleanup deletes only hard-expired objects and advances over a full page', async () => {
    const removed = []; const writes = [];
    const old = `ephemeral/${owner}__${jobId}__1000000000.mp4`;
    const cleanup = new Cleanup(config,
      { get: async () => 0, set: async (...args) => writes.push(args), sweep: async () => {} },
      { client: { storage: { from: () => ({ list: async () => ({ data: [
        { name: old.replace('ephemeral/', '') }, { name: `${owner}__${jobId}__9900000000.mp4` }, ...Array.from({ length: 98 }, (_, i) => ({ name: 'unrecognized-' + i })),
      ], error: null }) }) } }, remove: async paths => removed.push(...paths) });
    assert.deepEqual(await cleanup.run(), { removed: 1 });
    assert.deepEqual(removed, [old]); assert.equal(writes[0][1], 100);
  });
});

test('public payloads remove thumbnail sources and processing selectors', () => {
  const analysis = publicAnalysis({ analysis_id: 'id', user_id: 'secret', url: 'secret', _thumbnail: 'secret', guest: true,
    formats: [{ id: 'audio', _selector: 'secret', _audio: 'mp3' }] }, 100, 30);
  assert.equal(JSON.stringify(analysis).includes('secret'), false);
  assert.equal(JSON.stringify(publicJob({ format_spec: 'secret', storage_path: 'secret', guest: true, title: 'public' })).includes('secret'), false);
});
