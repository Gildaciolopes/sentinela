import { Module } from '@nestjs/common';
import { AiController } from './ai.controller.js';
import { AiService } from './ai.service.js';
import { AiQueueProducer } from './queue.js';

/** API side of the AI feature: reads and the question queue. The model is never called here. */
@Module({
  controllers: [AiController],
  providers: [AiService, AiQueueProducer],
  exports: [AiQueueProducer],
})
export class AiModule {}
