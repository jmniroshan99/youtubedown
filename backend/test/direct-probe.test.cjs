const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { mkdtemp, readFile, writeFile, rm, access } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { resolve, join } = require('node:path');
const security = require('../dist/security');
const { directSample, fillDirectMediaInfo, probeLocalMedia, MAX_PROBE_BYTES } = require('../dist/direct-probe');
const { normalize } = require('../dist/formats');
const execute = promisify(execFile);
const bin = resolve(__dirname, '../bin');
const suffix = process.platform === 'win32' ? '.exe' : '';

async function fixture(context, handler, action) {
  const server = http.createServer(handler);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const request = http.request;
  const dns = context.mock.method(security, 'publicTarget', async () => ({ address: '127.0.0.1', family: 4 }));
  context.mock.method(http, 'request', (options, callback) => request({ ...options, port: server.address().port }, callback));
  try { await action(dns); }
  finally { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
}

test('direct analysis samples are capped even when a server ignores Range', async context => {
  await fixture(context, (request, response) => {
    assert.equal(request.headers.range, `bytes=0-${MAX_PROBE_BYTES - 1}`);
    assert.equal(request.headers['accept-encoding'], 'identity');
    response.writeHead(200, { 'Content-Type': 'video/mp4', 'Content-Length': MAX_PROBE_BYTES + 4096 });
    response.end(Buffer.alloc(MAX_PROBE_BYTES + 4096));
  }, async () => {
    const sample = await directSample('http://media.example/video.mp4', [], AbortSignal.timeout(5000));
    assert.equal(sample.body.length, MAX_PROBE_BYTES);
    assert.equal(sample.complete, false);
  });
});

test('redirects cannot reach private or disabled source destinations', async context => {
  let destination = 'http://127.0.0.1/private', requests = 0;
  await fixture(context, (_request, response) => {
    requests++; response.writeHead(302, { Location: destination }); response.end();
  }, async dns => {
    await assert.rejects(directSample('http://media.example/video.mp4', [], AbortSignal.timeout(5000)), error => error.getStatus() === 400);
    destination = 'http://disabled.example/video.mp4';
    await assert.rejects(directSample('http://media.example/video.mp4', ['disabled.example'], AbortSignal.timeout(5000)), /SOURCE_DISABLED/);
    assert.equal(requests, 2);
    assert.equal(dns.mock.callCount(), 2);
  });
});

test('analysis refuses manifests and non-media responses', async context => {
  const dns = context.mock.method(security, 'publicTarget', async () => { throw new Error('DNS must not be used'); });
  await assert.rejects(directSample('https://media.example/video.m3u8', [], AbortSignal.timeout(1000)), /DURATION_UNKNOWN/);
  assert.equal(dns.mock.callCount(), 0);
  dns.mock.restore();
  await fixture(context, (_request, response) => {
    response.writeHead(200, { 'Content-Type': 'text/html' }); response.end('<html>not media</html>');
  }, async () => {
    await assert.rejects(directSample('http://media.example/video.mp4', [], AbortSignal.timeout(5000)), /DURATION_UNKNOWN/);
  });
});

test('known source duration does not trigger another media request', async context => {
  const dns = context.mock.method(security, 'publicTarget', async () => { throw new Error('Unexpected probe'); });
  const info = { duration: 12, formats: [{ format_id: 'mp4', ext: 'mp4', protocol: 'https', url: 'https://media.example/source.mp4' }] };
  await fillDirectMediaInfo(info, bin, tmpdir(), [], AbortSignal.timeout(1000));
  assert.equal(info.duration, 12);
  assert.equal(dns.mock.callCount(), 0);
});

test('bounded direct MP4 bytes supply real duration, codecs and available audio choices', async context => {
  try { await access(join(bin, 'ffmpeg' + suffix)); await access(join(bin, 'ffprobe' + suffix)); }
  catch { context.skip('Run npm run media:setup before testing installed media tools.'); return; }
  const directory = await mkdtemp(join(tmpdir(), 'direct-probe-test-'));
  try {
    const file = join(directory, 'source.mp4');
    await execute(join(bin, 'ffmpeg' + suffix), ['-v', 'error', '-f', 'lavfi', '-i', 'color=c=black:s=160x90:d=0.5',
      '-f', 'lavfi', '-i', 'sine=frequency=440:duration=0.5', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac',
      '-movflags', '+faststart', '-shortest', file], { windowsHide: true, timeout: 15000 });
    const bytes = await readFile(file);
    await fixture(context, (_request, response) => {
      response.writeHead(206, { 'Content-Type': 'video/mp4', 'Content-Range': `bytes 0-${bytes.length - 1}/${bytes.length}`, 'Content-Length': bytes.length });
      response.end(bytes);
    }, async () => {
      const info = { direct: true, formats: [{ format_id: 'mp4', ext: 'mp4', protocol: 'http', url: 'http://media.example/source.mp4' }] };
      await fillDirectMediaInfo(info, bin, directory, [], AbortSignal.timeout(10000));
      assert.ok(info.duration >= 0.4 && info.duration <= 0.7);
      const result = normalize(info);
      assert.equal(result.formats[0].height, 90);
      assert.equal(result.formats[0].has_audio, true);
      assert.equal(result.formats[0].size, bytes.length);
      assert.ok(result.formats.some(format => format.id === 'audio-original' && format.ext === 'm4a'));
      assert.ok(result.formats.some(format => format.id === 'audio-mp3'));
    });
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('FFprobe cannot fetch a remote manifest while inspecting local bytes', async context => {
  try { await access(join(bin, 'ffprobe' + suffix)); }
  catch { context.skip('Run npm run media:setup before testing installed media tools.'); return; }
  const directory = await mkdtemp(join(tmpdir(), 'direct-probe-network-'));
  let requests = 0;
  const server = http.createServer((_request, response) => { requests++; response.end('should never be read'); });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const file = join(directory, 'source.media');
    await writeFile(file, `#EXTM3U\n#EXTINF:1,\nhttp://127.0.0.1:${server.address().port}/segment.ts\n#EXT-X-ENDLIST\n`);
    await assert.rejects(probeLocalMedia(file, bin, directory, AbortSignal.timeout(5000)));
    assert.equal(requests, 0);
  } finally { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); await rm(directory, { recursive: true, force: true }); }
});
