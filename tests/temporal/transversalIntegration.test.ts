import test from 'node:test';
import assert from 'node:assert/strict';

import {
  DEFAULT_COMPLEX_TIMEZONE,
  extractCalendarYmdInTimeZone,
  formatInstantInTimeZoneEs,
  formatTimeInTimeZone,
  parseTemporalValue,
  resolveBookingTemporal,
  resolveTemporalTimeZone,
} from '../../src/shared/temporal';
import {
  buildFinanceViewSnapshot,
  getPeriodRange,
  unifyMovements,
  unifyOperations,
} from '../../src/modules/finance';
import { buildUnifiedReportSnapshotData } from '../../src/lib/weeklyReportPdfGenerator';
import { safeFormatDate } from '../../src/lib/utils';
import { calculateCancellationRecommendation, DEFAULT_CANCELLATION_POLICY } from '../../src/lib/cancellationPolicy';
import { calculateUserLifecycleMetrics, parseYMD } from '../../src/lib/userMetrics';
import { buildCrmActivityIndex } from '../../src/lib/crmActivityIndex';
import { computeDemandAnalytics } from '../../src/components/demand/demandAnalytics';
import { consumeProductBatchesFifo } from '../../src/lib/inventoryFifo';
import {
  calculateWeeklyObligations,
  evaluateBillingNoticeState,
  isPeriodClosed,
} from '../../src/lib/weeklyBilling';

const AR_TZ = 'America/Argentina/Buenos_Aires';
const MADRID_TZ = 'Europe/Madrid';
const COMPLEX_ID = 'complex_ar_1';

function buildVenue(timeZone: string, id = COMPLEX_ID) {
  return {
    id,
    name: `Complejo ${timeZone}`,
    timeZone,
    schedule: {
      timeZone,
      hours: [
        { day: 'Lunes', open: true, start: '08:00', end: '23:00' },
        { day: 'Martes', open: true, start: '08:00', end: '23:00' },
        { day: 'Miércoles', open: true, start: '08:00', end: '23:00' },
        { day: 'Jueves', open: true, start: '08:00', end: '23:00' },
        { day: 'Viernes', open: true, start: '08:00', end: '02:00' },
        { day: 'Sábado', open: true, start: '08:00', end: '02:00' },
        { day: 'Domingo', open: true, start: '08:00', end: '23:00' },
      ],
    },
  };
}

test('Integración temporal transversal de Jogo (Paso 2)', async (t) => {
  await t.test('Escenario 1: Operación comercial a las 16:15 hora del complejo sin corrimiento', () => {
    // 2026-10-19T16:15:00-03:00 === 2026-10-19T19:15:00.000Z
    const opCreatedIso = '2026-10-19T19:15:00.000Z';
    const venue = buildVenue(AR_TZ);

    const unifiedOps = unifyOperations({
      targetId: COMPLEX_ID,
      targetIds: [COMPLEX_ID],
      operations: [
        {
          id: 'op_pos_1615',
          complexId: COMPLEX_ID,
          operationType: 'pos_sale',
          concept: 'Venta Mostrador Bebidas',
          contractualAmount: 6500,
          totalCollected: 6500,
          amountPending: 0,
          paymentStatus: 'paid',
          paymentMethod: 'cash',
          createdAt: opCreatedIso,
        },
      ],
      bookings: [],
      legacyTransactions: [],
      temporalContext: venue,
    });

    assert.equal(unifiedOps.length, 1);
    assert.equal(unifiedOps[0].hasValidDate, true);
    assert.equal(unifiedOps[0].date?.toISOString(), opCreatedIso);
    assert.equal(formatTimeInTimeZone(unifiedOps[0].date, AR_TZ), '16:15');
    assert.equal(
      formatInstantInTimeZoneEs(unifiedOps[0].date, AR_TZ, {
        style: 'short_month_year',
        includeTime: true,
      }),
      '19 Oct, 2026, 16:15'
    );
    assert.equal(
      safeFormatDate(unifiedOps[0].date, 'd MMM, yyyy, HH:mm', venue),
      '19 Oct, 2026, 16:15'
    );
  });

  await t.test('Escenario 2: Movimiento financiero a las 16:20 hora del complejo conserva su momento real de cobro', () => {
    const opCreatedIso = '2026-10-19T19:00:00.000Z'; // 16:00 AR
    const movPaidIso = '2026-10-19T19:20:00.000Z'; // 16:20 AR
    const venue = buildVenue(AR_TZ);

    const unifiedMovs = unifyMovements({
      targetId: COMPLEX_ID,
      targetIds: [COMPLEX_ID],
      financialMovements: [
        {
          id: 'mov_1620',
          complexId: COMPLEX_ID,
          operationId: 'op_b1',
          flow: 'income',
          category: 'Cobro reserva',
          amount: 12000,
          paymentMethod: 'transfer',
          paidAt: movPaidIso,
          createdAt: opCreatedIso,
        },
      ],
      operations: [],
      bookings: [],
      legacyTransactions: [],
      temporalContext: venue,
    });

    assert.equal(unifiedMovs.length, 1);
    assert.equal(unifiedMovs[0].date?.toISOString(), movPaidIso);
    assert.equal(formatTimeInTimeZone(unifiedMovs[0].date, AR_TZ), '16:20');
    assert.equal(
      safeFormatDate(unifiedMovs[0].date, 'HH:mm', venue),
      '16:20'
    );
  });

  await t.test('Escenario 3: Reserva creada a las 16:00 para turno 20:00-21:00 con cobro posterior a las 16:20', () => {
    const venue = buildVenue(AR_TZ);
    const opCreatedIso = '2026-10-19T19:00:00.000Z'; // 16:00 AR
    const paidAtIso = '2026-10-19T19:20:00.000Z'; // 16:20 AR
    const slotStartIso = '2026-10-19T23:00:00.000Z'; // 20:00 AR
    const slotEndIso = '2026-10-20T00:00:00.000Z'; // 21:00 AR

    const booking = {
      id: 'bk_2000',
      complexId: COMPLEX_ID,
      courtId: 'c1',
      courtName: 'Cancha 1',
      date: '2026-10-19',
      startTime: '20:00',
      endTime: '21:00',
      startAt: slotStartIso,
      endAt: slotEndIso,
      startAtMs: Date.parse(slotStartIso),
      endAtMs: Date.parse(slotEndIso),
      durationMinutes: 60,
      price: 20000,
      status: 'confirmado',
      createdAt: opCreatedIso,
      clientName: 'Luciano',
      clientPhone: '1155550001',
    };

    const operation = {
      id: 'op_bk_2000',
      complexId: COMPLEX_ID,
      bookingId: 'bk_2000',
      operationType: 'court_booking',
      concept: 'Reserva Cancha 1',
      contractualAmount: 20000,
      totalCollected: 10000,
      amountPending: 10000,
      paymentStatus: 'partial',
      paymentMethod: 'mercado_pago',
      createdAt: opCreatedIso,
      bookingDate: '2026-10-19',
      bookingStartTime: '20:00',
    };

    const movement = {
      id: 'mov_bk_2000',
      complexId: COMPLEX_ID,
      operationId: 'op_bk_2000',
      bookingId: 'bk_2000',
      flow: 'income',
      category: 'Seña reserva',
      amount: 10000,
      paymentMethod: 'mercado_pago',
      effectiveDate: paidAtIso,
      createdAt: paidAtIso,
    };

    // 1) Agenda: horario del turno es 20:00-21:00
    const slotTemporal = resolveBookingTemporal(booking, venue.schedule);
    assert.equal(slotTemporal.valid, true);
    assert.equal(slotTemporal.startTime, '20:00');
    assert.equal(slotTemporal.endTime, '21:00');
    assert.equal(slotTemporal.startAtMs, Date.parse(slotStartIso));
    assert.equal(slotTemporal.endAtMs, Date.parse(slotEndIso));

    // 2) Finanzas: operación comercial = 16:00, movimiento de cobro = 16:20
    const unifiedOps = unifyOperations({
      targetId: COMPLEX_ID,
      targetIds: [COMPLEX_ID],
      operations: [operation],
      bookings: [booking],
      temporalContext: venue,
    });
    const unifiedMovs = unifyMovements({
      targetId: COMPLEX_ID,
      targetIds: [COMPLEX_ID],
      financialMovements: [movement],
      operations: [operation],
      bookings: [booking],
      temporalContext: venue,
    });

    assert.equal(formatTimeInTimeZone(unifiedOps[0].date, AR_TZ), '16:00');
    assert.equal(formatTimeInTimeZone(unifiedMovs[0].date, AR_TZ), '16:20');

    // 3) Cancelación evalúa anticipación respecto del inicio del turno (20:00), no de 16:00
    const atCreation = new Date(opCreatedIso); // Faltan exactamente 4.0 horas para las 20:00
    const cancelRec = calculateCancellationRecommendation(
      booking,
      DEFAULT_CANCELLATION_POLICY,
      atCreation,
      venue.schedule
    );
    assert.equal(cancelRec.canCalculate, true);
    assert.equal(cancelRec.hoursAnticipation, 4);
    assert.equal(cancelRec.recommendedAction, 'retain');

    // 4) Demanda clasifica por horario del turno (hora 20), no por createdAt (16)
    const demand = computeDemandAnalytics({
      bookings: [booking as any],
      effectiveCourts: [{ id: 'c1', name: 'Cancha 1', sport: 'Fútbol 5' }],
      visibleCourts: [{ id: 'c1', name: 'Cancha 1', sport: 'Fútbol 5' }],
      venue,
      filter: 'today',
      selectedSports: [],
      selectedCourtIds: [],
      courtColorMap: new Map([['c1', '#129D44']]),
      complexName: venue.name,
      now: atCreation,
    });
    assert.equal(demand.kpis.totalReservations, 1);
    assert.equal(demand.hourTotals.get(20), 1);
    assert.equal(demand.hourTotals.get(16) ?? 0, 0);
  });

  await t.test('Escenario 4: Registros cercanos a medianoche y cambio de mes/año (23:30 y 00:30 AR)', () => {
    const venue = buildVenue(AR_TZ);
    // 2026-12-31 23:30:00 AR === 2027-01-01 02:30:00Z (en UTC ya es 2027!)
    const dec31LateIso = '2027-01-01T02:30:00.000Z';
    // 2027-01-01 00:30:00 AR === 2027-01-01 03:30:00Z
    const jan01EarlyIso = '2027-01-01T03:30:00.000Z';

    assert.equal(extractCalendarYmdInTimeZone(dec31LateIso, AR_TZ), '2026-12-31');
    assert.equal(extractCalendarYmdInTimeZone(jan01EarlyIso, AR_TZ), '2027-01-01');

    // Finanzas / Períodos
    const decOpsAndMovs = {
      operations: [
        {
          id: 'op_dec31',
          complexId: COMPLEX_ID,
          operationType: 'pos_sale',
          concept: 'Venta 31 Dic 23:30',
          contractualAmount: 5000,
          totalCollected: 5000,
          amountPending: 0,
          paymentStatus: 'paid',
          paymentMethod: 'cash',
          createdAt: dec31LateIso,
        },
        {
          id: 'op_jan01',
          complexId: COMPLEX_ID,
          operationType: 'pos_sale',
          concept: 'Venta 1 Ene 00:30',
          contractualAmount: 9000,
          totalCollected: 9000,
          amountPending: 0,
          paymentStatus: 'paid',
          paymentMethod: 'transfer',
          createdAt: jan01EarlyIso,
        },
      ],
      movements: [
        {
          id: 'mov_dec31',
          complexId: COMPLEX_ID,
          operationId: 'op_dec31',
          flow: 'income',
          category: 'Venta mostrador',
          amount: 5000,
          paymentMethod: 'cash',
          paidAt: dec31LateIso,
        },
        {
          id: 'mov_jan01',
          complexId: COMPLEX_ID,
          operationId: 'op_jan01',
          flow: 'income',
          category: 'Venta mostrador',
          amount: 9000,
          paymentMethod: 'transfer',
          paidAt: jan01EarlyIso,
        },
      ],
    };

    const decUnifiedOps = unifyOperations({
      targetId: COMPLEX_ID,
      targetIds: [COMPLEX_ID],
      operations: decOpsAndMovs.operations,
      bookings: [],
      temporalContext: venue,
    });
    const decUnifiedMovs = unifyMovements({
      targetId: COMPLEX_ID,
      targetIds: [COMPLEX_ID],
      financialMovements: decOpsAndMovs.movements,
      operations: decOpsAndMovs.operations,
      temporalContext: venue,
    });

    // Rango de "today" evaluado exactamente el 31/12/2026 a las 23:45 AR (02:45Z del 1/1/2027)
    const nowDec31Ar = new Date('2027-01-01T02:45:00.000Z');
    const decRange = getPeriodRange('today', nowDec31Ar, venue);
    const decSnap = buildFinanceViewSnapshot({
      targetIds: [COMPLEX_ID],
      operations: decUnifiedOps,
      movements: decUnifiedMovs,
      rawFinancialMovements: decOpsAndMovs.movements,
      range: decRange,
    });
    assert.equal(decSnap.currentSummary.cashAvailable, 5000);
    assert.equal(decSnap.mostradorCount, 1);

    // Reporte mensual de Diciembre 2026 incluye solo op_dec31 (no op_jan01)
    const reportDec = buildUnifiedReportSnapshotData({
      targetId: COMPLEX_ID,
      targetIds: [COMPLEX_ID],
      periodType: 'monthly',
      startDateStr: '2026-12-01',
      endDateStr: '2026-12-31',
      operations: decOpsAndMovs.operations,
      movements: decOpsAndMovs.movements,
      venueProfile: venue,
    });
    assert.equal(reportDec.snapshot.currentSummary.cashAvailable, 5000);

    // CRM parseYMD conserva 2026-12-31 para 2027-01-01T02:30:00Z en AR
    assert.deepEqual(parseYMD(dec31LateIso, venue.schedule), {
      year: 2026,
      month: 12,
      day: 31,
    });

    // Liquidación semanal: domingo 2026-12-27 cierra a las 23:59:59.999 AR (= 2026-12-28T02:59:59.999Z)
    assert.equal(
      isPeriodClosed('2026-12-27', new Date('2026-12-28T02:30:00.000Z'), venue),
      false
    );
    assert.equal(
      isPeriodClosed('2026-12-27', new Date('2026-12-28T03:05:00.000Z'), venue),
      true
    );
  });

  await t.test('Escenario 5: Consistencia punta a punta entre Finanzas, Caja, Reporte PDF, Tickets, CRM, Demanda, FIFO y Liquidación', () => {
    const venue = buildVenue(AR_TZ);
    // Jueves 2026-12-17 14:00 AR (= 17:00Z) para consulta semanal
    const evalNow = new Date('2026-12-17T17:00:00.000Z');
    // Turno jugado el domingo 2026-12-13 22:00-23:00 AR (= 2026-12-14T01:00Z..02:00Z)
    const bookingStartIso = '2026-12-14T01:00:00.000Z';
    const bookingEndIso = '2026-12-14T02:00:00.000Z';
    const bookingCreatedIso = '2026-12-13T18:00:00.000Z'; // 15:00 AR del 13/12

    const booking: any = {
      id: 'bk_e2e_1',
      complexId: COMPLEX_ID,
      courtId: 'c1',
      courtName: 'Cancha Central',
      date: '2026-12-13',
      startTime: '22:00',
      endTime: '23:00',
      startAt: bookingStartIso,
      endAt: bookingEndIso,
      startAtMs: Date.parse(bookingStartIso),
      endAtMs: Date.parse(bookingEndIso),
      durationMinutes: 60,
      price: 30000,
      status: 'confirmado',
      createdSource: 'jogo',
      createdAt: bookingCreatedIso,
      userId: 'u_1',
      clientName: 'Mateo',
      clientPhone: '1144449999',
    };

    const op: any = {
      id: 'op_e2e_1',
      complexId: COMPLEX_ID,
      bookingId: 'bk_e2e_1',
      operationType: 'court_booking',
      concept: 'Reserva Cancha Central',
      contractualAmount: 30000,
      totalCollected: 30000,
      amountPending: 0,
      paymentStatus: 'paid',
      paymentMethod: 'cash',
      createdAt: bookingCreatedIso,
      bookingDate: '2026-12-13',
    };

    const mov: any = {
      id: 'mov_e2e_1',
      complexId: COMPLEX_ID,
      operationId: 'op_e2e_1',
      bookingId: 'bk_e2e_1',
      flow: 'income',
      category: 'Cobro reserva',
      amount: 30000,
      paymentMethod: 'cash',
      paidAt: '2026-12-14T01:05:00.000Z', // 22:05 AR del 13/12
      createdAt: '2026-12-14T01:05:00.000Z',
    };

    // 1. Finanzas & Caja (semana anterior 2026-12-07..2026-12-13 respecto de 2026-12-17)
    const range = getPeriodRange('last_week', evalNow, venue);
    const ops = unifyOperations({
      targetId: COMPLEX_ID,
      targetIds: [COMPLEX_ID],
      operations: [op],
      bookings: [booking],
      temporalContext: venue,
    });
    const movs = unifyMovements({
      targetId: COMPLEX_ID,
      targetIds: [COMPLEX_ID],
      financialMovements: [mov],
      operations: [op],
      bookings: [booking],
      temporalContext: venue,
    });
    const finSnap = buildFinanceViewSnapshot({
      targetIds: [COMPLEX_ID],
      operations: ops,
      movements: movs,
      rawFinancialMovements: [mov],
      range,
    });

    // 2. Reportes PDF mismo rango 2026-12-07..2026-12-13
    const repSnap = buildUnifiedReportSnapshotData({
      targetId: COMPLEX_ID,
      targetIds: [COMPLEX_ID],
      periodType: 'weekly',
      startDateStr: '2026-12-07',
      endDateStr: '2026-12-13',
      bookings: [booking],
      operations: [op],
      movements: [mov],
      venueProfile: venue,
    });

    assert.equal(finSnap.currentSummary.cashAvailable, 30000);
    assert.equal(finSnap.cajaBreakdown.incomes.find((i) => i.key === 'cash')?.amount, 30000);
    assert.equal(repSnap.snapshot.currentSummary.cashAvailable, 30000);
    assert.equal(repSnap.snapshot.cajaBreakdown.incomes.find((i) => i.key === 'cash')?.amount, 30000);
    assert.equal(finSnap.agendaBookingsCount, 1);
    assert.equal(repSnap.snapshot.agendaBookingsCount, 1);

    // 3. Ticket format consistente
    assert.equal(safeFormatDate(mov.paidAt, 'd MMM, yyyy, HH:mm', venue), '13 Dic, 2026, 22:05');

    // 4. CRM: jugador activado con 1 juego el 13/12/26 y 4 días sin jugar al 17/12/26
    const crmUser: any = {
      id: 'u_1',
      name: 'Mateo',
      phone: '1144449999',
      complexId: COMPLEX_ID,
      acquisitionDate: '2026-12-10',
    };
    const crmIndex = buildCrmActivityIndex(
      [crmUser],
      [booking],
      COMPLEX_ID,
      evalNow,
      [],
      [],
      venue.schedule
    );
    const crmMetrics = crmIndex.userMetricsMap.get('u_1');
    assert.ok(crmMetrics);
    assert.equal(crmMetrics.juegos, 1);
    assert.equal(crmMetrics.ultimoJuegoFormatted, '13/12/26');
    assert.equal(crmMetrics.sinJugarFormatted, '4d');

    // 5. Demanda semana anterior
    const demand = computeDemandAnalytics({
      bookings: [booking],
      effectiveCourts: [{ id: 'c1', name: 'Cancha Central', sport: 'Fútbol 5' }],
      visibleCourts: [{ id: 'c1', name: 'Cancha Central', sport: 'Fútbol 5' }],
      venue,
      filter: 'prev_week',
      selectedSports: [],
      selectedCourtIds: [],
      courtColorMap: new Map([['c1', '#129D44']]),
      complexName: venue.name,
      now: evalNow,
    });
    assert.equal(demand.kpis.totalReservations, 1);
    assert.equal(demand.kpis.totalRevenue, 30000);

    // 6. Inventario PEPS/FIFO ordena correctamente lotes con ISO, Date y YYYY-MM-DD alrededor de medianoche
    const fifoResult = consumeProductBatchesFifo(
      {
        stock: 6,
        batches: [
          {
            id: 'batch_newer',
            quantity: 3,
            initialQuantity: 3,
            unitCost: 2000,
            purchasePlace: 'Prov B',
            createdAt: '2026-12-14T03:00:00.000Z', // 00:00 AR del 14/12
          },
          {
            id: 'batch_older',
            quantity: 3,
            initialQuantity: 3,
            unitCost: 1000,
            purchasePlace: 'Prov A',
            createdAt: '2026-12-14T01:30:00.000Z', // 22:30 AR del 13/12
          },
        ],
      },
      'prod_1',
      4
    );
    assert.equal(fifoResult.totalCMV, 3 * 1000 + 1 * 2000);

    // 7. Liquidación Semanal calcula comisión 10% sobre el turno jugado el 13/12 (01:00Z del 14/12)
    const complexDoc = {
      id: COMPLEX_ID,
      name: 'Complejo Central',
      timeZone: AR_TZ,
      clientStatus: 'active',
      activatedAt: '2026-12-07T12:00:00-03:00',
      weeklyCommissionPercent: 10,
    };
    const obligations = calculateWeeklyObligations(COMPLEX_ID, complexDoc, [booking], evalNow);
    assert.equal(obligations.length, 1);
    assert.equal(obligations[0].startDateStr, '2026-12-07');
    assert.equal(obligations[0].endDateStr, '2026-12-13');
    assert.equal(obligations[0].gmv, 30000);
    assert.equal(obligations[0].originalAmountDue, 3000);

    const billingState = evaluateBillingNoticeState(
      COMPLEX_ID,
      complexDoc,
      obligations,
      evalNow,
      [],
      'production'
    );
    assert.equal(billingState.totalDebt, 3000);
  });

  await t.test('Escenario 6: Retrocompatibilidad con registros legacy (sin startAtMs, YYYY-MM-DD, naive ISO, {seconds}, {toDate}, /transactions)', () => {
    const venue = buildVenue(AR_TZ);

    const legacyBooking = {
      id: 'bk_legacy_1',
      complexId: COMPLEX_ID,
      courtId: 'c1',
      courtName: 'Cancha 1',
      date: '2026-11-15',
      startTime: '22:30',
      endTime: '23:30',
      price: 15000,
      deposit: 5000,
      status: 'confirmado',
      createdAt: '2026-11-15T22:30:00', // naive ISO -> se interpreta en AR_TZ
    };

    const legacyTx = {
      id: 'tx_legacy_1',
      complexId: COMPLEX_ID,
      type: 'income',
      category: 'Venta Kiosco',
      description: 'Gatorade',
      amount: 4200,
      paymentMethod: 'cash',
      date: { seconds: Math.floor(Date.parse('2026-11-16T02:15:00.000Z') / 1000), nanoseconds: 0 }, // 23:15 AR del 15/11
    };

    const ops = unifyOperations({
      targetId: COMPLEX_ID,
      targetIds: [COMPLEX_ID],
      operations: [],
      bookings: [legacyBooking],
      legacyTransactions: [legacyTx],
      temporalContext: venue,
    });
    const movs = unifyMovements({
      targetId: COMPLEX_ID,
      targetIds: [COMPLEX_ID],
      financialMovements: [],
      operations: [],
      bookings: [legacyBooking],
      legacyTransactions: [legacyTx],
      temporalContext: venue,
    });

    assert.equal(ops.length, 2);
    assert.equal(movs.length, 2);
    assert.ok(ops.every((o) => o.hasValidDate));
    assert.ok(movs.every((m) => m.hasValidDate));

    const legacyBookingOp = ops.find((o) => o.id === 'bk_legacy_1-booking');
    assert.equal(formatTimeInTimeZone(legacyBookingOp?.date, AR_TZ), '22:30');
    const legacyTxMov = movs.find((m) => m.id === 'tx_legacy_1');
    assert.equal(formatTimeInTimeZone(legacyTxMov?.date, AR_TZ), '23:15');

    // { toDate } en CRM y Agenda legacy sin startAtMs
    const firestoreTimestampLike = {
      toDate: () => new Date('2026-11-16T01:30:00.000Z'), // 22:30 AR del 15/11
    };
    assert.deepEqual(parseYMD(firestoreTimestampLike, venue.schedule), {
      year: 2026,
      month: 11,
      day: 15,
    });

    const metrics = calculateUserLifecycleMetrics(
      { id: 'u_leg', acquisitionDate: '2026-11-10', createdAt: '2026-11-10' },
      [legacyBooking],
      new Date('2026-11-17T15:00:00.000Z'),
      undefined,
      venue.schedule
    );
    assert.equal(metrics.juegos, 1);
    assert.equal(metrics.ultimoJuegoFormatted, '15/11/26');
  });

  await t.test('Escenario 7: Multi-complejo simultáneo (America/Argentina/Buenos_Aires vs Europe/Madrid) sobre el mismo instante UTC', () => {
    const arVenue = buildVenue(AR_TZ, 'c_ar');
    const madVenue = buildVenue(MADRID_TZ, 'c_mad');
    assert.equal(resolveTemporalTimeZone(arVenue), AR_TZ);
    assert.equal(resolveTemporalTimeZone(madVenue), MADRID_TZ);
    assert.equal(resolveTemporalTimeZone(null), DEFAULT_COMPLEX_TIMEZONE);

    // 2026-12-12T01:30:00.000Z:
    // - En AR (-03:00): 2026-12-11 22:30
    // - En Madrid (+01:00): 2026-12-12 02:30
    const sharedUtcIso = '2026-12-12T01:30:00.000Z';
    const evalInstant = new Date('2026-12-12T01:45:00.000Z');

    const arParsed = parseTemporalValue(sharedUtcIso, AR_TZ);
    const madParsed = parseTemporalValue(sharedUtcIso, MADRID_TZ);
    assert.equal(arParsed.calendarDate, '2026-12-11');
    assert.equal(arParsed.clockTime, '22:30');
    assert.equal(madParsed.calendarDate, '2026-12-12');
    assert.equal(madParsed.clockTime, '02:30');

    // Rangos "today" evaluados en el mismo instante difieren según la TZ de cada complejo
    const arToday = getPeriodRange('today', evalInstant, arVenue);
    const madToday = getPeriodRange('today', evalInstant, madVenue);

    const arOps = unifyOperations({
      targetId: 'c_ar',
      targetIds: ['c_ar'],
      operations: [
        {
          id: 'op_ar',
          complexId: 'c_ar',
          operationType: 'pos_sale',
          contractualAmount: 1000,
          totalCollected: 1000,
          amountPending: 0,
          paymentStatus: 'paid',
          createdAt: sharedUtcIso,
        },
      ],
      bookings: [],
      temporalContext: arVenue,
    });
    const madOps = unifyOperations({
      targetId: 'c_mad',
      targetIds: ['c_mad'],
      operations: [
        {
          id: 'op_mad',
          complexId: 'c_mad',
          operationType: 'pos_sale',
          contractualAmount: 2000,
          totalCollected: 2000,
          amountPending: 0,
          paymentStatus: 'paid',
          createdAt: sharedUtcIso,
        },
      ],
      bookings: [],
      temporalContext: madVenue,
    });

    const arSnap = buildFinanceViewSnapshot({
      targetIds: ['c_ar'],
      operations: arOps,
      movements: [],
      rawFinancialMovements: [],
      range: arToday,
    });
    const madSnap = buildFinanceViewSnapshot({
      targetIds: ['c_mad'],
      operations: madOps,
      movements: [],
      rawFinancialMovements: [],
      range: madToday,
    });

    assert.equal(arSnap.mostradorCount, 1);
    assert.equal(madSnap.mostradorCount, 1);
    assert.equal(safeFormatDate(sharedUtcIso, 'dd/MM/yyyy', arVenue), '11/12/2026');
    assert.equal(safeFormatDate(sharedUtcIso, 'dd/MM/yyyy', madVenue), '12/12/2026');
    assert.equal(safeFormatDate(sharedUtcIso, 'HH:mm', arVenue), '22:30');
    assert.equal(safeFormatDate(sharedUtcIso, 'HH:mm', madVenue), '02:30');
  });
});
