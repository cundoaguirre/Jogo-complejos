import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  normalizeFlow,
  unifyMovements
} from '../../src/modules/finance/domain/movements';
import type {
  RawBookingSource,
  RawLegacyTransactionSource,
  RawMovementSource,
  RawOperationSource
} from '../../src/modules/finance/types/finance.types';
import {
  DEFAULT_COMPLEX_TIMEZONE,
  extractCalendarYmdInTimeZone
} from '../../src/shared/temporal';

function deepFreeze<T>(obj: T): T {
  if (obj && typeof obj === 'object' && !(obj instanceof Date)) {
    Object.freeze(obj);
    for (const key of Object.keys(obj as Record<string, unknown>)) {
      deepFreeze((obj as Record<string, unknown>)[key]);
    }
  }
  return obj;
}

const COMPLEX_A = 'complejo_a';
const COMPLEX_B = 'complejo_b';

test('JOGO SAAS — FINANZAS: UNIFICACIÓN DE MOVIMIENTOS DE CAJA', async (t) => {
  await t.test('Aislamiento por complejo respeta targetIds y tolerancia histórica !complexId', () => {
    const movs: RawMovementSource[] = [
      { id: 'm_a', complexId: COMPLEX_A, flow: 'income', category: 'sale_collection', amount: 5000, paymentMethod: 'cash', createdAt: '2026-04-15T10:00:00' },
      { id: 'm_b', complexId: COMPLEX_B, flow: 'income', category: 'sale_collection', amount: 9000, paymentMethod: 'cash', createdAt: '2026-04-15T12:00:00' },
      { id: 'm_orphan', flow: 'income', category: 'sale_collection', amount: 1500, paymentMethod: 'cash', createdAt: '2026-04-15T13:00:00' }
    ];

    const unifiedMovs = unifyMovements({ targetId: COMPLEX_A, targetIds: [COMPLEX_A], financialMovements: movs });
    assert.deepEqual(unifiedMovs.map(m => m.id), ['m_orphan', 'm_a']);
    assert.equal(unifiedMovs.some(m => m.id === 'm_b'), false);
  });

  await t.test('normalizeFlow normaliza valores estándar y aplica fallback determinista sin fallos en no estándar', () => {
    assert.equal(normalizeFlow('expense'), 'expense');
    assert.equal(normalizeFlow(' EXPENSE '), 'expense');
    assert.equal(normalizeFlow('income'), 'income');
    assert.equal(normalizeFlow('INCOME'), 'income');
    assert.equal(normalizeFlow(undefined), 'income');
    assert.equal(normalizeFlow(''), 'income');
    assert.equal(normalizeFlow('gasto'), 'income');
    assert.equal(normalizeFlow('refund'), 'income');
    assert.equal(normalizeFlow('unknown_value'), 'income');
  });

  await t.test('Agrupación _pay_\\d+, separación por flow y conservación de paymentLines sin strings compuestos UI', () => {
    const movs: RawMovementSource[] = [
      {
        id: 'm_split_0',
        complexId: COMPLEX_A,
        operationId: 'op_split',
        ticketCode: 'T-001',
        idempotencyKey: 'idem_abc_pay_0',
        flow: 'income',
        category: 'sale_collection',
        amount: 3000,
        paymentMethod: 'cash',
        paidAt: '2026-04-15T14:00:00'
      },
      {
        id: 'm_split_1',
        complexId: COMPLEX_A,
        operationId: 'op_split',
        ticketCode: 'T-001',
        idempotencyKey: 'idem_abc_pay_1',
        flow: 'income',
        category: 'sale_collection',
        amount: 4500,
        paymentMethod: 'transfer',
        paidAt: '2026-04-15T14:00:01'
      },
      {
        id: 'm_refund_same_base',
        complexId: COMPLEX_A,
        operationId: 'op_split',
        idempotencyKey: 'idem_abc_pay_2',
        flow: 'expense',
        category: 'refund',
        amount: 1000,
        paymentMethod: 'cash',
        paidAt: '2026-04-15T15:00:00'
      },
      {
        id: 'm_mixed_single',
        complexId: COMPLEX_A,
        operationId: 'op_mixed',
        idempotencyKey: 'idem_mixed',
        flow: 'income',
        category: 'booking_settlement',
        amount: 10000,
        paymentMethod: 'mixed',
        paymentLines: [
          { method: 'mercado_pago', paymentMethod: 'mercado_pago', amount: 6000 },
          { method: 'cash', paymentMethod: 'cash', amount: 4000 },
          { method: 'transfer', paymentMethod: 'transfer', amount: 0 }
        ],
        createdAt: '2026-04-15T16:00:00'
      }
    ];

    const res = unifyMovements({ targetId: COMPLEX_A, targetIds: [COMPLEX_A], financialMovements: movs });
    assert.equal(res.length, 3);

    const grouped = res.find(m => m.id === 'm_split_0')!;
    assert.equal(grouped.amount, 7500);
    assert.equal(grouped.paymentMethod, 'mixed');
    assert.equal(grouped.paymentMethod.includes('+'), false);
    assert.deepEqual(grouped.paymentLines, [
      { method: 'cash', paymentMethod: 'cash', amount: 3000 },
      { method: 'transfer', paymentMethod: 'transfer', amount: 4500 }
    ]);
    assert.equal(grouped.sourceKind, 'financial_movement');
    assert.ok(grouped.originalDoc);

    const refundMov = res.find(m => m.id === 'm_refund_same_base')!;
    assert.equal(refundMov.flow, 'expense');
    assert.equal(refundMov.amount, 1000);

    const mixedSingle = res.find(m => m.id === 'm_mixed_single')!;
    assert.equal(mixedSingle.paymentMethod, 'mixed');
    assert.equal(mixedSingle.paymentLines.length, 2);
    assert.deepEqual(mixedSingle.paymentLines, [
      { method: 'mercado_pago', paymentMethod: 'mercado_pago', amount: 6000 },
      { method: 'cash', paymentMethod: 'cash', amount: 4000 }
    ]);
  });

  await t.test('Generación de _mov_auto y supresión por operationId o ticketCode', () => {
    const ops: RawOperationSource[] = [
      { id: 'op_no_mov', complexId: COMPLEX_A, ticketCode: 'T-10', operationType: 'pos_sale', totalCollected: 2500, paymentMethod: 'transfer', createdAt: '2026-04-15T10:00:00' },
      { id: 'op_by_id', complexId: COMPLEX_A, ticketCode: 'T-11', operationType: 'pos_sale', totalCollected: 3000, createdAt: '2026-04-15T11:00:00' },
      { id: 'op_by_ticket', complexId: COMPLEX_A, ticketCode: 'T-12', operationType: 'pos_sale', totalCollected: 4000, createdAt: '2026-04-15T12:00:00' },
      { id: 'op_unpaid', complexId: COMPLEX_A, ticketCode: 'T-13', operationType: 'pos_sale', contractualAmount: 5000, totalCollected: 0, createdAt: '2026-04-15T13:00:00' }
    ];
    const movs: RawMovementSource[] = [
      { id: 'm_1', complexId: COMPLEX_A, operationId: 'op_by_id', flow: 'income', category: 'sale_collection', amount: 3000, paymentMethod: 'cash', createdAt: '2026-04-15T11:00:00' },
      { id: 'm_2', complexId: COMPLEX_A, operationId: null, ticketCode: 'T-12', flow: 'income', category: 'sale_collection', amount: 4000, paymentMethod: 'cash', createdAt: '2026-04-15T12:00:00' }
    ];

    const res = unifyMovements({ targetId: COMPLEX_A, targetIds: [COMPLEX_A], financialMovements: movs, operations: ops });
    assert.deepEqual(res.map(m => m.id), ['m_2', 'm_1', 'op_no_mov_mov_auto']);
    const autoMov = res.find(m => m.id === 'op_no_mov_mov_auto')!;
    assert.equal(autoMov.sourceKind, 'auto_from_operation');
    assert.equal(autoMov.amount, 2500);
    assert.equal(autoMov.paymentMethod, 'transfer');
    assert.ok(autoMov.originalDoc && 'operationType' in autoMov.originalDoc);
  });

  await t.test('Transacciones legado expanden payments[] reales, excluyen fiado y deduplican', () => {
    const ops: RawOperationSource[] = [
      { id: 'op_migrated', complexId: COMPLEX_A, legacySaleId: 'tx_migrated_by_legacy_id', operationType: 'pos_sale', contractualAmount: 1000, totalCollected: 1000, createdAt: '2026-04-15T09:00:00' },
      { id: 'tx_same_id', complexId: COMPLEX_A, operationType: 'pos_sale', contractualAmount: 2000, totalCollected: 2000, createdAt: '2026-04-15T09:30:00' }
    ];
    const txs: RawLegacyTransactionSource[] = [
      { id: 'tx_migrated_by_legacy_id', complexId: COMPLEX_A, type: 'venta', total: 1000, createdAt: '2026-04-15T09:00:00' },
      { id: 'tx_same_id', complexId: COMPLEX_A, type: 'venta', total: 2000, createdAt: '2026-04-15T09:30:00' },
      {
        id: 'tx_with_payments_fiado',
        complexId: COMPLEX_A,
        type: 'venta',
        total: 10000,
        paymentStatus: 'partial',
        payments: [
          { method: 'Efectivo', amount: 4000 },
          { method: 'Transferencia', amount: 2500 },
          { method: 'fiado', amount: 3500 }
        ],
        paidAt: '2026-04-15T14:00:00'
      },
      {
        id: 'tx_scalar_fiado',
        complexId: COMPLEX_A,
        type: 'venta',
        total: 6000,
        paymentStatus: 'partial',
        pendingAmount: 2000,
        paymentMethod: 'Mercado Pago',
        createdAt: '2026-04-15T15:00:00'
      },
      {
        id: 'tx_unpaid_only',
        complexId: COMPLEX_A,
        type: 'venta',
        total: 3000,
        paymentStatus: 'unpaid',
        createdAt: '2026-04-15T16:00:00'
      }
    ];

    const uMovs = unifyMovements({ targetId: COMPLEX_A, targetIds: [COMPLEX_A], financialMovements: [], operations: ops, legacyTransactions: txs });
    const movIds = uMovs.map(m => m.id);
    assert.ok(movIds.includes('tx_with_payments_fiado_pay_0'));
    assert.ok(movIds.includes('tx_with_payments_fiado_pay_1'));
    assert.equal(movIds.includes('tx_with_payments_fiado_pay_2'), false);
    assert.ok(movIds.includes('tx_scalar_fiado'));
    assert.equal(movIds.includes('tx_unpaid_only'), false);
    assert.equal(uMovs.find(m => m.id === 'tx_scalar_fiado')!.amount, 4000);
  });

  await t.test('_deposit_legacy aplica regla unificada de cancelación (status, paymentStatus, payment_status) sin afectar cobros reales de caja', () => {
    const ops: RawOperationSource[] = [
      // Reserva cancelada pero con seña real cobrada y persistida en /operations -> conserva caja real
      {
        id: 'bk_cancelled_real_cash-booking',
        complexId: COMPLEX_A,
        bookingId: 'bk_cancelled_real_cash',
        operationType: 'court_booking',
        contractualAmount: 5000,
        totalCollected: 5000,
        amountPending: 0,
        paymentStatus: 'cancelled_retained',
        status: 'cancelado',
        paymentMethod: 'cash',
        createdAt: '2026-04-15T11:00:00'
      }
    ];
    const movs: RawMovementSource[] = [
      // Movimiento real explícito para operación cancelada -> NO se borra ni muta
      {
        id: 'mov_cancelled_real',
        complexId: COMPLEX_A,
        operationId: 'op_cancel_explicit',
        flow: 'income',
        category: 'booking_deposit',
        amount: 3000,
        paymentMethod: 'transfer',
        status: 'completed',
        paidAt: '2026-04-15T12:00:00'
      }
    ];
    const bookings: RawBookingSource[] = [
      { id: 'b_virtual_partial', complexId: COMPLEX_A, status: 'confirmado', price: 24000, deposit: 6000, date: '2026-04-15', courtName: 'Cancha Central' },
      { id: 'b_cancel_status', complexId: COMPLEX_A, status: ' CANCELLED ', price: 20000, deposit: 4000, date: '2026-04-15' },
      { id: 'b_cancel_pay_status', complexId: COMPLEX_A, status: 'confirmado', paymentStatus: 'cancelled_retained', price: 20000, deposit: 4000, date: '2026-04-15' },
      { id: 'b_cancel_snake', complexId: COMPLEX_A, status: 'confirmado', payment_status: 'cancelado', price: 20000, amount_paid: 4000, date: '2026-04-15' },
      { id: 'bk_cancelled_real_cash', complexId: COMPLEX_A, status: 'cancelado', price: 20000, deposit: 5000, date: '2026-04-15' }
    ];

    const uMovs = unifyMovements({
      targetId: COMPLEX_A,
      targetIds: [COMPLEX_A],
      financialMovements: movs,
      operations: ops,
      bookings
    });

    const depLegacy = uMovs.find(m => m.id === 'b_virtual_partial_deposit_legacy')!;
    assert.equal(depLegacy.amount, 6000);
    assert.equal(depLegacy.paymentMethod, 'Efectivo');
    assert.equal(depLegacy.sourceKind, 'legacy_booking');

    // Ninguna variante de cancelación en /bookings sintetiza _deposit_legacy
    assert.equal(uMovs.some(m => m.id === 'b_cancel_status_deposit_legacy'), false);
    assert.equal(uMovs.some(m => m.id === 'b_cancel_pay_status_deposit_legacy'), false);
    assert.equal(uMovs.some(m => m.id === 'b_cancel_snake_deposit_legacy'), false);

    // Cobros reales en /financial_movements y _mov_auto permanecen intactos
    assert.equal(uMovs.find(m => m.id === 'mov_cancelled_real')!.amount, 3000);
    assert.equal(uMovs.find(m => m.id === 'bk_cancelled_real_cash-booking_mov_auto')!.amount, 5000);
  });

  await t.test('Precedencia paidAt, fechas inválidas al final, inmutabilidad y determinismo', () => {
    const rawMovs: RawMovementSource[] = deepFreeze([
      {
        id: 'mov_paid_precedence',
        complexId: COMPLEX_A,
        flow: 'income',
        category: 'sale_collection',
        amount: 1000,
        paymentMethod: 'cash',
        paidAt: '2026-04-18T10:00:00',
        createdAt: '2026-04-10T10:00:00'
      },
      {
        id: 'mov_invalid_date',
        complexId: COMPLEX_A,
        flow: 'income',
        category: 'sale_collection',
        amount: 500,
        paymentMethod: 'cash',
        createdAt: null
      }
    ]);

    const uMovs1 = unifyMovements({ targetId: COMPLEX_A, targetIds: [COMPLEX_A], financialMovements: rawMovs });
    const uMovs2 = unifyMovements({ targetId: COMPLEX_A, targetIds: [COMPLEX_A], financialMovements: rawMovs });

    assert.deepEqual(uMovs1.map(m => m.id), ['mov_paid_precedence', 'mov_invalid_date']);
    assert.equal(
      extractCalendarYmdInTimeZone(uMovs1[0].date, DEFAULT_COMPLEX_TIMEZONE),
      '2026-04-18'
    );
    assert.equal(uMovs1[1].date, null);
    assert.equal(uMovs1[1].hasValidDate, false);
    assert.deepEqual(
      uMovs1.map(m => ({ id: m.id, t: m.date?.getTime() ?? null, a: m.amount })),
      uMovs2.map(m => ({ id: m.id, t: m.date?.getTime() ?? null, a: m.amount }))
    );
  });
});
