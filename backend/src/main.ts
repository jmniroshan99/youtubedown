import { createApp } from './bootstrap';
import { Dispatch } from './dispatch.service';
import { Media } from './media.service';
import { Cleanup } from './cleanup.service';
import { Config } from './config';

async function main() {
  const app = await createApp();
  app.get(Dispatch).localHandler = task => app.get(Media).execute(task);
  if (app.get(Config).localDevelopment) await app.get(Cleanup).run();
  const cleanup = setInterval(() => app.get(Cleanup).run().catch(() => console.error('Temporary-file cleanup failed')), 600000);
  cleanup.unref();
  app.enableShutdownHooks();
  await app.listen(Number(process.env.PORT || 8000), '127.0.0.1');
  console.log('NestJS API: http://127.0.0.1:' + (process.env.PORT || 8000));
}
main().catch(() => { console.error('Unable to start the NestJS API. Check backend configuration.'); process.exitCode = 1; });
