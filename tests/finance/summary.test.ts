import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  computeCajaPaymentBreakdown,
  computeComplexFinancialSummary
} from '../../src/lib/financialMath';
import { unifyMovements } from '../../src/modules/finance/domain/movements';
import { unifyOperations } from '../../src/modules/finance/domain/operations';
import { parseYmdRangeToPeriod } from '../../src/modules/finance/domain/period';
import {
  buildFinanceViewSnapshot,
  countAgendaBookings,
  countMostradorOperations,
  doesOperationCountInAgenda,
  isBookingOperation,
  isExpenseOperation,
  isMostradorOperation
} from '../../src/modules/finance/domain/summary';
import { resolveCajaNetBreakdown } from '../../src/modules/finance/formatters/financeDisplayFormatters';
import type { RawBookingSource, RawMovementSource, RawOperationSource } from '../../src/modules/finance/types/finance.types';

test('JOGO SAAS — FINANZAS 2D.2a: domain/summary.ts (Snapshot + Agenda B2 + Mostrador)', async (t) => {
  await t.test('Agenda B2 cumple la matriz obligatoria de 7 casos y Mostrador/Egresos no se mezclan', () => {
    const complexId = 'complejo-agenda';
    const range = parseYmdRangeToPeriod('2026-04-13', '2026-04-19', 'weekly');

    const ops: RawOperationSource[] = [
      // 1. Reserva activa sin seña -> Cuenta en Agenda = Sí
      {
        id: 'op-active-unpaid',
        complexId,
        operationType: 'court_booking',
        bookingId: 'b1',
        contractualAmount: 20000,
        totalCollected: 0,
        amountPending: 20000,
        paymentStatus: 'unpaid',
        createdAt: '2026-04-15T18:00:00'
      },
      // 2. Reserva activa con seña/pago -> Cuenta en Agenda = Sí
      {
        id: 'op-active-paid',
        complexId,
        operationType: 'court_booking',
        bookingId: 'b2',
        contractualAmount: 24000,
        totalCollected: 12000,
        amountPending: 12000,
        paymentStatus: 'partial',
        createdAt: '2026-04-15T19:00:00'
      },
      // 3. Reserva cancelada sin cobro -> Cuenta en Agenda = No
      {
        id: 'op-cancelled-unpaid',
        complexId,
        operationType: 'court_booking',
        bookingId: 'b3',
        contractualAmount: 20000,
        totalCollected: 0,
        amountPending: 0,
        paymentStatus: 'cancelled_unpaid',
        status: 'cancelado',
        createdAt: '2026-04-16T10:00:00'
      },
      // 4. Reserva cancelada con seña retenida -> Cuenta en Agenda = Sí
      {
        id: 'op-cancelled-retained',
        complexId,
        operationType: 'court_booking',
        bookingId: 'b4',
        contractualAmount: 22000,
        totalCollected: 8000,
        netCollected: 8000,
        retainedAmount: 8000,
        amountPending: 0,
        paymentStatus: 'cancelled_retained',
        status: 'cancelado',
        createdAt: '2026-04-16T11:00:00'
      },
      // 5a. Reserva cancelada con devolución TOTAL -> NO cuenta por cobro histórico aislado
      {
        id: 'op-cancelled-full-refund',
        complexId,
        operationType: 'court_booking',
        bookingId: 'b5',
        contractualAmount: 20000,
        totalCollected: 10000,
        totalRefunded: 10000,
        netCollected: 0,
        amountPending: 0,
        paymentStatus: 'fully_refunded',
        status: 'cancelado',
        createdAt: '2026-04-16T12:00:00'
      },
      // 5b. Reserva cancelada con devolución PARCIAL -> conserva neto > 0 -> Cuenta = Sí
      {
        id: 'op-cancelled-partial-refund',
        complexId,
        operationType: 'court_booking',
        bookingId: 'b6',
        contractualAmount: 20000,
        totalCollected: 10000,
        totalRefunded: 4000,
        netCollected: 6000,
        retainedAmount: 6000,
        amountPending: 0,
        paymentStatus: 'partial_refunded',
        status: 'cancelado',
        createdAt: '2026-04-16T13:00:00'
      },
      // Venta de mostrador válida -> NO entra en Agenda, SÍ en Mostrador
      {
        id: 'op-pos-1',
        complexId,
        operationType: 'pos_sale',
        contractualAmount: 5500,
        totalCollected: 5500,
        paymentStatus: 'paid',
        createdAt: '2026-04-17T15:00:00'
      },
      // Gasto -> NO entra ni en Agenda ni en Mostrador
      {
        id: 'op-exp-1',
        complexId,
        operationType: 'expense',
        isExpense: true,
        contractualAmount: 4000,
        totalCollected: 4000,
        paymentStatus: 'paid',
        createdAt: '2026-04-17T16:00:00'
      },
      // Operación sin fecha válida -> excluida del período y de Agenda/Mostrador
      {
        id: 'op-booking-invalid-date',
        complexId,
        operationType: 'court_booking',
        bookingId: 'b-no-date',
        contractualAmount: 15000,
        totalCollected: 15000,
        paymentStatus: 'paid'
      }
    ];

    // 6. Reserva virtual heredada válida sin documento en /operations -> Cuenta = Sí
    const bookings: RawBookingSource[] = [
      {
        id: 'legacy-b7',
        complejoId: complexId,
        price: 18000,
        amount_paid: 0,
        status: 'confirmado',
        date: '2026-04-18',
        createdAt: '2026-04-18T09:00:00'
      },
      // 7. Reserva virtual sin fecha válida -> Cuenta = No
      {
        id: 'legacy-b-nodate',
        complejoId: complexId,
        price: 18000,
        amount_paid: 5000,
        status: 'confirmado'
      }
    ];

    const unifiedOps = unifyOperations({
      targetId: complexId,
      targetIds: [complexId],
      operations: ops,
      bookings
    });
    const unifiedMovs = unifyMovements({
      targetId: complexId,
      targetIds: [complexId],
      financialMovements: [],
      operations: ops,
      bookings
    });

    const snapshot = buildFinanceViewSnapshot({
      targetIds: [complexId],
      operations: unifiedOps,
      movements: unifiedMovs,
      range
    });

    const agendaIds = snapshot.currentOperations
      .filter(doesOperationCountInAgenda)
      .map((o) => o.id)
      .sort();

    assert.deepEqual(agendaIds, [
      'legacy-b7-booking',
      'op-active-paid',
      'op-active-unpaid',
      'op-cancelled-partial-refund',
      'op-cancelled-retained'
    ]);
    assert.equal(snapshot.agendaBookingsCount, 5);
    assert.equal(countAgendaBookings(snapshot.currentOperations), 5);
    assert.equal(snapshot.mostradorCount, 1);
    assert.equal(countMostradorOperations(snapshot.currentOperations), 1);

    const posRecord = unifiedOps.find((o) => o.id === 'op-pos-1')!;
    const expRecord = unifiedOps.find((o) => o.id === 'op-exp-1')!;
    const bookRecord = unifiedOps.find((o) => o.id === 'op-active-paid')!;
    assert.equal(isMostradorOperation(posRecord), true);
    assert.equal(isBookingOperation(posRecord), false);
    assert.equal(isExpenseOperation(expRecord), true);
    assert.equal(isMostradorOperation(expRecord), false);
    assert.equal(isBookingOperation(bookRecord), true);
  });

  await t.test('Coincidencia exacta con computeComplexFinancialSummary, computeCajaPaymentBreakdown, tendencias y aislamiento multi-complejo', () => {
    const complexA = 'complejo-A';
    const complexB = 'complejo-B';
    const range = parseYmdRangeToPeriod('2026-04-13', '2026-04-19', 'weekly');

    const rawOps: RawOperationSource[] = [
      // Período actual complejo A: reserva
      {
        id: 'op-cur-b',
        complexId: complexA,
        operationType: 'court_booking',
        bookingId: 'b10',
        contractualAmount: 30000,
        totalCollected: 15000,
        amountPending: 15000,
        paymentStatus: 'partial',
        paymentMethod: 'transfer',
        createdAt: '2026-04-15T14:00:00'
      },
      // Período actual complejo A: venta mostrador
      {
        id: 'op-cur-pos',
        complexId: complexA,
        operationType: 'pos_sale',
        contractualAmount: 10000,
        totalCollected: 10000,
        amountPending: 0,
        paymentStatus: 'paid',
        paymentMethod: 'cash',
        createdAt: '2026-04-16T20:00:00'
      },
      // Período actual complejo A: gasto con saldo pendiente
      {
        id: 'op-cur-exp',
        complexId: complexA,
        operationType: 'expense',
        isExpense: true,
        contractualAmount: 8000,
        totalCollected: 5000,
        amountPending: 3000,
        paymentStatus: 'partial',
        paymentMethod: 'cash',
        createdAt: '2026-04-17T10:00:00'
      },
      // Período anterior complejo A
      {
        id: 'op-prev-b',
        complexId: complexA,
        operationType: 'court_booking',
        bookingId: 'b09',
        contractualAmount: 20000,
        totalCollected: 20000,
        amountPending: 0,
        paymentStatus: 'paid',
        paymentMethod: 'cash',
        createdAt: '2026-04-10T18:00:00'
      },
      // Otro complejo B (debe quedar totalmente aislado)
      {
        id: 'op-other-complex',
        complexId: complexB,
        operationType: 'pos_sale',
        contractualAmount: 99999,
        totalCollected: 99999,
        paymentStatus: 'paid',
        createdAt: '2026-04-15T15:00:00'
      },
      // Fuera de ambos períodos (ni actual ni previo)
      {
        id: 'op-out-of-range',
        complexId: complexA,
        operationType: 'pos_sale',
        contractualAmount: 50000,
        totalCollected: 50000,
        paymentStatus: 'paid',
        createdAt: '2026-03-20T12:00:00'
      }
    ];

    const rawMovs: RawMovementSource[] = [
      {
        id: 'mov-cur-1',
        complexId: complexA,
        operationId: 'op-cur-b',
        flow: 'income',
        category: 'Seña Reserva',
        amount: 15000,
        paymentMethod: 'transfer',
        paidAt: '2026-04-15T14:00:00'
      },
      {
        id: 'mov-cur-2',
        complexId: complexA,
        operationId: 'op-cur-pos',
        flow: 'income',
        category: 'Venta Mostrador',
        amount: 10000,
        paymentMethod: 'cash',
        paidAt: '2026-04-16T20:00:00'
      },
      {
        id: 'mov-cur-3',
        complexId: complexA,
        operationId: 'op-cur-exp',
        flow: 'expense',
        category: 'Gasto Operativo',
        amount: 5000,
        paymentMethod: 'cash',
        paidAt: '2026-04-17T10:00:00'
      },
      {
        id: 'mov-prev-1',
        complexId: complexA,
        operationId: 'op-prev-b',
        flow: 'income',
        category: 'Cobro Reserva',
        amount: 20000,
        paymentMethod: 'cash',
        paidAt: '2026-04-10T18:00:00'
      },
      {
        id: 'mov-other-complex',
        complexId: complexB,
        operationId: 'op-other-complex',
        flow: 'income',
        category: 'Venta Mostrador',
        amount: 99999,
        paymentMethod: 'cash',
        paidAt: '2026-04-15T15:00:00'
      }
    ];

    const unifiedOpsA = unifyOperations({
      targetId: complexA,
      targetIds: [complexA],
      operations: rawOps,
      bookings: []
    });
    const unifiedMovsA = unifyMovements({
      targetId: complexA,
      targetIds: [complexA],
      financialMovements: rawMovs,
      operations: rawOps,
      bookings: []
    });

    // También inyectamos una operación foránea directamente para probar el aislamiento interno del snapshot
    const foreignOp = unifyOperations({
      targetId: complexB,
      targetIds: [complexB],
      operations: rawOps,
      bookings: []
    });

    const snapshot = buildFinanceViewSnapshot({
      targetIds: [complexA],
      operations: [...unifiedOpsA, ...foreignOp],
      movements: unifiedMovsA,
      rawFinancialMovements: rawMovs,
      range
    });

    const directCurrentMath = computeComplexFinancialSummary({
      targetComplexIds: [complexA],
      operations: snapshot.currentOperations,
      movements: snapshot.currentMovements.map((m) => ({
        ...m,
        category: m.category
      }))
    });
    const directCaja = computeCajaPaymentBreakdown({
      targetComplexIds: [complexA],
      periodMovements: snapshot.currentMovements,
      rawFinancialMovements: rawMovs.map((m) => ({
        id: m.id,
        complexId: m.complexId,
        complejoId: m.complejoId,
        flow: m.flow === 'expense' ? 'expense' : 'income',
        amount: Number(m.amount) || 0,
        paymentMethod: m.paymentMethod,
        idempotencyKey: m.idempotencyKey
      }))
    });

    assert.deepEqual(snapshot.currentSummary, directCurrentMath);
    assert.deepEqual(snapshot.cajaBreakdown, directCaja);

    assert.equal(snapshot.currentSummary.economicIncome, 40000);
    assert.equal(snapshot.currentSummary.reservasIncome, 30000);
    assert.equal(snapshot.currentSummary.mostradorIncome, 10000);
    assert.equal(snapshot.currentSummary.economicExpense, 8000);
    assert.equal(snapshot.currentSummary.netResult, 32000);
    assert.equal(snapshot.currentSummary.cashAvailable, 20000);
    assert.equal(snapshot.currentSummary.pendingToCollect, 15000);
    assert.equal(snapshot.currentSummary.pendingToPay, 3000);

    // Coherencia período anterior y tendencias
    assert.equal(snapshot.previousSummary.economicIncome, 20000);
    assert.equal(snapshot.previousSummary.cashAvailable, 20000);
    assert.deepEqual(snapshot.incomeTrend, { pct: '+100%', isUp: true, rawPct: 100 });
    assert.deepEqual(snapshot.cashTrend, { pct: '+0%', isUp: true, rawPct: 0 });
    assert.equal(snapshot.porCobrarPct, 38); // Math.round(15000 / 40000 * 100)
    assert.equal(snapshot.porPagarPct, 38);  // Math.round(3000 / 8000 * 100)
    assert.equal(snapshot.agendaBookingsCount, 1);
    assert.equal(snapshot.mostradorCount, 1);
  });

  await t.test('Reintegro total refleja netResult = 0 en financialMath y excluye la reserva de Agenda B2', () => {
    const complexId = 'c-refund';
    const range = parseYmdRangeToPeriod('2026-04-13', '2026-04-19', 'weekly');

    const ops: RawOperationSource[] = [
      {
        id: 'op-refund-full',
        complexId,
        operationType: 'court_booking',
        bookingId: 'b-ref',
        contractualAmount: 20000,
        totalCollected: 5000,
        totalRefunded: 5000,
        netCollected: 0,
        amountPending: 0,
        paymentStatus: 'fully_refunded',
        status: 'cancelado',
        createdAt: '2026-04-15T12:00:00'
      }
    ];
    const movs: RawMovementSource[] = [
      {
        id: 'm-in',
        complexId,
        operationId: 'op-refund-full',
        flow: 'income',
        category: 'Seña Reserva',
        amount: 5000,
        paymentMethod: 'cash',
        paidAt: '2026-04-15T12:00:00'
      },
      {
        id: 'm-out',
        complexId,
        operationId: 'op-refund-full',
        flow: 'expense',
        category: 'Devolución de Seña',
        amount: 5000,
        paymentMethod: 'cash',
        paidAt: '2026-04-15T15:00:00'
      }
    ];

    const unifiedOps = unifyOperations({
      targetId: complexId,
      targetIds: [complexId],
      operations: ops,
      bookings: []
    });
    const unifiedMovs = unifyMovements({
      targetId: complexId,
      targetIds: [complexId],
      financialMovements: movs,
      operations: ops,
      bookings: []
    });

    const snapshot = buildFinanceViewSnapshot({
      targetIds: [complexId],
      operations: unifiedOps,
      movements: unifiedMovs,
      rawFinancialMovements: movs,
      range
    });

    assert.equal(snapshot.currentSummary.netResult, 0);
    assert.equal(snapshot.currentSummary.cashAvailable, 0);
    assert.equal(snapshot.agendaBookingsCount, 0);
  });

  await t.test('Aislamiento estricto H-01: trim, case-insensitive, exclusión de huérfanos con targetIds no vacío y modo global con targetIds vacío', () => {
    const range = parseYmdRangeToPeriod('2026-04-13', '2026-04-19', 'weekly');
    const mixedOps: RawOperationSource[] = [
      {
        id: 'op-a-mixed',
        complexId: 'Complejo-A',
        operationType: 'court_booking',
        bookingId: 'b-a1',
        contractualAmount: 10000,
        totalCollected: 10000,
        paymentStatus: 'paid',
        createdAt: '2026-04-15T12:00:00'
      },
      {
        id: 'op-a-legacy-field',
        complejoId: ' complejo-a ',
        operationType: 'pos_sale',
        contractualAmount: 3000,
        totalCollected: 3000,
        paymentStatus: 'paid',
        createdAt: '2026-04-15T13:00:00'
      },
      {
        id: 'op-foreign',
        complexId: 'complejo-b',
        operationType: 'court_booking',
        bookingId: 'b-b1',
        contractualAmount: 25000,
        totalCollected: 25000,
        paymentStatus: 'paid',
        createdAt: '2026-04-15T14:00:00'
      },
      {
        id: 'op-orphan',
        operationType: 'pos_sale',
        contractualAmount: 7000,
        totalCollected: 7000,
        paymentStatus: 'paid',
        createdAt: '2026-04-15T15:00:00'
      }
    ];

    const mixedMovs: RawMovementSource[] = [
      {
        id: 'mov-a-mixed',
        complexId: 'Complejo-A',
        operationId: 'op-a-mixed',
        flow: 'income',
        category: 'Cobro Reserva',
        amount: 10000,
        paymentMethod: 'cash',
        paidAt: '2026-04-15T12:00:00'
      },
      {
        id: 'mov-a-legacy',
        complejoId: ' complejo-a ',
        operationId: 'op-a-legacy-field',
        flow: 'income',
        category: 'Venta Mostrador',
        amount: 3000,
        paymentMethod: 'cash',
        paidAt: '2026-04-15T13:00:00'
      },
      {
        id: 'mov-foreign',
        complexId: 'complejo-b',
        operationId: 'op-foreign',
        flow: 'income',
        category: 'Cobro Reserva',
        amount: 25000,
        paymentMethod: 'cash',
        paidAt: '2026-04-15T14:00:00'
      },
      {
        id: 'mov-orphan',
        operationId: 'op-orphan',
        flow: 'income',
        category: 'Venta Mostrador',
        amount: 7000,
        paymentMethod: 'cash',
        paidAt: '2026-04-15T15:00:00'
      }
    ];

    const allUnifiedOps = mixedOps.flatMap((raw) =>
      unifyOperations({
        targetId: '',
        targetIds: [],
        operations: [raw],
        bookings: []
      }).map((u) => ({
        ...u,
        complexId: raw.complexId,
        complejoId: raw.complejoId
      }))
    );
    const allUnifiedMovs = mixedMovs.flatMap((raw) =>
      unifyMovements({
        targetId: '',
        targetIds: [],
        financialMovements: [raw],
        operations: [],
        bookings: []
      }).map((u) => ({
        ...u,
        complexId: raw.complexId,
        complejoId: raw.complejoId
      }))
    );

    const scopedSnapshot = buildFinanceViewSnapshot({
      targetIds: [' COMPLEJO-A '],
      operations: allUnifiedOps,
      movements: allUnifiedMovs,
      range
    });
    assert.deepEqual(
      scopedSnapshot.currentOperations.map((o) => o.id).sort(),
      ['op-a-legacy-field', 'op-a-mixed']
    );
    assert.equal(scopedSnapshot.currentSummary.economicIncome, 13000);
    assert.equal(scopedSnapshot.currentSummary.cashAvailable, 13000);
    assert.equal(scopedSnapshot.agendaBookingsCount, 1);
    assert.equal(scopedSnapshot.mostradorCount, 1);

    const globalSnapshot = buildFinanceViewSnapshot({
      targetIds: [],
      operations: allUnifiedOps,
      movements: allUnifiedMovs,
      range
    });
    assert.equal(globalSnapshot.currentOperations.length, 4);
    assert.equal(globalSnapshot.currentSummary.economicIncome, 45000);
    assert.equal(globalSnapshot.agendaBookingsCount, 2);
    assert.equal(globalSnapshot.mostradorCount, 2);
  });

  await t.test('Regresión HALLAZGO-01: scopes vacíos/espacios equivalen a global, scopes mixtos/multi-complejo aíslan y reconstruyen split idempotencyKey', () => {
    const range = parseYmdRangeToPeriod('2026-04-13', '2026-04-19', 'weekly');

    const rawOps: RawOperationSource[] = [
      // c1 período actual: reserva con seña partida en 2 métodos (efectivo + transferencia)
      {
        id: 'h01-c1-book',
        complexId: 'c1',
        operationType: 'court_booking',
        bookingId: 'b-h01-c1',
        contractualAmount: 20000,
        totalCollected: 12000,
        amountPending: 8000,
        paymentStatus: 'partial',
        paymentMethod: 'mixed',
        createdAt: '2026-04-15T18:00:00'
      },
      // c1 período actual: mostrador en efectivo
      {
        id: 'h01-c1-pos',
        complexId: 'c1',
        operationType: 'pos_sale',
        contractualAmount: 4000,
        totalCollected: 4000,
        amountPending: 0,
        paymentStatus: 'paid',
        paymentMethod: 'cash',
        createdAt: '2026-04-16T19:00:00'
      },
      // c1 período anterior: reserva pagada
      {
        id: 'h01-c1-prev',
        complexId: 'c1',
        operationType: 'court_booking',
        bookingId: 'b-h01-c1-prev',
        contractualAmount: 10000,
        totalCollected: 10000,
        amountPending: 0,
        paymentStatus: 'paid',
        paymentMethod: 'transfer',
        createdAt: '2026-04-08T18:00:00'
      },
      // c2 período actual: reserva en Mercado Pago
      {
        id: 'h01-c2-book',
        complejoId: 'C2',
        operationType: 'court_booking',
        bookingId: 'b-h01-c2',
        contractualAmount: 15000,
        totalCollected: 15000,
        amountPending: 0,
        paymentStatus: 'paid',
        paymentMethod: 'mercado_pago',
        createdAt: '2026-04-17T20:00:00'
      },
      // c2 período anterior: mostrador
      {
        id: 'h01-c2-prev',
        complejoId: 'c2',
        operationType: 'pos_sale',
        contractualAmount: 6000,
        totalCollected: 6000,
        amountPending: 0,
        paymentStatus: 'paid',
        paymentMethod: 'cash',
        createdAt: '2026-04-09T15:00:00'
      },
      // c3 foráneo (debe quedar excluido en scopes específicos)
      {
        id: 'h01-c3-foreign',
        complexId: 'c3',
        operationType: 'court_booking',
        bookingId: 'b-h01-c3',
        contractualAmount: 30000,
        totalCollected: 30000,
        amountPending: 0,
        paymentStatus: 'paid',
        paymentMethod: 'card',
        createdAt: '2026-04-15T21:00:00'
      },
      // Huérfano sin complexId ni complejoId (excluido en scopes específicos, incluido en global)
      {
        id: 'h01-orphan-pos',
        operationType: 'pos_sale',
        contractualAmount: 2500,
        totalCollected: 2500,
        amountPending: 0,
        paymentStatus: 'paid',
        paymentMethod: 'cash',
        createdAt: '2026-04-18T11:00:00'
      }
    ];

    const rawMovs: RawMovementSource[] = [
      // Split idempotencyKey en c1: 7000 efectivo + 5000 transferencia
      {
        id: 'h01-mov-c1-split-1',
        complexId: 'c1',
        operationId: 'h01-c1-book',
        flow: 'income',
        category: 'Seña Reserva',
        amount: 7000,
        paymentMethod: 'cash',
        idempotencyKey: 'h01_split_pay_0',
        paidAt: '2026-04-15T18:00:00'
      },
      {
        id: 'h01-mov-c1-split-2',
        complexId: 'c1',
        operationId: 'h01-c1-book',
        flow: 'income',
        category: 'Seña Reserva',
        amount: 5000,
        paymentMethod: 'transfer',
        idempotencyKey: 'h01_split_pay_1',
        paidAt: '2026-04-15T18:00:00'
      },
      {
        id: 'h01-mov-c1-pos',
        complexId: 'c1',
        operationId: 'h01-c1-pos',
        flow: 'income',
        category: 'Venta Mostrador',
        amount: 4000,
        paymentMethod: 'cash',
        paidAt: '2026-04-16T19:00:00'
      },
      {
        id: 'h01-mov-c1-prev',
        complexId: 'c1',
        operationId: 'h01-c1-prev',
        flow: 'income',
        category: 'Cobro Reserva',
        amount: 10000,
        paymentMethod: 'transfer',
        paidAt: '2026-04-08T18:00:00'
      },
      {
        id: 'h01-mov-c2-book',
        complejoId: 'C2',
        operationId: 'h01-c2-book',
        flow: 'income',
        category: 'Cobro Reserva',
        amount: 15000,
        paymentMethod: 'mercado_pago',
        paidAt: '2026-04-17T20:00:00'
      },
      {
        id: 'h01-mov-c2-prev',
        complejoId: 'c2',
        operationId: 'h01-c2-prev',
        flow: 'income',
        category: 'Venta Mostrador',
        amount: 6000,
        paymentMethod: 'cash',
        paidAt: '2026-04-09T15:00:00'
      },
      {
        id: 'h01-mov-c3-foreign',
        complexId: 'c3',
        operationId: 'h01-c3-foreign',
        flow: 'income',
        category: 'Cobro Reserva',
        amount: 30000,
        paymentMethod: 'card',
        paidAt: '2026-04-15T21:00:00'
      },
      {
        id: 'h01-mov-orphan',
        operationId: 'h01-orphan-pos',
        flow: 'income',
        category: 'Venta Mostrador',
        amount: 2500,
        paymentMethod: 'cash',
        paidAt: '2026-04-18T11:00:00'
      }
    ];

    const unifiedOps = rawOps.flatMap((raw) =>
      unifyOperations({
        targetId: '',
        targetIds: [],
        operations: [raw],
        bookings: []
      }).map((u) => ({
        ...u,
        complexId: raw.complexId,
        complejoId: raw.complejoId
      }))
    );

    const unifiedMovs: ReturnType<typeof unifyMovements> = [
      ...unifyMovements({
        targetId: '',
        targetIds: [],
        financialMovements: [rawMovs[0], rawMovs[1]],
        operations: [rawOps[0]],
        bookings: []
      }).map((u) => ({ ...u, complexId: 'c1', complejoId: undefined })),
      ...rawMovs.slice(2).flatMap((raw) =>
        unifyMovements({
          targetId: '',
          targetIds: [],
          financialMovements: [raw],
          operations: [],
          bookings: []
        }).map((u) => ({
          ...u,
          complexId: raw.complexId,
          complejoId: raw.complejoId
        }))
      )
    ];

    // 1. Modo global referencia: targetIds: []
    const snapEmpty = buildFinanceViewSnapshot({
      targetIds: [],
      operations: unifiedOps,
      movements: unifiedMovs,
      rawFinancialMovements: rawMovs,
      range
    });
    assert.deepEqual(snapEmpty.targetIds, []);
    assert.deepEqual(
      snapEmpty.currentOperations.map((o) => o.id).sort(),
      ['h01-c1-book', 'h01-c1-pos', 'h01-c2-book', 'h01-c3-foreign', 'h01-orphan-pos']
    );
    assert.deepEqual(
      snapEmpty.previousOperations.map((o) => o.id).sort(),
      ['h01-c1-prev', 'h01-c2-prev']
    );
    assert.equal(snapEmpty.currentSummary.economicIncome, 71500);
    assert.equal(snapEmpty.currentSummary.cashAvailable, 63500);
    assert.equal(snapEmpty.previousSummary.economicIncome, 16000);
    assert.equal(snapEmpty.agendaBookingsCount, 3);
    assert.equal(snapEmpty.mostradorCount, 2);
    assert.deepEqual(snapEmpty.cajaBreakdown.incomes, [
      { key: 'cash', label: 'Efectivo', amount: 13500 },
      { key: 'transfer', label: 'Transferencia', amount: 5000 },
      { key: 'card', label: 'Tarjeta', amount: 30000 },
      { key: 'mercado_pago', label: 'Mercado Pago', amount: 15000 }
    ]);

    // 2. Scopes exclusivamente vacíos o con espacios: [' ', ''] y [''] -> paridad exacta con []
    for (const blankTargetIds of [[' ', ''], ['']]) {
      const snapBlank = buildFinanceViewSnapshot({
        targetIds: blankTargetIds,
        operations: unifiedOps,
        movements: unifiedMovs,
        rawFinancialMovements: rawMovs,
        range
      });
      assert.deepEqual(snapBlank, snapEmpty);
    }

    // 3. Scope mixto ['c1', ' ', ''] -> solo c1, excluye c2/c3/huérfano y reconstruye split hermano
    const snapC1Mixed = buildFinanceViewSnapshot({
      targetIds: ['c1', ' ', ''],
      operations: unifiedOps,
      movements: unifiedMovs,
      rawFinancialMovements: rawMovs,
      range
    });
    assert.deepEqual(snapC1Mixed.targetIds, ['c1']);
    assert.deepEqual(
      snapC1Mixed.currentOperations.map((o) => o.id).sort(),
      ['h01-c1-book', 'h01-c1-pos']
    );
    assert.deepEqual(
      snapC1Mixed.previousOperations.map((o) => o.id),
      ['h01-c1-prev']
    );
    assert.equal(snapC1Mixed.currentSummary.economicIncome, 24000);
    assert.equal(snapC1Mixed.currentSummary.cashAvailable, 16000);
    assert.equal(snapC1Mixed.previousSummary.economicIncome, 10000);
    assert.equal(snapC1Mixed.previousSummary.cashAvailable, 10000);
    assert.equal(snapC1Mixed.agendaBookingsCount, 1);
    assert.equal(snapC1Mixed.mostradorCount, 1);
    assert.deepEqual(snapC1Mixed.cajaBreakdown.incomes, [
      { key: 'cash', label: 'Efectivo', amount: 11000 },
      { key: 'transfer', label: 'Transferencia', amount: 5000 }
    ]);

    // 4. Scope multi-complejo [' c1 ', 'C2'] -> incluye c1 y c2, excluye c3 y huérfano
    const snapMulti = buildFinanceViewSnapshot({
      targetIds: [' c1 ', 'C2'],
      operations: unifiedOps,
      movements: unifiedMovs,
      rawFinancialMovements: rawMovs,
      range
    });
    assert.deepEqual(snapMulti.targetIds, ['c1', 'c2']);
    assert.deepEqual(
      snapMulti.currentOperations.map((o) => o.id).sort(),
      ['h01-c1-book', 'h01-c1-pos', 'h01-c2-book']
    );
    assert.deepEqual(
      snapMulti.previousOperations.map((o) => o.id).sort(),
      ['h01-c1-prev', 'h01-c2-prev']
    );
    assert.equal(snapMulti.currentSummary.economicIncome, 39000);
    assert.equal(snapMulti.currentSummary.cashAvailable, 31000);
    assert.equal(snapMulti.previousSummary.economicIncome, 16000);
    assert.equal(snapMulti.previousSummary.cashAvailable, 16000);
    assert.equal(snapMulti.agendaBookingsCount, 2);
    assert.equal(snapMulti.mostradorCount, 1);
    assert.deepEqual(snapMulti.cajaBreakdown.incomes, [
      { key: 'cash', label: 'Efectivo', amount: 11000 },
      { key: 'transfer', label: 'Transferencia', amount: 5000 },
      { key: 'mercado_pago', label: 'Mercado Pago', amount: 15000 }
    ]);
  });

  await t.test('Etapa 4.1: Saldo neto por medio de pago en Caja (Casos A-F: entradas/salidas, parciales, deuda pendiente, pago posterior e integridad)', () => {
    const complexId = 'complejo-caja-41';
    const week1 = parseYmdRangeToPeriod('2026-05-04', '2026-05-10', 'weekly');
    const week2 = parseYmdRangeToPeriod('2026-05-11', '2026-05-17', 'weekly');

    const rawOps: RawOperationSource[] = [
      // Caso C: Operación $100.000 con pago parcial de $40.000 efectivo
      {
        id: 'op-c-partial',
        complexId,
        operationType: 'court_booking',
        bookingId: 'bk-c',
        contractualAmount: 100000,
        totalCollected: 40000,
        amountPending: 60000,
        paymentStatus: 'partial',
        paymentMethod: 'cash',
        createdAt: '2026-05-05T18:00:00'
      },
      // Caso D + E: Compra $100.000 inicialmente impaga en semana 1, con pago posterior de $60.000 en semana 2 vía transferencia
      {
        id: 'op-d-purchase',
        complexId,
        operationType: 'purchase',
        isExpense: true,
        contractualAmount: 100000,
        totalCollected: 60000,
        amountPending: 40000,
        paymentStatus: 'partial',
        paymentMethod: 'transfer',
        createdAt: '2026-05-06T12:00:00'
      },
      // Caso B componentes en semana 1: entradas adicionales y salidas reales
      {
        id: 'op-b-in-split',
        complexId,
        operationType: 'pos_sale',
        contractualAmount: 140000,
        totalCollected: 140000,
        amountPending: 0,
        paymentStatus: 'paid',
        paymentMethod: 'mixed',
        createdAt: '2026-05-07T15:00:00'
      },
      {
        id: 'op-b-out',
        complexId,
        operationType: 'expense',
        isExpense: true,
        contractualAmount: 100000,
        totalCollected: 100000,
        amountPending: 0,
        paymentStatus: 'paid',
        paymentMethod: 'mixed',
        createdAt: '2026-05-08T10:00:00'
      },
      // Caso F: Reserva cancelada con reintegro total en semana 1
      {
        id: 'op-f-refund',
        complexId,
        operationType: 'court_booking',
        bookingId: 'bk-f',
        contractualAmount: 20000,
        totalCollected: 5000,
        totalRefunded: 5000,
        netCollected: 0,
        amountPending: 0,
        paymentStatus: 'fully_refunded',
        status: 'cancelado',
        createdAt: '2026-05-09T11:00:00'
      }
    ];

    const rawMovs: RawMovementSource[] = [
      // Caso C: movimiento real de $40.000 efectivo (no $100.000)
      {
        id: 'mov-c-1',
        complexId,
        operationId: 'op-c-partial',
        flow: 'income',
        category: 'Seña Reserva',
        amount: 40000,
        paymentMethod: 'cash',
        idempotencyKey: 'idem_c1',
        paidAt: '2026-05-05T18:00:00'
      },
      // Caso B ingresos semana 1 (split sin duplicación): +$60.000 efectivo + $50.000 transferencia + $30.000 tarjeta
      {
        id: 'mov-b-in-0',
        complexId,
        operationId: 'op-b-in-split',
        flow: 'income',
        category: 'Venta Mostrador',
        amount: 60000,
        paymentMethod: 'cash',
        idempotencyKey: 'idem_bin_pay_0',
        paidAt: '2026-05-07T15:00:00'
      },
      {
        id: 'mov-b-in-1',
        complexId,
        operationId: 'op-b-in-split',
        flow: 'income',
        category: 'Venta Mostrador',
        amount: 50000,
        paymentMethod: 'transfer',
        idempotencyKey: 'idem_bin_pay_1',
        paidAt: '2026-05-07T15:00:00'
      },
      {
        id: 'mov-b-in-2',
        complexId,
        operationId: 'op-b-in-split',
        flow: 'income',
        category: 'Venta Mostrador',
        amount: 30000,
        paymentMethod: 'card',
        idempotencyKey: 'idem_bin_pay_2',
        paidAt: '2026-05-07T15:00:00'
      },
      // Caso B salidas semana 1 (split sin duplicación): -$70.000 efectivo -$30.000 tarjeta
      {
        id: 'mov-b-out-0',
        complexId,
        operationId: 'op-b-out',
        flow: 'expense',
        category: 'Gasto Operativo',
        amount: 70000,
        paymentMethod: 'cash',
        idempotencyKey: 'idem_bout_pay_0',
        paidAt: '2026-05-08T10:00:00'
      },
      {
        id: 'mov-b-out-1',
        complexId,
        operationId: 'op-b-out',
        flow: 'expense',
        category: 'Gasto Operativo',
        amount: 30000,
        paymentMethod: 'card',
        idempotencyKey: 'idem_bout_pay_1',
        paidAt: '2026-05-08T10:00:00'
      },
      // Caso F: cobro y reintegro de $5.000 Mercado Pago en semana 1 -> neto $0
      {
        id: 'mov-f-in',
        complexId,
        operationId: 'op-f-refund',
        flow: 'income',
        category: 'Seña Reserva',
        amount: 5000,
        paymentMethod: 'mercado_pago',
        idempotencyKey: 'idem_f_in',
        paidAt: '2026-05-09T11:00:00'
      },
      {
        id: 'mov-f-out',
        complexId,
        operationId: 'op-f-refund',
        flow: 'expense',
        category: 'Devolución de Seña',
        amount: 5000,
        paymentMethod: 'mercado_pago',
        idempotencyKey: 'idem_f_out',
        paidAt: '2026-05-09T14:00:00'
      },
      // Caso E: pago posterior de $60.000 de la deuda de op-d-purchase en semana 2 vía transferencia
      {
        id: 'mov-e-week2',
        complexId,
        operationId: 'op-d-purchase',
        flow: 'expense',
        category: 'Pago Compra',
        amount: 60000,
        paymentMethod: 'transfer',
        idempotencyKey: 'idem_e_w2',
        paidAt: '2026-05-12T16:00:00'
      }
    ];

    const unifiedOps = unifyOperations({
      targetId: complexId,
      targetIds: [complexId],
      operations: rawOps,
      bookings: []
    });
    const unifiedMovs = unifyMovements({
      targetId: complexId,
      targetIds: [complexId],
      financialMovements: rawMovs,
      operations: rawOps,
      bookings: []
    });

    // Semana 1: Efectivo +40k +60k -70k = 30k; Transferencia +50k; Tarjeta +30k -30k = 0; MP +5k -5k = 0. Compra impaga no resta.
    const snapWeek1 = buildFinanceViewSnapshot({
      targetIds: [complexId],
      operations: unifiedOps,
      movements: unifiedMovs,
      rawFinancialMovements: rawMovs,
      range: week1
    });
    const netWeek1 = resolveCajaNetBreakdown(snapWeek1.cajaBreakdown);
    assert.equal(netWeek1.hasMovements, true);
    assert.equal(netWeek1.netTotal, snapWeek1.currentSummary.cashAvailable);
    assert.equal(netWeek1.netTotal, 80000);
    assert.deepEqual(
      netWeek1.rows.map((r) => ({ key: r.key, label: r.label, amount: r.amount })),
      [
        { key: 'cash', label: 'Efectivo', amount: 30000 },
        { key: 'transfer', label: 'Transferencia', amount: 50000 },
        { key: 'card', label: 'Tarjeta', amount: 0 },
        { key: 'mercado_pago', label: 'Mercado Pago', amount: 0 }
      ]
    );

    // Semana 2: Pago posterior de deuda -$60.000 por Transferencia impacta en semana 2
    const snapWeek2 = buildFinanceViewSnapshot({
      targetIds: [complexId],
      operations: unifiedOps,
      movements: unifiedMovs,
      rawFinancialMovements: rawMovs,
      range: week2
    });
    const netWeek2 = resolveCajaNetBreakdown(snapWeek2.cajaBreakdown);
    assert.equal(netWeek2.hasMovements, true);
    assert.equal(netWeek2.netTotal, snapWeek2.currentSummary.cashAvailable);
    assert.equal(netWeek2.netTotal, -60000);
    assert.deepEqual(
      netWeek2.rows.map((r) => ({ key: r.key, label: r.label, amount: r.amount })),
      [{ key: 'transfer', label: 'Transferencia', amount: -60000 }]
    );
  });
});
