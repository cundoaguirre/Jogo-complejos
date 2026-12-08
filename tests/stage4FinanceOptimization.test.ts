import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  fetchBookingById,
  resetBookingsQueryStateForTests,
  type BookingQueryAdapter,
} from '../src/lib/bookings';
import {
  FinanceQueryError,
  fetchFinanceHistoryPage,
  fetchFinancePendingDebts,
  fetchFinanceWindowData,
  fetchMovementsByOperationId,
  fetchOperationById,
  fetchTransactionById,
  getFinanceCacheStats,
  invalidateFinanceCache,
  resetFinanceQueryStateForTests,
  subscribeToFinanceCacheInvalidation,
  type FinanceQueryAdapter,
} from '../src/lib/financeQueries';
import { unifyMovements } from '../src/modules/finance/domain/movements';
import { unifyOperations } from '../src/modules/finance/domain/operations';
import { getPeriodRange } from '../src/modules/finance/domain/period';
import { buildFinanceViewSnapshot } from '../src/modules/finance/domain/summary';
import { FinanceTimelineSection } from '../src/modules/finance/components/FinanceTimelineSection';
import type { FinancePeriod } from '../src/modules/finance/types/finance.types';

type MockTimestamp = {
  _isMockTimestamp: true;
  ms: number;
  seconds: number;
  nanoseconds: number;
  toMillis: () => number;
  toDate: () => Date;
};

function makeTs(isoOrMs: string | number): MockTimestamp {
  const ms = typeof isoOrMs === 'number' ? isoOrMs : Date.parse(isoOrMs);
  return {
    _isMockTimestamp: true,
    ms,
    seconds: Math.floor(ms / 1000),
    nanoseconds: (ms % 1000) * 1_000_000,
    toMillis: () => ms,
    toDate: () => new Date(ms),
  };
}

function isMockTs(val: unknown): val is MockTimestamp {
  return Boolean(val && typeof val === 'object' && typeof (val as any).toMillis === 'function');
}

function compareTypedFirestoreValues(a: unknown, b: unknown): number | null {
  if (isMockTs(a) && isMockTs(b)) {
    return a.toMillis() - b.toMillis();
  }
  if (typeof a === 'number' && typeof b === 'number') {
    return a - b;
  }
  if (typeof a === 'string' && typeof b === 'string') {
    if (a < b) return -1;
    if (a > b) return 1;
    return 0;
  }
  return null;
}

type StoredRecord = { id: string; data: Record<string, any> };

interface RecordedFinanceCall {
  kind: 'getDoc' | 'getDocs' | 'onSnapshot';
  collection: string;
  docId?: string;
  constraints?: Array<{ type: string; args: any[] }>;
  returnedDocs?: number;
}

function createStage4MockAdapters(
  collectionsSeed: {
    operations?: StoredRecord[];
    financial_movements?: StoredRecord[];
    transactions?: StoredRecord[];
    bookings?: StoredRecord[];
  },
  options?: { delayMs?: number }
) {
  const store = new Map<string, Map<string, Record<string, any>>>([
    ['operations', new Map()],
    ['financial_movements', new Map()],
    ['transactions', new Map()],
    ['bookings', new Map()],
  ]);

  for (const [colName, rows] of Object.entries(collectionsSeed)) {
    const colMap = store.get(colName)!;
    for (const row of rows || []) {
      colMap.set(row.id, { ...row.data });
    }
  }

  const calls: RecordedFinanceCall[] = [];
  let injectedError: any = null;
  let injectedErrorOnce: any = null;
  const delayMs = options?.delayMs ?? 0;

  function makeSnap(id: string, data: Record<string, any> | undefined) {
    return {
      id,
      exists: () => data !== undefined,
      data: () => (data !== undefined ? { ...data } : undefined),
    };
  }

  function evalQuery(colName: string, constraints: Array<{ type: string; args: any[] }>) {
    const colMap = store.get(colName) || new Map<string, Record<string, any>>();
    let results: StoredRecord[] = Array.from(colMap.entries()).map(([id, data]) => ({
      id,
      data: { ...data },
    }));

    const wheres = constraints.filter((c) => c.type === 'where');
    const orders = constraints.filter((c) => c.type === 'orderBy');
    const startAfters = constraints.filter((c) => c.type === 'startAfter');
    const limits = constraints.filter((c) => c.type === 'limit');

    for (const w of wheres) {
      const [field, op, value] = w.args;
      results = results.filter((entry) => {
        const fieldVal = entry.data[field];
        if (fieldVal === undefined || fieldVal === null) return false;
        if (op === '==') {
          return fieldVal === value;
        }
        if (op === 'in') {
          return Array.isArray(value) && value.includes(fieldVal);
        }
        const cmp = compareTypedFirestoreValues(fieldVal, value);
        if (cmp === null) return false;
        if (op === '>=') return cmp >= 0;
        if (op === '<=') return cmp <= 0;
        if (op === '>') return cmp > 0;
        if (op === '<') return cmp < 0;
        return false;
      });
    }

    if (orders.length > 0) {
      const [orderField, dir = 'asc'] = orders[0].args;
      results = results.filter(
        (entry) => entry.data[orderField] !== undefined && entry.data[orderField] !== null
      );
      const mult = dir === 'desc' ? -1 : 1;
      results.sort((a, b) => {
        const cmp = compareTypedFirestoreValues(a.data[orderField], b.data[orderField]);
        if (cmp !== null && cmp !== 0) return cmp * mult;
        if (a.id < b.id) return -1 * mult;
        if (a.id > b.id) return 1 * mult;
        return 0;
      });
    }

    if (startAfters.length > 0) {
      const cursorSnap = startAfters[0].args[0];
      const cursorId = String(cursorSnap?.id || '');
      const cursorData = typeof cursorSnap?.data === 'function' ? cursorSnap.data() : undefined;
      if (orders.length > 0 && cursorData) {
        const [orderField, dir = 'asc'] = orders[0].args;
        const mult = dir === 'desc' ? -1 : 1;
        const cVal = cursorData[orderField];
        results = results.filter((entry) => {
          const cmp = compareTypedFirestoreValues(entry.data[orderField], cVal);
          if (cmp === null) return false;
          if (cmp !== 0) return mult < 0 ? cmp < 0 : cmp > 0;
          if (entry.id === cursorId) return false;
          return mult < 0 ? entry.id < cursorId : entry.id > cursorId;
        });
      }
    }

    if (limits.length > 0) {
      const limitCount = Number(limits[0].args[0]);
      results = results.slice(0, limitCount);
    }

    return results;
  }

  const financeAdapter: FinanceQueryAdapter = {
    db: { mockDb: true } as any,
    collection: (_db, name) => ({ kind: 'collection', name }) as any,
    doc: (_db, name, id) => ({ kind: 'doc', name, id }) as any,
    where: (field, op, val) => ({ type: 'where', args: [field, op, val] }) as any,
    orderBy: (field, dir = 'asc') => ({ type: 'orderBy', args: [field, dir] }) as any,
    limit: (n) => ({ type: 'limit', args: [n] }) as any,
    startAfter: (snap) => ({ type: 'startAfter', args: [snap] }) as any,
    query: (colRef: any, ...constraints: any[]) =>
      ({
        kind: 'query',
        colRef,
        constraints,
      }) as any,
    timestampFromMillis: (ms: number) => makeTs(ms),
    getDoc: async (docRef: any) => {
      calls.push({ kind: 'getDoc', collection: docRef.name, docId: docRef.id });
      if (injectedErrorOnce) {
        const err = injectedErrorOnce;
        injectedErrorOnce = null;
        throw err;
      }
      if (injectedError) {
        throw injectedError;
      }
      const colMap = store.get(docRef.name);
      return makeSnap(docRef.id, colMap?.get(docRef.id)) as any;
    },
    getDocs: async (q: any) => {
      const colName = q.colRef?.name || 'unknown';
      const callRecord: RecordedFinanceCall = {
        kind: 'getDocs',
        collection: colName,
        constraints: q.constraints || [],
        returnedDocs: 0,
      };
      calls.push(callRecord);
      if (delayMs > 0) {
        await new Promise((r) => setTimeout(r, delayMs));
      }
      if (injectedErrorOnce) {
        const err = injectedErrorOnce;
        injectedErrorOnce = null;
        throw err;
      }
      if (injectedError) {
        throw injectedError;
      }
      const matched = evalQuery(colName, q.constraints || []);
      callRecord.returnedDocs = matched.length;
      const snaps = matched.map((m) => makeSnap(m.id, m.data));
      return {
        docs: snaps,
        empty: snaps.length === 0,
        size: snaps.length,
        metadata: { fromCache: false },
        forEach: (cb: (s: any) => void) => snaps.forEach(cb),
      } as any;
    },
    onSnapshot: (q: any) => {
      calls.push({
        kind: 'onSnapshot',
        collection: q.colRef?.name || 'unknown',
        constraints: q.constraints || [],
      });
      return () => {};
    },
  };

  const bookingAdapter: BookingQueryAdapter = {
    db: financeAdapter.db,
    collection: financeAdapter.collection,
    doc: financeAdapter.doc,
    where: financeAdapter.where,
    orderBy: financeAdapter.orderBy,
    limit: financeAdapter.limit,
    startAfter: financeAdapter.startAfter,
    query: financeAdapter.query,
    getDoc: financeAdapter.getDoc,
    getDocs: financeAdapter.getDocs,
    onSnapshot: financeAdapter.onSnapshot!,
  };

  return {
    financeAdapter,
    bookingAdapter,
    calls,
    store,
    setInjectedError: (err: any) => {
      injectedError = err;
    },
    setInjectedErrorOnce: (err: any) => {
      injectedErrorOnce = err;
    },
    getAllForComplex: (complexId: string) => {
      const pick = (colName: string) =>
        Array.from(store.get(colName)!.entries())
          .filter(([, d]) => d.complexId === complexId)
          .map(([id, d]) => ({ id, ...d }));
      return {
        operations: pick('operations'),
        financialMovements: pick('financial_movements'),
        legacyTransactions: pick('transactions'),
        bookings: pick('bookings'),
      };
    },
  };
}

test('JOGO ETAPA 4 — Optimización integral de lecturas Firestore en Finanzas', async (t) => {
  await t.test('1. Guardas estructurales: sin suscripciones históricas en Finanzas, App.tsx y PDF acotado + índices compuestos', () => {
    const repoRoot = process.cwd();
    const subsSrc = fs.readFileSync(
      path.join(repoRoot, 'src/modules/finance/hooks/useFinanceSubscriptions.ts'),
      'utf8'
    );
    const appSrc = fs.readFileSync(path.join(repoRoot, 'src/App.tsx'), 'utf8');
    const pdfSrc = fs.readFileSync(path.join(repoRoot, 'src/lib/weeklyReportPdfGenerator.ts'), 'utf8');
    const syncSrc = fs.readFileSync(path.join(repoRoot, 'src/lib/firestoreSync.ts'), 'utf8');
    const indexes = JSON.parse(fs.readFileSync(path.join(repoRoot, 'firestore.indexes.json'), 'utf8'));

    // useFinanceSubscriptions ya no importa ni llama a las 4 suscripciones históricas
    assert.equal(subsSrc.includes('subscribeToOperations'), false);
    assert.equal(subsSrc.includes('subscribeToFinancialMovements'), false);
    assert.equal(subsSrc.includes('subscribeToTransactions'), false);
    assert.equal(subsSrc.includes('subscribeToBookings'), false);
    assert.equal(subsSrc.includes('subscribeToCourts'), true);
    assert.equal(subsSrc.includes('subscribeToVenueProfile'), true);

    // Tras Etapa 8, App.tsx retiró subscribeToBookings y NO pasa activeBookings a FinanceView
    const financeBranchStart = appSrc.indexOf("{activeTab === 'finance'");
    const financeBranchEnd = appSrc.indexOf("{activeTab === 'profile'");
    assert.ok(financeBranchStart >= 0 && financeBranchEnd > financeBranchStart);
    const financeBranchSrc = appSrc.slice(financeBranchStart, financeBranchEnd);
    assert.doesNotMatch(appSrc, /subscribeToBookings\(/);
    assert.equal(financeBranchSrc.includes('bookings={activeBookings}'), false);
    assert.match(appSrc, /<UserDetailModal[\s\S]*?\/>/);

    // weeklyReportPdfGenerator usa fetchFinanceWindowData y no escanea colecciones completas con getDocs(where('complexId', ...))
    assert.equal(pdfSrc.includes('fetchFinanceWindowData'), true);
    assert.equal(pdfSrc.includes('getDocs('), false);

    // firestoreSync + módulos propietarios invalidan caché financiero en mutaciones financieras y de reservas
    const bookingMutSrc = fs.readFileSync(path.join(repoRoot, 'src/lib/bookings/bookingMutations.ts'), 'utf8');
    const financeMutSrc = fs.readFileSync(path.join(repoRoot, 'src/lib/financeQueries/financeMutations.ts'), 'utf8');
    assert.match(bookingMutSrc, /invalidateFinanceCache\(/);
    assert.match(financeMutSrc, /invalidateFinanceCache\(/);
    assert.ok(syncSrc.includes('executeManualFinanceTransactionWithAdapter'));

    // firestore.indexes.json conserva 2 índices de bookings + 4 nuevos de Finanzas
    const findIdx = (col: string, secondField: string, secondOrder: string) =>
      (indexes.indexes || []).some(
        (idx: any) =>
          idx.collectionGroup === col &&
          idx.fields?.[0]?.fieldPath === 'complexId' &&
          idx.fields?.[0]?.order === 'ASCENDING' &&
          idx.fields?.[1]?.fieldPath === secondField &&
          idx.fields?.[1]?.order === secondOrder
      );

    assert.equal(findIdx('bookings', 'date', 'ASCENDING'), true);
    assert.equal(findIdx('bookings', 'date', 'DESCENDING'), true);
    assert.equal(findIdx('operations', 'createdAt', 'DESCENDING'), true);
    assert.equal(findIdx('operations', 'amountPending', 'DESCENDING'), true);
    assert.equal(findIdx('financial_movements', 'effectiveDate', 'DESCENDING'), true);
    assert.equal(findIdx('transactions', 'createdAt', 'DESCENDING'), true);
  });

  await t.test('2. Paridad contable 100% Oracle completo vs ventana acotada en todos los períodos (today, this_week, last_week, this_month, last_month)', async () => {
    resetFinanceQueryStateForTests();
    resetBookingsQueryStateForTests();

    const COMPLEX_A = 'complex_alpha';
    const COMPLEX_B = 'complex_beta';
    const TZ = 'America/Argentina/Buenos_Aires';
    const refNow = new Date('2026-05-15T15:00:00.000-03:00');

    const mock = createStage4MockAdapters({
      operations: [
        // Venta mostrador HOY con Timestamp
        {
          id: 'op_today_pos',
          data: {
            complexId: COMPLEX_A,
            ticketCode: 'M-101',
            operationType: 'pos_sale',
            contractualAmount: 15000,
            totalCollected: 15000,
            amountPending: 0,
            paymentStatus: 'paid',
            createdAt: makeTs('2026-05-15T14:00:00.000-03:00'),
          },
        },
        // Reserva AYER (en this_week / previous de today) con seña parcial ISO string
        {
          id: 'bk_yest-booking',
          data: {
            complexId: COMPLEX_A,
            bookingId: 'bk_yest',
            ticketCode: 'R-102',
            operationType: 'court_booking',
            contractualAmount: 24000,
            totalCollected: 8000,
            amountPending: 16000,
            paymentStatus: 'partial',
            createdAt: '2026-05-14T20:00:00.000-03:00',
          },
        },
        // Reserva cancelada con seña retenida en esta semana
        {
          id: 'bk_ret-booking',
          data: {
            complexId: COMPLEX_A,
            bookingId: 'bk_ret',
            ticketCode: 'R-RET',
            operationType: 'court_booking',
            contractualAmount: 6000,
            totalCollected: 6000,
            retainedAmount: 6000,
            netCollected: 6000,
            amountPending: 0,
            status: 'cancelado',
            paymentStatus: 'cancelled_retained',
            createdAt: makeTs('2026-05-12T18:00:00.000-03:00'),
          },
        },
        // Reserva cancelada con devolución TOTAL en semana pasada
        {
          id: 'bk_ref-booking',
          data: {
            complexId: COMPLEX_A,
            bookingId: 'bk_ref',
            ticketCode: 'R-REF',
            operationType: 'court_booking',
            contractualAmount: 9000,
            totalCollected: 9000,
            totalRefunded: 9000,
            netCollected: 0,
            amountPending: 0,
            status: 'cancelado',
            paymentStatus: 'fully_refunded',
            createdAt: makeTs('2026-05-07T16:00:00.000-03:00'),
          },
        },
        // Compra / Egreso con saldo pendiente en mes pasado (abril 2026)
        {
          id: 'op_apr_exp',
          data: {
            complexId: COMPLEX_A,
            ticketCode: 'G-050',
            operationType: 'purchase',
            isExpense: true,
            contractualAmount: 30000,
            totalCollected: 12000,
            amountPending: 18000,
            paymentStatus: 'partial',
            createdAt: makeTs('2026-04-18T11:00:00.000-03:00'),
          },
        },
        // Registro muy antiguo de febrero 2026 (deuda pendiente) — fuera de las ventanas de mayo/abril
        {
          id: 'op_feb_debt',
          data: {
            complexId: COMPLEX_A,
            ticketCode: 'M-OLD',
            operationType: 'pos_sale',
            contractualAmount: 10000,
            totalCollected: 0,
            amountPending: 10000,
            paymentStatus: 'unpaid',
            createdAt: makeTs('2026-02-10T10:00:00.000-03:00'),
          },
        },
        // Registro de otro complejo (aislamiento estricto)
        {
          id: 'op_beta',
          data: {
            complexId: COMPLEX_B,
            ticketCode: 'B-999',
            operationType: 'pos_sale',
            contractualAmount: 999999,
            totalCollected: 999999,
            amountPending: 50000,
            paymentStatus: 'paid',
            createdAt: makeTs('2026-05-15T14:30:00.000-03:00'),
          },
        },
      ],
      financial_movements: [
        {
          id: 'mov_today_cash',
          data: {
            complexId: COMPLEX_A,
            operationId: 'op_today_pos',
            idempotencyKey: 'k_today_0',
            flow: 'income',
            category: 'sale_collection',
            amount: 9000,
            paymentMethod: 'cash',
            effectiveDate: '2026-05-15T14:00:00.000-03:00',
            paidAt: '2026-05-15T14:00:00.000-03:00',
          },
        },
        {
          id: 'mov_today_transf',
          data: {
            complexId: COMPLEX_A,
            operationId: 'op_today_pos',
            idempotencyKey: 'k_today_1',
            flow: 'income',
            category: 'sale_collection',
            amount: 6000,
            paymentMethod: 'transfer',
            effectiveDate: '2026-05-15T14:00:01.000-03:00',
            paidAt: '2026-05-15T14:00:01.000-03:00',
          },
        },
        {
          id: 'mov_yest_bk',
          data: {
            complexId: COMPLEX_A,
            operationId: 'bk_yest-booking',
            bookingId: 'bk_yest',
            flow: 'income',
            category: 'booking_deposit',
            amount: 8000,
            paymentMethod: 'card',
            effectiveDate: '2026-05-14T20:00:00.000-03:00',
            paidAt: '2026-05-14T20:00:00.000-03:00',
          },
        },
        {
          id: 'mov_ret',
          data: {
            complexId: COMPLEX_A,
            operationId: 'bk_ret-booking',
            bookingId: 'bk_ret',
            flow: 'income',
            category: 'booking_deposit',
            amount: 6000,
            paymentMethod: 'cash',
            effectiveDate: '2026-05-12T18:00:00.000-03:00',
            paidAt: '2026-05-12T18:00:00.000-03:00',
          },
        },
        // Devolución guardada con serverTimestamp() -> Timestamp en Firestore
        {
          id: 'mov_ref_in',
          data: {
            complexId: COMPLEX_A,
            operationId: 'bk_ref-booking',
            bookingId: 'bk_ref',
            flow: 'income',
            category: 'booking_deposit',
            amount: 9000,
            paymentMethod: 'transfer',
            effectiveDate: makeTs('2026-05-07T16:00:00.000-03:00'),
            paidAt: '2026-05-07T16:00:00.000-03:00',
          },
        },
        {
          id: 'mov_ref_out',
          data: {
            complexId: COMPLEX_A,
            operationId: 'bk_ref-booking',
            bookingId: 'bk_ref',
            flow: 'expense',
            category: 'refund',
            amount: 9000,
            paymentMethod: 'transfer',
            effectiveDate: makeTs('2026-05-07T17:00:00.000-03:00'),
            paidAt: '2026-05-07T17:00:00.000-03:00',
          },
        },
        {
          id: 'mov_apr_exp',
          data: {
            complexId: COMPLEX_A,
            operationId: 'op_apr_exp',
            flow: 'expense',
            category: 'inventory_purchase',
            amount: 12000,
            paymentMethod: 'cash',
            effectiveDate: '2026-04-18T11:00:00.000-03:00',
            paidAt: '2026-04-18T11:00:00.000-03:00',
          },
        },
        {
          id: 'mov_beta',
          data: {
            complexId: COMPLEX_B,
            operationId: 'op_beta',
            flow: 'income',
            category: 'sale_collection',
            amount: 999999,
            paymentMethod: 'cash',
            effectiveDate: '2026-05-15T14:30:00.000-03:00',
            paidAt: '2026-05-15T14:30:00.000-03:00',
          },
        },
      ],
      transactions: [
        {
          id: 'tx_legacy_may',
          data: {
            complexId: COMPLEX_A,
            type: 'venta',
            total: 4000,
            paymentStatus: 'partial',
            pendingAmount: 1500,
            paymentMethod: 'cash',
            createdAt: '2026-05-13T12:00:00.000-03:00',
          },
        },
      ],
      bookings: [
        {
          id: 'bk_yest',
          data: {
            complexId: COMPLEX_A,
            date: '2026-05-14',
            courtName: 'Cancha 1',
            status: 'confirmado',
            price: 24000,
            deposit: 8000,
            payment_status: 'partial',
            createdAt: '2026-05-14T20:00:00.000-03:00',
          },
        },
        {
          id: 'bk_legacy_virtual',
          data: {
            complexId: COMPLEX_A,
            date: '2026-05-15',
            courtName: 'Cancha 2',
            status: 'confirmado',
            price: 20000,
            deposit: 5000,
            payment_status: 'partial',
            createdAt: '2026-05-15T11:00:00.000-03:00',
          },
        },
        {
          id: 'bk_beta',
          data: {
            complexId: COMPLEX_B,
            date: '2026-05-15',
            status: 'confirmado',
            price: 99999,
            deposit: 99999,
            payment_status: 'paid',
          },
        },
      ],
    });

    const oracle = mock.getAllForComplex(COMPLEX_A);
    const periods: FinancePeriod[] = ['today', 'this_week', 'last_week', 'this_month', 'last_month'];

    for (const period of periods) {
      resetFinanceQueryStateForTests();
      resetBookingsQueryStateForTests();

      const range = getPeriodRange(period, refNow, TZ);
      const winRes = await fetchFinanceWindowData({
        complexId: COMPLEX_A,
        startMs: range.previous.start.getTime(),
        endMs: range.current.end.getTime(),
        timeZone: TZ,
        adapter: mock.financeAdapter,
        bookingAdapter: mock.bookingAdapter,
      });
      const pendingRes = await fetchFinancePendingDebts(COMPLEX_A, {
        adapter: mock.financeAdapter,
      });

      // Combinar ventana + pendientes (igual que useFinanceData)
      const mergeById = <T extends { id: string }>(...lists: T[][]): T[] => {
        const m = new Map<string, T>();
        lists.flat().forEach((item) => m.set(String(item.id), item));
        return Array.from(m.values());
      };

      const boundedOps = mergeById(winRes.operations, pendingRes.operations);
      const boundedMovs = winRes.financialMovements;
      const boundedTxs = mergeById(winRes.legacyTransactions, pendingRes.legacyTransactions);
      const boundedBookings = mergeById(winRes.bookings, pendingRes.legacyBookings);

      const snapBounded = buildFinanceViewSnapshot({
        targetIds: [COMPLEX_A],
        operations: unifyOperations({
          targetId: COMPLEX_A,
          targetIds: [COMPLEX_A],
          operations: boundedOps,
          bookings: boundedBookings,
          legacyTransactions: boundedTxs,
          temporalContext: TZ,
        }),
        movements: unifyMovements({
          targetId: COMPLEX_A,
          targetIds: [COMPLEX_A],
          financialMovements: boundedMovs,
          operations: boundedOps,
          legacyTransactions: boundedTxs,
          bookings: boundedBookings,
          temporalContext: TZ,
        }),
        rawFinancialMovements: boundedMovs,
        range,
      });

      const snapOracle = buildFinanceViewSnapshot({
        targetIds: [COMPLEX_A],
        operations: unifyOperations({
          targetId: COMPLEX_A,
          targetIds: [COMPLEX_A],
          operations: oracle.operations,
          bookings: oracle.bookings,
          legacyTransactions: oracle.legacyTransactions,
          temporalContext: TZ,
        }),
        movements: unifyMovements({
          targetId: COMPLEX_A,
          targetIds: [COMPLEX_A],
          financialMovements: oracle.financialMovements,
          operations: oracle.operations,
          legacyTransactions: oracle.legacyTransactions,
          bookings: oracle.bookings,
          temporalContext: TZ,
        }),
        rawFinancialMovements: oracle.financialMovements,
        range,
      });

      assert.deepEqual(snapBounded.currentSummary, snapOracle.currentSummary, `currentSummary mismatch in ${period}`);
      assert.deepEqual(snapBounded.previousSummary, snapOracle.previousSummary, `previousSummary mismatch in ${period}`);
      assert.deepEqual(snapBounded.incomeTrend, snapOracle.incomeTrend, `incomeTrend mismatch in ${period}`);
      assert.deepEqual(snapBounded.cashTrend, snapOracle.cashTrend, `cashTrend mismatch in ${period}`);
      assert.deepEqual(snapBounded.cajaBreakdown, snapOracle.cajaBreakdown, `cajaBreakdown mismatch in ${period}`);
      assert.equal(snapBounded.mostradorCount, snapOracle.mostradorCount, `mostradorCount mismatch in ${period}`);
      assert.equal(snapBounded.agendaBookingsCount, snapOracle.agendaBookingsCount, `agendaBookingsCount mismatch in ${period}`);
    }

    // Verificar que ningún getDocs ejecutado omitió filtro de acotación más allá de complexId
    const unscopedCalls = mock.calls.filter(
      (c) =>
        c.kind === 'getDocs' &&
        (c.constraints || []).every((con) => con.args[0] === 'complexId')
    );
    assert.equal(unscopedCalls.length, 0);
    assert.equal(mock.calls.some((c) => c.kind === 'onSnapshot'), false);
  });

  await t.test('3. Deudas pendientes históricas, abonos registrados HOY y prevención de _mov_auto fantasma', async () => {
    resetFinanceQueryStateForTests();
    resetBookingsQueryStateForTests();

    const COMPLEX = 'complex_debt';
    const TZ = 'America/Argentina/Buenos_Aires';
    const refNow = new Date('2026-05-15T16:00:00.000-03:00');
    const todayRange = getPeriodRange('today', refNow, TZ);

    // Operación creada en Febrero 2026 ($20.000 total, $5.000 seña en Febrero, $8.000 cobrados HOY, $7.000 pendiente aún)
    const mock = createStage4MockAdapters({
      operations: [
        {
          id: 'op_feb_partial',
          data: {
            complexId: COMPLEX,
            ticketCode: 'OLD-777',
            operationType: 'pos_sale',
            contractualAmount: 20000,
            totalCollected: 13000,
            amountPending: 7000,
            paymentStatus: 'partial',
            createdAt: makeTs('2026-02-10T10:00:00.000-03:00'),
            paidAt: '2026-05-15T11:00:00.000-03:00',
          },
        },
      ],
      financial_movements: [
        {
          id: 'mov_feb_5000',
          data: {
            complexId: COMPLEX,
            operationId: 'op_feb_partial',
            flow: 'income',
            category: 'sale_collection',
            amount: 5000,
            paymentMethod: 'cash',
            effectiveDate: '2026-02-10T10:00:00.000-03:00',
            paidAt: '2026-02-10T10:00:00.000-03:00',
          },
        },
        {
          id: 'mov_today_8000',
          data: {
            complexId: COMPLEX,
            operationId: 'op_feb_partial',
            flow: 'income',
            category: 'debt_collection',
            amount: 8000,
            paymentMethod: 'transfer',
            effectiveDate: '2026-05-15T11:00:00.000-03:00',
            paidAt: '2026-05-15T11:00:00.000-03:00',
          },
        },
      ],
    });

    const winRes = await fetchFinanceWindowData({
      complexId: COMPLEX,
      startMs: todayRange.previous.start.getTime(),
      endMs: todayRange.current.end.getTime(),
      timeZone: TZ,
      adapter: mock.financeAdapter,
      bookingAdapter: mock.bookingAdapter,
    });
    const pendingRes = await fetchFinancePendingDebts(COMPLEX, {
      adapter: mock.financeAdapter,
    });

    // La operación de febrero viene en pendientes históricos sin contaminar los KPIs de Hoy
    assert.equal(pendingRes.operations.some((o) => o.id === 'op_feb_partial'), true);

    // Hidratación de movimientos de la operación pendiente parcial (igual que useFinanceQueries)
    const movsForPending = await fetchMovementsByOperationId(COMPLEX, 'op_feb_partial', {
      adapter: mock.financeAdapter,
    });
    assert.equal(movsForPending.length, 2);

    const allOps = [...winRes.operations, ...pendingRes.operations];
    const allMovsMap = new Map<string, any>();
    [...winRes.financialMovements, ...movsForPending].forEach((m) => allMovsMap.set(m.id, m));
    const allMovs = Array.from(allMovsMap.values());

    const unifiedMovs = unifyMovements({
      targetId: COMPLEX,
      targetIds: [COMPLEX],
      financialMovements: allMovs,
      operations: allOps,
      temporalContext: TZ,
    });

    // Cero _mov_auto fantasma porque los movimientos reales están presentes
    assert.equal(unifiedMovs.some((m) => m.id.includes('_mov_auto')), false);

    const snap = buildFinanceViewSnapshot({
      targetIds: [COMPLEX],
      operations: unifyOperations({
        targetId: COMPLEX,
        targetIds: [COMPLEX],
        operations: allOps,
        bookings: [],
        temporalContext: TZ,
      }),
      movements: unifiedMovs,
      rawFinancialMovements: allMovs,
      range: todayRange,
    });

    // Ingreso económico de Hoy = $0 (la venta fue en febrero), pero Caja de Hoy = $8.000 cobrados hoy!
    assert.equal(snap.currentSummary.economicIncome, 0);
    assert.equal(snap.currentSummary.cashAvailable, 8000);
    assert.deepEqual(snap.cajaBreakdown.incomes, [{ key: 'transfer', label: 'Transferencia', amount: 8000 }]);
  });

  await t.test('4. Paginación dual-stream por cursor (Timestamp + ISO string): sin duplicados, sin huecos, orden exacto', async () => {
    const COMPLEX = 'complex_pag';
    const TZ = 'America/Argentina/Buenos_Aires';
    const beforeMs = Date.parse('2026-05-10T00:00:00.000Z');

    // 12 movimientos mezclando Timestamp e ISO string en días previos
    const movSeeds: StoredRecord[] = Array.from({ length: 12 }, (_, idx) => {
      const day = 1 + idx; // 01..12 mayo -> 10..12 están >= beforeMs
      const actualMs = Date.parse(`2026-04-${String(day + 10).padStart(2, '0')}T12:00:00.000Z`);
      const useTs = idx % 2 === 0;
      return {
        id: `mov_hist_${String(idx + 1).padStart(2, '0')}`,
        data: {
          complexId: COMPLEX,
          flow: 'income',
          category: 'sale_collection',
          amount: (idx + 1) * 1000,
          effectiveDate: useTs ? makeTs(actualMs) : new Date(actualMs).toISOString(),
          paidAt: new Date(actualMs).toISOString(),
        },
      };
    });

    const mock = createStage4MockAdapters({ financial_movements: movSeeds });

    const page1 = await fetchFinanceHistoryPage({
      complexId: COMPLEX,
      target: 'movements',
      beforeMs,
      pageSize: 5,
      timeZone: TZ,
      adapter: mock.financeAdapter,
    });
    assert.equal(page1.items.length, 5);
    assert.equal(page1.hasMore, true);
    assert.ok(page1.nextCursor);

    const page2 = await fetchFinanceHistoryPage({
      complexId: COMPLEX,
      target: 'movements',
      beforeMs,
      cursor: page1.nextCursor,
      pageSize: 5,
      timeZone: TZ,
      adapter: mock.financeAdapter,
    });
    assert.equal(page2.items.length, 5);
    assert.equal(page2.hasMore, true);
    assert.ok(page2.nextCursor);

    const page3 = await fetchFinanceHistoryPage({
      complexId: COMPLEX,
      target: 'movements',
      beforeMs,
      cursor: page2.nextCursor,
      pageSize: 5,
      timeZone: TZ,
      adapter: mock.financeAdapter,
    });
    assert.equal(page3.items.length, 2);
    assert.equal(page3.hasMore, false);
    assert.equal(page3.nextCursor, null);

    const combinedIds = [...page1.items, ...page2.items, ...page3.items].map((i) => i.id);
    assert.equal(new Set(combinedIds).size, 12);
    assert.deepEqual(combinedIds, [
      'mov_hist_12',
      'mov_hist_11',
      'mov_hist_10',
      'mov_hist_09',
      'mov_hist_08',
      'mov_hist_07',
      'mov_hist_06',
      'mov_hist_05',
      'mov_hist_04',
      'mov_hist_03',
      'mov_hist_02',
      'mov_hist_01',
    ]);

    // Cursor de otro complejo rechazado
    await assert.rejects(
      () =>
        fetchFinanceHistoryPage({
          complexId: 'otro_complejo',
          target: 'movements',
          beforeMs,
          cursor: page1.nextCursor,
          pageSize: 5,
          adapter: mock.financeAdapter,
        }),
      (err: any) => err instanceof FinanceQueryError && err.code === 'complex-mismatch'
    );
  });

  await t.test('5. Lecturas puntuales por ID con aislamiento estricto de sede', async () => {
    const mock = createStage4MockAdapters({
      operations: [
        { id: 'op_a', data: { complexId: 'c_alpha', contractualAmount: 5000 } },
        { id: 'op_b', data: { complexId: 'c_beta', contractualAmount: 9000 } },
      ],
      transactions: [{ id: 'tx_b', data: { complexId: 'c_beta', total: 3000 } }],
      financial_movements: [
        { id: 'm_a1', data: { complexId: 'c_alpha', operationId: 'op_a', amount: 5000 } },
        { id: 'm_b1', data: { complexId: 'c_beta', operationId: 'op_a', amount: 9999 } },
      ],
      bookings: [{ id: 'bk_b', data: { complexId: 'c_beta', date: '2026-05-15' } }],
    });

    const opA = await fetchOperationById('c_alpha', 'op_a', { adapter: mock.financeAdapter });
    assert.equal(opA?.id, 'op_a');

    const movsA = await fetchMovementsByOperationId('c_alpha', 'op_a', { adapter: mock.financeAdapter });
    assert.deepEqual(movsA.map((m) => m.id), ['m_a1']);

    await assert.rejects(
      () => fetchOperationById('c_alpha', 'op_b', { adapter: mock.financeAdapter }),
      (err: any) => err instanceof FinanceQueryError && err.code === 'complex-mismatch'
    );
    await assert.rejects(
      () => fetchTransactionById('c_alpha', 'tx_b', { adapter: mock.financeAdapter }),
      (err: any) => err instanceof FinanceQueryError && err.code === 'complex-mismatch'
    );
    await assert.rejects(
      () => fetchBookingById('c_alpha', 'bk_b', { adapter: mock.bookingAdapter }),
      (err: any) => err?.code === 'complex-mismatch'
    );
  });

  await t.test('6. Caché por cobertura temporal, aislamiento entre sedes, deduplicación en vuelo, invalidación y AbortSignal', async () => {
    resetFinanceQueryStateForTests();
    resetBookingsQueryStateForTests();

    const mock = createStage4MockAdapters(
      {
        operations: [
          {
            id: 'op_m1',
            data: {
              complexId: 'c_alpha',
              contractualAmount: 1000,
              createdAt: makeTs('2026-05-15T12:00:00.000Z'),
            },
          },
        ],
      },
      { delayMs: 15 }
    );

    const monthStart = Date.parse('2026-04-01T00:00:00.000Z');
    const monthEnd = Date.parse('2026-05-31T23:59:59.999Z');
    const todayStart = Date.parse('2026-05-14T00:00:00.000Z');
    const todayEnd = Date.parse('2026-05-15T23:59:59.999Z');

    // Deduplicación de llamadas concurrentes idénticas
    const [r1, r2] = await Promise.all([
      fetchFinanceWindowData({
        complexId: 'c_alpha',
        startMs: monthStart,
        endMs: monthEnd,
        adapter: mock.financeAdapter,
        bookingAdapter: mock.bookingAdapter,
      }),
      fetchFinanceWindowData({
        complexId: 'c_alpha',
        startMs: monthStart,
        endMs: monthEnd,
        adapter: mock.financeAdapter,
        bookingAdapter: mock.bookingAdapter,
      }),
    ]);
    assert.equal(r1.fromCache, false);
    assert.equal(r2.fromCache, false);
    const readsAfterInitial = mock.calls.length;

    // Sub-ventana cubierta ('today' dentro de 'month'): 0 lecturas nuevas
    const subRes = await fetchFinanceWindowData({
      complexId: 'c_alpha',
      startMs: todayStart,
      endMs: todayEnd,
      adapter: mock.financeAdapter,
      bookingAdapter: mock.bookingAdapter,
    });
    assert.equal(subRes.fromCache, true);
    assert.equal(mock.calls.length, readsAfterInitial);

    // Otra sede NO reutiliza caché de c_alpha
    const betaRes = await fetchFinanceWindowData({
      complexId: 'c_beta',
      startMs: todayStart,
      endMs: todayEnd,
      adapter: mock.financeAdapter,
      bookingAdapter: mock.bookingAdapter,
    });
    assert.equal(betaRes.fromCache, false);
    assert.equal(betaRes.operations.length, 0);

    // Invalidación selectiva de c_alpha conserva caché de c_beta y notifica listener
    let notified = 0;
    const unsub = subscribeToFinanceCacheInvalidation('c_alpha', () => {
      notified += 1;
    });
    invalidateFinanceCache('c_alpha');
    unsub();
    assert.equal(notified, 1);
    const stats = getFinanceCacheStats();
    assert.equal(stats.windowKeys.some((k) => k.startsWith('c_alpha::')), false);
    assert.equal(stats.windowKeys.some((k) => k.startsWith('c_beta::')), true);

    // AbortSignal cancela cleanly antes de completar
    const ac = new AbortController();
    const abortedPromise = fetchFinanceWindowData({
      complexId: 'c_alpha',
      startMs: todayStart,
      endMs: todayEnd,
      signal: ac.signal,
      adapter: mock.financeAdapter,
      bookingAdapter: mock.bookingAdapter,
    });
    ac.abort();
    await assert.rejects(() => abortedPromise, (err: any) => err?.name === 'AbortError');
  });

  await t.test('7. Propagación explícita de errores Firestore sin degradar a arreglos vacíos', async () => {
    resetFinanceQueryStateForTests();
    const mock = createStage4MockAdapters({});

    mock.setInjectedErrorOnce({
      code: 'failed-precondition',
      message:
        'The query requires an index. You can create it here: https://console.firebase.google.com/v1/r/project/jogo-prod/firestore/indexes?create_composite=abc123',
    });

    await assert.rejects(
      () =>
        fetchFinancePendingDebts('c_alpha', {
          adapter: mock.financeAdapter,
          forceRefresh: true,
        }),
      (err: any) =>
        err instanceof FinanceQueryError &&
        err.code === 'failed-precondition' &&
        err.isMissingIndex === true &&
        err.indexUrl ===
          'https://console.firebase.google.com/v1/r/project/jogo-prod/firestore/indexes?create_composite=abc123'
    );

    mock.setInjectedErrorOnce({
      code: 'permission-denied',
      message: 'Missing or insufficient permissions.',
    });
    await assert.rejects(
      () =>
        fetchOperationById('c_alpha', 'op_1', {
          adapter: mock.financeAdapter,
        }),
      (err: any) => err instanceof FinanceQueryError && err.code === 'permission-denied'
    );

    mock.setInjectedErrorOnce({
      code: 'unavailable',
      message: 'Service unavailable',
    });
    await assert.rejects(
      () =>
        fetchFinanceHistoryPage({
          complexId: 'c_alpha',
          target: 'operations',
          beforeMs: Date.now(),
          adapter: mock.financeAdapter,
        }),
      (err: any) => err instanceof FinanceQueryError && err.code === 'unavailable'
    );
  });

  await t.test('8. Zonas horarias y límites nocturnos (Argentina UTC-3 vs Madrid UTC+2)', async () => {
    resetFinanceQueryStateForTests();
    resetBookingsQueryStateForTests();

    const refNow = new Date('2026-05-15T22:30:00.000-03:00'); // 15 mayo 22:30 AR = 16 mayo 03:30 ES
    const arRange = getPeriodRange('today', refNow, 'America/Argentina/Buenos_Aires');
    const esRange = getPeriodRange('today', refNow, 'Europe/Madrid');

    const mock = createStage4MockAdapters({
      operations: [
        {
          id: 'op_night',
          data: {
            complexId: 'c_tz',
            contractualAmount: 7500,
            createdAt: makeTs('2026-05-15T22:15:00.000-03:00'),
          },
        },
      ],
    });

    const resAr = await fetchFinanceWindowData({
      complexId: 'c_tz',
      startMs: arRange.previous.start.getTime(),
      endMs: arRange.current.end.getTime(),
      timeZone: 'America/Argentina/Buenos_Aires',
      adapter: mock.financeAdapter,
      bookingAdapter: mock.bookingAdapter,
    });
    assert.equal(resAr.window.startDate, '2026-05-14');
    assert.equal(resAr.window.endDate, '2026-05-15');
    assert.equal(resAr.operations.length, 1);

    const resEs = await fetchFinanceWindowData({
      complexId: 'c_tz',
      startMs: esRange.previous.start.getTime(),
      endMs: esRange.current.end.getTime(),
      timeZone: 'Europe/Madrid',
      adapter: mock.financeAdapter,
      bookingAdapter: mock.bookingAdapter,
    });
    assert.equal(resEs.window.startDate, '2026-05-15');
    assert.equal(resEs.window.endDate, '2026-05-16');
    assert.equal(resEs.operations.length, 1);
  });

  await t.test('9. Render SSR de FinanceTimelineSection: estados de carga, error de índice con Reintentar y Cargar más', () => {
    const baseProps = {
      activeSection: 'movements' as const,
      onChangeSection: () => {},
      movementFilter: 'all' as const,
      onChangeMovementFilter: () => {},
      operationFilter: 'all' as const,
      onChangeOperationFilter: () => {},
      searchQuery: '',
      onChangeSearchQuery: () => {},
      groupedTimelineItems: [],
      onSelectItem: () => {},
    };

    const loadingHtml = renderToStaticMarkup(
      React.createElement(FinanceTimelineSection, {
        ...baseProps,
        isLoading: true,
      })
    );
    assert.match(loadingHtml, /Cargando registros financieros/);
    assert.match(loadingHtml, /bg-\[#FFFFFF\]/);
    assert.match(loadingHtml, /rounded-\[6px\] border-0 outline-none shadow-none/);

    const errHtml = renderToStaticMarkup(
      React.createElement(FinanceTimelineSection, {
        ...baseProps,
        error: new FinanceQueryError('Falta índice compuesto en Firestore.', {
          code: 'missing-index',
          operation: 'fetch_window',
          isMissingIndex: true,
          indexUrl: 'https://console.firebase.google.com/index/test',
        }),
        onRetry: () => {},
      })
    );
    assert.match(errHtml, /Error al cargar Finanzas/);
    assert.match(errHtml, /Crear índice en Firebase/);
    assert.match(errHtml, /https:\/\/console\.firebase\.google\.com\/index\/test/);
    assert.match(errHtml, /Reintentar/);

    const loadMoreHtml = renderToStaticMarkup(
      React.createElement(FinanceTimelineSection, {
        ...baseProps,
        hasMore: true,
        isLoadingMore: false,
        onLoadMore: () => {},
      })
    );
    assert.match(loadMoreHtml, /Cargar más/);

    const loadingMoreHtml = renderToStaticMarkup(
      React.createElement(FinanceTimelineSection, {
        ...baseProps,
        hasMore: true,
        isLoadingMore: true,
        onLoadMore: () => {},
      })
    );
    assert.match(loadingMoreHtml, /Cargando\.\.\./);
  });

  await t.test('10. Medición real de reducción de lecturas: 120 registros históricos (6 meses) vs ventana Hoy + pendientes + página 1', async () => {
    resetFinanceQueryStateForTests();
    resetBookingsQueryStateForTests();

    const COMPLEX = 'complex_scale';
    const TZ = 'America/Argentina/Buenos_Aires';
    const refNow = new Date('2026-05-15T15:00:00.000-03:00');
    const todayRange = getPeriodRange('today', refNow, TZ);

    const ops: StoredRecord[] = [];
    const movs: StoredRecord[] = [];
    const txs: StoredRecord[] = [];
    const bks: StoredRecord[] = [];

    // 40 operaciones históricas cerradas + 50 movimientos históricos + 10 txs legadas + 20 reservas pasadas (120 históricos)
    for (let i = 0; i < 40; i++) {
      const month = 1 + (i % 3); // ene..mar 2026
      const day = 1 + (i % 25);
      const iso = `2026-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}T14:00:00.000-03:00`;
      ops.push({
        id: `op_old_${i}`,
        data: {
          complexId: COMPLEX,
          operationType: 'pos_sale',
          contractualAmount: 5000,
          totalCollected: 5000,
          amountPending: 0,
          paymentStatus: 'paid',
          createdAt: i % 2 === 0 ? makeTs(iso) : iso,
        },
      });
    }
    for (let i = 0; i < 50; i++) {
      const month = 1 + (i % 3);
      const day = 1 + (i % 25);
      const iso = `2026-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}T15:00:00.000-03:00`;
      movs.push({
        id: `mov_old_${i}`,
        data: {
          complexId: COMPLEX,
          operationId: `op_old_${i % 40}`,
          flow: 'income',
          category: 'sale_collection',
          amount: 4000,
          effectiveDate: i % 2 === 0 ? makeTs(iso) : iso,
        },
      });
    }
    for (let i = 0; i < 10; i++) {
      const iso = `2026-02-${String(i + 10).padStart(2, '0')}T12:00:00.000-03:00`;
      txs.push({
        id: `tx_old_${i}`,
        data: {
          complexId: COMPLEX,
          type: 'venta',
          total: 2500,
          paymentStatus: 'paid',
          createdAt: iso,
        },
      });
    }
    for (let i = 0; i < 20; i++) {
      const dateStr = `2026-03-${String(i + 1).padStart(2, '0')}`;
      bks.push({
        id: `bk_old_${i}`,
        data: {
          complexId: COMPLEX,
          date: dateStr,
          status: 'confirmado',
          price: 12000,
          deposit: 12000,
          payment_status: 'paid',
        },
      });
    }

    // 1 deuda pendiente histórica + 2 docs de HOY
    ops.push({
      id: 'op_hist_debt',
      data: {
        complexId: COMPLEX,
        operationType: 'pos_sale',
        contractualAmount: 9000,
        totalCollected: 0,
        amountPending: 9000,
        paymentStatus: 'unpaid',
        createdAt: makeTs('2026-02-01T10:00:00.000-03:00'),
      },
    });
    ops.push({
      id: 'op_today_1',
      data: {
        complexId: COMPLEX,
        operationType: 'pos_sale',
        contractualAmount: 8000,
        totalCollected: 8000,
        amountPending: 0,
        paymentStatus: 'paid',
        createdAt: makeTs('2026-05-15T13:00:00.000-03:00'),
      },
    });
    movs.push({
      id: 'mov_today_1',
      data: {
        complexId: COMPLEX,
        operationId: 'op_today_1',
        flow: 'income',
        category: 'sale_collection',
        amount: 8000,
        effectiveDate: makeTs('2026-05-15T13:00:00.000-03:00'),
      },
    });
    bks.push({
      id: 'bk_today_1',
      data: {
        complexId: COMPLEX,
        date: '2026-05-15',
        status: 'confirmado',
        price: 18000,
        deposit: 18000,
        payment_status: 'paid',
      },
    });

    const totalSeeded = ops.length + movs.length + txs.length + bks.length; // 124
    const mock = createStage4MockAdapters({
      operations: ops,
      financial_movements: movs,
      transactions: txs,
      bookings: bks,
    });

    const win = await fetchFinanceWindowData({
      complexId: COMPLEX,
      startMs: todayRange.previous.start.getTime(),
      endMs: todayRange.current.end.getTime(),
      timeZone: TZ,
      adapter: mock.financeAdapter,
      bookingAdapter: mock.bookingAdapter,
    });
    const pending = await fetchFinancePendingDebts(COMPLEX, {
      adapter: mock.financeAdapter,
    });
    const page1Movs = await fetchFinanceHistoryPage({
      complexId: COMPLEX,
      target: 'movements',
      beforeMs: todayRange.previous.start.getTime(),
      pageSize: 10,
      timeZone: TZ,
      adapter: mock.financeAdapter,
    });

    const docsReadInStage4 = mock.calls
      .filter((c) => c.kind === 'getDocs')
      .reduce((acc, c) => acc + (c.returnedDocs ?? 0), 0);

    // Con la arquitectura acotada, solo se leen docs de ventana + pendientes + 1 página acotada (~15-26 docs vs 124 totales)
    assert.equal(win.operations.map((o) => o.id).includes('op_today_1'), true);
    assert.equal(win.operations.some((o) => o.id.startsWith('op_old_')), false);
    assert.deepEqual(pending.operations.map((o) => o.id), ['op_hist_debt']);
    assert.equal(page1Movs.items.length, 10);
    assert.ok(docsReadInStage4 < totalSeeded * 0.3, `Expected bounded reads < 30% of ${totalSeeded}, got ${docsReadInStage4}`);
    assert.equal(mock.calls.some((c) => c.kind === 'onSnapshot'), false);
  });

  await t.test('11. Paginación: empates exactos de timestamp (__name__ DESC), límite exacto pageSize e ISO no-UTC cerca de beforeMs', async () => {
    const COMPLEX = 'complex_pag_edge';
    const TZ = 'America/Argentina/Buenos_Aires';
    const beforeMs = Date.parse('2026-05-10T03:00:00.000Z'); // 00:00 AR

    // Caso A: 5 docs con EXACTAMENTE el mismo sortMs (mezcla TS + ISO) -> desempate codepoint DESC y hasMore === false al ser exactamente pageSize
    const sameIso = '2026-05-09T23:55:00.000-03:00'; // < beforeMs (02:55Z), pero lex > '2026-05-10T03:00:00.000Z' si no hubiera padding!
    const exactSeeds: StoredRecord[] = [
      { id: 'doc_B', data: { complexId: COMPLEX, flow: 'income', category: 'sale_collection', amount: 100, effectiveDate: makeTs(sameIso) } },
      { id: 'doc_a', data: { complexId: COMPLEX, flow: 'income', category: 'sale_collection', amount: 100, effectiveDate: sameIso } },
      { id: 'doc_C', data: { complexId: COMPLEX, flow: 'income', category: 'sale_collection', amount: 100, effectiveDate: sameIso } },
      { id: 'doc_A', data: { complexId: COMPLEX, flow: 'income', category: 'sale_collection', amount: 100, effectiveDate: makeTs(sameIso) } },
      // Este último tiene offset -03:00 dentro de 24h después de beforeMs para verificar filtrado exacto de sortMs >= beforeMs
      { id: 'doc_after_boundary', data: { complexId: COMPLEX, flow: 'income', category: 'sale_collection', amount: 999, effectiveDate: '2026-05-10T00:05:00.000-03:00' } },
    ];

    const mock = createStage4MockAdapters({ financial_movements: exactSeeds });
    const page1 = await fetchFinanceHistoryPage({
      complexId: COMPLEX,
      target: 'movements',
      beforeMs,
      pageSize: 4,
      timeZone: TZ,
      adapter: mock.financeAdapter,
    });

    // UTF-16 codepoint DESC: 'doc_a' (97) > 'doc_C' (67) > 'doc_B' (66) > 'doc_A' (65)
    assert.deepEqual(page1.items.map((i) => i.id), ['doc_a', 'doc_C', 'doc_B', 'doc_A']);
    assert.equal(page1.items.some((i) => i.id === 'doc_after_boundary'), false);
    assert.equal(page1.hasMore, false);
    assert.equal(page1.nextCursor, null);
  });

  await t.test('12. Cobertura total de invalidación caché en todas las rutas de escritura (fachada + módulos extraídos)', () => {
    const syncSrc = fs.readFileSync(path.join(process.cwd(), 'src/lib/firestoreSync.ts'), 'utf8');
    const bookingMutationsSrc = fs.readFileSync(
      path.join(process.cwd(), 'src/lib/bookings/bookingMutations.ts'),
      'utf8'
    );
    const financeMutationsSrc = fs.readFileSync(
      path.join(process.cwd(), 'src/lib/financeQueries/financeMutations.ts'),
      'utf8'
    );
    const clientMutationsSrc = fs.readFileSync(
      path.join(process.cwd(), 'src/lib/clients/clientMutations.ts'),
      'utf8'
    );
    const clientCacheSrc = fs.readFileSync(
      path.join(process.cwd(), 'src/lib/clients/clientQueryCache.ts'),
      'utf8'
    );

    const expectedDelegations: Array<[string, RegExp, string]> = [
      ['createBookingInFirestore', /createBookingWithAdapter\(/, bookingMutationsSrc],
      ['updateBookingInFirestore', /updateBookingWithAdapter\(/, bookingMutationsSrc],
      ['permanentlyDeleteBookingInFirestore', /permanentlyDeleteBookingWithAdapter\(/, bookingMutationsSrc],
      ['registerBookingPaymentInFirestore', /registerBookingPaymentWithAdapter\(/, bookingMutationsSrc],
      ['cancelBookingWithPolicy', /cancelBookingWithPolicyWithAdapter\(/, bookingMutationsSrc],
      ['saveClientInFirestore', /saveClientWithAdapter\(/, clientMutationsSrc],
      ['executeExpenseOperation', /executeExpenseOperationWithAdapter\(/, financeMutationsSrc],
      ['registerMerchandisePurchaseInFirestore', /registerMerchandisePurchaseWithAdapter\(/, financeMutationsSrc],
      ['settleFiadoTransaction', /settleFiadoTransactionWithAdapter\(/, financeMutationsSrc],
      ['createOperationWithInitialPayment', /createOperationWithInitialPaymentWithAdapter\(/, financeMutationsSrc],
      ['registerOperationPayment', /registerOperationPaymentWithAdapter\(/, financeMutationsSrc],
      ['registerHistoricalDebtPayment', /registerHistoricalDebtPaymentWithAdapter\(/, financeMutationsSrc],
      ['executeManualFinanceTransaction', /executeManualFinanceTransactionWithAdapter\(/, financeMutationsSrc],
      ['cancelOperationWithSettlement', /cancelOperationWithSettlementWithAdapter\(/, financeMutationsSrc],
      ['permanentlyDeleteFinancialRecordInFirestore', /permanentlyDeleteFinancialRecordWithAdapter\(/, financeMutationsSrc],
      ['registerOperationPaymentsBatch', /registerOperationPaymentsBatchWithAdapter\(/, financeMutationsSrc],
      ['settleLegacyOrVirtualDebt', /settleLegacyOrVirtualDebtWithAdapter\(/, financeMutationsSrc],
    ];

    for (const [fnName, delegateRe, targetSrc] of expectedDelegations) {
      const startIdx = syncSrc.indexOf(`function ${fnName}`);
      assert.ok(startIdx >= 0, `No se encontró ${fnName} en firestoreSync.ts`);
      const nextFnMatch = syncSrc.slice(startIdx + 50).search(/\n(?:export\s+(?:async\s+)?)?function\s+[a-zA-Z0-9_]+\s*\(/);
      const body = nextFnMatch >= 0 ? syncSrc.slice(startIdx, startIdx + 50 + nextFnMatch) : syncSrc.slice(startIdx);
      assert.match(body, delegateRe, `${fnName} debe delegar en su módulo propietario`);
      assert.match(targetSrc, /invalidateFinanceCache\(/, `Falta invalidateFinanceCache() para ${fnName}`);
    }
    assert.match(clientCacheSrc, /invalidateFinanceCache\(/, 'Falta invalidateFinanceCache() en clientQueryCache.ts');
  });

  await t.test('13. Guardas de concurrencia en useFinanceQueries/FinanceView y propagación explícita de errores en PDF', () => {
    const repoRoot = process.cwd();
    const hookSrc = fs.readFileSync(path.join(repoRoot, 'src/modules/finance/hooks/useFinanceQueries.ts'), 'utf8');
    const viewSrc = fs.readFileSync(path.join(repoRoot, 'src/modules/finance/components/FinanceView.tsx'), 'utf8');
    const pdfSrc = fs.readFileSync(path.join(repoRoot, 'src/lib/weeklyReportPdfGenerator.ts'), 'utf8');

    // useFinanceQueries: guarda isMountedRef, resetea loadingMore en cambios de contexto/ventana,
    // y no marca IDs como hidratados antes de resolver ni pisa otro complejo/época.
    assert.match(hookSrc, /isMountedRef\.current/);
    assert.match(hookSrc, /setLoadingMore\(false\)/);
    assert.match(hookSrc, /prevComplexIdRef\.current !== activeComplex/);

    // FinanceView: modalRequestSeqRef incrementa antes de la resolución async y en onClose/onDeleted
    const selectIdx = viewSrc.indexOf('const handleSelectTimelineItem');
    const selectBody = viewSrc.slice(selectIdx, selectIdx + 400);
    assert.match(selectBody, /const seq = \+\+modalRequestSeqRef\.current;/);
    assert.ok(
      (viewSrc.match(/modalRequestSeqRef\.current \+= 1;/g) || []).length >= 4,
      'Falta cancelación de secuencia modal en cierres/eliminaciones/edición'
    );

    // weeklyReportPdfGenerator: no traga errores de fetchFinanceWindowData / fetchReportBookingsForPeriod produciendo PDFs en $0
    const pdfCatchIdx = pdfSrc.indexOf("'[ReportPDF] Error fetching bounded report window:'");
    assert.ok(pdfCatchIdx >= 0);
    const catchBlock = pdfSrc.slice(pdfCatchIdx, pdfCatchIdx + 120);
    assert.match(catchBlock, /\bthrow e;/);
  });

  await t.test('14. Expiración de caché por TTL y reintento habilitado tras fallo en lectura puntual', async () => {
    resetFinanceQueryStateForTests();
    const mock = createStage4MockAdapters({
      operations: [
        {
          id: 'op_ttl',
          data: {
            complexId: 'c_ttl',
            contractualAmount: 1500,
            createdAt: makeTs('2026-05-15T12:00:00.000Z'),
          },
        },
      ],
    });

    const startMs = Date.parse('2026-05-15T00:00:00.000Z');
    const endMs = Date.parse('2026-05-15T23:59:59.999Z');

    const first = await fetchFinanceWindowData({
      complexId: 'c_ttl',
      startMs,
      endMs,
      freshnessTtlMs: 20,
      adapter: mock.financeAdapter,
      bookingAdapter: mock.bookingAdapter,
    });
    assert.equal(first.fromCache, false);

    // Expiración tras TTL
    await new Promise((r) => setTimeout(r, 30));
    const afterTtl = await fetchFinanceWindowData({
      complexId: 'c_ttl',
      startMs,
      endMs,
      freshnessTtlMs: 20,
      adapter: mock.financeAdapter,
      bookingAdapter: mock.bookingAdapter,
    });
    assert.equal(afterTtl.fromCache, false);

    // Error transitorio en lectura puntual permite reintento exitoso posterior
    // (forceRefresh: true ejercita el camino de red aunque la ventana previa ya haya hidratado EntityStore)
    mock.setInjectedErrorOnce({ code: 'unavailable', message: 'Network drop' });
    await assert.rejects(
      () => fetchOperationById('c_ttl', 'op_ttl', { adapter: mock.financeAdapter, forceRefresh: true }),
      (err: any) => err instanceof FinanceQueryError && err.code === 'unavailable'
    );
    const recovered = await fetchOperationById('c_ttl', 'op_ttl', { adapter: mock.financeAdapter });
    assert.equal(recovered?.id, 'op_ttl');
  });
});
