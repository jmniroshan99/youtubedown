require('reflect-metadata');
const { NestFactory } = require('@nestjs/core');
const { AppModule } = require('../../dist/app.module');
const { Config } = require('../../dist/config');
const { Media } = require('../../dist/media.service');
const { verifyTask } = require('../../dist/dispatch.service');

let application;
exports.handler = async event => {
  if (event.httpMethod !== 'POST') return;
  const body = event.isBase64Encoded ? Buffer.from(event.body || '', 'base64').toString('utf8') : event.body || '';
  if (body.length > 1024) return;
  const timestamp = event.headers['x-worker-timestamp'] || '';
  const signature = event.headers['x-worker-signature'] || '';
  if (!verifyTask(body, timestamp, signature, process.env.WORKER_SECRET || '')) return;
  let task;
  try { task = JSON.parse(body); } catch { return; }
  const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
  if (!['analyze', 'download'].includes(task.kind) || !uuid.test(task.id) || !uuid.test(task.user_id)) return;
  application ??= NestFactory.createApplicationContext(AppModule, { logger: ['error', 'warn'] }).catch(error => { application = undefined; throw error; });
  const app = await application;
  if (!app.get(Config).configured) throw new Error('Background service is not configured');
  await app.get(Media).execute(task);
};
