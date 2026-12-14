import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
const root = fileURLToPath(new URL('../', import.meta.url));
const npm = process.env.npm_execpath;
if (!npm) throw new Error('Run setup with npm run setup.');
const options = process.env.NODE_OPTIONS || '';
const env = { ...process.env, NODE_OPTIONS: options.includes('--use-system-ca') ? options : `${options} --use-system-ca`.trim() };
async function run(args) {
  const child = spawn(process.execPath, args, { cwd: root, env, stdio: 'inherit', windowsHide: true });
  const code = await new Promise((resolve, reject) => { child.once('error', reject); child.once('exit', code => resolve(code ?? 1)); });
  if (code !== 0) process.exit(code);
}
await run(['scripts/configure-env.mjs']);
await run([npm, 'ci', '--prefix', 'backend']);
await run([npm, 'ci', '--prefix', 'frontend']);
await run([npm, 'run', 'media:setup', '--prefix', 'backend']);
console.log('Setup complete. Run npm run dev for local guest testing. npm run preflight checks optional cloud-service configuration.');
