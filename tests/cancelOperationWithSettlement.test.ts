import { beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import {
  resetClientSessionState,
  resetSharedDataStoresForTests,
  sharedEntityStore,
} from '../src/shared/data';
import {
  createBookingWithAdapter,
  fetchBookingsInDateRange,
  getCachedRawBookingsCoveringRange,
  resetBookingsQueryStateForTests,
  syncUserMetricsWithBookingsWithAdapter,
  type BookingMutationAdapter,
  type BookingQueryAdapter,
} from '../src/lib/bookings';
import {
  fetchClientById,
  findClientByPhone,
  getCachedClientById,
  persistClientRegistrationWithAdapter,
  resetClientsQueryStateForTests,
  upsertClientInCache,
  type ClientMutationAdapter,
  type ClientQueryAdapter,
  type ClientRawRecord,
} from '../src/lib/clients';
import {
  getCachedCommercialProducts,
  resetCatalogsQueryStateForTests,
  saveProductWithAdapter,
  upsertProductInCache,
  type CatalogMutationAdapter,
  type CatalogQueryAdapter,
} from '../src/lib/catalogs';
import {
  cancelOperationWithSettlementWithAdapter,
  createOperationWithInitialPaymentWithAdapter,
  executePOSSaleWithAdapter,
  findCachedOperationById,
  resetFinanceQueryStateForTests,
  upsertFinanceEntityInCache,
  type FinanceMutationAdapter,
} from '../src/lib/financeQueries';
import { buildBookingLockDocId } from '../src/lib/bookingLockProtocol';
import {
  buildDirectoryDocId,
  createStatsReadAdapterFromQueryAdapter,
  fetchUsersDirectoryPage,
  fetchUsersPeriodKpis,
  resetUsersModuleStateForTests,
  syncBookingProjectionAndStats,
  syncClientProjectionAndStats,
  USERS_DIRECTORY_COLLECTION,
  USERS_STATS_BUCKETS_COLLECTION,
  type UsersDirectoryQueryAdapter,
  type UsersProjectionWriteAdapter,
} from '../src/modules/users';
import { upsertBookingInCache } from '../src/lib/bookings/bookingQueryCache';

class FakeTimestamp {
  private readonly ms: number;
  constructor(ms: number) {
    this.ms = ms;
  }
  toDate(): Date {
    return new Date(this.ms);
  }
  toMillis(): number {
    return this.ms;
  }
  static fromMillis(ms: number): FakeTimestamp {
    return new FakeTimestamp(ms);
  }
}

function cloneVal<T>(v: T): T {
  if (v === null || v === undefined || typeof v !== 'object') return v;
  if (v instanceof FakeTimestamp) return new FakeTimestamp(v.toMillis()) as unknown as T;
  if (v instanceof Date) return new Date(v.getTime()) as unknown as T;
  if (Array.isArray(v)) return v.map((item) => cloneVal(item)) as unknown as T;
  const out: Record<string, any> = {};
  for (const [k, val] of Object.entries(v as Record<string, any>)) {
    out[k] = cloneVal(val);
  }
  return out as T;
}

function assertNoUndefinedInFirestorePayload(val: unknown, fieldPath = ''): void {
  if (val === undefined) {
    throw new Error(
      `FirestoreError: Unsupported field value: undefined (found in field ${fieldPath || '<root>'})`
    );
  }
  if (val === null || typeof val !== 'object') return;
  if (val instanceof FakeTimestamp || val instanceof Date) return;
  if (Array.isArray(val)) {
    val.forEach((el, idx) => assertNoUndefinedInFirestorePayload(el, `${fieldPath}[${idx}]`));
    return;
  }
  if ((val as any).__op === 'deleteField') return;
  if ((val as any).__op === 'arrayUnion' || (val as any).__op === 'arrayRemove') {
    const els = Array.isArray((val as any).values) ? (val as any).values : [];
    els.forEach((el: unknown, idx: number) =>
      assertNoUndefinedInFirestorePayload(el, `${fieldPath}.${(val as any).__op}[${idx}]`)
    );
    return;
  }
  if ((val as any).__op) return;
  for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
    assertNoUndefinedInFirestorePayload(v, fieldPath ? `${fieldPath}.${k}` : k);
  }
}

function applyMutationPatch(
  target: Record<string, any>,
  patch: Record<string, any>,
  serverNowMs: number
): Record<string, any> {
  assertNoUndefinedInFirestorePayload(patch);
  const next = cloneVal(target);

  const resolveSpecial = (val: any, existingVal: any) => {
    if (val && typeof val === 'object' && val.__op === 'serverTimestamp') {
      return FakeTimestamp.fromMillis(serverNowMs);
    }
    if (val && typeof val === 'object' && val.__op === 'increment') {
      return Number(existingVal || 0) + Number(val.value || 0);
    }
    if (val && typeof val === 'object' && val.__op === 'arrayUnion') {
      const prevArr = Array.isArray(existingVal) ? [...existingVal] : [];
      for (const el of val.values || []) {
        if (!prevArr.some((x) => x === el)) prevArr.push(cloneVal(el));
      }
      return prevArr;
    }
    if (val && typeof val === 'object' && val.__op === 'arrayRemove') {
      const prevArr = Array.isArray(existingVal) ? [...existingVal] : [];
      const toRemove = new Set(val.values || []);
      return prevArr.filter((el) => !toRemove.has(el));
    }
    if (val instanceof FakeTimestamp || val instanceof Date) {
      return cloneVal(val);
    }
    if (Array.isArray(val)) {
      return val.map((el) => resolveSpecial(el, undefined));
    }
    if (val && typeof val === 'object') {
      const out: Record<string, any> = {};
      for (const [k, v] of Object.entries(val)) {
        out[k] = resolveSpecial(v, existingVal?.[k]);
      }
      return out;
    }
    return val;
  };

  for (const [key, val] of Object.entries(patch)) {
    if (val && typeof val === 'object' && val.__op === 'deleteField') {
      if (key.includes('.')) {
        const parts = key.split('.');
        let cur = next;
        for (let i = 0; i < parts.length - 1; i += 1) {
          if (!cur || typeof cur !== 'object') break;
          cur = cur[parts[i]];
        }
        if (cur && typeof cur === 'object') delete cur[parts[parts.length - 1]];
      } else {
        delete next[key];
      }
      continue;
    }
    if (key.includes('.')) {
      const parts = key.split('.');
      let cur = next;
      for (let i = 0; i < parts.length - 1; i += 1) {
        if (!cur[parts[i]] || typeof cur[parts[i]] !== 'object') cur[parts[i]] = {};
        cur = cur[parts[i]];
      }
      const leaf = parts[parts.length - 1];
      cur[leaf] = resolveSpecial(val, cur[leaf]);
    } else {
      next[key] = resolveSpecial(val, next[key]);
    }
  }
  return next;
}

function createTransactionalCancelTestEnv(initialNowMs = Date.UTC(2026, 10, 20, 15, 0, 0)) {
  const store = new Map<string, Record<string, any>>();
  const docVersions = new Map<string, number>();
  let seq = 1;
  let serverNowMs = initialNowMs;
  const authUid = 'uid_operator_a';

  const bumpVersion = (key: string) => {
    docVersions.set(key, (docVersions.get(key) || 0) + 1);
  };

  const metrics = {
    txStarted: 0,
    txCommitted: 0,
    txRolledBack: 0,
    txConflicts: 0,
    txRetries: 0,
    docReads: 0,
    projectionWrites: 0,
    projectionSyncCalls: 0,
    metricsSyncCalls: 0,
    foreignComplexReads: [] as string[],
    foreignComplexWrites: [] as string[],
    txWrites: [] as Array<{
      op: 'set' | 'update' | 'delete';
      col: string;
      id: string;
      data?: Record<string, any>;
    }>,
  };

  let activeProtectedComplexId: string | null = null;
  let failOnTxCommitWrite:
    | ((stageOp: 'set' | 'update' | 'delete', colName: string, docId: string) => Error | null)
    | null = null;
  let failOnProjectionWrite:
    | ((colName: string, docId: string) => Error | null)
    | null = null;
  let failOnMetricsSync: (() => Error | null) | null = null;
  let failOnTxRead: ((colName: string, docId: string) => Error | null) | null = null;

  const isForeignDoc = (colName: string, docId: string, data?: Record<string, any> | null) => {
    if (!activeProtectedComplexId) return false;
    const raw = data ?? store.get(`${colName}/${docId}`);
    if (!raw) return false;
    if (raw.complexId && String(raw.complexId).trim() !== activeProtectedComplexId) {
      return true;
    }
    return false;
  };

  const getCollectionDocs = (colName: string) => {
    const out: Array<{ id: string; data: Record<string, any> }> = [];
    for (const [k, v] of store.entries()) {
      if (!k.startsWith(`${colName}/`)) continue;
      const id = k.slice(colName.length + 1);
      if (!id.includes('/')) {
        out.push({ id, data: cloneVal(v) });
      }
    }
    return out;
  };

  const evaluateQuery = (colName: string, constraints: any[]) => {
    let rows = getCollectionDocs(colName).map((d) => ({ ...d.data, id: d.id }));
    for (const c of constraints) {
      if (c._kind !== 'where') continue;
      rows = rows.filter((r: any) => {
        const val = c.field === '__name__' ? r.id : r[c.field];
        if (c.op === '==') return val === c.value;
        if (c.op === '>=') return val !== null && val !== undefined && String(val) >= String(c.value);
        if (c.op === '<=') return val !== null && val !== undefined && String(val) <= String(c.value);
        if (c.op === 'array-contains') return Array.isArray(val) && val.includes(c.value);
        if (c.op === 'array-contains-any') {
          return Array.isArray(val) && Array.isArray(c.value) && c.value.some((x: any) => val.includes(x));
        }
        return true;
      });
    }
    const orders = constraints.filter((c) => c._kind === 'orderBy');
    if (orders.length > 0) {
      rows.sort((a: any, b: any) => {
        for (const o of orders) {
          const av = o.field === '__name__' ? a.id : a[o.field] ?? '';
          const bv = o.field === '__name__' ? b.id : b[o.field] ?? '';
          if (av === bv) continue;
          if (typeof av === 'number' && typeof bv === 'number') {
            return o.direction === 'desc' ? bv - av : av - bv;
          }
          const cmp = String(av).localeCompare(String(bv));
          return o.direction === 'desc' ? -cmp : cmp;
        }
        return 0;
      });
    }
    const sa = constraints.find((c) => c._kind === 'startAfter');
    if (sa?.docSnap?.id) {
      const idx = rows.findIndex((r) => r.id === sa.docSnap.id);
      if (idx >= 0) rows = rows.slice(idx + 1);
    }
    const lim = constraints.find((c) => c._kind === 'limit');
    if (lim && typeof lim.value === 'number') {
      rows = rows.slice(0, lim.value);
    }
    return rows;
  };

  const queryAdapter: UsersDirectoryQueryAdapter & BookingQueryAdapter = {
    db: {} as any,
    collection: (_db: any, colName: string) => ({ colName }) as any,
    doc: (_db: any, colName: string, docId: string) => ({ colName, docId }) as any,
    query: (colRef: any, ...constraints: any[]) =>
      ({ colName: colRef.colName, constraints }) as any,
    where: (field: string, op: any, value: unknown) =>
      ({ _kind: 'where', field, op, value }) as any,
    orderBy: (field: string, direction: 'asc' | 'desc' = 'asc') =>
      ({ _kind: 'orderBy', field, direction }) as any,
    limit: (value: number) => ({ _kind: 'limit', value }) as any,
    startAfter: (docSnap: any) => ({ _kind: 'startAfter', docSnap }) as any,
    documentId: () => '__name__' as any,
    getDoc: async (docRef: any) => {
      metrics.docReads += 1;
      const d = store.get(`${docRef.colName}/${docRef.docId}`);
      if (isForeignDoc(docRef.colName, docRef.docId, d)) {
        metrics.foreignComplexReads.push(`${docRef.colName}/${docRef.docId}`);
      }
      return {
        exists: () => Boolean(d),
        id: docRef.docId,
        data: () => (d ? cloneVal(d) : undefined),
      } as any;
    },
    getDocs: async (qRef: any) => {
      const rows = evaluateQuery(qRef.colName, qRef.constraints || []);
      metrics.docReads += rows.length;
      return {
        docs: rows.map((r) => ({
          id: r.id,
          data: () => cloneVal(r),
        })),
      } as any;
    },
    onSnapshot: () => () => {},
  };

  const statsReadAdapter = createStatsReadAdapterFromQueryAdapter(queryAdapter);

  const clientQueryAdapter: ClientQueryAdapter = {
    queryPage: async ({ complexId, afterDocId, limitCount }) => {
      const rows = getCollectionDocs('users')
        .filter((d) => d.data.complexId === complexId)
        .map((d) => ({ ...d.data, id: d.id }))
        .sort((a, b) => String(a.id).localeCompare(String(b.id)))
        .filter((r) => !afterDocId || String(r.id).localeCompare(afterDocId) > 0);
      return rows.slice(0, limitCount) as ClientRawRecord[];
    },
    fetchById: async (clientId) => {
      metrics.docReads += 1;
      const raw = store.get(`users/${clientId}`);
      if (isForeignDoc('users', clientId, raw)) {
        metrics.foreignComplexReads.push(`users/${clientId}`);
      }
      return raw ? (cloneVal({ ...raw, id: clientId }) as ClientRawRecord) : null;
    },
    queryByPhoneField: async ({ complexId, field, value, limitCount }) =>
      getCollectionDocs('users')
        .filter((d) => d.data.complexId === complexId && d.data[field] === value)
        .slice(0, limitCount)
        .map((d) => ({ ...d.data, id: d.id }) as ClientRawRecord),
    queryByCanonicalIdField: async ({ complexId, field, value, limitCount }) =>
      getCollectionDocs('users')
        .filter((d) => d.data.complexId === complexId && d.data[field] === value)
        .slice(0, limitCount)
        .map((d) => ({ ...d.data, id: d.id }) as ClientRawRecord),
  };

  const projectionWriteAdapter: UsersProjectionWriteAdapter = {
    getDoc: async (colName, docId) => {
      metrics.docReads += 1;
      const d = store.get(`${colName}/${docId}`);
      return { exists: Boolean(d), id: docId, data: d ? cloneVal(d) : null };
    },
    setDoc: async (colName, docId, data, options) => {
      if (failOnProjectionWrite) {
        const err = failOnProjectionWrite(colName, docId);
        if (err) throw err;
      }
      metrics.projectionWrites += 1;
      const key = `${colName}/${docId}`;
      if (options?.merge) {
        const prev = store.get(key) || {};
        store.set(key, applyMutationPatch(prev, { ...data, id: docId }, serverNowMs));
      } else {
        store.set(key, applyMutationPatch({}, { ...data, id: docId }, serverNowMs));
      }
    },
    deleteDoc: async (colName, docId) => {
      if (failOnProjectionWrite) {
        const err = failOnProjectionWrite(colName, docId);
        if (err) throw err;
      }
      metrics.projectionWrites += 1;
      store.delete(`${colName}/${docId}`);
    },
    queryByLookupKeys: async (colName, complexId, lookupKeys, limitCount = 10) => {
      const wanted = new Set(lookupKeys);
      const out: Array<{ id: string; data: Record<string, any> }> = [];
      for (const { id, data } of getCollectionDocs(colName)) {
        if (String(data.complexId || '').trim() !== complexId) continue;
        const keys: string[] = Array.isArray(data.lookupKeys) ? data.lookupKeys : [];
        if (keys.some((k) => wanted.has(k))) {
          out.push({ id, data });
          if (out.length >= limitCount) break;
        }
      }
      return out;
    },
    queryAllInComplex: async (colName, complexId) =>
      getCollectionDocs(colName).filter((d) => String(d.data.complexId || '').trim() === complexId),
    commitBatchWrites: async (writes) => {
      for (const w of writes) {
        if (w.kind === 'delete') {
          await projectionWriteAdapter.deleteDoc!(w.collectionName, w.docId);
        } else {
          await projectionWriteAdapter.setDoc(w.collectionName, w.docId, w.data || {}, {
            merge: w.merge,
          });
        }
      }
    },
    getComplexData: async (complexId) => {
      const raw = store.get(`complejos/${complexId}`);
      return raw ? cloneVal(raw) : { timeZone: 'America/Argentina/Buenos_Aires' };
    },
  };

  /**
   * Simulador transaccional en memoria con control optimista de concurrencia (OCC):
   * - Verifica regla read-before-write de Firestore.
   * - Registra versiones por documento leído (`docVersions`) y, si otro commit concurrente
   *   modificó un documento leído antes del commit actual, reintenta `fn(tx)` (hasta 5 intentos).
   * - Mantiene snapshot atómico en memoria antes de aplicar escrituras staged.
   * Limitación explícita: no reproduce contención distribuida real en servidor Firestore,
   * latencia de red ni evaluación de `firestore.rules` dentro de la transacción.
   */
  const runTransactionImpl = async <T>(fn: (tx: any) => Promise<T>): Promise<T> => {
    const MAX_OCC_ATTEMPTS = 5;
    metrics.txStarted += 1;

    for (let attempt = 0; attempt < MAX_OCC_ATTEMPTS; attempt++) {
      if (attempt > 0) {
        metrics.txRetries += 1;
      }

      let hasStartedWriting = false;
      const readVersions = new Map<string, number>();
      const staged: Array<{
        op: 'set' | 'update' | 'delete';
        col: string;
        id: string;
        data?: Record<string, any>;
        merge?: boolean;
      }> = [];

      const tx = {
        getDoc: async (colName: string, docId: string) => {
          if (hasStartedWriting) {
            throw new Error(
              `Firestore transaction rule violation: getDoc(${colName}/${docId}) called after a write`
            );
          }
          // Micro-yield para permitir intercalado real cuando se ejecutan llamadas en Promise.all
          await Promise.resolve();
          metrics.docReads += 1;
          if (failOnTxRead) {
            const readErr = failOnTxRead(colName, docId);
            if (readErr) throw readErr;
          }
          const key = `${colName}/${docId}`;
          if (!readVersions.has(key)) {
            readVersions.set(key, docVersions.get(key) || 0);
          }
          const raw = store.get(key);
          if (isForeignDoc(colName, docId, raw)) {
            metrics.foreignComplexReads.push(key);
          }
          return {
            exists: Boolean(raw),
            id: docId,
            data: raw ? cloneVal(raw) : null,
          };
        },
        setDoc: (
          colName: string,
          docId: string,
          payload: Record<string, any>,
          options?: { merge?: boolean }
        ) => {
          hasStartedWriting = true;
          assertNoUndefinedInFirestorePayload(payload);
          if (isForeignDoc(colName, docId, payload)) {
            metrics.foreignComplexWrites.push(`${colName}/${docId}`);
          }
          staged.push({
            op: 'set',
            col: colName,
            id: docId,
            data: cloneVal(payload),
            merge: Boolean(options?.merge),
          });
        },
        setNewDoc: (colName: string, payload: Record<string, any>) => {
          hasStartedWriting = true;
          assertNoUndefinedInFirestorePayload(payload);
          const docId = `auto_${seq++}`;
          if (isForeignDoc(colName, docId, payload)) {
            metrics.foreignComplexWrites.push(`${colName}/${docId}`);
          }
          staged.push({
            op: 'set',
            col: colName,
            id: docId,
            data: cloneVal({ ...payload, id: docId }),
            merge: false,
          });
          return docId;
        },
        updateDoc: (colName: string, docId: string, patch: Record<string, any>) => {
          hasStartedWriting = true;
          assertNoUndefinedInFirestorePayload(patch);
          if (isForeignDoc(colName, docId)) {
            metrics.foreignComplexWrites.push(`${colName}/${docId}`);
          }
          staged.push({
            op: 'update',
            col: colName,
            id: docId,
            data: cloneVal(patch),
          });
        },
        deleteDoc: (colName: string, docId: string) => {
          hasStartedWriting = true;
          if (isForeignDoc(colName, docId)) {
            metrics.foreignComplexWrites.push(`${colName}/${docId}`);
          }
          staged.push({ op: 'delete', col: colName, id: docId });
        },
      };

      try {
        const txResult = await fn(tx);

        let hasConflict = false;
        for (const [key, expectedVersion] of readVersions.entries()) {
          if ((docVersions.get(key) || 0) !== expectedVersion) {
            hasConflict = true;
            break;
          }
        }
        if (hasConflict) {
          metrics.txConflicts += 1;
          if (attempt < MAX_OCC_ATTEMPTS - 1) {
            continue;
          }
          throw new Error('aborted: cross-transaction contention exceeded max OCC retries');
        }

        // Atomic snapshot before committing staged writes -> guarantees full rollback if any staged write fails
        const backup = cloneVal(Array.from(store.entries()));
        const versionBackup = new Map(docVersions);
        try {
          for (const item of staged) {
            if (failOnTxCommitWrite) {
              const err = failOnTxCommitWrite(item.op, item.col, item.id);
              if (err) throw err;
            }
            const key = `${item.col}/${item.id}`;
            if (item.op === 'delete') {
              store.delete(key);
              bumpVersion(key);
            } else if (item.op === 'set') {
              const prev = item.merge ? store.get(key) || {} : {};
              store.set(key, applyMutationPatch(prev, { ...item.data, id: item.id }, serverNowMs));
              bumpVersion(key);
            } else {
              const prev = store.get(key);
              if (!prev) {
                throw new Error(`No document to update: ${key}`);
              }
              store.set(key, applyMutationPatch(prev, item.data || {}, serverNowMs));
              bumpVersion(key);
            }
          }
        } catch (commitErr) {
          store.clear();
          for (const [k, v] of backup) {
            store.set(k, v);
          }
          docVersions.clear();
          for (const [k, v] of versionBackup) {
            docVersions.set(k, v);
          }
          throw commitErr;
        }

        metrics.txCommitted += 1;
        for (const item of staged) {
          metrics.txWrites.push({
            op: item.op,
            col: item.col,
            id: item.id,
            ...(item.data ? { data: cloneVal(item.data) } : {}),
          });
        }
        return txResult;
      } catch (err) {
        metrics.txRolledBack += 1;
        throw err;
      }
    }

    throw new Error('Unreachable OCC retry termination');
  };

  const clientMutationAdapter: ClientMutationAdapter = {
    queryAdapter: clientQueryAdapter,
    generateNewClientId: () => `cli_${seq++}`,
    getCurrentAuthUid: () => authUid,
    fetchComplexTimeZone: async (cid) =>
      store.get(`complejos/${cid}`)?.timeZone || 'America/Argentina/Buenos_Aires',
    getNowParts: () => ({ ymd: '2026-11-20', hhmm: '15:00' }),
    updateClientFields: async (clientId, patch) => {
      const prev = store.get(`users/${clientId}`) || {};
      store.set(`users/${clientId}`, applyMutationPatch(prev, { ...patch, id: clientId }, serverNowMs));
    },
    setClientDocument: async (clientId, payload) => {
      store.set(`users/${clientId}`, applyMutationPatch({}, { ...payload, id: clientId }, serverNowMs));
    },
    arrayUnion: (...values: unknown[]) => ({ __op: 'arrayUnion', values }),
    arrayRemove: (...values: unknown[]) => ({ __op: 'arrayRemove', values }),
    queryCascadeTargets: async () => ({
      bookings: [],
      operations: [],
      transactions: [],
      financialMovements: [],
    }),
    commitCascadeBatchChunk: async () => {},
    onClientSynced: async ({ complexId, client, previousClient }) => {
      await syncClientProjectionAndStats({
        complexId,
        client,
        previousClient,
        adapter: projectionWriteAdapter,
        now: new Date(serverNowMs),
      });
    },
  };

  const catalogQueryAdapter: CatalogQueryAdapter = {
    fetchComplejoDoc: async (complexId) => {
      const d = store.get(`complejos/${complexId}`);
      return d ? (cloneVal({ ...d, id: complexId }) as any) : null;
    },
    queryProductsByComplex: async (complexId) =>
      getCollectionDocs('products')
        .filter((d) => d.data.complexId === complexId)
        .map((d) => ({ ...d.data, id: d.id })),
    fetchProductById: async (productId) => {
      const d = store.get(`products/${productId}`);
      return d ? (cloneVal({ ...d, id: productId }) as any) : null;
    },
    queryCategoriesByType: async ({ complexId, catalogType }) =>
      getCollectionDocs('categories')
        .filter((d) => d.data.complexId === complexId && d.data.catalogType === catalogType)
        .map((d) => ({ ...d.data, id: d.id })),
    fetchCategoryById: async (categoryId) => {
      const d = store.get(`categories/${categoryId}`);
      return d ? (cloneVal({ ...d, id: categoryId }) as any) : null;
    },
  };

  const catalogMutationAdapter: CatalogMutationAdapter = {
    queryAdapter: catalogQueryAdapter,
    getCurrentAuthUid: () => authUid,
    serverTimestamp: () => ({ __op: 'serverTimestamp' }),
    generateId: (prefix) => `${prefix}_${seq++}`,
    setComplejoMerge: async (complexId, payload) => {
      const prev = store.get(`complejos/${complexId}`) || {};
      store.set(
        `complejos/${complexId}`,
        applyMutationPatch(prev, { ...payload, id: complexId }, serverNowMs)
      );
    },
    updateComplejoFields: async (complexId, patch) => {
      const prev = store.get(`complejos/${complexId}`) || {};
      store.set(`complejos/${complexId}`, applyMutationPatch(prev, patch, serverNowMs));
    },
    fetchProductDoc: async (productId) => {
      const d = store.get(`products/${productId}`);
      return d ? (cloneVal({ id: productId, ...d }) as any) : null;
    },
    setProductDocMerge: async (productId, payload) => {
      const prev = store.get(`products/${productId}`) || {};
      store.set(
        `products/${productId}`,
        applyMutationPatch(prev, { ...payload, id: productId }, serverNowMs)
      );
    },
    setProductDoc: async (productId, payload) => {
      store.set(
        `products/${productId}`,
        applyMutationPatch({}, { ...payload, id: productId }, serverNowMs)
      );
    },
    updateProductFields: async (productId, patch) => {
      const prev = store.get(`products/${productId}`) || {};
      store.set(`products/${productId}`, applyMutationPatch(prev, patch, serverNowMs));
    },
    deleteProductDoc: async (productId) => {
      store.delete(`products/${productId}`);
    },
    fetchCategoryDoc: async (categoryId) => {
      const d = store.get(`categories/${categoryId}`);
      return d ? (cloneVal({ id: categoryId, ...d }) as any) : null;
    },
    setCategoryDocMerge: async (categoryId, payload) => {
      const prev = store.get(`categories/${categoryId}`) || {};
      store.set(
        `categories/${categoryId}`,
        applyMutationPatch(prev, { ...payload, id: categoryId }, serverNowMs)
      );
    },
    updateCategoryFields: async (categoryId, patch) => {
      const prev = store.get(`categories/${categoryId}`) || {};
      store.set(`categories/${categoryId}`, applyMutationPatch(prev, patch, serverNowMs));
    },
    deleteCategoryDoc: async (categoryId) => {
      store.delete(`categories/${categoryId}`);
    },
    setComplexCounterMerge: async (complexId, payload) => {
      const prev = store.get(`complex_counters/${complexId}`) || {};
      store.set(
        `complex_counters/${complexId}`,
        applyMutationPatch(prev, { ...payload, id: complexId }, serverNowMs)
      );
    },
    commitDefaultExpenseCategoriesBatch: async ({ complexId, entries, counterPayload }) => {
      for (const e of entries) {
        const prev = store.get(`categories/${e.id}`) || {};
        store.set(
          `categories/${e.id}`,
          applyMutationPatch(prev, { ...e.payload, id: e.id }, serverNowMs)
        );
      }
      const prevCounter = store.get(`complex_counters/${complexId}`) || {};
      store.set(
        `complex_counters/${complexId}`,
        applyMutationPatch(prevCounter, { ...counterPayload, id: complexId }, serverNowMs)
      );
    },
    fetchComplexTimeZone: async (cid) =>
      store.get(`complejos/${cid}`)?.timeZone || 'America/Argentina/Buenos_Aires',
    getNowParts: () => ({ ymd: '2026-11-20', hhmm: '15:00' }),
  };

  const bookingMutationAdapter: BookingMutationAdapter = {
    queryAdapter,
    generateNewBookingId: () => `bk_${seq++}`,
    getCurrentAuthUid: () => authUid,
    runTransaction: runTransactionImpl,
    fetchDoc: async (colName, docId) => {
      metrics.docReads += 1;
      const d = store.get(`${colName}/${docId}`);
      return { exists: Boolean(d), id: docId, data: d ? cloneVal(d) : null };
    },
    setDoc: async (colName, docId, payload, options) => {
      const prev = options?.merge ? store.get(`${colName}/${docId}`) || {} : {};
      store.set(`${colName}/${docId}`, applyMutationPatch(prev, { ...payload, id: docId }, serverNowMs));
    },
    updateDoc: async (colName, docId, patch) => {
      const prev = store.get(`${colName}/${docId}`);
      if (!prev) throw new Error(`Missing doc ${colName}/${docId}`);
      store.set(`${colName}/${docId}`, applyMutationPatch(prev, patch, serverNowMs));
    },
    queryWhereLimit: async (colName, filters, limitCount) => {
      const constraints: any[] = filters.map(([f, v]) => ({ _kind: 'where', field: f, op: '==', value: v }));
      if (limitCount) constraints.push({ _kind: 'limit', value: limitCount });
      return evaluateQuery(colName, constraints).map((r) => ({ id: r.id, data: r }));
    },
    releaseLockFieldOrRemoveBooking: async () => {},
    commitDeleteBookingBatches: async () => {},
    fetchComplexDocData: async (cid) => cloneVal(store.get(`complejos/${cid}`) ?? null),
    getCachedComplexDoc: (cid) => {
      const d = store.get(`complejos/${cid}`);
      return d ? { exists: true, id: cid, data: cloneVal(d) } : undefined;
    },
    getCachedFullComplexBookings: () => null,
    fetchClientByIdForSync: async ({ complexId, clientId, allowHidden, forceRefresh }) =>
      fetchClientById({ complexId, clientId, allowHidden, forceRefresh, adapter: clientQueryAdapter }),
    findClientByPhoneForSync: async ({ complexId, phone, includeHidden }) =>
      findClientByPhone({ complexId, phone, includeHidden, adapter: clientQueryAdapter }),
    checkUserDocAccessible: async (complexId, userId) =>
      (await fetchClientById({ complexId, clientId: userId, allowHidden: true, adapter: clientQueryAdapter })).found,
    timestampFromMillis: (ms) => FakeTimestamp.fromMillis(ms),
    serverTimestamp: () => ({ __op: 'serverTimestamp' }),
    arrayUnion: (...values: unknown[]) => ({ __op: 'arrayUnion', values }),
    arrayRemove: (...values: unknown[]) => ({ __op: 'arrayRemove', values }),
    cleanDocument: (obj) => {
      const out: Record<string, any> = {};
      for (const [k, v] of Object.entries(obj)) {
        if (v !== undefined) out[k] = v;
      }
      return out as any;
    },
    handlePermissionDeniedWrite: (err) => {
      throw err;
    },
    onBookingProjectionSync: async ({ complexId, bookingId, beforeBooking, afterBooking }) => {
      metrics.projectionSyncCalls += 1;
      await syncBookingProjectionAndStats({
        complexId,
        bookingId,
        beforeBooking,
        afterBooking,
        adapter: projectionWriteAdapter,
        now: new Date(serverNowMs),
      });
    },
  };

  const financeMutationAdapter: FinanceMutationAdapter = {
    runTransaction: runTransactionImpl,
    fetchDoc: async (colName, docId) => {
      metrics.docReads += 1;
      const d = store.get(`${colName}/${docId}`);
      if (isForeignDoc(colName, docId, d)) {
        metrics.foreignComplexReads.push(`${colName}/${docId}`);
      }
      return { exists: Boolean(d), id: docId, data: d ? cloneVal(d) : null };
    },
    setDoc: async (colName, docId, payload, options) => {
      const prev = options?.merge ? store.get(`${colName}/${docId}`) || {} : {};
      store.set(`${colName}/${docId}`, applyMutationPatch(prev, { ...payload, id: docId }, serverNowMs));
    },
    updateDoc: async (colName, docId, patch) => {
      const prev = store.get(`${colName}/${docId}`) || {};
      store.set(`${colName}/${docId}`, applyMutationPatch(prev, patch, serverNowMs));
    },
    deleteDoc: async (colName, docId) => {
      store.delete(`${colName}/${docId}`);
    },
    queryWhere: async (colName, filters, limitCount) => {
      const constraints: any[] = filters.map(([f, v]) => ({ _kind: 'where', field: f, op: '==', value: v }));
      if (limitCount) constraints.push({ _kind: 'limit', value: limitCount });
      return evaluateQuery(colName, constraints).map((r) => ({ id: r.id, data: r }));
    },
    deleteDocsBatch: async (items) => {
      for (const item of items) {
        store.delete(`${item.collectionName}/${item.id}`);
      }
    },
    serverTimestamp: () => ({ __op: 'serverTimestamp' }),
    increment: (value) => ({ __op: 'increment', value }),
    arrayUnion: (...values) => ({ __op: 'arrayUnion', values }),
    arrayRemove: (...values) => ({ __op: 'arrayRemove', values }),
    cleanDocument: (obj) => {
      const out: Record<string, any> = {};
      for (const [k, v] of Object.entries(obj)) {
        if (v !== undefined) out[k] = v;
      }
      return out as any;
    },
    getCurrentAuthUid: () => authUid,
    fetchComplexTimeZone: async (cid) =>
      store.get(`complejos/${cid || ''}`)?.timeZone || 'America/Argentina/Buenos_Aires',
    getCachedComplexData: (cid) => cloneVal(store.get(`complejos/${cid}`) ?? null),
    checkUserDocAccessible: async (complexId, userId) =>
      (await fetchClientById({ complexId, clientId: userId, allowHidden: true, adapter: clientQueryAdapter })).found,
    permanentlyDeleteBooking: async () => {},
    handlePermissionDeniedWrite: (err) => {
      throw err;
    },
    onBookingProjectionSync: async ({ complexId, bookingId, beforeBooking, afterBooking }) => {
      metrics.projectionSyncCalls += 1;
      await syncBookingProjectionAndStats({
        complexId,
        bookingId,
        beforeBooking,
        afterBooking,
        adapter: projectionWriteAdapter,
        now: new Date(serverNowMs),
      });
    },
    syncUserMetricsWithBookings: async ({ userId, userPhone, complexId, preloadedUserData }) => {
      metrics.metricsSyncCalls += 1;
      if (failOnMetricsSync) {
        const injected = failOnMetricsSync();
        if (injected) throw injected;
      }
      await syncUserMetricsWithBookingsWithAdapter(
        userId || '',
        userPhone,
        complexId,
        preloadedUserData,
        bookingMutationAdapter,
        { rethrowOnError: true }
      );
    },
  };

  return {
    store,
    metrics,
    queryAdapter,
    statsReadAdapter,
    clientMutationAdapter,
    catalogMutationAdapter,
    bookingMutationAdapter,
    financeMutationAdapter,
    seed: (colName: string, docId: string, data: Record<string, any>) => {
      const key = `${colName}/${docId}`;
      store.set(key, cloneVal({ ...data, id: docId }));
      bumpVersion(key);
    },
    getRaw: (colName: string, docId: string) => {
      const raw = store.get(`${colName}/${docId}`);
      return raw ? cloneVal(raw) : null;
    },
    listCol: (colName: string): Array<Record<string, any> & { id: string }> =>
      getCollectionDocs(colName).map((d) => ({ ...d.data, id: d.id })),
    setServerNowMs: (ms: number) => {
      serverNowMs = ms;
    },
    setProtectedComplexId: (cid: string | null) => {
      activeProtectedComplexId = cid;
    },
    setFailOnTxCommitWrite: (
      fn: ((stageOp: 'set' | 'update' | 'delete', colName: string, docId: string) => Error | null) | null
    ) => {
      failOnTxCommitWrite = fn;
    },
    setFailOnProjectionWrite: (
      fn: ((colName: string, docId: string) => Error | null) | null
    ) => {
      failOnProjectionWrite = fn;
    },
    setFailOnMetricsSync: (fn: (() => Error | null) | null) => {
      failOnMetricsSync = fn;
    },
    setFailOnTxRead: (fn: ((colName: string, docId: string) => Error | null) | null) => {
      failOnTxRead = fn;
    },
  };
}

function seedComplex(env: ReturnType<typeof createTransactionalCancelTestEnv>, complexId: string) {
  env.seed('complejos', complexId, {
    id: complexId,
    name: `Complejo ${complexId}`,
    ownerId: 'uid_operator_a',
    timeZone: 'America/Argentina/Buenos_Aires',
    openingTime: '08:00',
    closingTime: '23:30',
    courts: [
      { id: 'c_1', name: 'Cancha 1', sport: 'Fútbol 5', type: 'Techada' },
      { id: 'c_2', name: 'Cancha 2', sport: 'Fútbol 5', type: 'Descubierta' },
      { id: 'c_combo', name: 'Cancha Doble', sport: 'Fútbol 8', blockedCourts: ['c_1', 'c_2'] },
    ],
  });
}

beforeEach(() => {
  resetClientSessionState('manual_reset');
  resetSharedDataStoresForTests();
  resetBookingsQueryStateForTests();
  resetClientsQueryStateForTests();
  resetCatalogsQueryStateForTests();
  resetFinanceQueryStateForTests();
  resetUsersModuleStateForTests();
});

test('1. Cancelación exitosa sin reserva asociada (POS FIFO + deuda CC + cachés)', async () => {
  const env = createTransactionalCancelTestEnv();
  seedComplex(env, 'comp_a');

  const clientId = await persistClientRegistrationWithAdapter(
    'comp_a',
    { name: 'Lucía POS', phone: '1155001122' },
    env.clientMutationAdapter
  );
  await saveProductWithAdapter(
    'comp_a',
    {
      id: 'prod_isotonic',
      name: 'Gatorade 500ml',
      categoryId: 'Bebidas',
      price: 2500,
      purchasePrice: 1200,
      stock: 10,
      status: 'activo',
    },
    env.catalogMutationAdapter
  );

  // Venta mixta: $2.000 efectivo + $8.000 fiado (total $10.000, 4 unidades)
  const ticket = await executePOSSaleWithAdapter(
    {
      complexId: 'comp_a',
      items: [
        {
          productId: 'prod_isotonic',
          name: 'Gatorade 500ml',
          quantity: 4,
          unitPrice: 2500,
          subtotal: 10000,
        },
      ],
      payments: [
        { amount: 2000, method: 'efectivo' },
        { amount: 8000, method: 'fiado' },
      ],
      total: 10000,
      userId: clientId,
      userName: 'Lucía POS',
      userPhone: '1155001122',
      idempotencyKey: 'pos_sale_no_booking_1',
    },
    env.financeMutationAdapter
  );

  const opDoc = env.listCol('operations').find((o) => o.ticketCode === ticket);
  assert.ok(opDoc?.id);
  const opId = opDoc.id;

  assert.equal(env.getRaw('products', 'prod_isotonic')?.stock, 6);
  assert.equal(env.getRaw('users', clientId)?.debt, 8000);
  assert.equal(getCachedClientById('comp_a', clientId)?.debt, 8000);
  assert.equal(getCachedCommercialProducts('comp_a')[0].stock, 6);

  const projCallsBefore = env.metrics.projectionSyncCalls;
  const cancelRes = await cancelOperationWithSettlementWithAdapter(
    {
      complexId: 'comp_a',
      operationId: opId,
      operatorId: 'uid_operator_a',
      policy: 'refund_deposit',
      refundPaymentMethod: 'transfer',
      idempotencyKey: 'cancel_no_booking_1',
      notes: 'Cliente canceló compra',
    },
    env.financeMutationAdapter
  );

  assert.equal(cancelRes.success, true);
  assert.equal(cancelRes.paymentStatus, 'fully_refunded');
  assert.ok(cancelRes.refundMovementId);
  assert.equal(cancelRes.projectionSyncWarning, undefined);
  assert.equal(env.metrics.projectionSyncCalls, projCallsBefore, 'No debe invocar proyección de reservas sin bookingId');

  // Persistencia Firestore mock
  const opAfter = env.getRaw('operations', opId);
  assert.equal(opAfter?.status, 'cancelado');
  assert.equal(opAfter?.paymentStatus, 'fully_refunded');
  assert.equal(opAfter?.totalRefunded, 2000);
  assert.equal(opAfter?.netCollected, 0);
  assert.equal(opAfter?.retainedAmount, 0);
  assert.equal(opAfter?.amountPending, 0);
  assert.equal(opAfter?.currentAccountDebtAmount, 0);

  const refundMov = env.getRaw('financial_movements', cancelRes.refundMovementId!);
  assert.equal(refundMov?.flow, 'expense');
  assert.equal(refundMov?.category, 'refund');
  assert.equal(refundMov?.amount, 2000);
  assert.equal(refundMov?.paymentMethod, 'transfer');
  assert.equal(refundMov?.operationId, opId);

  assert.equal(env.getRaw('products', 'prod_isotonic')?.stock, 10);
  assert.equal(env.getRaw('users', clientId)?.debt, 0);

  const invMovs = env
    .listCol('inventory_movements')
    .filter((m) => m.operationId === opId && m.type === 'restock');
  assert.equal(invMovs.length, 1);
  assert.equal(invMovs[0].quantity, 4);

  const idemDoc = env.getRaw('idempotency_keys', 'cancel_no_booking_1');
  assert.equal(idemDoc?.status, 'completed');
  assert.equal(idemDoc?.amount, 2000);
  assert.equal(idemDoc?.paymentMethod, 'transfer');
  assert.equal(idemDoc?.movementId, cancelRes.refundMovementId);

  // Cachés actualizadas post-commit
  assert.equal(getCachedClientById('comp_a', clientId)?.debt, 0);
  assert.equal(getCachedCommercialProducts('comp_a')[0].stock, 10);
  const cachedOpAfter = findCachedOperationById(opId, 'comp_a', { allowStale: true });
  assert.equal(cachedOpAfter?.status, 'cancelado');
  assert.equal(cachedOpAfter?.paymentStatus, 'fully_refunded');
  assert.equal(cachedOpAfter?.totalRefunded, 2000);
});

test('2. Cancelación exitosa con reserva asociada (coherencia operations <-> bookings <-> cachés)', async () => {
  const env = createTransactionalCancelTestEnv();
  seedComplex(env, 'comp_a');

  const clientId = await persistClientRegistrationWithAdapter(
    'comp_a',
    { name: 'Martín Reserva', phone: '1166002233' },
    env.clientMutationAdapter
  );

  const bookingId = await createBookingWithAdapter(
    {
      complexId: 'comp_a',
      courtName: 'Cancha 1',
      courtId: 'c_1',
      date: '2026-11-20',
      startTime: '18:00',
      endTime: '19:00',
      price: 20000,
      deposit: 5000,
      status: 'confirmado',
      paymentStatus: 'partial',
      userId: clientId,
      userName: 'Martín Reserva',
      userPhone: '1166002233',
    },
    env.bookingMutationAdapter
  );

  const opRes = await createOperationWithInitialPaymentWithAdapter(
    {
      complexId: 'comp_a',
      operationType: 'court_booking',
      bookingId,
      userId: clientId,
      userName: 'Martín Reserva',
      userPhone: '1166002233',
      contractualAmount: 20000,
      operatorId: 'uid_operator_a',
      initialPayment: {
        amount: 5000,
        paymentMethod: 'cash',
        idempotencyKey: 'init_pay_bk_2',
      },
    },
    env.financeMutationAdapter
  );

  // Precalentar el rango de agenda para verificar de forma incondicional el patch de caché
  await fetchBookingsInDateRange('comp_a', '2026-11-20', '2026-11-20', {
    adapter: env.queryAdapter,
  });

  const cancelRes = await cancelOperationWithSettlementWithAdapter(
    {
      complexId: 'comp_a',
      operationId: opRes.operationId,
      operatorId: 'uid_operator_a',
      policy: 'partial_refund',
      refundAmount: 2000,
      refundPaymentMethod: 'mercado_pago',
      idempotencyKey: 'cancel_with_booking_2',
      notes: 'Lluvia parcial',
    },
    env.financeMutationAdapter
  );

  assert.equal(cancelRes.success, true);
  assert.equal(cancelRes.paymentStatus, 'partial_refunded');
  assert.ok(cancelRes.refundMovementId);

  const opAfter = env.getRaw('operations', opRes.operationId);
  assert.equal(opAfter?.status, 'cancelado');
  assert.equal(opAfter?.paymentStatus, 'partial_refunded');
  assert.equal(opAfter?.totalRefunded, 2000);
  assert.equal(opAfter?.retainedAmount, 3000);
  assert.equal(opAfter?.amountPending, 0);

  const bookingAfter = env.getRaw('bookings', bookingId);
  assert.equal(bookingAfter?.status, 'cancelado');
  assert.equal(bookingAfter?.cancelledSource, 'complejo');
  assert.equal(bookingAfter?.paymentStatus, 'partial_refunded');
  assert.equal(bookingAfter?.payment_status, 'partial_refunded');
  assert.equal(bookingAfter?.totalRefunded, 2000);
  assert.equal(bookingAfter?.retainedAmount, 3000);
  assert.ok(
    Array.isArray(bookingAfter?.idempotencyKeys) &&
      bookingAfter.idempotencyKeys.includes('cancel_with_booking_2')
  );

  // Verificar de forma incondicional:
  // 1) sharedEntityStore preserva la entidad parcheada en sitio (preserveEntityStore: true)
  const cachedBookingEntity = sharedEntityStore.getEntity<Record<string, any>>(
    'comp_a',
    'bookings',
    bookingId,
    { allowStale: true }
  );
  assert.ok(cachedBookingEntity, 'La reserva cancelada debe permanecer actualizada en sharedEntityStore');
  assert.equal(cachedBookingEntity.status, 'cancelado');
  assert.equal(cachedBookingEntity.paymentStatus, 'partial_refunded');
  assert.equal(cachedBookingEntity.totalRefunded, 2000);
  assert.equal(cachedBookingEntity.retainedAmount, 3000);

  // 2) invalidateBookingsCache evicta el descriptor pasivo de rango para forzar recarga de agenda si no hay listener vivo
  const cachedRange = getCachedRawBookingsCoveringRange('comp_a', '2026-11-20', '2026-11-20', {
    includeStaleData: true,
  });
  assert.equal(cachedRange.coverage.status, 'missing');
});

test('3. Verificación de liberación de booking_locks al cancelar operación vinculada', async () => {
  const env = createTransactionalCancelTestEnv();
  seedComplex(env, 'comp_a');

  const clientId = await persistClientRegistrationWithAdapter(
    'comp_a',
    { name: 'Sofía Lock', phone: '1177003344' },
    env.clientMutationAdapter
  );

  // Reserva principal a cancelar (en cancha combinada c_combo -> lockea c_1, c_2 y c_combo)
  const targetBkId = await createBookingWithAdapter(
    {
      complexId: 'comp_a',
      courtName: 'Cancha Doble',
      courtId: 'c_combo',
      date: '2026-11-21',
      startTime: '20:00',
      endTime: '21:00',
      price: 30000,
      deposit: 10000,
      status: 'confirmado',
      userId: clientId,
      userName: 'Sofía Lock',
      userPhone: '1177003344',
    },
    env.bookingMutationAdapter
  );

  // Otra reserva independiente en c_1 en otro horario del mismo día -> NO debe borrarse su lock
  const otherBkId = await createBookingWithAdapter(
    {
      complexId: 'comp_a',
      courtName: 'Cancha 1',
      courtId: 'c_1',
      date: '2026-11-21',
      startTime: '17:00',
      endTime: '18:00',
      price: 15000,
      deposit: 0,
      status: 'confirmado',
      userId: clientId,
      userName: 'Sofía Lock',
      userPhone: '1177003344',
    },
    env.bookingMutationAdapter
  );

  const lockC1Before = env.getRaw('booking_locks', buildBookingLockDocId('comp_a', 'c_1', '2026-11-21'));
  const lockC2Before = env.getRaw('booking_locks', buildBookingLockDocId('comp_a', 'c_2', '2026-11-21'));
  const lockComboBefore = env.getRaw(
    'booking_locks',
    buildBookingLockDocId('comp_a', 'c_combo', '2026-11-21')
  );
  assert.ok(lockC1Before?.bookings?.[targetBkId]);
  assert.ok(lockC1Before?.bookings?.[otherBkId]);
  assert.ok(lockC2Before?.bookings?.[targetBkId]);
  assert.ok(lockComboBefore?.bookings?.[targetBkId]);

  const opRes = await createOperationWithInitialPaymentWithAdapter(
    {
      complexId: 'comp_a',
      operationType: 'court_booking',
      bookingId: targetBkId,
      userId: clientId,
      userName: 'Sofía Lock',
      userPhone: '1177003344',
      contractualAmount: 30000,
      operatorId: 'uid_operator_a',
      initialPayment: {
        amount: 10000,
        paymentMethod: 'cash',
        idempotencyKey: 'init_lock_op_3',
      },
    },
    env.financeMutationAdapter
  );

  await cancelOperationWithSettlementWithAdapter(
    {
      complexId: 'comp_a',
      operationId: opRes.operationId,
      operatorId: 'uid_operator_a',
      policy: 'retain_deposit',
      idempotencyKey: 'cancel_lock_op_3',
    },
    env.financeMutationAdapter
  );

  const lockC1After = env.getRaw('booking_locks', buildBookingLockDocId('comp_a', 'c_1', '2026-11-21'));
  const lockC2After = env.getRaw('booking_locks', buildBookingLockDocId('comp_a', 'c_2', '2026-11-21'));
  const lockComboAfter = env.getRaw(
    'booking_locks',
    buildBookingLockDocId('comp_a', 'c_combo', '2026-11-21')
  );

  assert.equal(lockC1After?.bookings?.[targetBkId], undefined, 'El lock en c_1 debe liberarse');
  assert.ok(lockC1After?.bookings?.[otherBkId], 'El lock de la otra reserva en c_1 debe mantenerse intacto');
  assert.equal(lockC2After?.bookings?.[targetBkId], undefined, 'El lock en c_2 debe liberarse');
  assert.equal(lockComboAfter?.bookings?.[targetBkId], undefined, 'El lock en c_combo debe liberarse');
});

test('4. Verificación de actualización de proyecciones de Usuarios (directorio, buckets KPI y métricas de usuario)', async () => {
  // Hora servidor: 2026-11-20 20:00 UTC (17:00 ART), reserva pasada a las 10:00 -> ya contabilizada como jugada en KPIs
  const env = createTransactionalCancelTestEnv(Date.UTC(2026, 10, 20, 20, 0, 0));
  seedComplex(env, 'comp_a');

  const clientId = await persistClientRegistrationWithAdapter(
    'comp_a',
    { name: 'Valeria Proyección', phone: '1188004455' },
    env.clientMutationAdapter
  );

  const bookingId = await createBookingWithAdapter(
    {
      complexId: 'comp_a',
      courtName: 'Cancha 1',
      courtId: 'c_1',
      date: '2026-11-20',
      startTime: '10:00',
      endTime: '11:00',
      price: 18000,
      deposit: 6000,
      status: 'confirmado',
      userId: clientId,
      userName: 'Valeria Proyección',
      userPhone: '1188004455',
    },
    env.bookingMutationAdapter
  );

  await syncUserMetricsWithBookingsWithAdapter(
    clientId,
    '1188004455',
    'comp_a',
    undefined,
    env.bookingMutationAdapter
  );

  // Confirmar proyección activa antes de cancelar
  const dirBefore = env
    .listCol(USERS_DIRECTORY_COLLECTION)
    .find((d) => d.clientId === clientId);
  assert.ok(dirBefore?.id, 'Debe existir documento en complex_user_directory');
  const dirId = dirBefore.id;
  assert.equal(dirBefore?.reservasCount, 1);
  assert.equal(dirBefore?.playedCount, 1);
  assert.equal(dirBefore?.associatedCount, 1);
  assert.equal(dirBefore?.organizedCount, 1);
  assert.equal(dirBefore?.bookingSummaries?.[bookingId]?.c, 0);
  assert.equal(env.getRaw('users', clientId)?.totalBookings, 1);
  assert.equal(env.getRaw('users', clientId)?.totalMatchesPlayed, 1);

  const refNow = new Date(Date.UTC(2026, 10, 20, 20, 0, 0));
  const kpiBefore = await fetchUsersPeriodKpis({
    complexId: 'comp_a',
    period: 'total',
    adapter: env.statsReadAdapter,
    now: refNow,
  });
  assert.equal(kpiBefore.snapshot.currentBucket.newUsersCount, 1);
  assert.equal(kpiBefore.snapshot.currentBucket.activePlayersCount, 1);
  assert.equal(kpiBefore.snapshot.currentBucket.organizersCount, 1);

  const opRes = await createOperationWithInitialPaymentWithAdapter(
    {
      complexId: 'comp_a',
      operationType: 'court_booking',
      bookingId,
      userId: clientId,
      userName: 'Valeria Proyección',
      userPhone: '1188004455',
      contractualAmount: 18000,
      operatorId: 'uid_operator_a',
      initialPayment: {
        amount: 6000,
        paymentMethod: 'cash',
        idempotencyKey: 'init_proj_4',
      },
    },
    env.financeMutationAdapter
  );

  const cancelRes = await cancelOperationWithSettlementWithAdapter(
    {
      complexId: 'comp_a',
      operationId: opRes.operationId,
      operatorId: 'uid_operator_a',
      policy: 'refund_deposit',
      refundPaymentMethod: 'cash',
      idempotencyKey: 'cancel_proj_4',
    },
    env.financeMutationAdapter
  );

  assert.equal(cancelRes.success, true);
  assert.equal(cancelRes.projectionSyncWarning, undefined);

  // 1. Directorio materializado actualizado
  const dirAfter = env.getRaw(USERS_DIRECTORY_COLLECTION, dirId);
  assert.equal(dirAfter?.bookingSummaries?.[bookingId]?.c, 1);
  assert.equal(dirAfter?.associatedCount, 0);
  assert.equal(dirAfter?.organizedCount, 0);
  assert.equal(dirAfter?.playedCount, 0);

  const pageAfter = await fetchUsersDirectoryPage({
    complexId: 'comp_a',
    adapter: env.queryAdapter,
    forceRefresh: true,
    now: refNow,
  });
  const rowAfter = pageAfter.items.find((i) => i.clientId === clientId);
  assert.ok(rowAfter);
  assert.equal(rowAfter?.jugados, 0);
  assert.equal(rowAfter?.rawDoc.associatedCount, 0);

  // 2. Buckets KPI de Usuarios actualizados (total y hoy)
  const kpiTotalAfter = await fetchUsersPeriodKpis({
    complexId: 'comp_a',
    period: 'total',
    adapter: env.statsReadAdapter,
    forceRefresh: true,
    now: refNow,
  });
  assert.equal(kpiTotalAfter.snapshot.currentBucket.newUsersCount, 1);
  assert.equal(kpiTotalAfter.snapshot.currentBucket.activePlayersCount, 0);
  assert.equal(kpiTotalAfter.snapshot.currentBucket.organizersCount, 0);

  const kpiDayAfter = await fetchUsersPeriodKpis({
    complexId: 'comp_a',
    period: 'today',
    adapter: env.statsReadAdapter,
    forceRefresh: true,
    now: refNow,
  });
  assert.equal(kpiDayAfter.snapshot.currentBucket.activePlayersCount, 0);
  assert.equal(kpiDayAfter.snapshot.currentBucket.organizersCount, 0);

  // 3. Métricas del documento users actualizadas (y caché de cliente sincronizada)
  const userAfter = env.getRaw('users', clientId);
  assert.equal(userAfter?.totalBookings, 1);
  assert.equal(userAfter?.totalMatchesPlayed, 0);
  assert.equal(userAfter?.matches_played, 0);
  assert.equal(getCachedClientById('comp_a', clientId, { allowStale: true })?.totalMatchesPlayed, 0);
});

test('5. Falla de escritura a mitad de transacción -> Rollback completo sin estados parciales', async () => {
  const env = createTransactionalCancelTestEnv();
  seedComplex(env, 'comp_a');

  const clientId = await persistClientRegistrationWithAdapter(
    'comp_a',
    { name: 'Carlos Rollback', phone: '1144005566' },
    env.clientMutationAdapter
  );
  await saveProductWithAdapter(
    'comp_a',
    {
      id: 'prod_rb',
      name: 'Pelota',
      categoryId: 'Accesorios',
      price: 5000,
      purchasePrice: 2000,
      stock: 8,
      status: 'activo',
    },
    env.catalogMutationAdapter
  );

  const bookingId = await createBookingWithAdapter(
    {
      complexId: 'comp_a',
      courtName: 'Cancha 1',
      courtId: 'c_1',
      date: '2026-11-22',
      startTime: '19:00',
      endTime: '20:00',
      price: 15000,
      deposit: 5000,
      status: 'confirmado',
      userId: clientId,
      userName: 'Carlos Rollback',
      userPhone: '1144005566',
    },
    env.bookingMutationAdapter
  );

  // Operación con seña cobrada + deuda CC + reserva + locks + ítem de producto
  const opId = 'op_rollback_5';
  const lockId = buildBookingLockDocId('comp_a', 'c_1', '2026-11-22');
  env.seed('operations', opId, {
    id: opId,
    complexId: 'comp_a',
    operationType: 'court_booking',
    bookingId,
    ticketCode: 'T-26-000555',
    userId: clientId,
    userName: 'Carlos Rollback',
    userPhone: '1144005566',
    contractualAmount: 15000,
    totalCollected: 5000,
    totalRefunded: 0,
    netCollected: 5000,
    retainedAmount: 0,
    amountPending: 10000,
    paymentStatus: 'partial',
    status: 'confirmado',
    currentAccountDebtAmount: 4000,
    items: [{ productId: 'prod_rb', name: 'Pelota', quantity: 2, unitPrice: 5000, subtotal: 10000 }],
  });
  await env.clientMutationAdapter.updateClientFields(clientId, { debt: 4000 });

  const movCountBefore = env.listCol('financial_movements').length;
  const invCountBefore = env.listCol('inventory_movements').length;
  const lockBefore = env.getRaw('booking_locks', lockId);
  const opBefore = env.getRaw('operations', opId);
  const bookingBefore = env.getRaw('bookings', bookingId);

  // Inyectar error justo al intentar confirmar la escritura en booking_locks (después de operations, movement, idempotency, users y bookings)
  env.setFailOnTxCommitWrite((_op, colName) => {
    if (colName === 'booking_locks') {
      return new Error('Simulated mid-transaction lock write failure');
    }
    return null;
  });

  await assert.rejects(
    () =>
      cancelOperationWithSettlementWithAdapter(
        {
          complexId: 'comp_a',
          operationId: opId,
          operatorId: 'uid_operator_a',
          policy: 'refund_deposit',
          refundPaymentMethod: 'cash',
          idempotencyKey: 'cancel_rb_5',
        },
        env.financeMutationAdapter
      ),
    /Simulated mid-transaction lock write failure/
  );

  // Rollback completo verificado en todas las colecciones
  assert.deepEqual(env.getRaw('operations', opId), opBefore);
  assert.deepEqual(env.getRaw('bookings', bookingId), bookingBefore);
  assert.deepEqual(env.getRaw('booking_locks', lockId), lockBefore);
  assert.equal(env.getRaw('users', clientId)?.debt, 4000);
  assert.equal(env.getRaw('products', 'prod_rb')?.stock, 8);
  assert.equal(env.getRaw('idempotency_keys', 'cancel_rb_5'), null);
  assert.equal(env.listCol('financial_movements').length, movCountBefore);
  assert.equal(env.listCol('inventory_movements').length, invCountBefore);
});

test('6. Caché intacta cuando falla la transacción (incluyendo deuda CC, operación, producto y reserva)', async () => {
  const env = createTransactionalCancelTestEnv();
  seedComplex(env, 'comp_a');

  const clientId = 'cli_cache_6';
  env.seed('users', clientId, {
    id: clientId,
    complexId: 'comp_a',
    name: 'Elena Caché',
    phone: '1133006677',
    debt: 9000,
    isClient: true,
  });
  upsertClientInCache('comp_a', {
    id: clientId,
    complexId: 'comp_a',
    name: 'Elena Caché',
    phone: '1133006677',
    debt: 9000,
  });

  env.seed('products', 'prod_cache_6', {
    id: 'prod_cache_6',
    complexId: 'comp_a',
    name: 'Isotónica',
    price: 3000,
    stock: 12,
    status: 'activo',
    batches: [{ batchId: 'b_1', quantity: 12, unitCost: 1500, createdAt: '2026-11-01T10:00:00Z' }],
  });
  upsertProductInCache('comp_a', {
    id: 'prod_cache_6',
    complexId: 'comp_a',
    name: 'Isotónica',
    price: 3000,
    stock: 12,
    status: 'activo',
  });

  const bookingId = 'bk_cache_6';
  env.seed('bookings', bookingId, {
    id: bookingId,
    complexId: 'comp_a',
    courtId: 'c_1',
    date: '2026-11-23',
    startTime: '15:00',
    endTime: '16:00',
    status: 'confirmado',
    paymentStatus: 'partial',
    userId: clientId,
    userName: 'Elena Caché',
  });
  upsertBookingInCache('comp_a', {
    id: bookingId,
    complexId: 'comp_a',
    courtId: 'c_1',
    date: '2026-11-23',
    startTime: '15:00',
    endTime: '16:00',
    status: 'confirmado',
    paymentStatus: 'partial',
  });
  await fetchBookingsInDateRange('comp_a', '2026-11-23', '2026-11-23', {
    adapter: env.queryAdapter,
  });

  const opId = 'op_cache_6';
  const opPayload = {
    id: opId,
    complexId: 'comp_a',
    operationType: 'pos_sale',
    bookingId,
    ticketCode: 'T-26-000666',
    userId: clientId,
    userName: 'Elena Caché',
    contractualAmount: 15000,
    totalCollected: 6000,
    totalRefunded: 0,
    netCollected: 6000,
    retainedAmount: 0,
    amountPending: 9000,
    paymentStatus: 'partial',
    status: 'confirmado',
    currentAccountDebtAmount: 9000,
    items: [{ productId: 'prod_cache_6', name: 'Isotónica', quantity: 3, unitPrice: 3000, subtotal: 9000 }],
  };
  env.seed('operations', opId, opPayload);
  upsertFinanceEntityInCache('comp_a', 'operations', opPayload);

  // Fallar cuando se intenta actualizar el stock de products (después de haber escrito users.debt!)
  env.setFailOnTxCommitWrite((_op, colName) => {
    if (colName === 'products') {
      return new Error('Simulated TX failure on products after users write');
    }
    return null;
  });

  await assert.rejects(
    () =>
      cancelOperationWithSettlementWithAdapter(
        {
          complexId: 'comp_a',
          operationId: opId,
          operatorId: 'uid_operator_a',
          policy: 'refund_deposit',
          refundPaymentMethod: 'cash',
          idempotencyKey: 'cancel_cache_fail_6',
        },
        env.financeMutationAdapter
      ),
    /Simulated TX failure on products/
  );

  // Bug histórico corregido: patchClientDebtInCache ya no muta dentro de TX!
  assert.equal(getCachedClientById('comp_a', clientId, { allowStale: true })?.debt, 9000);
  assert.equal(getCachedCommercialProducts('comp_a')[0].stock, 12);
  const opCached = findCachedOperationById(opId, 'comp_a', { allowStale: true });
  assert.equal(opCached?.paymentStatus, 'partial');
  assert.equal(opCached?.status, 'confirmado');
  assert.equal(opCached?.currentAccountDebtAmount, 9000);
  const bkRange = getCachedRawBookingsCoveringRange('comp_a', '2026-11-23', '2026-11-23', {
    includeStaleData: true,
  });
  const cachedBk = bkRange.rawRecords.find((b) => b.id === bookingId);
  assert.equal(cachedBk?.status, 'confirmado');
});

test('7. Reintento con la misma idempotencyKey -> respuesta idempotente sin duplicados ni doble descuento', async () => {
  const env = createTransactionalCancelTestEnv();
  seedComplex(env, 'comp_a');

  const clientId = await persistClientRegistrationWithAdapter(
    'comp_a',
    { name: 'Diego Retry', phone: '1122007788' },
    env.clientMutationAdapter
  );
  await saveProductWithAdapter(
    'comp_a',
    {
      id: 'prod_retry_7',
      name: 'Agua',
      categoryId: 'Bebidas',
      price: 1500,
      purchasePrice: 700,
      stock: 10,
      status: 'activo',
    },
    env.catalogMutationAdapter
  );

  const ticket = await executePOSSaleWithAdapter(
    {
      complexId: 'comp_a',
      items: [{ productId: 'prod_retry_7', name: 'Agua', quantity: 2, unitPrice: 1500, subtotal: 3000 }],
      payments: [
        { amount: 1500, method: 'efectivo' },
        { amount: 1500, method: 'fiado' },
      ],
      total: 3000,
      userId: clientId,
      userName: 'Diego Retry',
      userPhone: '1122007788',
      idempotencyKey: 'sale_retry_7',
    },
    env.financeMutationAdapter
  );
  const opDoc = env.listCol('operations').find((o) => o.ticketCode === ticket)!;
  assert.equal(env.getRaw('products', 'prod_retry_7')?.stock, 8);
  assert.equal(env.getRaw('users', clientId)?.debt, 1500);

  const params = {
    complexId: 'comp_a',
    operationId: opDoc.id,
    operatorId: 'uid_operator_a',
    policy: 'refund_deposit' as const,
    refundPaymentMethod: 'cash' as const,
    idempotencyKey: 'cancel_retry_key_7',
    notes: 'Reintento seguro',
  };

  const first = await cancelOperationWithSettlementWithAdapter(params, env.financeMutationAdapter);
  const movCountAfterFirst = env.listCol('financial_movements').length;
  const invCountAfterFirst = env.listCol('inventory_movements').length;

  const second = await cancelOperationWithSettlementWithAdapter(params, env.financeMutationAdapter);

  assert.equal(second.success, true);
  assert.equal(second.paymentStatus, first.paymentStatus);
  assert.equal(second.refundMovementId, first.refundMovementId);
  assert.equal(second.alreadyProcessed, true);
  assert.equal(env.listCol('financial_movements').length, movCountAfterFirst);
  assert.equal(env.listCol('inventory_movements').length, invCountAfterFirst);
  assert.equal(env.getRaw('products', 'prod_retry_7')?.stock, 10);
  assert.equal(env.getRaw('users', clientId)?.debt, 0);
});

test('8. Reutilización de idempotencyKey con parámetros distintos -> Rechazo explícito (MISMATCH_ERROR)', async () => {
  const env = createTransactionalCancelTestEnv();
  seedComplex(env, 'comp_a');

  env.seed('operations', 'op_mismatch_a', {
    id: 'op_mismatch_a',
    complexId: 'comp_a',
    operationType: 'court_booking',
    ticketCode: 'T-26-000801',
    contractualAmount: 10000,
    totalCollected: 6000,
    totalRefunded: 0,
    netCollected: 6000,
    retainedAmount: 0,
    amountPending: 4000,
    paymentStatus: 'partial',
    currentAccountDebtAmount: 0,
  });
  env.seed('operations', 'op_mismatch_b', {
    id: 'op_mismatch_b',
    complexId: 'comp_a',
    operationType: 'court_booking',
    ticketCode: 'T-26-000802',
    contractualAmount: 10000,
    totalCollected: 6000,
    totalRefunded: 0,
    netCollected: 6000,
    retainedAmount: 0,
    amountPending: 4000,
    paymentStatus: 'partial',
    currentAccountDebtAmount: 0,
  });

  const first = await cancelOperationWithSettlementWithAdapter(
    {
      complexId: 'comp_a',
      operationId: 'op_mismatch_a',
      operatorId: 'uid_operator_a',
      policy: 'partial_refund',
      refundAmount: 2000,
      refundPaymentMethod: 'cash',
      idempotencyKey: 'shared_cancel_key_8',
    },
    env.financeMutationAdapter
  );
  assert.equal(first.success, true);

  // Distinto monto parcial
  await assert.rejects(
    () =>
      cancelOperationWithSettlementWithAdapter(
        {
          complexId: 'comp_a',
          operationId: 'op_mismatch_a',
          operatorId: 'uid_operator_a',
          policy: 'partial_refund',
          refundAmount: 3500,
          refundPaymentMethod: 'cash',
          idempotencyKey: 'shared_cancel_key_8',
        },
        env.financeMutationAdapter
      ),
    /idempotencia.*parámetros distintos/i
  );

  // Distinta política (retain_deposit => amount 0)
  await assert.rejects(
    () =>
      cancelOperationWithSettlementWithAdapter(
        {
          complexId: 'comp_a',
          operationId: 'op_mismatch_a',
          operatorId: 'uid_operator_a',
          policy: 'retain_deposit',
          idempotencyKey: 'shared_cancel_key_8',
        },
        env.financeMutationAdapter
      ),
    /idempotencia.*parámetros distintos/i
  );

  // Distinto medio de devolución
  await assert.rejects(
    () =>
      cancelOperationWithSettlementWithAdapter(
        {
          complexId: 'comp_a',
          operationId: 'op_mismatch_a',
          operatorId: 'uid_operator_a',
          policy: 'partial_refund',
          refundAmount: 2000,
          refundPaymentMethod: 'transfer',
          idempotencyKey: 'shared_cancel_key_8',
        },
        env.financeMutationAdapter
      ),
    /idempotencia.*parámetros distintos/i
  );

  // Distinta operación
  await assert.rejects(
    () =>
      cancelOperationWithSettlementWithAdapter(
        {
          complexId: 'comp_a',
          operationId: 'op_mismatch_b',
          operatorId: 'uid_operator_a',
          policy: 'partial_refund',
          refundAmount: 2000,
          refundPaymentMethod: 'cash',
          idempotencyKey: 'shared_cancel_key_8',
        },
        env.financeMutationAdapter
      ),
    /idempotencia.*parámetros distintos/i
  );

  // op_mismatch_b intacta y sin movimientos adicionales
  assert.equal(env.getRaw('operations', 'op_mismatch_b')?.paymentStatus, 'partial');
  assert.equal(env.listCol('financial_movements').length, 1);
});

test('9. Aislamiento multi-complejo (comp_a vs comp_b): rechazo estricto y cero fuga de caché/lecturas cruzadas', async () => {
  const env = createTransactionalCancelTestEnv();
  seedComplex(env, 'comp_a');
  seedComplex(env, 'comp_b');

  env.seed('users', 'cli_b_9', {
    id: 'cli_b_9',
    complexId: 'comp_b',
    name: 'Cliente B',
    phone: '1199887766',
    debt: 5000,
  });
  env.seed('bookings', 'bk_b_9', {
    id: 'bk_b_9',
    complexId: 'comp_b',
    courtId: 'c_1',
    date: '2026-11-24',
    startTime: '19:00',
    endTime: '20:00',
    status: 'confirmado',
    userId: 'cli_b_9',
  });
  env.seed('operations', 'op_b_9', {
    id: 'op_b_9',
    complexId: 'comp_b',
    operationType: 'court_booking',
    bookingId: 'bk_b_9',
    userId: 'cli_b_9',
    ticketCode: 'T-26-000999',
    contractualAmount: 10000,
    totalCollected: 5000,
    totalRefunded: 0,
    netCollected: 5000,
    retainedAmount: 0,
    amountPending: 5000,
    paymentStatus: 'partial',
    currentAccountDebtAmount: 5000,
  });

  // Activar vigilancia sobre lecturas/escrituras fuera de comp_a
  env.setProtectedComplexId('comp_a');
  const txStartedBefore = env.metrics.txStarted;

  await assert.rejects(
    () =>
      cancelOperationWithSettlementWithAdapter(
        {
          complexId: 'comp_a',
          operationId: 'op_b_9',
          operatorId: 'uid_operator_a',
          policy: 'refund_deposit',
          refundPaymentMethod: 'cash',
          idempotencyKey: 'cross_tenant_cancel_9',
        },
        env.financeMutationAdapter
      ),
    /no pertenece al complejo activo/i
  );

  // Ni siquiera debe abrir transacción ni leer cliente/reserva/locks del complejo B ni contaminar caché
  assert.equal(env.metrics.txStarted, txStartedBefore);
  assert.deepEqual(env.metrics.foreignComplexWrites, []);
  assert.equal(env.metrics.foreignComplexReads.length, 1, 'Solo el fetchDoc de precheck inspecciona op_b_9, sin leer users/bookings de comp_b');
  assert.equal(findCachedOperationById('op_b_9', 'comp_b', { allowStale: true }), null);
  assert.equal(findCachedOperationById('op_b_9', 'comp_a', { allowStale: true }), null);
  assert.equal(env.getRaw('operations', 'op_b_9')?.paymentStatus, 'partial');
  assert.equal(env.getRaw('bookings', 'bk_b_9')?.status, 'confirmado');
  assert.equal(env.getRaw('users', 'cli_b_9')?.debt, 5000);
});

test('10. Falla de sincronización de proyección de Usuarios luego del commit -> financiero confirmado, error visible y sin reintentos duplicados', async () => {
  const env = createTransactionalCancelTestEnv();
  seedComplex(env, 'comp_a');

  const clientId = await persistClientRegistrationWithAdapter(
    'comp_a',
    { name: 'Laura Desync', phone: '1111002299' },
    env.clientMutationAdapter
  );
  const bookingId = await createBookingWithAdapter(
    {
      complexId: 'comp_a',
      courtName: 'Cancha 1',
      courtId: 'c_1',
      date: '2026-11-25',
      startTime: '21:00',
      endTime: '22:00',
      price: 20000,
      deposit: 8000,
      status: 'confirmado',
      userId: clientId,
      userName: 'Laura Desync',
      userPhone: '1111002299',
    },
    env.bookingMutationAdapter
  );
  const opRes = await createOperationWithInitialPaymentWithAdapter(
    {
      complexId: 'comp_a',
      operationType: 'court_booking',
      bookingId,
      userId: clientId,
      userName: 'Laura Desync',
      userPhone: '1111002299',
      contractualAmount: 20000,
      operatorId: 'uid_operator_a',
      initialPayment: {
        amount: 8000,
        paymentMethod: 'cash',
        idempotencyKey: 'init_proj_fail_10',
      },
    },
    env.financeMutationAdapter
  );

  // Simular caída de escritura en proyección de Usuarios luego del commit financiero
  env.setFailOnProjectionWrite((colName) => {
    if (colName === USERS_DIRECTORY_COLLECTION || colName === USERS_STATS_BUCKETS_COLLECTION) {
      return new Error('Simulated Firestore projection write outage');
    }
    return null;
  });

  const capturedErrors: any[] = [];
  const origConsoleError = console.error;
  console.error = (...args: any[]) => {
    capturedErrors.push(args);
  };

  let cancelRes: Awaited<ReturnType<typeof cancelOperationWithSettlementWithAdapter>>;
  try {
    cancelRes = await cancelOperationWithSettlementWithAdapter(
      {
        complexId: 'comp_a',
        operationId: opRes.operationId,
        operatorId: 'uid_operator_a',
        policy: 'refund_deposit',
        refundPaymentMethod: 'cash',
        idempotencyKey: 'cancel_proj_fail_10',
      },
      env.financeMutationAdapter
    );
  } finally {
    console.error = origConsoleError;
  }

  // 1. La operación financiera NO se reporta fallida (evita reintentos erróneos de devolución)
  assert.equal(cancelRes.success, true);
  assert.equal(cancelRes.paymentStatus, 'fully_refunded');
  assert.ok(cancelRes.refundMovementId);

  // 2. El fallo NO queda oculto: se registra explícitamente por log y warning de retorno
  assert.ok(
    cancelRes.projectionSyncWarning &&
      /Simulated Firestore projection write outage/.test(cancelRes.projectionSyncWarning),
    'Debe reportar advertencia explícita de proyección sin revertir el resultado financiero'
  );
  assert.ok(
    capturedErrors.some((args) =>
      String(args[0] || '').includes('falló la sincronización de proyección de Usuarios')
    ),
    'Debe emitir console.error explícito ante fallo de proyección post-commit'
  );

  // 3. El estado financiero, reserva y lock quedaron confirmados en Firestore
  assert.equal(env.getRaw('operations', opRes.operationId)?.status, 'cancelado');
  assert.equal(env.getRaw('operations', opRes.operationId)?.paymentStatus, 'fully_refunded');
  assert.equal(env.getRaw('bookings', bookingId)?.status, 'cancelado');
  const lockAfter = env.getRaw('booking_locks', buildBookingLockDocId('comp_a', 'c_1', '2026-11-25'));
  assert.equal(lockAfter?.bookings?.[bookingId], undefined);

  const refundMovsBeforeRetry = env
    .listCol('financial_movements')
    .filter((m) => m.category === 'refund');
  assert.equal(refundMovsBeforeRetry.length, 1);

  // 4. Si aún con el warning el consumidor reintentara con la misma idempotencyKey, no duplica devolución
  const retryRes = await cancelOperationWithSettlementWithAdapter(
    {
      complexId: 'comp_a',
      operationId: opRes.operationId,
      operatorId: 'uid_operator_a',
      policy: 'refund_deposit',
      refundPaymentMethod: 'cash',
      idempotencyKey: 'cancel_proj_fail_10',
    },
    env.financeMutationAdapter
  );
  assert.equal(retryRes.alreadyProcessed, true);
  assert.equal(retryRes.refundMovementId, cancelRes.refundMovementId);
  assert.equal(
    env.listCol('financial_movements').filter((m) => m.category === 'refund').length,
    1
  );
});

test('11. Reingreso sobre partial_refunded con clave diferente -> rechazado sin segundo reembolso ni segundo restock (reintento exacto sigue funcionando)', async () => {
  const env = createTransactionalCancelTestEnv();
  seedComplex(env, 'comp_a');

  await saveProductWithAdapter(
    'comp_a',
    {
      id: 'prod_partial_11',
      name: 'Cerveza',
      categoryId: 'Bebidas',
      price: 2500,
      purchasePrice: 1200,
      stock: 10,
      status: 'activo',
    },
    env.catalogMutationAdapter
  );

  const ticket = await executePOSSaleWithAdapter(
    {
      complexId: 'comp_a',
      items: [{ productId: 'prod_partial_11', name: 'Cerveza', quantity: 2, unitPrice: 2500, subtotal: 5000 }],
      payments: [{ amount: 5000, method: 'efectivo' }],
      total: 5000,
      idempotencyKey: 'sale_partial_11',
    },
    env.financeMutationAdapter
  );
  const opDoc = env.listCol('operations').find((o) => o.ticketCode === ticket)!;
  assert.equal(env.getRaw('products', 'prod_partial_11')?.stock, 8);

  const first = await cancelOperationWithSettlementWithAdapter(
    {
      complexId: 'comp_a',
      operationId: opDoc.id,
      operatorId: 'uid_operator_a',
      policy: 'partial_refund',
      refundAmount: 2000,
      refundPaymentMethod: 'cash',
      idempotencyKey: 'cancel_partial_key_a',
    },
    env.financeMutationAdapter
  );
  assert.equal(first.success, true);
  assert.equal(first.paymentStatus, 'partial_refunded');
  assert.equal(env.getRaw('products', 'prod_partial_11')?.stock, 10);

  // Reintento legítimo con la MISMA clave -> sigue devolviendo respuesta idempotente
  const exactRetry = await cancelOperationWithSettlementWithAdapter(
    {
      complexId: 'comp_a',
      operationId: opDoc.id,
      operatorId: 'uid_operator_a',
      policy: 'partial_refund',
      refundAmount: 2000,
      refundPaymentMethod: 'cash',
      idempotencyKey: 'cancel_partial_key_a',
    },
    env.financeMutationAdapter
  );
  assert.equal(exactRetry.alreadyProcessed, true);
  assert.equal(exactRetry.refundMovementId, first.refundMovementId);

  // Reingreso con OTRA clave (refund_deposit) -> rechazado sin segundo reembolso ni segundo restock
  await assert.rejects(
    () =>
      cancelOperationWithSettlementWithAdapter(
        {
          complexId: 'comp_a',
          operationId: opDoc.id,
          operatorId: 'uid_operator_a',
          policy: 'refund_deposit',
          refundPaymentMethod: 'cash',
          idempotencyKey: 'cancel_partial_key_b',
        },
        env.financeMutationAdapter
      ),
    /ya está cancelada/i
  );

  // También rechazado con otro partial_refund y nueva clave
  await assert.rejects(
    () =>
      cancelOperationWithSettlementWithAdapter(
        {
          complexId: 'comp_a',
          operationId: opDoc.id,
          operatorId: 'uid_operator_a',
          policy: 'partial_refund',
          refundAmount: 1000,
          refundPaymentMethod: 'cash',
          idempotencyKey: 'cancel_partial_key_c',
        },
        env.financeMutationAdapter
      ),
    /ya está cancelada/i
  );

  const opAfter = env.getRaw('operations', opDoc.id);
  assert.equal(opAfter?.paymentStatus, 'partial_refunded');
  assert.equal(opAfter?.totalRefunded, 2000);
  assert.equal(opAfter?.retainedAmount, 3000);
  assert.equal(env.getRaw('products', 'prod_partial_11')?.stock, 10);
  assert.equal(
    env.listCol('financial_movements').filter((m) => m.category === 'refund').length,
    1
  );
  assert.equal(
    env.listCol('inventory_movements').filter((m) => m.type === 'restock').length,
    1
  );
});

test('12. Reingreso con status === cancelado y operación sin idempotencyKey -> rechazados sin duplicar efectos', async () => {
  const env = createTransactionalCancelTestEnv();
  seedComplex(env, 'comp_a');

  // Caso A: operación marcada con status: 'cancelado' aunque paymentStatus sea 'partial'
  env.seed('operations', 'op_status_cancel_12a', {
    id: 'op_status_cancel_12a',
    complexId: 'comp_a',
    operationType: 'court_booking',
    ticketCode: 'T-26-001201',
    contractualAmount: 10000,
    totalCollected: 4000,
    totalRefunded: 0,
    netCollected: 4000,
    retainedAmount: 0,
    amountPending: 6000,
    paymentStatus: 'partial',
    status: 'cancelado',
    currentAccountDebtAmount: 0,
  });

  await assert.rejects(
    () =>
      cancelOperationWithSettlementWithAdapter(
        {
          complexId: 'comp_a',
          operationId: 'op_status_cancel_12a',
          operatorId: 'uid_operator_a',
          policy: 'refund_deposit',
          refundPaymentMethod: 'cash',
          idempotencyKey: 'cancel_status_flag_12a',
        },
        env.financeMutationAdapter
      ),
    /ya está cancelada/i
  );
  assert.equal(env.getRaw('operations', 'op_status_cancel_12a')?.totalRefunded, 0);
  assert.equal(env.listCol('financial_movements').length, 0);

  // Caso B: primera cancelación SIN idempotencyKey -> segunda cancelación (sin clave o con clave) rechazada
  env.seed('operations', 'op_nokey_12b', {
    id: 'op_nokey_12b',
    complexId: 'comp_a',
    operationType: 'court_booking',
    ticketCode: 'T-26-001202',
    contractualAmount: 10000,
    totalCollected: 3000,
    totalRefunded: 0,
    netCollected: 3000,
    retainedAmount: 0,
    amountPending: 7000,
    paymentStatus: 'partial',
    status: 'confirmado',
    currentAccountDebtAmount: 0,
  });

  const first = await cancelOperationWithSettlementWithAdapter(
    {
      complexId: 'comp_a',
      operationId: 'op_nokey_12b',
      operatorId: 'uid_operator_a',
      policy: 'retain_deposit',
    },
    env.financeMutationAdapter
  );
  assert.equal(first.success, true);
  assert.equal(first.paymentStatus, 'cancelled_retained');

  await assert.rejects(
    () =>
      cancelOperationWithSettlementWithAdapter(
        {
          complexId: 'comp_a',
          operationId: 'op_nokey_12b',
          operatorId: 'uid_operator_a',
          policy: 'refund_deposit',
          refundPaymentMethod: 'cash',
        },
        env.financeMutationAdapter
      ),
    /ya está cancelada/i
  );
  await assert.rejects(
    () =>
      cancelOperationWithSettlementWithAdapter(
        {
          complexId: 'comp_a',
          operationId: 'op_nokey_12b',
          operatorId: 'uid_operator_a',
          policy: 'retain_deposit',
          idempotencyKey: 'late_key_12b',
        },
        env.financeMutationAdapter
      ),
    /ya está cancelada/i
  );
  assert.equal(env.getRaw('operations', 'op_nokey_12b')?.paymentStatus, 'cancelled_retained');
  assert.equal(env.listCol('financial_movements').length, 0);
});

test('13. Producto perteneciente a otro complejo al cancelar -> aborta atómicamente sin mutar producto ajeno ni operación', async () => {
  const env = createTransactionalCancelTestEnv();
  seedComplex(env, 'comp_a');
  seedComplex(env, 'comp_b');

  env.seed('products', 'prod_foreign_b', {
    id: 'prod_foreign_b',
    complexId: 'comp_b',
    name: 'Pelota Ajena',
    price: 4000,
    stock: 15,
    status: 'activo',
    batches: [{ batchId: 'b_foreign', quantity: 15, unitCost: 2000, createdAt: '2026-11-01T10:00:00Z' }],
  });

  env.seed('operations', 'op_foreign_prod_13', {
    id: 'op_foreign_prod_13',
    complexId: 'comp_a',
    operationType: 'pos_sale',
    ticketCode: 'T-26-001301',
    contractualAmount: 8000,
    totalCollected: 8000,
    totalRefunded: 0,
    netCollected: 8000,
    retainedAmount: 0,
    amountPending: 0,
    paymentStatus: 'paid',
    status: 'confirmado',
    currentAccountDebtAmount: 0,
    items: [{ productId: 'prod_foreign_b', name: 'Pelota Ajena', quantity: 2, unitPrice: 4000, subtotal: 8000 }],
  });

  env.setProtectedComplexId('comp_a');

  await assert.rejects(
    () =>
      cancelOperationWithSettlementWithAdapter(
        {
          complexId: 'comp_a',
          operationId: 'op_foreign_prod_13',
          operatorId: 'uid_operator_a',
          policy: 'refund_deposit',
          refundPaymentMethod: 'cash',
          idempotencyKey: 'cancel_foreign_prod_13',
        },
        env.financeMutationAdapter
      ),
    /no pertenece al complejo/i
  );

  // Ninguna escritura cross-complex ni cancelación parcial
  assert.deepEqual(env.metrics.foreignComplexWrites, []);
  assert.equal(env.getRaw('products', 'prod_foreign_b')?.stock, 15);
  assert.equal(env.getRaw('operations', 'op_foreign_prod_13')?.paymentStatus, 'paid');
  assert.equal(env.getRaw('operations', 'op_foreign_prod_13')?.status, 'confirmado');
  assert.equal(env.listCol('financial_movements').length, 0);
  assert.equal(env.listCol('inventory_movements').length, 0);
});

test('14. Falla de syncUserMetricsWithBookings post-commit -> aparece en projectionSyncWarning sin revertir lo financiero', async () => {
  const env = createTransactionalCancelTestEnv();
  seedComplex(env, 'comp_a');

  const clientId = await persistClientRegistrationWithAdapter(
    'comp_a',
    { name: 'Pablo Métricas', phone: '1155008899' },
    env.clientMutationAdapter
  );
  const bookingId = await createBookingWithAdapter(
    {
      complexId: 'comp_a',
      courtName: 'Cancha 1',
      courtId: 'c_1',
      date: '2026-11-26',
      startTime: '19:00',
      endTime: '20:00',
      price: 16000,
      deposit: 6000,
      status: 'confirmado',
      userId: clientId,
      userName: 'Pablo Métricas',
      userPhone: '1155008899',
    },
    env.bookingMutationAdapter
  );
  const opRes = await createOperationWithInitialPaymentWithAdapter(
    {
      complexId: 'comp_a',
      operationType: 'court_booking',
      bookingId,
      userId: clientId,
      userName: 'Pablo Métricas',
      userPhone: '1155008899',
      contractualAmount: 16000,
      operatorId: 'uid_operator_a',
      initialPayment: {
        amount: 6000,
        paymentMethod: 'cash',
        idempotencyKey: 'init_metrics_fail_14',
      },
    },
    env.financeMutationAdapter
  );

  // Simular fallo real dentro de syncUserMetricsWithBookingsWithAdapter al actualizar users/{uid}
  const origUpdateDoc = env.bookingMutationAdapter.updateDoc;
  env.bookingMutationAdapter.updateDoc = async (colName, docId, patch) => {
    if (colName === 'users' && docId === clientId) {
      throw new Error('Simulated metrics update outage on users');
    }
    return origUpdateDoc(colName, docId, patch);
  };

  const capturedErrors: any[] = [];
  const origConsoleError = console.error;
  console.error = (...args: any[]) => {
    capturedErrors.push(args);
  };

  let cancelRes: Awaited<ReturnType<typeof cancelOperationWithSettlementWithAdapter>>;
  try {
    cancelRes = await cancelOperationWithSettlementWithAdapter(
      {
        complexId: 'comp_a',
        operationId: opRes.operationId,
        operatorId: 'uid_operator_a',
        policy: 'refund_deposit',
        refundPaymentMethod: 'cash',
        idempotencyKey: 'cancel_metrics_fail_14',
      },
      env.financeMutationAdapter
    );
  } finally {
    console.error = origConsoleError;
    env.bookingMutationAdapter.updateDoc = origUpdateDoc;
  }

  assert.equal(cancelRes.success, true);
  assert.equal(cancelRes.paymentStatus, 'fully_refunded');
  assert.ok(cancelRes.refundMovementId);
  assert.ok(
    cancelRes.projectionSyncWarning &&
      /metrics:.*Simulated metrics update outage on users/.test(cancelRes.projectionSyncWarning),
    'El fallo de syncUserMetricsWithBookings debe propagarse a projectionSyncWarning'
  );
  assert.ok(
    capturedErrors.some((args) =>
      String(args[0] || '').includes('falló la actualización de métricas de Usuarios')
    )
  );
  assert.equal(env.getRaw('operations', opRes.operationId)?.status, 'cancelado');
  assert.equal(env.getRaw('bookings', bookingId)?.status, 'cancelado');
  assert.equal(
    env.listCol('financial_movements').filter((m) => m.category === 'refund').length,
    1
  );
});

test('15. Caché obsoleta de operación (debt: 0 en caché vs debt: 4500 en Firestore) y error de lectura de users -> consistencia de deuda', async () => {
  const env = createTransactionalCancelTestEnv();
  seedComplex(env, 'comp_a');

  const clientId = await persistClientRegistrationWithAdapter(
    'comp_a',
    { name: 'Lucía Deuda Stale', phone: '1144001199' },
    env.clientMutationAdapter
  );
  // Resetear caché de clientes para simular que el cliente NO está en caché al momento de cancelar
  resetClientsQueryStateForTests();

  env.seed('users', clientId, {
    id: clientId,
    complexId: 'comp_a',
    name: 'Lucía Deuda Stale',
    phone: '1144001199',
    debt: 4500,
    isClient: true,
  });

  const opId = 'op_stale_debt_15';
  env.seed('operations', opId, {
    id: opId,
    complexId: 'comp_a',
    operationType: 'pos_sale',
    ticketCode: 'T-26-001501',
    userId: clientId,
    userName: 'Lucía Deuda Stale',
    contractualAmount: 7500,
    totalCollected: 3000,
    totalRefunded: 0,
    netCollected: 3000,
    retainedAmount: 0,
    amountPending: 4500,
    paymentStatus: 'partial',
    status: 'confirmado',
    currentAccountDebtAmount: 4500,
  });

  // Inyectar copia obsoleta en caché con currentAccountDebtAmount: 0
  upsertFinanceEntityInCache('comp_a', 'operations', {
    id: opId,
    complexId: 'comp_a',
    operationType: 'pos_sale',
    ticketCode: 'T-26-001501',
    userId: clientId,
    contractualAmount: 7500,
    totalCollected: 3000,
    amountPending: 0,
    paymentStatus: 'paid',
    currentAccountDebtAmount: 0,
  });

  // Subcaso A: si la lectura de users falla dentro de la TX (ej. permission-denied transitorio), debe abortar y NO extinguir deuda dejando users.debt huérfano
  env.setFailOnTxRead((colName, docId) => {
    if (colName === 'users' && docId === clientId) {
      return Object.assign(new Error('permission-denied: transient read failure'), {
        code: 'permission-denied',
      });
    }
    return null;
  });

  await assert.rejects(
    () =>
      cancelOperationWithSettlementWithAdapter(
        {
          complexId: 'comp_a',
          operationId: opId,
          operatorId: 'uid_operator_a',
          policy: 'retain_deposit',
          idempotencyKey: 'cancel_stale_fail_15',
        },
        env.financeMutationAdapter
      ),
    /permission-denied/i
  );
  assert.equal(env.getRaw('operations', opId)?.currentAccountDebtAmount, 4500);
  assert.equal(env.getRaw('users', clientId)?.debt, 4500);

  // Subcaso B: al resolverse el error de lectura, pese a caché obsoleta (debt: 0), la TX lee el saldo real y extingue ambas deudas
  env.setFailOnTxRead(null);
  const res = await cancelOperationWithSettlementWithAdapter(
    {
      complexId: 'comp_a',
      operationId: opId,
      operatorId: 'uid_operator_a',
      policy: 'retain_deposit',
      idempotencyKey: 'cancel_stale_ok_15',
    },
    env.financeMutationAdapter
  );
  assert.equal(res.success, true);
  assert.equal(env.getRaw('operations', opId)?.currentAccountDebtAmount, 0);
  assert.equal(env.getRaw('users', clientId)?.debt, 0);
  // Como el cliente no estaba en caché previo al reset, no debe quedar deuda obsoleta cacheada
  assert.equal(getCachedClientById('comp_a', clientId, { allowStale: true }), null);
});

test('16. Estado IN_PROGRESS en idempotency_keys -> rechazo explícito sin mutaciones ni duplicados', async () => {
  const env = createTransactionalCancelTestEnv();
  seedComplex(env, 'comp_a');

  env.seed('operations', 'op_inprog_16', {
    id: 'op_inprog_16',
    complexId: 'comp_a',
    operationType: 'court_booking',
    ticketCode: 'T-26-001601',
    contractualAmount: 12000,
    totalCollected: 5000,
    totalRefunded: 0,
    netCollected: 5000,
    retainedAmount: 0,
    amountPending: 7000,
    paymentStatus: 'partial',
    status: 'confirmado',
    currentAccountDebtAmount: 0,
  });

  env.seed('idempotency_keys', 'cancel_inprog_key_16', {
    idempotencyKey: 'cancel_inprog_key_16',
    complexId: 'comp_a',
    operationId: 'op_inprog_16',
    amount: 5000,
    paymentMethod: 'cash',
    flow: 'expense',
    status: 'processing',
  });

  await assert.rejects(
    () =>
      cancelOperationWithSettlementWithAdapter(
        {
          complexId: 'comp_a',
          operationId: 'op_inprog_16',
          operatorId: 'uid_operator_a',
          policy: 'refund_deposit',
          refundPaymentMethod: 'cash',
          idempotencyKey: 'cancel_inprog_key_16',
        },
        env.financeMutationAdapter
      ),
    /proceso por otra solicitud concurrente/i
  );

  assert.equal(env.getRaw('operations', 'op_inprog_16')?.paymentStatus, 'partial');
  assert.equal(env.getRaw('operations', 'op_inprog_16')?.status, 'confirmado');
  assert.equal(env.listCol('financial_movements').length, 0);
});

test('17. Dos intentos simultáneos (Promise.all) con misma idempotencyKey -> modelo OCC resuelve idempotencia sin duplicados', async () => {
  const env = createTransactionalCancelTestEnv();
  seedComplex(env, 'comp_a');

  const clientId = await persistClientRegistrationWithAdapter(
    'comp_a',
    { name: 'Concurrent Same Key', phone: '1188990011' },
    env.clientMutationAdapter
  );
  await saveProductWithAdapter(
    'comp_a',
    {
      id: 'prod_conc_same_17',
      name: 'Gatorade',
      categoryId: 'Bebidas',
      price: 2000,
      purchasePrice: 900,
      stock: 10,
      status: 'activo',
    },
    env.catalogMutationAdapter
  );

  const ticket = await executePOSSaleWithAdapter(
    {
      complexId: 'comp_a',
      items: [{ productId: 'prod_conc_same_17', name: 'Gatorade', quantity: 3, unitPrice: 2000, subtotal: 6000 }],
      payments: [
        { amount: 2000, method: 'efectivo' },
        { amount: 4000, method: 'fiado' },
      ],
      total: 6000,
      userId: clientId,
      userName: 'Concurrent Same Key',
      userPhone: '1188990011',
      idempotencyKey: 'sale_conc_17',
    },
    env.financeMutationAdapter
  );
  const opDoc = env.listCol('operations').find((o) => o.ticketCode === ticket)!;

  const params = {
    complexId: 'comp_a',
    operationId: opDoc.id,
    operatorId: 'uid_operator_a',
    policy: 'refund_deposit' as const,
    refundPaymentMethod: 'cash' as const,
    idempotencyKey: 'cancel_conc_same_17',
  };

  const [resA, resB] = await Promise.all([
    cancelOperationWithSettlementWithAdapter(params, env.financeMutationAdapter),
    cancelOperationWithSettlementWithAdapter(params, env.financeMutationAdapter),
  ]);

  assert.equal(resA.success, true);
  assert.equal(resB.success, true);
  assert.equal(resA.refundMovementId, resB.refundMovementId);
  assert.equal(
    [resA.alreadyProcessed === true, resB.alreadyProcessed === true].filter(Boolean).length,
    1,
    'Exactamente uno de los dos intentos simultáneos debe completar vía reintento idempotente OCC'
  );
  assert.ok(env.metrics.txConflicts >= 1, 'El modelo OCC en memoria debe detectar conflicto y reintentar');
  assert.equal(env.getRaw('products', 'prod_conc_same_17')?.stock, 10);
  assert.equal(env.getRaw('users', clientId)?.debt, 0);
  assert.equal(
    env.listCol('financial_movements').filter((m) => m.category === 'refund').length,
    1
  );
  assert.equal(
    env.listCol('inventory_movements').filter((m) => m.type === 'restock').length,
    1
  );
});

test('18. Dos intentos simultáneos (Promise.all) con claves distintas -> uno confirma y el segundo rechaza sin duplicar', async () => {
  const env = createTransactionalCancelTestEnv();
  seedComplex(env, 'comp_a');

  await saveProductWithAdapter(
    'comp_a',
    {
      id: 'prod_conc_diff_18',
      name: 'Barrita',
      categoryId: 'Snacks',
      price: 1500,
      purchasePrice: 700,
      stock: 10,
      status: 'activo',
    },
    env.catalogMutationAdapter
  );

  const ticket = await executePOSSaleWithAdapter(
    {
      complexId: 'comp_a',
      items: [{ productId: 'prod_conc_diff_18', name: 'Barrita', quantity: 2, unitPrice: 1500, subtotal: 3000 }],
      payments: [{ amount: 3000, method: 'efectivo' }],
      total: 3000,
      idempotencyKey: 'sale_conc_diff_18',
    },
    env.financeMutationAdapter
  );
  const opDoc = env.listCol('operations').find((o) => o.ticketCode === ticket)!;

  const outcomes = await Promise.allSettled([
    cancelOperationWithSettlementWithAdapter(
      {
        complexId: 'comp_a',
        operationId: opDoc.id,
        operatorId: 'uid_operator_a',
        policy: 'partial_refund',
        refundAmount: 1000,
        refundPaymentMethod: 'cash',
        idempotencyKey: 'cancel_conc_diff_18_a',
      },
      env.financeMutationAdapter
    ),
    cancelOperationWithSettlementWithAdapter(
      {
        complexId: 'comp_a',
        operationId: opDoc.id,
        operatorId: 'uid_operator_a',
        policy: 'refund_deposit',
        refundPaymentMethod: 'cash',
        idempotencyKey: 'cancel_conc_diff_18_b',
      },
      env.financeMutationAdapter
    ),
  ]);

  const fulfilled = outcomes.filter((o) => o.status === 'fulfilled');
  const rejected = outcomes.filter((o): o is PromiseRejectedResult => o.status === 'rejected');

  assert.equal(fulfilled.length, 1);
  assert.equal(rejected.length, 1);
  assert.match(String(rejected[0].reason?.message || rejected[0].reason), /ya está cancelada/i);
  assert.ok(env.metrics.txConflicts >= 1);
  assert.equal(env.getRaw('products', 'prod_conc_diff_18')?.stock, 10);
  assert.equal(
    env.listCol('financial_movements').filter((m) => m.category === 'refund').length,
    1
  );
  assert.equal(
    env.listCol('inventory_movements').filter((m) => m.type === 'restock').length,
    1
  );
});

function hasAnyUndefinedProperty(val: unknown): boolean {
  if (val === undefined) return true;
  if (val === null || typeof val !== 'object') return false;
  if (val instanceof FakeTimestamp || val instanceof Date) return false;
  if (Array.isArray(val)) return val.some((el) => hasAnyUndefinedProperty(el));
  return Object.values(val as Record<string, unknown>).some((v) => hasAnyUndefinedProperty(v));
}

test('19. Operación legacy sin notes, ticketCode ni userName/clientName -> payloads sin propiedades undefined y preservación de valores válidos', async () => {
  const env = createTransactionalCancelTestEnv();
  seedComplex(env, 'comp_a');

  // El simulador debe rechazar propiedades undefined si algún caller intenta escribirlas sin limpiar
  await assert.rejects(
    () =>
      env.financeMutationAdapter.runTransaction(async (tx) => {
        tx.updateDoc('operations', 'nonexistent', { notes: undefined });
      }),
    /Unsupported field value: undefined/
  );

  // Caso A: operación legacy sin notes, ticketCode, userName ni clientName (retain_deposit sin params.notes)
  env.seed('operations', 'op_legacy_min_19a', {
    id: 'op_legacy_min_19a',
    complexId: 'comp_a',
    operationType: 'court_booking',
    contractualAmount: 10000,
    totalCollected: 4000,
    totalRefunded: 0,
    netCollected: 4000,
    retainedAmount: 0,
    amountPending: 6000,
    paymentStatus: 'partial',
    status: 'confirmado',
    currentAccountDebtAmount: 0,
  });

  const writesStartA = env.metrics.txWrites.length;
  const resA = await cancelOperationWithSettlementWithAdapter(
    {
      complexId: 'comp_a',
      operationId: 'op_legacy_min_19a',
      operatorId: 'uid_operator_a',
      policy: 'retain_deposit',
      idempotencyKey: 'cancel_legacy_19a',
    },
    env.financeMutationAdapter
  );

  assert.equal(resA.success, true);
  assert.equal(resA.paymentStatus, 'cancelled_retained');
  const opWriteA = env.metrics.txWrites
    .slice(writesStartA)
    .find((w) => w.col === 'operations' && w.id === 'op_legacy_min_19a');
  assert.ok(opWriteA?.data);
  assert.equal(Object.prototype.hasOwnProperty.call(opWriteA.data, 'notes'), false);
  assert.equal(hasAnyUndefinedProperty(opWriteA.data), false);
  const opDocAfterA = env.getRaw('operations', 'op_legacy_min_19a');
  assert.equal(Object.prototype.hasOwnProperty.call(opDocAfterA, 'notes'), false);

  // Caso B: operación con notes válidas preservadas cuando params.notes no se envía
  env.seed('operations', 'op_valid_notes_19b', {
    id: 'op_valid_notes_19b',
    complexId: 'comp_a',
    operationType: 'court_booking',
    ticketCode: 'T-26-001902',
    userName: 'Sofía Válida',
    notes: 'Seña transferida por alias',
    contractualAmount: 12000,
    totalCollected: 5000,
    totalRefunded: 0,
    netCollected: 5000,
    retainedAmount: 0,
    amountPending: 7000,
    paymentStatus: 'partial',
    status: 'confirmado',
    currentAccountDebtAmount: 0,
  });

  const writesStartB = env.metrics.txWrites.length;
  const resB = await cancelOperationWithSettlementWithAdapter(
    {
      complexId: 'comp_a',
      operationId: 'op_valid_notes_19b',
      operatorId: 'uid_operator_a',
      policy: 'retain_deposit',
      idempotencyKey: 'cancel_valid_notes_19b',
    },
    env.financeMutationAdapter
  );
  assert.equal(resB.success, true);
  const opWriteB = env.metrics.txWrites
    .slice(writesStartB)
    .find((w) => w.col === 'operations' && w.id === 'op_valid_notes_19b');
  assert.equal(opWriteB?.data?.notes, 'Seña transferida por alias');
  assert.equal(env.getRaw('operations', 'op_valid_notes_19b')?.notes, 'Seña transferida por alias');
});

test('20. Movimiento financiero de reembolso sin campos opcionales (ticketCode, userName/clientName, bookingId, notes) -> se construye y persiste sin undefined', async () => {
  const env = createTransactionalCancelTestEnv();
  seedComplex(env, 'comp_a');

  env.seed('operations', 'op_mov_minimal_20', {
    id: 'op_mov_minimal_20',
    complexId: 'comp_a',
    operationType: 'pos_sale',
    contractualAmount: 6000,
    totalCollected: 6000,
    totalRefunded: 0,
    netCollected: 6000,
    retainedAmount: 0,
    amountPending: 0,
    paymentStatus: 'paid',
    status: 'confirmado',
    currentAccountDebtAmount: 0,
  });

  const writesStart = env.metrics.txWrites.length;
  const res = await cancelOperationWithSettlementWithAdapter(
    {
      complexId: 'comp_a',
      operationId: 'op_mov_minimal_20',
      operatorId: 'uid_operator_a',
      policy: 'refund_deposit',
      refundPaymentMethod: 'cash',
      idempotencyKey: 'cancel_mov_minimal_20',
    },
    env.financeMutationAdapter
  );

  assert.equal(res.success, true);
  assert.equal(res.paymentStatus, 'fully_refunded');
  assert.ok(res.refundMovementId);

  const txWrites = env.metrics.txWrites.slice(writesStart);
  const opWrite = txWrites.find((w) => w.col === 'operations' && w.id === 'op_mov_minimal_20');
  const movWrite = txWrites.find(
    (w) => w.col === 'financial_movements' && w.id === res.refundMovementId
  );
  const idemWrite = txWrites.find(
    (w) => w.col === 'idempotency_keys' && w.id === 'cancel_mov_minimal_20'
  );

  assert.ok(opWrite?.data);
  assert.ok(movWrite?.data);
  assert.ok(idemWrite?.data);
  assert.equal(hasAnyUndefinedProperty(opWrite.data), false);
  assert.equal(hasAnyUndefinedProperty(movWrite.data), false);
  assert.equal(hasAnyUndefinedProperty(idemWrite.data), false);

  assert.equal(Object.prototype.hasOwnProperty.call(movWrite.data, 'ticketCode'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(movWrite.data, 'responsibleName'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(movWrite.data, 'bookingId'), false);

  const persistedMov = env.getRaw('financial_movements', res.refundMovementId!);
  assert.equal(persistedMov?.amount, 6000);
  assert.equal(persistedMov?.flow, 'expense');
  assert.equal(persistedMov?.category, 'refund');
  assert.equal(persistedMov?.paymentMethod, 'cash');
  assert.equal(persistedMov?.userId, null);
  assert.equal(Object.prototype.hasOwnProperty.call(persistedMov, 'ticketCode'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(persistedMov, 'responsibleName'), false);
});

test('21. refund_deposit con priorRefunded > 0 -> idempotencia y movimiento usan el mismo importe efectivo y su reintento exacto devuelve alreadyProcessed: true', async () => {
  const env = createTransactionalCancelTestEnv();
  seedComplex(env, 'comp_a');

  env.seed('operations', 'op_prior_refund_21', {
    id: 'op_prior_refund_21',
    complexId: 'comp_a',
    operationType: 'court_booking',
    ticketCode: 'T-26-002101',
    userName: 'Tomás Reembolso',
    contractualAmount: 10000,
    totalCollected: 5000,
    totalRefunded: 1500,
    netCollected: 3500,
    retainedAmount: 0,
    amountPending: 5000,
    paymentStatus: 'partial',
    status: 'confirmado',
    currentAccountDebtAmount: 0,
  });

  const first = await cancelOperationWithSettlementWithAdapter(
    {
      complexId: 'comp_a',
      operationId: 'op_prior_refund_21',
      operatorId: 'uid_operator_a',
      policy: 'refund_deposit',
      refundPaymentMethod: 'cash',
      idempotencyKey: 'cancel_prior_refund_key_21',
    },
    env.financeMutationAdapter
  );

  assert.equal(first.success, true);
  assert.equal(first.paymentStatus, 'fully_refunded');
  assert.ok(first.refundMovementId);
  assert.equal(first.alreadyProcessed, undefined);

  const mov = env.getRaw('financial_movements', first.refundMovementId!);
  const idem = env.getRaw('idempotency_keys', 'cancel_prior_refund_key_21');
  const opAfter = env.getRaw('operations', 'op_prior_refund_21');

  assert.equal(mov?.amount, 3500);
  assert.equal(idem?.amount, 3500);
  assert.equal(idem?.paymentMethod, 'cash');
  assert.equal(idem?.movementId, first.refundMovementId);
  assert.equal(opAfter?.totalRefunded, 5000);
  assert.equal(opAfter?.netCollected, 0);
  assert.equal(opAfter?.retainedAmount, 0);
  assert.equal(opAfter?.amountPending, 0);
  assert.equal(opAfter?.paymentStatus, 'fully_refunded');
  assert.equal(opAfter?.status, 'cancelado');

  // Reintento exacto con la misma idempotencyKey: debe devolver alreadyProcessed: true sin duplicar movimiento
  const exactRetry = await cancelOperationWithSettlementWithAdapter(
    {
      complexId: 'comp_a',
      operationId: 'op_prior_refund_21',
      operatorId: 'uid_operator_a',
      policy: 'refund_deposit',
      refundPaymentMethod: 'cash',
      idempotencyKey: 'cancel_prior_refund_key_21',
    },
    env.financeMutationAdapter
  );

  assert.equal(exactRetry.success, true);
  assert.equal(exactRetry.alreadyProcessed, true);
  assert.equal(exactRetry.paymentStatus, 'fully_refunded');
  assert.equal(exactRetry.refundMovementId, first.refundMovementId);
  assert.equal(env.listCol('financial_movements').length, 1);

  // Reutilizar la misma clave con parámetros diferentes (otra política o distinto medio de pago) debe seguir rechazando
  await assert.rejects(
    () =>
      cancelOperationWithSettlementWithAdapter(
        {
          complexId: 'comp_a',
          operationId: 'op_prior_refund_21',
          operatorId: 'uid_operator_a',
          policy: 'retain_deposit',
          idempotencyKey: 'cancel_prior_refund_key_21',
        },
        env.financeMutationAdapter
      ),
    /idempotencia.*parámetros distintos/i
  );

  await assert.rejects(
    () =>
      cancelOperationWithSettlementWithAdapter(
        {
          complexId: 'comp_a',
          operationId: 'op_prior_refund_21',
          operatorId: 'uid_operator_a',
          policy: 'refund_deposit',
          refundPaymentMethod: 'transfer',
          idempotencyKey: 'cancel_prior_refund_key_21',
        },
        env.financeMutationAdapter
      ),
    /idempotencia.*parámetros distintos/i
  );

  assert.equal(env.listCol('financial_movements').length, 1);
});


