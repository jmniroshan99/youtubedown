import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createElement } from "react";
import { MemoryRouter } from "react-router-dom";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";

const { getSession, from, useApp } = vi.hoisted(() => ({ getSession: vi.fn(), from: vi.fn(), useApp: vi.fn() }));
vi.mock("@supabase/supabase-js", () => ({ createClient: () => ({ auth: { getSession }, from }) }));
vi.mock("../src/context", () => ({ useApp }));
const owner = "11111111-1111-4111-8111-111111111111";
const clients: QueryClient[] = [];
function client() {
  const value = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  clients.push(value); return value;
}
const response = (value: unknown) => new Response(JSON.stringify(value), { headers: { "Content-Type": "application/json" } });
beforeEach(() => {
  vi.resetModules();
  vi.clearAllMocks();
  vi.stubEnv("VITE_LOCAL_DEVELOPMENT", "false");
  vi.stubEnv("VITE_SUPABASE_URL", "https://test.supabase.co");
  vi.stubEnv("VITE_SUPABASE_PUBLISHABLE_KEY", "public-test-key");
  vi.stubEnv("VITE_API_BASE_URL", "https://api.example.test");
  sessionStorage.clear();
  getSession.mockResolvedValue({ data: { session: { access_token: "verified-token" } } });
  from.mockImplementation(() => { throw new Error("Browser table access must not be used."); });
  useApp.mockReturnValue({ session: { user: { id: owner, email: "owner@example.test", is_anonymous: false } }, theme: "dark", setTheme: vi.fn() });
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = new URL(String(input), "http://localhost:5173").pathname;
    const patch = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : {};
    return path.endsWith("/profile")
      ? response({ id: owner, display_name: "Current name", ...patch })
      : response({ user_id: owner, theme: "dark", language: "en", ...patch });
  }));
});
afterEach(() => {
  cleanup(); clients.splice(0).forEach(value => value.clear());
  sessionStorage.clear(); vi.unstubAllGlobals(); vi.unstubAllEnvs();
});

describe("NestJS application data boundary", () => {
  it("loads profile and preferences through authenticated API routes and owner-scoped cache keys", async () => {
    const { profileOptions, settingsOptions } = await import("../src/queries");
    const query = client();
    expect(await query.fetchQuery(profileOptions(owner))).toEqual({ id: owner, display_name: "Current name" });
    expect(await query.fetchQuery(settingsOptions(owner))).toEqual({ user_id: owner, theme: "dark", language: "en" });
    expect(profileOptions(owner).queryKey).toEqual(["private", owner, "profile"]);
    expect(settingsOptions(owner).queryKey).toEqual(["private", owner, "settings"]);
    expect(fetch).toHaveBeenCalledWith("https://api.example.test/api/me/profile", expect.objectContaining({
      headers: expect.objectContaining({ Authorization: "Bearer verified-token" }), cache: "no-store",
    }));
    expect(fetch).toHaveBeenCalledWith("https://api.example.test/api/me/settings", expect.any(Object));
    expect(from).not.toHaveBeenCalled();
  });

  it("PATCHes only editable profile and preference fields, leaving ownership and timestamps to the API", async () => {
    const { updateProfile, updateSettings } = await import("../src/queries");
    await updateProfile("Updated name");
    await updateSettings({ theme: "light", user_id: "another-owner", updated_at: "client-time" } as unknown as Parameters<typeof updateSettings>[0]);
    const calls = vi.mocked(fetch).mock.calls;
    expect(calls[0][0]).toBe("https://api.example.test/api/me/profile");
    expect(calls[0][1]?.method).toBe("PATCH");
    expect(JSON.parse(String(calls[0][1]?.body))).toEqual({ display_name: "Updated name" });
    expect(calls[1][0]).toBe("https://api.example.test/api/me/settings");
    expect(calls[1][1]?.method).toBe("PATCH");
    expect(JSON.parse(String(calls[1][1]?.body))).toEqual({ theme: "light" });
    expect(from).not.toHaveBeenCalled();
  });

  it("cancels profile/settings fetches when their private query is cancelled", async () => {
    let requestSignal: AbortSignal | null | undefined;
    vi.mocked(fetch).mockImplementation((_url, init) => {
      requestSignal = init?.signal;
      return new Promise((_resolve, reject) => init?.signal?.addEventListener("abort", () => reject(new DOMException("Cancelled", "AbortError")), { once: true }));
    });
    const { settingsOptions } = await import("../src/queries");
    const query = client(), options = settingsOptions(owner);
    const pending = query.fetchQuery(options).catch(error => error);
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledOnce());
    await query.cancelQueries({ queryKey: options.queryKey }); await pending;
    expect(requestSignal?.aborted).toBe(true);
    expect(query.getQueryData(options.queryKey)).toBeUndefined();
  });

  it("uses the same real account-data routes for signed local guest sessions", async () => {
    vi.stubEnv("VITE_LOCAL_DEVELOPMENT", "true");
    sessionStorage.setItem("youtubedown-local-guest-v1", JSON.stringify({ access_token: "local." + "x".repeat(40),
      refresh_token: "", token_type: "bearer", expires_at: Math.floor(Date.now() / 1000) + 3600,
      user: { id: owner, aud: "local", role: "local_guest", is_anonymous: true, app_metadata: { local_development: true } } }));
    const { profileOptions, updateSettings } = await import("../src/queries");
    await client().fetchQuery(profileOptions(owner)); await updateSettings({ theme: "light" });
    expect(fetch).toHaveBeenCalledWith("/backend/api/me/profile", expect.any(Object));
    expect(fetch).toHaveBeenCalledWith("/backend/api/me/settings", expect.objectContaining({ method: "PATCH" }));
    expect(getSession).not.toHaveBeenCalled(); expect(from).not.toHaveBeenCalled();
  });

  it("saves the preferences form through NestJS without browser database writes", async () => {
    const { default: SettingsPage } = await import("../src/pages/SettingsPage");
    render(createElement(QueryClientProvider, { client: client() }, createElement(MemoryRouter, {}, createElement(SettingsPage))));
    const field = await screen.findByLabelText("Display name");
    await waitFor(() => expect((field as HTMLInputElement).value).toBe("Current name"));
    fireEvent.change(field, { target: { value: "New profile name" } });
    fireEvent.click(screen.getByRole("button", { name: "Save preferences" }));
    await screen.findByText("Preferences saved.");
    const patches = vi.mocked(fetch).mock.calls.filter(([, init]) => init?.method === "PATCH");
    expect(patches).toHaveLength(2);
    expect(patches.map(([url, init]) => [new URL(String(url)).pathname, JSON.parse(String(init?.body))])).toEqual([
      ["/api/me/profile", { display_name: "New profile name" }], ["/api/me/settings", { theme: "dark" }],
    ]);
    expect(from).not.toHaveBeenCalled();
  });
});
