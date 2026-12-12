import { beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  resetClientSessionState,
  resetSharedDataStoresForTests,
} from '../src/shared/data';
import {
  cancelBookingWithPolicyWithAdapter,
  createBookingWithAdapter,
  permanentlyDeleteBookingWithAdapter,
  resetBookingsQueryStateForTests,
  syncUserMetricsWithBookingsWithAdapter,
  updateBookingWithAdapter,
  type BookingMutationAdapter,
  type BookingQueryAdapter,
} from '../src/lib/bookings';
import {
  fetchClientById,
  findClientByPhone,
  resetClientsQueryStateForTests,
  type ClientQueryAdapter,
  type ClientRawRecord,
} from '../src/lib/clients';
import {
  resetCatalogsQueryStateForTests,
} from '../src/lib/catalogs';
import {
  cancelOperationWithSettlementWithAdapter,
  createOperationWithInitialPaymentWithAdapter,
  executePOSSaleWithAdapter,
  permanentlyDeleteFinancialRecordWithAdapter,
  registerOperationPaymentWithAdapter,
  registerOperationPaymentsBatchWithAdapter,
  resetFinanceQueryStateForTests,
  settleFiadoTransactionWithAdapter,
  settleLegacyOrVirtualDebtWithAdapter,
  type FinanceMutationAdapter,
} from '../src/lib/financeQueries';
import {
  buildBackfillMarkerDocId,
  buildDirectoryDocId,
  buildStatsBucketDocId,
  ensureComplexUsersProjectionReady,
  extractResolvedBookingParticipantIdentities,
  resetUsersModuleStateForTests,
  syncBookingProjectionAndStats,
  USERS_DIRECTORY_COLLECTION,
  USERS_PROJECTION_VERSION,
  USERS_STATS_BUCKETS_COLLECTION,
  type UserDirectoryListItem,
  type UsersBootstrapAdapter,
  type UsersDirectoryQueryAdapter,
  type UsersProjectionWriteAdapter,
} from '../src/modules/users';
import {
  mapDirectoryItemToSelectorUser,
  resolveValidatedBookingHostId,
} from '../src/modules/agenda/hooks/useCreateMatchModal';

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
  if (Array.isArray(v)) return v.map((el) => cloneVal(el)) as unknown as T;
  const out: Record<string, any> = {};
  for (const [k, val] of Object.entries(v as Record<string, any>)) {
    out[k] = cloneVal(val);
  }
  return out as T;
}

function applyMutationPatch(
  target: Record<string, any>,
  patch: Record<string, any>,
  serverNowMs: number
): Record<string, any> {
  const next = cloneVal(target);
  const resolveSpecial = (val: any, existingVal: any): any => {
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
      delete next[key];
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

/**
 * Simulador en memoria de Firestore con regla estricta sobre `/users/{id}`:
 * - Si un documento `/users/{id}` existe pero pertenece a otro complejo (o está en
 *   `blockedExternalUserIds`), cualquier lectura puntual (`getDoc`, `t.getDoc`, `fetchById`)
 *   sobre `users/{id}` registra el intento en `metrics.unauthorizedUserReads` y lanza
 *   `permission-denied` simulando `firestore.rules`.
 * - También registra toda lectura puntual sobre `users/{id}` en `metrics.userDocPointReads`.
 */
function createPhase3aTestEnv(activeComplexId = 'comp_a') {
  const store = new Map<string, Record<string, any>>();
  const blockedExternalUserIds = new Set<string>();
  let seq = 1;
  const serverNowMs = Date.UTC(2026, 10, 20, 15, 0, 0);

  const metrics = {
    userDocPointReads: [] as string[],
    unauthorizedUserReads: [] as string[],
    writes: [] as Array<{ op: string; col: string; id: string }>,
  };

  const makePermDenied = (colName: string, docId: string) =>
    Object.assign(new Error(`Missing or insufficient permissions for ${colName}/${docId}`), {
      code: 'permission-denied',
    });

  const guardUserPointRead = (colName: string, docId: string) => {
    if (colName !== 'users') return;
    metrics.userDocPointReads.push(docId);
    const existing = store.get(`users/${docId}`);
    const isBlockedForeign =
      blockedExternalUserIds.has(docId) ||
      (existing &&
        String(existing.complexId || existing.complejoId || existing.originComplexId || '').trim() !==
          activeComplexId);
    if (isBlockedForeign) {
      metrics.unauthorizedUserReads.push(docId);
      throw makePermDenied('users', docId);
    }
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
          const cmp = String(av).localeCompare(String(bv));
          return o.direction === 'desc' ? -cmp : cmp;
        }
        return 0;
      });
    }
    const lim = constraints.find((c) => c._kind === 'limit');
    if (lim && typeof lim.value === 'number') rows = rows.slice(0, lim.value);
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
      guardUserPointRead(docRef.colName, docRef.docId);
      const d = store.get(`${docRef.colName}/${docRef.docId}`);
      return {
        exists: () => Boolean(d),
        id: docRef.docId,
        data: () => (d ? cloneVal(d) : undefined),
      } as any;
    },
    getDocs: async (qRef: any) => {
      const rows = evaluateQuery(qRef.colName, qRef.constraints || []);
      return {
        docs: rows.map((r) => ({ id: r.id, data: () => cloneVal(r) })),
      } as any;
    },
    onSnapshot: () => () => {},
  };

  const clientQueryAdapter: ClientQueryAdapter = {
    queryPage: async ({ complexId, afterDocId, limitCount }) =>
      getCollectionDocs('users')
        .filter((d) => d.data.complexId === complexId)
        .map((d) => ({ ...d.data, id: d.id }))
        .sort((a, b) => String(a.id).localeCompare(String(b.id)))
        .filter((r) => !afterDocId || String(r.id).localeCompare(afterDocId) > 0)
        .slice(0, limitCount) as ClientRawRecord[],
    fetchById: async (clientId) => {
      guardUserPointRead('users', clientId);
      const raw = store.get(`users/${clientId}`);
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
      guardUserPointRead(colName, docId);
      const d = store.get(`${colName}/${docId}`);
      return { exists: Boolean(d), id: docId, data: d ? cloneVal(d) : null };
    },
    setDoc: async (colName, docId, data, options) => {
      metrics.writes.push({ op: 'set', col: colName, id: docId });
      const key = `${colName}/${docId}`;
      const prev = options?.merge ? store.get(key) || {} : {};
      store.set(key, applyMutationPatch(prev, { ...data, id: docId }, serverNowMs));
    },
    deleteDoc: async (colName, docId) => {
      metrics.writes.push({ op: 'delete', col: colName, id: docId });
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
    findRegisteredClient: async ({ complexId, normalizedPhone, canonicalId, clientId, email }) => {
      if (normalizedPhone || canonicalId) {
        const match = await findClientByPhone({
          complexId,
          phone: normalizedPhone || undefined,
          canonicalId: canonicalId || undefined,
          includeHidden: true,
          adapter: clientQueryAdapter,
        });
        if (match.found && match.client?.id) {
          return { id: match.client.id, data: match.client as Record<string, any> };
        }
      }
      if (clientId && !clientId.startsWith('derived_')) {
        const rows = evaluateQuery('users', [
          { _kind: 'where', field: 'complexId', op: '==', value: complexId },
          { _kind: 'where', field: '__name__', op: '==', value: clientId },
          { _kind: 'limit', value: 1 },
        ]);
        if (rows.length > 0) {
          return { id: rows[0].id, data: rows[0] as Record<string, any> };
        }
      }
      const cleanEmail = String(email || '').trim().toLowerCase();
      if (cleanEmail && cleanEmail.includes('@') && !cleanEmail.includes('@sin-correo.com')) {
        const matches = getCollectionDocs('users').filter(
          (d) =>
            String(d.data.complexId || '').trim() === complexId &&
            String(d.data.email || '').trim().toLowerCase() === cleanEmail
        );
        if (matches.length === 1) {
          return { id: matches[0].id, data: matches[0].data };
        }
      }
      return null;
    },
  };

  const runTransactionImpl = async <T>(fn: (tx: any) => Promise<T>): Promise<T> => {
    let hasStartedWriting = false;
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
          throw new Error(`TX violation: read ${colName}/${docId} after write`);
        }
        guardUserPointRead(colName, docId);
        const raw = store.get(`${colName}/${docId}`);
        return {
          exists: Boolean(raw),
          id: docId,
          data: raw ? cloneVal(raw) : null,
        };
      },
      setDoc: (colName: string, docId: string, payload: Record<string, any>, opts?: { merge?: boolean }) => {
        hasStartedWriting = true;
        staged.push({ op: 'set', col: colName, id: docId, data: cloneVal(payload), merge: Boolean(opts?.merge) });
      },
      setNewDoc: (colName: string, payload: Record<string, any>) => {
        hasStartedWriting = true;
        const docId = `auto_${seq++}`;
        staged.push({ op: 'set', col: colName, id: docId, data: cloneVal({ ...payload, id: docId }) });
        return docId;
      },
      updateDoc: (colName: string, docId: string, patch: Record<string, any>) => {
        hasStartedWriting = true;
        staged.push({ op: 'update', col: colName, id: docId, data: cloneVal(patch) });
      },
      deleteDoc: (colName: string, docId: string) => {
        hasStartedWriting = true;
        staged.push({ op: 'delete', col: colName, id: docId });
      },
    };

    const result = await fn(tx);
    for (const item of staged) {
      metrics.writes.push({ op: item.op, col: item.col, id: item.id });
      const key = `${item.col}/${item.id}`;
      if (item.op === 'delete') {
        store.delete(key);
      } else if (item.op === 'set') {
        const prev = item.merge ? store.get(key) || {} : {};
        store.set(key, applyMutationPatch(prev, { ...item.data, id: item.id }, serverNowMs));
      } else {
        const prev = store.get(key);
        if (!prev) throw new Error(`Missing doc on update: ${key}`);
        store.set(key, applyMutationPatch(prev, item.data || {}, serverNowMs));
      }
    }
    return result;
  };

  const bookingMutationAdapter: BookingMutationAdapter = {
    queryAdapter,
    generateNewBookingId: () => `bk_${seq++}`,
    getCurrentAuthUid: () => 'uid_op',
    runTransaction: runTransactionImpl,
    fetchDoc: async (colName, docId) => {
      guardUserPointRead(colName, docId);
      const d = store.get(`${colName}/${docId}`);
      return { exists: Boolean(d), id: docId, data: d ? cloneVal(d) : null };
    },
    setDoc: async (colName, docId, payload, options) => {
      metrics.writes.push({ op: 'set', col: colName, id: docId });
      const prev = options?.merge ? store.get(`${colName}/${docId}`) || {} : {};
      store.set(`${colName}/${docId}`, applyMutationPatch(prev, { ...payload, id: docId }, serverNowMs));
    },
    updateDoc: async (colName, docId, patch) => {
      metrics.writes.push({ op: 'update', col: colName, id: docId });
      const prev = store.get(`${colName}/${docId}`);
      if (!prev) throw new Error(`Missing doc ${colName}/${docId}`);
      store.set(`${colName}/${docId}`, applyMutationPatch(prev, patch, serverNowMs));
    },
    queryWhereLimit: async (colName, filters, limitCount) => {
      const constraints: any[] = filters.map(([f, v]) => ({ _kind: 'where', field: f, op: '==', value: v }));
      if (limitCount) constraints.push({ _kind: 'limit', value: limitCount });
      return evaluateQuery(colName, constraints).map((r) => ({ id: r.id, data: r }));
    },
    releaseLockFieldOrRemoveBooking: async (lockKey, bookingId) => {
      metrics.writes.push({ op: 'releaseLock', col: 'booking_locks', id: lockKey });
      const lockDoc = store.get(`booking_locks/${lockKey}`);
      if (lockDoc?.bookings?.[bookingId]) {
        const nextBookings = { ...lockDoc.bookings };
        delete nextBookings[bookingId];
        store.set(`booking_locks/${lockKey}`, { ...lockDoc, bookings: nextBookings });
      }
    },
    commitDeleteBookingBatches: async ({ dependencyDeletes, bookingId, userDebtUpdate }) => {
      for (const del of dependencyDeletes) {
        metrics.writes.push({ op: 'delete', col: del.collectionName, id: del.id });
        store.delete(`${del.collectionName}/${del.id}`);
      }
      if (userDebtUpdate) {
        metrics.writes.push({ op: 'update', col: 'users', id: userDebtUpdate.userId });
        const prev = store.get(`users/${userDebtUpdate.userId}`);
        if (prev) {
          store.set(`users/${userDebtUpdate.userId}`, { ...prev, debt: userDebtUpdate.nextDebt });
        }
      }
      metrics.writes.push({ op: 'delete', col: 'bookings', id: bookingId });
      store.delete(`bookings/${bookingId}`);
    },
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
    checkUserDocAccessible: async (complexId, userId) => {
      const rows = evaluateQuery('users', [
        { _kind: 'where', field: 'complexId', op: '==', value: complexId },
        { _kind: 'where', field: '__name__', op: '==', value: userId },
        { _kind: 'limit', value: 1 },
      ]);
      return rows.length > 0;
    },
    timestampFromMillis: (ms) => FakeTimestamp.fromMillis(ms),
    serverTimestamp: () => ({ __op: 'serverTimestamp' }),
    arrayUnion: (...values: unknown[]) => ({ __op: 'arrayUnion', values }),
    arrayRemove: (...values: unknown[]) => ({ __op: 'arrayRemove', values }),
    cleanDocument: (obj) => {
      const out: Record<string, any> = {};
      for (const [k, v] of Object.entries(obj)) if (v !== undefined) out[k] = v;
      return out as any;
    },
    handlePermissionDeniedWrite: (err) => {
      throw err;
    },
    onBookingProjectionSync: async ({ complexId, bookingId, beforeBooking, afterBooking }) => {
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
      guardUserPointRead(colName, docId);
      const d = store.get(`${colName}/${docId}`);
      return { exists: Boolean(d), id: docId, data: d ? cloneVal(d) : null };
    },
    setDoc: async (colName, docId, payload, options) => {
      metrics.writes.push({ op: 'set', col: colName, id: docId });
      const prev = options?.merge ? store.get(`${colName}/${docId}`) || {} : {};
      store.set(`${colName}/${docId}`, applyMutationPatch(prev, { ...payload, id: docId }, serverNowMs));
    },
    updateDoc: async (colName, docId, patch) => {
      metrics.writes.push({ op: 'update', col: colName, id: docId });
      const prev = store.get(`${colName}/${docId}`) || {};
      store.set(`${colName}/${docId}`, applyMutationPatch(prev, patch, serverNowMs));
    },
    deleteDoc: async (colName, docId) => {
      metrics.writes.push({ op: 'delete', col: colName, id: docId });
      store.delete(`${colName}/${docId}`);
    },
    queryWhere: async (colName, filters, limitCount) => {
      const constraints: any[] = filters.map(([f, v]) => ({ _kind: 'where', field: f, op: '==', value: v }));
      if (limitCount) constraints.push({ _kind: 'limit', value: limitCount });
      return evaluateQuery(colName, constraints).map((r) => ({ id: r.id, data: r }));
    },
    deleteDocsBatch: async (items) => {
      for (const item of items) {
        metrics.writes.push({ op: 'delete', col: item.collectionName, id: item.id });
        store.delete(`${item.collectionName}/${item.id}`);
      }
    },
    serverTimestamp: () => ({ __op: 'serverTimestamp' }),
    increment: (value) => ({ __op: 'increment', value }),
    arrayUnion: (...values) => ({ __op: 'arrayUnion', values }),
    arrayRemove: (...values) => ({ __op: 'arrayRemove', values }),
    cleanDocument: (obj) => {
      const out: Record<string, any> = {};
      for (const [k, v] of Object.entries(obj)) if (v !== undefined) out[k] = v;
      return out as any;
    },
    getCurrentAuthUid: () => 'uid_op',
    fetchComplexTimeZone: async (cid) =>
      store.get(`complejos/${cid || ''}`)?.timeZone || 'America/Argentina/Buenos_Aires',
    getCachedComplexData: (cid) => cloneVal(store.get(`complejos/${cid}`) ?? null),
    checkUserDocAccessible: async (complexId, userId) => {
      const rows = evaluateQuery('users', [
        { _kind: 'where', field: 'complexId', op: '==', value: complexId },
        { _kind: 'where', field: '__name__', op: '==', value: userId },
        { _kind: 'limit', value: 1 },
      ]);
      return rows.length > 0;
    },
    permanentlyDeleteBooking: async (bookingId) =>
      permanentlyDeleteBookingWithAdapter(bookingId, bookingMutationAdapter),
    handlePermissionDeniedWrite: (err) => {
      throw err;
    },
    onBookingProjectionSync: async ({ complexId, bookingId, beforeBooking, afterBooking }) => {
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
    blockedExternalUserIds,
    queryAdapter,
    clientQueryAdapter,
    projectionWriteAdapter,
    bookingMutationAdapter,
    financeMutationAdapter,
    seed: (colName: string, docId: string, data: Record<string, any>) => {
      store.set(`${colName}/${docId}`, cloneVal({ ...data, id: docId }));
    },
    getRaw: (colName: string, docId: string): (Record<string, any> & { id: string }) | null => {
      const raw = store.get(`${colName}/${docId}`);
      return raw ? (cloneVal({ ...raw, id: docId }) as Record<string, any> & { id: string }) : null;
    },
    listCol: (colName: string): Array<Record<string, any> & { id: string }> =>
      getCollectionDocs(colName).map((d) => ({ ...d.data, id: d.id }) as Record<string, any> & { id: string }),
  };
}

function seedBaseComplex(env: ReturnType<typeof createPhase3aTestEnv>, complexId = 'comp_a') {
  env.seed('complejos', complexId, {
    id: complexId,
    name: 'Complejo Fase 3A',
    timeZone: 'America/Argentina/Buenos_Aires',
    openingTime: '08:00',
    closingTime: '23:30',
    courts: [
      { id: 'c_1', name: 'Cancha 1', sport: 'Fútbol 5', type: 'Techada' },
      { id: 'c_2', name: 'Cancha 2', sport: 'Fútbol 5', type: 'Descubierta' },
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

test('FASE 3A — 1. Proyección de reserva externa construye derived con clientId=null y trazabilidad hist', async () => {
  const env = createPhase3aTestEnv('comp_a');
  seedBaseComplex(env, 'comp_a');
  // Identidad externa que existe en otro complejo (o cuenta global de jugador), inaccesible para comp_a
  env.blockedExternalUserIds.add('ext_jogo_u1');
  env.seed('users', 'ext_jogo_u1', {
    id: 'ext_jogo_u1',
    complexId: 'comp_other',
    name: 'Jugador Externo',
    phone: '1155009988',
  });

  const externalBooking = {
    id: 'bk_jogo_1',
    complexId: 'comp_a',
    date: '2026-11-20',
    startTime: '14:00',
    endTime: '15:00',
    status: 'confirmado',
    createdSource: 'jogo',
    userId: 'ext_jogo_u1',
    userName: 'Jugador Externo',
    userPhone: '1155009988',
    price: 20000,
  };

  // Resolver puro de identidad
  const extracted = extractResolvedBookingParticipantIdentities(externalBooking);
  assert.equal(extracted.length, 1);
  assert.equal(extracted[0].kind, 'derived');
  assert.equal(extracted[0].clientId, null);
  assert.ok(extracted[0].historicalIds.includes('ext_jogo_u1'));
  assert.equal(extracted[0].lookupKeys.includes('id:ext_jogo_u1'), false);
  assert.ok(extracted[0].lookupKeys.includes('hist:ext_jogo_u1'));

  await syncBookingProjectionAndStats({
    complexId: 'comp_a',
    bookingId: 'bk_jogo_1',
    beforeBooking: null,
    afterBooking: externalBooking,
    adapter: env.projectionWriteAdapter,
    now: new Date(Date.UTC(2026, 10, 20, 18, 0, 0)),
  });

  // No debe intentar leer /users/ext_jogo_u1
  assert.deepEqual(env.metrics.unauthorizedUserReads, []);
  assert.equal(env.metrics.userDocPointReads.includes('ext_jogo_u1'), false);

  const dirDocs = env.listCol(USERS_DIRECTORY_COLLECTION);
  assert.equal(dirDocs.length, 1);
  assert.equal(dirDocs[0].kind, 'derived');
  assert.equal(dirDocs[0].clientId, null);
  assert.ok(Array.isArray(dirDocs[0].historicalIds) && dirDocs[0].historicalIds.includes('ext_jogo_u1'));
  assert.equal(dirDocs[0].lookupKeys.includes('id:ext_jogo_u1'), false);
  assert.ok(dirDocs[0].lookupKeys.includes('hist:ext_jogo_u1'));

  // V5: derivado con identidad fuerte verificable (teléfono válido) SÍ cuenta en KPI Usuarios manteniendo clientId=null y cero lecturas /users
  const totalStats = env.getRaw(
    USERS_STATS_BUCKETS_COLLECTION,
    buildStatsBucketDocId('comp_a', 'total', 'all')
  );
  assert.equal(Number(totalStats?.newUsersCount || 0), 1);
  assert.equal(dirDocs[0].provenanceSource, 'jogo');
  assert.equal(dirDocs[0].acquisitionChannel, 'Jogo');
});

test('FASE 3A — 2. mapDirectoryItemToSelectorUser nunca expone clientId externo incluso en derived v3 contaminado', () => {
  const pollutedLegacyItem: UserDirectoryListItem = {
    id: 'dir_polluted_1',
    complexId: 'comp_a',
    identityKey: 'phone:1155001122',
    kind: 'derived',
    clientId: 'ext_jogo_polluted' as any,
    canonicalId: null,
    normalizedPhone: '1155001122',
    name: 'Derivado Contaminado',
    phone: '1155001122',
    email: '',
    reservas: 2,
    jugados: 2,
    sinJugarDays: 1,
    actividadDays: 1,
    actividadFormatted: 'hace 1 día',
    lastPlayedYmd: '2026-11-19',
    firstPlayedYmd: '2026-11-18',
    userForModal: {
      id: 'ext_jogo_polluted',
      name: 'Derivado Contaminado',
      phone: '1155001122',
      email: '',
      status: 'activo',
      historicalIds: ['ext_jogo_polluted'],
    },
    rawDoc: {
      id: 'dir_polluted_1',
      complexId: 'comp_a',
      identityKey: 'phone:1155001122',
      kind: 'derived',
      clientId: 'ext_jogo_polluted',
      normalizedPhone: '1155001122',
      lookupKeys: ['phone:1155001122', 'id:ext_jogo_polluted'],
      historicalIds: ['ext_jogo_polluted'],
    } as any,
  };

  const selectorUser = mapDirectoryItemToSelectorUser(pollutedLegacyItem);
  assert.equal(selectorUser.isDerived, true);
  assert.equal(selectorUser.id, 'derived_phone_1155001122');
  assert.notEqual(selectorUser.id, 'ext_jogo_polluted');
  assert.throws(
    () => resolveValidatedBookingHostId({ hostId: selectorUser.id, assignToCurrentAccount: true }),
    /ficha de cliente local válida/i
  );
  assert.equal(resolveValidatedBookingHostId({ hostId: selectorUser.id, assignToCurrentAccount: false }), selectorUser.id);
});

test('FASE 3A — 3. Backfill v3 -> v5 limpia derived contaminados (clientId=null, sin id:...) e incluye derived elegibles en newUsersCount', async () => {
  assert.equal(USERS_PROJECTION_VERSION, 5);
  const env = createPhase3aTestEnv('comp_a');
  seedBaseComplex(env, 'comp_a');
  env.blockedExternalUserIds.add('ext_v3_u1');

  // 1 cliente local registrado + 1 reserva externa Jogo
  env.seed('users', 'cli_local_1', {
    id: 'cli_local_1',
    complexId: 'comp_a',
    name: 'Cliente Local',
    phone: '1144001122',
    status: 'activo',
    createdAt: '2026-11-01T12:00:00Z',
  });
  env.seed('bookings', 'bk_ext_v3', {
    id: 'bk_ext_v3',
    complexId: 'comp_a',
    date: '2026-11-18',
    startTime: '19:00',
    endTime: '20:00',
    status: 'confirmado',
    createdSource: 'jogo',
    userId: 'ext_v3_u1',
    userName: 'Externo V3',
    userPhone: '1177008899',
  });

  // Simular marcador anterior (v3) y documento derived contaminado de v3
  const pollutedDocId = buildDirectoryDocId('comp_a', 'phone:1177008899');
  env.seed(USERS_DIRECTORY_COLLECTION, pollutedDocId, {
    id: pollutedDocId,
    complexId: 'comp_a',
    identityKey: 'phone:1177008899',
    kind: 'derived',
    clientId: 'ext_v3_u1',
    canonicalId: null,
    normalizedPhone: '1177008899',
    lookupKeys: ['phone:1177008899', 'id:ext_v3_u1'],
    historicalIds: ['ext_v3_u1'],
    name: 'Externo V3',
    phone: '1177008899',
    reservasCount: 1,
  });
  env.seed(USERS_STATS_BUCKETS_COLLECTION, 'comp_a__backfill_v3', {
    complexId: 'comp_a',
    projectionVersion: 3,
    status: 'completed',
    needsReconcile: false,
  });

  const markerV4Id = buildBackfillMarkerDocId('comp_a');
  const bootstrapAdapter: UsersBootstrapAdapter = {
    readMarker: async (cid) => {
      const m = env.getRaw(USERS_STATS_BUCKETS_COLLECTION, buildBackfillMarkerDocId(cid));
      if (!m) return { exists: false, projectionVersion: 0 };
      return {
        exists: true,
        projectionVersion: Number(m.projectionVersion || 0),
        status: m.status,
        needsReconcile: Boolean(m.needsReconcile),
      };
    },
    writeMarker: async (cid, payload) => {
      await env.projectionWriteAdapter.setDoc(
        USERS_STATS_BUCKETS_COLLECTION,
        buildBackfillMarkerDocId(cid),
        payload,
        { merge: true }
      );
    },
    sourceAdapter: {
      paginateClients: async ({ complexId, onBatch }) => {
        const rows = env
          .listCol('users')
          .filter((u) => String(u.complexId || '').trim() === complexId)
          .map((u) => ({ id: u.id, data: u }));
        if (rows.length > 0) await onBatch(rows);
        return rows.length;
      },
      paginateBookings: async ({ complexId, onBatch }) => {
        const rows = env
          .listCol('bookings')
          .filter((b) => String(b.complexId || '').trim() === complexId)
          .map((b) => ({ id: b.id, data: b }));
        if (rows.length > 0) await onBatch(rows);
        return rows.length;
      },
      listExistingProjectionDocs: async (colName, complexId) =>
        env
          .listCol(colName)
          .filter((d) => String(d.complexId || '').trim() === complexId)
          .map((d) => ({ id: d.id, data: d })),
    },
    writeAdapter: env.projectionWriteAdapter,
  };

  const backfillRes = await ensureComplexUsersProjectionReady({
    complexId: 'comp_a',
    bootstrapAdapter,
    now: new Date(Date.UTC(2026, 10, 20, 18, 0, 0)),
  });

  assert.equal(backfillRes.backfilled, true);
  assert.deepEqual(env.metrics.unauthorizedUserReads, []);

  const cleanedDerived = env.getRaw(USERS_DIRECTORY_COLLECTION, pollutedDocId);
  assert.equal(cleanedDerived?.kind, 'derived');
  assert.equal(cleanedDerived?.clientId, null);
  assert.equal(cleanedDerived?.lookupKeys?.includes('id:ext_v3_u1'), false);
  assert.ok(cleanedDerived?.historicalIds?.includes('ext_v3_u1'));

  const totalStats = env.getRaw(
    USERS_STATS_BUCKETS_COLLECTION,
    buildStatsBucketDocId('comp_a', 'total', 'all')
  );
  // V5: cli_local_1 (registered) + bk_ext_v3 (derived con teléfono válido) => 2 usuarios válidos del complejo
  assert.equal(totalStats?.newUsersCount, 2);

  const markerAfter = env.getRaw(USERS_STATS_BUCKETS_COLLECTION, markerV4Id);
  assert.equal(markerAfter?.projectionVersion, 5);
  assert.equal(markerAfter?.status, 'completed');
});

test('FASE 3A — 4. Re-sync / apertura de reserva Jogo existente NO intenta leer /users/{externalId}', async () => {
  const env = createPhase3aTestEnv('comp_a');
  seedBaseComplex(env, 'comp_a');
  env.blockedExternalUserIds.add('ext_jogo_host');
  env.seed('users', 'ext_jogo_host', {
    id: 'ext_jogo_host',
    complexId: 'comp_other',
    name: 'Host Jogo',
    phone: '1199001122',
  });
  env.seed('bookings', 'bk_jogo_sync', {
    id: 'bk_jogo_sync',
    complexId: 'comp_a',
    date: '2026-11-20',
    startTime: '17:00',
    endTime: '18:00',
    status: 'confirmado',
    createdSource: 'jogo',
    userId: 'ext_jogo_host',
    userName: 'Host Jogo',
    userPhone: '1199001122',
  });

  // Guardas estructurales en App.tsx y useCreateMatchModal.ts también deben prohibir getDoc directo sobre /users en modal
  const appSrc = fs.readFileSync(path.join(process.cwd(), 'src/App.tsx'), 'utf8');
  assert.match(appSrc, /isFromJogoBooking/);
  const modalSrc = fs.readFileSync(
    path.join(process.cwd(), 'src/modules/agenda/hooks/useCreateMatchModal.ts'),
    'utf8'
  );
  assert.match(modalSrc, /isInitialExternalJogoHost/);

  await syncUserMetricsWithBookingsWithAdapter(
    'ext_jogo_host',
    '1199001122',
    'comp_a',
    undefined,
    env.bookingMutationAdapter
  );
  assert.equal(env.metrics.unauthorizedUserReads.length, 0);
  assert.equal(env.metrics.writes.length, 0);
});

test('FASE 3A — 5. Venta POS de caja con userId externo funciona sin leer /users y guarda clientId=null', async () => {
  const env = createPhase3aTestEnv('comp_a');
  seedBaseComplex(env, 'comp_a');
  env.blockedExternalUserIds.add('ext_pos_u1');
  env.seed('users', 'ext_pos_u1', {
    id: 'ext_pos_u1',
    complexId: 'comp_other',
    name: 'Cliente Otra Sede',
    phone: '1133445566',
  });
  env.seed('products', 'prod_water', {
    id: 'prod_water',
    complexId: 'comp_a',
    name: 'Agua',
    price: 2000,
    stock: 10,
    batches: [{ batchId: 'b_1', quantity: 10, unitCost: 800, createdAt: '2026-11-01T10:00:00Z' }],
  });

  const ticket = await executePOSSaleWithAdapter(
    {
      complexId: 'comp_a',
      items: [{ productId: 'prod_water', name: 'Agua', quantity: 2, unitPrice: 2000, subtotal: 4000 }],
      payments: [{ amount: 4000, method: 'efectivo' }],
      total: 4000,
      userId: 'ext_pos_u1',
      userName: 'Externo POS',
      userPhone: '1133445566',
      idempotencyKey: 'pos_cash_ext_1',
    },
    env.financeMutationAdapter
  );

  assert.ok(ticket);
  assert.deepEqual(env.metrics.unauthorizedUserReads, []);
  const op = env.listCol('operations').find((o) => o.ticketCode === ticket);
  assert.ok(op);
  assert.equal(op.userId, 'ext_pos_u1');
  assert.equal(op.clientId, null);
  assert.equal(env.getRaw('products', 'prod_water')?.stock, 8);
});

test('FASE 3A — 6. Operación en cuenta corriente (fiado) con userId externo o derived falla controladamente con CERO escrituras parciales', async () => {
  const env = createPhase3aTestEnv('comp_a');
  seedBaseComplex(env, 'comp_a');
  env.blockedExternalUserIds.add('ext_fiado_u1');
  env.seed('users', 'ext_fiado_u1', {
    id: 'ext_fiado_u1',
    complexId: 'comp_other',
    name: 'Externo Fiado',
    debt: 0,
  });
  env.seed('products', 'prod_snack', {
    id: 'prod_snack',
    complexId: 'comp_a',
    name: 'Barrita',
    price: 1500,
    stock: 10,
    batches: [{ batchId: 'b_2', quantity: 10, unitCost: 700, createdAt: '2026-11-01T10:00:00Z' }],
  });

  // Caso A: userId externo de otro complejo
  await assert.rejects(
    () =>
      executePOSSaleWithAdapter(
        {
          complexId: 'comp_a',
          items: [{ productId: 'prod_snack', name: 'Barrita', quantity: 2, unitPrice: 1500, subtotal: 3000 }],
          payments: [{ amount: 3000, method: 'fiado' }],
          total: 3000,
          userId: 'ext_fiado_u1',
          userName: 'Externo Fiado',
          idempotencyKey: 'pos_fiado_ext_1',
        },
        env.financeMutationAdapter
      ),
    /ficha local registrada y accesible/i
  );

  // Caso B: userId sintético derived_*
  await assert.rejects(
    () =>
      createOperationWithInitialPaymentWithAdapter(
        {
          complexId: 'comp_a',
          operationType: 'pos_sale',
          contractualAmount: 3000,
          operatorId: 'uid_op',
          userId: 'derived_phone_1155001122',
          userName: 'Derivado Fiado',
          assignToCurrentAccount: true,
          customDebtAmount: 3000,
          idempotencyKey: 'pos_fiado_derived_1',
        },
        env.financeMutationAdapter
      ),
    /ficha local registrada y accesible/i
  );

  assert.deepEqual(env.metrics.unauthorizedUserReads, []);
  assert.equal(env.metrics.writes.length, 0);
  assert.equal(env.listCol('operations').length, 0);
  assert.equal(env.listCol('financial_movements').length, 0);
  assert.equal(env.listCol('complex_counters').length, 0);
  assert.equal(env.getRaw('products', 'prod_snack')?.stock, 10);
});

test('FASE 3A — 7. Creación de reserva cash/Pendiente con userId externo funciona (clientId=null, 0 lecturas /users) y bloqueo controlado si intenta fiado CC', async () => {
  const env = createPhase3aTestEnv('comp_a');
  seedBaseComplex(env, 'comp_a');
  env.blockedExternalUserIds.add('ext_bk_u1');
  env.seed('users', 'ext_bk_u1', {
    id: 'ext_bk_u1',
    complexId: 'comp_other',
    name: 'Externo Booking',
  });

  // Reserva cash / Pendiente (currentAccountDebtAmount = 0)
  const bkId = await createBookingWithAdapter(
    {
      complexId: 'comp_a',
      courtId: 'c_1',
      courtName: 'Cancha 1',
      date: '2026-11-21',
      startTime: '18:00',
      endTime: '19:00',
      price: 20000,
      deposit: 5000,
      status: 'confirmado',
      paymentStatus: 'partial',
      userId: 'derived_phone_1144556677',
      userName: 'Jugador Derivado',
      userPhone: '1144556677',
    },
    env.bookingMutationAdapter
  );
  assert.ok(bkId);
  assert.deepEqual(env.metrics.unauthorizedUserReads, []);
  const opDoc = env.getRaw('operations', `${bkId}-booking`);
  assert.ok(opDoc);
  assert.equal(opDoc.clientId, null);
  assert.equal(opDoc.currentAccountDebtAmount, 0);
  assert.equal(opDoc.amountPending, 15000);

  // Liquidación posterior en caja de ese saldo Pendiente (sin deuda CC) tampoco lee /users
  await settleLegacyOrVirtualDebtWithAdapter(
    {
      complexId: 'comp_a',
      operationId: `${bkId}-booking`,
      bookingId: bkId,
      operatorId: 'uid_op',
      userId: 'derived_phone_1144556677',
      userName: 'Jugador Derivado',
      totalPending: 15000,
      payments: [{ amount: 15000, paymentMethod: 'cash', idempotencyKey: 'settle_cash_derived_bk' }],
    },
    env.financeMutationAdapter
  );
  assert.deepEqual(env.metrics.unauthorizedUserReads, []);
  assert.equal(env.getRaw('operations', `${bkId}-booking`)?.paymentStatus, 'paid');

  // Reserva con cuenta corriente (assignToCurrentAccount = true) sin ficha local falla sin escrituras parciales
  const writesBeforeDebtBk = env.metrics.writes.length;
  await assert.rejects(
    () =>
      createOperationWithInitialPaymentWithAdapter(
        {
          complexId: 'comp_a',
          operationType: 'court_booking',
          contractualAmount: 20000,
          operatorId: 'uid_op',
          userId: 'ext_bk_u1',
          userName: 'Externo Booking',
          assignToCurrentAccount: true,
          customDebtAmount: 20000,
          idempotencyKey: 'bk_fiado_ext_fail',
        },
        env.financeMutationAdapter
      ),
    /ficha local registrada y accesible/i
  );
  assert.equal(env.metrics.writes.length, writesBeforeDebtBk);
});

test('FASE 3A — 8. Edición (updateBookingWithAdapter) de reserva Jogo existente funciona sin leer /users', async () => {
  const env = createPhase3aTestEnv('comp_a');
  seedBaseComplex(env, 'comp_a');
  env.blockedExternalUserIds.add('ext_edit_jogo');
  env.seed('users', 'ext_edit_jogo', {
    id: 'ext_edit_jogo',
    complexId: 'comp_other',
    name: 'Host Jogo Edit',
  });
  env.seed('bookings', 'bk_jogo_edit', {
    id: 'bk_jogo_edit',
    complexId: 'comp_a',
    courtId: 'c_1',
    courtName: 'Cancha 1',
    date: '2026-11-22',
    startTime: '19:00',
    endTime: '20:00',
    price: 18000,
    deposit: 5000,
    status: 'confirmado',
    paymentStatus: 'partial',
    createdSource: 'jogo',
    userId: 'ext_edit_jogo',
    userName: 'Host Jogo Edit',
    userPhone: '1122334455',
  });
  env.seed('operations', 'bk_jogo_edit-booking', {
    id: 'bk_jogo_edit-booking',
    complexId: 'comp_a',
    bookingId: 'bk_jogo_edit',
    operationType: 'court_booking',
    userId: 'ext_edit_jogo',
    clientId: null,
    contractualAmount: 18000,
    totalCollected: 5000,
    amountPending: 13000,
    currentAccountDebtAmount: 0,
    paymentStatus: 'partial',
    status: 'confirmado',
  });

  await updateBookingWithAdapter(
    'bk_jogo_edit',
    {
      deposit: 10000,
      amount_paid: 10000,
      paymentStatus: 'partial',
      courtId: 'c_2',
      courtName: 'Cancha 2',
    },
    env.bookingMutationAdapter
  );

  assert.deepEqual(env.metrics.unauthorizedUserReads, []);
  assert.equal(env.getRaw('bookings', 'bk_jogo_edit')?.deposit, 10000);
  assert.equal(env.getRaw('bookings', 'bk_jogo_edit')?.courtId, 'c_2');
  assert.equal(env.getRaw('operations', 'bk_jogo_edit-booking')?.clientId, null);
});

test('FASE 3A — 9. Cancelación de reserva cash y de operación cash con userId externo funcionan limpiamente sin leer /users', async () => {
  const env = createPhase3aTestEnv('comp_a');
  seedBaseComplex(env, 'comp_a');
  env.blockedExternalUserIds.add('ext_cash_cancel');
  env.seed('users', 'ext_cash_cancel', {
    id: 'ext_cash_cancel',
    complexId: 'comp_other',
    name: 'Externo Cancel',
  });

  // A. Cancelación de reserva cash local vinculada a userId externo (sin deuda CC)
  env.seed('bookings', 'bk_cash_cancel', {
    id: 'bk_cash_cancel',
    complexId: 'comp_a',
    courtId: 'c_1',
    courtName: 'Cancha 1',
    date: '2026-11-23',
    startTime: '20:00',
    endTime: '21:00',
    price: 16000,
    deposit: 6000,
    status: 'confirmado',
    paymentStatus: 'partial',
    userId: 'ext_cash_cancel',
    userName: 'Externo Cancel',
  });
  env.seed('operations', 'bk_cash_cancel-booking', {
    id: 'bk_cash_cancel-booking',
    complexId: 'comp_a',
    bookingId: 'bk_cash_cancel',
    operationType: 'court_booking',
    userId: 'ext_cash_cancel',
    clientId: null,
    contractualAmount: 16000,
    totalCollected: 6000,
    totalRefunded: 0,
    netCollected: 6000,
    retainedAmount: 0,
    amountPending: 10000,
    currentAccountDebtAmount: 0,
    paymentStatus: 'partial',
    status: 'confirmado',
  });

  const cancelBkRes = await cancelBookingWithPolicyWithAdapter(
    {
      complexId: 'comp_a',
      bookingId: 'bk_cash_cancel',
      refundChoice: 'none',
      operatorId: 'uid_op',
      idempotencyKey: 'cancel_bk_cash_ext',
    },
    env.bookingMutationAdapter
  );
  assert.equal(cancelBkRes.success, true);
  assert.equal(cancelBkRes.finalPaymentStatus, 'cancelled_retained');
  assert.equal(env.getRaw('bookings', 'bk_cash_cancel')?.status, 'cancelado');

  // B. Cancelación de operación POS cash vinculada a userId externo
  env.seed('operations', 'op_pos_cash_cancel', {
    id: 'op_pos_cash_cancel',
    complexId: 'comp_a',
    operationType: 'pos_sale',
    userId: 'ext_cash_cancel',
    clientId: null,
    contractualAmount: 4000,
    totalCollected: 4000,
    totalRefunded: 0,
    netCollected: 4000,
    retainedAmount: 0,
    amountPending: 0,
    currentAccountDebtAmount: 0,
    paymentStatus: 'paid',
    status: 'confirmado',
    items: [],
  });

  const cancelOpRes = await cancelOperationWithSettlementWithAdapter(
    {
      complexId: 'comp_a',
      operationId: 'op_pos_cash_cancel',
      policy: 'refund_deposit',
      refundPaymentMethod: 'cash',
      operatorId: 'uid_op',
      idempotencyKey: 'cancel_op_cash_ext',
    },
    env.financeMutationAdapter
  );
  assert.equal(cancelOpRes.success, true);
  assert.equal(cancelOpRes.paymentStatus, 'fully_refunded');
  assert.deepEqual(env.metrics.unauthorizedUserReads, []);
});

test('FASE 3A — 10. Cancelación y cobro de deuda histórica con currentAccountDebtAmount > 0 sin ficha local fallan controladamente sin escrituras parciales', async () => {
  const env = createPhase3aTestEnv('comp_a');
  seedBaseComplex(env, 'comp_a');
  env.blockedExternalUserIds.add('ext_debt_cancel');
  env.seed('users', 'ext_debt_cancel', {
    id: 'ext_debt_cancel',
    complexId: 'comp_other',
    name: 'Externo Ajeno',
    debt: 9000,
  });

  // A. Reserva histórica con currentAccountDebtAmount > 0 cuyo userId es externo/inaccesible
  env.seed('bookings', 'bk_debt_orphan', {
    id: 'bk_debt_orphan',
    complexId: 'comp_a',
    courtId: 'c_1',
    courtName: 'Cancha 1',
    date: '2026-11-24',
    startTime: '20:00',
    endTime: '21:00',
    price: 15000,
    deposit: 5000,
    status: 'confirmado',
    paymentStatus: 'partial',
    userId: 'ext_debt_cancel',
  });
  env.seed('operations', 'bk_debt_orphan-booking', {
    id: 'bk_debt_orphan-booking',
    complexId: 'comp_a',
    bookingId: 'bk_debt_orphan',
    operationType: 'court_booking',
    userId: 'ext_debt_cancel',
    contractualAmount: 15000,
    totalCollected: 5000,
    totalRefunded: 0,
    netCollected: 5000,
    retainedAmount: 0,
    amountPending: 10000,
    currentAccountDebtAmount: 5000,
    paymentStatus: 'partial',
    status: 'confirmado',
  });

  const writesBefore = env.metrics.writes.length;
  await assert.rejects(
    () =>
      cancelBookingWithPolicyWithAdapter(
        {
          complexId: 'comp_a',
          bookingId: 'bk_debt_orphan',
          refundChoice: 'none',
          operatorId: 'uid_op',
          idempotencyKey: 'cancel_bk_debt_fail',
        },
        env.bookingMutationAdapter
      ),
    /ficha local/i
  );

  // B. Cancelación desde Finanzas de la misma operación con deuda CC huérfana
  await assert.rejects(
    () =>
      cancelOperationWithSettlementWithAdapter(
        {
          complexId: 'comp_a',
          operationId: 'bk_debt_orphan-booking',
          policy: 'retain_deposit',
          operatorId: 'uid_op',
          idempotencyKey: 'cancel_op_debt_fail',
        },
        env.financeMutationAdapter
      ),
    /ficha local/i
  );

  // C. Cobro puntual y cobro batch sobre operación histórica con deuda CC sin ficha local válida
  await assert.rejects(
    () =>
      registerOperationPaymentWithAdapter(
        {
          complexId: 'comp_a',
          operationId: 'bk_debt_orphan-booking',
          amount: 2000,
          paymentMethod: 'cash',
          operatorId: 'uid_op',
          idempotencyKey: 'pay_debt_orphan_1',
        },
        env.financeMutationAdapter
      ),
    /ficha local/i
  );
  await assert.rejects(
    () =>
      registerOperationPaymentsBatchWithAdapter(
        {
          complexId: 'comp_a',
          operationId: 'bk_debt_orphan-booking',
          operatorId: 'uid_op',
          payments: [
            { amount: 1000, paymentMethod: 'cash', idempotencyKey: 'batch_orphan_1' },
            { amount: 1000, paymentMethod: 'transfer', idempotencyKey: 'batch_orphan_2' },
          ],
          idempotencyKey: 'batch_orphan_all',
        },
        env.financeMutationAdapter
      ),
    /ficha local/i
  );

  assert.equal(env.metrics.writes.length, writesBefore);
  assert.deepEqual(env.metrics.unauthorizedUserReads, []);
  assert.equal(env.getRaw('bookings', 'bk_debt_orphan')?.status, 'confirmado');
  assert.equal(env.getRaw('operations', 'bk_debt_orphan-booking')?.currentAccountDebtAmount, 5000);
  assert.equal(env.getRaw('users', 'ext_debt_cancel')?.debt, 9000);
});

test('FASE 3A — 11. Eliminación definitiva con deuda CC inaccesible falla sin borrar nada; sin deuda elimina sin leer /users', async () => {
  const env = createPhase3aTestEnv('comp_a');
  seedBaseComplex(env, 'comp_a');
  env.blockedExternalUserIds.add('ext_del_u1');
  env.seed('users', 'ext_del_u1', {
    id: 'ext_del_u1',
    complexId: 'comp_other',
    name: 'Externo Delete',
    debt: 4000,
  });

  // A. Operación POS con deuda CC pero sin ficha local accesible -> debe fallar antes de borrar nada
  env.seed('operations', 'op_del_debt_fail', {
    id: 'op_del_debt_fail',
    complexId: 'comp_a',
    operationType: 'pos_sale',
    userId: 'ext_del_u1',
    currentAccountDebtAmount: 4000,
    items: [],
  });
  env.seed('financial_movements', 'fm_del_debt_fail', {
    id: 'fm_del_debt_fail',
    complexId: 'comp_a',
    operationId: 'op_del_debt_fail',
    amount: 1000,
  });

  await assert.rejects(
    () =>
      permanentlyDeleteFinancialRecordWithAdapter(
        { complexId: 'comp_a', operationId: 'op_del_debt_fail', movementId: 'fm_del_debt_fail' },
        env.financeMutationAdapter
      ),
    /ficha local/i
  );
  assert.equal(env.metrics.writes.length, 0);
  assert.ok(env.getRaw('operations', 'op_del_debt_fail'));
  assert.ok(env.getRaw('financial_movements', 'fm_del_debt_fail'));

  // B. Operación POS cash (currentAccountDebtAmount = 0) con userId externo -> elimina limpiamente sin leer /users
  env.seed('operations', 'op_del_cash_ok', {
    id: 'op_del_cash_ok',
    complexId: 'comp_a',
    operationType: 'pos_sale',
    userId: 'ext_del_u1',
    clientId: null,
    currentAccountDebtAmount: 0,
    items: [],
  });
  env.seed('financial_movements', 'fm_del_cash_ok', {
    id: 'fm_del_cash_ok',
    complexId: 'comp_a',
    operationId: 'op_del_cash_ok',
    amount: 2000,
  });

  const resDel = await permanentlyDeleteFinancialRecordWithAdapter(
    { complexId: 'comp_a', operationId: 'op_del_cash_ok', movementId: 'fm_del_cash_ok' },
    env.financeMutationAdapter
  );
  assert.equal(resDel.success, true);
  assert.equal(env.getRaw('operations', 'op_del_cash_ok'), null);
  assert.equal(env.getRaw('financial_movements', 'fm_del_cash_ok'), null);
  assert.deepEqual(env.metrics.unauthorizedUserReads, []);
});

test('FASE 3A — 12. settleFiadoTransactionWithAdapter sin ficha local válida falla antes de modificar transactions (cero escrituras parciales)', async () => {
  const env = createPhase3aTestEnv('comp_a');
  seedBaseComplex(env, 'comp_a');
  env.blockedExternalUserIds.add('ext_tx_u1');
  env.seed('users', 'ext_tx_u1', {
    id: 'ext_tx_u1',
    complexId: 'comp_other',
    name: 'Externo Fiado TX',
    debt: 3500,
  });
  env.seed('transactions', 'tx_fiado_orphan', {
    id: 'tx_fiado_orphan',
    complexId: 'comp_a',
    userId: 'ext_tx_u1',
    total: 3500,
    paymentStatus: 'fiado',
    payments: [{ method: 'fiado', amount: 3500 }],
  });

  await assert.rejects(
    () =>
      settleFiadoTransactionWithAdapter(
        {
          transactionId: 'tx_fiado_orphan',
          fiadoAmount: 3500,
          newMethod: 'efectivo',
          userId: 'ext_tx_u1',
        },
        env.financeMutationAdapter
      ),
    /ficha local/i
  );

  // transactions NO debe quedar marcada como 'paid' tras el rechazo
  const txAfter = env.getRaw('transactions', 'tx_fiado_orphan');
  assert.equal(txAfter?.paymentStatus, 'fiado');
  assert.equal(txAfter?.payments?.[0]?.method, 'fiado');
  assert.equal(env.getRaw('users', 'ext_tx_u1')?.debt, 3500);
  assert.equal(env.metrics.writes.length, 0);
  assert.deepEqual(env.metrics.unauthorizedUserReads, []);
});
