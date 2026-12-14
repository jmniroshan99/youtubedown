import { Injectable } from '@nestjs/common';
import { createHmac, timingSafeEqual } from 'node:crypto';
import { Config } from './config';
import { Task } from './types';
import { fail } from './errors';

export function signTask(body: string, timestamp: string, secret: string) {
  return createHmac('sha256', secret).update(timestamp + '.' + body).digest('hex');
}
export function verifyTask(body: string, timestamp: string, signature: string, secret: string) {
  if (secret.length < 32 || !/^\d{13}$/.test(timestamp) || Math.abs(Date.now() - Number(timestamp)) > 120000 || !/^[0-9a-f]{64}$/.test(signature)) return false;
  return timingSafeEqual(Buffer.from(signature, 'hex'), Buffer.from(signTask(body, timestamp, secret), 'hex'));
}

@Injectable()
export class Dispatch {
  localHandler?: (task: Task) => Promise<void>;
  constructor(private readonly config: Config) {}
  async send(task: Task) {
    if (this.config.local && this.localHandler) {
      setImmediate(() => this.localHandler!(task).catch(() => console.error('Local background task failed')));
      return;
    }
    const origin = new URL(this.config.siteUrl);
    if (origin.protocol !== 'https:' || origin.username || origin.password || origin.pathname !== '/' || origin.search || origin.hash)
      fail(503, 'NOT_CONFIGURED', 'The background function URL is invalid.');
    const body = JSON.stringify(task), timestamp = String(Date.now());
    // Await acceptance before returning 202. Never depend on a detached promise in an API function.
    const response = await fetch(`${origin.origin}/.netlify/functions/media-background`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Worker-Timestamp': timestamp,
        'X-Worker-Signature': signTask(body, timestamp, this.config.workerSecret) },
      body, redirect: 'error', signal: AbortSignal.timeout(10000),
    });
    if (response.status !== 202) fail(503, 'WORKER_UNAVAILABLE', 'Media processing is temporarily unavailable.');
    await response.body?.cancel();
  }
}
