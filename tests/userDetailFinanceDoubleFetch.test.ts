import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { createRoot, type Root } from 'react-dom/client';
import {
  resetSharedDataStoresForTests,
  sharedQueryPageStore,
} from '../src/shared/data';
import {
  invalidateFinanceCache,
  resetFinanceQueryStateForTests,
  type FinanceQueryAdapter,
} from '../src/lib/financeQueries';
import {
  extractPlayerFinanceQueryKeys,
  fetchPlayerCommercialFinanceData,
  resetUserDetailFinanceCacheForTests,
  USER_DETAIL_FINANCE_NAMESPACE,
} from '../src/lib/userDetailFinanceQueries';
import { useUserDetailFinance } from '../src/modules/crm/useUserDetailFinance';
import type { Match } from '../src/types';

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

interface MockConstraint {
  type: 'where' | 'orderBy' | 'limit' | 'startAfter';
  field?: string;
  op?: string;
  value?: unknown;
  direction?: 'asc' | 'desc';
  limitCount?: number;
}

interface RecordedQuery {
  collection: string;
  constraints: MockConstraint[];
  docsReturned: number;
}

function createFinanceMockAdapter(
  seed: {
    operations?: Array<{ id: string; data: Record<string, any> }>;
    transactions?: Array<{ id: string; data: Record<string, any> }>;
    financial_movements?: Array<{ id: string; data: Record<string, any> }>;
  },
  options?: {
    delayMs?: (colName: string, constraints: MockConstraint[]) => number;
    gate?: (colName: string, constraints: MockConstraint[]) => Promise<void> | null;
  }
) {
  const collections: Record<string, Map<string, Record<string, any>>> = {
    operations: new Map((seed.operations ?? []).map((d) => [d.id, { ...d.data }])),
    transactions: new Map((seed.transactions ?? []).map((d) => [d.id, { ...d.data }])),
    financial_movements: new Map((seed.financial_movements ?? []).map((d) => [d.id, { ...d.data }])),
  };

  const queries: RecordedQuery[] = [];

  const makeDocSnap = (colName: string, id: string, data: Record<string, any>) => ({
    id,
    exists: () => true,
    data: () => ({ ...data }),
    ref: { id, path: `${colName}/${id}` },
  });

  const adapter: FinanceQueryAdapter = {
    db: {} as any,
    collection: (_db: any, name: string) => ({ name }) as any,
    doc: (_db: any, colName: string, id: string) => ({ colName, id }) as any,
    where: (field: string, op: string, value: unknown) =>
      ({ type: 'where', field, op, value }) as any,
    orderBy: (field: string, direction: 'asc' | 'desc' = 'asc') =>
      ({ type: 'orderBy', field, direction }) as any,
    limit: (limitCount: number) => ({ type: 'limit', limitCount }) as any,
    startAfter: () => ({ type: 'startAfter' }) as any,
    query: (col: any, ...constraints: any[]) => ({ col, constraints }) as any,
    getDocs: async (q: any) => {
      const colName = String(q?.col?.name || '');
      const constraints: MockConstraint[] = q?.constraints ?? [];
      if (options?.gate) {
        const g = options.gate(colName, constraints);
        if (g) await g;
      }
      const delay = options?.delayMs ? options.delayMs(colName, constraints) : 0;
      if (delay > 0) {
        await new Promise((r) => setTimeout(r, delay));
      }

      const store = collections[colName] ?? new Map();
      let rows = Array.from(store.entries()).map(([id, data]) => ({ id, data: { ...data } }));
      for (const c of constraints) {
        if (c.type !== 'where' || !c.field) continue;
        rows = rows.filter((row) => {
          const val = row.data[c.field!];
          if (c.op === '==') return val === c.value;
          if (c.op === 'in' && Array.isArray(c.value)) return c.value.includes(val);
          if (c.op === '>') return typeof val === 'number' && typeof c.value === 'number' && val > c.value;
          if (c.op === '>=') return typeof val === 'number' && typeof c.value === 'number' && val >= c.value;
          if (c.op === '<=') return typeof val === 'number' && typeof c.value === 'number' && val <= c.value;
          return false;
        });
      }

      const orderBys = constraints.filter((c) => c.type === 'orderBy' && c.field);
      if (orderBys.length > 0) {
        rows.sort((a, b) => {
          for (const ob of orderBys) {
            const av = a.data[ob.field!];
            const bv = b.data[ob.field!];
            if (av === bv) continue;
            if (av == null) return 1;
            if (bv == null) return -1;
            const cmp = av < bv ? -1 : 1;
            return ob.direction === 'desc' ? -cmp : cmp;
          }
          return 0;
        });
      }

      queries.push({ collection: colName, constraints, docsReturned: rows.length });
      return {
        docs: rows.map((r) => makeDocSnap(colName, r.id, r.data)),
      } as any;
    },
    getDoc: async (ref: any) => {
      const store = collections[ref.colName] ?? new Map();
      const data = store.get(ref.id);
      return {
        id: ref.id,
        exists: () => data !== undefined,
        data: () => (data ? { ...data } : undefined),
      } as any;
    },
    onSnapshot: () => () => {},
    timestampFromMillis: (ms: number) => new FakeTimestamp(ms) as any,
  };

  return {
    adapter,
    collections,
    queries,
    resetQueries: () => {
      queries.length = 0;
    },
    countPendingDebtQueries: () =>
      queries.filter((q) => {
        if (q.collection === 'operations') {
          return q.constraints.some((c) => c.field === 'amountPending' && c.op === '>');
        }
        if (q.collection === 'transactions') {
          return q.constraints.some((c) => c.field === 'paymentStatus' && c.op === 'in');
        }
        return false;
      }).length,
    countQueriesForFieldValue: (field: string, value: string) =>
      queries.filter((q) =>
        q.constraints.some((c) => c.field === field && c.op === '==' && c.value === value)
      ).length,
    getQueriedValuesForField: (collection: string, field: string) =>
      queries
        .filter((q) => q.collection === collection)
        .flatMap((q) =>
          q.constraints
            .filter((c) => c.field === field && c.op === '==')
            .map((c) => String(c.value))
        ),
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
    nodeType = 1;
    parentNode: any = null;
    childNodes: any[] = [];
    ownerDocument: any = null;
    appendChild(c: any) {
      c.parentNode = this;
      this.childNodes.push(c);
      return c;
    }
    insertBefore(c: any, ref: any) {
      c.parentNode = this;
      const idx = this.childNodes.indexOf(ref);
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
    async unmount() {
      await act(async () => {
        root!.unmount();
      });
      await flushReact(2);
    },
  };
}

function resetAll() {
  resetSharedDataStoresForTests();
  resetUserDetailFinanceCacheForTests();
  resetFinanceQueryStateForTests();
}

function makeBooking(overrides: Partial<Match> & Record<string, any>): Match {
  return {
    id: overrides.id ?? 'bk_1',
    date: '2026-12-20',
    startTime: '18:00',
    duration: 60,
    court: 1,
    status: 'confirmado',
    ...overrides,
  } as unknown as Match;
}

test('Intervención 6A — useUserDetailFinance evita doble disparo y carga deltas incrementales', async (t) => {
  const dom = setupMinimalDomForHooks();
  t.after(() => {
    dom.cleanup();
    resetAll();
  });

  await t.test('1 y 2a. Formatos habituales ya cubiertos por las variantes canónicas no generan consultas extra', async () => {
    resetAll();
    const user = { id: 'u_fmt', name: 'Ana', phone: '1155550001' };
    const mock = createFinanceMockAdapter({
      operations: [
        {
          id: 'op_ana_1',
          data: {
            complexId: 'c1',
            userId: 'u_fmt',
            userPhone: '1155550001',
            amountPending: 1500,
            contractualAmount: 3000,
            createdAt: makeTs('2026-12-10T10:00:00.000Z'),
          },
        },
      ],
      transactions: [
        {
          id: 'tx_ana_1',
          data: {
            complexId: 'c1',
            userId: 'u_fmt',
            paymentStatus: 'fiado',
            debtAmount: 500,
            createdAt: makeTs('2026-12-01T10:00:00.000Z'),
          },
        },
      ],
    });

    const baseKeys = extractPlayerFinanceQueryKeys(user, [], { countryCode: 'AR' });
    const canonicalKeys = extractPlayerFinanceQueryKeys(
      user,
      ['+5491155550001', '5491155550001', '011 5555-0001'],
      { countryCode: 'AR' }
    );
    assert.equal(canonicalKeys.scopeKey, baseKeys.scopeKey);
    assert.deepEqual(canonicalKeys.candidatePhones, baseKeys.candidatePhones);

    const harness = await mountHookHarness(
      (props: { bookings: Match[] }) =>
        useUserDetailFinance({
          complexId: 'c1',
          user,
          bookings: props.bookings,
          enabled: true,
          adapter: mock.adapter,
        }),
      { bookings: [] as Match[] },
      dom
    );

    const initialCount = mock.queries.length;
    const expectedIdQueries = 3 * Math.ceil(baseKeys.candidateIds.length / 10);
    const expectedPhoneQueries = 3 * Math.ceil(baseKeys.candidatePhones.length / 10);
    assert.equal(initialCount, 2 + expectedIdQueries + expectedPhoneQueries);
    assert.equal(mock.countPendingDebtQueries(), 2);

    // Llegan reservas con variantes habituales YA incluidas en las 6 variantes canónicas
    await harness.rerender({
      bookings: [
        makeBooking({ id: 'b1', userPhone: '+5491155550001' }),
        makeBooking({ id: 'b2', clientPhone: '5491155550001' }),
        makeBooking({ id: 'b3', host_phone: '011 5555-0001' }),
      ],
    });

    assert.equal(
      mock.queries.length,
      initialCount,
      `No debe ejecutar nuevas consultas ante variantes canónicas ya cubiertas (${mock.queries.length} vs ${initialCount})`
    );
    assert.deepEqual(
      harness.current.operations.map((o) => o.id),
      ['op_ana_1']
    );
    assert.deepEqual(
      harness.current.legacyTransactions.map((tx) => tx.id),
      ['tx_ana_1']
    );

    await harness.unmount();
  });

  await t.test('2b. Teléfono con formato atípico (mismo normalizado) localiza operación saldada sin IDs con solo 3 consultas delta', async () => {
    resetAll();
    const user = { id: 'u_atyp', name: 'Sofía', phone: '1155550001' };
    const atypicalLiteral = '11-5555-0001';
    const baseKeys = extractPlayerFinanceQueryKeys(user, [], { countryCode: 'AR' });
    const atypKeys = extractPlayerFinanceQueryKeys(user, [atypicalLiteral], { countryCode: 'AR' });
    assert.equal(baseKeys.candidatePhones.includes(atypicalLiteral), false);
    assert.deepEqual(
      atypKeys.candidatePhones.filter((p) => !baseKeys.candidatePhones.includes(p)),
      [atypicalLiteral],
      'Solo debe agregar el literal atípico no cubierto por las variantes canónicas'
    );

    const mock = createFinanceMockAdapter({
      operations: [
        {
          id: 'op_pending_id',
          data: {
            complexId: 'c1',
            userId: 'u_atyp',
            userPhone: '1155550001',
            amountPending: 1800,
            contractualAmount: 1800,
            createdAt: makeTs('2026-12-10T10:00:00.000Z'),
          },
        },
        {
          id: 'op_settled_atypical_no_id',
          data: {
            complexId: 'c1',
            userId: '',
            clientId: '',
            userPhone: atypicalLiteral,
            amountPending: 0,
            contractualAmount: 6000,
            totalCollected: 6000,
            createdAt: makeTs('2026-12-11T10:00:00.000Z'),
          },
        },
      ],
      transactions: [
        {
          id: 'tx_settled_atypical_no_id',
          data: {
            complexId: 'c1',
            userId: '',
            userPhone: atypicalLiteral,
            paymentStatus: 'paid',
            debtAmount: 0,
            amount: 950,
            createdAt: makeTs('2026-12-03T10:00:00.000Z'),
          },
        },
      ],
    });

    const harness = await mountHookHarness(
      (props: { bookings: Match[] }) =>
        useUserDetailFinance({
          complexId: 'c1',
          user,
          bookings: props.bookings,
          enabled: true,
          adapter: mock.adapter,
        }),
      { bookings: [] as Match[] },
      dom
    );

    const initialCount = mock.queries.length;
    assert.deepEqual(
      harness.current.operations.map((o) => o.id),
      ['op_pending_id']
    );
    assert.equal(mock.countPendingDebtQueries(), 2);

    // Llega reserva con formato atípico no cubierto literalmente
    await harness.rerender({
      bookings: [makeBooking({ id: 'b_atyp', userPhone: atypicalLiteral })],
    });

    assert.equal(
      mock.queries.length - initialCount,
      3,
      `Solo debe ejecutar 3 consultas delta para el literal atípico (ejecutó ${mock.queries.length - initialCount})`
    );
    assert.equal(mock.countPendingDebtQueries(), 2, 'No debe repetir fetchFinancePendingDebts');
    assert.equal(mock.countQueriesForFieldValue('userId', 'u_atyp'), 2, 'No debe repetir consultas por userId');

    const opIds = harness.current.operations.map((o) => o.id).sort();
    const txIds = harness.current.legacyTransactions.map((tx) => tx.id).sort();
    assert.deepEqual(opIds, ['op_pending_id', 'op_settled_atypical_no_id']);
    assert.deepEqual(txIds, ['tx_settled_atypical_no_id']);

    // Paridad exacta de totalCalculatedDebt y hasDebt
    const totalDebt = harness.current.operations.reduce((s, o) => s + Number(o.amountPending || 0), 0);
    const hasDebt = totalDebt > 0;
    assert.equal(totalDebt, 1800);
    assert.equal(hasDebt, true);

    await harness.unmount();
  });

  await t.test('3 y 7. Un teléfono realmente nuevo solo consulta las variantes faltantes, incluso tras 3 variantes habituales previas, y preserva todos los resultados y deuda', async () => {
    resetAll();
    const user = { id: 'u_delta', name: 'Carlos', phone: '1155550001' };
    const newPhone = '1166669999';
    const baseKeys = extractPlayerFinanceQueryKeys(user, [], { countryCode: 'AR' });
    const fullKeys = extractPlayerFinanceQueryKeys(user, [newPhone], { countryCode: 'AR' });
    const deltaPhones = fullKeys.candidatePhones.filter((p) => !baseKeys.candidatePhones.includes(p));
    assert.ok(deltaPhones.length > 0, 'Debe existir al menos una variante nueva para el teléfono nuevo');

    const mock = createFinanceMockAdapter({
      operations: [
        {
          id: 'op_primary',
          data: {
            complexId: 'c1',
            userId: 'u_delta',
            userPhone: '1155550001',
            amountPending: 2000,
            contractualAmount: 2000,
            createdAt: makeTs('2026-12-10T10:00:00.000Z'),
          },
        },
        {
          id: 'op_new_phone',
          data: {
            complexId: 'c1',
            userId: '',
            userPhone: deltaPhones[0],
            amountPending: 0,
            contractualAmount: 4500,
            totalCollected: 4500,
            createdAt: makeTs('2026-12-11T10:00:00.000Z'),
          },
        },
      ],
      transactions: [
        {
          id: 'tx_primary',
          data: {
            complexId: 'c1',
            userId: 'u_delta',
            paymentStatus: 'fiado',
            debtAmount: 1000,
            createdAt: makeTs('2026-12-02T10:00:00.000Z'),
          },
        },
        {
          id: 'tx_new_phone',
          data: {
            complexId: 'c1',
            userId: '',
            userPhone: deltaPhones[0],
            paymentStatus: 'paid',
            debtAmount: 0,
            amount: 800,
            createdAt: makeTs('2026-12-05T10:00:00.000Z'),
          },
        },
      ],
    });

    const harness = await mountHookHarness(
      (props: { bookings: Match[] }) =>
        useUserDetailFinance({
          complexId: 'c1',
          user,
          bookings: props.bookings,
          enabled: true,
          adapter: mock.adapter,
        }),
      { bookings: [] as Match[] },
      dom
    );

    const afterInitialQueries = mock.queries.length;
    assert.equal(mock.countPendingDebtQueries(), 2);
    assert.equal(mock.countQueriesForFieldValue('userId', 'u_delta'), 2); // ops.userId + tx.userId
    assert.ok(harness.current.operations.some((o) => o.id === 'op_primary'));

    // Bookings incluye 3 variantes canónicas YA cubiertas + 1 teléfono realmente nuevo en la 4ta reserva
    await harness.rerender({
      bookings: [
        makeBooking({ id: 'b1', userPhone: '+5491155550001' }),
        makeBooking({ id: 'b2', clientPhone: '5491155550001' }),
        makeBooking({ id: 'b3', host_phone: '011 5555-0001' }),
        makeBooking({ id: 'b4', userPhone: newPhone }),
      ],
    });

    const deltaQueriesExecuted = mock.queries.length - afterInitialQueries;
    const expectedDeltaQueries = 3 * Math.ceil(deltaPhones.length / 10);
    assert.equal(
      deltaQueriesExecuted,
      expectedDeltaQueries,
      `Solo debe ejecutar ${expectedDeltaQueries} consultas delta agrupadas para ${deltaPhones.length} variantes, ejecutó ${deltaQueriesExecuted}`
    );
    assert.equal(mock.countPendingDebtQueries(), 2, 'No debe repetir fetchFinancePendingDebts');
    assert.equal(mock.countQueriesForFieldValue('userId', 'u_delta'), 2, 'No debe repetir queries por userId');

    // Resultado idéntico a la consulta completa directa
    const opIds = harness.current.operations.map((o) => o.id).sort();
    const txIds = harness.current.legacyTransactions.map((tx) => tx.id).sort();
    assert.deepEqual(opIds, ['op_new_phone', 'op_primary']);
    assert.deepEqual(txIds, ['tx_new_phone', 'tx_primary']);

    const totalPendingHook = harness.current.operations.reduce((s, o) => s + Number(o.amountPending || 0), 0);
    const hasDebtHook = totalPendingHook > 0;
    const directRes = await fetchPlayerCommercialFinanceData({
      complexId: 'c1',
      player: user,
      extraPhones: [newPhone],
      adapter: mock.adapter,
    });
    assert.equal(directRes.fromCache, true, 'El resultado combinado debe quedar cacheado bajo el scopeKey completo');
    assert.deepEqual(
      directRes.operations.map((o) => o.id).sort(),
      opIds
    );
    const totalPendingDirect = directRes.operations.reduce((s, o) => s + Number(o.amountPending || 0), 0);
    assert.equal(totalPendingDirect, totalPendingHook);
    assert.equal(totalPendingDirect > 0, hasDebtHook);

    await harness.unmount();
  });

  await t.test('1b. Si las reservas llegan mientras la carga inicial sigue en vuelo, NO se aborta ni repite la carga inicial', async () => {
    resetAll();
    let releaseInitial!: () => void;
    let gateActive = true;
    const initialGate = new Promise<void>((resolve) => {
      releaseInitial = resolve;
    });

    const user = { id: 'u_inflight', name: 'Lucía', phone: '1144440001' };
    const newPhone = '1177778888';
    const baseKeys = extractPlayerFinanceQueryKeys(user, [], { countryCode: 'AR' });
    const fullKeys = extractPlayerFinanceQueryKeys(user, [newPhone], { countryCode: 'AR' });
    const deltaPhones = fullKeys.candidatePhones.filter((p) => !baseKeys.candidatePhones.includes(p));

    const mock = createFinanceMockAdapter(
      {
        operations: [
          {
            id: 'op_lucia_1',
            data: { complexId: 'c1', userId: 'u_inflight', amountPending: 1200, contractualAmount: 1200 },
          },
          {
            id: 'op_lucia_2',
            data: { complexId: 'c1', userId: '', userPhone: deltaPhones[0], amountPending: 300, contractualAmount: 300 },
          },
        ],
      },
      {
        gate: () => (gateActive ? initialGate : null),
      }
    );

    const harness = await mountHookHarness(
      (props: { bookings: Match[] }) =>
        useUserDetailFinance({
          complexId: 'c1',
          user,
          bookings: props.bookings,
          enabled: true,
          adapter: mock.adapter,
        }),
      { bookings: [] as Match[] },
      dom
    );

    // Mientras Round 1 sigue pendiente, llegan reservas con nuevo teléfono
    gateActive = false;
    await harness.rerender({
      bookings: [makeBooking({ id: 'b_new', userPhone: newPhone })],
    });

    // Ahora liberamos Round 1
    releaseInitial();
    await flushReact(8);

    const expectedTotal =
      2 +
      3 * Math.ceil(baseKeys.candidateIds.length / 10) +
      3 * Math.ceil(baseKeys.candidatePhones.length / 10) +
      3 * Math.ceil(deltaPhones.length / 10);
    assert.equal(
      mock.queries.length,
      expectedTotal,
      `Round 1 + delta sin repetición debe ejecutar ${expectedTotal} queries, ejecutó ${mock.queries.length}`
    );
    assert.deepEqual(
      harness.current.operations.map((o) => o.id).sort(),
      ['op_lucia_1', 'op_lucia_2']
    );
    assert.equal(harness.current.isLoading, false);

    await harness.unmount();
  });

  await t.test('3b. Jugador inicialmente sin IDs ni teléfonos ejecuta fetchFinancePendingDebts cuando aparece un teléfono en reservas', async () => {
    resetAll();
    const user = { id: 'derived_empty', name: 'Invitado', phone: '' };
    const foundPhone = '1188887777';
    const mock = createFinanceMockAdapter({
      operations: [
        {
          id: 'op_guest_pending',
          data: {
            complexId: 'c1',
            userId: '',
            userPhone: '11-8888-7777',
            amountPending: 2500,
            contractualAmount: 2500,
          },
        },
      ],
    });

    const harness = await mountHookHarness(
      (props: { bookings: Match[] }) =>
        useUserDetailFinance({
          complexId: 'c1',
          user,
          bookings: props.bookings,
          enabled: true,
          adapter: mock.adapter,
        }),
      { bookings: [] as Match[] },
      dom
    );

    assert.equal(mock.queries.length, 0);

    await harness.rerender({
      bookings: [makeBooking({ id: 'b_guest', userPhone: foundPhone })],
    });

    assert.equal(mock.countPendingDebtQueries(), 2, 'Debe cubrir deudas pendientes al obtener la primera clave válida');
    assert.deepEqual(
      harness.current.operations.map((o) => o.id),
      ['op_guest_pending']
    );

    await harness.unmount();
  });

  await t.test('4. Cambio de usuario cancela solicitudes anteriores y no mezcla datos', async () => {
    resetAll();
    let releaseUserA!: () => void;
    let shouldHoldA = true;
    const holdA = new Promise<void>((resolve) => {
      releaseUserA = resolve;
    });

    const mock = createFinanceMockAdapter(
      {
        operations: [
          { id: 'op_uA', data: { complexId: 'c1', userId: 'u_A', amountPending: 1000, contractualAmount: 1000 } },
          { id: 'op_uB', data: { complexId: 'c1', userId: 'u_B', amountPending: 2000, contractualAmount: 2000 } },
        ],
      },
      {
        gate: (_col, constraints) =>
          shouldHoldA && constraints.some((c) => c.value === 'u_A') ? holdA : null,
      }
    );

    const harness = await mountHookHarness(
      (props: { user: { id: string; name: string; phone: string } }) =>
        useUserDetailFinance({
          complexId: 'c1',
          user: props.user,
          bookings: [],
          enabled: true,
          adapter: mock.adapter,
        }),
      { user: { id: 'u_A', name: 'A', phone: '1111110001' } },
      dom
    );

    shouldHoldA = false;
    await harness.rerender({ user: { id: 'u_B', name: 'B', phone: '1122220002' } });
    assert.deepEqual(
      harness.current.operations.map((o) => o.id),
      ['op_uB']
    );

    releaseUserA();
    await flushReact(6);
    assert.deepEqual(
      harness.current.operations.map((o) => o.id),
      ['op_uB'],
      'La respuesta tardía de u_A no debe contaminar el estado de u_B'
    );

    await harness.unmount();
  });

  await t.test('5. Cambio de complejo conserva el aislamiento', async () => {
    resetAll();
    const user = { id: 'u_same', name: 'Mismo', phone: '1133330003' };
    const mock = createFinanceMockAdapter({
      operations: [
        { id: 'op_c1', data: { complexId: 'c1', userId: 'u_same', amountPending: 500, contractualAmount: 500 } },
        { id: 'op_c2', data: { complexId: 'c2', userId: 'u_same', amountPending: 900, contractualAmount: 900 } },
      ],
    });

    const harness = await mountHookHarness(
      (props: { complexId: string }) =>
        useUserDetailFinance({
          complexId: props.complexId,
          user,
          bookings: [],
          enabled: true,
          adapter: mock.adapter,
        }),
      { complexId: 'c1' },
      dom
    );
    assert.deepEqual(
      harness.current.operations.map((o) => o.id),
      ['op_c1']
    );

    await harness.rerender({ complexId: 'c2' });
    assert.deepEqual(
      harness.current.operations.map((o) => o.id),
      ['op_c2']
    );

    await harness.unmount();
  });

  await t.test('6. Invalidaciones legítimas siguen provocando actualización real', async () => {
    resetAll();
    const user = { id: 'u_inv', name: 'Inval', phone: '1155551234' };
    const mock = createFinanceMockAdapter({
      operations: [
        { id: 'op_v1', data: { complexId: 'c1', userId: 'u_inv', amountPending: 1000, contractualAmount: 1000 } },
      ],
    });

    const harness = await mountHookHarness(
      () =>
        useUserDetailFinance({
          complexId: 'c1',
          user,
          bookings: [],
          enabled: true,
          adapter: mock.adapter,
        }),
      {},
      dom
    );
    assert.deepEqual(
      harness.current.operations.map((o) => o.id),
      ['op_v1']
    );

    mock.collections.operations.set('op_v2', {
      complexId: 'c1',
      userId: 'u_inv',
      amountPending: 400,
      contractualAmount: 400,
    });
    invalidateFinanceCache('c1', { reason: 'test_mutation' });
    await flushReact(8);

    assert.deepEqual(
      harness.current.operations.map((o) => o.id).sort(),
      ['op_v1', 'op_v2']
    );

    await harness.unmount();
  });

  await t.test('8. Reapertura dentro del TTL reutiliza caché con 0 consultas nuevas (incluso con extraPhone)', async () => {
    resetAll();
    const user = { id: 'u_reopen', name: 'Reopen', phone: '1155550001' };
    const newPhone = '1166669999';
    const mock = createFinanceMockAdapter({
      operations: [
        { id: 'op_r1', data: { complexId: 'c1', userId: 'u_reopen', amountPending: 100, contractualAmount: 100 } },
      ],
    });

    const harness = await mountHookHarness(
      (props: { enabled: boolean; bookings: Match[] }) =>
        useUserDetailFinance({
          complexId: 'c1',
          user,
          bookings: props.bookings,
          enabled: props.enabled,
          adapter: mock.adapter,
        }),
      { enabled: true, bookings: [] as Match[] },
      dom
    );
    await harness.rerender({
      enabled: true,
      bookings: [makeBooking({ id: 'b_reopen', userPhone: newPhone })],
    });
    const queriesFirstOpen = mock.queries.length;
    assert.ok(queriesFirstOpen > 0);

    // Cerrar y reabrir dentro del TTL (monta vacío y luego resuelve reservas con el mismo nuevo teléfono)
    await harness.rerender({ enabled: false, bookings: [] });
    await harness.rerender({ enabled: true, bookings: [] });
    await harness.rerender({
      enabled: true,
      bookings: [makeBooking({ id: 'b_reopen', userPhone: newPhone })],
    });

    assert.equal(
      mock.queries.length,
      queriesFirstOpen,
      `Reapertura dentro del TTL debe ejecutar 0 consultas extra (${mock.queries.length} vs ${queriesFirstOpen})`
    );
    assert.deepEqual(
      harness.current.operations.map((o) => o.id),
      ['op_r1']
    );
    assert.ok(
      sharedQueryPageStore.listQueries({
        complexId: 'c1',
        namespace: USER_DETAIL_FINANCE_NAMESPACE,
      }).length >= 2
    );

    await harness.unmount();
  });
});
