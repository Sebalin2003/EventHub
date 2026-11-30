import { describe, it, expect, beforeEach, vi } from 'vitest';
import { In } from 'typeorm';
import { TicketsService } from './tickets.service.js';
import { User } from '../identity/entities/user.entity.js';

/** Lista de ingreso del staff y entradas por orden para el backoffice (EVH-144). */
describe('TicketsService: lista de ingreso y entradas del backoffice', () => {
  let ticketsRepo: any;
  let usersRepo: any;
  let service: TicketsService;

  beforeEach(() => {
    usersRepo = {
      find: vi.fn(async () => [{ id: 'u-1', firstName: 'Lola', lastName: 'Visible' }]),
    };
    ticketsRepo = {
      find: vi.fn(async () => [
        { id: 't-1', code: 'EVT-AAA', orderId: 'o-1', userId: 'u-1', ticketType: 'General', status: 'ISSUED', scannedAt: null, createdAt: new Date('2026-11-30T10:00:00Z') },
        { id: 't-2', code: 'EVT-BBB', orderId: 'o-2', userId: 'u-borrado', ticketType: null, status: 'USED', scannedAt: new Date('2026-11-30T20:00:00Z'), createdAt: new Date('2026-11-30T11:00:00Z') },
        { id: 't-3', code: 'EVT-CCC', orderId: 'o-1', userId: 'u-1', ticketType: 'General', status: 'ISSUED', scannedAt: null, createdAt: new Date('2026-11-30T10:00:00Z') },
      ]),
      manager: { getRepository: vi.fn(() => usersRepo) },
    };
    service = new TicketsService(ticketsRepo);
  });

  it('devuelve cada entrada con el nombre del titular, sin email ni datos de pago', async () => {
    const attendees = await service.listAttendees('evt-1');

    expect(ticketsRepo.find).toHaveBeenCalledWith({ where: { eventId: 'evt-1' }, order: { createdAt: 'ASC' } });
    expect(ticketsRepo.manager.getRepository).toHaveBeenCalledWith(User);
    // Un solo pedido de usuarios, sin repetidos, y solo nombre y apellido.
    expect(usersRepo.find).toHaveBeenCalledWith({
      where: { id: In(['u-1', 'u-borrado']) },
      select: { id: true, firstName: true, lastName: true },
    });
    expect(attendees[0]).toEqual({
      ticketId: 't-1',
      code: 'EVT-AAA',
      orderId: 'o-1',
      ticketType: 'General',
      status: 'ISSUED',
      scannedAt: null,
      purchasedAt: new Date('2026-11-30T10:00:00Z'),
      holderName: 'Lola Visible',
    });
    expect(attendees[1]).toMatchObject({ code: 'EVT-BBB', status: 'USED', holderName: 'Titular' });
    expect(attendees).toHaveLength(3);
  });

  it('evento sin entradas: lista vacía sin consultar usuarios', async () => {
    ticketsRepo.find.mockResolvedValue([]);

    await expect(service.listAttendees('evt-vacio')).resolves.toEqual([]);
    expect(usersRepo.find).not.toHaveBeenCalled();
  });

  it('findByOrderIds: busca las entradas de varias órdenes y no consulta si no hay órdenes', async () => {
    await service.findByOrderIds(['o-1', 'o-2']);
    expect(ticketsRepo.find).toHaveBeenCalledWith({ where: { orderId: In(['o-1', 'o-2']) }, order: { createdAt: 'ASC' } });

    ticketsRepo.find.mockClear();
    await expect(service.findByOrderIds([])).resolves.toEqual([]);
    expect(ticketsRepo.find).not.toHaveBeenCalled();
  });
});
