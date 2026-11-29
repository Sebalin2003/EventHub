import { Controller, Post, Body, UseGuards } from '@nestjs/common';
import { AiAdvisorService, AiAdvisorRequest } from './ai.service.js';
import { AiRateLimitGuard } from '../../common/guards/ip-rate-limit.guard.js';

// Público a propósito (orienta a visitantes sin cuenta), con límite por IP y largo máximo de entrada.
@Controller('ai')
export class AiController {
  constructor(private readonly aiService: AiAdvisorService) {}

  @Post('advisor')
  @UseGuards(AiRateLimitGuard)
  getAdvice(@Body() body: AiAdvisorRequest) {
    return this.aiService.getAdvice(body);
  }
}
