import { HttpException, HttpStatus } from '@nestjs/common';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AiRateLimitGuard, RegisterRateLimitGuard } from './ip-rate-limit.guard.js';

function contextFor(ip: string, headers: Record<string, string> = {}) {
  const response = { setHeader: vi.fn((name: string, value: string) => { headers[name] = value; }) };
  return {
    headers,
    context: {
      switchToHttp: () => ({
        getRequest: () => ({ ip, socket: { remoteAddress: ip } }),
        getResponse: () => response,
      }),
    } as any,
  };
}

describe('Límite por IP (Eje D: registro y asistente de IA)', () => {
  const previousLimit = process.env.REGISTER_RATE_LIMIT;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-11-29T12:00:00.000Z'));
    delete process.env.REGISTER_RATE_LIMIT;
  });

  afterEach(() => {
    vi.useRealTimers();
    if (previousLimit === undefined) delete process.env.REGISTER_RATE_LIMIT;
    else process.env.REGISTER_RATE_LIMIT = previousLimit;
  });

  it('por defecto permite 100 registros por IP cada 10 minutos', () => {
    const guard = new RegisterRateLimitGuard();
    const { context } = contextFor('203.0.113.9');
    for (let i = 0; i < 100; i++) expect(guard.canActivate(context)).toBe(true);
    expect(() => guard.canActivate(context)).toThrow(HttpException);
  });

  it('con REGISTER_RATE_LIMIT=20, el 21.º registro responde 429 con Retry-After', () => {
    process.env.REGISTER_RATE_LIMIT = '20';
    const guard = new RegisterRateLimitGuard();
    const { context, headers } = contextFor('203.0.113.10');
    for (let i = 0; i < 20; i++) expect(guard.canActivate(context)).toBe(true);

    let error: unknown;
    try { guard.canActivate(context); } catch (caught) { error = caught; }

    expect(error).toBeInstanceOf(HttpException);
    expect((error as HttpException).getStatus()).toBe(HttpStatus.TOO_MANY_REQUESTS);
    expect(Number(headers['Retry-After'])).toBeGreaterThan(0);
  });

  it('cuenta cada IP por separado y reinicia la ventana al vencer', () => {
    const guard = new AiRateLimitGuard();
    const first = contextFor('203.0.113.20').context;
    const second = contextFor('203.0.113.21').context;
    for (let i = 0; i < 30; i++) guard.canActivate(first);

    expect(() => guard.canActivate(first)).toThrow(HttpException);
    expect(guard.canActivate(second)).toBe(true);

    vi.advanceTimersByTime(60_000);
    expect(guard.canActivate(first)).toBe(true);
  });
});
