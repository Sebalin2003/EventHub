import {
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { EventsService } from '../events/events.service.js';
import { InventoryService } from '../inventory/inventory.service.js';
import { InjectRepository } from '@nestjs/typeorm';
import { In, Repository, type EntityManager } from 'typeorm';
import { Ticket, TicketStatus } from './entities/ticket.entity.js';
import { randomBytes } from 'crypto';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const UNUSED_STATUSES: string[] = [TicketStatus.ISSUED, TicketStatus.EMITTED];

export type CheckInResult = 'ENTRADA_VALIDA' | 'ENTRADA_YA_UTILIZADA' | 'ENTRADA_INVALIDA' | 'ENTRADA_EVENTO_INCORRECTO';

@Injectable()
export class TicketsService {
  private readonly logger = new Logger(TicketsService.name);

  constructor(
    @InjectRepository(Ticket)
    private readonly ticketsRepository: Repository<Ticket>,
    @Optional() private readonly eventsService?: EventsService,
    @Optional() private readonly inventory?: InventoryService,
  ) {}

  async emit(
    orderId: string,
    eventId: string,
    userId: string,
    quantity: number,
    ticketType: string | null = null,
    manager?: EntityManager,
  ): Promise<Ticket[]> {
    const repo = manager ? manager.getRepository(Ticket) : this.ticketsRepository;
    const tickets: Ticket[] = [];
    for (let i = 0; i < quantity; i++) {
      const ticket = repo.create({
        orderId,
        eventId,
        userId,
        ticketType,
        status: TicketStatus.ISSUED,
        code: `EVT-${randomBytes(8).toString('hex').toUpperCase()}`,
      });
      tickets.push(ticket);
    }
    return repo.save(tickets);
  }

  async findByUserId(userId: string): Promise<Ticket[]> {
    return this.ticketsRepository.find({
      where: { userId },
      order: { createdAt: 'DESC' },
    });
  }

  async findByOrder(orderId: string): Promise<Ticket[]> {
    return this.ticketsRepository.find({ where: { orderId } });
  }

  findByIdOrCode(idOrCode: string): Promise<Ticket | null> {
    return this.ticketsRepository.findOne({
      where: UUID.test(idOrCode) ? { id: idOrCode } : { code: idOrCode },
    });
  }

  async findById(id: string, requestingUserId?: string, role?: string): Promise<Ticket> {
    const ticket = await this.findByIdOrCode(id);
    if (!ticket) {
      throw new NotFoundException(`Ticket with ID "${id}" not found`);
    }

    // OWASP BOLA / IDOR Verification
    if (requestingUserId && ticket.userId !== requestingUserId && role !== 'admin' && role !== 'staff') {
      throw new ForbiddenException('Acceso denegado: No posee permisos para acceder a esta entrada');
    }

    return ticket;
  }

  async cancel(id: string, actorOrUserId?: any, role?: string): Promise<Ticket> {
    const ticket = await this.findByIdOrCode(id);
    if (!ticket) throw new NotFoundException('Ticket not found');

    if (actorOrUserId && typeof actorOrUserId === 'object') {
      if (!actorOrUserId.isAdmin && ticket.userId !== actorOrUserId.sub) {
        throw new ForbiddenException('Ticket belongs to another user');
      }
    } else if (typeof actorOrUserId === 'string' && role !== 'admin' && role !== 'staff') {
      if (ticket.userId !== actorOrUserId) {
        throw new ForbiddenException('Ticket belongs to another user');
      }
    }

    if (ticket.status === TicketStatus.USED || ticket.status === 'SCANNED') {
      throw new ConflictException('Transición inválida: No se puede cancelar un ticket que ya fue utilizado');
    }

    if (ticket.status === TicketStatus.CANCELLED) return ticket;

    ticket.status = TicketStatus.CANCELLED;
    const saved = await this.ticketsRepository.save(ticket);
    // El lugar vuelve a la venta (antes quedaba perdido). El dinero se devuelve por orden con PATCH /orders/:id/refund,
    // que ya no vuelve a descontar las entradas canceladas acá.
    try {
      await this.eventsService?.releaseSale(ticket.eventId, ticket.ticketType ?? '', 1);
      await this.inventory?.restock(ticket.eventId, 1);
    } catch (error) {
      this.logger.error(`Entrada ${ticket.id} cancelada, pero no se pudo devolver el cupo: ${(error as Error).message}`);
    }
    return saved;
  }

  async useTicket(id: string): Promise<Ticket> {
    const ticket = await this.findByIdOrCode(id);
    if (!ticket) {
      throw new NotFoundException(`Ticket with ID "${id}" not found`);
    }

    // State Pattern Verification for Check-In
    if (ticket.status === TicketStatus.USED || ticket.status === 'SCANNED') {
      throw new ConflictException('Transición inválida: La entrada ya fue utilizada con anterioridad');
    }
    if (ticket.status === TicketStatus.CANCELLED) {
      throw new ConflictException('Transición inválida: La entrada ha sido cancelada y no es válida para ingresar');
    }

    if (!(await this.markUsed(ticket, TicketStatus.USED))) {
      throw new ConflictException('Transición inválida: La entrada ya fue utilizada con anterioridad');
    }
    return ticket;
  }

  async checkIn(idOrCode: string, eventId?: string): Promise<{ result: CheckInResult; ticket: Ticket | null }> {
    const ticket = await this.findByIdOrCode(idOrCode);
    if (!ticket || ticket.status === 'CANCELLED') return { result: 'ENTRADA_INVALIDA', ticket };
    if (eventId && ticket.eventId !== eventId) return { result: 'ENTRADA_EVENTO_INCORRECTO', ticket };
    if (ticket.status === 'SCANNED' || ticket.status === TicketStatus.USED) return { result: 'ENTRADA_YA_UTILIZADA', ticket };

    if (!(await this.markUsed(ticket, TicketStatus.SCANNED))) {
      // Otra petición concurrente la marcó primero (o se canceló en el medio).
      const current = await this.ticketsRepository.findOne({ where: { id: ticket.id } });
      return { result: current?.status === TicketStatus.CANCELLED ? 'ENTRADA_INVALIDA' : 'ENTRADA_YA_UTILIZADA', ticket: current };
    }
    return { result: 'ENTRADA_VALIDA', ticket };
  }

  /** Cancela las entradas sin usar de una orden (reembolso). Devuelve cuántas canceló. */
  async cancelByOrder(orderId: string, manager?: EntityManager): Promise<number> {
    const repo = manager ? manager.getRepository(Ticket) : this.ticketsRepository;
    const result = await repo.update(
      { orderId, status: In(UNUSED_STATUSES) },
      { status: TicketStatus.CANCELLED },
    );
    return result.affected ?? 0;
  }

  /**
   * Transición atómica a "usada" (HU-06): el UPDATE solo afecta la fila si la entrada
   * sigue sin usar, así dos escaneos simultáneos no pueden validarla los dos.
   */
  private async markUsed(ticket: Ticket, status: TicketStatus): Promise<boolean> {
    const scannedAt = new Date();
    const result = await this.ticketsRepository.update(
      { id: ticket.id, status: In(UNUSED_STATUSES) },
      { status, scannedAt },
    );
    if (!result.affected) return false;
    ticket.status = status;
    ticket.scannedAt = scannedAt;
    return true;
  }
}
