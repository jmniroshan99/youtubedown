import { spawn } from 'node:child_process';

// yt-dlp and FFmpeg never receive application credentials or user-controlled shell text.
export async function runMedia(binary: string, args: string[], cwd: string, signal: AbortSignal, outputLimit = 8 * 1024 ** 2) {
  signal.throwIfAborted();
  const env: NodeJS.ProcessEnv = {};
  for (const key of ['PATH', 'Path', 'SystemRoot', 'WINDIR', 'PATHEXT', 'SSL_CERT_FILE', 'SSL_CERT_DIR']) {
    if (process.env[key]) env[key] = process.env[key];
  }
  env.HOME = cwd; env.TMPDIR = cwd; env.TMP = cwd; env.TEMP = cwd;
  return new Promise<string>((resolve, reject) => {
    const child = spawn(binary, args, { cwd, env, shell: false, windowsHide: true, detached: process.platform !== 'win32', stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '', errors = '', failed: Error | undefined;
    const kill = () => {
      if (child.pid && process.platform !== 'win32') {
        try { process.kill(-child.pid, 'SIGKILL'); } catch { child.kill('SIGKILL'); }
      } else if (child.pid) {
        spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' }).on('error', () => child.kill());
      }
    };
    const abort = () => { failed = signal.reason instanceof Error ? signal.reason : new Error('PROCESSING_TIMEOUT'); kill(); };
    signal.addEventListener('abort', abort, { once: true });
    if (signal.aborted) abort();
    child.stdout.on('data', chunk => {
      output += chunk.toString();
      if (Buffer.byteLength(output) > outputLimit) { failed = new Error('OUTPUT_LIMIT'); kill(); }
    });
    child.stderr.on('data', chunk => { errors = (errors + chunk.toString()).slice(-16000); });
    child.once('error', error => { signal.removeEventListener('abort', abort); reject(error); });
    child.once('close', code => {
      signal.removeEventListener('abort', abort);
      if (failed) reject(failed);
      else if (code !== 0) reject(new Error(errors || 'EXTRACTION_FAILED'));
      else resolve(output);
    });
  });
}
