import { test } from 'node:test';
import assert from 'node:assert/strict';
import { unifyOperations } from '../../src/modules/finance/domain/operations';
import { unifyMovements } from '../../src/modules/finance/domain/movements';
import {
  computeCajaPaymentBreakdown,
  computeComplexFinancialSummary
} from '../../src/lib/financialMath';
import type {
  RawBookingSource,
  RawLegacyTransactionSource,
  RawOperationSource
} from '../../src/modules/finance/types/finance.types';

const COMPLEX_A = 'complejo_a';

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
});
