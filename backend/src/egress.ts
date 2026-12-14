import http from 'node:http';
import net from 'node:net';
import { Socket } from 'node:net';
import { mediaUrl, publicTarget } from './security';
import { requireEnabledSource } from './source-policy';

// Invocation-local loopback proxy. Every redirect, manifest child and CDN connection
// made by yt-dlp is DNS-validated and connected to its validated numeric address.
export async function guardedProxy(blockedDomains: readonly string[] = []) {
  const sockets = new Set<Socket>();
  const server = http.createServer(async (request, response) => {
    try {
      const url = mediaUrl(request.url || '');
      if (url.protocol !== 'http:' || !['GET', 'HEAD', 'POST'].includes(request.method || '')) throw new Error();
      requireEnabledSource(url.hostname, blockedDomains);
      const target = await publicTarget(url.hostname);
      const { host: _host, connection: _connection, 'proxy-authorization': _auth, 'proxy-connection': _proxy, ...headers } = request.headers;
      const upstream = http.request({ host: target.address, family: target.family, port: 80,
        method: request.method, path: url.pathname + url.search, headers: { ...headers, host: url.host, connection: 'close' }, timeout: 20000 }, res => {
        response.writeHead(res.statusCode || 502, res.headers); res.pipe(response);
      });
      upstream.on('socket', socket => { sockets.add(socket); socket.on('close', () => sockets.delete(socket)); });
      upstream.on('timeout', () => upstream.destroy());
      upstream.on('error', () => { if (!response.headersSent) response.writeHead(502); response.end(); });
      response.on('close', () => upstream.destroy());
      request.pipe(upstream);
    } catch (error) {
      response.writeHead(403, { Connection: 'close', 'X-Youtubedown-Egress-Error': error instanceof Error && error.message === 'SOURCE_DISABLED' ? 'SOURCE_DISABLED' : 'TARGET_REJECTED' });
      response.end();
    }
  });
  server.on('connection', socket => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => socket.destroy());
  });
  server.on('connect', async (request, client, head) => {
    try {
      if (!/^(?:\[[0-9a-f:]+\]|[a-z0-9.-]+):443$/i.test(request.url || '')) throw new Error();
      const url = mediaUrl(`https://${request.url}`);
      requireEnabledSource(url.hostname, blockedDomains);
      const target = await publicTarget(url.hostname);
      if (client.destroyed) return;
      const remote = net.connect({ host: target.address, family: target.family, port: 443 });
      sockets.add(remote); remote.on('close', () => sockets.delete(remote));
      remote.setTimeout(30000, () => remote.destroy());
      remote.on('connect', () => {
        client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        if (head.length) remote.write(head);
        client.pipe(remote); remote.pipe(client);
      });
      remote.on('error', () => client.destroy());
      client.on('error', () => remote.destroy()); client.on('close', () => remote.destroy());
      remote.on('close', () => client.destroy());
    } catch (error) {
      const reason = error instanceof Error && error.message === 'SOURCE_DISABLED' ? 'SOURCE_DISABLED' : 'TARGET_REJECTED';
      client.end(`HTTP/1.1 403 Forbidden\r\nX-Youtubedown-Egress-Error: ${reason}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
    }
  });
  server.requestTimeout = 30000;
  server.headersTimeout = 15000;
  server.on('clientError', (_error, socket) => socket.destroy());
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  const address = server.address() as net.AddressInfo;
  return { url: `http://127.0.0.1:${address.port}`, close: async () => {
    for (const socket of sockets) socket.destroy();
    await new Promise<void>(resolve => server.close(() => resolve()));
  } };
}
