// Rebuild the watch link from a single video ID. Never forward the user's
// original query string, tracking parameters, playlist or fragment.
export function youtubeWatchUrl(value: string) {
  let url: URL;
  try { url = new URL(value); } catch { return; }
  if (!["https:", "http:"].includes(url.protocol) || url.port || url.username || url.password) return;

  const host = url.hostname;
  let id: string | undefined;
  if (host === "youtu.be" || host === "www.youtu.be") {
    id = /^\/([\w-]{11})\/?$/.exec(url.pathname)?.[1];
  } else if (["youtube.com", "www.youtube.com", "m.youtube.com", "music.youtube.com"].includes(host)) {
    if (url.pathname === "/watch") {
      const ids = url.searchParams.getAll("v");
      if (ids.length === 1 && /^[\w-]{11}$/.test(ids[0])) id = ids[0];
    } else {
      id = /^\/(?:shorts|live|embed)\/([\w-]{11})\/?$/.exec(url.pathname)?.[1];
    }
  } else if (host === "www.youtube-nocookie.com" || host === "youtube-nocookie.com") {
    id = /^\/embed\/([\w-]{11})\/?$/.exec(url.pathname)?.[1];
  }
  if (id) return "https://www.youtube.com/watch?v=" + id;
}
