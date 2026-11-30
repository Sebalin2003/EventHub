import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { DataSource } from 'typeorm';
import { AppModule } from '../src/app.module.js';
import { ProblemDetailsFilter } from '../src/common/filters/problem-details.filter.js';

/**
 * Reglas de negocio encontradas en la auditoría del 29/11/2026 (EVH-131 a EVH-136), contra PostgreSQL
 * y RabbitMQ reales. Solo se simula la API de Mercado Pago, para verificar la devolución del dinero.
 */
process.env.JWT_SECRET = process.env.JWT_SECRET ?? 'integration-test-secret-eventhub';
process.env.DB_HOST = process.env.DB_HOST ?? 'localhost';
process.env.DB_PORT = process.env.DB_PORT ?? '5432';
process.env.DB_USERNAME = process.env.DB_USERNAME ?? 'user';
process.env.DB_PASSWORD = process.env.DB_PASSWORD ?? 'password';
process.env.DB_DATABASE = process.env.DB_DATABASE ?? 'evenhub';
process.env.RABBITMQ_URL = process.env.RABBITMQ_URL ?? 'amqp://user:password@localhost:5672';

const realFetch = globalThis.fetch;
// Ids distintos en cada corrida (orders.mpPaymentId es único y el CI repite la suite sobre la misma base).
const mp = { sequence: Date.now() * 1000, payments: new Map<string, Record<string, unknown>>(), refunds: [] as string[] };
const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

async function mercadoPagoFetch(input: string | URL | Request, init: RequestInit = {}): Promise<Response> {
  const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
  if (!url.startsWith('https://api.mercadopago.com/')) return realFetch(input, init);
  const refund = url.match(/\/v1\/payments\/(\d+)\/refunds$/);
  if (refund) {
    mp.refunds.push(refund[1]);
    return json(201, { id: 1 });
  }
  const lookup = url.match(/\/v1\/payments\/(\d+)$/);
  if (lookup) {
    const payment = mp.payments.get(lookup[1]);
    return payment ? json(200, payment) : json(404, { message: 'Payment not found' });
  }
  return json(404, { message: 'not mocked' });
}

let app: INestApplication;
let dataSource: DataSource;
let buyerToken: string;
let organizerToken: string;
const savedToken = process.env.MP_ACCESS_TOKEN;
const API = () => app.getHttpServer();
const as = (token: string) => ({ Authorization: `Bearer ${token}` });
const login = async (email: string) =>
  (await request(API()).post('/auth/login').send({ email, password: 'password' }).expect(200)).body.accessToken as string;

async function publishedEvent(overrides: Record<string, unknown> = {}) {
  const created = await request(API())
    .post('/organizer/events')
    .set(as(organizerToken))
    .send({
      title: `Evento E2E reglas ${Date.now()}`,
      description: 'Evento de prueba de reglas de negocio',
      modality: 'in_person',
      date: new Date(Date.now() + 30 * 86_400_000).toISOString(),
      capacity: 50,
      ticketTypes: [{ name: 'General', price: 1000, totalQuantity: 50 }],
      ...overrides,
    })
    .expect(201);
  await request(API()).post(`/organizer/events/${created.body.id}/publish`).set(as(organizerToken)).expect(201);
  return created.body as { id: string; ticketTypes: Array<{ id: string; name: string }> };
}
const buy = (eventId: string, quantity = 1, ticketType = 'General') =>
  request(API()).post('/orders').set(as(buyerToken)).send({ items: [{ eventId, ticketType, quantity }] });
const payByCard = (orderId: string) =>
  request(API()).post(`/orders/${orderId}/pay`).set(as(buyerToken)).send({ card: '4242424242424242' });
const orderStatus = async (orderId: string) =>
  (await dataSource.query('SELECT status FROM orders WHERE id = $1', [orderId]))[0].status as string;

describe.sequential('Reglas de negocio de la auditoría (PostgreSQL y RabbitMQ reales)', () => {
  beforeAll(async () => {
    process.env.MP_ACCESS_TOKEN = 'TEST-e2e-token';
    globalThis.fetch = mercadoPagoFetch as typeof fetch;
    const moduleFixture = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleFixture.createNestApplication();
    app.useGlobalFilters(new ProblemDetailsFilter());
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
    await app.init();
    dataSource = app.get(DataSource);
    buyerToken = await login('marcos@email.com.ar');
    organizerToken = await login('eventos@eventhub.com.ar');
  }, 120000);

  afterAll(async () => {
    globalThis.fetch = realFetch;
    if (savedToken === undefined) delete process.env.MP_ACCESS_TOKEN;
    else process.env.MP_ACCESS_TOKEN = savedToken;
    await app?.close();
  }, 120000);

  it('EVH-131: un comprador ya no puede confirmar reservas por API para agotar un evento sin pagar', async () => {
    const event = await publishedEvent();
    const before = (await request(API()).get(`/inventory/${event.id}`).set(as(buyerToken)).expect(200)).body;
    const hold = await request(API()).post(`/inventory/${event.id}/holds`).set(as(buyerToken)).send({ quantity: 5 }).expect(201);

    await request(API()).post(`/inventory/${event.id}/holds/${hold.body.id}/commit`).set(as(buyerToken)).expect(403);
    await request(API()).delete(`/inventory/${event.id}/holds/${hold.body.id}`).set(as(buyerToken)).expect(200);

    const after = (await request(API()).get(`/inventory/${event.id}`).set(as(buyerToken)).expect(200)).body;
    expect(after.totalAvailable).toBe(before.totalAvailable);
  });

  it('EVH-132: cancelar un evento reembolsa lo pagado (devuelve el dinero en MP), cancela lo pendiente y anula el check-in', async () => {
    const event = await publishedEvent();

    const card = (await buy(event.id).expect(201)).body;
    const cardPaid = (await payByCard(card.id).expect(201)).body;
    const cardTicket = cardPaid.tickets[0].code;

    const mpOrder = (await buy(event.id).expect(201)).body;
    const paymentId = String(++mp.sequence);
    mp.payments.set(paymentId, {
      id: Number(paymentId), status: 'approved', status_detail: 'accredited',
      external_reference: mpOrder.id, transaction_amount: Number(mpOrder.total), currency_id: 'ARS',
    });
    await request(API()).post(`/orders/${mpOrder.id}/mercadopago/confirm`).set(as(buyerToken)).send({ paymentId }).expect(201);

    const pending = (await buy(event.id).expect(201)).body;

    const cancelled = await request(API()).post(`/organizer/events/${event.id}/cancel`).set(as(organizerToken)).expect(201);
    expect(cancelled.body.sales).toEqual({ cancelledOrders: 1, refundedOrders: 2, failedOrders: 0 });

    expect(await orderStatus(card.id)).toBe('refunded');
    expect(await orderStatus(mpOrder.id)).toBe('refunded');
    expect(mp.refunds).toContain(paymentId);
    expect(await orderStatus(pending.id)).toBe('cancelled');

    // La orden pendiente ya no se puede pagar y la entrada del evento cancelado no entra.
    await payByCard(pending.id).expect(409);
    await request(API()).post(`/check-in/${cardTicket}/scan`).set(as(organizerToken)).send({ eventId: event.id }).expect(409);
    const [{ registered }] = await dataSource.query('SELECT registered FROM events WHERE id = $1', [event.id]);
    expect(registered).toBe(0);
  });

  it('EVH-132: una orden creada antes de la cancelación no se cobra después', async () => {
    const event = await publishedEvent();
    const order = (await buy(event.id).expect(201)).body;
    // Cancelación directa en la base (sin el aviso) para probar la verificación al pagar.
    await dataSource.query(`UPDATE events SET status = 'cancelled' WHERE id = $1`, [event.id]);

    const response = await payByCard(order.id).expect(409);
    expect(response.body.detail).toContain('fue cancelado');
    expect(await orderStatus(order.id)).toBe('cancelled');
  });

  it('EVH-133: el organizador no puede borrar un tipo de entrada vendido ni bajar la capacidad bajo lo vendido', async () => {
    const event = await publishedEvent();
    const order = (await buy(event.id, 2).expect(201)).body;
    await payByCard(order.id).expect(201);

    await request(API())
      .patch(`/organizer/events/${event.id}`)
      .set(as(organizerToken))
      .send({ ticketTypes: [{ name: 'Otro', price: 1, totalQuantity: 10 }] })
      .expect(409);
    await request(API()).patch(`/organizer/events/${event.id}`).set(as(organizerToken)).send({ capacity: 1 }).expect(400);

    const general = event.ticketTypes[0];
    const edited = await request(API())
      .patch(`/organizer/events/${event.id}`)
      .set(as(organizerToken))
      .send({ ticketTypes: [{ id: general.id, name: 'General', price: 1200, totalQuantity: 40 }] })
      .expect(200);
    expect(edited.body.ticketTypes[0]).toMatchObject({ id: general.id, sold: 2, price: 1200 });
  });

  it('EVH-136: una cuenta no puede acaparar con reservas sueltas más cupo que su límite por evento', async () => {
    const event = await publishedEvent({ maxTicketsPerUser: 4 });
    const first = await request(API()).post(`/inventory/${event.id}/holds`).set(as(buyerToken)).send({ quantity: 4 }).expect(201);
    await request(API()).post(`/inventory/${event.id}/holds`).set(as(buyerToken)).send({ quantity: 1 }).expect(409);
    // Tampoco puede sumar una orden encima de lo que ya retiene.
    await buy(event.id, 1).expect(409);
    await request(API()).delete(`/inventory/${event.id}/holds/${first.body.id}`).set(as(buyerToken)).expect(200);
    await buy(event.id, 1).expect(201);
  });

  it('EVH-135: el límite de entradas por persona se aplica en la API', async () => {
    const event = await publishedEvent({ maxTicketsPerUser: 3 });
    const first = (await buy(event.id, 2).expect(201)).body;
    await payByCard(first.id).expect(201);

    const rejected = await buy(event.id, 2).expect(409);
    expect(rejected.body.detail).toContain('Máximo 3 entradas por persona');
    await buy(event.id, 1).expect(201);
  });

  it('EVH-137: cancelar una entrada devuelve su lugar a la venta y el reembolso posterior no lo descuenta dos veces', async () => {
    const event = await publishedEvent();
    const order = (await buy(event.id, 2).expect(201)).body;
    const paid = (await payByCard(order.id).expect(201)).body;

    await request(API()).patch(`/tickets/${paid.tickets[0].id}/cancel`).set(as(buyerToken)).expect(200);
    let [{ registered }] = await dataSource.query('SELECT registered FROM events WHERE id = $1', [event.id]);
    expect(registered).toBe(1);

    const admin = await login('admin@eventhub.com.ar');
    await request(API()).patch(`/orders/${order.id}/refund`).set(as(admin)).expect(200);
    [{ registered }] = await dataSource.query('SELECT registered FROM events WHERE id = $1', [event.id]);
    expect(registered).toBe(0);
  });

  it('cancelaciones simultáneas de la misma entrada devuelven su lugar una sola vez', async () => {
    const event = await publishedEvent();
    const order = (await buy(event.id, 2).expect(201)).body;
    const paid = (await payByCard(order.id).expect(201)).body;
    const ticketId = paid.tickets[0].id;

    const responses = await Promise.all(
      Array.from({ length: 5 }, () => request(API()).patch(`/tickets/${ticketId}/cancel`).set(as(buyerToken))),
    );
    expect(responses.every(response => response.status === 200)).toBe(true);
    const [{ registered }] = await dataSource.query('SELECT registered FROM events WHERE id = $1', [event.id]);
    expect(registered).toBe(1);
    const [{ sold }] = await dataSource.query(
      `SELECT (t->>'sold')::int AS sold FROM events, jsonb_array_elements("ticketTypes") t WHERE id = $1`,
      [event.id],
    );
    expect(sold).toBe(1);
  });

  it('una orden no puede mezclar entradas de dos eventos', async () => {
    const first = await publishedEvent();
    const second = await publishedEvent();
    const response = await request(API())
      .post('/orders')
      .set(as(buyerToken))
      .send({ items: [{ eventId: first.id, ticketType: 'General', quantity: 1 }, { eventId: second.id, ticketType: 'General', quantity: 1 }] })
      .expect(400);
    expect(response.body.detail).toContain('un mismo evento');
  });
});
