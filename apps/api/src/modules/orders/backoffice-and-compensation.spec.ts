import { describe, it, expect, beforeEach, vi } from 'vitest';
import { ForbiddenException, NotFoundException, UnprocessableEntityException } from '@nestjs/common';
import { OrdersService } from './orders.service.js';
import { Order, OrderStatus } from './entities/order.entity.js';
import { OrderItem } from './entities/order-item.entity.js';
import { EventStatus } from '../events/entities/event.entity.js';
import { UserRole } from '../identity/entities/user.entity.js';
import { isValidCardExpiry, passesLuhn } from './dto/create-order.dto.js';

const ADMIN = { sub: 'admin-1', role: UserRole.ADMIN };
const ORGANIZER = { sub: 'org-1', role: UserRole.ORGANIZER };

function paidOrder(id: string, overrides: Partial<Order> = {}): Order {
  return Object.assign(new Order(), {
    id,
    userId: 'buyer-1',
    status: OrderStatus.PAID,
    total: '15000.00',
    paymentMethod: 'card',
    mpPaymentId: null,
    createdAt: new Date('2026-11-30T10:00:00Z'),
    updatedAt: new Date('2026-11-30T10:01:00Z'),
    user: { id: 'buyer-1', firstName: 'Lola', lastName: 'Visible', email: 'lola@eventhub.test' },
    items: [Object.assign(new OrderItem(), {
      eventId: 'evt-1', ticketTypeId: 'tt-1', ticketType: 'General', quantity: 1, unitPrice: '15000.00', subtotal: '15000.00',
    })],
    ...overrides,
  });
}

describe('OrdersService.listBackofficeOrders (ventas y pagos para organizador y admin)', () => {
  let orderRepo: any;
  let qb: any;
  let eventRepo: any;
  let eventDao: any;
  let tickets: any;
  let service: OrdersService;

  beforeEach(() => {
    qb = {
      leftJoinAndSelect: vi.fn().mockReturnThis(),
      leftJoin: vi.fn().mockReturnThis(),
      addSelect: vi.fn().mockReturnThis(),
      orderBy: vi.fn().mockReturnThis(),
      take: vi.fn().mockReturnThis(),
      where: vi.fn().mockReturnThis(),
      getMany: vi.fn(async () => [paidOrder('ord-1')]),
    };
    eventRepo = { find: vi.fn(async () => [{ id: 'evt-1', legacyId: 'e15', title: 'E-commerce para Emprendimientos' }]) };
    orderRepo = {
      createQueryBuilder: vi.fn(() => qb),
      manager: { getRepository: vi.fn(() => eventRepo) },
    };
    eventDao = {
      findOne: vi.fn(async (id: string) => ({ id: 'evt-1', organizerId: 'org-1', title: 'E-commerce', requested: id })),
      findByOrganizer: vi.fn(async () => [{ id: 'evt-1' }, { id: 'evt-2' }]),
    };
    tickets = {
      findByOrderIds: vi.fn(async () => [
        { id: 't-1', orderId: 'ord-1', code: 'EVT-AAA', eventId: 'evt-1', ticketType: 'General', status: 'USED', scannedAt: new Date('2026-11-30T20:00:00Z') },
        { id: 't-9', orderId: 'otra-orden', code: 'EVT-ZZZ', eventId: 'evt-1', ticketType: 'General', status: 'ISSUED', scannedAt: null },
      ]),
    };
    service = new OrdersService(orderRepo, { emit: vi.fn() } as any, eventDao, undefined, undefined, undefined, tickets);
  });

  it('admin: ve todas las órdenes, con comprador, evento, medio de pago y sus entradas', async () => {
    const [sale] = await service.listBackofficeOrders(ADMIN);

    expect(qb.where).not.toHaveBeenCalled();
    expect(qb.take).toHaveBeenCalledWith(500);
    // Solo datos de contacto del comprador, nunca el hash de la contraseña.
    expect(qb.addSelect).toHaveBeenCalledWith(['buyer.id', 'buyer.firstName', 'buyer.lastName', 'buyer.email']);
    expect(sale).toEqual({
      id: 'ord-1',
      status: OrderStatus.PAID,
      total: 15000,
      paymentMethod: 'card',
      mpPaymentId: null,
      createdAt: new Date('2026-11-30T10:00:00Z'),
      updatedAt: new Date('2026-11-30T10:01:00Z'),
      buyer: { id: 'buyer-1', name: 'Lola Visible', email: 'lola@eventhub.test' },
      event: { id: 'evt-1', legacyId: 'e15', title: 'E-commerce para Emprendimientos' },
      items: [{ eventId: 'evt-1', ticketTypeId: 'tt-1', ticketType: 'General', quantity: 1, unitPrice: 15000, subtotal: 15000 }],
      // Solo las entradas de esa orden.
      tickets: [{ id: 't-1', code: 'EVT-AAA', eventId: 'evt-1', ticketType: 'General', status: 'USED', scannedAt: new Date('2026-11-30T20:00:00Z') }],
    });
    expect(tickets.findByOrderIds).toHaveBeenCalledWith(['ord-1']);
  });

  it('organizador sin filtro: solo las órdenes de sus eventos', async () => {
    await service.listBackofficeOrders(ORGANIZER);

    expect(eventDao.findByOrganizer).toHaveBeenCalledWith('org-1');
    expect(qb.where).toHaveBeenCalledWith(expect.stringContaining('order_items'), { eventIds: ['evt-1', 'evt-2'] });
  });

  it('organizador sin eventos: lista vacía sin consultar órdenes', async () => {
    eventDao.findByOrganizer.mockResolvedValue([]);

    await expect(service.listBackofficeOrders(ORGANIZER)).resolves.toEqual([]);
    expect(orderRepo.createQueryBuilder).not.toHaveBeenCalled();
  });

  it('filtro por evento (acepta legacyId): el dueño lo ve, otro organizador recibe 403 y el admin ve cualquiera', async () => {
    await service.listBackofficeOrders(ORGANIZER, 'e15');
    expect(eventDao.findOne).toHaveBeenCalledWith('e15');
    expect(qb.where).toHaveBeenCalledWith(expect.any(String), { eventIds: ['evt-1'] });

    await expect(service.listBackofficeOrders({ sub: 'org-2', role: UserRole.ORGANIZER }, 'e15')).rejects.toThrow(ForbiddenException);

    await service.listBackofficeOrders({ sub: 'admin-1', role: UserRole.ADMIN }, 'e15');
    expect(qb.where).toHaveBeenLastCalledWith(expect.any(String), { eventIds: ['evt-1'] });
  });

  it('evento inexistente: propaga el 404', async () => {
    eventDao.findOne.mockRejectedValue(new NotFoundException('Event not found'));
    await expect(service.listBackofficeOrders(ADMIN, 'no-existe')).rejects.toThrow(NotFoundException);
  });

  it('sin órdenes: lista vacía sin buscar eventos ni entradas', async () => {
    qb.getMany.mockResolvedValue([]);

    await expect(service.listBackofficeOrders(ADMIN)).resolves.toEqual([]);
    expect(eventRepo.find).not.toHaveBeenCalled();
    expect(tickets.findByOrderIds).not.toHaveBeenCalled();
  });

  it('datos incompletos: comprador sin usuario cargado, orden sin ítems ni medio de pago', async () => {
    qb.getMany.mockResolvedValue([paidOrder('ord-2', { user: undefined as any, items: undefined as any, paymentMethod: undefined, mpPaymentId: undefined })]);

    const [sale] = await service.listBackofficeOrders(ADMIN);

    expect(sale.buyer).toEqual({ id: 'buyer-1', name: 'Comprador', email: null });
    expect(sale.event).toBeNull();
    expect(sale.items).toEqual([]);
    expect(sale.paymentMethod).toBeNull();
    expect(sale.mpPaymentId).toBeNull();
    expect(eventRepo.find).not.toHaveBeenCalled();
  });

  it('pago con Mercado Pago: informa el id del pago', async () => {
    qb.getMany.mockResolvedValue([paidOrder('ord-3', { paymentMethod: 'mercadopago', mpPaymentId: '9001' })]);

    const [sale] = await service.listBackofficeOrders(ADMIN);
    expect(sale).toMatchObject({ paymentMethod: 'mercadopago', mpPaymentId: '9001' });
  });

  it('sin servicio de entradas o sin DAO de eventos no falla', async () => {
    const withoutTickets = new OrdersService(orderRepo, { emit: vi.fn() } as any, eventDao);
    const [sale] = await withoutTickets.listBackofficeOrders(ADMIN);
    expect(sale.tickets).toEqual([]);

    const withoutEvents = new OrdersService(orderRepo, { emit: vi.fn() } as any);
    await expect(withoutEvents.listBackofficeOrders(ADMIN)).resolves.toEqual([]);
  });
});

describe('OrdersService.pay: compensación si falla la transacción final (EVH-142)', () => {
  let orderRepo: any;
  let inventory: any;
  let eventsService: any;
  let service: OrdersService;

  function pendingOrder(): Order {
    return Object.assign(new Order(), {
      id: 'ord-1',
      userId: 'user-1',
      status: OrderStatus.PENDING,
      version: 1,
      total: 30000,
      holds: [
        { eventId: 'evt-1', holdId: 'h-1', expiresAt: '2099-01-01T00:00:00.000Z' },
        { eventId: 'evt-1', holdId: 'h-vacio', expiresAt: '2099-01-01T00:00:00.000Z' },
      ],
      items: [Object.assign(new OrderItem(), { eventId: 'evt-1', ticketTypeId: 'tt-1', ticketType: 'General', quantity: 2, unitPrice: 15000, subtotal: 30000 })],
    });
  }

  beforeEach(() => {
    orderRepo = { findOne: vi.fn(async () => pendingOrder()), save: vi.fn(async (order: Order) => order) };
    inventory = {
      isHoldActive: vi.fn(() => true),
      // La segunda reserva no confirma cupo (quantity 0): no hay nada que reponer.
      commitHold: vi.fn(async (_eventId: string, holdId: string) => ({ quantity: holdId === 'h-1' ? 2 : 0 })),
      restock: vi.fn(async () => undefined),
    };
    eventsService = { registerSale: vi.fn(async () => { throw new Error('base caída al registrar la venta'); }) };
    const eventDao = { findOne: vi.fn(async () => ({ id: 'evt-1', title: 'Evento', status: EventStatus.PUBLISHED })) };
    const payments = { processPayment: vi.fn(async () => true) };
    const tickets = { emit: vi.fn(async () => []) };
    service = new OrdersService(orderRepo, { emit: vi.fn() } as any, eventDao as any, eventsService, inventory, payments as any, tickets as any);
  });

  it('repone el cupo ya confirmado y devuelve el error original', async () => {
    await expect(service.pay('ord-1', { sub: 'user-1', email: 'u@test.com' }, '4242424242424242')).rejects.toThrow('base caída al registrar la venta');

    expect(inventory.commitHold).toHaveBeenCalledTimes(2);
    expect(inventory.restock).toHaveBeenCalledTimes(1);
    expect(inventory.restock).toHaveBeenCalledWith('evt-1', 2);
  });

  it('si reponer el cupo también falla, lo registra y conserva el error original', async () => {
    inventory.restock.mockRejectedValue(new Error('inventario caído'));
    const logError = vi.spyOn((service as any).logger, 'error').mockImplementation(() => undefined);

    await expect(service.pay('ord-1', { sub: 'user-1', email: 'u@test.com' }, '4242424242424242')).rejects.toThrow('base caída al registrar la venta');

    expect(logError).toHaveBeenCalledWith(expect.stringContaining('no se pudo reponer el cupo'));
  });
});

describe('OrdersService.create: carrera de Idempotency-Key (violación de unicidad 23505)', () => {
  const dto = { items: [{ eventId: 'evt-1', ticketType: 'General', quantity: 1, unitPrice: 100 }] };
  const uniqueViolation = () => Object.assign(new Error('duplicate key'), { driverError: { code: '23505' } });

  it('si otra petición con la misma clave ganó la carrera, devuelve esa orden', async () => {
    const existing = Object.assign(new Order(), { id: 'ord-ganadora', userId: 'user-1' });
    const orderRepo: any = {
      findOne: vi.fn().mockResolvedValueOnce(null).mockResolvedValueOnce(existing),
      save: vi.fn(async () => { throw uniqueViolation(); }),
    };
    const service = new OrdersService(orderRepo, { emit: vi.fn() } as any);

    await expect(service.create('user-1', dto as any, 'idem-carrera')).resolves.toBe(existing);
  });

  it('si la orden ganadora tenía otro contenido, responde 422', async () => {
    const existing = Object.assign(new Order(), { id: 'ord-ganadora', userId: 'user-1', idempotencyHash: 'otro-contenido' });
    const orderRepo: any = {
      findOne: vi.fn().mockResolvedValueOnce(null).mockResolvedValueOnce(existing),
      save: vi.fn(async () => { throw uniqueViolation(); }),
    };
    const service = new OrdersService(orderRepo, { emit: vi.fn() } as any);

    await expect(service.create('user-1', dto as any, 'idem-carrera')).rejects.toThrow(UnprocessableEntityException);
  });

  it('sin orden ganadora u otro error de base: propaga el error', async () => {
    const orderRepo: any = { findOne: vi.fn(async () => null), save: vi.fn(async () => { throw uniqueViolation(); }) };
    const service = new OrdersService(orderRepo, { emit: vi.fn() } as any);
    await expect(service.create('user-1', dto as any, 'idem-carrera')).rejects.toThrow('duplicate key');

    orderRepo.save.mockRejectedValue(new Error('conexión perdida'));
    await expect(service.create('user-1', dto as any)).rejects.toThrow('conexión perdida');
  });
});

describe('Validación de tarjeta del pago (EVH-145)', () => {
  it('Luhn: acepta las tarjetas de prueba y rechaza un dígito cambiado', () => {
    for (const card of ['4242424242424242', '4111111111111111', '4242424242014001', '41111111034001']) {
      expect(passesLuhn(card)).toBe(true);
    }
    expect(passesLuhn('4242424242424241')).toBe(false);
  });

  it('vencimiento: MM/AA vigente, sin meses inexistentes ni fechas vencidas o absurdas', () => {
    const now = new Date(2026, 10, 30);
    expect(isValidCardExpiry('11/26', now)).toBe(true);
    expect(isValidCardExpiry('12/30', now)).toBe(true);
    expect(isValidCardExpiry('10/26', now)).toBe(false);
    expect(isValidCardExpiry('12/23', now)).toBe(false);
    expect(isValidCardExpiry('13/30', now)).toBe(false);
    expect(isValidCardExpiry('00/30', now)).toBe(false);
    expect(isValidCardExpiry('1223', now)).toBe(false);
    expect(isValidCardExpiry('12/99', now)).toBe(false);
  });
});
