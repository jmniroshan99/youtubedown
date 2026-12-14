import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { dirname, resolve, join } from 'node:path';
import { mkdir, writeFile, readFile, copyFile, chmod, stat, rm } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { gunzipSync } from 'node:zlib';
import { execFileSync } from 'node:child_process';
const require = createRequire(import.meta.url);
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const bin = join(root, 'bin');
const version = process.env.YTDLP_VERSION || '2026.12.06';
if (!/^\d{4}\.\d{2}\.\d{2}$/.test(version)) throw new Error('YTDLP_VERSION must be a stable release date');
if (!['win32', 'linux', 'darwin'].includes(process.platform) || !['x64', 'arm64'].includes(process.arch)) throw new Error('Unsupported media runtime');
const suffix = process.platform === 'win32' ? '.exe' : '';
const asset = process.platform === 'win32' ? process.arch === 'arm64' ? 'yt-dlp_arm64.exe' : 'yt-dlp.exe'
  : process.platform === 'darwin' ? 'yt-dlp_macos' : process.arch === 'arm64' ? 'yt-dlp_linux_aarch64' : 'yt-dlp_linux';
await mkdir(bin, { recursive: true });
// Never leave a readiness marker from a different platform or an incomplete build.
await rm(join(bin, 'manifest.json'), { force: true });
async function download(url) {
  const response = await fetch(url, { signal: AbortSignal.timeout(180000) });
  if (!response.ok) throw new Error(`Download failed (${response.status}): ${url}`);
  return Buffer.from(await response.arrayBuffer());
}
const release = `https://github.com/yt-dlp/yt-dlp/releases/download/${version}`;
const sums = (await download(`${release}/SHA2-256SUMS`)).toString();
const expected = sums.split(/\r?\n/).map(line => line.trim().split(/\s+/)).find(([, name]) => name?.replace(/^\*/, '') === asset)?.[0];
if (!expected || !/^[a-f0-9]{64}$/.test(expected)) throw new Error('Missing yt-dlp checksum');
const destination = join(bin, 'yt-dlp' + suffix);
let data;
try { data = await readFile(destination); } catch { /* First install. */ }
if (!data || createHash('sha256').update(data).digest('hex') !== expected) {
  console.log(`Downloading yt-dlp ${version} (${process.platform}/${process.arch})`);
  data = await download(`${release}/${asset}`);
  if (createHash('sha256').update(data).digest('hex') !== expected) throw new Error('yt-dlp checksum mismatch');
  await writeFile(destination, data);
}
// ffmpeg-static's install script can be disabled by npm. Fetch the same pinned
// upstream binary explicitly when necessary, keeping TLS verification enabled.
const ffmpeg = require('ffmpeg-static');
try { await stat(ffmpeg); } catch {
  const metadata = require('ffmpeg-static/package.json')['ffmpeg-static'];
  const tag = metadata['binary-release-tag'];
  const compressed = await download(`https://github.com/eugeneware/ffmpeg-static/releases/download/${tag}/ffmpeg-${process.platform}-${process.arch}.gz`);
  await writeFile(ffmpeg, gunzipSync(compressed));
}
await copyFile(ffmpeg, join(bin, 'ffmpeg' + suffix));
await copyFile(require('ffprobe-static').path, join(bin, 'ffprobe' + suffix));
for (const name of ['yt-dlp', 'ffmpeg', 'ffprobe']) await chmod(join(bin, name + suffix), 0o755);
const run = file => execFileSync(join(bin, file + suffix), file === 'yt-dlp' ? ['--version'] : ['-version'], { timeout: 30000, windowsHide: true }).toString().split(/\r?\n/)[0];
const manifest = { platform: process.platform, architecture: process.arch, ytdlp: run('yt-dlp'), ffmpeg: run('ffmpeg'), ffprobe: run('ffprobe'),
  siteUrl: process.env.DEPLOY_URL || process.env.DEPLOY_PRIME_URL || process.env.URL || '' };
await writeFile(join(bin, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
console.log('Media tools prepared:', manifest);
