import 'reflect-metadata';
import { Logger } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { AppModule } from './app.module.js';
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
  const app = await NestFactory.create(AppModule);
  app.enableShutdownHooks();
  await app.listen(port, '0.0.0.0');
  logger.log(`API listening on port ${port}`);
}

void bootstrap();
