import { Config } from './config';
import { DatabaseService } from './database.service';
import { fail } from './errors';
import { Reservation, Store } from './store.service';
import { Job } from './types';

// The transaction for each write lives in Postgres. A worker can run on a
// different Netlify instance from the API that accepted the request.
export class PostgresStore extends Store {
  constructor(config: Config, private readonly database: DatabaseService) { super(config); }

  private unavailable(): never {
    fail(503, 'QUEUE_UNAVAILABLE', 'The download queue is temporarily offline.');
  }

  async check() {
    if (await this.database.queue<boolean>('ping') !== true) this.unavailable();
  }

  get<T>(key: string) {
    return this.database.queue<T>('get', { key });
  }

  async set(key: string, value: unknown, ttl: number) {
    if (await this.database.queue<boolean>('set', { key, value, ttl }) !== true) this.unavailable();
  }

  async claim(key: string, ttl: number) {
    const acquired = await this.database.queue<boolean>('claim', { key, ttl });
    return typeof acquired === 'boolean' ? acquired : this.unavailable();
  }

  async rate(identity: string, action: string, limit: number, period = 60) {
    const allowed = await this.database.queue<boolean>('rate', { identity, action, period, limit });
    if (allowed === false) fail(429, 'RATE_LIMIT', 'Too many requests. Please wait before trying again.');
    if (allowed !== true) this.unavailable();
  }

  protected async reserveJob(job: Job, key: string, fingerprint: string) {
    return await this.database.queue<Reservation>('reserve', {
      job, key, fingerprint, ttl: this.config.jobTtl, active_seconds: this.config.jobTimeout + 240,
    }) ?? this.unavailable();
  }

  update(id: string, delta: Partial<Job>) {
    return this.database.queue<Job>('update', { id, delta });
  }

  async list(user: string, offset: number) {
    const rows = await this.database.queue<Job[]>('list', { user, offset });
    if (!Array.isArray(rows)) this.unavailable();
    return Promise.all(rows.map(job => this.currentJob(job, user)));
  }

  async forget(job: Job) {
    if (await this.database.queue<boolean>('forget', { user: job.user_id, id: job.id }) !== true) this.unavailable();
  }

  override async sweep() {
    await this.database.queue<number>('sweep');
  }
}
