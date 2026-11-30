import { ConflictException } from '@nestjs/common';
import { Entity, PrimaryGeneratedColumn, Column, CreateDateColumn, UpdateDateColumn, ManyToOne, OneToMany, JoinColumn, Index } from 'typeorm';
import type { Relation } from 'typeorm';
import { User } from '../../identity/entities/user.entity.js';
import { OrderItem } from './order-item.entity.js';
import { createOrderState } from '../state/order-state.js';

export enum OrderStatus {
  PENDING = 'pending',
  PROCESSING = 'processing',
  PAID = 'paid',
  CANCELLED = 'cancelled',
  REFUNDED = 'refunded',
}

@Entity('orders')
@Index(['userId', 'idempotencyKey'], { unique: true })
export class Order {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @ManyToOne(() => User)
  @JoinColumn({ name: 'userId' })
  user: Relation<User>;

  @Column()
  userId: string;

  @OneToMany(() => OrderItem, item => item.order, { cascade: true })
  items: Relation<OrderItem[]>;

  // HOLD de inventario tomados al crear la orden; se confirman al pagar.
  @Column({ type: 'jsonb', default: () => "'[]'" })
  holds: Array<{ eventId: string; holdId: string; expiresAt: string }>;

  @Column({ type: 'decimal', precision: 10, scale: 2, default: 0 })
  total: number;

  @Column({ type: 'enum', enum: OrderStatus, default: OrderStatus.PENDING })
  status: OrderStatus;

  @Column({ nullable: true })
  idempotencyKey?: string;

  @Column({ type: 'varchar', length: 64, nullable: true })
  idempotencyHash?: string;

  @Column({ type: 'int', default: 1 })
  version: number;

  // Pago de Mercado Pago que saldó la orden: un pago paga una sola orden y permite detectar cobros duplicados.
  @Column({ type: 'varchar', length: 64, nullable: true, unique: true })
  mpPaymentId?: string | null;

  // Medio con el que se cobró la orden. Un pago de Mercado Pago que llega para una orden ya cobrada
  // con tarjeta es un segundo cobro y se devuelve (antes se daba por resuelto y quedaba retenido).
  @Column({ type: 'varchar', length: 20, nullable: true })
  paymentMethod?: 'card' | 'mercadopago' | null;

  @CreateDateColumn()
  createdAt: Date;

  @UpdateDateColumn()
  updatedAt: Date;

  startProcessing(): void {
    const state = createOrderState(this.status);
    if (!state.startProcessing) {
      throw new ConflictException(`Transición inválida: la orden ya está en estado ${this.status}.`);
    }
    this.status = state.startProcessing();
    this.version++;
  }

  pay(): void {
    const state = createOrderState(this.status);
    this.status = state.pay();
    this.version++;
  }

  cancel(): void {
    const state = createOrderState(this.status);
    this.status = state.cancel();
    this.version++;
  }

  refund(): void {
    const state = createOrderState(this.status);
    this.status = state.refund();
    this.version++;
  }
}
