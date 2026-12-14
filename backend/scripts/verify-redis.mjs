import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
const execute = promisify(execFile);
const root = fileURLToPath(new URL('../', import.meta.url));
const name = 'youtubedown-nest-test-' + randomUUID();
let started = false;
try {
  await execute('docker', ['run', '--rm', '--detach', '--name', name, 'redis:7.4-alpine', 'redis-server', '--appendonly', 'no'], { windowsHide: true });
  started = true;
  for (let attempt = 0; attempt < 20; attempt++) {
    try { await execute('docker', ['exec', name, 'redis-cli', 'ping'], { windowsHide: true }); break; }
    catch (error) { if (attempt === 19) throw error; await new Promise(resolve => setTimeout(resolve, 100)); }
  }
  const child = spawn(process.execPath, ['--test', 'integration/redis.test.cjs'], {
    cwd: root, env: { ...process.env, REDIS_TEST_CONTAINER: name }, stdio: 'inherit', windowsHide: true,
  });
  process.exitCode = await new Promise((resolve, reject) => { child.once('error', reject); child.once('exit', code => resolve(code ?? 1)); });
} finally {
  // Remove only the uniquely named disposable container created by this run.
  if (started) await execute('docker', ['rm', '--force', name], { windowsHide: true });
}
