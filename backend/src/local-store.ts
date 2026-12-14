import { Redis } from '@upstash/redis';
import { createHash, randomUUID } from 'node:crypto';
import { Config } from './config';
import { Store } from './store.service';
import { fail } from './errors';
import { ACTIVE, Format, Job, User } from './types';

// Process-local ephemeral state. It is constructed only by the explicitly gated
// local-development provider; hosted API instances always use the Redis Store.
class LocalCache {
  private readonly values = new Map<string, { value: string; until: number }>();
  private readonly indexes = new Map<string, Map<string, number>>();
  read(key: string) {
    const entry = this.values.get(key);
    if (!entry) return null;
    if (entry.until <= Date.now()) { this.values.delete(key); this.indexes.delete(key); return null; }
    return entry.value;
  }
  write(key: string, value: string, seconds: number) { this.values.set(key, { value, until: Date.now() + seconds * 1000 }); }
  keep(key: string, value: string) {
    const entry = this.values.get(key);
    if (entry) this.values.set(key, { value, until: entry.until });
  }
  index(key: string) {
    if (!this.indexes.has(key)) this.indexes.set(key, new Map());
    return this.indexes.get(key)!;
  }
  async get(key: string) { return this.read(key); }
  async set(key: string, value: string | number, options: { ex?: number; nx?: boolean } = {}) {
    if (options.nx && this.read(key) !== null) return null;
    this.write(key, String(value), options.ex || 86400);
    return 'OK';
  }
  async del(key: string) { return Number(this.values.delete(key)); }
  async zrem(key: string, id: string) { return Number(this.index(key).delete(id)); }
  async ping() { return 'PONG'; }
}

export class LocalStore extends Store {
  private readonly memory = new LocalCache();
  constructor(private readonly localConfig: Config) {
    super(localConfig);
    if (!localConfig.localDevelopment) throw new Error('LocalStore requires local development mode.');
  }
  // Only get/set/del/zrem/ping are used through this shared cache interface in
  // local mode. Lua-backed operations below are implemented as synchronous
  // transactions, so no event-loop yield can split a reservation or transition.
  override get redis(): Redis { return this.memory as unknown as Redis; }
  override async get<T>(key: string): Promise<T | null> {
    const value = this.memory.read(key);
    return value === null ? null : JSON.parse(value) as T;
  }
  override async set(key: string, value: unknown, seconds: number) { this.memory.write(key, JSON.stringify(value), seconds); }
  override async reserve(user: User, source: { url: string; title: string; platform: string }, spec: Format, key: string) {
    const now = Date.now();
    const fingerprint = createHash('sha256').update(JSON.stringify({ source, spec })).digest('hex');
    const requestKey = `nest:request:${user.id}:${key}`;
    const previous = this.memory.read(requestKey);
    if (previous) {
      const ref = JSON.parse(previous) as { id: string; fingerprint: string };
      if (ref.fingerprint !== fingerprint) fail(409, 'IDEMPOTENCY_CONFLICT', 'Use a new request key for a different download.');
      const saved = this.memory.read(`nest:job:${ref.id}`);
      if (!saved) fail(409, 'REQUEST_EXPIRED', 'Please start a new download.');
      return { job: JSON.parse(saved) as Job, created: false };
    }
    const active = this.memory.index(`nest:active:${user.id}`);
    for (const [id, expiry] of active) if (expiry <= now) active.delete(id);
    const dailyKey = `nest:daily:${user.id}:${Math.floor(now / 86400000)}`;
    const daily = Number(this.memory.read(dailyKey) || 0);
    if (active.size >= (user.is_anonymous ? 1 : 2) || daily >= (user.is_anonymous ? 5 : 20)) {
      fail(429, 'QUOTA_LIMIT', 'Your active download or daily download limit has been reached.');
    }
    const id = randomUUID(), iso = new Date(now).toISOString();
    const job: Job = { id, user_id: user.id, source_url: source.url, title: source.title, platform: source.platform,
      format_spec: spec, selected_format: spec.label, status: 'queued', progress: null, guest: !!user.is_anonymous,
      created_at: iso, updated_at: iso };
    this.memory.write(`nest:job:${id}`, JSON.stringify(job), this.localConfig.jobTtl);
    this.memory.write(requestKey, JSON.stringify({ id, fingerprint }), this.localConfig.jobTtl);
    this.memory.write(dailyKey, String(daily + 1), 86400);
    active.set(id, now + (this.localConfig.jobTimeout + 240) * 1000);
    this.memory.index(`nest:jobs:${user.id}`).set(id, now);
    return { job, created: true };
  }
  override async update(id: string, delta: Partial<Job>) {
    const key = `nest:job:${id}`, raw = this.memory.read(key);
    if (!raw) return null;
    const job = JSON.parse(raw) as Job;
    if (['cancelled', 'failed', 'expired'].includes(job.status) || (job.status === 'completed' && delta.status !== 'expired')) return null;
    if (['id', 'user_id', 'created_at'].some(field => field in delta)) throw new Error('Invalid local job mutation.');
    const updated = { ...job, ...delta, updated_at: new Date().toISOString() };
    this.memory.keep(key, JSON.stringify(updated));
    if (!ACTIVE.includes(updated.status)) this.memory.index(`nest:active:${job.user_id}`).delete(id);
    return updated;
  }
  override async list(user: string, offset: number) {
    const ids = [...this.memory.index(`nest:jobs:${user}`).entries()].sort((a, b) => b[1] - a[1]);
    const rows: Job[] = [];
    for (const [id] of ids.slice(offset, offset + 20)) {
      if (!this.memory.read(`nest:job:${id}`)) { this.memory.index(`nest:jobs:${user}`).delete(id); continue; }
      rows.push(await this.job(id, user));
    }
    return rows;
  }
  override async rate(identity: string, action: string, limit: number, period = 60) {
    const key = `nest:rate:${action}:${identity}:${Math.floor(Date.now() / (period * 1000))}`;
    const count = Number(this.memory.read(key) || 0) + 1;
    this.memory.write(key, String(count), period + 5);
    if (count > limit) fail(429, 'RATE_LIMIT', 'Too many requests. Please wait before trying again.');
  }
}
