import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { DataSource } from 'typeorm';
import { AppModule } from '../src/app.module.js';
import { ProblemDetailsFilter } from '../src/common/filters/problem-details.filter.js';

/**
 * Pagos simultáneos con un pool de conexiones chico (PostgreSQL real).
 * Reproduce el congelamiento visto en k6 (CI, 30/11/2026): una transacción que pide una SEGUNDA conexión
 * mientras retiene la primera. Con N pagos en paralelo y un pool de N conexiones, todos quedaban esperando
 * y la API dejaba de responder. El pago no debe pedir otra conexión con una transacción abierta.
 */
process.env.JWT_SECRET = process.env.JWT_SECRET ?? 'integration-test-secret-eventhub';
process.env.DB_HOST = process.env.DB_HOST ?? 'localhost';
process.env.DB_PORT = process.env.DB_PORT ?? '5432';
process.env.DB_USERNAME = process.env.DB_USERNAME ?? 'user';
process.env.DB_PASSWORD = process.env.DB_PASSWORD ?? 'password';
process.env.DB_DATABASE = process.env.DB_DATABASE ?? 'evenhub';
process.env.RABBITMQ_URL = process.env.RABBITMQ_URL ?? 'amqp://user:password@localhost:5672';

const POOL_SIZE = 4;
const CONCURRENT_PAYMENTS = 20;
const saved = {
  pool: process.env.DB_POOL_MAX,
  acquire: process.env.DB_POOL_ACQUIRE_TIMEOUT_MS,
  holds: process.env.MAX_ACTIVE_HOLDS_PER_USER,
  held: process.env.MAX_HELD_TICKETS_PER_USER,
};

let app: INestApplication;
const API = () => app.getHttpServer();

describe.sequential('Pagos simultáneos con pool de conexiones chico', () => {
  beforeAll(async () => {
    process.env.DB_POOL_MAX = String(POOL_SIZE);
    // Si el pool se agota, el pedido de conexión falla a los 3 s en vez de esperar para siempre.
    process.env.DB_POOL_ACQUIRE_TIMEOUT_MS = '3000';
    process.env.MAX_ACTIVE_HOLDS_PER_USER = '100';
    process.env.MAX_HELD_TICKETS_PER_USER = '100';

    const moduleFixture = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleFixture.createNestApplication();
    app.useGlobalFilters(new ProblemDetailsFilter());
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
    await app.init();
  }, 120000);

  afterAll(async () => {
    for (const [key, value] of Object.entries({
      DB_POOL_MAX: saved.pool,
      DB_POOL_ACQUIRE_TIMEOUT_MS: saved.acquire,
      MAX_ACTIVE_HOLDS_PER_USER: saved.holds,
      MAX_HELD_TICKETS_PER_USER: saved.held,
    })) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await app?.close();
  }, 120000);

  it(`${CONCURRENT_PAYMENTS} pagos con tarjeta en paralelo con ${POOL_SIZE} conexiones: todos se cobran y nadie queda trabado`, async () => {
    expect(app.get(DataSource).options).toMatchObject({ extra: { max: POOL_SIZE } });

    const organizer = (await request(API()).post('/auth/login').send({ email: 'eventos@eventhub.com.ar', password: 'password' }).expect(200)).body.accessToken;
    const created = await request(API())
      .post('/organizer/events')
      .set({ Authorization: `Bearer ${organizer}` })
      .send({
        title: `Concurrencia de pagos ${Date.now()}`,
        description: 'Evento de prueba de concurrencia',
        modality: 'online',
        date: new Date(Date.now() + 30 * 86_400_000).toISOString(),
        capacity: 1000,
        maxTicketsPerUser: 1000,
        ticketTypes: [{ name: 'General', price: 100, totalQuantity: 1000 }],
      })
      .expect(201);
    await request(API()).post(`/organizer/events/${created.body.id}/publish`).set({ Authorization: `Bearer ${organizer}` }).expect(201);

    const email = `concurrencia-${Date.now()}@eventhub.test`;
    await request(API()).post('/auth/register').send({ email, password: 'clave-segura-carga', firstName: 'Carga', lastName: 'E2E' }).expect(201);
    const buyer = (await request(API()).post('/auth/login').send({ email, password: 'clave-segura-carga' }).expect(200)).body.accessToken;
    const auth = { Authorization: `Bearer ${buyer}` };

    const orders: string[] = [];
    for (let i = 0; i < CONCURRENT_PAYMENTS; i += 1) {
      const order = await request(API())
        .post('/orders')
        .set(auth)
        .send({ items: [{ eventId: created.body.id, ticketType: 'General', quantity: 1 }] })
        .expect(201);
      orders.push(order.body.id);
    }

    const started = Date.now();
    const results = await Promise.all(
      orders.map(id => request(API()).post(`/orders/${id}/pay`).set(auth).send({ card: '4242424242424242' })),
    );
    const elapsed = Date.now() - started;

    expect(results.map(result => result.status)).toEqual(orders.map(() => 201));
    expect(elapsed).toBeLessThan(15000);
    const [{ registered }] = await app.get(DataSource).query('SELECT registered FROM events WHERE id = $1', [created.body.id]);
    expect(registered).toBe(CONCURRENT_PAYMENTS);
  }, 60000);
});
