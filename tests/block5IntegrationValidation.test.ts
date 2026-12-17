import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import {
  clearSessionNavigationState,
  getSessionGeneration,
  resetClientSessionState,
  sharedEntityStore,
  sharedInFlightCoordinator,
  sharedQueryPageStore,
  syncAuthenticatedSessionUid,
} from '../src/shared/data';
import {
  DEFAULT_WEEKLY_HOURS,
  getTodayYmdInTimeZone,
  normalizeComplexSchedule,
} from '../src/shared/temporal';
import {
  cancelBookingWithPolicyWithAdapter,
  createBookingWithAdapter,
  fetchAgendaSectionPage,
  fetchBookingById,
  fetchBookingsInDateRange,
  fetchBookingsPage,
  getCachedBookingsCoveringRange,
  permanentlyDeleteBookingWithAdapter,
  prefetchAgendaRecentWindow,
  registerBookingPaymentWithAdapter,
  resetBookingsQueryStateForTests,
  subscribeToBookingsInDateRange,
  syncUserMetricsWithBookingsWithAdapter,
  updateBookingWithAdapter,
  type BookingMutationAdapter,
  type BookingQueryAdapter,
} from '../src/lib/bookings';
import {
  ClientQueryError,
  buildUserReactivationPatch,
  deleteClientNonDestructiveWithAdapter,
  fetchClientById,
  fetchClientsPage,
  fetchFullComplexClients,
  findClientByPhone,
  getCachedClientById,
  persistClientRegistrationWithAdapter,
  resetClientsQueryStateForTests,
  saveClientWithAdapter,
  type ClientMutationAdapter,
  type ClientQueryAdapter,
  type ClientRawRecord,
} from '../src/lib/clients';
import {
  CatalogQueryError,
  createCatalogSubscriptionHub,
  fetchCommercialProducts,
  fetchExpenseCategories,
  fetchExpenseEntities,
  fetchExpenseItems,
  fetchProductById,
  getCatalogsCacheStats,
  resetCatalogsQueryStateForTests,
  saveExpenseCategoryWithAdapter,
  saveExpenseItemWithAdapter,
  saveProductWithAdapter,
  seedDefaultExpenseCategoriesWithAdapter,
  type CatalogMutationAdapter,
  type CatalogQueryAdapter,
  type CatalogRawRecord,
  type CatalogSubscriptionAdapter,
} from '../src/lib/catalogs';
import {
  cancelOperationWithSettlementWithAdapter,
  executeManualFinanceTransactionWithAdapter,
  executePOSSaleWithAdapter,
  fetchFinanceHistoryPage,
  fetchFinancePendingDebts,
  fetchFinanceWindowData,
  permanentlyDeleteFinancialRecordWithAdapter,
  registerHistoricalDebtPaymentWithAdapter,
  registerMerchandisePurchaseWithAdapter,
  registerOperationPaymentWithAdapter,
  registerOperationPaymentsBatchWithAdapter,
  resetFinanceQueryStateForTests,
  type FinanceMutationAdapter,
  type FinanceQueryAdapter,
} from '../src/lib/financeQueries';
import { fetchCrmComplexBookings } from '../src/lib/crmQueries';
import { fetchUserDetailBookings } from '../src/lib/userDetailQueries';
import { fetchPlayerCommercialFinanceData } from '../src/lib/userDetailFinanceQueries';
import { fetchReportPeriodData } from '../src/lib/reportQueries';
import { resetWeeklyBillingSubscriptionsForTests } from '../src/lib/weeklyBilling';
import { isComplexCommerciallyAuthorized } from '../src/lib/invitations';

const ROOT_DIR = path.resolve(import.meta.dirname, '..');

function resetAllStores(): void {
  resetClientSessionState('test_reset');
  resetBookingsQueryStateForTests();
  resetFinanceQueryStateForTests();
  resetClientsQueryStateForTests();
  resetCatalogsQueryStateForTests();
  resetWeeklyBillingSubscriptionsForTests();
  clearSessionNavigationState();
  sharedInFlightCoordinator.clearAll();
}

class FakeTimestamp {
  readonly seconds: number;
  readonly nanoseconds: number;
  private readonly ms: number;

  constructor(ms: number) {
    this.ms = ms;
    this.seconds = Math.floor(ms / 1000);
    this.nanoseconds = (ms % 1000) * 1_000_000;
  }

  toMillis(): number {
    return this.ms;
  }

  toDate(): Date {
    return new Date(this.ms);
  }

  static fromMillis(ms: number): FakeTimestamp {
    return new FakeTimestamp(ms);
  }
}

function cloneVal<T>(v: T): T {
  if (v === undefined || v === null || typeof v !== 'object') return v;
  if (v instanceof FakeTimestamp) return new FakeTimestamp(v.toMillis()) as unknown as T;
  if (v instanceof Date) return new Date(v.getTime()) as unknown as T;
  if (Array.isArray(v)) return v.map((x) => cloneVal(x)) as unknown as T;
  const out: Record<string, any> = {};
  for (const [k, val] of Object.entries(v as Record<string, any>)) {
    out[k] = cloneVal(val);
  }
  return out as T;
}

function encodeComparable(val: any): { type: number; v: string | number } {
  if (val instanceof FakeTimestamp || typeof val?.toMillis === 'function') {
    return { type: 2, v: val.toMillis() };
  }
  if (typeof val === 'number') {
    return { type: 1, v: val };
  }
  if (typeof val === 'string') {
    return { type: 3, v: val };
  }
  if (typeof val === 'boolean') {
    return { type: 0, v: val ? 1 : 0 };
  }
  return { type: 4, v: String(val ?? '') };
}

function compareFieldValues(a: any, b: any): number {
  const ea = encodeComparable(a);
  const eb = encodeComparable(b);
  if (ea.type !== eb.type) return ea.type - eb.type;
  if (ea.v < eb.v) return -1;
  if (ea.v > eb.v) return 1;
  return 0;
}

function matchesWhere(docData: Record<string, any>, docId: string, cond: any): boolean {
  const fieldVal = cond.field === '__name__' ? docId : docData[cond.field];
  if (cond.op === '==') return compareFieldValues(fieldVal, cond.value) === 0;
  if (cond.op === '>=') {
    if (fieldVal === undefined || fieldVal === null) return false;
    return encodeComparable(fieldVal).type === encodeComparable(cond.value).type &&
      compareFieldValues(fieldVal, cond.value) >= 0;
  }
  if (cond.op === '<=') {
    if (fieldVal === undefined || fieldVal === null) return false;
    return encodeComparable(fieldVal).type === encodeComparable(cond.value).type &&
      compareFieldValues(fieldVal, cond.value) <= 0;
  }
  if (cond.op === '>') {
    if (fieldVal === undefined || fieldVal === null) return false;
    return encodeComparable(fieldVal).type === encodeComparable(cond.value).type &&
      compareFieldValues(fieldVal, cond.value) > 0;
  }
  if (cond.op === '<') {
    if (fieldVal === undefined || fieldVal === null) return false;
    return encodeComparable(fieldVal).type === encodeComparable(cond.value).type &&
      compareFieldValues(fieldVal, cond.value) < 0;
  }
  if (cond.op === 'in') {
    const arr = Array.isArray(cond.value) ? cond.value : [];
    return arr.some((cand) => compareFieldValues(fieldVal, cand) === 0);
  }
  return false;
}

interface InstrumentedEnv {
  store: Map<string, Record<string, any>>;
  setAuthUid: (uid: string | null) => void;
  setServerNowMs: (ms: number) => void;
  getServerNowMs: () => number;
  seed: (collectionName: string, id: string, data: Record<string, any>) => void;
  getRaw: (collectionName: string, id: string) => Record<string, any> | null;
  listCollection: (collectionName: string) => Array<Record<string, any> & { id: string }>;
  snapMetrics: () => {
    docsRead: number;
    pointReads: number;
    queriesExecuted: number;
    listenersOpened: number;
    listenersClosed: number;
    activeListeners: number;
    writesExecuted: number;
    txExecuted: number;
  };
  emitCollectionSnapshots: (collectionName?: string) => void;
  clientQueryAdapter: ClientQueryAdapter;
  clientMutationAdapter: ClientMutationAdapter;
  catalogQueryAdapter: CatalogQueryAdapter;
  catalogSubscriptionAdapter: CatalogSubscriptionAdapter;
  catalogMutationAdapter: CatalogMutationAdapter;
  bookingQueryAdapter: BookingQueryAdapter;
  bookingMutationAdapter: BookingMutationAdapter;
  financeQueryAdapter: FinanceQueryAdapter;
  financeMutationAdapter: FinanceMutationAdapter;
  catalogHub: ReturnType<typeof createCatalogSubscriptionHub>;
}

function createInstrumentedFirestoreEnvironment(initialNowMs = Date.UTC(2026, 11, 1, 15, 0, 0)): InstrumentedEnv {
  const store = new Map<string, Record<string, any>>();
  let authUid: string | null = 'uid_owner_a';
  let serverNowMs = initialNowMs;
  let seq = 1;

  let docsRead = 0;
  let pointReads = 0;
  let queriesExecuted = 0;
  let listenersOpened = 0;
  let listenersClosed = 0;
  let writesExecuted = 0;
  let txExecuted = 0;

  interface ListenerEntry {
    colName: string;
    wheres: any[];
    orderBys: Array<{ field: string; dir: 'asc' | 'desc' }>;
    limitCount?: number;
    isDoc?: boolean;
    docPath?: string;
    onNext: (snap: any) => void;
    active: boolean;
  }
  const listeners = new Set<ListenerEntry>();

  const applyFieldOps = (current: Record<string, any> | undefined, patch: Record<string, any>) => {
    const next = current ? cloneVal(current) : {};
    for (const [key, val] of Object.entries(patch || {})) {
      if (val && typeof val === 'object' && '__op' in val) {
        if (val.__op === 'serverTimestamp') {
          next[key] = FakeTimestamp.fromMillis(serverNowMs);
        } else if (val.__op === 'increment') {
          next[key] = Number(next[key] || 0) + Number(val.value || 0);
        } else if (val.__op === 'arrayUnion') {
          const prevArr = Array.isArray(next[key]) ? [...next[key]] : [];
          for (const item of val.values) {
            if (!prevArr.some((x) => JSON.stringify(x) === JSON.stringify(item))) {
              prevArr.push(cloneVal(item));
            }
          }
          next[key] = prevArr;
        } else if (val.__op === 'arrayRemove') {
          const prevArr = Array.isArray(next[key]) ? [...next[key]] : [];
          const rmSet = new Set(val.values.map((x: any) => JSON.stringify(x)));
          next[key] = prevArr.filter((x) => !rmSet.has(JSON.stringify(x)));
        }
      } else if (key.includes('.')) {
        // Handle nested dot path update (e.g. `bookings.bk_1`)
        const parts = key.split('.');
        let currObj = next;
        for (let i = 0; i < parts.length - 1; i++) {
          if (!currObj[parts[i]] || typeof currObj[parts[i]] !== 'object') {
            currObj[parts[i]] = {};
          }
          currObj = currObj[parts[i]];
        }
        currObj[parts[parts.length - 1]] = cloneVal(val);
      } else {
        next[key] = cloneVal(val);
      }
    }
    return next;
  };

  const evaluateQuery = (qSpec: {
    colName: string;
    wheres: any[];
    orderBys: Array<{ field: string; dir: 'asc' | 'desc' }>;
    limitCount?: number;
    afterSnap?: any;
  }) => {
    const rows: Array<{ id: string; data: Record<string, any> }> = [];
    const prefix = `${qSpec.colName}/`;
    for (const [k, raw] of store.entries()) {
      if (!k.startsWith(prefix)) continue;
      const id = k.slice(prefix.length);
      if (id.includes('/')) continue;
      if (qSpec.wheres.every((w) => matchesWhere(raw, id, w))) {
        rows.push({ id, data: cloneVal(raw) });
      }
    }

    if (qSpec.orderBys.length > 0) {
      rows.sort((a, b) => {
        for (const ob of qSpec.orderBys) {
          const va = ob.field === '__name__' ? a.id : a.data[ob.field];
          const vb = ob.field === '__name__' ? b.id : b.data[ob.field];
          const cmp = compareFieldValues(va, vb);
          if (cmp !== 0) return ob.dir === 'desc' ? -cmp : cmp;
        }
        return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
      });
    }

    let sliced = rows;
    if (qSpec.afterSnap) {
      const afterId = String(qSpec.afterSnap.id);
      const afterData =
        typeof qSpec.afterSnap.data === 'function' ? qSpec.afterSnap.data() : qSpec.afterSnap._raw ?? {};
      const idx = rows.findIndex((r) => r.id === afterId);
      if (idx >= 0) {
        sliced = rows.slice(idx + 1);
      } else if (qSpec.orderBys.length > 0) {
        sliced = rows.filter((r) => {
          for (const ob of qSpec.orderBys) {
            const va = ob.field === '__name__' ? r.id : r.data[ob.field];
            const vb = ob.field === '__name__' ? afterId : afterData[ob.field];
            const cmp = compareFieldValues(va, vb);
            if (cmp !== 0) return ob.dir === 'desc' ? cmp < 0 : cmp > 0;
          }
          return r.id > afterId;
        });
      }
    }

    if (typeof qSpec.limitCount === 'number' && qSpec.limitCount >= 0) {
      sliced = sliced.slice(0, qSpec.limitCount);
    }

    const docSnaps = sliced.map((r) => ({
      id: r.id,
      exists: () => true,
      data: () => cloneVal(r.data),
      _raw: cloneVal(r.data),
    }));

    return {
      empty: docSnaps.length === 0,
      size: docSnaps.length,
      docs: docSnaps,
      forEach: (cb: (d: any) => void) => docSnaps.forEach(cb),
    };
  };

  const emitCollectionSnapshots = (collectionName?: string) => {
    for (const l of Array.from(listeners)) {
      if (!l.active) continue;
      if (collectionName && l.colName !== collectionName) continue;
      if (l.isDoc && l.docPath) {
        const val = store.get(l.docPath);
        const docId = l.docPath.split('/')[1] || '';
        docsRead += val ? 1 : 0;
        l.onNext({
          exists: Boolean(val),
          id: docId,
          data: val ? cloneVal(val) : null,
        });
      } else {
        const res = evaluateQuery({
          colName: l.colName,
          wheres: l.wheres,
          orderBys: l.orderBys,
          limitCount: l.limitCount,
        });
        docsRead += res.docs.length;
        l.onNext(res);
      }
    }
  };

  const setStoredDoc = (colName: string, docId: string, payload: Record<string, any>, merge = false) => {
    const key = `${colName}/${docId}`;
    const existing = store.get(key);
    const next = merge && existing ? applyFieldOps(existing, payload) : applyFieldOps(undefined, payload);
    next.id = docId;
    store.set(key, next);
    writesExecuted += 1;
  };

  const updateStoredDoc = (colName: string, docId: string, patch: Record<string, any>) => {
    const key = `${colName}/${docId}`;
    const existing = store.get(key);
    if (!existing) {
      const err: any = new Error(`Document not found: ${key}`);
      err.code = 'not-found';
      throw err;
    }
    const next = applyFieldOps(existing, patch);
    next.id = docId;
    store.set(key, next);
    writesExecuted += 1;
  };

  const deleteStoredDoc = (colName: string, docId: string) => {
    store.delete(`${colName}/${docId}`);
    writesExecuted += 1;
  };

  const readPointDoc = (colName: string, docId: string) => {
    pointReads += 1;
    const raw = store.get(`${colName}/${docId}`);
    if (!raw) return { exists: false, id: docId, data: null };
    docsRead += 1;
    return { exists: true, id: docId, data: cloneVal(raw) };
  };

  const sharedDb: any = { _isInstrumentedDb: true };

  const sharedFirestoreFns = {
    db: sharedDb,
    collection: (_db: any, colName: string) => ({
      _kind: 'collection',
      colName,
      wheres: [],
      orderBys: [],
    }),
    doc: (_db: any, colName: string, id?: string) => ({
      _kind: 'doc',
      colName,
      id: id ?? `auto_${seq++}`,
    }),
    query: (target: any, ...constraints: any[]) => {
      const next = {
        _kind: 'query',
        colName: target.colName,
        wheres: [...(target.wheres || [])],
        orderBys: [...(target.orderBys || [])],
        limitCount: target.limitCount,
        afterSnap: target.afterSnap,
      };
      for (const c of constraints) {
        if (!c) continue;
        if (c._kind === 'where') next.wheres.push(c);
        else if (c._kind === 'orderBy') next.orderBys.push({ field: c.field, dir: c.dir });
        else if (c._kind === 'limit') next.limitCount = c.count;
        else if (c._kind === 'startAfter') next.afterSnap = c.snap;
      }
      return next;
    },
    where: (field: string, op: string, value: any) => ({ _kind: 'where', field, op, value }),
    orderBy: (field: string, dir: 'asc' | 'desc' = 'asc') => ({ _kind: 'orderBy', field, dir }),
    limit: (count: number) => ({ _kind: 'limit', count }),
    startAfter: (snap: any) => ({ _kind: 'startAfter', snap }),
    documentId: () => '__name__',
    getDoc: async (ref: any) => {
      pointReads += 1;
      const raw = store.get(`${ref.colName}/${ref.id}`);
      if (raw) docsRead += 1;
      return {
        id: ref.id,
        exists: () => Boolean(raw),
        data: () => (raw ? cloneVal(raw) : undefined),
      };
    },
    getDocs: async (qSpec: any) => {
      queriesExecuted += 1;
      const res = evaluateQuery(qSpec);
      docsRead += res.docs.length;
      return res;
    },
    onSnapshot: (qSpec: any, onNext: (snap: any) => void) => {
      listenersOpened += 1;
      const entry: ListenerEntry = {
        colName: qSpec.colName,
        wheres: qSpec.wheres || [],
        orderBys: qSpec.orderBys || [],
        limitCount: qSpec.limitCount,
        onNext,
        active: true,
      };
      listeners.add(entry);
      const initial = evaluateQuery(qSpec);
      docsRead += initial.docs.length;
      queueMicrotask(() => {
        if (entry.active) onNext(initial);
      });
      return () => {
        if (entry.active) {
          entry.active = false;
          listenersClosed += 1;
          listeners.delete(entry);
        }
      };
    },
    timestampFromMillis: (ms: number) => FakeTimestamp.fromMillis(ms),
  };

  const clientQueryAdapter: ClientQueryAdapter = {
    async queryPage({ complexId, afterDocId, limitCount }) {
      queriesExecuted += 1;
      const afterSnap = afterDocId
        ? { id: afterDocId, data: () => store.get(`users/${afterDocId}`) ?? {} }
        : undefined;
      const res = evaluateQuery({
        colName: 'users',
        wheres: [{ _kind: 'where', field: 'complexId', op: '==', value: complexId }],
        orderBys: [{ field: '__name__', dir: 'asc' }],
        limitCount,
        afterSnap,
      });
      docsRead += res.docs.length;
      return res.docs.map((d) => ({ id: d.id, ...d.data() }) as ClientRawRecord);
    },
    async fetchById(clientId) {
      pointReads += 1;
      const raw = store.get(`users/${clientId}`);
      if (!raw) return null;
      docsRead += 1;
      return { id: clientId, ...cloneVal(raw) } as ClientRawRecord;
    },
    async queryByPhoneField({ complexId, field, value, limitCount }) {
      queriesExecuted += 1;
      const res = evaluateQuery({
        colName: 'users',
        wheres: [
          { _kind: 'where', field: 'complexId', op: '==', value: complexId },
          { _kind: 'where', field, op: '==', value },
        ],
        orderBys: [],
        limitCount,
      });
      docsRead += res.docs.length;
      return res.docs.map((d) => ({ id: d.id, ...d.data() }) as ClientRawRecord);
    },
    async queryByCanonicalIdField({ complexId, field, value, limitCount }) {
      queriesExecuted += 1;
      const res = evaluateQuery({
        colName: 'users',
        wheres: [
          { _kind: 'where', field: 'complexId', op: '==', value: complexId },
          { _kind: 'where', field, op: '==', value },
        ],
        orderBys: [],
        limitCount,
      });
      docsRead += res.docs.length;
      return res.docs.map((d) => ({ id: d.id, ...d.data() }) as ClientRawRecord);
    },
  };

  const getComplexTz = (cId?: string | null) => {
    if (cId) {
      const comp = store.get(`complejos/${cId}`);
      if (comp?.timeZone) return String(comp.timeZone);
    }
    return 'America/Argentina/Buenos_Aires';
  };

  const clientMutationAdapter: ClientMutationAdapter = {
    queryAdapter: clientQueryAdapter,
    generateNewClientId: () => `cli_gen_${seq++}`,
    getCurrentAuthUid: () => authUid,
    fetchComplexTimeZone: async (cId) => getComplexTz(cId),
    getNowParts: (tz) => ({ ymd: getTodayYmdInTimeZone(tz, serverNowMs), hhmm: '15:00' }),
    updateClientFields: async (clientId, patch) => {
      updateStoredDoc('users', clientId, patch);
    },
    setClientDocument: async (clientId, payload) => {
      setStoredDoc('users', clientId, payload, true);
    },
    arrayUnion: (...values) => ({ __op: 'arrayUnion', values }),
    arrayRemove: (...values) => ({ __op: 'arrayRemove', values }),
    queryCascadeTargets: async ({
      complexId,
      clientIdCandidates,
      phoneCandidates,
      includeBookings,
      includeOperations,
      includeTransactions,
      includeFinancialMovements,
    }) => {
      const scanMatches = (colName: string, idFields: string[], phoneFields: string[]) => {
        if (clientIdCandidates.length === 0 && phoneCandidates.length === 0) return [];
        queriesExecuted += 1;
        const found: Array<{ id: string; data: Record<string, any> }> = [];
        for (const [k, raw] of store.entries()) {
          if (!k.startsWith(`${colName}/`)) continue;
          if (String(raw.complexId ?? '') !== complexId) continue;
          const matchesId = idFields.some((f) => clientIdCandidates.includes(String(raw[f] ?? '')));
          const matchesPhone = phoneFields.some((f) => phoneCandidates.includes(String(raw[f] ?? '')));
          if (matchesId || matchesPhone) {
            docsRead += 1;
            found.push({ id: k.slice(colName.length + 1), data: cloneVal(raw) });
          }
        }
        return found;
      };
      return {
        bookings: includeBookings
          ? scanMatches('bookings', ['userId', 'host_id'], ['userPhone', 'clientPhone'])
          : [],
        operations: includeOperations
          ? scanMatches('operations', ['userId', 'clientId'], ['userPhone', 'clientPhone'])
          : [],
        transactions: includeTransactions
          ? scanMatches('transactions', ['userId'], ['userPhone', 'clientPhone'])
          : [],
        financialMovements: includeFinancialMovements
          ? scanMatches('financial_movements', ['userId', 'clientId'], ['userPhone', 'clientPhone'])
          : [],
      };
    },
    commitCascadeBatchChunk: async (writes) => {
      for (const w of writes) {
        const col =
          w.kind === 'booking'
            ? 'bookings'
            : w.kind === 'operation'
              ? 'operations'
              : w.kind === 'transaction'
                ? 'transactions'
                : 'financial_movements';
        updateStoredDoc(col, w.id, w.patch);
      }
    },
  };

  const catalogQueryAdapter: CatalogQueryAdapter = {
    async fetchComplejoDoc(complexId) {
      const snap = readPointDoc('complejos', complexId);
      return snap.exists && snap.data ? ({ id: complexId, ...snap.data } as CatalogRawRecord) : null;
    },
    async queryProductsByComplex(complexId) {
      queriesExecuted += 1;
      const res = evaluateQuery({
        colName: 'products',
        wheres: [{ _kind: 'where', field: 'complexId', op: '==', value: complexId }],
        orderBys: [],
      });
      docsRead += res.docs.length;
      return res.docs.map((d) => ({ id: d.id, ...d.data() }) as CatalogRawRecord);
    },
    async fetchProductById(productId) {
      const snap = readPointDoc('products', productId);
      return snap.exists && snap.data ? ({ id: productId, ...snap.data } as CatalogRawRecord) : null;
    },
    async queryCategoriesByType({ complexId, catalogType }) {
      queriesExecuted += 1;
      const res = evaluateQuery({
        colName: 'categories',
        wheres: [
          { _kind: 'where', field: 'complexId', op: '==', value: complexId },
          { _kind: 'where', field: 'catalogType', op: '==', value: catalogType },
        ],
        orderBys: [],
      });
      docsRead += res.docs.length;
      return res.docs.map((d) => ({ id: d.id, ...d.data() }) as CatalogRawRecord);
    },
    async fetchCategoryById(categoryId) {
      const snap = readPointDoc('categories', categoryId);
      return snap.exists && snap.data ? ({ id: categoryId, ...snap.data } as CatalogRawRecord) : null;
    },
  };

  const catalogSubscriptionAdapter: CatalogSubscriptionAdapter = {
    subscribeComplejoDoc(complexId, onData) {
      listenersOpened += 1;
      const entry: ListenerEntry = {
        colName: 'complejos',
        wheres: [],
        orderBys: [],
        isDoc: true,
        docPath: `complejos/${complexId}`,
        onNext: onData,
        active: true,
      };
      listeners.add(entry);
      const existing = store.get(`complejos/${complexId}`);
      if (existing) docsRead += 1;
      queueMicrotask(() => {
        if (entry.active) {
          onData({ exists: Boolean(existing), id: complexId, data: existing ? cloneVal(existing) : null });
        }
      });
      return () => {
        if (entry.active) {
          entry.active = false;
          listenersClosed += 1;
          listeners.delete(entry);
        }
      };
    },
    subscribeProducts(complexId, onDocs) {
      listenersOpened += 1;
      const entry: ListenerEntry = {
        colName: 'products',
        wheres: [{ _kind: 'where', field: 'complexId', op: '==', value: complexId }],
        orderBys: [],
        onNext: (snap) => onDocs(snap.docs.map((d: any) => ({ id: d.id, ...d.data() }))),
        active: true,
      };
      listeners.add(entry);
      const initial = evaluateQuery({ colName: 'products', wheres: entry.wheres, orderBys: [] });
      docsRead += initial.docs.length;
      queueMicrotask(() => {
        if (entry.active) onDocs(initial.docs.map((d) => ({ id: d.id, ...d.data() })));
      });
      return () => {
        if (entry.active) {
          entry.active = false;
          listenersClosed += 1;
          listeners.delete(entry);
        }
      };
    },
    subscribeCategoriesByType(complexId, catalogType, onDocs) {
      listenersOpened += 1;
      const wheres = [
        { _kind: 'where', field: 'complexId', op: '==', value: complexId },
        { _kind: 'where', field: 'catalogType', op: '==', value: catalogType },
      ];
      const entry: ListenerEntry = {
        colName: 'categories',
        wheres,
        orderBys: [],
        onNext: (snap) => onDocs(snap.docs.map((d: any) => ({ id: d.id, ...d.data() }))),
        active: true,
      };
      listeners.add(entry);
      const initial = evaluateQuery({ colName: 'categories', wheres, orderBys: [] });
      docsRead += initial.docs.length;
      queueMicrotask(() => {
        if (entry.active) onDocs(initial.docs.map((d) => ({ id: d.id, ...d.data() })));
      });
      return () => {
        if (entry.active) {
          entry.active = false;
          listenersClosed += 1;
          listeners.delete(entry);
        }
      };
    },
    async getComplexCounterDoc(complexId) {
      return readPointDoc('complex_counters', complexId);
    },
    getCurrentAuthUid: () => authUid,
  };

  const catalogMutationAdapter: CatalogMutationAdapter = {
    queryAdapter: catalogQueryAdapter,
    getCurrentAuthUid: () => authUid,
    serverTimestamp: () => ({ __op: 'serverTimestamp' }),
    generateId: (prefix) => `${prefix}_${seq++}`,
    setComplejoMerge: async (complexId, payload) => {
      setStoredDoc('complejos', complexId, payload, true);
      emitCollectionSnapshots('complejos');
    },
    updateComplejoFields: async (complexId, patch) => {
      updateStoredDoc('complejos', complexId, patch);
      emitCollectionSnapshots('complejos');
    },
    fetchProductDoc: async (productId) => {
      const snap = readPointDoc('products', productId);
      return snap.exists && snap.data ? ({ id: productId, ...snap.data } as CatalogRawRecord) : null;
    },
    setProductDocMerge: async (productId, payload) => {
      setStoredDoc('products', productId, payload, true);
      emitCollectionSnapshots('products');
    },
    setProductDoc: async (productId, payload) => {
      setStoredDoc('products', productId, payload, false);
      emitCollectionSnapshots('products');
    },
    updateProductFields: async (productId, patch) => {
      updateStoredDoc('products', productId, patch);
      emitCollectionSnapshots('products');
    },
    deleteProductDoc: async (productId) => {
      deleteStoredDoc('products', productId);
      emitCollectionSnapshots('products');
    },
    fetchCategoryDoc: async (categoryId) => {
      const snap = readPointDoc('categories', categoryId);
      return snap.exists && snap.data ? ({ id: categoryId, ...snap.data } as CatalogRawRecord) : null;
    },
    setCategoryDocMerge: async (categoryId, payload) => {
      setStoredDoc('categories', categoryId, payload, true);
      emitCollectionSnapshots('categories');
    },
    updateCategoryFields: async (categoryId, patch) => {
      updateStoredDoc('categories', categoryId, patch);
      emitCollectionSnapshots('categories');
    },
    deleteCategoryDoc: async (categoryId) => {
      deleteStoredDoc('categories', categoryId);
      emitCollectionSnapshots('categories');
    },
    setComplexCounterMerge: async (complexId, payload) => {
      setStoredDoc('complex_counters', complexId, payload, true);
    },
    commitDefaultExpenseCategoriesBatch: async ({ entries, counterPayload, complexId }) => {
      for (const e of entries) {
        setStoredDoc('categories', e.id, e.payload, true);
      }
      setStoredDoc('complex_counters', complexId, counterPayload, true);
      emitCollectionSnapshots('categories');
    },
    cascadeRenameExpenseCategoryItems: async ({ complexId, categoryId, previousName, newName }) => {
      const updatedIds: string[] = [];
      for (const [k, raw] of Array.from(store.entries())) {
        if (!k.startsWith('products/')) continue;
        if (String(raw.complexId ?? '') !== complexId) continue;
        if (raw.catalogType !== 'expense' && !raw.isExpense) continue;
        const pid = k.slice('products/'.length);
        const matchesCat =
          (categoryId && String(raw.categoryId ?? '') === categoryId) ||
          (previousName &&
            (String(raw.categoryId ?? '').trim().toLowerCase() === previousName.trim().toLowerCase() ||
              String(raw.categoryName ?? '').trim().toLowerCase() === previousName.trim().toLowerCase() ||
              String(raw.category ?? '').trim().toLowerCase() === previousName.trim().toLowerCase()));
        if (matchesCat) {
          updateStoredDoc('products', pid, { categoryId: newName, categoryName: newName });
          updatedIds.push(pid);
        }
      }
      if (updatedIds.length > 0) emitCollectionSnapshots('products');
      return updatedIds;
    },
    checkProductHasHistoricalSales: async ({ complexId, productId }) => {
      queriesExecuted += 1;
      for (const [k, raw] of store.entries()) {
        if (!k.startsWith('inventory_movements/')) continue;
        if (String(raw.complexId ?? '') !== complexId) continue;
        if (String(raw.productId ?? '') !== productId) continue;
        const t = String(raw.type ?? '').toLowerCase();
        if (t === 'sale' || t === 'pos_sale') {
          docsRead += 1;
          return true;
        }
      }
      return false;
    },
    appendInventoryMovement: async (payload) => {
      const id = `inv_mov_${seq++}`;
      setStoredDoc('inventory_movements', id, payload, false);
    },
    fetchComplexTimeZone: async (cId) => getComplexTz(cId),
    getNowParts: (tz) => ({ ymd: getTodayYmdInTimeZone(tz, serverNowMs), hhmm: '15:00' }),
  };

  const catalogHub = createCatalogSubscriptionHub(() => catalogSubscriptionAdapter);

  const runTransactionImpl = async <T>(fn: (tx: any) => Promise<T>): Promise<T> => {
    txExecuted += 1;
    const staged = new Map<string, Record<string, any> | null>();
    const txCtx = {
      getDoc: async (colName: string, docId: string) => {
        const key = `${colName}/${docId}`;
        if (staged.has(key)) {
          const v = staged.get(key);
          return v ? { exists: true, id: docId, data: cloneVal(v) } : { exists: false, id: docId, data: null };
        }
        return readPointDoc(colName, docId);
      },
      setDoc: (colName: string, docId: string, data: Record<string, any>, options?: { merge?: boolean }) => {
        const key = `${colName}/${docId}`;
        const prev = staged.has(key) ? staged.get(key) ?? undefined : store.get(key);
        const next = options?.merge && prev ? applyFieldOps(prev, data) : applyFieldOps(undefined, data);
        next.id = docId;
        staged.set(key, next);
      },
      setNewDoc: (colName: string, data: Record<string, any>) => {
        const id = `tx_doc_${seq++}`;
        const key = `${colName}/${id}`;
        const next = applyFieldOps(undefined, data);
        next.id = id;
        staged.set(key, next);
        return id;
      },
      updateDoc: (colName: string, docId: string, patch: Record<string, any>) => {
        const key = `${colName}/${docId}`;
        const prev = staged.has(key) ? staged.get(key) ?? undefined : store.get(key);
        if (!prev) throw Object.assign(new Error(`Missing tx doc ${key}`), { code: 'not-found' });
        const next = applyFieldOps(prev, patch);
        next.id = docId;
        staged.set(key, next);
      },
      deleteDoc: (colName: string, docId: string) => {
        staged.set(`${colName}/${docId}`, null);
      },
    };
    const result = await fn(txCtx);
    const touchedCollections = new Set<string>();
    for (const [k, val] of staged.entries()) {
      const colName = k.split('/')[0];
      touchedCollections.add(colName);
      if (val === null) {
        store.delete(k);
      } else {
        store.set(k, val);
      }
      writesExecuted += 1;
    }
    for (const colName of touchedCollections) {
      if (colName === 'bookings' || colName === 'complejos' || colName === 'products' || colName === 'categories') {
        emitCollectionSnapshots(colName);
      }
    }
    return result;
  };

  const bookingQueryAdapter: BookingQueryAdapter = {
    ...(sharedFirestoreFns as any),
  };

  const financeQueryAdapter: FinanceQueryAdapter = {
    ...(sharedFirestoreFns as any),
  };

  const bookingMutationAdapter: BookingMutationAdapter = {
    queryAdapter: bookingQueryAdapter,
    generateNewBookingId: () => `bk_gen_${seq++}`,
    getCurrentAuthUid: () => authUid,
    runTransaction: runTransactionImpl,
    fetchDoc: async (colName, docId) => readPointDoc(colName, docId),
    setDoc: async (colName, docId, data, options) => {
      setStoredDoc(colName, docId, data, Boolean(options?.merge));
      if (colName === 'bookings') emitCollectionSnapshots('bookings');
    },
    updateDoc: async (colName, docId, patch) => {
      updateStoredDoc(colName, docId, patch);
      if (colName === 'bookings') emitCollectionSnapshots('bookings');
    },
    queryWhereLimit: async (colName, filters, limitCount) => {
      queriesExecuted += 1;
      const wheres = filters.map(([field, value]) => ({ _kind: 'where', field, op: '==', value }));
      const res = evaluateQuery({ colName, wheres, orderBys: [], limitCount });
      docsRead += res.docs.length;
      return res.docs.map((d) => ({ id: d.id, data: d.data() }));
    },
    releaseLockFieldOrRemoveBooking: async (lockKey, bookingId) => {
      const existing = store.get(`booking_locks/${lockKey}`);
      if (!existing) return;
      const bMap = { ...(existing.bookings || {}) };
      if (bMap[bookingId]) {
        delete bMap[bookingId];
        updateStoredDoc('booking_locks', lockKey, { bookings: bMap, updatedAt: FakeTimestamp.fromMillis(serverNowMs) });
      }
    },
    commitDeleteBookingBatches: async ({ dependencyDeletes, bookingId, userDebtUpdate }) => {
      for (const dep of dependencyDeletes) {
        deleteStoredDoc(dep.collectionName, dep.id);
      }
      if (userDebtUpdate) {
        updateStoredDoc('users', userDebtUpdate.userId, {
          debt: userDebtUpdate.nextDebt,
          updatedAt: FakeTimestamp.fromMillis(serverNowMs),
        });
      }
      deleteStoredDoc('bookings', bookingId);
      emitCollectionSnapshots('bookings');
    },
    fetchComplexDocData: async (complexId) => {
      const snap = readPointDoc('complejos', complexId);
      return snap.exists ? snap.data : null;
    },
    getCachedComplexDoc: (complexId) => {
      const cached = catalogHub.subscribeToComplejoDoc.getCached(complexId);
      if (cached) return cached;
      const raw = store.get(`complejos/${complexId}`);
      return raw ? { exists: true, id: complexId, data: cloneVal(raw) } : undefined;
    },
    getCachedFullComplexBookings: () => null,
    fetchClientByIdForSync: async ({ complexId, clientId, allowHidden, forceRefresh }) => {
      const res = await fetchClientById({
        complexId,
        clientId,
        allowHidden,
        forceRefresh,
        adapter: clientQueryAdapter,
      });
      return { found: res.found, client: res.client };
    },
    findClientByPhoneForSync: async ({ complexId, phone, includeHidden }) => {
      const res = await findClientByPhone({
        complexId,
        phone,
        includeHidden,
        adapter: clientQueryAdapter,
      });
      return { found: res.found, client: res.client };
    },
    checkUserDocAccessible: async (complexId, userId) => {
      const res = await fetchClientById({
        complexId,
        clientId: userId,
        allowHidden: true,
        adapter: clientQueryAdapter,
      });
      return res.found;
    },
    timestampFromMillis: (ms) => FakeTimestamp.fromMillis(ms),
    serverTimestamp: () => ({ __op: 'serverTimestamp' }),
    arrayUnion: (...values) => ({ __op: 'arrayUnion', values }),
    arrayRemove: (...values) => ({ __op: 'arrayRemove', values }),
    cleanDocument: <T extends Record<string, any>>(obj: T): T => {
      const out: Record<string, any> = {};
      for (const [k, v] of Object.entries(obj)) {
        if (v !== undefined) out[k] = v;
      }
      return out as T;
    },
    handlePermissionDeniedWrite: (err) => {
      throw err;
    },
  };

  const financeMutationAdapter: FinanceMutationAdapter = {
    runTransaction: runTransactionImpl,
    fetchDoc: async (colName, docId) => readPointDoc(colName, docId),
    setDoc: async (colName, docId, data, options) => {
      setStoredDoc(colName, docId, data, Boolean(options?.merge));
      if (colName === 'bookings' || colName === 'products') emitCollectionSnapshots(colName);
    },
    updateDoc: async (colName, docId, patch) => {
      updateStoredDoc(colName, docId, patch);
      if (colName === 'bookings' || colName === 'products') emitCollectionSnapshots(colName);
    },
    deleteDoc: async (colName, docId) => {
      deleteStoredDoc(colName, docId);
      if (colName === 'bookings' || colName === 'products') emitCollectionSnapshots(colName);
    },
    queryWhere: async (colName, filters, limitCount) => {
      queriesExecuted += 1;
      const wheres = filters.map(([field, value]) => ({ _kind: 'where', field, op: '==', value }));
      const res = evaluateQuery({ colName, wheres, orderBys: [], limitCount });
      docsRead += res.docs.length;
      return res.docs.map((d) => ({ id: d.id, data: d.data() }));
    },
    deleteDocsBatch: async (items) => {
      for (const item of items) {
        deleteStoredDoc(item.collectionName, item.id);
      }
    },
    serverTimestamp: () => ({ __op: 'serverTimestamp' }),
    increment: (value) => ({ __op: 'increment', value }),
    arrayUnion: (...values) => ({ __op: 'arrayUnion', values }),
    arrayRemove: (...values) => ({ __op: 'arrayRemove', values }),
    cleanDocument: <T extends Record<string, any>>(obj: T): T => {
      const out: Record<string, any> = {};
      for (const [k, v] of Object.entries(obj)) {
        if (v !== undefined) out[k] = v;
      }
      return out as T;
    },
    getCurrentAuthUid: () => authUid,
    fetchComplexTimeZone: async (cId) => getComplexTz(cId),
    getCachedComplexData: (cId) => store.get(`complejos/${cId}`) ?? null,
    checkUserDocAccessible: async (complexId, userId) => {
      const res = await fetchClientById({
        complexId,
        clientId: userId,
        allowHidden: true,
        adapter: clientQueryAdapter,
      });
      return res.found;
    },
    permanentlyDeleteBooking: async (bookingId) =>
      permanentlyDeleteBookingWithAdapter(bookingId, bookingMutationAdapter),
    handlePermissionDeniedWrite: (err) => {
      throw err;
    },
  };

  return {
    store,
    setAuthUid: (uid) => {
      authUid = uid;
    },
    setServerNowMs: (ms) => {
      serverNowMs = ms;
    },
    getServerNowMs: () => serverNowMs,
    seed: (colName, id, data) => {
      store.set(`${colName}/${id}`, cloneVal({ ...data, id }));
    },
    getRaw: (colName, id) => {
      const raw = store.get(`${colName}/${id}`);
      return raw ? cloneVal(raw) : null;
    },
    listCollection: (colName) => {
      const out: Array<Record<string, any> & { id: string }> = [];
      for (const [k, raw] of store.entries()) {
        if (!k.startsWith(`${colName}/`)) continue;
        const id = k.slice(colName.length + 1);
        if (!id.includes('/')) out.push(cloneVal({ ...raw, id }));
      }
      return out;
    },
    snapMetrics: () => ({
      docsRead,
      pointReads,
      queriesExecuted,
      listenersOpened,
      listenersClosed,
      activeListeners: listenersOpened - listenersClosed,
      writesExecuted,
      txExecuted,
    }),
    emitCollectionSnapshots,
    clientQueryAdapter,
    clientMutationAdapter,
    catalogQueryAdapter,
    catalogSubscriptionAdapter,
    catalogMutationAdapter,
    bookingQueryAdapter,
    bookingMutationAdapter,
    financeQueryAdapter,
    financeMutationAdapter,
    catalogHub,
  };
}

function seedStandardComplexes(env: InstrumentedEnv) {
  const courtsA = [
    { id: 'c1', name: 'Cancha 1', price: 20000, price_per_hour: 20000, status: 'available' },
    { id: 'c2', name: 'Cancha 2', price: 20000, price_per_hour: 20000, status: 'available' },
    {
      id: 'c_combo',
      name: 'Cancha Doble (1+2)',
      price: 38000,
      price_per_hour: 38000,
      status: 'available',
      blockedCourts: ['c1', 'c2'],
    },
  ];
  const courtsB = [
    { id: 'cb1', name: 'Pista B1', price: 25000, price_per_hour: 25000, status: 'available' },
  ];
  env.seed('complejos', 'comp_a', {
    id: 'comp_a',
    name: 'Club Norte',
    clientStatus: 'active',
    ownerUid: 'uid_owner_a',
    timeZone: 'America/Argentina/Buenos_Aires',
    openTime: '08:00',
    closeTime: '23:00',
    hours: DEFAULT_WEEKLY_HOURS,
    courts: courtsA,
    inventoryCategories: ['Bebidas', 'Kiosco'],
  });
  env.seed('complejos', 'comp_b', {
    id: 'comp_b',
    name: 'Club Sur',
    clientStatus: 'active',
    ownerUid: 'uid_owner_b',
    timeZone: 'America/Argentina/Buenos_Aires',
    openTime: '09:00',
    closeTime: '23:00',
    hours: DEFAULT_WEEKLY_HOURS,
    courts: courtsB,
    inventoryCategories: ['Bebidas'],
  });
}

test('BLOQUE 5 FASE B — Sesiones, cambio de UID, concurrencia C1 y cierre total de caches/listeners', async () => {
  resetAllStores();
  const env = createInstrumentedFirestoreEnvironment();
  seedStandardComplexes(env);
  env.seed('users', 'cli_a1', { complexId: 'comp_a', name: 'Sofía A', phone: '1155551111', debt: 0 });
  env.seed('users', 'cli_b1', { complexId: 'comp_b', name: 'Marcos B', phone: '1155552222', debt: 0 });
  env.seed('bookings', 'bk_a1', {
    complexId: 'comp_a',
    courtId: 'c1',
    courtName: 'Cancha 1',
    date: '2026-12-01',
    startTime: '18:00',
    endTime: '19:00',
    price: 20000,
    deposit: 0,
    status: 'confirmado',
    payment_status: 'pending',
    userId: 'cli_a1',
    userName: 'Sofía A',
    userPhone: '1155551111',
  });

  // Login UID A
  const loginA = syncAuthenticatedSessionUid('uid_owner_a');
  assert.equal(loginA.currentUid, 'uid_owner_a');
  const genA = getSessionGeneration();

  const unsubRangeA = subscribeToBookingsInDateRange(
    'comp_a',
    '2026-11-30',
    '2026-12-06',
    () => {},
    { adapter: env.bookingQueryAdapter }
  );
  const unsubCourtsA = env.catalogHub.subscribeToCourts('comp_a', () => {});
  await fetchFullComplexClients({ complexId: 'comp_a', adapter: env.clientQueryAdapter });

  // C1: Disparar promesa lenta en sesión A, cambiar a UID B antes de resolver
  let releaseSlowFetch!: () => void;
  const slowFetchGate = new Promise<void>((resolve) => {
    releaseSlowFetch = resolve;
  });
  const slowClientAdapter: ClientQueryAdapter = {
    ...env.clientQueryAdapter,
    async fetchById(clientId) {
      await slowFetchGate;
      return env.clientQueryAdapter.fetchById(clientId);
    },
  };

  const latePromise = fetchClientById({
    complexId: 'comp_a',
    clientId: 'cli_a1',
    forceRefresh: true,
    adapter: slowClientAdapter,
  }).catch((e) => e);

  // Switch UID A -> UID B (limpia caches, listeners registrados y avanza generación)
  const switchRes = syncAuthenticatedSessionUid('uid_owner_b');
  assert.equal(switchRes.resetPerformed, true);
  assert.ok(switchRes.generation > genA);
  env.setAuthUid('uid_owner_b');
  env.catalogHub.clear();
  unsubRangeA();
  unsubCourtsA();

  // Liberar fetch tardío de UID A
  releaseSlowFetch();
  await latePromise;

  // Caché de sesión B no debe contener entidades de comp_a ni entradas de UID A
  assert.equal(getCachedClientById('comp_a', 'cli_a1'), null);
  assert.equal(getCachedBookingsCoveringRange('comp_a', '2026-11-30', '2026-12-06').coverage.isComplete, false);
  assert.equal(env.snapMetrics().activeListeners, 0);

  // C1 logout limpia UID y generación nuevamente
  const logoutGen = resetClientSessionState('logout');
  assert.ok(logoutGen > switchRes.generation);
  assert.equal(sharedEntityStore.getStats().totalEntities, 0);
  assert.equal(sharedQueryPageStore.getStats().totalQueries, 0);

  // Verificar estatus comercial de complejo (trial vigente vs expirado vs paused)
  const now = Date.UTC(2026, 11, 1, 15, 0, 0);
  assert.equal(isComplexCommerciallyAuthorized({ clientStatus: 'active' }, now, 'production'), true);
  assert.equal(isComplexCommerciallyAuthorized({ clientStatus: 'paused' }, now, 'production'), false);
  assert.equal(
    isComplexCommerciallyAuthorized({ clientStatus: 'trial', trialEndsAt: FakeTimestamp.fromMillis(now + 60_000) }, now, 'production'),
    true
  );
  assert.equal(
    isComplexCommerciallyAuthorized({ clientStatus: 'trial', trialEndsAt: FakeTimestamp.fromMillis(now - 1) }, now, 'production'),
    false
  );

  // Verificar estáticamente en FirebaseContext rechazo a complejo no autorizado + limpieza de activeComplexId
  const fbCtxSrc = fs.readFileSync(path.join(ROOT_DIR, 'src', 'components', 'FirebaseContext.tsx'), 'utf8');
  assert.match(fbCtxSrc, /authorizedComplexes\.some\(c => c\.complexId === newId\)/);
  assert.match(fbCtxSrc, /syncAuthenticatedSessionUid\(nextUid\)/);
});

test('BLOQUE 5 FASE C — Aislamiento multi-tenant estricto en /users y endurecimiento de firestore.rules', async () => {
  resetAllStores();
  const env = createInstrumentedFirestoreEnvironment();
  seedStandardComplexes(env);
  syncAuthenticatedSessionUid('uid_owner_a');

  // Documentos maliciosos / legacy en Firestore
  env.seed('users', 'cli_orphan_no_cid', {
    name: 'Huérfano Sin Complejo',
    phone: '1122003344',
    associatedComplexIds: ['comp_a'],
  });
  env.seed('users', 'cli_foreign_b_with_assoc', {
    name: 'Ajeno Con Assoc',
    phone: '1144559999',
    complexId: 'comp_b',
    associatedComplexIds: ['comp_a'],
    hiddenForComplexIds: ['comp_a'],
    debt: 9000,
  });

  // 1. Alta del mismo teléfono en comp_a crea ficha independiente de comp_b
  const cliAId = await persistClientRegistrationWithAdapter(
    'comp_a',
    { name: 'Pepe A', phone: '1144556677', email: 'pepe@cluba.test' },
    env.clientMutationAdapter
  );
  const cliBId = await persistClientRegistrationWithAdapter(
    'comp_b',
    { name: 'Juan B', phone: '1144556677', email: 'juan@clubb.test' },
    env.clientMutationAdapter
  );
  assert.notEqual(cliAId, cliBId);
  assert.equal(env.getRaw('users', cliAId)?.associatedComplexIds, undefined);
  assert.equal(env.getRaw('users', cliBId)?.associatedComplexIds, undefined);

  // 2. Edición y ocultamiento en comp_a no alteran comp_b ni cli_foreign_b_with_assoc
  await saveClientWithAdapter(
    'comp_a',
    { id: cliAId, name: 'Pepe A Editado', phone: '1144556677', notes: 'VIP Club A' },
    env.clientMutationAdapter
  );
  assert.equal(env.getRaw('users', cliAId)?.name, 'Pepe A Editado');
  assert.equal(env.getRaw('users', cliBId)?.name, 'Juan B');
  assert.equal(env.getRaw('users', cliBId)?.notes, '');

  // 3. fetchClientById & findClientByPhone rechazan huérfanos y documentos ajenos aunque tengan associatedComplexIds
  const resOrphan = await fetchClientById({
    complexId: 'comp_a',
    clientId: 'cli_orphan_no_cid',
    adapter: env.clientQueryAdapter,
  });
  assert.equal(resOrphan.found, false);
  assert.equal(resOrphan.accessDeniedByTenant, true);

  const resForeign = await fetchClientById({
    complexId: 'comp_a',
    clientId: 'cli_foreign_b_with_assoc',
    adapter: env.clientQueryAdapter,
  });
  assert.equal(resForeign.found, false);
  assert.equal(resForeign.accessDeniedByTenant, true);

  const phoneLookupA = await findClientByPhone({
    complexId: 'comp_a',
    phone: '1144556677',
    adapter: env.clientQueryAdapter,
  });
  assert.equal(phoneLookupA.found, true);
  assert.equal(phoneLookupA.client?.id, cliAId);

  // 4. buildUserReactivationPatch rechaza docs sin complexId o ajenos
  assert.equal(
    buildUserReactivationPatch(env.getRaw('users', 'cli_orphan_no_cid')!, 'comp_a', {
      arrayUnion: env.clientMutationAdapter.arrayUnion,
      arrayRemove: env.clientMutationAdapter.arrayRemove,
    }),
    null
  );
  assert.equal(
    buildUserReactivationPatch(env.getRaw('users', 'cli_foreign_b_with_assoc')!, 'comp_a', {
      arrayUnion: env.clientMutationAdapter.arrayUnion,
      arrayRemove: env.clientMutationAdapter.arrayRemove,
    }),
    null
  );

  // 5. deleteClientNonDestructiveWithAdapter bloquea doc ajeno y oculta doc propio de comp_a, luego reactiva al registrar de nuevo
  await assert.rejects(
    () =>
      deleteClientNonDestructiveWithAdapter('cli_foreign_b_with_assoc', 'comp_a', {
        queryAdapter: env.clientQueryAdapter,
        updateClientFields: async (id, patch) => env.clientMutationAdapter.updateClientFields(id, patch),
        arrayUnion: env.clientMutationAdapter.arrayUnion,
        arrayRemove: env.clientMutationAdapter.arrayRemove,
      }),
    (err: any) => err instanceof ClientQueryError && err.code === 'permission-denied'
  );

  await deleteClientNonDestructiveWithAdapter(cliAId, 'comp_a', {
    queryAdapter: env.clientQueryAdapter,
    updateClientFields: async (id, patch) => env.clientMutationAdapter.updateClientFields(id, patch),
    arrayUnion: env.clientMutationAdapter.arrayUnion,
    arrayRemove: env.clientMutationAdapter.arrayRemove,
  });
  assert.ok(env.getRaw('users', cliAId)?.hiddenForComplexIds?.includes('comp_a'));

  const pageVisibleAfterHide = await fetchClientsPage({
    complexId: 'comp_a',
    pageSize: 10,
    includeHidden: false,
    forceRefresh: true,
    adapter: env.clientQueryAdapter,
  });
  assert.equal(pageVisibleAfterHide.items.some((u) => u.id === cliAId), false);

  // Reactivación al re-registrar por teléfono en comp_a
  const reactivatedId = await persistClientRegistrationWithAdapter(
    'comp_a',
    { name: 'Pepe A Reactivado', phone: '1144556677' },
    env.clientMutationAdapter
  );
  assert.equal(reactivatedId, cliAId);
  assert.equal(env.getRaw('users', cliAId)?.hiddenForComplexIds?.includes('comp_a') ?? false, false);

  // 6. Verificación estática de firestore.rules tras corrección del Bloque 5:
  // No debe contener bypass cross-tenant vía associatedComplexIds / hiddenForComplexIds en canAccessUserDoc
  const rulesSrc = fs.readFileSync(path.join(ROOT_DIR, 'firestore.rules'), 'utf8');
  assert.equal(/associatedComplexIds/.test(rulesSrc), false);
  assert.equal(/hiddenForComplexIds/.test(rulesSrc), false);
  assert.match(rulesSrc, /function canAccessUserDoc\(data\)\s*\{\s*let cId = getUserDocComplexId\(data\);\s*return cId != null && hasComplexAccess\(cId\);\s*\}/);
});

test('BLOQUE 5 FASE D — Reservas, exclusión mutua de canchas, paginación e invalidación selectiva', async () => {
  resetAllStores();
  const env = createInstrumentedFirestoreEnvironment(Date.UTC(2026, 11, 2, 12, 0, 0));
  seedStandardComplexes(env);
  syncAuthenticatedSessionUid('uid_owner_a');

  const cliId = await persistClientRegistrationWithAdapter(
    'comp_a',
    { name: 'Lucas Jugador', phone: '1166667777' },
    env.clientMutationAdapter
  );

  // 1. Crear reserva en Cancha 1 (18:00-19:00) con seña $5.000 de $20.000
  const bk1Id = await createBookingWithAdapter(
    {
      complexId: 'comp_a',
      courtId: 'c1',
      courtName: 'Cancha 1',
      date: '2026-12-03',
      startTime: '18:00',
      endTime: '19:00',
      price: 20000,
      deposit: 5000,
      paymentStatus: 'seña',
      status: 'confirmado',
      userId: cliId,
      userName: 'Lucas Jugador',
      userPhone: '1166667777',
      payments: [{ amount: 5000, paymentMethod: 'efectivo' }],
    },
    env.bookingMutationAdapter
  );

  const bk1 = env.getRaw('bookings', bk1Id);
  assert.equal(bk1?.amount_paid, 5000);
  const opBk1 = env.getRaw('operations', `${bk1Id}-booking`);
  assert.equal(opBk1?.contractualAmount, 20000);
  assert.equal(opBk1?.totalCollected, 5000);
  assert.equal(opBk1?.amountPending, 15000);

  // 2. Intento de reserva superpuesta en cancha combinada (c_combo solapa con c1) debe fallar
  await assert.rejects(
    () =>
      createBookingWithAdapter(
        {
          complexId: 'comp_a',
          courtId: 'c_combo',
          courtName: 'Cancha Doble (1+2)',
          date: '2026-12-03',
          startTime: '18:30',
          endTime: '19:30',
          price: 38000,
          deposit: 0,
          status: 'confirmado',
          userName: 'Choque Horario',
          userPhone: '1177778888',
        },
        env.bookingMutationAdapter
      ),
    /ocupada|reservada|solapa/i
  );

  // 3. Reserva adyacente no superpuesta (19:00-20:00) en Cancha 1 debe permitirse
  const bk2Id = await createBookingWithAdapter(
    {
      complexId: 'comp_a',
      courtId: 'c1',
      courtName: 'Cancha 1',
      date: '2026-12-03',
      startTime: '19:00',
      endTime: '20:00',
      price: 20000,
      deposit: 0,
      status: 'confirmado',
      userId: cliId,
      userName: 'Lucas Jugador',
      userPhone: '1166667777',
    },
    env.bookingMutationAdapter
  );
  assert.ok(bk2Id);

  // 4. Sembrar múltiples reservas para probar paginación por secciones y fetchBookingsPage + dedupe in-flight
  for (let i = 1; i <= 14; i++) {
    const day = String(4 + i).padStart(2, '0');
    env.seed('bookings', `bk_fut_${i}`, {
      complexId: 'comp_a',
      courtId: 'c2',
      courtName: 'Cancha 2',
      date: `2026-12-${day}`,
      startTime: '20:00',
      endTime: '21:00',
      price: 20000,
      deposit: 0,
      status: 'confirmado',
      payment_status: 'pending',
      userId: cliId,
      userName: 'Lucas Jugador',
      userPhone: '1166667777',
    });
  }

  const schedule = normalizeComplexSchedule({
    timeZone: 'America/Argentina/Buenos_Aires',
    openTime: '08:00',
    closeTime: '23:00',
    hours: DEFAULT_WEEKLY_HOURS,
  });

  // Dedupe InFlightCoordinator: 3 llamadas idénticas simultáneas ejecutan 1 sola ronda Firestore
  const mBeforeDedupe = env.snapMetrics();
  const [p1, p2, p3] = await Promise.all([
    fetchBookingsPage({
      complexId: 'comp_a',
      startDate: '2026-12-01',
      endDate: '2026-12-30',
      pageSize: 6,
      direction: 'asc',
      adapter: env.bookingQueryAdapter,
    }),
    fetchBookingsPage({
      complexId: 'comp_a',
      startDate: '2026-12-01',
      endDate: '2026-12-30',
      pageSize: 6,
      direction: 'asc',
      adapter: env.bookingQueryAdapter,
    }),
    fetchBookingsPage({
      complexId: 'comp_a',
      startDate: '2026-12-01',
      endDate: '2026-12-30',
      pageSize: 6,
      direction: 'asc',
      adapter: env.bookingQueryAdapter,
    }),
  ]);
  const mAfterDedupe = env.snapMetrics();
  assert.equal(p1.items.length, 6);
  assert.equal(p2.items.length, 6);
  assert.equal(p3.items.length, 6);
  assert.equal(mAfterDedupe.queriesExecuted - mBeforeDedupe.queriesExecuted, 1, '1 page query (limit pageSize+1) deduplicada para 3 consumidores concurrentes');

  // Paginación completa sin duplicados ni huecos
  const allPagedIds: string[] = p1.items.map((m) => String(m.id));
  let cur = p1.nextCursor;
  while (cur) {
    const nextP = await fetchBookingsPage({
      complexId: 'comp_a',
      startDate: '2026-12-01',
      endDate: '2026-12-30',
      pageSize: 6,
      direction: 'asc',
      cursor: cur,
      adapter: env.bookingQueryAdapter,
    });
    nextP.items.forEach((m) => allPagedIds.push(String(m.id)));
    cur = nextP.nextCursor;
  }
  assert.equal(new Set(allPagedIds).size, allPagedIds.length);
  assert.equal(allPagedIds.length, 16);

  // Paginación por sección de Agenda ('proximos')
  await prefetchAgendaRecentWindow({
    complexId: 'comp_a',
    todayYmd: '2026-12-02',
    schedule,
    adapter: env.bookingQueryAdapter,
  });
  const secPage1 = await fetchAgendaSectionPage({
    complexId: 'comp_a',
    section: 'proximos',
    todayYmd: '2026-12-02',
    schedule,
    nowMs: env.getServerNowMs(),
    pageSize: 10,
    adapter: env.bookingQueryAdapter,
  });
  assert.equal(secPage1.items.length, 10);
  assert.equal(secPage1.hasMore, true);
  const secPage2 = await fetchAgendaSectionPage({
    complexId: 'comp_a',
    section: 'proximos',
    todayYmd: '2026-12-02',
    schedule,
    nowMs: env.getServerNowMs(),
    pageSize: 10,
    cursor: secPage1.nextCursor,
    adapter: env.bookingQueryAdapter,
  });
  assert.equal(secPage2.items.length, 6);
  assert.equal(secPage2.hasMore, false);

  // 5. Invalidación selectiva: editar nota de reserva (no financiera) NO debe invalidar ventana financiera ni pendingDebts
  const winStart = Date.UTC(2026, 11, 1, 0, 0, 0);
  const winEnd = Date.UTC(2026, 11, 31, 23, 59, 59);
  await fetchFinanceWindowData({
    complexId: 'comp_a',
    startMs: winStart,
    endMs: winEnd,
    includeBookings: false,
    adapter: env.financeQueryAdapter,
    bookingAdapter: env.bookingQueryAdapter,
  });
  await fetchFinancePendingDebts('comp_a', { adapter: env.financeQueryAdapter });

  await updateBookingWithAdapter(
    bk1Id,
    { notes: 'Trae pelotas nuevas' },
    env.bookingMutationAdapter
  );
  assert.equal(env.getRaw('bookings', bk1Id)?.notes, 'Trae pelotas nuevas');

  const beforeFinanceCacheRead = env.snapMetrics();
  const winHit = await fetchFinanceWindowData({
    complexId: 'comp_a',
    startMs: winStart,
    endMs: winEnd,
    includeBookings: false,
    adapter: env.financeQueryAdapter,
    bookingAdapter: env.bookingQueryAdapter,
  });
  const pendingHit = await fetchFinancePendingDebts('comp_a', { adapter: env.financeQueryAdapter });
  const afterFinanceCacheRead = env.snapMetrics();

  assert.equal(winHit.fromCache, true, 'Edición no financiera no debe invalidar caché de ventana financiera');
  assert.equal(pendingHit.fromCache, true, 'Edición no financiera no debe invalidar caché de pendingDebts');
  assert.equal(afterFinanceCacheRead.docsRead - beforeFinanceCacheRead.docsRead, 0);

  // 6. Edición financiera (cobro de saldo restante en reserva) SÍ actualiza operación, movimiento, deuda y cachés
  await registerBookingPaymentWithAdapter(
    {
      bookingId: bk1Id,
      complexId: 'comp_a',
      amount: 15000,
      paymentMethod: 'transfer',
      operatorId: 'uid_owner_a',
    },
    env.bookingMutationAdapter
  );
  assert.equal(env.getRaw('operations', `${bk1Id}-booking`)?.amountPending, 0);
  assert.equal(env.getRaw('operations', `${bk1Id}-booking`)?.paymentStatus, 'paid');

  // Métricas derivadas de jugador ignoran cancelados y complejos ajenos
  await updateBookingWithAdapter(bk2Id, { status: 'finalizado' }, env.bookingMutationAdapter);
  await syncUserMetricsWithBookingsWithAdapter(
    cliId,
    '1166667777',
    'comp_a',
    env.getRaw('users', cliId),
    env.bookingMutationAdapter
  );
  const cliAfterSync = env.getRaw('users', cliId);
  assert.ok((cliAfterSync?.totalBookings ?? 0) >= 1);
  assert.ok((cliAfterSync?.totalMatchesPlayed ?? 0) >= 1);
});

test('BLOQUE 5 FASE E — Catálogos, hub compartido de suscripciones, idempotencia rubros, cascada y FIFO', async () => {
  resetAllStores();
  const env = createInstrumentedFirestoreEnvironment();
  seedStandardComplexes(env);
  syncAuthenticatedSessionUid('uid_owner_a');

  // 1. Compartición de canal en createCatalogSubscriptionHub: 2 suscriptores courts + 1 venueProfile = 1 solo listener
  const mStartSub = env.snapMetrics();
  let lastCourts1: any[] = [];
  let lastCourts2: any[] = [];
  let lastProfile: any = null;
  const u1 = env.catalogHub.subscribeToCourts('comp_a', (c) => {
    lastCourts1 = c;
  });
  const u2 = env.catalogHub.subscribeToCourts('comp_a', (c) => {
    lastCourts2 = c;
  });
  const u3 = env.catalogHub.subscribeToVenueProfile('comp_a', (p) => {
    lastProfile = p;
  });
  await new Promise((r) => setTimeout(r, 10));
  const mAfterSub = env.snapMetrics();
  assert.equal(mAfterSub.listenersOpened - mStartSub.listenersOpened, 1);
  assert.equal(lastCourts1.length, 3);
  assert.equal(lastCourts2.length, 3);
  assert.equal(lastProfile?.name, 'Club Norte');
  u1();
  u2();
  u3();

  // 2. Aislamiento por complejo en fetchProductById / fetchCommercialProducts
  env.seed('products', 'prod_b_foreign', {
    complexId: 'comp_b',
    name: 'Pelota Ajena',
    price: 5000,
    stock: 10,
    category: 'Kiosco',
    status: 'activo',
    isExpense: false,
  });
  const foreignLookup = await fetchProductById({
    complexId: 'comp_a',
    productId: 'prod_b_foreign',
    adapter: env.catalogQueryAdapter,
  });
  assert.equal(foreignLookup.found, false);
  assert.equal(foreignLookup.accessDeniedByTenant, true);

  // 3. Seed idempotente de rubros de gastos por defecto
  const seeded1 = await seedDefaultExpenseCategoriesWithAdapter('comp_a', env.catalogMutationAdapter);
  const countAfterSeed1 = env.listCollection('categories').filter((c) => c.complexId === 'comp_a').length;
  const seeded2 = await seedDefaultExpenseCategoriesWithAdapter('comp_a', env.catalogMutationAdapter);
  const countAfterSeed2 = env.listCollection('categories').filter((c) => c.complexId === 'comp_a').length;
  assert.ok(seeded1.length > 0);
  assert.equal(countAfterSeed1, countAfterSeed2, 'Doble ejecución de seed de rubros no debe duplicar categorías');
  assert.equal(seeded2.length, seeded1.length);

  // 4. Alta de rubro + ítem de gasto y cascada al renombrar rubro
  const catId = await saveExpenseCategoryWithAdapter(
    'comp_a',
    { name: 'Limpieza Original', status: 'activo' },
    env.catalogMutationAdapter
  );
  const expItemId = await saveExpenseItemWithAdapter(
    'comp_a',
    { name: 'Lavandina', categoryId: catId, categoryName: 'Limpieza Original', price: 1500, status: 'activo' },
    env.catalogMutationAdapter
  );
  await saveExpenseCategoryWithAdapter(
    'comp_a',
    { id: catId, name: 'Higiene Renovada', oldName: 'Limpieza Original', status: 'activo' },
    env.catalogMutationAdapter
  );
  assert.equal(env.getRaw('products', expItemId)?.categoryName, 'Higiene Renovada');

  // 5. Stock & PEPS (FIFO): 2 compras con costos distintos -> venta POS -> anulación POS -> stock y lotes coherentes
  const prodId = await saveProductWithAdapter(
    'comp_a',
    { name: 'Agua 500ml', categoryId: 'Bebidas', price: 2000, purchasePrice: 800, stock: 0, status: 'activo' },
    env.catalogMutationAdapter
  );
  await registerMerchandisePurchaseWithAdapter(
    {
      complexId: 'comp_a',
      productId: prodId,
      quantity: 5,
      unitCost: 800,
      purchasePlace: 'Distribuidora Uno',
      payments: [{ amount: 4000, paymentMethod: 'cash' }],
      operatorId: 'uid_owner_a',
      idempotencyKey: 'buy_batch_1',
    },
    env.financeMutationAdapter
  );
  await registerMerchandisePurchaseWithAdapter(
    {
      complexId: 'comp_a',
      productId: prodId,
      quantity: 5,
      unitCost: 1000,
      purchasePlace: 'Distribuidora Dos',
      payments: [{ amount: 5000, paymentMethod: 'transfer' }],
      operatorId: 'uid_owner_a',
      idempotencyKey: 'buy_batch_2',
    },
    env.financeMutationAdapter
  );
  assert.equal(env.getRaw('products', prodId)?.stock, 10);

  // Venta de 7 unidades consume 5 del lote 1 ($800) y 2 del lote 2 ($1000) -> costo FIFO = 5*800 + 2*1000 = 6000
  const posTicket = await executePOSSaleWithAdapter(
    {
      complexId: 'comp_a',
      items: [{ productId: prodId, name: 'Agua 500ml', quantity: 7, unitPrice: 2000, subtotal: 14000 }],
      payments: [{ amount: 14000, method: 'efectivo' }],
      total: 14000,
      idempotencyKey: 'pos_sale_fifo_1',
    },
    env.financeMutationAdapter
  );
  const posOpDoc = env.listCollection('operations').find((o) => o.ticketCode === posTicket);
  assert.ok(posOpDoc?.id, 'La venta POS debe generar documento en operations');
  const posOpId = String(posOpDoc.id);
  const prodAfterSale = env.getRaw('products', prodId);
  assert.equal(prodAfterSale?.stock, 3);
  assert.equal(env.getRaw('operations', posOpId)?.items?.[0]?.totalCost, 6000);
  const activeBatchesAfterSale = (prodAfterSale?.batches || []).filter((b: any) => Number(b.quantity) > 0);
  assert.equal(activeBatchesAfterSale.length, 1);
  assert.equal(activeBatchesAfterSale[0].quantity, 3);
  assert.equal(activeBatchesAfterSale[0].unitCost, 1000);

  // Anular venta POS restaura stock (10) y emite devolución
  await cancelOperationWithSettlementWithAdapter(
    {
      complexId: 'comp_a',
      operationId: posOpId,
      policy: 'refund_deposit',
      refundPaymentMethod: 'cash',
      operatorId: 'uid_owner_a',
      notes: 'Devolución completa',
      idempotencyKey: 'cancel_pos_fifo_1',
    },
    env.financeMutationAdapter
  );
  assert.equal(env.getRaw('products', prodId)?.stock, 10);

  // Eliminar definitivamente registro POS anulado limpia operación y movimientos asociados
  await permanentlyDeleteFinancialRecordWithAdapter(
    { complexId: 'comp_a', operationId: posOpId },
    env.financeMutationAdapter
  );
  assert.equal(env.getRaw('operations', posOpId), null);
});

test('BLOQUE 5 FASE F — Finanzas: parciales, cuenta corriente, anulación, historial mixto y reconstrucción post-recarga', async () => {
  resetAllStores();
  const env = createInstrumentedFirestoreEnvironment(Date.UTC(2026, 11, 5, 16, 0, 0));
  seedStandardComplexes(env);
  syncAuthenticatedSessionUid('uid_owner_a');

  const cliId = await persistClientRegistrationWithAdapter(
    'comp_a',
    { name: 'Matías Fiado', phone: '1199990000' },
    env.clientMutationAdapter
  );
  await saveProductWithAdapter(
    'comp_a',
    { id: 'prod_beer', name: 'Cerveza', categoryId: 'Bebidas', price: 3000, purchasePrice: 1200, stock: 20, status: 'activo' },
    env.catalogMutationAdapter
  );

  // 1. Venta POS mixta: $2.000 efectivo + $10.000 fiado (total $12.000)
  const opTicket = await executePOSSaleWithAdapter(
    {
      complexId: 'comp_a',
      items: [{ productId: 'prod_beer', name: 'Cerveza', quantity: 4, unitPrice: 3000, subtotal: 12000 }],
      payments: [
        { amount: 2000, method: 'efectivo' },
        { amount: 10000, method: 'fiado' },
      ],
      total: 12000,
      userId: cliId,
      userName: 'Matías Fiado',
      userPhone: '1199990000',
      idempotencyKey: 'pos_cc_1',
    },
    env.financeMutationAdapter
  );
  const opDoc = env.listCollection('operations').find((o) => o.ticketCode === opTicket);
  assert.ok(opDoc?.id, 'Operación POS debe persistirse en operations');
  const opId = String(opDoc.id);

  assert.equal(env.getRaw('users', cliId)?.debt, 10000);
  const opAfterCreate = env.getRaw('operations', opId);
  assert.equal(opAfterCreate?.contractualAmount, 12000);
  assert.equal(opAfterCreate?.totalCollected, 2000);
  assert.equal(opAfterCreate?.amountPending, 10000);
  assert.equal(opAfterCreate?.paymentStatus, 'partial');

  // 2. Pago parcial por lotes ($3.000 efectivo + $2.000 transferencia = $5.000) preserva contractualAmount=$12.000
  await registerOperationPaymentsBatchWithAdapter(
    {
      complexId: 'comp_a',
      operationId: opId,
      operatorId: 'uid_owner_a',
      payments: [
        { amount: 3000, paymentMethod: 'cash', idempotencyKey: 'pay_b_1' },
        { amount: 2000, paymentMethod: 'transfer', idempotencyKey: 'pay_b_2' },
      ],
      idempotencyKey: 'pay_batch_op1',
    },
    env.financeMutationAdapter
  );

  const opAfterPartial = env.getRaw('operations', opId);
  assert.equal(opAfterPartial?.contractualAmount, 12000, 'contractualAmount no debe modificarse con abonos parciales');
  assert.equal(opAfterPartial?.totalCollected, 7000);
  assert.equal(opAfterPartial?.amountPending, 5000);
  assert.equal(opAfterPartial?.paymentStatus, 'partial');
  assert.equal(env.getRaw('users', cliId)?.debt, 5000);

  // Idempotencia: reintentar con la misma idempotencyKey no duplica movimientos ni reduce saldo dos veces
  await registerOperationPaymentsBatchWithAdapter(
    {
      complexId: 'comp_a',
      operationId: opId,
      operatorId: 'uid_owner_a',
      payments: [
        { amount: 3000, paymentMethod: 'cash', idempotencyKey: 'pay_b_1' },
        { amount: 2000, paymentMethod: 'transfer', idempotencyKey: 'pay_b_2' },
      ],
      idempotencyKey: 'pay_batch_op1',
    },
    env.financeMutationAdapter
  );
  assert.equal(env.getRaw('operations', opId)?.amountPending, 5000);

  // 3. Deuda histórica independiente + liquidación con registerHistoricalDebtPaymentWithAdapter
  await env.bookingMutationAdapter.updateDoc('users', cliId, { debt: 8000 }); // +3000 deuda histórica heredada
  await registerHistoricalDebtPaymentWithAdapter(
    {
      complexId: 'comp_a',
      userId: cliId,
      amount: 3000,
      paymentMethod: 'cash',
      operatorId: 'uid_owner_a',
      idempotencyKey: 'hist_debt_1',
    },
    env.financeMutationAdapter
  );
  assert.equal(env.getRaw('users', cliId)?.debt, 5000);

  // 4. Cancelación parcial de operación (devuelve $2.000, retiene $5.000, extingue los $5.000 de CC)
  await cancelOperationWithSettlementWithAdapter(
    {
      complexId: 'comp_a',
      operationId: opId,
      policy: 'partial_refund',
      refundAmount: 2000,
      refundPaymentMethod: 'cash',
      operatorId: 'uid_owner_a',
      notes: 'Acuerdo parcial',
      idempotencyKey: 'cancel_partial_1',
    },
    env.financeMutationAdapter
  );
  const opAfterCancel = env.getRaw('operations', opId);
  assert.equal(opAfterCancel?.amountPending, 0);
  assert.equal(opAfterCancel?.totalRefunded, 2000);
  assert.equal(opAfterCancel?.retainedAmount, 5000);
  assert.equal(env.getRaw('users', cliId)?.debt, 0);

  // 5. Paginación histórica mixta Timestamp + ISO string con 0 duplicados y reconstrucción post-reload
  const baseMs = Date.UTC(2026, 10, 1, 10, 0, 0);
  for (let i = 0; i < 12; i++) {
    const tsMs = baseMs + i * 3600_000;
    const isTs = i % 2 === 0;
    env.seed('financial_movements', `hist_mov_${i}`, {
      complexId: 'comp_a',
      type: 'income',
      amount: 1000 + i,
      paymentMethod: 'efectivo',
      category: 'Reserva',
      concept: `Ingreso ${i}`,
      effectiveDate: isTs ? FakeTimestamp.fromMillis(tsMs) : new Date(tsMs).toISOString(),
      createdAt: isTs ? FakeTimestamp.fromMillis(tsMs) : new Date(tsMs).toISOString(),
    });
  }

  // Simular recarga limpia de sesión
  resetClientSessionState('manual_reset');
  const seenMovIds: string[] = [];
  let histCursor = null;
  let pages = 0;
  do {
    const res = await fetchFinanceHistoryPage({
      complexId: 'comp_a',
      target: 'movements',
      beforeMs: Date.UTC(2026, 11, 30, 0, 0, 0),
      afterMs: baseMs - 60_000,
      pageSize: 5,
      cursor: histCursor,
      adapter: env.financeQueryAdapter,
    });
    pages += 1;
    res.items.forEach((m) => seenMovIds.push(String(m.id)));
    histCursor = res.nextCursor;
  } while (histCursor);

  assert.ok(pages >= 3);
  assert.equal(new Set(seenMovIds).size, seenMovIds.length, 'Paginación mixta Timestamp/ISO sin duplicados');
  assert.ok(seenMovIds.filter((id) => id.startsWith('hist_mov_')).length === 12);

  // Verificar que movimientos de comp_b no contaminan comp_a
  await executeManualFinanceTransactionWithAdapter(
    {
      complexId: 'comp_b',
      type: 'income',
      amount: 99999,
      category: 'Varios',
      concept: 'Ingreso Exclusivo B',
      paymentMethod: 'efectivo',
      operatorId: 'uid_owner_b',
    },
    env.financeMutationAdapter
  );
  const compAWin = await fetchFinanceWindowData({
    complexId: 'comp_a',
    startMs: Date.UTC(2026, 11, 5, 0, 0, 0),
    endMs: Date.UTC(2026, 11, 5, 23, 59, 59),
    includeBookings: false,
    adapter: env.financeQueryAdapter,
  });
  assert.equal(compAWin.financialMovements.some((m) => m.concept === 'Ingreso Exclusivo B'), false);
});

test('BLOQUE 5 FASES G & H — Flujo integrado Agenda <-> CRM/UserDetail <-> POS <-> Finanzas <-> Reportes + métricas instrumentadas', async () => {
  resetAllStores();
  const nowMs = Date.UTC(2026, 11, 3, 14, 0, 0);
  const env = createInstrumentedFirestoreEnvironment(nowMs);
  seedStandardComplexes(env);
  syncAuthenticatedSessionUid('uid_owner_a');

  const schedule = normalizeComplexSchedule({
    timeZone: 'America/Argentina/Buenos_Aires',
    openTime: '08:00',
    closeTime: '23:00',
    hours: DEFAULT_WEEKLY_HOURS,
  });

  // Dataset realista: 25 clientes, 30 reservas (semana + histórico), 10 operaciones, 15 movimientos, 6 productos
  for (let i = 1; i <= 25; i++) {
    env.seed('users', `u_${i}`, {
      complexId: 'comp_a',
      name: `Jugador ${i}`,
      phone: `115000${String(i).padStart(4, '0')}`,
      debt: i === 1 ? 5000 : 0,
    });
  }
  for (let i = 1; i <= 30; i++) {
    const day = String(((i - 1) % 7) + 1).padStart(2, '0');
    env.seed('bookings', `bk_int_${i}`, {
      complexId: 'comp_a',
      courtId: i % 2 === 0 ? 'c1' : 'c2',
      courtName: i % 2 === 0 ? 'Cancha 1' : 'Cancha 2',
      date: `2026-12-${day}`,
      startTime: '18:00',
      endTime: '19:00',
      price: 20000,
      deposit: 20000,
      amount_paid: 20000,
      status: 'confirmado',
      payment_status: 'paid',
      userId: `u_${((i - 1) % 25) + 1}`,
      userName: `Jugador ${((i - 1) % 25) + 1}`,
      userPhone: `115000${String(((i - 1) % 25) + 1).padStart(4, '0')}`,
    });
  }
  for (let i = 1; i <= 6; i++) {
    env.seed('products', `prd_${i}`, {
      complexId: 'comp_a',
      name: `Producto ${i}`,
      category: 'Bebidas',
      price: 2500,
      cost: 1000,
      stock: 50,
      status: 'activo',
      isExpense: false,
    });
  }

  // Paso 1: Agenda Calendario (semana) -> Agenda Lista (reutiliza caché de rango reciente) -> regreso Calendario (hit caché)
  const s0 = env.snapMetrics();
  await fetchBookingsInDateRange('comp_a', '2026-11-30', '2026-12-08', {
    adapter: env.bookingQueryAdapter,
  });
  const s1 = env.snapMetrics();
  await prefetchAgendaRecentWindow({
    complexId: 'comp_a',
    todayYmd: '2026-12-03',
    schedule,
    adapter: env.bookingQueryAdapter,
  });
  await fetchAgendaSectionPage({
    complexId: 'comp_a',
    section: 'proximos',
    todayYmd: '2026-12-03',
    schedule,
    nowMs,
    pageSize: 10,
    adapter: env.bookingQueryAdapter,
  });
  const s2 = env.snapMetrics();
  const calWarm = await fetchBookingsInDateRange('comp_a', '2026-11-30', '2026-12-08', {
    adapter: env.bookingQueryAdapter,
  });
  const s3 = env.snapMetrics();

  // Paso 2: CRM (`fetchFullComplexClients` + `fetchCrmComplexBookings`) -> UserDetailModal (`fetchUserDetailBookings` + `fetchPlayerCommercialFinanceData`)
  await fetchFullComplexClients({ complexId: 'comp_a', adapter: env.clientQueryAdapter });
  const crmBk = await fetchCrmComplexBookings({
    complexId: 'comp_a',
    adapter: env.bookingQueryAdapter,
  });
  const s4 = env.snapMetrics();

  const userDetailBk = await fetchUserDetailBookings({
    complexId: 'comp_a',
    adapter: env.bookingQueryAdapter,
  });
  const playerFin = await fetchPlayerCommercialFinanceData({
    complexId: 'comp_a',
    player: { id: 'u_1', name: 'Jugador 1', phone: '1150000001' },
    adapter: env.financeQueryAdapter,
    bookingAdapter: env.bookingQueryAdapter,
  });
  const s5 = env.snapMetrics();

  assert.equal(calWarm.fromCache, true);
  assert.equal(s3.docsRead - s2.docsRead, 0, 'Vuelta a Calendario debe leer 0 docs');
  assert.equal(crmBk.bookings.length, 30);
  assert.equal(userDetailBk.metrics.fromCache, true, 'UserDetailModal debe reutilizar caché FULL_COMPLEX abierta por CRM');
  assert.equal(userDetailBk.metrics.docsRead, 0);
  assert.ok(playerFin.queriesExecuted > 0);

  // Paso 3: POS Fiado -> Finanzas -> Reportes -> Cobro deuda -> Propagación
  const posFiadoTicket = await executePOSSaleWithAdapter(
    {
      complexId: 'comp_a',
      items: [{ productId: 'prd_1', name: 'Producto 1', quantity: 2, unitPrice: 2500, subtotal: 5000 }],
      payments: [{ amount: 5000, method: 'fiado' }],
      total: 5000,
      userId: 'u_1',
      userName: 'Jugador 1',
      userPhone: '1150000001',
      idempotencyKey: 'int_pos_fiado',
    },
    env.financeMutationAdapter
  );
  const posFiadoOp = env.listCollection('operations').find((o) => o.ticketCode === posFiadoTicket);
  assert.ok(posFiadoOp?.id);
  const posFiadoId = String(posFiadoOp.id);
  assert.equal(env.getRaw('users', 'u_1')?.debt, 10000);
  assert.equal(getCachedClientById('comp_a', 'u_1')?.debt, 10000, 'EntityStore debe reflejar nueva deuda en vivo');

  const winStart = Date.UTC(2026, 11, 1, 0, 0, 0);
  const winEnd = Date.UTC(2026, 11, 7, 23, 59, 59);
  const finWin = await fetchFinanceWindowData({
    complexId: 'comp_a',
    startMs: winStart,
    endMs: winEnd,
    adapter: env.financeQueryAdapter,
    bookingAdapter: env.bookingQueryAdapter,
  });
  const pending1 = await fetchFinancePendingDebts('comp_a', { adapter: env.financeQueryAdapter });
  assert.equal(pending1.operations.some((o) => o.id === posFiadoId), true);
  assert.ok(finWin.operations.some((o) => o.id === posFiadoId));

  // Reportes en la misma semana reutiliza ventana financiera cacheada y luego al reabrir reutiliza período completo con 0 lecturas
  const sBeforeReport = env.snapMetrics();
  const reportRes = await fetchReportPeriodData({
    complexId: 'comp_a',
    startDateStr: '2026-12-01',
    endDateStr: '2026-12-07',
    periodType: 'weekly',
    bookingAdapter: env.bookingQueryAdapter,
    financeAdapter: env.financeQueryAdapter,
  });
  const sAfterReport = env.snapMetrics();
  assert.equal(reportRes.bookings.length, 30);
  assert.equal(reportRes.metrics.fromCache, false);

  const sBeforeReportWarm = env.snapMetrics();
  const reportWarmRes = await fetchReportPeriodData({
    complexId: 'comp_a',
    startDateStr: '2026-12-01',
    endDateStr: '2026-12-07',
    periodType: 'weekly',
    bookingAdapter: env.bookingQueryAdapter,
    financeAdapter: env.financeQueryAdapter,
  });
  const sAfterReportWarm = env.snapMetrics();
  assert.equal(reportWarmRes.bookings.length, 30);
  assert.equal(reportWarmRes.metrics.fromCache, true);
  assert.equal(reportWarmRes.metrics.bookingsFromCache, true);
  assert.equal(reportWarmRes.metrics.financeFromCache, true);
  assert.equal(sAfterReportWarm.docsRead - sBeforeReportWarm.docsRead, 0, 'Reabrir Reportes reutiliza período completo con 0 lecturas');

  // Cobrar deuda del POS desde Cobranza
  await registerOperationPaymentWithAdapter(
    {
      complexId: 'comp_a',
      operationId: posFiadoId,
      amount: 5000,
      paymentMethod: 'cash',
      operatorId: 'uid_owner_a',
      idempotencyKey: 'int_pay_fiado',
    },
    env.financeMutationAdapter
  );
  assert.equal(env.getRaw('users', 'u_1')?.debt, 5000);
  assert.equal(getCachedClientById('comp_a', 'u_1')?.debt, 5000);

  const pendingAfterPay = await fetchFinancePendingDebts('comp_a', { adapter: env.financeQueryAdapter });
  assert.equal(pendingAfterPay.operations.some((o) => o.id === posFiadoId), false);

  // Chequeo punto-lookup reserva existente tras navegación cálida -> 0 lecturas
  const sBeforeWarmBk = env.snapMetrics();
  const warmBk = await fetchBookingById('comp_a', 'bk_int_1', { adapter: env.bookingQueryAdapter });
  const sAfterWarmBk = env.snapMetrics();
  assert.equal(warmBk?.id, 'bk_int_1');
  assert.equal(sAfterWarmBk.docsRead - sBeforeWarmBk.docsRead, 0);

  // Registro diagnóstico verificable de métricas instrumentadas (simulado en memoria)
  console.log('[BLOQUE5_INSTRUMENTED_METRICS]', JSON.stringify({
    agendaCalendarColdDocs: s1.docsRead - s0.docsRead,
    agendaListRecentReuseDeltaDocs: s2.docsRead - s1.docsRead,
    agendaCalendarWarmDeltaDocs: s3.docsRead - s2.docsRead,
    crmColdTotalDocs: s4.docsRead - s3.docsRead,
    userDetailWarmDeltaDocs: s5.docsRead - s4.docsRead,
    reportComparativeColdDocs: sAfterReport.docsRead - sBeforeReport.docsRead,
    reportWarmDeltaDocs: sAfterReportWarm.docsRead - sBeforeReportWarm.docsRead,
    pointLookupWarmDeltaDocs: sAfterWarmBk.docsRead - sBeforeWarmBk.docsRead,
    activeListenersEnd: env.snapMetrics().activeListeners,
  }));
});
