# Netlify + GitHub — NestJS

This guide replaces the former frontend-only deployment. Netlify runs the NestJS API, background media worker and scheduled cleanup. Supabase supplies Auth, PostgreSQL and private files; NestJS accesses application tables with the server key. The hosted queue uses PostgreSQL by default.

## Configure

1. Connect the repository and retain its root `netlify.toml`. Remove old dashboard base/build/publish overrides.
2. Confirm base `backend`, publish `../frontend/dist`, and functions `netlify/functions` relative to the base. Node.js 24 is configured. Netlify installs backend dependencies; the build installs frontend dependencies, prepares Linux binaries, compiles NestJS and builds Vite.
3. Set **Build** variables: `VITE_SUPABASE_URL`, `VITE_SUPABASE_PUBLISHABLE_KEY`, and `VITE_API_BASE_URL=/backend`. Remove the old tunnel API URL. An empty API value also uses `/backend`.
4. Set **Functions** variables: `SUPABASE_URL`, `SUPABASE_SECRET_KEY`, `WORKER_SECRET`, and `ALLOWED_ORIGINS=https://YOUR-SITE.netlify.app`. Origins must be exact; separate multiple domains with commas.
5. Generate `WORKER_SECRET`: `node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"`. Use at least 32 characters. Never expose server keys in `VITE_` values.
6. Media setup records Netlify's build-time deployment URL in the public media manifest, so the API invokes the worker from the same deployment, including previews and rollbacks. `SITE_URL` is an optional HTTPS origin fallback, followed by Netlify's runtime `URL`. Do not use the old API tunnel.
7. Install [the queue function](../supabase/migrations/20261216000200_nestjs_queue.sql) in the Supabase SQL Editor before the new build. Follow the [database upgrade steps](DATABASE_INTEGRATION.md#hosted-project-upgrade). Deploy the matching frontend and backend together and apply the additive access migration in the same release window. Require functions `api`, `media-background` and scheduled `cleanup`. Check build logs for media setup and compilation.

Keep the Supabase `downloads` bucket private. Enable anonymous sign-ins for guests. For a fresh project, run the migrations in order. On existing projects apply only missing NestJS migrations, including the permissions and queue SQL files. Do not reset the database or rerun the initial migration on an existing project. The additive migration preserves rows and Auth accounts while revoking browser-role table access, so earlier frontend builds must not remain active after it is applied. Set Supabase Auth's Site URL and exact `/auth/callback` and `/reset-password` URLs to the frontend.

Run `npm run preflight` locally before copying the server settings to Netlify. This reads `backend/.env`, verifies Supabase DNS/table/private Storage access, checks the worker secret, and checks the selected queue. Credentials are not printed. An unresolved Supabase hostname needs the active project's URL and matching keys in both backend and frontend configuration.

Leave `QUEUE_BACKEND` unset or use `supabase` for the PostgreSQL queue. Existing Upstash variables are ignored in this mode. To keep a working Redis queue instead, set `QUEUE_BACKEND=redis`, `UPSTASH_REDIS_REST_URL` and `UPSTASH_REDIS_REST_TOKEN` for all functions. Finish active jobs before switching. Existing jobs and quota counters do not move between queue backends. The API never switches stores during an outage.

Your Netlify account must support background functions. See [background functions](https://docs.netlify.com/build/functions/background-functions/) and [limits](https://docs.netlify.com/build/functions/configuration/).

## Runtime

The [Netlify build filter](https://docs.netlify.com/build/configure-builds/ignore-builds/) runs from `backend`. The rule in `netlify.toml` checks that directory, `../frontend` and `../netlify.toml` so a frontend-only change also deploys. A first build or a rebuild of the same commit still runs.

The browser calls `/backend/api/...` with a Supabase bearer token. A redirect before the SPA fallback routes these requests to NestJS, which verifies identities and validates bodies. Supabase's browser SDK still handles sign-in and session refresh. Profile/settings reads and writes use `GET`/`PATCH /api/me/profile` and `/api/me/settings`; the server derives the owner from the verified token rather than accepting a user ID in the body. Provider operations also go through NestJS. Application table credentials never reach the browser.

Analysis/download requests store temporary, owner-scoped state and await acceptance of an HMAC-signed background invocation. The worker verifies its signature, claims the job and runs yt-dlp through a proxy that rejects private destinations and pins DNS answers. Media subprocesses receive no application credentials.

The worker uploads to private Supabase Storage. The browser polls the job and requests an owner-verified signed URL. Large video responses never pass through the API.

Cleanup scans opaque filenames with hard-expiry timestamps, independently of job JSON. It runs every ten minutes on the published production deploy. Preview files in the shared bucket are reclaimed by that production sweep.

Hosted application data stays in Supabase PostgreSQL. The local `database.sqlite` adapter is restricted to explicit PC development mode and is never used as Netlify persistence. Profiles and preferences are persistent; media jobs expire from the selected queue.

## Limits and verification

Defaults: output 100 MB, duration 30 minutes, processing 720 seconds, analysis 150 seconds. Netlify permits background execution up to 15 minutes. Only known source durations are accepted. Slow/large sources can exceed these budgets; use smaller formats or another worker host. DRM, playlists, live streams, private addresses and nonstandard ports are rejected. Sources may block data-center IPs.

Signed URLs last five minutes. Logical availability defaults to 30 minutes. Physical deletion follows hard expiry, including one hour of transfer grace, and the next sweep. Do not make the bucket public or delete files immediately after signing.

If a guest can start analysis but gets `SOURCE_AUTH_REQUIRED`, the video provider has requested sign-in or verification from the worker. A source may behave differently on a local machine and on Netlify. Test a public direct MP4 link to check the download pipeline independently. Signing in to the app does not authenticate the worker with the video provider.

1. Open `/backend/health`; require JSON `status: "ready"`. HTML means routing is wrong. Health checks configuration, the queue, the profile/settings/provider tables and the media build manifest; it does not prove a source download succeeds.
2. Start a guest session, save a display name/theme in Settings, refresh, and confirm the values are retained. Confirm the browser uses the NestJS profile/settings routes rather than Supabase table requests.
3. Analyze a short public video. Require actual formats. Select a smaller format and Download. Confirm a completed job and successful signed Storage download.
4. Check profile/settings and file owner isolation, admin-only provider edits, cancellation and scheduled cleanup logs.
5. Confirm files disappear after hard expiry and jobs are not written as permanent download history.

`not_configured`: check Functions environment scopes. `queue_schema_missing` means the Supabase queue migration is missing. For `queue_unavailable`, check database access and run `npm run preflight`. For `redis_unavailable`, check the deployed version and the optional Redis configuration. `database_schema_missing`: apply the required schema migrations. `database_auth_failed`: verify the matching server key and its table grants. `database_unavailable`: check Supabase availability and connectivity. `media_not_installed`: inspect media setup in the build. `WORKER_UNAVAILABLE`: check background-function availability, deployment URL variables and the shared secret. Queued tasks that never run eventually report timeout.
