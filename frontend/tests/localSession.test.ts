import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
const mocks = vi.hoisted(() => ({ createClient: vi.fn() }));
vi.mock("@supabase/supabase-js", () => ({ createClient: mocks.createClient }));

const localGuest = () => ({
  access_token: "local-server-signed-token-" + "a".repeat(32), refresh_token: "", token_type: "bearer", expires_in: 3600,
  expires_at: Math.floor(Date.now() / 1000) + 3600,
  user: { id: "11111111-1111-4111-8111-111111111111", aud: "local", role: "local_guest", is_anonymous: true,
    app_metadata: { local_development: true }, user_metadata: {}, created_at: new Date().toISOString() },
});
const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { "Content-Type": "application/json" } });
beforeEach(() => {
  vi.resetModules();
  vi.stubEnv("DEV", true);
  vi.stubEnv("VITE_LOCAL_DEVELOPMENT", "true");
  vi.stubEnv("VITE_SUPABASE_URL", "https://unavailable.supabase.co");
  vi.stubEnv("VITE_SUPABASE_PUBLISHABLE_KEY", "public-key");
  vi.stubEnv("VITE_API_BASE_URL", "https://remote-api.example.test");
  sessionStorage.clear();
  mocks.createClient.mockReset();
  vi.stubGlobal("fetch", vi.fn().mockImplementation(async () => json(localGuest())));
});
afterEach(() => { sessionStorage.clear(); vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

describe("explicit local guest sessions", () => {
  it("requires development, the explicit flag, and a loopback frontend", async () => {
    const { localDevelopmentEnabled } = await import("../src/localSession");
    expect(localDevelopmentEnabled(true, "true", "127.0.0.1")).toBe(true);
    expect(localDevelopmentEnabled(true, "true", "localhost")).toBe(true);
    expect(localDevelopmentEnabled(false, "true", "localhost")).toBe(false);
    expect(localDevelopmentEnabled(true, undefined, "localhost")).toBe(false);
    expect(localDevelopmentEnabled(true, "false", "localhost")).toBe(false);
    expect(localDevelopmentEnabled(true, "true", "site.netlify.app")).toBe(false);
  });
  it("obtains one real local token and reuses only its separate browser-session record", async () => {
    const { ensureLocalSession, getLocalSession, subscribeLocalSession } = await import("../src/localSession");
    const changed = vi.fn(); const unsubscribe = subscribeLocalSession(changed);
    const first = ensureLocalSession(), second = ensureLocalSession();
    expect(first).toBe(second);
    const session = await first;
    expect(fetch).toHaveBeenCalledExactlyOnceWith("/backend/api/local/session", expect.objectContaining({ method: "POST", cache: "no-store", credentials: "same-origin" }));
    expect(getLocalSession()?.access_token).toBe(session.access_token);
    expect(changed).toHaveBeenLastCalledWith(session);
    unsubscribe();
    vi.resetModules();
    const reload = await import("../src/localSession");
    expect((await reload.ensureLocalSession()).access_token).toBe(session.access_token);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(localStorage.length).toBe(0);
  });
  it("sends local tokens only through the same-origin API and never initializes cloud auth", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(json(localGuest())).mockResolvedValueOnce(json([]));
    const { ensureGuestSession } = await import("../src/guestSession");
    const captcha = vi.fn(); await ensureGuestSession(captcha);
    const { api, apiBase, supabase, configurationError } = await import("../src/lib");
    expect(apiBase).toBe("/backend"); expect(supabase).toBeNull(); expect(configurationError).toBe("");
    expect(mocks.createClient).not.toHaveBeenCalled(); expect(captcha).not.toHaveBeenCalled();
    await api("/api/providers");
    expect(fetch).toHaveBeenLastCalledWith("/backend/api/providers", expect.objectContaining({ headers: expect.objectContaining({ Authorization: expect.stringMatching(/^Bearer local-server-signed-token-/) }) }));
  });
  it("does not invent sessions when the server is unavailable or returns an ordinary account", async () => {
    const { ensureLocalSession, getLocalSession } = await import("../src/localSession");
    vi.mocked(fetch).mockResolvedValueOnce(json({ error: { code: "LOCAL_DISABLED" } }, 404));
    await expect(ensureLocalSession()).rejects.toThrow("did not create a valid guest session");
    expect(getLocalSession()).toBeNull();
    const invalid = localGuest(); invalid.user.is_anonymous = false;
    vi.mocked(fetch).mockResolvedValueOnce(json(invalid));
    await expect(ensureLocalSession()).rejects.toThrow("did not create a valid guest session");
    expect(getLocalSession()).toBeNull();
    expect(sessionStorage.length).toBe(0);
  });
  it("rejects expired cached sessions and cannot call local session endpoints in production", async () => {
    const expired = localGuest(); expired.expires_at = Math.floor(Date.now() / 1000) - 5;
    sessionStorage.setItem("youtubedown-local-guest-v1", JSON.stringify(expired));
    const { getLocalSession } = await import("../src/localSession");
    expect(getLocalSession()).toBeNull(); expect(sessionStorage.length).toBe(0);
    vi.stubEnv("DEV", false); vi.resetModules();
    const production = await import("../src/localSession");
    await expect(production.ensureLocalSession()).rejects.toThrow("unavailable on this site");
    expect(fetch).not.toHaveBeenCalled();
  });
});
