const { test, before } = require('node:test');
const assert = require('node:assert/strict');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { RedisStore } = require('../dist/redis-store');
const { Config } = require('../dist/config');
const { randomUUID } = require('node:crypto');
const execute = promisify(execFile);
const container = process.env.REDIS_TEST_CONTAINER;
if (!container || !/^youtubedown-nest-test-[a-f0-9-]+$/.test(container)) throw new Error('Use npm run test:redis to create an isolated test container.');
async function command(...args) {
  const { stdout } = await execute('docker', ['exec', container, 'redis-cli', '--json', ...args.map(String)], { windowsHide: true });
  return JSON.parse(stdout.trim());
}
const redis = {
  eval: (script, keys, args) => command('EVAL', script, keys.length, ...keys, ...args),
  get: key => command('GET', key),
  set: (key, value, options = {}) => command('SET', key, value, ...(options.ex ? ['EX', options.ex] : [])),
  del: key => command('DEL', key), zrem: (key, member) => command('ZREM', key, member),
};
const store = new RedisStore(new Config());
Object.defineProperty(store, 'redis', { value: redis });
const source = { url: 'https://example.org/video', title: 'Title', platform: 'Example' };
const format = { id: 'video-0', kind: 'video', ext: 'mp4', label: 'MP4', _selector: '18' };
const guest = () => ({ id: randomUUID(), is_anonymous: true });

test('concurrent reservations enforce one guest slot and owner-scoped idempotency', async () => {
  const user = guest(), key = randomUUID();
  const results = await Promise.all(Array.from({ length: 6 }, () => store.reserve(user, source, format, key)));
  assert.equal(results.filter(result => result.created).length, 1);
  assert.equal(new Set(results.map(result => result.job.id)).size, 1);
  await assert.rejects(store.reserve(user, { ...source, url: 'https://example.org/other' }, format, key), error => error.getStatus() === 409);
  await assert.rejects(store.reserve(user, source, format, randomUUID()), error => error.getStatus() === 429);
  const secondOwner = await store.reserve(guest(), source, format, key);
  assert.notEqual(secondOwner.job.id, results[0].job.id);
  assert.equal(await command('ZCARD', 'nest:active:' + user.id), 1);
});

test('cancellation releases capacity and cannot be overwritten by a worker', async () => {
  const user = guest();
  const { job } = await store.reserve(user, source, format, randomUUID());
  await store.update(job.id, { status: 'downloading' });
  await store.update(job.id, { status: 'cancelled' });
  assert.equal(await store.update(job.id, { status: 'completed', progress: 100 }), null);
  assert.equal((await store.job(job.id, user.id)).status, 'cancelled');
  assert.equal(await command('ZCARD', 'nest:active:' + user.id), 0);
  assert.equal((await store.reserve(user, source, format, randomUUID())).created, true);
});

test('terminal transitions keep job TTLs and expired files can be retried', async () => {
  const user = guest();
  const { job } = await store.reserve(user, source, format, randomUUID());
  const before = await command('TTL', 'nest:job:' + job.id);
  await store.update(job.id, { status: 'completed', expires_at: new Date(Date.now() - 1000).toISOString() });
  assert.equal((await store.job(job.id, user.id)).status, 'expired');
  const after = await command('TTL', 'nest:job:' + job.id);
  assert.ok(after > 0 && after <= before);
  await assert.rejects(store.job(job.id, randomUUID()), error => error.getStatus() === 404);
  assert.equal((await store.reserve(user, source, format, randomUUID())).created, true);
});

test('daily job quota survives completed jobs and separate reservation keys', async () => {
  const user = guest();
  for (let index = 0; index < 5; index++) {
    const { job } = await store.reserve(user, source, format, randomUUID());
    await store.update(job.id, { status: 'failed' });
  }
  await assert.rejects(store.reserve(user, source, format, randomUUID()), error => error.getStatus() === 429);
});
