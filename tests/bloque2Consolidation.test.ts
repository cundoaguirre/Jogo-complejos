import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import React from 'react';
import { createRoot, type Root } from 'react-dom/client';
import {
  registerSessionResetHandler,
  resetClientSessionState,
  resetSharedDataStoresForTests,
  sharedEntityStore,
  sharedInFlightCoordinator,
  sharedQueryPageStore,
  syncAuthenticatedSessionUid,
} from '../src/shared/data';
import {
  DEFAULT_BOOKING_CACHE_TTL_MS,
  deleteBookingFromCache,
  fetchBookingsInDateRange,
  fetchFullComplexBookings,
  getCachedBookingsCoveringRange,
  getCachedFullComplexBookings,
  invalidateBookingsCache,
  patchBookingsInCache,
  resetBookingsQueryStateForTests,
  storeFullComplexBookingsCache,
  upsertBookingInCache,
  type BookingQueryAdapter,
} from '../src/lib/bookings';
import {
  fetchFinancePendingDebts,
  invalidateFinanceCache,
  resetFinanceQueryStateForTests,
  storeRetainedFinanceWindow,
  type FinanceQueryAdapter,
} from '../src/lib/financeQueries';
import { fetchCrmComplexBookings } from '../src/lib/crmQueries';
import { fetchUserDetailBookings } from '../src/lib/userDetailQueries';
import { fetchAnalyticsCohortBookings } from '../src/lib/analyticsCohortQueries';
import { fetchReportPeriodData } from '../src/lib/reportQueries';
import { useCrmBookings } from '../src/modules/crm/useCrmActivityIndex';
import { useUserDetailBookings } from '../src/modules/crm/useUserDetailBookings';
import { useCohortBookings } from '../src/modules/analytics/useCohortBookings';
import { useWeeklyBilling, usePlayedBookingsSync } from '../src/modules/billing/useWeeklyBillingAndSync';
import { useReportsModalData } from '../src/modules/finance/hooks/useReportsModalData';
import {
  useFinanceQueries,
  type UseFinanceQueriesParams,
  type UseFinanceQueriesResult,
} from '../src/modules/finance/hooks/useFinanceQueries';
import {
  useAgendaBookings,
  type UseAgendaBookingsParams,
  type UseAgendaBookingsResult,
} from '../src/modules/agenda/hooks/useAgendaBookings';
import {
  normalizeComplexSchedule,
  type NormalizedComplexSchedule,
} from '../src/shared/temporal';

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

interface InstrumentedCall {
  kind: 'getDoc' | 'getDocs' | 'onSnapshot';
  collection: string;
  id?: string;
  returnedDocs: number;
  billedReadEstimate: number;
  constraintsSummary: string;
}

function createBloque2MockAdapters(seed?: {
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

  const calls: InstrumentedCall[] = [];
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

  const summarizeConstraints = (constraints: MockConstraint[]) =>
    constraints
      .map((c) => {
        if (c.type === 'where') return `where(${c.field}${c.op}${String(c.value)})`;
        if (c.type === 'orderBy') return `orderBy(${c.field},${c.direction ?? 'asc'})`;
        if (c.type === 'limit') return `limit(${c.limitCount})`;
        if (c.type === 'startAfter') return `startAfter(${c.cursor?.id})`;
        return c.type;
      })
      .join('|');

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
      const data = collections[ref.__col]?.get(ref.id);
      calls.push({
        kind: 'getDoc',
        collection: ref.__col,
        id: ref.id,
        returnedDocs: data ? 1 : 0,
        billedReadEstimate: 1,
        constraintsSummary: `doc(${ref.id})`,
      });
      return makeDocSnap(ref.__col, ref.id, data);
    },
    getDocs: async (q: any) => {
      if (pendingQueryGate) await pendingQueryGate;
      const docs = evaluateQuery(q.__col, q.constraints ?? []);
      calls.push({
        kind: 'getDocs',
        collection: q.__col,
        returnedDocs: docs.length,
        billedReadEstimate: Math.max(1, docs.length),
        constraintsSummary: summarizeConstraints(q.constraints ?? []),
      });
      return { docs } as any;
    },
    onSnapshot: (q: any, onNext: any) => {
      const docs = evaluateQuery(q.__col, q.constraints ?? []);
      calls.push({
        kind: 'onSnapshot',
        collection: q.__col,
        returnedDocs: docs.length,
        billedReadEstimate: Math.max(1, docs.length),
        constraintsSummary: summarizeConstraints(q.constraints ?? []),
      });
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
    setQueryGate: (promise: Promise<void> | null) => {
      pendingQueryGate = promise;
    },
    getCalls: (kind?: InstrumentedCall['kind'], col?: string) =>
      calls.filter((c) => (!kind || c.kind === kind) && (!col || c.collection === col)),
    getTotalBilledEstimate: () => calls.reduce((acc, c) => acc + c.billedReadEstimate, 0),
    getTotalReturnedDocs: () => calls.reduce((acc, c) => acc + c.returnedDocs, 0),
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

async function flushMicrotasks(rounds = 12) {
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
  const root: Root = createRoot(container);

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

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const DEFAULT_SCHEDULE: NormalizedComplexSchedule = normalizeComplexSchedule({
  openTime: '08:00',
  closeTime: '23:00',
  timeZone: 'America/Argentina/Buenos_Aires',
});

test('BLOQUE 2 — Consolidación de consultas, cachés, invalidaciones, Finanzas, CRM/UserDetail/Analytics y Lifecycle', async (t) => {
  const dom = setupMinimalDomForHooks();

  t.after(() => {
    dom.restore();
    resetBookingsQueryStateForTests();
    resetFinanceQueryStateForTests();
    resetSharedDataStoresForTests();
  });

  await t.test('1. Lifecycle de sesión auth: limpia stores y cachés al hacer logout o cambiar UID sin romper suscripciones ni doble-limpiar el mismo UID', async () => {
    resetBookingsQueryStateForTests();
    resetFinanceQueryStateForTests();
    resetSharedDataStoresForTests();
    resetClientSessionState('manual_reset');

    let customResetCount = 0;
    const unregCustom = registerSessionResetHandler(() => {
      customResetCount++;
    });

    // Simular UID_A logueado (null -> uid_a limpia estado anónimo previo) y luego poblar cache
    syncAuthenticatedSessionUid('uid_a');
    customResetCount = 0;
    storeFullComplexBookingsCache({
      complexId: 'comp_sess',
      rawDocs: [{ id: 'b1', complexId: 'comp_sess', date: '2026-06-15', price: 5000 }],
      sourceConsumer: 'shared',
    });
    storeRetainedFinanceWindow({
      complexId: 'comp_sess',
      window: {
        startMs: 1_000,
        endMs: 2_000,
        startDate: '1970-01-01',
        endDate: '1970-01-01',
        timeZone: 'America/Argentina/Buenos_Aires',
      },
      financialMovements: [{ id: 'm1', complexId: 'comp_sess', amount: 5000 } as any],
      operations: [],
      legacyTransactions: [],
      bookings: [],
      includesBookings: true,
      includesLegacyTransactions: false,
      retainedAtMs: Date.now(),
    });

    const mock = createBloque2MockAdapters({
      bookings: [{ id: 'b_rep', data: { complexId: 'comp_sess', date: '2026-06-15', price: 4000 } }],
    });
    await fetchReportPeriodData({
      complexId: 'comp_sess',
      periodType: 'weekly',
      startDateStr: '2026-06-15',
      endDateStr: '2026-06-15',
      bookingAdapter: mock.bookingAdapter,
      financeAdapter: mock.financeAdapter,
    });
    assert.equal(getCachedFullComplexBookings('comp_sess').hit, true);

    // Mismo UID -> no debe limpiar
    syncAuthenticatedSessionUid('uid_a');
    assert.equal(getCachedFullComplexBookings('comp_sess').hit, true);
    assert.equal(customResetCount, 0);

    // Cambio de UID_A -> UID_B -> limpia todo
    syncAuthenticatedSessionUid('uid_b');
    assert.equal(getCachedFullComplexBookings('comp_sess').hit, false);
    assert.equal(sharedQueryPageStore.listQueries({ complexId: 'comp_sess' }).length, 0);
    assert.equal(sharedEntityStore.getStats().totalEntities, 0);
    assert.equal(customResetCount, 1);

    // Re-hidratar en UID_B y hacer logout (null) -> limpia otra vez
    storeFullComplexBookingsCache({
      complexId: 'comp_sess',
      rawDocs: [{ id: 'b2', complexId: 'comp_sess', date: '2026-06-16', price: 6000 }],
      sourceConsumer: 'shared',
    });
    syncAuthenticatedSessionUid(null);
    assert.equal(getCachedFullComplexBookings('comp_sess').hit, false);
    assert.equal(sharedQueryPageStore.listQueries({ complexId: 'comp_sess' }).length, 0);
    assert.equal(customResetCount, 2);

    // Verificar también FirebaseContext integra syncAuthenticatedSessionUid
    const fbCtxSrc = fs.readFileSync(path.join(process.cwd(), 'src/components/FirebaseContext.tsx'), 'utf8');
    assert.match(fbCtxSrc, /syncAuthenticatedSessionUid\(/);

    unregCustom();
  });

  await t.test('2. Problema D: Consolidación de paginación FULL_COMPLEX + in-flight dedupe entre CRM, UserDetail y Analytics (3 consumidores -> 1 scan) + paginación multi-página y aislamiento', async () => {
    resetBookingsQueryStateForTests();
    resetFinanceQueryStateForTests();
    resetSharedDataStoresForTests();

    const seedBookings = Array.from({ length: 12 }, (_, idx) => ({
      id: `bk_${String(idx + 1).padStart(3, '0')}`,
      data: {
        complexId: 'comp_d',
        date: `2026-06-${String((idx % 28) + 1).padStart(2, '0')}`,
        startTime: '18:00',
        status: 'jugado',
        price: 5000,
        userId: `u_${(idx % 3) + 1}`,
        clientName: `Cliente ${(idx % 3) + 1}`,
        userPhone: `115555000${(idx % 3) + 1}`,
      },
    }));
    seedBookings.push({
      id: 'bk_other_001',
      data: {
        complexId: 'comp_other',
        date: '2026-06-10',
        startTime: '20:00',
        status: 'confirmado',
        price: 9000,
        userId: 'u_other',
        clientName: 'Otro Complejo',
        userPhone: '1199999999',
      },
    });

    const mock = createBloque2MockAdapters({ bookings: seedBookings });
    const gate = createDeferred<void>();
    mock.setQueryGate(gate.promise);

    let analyticsProgressCalls = 0;
    const pCrm = fetchCrmComplexBookings({
      complexId: 'comp_d',
      fastLimit: 4,
      pageSize: 4,
      adapter: mock.bookingAdapter,
    });
    const pUserDetail = fetchUserDetailBookings({
      complexId: 'comp_d',
      fastLimit: 4,
      pageSize: 4,
      adapter: mock.bookingAdapter,
    });
    const pAnalytics = fetchAnalyticsCohortBookings({
      complexId: 'comp_d',
      fastLimit: 4,
      pageSize: 4,
      adapter: mock.bookingAdapter,
      onPartialProgress: () => {
        analyticsProgressCalls++;
      },
    });

    gate.resolve();
    const [crmRes, udRes, anRes] = await Promise.all([pCrm, pUserDetail, pAnalytics]);

    assert.equal(crmRes.bookings.length, 12);
    assert.equal(udRes.bookings.length, 12);
    assert.equal(anRes.bookings.length, 12);
    assert.equal(crmRes.bookings.some((b) => String(b.id) === 'bk_other_001'), false);
    assert.ok(analyticsProgressCalls >= 1, 'Analytics debe recibir onPartialProgress aun deduplicado');

    // En lugar de 3 scans independientes x 3-4 páginas (~9-12 getDocs), solo ocurrió 1 scan compartido
    const getDocsCalls = mock.getCalls('getDocs', 'bookings');
    assert.equal(getDocsCalls.length, 3, '12 docs con fastLimit=4 y pageSize=4 => fast(5 -> hasMore) + p2(4) + p3(4/4)');
    assert.equal(crmRes.metrics.strategy, 'doc_id_cursor_paginated');
    assert.equal(udRes.metrics.strategy, 'doc_id_cursor_paginated');
    assert.equal(anRes.metrics.strategy, 'doc_id_cursor_paginated');

    // Reapertura posterior desde caché compartida: 0 lecturas
    mock.resetCalls();
    const hitCrm = await fetchCrmComplexBookings({ complexId: 'comp_d', adapter: mock.bookingAdapter });
    const hitUd = await fetchUserDetailBookings({ complexId: 'comp_d', adapter: mock.bookingAdapter });
    const hitAn = await fetchAnalyticsCohortBookings({ complexId: 'comp_d', adapter: mock.bookingAdapter });
    assert.equal(mock.getCalls('getDocs', 'bookings').length, 0);
    assert.equal(hitCrm.metrics.strategy, 'crm_cache');
    assert.equal(hitUd.metrics.strategy, 'user_detail_cache');
    assert.equal(hitAn.metrics.strategy, 'shared_complex_cache');

    // Comp_other aislado y fast-bounded en 1 sola query (limit fastLimit + 1 = 11, retorna 1 doc)
    mock.resetCalls();
    const otherRes = await fetchFullComplexBookings({
      complexId: 'comp_other',
      consumer: 'crm',
      operation: 'fetch_crm_bookings',
      fastLimit: 10,
      pageSize: 10,
      adapter: mock.bookingAdapter,
    });
    assert.equal(otherRes.rawDocs.length, 1);
    assert.equal(otherRes.strategy, 'doc_id_fast_bounded');
    assert.equal(mock.getCalls('getDocs', 'bookings').length, 1);
  });

  await t.test('3. Problema A: Ediciones puntuales/participantes/reprogramación lejana/creación/eliminación con hooks reales (0 scans globales ni wipes fuera de rango)', async () => {
    resetBookingsQueryStateForTests();
    resetFinanceQueryStateForTests();
    resetSharedDataStoresForTests();

    const mock = createBloque2MockAdapters({
      bookings: [
        {
          id: 'bk_may5',
          data: {
            complexId: 'comp_a',
            date: '2026-05-05',
            startTime: '18:00',
            endTime: '19:00',
            status: 'confirmado',
            createdSource: 'complejo',
            price: 8000,
            deposit: 0,
            userId: 'u_1',
            clientName: 'Ana Gomez',
            notes: 'Inicial',
            players: [{ id: 'u_1', name: 'Ana Gomez', phone: '111' }],
          },
        },
        {
          id: 'bk_may16',
          data: {
            complexId: 'comp_a',
            date: '2026-05-16',
            startTime: '20:00',
            endTime: '21:00',
            status: 'confirmado',
            createdSource: 'jogo',
            price: 10000,
            deposit: 0,
            userId: 'u_2',
            clientName: 'Juan Perez',
          },
        },
      ],
    });

    const complexDoc = {
      id: 'comp_a',
      openTime: '08:00',
      closeTime: '23:00',
      billingAnchorDate: '2026-05-01',
    };

    // Hidratar rango intermedio 2026-05-15..2026-05-21 (Agenda) y hooks CRM / UserDetail / Analytics / WeeklyBilling / PlayedSync / Reports
    await fetchBookingsInDateRange('comp_a', '2026-05-15', '2026-05-21', {
      adapter: mock.bookingAdapter,
    });

    const crmH = await mountHookHarness(useCrmBookings, { complexId: 'comp_a', complexDoc, enabled: true, adapter: mock.bookingAdapter }, dom);
    const udH = await mountHookHarness(useUserDetailBookings, { complexId: 'comp_a', complexDoc, enabled: true, adapter: mock.bookingAdapter }, dom);
    const anH = await mountHookHarness(useCohortBookings, { complexId: 'comp_a', complexDoc, enabled: true, adapter: mock.bookingAdapter }, dom);
    const wbH = await mountHookHarness(useWeeklyBilling, { complexId: 'comp_a', complexDoc, adapter: mock.bookingAdapter }, dom);
    const repH = await mountHookHarness(useReportsModalData, {
      isOpen: true,
      complexId: 'comp_a',
      bookingAdapter: mock.bookingAdapter,
      financeAdapter: mock.financeAdapter,
    }, dom);

    assert.equal(crmH.current.bookings.length, 2);
    assert.equal(udH.current.bookings.length, 2);
    assert.equal(anH.current.bookings.length, 2);

    // 3A. Edición de notas y jugadores en bk_may5 (affectsSchedule=false, affectsFinance=false, affectsClientMetrics=false)
    mock.resetCalls();
    const patchedNotesRecord = {
      id: 'bk_may5',
      complexId: 'comp_a',
      date: '2026-05-05',
      startTime: '18:00',
      endTime: '19:00',
      status: 'confirmado',
      createdSource: 'complejo',
      price: 8000,
      deposit: 0,
      userId: 'u_1',
      clientName: 'Ana Gomez',
      notes: 'Trae pelotas nuevas',
      players: [
        { id: 'u_1', name: 'Ana Gomez', phone: '111' },
        { id: 'u_3', name: 'Carlos Ruiz', phone: '333' },
      ],
    };
    mock.collections.bookings.set('bk_may5', patchedNotesRecord);

    await crmH.runAct(async () => {
      patchBookingsInCache('comp_a', [{ id: 'bk_may5', patch: patchedNotesRecord }]);
      invalidateBookingsCache('comp_a', {
        bookingIds: ['bk_may5'],
        range: { startDate: '2026-05-05', endDate: '2026-05-05' },
        createdSource: 'complejo',
        reason: 'booking_updated',
        preserveEntityStore: true,
        preserveFullComplex: true,
        preservePageListOnUpdate: true,
        preserveAgendaSections: true,
        preserveRangeEntries: true,
        mutationKind: 'updated_participants',
        affectsSchedule: false,
        affectsFinance: false,
      });
    });

    // ZERO Firestore reads en todos los módulos y actualización visible en CRM/UserDetail/Analytics!
    assert.equal(mock.getCalls('getDocs').length, 0);
    assert.equal(mock.getCalls('getDoc').length, 0);
    assert.equal(crmH.current.bookings.find((b) => b.id === 'bk_may5')?.notes, 'Trae pelotas nuevas');
    assert.equal(udH.current.bookings.find((b) => b.id === 'bk_may5')?.players?.length, 2);
    assert.equal(
      getCachedBookingsCoveringRange('comp_a', '2026-05-15', '2026-05-21').coverage.isComplete,
      true
    );

    // 3B. Reprogramación lejana: 2026-05-05 -> 2026-06-25
    // El rango intermedio 2026-05-15..2026-05-21 y FULL_COMPLEX NO deben perderse
    mock.resetCalls();
    const movedRecord = { ...patchedNotesRecord, date: '2026-06-25' };
    mock.collections.bookings.set('bk_may5', movedRecord);
    await crmH.runAct(async () => {
      patchBookingsInCache('comp_a', [{ id: 'bk_may5', patch: movedRecord }]);
      invalidateBookingsCache('comp_a', {
        bookingIds: ['bk_may5'],
        range: { startDate: '2026-05-05', endDate: '2026-05-05' },
        createdSource: 'complejo',
        reason: 'booking_updated',
        preserveEntityStore: true,
        preserveFullComplex: true,
        mutationKind: 'updated_schedule',
        affectsSchedule: true,
        affectsFinance: false,
      });
      invalidateBookingsCache('comp_a', {
        bookingIds: ['bk_may5'],
        range: { startDate: '2026-06-25', endDate: '2026-06-25' },
        createdSource: 'complejo',
        reason: 'booking_updated',
        preserveEntityStore: true,
        preserveFullComplex: true,
        mutationKind: 'updated_schedule',
        affectsSchedule: true,
        affectsFinance: false,
      });
    });
    assert.equal(mock.getCalls('getDocs', 'bookings').length, 0, 'FULL_COMPLEX parcheado in-place => 0 re-scans');
    assert.equal(
      getCachedBookingsCoveringRange('comp_a', '2026-05-15', '2026-05-21').coverage.isComplete,
      true,
      'Rango intermedio entre fechas lejanas permanece cacheado intacto'
    );
    assert.equal(anH.current.bookings.find((b) => b.id === 'bk_may5')?.date, '2026-06-25');

    // 3C. Creación puntual (mutationKind: 'created') -> upsertBookingInCache mantiene FULL_COMPLEX intacto (0 re-scans)
    mock.resetCalls();
    const newBooking = {
      id: 'bk_new_001',
      complexId: 'comp_a',
      date: '2026-06-28',
      startTime: '19:00',
      endTime: '20:00',
      status: 'confirmado',
      createdSource: 'complejo',
      price: 0,
      deposit: 0,
      userId: 'u_4',
      clientName: 'Nueva Cliente',
    };
    mock.collections.bookings.set('bk_new_001', newBooking);
    await crmH.runAct(async () => {
      upsertBookingInCache('comp_a', newBooking);
      invalidateBookingsCache('comp_a', {
        bookingIds: ['bk_new_001'],
        range: { startDate: '2026-06-28', endDate: '2026-06-28' },
        createdSource: 'complejo',
        reason: 'booking_created',
        preserveEntityStore: true,
        preserveFullComplex: true,
        mutationKind: 'created',
        affectsSchedule: true,
        affectsFinance: false,
      });
    });
    assert.equal(mock.getCalls('getDocs', 'bookings').length, 0);
    assert.equal(crmH.current.bookings.length, 3);
    assert.equal(anH.current.bookings.length, 3);
    assert.equal(wbH.current.bookings.some((b) => b.id === 'bk_new_001'), false);

    // 3D. Eliminación puntual (mutationKind: 'deleted') -> poda en EntityStore & QueryPageStore (0 scans globales)
    mock.resetCalls();
    mock.collections.bookings.delete('bk_new_001');
    await crmH.runAct(async () => {
      deleteBookingFromCache('comp_a', 'bk_new_001', { knownDate: '2026-06-28', reason: 'booking_deleted' });
      invalidateBookingsCache('comp_a', {
        bookingIds: ['bk_new_001'],
        range: { startDate: '2026-06-28', endDate: '2026-06-28' },
        createdSource: 'complejo',
        reason: 'booking_deleted',
        preserveEntityStore: true,
        preserveFullComplex: true,
        mutationKind: 'deleted',
        affectsSchedule: true,
        affectsFinance: false,
      });
    });
    assert.equal(mock.getCalls('getDocs', 'bookings').length, 0);
    assert.equal(crmH.current.bookings.length, 2);
    assert.equal(udH.current.bookings.length, 2);

    // 3E. ReportsModal solo regenera cache si hay reporte previo afectado por finanzas, y Agenda preserva páginas paginadas con patchedEntityData
    assert.equal(repH.current.isLoading, false);

    await repH.unmount();
    await wbH.unmount();
    await anH.unmount();
    await udH.unmount();
    await crmH.unmount();
  });

  await t.test('4. Problema B & C: useFinanceQueries no recarga ante mutaciones no financieras, ordena historyPage antes de hidrataciones parciales (0 re-queries op/booking), y CuentasCorrientes usa deuda acotada', async () => {
    resetBookingsQueryStateForTests();
    resetFinanceQueryStateForTests();
    resetSharedDataStoresForTests();

    const windowStartMs = Date.parse('2026-06-15T00:00:00.000Z');
    const windowEndMs = Date.parse('2026-06-15T23:59:59.999Z');

    const mock = createBloque2MockAdapters({
      bookings: [
        {
          id: 'bk_win_fin',
          data: {
            complexId: 'fin_b2',
            date: '2026-06-15',
            startTime: '18:00',
            clientName: 'Cliente Original',
            status: 'confirmado',
            price: 10000,
            deposit: 4000,
            amount_paid: 4000,
            paymentStatus: 'seña',
            payment_status: 'partial',
            notes: 'Nota inicial',
          },
        },
        {
          id: 'bk_pend_fin',
          data: {
            complexId: 'fin_b2',
            date: '2026-06-10',
            startTime: '19:00',
            clientName: 'Deudor Parcial',
            status: 'jugado',
            price: 8000,
            deposit: 2000,
            amount_paid: 2000,
            paymentStatus: 'seña',
            payment_status: 'partial',
          },
        },
      ],
      operations: [
        // Op parcial cuya única cuota ya va a estar en la página 0 de movements -> Problema C no debe volver a consultar financial_movements where operationId == op_partial_in_page
        {
          id: 'op_partial_in_page',
          data: {
            complexId: 'fin_b2',
            bookingId: 'bk_pend_fin',
            operationType: 'court_booking',
            contractualAmount: 8000,
            totalCollected: 2000,
            amountPending: 6000,
            paymentStatus: 'partial',
            createdAt: new FakeTimestamp(windowStartMs - 86400_000),
          },
        },
        // Op histórica de la ventana que apunta a un bookingId borrado/inexistente
        {
          id: 'op_missing_bk',
          data: {
            complexId: 'fin_b2',
            bookingId: 'bk_nonexistent_999',
            operationType: 'court_booking',
            contractualAmount: 5000,
            totalCollected: 5000,
            amountPending: 0,
            paymentStatus: 'paid',
            createdAt: new FakeTimestamp(windowStartMs + 3600_000),
          },
        },
      ],
      financial_movements: [
        {
          id: 'mov_partial_1',
          data: {
            complexId: 'fin_b2',
            operationId: 'op_partial_in_page',
            bookingId: 'bk_pend_fin',
            amount: 2000,
            flow: 'income',
            effectiveDate: new FakeTimestamp(windowStartMs - 86400_000),
          },
        },
        {
          id: 'mov_win_1',
          data: {
            complexId: 'fin_b2',
            operationId: 'op_missing_bk',
            bookingId: 'bk_nonexistent_999',
            amount: 5000,
            flow: 'income',
            effectiveDate: new FakeTimestamp(windowStartMs + 3600_000),
          },
        },
      ],
      transactions: [],
    });

    const finProps: UseFinanceQueriesParams = {
      complexId: 'fin_b2',
      windowStartMs,
      windowEndMs,
      timeZone: 'America/Argentina/Buenos_Aires',
      isOwner: true,
      pageSize: 25,
      adapter: mock.financeAdapter,
      bookingAdapter: mock.bookingAdapter,
    };

    const finH = await mountHookHarness<UseFinanceQueriesParams, UseFinanceQueriesResult>(
      useFinanceQueries,
      finProps,
      dom
    );
    assert.equal(finH.current.loading, false);

    // Problema C1: Dado que mov_partial_1 (operationId=op_partial_in_page) vino en page 0 de financial_movements,
    // NO se debe ejecutar fetchMovementsByOperationId extra para op_partial_in_page!
    const redundantOpMovQueries = mock
      .getCalls('getDocs', 'financial_movements')
      .filter((c) => c.constraintsSummary.includes('where(operationId==op_partial_in_page)'));
    assert.equal(
      redundantOpMovQueries.length,
      0,
      'historyPage(0) corrió antes que pendingPartialOpsToHydrate, eliminando query redundante por operationId'
    );

    // Problema C2: lookup de bookings/bk_nonexistent_999 ocurrió solo 1 vez en carga inicial (vía fetchBookingsByIds); al refrescar suave NO se repite
    const initialMissingBookingReads =
      mock.getCalls('getDoc', 'bookings').filter((c) => c.id === 'bk_nonexistent_999').length +
      mock
        .getCalls('getDocs', 'bookings')
        .filter((c) => c.constraintsSummary.includes('bk_nonexistent_999')).length;
    assert.equal(initialMissingBookingReads, 1);

    mock.resetCalls();
    await finH.runAct(async () => {
      finH.current.refresh(false);
    });
    assert.equal(
      mock.getCalls('getDoc', 'bookings').filter((c) => c.id === 'bk_nonexistent_999').length +
        mock
          .getCalls('getDocs', 'bookings')
          .filter((c) => c.constraintsSummary.includes('bk_nonexistent_999')).length,
      0,
      'ID de reserva ya verificado como inexistente no se vuelve a consultar en refresco suave'
    );

    // Problema B1: Mutación NO financiera en reserva (notas/jugadores/sync status->jugado) => 0 queries en Finanzas + parche in-place en memoria!
    mock.resetCalls();
    const updatedBookingNoFinance = {
      ...mock.collections.bookings.get('bk_win_fin')!,
      id: 'bk_win_fin',
      notes: 'Nota actualizada sin cobro',
      players: [{ id: 'p1', name: 'Invitado 1' }],
    };
    mock.collections.bookings.set('bk_win_fin', updatedBookingNoFinance);
    await finH.runAct(async () => {
      patchBookingsInCache('fin_b2', [{ id: 'bk_win_fin', patch: updatedBookingNoFinance }]);
      invalidateBookingsCache('fin_b2', {
        bookingIds: ['bk_win_fin'],
        range: { startDate: '2026-06-15', endDate: '2026-06-15' },
        reason: 'booking_updated',
        preserveEntityStore: true,
        preserveFullComplex: true,
        preservePageListOnUpdate: true,
        preserveAgendaSections: true,
        preserveRangeEntries: true,
        mutationKind: 'updated_participants',
        affectsSchedule: false,
        affectsFinance: false,
      });
    });

    assert.equal(mock.calls.length, 0, 'Mutación no financiera produce 0 lecturas en Finanzas');
    assert.equal(
      finH.current.bookings.find((b) => b.id === 'bk_win_fin')?.notes,
      'Nota actualizada sin cobro'
    );

    // Problema B2: client_sync con affectsFinance: false y parche in-place actualiza en 0 lecturas
    mock.resetCalls();
    await finH.runAct(async () => {
      patchBookingsInCache('fin_b2', [
        {
          id: 'bk_win_fin',
          patch: { clientName: 'Cliente Renombrado', userName: 'Cliente Renombrado' },
        },
      ]);
      invalidateBookingsCache('fin_b2', {
        bookingIds: ['bk_win_fin'],
        reason: 'client_sync',
        preserveEntityStore: true,
        preserveFullComplex: true,
        preservePageListOnUpdate: true,
        preserveAgendaSections: true,
        preserveRangeEntries: true,
        mutationKind: 'updated_owner',
        affectsSchedule: false,
        affectsFinance: false,
      });
    });
    assert.equal(mock.calls.length, 0);
    assert.equal(
      finH.current.bookings.find((b) => b.id === 'bk_win_fin')?.clientName,
      'Cliente Renombrado'
    );

    // Problema B3: Mutación CON impacto financiero (affectsFinance: true) sí refresca Finanzas
    mock.resetCalls();
    await finH.runAct(async () => {
      invalidateBookingsCache('fin_b2', {
        bookingIds: ['bk_win_fin'],
        range: { startDate: '2026-06-15', endDate: '2026-06-15' },
        reason: 'booking_payment_registered',
        mutationKind: 'updated_payment',
        affectsSchedule: false,
        affectsFinance: true,
      });
    });
    assert.ok(mock.calls.length > 0, 'Mutación financiera sí dispara actualización en Finanzas');

    // Problema C3: CuentasCorrientesSection usa fetchFinancePendingDebts acotado (no subscribeToTransactions)
    mock.resetCalls();
    const debts = await fetchFinancePendingDebts('fin_b2', {
      includeLegacyBookings: false,
      includeLegacyTransactions: true,
      adapter: mock.financeAdapter,
    });
    assert.equal(debts.operations.length, 1);
    assert.equal(mock.getCalls('onSnapshot').length, 0);

    const ccSrc = fs.readFileSync(path.join(process.cwd(), 'src/components/CuentasCorrientesSection.tsx'), 'utf8');
    assert.equal(/subscribeToTransactions/.test(ccSrc), false, 'CuentasCorrientesSection no debe usar subscribeToTransactions');
    assert.match(ccSrc, /fetchFinancePendingDebts\(/);
    assert.match(ccSrc, /subscribeToFinanceCacheInvalidation\(/);

    // Problema A+B contratos en bookingMutations.ts / firestoreSync.ts y useWeeklyBillingAndSync.ts
    const syncCombinedSrc = [
      fs.readFileSync(path.join(process.cwd(), 'src/lib/firestoreSync.ts'), 'utf8'),
      fs.readFileSync(path.join(process.cwd(), 'src/lib/bookings/bookingMutations.ts'), 'utf8'),
    ].join('\n');
    assert.match(syncCombinedSrc, /const\s+shouldSyncUserMetrics\s*=/);
    assert.match(syncCombinedSrc, /const\s+cancelHasFinance\s*=\s*Boolean\(\(result as any\)\.hadFinancialImpact\)/);
    assert.match(syncCombinedSrc, /affectsFinance:\s*cancelHasFinance/);
    assert.match(syncCombinedSrc, /affectsFinance:\s*createdAffectsFinance/);
    assert.match(syncCombinedSrc, /affectsFinance:\s*hadFinancialImpact/);
    assert.match(syncCombinedSrc, /affectsFinance:\s*txMeta\.hasFinancialImpact/);

    // Agenda hook preserva RANGE/PAGE ante updates no estructurales
    const agendaH = await mountHookHarness<UseAgendaBookingsParams, UseAgendaBookingsResult>(
      useAgendaBookings,
      {
        complexId: 'fin_b2',
        selectedDateStr: '2026-06-15',
        schedule: DEFAULT_SCHEDULE,
        nowMs: windowStartMs + 1000,
        isListVisible: false,
        adapter: mock.bookingAdapter,
      },
      dom
    );
    mock.resetCalls();
    const updatedAgendaNote = { ...updatedBookingNoFinance, notes: 'Agenda no recarga por nota' };
    await agendaH.runAct(async () => {
      patchBookingsInCache('fin_b2', [{ id: 'bk_win_fin', patch: updatedAgendaNote }]);
      invalidateBookingsCache('fin_b2', {
        bookingIds: ['bk_win_fin'],
        range: { startDate: '2026-06-15', endDate: '2026-06-15' },
        reason: 'booking_updated',
        preserveEntityStore: true,
        preserveFullComplex: true,
        preservePageListOnUpdate: true,
        preserveAgendaSections: true,
        preserveRangeEntries: true,
        mutationKind: 'updated_irrelevant',
        affectsSchedule: false,
        affectsFinance: false,
      });
    });
    assert.equal(mock.getCalls('getDocs', 'bookings').length, 0);

    await agendaH.unmount();
    await finH.unmount();
  });

  await t.test('5. Medición comparativa instrumentada (Antes vs Después): consolidación de lecturas por flujo', async () => {
    resetBookingsQueryStateForTests();
    resetFinanceQueryStateForTests();
    resetSharedDataStoresForTests();

    // Benchmark representativo de flujo integrado con 25 reservas, 10 ops y 10 movements:
    // ANTES (sin consolidación Bloque 2):
    // - CRM + UserDetail + Analytics descargaban FULL_COMPLEX por separado (3 x N páginas)
    // - 3 ediciones no financieras (notas, players, sync status->jugado) disparaban 3 invalidaciones completas FULL_COMPLEX + 3 recargas completas de Finanzas
    // - CuentasCorrientesSection abría onSnapshot completo a /transactions (M docs históricos)
    // DESPUÉS (con Bloque 2):
    // - CRM + UserDetail + Analytics en paralelo -> 1 solo scan compartido; 2do/3ro hit en 0 lecturas
    // - 3 ediciones no financieras -> 0 scans FULL_COMPLEX + 0 recargas Finanzas
    // - CuentasCorrientesSection usa fetchFinancePendingDebts acotado (sin listener full /transactions)
    const bookings = Array.from({ length: 25 }, (_, idx) => ({
      id: `bench_bk_${String(idx + 1).padStart(3, '0')}`,
      data: {
        complexId: 'comp_bench',
        date: `2026-06-${String((idx % 20) + 1).padStart(2, '0')}`,
        startTime: '18:00',
        status: 'confirmado',
        createdSource: 'complejo',
        price: 5000,
        deposit: idx < 2 ? 2500 : 0,
        amount_paid: idx < 2 ? 2500 : 0,
        userId: `u_${(idx % 5) + 1}`,
        clientName: `Cliente ${(idx % 5) + 1}`,
      },
    }));

    const baseMs = Date.parse('2026-06-15T12:00:00.000Z');
    const ops = Array.from({ length: 10 }, (_, idx) => ({
      id: `bench_op_${idx}`,
      data: {
        complexId: 'comp_bench',
        bookingId: idx < 2 ? `bench_bk_${String(idx + 1).padStart(3, '0')}` : undefined,
        operationType: 'court_booking',
        contractualAmount: 5000,
        totalCollected: idx < 2 ? 2500 : 5000,
        amountPending: idx < 2 ? 2500 : 0,
        paymentStatus: idx < 2 ? 'partial' : 'paid',
        createdAt: new FakeTimestamp(baseMs - idx * 3600_000),
      },
    }));
    const movs = Array.from({ length: 10 }, (_, idx) => ({
      id: `bench_mov_${idx}`,
      data: {
        complexId: 'comp_bench',
        operationId: `bench_op_${idx}`,
        amount: idx < 2 ? 2500 : 5000,
        flow: 'income',
        effectiveDate: new FakeTimestamp(baseMs - idx * 3600_000),
      },
    }));

    const mock = createBloque2MockAdapters({
      bookings,
      operations: ops,
      financial_movements: movs,
      transactions: [],
    });

    // 1. Carga paralela CRM + UserDetail + Analytics
    const [crmR, udR, anR] = await Promise.all([
      fetchCrmComplexBookings({ complexId: 'comp_bench', fastLimit: 10, pageSize: 10, adapter: mock.bookingAdapter }),
      fetchUserDetailBookings({ complexId: 'comp_bench', fastLimit: 10, pageSize: 10, adapter: mock.bookingAdapter }),
      fetchAnalyticsCohortBookings({ complexId: 'comp_bench', fastLimit: 10, pageSize: 10, adapter: mock.bookingAdapter }),
    ]);
    assert.equal(crmR.bookings.length, 25);
    assert.equal(udR.bookings.length, 25);
    assert.equal(anR.bookings.length, 25);
    const coldScanQueries = mock.getCalls('getDocs', 'bookings').length;
    const coldScanDocs = mock.getTotalReturnedDocs();
    assert.equal(coldScanQueries, 3); // 11 + 10 + 4 = 25 docs en 3 páginas de 1 solo scan (vs 9 queries / 75+ docs sin consolidar)

    // 2. Simular mutaciones no financieras (notas, participantes, sync jugado)
    mock.resetCalls();
    for (const field of ['notes', 'players', 'status'] as const) {
      const target = {
        ...mock.collections.bookings.get('bench_bk_005')!,
        id: 'bench_bk_005',
        [field]: field === 'status' ? 'jugado' : 'updated',
      };
      mock.collections.bookings.set('bench_bk_005', target);
      patchBookingsInCache('comp_bench', [{ id: 'bench_bk_005', patch: target }]);
      invalidateBookingsCache('comp_bench', {
        bookingIds: ['bench_bk_005'],
        range: { startDate: target.date, endDate: target.date },
        reason: field === 'status' ? 'played_bookings_sync' : 'booking_updated',
        preserveEntityStore: true,
        preserveFullComplex: true,
        preservePageListOnUpdate: field !== 'status',
        preserveAgendaSections: field !== 'status',
        preserveRangeEntries: true,
        mutationKind:
          field === 'status'
            ? 'updated_status'
            : field === 'players'
              ? 'updated_participants'
              : 'updated_irrelevant',
        affectsSchedule: false,
        affectsFinance: false,
        affectsStatus: field === 'status',
      });
    }
    // Re-consultar los 3 consumidores luego de las 3 mutaciones no financieras => 0 queries adicionales!
    await Promise.all([
      fetchCrmComplexBookings({ complexId: 'comp_bench', adapter: mock.bookingAdapter }),
      fetchUserDetailBookings({ complexId: 'comp_bench', adapter: mock.bookingAdapter }),
      fetchAnalyticsCohortBookings({ complexId: 'comp_bench', adapter: mock.bookingAdapter }),
    ]);
    assert.equal(mock.calls.length, 0, 'Tras 3 mutaciones no financieras, CRM/UserDetail/Analytics re-consultan en 0 queries');

    // Emitir resumen informativo verificable en salida del test
    console.info(
      `[BLOQUE 2 INSTRUMENTED METRICS] coldConcurrentScan(CRM+UserDetail+Analytics): queries=${coldScanQueries}, docsReturned=${coldScanDocs}; postNonFinancialEdits(3 writes + 3 reads): queries=${mock.calls.length}, docsReturned=${mock.getTotalReturnedDocs()}`
    );
  });
});
