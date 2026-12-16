import { Injectable } from '@nestjs/common';
import { access, mkdtemp, readdir, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Config } from './config';
import { Store } from './store.service';
import { SupabaseService } from './supabase.service';
import { guardedProxy } from './egress';
import { mediaUrl } from './security';
import { normalize, mediaError, guardedSelector } from './formats';
import { runMedia } from './process';
import { Task } from './types';
import { blockedSourceDomains, requireEnabledSource } from './source-policy';
import { fillDirectMediaInfo, ProbeInfo, probeLocalMedia } from './direct-probe';

@Injectable()
export class Media {
  constructor(private readonly config: Config, private readonly store: Store, private readonly supabase: SupabaseService) {}
  binaries() {
    const suffix = process.platform === 'win32' ? '.exe' : '';
    return { ytdlp: join(this.config.binDir, 'yt-dlp' + suffix), ffmpeg: join(this.config.binDir, 'ffmpeg' + suffix), ffprobe: join(this.config.binDir, 'ffprobe' + suffix) };
  }
  async available() {
    try { const paths = this.binaries(); await Promise.all([access(paths.ytdlp), access(paths.ffmpeg), access(paths.ffprobe)]); return true; } catch { return false; }
  }
  async execute(task: Task) {
    // Duplicate background delivery must never create two subprocesses for one task.
    const lock = `nest:task:${task.kind}:${task.id}`;
    if (!await this.store.claim(lock, 900)) return;
    try {
      if (!await this.available()) throw new Error('MEDIA_NOT_INSTALLED');
      if (task.kind === 'analyze') await this.analyze(task);
      else await this.download(task);
    } catch (error) {
      const code = mediaError(error);
      if (task.kind === 'analyze') {
        const key = this.store.analysisKey(task.user_id, task.id);
        const data = await this.store.get<import('./types').Analysis>(key);
        if (data) {
          await this.store.set(key, { ...data, status: 'failed', error_code: code, error_stage: 'analysis' }, this.config.analysisTtl);
          if (data.provider_id) await this.supabase.saveProvider({ support_status: code === 'UNSUPPORTED_URL' ? 'unsupported' : 'temporarily_unavailable', last_checked_at: new Date().toISOString() }, data.provider_id);
        }
      } else await this.store.update(task.id, { status: 'failed', error_code: code, error_stage: 'download' });
    }
    // Keep the claim until expiry: completed or failed deliveries are idempotent.
  }
  private baseArgs(proxy: string) {
    // Use an explicitly provided CA bundle in either development mode. TLS
    // verification remains enabled, including for cloud-backed local workers.
    const trust = process.env.SSL_CERT_FILE ? ['--compat-options', 'no-certifi'] : [];
    return ['--ignore-config', '--no-plugin-dirs', '--no-cache-dir', '--no-playlist', '--no-warnings', '--no-progress', ...trust,
      '--proxy', proxy, '--socket-timeout', '15', '--retries', '2', '--fragment-retries', '2', '--extractor-retries', '1',
      '--concurrent-fragments', '2', '--ffmpeg-location', this.config.binDir, '--no-check-formats', '--js-runtimes', `node:${process.execPath}`,
      // Native HLS can delegate unsupported manifests to FFmpeg internally. Its
      // downloader arguments are separate from postprocessor arguments; reject
      // every remote FFmpeg input so fallback cannot bypass guarded transport.
      '--downloader-args', 'ffmpeg_i:-protocol_whitelist file,pipe'];
  }
  private async allowSource(url: string, providerId?: string) {
    const parsed = mediaUrl(url), providers = await this.supabase.providers();
    const blockedDomains = blockedSourceDomains(providers, providerId);
    requireEnabledSource(parsed.hostname, blockedDomains);
    return blockedDomains;
  }
  private async analyze(task: Task) {
    const key = this.store.analysisKey(task.user_id, task.id), data = await this.store.analysis(task.user_id, task.id);
    if (data.status !== 'queued') return;
    const blockedDomains = await this.allowSource(data.url, data.provider_id);
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(new Error('PROCESSING_TIMEOUT')), 150000);
    let directory: string | undefined, proxy: Awaited<ReturnType<typeof guardedProxy>> | undefined;
    try {
      directory = await mkdtemp(join(tmpdir(), 'youtubedown-analysis-'));
      proxy = await guardedProxy(blockedDomains);
      const raw = await runMedia(this.binaries().ytdlp, [...this.baseArgs(proxy.url), '--skip-download', '--dump-single-json', '--', data.url], directory, controller.signal);
      const info = JSON.parse(raw) as ProbeInfo;
      await fillDirectMediaInfo(info, this.config.binDir, directory, blockedDomains, controller.signal).catch(error => {
        if (controller.signal.aborted || error?.message === 'SOURCE_DISABLED' || error?.getStatus?.() === 400) throw error;
        // An unavailable/incomplete bounded probe is an unknown duration, never
        // permission to run an unbounded preparation job.
      });
      const result = normalize(info);
      if (!result.duration) throw new Error('DURATION_UNKNOWN');
      if (result.duration > this.config.maxDuration) throw new Error('DURATION_LIMIT');
      await this.store.set(key, { ...data, ...result, _thumbnail: info.thumbnail, status: 'completed' }, this.config.analysisTtl);
      if (data.provider_id) await this.supabase.saveProvider({ support_status: 'available', last_checked_at: new Date().toISOString() }, data.provider_id);
    } finally { clearTimeout(timeout); await cleanupWorkspace(directory, proxy); }
  }
  private async download(task: Task) {
    const job = await this.store.job(task.id, task.user_id);
    if (job.status !== 'queued') return;
    const blockedDomains = await this.allowSource(job.source_url);
    if (!await this.store.update(job.id, { status: 'downloading' })) return;
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(new Error('PROCESSING_TIMEOUT')), this.config.jobTimeout * 1000);
    let directory: string | undefined, proxy: Awaited<ReturnType<typeof guardedProxy>> | undefined;
    let poll: ReturnType<typeof setInterval> | undefined;
    let polling = false, path: string | undefined;
    try {
      directory = await mkdtemp(join(tmpdir(), 'youtubedown-job-'));
      proxy = await guardedProxy(blockedDomains);
      const workingDirectory = directory;
      poll = setInterval(() => {
        if (polling) return;
        polling = true;
        Promise.all([this.store.get<import('./types').Job>(`nest:job:${job.id}`), directorySize(workingDirectory)])
          .then(([current, size]) => {
            if (!current || current.status === 'cancelled') controller.abort(new Error('DOWNLOAD_CANCELLED'));
            if (size > this.config.maxBytes * 3 + 128 * 1024 ** 2) controller.abort(new Error('FILE_TOO_LARGE'));
          }).catch(() => controller.abort(new Error('SERVICE_UNAVAILABLE'))).finally(() => { polling = false; });
      }, 1500);
      const spec = job.format_spec;
      const args = [...this.baseArgs(proxy.url), '--downloader', 'm3u8:native', '--downloader', 'dash:native',
        '--max-filesize', String(this.config.maxBytes), '--match-filters', `duration <=? ${this.config.maxDuration} & !is_live`,
        '--format', guardedSelector(spec._selector), '--output', join(directory, 'media.%(ext)s'), '--print', 'after_move:filepath',
        '--postprocessor-args', 'ffmpeg_i:-protocol_whitelist file,pipe',
        '--postprocessor-args', 'ffmpeg_o:-threads 1'];
      if (spec.kind === 'audio') args.push('--extract-audio', '--audio-format', spec._audio || spec.ext, '--audio-quality', '192K');
      else if (spec.merging) args.push('--merge-output-format', spec.ext);
      const raw = await runMedia(this.binaries().ytdlp, [...args, '--', job.source_url], directory, controller.signal, 65536);
      controller.signal.throwIfAborted();
      const file = raw.trim().split(/\r?\n/).at(-1) || '';
      const files = await readdir(directory);
      const expected = `media.${spec.ext}`;
      if (file !== join(directory, expected) || !files.includes(expected)) throw new Error('NO_FORMATS');
      const size = (await stat(file)).size;
      if (!size || size > this.config.maxBytes) throw new Error('FILE_TOO_LARGE');
      const actual = await probeLocalMedia(file, this.config.binDir, directory, controller.signal);
      if (actual.duration > this.config.maxDuration) throw new Error('DURATION_LIMIT');
      if (!await this.store.update(job.id, { status: 'uploading', progress: 95 })) return;
      const now = Math.floor(Date.now() / 1000), expires = now + this.config.retention;
      // Hard expiry includes every possible signed URL and transfer grace. Cleanup
      // can recover these objects even when all queue state disappears.
      const hardExpiry = expires + this.config.signedTtl + this.config.transferGrace + 60;
      path = `ephemeral/${job.user_id}__${job.id}__${hardExpiry}.${spec.ext}`;
      const mime: Record<string, string> = { mp4: 'video/mp4', webm: 'video/webm', mp3: 'audio/mpeg', m4a: 'audio/mp4', opus: 'audio/ogg', ogg: 'audio/ogg' };
      await this.supabase.upload(path, file, size, mime[spec.ext] || 'application/octet-stream', controller.signal);
      controller.signal.throwIfAborted();
      const completed = await this.store.update(job.id, { status: 'completed', progress: 100, storage_path: path,
        file_size: size, expires_at: new Date(expires * 1000).toISOString() });
      if (!completed) await this.supabase.remove([path]);
    } catch (error) {
      if (path) await this.supabase.remove([path]).catch(() => undefined); // Hard-expiry sweep retries if removal fails.
      throw error;
    } finally {
      clearTimeout(timeout);
      if (poll !== undefined) clearInterval(poll);
      await cleanupWorkspace(directory, proxy);
    }
  }
}
async function cleanupWorkspace(directory?: string, proxy?: Awaited<ReturnType<typeof guardedProxy>>) {
  // Each resource is independent. A failed proxy close must not skip temporary
  // directory removal, and cleanup errors must not replace the processing error.
  const cleanups: Promise<unknown>[] = [];
  if (proxy) cleanups.push(Promise.resolve().then(() => proxy.close()));
  if (directory) cleanups.push(Promise.resolve().then(() => rm(directory, { recursive: true, force: true })));
  const results = await Promise.allSettled(cleanups);
  if (results.some(result => result.status === 'rejected')) console.warn('Media workspace cleanup failed.');
}
async function directorySize(path: string): Promise<number> {
  const entries = await readdir(path, { withFileTypes: true });
  const sizes = await Promise.all(entries.map(async entry => {
    const item = join(path, entry.name);
    try { return entry.isDirectory() ? await directorySize(item) : (await stat(item)).size; } catch { return 0; }
  }));
  return sizes.reduce((total, size) => total + size, 0);
}
