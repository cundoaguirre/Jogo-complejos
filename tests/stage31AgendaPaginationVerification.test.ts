import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { createRoot, type Root } from 'react-dom/client';
import {
  AGENDA_RECENT_WINDOW_CAP,
  fetchAgendaSectionPage,
  invalidateBookingsCache,
  patchBookingsInCache,
  prefetchAgendaRecentWindow,
  resetBookingsQueryStateForTests,
  upsertBookingInCache,
  type BookingQueryAdapter,
} from '../src/lib/bookings';
import {
  resetFinanceQueryStateForTests,
  type FinanceQueryAdapter,
} from '../src/lib/financeQueries';
import {
  clearSessionNavigationState,
  getAgendaNavState,
  resetSharedDataStoresForTests,
  setAgendaNavState,
  sharedEntityStore,
  sharedQueryPageStore,
} from '../src/shared/data';
import { normalizeComplexSchedule } from '../src/shared/temporal';
import { classifyAndSortAgendaMatches } from '../src/modules/agenda/domain/agendaTemporalHelpers';
import { formatBookingToMatch } from '../src/lib/bookings/bookingMapper';
import {
  useAgendaBookings,
  type UseAgendaBookingsParams,
  type UseAgendaBookingsResult,
} from '../src/modules/agenda/hooks/useAgendaBookings';
import { ScheduleView } from '../src/modules/agenda/components/ScheduleView';
import {
  useFinanceData,
  type UseFinanceDataParams,
} from '../src/modules/finance/hooks/useFinanceData';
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

function createInstrumentedFirestoreMock(seed?: {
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
  }> = [];

  const activeSnapshots = new Set<string>();
  let snapshotSeq = 1;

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
          const va = oc.field === '__name__' ? ra.id : toComparable(ra.data[oc.field!]);
          const vb = oc.field === '__name__' ? rb.id : toComparable(rb.data[oc.field!]);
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

  const summarize = (constraints: MockConstraint[]) =>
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
    query: (target: any, ...constraints: any[]) => ({ __col: target.__col, constraints }),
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
      });
      return makeDocSnap(ref.__col, ref.id, data);
    },
    getDocs: async (q: any) => {
      const constraints: MockConstraint[] = q.constraints ?? [];
      const docs = evaluateQuery(q.__col, constraints);
      calls.push({
        kind: 'getDocs',
        collection: q.__col,
        docsReturned: docs.length,
        constraintsSummary: summarize(constraints),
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
        constraintsSummary: summarize(q.constraints ?? []),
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
    resetCalls: () => {
      calls.length = 0;
    },
    getActiveSnapshotCount: () => activeSnapshots.size,
    getCalls: (kind?: 'getDoc' | 'getDocs' | 'onSnapshot', col?: string) =>
      calls.filter((c) => (!kind || c.kind === kind) && (!col || c.collection === col)),
    getTotalDocsRead: (col?: string) =>
      calls
        .filter((c) => !col || c.collection === col)
        .reduce((acc, c) => acc + c.docsReturned, 0),
  };
}

function setupDom() {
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
    attrs: Record<string, string> = {};
    listeners = new Map<string, Set<Function>>();
    constructor(tag: string) {
      super();
      this.tagName = tag.toUpperCase();
      this.nodeName = this.tagName;
    }
    get textContent(): string {
      return this.childNodes.map((c) => c.textContent ?? c.nodeValue ?? '').join('');
    }
    set textContent(v: string) {
      this.childNodes = v ? [Object.assign(new FakeText(String(v)), { ownerDocument: this.ownerDocument })] : [];
    }
    addEventListener(type: string, fn: Function) {
      if (!this.listeners.has(type)) this.listeners.set(type, new Set());
      this.listeners.get(type)!.add(fn);
    }
    removeEventListener(type: string, fn: Function) {
      this.listeners.get(type)?.delete(fn);
    }
    dispatchEvent(event: any) {
      const evt = {
        type: event?.type || 'click',
        target: this,
        currentTarget: this,
        bubbles: true,
        cancelable: true,
        defaultPrevented: false,
        preventDefault() {
          evt.defaultPrevented = true;
        },
        stopPropagation() {
          evt._stopped = true;
        },
        _stopped: false,
        ...event,
      };
      let node: any = this;
      while (node && !evt._stopped) {
        evt.currentTarget = node;
        if (node.listeners instanceof Map) {
          const set = node.listeners.get(evt.type) as Set<Function> | undefined;
          for (const fn of Array.from(set ?? [])) {
            fn(evt);
          }
        }
        node = node.parentNode;
      }
      if (!evt._stopped) {
        evt.currentTarget = doc;
        for (const fn of Array.from(docListeners.get(evt.type) ?? [])) {
          fn(evt);
        }
      }
      return !evt.defaultPrevented;
    }
    setAttribute(k: string, v: string) {
      this.attrs[k] = String(v);
    }
    getAttribute(k: string) {
      return this.attrs[k] ?? null;
    }
    removeAttribute(k: string) {
      delete this.attrs[k];
    }
  }
  class FakeIFrameElement extends FakeElement {}
  class FakeText extends FakeNode {
    nodeType = 3;
    nodeValue: string;
    constructor(t: string) {
      super();
      this.nodeValue = t;
    }
    get textContent(): string {
      return this.nodeValue;
    }
    set textContent(v: string) {
      this.nodeValue = String(v ?? '');
    }
  }

  const docListeners = new Map<string, Set<Function>>();
  const winListeners = new Map<string, Set<Function>>();
  const win: any = globalThis;
  const prevWinListeners = {
    addEventListener: win.addEventListener,
    removeEventListener: win.removeEventListener,
  };
  win.addEventListener = (type: string, fn: Function) => {
    if (!winListeners.has(type)) winListeners.set(type, new Set());
    winListeners.get(type)!.add(fn);
  };
  win.removeEventListener = (type: string, fn: Function) => {
    winListeners.get(type)?.delete(fn);
  };

  const doc: any = {
    nodeType: 9,
    defaultView: win,
    activeElement: null,
    visibilityState: 'visible',
    body: null,
    documentElement: new FakeElement('html'),
    createElement: (t: string) => Object.assign(new FakeElement(t), { ownerDocument: doc }),
    createElementNS: (_ns: string, t: string) =>
      Object.assign(new FakeElement(t), { ownerDocument: doc }),
    createTextNode: (t: string) => Object.assign(new FakeText(t), { ownerDocument: doc }),
    createComment: (t: string) =>
      Object.assign(new FakeNode(), { nodeType: 8, nodeValue: t, ownerDocument: doc }),
    addEventListener(type: string, fn: Function) {
      if (!docListeners.has(type)) docListeners.set(type, new Set());
      docListeners.get(type)!.add(fn);
    },
    removeEventListener(type: string, fn: Function) {
      docListeners.get(type)?.delete(fn);
    },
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
    emitDocumentEvent(type: string) {
      for (const fn of Array.from(docListeners.get(type) ?? [])) {
        fn({ type });
      }
    },
    emitWindowEvent(type: string) {
      for (const fn of Array.from(winListeners.get(type) ?? [])) {
        fn({ type });
      }
    },
    cleanup: () => {
      win.addEventListener = prevWinListeners.addEventListener;
      win.removeEventListener = prevWinListeners.removeEventListener;
      (globalThis as any).IS_REACT_ACT_ENVIRONMENT = prev.IS_REACT_ACT_ENVIRONMENT;
      (globalThis as any).document = prev.document;
      (globalThis as any).window = prev.window;
      (globalThis as any).Node = prev.Node;
      (globalThis as any).Element = prev.Element;
      (globalThis as any).HTMLElement = prev.HTMLElement;
    },
  };
}

async function flushReact(cycles = 10) {
  for (let i = 0; i < cycles; i += 1) {
    await new Promise((r) => setTimeout(r, 4));
  }
}

async function mountHook<P, R>(
  useHook: (props: P) => R,
  initialProps: P,
  dom: ReturnType<typeof setupDom>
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
    async act(fn: () => Promise<void> | void) {
      await React.act(async () => {
        await fn();
      });
      await flushReact();
    },
    async unmount() {
      await React.act(async () => {
        root.unmount();
      });
      await flushReact(4);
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

test('ETAPA 3.1 — Verificación integral de clasificación, orden, cursores, caché y navegación en Agenda', async (t) => {
  const dom = setupDom();
  t.after(() => {
    dom.cleanup();
    resetBookingsQueryStateForTests();
    resetFinanceQueryStateForTests();
    resetSharedDataStoresForTests();
  });

  await t.test(
    '1. Empates en misma fecha (15 partidos en un día con IDs invertidos respecto de la hora): Página 1 respeta startAtMs ASC/DESC sin omitir partidos ni desordenar',
    async () => {
      resetBookingsQueryStateForTests();
      resetSharedDataStoresForTests();

      const fixedNowMs = Date.parse('2026-06-15T15:00:00.000Z'); // 12:00 ART
      const todayYmd = '2026-06-15';
      const sameFutureDay = '2026-06-20';
      const samePastDay = '2026-06-10';

      // IDs deliberadamente inversos a startTime para evidenciar si se ordenara por __name__
      const seeded: Array<{ id: string; data: Record<string, any> }> = [];
      for (let i = 0; i < 15; i += 1) {
        const hour = 8 + i; // 08:00 .. 22:00
        const invRank = String(99 - i).padStart(2, '0'); // 08:00 tiene id 'p_99', 22:00 tiene id 'p_85'
        seeded.push({
          id: `p_${invRank}`,
          data: {
            complexId: 'comp_same_day',
            date: sameFutureDay,
            startTime: `${pad2(hour)}:00`,
            durationMinutes: 60,
            status: 'confirmado',
            clientName: `Prox ${pad2(hour)}:00`,
          },
        });
        seeded.push({
          id: `j_${pad2(i + 1)}`, // 08:00 tiene id 'j_01', 22:00 tiene id 'j_15'
          data: {
            complexId: 'comp_same_day',
            date: samePastDay,
            startTime: `${pad2(hour)}:00`,
            durationMinutes: 60,
            status: 'jugado',
            clientName: `Jug ${pad2(hour)}:00`,
          },
        });
      }

      const mock = createInstrumentedFirestoreMock({ bookings: seeded });
      const oracle = classifyAndSortAgendaMatches(
        seeded.map((s) => formatBookingToMatch({ id: s.id, ...s.data }, undefined, DEFAULT_SCHEDULE)),
        DEFAULT_SCHEDULE,
        fixedNowMs
      );

      // Próximos: debe entregar 08:00..17:00 en Página 1 (NO 22:00..13:00 por __name__!) y 18:00..22:00 en Página 2
      const p1 = await fetchAgendaSectionPage({
        complexId: 'comp_same_day',
        section: 'proximos',
        schedule: DEFAULT_SCHEDULE,
        todayYmd,
        nowMs: fixedNowMs,
        pageSize: 10,
        adapter: mock.bookingAdapter,
      });
      assert.equal(p1.items.length, 10);
      assert.equal(p1.hasMore, true);
      assert.deepEqual(
        p1.items.map((x) => x.id),
        oracle.proximos.slice(0, 10).map((x) => x.match.id)
      );

      mock.resetCalls();
      const p2 = await fetchAgendaSectionPage({
        complexId: 'comp_same_day',
        section: 'proximos',
        schedule: DEFAULT_SCHEDULE,
        todayYmd,
        nowMs: fixedNowMs,
        pageSize: 10,
        cursor: p1.nextCursor,
        adapter: mock.bookingAdapter,
      });
      assert.equal(p2.items.length, 5);
      assert.equal(p2.hasMore, false);
      assert.deepEqual(
        p2.items.map((x) => x.id),
        oracle.proximos.slice(10).map((x) => x.match.id)
      );
      assert.equal(mock.getCalls('getDocs', 'bookings').length, 0, 'Pág 2 del mismo día sale del buffer con 0 lecturas');

      // Jugados: debe entregar 22:00..13:00 (DESC) en Página 1 y 12:00..08:00 en Página 2
      const j1 = await fetchAgendaSectionPage({
        complexId: 'comp_same_day',
        section: 'jugados',
        schedule: DEFAULT_SCHEDULE,
        todayYmd,
        nowMs: fixedNowMs,
        pageSize: 10,
        adapter: mock.bookingAdapter,
      });
      assert.equal(j1.items.length, 10);
      assert.equal(j1.hasMore, true);
      assert.deepEqual(
        j1.items.map((x) => x.id),
        oracle.jugados.slice(0, 10).map((x) => x.match.id)
      );

      const j2 = await fetchAgendaSectionPage({
        complexId: 'comp_same_day',
        section: 'jugados',
        schedule: DEFAULT_SCHEDULE,
        todayYmd,
        nowMs: fixedNowMs,
        pageSize: 10,
        cursor: j1.nextCursor,
        adapter: mock.bookingAdapter,
      });
      assert.equal(j2.items.length, 5);
      assert.equal(j2.hasMore, false);
      assert.deepEqual(
        j2.items.map((x) => x.id),
        oracle.jugados.slice(10).map((x) => x.match.id)
      );
    }
  );

  await t.test(
    '2. Paridad total de clasificación, orden, cruce de medianoche, DST y estados especiales (0, 1, 9, 10, 11, 20, 21, 100 registros)',
    async () => {
      // A) Overnight 18:00 - 02:00 a las 01:15 AM ART del 2026-06-16 (todayYmd = 2026-06-16)
      resetBookingsQueryStateForTests();
      resetSharedDataStoresForTests();

      const overnightSchedule = normalizeComplexSchedule({
        timeZone: 'America/Argentina/Buenos_Aires',
        openingTime: '18:00',
        closingTime: '02:00',
      });
      const overnightNowMs = new Date('2026-06-16T01:15:00-03:00').getTime();
      const overnightToday = '2026-06-16';

      const overnightDocs = [
        {
          id: 'ov_played_yesterday',
          data: {
            complexId: 'comp_ov',
            date: '2026-06-15',
            startTime: '23:30',
            durationMinutes: 90, // 23:30 .. 01:00 -> ya jugó a la 01:15
            status: 'confirmado',
          },
        },
        {
          id: 'ov_live_legacy',
          data: {
            complexId: 'comp_ov',
            date: '2026-06-15', // fecha operativa legacy 15, madrugada 00:45 del 16 -> en juego
            startTime: '00:45',
            durationMinutes: 60,
            status: 'confirmado',
          },
        },
        {
          id: 'ov_next_v2_0130',
          data: {
            complexId: 'comp_ov',
            date: '2026-06-16',
            startTime: '01:30',
            durationMinutes: 60,
            status: 'confirmado',
          },
        },
        {
          id: 'ov_next_legacy_0145',
          data: {
            complexId: 'comp_ov',
            date: '2026-06-15', // aunque date='2026-06-15' < '2026-06-16', su startAtMs es 01:45 (> 01:30)!
            startTime: '01:45',
            durationMinutes: 60,
            status: 'confirmado',
          },
        },
        {
          id: 'ov_future_marked_played',
          data: {
            complexId: 'comp_ov',
            date: '2026-06-22', // > today + 1, pero marcado explícitamente jugado!
            startTime: '20:00',
            durationMinutes: 60,
            status: 'jugado',
          },
        },
        {
          id: 'ov_future_cancelled',
          data: {
            complexId: 'comp_ov',
            date: '2026-06-25',
            startTime: '21:00',
            durationMinutes: 60,
            status: 'cancelled',
          },
        },
        {
          id: 'ov_legacy_no_duration',
          data: {
            complexId: 'comp_ov',
            date: '2026-06-10',
            startTime: '20:00', // sin durationMinutes ni endTime -> fallback 60m -> jugado
            status: 'confirmado',
          },
        },
      ];

      const ovMock = createInstrumentedFirestoreMock({ bookings: overnightDocs });
      const ovOracle = classifyAndSortAgendaMatches(
        overnightDocs.map((d) => formatBookingToMatch({ id: d.id, ...d.data }, undefined, overnightSchedule)),
        overnightSchedule,
        overnightNowMs
      );

      // Precarga compartida reciente (1 sola lectura para las 3 secciones activas)
      await prefetchAgendaRecentWindow({
        complexId: 'comp_ov',
        todayYmd: overnightToday,
        schedule: overnightSchedule,
        adapter: ovMock.bookingAdapter,
      });

      const [ovLive, ovProx, ovJug, ovCanc] = await Promise.all([
        fetchAgendaSectionPage({
          complexId: 'comp_ov',
          section: 'en_juego',
          schedule: overnightSchedule,
          todayYmd: overnightToday,
          nowMs: overnightNowMs,
          pageSize: 10,
          adapter: ovMock.bookingAdapter,
        }),
        fetchAgendaSectionPage({
          complexId: 'comp_ov',
          section: 'proximos',
          schedule: overnightSchedule,
          todayYmd: overnightToday,
          nowMs: overnightNowMs,
          pageSize: 10,
          adapter: ovMock.bookingAdapter,
        }),
        fetchAgendaSectionPage({
          complexId: 'comp_ov',
          section: 'jugados',
          schedule: overnightSchedule,
          todayYmd: overnightToday,
          nowMs: overnightNowMs,
          pageSize: 10,
          adapter: ovMock.bookingAdapter,
        }),
        fetchAgendaSectionPage({
          complexId: 'comp_ov',
          section: 'cancelados',
          schedule: overnightSchedule,
          todayYmd: overnightToday,
          nowMs: overnightNowMs,
          pageSize: 10,
          adapter: ovMock.bookingAdapter,
        }),
      ]);

      assert.deepEqual(
        ovLive.items.map((x) => x.id),
        ovOracle.enJuego.map((x) => x.match.id)
      );
      assert.deepEqual(
        ovProx.items.map((x) => x.id),
        ovOracle.proximos.map((x) => x.match.id),
        'ov_next_v2_0130 debe ir antes que ov_next_legacy_0145 por startAtMs ASC'
      );
      assert.deepEqual(
        ovJug.items.map((x) => x.id),
        ovOracle.jugados.map((x) => x.match.id),
        'ov_future_marked_played (> today+1) + jugados históricos preservados en orden DESC exacto'
      );
      assert.deepEqual(
        ovCanc.items.map((x) => x.id),
        ovOracle.cancelados.map((x) => x.match.id)
      );

      // B) Tamaños 0, 1, 9, 10, 11, 20, 21 y recorrido completo de 100 registros heterogéneos
      for (const size of [0, 1, 9, 10, 11, 20, 21, 100]) {
        resetBookingsQueryStateForTests();
        resetSharedDataStoresForTests();

        const nySchedule = normalizeComplexSchedule({
          timeZone: 'America/New_York',
          openingTime: '08:00',
          closingTime: '23:00',
        });
        const dstNowMs = Date.parse('2026-03-08T17:30:00.000Z'); // Día cambio DST NY, 13:30 EDT
        const dstToday = '2026-03-08';

        const records: Array<{ id: string; data: Record<string, any> }> = [];
        for (let i = 0; i < size; i += 1) {
          const mod = i % 10;
          const id = `mix_${String(999 - i).padStart(3, '0')}`;
          if (mod === 0) {
            records.push({
              id,
              data: {
                complexId: `comp_sz_${size}`,
                date: dstToday,
                startTime: '13:00',
                durationMinutes: 90,
                status: 'confirmado',
              },
            });
          } else if (mod <= 3) {
            records.push({
              id,
              data: {
                complexId: `comp_sz_${size}`,
                date: addDaysIso(dstToday, Math.floor(i / 4)),
                startTime: `${pad2(15 + (i % 6))}:00`,
                durationMinutes: 60,
                status: 'confirmado',
              },
            });
          } else if (mod <= 7) {
            records.push({
              id,
              data: {
                complexId: `comp_sz_${size}`,
                date: addDaysIso(dstToday, -(1 + Math.floor(i / 5))),
                startTime: `${pad2(9 + (i % 10))}:00`,
                durationMinutes: 60,
                status: i % 2 === 0 ? 'jugado' : 'completed',
              },
            });
          } else {
            records.push({
              id,
              data: {
                complexId: `comp_sz_${size}`,
                date: addDaysIso(dstToday, i % 3 === 0 ? 4 : -2 - (i % 5)),
                startTime: `${pad2(10 + (i % 8))}:00`,
                durationMinutes: 60,
                status: i % 3 === 0 ? 'canceled' : 'cancelado',
              },
            });
          }
        }

        const szMock = createInstrumentedFirestoreMock({ bookings: records });
        const recordsByIdAsc = [...records].sort((a, b) =>
          a.id < b.id ? -1 : a.id > b.id ? 1 : 0
        );
        const szOracle = classifyAndSortAgendaMatches(
          recordsByIdAsc.map((r) => formatBookingToMatch({ id: r.id, ...r.data }, undefined, nySchedule)),
          nySchedule,
          dstNowMs
        );

        await prefetchAgendaRecentWindow({
          complexId: `comp_sz_${size}`,
          todayYmd: dstToday,
          schedule: nySchedule,
          adapter: szMock.bookingAdapter,
        });

        const walkAllPages = async (section: 'en_juego' | 'proximos' | 'jugados' | 'cancelados') => {
          const collectedIds: string[] = [];
          let cursor: any = null;
          let guard = 0;
          do {
            guard += 1;
            const res = await fetchAgendaSectionPage({
              complexId: `comp_sz_${size}`,
              section,
              schedule: nySchedule,
              todayYmd: dstToday,
              nowMs: dstNowMs,
              pageSize: 10,
              cursor,
              adapter: szMock.bookingAdapter,
            });
            assert.ok(res.items.length <= 10, `size=${size} section=${section} página <= 10`);
            collectedIds.push(...res.items.map((x) => String(x.id)));
            cursor = res.hasMore ? res.nextCursor : null;
          } while (cursor && guard < 25);

          assert.equal(new Set(collectedIds).size, collectedIds.length, `0 duplicados en ${section}`);
          return collectedIds;
        };

        assert.deepEqual(
          await walkAllPages('en_juego'),
          szOracle.enJuego.map((x) => String(x.match.id)),
          `size=${size} enJuego paridad total`
        );
        assert.deepEqual(
          await walkAllPages('proximos'),
          szOracle.proximos.map((x) => String(x.match.id)),
          `size=${size} proximos paridad total`
        );
        assert.deepEqual(
          await walkAllPages('jugados'),
          szOracle.jugados.map((x) => String(x.match.id)),
          `size=${size} jugados paridad total`
        );
        assert.deepEqual(
          await walkAllPages('cancelados'),
          szOracle.cancelados.map((x) => String(x.match.id)),
          `size=${size} cancelados paridad total`
        );
      }
    }
  );

  await t.test(
    '3. Ventana reciente compartida evita lecturas duplicadas entre secciones y reutiliza caché de Calendario (0 lecturas en [hoy-1, hoy+1])',
    async () => {
      resetBookingsQueryStateForTests();
      resetSharedDataStoresForTests();

      const fixedNowMs = Date.parse('2026-06-17T15:00:00.000Z'); // Miércoles 12:00 ART
      const todayYmd = '2026-06-17';
      const bookings: Array<{ id: string; data: Record<string, any> }> = [];

      // 20 reservas en [hoy - 1, hoy + 1] (mezcla en_juego, jugados de hoy, proximos de hoy/mañana, cancelados)
      for (let i = 0; i < 6; i += 1) {
        bookings.push({
          id: `rw_live_${i}`,
          data: {
            complexId: 'comp_reuse',
            date: todayYmd,
            startTime: '11:30',
            durationMinutes: 90,
            status: 'confirmado',
          },
        });
      }
      for (let i = 0; i < 6; i += 1) {
        bookings.push({
          id: `rw_past_${i}`,
          data: {
            complexId: 'comp_reuse',
            date: addDaysIso(todayYmd, -1),
            startTime: `${pad2(10 + i)}:00`,
            durationMinutes: 60,
            status: 'confirmado',
          },
        });
      }
      for (let i = 0; i < 6; i += 1) {
        bookings.push({
          id: `rw_fut_${i}`,
          data: {
            complexId: 'comp_reuse',
            date: addDaysIso(todayYmd, 1),
            startTime: `${pad2(16 + i)}:00`,
            durationMinutes: 60,
            status: 'confirmado',
          },
        });
      }
      for (let i = 0; i < 15; i += 1) {
        bookings.push({
          id: `far_fut_${i}`,
          data: {
            complexId: 'comp_reuse',
            date: addDaysIso(todayYmd, 4 + i),
            startTime: '19:00',
            durationMinutes: 60,
            status: 'confirmado',
          },
        });
        bookings.push({
          id: `far_past_${i}`,
          data: {
            complexId: 'comp_reuse',
            date: addDaysIso(todayYmd, -(3 + i)),
            startTime: '18:00',
            durationMinutes: 60,
            status: 'jugado',
          },
        });
      }
      bookings.push({
        id: 'canc_1',
        data: {
          complexId: 'comp_reuse',
          date: todayYmd,
          startTime: '20:00',
          durationMinutes: 60,
          status: 'cancelado',
        },
      });

      assert.ok(19 < AGENDA_RECENT_WINDOW_CAP);
      const mock = createInstrumentedFirestoreMock({ bookings });

      // A) Montar Calendario primero (cubre [2026-06-14, 2026-06-22], incluye [today-1, today+1])
      const hook = await mountHook<UseAgendaBookingsParams, UseAgendaBookingsResult>(
        useAgendaBookings,
        {
          complexId: 'comp_reuse',
          selectedDateStr: todayYmd,
          schedule: DEFAULT_SCHEDULE,
          nowMs: fixedNowMs,
          isListVisible: false,
          isCalendarVisible: true,
          adapter: mock.bookingAdapter,
        },
        dom
      );
      assert.equal(mock.getCalls('onSnapshot', 'bookings').length, 1);

      // B) Cambiar a Lista -> reutiliza [today-1, today+1] del rango semanal retenido con 0 getDocs para en_juego
      mock.resetCalls();
      await hook.rerender({
        complexId: 'comp_reuse',
        selectedDateStr: todayYmd,
        schedule: DEFAULT_SCHEDULE,
        nowMs: fixedNowMs,
        isListVisible: true,
        isCalendarVisible: false,
        adapter: mock.bookingAdapter,
      });

      const listGetDocs = mock.getCalls('getDocs', 'bookings');
      // Ninguna query debe volver a consultar date>=2026-06-16 (today-1) ni date<=2026-06-18 (today+1)
      const redundantRecentRangeQueries = listGetDocs.filter(
        (c) =>
          c.constraintsSummary?.includes('date>="2026-06-16"') ||
          c.constraintsSummary?.includes('date<="2026-06-18"')
      );
      assert.equal(
        redundantRecentRangeQueries.length,
        0,
        'proximos, jugados y en_juego deben reutilizar [today-1, today+1] cubierto por Calendario'
      );
      assert.equal(hook.current.sectionSlices.en_juego.items.length, 6);
      assert.equal(hook.current.sectionSlices.proximos.items.length, 10);
      assert.equal(hook.current.sectionSlices.jugados.items.length, 10);
      assert.equal(hook.current.sectionSlices.cancelados.items.length, 1);
      await hook.unmount();
    }
  );

  await t.test(
    '4. Navegación Agenda (Lista pág 2) -> Finanzas -> Agenda e invalidaciones granulares por pago vs cambio de estado',
    async () => {
      resetBookingsQueryStateForTests();
      resetFinanceQueryStateForTests();
      resetSharedDataStoresForTests();

      const fixedNowMs = Date.parse('2026-06-15T15:00:00.000Z');
      const todayYmd = '2026-06-15';
      const bookings: Array<{ id: string; data: Record<string, any> }> = [];
      for (let i = 0; i < 22; i += 1) {
        bookings.push({
          id: `past_${pad2(i + 1)}`,
          data: {
            complexId: 'comp_nav',
            date: addDaysIso(todayYmd, -(2 + i)),
            startTime: '19:00',
            durationMinutes: 60,
            status: 'jugado',
            paymentStatus: 'pending',
            price: 20000,
            deposit: 0,
            clientName: `Past ${i + 1}`,
          },
        });
      }
      for (let i = 0; i < 6; i += 1) {
        bookings.push({
          id: `fut_${pad2(i + 1)}`,
          data: {
            complexId: 'comp_nav',
            date: addDaysIso(todayYmd, 3 + i),
            startTime: '20:00',
            durationMinutes: 60,
            status: 'confirmado',
            paymentStatus: 'pending',
            price: 20000,
            deposit: 0,
            clientName: `Fut ${i + 1}`,
          },
        });
      }

      const mock = createInstrumentedFirestoreMock({
        bookings,
        operations: [
          {
            id: 'op_1',
            data: {
              complexId: 'comp_nav',
              ticketCode: 'R-001',
              operationType: 'court_booking',
              contractualAmount: 20000,
              totalCollected: 20000,
              amountPending: 0,
              paymentStatus: 'paid',
              paymentMethod: 'cash',
              createdAt: new FakeTimestamp(fixedNowMs - 60000),
            },
          },
        ],
        financial_movements: [
          {
            id: 'mov_1',
            data: {
              complexId: 'comp_nav',
              operationId: 'op_1',
              ticketCode: 'R-001',
              flow: 'income',
              category: 'booking_payment',
              amount: 20000,
              paymentMethod: 'cash',
              effectiveDate: new FakeTimestamp(fixedNowMs - 60000),
              paidAt: new FakeTimestamp(fixedNowMs - 60000),
            },
          },
        ],
      });

      const agenda1 = await mountHook<UseAgendaBookingsParams, UseAgendaBookingsResult>(
        useAgendaBookings,
        {
          complexId: 'comp_nav',
          selectedDateStr: todayYmd,
          schedule: DEFAULT_SCHEDULE,
          nowMs: fixedNowMs,
          isListVisible: true,
          isCalendarVisible: false,
          adapter: mock.bookingAdapter,
        },
        dom
      );
      setAgendaNavState('comp_nav', {
        viewMode: 'list',
        collapsedSections: { cancelados: false },
      });

      assert.equal(agenda1.current.sectionSlices.jugados.items.length, 10);
      assert.equal(agenda1.current.sectionSlices.proximos.items.length, 6);

      // Cargar página 2 de jugados (20)
      await agenda1.act(async () => {
        await agenda1.current.loadMoreSection('jugados');
      });
      assert.equal(agenda1.current.sectionSlices.jugados.items.length, 20);
      assert.equal(agenda1.current.sectionSlices.jugados.hasMore, true);

      // Salir a Finanzas
      await agenda1.unmount();

      const courts: Court[] = [
        { id: 'c1', complexId: 'comp_nav', name: 'Cancha 1', surface: 'Sintético', type: '5', pricePerHour: 20000 } as any,
      ];
      const financeHook = await mountHook<UseFinanceDataParams, ReturnType<typeof useFinanceData>>(
        useFinanceData,
        {
          complexId: 'comp_nav',
          courts,
          users: [{ id: 'u_seed', name: 'Cliente Seed', phone: '' }],
          financePeriod: 'today',
          includeExpenseCatalog: false,
          adapter: mock.financeAdapter,
          bookingAdapter: mock.bookingAdapter,
          isOwnerOverride: true,
          skipVenueProfileSubscription: true,
          nowMsOverride: fixedNowMs,
        },
        dom
      );
      assert.equal(financeHook.current.financeSnapshot.currentSummary.economicIncome, 20000);
      await financeHook.unmount();

      // Volver a Agenda -> restaura 20 jugados y 6 próximos con 0 lecturas de Firestore
      mock.resetCalls();
      const agenda2 = await mountHook<UseAgendaBookingsParams, UseAgendaBookingsResult>(
        useAgendaBookings,
        {
          complexId: 'comp_nav',
          selectedDateStr: todayYmd,
          schedule: DEFAULT_SCHEDULE,
          nowMs: fixedNowMs,
          isListVisible: true,
          isCalendarVisible: false,
          adapter: mock.bookingAdapter,
        },
        dom
      );
      assert.equal(mock.getCalls('getDocs', 'bookings').length, 0);
      assert.equal(mock.getCalls('onSnapshot', 'bookings').length, 0);
      assert.equal(agenda2.current.sectionSlices.jugados.items.length, 20);
      assert.equal(agenda2.current.sectionSlices.proximos.items.length, 6);
      assert.equal(getAgendaNavState('comp_nav').collapsedSections.cancelados, false);

      // A) Mutación de PAGO ONLY -> conserva las 20 páginas de jugados y actualiza paymentStatus con 0 lecturas
      mock.resetCalls();
      await agenda2.act(async () => {
        const patchedTarget: Record<string, any> = {
          ...(mock.collections.bookings.get('fut_01') || {}),
          paymentStatus: 'paid',
          deposit: 20000,
        };
        mock.collections.bookings.set('fut_01', patchedTarget);
        patchBookingsInCache('comp_nav', [
          { id: 'fut_01', patch: { paymentStatus: 'paid', payment_status: 'paid', deposit: 20000 } },
        ]);
        invalidateBookingsCache('comp_nav', {
          range: { startDate: patchedTarget.date, endDate: patchedTarget.date },
          bookingIds: ['fut_01'],
          preserveEntityStore: true,
          preservePageListOnUpdate: true,
        });
      });
      assert.equal(mock.getCalls('getDocs', 'bookings').length, 0, 'Parche de pago conserva páginas con 0 lecturas');
      assert.equal(agenda2.current.sectionSlices.jugados.items.length, 20);
      const paidFut = agenda2.current.sectionSlices.proximos.items.find((m) => m.id === 'fut_01');
      assert.equal(paidFut?.paymentStatus, 'paid');

      // B) Mutación de ESTADO (fut_02 pasa de confirmado -> cancelado) -> solo secciones afectadas refrescan
      mock.resetCalls();
      await agenda2.act(async () => {
        const updatedDoc: Record<string, any> = {
          ...(mock.collections.bookings.get('fut_02') || {}),
          status: 'cancelado',
        };
        mock.collections.bookings.set('fut_02', updatedDoc);
        upsertBookingInCache('comp_nav', { id: 'fut_02', ...updatedDoc });
        invalidateBookingsCache('comp_nav', {
          range: { startDate: updatedDoc.date, endDate: updatedDoc.date },
          bookingIds: ['fut_02'],
          reason: 'booking_status_updated',
          preserveEntityStore: true,
          preservePageListOnUpdate: false,
        });
      });

      assert.equal(
        agenda2.current.sectionSlices.proximos.items.some((m) => m.id === 'fut_02'),
        false,
        'fut_02 cancelado sale inmediatamente de Próximos'
      );
      assert.equal(agenda2.current.sectionSlices.proximos.items.length, 5);
      assert.equal(
        agenda2.current.sectionSlices.cancelados.items.some((m) => m.id === 'fut_02'),
        true,
        'fut_02 cancelado entra inmediatamente en Cancelados'
      );

      // Verificación de aislamiento de QueryPageStore (no hay claves mezcladas ni entidades perdidas)
      assert.ok(sharedQueryPageStore.listQueries({ complexId: 'comp_nav', collection: 'bookings' }).length > 0);
      assert.ok(sharedEntityStore.getStats('comp_nav', 'bookings').totalEntities > 0);

      await agenda2.unmount();
    }
  );

  await t.test(
    '5. Transiciones temporales sin escrituras Firestore, vuelta de segundo plano (visibilitychange/focus), medianoche y condición temporal no resuelta',
    async () => {
      resetBookingsQueryStateForTests();
      resetSharedDataStoresForTests();

      // A) ScheduleView real con reloj controlado: Próximos -> En juego (setInterval) -> Jugados (visibilitychange sin timer)
      const realDateNow = Date.now;
      const realSetInterval = globalThis.setInterval;
      const realClearInterval = globalThis.clearInterval;
      let fakeNowMs = new Date('2026-06-18T14:55:00-03:00').getTime();
      const capturedIntervals: Array<{ id: number; fn: Function; ms: number }> = [];
      let nextTimerId = 1;

      Date.now = () => fakeNowMs;
      (globalThis as any).setInterval = (fn: Function, ms: number) => {
        const id = nextTimerId++;
        capturedIntervals.push({ id, fn, ms });
        return id as any;
      };
      (globalThis as any).clearInterval = (id: any) => {
        const idx = capturedIntervals.findIndex((t) => t.id === id);
        if (idx >= 0) capturedIntervals.splice(idx, 1);
      };

      const container = dom.document.createElement('div');
      const root: Root = createRoot(container);

      try {
        const matchSample = formatBookingToMatch(
          {
            id: 'live_transition_1',
            complexId: '',
            date: '2026-06-18',
            startTime: '15:00',
            durationMinutes: 60,
            status: 'confirmado',
            courtId: 'c1',
            courtName: 'Cancha 1',
            clientName: 'Luciano',
          },
          undefined,
          DEFAULT_SCHEDULE
        );

        await React.act(async () => {
          setAgendaNavState('', {
            viewMode: 'list',
            collapsedSections: {
              en_juego: false,
              proximos: false,
              jugados: false,
              cancelados: true,
            },
          });
          root.render(
            React.createElement(ScheduleView, {
              complexId: '',
              initialViewMode: 'list',
              initialCourts: [
                {
                  id: 'c1',
                  complexId: '',
                  name: 'Cancha 1',
                  surface: 'Sintético',
                  type: '5',
                  pricePerHour: 20000,
                } as any,
              ],
              controlledBookings: [matchSample],
              onMatchClick: () => {},
              onNewBooking: () => {},
            })
          );
        });
        await flushReact();

        const getSectionCardText = (sectionTitle: string): string => {
          const text = container.textContent ?? '';
          const order = ['En juego', 'Próximos', 'Finalizados', 'Cancelados'];
          const idx = order.indexOf(sectionTitle);
          const start = text.indexOf(sectionTitle);
          if (start === -1) return '';
          const nextTitle = order[idx + 1];
          const end = nextTitle ? text.indexOf(nextTitle, start + sectionTitle.length) : -1;
          return end === -1 ? text.slice(start) : text.slice(start, end);
        };

        assert.equal(capturedIntervals.some((t) => t.ms === 60000), true, 'ScheduleView registra timer de 60s');
        assert.ok(getSectionCardText('Próximos').includes('Luciano'), '14:55 -> Luciano en Próximos');
        assert.ok(!getSectionCardText('En juego').includes('Luciano'), '14:55 -> En juego vacío');
        assert.ok(!getSectionCardText('Finalizados').includes('Luciano'), '14:55 -> Finalizados vacío');

        // Avanza reloj a 15:02 y dispara tick de 60s (sin escrituras en Firestore)
        fakeNowMs = new Date('2026-06-18T15:02:00-03:00').getTime();
        await React.act(async () => {
          for (const tmr of capturedIntervals) {
            if (tmr.ms === 60000) tmr.fn();
          }
        });
        await flushReact(4);

        assert.ok(getSectionCardText('En juego').includes('Luciano'), '15:02 -> Luciano en En juego');
        assert.ok(!getSectionCardText('Próximos').includes('Luciano'), '15:02 -> Próximos vacío');

        // Simula segundo plano hasta 16:05 (sin ejecutar setInterval!) y vuelta a primer plano vía visibilitychange
        fakeNowMs = new Date('2026-06-18T16:05:00-03:00').getTime();
        dom.document.visibilityState = 'visible';
        await React.act(async () => {
          dom.emitDocumentEvent('visibilitychange');
        });
        await flushReact(4);

        assert.ok(getSectionCardText('Finalizados').includes('Luciano'), '16:05 tras visibilitychange -> Luciano en Finalizados inmediato');
        assert.ok(!getSectionCardText('En juego').includes('Luciano'), '16:05 tras visibilitychange -> En juego vacío');

        // Prueba también retorno vía focus
        fakeNowMs = new Date('2026-06-18T14:55:00-03:00').getTime();
        await React.act(async () => {
          dom.emitWindowEvent('focus');
        });
        assert.ok(getSectionCardText('Próximos').includes('Luciano'));
      } finally {
        await React.act(async () => {
          root.unmount();
        });
        Date.now = realDateNow;
        globalThis.setInterval = realSetInterval;
        globalThis.clearInterval = realClearInterval;
      }

      // B) Hook useAgendaBookings + navegación salir/volver dentro del TTL tras transición de reloj (0 getDocs) + cruce de medianoche + temporal no resuelto
      resetBookingsQueryStateForTests();
      resetSharedDataStoresForTests();

      const t1455 = new Date('2026-06-18T14:55:00-03:00').getTime();
      const t1502 = new Date('2026-06-18T15:02:00-03:00').getTime();
      const t1602 = new Date('2026-06-18T16:02:00-03:00').getTime();
      const tNextDay = new Date('2026-06-19T00:05:00-03:00').getTime();

      const mock = createInstrumentedFirestoreMock({
        bookings: [
          {
            id: 'tr_1',
            data: {
              complexId: 'comp_clk',
              date: '2026-06-18',
              startTime: '15:00',
              durationMinutes: 60,
              status: 'confirmado',
            },
          },
          {
            id: 'tr_unresolved_active',
            data: {
              complexId: 'comp_clk',
              date: '2026-06-18',
              startTime: '99:99', // hora corrupta -> temporal.valid=false -> cae en jugados igual que classifyAndSortAgendaMatches
              status: 'confirmado',
            },
          },
          {
            id: 'tr_unresolved_cancelled',
            data: {
              complexId: 'comp_clk',
              date: '2026-06-18',
              startTime: '99:99',
              status: 'cancelado',
            },
          },
        ],
      });

      const h1 = await mountHook<UseAgendaBookingsParams, UseAgendaBookingsResult>(
        useAgendaBookings,
        {
          complexId: 'comp_clk',
          selectedDateStr: '2026-06-18',
          schedule: DEFAULT_SCHEDULE,
          nowMs: t1455,
          isListVisible: true,
          isCalendarVisible: false,
          adapter: mock.bookingAdapter,
        },
        dom
      );

      let grouped = classifyAndSortAgendaMatches(h1.current.listBookings, DEFAULT_SCHEDULE, t1455);
      assert.deepEqual(grouped.proximos.map((x) => x.match.id), ['tr_1']);
      assert.deepEqual(grouped.jugados.map((x) => x.match.id), ['tr_unresolved_active']);
      assert.deepEqual(grouped.cancelados.map((x) => x.match.id), ['tr_unresolved_cancelled']);

      // Cambio a Calendario y vuelta a Lista a las 15:02 (0 lecturas nuevas)
      mock.resetCalls();
      await h1.rerender({
        complexId: 'comp_clk',
        selectedDateStr: '2026-06-18',
        schedule: DEFAULT_SCHEDULE,
        nowMs: t1502,
        isListVisible: false,
        isCalendarVisible: true,
        adapter: mock.bookingAdapter,
      });
      await h1.rerender({
        complexId: 'comp_clk',
        selectedDateStr: '2026-06-18',
        schedule: DEFAULT_SCHEDULE,
        nowMs: t1502,
        isListVisible: true,
        isCalendarVisible: false,
        adapter: mock.bookingAdapter,
      });
      assert.equal(mock.getCalls('getDocs', 'bookings').length, 0);
      grouped = classifyAndSortAgendaMatches(h1.current.listBookings, DEFAULT_SCHEDULE, t1502);
      assert.deepEqual(grouped.enJuego.map((x) => x.match.id), ['tr_1']);
      assert.equal(grouped.proximos.length, 0);

      // Salir de Agenda (desmontar) y volver a las 16:02 dentro del TTL (0 lecturas de Firestore)
      await h1.unmount();
      mock.resetCalls();
      const h2 = await mountHook<UseAgendaBookingsParams, UseAgendaBookingsResult>(
        useAgendaBookings,
        {
          complexId: 'comp_clk',
          selectedDateStr: '2026-06-18',
          schedule: DEFAULT_SCHEDULE,
          nowMs: t1602,
          isListVisible: true,
          isCalendarVisible: false,
          adapter: mock.bookingAdapter,
        },
        dom
      );
      assert.equal(mock.getCalls('getDocs', 'bookings').length, 0);
      grouped = classifyAndSortAgendaMatches(h2.current.listBookings, DEFAULT_SCHEDULE, t1602);
      assert.ok(grouped.jugados.some((x) => x.match.id === 'tr_1'));
      assert.equal(grouped.enJuego.length, 0);

      // Cambio de medianoche (00:05 del 2026-06-19) actualiza todayYmd y recarga automáticamente con la fecha nueva
      mock.resetCalls();
      await h2.rerender({
        complexId: 'comp_clk',
        selectedDateStr: '2026-06-19',
        schedule: DEFAULT_SCHEDULE,
        nowMs: tNextDay,
        isListVisible: true,
        isCalendarVisible: false,
        adapter: mock.bookingAdapter,
      });
      assert.ok(mock.getCalls('getDocs', 'bookings').length >= 1, 'Al cruzar medianoche cambia todayYmd y re-consulta');
      await h2.unmount();
    }
  );

  await t.test(
    '6. Persistencia temporal de expansión/contracción de secciones en Lista durante la sesión y reinicio en nueva sesión',
    async () => {
      resetBookingsQueryStateForTests();
      resetSharedDataStoresForTests();

      const findButtons = (rootNode: any): any[] => {
        const result: any[] = [];
        const walk = (n: any) => {
          if (!n) return;
          if (n.tagName === 'BUTTON') result.push(n);
          for (const c of n.childNodes ?? []) walk(c);
        };
        walk(rootNode);
        return result;
      };

      const findButtonByText = (rootNode: any, label: string) =>
        findButtons(rootNode).find((b) => (b.textContent ?? '').trim() === label);

      const getExpandedState = (rootNode: any) => ({
        en_juego: findButtonByText(rootNode, 'En juego')?.getAttribute('aria-expanded'),
        proximos: findButtonByText(rootNode, 'Próximos')?.getAttribute('aria-expanded'),
        jugados: findButtonByText(rootNode, 'Finalizados')?.getAttribute('aria-expanded'),
        cancelados: findButtonByText(rootNode, 'Cancelados')?.getAttribute('aria-expanded'),
      });

      const clickButton = async (btn: any) => {
        assert.ok(btn, 'Debe existir el botón a pulsar');
        await React.act(async () => {
          btn.dispatchEvent({ type: 'click' });
        });
        await flushReact(2);
      };

      const sampleBookings = [
        formatBookingToMatch(
          {
            id: 'sess_live',
            complexId: 'comp_sess',
            date: '2026-06-18',
            startTime: '15:00',
            durationMinutes: 60,
            status: 'confirmado',
            courtId: 'c1',
            courtName: 'Cancha 1',
            clientName: 'Cliente EnJuego',
          },
          undefined,
          DEFAULT_SCHEDULE
        ),
        formatBookingToMatch(
          {
            id: 'sess_next',
            complexId: 'comp_sess',
            date: '2026-06-18',
            startTime: '18:00',
            durationMinutes: 60,
            status: 'confirmado',
            courtId: 'c1',
            courtName: 'Cancha 1',
            clientName: 'Cliente Proximo',
          },
          undefined,
          DEFAULT_SCHEDULE
        ),
        formatBookingToMatch(
          {
            id: 'sess_done',
            complexId: 'comp_sess',
            date: '2026-06-18',
            startTime: '11:00',
            durationMinutes: 60,
            status: 'jugado',
            courtId: 'c1',
            courtName: 'Cancha 1',
            clientName: 'Cliente Finalizado',
          },
          undefined,
          DEFAULT_SCHEDULE
        ),
        formatBookingToMatch(
          {
            id: 'sess_cancel',
            complexId: 'comp_sess',
            date: '2026-06-18',
            startTime: '12:00',
            durationMinutes: 60,
            status: 'cancelado',
            courtId: 'c1',
            courtName: 'Cancha 1',
            clientName: 'Cliente Cancelado',
          },
          undefined,
          DEFAULT_SCHEDULE
        ),
      ];

      const mountAgenda = async (viewMode?: 'calendar' | 'list') => {
        const container = dom.document.createElement('div');
        const root: Root = createRoot(container);
        await React.act(async () => {
          root.render(
            React.createElement(ScheduleView, {
              complexId: 'comp_sess',
              ...(viewMode ? { initialViewMode: viewMode } : {}),
              initialCourts: [
                {
                  id: 'c1',
                  complexId: 'comp_sess',
                  name: 'Cancha 1',
                  surface: 'Sintético',
                  type: '5',
                  pricePerHour: 20000,
                } as any,
              ],
              controlledBookings: sampleBookings,
              onMatchClick: () => {},
              onNewBooking: () => {},
            })
          );
        });
        await flushReact(2);
        return {
          container,
          unmount: async () => {
            await React.act(async () => {
              root.unmount();
            });
          },
        };
      };

      const realDateNow = Date.now;
      Date.now = () => new Date('2026-06-18T15:30:00-03:00').getTime();

      try {
        // 1. Primera entrada: las cuatro secciones cerradas
        const m1 = await mountAgenda('list');
        assert.deepEqual(getExpandedState(m1.container), {
          en_juego: 'false',
          proximos: 'false',
          jugados: 'false',
          cancelados: 'false',
        });
        assert.ok(!m1.container.textContent.includes('Cliente Finalizado'));

        // 2. Abrir únicamente Finalizados y salir (desmontar simulando navegar a Finanzas)
        await clickButton(findButtonByText(m1.container, 'Finalizados'));
        assert.deepEqual(getExpandedState(m1.container), {
          en_juego: 'false',
          proximos: 'false',
          jugados: 'true',
          cancelados: 'false',
        });
        assert.ok(m1.container.textContent.includes('Cliente Finalizado'));
        await m1.unmount();

        // 3. Volver a Lista: Finalizados continúa abierto y el resto cerrado
        const m2 = await mountAgenda('list');
        assert.deepEqual(getExpandedState(m2.container), {
          en_juego: 'false',
          proximos: 'false',
          jugados: 'true',
          cancelados: 'false',
        });
        assert.ok(m2.container.textContent.includes('Cliente Finalizado'));

        // 4. Cerrar Finalizados, abrir En juego y Cancelados; cambiar a Calendario y volver a Lista
        await clickButton(findButtonByText(m2.container, 'Finalizados'));
        await clickButton(findButtonByText(m2.container, 'En juego'));
        await clickButton(findButtonByText(m2.container, 'Cancelados'));
        assert.deepEqual(getExpandedState(m2.container), {
          en_juego: 'true',
          proximos: 'false',
          jugados: 'false',
          cancelados: 'true',
        });

        await clickButton(findButtonByText(m2.container, 'Calendario'));
        assert.equal(findButtonByText(m2.container, 'En juego'), undefined, 'En Calendario no se muestran secciones de Lista');
        await clickButton(findButtonByText(m2.container, 'Lista'));
        assert.deepEqual(getExpandedState(m2.container), {
          en_juego: 'true',
          proximos: 'false',
          jugados: 'false',
          cancelados: 'true',
        });
        assert.ok(m2.container.textContent.includes('Cliente EnJuego'));
        assert.ok(m2.container.textContent.includes('Cliente Cancelado'));

        // 5. Cerrar todas las secciones, desmontar y volver a montar: todas continúan cerradas
        await clickButton(findButtonByText(m2.container, 'En juego'));
        await clickButton(findButtonByText(m2.container, 'Cancelados'));
        await m2.unmount();

        const m3 = await mountAgenda('list');
        assert.deepEqual(getExpandedState(m3.container), {
          en_juego: 'false',
          proximos: 'false',
          jugados: 'false',
          cancelados: 'false',
        });

        // Dejar una abierta antes de simular nueva sesión de aplicación
        await clickButton(findButtonByText(m3.container, 'Próximos'));
        assert.equal(getExpandedState(m3.container).proximos, 'true');
        await m3.unmount();

        // 6. Simular nueva sesión de aplicación (cierre de sesión / reinicio de memoria de sesión)
        clearSessionNavigationState();
        const m4 = await mountAgenda('list');
        assert.deepEqual(getExpandedState(m4.container), {
          en_juego: 'false',
          proximos: 'false',
          jugados: 'false',
          cancelados: 'false',
        });
        await m4.unmount();
      } finally {
        Date.now = realDateNow;
      }
    }
  );
});
