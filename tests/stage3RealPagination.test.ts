import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  resetBookingsQueryStateForTests,
  fetchAgendaSectionPage,
  getCachedAgendaSectionQuery,
  type BookingQueryAdapter,
} from '../src/lib/bookings';
import {
  resetFinanceQueryStateForTests,
  fetchFinanceHistoryPage,
  FinanceQueryError,
  type FinanceQueryAdapter,
} from '../src/lib/financeQueries';
import {
  getAgendaNavState,
  getFinanceNavState,
  resetSharedDataStoresForTests,
  setAgendaNavState,
  setFinanceNavState,
  sharedEntityStore,
  sharedQueryPageStore,
} from '../src/shared/data';
import { normalizeComplexSchedule } from '../src/shared/temporal';
import { classifyAndSortAgendaMatches } from '../src/modules/agenda/domain/agendaTemporalHelpers';
import {
  useAgendaBookings,
  type UseAgendaBookingsParams,
  type UseAgendaBookingsResult,
} from '../src/modules/agenda/hooks/useAgendaBookings';
import { AgendaListSection } from '../src/modules/agenda/components/AgendaListSection';
import { FinanceTimelineSection } from '../src/modules/finance/components/FinanceTimelineSection';
import {
  useFinanceData,
  type UseFinanceDataParams,
} from '../src/modules/finance/hooks/useFinanceData';
import { unifyMovements } from '../src/modules/finance/domain/movements';
import { unifyOperations } from '../src/modules/finance/domain/operations';
import { getPeriodRange } from '../src/modules/finance/domain/period';
import { buildFinanceViewSnapshot } from '../src/modules/finance/domain/summary';
import type { Court } from '../src/types';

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

interface MockConstraint {
  type: 'where' | 'orderBy' | 'limit' | 'startAfter';
  field?: string;
  op?: string;
  value?: unknown;
  direction?: 'asc' | 'desc';
  limitCount?: number;
  cursor?: any;
}

function createStage3FirestoreMock(seed?: {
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
    docsReturned: number;
    constraintsSummary?: string;
    id?: string;
  }> = [];

  const activeSnapshots = new Set<string>();
  let snapshotSeq = 1;
  let injectedQueryError:
    | ((colName: string, constraints: MockConstraint[]) => Error | null)
    | null = null;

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

    const orderConstraints = constraints.filter((c) => c.type === 'orderBy' && c.field);
    if (orderConstraints.length > 0) {
      rows.sort((ra, rb) => {
        for (const oc of orderConstraints) {
          const dir = oc.direction === 'desc' ? -1 : 1;
          const va =
            oc.field === '__name__' ? ra.id : toComparable(ra.data[oc.field!]);
          const vb =
            oc.field === '__name__' ? rb.id : toComparable(rb.data[oc.field!]);
          if (va === vb) continue;
          if (va === null) return 1;
          if (vb === null) return -1;
          return va < vb ? -1 * dir : 1 * dir;
        }
        const fallbackDir = orderConstraints[0]?.direction === 'desc' ? -1 : 1;
        return ra.id < rb.id ? -1 * fallbackDir : ra.id > rb.id ? 1 * fallbackDir : 0;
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
        if (c.type === 'where') return `${c.field}${c.op}${JSON.stringify(c.value)}`;
        if (c.type === 'orderBy') return `order(${c.field}:${c.direction})`;
        if (c.type === 'limit') return `limit(${c.limitCount})`;
        if (c.type === 'startAfter') return `startAfter(${c.cursor?.id})`;
        return c.type;
      })
      .join('|');

  const adapter = {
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
        docsReturned: data ? 1 : 0,
        id: ref.id,
      });
      return makeDocSnap(ref.__col, ref.id, data);
    },
    getDocs: async (q: any) => {
      const constraints: MockConstraint[] = q.constraints ?? [];
      if (injectedQueryError) {
        const err = injectedQueryError(q.__col, constraints);
        if (err) {
          throw err;
        }
      }
      const docs = evaluateQuery(q.__col, constraints);
      calls.push({
        kind: 'getDocs',
        collection: q.__col,
        docsReturned: docs.length,
        constraintsSummary: summarizeConstraints(constraints),
      });
      return { docs } as any;
    },
    onSnapshot: (q: any, onNext: any) => {
      const snapKey = `snap_${snapshotSeq++}`;
      activeSnapshots.add(snapKey);
      const docs = evaluateQuery(q.__col, q.constraints ?? []);
      calls.push({
        kind: 'onSnapshot',
        collection: q.__col,
        docsReturned: docs.length,
        constraintsSummary: summarizeConstraints(q.constraints ?? []),
      });
      onNext({ docs, metadata: { fromCache: false } });
      return () => {
        activeSnapshots.delete(snapKey);
      };
    },
  };

  return {
    bookingAdapter: adapter as unknown as BookingQueryAdapter,
    financeAdapter: adapter as unknown as FinanceQueryAdapter,
    collections,
    calls,
    setInjectedQueryError: (
      fn: ((colName: string, constraints: MockConstraint[]) => Error | null) | null
    ) => {
      injectedQueryError = fn;
    },
    getActiveSnapshotCount: () => activeSnapshots.size,
    resetCalls: () => {
      calls.length = 0;
    },
    getCalls: (kind?: 'getDoc' | 'getDocs' | 'onSnapshot', col?: string) =>
      calls.filter((c) => (!kind || c.kind === kind) && (!col || c.collection === col)),
    getTotalDocsRead: (col?: string) =>
      calls
        .filter((c) => !col || c.collection === col)
        .reduce((acc, c) => acc + c.docsReturned, 0),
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

async function flushReact(cycles = 8) {
  for (let i = 0; i < cycles; i += 1) {
    await new Promise((r) => setTimeout(r, 4));
  }
}

async function mountHookHarness<P, R>(
  useHook: (props: P) => R,
  initialProps: P,
  dom: ReturnType<typeof setupMinimalDomForHooks>
) {
  let latest!: R;
  let currentProps = initialProps;
  const container = dom.document.createElement('div');
  const root: Root = createRoot(container);

  function Harness(props: { hookProps: P }) {
    latest = useHook(props.hookProps);
    return null;
  }

  await React.act(async () => {
    root.render(React.createElement(Harness, { hookProps: currentProps }));
  });
  await flushReact();

  return {
    get current() {
      return latest;
    },
    async rerender(nextProps: P) {
      currentProps = nextProps;
      await React.act(async () => {
        root.render(React.createElement(Harness, { hookProps: currentProps }));
      });
      await flushReact();
    },
    async runAct(fn: () => Promise<void> | void) {
      await React.act(async () => {
        await fn();
      });
      await flushReact();
    },
    async unmount() {
      await React.act(async () => {
        root.unmount();
      });
      await flushReact(3);
    },
  };
}

function pad2(n: number) {
  return String(n).padStart(2, '0');
}

function addDaysIso(baseYmd: string, deltaDays: number): string {
  const [y, m, d] = baseYmd.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + deltaDays));
  return `${dt.getUTCFullYear()}-${pad2(dt.getUTCMonth() + 1)}-${pad2(dt.getUTCDate())}`;
}

const DEFAULT_SCHEDULE = normalizeComplexSchedule({
  timeZone: 'America/Argentina/Buenos_Aires',
  openingTime: '08:00',
  closingTime: '23:00',
});

test('ETAPA 3 — Paginación real de 10 registros por sección en Agenda y Finanzas', async (t) => {
  const dom = setupMinimalDomForHooks();
  t.after(() => {
    dom.cleanup();
    resetBookingsQueryStateForTests();
    resetFinanceQueryStateForTests();
    resetSharedDataStoresForTests();
  });

  await t.test(
    '1. Agenda boundary cases (0, <10, 10, 11, 20, 21) con limit(11) y startAfter(DocumentSnapshot)',
    async () => {
      const fixedNowMs = Date.parse('2026-06-15T15:00:00.000Z'); // 12:00 ART
      const todayYmd = '2026-06-15';

      for (const count of [0, 4, 10, 11, 20, 21]) {
        resetBookingsQueryStateForTests();
        resetSharedDataStoresForTests();

        const seeded = Array.from({ length: count }, (_, idx) => ({
          id: `fut_${pad2(idx + 1)}`,
          data: {
            complexId: `comp_edge_${count}`,
            date: addDaysIso(todayYmd, 2 + Math.floor(idx / 3)),
            startTime: `${pad2(10 + (idx % 10))}:00`,
            durationMinutes: 60,
            status: 'confirmado',
            clientName: `Cliente ${idx + 1}`,
          },
        }));

        const mock = createStage3FirestoreMock({ bookings: seeded });
        const page1 = await fetchAgendaSectionPage({
          complexId: `comp_edge_${count}`,
          section: 'proximos',
          schedule: DEFAULT_SCHEDULE,
          todayYmd,
          nowMs: fixedNowMs,
          pageSize: 10,
          adapter: mock.bookingAdapter,
        });

        const expectedPage1 = Math.min(10, count);
        assert.equal(page1.items.length, expectedPage1, `count=${count} página 1`);
        assert.equal(page1.hasMore, count > 10, `count=${count} hasMore página 1`);

        const firstCall = mock.getCalls('getDocs', 'bookings')[0];
        assert.ok(firstCall?.constraintsSummary?.includes('limit(11)'), 'Debe consultar limit(11)');

        if (count > 10) {
          const page2 = await fetchAgendaSectionPage({
            complexId: `comp_edge_${count}`,
            section: 'proximos',
            schedule: DEFAULT_SCHEDULE,
            todayYmd,
            nowMs: fixedNowMs,
            pageSize: 10,
            cursor: page1.nextCursor,
            adapter: mock.bookingAdapter,
          });
          assert.equal(page2.items.length, Math.min(10, count - 10), `count=${count} página 2`);
          assert.equal(page2.hasMore, count > 20, `count=${count} hasMore página 2`);

          const secondCall = mock.getCalls('getDocs', 'bookings')[1];
          assert.ok(
            secondCall?.constraintsSummary?.includes('startAfter('),
            'Página 2 debe usar cursor real startAfter(DocumentSnapshot)'
          );

          if (count === 21) {
            const page3 = await fetchAgendaSectionPage({
              complexId: `comp_edge_21`,
              section: 'proximos',
              schedule: DEFAULT_SCHEDULE,
              todayYmd,
              nowMs: fixedNowMs,
              pageSize: 10,
              cursor: page2.nextCursor,
              adapter: mock.bookingAdapter,
            });
            assert.equal(page3.items.length, 1);
            assert.equal(page3.hasMore, false);
          }
        }
      }
    }
  );

  await t.test(
    '2. Agenda 500 reservas: 4 secciones independientes de a 10, 0 listeners en Lista, Calendario aislado y métricas reales de lecturas',
    async () => {
      resetBookingsQueryStateForTests();
      resetSharedDataStoresForTests();

      const fixedNowMs = Date.parse('2026-06-15T15:00:00.000Z'); // 12:00 ART
      const todayYmd = '2026-06-15';
      const bookings500: Array<{ id: string; data: Record<string, any> }> = [];

      // 15 En juego (hoy 11:30 - 12:30 ART -> en juego a las 12:00 ART)
      for (let i = 0; i < 15; i += 1) {
        bookings500.push({
          id: `live_${pad2(i + 1)}`,
          data: {
            complexId: 'comp_500',
            date: todayYmd,
            startTime: '11:30',
            durationMinutes: 90,
            status: 'confirmado',
            courtId: `c${(i % 4) + 1}`,
            courtName: `Cancha ${(i % 4) + 1}`,
            clientName: `EnJuego ${i + 1}`,
          },
        });
      }
      // 150 Próximos (hoy tarde + próximos 50 días)
      for (let i = 0; i < 150; i += 1) {
        const dOffset = 2 + Math.floor(i / 3);
        bookings500.push({
          id: `prox_${String(i + 1).padStart(3, '0')}`,
          data: {
            complexId: 'comp_500',
            date: addDaysIso(todayYmd, dOffset),
            startTime: `${pad2(14 + (i % 6))}:00`,
            durationMinutes: 60,
            status: 'confirmado',
            clientName: `Proximo ${i + 1}`,
          },
        });
      }
      // 280 Jugados históricos (hace 2 a 95 días)
      for (let i = 0; i < 280; i += 1) {
        const dOffset = -(2 + Math.floor(i / 3));
        bookings500.push({
          id: `jug_${String(i + 1).padStart(3, '0')}`,
          data: {
            complexId: 'comp_500',
            date: addDaysIso(todayYmd, dOffset),
            startTime: `${pad2(10 + (i % 8))}:00`,
            durationMinutes: 60,
            status: 'jugado',
            clientName: `Jugado ${i + 1}`,
          },
        });
      }
      // 55 Cancelados (a lo largo del historial + próximos)
      for (let i = 0; i < 55; i += 1) {
        const dOffset = -30 + i;
        bookings500.push({
          id: `canc_${pad2(i + 1)}`,
          data: {
            complexId: 'comp_500',
            date: addDaysIso(todayYmd, dOffset),
            startTime: '18:00',
            durationMinutes: 60,
            status: 'cancelado',
            clientName: `Cancelado ${i + 1}`,
          },
        });
      }
      assert.equal(bookings500.length, 500);

      const mock = createStage3FirestoreMock({ bookings: bookings500 });

      // A) Calendario activo primero -> 0 queries paginadas de Lista, solo 1 onSnapshot semanal ([lunes-1, domingo+1])
      const calHook = await mountHookHarness<UseAgendaBookingsParams, UseAgendaBookingsResult>(
        useAgendaBookings,
        {
          complexId: 'comp_500',
          selectedDateStr: todayYmd,
          schedule: DEFAULT_SCHEDULE,
          nowMs: fixedNowMs,
          isListVisible: false,
          isCalendarVisible: true,
          adapter: mock.bookingAdapter,
        },
        dom
      );

      assert.equal(mock.getCalls('getDocs', 'bookings').length, 0, 'Calendario ejecuta 0 getDocs de Lista');
      assert.equal(mock.getCalls('onSnapshot', 'bookings').length, 1, 'Calendario abre exactamente 1 listener semanal');
      assert.equal(mock.getActiveSnapshotCount(), 1);
      const calDocsRead = mock.getTotalDocsRead('bookings');

      // B) Cambiar a Vista Lista -> cierra el listener semanal y carga max 10 por cada una de las 4 secciones
      mock.resetCalls();
      await calHook.rerender({
        complexId: 'comp_500',
        selectedDateStr: todayYmd,
        schedule: DEFAULT_SCHEDULE,
        nowMs: fixedNowMs,
        isListVisible: true,
        isCalendarVisible: false,
        adapter: mock.bookingAdapter,
      });

      assert.equal(mock.getActiveSnapshotCount(), 0, 'Lista cierra el listener de Calendario');
      assert.equal(mock.getCalls('onSnapshot', 'bookings').length, 0, 'Lista NO abre listeners live');
      assert.equal(calHook.current.sectionSlices.en_juego.items.length, 10);
      assert.equal(calHook.current.sectionSlices.proximos.items.length, 10);
      assert.equal(calHook.current.sectionSlices.jugados.items.length, 10);
      assert.equal(calHook.current.sectionSlices.cancelados.items.length, 10);
      assert.equal(calHook.current.sectionSlices.en_juego.hasMore, true);
      assert.equal(calHook.current.sectionSlices.proximos.hasMore, true);
      assert.equal(calHook.current.sectionSlices.jugados.hasMore, true);
      assert.equal(calHook.current.sectionSlices.cancelados.hasMore, true);

      const initialListGetDocs = mock.getCalls('getDocs', 'bookings').length;
      const initialListDocsRead = mock.getTotalDocsRead('bookings');
      assert.ok(initialListDocsRead < 150, `Debe leer <150 docs en vez de 500 (leyó ${initialListDocsRead})`);

      // C) Cargar más SOLO en 'jugados' -> 0 lecturas y 0 resets en las otras 3 secciones
      const snapshotAntes = {
        enJuegoIds: calHook.current.sectionSlices.en_juego.items.map((x) => x.id),
        proximosIds: calHook.current.sectionSlices.proximos.items.map((x) => x.id),
        canceladosIds: calHook.current.sectionSlices.cancelados.items.map((x) => x.id),
      };
      mock.resetCalls();
      await calHook.runAct(async () => {
        await calHook.current.loadMoreSection('jugados');
      });

      const jugadosLoadDocs = mock.getCalls('getDocs', 'bookings');
      assert.ok(
        jugadosLoadDocs.length >= 1 && jugadosLoadDocs.length <= 2,
        `Cargar más en jugados hace 1-2 consultas acotadas por cursor (hizo ${jugadosLoadDocs.length})`
      );
      assert.equal(calHook.current.sectionSlices.jugados.items.length, 20);
      assert.deepEqual(
        calHook.current.sectionSlices.en_juego.items.map((x) => x.id),
        snapshotAntes.enJuegoIds
      );
      assert.deepEqual(
        calHook.current.sectionSlices.proximos.items.map((x) => x.id),
        snapshotAntes.proximosIds
      );
      assert.deepEqual(
        calHook.current.sectionSlices.cancelados.items.map((x) => x.id),
        snapshotAntes.canceladosIds
      );

      // D) Cargar más en 'cancelados' y 'proximos' independientemente
      mock.resetCalls();
      await calHook.runAct(async () => {
        await calHook.current.loadMoreSection('cancelados');
      });
      assert.equal(mock.getCalls('getDocs', 'bookings').length, 1);
      assert.equal(calHook.current.sectionSlices.cancelados.items.length, 20);
      assert.equal(calHook.current.sectionSlices.jugados.items.length, 20, 'jugados conserva sus 20 items');

      // E) Navegar fuera (unmount) y volver a Agenda -> restaura páginas y cursores con 0 getDocs
      setAgendaNavState('comp_500', {
        viewMode: 'list',
        collapsedSections: { jugados: false, proximos: true },
      });
      await calHook.unmount();
      mock.resetCalls();

      const remounted = await mountHookHarness<UseAgendaBookingsParams, UseAgendaBookingsResult>(
        useAgendaBookings,
        {
          complexId: 'comp_500',
          selectedDateStr: todayYmd,
          schedule: DEFAULT_SCHEDULE,
          nowMs: fixedNowMs,
          isListVisible: true,
          isCalendarVisible: false,
          adapter: mock.bookingAdapter,
        },
        dom
      );
      assert.equal(mock.getCalls('getDocs', 'bookings').length, 0, 'Reabrir Agenda usa 0 getDocs');
      assert.equal(remounted.current.sectionSlices.jugados.items.length, 20);
      assert.equal(remounted.current.sectionSlices.cancelados.items.length, 20);
      assert.equal(remounted.current.sectionSlices.proximos.items.length, 10);
      assert.equal(remounted.current.sectionSlices.en_juego.items.length, 10);
      assert.equal(getAgendaNavState('comp_500').viewMode, 'list');
      assert.equal(getAgendaNavState('comp_500').collapsedSections.proximos, true);

      // F) Seguir paginando 'jugados' desde cursor restaurado (página 3 -> 30 items)
      mock.resetCalls();
      await remounted.runAct(async () => {
        await remounted.current.loadMoreSection('jugados');
      });
      const page3Calls = mock.getCalls('getDocs', 'bookings').length;
      assert.ok(page3Calls >= 1 && page3Calls <= 2, `Página 3 jugados usó ${page3Calls} getDocs`);
      assert.equal(remounted.current.sectionSlices.jugados.items.length, 30);

      await remounted.unmount();
      console.log(
        `[MÉTRICA AGENDA 500 RESERVAS] Calendar week snapshot=${calDocsRead} docs (1 listener); Lista inicial (4 secciones x 10)=${initialListDocsRead} docs en ${initialListGetDocs} getDocs; Cargar más Jugados=+1 getDocs (11 docs) vs 500 docs antes.`
      );
    }
  );

  await t.test(
    '3. Agenda: error/índice faltante aislado por sección (UI SSR + Reintentar sin resetear otras secciones)',
    async () => {
      resetBookingsQueryStateForTests();
      resetSharedDataStoresForTests();

      const fixedNowMs = Date.parse('2026-06-15T15:00:00.000Z');
      const todayYmd = '2026-06-15';
      const mock = createStage3FirestoreMock({
        bookings: [
          {
            id: 'ok_prox_1',
            data: { complexId: 'comp_err', date: '2026-06-18', startTime: '18:00', status: 'confirmado', clientName: 'Valido' },
          },
          {
            id: 'ok_canc_1',
            data: { complexId: 'comp_err', date: '2026-06-10', startTime: '18:00', status: 'cancelado', clientName: 'Cancelado OK' },
          },
        ],
      });

      mock.setInjectedQueryError((_col, constraints) => {
        const isCancelados = constraints.some(
          (c) =>
            c.type === 'where' &&
            c.field === 'status' &&
            c.op === 'in' &&
            Array.isArray(c.value) &&
            c.value.includes('cancelado')
        );
        if (isCancelados) {
          const err: any = new Error(
            'The query requires an index. You can create it here: https://console.firebase.google.com/v1/r/project/demo/firestore/indexes?create_composite=abc'
          );
          err.code = 'failed-precondition';
          return err;
        }
        return null;
      });

      const hook = await mountHookHarness<UseAgendaBookingsParams, UseAgendaBookingsResult>(
        useAgendaBookings,
        {
          complexId: 'comp_err',
          selectedDateStr: todayYmd,
          schedule: DEFAULT_SCHEDULE,
          nowMs: fixedNowMs,
          isListVisible: true,
          isCalendarVisible: false,
          adapter: mock.bookingAdapter,
        },
        dom
      );

      assert.equal(hook.current.sectionSlices.proximos.items.length, 1);
      assert.equal(hook.current.sectionSlices.proximos.error, null);
      assert.equal(hook.current.sectionSlices.cancelados.status, 'error');
      assert.equal(hook.current.sectionSlices.cancelados.error?.code, 'failed-precondition');
      assert.ok(hook.current.sectionSlices.cancelados.error?.indexUrl?.includes('create_composite=abc'));

      const groupedSsr = classifyAndSortAgendaMatches(
        hook.current.listBookings,
        DEFAULT_SCHEDULE,
        fixedNowMs
      );

      // Verificar UI SSR con sección colapsada aún mostrando alerta de índice y botón Reintentar
      const html = renderToStaticMarkup(
        React.createElement(AgendaListSection, {
          enJuego: groupedSsr.enJuego,
          proximos: groupedSsr.proximos,
          jugados: groupedSsr.jugados,
          cancelados: groupedSsr.cancelados,
          courtsCount: 2,
          sectionsPagination: {
            en_juego: {
              hasMore: false,
              isLoadingMore: false,
              error: null,
              onLoadMore: () => {},
              onRetry: () => {},
            },
            proximos: {
              hasMore: false,
              isLoadingMore: false,
              error: null,
              onLoadMore: () => {},
              onRetry: () => {},
            },
            jugados: {
              hasMore: false,
              isLoadingMore: false,
              error: null,
              onLoadMore: () => {},
              onRetry: () => {},
            },
            cancelados: {
              hasMore: false,
              isLoadingMore: false,
              error: hook.current.sectionSlices.cancelados.error,
              onLoadMore: () => {},
              onRetry: () => hook.current.retrySection('cancelados'),
            },
          },
          collapsedSections: { cancelados: true },
          onToggleSection: () => {},
          onMatchClick: () => {},
          getMatchHostDisplayName: (m) => m.clientName || 'Cliente',
        })
      );

      assert.ok(html.includes('role="alert"'), 'Debe mostrar alerta inline por sección');
      assert.ok(html.includes('Reintentar'), 'Debe mostrar botón Reintentar');
      assert.ok(html.includes('Crear índice requerido en Firestore'), 'Debe incluir link directo al índice');
      assert.ok(html.includes('Valido'), 'Las demás secciones siguen visibles');

      // Quitar el error simulado y reintentar SOLO cancelados -> 1 getDocs
      mock.setInjectedQueryError(null);
      mock.resetCalls();
      await hook.runAct(async () => {
        await hook.current.retrySection('cancelados');
      });
      assert.equal(mock.getCalls('getDocs', 'bookings').length, 1);
      assert.equal(hook.current.sectionSlices.cancelados.error, null);
      assert.equal(hook.current.sectionSlices.cancelados.items.length, 1);
      assert.equal(hook.current.sectionSlices.proximos.items.length, 1);
      await hook.unmount();
    }
  );

  await t.test(
    '4. Finanzas 1000 ops + 600 movs: Tarjeta 2 paginada de a 10 independiente, 100% paridad KPI vs Oracle, continuidad y aislamiento A -> B -> A',
    async () => {
      resetBookingsQueryStateForTests();
      resetFinanceQueryStateForTests();
      resetSharedDataStoresForTests();

      const nowMs = Date.parse('2026-06-15T16:00:00.000Z'); // 13:00 ART
      const timeZone = 'America/Argentina/Buenos_Aires';
      const courts: Court[] = [
        { id: 'c1', complexId: 'fin_big', name: 'Cancha 1', surface: 'Sintético', type: '5', pricePerHour: 20000 } as any,
      ];

      const operationsSeed: Array<{ id: string; data: Record<string, any> }> = [];
      const movementsSeed: Array<{ id: string; data: Record<string, any> }> = [];
      const rawOpsForOracle: any[] = [];
      const rawMovsForOracle: any[] = [];

      // Generar 1000 operaciones y 600 movimientos repartidos entre hoy (30 items), esta semana, este mes y meses previos
      for (let i = 0; i < 1000; i += 1) {
        let tsMs: number;
        if (i < 30) {
          tsMs = nowMs - i * 120_000; // Hoy (hace 0 a 60 min)
        } else if (i < 120) {
          tsMs = nowMs - (1 + (i % 6)) * 86400_000 - i * 1000; // Últimos 6 días (mes/semana)
        } else if (i < 600) {
          tsMs = nowMs - (10 + (i % 35)) * 86400_000 - i * 1000; // Mes / mes anterior (con movimientos)
        } else {
          tsMs = nowMs - (65 + (i % 150)) * 86400_000 - i * 1000; // Meses históricos previos (>65 días)
        }
        const isExpense = i % 7 === 0;
        const isPending = !isExpense && i % 9 === 0;
        const contractualAmount = isExpense ? 4000 : 12000;
        const totalCollected = isPending ? 2000 : contractualAmount;
        const amountPending = contractualAmount - totalCollected;
        const method = i % 3 === 0 ? 'cash' : i % 3 === 1 ? 'mercado_pago' : 'transfer';

        const opData: Record<string, any> = {
          complexId: 'fin_big',
          ticketCode: `OP-${String(i + 1).padStart(4, '0')}`,
          operationType: isExpense ? 'expense' : i % 2 === 0 ? 'court_booking' : 'pos_sale',
          isExpense,
          contractualAmount,
          totalCollected,
          amountPending,
          paymentStatus: amountPending > 0 ? 'partial' : 'paid',
          paymentMethod: method,
          userName: i % 5 === 0 ? `ClienteVip ${i}` : `Cliente ${i}`,
          notes: isExpense ? 'Insumos' : 'Venta / Turno',
          createdAt: new FakeTimestamp(tsMs),
        };
        const opId = `op_${String(i + 1).padStart(4, '0')}`;
        operationsSeed.push({ id: opId, data: opData });
        rawOpsForOracle.push({ id: opId, ...opData });

        if (i < 600) {
          const movData: Record<string, any> = {
            complexId: 'fin_big',
            operationId: opId,
            ticketCode: opData.ticketCode,
            flow: isExpense ? 'expense' : 'income',
            category: isExpense ? 'expense_payment' : i % 2 === 0 ? 'booking_payment' : 'sale_collection',
            amount: totalCollected,
            paymentMethod: method,
            effectiveDate: new FakeTimestamp(tsMs + 500),
            paidAt: new FakeTimestamp(tsMs + 500),
            userName: opData.userName,
          };
          const movId = `mov_${String(i + 1).padStart(4, '0')}`;
          movementsSeed.push({ id: movId, data: movData });
          rawMovsForOracle.push({ id: movId, ...movData });
        }
      }

      // Complejo B aislado
      operationsSeed.push({
        id: 'op_b_only',
        data: {
          complexId: 'fin_other',
          ticketCode: 'B-001',
          operationType: 'pos_sale',
          contractualAmount: 77777,
          totalCollected: 77777,
          amountPending: 0,
          paymentStatus: 'paid',
          paymentMethod: 'cash',
          userName: 'Cliente Sede B',
          createdAt: new FakeTimestamp(nowMs - 60_000),
        },
      });
      movementsSeed.push({
        id: 'mov_b_only',
        data: {
          complexId: 'fin_other',
          operationId: 'op_b_only',
          ticketCode: 'B-001',
          flow: 'income',
          category: 'sale_collection',
          amount: 77777,
          paymentMethod: 'cash',
          effectiveDate: new FakeTimestamp(nowMs - 60_000),
          userName: 'Cliente Sede B',
        },
      });

      const mock = createStage3FirestoreMock({
        operations: operationsSeed,
        financial_movements: movementsSeed,
      });

      const periodRangeMonth = getPeriodRange('this_month', new Date(nowMs), timeZone);
      const oracleOps = unifyOperations({
        targetId: 'fin_big',
        targetIds: ['fin_big'],
        operations: rawOpsForOracle,
        bookings: [],
        legacyTransactions: [],
        temporalContext: timeZone,
      });
      const oracleMovs = unifyMovements({
        targetId: 'fin_big',
        targetIds: ['fin_big'],
        financialMovements: rawMovsForOracle,
        operations: rawOpsForOracle,
        legacyTransactions: [],
        bookings: [],
        temporalContext: timeZone,
      });
      const oracleMonthSnapshot = buildFinanceViewSnapshot({
        targetIds: ['fin_big'],
        operations: oracleOps,
        movements: oracleMovs,
        rawFinancialMovements: rawMovsForOracle,
        range: periodRangeMonth,
      });

      // Montar useFinanceData REAL en modo Owner para 'this_month'
      const finPropsA: UseFinanceDataParams = {
        complexId: 'fin_big',
        courts,
        users: [{ id: 'u_seed', name: 'Cliente Seed', phone: '' }],
        financePeriod: 'this_month',
        includeExpenseCatalog: false,
        adapter: mock.financeAdapter,
        bookingAdapter: mock.bookingAdapter,
        isOwnerOverride: true,
        skipVenueProfileSubscription: true,
        nowMsOverride: nowMs,
      };

      const h1 = await mountHookHarness(useFinanceData, finPropsA, dom);

      // 1) Tarjeta 1 KPIs: 100% de paridad exacta contra el Oracle completo de 1000 ops / 600 movs!
      assert.deepEqual(h1.current.financeSnapshot.currentSummary, oracleMonthSnapshot.currentSummary);
      assert.deepEqual(h1.current.financeSnapshot.previousSummary, oracleMonthSnapshot.previousSummary);
      assert.deepEqual(h1.current.financeSnapshot.cajaBreakdown, oracleMonthSnapshot.cajaBreakdown);
      assert.equal(h1.current.financeSnapshot.mostradorCount, oracleMonthSnapshot.mostradorCount);
      assert.equal(h1.current.financeSnapshot.agendaBookingsCount, oracleMonthSnapshot.agendaBookingsCount);

      // 2) Tarjeta 2 Movimientos: máximo 10 items iniciales, límite 11, hasMore = true
      const visibleMovItems = h1.current.groupedTimelineItems.flatMap((g) => g.items);
      assert.equal(visibleMovItems.length, 10, 'Movimientos iniciales deben ser exactamente 10');
      assert.equal(h1.current.hasMore, true);

      const initialDocsRead = mock.getTotalDocsRead();
      const initialQueryCount = mock.getCalls('getDocs').length;

      // 3) Paginar Movimientos (+10 -> 20) reutilizando ventana ya cargada sin consultar Operaciones ni re-leer ventana KPI
      mock.resetCalls();
      await h1.runAct(async () => {
        await h1.current.loadMoreActiveSection();
      });
      assert.equal(mock.getCalls('getDocs', 'operations').length, 0);
      assert.equal(mock.getCalls('getDocs', 'financial_movements').length, 0);
      assert.equal(h1.current.groupedTimelineItems.flatMap((g) => g.items).length, 20);

      // 4) Cambiar a Operaciones -> máximo 10 iniciales; cargar más Operaciones (+10 -> 20) sin re-consultar Movimientos
      mock.resetCalls();
      await h1.runAct(async () => {
        h1.current.setActiveSection('operations');
      });
      assert.equal(mock.getCalls('getDocs').length, 0, 'Operaciones página 1 ya precargada en 10');
      assert.equal(h1.current.groupedTimelineItems.flatMap((g) => g.items).length, 10);
      assert.equal(h1.current.hasMore, true);

      await h1.runAct(async () => {
        await h1.current.loadMoreActiveSection();
      });
      assert.equal(mock.getCalls('getDocs', 'financial_movements').length, 0);
      assert.equal(h1.current.groupedTimelineItems.flatMap((g) => g.items).length, 20);

      // 5) Continuidad al navegar Finanzas -> Agenda -> Finanzas (0 getDocs + conserva activeSection='operations' y 20 items)
      await h1.unmount();
      mock.resetCalls();

      const h2 = await mountHookHarness(useFinanceData, finPropsA, dom);
      assert.equal(mock.getCalls('getDocs').length, 0, 'Volver a Finanzas realiza 0 getDocs');
      assert.equal(h2.current.activeSection, 'operations');
      assert.equal(h2.current.groupedTimelineItems.flatMap((g) => g.items).length, 20);

      // 6) Aislamiento entre complejos A -> B -> A
      await h2.rerender({ ...finPropsA, complexId: 'fin_other' });
      assert.equal(h2.current.activeSection, 'movements');
      assert.equal(h2.current.groupedTimelineItems.flatMap((g) => g.items).length, 1);
      assert.equal(h2.current.groupedTimelineItems[0].items[0].amount, 77777);

      mock.resetCalls();
      await h2.rerender(finPropsA);
      assert.equal(mock.getCalls('getDocs').length, 0, 'Retornar a Sede A usa 0 getDocs');
      assert.equal(h2.current.activeSection, 'operations');
      assert.equal(h2.current.groupedTimelineItems.flatMap((g) => g.items).length, 20);
      assert.deepEqual(h2.current.financeSnapshot.currentSummary, oracleMonthSnapshot.currentSummary);

      await h2.unmount();

      // 7) Staff (!isOwner) limitado estrictamente a Hoy (timelineAfterMs) + medición vista inicial 'today'
      resetFinanceQueryStateForTests();
      mock.resetCalls();
      const staffHook = await mountHookHarness(
        useFinanceData,
        {
          ...finPropsA,
          complexId: 'fin_big',
          financePeriod: 'today',
          isOwnerOverride: false,
        },
        dom
      );
      const todayStaffDocsRead = mock.getTotalDocsRead();
      const todayStaffQueries = mock.getCalls('getDocs').length;
      const staffItems = staffHook.current.groupedTimelineItems.flatMap((g) => g.items);
      assert.equal(staffItems.length, 10);
      const todayRange = getPeriodRange('today', new Date(nowMs), timeZone).current;
      for (const item of staffItems) {
        assert.ok(
          item.date && item.date.getTime() >= todayRange.start.getTime(),
          'Staff no debe recibir movimientos anteriores a Hoy'
        );
      }
      await staffHook.unmount();

      console.log(
        `[MÉTRICA FINANZAS 1000 OPS / 600 MOVS] Vista Hoy (${todayStaffQueries} queries): ${todayStaffDocsRead} docs totales; Vista Mes (${initialQueryCount} queries): ${initialDocsRead} docs totales (KPIs completos + 10 movs + 10 ops) vs 1600+ docs full-complex.`
      );
    }
  );

  await t.test(
    '5. Finanzas boundary cases (0, <10, 10, 11) + UI SSR independiente con error/Cargar más',
    async () => {
      const nowMs = Date.parse('2026-06-15T16:00:00.000Z');
      for (const count of [0, 4, 10, 11]) {
        resetFinanceQueryStateForTests();
        resetSharedDataStoresForTests();

        const movs = Array.from({ length: count }, (_, idx) => ({
          id: `m_edge_${pad2(idx + 1)}`,
          data: {
            complexId: `fin_edge_${count}`,
            flow: 'income',
            category: 'sale_collection',
            amount: 1000 + idx,
            paymentMethod: 'cash',
            effectiveDate: new FakeTimestamp(nowMs - idx * 60_000),
          },
        }));
        const mock = createStage3FirestoreMock({ financial_movements: movs });
        const p1 = await fetchFinanceHistoryPage({
          complexId: `fin_edge_${count}`,
          target: 'movements',
          beforeMs: nowMs + 1000,
          pageSize: 10,
          adapter: mock.financeAdapter,
        });
        assert.equal(p1.items.length, Math.min(10, count));
        assert.equal(p1.hasMore, count > 10);

        if (count === 11) {
          const p2 = await fetchFinanceHistoryPage({
            complexId: `fin_edge_11`,
            target: 'movements',
            beforeMs: nowMs + 1000,
            pageSize: 10,
            cursor: p1.nextCursor,
            adapter: mock.financeAdapter,
          });
          assert.equal(p2.items.length, 1);
          assert.equal(p2.hasMore, false);
        }
      }

      const finIndexError = new FinanceQueryError('Error de índice compuesto', {
        code: 'failed-precondition',
        operation: 'fetch_history_page',
        complexId: 'fin_edge_0',
        isMissingIndex: true,
        indexUrl: 'https://console.firebase.google.com/index-fin',
      });

      const timelineHtml = renderToStaticMarkup(
        React.createElement(FinanceTimelineSection, {
          activeSection: 'movements',
          onChangeSection: () => {},
          movementFilter: 'all',
          onChangeMovementFilter: () => {},
          operationFilter: 'all',
          onChangeOperationFilter: () => {},
          searchQuery: '',
          onChangeSearchQuery: () => {},
          groupedTimelineItems: [],
          onSelectItem: () => {},
          isLoading: false,
          isLoadingMore: false,
          hasMore: true,
          onLoadMore: () => {},
          error: finIndexError,
          onRetry: () => {},
        })
      );
      assert.ok(timelineHtml.includes('role="alert"'));
      assert.ok(timelineHtml.includes('Reintentar'));
      assert.ok(timelineHtml.includes('Crear índice en Firebase'));
    }
  );
});
