import { Global, Module } from '@nestjs/common';
import { CONFIG, loadConfig } from './config.js';
import { HealthModule } from './health/health.module.js';

@Global()
@Module({
  providers: [{ provide: CONFIG, useFactory: () => loadConfig() }],
  exports: [CONFIG],
})
class ConfigModule {}

@Module({ imports: [ConfigModule, HealthModule] })
export class AppModule {}
