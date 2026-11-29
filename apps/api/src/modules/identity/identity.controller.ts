import { Body, Controller, HttpCode, HttpStatus, Post, Req, UseGuards, ValidationPipe } from '@nestjs/common';
import type { Request } from 'express';
import { IdentityService } from './identity.service.js';
import { RegisterDto, LoginDto } from './dto/auth.dto.js';
import { RateLimiterGuard } from '../../common/guards/rate-limiter.guard.js';
import { RegisterRateLimitGuard } from '../../common/guards/ip-rate-limit.guard.js';

@Controller('auth')
export class IdentityController {
  constructor(private readonly identity: IdentityService) {}

  @Post('register')
  @UseGuards(RegisterRateLimitGuard)
  register(@Body(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true })) body: RegisterDto) {
    return this.identity.register(body);
  }

  @Post('login')
  @HttpCode(HttpStatus.OK)
  @UseGuards(RateLimiterGuard)
  async login(
    @Req() request: Request,
    @Body(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true })) body: LoginDto,
  ) {
    const session = await this.identity.login(body.email, body.password);
    // Un login correcto reinicia el contador: el límite apunta a intentos fallidos repetidos,
    // no a un usuario legítimo que entra varias veces seguidas.
    RateLimiterGuard.registerSuccess(request);
    return session;
  }
}
