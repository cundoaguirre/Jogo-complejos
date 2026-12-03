import { test } from 'node:test';
import assert from 'node:assert/strict';
import { unifyOperations } from '../../src/modules/finance/domain/operations';
import type {
  RawBookingSource,
  RawLegacyTransactionSource,
  RawOperationSource
} from '../../src/modules/finance/types/finance.types';
import {
  DEFAULT_COMPLEX_TIMEZONE,
  extractCalendarYmdInTimeZone,
  formatTimeInTimeZone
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

test('JOGO SAAS — FINANZAS: UNIFICACIÓN DE OPERACIONES (/operations, /transactions, /bookings)', async (t) => {
  await t.test('Aislamiento por complejo respeta targetIds y tolerancia histórica !complexId', () => {
    const ops: RawOperationSource[] = [
      { id: 'op_a', complexId: COMPLEX_A, operationType: 'pos_sale', contractualAmount: 5000, totalCollected: 5000, createdAt: '2026-04-15T10:00:00' },
      { id: 'op_a_es', complexId: ` ${COMPLEX_A.toUpperCase()} `, operationType: 'pos_sale', contractualAmount: 3000, totalCollected: 3000, createdAt: '2026-04-15T11:00:00' },
      { id: 'op_b', complexId: COMPLEX_B, operationType: 'pos_sale', contractualAmount: 9000, totalCollected: 9000, createdAt: '2026-04-15T12:00:00' },
      { id: 'op_orphan', operationType: 'pos_sale', contractualAmount: 1500, totalCollected: 1500, createdAt: '2026-04-15T13:00:00' }
    ];

    const unifiedOps = unifyOperations({ targetId: COMPLEX_A, targetIds: [COMPLEX_A], operations: ops, bookings: [] });
    assert.deepEqual(unifiedOps.map(o => o.id), ['op_orphan', 'op_a_es', 'op_a']);
    assert.equal(unifiedOps.some(o => o.id === 'op_b'), false);
  });

  await t.test('Operaciones directas y alias históricos (total, amount_paid, debt, expense/purchase)', () => {
    const ops: RawOperationSource[] = [
      {
        id: 'op_legacy_aliases',
        complexId: COMPLEX_A,
        operationType: 'pos_sale',
        total: 12000,
        amount_paid: 7000,
        debt: 5000,
        paymentStatus: 'partial',
        createdAt: '2026-04-15T10:00:00'
      },
      {
        id: 'op_purchase',
        complexId: COMPLEX_A,
        operationType: 'purchase',
        contractualAmount: 8000,
        totalCollected: 8000,
        amountPending: 0,
        paymentStatus: 'paid',
        createdAt: '2026-04-15T11:00:00'
      }
    ];

    const res = unifyOperations({ targetId: COMPLEX_A, targetIds: [COMPLEX_A], operations: ops, bookings: [] });
    const aliasOp = res.find(o => o.id === 'op_legacy_aliases')!;
    const purchaseOp = res.find(o => o.id === 'op_purchase')!;

    assert.equal(aliasOp.contractualAmount, 12000);
    assert.equal(aliasOp.totalCollected, 7000);
    assert.equal(aliasOp.amountPending, 5000);
    assert.equal(aliasOp.isExpense, false);
    assert.equal(aliasOp.sourceKind, 'operation');

    assert.equal(purchaseOp.isExpense, true);
    assert.equal(purchaseOp.contractualAmount, 8000);
    assert.equal(purchaseOp.concept, 'Compra de Mercadería');
  });

  await t.test('Transacciones legado deduplicadas, con payments[] fiado e importes escalares', () => {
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

    const uOps = unifyOperations({ targetId: COMPLEX_A, targetIds: [COMPLEX_A], operations: ops, bookings: [], legacyTransactions: txs });
    assert.equal(uOps.filter(o => o.id === 'tx_migrated_by_legacy_id').length, 0);
    assert.equal(uOps.filter(o => o.id === 'tx_same_id').length, 1);

    const opPayFiado = uOps.find(o => o.id === 'tx_with_payments_fiado')!;
    assert.equal(opPayFiado.contractualAmount, 10000);
    assert.equal(opPayFiado.totalCollected, 6500);
    assert.equal(opPayFiado.amountPending, 3500);
    assert.equal(opPayFiado.paymentStatus, 'partial');
    assert.equal(opPayFiado.sourceKind, 'legacy_transaction');

    const opScalar = uOps.find(o => o.id === 'tx_scalar_fiado')!;
    assert.equal(opScalar.totalCollected, 4000);
    assert.equal(opScalar.amountPending, 2000);

    const opUnpaid = uOps.find(o => o.id === 'tx_unpaid_only')!;
    assert.equal(opUnpaid.totalCollected, 0);
    assert.equal(opUnpaid.amountPending, 3000);
  });

  await t.test('Bookings virtuales, cancelación cruzada/directa en todas sus variantes y sufijo -booking', () => {
    const ops: RawOperationSource[] = [
      {
        id: 'op_b_cross_cancel',
        complexId: COMPLEX_A,
        operationType: 'court_booking',
        bookingId: 'b_cross_cancel',
        contractualAmount: 20000,
        totalCollected: 5000,
        amountPending: 15000,
        paymentStatus: 'partial',
        createdAt: '2026-04-15T10:00:00'
      },
      {
        id: 'bk_suffix-booking',
        complexId: COMPLEX_A,
        operationType: 'court_booking',
        contractualAmount: 15000,
        totalCollected: 5000,
        amountPending: 10000,
        paymentStatus: 'partial',
        createdAt: '2026-04-15T09:00:00'
      },
      {
        id: 'op_pay_status_upper',
        complexId: COMPLEX_A,
        operationType: 'court_booking',
        contractualAmount: 18000,
        totalCollected: 4500,
        amountPending: 13500,
        paymentStatus: '  Cancelled_Retained ',
        createdAt: '2026-04-15T08:30:00'
      }
    ];
    const txs: RawLegacyTransactionSource[] = [
      { id: 'tx_for_b', complexId: COMPLEX_A, bookingId: 'b_covered_by_tx', type: 'venta', total: 18000, createdAt: '2026-04-15T11:00:00' },
      { id: 'tx_cancelled_es', complexId: COMPLEX_A, type: 'venta', status: ' CANCELADO ', total: 7000, totalCollected: 2000, createdAt: '2026-04-15T10:30:00' }
    ];
    const bookings: RawBookingSource[] = [
      { id: 'b_cross_cancel', complexId: COMPLEX_A, status: 'cancelado', price: 20000, amount_paid: 5000, date: '2026-04-15' },
      { id: 'b_covered_by_tx', complexId: COMPLEX_A, status: 'confirmado', price: 18000, amount_paid: 18000, date: '2026-04-15' },
      { id: 'b_virtual_partial', complexId: COMPLEX_A, status: 'confirmado', price: 24000, deposit: 6000, date: '2026-04-15', courtName: 'Cancha Central' },
      { id: 'b_virtual_cancelled_status', complexId: COMPLEX_A, status: 'cancelled', price: 20000, deposit: 4000, date: '2026-04-15' },
      { id: 'b_virtual_cancelled_paystatus', complexId: COMPLEX_A, status: 'confirmed', paymentStatus: 'cancelled', price: 20000, deposit: 3500, date: '2026-04-15' },
      { id: 'b_virtual_cancelled_snake', complexId: COMPLEX_A, status: 'confirmed', payment_status: ' cancelado ', price: 20000, deposit: 2500, date: '2026-04-15' },
      { id: 'bk_suffix', complexId: COMPLEX_A, status: 'confirmado', price: 15000, deposit: 5000, start_time: '2026-04-15T18:00:00' },
      { id: 'bk_snake_only', complexId: COMPLEX_A, status: 'confirmado', price: 12000, deposit: 0, start_time: '2026-04-16T20:00:00' },
      { id: 'bk_camel_wins', complexId: COMPLEX_A, status: 'confirmado', price: 12000, deposit: 0, startTime: '2026-04-17T21:00:00', start_time: '2026-04-16T10:00:00' }
    ];

    const uOps = unifyOperations({ targetId: COMPLEX_A, targetIds: [COMPLEX_A], operations: ops, bookings, legacyTransactions: txs });

    const crossOp = uOps.find(o => o.id === 'op_b_cross_cancel')!;
    assert.equal(crossOp.contractualAmount, 5000);
    assert.equal(crossOp.totalCollected, 5000);
    assert.equal(crossOp.amountPending, 0);
    assert.equal(crossOp.originalDoc.contractualAmount, 5000);
    assert.equal(crossOp.originalDoc.amountPending, 0);

    const upperCancelOp = uOps.find(o => o.id === 'op_pay_status_upper')!;
    assert.equal(upperCancelOp.contractualAmount, 4500);
    assert.equal(upperCancelOp.totalCollected, 4500);
    assert.equal(upperCancelOp.amountPending, 0);

    const txCancelled = uOps.find(o => o.id === 'tx_cancelled_es')!;
    assert.equal(txCancelled.contractualAmount, 2000);
    assert.equal(txCancelled.totalCollected, 2000);
    assert.equal(txCancelled.amountPending, 0);
    assert.equal(txCancelled.paymentStatus, 'cancelled');

    assert.equal(uOps.some(o => o.id === 'b_covered_by_tx-booking'), false);
    assert.equal(uOps.filter(o => o.id === 'bk_suffix-booking').length, 1);

    const virtPartial = uOps.find(o => o.id === 'b_virtual_partial-booking')!;
    assert.equal(virtPartial.contractualAmount, 24000);
    assert.equal(virtPartial.totalCollected, 6000);
    assert.equal(virtPartial.amountPending, 18000);
    assert.equal(virtPartial.sourceKind, 'legacy_booking');
    assert.equal(virtPartial.hasExplicitTime, false);
    assert.equal(formatTimeInTimeZone(virtPartial.date, DEFAULT_COMPLEX_TIMEZONE), '12:00');

    // Las tres formas de cancelación (status, paymentStatus, payment_status) anulan deuda sin inventar reembolsos
    for (const [id, deposit] of [
      ['b_virtual_cancelled_status-booking', 4000],
      ['b_virtual_cancelled_paystatus-booking', 3500],
      ['b_virtual_cancelled_snake-booking', 2500]
    ] as const) {
      const virtCancelled = uOps.find(o => o.id === id)!;
      assert.equal(virtCancelled.contractualAmount, deposit);
      assert.equal(virtCancelled.totalCollected, deposit);
      assert.equal(virtCancelled.amountPending, 0);
      assert.equal(virtCancelled.originalDoc.totalRefunded, 0);
    }

    const snakeOp = uOps.find(o => o.id === 'bk_snake_only-booking')!;
    assert.equal(snakeOp.hasValidDate, true);
    assert.equal(snakeOp.hasExplicitTime, true);
    assert.equal(extractCalendarYmdInTimeZone(snakeOp.date, DEFAULT_COMPLEX_TIMEZONE), '2026-04-16');

    const camelOp = uOps.find(o => o.id === 'bk_camel_wins-booking')!;
    assert.equal(extractCalendarYmdInTimeZone(camelOp.date, DEFAULT_COMPLEX_TIMEZONE), '2026-04-17');
  });

  await t.test('Precedencia de fechas, fechas inválidas al final, deduplicación, inmutabilidad y determinismo', () => {
    const rawOps: RawOperationSource[] = deepFreeze([
      {
        id: 'op_paid_at',
        complexId: COMPLEX_A,
        operationType: 'pos_sale',
        contractualAmount: 1000,
        totalCollected: 1000,
        createdAt: '2026-04-10T10:00:00',
        paidAt: '2026-04-18T10:00:00'
      },
      {
        id: 'op_paid_at',
        complexId: COMPLEX_A,
        operationType: 'pos_sale',
        contractualAmount: 9999,
        totalCollected: 9999,
        createdAt: '2026-04-10T10:00:00'
      },
      {
        id: 'op_invalid_date',
        complexId: COMPLEX_A,
        operationType: 'pos_sale',
        contractualAmount: 3000,
        totalCollected: 3000,
        createdAt: 'fecha-rota'
      },
      {
        id: 'op_newer',
        complexId: COMPLEX_A,
        operationType: 'pos_sale',
        contractualAmount: 2000,
        totalCollected: 2000,
        createdAt: '2026-04-16T09:00:00'
      }
    ]);

    const uOps1 = unifyOperations({ targetId: COMPLEX_A, targetIds: [COMPLEX_A], operations: rawOps, bookings: [] });
    const uOps2 = unifyOperations({ targetId: COMPLEX_A, targetIds: [COMPLEX_A], operations: rawOps, bookings: [] });

    assert.deepEqual(uOps1.map(o => o.id), ['op_newer', 'op_paid_at', 'op_invalid_date']);
    assert.equal(uOps1.find(o => o.id === 'op_paid_at')!.contractualAmount, 1000);
    assert.equal(
      extractCalendarYmdInTimeZone(uOps1.find(o => o.id === 'op_paid_at')!.date, DEFAULT_COMPLEX_TIMEZONE),
      '2026-04-10'
    );

    const invalidOp = uOps1.find(o => o.id === 'op_invalid_date')!;
    assert.equal(invalidOp.date, null);
    assert.equal(invalidOp.hasValidDate, false);
    assert.equal(invalidOp.hasExplicitTime, false);

    assert.deepEqual(
      uOps1.map(o => ({ id: o.id, t: o.date?.getTime() ?? null, c: o.contractualAmount })),
      uOps2.map(o => ({ id: o.id, t: o.date?.getTime() ?? null, c: o.contractualAmount }))
    );
  });
});
