import { Redis } from '@upstash/redis';
import { Store, Reservation } from './store.service';
import { fail } from './errors';
import { Job } from './types';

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

export class RedisStore extends Store {
  private instance?: Redis;
  async check() {
    if (await this.redis.ping() !== 'PONG') throw new Error('Redis ping failed');
  }
  async claim(key: string, seconds: number) {
    return !!(await this.redis.set(key, 'running', { nx: true, ex: seconds }));
  }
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
  async update(id: string, delta: Partial<Job>) {
    const raw = await this.redis.eval<[string], string>(UPDATE, [`nest:job:${id}`], [JSON.stringify({ ...delta, updated_at: new Date().toISOString() })]);
    return raw ? JSON.parse(raw) as Job : null;
  }
  protected async reserveJob(job: Job, key: string, fingerprint: string): Promise<Reservation> {
    const { id, user_id: owner, guest } = job, now = Date.now();
    const [status, raw] = await this.redis.eval<(string | number)[], [string, string]>(RESERVE,
      [`nest:job:${id}`, `nest:request:${owner}:${key}`, `nest:active:${owner}`, `nest:daily:${owner}:${Math.floor(now / 86400000)}`, `nest:jobs:${owner}`],
      [now, id, this.config.jobTtl, JSON.stringify(job), fingerprint, guest ? 1 : 2, guest ? 5 : 20, now + (this.config.jobTimeout + 240) * 1000]);
    return { status, job: raw ? JSON.parse(raw) as Job : undefined };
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
