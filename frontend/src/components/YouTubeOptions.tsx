import { ArrowUpRight, Download, Play } from "lucide-react";
import { youtubeWatchUrl } from "../youtube";

export function YouTubeOptions({ url, code }: { url: string; code?: string }) {
  if (code !== "SOURCE_AUTH_REQUIRED" && code !== "SOURCE_ACCESS_DENIED") return null;
  const watch = youtubeWatchUrl(url);
  if (!watch) return null;

  return (
    <aside className="youtube-options" aria-label="YouTube download options">
      <a href="https://studio.youtube.com/" target="_blank" rel="noopener noreferrer">
        <span className="icon-tile small"><Download size={17} /></span>
        <span>
          <strong>Open YouTube Studio</strong>
          <small>For your own uploads, choose Content → video menu → Download to save an MP4.</small>
        </span>
        <ArrowUpRight size={17} />
      </a>
      <a href={watch} target="_blank" rel="noopener noreferrer">
        <span className="icon-tile small"><Play size={17} /></span>
        <span>
          <strong>Open on YouTube</strong>
          <small>With Premium, use Download below the video for offline viewing when available.</small>
        </span>
        <ArrowUpRight size={17} />
      </a>
    </aside>
  );
}
