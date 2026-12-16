import { createHash, randomUUID } from 'node:crypto';
import { Config } from './config';
import { fail } from './errors';
import { ACTIVE, Analysis, Format, Job, User } from './types';

export interface Reservation { status: string; job?: Job }

// Every API, worker and cleanup invocation uses one queue backend. Shared
// ownership, timeout and idempotency rules apply to every implementation.
export abstract class Store {
  constructor(protected readonly config: Config) {}
  abstract get<T>(key: string): Promise<T | null>;
  abstract set(key: string, data: unknown, seconds: number): Promise<void>;
  abstract update(id: string, delta: Partial<Job>): Promise<Job | null>;
  abstract list(user: string, offset: number): Promise<Job[]>;
  abstract rate(identity: string, action: string, limit: number, period?: number): Promise<void>;
  abstract forget(job: Job): Promise<void>;
  abstract claim(key: string, seconds: number): Promise<boolean>;
  abstract check(): Promise<void>;
  protected abstract reserveJob(job: Job, key: string, fingerprint: string): Promise<Reservation>;
  async sweep() { /* Redis expires keys directly. Local jobs end with the process. */ }

  analysisKey(user: string, id: string) { return `nest:analysis:${user}:${id}`; }
  async analysis(user: string, id: string) {
    const value = await this.get<Analysis>(this.analysisKey(user, id));
    if (!value || value.user_id !== user) fail(404, 'ANALYSIS_EXPIRED', 'Please analyze the URL again.');
    if (value.status === 'queued' && Date.now() - Date.parse(value.created_at) > 240000) {
      value.status = 'failed'; value.error_code = 'PROCESSING_TIMEOUT'; value.error_stage = 'analysis';
      await this.set(this.analysisKey(user, id), value, this.config.analysisTtl);
    }
    return value;
  }
  async job(id: string, user?: string) {
    return this.currentJob(await this.get<Job>(`nest:job:${id}`), user);
  }
  protected async currentJob(job: Job | null, user?: string): Promise<Job> {
    if (!job || (user && job.user_id !== user)) fail(404, 'NOT_FOUND', 'Download not found.');
    if (ACTIVE.includes(job.status) && Date.now() - Date.parse(job.created_at) > (this.config.jobTimeout + 240) * 1000) {
      job = await this.update(job.id, { status: 'failed', error_code: 'PROCESSING_TIMEOUT', error_stage: 'download' }) || job;
    }
    if (job.status === 'completed' && job.expires_at && Date.parse(job.expires_at) <= Date.now()) {
      job = await this.update(job.id, { status: 'expired' }) || job;
    }
    return job;
  }
  async reserve(user: User, source: { url: string; title: string; platform: string }, spec: Format, key: string) {
    const id = randomUUID(), now = Date.now(), iso = new Date(now).toISOString();
    const job: Job = { id, user_id: user.id, source_url: source.url, title: source.title, platform: source.platform,
      format_spec: spec, selected_format: spec.label, status: 'queued', progress: null, guest: !!user.is_anonymous,
      created_at: iso, updated_at: iso };
    const fingerprint = createHash('sha256').update(JSON.stringify({ source, spec })).digest('hex');
    const { status, job: saved } = await this.reserveJob(job, key, fingerprint);
    if (status === 'quota') fail(429, 'QUOTA_LIMIT', 'Your active download or daily download limit has been reached.');
    if (status === 'conflict') fail(409, 'IDEMPOTENCY_CONFLICT', 'Use a new request key for a different download.');
    if (status === 'expired') fail(409, 'REQUEST_EXPIRED', 'Please start a new download.');
    if (!saved || saved.user_id !== user.id || !['existing', 'created'].includes(status))
      fail(503, 'QUEUE_UNAVAILABLE', 'The download could not be queued. Please try again shortly.');
    return { job: saved, created: status === 'created' };
  }
}
