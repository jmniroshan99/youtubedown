import type { Session } from "@supabase/supabase-js";
import { isLoopback } from "./apiConfig";

export function localDevelopmentEnabled(development: boolean, configured: string | undefined, hostname: string) {
  return development && configured === "true" && isLoopback(hostname);
}

export const localDevelopment = localDevelopmentEnabled(
  import.meta.env.DEV,
  import.meta.env.VITE_LOCAL_DEVELOPMENT,
  window.location.hostname,
);
const storageKey = "youtubedown-local-guest-v1";
let session: Session | null = null;
let pending: Promise<Session> | null = null;
const listeners = new Set<(session: Session | null) => void>();

function validSession(value: unknown): value is Session {
  if (!value || typeof value !== "object") return false;
  const data = value as Partial<Session>;
  return typeof data.access_token === "string" && data.access_token.length >= 24 &&
    typeof data.expires_at === "number" && data.expires_at > Date.now() / 1000 + 5 &&
    typeof data.user?.id === "string" && /^[0-9a-f-]{36}$/i.test(data.user.id) &&
    data.user.aud === "local" && data.user.role === "local_guest" &&
    data.user.is_anonymous === true && data.user.app_metadata?.local_development === true;
}

export function getLocalSession(): Session | null {
  if (!localDevelopment) return null;
  if (validSession(session)) return session;
  session = null;
  try {
    const saved: unknown = JSON.parse(sessionStorage.getItem(storageKey) || "null");
    if (validSession(saved)) session = saved;
    else sessionStorage.removeItem(storageKey);
  } catch { /* Keep guest access available when browser storage is restricted. */ }
  return session;
}

export function subscribeLocalSession(listener: (session: Session | null) => void) {
  listeners.add(listener);
  queueMicrotask(() => { if (listeners.has(listener)) listener(getLocalSession()); });
  return () => { listeners.delete(listener); };
}

export function ensureLocalSession(): Promise<Session> {
  if (!localDevelopment) return Promise.reject(new Error("Local guest access is unavailable on this site."));
  const current = getLocalSession();
  if (current) return Promise.resolve(current);
  if (pending) return pending;
  pending = (async () => {
    const response = await fetch("/backend/api/local/session", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: "{}", cache: "no-store", credentials: "same-origin",
      signal: AbortSignal.timeout(12000),
    }).catch(() => { throw new Error("Cannot start the local workspace. Start the local NestJS backend and try again."); });
    const data: unknown = await response.json().catch(() => null);
    if (!response.ok || !response.headers.get("content-type")?.includes("application/json") || !validSession(data))
      throw new Error("The local backend did not create a valid guest session. Check that local development is enabled on the server.");
    session = data;
    try { sessionStorage.setItem(storageKey, JSON.stringify(data)); } catch { /* Memory-only session is still usable. */ }
    for (const listener of listeners) listener(data);
    return data;
  })().finally(() => { pending = null; });
  return pending;
}
