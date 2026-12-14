require('reflect-metadata');
const { NestFactory } = require('@nestjs/core');
const { AppModule } = require('../../dist/app.module');
const { Cleanup } = require('../../dist/cleanup.service');
const { Config } = require('../../dist/config');
let application;
exports.handler = async () => {
  application ??= NestFactory.createApplicationContext(AppModule, { logger: ['error', 'warn'] }).catch(error => { application = undefined; throw error; });
  const app = await application;
  if (!app.get(Config).configured) return { statusCode: 503 };
  await app.get(Cleanup).run();
  return { statusCode: 200 };
};
