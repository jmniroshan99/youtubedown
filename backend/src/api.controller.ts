import { Body, Controller, Delete, Get, HttpCode, Param, ParseIntPipe, ParseUUIDPipe, Post, Put, Query, Req, Res, UseGuards, DefaultValuePipe } from '@nestjs/common';
import { Response } from 'express';
import { createHmac, randomUUID } from 'node:crypto';
import { AuthGuard, UserRequest } from './auth.guard';
import { AnalyzeDto, DownloadDto, ProviderDto, RetryDto } from './dto';
import { Config } from './config';
import { fail } from './errors';
import { Store } from './store.service';
import { SupabaseService } from './supabase.service';
import { Dispatch } from './dispatch.service';
import { Analysis, ACTIVE, Format, publicAnalysis, publicJob, User } from './types';
import { downloadFilename, mediaUrl, objectExpiry } from './security';
import { thumbnail } from './thumbnail';

@Controller('api')
@UseGuards(AuthGuard)
export class ApiController {
  constructor(private readonly config: Config, private readonly store: Store,
    private readonly supabase: SupabaseService, private readonly dispatch: Dispatch) {}

  private admin(user: User) {
    if (user.is_anonymous || user.app_metadata?.role !== 'admin') fail(403, 'ADMIN_REQUIRED', 'Administrator access is required.');
  }
  private async rate(request: UserRequest, action: 'analyze' | 'create') {
    if (!this.config.configured) fail(503, 'NOT_CONFIGURED', 'The download service has not been configured yet.');
    const guest = request.user.is_anonymous;
    await this.store.rate(request.user.id, action, action === 'analyze' ? guest ? 2 : 8 : guest ? 3 : 10);
    if (guest) {
      await this.store.rate(request.user.id, action + '-day', action === 'analyze' ? 20 : 10, 86400);
      // Netlify sets x-nf-client-connection-ip. Ignore caller-controlled forwarded headers.
      const ip = this.config.local ? request.socket.remoteAddress : request.headers['x-nf-client-connection-ip'];
      if (!ip || typeof ip !== 'string') fail(503, 'CLIENT_ADDRESS_UNAVAILABLE', 'The service could not verify your network address.');
      const network = createHmac('sha256', this.config.workerSecret).update(ip).digest('hex');
      await this.store.rate(network, 'network-' + action, action === 'analyze' ? 8 : 6);
      await this.store.rate(network, 'network-day-' + action, action === 'analyze' ? 100 : 20, 86400);
    }
  }
  private async analyze(body: AnalyzeDto, request: UserRequest, providerId?: string) {
    const url = mediaUrl(body.url).href;
    await this.rate(request, 'analyze');
    const analysis: Analysis = { analysis_id: randomUUID(), user_id: request.user.id, url,
      status: 'queued', created_at: new Date().toISOString(), guest: !!request.user.is_anonymous, provider_id: providerId };
    const key = this.store.analysisKey(request.user.id, analysis.analysis_id);
    await this.store.set(key, analysis, this.config.analysisTtl);
    try { await this.dispatch.send({ kind: 'analyze', id: analysis.analysis_id, user_id: request.user.id }); }
    catch (error) { await this.store.set(key, { ...analysis, status: 'failed', error_code: 'WORKER_UNAVAILABLE' }, this.config.analysisTtl); throw error; }
    return { analysis_id: analysis.analysis_id, status: 'queued' };
  }
  @Post('analyze') @HttpCode(202)
  startAnalysis(@Body() body: AnalyzeDto, @Req() request: UserRequest) { return this.analyze(body, request); }

  @Get('analyze/:id')
  async analysis(@Param('id', ParseUUIDPipe) id: string, @Req() request: UserRequest) {
    return publicAnalysis(await this.store.analysis(request.user.id, id), this.config.maxBytes, this.config.maxDuration);
  }
  @Get('analyze/:id/thumbnail')
  async image(@Param('id', ParseUUIDPipe) id: string, @Req() request: UserRequest, @Res() response: Response) {
    const data = await this.store.analysis(request.user.id, id);
    if (!data._thumbnail) fail(404, 'NO_THUMBNAIL', 'Thumbnail is unavailable.');
    await this.store.rate(request.user.id, 'thumbnail', 30);
    const result = await thumbnail(data._thumbnail);
    response.type(result.mime).send(result.body);
  }
  private async reserve(user: User, source: { url: string; title: string; platform: string }, spec: Format, key: string) {
    const { job, created } = await this.store.reserve(user, source, spec, key);
    if (created) {
      try { await this.dispatch.send({ kind: 'download', id: job.id, user_id: user.id }); }
      catch (error) { await this.store.update(job.id, { status: 'failed', error_code: 'WORKER_UNAVAILABLE' }); throw error; }
    }
    return publicJob(job);
  }
  @Post('downloads') @HttpCode(202)
  async create(@Body() body: DownloadDto, @Req() request: UserRequest) {
    await this.rate(request, 'create');
    const analysis = await this.store.analysis(request.user.id, body.analysis_id);
    if (analysis.status !== 'completed') fail(400, 'ANALYSIS_EXPIRED', 'Please analyze the URL again.');
    const spec = analysis.formats?.find(format => format.id === body.format_id);
    if (!spec) fail(400, 'INVALID_FORMAT', 'Choose an available format.');
    if (!analysis.duration || analysis.duration > this.config.maxDuration) fail(400, 'DURATION_LIMIT', 'This video exceeds the processing duration limit.');
    if ((spec.size || 0) > this.config.maxBytes) fail(413, 'FILE_TOO_LARGE', 'This format exceeds the file size limit.');
    return this.reserve(request.user, { url: analysis.url, title: analysis.title!, platform: analysis.platform! }, spec, body.idempotency_key);
  }
  @Get('downloads')
  async list(@Req() request: UserRequest, @Query('offset', new DefaultValuePipe(0), ParseIntPipe) offset: number) {
    if (offset < 0 || offset > 100000) fail(400, 'INVALID_PAGE', 'Invalid page.');
    return (await this.store.list(request.user.id, offset)).map(publicJob);
  }
  @Get('downloads/:id')
  async get(@Param('id', ParseUUIDPipe) id: string, @Req() request: UserRequest) {
    return publicJob(await this.store.job(id, request.user.id));
  }
  @Post('downloads/:id/cancel') @HttpCode(200)
  async cancel(@Param('id', ParseUUIDPipe) id: string, @Req() request: UserRequest) {
    const job = await this.store.job(id, request.user.id);
    const updated = ACTIVE.includes(job.status) ? await this.store.update(id, { status: 'cancelled' }) : null;
    return { status: updated?.status || (await this.store.job(id, request.user.id)).status };
  }
  @Post('downloads/:id/retry') @HttpCode(202)
  async retry(@Param('id', ParseUUIDPipe) id: string, @Body() body: RetryDto, @Req() request: UserRequest) {
    const job = await this.store.job(id, request.user.id);
    if (!['failed', 'cancelled', 'expired'].includes(job.status)) fail(409, 'NOT_RETRYABLE', 'This download cannot be retried yet.');
    await this.rate(request, 'create');
    return this.reserve(request.user, { url: job.source_url, title: job.title, platform: job.platform }, job.format_spec, body.idempotency_key);
  }
  @Get('downloads/:id/file')
  async file(@Param('id', ParseUUIDPipe) id: string, @Req() request: UserRequest) {
    const job = await this.store.job(id, request.user.id);
    await this.store.rate(request.user.id, 'file', 20);
    if (job.status === 'expired') fail(410, 'FILE_EXPIRED', 'This temporary file has expired. Create another download.');
    if (job.status !== 'completed' || !job.storage_path) fail(409, 'FILE_NOT_READY', 'This file is not ready.');
    const hard = objectExpiry(job.storage_path, request.user.id, id);
    if (!hard) fail(403, 'FILE_FORBIDDEN', 'File access denied.');
    if (!job.expires_at || Date.parse(job.expires_at) <= Date.now() || hard * 1000 <= Date.now() + (this.config.signedTtl + this.config.transferGrace) * 1000)
      fail(410, 'FILE_EXPIRED', 'This temporary file has expired. Create another download.');
    const ext = job.storage_path.split('.').at(-1)!;
    const filename = downloadFilename(job.title, ext);
    return { url: await this.supabase.signedUrl(job.storage_path, filename), filename, expires_in: this.config.signedTtl };
  }
  @Delete('downloads/:id')
  async remove(@Param('id', ParseUUIDPipe) id: string, @Req() request: UserRequest) {
    const job = await this.store.job(id, request.user.id);
    if (ACTIVE.includes(job.status)) fail(409, 'CANCEL_FIRST', 'Cancel the active download first.');
    // Leave the opaque storage object until hard expiry so existing signed downloads finish.
    await this.store.forget(job);
    return { deleted: true };
  }
  @Get('providers') providers() { return this.supabase.providers(); }
  @Post('providers') @HttpCode(200)
  createProvider(@Body() body: ProviderDto, @Req() request: UserRequest) {
    this.admin(request.user);
    return this.supabase.saveProvider({ ...body, support_status: 'untested' });
  }
  @Put('providers/:id')
  updateProvider(@Param('id', ParseUUIDPipe) id: string, @Body() body: ProviderDto, @Req() request: UserRequest) {
    this.admin(request.user);
    return this.supabase.saveProvider({ ...body, support_status: 'untested', last_checked_at: null, updated_at: new Date().toISOString() }, id);
  }
  @Post('providers/:id/test') @HttpCode(202)
  async testProvider(@Param('id', ParseUUIDPipe) id: string, @Body() body: AnalyzeDto, @Req() request: UserRequest) {
    this.admin(request.user);
    const provider = (await this.supabase.providers()).find(value => value.id === id);
    if (!provider) fail(404, 'NOT_FOUND', 'Provider not found.');
    const host = mediaUrl(body.url).hostname;
    if (!provider.domains.some(d => host === d || host.endsWith('.' + d))) fail(400, 'WRONG_PROVIDER', 'Use a URL belonging to this provider.');
    return this.analyze(body, request, id);
  }
}
