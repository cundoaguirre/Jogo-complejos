import { test } from 'node:test';
import assert from 'node:assert/strict';
import { unifyOperations } from '../../src/modules/finance/domain/operations';
import { unifyMovements } from '../../src/modules/finance/domain/movements';
import { getPeriodRange, parseYmdRangeToPeriod } from '../../src/modules/finance/domain/period';
import { buildFinanceViewSnapshot } from '../../src/modules/finance/domain/summary';
import { buildPlayerCommercialOperations } from '../../src/modules/finance/domain/playerOperations';
import { buildUnifiedReportSnapshotData, formatARS } from '../../src/lib/weeklyReportPdfGenerator';
import {
  computeCajaPaymentBreakdown,
  computeComplexFinancialSummary
} from '../../src/lib/financialMath';
import { resolveCajaNetBreakdown } from '../../src/modules/finance/formatters/financeDisplayFormatters';
import {
  matchesFinanceMovementFilter,
  matchesFinanceOperationFilter
} from '../../src/modules/finance/hooks/useFinanceData';
import type {
  RawBookingSource,
  RawLegacyTransactionSource,
  RawOperationSource,
  UnifiedOperationRecord
} from '../../src/modules/finance/types/finance.types';

const COMPLEX_A = 'complejo_a';
const COMPLEX_B = 'complejo_b';

test('JOGO SAAS — FINANZAS: INTEGRACIÓN COMPLETA UI vs PDF Y CONSUMIDORES DE DOMINIO', async (t) => {
  await t.test('Paridad exacta FinanceView vs PDF con computeComplexFinancialSummary y computeCajaPaymentBreakdown', () => {
    const operations: RawOperationSource[] = [
      {
        id: 'op_1',
        complexId: COMPLEX_A,
        ticketCode: 'T-100',
        operationType: 'pos_sale',
        contractualAmount: 10000,
        totalCollected: 10000,
        amountPending: 0,
        paymentStatus: 'paid',
        createdAt: '2026-04-15T10:00:00'
      },
      {
        id: 'op_auto',
        complexId: COMPLEX_A,
        ticketCode: 'T-101',
        operationType: 'pos_sale',
        contractualAmount: 4000,
        totalCollected: 4000,
        amountPending: 0,
        paymentStatus: 'paid',
        paymentMethod: 'mercado_pago',
        createdAt: '2026-04-15T12:00:00'
      },
      {
        id: 'op_gasto',
        complexId: COMPLEX_A,
        ticketCode: 'G-1',
        operationType: 'expense',
        isExpense: true,
        contractualAmount: 3500,
        totalCollected: 3500,
        amountPending: 0,
        paymentStatus: 'paid',
        createdAt: '2026-04-15T13:00:00'
      }
    ];
    const financialMovements: Array<{
      id: string;
      complexId: string;
      operationId: string;
      ticketCode: string;
      idempotencyKey: string;
      flow: 'income' | 'expense';
      category: string;
      amount: number;
      paymentMethod: string;
      paidAt: string;
    }> = [
      {
        id: 'm_1a',
        complexId: COMPLEX_A,
        operationId: 'op_1',
        ticketCode: 'T-100',
        idempotencyKey: 'idem_100_pay_0',
        flow: 'income',
        category: 'sale_collection',
        amount: 6000,
        paymentMethod: 'cash',
        paidAt: '2026-04-15T10:00:00'
      },
      {
        id: 'm_1b',
        complexId: COMPLEX_A,
        operationId: 'op_1',
        ticketCode: 'T-100',
        idempotencyKey: 'idem_100_pay_1',
        flow: 'income',
        category: 'sale_collection',
        amount: 4000,
        paymentMethod: 'transfer',
        paidAt: '2026-04-15T10:00:01'
      },
      {
        id: 'm_g1',
        complexId: COMPLEX_A,
        operationId: 'op_gasto',
        ticketCode: 'G-1',
        idempotencyKey: 'idem_g1',
        flow: 'expense',
        category: 'expense_payment',
        amount: 3500,
        paymentMethod: 'cash',
        paidAt: '2026-04-15T13:00:00'
      }
    ];
    const legacyTransactions: RawLegacyTransactionSource[] = [
      {
        id: 'tx_hist_1',
        complexId: COMPLEX_A,
        type: 'venta',
        total: 5000,
        paymentStatus: 'partial',
        pendingAmount: 2000,
        paymentMethod: 'debit',
        createdAt: '2026-04-15T14:00:00'
      }
    ];
    const bookings: RawBookingSource[] = [
      {
        id: 'bk_hist_1',
        complexId: COMPLEX_A,
        status: 'confirmado',
        price: 20000,
        deposit: 5000,
        createdAt: '2026-04-15T15:00:00'
      }
    ];

    const uiOps = unifyOperations({
      targetId: COMPLEX_A,
      targetIds: [COMPLEX_A],
      operations,
      bookings,
      legacyTransactions,
      clientResolver: { resolveName: () => 'Cliente UI' }
    });
    const uiMovs = unifyMovements({
      targetId: COMPLEX_A,
      targetIds: [COMPLEX_A],
      financialMovements,
      operations,
      legacyTransactions,
      bookings,
      clientResolver: { resolveName: () => 'Cliente UI' }
    });

    const pdfOps = unifyOperations({
      targetId: COMPLEX_A,
      targetIds: [COMPLEX_A],
      operations,
      bookings,
      legacyTransactions
    });
    const pdfMovs = unifyMovements({
      targetId: COMPLEX_A,
      targetIds: [COMPLEX_A],
      financialMovements,
      operations,
      legacyTransactions,
      bookings
    });

    const summaryUi = computeComplexFinancialSummary({
      targetComplexIds: [COMPLEX_A],
      operations: uiOps,
      movements: uiMovs
    });
    const summaryPdf = computeComplexFinancialSummary({
      targetComplexIds: [COMPLEX_A],
      operations: pdfOps,
      movements: pdfMovs
    });

    assert.deepEqual(summaryUi, summaryPdf);
    assert.equal(summaryUi.economicIncome, 39000);
    assert.equal(summaryUi.reservasIncome, 20000);
    assert.equal(summaryUi.mostradorIncome, 19000);
    assert.equal(summaryUi.economicExpense, 3500);
    assert.equal(summaryUi.pendingToCollect, 17000);
    assert.equal(summaryUi.cashInflows, 22000);
    assert.equal(summaryUi.cashOutflows, 3500);
    assert.equal(summaryUi.cashAvailable, 18500);

    // Verifica que originalDoc se conserva listo para consumidores de ticket sin mutar las entradas
    assert.equal(uiOps.find(o => o.id === 'op_1')!.originalDoc.ticketCode, 'T-100');
    assert.equal(uiOps.find(o => o.id === 'bk_hist_1-booking')!.originalDoc.bookingId, 'bk_hist_1');

    const caja = computeCajaPaymentBreakdown({
      targetComplexIds: [COMPLEX_A],
      periodMovements: uiMovs,
      rawFinancialMovements: financialMovements
    });

    assert.equal(caja.hasMovements, true);
    assert.equal(caja.expensesTotal, 3500);
    assert.deepEqual(caja.incomes, [
      { key: 'cash', label: 'Efectivo', amount: 11000 },
      { key: 'transfer', label: 'Transferencia', amount: 4000 },
      { key: 'card', label: 'Tarjeta', amount: 3000 },
      { key: 'mercado_pago', label: 'Mercado Pago', amount: 4000 }
    ]);
    assert.deepEqual(caja.expenses, [
      { key: 'cash', label: 'Efectivo', amount: 3500 }
    ]);
  });

  await t.test('Coherencia integral ante reservas canceladas con paymentStatus/payment_status y sufijo -booking', () => {
    const ops: RawOperationSource[] = [
      {
        id: 'bk_suffix-booking',
        complexId: COMPLEX_A,
        operationType: 'court_booking',
        contractualAmount: 15000,
        totalCollected: 5000,
        amountPending: 10000,
        paymentStatus: 'partial',
        createdAt: '2026-04-15T09:00:00'
      }
    ];
    const bookings: RawBookingSource[] = [
      {
        id: 'bk_suffix',
        complexId: COMPLEX_A,
        status: 'confirmado',
        price: 15000,
        deposit: 5000,
        start_time: '2026-04-15T18:00:00'
      },
      {
        id: 'bk_cancelled_snake_with_deposit',
        complexId: COMPLEX_A,
        status: 'confirmed',
        payment_status: 'cancelled',
        price: 20000,
        deposit: 4000,
        createdAt: '2026-04-15T10:00:00'
      }
    ];

    const uOps = unifyOperations({ targetId: COMPLEX_A, targetIds: [COMPLEX_A], operations: ops, bookings });
    const uMovs = unifyMovements({ targetId: COMPLEX_A, targetIds: [COMPLEX_A], financialMovements: [], operations: ops, bookings });

    assert.equal(uOps.filter(o => o.id === 'bk_suffix-booking').length, 1);
    assert.equal(uMovs.some(m => m.id === 'bk_suffix_deposit_legacy'), false);
    assert.equal(uMovs.some(m => m.id === 'bk_suffix-booking_mov_auto'), true);
    assert.equal(uMovs.some(m => m.id === 'bk_cancelled_snake_with_deposit_deposit_legacy'), false);

    const summary = computeComplexFinancialSummary({
      targetComplexIds: [COMPLEX_A],
      operations: uOps,
      movements: uMovs
    });
    assert.equal(summary.pendingToCollect, 10000);
    assert.equal(summary.cashInflows, 5000);
  });

  await t.test('HITO 1: Paridad real buildFinanceViewSnapshot (FinanceView) vs buildUnifiedReportSnapshotData (PDF) con cancelaciones, devoluciones y multi-complejo', () => {
    // Semana actual: Lunes 2026-04-13 al Domingo 2026-04-19
    // Semana previa: Lunes 2026-04-06 al Domingo 2026-04-12
    const referenceNow = new Date(2026, 3, 16, 15, 0, 0); // Jueves 16 abr 2026

    const bookings: any[] = [
      // Reserva activa pagada (creada y jugada en la semana actual, atribuida a Jogo)
      {
        id: 'b_active_jogo',
        complexId: COMPLEX_A,
        status: 'confirmado',
        date: '2026-04-15',
        startTime: '2026-04-15T20:00:00',
        endTime: '2026-04-15T21:00:00',
        durationMinutes: 60,
        price: 20000,
        deposit: 20000,
        paymentStatus: 'paid',
        createdSource: 'jogo',
        createdAt: '2026-04-15T10:00:00'
      },
      // Reserva nocturna que cruza medianoche (23:00 -> 00:30 = 90 min = 1.5h, total 2.5h redondeado a 3h con b_active_jogo)
      {
        id: 'b_partial_night',
        complexId: COMPLEX_A,
        status: 'confirmado',
        date: '2026-04-17',
        startTime: '23:00',
        endTime: '00:30',
        price: 24000,
        deposit: 8000,
        paymentStatus: 'partial',
        createdAt: '2026-04-16T22:30:00' // 22:30 horario nocturno local
      },
      // Reserva cancelada SIN pago (NO cuenta en Agenda Opción B2, SÍ cuenta en cancelaciones operativas)
      {
        id: 'b_cancel_unpaid',
        complexId: COMPLEX_A,
        status: 'cancelado',
        paymentStatus: 'cancelled_unpaid',
        date: '2026-04-16',
        startTime: '18:00',
        endTime: '19:00',
        price: 18000,
        deposit: 0,
        createdAt: '2026-04-15T11:00:00'
      },
      // Reserva cancelada CON seña retenida (SÍ cuenta en Agenda Opción B2)
      {
        id: 'b_cancel_retained',
        complexId: COMPLEX_A,
        status: 'cancelado',
        paymentStatus: 'cancelled_retained',
        date: '2026-04-18',
        startTime: '19:00',
        endTime: '20:00',
        price: 18000,
        totalCollected: 6000,
        retainedAmount: 6000,
        netCollected: 6000,
        createdAt: '2026-04-16T09:00:00'
      },
      // Reserva cancelada con devolución TOTAL (NO cuenta en Agenda Opción B2)
      {
        id: 'b_cancel_full_refund',
        complexId: COMPLEX_A,
        status: 'cancelado',
        paymentStatus: 'fully_refunded',
        date: '2026-04-19',
        startTime: '17:00',
        endTime: '18:00',
        price: 18000,
        totalCollected: 5000,
        totalRefunded: 5000,
        netCollected: 0,
        createdAt: '2026-04-16T12:00:00'
      },
      // Reserva de OTRO complejo (debe quedar aislada en ambos consumidores)
      {
        id: 'b_other_complex',
        complexId: COMPLEX_B,
        status: 'confirmado',
        date: '2026-04-15',
        startTime: '20:00',
        endTime: '21:00',
        price: 99999,
        deposit: 99999,
        createdAt: '2026-04-15T10:00:00'
      }
    ];

    const operations: RawOperationSource[] = [
      // Semana previa (para comparar tendencias reales)
      {
        id: 'op_prev_pos',
        complexId: COMPLEX_A,
        ticketCode: 'P-001',
        operationType: 'pos_sale',
        contractualAmount: 10000,
        totalCollected: 10000,
        amountPending: 0,
        paymentStatus: 'paid',
        paymentMethod: 'cash',
        createdAt: '2026-04-08T14:00:00'
      },
      // Venta mostrador semana actual con pago mixto
      {
        id: 'op_curr_pos',
        complexId: COMPLEX_A,
        ticketCode: 'C-100',
        operationType: 'pos_sale',
        contractualAmount: 12000,
        totalCollected: 12000,
        amountPending: 0,
        paymentStatus: 'paid',
        createdAt: '2026-04-16T22:30:00'
      },
      // Gasto en mostrador / compra pendiente parcial
      {
        id: 'op_curr_exp',
        complexId: COMPLEX_A,
        ticketCode: 'G-100',
        operationType: 'expense',
        isExpense: true,
        contractualAmount: 5000,
        totalCollected: 2000,
        amountPending: 3000,
        paymentStatus: 'partial',
        createdAt: '2026-04-16T16:00:00'
      },
      // Operación vinculada a b_cancel_retained
      {
        id: 'b_cancel_retained-booking',
        complexId: COMPLEX_A,
        bookingId: 'b_cancel_retained',
        ticketCode: 'R-RET',
        operationType: 'court_booking',
        contractualAmount: 6000,
        totalCollected: 6000,
        netCollected: 6000,
        retainedAmount: 6000,
        amountPending: 0,
        status: 'cancelado',
        paymentStatus: 'cancelled_retained',
        createdAt: '2026-04-16T09:00:00'
      },
      // Operación vinculada a b_cancel_full_refund
      {
        id: 'b_cancel_full_refund-booking',
        complexId: COMPLEX_A,
        bookingId: 'b_cancel_full_refund',
        ticketCode: 'R-REF',
        operationType: 'court_booking',
        contractualAmount: 5000,
        totalCollected: 5000,
        totalRefunded: 5000,
        netCollected: 0,
        amountPending: 0,
        status: 'cancelado',
        paymentStatus: 'fully_refunded',
        createdAt: '2026-04-16T12:00:00'
      },
      // Operación de otro complejo (aislada)
      {
        id: 'op_other_complex',
        complexId: COMPLEX_B,
        ticketCode: 'B-999',
        operationType: 'pos_sale',
        contractualAmount: 77777,
        totalCollected: 77777,
        amountPending: 0,
        paymentStatus: 'paid',
        createdAt: '2026-04-16T12:00:00'
      }
    ];

    const financialMovements: any[] = [
      // Pago mixto op_curr_pos (efectivo + transferencia)
      {
        id: 'mov_pos_0',
        complexId: COMPLEX_A,
        operationId: 'op_curr_pos',
        idempotencyKey: 'pos_pay_0',
        flow: 'income',
        category: 'sale_collection',
        amount: 7000,
        paymentMethod: 'cash',
        paidAt: '2026-04-16T22:30:00'
      },
      {
        id: 'mov_pos_1',
        complexId: COMPLEX_A,
        operationId: 'op_curr_pos',
        idempotencyKey: 'pos_pay_1',
        flow: 'income',
        category: 'sale_collection',
        amount: 5000,
        paymentMethod: 'transfer',
        paidAt: '2026-04-16T22:30:01'
      },
      // Abono parcial gasto
      {
        id: 'mov_exp_1',
        complexId: COMPLEX_A,
        operationId: 'op_curr_exp',
        flow: 'expense',
        category: 'expense_payment',
        amount: 2000,
        paymentMethod: 'cash',
        paidAt: '2026-04-16T16:00:00'
      },
      // Cobro y reintegro total de b_cancel_full_refund
      {
        id: 'mov_ref_in',
        complexId: COMPLEX_A,
        operationId: 'b_cancel_full_refund-booking',
        bookingId: 'b_cancel_full_refund',
        flow: 'income',
        category: 'booking_deposit',
        amount: 5000,
        paymentMethod: 'mercado_pago',
        paidAt: '2026-04-16T12:00:00'
      },
      {
        id: 'mov_ref_out',
        complexId: COMPLEX_A,
        operationId: 'b_cancel_full_refund-booking',
        bookingId: 'b_cancel_full_refund',
        flow: 'expense',
        category: 'refund',
        amount: 5000,
        paymentMethod: 'mercado_pago',
        paidAt: '2026-04-16T13:00:00'
      },
      // Movimiento huérfano válido en período
      {
        id: 'mov_orphan',
        complexId: COMPLEX_A,
        flow: 'income',
        category: 'manual_income',
        amount: 1500,
        paymentMethod: 'cash',
        paidAt: '2026-04-15T18:00:00'
      },
      // Movimiento de otro complejo (aislado)
      {
        id: 'mov_other_complex',
        complexId: COMPLEX_B,
        flow: 'income',
        category: 'sale_collection',
        amount: 88888,
        paymentMethod: 'cash',
        paidAt: '2026-04-15T18:00:00'
      }
    ];

    const courts = [
      { id: 'c1', name: 'Cancha 1', price: 20000 },
      { id: 'c2', name: 'Cancha 2', price: 20000 }
    ];
    const venueProfile = { openTime: '18:00', closeTime: '00:00', courts }; // 6h/día * 7 días * 2 canchas = 84h

    // 1. Camino FinanceView (con targetIds con espacios para probar normalización)
    const targetIdsRaw = [`  ${COMPLEX_A}  `, ''];
    const uiOps = unifyOperations({
      targetId: COMPLEX_A,
      targetIds: targetIdsRaw,
      operations,
      bookings,
      legacyTransactions: [],
      clientResolver: { resolveName: () => 'Cliente Resuelto UI' }
    });
    const uiMovs = unifyMovements({
      targetId: COMPLEX_A,
      targetIds: targetIdsRaw,
      financialMovements,
      operations,
      legacyTransactions: [],
      bookings,
      clientResolver: { resolveName: () => 'Cliente Resuelto UI' }
    });
    const uiRange = getPeriodRange('this_week', referenceNow);
    const financeViewSnapshot = buildFinanceViewSnapshot({
      targetIds: targetIdsRaw,
      operations: uiOps,
      movements: uiMovs,
      rawFinancialMovements: financialMovements,
      range: uiRange
    });

    // 2. Camino PDF (weeklyReportPdfGenerator -> buildUnifiedReportSnapshotData)
    const pdfData = buildUnifiedReportSnapshotData({
      targetId: COMPLEX_A,
      targetIds: targetIdsRaw,
      periodType: 'weekly',
      startDateStr: '2026-04-13',
      endDateStr: '2026-04-19',
      bookings,
      operations,
      movements: financialMovements,
      legacyTransactions: [],
      venueProfile,
      courts
    });

    // Paridad 1:1 exacta en TODAS las métricas financieras y conteos
    assert.deepEqual(financeViewSnapshot.targetIds, [COMPLEX_A]);
    assert.deepEqual(pdfData.snapshot.targetIds, [COMPLEX_A]);
    assert.deepEqual(financeViewSnapshot.currentSummary, pdfData.snapshot.currentSummary);
    assert.deepEqual(financeViewSnapshot.previousSummary, pdfData.snapshot.previousSummary);
    assert.deepEqual(financeViewSnapshot.incomeTrend, pdfData.snapshot.incomeTrend);
    assert.deepEqual(financeViewSnapshot.cashTrend, pdfData.snapshot.cashTrend);
    assert.equal(financeViewSnapshot.porCobrarPct, pdfData.snapshot.porCobrarPct);
    assert.equal(financeViewSnapshot.porPagarPct, pdfData.snapshot.porPagarPct);
    assert.deepEqual(financeViewSnapshot.cajaBreakdown, pdfData.snapshot.cajaBreakdown);
    assert.equal(financeViewSnapshot.mostradorCount, pdfData.snapshot.mostradorCount);
    assert.equal(financeViewSnapshot.agendaBookingsCount, pdfData.snapshot.agendaBookingsCount);

    // Validación de reglas de negocio concretas:
    // Agenda Opción B2: b_active_jogo (1) + b_partial_night (1) + b_cancel_retained (1) = 3 (excluye b_cancel_unpaid y b_cancel_full_refund)
    assert.equal(financeViewSnapshot.agendaBookingsCount, 3);
    assert.equal(financeViewSnapshot.mostradorCount, 1); // solo op_curr_pos
    // Aislamiento multi-complejo: nada de COMPLEX_B contamina los totales
    assert.equal(financeViewSnapshot.currentSummary.mostradorIncome, 12000);
    // Ingreso previo = 10000 -> tendencia positiva
    assert.equal(financeViewSnapshot.previousSummary.economicIncome, 10000);

    // Validación de métricas operativas del PDF sobre la misma fuente:
    // 5 reservas programadas en COMPLEX_A durante 13..19 abr (2 activas + 3 canceladas)
    assert.equal(pdfData.operationalMetrics.periodBookingsCount, 5);
    assert.equal(pdfData.operationalMetrics.activeBookingsCount, 2);
    assert.equal(pdfData.operationalMetrics.cancelCount, 3);
    assert.equal(pdfData.operationalMetrics.cancelRate, 60);
    // Horas jugadas: 1h (b_active_jogo) + 1.5h (23:00 -> 00:30) = 2.5h -> Math.round = 3h
    assert.equal(pdfData.operationalMetrics.totalPlayedHours, 3);
    assert.equal(pdfData.operationalMetrics.totalCapacityHours, 84);
    assert.equal(pdfData.operationalMetrics.emptyAvailableHours, 81);
    assert.equal(pdfData.operationalMetrics.avgCourtPrice, 20000);
    assert.equal(pdfData.operationalMetrics.lostIncome, 81 * 20000);
    // Atribución: 1 Jogo de 5 (20%), Complejo 4 de 5 (80%)
    assert.equal(pdfData.operationalMetrics.jogoCount, 1);
    assert.equal(pdfData.operationalMetrics.complejoCount, 4);
    assert.equal(pdfData.operationalMetrics.pctJogo, 20);
    assert.equal(pdfData.operationalMetrics.pctComplejo, 80);
    // Gráfico semanal suma exactamente 5 reservas (Lun..Dom)
    assert.equal(pdfData.operationalMetrics.chartSeries.totalInChart, 5);
  });

  await t.test('HITO 1: parseYmdRangeToPeriod vs getPeriodRange mantienen ventanas equivalentes para semanal y mensual', () => {
    const wednesday = new Date(2026, 8, 16, 22, 45, 0); // Miércoles 16 sep 2026 22:45 local
    const uiWeek = getPeriodRange('this_week', wednesday);
    const pdfWeek = parseYmdRangeToPeriod('2026-09-14', '2026-09-20', 'weekly');

    assert.equal(uiWeek.current.start.getTime(), pdfWeek.current.start.getTime());
    assert.equal(uiWeek.current.end.getTime(), pdfWeek.current.end.getTime());
    assert.equal(uiWeek.previous.start.getTime(), pdfWeek.previous.start.getTime());
    assert.equal(uiWeek.previous.end.getTime(), pdfWeek.previous.end.getTime());

    const uiMonth = getPeriodRange('this_month', wednesday);
    const pdfMonth = parseYmdRangeToPeriod('2026-09-01', '2026-09-30', 'monthly');

    assert.equal(uiMonth.current.start.getTime(), pdfMonth.current.start.getTime());
    assert.equal(uiMonth.current.end.getTime(), pdfMonth.current.end.getTime());
    assert.equal(uiMonth.previous.start.getTime(), pdfMonth.previous.start.getTime());
    assert.equal(uiMonth.previous.end.getTime(), pdfMonth.previous.end.getTime());
  });

  await t.test('HITO 1: UserDetailModal (buildPlayerCommercialOperations) unifica /operations, /transactions y /bookings sin duplicados ni gastos', () => {
    const player = {
      id: 'user_123',
      name: 'Juan Pérez',
      phone: '+54 9 11 5555-1234',
      canonicalId: 'canon_juan',
      historicalId: 'hist_99',
      historicalIds: ['hist_88']
    };

    const operations: any[] = [
      // Operación directa por userId (venta mostrador con deuda)
      {
        id: 'op_pos_juan',
        complexId: COMPLEX_A,
        ticketCode: 'T-500',
        operationType: 'pos_sale',
        userId: 'user_123',
        userName: 'Juan Pérez',
        contractualAmount: 4500,
        totalCollected: 1500,
        amountPending: 3000,
        paymentStatus: 'partial',
        createdAt: '2026-04-16T18:00:00'
      },
      // Operación de reserva existente (debe deduplicar la reserva bk_dedup de /bookings)
      {
        id: 'bk_dedup-booking',
        complexId: COMPLEX_A,
        bookingId: 'bk_dedup',
        ticketCode: 'B-DEDUP',
        operationType: 'court_booking',
        canonicalId: 'canon_juan',
        contractualAmount: 20000,
        totalCollected: 20000,
        amountPending: 0,
        paymentStatus: 'paid',
        createdAt: '2026-04-15T19:00:00'
      },
      // Gasto atribuido al jugador o proveedor: debe EXCLUIRSE
      {
        id: 'op_gasto_juan',
        complexId: COMPLEX_A,
        operationType: 'expense',
        isExpense: true,
        userId: 'user_123',
        contractualAmount: 9000,
        totalCollected: 9000,
        amountPending: 0,
        paymentStatus: 'paid',
        createdAt: '2026-04-16T19:00:00'
      },
      // Operación de otro complejo: debe EXCLUIRSE
      {
        id: 'op_other_complex_juan',
        complexId: COMPLEX_B,
        operationType: 'pos_sale',
        userId: 'user_123',
        contractualAmount: 1000,
        totalCollected: 1000,
        amountPending: 0,
        paymentStatus: 'paid',
        createdAt: '2026-04-16T20:00:00'
      }
    ];

    const legacyTransactions: any[] = [
      // Transacción histórica matcheada por historicalIds
      {
        id: 'tx_hist_juan',
        complexId: COMPLEX_A,
        type: 'venta',
        historicalIds: ['hist_88'],
        total: 6000,
        paymentStatus: 'fiado',
        pendingAmount: 2500,
        createdAt: '2026-04-14T15:00:00'
      },
      // Gasto legado matcheado por userId: debe EXCLUIRSE
      {
        id: 'tx_gasto_hist',
        complexId: COMPLEX_A,
        type: 'gasto',
        userId: 'user_123',
        total: 3000,
        createdAt: '2026-04-14T16:00:00'
      }
    ];

    const bookings: any[] = [
      // Ya cubierta por bk_dedup-booking en /operations (con nombre de cancha para enriquecer título)
      {
        id: 'bk_dedup',
        complexId: COMPLEX_A,
        courtName: 'Cancha Central',
        canonicalId: 'canon_juan',
        status: 'confirmado',
        price: 20000,
        deposit: 20000,
        startTime: '2026-04-15T20:00:00'
      },
      // Reserva virtual pura matcheada por teléfono normalizado del host, sin operación ni transacción
      {
        id: 'bk_virtual_phone',
        complexId: COMPLEX_A,
        courtName: 'Cancha 3',
        host_phone: '1155551234',
        status: 'confirmado',
        price: 18000,
        deposit: 6000,
        startTime: '2026-04-17T21:00:00'
      },
      // Reserva virtual cancelada con seña retenida (matcheada por historicalId)
      {
        id: 'bk_virtual_cancelled',
        complexId: COMPLEX_A,
        courtName: 'Cancha 2',
        historicalId: 'hist_99',
        status: 'cancelado',
        price: 16000,
        deposit: 4000,
        startTime: '2026-04-13T18:00:00'
      }
    ];

    const result = buildPlayerCommercialOperations({
      user: player,
      complexId: COMPLEX_A,
      operations,
      legacyTransactions,
      bookings,
      formatDate: (d) => (d ? String(d) : '—')
    });

    // Debe incluir exactamente 5 ítems: bk_virtual_phone (2026-04-17), op_pos_juan (2026-04-16), bk_dedup-booking (2026-04-15), tx_hist_juan (2026-04-14), bk_virtual_cancelled (2026-04-13)
    assert.equal(result.length, 5);
    assert.deepEqual(
      result.map((r) => r.id),
      [
        'bk_virtual_phone-booking',
        'op_pos_juan',
        'bk_dedup-booking',
        'tx_hist_juan',
        'bk_virtual_cancelled-booking'
      ]
    );

    // Sin duplicados de bk_dedup y título enriquecido con el nombre de cancha
    const dedupItem = result.find((r) => r.id === 'bk_dedup-booking')!;
    assert.equal(dedupItem.title, 'Reserva (Cancha Central)');
    assert.equal(dedupItem.isPending, false);

    // Saldos pendientes
    const pendingItems = result.filter((r) => r.isPending && r.amountPending > 0);
    assert.equal(pendingItems.length, 3); // bk_virtual_phone (12000), op_pos_juan (3000), tx_hist_juan (2500)
    const totalPending = pendingItems.reduce((sum, item) => sum + item.amountPending, 0);
    assert.equal(totalPending, 17500);

    // Reserva cancelada con seña retenida refleja el ingreso real cobrado sin deuda pendiente
    const cancelledItem = result.find((r) => r.id === 'bk_virtual_cancelled-booking')!;
    assert.equal(cancelledItem.isCancelled, true);
    assert.equal(cancelledItem.contractualAmount, 4000);
    assert.equal(cancelledItem.totalCollected, 4000);
    assert.equal(cancelledItem.amountPending, 0);
    assert.equal(cancelledItem.isPending, false);
  });

  await t.test('ETAPA 4: Filtros Movimientos/Operaciones, formato negativo PDF y compatibilidad residual Mercado Pago', () => {
    const todayStart = new Date(2026, 4, 15, 0, 0, 0, 0);
    const todayEnd = new Date(2026, 4, 15, 23, 59, 59, 999);
    const todayAtNoon = new Date(2026, 4, 15, 12, 0, 0, 0);
    const yesterdayAtNoon = new Date(2026, 4, 14, 12, 0, 0, 0);

    // 1. Formato negativo en PDF (-$5.000, nunca $-5.000)
    assert.equal(formatARS(-5000), '-$5.000');
    assert.equal(formatARS(0), '$0');
    assert.equal(formatARS(417500), '$417.500');

    // 2. Filtros de Movimientos: gasto "Alquiler del Predio" / "Mantenimiento Cancha" no debe entrar en Reservas
    const rentExpenseMov = {
      id: 'mov_rent_exp',
      date: todayAtNoon,
      flow: 'expense' as const,
      category: 'Alquiler del Predio',
      paymentMethod: 'transfer',
      paymentMethodLabel: 'Transferencia'
    };
    const bookingIncomeMov = {
      id: 'mov_bk_in',
      date: todayAtNoon,
      flow: 'income' as const,
      category: 'Seña Alquiler Cancha',
      bookingId: 'bk_1',
      operationId: 'bk_1-booking',
      paymentMethod: 'cash',
      paymentMethodLabel: 'Efectivo'
    };
    const posIncomeMov = {
      id: 'mov_pos_in',
      date: todayAtNoon,
      flow: 'income' as const,
      category: 'Cobro Venta Mostrador',
      operationId: 'op_pos_1',
      paymentMethod: 'card',
      paymentMethodLabel: 'Tarjeta'
    };

    assert.equal(
      matchesFinanceMovementFilter(rentExpenseMov, {
        movementFilter: 'reservas',
        searchQuery: '',
        isOwner: true,
        currentRange: { start: todayStart, end: todayEnd }
      }),
      false
    );
    assert.equal(
      matchesFinanceMovementFilter(rentExpenseMov, {
        movementFilter: 'expense',
        searchQuery: '',
        isOwner: true,
        currentRange: { start: todayStart, end: todayEnd }
      }),
      true
    );
    assert.equal(
      matchesFinanceMovementFilter(bookingIncomeMov, {
        movementFilter: 'reservas',
        searchQuery: '',
        isOwner: true,
        currentRange: { start: todayStart, end: todayEnd }
      }),
      true
    );
    assert.equal(
      matchesFinanceMovementFilter(posIncomeMov, {
        movementFilter: 'mostrador',
        searchQuery: '',
        isOwner: true,
        currentRange: { start: todayStart, end: todayEnd }
      }),
      true
    );
    // Staff (no propietario) restringido estrictamente a Hoy
    assert.equal(
      matchesFinanceMovementFilter(
        { ...posIncomeMov, date: yesterdayAtNoon },
        {
          movementFilter: 'all',
          searchQuery: '',
          isOwner: false,
          currentRange: { start: todayStart, end: todayEnd }
        }
      ),
      false
    );

    // 3. Filtros de Operaciones: purchase sin flag isExpense y gasto de alquiler
    const purchaseOp: UnifiedOperationRecord = {
      id: 'op_purchase_1',
      complexId: COMPLEX_A,
      ticketCode: 'C-001',
      sourceKind: 'operation',
      date: todayAtNoon,
      hasValidDate: true,
      hasExplicitTime: true,
      operationType: 'purchase',
      concept: 'Compra de mercadería',
      clientName: 'Proveedor Bebidas',
      contractualAmount: 15000,
      totalCollected: 15000,
      amountPending: 0,
      paymentStatus: 'paid',
      isExpense: false, // simula documento legacy/manual sin flag booleano explícito
      originalDoc: { id: 'op_purchase_1', operationType: 'purchase' } as any
    };
    const rentExpenseOp: UnifiedOperationRecord = {
      id: 'op_exp_rent',
      complexId: COMPLEX_A,
      ticketCode: 'G-002',
      sourceKind: 'operation',
      date: todayAtNoon,
      hasValidDate: true,
      hasExplicitTime: true,
      operationType: 'expense',
      concept: 'Alquiler del Predio',
      clientName: 'Propietario',
      contractualAmount: 80000,
      totalCollected: 80000,
      amountPending: 0,
      paymentStatus: 'paid',
      isExpense: true,
      originalDoc: { id: 'op_exp_rent', operationType: 'expense' } as any
    };

    assert.equal(
      matchesFinanceOperationFilter(purchaseOp, {
        operationFilter: 'mostrador',
        searchQuery: '',
        isOwner: true,
        currentRange: { start: todayStart, end: todayEnd }
      }),
      false
    );
    assert.equal(
      matchesFinanceOperationFilter(purchaseOp, {
        operationFilter: 'expense',
        searchQuery: '',
        isOwner: true,
        currentRange: { start: todayStart, end: todayEnd }
      }),
      true
    );
    assert.equal(
      matchesFinanceOperationFilter(rentExpenseOp, {
        operationFilter: 'reservas',
        searchQuery: '',
        isOwner: true,
        currentRange: { start: todayStart, end: todayEnd }
      }),
      false
    );
    assert.equal(
      matchesFinanceOperationFilter(rentExpenseOp, {
        operationFilter: 'expense',
        searchQuery: '',
        isOwner: true,
        currentRange: { start: todayStart, end: todayEnd }
      }),
      true
    );

    // 4. Caja activa solo con Efectivo/Transferencia/Tarjeta NO muestra Mercado Pago;
    // registros históricos con mercado_pago mantienen paridad exacta con cashAvailable.
    const activeRange = parseYmdRangeToPeriod('2026-05-11', '2026-05-17', 'weekly');
    const activeOps: RawOperationSource[] = [
      {
        id: 'op_3m_1',
        complexId: COMPLEX_A,
        operationType: 'pos_sale',
        contractualAmount: 30000,
        totalCollected: 30000,
        amountPending: 0,
        paymentStatus: 'paid',
        paymentMethod: 'mixed',
        createdAt: '2026-05-15T12:00:00'
      }
    ];
    const activeMovs = [
      {
        id: 'm_cash',
        complexId: COMPLEX_A,
        operationId: 'op_3m_1',
        idempotencyKey: 'k_0',
        flow: 'income' as const,
        category: 'sale_collection',
        amount: 10000,
        paymentMethod: 'cash',
        paidAt: '2026-05-15T12:00:00'
      },
      {
        id: 'm_transf',
        complexId: COMPLEX_A,
        operationId: 'op_3m_1',
        idempotencyKey: 'k_1',
        flow: 'income' as const,
        category: 'sale_collection',
        amount: 12000,
        paymentMethod: 'transfer',
        paidAt: '2026-05-15T12:00:01'
      },
      {
        id: 'm_card',
        complexId: COMPLEX_A,
        operationId: 'op_3m_1',
        idempotencyKey: 'k_2',
        flow: 'income' as const,
        category: 'sale_collection',
        amount: 8000,
        paymentMethod: 'credit',
        paidAt: '2026-05-15T12:00:02'
      }
    ];
    const activeSnap = buildFinanceViewSnapshot({
      targetIds: [COMPLEX_A],
      operations: unifyOperations({ targetId: COMPLEX_A, targetIds: [COMPLEX_A], operations: activeOps, bookings: [] }),
      movements: unifyMovements({
        targetId: COMPLEX_A,
        targetIds: [COMPLEX_A],
        financialMovements: activeMovs,
        operations: activeOps,
        bookings: []
      }),
      rawFinancialMovements: activeMovs,
      range: activeRange
    });
    const activeNet = resolveCajaNetBreakdown(activeSnap.cajaBreakdown);
    assert.deepEqual(
      activeNet.rows.map((r) => r.key),
      ['cash', 'transfer', 'card']
    );
    assert.equal(activeNet.netTotal, activeSnap.currentSummary.cashAvailable);
  });
});

