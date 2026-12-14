const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { mkdtemp, rm } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { mediaUrl, publicAddress, publicTarget, downloadFilename, objectExpiry } = require('../dist/security');
const { guardedProxy } = require('../dist/egress');
const { normalize } = require('../dist/formats');
const { runMedia } = require('../dist/process');
const { signTask, verifyTask } = require('../dist/dispatch.service');

test('rejects private, mapped, transition, and non-web URLs before dispatch', () => {
  for (const url of ['http://127.0.0.1/x', 'http://2130706433/', 'http://0x7f000001/', 'http://169.254.169.254/', 'http://10.0.0.1/', 'http://[::1]/',
    'http://[::ffff:127.0.0.1]/', 'http://[64:ff9b::7f00:1]/', 'http://[2002:7f00:1::]/', 'file:///tmp/a', 'https://user:pass@example.org/', 'https://example.org:8443/', 'https://localhost./']) {
    assert.throws(() => mediaUrl(url), url);
  }
  assert.equal(mediaUrl('https://example.org/video#frag').href, 'https://example.org/video');
  assert.equal(publicAddress('8.8.8.8'), '8.8.8.8');
});

test('egress rejects private DNS targets and private HTTPS CONNECT tunnels', async () => {
  const proxy = await guardedProxy();
  try {
    const status = await new Promise((resolve, reject) => {
      http.get(proxy.url, { path: 'http://localhost/' }, res => { res.resume(); resolve(res.statusCode); }).on('error', reject);
    });
    assert.equal(status, 403);
    const tunnel = await new Promise((resolve, reject) => {
      const request = http.request(proxy.url, { method: 'CONNECT', path: '127.0.0.1:443' });
      request.on('connect', (res, socket) => { resolve(res.statusCode); socket.destroy(); });
      request.on('error', reject); request.end();
    });
    assert.equal(tunnel, 403);
  } finally { await proxy.close(); }
});

test('public DNS pinning prefers Lambda-compatible IPv4 and rejects mixed private answers', async () => {
  const target = await publicTarget('cdn.example', async () => [
    { address: '2606:4700:4700::1111', family: 6 }, { address: '1.1.1.1', family: 4 },
  ]);
  assert.equal(target.address, '1.1.1.1');
  await assert.rejects(publicTarget('mixed.example', async () => [
    { address: '1.1.1.1', family: 4 }, { address: '10.0.0.1', family: 4 },
  ]), /TARGET_REJECTED/);
});

test('worker signatures reject modified bodies, wrong secrets, and expired requests', () => {
  const secret = 'test-worker-secret-'.repeat(3), body = '{"kind":"download"}', timestamp = String(Date.now());
  const signature = signTask(body, timestamp, secret);
  assert.equal(verifyTask(body, timestamp, signature, secret), true);
  assert.equal(verifyTask(body + ' ', timestamp, signature, secret), false);
  assert.equal(verifyTask(body, timestamp, signature, 'other'.repeat(10)), false);
  const stale = String(Date.now() - 180000);
  assert.equal(verifyTask(body, stale, signTask(body, stale, secret), secret), false);
});

test('media subprocesses receive no application credentials and can be terminated', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'nest-process-test-'));
  const oldSecret = process.env.SUPABASE_SECRET_KEY;
  process.env.SUPABASE_SECRET_KEY = 'test-secret-must-not-reach-child';
  try {
    const output = await runMedia(process.execPath, ['-e', 'process.stdout.write(process.env.SUPABASE_SECRET_KEY || "absent")'], directory, new AbortController().signal);
    assert.equal(output, 'absent');
    const controller = new AbortController();
    const pending = runMedia(process.execPath, ['-e', 'setInterval(()=>{},1000)'], directory, controller.signal);
    setTimeout(() => controller.abort(new Error('PROCESSING_TIMEOUT')), 100);
    await assert.rejects(pending, /PROCESSING_TIMEOUT/);
  } finally {
    if (oldSecret === undefined) delete process.env.SUPABASE_SECRET_KEY; else process.env.SUPABASE_SECRET_KEY = oldSecret;
    await rm(directory, { recursive: true, force: true });
  }
});

test('formats preserve real containers and merge compatible streams only', () => {
  const result = normalize({ title: 'Example', duration: 10, formats: [
    { format_id: '140', ext: 'm4a', vcodec: 'none', acodec: 'mp4a.40.2', filesize: 20 },
    { format_id: '137', ext: 'mp4', vcodec: 'avc1', acodec: 'none', height: 1080, filesize: 100 },
    { format_id: 'bad', ext: 'mp4', has_drm: true, vcodec: 'avc1', acodec: 'aac' },
    { format_id: 'unsafe/selector', ext: 'mp4', vcodec: 'avc1', acodec: 'aac' },
  ] });
  assert.equal(result.formats[0]._selector, '137+140');
  assert.equal(result.formats[0].size, 120);
  assert.equal(result.formats[0].ext, 'mp4');
  assert.equal(result.formats.find(f => f.id === 'audio-original').ext, 'm4a');
  assert.equal(result.formats.some(f => f._selector.includes('bad')), false);
  assert.throws(() => normalize({ is_live: true }), /LIVE_UNSUPPORTED/);
  assert.throws(() => normalize({ _type: 'playlist' }), /PLAYLIST_UNSUPPORTED/);
  assert.throws(() => normalize({ has_drm: true }), /DRM_UNSUPPORTED/);
});

test('opaque storage ownership and hard expiry are validated independently', () => {
  const user = '11111111-1111-4111-8111-111111111111', job = '22222222-2222-4222-8222-222222222222';
  const path = `ephemeral/${user}__${job}__1900000000.mp4`;
  assert.equal(objectExpiry(path, user, job), 1900000000);
  assert.equal(objectExpiry(path, job, user), null);
  assert.equal(objectExpiry('../' + path), null);
  const filename = downloadFilename('CON<>:"/\\|?*\u0000 ටෙස්ට්', 'mp4');
  assert.ok(filename.startsWith('youtubedown - CON'));
  assert.ok(filename.endsWith('.mp4'));
  assert.ok(filename.includes('ටෙස්ට්'));
  assert.doesNotMatch(filename, /[<>:"/\\|?*\u0000]/);
});
