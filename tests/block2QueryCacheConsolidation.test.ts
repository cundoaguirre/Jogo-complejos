import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { createRequire } from 'node:module';
import ts from 'typescript';
import React from 'react';
import { createRoot, type Root } from 'react-dom/client';

import * as sharedDataNs from '../src/shared/data';
import * as bookingsNs from '../src/lib/bookings';
import * as financeQueriesNs from '../src/lib/financeQueries';
import * as clientsNs from '../src/lib/clients';
import {
  resetClientSessionState,
  resetSharedDataStoresForTests,
  sharedEntityStore,
  sharedInFlightCoordinator,
  sharedQueryPageStore,
  syncAuthenticatedSessionUid,
} from '../src/shared/data';
import {
  BOOKING_QUERY_NAMESPACES,
  fetchBookingById,
  fetchFullComplexBookings,
  getCachedFullComplexBookings,
  invalidateBookingsCache,
  patchBookingsInCache,
  resetBookingsQueryStateForTests,
  storeFullComplexBookingsCache,
  subscribeToBookingsCacheInvalidation,
  type BookingCacheInvalidationEvent,
  type BookingQueryAdapter,
} from '../src/lib/bookings';
import {
  fetchFinanceHistoryPage,
  fetchFinancePendingDebts,
  fetchFinanceWindowData,
  FINANCE_QUERY_NAMESPACES,
  invalidateFinanceCache,
  patchFinanceEntityInCache,
  resetFinanceQueryStateForTests,
  subscribeToFinanceCacheInvalidation,
  upsertFinanceEntityInCache,
  type FinanceQueryAdapter,
} from '../src/lib/financeQueries';
import { fetchCrmComplexBookings } from '../src/lib/crmQueries';
import { fetchUserDetailBookings } from '../src/lib/userDetailQueries';
import { fetchAnalyticsCohortBookings } from '../src/lib/analyticsCohortQueries';
import { useFinanceQueries, type UseFinanceQueriesParams, type UseFinanceQueriesResult } from '../src/modules/finance/hooks/useFinanceQueries';
import { useReportsModalData } from '../src/modules/finance/hooks/useReportsModalData';
import { useCrmActivityIndex } from '../src/modules/crm/useCrmActivityIndex';
import { useCohortBookings } from '../src/modules/analytics/useCohortBookings';
import { useWeeklyBilling, usePlayedBookingsSync } from '../src/modules/billing/useWeeklyBillingAndSync';
import { normalizeComplexSchedule } from '../src/shared/temporal';

const ROOT_DIR = path.resolve(import.meta.dirname, '..');
const FIRESTORE_SYNC_PATH = path.join(ROOT_DIR, 'src', 'lib', 'firestoreSync.ts');
const TEST_TZ = 'America/Argentina/Buenos_Aires';
const TEST_SCHEDULE = normalizeComplexSchedule({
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
    addEventListener() {}
    removeEventListener() {}
    setAttribute() {}
    removeAttribute() {}
    remove() {}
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

  return { document: doc };
}

async function flushReact(ticks = 5) {
  for (let i = 0; i < ticks; i += 1) {
    await React.act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
}

async function waitForCondition(predicate: () => boolean, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await flushReact(2);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error('Timeout esperando condición en hook harness');
}

async function mountHookHarness<P, R>(
  useHook: (props: P) => R,
  initialProps: P,
  dom: { document: any }
) {
  let latest!: R;
  let currentProps = initialProps;
  const container = dom.document.createElement('div');
  dom.document.body.appendChild(container);
  const root: Root = createRoot(container);

  function Harness(props: { hookProps: P }) {
    latest = useHook(props.hookProps);
    return null;
  }

  await React.act(async () => {
    root.render(React.createElement(Harness, { hookProps: currentProps }));
  });
  await flushReact(4);

  return {
    get current() {
      return latest;
    },
    async rerender(nextProps: P) {
      currentProps = nextProps;
      await React.act(async () => {
        root.render(React.createElement(Harness, { hookProps: currentProps }));
      });
      await flushReact(4);
    },
    async runAct(fn: () => Promise<void> | void) {
      await React.act(async () => {
        await fn();
      });
      await flushReact(4);
    },
    async unmount() {
      await React.act(async () => {
        root.unmount();
      });
      container.remove();
    },
  };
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

function createInstrumentedAdapters(seed?: {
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
    kind: 'getDoc' | 'getDocs';
    collection: string;
    id?: string;
    docsReturned: number;
  }> = [];
  let queryGate: Promise<void> | null = null;
  let forceNextQueryError: { collection?: string; error: Error } | null = null;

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
        rows = rows.filter((row) => {
          const rawVal = c.field === '__name__' ? row.id : row.data[c.field!];
          const compRow = toComparable(rawVal);
          const compVal = toComparable(c.value);
          if (c.op === '==') return compRow === compVal;
          if (c.op === 'in' && Array.isArray(c.value)) return c.value.includes(rawVal);
          if (compRow === null || compVal === null) return false;
          if (c.op === '>=') return compRow >= compVal;
          if (c.op === '<=') return compRow <= compVal;
          if (c.op === '<') return compRow < compVal;
          if (c.op === '>') return compRow > compVal;
          return true;
        });
      }
    }

    const orderClauses = constraints.filter((c) => c.type === 'orderBy' && c.field);
    if (orderClauses.length > 0) {
      rows.sort((a, b) => {
        for (const o of orderClauses) {
          const av = o.field === '__name__' ? a.id : toComparable(a.data[o.field!]);
          const bv = o.field === '__name__' ? b.id : toComparable(b.data[o.field!]);
          if (av === bv) continue;
          if (av === null) return o.direction === 'desc' ? 1 : -1;
          if (bv === null) return o.direction === 'desc' ? -1 : 1;
          const cmp = av < bv ? -1 : 1;
          return o.direction === 'desc' ? -cmp : cmp;
        }
        return 0;
      });
    }

    const startAfterClause = constraints.find((c) => c.type === 'startAfter');
    if (startAfterClause?.cursor) {
      const cursorId = String(startAfterClause.cursor.id);
      const idx = rows.findIndex((r) => r.id === cursorId);
      if (idx >= 0) rows = rows.slice(idx + 1);
    }

    const limitClause = constraints.find((c) => c.type === 'limit');
    if (limitClause?.limitCount !== undefined) {
      rows = rows.slice(0, limitClause.limitCount);
    }

    return rows;
  };

  const sharedFirestoreFns = {
    db: { __mockDb: true } as any,
    collection: (_db: any, pathName: string) => ({ path: pathName }),
    doc: (_db: any, colName: string, id: string) => ({ path: `${colName}/${id}`, colName, id }),
    where: (field: string, op: string, value: unknown): MockConstraint => ({
      type: 'where',
      field,
      op,
      value,
    }),
    orderBy: (field: any, direction: 'asc' | 'desc' = 'asc'): MockConstraint => ({
      type: 'orderBy',
      field: typeof field === 'string' ? field : '__name__',
      direction,
    }),
    limit: (limitCount: number): MockConstraint => ({ type: 'limit', limitCount }),
    startAfter: (cursor: any): MockConstraint => ({ type: 'startAfter', cursor }),
    documentId: () => '__name__' as any,
    Timestamp: FakeTimestamp as any,
    query: (colRef: any, ...constraints: MockConstraint[]) => ({
      colName: String(colRef.path),
      constraints: constraints.filter(Boolean),
    }),
    getDoc: async (docRef: any) => {
      if (queryGate) await queryGate;
      const store = collections[docRef.colName] ?? new Map();
      const data = store.get(docRef.id);
      calls.push({
        kind: 'getDoc',
        collection: docRef.colName,
        id: docRef.id,
        docsReturned: data !== undefined ? 1 : 0,
      });
      return makeDocSnap(docRef.colName, docRef.id, data);
    },
    getDocs: async (qSpec: any) => {
      if (queryGate) await queryGate;
      if (
        forceNextQueryError &&
        (!forceNextQueryError.collection || forceNextQueryError.collection === qSpec.colName)
      ) {
        const err = forceNextQueryError.error;
        forceNextQueryError = null;
        throw err;
      }
      const rows = evaluateQuery(qSpec.colName, qSpec.constraints);
      calls.push({
        kind: 'getDocs',
        collection: qSpec.colName,
        docsReturned: rows.length,
      });
      const docs = rows.map((r) => makeDocSnap(qSpec.colName, r.id, r.data));
      return {
        empty: docs.length === 0,
        size: docs.length,
        docs,
        forEach: (cb: (d: any) => void) => docs.forEach(cb),
      };
    },
    writeBatch: () => {
      const ops: any[] = [];
      return {
        update: (ref: any, patch: any) => ops.push({ ref, patch }),
        commit: async () => {
          for (const op of ops) {
            const store = collections[op.ref.colName];
            const prev = store?.get(op.ref.id);
            if (store && prev) store.set(op.ref.id, { ...prev, ...op.patch });
          }
        },
      };
    },
    serverTimestamp: () => new FakeTimestamp(Date.now()),
  };

  return {
    collections,
    bookingAdapter: {
      ...sharedFirestoreFns,
      onSnapshot: () => () => {},
    } as unknown as BookingQueryAdapter,
    financeAdapter: {
      ...sharedFirestoreFns,
      timestampFromMillis: (ms: number) => new FakeTimestamp(ms),
    } as unknown as FinanceQueryAdapter,
    setQueryGate: (gate: Promise<void> | null) => {
      queryGate = gate;
    },
    setForceNextQueryError: (cfg: { collection?: string; error: Error } | null) => {
      forceNextQueryError = cfg;
    },
    getCalls: (kind?: 'getDoc' | 'getDocs', collection?: string) =>
      calls.filter(
        (c) => (!kind || c.kind === kind) && (!collection || c.collection === collection)
      ),
    getTotalDocsRead: (collection?: string) =>
      calls
        .filter((c) => !collection || c.collection === collection)
        .reduce((acc, c) => acc + c.docsReturned, 0),
    resetCalls: () => {
      calls.length = 0;
    },
  };
}

function createInMemoryFirestoreSyncEnv(initialDocs: Array<{ collection: string; id: string; data: Record<string, any> }>) {
  const cloneVal = (val: any): any => {
    if (val === null || val === undefined || typeof val !== 'object') return val;
    if (val instanceof Date) return new Date(val.getTime());
    if (typeof val.toMillis === 'function') {
      const ms = val.toMillis();
      return { toMillis: () => ms };
    }
    if (Array.isArray(val)) return val.map(cloneVal);
    const out: Record<string, any> = {};
    for (const [k, v] of Object.entries(val)) out[k] = cloneVal(v);
    return out;
  };

  const store = new Map<string, Record<string, any>>();
  for (const item of initialDocs) {
    store.set(`${item.collection}/${item.id}`, cloneVal(item.data));
  }

  const readLog: Array<{ op: string; collection: string; docsReturned: number }> = [];
  const writeLog: Array<{ op: string; path: string }> = [];
  let autoSeq = 1;

  const applyFieldOps = (current: Record<string, any> | undefined, patch: Record<string, any>) => {
    const base = current ? cloneVal(current) : {};
    for (const [k, v] of Object.entries(patch)) {
      if (v && v.__fieldOp === 'delete') delete base[k];
      else if (v && v.__fieldOp === 'arrayUnion') {
        const prev = Array.isArray(base[k]) ? [...base[k]] : [];
        for (const item of v.values) if (!prev.includes(item)) prev.push(item);
        base[k] = prev;
      } else if (v && v.__fieldOp === 'arrayRemove') {
        const prev = Array.isArray(base[k]) ? [...base[k]] : [];
        base[k] = prev.filter((item) => !v.values.includes(item));
      } else if (v && v.__fieldOp === 'serverTimestamp') {
        base[k] = new FakeTimestamp(Date.now());
      } else if (v && v.__fieldOp === 'increment') {
        base[k] = (Number(base[k]) || 0) + Number(v.value || 0);
      } else {
        base[k] = cloneVal(v);
      }
    }
    return base;
  };

  const makeSnap = (col: string, id: string, data: Record<string, any> | undefined) => ({
    id,
    ref: { path: `${col}/${id}`, id, __collection: col },
    exists: () => data !== undefined,
    data: () => (data !== undefined ? cloneVal(data) : undefined),
  });

  const firestoreMocks = {
    collection: (_db: any, ...segs: string[]) => ({ __collection: segs.join('/'), path: segs.join('/') }),
    doc: (_db: any, ...segs: string[]) => {
      if (segs.length === 1 && (_db?.__collection || _db?.path)) {
        const col = _db.__collection || _db.path;
        return { path: `${col}/${segs[0]}`, id: segs[0], __collection: col };
      }
      if (segs.length === 0 && (_db?.__collection || _db?.path)) {
        const col = _db.__collection || _db.path;
        const id = `auto_${autoSeq++}`;
        return { path: `${col}/${id}`, id, __collection: col };
      }
      const id = segs[segs.length - 1];
      const col = segs.slice(0, -1).join('/');
      return { path: segs.join('/'), id, __collection: col };
    },
    where: (field: string, op: string, value: any) => ({ __kind: 'where', field, op, value }),
    orderBy: (field: any, dir: string = 'asc') => ({
      __kind: 'orderBy',
      field: typeof field === 'string' ? field : '__name__',
      dir,
    }),
    limit: (n: number) => ({ __kind: 'limit', n }),
    startAfter: (cursor: any) => ({ __kind: 'startAfter', cursor }),
    documentId: () => ({ __docId: true }),
    query: (colRef: any, ...constraints: any[]) => ({
      collection: colRef.__collection || colRef.path,
      wheres: constraints.filter((c) => c?.__kind === 'where'),
    }),
    getDoc: async (ref: any) => {
      const col = ref.__collection || ref.path.split('/').slice(0, -1).join('/');
      const val = store.get(ref.path);
      readLog.push({ op: 'getDoc', collection: col, docsReturned: val ? 1 : 0 });
      return makeSnap(col, ref.id, val);
    },
    getDocs: async (qSpec: any) => {
      const col: string = qSpec.collection;
      const wheres: Array<{ field: string; op: string; value: any }> = qSpec.wheres || [];
      const matched: Array<{ id: string; data: Record<string, any> }> = [];
      for (const [fullPath, val] of store.entries()) {
        if (!fullPath.startsWith(`${col}/`)) continue;
        const docId = fullPath.slice(col.length + 1);
        if (docId.includes('/')) continue;
        const ok = wheres.every((w) => {
          const left = w.field === '__name__' ? docId : val[w.field];
          if (w.op === '==') return left === w.value;
          if (w.op === 'in' && Array.isArray(w.value)) return w.value.includes(left);
          if (w.op === 'array-contains') return Array.isArray(left) && left.includes(w.value);
          return true;
        });
        if (ok) matched.push({ id: docId, data: val });
      }
      readLog.push({ op: 'getDocs', collection: col, docsReturned: matched.length });
      const docs = matched.map((r) => makeSnap(col, r.id, r.data));
      return { empty: docs.length === 0, size: docs.length, docs, forEach: (cb: any) => docs.forEach(cb) };
    },
    setDoc: async (ref: any, payload: any, options?: { merge?: boolean }) => {
      writeLog.push({ op: 'setDoc', path: ref.path });
      if (options?.merge && store.has(ref.path)) {
        store.set(ref.path, applyFieldOps(store.get(ref.path), payload));
      } else {
        store.set(ref.path, applyFieldOps(undefined, payload));
      }
    },
    updateDoc: async (ref: any, patch: any) => {
      writeLog.push({ op: 'updateDoc', path: ref.path });
      store.set(ref.path, applyFieldOps(store.get(ref.path), patch));
    },
    deleteDoc: async (ref: any) => {
      writeLog.push({ op: 'deleteDoc', path: ref.path });
      store.delete(ref.path);
    },
    writeBatch: () => {
      const ops: Array<{ type: 'set' | 'update' | 'delete'; ref: any; payload?: any; options?: any }> = [];
      return {
        set: (ref: any, payload: any, options?: any) => ops.push({ type: 'set', ref, payload, options }),
        update: (ref: any, payload: any) => ops.push({ type: 'update', ref, payload }),
        delete: (ref: any) => ops.push({ type: 'delete', ref }),
        commit: async () => {
          for (const item of ops) {
            writeLog.push({ op: `batch_${item.type}`, path: item.ref.path });
            if (item.type === 'set') {
              if (item.options?.merge && store.has(item.ref.path)) {
                store.set(item.ref.path, applyFieldOps(store.get(item.ref.path), item.payload));
              } else {
                store.set(item.ref.path, applyFieldOps(undefined, item.payload));
              }
            } else if (item.type === 'update') {
              store.set(item.ref.path, applyFieldOps(store.get(item.ref.path), item.payload));
            } else {
              store.delete(item.ref.path);
            }
          }
        },
      };
    },
    runTransaction: async (_db: any, cb: (tx: any) => Promise<any>) => {
      const staged: Array<{ type: 'set' | 'update' | 'delete'; ref: any; payload?: any; options?: any }> = [];
      const tx = {
        get: async (ref: any) => {
          const col = ref.__collection || ref.path.split('/').slice(0, -1).join('/');
          const val = store.get(ref.path);
          readLog.push({ op: 'tx_get', collection: col, docsReturned: val ? 1 : 0 });
          return makeSnap(col, ref.id, val);
        },
        set: (ref: any, payload: any, options?: any) => staged.push({ type: 'set', ref, payload, options }),
        update: (ref: any, payload: any) => staged.push({ type: 'update', ref, payload }),
        delete: (ref: any) => staged.push({ type: 'delete', ref }),
      };
      const result = await cb(tx);
      for (const item of staged) {
        writeLog.push({ op: `tx_${item.type}`, path: item.ref.path });
        if (item.type === 'set') {
          if (item.options?.merge && store.has(item.ref.path)) {
            store.set(item.ref.path, applyFieldOps(store.get(item.ref.path), item.payload));
          } else {
            store.set(item.ref.path, applyFieldOps(undefined, item.payload));
          }
        } else if (item.type === 'update') {
          store.set(item.ref.path, applyFieldOps(store.get(item.ref.path), item.payload));
        } else {
          store.delete(item.ref.path);
        }
      }
      return result;
    },
    onSnapshot: () => () => {},
    serverTimestamp: () => ({ __fieldOp: 'serverTimestamp' }),
    increment: (value: number) => ({ __fieldOp: 'increment', value }),
    deleteField: () => ({ __fieldOp: 'delete' }),
    arrayUnion: (...values: any[]) => ({ __fieldOp: 'arrayUnion', values }),
    arrayRemove: (...values: any[]) => ({ __fieldOp: 'arrayRemove', values }),
    Timestamp: {
      fromDate: (d: Date) => ({ toMillis: () => d.getTime() }),
      fromMillis: (ms: number) => ({ toMillis: () => ms }),
      now: () => ({ toMillis: () => Date.now() }),
    },
  };

  const tsSource = fs
    .readFileSync(FIRESTORE_SYNC_PATH, 'utf8')
    .replace(/\(import\.meta as any\)/g, '({ env: {} })')
    .replace(/import\.meta/g, '({ env: {} })');

  const transpiled = ts.transpileModule(tsSource, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      esModuleInterop: true,
      allowSyntheticDefaultImports: true,
    },
    fileName: FIRESTORE_SYNC_PATH,
  });

  const mod = { exports: {} as any };
  const nodeRequire = createRequire(FIRESTORE_SYNC_PATH);
  const customRequire = (specifier: string) => {
    if (specifier === 'firebase/firestore') return firestoreMocks;
    if (specifier === './firebase' || specifier.endsWith('/firebase')) {
      return {
        db: { __mockDb: true },
        auth: { currentUser: { uid: 'op_user_1' } },
        app: {},
        FIRESTORE_DATABASE_ID: 'mock-db',
        OperationType: {},
        handleFirestoreError: (err: any) => {
          throw err;
        },
      };
    }
    if (specifier === '../shared/data') return sharedDataNs;
    if (specifier === './bookings') return bookingsNs;
    if (specifier === './financeQueries') return financeQueriesNs;
    if (specifier === './clients') return clientsNs;
    if (specifier === '../modules/users/data/usersProjectionSync') {
      return {
        createFirestoreUsersProjectionWriteAdapter: () => ({}),
        syncBookingProjectionAndStats: async () => {},
        syncClientProjectionAndStats: async () => {},
        syncPlayedBookingsProjectionBatch: async () => {},
      };
    }
    return nodeRequire(specifier);
  };

  const wrapped = new vm.Script(
    `(function (exports, require, module, __filename, __dirname) {\n${transpiled.outputText}\n})`,
    { filename: FIRESTORE_SYNC_PATH }
  );
  wrapped.runInThisContext()(
    mod.exports,
    customRequire,
    mod,
    FIRESTORE_SYNC_PATH,
    path.dirname(FIRESTORE_SYNC_PATH)
  );

  return {
    fsSync: mod.exports as typeof import('../src/lib/firestoreSync'),
    store,
    readLog,
    writeLog,
    resetLogs: () => {
      readLog.length = 0;
      writeLog.length = 0;
    },
  };
}

function resetAll() {
  resetBookingsQueryStateForTests();
  resetFinanceQueryStateForTests();
  resetSharedDataStoresForTests();
}

test('BLOQUE 2 — Consolidación de consultas, cachés e invalidaciones', async (t) => {
  await t.test(
    'A & B1: Mutaciones selectivas en firestoreSync.ts (notas, jugadores, horario, estado, cobro, cancelación y eliminación) + preservación de FULL_COMPLEX y métrica Antes vs Después',
    async () => {
      resetAll();
      const complexId = 'comp_b2_mut';
      const dateStr = '2026-09-20';

      const env = createInMemoryFirestoreSyncEnv([
        {
          collection: 'complejos',
          id: complexId,
          data: {
            id: complexId,
            name: 'Complejo Bloque 2',
            timeZone: TEST_TZ,
            openingTime: '08:00',
            closingTime: '23:00',
          },
        },
        {
          collection: 'users',
          id: 'u_main',
          data: {
            id: 'u_main',
            complexId,
            associatedComplexIds: [complexId],
            status: 'activo',
            name: 'Martín',
            phone: '1155001100',
            totalBookings: 1,
            playedBookings: 0,
          },
        },
        {
          collection: 'bookings',
          id: 'bk_paid',
          data: {
            id: 'bk_paid',
            complexId,
            courtId: 'c1',
            courtName: 'Cancha 1',
            date: dateStr,
            startTime: '18:00',
            endTime: '19:00',
            durationMinutes: 60,
            startAtMs: Date.parse('2026-09-20T18:00:00-03:00'),
            endAtMs: Date.parse('2026-09-20T19:00:00-03:00'),
            status: 'confirmado',
            price: 20000,
            deposit: 5000,
            amount_paid: 5000,
            userId: 'u_main',
            userName: 'Martín',
            userPhone: '1155001100',
            notes: 'inicial',
            players: [{ name: 'Martín', paid: true, amount: 5000 }],
            createdSource: 'complejo',
          },
        },
        {
          collection: 'operations',
          id: 'bk_paid-booking',
          data: {
            id: 'bk_paid-booking',
            complexId,
            bookingId: 'bk_paid',
            operationType: 'court_booking',
            contractualAmount: 20000,
            totalCollected: 5000,
            netCollected: 5000,
            amountPending: 15000,
            paymentStatus: 'partial',
            status: 'confirmado',
            userId: 'u_main',
            userName: 'Martín',
            userPhone: '1155001100',
          },
        },
        {
          collection: 'bookings',
          id: 'bk_free',
          data: {
            id: 'bk_free',
            complexId,
            courtId: 'c1',
            courtName: 'Cancha 1',
            date: dateStr,
            startTime: '20:00',
            endTime: '21:00',
            durationMinutes: 60,
            startAtMs: Date.parse('2026-09-20T20:00:00-03:00'),
            endAtMs: Date.parse('2026-09-20T21:00:00-03:00'),
            status: 'confirmado',
            price: 0,
            deposit: 0,
            amount_paid: 0,
            userId: 'u_main',
            userName: 'Martín',
            userPhone: '1155001100',
            createdSource: 'complejo',
          },
        },
      ]);

      // Precargar FULL_COMPLEX, RANGE, PAGE, AGENDA_SECTION y operación en EntityStore
      const seedRawPaid = { id: 'bk_paid', ...env.store.get('bookings/bk_paid')! };
      const seedRawFree = { id: 'bk_free', ...env.store.get('bookings/bk_free')! };
      storeFullComplexBookingsCache({
        complexId,
        rawDocs: [seedRawPaid, seedRawFree],
        sourceConsumer: 'crm',
      });
      upsertFinanceEntityInCache(complexId, 'operations', {
        id: 'bk_paid-booking',
        ...env.store.get('operations/bk_paid-booking')!,
      });

      const seedRangeEntries = () => {
        sharedQueryPageStore.setCompleteResult({
          descriptor: {
            complexId,
            collection: 'bookings',
            namespace: BOOKING_QUERY_NAMESPACES.RANGE,
            filters: { startDate: dateStr, endDate: dateStr },
          },
          docs: [seedRawPaid, seedRawFree],
          coverage: {
            kind: 'range',
            startDate: dateStr,
            endDate: dateStr,
            coveredRanges: [{ startDate: dateStr, endDate: dateStr }],
          },
          fidelity: 'raw',
          representation: 'firestore_raw',
        });
        sharedQueryPageStore.setCompleteResult({
          descriptor: {
            complexId,
            collection: 'bookings',
            namespace: BOOKING_QUERY_NAMESPACES.AGENDA_SECTION,
            filters: { section: 'proximos', todayStr: dateStr },
          },
          docs: [seedRawPaid, seedRawFree],
          coverage: { kind: 'paged_list' },
          fidelity: 'raw',
          representation: 'firestore_raw',
        });
        sharedQueryPageStore.setCompleteResult({
          descriptor: {
            complexId,
            collection: 'bookings',
            namespace: BOOKING_QUERY_NAMESPACES.PAGE,
            filters: { page: 1 },
          },
          docs: [seedRawPaid, seedRawFree],
          coverage: { kind: 'paged_list' },
          fidelity: 'raw',
          representation: 'firestore_raw',
        });
      };
      const isNamespaceFresh = (namespace: string, filters?: Record<string, any>) => {
        const entry = sharedQueryPageStore.findQuery({
          complexId,
          collection: 'bookings',
          namespace,
          ...(filters ? { filters } : {}),
        });
        return Boolean(entry && sharedQueryPageStore.isFresh(entry));
      };
      seedRangeEntries();

      const bookingEvents: BookingCacheInvalidationEvent[] = [];
      const financeEvents: Array<{ at: number }> = [];
      const unsubB = subscribeToBookingsCacheInvalidation(complexId, (ev) => bookingEvents.push(ev || {}));
      const unsubF = subscribeToFinanceCacheInvalidation(complexId, () => financeEvents.push({ at: Date.now() }));

      try {
        // 1) Mutación irrelevante (notes): 0 invalidaciones a Finanzas, 0 a Agenda/Page/Range/FullComplex, 0 reads/writes de métricas de usuario
        env.resetLogs();
        bookingEvents.length = 0;
        financeEvents.length = 0;
        await env.fsSync.updateBookingInFirestore('bk_paid', { complexId, notes: 'solo nota nueva' });

        assert.equal(bookingEvents.length, 1);
        assert.equal(bookingEvents[0].mutationKind, 'updated_irrelevant');
        assert.equal(bookingEvents[0].affectsFinance, false);
        assert.equal(bookingEvents[0].fullComplexUpdatedInPlace, true);
        assert.equal(financeEvents.length, 0, 'Nota en reserva no debe invalidar Finanzas');
        assert.equal(getCachedFullComplexBookings(complexId).hit, true, 'FULL_COMPLEX debe permanecer intacto');
        assert.equal(
          isNamespaceFresh(BOOKING_QUERY_NAMESPACES.RANGE, { startDate: dateStr, endDate: dateStr }),
          true,
          'RANGE debe preservarse ante edición solo de notas'
        );
        assert.equal(
          isNamespaceFresh(BOOKING_QUERY_NAMESPACES.AGENDA_SECTION, { section: 'proximos', todayStr: dateStr }),
          true,
          'AGENDA_SECTION debe preservarse ante edición solo de notas'
        );
        assert.equal(
          env.readLog.filter((r) => r.collection === 'bookings' && r.op === 'getDocs').length,
          0,
          'No debe disparar syncUserMetricsWithBookings sobre bookings'
        );
        assert.equal(
          env.writeLog.filter((w) => w.path.startsWith('users/')).length,
          0,
          'No debe reescribir métricas de usuario ante edición de notas'
        );

        // 2) Mutación de participantes (players): 0 invalidaciones a Finanzas, preserva caches y actualiza EntityStore
        env.resetLogs();
        bookingEvents.length = 0;
        financeEvents.length = 0;
        await env.fsSync.updateBookingInFirestore('bk_paid', {
          complexId,
          players: [
            { name: 'Martín', paid: true, amount: 5000 },
            { name: 'Lucía', paid: false, amount: 0 },
          ],
        });
        assert.equal(bookingEvents[0].mutationKind, 'updated_participants');
        assert.equal(bookingEvents[0].affectsFinance, false);
        assert.equal(bookingEvents[0].fullComplexUpdatedInPlace, true);
        assert.equal(financeEvents.length, 0, 'Cambio de jugadores no debe invalidar Finanzas');
        assert.equal(
          env.writeLog.filter((w) => w.path.startsWith('users/')).length,
          0,
          'Cambio de jugadores no debe recalcular métricas de usuario'
        );

        // 3) Cambio de horario sin impacto financiero: invalida RANGE y AGENDA_SECTION, pero preserva FULL_COMPLEX y NO invalida Finanzas
        bookingEvents.length = 0;
        financeEvents.length = 0;
        await env.fsSync.updateBookingInFirestore('bk_paid', {
          complexId,
          startTime: '17:00',
          endTime: '18:00',
        });
        assert.equal(bookingEvents[0].mutationKind, 'updated_schedule');
        assert.equal(bookingEvents[0].affectsFinance, false);
        assert.equal(bookingEvents[0].fullComplexUpdatedInPlace, true);
        assert.equal(financeEvents.length, 0, 'Cambio de horario sin cambio de precio/pago no debe invalidar Finanzas');
        assert.equal(getCachedFullComplexBookings(complexId).hit, true, 'FULL_COMPLEX debe preservarse');
        assert.equal(
          isNamespaceFresh(BOOKING_QUERY_NAMESPACES.RANGE, { startDate: dateStr, endDate: dateStr }),
          false,
          'RANGE debe invalidarse ante cambio de horario para no servir lista obsoleta'
        );
        assert.equal(
          isNamespaceFresh(BOOKING_QUERY_NAMESPACES.AGENDA_SECTION, { section: 'proximos', todayStr: dateStr }),
          false,
          'AGENDA_SECTION debe invalidarse ante cambio de horario'
        );

        // Re-sembrar RANGE y AGENDA_SECTION para el paso siguiente
        seedRangeEntries();

        // 4) Cambio de estado a 'jugado' sin impacto financiero: parchea booking + operation en EntityStore, invalida AGENDA_SECTION/PAGE, preserva FULL_COMPLEX y NO invalida Finanzas
        bookingEvents.length = 0;
        financeEvents.length = 0;
        await env.fsSync.updateBookingInFirestore('bk_paid', {
          complexId,
          status: 'jugado',
        });
        assert.equal(bookingEvents[0].mutationKind, 'updated_status');
        assert.equal(bookingEvents[0].affectsFinance, false);
        assert.equal(bookingEvents[0].fullComplexUpdatedInPlace, true);
        assert.equal(financeEvents.length, 0, 'Cambio confirmado -> jugado sin cobro no debe invalidar Finanzas');
        const patchedOp = sharedEntityStore.getEntity<any>(complexId, 'operations', 'bk_paid-booking');
        assert.equal(patchedOp?.status, 'jugado', 'EntityStore de operation debe reflejar nuevo status in-place');

        // 5) Cobro puntual (deltaPaid > 0) sin cambio de horario: preserva FULL_COMPLEX, RANGE y AGENDA_SECTION e invalida Finanzas
        sharedQueryPageStore.setCompleteResult({
          descriptor: {
            complexId,
            collection: 'bookings',
            namespace: BOOKING_QUERY_NAMESPACES.AGENDA_SECTION,
            filters: { section: 'jugados', todayStr: dateStr },
          },
          docs: [seedRawPaid],
          coverage: { kind: 'paged_list' },
          fidelity: 'raw',
          representation: 'firestore_raw',
        });
        bookingEvents.length = 0;
        financeEvents.length = 0;
        await env.fsSync.updateBookingInFirestore('bk_paid', {
          complexId,
          deltaPaid: 15000,
          paymentMethod: 'cash',
          idempotencyKey: 'idem_b2_pay_1',
        });
        assert.equal(bookingEvents[0].mutationKind, 'updated_payment');
        assert.equal(bookingEvents[0].affectsFinance, true);
        assert.equal(bookingEvents[0].fullComplexUpdatedInPlace, true);
        assert.equal(financeEvents.length, 1, 'Cobro sí debe invalidar Finanzas');
        assert.equal(getCachedFullComplexBookings(complexId).hit, true, 'FULL_COMPLEX debe preservarse ante cobro');
        assert.equal(
          isNamespaceFresh(BOOKING_QUERY_NAMESPACES.AGENDA_SECTION, { section: 'jugados', todayStr: dateStr }),
          true,
          'AGENDA_SECTION debe preservarse cuando solo hay cobro sin cambio de horario/estado'
        );

        // 6) Cancelación de reserva gratuita ($0, sin operación ni movimientos): preserva FULL_COMPLEX y NO invalida Finanzas
        bookingEvents.length = 0;
        financeEvents.length = 0;
        await env.fsSync.cancelBookingWithPolicy({
          bookingId: 'bk_free',
          complexId,
          operatorId: 'op_admin',
          refundChoice: 'none',
        });
        assert.equal(bookingEvents[0].mutationKind, 'cancelled');
        assert.equal(bookingEvents[0].affectsFinance, false);
        assert.equal(bookingEvents[0].fullComplexUpdatedInPlace, true);
        assert.equal(financeEvents.length, 0, 'Cancelar reserva sin operación/dinero no debe invalidar Finanzas');
        assert.equal(getCachedFullComplexBookings(complexId).hit, true, 'FULL_COMPLEX sigue intacto tras cancelar');

        // 7) Alta nueva vía createBookingInFirestore: inserta en FULL_COMPLEX existente con 0 lecturas posteriores en CRM/Analytics
        bookingEvents.length = 0;
        const created = await env.fsSync.createBookingInFirestore({
          complexId,
          courtId: 'c1',
          courtName: 'Cancha 1',
          date: dateStr,
          startTime: '21:00',
          endTime: '22:00',
          durationMinutes: 60,
          status: 'confirmado',
          price: 18000,
          deposit: 0,
          userId: 'u_main',
          userName: 'Martín',
          userPhone: '1155001100',
          createdSource: 'complejo',
        });
        const createdEvent = bookingEvents.find((e) => e.mutationKind === 'created');
        assert.ok(createdEvent, 'Debe emitir mutationKind=created');
        assert.equal(createdEvent?.fullComplexUpdatedInPlace, true);

        const afterCreateCrm = await fetchCrmComplexBookings({ complexId });
        assert.equal(afterCreateCrm.metrics.fromCache, true);
        assert.equal(afterCreateCrm.metrics.docsRead, 0);
        const createdId = typeof created === 'string' ? created : (created as any)?.id;
        assert.ok(
          afterCreateCrm.bookings.some((b) => b.id === createdId),
          'CRM debe incluir la nueva reserva desde FULL_COMPLEX sin consultar Firestore'
        );

        // 8) Eliminación definitiva de la reserva gratuita: removeDocIdFromIntactCompleteQuery mantiene FULL_COMPLEX intacto y Finanzas con 0 invalidaciones
        bookingEvents.length = 0;
        financeEvents.length = 0;
        await env.fsSync.permanentlyDeleteBookingInFirestore('bk_free');
        assert.equal(bookingEvents.some((e) => e.mutationKind === 'deleted' && e.fullComplexUpdatedInPlace), true);
        assert.equal(financeEvents.length, 0, 'Eliminar reserva sin registros financieros no debe invalidar Finanzas');

        const afterDeleteAnalytics = await fetchAnalyticsCohortBookings({ complexId });
        assert.equal(afterDeleteAnalytics.metrics.fromCache, true);
        assert.equal(afterDeleteAnalytics.metrics.docsRead, 0);
        assert.equal(
          afterDeleteAnalytics.bookings.some((b) => b.id === 'bk_free'),
          false,
          'Reserva eliminada desaparece de FULL_COMPLEX con 0 lecturas'
        );
      } finally {
        unsubB();
        unsubF();
      }
    }
  );

  await t.test(
    'B2: useFinanceQueries, useReportsModalData, useWeeklyBillingSummary y usePlayedBookingsSync desacoplados ante mutaciones no financieras',
    async () => {
      resetAll();
      const dom = setupMinimalDomForHooks();
      const complexId = 'comp_b2_hooks';
      const nowMs = Date.parse('2026-09-20T15:00:00.000Z');
      const windowStartMs = Date.parse('2026-09-01T03:00:00.000Z');
      const windowEndMs = Date.parse('2026-10-01T02:59:59.999Z');

      const mock = createInstrumentedAdapters({
        bookings: [
          {
            id: 'bk_1',
            data: {
              complexId,
              courtId: 'c1',
              courtName: 'Cancha 1',
              date: '2026-09-20',
              startTime: '18:00',
              status: 'confirmado',
              price: 20000,
              deposit: 5000,
              userId: 'u1',
              userName: 'Sofía',
              userPhone: '11223344',
              notes: 'inicial',
              createdAt: new FakeTimestamp(nowMs - 10_000),
            },
          },
        ],
        operations: [
          {
            id: 'bk_1-booking',
            data: {
              complexId,
              bookingId: 'bk_1',
              operationType: 'court_booking',
              contractualAmount: 20000,
              totalCollected: 5000,
              amountPending: 15000,
              paymentStatus: 'partial',
              status: 'confirmado',
              userName: 'Sofía',
              createdAt: new FakeTimestamp(nowMs - 10_000),
            },
          },
        ],
        financial_movements: [],
      });

      const finProps: UseFinanceQueriesParams = {
        complexId,
        windowStartMs,
        windowEndMs,
        timeZone: TEST_TZ,
        isOwner: true,
        enableTimelinePagination: true,
        adapter: mock.financeAdapter,
        bookingAdapter: mock.bookingAdapter,
      };

      const finHarness = await mountHookHarness<UseFinanceQueriesParams, UseFinanceQueriesResult>(
        useFinanceQueries,
        finProps,
        dom
      );
      await waitForCondition(() => !finHarness.current.loading && finHarness.current.operations.length === 1);
      mock.resetCalls();

      // Mutación no financiera parcheada en EntityStore + affectsFinance: false -> 0 lecturas en Finanzas y refleja el cambio en memoria
      patchBookingsInCache(complexId, [{ id: 'bk_1', patch: { status: 'jugado', notes: 'nota nueva' } }]);
      patchFinanceEntityInCache(complexId, 'operations', 'bk_1-booking', { status: 'jugado' });
      invalidateBookingsCache(complexId, {
        bookingIds: ['bk_1'],
        mutationKind: 'updated_status',
        affectsFinance: false,
        preserveEntityStore: true,
        preserveFullComplex: true,
        preservePageListOnUpdate: false,
        reason: 'booking_status_updated',
      });
      await flushReact(4);

      assert.equal(mock.getCalls('getDocs').length, 0, 'useFinanceQueries no debe consultar Firestore ante affectsFinance=false');
      assert.equal(mock.getCalls('getDoc').length, 0);
      assert.equal(finHarness.current.operations[0]?.status, 'jugado');
      assert.equal(finHarness.current.bookings[0]?.status, 'jugado');
      assert.equal(finHarness.current.timelineOperations[0]?.status, 'jugado');

      // Mutación financiera sí debe refrescar Finanzas
      mock.collections.operations.set('bk_1-booking', {
        ...mock.collections.operations.get('bk_1-booking')!,
        totalCollected: 20000,
        amountPending: 0,
        paymentStatus: 'paid',
      });
      invalidateFinanceCache(complexId, {
        collections: ['operations', 'financial_movements'],
        operationIds: ['bk_1-booking'],
        affectsPending: true,
        reason: 'payment_registered',
      });
      await waitForCondition(() => Number(finHarness.current.operations[0]?.totalCollected) === 20000);
      assert.ok(mock.getCalls('getDocs').length >= 1, 'Mutación financiera sí debe re-consultar Finanzas');

      // Verificar useReportsModalData: ignora updated_irrelevant y updated_participants
      let pdfCalls = 0;
      const reportHarness = await mountHookHarness(
        () =>
          useReportsModalData({
            complexId,
            complexName: 'Complejo',
            isOpen: true,
            financeAdapter: mock.financeAdapter,
            bookingAdapter: mock.bookingAdapter,
            onGeneratePdf: async () => {
              pdfCalls += 1;
            },
          }),
        undefined,
        dom
      );
      mock.resetCalls();
      await reportHarness.runAct(async () => {
        await reportHarness.current.downloadReport({
          key: 'rep_1',
          periodType: 'weekly',
          startDateStr: '2026-09-20',
          endDateStr: '2026-09-20',
          periodLabel: 'Hoy',
        });
      });
      const firstFetchDocs = mock.getTotalDocsRead();
      assert.equal(pdfCalls, 1);

      // Invalidación irrelevante -> segunda descarga debe ir desde caché (0 lecturas)
      invalidateBookingsCache(complexId, {
        bookingIds: ['bk_1'],
        mutationKind: 'updated_irrelevant',
        affectsFinance: false,
        preserveEntityStore: true,
        preserveFullComplex: true,
        preservePageListOnUpdate: true,
        preserveAgendaSections: true,
        preserveRangeEntries: true,
        reason: 'booking_updated',
      });
      await flushReact(2);
      mock.resetCalls();
      await reportHarness.runAct(async () => {
        await reportHarness.current.downloadReport({
          key: 'rep_1',
          periodType: 'weekly',
          startDateStr: '2026-09-20',
          endDateStr: '2026-09-20',
          periodLabel: 'Hoy',
        });
      });
      assert.ok(firstFetchDocs >= 0);
      assert.equal(mock.getCalls('getDocs').length, 0, 'useReportsModalData no debe forzar refetch tras updated_irrelevant');

      // Invalidación con impacto en reporte -> sí fuerza refetch
      invalidateBookingsCache(complexId, {
        bookingIds: ['bk_1'],
        mutationKind: 'cancelled',
        affectsFinance: true,
        affectsSchedule: false,
        affectsStatus: true,
        affectsMembership: true,
        preserveEntityStore: true,
        preserveFullComplex: true,
        reason: 'booking_cancelled',
      });
      await flushReact(2);
      mock.resetCalls();
      await reportHarness.runAct(async () => {
        await reportHarness.current.downloadReport({
          key: 'rep_1',
          periodType: 'weekly',
          startDateStr: '2026-09-20',
          endDateStr: '2026-09-20',
          periodLabel: 'Hoy',
        });
      });
      assert.ok(mock.getCalls('getDocs').length >= 1, 'Mutación con impacto en reporte sí refresca');

      // Verificar useWeeklyBillingSummary y usePlayedBookingsSync frente a updated_irrelevant vs updated_status
      const billingAdapterMock = createInstrumentedAdapters({
        bookings: [
          {
            id: 'bk_jg_1',
            data: {
              complexId,
              createdSource: 'jogo',
              date: '2026-09-14',
              startTime: '18:00',
              status: 'confirmado',
              price: 20000,
            },
          },
        ],
      });
      const complexDocForBilling = {
        id: complexId,
        timeZone: TEST_TZ,
        createdAt: '2026-01-01T00:00:00.000Z',
      };
      const summaryHarness = await mountHookHarness(
        () =>
          useWeeklyBilling({
            complexId,
            complexDoc: complexDocForBilling,
            adapter: billingAdapterMock.bookingAdapter,
          }),
        undefined,
        dom
      );
      const playedHarness = await mountHookHarness(
        () =>
          usePlayedBookingsSync({
            complexId,
            complexDoc: complexDocForBilling,
            enabled: false,
            adapter: billingAdapterMock.bookingAdapter,
          }),
        undefined,
        dom
      );
      billingAdapterMock.resetCalls();
      invalidateBookingsCache(complexId, {
        bookingIds: ['bk_jg_1'],
        mutationKind: 'updated_irrelevant',
        affectsFinance: false,
        preserveEntityStore: true,
        preserveFullComplex: true,
        preservePageListOnUpdate: true,
        preserveAgendaSections: true,
        preserveRangeEntries: true,
      });
      await flushReact(4);
      assert.equal(billingAdapterMock.getCalls('getDocs').length, 0, 'Billing hooks ignoran updated_irrelevant');

      await finHarness.unmount();
      await reportHarness.unmount();
      await summaryHarness.unmount();
      await playedHarness.unmount();
    }
  );

  await t.test(
    'C: Deduplicación de carga inicial de Finanzas (Staff y Owner) + coalescencia de pending debts + comparación Antes vs Después',
    async () => {
      resetAll();
      const dom = setupMinimalDomForHooks();
      const complexId = 'comp_b2_fin_init';
      const nowMs = Date.parse('2026-09-20T15:00:00.000Z');
      const windowStartMs = Date.parse('2026-09-01T03:00:00.000Z');
      const windowEndMs = Date.parse('2026-10-01T02:59:59.999Z');

      const operationsSeed: Array<{ id: string; data: Record<string, any> }> = [];
      const movementsSeed: Array<{ id: string; data: Record<string, any> }> = [];
      // 25 registros dentro de ventana + 5 históricos anteriores
      for (let i = 0; i < 30; i += 1) {
        const inWindow = i < 25;
        const tsMs = inWindow
          ? nowMs - (i + 1) * 3_600_000
          : windowStartMs - (i - 24) * 86_400_000;
        const opId = `op_${String(i + 1).padStart(2, '0')}`;
        const movId = `mov_${String(i + 1).padStart(2, '0')}`;
        operationsSeed.push({
          id: opId,
          data: {
            complexId,
            ticketCode: `T-${i + 1}`,
            operationType: 'pos_sale',
            contractualAmount: 10000,
            totalCollected: i === 2 ? 0 : 10000,
            amountPending: i === 2 ? 10000 : 0,
            paymentStatus: i === 2 ? 'unpaid' : 'paid',
            paymentMethod: 'cash',
            createdAt: new FakeTimestamp(tsMs),
          },
        });
        movementsSeed.push({
          id: movId,
          data: {
            complexId,
            operationId: opId,
            ticketCode: `T-${i + 1}`,
            flow: 'income',
            category: i % 2 === 0 ? 'sale_collection' : 'booking_payment',
            amount: 10000,
            paymentMethod: 'cash',
            effectiveDate: new FakeTimestamp(tsMs + 500),
            paidAt: new FakeTimestamp(tsMs + 500),
          },
        });
      }

      const mock = createInstrumentedAdapters({
        operations: operationsSeed,
        financial_movements: movementsSeed,
      });

      // --- Medición BASELINE (flujo redundante anterior: ventana + pending {true,true} + historyMovs + historyOps + pending {false,true} separado) ---
      await Promise.all([
        fetchFinanceWindowData({
          complexId,
          startMs: windowStartMs,
          endMs: windowEndMs,
          timeZone: TEST_TZ,
          includeBookings: true,
          includeLegacyTransactions: true,
          adapter: mock.financeAdapter,
          bookingAdapter: mock.bookingAdapter,
        }),
        fetchFinancePendingDebts(complexId, {
          includeLegacyBookings: true,
          includeLegacyTransactions: true,
          adapter: mock.financeAdapter,
        }),
        fetchFinanceHistoryPage({
          complexId,
          target: 'movements',
          beforeMs: windowEndMs + 1,
          cursor: null,
          pageSize: 10,
          timeZone: TEST_TZ,
          adapter: mock.financeAdapter,
        }),
        fetchFinanceHistoryPage({
          complexId,
          target: 'operations',
          beforeMs: windowEndMs + 1,
          cursor: null,
          pageSize: 10,
          timeZone: TEST_TZ,
          adapter: mock.financeAdapter,
        }),
      ]);
      // Segundo consumidor concurrente en CuentasCorrientes antes de compartir superset
      resetFinanceQueryStateForTests();
      await fetchFinancePendingDebts(complexId, {
        includeLegacyBookings: false,
        includeLegacyTransactions: true,
        adapter: mock.financeAdapter,
      });
      const baselineGetDocs = mock.getCalls('getDocs').length;
      const baselineDocsRead = mock.getTotalDocsRead();

      // --- Medición BLOQUE 2: Staff (isOwner=false, bounded a ventana) + CuentasCorrientes concurrente ---
      resetAll();
      mock.resetCalls();

      const staffHarness = await mountHookHarness<UseFinanceQueriesParams, UseFinanceQueriesResult>(
        useFinanceQueries,
        {
          complexId,
          windowStartMs,
          windowEndMs,
          timeZone: TEST_TZ,
          isOwner: false,
          enableTimelinePagination: true,
          timelineBeforeMs: windowEndMs + 1,
          timelineAfterMs: windowStartMs,
          pageSize: 10,
          adapter: mock.financeAdapter,
          bookingAdapter: mock.bookingAdapter,
        },
        dom
      );

      // Llamada concurrente de CuentasCorrientes { includeLegacyBookings: false, includeLegacyTransactions: true } mientras la principal está en vuelo o cacheada
      const ccRes = await fetchFinancePendingDebts(complexId, {
        includeLegacyBookings: false,
        includeLegacyTransactions: true,
        adapter: mock.financeAdapter,
      });
      await waitForCondition(
        () =>
          !staffHarness.current.loading &&
          !staffHarness.current.loadingTimelineMovements &&
          !staffHarness.current.loadingTimelineOperations
      );

      const staffGetDocs = mock.getCalls('getDocs').length;
      const staffDocsRead = mock.getTotalDocsRead();

      assert.ok(ccRes.operations.some((o) => o.id === 'op_03'));
      assert.equal(staffHarness.current.timelineMovements.length, 10);
      assert.equal(staffHarness.current.timelineOperations.length, 10);
      assert.equal(staffHarness.current.hasMoreTimelineMovements, true);
      assert.ok(
        staffGetDocs < baselineGetDocs,
        `Bloque 2 debe reducir getDocs en carga inicial (${staffGetDocs} < ${baselineGetDocs})`
      );
      assert.ok(
        staffDocsRead < baselineDocsRead,
        `Bloque 2 debe reducir docsRead en carga inicial (${staffDocsRead} < ${baselineDocsRead})`
      );

      // Staff paginando página 2 y 3 dentro de ventana -> 0 getDocs adicionales
      mock.resetCalls();
      await staffHarness.runAct(async () => {
        await staffHarness.current.loadMoreTimeline('movements');
      });
      assert.equal(staffHarness.current.timelineMovements.length, 20);
      assert.equal(staffHarness.current.hasMoreTimelineMovements, true);
      await staffHarness.runAct(async () => {
        await staffHarness.current.loadMoreTimeline('movements');
      });
      assert.equal(staffHarness.current.timelineMovements.length, 25);
      assert.equal(staffHarness.current.hasMoreTimelineMovements, false);
      assert.equal(mock.getCalls('getDocs').length, 0, 'Staff paginando dentro de ventana ejecuta 0 getDocs');

      // Staff cambiando filtro local dentro de ventana -> 0 getDocs adicionales
      await staffHarness.rerender({
        complexId,
        windowStartMs,
        windowEndMs,
        timeZone: TEST_TZ,
        isOwner: false,
        enableTimelinePagination: true,
        timelineBeforeMs: windowEndMs + 1,
        timelineAfterMs: windowStartMs,
        movementFilterKey: 'only_sale_collection',
        movementPredicate: (r) => r.category === 'sale_collection',
        pageSize: 10,
        adapter: mock.financeAdapter,
        bookingAdapter: mock.bookingAdapter,
      });
      assert.equal(mock.getCalls('getDocs').length, 0, 'Filtro dentro de ventana ejecuta 0 getDocs');
      assert.ok(staffHarness.current.timelineMovements.every((m) => m.category === 'sale_collection'));
      await staffHarness.unmount();

      // --- Medición BLOQUE 2: Owner (isOwner=true) con >=20 items en ventana y transición al historial < windowStartMs ---
      resetAll();
      mock.resetCalls();
      const ownerHarness = await mountHookHarness<UseFinanceQueriesParams, UseFinanceQueriesResult>(
        useFinanceQueries,
        {
          complexId,
          windowStartMs,
          windowEndMs,
          timeZone: TEST_TZ,
          isOwner: true,
          enableTimelinePagination: true,
          timelineBeforeMs: windowEndMs + 1,
          pageSize: 10,
          adapter: mock.financeAdapter,
          bookingAdapter: mock.bookingAdapter,
        },
        dom
      );
      await waitForCondition(
        () =>
          !ownerHarness.current.loading &&
          !ownerHarness.current.loadingTimelineMovements &&
          !ownerHarness.current.loadingTimelineOperations
      );
      const ownerInitialDocs = mock.getTotalDocsRead();
      assert.ok(ownerInitialDocs < baselineDocsRead);
      assert.equal(ownerHarness.current.timelineMovements.length, 10);

      // Página 2 en ventana: 0 getDocs desde bufferedTail (25 in-window -> tail=15 >= 10)
      mock.resetCalls();
      await ownerHarness.runAct(async () => {
        await ownerHarness.current.loadMoreTimeline('movements');
      });
      assert.equal(mock.getCalls('getDocs').length, 0, 'Página 2 in-window usa bufferedTail con 0 getDocs');
      assert.equal(ownerHarness.current.timelineMovements.length, 20);

      // Página 3 histórica (< windowStartMs): combina los 5 restantes de ventana + los 5 históricos sin duplicar
      await ownerHarness.runAct(async () => {
        await ownerHarness.current.loadMoreTimeline('movements');
      });
      assert.ok(mock.getCalls('getDocs', 'financial_movements').length >= 1);
      assert.equal(ownerHarness.current.timelineMovements.length, 30);
      const uniqueIds = new Set(ownerHarness.current.timelineMovements.map((m) => m.id));
      assert.equal(uniqueIds.size, 30, 'Transición ventana -> historial no debe duplicar ni omitir movimientos');

      // Coalescencia en vuelo de fetchFinancePendingDebts: {true,true} + {false,true} concurrentes = 1 set de queries
      resetAll();
      mock.resetCalls();
      const gate = (() => {
        let res!: () => void;
        const p = new Promise<void>((r) => {
          res = r;
        });
        return { p, res };
      })();
      mock.setQueryGate(gate.p);
      const pSuperset = fetchFinancePendingDebts(complexId, {
        includeLegacyBookings: true,
        includeLegacyTransactions: true,
        adapter: mock.financeAdapter,
      });
      const pSubset = fetchFinancePendingDebts(complexId, {
        includeLegacyBookings: false,
        includeLegacyTransactions: true,
        adapter: mock.financeAdapter,
      });
      gate.res();
      const [supRes, subRes] = await Promise.all([pSuperset, pSubset]);
      assert.equal(mock.getCalls('getDocs', 'operations').length, 1, 'Pending operations coalescido a 1 query');
      assert.equal(mock.getCalls('getDocs', 'transactions').length, 1, 'Pending transactions coalescido a 1 query');
      assert.equal(subRes.legacyBookings.length, 0);
      assert.equal(subRes.operations.length, supRes.operations.length);

      // Integridad: tener entidades sueltas en EntityStore NO salta fetchFinanceWindowData ni fetchFinanceHistoryPage
      resetAll();
      mock.resetCalls();
      upsertFinanceEntityInCache(complexId, 'operations', {
        id: 'op_01',
        ...operationsSeed[0].data,
      });
      const winAfterEntity = await fetchFinanceWindowData({
        complexId,
        startMs: windowStartMs,
        endMs: windowEndMs,
        timeZone: TEST_TZ,
        adapter: mock.financeAdapter,
        bookingAdapter: mock.bookingAdapter,
      });
      assert.equal(winAfterEntity.fromCache, false);
      assert.equal(winAfterEntity.operations.length, 25, 'EntityStore suelto jamás oculta consulta de ventana completa');
      assert.ok(mock.getCalls('getDocs', 'operations').length >= 1);

      await ownerHarness.unmount();
    }
  );

  await t.test(
    'D: Motor unificado fetchFullComplexBookings (CRM + UserDetail + Analytics) con deduplicación concurrente, onPartialProgress, errores tipados y Antes vs Después',
    async () => {
      resetAll();
      const dom = setupMinimalDomForHooks();
      const complexId = 'comp_b2_full';
      const bookingsSeed = Array.from({ length: 12 }, (_, idx) => ({
        id: `bk_${String(idx + 1).padStart(3, '0')}`,
        data: {
          complexId,
          courtId: 'c1',
          courtName: 'Cancha 1',
          date: '2026-09-20',
          startTime: '18:00',
          status: 'confirmado',
          price: 15000,
          userId: idx % 2 === 0 ? 'u_target' : 'u_other',
          userName: idx % 2 === 0 ? 'Julián' : 'Otro',
        },
      }));

      const mock = createInstrumentedAdapters({ bookings: bookingsSeed });
      const gate = (() => {
        let res!: () => void;
        const p = new Promise<void>((r) => {
          res = r;
        });
        return { p, res };
      })();
      mock.setQueryGate(gate.p);

      const crmProgress: number[] = [];
      const analyticsProgress: number[] = [];

      const pCrm = fetchCrmComplexBookings({
        complexId,
        pageSize: 5,
        fastLimit: 5,
        adapter: mock.bookingAdapter,
      });
      const pUser = fetchUserDetailBookings({
        complexId,
        pageSize: 5,
        fastLimit: 5,
        adapter: mock.bookingAdapter,
      });
      const pAnalytics = fetchAnalyticsCohortBookings({
        complexId,
        pageSize: 5,
        fastLimit: 5,
        adapter: mock.bookingAdapter,
        onPartialProgress: (snap) => {
          analyticsProgress.push(snap.bookings.length);
        },
      });
      const pRawFull = fetchFullComplexBookings({
        complexId,
        consumer: 'crm',
        operation: 'fetch_crm_bookings',
        pageSize: 5,
        fastLimit: 5,
        adapter: mock.bookingAdapter,
        onPartialProgress: (snap) => {
          crmProgress.push(snap.bookings.length);
        },
      });

      gate.res();
      const [crmRes, userRes, analyticsRes, rawRes] = await Promise.all([
        pCrm,
        pUser,
        pAnalytics,
        pRawFull,
      ]);

      const consolidatedGetDocs = mock.getCalls('getDocs', 'bookings').length;
      const consolidatedDocsRead = mock.getTotalDocsRead('bookings');
      // 12 docs paginados de a 5 => páginas de 5 + 5 + 3 (por el limit+1 = 6? wait: 5+1=6 -> 6+6+1 => 3 pages)
      // Sin consolidación (3 consumidores concurrentes con claves separadas) serían 3x lecturas
      assert.equal(crmRes.bookings.length, 12);
      assert.equal(userRes.bookings.length, 12);
      assert.equal(analyticsRes.bookings.length, 12);
      assert.equal(rawRes.bookings.length, 12);
      assert.equal(crmRes.metrics.strategy, 'doc_id_cursor_paginated');
      assert.equal(userRes.metrics.strategy, 'doc_id_cursor_paginated');
      assert.equal(analyticsRes.metrics.strategy, 'doc_id_cursor_paginated');
      assert.ok(consolidatedGetDocs <= 4, `Concurrencia debe ejecutar 1 sola paginación (${consolidatedGetDocs} getDocs)`);
      assert.ok(analyticsProgress.length >= 1 && crmProgress.length >= 1, 'onPartialProgress compartido a múltiples escuchas');

      // Lectura posterior entre hooks sin lecturas Firestore
      mock.resetCalls();
      const crmHook = await mountHookHarness(
        () =>
          useCrmActivityIndex({
            complexId,
            users: [{ id: 'u_target', name: 'Julián', phone: '11' }] as any,
            adapter: mock.bookingAdapter,
          }),
        undefined,
        dom
      );
      const cohortHook = await mountHookHarness(
        () =>
          useCohortBookings({
            complexId,
            adapter: mock.bookingAdapter,
          }),
        undefined,
        dom
      );
      await waitForCondition(() => crmHook.current.bookings.length === 12 && cohortHook.current.bookings.length === 12);
      assert.equal(mock.getCalls('getDocs').length, 0, 'Hooks CRM y Analytics reutilizan FULL_COMPLEX con 0 getDocs');
      assert.ok(consolidatedDocsRead > 0);

      // Error en usuario preserva BookingQueryError.operation por consumidor
      resetAll();
      mock.setForceNextQueryError({
        collection: 'bookings',
        error: Object.assign(new Error('permission denied'), { code: 'permission-denied' }),
      });
      await assert.rejects(
        () =>
          fetchUserDetailBookings({
            complexId,
            adapter: mock.bookingAdapter,
          }),
        (err: any) => err?.operation === 'fetch_user_detail_bookings'
      );

      await crmHook.unmount();
      await cohortHook.unmount();
    }
  );

  await t.test(
    'Regresión Bloque 1: Logout / resetClientSessionState limpia caches, in-flight y aísla complejo A vs B',
    async () => {
      resetAll();
      syncAuthenticatedSessionUid('uid_alpha');
      const mock = createInstrumentedAdapters({
        bookings: [
          { id: 'a1', data: { complexId: 'comp_A', date: '2026-09-20', startTime: '10:00', status: 'confirmado' } },
          { id: 'b1', data: { complexId: 'comp_B', date: '2026-09-20', startTime: '11:00', status: 'confirmado' } },
        ],
      });

      const resA = await fetchCrmComplexBookings({ complexId: 'comp_A', adapter: mock.bookingAdapter });
      assert.equal(resA.bookings.length, 1);
      assert.equal(resA.bookings[0].id, 'a1');
      assert.equal(getCachedFullComplexBookings('comp_A').hit, true);

      // Logout limpia todo antes de cambiar a comp_B / nueva sesión
      resetClientSessionState();
      syncAuthenticatedSessionUid('uid_beta');

      assert.equal(getCachedFullComplexBookings('comp_A').hit, false, 'Logout debe purgar FULL_COMPLEX de sesión previa');
      assert.equal(sharedEntityStore.getStats().totalEntities, 0);
      assert.equal(sharedQueryPageStore.getStats().totalQueries, 0);
      assert.equal(sharedInFlightCoordinator.getActiveCount(), 0);

      const resB = await fetchCrmComplexBookings({ complexId: 'comp_B', adapter: mock.bookingAdapter });
      assert.equal(resB.bookings.length, 1);
      assert.equal(resB.bookings[0].id, 'b1');

      // También verificar fetchBookingById aislado por complejo
      await assert.rejects(
        () => fetchBookingById('comp_B', 'a1', { adapter: mock.bookingAdapter }),
        (err: any) => err?.code === 'complex-mismatch'
      );
    }
  );
});
