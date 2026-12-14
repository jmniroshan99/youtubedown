import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import { Config } from './config';
import { fail } from './errors';
import { User } from './types';

@Injectable()
export class LocalAuth {
  constructor(private readonly config: Config) {}
  createSession() {
    if (!this.config.localDevelopment) fail(404, 'NOT_FOUND', 'Not found.');
    const id = randomUUID(), now = Math.floor(Date.now() / 1000), expires = now + 3600;
    const payload = Buffer.from(JSON.stringify({ sub: id, aud: 'local', exp: expires })).toString('base64url');
    const signature = createHmac('sha256', this.config.workerSecret).update('local.' + payload).digest('base64url');
    return { access_token: `local.${payload}.${signature}`, refresh_token: '', token_type: 'bearer', expires_in: 3600, expires_at: expires,
      user: { id, aud: 'local', role: 'local_guest', is_anonymous: true, app_metadata: { local_development: true },
        user_metadata: {}, created_at: new Date(now * 1000).toISOString() } };
  }
  verify(token: string): User {
    if (!this.config.localDevelopment) fail(401, 'SESSION_EXPIRED', 'Start a new session.');
    const [prefix, payload, signature, extra] = token.split('.');
    if (prefix !== 'local' || !payload || !signature || extra || token.length > 2048) fail(401, 'SESSION_EXPIRED', 'Start a new local guest session.');
    const expected = createHmac('sha256', this.config.workerSecret).update(prefix + '.' + payload).digest();
    const actual = Buffer.from(signature, 'base64url');
    if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) fail(401, 'SESSION_EXPIRED', 'Start a new local guest session.');
    let claims: { sub?: string; aud?: string; exp?: number };
    try { claims = JSON.parse(Buffer.from(payload, 'base64url').toString()); } catch { fail(401, 'SESSION_EXPIRED', 'Start a new local guest session.'); }
    if (claims.aud !== 'local' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(claims.sub || '') ||
      typeof claims.exp !== 'number' || claims.exp <= Date.now() / 1000) fail(401, 'SESSION_EXPIRED', 'Start a new local guest session.');
    return { id: claims.sub!, is_anonymous: true, app_metadata: { role: 'local_guest' } };
  }
}
