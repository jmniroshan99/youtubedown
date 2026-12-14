# Start here — NestJS backend

Both the frontend and backend can deploy on Netlify. Local testing runs directly in Node.js.

1. Install Node.js 24.
2. In VS Code's terminal, run `npm run setup` from this project folder. Setup preserves existing environment files and prepares media tools.
3. Run `npm run dev` or double-click `start.bat`. Open `http://127.0.0.1:5173`.

This command enables a clearly labelled local guest workspace. Real video analysis/downloads run on this PC with signed local sessions, memory-only temporary jobs, and prepared files under `backend/.local-data/storage`. Supabase, Upstash, Docker and Netlify sign-in are unnecessary for this local mode. Keep the terminal open; stop with Ctrl+C. Use the terminal command for the complete app instead of running an individual source file with Code Runner.

NestJS runs on port 8000 with a Vite proxy. Cleanup runs every ten minutes and at startup. Jobs reset when the backend restarts. Prepared files expire and are excluded from Git. Local mode permits guest use only and refuses to run in production or Netlify.

For cloud integration testing, configure the active Supabase URL/server key in `backend/.env`, matching public values in `frontend/.env.local`, Upstash REST URL/token and a worker secret of at least 32 characters. Run `npm run preflight` and then `npm run dev:cloud`. The hosted-service preflight is separate from ordinary local guest testing.

For a new Supabase project, apply the existing migration once. Do not rerun it over an existing installation. Enable anonymous sign-ins for guests; configure optional email/social providers and exact frontend callback/reset URLs in Supabase Auth.

For hosting, follow [the Netlify guide](docs/NETLIFY_GITHUB_DEPLOY.md). Set server secrets in Functions, public `VITE_` variables in Build, and deploy using the root `netlify.toml`. No PC tunnel or separate API server is required.

The account must support background functions. Processing is capped at 12 minutes and output at 100 MB. After deployment require `/backend/health` to return JSON `status: "ready"`, then verify a real analysis/download and scheduled cleanup.
