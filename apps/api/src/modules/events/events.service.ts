import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  OnModuleInit,
  Optional,
} from '@nestjs/common';
import { ClientProxy } from '@nestjs/microservices';
import { InjectRepository } from '@nestjs/typeorm';
import { randomUUID } from 'node:crypto';
import { DataSource, Repository, type EntityManager } from 'typeorm';
import { User, UserRole } from '../identity/entities/user.entity.js';
import { AdminCreateEventDto, CreateEventDto, TicketTypeDto, UpdateEventDto } from './dto/event.dto.js';
import { Event, EventStatus, EventTicketType } from './entities/event.entity.js';
import { EventDao } from './event.dao.js';
import { EventFactory } from './event.factory.js';
import { OutboxService } from '../../common/broker/outbox.service.js';

const GEOCODING_TIMEOUT_MS = 3000;
const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type EventCancellationResult = { cancelledOrders: number; refundedOrders: number; failedOrders: number };
export type EventCancellationHandler = (eventId: string) => Promise<EventCancellationResult>;

@Injectable()
export class EventsService implements OnModuleInit {
  private readonly logger = new Logger(EventsService.name);

  private readonly userRepository?: Repository<User>;
  private readonly client?: ClientProxy;
  private readonly cancellationHandlers: EventCancellationHandler[] = [];

  constructor(
    private readonly eventDao: EventDao,
    private readonly eventFactory: EventFactory,
    @Optional() @InjectRepository(User) userRepository?: Repository<User>,
    @Optional() @Inject('NOTIFICATIONS_SERVICE') client?: ClientProxy,
    @Optional() private readonly outbox?: OutboxService,
    // Sin @Optional: si la inyección falla, la app no arranca (antes quedaba undefined y se perdían transacciones y bloqueos).
    private readonly dataSource?: DataSource,
  ) {
    if (userRepository && (userRepository as any).emit && !client) {
      this.client = userRepository as any;
      this.userRepository = undefined;
    } else {
      this.userRepository = userRepository;
      this.client = client;
    }
  }

  onModuleInit() {
    this.logger.log('Events service initialized');
  }

  findAll() {
    if (typeof this.eventDao.findVisible === 'function') {
      return this.eventDao.findVisible();
    }
    return (this.eventDao as any).findAll();
  }

  async findOne(id: string) {
    const event = await this.eventDao.findOne(id);
    if (event.status === EventStatus.DRAFT) throw new NotFoundException('Event not found');
    return event;
  }

  // Alta administrativa: el admin indica a qué organizador pertenece el evento.
  async create(data: AdminCreateEventDto) {
    const { organizerId = 'org-1', ...fields } = data;
    return this.createForOrganizer(organizerId, fields as any);
  }

  async update(id: string, data: UpdateEventDto) {
    const event = await this.eventDao.findOne(id);
    await this.applyData(event, data);
    return this.eventDao.save(event);
  }

  async remove(id: string) {
    try {
      await this.eventDao.delete(id);
    } catch (error: any) {
      const code = error?.driverError?.code ?? error?.code;
      if (code === '23503') {
        throw new ConflictException('Cannot delete event with existing orders or tickets');
      }
      throw error;
    }
  }

  listByOrganizer(organizerId: string) {
    return this.eventDao.findByOrganizer(organizerId);
  }

  async createForOrganizer(organizerId: string, data: CreateEventDto) {
    let organizerName = 'Organizer';
    if (this.userRepository) {
      const organizer = await this.userRepository.findOne({ where: { id: organizerId } });
      if (!organizer || organizer.role !== UserRole.ORGANIZER) {
        throw new BadRequestException('Organizer not found');
      }
      organizerName = `${organizer.firstName} ${organizer.lastName}`;
    }

    const event = this.eventFactory.createEvent({
      id: randomUUID(),
      organizerId,
      organizerName,
      status: EventStatus.DRAFT,
      registered: 0,
      featured: false,
      ticketTypes: [],
    });
    await this.applyData(event, data);
    return this.eventDao.save(event);
  }

  private async owned(eventId: string, organizerId: string): Promise<Event> {
    const event = await this.eventDao.findOne(eventId);
    if (event.organizerId !== organizerId) {
      throw new ForbiddenException('Not your event');
    }
    return event;
  }

  async updateOwned(organizerId: string, eventId: string, data: UpdateEventDto) {
    const event = await this.owned(eventId, organizerId);
    if (event.status === EventStatus.CANCELLED || event.status === EventStatus.COMPLETED) {
      throw new ConflictException(`Cannot edit a ${event.status} event`);
    }
    await this.applyData(event, data);
    return this.eventDao.save(event);
  }

  async publishOwned(organizerId: string, eventId: string) {
    const event = await this.owned(eventId, organizerId);
    if (event.status !== EventStatus.DRAFT) {
      throw new ConflictException(`Only draft events can be published (current: ${event.status})`);
    }
    if (!event.ticketTypes?.length) {
      throw new BadRequestException('An event needs at least one ticket type to be published');
    }
    event.status = EventStatus.PUBLISHED;
    const saved = await this.eventDao.save(event);

    const organizer = this.userRepository
      ? await this.userRepository.findOne({ where: { id: organizerId } })
      : null;

    const payload = {
      eventId: saved.id,
      title: saved.title,
      date: saved.date,
      organizerEmail: organizer?.email,
    };

    if (this.outbox) {
      await this.outbox.enqueue('event.created', payload);
    } else if (this.client) {
      this.client.emit('event.created', payload);
    }

    return saved;
  }

  /**
   * Observer: otros módulos (órdenes) se suscriben a la cancelación de un evento sin que eventos
   * dependa de ellos. Así no se crea un ciclo de módulos EventsModule ↔ OrdersModule.
   */
  onEventCancelled(handler: EventCancellationHandler) {
    this.cancellationHandlers.push(handler);
  }

  async cancelOwned(organizerId: string, eventId: string) {
    const event = await this.owned(eventId, organizerId);
    if (event.status === EventStatus.CANCELLED || event.status === EventStatus.COMPLETED) {
      throw new ConflictException(`Event is already ${event.status}`);
    }
    event.status = EventStatus.CANCELLED;
    const saved = await this.eventDao.save(event);

    // Antes solo cambiaba el estado: las órdenes pagadas no se reembolsaban y las entradas seguían valiendo.
    const sales = { cancelledOrders: 0, refundedOrders: 0, failedOrders: 0 };
    for (const handler of this.cancellationHandlers) {
      const result = await handler(saved.id);
      sales.cancelledOrders += result.cancelledOrders;
      sales.refundedOrders += result.refundedOrders;
      sales.failedOrders += result.failedOrders;
    }
    return Object.assign(saved, { sales });
  }

  // Registra entradas vendidas en el tipo de entrada y en el contador del evento de forma atómica.
  async registerSale(eventId: string, ticketTypeId: string, quantity: number, manager?: EntityManager) {
    const run = async (em?: EntityManager) => {
      const event = em
        ? await em
            .getRepository(Event)
            .createQueryBuilder('event')
            .setLock('pessimistic_write')
            .where(UUID_REGEX.test(eventId) ? 'event.id = :id' : 'event.legacyId = :id', { id: eventId })
            .getOne()
        : await this.eventDao.findOne(eventId);
      if (!event) throw new NotFoundException('Event not found');

      const ticketType = event.ticketTypes.find(
        ticket => ticket.id === ticketTypeId || ticket.name === ticketTypeId,
      );
      if (ticketType) {
        if (ticketType.sold + quantity > ticketType.totalQuantity) {
          throw new ConflictException(`Not enough "${ticketType.name}" tickets available`);
        }
        ticketType.sold += quantity;
        ticketType.status = ticketType.sold >= ticketType.totalQuantity ? 'VENDIDO' : 'DISPONIBLE';
        event.ticketTypes = [...event.ticketTypes];
      }
      event.registered += quantity;
      return em ? em.getRepository(Event).save(event) : this.eventDao.save(event);
    };

    if (manager) return run(manager);
    if (this.dataSource) return this.dataSource.transaction(run);
    return run(undefined);
  }

  // Revierte una venta (reembolso): resta lo vendido sin bajar de cero de forma atómica.
  async releaseSale(eventId: string, ticketTypeId: string, quantity: number, manager?: EntityManager) {
    const run = async (em?: EntityManager) => {
      const event = em
        ? await em
            .getRepository(Event)
            .createQueryBuilder('event')
            .setLock('pessimistic_write')
            .where(UUID_REGEX.test(eventId) ? 'event.id = :id' : 'event.legacyId = :id', { id: eventId })
            .getOne()
        : await this.eventDao.findOne(eventId);
      if (!event) throw new NotFoundException('Event not found');

      const ticketType = event.ticketTypes.find(
        ticket => ticket.id === ticketTypeId || ticket.name === ticketTypeId,
      );
      if (ticketType) {
        ticketType.sold = Math.max(0, ticketType.sold - quantity);
        ticketType.status = ticketType.sold >= ticketType.totalQuantity ? 'VENDIDO' : 'DISPONIBLE';
        event.ticketTypes = [...event.ticketTypes];
      }
      event.registered = Math.max(0, event.registered - quantity);
      return em ? em.getRepository(Event).save(event) : this.eventDao.save(event);
    };

    if (manager) return run(manager);
    if (this.dataSource) return this.dataSource.transaction(run);
    return run(undefined);
  }

  private async applyData(event: Event, data: UpdateEventDto) {
    const { ticketTypes, ...rest } = data;
    // Los DTO transformados traen las propiedades no enviadas como undefined: no deben pisar datos.
    const fields = Object.fromEntries(Object.entries(rest).filter(([, value]) => value !== undefined)) as typeof rest;
    const locationChanged = fields.location !== undefined && fields.location !== event.location;
    Object.assign(event, fields);

    if (event.endDate && new Date(event.endDate).getTime() < new Date(event.date).getTime()) {
      throw new BadRequestException('endDate must be after date');
    }
    if (data.duration === undefined && (data.date !== undefined || data.endDate !== undefined || !event.duration)) {
      event.duration = this.durationFrom(event);
    }
    if (ticketTypes) event.ticketTypes = this.mergeTicketTypes(event, ticketTypes);
    if (event.capacity < (event.registered ?? 0)) {
      throw new BadRequestException(`capacity cannot be lower than tickets already sold (${event.registered})`);
    }
    if (locationChanged) Object.assign(event, await this.geocode(event.location));
  }

  private durationFrom(event: Event) {
    if (!event.endDate) return 60;
    const minutes = Math.round((new Date(event.endDate).getTime() - new Date(event.date).getTime()) / 60000);
    return Math.max(1, minutes);
  }

  // Conserva lo vendido de cada tipo existente: el cliente no puede modificar "sold".
  private mergeTicketTypes(event: Event, incoming: TicketTypeDto[]): EventTicketType[] {
    // La lista enviada reemplaza a la anterior: un tipo con ventas no puede desaparecer
    // (las entradas emitidas quedarían apuntando a un tipo inexistente y los reportes no cerrarían).
    for (const current of event.ticketTypes ?? []) {
      if ((current.sold ?? 0) > 0 && !incoming.some(ticket => ticket.id === current.id)) {
        throw new ConflictException(
          `Ticket type "${current.name}" cannot be removed: it already has ${current.sold} tickets sold`,
        );
      }
    }
    return incoming.map(ticket => {
      const existing = event.ticketTypes?.find(current => current.id === ticket.id);
      const sold = existing?.sold ?? 0;
      if (ticket.totalQuantity < sold) {
        throw new BadRequestException(`Ticket type "${ticket.name}" cannot have fewer tickets than already sold (${sold})`);
      }
      return {
        id: ticket.id ?? randomUUID(),
        eventId: event.legacyId ?? event.id,
        name: ticket.name,
        description: ticket.description ?? ticket.name,
        price: ticket.price,
        totalQuantity: ticket.totalQuantity,
        sold,
        status: sold >= ticket.totalQuantity ? 'VENDIDO' : 'DISPONIBLE',
      };
    });
  }

  private async geocode(location: string | null) {
    if (!location) return { lat: null, lon: null };
    const baseUrl = process.env.GEOCODING_URL || 'https://nominatim.openstreetmap.org/search';
    const separator = baseUrl.includes('?') ? '&' : '?';
    try {
      const res = await fetch(`${baseUrl}${separator}format=json&limit=1&q=${encodeURIComponent(location)}`, {
        headers: { 'User-Agent': 'EventHub/1.0 (proyecto academico UADE)' },
        signal: AbortSignal.timeout(GEOCODING_TIMEOUT_MS),
      });
      const json = (await res.json()) as Array<{ lat: string; lon: string }>;
      if (json.length > 0) return { lat: parseFloat(json[0].lat), lon: parseFloat(json[0].lon) };
    } catch {
      this.logger.warn(`Geocoding failed for "${location}"`);
    }
    return { lat: null, lon: null };
  }
}
