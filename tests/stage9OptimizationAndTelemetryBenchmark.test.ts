import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { createRoot, type Root } from 'react-dom/client';
import {
  fetchUserDetailBookings,
} from '../src/lib/userDetailQueries';
import {
  fetchPlayerCommercialFinanceData,
  resetUserDetailFinanceCacheForTests,
} from '../src/lib/userDetailFinanceQueries';
import {
  fetchClientById,
  fetchClientsPage,
  invalidateClientsCache,
  resetClientsQueryStateForTests,
  type ClientQueryAdapter,
  type ClientRawRecord,
} from '../src/lib/clients';
import {
  buildStatsBucketDocId,
  createStatsReadAdapterFromQueryAdapter,
  fetchUsersDirectoryPage,
  fetchUsersPeriodKpis,
  invalidateUsersModuleCache,
  resetUsersModuleStateForTests,
  USERS_PROJECTION_VERSION,
  USERS_TOTAL_PERIOD_KEY,
  type UsersBootstrapAdapter,
  type UsersDirectoryQueryAdapter,
} from '../src/modules/users';
import {
  computeRetentionCohortsFromDirectory,
  fetchDirectoryCohortUsers,
} from '../src/lib/analyticsCohortQueries';
import {
  invalidateBookingsCache,
  patchBookingsInCache,
  resetBookingsQueryStateForTests,
  type BookingBatchWriteAdapter,
  type BookingQueryAdapter,
} from '../src/lib/bookings';
import {
  invalidateFinanceCache,
  resetFinanceQueryStateForTests,
  type FinanceQueryAdapter,
} from '../src/lib/financeQueries';
import {
  resetSyncedBookingIdsForTests,
} from '../src/lib/weeklyBilling';
import {
  calculateWeeklyObligationsFromFirestore,
  syncPlayedBookingsFromFirestore,
} from '../src/lib/weeklyBillingQueries';
import { useAgendaBookings, type UseAgendaBookingsParams, type UseAgendaBookingsResult } from '../src/modules/agenda/hooks/useAgendaBookings';
import { useFinanceData, type UseFinanceDataParams } from '../src/modules/finance/hooks/useFinanceData';
import { normalizeComplexSchedule } from '../src/shared/temporal';
import {
  instrumentedGetDoc,
  instrumentedGetDocs,
  instrumentedOnSnapshot,
  readTelemetry,
  resetClientSessionState,
  resetSharedDataStoresForTests,
  syncAuthenticatedSessionUid,
} from '../src/shared/data';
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

function isDocumentIdField(field: unknown): boolean {
  if (field === '__name__') return true;
  if (field && typeof field === 'object') {
    const segs = (field as any)?._internalPath?.segments;
    if (Array.isArray(segs) && segs.length === 1 && segs[0] === '__name__') return true;
    if (typeof (field as any).canonicalString === 'function' && (field as any).canonicalString() === '__name__') {
      return true;
    }
  }
  return false;
}

function createTelemetryBackedFirestoreHarness(seed: {
  bookings: Array<{ id: string; data: Record<string, any> }>;
  users: Array<{ id: string; data: Record<string, any> }>;
  complex_user_directory: Array<{ id: string; data: Record<string, any> }>;
  complex_user_stats_buckets: Array<{ id: string; data: Record<string, any> }>;
  operations: Array<{ id: string; data: Record<string, any> }>;
  financial_movements: Array<{ id: string; data: Record<string, any> }>;
  transactions: Array<{ id: string; data: Record<string, any> }>;
}) {
  const collections: Record<string, Map<string, Record<string, any>>> = {
    bookings: new Map(seed.bookings.map((d) => [d.id, { ...d.data }])),
    users: new Map(seed.users.map((d) => [d.id, { ...d.data }])),
    complex_user_directory: new Map(seed.complex_user_directory.map((d) => [d.id, { ...d.data }])),
    complex_user_stats_buckets: new Map(seed.complex_user_stats_buckets.map((d) => [d.id, { ...d.data }])),
    operations: new Map(seed.operations.map((d) => [d.id, { ...d.data }])),
    financial_movements: new Map(seed.financial_movements.map((d) => [d.id, { ...d.data }])),
    transactions: new Map(seed.transactions.map((d) => [d.id, { ...d.data }])),
  };

  let queriesExecuted = 0;
  let docReads = 0;
  let batchCommits = 0;
  const activeUnsubscribes = new Set<() => void>();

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
          const rawVal = isDocumentIdField(c.field) ? row.id : row.data[c.field!];
          if (c.op === '==') return rawVal === c.value;
          if (c.op === 'in' && Array.isArray(c.value)) return c.value.includes(rawVal);
          if (c.op === 'array-contains') {
            return Array.isArray(rawVal) && rawVal.includes(c.value);
          }
          if (c.op === 'array-contains-any' && Array.isArray(c.value)) {
            return Array.isArray(rawVal) && rawVal.some((v) => (c.value as unknown[]).includes(v));
          }

          if (
            (c.op === '>=' || c.op === '<=' || c.op === '<' || c.op === '>') &&
            (isTsValue || typeof c.value === 'string')
          ) {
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

    const orderConstraints = constraints.filter((c) => c.type === 'orderBy' && c.field);
    if (orderConstraints.length > 0) {
      rows.sort((ra, rb) => {
        for (const oc of orderConstraints) {
          const dir = oc.direction === 'desc' ? -1 : 1;
          const va = isDocumentIdField(oc.field) ? ra.id : toComparable(ra.data[oc.field!]);
          const vb = isDocumentIdField(oc.field) ? rb.id : toComparable(rb.data[oc.field!]);
          if (va === vb) continue;
          if (va === null) return 1;
          if (vb === null) return -1;
          return va < vb ? -1 * dir : 1 * dir;
        }
        const fallbackDir = orderConstraints[0]?.direction === 'desc' ? -1 : 1;
        return ra.id < rb.id ? -1 * fallbackDir : ra.id > rb.id ? 1 * fallbackDir : 0;
      });
    } else {
      rows.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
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

  const rawGetDoc = async (ref: any) => {
    queriesExecuted += 1;
    const data = collections[ref.__col]?.get(String(ref.id));
    docReads += data ? 1 : 0;
    return makeDocSnap(ref.__col, String(ref.id), data) as any;
  };

  const rawGetDocs = async (q: any) => {
    queriesExecuted += 1;
    const docs = evaluateQuery(q.__col, q.constraints ?? []);
    docReads += docs.length;
    return {
      docs,
      size: docs.length,
      empty: docs.length === 0,
      metadata: { fromCache: false },
      forEach: (cb: (d: any) => void) => docs.forEach(cb),
    } as any;
  };

  const rawOnSnapshot = (q: any, onNext: (snap: any) => void) => {
    queriesExecuted += 1;
    const docs = evaluateQuery(q.__col, q.constraints ?? []);
    docReads += docs.length;
    let active = true;
    const unsub = () => {
      active = false;
      activeUnsubscribes.delete(unsub);
    };
    activeUnsubscribes.add(unsub);
    queueMicrotask(() => {
      if (!active) return;
      onNext({
        docs,
        size: docs.length,
        empty: docs.length === 0,
        docChanges: () => [],
        metadata: { fromCache: false },
        forEach: (cb: (d: any) => void) => docs.forEach(cb),
      });
    });
    return unsub;
  };

  const makeTelemetryAdapter = (moduleName: string) => ({
    db: {} as any,
    collection: (_db: any, name: string) => ({ __col: name, path: name }) as any,
    doc: (_db: any, name: string, id: string) => ({ __col: name, id, path: `${name}/${id}` }) as any,
    query: (target: any, ...constraints: any[]) => ({
      __col: target.__col,
      path: target.__col,
      constraints,
    }) as any,
    where: (field: string, op: string, value: unknown) =>
      ({ type: 'where', field: isDocumentIdField(field) ? '__name__' : field, op, value }) as any,
    orderBy: (field: string, direction: 'asc' | 'desc' = 'asc') =>
      ({ type: 'orderBy', field: isDocumentIdField(field) ? '__name__' : field, direction }) as any,
    limit: (limitCount: number) => ({ type: 'limit', limitCount }) as any,
    startAfter: (cursor: any) => ({ type: 'startAfter', cursor }) as any,
    documentId: () => '__name__' as any,
    timestampFromMillis: (ms: number) => new FakeTimestamp(ms),
    getDoc: (ref: any) =>
      instrumentedGetDoc(ref, {
        module: moduleName,
        operation: `${moduleName}_get_doc`,
        collection: ref.__col || 'unknown',
        getDocImpl: rawGetDoc as any,
      }),
    getDocs: (q: any) =>
      instrumentedGetDocs(q, {
        module: moduleName,
        operation: `${moduleName}_get_docs`,
        collection: q.__col || 'unknown',
        getDocsImpl: rawGetDocs as any,
      }),
    onSnapshot: (q: any, onNext: any, onError?: any) =>
      instrumentedOnSnapshot(q, onNext, onError, {
        module: moduleName,
        operation: `${moduleName}_on_snapshot`,
        collection: q.__col || 'unknown',
        onSnapshotImpl: rawOnSnapshot as any,
      }),
  });

  const bookingAdapter = makeTelemetryAdapter('bookings') as unknown as BookingQueryAdapter;
  const financeAdapter = makeTelemetryAdapter('finance') as unknown as FinanceQueryAdapter;
  const usersDirectoryAdapter = makeTelemetryAdapter('users') as unknown as UsersDirectoryQueryAdapter;

  const clientAdapter: ClientQueryAdapter = {
    async queryPage({ complexId, afterDocId, limitCount }) {
      const constraints: any[] = [
        { type: 'where', field: 'complexId', op: '==', value: complexId },
        { type: 'orderBy', field: '__name__', direction: 'asc' },
        ...(afterDocId ? [{ type: 'startAfter', cursor: { id: afterDocId } }] : []),
        { type: 'limit', limitCount },
      ];
      const snap = await instrumentedGetDocs(
        { __col: 'users', path: 'users', constraints } as any,
        {
          module: 'clients',
          operation: 'client_query_page',
          collection: 'users',
          complexId,
          getDocsImpl: rawGetDocs as any,
        }
      );
      return snap.docs.map((d: any) => ({ id: d.id, ...d.data() }) as ClientRawRecord);
    },
    async fetchById(clientId) {
      const snap = await instrumentedGetDoc(
        { __col: 'users', id: clientId, path: `users/${clientId}` } as any,
        {
          module: 'clients',
          operation: 'client_fetch_by_id',
          collection: 'users',
          getDocImpl: rawGetDoc as any,
        }
      );
      if (!snap.exists()) return null;
      return { id: snap.id, ...snap.data() } as ClientRawRecord;
    },
    async queryByPhoneField({ complexId, field, value, limitCount }) {
      const snap = await instrumentedGetDocs(
        {
          __col: 'users',
          path: 'users',
          constraints: [
            { type: 'where', field: 'complexId', op: '==', value: complexId },
            { type: 'where', field, op: '==', value },
            { type: 'limit', limitCount },
          ],
        } as any,
        {
          module: 'clients',
          operation: `client_query_by_${field}`,
          collection: 'users',
          complexId,
          getDocsImpl: rawGetDocs as any,
        }
      );
      return snap.docs.map((d: any) => ({ id: d.id, ...d.data() }) as ClientRawRecord);
    },
  };

  const bookingBatchAdapter: BookingBatchWriteAdapter = {
    db: {} as any,
    doc: (_db, colName, id) => ({ __col: colName, id }) as any,
    serverTimestamp: () => ({ _serverTimestamp: true }) as any,
    writeBatch: () => {
      const ops: Array<{ col: string; id: string; patch: Record<string, any> }> = [];
      return {
        update: (ref: any, patch: Record<string, any>) =>
          ops.push({ col: ref.__col || 'bookings', id: String(ref.id), patch }),
        set: (ref: any, data: Record<string, any>) =>
          ops.push({ col: ref.__col || 'bookings', id: String(ref.id), patch: data }),
        delete: () => {},
        commit: async () => {
          batchCommits += 1;
          for (const op of ops) {
            const store = collections[op.col];
            const prev = store?.get(op.id);
            if (prev) store.set(op.id, { ...prev, ...op.patch });
          }
        },
      } as any;
    },
  };

  const usersBootstrapAdapter: UsersBootstrapAdapter = {
    readMarker: async () => ({
      exists: true,
      projectionVersion: USERS_PROJECTION_VERSION,
      status: 'completed',
      needsReconcile: false,
      completedAtMs: Date.now() - 10_000,
    }),
    writeMarker: async () => {},
    sourceAdapter: {
      paginateClients: async () => 0,
      paginateBookings: async () => 0,
      listExistingProjectionDocs: async () => [],
    },
    writeAdapter: {
      getDoc: async (colName, docId) => {
        const d = collections[colName]?.get(docId);
        return { exists: Boolean(d), id: docId, data: d ? { ...d } : null };
      },
      setDoc: async () => {},
      queryByLookupKeys: async () => [],
    },
  };

  return {
    collections,
    bookingAdapter,
    bookingBatchAdapter,
    financeAdapter,
    usersDirectoryAdapter,
    usersStatsAdapter: createStatsReadAdapterFromQueryAdapter(usersDirectoryAdapter),
    clientAdapter,
    usersBootstrapAdapter,
    getSnapshot() {
      const t = readTelemetry.getTotals();
      return {
        queriesExecuted,
        docReads,
        batchCommits,
        telemetryBillableReads: t.billableReads,
        telemetryDocsReturned: t.docsReturned,
        telemetryCacheHits: t.cacheHits,
        telemetryEvents: t.eventsCount,
        activeListeners: activeUnsubscribes.size,
      };
    },
    resetCounters() {
      queriesExecuted = 0;
      docReads = 0;
      batchCommits = 0;
      readTelemetry.reset();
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
    createElementNS: (_ns: string, t: string) => Object.assign(new FakeElement(t), { ownerDocument: doc }),
    createTextNode: (t: string) => Object.assign(new FakeText(t), { ownerDocument: doc }),
    createComment: (t: string) => Object.assign(new FakeNode(), { nodeType: 8, nodeValue: t, ownerDocument: doc }),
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
    cleanup() {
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

function buildSection15Dataset() {
  const complexA = 'comp_bench_a';
  const complexB = 'comp_bench_b';
  const todayYmd = '2026-06-15';
  const nowMs = Date.parse('2026-06-15T15:00:00.000Z'); // 12:00 ART

  const users: Array<{ id: string; data: Record<string, any> }> = [];
  const complex_user_directory: Array<{ id: string; data: Record<string, any> }> = [];

  for (let i = 1; i <= 200; i += 1) {
    const id = `cli_${String(i).padStart(3, '0')}`;
    const regMonth = i <= 70 ? '2026-04' : i <= 140 ? '2026-05' : '2026-06';
    const regYmd = `${regMonth}-${String((i % 20) + 1).padStart(2, '0')}`;
    const phone = `115500${String(i).padStart(4, '0')}`;
    const name = i === 1 ? 'Camila Perez' : `Jugador ${String(i).padStart(3, '0')}`;
    const isActiveCohort = i % 2 === 0;
    const summaryDate = i % 2 === 0 ? '2026-05-10' : regYmd;
    const summaryMonth2 = i % 4 === 0 ? '2026-06-10' : null;

    users.push({
      id,
      data: {
        complexId: complexA,
        name,
        phone,
        email: `${id}@example.com`,
        createdAt: `${regYmd}T14:00:00Z`,
        debt: i <= 5 ? 5000 : 0,
      },
    });

    const bookingSummaries: Record<string, any> = {
      [`hist_sum_${i}_a`]: { d: summaryDate, endMs: Date.parse(`${summaryDate}T20:00:00Z`), st: 'jugado', o: 1, p: 1, c: 0, a: 1 },
    };
    if (summaryMonth2) {
      bookingSummaries[`hist_sum_${i}_b`] = { d: summaryMonth2, endMs: Date.parse(`${summaryMonth2}T20:00:00Z`), st: 'jugado', o: 1, p: 1, c: 0, a: 1 };
    }
    if (i === 1) {
      bookingSummaries['bk_c1_guest'] = { d: '2026-06-10', endMs: Date.parse('2026-06-10T20:00:00Z'), st: 'jugado', o: 0, p: 1, c: 0, a: 1 };
    }

    complex_user_directory.push({
      id: `${complexA}__${id}`,
      data: {
        complexId: complexA,
        identityKey: id,
        kind: 'registered',
        clientId: id,
        canonicalId: id,
        name,
        nameLower: name.toLowerCase(),
        phone,
        normalizedPhone: phone,
        email: `${id}@example.com`,
        searchTerms: name.toLowerCase().split(' ').concat([phone]),
        filterBuckets: isActiveCohort ? ['r:6-10', 'j:0-5'] : ['r:0-5', 'j:0-5'],
        category: 'jugador',
        hidden: false,
        status: 'activo',
        reservasCount: isActiveCohort ? 6 : 2,
        playedCount: 2,
        associatedCount: 2,
        organizedCount: 2,
        lastPlayedYmd: summaryMonth2 || summaryDate,
        lastPlayedAtMs: Date.parse(`${summaryMonth2 || summaryDate}T20:00:00Z`),
        firstPlayedYmd: regYmd,
        firstPlayedAtMs: Date.parse(`${regYmd}T18:00:00Z`),
        sortActivityMs: Date.parse(`${summaryMonth2 || summaryDate}T20:00:00Z`) + i,
        statsRegYmd: regYmd,
        statsRegActive: true,
        membershipEligible: true,
        bookingSummaries,
        updatedAtMs: nowMs,
        projectionVersion: USERS_PROJECTION_VERSION,
      },
    });
  }

  // Noise tenant B
  for (let i = 1; i <= 10; i += 1) {
    const id = `cli_b_${String(i).padStart(2, '0')}`;
    users.push({
      id,
      data: { complexId: complexB, name: `Cliente B ${i}`, phone: `119900${String(i).padStart(4, '0')}`, createdAt: '2026-06-01T10:00:00Z' },
    });
    complex_user_directory.push({
      id: `${complexB}__${id}`,
      data: {
        complexId: complexB,
        identityKey: id,
        kind: 'registered',
        clientId: id,
        name: `Cliente B ${i}`,
        nameLower: `cliente b ${i}`,
        phone: `119900${String(i).padStart(4, '0')}`,
        normalizedPhone: `119900${String(i).padStart(4, '0')}`,
        searchTerms: ['cliente', `119900${String(i).padStart(4, '0')}`],
        filterBuckets: ['r:0-5', 'j:0-5'],
        hidden: false,
        status: 'activo',
        reservasCount: 1,
        playedCount: 1,
        sortActivityMs: nowMs,
        statsRegYmd: '2026-06-01',
        statsRegActive: true,
        membershipEligible: true,
        bookingSummaries: {},
        updatedAtMs: nowMs,
        projectionVersion: USERS_PROJECTION_VERSION,
      },
    });
  }

  const complex_user_stats_buckets = [
    {
      id: buildStatsBucketDocId(complexA, 'total', USERS_TOTAL_PERIOD_KEY),
      data: { complexId: complexA, grain: 'total', periodKey: USERS_TOTAL_PERIOD_KEY, newUsersCount: 200, activePlayersCount: 160, organizersCount: 140, updatedAtMs: nowMs },
    },
    {
      id: buildStatsBucketDocId(complexA, 'month', '2026-06'),
      data: { complexId: complexA, grain: 'month', periodKey: '2026-06', newUsersCount: 60, activePlayersCount: 95, organizersCount: 80, updatedAtMs: nowMs },
    },
    {
      id: buildStatsBucketDocId(complexA, 'month', '2026-05'),
      data: { complexId: complexA, grain: 'month', periodKey: '2026-05', newUsersCount: 70, activePlayersCount: 90, organizersCount: 75, updatedAtMs: nowMs },
    },
    {
      id: buildStatsBucketDocId(complexB, 'total', USERS_TOTAL_PERIOD_KEY),
      data: { complexId: complexB, grain: 'total', periodKey: USERS_TOTAL_PERIOD_KEY, newUsersCount: 10, activePlayersCount: 8, organizersCount: 6, updatedAtMs: nowMs },
    },
    {
      id: buildStatsBucketDocId(complexB, 'month', '2026-06'),
      data: { complexId: complexB, grain: 'month', periodKey: '2026-06', newUsersCount: 10, activePlayersCount: 8, organizersCount: 6, updatedAtMs: nowMs },
    },
    {
      id: buildStatsBucketDocId(complexB, 'month', '2026-05'),
      data: { complexId: complexB, grain: 'month', periodKey: '2026-05', newUsersCount: 0, activePlayersCount: 0, organizersCount: 0, updatedAtMs: nowMs },
    },
  ];

  // 320 bookings in complexA
  const bookings: Array<{ id: string; data: Record<string, any> }> = [];
  // 2 live today
  bookings.push(
    { id: 'bk_live_1', data: { complexId: complexA, userId: 'cli_001', clientName: 'Camila Perez', userPhone: '1155000001', date: todayYmd, startTime: '11:30', durationMinutes: 90, price: 24000, status: 'confirmado', createdSource: 'complejo' } },
    { id: 'bk_live_2', data: { complexId: complexA, userId: 'cli_002', clientName: 'Jugador 002', date: todayYmd, startTime: '11:45', durationMinutes: 60, price: 20000, status: 'confirmado', createdSource: 'jogo' } }
  );
  // 8 upcoming inside calendar window [2026-06-15..2026-06-22]
  for (let i = 1; i <= 8; i += 1) {
    bookings.push({
      id: `bk_win_fut_${i}`,
      data: { complexId: complexA, userId: `cli_${String(i).padStart(3, '0')}`, date: `2026-06-${15 + (i % 6)}`, startTime: `${14 + (i % 6)}:00`, durationMinutes: 60, price: 22000, status: 'confirmado', createdSource: i <= 2 ? 'jogo' : 'complejo' },
    });
  }
  // 3 jugados today + 1 cancelado inside window
  for (let i = 1; i <= 3; i += 1) {
    bookings.push({
      id: `bk_win_jug_${i}`,
      data: { complexId: complexA, userId: `cli_${String(10 + i).padStart(3, '0')}`, date: todayYmd, startTime: `${8 + i}:00`, durationMinutes: 60, price: 20000, status: 'jugado', createdSource: 'complejo' },
    });
  }
  bookings.push({
    id: 'bk_win_canc_1',
    data: { complexId: complexA, userId: 'cli_005', date: '2026-06-16', startTime: '20:00', durationMinutes: 60, price: 20000, status: 'cancelado', createdSource: 'complejo' },
  });
  // 16 upcoming outside calendar window (2026-06-24..2026-06-29)
  for (let i = 1; i <= 16; i += 1) {
    bookings.push({
      id: `bk_far_fut_${String(i).padStart(2, '0')}`,
      data: { complexId: complexA, userId: `cli_${String(20 + i).padStart(3, '0')}`, date: `2026-06-${24 + (i % 6)}`, startTime: '19:00', durationMinutes: 60, price: 22000, status: 'confirmado', createdSource: 'complejo' },
    });
  }
  // 10 past confirmed (eligible for syncPlayedBookingsFromFirestore) + 280 historical jugados
  for (let i = 1; i <= 10; i += 1) {
    bookings.push({
      id: `bk_sync_pend_${String(i).padStart(2, '0')}`,
      data: { complexId: complexA, userId: `cli_${String(30 + i).padStart(3, '0')}`, date: `2026-06-${String(11 + (i % 3)).padStart(2, '0')}`, startTime: '18:00', durationMinutes: 60, price: 20000, status: i % 2 === 0 ? 'confirmado' : 'activa', createdSource: 'complejo' },
    });
  }
  // Guest booking for cli_001
  bookings.push({
    id: 'bk_c1_guest',
    data: { complexId: complexA, userId: 'cli_050', host_id: 'cli_050', date: '2026-06-10', startTime: '20:00', durationMinutes: 60, price: 25000, status: 'jugado', createdSource: 'jogo', players: [{ id: 'cli_001', name: 'Camila Perez', phone: '1155000001' }] },
  });
  // 279 more historical jugados (including 11 closed-period jogo bookings across W1/W2 June)
  for (let i = 1; i <= 279; i += 1) {
    const isClosedJogo = i <= 11;
    const isC1 = i <= 3;
    const day = isClosedJogo ? `2026-06-${String(1 + (i % 13)).padStart(2, '0')}` : `2026-0${1 + (i % 5)}-${String(1 + (i % 25)).padStart(2, '0')}`;
    bookings.push({
      id: `bk_hist_${String(i).padStart(3, '0')}`,
      data: {
        complexId: complexA,
        userId: isC1 ? 'cli_001' : `cli_${String(1 + (i % 190)).padStart(3, '0')}`,
        ...(isC1 ? { userPhone: '1155000001' } : {}),
        date: day,
        startTime: '19:00',
        durationMinutes: 60,
        price: 30000,
        status: 'jugado',
        createdSource: isClosedJogo ? 'jogo' : 'complejo',
      },
    });
  }
  assert.equal(bookings.length, 320);

  // Noise bookings for complexB
  for (let i = 1; i <= 10; i += 1) {
    bookings.push({
      id: `bk_b_${i}`,
      data: { complexId: complexB, userId: 'cli_b_01', date: todayYmd, startTime: '18:00', durationMinutes: 60, price: 15000, status: 'confirmado', createdSource: 'complejo' },
    });
  }

  // Operations (120), financial_movements (140), legacy transactions (60)
  const operations: Array<{ id: string; data: Record<string, any> }> = [];
  const financial_movements: Array<{ id: string; data: Record<string, any> }> = [];
  const transactions: Array<{ id: string; data: Record<string, any> }> = [];

  for (let i = 1; i <= 120; i += 1) {
    const inToday = i <= 5;
    const inWeek = i > 5 && i <= 15;
    const tsMs = inToday
      ? nowMs - i * 60_000
      : inWeek
        ? Date.parse('2026-06-17T18:00:00.000Z') + i * 1000
        : Date.parse('2026-04-15T18:00:00.000Z') + i * 60_000;
    const isCli1 = i <= 3;
    operations.push({
      id: `op_${String(i).padStart(3, '0')}`,
      data: {
        complexId: complexA,
        userId: isCli1 ? 'cli_001' : `cli_${String(1 + (i % 150)).padStart(3, '0')}`,
        ...(isCli1 ? { userPhone: '1155000001' } : {}),
        ticketCode: `T-${String(i).padStart(3, '0')}`,
        operationType: 'court_booking',
        contractualAmount: 20000,
        totalCollected: i <= 2 ? 10000 : 20000,
        amountPending: i <= 2 ? 10000 : 0,
        paymentStatus: i <= 2 ? 'partial' : 'paid',
        paymentMethod: 'cash',
        createdAt: new FakeTimestamp(tsMs),
      },
    });
  }

  for (let i = 1; i <= 140; i += 1) {
    const inToday = i <= 5;
    const inWeek = i > 5 && i <= 15;
    const tsMs = inToday
      ? nowMs - i * 60_000
      : inWeek
        ? Date.parse('2026-06-17T18:00:00.000Z') + i * 1000
        : Date.parse('2026-04-15T18:00:00.000Z') + i * 60_000;
    financial_movements.push({
      id: `mov_${String(i).padStart(3, '0')}`,
      data: {
        complexId: complexA,
        operationId: `op_${String(Math.min(i, 120)).padStart(3, '0')}`,
        flow: 'income',
        category: 'booking_payment',
        amount: 20000,
        paymentMethod: 'cash',
        effectiveDate: new FakeTimestamp(tsMs),
        paidAt: new FakeTimestamp(tsMs),
      },
    });
  }

  for (let i = 1; i <= 60; i += 1) {
    const inToday = i <= 2;
    const tsMs = inToday
      ? nowMs - i * 60_000
      : Date.parse('2026-03-10T18:00:00.000Z') + i * 60_000;
    transactions.push({
      id: `tx_${String(i).padStart(3, '0')}`,
      data: {
        complexId: complexA,
        userId: i === 1 ? 'cli_001' : `cli_${String(1 + (i % 100)).padStart(3, '0')}`,
        total: 5000,
        createdAt: new FakeTimestamp(tsMs),
      },
    });
  }

  return {
    complexA,
    complexB,
    todayYmd,
    nowMs,
    seed: {
      bookings,
      users,
      complex_user_directory,
      complex_user_stats_buckets,
      operations,
      financial_movements,
      transactions,
    },
  };
}

function resetAllModulesForBenchmark() {
  resetBookingsQueryStateForTests();
  resetFinanceQueryStateForTests();
  resetClientsQueryStateForTests();
  resetUsersModuleStateForTests();
  resetUserDetailFinanceCacheForTests();
  resetSyncedBookingIdsForTests();
  resetSharedDataStoresForTests();
}

test('ETAPA 9 — Benchmark integral 9 escenarios (Antes vs Después) y cobertura total readTelemetry', async (t) => {
  const dom = setupDom();
  const prevDebugEnabled = readTelemetry.isEnabled();
  readTelemetry.setEnabled(true);

  t.after(() => {
    dom.cleanup();
    readTelemetry.setEnabled(null);
    if (prevDebugEnabled) readTelemetry.setEnabled(true);
    resetAllModulesForBenchmark();
  });

  const ds = buildSection15Dataset();
  const schedule = normalizeComplexSchedule({
    timeZone: 'America/Argentina/Buenos_Aires',
    openingTime: '08:00',
    closingTime: '23:00',
  });
  const courts: Court[] = [
    { id: 'c1', complexId: ds.complexA, name: 'Cancha 1', surface: 'Sintético', type: '5', pricePerHour: 20000 } as any,
  ];
  const complexDocA = {
    id: ds.complexA,
    clientStatus: 'active',
    activatedAt: '2026-05-25T10:00:00-03:00',
    timeZone: 'America/Argentina/Buenos_Aires',
    timezone: 'America/Argentina/Buenos_Aires',
    commissionPercentage: 10,
  };

  interface BenchmarkRow {
    scenario: string;
    beforeDocsRead: number;
    afterDocsRead: number;
    afterBillableReads: number;
    queriesExecuted: number;
    cacheHits: number;
    reductionPct: number;
  }

  const reportRows: BenchmarkRow[] = [];

  // Helper wrapping snap metrics into reportRows
  const pushRow = (
    scenario: string,
    beforeDocsRead: number,
    snap: ReturnType<ReturnType<typeof createTelemetryBackedFirestoreHarness>['getSnapshot']>
  ) => {
    const reductionPct =
      beforeDocsRead > 0
        ? Math.round(((beforeDocsRead - snap.docReads) / beforeDocsRead) * 1000) / 10
        : 0;
    reportRows.push({
      scenario,
      beforeDocsRead,
      afterDocsRead: snap.docReads,
      afterBillableReads: snap.telemetryBillableReads,
      queriesExecuted: snap.queriesExecuted,
      cacheHits: snap.telemetryCacheHits,
      reductionPct,
    });
  };

  // -------------------------------------------------------------------------
  // Escenario 1: Agenda calendario inicial + navegación adyacente
  // -------------------------------------------------------------------------
  {
    resetAllModulesForBenchmark();
    const env = createTelemetryBackedFirestoreHarness(ds.seed);
    readTelemetry.setActiveScreen('agenda');

    const hook = await mountHook<UseAgendaBookingsParams, UseAgendaBookingsResult>(
      useAgendaBookings,
      {
        complexId: ds.complexA,
        selectedDateStr: ds.todayYmd,
        schedule,
        nowMs: ds.nowMs,
        isListVisible: false,
        isCalendarVisible: true,
        adapter: env.bookingAdapter,
      },
      dom
    );
    const startupDocs = env.getSnapshot().docReads;
    // Navegar a día adyacente dentro de la ventana semanal retenida -> 0 lecturas nuevas
    await hook.rerender({
      complexId: ds.complexA,
      selectedDateStr: '2026-06-16',
      schedule,
      nowMs: ds.nowMs,
      isListVisible: false,
      isCalendarVisible: true,
      adapter: env.bookingAdapter,
    });
    const snap = env.getSnapshot();
    assert.equal(snap.docReads, startupDocs, 'Navegación adyacente en calendario reutiliza ventana retenida con 0 lecturas');
    assert.ok(snap.docReads < 50, `Calendario acotado leyó ${snap.docReads} docs vs 320 en Etapa 0`);
    pushRow('1. Agenda calendario + nav adyacente', 320, snap);
    await hook.unmount();
  }

  // -------------------------------------------------------------------------
  // Escenario 2: Agenda modo lista (tabs) + loadMore
  // -------------------------------------------------------------------------
  {
    resetAllModulesForBenchmark();
    const env = createTelemetryBackedFirestoreHarness(ds.seed);
    readTelemetry.setActiveScreen('agenda');

    const hook = await mountHook<UseAgendaBookingsParams, UseAgendaBookingsResult>(
      useAgendaBookings,
      {
        complexId: ds.complexA,
        selectedDateStr: ds.todayYmd,
        schedule,
        nowMs: ds.nowMs,
        isListVisible: true,
        isCalendarVisible: false,
        adapter: env.bookingAdapter,
      },
      dom
    );
    assert.equal(hook.current.sectionSlices.en_juego.items.length, 2);
    assert.equal(hook.current.sectionSlices.proximos.items.length, 10);
    assert.equal(hook.current.sectionSlices.jugados.items.length, 10);
    await hook.act(async () => {
      await hook.current.loadMoreSection('jugados');
    });
    assert.equal(hook.current.sectionSlices.jugados.items.length, 20);
    const snap = env.getSnapshot();
    assert.ok(snap.docReads < 150, `Lista paginada + loadMore leyó ${snap.docReads} vs 320`);
    pushRow('2. Agenda lista (tabs + loadMore)', 320, snap);
    await hook.unmount();
  }

  // -------------------------------------------------------------------------
  // Escenario 3: Quick-Add / POS + UserDetailModal con player acotado
  // -------------------------------------------------------------------------
  {
    resetAllModulesForBenchmark();
    const env = createTelemetryBackedFirestoreHarness(ds.seed);
    readTelemetry.setActiveScreen('quick_add');

    const page1 = await fetchClientsPage({
      complexId: ds.complexA,
      pageSize: 25,
      adapter: env.clientAdapter,
    });
    assert.equal(page1.items.length, 25);
    assert.equal(page1.hasMore, true);

    readTelemetry.setActiveScreen('user_detail');
    const dirDocCli1 = ds.seed.complex_user_directory[0].data;
    const playerBookings = await fetchUserDetailBookings({
      complexId: ds.complexA,
      complexDoc: complexDocA,
      player: {
        id: 'cli_001',
        phone: '1155000001',
        bookingSummaries: dirDocCli1.bookingSummaries,
      },
      adapter: env.bookingAdapter,
      directoryAdapter: {
        ...env.usersDirectoryAdapter,
        onSnapshot: env.bookingAdapter.onSnapshot,
      } as BookingQueryAdapter,
    });
    assert.ok(playerBookings.bookings.some((b) => b.id === 'bk_c1_guest'), 'Incluye reserva como invitado vía bookingSummaries');
    assert.equal(playerBookings.metrics.strategy, 'player_bounded_queries');

    const playerFin = await fetchPlayerCommercialFinanceData({
      complexId: ds.complexA,
      player: { id: 'cli_001', phone: '1155000001' },
      adapter: env.financeAdapter,
      bookingAdapter: env.bookingAdapter,
    });
    assert.ok(playerFin.operations.length >= 3);
    assert.ok(playerFin.legacyTransactions.length >= 1);

    const snap = env.getSnapshot();
    // Antes: 200 users + 320 bookings + 120 ops + 60 tx = 700
    assert.ok(snap.docReads < 100, `Quick-Add + UserDetail acotado leyó ${snap.docReads} docs vs 700`);
    pushRow('3. Quick-Add / POS + UserDetailModal', 700, snap);
  }

  // -------------------------------------------------------------------------
  // Escenario 4: Usuarios KPIs + filtros + búsqueda + loadMore (onlyRegistered)
  // -------------------------------------------------------------------------
  {
    resetAllModulesForBenchmark();
    const env = createTelemetryBackedFirestoreHarness(ds.seed);
    readTelemetry.setActiveScreen('users');

    const kpis1 = await fetchUsersPeriodKpis({
      complexId: ds.complexA,
      period: 'this_month',
      now: new Date(ds.nowMs),
      temporalContext: complexDocA,
      adapter: env.usersStatsAdapter,
      bootstrapAdapter: env.usersBootstrapAdapter,
    });
    assert.equal(kpis1.docsRead, 3);
    assert.equal(kpis1.snapshot.cards.find((c) => c.key === 'usuarios')?.value, 200);

    // Segunda consulta de KPIs del mismo período -> caché (0 lecturas)
    const kpis2 = await fetchUsersPeriodKpis({
      complexId: ds.complexA,
      period: 'this_month',
      now: new Date(ds.nowMs),
      temporalContext: complexDocA,
      adapter: env.usersStatsAdapter,
      bootstrapAdapter: env.usersBootstrapAdapter,
    });
    assert.equal(kpis2.fromCache, true);
    assert.equal(kpis2.docsRead, 0);

    // Primera página + loadMore + filtro + búsqueda puntual
    const dirP1 = await fetchUsersDirectoryPage({
      complexId: ds.complexA,
      onlyRegistered: true,
      pageSize: 15,
      now: new Date(ds.nowMs),
      temporalContext: complexDocA,
      adapter: env.usersDirectoryAdapter,
      bootstrapAdapter: env.usersBootstrapAdapter,
    });
    assert.equal(dirP1.items.length, 15);
    assert.equal(dirP1.hasMore, true);

    const dirP2 = await fetchUsersDirectoryPage({
      complexId: ds.complexA,
      onlyRegistered: true,
      pageSize: 15,
      cursor: dirP1.nextCursor,
      now: new Date(ds.nowMs),
      temporalContext: complexDocA,
      adapter: env.usersDirectoryAdapter,
      bootstrapAdapter: env.usersBootstrapAdapter,
    });
    assert.equal(dirP2.items.length, 15);

    const dirSearch = await fetchUsersDirectoryPage({
      complexId: ds.complexA,
      onlyRegistered: true,
      search: 'Camila',
      pageSize: 15,
      now: new Date(ds.nowMs),
      temporalContext: complexDocA,
      adapter: env.usersDirectoryAdapter,
      bootstrapAdapter: env.usersBootstrapAdapter,
    });
    assert.equal(dirSearch.items.length, 1);

    const snap = env.getSnapshot();
    // Antes: 200 users + 320 bookings = 520 en montaje
    assert.ok(snap.docReads < 80, `Usuarios KPIs + paginación + búsqueda leyó ${snap.docReads} vs 520`);
    assert.ok(snap.telemetryCacheHits >= 1);
    pushRow('4. Usuarios KPIs + filtros + búsqueda + loadMore', 520, snap);
  }

  // -------------------------------------------------------------------------
  // Escenario 5: Finanzas today + cambio de período/tab + cliente puntual en modales
  // -------------------------------------------------------------------------
  {
    resetAllModulesForBenchmark();
    const env = createTelemetryBackedFirestoreHarness(ds.seed);
    readTelemetry.setActiveScreen('finance');

    const finHook = await mountHook<UseFinanceDataParams, ReturnType<typeof useFinanceData>>(
      useFinanceData,
      {
        complexId: ds.complexA,
        courts,
        users: [],
        financePeriod: 'today',
        includeExpenseCatalog: false,
        adapter: env.financeAdapter,
        bookingAdapter: env.bookingAdapter,
        isOwnerOverride: true,
        skipVenueProfileSubscription: true,
        nowMsOverride: ds.nowMs,
      },
      dom
    );
    // Cambio a período 'this_week'
    await finHook.rerender({
      complexId: ds.complexA,
      courts,
      users: [],
      financePeriod: 'this_week',
      includeExpenseCatalog: false,
      adapter: env.financeAdapter,
      bookingAdapter: env.bookingAdapter,
      isOwnerOverride: true,
      skipVenueProfileSubscription: true,
      nowMsOverride: ds.nowMs,
    });
    const docsAfterWeek = env.getSnapshot().docReads;
    // Regreso a 'today' -> desde caché (0 lecturas adicionales)
    await finHook.rerender({
      complexId: ds.complexA,
      courts,
      users: [],
      financePeriod: 'today',
      includeExpenseCatalog: false,
      adapter: env.financeAdapter,
      bookingAdapter: env.bookingAdapter,
      isOwnerOverride: true,
      skipVenueProfileSubscription: true,
      nowMsOverride: ds.nowMs,
    });
    assert.equal(env.getSnapshot().docReads, docsAfterWeek, 'Regreso a today desde caché consume 0 lecturas');

    // Lookup puntual de cliente en TicketModal / OperationTicketCardModal / PendingSettleModal
    const cMiss = await fetchClientById({
      complexId: ds.complexA,
      clientId: 'cli_001',
      allowHidden: true,
      adapter: env.clientAdapter,
    });
    assert.equal(cMiss.fromCache, false);
    assert.equal(cMiss.docsRead, 1);

    const cHit = await fetchClientById({
      complexId: ds.complexA,
      clientId: 'cli_001',
      allowHidden: true,
      adapter: env.clientAdapter,
    });
    assert.equal(cHit.fromCache, true);
    assert.equal(cHit.docsRead, 0);

    const snap = env.getSnapshot();
    // Antes: 120 ops + 140 movs + 60 tx + 320 bookings + 200 users = 840
    assert.ok(snap.docReads < 150, `Finanzas + cliente puntual leyó ${snap.docReads} vs 840`);
    pushRow('5. Finanzas today -> week -> today + cliente modal', 840, snap);
    await finHook.unmount();
  }

  // -------------------------------------------------------------------------
  // Escenario 6: Cobranza semanal (saldado vs abierto) y Sync jugado
  // -------------------------------------------------------------------------
  {
    resetAllModulesForBenchmark();
    const env = createTelemetryBackedFirestoreHarness(ds.seed);
    readTelemetry.setActiveScreen('weekly_billing');

    // A) Complejo con períodos cerrados ya saldados -> 0 lecturas
    const settledComplexDoc = {
      ...complexDocA,
      paymentObligations: [
        { startDateStr: '2026-05-25', endDateStr: '2026-05-31', dueDateStr: '2026-06-01', status: 'paid', originalAmountDue: 10000, amountPaid: 10000, remainingBalance: 0 },
        { startDateStr: '2026-06-01', endDateStr: '2026-06-07', dueDateStr: '2026-06-08', status: 'paid', originalAmountDue: 15000, amountPaid: 15000, remainingBalance: 0 },
        { startDateStr: '2026-06-08', endDateStr: '2026-06-14', dueDateStr: '2026-06-15', status: 'paid', originalAmountDue: 15000, amountPaid: 15000, remainingBalance: 0 },
      ],
    };
    const settledRes = await calculateWeeklyObligationsFromFirestore({
      complexId: ds.complexA,
      complexDoc: settledComplexDoc,
      now: new Date(ds.nowMs),
      adapter: env.bookingAdapter,
    });
    assert.equal(settledRes.metrics.strategy, 'all_periods_settled');
    assert.equal(settledRes.metrics.docsRead, 0);

    // B) Complejo con períodos abiertos (solo createdSource === 'jogo') + Sync Jugado (solo activos confirmados/activa)
    const openBillingRes = await calculateWeeklyObligationsFromFirestore({
      complexId: ds.complexA,
      complexDoc: complexDocA,
      now: new Date(ds.nowMs),
      adapter: env.bookingAdapter,
    });
    assert.equal(openBillingRes.metrics.strategy, 'source_jogo_bounded');
    assert.ok(openBillingRes.metrics.docsRead <= 15);

    const syncRes = await syncPlayedBookingsFromFirestore({
      complexId: ds.complexA,
      temporalContext: complexDocA,
      now: new Date(ds.nowMs),
      adapter: env.bookingAdapter,
      batchAdapter: env.bookingBatchAdapter,
    });
    assert.equal(syncRes.syncedCount, 10);
    assert.equal(syncRes.metrics.strategy, 'status_equality_bounded');

    const snap = env.getSnapshot();
    // Antes: 320 (billing) + 320 (sync) = 640
    assert.ok(snap.docReads < 80, `Cobranza semanal + Sync jugado leyó ${snap.docReads} vs 640`);
    pushRow('6. Cobranza semanal (saldado + abierto) + Sync jugado', 640, snap);
  }

  // -------------------------------------------------------------------------
  // Escenario 7: Analytics retención por cohortes sobre complex_user_directory
  // -------------------------------------------------------------------------
  {
    resetAllModulesForBenchmark();
    const env = createTelemetryBackedFirestoreHarness(ds.seed);
    readTelemetry.setActiveScreen('analytics');

    const res1 = await fetchDirectoryCohortUsers({
      complexId: ds.complexA,
      complexDoc: complexDocA,
      pageSize: 100,
      adapter: env.usersDirectoryAdapter,
      bootstrapAdapter: env.usersBootstrapAdapter,
    });
    assert.equal(res1.directoryDocs.length, 200);
    assert.equal(res1.metrics.usedOverflowPagination, true);

    const cohorts = computeRetentionCohortsFromDirectory(res1.directoryDocs, complexDocA);
    assert.equal(cohorts.length, 3); // 2026-06, 2026-05, 2026-04

    // Reapertura desde RetentionStats / AnalyticsView -> 0 lecturas (cache hit)
    const res2 = await fetchDirectoryCohortUsers({
      complexId: ds.complexA,
      complexDoc: complexDocA,
      adapter: env.usersDirectoryAdapter,
      bootstrapAdapter: env.usersBootstrapAdapter,
    });
    assert.equal(res2.metrics.fromCache, true);
    assert.equal(res2.metrics.docsRead, 0);

    const snap = env.getSnapshot();
    // Antes: 200 users + 320 bookings + doble carga RetentionStats/Analytics = 1040 (o 520 por apertura)
    assert.equal(snap.docReads, 201, 'Solo lee 201 snaps (101 pág 1 + 100 pág 2) de complex_user_directory (0 de users, 0 de bookings)');
    pushRow('7. Analytics cohortes (directorio, doble apertura)', 1040, snap);
  }

  // -------------------------------------------------------------------------
  // Escenario 8: Multi-usuario / logout / cambio de complejo (aislamiento)
  // -------------------------------------------------------------------------
  {
    resetAllModulesForBenchmark();
    const env = createTelemetryBackedFirestoreHarness(ds.seed);
    readTelemetry.setActiveScreen('users');

    syncAuthenticatedSessionUid('owner_a');
    await fetchUsersPeriodKpis({
      complexId: ds.complexA,
      period: 'this_month',
      now: new Date(ds.nowMs),
      temporalContext: complexDocA,
      adapter: env.usersStatsAdapter,
      bootstrapAdapter: env.usersBootstrapAdapter,
    });
    await fetchClientById({ complexId: ds.complexA, clientId: 'cli_001', adapter: env.clientAdapter });

    // Logout / cambio de usuario
    resetClientSessionState('logout');
    syncAuthenticatedSessionUid('owner_b');

    // Nuevo complejo comp_bench_b debe leer sus propios buckets (10 usuarios) y bloquear/rehacer caché
    const beforeSwitchReads = env.getSnapshot().docReads;
    const kpiB = await fetchUsersPeriodKpis({
      complexId: ds.complexB,
      period: 'this_month',
      now: new Date(ds.nowMs),
      temporalContext: complexDocA,
      adapter: env.usersStatsAdapter,
      bootstrapAdapter: env.usersBootstrapAdapter,
    });
    assert.equal(kpiB.fromCache, false);
    assert.equal(kpiB.snapshot.cards.find((c) => c.key === 'usuarios')?.value, 10);
    assert.ok(env.getSnapshot().docReads > beforeSwitchReads);

    const snap = env.getSnapshot();
    pushRow('8. Multi-usuario / logout / cambio de complejo', 20, snap);
  }

  // -------------------------------------------------------------------------
  // Escenario 9: Coherencia de invalidaciones entre módulos
  // -------------------------------------------------------------------------
  {
    resetAllModulesForBenchmark();
    const env = createTelemetryBackedFirestoreHarness(ds.seed);
    readTelemetry.setActiveScreen('agenda');

    const hook = await mountHook<UseAgendaBookingsParams, UseAgendaBookingsResult>(
      useAgendaBookings,
      {
        complexId: ds.complexA,
        selectedDateStr: ds.todayYmd,
        schedule,
        nowMs: ds.nowMs,
        isListVisible: true,
        isCalendarVisible: false,
        adapter: env.bookingAdapter,
      },
      dom
    );
    const docsBeforeInvalidation = env.getSnapshot().docReads;

    // A) Pago parcial preservando lista -> 0 lecturas Firestore
    await hook.act(async () => {
      patchBookingsInCache(ds.complexA, [{ id: 'bk_win_fut_1', patch: { paymentStatus: 'paid', deposit: 22000 } }]);
      invalidateBookingsCache(ds.complexA, {
        range: { startDate: '2026-06-16', endDate: '2026-06-16' },
        bookingIds: ['bk_win_fut_1'],
        createdSource: 'complejo',
        preserveEntityStore: true,
        preservePageListOnUpdate: true,
      });
    });
    assert.equal(env.getSnapshot().docReads, docsBeforeInvalidation);

    // B) Invalidaciones cruzadas Finanzas / Clientes / Usuarios sin fugas ni lecturas fantasma
    invalidateFinanceCache(ds.complexA);
    invalidateClientsCache(ds.complexA, { clientIds: ['cli_001'] });
    invalidateUsersModuleCache(ds.complexA, { affectsStats: true, affectsDirectory: true });

    const snap = env.getSnapshot();
    assert.ok(readTelemetry.getSummary().length > 0, 'readTelemetry debe registrar resumen agrupado por pantalla/módulo');
    pushRow('9. Coherencia de invalidaciones cruzadas', 320, snap);
    await hook.unmount();
  }

  // Validación final de métricas e impresión de tabla reproducible (Sección 15)
  assert.equal(reportRows.length, 9);
  const totalBefore = reportRows.reduce((acc, r) => acc + r.beforeDocsRead, 0);
  const totalAfter = reportRows.reduce((acc, r) => acc + r.afterDocsRead, 0);
  const totalReductionPct = Math.round(((totalBefore - totalAfter) / totalBefore) * 1000) / 10;
  assert.ok(totalAfter < totalBefore * 0.25, `Reducción global esperada >= 75%, obtenida ${totalReductionPct}%`);

  console.info('\n[STAGE 9 BENCHMARK — 9 ESCENARIOS SIMULADOS EN MEMORIA (Antes vs Después)]');
  console.table(reportRows);
  console.info(
    `[STAGE 9 TOTALS] beforeDocsRead=${totalBefore}, afterDocsRead=${totalAfter}, globalReductionPct=${totalReductionPct}%`
  );
});
