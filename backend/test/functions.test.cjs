const { test } = require('node:test');
const assert = require('node:assert/strict');

test('Netlify API adapter routes rewritten URLs and returns real health JSON', async () => {
  const { handler } = require('../netlify/functions/api');
  const response = await handler({
    httpMethod: 'GET', path: '/.netlify/functions/api/health', headers: { host: 'example.netlify.app' },
    body: null, isBase64Encoded: false, queryStringParameters: null, requestContext: {},
  }, { callbackWaitsForEmptyEventLoop: true });
  assert.equal(response.statusCode, 503);
  assert.equal(JSON.parse(response.body).status, 'not_configured');
  assert.match(response.headers['content-type'] || response.headers['Content-Type'], /application\/json/);
  const rewritten = await handler({ httpMethod: 'GET', path: '/backend/health', requestPath: '/backend/health',
    headers: {}, body: '', requestContext: {} }, {});
  assert.equal(JSON.parse(rewritten.body).status, 'not_configured');
});

test('Netlify parses guest analysis JSON, including base64 events, before validating and queuing', async t => {
  const { handler } = require('../netlify/functions/api');
  const { Config } = require('../dist/config');
  const { SupabaseService } = require('../dist/supabase.service');
  const { PostgresStore } = require('../dist/postgres-store');
  const { Dispatch } = require('../dist/dispatch.service');
  const owner = '11111111-1111-4111-8111-111111111111';
  t.mock.getter(Config.prototype, 'authenticationConfigured', () => true);
  t.mock.getter(Config.prototype, 'configured', () => true);
  t.mock.method(SupabaseService.prototype, 'user', async () => ({ id: owner, is_anonymous: true }));
  t.mock.method(PostgresStore.prototype, 'rate', async () => {});
  const saved = t.mock.method(PostgresStore.prototype, 'set', async () => {});
  const dispatched = t.mock.method(Dispatch.prototype, 'send', async () => {});
  const post = (json, encoded = false) => handler({
    httpMethod: 'POST', path: '/.netlify/functions/api/api/analyze',
    headers: { 'content-type': 'application/json', authorization: 'Bearer test', 'x-nf-client-connection-ip': '192.0.2.1' },
    requestContext: { identity: { sourceIp: '192.0.2.1' } },
    isBase64Encoded: encoded, body: encoded ? Buffer.from(json).toString('base64') : json,
  }, {});
  const url = 'https://youtu.be/Ab12Cd34E_5?si=example-share-id';
  for (const encoded of [false, true]) {
    const response = await post(JSON.stringify({ url }), encoded);
    assert.equal(response.statusCode, 202);
    const { analysis_id, status } = JSON.parse(response.body);
    assert.equal(status, 'queued');
    assert.equal(saved.mock.calls.at(-1).arguments[1].url, url);
    assert.deepEqual(dispatched.mock.calls.at(-1).arguments[0], { kind: 'analyze', id: analysis_id, user_id: owner });
  }
  for (const [json, status, code] of [
    ['{"url":', 400, 'INVALID_REQUEST'],
    [JSON.stringify({ url, user_id: owner }), 400, 'INVALID_REQUEST'],
    [JSON.stringify({ url: 'x'.repeat(17000) }), 413, 'PAYLOAD_TOO_LARGE'],
  ]) {
    const response = await post(json, true);
    assert.equal(response.statusCode, status);
    assert.equal(JSON.parse(response.body).error.code, code);
  }
  assert.equal(dispatched.mock.callCount(), 2);
});

test('background endpoint ignores unsigned and malformed requests before creating workers', async () => {
  const { handler } = require('../netlify/functions/media-background');
  await assert.doesNotReject(() => handler({ httpMethod: 'POST', headers: {}, body: '{"kind":"download"}' }));
  await assert.doesNotReject(() => handler({ httpMethod: 'GET', headers: {} }));
});
