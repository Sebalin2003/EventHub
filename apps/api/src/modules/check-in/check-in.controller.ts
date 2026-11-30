import {
  Body,
  ConflictException,
  Controller,
  ForbiddenException,
  Get,
  NotFoundException,
  Post,
  Param,
  Req,
  UseGuards,
} from '@nestjs/common';
import { IsNotEmpty, IsString } from 'class-validator';
import { Roles } from '../../common/decorators/roles.decorator.js';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard.js';
import { RolesGuard } from '../../common/guards/roles.guard.js';
import { UserRole } from '../identity/entities/user.entity.js';
import { EventDao } from '../events/event.dao.js';
import { EventStatus } from '../events/entities/event.entity.js';
import { TicketsService } from '../tickets/tickets.service.js';
import { TicketStatus } from '../tickets/entities/ticket.entity.js';

// El evento es obligatorio: sin él, un organizador podía validar entradas de eventos ajenos.
export class ScanDto {
  @IsString()
  @IsNotEmpty()
  eventId: string;
}

@UseGuards(JwtAuthGuard, RolesGuard)
@Roles(UserRole.STAFF, UserRole.ORGANIZER, UserRole.ADMIN)
@Controller('check-in')
export class CheckInController {
  constructor(
    private readonly tickets: TicketsService,
    private readonly events: EventDao,
  ) {}

  /**
   * Lista de ingreso del evento (quién compró y si ya entró), leída de la base: el staff la ve desde
   * cualquier dispositivo. Antes la web la armaba con datos locales del navegador y no mostraba compras reales.
   */
  @Get('events/:eventId/attendees')
  async attendees(
    @Param('eventId') eventId: string,
    @Req() req: { user: { sub: string; role: UserRole } },
  ) {
    const event = await this.events.findOne(eventId);
    if (req.user.role === UserRole.ORGANIZER && event.organizerId !== req.user.sub) {
      throw new ForbiddenException('Not your event');
    }
    const attendees = await this.tickets.listAttendees(event.id);
    const valid = attendees.filter(attendee => attendee.status !== TicketStatus.CANCELLED);
    return {
      eventId: event.id,
      title: event.title,
      total: valid.length,
      checkedIn: valid.filter(attendee => attendee.status === TicketStatus.USED || attendee.status === TicketStatus.SCANNED).length,
      attendees,
    };
  }

  // ticketId acepta el UUID del ticket o su código QR.
  @Post(':ticketId/scan')
  async scan(
    @Param('ticketId') ticketId: string,
    @Body() body: ScanDto,
    @Req() req: { user: { sub: string; role: UserRole } },
  ) {
    const event = await this.events.findOne(body.eventId);
    if (req.user.role === UserRole.ORGANIZER && event.organizerId !== req.user.sub) {
      throw new ForbiddenException('Not your event');
    }
    // Antes se validaban entradas de un evento cancelado (ENTRADA_VALIDA).
    if (event.status === EventStatus.CANCELLED || event.status === EventStatus.DRAFT) {
      throw new ConflictException(`El evento no admite ingresos (estado: ${event.status})`);
    }
    const { result, ticket } = await this.tickets.checkIn(ticketId, event.id);

    // Las transiciones inválidas deben responder con el código HTTP correcto
    // (409 Conflict / 404 Not Found), no con un 201 que oculte el rechazo.
    if (result === 'ENTRADA_YA_UTILIZADA') {
      throw new ConflictException('Transición inválida: la entrada ya fue utilizada');
    }
    if (result === 'ENTRADA_EVENTO_INCORRECTO') {
      throw new ConflictException('La entrada pertenece a otro evento');
    }
    if (result === 'ENTRADA_INVALIDA') {
      throw new NotFoundException('Entrada inexistente o cancelada');
    }

    return {
      success: true,
      result,
      ticketId: ticket?.id ?? ticketId,
      code: ticket?.code ?? null,
      eventId: ticket?.eventId ?? null,
      scannedAt: ticket?.scannedAt ?? null,
      message: 'Entrada validada correctamente',
    };
  }
}
