import { Controller, Get, HttpCode, Post, Query, Req, Res } from '@nestjs/common';
import { Request, Response } from 'express';
import { Config } from './config';
import { LocalAuth } from './local-auth';
import { requireLocalRequest } from './auth.guard';
import { SupabaseService } from './supabase.service';
import { fail } from './errors';
import { Store } from './store.service';

@Controller('api/local')
export class LocalController {
  constructor(private readonly config: Config, private readonly auth: LocalAuth,
    private readonly supabase: SupabaseService, private readonly store: Store) {}
  @Post('session') @HttpCode(200)
  async session(@Req() request: Request) {
    requireLocalRequest(request, this.config);
    if (!request.headers.origin || !this.config.origins.includes(request.headers.origin)) {
      fail(403, 'ORIGIN_REJECTED', 'Start a guest workspace from the local application.');
    }
    await this.store.rate(request.socket.remoteAddress || 'loopback', 'local-session', 30);
    return this.auth.createSession();
  }
  @Get('file')
  async file(@Req() request: Request, @Query('path') path: string, @Query('expires') expires: string,
    @Query('signature') signature: string, @Query('filename') filename: string, @Res() response: Response) {
    requireLocalRequest(request, this.config);
    const file = await this.supabase.localStorage.resolveSigned(path, expires, signature, filename);
    response.setHeader('Cache-Control', 'private, no-store');
    response.type(file.mime);
    // The validated opaque file lives beneath .local-data, a private dot-directory.
    // Permit that exact signed path without exposing a static directory listing.
    response.download(file.file, file.filename, { dotfiles: 'allow' });
  }
}
