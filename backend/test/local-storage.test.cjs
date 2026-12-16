const { test } = require('node:test');
const assert = require('node:assert/strict');
const { mkdtemp, writeFile, readFile, readdir, rm } = require('node:fs/promises');
const { join } = require('node:path');
const { tmpdir } = require('node:os');
const { LocalStorage } = require('../dist/local-storage');
const { SupabaseService } = require('../dist/supabase.service');
const owner = '11111111-1111-4111-8111-111111111111';
const job = '22222222-2222-4222-8222-222222222222';
const key = 'local-storage-test-secret-'.repeat(3);
function path(expiry = Math.floor(Date.now() / 1000) + 3600) { return `ephemeral/${owner}__${job}__${expiry}.mp4`; }
async function fixture(run) {
  const root = await mkdtemp(join(tmpdir(), 'nest-local-storage-'));
  const storage = new LocalStorage({ root: join(root, 'storage'), secret: key, maxBytes: 1024, signedTtl: 300, origin: 'http://127.0.0.1:8000' });
  try { await run(storage, root); } finally { await rm(root, { recursive: true, force: true }); }
}
const params = url => new URL(url).searchParams;
const resolve = (storage, values) => storage.resolveSigned(values.get('path'), values.get('expires'), values.get('signature'), values.get('filename'));

test('local storage publishes actual bytes and serves only a valid signed file', async () => fixture(async (storage, root) => {
  const source = join(root, 'media.mp4');
  const target = path();
  await writeFile(source, Buffer.from('actual prepared media bytes'));
  await storage.upload(target, source, 27, 'video/mp4', new AbortController().signal);
  const url = storage.sign(target, 'youtubedown - Test.mp4');
  assert.equal(new URL(url).origin, 'http://127.0.0.1:8000');
  const file = await resolve(storage, params(url));
  assert.equal(file.mime, 'video/mp4');
  assert.equal(file.size, 27);
  assert.equal(await readFile(file.file, 'utf8'), 'actual prepared media bytes');
  assert.equal((await readdir(join(storage.root, 'ephemeral'))).some(name => name.startsWith('.pending-')), false);
}));

test('signed links bind owner, expiry and filename; malformed paths cannot escape storage', async () => fixture(async storage => {
  const values = params(storage.sign(path(), 'youtubedown - Test.mp4'));
  for (const [field, value] of [['path', values.get('path').replace(owner, job)], ['expires', String(Number(values.get('expires')) + 1)], ['filename', 'different.mp4']]) {
    const tampered = new URLSearchParams(values); tampered.set(field, value);
    await assert.rejects(resolve(storage, tampered), error => error.getStatus() === 403);
  }
  assert.throws(() => storage.sign('../outside.mp4', 'Test.mp4'), error => error.getStatus() === 400);
  assert.throws(() => storage.sign(path(), 'Test\r\nHeader.mp4'), error => error.getStatus() === 400);
  assert.throws(() => storage.sign(path(1000000000), 'Test.mp4'), error => error.getStatus() === 410);
  assert.throws(() => new LocalStorage({ root: storage.root, secret: key, maxBytes: 1, signedTtl: 1, origin: 'https://example.org' }), /loopback/);
}));

test('aborted, oversized and incomplete copies publish no file or partial object', async () => fixture(async (storage, root) => {
  const source = join(root, 'source'); await writeFile(source, 'media');
  const controller = new AbortController(); controller.abort();
  await assert.rejects(storage.upload(path(), source, 5, 'video/mp4', controller.signal));
  await assert.rejects(storage.upload(path(), source, 4, 'video/mp4', new AbortController().signal), /FILE_TOO_LARGE/);
  await assert.rejects(storage.upload(path(), source, 6, 'video/mp4', new AbortController().signal), /UPLOAD_FAILED/);
  await assert.rejects(storage.upload(path(), source, 1025, 'video/mp4', new AbortController().signal), /FILE_TOO_LARGE/);
  assert.deepEqual(await readdir(join(storage.root, 'ephemeral')), []);
}));

test('local cleanup removes only opaque hard-expired media and refuses duplicate uploads', async () => fixture(async (storage, root) => {
  const source = join(root, 'source'); await writeFile(source, 'media');
  const target = path();
  await storage.upload(path(1000000000), source, 5, 'video/mp4', new AbortController().signal);
  await storage.upload(target, source, 5, 'video/mp4', new AbortController().signal);
  await assert.rejects(storage.upload(target, source, 5, 'video/mp4', new AbortController().signal), error => error.code === 'EEXIST');
  await writeFile(join(storage.root, 'ephemeral', 'unrecognized-note.txt'), 'keep');
  assert.deepEqual(await storage.sweep(), { removed: 1 });
  assert.equal((await readdir(join(storage.root, 'ephemeral'))).length, 2);
  await storage.remove([target]);
  assert.deepEqual(await readdir(join(storage.root, 'ephemeral')), ['unrecognized-note.txt']);
}));

test('local Supabase adapter never opens cloud services and labels providers untested', async () => fixture(async (_storage, root) => {
  const service = new SupabaseService({ localDevelopment: true, localDataDir: root, workerSecret: key, signedTtl: 300, maxBytes: 1024 });
  try {
  assert.throws(() => service.client, error => error.getStatus() === 503);
  const providers = await service.providers();
  assert.ok(providers.length > 0);
  assert.ok(providers.every(provider => provider.support_status === 'untested' && provider.last_checked_at === null));
  providers[0].enabled = false;
  assert.equal((await service.providers())[0].enabled, true);
  await assert.rejects(service.saveProvider({ enabled: false }), error => error.getStatus() === 403);
  const cloud = new SupabaseService({ localDevelopment: false });
  assert.throws(() => cloud.localStorage, error => error.getStatus() === 404);
  } finally { service.onModuleDestroy(); }
}));
