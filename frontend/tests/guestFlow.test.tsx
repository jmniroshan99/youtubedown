import type { Session } from "@supabase/supabase-js";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
const state = vi.hoisted(() => ({
  session: null as Session | null,
  listener: null as null | ((event: string, session: Session | null) => void),
  signIn: vi.fn(),
}));
vi.mock("@supabase/supabase-js", () => ({
  createClient: () => ({
    auth: {
      getSession: async () => ({
        data: { session: state.session },
        error: null,
      }),
      signInAnonymously: state.signIn,
      onAuthStateChange: (fn: typeof state.listener) => {
        state.listener = fn;
        fn?.("INITIAL_SESSION", state.session);
        return { data: { subscription: { unsubscribe: vi.fn() } } };
      },
    },
  }),
}));
vi.mock("../src/queries", async (importOriginal) => ({
  ...await importOriginal<typeof import("../src/queries")>(),
  settingsOptions: (id: string) => ({
    queryKey: ["private", id, "settings"],
    queryFn: async () => null,
  }),
}));
vi.hoisted(() => {
  vi.stubEnv("VITE_SUPABASE_URL", "https://test.supabase.co");
  vi.stubEnv("VITE_SUPABASE_PUBLISHABLE_KEY", "test-publishable");
  vi.stubEnv("VITE_API_BASE_URL", "https://api.example.test");
});
import { AppProvider, useApp } from "../src/context";
import { createQueryClient, privateKey } from "../src/queryClient";
import { useServiceReady } from "../src/queries";
import Home from "../src/pages/Home";
const session = {
  user: { id: "guest-a", is_anonymous: true },
  access_token: "guest-token",
} as Session;
function Pages() {
  const { workspaceEpoch } = useApp();
  return (
    <Routes key={workspaceEpoch}>
      <Route path="/" element={<Home serviceReady />} />
      <Route path="/downloads" element={<h1>Downloads route</h1>} />
    </Routes>
  );
}
beforeEach(() => {
  state.session = null;
  localStorage.clear();
  state.signIn.mockReset().mockImplementation(async () => {
    state.session = session;
    state.listener?.("SIGNED_IN", session);
    return { data: { session }, error: null };
  });
  vi.stubEnv("VITE_TURNSTILE_SITE_KEY", "");
  vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
  Object.defineProperty(document, "hidden", { configurable: true, value: false });
  vi.stubGlobal(
    "fetch",
    vi.fn(
      async (url: string) =>
        new Response(
          JSON.stringify(
            url.endsWith("/api/analyze")
              ? { analysis_id: "analysis-1" }
              : url.endsWith("/api/downloads")
                ? { id: "job-1", status: "completed", title: "Permitted fixture", selected_format: "MP4", created_at: new Date().toISOString() }
                : url.endsWith("/file")
                  ? { url: "https://storage.example.test/video?download=youtubedown%20-%20Permitted%20fixture.mp4", filename: "youtubedown - Permitted fixture.mp4" }
                  : {
                    status: "completed",
                    title: "Permitted fixture",
                    platform: "Fixture",
                    duration: 1,
                    formats: [
                      { id: "v", label: "720p · MP4", kind: "video", ext: "mp4", has_audio: true, height: 720 },
                      { id: "a", label: "MP3 · 192 kbps", kind: "audio", ext: "mp3" },
                    ],
                  },
          ),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
    ),
  );
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});
function HealthAwareHome() {
  return <Home serviceReady={useServiceReady()} />;
}

it("shows YouTube options only after a source challenge and clears them on a new link", async () => {
  const query = createQueryClient();
  const normalFetch = vi.mocked(fetch).getMockImplementation()!;
  vi.mocked(fetch).mockImplementation(async (url, init) =>
    String(url).endsWith("/api/analyze/analysis-1")
      ? Response.json({ status: "failed", error_code: "SOURCE_AUTH_REQUIRED" })
      : normalFetch(url, init));
  render(
    <QueryClientProvider client={query}>
      <AppProvider><MemoryRouter><Pages /></MemoryRouter></AppProvider>
    </QueryClientProvider>,
  );
  const input = screen.getByLabelText("Video URL");
  fireEvent.paste(input, { clipboardData: { getData: () => "https://youtu.be/Wu27X7KkJ_4?si=sample" } });
  const watch = await screen.findByRole("link", { name: /Open on YouTube/ }, { timeout: 2500 });
  expect(watch.getAttribute("href")).toBe("https://www.youtube.com/watch?v=Wu27X7KkJ_4");
  expect(watch.getAttribute("rel")).toContain("noreferrer");
  expect(screen.getByRole("link", { name: /Open YouTube Studio/ }).getAttribute("href")).toBe("https://studio.youtube.com/");
  expect(HTMLAnchorElement.prototype.click).not.toHaveBeenCalled();
  expect(vi.mocked(fetch).mock.calls.some(([url]) => String(url).endsWith("/api/downloads"))).toBe(false);
  fireEvent.change(input, { target: { value: "" } });
  expect(screen.queryByLabelText("YouTube download options")).toBeNull();
  query.clear();
});

it("keeps a pasted link while offline, then checks only the latest link after Check connection succeeds", async () => {
  const query = createQueryClient();
  const health = (status: string) => new Response(JSON.stringify({ status }), {
    status: status === "ready" ? 200 : 503, headers: { "Content-Type": "application/json" },
  });
  let finishCheck!: (response: Response) => void;
  vi.mocked(fetch).mockReturnValueOnce(new Promise((resolve) => { finishCheck = resolve; }));
  render(
    <QueryClientProvider client={query}>
      <AppProvider>
        <MemoryRouter>
          <HealthAwareHome />
        </MemoryRouter>
      </AppProvider>
    </QueryClientProvider>,
  );
  const input = screen.getByLabelText("Video URL");
  fireEvent.paste(input, { clipboardData: { getData: () => "https://example.com/first" } });
  expect(screen.getByRole("button", { name: "Analyze link" })).toHaveProperty("disabled", true);
  expect(screen.getByText("Checking service")).toBeTruthy();
  await act(async () => finishCheck(health("redis_unavailable")));
  await screen.findByText("Download service unavailable");
  const latest = "https://youtu.be/Wu27X7KkJ_4?si=sample";
  fireEvent.paste(input, { clipboardData: { getData: () => latest } });
  fireEvent.submit(input.closest("form")!);
  await new Promise((resolve) => setTimeout(resolve, 700));
  expect(state.signIn).not.toHaveBeenCalled();
  expect(fetch).toHaveBeenCalledOnce();
  expect(screen.queryByRole("alert")).toBeNull();
  expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
  expect(input).toHaveProperty("value", latest);
  vi.mocked(fetch).mockResolvedValueOnce(health("ready"));
  fireEvent.click(screen.getByRole("button", { name: "Check connection" }));
  await screen.findByText("Permitted fixture", {}, { timeout: 2500 });
  expect(screen.queryByText("Download service unavailable")).toBeNull();
  expect(state.signIn).toHaveBeenCalledOnce();
  const starts = vi.mocked(fetch).mock.calls.filter(([url]) => String(url).endsWith("/api/analyze"));
  expect(starts).toHaveLength(1);
  expect(JSON.parse(String(starts[0][1]?.body))).toEqual({ url: latest });
  expect(vi.mocked(fetch).mock.calls.some(([url]) => String(url).endsWith("/api/downloads"))).toBe(false);
  query.clear();
});

it("paste checks formats with one guest, waits for Video/Audio selection, then explicitly downloads", async () => {
  const query = createQueryClient();
  render(
    <QueryClientProvider client={query}>
      <AppProvider>
        <MemoryRouter>
          <Pages />
        </MemoryRouter>
      </AppProvider>
    </QueryClientProvider>,
  );
  fireEvent.paste(screen.getByLabelText("Video URL"), {
    clipboardData: { getData: () => "https://example.com/fixture.mp4" },
  });
  await screen.findByText("Permitted fixture", {}, { timeout: 2500 });
  expect(state.signIn).toHaveBeenCalledOnce();
  expect(screen.getByLabelText("Video URL")).toHaveProperty(
    "value",
    "https://example.com/fixture.mp4",
  );
  const start = vi
    .mocked(fetch)
    .mock.calls.filter(([url]) => String(url).endsWith("/api/analyze"));
  expect(start).toHaveLength(1);
  expect(start[0][1]?.headers).toMatchObject({
    Authorization: "Bearer guest-token",
  });
  expect(vi.mocked(fetch).mock.calls.filter(([url]) => String(url).endsWith("/api/downloads"))).toHaveLength(0);
  expect(HTMLAnchorElement.prototype.click).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Audio", exact: true }));
  expect(screen.queryByRole("option", { name: /720p/ })).toBeNull();
  expect(screen.getByLabelText("Audio format and quality")).toHaveProperty("value", "a");
  expect(vi.mocked(fetch).mock.calls.filter(([url]) => String(url).endsWith("/api/downloads"))).toHaveLength(0);
  fireEvent.click(screen.getByRole("button", { name: "Download audio", exact: true }));
  await screen.findByRole("button", { name: "Save file" });
  const created = vi.mocked(fetch).mock.calls.find(([url]) => String(url).endsWith("/api/downloads"))!;
  expect(JSON.parse(String(created[1]?.body)).format_id).toBe("a");
  await waitFor(() => expect(HTMLAnchorElement.prototype.click).toHaveBeenCalledOnce());
  expect(vi.mocked(fetch).mock.calls.filter(([url]) => String(url).endsWith("/api/downloads"))).toHaveLength(1);
  query.clear();
});
it("switching from guest to an account clears guest queries and route state", async () => {
  state.session = session;
  const query = createQueryClient();
  render(
    <QueryClientProvider client={query}>
      <AppProvider>
        <MemoryRouter>
          <Pages />
        </MemoryRouter>
      </AppProvider>
    </QueryClientProvider>,
  );
  query.setQueryData(privateKey("guest-a", "jobs"), [
    { title: "Private guest title" },
  ]);
  fireEvent.change(screen.getByLabelText("Video URL"), {
    target: { value: "https://example.com/private-guest-url" },
  });
  await act(async () => {
    state.session = {
      ...session,
      user: { ...session.user, id: "account-b", is_anonymous: false },
    };
    state.listener?.("SIGNED_IN", state.session);
  });
  await waitFor(() =>
    expect(screen.getByLabelText("Video URL")).toHaveProperty("value", ""),
  );
  expect(query.getQueryData(privateKey("guest-a", "jobs"))).toBeUndefined();
  query.clear();
});
