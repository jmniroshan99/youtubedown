import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { resolve, dirname, join } from 'node:path';
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { parseEnv } from 'node:util';
import { randomBytes } from 'node:crypto';
import { getCACertificates, rootCertificates } from 'node:tls';
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const backend = join(root, 'backend');
const saved = parseEnv(await readFile(join(backend, '.env'), 'utf8').catch(() => ''));
const local = !process.argv.includes('--cloud') && (process.env.LOCAL_DEVELOPMENT ?? saved.LOCAL_DEVELOPMENT) !== 'false';
// Pass the parsed .env only to NestJS. Using Node's --env-file with watch
// mode on Windows also watches its parent, including local SQLite writes.
const backendEnvironment = { ...saved, ...process.env, LOCAL_DEVELOPMENT: String(local), NODE_ENV: 'development' };
const directory = resolve(process.env.LOCAL_DATA_DIR || saved.LOCAL_DATA_DIR || join(backend, '.local-data'));
await mkdir(directory, { recursive: true, mode: 0o700 });
// Both local and cloud-backed development run media tools on this PC.
const trustPath = join(directory, 'trusted-ca.pem');
const certificates = [...new Set([...rootCertificates, ...getCACertificates('system')])];
await writeFile(trustPath, certificates.join('\n') + '\n', { mode: 0o600 });
backendEnvironment.SSL_CERT_FILE = process.env.SSL_CERT_FILE || saved.SSL_CERT_FILE || trustPath;
backendEnvironment.NODE_EXTRA_CA_CERTS = process.env.NODE_EXTRA_CA_CERTS || saved.NODE_EXTRA_CA_CERTS || trustPath;
if (local) {
  let secret = process.env.WORKER_SECRET || saved.WORKER_SECRET || '';
  if (secret.length < 32 || secret.startsWith('replace-')) {
    const secretPath = join(directory, 'worker-secret');
    try { secret = await readFile(secretPath, 'utf8'); }
    catch { secret = randomBytes(32).toString('hex'); await writeFile(secretPath, secret, { flag: 'wx', mode: 0o600 }); }
  }
  backendEnvironment.WORKER_SECRET = secret;
  backendEnvironment.LOCAL_DATA_DIR = directory;
  console.log('Local guest workspace: temporary jobs and files stay on this PC. Cloud account sign-in is disabled in this mode.');
}
const children = [];
function launch(script, args, cwd = root, env = process.env) {
  const child = spawn(process.execPath, [script, ...args], { cwd, env, stdio: 'inherit', windowsHide: true });
  children.push(child);
  return child;
}
const backendRequire = createRequire(join(backend, 'package.json'));
const frontendRequire = createRequire(join(root, 'frontend/package.json'));
const tsc = backendRequire.resolve('typescript/bin/tsc');
// Reuse the first build so watch mode doesn't emit every file again while
// NestJS is starting. A clean dist also clears this development-only cache.
const compileArgs = ['-p', join(backend, 'tsconfig.json'), '--incremental',
  '--tsBuildInfoFile', join(backend, 'dist', '.dev.tsbuildinfo')];
const build = launch(tsc, compileArgs);
const code = await new Promise(resolve => build.on('exit', resolve));
if (code !== 0) process.exit(Number(code) || 1);
launch(tsc, [...compileArgs, '--watch', '--preserveWatchOutput']);
// On Windows, watching every imported dependency can interrupt active local
// downloads when files under node_modules receive change notifications.
const watch = process.platform === 'win32' ? '--watch-path=dist' : '--watch';
launch(watch, ['dist/main.js'], backend, backendEnvironment);
if (!process.argv.includes('--backend-only')) {
  const vite = join(dirname(frontendRequire.resolve('vite/package.json')), 'bin/vite.js');
  launch(vite, ['--host', '127.0.0.1'], join(root, 'frontend'), {
    ...process.env, VITE_LOCAL_DEVELOPMENT: String(local), ...(local ? { VITE_API_BASE_URL: '/backend' } : {}),
  });
}
function stop() {
  for (const child of children) {
    if (child.exitCode !== null || !child.pid) continue;
    if (process.platform === 'win32') spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' }).on('error', () => child.kill());
    else child.kill();
  }
}
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => { stop(); process.exit(); });
process.on('exit', stop);
