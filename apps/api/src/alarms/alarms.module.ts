import { Module } from '@nestjs/common';
import { AlarmBus } from '../alerts/alarm-bus.js';
import { AckLinksController } from './ack-links.controller.js';
import { AckLinksService } from './ack-links.service.js';
import { AlarmsController } from './alarms.controller.js';
import { AlarmsService } from './alarms.service.js';

@Module({
  controllers: [AlarmsController, AckLinksController],
  providers: [AlarmsService, AckLinksService, AlarmBus],
})
export class AlarmsModule {}
