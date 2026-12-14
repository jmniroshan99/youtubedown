const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const egress = require('../dist/egress');
const processRunner = require('../dist/process');
const { Media } = require('../dist/media.service');

function trackedTimers(context) {
  const active = new Set();
  for (const start of ['setTimeout', 'setInterval']) {
    context.mock.method(global, start, () => { const token = {}; active.add(token); return token; });
  }
  for (const stop of ['clearTimeout', 'clearInterval']) context.mock.method(global, stop, token => active.delete(token));
  return active;
}
function service() {
  const job = { id: 'job', user_id: 'owner', source_url: 'https://example.org/video', status: 'queued',
    format_spec: { id: 'video', kind: 'video', ext: 'mp4', _selector: '18' } };
  const store = {
    analysisKey: (user, id) => `analysis:${user}:${id}`,
    analysis: async () => ({ url: job.source_url, status: 'queued' }), job: async () => job,
    update: async (_id, delta) => ({ ...job, ...delta }),
  };
  return new Media({ jobTimeout: 60, binDir: '/unused', maxBytes: 1024, maxDuration: 30 }, store, { providers: async () => [] });
}
const task = { id: 'job', user_id: 'owner' };

test('workspace allocation failure clears analysis and download timeouts', async context => {
  const timers = trackedTimers(context);
  context.mock.method(fs, 'mkdtemp', async () => { throw new Error('TEMP_SETUP_FAILED'); });
  const media = service();
  await assert.rejects(media.analyze(task), /TEMP_SETUP_FAILED/);
  assert.equal(timers.size, 0);
  await assert.rejects(media.download(task), /TEMP_SETUP_FAILED/);
  assert.equal(timers.size, 0);
});

test('proxy setup failure removes each allocated workspace and clears timers', async context => {
  const timers = trackedTimers(context), directories = [];
  const create = fs.mkdtemp;
  context.mock.method(fs, 'mkdtemp', async (...args) => {
    const directory = await create(...args); directories.push(directory); return directory;
  });
  context.mock.method(egress, 'guardedProxy', async () => { throw new Error('PROXY_SETUP_FAILED'); });
  const media = service();
  for (const operation of ['analyze', 'download']) {
    await assert.rejects(media[operation](task), /PROXY_SETUP_FAILED/);
    assert.equal(timers.size, 0);
    await assert.rejects(fs.access(directories.at(-1)), { code: 'ENOENT' });
  }
  assert.equal(directories.length, 2);
});

test('failed proxy cleanup does not skip directory removal or hide the processing error', async context => {
  const timers = trackedTimers(context), directories = [];
  const create = fs.mkdtemp;
  context.mock.method(fs, 'mkdtemp', async (...args) => {
    const directory = await create(...args); directories.push(directory); return directory;
  });
  const close = context.mock.fn(async () => { throw new Error('PROXY_CLOSE_FAILED'); });
  context.mock.method(egress, 'guardedProxy', async () => ({ url: 'http://127.0.0.1:9', close }));
  context.mock.method(processRunner, 'runMedia', async () => { throw new Error('EXTRACTION_FAILED'); });
  const warnings = context.mock.method(console, 'warn', () => {});
  const media = service();
  for (const operation of ['analyze', 'download']) {
    await assert.rejects(media[operation](task), /EXTRACTION_FAILED/);
    assert.equal(timers.size, 0);
    await assert.rejects(fs.access(directories.at(-1)), { code: 'ENOENT' });
  }
  assert.equal(close.mock.callCount(), 2);
  assert.equal(warnings.mock.callCount(), 2);
});
