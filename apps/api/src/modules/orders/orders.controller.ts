import {
  Controller,
  Post,
  Get,
  Patch,
  Param,
  ParseUUIDPipe,
  Body,
  Headers,
  UseGuards,
  Request,
  Response,
  PreconditionFailedException,
  ValidationPipe,
  BadRequestException,
} from '@nestjs/common';
import type { Response as ExpressResponse } from 'express';
import { OrdersService, Buyer } from './orders.service.js';
import { CreateOrderDto, PayOrderDto, CreateMpPreferenceDto, ConfirmMpPaymentDto } from './dto/create-order.dto.js';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard.js';
import { RolesGuard } from '../../common/guards/roles.guard.js';
import { Roles } from '../../common/decorators/roles.decorator.js';
import { UserRole } from '../identity/entities/user.entity.js';
import { configuredOrigins, isAllowedOrigin } from '../../common/config/cors.options.js';

/**
 * Adónde vuelve el comprador desde Mercado Pago. Solo se acepta el origen de la web de EventHub
 * (la misma lista que CORS); antes cualquier backUrl armaba una redirección abierta hacia otro sitio.
 */
export function mercadoPagoReturnOrigin(backUrl?: string): string {
  const requested = backUrl?.trim() || configuredOrigins()[0] || 'http://localhost:5173';
  let origin: string;
  try {
    const url = new URL(requested);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error('protocolo');
    origin = url.origin;
  } catch {
    throw new BadRequestException('backUrl debe ser una URL http(s) válida');
  }
  if (!isAllowedOrigin(origin)) {
    throw new BadRequestException('backUrl debe apuntar a la web de EventHub');
  }
  return origin;
}

@UseGuards(JwtAuthGuard)
@Controller('orders')
export class OrdersController {
  constructor(private readonly ordersService: OrdersService) {}

  @Post()
  async create(
    @Request() req: any,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
    @Body(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true })) createOrderDto: CreateOrderDto,
  ) {
    const buyer: Buyer = {
      sub: req.user.sub || req.user.id,
      email: req.user.email || 'user@example.com',
    };
    return this.ordersService.create(buyer, createOrderDto, idempotencyKey);
  }

  @Get()
  async findAll(@Request() req: any) {
    const userId = req.user.sub || req.user.id;
    return this.ordersService.findAllByUser(userId);
  }

  @Get(':id')
  async findOne(
    @Request() req: any,
    @Param('id', ParseUUIDPipe) id: string,
    @Response({ passthrough: true }) res: ExpressResponse,
  ) {
    const userId = req.user.sub || req.user.id;
    const role = req.user.role;
    const order = await this.ordersService.findOne(id, userId, role);

    const etag = `W/"${order.version}"`;
    res.setHeader('ETag', etag);
    return order;
  }

  @Post(':id/pay')
  async payPost(
    @Request() req: any,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true })) body: PayOrderDto,
    @Headers('if-match') ifMatch?: string,
  ) {
    return this.handlePay(req, id, ifMatch, body.card);
  }

  private async handlePay(req: any, id: string, ifMatch: string | undefined, card: string) {
    const userId = req.user.sub || req.user.id;
    const buyer: Buyer = {
      sub: userId,
      email: req.user.email || 'user@example.com',
    };
    const order = await this.ordersService.findOne(id, userId, req.user.role);

    // ETag Concurrency validation (412 Precondition Failed)
    if (ifMatch) {
      const currentEtag = `W/"${order.version}"`;
      const cleanIfMatch = ifMatch.replace(/^W\//, '').replace(/"/g, '');
      const cleanCurrent = currentEtag.replace(/^W\//, '').replace(/"/g, '');
      if (cleanIfMatch !== cleanCurrent) {
        throw new PreconditionFailedException('Actualización concurrente rechazada: El ETag provisto está desactualizado.');
      }
    }

    return this.ordersService.pay(id, buyer, card);
  }

  @Post(':id/mercadopago/preference')
  async createMpPreference(
    @Request() req: any,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true })) body: CreateMpPreferenceDto,
  ) {
    const buyer: Buyer = {
      sub: req.user.sub || req.user.id,
      email: req.user.email || 'user@example.com',
    };
    return this.ordersService.createMercadoPagoPreference(id, buyer, mercadoPagoReturnOrigin(body.backUrl));
  }

  @Post(':id/mercadopago/confirm')
  async confirmMpPayment(
    @Request() req: any,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true })) body: ConfirmMpPaymentDto,
  ) {
    const buyer: Buyer = {
      sub: req.user.sub || req.user.id,
      email: req.user.email || 'user@example.com',
    };
    return this.ordersService.confirmMercadoPagoPayment(id, body.paymentId, buyer);
  }

  @Patch(':id/cancel')
  async cancelPatch(
    @Request() req: any,
    @Param('id', ParseUUIDPipe) id: string,
    @Headers('if-match') ifMatch?: string,
  ) {
    return this.handleCancel(req, id, ifMatch);
  }

  @Post(':id/cancel')
  async cancelPost(
    @Request() req: any,
    @Param('id', ParseUUIDPipe) id: string,
    @Headers('if-match') ifMatch?: string,
  ) {
    return this.handleCancel(req, id, ifMatch);
  }

  private async handleCancel(req: any, id: string, ifMatch?: string) {
    const userId = req.user.sub || req.user.id;
    const order = await this.ordersService.findOne(id, userId, req.user.role);

    if (ifMatch) {
      const cleanIfMatch = ifMatch.replace(/^W\//, '').replace(/"/g, '');
      const cleanCurrent = String(order.version);
      if (cleanIfMatch !== cleanCurrent) {
        throw new PreconditionFailedException('Actualización concurrente rechazada: El ETag provisto está desactualizado.');
      }
    }

    return this.ordersService.cancel(id, userId);
  }

  // Solo administración u organizador del evento: el comprador no puede reembolsarse solo.
  @Patch(':id/refund')
  @UseGuards(RolesGuard)
  @Roles(UserRole.ADMIN, UserRole.ORGANIZER)
  async refund(
    @Request() req: any,
    @Param('id', ParseUUIDPipe) id: string,
    @Headers('if-match') ifMatch?: string,
  ) {
    const expectedVersion = ifMatch ? ifMatch.replace(/^W\//, '').replace(/"/g, '') : undefined;
    return this.ordersService.refundOrder(
      id,
      { sub: req.user.sub || req.user.id, role: req.user.role },
      expectedVersion,
    );
  }
}
