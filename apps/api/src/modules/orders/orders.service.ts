import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  GatewayTimeoutException,
  GoneException,
  HttpException,
  HttpStatus,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
  PreconditionFailedException,
  ServiceUnavailableException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { createHash } from 'node:crypto';
import { DataSource, In, Repository, type EntityManager } from 'typeorm';
import { ClientProxy } from '@nestjs/microservices';
import { Order, OrderStatus } from './entities/order.entity.js';
import { OrderItem } from './entities/order-item.entity.js';
import { CreateOrderDto } from './dto/create-order.dto.js';
import { EventDao } from '../events/event.dao.js';
import { EventsService, type EventCancellationResult } from '../events/events.service.js';
import { Event, EventStatus } from '../events/entities/event.entity.js';
import { InventoryService } from '../inventory/inventory.service.js';
import { PaymentsService } from '../payments/payments.service.js';
import { TicketsService } from '../tickets/tickets.service.js';
import { OutboxService } from '../../common/broker/outbox.service.js';
import { UserRole } from '../identity/entities/user.entity.js';
import { TicketStatus, type Ticket } from '../tickets/entities/ticket.entity.js';

export type Buyer = { sub: string; email: string };
export type Actor = { sub: string; role?: string };

export type BackofficeOrder = {
  id: string;
  status: OrderStatus;
  total: number;
  paymentMethod: 'card' | 'mercadopago' | null;
  mpPaymentId: string | null;
  createdAt: Date;
  updatedAt: Date;
  buyer: { id: string; name: string; email: string | null };
  event: { id: string; legacyId: string | null; title: string } | null;
  items: Array<{ eventId: string; ticketTypeId: string | null; ticketType: string; quantity: number; unitPrice: number; subtotal: number }>;
  tickets: Array<{ id: string; code: string; eventId: string; ticketType: string | null; status: string; scannedAt: Date | null }>;
};

// Tope de filas por consulta del backoffice (las más recientes primero).
const BACKOFFICE_ORDERS_LIMIT = 500;

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// Cupo que se vuelve a tomar cuando el pago de Mercado Pago llega con la reserva vencida: se confirma enseguida.
const LATE_PAYMENT_HOLD_MS = 60 * 1000;
const EVENT_CLOSED_LABEL: Partial<Record<EventStatus, string>> = {
  [EventStatus.CANCELLED]: 'fue cancelado',
  [EventStatus.COMPLETED]: 'ya finalizó',
  [EventStatus.DRAFT]: 'no está publicado',
};
// Igual al default de la columna events.maxTicketsPerUser.
const DEFAULT_MAX_TICKETS_PER_USER = 10;
const ORDER_STATUS_LABEL: Partial<Record<OrderStatus, string>> = {
  [OrderStatus.CANCELLED]: 'cancelada',
  [OrderStatus.REFUNDED]: 'reembolsada',
};

/**
 * Flujo de compra: crear orden (toma HOLD de inventario, precios del servidor)
 * → pagar (adapter SOAP) → confirmar HOLD, registrar venta y emitir tickets.
 */
@Injectable()
export class OrdersService {
  private readonly logger = new Logger(OrdersService.name);

  constructor(
    @InjectRepository(Order)
    private orderRepo: Repository<Order>,
    @Inject('NOTIFICATIONS_SERVICE') private rabbitClient: ClientProxy,
    @Optional() private readonly eventDao?: EventDao,
    @Optional() private readonly eventsService?: EventsService,
    @Optional() private readonly inventory?: InventoryService,
    @Optional() private readonly payments?: PaymentsService,
    @Optional() private readonly tickets?: TicketsService,
    @Optional() private readonly outbox?: OutboxService,
    // Sin @Optional: si la inyección falla, la app no arranca (antes quedaba undefined y se perdían transacciones y bloqueos).
    private readonly dataSource?: DataSource,
  ) {}

  private async runInTransaction<T>(work: (manager?: EntityManager) => Promise<T>): Promise<T> {
    if (this.dataSource) {
      return this.dataSource.transaction(manager => work(manager));
    }
    return work(undefined);
  }

  private computeIdempotencyHash(dto: CreateOrderDto): string {
    const normalized = (dto.items ?? [])
      .map(item => ({
        eventId: item.eventId,
        ticketType: item.ticketType,
        quantity: item.quantity,
      }))
      .sort((a, b) => `${a.eventId}:${a.ticketType}`.localeCompare(`${b.eventId}:${b.ticketType}`));
    return createHash('sha256').update(JSON.stringify(normalized)).digest('hex');
  }

  /**
   * Publica por outbox cuando esta disponible (no se pierde si el broker cae).
   * En tests unitarios sin outbox conserva el emit directo historico.
   */
  private async publish(topic: string, payload: Record<string, unknown>, manager?: EntityManager) {
    if (this.outbox) {
      await this.outbox.enqueue(topic, payload, manager);
      return;
    }
    try {
      this.rabbitClient.emit(topic, payload);
    } catch (err) {
      this.logger.warn(`Failed to emit ${topic} to broker: ${err}`);
    }
  }

  /**
   * Idempotency-Key concurrente: los requests con la misma clave del mismo usuario se encolan.
   * El segundo encuentra la orden ya creada y la devuelve sin tomar otra reserva; antes cada
   * duplicado tomaba un HOLD propio y podía chocar con el tope de reservas por usuario (409).
   * La cola vive en memoria, igual que los HOLD: el sistema corre en una sola instancia.
   */
  private readonly idempotencyQueue = new Map<string, Promise<unknown>>();

  async create(
    buyerOrUserId: string | Buyer,
    createOrderDto: CreateOrderDto,
    idempotencyKey?: string,
  ): Promise<Order> {
    if (!idempotencyKey) return this.createOrder(buyerOrUserId, createOrderDto);
    const userId = typeof buyerOrUserId === 'string' ? buyerOrUserId : buyerOrUserId.sub;
    const lockKey = `${userId}:${idempotencyKey}`;
    const previous = this.idempotencyQueue.get(lockKey) ?? Promise.resolve();
    const current = previous
      .catch(() => undefined)
      .then(() => this.createOrder(buyerOrUserId, createOrderDto, idempotencyKey));
    this.idempotencyQueue.set(lockKey, current);
    try {
      return await current;
    } finally {
      if (this.idempotencyQueue.get(lockKey) === current) this.idempotencyQueue.delete(lockKey);
    }
  }

  private async createOrder(
    buyerOrUserId: string | Buyer,
    createOrderDto: CreateOrderDto,
    idempotencyKey?: string,
  ): Promise<Order> {
    const userId = typeof buyerOrUserId === 'string' ? buyerOrUserId : buyerOrUserId.sub;
    const userEmail = typeof buyerOrUserId === 'string' ? 'user@example.com' : buyerOrUserId.email;

    const idempotencyHash = idempotencyKey ? this.computeIdempotencyHash(createOrderDto) : undefined;

    // REST Idempotency: Check if an order with this idempotency key already exists
    if (idempotencyKey) {
      const existing = await this.orderRepo.findOne({
        where: { idempotencyKey, userId },
        relations: { items: true },
      });
      if (existing) {
        if (existing.idempotencyHash && existing.idempotencyHash !== idempotencyHash) {
          throw new UnprocessableEntityException('Idempotency-Key reused with a different request payload');
        }
        this.logger.log(`Idempotent request detected. Returning existing order ${existing.id} for key ${idempotencyKey}`);
        return existing;
      }
    }

    let items: OrderItem[] = [];
    const holds: Order['holds'] = [];

    // Si eventDao e inventory están disponibles, usamos la lógica de validación de eventos y stock
    if (this.eventDao && this.inventory) {
      const lines = new Map<string, OrderItem>();
      const perEventLimit = new Map<string, { title: string; max: number }>();
      for (const itemDto of createOrderDto.items) {
        const event = await this.eventDao.findOne(itemDto.eventId);
        if (event) {
          perEventLimit.set(event.id, { title: event.title, max: event.maxTicketsPerUser ?? DEFAULT_MAX_TICKETS_PER_USER });
        }
        if (!event || event.status !== EventStatus.PUBLISHED) {
          throw new BadRequestException(`Event "${event?.title || itemDto.eventId}" is not on sale`);
        }
        // La venta cierra cuando el evento empieza: no se venden entradas de eventos ya realizados.
        if (event.date && new Date(event.date).getTime() <= Date.now()) {
          throw new ConflictException(`Event "${event.title}" has already started; tickets are no longer on sale`);
        }
        const ticketType = event.ticketTypes?.find(ticket => ticket.id === itemDto.ticketType || ticket.name === itemDto.ticketType);
        if (!ticketType) {
          throw new BadRequestException(`Ticket type "${itemDto.ticketType}" does not exist for event "${event.title}"`);
        }

        const key = `${event.id}:${ticketType.id}`;
        const item = lines.get(key) ?? Object.assign(new OrderItem(), {
          eventId: event.id,
          ticketTypeId: ticketType.id,
          ticketType: ticketType.name,
          quantity: 0,
          unitPrice: Number(ticketType.price),
        });
        item.quantity += itemDto.quantity;
        if (item.quantity > ticketType.totalQuantity - ticketType.sold) {
          throw new ConflictException(`Not enough "${ticketType.name}" tickets available`);
        }
        item.subtotal = item.quantity * item.unitPrice;
        lines.set(key, item);
      }
      items = [...lines.values()];
      // Una orden = un evento (como la arma la web). Con varios eventos, cancelar uno reembolsaba
      // la orden entera, incluidas entradas de otro evento y quizá de otro organizador.
      if (new Set(items.map(item => item.eventId)).size > 1) {
        throw new BadRequestException('Una orden solo puede incluir entradas de un mismo evento');
      }
      await this.assertTicketsPerUserLimit(userId, items, perEventLimit);

      try {
        for (const item of items) {
          const hold = await this.inventory.createHold(
            item.eventId,
            userId,
            item.quantity,
            undefined,
            item.ticketTypeId ?? undefined,
          );
          holds.push({ eventId: item.eventId, holdId: hold.id, expiresAt: hold.expiresAt });
        }
      } catch (error) {
        await this.releaseHolds(holds, userId);
        throw error;
      }
    } else {
      // Fallback para tests unitarios y llamadas directas
      items = createOrderDto.items.map(itemDto => {
        const item = new OrderItem();
        item.eventId = itemDto.eventId;
        item.ticketType = itemDto.ticketType;
        item.quantity = itemDto.quantity;
        item.unitPrice = itemDto.unitPrice ?? 0;
        item.subtotal = item.quantity * item.unitPrice;
        return item;
      });
    }

    const order = new Order();
    order.userId = userId;
    order.items = items;
    order.holds = holds;
    order.total = items.reduce((sum, item) => sum + (item.subtotal || item.quantity * item.unitPrice), 0);
    order.status = OrderStatus.PENDING;
    order.idempotencyKey = idempotencyKey;
    order.idempotencyHash = idempotencyHash;
    order.version = 1;

    let savedOrder: Order;
    try {
      savedOrder = await this.runInTransaction(async manager => {
        const repo = manager ? manager.getRepository(Order) : this.orderRepo;
        const persisted = await repo.save(order);
        await this.publish('order.created', {
          orderId: persisted.id,
          userId,
          userEmail,
          total: Number(persisted.total),
          status: persisted.status,
          expiresAt: holds[0]?.expiresAt,
        }, manager);
        return persisted;
      });
    } catch (error: any) {
      const code = error?.driverError?.code ?? error?.code;
      if (code === '23505' && idempotencyKey) {
        await this.releaseHolds(holds, userId);
        const existing = await this.orderRepo.findOne({
          where: { idempotencyKey, userId },
          relations: { items: true },
        });
        if (existing) {
          if (existing.idempotencyHash && existing.idempotencyHash !== idempotencyHash) {
            throw new UnprocessableEntityException('Idempotency-Key reused with a different request payload');
          }
          return existing;
        }
      }
      await this.releaseHolds(holds, userId);
      throw error;
    }

    this.logger.log(`Order created: ${savedOrder.id} for user ${userId}`);
    return savedOrder;
  }

  async pay(orderId: string, buyer: Buyer, card?: string) {
    const userId = buyer.sub;

    // Si la reserva venció, la orden se cancela y el error se lanza DESPUÉS de confirmar la transacción:
    // lanzarlo adentro revertía la cancelación. (Solo mira memoria: no pide otra conexión a la base.)
    let rejection: HttpException | undefined;
    const rejectIfNotPayable = async (candidate: Order, manager?: EntityManager): Promise<boolean> => {
      if (this.inventory && candidate.holds && candidate.holds.length > 0) {
        if (candidate.holds.some(hold => !this.inventory!.isHoldActive(hold.holdId, userId))) {
          await this.cancelPending(candidate, manager);
          rejection = new GoneException('Reservation expired; the order was cancelled');
          return true;
        }
      }
      return false;
    };

    // Fase 1: Bloquear la orden con FOR UPDATE antes de cobrar para evitar doble cobro concurrente.
    let order: Order;
    if (this.dataSource) {
      order = await this.dataSource.transaction(async manager => {
        const locked = await manager
          .getRepository(Order)
          .createQueryBuilder('order')
          .setLock('pessimistic_write')
          .where('order.id = :id', { id: orderId })
          .getOne();

        if (!locked) throw new NotFoundException('Order not found');
        if (locked.userId !== userId) {
          throw new ForbiddenException('Acceso denegado: No posee permisos para acceder a este recurso');
        }
        if (locked.status === OrderStatus.PROCESSING) {
          throw new ConflictException('Order payment is already in progress');
        }
        if (locked.status !== OrderStatus.PENDING) {
          throw new ConflictException(`Order is already ${locked.status}`);
        }

        locked.items = await manager.getRepository(OrderItem).find({ where: { orderId } });

        if (await rejectIfNotPayable(locked, manager)) return locked;

        locked.startProcessing();
        return manager.getRepository(Order).save(locked);
      });
    } else {
      order = await this.findOne(orderId, userId);
      if (!order) throw new NotFoundException('Order not found');
      if (order.status !== OrderStatus.PENDING) {
        throw new ConflictException(`Order is already ${order.status}`);
      }
      await rejectIfNotPayable(order);
    }
    if (rejection) throw rejection;

    // Fase 1b: ¿el evento sigue a la venta? Se consulta FUERA de la transacción de bloqueo. Adentro pedía una
    // segunda conexión al pool mientras retenía la primera: con muchos pagos simultáneos (k6, 50 usuarios)
    // todas las conexiones quedaban tomadas esperando otra y la API se congelaba. La orden ya está en
    // PROCESSING, así que ningún otro pago puede tomarla mientras tanto.
    const closed = await this.saleClosedReason(order);
    if (closed) {
      await this.cancelPending(order);
      throw new ConflictException(`${closed} La orden fue cancelada y no se cobró.`);
    }

    // Fase 2: Cobrar en la pasarela externa con la orden ya bloqueada en PROCESSING.
    if (this.payments && card) {
      const revertToPending = async () => {
        if (order.status === OrderStatus.PROCESSING) {
          order.status = OrderStatus.PENDING;
          if (this.dataSource) {
            await this.orderRepo.update({ id: order.id, status: OrderStatus.PROCESSING }, { status: OrderStatus.PENDING });
          } else {
            await this.orderRepo.save(order);
          }
        }
      };

      if (typeof (this.payments as any).processOrderPayment === 'function') {
        let paymentRes: Awaited<ReturnType<PaymentsService['processOrderPayment']>>;
        try {
          paymentRes = await (this.payments as PaymentsService).processOrderPayment({
            orderId: order.id,
            amount: Number(order.total),
            cardNumber: card,
            cardHolder: buyer.email,
          });
        } catch (err) {
          await revertToPending();
          throw err;
        }

        if (!paymentRes.success) {
          if (paymentRes.faultType === 'TIMEOUT') {
            await revertToPending();
            throw new GatewayTimeoutException({
              statusCode: HttpStatus.GATEWAY_TIMEOUT,
              message: 'La pasarela de pagos superó el tiempo máximo de espera (5s). Tu orden permanece en estado pending para reintentar.',
              orderId: order.id,
              code: paymentRes.code,
              retryAfter: 30,
            });
          }
          if (paymentRes.faultType === 'TECHNICAL_FAULT') {
            await revertToPending();
            throw new ServiceUnavailableException({
              statusCode: HttpStatus.SERVICE_UNAVAILABLE,
              message: 'La pasarela de pagos no está disponible temporalmente. Tu orden permanece en estado pending para reintentar.',
              orderId: order.id,
              code: paymentRes.code,
              retryAfter: 30,
            });
          }
          await this.runInTransaction(manager => this.cancelPending(order, manager));
          throw new HttpException(
            { statusCode: HttpStatus.PAYMENT_REQUIRED, message: paymentRes.reason || 'Payment declined; the order was cancelled', orderId: order.id },
            HttpStatus.PAYMENT_REQUIRED,
          );
        }
      } else {
        let approved: boolean;
        try {
          approved = await this.payments.processPayment(Number(order.total), card);
        } catch (err) {
          await revertToPending();
          throw err;
        }
        if (!approved) {
          await this.runInTransaction(manager => this.cancelPending(order, manager));
          throw new HttpException(
            { statusCode: HttpStatus.PAYMENT_REQUIRED, message: 'Payment declined; the order was cancelled', orderId: order.id },
            HttpStatus.PAYMENT_REQUIRED,
          );
        }
      }
    }

    // Fase 3: Confirmar holds, pasar a PAID, registrar venta, emitir tickets y encolar outbox en la misma transacción.
    order.paymentMethod = 'card';
    return this.finalizePaidOrder(order, buyer);
  }

  /**
   * Con `outerManager` corre dentro de una transacción ya abierta (Mercado Pago: bloqueo, cupo y entradas
   * en una sola transacción, así un fallo no deja la orden a medio procesar). Sin él abre la suya.
   */
  private async finalizePaidOrder(order: Order, buyer: Buyer, outerManager?: EntityManager) {
    const userId = buyer.sub;
    // El inventario usa sus propias conexiones (no participa de la transacción). Confirmar las reservas
    // ADENTRO de la transacción pedía una segunda conexión con la primera tomada (riesgo de agotar el pool
    // bajo carga). Sin transacción externa se confirman antes y, si la transacción falla, se repone el cupo.
    const committed: Array<{ eventId: string; quantity: number }> = [];
    const commitHolds = async () => {
      if (!this.inventory || !order.holds) return;
      for (const hold of order.holds) {
        const result = await this.inventory.commitHold(hold.eventId, hold.holdId, userId);
        committed.push({ eventId: hold.eventId, quantity: Number(result?.quantity ?? 0) });
      }
    };
    const work = async (manager?: EntityManager) => {
      if (outerManager) await commitHolds();

      order.pay();
      const repo = manager ? manager.getRepository(Order) : this.orderRepo;
      await repo.save(order);

      const tickets: any[] = [];
      if (this.eventsService && this.tickets) {
        for (const item of order.items) {
          await this.eventsService.registerSale(
            item.eventId,
            item.ticketTypeId ?? '',
            item.quantity,
            ...(manager ? [manager] : []),
          );
          tickets.push(
            ...await this.tickets.emit(
              order.id,
              item.eventId,
              userId,
              item.quantity,
              item.ticketType,
              ...(manager ? [manager] : []),
            ),
          );
        }
      }

      await this.publish('order.paid', {
        orderId: order.id,
        userId,
        userEmail: buyer.email,
        total: Number(order.total),
        ticketCodes: tickets.map(ticket => ticket.code),
      }, manager);

      return tickets;
    };
    let result: any[];
    if (outerManager) {
      result = await work(outerManager);
    } else {
      await commitHolds();
      try {
        result = await this.runInTransaction(work);
      } catch (error) {
        // Compensación: la venta no se registró, el cupo confirmado vuelve al inventario.
        for (const hold of committed) {
          if (hold.quantity <= 0) continue;
          await this.inventory?.restock(hold.eventId, hold.quantity).catch(restockError =>
            this.logger.error(`Orden ${order.id}: no se pudo reponer el cupo tras un fallo: ${(restockError as Error).message}`),
          );
        }
        throw error;
      }
    }

    this.logger.log(`Order paid: ${order.id} (${result.length} tickets)`);
    return { ...order, tickets: result };
  }

  async createMercadoPagoPreference(orderId: string, buyer: Buyer, backUrlBase: string) {
    if (!this.payments || typeof (this.payments as PaymentsService).createMercadoPagoPreference !== 'function') {
      throw new ServiceUnavailableException('Servicio de Mercado Pago no disponible');
    }

    const order = await this.findOne(orderId, buyer.sub);
    if (order.status !== OrderStatus.PENDING) {
      throw new ConflictException(`Order is already ${order.status}`);
    }
    if (this.inventory && order.holds && order.holds.length > 0) {
      if (order.holds.some(hold => !this.inventory!.isHoldActive(hold.holdId, buyer.sub))) {
        await this.cancelPending(order);
        throw new GoneException('Reservation expired; the order was cancelled');
      }
    }

    const totalQty = order.items?.reduce((sum, item) => sum + item.quantity, 0) ?? 1;
    const title = `EventHub · ${totalQty} entrada${totalQty === 1 ? '' : 's'} (Orden ${order.id.slice(0, 8)})`;

    return (this.payments as PaymentsService).createMercadoPagoPreference({
      orderId: order.id,
      title,
      amount: Number(order.total),
      payerEmail: buyer.email,
      backUrlBase,
    });
  }

  /**
   * Vuelta del comprador desde Checkout Pro. Consulta el pago en Mercado Pago (nunca confía en la URL)
   * y lo liquida con las mismas reglas que el webhook.
   */
  async confirmMercadoPagoPayment(orderId: string, paymentId: string, buyer: Buyer) {
    const payments = this.requireMercadoPago();

    const existing = await this.findOne(orderId, buyer.sub);
    // Reintento con el mismo pago (u orden histórica sin datos de cobro): idempotente, sin llamar a MP.
    // Una orden cobrada con tarjeta NO entra acá: el pago de MP se consulta y, si está aprobado, se devuelve.
    if (existing.status === OrderStatus.PAID && (existing.mpPaymentId === paymentId || this.isLegacyPaidOrder(existing))) {
      return this.withOrderTickets(existing, buyer.sub);
    }

    const mpPayment = await payments.verifyMercadoPagoPayment(paymentId);
    return this.settleMercadoPagoPayment(orderId, mpPayment, buyer);
  }

  /**
   * Webhook de Mercado Pago (notification_url). El aviso solo trae el id del pago: el estado, la orden,
   * el importe y la moneda se leen de la API de Mercado Pago con el token propio, así que un aviso
   * falsificado no puede pagar nada. Los rechazos definitivos responden 200 (MP no reintenta);
   * los errores transitorios se propagan como 5xx para que Mercado Pago vuelva a avisar.
   */
  async handleMercadoPagoNotification(paymentId: string): Promise<{ processed: boolean; status: string }> {
    const payments = this.requireMercadoPago();

    let mpPayment: Awaited<ReturnType<PaymentsService['verifyMercadoPagoPayment']>>;
    try {
      mpPayment = await payments.verifyMercadoPagoPayment(paymentId);
    } catch (error) {
      if (error instanceof UnprocessableEntityException) return { processed: false, status: 'payment_not_found' };
      throw error;
    }

    const orderId = mpPayment.externalReference;
    if (!orderId || !UUID_PATTERN.test(orderId)) return { processed: false, status: 'not_an_eventhub_payment' };
    if (mpPayment.status !== 'approved') return { processed: false, status: mpPayment.status };

    const order = await this.orderRepo.findOne({ where: { id: orderId }, relations: { user: true } });
    if (!order) return { processed: false, status: 'order_not_found' };
    if (order.status === OrderStatus.PAID && order.mpPaymentId === mpPayment.id) {
      return { processed: true, status: 'already_paid' };
    }

    try {
      await this.settleMercadoPagoPayment(orderId, mpPayment, { sub: order.userId, email: order.user?.email ?? '' });
      return { processed: true, status: 'paid' };
    } catch (error) {
      if (error instanceof HttpException && error.getStatus() < 500) {
        this.logger.warn(`Webhook de Mercado Pago, pago ${mpPayment.id} (orden ${orderId}): ${error.message}`);
        return { processed: true, status: 'rejected' };
      }
      throw error;
    }
  }

  private requireMercadoPago(): PaymentsService {
    if (!this.payments || typeof (this.payments as PaymentsService).verifyMercadoPagoPayment !== 'function') {
      throw new ServiceUnavailableException('Servicio de Mercado Pago no disponible');
    }
    return this.payments as PaymentsService;
  }

  /**
   * Convierte un pago de Mercado Pago en entradas. Reglas:
   * - el pago tiene que referir exactamente a esta orden y estar aprobado;
   * - importe y moneda tienen que ser los de la orden;
   * - bloqueo, cupo, cambio a PAID y emisión de entradas van en UNA transacción: si algo falla,
   *   la orden sigue pendiente y se puede reintentar (antes quedaba en `processing` para siempre);
   * - si la reserva venció, se vuelve a tomar el cupo; si ya no hay, se cancela la orden y se devuelve el pago;
   * - un pago aprobado que no puede dar entradas (orden cancelada, importe distinto, pago duplicado) se devuelve.
   */
  private async settleMercadoPagoPayment(
    orderId: string,
    mpPayment: Awaited<ReturnType<PaymentsService['verifyMercadoPagoPayment']>>,
    buyer: Buyer,
  ) {
    if (mpPayment.externalReference !== orderId) {
      throw new ConflictException('El pago de Mercado Pago no corresponde a esta orden');
    }
    if (mpPayment.status !== 'approved') {
      throw new HttpException(
        {
          statusCode: HttpStatus.PAYMENT_REQUIRED,
          message: `El pago en Mercado Pago no fue aprobado (estado: ${mpPayment.status})`,
          orderId,
        },
        HttpStatus.PAYMENT_REQUIRED,
      );
    }

    type Settlement = { kind: 'paid'; order: Order; tickets?: unknown[] } | { kind: 'refund'; reason: string };
    const settlement = await this.runInTransaction(async (manager): Promise<Settlement> => {
      const order = await this.lockOrderForUpdate(orderId, manager);
      if (order.userId !== buyer.sub) {
        throw new ForbiddenException('Acceso denegado: No posee permisos para acceder a este recurso');
      }

      if (order.status === OrderStatus.PAID) {
        if (order.mpPaymentId === mpPayment.id || this.isLegacyPaidOrder(order)) return { kind: 'paid', order };
        return {
          kind: 'refund',
          reason: order.paymentMethod === 'card'
            ? 'Esta orden ya estaba pagada con tarjeta.'
            : 'Esta orden ya estaba pagada con otro pago.',
        };
      }
      if (order.status === OrderStatus.PROCESSING) {
        throw new ServiceUnavailableException('La orden se está procesando con otro medio de pago. Reintentá en unos segundos.');
      }
      if (order.status !== OrderStatus.PENDING) {
        return { kind: 'refund', reason: `La orden ya estaba ${ORDER_STATUS_LABEL[order.status] ?? order.status}.` };
      }

      if (!this.paymentMatchesOrder(order, mpPayment)) {
        this.logger.warn(
          `Pago MP ${mpPayment.id} con importe ${mpPayment.amount} ${mpPayment.currency ?? '?'} para la orden ${orderId} de ${Number(order.total)} ${PaymentsService.MERCADO_PAGO_CURRENCY}`,
        );
        return { kind: 'refund', reason: 'El importe o la moneda del pago no coinciden con la orden.' };
      }

      if (manager) {
        order.items = await manager.getRepository(OrderItem).find({ where: { orderId } });
      }
      // El pago llegó con el evento cancelado o terminado: no se emiten entradas y se devuelve.
      const closed = await this.saleClosedReason(order);
      if (closed) {
        await this.releaseHolds(order.holds, order.userId);
        order.cancel();
        await (manager ? manager.getRepository(Order) : this.orderRepo).save(order);
        return { kind: 'refund', reason: `${closed} La orden fue cancelada.` };
      }
      if (!(await this.reserveForLatePayment(order, buyer.sub))) {
        order.cancel();
        await (manager ? manager.getRepository(Order) : this.orderRepo).save(order);
        return { kind: 'refund', reason: 'La reserva había vencido y ya no quedan entradas disponibles; la orden fue cancelada.' };
      }

      order.mpPaymentId = mpPayment.id;
      order.paymentMethod = 'mercadopago';
      const paid = await this.finalizePaidOrder(order, buyer, manager);
      return { kind: 'paid', order, tickets: paid.tickets };
    });

    if (settlement.kind === 'refund') {
      return this.refundMercadoPagoPayment(mpPayment.id, settlement.reason);
    }
    if (settlement.tickets) return { ...settlement.order, tickets: settlement.tickets };
    return this.withOrderTickets(settlement.order, buyer.sub);
  }

  /**
   * Orden pagada antes de que se registraran `mpPaymentId` y `paymentMethod`: no se sabe con qué se cobró,
   * así que un pago de Mercado Pago con su referencia se toma como el original (devolverlo podría dejar
   * entradas válidas sin cobro). Toda orden pagada desde este cambio tiene `paymentMethod`.
   */
  private isLegacyPaidOrder(order: Order): boolean {
    return !order.mpPaymentId && !order.paymentMethod;
  }

  private async lockOrderForUpdate(orderId: string, manager?: EntityManager): Promise<Order> {
    const order = manager
      ? await manager
          .getRepository(Order)
          .createQueryBuilder('order')
          .setLock('pessimistic_write')
          .where('order.id = :id', { id: orderId })
          .getOne()
      : await this.orderRepo.findOne({ where: { id: orderId }, relations: { items: true } });
    if (!order) throw new NotFoundException('Order not found');
    return order;
  }

  private paymentMatchesOrder(
    order: Order,
    mpPayment: Awaited<ReturnType<PaymentsService['verifyMercadoPagoPayment']>>,
  ): boolean {
    const expectedCents = Math.round(Number(order.total) * 100);
    const paidCents = Math.round(Number(mpPayment.amount) * 100);
    const currency = (mpPayment.currency ?? '').toUpperCase();
    return paidCents === expectedCents && currency === PaymentsService.MERCADO_PAGO_CURRENCY;
  }

  /**
   * El pago en Mercado Pago puede llegar después de los 5 minutos de la reserva (o después de reiniciar
   * la API, que pierde las reservas en memoria). Si alguna reserva ya no está activa, se intenta tomar
   * el cupo de nuevo. Devuelve false si ya no hay entradas disponibles.
   */
  private async reserveForLatePayment(order: Order, userId: string): Promise<boolean> {
    if (!this.inventory || !order.holds?.length) return true;
    if (order.holds.every(hold => this.inventory!.isHoldActive(hold.holdId, userId))) return true;

    await this.releaseHolds(order.holds, userId);
    const fresh: Order['holds'] = [];
    try {
      for (const item of order.items ?? []) {
        const hold = await this.inventory.createHold(
          item.eventId,
          userId,
          item.quantity,
          LATE_PAYMENT_HOLD_MS,
          item.ticketTypeId ?? undefined,
        );
        fresh.push({ eventId: item.eventId, holdId: hold.id, expiresAt: hold.expiresAt });
      }
    } catch (error) {
      await this.releaseHolds(fresh, userId);
      if (error instanceof ConflictException) return false;
      throw error;
    }
    this.logger.log(`Orden ${order.id}: la reserva había vencido; se volvió a tomar el cupo para el pago de Mercado Pago`);
    order.holds = fresh;
    return true;
  }

  /** Siempre lanza: 409 si el pago se devolvió, 503 si Mercado Pago no lo aceptó (reintentar vuelve a devolverlo). */
  private async refundMercadoPagoPayment(paymentId: string, reason: string): Promise<never> {
    try {
      await (this.payments as PaymentsService).refundMercadoPagoPayment(paymentId);
    } catch (error) {
      this.logger.error(`No se pudo devolver el pago de Mercado Pago ${paymentId}: ${(error as Error).message}`);
      throw new ServiceUnavailableException(
        `${reason} No pudimos devolver el pago automáticamente; volvé a intentar en unos minutos.`,
      );
    }
    throw new ConflictException(`${reason} Devolvimos el pago en Mercado Pago.`);
  }

  private async withOrderTickets(order: Order, userId: string) {
    const tickets = this.tickets ? await this.tickets.findByUserId(userId) : [];
    return { ...order, tickets: tickets.filter(ticket => ticket.orderId === order.id) };
  }

  async cancel(orderId: string, userId: string) {
    const order = await this.findOne(orderId, userId);
    if (!order) throw new NotFoundException('Order not found');
    if (order.status !== OrderStatus.PENDING) {
      throw new ConflictException(`Only pending orders can be cancelled (current: ${order.status})`);
    }
    return this.cancelPending(order);
  }

  async findAllByUser(userId: string): Promise<Order[]> {
    return this.orderRepo.find({
      where: { userId },
      relations: { items: true },
      order: { createdAt: 'DESC' },
    });
  }

  /**
   * Ventas y pagos leídos de la base para el backoffice: el administrador ve todas las órdenes y el
   * organizador solo las de sus eventos. Antes los paneles mostraban datos locales del navegador,
   * así que una compra hecha desde otro dispositivo no aparecía nunca.
   */
  async listBackofficeOrders(actor: Actor, eventId?: string): Promise<BackofficeOrder[]> {
    if (!this.eventDao) return [];
    const isAdmin = actor.role === UserRole.ADMIN;
    let eventIds: string[] | null = null;
    if (eventId) {
      const event = await this.eventDao.findOne(eventId);
      if (!isAdmin && event.organizerId !== actor.sub) throw new ForbiddenException('Not your event');
      eventIds = [event.id];
    } else if (!isAdmin) {
      eventIds = (await this.eventDao.findByOrganizer(actor.sub)).map(event => event.id);
      if (eventIds.length === 0) return [];
    }

    const query = this.orderRepo
      .createQueryBuilder('o')
      .leftJoinAndSelect('o.items', 'item')
      // Solo datos de contacto del comprador: nunca el hash de la contraseña.
      .leftJoin('o.user', 'buyer')
      .addSelect(['buyer.id', 'buyer.firstName', 'buyer.lastName', 'buyer.email'])
      .orderBy('o.createdAt', 'DESC')
      .take(BACKOFFICE_ORDERS_LIMIT);
    if (eventIds) {
      query.where('o.id IN (SELECT si."orderId" FROM order_items si WHERE si."eventId" IN (:...eventIds))', { eventIds });
    }
    const orders = await query.getMany();
    if (orders.length === 0) return [];

    const orderEventIds = [...new Set(orders.flatMap(order => (order.items ?? []).map(item => item.eventId)))];
    const events = orderEventIds.length
      ? await this.orderRepo.manager.getRepository(Event).find({
        where: { id: In(orderEventIds) },
        select: { id: true, legacyId: true, title: true },
      })
      : [];
    const eventById = new Map(events.map(event => [event.id, event]));
    const tickets = this.tickets ? await this.tickets.findByOrderIds(orders.map(order => order.id)) : [];

    return orders.map(order => {
      const items = order.items ?? [];
      const event = eventById.get(items[0]?.eventId ?? '');
      return {
        id: order.id,
        status: order.status,
        total: Number(order.total),
        paymentMethod: order.paymentMethod ?? null,
        mpPaymentId: order.mpPaymentId ?? null,
        createdAt: order.createdAt,
        updatedAt: order.updatedAt,
        buyer: {
          id: order.userId,
          name: order.user ? `${order.user.firstName} ${order.user.lastName}`.trim() : 'Comprador',
          email: order.user?.email ?? null,
        },
        event: event ? { id: event.id, legacyId: event.legacyId ?? null, title: event.title } : null,
        items: items.map(item => ({
          eventId: item.eventId,
          ticketTypeId: item.ticketTypeId,
          ticketType: item.ticketType,
          quantity: item.quantity,
          unitPrice: Number(item.unitPrice),
          subtotal: Number(item.subtotal),
        })),
        tickets: tickets
          .filter(ticket => ticket.orderId === order.id)
          .map(ticket => ({
            id: ticket.id,
            code: ticket.code,
            eventId: ticket.eventId,
            ticketType: ticket.ticketType,
            status: ticket.status,
            scannedAt: ticket.scannedAt,
          })),
      };
    });
  }

  async findOne(id: string, userId: string, role?: string): Promise<Order> {
    const order = await this.orderRepo.findOne({
      where: { id },
      relations: { items: true },
    });

    if (!order) {
      throw new NotFoundException(`Order with ID ${id} not found`);
    }

    // OWASP BOLA / IDOR Verification
    if (order.userId !== userId && role !== 'admin') {
      throw new ForbiddenException('Acceso denegado: No posee permisos para acceder a este recurso');
    }

    return order;
  }

  async payOrder(id: string, userId: string): Promise<Order> {
    const order = await this.findOne(id, userId);
    order.pay();
    return this.orderRepo.save(order);
  }

  async cancelOrder(id: string, userId: string): Promise<Order> {
    const order = await this.findOne(id, userId);
    if (this.inventory && order.holds && order.status === OrderStatus.PENDING) {
      await this.releaseHolds(order.holds, order.userId);
    }
    order.cancel();
    return this.orderRepo.save(order);
  }

  /**
   * Reembolso (Eje D / patrón State). Solo lo puede hacer un administrador o el organizador
   * dueño de todos los eventos de la orden: el comprador no se reembolsa a sí mismo.
   * Cancela las entradas sin usar y devuelve el cupo dentro de la misma transacción ACID + Outbox.
   */
  async refundOrder(id: string, actor: Actor, expectedVersion?: string): Promise<Order> {
    return this.performRefund(id, actor, expectedVersion);
  }

  /**
   * `actor` null = reembolso del sistema (cancelación del evento): no se verifica quién lo pide.
   * Si la orden se pagó con Mercado Pago, el dinero se devuelve ANTES de confirmar el cambio:
   * si Mercado Pago falla, la transacción se revierte y la orden sigue pagada (antes se marcaba
   * reembolsada sin devolver nada).
   */
  private async performRefund(id: string, actor: Actor | null, expectedVersion?: string): Promise<Order> {
    return this.runInTransaction(async manager => {
      const repo = manager ? manager.getRepository(Order) : this.orderRepo;
      const order = manager
        ? await repo.createQueryBuilder('order').setLock('pessimistic_write').where('order.id = :id', { id }).getOne()
        : await repo.findOne({ where: { id }, relations: { items: true } });

      if (!order) throw new NotFoundException(`Order with ID ${id} not found`);
      if (manager) {
        order.items = await manager.getRepository(OrderItem).find({ where: { orderId: id } });
      }

      if (actor && actor.role !== UserRole.ADMIN) {
        const events = actor.role === UserRole.ORGANIZER && this.eventDao
          ? await Promise.all((order.items ?? []).map(item => this.eventDao!.findOne(item.eventId)))
          : [];
        const ownsAll = events.length > 0 && events.every(event => event.organizerId === actor.sub);
        if (!ownsAll) {
          throw new ForbiddenException('Only an administrator or the event organizer can refund an order');
        }
      }

      if (expectedVersion !== undefined && expectedVersion !== String(order.version)) {
        throw new PreconditionFailedException('Actualización concurrente rechazada: El ETag provisto está desactualizado.');
      }

      const issued = this.tickets ? await this.tickets.findByOrder(order.id) : [];
      if (issued.some(ticket => ticket.status === TicketStatus.USED || ticket.status === TicketStatus.SCANNED)) {
        throw new ConflictException('Cannot refund an order whose tickets were already used');
      }

      order.refund(); // State: solo PAID -> REFUNDED; cualquier otra transición responde 409.
      if (order.mpPaymentId) {
        try {
          await (this.payments as PaymentsService).refundMercadoPagoPayment(order.mpPaymentId);
        } catch (error) {
          this.logger.error(`Reembolso de la orden ${order.id}: Mercado Pago no devolvió el pago: ${(error as Error).message}`);
          throw new ServiceUnavailableException(
            'Mercado Pago no pudo devolver el pago. La orden sigue pagada; reintentá en unos minutos.',
          );
        }
      }
      const saved = await repo.save(order);

      // Se devuelve el cupo de las entradas que seguían activas: las que el comprador ya liberó
      // (PATCH /tickets/:id/cancel) devolvieron su lugar en ese momento y no se descuentan dos veces.
      // Con cancelUnusedByOrder se usan las entradas que ESTE reembolso canceló (UPDATE ... RETURNING),
      // no una lectura previa: una cancelación simultánea de una entrada no devuelve su lugar dos veces.
      let stillActive: Array<Pick<Ticket, 'eventId' | 'ticketType'>> = issued.filter(
        ticket => ticket.status !== TicketStatus.CANCELLED,
      );
      if (this.tickets && typeof this.tickets.cancelUnusedByOrder === 'function') {
        stillActive = await this.tickets.cancelUnusedByOrder(order.id, ...(manager ? [manager] : []));
      } else if (this.tickets) {
        await this.tickets.cancelByOrder(order.id, ...(manager ? [manager] : []));
      }
      for (const item of order.items ?? []) {
        const quantity = issued.length > 0
          ? Math.min(
              item.quantity,
              stillActive.filter(ticket =>
                ticket.eventId === item.eventId &&
                (!ticket.ticketType || !item.ticketType || ticket.ticketType === item.ticketType),
              ).length,
            )
          : item.quantity;
        if (quantity <= 0) continue;
        if (this.eventsService) {
          await this.eventsService.releaseSale(
            item.eventId,
            item.ticketTypeId ?? '',
            quantity,
            ...(manager ? [manager] : []),
          );
        }
        if (this.inventory) await this.inventory.restock(item.eventId, quantity);
      }

      await this.publish('order.refunded', {
        orderId: order.id,
        userId: order.userId,
        total: Number(order.total),
        refundedBy: actor?.sub ?? 'system:event-cancelled',
      }, manager);

      this.logger.log(`Order refunded: ${order.id} by ${actor?.role ?? 'system (event cancelled)'}`);
      return saved;
    });
  }

  /** Se suscribe a la cancelación de eventos (Observer en EventsService). */
  onModuleInit() {
    this.eventsService?.onEventCancelled?.(eventId => this.handleEventCancelled(eventId));
  }

  /**
   * Evento cancelado por su organizador: se cancelan las órdenes pendientes (liberan el cupo, no se cobró nada)
   * y se reembolsan las pagadas (devuelve el pago en Mercado Pago y cancela las entradas).
   * Un fallo en una orden no frena las demás: queda contado en `failedOrders` y se puede reintentar
   * con PATCH /orders/:id/refund.
   */
  async handleEventCancelled(eventId: string): Promise<EventCancellationResult> {
    const result: EventCancellationResult = { cancelledOrders: 0, refundedOrders: 0, failedOrders: 0 };
    const affected = await this.orderRepo
      .createQueryBuilder('order')
      .innerJoin('order.items', 'item', 'item.eventId = :eventId', { eventId })
      .leftJoinAndSelect('order.items', 'allItems')
      .where('order.status IN (:...statuses)', { statuses: [OrderStatus.PENDING, OrderStatus.PAID] })
      .getMany();

    for (const order of affected) {
      // Desde este cambio cada orden es de un solo evento. Una orden anterior con varios eventos no se
      // reembolsa entera (anularía entradas de otros eventos): queda contada para revisión manual.
      if ((order.items ?? []).some(item => item.eventId !== eventId)) {
        result.failedOrders += 1;
        this.logger.error(`Evento ${eventId} cancelado: la orden ${order.id} incluye otros eventos; requiere revisión manual`);
        continue;
      }
      try {
        if (order.status === OrderStatus.PENDING) {
          await this.runInTransaction(async manager => {
            const locked = await this.lockOrderForUpdate(order.id, manager);
            if (locked.status === OrderStatus.PENDING) await this.cancelPending(locked, manager);
          });
          result.cancelledOrders += 1;
        } else {
          await this.performRefund(order.id, null);
          result.refundedOrders += 1;
        }
      } catch (error) {
        result.failedOrders += 1;
        this.logger.error(`Evento ${eventId} cancelado: no se pudo cerrar la orden ${order.id}: ${(error as Error).message}`);
      }
    }
    this.logger.log(
      `Evento ${eventId} cancelado: ${result.cancelledOrders} órdenes pendientes canceladas, ${result.refundedOrders} reembolsadas, ${result.failedOrders} con error`,
    );
    return result;
  }

  /** Motivo por el que una orden ya no se puede cobrar (evento cancelado, despublicado o terminado), o null. */
  private async saleClosedReason(order: Order): Promise<string | null> {
    if (!this.eventDao) return null;
    for (const eventId of new Set((order.items ?? []).map(item => item.eventId))) {
      let event: Awaited<ReturnType<EventDao['findOne']>> | undefined;
      try {
        event = await this.eventDao.findOne(eventId);
      } catch (error) {
        if (!(error instanceof NotFoundException)) throw error;
      }
      if (!event) return 'El evento de la orden ya no existe.';
      if (event.status && event.status !== EventStatus.PUBLISHED) {
        return `El evento "${event.title}" ${EVENT_CLOSED_LABEL[event.status] ?? 'ya no está a la venta'}.`;
      }
      const end = event.endDate ?? event.date;
      if (end && new Date(end).getTime() <= Date.now()) return `El evento "${event.title}" ya terminó.`;
    }
    return null;
  }

  /**
   * Límite de entradas por cuenta y evento (events.maxTicketsPerUser). Cuenta las entradas vigentes y las
   * de órdenes pendientes con reserva activa (las abandonadas no bloquean al comprador).
   * Antes solo lo mostraba la web: una cuenta podía comprar sin límite por la API.
   */
  private async assertTicketsPerUserLimit(
    userId: string,
    items: OrderItem[],
    limits: Map<string, { title: string; max: number }>,
  ) {
    const requested = new Map<string, number>();
    for (const item of items) requested.set(item.eventId, (requested.get(item.eventId) ?? 0) + item.quantity);

    const tickets = this.tickets && typeof this.tickets.findByUserId === 'function'
      ? (await this.tickets.findByUserId(userId)) ?? []
      : [];
    const pending = ((await this.orderRepo.find({
      where: { userId, status: In([OrderStatus.PENDING, OrderStatus.PROCESSING]) },
      relations: { items: true },
    })) ?? []).filter(order =>
      order.status === OrderStatus.PROCESSING ||
      !this.inventory ||
      (order.holds ?? []).some(hold => this.inventory!.isHoldActive(hold.holdId, userId)),
    );

    for (const [eventId, quantity] of requested) {
      const limit = limits.get(eventId);
      if (!limit) continue;
      const owned = tickets.filter(ticket => ticket.eventId === eventId && ticket.status !== TicketStatus.CANCELLED).length;
      const reserved = pending
        .flatMap(order => order.items ?? [])
        .filter(item => item.eventId === eventId)
        .reduce((sum, item) => sum + item.quantity, 0);
      if (owned + reserved + quantity > limit.max) {
        throw new ConflictException(
          `Máximo ${limit.max} entradas por persona para "${limit.title}" (ya tenés ${owned + reserved}).`,
        );
      }
    }
  }

  private async cancelPending(order: Order, manager?: EntityManager) {
    if (this.inventory && order.holds) {
      await this.releaseHolds(order.holds, order.userId);
    }
    order.cancel();
    const repo = manager ? manager.getRepository(Order) : this.orderRepo;
    return repo.save(order);
  }

  private async releaseHolds(holds: Order['holds'], userId: string) {
    if (!this.inventory || !holds) return;
    for (const hold of holds) {
      if (!this.inventory.isHoldActive(hold.holdId, userId)) continue;
      await this.inventory.releaseHold(hold.eventId, hold.holdId, userId).catch(() => undefined);
    }
  }
}
