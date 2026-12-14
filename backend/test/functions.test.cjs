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

test('background endpoint ignores unsigned and malformed requests before creating workers', async () => {
  const { handler } = require('../netlify/functions/media-background');
  await assert.doesNotReject(() => handler({ httpMethod: 'POST', headers: {}, body: '{"kind":"download"}' }));
  await assert.doesNotReject(() => handler({ httpMethod: 'GET', headers: {} }));
});
