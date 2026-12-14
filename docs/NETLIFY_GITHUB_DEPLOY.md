# Netlify + GitHub — NestJS

This guide replaces the former frontend-only deployment. Netlify runs the NestJS API, background media worker and scheduled cleanup. Supabase supplies identities and private files; Upstash Redis supplies temporary operational state.

## Configure

1. Connect the repository and retain its root `netlify.toml`. Remove old dashboard base/build/publish overrides.
2. Confirm base `backend`, publish `../frontend/dist`, and functions `netlify/functions` relative to the base. Node.js 24 is configured. Netlify installs backend dependencies; the build installs frontend dependencies, prepares Linux binaries, compiles NestJS and builds Vite.
3. Set **Build** variables: `VITE_SUPABASE_URL`, `VITE_SUPABASE_PUBLISHABLE_KEY`, and `VITE_API_BASE_URL=/backend`. Remove the old tunnel API URL. An empty API value also uses `/backend`.
4. Set **Functions** variables: `SUPABASE_URL`, `SUPABASE_SECRET_KEY`, `UPSTASH_REDIS_REST_URL`, `UPSTASH_REDIS_REST_TOKEN`, `WORKER_SECRET`, and `ALLOWED_ORIGINS=https://YOUR-SITE.netlify.app`. Origins must be exact; separate multiple domains with commas.
5. Generate `WORKER_SECRET`: `node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"`. Use at least 32 characters. Never expose server keys in `VITE_` values.
6. Media setup records Netlify's build-time deployment URL in the public media manifest, so the API invokes the worker from the same deployment, including previews and rollbacks. `SITE_URL` is an optional HTTPS origin fallback, followed by Netlify's runtime `URL`. Do not use the old API tunnel.
7. Deploy. Require functions `api`, `media-background` and scheduled `cleanup`. Check build logs for media setup and compilation.

Keep the Supabase `downloads` bucket private. Enable anonymous sign-ins for guests. Apply the original SQL migration once only for a new project; upgrades need no reset. Set Supabase Auth's Site URL and exact `/auth/callback` and `/reset-password` URLs to the frontend.

Run `npm run preflight` locally before copying the server settings to Netlify. This reads `backend/.env`, verifies Supabase DNS/table/private Storage access, checks the worker secret, and sends a read-only Redis PING. Credentials are not printed. An unresolved Supabase hostname needs the active project's URL and matching keys in both backend and frontend configuration.

Your Netlify account must support background functions. See [background functions](https://docs.netlify.com/build/functions/background-functions/) and [limits](https://docs.netlify.com/build/functions/configuration/).

## Runtime

The browser calls `/backend/api/...` with a Supabase bearer token. A redirect before the SPA fallback routes these requests to NestJS, which verifies identities and validates bodies.

Analysis/download requests store owner-scoped Redis state and await acceptance of an HMAC-signed background invocation. The worker verifies its signature, claims the job and runs yt-dlp through a proxy that rejects private destinations and pins DNS answers. Media subprocesses receive no application credentials.

The worker uploads to private Supabase Storage. The browser polls the job and requests an owner-verified signed URL. Large video responses never pass through the API.

Cleanup scans opaque filenames with hard-expiry timestamps, independently of job JSON. It runs every ten minutes on the published production deploy. Preview files in the shared bucket are reclaimed by that production sweep.

## Limits and verification

Defaults: output 100 MB, duration 30 minutes, processing 720 seconds, analysis 150 seconds. Netlify permits background execution up to 15 minutes. Only known source durations are accepted. Slow/large sources can exceed these budgets; use smaller formats or another worker host. DRM, playlists, live streams, private addresses and nonstandard ports are rejected. Sources may block data-center IPs.

Signed URLs last five minutes. Logical availability defaults to 30 minutes. Physical deletion follows hard expiry, including one hour of transfer grace, and the next sweep. Do not make the bucket public or delete files immediately after signing.

1. Open `/backend/health`; require JSON `status: "ready"`. HTML means routing is wrong. Health checks configuration, Redis, the provider table and the media build manifest; it does not prove a source download succeeds.
2. Start a guest session and analyze a short public video. Require actual formats.
3. Select a smaller format and Download. Confirm a completed job and successful signed Storage download.
4. Check owner isolation, admin-only provider edits, cancellation and scheduled cleanup logs.
5. Confirm files disappear after hard expiry.

`not_configured`: check Functions environment scopes. `redis_unavailable`: verify Upstash REST credentials. `media_not_installed`: inspect media setup in the build. `WORKER_UNAVAILABLE`: check background-function availability, deployment URL variables and the shared secret. Queued tasks that never run eventually report timeout.
