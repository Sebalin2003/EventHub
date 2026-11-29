import { CanActivate, ExecutionContext, HttpException, HttpStatus, Injectable } from '@nestjs/common';
import type { Request, Response } from 'express';

type Window = { count: number; start: number };

/**
 * Límite de requests por IP en una ventana fija (Eje D: abuso y fuerza bruta).
 * Responde 429 con Retry-After. El estado vive en memoria: el sistema corre en una sola instancia.
 * Detrás de nginx la IP real llega en X-Forwarded-For (ver `trust proxy` en main.ts).
 */
export abstract class IpRateLimitGuard implements CanActivate {
  protected abstract readonly scope: string;
  protected abstract readonly limit: number;
  protected abstract readonly windowMs: number;
  private readonly windows = new Map<string, Window>();

  canActivate(context: ExecutionContext): boolean {
    const http = context.switchToHttp();
    const request = http.getRequest<Request>();
    const response = http.getResponse<Response>();
    const now = Date.now();
    const key = `${this.scope}:${request.ip || request.socket?.remoteAddress || 'unknown'}`;
    this.prune(now);

    const window = this.windows.get(key);
    if (!window || now - window.start >= this.windowMs) {
      this.windows.set(key, { count: 1, start: now });
      return true;
    }
    if (window.count >= this.limit) {
      const retryAfter = Math.max(1, Math.ceil((this.windowMs - (now - window.start)) / 1000));
      response.setHeader('Retry-After', String(retryAfter));
      throw new HttpException(
        `Demasiadas solicitudes. Reintentá en ${retryAfter} segundos.`,
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
    window.count += 1;
    return true;
  }

  reset() {
    this.windows.clear();
  }

  // Evita que el mapa crezca sin límite con IPs que ya no vuelven.
  private prune(now: number) {
    if (this.windows.size < 1000) return;
    for (const [key, window] of this.windows) {
      if (now - window.start >= this.windowMs) this.windows.delete(key);
    }
  }
}

/**
 * Registro de cuentas: por defecto 100 altas cada 10 minutos por IP (antes no tenía límite).
 * Alcanza para la carga k6 del CI (50 cuentas desde una IP) y frena la creación masiva.
 * Configurable con REGISTER_RATE_LIMIT.
 */
@Injectable()
export class RegisterRateLimitGuard extends IpRateLimitGuard {
  protected readonly scope = 'register';
  protected readonly windowMs = 10 * 60 * 1000;

  protected get limit() {
    const configured = Number(process.env.REGISTER_RATE_LIMIT);
    return Number.isInteger(configured) && configured > 0 ? configured : 100;
  }
}

/** Asistente de IA (público): 30 consultas por minuto por IP. */
@Injectable()
export class AiRateLimitGuard extends IpRateLimitGuard {
  protected readonly scope = 'ai';
  protected readonly limit = 30;
  protected readonly windowMs = 60 * 1000;
}
