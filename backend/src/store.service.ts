import { Injectable } from '@nestjs/common';
import { Redis } from '@upstash/redis';
import { createHash, randomUUID } from 'node:crypto';
import { Config } from './config';
import { fail } from './errors';
import { ACTIVE, Analysis, Format, Job, User } from './types';

// Atomic reservations make quotas and idempotency work across function instances.
export const RESERVE = `
local previous=redis.call('GET',KEYS[2])
if previous then
 local ref=cjson.decode(previous)
 if ref.fingerprint~=ARGV[5] then return {'conflict',''} end
 local existing=redis.call('GET','nest:job:'..ref.id)
 if existing then return {'existing',existing} end
 return {'expired',''}
end
redis.call('ZREMRANGEBYSCORE',KEYS[3],'-inf',ARGV[1])
if redis.call('ZCARD',KEYS[3])>=tonumber(ARGV[6]) or tonumber(redis.call('GET',KEYS[4]) or '0')>=tonumber(ARGV[7]) then return {'quota',''} end
redis.call('SET',KEYS[1],ARGV[4],'EX',ARGV[3])
redis.call('SET',KEYS[2],cjson.encode({id=ARGV[2],fingerprint=ARGV[5]}),'EX',ARGV[3])
redis.call('ZADD',KEYS[3],ARGV[8],ARGV[2]); redis.call('EXPIRE',KEYS[3],ARGV[3])
local n=redis.call('INCR',KEYS[4]); if n==1 then redis.call('EXPIRE',KEYS[4],86400) end
redis.call('ZADD',KEYS[5],ARGV[1],ARGV[2]); redis.call('EXPIRE',KEYS[5],ARGV[3])
return {'created',ARGV[4]}`;

export const UPDATE = `
local raw=redis.call('GET',KEYS[1]); if not raw then return '' end
local job=cjson.decode(raw); local delta=cjson.decode(ARGV[1])
if job.status=='cancelled' or job.status=='failed' or job.status=='expired' then return '' end
if job.status=='completed' and delta.status~='expired' then return '' end
for k,v in pairs(delta) do job[k]=v end
redis.call('SET',KEYS[1],cjson.encode(job),'KEEPTTL')
if job.status~='queued' and job.status~='downloading' and job.status~='processing' and job.status~='uploading' then redis.call('ZREM','nest:active:'..job.user_id,job.id) end
return cjson.encode(job)`;

@Injectable()
export class Store {
  private instance?: Redis;
  constructor(private readonly config: Config) {}
  get redis() {
    return this.instance ??= new Redis({ url: this.config.redisUrl, token: this.config.redisToken,
      automaticDeserialization: false, retry: { retries: 1, backoff: () => 100 }, signal: () => AbortSignal.timeout(5000) });
  }
  async get<T>(key: string): Promise<T | null> {
    const raw = await this.redis.get<string>(key);
    return raw ? JSON.parse(raw) as T : null;
  }
  async set(key: string, data: unknown, seconds: number) {
    await this.redis.set(key, JSON.stringify(data), { ex: seconds });
  }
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
    let job = await this.get<Job>(`nest:job:${id}`);
    if (!job || (user && job.user_id !== user)) fail(404, 'NOT_FOUND', 'Download not found.');
    if (ACTIVE.includes(job.status) && Date.now() - Date.parse(job.created_at) > (this.config.jobTimeout + 240) * 1000) {
      job = await this.update(id, { status: 'failed', error_code: 'PROCESSING_TIMEOUT', error_stage: 'download' }) || job;
    }
    if (job.status === 'completed' && job.expires_at && Date.parse(job.expires_at) <= Date.now()) {
      job = await this.update(id, { status: 'expired' }) || job;
    }
    return job;
  }
  async update(id: string, delta: Partial<Job>) {
    const raw = await this.redis.eval<[string], string>(UPDATE, [`nest:job:${id}`], [JSON.stringify({ ...delta, updated_at: new Date().toISOString() })]);
    return raw ? JSON.parse(raw) as Job : null;
  }
  async reserve(user: User, source: { url: string; title: string; platform: string }, spec: Format, key: string) {
    const id = randomUUID(), now = Date.now(), iso = new Date(now).toISOString();
    const job: Job = { id, user_id: user.id, source_url: source.url, title: source.title, platform: source.platform,
      format_spec: spec, selected_format: spec.label, status: 'queued', progress: null, guest: !!user.is_anonymous,
      created_at: iso, updated_at: iso };
    const fingerprint = createHash('sha256').update(JSON.stringify({ source, spec })).digest('hex');
    const [status, raw] = await this.redis.eval<(string | number)[], [string, string]>(RESERVE,
      [`nest:job:${id}`, `nest:request:${user.id}:${key}`, `nest:active:${user.id}`, `nest:daily:${user.id}:${Math.floor(now / 86400000)}`, `nest:jobs:${user.id}`],
      [now, id, this.config.jobTtl, JSON.stringify(job), fingerprint, user.is_anonymous ? 1 : 2, user.is_anonymous ? 5 : 20, now + (this.config.jobTimeout + 240) * 1000]);
    if (status === 'quota') fail(429, 'QUOTA_LIMIT', 'Your active download or daily download limit has been reached.');
    if (status === 'conflict') fail(409, 'IDEMPOTENCY_CONFLICT', 'Use a new request key for a different download.');
    if (status === 'expired') fail(409, 'REQUEST_EXPIRED', 'Please start a new download.');
    return { job: JSON.parse(raw) as Job, created: status === 'created' };
  }
  async list(user: string, offset: number) {
    const ids = await this.redis.zrange<string[]>(`nest:jobs:${user}`, offset, offset + 19, { rev: true });
    const jobs = await Promise.all(ids.map(id => this.job(id, user).catch(error => {
      if (error?.getStatus?.() === 404) return null;
      throw error;
    })));
    return jobs.filter((job): job is Job => !!job);
  }
  async rate(identity: string, action: string, limit: number, period = 60) {
    const key = `nest:rate:${action}:${identity}:${Math.floor(Date.now() / (period * 1000))}`;
    const count = await this.redis.eval<number[], number>(`local n=redis.call('INCR',KEYS[1]); if n==1 then redis.call('EXPIRE',KEYS[1],ARGV[1]) end; return n`, [key], [period + 5]);
    if (count > limit) fail(429, 'RATE_LIMIT', 'Too many requests. Please wait before trying again.');
  }
  async forget(job: Job) {
    await this.redis.del(`nest:job:${job.id}`);
    await this.redis.zrem(`nest:jobs:${job.user_id}`, job.id);
  }
}
