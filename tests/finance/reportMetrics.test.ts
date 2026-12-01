import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  calculatePeriodCapacityHours,
  computeOperationalReportMetrics,
  getAverageCourtPrice,
  parseHoursFromTimes,
  resolveScheduledBookingDate
} from '../../src/modules/finance/domain/reportMetrics';
import { unifyMovements } from '../../src/modules/finance/domain/movements';
import { unifyOperations } from '../../src/modules/finance/domain/operations';
import { parseYmdRangeToPeriod } from '../../src/modules/finance/domain/period';
import { buildFinanceViewSnapshot } from '../../src/modules/finance/domain/summary';
import type {
  BookingMetricSource,
  VenueScheduleProfile
} from '../../src/modules/finance/types/finance.types';

test('JOGO SAAS — FINANZAS 2D.2a: domain/reportMetrics.ts', async (t) => {
  await t.test('filtra por fecha programada (no createdAt), detecta cancelaciones heterogéneas y calcula horas/ocupación', () => {
    const venueProfile: VenueScheduleProfile = {
      weeklySchedule: {
        lunes: { open: '14:00', close: '00:00', isClosed: false },     // 10h
        martes: { open: '14:00', close: '00:00', isClosed: false },    // 10h
        miercoles: { open: '14:00', close: '00:00', isClosed: false }, // 10h
        jueves: { open: '14:00', close: '00:00', isClosed: false },    // 10h
        viernes: { open: '14:00', close: '02:00', isClosed: false },   // 12h (cruce medianoche)
        sabado: { open: '10:00', close: '22:00', isClosed: false },    // 12h
        domingo: { open: '10:00', close: '20:00', isClosed: true }     // 0h (cerrado)
      }
    };
    // Total semanal por cancha: 10+10+10+10+12+12+0 = 64h * 2 canchas = 128h

    const bookings: BookingMetricSource[] = [
      // 1. Creada el mes pasado, PERO programada dentro de la semana (miércoles 2026-04-15, 22:30 -> Mie)
      {
        id: 'b-active-late',
        complexId: 'c1',
        date: '2026-04-15',
        startTime: '2026-04-15T22:30:00',
        endTime: '2026-04-16T00:00:00', // 90 min con cruce de medianoche -> 1.5h
        createdAt: '2026-03-20T10:00:00',
        status: 'confirmed',
        createdSource: 'complejo'
      },
      // 2. Programada el viernes 2026-04-17 con duración explícita de 120 min (2h) y origen Jogo
      {
        id: 'b-active-jogo',
        complexId: 'c1',
        date: '2026-04-17',
        durationMinutes: 120,
        status: 'confirmed',
        createdSource: 'jogo'
      },
      // 3. Programada el lunes 2026-04-13 sin duración explícita ni endTime (fallback 60m = 1h) + createdSource 'erp'
      {
        id: 'b-active-fallback-dur',
        complexId: 'c1',
        date: '2026-04-13',
        startTime: '19:00',
        status: 'confirmed',
        source: 'erp'
      },
      // 4. Creada dentro de la semana, PERO programada la semana siguiente -> NO debe entrar en período
      {
        id: 'b-created-in-scheduled-out',
        complexId: 'c1',
        date: '2026-04-22',
        durationMinutes: 60,
        createdAt: '2026-04-15T12:00:00',
        status: 'confirmed'
      },
      // 5. Cancelada vía status ('Cancelado') -> cuenta como cancelación y NO suma horas jugadas
      {
        id: 'b-cancel-status',
        complexId: 'c1',
        date: '2026-04-14',
        durationMinutes: 120,
        status: 'Cancelado'
      },
      // 6. Cancelada vía paymentStatus ('cancelled_retained')
      {
        id: 'b-cancel-paystatus',
        complexId: 'c1',
        date: '2026-04-16',
        durationMinutes: 60,
        status: 'confirmed',
        paymentStatus: 'cancelled_retained'
      },
      // 7. Cancelada vía payment_status ('fully_refunded')
      {
        id: 'b-cancel-snake',
        complexId: 'c1',
        date: '2026-04-18',
        durationMinutes: 60,
        payment_status: 'fully_refunded'
      },
      // 8. Reserva sin fecha programada (sólo createdAt dentro del período) -> excluida completamente
      {
        id: 'b-unscheduled',
        complexId: 'c1',
        createdAt: '2026-04-15T14:00:00',
        status: 'confirmed'
      },
      // 9. Reserva duplicada por ID -> debe contarse una sola vez
      {
        id: 'b-active-jogo',
        complexId: 'c1',
        date: '2026-04-17',
        durationMinutes: 120,
        status: 'confirmed',
        createdSource: 'jogo'
      }
    ];

    const metrics = computeOperationalReportMetrics({
      targetIds: ['c1'],
      bookings,
      courts: [
        { id: 'court-1', price: 20000 },
        { id: 'court-2', price_per_hour: 30000 }
      ],
      venueProfile,
      startDateStr: '2026-04-13',
      endDateStr: '2026-04-19',
      periodType: 'weekly'
    });

    assert.equal(metrics.periodBookingsCount, 6);
    assert.equal(metrics.activeBookingsCount, 3);
    assert.equal(metrics.cancelledBookingsCount, 3);
    // Horas activas: 1.5 + 2 + 1 = 4.5 -> Math.round(4.5) = 5
    assert.equal(metrics.totalPlayedHours, 5);
    assert.equal(metrics.courtsCount, 2);
    assert.equal(metrics.totalCapacityHours, 128);
    assert.equal(metrics.emptyAvailableHours, 123);
    assert.equal(metrics.occupancyRate, Math.round((5 / 128) * 100));
    assert.equal(metrics.avgCourtPrice, 25000);
    assert.equal(metrics.lostIncome, 123 * 25000);
    assert.equal(metrics.cancelCount, 3);
    assert.equal(metrics.cancelRate, 50);

    // Atribución (b-active-jogo es 'jogo', b-active-fallback-dur es 'erp' -> 2 jogo, 4 complejo)
    assert.equal(metrics.jogoCount, 2);
    assert.equal(metrics.complejoCount, 4);
    assert.equal(metrics.pctJogo, 33);
    assert.equal(metrics.pctComplejo, 67);

    // Serie semanal: Lun(1), Mar(1), Mie(1), Jue(1), Vie(1), Sab(1), Dom(0) = 6 (sin dump a index 0 de b-unscheduled)
    assert.deepEqual(metrics.chartSeries.labels, ['Lun', 'Mar', 'Mie', 'Jue', 'Vie', 'Sab', 'Dom']);
    assert.deepEqual(metrics.chartSeries.counts, [1, 1, 1, 1, 1, 1, 0]);
    assert.equal(metrics.chartSeries.totalInChart, 6);

    assert.equal(resolveScheduledBookingDate({ id: 'x', createdAt: '2026-04-15' }).hasValidDate, false);
  });

  await t.test('calculatePeriodCapacityHours escala correctamente hours[] en semanas, meses de 28/30/31 días y bisiesto Feb 2024 (29 días)', () => {
    const saasHoursProfile: VenueScheduleProfile = {
      hours: [
        { day: 'Lunes', open: true, start: '14:00', end: '00:00' },     // 10h
        { day: 'Martes', open: true, start: '14:00', end: '00:00' },    // 10h
        { day: 'Miércoles', open: true, start: '14:00', end: '00:00' }, // 10h
        { day: 'Jueves', open: true, start: '10:00', end: '23:00' },    // 13h (diferenciado para verificar 29-feb-2024)
        { day: 'Viernes', open: true, start: '14:00', end: '02:00' },   // 12h
        { day: 'Sábado', open: true, start: '10:00', end: '22:00' },    // 12h
        { day: 'Domingo', open: false, start: '10:00', end: '20:00' }   // 0h cerrado
      ]
    };
    // Total semanal por cancha = 10+10+10+13+12+12+0 = 67h

    // 1 semana (13..19 abr 2026) con 1 cancha = 67h
    assert.equal(
      calculatePeriodCapacityHours(saasHoursProfile, '2026-04-13', '2026-04-19', 1),
      67
    );

    // Febrero 2026 (28 días = 4 semanas completas) con 1 cancha = 268h
    assert.equal(
      calculatePeriodCapacityHours(saasHoursProfile, '2026-02-01', '2026-02-28', 1),
      268
    );

    // Febrero 2024 bisiesto (29 días: 1 feb 2024 es jueves y 29 feb 2024 es jueves -> 4 semanas + 1 jueves de 13h)
    // 268 + 13 = 281h (1 cancha), 562h (2 canchas)
    assert.equal(
      calculatePeriodCapacityHours(saasHoursProfile, '2024-02-01', '2024-02-29', 1),
      281
    );
    assert.equal(
      calculatePeriodCapacityHours(saasHoursProfile, '2024-02-01', '2024-02-29', 2),
      562
    );

    // Abril 2026 (30 días: 1 abr es miércoles -> + mié 10h + jue 13h sobre 4 semanas) = 268 + 23 = 291h
    assert.equal(
      calculatePeriodCapacityHours(saasHoursProfile, '2026-04-01', '2026-04-30', 1),
      291
    );

    // Marzo 2026 (31 días: 1 mar es domingo (0h) + lun(10h) + mar(10h)) = 268 + 20 = 288h; con 2 canchas = 576h
    assert.equal(
      calculatePeriodCapacityHours(saasHoursProfile, '2026-03-01', '2026-03-31', 2),
      576
    );
  });

  await t.test('serie mensual (Sem 1..Sem 5) y reserva nocturna 22:30 local no cambia de día', () => {
    const bookings: BookingMetricSource[] = [
      // Día 1 a las 22:30 local -> Sem 1
      { id: 'm1', date: new Date(2026, 3, 1, 22, 30, 0, 0), durationMinutes: 60 },
      // Día 7 a las 23:15 local -> Sem 1 (no Sem 2)
      { id: 'm2', date: new Date(2026, 3, 7, 23, 15, 0, 0), durationMinutes: 60 },
      // Día 14 -> Sem 2
      { id: 'm3', date: '2026-04-14', durationMinutes: 60 },
      // Día 21 -> Sem 3
      { id: 'm4', date: '2026-04-21', durationMinutes: 60 },
      // Día 28 -> Sem 4
      { id: 'm5', date: '2026-04-28', durationMinutes: 60 },
      // Día 30 -> Sem 5
      { id: 'm6', date: '2026-04-30', durationMinutes: 60 }
    ];

    const monthly = computeOperationalReportMetrics({
      bookings,
      courts: [{ price: 18000 }],
      startDateStr: '2026-04-01',
      endDateStr: '2026-04-30',
      periodType: 'monthly'
    });

    assert.deepEqual(monthly.chartSeries.labels, ['Sem 1', 'Sem 2', 'Sem 3', 'Sem 4', 'Sem 5']);
    assert.deepEqual(monthly.chartSeries.counts, [2, 1, 1, 1, 1]);
    assert.equal(monthly.chartSeries.totalInChart, 6);
    assert.equal(getAverageCourtPrice([], [{ price: 22000 }], 15000), 22000);
    assert.equal(getAverageCourtPrice([], [], 15000), 15000);
  });

  await t.test('periodType custom (2026-04-10..2026-04-13): etiquetas dd/MM, claves ISO, bordes y capacidad real', () => {
    const venueProfile: VenueScheduleProfile = {
      weeklySchedule: {
        viernes: { open: '14:00', close: '02:00', isClosed: false }, // 12h (10/04)
        sabado: { open: '10:00', close: '22:00', isClosed: false },  // 12h (11/04)
        domingo: { open: '10:00', close: '18:00', isClosed: true },  // 0h  (12/04)
        lunes: { open: '14:00', close: '22:00', isClosed: false }    // 8h  (13/04)
      }
    };
    // Capacidad 4 días con 2 canchas = (12 + 12 + 0 + 8) * 2 = 64h

    const bookings: BookingMetricSource[] = [
      { id: 'c-before', complexId: 'c1', date: '2026-04-09', durationMinutes: 60, status: 'confirmed' },
      { id: 'c-day1', complexId: 'c1', date: '2026-04-10', durationMinutes: 90, status: 'confirmed' },
      // Reserva nocturna 22:30 local el 11/04 debe quedar en 11/04 y no correr al 12/04
      { id: 'c-day2-late', complexId: 'c1', date: new Date(2026, 3, 11, 22, 30, 0, 0), durationMinutes: 90, status: 'confirmed' },
      { id: 'c-day4', complexId: 'c1', date: '2026-04-13', durationMinutes: 120, status: 'confirmed' },
      { id: 'c-after', complexId: 'c1', date: '2026-04-14', durationMinutes: 60, status: 'confirmed' }
    ];

    const custom = computeOperationalReportMetrics({
      targetIds: ['c1'],
      bookings,
      courts: [{ price: 10000 }, { price: 10000 }],
      venueProfile,
      startDateStr: '2026-04-10',
      endDateStr: '2026-04-13',
      periodType: 'custom'
    });

    assert.equal(custom.chartSeries.mode, 'custom');
    assert.deepEqual(custom.chartSeries.labels, ['10/04', '11/04', '12/04', '13/04']);
    assert.deepEqual(
      custom.chartSeries.points.map((p) => p.key),
      ['2026-04-10', '2026-04-11', '2026-04-12', '2026-04-13']
    );
    assert.deepEqual(custom.chartSeries.counts, [1, 1, 0, 1]);
    assert.equal(custom.chartSeries.totalInChart, 3);
    assert.equal(custom.periodBookingsCount, 3);
    assert.equal(custom.totalPlayedHours, 5); // 1.5 + 1.5 + 2 = 5h
    assert.equal(custom.totalCapacityHours, 64);
    assert.equal(custom.emptyAvailableHours, 59);
  });

  await t.test('aislamiento multi-complejo estricto (trim, case-insensitive, huérfanas y paridad con summary.ts)', () => {
    const rawBookings: BookingMetricSource[] = [
      { id: 'b-upper', complexId: 'Complejo_A', date: '2026-04-15', durationMinutes: 60, status: 'confirmed', price: 20000 },
      { id: 'b-legacy-field', complejoId: ' complejo_a ', date: '2026-04-16', durationMinutes: 120, status: 'confirmed', price: 20000 },
      { id: 'b-foreign', complexId: 'complejo_b', date: '2026-04-15', durationMinutes: 60, status: 'confirmed', price: 20000 },
      { id: 'b-orphan', date: '2026-04-15', durationMinutes: 60, status: 'confirmed', price: 20000 }
    ];

    const scoped = computeOperationalReportMetrics({
      targetIds: [' COMPLEJO_A '],
      bookings: rawBookings,
      courts: [{ price: 20000 }],
      startDateStr: '2026-04-13',
      endDateStr: '2026-04-19',
      periodType: 'weekly'
    });

    assert.equal(scoped.periodBookingsCount, 2);
    assert.equal(scoped.totalPlayedHours, 3);

    // targetIds vacío -> modo global incluye propio, foráneo y huérfana
    const globalMetrics = computeOperationalReportMetrics({
      targetIds: [],
      bookings: rawBookings,
      courts: [{ price: 20000 }],
      startDateStr: '2026-04-13',
      endDateStr: '2026-04-19',
      periodType: 'weekly'
    });
    assert.equal(globalMetrics.periodBookingsCount, 4);

    // Paridad exacta con buildFinanceViewSnapshot bajo targetIds con espacios/mayúsculas
    const range = parseYmdRangeToPeriod('2026-04-13', '2026-04-19', 'weekly');
    const unifiedOps = rawBookings.flatMap((b) =>
      unifyOperations({
        targetId: '',
        targetIds: [],
        operations: [],
        bookings: [
          {
            id: b.id,
            complexId: b.complexId,
            complejoId: b.complejoId,
            price: b.price,
            status: b.status,
            date: typeof b.date === 'string' ? b.date : '2026-04-15',
            createdAt: typeof b.date === 'string' ? `${b.date}T12:00:00` : '2026-04-15T12:00:00'
          }
        ]
      }).map((u) => ({
        ...u,
        complexId: b.complexId,
        complejoId: b.complejoId
      }))
    );
    const unifiedMovs = unifyMovements({
      targetId: '',
      targetIds: [],
      financialMovements: [],
      operations: [],
      bookings: []
    });
    const snapshot = buildFinanceViewSnapshot({
      targetIds: [' COMPLEJO_A '],
      operations: unifiedOps,
      movements: unifiedMovs,
      range
    });
    assert.equal(snapshot.agendaBookingsCount, scoped.periodBookingsCount);

    const globalSnapshot = buildFinanceViewSnapshot({
      targetIds: [],
      operations: unifiedOps,
      movements: unifiedMovs,
      range
    });
    assert.equal(globalSnapshot.agendaBookingsCount, globalMetrics.periodBookingsCount);

    // Regresión HALLAZGO-01: scopes vacíos/espacios, mixto y multi-complejo mantienen paridad semántica
    for (const blankIds of [[' ', ''], ['']]) {
      const blankMetrics = computeOperationalReportMetrics({
        targetIds: blankIds,
        bookings: rawBookings,
        courts: [{ price: 20000 }],
        startDateStr: '2026-04-13',
        endDateStr: '2026-04-19',
        periodType: 'weekly'
      });
      const blankSnapshot = buildFinanceViewSnapshot({
        targetIds: blankIds,
        operations: unifiedOps,
        movements: unifiedMovs,
        range
      });
      assert.equal(blankMetrics.periodBookingsCount, 4);
      assert.equal(blankSnapshot.agendaBookingsCount, blankMetrics.periodBookingsCount);
      assert.deepEqual(blankSnapshot.targetIds, []);
      assert.equal(blankSnapshot.currentSummary.economicIncome, 80000);
    }

    const mixedMetrics = computeOperationalReportMetrics({
      targetIds: [' COMPLEJO_A ', ' ', ''],
      bookings: rawBookings,
      courts: [{ price: 20000 }],
      startDateStr: '2026-04-13',
      endDateStr: '2026-04-19',
      periodType: 'weekly'
    });
    const mixedSnapshot = buildFinanceViewSnapshot({
      targetIds: [' COMPLEJO_A ', ' ', ''],
      operations: unifiedOps,
      movements: unifiedMovs,
      range
    });
    assert.equal(mixedMetrics.periodBookingsCount, 2);
    assert.equal(mixedSnapshot.agendaBookingsCount, mixedMetrics.periodBookingsCount);
    assert.deepEqual(mixedSnapshot.targetIds, ['complejo_a']);
    assert.equal(mixedSnapshot.currentSummary.economicIncome, 40000);

    const multiMetrics = computeOperationalReportMetrics({
      targetIds: [' COMPLEJO_A ', 'complejo_b'],
      bookings: rawBookings,
      courts: [{ price: 20000 }],
      startDateStr: '2026-04-13',
      endDateStr: '2026-04-19',
      periodType: 'weekly'
    });
    const multiSnapshot = buildFinanceViewSnapshot({
      targetIds: [' COMPLEJO_A ', 'complejo_b'],
      operations: unifiedOps,
      movements: unifiedMovs,
      range
    });
    assert.equal(multiMetrics.periodBookingsCount, 3);
    assert.equal(multiSnapshot.agendaBookingsCount, multiMetrics.periodBookingsCount);
    assert.deepEqual(multiSnapshot.targetIds, ['complejo_a', 'complejo_b']);
    assert.equal(multiSnapshot.currentSummary.economicIncome, 60000);
  });

  await t.test('duraciones nocturnas (23:00→00:30 = 1.5h, 22:00→02:00 = 4h) y resguardo < 24h para reservas', () => {
    const night90 = computeOperationalReportMetrics({
      bookings: [
        { id: 'n1', date: '2026-04-15', startTime: '23:00', endTime: '00:30', status: 'confirmed' }
      ],
      startDateStr: '2026-04-13',
      endDateStr: '2026-04-19',
      periodType: 'weekly'
    });
    assert.equal(night90.totalPlayedHours, 2); // Math.round(1.5) = 2h

    const nightCombined = computeOperationalReportMetrics({
      bookings: [
        { id: 'n1', date: '2026-04-15', startTime: '23:00', endTime: '00:30', status: 'confirmed' }, // 1.5h
        { id: 'n2', date: '2026-04-16', startTime: '22:00', endTime: '02:00', status: 'confirmed' }, // 4h
        { id: 'n3', date: '2026-04-17', startTime: '18:00', endTime: '19:30', status: 'confirmed' }  // 1.5h -> total exacto 7h
      ],
      startDateStr: '2026-04-13',
      endDateStr: '2026-04-19',
      periodType: 'weekly'
    });
    assert.equal(nightCombined.totalPlayedHours, 7);

    // Una reserva con startTime='00:00' y endTime='24:00' o timestamps de 24h NO debe convertirse en 24h sino caer al fallback de 60m (1h)
    const guarded24h = computeOperationalReportMetrics({
      bookings: [
        { id: 'g1', date: '2026-04-15', startTime: '00:00', endTime: '24:00', status: 'confirmed' },
        { id: 'g2', date: '2026-04-16', startTime: '2026-04-16T00:00:00', endTime: '2026-04-17T00:00:00', status: 'confirmed' }
      ],
      startDateStr: '2026-04-13',
      endDateStr: '2026-04-19',
      periodType: 'weekly'
    });
    assert.equal(guarded24h.totalPlayedHours, 2); // 1h + 1h fallback
  });

  await t.test('regresión H-03: matriz completa de parseHoursFromTimes y fallback de capacidad sin inflación 10h/día', () => {
    const cases: Array<[string, string, number]> = [
      ['09:00', '18:00', 9],
      ['22:00', '02:00', 4],
      ['14:00', '14:00', 0],
      ['00:00', '00:00', 0],
      ['14:00', '24:00', 10],
      ['00:00', '24:00', 24],
      ['24:00', '10:00', 0],
      ['25:99', '00:00', 0],
      ['14:75', '22:00', 0],
      ['14:00', '24:30', 0],
      ['', '', 0]
    ];
    for (const [open, close, expected] of cases) {
      assert.equal(parseHoursFromTimes(open, close), expected, `${open} -> ${close}`);
    }

    // 1. Ausencia total de configuración -> fallback histórico 14:00 -> 00:00 (10h/día * 7 = 70h)
    assert.equal(calculatePeriodCapacityHours(null, '2026-04-13', '2026-04-19', 1), 70);
    assert.equal(calculatePeriodCapacityHours({}, '2026-04-13', '2026-04-19', 1), 70);

    // 2. Día inválido en weeklySchedule se excluye (0h) sin inflar y días válidos suman normal
    const partialInvalidWeekly: VenueScheduleProfile = {
      weeklySchedule: {
        lunes: { open: '25:99', close: '00:00', isClosed: false },
        martes: { open: '10:00', close: '20:00', isClosed: false }
      }
    };
    assert.equal(calculatePeriodCapacityHours(partialInvalidWeekly, '2026-04-13', '2026-04-19', 1), 10);

    // 3. Configuración explícita completamente inválida -> 0h (NO vuelve a 10h/día)
    const allInvalidWeekly: VenueScheduleProfile = {
      weeklySchedule: {
        lunes: { open: '25:99', close: '00:00', isClosed: false },
        martes: { open: '14:00', close: '24:30', isClosed: false },
        miercoles: { open: '14:00', close: '14:00', isClosed: false }
      }
    };
    assert.equal(calculatePeriodCapacityHours(allInvalidWeekly, '2026-04-13', '2026-04-19', 1), 0);

    const allInvalidHoursByDay: VenueScheduleProfile = {
      hours: [{ day: 'Lunes', open: true, start: '14:75', end: '22:00' }]
    };
    assert.equal(calculatePeriodCapacityHours(allInvalidHoursByDay, '2026-04-13', '2026-04-19', 1), 0);

    const allInvalidHoursUnnamed: VenueScheduleProfile = {
      hours: [{ open: true, start: '25:99', end: '00:00' }]
    };
    assert.equal(calculatePeriodCapacityHours(allInvalidHoursUnnamed, '2026-04-13', '2026-04-19', 1), 0);

    assert.equal(
      calculatePeriodCapacityHours({ openTime: '25:99', closeTime: '00:00' }, '2026-04-13', '2026-04-19', 1),
      0
    );
    assert.equal(
      calculatePeriodCapacityHours({ openTime: '14:00', closeTime: '24:30' }, '2026-04-13', '2026-04-19', 1),
      0
    );

    // 4. Todos los días cerrados -> 0h sin fallback artificial
    assert.equal(
      calculatePeriodCapacityHours(
        { weeklySchedule: { lunes: { open: '10:00', close: '20:00', isClosed: true } } },
        '2026-04-13',
        '2026-04-19',
        1
      ),
      0
    );
  });
});
