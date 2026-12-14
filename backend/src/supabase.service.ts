import { Injectable } from '@nestjs/common';
import { createClient, SupabaseClient } from '@supabase/supabase-js';
import { createReadStream } from 'node:fs';
import { join } from 'node:path';
import { Config } from './config';
import { fail } from './errors';
import { Provider, User } from './types';
import { LocalStorage } from './local-storage';

const LOCAL_PROVIDERS: Provider[] = [
  ['YouTube', ['youtube.com', 'youtu.be']], ['Vimeo', ['vimeo.com']],
  ['TikTok', ['tiktok.com']], ['Instagram', ['instagram.com']],
  ['Facebook', ['facebook.com', 'fb.watch']], ['X', ['x.com', 'twitter.com']],
  ['Dailymotion', ['dailymotion.com', 'dai.ly']], ['Reddit', ['reddit.com', 'redd.it']],
].map(([name, domains], index) => ({ id: `00000000-0000-4000-8000-${String(index + 1).padStart(12, '0')}`,
  name: name as string, domains: domains as string[], enabled: true, adapter_key: 'yt_dlp', support_status: 'untested', last_checked_at: null }));

@Injectable()
export class SupabaseService {
  private instance?: SupabaseClient;
  private localInstance?: LocalStorage;
  constructor(private readonly config: Config) {}
  get localStorage() {
    if (!this.config.localDevelopment) fail(404, 'NOT_FOUND', 'Local storage is unavailable.');
    return this.localInstance ??= new LocalStorage({ root: join(this.config.localDataDir, 'storage'),
      secret: this.config.workerSecret, signedTtl: this.config.signedTtl, maxBytes: this.config.maxBytes,
      origin: `http://127.0.0.1:${process.env.PORT || 8000}` });
  }
  get client() {
    if (this.config.localDevelopment) fail(503, 'LOCAL_GUEST_ONLY', 'Cloud account services are unavailable in the local guest workspace.');
    return this.instance ??= createClient(this.config.supabaseUrl, this.config.supabaseKey, {
      auth: { persistSession: false, autoRefreshToken: false },
      global: { fetch: (input, init) => fetch(input, { ...init, signal: init?.signal ?? AbortSignal.timeout(8000) }) },
    });
  }
  async user(token: string): Promise<User> {
    const { data, error } = await this.client.auth.getUser(token);
    if (error) {
      if (!error.status || error.status >= 500 || error.status === 429) fail(503, 'AUTH_UNAVAILABLE', 'Session verification is temporarily unavailable.');
      fail(401, 'SESSION_EXPIRED', 'Your session has expired. Continue as a guest or sign in again.');
    }
    if (!data.user?.id) fail(401, 'SESSION_EXPIRED', 'Please start a new session.');
    return { id: data.user.id, is_anonymous: data.user.is_anonymous, app_metadata: { role: data.user.app_metadata?.role } };
  }
  async providers(): Promise<Provider[]> {
    if (this.config.localDevelopment) return LOCAL_PROVIDERS.map(provider => ({ ...provider, domains: [...provider.domains] }));
    const { data, error } = await this.client.from('video_providers').select('*').order('name');
    if (error) throw error;
    return data;
  }
  async saveProvider(body: object, id?: string) {
    if (this.config.localDevelopment) fail(403, 'LOCAL_GUEST_ONLY', 'Provider settings cannot be changed in the local guest workspace.');
    const query = id ? this.client.from('video_providers').update(body).eq('id', id) : this.client.from('video_providers').insert(body);
    const { data, error } = await query.select().maybeSingle();
    if (error) throw error;
    if (!data) fail(404, 'NOT_FOUND', 'Provider not found.');
    return data;
  }
  async upload(path: string, file: string, size: number, mime: string, signal: AbortSignal) {
    if (this.config.localDevelopment) return this.localStorage.upload(path, file, size, mime, signal);
    const response = await fetch(`${this.config.supabaseUrl}/storage/v1/object/${this.config.bucket}/${path}`, {
      method: 'POST', headers: { apikey: this.config.supabaseKey,
        ...(this.config.supabaseKey.startsWith('eyJ') ? { Authorization: `Bearer ${this.config.supabaseKey}` } : {}),
        'Content-Type': mime, 'Content-Length': String(size), 'x-upsert': 'false' },
      body: createReadStream(file), duplex: 'half', signal,
    } as unknown as RequestInit & { duplex: string });
    if (!response.ok) throw new Error('UPLOAD_FAILED');
    await response.body?.cancel();
  }
  async signedUrl(path: string, filename: string) {
    if (this.config.localDevelopment) return this.localStorage.sign(path, filename);
    const { data, error } = await this.client.storage.from(this.config.bucket).createSignedUrl(path, this.config.signedTtl, { download: filename });
    if (error) throw error;
    return data.signedUrl;
  }
  async remove(paths: string[]) {
    if (!paths.length) return;
    if (this.config.localDevelopment) return this.localStorage.remove(paths);
    const { error } = await this.client.storage.from(this.config.bucket).remove(paths);
    if (error) throw error;
  }
}
