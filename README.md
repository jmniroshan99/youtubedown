# youtubedown — NestJS + Netlify

The frontend and NestJS backend deploy together on Netlify. The API runs as a serverless function; analysis and downloads run in an authenticated background function. Supabase supplies Auth, PostgreSQL and private file storage. NestJS owns application table access using its server key; the browser uses Supabase only for authentication. The default queue uses the same Supabase PostgreSQL project for expiring jobs, quotas, idempotency keys and worker claims. Upstash Redis is optional.

Follow [START_HERE.md](START_HERE.md) for local setup or [Netlify deployment](docs/NETLIFY_GITHUB_DEPLOY.md) for hosting.

## Local setup

Use Node.js 24. Docker and a separate Python installation are no longer required.

1. Run `npm run setup` to install locked dependencies and prepare yt-dlp, FFmpeg and FFprobe.
2. Run `npm run dev` in the repository's terminal. Open `http://127.0.0.1:5173`. The frontend proxies `/backend` to NestJS on port 8000.

The default development command opens a local guest workspace. NestJS stores profiles, preferences and the provider registry in `backend/.local-data/database.sqlite`, so they survive backend restarts. Signed guest sessions identify each workspace. Jobs use temporary process memory, and actual prepared files live in `backend/.local-data/storage`. Supabase and Upstash credentials are unnecessary for this mode. Jobs reset when the backend restarts; files keep their bounded expiry. The page labels local testing, and account sign-in is disabled. The server binds to loopback and refuses local-development mode in production or Netlify.

Profile and preference reads/writes use the same `GET`/`PATCH /api/me/profile` and `/api/me/settings` routes locally and when hosted. NestJS verifies the session, derives the owner and validates editable fields. See [database integration](docs/DATABASE_INTEGRATION.md) for persistence, API contracts and upgrade steps. This does not add permanent download history.

To test the cloud services locally, configure `backend/.env` and `frontend/.env.local`, run `npm run preflight`, then `npm run dev:cloud`. Preserve existing Supabase values when upgrading. `preflight` checks hosted service configuration; it does not block the local guest workspace.

Windows users can run `setup.bat` then `start.bat`. Stop with Ctrl+C in that terminal.
Restart the development server after changing `backend/.env`. On Windows the launcher watches compiled backend code so writes to the local database can finish without restarting NestJS.

## Netlify variables

Use the root `netlify.toml`: base `backend`, publish `../frontend/dist`, functions `netlify/functions` relative to the base. Remove old frontend-only dashboard overrides and tunnel API addresses.

| Variable | Scope / purpose |
|---|---|
| `VITE_SUPABASE_URL` | Build: Supabase project URL |
| `VITE_SUPABASE_PUBLISHABLE_KEY` | Build: public Supabase key |
| `VITE_API_BASE_URL` | Build: `/backend`, defaulted in Netlify config |
| `SUPABASE_URL` | Functions: same project URL |
| `SUPABASE_SECRET_KEY` | Functions: Supabase secret or service-role key |
| `QUEUE_BACKEND` | Defaults to `supabase`. Set `redis` only to opt into Upstash with both REST credentials. |
| `WORKER_SECRET` | Functions: random secret, at least 32 characters |
| `ALLOWED_ORIGINS` | Functions: exact frontend origin(s), comma separated |

Never prefix server secrets with `VITE_`. Enable anonymous sign-ins for guests. Keep the `downloads` bucket private. For a fresh project, apply all SQL files in `supabase/migrations` in order. Existing projects should add any missing NestJS migrations, including [the queue function](supabase/migrations/20261216000200_nestjs_queue.sql), without reapplying the initial schema. See [migration instructions](docs/DATABASE_INTEGRATION.md#hosted-project-upgrade).

Netlify deploys `api`, `media-background` and `cleanup`. The API redirect precedes the SPA fallback. Cleanup runs every ten minutes on the published production deployment.

## Processing limits

Netlify background functions allow up to 15 minutes. This runtime caps processing at 12 minutes, output at 100 MB, and source duration at 30 minutes by default. Only known durations are accepted. Larger/longer jobs require another worker host.

Files upload from the worker to private Supabase Storage. The API returns owner-verified five-minute signed URLs; video bytes never pass through Netlify API responses. Logical file availability defaults to 30 minutes. Physical cleanup follows a hard expiry encoded in the opaque filename, including signed-link and transfer grace, then the next sweep. Metadata expires after two days; analyses after 15 minutes.

Source login requirements, DRM, regional restrictions and data-center IP blocking can prevent extraction. Hosting successfully does not guarantee every source is downloadable.

## Layout and checks

- `backend/src`: NestJS API, verified auth, SQLite/PostgreSQL database service, queue adapters, media services and cleanup.
- `backend/netlify/functions`: API adapter, signed worker and scheduled cleanup.
- `backend/scripts/prepare-media.mjs`: platform-specific binaries and checksum verification.
- `frontend`: existing React interface and same-origin API client.
- `supabase/migrations`: initial schema, RLS, private storage and the server-only permissions and queue migrations.
- `legacy`: archived Python/Celery/Docker implementation.

The migration does not reset Supabase data. Keep the same active project to retain existing accounts. Switching queue backends starts a fresh queue. Finish active downloads before switching. Older infrastructure guides describe the archived version unless explicitly updated for NestJS.

Run `npm run build`, `npm test`, and `npm run lint --prefix frontend`. See [verification](docs/NESTJS_VERIFICATION.md) for coverage and hosted checks still required.

Optional checks with Docker Desktop: `npm run test:redis` verifies real Redis reservations and lifecycle transitions in an isolated disposable container; `npm run verify:linux` builds and tests the backend with the Lambda Node.js 24 Linux runtime. Docker is a verification tool here, not a production dependency.
