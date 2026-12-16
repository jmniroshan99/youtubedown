import { Config } from './config';
import { Reservation, Store } from './store.service';
import { fail } from './errors';
import { ACTIVE, Job } from './types';

// Process-local ephemeral state. It is constructed only by the explicitly gated
// local-development provider; hosted API instances share a durable queue.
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
  remove(key: string) { this.values.delete(key); }
}

export class LocalStore extends Store {
  private readonly memory = new LocalCache();
  constructor(config: Config) {
    super(config);
    if (!config.localDevelopment) throw new Error('LocalStore requires local development mode.');
  }
  async check() {}
  async claim(key: string, seconds: number) {
    if (this.memory.read(key) !== null) return false;
    this.memory.write(key, 'running', seconds);
    return true;
  }
  async forget(job: Job) {
    this.memory.remove(`nest:job:${job.id}`);
    this.memory.index(`nest:jobs:${job.user_id}`).delete(job.id);
  }
  override async get<T>(key: string): Promise<T | null> {
    const value = this.memory.read(key);
    return value === null ? null : JSON.parse(value) as T;
  }
  override async set(key: string, value: unknown, seconds: number) { this.memory.write(key, JSON.stringify(value), seconds); }
  protected async reserveJob(job: Job, key: string, fingerprint: string): Promise<Reservation> {
    const { id, user_id: owner, guest } = job, now = Date.now();
    const requestKey = `nest:request:${owner}:${key}`;
    const previous = this.memory.read(requestKey);
    if (previous) {
      const ref = JSON.parse(previous) as { id: string; fingerprint: string };
      if (ref.fingerprint !== fingerprint) return { status: 'conflict' };
      const saved = this.memory.read(`nest:job:${ref.id}`);
      if (!saved) return { status: 'expired' };
      return { job: JSON.parse(saved) as Job, status: 'existing' };
    }
    const active = this.memory.index(`nest:active:${owner}`);
    for (const [id, expiry] of active) if (expiry <= now) active.delete(id);
    const dailyKey = `nest:daily:${owner}:${Math.floor(now / 86400000)}`;
    const daily = Number(this.memory.read(dailyKey) || 0);
    if (active.size >= (guest ? 1 : 2) || daily >= (guest ? 5 : 20)) {
      return { status: 'quota' };
    }
    this.memory.write(`nest:job:${id}`, JSON.stringify(job), this.config.jobTtl);
    this.memory.write(requestKey, JSON.stringify({ id, fingerprint }), this.config.jobTtl);
    this.memory.write(dailyKey, String(daily + 1), 86400);
    active.set(id, now + (this.config.jobTimeout + 240) * 1000);
    this.memory.index(`nest:jobs:${owner}`).set(id, now);
    return { job, status: 'created' };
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
