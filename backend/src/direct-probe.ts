import http from 'node:http';
import https from 'node:https';
import { writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { MediaFormat, MediaInfo } from './formats';
import { mediaUrl, publicTarget } from './security';
import { requireEnabledSource } from './source-policy';
import { runMedia } from './process';

export const MAX_PROBE_BYTES = 2 * 1024 ** 2;
const CONTAINERS = new Set(['mp4', 'mov', 'm4a', 'm4v', '3gp', 'webm', 'mkv', 'flac', 'mp3', 'wav', 'ogg', 'opus']);
interface ProbeFormat extends MediaFormat { url?: string; http_headers?: Record<string, string> }
export interface ProbeInfo extends MediaInfo {
  direct?: boolean; url?: string; http_headers?: Record<string, string>; formats?: ProbeFormat[];
}
interface ProbeResult { duration: number; vcodec?: string; acodec?: string; height?: number }

// A failed duration probe is not permission to fetch a whole video during analysis.
// Every redirect is validated and pinned, and at most 2 MiB of response bytes are kept.
export async function directSample(source: string, blockedDomains: readonly string[], parent: AbortSignal,
  headers: Record<string, string> = {}) {
  const signal = AbortSignal.any([parent, AbortSignal.timeout(10000)]);
  let current = source;
  const safeHeaders = Object.fromEntries(Object.entries(headers).filter(([key, value]) =>
    ['referer', 'origin', 'user-agent'].includes(key.toLowerCase()) && value.length <= 4096 && !/[\r\n]/.test(value)));
  for (let redirect = 0; redirect < 5; redirect++) {
    signal.throwIfAborted();
    const url = mediaUrl(current);
    requireEnabledSource(url.hostname, blockedDomains);
    if (/\.(?:m3u8|mpd)(?:$|[?#])/i.test(url.pathname)) throw new Error('DURATION_UNKNOWN');
    const target = await new Promise<Awaited<ReturnType<typeof publicTarget>>>((resolve, reject) => {
      const abort = () => reject(signal.reason);
      signal.addEventListener('abort', abort, { once: true });
      publicTarget(url.hostname).then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
    });
    signal.throwIfAborted();
    const result = await new Promise<{ location?: string; body: Buffer; complete: boolean }>((resolve, reject) => {
      const request = (url.protocol === 'https:' ? https : http).request({ hostname: target.address, family: target.family,
        port: url.protocol === 'https:' ? 443 : 80, servername: url.hostname, path: url.pathname + url.search,
        headers: { ...safeHeaders, Host: url.host, Range: `bytes=0-${MAX_PROBE_BYTES - 1}`, 'Accept-Encoding': 'identity' }, signal,
      }, response => {
        if ([301, 302, 303, 307, 308].includes(response.statusCode || 0) && response.headers.location) {
          resolve({ location: response.headers.location, body: Buffer.alloc(0), complete: false }); response.destroy(); return;
        }
        const mime = (response.headers['content-type'] || '').split(';')[0].toLowerCase();
        if (![200, 206].includes(response.statusCode || 0) ||
          !/^(?:video\/|audio\/|application\/(?:octet-stream|mp4)$|binary\/octet-stream$)/.test(mime) ||
          (response.headers['content-encoding'] && response.headers['content-encoding'] !== 'identity')) {
          reject(new Error('DURATION_UNKNOWN')); response.destroy(); return;
        }
        const range = /^bytes 0-(\d+)\/(\d+)$/.exec(response.headers['content-range'] || '');
        if (response.statusCode === 206 && (!range || Number(range[1]) >= MAX_PROBE_BYTES)) {
          reject(new Error('DURATION_UNKNOWN')); response.destroy(); return;
        }
        const total = range ? Number(range[2]) : Number(response.headers['content-length']);
        const chunks: Buffer[] = []; let size = 0, settled = false;
        const finish = (ended: boolean) => {
          if (settled) return;
          settled = true;
          resolve({ body: Buffer.concat(chunks, size), complete: ended && Number.isSafeInteger(total) && total > 0 && size === total });
        };
        response.on('data', (chunk: Buffer) => {
          const remaining = MAX_PROBE_BYTES - size;
          const part = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk;
          chunks.push(part); size += part.length;
          if (size >= MAX_PROBE_BYTES) { finish(false); response.destroy(); }
        });
        response.on('error', error => { if (!settled) reject(error); });
        response.on('end', () => finish(true));
      });
      request.on('error', reject); request.end();
    });
    if (result.location) { current = new URL(result.location, url).href; continue; }
    return result;
  }
  throw new Error('DURATION_UNKNOWN');
}

export async function probeLocalMedia(file: string, binDir: string, directory: string, signal: AbortSignal): Promise<ProbeResult> {
  const binary = join(binDir, 'ffprobe' + (process.platform === 'win32' ? '.exe' : ''));
  const raw = await runMedia(binary, ['-v', 'error', '-protocol_whitelist', 'file,pipe',
    '-format_whitelist', 'mov,matroska,webm,flac,mp3,wav,aac,ogg,avi,flv,mpegts', '-analyzeduration', '3000000',
    '-probesize', String(MAX_PROBE_BYTES), '-show_entries', 'format=duration:stream=codec_type,codec_name,height', '-of', 'json', file],
    directory, AbortSignal.any([signal, AbortSignal.timeout(10000)]), 65536);
  const info = JSON.parse(raw) as { format?: { duration?: string }; streams?: { codec_type?: string; codec_name?: string; height?: number }[] };
  const duration = Number(info.format?.duration);
  if (!Number.isFinite(duration) || duration <= 0) throw new Error('DURATION_UNKNOWN');
  const video = info.streams?.find(stream => stream.codec_type === 'video');
  const audio = info.streams?.find(stream => stream.codec_type === 'audio');
  return { duration, vcodec: video?.codec_name, acodec: audio?.codec_name, height: video?.height };
}

export async function fillDirectMediaInfo(info: ProbeInfo, binDir: string, directory: string, blockedDomains: readonly string[], signal: AbortSignal) {
  if (typeof info.duration === 'number' && Number.isFinite(info.duration) && info.duration > 0) return;
  info.duration = undefined;
  const format = (info.formats || [info]).find(candidate => !candidate.has_drm &&
    ['http', 'https'].includes(candidate.protocol || '') && CONTAINERS.has(candidate.ext || '') && candidate.url);
  if (!format?.url) return;
  const sample = await directSample(format.url, blockedDomains, signal, { ...info.http_headers, ...format.http_headers });
  // MP3/WAV/OGG duration can be estimated from a truncated file. Use them only
  // when the bounded response is complete; MP4/Matroska/FLAC store duration metadata.
  if (!sample.complete && !['mp4', 'mov', 'm4a', 'm4v', '3gp', 'webm', 'mkv', 'flac'].includes(format.ext || '')) return;
  const file = join(directory, `probe-${randomUUID()}.media`);
  try {
    await writeFile(file, sample.body);
    const result = await probeLocalMedia(file, binDir, directory, signal);
    info.duration = result.duration;
    format.vcodec ??= result.vcodec || 'none';
    format.acodec ??= result.acodec || 'none';
    format.height ??= result.height;
    if (sample.complete) format.filesize ??= sample.body.length;
  } finally { await rm(file, { force: true }); }
}
