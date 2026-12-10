import { Global, Module } from '@nestjs/common';
import { AiModule } from './ai/ai.module.js';
import { AlarmsModule } from './alarms/alarms.module.js';
import { AuthModule } from './auth/auth.module.js';
import { BillingModule } from './billing/billing.module.js';
import { CONFIG, loadConfig } from './config.js';
import { DbModule } from './db/db.module.js';
import { DevicesModule } from './devices/devices.module.js';
import { EmployeesModule } from './employees/employees.module.js';
import { HealthModule } from './health/health.module.js';
import { InvitationsModule } from './invitations/invitations.module.js';
import { LeadsModule } from './leads/leads.module.js';
import { MeModule } from './me/me.module.js';
import { NotificationsModule } from './notifications/notifications.module.js';
import { PlatformModule } from './platform/platform.module.js';
import { PolicyModule } from './policy/policy.module.js';
import { ReportsModule } from './reports/reports.module.js';
import { SitesModule } from './sites/sites.module.js';
import { UsersModule } from './users/users.module.js';

@Global()
@Module({
  providers: [{ provide: CONFIG, useFactory: () => loadConfig() }],
  exports: [CONFIG],
})
class ConfigModule {}

@Module({
  imports: [
    ConfigModule,
    DbModule,
    AuthModule,
    PolicyModule,
    NotificationsModule,
    HealthModule,
    MeModule,
    SitesModule,
    UsersModule,
    InvitationsModule,
    EmployeesModule,
    PlatformModule,
    DevicesModule,
    AlarmsModule,
    ReportsModule,
    AiModule,
    LeadsModule,
    BillingModule,
  ],
})
export class AppModule {}
