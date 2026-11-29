import { Module } from '@nestjs/common';
import { AiController } from './ai.controller.js';
import { AiAdvisorService } from './ai.service.js';
import { AiRateLimitGuard } from '../../common/guards/ip-rate-limit.guard.js';

@Module({
  controllers: [AiController],
  providers: [AiAdvisorService, AiRateLimitGuard],
  exports: [AiAdvisorService],
})
export class AiModule {}
