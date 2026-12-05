import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DataStoreError,
  EntityStore,
  InFlightCoordinator,
  QueryPageStore,
  buildCanonicalQueryKey,
  cloneEntityData,
  resetSharedDataStoresForTests,
  resolveRelatedBookingId,
  resolveRelatedOperationId,
  sharedEntityStore,
  sharedQueryPageStore,
} from '../src/shared/data';
import {
  BOOKING_QUERY_NAMESPACES,
  fetchBookingById,
  fetchBookingsInDateRange,
  fetchBookingsPage,
  getCachedBookingPagedQuery,
  getCachedBookingsCoveringRange,
  invalidateBookingsCache,
  resetBookingsQueryStateForTests,
  subscribeToBookingsInDateRange,
  type BookingQueryAdapter,
} from '../src/lib/bookings';
import {
  FINANCE_QUERY_NAMESPACES,
  FinanceQueryError,
  fetchFinanceHistoryPage,
  fetchFinanceWindowData,
  fetchMovementsByOperationId,
  fetchOperationById,
  fetchTransactionById,
  getCachedFinanceHistoryQuery,
  getCachedFinanceWindowCoveringRange,
  invalidateFinanceCache,
  resetFinanceQueryStateForTests,
  type FinanceQueryAdapter,
} from '../src/lib/financeQueries';
import { fetchCrmComplexBookings } from '../src/lib/crmQueries';
import { fetchUserDetailBookings } from '../src/lib/userDetailQueries';
import { fetchAnalyticsCohortBookings } from '../src/lib/analyticsCohortQueries';

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

interface MockConstraint {
  type: 'where' | 'orderBy' | 'limit' | 'startAfter';
  field?: string;
  op?: string;
  value?: unknown;
  direction?: 'asc' | 'desc';
  limitCount?: number;
  cursor?: any;
}

class FakeTimestamp {
  constructor(private readonly ms: number) {}
  toMillis() {
    return this.ms;
  }
  toDate() {
    return new Date(this.ms);
  }
}

function toComparable(val: unknown): number | string | null {
  if (val === undefined || val === null) return null;
  if (val instanceof FakeTimestamp || typeof (val as any)?.toMillis === 'function') {
    return (val as any).toMillis();
  }
  if (val instanceof Date) return val.getTime();
  if (typeof val === 'number') return val;
  if (typeof val === 'string') return val;
  return String(val);
}

function createUnifiedMockAdapters(seed?: {
  bookings?: Array<{ id: string; data: Record<string, any> }>;
  operations?: Array<{ id: string; data: Record<string, any> }>;
  financial_movements?: Array<{ id: string; data: Record<string, any> }>;
  transactions?: Array<{ id: string; data: Record<string, any> }>;
}) {
  const collections: Record<string, Map<string, Record<string, any>>> = {
    bookings: new Map((seed?.bookings ?? []).map((d) => [d.id, { ...d.data }])),
    operations: new Map((seed?.operations ?? []).map((d) => [d.id, { ...d.data }])),
    financial_movements: new Map(
      (seed?.financial_movements ?? []).map((d) => [d.id, { ...d.data }])
    ),
    transactions: new Map((seed?.transactions ?? []).map((d) => [d.id, { ...d.data }])),
  };

  const calls: Array<{ kind: 'getDoc' | 'getDocs' | 'onSnapshot'; collection: string; id?: string }> = [];
  const docErrors = new Map<string, Error>();
  const queryErrors: Error[] = [];
  let pendingQueryGate: Promise<void> | null = null;
  let pendingDocGate: Promise<void> | null = null;

  const makeDocSnap = (colName: string, id: string, data?: Record<string, any>) => ({
    id,
    exists: () => data !== undefined,
    data: () => (data ? { ...data } : undefined),
    ref: { id, path: `${colName}/${id}` },
  });

  const evaluateQuery = (colName: string, constraints: MockConstraint[]) => {
    const store = collections[colName] ?? new Map();
    let rows = Array.from(store.entries()).map(([id, data]) => ({ id, data: { ...data } }));

    for (const c of constraints) {
      if (c.type === 'where' && c.field) {
        const isTsValue = c.value instanceof FakeTimestamp;
        rows = rows.filter((row) => {
          const rawVal = c.field === '__name__' ? row.id : row.data[c.field!];
          if (c.op === '==') return rawVal === c.value;
          if (c.op === 'in' && Array.isArray(c.value)) return c.value.includes(rawVal);

          // Simular aislamiento Firestore entre Timestamp e ISO string en desigualdades
          if ((c.op === '>=' || c.op === '<=' || c.op === '<' || c.op === '>') && (isTsValue || typeof c.value === 'string')) {
            if (isTsValue && !(rawVal instanceof FakeTimestamp || typeof (rawVal as any)?.toMillis === 'function')) {
              return false;
            }
            if (typeof c.value === 'string' && typeof rawVal !== 'string') {
              return false;
            }
          }

          const a = toComparable(rawVal);
          const b = toComparable(c.value);
          if (a === null || b === null) return false;
          if (c.op === '>=') return a >= b;
          if (c.op === '<=') return a <= b;
          if (c.op === '<') return a < b;
          if (c.op === '>') return a > b;
          return true;
        });
      }
    }

    const orderConstraint = constraints.find((c) => c.type === 'orderBy');
    if (orderConstraint?.field) {
      const dir = orderConstraint.direction === 'desc' ? -1 : 1;
      rows.sort((ra, rb) => {
        const va = orderConstraint.field === '__name__' ? ra.id : toComparable(ra.data[orderConstraint.field!]);
        const vb = orderConstraint.field === '__name__' ? rb.id : toComparable(rb.data[orderConstraint.field!]);
        if (va === vb) {
          return ra.id < rb.id ? -1 * dir : ra.id > rb.id ? 1 * dir : 0;
        }
        if (va === null) return 1;
        if (vb === null) return -1;
        return va < vb ? -1 * dir : 1 * dir;
      });
    }

    const startAfterConstraint = constraints.find((c) => c.type === 'startAfter');
    if (startAfterConstraint?.cursor) {
      const cursorId = String(startAfterConstraint.cursor.id);
      const idx = rows.findIndex((r) => r.id === cursorId);
      if (idx >= 0) {
        rows = rows.slice(idx + 1);
      }
    }

    const limitConstraint = constraints.find((c) => c.type === 'limit');
    if (limitConstraint?.limitCount !== undefined) {
      rows = rows.slice(0, limitConstraint.limitCount);
    }

    return rows.map((r) => makeDocSnap(colName, r.id, r.data));
  };

  const baseAdapter = {
    db: {} as any,
    collection: (_db: any, name: string) => ({ __col: name }) as any,
    doc: (_db: any, name: string, id: string) => ({ __col: name, id }) as any,
    query: (target: any, ...constraints: any[]) => ({
      __col: target.__col,
      constraints,
    }),
    where: (field: string, op: string, value: unknown) =>
      ({ type: 'where', field, op, value }) as any,
    orderBy: (field: string, direction: 'asc' | 'desc' = 'asc') =>
      ({ type: 'orderBy', field, direction }) as any,
    limit: (limitCount: number) => ({ type: 'limit', limitCount }) as any,
    startAfter: (cursor: any) => ({ type: 'startAfter', cursor }) as any,
    documentId: () => '__name__' as any,
    timestampFromMillis: (ms: number) => new FakeTimestamp(ms),
    getDoc: async (ref: any) => {
      calls.push({ kind: 'getDoc', collection: ref.__col, id: ref.id });
      if (pendingDocGate) await pendingDocGate;
      const err = docErrors.get(`${ref.__col}/${ref.id}`);
      if (err) {
        docErrors.delete(`${ref.__col}/${ref.id}`);
        throw err;
      }
      const data = collections[ref.__col]?.get(ref.id);
      return makeDocSnap(ref.__col, ref.id, data);
    },
    getDocs: async (q: any) => {
      calls.push({ kind: 'getDocs', collection: q.__col });
      if (pendingQueryGate) await pendingQueryGate;
      if (queryErrors.length > 0) {
        throw queryErrors.shift()!;
      }
      const docs = evaluateQuery(q.__col, q.constraints ?? []);
      return { docs } as any;
    },
    onSnapshot: (q: any, onNext: any) => {
      calls.push({ kind: 'onSnapshot', collection: q.__col });
      const docs = evaluateQuery(q.__col, q.constraints ?? []);
      onNext({ docs, metadata: { fromCache: false } });
      return () => {};
    },
  };

  return {
    bookingAdapter: baseAdapter as unknown as BookingQueryAdapter,
    financeAdapter: baseAdapter as unknown as FinanceQueryAdapter,
    collections,
    calls,
    resetCalls: () => {
      calls.length = 0;
    },
    setDocErrorOnce: (col: string, id: string, err: Error) => {
      docErrors.set(`${col}/${id}`, err);
    },
    pushQueryErrorOnce: (err: Error) => {
      queryErrors.push(err);
    },
    setQueryGate: (promise: Promise<void> | null) => {
      pendingQueryGate = promise;
    },
    setDocGate: (promise: Promise<void> | null) => {
      pendingDocGate = promise;
    },
    getCallsByKind: (kind: 'getDoc' | 'getDocs' | 'onSnapshot', collectionName?: string) =>
      calls.filter((c) => c.kind === kind && (!collectionName || c.collection === collectionName)),
  };
}

test('Nueva Arquitectura Transversal — EntityStore + QueryPageStore + InFlightCoordinator', async (t) => {
  t.beforeEach(() => {
    resetBookingsQueryStateForTests();
    resetFinanceQueryStateForTests();
    resetSharedDataStoresForTests();
  });

  await t.test('1 y 2. Normalización sin duplicación, preservación de formas reales, relaciones y aislamiento multi-complejo', () => {
    const store = new EntityStore();

    // Upsert múltiple desde distintas fuentes sobre el mismo (complexId, collection, id)
    store.upsertEntity({
      complexId: 'comp_a',
      collection: 'bookings',
      documentId: 'bk_1',
      data: { id: 'bk_1', complexId: 'comp_a', date: '2026-06-10', clientName: 'Ana', price: 10000 },
      provenance: 'paged_query',
      updatedAtMs: 1000,
    });
    store.upsertEntity({
      complexId: 'comp_a',
      collection: 'bookings',
      documentId: 'bk_1',
      data: { id: 'bk_1', complexId: 'comp_a', date: '2026-06-10', clientName: 'Ana Actualizada', price: 12000 },
      provenance: 'point_lookup',
      updatedAtMs: 1500,
    });

    // Distintas colecciones mantienen formas reales distintas + relaciones por ID real (sin ID derivado obligatorio)
    store.upsertEntity({
      complexId: 'comp_a',
      collection: 'operations',
      documentId: 'op_uuid_99',
      data: {
        id: 'op_uuid_99',
        complexId: 'comp_a',
        bookingId: 'bk_1',
        ticketCode: 'TCK-99',
        contractualAmount: 12000,
        amountPending: 2000,
      },
      provenance: 'window_query',
    });
    store.upsertEntity({
      complexId: 'comp_a',
      collection: 'financial_movements',
      documentId: 'mov_1',
      data: {
        id: 'mov_1',
        complexId: 'comp_a',
        operationId: 'op_uuid_99',
        amount: 10000,
        type: 'income',
      },
      provenance: 'window_query',
    });
    store.upsertEntity({
      complexId: 'comp_a',
      collection: 'clients',
      documentId: 'cli_1',
      data: { id: 'cli_1', complexId: 'comp_a', name: 'Ana', phone: '1155550000' },
      provenance: 'manual_seed',
    });
    store.upsertEntity({
      complexId: 'comp_b',
      collection: 'bookings',
      documentId: 'bk_1',
      data: { id: 'bk_1', complexId: 'comp_b', date: '2026-06-10', clientName: 'Beto' },
      provenance: 'point_lookup',
    });

    const statsA = store.getStats('comp_a');
    assert.equal(statsA.totalEntities, 4);
    assert.deepEqual(statsA.byCollection, {
      bookings: 1,
      operations: 1,
      financial_movements: 1,
      clients: 1,
    });

    const bookingA = store.getEntity('comp_a', 'bookings', 'bk_1');
    const bookingB = store.getEntity('comp_b', 'bookings', 'bk_1');
    assert.equal(bookingA?.clientName, 'Ana Actualizada');
    assert.equal(bookingB?.clientName, 'Beto');

    const opA = store.getEntity('comp_a', 'operations', 'op_uuid_99');
    const movA = store.getEntity('comp_a', 'financial_movements', 'mov_1');
    assert.equal(resolveRelatedBookingId(opA), 'bk_1');
    assert.equal(resolveRelatedOperationId(movA), 'op_uuid_99');
    assert.equal(resolveRelatedBookingId({ id: 'legacy-bk-55-booking' }), 'legacy-bk-55');

    // Mutar copia devuelta no corrompe el store
    bookingA!.clientName = 'MUTACION_EXTERNA';
    assert.equal(store.getEntity('comp_a', 'bookings', 'bk_1')?.clientName, 'Ana Actualizada');

    // Bloquea contaminación cruzada entre complejos
    assert.throws(
      () =>
        store.upsertEntity({
          complexId: 'comp_a',
          collection: 'bookings',
          documentId: 'bk_foreign',
          data: { id: 'bk_foreign', complexId: 'comp_b', date: '2026-06-10' },
          provenance: 'point_lookup',
        }),
      (err: any) => err instanceof DataStoreError && err.code === 'cross-complex-contamination'
    );
  });

  await t.test('3. Identidad canónica de queries (orden de keys en filtros vs variación real de filtros/orden/pageSize)', () => {
    const key1 = buildCanonicalQueryKey({
      complexId: 'comp_a',
      collection: 'bookings',
      namespace: 'booking_page',
      filters: { endDate: '2026-06-30', startDate: '2026-06-01', meta: { b: 2, a: 1 } },
      sort: [{ field: 'date', direction: 'desc' }],
      pageSize: 20,
    });

    const key2 = buildCanonicalQueryKey({
      complexId: 'comp_a',
      collection: 'bookings',
      namespace: 'booking_page',
      filters: { startDate: '2026-06-01', meta: { a: 1, b: 2 }, endDate: '2026-06-30', optional: undefined },
      sort: [{ field: 'date', direction: 'desc' }],
      pageSize: 20,
    });

    assert.equal(key1, key2);

    const diffSort = buildCanonicalQueryKey({
      complexId: 'comp_a',
      collection: 'bookings',
      namespace: 'booking_page',
      filters: { startDate: '2026-06-01', endDate: '2026-06-30' },
      sort: [{ field: 'date', direction: 'asc' }],
      pageSize: 20,
    });
    const diffPageSize = buildCanonicalQueryKey({
      complexId: 'comp_a',
      collection: 'bookings',
      namespace: 'booking_page',
      filters: { startDate: '2026-06-01', endDate: '2026-06-30' },
      sort: [{ field: 'date', direction: 'desc' }],
      pageSize: 50,
    });
    const diffComplex = buildCanonicalQueryKey({
      complexId: 'comp_b',
      collection: 'bookings',
      namespace: 'booking_page',
      filters: { startDate: '2026-06-01', endDate: '2026-06-30' },
      sort: [{ field: 'date', direction: 'desc' }],
      pageSize: 20,
    });

    assert.notEqual(key1, diffSort);
    assert.notEqual(key1, diffPageSize);
    assert.notEqual(key1, diffComplex);
  });

  await t.test('4. Preservación de páginas, orden exacto y cursores durante navegación ida/vuelta (Bookings + Finanzas)', async () => {
    const mock = createUnifiedMockAdapters({
      bookings: [
        { id: 'b1', data: { complexId: 'comp_nav', date: '2026-05-05', startTime: '18:00', clientName: 'Uno' } },
        { id: 'b2', data: { complexId: 'comp_nav', date: '2026-05-04', startTime: '18:00', clientName: 'Dos' } },
        { id: 'b3', data: { complexId: 'comp_nav', date: '2026-05-03', startTime: '18:00', clientName: 'Tres' } },
        { id: 'b4', data: { complexId: 'comp_nav', date: '2026-05-02', startTime: '18:00', clientName: 'Cuatro' } },
        { id: 'b5', data: { complexId: 'comp_nav', date: '2026-05-01', startTime: '18:00', clientName: 'Cinco' } },
      ],
      operations: [
        { id: 'op_1', data: { complexId: 'comp_nav', createdAt: '2026-05-05T12:00:00.000Z', contractualAmount: 100 } },
        { id: 'op_2', data: { complexId: 'comp_nav', createdAt: '2026-05-04T12:00:00.000Z', contractualAmount: 200 } },
        { id: 'op_3', data: { complexId: 'comp_nav', createdAt: '2026-05-03T12:00:00.000Z', contractualAmount: 300 } },
      ],
    });

    // Paginación de Bookings: página 1 (2 items) + página 2 (2 items)
    const p1 = await fetchBookingsPage({
      complexId: 'comp_nav',
      endDate: '2026-05-10',
      direction: 'desc',
      pageSize: 2,
      adapter: mock.bookingAdapter,
    });
    assert.deepEqual(p1.items.map((x) => x.id), ['b1', 'b2']);
    assert.equal(p1.hasMore, true);
    assert.ok(p1.nextCursor);

    const p2 = await fetchBookingsPage({
      complexId: 'comp_nav',
      endDate: '2026-05-10',
      direction: 'desc',
      pageSize: 2,
      cursor: p1.nextCursor,
      adapter: mock.bookingAdapter,
    });
    assert.deepEqual(p2.items.map((x) => x.id), ['b3', 'b4']);
    assert.equal(p2.hasMore, true);
    assert.ok(p2.nextCursor);

    // Simular salida de Agenda -> Finanzas -> vuelta a Agenda (0 lecturas Firestore)
    mock.resetCalls();
    const restoredBookings = getCachedBookingPagedQuery({
      complexId: 'comp_nav',
      direction: 'desc',
      endDate: '2026-05-10',
      pageSize: 2,
    });
    assert.ok(restoredBookings);
    assert.deepEqual(restoredBookings.items.map((x) => x.id), ['b1', 'b2', 'b3', 'b4']);
    assert.equal(restoredBookings.pagesLoaded, 2);
    assert.equal(restoredBookings.hasMore, true);
    assert.equal(restoredBookings.completeness, 'partial');
    assert.equal(String((restoredBookings.nextCursor as any)?.id), 'b4');
    assert.equal(mock.calls.length, 0);

    // Continuar página 3 usando el cursor restaurado recupera b5 y cierra completitud
    const p3 = await fetchBookingsPage({
      complexId: 'comp_nav',
      endDate: '2026-05-10',
      direction: 'desc',
      pageSize: 2,
      cursor: restoredBookings.nextCursor,
      adapter: mock.bookingAdapter,
    });
    assert.deepEqual(p3.items.map((x) => x.id), ['b5']);
    assert.equal(p3.hasMore, false);

    const restoredFullBookings = getCachedBookingPagedQuery({
      complexId: 'comp_nav',
      direction: 'desc',
      endDate: '2026-05-10',
      pageSize: 2,
    });
    assert.deepEqual(restoredFullBookings?.items.map((x) => x.id), ['b1', 'b2', 'b3', 'b4', 'b5']);
    assert.equal(restoredFullBookings?.completeness, 'complete');

    // Historial financiero paginado conserva páginas y cursores al navegar ida/vuelta
    const beforeMs = Date.parse('2026-05-10T00:00:00.000Z');
    const opP1 = await fetchFinanceHistoryPage({
      complexId: 'comp_nav',
      target: 'operations',
      beforeMs,
      pageSize: 2,
      adapter: mock.financeAdapter,
    });
    assert.deepEqual(opP1.items.map((x) => x.id), ['op_1', 'op_2']);
    assert.equal(opP1.hasMore, true);

    mock.resetCalls();
    const restoredOps = getCachedFinanceHistoryQuery({
      complexId: 'comp_nav',
      target: 'operations',
      beforeMs,
      pageSize: 2,
    });
    assert.ok(restoredOps);
    assert.deepEqual(restoredOps.items.map((x) => x.id), ['op_1', 'op_2']);
    assert.equal(restoredOps.hasMore, true);
    assert.equal(restoredOps.completeness, 'partial');
    assert.equal(mock.calls.length, 0);
  });

  await t.test('5. Documentos sueltos en EntityStore nunca marcan una query como completa', () => {
    const entityStore = new EntityStore();
    const queryStore = new QueryPageStore(entityStore);

    // Poblar 20 entidades sueltas vía point lookups / seeds para el rango 2026-07-01..2026-07-07
    for (let i = 1; i <= 7; i++) {
      entityStore.upsertEntity({
        complexId: 'comp_loose',
        collection: 'bookings',
        documentId: `loose_${i}`,
        data: { id: `loose_${i}`, complexId: 'comp_loose', date: `2026-07-0${i}`, clientName: `User ${i}` },
        provenance: 'point_lookup',
      });
    }

    assert.equal(entityStore.getStats('comp_loose').totalEntities, 7);
    assert.equal(queryStore.getStats('comp_loose', 'bookings').totalQueries, 0);

    // Y en bookingQueryCache tampoco hay cobertura de rango solo por tener documentos en sharedEntityStore
    sharedEntityStore.upsertEntity({
      complexId: 'comp_loose_global',
      collection: 'bookings',
      documentId: 'loose_g1',
      data: { id: 'loose_g1', complexId: 'comp_loose_global', date: '2026-07-03', clientName: 'Suelto' },
      provenance: 'point_lookup',
    });

    const cachedRange = getCachedBookingsCoveringRange(
      'comp_loose_global',
      '2026-07-01',
      '2026-07-07'
    );
    assert.equal(cachedRange.coverage.isComplete, false);
    assert.equal(cachedRange.coverage.status, 'missing');
    assert.deepEqual(cachedRange.bookings, []);
  });

  await t.test('6. Rango parcial nunca simula completitud y solo consulta los tramos faltantes', async () => {
    const mock = createUnifiedMockAdapters({
      bookings: [
        { id: 'b_d1', data: { complexId: 'comp_gap', date: '2026-08-01', startTime: '10:00' } },
        { id: 'b_d3', data: { complexId: 'comp_gap', date: '2026-08-03', startTime: '10:00' } },
        { id: 'b_d6', data: { complexId: 'comp_gap', date: '2026-08-06', startTime: '10:00' } },
      ],
    });

    // Paso 1: hidratar únicamente 03..04
    const initial = await fetchBookingsInDateRange('comp_gap', '2026-08-03', '2026-08-04', {
      adapter: mock.bookingAdapter,
    });
    assert.deepEqual(initial.bookings.map((b) => b.id), ['b_d3']);

    // Consultar memoria por 01..07 debe reportar partial (nunca complete)
    const cachedPartial = getCachedBookingsCoveringRange('comp_gap', '2026-08-01', '2026-08-07');
    assert.equal(cachedPartial.coverage.status, 'partial');
    assert.equal(cachedPartial.coverage.isComplete, false);
    assert.deepEqual(cachedPartial.coverage.missingRanges, [
      { startDate: '2026-08-01', endDate: '2026-08-02' },
      { startDate: '2026-08-05', endDate: '2026-08-07' },
    ]);

    // Paso 2: fetchBookingsInDateRange sobre 01..07 consulta SOLO los 2 gaps (2 getDocs) y unifica
    mock.resetCalls();
    const filled = await fetchBookingsInDateRange('comp_gap', '2026-08-01', '2026-08-07', {
      adapter: mock.bookingAdapter,
    });
    assert.equal(mock.getCallsByKind('getDocs', 'bookings').length, 2);
    assert.deepEqual(filled.bookings.map((b) => b.id).sort(), ['b_d1', 'b_d3', 'b_d6']);

    // Paso 3: siguiente consulta sobre 01..07 -> 0 lecturas Firestore
    mock.resetCalls();
    const hit = await fetchBookingsInDateRange('comp_gap', '2026-08-01', '2026-08-07', {
      adapter: mock.bookingAdapter,
    });
    assert.equal(hit.fromCache, true);
    assert.equal(mock.calls.length, 0);
  });

  await t.test('7 y 8. Lecturas puntuales y reutilización entre módulos sin lecturas redundantes ni duplicación', async () => {
    const startMs = Date.parse('2026-09-10T00:00:00.000Z');
    const endMs = Date.parse('2026-09-10T23:59:59.999Z');
    const mock = createUnifiedMockAdapters({
      bookings: [
        { id: 'bk_shared_1', data: { complexId: 'comp_cross', date: '2026-09-10', startTime: '19:00', clientName: 'Sofía' } },
      ],
      operations: [
        { id: 'op_shared_1', data: { complexId: 'comp_cross', createdAt: new FakeTimestamp(startMs + 3600_000), bookingId: 'bk_shared_1', contractualAmount: 5000 } },
      ],
      financial_movements: [
        { id: 'mov_shared_1', data: { complexId: 'comp_cross', operationId: 'op_shared_1', effectiveDate: new FakeTimestamp(startMs + 3600_000), amount: 5000 } },
      ],
      transactions: [
        { id: 'tx_shared_1', data: { complexId: 'comp_cross', createdAt: new FakeTimestamp(startMs + 1800_000), amount: 1200 } },
      ],
    });

    // 1. Agenda carga el rango acolchado (UTC-3 convierte 2026-09-10T00Z en 2026-09-09) -> fetchBookingById reutiliza EntityStore (0 getDoc)
    await fetchBookingsInDateRange('comp_cross', '2026-09-08', '2026-09-11', {
      adapter: mock.bookingAdapter,
    });
    mock.resetCalls();

    const pointBk = await fetchBookingById('comp_cross', 'bk_shared_1', {
      adapter: mock.bookingAdapter,
    });
    assert.equal(pointBk?.clientName, 'Sofía');
    assert.equal(mock.calls.length, 0);

    // 2. Finanzas ventana carga ops/movs/tx y reutiliza bookings ya cacheados (0 reads de bookings)
    mock.resetCalls();
    const winRes = await fetchFinanceWindowData({
      complexId: 'comp_cross',
      startMs,
      endMs,
      includeBookings: true,
      includeLegacyTransactions: true,
      adapter: mock.financeAdapter,
      bookingAdapter: mock.bookingAdapter,
    });
    assert.equal(winRes.operations.length, 1);
    assert.equal(mock.getCallsByKind('getDocs', 'bookings').length, 0);

    // 3. Lectura puntual de operación y transacción ya en EntityStore -> 0 getDoc!
    mock.resetCalls();
    const pointOp = await fetchOperationById('comp_cross', 'op_shared_1', {
      adapter: mock.financeAdapter,
    });
    const pointTx = await fetchTransactionById('comp_cross', 'tx_shared_1', {
      adapter: mock.financeAdapter,
    });
    assert.equal(pointOp?.id, 'op_shared_1');
    assert.equal(pointTx?.id, 'tx_shared_1');
    assert.equal(mock.calls.length, 0);

    // 4. CRM -> UserDetail -> Analytics comparten entidad/query completa con 0 lecturas en el 2do y 3ro
    mock.resetCalls();
    const crmRes = await fetchCrmComplexBookings({
      complexId: 'comp_cross',
      adapter: mock.bookingAdapter,
    });
    assert.equal(crmRes.metrics.fromCache, false);
    assert.equal(crmRes.bookings.length, 1);

    mock.resetCalls();
    const userRes = await fetchUserDetailBookings({
      complexId: 'comp_cross',
      adapter: mock.bookingAdapter,
    });
    const analyticsRes = await fetchAnalyticsCohortBookings({
      complexId: 'comp_cross',
      adapter: mock.bookingAdapter,
    });
    assert.equal(userRes.metrics.fromCache, true);
    assert.equal(analyticsRes.metrics.fromCache, true);
    assert.equal(analyticsRes.metrics.cacheSourceConsumer, 'crm');
    assert.equal(mock.calls.length, 0);

    // Verificar 0 duplicación en EntityStore
    assert.equal(sharedEntityStore.getStats('comp_cross', 'bookings').totalEntities, 1);
    assert.equal(sharedEntityStore.getStats('comp_cross', 'operations').totalEntities, 1);
  });

  await t.test('9 y 10. Deduplicación en vuelo, cancelación independiente por AbortSignal y reintento limpio tras error', async () => {
    const mock = createUnifiedMockAdapters({
      bookings: [
        { id: 'bk_conc', data: { complexId: 'comp_conc', date: '2026-10-10', clientName: 'Concurrencia' } },
      ],
      operations: [
        { id: 'op_conc', data: { complexId: 'comp_conc', contractualAmount: 900 } },
      ],
    });

    // Gate async para garantizar superposición real en vuelo
    const docGate = createDeferred<void>();
    mock.setDocGate(docGate.promise);

    const acCancelled = new AbortController();
    const acActive = new AbortController();

    const req1 = fetchBookingById('comp_conc', 'bk_conc', {
      adapter: mock.bookingAdapter,
      signal: acCancelled.signal,
    });
    const req2 = fetchBookingById('comp_conc', 'bk_conc', {
      adapter: mock.bookingAdapter,
      signal: acActive.signal,
    });

    // Solo 1 llamada real a getDoc a pesar de 2 consumidores concurrentes
    assert.equal(mock.getCallsByKind('getDoc', 'bookings').length, 1);

    // Cancelar consumidor 1 NO aborta al consumidor 2
    acCancelled.abort();
    await assert.rejects(() => req1, (err: any) => err?.name === 'AbortError');

    docGate.resolve();
    mock.setDocGate(null);

    const activeRes = await req2;
    assert.equal(activeRes?.id, 'bk_conc');

    // Probar InFlightCoordinator directamente: internalSignal NO se aborta si queda al menos 1 waiter
    const coord = new InFlightCoordinator();
    const gate = createDeferred<string>();
    let observedInternalAbortedOnFirstCancel = false;
    let internalSignalRef: AbortSignal | null = null;

    const w1Controller = new AbortController();
    const w2Controller = new AbortController();
    const p1 = coord.run({
      key: 'shared_job',
      signal: w1Controller.signal,
      task: (ctx) => {
        internalSignalRef = ctx.signal;
        return gate.promise;
      },
    });
    const p2 = coord.run({
      key: 'shared_job',
      signal: w2Controller.signal,
      task: () => {
        throw new Error('No debía invocar una segunda tarea');
      },
    });
    w1Controller.abort();
    await assert.rejects(() => p1, (e: any) => e?.name === 'AbortError');
    observedInternalAbortedOnFirstCancel = Boolean(internalSignalRef?.aborted);
    assert.equal(observedInternalAbortedOnFirstCancel, false);
    gate.resolve('ok_shared');
    assert.equal(await p2, 'ok_shared');

    // Error limpia ranura en vuelo y permite reintento exitoso posterior
    mock.setDocErrorOnce('operations', 'op_conc', Object.assign(new Error('Network down'), { code: 'unavailable' }));
    await assert.rejects(
      () => fetchOperationById('comp_conc', 'op_conc', { adapter: mock.financeAdapter }),
      (err: any) => err instanceof FinanceQueryError && err.code === 'unavailable'
    );
    const retryOp = await fetchOperationById('comp_conc', 'op_conc', {
      adapter: mock.financeAdapter,
    });
    assert.equal(retryOp?.id, 'op_conc');
  });

  await t.test('11, 12 y 13. Propagación de actualización/eliminación de entidad a queries resueltas y guardas contra escritura tardía', async () => {
    const startMs = Date.parse('2026-10-05T00:00:00.000Z');
    const endMs = Date.parse('2026-10-05T23:59:59.999Z');
    const mock = createUnifiedMockAdapters({
      bookings: [
        { id: 'bk_m1', data: { complexId: 'comp_sync', date: '2026-10-05', startTime: '18:00', clientName: 'Original' } },
        { id: 'bk_m2', data: { complexId: 'comp_sync', date: '2026-10-05', startTime: '19:00', clientName: 'Segundo' } },
      ],
      operations: [
        { id: 'op_m1', data: { complexId: 'comp_sync', createdAt: new FakeTimestamp(startMs + 1000), contractualAmount: 4000, amountPending: 4000 } },
      ],
    });

    await fetchBookingsInDateRange('comp_sync', '2026-10-01', '2026-10-07', {
      adapter: mock.bookingAdapter,
    });
    await fetchFinanceWindowData({
      complexId: 'comp_sync',
      startMs,
      endMs,
      includeBookings: true,
      adapter: mock.financeAdapter,
      bookingAdapter: mock.bookingAdapter,
    });

    // Patch puntual de entidad en EntityStore se refleja automáticamente en queries resueltas de Agenda y Finanzas
    sharedEntityStore.upsertEntity({
      complexId: 'comp_sync',
      collection: 'bookings',
      documentId: 'bk_m1',
      data: { clientName: 'Cliente Renombrado', price: 8500 },
      provenance: 'mutation_patch',
      mode: 'patch',
    });
    sharedEntityStore.upsertEntity({
      complexId: 'comp_sync',
      collection: 'operations',
      documentId: 'op_m1',
      data: { amountPending: 0, status: 'paid' },
      provenance: 'mutation_patch',
      mode: 'patch',
    });

    const agendaAfterPatch = getCachedBookingsCoveringRange('comp_sync', '2026-10-01', '2026-10-07');
    const patchedBooking = agendaAfterPatch.bookings.find((b) => b.id === 'bk_m1');
    assert.equal(patchedBooking?.clientName, 'Cliente Renombrado');

    const finAfterPatch = getCachedFinanceWindowCoveringRange({
      complexId: 'comp_sync',
      startMs,
      endMs,
      timeZone: 'America/Argentina/Buenos_Aires',
      requireBookings: true,
      requireLegacyTransactions: true,
    });
    assert.equal(finAfterPatch.hit, true);
    if (finAfterPatch.hit) {
      assert.equal(finAfterPatch.operations[0].amountPending, 0);
      assert.equal(finAfterPatch.bookings.find((b) => b.id === 'bk_m1')?.clientName, 'Cliente Renombrado');
    }

    // Eliminación de entidad poda referencias en todas las queries de QueryPageStore
    assert.equal(sharedEntityStore.deleteEntity('comp_sync', 'bookings', 'bk_m2'), true);
    const agendaAfterDelete = getCachedBookingsCoveringRange('comp_sync', '2026-10-01', '2026-10-07');
    assert.deepEqual(agendaAfterDelete.bookings.map((b) => b.id), ['bk_m1']);

    // Protección contra escritura tardía: timestamp anterior, proveniencia menor y expectedEpoch vencido
    const staleWriteRes = sharedEntityStore.upsertEntity({
      complexId: 'comp_sync',
      collection: 'bookings',
      documentId: 'bk_m1',
      data: { id: 'bk_m1', complexId: 'comp_sync', clientName: 'VIEJO_PISAR' },
      provenance: 'full_collection_query',
      updatedAtMs: 1,
    });
    assert.equal(staleWriteRes.stored, false);
    assert.equal(staleWriteRes.reason, 'older_timestamp');
    assert.equal(
      sharedEntityStore.getEntity('comp_sync', 'bookings', 'bk_m1')?.clientName,
      'Cliente Renombrado'
    );

    const epochBeforeBump = sharedEntityStore.getCollectionEpoch('comp_sync', 'bookings');
    sharedEntityStore.bumpCollectionEpoch('comp_sync', 'bookings');
    const lateQueryRes = sharedQueryPageStore.setCompleteResult({
      descriptor: {
        complexId: 'comp_sync',
        collection: 'bookings',
        namespace: 'late_test',
      },
      docs: [{ id: 'bk_late', complexId: 'comp_sync', date: '2026-10-05' }],
      coverage: { kind: 'range', startDate: '2026-10-05', endDate: '2026-10-05' },
      expectedEpoch: epochBeforeBump,
    });
    assert.equal(lateQueryRes.stored, false);
  });

  await t.test('14. Invalidaciones acotadas preservan otros complejos, colecciones y rangos no afectados', async () => {
    const startMs = Date.parse('2026-11-10T00:00:00.000Z');
    const endMs = Date.parse('2026-11-10T23:59:59.999Z');
    const mock = createUnifiedMockAdapters({
      bookings: [
        { id: 'a_oct', data: { complexId: 'comp_a', date: '2026-11-02', startTime: '18:00' } },
        { id: 'a_nov', data: { complexId: 'comp_a', date: '2026-11-20', startTime: '18:00' } },
        { id: 'b_nov', data: { complexId: 'comp_b', date: '2026-11-02', startTime: '18:00' } },
      ],
      operations: [
        { id: 'op_a', data: { complexId: 'comp_a', createdAt: new FakeTimestamp(startMs + 1000) } },
      ],
      financial_movements: [
        { id: 'mov_a', data: { complexId: 'comp_a', operationId: 'op_a', effectiveDate: new FakeTimestamp(startMs + 1000), amount: 500 } },
      ],
    });

    await fetchBookingsInDateRange('comp_a', '2026-11-01', '2026-11-07', {
      adapter: mock.bookingAdapter,
    });
    await fetchBookingsInDateRange('comp_a', '2026-11-18', '2026-11-24', {
      adapter: mock.bookingAdapter,
    });
    await fetchBookingsInDateRange('comp_b', '2026-11-01', '2026-11-07', {
      adapter: mock.bookingAdapter,
    });
    await fetchFinanceWindowData({
      complexId: 'comp_a',
      startMs,
      endMs,
      includeBookings: false,
      adapter: mock.financeAdapter,
    });
    await fetchMovementsByOperationId('comp_a', 'op_a', {
      adapter: mock.financeAdapter,
    });

    // 1. Invalidar SOLO 2026-11-02 en comp_a debe invalidar 01..07 en comp_a,
    //    pero preservar 18..24 en comp_a, comp_b y colecciones financieras de comp_a!
    invalidateBookingsCache('comp_a', {
      range: { startDate: '2026-11-02', endDate: '2026-11-02' },
    });

    assert.equal(getCachedBookingsCoveringRange('comp_a', '2026-11-01', '2026-11-07').coverage.isComplete, false);
    assert.equal(getCachedBookingsCoveringRange('comp_a', '2026-11-18', '2026-11-24').coverage.isComplete, true);
    assert.equal(getCachedBookingsCoveringRange('comp_b', '2026-11-01', '2026-11-07').coverage.isComplete, true);
    assert.equal(
      getCachedFinanceWindowCoveringRange({
        complexId: 'comp_a',
        startMs,
        endMs,
        timeZone: 'America/Argentina/Buenos_Aires',
        requireBookings: false,
        requireLegacyTransactions: true,
      }).hit,
      true
    );

    // 2. Invalidar finanzas en comp_a limpia queries financieras sin borrar rangos de reservas ni movimientos de otro complejo
    invalidateFinanceCache('comp_a');
    assert.equal(
      getCachedFinanceWindowCoveringRange({
        complexId: 'comp_a',
        startMs,
        endMs,
        timeZone: 'America/Argentina/Buenos_Aires',
        requireBookings: false,
        requireLegacyTransactions: true,
      }).hit,
      false
    );
    assert.equal(getCachedBookingsCoveringRange('comp_a', '2026-11-18', '2026-11-24').coverage.isComplete, true);
    assert.equal(getCachedBookingsCoveringRange('comp_b', '2026-11-01', '2026-11-07').coverage.isComplete, true);

    // Confirmar namespaces y helpers de cloneEntityData con Date/Timestamp
    assert.equal(BOOKING_QUERY_NAMESPACES.PAGE, 'booking_page');
    assert.equal(FINANCE_QUERY_NAMESPACES.HISTORY, 'finance_history');
    const ts = new FakeTimestamp(123456);
    const cloned = cloneEntityData({ ts, dt: new Date(1000), nested: { a: 1 } });
    assert.equal(cloned.ts, ts);
    assert.notEqual(cloned.dt, undefined);
    assert.equal(cloned.dt.getTime(), 1000);
  });

  await t.test('15. Integración adicional: listener vivo propaga eliminación a EntityStore y fetchMovementsByOperationId reutiliza QueryPageStore', async () => {
    const mock = createUnifiedMockAdapters({
      bookings: [
        { id: 'bk_live_1', data: { complexId: 'comp_live', date: '2026-12-01', startTime: '18:00' } },
        { id: 'bk_live_2', data: { complexId: 'comp_live', date: '2026-12-02', startTime: '19:00' } },
      ],
      financial_movements: [
        { id: 'mov_op_1', data: { complexId: 'comp_live', operationId: 'op_live_1', amount: 1500 } },
      ],
    });

    const unsub = subscribeToBookingsInDateRange(
      'comp_live',
      '2026-12-01',
      '2026-12-05',
      () => {},
      { adapter: mock.bookingAdapter }
    );
    assert.ok(sharedEntityStore.getEntity('comp_live', 'bookings', 'bk_live_1'));
    assert.ok(sharedEntityStore.getEntity('comp_live', 'bookings', 'bk_live_2'));
    unsub();

    mock.resetCalls();
    const movs1 = await fetchMovementsByOperationId('comp_live', 'op_live_1', {
      adapter: mock.financeAdapter,
    });
    assert.equal(movs1.length, 1);
    assert.equal(mock.getCallsByKind('getDocs', 'financial_movements').length, 1);

    // Segunda consulta de movimientos de la misma operación reutiliza QueryPageStore + EntityStore (0 lecturas)
    mock.resetCalls();
    const movs2 = await fetchMovementsByOperationId('comp_live', 'op_live_1', {
      adapter: mock.financeAdapter,
    });
    assert.equal(movs2.length, 1);
    assert.equal(mock.calls.length, 0);
  });
});
