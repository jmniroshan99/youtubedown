import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import assert from 'node:assert/strict';
const bin = fileURLToPath(new URL('../bin/', import.meta.url));
const suffix = process.platform === 'win32' ? '.exe' : '';
const directory = mkdtempSync(join(tmpdir(), 'nest-media-verify-'));
const execute = (name, args) => execFileSync(join(bin, name + suffix), args, { timeout: 30000, windowsHide: true, encoding: 'utf8' });
try {
  execute('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=0.3', join(directory, 'source.wav')]);
  // File URLs are enabled only for this generated offline fixture, never in the worker.
  const output = execute('yt-dlp', ['--ignore-config', '--no-plugin-dirs', '--no-cache-dir', '--no-warnings', '--no-progress',
    '--no-check-formats', '--enable-file-urls', '--ffmpeg-location', bin, '--extract-audio', '--audio-format', 'mp3',
    '--postprocessor-args', 'ffmpeg_i:-protocol_whitelist file,pipe', '--postprocessor-args', 'ffmpeg_o:-threads 1',
    '--output', join(directory, 'media.%(ext)s'), '--print', 'after_move:filepath', '--', pathToFileURL(join(directory, 'source.wav')).href]);
  const result = join(directory, 'media.mp3');
  assert.equal(output.trim(), result);
  assert.ok(statSync(result).size > 100);
  console.log(`Offline yt-dlp/FFmpeg conversion passed (${process.platform}/${process.arch}).`);
} finally { rmSync(directory, { recursive: true, force: true }); }
