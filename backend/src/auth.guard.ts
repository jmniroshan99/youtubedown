import { CanActivate, ExecutionContext, Injectable } from '@nestjs/common';
import { Request } from 'express';
import { Config } from './config';
import { fail } from './errors';
import { SupabaseService } from './supabase.service';
import { User } from './types';
import { LocalAuth } from './local-auth';
export type UserRequest = Request & { user: User };

@Injectable()
export class AuthGuard implements CanActivate {
  constructor(private readonly config: Config, private readonly supabase: SupabaseService, private readonly localAuth: LocalAuth) {}
  async canActivate(context: ExecutionContext) {
    if (!this.config.authenticationConfigured) fail(503, 'NOT_CONFIGURED', 'The sign-in service has not been configured yet.');
    const request = context.switchToHttp().getRequest<UserRequest>();
    const match = /^Bearer ([^\s]+)$/i.exec(request.headers.authorization || '');
    if (!match) fail(401, 'SIGN_IN_REQUIRED', 'Start a guest session or sign in to continue.');
    if (this.config.localDevelopment) {
      requireLocalRequest(request, this.config);
      request.user = this.localAuth.verify(match[1]);
    } else request.user = await this.supabase.user(match[1]);
    if (request.user.is_anonymous && !this.config.guestEnabled) fail(403, 'GUEST_DISABLED', 'Guest access is currently unavailable.');
    return true;
  }
}

export function requireLocalRequest(request: Request, config: Config) {
  if (!config.localDevelopment || !config.local) fail(404, 'NOT_FOUND', 'Not found.');
  if (!['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(request.socket.remoteAddress || '')) {
    fail(403, 'LOCAL_ONLY', 'The local workspace is available only on this computer.');
  }
  if (request.headers.origin && !config.origins.includes(request.headers.origin)) {
    fail(403, 'ORIGIN_REJECTED', 'Use the local application to continue.');
  }
}
