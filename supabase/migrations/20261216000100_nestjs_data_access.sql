begin;

-- Application data is accessed by the authenticated NestJS API. The browser's
-- Supabase session is used for identity; its public Data API roles cannot skip
-- backend validation. Existing rows, RLS policies and Auth accounts are retained.
revoke all on public.profiles, public.user_settings, public.video_providers,
  public.download_jobs, public.download_job_events, public.user_daily_usage from public, anon, authenticated;
grant select, insert, update on public.profiles, public.user_settings to service_role;
grant select, insert, update, delete on public.video_providers to service_role;

commit;
