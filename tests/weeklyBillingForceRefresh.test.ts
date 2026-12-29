import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { createRoot, type Root } from 'react-dom/client';
import {
  resetBookingsQueryStateForTests,
  type BookingQueryAdapter,
} from '../src/lib/bookings';
import { resetSharedDataStoresForTests } from '../src/shared/data';
import { formatBookingToMatch } from '../src/lib/bookings/bookingMapper';
import {
  calculateWeeklyObligations,
  evaluateBillingNoticeState,
  resetWeeklyBillingSubscriptionsForTests,
} from '../src/lib/weeklyBilling';
import {
  useWeeklyBilling,
  type UseWeeklyBillingParams,
  type UseWeeklyBillingResult,
} from '../src/modules/billing/useWeeklyBillingAndSync';
import { resolveClosedWeeklyPeriodsContext } from '../src/lib/weeklyBillingQueries';

function createMockBookingAdapter(
  seed: Array<{ id: string; data: Record<string, any> }>,
  hooks?: {
    onBeforeGetDocs?: (info: { callIndex: number }) => Promise<void> | void;
  }
) {
  const store = new Map<string, Record<string, any>>(
    seed.map((item) => [item.id, { ...item.data }])
  );
  const getDocsCalls: Array<{ docsReturned: number }> = [];
  let callIndex = 0;

  const adapter = {
    db: {} as any,
    collection: (_db: any, name: string) => ({ __col: name }),
    doc: (_db: any, name: string, id: string) => ({ __col: name, id }),
    query: (target: any, ...constraints: any[]) => ({ __col: target.__col, constraints }),
    where: (field: string, op: string, value: unknown) => ({ type: 'where', field, op, value }),
    orderBy: (field: string, direction: 'asc' | 'desc' = 'asc') => ({
      type: 'orderBy',
      field,
      direction,
    }),
    limit: (limitCount: number) => ({ type: 'limit', limitCount }),
    startAfter: (cursor: any) => ({ type: 'startAfter', cursor }),
    documentId: () => '__name__',
    timestampFromMillis: (ms: number) => ({ toMillis: () => ms, toDate: () => new Date(ms) }),
    getDoc: async () => ({ exists: () => false, data: () => undefined }),
    getDocs: async (q: any) => {
      const currentIdx = ++callIndex;
      if (hooks?.onBeforeGetDocs) {
        await hooks.onBeforeGetDocs({ callIndex: currentIdx });
      }
      const constraints: any[] = q.constraints ?? [];
      let rows = Array.from(store.entries()).map(([id, data]) => ({ id, data: { ...data } }));

      for (const c of constraints) {
        if (c.type !== 'where') continue;
        rows = rows.filter((row) => {
          const v = c.field === '__name__' ? row.id : row.data[c.field];
          if (c.op === '==') return v === c.value;
          if (c.op === 'in' && Array.isArray(c.value)) return c.value.includes(v);
          if (c.op === '>=') return typeof v === 'string' && v >= c.value;
          if (c.op === '<=') return typeof v === 'string' && v <= c.value;
          if (c.op === '>') return typeof v === 'string' && v > c.value;
          if (c.op === '<') return typeof v === 'string' && v < c.value;
          return true;
        });
      }

      const orders = constraints.filter((c) => c.type === 'orderBy');
      if (orders.length > 0) {
        rows.sort((a, b) => {
          for (const oc of orders) {
            const dir = oc.direction === 'desc' ? -1 : 1;
            const va = oc.field === '__name__' ? a.id : a.data[oc.field];
            const vb = oc.field === '__name__' ? b.id : b.data[oc.field];
            if (va === vb) continue;
            return va < vb ? -dir : dir;
          }
          return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
        });
      }

      const startAfterC = constraints.find((c) => c.type === 'startAfter');
      if (startAfterC?.cursor?.id) {
        const idx = rows.findIndex((r) => r.id === String(startAfterC.cursor.id));
        if (idx >= 0) rows = rows.slice(idx + 1);
      }

      const limitC = constraints.find((c) => c.type === 'limit');
      if (limitC?.limitCount !== undefined) {
        rows = rows.slice(0, limitC.limitCount);
      }

      const docs = rows.map((r) => ({
        id: r.id,
        exists: () => true,
        data: () => ({ ...r.data }),
        ref: { id: r.id, path: `bookings/${r.id}` },
      }));
      getDocsCalls.push({ docsReturned: docs.length });
      return { docs };
    },
    onSnapshot: () => () => {},
  };

  return {
    adapter: adapter as unknown as BookingQueryAdapter,
    store,
    getDocsCalls,
    resetCalls: () => {
      getDocsCalls.length = 0;
    },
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

// Período semanal cerrado estable en el pasado respecto a la fecha actual del sistema (2026-12-27)
const COMPLEX_ID = 'comp_wb_force';
const COMPLEX_DOC = {
  id: COMPLEX_ID,
  name: 'Complejo Test Billing',
  clientStatus: 'active',
  timeZone: 'America/Argentina/Buenos_Aires',
  weeklyCommissionPercent: 10,
  activatedAt: '2026-12-01T12:00:00.000Z',
};

const SEED_BOOKINGS = [
  {
    id: 'bk_jogo_1',
    data: {
      complexId: COMPLEX_ID,
      createdSource: 'jogo',
      date: '2026-12-03',
      startTime: '18:00',
      durationMinutes: 60,
      price: 20000,
      status: 'jugado',
    },
  },
  {
    id: 'bk_jogo_2',
    data: {
      complexId: COMPLEX_ID,
      createdSource: 'jogo',
      date: '2026-12-05',
      startTime: '19:00',
      durationMinutes: 60,
      price: 30000,
      status: 'jugado',
    },
  },
];

test('Intervención 4B fix — Consumo correcto de forceRefresh en useWeeklyBilling', async (t) => {
  const dom = setupDom();
  t.after(() => {
    dom.cleanup();
    resetBookingsQueryStateForTests();
    resetSharedDataStoresForTests();
    resetWeeklyBillingSubscriptionsForTests();
  });

  await t.test(
    '1, 2, 3 y 4. refresh(true) fuerza una sola actualización; el flag se consume y nuevos snapshots de payment_obligations NO re-consultan /bookings; una segunda invalidación vuelve a forzar',
    async () => {
      resetBookingsQueryStateForTests();
      resetSharedDataStoresForTests();

      const mock = createMockBookingAdapter(SEED_BOOKINGS);
      const initialSubObls = [
        {
          id: 'sub_2026-11-01_2026-11-30',
          track: 'subscription',
          startDateStr: '2026-11-01',
          endDateStr: '2026-11-30',
          dueDateStr: '2026-12-01',
          originalAmountDue: 50000,
          amountPaid: 50000,
          remainingBalance: 0,
          status: 'paid',
        },
      ];

      const hook = await mountHook<UseWeeklyBillingParams, UseWeeklyBillingResult>(
        useWeeklyBilling,
        {
          complexId: COMPLEX_ID,
          complexDoc: COMPLEX_DOC,
          subcollectionObligations: initialSubObls,
          adapter: mock.adapter,
        },
        dom
      );

      const initialQueries = mock.getDocsCalls.length;
      assert.ok(initialQueries > 0, 'Carga inicial debe consultar /bookings');
      assert.equal(hook.current.obligations[0]?.originalAmountDue, 5000);

      // Agregamos una nueva reserva de Jogo y disparamos refresh(true)
      mock.store.set('bk_jogo_3', {
        complexId: COMPLEX_ID,
        createdSource: 'jogo',
        date: '2026-12-04',
        startTime: '20:00',
        durationMinutes: 60,
        price: 10000,
        status: 'jugado',
      });
      mock.resetCalls();

      await hook.act(() => {
        hook.current.refresh(true);
      });

      assert.equal(
        mock.getDocsCalls.length,
        initialQueries,
        'refresh(true) debe forzar lectura fresca de /bookings'
      );
      assert.equal(hook.current.obligations[0]?.originalAmountDue, 6000, 'Debe reflejar nueva reserva de $10.000 (10% = $1.000)');

      // Llega un nuevo snapshot de payment_obligations (nueva referencia de array) sin nueva invalidación de /bookings
      mock.resetCalls();
      await hook.rerender({
        complexId: COMPLEX_ID,
        complexDoc: COMPLEX_DOC,
        subcollectionObligations: initialSubObls.map((o) => ({ ...o })),
        adapter: mock.adapter,
      });

      assert.equal(
        mock.getDocsCalls.length,
        0,
        'Un nuevo snapshot de payment_obligations NO debe re-consultar /bookings con forceRefresh residual'
      );
      assert.equal(hook.current.metrics?.fromCache, true);
      assert.equal(hook.current.obligations[0]?.originalAmountDue, 6000);

      // Segunda invalidación legítima vuelve a forzar lectura fresca
      mock.store.set('bk_jogo_4', {
        complexId: COMPLEX_ID,
        createdSource: 'jogo',
        date: '2026-12-06',
        startTime: '21:00',
        durationMinutes: 60,
        price: 20000,
        status: 'jugado',
      });
      mock.resetCalls();

      await hook.act(() => {
        hook.current.refresh(true);
      });

      assert.equal(
        mock.getDocsCalls.length,
        initialQueries,
        'Segunda invalidación legítima debe volver a forzar consulta'
      );
      assert.equal(hook.current.obligations[0]?.originalAmountDue, 8000);

      // Otro snapshot de payment_obligations inmediatamente después vuelve a usar caché (0 lecturas)
      mock.resetCalls();
      await hook.rerender({
        complexId: COMPLEX_ID,
        complexDoc: COMPLEX_DOC,
        subcollectionObligations: initialSubObls.map((o) => ({ ...o })),
        adapter: mock.adapter,
      });
      assert.equal(mock.getDocsCalls.length, 0, 'El segundo forceRefresh también debe quedar consumido');

      await hook.unmount();
    }
  );

  await t.test(
    '5. Invalidación durante consulta en curso e interrupción por snapshot de payment_obligations no pierden forceRefresh',
    async () => {
      resetBookingsQueryStateForTests();
      resetSharedDataStoresForTests();

      let releaseCall2!: () => void;
      const gateCall2 = new Promise<void>((resolve) => {
        releaseCall2 = resolve;
      });
      let blockedOnce = false;

      const mock = createMockBookingAdapter(SEED_BOOKINGS, {
        onBeforeGetDocs: async ({ callIndex }) => {
          if (callIndex === 2 && !blockedOnce) {
            blockedOnce = true;
            await gateCall2;
          }
        },
      });

      const baseSub = [
        {
          id: 'sub_2026-11-01_2026-11-30',
          track: 'subscription',
          startDateStr: '2026-11-01',
          endDateStr: '2026-11-30',
          dueDateStr: '2026-12-01',
          originalAmountDue: 50000,
          amountPaid: 50000,
          remainingBalance: 0,
          status: 'paid',
        },
      ];

      const hook = await mountHook<UseWeeklyBillingParams, UseWeeklyBillingResult>(
        useWeeklyBilling,
        {
          complexId: COMPLEX_ID,
          complexDoc: COMPLEX_DOC,
          subcollectionObligations: baseSub,
          adapter: mock.adapter,
        },
        dom
      );

      assert.ok(mock.getDocsCalls.length > 0);

      // Disparar refresh(true): la consulta #2 queda retenida en vuelo
      mock.store.set('bk_jogo_inflight', {
        complexId: COMPLEX_ID,
        createdSource: 'jogo',
        date: '2026-12-04',
        startTime: '17:00',
        durationMinutes: 60,
        price: 15000,
        status: 'jugado',
      });

      await React.act(async () => {
        hook.current.refresh(true);
      });
      await flushReact(4);

      // Mientras #2 está en vuelo, llega un nuevo snapshot de payment_obligations que aborta #2
      await hook.rerender({
        complexId: COMPLEX_ID,
        complexDoc: COMPLEX_DOC,
        subcollectionObligations: baseSub.map((o) => ({ ...o })),
        adapter: mock.adapter,
      });

      // Liberar la consulta #2 abortada
      releaseCall2();
      await flushReact(12);

      // La consulta #3 debe haber conservado forceRefresh=true y reflejado bk_jogo_inflight (+$1.500 comisión)
      assert.equal(
        hook.current.obligations[0]?.originalAmountDue,
        6500,
        'El forceRefresh pendiente NO debe perderse si un snapshot aborta la consulta en curso'
      );

      // Una vez completada exitosamente #3, un nuevo snapshot posterior SÍ debe reutilizar caché (0 lecturas extra)
      mock.resetCalls();
      await hook.rerender({
        complexId: COMPLEX_ID,
        complexDoc: COMPLEX_DOC,
        subcollectionObligations: baseSub.map((o) => ({ ...o })),
        adapter: mock.adapter,
      });
      assert.equal(mock.getDocsCalls.length, 0, 'Tras completar #3, forceRefresh debe quedar consumido');

      await hook.unmount();
    }
  );

  await t.test(
    '6 y 7. Períodos pagados mantienen estrategia all_periods_settled (0 lecturas) y paridad exacta de importes, saldos, deuda y bloqueo',
    async () => {
      resetBookingsQueryStateForTests();
      resetSharedDataStoresForTests();

      const now = new Date();
      const seedMatches = SEED_BOOKINGS.map((b) => formatBookingToMatch({ id: b.id, ...b.data }));
      const oracleUnpaid = calculateWeeklyObligations(COMPLEX_ID, COMPLEX_DOC, seedMatches, now, []);
      assert.ok(oracleUnpaid.length > 0, 'Debe existir al menos una semana cerrada con saldo');

      // Marcamos TODOS los períodos cerrados del complejo (incluidos los de GMV $0) como saldados
      const allClosedPeriods = resolveClosedWeeklyPeriodsContext(
        COMPLEX_ID,
        COMPLEX_DOC,
        now,
        []
      ).periods;
      assert.ok(allClosedPeriods.length > 0, 'Debe existir al menos un período cerrado');

      const paidSubObls = allClosedPeriods.map((p) => {
        const match = oracleUnpaid.find(
          (o) => o.startDateStr === p.startDateStr && o.endDateStr === p.endDateStr
        );
        const amount = match?.originalAmountDue ?? 0;
        return {
          id: `obl_${COMPLEX_ID}_${p.startDateStr}_${p.endDateStr}`,
          track: 'commission',
          startDateStr: p.startDateStr,
          endDateStr: p.endDateStr,
          dueDateStr: p.dueDateStr,
          originalAmountDue: amount,
          amountPaid: amount,
          remainingBalance: 0,
          status: 'paid',
        };
      });

      const mockSettled = createMockBookingAdapter(SEED_BOOKINGS);
      const hookSettled = await mountHook<UseWeeklyBillingParams, UseWeeklyBillingResult>(
        useWeeklyBilling,
        {
          complexId: COMPLEX_ID,
          complexDoc: COMPLEX_DOC,
          subcollectionObligations: paidSubObls,
          adapter: mockSettled.adapter,
        },
        dom
      );

      assert.equal(mockSettled.getDocsCalls.length, 0, 'Con todo saldado, no debe leer /bookings');
      assert.equal(hookSettled.current.metrics?.strategy, 'all_periods_settled');

      // Incluso tras refresh(true), all_periods_settled sigue evitando lecturas de /bookings
      await hookSettled.act(() => {
        hookSettled.current.refresh(true);
      });
      assert.equal(mockSettled.getDocsCalls.length, 0);
      assert.equal(hookSettled.current.metrics?.strategy, 'all_periods_settled');

      const oracleSettled = calculateWeeklyObligations(
        COMPLEX_ID,
        COMPLEX_DOC,
        seedMatches,
        now,
        paidSubObls
      );
      const noticeHook = evaluateBillingNoticeState(
        COMPLEX_ID,
        COMPLEX_DOC,
        hookSettled.current.obligations,
        now,
        paidSubObls,
        'production'
      );
      const noticeOracle = evaluateBillingNoticeState(
        COMPLEX_ID,
        COMPLEX_DOC,
        oracleSettled,
        now,
        paidSubObls,
        'production'
      );
      assert.equal(hookSettled.current.obligations.length, oracleSettled.length);
      assert.equal(noticeHook.totalDebt, noticeOracle.totalDebt);
      assert.equal(noticeHook.totalOverdueDebt, noticeOracle.totalOverdueDebt);
      assert.equal(noticeHook.isBlockedByDebt, noticeOracle.isBlockedByDebt);

      await hookSettled.unmount();

      // Paridad exacta en escenario impago con bloqueo comercial por Plan Jogo vencido
      resetBookingsQueryStateForTests();
      resetSharedDataStoresForTests();
      const overdueSub = [
        {
          id: 'sub_overdue_1',
          track: 'subscription',
          startDateStr: '2026-11-01',
          endDateStr: '2026-11-30',
          dueDateStr: '2026-12-01',
          originalAmountDue: 50000,
          amountPaid: 10000,
          remainingBalance: 40000,
          status: 'partial',
        },
      ];
      const mockUnpaid = createMockBookingAdapter(SEED_BOOKINGS);
      const hookUnpaid = await mountHook<UseWeeklyBillingParams, UseWeeklyBillingResult>(
        useWeeklyBilling,
        {
          complexId: COMPLEX_ID,
          complexDoc: COMPLEX_DOC,
          subcollectionObligations: overdueSub,
          adapter: mockUnpaid.adapter,
        },
        dom
      );

      const noticeUnpaidHook = evaluateBillingNoticeState(
        COMPLEX_ID,
        COMPLEX_DOC,
        hookUnpaid.current.obligations,
        now,
        overdueSub,
        'production'
      );
      const noticeUnpaidOracle = evaluateBillingNoticeState(
        COMPLEX_ID,
        COMPLEX_DOC,
        oracleUnpaid,
        now,
        overdueSub,
        'production'
      );

      assert.equal(noticeUnpaidHook.totalDebt, noticeUnpaidOracle.totalDebt);
      assert.equal(noticeUnpaidHook.totalOverdueDebt, noticeUnpaidOracle.totalOverdueDebt);
      assert.equal(noticeUnpaidHook.isBlockedByDebt, true);
      assert.equal(noticeUnpaidHook.isBlockedByDebt, noticeUnpaidOracle.isBlockedByDebt);
      assert.equal(
        noticeUnpaidHook.blockingObligation?.remainingBalance,
        noticeUnpaidOracle.blockingObligation?.remainingBalance
      );

      await hookUnpaid.unmount();
    }
  );
});
