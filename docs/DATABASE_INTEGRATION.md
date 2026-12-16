# NestJS database integration

NestJS handles all application table reads and writes. Hosted Supabase Auth remains responsible for browser sign-in, anonymous sessions, password actions and session refresh. The browser sends its bearer token to NestJS; the server verifies it before selecting the owner or checking administrator permissions. The Supabase server key stays in the backend.

## Local persistence

`npm run dev` automatically creates `backend/.local-data/database.sqlite` using Node.js 24's SQLite support. It stores profiles, user preferences and the provider registry. Changes survive backend restarts. `LOCAL_DATA_DIR` can select a different local data directory; local data is excluded from Git. No Supabase or Upstash credentials are required for this mode.

Each signed local guest session has its own profile and preferences. Keep the same browser workspace to access them; clearing its session creates a different identity. Local provider entries are seeded into SQLite, but provider edits require a hosted administrator account and are unavailable to the local guest.

Persistent settings do not make downloads permanent. Local jobs remain process memory and disappear on backend restart. Prepared files remain under `.local-data/storage` until their bounded expiry and cleanup. Hosted jobs expire in the shared PostgreSQL queue by default. Neither adapter adds permanent download-history records or stores media bytes in database tables.

SQLite is available only in explicit local development mode. Production and Netlify use the hosted PostgreSQL adapter; a function's filesystem is not the application database.

## API contract

The Vite proxy and Netlify rewrite expose the routes below under `/backend`. Requests use a verified local or hosted bearer token. The API derives `id`/`user_id` from that token; clients must not submit owner IDs or timestamps.

| Route | Request fields | Response |
|---|---|---|
| `GET /api/me/profile` | None | `{ id, display_name }` |
| `PATCH /api/me/profile` | `display_name`, at most 100 characters | `{ id, display_name }` |
| `GET /api/me/settings` | None | `{ user_id, theme, language }` |
| `PATCH /api/me/settings` | Optional `theme`: `dark`/`light`; optional `language`: `en`/`si` | `{ user_id, theme, language }` |

Settings patches preserve fields that were not supplied. Missing saved records return an empty display name, dark theme and English language. The Settings page uses these endpoints for permanent, hosted guest and local guest sessions. Provider reads and administrator writes also use the existing NestJS provider endpoints. The frontend does not call Supabase's table API.

## Hosted project upgrade

Keep the existing Supabase project and its accounts. Both NestJS migrations are additive and can be rerun safely.

1. For a **new** project only, apply `supabase/migrations/20261102052707_videoflow_initial.sql` once to create the schema and private storage setup. Skip this step for an existing installation.
2. Install [the queue migration](../supabase/migrations/20261216000200_nestjs_queue.sql) before switching to the default PostgreSQL queue. In the Supabase SQL Editor, paste the entire file into a new query and run it. It creates `nest_queue_private.entries` and one server-only RPC. It does not modify previous download tables.
3. Deploy the matching frontend and NestJS backend together. Set the backend's `SUPABASE_URL` and `SUPABASE_SECRET_KEY` to the same active project used by frontend Auth. Keep the server key in Netlify's Functions environment, never a `VITE_` variable.
4. Apply `supabase/migrations/20261216000100_nestjs_data_access.sql` to **both new and existing projects** in the same release window. It retains existing rows, RLS policies and Auth accounts while revoking application-table privileges from `public`, `anon` and `authenticated`, and granting the required server-role operations. Earlier frontend builds that directly access tables must be replaced before those privileges are revoked; reload existing browser tabs after release.
5. Require `/backend/health` to return `status: "ready"`. Test profile/settings saves and reads, verify another identity cannot read or change them, and verify administrator-only provider edits. Confirm the browser sends table operations through NestJS. Then complete the [hosted download and cleanup checks](NETLIFY_GITHUB_DEPLOY.md#limits-and-verification).

Use the normal migration process for your Supabase project to record the applied migration. Do not reapply the initial schema, delete existing tables, disable RLS or make the storage bucket public to resolve an upgrade error. Existing legacy download rows are preserved; new jobs do not write to them.

Health reports `database_schema_missing` for missing required tables/columns, `database_auth_failed` for rejected server database credentials/grants, or `database_unavailable` for other database failures. A successful local test does not establish hosted connectivity or deployment success.

## Temporary queue

NestJS calls `public.nest_queue` with the server key. Browser roles have no schema access or function execution rights. PostgreSQL transactions protect reservations, rate counters and worker claims across Netlify invocations. Analysis results expire after 15 minutes and job metadata after 48 hours. Reads ignore expired rows immediately. Scheduled cleanup deletes up to 500 expired rows per run. The private Storage sweep uses independent file expiry timestamps.

When `/backend/health` reports `queue_schema_missing`, apply the queue migration to the project identified by `SUPABASE_URL`. Run `npm run preflight` to check the same function using the configured server credentials. The ping reads the queue and checks table privileges without creating any jobs.
