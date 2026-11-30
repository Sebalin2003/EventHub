import { Logger, ValidationPipe } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { readFileSync } from 'node:fs';
import { AppModule } from './app.module.js';
import { MicroserviceOptions, Transport } from '@nestjs/microservices';
import { ProblemDetailsFilter } from './common/filters/problem-details.filter.js';
import { corsOptions } from './common/config/cors.options.js';
import { securityHeaders } from './common/config/security-headers.js';
import {
  NOTIFICATIONS_DLQ,
  NOTIFICATIONS_DLX,
  NOTIFICATIONS_QUEUE,
  rabbitMqUrl,
} from './common/broker/broker.constants.js';

async function bootstrap() {
  const logger = new Logger('Bootstrap');

  if (!process.env.JWT_SECRET?.trim()) {
    if (process.env.NODE_ENV === 'production') throw new Error('JWT_SECRET is required in production');
    logger.warn('JWT_SECRET not set; using a random per-process secret (tokens are invalidated on restart)');
  }

  const app = await NestFactory.create<NestExpressApplication>(
    AppModule,
    // Eje D: TLS directo opcional. En produccion se recomienda terminacion en proxy.
    process.env.TLS_CERT_PATH && process.env.TLS_KEY_PATH
      ? {
          httpsOptions: {
            key: readFileSync(process.env.TLS_KEY_PATH),
            cert: readFileSync(process.env.TLS_CERT_PATH),
          },
        }
      : {},
  );
  app.disable('x-powered-by');
  app.use(securityHeaders);
  // Detrás de nginx (Docker) o del proxy de la nube, la IP real del cliente llega en X-Forwarded-For.
  // Solo se confía en proxies de red local/privada; sin esto, todos los usuarios compartirían la IP
  // del proxy y los límites por IP (login, registro, IA) serían globales.
  app.set('trust proxy', 'loopback, linklocal, uniquelocal');

  // Security: CORS configured with explicit parameters, no wildcard with credentials
  app.enableCors(corsOptions);

  // REST standard: RFC 9457 Problem Details Exception Filter
  app.useGlobalFilters(new ProblemDetailsFilter());

  // Security: Prevent Mass Assignment by stripping non-whitelisted properties
  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      forbidNonWhitelisted: true,
      transform: true,
    }),
  );

  // RabbitMQ Microservice connection
  try {
    app.connectMicroservice<MicroserviceOptions>({
      transport: Transport.RMQ,
      options: {
        urls: [rabbitMqUrl()],
        queue: NOTIFICATIONS_QUEUE,
        noAck: false,
        queueOptions: {
          durable: true,
          deadLetterExchange: NOTIFICATIONS_DLX,
          deadLetterRoutingKey: NOTIFICATIONS_DLQ,
        },
      },
    });
    await app.startAllMicroservices();
    logger.log('RabbitMQ Microservice connected and started');
  } catch (err) {
    logger.warn(`RabbitMQ connection skipped or unavailable during bootstrap: ${err}`);
  }

  const port = process.env.PORT ?? 3000;
  await app.listen(port);
  logger.log(`EventHub API running on port ${port}`);
}
await bootstrap();
