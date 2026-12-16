import { HttpException, Injectable, OnModuleDestroy } from '@nestjs/common';
import { createClient, SupabaseClient } from '@supabase/supabase-js';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { Config } from './config';
import { fail } from './errors';
import { Provider } from './types';

export interface Profile { id: string; display_name: string }
export interface Preferences { user_id: string; theme: 'dark' | 'light'; language: 'en' | 'si' }
export type PreferencesPatch = Partial<Pick<Preferences, 'theme' | 'language'>>;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PROVIDERS: [string, string[]][] = [
  ['YouTube', ['youtube.com', 'youtu.be']], ['Vimeo', ['vimeo.com']],
  ['TikTok', ['tiktok.com']], ['Instagram', ['instagram.com']],
  ['Facebook', ['facebook.com', 'fb.watch']], ['X', ['x.com', 'twitter.com']],
  ['Dailymotion', ['dailymotion.com', 'dai.ly']], ['Reddit', ['reddit.com', 'redd.it']],
];
const PROVIDER_FIELDS = new Set(['name', 'domains', 'adapter_key', 'enabled', 'support_status', 'last_checked_at', 'updated_at']);

// Table access is confined to this server-side service. Auth identities are
// verified before callers supply the owner ID; database credentials stay here.
@Injectable()
export class DatabaseService implements OnModuleDestroy {
  private instance?: SupabaseClient;
  private localInstance?: DatabaseSync;
  constructor(private readonly config: Config) {}

  private get client() {
    if (!this.config.supabaseUrl || !this.config.supabaseKey)
      fail(503, 'DATABASE_NOT_CONFIGURED', 'The server database has not been configured.');
    return this.instance ??= createClient(this.config.supabaseUrl, this.config.supabaseKey, {
      auth: { persistSession: false, autoRefreshToken: false },
      global: { fetch: (input, init) => fetch(input, { ...init, signal: init?.signal ?? AbortSignal.timeout(8000) }) },
    });
  }

  private identity(id: string) {
    if (typeof id !== 'string' || !UUID.test(id)) fail(401, 'INVALID_IDENTITY', 'Your session identity could not be verified.');
    return id.toLowerCase();
  }

  private databaseError(error: unknown, httpStatus?: number): never {
    if (error instanceof HttpException) throw error;
    const value = error as { code?: string; status?: number; message?: string } | null;
    if (value?.code === 'PGRST202' || value?.code === '42883')
      fail(503, 'QUEUE_SCHEMA_MISSING', 'The download queue is not installed yet.');
    if (['PGRST205', 'PGRST204', '42P01', '42703'].includes(value?.code || '') ||
      (value?.code === 'ERR_SQLITE_ERROR' && /no such (?:table|column)/i.test(value.message || '')))
      fail(503, 'DATABASE_SCHEMA_MISSING', 'The database schema is incomplete. Apply the application migrations.');
    if (['42501', 'PGRST301', 'PGRST302', 'PGRST303', '28000', '28P01'].includes(value?.code || '') || [401, 403].includes(httpStatus ?? value?.status ?? 0))
      fail(503, 'DATABASE_ACCESS_DENIED', 'The server could not access its database. Check its database credentials.');
    if (value?.code === '23505') fail(409, 'DATABASE_CONFLICT', 'A record with these values already exists.');
    if (['23514', '23502', '22P02'].includes(value?.code || '')) fail(400, 'INVALID_RECORD', 'The supplied database values are invalid.');
    fail(503, 'DATABASE_UNAVAILABLE', 'The database is temporarily unavailable. Please try again shortly.');
  }

  private async query<T>(operation: () => PromiseLike<{ data: T | null; error: unknown; status?: number }>): Promise<T | null> {
    try {
      const { data, error, status } = await operation();
      if (error) this.databaseError(error, status);
      return data;
    } catch (error) { this.databaseError(error); }
  }

  private local() {
    if (!this.config.localDevelopment) throw new Error('Local database is unavailable.');
    if (this.localInstance) return this.localInstance;
    // The native built-in is loaded only for the explicit PC development mode.
    // Netlify uses the remote PostgreSQL adapter and never opens a SQLite file.
    const { DatabaseSync: SQLite } = require('node:sqlite') as typeof import('node:sqlite');
    mkdirSync(this.config.localDataDir, { recursive: true, mode: 0o700 });
    const db = new SQLite(join(this.config.localDataDir, 'database.sqlite'));
    try {
      db.exec(`PRAGMA foreign_keys=ON; PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000;
        BEGIN IMMEDIATE;
        CREATE TABLE IF NOT EXISTS schema_migrations(version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS profiles(
          id TEXT PRIMARY KEY, display_name TEXT NOT NULL DEFAULT '' CHECK(length(display_name)<=100),
          created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS user_settings(
          user_id TEXT PRIMARY KEY, theme TEXT NOT NULL DEFAULT 'dark' CHECK(theme IN ('dark','light')),
          language TEXT NOT NULL DEFAULT 'en' CHECK(language IN ('en','si')), updated_at TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS video_providers(
          id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE, domains TEXT NOT NULL,
          adapter_key TEXT NOT NULL DEFAULT 'yt_dlp', enabled INTEGER NOT NULL DEFAULT 1 CHECK(enabled IN (0,1)),
          support_status TEXT NOT NULL DEFAULT 'untested', last_checked_at TEXT,
          created_at TEXT NOT NULL, updated_at TEXT NOT NULL);`);
      const insert = db.prepare(`INSERT OR IGNORE INTO video_providers
        (id,name,domains,adapter_key,enabled,support_status,last_checked_at,created_at,updated_at)
        VALUES(?,?,?,'yt_dlp',1,'untested',NULL,?,?)`);
      const now = new Date().toISOString();
      PROVIDERS.forEach(([name, domains], index) => insert.run(`00000000-0000-4000-8000-${String(index + 1).padStart(12, '0')}`, name, JSON.stringify(domains), now, now));
      db.prepare('INSERT OR IGNORE INTO schema_migrations(version,applied_at) VALUES(1,?)').run(now);
      db.exec('COMMIT');
      this.localInstance = db;
      return db;
    } catch (error) {
      try { db.exec('ROLLBACK'); } catch { /* No transaction may have started. */ }
      db.close();
      throw error;
    }
  }

  private localQuery<T>(operation: (database: DatabaseSync) => T): T {
    try { return operation(this.local()); } catch (error) { this.databaseError(error); }
  }

  async profile(userId: string): Promise<Profile> {
    const id = this.identity(userId);
    if (this.config.localDevelopment) return this.localQuery(db => {
      const row = db.prepare('SELECT display_name FROM profiles WHERE id=?').get(id);
      return { id, display_name: row ? String(row.display_name) : '' };
    });
    const row = await this.query<Profile>(() => this.client.from('profiles').select('id,display_name').eq('id', id).maybeSingle());
    return { id, display_name: row?.display_name ?? '' };
  }

  async updateProfile(userId: string, displayName: string): Promise<Profile> {
    const id = this.identity(userId);
    if (typeof displayName !== 'string' || [...displayName].length > 100)
      fail(400, 'INVALID_PROFILE', 'Use a display name with at most 100 characters.');
    const name = displayName.trim(), now = new Date().toISOString();
    if (this.config.localDevelopment) return this.localQuery(db => {
      db.prepare(`INSERT INTO profiles(id,display_name,created_at,updated_at) VALUES(?,?,?,?)
        ON CONFLICT(id) DO UPDATE SET display_name=excluded.display_name,updated_at=excluded.updated_at`).run(id, name, now, now);
      return { id, display_name: name };
    });
    const row = await this.query<Profile>(() => this.client.from('profiles')
      .upsert({ id, display_name: name, updated_at: now }, { onConflict: 'id', defaultToNull: false })
      .select('id,display_name').single());
    if (!row) fail(503, 'DATABASE_UNAVAILABLE', 'The profile could not be saved.');
    return { id, display_name: row.display_name };
  }

  async settings(userId: string): Promise<Preferences> {
    const id = this.identity(userId);
    if (this.config.localDevelopment) return this.localQuery(db => {
      const row = db.prepare('SELECT theme,language FROM user_settings WHERE user_id=?').get(id);
      return { user_id: id, theme: row ? row.theme as Preferences['theme'] : 'dark', language: row ? row.language as Preferences['language'] : 'en' };
    });
    const row = await this.query<Preferences>(() => this.client.from('user_settings').select('user_id,theme,language').eq('user_id', id).maybeSingle());
    return { user_id: id, theme: row?.theme ?? 'dark', language: row?.language ?? 'en' };
  }

  async updateSettings(userId: string, patch: PreferencesPatch): Promise<Preferences> {
    const id = this.identity(userId);
    if (!patch || typeof patch !== 'object' || Array.isArray(patch) || Object.keys(patch).some(key => !['theme', 'language'].includes(key)) ||
      (patch.theme !== undefined && !['dark', 'light'].includes(patch.theme)) ||
      (patch.language !== undefined && !['en', 'si'].includes(patch.language)))
      fail(400, 'INVALID_SETTINGS', 'Choose a supported theme and language.');
    const fields = Object.fromEntries(Object.entries(patch).filter(([, value]) => value !== undefined)) as PreferencesPatch;
    if (!Object.keys(fields).length) return this.settings(id);
    const now = new Date().toISOString();
    if (this.config.localDevelopment) return this.localQuery(db => {
      const assignments = Object.keys(fields).map(key => `${key}=excluded.${key}`).join(',');
      const keys = ['user_id', ...Object.keys(fields), 'updated_at'];
      db.prepare(`INSERT INTO user_settings(${keys.join(',')}) VALUES(${keys.map(() => '?').join(',')})
        ON CONFLICT(user_id) DO UPDATE SET ${assignments},updated_at=excluded.updated_at`).run(id, ...Object.values(fields), now);
      const row = db.prepare('SELECT theme,language FROM user_settings WHERE user_id=?').get(id)!;
      return { user_id: id, theme: row.theme as Preferences['theme'], language: row.language as Preferences['language'] };
    });
    // Only supplied columns participate in ON CONFLICT updates. Missing fields
    // use table defaults on insert and retain their saved values on update.
    const row = await this.query<Preferences>(() => this.client.from('user_settings')
      .upsert({ user_id: id, ...fields, updated_at: now }, { onConflict: 'user_id', defaultToNull: false })
      .select('user_id,theme,language').single());
    if (!row) fail(503, 'DATABASE_UNAVAILABLE', 'The preferences could not be saved.');
    return { user_id: id, theme: row.theme, language: row.language };
  }

  async providers(): Promise<Provider[]> {
    if (this.config.localDevelopment) return this.localQuery(db => db.prepare(`SELECT id,name,domains,adapter_key,enabled,support_status,last_checked_at
      FROM video_providers ORDER BY name`).all().map(row => ({ id: String(row.id), name: String(row.name), domains: JSON.parse(String(row.domains)) as string[],
        adapter_key: String(row.adapter_key), enabled: row.enabled === 1, support_status: String(row.support_status), last_checked_at: row.last_checked_at as string | null })));
    return await this.query<Provider[]>(() => this.client.from('video_providers').select('*').order('name')) || [];
  }

  async saveProvider(body: object, providerId?: string): Promise<Provider> {
    if (this.config.localDevelopment) fail(403, 'LOCAL_GUEST_ONLY', 'Provider settings cannot be changed in the local guest workspace.');
    if (providerId !== undefined && (typeof providerId !== 'string' || !UUID.test(providerId)))
      fail(400, 'INVALID_PROVIDER', 'The provider identity is invalid.');
    const id = providerId?.toLowerCase();
    if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).some(key => !PROVIDER_FIELDS.has(key)))
      fail(400, 'INVALID_PROVIDER', 'The provider fields are invalid.');
    const row = await this.query<Provider>(() => {
      const query = id ? this.client.from('video_providers').update(body).eq('id', id) : this.client.from('video_providers').insert(body);
      return query.select().maybeSingle();
    });
    if (!row) fail(404, 'NOT_FOUND', 'Provider not found.');
    return row;
  }

  async queue<T>(action: 'ping' | 'get' | 'set' | 'claim' | 'reserve' | 'update' | 'list' | 'rate' | 'forget' | 'sweep', args: object = {}) {
    return this.query<T>(() => this.client.rpc('nest_queue', { p_action: action, p_args: args }));
  }

  async check(): Promise<void> {
    if (this.config.localDevelopment) {
      this.localQuery(db => {
        db.prepare('SELECT id,display_name FROM profiles LIMIT 1').get();
        db.prepare('SELECT user_id,theme,language FROM user_settings LIMIT 1').get();
        db.prepare('SELECT id,domains,support_status FROM video_providers LIMIT 1').get();
      });
      return;
    }
    await Promise.all([
      this.query(() => this.client.from('profiles').select('id,display_name').limit(1)),
      this.query(() => this.client.from('user_settings').select('user_id,theme,language').limit(1)),
      this.query(() => this.client.from('video_providers').select('id,domains,support_status').limit(1)),
    ]);
  }

  onModuleDestroy() {
    this.localInstance?.close();
    this.localInstance = undefined;
  }
}
