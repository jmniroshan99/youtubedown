import { Injectable } from '@nestjs/common';
import { Config } from './config';
import { Store } from './store.service';
import { SupabaseService } from './supabase.service';
import { objectExpiry } from './security';

@Injectable()
export class Cleanup {
  constructor(private readonly config: Config, private readonly store: Store, private readonly supabase: SupabaseService) {}
  async run() {
    if (this.config.localDevelopment) return this.supabase.localStorage.sweep();
    // One bounded page per invocation, independent of job JSON. Offsets wrap so
    // malformed/nonexpired objects cannot permanently hide expired objects.
    const offset = Number(await this.store.get<number>('nest:cleanup-offset').catch(() => null) || 0);
    const { data, error } = await this.supabase.client.storage.from(this.config.bucket).list('ephemeral', {
      limit: 100, offset, sortBy: { column: 'created_at', order: 'asc' },
    });
    if (error) throw error;
    const paths = data.map(item => 'ephemeral/' + item.name).filter(path => {
      const expiry = objectExpiry(path);
      return expiry !== null && expiry <= Math.floor(Date.now() / 1000);
    });
    await this.supabase.remove(paths);
    await Promise.all([
      this.store.set('nest:cleanup-offset', data.length === 100 ? offset + 100 : 0, 86400),
      this.store.sweep(),
    ]);
    return { removed: paths.length };
  }
}
