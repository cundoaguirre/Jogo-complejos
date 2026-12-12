import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import React from 'react';
import { createRoot, type Root } from 'react-dom/client';
import {
  resetSharedDataStoresForTests,
  sharedEntityStore,
  sharedInFlightCoordinator,
  sharedQueryPageStore,
} from '../src/shared/data';
import {
  BOOKING_QUERY_NAMESPACES,
  deleteBookingFromCache,
  fetchBookingsInDateRange,
  fetchBookingsPage,
  getCachedBookingsCoveringRange,
  invalidateBookingsCache,
  markBookingsCacheStale,
  patchBookingsInCache,
  resetBookingsQueryStateForTests,
  storeBillingJogoBookingsCache,
  storeRetainedRangeSnapshot,
  subscribeToBookingsCacheInvalidation,
  upsertBookingInCache,
  type BookingQueryAdapter,
} from '../src/lib/bookings';
import {
  deleteFinanceEntityFromCache,
  fetchFinanceWindowData,
  fetchMovementsByOperationId,
  FINANCE_QUERY_NAMESPACES,
  getCachedFinanceHistoryQuery,
  getCachedFinanceWindowCoveringRange,
  getCachedPendingDebts,
  invalidateFinanceCache,
  patchFinanceEntityInCache,
  resetFinanceQueryStateForTests,
  upsertFinanceEntityInCache,
  type FinanceQueryAdapter,
} from '../src/lib/financeQueries';
import {
  fetchMovementsForPlayerOperation,
  fetchPlayerCommercialFinanceData,
  resetUserDetailFinanceCacheForTests,
  USER_DETAIL_FINANCE_NAMESPACE,
} from '../src/lib/userDetailFinanceQueries';
import { useUserDetailFinance } from '../src/modules/crm/useUserDetailFinance';
import { useAgendaBookings, type UseAgendaBookingsParams, type UseAgendaBookingsResult } from '../src/modules/agenda/hooks/useAgendaBookings';
import { useFinanceQueries, type UseFinanceQueriesParams, type UseFinanceQueriesResult } from '../src/modules/finance/hooks/useFinanceQueries';
import { unifyMovements } from '../src/modules/finance/domain/movements';
import { buildFinanceViewSnapshot } from '../src/modules/finance/domain/summary';
import { getPeriodRange } from '../src/modules/finance/domain/period';
import {
  fetchClosedPeriodJogoBookings,
  syncPlayedBookingsFromFirestore,
} from '../src/lib/weeklyBillingQueries';
import {
  fetchReportPeriodData,
  hydrateMissingReportLinkedBookings,
  REPORT_PERIOD_NAMESPACE,
} from '../src/lib/reportQueries';
import { normalizeComplexSchedule, type NormalizedComplexSchedule } from '../src/shared/temporal';

const TEST_TZ = 'America/Argentina/Buenos_Aires';
const TEST_SCHEDULE: NormalizedComplexSchedule = normalizeComplexSchedule({
  timeZone: TEST_TZ,
  openTime: '08:00',
  closeTime: '23:00',
});

class FakeTimestamp {
  constructor(private readonly ms: number) {}
  toMillis() {
    return this.ms;
  }
  toDate() {
    return new Date(this.ms);
  }
}

function makeTs(iso: string) {
  return new FakeTimestamp(Date.parse(iso));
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

interface MockConstraint {
  type: 'where' | 'orderBy' | 'limit' | 'startAfter';
  field?: string;
  op?: string;
  value?: unknown;
  direction?: 'asc' | 'desc';
  limitCount?: number;
  cursor?: any;
}

function createStage2MockAdapters(seed?: {
  bookings?: Array<{ id: string; data: Record<string, any> }>;
  operations?: Array<{ id: string; data: Record<string, any> }>;
  financial_movements?: Array<{ id: string; data: Record<string, any> }>;
  transactions?: Array<{ id: string; data: Record<string, any> }>;
}) {
  const collections: Record<string, Map<string, Record<string, any>>> = {
    bookings: new Map((seed?.bookings ?? []).map((d) => [d.id, { ...d.data }])),
    operations: new Map((seed?.operations ?? []).map((d) => [d.id, { ...d.data }])),
    financial_movements: new Map((seed?.financial_movements ?? []).map((d) => [d.id, { ...d.data }])),
    transactions: new Map((seed?.transactions ?? []).map((d) => [d.id, { ...d.data }])),
  };

  const calls: Array<{
    kind: 'getDoc' | 'getDocs' | 'onSnapshot' | 'batchCommit';
    collection: string;
    id?: string;
    constraints?: MockConstraint[];
    docsReturned?: number;
  }> = [];
  const activeUnsubs = new Set<string>();
  let snapSeq = 0;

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
        const isTsValue = c.value instanceof FakeTimestamp || typeof (c.value as any)?.toMillis === 'function';
        rows = rows.filter((row) => {
          const rawVal = c.field === '__name__' ? row.id : row.data[c.field!];
          if (c.op === '==') return rawVal === c.value;
          if (c.op === 'in' && Array.isArray(c.value)) return c.value.includes(rawVal);

          if ((c.op === '>=' || c.op === '<=' || c.op === '<' || c.op === '>') && (isTsValue || typeof c.value === 'string')) {
            if (isTsValue && typeof rawVal === 'string') return false;
            if (!isTsValue && typeof c.value === 'string' && (rawVal instanceof FakeTimestamp || typeof (rawVal as any)?.toMillis === 'function')) {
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
          return false;
        });
      }
    }

    const orderBys = constraints.filter((c) => c.type === 'orderBy' && c.field);
    if (orderBys.length > 0) {
      rows.sort((ra, rb) => {
        for (const ob of orderBys) {
          const av = toComparable(ob.field === '__name__' ? ra.id : ra.data[ob.field!]);
          const bv = toComparable(ob.field === '__name__' ? rb.id : rb.data[ob.field!]);
          if (av === bv) continue;
          if (av === null) return ob.direction === 'desc' ? 1 : -1;
          if (bv === null) return ob.direction === 'desc' ? -1 : 1;
          const cmp = av < bv ? -1 : 1;
          return ob.direction === 'desc' ? -cmp : cmp;
        }
        return 0;
      });
    }

    const startAfter = constraints.find((c) => c.type === 'startAfter');
    if (startAfter && startAfter.cursor) {
      const cursorId = typeof startAfter.cursor === 'string' ? startAfter.cursor : startAfter.cursor.id;
      const idx = rows.findIndex((r) => r.id === cursorId);
      if (idx >= 0) {
        rows = rows.slice(idx + 1);
      } else if (orderBys.length > 0) {
        const cursorData = typeof startAfter.cursor?.data === 'function' ? startAfter.cursor.data() : undefined;
        rows = rows.filter((r) => {
          for (const ob of orderBys) {
            const av = toComparable(ob.field === '__name__' ? r.id : r.data[ob.field!]);
            const cv = toComparable(ob.field === '__name__' ? cursorId : cursorData?.[ob.field!]);
            if (av === cv) continue;
            if (av === null) return ob.direction === 'desc';
            if (cv === null) return ob.direction !== 'desc';
            return ob.direction === 'desc' ? av < cv : av > cv;
          }
          return false;
        });
      }
    }

    const limitC = constraints.find((c) => c.type === 'limit');
    if (limitC && typeof limitC.limitCount === 'number') {
      rows = rows.slice(0, limitC.limitCount);
    }

    return rows.map((r) => makeDocSnap(colName, r.id, r.data));
  };

  const baseAdapter = {
    db: { __mock: true },
    Timestamp: FakeTimestamp,
    timestampFromMillis: (ms: number) => new FakeTimestamp(ms),
    collection: (_db: any, colName: string) => ({ __col: colName }),
    doc: (_db: any, colName: string, id: string) => ({ __col: colName, id }),
    documentId: () => '__name__',
    where: (field: string, op: string, value: unknown): MockConstraint => ({ type: 'where', field, op, value }),
    orderBy: (field: string, direction: 'asc' | 'desc' = 'asc'): MockConstraint => ({ type: 'orderBy', field, direction }),
    limit: (limitCount: number): MockConstraint => ({ type: 'limit', limitCount }),
    startAfter: (cursor: any): MockConstraint => ({ type: 'startAfter', cursor }),
    query: (colRef: any, ...constraints: MockConstraint[]) => ({ __col: colRef.__col, constraints }),
    getDoc: async (docRef: any) => {
      const store = collections[docRef.__col] ?? new Map();
      const data = store.get(docRef.id);
      calls.push({ kind: 'getDoc', collection: docRef.__col, id: docRef.id, docsReturned: data ? 1 : 0 });
      return makeDocSnap(docRef.__col, docRef.id, data);
    },
    getDocs: async (q: any) => {
      const docs = evaluateQuery(q.__col, q.constraints ?? []);
      calls.push({
        kind: 'getDocs',
        collection: q.__col,
        constraints: q.constraints ?? [],
        docsReturned: docs.length,
      });
      return { docs, empty: docs.length === 0, size: docs.length };
    },
    onSnapshot: (q: any, onNext: any) => {
      const snapId = `snap_${++snapSeq}`;
      activeUnsubs.add(snapId);
      const docs = evaluateQuery(q.__col, q.constraints ?? []);
      calls.push({
        kind: 'onSnapshot',
        collection: q.__col,
        constraints: q.constraints ?? [],
        docsReturned: docs.length,
      });
      onNext({ docs, metadata: { fromCache: false } });
      return () => {
        activeUnsubs.delete(snapId);
      };
    },
  };

  const batchWriteAdapter = {
    db: { __mock: true },
    doc: (_db: any, colName: string, id: string) => ({ __col: colName, id }),
    serverTimestamp: () => 'SERVER_TS',
    writeBatch: () => {
      const ops: Array<{ col: string; id: string; data: Record<string, any> }> = [];
      return {
        update: (ref: any, data: Record<string, any>) => {
          ops.push({ col: ref.__col, id: ref.id, data });
        },
        commit: async () => {
          for (const op of ops) {
            const store = collections[op.col];
            const existing = store?.get(op.id);
            if (store && existing) {
              store.set(op.id, { ...existing, ...op.data });
            }
          }
          calls.push({ kind: 'batchCommit', collection: 'bookings', docsReturned: ops.length });
        },
      };
    },
  };

  return {
    bookingAdapter: baseAdapter as unknown as BookingQueryAdapter,
    financeAdapter: baseAdapter as unknown as FinanceQueryAdapter,
    batchWriteAdapter: batchWriteAdapter as any,
    collections,
    calls,
    getActiveSnapshotCount: () => activeUnsubs.size,
    getTotalDocsRead: () =>
      calls.reduce((sum, c) => sum + (c.kind === 'batchCommit' ? 0 : c.docsReturned ?? 0), 0),
    getQueryCount: (kind?: 'getDoc' | 'getDocs' | 'onSnapshot', col?: string) =>
      calls.filter((c) => (!kind || c.kind === kind) && (!col || c.collection === col)).length,
    resetCalls: () => {
      calls.length = 0;
    },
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
    document: doc,
    cleanup: () => {
      (globalThis as any).IS_REACT_ACT_ENVIRONMENT = prev.IS_REACT_ACT_ENVIRONMENT;
      (globalThis as any).document = prev.document;
      (globalThis as any).window = prev.window;
      (globalThis as any).Node = prev.Node;
      (globalThis as any).Element = prev.Element;
      (globalThis as any).HTMLElement = prev.HTMLElement;
    },
  };
}

async function flushReact(cycles = 6) {
  const { act } = await import('react');
  for (let i = 0; i < cycles; i++) {
    await act(async () => {
      await new Promise((r) => setTimeout(r, 8));
    });
  }
}

async function mountHookHarness<P, R>(
  useHook: (props: P) => R,
  initialProps: P,
  dom: ReturnType<typeof setupMinimalDomForHooks>
) {
  const { act } = await import('react');
  const container = dom.document.createElement('div');
  dom.document.body.appendChild(container);
  let latest!: R;
  let currentProps = initialProps;

  function Harness({ hookProps }: { hookProps: P }) {
    latest = useHook(hookProps);
    return null;
  }

  let root: Root | null = null;
  await act(async () => {
    root = createRoot(container);
    root.render(React.createElement(Harness, { hookProps: currentProps }));
  });
  await flushReact();

  return {
    get current() {
      return latest;
    },
    async rerender(nextProps: P) {
      currentProps = nextProps;
      await act(async () => {
        root!.render(React.createElement(Harness, { hookProps: currentProps }));
      });
      await flushReact();
    },
    async actRun(fn: () => Promise<any> | any) {
      await act(async () => {
        await fn();
      });
      await flushReact();
    },
    async unmount() {
      await act(async () => {
        root?.unmount();
      });
      await flushReact(2);
    },
  };
}

function resetAllStage2State() {
  resetSharedDataStoresForTests();
  resetBookingsQueryStateForTests();
  resetFinanceQueryStateForTests();
  resetUserDetailFinanceCacheForTests();
}

test('ETAPA 2 — Integración transversal, eliminación de lecturas innecesarias y consistencia de caché', async (t) => {
  const dom = setupMinimalDomForHooks();
  t.after(() => {
    dom.cleanup();
    resetAllStage2State();
  });

  await t.test('1. Prioridad 1 & Escenario C: 0 listeners globales en App/modales y 0 lecturas con UserDetailModal cerrado', async () => {
    resetAllStage2State();
    const repoRoot = process.cwd();

    const filesToAudit = [
      'src/App.tsx',
      'src/components/CuentasCorrientesSection.tsx',
      'src/components/PendingSettleModal.tsx',
      'src/components/OperationTicketCardModal.tsx',
      'src/components/MostradorBottomSheet.tsx',
      'src/components/TicketModal.tsx',
    ];
    for (const rel of filesToAudit) {
      const content = fs.readFileSync(path.join(repoRoot, rel), 'utf8');
      assert.equal(
        /subscribeToComplexOperations|subscribeToComplexFinancialMovements|subscribeToComplexTransactions/.test(content),
        false,
        `${rel} no debe suscribirse a colecciones globales de Finanzas`
      );
    }

    const mock = createStage2MockAdapters({
      operations: [
        { id: 'op_juan_1', data: { complexId: 'c1', userId: 'u_juan', userName: 'Juan', contractualAmount: 5000, totalCollected: 5000, amountPending: 0, createdAt: makeTs('2026-06-10T10:00:00.000Z') } },
        { id: 'op_other_1', data: { complexId: 'c1', userId: 'u_pedro', userName: 'Pedro', contractualAmount: 9000, totalCollected: 9000, amountPending: 0, createdAt: makeTs('2026-06-10T11:00:00.000Z') } },
      ],
      transactions: [
        { id: 'tx_juan_1', data: { complexId: 'c1', clientId: 'u_juan', amount: 1500, paymentStatus: 'fiado', debtAmount: 1500, createdAt: makeTs('2026-05-01T10:00:00.000Z') } },
      ],
      financial_movements: [
        { id: 'mov_juan_1', data: { complexId: 'c1', operationId: 'op_juan_1', amount: 5000, flow: 'income', createdAt: makeTs('2026-06-10T10:00:00.000Z') } },
      ],
    });

    // Modal cerrado (enabled: false) => 0 lecturas
    const harness = await mountHookHarness(
      (props: { enabled: boolean }) =>
        useUserDetailFinance({
          complexId: 'c1',
          user: { id: 'u_juan', name: 'Juan', phone: '1155550001' },
          enabled: props.enabled,
          adapter: mock.financeAdapter,
          bookingAdapter: mock.bookingAdapter,
        }),
      { enabled: false },
      dom
    );
    assert.equal(mock.calls.length, 0, 'Con UserDetailModal cerrado debe ejecutar 0 lecturas');

    // Abrir modal => solo consultas acotadas al jugador, 0 onSnapshot
    await harness.rerender({ enabled: true });
    assert.equal(mock.getQueryCount('onSnapshot'), 0, 'UserDetailFinance no abre listeners');
    assert.ok(harness.current.operations.some((o) => o.id === 'op_juan_1'));
    assert.equal(harness.current.operations.some((o) => o.id === 'op_other_1'), false, 'No carga operaciones de otros jugadores');
    assert.ok(harness.current.legacyTransactions.some((tx) => tx.id === 'tx_juan_1'));

    const readsAfterOpen = mock.calls.length;
    assert.ok(readsAfterOpen > 0);

    // Cerrar y reabrir => reuse total desde sharedQueryPageStore (0 lecturas adicionales)
    await harness.rerender({ enabled: false });
    await harness.rerender({ enabled: true });
    assert.equal(mock.calls.length, readsAfterOpen, 'Reabrir modal del mismo jugador usa caché sin nuevas lecturas');

    // Al abrir ticket de operación, hidrata movimientos puntuales sin listeners globales
    const movs = await fetchMovementsForPlayerOperation('c1', { id: 'op_juan_1' }, { adapter: mock.financeAdapter });
    assert.equal(movs.length, 1);

    // Caché almacenada bajo sharedQueryPageStore
    const entries = sharedQueryPageStore.listQueries({
      complexId: 'c1',
      namespace: USER_DETAIL_FINANCE_NAMESPACE,
    });
    assert.ok(entries.length >= 1);

    await harness.unmount();
  });

  await t.test('2. Prioridad 2: Vista Calendario activa en Agenda ejecuta 0 consultas paginadas de Lista (desktop y mobile)', async () => {
    resetAllStage2State();
    const repoRoot = process.cwd();
    const selectorSrc = fs.readFileSync(path.join(repoRoot, 'src/modules/agenda/components/AgendaViewSelector.tsx'), 'utf8');
    const scheduleSrc = fs.readFileSync(path.join(repoRoot, 'src/modules/agenda/components/ScheduleView.tsx'), 'utf8');
    assert.match(selectorSrc, /isListVisible|viewMode === 'list'/);
    assert.match(scheduleSrc, /viewMode === 'list'/);

    const fixedNowMs = Date.parse('2026-06-15T15:00:00.000Z');
    const mock = createStage2MockAdapters({
      bookings: [
        { id: 'b_live', data: { complexId: 'c_cal', date: '2026-06-15', startTime: '18:00', status: 'confirmado' } },
        { id: 'b_past_1', data: { complexId: 'c_cal', date: '2026-06-05', startTime: '18:00', status: 'jugado' } },
        { id: 'b_past_2', data: { complexId: 'c_cal', date: '2026-06-04', startTime: '18:00', status: 'jugado' } },
        { id: 'b_fut_1', data: { complexId: 'c_cal', date: '2026-07-22', startTime: '19:00', status: 'confirmado' } },
      ],
    });

    const propsCalendar: UseAgendaBookingsParams = {
      complexId: 'c_cal',
      selectedDateStr: '2026-06-15',
      schedule: TEST_SCHEDULE,
      nowMs: fixedNowMs,
      isListVisible: false,
      listPageSize: 2,
      adapter: mock.bookingAdapter,
    };

    const harness = await mountHookHarness<UseAgendaBookingsParams, UseAgendaBookingsResult>(
      useAgendaBookings,
      propsCalendar,
      dom
    );

    // Con Calendario activo (isListVisible: false) => 0 getDocs paginados de Lista
    assert.equal(mock.getQueryCount('getDocs', 'bookings'), 0, 'Con Calendario activo hay 0 queries paginadas de Lista');
    assert.equal(harness.current.calendarBookings.length, 1);

    // Al cambiar a Lista => ejecuta paginación acotada
    await harness.rerender({ ...propsCalendar, isListVisible: true });
    const listQueriesAfterSwitch = mock.getQueryCount('getDocs', 'bookings');
    assert.ok(listQueriesAfterSwitch >= 2, 'Cambiar a Lista dispara las queries paginadas acotadas');
    assert.ok(harness.current.listBookings.some((b) => b.id === 'b_past_1'));

    // Volver a Calendario y luego otra vez a Lista => 0 getDocs duplicados de Lista
    await harness.rerender({ ...propsCalendar, isListVisible: false });
    await harness.rerender({ ...propsCalendar, isListVisible: true });
    assert.equal(mock.getQueryCount('getDocs', 'bookings'), listQueriesAfterSwitch, 'Regresar a Lista reutiliza QueryPageStore sin re-consultar');

    await harness.unmount();
    assert.equal(mock.getActiveSnapshotCount(), 0, 'Sin listeners colgados al desmontar');
  });

  await t.test('3. Prioridad 3 & Escenarios A + B: Continuidad de páginas/cursores, 0 leaks y aislamiento entre complejos', async () => {
    resetAllStage2State();
    const fixedNowMs = Date.parse('2026-06-15T15:00:00.000Z');
    const mock = createStage2MockAdapters({
      bookings: [
        { id: 'a_live', data: { complexId: 'comp_a', date: '2026-06-15', startTime: '18:00' } },
        { id: 'a_p1', data: { complexId: 'comp_a', date: '2026-06-06', startTime: '18:00' } },
        { id: 'a_p2', data: { complexId: 'comp_a', date: '2026-06-05', startTime: '18:00' } },
        { id: 'a_p3', data: { complexId: 'comp_a', date: '2026-06-04', startTime: '18:00' } },
        { id: 'b_live', data: { complexId: 'comp_b', date: '2026-06-15', startTime: '19:00' } },
      ],
      operations: [
        { id: 'op_win_a', data: { complexId: 'comp_a', contractualAmount: 2000, totalCollected: 2000, createdAt: makeTs('2026-06-15T12:00:00.000Z') } },
        { id: 'op_h1', data: { complexId: 'comp_a', contractualAmount: 1000, totalCollected: 1000, createdAt: makeTs('2026-06-10T12:00:00.000Z') } },
        { id: 'op_h2', data: { complexId: 'comp_a', contractualAmount: 1000, totalCollected: 1000, createdAt: makeTs('2026-06-09T12:00:00.000Z') } },
        { id: 'op_h3', data: { complexId: 'comp_a', contractualAmount: 1000, totalCollected: 1000, createdAt: makeTs('2026-06-08T12:00:00.000Z') } },
      ],
      financial_movements: [
        { id: 'mv_win_a', data: { complexId: 'comp_a', operationId: 'op_win_a', amount: 2000, flow: 'income', effectiveDate: makeTs('2026-06-15T12:00:00.000Z'), paidAt: '2026-06-15T12:00:00.000Z', createdAt: makeTs('2026-06-15T12:00:00.000Z') } },
        { id: 'mv_h1', data: { complexId: 'comp_a', operationId: 'op_h1', amount: 1000, flow: 'income', effectiveDate: makeTs('2026-06-10T12:00:00.000Z'), paidAt: '2026-06-10T12:00:00.000Z', createdAt: makeTs('2026-06-10T12:00:00.000Z') } },
        { id: 'mv_h2', data: { complexId: 'comp_a', operationId: 'op_h2', amount: 1000, flow: 'income', effectiveDate: makeTs('2026-06-09T12:00:00.000Z'), paidAt: '2026-06-09T12:00:00.000Z', createdAt: makeTs('2026-06-09T12:00:00.000Z') } },
        { id: 'mv_h3', data: { complexId: 'comp_a', operationId: 'op_h3', amount: 1000, flow: 'income', effectiveDate: makeTs('2026-06-08T12:00:00.000Z'), paidAt: '2026-06-08T12:00:00.000Z', createdAt: makeTs('2026-06-08T12:00:00.000Z') } },
      ],
    });

    // ESCENARIO A: Agenda página 2 -> CRM -> Agenda
    const agendaPropsA: UseAgendaBookingsParams = {
      complexId: 'comp_a',
      selectedDateStr: '2026-06-15',
      schedule: TEST_SCHEDULE,
      nowMs: fixedNowMs,
      isListVisible: true,
      listPageSize: 2,
      adapter: mock.bookingAdapter,
    };
    const agenda1 = await mountHookHarness<UseAgendaBookingsParams, UseAgendaBookingsResult>(
      useAgendaBookings,
      agendaPropsA,
      dom
    );
    await agenda1.actRun(() => agenda1.current.loadMorePastBookings());
    assert.ok(agenda1.current.listBookings.some((b) => b.id === 'a_p3'));
    await agenda1.unmount();
    assert.equal(mock.getActiveSnapshotCount(), 0);

    mock.resetCalls();
    const agenda2 = await mountHookHarness<UseAgendaBookingsParams, UseAgendaBookingsResult>(
      useAgendaBookings,
      agendaPropsA,
      dom
    );
    assert.equal(mock.getQueryCount('getDocs', 'bookings'), 0, 'Agenda -> CRM -> Agenda restaura página 2 con 0 getDocs');
    assert.ok(agenda2.current.listBookings.some((b) => b.id === 'a_p3'));
    assert.equal(agenda2.current.listBookings.some((b) => b.id === 'b_live'), false);
    await agenda2.unmount();

    // ESCENARIO B: Finanzas página 2 -> ReportsModal -> Finanzas
    const finProps: UseFinanceQueriesParams = {
      complexId: 'comp_a',
      windowStartMs: Date.parse('2026-06-14T03:00:00.000Z'),
      windowEndMs: Date.parse('2026-06-16T02:59:59.999Z'),
      timeZone: TEST_TZ,
      isOwner: true,
      pageSize: 2,
      adapter: mock.financeAdapter,
      bookingAdapter: mock.bookingAdapter,
    };
    mock.resetCalls();
    const fin1 = await mountHookHarness<UseFinanceQueriesParams, UseFinanceQueriesResult>(
      useFinanceQueries,
      finProps,
      dom
    );
    await fin1.actRun(() => fin1.current.loadMore('movements'));
    await fin1.actRun(() => fin1.current.loadMore('operations'));
    assert.ok(fin1.current.financialMovements.some((m) => m.id === 'mv_h3'));
    assert.ok(fin1.current.operations.some((o) => o.id === 'op_h3'));
    await fin1.unmount();

    mock.resetCalls();
    const fin2 = await mountHookHarness<UseFinanceQueriesParams, UseFinanceQueriesResult>(
      useFinanceQueries,
      finProps,
      dom
    );
    assert.equal(mock.getQueryCount('getDocs'), 0, 'Finanzas -> ReportsModal -> Finanzas restaura historial página 2 con 0 getDocs');
    assert.ok(fin2.current.financialMovements.some((m) => m.id === 'mv_h3'));
    assert.ok(fin2.current.operations.some((o) => o.id === 'op_h3'));
    await fin2.unmount();
  });

  await t.test('4. Prioridad 4: Caché granular e invalidación selectiva por rango/entidad en bookings y finanzas', async () => {
    resetAllStage2State();

    // Bookings: rango mayo vs rango junio + PAGE + FULL_COMPLEX + BILLING_JOGO
    storeRetainedRangeSnapshot({
      complexId: 'c_gran',
      range: { startDate: '2026-05-01', endDate: '2026-05-07' },
      rawDocs: [{ id: 'bk_may', complexId: 'c_gran', date: '2026-05-03', startTime: '18:00', status: 'confirmado' }],
      retainedAtMs: Date.now(),
    });
    storeRetainedRangeSnapshot({
      complexId: 'c_gran',
      range: { startDate: '2026-06-10', endDate: '2026-06-16' },
      rawDocs: [{ id: 'bk_jun', complexId: 'c_gran', date: '2026-06-12', startTime: '19:00', status: 'confirmado' }],
      retainedAtMs: Date.now(),
    });
    storeBillingJogoBookingsCache({
      complexId: 'c_gran',
      coversAllJogo: false,
      coveredRange: { startDate: '2026-05-01', endDate: '2026-05-07' },
      rawDocs: [{ id: 'bk_may', complexId: 'c_gran', date: '2026-05-03', source: 'jogo' }],
    });

    // Upsert/patch de bk_jun con rango de junio NO invalida mayo
    upsertBookingInCache('c_gran', { id: 'bk_jun', complexId: 'c_gran', date: '2026-06-12', status: 'jugado' });
    invalidateBookingsCache('c_gran', {
      range: { startDate: '2026-06-12', endDate: '2026-06-12' },
      preserveEntityStore: true,
      preservePageListOnUpdate: true,
    });

    assert.equal(getCachedBookingsCoveringRange('c_gran', '2026-05-01', '2026-05-07').coverage.isComplete, true, 'Rango mayo intacto');
    assert.equal(getCachedBookingsCoveringRange('c_gran', '2026-06-10', '2026-06-16').coverage.isComplete, false, 'Rango junio invalidado');

    deleteBookingFromCache('c_gran', 'bk_may');
    assert.equal(sharedEntityStore.getEntity('c_gran', 'bookings', 'bk_may', { allowStale: true }), null);

    // Finanzas: report_period de mayo vs report_period de junio + MOVEMENTS_BY_OPERATION
    const mock = createStage2MockAdapters({
      operations: [
        { id: 'op_m1', data: { complexId: 'c_gran', contractualAmount: 3000, createdAt: makeTs('2026-05-05T12:00:00.000Z') } },
        { id: 'op_j1', data: { complexId: 'c_gran', contractualAmount: 4000, createdAt: makeTs('2026-06-15T12:00:00.000Z') } },
      ],
      financial_movements: [
        { id: 'mv_op1', data: { complexId: 'c_gran', operationId: 'op_m1', amount: 3000, flow: 'income', paidAt: '2026-05-05T12:00:00.000Z' } },
      ],
    });
    const opMovs1 = await fetchMovementsByOperationId('c_gran', 'op_m1', { adapter: mock.financeAdapter });
    assert.equal(opMovs1.length, 1);

    const mayRep = await fetchReportPeriodData({
      complexId: 'c_gran',
      startDateStr: '2026-05-04',
      endDateStr: '2026-05-10',
      periodType: 'weekly',
      timeZone: TEST_TZ,
      bookingAdapter: mock.bookingAdapter,
      financeAdapter: mock.financeAdapter,
    });
    assert.equal(mayRep.metrics.fromCache, false);

    // Invalidar solo junio con timeWindowMs => reporte de mayo y MOVEMENTS_BY_OPERATION de op_m1 se conservan!
    invalidateFinanceCache('c_gran', {
      timeWindowMs: { startMs: Date.parse('2026-06-15T00:00:00.000Z'), endMs: Date.parse('2026-06-15T23:59:59.999Z') },
      collections: ['financial_movements', 'operations'],
      operationIds: ['op_j1'],
      affectsPending: false,
      userIds: [],
      reason: 'june_mutation',
    });

    mock.resetCalls();
    const opMovsCached = await fetchMovementsByOperationId('c_gran', 'op_m1', { adapter: mock.financeAdapter });
    assert.equal(opMovsCached.length, 1);
    const mayRepCached = await fetchReportPeriodData({
      complexId: 'c_gran',
      startDateStr: '2026-05-04',
      endDateStr: '2026-05-10',
      periodType: 'weekly',
      timeZone: TEST_TZ,
      bookingAdapter: mock.bookingAdapter,
      financeAdapter: mock.financeAdapter,
    });
    assert.equal(mayRepCached.metrics.fromCache, true, 'Reporte de mayo no solapado se mantiene en caché tras mutación de junio');
    assert.equal(mock.calls.length, 0);

    // Mutación de entidad financiera actualiza sharedEntityStore al instante
    upsertFinanceEntityInCache('c_gran', 'operations', { id: 'op_j1', complexId: 'c_gran', amountPending: 0 });
    patchFinanceEntityInCache('c_gran', 'operations', 'op_j1', { status: 'paid' });
    assert.equal((sharedEntityStore.getEntity('c_gran', 'operations', 'op_j1') as any)?.status, 'paid');
    deleteFinanceEntityFromCache('c_gran', 'operations', 'op_j1');
    assert.equal(sharedEntityStore.getEntity('c_gran', 'operations', 'op_j1', { allowStale: true }), null);
  });

  await t.test('5. Prioridad 5: Unificación de Cobranza semanal, Sync automático y Reportes en infraestructura compartida', async () => {
    resetAllStage2State();
    const repoRoot = process.cwd();
    const weeklySrc = fs.readFileSync(path.join(repoRoot, 'src/lib/weeklyBillingQueries.ts'), 'utf8');
    const reportSrc = fs.readFileSync(path.join(repoRoot, 'src/lib/reportQueries.ts'), 'utf8');

    assert.equal(/inFlightWeeklyJogoFetches|inFlightSyncByAdapter|collectedById\.clear\(\)/.test(weeklySrc), false);
    assert.equal(/retainedReportPeriodCache|inFlightReportBookingsByAdapter|inFlightReportPeriodByKey/.test(reportSrc), false);

    // Generar >105 reservas vinculadas faltantes para verificar hasTruncatedLinkedBookings y reutilización de EntityStore
    const ops: Array<{ id: string; data: Record<string, any> }> = [];
    const bookings: Array<{ id: string; data: Record<string, any> }> = [
      { id: 'bk_pre_cached', data: { complexId: 'c_uni', date: '2026-05-20', startTime: '18:00', source: 'jogo', status: 'confirmado' } },
      { id: 'bk_sync_1', data: { complexId: 'c_uni', date: '2026-06-14', startTime: '10:00', status: 'confirmado' } },
    ];
    sharedEntityStore.upsertEntities({
      complexId: 'c_uni',
      collection: 'bookings',
      docs: [{ id: 'bk_pre_cached', ...bookings[0].data }],
      provenance: 'point_lookup',
    });

    for (let i = 0; i < 105; i++) {
      ops.push({
        id: `op_link_${i}`,
        data: {
          complexId: 'c_uni',
          bookingId: i === 0 ? 'bk_pre_cached' : `bk_missing_${i}`,
          contractualAmount: 1000,
          createdAt: makeTs('2026-06-12T12:00:00.000Z'),
        },
      });
    }

    const mock = createStage2MockAdapters({ bookings, operations: ops });

    // Concurrencia en fetchClosedPeriodJogoBookings via sharedInFlightCoordinator
    const [resA, resB] = await Promise.all([
      fetchClosedPeriodJogoBookings({
        complexId: 'c_uni',
        startDate: '2026-06-08',
        endDate: '2026-06-14',
        adapter: mock.bookingAdapter,
      }),
      fetchClosedPeriodJogoBookings({
        complexId: 'c_uni',
        startDate: '2026-06-08',
        endDate: '2026-06-14',
        adapter: mock.bookingAdapter,
      }),
    ]);
    assert.equal(mock.getQueryCount('getDocs', 'bookings'), 2, 'Concurrencia en weeklyBillingQueries deduplicada por sharedInFlightCoordinator (1 ejecución de 2 streams)');
    assert.equal(resA.rawDocs.length, resB.rawDocs.length);

    // Sync automático parchea caché y marca rango stale sin loops de invalidación
    let invalidationEvents = 0;
    const unsub = subscribeToBookingsCacheInvalidation('c_uni', () => {
      invalidationEvents += 1;
    });
    const syncRes = await syncPlayedBookingsFromFirestore({
      complexId: 'c_uni',
      temporalContext: TEST_TZ,
      now: new Date('2026-06-15T15:00:00.000Z'),
      adapter: mock.bookingAdapter,
      batchAdapter: mock.batchWriteAdapter,
    });
    unsub();
    assert.equal(syncRes.syncedCount, 2);
    assert.equal(invalidationEvents, 0, 'Sync automático NO emite invalidationEvents en bucle');
    assert.equal((sharedEntityStore.getEntity('c_uni', 'bookings', 'bk_pre_cached', { allowStale: true }) as any)?.status, 'jugado');

    // Report period hydration: reutiliza EntityStore y reporta truncación > 100
    const hyd = await hydrateMissingReportLinkedBookings({
      complexId: 'c_uni',
      bookings: [],
      operations: ops.map((o) => ({ id: o.id, ...o.data })),
      adapter: mock.bookingAdapter,
    });
    assert.equal(hyd.hasTruncatedLinkedBookings, true);
    assert.equal(hyd.truncatedCount, 4, '105 operaciones vinculadas - 1 cacheada - 100 cupo = 4 truncadas');
    assert.ok(hyd.bookings.some((b) => b.id === 'bk_pre_cached'));

    const rep = await fetchReportPeriodData({
      complexId: 'c_uni',
      startDateStr: '2026-06-08',
      endDateStr: '2026-06-14',
      periodType: 'weekly',
      timeZone: TEST_TZ,
      bookingAdapter: mock.bookingAdapter,
      financeAdapter: mock.financeAdapter,
    });
    assert.ok(
      sharedQueryPageStore.listQueries({ complexId: 'c_uni', namespace: REPORT_PERIOD_NAMESPACE }).length >= 1
    );
    assert.equal(rep.metrics.hasTruncatedLinkedBookings, true);
  });

  await t.test('6. Prioridad 6 & Escenario D: Cobertura parcial en finanzas no fabrica _mov_auto ni _deposit_legacy falsos', async () => {
    resetAllStage2State();
    const TZ = TEST_TZ;
    const windowStartMs = Date.parse('2026-06-15T03:00:00.000Z');
    const windowEndMs = Date.parse('2026-06-16T02:59:59.999Z');

    // Caso puro de dominio: op_partial_hist (histórica sin mov cargado) vs op_window (completa)
    const pureMovs = unifyMovements({
      targetId: 'c_cov',
      targetIds: ['c_cov'],
      financialMovements: [],
      operations: [
        { id: 'op_partial_hist', complexId: 'c_cov', totalCollected: 7000, contractualAmount: 10000, createdAt: '2026-05-01T12:00:00.000Z' },
        { id: 'op_window', complexId: 'c_cov', totalCollected: 2500, contractualAmount: 2500, createdAt: '2026-06-15T14:00:00.000Z' },
      ],
      bookings: [
        { id: 'bk_old_partial', complexId: 'c_cov', date: '2026-05-02', startTime: '18:00', price: 8000, deposit: 3000, status: 'confirmado' },
      ],
      temporalContext: TZ,
      coverageContext: {
        hasUnloadedMovements: true,
        hasUnloadedOperations: true,
        partiallyCoveredOperationIds: ['op_partial_hist'],
        verifiedMovementOperationIds: ['op_window'],
        verifiedLegacyBookingIds: [],
      },
    });
    assert.equal(pureMovs.some((m) => m.id.includes('op_partial_hist')), false, 'No fabrica _mov_auto para op parcialmente cubierta');
    assert.equal(pureMovs.some((m) => m.id === 'bk_old_partial_deposit_legacy'), false, 'No fabrica _deposit_legacy bajo cobertura parcial');
    assert.equal(pureMovs.some((m) => m.id === 'op_window_mov_auto'), true, 'Operación verificada en ventana sí conserva su movimiento real');

    // Caso real con hook useFinanceQueries (>15 ops pendientes parciales -> truncación explícita y luego hidratación puntual)
    const pendingOps: Array<{ id: string; data: Record<string, any> }> = [];
    const movs: Array<{ id: string; data: Record<string, any> }> = [];
    for (let i = 1; i <= 17; i++) {
      pendingOps.push({
        id: `op_p_${i}`,
        data: {
          complexId: 'c_cov',
          contractualAmount: 10000,
          totalCollected: 4000,
          amountPending: 6000,
          paymentStatus: 'partial',
          createdAt: makeTs('2026-05-10T12:00:00.000Z'),
        },
      });
      movs.push({
        id: `mv_p_${i}`,
        data: {
          complexId: 'c_cov',
          operationId: `op_p_${i}`,
          amount: 4000,
          flow: 'income',
          paidAt: '2026-05-10T12:00:00.000Z',
          createdAt: makeTs('2026-05-10T12:00:00.000Z'),
        },
      });
    }

    const mock = createStage2MockAdapters({ operations: pendingOps, financial_movements: movs });
    const hookProps: UseFinanceQueriesParams = {
      complexId: 'c_cov',
      windowStartMs,
      windowEndMs,
      timeZone: TZ,
      isOwner: false,
      adapter: mock.financeAdapter,
      bookingAdapter: mock.bookingAdapter,
    };

    const h = await mountHookHarness<UseFinanceQueriesParams, UseFinanceQueriesResult>(
      useFinanceQueries,
      hookProps,
      dom
    );
    await flushReact(12);
    assert.equal(h.current.error, null, `Error inesperado en useFinanceQueries: ${h.current.error?.message}`);
    assert.equal(h.current.loading, false, 'useFinanceQueries debe haber finalizado la carga');
    assert.equal(h.current.operations.length, 17, 'Deben haberse cargado las 17 pendientes');
    assert.equal(h.current.coverageContext.hasUnloadedMovements, true);
    const truncated = Array.from(h.current.coverageContext.partiallyCoveredOperationIds ?? []);
    assert.equal(truncated.length, 2, '17 pendientes - 15 batch = 2 marcadas como cobertura parcial');

    const unified = unifyMovements({
      targetId: 'c_cov',
      targetIds: ['c_cov'],
      financialMovements: h.current.financialMovements,
      operations: h.current.operations,
      legacyTransactions: h.current.legacyTransactions,
      bookings: h.current.bookings,
      temporalContext: TZ,
      coverageContext: h.current.coverageContext,
    });
    assert.equal(unified.some((m) => m.id.endsWith('_mov_auto')), false, '0 _mov_auto falsos sobre las 2 pendientes fuera del cupo de 15');

    // Hidratar explícitamente la op #16 la promueve a verificada y limpia truncación
    const targetTruncatedOp = h.current.operations.find((o) => truncated.includes(String(o.id)))!;
    await h.actRun(() => h.current.resolveMovementsForOperation(targetTruncatedOp));
    const truncatedAfter = Array.from(h.current.coverageContext.partiallyCoveredOperationIds ?? []);
    assert.equal(truncatedAfter.includes(String(targetTruncatedOp.id)), false);

    await h.unmount();
  });

  await t.test('7. Prioridad 7 & Escenarios E + F + G: Sin fallbacks full-complex, sin doble borrado y prechecks acotados', () => {
    const repoRoot = process.cwd();
    const syncSrc = fs.readFileSync(path.join(repoRoot, 'src/lib/firestoreSync.ts'), 'utf8');
    const bookingMutSrc = fs.readFileSync(path.join(repoRoot, 'src/lib/bookings/bookingMutations.ts'), 'utf8');
    const financeMutSrc = fs.readFileSync(path.join(repoRoot, 'src/lib/financeQueries/financeMutations.ts'), 'utf8');
    const combinedSyncDomainSrc = [syncSrc, bookingMutSrc, financeMutSrc].join('\n');

    // E: Ante failed-precondition en eliminaciones permanentes, aborta explícitamente sin fallback de complejo entero
    assert.match(bookingMutSrc, /se abortó para evitar escaneo completo/);
    assert.match(financeMutSrc, /abortando sin scan completo/);
    assert.equal(/console\.warn\([^\n]*falling back|where\('complexId', '==', [a-zA-Z]+\)\s*\)\s*;?\s*\/\/\s*fallback/i.test(combinedSyncDomainSrc), false);

    // F: Guarda de doble borrado y limpieza en caché en permanentlyDeleteFinancialRecordWithAdapter
    assert.match(financeMutSrc, /wasAlreadyCoveredByBookingCascade/);
    assert.match(financeMutSrc, /deleteFinanceEntityFromCache/);

    // G: Eliminación de producto acotada y precheck en EntityStore (vía deleteProductWithAdapter + adapter compartida)
    assert.match(financeMutSrc, /precheckOperationExistsWithAdapter/);
    const catMutationsSrc = fs.readFileSync(path.join(repoRoot, 'src/lib/catalogs/catalogMutations.ts'), 'utf8');
    const delProdIdx = syncSrc.indexOf('export async function deleteProductInFirestore');
    assert.ok(delProdIdx >= 0);
    const delProdBody = syncSrc.slice(delProdIdx, delProdIdx + 600);
    assert.match(delProdBody, /deleteProductWithAdapter/);
    const checkSalesIdx = syncSrc.indexOf('checkProductHasHistoricalSales:');
    assert.ok(checkSalesIdx >= 0);
    const checkSalesBody = syncSrc.slice(checkSalesIdx, checkSalesIdx + 1600);
    assert.match(checkSalesBody, /INVENTORY_MOVEMENTS_COLLECTION|inventory_movements/);
    assert.match(checkSalesBody, /limit\(50\)/);
    assert.equal(/collection\(db,\s*['"]transactions['"]\)/.test(delProdBody), false);
    assert.equal(/collection\(db,\s*['"]transactions['"]\)/.test(catMutationsSrc), false);

    // saveClientInFirestore usa queries acotadas con limit(200) vía su adapter compartido en lugar de escaneo completo
    const clientAdapterIdx = syncSrc.indexOf('function getFirestoreSyncClientMutationAdapter');
    const saveClientIdx = syncSrc.indexOf('export async function saveClientInFirestore');
    assert.ok(clientAdapterIdx >= 0);
    assert.ok(saveClientIdx > clientAdapterIdx);
    const nextFnIdx = syncSrc.indexOf('export function formatPhoneForWhatsApp', saveClientIdx);
    const saveClientBody = syncSrc.slice(
      clientAdapterIdx,
      nextFnIdx > saveClientIdx ? nextFnIdx : saveClientIdx + 20000
    );
    assert.match(saveClientBody, /limit\(200\)/);
    assert.match(saveClientBody, /saveClientWithAdapter/);
  });

  await t.test('8. Comparativa cuantificada ANTES vs DESPUÉS en sesión completa sobre complejo con historial acumulado', async () => {
    resetAllStage2State();
    const TZ = TEST_TZ;
    const fixedNowMs = Date.parse('2026-06-15T15:00:00.000Z');
    const range = getPeriodRange('today', new Date(fixedNowMs), TZ);

    const TOTAL_HIST_BOOKINGS = 500;
    const TOTAL_HIST_OPS = 400;
    const TOTAL_HIST_MOVS = 500;
    const TOTAL_HIST_TX = 100;

    const bookings: Array<{ id: string; data: Record<string, any> }> = [
      { id: 'b_today_1', data: { complexId: 'c_bench', date: '2026-06-15', startTime: '18:00', userId: 'u_bench', status: 'confirmado' } },
      { id: 'b_today_2', data: { complexId: 'c_bench', date: '2026-06-15', startTime: '19:00', status: 'confirmado' } },
    ];
    for (let i = 0; i < TOTAL_HIST_BOOKINGS - 2; i++) {
      const day = String(1 + (i % 9)).padStart(2, '0');
      bookings.push({
        id: `b_hist_${i}`,
        data: { complexId: 'c_bench', date: `2026-05-${day}`, startTime: '10:00', status: 'jugado' },
      });
    }

    const operations: Array<{ id: string; data: Record<string, any> }> = [
      { id: 'op_today_1', data: { complexId: 'c_bench', userId: 'u_bench', contractualAmount: 5000, totalCollected: 5000, amountPending: 0, createdAt: makeTs('2026-06-15T12:00:00.000Z') } },
    ];
    for (let i = 0; i < TOTAL_HIST_OPS - 1; i++) {
      operations.push({
        id: `op_hist_${i}`,
        data: { complexId: 'c_bench', contractualAmount: 2000, totalCollected: 2000, amountPending: 0, createdAt: makeTs('2026-05-05T12:00:00.000Z') },
      });
    }

    const financial_movements: Array<{ id: string; data: Record<string, any> }> = [
      { id: 'mv_today_1', data: { complexId: 'c_bench', operationId: 'op_today_1', amount: 5000, flow: 'income', paidAt: '2026-06-15T12:00:00.000Z', createdAt: makeTs('2026-06-15T12:00:00.000Z') } },
    ];
    for (let i = 0; i < TOTAL_HIST_MOVS - 1; i++) {
      financial_movements.push({
        id: `mv_hist_${i}`,
        data: { complexId: 'c_bench', operationId: `op_hist_${i}`, amount: 2000, flow: 'income', paidAt: '2026-05-05T12:00:00.000Z', createdAt: makeTs('2026-05-05T12:00:00.000Z') },
      });
    }

    const transactions: Array<{ id: string; data: Record<string, any> }> = [];
    for (let i = 0; i < TOTAL_HIST_TX; i++) {
      transactions.push({
        id: `tx_hist_${i}`,
        data: { complexId: 'c_bench', amount: 1000, paymentStatus: 'paid', createdAt: makeTs('2026-05-01T12:00:00.000Z') },
      });
    }

    const legacyBaselineReads = TOTAL_HIST_BOOKINGS + TOTAL_HIST_OPS + TOTAL_HIST_MOVS + TOTAL_HIST_TX; // 1,500 lecturas iniciales en suscripciones globales

    const mock = createStage2MockAdapters({ bookings, operations, financial_movements, transactions });

    // 1. Abrir Agenda en Calendario
    const agendaH = await mountHookHarness<UseAgendaBookingsParams, UseAgendaBookingsResult>(
      useAgendaBookings,
      {
        complexId: 'c_bench',
        selectedDateStr: '2026-06-15',
        schedule: TEST_SCHEDULE,
        nowMs: fixedNowMs,
        isListVisible: false,
        listPageSize: 10,
        adapter: mock.bookingAdapter,
      },
      dom
    );
    const readsAfterCalendar = mock.getTotalDocsRead();

    // 2. Abrir UserDetailModal y cerrarlo
    const ud = await fetchPlayerCommercialFinanceData({
      complexId: 'c_bench',
      player: { id: 'u_bench', name: 'Benchmark Player', phone: '1122334455' },
      adapter: mock.financeAdapter,
      bookingAdapter: mock.bookingAdapter,
    });
    assert.equal(ud.operations.length, 1);

    // 3. Ir a Finanzas (página 1 acotada) y luego Reporte semanal reutilizando caché
    const finH = await mountHookHarness<UseFinanceQueriesParams, UseFinanceQueriesResult>(
      useFinanceQueries,
      {
        complexId: 'c_bench',
        windowStartMs: range.previous.start.getTime(),
        windowEndMs: range.current.end.getTime(),
        timeZone: TZ,
        isOwner: true,
        pageSize: 10,
        adapter: mock.financeAdapter,
        bookingAdapter: mock.bookingAdapter,
      },
      dom
    );

    const stage2TotalReads = mock.getTotalDocsRead();
    assert.ok(readsAfterCalendar < 20, `Agenda Calendario leyó solo ${readsAfterCalendar} docs`);
    assert.ok(stage2TotalReads < legacyBaselineReads * 0.1, `Etapa 2 leyó ${stage2TotalReads} vs ${legacyBaselineReads} legacy (>90% reducción)`);

    await finH.unmount();
    await agendaH.unmount();
  });
});
