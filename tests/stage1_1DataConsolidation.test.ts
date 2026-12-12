import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { createRoot, type Root } from 'react-dom/client';
import {
  EntityStore,
  InFlightCoordinator,
  QueryPageStore,
  resetSharedDataStoresForTests,
  sharedEntityStore,
  sharedQueryPageStore,
} from '../src/shared/data';
import {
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
  fetchFinanceHistoryPage,
  fetchFinancePendingDebts,
  fetchFinanceWindowData,
  fetchOperationById,
  getCachedFinanceHistoryQuery,
  getCachedFinanceWindowCoveringRange,
  getCachedPendingDebts,
  invalidateFinanceCache,
  resetFinanceQueryStateForTests,
  storeRetainedFinanceWindow,
  type FinanceQueryAdapter,
} from '../src/lib/financeQueries';
import {
  useAgendaBookings,
  type UseAgendaBookingsParams,
  type UseAgendaBookingsResult,
} from '../src/modules/agenda/hooks/useAgendaBookings';
import {
  useFinanceQueries,
  type UseFinanceQueriesParams,
  type UseFinanceQueriesResult,
} from '../src/modules/finance/hooks/useFinanceQueries';
import {
  normalizeComplexSchedule,
  type NormalizedComplexSchedule,
} from '../src/shared/temporal';

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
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

interface MockConstraint {
  type: 'where' | 'orderBy' | 'limit' | 'startAfter';
  field?: string;
  op?: string;
  value?: unknown;
  direction?: 'asc' | 'desc';
  limitCount?: number;
  cursor?: any;
}

function createStage1_1MockAdapters(seed?: {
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

  const calls: Array<{
    kind: 'getDoc' | 'getDocs' | 'onSnapshot';
    collection: string;
    id?: string;
  }> = [];
  let pendingDocGate: Promise<void> | null = null;
  let pendingQueryGate: Promise<void> | null = null;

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

          if (
            (c.op === '>=' || c.op === '<=' || c.op === '<' || c.op === '>') &&
            (isTsValue || typeof c.value === 'string')
          ) {
            if (
              isTsValue &&
              !(rawVal instanceof FakeTimestamp || typeof (rawVal as any)?.toMillis === 'function')
            ) {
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
        const va =
          orderConstraint.field === '__name__'
            ? ra.id
            : toComparable(ra.data[orderConstraint.field!]);
        const vb =
          orderConstraint.field === '__name__'
            ? rb.id
            : toComparable(rb.data[orderConstraint.field!]);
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
      const data = collections[ref.__col]?.get(ref.id);
      return makeDocSnap(ref.__col, ref.id, data);
    },
    getDocs: async (q: any) => {
      calls.push({ kind: 'getDocs', collection: q.__col });
      if (pendingQueryGate) await pendingQueryGate;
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
    setDocGate: (promise: Promise<void> | null) => {
      pendingDocGate = promise;
    },
    setQueryGate: (promise: Promise<void> | null) => {
      pendingQueryGate = promise;
    },
    getCallsByKind: (kind: 'getDoc' | 'getDocs' | 'onSnapshot', col?: string) =>
      calls.filter((c) => c.kind === kind && (!col || c.collection === col)),
  };
}

function setupMinimalDomForHooks() {
  const prev = {
    IS_REACT_ACT_ENVIRONMENT: (globalThis as any).IS_REACT_ACT_ENVIRONMENT,
    document: (globalThis as any).document,
    window: (globalThis as any).window,
    Node: (globalThis as any).Node,
    Element: (globalThis as any).Element,
    HTMLElement: (globalThis as any).HTMLElement,
  };

  class FakeNode {
    childNodes: any[] = [];
    parentNode: any = null;
    nodeType = 1;
    ownerDocument: any = null;
    appendChild(c: any) {
      c.parentNode = this;
      this.childNodes.push(c);
      return c;
    }
    insertBefore(c: any, ref: any) {
      c.parentNode = this;
      const idx = ref ? this.childNodes.indexOf(ref) : -1;
      if (idx >= 0) this.childNodes.splice(idx, 0, c);
      else this.childNodes.push(c);
      return c;
    }
    removeChild(c: any) {
      const idx = this.childNodes.indexOf(c);
      if (idx >= 0) this.childNodes.splice(idx, 1);
      c.parentNode = null;
      return c;
    }
  }
  class FakeElement extends FakeNode {
    style: Record<string, any> = {};
    tagName: string;
    nodeName: string;
    constructor(tag: string) {
      super();
      this.tagName = tag.toUpperCase();
      this.nodeName = this.tagName;
    }
    addEventListener() {}
    removeEventListener() {}
    setAttribute() {}
    removeAttribute() {}
  }
  class FakeIFrameElement extends FakeElement {}
  class FakeText extends FakeNode {
    nodeType = 3;
    nodeValue: string;
    textContent: string;
    constructor(t: string) {
      super();
      this.nodeValue = t;
      this.textContent = t;
    }
  }

  const win: any = globalThis;
  const doc: any = {
    nodeType: 9,
    defaultView: win,
    activeElement: null,
    body: null,
    documentElement: new FakeElement('html'),
    createElement: (t: string) => Object.assign(new FakeElement(t), { ownerDocument: doc }),
    createElementNS: (_ns: string, t: string) =>
      Object.assign(new FakeElement(t), { ownerDocument: doc }),
    createTextNode: (t: string) => Object.assign(new FakeText(t), { ownerDocument: doc }),
    createComment: (t: string) =>
      Object.assign(new FakeNode(), { nodeType: 8, nodeValue: t, ownerDocument: doc }),
    addEventListener() {},
    removeEventListener() {},
  };
  doc.body = Object.assign(new FakeElement('body'), { ownerDocument: doc });
  doc.documentElement.ownerDocument = doc;
  win.HTMLIFrameElement = FakeIFrameElement;

  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
  (globalThis as any).document = doc;
  (globalThis as any).window = win;
  (globalThis as any).Node = FakeNode;
  (globalThis as any).Element = FakeElement;
  (globalThis as any).HTMLElement = FakeElement;

  return {
    createContainer: () => doc.createElement('div'),
    restore: () => {
      (globalThis as any).IS_REACT_ACT_ENVIRONMENT = prev.IS_REACT_ACT_ENVIRONMENT;
      (globalThis as any).document = prev.document;
      (globalThis as any).window = prev.window;
      (globalThis as any).Node = prev.Node;
      (globalThis as any).Element = prev.Element;
      (globalThis as any).HTMLElement = prev.HTMLElement;
    },
  };
}

async function flushMicrotasks(rounds = 4) {
  for (let i = 0; i < rounds; i++) {
    await new Promise((res) => setTimeout(res, 0));
  }
}

async function mountHookHarness<P, R>(
  useHook: (params: P) => R,
  initialProps: P,
  dom: ReturnType<typeof setupMinimalDomForHooks>
) {
  let latest!: R;
  function Harness({ hookProps }: { hookProps: P }) {
    latest = useHook(hookProps);
    return null;
  }

  const container = dom.createContainer();
  let root: Root = createRoot(container);

  const render = async (props: P) => {
    await (React as any).act(async () => {
      root.render(React.createElement(Harness, { hookProps: props }));
      await flushMicrotasks();
    });
  };

  await render(initialProps);

  return {
    get current() {
      return latest;
    },
    rerender: render,
    runAct: async (fn: () => Promise<void> | void) => {
      await (React as any).act(async () => {
        await fn();
        await flushMicrotasks();
      });
    },
    unmount: async () => {
      await (React as any).act(async () => {
        root.unmount();
        await flushMicrotasks(2);
      });
    },
  };
}

const DEFAULT_TEST_SCHEDULE: NormalizedComplexSchedule = normalizeComplexSchedule({
  openTime: '08:00',
  closeTime: '23:00',
  timeZone: 'America/Argentina/Buenos_Aires',
});

test('ETAPA 1.1 — Consolidación, Fidelidad, Retención, Concurrencia y Navegación Real de Hooks', async (t) => {
  const dom = setupMinimalDomForHooks();

  t.after(() => {
    dom.restore();
  });

  t.beforeEach(() => {
    resetBookingsQueryStateForTests();
    resetFinanceQueryStateForTests();
    resetSharedDataStoresForTests();
  });

  await t.test(
    'B3. Fidelidad explícita (raw vs transformed/partial), patchEntity, upsertMany y guarda contra escritura tardía',
    async () => {
      const store = new EntityStore();

      // 1. Documento raw almacenado no puede ser degradado ni sobrescrito por transformed/partial aunque updatedAtMs sea mayor
      const resRaw = store.upsertEntity({
        complexId: 'c1',
        collection: 'bookings',
        documentId: 'b1',
        data: { id: 'b1', complexId: 'c1', date: '2026-06-15', startTime: '18:00', clientName: 'Raw User', timeZone: 'America/Argentina/Buenos_Aires' },
        provenance: 'point_lookup',
        fidelity: 'raw',
        representation: 'firestore_raw',
        updatedAtMs: 1000,
      });
      assert.equal(resRaw.stored, true);

      const resDowngrade = store.upsertEntity({
        complexId: 'c1',
        collection: 'bookings',
        documentId: 'b1',
        data: { id: 'b1', complexId: 'c1', host_name: 'Mapped User', court_id: 'c1', start_time: '2026-06-15T18:00:00' },
        provenance: 'window_query',
        fidelity: 'transformed',
        representation: 'mapped_match',
        updatedAtMs: 9999,
      });
      assert.equal(resDowngrade.stored, false);
      assert.equal(resDowngrade.reason, 'lower_fidelity');
      assert.equal(store.getEntity('c1', 'bookings', 'b1')?.clientName, 'Raw User');

      // 2. patchEntity preserva fidelidad raw, devuelve not_found si no existe y valida expectedEpoch
      const patchOk = store.patchEntity({
        complexId: 'c1',
        collection: 'bookings',
        documentId: 'b1',
        patch: { clientName: 'Patched Raw' },
        updatedAtMs: 1200,
      });
      assert.equal(patchOk.stored, true);
      const b1Entry = store.getEntityEntry('c1', 'bookings', 'b1', { minFidelity: 'raw' });
      assert.equal(b1Entry?.meta.fidelity, 'raw');
      assert.equal(b1Entry?.data.clientName, 'Patched Raw');
      assert.equal(b1Entry?.data.timeZone, 'America/Argentina/Buenos_Aires');

      const patchMissing = store.patchEntity({
        complexId: 'c1',
        collection: 'bookings',
        documentId: 'missing',
        patch: { clientName: 'Nope' },
      });
      assert.equal(patchMissing.stored, false);
      assert.equal(patchMissing.reason, 'not_found');

      // 3. upsertMany inserta lotes manteniendo política de retención
      const batchRes = store.upsertMany({
        complexId: 'c1',
        collection: 'operations',
        docs: [
          { id: 'op1', complexId: 'c1', contractualAmount: 100 },
          { id: 'op2', complexId: 'c1', contractualAmount: 200 },
        ],
        provenance: 'window_query',
        fidelity: 'raw',
        updatedAtMs: 1500,
      });
      assert.equal(batchRes.length, 2);
      assert.equal(store.getStats('c1', 'operations').totalEntities, 2);

      // 4. Si Finanzas sembró un mapped_match (transformed), fetchBookingById (minFidelity: raw)
      //    NO lo reutiliza: consulta Firestore, obtiene documento crudo y lo promociona a raw.
      const mock = createStage1_1MockAdapters({
        bookings: [
          {
            id: 'bk_mapped_first',
            data: {
              complexId: 'c_fid',
              date: '2026-06-15',
              startTime: '20:00',
              clientName: 'Crudo Real',
              paymentMethod: 'cash',
              timeZone: 'America/Argentina/Buenos_Aires',
            },
          },
        ],
      });

      const startMs = Date.parse('2026-06-15T00:00:00.000Z');
      const endMs = Date.parse('2026-06-15T23:59:59.999Z');
      storeRetainedFinanceWindow({
        complexId: 'c_fid',
        window: {
          startMs,
          endMs,
          startDate: '2026-06-15',
          endDate: '2026-06-15',
          timeZone: 'America/Argentina/Buenos_Aires',
        },
        operations: [],
        financialMovements: [],
        legacyTransactions: [],
        bookings: [
          {
            id: 'bk_mapped_first',
            complexId: 'c_fid',
            host_name: 'Transformado Incompleto',
            court_id: 'court_1',
            start_time: '2026-06-15T20:00:00',
          },
        ],
        includesBookings: true,
        includesLegacyTransactions: false,
        retainedAtMs: Date.now(),
      });

      assert.equal(
        sharedEntityStore.hasEntity('c_fid', 'bookings', 'bk_mapped_first', { minFidelity: 'raw' }),
        false
      );
      assert.equal(
        sharedEntityStore.hasEntity('c_fid', 'bookings', 'bk_mapped_first', { minFidelity: 'transformed' }),
        true
      );

      mock.resetCalls();
      const fetchedRaw = await fetchBookingById('c_fid', 'bk_mapped_first', {
        adapter: mock.bookingAdapter,
      });
      assert.equal(mock.getCallsByKind('getDoc', 'bookings').length, 1);
      assert.equal(fetchedRaw?.clientName, 'Crudo Real');
      assert.equal(
        sharedEntityStore.hasEntity('c_fid', 'bookings', 'bk_mapped_first', { minFidelity: 'raw' }),
        true
      );

      // Segunda lectura puntual sí reutiliza EntityStore (0 getDoc)
      mock.resetCalls();
      const cachedRaw = await fetchBookingById('c_fid', 'bk_mapped_first', {
        adapter: mock.bookingAdapter,
      });
      assert.equal(mock.getCallsByKind('getDoc', 'bookings').length, 0);
      assert.equal(cachedRaw?.clientName, 'Crudo Real');

      // 5. Lectura lenta iniciada ANTES de un patch más nuevo NO pisa el valor patched (guard requestStartedAtMs)
      const gate = createDeferred<void>();
      mock.collections.bookings.set('bk_race', {
        complexId: 'c_fid',
        date: '2026-06-15',
        startTime: '21:00',
        clientName: 'Antes',
      });
      mock.setDocGate(gate.promise);
      const slowReadPromise = fetchBookingById('c_fid', 'bk_race', {
        adapter: mock.bookingAdapter,
      });

      await flushMicrotasks(2);
      // Llega una actualización/patch más nueva en EntityStore mientras la lectura lenta está en vuelo
      sharedEntityStore.upsertEntity({
        complexId: 'c_fid',
        collection: 'bookings',
        documentId: 'bk_race',
        data: {
          id: 'bk_race',
          complexId: 'c_fid',
          date: '2026-06-15',
          startTime: '21:00',
          clientName: 'Valor Más Reciente',
        },
        provenance: 'mutation_patch',
        fidelity: 'raw',
        updatedAtMs: Date.now() + 50,
      });

      gate.resolve();
      mock.setDocGate(null);
      await slowReadPromise;

      assert.equal(
        sharedEntityStore.getEntity('c_fid', 'bookings', 'bk_race')?.clientName,
        'Valor Más Reciente'
      );
    }
  );

  await t.test(
    'B4. Retención con TTL/cap LRU, protección estricta de listeners vivos y detección de integridad rota en QueryPageStore',
    async () => {
      try {
        sharedEntityStore.configureRetentionPolicy({
          maxEntitiesPerScope: 10,
          maxTotalEntities: 20,
          unreferencedMaxAgeMs: 500,
          staleMaxAgeMs: 200,
        });

        const mock = createStage1_1MockAdapters({
          bookings: [
            { id: 'live_pin_1', data: { complexId: 'c_ret', date: '2026-06-15', startTime: '10:00' } },
            { id: 'live_pin_2', data: { complexId: 'c_ret', date: '2026-06-15', startTime: '11:00' } },
            { id: 'page_old_1', data: { complexId: 'c_ret', date: '2026-06-01', startTime: '10:00' } },
            { id: 'page_old_2', data: { complexId: 'c_ret', date: '2026-06-02', startTime: '10:00' } },
          ],
        });

        // Listener vivo fija live_pin_1 y live_pin_2
        const unsub = subscribeToBookingsInDateRange(
          'c_ret',
          '2026-06-14',
          '2026-06-16',
          () => {},
          { adapter: mock.bookingAdapter }
        );

        // Consulta paginada almacena page_old_1 y page_old_2 (referenciados en QueryPageStore)
        const paged = await fetchBookingsPage({
          complexId: 'c_ret',
          endDate: '2026-06-05',
          direction: 'desc',
          pageSize: 2,
          adapter: mock.bookingAdapter,
        });
        assert.equal(paged.items.length, 2);

        // Insertamos 3 point lookups sin referencia de consulta activa
        const orphanCreatedAt = Date.now();
        for (let i = 1; i <= 3; i++) {
          sharedEntityStore.upsertEntity({
            complexId: 'c_ret',
            collection: 'bookings',
            documentId: `orphan_${i}`,
            data: { id: `orphan_${i}`, complexId: 'c_ret', date: '2026-05-01' },
            provenance: 'point_lookup',
            updatedAtMs: orphanCreatedAt + i,
          });
        }

        // Al correr mantenimiento después de unreferencedMaxAgeMs, los huérfanos expiran primero,
        // mientras listeners vivos y entidades referenciadas en QueryPageStore permanecen protegidas!
        sharedEntityStore.runRetentionMaintenance({
          complexId: 'c_ret',
          collection: 'bookings',
          nowMs: orphanCreatedAt + 2000,
        });

        assert.equal(sharedEntityStore.hasEntity('c_ret', 'bookings', 'live_pin_1', { allowStale: true }), true);
        assert.equal(sharedEntityStore.hasEntity('c_ret', 'bookings', 'live_pin_2', { allowStale: true }), true);
        assert.equal(sharedEntityStore.hasEntity('c_ret', 'bookings', 'page_old_1', { allowStale: true }), true);
        assert.equal(sharedEntityStore.hasEntity('c_ret', 'bookings', 'page_old_2', { allowStale: true }), true);
        assert.equal(sharedEntityStore.hasEntity('c_ret', 'bookings', 'orphan_1', { allowStale: true }), false);
        assert.equal(sharedEntityStore.hasEntity('c_ret', 'bookings', 'orphan_2', { allowStale: true }), false);
        assert.equal(sharedEntityStore.hasEntity('c_ret', 'bookings', 'orphan_3', { allowStale: true }), false);

        // Ahora forzamos cap duro bajo (maxEntitiesPerScope = 2) para obligar a evictar entidades referenciadas
        // de la consulta paginada, manteniendo SIEMPRE intactos los pines del listener vivo!
        sharedEntityStore.configureRetentionPolicy({ maxEntitiesPerScope: 2, maxTotalEntities: 4 });
        const maint = sharedEntityStore.runRetentionMaintenance({
          complexId: 'c_ret',
          collection: 'bookings',
        });
        assert.ok(maint.evictedCount >= 2);

        // Pines vivos siguen presentes tras mantenimiento bajo presión de tope duro
        assert.equal(sharedEntityStore.hasEntity('c_ret', 'bookings', 'live_pin_1', { allowStale: true }), true);
        assert.equal(sharedEntityStore.hasEntity('c_ret', 'bookings', 'live_pin_2', { allowStale: true }), true);

        // Al haberse evictado page_old_1/page_old_2, getCachedBookingPagedQuery NUNCA devuelve página incompleta: devuelve null!
        const cachedAfterEvict = getCachedBookingPagedQuery({
          complexId: 'c_ret',
          direction: 'desc',
          endDate: '2026-06-05',
          pageSize: 2,
        });
        assert.equal(cachedAfterEvict, null);

        const qEntry = sharedQueryPageStore
          .listQueries({ complexId: 'c_ret', collection: 'bookings', namespace: 'booking_page' })[0];
        assert.equal(qEntry?.integrityBroken, true);
        assert.equal(qEntry?.completeness, 'stale');

        unsub();
      } finally {
        sharedEntityStore.configureRetentionPolicy({
          maxEntitiesPerScope: 5000,
          maxTotalEntities: 15000,
          unreferencedMaxAgeMs: 10 * 60 * 1000,
          staleMaxAgeMs: 5 * 60 * 1000,
        });
      }
    }
  );

  await t.test(
    'B5. QueryPageStore rechaza appendPage huérfano (Page 2+ sin Page 0), evita duplicar retries de cursor y diferencia delete vs evict',
    async () => {
      const eStore = new EntityStore();
      const qStore = new QueryPageStore(eStore);

      const desc = {
        complexId: 'c_qp',
        collection: 'bookings',
        namespace: 'booking_page',
        filters: { endDate: '2026-06-10' },
        sort: [{ field: 'date', direction: 'desc' as const }],
        pageSize: 2,
      };

      // Página 0
      const p0 = qStore.appendPage({
        descriptor: desc,
        pageIndex: 0,
        docs: [
          { id: 'd1', complexId: 'c_qp', date: '2026-06-10' },
          { id: 'd2', complexId: 'c_qp', date: '2026-06-09' },
        ],
        cursor: { id: 'd2' },
        hasMore: true,
        reset: true,
      });
      assert.equal(p0.stored, true);

      // Reintento de página 1 con mismo cursor previo reemplaza pageIndex 1 sin duplicar
      qStore.appendPage({
        descriptor: desc,
        pageIndex: 1,
        previousCursor: { id: 'd2' },
        docs: [{ id: 'd3', complexId: 'c_qp', date: '2026-06-08' }],
        cursor: { id: 'd3' },
        hasMore: true,
      });
      const retryP1 = qStore.appendPage({
        descriptor: desc,
        pageIndex: 1,
        previousCursor: { id: 'd2' },
        docs: [
          { id: 'd3', complexId: 'c_qp', date: '2026-06-08' },
          { id: 'd4', complexId: 'c_qp', date: '2026-06-07' },
        ],
        cursor: { id: 'd4' },
        hasMore: true,
      });
      assert.equal(retryP1.entry?.pages.length, 2);
      assert.deepEqual(retryP1.entry?.docIds, ['d1', 'd2', 'd3', 'd4']);

      // Eliminación de dominio poda referencia manteniendo query íntegra
      assert.equal(eStore.deleteEntity('c_qp', 'bookings', 'd2'), true);
      const afterDelete = qStore.resolveEntriesStrict(qStore.buildKey(desc), { allowStale: false });
      assert.equal(afterDelete.isIntact, true);
      assert.deepEqual(afterDelete.items.map((x) => x.id), ['d1', 'd3', 'd4']);

      // Evicción de memoria rompe integridad de la query
      assert.equal(eStore.evictEntity('c_qp', 'bookings', 'd3'), true);
      const afterEvict = qStore.resolveEntriesStrict(qStore.buildKey(desc), { allowStale: false });
      assert.equal(afterEvict.isIntact, false);
      assert.deepEqual(afterEvict.missingDocIds, ['d3']);
      assert.equal(qStore.findQuery(desc)?.completeness, 'stale');

      // Intentar guardar página 2+ sobre query con integridad rota o ya evictada NO fabrica Page 0 rota
      const orphanAppend = qStore.appendPage({
        descriptor: desc,
        pageIndex: 2,
        previousCursor: { id: 'd4' },
        docs: [{ id: 'd5', complexId: 'c_qp', date: '2026-06-06' }],
        cursor: null,
        hasMore: false,
      });
      assert.equal(orphanAppend.stored, false);

      qStore.invalidateQueries({ complexId: 'c_qp', collection: 'bookings', mode: 'evict' });
      const orphanAfterTotalEvict = qStore.appendPage({
        descriptor: desc,
        pageIndex: 1,
        previousCursor: { id: 'd2' },
        docs: [{ id: 'd3', complexId: 'c_qp', date: '2026-06-08' }],
        cursor: null,
        hasMore: false,
      });
      assert.equal(orphanAfterTotalEvict.stored, false);
      assert.equal(qStore.findQuery(desc), null);
    }
  );

  await t.test(
    'B6. InFlightCoordinator limpia inmediatamente ranura si TODOS los waiters abortan para no contaminar al siguiente caller',
    async () => {
      const coord = new InFlightCoordinator();
      const firstGate = createDeferred<string>();
      const secondGate = createDeferred<string>();
      let taskRuns = 0;
      let firstInternalAborted = false;

      const c1 = new AbortController();
      const c2 = new AbortController();

      const w1 = coord.run({
        key: 'race_key',
        signal: c1.signal,
        task: (ctx) => {
          taskRuns += 1;
          ctx.signal.addEventListener('abort', () => {
            firstInternalAborted = true;
          });
          return firstGate.promise;
        },
      });
      const w2 = coord.run({
        key: 'race_key',
        signal: c2.signal,
        task: () => {
          throw new Error('No debe lanzar segunda tarea mientras w1 vive');
        },
      });
      assert.equal(taskRuns, 1);

      // Abortan TODOS los waiters actuales antes de que finalice firstGate
      c1.abort();
      c2.abort();
      await assert.rejects(() => w1, (e: any) => e?.name === 'AbortError');
      await assert.rejects(() => w2, (e: any) => e?.name === 'AbortError');
      assert.equal(firstInternalAborted, true);
      assert.equal(coord.getActiveCount(), 0);

      // Nuevo caller SIN abortar llega mientras firstGate todavía está pendiente -> inicia ejecución limpia y resuelve bien!
      const w3 = coord.run({
        key: 'race_key',
        task: () => {
          taskRuns += 1;
          return secondGate.promise;
        },
      });
      assert.equal(taskRuns, 2);

      // Si firstGate resuelve después tarde, no corrompe el vuelo de w3
      firstGate.resolve('late_aborted_result');
      secondGate.resolve('fresh_clean_result');
      assert.equal(await w3, 'fresh_clean_result');
      assert.equal(coord.getActiveCount(), 0);
    }
  );

  await t.test(
    'B7 Escenario A + D + E. Hook real useAgendaBookings: paginación, desmontaje/re-montaje (0 getDocs), invalidación acotada y cambio A -> B -> A',
    async () => {
      const fixedNowMs = Date.parse('2026-06-15T15:00:00.000Z'); // Lunes 2026-06-15
      // En Buenos Aires, today = 2026-06-15 -> historyUpperEnd = 2026-06-07, futureLowerStart = 2026-07-16
      const mock = createStage1_1MockAdapters({
        bookings: [
          { id: 'a_live_1', data: { complexId: 'comp_a', date: '2026-06-15', startTime: '18:00', clientName: 'Live A1' } },
          { id: 'a_past_1', data: { complexId: 'comp_a', date: '2026-06-06', startTime: '18:00', clientName: 'Past 1' } },
          { id: 'a_past_2', data: { complexId: 'comp_a', date: '2026-06-05', startTime: '18:00', clientName: 'Past 2' } },
          { id: 'a_past_3', data: { complexId: 'comp_a', date: '2026-06-04', startTime: '18:00', clientName: 'Past 3' } },
          { id: 'a_past_4', data: { complexId: 'comp_a', date: '2026-06-03', startTime: '18:00', clientName: 'Past 4' } },
          { id: 'a_past_5', data: { complexId: 'comp_a', date: '2026-06-02', startTime: '18:00', clientName: 'Past 5' } },
          { id: 'a_fut_1', data: { complexId: 'comp_a', date: '2026-07-20', startTime: '19:00', clientName: 'Fut 1' } },
          { id: 'b_live_1', data: { complexId: 'comp_b', date: '2026-06-15', startTime: '20:00', clientName: 'Live B1' } },
          { id: 'b_past_1', data: { complexId: 'comp_b', date: '2026-06-01', startTime: '17:00', clientName: 'Past B1' } },
        ],
      });

      const basePropsA: UseAgendaBookingsParams = {
        complexId: 'comp_a',
        selectedDateStr: '2026-06-15',
        schedule: DEFAULT_TEST_SCHEDULE,
        nowMs: fixedNowMs,
        isListVisible: true,
        listPageSize: 2,
        adapter: mock.bookingAdapter,
      };

      const h1 = await mountHookHarness<UseAgendaBookingsParams, UseAgendaBookingsResult>(
        useAgendaBookings,
        basePropsA,
        dom
      );

      // Carga inicial: live + página 0 past (2 items) + página 0 future (1 item)
      assert.equal(h1.current.hasMorePast, true);
      assert.equal(h1.current.hasMoreFuture, false);
      assert.ok(h1.current.listBookings.some((b) => b.id === 'a_past_1'));
      assert.ok(h1.current.listBookings.some((b) => b.id === 'a_past_2'));

      // Paginar página 1 pasada
      await h1.runAct(async () => {
        await h1.current.loadMorePastBookings();
      });
      assert.ok(h1.current.listBookings.some((b) => b.id === 'a_past_3'));
      assert.ok(h1.current.listBookings.some((b) => b.id === 'a_past_4'));
      assert.equal(h1.current.hasMorePast, true);

      // Navegar fuera (unmount Agenda) y resetear contador de lecturas
      await h1.unmount();
      mock.resetCalls();

      // Volver a Agenda -> restaura páginas 0 y 1 y cursor con 0 getDocs!
      const h2 = await mountHookHarness<UseAgendaBookingsParams, UseAgendaBookingsResult>(
        useAgendaBookings,
        basePropsA,
        dom
      );
      assert.equal(mock.getCallsByKind('getDocs', 'bookings').length, 0);
      assert.equal(h2.current.hasMorePast, true);
      for (const expectedId of ['a_live_1', 'a_past_1', 'a_past_2', 'a_past_3', 'a_past_4', 'a_fut_1']) {
        assert.ok(
          h2.current.listBookings.some((b) => b.id === expectedId),
          `Falta ${expectedId} al volver a Agenda`
        );
      }

      // Continuar paginación desde el cursor restaurado recupera a_past_5 (1 getDocs, hasMorePast -> false)
      mock.resetCalls();
      await h2.runAct(async () => {
        await h2.current.loadMorePastBookings();
      });
      assert.equal(mock.getCallsByKind('getDocs', 'bookings').length, 1);
      assert.ok(h2.current.listBookings.some((b) => b.id === 'a_past_5'));
      assert.equal(h2.current.hasMorePast, false);

      // Invalidación por parche in-place (preservePageListOnUpdate) NO re-descarga secciones paginadas;
      // y crear reserva futura (2026-07-20) solo invalida 'proximos' sin re-descargar 'jugados', 'en_juego' ni 'cancelados'
      mock.resetCalls();
      await h2.runAct(async () => {
        invalidateBookingsCache('comp_a', {
          range: { startDate: '2026-06-15', endDate: '2026-06-15' },
          preservePageListOnUpdate: true,
          preserveEntityStore: true,
          reason: 'booking_payment',
        });
      });
      assert.equal(mock.getCallsByKind('getDocs', 'bookings').length, 0);

      mock.resetCalls();
      await h2.runAct(async () => {
        invalidateBookingsCache('comp_a', {
          range: { startDate: '2026-07-20', endDate: '2026-07-20' },
          reason: 'booking_created',
          preserveEntityStore: true,
        });
      });
      assert.equal(mock.getCallsByKind('getDocs', 'bookings').length, 1);

      // Escenario E: Cambiar complejo A -> B -> A aisla totalmente estados y restaura A sin fugas ni re-lecturas de páginas
      await h2.rerender({ ...basePropsA, complexId: 'comp_b' });
      assert.equal(h2.current.listBookings.some((b) => b.id === 'a_past_1'), false);
      assert.ok(h2.current.listBookings.some((b) => b.id === 'b_live_1'));
      assert.ok(h2.current.listBookings.some((b) => b.id === 'b_past_1'));

      mock.resetCalls();
      await h2.rerender(basePropsA);
      assert.equal(mock.getCallsByKind('getDocs', 'bookings').length, 0);
      assert.equal(h2.current.listBookings.some((b) => b.id === 'b_past_1'), false);
      assert.ok(h2.current.listBookings.some((b) => b.id === 'a_past_5'));

      await h2.unmount();
    }
  );

  await t.test(
    'B7 Escenario B + C + D + E. Hook real useFinanceQueries: paginación independiente, navegación ida/vuelta (0 lecturas), sharing cross-módulo y aislamiento A -> B -> A',
    async () => {
      const windowStartMs = Date.parse('2026-06-15T00:00:00.000Z');
      const windowEndMs = Date.parse('2026-06-15T23:59:59.999Z');

      const mock = createStage1_1MockAdapters({
        bookings: [
          { id: 'bk_win_a', data: { complexId: 'fin_a', date: '2026-06-15', startTime: '18:00', clientName: 'Shared Agenda' } },
          { id: 'bk_extra_op', data: { complexId: 'fin_a', date: '2026-07-01', startTime: '18:00', clientName: 'Reserva Extra Op' } },
        ],
        operations: [
          { id: 'op_win_1', data: { complexId: 'fin_a', createdAt: new FakeTimestamp(windowStartMs + 3600_000), bookingId: 'bk_win_a', contractualAmount: 5000, amountPending: 0 } },
          { id: 'op_hist_1', data: { complexId: 'fin_a', createdAt: new FakeTimestamp(windowStartMs - 1 * 86400_000), bookingId: 'bk_extra_op', contractualAmount: 3000, amountPending: 0 } },
          { id: 'op_hist_2', data: { complexId: 'fin_a', createdAt: new FakeTimestamp(windowStartMs - 2 * 86400_000), contractualAmount: 2500, amountPending: 0 } },
          { id: 'op_b_1', data: { complexId: 'fin_b', createdAt: new FakeTimestamp(windowStartMs + 3600_000), contractualAmount: 9999, amountPending: 0 } },
        ],
        financial_movements: [
          { id: 'mov_win_1', data: { complexId: 'fin_a', operationId: 'op_win_1', effectiveDate: new FakeTimestamp(windowStartMs + 3600_000), amount: 5000 } },
          { id: 'mov_h1', data: { complexId: 'fin_a', operationId: 'op_hist_1', effectiveDate: new FakeTimestamp(windowStartMs - 1 * 86400_000), amount: 3000 } },
          { id: 'mov_h2', data: { complexId: 'fin_a', operationId: 'op_hist_2', effectiveDate: new FakeTimestamp(windowStartMs - 2 * 86400_000), amount: 2500 } },
          { id: 'mov_h3', data: { complexId: 'fin_a', operationId: 'op_hist_2', effectiveDate: new FakeTimestamp(windowStartMs - 3 * 86400_000), amount: 1500 } },
          { id: 'mov_h4', data: { complexId: 'fin_a', operationId: 'op_hist_2', effectiveDate: new FakeTimestamp(windowStartMs - 4 * 86400_000), amount: 1000 } },
          { id: 'mov_h5', data: { complexId: 'fin_a', operationId: 'op_hist_2', effectiveDate: new FakeTimestamp(windowStartMs - 5 * 86400_000), amount: 500 } },
          { id: 'mov_b_1', data: { complexId: 'fin_b', operationId: 'op_b_1', effectiveDate: new FakeTimestamp(windowStartMs + 3600_000), amount: 9999 } },
        ],
        transactions: [],
      });

      // Pre-cargar Agenda en el rango completo acolchado (UTC-3 => startDate=2026-06-14, padded 2026-06-13..2026-06-16)
      await fetchBookingsInDateRange('fin_a', '2026-06-13', '2026-06-16', {
        adapter: mock.bookingAdapter,
      });
      mock.resetCalls();

      const propsFinA: UseFinanceQueriesParams = {
        complexId: 'fin_a',
        windowStartMs,
        windowEndMs,
        timeZone: 'America/Argentina/Buenos_Aires',
        isOwner: true,
        pageSize: 2,
        adapter: mock.financeAdapter,
        bookingAdapter: mock.bookingAdapter,
      };

      const f1 = await mountHookHarness<UseFinanceQueriesParams, UseFinanceQueriesResult>(
        useFinanceQueries,
        propsFinA,
        dom
      );

      // Agenda cubrió 2026-06-14..2026-06-16 -> Finanzas reutilizó bk_win_a sin query extra de bookings!
      assert.equal(mock.getCallsByKind('getDocs', 'bookings').length, 2); // 1 legacy pending debts + 1 batch __name__ para bk_extra_op (0 consultas de rango de Agenda!)
      assert.equal(f1.current.hasMoreMovements, true);
      assert.equal(f1.current.hasMoreOperations, false); // solo 2 ops históricas con pageSize=2
      assert.equal(f1.current.financialMovements.length, 3); // mov_win_1 + page0(mov_h1, mov_h2)

      // Paginar movements independientemente (page 1 -> mov_h3, mov_h4, manteniendo hasMoreMovements = true para página 2)
      await f1.runAct(async () => {
        await f1.current.loadMore('movements');
      });
      assert.equal(f1.current.financialMovements.length, 5);
      assert.equal(f1.current.hasMoreMovements, true);
      assert.equal(f1.current.operations.length, 3);

      // Resolver operación existente en caché -> 0 getDoc!
      mock.resetCalls();
      const resolvedOp = await f1.current.resolveOperationById('op_hist_1');
      assert.equal(resolvedOp?.id, 'op_hist_1');
      assert.equal(mock.calls.length, 0);

      // Navegar fuera (unmount Finance) y volver
      await f1.unmount();
      mock.resetCalls();

      const f2 = await mountHookHarness<UseFinanceQueriesParams, UseFinanceQueriesResult>(
        useFinanceQueries,
        propsFinA,
        dom
      );

      // Retorno a Finanzas restaura ventana + pendientes + 2 páginas de movements + 1 página de ops + extras con 0 lecturas Firestore!
      assert.equal(mock.calls.length, 0);
      assert.equal(f2.current.financialMovements.length, 5);
      assert.equal(f2.current.operations.length, 3);
      assert.equal(f2.current.hasMoreMovements, true);
      assert.equal(f2.current.hasMoreOperations, false);

      // Continuar paginando movements desde el cursor restaurado recupera mov_h5 sin releer páginas 0-1
      await f2.runAct(async () => {
        await f2.current.loadMore('movements');
      });
      assert.equal(f2.current.financialMovements.length, 6);
      assert.ok(f2.current.financialMovements.some((m) => m.id === 'mov_h5'));
      assert.equal(f2.current.hasMoreMovements, false);

      // Cambio A -> B -> A aisla complejos y restaura A sin lecturas redundantes
      await f2.rerender({ ...propsFinA, complexId: 'fin_b' });
      assert.equal(f2.current.operations.some((o) => o.id === 'op_b_1'), true);
      assert.equal(f2.current.operations.some((o) => o.id === 'op_win_1'), false);

      mock.resetCalls();
      await f2.rerender(propsFinA);
      assert.equal(mock.calls.length, 0);
      assert.equal(f2.current.operations.some((o) => o.id === 'op_b_1'), false);
      assert.equal(f2.current.financialMovements.length, 6);

      // Mutación/eliminación sobre EntityStore se refleja en caché resuelto y evicción parcial invalida cleanly
      sharedEntityStore.patchEntity({
        complexId: 'fin_a',
        collection: 'operations',
        documentId: 'op_win_1',
        patch: { contractualAmount: 7777 },
      });
      const cachedWinAfterPatch = getCachedFinanceWindowCoveringRange({
        complexId: 'fin_a',
        startMs: windowStartMs,
        endMs: windowEndMs,
        timeZone: 'America/Argentina/Buenos_Aires',
        requireBookings: true,
        requireLegacyTransactions: true,
      });
      assert.equal(cachedWinAfterPatch.hit, true);
      if (cachedWinAfterPatch.hit) {
        assert.equal(cachedWinAfterPatch.operations[0].contractualAmount, 7777);
      }

      // Si se evicta una entidad de movements paginados, getCachedFinanceHistoryQuery devuelve null (nunca incompleto!)
      assert.equal(sharedEntityStore.evictEntity('fin_a', 'financial_movements', 'mov_h3'), true);
      assert.equal(
        getCachedFinanceHistoryQuery({
          complexId: 'fin_a',
          target: 'movements',
          beforeMs: windowStartMs,
          pageSize: 2,
          timeZone: 'America/Argentina/Buenos_Aires',
        }),
        null
      );

      // Y si se evicta una entidad de ops pendientes, getCachedPendingDebts devuelve hit: false!
      await fetchFinancePendingDebts('fin_a', { adapter: mock.financeAdapter });
      sharedEntityStore.upsertEntity({
        complexId: 'fin_a',
        collection: 'operations',
        documentId: 'op_pending_evict',
        data: { id: 'op_pending_evict', complexId: 'fin_a', amountPending: 100 },
        provenance: 'window_query',
        fidelity: 'raw',
      });
      sharedQueryPageStore.setCompleteResult({
        descriptor: {
          complexId: 'fin_a',
          collection: 'operations',
          namespace: 'finance_pending',
        },
        docIds: ['op_pending_evict'],
        skipEntityUpsert: true,
        coverage: { kind: 'unbounded_filter' },
        extraMeta: { includesLegacyBookings: true, includesLegacyTransactions: true },
      });
      assert.equal(sharedEntityStore.evictEntity('fin_a', 'operations', 'op_pending_evict'), true);
      assert.equal(
        getCachedPendingDebts({
          complexId: 'fin_a',
          requireLegacyBookings: true,
          requireLegacyTransactions: true,
        }).hit,
        false
      );

      // Invalidar fin_a no borra fin_b
      await f2.runAct(() => {
        invalidateFinanceCache('fin_a');
      });
      const winFinB = getCachedFinanceWindowCoveringRange({
        complexId: 'fin_b',
        startMs: windowStartMs,
        endMs: windowEndMs,
        timeZone: 'America/Argentina/Buenos_Aires',
        requireBookings: false,
        requireLegacyTransactions: true,
      });
      assert.equal(winFinB.hit, true);

      // Lectura puntual stale o inexistente de op falla cleanly cuando se borró
      mock.collections.operations.delete('op_win_1');
      const reFetchedMissing = await fetchOperationById('fin_a', 'op_win_1', {
        adapter: mock.financeAdapter,
        forceRefresh: true,
      });
      assert.equal(reFetchedMissing, null);

      await f2.unmount();
    }
  );
});
