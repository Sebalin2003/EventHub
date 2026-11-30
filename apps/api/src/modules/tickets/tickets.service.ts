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
import { DataSource, In, Repository, type EntityManager } from 'typeorm';
import { Ticket, TicketStatus } from './entities/ticket.entity.js';
import { randomBytes } from 'crypto';
import { User } from '../identity/entities/user.entity.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const UNUSED_STATUSES: string[] = [TicketStatus.ISSUED, TicketStatus.EMITTED];

export type EventAttendee = {
  ticketId: string;
  code: string;
  orderId: string;
  ticketType: string | null;
  status: string;
  scannedAt: Date | null;
  purchasedAt: Date;
  holderName: string;
};

export type CheckInResult = 'ENTRADA_VALIDA' | 'ENTRADA_YA_UTILIZADA' | 'ENTRADA_INVALIDA' | 'ENTRADA_EVENTO_INCORRECTO';

@Injectable()
export class TicketsService {
  private readonly logger = new Logger(TicketsService.name);

  constructor(
    @InjectRepository(Ticket)
    private readonly ticketsRepository: Repository<Ticket>,
    @Optional() private readonly eventsService?: EventsService,
    @Optional() private readonly inventory?: InventoryService,
    // Sin @Optional: si la inyección falla, la app no arranca (con @Optional quedaba undefined y no había transacción).
    private readonly dataSource?: DataSource,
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

  findByOrderIds(orderIds: string[]): Promise<Ticket[]> {
    if (orderIds.length === 0) return Promise.resolve([]);
    return this.ticketsRepository.find({ where: { orderId: In(orderIds) }, order: { createdAt: 'ASC' } });
  }

  /**
   * Lista de ingreso de un evento para staff/organizador: cada entrada con el nombre del titular.
   * No incluye email ni datos de pago (el staff solo necesita saber quién entra).
   */
  async listAttendees(eventId: string): Promise<EventAttendee[]> {
    const tickets = await this.ticketsRepository.find({ where: { eventId }, order: { createdAt: 'ASC' } });
    const userIds = [...new Set(tickets.map(ticket => ticket.userId))];
    const holders = userIds.length
      ? await this.ticketsRepository.manager.getRepository(User).find({
        where: { id: In(userIds) },
        select: { id: true, firstName: true, lastName: true },
      })
      : [];
    const nameById = new Map(holders.map(holder => [holder.id, `${holder.firstName} ${holder.lastName}`.trim()]));
    return tickets.map(ticket => ({
      ticketId: ticket.id,
      code: ticket.code,
      orderId: ticket.orderId,
      ticketType: ticket.ticketType,
      status: ticket.status,
      scannedAt: ticket.scannedAt,
      purchasedAt: ticket.createdAt,
      holderName: nameById.get(ticket.userId) ?? 'Titular',
    }));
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

    // El lugar vuelve a la venta (el dinero se devuelve por orden con PATCH /orders/:id/refund).
    // UPDATE condicional + devolución del cupo en UNA transacción: solo la petición que realmente
    // cambió el estado devuelve el lugar. Antes, dos cancelaciones simultáneas lo devolvían dos veces
    // y un fallo al final dejaba la entrada cancelada sin devolver el cupo.
    const cancelAndRelease = async (manager?: EntityManager) => {
      const repo = manager ? manager.getRepository(Ticket) : this.ticketsRepository;
      const result = await repo.update(
        { id: ticket.id, status: In(UNUSED_STATUSES) },
        { status: TicketStatus.CANCELLED },
      );
      if (!result.affected) return false;
      await this.eventsService?.releaseSale(ticket.eventId, ticket.ticketType ?? '', 1, ...(manager ? [manager] : []));
      return true;
    };
    const changed = this.dataSource
      ? await this.dataSource.transaction(manager => cancelAndRelease(manager))
      : await cancelAndRelease();

    if (!changed) {
      // Otra petición la cambió primero: si la canceló, es idempotente; si la usó, es un conflicto.
      const current = await this.findByIdOrCode(ticket.id);
      if (current?.status === TicketStatus.CANCELLED) return current;
      throw new ConflictException('Transición inválida: No se puede cancelar un ticket que ya fue utilizado');
    }

    ticket.status = TicketStatus.CANCELLED;
    // El inventario en memoria no participa de la transacción: se ajusta después de confirmarla.
    try {
      await this.inventory?.restock(ticket.eventId, 1);
    } catch (error) {
      this.logger.error(`Entrada ${ticket.id} cancelada: no se pudo reponer el inventario: ${(error as Error).message}`);
    }
    return ticket;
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
   * Como cancelByOrder, pero devuelve las entradas que ESTA operación canceló (UPDATE ... RETURNING).
   * El reembolso devuelve el cupo de esas y no de una lectura previa: si el comprador cancela una
   * entrada al mismo tiempo, el lugar no se devuelve dos veces.
   */
  async cancelUnusedByOrder(
    orderId: string,
    manager?: EntityManager,
  ): Promise<Array<Pick<Ticket, 'id' | 'eventId' | 'ticketType'>>> {
    const repo = manager ? manager.getRepository(Ticket) : this.ticketsRepository;
    const result = await repo
      .createQueryBuilder()
      .update(Ticket)
      .set({ status: TicketStatus.CANCELLED })
      .where('"orderId" = :orderId AND status IN (:...statuses)', { orderId, statuses: UNUSED_STATUSES })
      .returning(['id', 'eventId', 'ticketType'])
      .execute();
    return (result.raw ?? []) as Array<Pick<Ticket, 'id' | 'eventId' | 'ticketType'>>;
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
