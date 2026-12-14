const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { access, mkdtemp, rm, writeFile } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join, resolve, dirname } = require('node:path');
const { guardedSelector } = require('../dist/formats');
const { guardedProxy } = require('../dist/egress');
const { runMedia } = require('../dist/process');
const { blockedSourceDomains, requireEnabledSource } = require('../dist/source-policy');
const { Media } = require('../dist/media.service');

test('disabled-domain policy covers subdomains and limits provider-test exemptions', async () => {
  const providers = [
    { id: 'blocked', enabled: false, domains: ['example.org'] },
    { id: 'other', enabled: false, domains: ['other.example'] },
    { id: 'enabled', enabled: true, domains: ['enabled.example'] },
  ];
  const blocked = blockedSourceDomains(providers);
  assert.throws(() => requireEnabledSource('video.EXAMPLE.ORG.', blocked), /SOURCE_DISABLED/);
  assert.doesNotThrow(() => requireEnabledSource('notexample.org', blocked));
  assert.doesNotThrow(() => requireEnabledSource('example.org.attacker.example', blocked));
  const tested = blockedSourceDomains(providers, 'blocked');
  assert.doesNotThrow(() => requireEnabledSource('video.example.org', tested));
  assert.throws(() => requireEnabledSource('other.example', tested), /SOURCE_DISABLED/);
  const media = new Media({}, {}, { providers: async () => providers });
  await assert.rejects(media.allowSource('https://example.org/video'), /SOURCE_DISABLED/);
  assert.deepEqual(await media.allowSource('https://enabled.example/video'), blocked);
  assert.deepEqual(await media.allowSource('https://example.org/video', 'blocked'), tested);
});

test('guarded proxy blocks each disabled HTTP and CONNECT destination before DNS', async () => {
  const proxy = await guardedProxy(['disabled.invalid']);
  try {
    for (const hostname of ['disabled.invalid', 'video.disabled.invalid']) {
      const response = await new Promise((resolve, reject) => {
        http.get(proxy.url, { path: `http://${hostname}/redirect-target`, agent: false }, result => {
          result.resume(); resolve(result);
        }).on('error', reject);
      }).catch(error => { error.message = `HTTP ${hostname}: ${error.message}`; throw error; });
      assert.equal(response.statusCode, 403);
      assert.equal(response.headers['x-youtubedown-egress-error'], 'SOURCE_DISABLED');
      const tunnel = await new Promise((resolve, reject) => {
        const request = http.request(proxy.url, { method: 'CONNECT', path: `${hostname}:443`, agent: false });
        request.on('connect', (result, socket) => { socket.destroy(); resolve(result); });
        request.on('error', reject); request.end();
      }).catch(error => { error.message = `CONNECT ${hostname}: ${error.message}`; throw error; });
      assert.equal(tunnel.statusCode, 403);
      assert.equal(tunnel.headers['x-youtubedown-egress-error'], 'SOURCE_DISABLED');
    }
  } finally { await proxy.close(); }
});

test('download selectors reject injected selection rules', () => {
  for (const selector of ['18/rtsp', '18[protocol=rtmp]', '18+140+249', '18,140', '']) {
    assert.throws(() => guardedSelector(selector), /INVALID_FORMAT/);
  }
});

test('yt-dlp refuses a reused format ID after its protocol or DRM policy changes', async context => {
  const suffix = process.platform === 'win32' ? '.exe' : '';
  const binary = resolve(__dirname, '../bin/yt-dlp' + suffix);
  try { await access(binary); } catch { context.skip('Run npm run media:setup to exercise the installed yt-dlp selector parser.'); return; }
  const directory = await mkdtemp(join(tmpdir(), 'nest-media-policy-'));
  const path = join(directory, 'info.json');
  const selected = async (formats, selector) => {
    await writeFile(path, JSON.stringify({ id: 'policy-fixture', title: 'Policy fixture', duration: 5,
      extractor: 'generic', extractor_key: 'Generic', webpage_url: 'https://example.org/video', formats }));
    return runMedia(binary, ['--ignore-config', '--no-plugin-dirs', '--no-cache-dir', '--no-warnings', '--no-check-formats',
      '--simulate', '--load-info-json', path, '--format', guardedSelector(selector), '--print', 'format_id'], directory,
      AbortSignal.timeout(15000));
  };
  const video = protocol => ({ format_id: '18', ext: 'mp4', protocol, vcodec: 'avc1', acodec: 'aac',
    url: protocol === 'rtmp' ? 'rtmp://127.0.0.1/private' : 'https://example.org/media.mp4' });
  try {
    assert.equal((await selected([video('https')], '18')).trim(), '18');
    await assert.rejects(selected([video('rtmp')], '18'), /Requested format is not available/i);
    await assert.rejects(selected([{ ...video('https'), has_drm: true }], '18'), /Requested format is not available|DRM protected/i);
    const audio = { format_id: '140', ext: 'm4a', protocol: 'https', vcodec: 'none', acodec: 'aac', url: 'https://example.org/audio.m4a' };
    assert.equal((await selected([{ ...video('https'), acodec: 'none' }, audio], '18+140')).trim(), '18+140');
    await assert.rejects(selected([{ ...video('https'), acodec: 'none' }, { ...audio, protocol: 'rtsp', url: 'rtsp://127.0.0.1/private' }], '18+140'), /Requested format is not available/i);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('unsupported native HLS fallback cannot open a remote FFmpeg input', async context => {
  const suffix = process.platform === 'win32' ? '.exe' : '';
  const binary = resolve(__dirname, '../bin/yt-dlp' + suffix);
  const ffmpeg = resolve(__dirname, '../bin/ffmpeg' + suffix);
  try { await Promise.all([access(binary), access(ffmpeg)]); } catch {
    context.skip('Run npm run media:setup to exercise native HLS fallback with installed media tools.'); return;
  }
  const directory = await mkdtemp(join(tmpdir(), 'nest-hls-fallback-'));
  let networkRequests = 0;
  const trap = http.createServer((_request, response) => {
    networkRequests++;
    response.writeHead(500, { Connection: 'close' }); response.end();
  });
  trap.on('connect', (_request, socket) => { networkRequests++; socket.destroy(); });
  await new Promise(resolve => trap.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${trap.address().port}`;
  const manifest = `#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:1\n#EXT-X-KEY:METHOD=SAMPLE-AES,URI="${origin}/key"\n#EXTINF:1,\n${origin}/segment.ts\n#EXT-X-ENDLIST\n`;
  const path = join(directory, 'info.json');
  await writeFile(path, JSON.stringify({ id: 'hls-fallback', title: 'HLS fallback fixture', duration: 1,
    extractor: 'generic', extractor_key: 'Generic', webpage_url: 'https://example.org/video',
    formats: [{ format_id: '18', ext: 'mp4', protocol: 'm3u8_native', vcodec: 'avc1', acodec: 'aac',
      url: origin + '/manifest.m3u8', hls_media_playlist_data: manifest }] }));
  const media = new Media({ binDir: dirname(binary) }, {}, {});
  try {
    await assert.rejects(runMedia(binary, [...media.baseArgs(origin), '--downloader', 'm3u8:native',
      '--load-info-json', path, '--format', guardedSelector('18'), '--output', join(directory, 'media.%(ext)s')],
      directory, AbortSignal.timeout(15000)), error => {
      assert.match(error.message, /Protocol ['"]?http['"]? not on whitelist ['"]?file,pipe/i);
      assert.match(error.message, /ffmpeg exited with code/i);
      return true;
    });
    assert.equal(networkRequests, 0, 'FFmpeg fallback must reject the input before any HTTP/proxy request');
  } finally {
    trap.closeAllConnections();
    await new Promise(resolve => trap.close(resolve));
    await rm(directory, { recursive: true, force: true });
  }
});
