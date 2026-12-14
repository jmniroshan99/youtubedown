import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { link, lstat, mkdir, readdir, realpath, rm, stat } from 'node:fs/promises';
import { join, resolve, sep } from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fail } from './errors';

export interface LocalStorageOptions {
  root: string;
  secret: string;
  signedTtl: number;
  maxBytes: number;
  origin: string;
}

const OBJECT = /^ephemeral\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}__[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}__(\d{10,12})\.([a-z0-9]{1,10})$/;
const MIME: Record<string, string> = {
  mp4: 'video/mp4', webm: 'video/webm', mkv: 'video/x-matroska', mov: 'video/quicktime',
  avi: 'video/x-msvideo', flv: 'video/x-flv', ts: 'video/mp2t', mp3: 'audio/mpeg',
  m4a: 'audio/mp4', opus: 'audio/ogg', ogg: 'audio/ogg', wav: 'audio/wav', flac: 'audio/flac',
};

// This adapter stores actual prepared media only in the explicitly enabled local
// workspace. It is never selected by the Netlify runtime.
export class LocalStorage {
  readonly root: string;
  constructor(private readonly options: LocalStorageOptions) {
    this.root = resolve(options.root);
    if (options.secret.length < 32) throw new Error('Local storage requires a signing secret.');
    const origin = new URL(options.origin);
    if (origin.protocol !== 'http:' || !['localhost', '127.0.0.1', '[::1]'].includes(origin.hostname) || origin.username || origin.password || origin.pathname !== '/' || origin.search || origin.hash)
      throw new Error('Local storage requires a loopback HTTP origin.');
  }

  async ready() { await this.directory(); }

  private object(path: string) {
    const match = OBJECT.exec(path);
    if (!match) fail(400, 'INVALID_FILE_PATH', 'Invalid temporary file path.');
    return { expiry: Number(match[1]), extension: match[2], name: path.slice('ephemeral/'.length) };
  }

  private filename(value: string) {
    if (!value || Buffer.byteLength(value) > 220 || /[\p{Cc}\p{Cf}<>:"/\\|?*]/u.test(value) || /[. ]$/.test(value))
      fail(400, 'INVALID_FILENAME', 'Invalid download filename.');
    return value;
  }

  private async directory() {
    await mkdir(this.root, { recursive: true, mode: 0o700 });
    const root = await realpath(this.root);
    const directory = join(root, 'ephemeral');
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const actual = await realpath(directory);
    const normalize = (value: string) => process.platform === 'win32' ? value.toLowerCase() : value;
    if (!normalize(actual).startsWith(normalize(root) + sep)) fail(403, 'FILE_FORBIDDEN', 'File access denied.');
    return actual;
  }

  private signature(path: string, expires: string, filename: string) {
    return createHmac('sha256', this.options.secret).update(JSON.stringify([path, expires, filename])).digest('hex');
  }

  async upload(path: string, source: string, size: number, _mime: string, signal: AbortSignal) {
    const object = this.object(path);
    signal.throwIfAborted();
    if (!Number.isSafeInteger(size) || size < 1 || size > this.options.maxBytes) throw new Error('FILE_TOO_LARGE');
    const directory = await this.directory();
    const destination = join(directory, object.name);
    const pending = join(directory, '.pending-' + randomUUID());
    let received = 0;
    const limit = new Transform({ transform: (chunk: Buffer, _encoding, callback) => {
      received += chunk.length;
      callback(received > size || received > this.options.maxBytes ? new Error('FILE_TOO_LARGE') : null, chunk);
    } });
    try {
      await pipeline(createReadStream(source), limit, createWriteStream(pending, { flags: 'wx', mode: 0o600 }), { signal });
      signal.throwIfAborted();
      if (received !== size) throw new Error('UPLOAD_FAILED');
      // A hard link publishes the fully written file atomically and refuses an
      // existing destination, matching private Storage's no-upsert behavior.
      await link(pending, destination);
    } finally { await rm(pending, { force: true }); }
  }

  sign(path: string, filename: string) {
    const object = this.object(path);
    this.filename(filename);
    const now = Math.floor(Date.now() / 1000);
    const expires = String(Math.min(now + this.options.signedTtl, object.expiry));
    if (Number(expires) <= now) fail(410, 'FILE_EXPIRED', 'This temporary file has expired.');
    const url = new URL('/api/local/file', this.options.origin);
    url.search = new URLSearchParams({ path, expires, signature: this.signature(path, expires, filename), filename }).toString();
    return url.href;
  }

  async resolveSigned(path: string, expires: string, signature: string, filename: string) {
    const object = this.object(path);
    this.filename(filename);
    if (!/^\d{10,12}$/.test(expires) || !/^[a-f0-9]{64}$/.test(signature) ||
      !timingSafeEqual(Buffer.from(signature, 'hex'), Buffer.from(this.signature(path, expires, filename), 'hex')))
      fail(403, 'FILE_FORBIDDEN', 'The download link is invalid.');
    const now = Math.floor(Date.now() / 1000);
    if (Number(expires) <= now || object.expiry <= now || Number(expires) > object.expiry)
      fail(410, 'FILE_EXPIRED', 'This download link has expired.');
    const file = join(await this.directory(), object.name);
    const info = await lstat(file).catch(() => null);
    if (!info?.isFile() || info.isSymbolicLink()) fail(404, 'NOT_FOUND', 'The temporary file was not found.');
    return { file, filename, size: info.size, mime: MIME[object.extension] || 'application/octet-stream' };
  }

  async remove(paths: string[]) {
    const objects = paths.map(path => this.object(path));
    const directory = await this.directory();
    await Promise.all(objects.map(object => rm(join(directory, object.name), { force: true })));
  }

  async sweep() {
    const directory = await this.directory();
    const entries = await readdir(directory, { withFileTypes: true });
    const now = Math.floor(Date.now() / 1000);
    let removed = 0;
    for (const entry of entries) {
      if (!entry.isFile()) continue;
      const file = join(directory, entry.name);
      const match = OBJECT.exec('ephemeral/' + entry.name);
      const expired = match && Number(match[1]) <= now;
      const abandoned = /^\.pending-[a-f0-9-]{36}$/.test(entry.name) &&
        (await stat(file)).mtimeMs < Date.now() - 3600000;
      if (expired || abandoned) { await rm(file, { force: true }); removed++; }
    }
    return { removed };
  }
}
