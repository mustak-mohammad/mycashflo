import { Module } from '@nestjs/common';
import { CallsController } from './calls.controller.js';
import { CallsService } from './calls.service.js';
import { BearerOnlyJwtGuard, RecordingAccessGuard } from './recording-access.guard.js';
import { RecorderModule } from '../voice/recorder.module.js';
import { AuditLogsModule } from '../audit-logs/audit-logs.module.js';
import { IntegrationsModule } from '../integrations/integrations.module.js';

@Module({
  imports: [RecorderModule, AuditLogsModule, IntegrationsModule],
  controllers: [CallsController],
  providers: [CallsService, BearerOnlyJwtGuard, RecordingAccessGuard],
  exports: [CallsService],
})
export class CallsModule {}
