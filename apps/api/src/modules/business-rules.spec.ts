import { beforeEach, describe, expect, it, vi } from 'vitest';
import { BadRequestException, ConflictException, ForbiddenException, GoneException } from '@nestjs/common';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { OrdersService } from './orders/orders.service.js';
import { Order, OrderStatus } from './orders/entities/order.entity.js';
import { OrderItem } from './orders/entities/order-item.entity.js';
import { EventsService } from './events/events.service.js';
import { EventStatus } from './events/entities/event.entity.js';
import { TicketsService } from './tickets/tickets.service.js';
import { TicketsController } from './tickets/tickets.controller.js';
import { CheckInController } from './check-in/check-in.controller.js';
import { InventoryController } from './inventory/inventory.controller.js';
import { InventoryService } from './inventory/inventory.service.js';
import { IdentityService } from './identity/identity.service.js';
import { RegisterDto } from './identity/dto/auth.dto.js';
import { ROLES_KEY } from '../common/decorators/roles.decorator.js';
import { securityHeaders } from '../common/config/security-headers.js';

/**
 * Reglas de negocio y autorización corregidas tras la auditoría del 29/11/2026 (EVH-131 a EVH-137).
 */
const buyer = { sub: 'user-1', email: 'buyer@eventhub.com' };

const event = (overrides: Record<string, unknown> = {}) => ({
  id: 'evt-1',
  title: 'Argentina Tech Summit',
  status: EventStatus.PUBLISHED,
  organizerId: 'org-1',
  maxTicketsPerUser: 4,
  ticketTypes: [{ id: 'tt-1', name: 'General', price: 100, totalQuantity: 100, sold: 0 }],
  ...overrides,
});

const pendingOrder = (overrides: Partial<Order> = {}) =>
  Object.assign(new Order(), {
    id: 'ord-1',
    userId: 'user-1',
    status: OrderStatus.PENDING,
    total: 100,
    version: 1,
    holds: [{ eventId: 'evt-1', holdId: 'h-1', expiresAt: new Date(Date.now() + 60_000).toISOString() }],
    items: [Object.assign(new OrderItem(), { eventId: 'evt-1', ticketTypeId: 'tt-1', ticketType: 'General', quantity: 1, unitPrice: 100 })],
    ...overrides,
  });

describe('OrdersService: reglas de negocio de la auditoría', () => {
  let service: OrdersService;
  let orderRepo: any;
  let rabbitClient: any;
  let eventDao: any;
  let eventsService: any;
  let inventory: any;
  let payments: any;
  let tickets: any;

  beforeEach(() => {
    orderRepo = {
      save: vi.fn(async (order: any) => order),
      findOne: vi.fn(),
      find: vi.fn(async () => []),
    };
    rabbitClient = { emit: vi.fn() };
    eventDao = { findOne: vi.fn(async () => event()) };
    eventsService = {
      registerSale: vi.fn(async () => undefined),
      releaseSale: vi.fn(async () => undefined),
      onEventCancelled: vi.fn(),
    };
    inventory = {
      createHold: vi.fn(async () => ({ id: 'h-new', expiresAt: new Date(Date.now() + 60_000).toISOString() })),
      isHoldActive: vi.fn(() => true),
      releaseHold: vi.fn(async () => undefined),
      commitHold: vi.fn(async () => undefined),
      restock: vi.fn(async () => undefined),
    };
    payments = {
      processPayment: vi.fn(async () => true),
      verifyMercadoPagoPayment: vi.fn(),
      refundMercadoPagoPayment: vi.fn(async () => undefined),
    };
    tickets = {
      emit: vi.fn(async () => [{ code: 'EVT-AAA' }]),
      findByUserId: vi.fn(async () => []),
      findByOrder: vi.fn(async () => []),
      cancelByOrder: vi.fn(async () => 0),
    };
    service = new OrdersService(orderRepo, rabbitClient, eventDao, eventsService, inventory, payments, tickets);
  });

  describe('EVH-135: límite de entradas por persona y evento (antes solo en la web)', () => {
    const order = (quantity: number) => ({ items: [{ eventId: 'evt-1', ticketType: 'tt-1', quantity }] });

    it('permite comprar hasta el límite del evento', async () => {
      await expect(service.create(buyer, order(4))).resolves.toBeDefined();
    });

    it('rechaza si con las entradas que ya tiene supera el límite (las canceladas no cuentan)', async () => {
      tickets.findByUserId.mockResolvedValue([
        { eventId: 'evt-1', status: 'ISSUED' },
        { eventId: 'evt-1', status: 'SCANNED' },
        { eventId: 'evt-1', status: 'ISSUED' },
        { eventId: 'evt-1', status: 'CANCELLED' },
        { eventId: 'otro', status: 'ISSUED' },
      ]);
      await expect(service.create(buyer, order(1))).resolves.toBeDefined();
      await expect(service.create(buyer, order(2))).rejects.toThrow('Máximo 4 entradas por persona');
      expect(inventory.createHold).toHaveBeenCalledTimes(1);
    });

    it('cuenta las órdenes pendientes con reserva activa, pero no las abandonadas', async () => {
      orderRepo.find.mockResolvedValue([
        pendingOrder({ id: 'p-1', holds: [{ eventId: 'evt-1', holdId: 'h-activa', expiresAt: '' }], items: [{ eventId: 'evt-1', quantity: 3 } as any] }),
        pendingOrder({ id: 'p-2', holds: [{ eventId: 'evt-1', holdId: 'h-vencida', expiresAt: '' }], items: [{ eventId: 'evt-1', quantity: 4 } as any] }),
      ]);
      inventory.isHoldActive.mockImplementation((holdId: string) => holdId !== 'h-vencida');

      await expect(service.create(buyer, order(2))).rejects.toThrow(ConflictException);
      await expect(service.create(buyer, order(1))).resolves.toBeDefined();
    });
  });

  describe('EVH-132: no se cobra una orden de un evento cancelado o terminado', () => {
    it('tarjeta: con el evento cancelado la orden se cancela y no se llama a la pasarela', async () => {
      const order = pendingOrder();
      orderRepo.findOne.mockResolvedValue(order);
      eventDao.findOne.mockResolvedValue(event({ status: EventStatus.CANCELLED }));

      await expect(service.pay(order.id, buyer, '4242424242424242')).rejects.toThrow('fue cancelado');
      expect(order.status).toBe(OrderStatus.CANCELLED);
      expect(payments.processPayment).not.toHaveBeenCalled();
      expect(orderRepo.save).toHaveBeenCalledWith(expect.objectContaining({ status: OrderStatus.CANCELLED }));
    });

    it('tarjeta: con el evento ya terminado tampoco se cobra', async () => {
      orderRepo.findOne.mockResolvedValue(pendingOrder());
      eventDao.findOne.mockResolvedValue(event({ date: new Date(Date.now() - 7_200_000), endDate: new Date(Date.now() - 3_600_000) }));

      await expect(service.pay('ord-1', buyer, '4242424242424242')).rejects.toThrow('ya terminó');
      expect(payments.processPayment).not.toHaveBeenCalled();
    });

    it('la reserva vencida cancela la orden de verdad (antes el rollback deshacía la cancelación)', async () => {
      const order = pendingOrder();
      orderRepo.findOne.mockResolvedValue(order);
      inventory.isHoldActive.mockReturnValue(false);

      await expect(service.pay(order.id, buyer, '4242424242424242')).rejects.toThrow(GoneException);
      expect(order.status).toBe(OrderStatus.CANCELLED);
      expect(payments.processPayment).not.toHaveBeenCalled();
    });

    it('Mercado Pago: un pago que llega con el evento cancelado se devuelve y la orden se cancela', async () => {
      const order = pendingOrder({ id: '11111111-2222-4333-8444-555555555555' });
      orderRepo.findOne.mockResolvedValue(order);
      eventDao.findOne.mockResolvedValue(event({ status: EventStatus.CANCELLED }));
      payments.verifyMercadoPagoPayment.mockResolvedValue({
        id: '9001', status: 'approved', statusDetail: 'accredited', externalReference: order.id, amount: 100, currency: 'ARS',
      });

      await expect(service.confirmMercadoPagoPayment(order.id, '9001', buyer)).rejects.toThrow('Devolvimos el pago');
      expect(payments.refundMercadoPagoPayment).toHaveBeenCalledWith('9001');
      expect(order.status).toBe(OrderStatus.CANCELLED);
      expect(tickets.emit).not.toHaveBeenCalled();
    });
  });

  describe('EVH-132: cancelar un evento cierra sus órdenes', () => {
    it('se suscribe a la cancelación de eventos al iniciar', () => {
      service.onModuleInit();
      expect(eventsService.onEventCancelled).toHaveBeenCalledWith(expect.any(Function));
    });

    it('cancela las pendientes, reembolsa las pagadas y cuenta las que no pudo cerrar', async () => {
      const pending = pendingOrder({ id: 'pend' });
      const paid = pendingOrder({ id: 'paid', status: OrderStatus.PAID, mpPaymentId: '9001' });
      const used = pendingOrder({ id: 'used', status: OrderStatus.PAID });
      const byId: Record<string, Order> = { pend: pending, paid, used };
      const qb: any = {
        innerJoin: vi.fn(() => qb),
        leftJoinAndSelect: vi.fn(() => qb),
        where: vi.fn(() => qb),
        getMany: vi.fn(async () => [pending, paid, used]),
      };
      orderRepo.createQueryBuilder = vi.fn(() => qb);
      orderRepo.findOne.mockImplementation(async ({ where: { id } }: any) => byId[id]);
      tickets.findByOrder.mockImplementation(async (orderId: string) =>
        orderId === 'used' ? [{ eventId: 'evt-1', status: 'SCANNED' }] : [{ eventId: 'evt-1', ticketType: 'General', status: 'ISSUED' }],
      );

      await expect(service.handleEventCancelled('evt-1')).resolves.toEqual({ cancelledOrders: 1, refundedOrders: 1, failedOrders: 1 });
      expect(qb.innerJoin).toHaveBeenCalledWith('order.items', 'item', 'item.eventId = :eventId', { eventId: 'evt-1' });
      expect(pending.status).toBe(OrderStatus.CANCELLED);
      expect(paid.status).toBe(OrderStatus.REFUNDED);
      expect(payments.refundMercadoPagoPayment).toHaveBeenCalledWith('9001');
      expect(used.status).toBe(OrderStatus.PAID);
    });

    it('una orden anterior con varios eventos no se reembolsa entera: queda para revisión manual', async () => {
      const mixed = pendingOrder({
        id: 'mixta',
        status: OrderStatus.PAID,
        items: [{ eventId: 'evt-1', quantity: 1 } as any, { eventId: 'evt-otro-organizador', quantity: 1 } as any],
      });
      const qb: any = { innerJoin: vi.fn(() => qb), leftJoinAndSelect: vi.fn(() => qb), where: vi.fn(() => qb), getMany: vi.fn(async () => [mixed]) };
      orderRepo.createQueryBuilder = vi.fn(() => qb);

      await expect(service.handleEventCancelled('evt-1')).resolves.toEqual({ cancelledOrders: 0, refundedOrders: 0, failedOrders: 1 });
      expect(mixed.status).toBe(OrderStatus.PAID);
      expect(tickets.cancelByOrder).not.toHaveBeenCalled();
      expect(payments.refundMercadoPagoPayment).not.toHaveBeenCalled();
    });
  });

  describe('Segundo cobro con otro medio: tarjeta + Mercado Pago', () => {
    const cardPaid = () =>
      pendingOrder({ id: '11111111-2222-4333-8444-555555555555', status: OrderStatus.PAID, paymentMethod: 'card', user: { email: 'b@e.com' } as any });
    const approved = (orderId: string) => ({
      id: '9001', status: 'approved', statusDetail: 'accredited', externalReference: orderId, amount: 100, currency: 'ARS',
    });

    it('el pago con tarjeta registra el medio de pago', async () => {
      const order = pendingOrder();
      orderRepo.findOne.mockResolvedValue(order);
      await service.pay(order.id, buyer, '4242424242424242');
      expect(order.paymentMethod).toBe('card');
    });

    it('la vuelta de Mercado Pago para una orden ya cobrada con tarjeta devuelve el segundo cobro', async () => {
      const order = cardPaid();
      orderRepo.findOne.mockResolvedValue(order);
      payments.verifyMercadoPagoPayment.mockResolvedValue(approved(order.id));

      await expect(service.confirmMercadoPagoPayment(order.id, '9001', buyer)).rejects.toThrow('ya estaba pagada con tarjeta');
      expect(payments.refundMercadoPagoPayment).toHaveBeenCalledWith('9001');
      expect(order.status).toBe(OrderStatus.PAID);
    });

    it('el webhook también devuelve el segundo cobro (antes lo daba por resuelto)', async () => {
      const order = cardPaid();
      orderRepo.findOne.mockResolvedValue(order);
      payments.verifyMercadoPagoPayment.mockResolvedValue(approved(order.id));

      await expect(service.handleMercadoPagoNotification('9001')).resolves.toEqual({ processed: true, status: 'rejected' });
      expect(payments.refundMercadoPagoPayment).toHaveBeenCalledWith('9001');
    });

    it('una orden histórica sin datos de cobro sigue tomándose como pagada con ese pago (no se devuelve)', async () => {
      const legacy = pendingOrder({ id: '11111111-2222-4333-8444-555555555555', status: OrderStatus.PAID });
      orderRepo.findOne.mockResolvedValue(legacy);

      await service.confirmMercadoPagoPayment(legacy.id, '9001', buyer);
      expect(payments.verifyMercadoPagoPayment).not.toHaveBeenCalled();
      expect(payments.refundMercadoPagoPayment).not.toHaveBeenCalled();
    });
  });
});

describe('InventoryService: EVH-136 acaparamiento de reservas', () => {
  it('una cuenta no retiene más cupo de un evento que su límite por persona (reservas sueltas u órdenes)', async () => {
    const stored = { id: 'evt-1', capacity: 100, registered: 0, maxTicketsPerUser: 4, ticketTypes: [] };
    const service = new InventoryService(
      { findOne: vi.fn(async () => null), save: vi.fn() } as any,
      { findOne: vi.fn(async () => stored) } as any,
    );
    service.onModuleInit();
    try {
      await service.createHold('evt-1', 'user-1', 3);
      await expect(service.createHold('evt-1', 'user-1', 2)).rejects.toThrow('cannot hold more than 4 tickets for this event');
      await expect(service.createHold('evt-1', 'user-1', 1)).resolves.toBeDefined();
      // Otra cuenta tiene su propio tope.
      await expect(service.createHold('evt-1', 'user-2', 4)).resolves.toBeDefined();
    } finally {
      service.onModuleDestroy();
    }
  });
});

describe('EventsService: reglas de la auditoría', () => {
  let eventDao: any;
  let service: EventsService;
  const stored = () => ({
    id: 'evt-1',
    organizerId: 'org-1',
    status: EventStatus.PUBLISHED,
    date: '2027-01-10T20:00:00.000Z',
    endDate: null,
    capacity: 100,
    registered: 5,
    location: 'CABA',
    ticketTypes: [
      { id: 'tt-vendido', name: 'General', price: 100, totalQuantity: 50, sold: 5 },
      { id: 'tt-libre', name: 'VIP', price: 300, totalQuantity: 10, sold: 0 },
    ],
  });

  beforeEach(() => {
    eventDao = { findOne: vi.fn(async () => stored()), save: vi.fn(async (e: any) => e) };
    service = new EventsService(eventDao, {} as any);
  });

  it('EVH-133: no permite quitar un tipo de entrada que tiene ventas', async () => {
    await expect(
      service.updateOwned('org-1', 'evt-1', { ticketTypes: [{ name: 'Otro', price: 1, totalQuantity: 10 }] } as any),
    ).rejects.toThrow('cannot be removed');
    expect(eventDao.save).not.toHaveBeenCalled();
  });

  it('EVH-133: sí permite quitar un tipo sin ventas y editar el que tiene ventas conservando lo vendido', async () => {
    const saved = await service.updateOwned('org-1', 'evt-1', {
      ticketTypes: [{ id: 'tt-vendido', name: 'General', price: 150, totalQuantity: 60 }],
    } as any);
    expect(saved.ticketTypes).toEqual([expect.objectContaining({ id: 'tt-vendido', price: 150, sold: 5 })]);
  });

  it('EVH-133: la capacidad no puede quedar por debajo de lo vendido', async () => {
    await expect(service.updateOwned('org-1', 'evt-1', { capacity: 4 } as any)).rejects.toThrow(BadRequestException);
  });

  it('EVH-132: al cancelar avisa a los suscriptores y devuelve el resumen de órdenes', async () => {
    const handler = vi.fn(async () => ({ cancelledOrders: 2, refundedOrders: 3, failedOrders: 0 }));
    service.onEventCancelled(handler);

    const result: any = await service.cancelOwned('org-1', 'evt-1');
    expect(result.status).toBe(EventStatus.CANCELLED);
    expect(handler).toHaveBeenCalledWith('evt-1');
    expect(result.sales).toEqual({ cancelledOrders: 2, refundedOrders: 3, failedOrders: 0 });
  });
});

describe('Entradas, check-in e inventario: autorización de la auditoría', () => {
  it('EVH-131: confirmar una reserva por API queda solo para admin; crear y liberar reservas sigue abierto', () => {
    expect(Reflect.getMetadata(ROLES_KEY, InventoryController.prototype.commitHold)).toEqual(['admin']);
    expect(Reflect.getMetadata(ROLES_KEY, InventoryController.prototype.createHold)).toBeUndefined();
    expect(Reflect.getMetadata(ROLES_KEY, InventoryController.prototype.releaseHold)).toBeUndefined();
  });

  it('EVH-132: el check-in rechaza entradas de un evento cancelado', async () => {
    const ticketsService = { checkIn: vi.fn() };
    const events = { findOne: vi.fn(async () => ({ id: 'evt-1', organizerId: 'org-1', status: EventStatus.CANCELLED })) };
    const controller = new CheckInController(ticketsService as any, events as any);

    await expect(controller.scan('EVT-AAA', { eventId: 'evt-1' }, { user: { sub: 'staff-1', role: 'staff' as any } })).rejects.toThrow(
      ConflictException,
    );
    expect(ticketsService.checkIn).not.toHaveBeenCalled();
  });

  // Repositorio que imita al UPDATE condicional de Postgres: solo cambia la fila si sigue sin usar.
  const ticketRepo = (stored: Record<string, any>) => ({
    findOne: vi.fn(async () => ({ ...stored })),
    update: vi.fn(async (where: any, changes: any) => {
      const allowed: string[] = where.status?._value ?? where.status?.value ?? [];
      if (where.id !== stored.id || !allowed.includes(stored.status)) return { affected: 0 };
      Object.assign(stored, changes);
      return { affected: 1 };
    }),
  });

  it('EVH-137: cancelar una entrada devuelve el lugar a la venta y es idempotente', async () => {
    const stored = { id: 't-1', eventId: 'evt-1', userId: 'user-1', ticketType: 'General', status: 'ISSUED' };
    const eventsService = { releaseSale: vi.fn(async () => undefined) };
    const inventory = { restock: vi.fn(async () => undefined) };
    const service = new TicketsService(ticketRepo(stored) as any, eventsService as any, inventory as any);

    await service.cancel('t-1', { sub: 'user-1', isAdmin: false });
    expect(stored.status).toBe('CANCELLED');
    expect(eventsService.releaseSale).toHaveBeenCalledWith('evt-1', 'General', 1);
    expect(inventory.restock).toHaveBeenCalledWith('evt-1', 1);

    await service.cancel('t-1', { sub: 'user-1', isAdmin: false });
    expect(eventsService.releaseSale).toHaveBeenCalledTimes(1);
  });

  it('dos cancelaciones simultáneas devuelven el lugar una sola vez (antes, dos veces)', async () => {
    const stored = { id: 't-1', eventId: 'evt-1', userId: 'user-1', ticketType: 'General', status: 'ISSUED' };
    const eventsService = { releaseSale: vi.fn(async () => undefined) };
    const inventory = { restock: vi.fn(async () => undefined) };
    const service = new TicketsService(ticketRepo(stored) as any, eventsService as any, inventory as any);

    const results = await Promise.all([
      service.cancel('t-1', { sub: 'user-1', isAdmin: false }),
      service.cancel('t-1', { sub: 'user-1', isAdmin: true }),
    ]);
    expect(results.every(ticket => ticket.status === 'CANCELLED')).toBe(true);
    expect(eventsService.releaseSale).toHaveBeenCalledTimes(1);
    expect(inventory.restock).toHaveBeenCalledTimes(1);
  });

  it('si falla la devolución del cupo, la entrada no queda cancelada (misma transacción)', async () => {
    const stored = { id: 't-1', eventId: 'evt-1', userId: 'user-1', ticketType: 'General', status: 'ISSUED' };
    const repo = ticketRepo(stored);
    const eventsService = { releaseSale: vi.fn(async () => { throw new Error('falla de base'); }) };
    // DataSource que deshace los cambios de la entrada si la transacción falla.
    const dataSource = {
      transaction: async (work: (manager: any) => Promise<unknown>) => {
        const snapshot = { ...stored };
        try {
          return await work({ getRepository: () => repo });
        } catch (error) {
          Object.assign(stored, snapshot);
          throw error;
        }
      },
    };
    const service = new TicketsService(repo as any, eventsService as any, undefined, dataSource as any);

    await expect(service.cancel('t-1', { sub: 'user-1', isAdmin: false })).rejects.toThrow('falla de base');
    expect(stored.status).toBe('ISSUED');
  });

  it('EVH-137: el staff ya no lista las entradas de cualquier usuario', () => {
    const controller = new TicketsController({ findByUserId: vi.fn() } as any);
    expect(() => controller.findByUser({ user: { sub: 'staff-1', role: 'staff' } }, 'otro-usuario')).toThrow(ForbiddenException);
    expect(() => controller.findByUser({ user: { sub: 'admin-1', role: 'admin' } }, 'otro-usuario')).not.toThrow();
  });
});

describe('Identidad y cabeceras: hallazgos menores de la auditoría', () => {
  it('EVH-137: el registro exige al menos 8 caracteres (igual que la web) y como máximo 128', async () => {
    const base = { email: 'nuevo@eventhub.com', firstName: 'Ana', lastName: 'Paz' };
    expect(await validate(plainToInstance(RegisterDto, { ...base, password: '1234567' }))).not.toHaveLength(0);
    expect(await validate(plainToInstance(RegisterDto, { ...base, password: 'x'.repeat(129) }))).not.toHaveLength(0);
    expect(await validate(plainToInstance(RegisterDto, { ...base, password: '12345678' }))).toHaveLength(0);
  });

  it('EVH-137: el login calcula el hash aunque el email no exista (misma demora, no revela cuentas)', async () => {
    const hashStrategy = { hashPassword: vi.fn(() => 'salt:hash'), validPassword: vi.fn(() => false) };
    const service = new IdentityService({ findByEmail: vi.fn(async () => null) } as any, {} as any, hashStrategy as any);

    await expect(service.login('nadie@eventhub.com', 'loquesea')).rejects.toThrow('Invalid credentials');
    expect(hashStrategy.validPassword).toHaveBeenCalledWith('loquesea', 'salt:hash');
  });

  it('EVH-137: la API envía sus propias cabeceras de seguridad', () => {
    const headers: Record<string, string> = {};
    const next = vi.fn();
    securityHeaders({} as any, { setHeader: (key: string, value: string) => (headers[key] = value) } as any, next);

    expect(headers['X-Content-Type-Options']).toBe('nosniff');
    expect(headers['X-Frame-Options']).toBe('DENY');
    expect(headers['Content-Security-Policy']).toContain("frame-ancestors 'none'");
    expect(next).toHaveBeenCalled();
  });
});
