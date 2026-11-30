import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { DataSource } from 'typeorm';
import { AppModule } from '../src/app.module.js';
import { ProblemDetailsFilter } from '../src/common/filters/problem-details.filter.js';
import { InventoryService } from '../src/modules/inventory/inventory.service.js';

/**
 * Mercado Pago Checkout Pro de punta a punta: AppModule completo con PostgreSQL y RabbitMQ reales.
 * Solo se simula la API de Mercado Pago (https://api.mercadopago.com), reemplazando fetch únicamente
 * para ese host. Cubre los defectos EVH-126 a EVH-130: pago con reserva vencida, validación del pago
 * (referencia, importe, moneda), webhook, devoluciones automáticas y redirección abierta.
 */
process.env.JWT_SECRET = process.env.JWT_SECRET ?? 'integration-test-secret-eventhub';
process.env.DB_HOST = process.env.DB_HOST ?? 'localhost';
process.env.DB_PORT = process.env.DB_PORT ?? '5432';
process.env.DB_USERNAME = process.env.DB_USERNAME ?? 'user';
process.env.DB_PASSWORD = process.env.DB_PASSWORD ?? 'password';
process.env.DB_DATABASE = process.env.DB_DATABASE ?? 'evenhub';
process.env.RABBITMQ_URL = process.env.RABBITMQ_URL ?? 'amqp://user:password@localhost:5672';

type MpPayment = Record<string, unknown> & { id: number; status: string };

const realFetch = globalThis.fetch;
const mp = {
  // Ids distintos en cada corrida: el CI corre la suite 3 veces sobre la misma base y
  // orders.mpPaymentId es único (con un valor fijo, la 2.ª corrida chocaba y respondía 409).
  sequence: Date.now() * 1000,
  payments: new Map<string, MpPayment>(),
  preferences: [] as Array<Record<string, any>>,
  refunds: [] as string[],
};

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

async function mercadoPagoFetch(input: string | URL | Request, init: RequestInit = {}): Promise<Response> {
  const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
  if (!url.startsWith('https://api.mercadopago.com/')) return realFetch(input, init);

  if (url === 'https://api.mercadopago.com/checkout/preferences') {
    mp.preferences.push(JSON.parse(String(init.body)));
    const id = `pref-${++mp.sequence}`;
    return json(201, {
      id,
      init_point: `https://www.mercadopago.com.ar/checkout/v1/redirect?pref_id=${id}`,
      sandbox_init_point: `https://sandbox.mercadopago.com.ar/checkout/v1/redirect?pref_id=${id}`,
    });
  }
  const refund = url.match(/\/v1\/payments\/(\d+)\/refunds$/);
  if (refund) {
    mp.refunds.push(refund[1]);
    const payment = mp.payments.get(refund[1]);
    if (payment) payment.status = 'refunded';
    return json(201, { id: mp.sequence, payment_id: Number(refund[1]) });
  }
  const lookup = url.match(/\/v1\/payments\/(\d+)$/);
  if (lookup) {
    const payment = mp.payments.get(lookup[1]);
    return payment ? json(200, payment) : json(404, { message: 'Payment not found' });
  }
  return json(404, { message: 'not mocked' });
}

/** Simula que el comprador pagó en Mercado Pago: crea el pago que luego consulta la API. */
function mpPays(fields: Record<string, unknown>): string {
  const id = ++mp.sequence;
  mp.payments.set(String(id), { id, status: 'approved', status_detail: 'accredited', currency_id: 'ARS', ...fields });
  return String(id);
}

let app: INestApplication;
let dataSource: DataSource;
let inventory: InventoryService;
let token: string;
const savedEnv = {
  token: process.env.MP_ACCESS_TOKEN,
  holds: process.env.MAX_ACTIVE_HOLDS_PER_USER,
  notification: process.env.MP_NOTIFICATION_URL,
  secret: process.env.MP_WEBHOOK_SECRET,
};
const API = () => app.getHttpServer();
const auth = () => ({ Authorization: `Bearer ${token}` });

async function newOrder(eventId = 'e20', ticketType = 'tt20a') {
  const response = await request(API())
    .post('/orders')
    .set(auth())
    .send({ items: [{ eventId, ticketType, quantity: 1 }] })
    .expect(201);
  return response.body as { id: string; total: string | number; holds: Array<{ eventId: string; holdId: string }> };
}
const confirm = (orderId: string, paymentId: string) =>
  request(API()).post(`/orders/${orderId}/mercadopago/confirm`).set(auth()).send({ paymentId });
const dbOrder = async (orderId: string) =>
  (await dataSource.query('SELECT status, "mpPaymentId", "userId" FROM orders WHERE id = $1', [orderId]))[0];
const ticketsOf = async (orderId: string) =>
  (await dataSource.query('SELECT COUNT(*)::int AS count FROM tickets WHERE "orderId" = $1', [orderId]))[0].count;

describe.sequential('Mercado Pago Checkout Pro (API de MP simulada, resto real)', () => {
  beforeAll(async () => {
    process.env.MP_ACCESS_TOKEN = 'TEST-e2e-token';
    process.env.MAX_ACTIVE_HOLDS_PER_USER = '50';
    delete process.env.MP_WEBHOOK_SECRET;
    globalThis.fetch = mercadoPagoFetch as typeof fetch;

    const moduleFixture = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleFixture.createNestApplication();
    app.useGlobalFilters(new ProblemDetailsFilter());
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
    await app.init();
    dataSource = app.get(DataSource);
    inventory = app.get(InventoryService);

    // Comprador nuevo por corrida: con una cuenta seed fija, las corridas repetidas del CI sobre la
    // misma base acumulaban entradas de e20 hasta chocar con el límite de 10 por persona.
    const email = `mp-e2e-${Date.now()}@eventhub.test`;
    await request(API())
      .post('/auth/register')
      .send({ email, password: 'clave-segura-mp-e2e', firstName: 'Comprador', lastName: 'MercadoPago' })
      .expect(201);
    const login = await request(API()).post('/auth/login').send({ email, password: 'clave-segura-mp-e2e' }).expect(200);
    token = login.body.accessToken;
  }, 120000);

  afterAll(async () => {
    globalThis.fetch = realFetch;
    for (const [key, value] of Object.entries({
      MP_ACCESS_TOKEN: savedEnv.token,
      MAX_ACTIVE_HOLDS_PER_USER: savedEnv.holds,
      MP_NOTIFICATION_URL: savedEnv.notification,
      MP_WEBHOOK_SECRET: savedEnv.secret,
    })) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await app?.close();
  }, 120000);

  it('camino feliz: preferencia con orden, importe y moneda; pago aprobado → orden pagada con entradas', async () => {
    process.env.MP_NOTIFICATION_URL = 'https://api.eventhub.test/payments/mercadopago/webhook';
    const order = await newOrder();
    const preference = await request(API())
      .post(`/orders/${order.id}/mercadopago/preference`)
      .set(auth())
      .send({ backUrl: 'http://localhost:5173' })
      .expect(201);

    const sent = mp.preferences.at(-1)!;
    expect(sent.external_reference).toBe(order.id);
    expect(sent.items[0]).toMatchObject({ unit_price: Number(order.total), currency_id: 'ARS' });
    expect(sent.notification_url).toBe(process.env.MP_NOTIFICATION_URL);
    expect(preference.body.checkoutUrl).toBe(preference.body.sandboxInitPoint); // token TEST- → sandbox

    const paymentId = mpPays({ external_reference: order.id, transaction_amount: Number(order.total) });
    const paid = await confirm(order.id, paymentId).expect(201);
    expect(paid.body.status).toBe('paid');
    expect(paid.body.tickets).toHaveLength(1);
    expect(await dbOrder(order.id)).toMatchObject({ status: 'paid', mpPaymentId: paymentId });

    // Volver a confirmar el mismo pago es idempotente: no duplica entradas.
    await confirm(order.id, paymentId).expect(201);
    expect(await ticketsOf(order.id)).toBe(1);
    delete process.env.MP_NOTIFICATION_URL;
  });

  it('EVH-126: pago aprobado con la reserva vencida → vuelve a reservar y emite (antes 404 y orden trabada en processing)', async () => {
    const order = await newOrder();
    const { userId } = await dbOrder(order.id);
    // Simula el vencimiento (o un reinicio de la API, que pierde las reservas en memoria).
    for (const hold of order.holds) await inventory.releaseHold(hold.eventId, hold.holdId, userId);

    const paymentId = mpPays({ external_reference: order.id, transaction_amount: Number(order.total) });
    const paid = await confirm(order.id, paymentId).expect(201);
    expect(paid.body.status).toBe('paid');
    expect(await ticketsOf(order.id)).toBe(1);
    expect(mp.refunds).not.toContain(paymentId);
  });

  it('EVH-126: reserva vencida y sin cupo → orden cancelada y pago devuelto (nunca cobro sin entradas)', async () => {
    const before = await inventory.get('e19');
    const order = await newOrder('e19', 'tt19a');
    const { userId } = await dbOrder(order.id);
    for (const hold of order.holds) await inventory.releaseHold(hold.eventId, hold.holdId, userId);
    await inventory.set('e19', 0);
    try {
      const paymentId = mpPays({ external_reference: order.id, transaction_amount: Number(order.total) });
      const response = await confirm(order.id, paymentId).expect(409);
      expect(response.body.detail).toContain('ya no quedan entradas');
      expect(response.body.detail).toContain('Devolvimos el pago');
      expect(mp.refunds).toContain(paymentId);
      expect(await dbOrder(order.id)).toMatchObject({ status: 'cancelled', mpPaymentId: null });
      expect(await ticketsOf(order.id)).toBe(0);
    } finally {
      await inventory.set('e19', before.totalAvailable);
    }
  });

  it('EVH-127: un pago sin referencia o de otra orden no paga esta orden (y no se devuelve: no es suyo)', async () => {
    const order = await newOrder();
    const withoutReference = mpPays({ transaction_amount: Number(order.total) });
    const otherOrder = mpPays({ external_reference: '00000000-0000-4000-8000-000000000000', transaction_amount: Number(order.total) });

    for (const paymentId of [withoutReference, otherOrder]) {
      const response = await confirm(order.id, paymentId).expect(409);
      expect(response.body.detail).toContain('no corresponde a esta orden');
      expect(mp.refunds).not.toContain(paymentId);
    }
    expect(await dbOrder(order.id)).toMatchObject({ status: 'pending' });
    expect(await ticketsOf(order.id)).toBe(0);
  });

  it('EVH-127: un pago de $1 o en otra moneda no emite entradas, se devuelve y la orden sigue pendiente', async () => {
    const order = await newOrder();
    const cheap = mpPays({ external_reference: order.id, transaction_amount: 1 });
    const dollars = mpPays({ external_reference: order.id, transaction_amount: Number(order.total), currency_id: 'USD' });

    for (const paymentId of [cheap, dollars]) {
      const response = await confirm(order.id, paymentId).expect(409);
      expect(response.body.detail).toContain('importe o la moneda');
      expect(mp.refunds).toContain(paymentId);
    }
    expect(await dbOrder(order.id)).toMatchObject({ status: 'pending' });
    expect(await ticketsOf(order.id)).toBe(0);

    // Un pago devuelto ya no sirve: Mercado Pago lo informa como refunded → 402.
    await confirm(order.id, cheap).expect(402);
  });

  it('EVH-128: el webhook confirma la orden aunque el comprador no vuelva, sin token y una sola vez', async () => {
    const order = await newOrder();
    const paymentId = mpPays({ external_reference: order.id, transaction_amount: Number(order.total) });

    // La respuesta no revela el resultado: se verifica en la base.
    const first = await request(API()).post('/payments/mercadopago/webhook').send({ type: 'payment', data: { id: paymentId } }).expect(200);
    expect(first.body).toEqual({ received: true });
    const again = await request(API()).post(`/payments/mercadopago/webhook?type=payment&data.id=${paymentId}`).send({}).expect(200);
    expect(again.body).toEqual({ received: true });

    expect(await dbOrder(order.id)).toMatchObject({ status: 'paid', mpPaymentId: paymentId });
    expect(await ticketsOf(order.id)).toBe(1);

    // La vuelta del comprador después del webhook no duplica nada.
    await confirm(order.id, paymentId).expect(201);
    expect(await ticketsOf(order.id)).toBe(1);

    // Avisos de pagos inexistentes se aceptan sin efecto (MP no reintenta) y con la misma respuesta.
    const unknown = await request(API()).post('/payments/mercadopago/webhook').send({ type: 'payment', data: { id: '1' } }).expect(200);
    expect(unknown.body).toEqual({ received: true });
  });

  it('segundo cobro: una orden pagada con tarjeta devuelve el pago de Mercado Pago que llega después (vuelta y webhook)', async () => {
    const order = await newOrder();
    await request(API()).post(`/orders/${order.id}/pay`).set(auth()).send({ card: '4242424242424242' }).expect(201);
    expect(await dbOrder(order.id)).toMatchObject({ status: 'paid', mpPaymentId: null });

    const viaReturn = mpPays({ external_reference: order.id, transaction_amount: Number(order.total) });
    const response = await confirm(order.id, viaReturn).expect(409);
    expect(response.body.detail).toContain('ya estaba pagada con tarjeta');
    expect(mp.refunds).toContain(viaReturn);

    const viaWebhook = mpPays({ external_reference: order.id, transaction_amount: Number(order.total) });
    await request(API()).post('/payments/mercadopago/webhook').send({ type: 'payment', data: { id: viaWebhook } }).expect(200);
    expect(mp.refunds).toContain(viaWebhook);

    expect(await dbOrder(order.id)).toMatchObject({ status: 'paid', mpPaymentId: null });
    expect(await ticketsOf(order.id)).toBe(1);
  });

  it('EVH-129: un segundo pago de una orden ya pagada y un pago de una orden cancelada se devuelven', async () => {
    const paidOrder = await newOrder();
    const first = mpPays({ external_reference: paidOrder.id, transaction_amount: Number(paidOrder.total) });
    await confirm(paidOrder.id, first).expect(201);
    const duplicate = mpPays({ external_reference: paidOrder.id, transaction_amount: Number(paidOrder.total) });
    const dup = await confirm(paidOrder.id, duplicate).expect(409);
    expect(dup.body.detail).toContain('ya estaba pagada con otro pago');
    expect(mp.refunds).toContain(duplicate);
    expect(mp.refunds).not.toContain(first);
    expect(await ticketsOf(paidOrder.id)).toBe(1);

    const cancelledOrder = await newOrder();
    await request(API()).post(`/orders/${cancelledOrder.id}/cancel`).set(auth()).expect(201);
    const late = mpPays({ external_reference: cancelledOrder.id, transaction_amount: Number(cancelledOrder.total) });
    const response = await confirm(cancelledOrder.id, late).expect(409);
    expect(response.body.detail).toContain('cancelada');
    expect(mp.refunds).toContain(late);
  });

  it('EVH-130: backUrl hacia otro sitio, payment_id inválido o inexistente, y Mercado Pago sin configurar', async () => {
    const order = await newOrder();
    await request(API())
      .post(`/orders/${order.id}/mercadopago/preference`)
      .set(auth())
      .send({ backUrl: 'https://sitio-externo.example' })
      .expect(400);

    await confirm(order.id, '../../users').expect(400);
    await confirm(order.id, '999999999').expect(422);

    const token = process.env.MP_ACCESS_TOKEN;
    delete process.env.MP_ACCESS_TOKEN;
    try {
      const response = await request(API())
        .post(`/orders/${order.id}/mercadopago/preference`)
        .set(auth())
        .send({ backUrl: 'http://localhost:5173' })
        .expect(503);
      expect(response.body.detail).toContain('Podés pagar con tarjeta');
      expect(response.body.detail).not.toContain('MP_ACCESS_TOKEN');
    } finally {
      process.env.MP_ACCESS_TOKEN = token;
    }
  });
});
