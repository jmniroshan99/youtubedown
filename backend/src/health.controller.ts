import { Controller, Get, Res } from '@nestjs/common';
import { Response } from 'express';
import { access } from 'node:fs/promises';
import { join } from 'node:path';
import { Config } from './config';
import { Store } from './store.service';
import { SupabaseService } from './supabase.service';

@Controller()
export class HealthController {
  constructor(private readonly config: Config, private readonly store: Store, private readonly supabase: SupabaseService) {}
  @Get('health')
  async health(@Res() response: Response) {
    const send = (status: string) => response.status(status === 'ready' ? 200 : 503).json({ status, guest_access_enabled: this.config.guestEnabled });
    if (!this.config.configured) return send('not_configured');
    if (this.config.localDevelopment) {
      try { await access(join(this.config.binDir, 'manifest.json')); await this.supabase.localStorage.ready(); }
      catch { return send('media_not_installed'); }
      return response.status(200).json({ status: 'ready', local_development: true, guest_access_enabled: true });
    }
    try { await this.store.redis.ping(); } catch { return send('redis_unavailable'); }
    try { await this.supabase.providers(); } catch (error) {
      const code = (error as { code?: string }).code;
      return send(['PGRST205', '42P01'].includes(code || '') ? 'database_schema_missing' : code === '42501' ? 'database_auth_failed' : 'database_unavailable');
    }
    try { await access(join(this.config.binDir, 'manifest.json')); } catch { return send('media_not_installed'); }
    return send('ready');
  }
}
