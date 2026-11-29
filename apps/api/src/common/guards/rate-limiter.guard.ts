import {
  CanActivate,
  ExecutionContext,
  HttpException,
  HttpStatus,
  Injectable,
} from '@nestjs/common';
import type { Request, Response } from 'express';

interface AttemptRecord {
  count: number;
  firstAttempt: number;
}

@Injectable()
export class RateLimiterGuard implements CanActivate {
  // Estático: lo comparten la instancia que usa @UseGuards y el controlador que registra el éxito.
  private static readonly attempts = new Map<string, AttemptRecord>();
  private readonly maxAttempts = 5;
  private readonly windowMs = 60 * 1000; // 1 minute

  private static keyFor(request: Request) {
    const ip = request.ip || request.socket?.remoteAddress || 'unknown';
    const email = (request.body && typeof request.body.email === 'string') ? request.body.email.toLowerCase().trim() : '';
    return `${ip}:${email}`;
  }

  /** Un login correcto borra el contador de ese origen y email. */
  static registerSuccess(request: Request) {
    RateLimiterGuard.attempts.delete(RateLimiterGuard.keyFor(request));
  }

  canActivate(context: ExecutionContext): boolean {
    const request = context.switchToHttp().getRequest<Request>();
    const key = RateLimiterGuard.keyFor(request);
    const attempts = RateLimiterGuard.attempts;

    const now = Date.now();
    const record = attempts.get(key);

    if (!record) {
      attempts.set(key, { count: 1, firstAttempt: now });
      return true;
    }

    if (now - record.firstAttempt > this.windowMs) {
      // Window expired, reset
      attempts.set(key, { count: 1, firstAttempt: now });
      return true;
    }

    if (record.count >= this.maxAttempts) {
      const remainingSec = Math.ceil((this.windowMs - (now - record.firstAttempt)) / 1000);
      // RFC 9110: el 429 indica cuándo reintentar.
      context.switchToHttp().getResponse<Response>().setHeader('Retry-After', String(Math.max(1, remainingSec)));
      throw new HttpException(
        `Límite de intentos excedido por seguridad contra fuerza bruta. Por favor reintente en ${remainingSec} segundos.`,
        HttpStatus.TOO_MANY_REQUESTS
      );
    }

    record.count++;
    return true;
  }

  // Method to clear attempts for testing
  reset() {
    RateLimiterGuard.attempts.clear();
  }
}
