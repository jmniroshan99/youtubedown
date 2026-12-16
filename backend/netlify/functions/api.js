const serverless = require('serverless-http');
const { EventEmitter } = require('node:events');
const { createApp } = require('../../dist/bootstrap');

function prepareRequest(request) {
  if (!Buffer.isBuffer(request.body)) return;
  // serverless-http exposes the decoded bytes both as a Buffer and as a stream.
  // Its socket stub looks closed to Express, which then skips the JSON parser.
  // Keep the normal parser and its size limit, including socket events on errors.
  request.socket = Object.assign(new EventEmitter(), request.socket, { readable: true });
  request.headers['content-length'] = String(request.body.length);
  request.body = undefined;
}

let handler;
exports.handler = async (event, context) => {
  // Keep one Nest application per warm instance; do not bind a TCP listener.
  handler ??= createApp().then(app => serverless(app.getHttpAdapter().getInstance(), { request: prepareRequest }))
    .catch(error => { handler = undefined; throw error; });
  context.callbackWaitsForEmptyEventLoop = false;
  const path = (event.requestPath || event.rawPath || event.path || '/')
    .replace(/^\/\.netlify\/functions\/api(?=\/|$)/, '')
    .replace(/^\/backend(?=\/|$)/, '') || '/';
  return (await handler)({ ...event, path, requestPath: path, rawPath: path }, context);
};
