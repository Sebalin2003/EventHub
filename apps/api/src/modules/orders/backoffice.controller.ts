import { Controller, Get, Query, Request, UseGuards } from '@nestjs/common';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard.js';
import { RolesGuard } from '../../common/guards/roles.guard.js';
import { Roles } from '../../common/decorators/roles.decorator.js';
import { UserRole } from '../identity/entities/user.entity.js';
import { OrdersService } from './orders.service.js';

/**
 * Backoffice de ventas y pagos (datos reales de la base).
 * ADMIN ve todas las órdenes; ORGANIZER solo las de sus eventos (403 si pide un evento ajeno).
 */
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles(UserRole.ADMIN, UserRole.ORGANIZER)
@Controller('backoffice')
export class BackofficeController {
  constructor(private readonly ordersService: OrdersService) {}

  @Get('orders')
  listOrders(@Request() req: any, @Query('eventId') eventId?: string) {
    return this.ordersService.listBackofficeOrders(
      { sub: req.user.sub || req.user.id, role: req.user.role },
      eventId?.trim() || undefined,
    );
  }
}
