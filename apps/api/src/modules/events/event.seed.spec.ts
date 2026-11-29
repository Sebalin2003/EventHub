import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EventSeed, seedShiftDays } from './event.seed.js';

const DAY_MS = 24 * 60 * 60 * 1000;

describe('EventSeed: fechas del catálogo en bases ya existentes', () => {
  let eventRepository: any;
  let userRepository: any;
  let seed: EventSeed;

  const storedEvents = (firstDate: string) =>
    Array.from({ length: 20 }, (_, index) => ({
      id: `uuid-${index + 1}`,
      legacyId: `e${index + 1}`,
      city: 'CABA',
      date: new Date(Date.parse(firstDate) + index * 4 * DAY_MS),
    }));

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-11-29T12:00:00.000Z'));
    userRepository = {
      findOne: vi.fn(async () => ({ id: 'org-1' })),
      findOneOrFail: vi.fn(async () => ({ id: 'org-1', firstName: 'Río Plata', lastName: 'Producciones' })),
      save: vi.fn(),
    };
    eventRepository = {
      findOne: vi.fn(async () => ({ id: 'existing', city: 'CABA' })),
      save: vi.fn(),
      find: vi.fn(),
      update: vi.fn(async () => ({ affected: 1 })),
    };
    seed = new EventSeed(eventRepository, userRepository);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('corre todas las fechas del seed si la base trae eventos que ya empezaron', async () => {
    // Base creada antes del cambio: e1 = 15/09/2026, ya pasado.
    eventRepository.find.mockResolvedValue(storedEvents('2026-09-15T09:00:00.000Z'));

    await seed.onModuleInit();

    expect(eventRepository.save).not.toHaveBeenCalled();
    expect(eventRepository.update).toHaveBeenCalledTimes(20);
    const [firstId, firstChange] = eventRepository.update.mock.calls[0];
    expect(firstId).toBe('uuid-1');
    // El primer evento queda dos semanas adelante (como en el seed de la web) y todos en el futuro.
    const days = (firstChange.date.getTime() - Date.now()) / DAY_MS;
    expect(days).toBeGreaterThan(13);
    expect(days).toBeLessThanOrEqual(15);
    for (const [, change] of eventRepository.update.mock.calls) {
      expect(change.date.getTime()).toBeGreaterThan(Date.now());
      expect(change.endDate.getTime()).toBeGreaterThanOrEqual(change.date.getTime());
    }
  });

  it('no toca las fechas si todos los eventos del seed siguen en el futuro', async () => {
    eventRepository.find.mockResolvedValue(storedEvents('2026-12-20T09:00:00.000Z'));

    await expect(seed.refreshSeedDates()).resolves.toBe(0);
    expect(eventRepository.update).not.toHaveBeenCalled();
  });

  it('a cualquier hora del día deja el primer evento entre 14 y 15 días adelante (mismo criterio que la web)', () => {
    const firstEvent = Date.parse('2026-09-15T09:00:00.000Z');
    for (const now of ['2026-11-29T00:00:00.000Z', '2026-11-29T08:59:00.000Z', '2026-11-29T12:00:00.000Z', '2026-11-29T23:59:00.000Z']) {
      const shifted = firstEvent + seedShiftDays(Date.parse(now)) * DAY_MS;
      const daysAhead = (shifted - Date.parse(now)) / DAY_MS;
      expect(daysAhead, now).toBeGreaterThanOrEqual(14);
      expect(daysAhead, now).toBeLessThan(15);
    }
  });
});
