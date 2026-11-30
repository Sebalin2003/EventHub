import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  GoneException,
  Injectable,
  NotFoundException,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { InventoryDao } from './inventory.dao.js';
import { EventDao } from '../events/event.dao.js';
import { Event } from '../events/entities/event.entity.js';
import { UserRole } from '../identity/entities/user.entity.js';

export type InventoryHold = {
  id: string;
  eventId: string;
  ticketTypeId?: string;
  userId: string;
  quantity: number;
  status: 'active' | 'released' | 'committed';
  createdAt: string;
  expiresAt: string;
};

const DEFAULT_HOLD_TTL_MS = 5 * 60 * 1000;
const HOLD_EXPIRY_CHECK_MS = 1000;
const DEFAULT_MAX_HOLDS_PER_USER = 5;
const DEFAULT_MAX_HELD_TICKETS_PER_USER = 20;

@Injectable()
export class InventoryService implements OnModuleInit, OnModuleDestroy {
  private initialized = false;
  private readonly activeHolds = new Map<string, InventoryHold>();
  private expiryTimer?: NodeJS.Timeout;
  private mutationQueue: Promise<void> = Promise.resolve();

  constructor(
    private readonly inventoryDao: InventoryDao,
    private readonly eventDao: EventDao,
  ) {}

  onModuleInit() {
    this.initialized = true;
    this.expiryTimer = setInterval(() => this.expireHolds(), HOLD_EXPIRY_CHECK_MS);
    this.expiryTimer.unref();
  }

  onModuleDestroy() {
    if (this.expiryTimer) clearInterval(this.expiryTimer);
    this.expiryTimer = undefined;
    this.activeHolds.clear();
    this.initialized = false;
  }

  async get(rawEventId: string) {
    this.expireHolds();
    const event = await this.eventDao.findOne(rawEventId);
    const eventId = event.id;
    const totalAvailable = await this.storedAvailable(event);
    const held = this.getHeldQuantity(eventId);
    return { eventId, available: Math.max(0, totalAvailable - held), held, totalAvailable };
  }

  async set(rawEventId: string, available: number, actor?: { sub: string; role?: UserRole }) {
    this.ensureInitialized();
    if (!Number.isInteger(available) || available < 0) {
      throw new BadRequestException('Available must be a non-negative integer');
    }
    const event = await this.eventDao.findOne(rawEventId);
    if (actor && actor.role !== UserRole.ADMIN && event.organizerId !== actor.sub) {
      throw new ForbiddenException('Not your event');
    }
    const eventId = event.id;

    return this.serializeMutation(async () => {
      this.expireHolds();
      if (available < this.getHeldQuantity(eventId)) {
        throw new ConflictException('Available inventory cannot be lower than active holds');
      }

      await this.inventoryDao.save({ eventId, available });
      return { eventId, available };
    });
  }

  async createHold(
    rawEventId: string,
    userId: string,
    quantity: number,
    ttlMs = DEFAULT_HOLD_TTL_MS,
    ticketTypeId?: string,
  ) {
    this.ensureInitialized();
    if (!Number.isInteger(quantity) || quantity <= 0) {
      throw new BadRequestException('Quantity must be a positive integer');
    }
    if (!Number.isInteger(ttlMs) || ttlMs <= 0 || ttlMs > DEFAULT_HOLD_TTL_MS) {
      throw new BadRequestException('Hold duration must be between 1 ms and 5 minutes');
    }

    const event = await this.eventDao.findOne(rawEventId);
    const eventId = event.id;

    return this.serializeMutation(async () => {
      this.expireHolds();

      const maxHoldsPerUser = Number(process.env.MAX_ACTIVE_HOLDS_PER_USER ?? DEFAULT_MAX_HOLDS_PER_USER);
      const maxTicketsPerUser = Number(process.env.MAX_HELD_TICKETS_PER_USER ?? DEFAULT_MAX_HELD_TICKETS_PER_USER);
      const userStats = this.getUserHoldStats(userId);
      if (userStats.count >= maxHoldsPerUser) {
        throw new ConflictException(`User cannot have more than ${maxHoldsPerUser} active holds`);
      }
      if (userStats.quantity + quantity > maxTicketsPerUser) {
        throw new ConflictException(`User cannot hold more than ${maxTicketsPerUser} tickets simultaneously`);
      }
      // Tope por evento (events.maxTicketsPerUser): una cuenta no puede retener más cupo del que podría comprar.
      // Limita el acaparamiento de reservas, tanto sueltas como de órdenes.
      if (event.maxTicketsPerUser !== undefined && event.maxTicketsPerUser !== null) {
        const heldForEvent = this.getUserHeldQuantityForEvent(userId, eventId);
        if (heldForEvent + quantity > event.maxTicketsPerUser) {
          throw new ConflictException(
            `User cannot hold more than ${event.maxTicketsPerUser} tickets for this event`,
          );
        }
      }

      const available = (await this.storedAvailable(event)) - this.getHeldQuantity(eventId);
      if (quantity > available) {
        throw new ConflictException('Not enough inventory available');
      }

      let resolvedTicketTypeId: string | undefined = ticketTypeId;
      if (ticketTypeId && event.ticketTypes?.length) {
        const ticketType = event.ticketTypes.find(t => t.id === ticketTypeId || t.name === ticketTypeId);
        if (!ticketType) {
          throw new BadRequestException(`Ticket type "${ticketTypeId}" does not exist for this event`);
        }
        resolvedTicketTypeId = ticketType.id;
        const typeRemaining = (ticketType.totalQuantity - ticketType.sold) - this.getHeldQuantity(eventId, ticketType.id);
        if (quantity > typeRemaining) {
          throw new ConflictException(`Not enough "${ticketType.name}" tickets available`);
        }
      }

      const now = Date.now();
      const hold: InventoryHold = {
        id: randomUUID(),
        eventId,
        ...(resolvedTicketTypeId ? { ticketTypeId: resolvedTicketTypeId } : {}),
        userId,
        quantity,
        status: 'active',
        createdAt: new Date(now).toISOString(),
        expiresAt: new Date(now + ttlMs).toISOString(),
      };
      this.activeHolds.set(hold.id, hold);
      return hold;
    });
  }

  async releaseHold(rawEventId: string, holdId: string, userId: string) {
    this.ensureInitialized();
    const eventId = (await this.eventDao.findOne(rawEventId)).id;
    return this.serializeMutation(async () => {
      const hold = this.requireOwnedHold(eventId, holdId, userId);
      this.activeHolds.delete(holdId);
      return { ...hold, status: 'released' as const };
    });
  }

  async commitHold(rawEventId: string, holdId: string, userId: string) {
    this.ensureInitialized();
    const event = await this.eventDao.findOne(rawEventId);
    const eventId = event.id;
    return this.serializeMutation(async () => {
      const hold = this.requireOwnedHold(eventId, holdId, userId);
      if (new Date(hold.expiresAt).getTime() <= Date.now()) {
        this.activeHolds.delete(holdId);
        throw new GoneException('Hold expired');
      }

      const totalAvailable = await this.storedAvailable(event);
      if (hold.quantity > totalAvailable) {
        throw new ConflictException('Not enough inventory available');
      }

      await this.inventoryDao.save({ eventId, available: totalAvailable - hold.quantity });
      this.activeHolds.delete(holdId);
      return { ...hold, status: 'committed' as const };
    });
  }

  /** Devuelve cupo al inventario (reembolso de entradas ya confirmadas). */
  async restock(rawEventId: string, quantity: number) {
    this.ensureInitialized();
    if (!Number.isInteger(quantity) || quantity <= 0) {
      throw new BadRequestException('Quantity must be a positive integer');
    }
    const event = await this.eventDao.findOne(rawEventId);
    const eventId = event.id;
    return this.serializeMutation(async () => {
      const inventory = await this.inventoryDao.findOne(eventId);
      // Sin registro propio, la disponibilidad sale de capacity - registered, que ya bajó al revertir la venta.
      if (!inventory) return { eventId, available: await this.storedAvailable(event) };
      const available = inventory.available + quantity;
      await this.inventoryDao.save({ eventId, available });
      return { eventId, available };
    });
  }

  // Un evento sin registro de inventario arranca con los lugares libres según su capacidad.
  private async storedAvailable(event: Event) {
    const inventory = await this.inventoryDao.findOne(event.id);
    return inventory?.available ?? Math.max(0, event.capacity - (event.registered ?? 0));
  }

  isHoldActive(holdId: string, userId: string) {
    this.expireHolds();
    const hold = this.activeHolds.get(holdId);
    return Boolean(hold && hold.userId === userId);
  }

  private getHeldQuantity(eventId: string, ticketTypeId?: string) {
    let total = 0;
    for (const hold of this.activeHolds.values()) {
      if (hold.eventId !== eventId) continue;
      if (ticketTypeId !== undefined && hold.ticketTypeId !== ticketTypeId) continue;
      total += hold.quantity;
    }
    return total;
  }

  private getUserHeldQuantityForEvent(userId: string, eventId: string) {
    let total = 0;
    for (const hold of this.activeHolds.values()) {
      if (hold.userId === userId && hold.eventId === eventId) total += hold.quantity;
    }
    return total;
  }

  private getUserHoldStats(userId: string) {
    let count = 0;
    let quantity = 0;
    for (const hold of this.activeHolds.values()) {
      if (hold.userId === userId) {
        count += 1;
        quantity += hold.quantity;
      }
    }
    return { count, quantity };
  }

  private expireHolds(now = Date.now()) {
    for (const [holdId, hold] of this.activeHolds) {
      if (new Date(hold.expiresAt).getTime() <= now) this.activeHolds.delete(holdId);
    }
  }

  private requireOwnedHold(eventId: string, holdId: string, userId: string) {
    const hold = this.activeHolds.get(holdId);
    if (!hold || hold.eventId !== eventId) throw new NotFoundException('Hold not found');
    if (hold.userId !== userId) throw new ForbiddenException('Hold belongs to another user');
    return hold;
  }

  private ensureInitialized() {
    if (!this.initialized) throw new Error('Inventory is not initialized');
  }

  private async serializeMutation<T>(operation: () => Promise<T>): Promise<T> {
    const previous = this.mutationQueue;
    let release: () => void;
    this.mutationQueue = new Promise(resolve => { release = resolve; });
    await previous;
    try {
      return await operation();
    } finally {
      release!();
    }
  }
}
