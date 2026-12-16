import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { PGlite } from '@electric-sql/pglite';
const database = new PGlite();
try {
  await database.exec(`CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role BYPASSRLS;
    CREATE SCHEMA auth; CREATE TABLE auth.users(id uuid PRIMARY KEY);
    CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $$ SELECT nullif(current_setting('request.jwt.claim.sub',true),'')::uuid $$;
    GRANT USAGE ON SCHEMA auth TO authenticated, service_role;
    CREATE SCHEMA storage; CREATE TABLE storage.buckets(id text PRIMARY KEY,name text,public boolean,file_size_limit bigint);
    CREATE PUBLICATION supabase_realtime;`);
  await database.exec(await readFile(new URL('../supabase/migrations/20261102052707_videoflow_initial.sql', import.meta.url), 'utf8'));
  const owner = '11111111-1111-4111-8111-111111111111';
  await database.exec(`INSERT INTO auth.users(id) VALUES('${owner}'); INSERT INTO public.profiles(id,display_name) VALUES('${owner}','Keep existing data');
    SET ROLE authenticated; SELECT set_config('request.jwt.claim.sub','${owner}',false);`);
  assert.equal((await database.query('SELECT display_name FROM public.profiles')).rows[0].display_name, 'Keep existing data');
  await database.exec('RESET ROLE');
  // PUBLIC membership must not leave a second route to the legacy usage table.
  await database.exec('GRANT SELECT ON public.user_daily_usage TO PUBLIC');
  const migration = await readFile(new URL('../supabase/migrations/20261216000100_nestjs_data_access.sql', import.meta.url), 'utf8');
  await database.exec(migration); await database.exec(migration);
  for (const role of ['anon', 'authenticated']) {
    await database.exec('SET ROLE ' + role);
    for (const table of ['profiles','user_settings','video_providers','download_jobs','download_job_events','user_daily_usage']) {
      await assert.rejects(database.exec('SELECT * FROM public.' + table), /permission denied/);
    }
    await assert.rejects(database.exec(`INSERT INTO public.user_settings(user_id,theme) VALUES('${owner}','light')`), /permission denied/);
    await database.exec('RESET ROLE');
  }
  await database.exec(`SET ROLE service_role; INSERT INTO public.user_settings(user_id,theme) VALUES('${owner}','light');
    UPDATE public.profiles SET display_name='NestJS managed' WHERE id='${owner}';`);
  assert.equal((await database.query('SELECT display_name FROM public.profiles')).rows[0].display_name, 'NestJS managed');
  assert.equal((await database.query('SELECT theme FROM public.user_settings')).rows[0].theme, 'light');
  assert.ok((await database.query('SELECT id FROM public.video_providers')).rows.length > 0);
  console.log('PASS additive migration preserves records, blocks browser table access and keeps NestJS server-role CRUD');
} finally { await database.close(); }
