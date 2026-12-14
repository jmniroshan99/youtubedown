export interface User { id: string; is_anonymous?: boolean; app_metadata?: { role?: string } }
export interface Format {
  id: string; label: string; kind: 'video' | 'audio'; ext: string; height?: number;
  size?: number; estimated_size?: number; has_audio?: boolean | null; merging?: boolean;
  _selector: string; _audio?: string;
}
export interface Analysis {
  analysis_id: string; user_id: string; url: string; status: string; created_at: string;
  title?: string; duration?: number; platform?: string; formats?: Format[];
  error_code?: string; error_stage?: string; provider_id?: string; guest: boolean; _thumbnail?: string;
}
export interface Job {
  id: string; user_id: string; source_url: string; title: string; platform: string;
  format_spec: Format; selected_format: string; status: string; progress: number | null;
  created_at: string; updated_at: string; storage_path?: string; expires_at?: string;
  file_size?: number; error_code?: string; error_stage?: string; guest: boolean;
}
export interface Provider {
  id: string; name: string; domains: string[]; enabled: boolean; adapter_key: string;
  support_status: string; last_checked_at: string | null;
}
export type Task = { kind: 'analyze' | 'download'; id: string; user_id: string };
export const ACTIVE = ['queued', 'downloading', 'processing', 'uploading'];
export function publicJob(job: Job) {
  const { format_spec: _spec, storage_path: _path, guest: _guest, ...result } = job;
  return result;
}
export function publicAnalysis(analysis: Analysis, maxBytes: number, maxDuration: number) {
  const { user_id: _user, url: _url, guest: _guest, _thumbnail, ...result } = analysis;
  return { ...result, formats: result.formats?.map(({ _selector, _audio, ...format }) => format),
    download_limits: { max_bytes: maxBytes, max_duration: maxDuration } };
}
