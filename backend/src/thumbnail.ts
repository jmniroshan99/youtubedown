import http from 'node:http';
import https from 'node:https';
import { mediaUrl, publicTarget } from './security';
import { fail } from './errors';

export async function thumbnail(source: string) {
  let current = source;
  const deadline = Date.now() + 10000;
  for (let redirects = 0; redirects < 5; redirects++) {
    const url = mediaUrl(current), target = await publicTarget(url.hostname);
    const result = await new Promise<{ location?: string; body: Buffer; mime: string }>((resolve, reject) => {
      const request = (url.protocol === 'https:' ? https : http).request({
        hostname: target.address, port: url.protocol === 'https:' ? 443 : 80,
        servername: url.hostname, path: url.pathname + url.search, headers: { Host: url.host },
        signal: AbortSignal.timeout(Math.max(1, deadline - Date.now())),
      }, response => {
        if ([301, 302, 303, 307, 308].includes(response.statusCode || 0) && response.headers.location) {
          response.resume(); resolve({ location: response.headers.location, body: Buffer.alloc(0), mime: '' }); return;
        }
        const mime = (response.headers['content-type'] || '').split(';')[0];
        if (response.statusCode !== 200 || !['image/jpeg', 'image/png', 'image/webp'].includes(mime)) {
          response.destroy(); reject(new Error('NO_THUMBNAIL')); return;
        }
        const chunks: Buffer[] = []; let size = 0;
        response.on('data', (chunk: Buffer) => {
          size += chunk.length;
          if (size > 2 * 1024 ** 2) { response.destroy(new Error('THUMBNAIL_TOO_LARGE')); return; }
          chunks.push(chunk);
        });
        response.on('error', reject);
        response.on('end', () => resolve({ body: Buffer.concat(chunks), mime }));
      });
      request.on('error', reject); request.end();
    });
    if (result.location) { current = new URL(result.location, url).href; continue; }
    return result;
  }
  fail(404, 'NO_THUMBNAIL', 'Thumbnail is unavailable.');
}
