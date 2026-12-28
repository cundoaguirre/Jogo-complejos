import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { createRoot, type Root } from 'react-dom/client';
import {
  AGENDA_RECENT_WINDOW_CAP,
  fetchAgendaSectionPage,
  getCachedAgendaSectionQuery,
  prefetchAgendaRecentWindow,
  resetBookingsQueryStateForTests,
  type BookingQueryAdapter,
} from '../src/lib/bookings';
import { resetSharedDataStoresForTests } from '../src/shared/data';
import { normalizeComplexSchedule } from '../src/shared/temporal';
import { classifyAndSortAgendaMatches } from '../src/modules/agenda/domain/agendaTemporalHelpers';
import { formatBookingToMatch } from '../src/lib/bookings/bookingMapper';
import {
  useAgendaBookings,
  type UseAgendaBookingsParams,
  type UseAgendaBookingsResult,
} from '../src/modules/agenda/hooks/useAgendaBookings';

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

interface RecordedCall {
  kind: 'getDoc' | 'getDocs' | 'onSnapshot';
  collection: string;
  docsReturned: number;
  constraintsSummary: string;
  constraints: MockConstraint[];
}

function createInstrumentedFirestoreMock(
  seed?: { bookings?: Array<{ id: string; data: Record<string, any> }> },
  hooks?: {
    onBeforeGetDocs?: (info: {
      colName: string;
      constraints: MockConstraint[];
      summary: string;
    }) => Promise<void> | void;
  }
) {
  const bookings = new Map<string, Record<string, any>>(
    (seed?.bookings ?? []).map((d) => [d.id, { ...d.data }])
  );
  const calls: RecordedCall[] = [];

  const makeDocSnap = (colName: string, id: string, data?: Record<string, any>) => ({
    id,
    exists: () => data !== undefined,
    data: () => (data ? { ...data } : undefined),
    ref: { id, path: `${colName}/${id}` },
  });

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

  const evaluateQuery = (constraints: MockConstraint[]) => {
    let rows = Array.from(bookings.entries()).map(([id, data]) => ({ id, data: { ...data } }));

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
            if (typeof c.value === 'string' && typeof rawVal !== 'string') return false;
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

    return rows.map((r) => makeDocSnap('bookings', r.id, r.data));
  };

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
      const data = bookings.get(ref.id);
      calls.push({
        kind: 'getDoc',
        collection: ref.__col,
        docsReturned: data ? 1 : 0,
        constraintsSummary: '',
        constraints: [],
      });
      return makeDocSnap(ref.__col, ref.id, data);
    },
    getDocs: async (q: any) => {
      const constraints: MockConstraint[] = q.constraints ?? [];
      const summary = summarize(constraints);
      const entry: RecordedCall = {
        kind: 'getDocs',
        collection: q.__col,
        docsReturned: 0,
        constraintsSummary: summary,
        constraints,
      };
      calls.push(entry);
      if (hooks?.onBeforeGetDocs) {
        await hooks.onBeforeGetDocs({ colName: q.__col, constraints, summary });
      }
      const docs = evaluateQuery(constraints);
      entry.docsReturned = docs.length;
      return { docs } as any;
    },
    onSnapshot: (q: any, onNext: any) => {
      const constraints: MockConstraint[] = q.constraints ?? [];
      const docs = evaluateQuery(constraints);
      calls.push({
        kind: 'onSnapshot',
        collection: q.__col,
        docsReturned: docs.length,
        constraintsSummary: summarize(constraints),
        constraints,
      });
      onNext({ docs, metadata: { fromCache: false } });
      return () => {};
    },
  };

  const isRecentWindowPrefetchCall = (c: RecordedCall, minYmd: string, maxYmd: string) =>
    c.kind === 'getDocs' &&
    c.collection === 'bookings' &&
    c.constraintsSummary.includes(`date>="${minYmd}"`) &&
    c.constraintsSummary.includes(`date<="${maxYmd}"`) &&
    c.constraintsSummary.includes(`limit(${AGENDA_RECENT_WINDOW_CAP + 1})`);

  return {
    bookingAdapter: adapter as unknown as BookingQueryAdapter,
    bookings,
    calls,
    resetCalls: () => {
      calls.length = 0;
    },
    getDocsCalls: () => calls.filter((c) => c.kind === 'getDocs' && c.collection === 'bookings'),
    getPrefetchCalls: (minYmd: string, maxYmd: string) =>
      calls.filter((c) => isRecentWindowPrefetchCall(c, minYmd, maxYmd)),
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
    constructor(tag: string) {
      super();
      this.tagName = tag.toUpperCase();
      this.nodeName = this.tagName;
    }
    addEventListener() {}
    removeEventListener() {}
    setAttribute(k: string, v: string) {
      this.attrs[k] = String(v);
    }
    removeAttribute(k: string) {
      delete this.attrs[k];
    }
  }
  class FakeIFrameElement extends FakeElement {}
  class FakeText extends FakeNode {
    nodeType = 3;
    constructor(public nodeValue: string) {
      super();
    }
  }

  const win: any = globalThis;
  win.HTMLIFrameElement = FakeIFrameElement;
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
    addEventListener() {},
    removeEventListener() {},
  };
  doc.body = Object.assign(new FakeElement('body'), { ownerDocument: doc });
  doc.documentElement.ownerDocument = doc;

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

async function flushReact(cycles = 12) {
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

const pad2 = (n: number) => String(n).padStart(2, '0');

const DEFAULT_SCHEDULE = normalizeComplexSchedule({
  timeZone: 'America/Argentina/Buenos_Aires',
  openingTime: '08:00',
  closingTime: '23:00',
});

// 2026-06-15 12:00 ART (15:00 UTC)
const FIXED_NOW_MS = Date.parse('2026-06-15T15:00:00.000Z');
const TODAY_YMD = '2026-06-15';
const MIN_RECENT_YMD = '2026-06-14';
const MAX_RECENT_YMD = '2026-06-16';

function buildMixedBookings(complexId = 'comp_5a') {
  return [
    // En juego hoy 11:30 - 12:30
    {
      id: 'b_live_1',
      data: {
        complexId,
        date: TODAY_YMD,
        startTime: '11:30',
        durationMinutes: 60,
        status: 'confirmado',
        clientName: 'Live 1',
      },
    },
    // En juego trasnoche (ayer 23:30? No, hoy 11:45)
    {
      id: 'b_live_2',
      data: {
        complexId,
        date: TODAY_YMD,
        startTime: '11:45',
        durationMinutes: 60,
        status: 'confirmado',
        clientName: 'Live 2',
      },
    },
    // Próximos dentro de ventana [hoy-1, hoy+1]
    {
      id: 'b_prox_win_1',
      data: {
        complexId,
        date: TODAY_YMD,
        startTime: '15:00',
        durationMinutes: 60,
        status: 'confirmado',
        clientName: 'Prox Win 1',
      },
    },
    {
      id: 'b_prox_win_2',
      data: {
        complexId,
        date: MAX_RECENT_YMD,
        startTime: '18:00',
        durationMinutes: 60,
        status: 'confirmado',
        clientName: 'Prox Win 2',
      },
    },
    // Próximos fuera de ventana (>= hoy+2)
    {
      id: 'b_prox_far_1',
      data: {
        complexId,
        date: '2026-06-17',
        startTime: '10:00',
        durationMinutes: 60,
        status: 'confirmado',
        clientName: 'Prox Far 1',
      },
    },
    {
      id: 'b_prox_far_2',
      data: {
        complexId,
        date: '2026-06-20',
        startTime: '20:00',
        durationMinutes: 60,
        status: 'confirmado',
        clientName: 'Prox Far 2',
      },
    },
    // Jugados dentro de ventana [hoy-1, hoy+1]
    {
      id: 'b_jug_win_1',
      data: {
        complexId,
        date: MIN_RECENT_YMD,
        startTime: '21:00',
        durationMinutes: 60,
        status: 'jugado',
        clientName: 'Jug Win 1',
      },
    },
    {
      id: 'b_jug_win_2',
      data: {
        complexId,
        date: TODAY_YMD,
        startTime: '09:00',
        durationMinutes: 60,
        status: 'confirmado',
        clientName: 'Jug Win 2',
      },
    },
    // Jugados fuera de ventana (<= hoy-2)
    {
      id: 'b_jug_past_1',
      data: {
        complexId,
        date: '2026-06-13',
        startTime: '19:00',
        durationMinutes: 60,
        status: 'jugado',
        clientName: 'Jug Past 1',
      },
    },
    {
      id: 'b_jug_past_2',
      data: {
        complexId,
        date: '2026-06-10',
        startTime: '17:00',
        durationMinutes: 60,
        status: 'jugado',
        clientName: 'Jug Past 2',
      },
    },
    // Jugado futuro (> hoy+1) — debe seguir siendo encontrado por la consulta future_played
    {
      id: 'b_jug_future',
      data: {
        complexId,
        date: '2026-06-18',
        startTime: '14:00',
        durationMinutes: 60,
        status: 'jugado',
        clientName: 'Jug Future',
      },
    },
    // Cancelado
    {
      id: 'b_cancel_1',
      data: {
        complexId,
        date: TODAY_YMD,
        startTime: '16:00',
        durationMinutes: 60,
        status: 'cancelado',
        clientName: 'Cancel 1',
      },
    },
    // Otro complejo (no debe colarse)
    {
      id: 'b_other_complex',
      data: {
        complexId: 'comp_other',
        date: TODAY_YMD,
        startTime: '11:30',
        durationMinutes: 60,
        status: 'confirmado',
        clientName: 'Other Complex',
      },
    },
  ];
}

test('Intervención 5A — Coordinación y reutilización de prefetchAgendaRecentWindow', async (t) => {
  const dom = setupDom();
  t.after(() => {
    dom.cleanup();
    resetBookingsQueryStateForTests();
    resetSharedDataStoresForTests();
  });

  await t.test(
    '1, 2, 3, 4 y 9. Con forceRefresh=true: prefetch corre 1 sola vez, en_juego no re-prefetchea, proximos arranca en hoy+2, jugados arranca past_window en hoy-2 conservando future_played, y paridad exacta con el oráculo',
    async () => {
      resetBookingsQueryStateForTests();
      resetSharedDataStoresForTests();

      const seeded = buildMixedBookings('comp_5a');
      const mock = createInstrumentedFirestoreMock({ bookings: seeded });
      const complexSeed = seeded.filter((b) => b.data.complexId === 'comp_5a');
      const oracle = classifyAndSortAgendaMatches(
        complexSeed.map((s) => formatBookingToMatch({ id: s.id, ...s.data }, undefined, DEFAULT_SCHEDULE)),
        DEFAULT_SCHEDULE,
        FIXED_NOW_MS
      );

      const hook = await mountHook<UseAgendaBookingsParams, UseAgendaBookingsResult>(
        useAgendaBookings,
        {
          complexId: 'comp_5a',
          selectedDateStr: TODAY_YMD,
          schedule: DEFAULT_SCHEDULE,
          nowMs: FIXED_NOW_MS,
          isListVisible: true,
          isCalendarVisible: false,
          adapter: mock.bookingAdapter,
        },
        dom
      );

      // Limpiamos llamadas de la carga inicial y forzamos un ciclo completo con forceRefresh=true
      mock.resetCalls();
      await hook.act(() => {
        hook.current.refresh();
      });

      const getDocsCalls = mock.getDocsCalls();
      const prefetchCalls = mock.getPrefetchCalls(MIN_RECENT_YMD, MAX_RECENT_YMD);

      // (1) & (2): prefetch de [hoy-1, hoy+1] con limit(81) ejecutado EXACTAMENTE 1 vez
      assert.equal(
        prefetchCalls.length,
        1,
        `Esperado 1 prefetch de ventana reciente con forceRefresh=true, recibido ${prefetchCalls.length}: ${getDocsCalls.map((c) => c.constraintsSummary).join(' ; ')}`
      );

      // Ninguna query de en_juego (con ambos extremos minRecentYmd y maxRecentYmd y limit != 81)
      const enJuegoPaginatedCalls = getDocsCalls.filter(
        (c) =>
          c.constraintsSummary.includes(`date>="${MIN_RECENT_YMD}"`) &&
          c.constraintsSummary.includes(`date<="${MAX_RECENT_YMD}"`) &&
          !c.constraintsSummary.includes(`limit(${AGENDA_RECENT_WINDOW_CAP + 1})`)
      );
      assert.equal(enJuegoPaginatedCalls.length, 0, 'en_juego no debe emitir consultas extra cuando covered=true');

      // (3): proximos arranca desde hoy+2 (2026-06-17), sin re-leer [hoy-1, hoy+1]
      const proximosCalls = getDocsCalls.filter((c) =>
        c.constraintsSummary.includes('date>="2026-06-17"')
      );
      const proximosUnoptimizedCalls = getDocsCalls.filter(
        (c) => c.constraintsSummary.includes(`date>="${MIN_RECENT_YMD}"`) && !c.constraintsSummary.includes(`date<="${MAX_RECENT_YMD}"`)
      );
      assert.equal(proximosCalls.length, 1, 'proximos debe iniciar en hoy+2');
      assert.equal(proximosUnoptimizedCalls.length, 0, 'proximos no debe re-leer desde hoy-1');

      // (4): jugados conserva future_played (date>"2026-06-16") y su past_window arranca en hoy-2 (2026-06-13)
      const futurePlayedCalls = getDocsCalls.filter(
        (c) =>
          c.constraintsSummary.includes(`date>"${MAX_RECENT_YMD}"`) &&
          c.constraintsSummary.includes('statusin')
      );
      const jugadosPastCalls = getDocsCalls.filter((c) =>
        c.constraintsSummary.includes('date<="2026-06-13"')
      );
      const jugadosUnoptimizedCalls = getDocsCalls.filter(
        (c) => c.constraintsSummary.includes(`date<="${MAX_RECENT_YMD}"`) && !c.constraintsSummary.includes(`date>="${MIN_RECENT_YMD}"`)
      );
      assert.equal(futurePlayedCalls.length, 1, 'jugados debe conservar la consulta future_played');
      assert.equal(jugadosPastCalls.length, 1, 'jugados past_window debe iniciar en hoy-2');
      assert.equal(jugadosUnoptimizedCalls.length, 0, 'jugados no debe re-leer desde hoy+1');

      // (9): paridad total de resultados, filtros y ordenamiento contra el oráculo
      assert.deepEqual(
        hook.current.sectionSlices.en_juego.items.map((m) => m.id),
        oracle.enJuego.map((x) => x.match.id)
      );
      assert.deepEqual(
        hook.current.sectionSlices.proximos.items.map((m) => m.id),
        oracle.proximos.map((x) => x.match.id)
      );
      assert.deepEqual(
        hook.current.sectionSlices.jugados.items.map((m) => m.id),
        oracle.jugados.map((x) => x.match.id)
      );
      assert.deepEqual(
        hook.current.sectionSlices.cancelados.items.map((m) => m.id),
        oracle.cancelados.map((x) => x.match.id)
      );

      await hook.unmount();
    }
  );

  await t.test(
    '5. Ventana reciente con > 80 documentos (92 docs): prefetch corre 1 sola vez (covered=false), en_juego no repite limit(81) y la paginación recupera el 100% sin duplicados ni pérdidas',
    async () => {
      resetBookingsQueryStateForTests();
      resetSharedDataStoresForTests();

      const seeded: Array<{ id: string; data: Record<string, any> }> = [];
      // 14 en juego hoy (11:15..11:54, dur 60m -> todos activos a 12:00)
      for (let i = 0; i < 14; i += 1) {
        const min = 10 + i * 3;
        seeded.push({
          id: `live_${pad2(i + 1)}`,
          data: {
            complexId: 'comp_big',
            date: TODAY_YMD,
            startTime: `11:${pad2(min)}`,
            durationMinutes: 60,
            status: 'confirmado',
            clientName: `Live ${i + 1}`,
          },
        });
      }
      // 39 jugados ayer
      for (let i = 0; i < 39; i += 1) {
        const h = 8 + Math.floor(i / 4);
        const m = (i % 4) * 15;
        seeded.push({
          id: `jug_${pad2(i + 1)}`,
          data: {
            complexId: 'comp_big',
            date: MIN_RECENT_YMD,
            startTime: `${pad2(h)}:${pad2(m)}`,
            durationMinutes: 60,
            status: 'jugado',
            clientName: `Jug ${i + 1}`,
          },
        });
      }
      // 39 próximos mañana (total en [hoy-1, hoy+1] = 14 + 39 + 39 = 92 > 80)
      for (let i = 0; i < 39; i += 1) {
        const h = 8 + Math.floor(i / 4);
        const m = (i % 4) * 15;
        seeded.push({
          id: `prox_${pad2(i + 1)}`,
          data: {
            complexId: 'comp_big',
            date: MAX_RECENT_YMD,
            startTime: `${pad2(h)}:${pad2(m)}`,
            durationMinutes: 60,
            status: 'confirmado',
            clientName: `Prox ${i + 1}`,
          },
        });
      }

      const mock = createInstrumentedFirestoreMock({ bookings: seeded });
      const oracle = classifyAndSortAgendaMatches(
        seeded.map((s) => formatBookingToMatch({ id: s.id, ...s.data }, undefined, DEFAULT_SCHEDULE)),
        DEFAULT_SCHEDULE,
        FIXED_NOW_MS
      );

      const hook = await mountHook<UseAgendaBookingsParams, UseAgendaBookingsResult>(
        useAgendaBookings,
        {
          complexId: 'comp_big',
          selectedDateStr: TODAY_YMD,
          schedule: DEFAULT_SCHEDULE,
          nowMs: FIXED_NOW_MS,
          isListVisible: true,
          isCalendarVisible: false,
          adapter: mock.bookingAdapter,
        },
        dom
      );

      const prefetchCalls = mock.getPrefetchCalls(MIN_RECENT_YMD, MAX_RECENT_YMD);
      assert.equal(
        prefetchCalls.length,
        1,
        `Con >80 docs, limit(81) debe ejecutarse exactamente 1 vez (en_juego no debe repetirlo). Recibido: ${prefetchCalls.length}`
      );
      assert.equal(prefetchCalls[0].docsReturned, AGENDA_RECENT_WINDOW_CAP + 1);

      // Paginar hasta agotar en_juego, proximos y jugados
      const expectedBySection = {
        en_juego: oracle.enJuego,
        proximos: oracle.proximos,
        jugados: oracle.jugados,
      };
      for (const section of ['en_juego', 'proximos', 'jugados'] as const) {
        let safety = 0;
        while (hook.current.sectionSlices[section].hasMore && safety < 15) {
          safety += 1;
          await hook.act(async () => {
            await hook.current.loadMoreSection(section);
          });
        }
        assert.equal(hook.current.sectionSlices[section].hasMore, false, `${section} debe agotarse`);
        const gotIds = hook.current.sectionSlices[section].items.map((m) => m.id);
        const expectedIds = expectedBySection[section].map((x) => x.match.id);
        assert.equal(new Set(gotIds).size, gotIds.length, `${section} no debe tener duplicados`);
        assert.deepEqual(gotIds, expectedIds, `${section} debe recuperar el 100% en orden exacto`);
      }

      await hook.unmount();
    }
  );

  await t.test(
    '6. Dos inicializaciones independientes con forceRefresh=true ejecutan sus propias consultas frescas sin compartir entre ciclos',
    async () => {
      resetBookingsQueryStateForTests();
      resetSharedDataStoresForTests();

      const mock = createInstrumentedFirestoreMock({ bookings: buildMixedBookings('comp_two') });

      const hook = await mountHook<UseAgendaBookingsParams, UseAgendaBookingsResult>(
        useAgendaBookings,
        {
          complexId: 'comp_two',
          selectedDateStr: TODAY_YMD,
          schedule: DEFAULT_SCHEDULE,
          nowMs: FIXED_NOW_MS,
          isListVisible: true,
          isCalendarVisible: false,
          adapter: mock.bookingAdapter,
        },
        dom
      );

      mock.resetCalls();
      await hook.act(() => {
        hook.current.refresh();
      });
      assert.equal(mock.getPrefetchCalls(MIN_RECENT_YMD, MAX_RECENT_YMD).length, 1);
      assert.equal(hook.current.sectionSlices.en_juego.items.length, 2);

      // Agregamos una nueva reserva en juego antes del segundo forceRefresh
      mock.bookings.set('b_live_new', {
        complexId: 'comp_two',
        date: TODAY_YMD,
        startTime: '11:50',
        durationMinutes: 60,
        status: 'confirmado',
        clientName: 'Live New',
      });

      await hook.act(() => {
        hook.current.refresh();
      });

      // Deben haber corrido 2 prefetches en total (1 por cada ciclo forceRefresh independiente)
      assert.equal(mock.getPrefetchCalls(MIN_RECENT_YMD, MAX_RECENT_YMD).length, 2);
      assert.ok(
        hook.current.sectionSlices.en_juego.items.some((m) => m.id === 'b_live_new'),
        'El segundo forceRefresh no debe reutilizar resultados del primer ciclo'
      );

      await hook.unmount();
    }
  );

  await t.test(
    '7. Cambio de fecha o complejo invalida el prefetch previo (sin reutilización cruzada) y cancelación obsoleta evita sobrescritura',
    async () => {
      resetBookingsQueryStateForTests();
      resetSharedDataStoresForTests();

      const seeded = buildMixedBookings('comp_scope');
      const mock = createInstrumentedFirestoreMock({ bookings: seeded });

      // 7a. fetchAgendaSectionPage ignora prefetchedRecentWindow si no coincide complexId o todayYmd
      const wrongComplexPrefetch = {
        complexId: 'comp_other',
        todayYmd: TODAY_YMD,
        covered: true,
        rawDocs: [],
        fromCache: false,
        docsRead: 0,
      };
      const resWrongComplex = await fetchAgendaSectionPage({
        complexId: 'comp_scope',
        section: 'en_juego',
        schedule: DEFAULT_SCHEDULE,
        todayYmd: TODAY_YMD,
        nowMs: FIXED_NOW_MS,
        forceRefresh: true,
        prefetchedRecentWindow: wrongComplexPrefetch,
        adapter: mock.bookingAdapter,
      });
      assert.equal(mock.getPrefetchCalls(MIN_RECENT_YMD, MAX_RECENT_YMD).length, 1);
      assert.equal(resWrongComplex.items.length, 2);

      mock.resetCalls();
      const wrongDatePrefetch = {
        complexId: 'comp_scope',
        todayYmd: '2026-06-16',
        covered: true,
        rawDocs: [],
        fromCache: false,
        docsRead: 0,
      };
      const resWrongDate = await fetchAgendaSectionPage({
        complexId: 'comp_scope',
        section: 'en_juego',
        schedule: DEFAULT_SCHEDULE,
        todayYmd: TODAY_YMD,
        nowMs: FIXED_NOW_MS,
        forceRefresh: true,
        prefetchedRecentWindow: wrongDatePrefetch,
        adapter: mock.bookingAdapter,
      });
      assert.equal(mock.getPrefetchCalls(MIN_RECENT_YMD, MAX_RECENT_YMD).length, 1);
      assert.equal(resWrongDate.items.length, 2);

      // 7b. Cancelación obsoleta cuando cambia complexId mientras el prefetch anterior está en vuelo
      resetBookingsQueryStateForTests();
      resetSharedDataStoresForTests();

      let releaseSlowPrefetch!: () => void;
      const slowGate = new Promise<void>((resolve) => {
        releaseSlowPrefetch = resolve;
      });
      let slowPrefetchStarted = false;

      const raceMock = createInstrumentedFirestoreMock(
        {
          bookings: [
            ...buildMixedBookings('comp_slow'),
            {
              id: 'b_fast_live',
              data: {
                complexId: 'comp_fast',
                date: TODAY_YMD,
                startTime: '11:40',
                durationMinutes: 60,
                status: 'confirmado',
                clientName: 'Fast Live',
              },
            },
          ],
        },
        {
          onBeforeGetDocs: async ({ summary }) => {
            if (summary.includes('complexId=="comp_slow"') && summary.includes(`limit(${AGENDA_RECENT_WINDOW_CAP + 1})`)) {
              slowPrefetchStarted = true;
              await slowGate;
            }
          },
        }
      );

      const hook = await mountHook<UseAgendaBookingsParams, UseAgendaBookingsResult>(
        useAgendaBookings,
        {
          complexId: 'comp_slow',
          selectedDateStr: TODAY_YMD,
          schedule: DEFAULT_SCHEDULE,
          nowMs: FIXED_NOW_MS,
          isListVisible: true,
          isCalendarVisible: false,
          adapter: raceMock.bookingAdapter,
        },
        dom
      );

      assert.equal(slowPrefetchStarted, true, 'El prefetch lento de comp_slow debe haber iniciado');

      // Cambiamos de complejo antes de que termine el prefetch de comp_slow
      await hook.rerender({
        complexId: 'comp_fast',
        selectedDateStr: TODAY_YMD,
        schedule: DEFAULT_SCHEDULE,
        nowMs: FIXED_NOW_MS,
        isListVisible: true,
        isCalendarVisible: false,
        adapter: raceMock.bookingAdapter,
      });

      assert.deepEqual(
        hook.current.sectionSlices.en_juego.items.map((m) => m.id),
        ['b_fast_live']
      );

      // Ahora liberamos el prefetch obsoleto de comp_slow y verificamos que NO sobrescriba comp_fast
      const callsBeforeRelease = raceMock.getDocsCalls().length;
      releaseSlowPrefetch();
      await flushReact(12);

      assert.deepEqual(
        hook.current.sectionSlices.en_juego.items.map((m) => m.id),
        ['b_fast_live'],
        'El ciclo obsoleto no debe sobrescribir el complejo activo'
      );
      assert.equal(
        raceMock.getDocsCalls().length,
        callsBeforeRelease,
        'El ciclo obsoleto no debe disparar loadSingleSectionFromFirestore tras quedar inválido'
      );

      await hook.unmount();
    }
  );

  await t.test(
    '8. Error en prefetchAgendaRecentWindow no deja resultados incompletos marcados como válidos ni en caché, y el reintento posterior funciona',
    async () => {
      resetBookingsQueryStateForTests();
      resetSharedDataStoresForTests();

      let shouldFail = true;
      const errMock = createInstrumentedFirestoreMock(
        { bookings: buildMixedBookings('comp_err') },
        {
          onBeforeGetDocs: async () => {
            if (shouldFail) {
              throw new Error('Simulated Firestore unavailable');
            }
          },
        }
      );

      // Verificar primero que prefetchAgendaRecentWindow directo rechaza y no deja caché válida
      await assert.rejects(
        () =>
          prefetchAgendaRecentWindow({
            complexId: 'comp_err',
            todayYmd: TODAY_YMD,
            schedule: DEFAULT_SCHEDULE,
            forceRefresh: true,
            adapter: errMock.bookingAdapter,
          }),
        /Simulated Firestore unavailable/
      );

      // Verificar en el hook que el error se refleja limpiamente sin estado 'complete' falso
      const hook = await mountHook<UseAgendaBookingsParams, UseAgendaBookingsResult>(
        useAgendaBookings,
        {
          complexId: 'comp_err',
          selectedDateStr: TODAY_YMD,
          schedule: DEFAULT_SCHEDULE,
          nowMs: FIXED_NOW_MS,
          isListVisible: true,
          isCalendarVisible: false,
          adapter: errMock.bookingAdapter,
        },
        dom
      );

      for (const s of ['en_juego', 'proximos', 'jugados', 'cancelados'] as const) {
        assert.equal(hook.current.sectionSlices[s].status, 'error', `${s} debe quedar en error`);
        assert.equal(hook.current.sectionSlices[s].items.length, 0);
        assert.ok(hook.current.sectionSlices[s].error !== null);
        assert.equal(
          getCachedAgendaSectionQuery({
            complexId: 'comp_err',
            section: s,
            todayYmd: TODAY_YMD,
            schedule: DEFAULT_SCHEDULE,
            pageSize: 10,
          }),
          null,
          `${s} no debe quedar cacheado tras error`
        );
      }

      // Al recuperarse Firestore, un refresh debe completar normalmente con 1 solo prefetch
      shouldFail = false;
      errMock.resetCalls();
      await hook.act(() => {
        hook.current.refresh();
      });

      assert.equal(errMock.getPrefetchCalls(MIN_RECENT_YMD, MAX_RECENT_YMD).length, 1);
      assert.equal(hook.current.sectionSlices.en_juego.status, 'complete');
      assert.equal(hook.current.sectionSlices.en_juego.items.length, 2);

      await hook.unmount();
    }
  );
});
