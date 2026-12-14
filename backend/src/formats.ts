import { Format } from './types';

export interface MediaFormat {
  format_id?: string; ext?: string; protocol?: string; has_drm?: boolean;
  vcodec?: string; acodec?: string; height?: number; filesize?: number; filesize_approx?: number;
}
export interface MediaInfo extends MediaFormat {
  _type?: string; entries?: unknown; is_live?: boolean; live_status?: string;
  title?: string; duration?: number; extractor_key?: string; formats?: MediaFormat[]; thumbnail?: string;
}

// The source is extracted again when a job runs. An earlier format ID does not
// guarantee that its new URL still uses a transport protected by our proxy.
// Apply these filters to every individual stream before yt-dlp picks a downloader.
export function guardedSelector(selector: string) {
  if (!/^[\w.-]{1,100}(?:\+[\w.-]{1,100})?$/.test(selector)) throw new Error('INVALID_FORMAT');
  const filter = "[protocol~='^(https?|m3u8(_native)?|http_dash_segments|dash)$'][has_drm<=?0]";
  return selector.split('+').map(id => id + filter).join('+');
}

export function normalize(info: MediaInfo) {
  if (info.entries || ['playlist', 'multi_video'].includes(info._type || '')) throw new Error('PLAYLIST_UNSUPPORTED');
  if (info.is_live || ['is_live', 'is_upcoming'].includes(info.live_status || '')) throw new Error('LIVE_UNSUPPORTED');
  if (info.has_drm) throw new Error('DRM_UNSUPPORTED');
  const usable = (info.formats || [info]).filter(f => !f.has_drm && /^[\w.-]{1,100}$/.test(f.format_id || '') &&
    ['http', 'https', 'm3u8', 'm3u8_native', 'http_dash_segments', 'dash', undefined].includes(f.protocol));
  const formats: Format[] = [], seen = new Set<string>();
  for (const f of [...usable].reverse()) {
    if (f.vcodec === 'none' || !['mp4', 'webm', 'mkv', 'mov', 'flv', 'avi', '3gp', 'm4v', 'ts'].includes(f.ext || '')) continue;
    const hasAudio = !!f.acodec && f.acodec !== 'none';
    const audio = !hasAudio ? [...usable].reverse().find(a => a.vcodec === 'none' && a.acodec && a.acodec !== 'none' &&
      (f.ext === 'mkv' || a.ext === (f.ext === 'mp4' ? 'm4a' : f.ext === 'webm' ? 'webm' : ''))) : undefined;
    const unknown = !f.acodec && !f.vcodec;
    const key = `${f.height}:${f.ext}:${hasAudio || !!audio}:${unknown}`;
    if (seen.has(key)) continue;
    seen.add(key);
    formats.push({ id: `video-${formats.length}`, kind: 'video', ext: f.ext!, height: f.height,
      label: `${f.height ? f.height + 'p' : 'Original'} · ${f.ext!.toUpperCase()}${!unknown && !hasAudio && !audio ? ' · video only' : ''}`,
      size: f.filesize && (!audio || audio.filesize) ? f.filesize + (audio?.filesize || 0) : undefined,
      estimated_size: f.filesize_approx, has_audio: unknown ? null : hasAudio || !!audio,
      merging: !!audio, _selector: audio ? `${f.format_id}+${audio.format_id}` : f.format_id! });
    if (formats.length >= 78) break;
  }
  const withAudio = usable.filter(f => f.acodec && f.acodec !== 'none');
  const audio = [...withAudio].reverse().find(f => f.vcodec === 'none') || withAudio.at(-1);
  if (audio) {
    const codec = audio.acodec!.toLowerCase().split('.')[0];
    const container: Record<string, string> = { aac: 'm4a', mp4a: 'm4a', opus: 'opus', vorbis: 'ogg', mp3: 'mp3', flac: 'flac', alac: 'm4a', pcm_s16le: 'wav' };
    if (container[codec]) formats.push({ id: 'audio-original', label: `Original audio · ${container[codec].toUpperCase()}`,
      kind: 'audio', ext: container[codec], _selector: audio.format_id!, _audio: ['aac', 'mp4a'].includes(codec) ? 'm4a' : codec === 'pcm_s16le' ? 'wav' : codec });
    formats.push({ id: 'audio-mp3', label: 'MP3 · converted', kind: 'audio', ext: 'mp3', _selector: audio.format_id!, _audio: 'mp3' });
  }
  if (!formats.length) throw new Error('NO_FORMATS');
  return { title: String(info.title || 'Untitled video').slice(0, 300), duration: info.duration,
    platform: info.extractor_key || 'Direct media', formats };
}
export function mediaError(error: unknown) {
  const text = error instanceof Error ? error.message : '';
  const known = ['PLAYLIST_UNSUPPORTED', 'LIVE_UNSUPPORTED', 'DRM_UNSUPPORTED', 'NO_FORMATS', 'DURATION_LIMIT', 'DURATION_UNKNOWN',
    'FILE_TOO_LARGE', 'SOURCE_DISABLED', 'PROCESSING_TIMEOUT', 'DOWNLOAD_CANCELLED', 'UPLOAD_FAILED', 'MEDIA_NOT_INSTALLED'];
  if (known.includes(text)) return text;
  if (/unsupported url/i.test(text)) return 'UNSUPPORTED_URL';
  if (/sign in|log in|login|cookies|private video|age.restrict|confirm.you.re.not.a.bot/i.test(text)) return 'SOURCE_AUTH_REQUIRED';
  if (/geo|not available in your country/i.test(text)) return 'REGION_RESTRICTED';
  if (/429|rate.limit|too many requests/i.test(text)) return 'SOURCE_RATE_LIMITED';
  if (/403|forbidden/i.test(text)) return 'SOURCE_ACCESS_DENIED';
  if (/certificate|ssl|tls/i.test(text)) return 'TLS_VERIFICATION_FAILED';
  if (/timed out|timeout/i.test(text)) return 'NETWORK_TIMEOUT';
  return 'EXTRACTION_FAILED';
}
