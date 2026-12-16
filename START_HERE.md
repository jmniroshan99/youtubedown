# Start here — NestJS backend

Both the frontend and backend can deploy on Netlify. Local testing runs directly in Node.js.

1. Install Node.js 24.
2. In VS Code's terminal, run `npm run setup` from this project folder. Setup preserves existing environment files and prepares media tools.
3. Run `npm run dev` or double-click `start.bat`. Open `http://127.0.0.1:5173`.

This command enables a clearly labelled local guest workspace. Real video analysis/downloads run on this PC with signed local sessions, memory-only temporary jobs, and prepared files under `backend/.local-data/storage`. NestJS automatically creates `backend/.local-data/database.sqlite` for persistent profiles, preferences and provider settings. Supabase, Upstash, Docker and Netlify sign-in are unnecessary for this local mode. Keep the terminal open; stop with Ctrl+C. Use the terminal command for the complete app instead of running an individual source file with Code Runner.

NestJS runs on port 8000 with a Vite proxy. Settings saves use `/api/me/profile` and `/api/me/settings`, with the owner taken from the verified session. Profile and preference changes survive a backend restart for the same guest workspace. Cleanup runs every ten minutes and at startup. Jobs reset when the backend restarts, and no permanent download history is written. Prepared files expire. Local data is excluded from Git. Local mode permits guest use only and refuses to run in production or Netlify.

For cloud integration testing, configure the active Supabase URL/server key in `backend/.env`, matching public values in `frontend/.env.local`, and a worker secret of at least 32 characters. Run `npm run preflight` and then `npm run dev:cloud`. The hosted-service preflight is separate from ordinary local guest testing.

For a new Supabase project, apply the SQL files in `supabase/migrations` in order. For an existing project, skip the initial schema. If the NestJS permissions file has already been applied, run only [the queue migration](supabase/migrations/20261216000200_nestjs_queue.sql) in the Supabase SQL Editor before deploying the new build. The default hosted queue uses Supabase and needs no Redis credentials. Supabase Auth still manages hosted sessions, while NestJS uses its server key for all application tables. Enable anonymous sign-ins for guests; configure optional email/social providers and exact frontend callback/reset URLs in Supabase Auth. See [database integration](docs/DATABASE_INTEGRATION.md) for details.

For hosting, follow [the Netlify guide](docs/NETLIFY_GITHUB_DEPLOY.md). Set server secrets in Functions, public `VITE_` variables in Build, and deploy using the root `netlify.toml`. No PC tunnel or separate API server is required.

The account must support background functions. Processing is capped at 12 minutes and output at 100 MB. After deployment require `/backend/health` to return JSON `status: "ready"`, then verify a real analysis/download and scheduled cleanup.
