import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  parseFinanceDate,
  resolveFinanceDateFromCandidates
} from '../src/modules/finance/domain/dateParsing';
import { unifyOperations } from '../src/modules/finance/domain/operations';
import { unifyMovements } from '../src/modules/finance/domain/movements';
import {
  computeCajaPaymentBreakdown,
  computeComplexFinancialSummary
} from '../src/lib/financialMath';
import type {
  RawBookingSource,
  RawLegacyTransactionSource,
  RawMovementSource,
  RawOperationSource
} from '../src/modules/finance/types/finance.types';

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

test('JOGO SAAS — FINANZAS: PARSEO DE FECHAS Y UNIFICACIÓN CENTRALIZADA', async (t) => {
  await t.test('14 & Fechas inválidas: dateParsing soporta todos los formatos, YYYY-MM-DD a mediodía local y rechaza inválidas sin new Date()', () => {
    // Date
    const d = new Date(2026, 3, 15, 18, 45, 0, 0);
    const parsedDate = parseFinanceDate(d);
    assert.ok(parsedDate);
    assert.equal(parsedDate.hasExplicitTime, true);
    assert.equal(parsedDate.date.getTime(), d.getTime());

    // Firestore Timestamp con toDate()
    const tsObj = { toDate: () => new Date(2026, 3, 15, 19, 10, 0, 0) };
    const parsedTs = parseFinanceDate(tsObj);
    assert.ok(parsedTs);
    assert.equal(parsedTs.hasExplicitTime, true);
    assert.equal(parsedTs.date.getHours(), 19);

    // Objeto con seconds
    const secMs = Date.UTC(2026, 3, 15, 15, 0, 0);
    const parsedSec = parseFinanceDate({ seconds: Math.floor(secMs / 1000) });
    assert.ok(parsedSec);
    assert.equal(parsedSec.hasExplicitTime, true);
    assert.equal(parsedSec.date.getTime(), secMs);

    // ISO con zona horaria
    const parsedIso = parseFinanceDate('2026-04-15T14:30:00-03:00');
    assert.ok(parsedIso);
    assert.equal(parsedIso.hasExplicitTime, true);
    assert.equal(parsedIso.date.toISOString(), '2026-04-15T17:30:00.000Z');

    // YYYY-MM-DD -> mediodía local (12:00:00) y hasExplicitTime = false
    const parsedYmd = parseFinanceDate('2026-04-15');
    assert.ok(parsedYmd);
    assert.equal(parsedYmd.hasExplicitTime, false);
    assert.equal(parsedYmd.date.getFullYear(), 2026);
    assert.equal(parsedYmd.date.getMonth(), 3);
    assert.equal(parsedYmd.date.getDate(), 15);
    assert.equal(parsedYmd.date.getHours(), 12);
    assert.equal(parsedYmd.date.getMinutes(), 0);

    // Fecha calendario imposible (ej. 31 de febrero) -> null
    assert.equal(parseFinanceDate('2026-02-31'), null);
    assert.equal(parseFinanceDate('no-es-fecha'), null);
    assert.equal(parseFinanceDate(''), null);
    assert.equal(parseFinanceDate(null), null);
    assert.equal(parseFinanceDate(undefined), null);

    // Candidatos todos inválidos -> date: null, hasValidDate: false (NUNCA new Date())
    const unresolved = resolveFinanceDateFromCandidates([null, '', 'basura', { toDate: () => new Date('bad') }]);
    assert.equal(unresolved.date, null);
    assert.equal(unresolved.hasValidDate, false);
    assert.equal(unresolved.hasExplicitTime, false);
  });

  await t.test('1 & Docs sin complexId: aislamiento por complejo respeta targetIds y tolerancia histórica !complexId', () => {
    const ops: RawOperationSource[] = [
      { id: 'op_a', complexId: COMPLEX_A, operationType: 'pos_sale', contractualAmount: 5000, totalCollected: 5000, createdAt: '2026-04-15T10:00:00' },
      { id: 'op_a_es', complejoId: COMPLEX_A, operationType: 'pos_sale', contractualAmount: 3000, totalCollected: 3000, createdAt: '2026-04-15T11:00:00' },
      { id: 'op_b', complexId: COMPLEX_B, operationType: 'pos_sale', contractualAmount: 9000, totalCollected: 9000, createdAt: '2026-04-15T12:00:00' },
      { id: 'op_orphan', operationType: 'pos_sale', contractualAmount: 1500, totalCollected: 1500, createdAt: '2026-04-15T13:00:00' }
    ];

    const movs: RawMovementSource[] = [
      { id: 'm_a', complexId: COMPLEX_A, flow: 'income', category: 'sale_collection', amount: 5000, paymentMethod: 'cash', createdAt: '2026-04-15T10:00:00' },
      { id: 'm_b', complejoId: COMPLEX_B, flow: 'income', category: 'sale_collection', amount: 9000, paymentMethod: 'cash', createdAt: '2026-04-15T12:00:00' },
      { id: 'm_orphan', flow: 'income', category: 'sale_collection', amount: 1500, paymentMethod: 'cash', createdAt: '2026-04-15T13:00:00' }
    ];

    const unifiedOps = unifyOperations({ targetId: COMPLEX_A, targetIds: [COMPLEX_A], operations: ops, bookings: [] });
    const unifiedMovs = unifyMovements({ targetId: COMPLEX_A, targetIds: [COMPLEX_A], financialMovements: movs });

    assert.deepEqual(unifiedOps.map(o => o.id), ['op_orphan', 'op_a_es', 'op_a']);
    assert.deepEqual(unifiedMovs.map(m => m.id), ['m_orphan', 'm_a']);
    assert.equal(unifiedOps.some(o => o.id === 'op_b'), false);
    assert.equal(unifiedMovs.some(m => m.id === 'm_b'), false);
  });

  await t.test('2: operaciones directas y alias históricos (total, amount_paid, debt, expense/purchase)', () => {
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

  await t.test('3, 4 & 5: agrupación _pay_\\d+, no agrupación de flujos distintos y conservación de paymentLines (sin string compuesto en dominio)', () => {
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
      // Mismo prefijo base pero flow = expense -> NO debe agruparse con los anteriores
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
      // Pago mixto único con una línea en 0 que debe filtrarse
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

  await t.test('6: generación de _mov_auto y supresión por operationId o ticketCode', () => {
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

  await t.test('7, 8 & 9: transacciones legado deduplicadas, con payments[] fiado y con importes escalares', () => {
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
    const uMovs = unifyMovements({ targetId: COMPLEX_A, targetIds: [COMPLEX_A], financialMovements: [], operations: ops, legacyTransactions: txs });

    // No deben duplicarse tx_migrated_by_legacy_id ni tx_same_id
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

    // En movimientos: tx_with_payments_fiado produce 2 pagos reales (sin fiado), tx_scalar_fiado produce 4000, tx_unpaid_only no produce movimiento
    const movIds = uMovs.map(m => m.id);
    assert.ok(movIds.includes('tx_with_payments_fiado_pay_0'));
    assert.ok(movIds.includes('tx_with_payments_fiado_pay_1'));
    assert.equal(movIds.includes('tx_with_payments_fiado_pay_2'), false);
    assert.ok(movIds.includes('tx_scalar_fiado'));
    assert.equal(movIds.includes('tx_unpaid_only'), false);
    assert.equal(uMovs.find(m => m.id === 'tx_scalar_fiado')!.amount, 4000);
  });

  await t.test('10, 11, 12 & 13: bookings virtuales, _deposit_legacy, cancelación directa/cruzada y exclusión por /transactions', () => {
    const ops: RawOperationSource[] = [
      // Operación aparentemente impaga pero su reserva vinculada está cancelada -> debe anular deuda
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
      }
    ];
    const txs: RawLegacyTransactionSource[] = [
      { id: 'tx_for_b', complexId: COMPLEX_A, bookingId: 'b_covered_by_tx', type: 'venta', total: 18000, createdAt: '2026-04-15T11:00:00' }
    ];
    const bookings: RawBookingSource[] = [
      { id: 'b_cross_cancel', complexId: COMPLEX_A, status: 'cancelado', price: 20000, amount_paid: 5000, date: '2026-04-15' },
      { id: 'b_covered_by_tx', complexId: COMPLEX_A, status: 'confirmado', price: 18000, amount_paid: 18000, date: '2026-04-15' },
      { id: 'b_virtual_partial', complexId: COMPLEX_A, status: 'confirmado', price: 24000, deposit: 6000, date: '2026-04-15', courtName: 'Cancha Central' },
      { id: 'b_virtual_cancelled', complexId: COMPLEX_A, status: 'cancelled', price: 20000, deposit: 4000, date: '2026-04-15' }
    ];

    const uOps = unifyOperations({ targetId: COMPLEX_A, targetIds: [COMPLEX_A], operations: ops, bookings, legacyTransactions: txs });
    const uMovs = unifyMovements({ targetId: COMPLEX_A, targetIds: [COMPLEX_A], financialMovements: [], operations: ops, bookings, legacyTransactions: txs });

    // Cancelación cruzada
    const crossOp = uOps.find(o => o.id === 'op_b_cross_cancel')!;
    assert.equal(crossOp.contractualAmount, 5000);
    assert.equal(crossOp.totalCollected, 5000);
    assert.equal(crossOp.amountPending, 0);
    assert.equal(crossOp.originalDoc.contractualAmount, 5000);
    assert.equal(crossOp.originalDoc.amountPending, 0);

    // Reserva cubierta por /transactions NO genera virtual -booking
    assert.equal(uOps.some(o => o.id === 'b_covered_by_tx-booking'), false);

    // Reserva virtual parcial genera -booking y _deposit_legacy
    const virtPartial = uOps.find(o => o.id === 'b_virtual_partial-booking')!;
    assert.equal(virtPartial.contractualAmount, 24000);
    assert.equal(virtPartial.totalCollected, 6000);
    assert.equal(virtPartial.amountPending, 18000);
    assert.equal(virtPartial.sourceKind, 'legacy_booking');
    assert.equal(virtPartial.hasExplicitTime, false);
    assert.equal(virtPartial.date?.getHours(), 12);

    const depLegacy = uMovs.find(m => m.id === 'b_virtual_partial_deposit_legacy')!;
    assert.equal(depLegacy.amount, 6000);
    assert.equal(depLegacy.paymentMethod, 'Efectivo');
    assert.equal(depLegacy.sourceKind, 'legacy_booking');

    // Reserva virtual cancelada ajusta contractual = paid, pending = 0 y no genera _deposit_legacy
    const virtCancelled = uOps.find(o => o.id === 'b_virtual_cancelled-booking')!;
    assert.equal(virtCancelled.contractualAmount, 4000);
    assert.equal(virtCancelled.totalCollected, 4000);
    assert.equal(virtCancelled.amountPending, 0);
    assert.equal(uMovs.some(m => m.id === 'b_virtual_cancelled_deposit_legacy'), false);
  });

  await t.test('14 (precedencias), 15 (dedupe y orden), fechas inválidas en pipeline, inmutabilidad y determinismo', () => {
    const rawOps: RawOperationSource[] = deepFreeze([
      {
        id: 'op_paid_at',
        complexId: COMPLEX_A,
        operationType: 'pos_sale',
        contractualAmount: 1000,
        totalCollected: 1000,
        createdAt: '2026-04-10T10:00:00',
        paidAt: '2026-04-18T10:00:00' // En operaciones manda createdAt -> 10 abril
      },
      {
        id: 'op_paid_at', // duplicado explícito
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

    const rawMovs: RawMovementSource[] = deepFreeze([
      {
        id: 'mov_paid_precedence',
        complexId: COMPLEX_A,
        flow: 'income',
        category: 'sale_collection',
        amount: 1000,
        paymentMethod: 'cash',
        paidAt: '2026-04-18T10:00:00', // En movimientos manda paidAt -> 18 abril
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

    const uOps1 = unifyOperations({ targetId: COMPLEX_A, targetIds: [COMPLEX_A], operations: rawOps, bookings: [] });
    const uOps2 = unifyOperations({ targetId: COMPLEX_A, targetIds: [COMPLEX_A], operations: rawOps, bookings: [] });
    const uMovs1 = unifyMovements({ targetId: COMPLEX_A, targetIds: [COMPLEX_A], financialMovements: rawMovs });

    // Orden estable: op_newer (16 abr), op_paid_at (10 abr), op_invalid_date (null al final)
    assert.deepEqual(uOps1.map(o => o.id), ['op_newer', 'op_paid_at', 'op_invalid_date']);
    assert.equal(uOps1.find(o => o.id === 'op_paid_at')!.contractualAmount, 1000);
    assert.equal(uOps1.find(o => o.id === 'op_paid_at')!.date?.getDate(), 10);

    // Registro con fecha inválida conservado para diagnóstico y excluible de períodos
    const invalidOp = uOps1.find(o => o.id === 'op_invalid_date')!;
    assert.equal(invalidOp.date, null);
    assert.equal(invalidOp.hasValidDate, false);
    assert.equal(invalidOp.hasExplicitTime, false);

    // Movimientos: precedencia paidAt (18 abr) e inválido al final
    assert.deepEqual(uMovs1.map(m => m.id), ['mov_paid_precedence', 'mov_invalid_date']);
    assert.equal(uMovs1[0].date?.getDate(), 18);
    assert.equal(uMovs1[1].date, null);
    assert.equal(uMovs1[1].hasValidDate, false);

    // Determinismo exacto entre corridas
    assert.deepEqual(
      uOps1.map(o => ({ id: o.id, t: o.date?.getTime() ?? null, c: o.contractualAmount })),
      uOps2.map(o => ({ id: o.id, t: o.date?.getTime() ?? null, c: o.contractualAmount }))
    );
  });

  await t.test('16 & Paridad FinanceView vs PDF: integración exacta con computeComplexFinancialSummary y computeCajaPaymentBreakdown', () => {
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

    // Llamada estilo FinanceView (con clientResolver)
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

    // Llamada estilo Generador PDF (sin clientResolver)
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

    // Paridad exacta entre FinanceView y PDF
    assert.deepEqual(summaryUi, summaryPdf);
    assert.equal(summaryUi.economicIncome, 39000); // 10000 + 4000 + 5000 + 20000
    assert.equal(summaryUi.reservasIncome, 20000);
    assert.equal(summaryUi.mostradorIncome, 19000);
    assert.equal(summaryUi.economicExpense, 3500);
    assert.equal(summaryUi.pendingToCollect, 17000); // 2000 (tx) + 15000 (booking)
    assert.equal(summaryUi.cashInflows, 22000); // 10000 (op_1) + 4000 (_mov_auto) + 3000 (tx) + 5000 (_deposit_legacy)
    assert.equal(summaryUi.cashOutflows, 3500);
    assert.equal(summaryUi.cashAvailable, 18500);

    // Integración con computeCajaPaymentBreakdown sin strings compuestos
    const caja = computeCajaPaymentBreakdown({
      targetComplexIds: [COMPLEX_A],
      periodMovements: uiMovs,
      rawFinancialMovements: financialMovements
    });

    assert.equal(caja.hasMovements, true);
    assert.equal(caja.expensesTotal, 3500);
    assert.deepEqual(caja.incomes, [
      { key: 'cash', label: 'Efectivo', amount: 11000 }, // 6000 (m_1a) + 5000 (_deposit_legacy)
      { key: 'transfer', label: 'Transferencia', amount: 4000 }, // m_1b
      { key: 'card', label: 'Tarjeta', amount: 3000 }, // tx_hist_1 (debit)
      { key: 'mercado_pago', label: 'Mercado Pago', amount: 4000 } // op_auto (_mov_auto)
    ]);
    assert.deepEqual(caja.expenses, [
      { key: 'cash', label: 'Efectivo', amount: 3500 }
    ]);
  });

  await t.test('Documentos duplicados con sufijo -booking sin campo bookingId y normalización startTime / start_time', () => {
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
        id: 'bk_snake_only',
        complexId: COMPLEX_A,
        status: 'confirmado',
        price: 12000,
        deposit: 0,
        start_time: '2026-04-16T20:00:00'
      },
      {
        id: 'bk_camel_wins',
        complexId: COMPLEX_A,
        status: 'confirmado',
        price: 12000,
        deposit: 0,
        startTime: '2026-04-17T21:00:00',
        start_time: '2026-04-16T10:00:00'
      }
    ];

    const uOps = unifyOperations({ targetId: COMPLEX_A, targetIds: [COMPLEX_A], operations: ops, bookings });
    const uMovs = unifyMovements({ targetId: COMPLEX_A, targetIds: [COMPLEX_A], financialMovements: [], operations: ops, bookings });

    assert.equal(uOps.filter(o => o.id === 'bk_suffix-booking').length, 1);
    assert.equal(uMovs.some(m => m.id === 'bk_suffix_deposit_legacy'), false);
    assert.equal(uMovs.some(m => m.id === 'bk_suffix-booking_mov_auto'), true);

    const snakeOp = uOps.find(o => o.id === 'bk_snake_only-booking')!;
    assert.equal(snakeOp.hasValidDate, true);
    assert.equal(snakeOp.hasExplicitTime, true);
    assert.equal(snakeOp.date?.getDate(), 16);

    const camelOp = uOps.find(o => o.id === 'bk_camel_wins-booking')!;
    assert.equal(camelOp.date?.getDate(), 17);
  });
});
