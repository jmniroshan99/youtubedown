import { queryOptions, useQuery } from "@tanstack/react-query";
import { api, apiBase, checkApiBase } from "./lib";
import { privateKey } from "./queryClient";

export type Profile = { id: string; display_name: string };
export type Preferences = {
  user_id: string;
  theme: "light" | "dark";
  language: "en" | "si";
};
export type PreferencesPatch = Partial<Pick<Preferences, "theme" | "language">>;

export const healthOptions = queryOptions({
  queryKey: ["health"],
  queryFn: async ({ signal }) => {
    if (checkApiBase(apiBase)) return { status: "not_configured" };
    const response = await fetch(apiBase + "/health", {
      signal: AbortSignal.any([signal, AbortSignal.timeout(12_000)]),
      cache: "no-store",
    });
    const data = await response.json().catch(() => null);
    if (
      !response.headers.get("content-type")?.includes("application/json") ||
      !data ||
      typeof data.status !== "string" ||
      (data.status === "ready" && !response.ok)
    )
      return { status: "invalid_response" };
    return { status: data.status as string };
  },
  staleTime: 60_000,
  refetchInterval: 60_000,
  refetchIntervalInBackground: false,
  retry: false,
});
export function useServiceHealth() {
  return useQuery(healthOptions);
}
export function useServiceReady() {
  const health = useQuery({
    ...healthOptions,
    select: (data) => data.status === "ready",
    notifyOnChangeProps: ["data", "isError"],
  });
  return !health.isError && (health.data ?? false);
}
export function settingsOptions(userId: string) {
  return queryOptions({
    queryKey: privateKey(userId, "settings"),
    staleTime: 5 * 60_000,
    queryFn: ({ signal }) => api<Preferences>("/api/me/settings", { signal }),
  });
}
export function profileOptions(userId: string) {
  return queryOptions({
    queryKey: privateKey(userId, "profile"),
    staleTime: 5 * 60_000,
    queryFn: ({ signal }) => api<Profile>("/api/me/profile", { signal }),
  });
}

export function updateProfile(displayName: string, signal?: AbortSignal) {
  return api<Profile>("/api/me/profile", {
    method: "PATCH", body: JSON.stringify({ display_name: displayName }), signal,
  });
}

export function updateSettings(patch: PreferencesPatch, signal?: AbortSignal) {
  // Ownership and timestamps are assigned by NestJS. Only editable preferences
  // belong in the browser's request, including when the local workspace is used.
  const body = {
    ...(patch.theme !== undefined ? { theme: patch.theme } : {}),
    ...(patch.language !== undefined ? { language: patch.language } : {}),
  };
  return api<Preferences>("/api/me/settings", { method: "PATCH", body: JSON.stringify(body), signal });
}
