import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BadRequestException, UnauthorizedException } from '@nestjs/common';
import { createHmac } from 'node:crypto';
import { isValidMercadoPagoSignature, MercadoPagoWebhookController } from './mercadopago-webhook.controller.js';
import { mercadoPagoReturnOrigin } from './orders.controller.js';

const sign = (secret: string, dataId: string, requestId: string, ts: string) =>
  `ts=${ts},v1=${createHmac('sha256', secret).update(`id:${dataId};request-id:${requestId};ts:${ts};`).digest('hex')}`;

describe('Webhook de Mercado Pago', () => {
  const savedSecret = process.env.MP_WEBHOOK_SECRET;
  let ordersService: { handleMercadoPagoNotification: ReturnType<typeof vi.fn> };
  let controller: MercadoPagoWebhookController;

  beforeEach(() => {
    delete process.env.MP_WEBHOOK_SECRET;
    ordersService = { handleMercadoPagoNotification: vi.fn(async () => ({ processed: true, status: 'paid' })) };
    controller = new MercadoPagoWebhookController(ordersService as any);
  });

  afterEach(() => {
    if (savedSecret === undefined) delete process.env.MP_WEBHOOK_SECRET;
    else process.env.MP_WEBHOOK_SECRET = savedSecret;
  });

  it('valida la firma x-signature de Mercado Pago', () => {
    const signature = sign('clave', '123456', 'req-1', '1700000000');
    expect(isValidMercadoPagoSignature({ secret: 'clave', signature, requestId: 'req-1', dataId: '123456' })).toBe(true);
    expect(isValidMercadoPagoSignature({ secret: 'otra', signature, requestId: 'req-1', dataId: '123456' })).toBe(false);
    expect(isValidMercadoPagoSignature({ secret: 'clave', signature, requestId: 'req-1', dataId: '999' })).toBe(false);
    expect(isValidMercadoPagoSignature({ secret: 'clave', signature: undefined, dataId: '123456' })).toBe(false);
    expect(isValidMercadoPagoSignature({ secret: 'clave', signature: 'ts=1,v1=zz', dataId: '123456' })).toBe(false);
  });

  it('procesa avisos de pago (formato nuevo y formato con query string) y no revela el resultado', async () => {
    await expect(controller.webhook({ type: 'payment', data: { id: '123456' } }, {})).resolves.toEqual({ received: true });
    await controller.webhook({}, { topic: 'payment', id: '654321' });
    expect(ordersService.handleMercadoPagoNotification).toHaveBeenNthCalledWith(1, '123456');
    expect(ordersService.handleMercadoPagoNotification).toHaveBeenNthCalledWith(2, '654321');

    // Pagada, rechazada u orden inexistente: la respuesta es idéntica (el detalle va al log).
    ordersService.handleMercadoPagoNotification.mockResolvedValueOnce({ processed: false, status: 'order_not_found' });
    await expect(controller.webhook({ type: 'payment', data: { id: '1' } }, {})).resolves.toEqual({ received: true });
  });

  it('acepta sin procesar los avisos que no son de pagos o traen un id inválido', async () => {
    await expect(controller.webhook({ type: 'merchant_order', data: { id: '1' } }, {})).resolves.toEqual({ received: true });
    await expect(controller.webhook({ type: 'payment', data: { id: '../orders' } }, {})).resolves.toEqual({ received: true });
    expect(ordersService.handleMercadoPagoNotification).not.toHaveBeenCalled();
  });

  describe('en producción', () => {
    const saved = { env: process.env.NODE_ENV, url: process.env.MP_NOTIFICATION_URL };
    beforeEach(() => {
      process.env.NODE_ENV = 'production';
    });
    afterEach(() => {
      process.env.NODE_ENV = saved.env;
      if (saved.url === undefined) delete process.env.MP_NOTIFICATION_URL;
      else process.env.MP_NOTIFICATION_URL = saved.url;
    });

    it('sin MP_WEBHOOK_SECRET rechaza todos los avisos (antes los procesaba sin verificar)', async () => {
      await expect(controller.webhook({ type: 'payment', data: { id: '123456' } }, {})).rejects.toThrow(UnauthorizedException);
      await expect(controller.webhook({ type: 'merchant_order', data: { id: '1' } }, {})).rejects.toThrow(UnauthorizedException);
      expect(ordersService.handleMercadoPagoNotification).not.toHaveBeenCalled();
    });

    it('no arranca si se publica el webhook (MP_NOTIFICATION_URL) sin la clave', () => {
      process.env.MP_NOTIFICATION_URL = 'https://api.eventhub.test/payments/mercadopago/webhook';
      expect(() => controller.onModuleInit()).toThrow('MP_WEBHOOK_SECRET es obligatorio');

      process.env.MP_WEBHOOK_SECRET = 'clave';
      expect(() => controller.onModuleInit()).not.toThrow();
    });

    it('con la clave acepta avisos firmados', async () => {
      process.env.MP_WEBHOOK_SECRET = 'clave';
      await controller.webhook({ type: 'payment', data: { id: '123456' } }, {}, sign('clave', '123456', 'req-1', '1700000000'), 'req-1');
      expect(ordersService.handleMercadoPagoNotification).toHaveBeenCalledWith('123456');
    });
  });

  it('con MP_WEBHOOK_SECRET configurado rechaza avisos sin firma válida', async () => {
    process.env.MP_WEBHOOK_SECRET = 'clave';
    await expect(controller.webhook({ type: 'payment', data: { id: '123456' } }, {}, 'ts=1,v1=' + 'a'.repeat(64), 'req-1')).rejects.toThrow(
      UnauthorizedException,
    );
    expect(ordersService.handleMercadoPagoNotification).not.toHaveBeenCalled();

    await controller.webhook({ type: 'payment', data: { id: '123456' } }, {}, sign('clave', '123456', 'req-1', '1700000000'), 'req-1');
    expect(ordersService.handleMercadoPagoNotification).toHaveBeenCalledWith('123456');
  });
});

describe('backUrl de Mercado Pago (redirección abierta)', () => {
  const savedFrontend = process.env.FRONTEND_URL;

  afterEach(() => {
    if (savedFrontend === undefined) delete process.env.FRONTEND_URL;
    else process.env.FRONTEND_URL = savedFrontend;
  });

  it('acepta solo el origen de la web de EventHub y descarta la ruta', () => {
    process.env.FRONTEND_URL = 'https://eventhub.example.com, https://otra-web.example.com';
    expect(mercadoPagoReturnOrigin('https://eventhub.example.com/checkout?x=1')).toBe('https://eventhub.example.com');
    expect(mercadoPagoReturnOrigin('http://localhost:5173')).toBe('http://localhost:5173');
    // Sin backUrl usa el primer origen configurado (antes pasaba la lista entera separada por comas).
    expect(mercadoPagoReturnOrigin(undefined)).toBe('https://eventhub.example.com');
  });

  it.each([
    'https://sitio-externo.example',
    'https://eventhub.example.com.evil.test',
    'javascript:alert(1)',
    'no es una url',
  ])('rechaza %s con 400', backUrl => {
    process.env.FRONTEND_URL = 'https://eventhub.example.com';
    expect(() => mercadoPagoReturnOrigin(backUrl)).toThrow(BadRequestException);
  });
});
