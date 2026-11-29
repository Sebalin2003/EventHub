import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { JwtModule } from '@nestjs/jwt';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { User } from './entities/user.entity.js';
import { IdentityController } from './identity.controller.js';
import { IdentityService } from './identity.service.js';
import { UserDao } from './user.dao.js';
import { HASH_STRATEGY } from './strategies/hash.strategy.js';
import { ScryptHashStrategy } from './strategies/scrypt-hash.strategy.js';
import { RateLimiterGuard } from '../../common/guards/rate-limiter.guard.js';
import { RegisterRateLimitGuard } from '../../common/guards/ip-rate-limit.guard.js';
import { resolveJwtSecret } from '../../common/config/jwt-secret.js';

@Module({
  imports: [
    TypeOrmModule.forFeature([User]),
    JwtModule.registerAsync({
      imports: [ConfigModule],
      inject: [ConfigService],
      useFactory: (config: ConfigService) => ({
        secret: resolveJwtSecret(config.get<string>('JWT_SECRET')),
        signOptions: { expiresIn: '1d', issuer: 'eventhub' },
        // Eje D: un token emitido por otro emisor debe rechazarse aunque la firma sea válida.
        verifyOptions: { issuer: 'eventhub' },
      }),
    }),
  ],
  controllers: [IdentityController],
  providers: [
    IdentityService,
    UserDao,
    RateLimiterGuard,
    RegisterRateLimitGuard,
    {
      provide: HASH_STRATEGY,
      useClass: ScryptHashStrategy,
    },
  ],
  exports: [IdentityService, JwtModule, RateLimiterGuard],
})
export class IdentityModule {}


