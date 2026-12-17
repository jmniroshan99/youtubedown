import { expect, it } from "vitest";
import { youtubeWatchUrl } from "../src/youtube";

it.each([
  "https://youtu.be/Wu27X7KkJ_4?si=tracking",
  "https://www.youtube.com/watch?list=album&v=Wu27X7KkJ_4&t=40",
  "https://m.youtube.com/shorts/Wu27X7KkJ_4#fragment",
  "https://youtube.com/live/Wu27X7KkJ_4/",
  "https://www.youtube-nocookie.com/embed/Wu27X7KkJ_4",
])("keeps just the YouTube video ID from %s", (value) => {
  expect(youtubeWatchUrl(value)).toBe("https://www.youtube.com/watch?v=Wu27X7KkJ_4");
});

it.each([
  "https://youtube.com.invalid/watch?v=Wu27X7KkJ_4",
  "https://user@youtu.be/Wu27X7KkJ_4",
  "https://youtu.be:8080/Wu27X7KkJ_4",
  "https://youtube.com/watch?v=Wu27X7KkJ_4&v=YE7VzlLtp-4",
  "https://youtube.com/watch?v=Wu27X7KkJ_4%2Fprivate",
  "https://youtube.com/playlist?list=Wu27X7KkJ_4",
  "https://youtu.be/Wu27X7KkJ_4/more",
  "https://youtube.com/redirect?q=https://example.com",
  "ftp://youtu.be/Wu27X7KkJ_4",
  "invalid",
])("does not create a YouTube destination for %s", (value) => {
  expect(youtubeWatchUrl(value)).toBeUndefined();
});
