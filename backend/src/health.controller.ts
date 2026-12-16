import { Controller, Get, Res } from '@nestjs/common';
import { Response } from 'express';
import { access } from 'node:fs/promises';
import { join } from 'node:path';
import { Config } from './config';
import { Store } from './store.service';
import { SupabaseService } from './supabase.service';
import { DatabaseService } from './database.service';

@Controller()
export class HealthController {
  constructor(private readonly config: Config, private readonly store: Store,
    private readonly supabase: SupabaseService, private readonly database: DatabaseService) {}
  @Get('health')
  async health(@Res() response: Response) {
    const send = (status: string) => response.status(status === 'ready' ? 200 : 503).json({ status, guest_access_enabled: this.config.guestEnabled });
    if (!this.config.configured) return send('not_configured');
    const databaseStatus = (error: unknown) => {
      const code = (error as { getResponse?: () => { error?: { code?: string } } })?.getResponse?.()?.error?.code;
      return code === 'DATABASE_SCHEMA_MISSING' ? 'database_schema_missing' : code === 'DATABASE_ACCESS_DENIED' ? 'database_auth_failed' : 'database_unavailable';
    };
    if (this.config.localDevelopment) {
      try { await this.database.check(); } catch (error) { return send(databaseStatus(error)); }
      try { await access(join(this.config.binDir, 'manifest.json')); await this.supabase.localStorage.ready(); }
      catch { return send('media_not_installed'); }
      return response.status(200).json({ status: 'ready', local_development: true, guest_access_enabled: true });
    }
    try { await this.store.redis.ping(); } catch { return send('redis_unavailable'); }
    try { await this.database.check(); } catch (error) { return send(databaseStatus(error)); }
    try { await access(join(this.config.binDir, 'manifest.json')); } catch { return send('media_not_installed'); }
    return send('ready');
  }
}
