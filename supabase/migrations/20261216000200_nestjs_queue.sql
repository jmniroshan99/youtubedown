begin;

-- Private, expiring state shared by the API, background worker and cleanup.
-- Do not reuse or change any of the legacy download history tables.
create schema if not exists nest_queue_private;
revoke all on schema nest_queue_private from public, anon, authenticated;
grant usage on schema nest_queue_private to service_role;

create table if not exists nest_queue_private.entries (
  item_key text primary key check (octet_length(item_key) between 1 and 512),
  payload jsonb not null,
  expires_at timestamptz not null,
  -- Only job rows carry an owner and admission time. A terminal transition
  -- clears active_until while leaving the job's original expiry intact.
  owner_id uuid,
  admitted_at timestamptz,
  active_until timestamptz
);
create index if not exists nest_queue_expiry on nest_queue_private.entries (expires_at);
create index if not exists nest_queue_jobs on nest_queue_private.entries
  (owner_id, admitted_at desc, item_key desc) where owner_id is not null;
alter table nest_queue_private.entries enable row level security;
revoke all on nest_queue_private.entries from public, anon, authenticated;
grant select, insert, update, delete on nest_queue_private.entries to service_role;

-- The Supabase service_role has BYPASSRLS. Keep invoker rights and use fully
-- qualified table names so no caller can inherit the migration owner's rights.
create or replace function public.nest_queue(p_action text, p_args jsonb)
returns jsonb
language plpgsql volatile security invoker
set search_path = pg_catalog, pg_temp
as $queue$
declare
  v_now timestamptz := clock_timestamp();
  v_key text := p_args->>'key';
  v_ttl integer;
  v_period integer;
  v_limit integer;
  v_window bigint;
  v_count bigint;
  v_owner uuid;
  v_id uuid;
  v_job jsonb;
  v_delta jsonb;
  v_ref jsonb;
  v_guest boolean;
  v_active_seconds integer;
  v_daily_key text;
  v_offset integer;
begin
  if jsonb_typeof(p_args) is distinct from 'object' or octet_length(p_args::text) > 1048576 then
    raise exception 'Invalid queue arguments' using errcode = '22023';
  end if;

  if p_action = 'ping' then
    perform 1 from nest_queue_private.entries limit 1;
    return to_jsonb(has_table_privilege('nest_queue_private.entries', 'INSERT')
                and has_table_privilege('nest_queue_private.entries', 'UPDATE')
                and has_table_privilege('nest_queue_private.entries', 'DELETE'));
  end if;

  if p_action in ('get', 'set', 'claim') then
    if jsonb_typeof(p_args->'key') is distinct from 'string' or octet_length(v_key) not between 1 and 512
      or (p_action <> 'get' and v_key ~ '^nest:(job|request|daily|rate):') then
      raise exception 'Invalid queue key' using errcode = '22023';
    end if;
    if p_action = 'get' then
      return (select payload from nest_queue_private.entries
        where item_key = v_key and expires_at > v_now);
    end if;
  end if;

  if p_action in ('set', 'claim', 'reserve') then
    v_ttl := (p_args->>'ttl')::integer;
    if v_ttl is null or v_ttl not between 1 and 172800 then
      raise exception 'Invalid queue lifetime' using errcode = '22023';
    end if;
  end if;

  if p_action = 'set' then
    if not (p_args ? 'value') then
      raise exception 'Missing queue value' using errcode = '22023';
    end if;
    insert into nest_queue_private.entries (item_key, payload, expires_at)
      values (v_key, p_args->'value', v_now + make_interval(secs => v_ttl))
      on conflict (item_key) do update set payload = excluded.payload, expires_at = excluded.expires_at;
    return 'true'::jsonb;
  end if;

  if p_action = 'claim' then
    -- A second delivery may take a claim only after the previous lease expires,
    -- even if the scheduled sweep has not yet reached that row.
    insert into nest_queue_private.entries as e (item_key, payload, expires_at)
      values (v_key, '"running"'::jsonb, v_now + make_interval(secs => v_ttl))
      on conflict (item_key) do update set payload = excluded.payload, expires_at = excluded.expires_at
        where e.expires_at <= v_now;
    return to_jsonb(found);
  end if;

  if p_action = 'rate' then
    v_period := (p_args->>'period')::integer;
    v_limit := (p_args->>'limit')::integer;
    if v_period is null or v_period not between 1 and 86400 or v_limit is null or v_limit < 1
      or coalesce(p_args->>'action', '') !~ '^[a-zA-Z0-9_-]{1,64}$'
      or octet_length(coalesce(p_args->>'identity', '')) not between 1 and 256 then
      raise exception 'Invalid rate window' using errcode = '22023';
    end if;
    v_window := floor(extract(epoch from v_now) / v_period);
    v_key := format('nest:rate:%s:%s:%s:%s', v_period, v_window, p_args->>'action', p_args->>'identity');
    insert into nest_queue_private.entries as e (item_key, payload, expires_at)
      values (v_key, '1'::jsonb, to_timestamp((v_window + 1) * v_period + 5))
      on conflict (item_key) do update set payload = to_jsonb((e.payload #>> '{}')::bigint + 1)
      returning (payload #>> '{}')::bigint into v_count;
    return to_jsonb(v_count <= v_limit);
  end if;

  if p_action = 'reserve' then
    v_job := p_args->'job';
    v_owner := (v_job->>'user_id')::uuid;
    v_id := (v_job->>'id')::uuid;
    v_active_seconds := (p_args->>'active_seconds')::integer;
    if v_owner is null or v_id is null or v_key is null
      or jsonb_typeof(v_job->'guest') is distinct from 'boolean' or v_job->>'status' is distinct from 'queued'
      or octet_length(coalesce(p_args->>'fingerprint', '')) not between 1 and 128
      or v_active_seconds is null or v_active_seconds not between 1 and 172800 then
      raise exception 'Invalid job reservation' using errcode = '22023';
    end if;
    v_guest := (v_job->>'guest')::boolean;
    v_key := format('nest:request:%s:%s', v_owner, v_key::uuid);
    -- Serialize only this owner's reservations. Recheck the clock after
    -- waiting, then check replay before applying any quota or daily charge.
    perform pg_advisory_xact_lock(hashtextextended('nest:reserve:' || v_owner::text, 0));
    v_now := clock_timestamp();
    select payload into v_ref from nest_queue_private.entries where item_key = v_key and expires_at > v_now;
    if found then
      if v_ref->>'fingerprint' is distinct from p_args->>'fingerprint' then
        return '{"status":"conflict"}'::jsonb;
      end if;
      select payload into v_job from nest_queue_private.entries
        where item_key = 'nest:job:' || (v_ref->>'id') and owner_id = v_owner and expires_at > v_now;
      if not found then return '{"status":"expired"}'::jsonb; end if;
      return jsonb_build_object('status', 'existing', 'job', v_job);
    end if;
    v_window := floor(extract(epoch from v_now) / 86400);
    v_daily_key := format('nest:daily:%s:%s', v_owner, v_window);
    select count(*) into v_count from nest_queue_private.entries
      where owner_id = v_owner and expires_at > v_now and active_until > v_now;
    if v_count >= (case when v_guest then 1 else 2 end) then return '{"status":"quota"}'::jsonb; end if;
    select (payload #>> '{}')::bigint into v_count from nest_queue_private.entries
      where item_key = v_daily_key and expires_at > v_now;
    if coalesce(v_count, 0) >= (case when v_guest then 5 else 20 end) then return '{"status":"quota"}'::jsonb; end if;
    insert into nest_queue_private.entries (item_key, payload, expires_at, owner_id, admitted_at, active_until)
      values ('nest:job:' || v_id::text, v_job, v_now + make_interval(secs => v_ttl),
        v_owner, v_now, v_now + make_interval(secs => v_active_seconds));
    insert into nest_queue_private.entries (item_key, payload, expires_at)
      values (v_key, jsonb_build_object('id', v_id, 'fingerprint', p_args->>'fingerprint'),
                v_now + make_interval(secs => v_ttl)),
             (v_daily_key, to_jsonb(coalesce(v_count, 0) + 1), to_timestamp((v_window + 1) * 86400))
      on conflict (item_key) do update set payload = excluded.payload, expires_at = excluded.expires_at;
    return jsonb_build_object('status', 'created', 'job', v_job);
  end if;

  if p_action = 'update' then
    v_delta := p_args->'delta';
    if jsonb_typeof(v_delta) is distinct from 'object'
      or (v_delta - array['status','progress','file_size','storage_path','expires_at','error_code','error_stage','updated_at']) <> '{}'::jsonb
      or (v_delta ? 'status' and coalesce(v_delta->>'status', '') not in
        ('queued','downloading','processing','uploading','completed','failed','cancelled','expired')) then
      raise exception 'Invalid job mutation' using errcode = '22023';
    end if;
    -- PostgreSQL rechecks these predicates under the row lock. A late worker
    -- cannot revive a cancelled job or extend the lifetime of its record.
    update nest_queue_private.entries
      set payload = payload || v_delta || jsonb_build_object('updated_at', v_now),
          active_until = case when v_delta->>'status' in ('completed','failed','cancelled','expired')
            then null else active_until end
      where item_key = 'nest:job:' || (p_args->>'id')::uuid::text and expires_at > v_now
        and payload->>'status' not in ('failed','cancelled','expired')
        and (payload->>'status' <> 'completed' or v_delta->>'status' = 'expired')
      returning payload into v_job;
    return v_job;
  end if;

  if p_action = 'list' then
    v_owner := (p_args->>'user')::uuid;
    v_offset := coalesce((p_args->>'offset')::integer, 0);
    if v_owner is null or v_offset not between 0 and 100000 then
      raise exception 'Invalid queue page' using errcode = '22023';
    end if;
    return (select coalesce(jsonb_agg(page.payload order by page.admitted_at desc, page.item_key desc), '[]'::jsonb)
      from (select payload, admitted_at, item_key from nest_queue_private.entries
        where owner_id = v_owner and expires_at > v_now
        order by admitted_at desc, item_key desc limit 20 offset v_offset) as page);
  end if;

  if p_action = 'forget' then
    delete from nest_queue_private.entries where item_key = 'nest:job:' || (p_args->>'id')::uuid::text
      and owner_id = (p_args->>'user')::uuid;
    return 'true'::jsonb;
  end if;

  if p_action = 'sweep' then
    with stale as (
      select item_key from nest_queue_private.entries where expires_at <= v_now
      order by expires_at limit 500 for update skip locked
    )
    delete from nest_queue_private.entries e using stale where e.item_key = stale.item_key;
    get diagnostics v_count = row_count;
    return to_jsonb(v_count);
  end if;

  raise exception 'Unknown queue action' using errcode = '22023';
end;
$queue$;

revoke all on function public.nest_queue(text, jsonb) from public, anon, authenticated;
grant execute on function public.nest_queue(text, jsonb) to service_role;
notify pgrst, 'reload schema';
commit;
