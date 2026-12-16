import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Check, LoaderCircle } from "lucide-react";
import { useState, type FormEvent } from "react";
import { Link } from "react-router-dom";
import { Busy, Notice } from "../components/feedback";
import { Button } from "../components/ui/button";
import { useApp } from "../context";
import { errorMessage } from "../lib";

import { Heading } from "../components/feedback";
import { profileOptions, settingsOptions, updateProfile, updateSettings } from "../queries";
import { localDevelopment } from "../localSession";
export default function SettingsPage() {
  const { session, theme, setTheme } = useApp();
  const [name, setName] = useState<string | null>(null);
  const permanent = !!session && !session.user.is_anonymous;
  const userId = session?.user.id || "";
  const query = useQueryClient();
  const profile = useQuery({ ...profileOptions(userId), enabled: !!userId });
  const displayName = name ?? profile.data?.display_name ?? "";
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  async function save(event: FormEvent) {
    event.preventDefault();
    if (!session) return;
    setBusy(true);
    setError("");
    setMessage("");
    try {
      await Promise.all([
        updateProfile(displayName),
        updateSettings({ theme }),
      ]);
      await Promise.all([
        query.invalidateQueries({ queryKey: profileOptions(userId).queryKey }),
        query.invalidateQueries({ queryKey: settingsOptions(userId).queryKey }),
      ]);
      setMessage("Preferences saved.");
    } catch (exc) {
      setError(errorMessage(exc));
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="standard-page narrow">
      <Heading
        eyebrow={"MAKE YOURSELF AT HOME"}
        title={"Your preferences"}
        description={"A workspace that feels right for you."}
      />
      <form className="panel settings-panel form-stack" onSubmit={save}>
        <h2>{"Appearance"}</h2>
        <label>
          {"Theme"}
          <select
            value={theme}
            onChange={(e) => setTheme(e.target.value as "dark" | "light")}
          >
            <option value="dark">{"Dark"}</option>
            <option value="light">{"Light"}</option>
          </select>
        </label>
        {session ? (
          <>
            <h2>{permanent ? "Account" : localDevelopment ? "Local profile" : "Guest profile"}</h2>
            {!permanent && <p className="muted">{localDevelopment
              ? "Preferences are saved in the local database for this workspace."
              : "Preferences belong to your current guest workspace."}</p>}
            {profile.isPending && <Busy />}
            {profile.isError && (
              <Notice kind="error">
                Could not load your profile.{" "}
                <button type="button" onClick={() => void profile.refetch()}>
                  Retry
                </button>
              </Notice>
            )}
            <label>
              {"Display name"}
              <input
                maxLength={100}
                value={displayName}
                onChange={(e) => setName(e.target.value)}
              />
            </label>
            {permanent && <label>
              {"Email"}
              <input readOnly value={session.user.email || ""} />
            </label>}
            <Button disabled={busy || profile.isPending || profile.isError}>
              {busy ? (
                <LoaderCircle className="spin" size={16} />
              ) : (
                <Check size={16} />
              )}
              {"Save preferences"}
            </Button>
            {permanent && <Link className="small-link" to="/forgot-password">
              {"Change password"}
            </Link>}
          </>
        ) : (
          <Notice>
            {
              localDevelopment ? "Your display preferences are saved on this device for local testing." : "Your display preferences are saved on this device. Sign in to sync them."
            }{" "}
            {!localDevelopment && <Link to="/login">{"Sign in"}</Link>}
          </Notice>
        )}
        {message && <Notice kind="success">{message}</Notice>}
        {error && <Notice kind="error">{error}</Notice>}
      </form>
    </div>
  );
}
