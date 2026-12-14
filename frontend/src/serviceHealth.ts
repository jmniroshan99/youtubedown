export function serviceMessage(status: string, local: boolean) {
  const messages: Record<string, string> = {
    checking: "Checking the download service…",
    ready: "The download service is ready.",
    not_configured: local
      ? "Backend setup is incomplete. Run npm run preflight to check Supabase, Redis and the worker secret, then run start.bat. Keep server credentials out of VITE variables."
      : "The download service has not been configured. Please contact the site owner.",
    gateway_unavailable: "The frontend cannot reach the NestJS API. Check the backend configuration.",
    redis_unavailable:
      "The download queue is offline. The server needs its Redis service running.",
    database_unavailable:
      "The server cannot reach its database. Check the Supabase project and the backend egress connection.",
    database_auth_failed:
      "Supabase rejected the server's database access. Check the server secret key and database permissions.",
    database_schema_missing:
      "The youtubedown database tables are missing. Complete the first-time database setup in START_HERE.md.",
    worker_unavailable:
      "The media worker is unavailable. Check Netlify background functions and the worker secret.",
    media_not_installed:
      "The media tools are missing. Run npm run media:setup --prefix backend locally, or check the Netlify build log.",
    invalid_response:
      "The configured API address did not return a valid health response. Check that it points to the backend, not the frontend website.",
    backend_unreachable: local
      ? "The NestJS backend is not responding. Run start.bat or npm run dev and check backend/.env."
      : "The download backend is not responding. Please try again shortly.",
    unreachable: local
      ? "Cannot connect to the NestJS backend. Run npm run dev and check backend/.env."
      : "Cannot connect to the download service. The server may be offline or its HTTPS/CORS configuration may need attention.",
  };
  return (
    messages[status] ??
    "The download service is unavailable. Check the connection again shortly."
  );
}
