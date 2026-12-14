const serverless = require('serverless-http');
const { createApp } = require('../../dist/bootstrap');

let handler;
exports.handler = async (event, context) => {
  // Keep one Nest application per warm instance; do not bind a TCP listener.
  handler ??= createApp().then(app => serverless(app.getHttpAdapter().getInstance())).catch(error => { handler = undefined; throw error; });
  context.callbackWaitsForEmptyEventLoop = false;
  const path = (event.requestPath || event.rawPath || event.path || '/')
    .replace(/^\/\.netlify\/functions\/api(?=\/|$)/, '')
    .replace(/^\/backend(?=\/|$)/, '') || '/';
  return (await handler)({ ...event, path, requestPath: path, rawPath: path }, context);
};
