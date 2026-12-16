import { Injectable } from '@nestjs/common';
import { resolve } from 'node:path';
import { existsSync, readFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';

function mediaDirectory() {
  if (process.env.MEDIA_BIN_DIR) return process.env.MEDIA_BIN_DIR;
  // Netlify Git builds preserve the repository path, while a package built
  // from the backend directory alone places bin directly at the task root.
  const root = process.env.LAMBDA_TASK_ROOT || process.cwd();
  const repositoryBin = resolve(root, 'backend/bin');
  const backendBin = resolve(root, 'bin');
  if (existsSync(resolve(repositoryBin, 'manifest.json'))) return repositoryBin;
  if (existsSync(resolve(backendBin, 'manifest.json'))) return backendBin;
  return root.endsWith('backend') ? backendBin : repositoryBin;
}

@Injectable()
export class Config {
  readonly supabaseUrl = (process.env.SUPABASE_URL || '').replace(/\/$/, '');
  readonly supabaseKey = process.env.SUPABASE_SECRET_KEY || '';
  readonly redisUrl = process.env.UPSTASH_REDIS_REST_URL || '';
  readonly redisToken = process.env.UPSTASH_REDIS_REST_TOKEN || '';
  readonly queueBackend = process.env.QUEUE_BACKEND?.trim().toLowerCase() || 'supabase';
  readonly local = !process.env.AWS_LAMBDA_FUNCTION_NAME && process.env.NETLIFY !== 'true';
  readonly localDevelopment = process.env.LOCAL_DEVELOPMENT === 'true';
  readonly workerSecret = process.env.WORKER_SECRET || (this.localDevelopment ? randomBytes(32).toString('hex') : '');
  readonly localDataDir = resolve(process.env.LOCAL_DATA_DIR || resolve(process.cwd(), process.cwd().endsWith('backend') ? '.local-data' : 'backend/.local-data'));
  readonly guestEnabled = this.localDevelopment || process.env.GUEST_ACCESS_ENABLED !== 'false';
  readonly origins = (this.localDevelopment ? 'http://localhost:5173,http://127.0.0.1:5173' : process.env.ALLOWED_ORIGINS || 'http://localhost:5173,http://127.0.0.1:5173')
    .split(',').map(value => value.trim()).filter(Boolean);
  readonly binDir = mediaDirectory();
  readonly maxBytes = this.integer('MAX_FILE_SIZE_MB', 100, 1, 100) * 1024 ** 2;
  readonly maxDuration = this.integer('MAX_VIDEO_DURATION_SECONDS', 1800, 1, 7200);
  readonly jobTimeout = this.integer('JOB_TIMEOUT_SECONDS', 720, 30, 720);
  readonly retention = this.integer('FILE_RETENTION_SECONDS', 1800, 300, 86400);
  readonly jobTtl = 172800;
  readonly signedTtl = 300;
  readonly transferGrace = 3600;
  readonly analysisTtl = 900;
  readonly bucket = 'downloads';

  constructor() {
    if (this.localDevelopment && (!this.local || process.env.NODE_ENV === 'production')) {
      throw new Error('Local development services cannot run on Netlify or in production.');
    }
  }

  get siteUrl() {
    let builtUrl = '';
    try { builtUrl = JSON.parse(readFileSync(resolve(this.binDir, 'manifest.json'), 'utf8')).siteUrl || ''; } catch { /* Local/unprepared build. */ }
    // DEPLOY_URL is build-only on Netlify. Carry only this public URL in the
    // manifest so preview/rollback APIs invoke the worker from the same deploy.
    return (builtUrl || process.env.SITE_URL || process.env.URL || '').replace(/\/$/, '');
  }

  private integer(name: string, fallback: number, min: number, max: number) {
    const value = Number(process.env[name] ?? fallback);
    if (!Number.isInteger(value) || value < min || value > max) throw new Error(`Invalid ${name}: expected ${min}–${max}`);
    return value;
  }

  get configured() {
    if (this.localDevelopment) return this.workerSecret.length >= 32 && !this.workerSecret.startsWith('replace-');
    const queue = this.queueBackend === 'supabase' || (this.queueBackend === 'redis' && this.redisUrl && this.redisToken);
    return Boolean(this.supabaseUrl && this.supabaseKey && queue && this.workerSecret.length >= 32 && !this.workerSecret.startsWith('replace-') && (this.local || this.siteUrl));
  }

  get authenticationConfigured() {
    if (this.localDevelopment) return this.configured;
    return Boolean(this.supabaseUrl && this.supabaseKey);
  }
}
