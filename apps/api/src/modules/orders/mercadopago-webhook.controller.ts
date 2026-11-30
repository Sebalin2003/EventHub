import {
  Body,
  Controller,
  Headers,
  HttpCode,
  HttpStatus,
  Injectable,
  Logger,
  OnModuleInit,
  Post,
  Query,
  UnauthorizedException,
  UseGuards,
} from '@nestjs/common';
import { createHmac, timingSafeEqual } from 'node:crypto';
import { IpRateLimitGuard } from '../../common/guards/ip-rate-limit.guard.js';
import { OrdersService } from './orders.service.js';

/** El webhook es público: se limita por IP para que no sirva de amplificador hacia la API de Mercado Pago. */
@Injectable()
export class MercadoPagoWebhookRateLimitGuard extends IpRateLimitGuard {
  protected readonly scope = 'mp-webhook';
  protected readonly limit = 120;
  protected readonly windowMs = 60 * 1000;
}

/**
 * Firma de las notificaciones de Mercado Pago (header x-signature: "ts=...,v1=...").
 * v1 es el HMAC-SHA256 en hex de "id:<data.id>;request-id:<x-request-id>;ts:<ts>;" con la clave secreta del webhook.
 */
export function isValidMercadoPagoSignature(input: {
  secret: string;
  signature?: string;
  requestId?: string;
  dataId: string;
}): boolean {
  if (!input.signature) return false;
  const parts = new Map(
    input.signature.split(',').map(part => {
      const [key, ...value] = part.split('=');
      return [key.trim(), value.join('=').trim()] as const;
    }),
  );
  const ts = parts.get('ts');
  const v1 = parts.get('v1');
  if (!ts || !v1 || !/^[0-9a-f]{64}$/i.test(v1)) return false;

  const manifest = `id:${input.dataId.toLowerCase()};${input.requestId ? `request-id:${input.requestId};` : ''}ts:${ts};`;
  const expected = createHmac('sha256', input.secret).update(manifest).digest();
  return timingSafeEqual(expected, Buffer.from(v1, 'hex'));
}

/**
 * notification_url de Checkout Pro (MP_NOTIFICATION_URL apunta acá): confirma la orden aunque el comprador
 * cierre el navegador antes de volver o el pago se acredite más tarde.
 * No confía en el cuerpo del aviso: solo toma el id del pago y lo consulta en Mercado Pago.
 */
@Controller('payments/mercadopago')
export class MercadoPagoWebhookController implements OnModuleInit {
  private readonly logger = new Logger(MercadoPagoWebhookController.name);

  constructor(private readonly ordersService: OrdersService) {}

  /** En producción, publicar el webhook (MP_NOTIFICATION_URL) sin la clave para verificar la firma es un error de configuración. */
  onModuleInit() {
    if (isProduction() && process.env.MP_NOTIFICATION_URL?.trim() && !process.env.MP_WEBHOOK_SECRET?.trim()) {
      throw new Error('MP_WEBHOOK_SECRET es obligatorio en producción cuando MP_NOTIFICATION_URL está configurado');
    }
  }

  @Post('webhook')
  @HttpCode(HttpStatus.OK)
  @UseGuards(MercadoPagoWebhookRateLimitGuard)
  async webhook(
    @Body() body: Record<string, any>,
    @Query() query: Record<string, string>,
    @Headers('x-signature') signature?: string,
    @Headers('x-request-id') requestId?: string,
  ) {
    const type = body?.type ?? body?.topic ?? query?.type ?? query?.topic;
    const rawId = body?.data?.id ?? query?.['data.id'] ?? query?.id;

    // La firma se verifica antes de mirar el contenido. En producción es obligatoria: sin clave no hay
    // firma válida posible y se rechaza todo (antes, sin MP_WEBHOOK_SECRET, se procesaba cualquier aviso).
    const secret = process.env.MP_WEBHOOK_SECRET?.trim();
    if (secret || isProduction()) {
      const dataId = rawId === undefined || rawId === null ? '' : String(rawId);
      if (!secret || !isValidMercadoPagoSignature({ secret, signature, requestId, dataId })) {
        throw new UnauthorizedException('Firma de Mercado Pago inválida');
      }
    }

    // La respuesta es siempre la misma: el resultado (pagada, rechazada, orden inexistente…) solo va al log,
    // para no revelar el estado interno a quien llame al endpoint público.
    const accepted = { received: true };
    // Otros avisos (merchant_order, pruebas del panel, etc.) se aceptan sin hacer nada para que MP no reintente.
    if (type !== 'payment' || rawId === undefined || rawId === null) return accepted;
    const paymentId = String(rawId);
    if (!/^\d{1,20}$/.test(paymentId)) return accepted;

    const result = await this.ordersService.handleMercadoPagoNotification(paymentId);
    this.logger.log(`Webhook de Mercado Pago, pago ${paymentId}: ${result.status}`);
    return accepted;
  }
}

function isProduction() {
  return process.env.NODE_ENV === 'production';
}
