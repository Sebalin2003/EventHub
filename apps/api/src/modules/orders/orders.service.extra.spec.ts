import { describe, it, expect, beforeEach, vi } from 'vitest';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  GoneException,
  HttpException,
  NotFoundException,
  PreconditionFailedException,
  ServiceUnavailableException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { OrdersService } from './orders.service.js';
import { Order, OrderStatus } from './entities/order.entity.js';
import { OrderItem } from './entities/order-item.entity.js';
import { EventStatus } from '../events/entities/event.entity.js';

const buyer = { sub: 'user-1', email: 'buyer@eventhub.com' };

function makeEvent(overrides: Record<string, any> = {}) {
  return {
    id: 'evt-1',
    legacyId: 'e1',
    title: 'Argentina Tech Summit',
    status: EventStatus.PUBLISHED,
    ticketTypes: [
      { id: 'tt-1', name: 'General', price: 85000, totalQuantity: 10, sold: 2 },
      { id: 'tt-2', name: 'VIP', price: 175000, totalQuantity: 5, sold: 0 },
    ],
    ...overrides,
  };
}

describe('OrdersService - cobertura de flujo de negocio (Eje B)', () => {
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
      save: vi.fn(async (order: any) => ({ ...order, id: order.id ?? 'order-123' })),
      findOne: vi.fn(),
      find: vi.fn(),
    };
    rabbitClient = { emit: vi.fn() };
    eventDao = { findOne: vi.fn(async () => makeEvent()) };
    eventsService = { registerSale: vi.fn(async () => undefined) };
    inventory = {
      createHold: vi.fn(async () => ({ id: 'hold-1', expiresAt: '2026-01-01T00:00:00.000Z' })),
      isHoldActive: vi.fn(() => true),
      releaseHold: vi.fn(async () => undefined),
      commitHold: vi.fn(async () => undefined),
    };
    payments = { processPayment: vi.fn(async () => true) };
    tickets = {
      emit: vi.fn(async () => [{ code: 'EVT-AAA' }, { code: 'EVT-BBB' }]),
      findByOrder: vi.fn(async () => []),
      cancelByOrder: vi.fn(async () => 0),
    };

    service = new OrdersService(
      orderRepo,
      rabbitClient,
      eventDao,
      eventsService,
      inventory,
      payments,
      tickets,
    );
  });

  describe('create con validación de evento e inventario', () => {
    it('agrupa líneas repetidas, calcula subtotales y toma holds por evento', async () => {
      const result = await service.create(buyer, {
        items: [
          { eventId: 'evt-1', ticketType: 'tt-1', quantity: 1 },
          { eventId: 'evt-1', ticketType: 'General', quantity: 2 },
        ],
      } as any, 'idem-1');

      expect(result.total).toBe(3 * 85000);
      expect(result.items).toHaveLength(1);
      expect(result.items[0].quantity).toBe(3);
      expect(result.holds).toEqual([
        { eventId: 'evt-1', holdId: 'hold-1', expiresAt: '2026-01-01T00:00:00.000Z' },
      ]);
      expect(inventory.createHold).toHaveBeenCalledWith('evt-1', 'user-1', 3, undefined, 'tt-1');
      expect(rabbitClient.emit).toHaveBeenCalledWith(
        'order.created',
        expect.objectContaining({ userEmail: 'buyer@eventhub.com', expiresAt: '2026-01-01T00:00:00.000Z' }),
      );
    });

    it('rechaza un evento inexistente con 400', async () => {
      eventDao.findOne.mockResolvedValue(null);

      await expect(
        service.create('user-1', { items: [{ eventId: 'missing', ticketType: 'General', quantity: 1 }] } as any),
      ).rejects.toThrow(BadRequestException);
    });

    it('rechaza un evento que no está publicado con 400', async () => {
      eventDao.findOne.mockResolvedValue(makeEvent({ status: EventStatus.DRAFT }));

      await expect(
        service.create('user-1', { items: [{ eventId: 'evt-1', ticketType: 'General', quantity: 1 }] } as any),
      ).rejects.toThrow(BadRequestException);
    });

    it('rechaza con 409 un evento que ya empezó y no toma reserva', async () => {
      eventDao.findOne.mockResolvedValue(makeEvent({ date: new Date(Date.now() - 60_000) }));

      await expect(
        service.create('user-1', { items: [{ eventId: 'evt-1', ticketType: 'General', quantity: 1 }] } as any),
      ).rejects.toThrow(ConflictException);
      expect(inventory.createHold).not.toHaveBeenCalled();
    });

    it('acepta un evento con fecha futura', async () => {
      eventDao.findOne.mockResolvedValue(makeEvent({ date: new Date(Date.now() + 86_400_000) }));

      const order = await service.create('user-1', { items: [{ eventId: 'evt-1', ticketType: 'General', quantity: 1 }] } as any);
      expect(order.status).toBe(OrderStatus.PENDING);
    });

    it('encola requests simultáneos con la misma Idempotency-Key: una sola reserva y la misma orden', async () => {
      const stored: any[] = [];
      orderRepo.save.mockImplementation(async (order: any) => {
        const saved = { ...order, id: 'order-idem' };
        stored.push(saved);
        return saved;
      });
      orderRepo.findOne.mockImplementation(async ({ where }: any) =>
        stored.find(order => order.idempotencyKey === where.idempotencyKey && order.userId === where.userId) ?? null);
      const dto = { items: [{ eventId: 'evt-1', ticketType: 'General', quantity: 1 }] } as any;

      const results = await Promise.all(Array.from({ length: 5 }, () => service.create('user-1', dto, 'key-1')));

      expect(new Set(results.map(order => order.id))).toEqual(new Set(['order-idem']));
      expect(inventory.createHold).toHaveBeenCalledTimes(1);
      expect(stored).toHaveLength(1);
    });

    it('no encola entre usuarios distintos aunque compartan la clave', async () => {
      const dto = { items: [{ eventId: 'evt-1', ticketType: 'General', quantity: 1 }] } as any;
      await Promise.all([service.create('user-1', dto, 'misma-clave'), service.create('user-2', dto, 'misma-clave')]);
      expect(inventory.createHold).toHaveBeenCalledTimes(2);
    });

    it('rechaza un tipo de entrada inexistente con 400', async () => {
      await expect(
        service.create('user-1', { items: [{ eventId: 'evt-1', ticketType: 'Gold', quantity: 1 }] } as any),
      ).rejects.toThrow(BadRequestException);
    });

    it('rechaza stock insuficiente con 409', async () => {
      await expect(
        service.create('user-1', { items: [{ eventId: 'evt-1', ticketType: 'tt-2', quantity: 6 }] } as any),
      ).rejects.toThrow(ConflictException);
    });

    it('libera los holds ya tomados si falla una reserva posterior', async () => {
      inventory.createHold
        .mockResolvedValueOnce({ id: 'hold-1', expiresAt: '2026-01-01T00:00:00.000Z' })
        .mockRejectedValueOnce(new ConflictException('no stock'));

      await expect(
        service.create('user-1', {
          items: [
            { eventId: 'evt-1', ticketType: 'General', quantity: 1 },
            { eventId: 'evt-1', ticketType: 'VIP', quantity: 1 },
          ],
        } as any),
      ).rejects.toThrow(ConflictException);

      expect(inventory.releaseHold).toHaveBeenCalledWith('evt-1', 'hold-1', 'user-1');
    });

    it('rechaza una orden con entradas de más de un evento (cancelar uno no debe tocar al otro)', async () => {
      eventDao.findOne
        .mockResolvedValueOnce(makeEvent())
        .mockResolvedValueOnce(makeEvent({ id: 'evt-2', ticketTypes: [{ id: 'tt-9', name: 'General', price: 10, totalQuantity: 5, sold: 0 }] }));

      await expect(
        service.create('user-1', {
          items: [
            { eventId: 'evt-1', ticketType: 'General', quantity: 1 },
            { eventId: 'evt-2', ticketType: 'General', quantity: 1 },
          ],
        } as any),
      ).rejects.toThrow('un mismo evento');
      expect(inventory.createHold).not.toHaveBeenCalled();
    });

    it('no falla si el broker no está disponible al crear la orden', async () => {
      rabbitClient.emit.mockImplementation(() => {
        throw new Error('broker down');
      });

      const result = await service.create('user-1', {
        items: [{ eventId: 'evt-1', ticketType: 'General', quantity: 1 }],
      } as any);

      expect(result.id).toBe('order-123');
    });

    it('en modo fallback calcula subtotales con precio 0 si no se informa unitPrice', async () => {
      const fallbackService = new OrdersService(orderRepo, rabbitClient);
      const result = await fallbackService.create('user-1', {
        items: [{ eventId: 'evt-1', ticketType: 'General', quantity: 2 }],
      } as any);

      expect(result.total).toBe(0);
      expect(result.holds).toEqual([]);
    });

    it('en modo fallback respeta el unitPrice informado', async () => {
      const fallbackService = new OrdersService(orderRepo, rabbitClient);
      const result = await fallbackService.create('user-1', {
        items: [{ eventId: 'evt-1', ticketType: 'General', quantity: 2, unitPrice: 500 }],
      } as any);

      expect(result.total).toBe(1000);
      expect(result.items[0]).toBeInstanceOf(OrderItem);
    });
  });

  describe('pay', () => {
    function pendingOrder(overrides: Partial<Order> = {}): Order {
      const order = new Order();
      order.id = 'ord-1';
      order.userId = 'user-1';
      order.status = OrderStatus.PENDING;
      order.version = 1;
      order.total = 85000;
      order.holds = [{ eventId: 'evt-1', holdId: 'hold-1', expiresAt: '2099-01-01T00:00:00.000Z' }];
      order.items = [Object.assign(new OrderItem(), {
        eventId: 'evt-1',
        ticketTypeId: 'tt-1',
        ticketType: 'General',
        quantity: 2,
        unitPrice: 85000,
        subtotal: 170000,
      })];
      return Object.assign(order, overrides);
    }

    it('cobra, confirma holds, registra venta y emite tickets', async () => {
      const order = pendingOrder();
      orderRepo.findOne.mockResolvedValue(order);

      const result = await service.pay('ord-1', buyer, '4500 0000 0000 0000');

      expect(payments.processPayment).toHaveBeenCalledWith(85000, '4500 0000 0000 0000');
      expect(inventory.commitHold).toHaveBeenCalledWith('evt-1', 'hold-1', 'user-1');
      expect(eventsService.registerSale).toHaveBeenCalledWith('evt-1', 'tt-1', 2);
      expect(tickets.emit).toHaveBeenCalledWith('ord-1', 'evt-1', 'user-1', 2, 'General');
      expect(result.status).toBe(OrderStatus.PAID);
      expect(result.tickets).toHaveLength(2);
      expect(rabbitClient.emit).toHaveBeenCalledWith(
        'order.paid',
        expect.objectContaining({ ticketCodes: ['EVT-AAA', 'EVT-BBB'] }),
      );
    });

    it('cancela y devuelve 410 si el hold expiró', async () => {
      const order = pendingOrder();
      orderRepo.findOne.mockResolvedValue(order);
      inventory.isHoldActive.mockReturnValue(false);

      await expect(service.pay('ord-1', buyer, '4500 0000 0000 0000')).rejects.toThrow(GoneException);
      expect(order.status).toBe(OrderStatus.CANCELLED);
      expect(payments.processPayment).not.toHaveBeenCalled();
    });

    it('cancela y devuelve 402 si el pago es rechazado', async () => {
      const order = pendingOrder();
      orderRepo.findOne.mockResolvedValue(order);
      payments.processPayment.mockResolvedValue(false);

      await expect(service.pay('ord-1', buyer, '4500 0000 0000 0000')).rejects.toMatchObject({
        status: 402,
      });
      expect(order.status).toBe(OrderStatus.CANCELLED);
      expect(inventory.releaseHold).toHaveBeenCalled();
    });

    it('rechaza pagar una orden que no está pendiente con 409', async () => {
      orderRepo.findOne.mockResolvedValue(pendingOrder({ status: OrderStatus.PAID }));

      await expect(service.pay('ord-1', buyer, '4500 0000 0000 0000')).rejects.toThrow(ConflictException);
    });

    it('propaga 404 si la orden no existe', async () => {
      orderRepo.findOne.mockResolvedValue(null);

      await expect(service.pay('ord-1', buyer, '4500 0000 0000 0000')).rejects.toThrow(NotFoundException);
    });

    it('permite pagar sin tarjeta ni pasarela (flujo directo)', async () => {
      const order = pendingOrder({ holds: [] });
      orderRepo.findOne.mockResolvedValue(order);

      const result = await service.pay('ord-1', buyer);

      expect(payments.processPayment).not.toHaveBeenCalled();
      expect(result.status).toBe(OrderStatus.PAID);
    });

    it('no falla si el broker no está disponible al confirmar el pago', async () => {
      const order = pendingOrder();
      orderRepo.findOne.mockResolvedValue(order);
      rabbitClient.emit.mockImplementation(() => {
        throw new Error('broker down');
      });

      await expect(service.pay('ord-1', buyer, '4500 0000 0000 0000')).resolves.toMatchObject({
        status: OrderStatus.PAID,
      });
    });

    it('ignora errores al liberar holds inexistentes durante la cancelación', async () => {
      const order = pendingOrder();
      orderRepo.findOne.mockResolvedValue(order);
      inventory.isHoldActive.mockReturnValue(false);
      inventory.releaseHold.mockRejectedValue(new Error('gone'));

      await expect(service.pay('ord-1', buyer, '4500 0000 0000 0000')).rejects.toThrow(GoneException);
      expect(inventory.releaseHold).not.toHaveBeenCalled();
    });
  });

  describe('cancel', () => {
    it('cancela una orden pendiente y libera holds activos', async () => {
      const order = new Order();
      order.id = 'ord-1';
      order.userId = 'user-1';
      order.status = OrderStatus.PENDING;
      order.holds = [{ eventId: 'evt-1', holdId: 'hold-1', expiresAt: '2099-01-01T00:00:00.000Z' }];
      orderRepo.findOne.mockResolvedValue(order);

      const result = await service.cancel('ord-1', 'user-1');

      expect(result.status).toBe(OrderStatus.CANCELLED);
      expect(inventory.releaseHold).toHaveBeenCalledWith('evt-1', 'hold-1', 'user-1');
    });

    it('rechaza cancelar una orden no pendiente con 409', async () => {
      const order = new Order();
      order.id = 'ord-1';
      order.userId = 'user-1';
      order.status = OrderStatus.PAID;
      orderRepo.findOne.mockResolvedValue(order);

      await expect(service.cancel('ord-1', 'user-1')).rejects.toThrow(ConflictException);
    });

    it('propaga 404 si la orden no existe', async () => {
      orderRepo.findOne.mockResolvedValue(null);

      await expect(service.cancel('missing', 'user-1')).rejects.toThrow(NotFoundException);
    });
  });

  describe('consultas y transiciones directas', () => {
    it('lista las órdenes del usuario ordenadas por creación', async () => {
      const orders = [new Order()];
      orderRepo.find.mockResolvedValue(orders);

      const result = await service.findAllByUser('user-1');

      expect(result).toBe(orders);
      expect(orderRepo.find).toHaveBeenCalledWith({
        where: { userId: 'user-1' },
        relations: { items: true },
        order: { createdAt: 'DESC' },
      });
    });

    it('findOne rechaza con 403 el acceso de otro usuario (BOLA)', async () => {
      const order = new Order();
      order.id = 'ord-1';
      order.userId = 'owner';
      orderRepo.findOne.mockResolvedValue(order);

      await expect(service.findOne('ord-1', 'attacker')).rejects.toThrow(ForbiddenException);
    });

    it('payOrder propaga 409 ante una transición inválida', async () => {
      const order = new Order();
      order.id = 'ord-1';
      order.userId = 'user-1';
      order.status = OrderStatus.PAID;
      orderRepo.findOne.mockResolvedValue(order);

      await expect(service.payOrder('ord-1', 'user-1')).rejects.toThrow(ConflictException);
      expect(orderRepo.save).not.toHaveBeenCalled();
    });

    it('cancelOrder propaga 409 ante una transición inválida', async () => {
      const order = new Order();
      order.id = 'ord-1';
      order.userId = 'user-1';
      order.status = OrderStatus.REFUNDED;
      orderRepo.findOne.mockResolvedValue(order);

      await expect(service.cancelOrder('ord-1', 'user-1')).rejects.toThrow(ConflictException);
    });

    it('refundOrder propaga 409 ante una transición inválida', async () => {
      const order = new Order();
      order.id = 'ord-1';
      order.userId = 'user-1';
      order.status = OrderStatus.PENDING;
      orderRepo.findOne.mockResolvedValue(order);

      await expect(service.refundOrder('ord-1', { sub: 'admin-1', role: 'admin' })).rejects.toThrow(ConflictException);
    });
  });

  describe('refundOrder (reembolso controlado)', () => {
    function paidOrder() {
      const order = new Order();
      order.id = 'ord-1';
      order.userId = 'user-1';
      order.status = OrderStatus.PAID;
      order.version = 2;
      order.items = [Object.assign(new OrderItem(), { eventId: 'evt-1', ticketTypeId: 'tt-1', quantity: 2 })];
      return order;
    }

    beforeEach(() => {
      eventsService.releaseSale = vi.fn(async () => undefined);
      inventory.restock = vi.fn(async () => undefined);
      tickets.findByOrder = vi.fn(async () => [
        { id: 't-1', eventId: 'evt-1', status: 'ISSUED' },
        { id: 't-2', eventId: 'evt-1', status: 'ISSUED' },
      ]);
      tickets.cancelByOrder = vi.fn(async () => 2);
      service = new OrdersService(orderRepo, rabbitClient, eventDao, eventsService, inventory, payments, tickets);
    });

    it('el admin reembolsa: cancela las entradas y devuelve el cupo', async () => {
      orderRepo.findOne.mockResolvedValue(paidOrder());

      const refunded = await service.refundOrder('ord-1', { sub: 'admin-1', role: 'admin' });

      expect(refunded.status).toBe(OrderStatus.REFUNDED);
      expect(tickets.cancelByOrder).toHaveBeenCalledWith('ord-1');
      expect(eventsService.releaseSale).toHaveBeenCalledWith('evt-1', 'tt-1', 2);
      expect(inventory.restock).toHaveBeenCalledWith('evt-1', 2);
    });

    it('no vuelve a devolver el cupo de una entrada que el comprador ya liberó', async () => {
      orderRepo.findOne.mockResolvedValue(paidOrder());
      tickets.findByOrder.mockResolvedValue([
        { id: 't-1', eventId: 'evt-1', status: 'ISSUED' },
        { id: 't-2', eventId: 'evt-1', status: 'CANCELLED' },
      ]);

      await service.refundOrder('ord-1', { sub: 'admin-1', role: 'admin' });
      expect(eventsService.releaseSale).toHaveBeenCalledWith('evt-1', 'tt-1', 1);
      expect(inventory.restock).toHaveBeenCalledWith('evt-1', 1);
    });

    it('una orden pagada con Mercado Pago devuelve el dinero; si MP falla, la orden sigue pagada (503)', async () => {
      payments.refundMercadoPagoPayment = vi.fn(async () => undefined);
      orderRepo.findOne.mockResolvedValue(Object.assign(paidOrder(), { mpPaymentId: '9001' }));

      const refunded = await service.refundOrder('ord-1', { sub: 'admin-1', role: 'admin' });
      expect(refunded.status).toBe(OrderStatus.REFUNDED);
      expect(payments.refundMercadoPagoPayment).toHaveBeenCalledWith('9001');

      orderRepo.save.mockClear();
      tickets.cancelByOrder.mockClear();
      payments.refundMercadoPagoPayment.mockRejectedValueOnce(new Error('MP caído'));
      orderRepo.findOne.mockResolvedValue(Object.assign(paidOrder(), { mpPaymentId: '9002' }));
      await expect(service.refundOrder('ord-1', { sub: 'admin-1', role: 'admin' })).rejects.toThrow(ServiceUnavailableException);
      expect(orderRepo.save).not.toHaveBeenCalled();
      expect(tickets.cancelByOrder).not.toHaveBeenCalled();
    });

    it('el organizador dueño del evento puede reembolsar', async () => {
      orderRepo.findOne.mockResolvedValue(paidOrder());
      eventDao.findOne.mockResolvedValue(makeEvent({ organizerId: 'org-1' }));

      const refunded = await service.refundOrder('ord-1', { sub: 'org-1', role: 'organizer' });
      expect(refunded.status).toBe(OrderStatus.REFUNDED);
    });

    it('un organizador ajeno recibe 403 y no se toca nada', async () => {
      orderRepo.findOne.mockResolvedValue(paidOrder());
      eventDao.findOne.mockResolvedValue(makeEvent({ organizerId: 'otro-org' }));

      await expect(service.refundOrder('ord-1', { sub: 'org-1', role: 'organizer' })).rejects.toThrow(ForbiddenException);
      expect(orderRepo.save).not.toHaveBeenCalled();
      expect(tickets.cancelByOrder).not.toHaveBeenCalled();
    });

    it('rechaza con 409 si alguna entrada ya se usó', async () => {
      orderRepo.findOne.mockResolvedValue(paidOrder());
      tickets.findByOrder.mockResolvedValue([{ id: 't-1', status: 'SCANNED' }]);

      await expect(service.refundOrder('ord-1', { sub: 'admin-1', role: 'admin' })).rejects.toThrow(ConflictException);
      expect(orderRepo.save).not.toHaveBeenCalled();
    });

    it('rechaza con 412 un If-Match desactualizado', async () => {
      orderRepo.findOne.mockResolvedValue(paidOrder());

      await expect(service.refundOrder('ord-1', { sub: 'admin-1', role: 'admin' }, '1')).rejects.toThrow(PreconditionFailedException);
    });

    it('responde 404 si la orden no existe', async () => {
      orderRepo.findOne.mockResolvedValue(null);

      await expect(service.refundOrder('missing', { sub: 'admin-1', role: 'admin' })).rejects.toThrow(NotFoundException);
    });

    it('expone el status 402 como HttpException en pagos rechazados', async () => {
      const order = new Order();
      order.id = 'ord-1';
      order.userId = 'user-1';
      order.status = OrderStatus.PENDING;
      order.total = 10;
      order.holds = [];
      orderRepo.findOne.mockResolvedValue(order);
      payments.processPayment.mockResolvedValue(false);

      try {
        await service.pay('ord-1', buyer, '4500 0000 0000 0000');
        expect.fail('debió rechazar');
      } catch (error) {
        expect(error).toBeInstanceOf(HttpException);
        expect((error as HttpException).getStatus()).toBe(402);
      }
    });
  });

  describe('Mercado Pago Checkout Pro', () => {
    it('crea preferencia para orden pendiente con hold activo', async () => {
      const order = new Order();
      order.id = 'ord-mp';
      order.userId = 'user-1';
      order.status = OrderStatus.PENDING;
      order.total = 2500;
      order.items = [{ eventId: 'evt-1', ticketType: 'General', ticketTypeId: 'tt-1', quantity: 2 } as any];
      order.holds = [{ eventId: 'evt-1', holdId: 'h-1', expiresAt: new Date(Date.now() + 60_000).toISOString() }];
      orderRepo.findOne.mockResolvedValue(order);
      inventory.isHoldActive.mockReturnValue(true);
      payments.createMercadoPagoPreference = vi.fn().mockResolvedValue({
        preferenceId: 'pref-1',
        initPoint: 'https://mp.test/init',
        sandboxInitPoint: 'https://mp.test/sandbox',
      });

      const res = await service.createMercadoPagoPreference('ord-mp', buyer, 'http://localhost:5173');
      expect(res.preferenceId).toBe('pref-1');
      expect(payments.createMercadoPagoPreference).toHaveBeenCalledWith(
        expect.objectContaining({ orderId: 'ord-mp', amount: 2500 }),
      );
    });

    it('rechaza crear preferencia si la orden no está pendiente o si el hold expiró', async () => {
      const paid = Object.assign(new Order(), { id: 'ord-1', userId: 'user-1', status: OrderStatus.PAID });
      orderRepo.findOne.mockResolvedValueOnce(paid);
      payments.createMercadoPagoPreference = vi.fn();
      await expect(service.createMercadoPagoPreference('ord-1', buyer, 'http://localhost:5173')).rejects.toThrow(ConflictException);

      const expired = new Order();
      expired.id = 'ord-exp';
      expired.userId = 'user-1';
      expired.status = OrderStatus.PENDING;
      expired.holds = [{ eventId: 'evt-1', holdId: 'h-exp', expiresAt: new Date(Date.now() - 1000).toISOString() }];
      orderRepo.findOne.mockResolvedValueOnce(expired);
      inventory.isHoldActive.mockReturnValue(false);

      await expect(service.createMercadoPagoPreference('ord-exp', buyer, 'http://localhost:5173')).rejects.toThrow(GoneException);
    });

    it('devuelve la orden y sus tickets de forma idempotente si ya estaba PAID', async () => {
      const paid = Object.assign(new Order(), { id: 'ord-1', userId: 'user-1', status: OrderStatus.PAID });
      orderRepo.findOne.mockResolvedValue(paid);
      payments.verifyMercadoPagoPayment = vi.fn();
      tickets.findByUserId = vi.fn().mockResolvedValue([{ id: 't-1', orderId: 'ord-1' }]);

      const res = await service.confirmMercadoPagoPayment('ord-1', 'pay-1', buyer);
      expect(res.tickets).toHaveLength(1);
      expect(payments.verifyMercadoPagoPayment).not.toHaveBeenCalled();
    });

    const mpOrder = (overrides: Partial<Order> = {}) =>
      Object.assign(new Order(), {
        id: '11111111-2222-4333-8444-555555555555',
        userId: 'user-1',
        status: OrderStatus.PENDING,
        total: 1500,
        holds: [{ eventId: 'evt-1', holdId: 'h-1', expiresAt: new Date(Date.now() + 60_000).toISOString() }],
        items: [{ eventId: 'evt-1', ticketType: 'General', ticketTypeId: 'tt-1', quantity: 1 } as any],
        ...overrides,
      });
    const approved = (orderId: string, overrides: Record<string, unknown> = {}) => ({
      id: '9001',
      status: 'approved',
      statusDetail: 'accredited',
      externalReference: orderId,
      amount: 1500,
      currency: 'ARS',
      ...overrides,
    });

    beforeEach(() => {
      payments.verifyMercadoPagoPayment = vi.fn();
      payments.refundMercadoPagoPayment = vi.fn(async () => undefined);
      tickets.findByUserId = vi.fn(async () => []);
    });

    it('no acepta un pago de otra orden ni un pago sin referencia, y no los devuelve (no son de esta orden)', async () => {
      const order = mpOrder();
      orderRepo.findOne.mockResolvedValue(order);

      payments.verifyMercadoPagoPayment.mockResolvedValueOnce(approved('otra-orden'));
      await expect(service.confirmMercadoPagoPayment(order.id, '9001', buyer)).rejects.toThrow('no corresponde a esta orden');

      payments.verifyMercadoPagoPayment.mockResolvedValueOnce(approved(order.id, { externalReference: undefined }));
      await expect(service.confirmMercadoPagoPayment(order.id, '9002', buyer)).rejects.toThrow(ConflictException);

      expect(payments.refundMercadoPagoPayment).not.toHaveBeenCalled();
      expect(tickets.emit).not.toHaveBeenCalled();
      expect(order.status).toBe(OrderStatus.PENDING);
    });

    it('responde 402 y deja la orden pendiente si Mercado Pago no aprobó el pago', async () => {
      const order = mpOrder();
      orderRepo.findOne.mockResolvedValue(order);
      payments.verifyMercadoPagoPayment.mockResolvedValue(approved(order.id, { status: 'rejected' }));

      const error = await service.confirmMercadoPagoPayment(order.id, '9001', buyer).catch(e => e);
      expect(error).toBeInstanceOf(HttpException);
      expect(error.getStatus()).toBe(402);
      expect(order.status).toBe(OrderStatus.PENDING);
      expect(payments.refundMercadoPagoPayment).not.toHaveBeenCalled();
    });

    it('confirma pago aprobado en Mercado Pago, registra venta, emite tickets y guarda el payment_id', async () => {
      const order = mpOrder();
      orderRepo.findOne.mockResolvedValue(order);
      payments.verifyMercadoPagoPayment.mockResolvedValue(approved(order.id));

      const res = await service.confirmMercadoPagoPayment(order.id, '9001', buyer);
      expect(res.status).toBe(OrderStatus.PAID);
      expect(res.tickets).toHaveLength(2);
      expect(res.mpPaymentId).toBe('9001');
      expect(inventory.commitHold).toHaveBeenCalledWith('evt-1', 'h-1', 'user-1');
      // Ya no existe el paso intermedio PROCESSING que podía quedar trabado.
      expect(orderRepo.save.mock.calls.every(([saved]: any[]) => saved.status !== OrderStatus.PROCESSING)).toBe(true);
    });

    it.each([
      ['importe menor ($1 para una orden de $1500)', { amount: 1 }],
      ['importe mayor', { amount: 1500.01 }],
      ['otra moneda', { currency: 'USD' }],
      ['sin moneda', { currency: undefined }],
    ])('devuelve el pago y no emite entradas si el pago tiene %s', async (_case, overrides) => {
      const order = mpOrder();
      orderRepo.findOne.mockResolvedValue(order);
      payments.verifyMercadoPagoPayment.mockResolvedValue(approved(order.id, overrides));

      const error = await service.confirmMercadoPagoPayment(order.id, '9001', buyer).catch(e => e);
      expect(error).toBeInstanceOf(ConflictException);
      expect(error.message).toContain('importe o la moneda');
      expect(error.message).toContain('Devolvimos el pago');
      expect(payments.refundMercadoPagoPayment).toHaveBeenCalledWith('9001');
      expect(tickets.emit).not.toHaveBeenCalled();
      expect(order.status).toBe(OrderStatus.PENDING);
    });

    it('si la reserva venció pero queda cupo, vuelve a reservar y emite las entradas (antes: 404 y orden trabada)', async () => {
      const order = mpOrder();
      orderRepo.findOne.mockResolvedValue(order);
      inventory.isHoldActive.mockReturnValue(false);
      inventory.createHold.mockResolvedValue({ id: 'h-nuevo', expiresAt: new Date(Date.now() + 60_000).toISOString() });
      payments.verifyMercadoPagoPayment.mockResolvedValue(approved(order.id));

      const res = await service.confirmMercadoPagoPayment(order.id, '9001', buyer);
      expect(res.status).toBe(OrderStatus.PAID);
      expect(inventory.createHold).toHaveBeenCalledWith('evt-1', 'user-1', 1, 60_000, 'tt-1');
      expect(inventory.commitHold).toHaveBeenCalledWith('evt-1', 'h-nuevo', 'user-1');
      expect(payments.refundMercadoPagoPayment).not.toHaveBeenCalled();
    });

    it('si la reserva venció y ya no hay cupo, cancela la orden y devuelve el pago', async () => {
      const order = mpOrder();
      orderRepo.findOne.mockResolvedValue(order);
      inventory.isHoldActive.mockReturnValue(false);
      inventory.createHold.mockRejectedValue(new ConflictException('Not enough inventory available'));
      payments.verifyMercadoPagoPayment.mockResolvedValue(approved(order.id));

      const error = await service.confirmMercadoPagoPayment(order.id, '9001', buyer).catch(e => e);
      expect(error).toBeInstanceOf(ConflictException);
      expect(error.message).toContain('ya no quedan entradas');
      expect(order.status).toBe(OrderStatus.CANCELLED);
      expect(payments.refundMercadoPagoPayment).toHaveBeenCalledWith('9001');
      expect(tickets.emit).not.toHaveBeenCalled();
    });

    it('si Mercado Pago no acepta la devolución responde 503 para reintentar (y el reintento vuelve a devolver)', async () => {
      const order = mpOrder({ status: OrderStatus.CANCELLED });
      orderRepo.findOne.mockResolvedValue(order);
      payments.verifyMercadoPagoPayment.mockResolvedValue(approved(order.id));
      payments.refundMercadoPagoPayment.mockRejectedValueOnce(new Error('MP caído'));

      const first = await service.confirmMercadoPagoPayment(order.id, '9001', buyer).catch(e => e);
      expect(first).toBeInstanceOf(ServiceUnavailableException);
      expect(first.message).toContain('No pudimos devolver el pago');

      const retry = await service.confirmMercadoPagoPayment(order.id, '9001', buyer).catch(e => e);
      expect(retry).toBeInstanceOf(ConflictException);
      expect(payments.refundMercadoPagoPayment).toHaveBeenCalledTimes(2);
    });

    it('un pago aprobado para una orden cancelada se devuelve', async () => {
      const order = mpOrder({ status: OrderStatus.CANCELLED });
      orderRepo.findOne.mockResolvedValue(order);
      payments.verifyMercadoPagoPayment.mockResolvedValue(approved(order.id));

      await expect(service.confirmMercadoPagoPayment(order.id, '9001', buyer)).rejects.toThrow('La orden ya estaba cancelada');
      expect(payments.refundMercadoPagoPayment).toHaveBeenCalledWith('9001');
    });

    it('un segundo pago para una orden ya pagada se devuelve; el mismo pago repetido es idempotente', async () => {
      const order = mpOrder({ status: OrderStatus.PAID, mpPaymentId: '9001' });
      orderRepo.findOne.mockResolvedValue(order);

      tickets.findByUserId.mockResolvedValue([{ id: 't-1', orderId: order.id }]);
      const same = await service.confirmMercadoPagoPayment(order.id, '9001', buyer);
      expect(same.tickets).toHaveLength(1);
      expect(payments.verifyMercadoPagoPayment).not.toHaveBeenCalled();

      payments.verifyMercadoPagoPayment.mockResolvedValue(approved(order.id, { id: '9002' }));
      await expect(service.confirmMercadoPagoPayment(order.id, '9002', buyer)).rejects.toThrow('ya estaba pagada con otro pago');
      expect(payments.refundMercadoPagoPayment).toHaveBeenCalledWith('9002');
    });

    it('si falla la emisión de entradas la orden no queda en processing', async () => {
      const order = mpOrder();
      orderRepo.findOne.mockResolvedValue(order);
      payments.verifyMercadoPagoPayment.mockResolvedValue(approved(order.id));
      tickets.emit.mockRejectedValueOnce(new Error('falla de base'));

      await expect(service.confirmMercadoPagoPayment(order.id, '9001', buyer)).rejects.toThrow('falla de base');
      expect(order.status).not.toBe(OrderStatus.PROCESSING);
      expect(orderRepo.save.mock.calls.every(([saved]: any[]) => saved.status !== OrderStatus.PROCESSING)).toBe(true);
    });

    describe('webhook de Mercado Pago', () => {
      it('confirma la orden con los datos del dueño aunque el comprador no vuelva a la web', async () => {
        const order = mpOrder({ user: { email: 'duenio@eventhub.com.ar' } as any });
        orderRepo.findOne.mockResolvedValue(order);
        payments.verifyMercadoPagoPayment.mockResolvedValue(approved(order.id));

        await expect(service.handleMercadoPagoNotification('9001')).resolves.toEqual({ processed: true, status: 'paid' });
        expect(order.status).toBe(OrderStatus.PAID);
        expect(rabbitClient.emit).toHaveBeenCalledWith('order.paid', expect.objectContaining({ userEmail: 'duenio@eventhub.com.ar' }));
      });

      it('ignora pagos inexistentes, ajenos a EventHub o no aprobados', async () => {
        payments.verifyMercadoPagoPayment.mockRejectedValueOnce(new UnprocessableEntityException('no existe'));
        await expect(service.handleMercadoPagoNotification('1')).resolves.toMatchObject({ processed: false });

        payments.verifyMercadoPagoPayment.mockResolvedValueOnce(approved('no-es-un-uuid'));
        await expect(service.handleMercadoPagoNotification('2')).resolves.toMatchObject({ processed: false });

        const order = mpOrder();
        payments.verifyMercadoPagoPayment.mockResolvedValueOnce(approved(order.id, { status: 'in_process' }));
        await expect(service.handleMercadoPagoNotification('3')).resolves.toEqual({ processed: false, status: 'in_process' });
        expect(tickets.emit).not.toHaveBeenCalled();
      });

      it('un rechazo definitivo responde OK (MP no reintenta) y un error transitorio se propaga (MP reintenta)', async () => {
        const order = mpOrder({ status: OrderStatus.CANCELLED, user: { email: 'x@y.com' } as any });
        orderRepo.findOne.mockResolvedValue(order);
        payments.verifyMercadoPagoPayment.mockResolvedValue(approved(order.id));

        await expect(service.handleMercadoPagoNotification('9001')).resolves.toEqual({ processed: true, status: 'rejected' });

        payments.refundMercadoPagoPayment.mockRejectedValueOnce(new Error('MP caído'));
        await expect(service.handleMercadoPagoNotification('9001')).rejects.toThrow(ServiceUnavailableException);
      });
    });
  });
});
