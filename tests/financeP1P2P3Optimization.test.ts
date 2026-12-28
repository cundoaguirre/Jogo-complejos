import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { createRoot, type Root } from 'react-dom/client';

import {
  resetSharedDataStoresForTests,
  resetClientSessionState,
  syncAuthenticatedSessionUid,
} from '../src/shared/data';
import {
  invalidateBookingsCache,
  resetBookingsQueryStateForTests,
  type BookingQueryAdapter,
} from '../src/lib/bookings';
import {
  invalidateFinanceCache,
  resetFinanceQueryStateForTests,
  subscribeToFinanceCacheInvalidation,
  type FinanceQueryAdapter,
  type InvalidateFinanceCacheOptions,
} from '../src/lib/financeQueries';
import {
  useFinanceQueries,
  type UseFinanceQueriesParams,
  type UseFinanceQueriesResult,
} from '../src/modules/finance/hooks/useFinanceQueries';
import { useFinanceData, type UseFinanceDataParams } from '../src/modules/finance/hooks/useFinanceData';
import { buildFinanceViewSnapshot } from '../src/modules/finance/domain/summary';
import { unifyMovements } from '../src/modules/finance/domain/movements';
import { unifyOperations } from '../src/modules/finance/domain/operations';
import { getPeriodRange } from '../src/modules/finance/domain/period';

const TEST_TZ = 'America/Argentina/Buenos_Aires';
const DAY_MS = 24 * 60 * 60 * 1000;
const NOW_MS = Date.parse('2026-10-20T15:00:00-03:00');
const RANGE_TODAY = getPeriodRange('today', new Date(NOW_MS), TEST_TZ);
const WINDOW_START_MS = RANGE_TODAY.previous.start.getTime();
const WINDOW_END_MS = RANGE_TODAY.current.end.getTime();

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
  if (typeof val === 'number' || typeof val === 'string') return val;
  return String(val);
}

function setupMinimalDomForHooks() {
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
    setAttribute() {}
    removeAttribute() {}
    addEventListener() {}
    removeEventListener() {}
  }
  const fakeDoc: any = {
    nodeType: 9,
    createElement: (tag: string) => {
      const el = new FakeElement(tag);
      el.ownerDocument = fakeDoc;
      return el;
    },
    createTextNode: () => new FakeNode(),
    createComment: () => new FakeNode(),
    addEventListener: () => {},
    removeEventListener: () => {},
    body: new FakeElement('body'),
  };
  fakeDoc.body.ownerDocument = fakeDoc;
  fakeDoc.defaultView = {
    HTMLIFrameElement: class {},
    addEventListener: () => {},
    removeEventListener: () => {},
  };

  const prevWindow = (globalThis as any).window;
  const prevDocument = (globalThis as any).document;
  const prevAct = (globalThis as any).IS_REACT_ACT_ENVIRONMENT;

  (globalThis as any).window = fakeDoc.defaultView;
  (globalThis as any).document = fakeDoc;
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = false;

  const container = fakeDoc.createElement('div');
  return {
    container,
    restore: () => {
      (globalThis as any).window = prevWindow;
      (globalThis as any).document = prevDocument;
      (globalThis as any).IS_REACT_ACT_ENVIRONMENT = prevAct;
    },
  };
}

function resetAllCaches() {
  syncAuthenticatedSessionUid('uid_finance_test');
  resetClientSessionState();
  resetSharedDataStoresForTests();
  resetBookingsQueryStateForTests();
  resetFinanceQueryStateForTests();
}

interface RecordedQuery {
  collection: string;
  constraints: Array<any>;
  isPending: boolean;
  isHistory: boolean;
  isWindow: boolean;
  isByOpId: boolean;
  rawDocsReturned: number;
}

function createFakeFinanceDb(seed?: {
  operations?: Array<{ id: string; data: Record<string, any> }>;
  financial_movements?: Array<{ id: string; data: Record<string, any> }>;
  transactions?: Array<{ id: string; data: Record<string, any> }>;
  bookings?: Array<{ id: string; data: Record<string, any> }>;
}) {
  const cols: Record<string, Map<string, Record<string, any>>> = {
    operations: new Map((seed?.operations ?? []).map((r) => [r.id, { ...r.data }])),
    financial_movements: new Map((seed?.financial_movements ?? []).map((r) => [r.id, { ...r.data }])),
    transactions: new Map((seed?.transactions ?? []).map((r) => [r.id, { ...r.data }])),
    bookings: new Map((seed?.bookings ?? []).map((r) => [r.id, { ...r.data }])),
  };
  const queries: RecordedQuery[] = [];
  let getDocCalls = 0;

  const matchesConstraints = (id: string, data: Record<string, any>, constraints: any[]) => {
    for (const c of constraints) {
      if (c.type !== 'where') continue;
      const rawVal = c.field === '__name__' ? id : data[c.field];
      const docVal = toComparable(rawVal);
      const targetVal = toComparable(c.value);
      if (c.op === '==') {
        if (docVal !== targetVal) return false;
      } else if (c.op === 'in') {
        const list = Array.isArray(c.value) ? c.value.map(toComparable) : [];
        if (!list.includes(docVal)) return false;
      } else if (c.op === '>') {
        if (docVal === null || targetVal === null || typeof docVal !== typeof targetVal || docVal <= targetVal) return false;
      } else if (c.op === '>=') {
        if (docVal === null || targetVal === null || typeof docVal !== typeof targetVal || docVal < targetVal) return false;
      } else if (c.op === '<') {
        if (docVal === null || targetVal === null || typeof docVal !== typeof targetVal || docVal >= targetVal) return false;
      } else if (c.op === '<=') {
        if (docVal === null || targetVal === null || typeof docVal !== typeof targetVal || docVal > targetVal) return false;
      }
    }
    return true;
  };

  const runQuery = (q: any) => {
    const colMap = cols[q.colName] ?? new Map();
    const constraints = q.constraints ?? [];
    const wheres = constraints.filter((c: any) => c.type === 'where');
    const orders = constraints.filter((c: any) => c.type === 'orderBy');
    const limitC = constraints.find((c: any) => c.type === 'limit');
    const startAfterC = constraints.find((c: any) => c.type === 'startAfter');

    let rows = Array.from(colMap.entries())
      .filter(([id, data]) => matchesConstraints(id, data, wheres))
      .map(([id, data]) => ({ id, data }));

    if (orders.length > 0) {
      const { field, dir } = orders[0];
      rows.sort((a, b) => {
        const va = toComparable(field === '__name__' ? a.id : a.data[field]);
        const vb = toComparable(field === '__name__' ? b.id : b.data[field]);
        if (va !== vb) {
          if (va === null) return 1;
          if (vb === null) return -1;
          return dir === 'desc' ? (va < vb ? 1 : -1) : (va < vb ? -1 : 1);
        }
        return dir === 'desc' ? (b.id < a.id ? -1 : 1) : (a.id < b.id ? -1 : 1);
      });
    }

    if (startAfterC?.cursor?.id) {
      const idx = rows.findIndex((r) => r.id === startAfterC.cursor.id);
      if (idx >= 0) {
        rows = rows.slice(idx + 1);
      }
    }

    if (limitC && typeof limitC.n === 'number') {
      rows = rows.slice(0, limitC.n);
    }

    const docs = rows.map((r) => ({
      id: r.id,
      data: () => ({ ...r.data }),
      exists: () => true,
    }));

    const hasPendingOpWhere = wheres.some((w: any) => w.field === 'amountPending' && w.op === '>');
    const hasPendingTxWhere = wheres.some((w: any) => w.field === 'paymentStatus' && w.op === 'in');
    const hasPendingBkWhere = wheres.some((w: any) => w.field === 'payment_status' && w.op === 'in');
    const hasByOpIdWhere = wheres.some((w: any) => w.field === 'operationId' && w.op === '==');
    const hasLimit = Boolean(limitC);
    const hasLowerAndUpperDate =
      wheres.some((w: any) => w.op === '>=') && wheres.some((w: any) => w.op === '<=');

    queries.push({
      collection: q.colName,
      constraints,
      isPending: hasPendingOpWhere || hasPendingTxWhere || hasPendingBkWhere,
      isHistory: hasLimit && !hasByOpIdWhere,
      isWindow: hasLowerAndUpperDate && !hasLimit,
      isByOpId: hasByOpIdWhere,
      rawDocsReturned: docs.length,
    });

    return { docs, empty: docs.length === 0, size: docs.length };
  };

  const baseAdapter = {
    db: { kind: 'fake_finance_db' },
    collection: (_db: any, colName: string) => ({ colName }),
    doc: (_db: any, colName: string, docId: string) => ({ colName, docId }),
    query: (colRef: any, ...constraints: any[]) => ({ colName: colRef.colName, constraints }),
    where: (field: string, op: string, value: any) => ({ type: 'where', field, op, value }),
    orderBy: (field: string, dir = 'asc') => ({ type: 'orderBy', field, dir }),
    limit: (n: number) => ({ type: 'limit', n }),
    startAfter: (cursor: any) => ({ type: 'startAfter', cursor }),
    getDoc: async (docRef: any) => {
      getDocCalls += 1;
      const colMap = cols[docRef.colName];
      const data = colMap?.get(docRef.docId);
      return {
        id: docRef.docId,
        exists: () => Boolean(data),
        data: () => (data ? { ...data } : undefined),
      };
    },
    getDocs: async (q: any) => runQuery(q),
    onSnapshot: () => () => {},
    timestampFromMillis: (ms: number) => new FakeTimestamp(ms),
    documentId: () => '__name__',
  };

  return {
    cols,
    queries,
    getGetDocCalls: () => getDocCalls,
    clearQueries: () => {
      queries.length = 0;
      getDocCalls = 0;
    },
    financeAdapter: baseAdapter as unknown as FinanceQueryAdapter,
    bookingAdapter: baseAdapter as unknown as BookingQueryAdapter,
  };
}

async function waitFor(predicate: () => boolean, timeoutMs = 2500) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error('Timeout waiting for condition');
}

function makeOp(
  id: string,
  complexId: string,
  createdMs: number,
  opts: {
    amount?: number;
    collected?: number;
    pending?: number;
    clientName?: string;
    operationType?: string;
  } = {}
) {
  const amount = opts.amount ?? 10000;
  const pending = opts.pending ?? 0;
  const collected = opts.collected ?? Math.max(0, amount - pending);
  return {
    id,
    data: {
      complexId,
      ticketCode: `TK-${id}`,
      operationType: opts.operationType ?? 'court_booking',
      userName: opts.clientName ?? 'Cliente Test',
      notes: `Nota ${id}`,
      contractualAmount: amount,
      totalCollected: collected,
      amountPending: pending,
      status: pending > 0 ? 'partial' : 'completed',
      createdAt: new FakeTimestamp(createdMs),
      effectiveDate: new FakeTimestamp(createdMs),
    },
  };
}

function makeMov(
  id: string,
  complexId: string,
  paidMs: number,
  opts: {
    amount?: number;
    flow?: 'income' | 'expense';
    category?: string;
    operationId?: string;
    notes?: string;
    responsibleName?: string;
  } = {}
) {
  return {
    id,
    data: {
      complexId,
      operationId: opts.operationId ?? `op_${id}`,
      ticketCode: `TK-${id}`,
      flow: opts.flow ?? 'income',
      category: opts.category ?? 'Alquiler cancha',
      amount: opts.amount ?? 10000,
      paymentMethod: 'cash',
      responsibleName: opts.responsibleName ?? 'Cliente Test',
      notes: opts.notes ?? `Mov ${id}`,
      effectiveDate: new FakeTimestamp(paidMs),
      paidAt: new FakeTimestamp(paidMs),
      createdAt: new FakeTimestamp(paidMs),
    },
  };
}

test('P1 — Invalidación selectiva real en financeQueryCache + useFinanceQueries', async (t) => {
  const dom = setupMinimalDomForHooks();
  const root: Root = createRoot(dom.container);
  t.after(async () => {
    root.unmount();
    await new Promise((r) => setTimeout(r, 20));
    dom.restore();
    resetAllCaches();
  });

  resetAllCaches();
  const complexId = 'c_p1_sel';
  const insideMs = RANGE_TODAY.current.start.getTime() + 60 * 60 * 1000;
  const outsideMs = WINDOW_START_MS - 10 * DAY_MS;

  const db = createFakeFinanceDb({
    operations: [
      makeOp('op_in_1', complexId, insideMs, { amount: 12000, pending: 0, clientName: 'Ana' }),
      makeOp('op_out_1', complexId, outsideMs, { amount: 8000, pending: 0, clientName: 'Luis' }),
    ],
    financial_movements: [
      makeMov('mov_in_1', complexId, insideMs, { amount: 12000, operationId: 'op_in_1', responsibleName: 'Ana' }),
      makeMov('mov_out_1', complexId, outsideMs, { amount: 8000, operationId: 'op_out_1', responsibleName: 'Luis' }),
    ],
  });

  // Verificar propagación de payload en subscribeToFinanceCacheInvalidation
  const receivedEvents: Array<InvalidateFinanceCacheOptions | undefined> = [];
  const unsub = subscribeToFinanceCacheInvalidation(complexId, (ev) => receivedEvents.push(ev));
  invalidateFinanceCache(complexId, {
    collections: ['operations'],
    affectsPending: false,
    timeWindowMs: { startMs: outsideMs, endMs: outsideMs },
    reason: 'test_payload',
  });
  assert.equal(receivedEvents.length, 1);
  assert.equal(receivedEvents[0]?.affectsPending, false);
  assert.deepEqual(receivedEvents[0]?.collections, ['operations']);
  unsub();

  let latest: UseFinanceQueriesResult | null = null;
  function Harness(props: UseFinanceQueriesParams) {
    latest = useFinanceQueries(props);
    return null;
  }

  const baseProps: UseFinanceQueriesParams = {
    complexId,
    windowStartMs: WINDOW_START_MS,
    windowEndMs: WINDOW_END_MS,
    timeZone: TEST_TZ,
    isOwner: true,
    enableTimelinePagination: true,
    activeTimelineSection: 'movements',
    adapter: db.financeAdapter,
    bookingAdapter: db.bookingAdapter,
  };

  root.render(React.createElement(Harness, baseProps));
  await waitFor(() => Boolean(latest && !latest.loading && !latest.loadingTimelineMovements));
  assert.ok(db.queries.length > 0, 'Carga inicial debe ejecutar consultas');

  // 1) affectsPending: false dentro de ventana => NO re-consulta fetchFinancePendingDebts
  db.clearQueries();
  invalidateFinanceCache(complexId, {
    collections: ['operations'],
    operationIds: ['op_in_1'],
    timeWindowMs: { startMs: insideMs, endMs: insideMs },
    affectsPending: false,
  });
  await new Promise((r) => setTimeout(r, 80));
  await waitFor(() => Boolean(latest && !latest.loading));
  assert.equal(
    db.queries.filter((q) => q.isPending).length,
    0,
    'affectsPending: false no debe re-consultar deudas pendientes'
  );
  // 3) collections: ['operations'] => NO recarga timeline de movimientos
  assert.equal(
    db.queries.filter((q) => q.collection === 'financial_movements' && q.isHistory).length,
    0,
    'Invalidación exclusiva de operations no debe recargar timeline de movimientos'
  );

  // 2) timeWindowMs fuera de ventana activa (considerando padding ±24h) => 0 consultas
  db.clearQueries();
  invalidateFinanceCache(complexId, {
    collections: ['operations', 'financial_movements'],
    timeWindowMs: { startMs: outsideMs, endMs: outsideMs },
    affectsPending: false,
  });
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(
    db.queries.length,
    0,
    'Invalidación fuera de la ventana activa (±24h) no debe forzar recargas'
  );

  // 4) collections: ['financial_movements'] => NO recarga timeline de operaciones ni pendientes
  db.clearQueries();
  invalidateFinanceCache(complexId, {
    collections: ['financial_movements'],
    timeWindowMs: { startMs: insideMs, endMs: insideMs },
  });
  await new Promise((r) => setTimeout(r, 80));
  await waitFor(() => Boolean(latest && !latest.loading && !latest.loadingTimelineMovements));
  assert.equal(
    db.queries.filter((q) => q.isPending).length,
    0,
    'Invalidación exclusiva de financial_movements no debe recargar deudas pendientes'
  );
  assert.equal(
    db.queries.filter((q) => q.collection === 'operations' && q.isHistory).length,
    0,
    'Invalidación exclusiva de financial_movements no debe recargar timeline de operaciones'
  );

  // 5) Evento sin metadata => recarga completa (ventana + pendientes)
  db.clearQueries();
  invalidateFinanceCache(complexId);
  await waitFor(() => db.queries.some((q) => q.isPending) && db.queries.some((q) => q.isWindow));
  assert.ok(db.queries.some((q) => q.isPending), 'Evento sin metadata debe recargar deudas pendientes');
  assert.ok(db.queries.some((q) => q.isWindow), 'Evento sin metadata debe recargar ventana');

  // 6) Refresh manual => conserva recarga completa forzada
  db.clearQueries();
  latest!.refresh(true);
  await waitFor(() => db.queries.some((q) => q.isPending) && db.queries.some((q) => q.isWindow));
  assert.ok(db.queries.some((q) => q.isPending), 'Refresh manual debe recargar deudas pendientes');
  assert.ok(db.queries.some((q) => q.isWindow), 'Refresh manual debe recargar ventana');
});

test('P2 — Búsqueda con debounce (250ms), pestaña oculta inactiva y Staff limitado a Hoy', async (t) => {
  const dom = setupMinimalDomForHooks();
  const root: Root = createRoot(dom.container);
  t.after(async () => {
    root.unmount();
    await new Promise((r) => setTimeout(r, 20));
    dom.restore();
    resetAllCaches();
  });

  resetAllCaches();
  const complexId = 'c_p2_search';
  const insideMs = RANGE_TODAY.current.start.getTime() + 2 * 60 * 60 * 1000;
  const oldBaseMs = WINDOW_START_MS - 3 * DAY_MS;

  const ops = [
    makeOp('op_today_juan', complexId, insideMs, { clientName: 'Juan Hoy', amount: 5000 }),
    ...Array.from({ length: 12 }, (_, i) =>
      makeOp(`op_old_${i}`, complexId, oldBaseMs - i * 3600_000, {
        clientName: i % 2 === 0 ? `Juan Historico ${i}` : `Maria ${i}`,
        amount: 3000 + i * 100,
      })
    ),
  ];
  const movs = [
    makeMov('mov_today_juan', complexId, insideMs, {
      responsibleName: 'Juan Hoy',
      amount: 5000,
      operationId: 'op_today_juan',
    }),
    ...Array.from({ length: 12 }, (_, i) =>
      makeMov(`mov_old_${i}`, complexId, oldBaseMs - i * 3600_000, {
        responsibleName: i % 2 === 0 ? `Juan Historico ${i}` : `Maria ${i}`,
        amount: 3000 + i * 100,
        operationId: `op_old_${i}`,
      })
    ),
  ];

  const db = createFakeFinanceDb({ operations: ops, financial_movements: movs });
  let latest: ReturnType<typeof useFinanceData> | null = null;

  function Harness(props: UseFinanceDataParams) {
    latest = useFinanceData(props);
    return null;
  }

  root.render(
    React.createElement(Harness, {
      complexId,
      courts: [],
      users: [],
      financePeriod: 'today',
      isOwnerOverride: true,
      skipVenueProfileSubscription: true,
      nowMsOverride: NOW_MS,
      adapter: db.financeAdapter,
      bookingAdapter: db.bookingAdapter,
    })
  );

  await waitFor(() => Boolean(latest && !latest.loading));

  // 8) Pestaña oculta ('operations') NO ejecuta consultas históricas mientras 'movements' está activa
  assert.equal(latest!.activeSection, 'movements');
  assert.equal(
    db.queries.filter((q) => q.collection === 'operations' && q.isHistory).length,
    0,
    'La pestaña oculta operations no debe ejecutar fetchFinanceHistoryPage'
  );

  // 7) Escribir rápidamente "j", "ju", "jua", "juan": input inmediato, 1 sola búsqueda histórica tras debounce
  db.clearQueries();
  latest!.setSearchQuery('j');
  await waitFor(() => latest!.searchQuery === 'j');
  await new Promise((r) => setTimeout(r, 30));
  latest!.setSearchQuery('ju');
  await waitFor(() => latest!.searchQuery === 'ju');
  await new Promise((r) => setTimeout(r, 30));
  latest!.setSearchQuery('jua');
  await waitFor(() => latest!.searchQuery === 'jua');
  await new Promise((r) => setTimeout(r, 30));
  latest!.setSearchQuery('juan');
  await waitFor(() => latest!.searchQuery === 'juan');
  // Antes de que expire el debounce no debe haberse disparado la consulta histórica de búsqueda
  assert.equal(
    db.queries.filter((q) => q.isHistory).length,
    0,
    'No deben ejecutarse búsquedas históricas intermedias antes del debounce'
  );

  await waitFor(
    () =>
      db.queries.some((q) => q.collection === 'financial_movements' && q.isHistory) &&
      !latest!.loading,
    1500
  );
  // Dar margen para descartar ejecuciones tardías duplicadas
  await new Promise((r) => setTimeout(r, 120));

  const movHistoryQueries = db.queries.filter(
    (q) => q.collection === 'financial_movements' && q.isHistory
  );
  const opHistoryQueries = db.queries.filter(
    (q) => q.collection === 'operations' && q.isHistory
  );
  const movFirstPageCalls = movHistoryQueries.filter(
    (q) => !q.constraints.some((c: any) => c.type === 'startAfter')
  );
  // 1 sola invocación de fetchFinanceHistoryPage (1 inicio ts + 1 inicio iso = 2; paginación interna de la misma búsqueda puede sumar rondas)
  assert.equal(
    movFirstPageCalls.length,
    2,
    `Esperaba exactamente 1 búsqueda histórica inicial (1 ts + 1 iso = 2), obtuve ${movFirstPageCalls.length}`
  );
  assert.equal(
    opHistoryQueries.length,
    0,
    'Mientras operations está oculta no debe ejecutar consultas históricas por searchQuery'
  );

  // 9 & 10) Cambiar a 'operations' y volver a 'movements' reutilizando caché sin lecturas extra
  db.clearQueries();
  latest!.setActiveSection('operations');
  await waitFor(
    () =>
      Boolean(
        latest &&
          latest.activeSection === 'operations' &&
          !latest.loading &&
          latest.timelineOperations.length > 0
      )
  );
  assert.ok(
    latest!.timelineOperations.every((o) =>
      String(o.userName ?? '').toLowerCase().includes('juan')
    ),
    'Al cambiar a operations deben conservarse búsqueda y resultados'
  );

  // Volver a 'movements' debe recuperar desde QueryPageStore (0 consultas históricas extra)
  db.clearQueries();
  latest!.setActiveSection('movements');
  await waitFor(() => Boolean(latest && latest.activeSection === 'movements' && !latest.loading));
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(
    db.queries.filter((q) => q.collection === 'financial_movements' && q.isHistory).length,
    0,
    'Al volver a movements debe reutilizar la caché existente sin releer historial'
  );

  // 11) Staff continúa estrictamente limitado a Hoy
  root.render(
    React.createElement(Harness, {
      complexId,
      courts: [],
      users: [],
      financePeriod: 'this_month',
      isOwnerOverride: false,
      skipVenueProfileSubscription: true,
      nowMsOverride: NOW_MS,
      adapter: db.financeAdapter,
      bookingAdapter: db.bookingAdapter,
    })
  );
  const todayStartMs = RANGE_TODAY.current.start.getTime();
  const todayEndMs = RANGE_TODAY.current.end.getTime();
  await waitFor(() => {
    if (!latest || latest.loading) return false;
    const allItems = latest.groupedTimelineItems.flatMap((g) => g.items);
    return (
      allItems.length > 0 &&
      allItems.every(
        (item) =>
          item.date !== null &&
          item.date.getTime() >= todayStartMs &&
          item.date.getTime() <= todayEndMs
      )
    );
  });
  for (const group of latest!.groupedTimelineItems) {
    for (const item of group.items) {
      assert.ok(item.date, 'Staff solo debe ver registros con fecha válida');
      assert.ok(
        item.date!.getTime() >= todayStartMs && item.date!.getTime() <= todayEndMs,
        'Staff debe permanecer estrictamente limitado a Hoy'
      );
    }
  }
  await new Promise((r) => setTimeout(r, 20));
});

test('P3 — Filtro pending reutiliza state.pendingOperations (15 históricas: 10+5 sin fetchFinanceHistoryPage) y refleja liquidación', async (t) => {
  const dom = setupMinimalDomForHooks();
  const root: Root = createRoot(dom.container);
  t.after(async () => {
    root.unmount();
    await new Promise((r) => setTimeout(r, 20));
    dom.restore();
    resetAllCaches();
  });

  resetAllCaches();
  const complexId = 'c_p3_pending';
  const insideMs = RANGE_TODAY.current.start.getTime() + 60_000;
  const oldBaseMs = WINDOW_START_MS - 5 * DAY_MS;

  // 15 operaciones pendientes: 2 en ventana actual, 13 históricas
  const pendingOps = [
    makeOp('p_in_0', complexId, insideMs + 1000, { amount: 10000, pending: 4000, clientName: 'Deudor Hoy 0' }),
    makeOp('p_in_1', complexId, insideMs + 2000, { amount: 15000, pending: 5000, clientName: 'Deudor Hoy 1' }),
    ...Array.from({ length: 13 }, (_, i) =>
      makeOp(`p_old_${String(i).padStart(2, '0')}`, complexId, oldBaseMs - i * 3600_000, {
        amount: 20000 + i * 500,
        pending: 10000 + i * 100,
        clientName: `Deudor Hist ${i}`,
      })
    ),
  ];

  // Agregar también operaciones pagadas en ventana
  const paidOps = [
    makeOp('paid_1', complexId, insideMs + 3000, { amount: 12000, pending: 0, clientName: 'Pagado 1' }),
  ];

  const db = createFakeFinanceDb({
    operations: [...pendingOps, ...paidOps],
    financial_movements: [
      makeMov('mov_paid_1', complexId, insideMs + 3000, { amount: 12000, operationId: 'paid_1' }),
    ],
  });

  let latest: UseFinanceQueriesResult | null = null;
  function Harness(props: UseFinanceQueriesParams) {
    latest = useFinanceQueries(props);
    return null;
  }

  const baseProps: UseFinanceQueriesParams = {
    complexId,
    windowStartMs: WINDOW_START_MS,
    windowEndMs: WINDOW_END_MS,
    timeZone: TEST_TZ,
    isOwner: true,
    pageSize: 10,
    enableTimelinePagination: true,
    activeTimelineSection: 'operations',
    usePendingOperationsForTimeline: true,
    operationFilterKey: 'owner::pending::',
    operationPredicate: (rec) => Number(rec.amountPending ?? 0) > 0,
    adapter: db.financeAdapter,
    bookingAdapter: db.bookingAdapter,
  };

  root.render(React.createElement(Harness, baseProps));
  await waitFor(() => Boolean(latest && !latest.loading && !latest.loadingTimelineOperations));

  // 12) Cero consultas históricas a Firestore; página 1 trae 10 ordenadas desc + hasMore = true
  assert.equal(
    db.queries.filter((q) => q.collection === 'operations' && q.isHistory).length,
    0,
    'El filtro pending NO debe ejecutar fetchFinanceHistoryPage cuando pendingOperations está cargado'
  );
  assert.equal(latest!.timelineOperations.length, 10);
  assert.equal(latest!.hasMoreTimelineOperations, true);
  assert.equal(latest!.timelineOperations[0].id, 'p_in_1');
  assert.equal(latest!.timelineOperations[1].id, 'p_in_0');

  // "Cargar más" trae las 5 restantes desde memoria sin consultas históricas ni duplicados
  db.clearQueries();
  await latest!.loadMoreTimeline('operations');
  await waitFor(() => Boolean(latest && latest.timelineOperations.length === 15));
  assert.equal(db.queries.length, 0, 'Cargar más sobre pendientes debe servirse desde memoria (0 lecturas)');
  assert.equal(latest!.hasMoreTimelineOperations, false);
  const uniqueIds = new Set(latest!.timelineOperations.map((o) => o.id));
  assert.equal(uniqueIds.size, 15, 'No deben existir operaciones duplicadas');
  assert.equal(latest!.timelineOperations[14].amountPending, 10000 + 12 * 100);

  // 13) Liquidar p_in_1 e invalidar con affectsPending: true => desaparece del filtro sin fetchFinanceHistoryPage
  db.cols.operations.set('p_in_1', {
    ...db.cols.operations.get('p_in_1')!,
    amountPending: 0,
    totalCollected: 15000,
    status: 'completed',
  });
  db.clearQueries();
  invalidateFinanceCache(complexId, {
    collections: ['operations', 'financial_movements'],
    operationIds: ['p_in_1'],
    affectsPending: true,
    timeWindowMs: { startMs: insideMs, endMs: insideMs },
  });
  await waitFor(
    () =>
      Boolean(
        latest &&
          !latest.loading &&
          !latest.timelineOperations.some((o) => o.id === 'p_in_1')
      )
  );
  assert.equal(
    db.queries.filter((q) => q.collection === 'operations' && q.isHistory).length,
    0,
    'Tras liquidar deuda no debe ejecutarse fetchFinanceHistoryPage'
  );
  assert.equal(latest!.timelineOperations[0].id, 'p_in_0');
  // 14 pendientes totales => página 1 (10) + hasMore (4 restantes)
  assert.equal(latest!.timelineOperations.length, 10);
  assert.equal(latest!.hasMoreTimelineOperations, true);
  await latest!.loadMoreTimeline('operations');
  await waitFor(() => Boolean(latest && latest.timelineOperations.length === 14));
  assert.ok(!latest!.timelineOperations.some((o) => o.id === 'p_in_1'));

  // 15) Regresión de paridad financiera (Caja, Ingresos, Egresos, Neto, Tendencias, Pendientes, financeSnapshot, coverageContext)
  const targetIds = [complexId];
  const movs = unifyMovements({
    targetId: complexId,
    targetIds,
    financialMovements: latest!.financialMovements,
    operations: latest!.operations,
    legacyTransactions: latest!.legacyTransactions,
    bookings: latest!.bookings,
    temporalContext: TEST_TZ,
    coverageContext: latest!.coverageContext,
  });
  const ops = unifyOperations({
    targetId: complexId,
    targetIds,
    operations: latest!.operations,
    bookings: latest!.bookings,
    legacyTransactions: latest!.legacyTransactions,
    temporalContext: TEST_TZ,
  });
  const snap = buildFinanceViewSnapshot({
    targetIds,
    operations: ops,
    movements: movs,
    rawFinancialMovements: latest!.financialMovements,
    range: RANGE_TODAY,
  });
  assert.equal(snap.currentSummary.economicIncome, 37000);
  assert.equal(snap.currentSummary.economicExpense, 0);
  assert.equal(snap.currentSummary.netResult, 37000);
  assert.equal(snap.currentSummary.cashAvailable, 33000);
  assert.equal(snap.currentSummary.pendingToCollect, 4000);
  assert.ok(typeof snap.incomeTrend.pct === 'string');
  assert.ok(typeof snap.cashTrend.pct === 'string');
  assert.equal(typeof latest!.coverageContext.hasUnloadedOperations, 'boolean');
  assert.equal(typeof latest!.coverageContext.hasUnloadedMovements, 'boolean');
  // Dar un tick para drenar commits pendientes de React antes del desmontaje
  await new Promise((r) => setTimeout(r, 20));
});
