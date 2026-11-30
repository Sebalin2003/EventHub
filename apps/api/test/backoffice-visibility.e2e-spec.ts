import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { AppModule } from '../src/app.module.js';
import { ProblemDetailsFilter } from '../src/common/filters/problem-details.filter.js';
import { validateContract } from './support/openapi-validator.js';

/**
 * Una compra pagada tiene que verse en los demás perfiles, leída de la base (PostgreSQL real):
 * el organizador del evento ve la venta y el pago, el administrador ve el pago en el backoffice
 * y el staff ve al titular en la lista de ingreso, antes y después de escanear.
 * Antes los paneles leían datos locales del navegador: una compra hecha desde otro dispositivo no aparecía.
 */
process.env.JWT_SECRET = process.env.JWT_SECRET ?? 'integration-test-secret-eventhub';
process.env.DB_HOST = process.env.DB_HOST ?? 'localhost';
process.env.DB_PORT = process.env.DB_PORT ?? '5432';
process.env.DB_USERNAME = process.env.DB_USERNAME ?? 'user';
process.env.DB_PASSWORD = process.env.DB_PASSWORD ?? 'password';
process.env.DB_DATABASE = process.env.DB_DATABASE ?? 'evenhub';
process.env.RABBITMQ_URL = process.env.RABBITMQ_URL ?? 'amqp://user:password@localhost:5672';

let app: INestApplication;
const API = () => app.getHttpServer();
const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });

async function login(email: string, password = 'password'): Promise<string> {
  const response = await request(API()).post('/auth/login').send({ email, password }).expect(200);
  return response.body.accessToken;
}

describe.sequential('Una compra pagada se ve en los perfiles de organizador, admin y staff', () => {
  let organizer: string;
  let otherOrganizer: string;
  let admin: string;
  let staff: string;
  let buyer: string;
  let buyerEmail: string;
  let eventId: string;
  let orderId: string;
  let ticketCode: string;

  beforeAll(async () => {
    const moduleFixture = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleFixture.createNestApplication();
    app.useGlobalFilters(new ProblemDetailsFilter());
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
    await app.init();

    organizer = await login('eventos@eventhub.com.ar');
    otherOrganizer = await login('hola@comunidaddigital.ar');
    admin = await login('admin@eventhub.com.ar');
    staff = await login('staff@eventhub.com.ar');

    const created = await request(API())
      .post('/organizer/events')
      .set(bearer(organizer))
      .send({
        title: `Visibilidad entre perfiles ${Date.now()}`,
        description: 'Evento de prueba de backoffice',
        modality: 'online',
        date: new Date(Date.now() + 30 * 86_400_000).toISOString(),
        capacity: 50,
        ticketTypes: [{ name: 'General', price: 1500, totalQuantity: 50 }],
      })
      .expect(201);
    eventId = created.body.id;
    await request(API()).post(`/organizer/events/${eventId}/publish`).set(bearer(organizer)).expect(201);

    buyerEmail = `visibilidad-${Date.now()}-${Math.floor(Math.random() * 1e6)}@eventhub.test`;
    await request(API())
      .post('/auth/register')
      .send({ email: buyerEmail, password: 'clave-segura-visible', firstName: 'Lola', lastName: 'Visible' })
      .expect(201);
    buyer = await login(buyerEmail, 'clave-segura-visible');
  }, 120000);

  afterAll(async () => {
    await app?.close();
  }, 120000);

  it('el pago con tarjeta rechaza números que no pasan Luhn y vencimientos inválidos o vencidos', async () => {
    const order = await request(API())
      .post('/orders')
      .set(bearer(buyer))
      .send({ items: [{ eventId, ticketType: 'General', quantity: 1 }] })
      .expect(201);
    orderId = order.body.id;

    // Último dígito cambiado: 16 dígitos pero el verificador de Luhn no cierra.
    await request(API()).post(`/orders/${orderId}/pay`).set(bearer(buyer)).send({ card: '4242424242424241' }).expect(400);
    await request(API()).post(`/orders/${orderId}/pay`).set(bearer(buyer)).send({ card: '4242 4242 42' }).expect(400);
    // "1223" sin barra, mes 13 y una tarjeta vencida en diciembre de 2023.
    for (const expiry of ['1223', '13/30', '12/23', '00/30']) {
      await request(API())
        .post(`/orders/${orderId}/pay`)
        .set(bearer(buyer))
        .send({ card: '4242 4242 4242 4242', expiry })
        .expect(400);
    }
    // Las validaciones corren antes del cobro: la orden sigue pendiente y se puede pagar.
    const still = await request(API()).get(`/orders/${orderId}`).set(bearer(buyer)).expect(200);
    expect(still.body.status).toBe('pending');
  });

  it('el comprador paga con tarjeta y vencimiento vigentes', async () => {
    const paid = await request(API())
      .post(`/orders/${orderId}/pay`)
      .set(bearer(buyer))
      .send({ card: '4242 4242 4242 4242', expiry: '12/30' })
      .expect(201);
    expect(paid.body.status).toBe('paid');
    ticketCode = paid.body.tickets[0].code;
    expect(ticketCode).toMatch(/^EVT-/);
  });

  it('el organizador del evento ve la venta pagada, el comprador y la entrada', async () => {
    const response = await request(API()).get('/backoffice/orders').query({ eventId }).set(bearer(organizer)).expect(200);
    expect(response.body).toHaveLength(1);
    const [sale] = response.body;
    validateContract('BackofficeOrder', sale);
    expect(sale).toMatchObject({
      id: orderId,
      status: 'paid',
      total: 1500,
      paymentMethod: 'card',
      buyer: { name: 'Lola Visible', email: buyerEmail },
      event: { id: eventId },
    });
    expect(sale.buyer).not.toHaveProperty('passwordHash');
    expect(sale.tickets).toEqual([expect.objectContaining({ code: ticketCode, status: 'ISSUED', scannedAt: null })]);

    // Sin filtro: todas las ventas de sus eventos, incluida esta.
    const all = await request(API()).get('/backoffice/orders').set(bearer(organizer)).expect(200);
    expect(all.body.map((order: { id: string }) => order.id)).toContain(orderId);
  });

  it('el administrador ve el pago en el backoffice', async () => {
    const response = await request(API()).get('/backoffice/orders').set(bearer(admin)).expect(200);
    const sale = response.body.find((order: { id: string }) => order.id === orderId);
    expect(sale).toMatchObject({ status: 'paid', paymentMethod: 'card', total: 1500, buyer: { email: buyerEmail } });
  });

  it('otro organizador no ve esa venta y comprador y staff no acceden al backoffice', async () => {
    await request(API()).get('/backoffice/orders').query({ eventId }).set(bearer(otherOrganizer)).expect(403);
    const own = await request(API()).get('/backoffice/orders').set(bearer(otherOrganizer)).expect(200);
    expect(own.body.map((order: { id: string }) => order.id)).not.toContain(orderId);

    await request(API()).get('/backoffice/orders').set(bearer(buyer)).expect(403);
    await request(API()).get('/backoffice/orders').set(bearer(staff)).expect(403);
    await request(API()).get('/backoffice/orders').expect(401);
  });

  it('el staff ve al titular en la lista de ingreso y el escaneo se refleja para todos', async () => {
    const before = await request(API()).get(`/check-in/events/${eventId}/attendees`).set(bearer(staff)).expect(200);
    validateContract('EventAttendees', before.body);
    expect(before.body).toMatchObject({ eventId, total: 1, checkedIn: 0 });
    expect(before.body.attendees).toEqual([
      expect.objectContaining({ code: ticketCode, holderName: 'Lola Visible', status: 'ISSUED', scannedAt: null }),
    ]);
    // Solo lo que necesita la puerta: sin email del comprador.
    expect(before.body.attendees[0]).not.toHaveProperty('email');

    await request(API()).post(`/check-in/${ticketCode}/scan`).set(bearer(staff)).send({ eventId }).expect(201);

    const after = await request(API()).get(`/check-in/events/${eventId}/attendees`).set(bearer(staff)).expect(200);
    expect(after.body).toMatchObject({ total: 1, checkedIn: 1 });
    expect(after.body.attendees[0].scannedAt).not.toBeNull();

    // El organizador también ve que la entrada ya se usó.
    const sales = await request(API()).get('/backoffice/orders').query({ eventId }).set(bearer(organizer)).expect(200);
    expect(sales.body[0].tickets[0].scannedAt).not.toBeNull();
  });

  it('la lista de ingreso respeta los permisos', async () => {
    await request(API()).get(`/check-in/events/${eventId}/attendees`).set(bearer(organizer)).expect(200);
    await request(API()).get(`/check-in/events/${eventId}/attendees`).set(bearer(admin)).expect(200);
    await request(API()).get(`/check-in/events/${eventId}/attendees`).set(bearer(otherOrganizer)).expect(403);
    await request(API()).get(`/check-in/events/${eventId}/attendees`).set(bearer(buyer)).expect(403);
    await request(API()).get(`/check-in/events/${eventId}/attendees`).expect(401);
  });
});
