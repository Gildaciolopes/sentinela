import 'reflect-metadata';
import { Logger } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { toNodeHandler } from 'better-auth/node';
import { AppModule } from './app.module.js';
import { AUTH, type Auth } from './auth/auth.js';
import { loadConfig } from './config.js';

async function bootstrap(): Promise<void> {
  const logger = new Logger('Bootstrap');
  let port: number;
  try {
    port = loadConfig().port; // fail fast before anything connects
  } catch (error) {
    logger.error(error instanceof Error ? error.message : 'Invalid configuration');
    process.exit(1);
  }
  // Better Auth parses its own request bodies, so Nest's body parser must come after its handler.
  const app = await NestFactory.create<NestExpressApplication>(AppModule, { bodyParser: false });
  app.enableShutdownHooks();
  app.setGlobalPrefix('api', { exclude: ['health'] });

  const auth = app.get<Auth>(AUTH);
  app.getHttpAdapter().getInstance().all('/api/auth/*splat', toNodeHandler(auth));
  app.useBodyParser('json', { limit: '100kb' });

  await app.listen(port, '0.0.0.0');
  logger.log(`API listening on port ${port}`);
}

void bootstrap();
