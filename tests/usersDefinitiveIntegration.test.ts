import { beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  clearSessionNavigationState,
  resetClientSessionState,
  resetSharedDataStoresForTests,
} from '../src/shared/data';
import {
  deleteClientNonDestructiveWithAdapter,
  fetchClientById,
  resetClientsQueryStateForTests,
  type ClientMutationAdapter,
  type ClientQueryAdapter,
  type ClientRawRecord,
} from '../src/lib/clients';
import {
  createBookingWithAdapter,
  permanentlyDeleteBookingWithAdapter,
  resetBookingsQueryStateForTests,
  updateBookingWithAdapter,
  type BookingMutationAdapter,
  type BookingQueryAdapter,
} from '../src/lib/bookings';
import {
  backfillComplexUsersDirectoryAndAggregates,
  buildBackfillMarkerDocId,
  buildDirectoryDocId,
  buildFilterBuckets,
  buildSearchTermsForDirectory,
  buildStatsBucketDocId,
  buildUsersKpiSnapshot,
  createStatsReadAdapterFromQueryAdapter,
  ensureComplexUsersProjectionReady,
  fetchUsersDirectoryPage,
  fetchUsersPeriodKpis,
  matchesDirectoryItemFilters,
  reconcileComplexUsersProjection,
  resetUsersModuleStateForTests,
  syncBookingProjectionAndStats,
  syncClientProjectionAndStats,
  USERS_DIRECTORY_COLLECTION,
  USERS_PERIOD_OPTIONS,
  USERS_PROJECTION_VERSION,
  USERS_STATS_BUCKETS_COLLECTION,
  USERS_STATS_MEMBERS_COLLECTION,
  USERS_TOTAL_PERIOD_KEY,
  validateUniquePhoneForClient,
  type BackfillComplexUsersSourceAdapter,
  type UsersBootstrapAdapter,
  type UsersDirectoryQueryAdapter,
  type UsersProjectionWriteAdapter,
  type UsersStatsReadAdapter,
} from '../src/modules/users';
import { UsersBoardFilters } from '../src/modules/users/components/UsersBoardFilters';
import { UsersKpiCards } from '../src/modules/users/components/UsersKpiCards';
import { UsersPeriodSelector } from '../src/modules/users/components/UsersPeriodSelector';
import { BookingStepOneForm } from '../src/modules/agenda/components/BookingStepOneForm';
import { BookingStepTwoPayment } from '../src/modules/agenda/components/BookingStepTwoPayment';
import { mapDirectoryItemToSelectorUser } from '../src/modules/agenda/hooks/useCreateMatchModal';

const ROOT_DIR = path.resolve(import.meta.dirname, '..');

function arrayUnionSentinel(...elements: unknown[]) {
  return { __op: 'arrayUnion', elements };
}

function arrayRemoveSentinel(...elements: unknown[]) {
  return { __op: 'arrayRemove', elements };
}

function applyFieldOperations(
  target: Record<string, any>,
  patch: Record<string, any>
): Record<string, any> {
  const next = structuredClone(target);
  for (const [key, val] of Object.entries(patch)) {
    if (val && typeof val === 'object' && val.__op === 'arrayUnion') {
      const prevArr = Array.isArray(next[key]) ? [...next[key]] : [];
      for (const item of val.elements) {
        if (!prevArr.includes(item)) prevArr.push(item);
      }
      next[key] = prevArr;
    } else if (val && typeof val === 'object' && val.__op === 'arrayRemove') {
      const prevArr = Array.isArray(next[key]) ? [...next[key]] : [];
      const toRemove = new Set(val.elements);
      next[key] = prevArr.filter((item) => !toRemove.has(item));
    } else if (val && typeof val === 'object' && val.__op === 'deleteField') {
      delete next[key];
    } else if (key.includes('.')) {
      const parts = key.split('.');
      let cur = next;
      for (let i = 0; i < parts.length - 1; i += 1) {
        if (!cur[parts[i]] || typeof cur[parts[i]] !== 'object') cur[parts[i]] = {};
        cur = cur[parts[i]];
      }
      cur[parts[parts.length - 1]] = structuredClone(val);
    } else {
      next[key] = structuredClone(val);
    }
  }
  return next;
}

function createFullStackInMemoryEnv(
  complexConfigs: Record<string, Record<string, any>> = {},
  referenceNow?: Date
) {
  const dbMap = new Map<string, Map<string, Record<string, any>>>();
  let seq = 1;
  const stats = {
    queryClientPages: 0,
    clientPointReads: 0,
    directoryQueries: 0,
    directoryDocsRead: 0,
    statsBucketReads: 0,
    projectionWrites: 0,
  };

  const getCol = (colName: string) => {
    let col = dbMap.get(colName);
    if (!col) {
      col = new Map<string, Record<string, any>>();
      dbMap.set(colName, col);
    }
    return col;
  };

  for (const [cid, cfg] of Object.entries(complexConfigs)) {
    getCol('complejos').set(cid, structuredClone({ id: cid, timeZone: 'America/Argentina/Buenos_Aires', ...cfg }));
  }

  const seed = (colName: string, docId: string, data: Record<string, any>) => {
    getCol(colName).set(docId, structuredClone({ id: docId, ...data }));
  };

  const readDoc = (colName: string, docId: string): (Record<string, any> & { id: string }) | null => {
    const val = getCol(colName).get(docId);
    return val ? (structuredClone(val) as Record<string, any> & { id: string }) : null;
  };

  const listCol = (colName: string): Array<Record<string, any> & { id: string }> =>
    Array.from(getCol(colName).entries()).map(([id, data]) =>
      structuredClone({ ...data, id }) as Record<string, any> & { id: string }
    );

  const writeAdapter: UsersProjectionWriteAdapter = {
    async getDoc(colName, docId) {
      const found = getCol(colName).get(docId);
      return {
        exists: Boolean(found),
        id: docId,
        data: found ? structuredClone(found) : null,
      };
    },
    async setDoc(colName, docId, data, options) {
      stats.projectionWrites += 1;
      const col = getCol(colName);
      if (options?.merge) {
        const prev = col.get(docId) || {};
        col.set(docId, structuredClone(applyFieldOperations(prev, { ...data, id: docId })));
      } else {
        col.set(docId, structuredClone({ ...data, id: docId }));
      }
    },
    async deleteDoc(colName, docId) {
      stats.projectionWrites += 1;
      getCol(colName).delete(docId);
    },
    async queryByLookupKeys(colName, complexId, lookupKeys, limitCount = 10) {
      const wanted = new Set(lookupKeys);
      const out: Array<{ id: string; data: Record<string, any> }> = [];
      for (const [id, data] of getCol(colName).entries()) {
        if (String(data.complexId || '').trim() !== complexId) continue;
        const keys: string[] = Array.isArray(data.lookupKeys) ? data.lookupKeys : [];
        if (keys.some((k) => wanted.has(k))) {
          out.push({ id, data: structuredClone(data) });
          if (out.length >= limitCount) break;
        }
      }
      return out;
    },
    async queryAllInComplex(colName, complexId) {
      const out: Array<{ id: string; data: Record<string, any> }> = [];
      for (const [id, data] of getCol(colName).entries()) {
        if (String(data.complexId || '').trim() === complexId) {
          out.push({ id, data: structuredClone(data) });
        }
      }
      return out;
    },
    async commitBatchWrites(writes) {
      for (const w of writes) {
        if (w.kind === 'delete') {
          await writeAdapter.deleteDoc!(w.collectionName, w.docId);
        } else {
          await writeAdapter.setDoc(w.collectionName, w.docId, w.data || {}, { merge: w.merge });
        }
      }
    },
    async getComplexData(complexId) {
      return readDoc('complejos', complexId) || { timeZone: 'America/Argentina/Buenos_Aires' };
    },
    async findRegisteredClient({ complexId, clientId, normalizedPhone }) {
      const users = listCol('users').filter((u) => u.complexId === complexId);
      if (clientId) {
        const byId = users.find(
          (u) =>
            u.id === clientId ||
            String(u.canonicalId || '').trim() === clientId ||
            String(u.canonicalUserId || '').trim() === clientId
        );
        if (byId) return { id: byId.id, data: byId };
      }
      if (normalizedPhone) {
        const wantedDigits = String(normalizedPhone).replace(/\D/g, '');
        const byPhone = users.find((u) => {
          const docDigits = String(u.phone || '').replace(/\D/g, '');
          return (
            docDigits &&
            wantedDigits &&
            (docDigits === wantedDigits ||
              (docDigits.length >= 10 &&
                wantedDigits.length >= 10 &&
                docDigits.slice(-10) === wantedDigits.slice(-10)))
          );
        });
        if (byPhone) return { id: byPhone.id, data: byPhone };
      }
      return null;
    },
  };

  const queryAdapter: UsersDirectoryQueryAdapter = {
    db: {},
    collection: (_db, colName) => ({ colName }),
    doc: (_db, colName, docId) => ({ colName, docId }),
    query: (colRef, ...constraints) => ({ colName: colRef.colName, constraints }),
    where: (field, op, value) => ({ kind: 'where', field, op, value }),
    orderBy: (field, direction = 'asc') => ({ kind: 'orderBy', field, direction }),
    limit: (n) => ({ kind: 'limit', value: n }),
    startAfter: (docSnap) => ({ kind: 'startAfter', docSnap }),
    documentId: () => '__name__',
    async getDoc(docRef) {
      stats.statsBucketReads += 1;
      const d = getCol(docRef.colName).get(docRef.docId);
      return {
        exists: () => Boolean(d),
        id: docRef.docId,
        data: () => (d ? structuredClone(d) : undefined),
      };
    },
    async getDocs(qRef) {
      stats.directoryQueries += 1;
      const constraints: any[] = qRef.constraints || [];
      let rows = Array.from(getCol(qRef.colName).entries()).map(([id, data]) => ({
        id,
        ...structuredClone(data),
      }));

      for (const c of constraints) {
        if (c.kind !== 'where') continue;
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

      const orders = constraints.filter((c) => c.kind === 'orderBy');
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

      const sa = constraints.find((c) => c.kind === 'startAfter');
      if (sa?.docSnap?.id) {
        const idx = rows.findIndex((r) => r.id === sa.docSnap.id);
        if (idx >= 0) rows = rows.slice(idx + 1);
      }

      const lim = constraints.find((c) => c.kind === 'limit');
      if (lim && typeof lim.value === 'number') {
        rows = rows.slice(0, lim.value);
      }

      stats.directoryDocsRead += rows.length;
      return {
        docs: rows.map((r) => ({
          id: r.id,
          data: () => structuredClone(r),
        })),
      };
    },
  };

  const statsAdapter: UsersStatsReadAdapter = createStatsReadAdapterFromQueryAdapter(queryAdapter);

  const clientQueryAdapter: ClientQueryAdapter = {
    async queryPage({ complexId, afterDocId, limitCount }) {
      stats.queryClientPages += 1;
      const rows = listCol('users')
        .filter((u) => u.complexId === complexId)
        .sort((a, b) => String(a.id).localeCompare(String(b.id)))
        .filter((u) => !afterDocId || String(u.id).localeCompare(afterDocId) > 0);
      return rows.slice(0, limitCount) as ClientRawRecord[];
    },
    async fetchById(clientId) {
      stats.clientPointReads += 1;
      return readDoc('users', clientId) as ClientRawRecord | null;
    },
    async queryByPhoneField({ complexId, field, value, limitCount }) {
      return listCol('users')
        .filter((u) => u.complexId === complexId && u[field] === value)
        .slice(0, limitCount) as ClientRawRecord[];
    },
    async queryByCanonicalIdField({ complexId, field, value, limitCount }) {
      return listCol('users')
        .filter((u) => u.complexId === complexId && u[field] === value)
        .slice(0, limitCount) as ClientRawRecord[];
    },
  };

  const clientMutationAdapter: ClientMutationAdapter = {
    queryAdapter: clientQueryAdapter,
    generateNewClientId: () => `cli_gen_${seq++}`,
    getCurrentAuthUid: () => 'op_uid_1',
    fetchComplexTimeZone: async (cid) => readDoc('complejos', cid)?.timeZone || 'America/Argentina/Buenos_Aires',
    getNowParts: () => ({ ymd: '2026-11-20', hhmm: '14:00' }),
    updateClientFields: async (clientId, patch) => {
      const prev = readDoc('users', clientId) || {};
      getCol('users').set(clientId, applyFieldOperations(prev, { ...patch, id: clientId }));
    },
    setClientDocument: async (clientId, payload) => {
      getCol('users').set(clientId, structuredClone({ ...payload, id: clientId }));
    },
    arrayUnion: arrayUnionSentinel,
    arrayRemove: arrayRemoveSentinel,
    queryCascadeTargets: async ({ complexId, clientIdCandidates, phoneCandidates }) => {
      const matches = (d: Record<string, any>) =>
        d.complexId === complexId &&
        (clientIdCandidates.includes(String(d.userId || d.host_id || d.clientId || '')) ||
          phoneCandidates.includes(String(d.userPhone || d.clientPhone || '')));
      return {
        bookings: listCol('bookings').filter(matches).map((d) => ({ id: d.id, data: d })),
        operations: listCol('operations').filter(matches).map((d) => ({ id: d.id, data: d })),
        transactions: listCol('transactions').filter(matches).map((d) => ({ id: d.id, data: d })),
        financialMovements: listCol('financial_movements').filter(matches).map((d) => ({ id: d.id, data: d })),
      };
    },
    commitCascadeBatchChunk: async (writes) => {
      const collectionByKind = {
        booking: 'bookings',
        operation: 'operations',
        transaction: 'transactions',
        financial_movement: 'financial_movements',
      } as const;
      for (const w of writes) {
        const colName = collectionByKind[w.kind];
        const prev = getCol(colName).get(w.id) || {};
        getCol(colName).set(w.id, applyFieldOperations(prev, w.patch));
      }
    },
    onClientSynced: async ({ complexId, client, previousClient }) => {
      await syncClientProjectionAndStats({
        complexId,
        client,
        previousClient,
        adapter: writeAdapter,
        now: referenceNow,
      });
    },
  };

  const bookingQueryAdapter: BookingQueryAdapter = {
    ...(queryAdapter as any),
    onSnapshot() {
      return () => {};
    },
  };

  const bookingMutationAdapter: BookingMutationAdapter = {
    queryAdapter: bookingQueryAdapter,
    generateNewBookingId: () => `bk_gen_${seq++}`,
    getCurrentAuthUid: () => 'op_uid_1',
    async runTransaction(fn) {
      const staged: Array<
        | { op: 'set'; col: string; id: string; data: any; merge?: boolean }
        | { op: 'update'; col: string; id: string; patch: any }
        | { op: 'delete'; col: string; id: string }
      > = [];
      const tx = {
        async getDoc(colName: string, docId: string) {
          const found = getCol(colName).get(docId);
          return {
            exists: Boolean(found),
            id: docId,
            data: found ? structuredClone(found) : null,
          };
        },
        setDoc(colName: string, docId: string, data: any, options?: { merge?: boolean }) {
          staged.push({ op: 'set', col: colName, id: docId, data, merge: options?.merge });
        },
        updateDoc(colName: string, docId: string, patch: any) {
          staged.push({ op: 'update', col: colName, id: docId, patch });
        },
        deleteDoc(colName: string, docId: string) {
          staged.push({ op: 'delete', col: colName, id: docId });
        },
      };
      const result = await fn(tx);
      for (const s of staged) {
        if (s.op === 'delete') {
          getCol(s.col).delete(s.id);
        } else if (s.op === 'set') {
          const col = getCol(s.col);
          if (s.merge) {
            const prev = col.get(s.id) || {};
            col.set(s.id, applyFieldOperations(prev, { ...s.data, id: s.id }));
          } else {
            col.set(s.id, structuredClone({ ...s.data, id: s.id }));
          }
        } else {
          const col = getCol(s.col);
          const prev = col.get(s.id) || {};
          col.set(s.id, applyFieldOperations(prev, s.patch));
        }
      }
      return result;
    },
    async fetchDoc(colName, docId) {
      const found = getCol(colName).get(docId);
      return {
        exists: Boolean(found),
        id: docId,
        data: found ? structuredClone(found) : null,
      };
    },
    async setDoc(colName, docId, data, options) {
      const col = getCol(colName);
      if (options?.merge) {
        const prev = col.get(docId) || {};
        col.set(docId, applyFieldOperations(prev, { ...data, id: docId }));
      } else {
        col.set(docId, structuredClone({ ...data, id: docId }));
      }
    },
    async updateDoc(colName, docId, patch) {
      const col = getCol(colName);
      const prev = col.get(docId) || {};
      col.set(docId, applyFieldOperations(prev, patch));
    },
    async queryWhereLimit(colName, filters, limitCount = 50) {
      let rows = listCol(colName);
      for (const [f, val] of filters) {
        rows = rows.filter((r) => r[f] === val);
      }
      return rows.slice(0, limitCount).map((r) => ({ id: r.id, data: r }));
    },
    async releaseLockFieldOrRemoveBooking(lockKey, bookingId) {
      const lock = getCol('booking_locks').get(lockKey);
      if (lock?.bookings?.[bookingId]) {
        delete lock.bookings[bookingId];
      }
    },
    async commitDeleteBookingBatches({ dependencyDeletes, bookingId, userDebtUpdate }) {
      for (const d of dependencyDeletes) {
        getCol(d.collectionName).delete(d.id);
      }
      if (userDebtUpdate) {
        const u = getCol('users').get(userDebtUpdate.userId);
        if (u) {
          u.debt = userDebtUpdate.nextDebt;
          u.hasDebt = userDebtUpdate.nextDebt > 0;
        }
      }
      getCol('bookings').delete(bookingId);
    },
    fetchComplexDocData: async (cid) => readDoc('complejos', cid),
    getCachedComplexDoc: (cid) => {
      const d = readDoc('complejos', cid);
      return d ? { exists: true, id: cid, data: d } : undefined;
    },
    getCachedFullComplexBookings: () => ({ hit: false }),
    fetchClientByIdForSync: async ({ complexId, clientId }) => {
      const d = readDoc('users', clientId);
      if (!d || d.complexId !== complexId) return { found: false };
      return { found: true, client: d };
    },
    findClientByPhoneForSync: async ({ complexId, phone }) => {
      const d = listCol('users').find((u) => u.complexId === complexId && u.phone === phone);
      return d ? { found: true, client: d } : { found: false };
    },
    checkUserDocAccessible: async (complexId, userId) => {
      const d = readDoc('users', userId);
      return Boolean(d && d.complexId === complexId);
    },
    timestampFromMillis: (ms) => ({ seconds: Math.floor(ms / 1000), nanoseconds: (ms % 1000) * 1e6, _ms: ms }),
    serverTimestamp: () => new Date('2026-11-20T15:00:00Z').toISOString(),
    arrayUnion: arrayUnionSentinel,
    arrayRemove: arrayRemoveSentinel,
    cleanDocument: (obj) => {
      const copy: Record<string, any> = {};
      for (const [k, v] of Object.entries(obj)) {
        if (v !== undefined) copy[k] = v;
      }
      return copy as any;
    },
    handlePermissionDeniedWrite: (err) => {
      throw err;
    },
    onClientProjectionSync: async ({ complexId, client, previousClient }) => {
      await syncClientProjectionAndStats({
        complexId,
        client,
        previousClient,
        adapter: writeAdapter,
        now: referenceNow,
      });
    },
    onBookingProjectionSync: async ({ complexId, bookingId, beforeBooking, afterBooking }) => {
      await syncBookingProjectionAndStats({
        complexId,
        bookingId,
        beforeBooking,
        afterBooking,
        adapter: writeAdapter,
        now: referenceNow,
      });
    },
  };

  const makeBootstrapAdapter = (overrideMarker?: {
    readMarker?: UsersBootstrapAdapter['readMarker'];
    writeMarker?: UsersBootstrapAdapter['writeMarker'];
    writeAdapter?: UsersProjectionWriteAdapter;
  }): UsersBootstrapAdapter => ({
    async readMarker(complexId) {
      if (overrideMarker?.readMarker) return overrideMarker.readMarker(complexId);
      const markerId = buildBackfillMarkerDocId(complexId);
      const d = readDoc(USERS_STATS_BUCKETS_COLLECTION, markerId);
      if (!d) return { exists: false, projectionVersion: 0 };
      return {
        exists: true,
        projectionVersion: Number(d.projectionVersion || 0),
        status: d.status,
        needsReconcile: Boolean(d.needsReconcile),
        phase: d.phase,
        clientsProcessed: d.clientsProcessed,
        bookingsProcessed: d.bookingsProcessed,
        writesCommitted: d.writesCommitted,
        totalPlannedWrites: d.totalPlannedWrites,
        updatedAtMs: d.updatedAtMs,
        completedAtMs: d.completedAtMs,
      };
    },
    async writeMarker(complexId, payload) {
      if (overrideMarker?.writeMarker) return overrideMarker.writeMarker(complexId, payload);
      const markerId = buildBackfillMarkerDocId(complexId);
      await writeAdapter.setDoc(USERS_STATS_BUCKETS_COLLECTION, markerId, payload, { merge: true });
    },
    sourceAdapter: {
      paginateClients: async ({ complexId, batchSize, onBatch }) => {
        const all = listCol('users')
          .filter((u) => u.complexId === complexId)
          .sort((a, b) => a.id.localeCompare(b.id));
        for (let i = 0; i < all.length; i += batchSize) {
          await onBatch(all.slice(i, i + batchSize).map((d) => ({ id: d.id, data: d })));
        }
        return all.length;
      },
      paginateBookings: async ({ complexId, batchSize, onBatch }) => {
        const all = listCol('bookings')
          .filter((b) => b.complexId === complexId)
          .sort((a, b) => a.id.localeCompare(b.id));
        for (let i = 0; i < all.length; i += batchSize) {
          await onBatch(all.slice(i, i + batchSize).map((d) => ({ id: d.id, data: d })));
        }
        return all.length;
      },
      listExistingProjectionDocs: async (colName, complexId) =>
        listCol(colName)
          .filter((d) => d.complexId === complexId)
          .map((d) => ({ id: d.id, data: d })),
    },
    writeAdapter: overrideMarker?.writeAdapter ?? writeAdapter,
  });

  return {
    stats,
    seed,
    readDoc,
    listCol,
    writeAdapter,
    queryAdapter,
    statsAdapter,
    clientQueryAdapter,
    clientMutationAdapter,
    bookingMutationAdapter,
    makeBootstrapAdapter,
  };
}

beforeEach(() => {
  resetSharedDataStoresForTests();
  resetUsersModuleStateForTests();
  resetClientsQueryStateForTests();
  resetBookingsQueryStateForTests();
  clearSessionNavigationState();
  resetClientSessionState();
});

test('1. Agenda selector: busca y pagina desde complex_user_directory sin descargar /users completo, hidrata cliente puntual y valida teléfono', async () => {
  const appSrc = fs.readFileSync(path.join(ROOT_DIR, 'src/App.tsx'), 'utf8');
  const modalHookSrc = fs.readFileSync(
    path.join(ROOT_DIR, 'src/modules/agenda/hooks/useCreateMatchModal.ts'),
    'utf8'
  );

  // A: App.tsx desacoplado de mode:'full' en CreateMatchModal
  assert.doesNotMatch(appSrc, /isCreateMatchOpen\s*\|\|\s*Boolean\(agendaSettleModalTarget\)/);
  assert.match(appSrc, /clientSourceMode="directory"/);
  assert.match(modalHookSrc, /fetchUsersDirectoryPage/);
  assert.match(modalHookSrc, /fetchClientById/);
  assert.match(modalHookSrc, /validateUniquePhoneForClient/);

  const env = createFullStackInMemoryEnv({
    comp_agenda: { timeZone: 'America/Argentina/Buenos_Aires' },
  });

  // Sembrar 22 jugadores en directorio (sin descargar /users completo)
  for (let i = 1; i <= 22; i += 1) {
    const pad = String(i).padStart(2, '0');
    const phone = `115000${String(100 + i)}`;
    const name = i === 21 ? 'Zoe Buscada Pag2' : `Jugador Selector ${pad}`;
    env.seed(USERS_DIRECTORY_COLLECTION, buildDirectoryDocId('comp_agenda', `phone:${phone}`), {
      complexId: 'comp_agenda',
      identityKey: `phone:${phone}`,
      kind: 'registered',
      clientId: `usr_sel_${i}`,
      canonicalId: `canon_${i}`,
      lookupKeys: [`id:usr_sel_${i}`, `phone:${phone}`],
      name,
      nameLower: name.toLowerCase(),
      phone,
      normalizedPhone: phone,
      email: `sel${i}@test.com`,
      searchTerms: buildSearchTermsForDirectory({ name, phone, normalizedPhone: phone }),
      filterBuckets: buildFilterBuckets(1, 0),
      hidden: false,
      status: 'activo',
      reservasCount: 1,
      playedCount: 0,
      sortActivityMs: 2_000_000_000_000 - i * 1000,
      projectionVersion: USERS_PROJECTION_VERSION,
    });
  }
  env.seed('users', 'usr_sel_21', {
    id: 'usr_sel_21',
    complexId: 'comp_agenda',
    name: 'Zoe Buscada Pag2 Full',
    phone: '115000121',
    email: 'zoe.full@test.com',
    canonicalId: 'canon_21',
    historicalIds: ['legacy_21'],
  });

  // Página 1 (15) y Cargar más (7) desde directorio, con 0 descargas completas de /users
  const p1 = await fetchUsersDirectoryPage({
    complexId: 'comp_agenda',
    pageSize: 15,
    adapter: env.queryAdapter,
  });
  assert.equal(p1.items.length, 15);
  assert.equal(p1.hasMore, true);
  assert.equal(env.stats.queryClientPages, 0);

  const p2 = await fetchUsersDirectoryPage({
    complexId: 'comp_agenda',
    pageSize: 15,
    cursor: p1.nextCursor,
    adapter: env.queryAdapter,
  });
  assert.equal(p2.items.length, 7);
  assert.equal(p2.hasMore, false);
  assert.equal(env.stats.queryClientPages, 0);

  // Búsqueda remota encuentra a Zoe aunque estaba en la página 2 (> pageSize)
  const searchZoe = await fetchUsersDirectoryPage({
    complexId: 'comp_agenda',
    search: 'Zoe',
    pageSize: 15,
    adapter: env.queryAdapter,
  });
  assert.equal(searchZoe.items.length, 1);
  const mappedZoe = mapDirectoryItemToSelectorUser(searchZoe.items[0]);
  assert.equal(mappedZoe.id, 'usr_sel_21');
  assert.equal(mappedZoe.canonicalId, 'canon_21');

  // Hidratación puntual por id lee solo /users/usr_sel_21 (1 getById, 0 listados)
  const hydrated = await fetchClientById({
    complexId: 'comp_agenda',
    clientId: String(mappedZoe.id),
    adapter: env.clientQueryAdapter,
  });
  assert.equal(hydrated.found, true);
  assert.equal(hydrated.client?.name, 'Zoe Buscada Pag2 Full');
  assert.equal(env.stats.clientPointReads, 1);
  assert.equal(env.stats.queryClientPages, 0);

  // Validación de teléfono único detecta colisión contra directorio aunque no se descargó /users
  await assert.rejects(
    () =>
      validateUniquePhoneForClient({
        complexId: 'comp_agenda',
        phone: '115000105',
        directoryAdapter: env.queryAdapter,
      }),
    /Ya existe otro jugador registrado/i
  );

  // UI del selector renderiza botón Cargar más clientes y estado de error+reintento
  const stepOneHtml = renderToStaticMarkup(
    React.createElement(BookingStepOneForm, {
      data: { court_id: 'c1', date: '2026-11-20', time: '18:00' },
      setData: () => {},
      courts: [{ id: 'c1', name: 'Cancha 1', price: 25000 }] as any,
      selectedCourt: { id: 'c1', name: 'Cancha 1', price: 25000 } as any,
      priceTotal: 25000,
      selectedDuration: 60,
      durationOptions: [{ duration: 60, available: true, price: 25000 }] as any,
      selectedUserName: '',
      isSelectUserOpen: true,
      setIsSelectUserOpen: () => {},
      userSearch: '',
      setUserSearch: () => {},
      userSearchInputRef: { current: null },
      filteredUsers: p1.items.map(mapDirectoryItemToSelectorUser),
      hasMoreClients: true,
      onLoadMoreClients: () => {},
      onOpenNewUser: () => {},
      allHalfHourSlots: ['18:00'],
      displayHours: ['18:00'],
      isCourtOccupiedForTime: () => false,
      onCourtChange: () => {},
      errorMessage: null,
    })
  );
  assert.match(stepOneHtml, /Cargar más clientes/);

  const stepTwoHtml = renderToStaticMarkup(
    React.createElement(BookingStepTwoPayment, {
      priceTotal: 25000,
      selectedCourtName: 'Cancha 1',
      startTime: '18:00',
      endTimeStr: '19:00',
      hasClient: false,
      clientDisplayName: '',
      clientDisplayPhone: '',
      isBookingClientBlocked: false,
      isBookingClientSearchOpen: true,
      setIsBookingClientSearchOpen: () => {},
      bookingClientBoxRef: { current: null },
      userSearch: '',
      setUserSearch: () => {},
      filteredUsers: p1.items.map(mapDirectoryItemToSelectorUser),
      hasMoreClients: true,
      onLoadMoreClients: () => {},
      setData: () => {},
      bookingPayments: [{ id: 'p1', method: 'Pendiente', amount: 25000 }],
      setBookingPayments: () => {},
      isBookingFalta: false,
      bookingFaltante: 0,
      bookingSobrante: 0,
      canConfirmBooking: true,
      isSubmitting: false,
      errorMessage: null,
      deleteBookingMenuRowId: null,
      setDeleteBookingMenuRowId: () => {},
      isBookingPaymentSheetOpen: false,
      setIsBookingPaymentSheetOpen: () => {},
      editingBookingPaymentIndex: null,
      setEditingBookingPaymentIndex: () => {},
      orderedBookingMethods: ['Efectivo'],
      bookingSheetDragControls: {} as any,
      onRemovePaymentBlock: () => {},
      onAutocorrectSobrante: () => {},
      onAddPaymentMethod: () => {},
      onChangeBlockMethod: () => {},
      onSaveMethodsOrder: () => {},
      onSubmit: () => {},
    })
  );
  assert.match(stepTwoHtml, /Cargar más clientes/);
});

test('2. Ciclo de vida real: baja lógica decrece ambos KPIs, reactivación por creación/edición los restaura, y borrar última reserva oculta huérfano y decrementa Usuarios', async () => {
  const now = new Date('2026-11-20T15:00:00Z');
  const tz = { timeZone: 'America/Argentina/Buenos_Aires' };
  const env = createFullStackInMemoryEnv(
    {
      comp_life: { timeZone: 'America/Argentina/Buenos_Aires', courts: [{ id: 'c1', name: 'Cancha 1' }] },
    },
    now
  );

  // Usuario con fecha de alta en Nov 2026 y 1 reserva ya jugada en Nov 2026
  env.seed('users', 'usr_lucia', {
    id: 'usr_lucia',
    complexId: 'comp_life',
    name: 'Lucía Activa',
    phone: '1155551111',
    createdAt: '2026-11-05T12:00:00.000Z',
    status: 'activo',
  });
  env.seed('bookings', 'bk_hist_1', {
    id: 'bk_hist_1',
    complexId: 'comp_life',
    courtId: 'c1',
    date: '2026-11-10',
    startTime: '18:00',
    endTime: '19:00',
    durationMinutes: 60,
    price: 20000,
    deposit: 20000,
    status: 'jugado',
    paymentStatus: 'pagado',
    userId: 'usr_lucia',
    userName: 'Lucía Activa',
    userPhone: '1155551111',
  });

  // Backfill inicial
  await ensureComplexUsersProjectionReady({
    complexId: 'comp_life',
    now,
    temporalContext: tz,
    bootstrapAdapter: env.makeBootstrapAdapter(),
  });

  const getKpi = async (period: 'this_month' | 'total') => {
    const res = await fetchUsersPeriodKpis({
      complexId: 'comp_life',
      period,
      now,
      temporalContext: tz,
      adapter: env.statsAdapter,
    });
    return {
      usuarios: res.snapshot.cards.find((c) => c.key === 'usuarios')?.value ?? -1,
      activos: res.snapshot.cards.find((c) => c.key === 'activos')?.value ?? -1,
      organizadores: res.snapshot.cards.find((c) => c.key === 'organizadores')?.value ?? -1,
    };
  };

  assert.deepEqual(await getKpi('this_month'), { usuarios: 1, activos: 1, organizadores: 1 });
  assert.deepEqual(await getKpi('total'), { usuarios: 1, activos: 1, organizadores: 1 });

  // A. Baja no destructiva de Lucía (con historial previo): oculta directorio y decrementa Usuarios + Activos + Organizadores
  await deleteClientNonDestructiveWithAdapter('usr_lucia', 'comp_life', env.clientMutationAdapter);

  const dirAfterDelete = await fetchUsersDirectoryPage({
    complexId: 'comp_life',
    forceRefresh: true,
    now,
    temporalContext: tz,
    adapter: env.queryAdapter,
  });
  assert.equal(dirAfterDelete.items.length, 0);
  assert.deepEqual(await getKpi('this_month'), { usuarios: 0, activos: 0, organizadores: 0 });
  assert.deepEqual(await getKpi('total'), { usuarios: 0, activos: 0, organizadores: 0 });

  // B. Reactivación al crear nueva reserva para el cliente previamente oculto (preserva historial previo sin duplicar ni dejar oculto)
  const newBkId = await createBookingWithAdapter(
    {
      complexId: 'comp_life',
      courtId: 'c1',
      courtName: 'Cancha 1',
      date: '2026-11-22',
      startTime: '19:00',
      endTime: '20:00',
      durationMinutes: 60,
      price: 20000,
      deposit: 0,
      status: 'confirmado',
      paymentStatus: 'pendiente',
      userId: 'usr_lucia',
      userName: 'Lucía Activa',
      userPhone: '1155551111',
    },
    env.bookingMutationAdapter
  );

  const reactivatedUserDoc = env.readDoc('users', 'usr_lucia');
  assert.ok(reactivatedUserDoc);
  assert.equal((reactivatedUserDoc.hiddenForComplexIds || []).includes('comp_life'), false);
  const dirAfterReactivation = await fetchUsersDirectoryPage({
    complexId: 'comp_life',
    forceRefresh: true,
    now,
    temporalContext: tz,
    adapter: env.queryAdapter,
  });
  assert.equal(dirAfterReactivation.items.length, 1);
  assert.equal(dirAfterReactivation.items[0].rawDoc.hidden, false);
  assert.equal(dirAfterReactivation.items[0].reservas, 2); // bk_hist_1 + newBkId
  assert.deepEqual(await getKpi('this_month'), { usuarios: 1, activos: 1, organizadores: 1 });
  assert.deepEqual(await getKpi('total'), { usuarios: 1, activos: 1, organizadores: 1 });

  // C. Reactivación vía updateBookingWithAdapter al reasignar otro usuario oculto
  env.seed('users', 'usr_marco', {
    id: 'usr_marco',
    complexId: 'comp_life',
    name: 'Marco Oculto',
    phone: '1155552222',
    createdAt: '2026-11-02T12:00:00.000Z',
    hiddenForComplexIds: ['comp_life'],
    deletedByComplexIds: ['comp_life'],
    deletedAt: '2026-11-15T12:00:00.000Z',
  });
  await syncClientProjectionAndStats({
    complexId: 'comp_life',
    client: env.readDoc('users', 'usr_marco')!,
    previousClient: null,
    adapter: env.writeAdapter,
  });
  assert.deepEqual(await getKpi('total'), { usuarios: 1, activos: 1, organizadores: 1 });

  // Reasignar newBkId de Lucía a Marco mediante updateBookingWithAdapter
  await updateBookingWithAdapter(
    newBkId,
    {
      complexId: 'comp_life',
      userId: 'usr_marco',
      userName: 'Marco Oculto',
      userPhone: '1155552222',
    },
    env.bookingMutationAdapter
  );
  assert.equal((env.readDoc('users', 'usr_marco')?.hiddenForComplexIds || []).includes('comp_life'), false);
  assert.deepEqual(await getKpi('total'), { usuarios: 2, activos: 1, organizadores: 2 });

  // D1. Borrar booking de cliente permanente (nombre + teléfono) mantiene ficha con 0 reservas sin ocultar CRM
  await permanentlyDeleteBookingWithAdapter(newBkId, env.bookingMutationAdapter);
  const marcoAfterDel = env.readDoc('users', 'usr_marco')!;
  assert.equal((marcoAfterDel.hiddenForComplexIds || []).includes('comp_life'), false);
  assert.deepEqual(await getKpi('total'), { usuarios: 2, activos: 1, organizadores: 1 });

  // D2. Borrar definitivamente la única reserva de usuario placeholder huérfano no activado -> lo oculta en /users, directorio y decrementa Usuarios
  env.seed('users', 'usr_orphan', {
    id: 'usr_orphan',
    complexId: 'comp_life',
    name: 'Cliente',
    phone: '',
    createdAt: '2026-11-12T12:00:00.000Z',
    isActivated: false,
    status: 'activo',
  });
  await syncClientProjectionAndStats({
    complexId: 'comp_life',
    client: env.readDoc('users', 'usr_orphan')!,
    previousClient: null,
    adapter: env.writeAdapter,
    now,
  });
  const orphanBookingPayload = {
    id: 'bk_orphan',
    complexId: 'comp_life',
    courtId: 'c1',
    courtName: 'Cancha 1',
    date: '2026-11-23',
    startTime: '20:00',
    endTime: '21:00',
    durationMinutes: 60,
    price: 15000,
    deposit: 0,
    status: 'confirmado',
    paymentStatus: 'pendiente',
    userId: 'usr_orphan',
    host_id: 'usr_orphan',
    userName: 'Cliente',
    userPhone: '',
  };
  env.seed('bookings', 'bk_orphan', orphanBookingPayload);
  await syncBookingProjectionAndStats({
    complexId: 'comp_life',
    bookingId: 'bk_orphan',
    beforeBooking: null,
    afterBooking: orphanBookingPayload,
    adapter: env.writeAdapter,
    now,
  });
  assert.deepEqual(await getKpi('total'), { usuarios: 3, activos: 1, organizadores: 2 });

  await permanentlyDeleteBookingWithAdapter('bk_orphan', env.bookingMutationAdapter);
  const orphanAfterDel = env.readDoc('users', 'usr_orphan')!;
  assert.equal((orphanAfterDel.hiddenForComplexIds || []).includes('comp_life'), true);
  assert.deepEqual(await getKpi('this_month'), { usuarios: 2, activos: 1, organizadores: 1 });
  assert.deepEqual(await getKpi('total'), { usuarios: 2, activos: 1, organizadores: 1 });
});

test('3. KPI Total exacto (sin sumar buckets, incluye usuarios sin acquisitionDate, oculta fila comparativa con layout estable) y filtros exactos con reset de cursor', async () => {
  const env = createFullStackInMemoryEnv({
    comp_kpi: { timeZone: 'America/Argentina/Buenos_Aires' },
  });
  const now = new Date('2026-11-20T15:00:00Z');
  const tz = { timeZone: 'America/Argentina/Buenos_Aires' };

  // Usuario A: registrado en octubre (con fecha) y jugó en oct + nov
  env.seed('users', 'usr_oct', {
    id: 'usr_oct',
    complexId: 'comp_kpi',
    name: 'Usuario Octubre',
    phone: '1140000001',
    createdAt: '2026-10-10T10:00:00.000Z',
  });
  // Usuario B: legacy SIN createdAt/acquisitionDate (sí debe contar en Total, sin fecha inventada en meses)
  env.seed('users', 'usr_nodate', {
    id: 'usr_nodate',
    complexId: 'comp_kpi',
    name: 'Legacy Sin Fecha',
    phone: '1140000002',
  });
  // Reservas: oct + nov para usr_oct (si sumaran buckets daría 2 activos, pero Total único debe dar 1!)
  env.seed('bookings', 'bk_oct', {
    id: 'bk_oct',
    complexId: 'comp_kpi',
    date: '2026-10-15',
    startTime: '18:00',
    status: 'jugado',
    userId: 'usr_oct',
    userName: 'Usuario Octubre',
    userPhone: '1140000001',
  });
  env.seed('bookings', 'bk_nov', {
    id: 'bk_nov',
    complexId: 'comp_kpi',
    date: '2026-11-15',
    startTime: '19:00',
    status: 'jugado',
    userId: 'usr_oct',
    userName: 'Usuario Octubre',
    userPhone: '1140000001',
  });

  await ensureComplexUsersProjectionReady({
    complexId: 'comp_kpi',
    now,
    temporalContext: tz,
    bootstrapAdapter: env.makeBootstrapAdapter(),
  });

  env.stats.statsBucketReads = 0;
  const totalRes = await fetchUsersPeriodKpis({
    complexId: 'comp_kpi',
    period: 'total',
    now,
    temporalContext: tz,
    adapter: env.statsAdapter,
  });

  assert.equal(totalRes.docsRead, 1); // Lectura única sobre total__all
  assert.equal(totalRes.snapshot.period, 'total');
  assert.equal(totalRes.snapshot.cards.find((c) => c.key === 'usuarios')?.value, 2); // Incluye legacy sin fecha
  assert.equal(totalRes.snapshot.cards.find((c) => c.key === 'activos')?.value, 1); // Usuario Octubre único en todos los tiempos
  assert.equal(totalRes.snapshot.cards.find((c) => c.key === 'organizadores')?.value, 1);

  const monthRes = await fetchUsersPeriodKpis({
    complexId: 'comp_kpi',
    period: 'this_month',
    now,
    temporalContext: tz,
    adapter: env.statsAdapter,
  });
  const monthUsuariosCard = monthRes.snapshot.cards.find((c) => c.key === 'usuarios')!;
  assert.equal(monthUsuariosCard.value, 2); // Stock total siempre en Usuarios
  assert.equal(monthUsuariosCard.periodAdditions, 0); // Altas de noviembre = 0
  assert.equal(monthUsuariosCard.periodAdditionsLabel, 'incorporados este mes');
  assert.equal(monthRes.snapshot.cards.find((c) => c.key === 'activos')?.value, 1);

  const cardsMonthHtml = renderToStaticMarkup(
    React.createElement(UsersKpiCards, { snapshot: monthRes.snapshot, loading: false })
  );
  assert.match(cardsMonthHtml, /\+0/);
  assert.match(cardsMonthHtml, /incorporados este mes/);

  // Render UI: Total oculta comparativa y fila secundaria manteniendo min-h-[16px]
  const cardsTotalHtml = renderToStaticMarkup(
    React.createElement(UsersKpiCards, { snapshot: totalRes.snapshot, loading: false })
  );
  assert.match(cardsTotalHtml, /min-h-\[16px\]/);
  assert.doesNotMatch(cardsTotalHtml, /anterior/i);
  assert.doesNotMatch(cardsTotalHtml, /incorporados/i);

  const selectorHtml = renderToStaticMarkup(
    React.createElement(UsersPeriodSelector, { value: 'total', onChange: () => {} })
  );
  assert.match(selectorHtml, /Total/);
  assert.ok(USERS_PERIOD_OPTIONS.some((o) => o.id === 'total' && o.label === 'Total'));

  // Filtros exactos en board: Todos, 0 a 5, 6 a 10, 11 a 20, 21 a 50, +50 + Jugados literal
  const filtersHtml = renderToStaticMarkup(
    React.createElement(UsersBoardFilters, {
      search: '',
      onChangeSearch: () => {},
      reservasFilter: '0-5',
      onChangeReservasFilter: () => {},
      juegosFilter: '6-10',
      onChangeJuegosFilter: () => {},
      diasFilter: 'total',
      onChangeDiasFilter: () => {},
    })
  );
  for (const text of ['Reservas', 'Jugados', 'Días sin jugar', '0 a 5', '6 a 10']) {
    assert.ok(filtersHtml.includes(text));
  }

  // Verificar límites exactos de buckets [0..5], [6..10], [11..20], [21..50], [51+]
  const edgeCases = [
    { count: 0, expected: '0-5' },
    { count: 5, expected: '0-5' },
    { count: 6, expected: '6-10' },
    { count: 10, expected: '6-10' },
    { count: 11, expected: '11-20' },
    { count: 20, expected: '11-20' },
    { count: 21, expected: '21-50' },
    { count: 50, expected: '21-50' },
    { count: 51, expected: '50+' },
  ] as const;

  for (const { count, expected } of edgeCases) {
    const buckets = buildFilterBuckets(count, count);
    assert.ok(buckets.includes(`r_${expected}`), `${count} debe estar en r_${expected}`);
    assert.ok(buckets.includes(`j_${expected}`), `${count} debe estar en j_${expected}`);
    assert.equal(
      matchesDirectoryItemFilters(
        {
          id: 't',
          complexId: 'c',
          identityKey: 'k',
          kind: 'registered',
          clientId: 'c1',
          canonicalId: null,
          name: 'Test',
          phone: '',
          normalizedPhone: '',
          email: '',
          reservas: count,
          jugados: count,
          sinJugarDays: null,
          actividadDays: null,
          actividadFormatted: '',
          lastPlayedYmd: null,
          firstPlayedYmd: null,
          userForModal: { id: 'c1', name: 'Test', phone: '', email: '' },
          rawDoc: {} as any,
        },
        { reservasFilter: expected, juegosFilter: expected, diasFilter: 'total' }
      ),
      true
    );
  }

  // Verificar que useUsersDirectory resetea el cursor al cambiar filtros
  const useDirSrc = fs.readFileSync(
    path.join(ROOT_DIR, 'src/modules/users/hooks/useUsersDirectory.ts'),
    'utf8'
  );
  assert.match(useDirSrc, /nextCursorRef\.current\s*=\s*null/);
});

test('4. Sin fallbacks peligrosos ni swallows: permission-denied y failed-precondition propagan en todas las capas', async () => {
  const env = createFullStackInMemoryEnv({
    comp_err: { timeZone: 'America/Argentina/Buenos_Aires' },
  });

  // A. Stats repository propaga permission-denied sin devolver ceros falsos ni usar memory_fallback
  const deniedStatsAdapter: UsersStatsReadAdapter = {
    async getBucketDoc() {
      const err: any = new Error('Missing or insufficient permissions.');
      err.code = 'permission-denied';
      throw err;
    },
  };
  await assert.rejects(
    () =>
      fetchUsersPeriodKpis({
        complexId: 'comp_err',
        period: 'total',
        adapter: deniedStatsAdapter,
      }),
    /permission|permisos|PERMISSION_DENIED/i
  );

  // B. onBookingProjectionSync / onClientProjectionSync ya NO son silenciados en mutations ni en firestoreSync
  const bookingMutSrc = fs.readFileSync(path.join(ROOT_DIR, 'src/lib/bookings/bookingMutations.ts'), 'utf8');
  const clientMutSrc = fs.readFileSync(path.join(ROOT_DIR, 'src/lib/clients/clientMutations.ts'), 'utf8');
  const fsSyncSrc = fs.readFileSync(path.join(ROOT_DIR, 'src/lib/firestoreSync.ts'), 'utf8');
  const bootstrapSrc = fs.readFileSync(path.join(ROOT_DIR, 'src/modules/users/data/usersBootstrap.ts'), 'utf8');

  assert.doesNotMatch(fsSyncSrc, /if\s*\(\s*isUsersPermissionDeniedError\(err\)\s*\)\s*return;/);
  assert.doesNotMatch(bookingMutSrc, /Error actualizando proyección Usuarios/);
  assert.doesNotMatch(clientMutSrc, /Error actualizando proyección Usuarios/);
  assert.doesNotMatch(bootstrapSrc, /memory_fallback/);
  assert.doesNotMatch(bootstrapSrc, /page\s*<\s*250/);
  assert.doesNotMatch(fsSyncSrc, /page\s*<\s*250/);

  // C. Simular fallo de proyección en createBookingWithAdapter -> el error se propaga
  const failingBookingAdapter: BookingMutationAdapter = {
    ...env.bookingMutationAdapter,
    onBookingProjectionSync: async () => {
      const err: any = new Error('Permission denied on projection');
      err.code = 'permission-denied';
      throw err;
    },
  };
  await assert.rejects(
    () =>
      createBookingWithAdapter(
        {
          complexId: 'comp_err',
          courtId: 'c1',
          courtName: 'Cancha 1',
          date: '2026-11-21',
          startTime: '18:00',
          endTime: '19:00',
          durationMinutes: 60,
          price: 10000,
          deposit: 0,
          status: 'confirmado',
          paymentStatus: 'pendiente',
          userId: '0',
          userName: 'Invitado',
        },
        failingBookingAdapter
      ),
    /Permission denied on projection/i
  );
});

test('5. Backfill endurecido (>250 lotes sin truncado, marker con estado running/completed, interrupción re-ejecutable y reconciliación idempotente)', async () => {
  const env = createFullStackInMemoryEnv({
    comp_big: { timeZone: 'America/Argentina/Buenos_Aires' },
    comp_other: { timeZone: 'America/Argentina/Buenos_Aires' },
  });
  const now = new Date('2026-11-20T15:00:00Z');
  const tz = { timeZone: 'America/Argentina/Buenos_Aires' };

  // Sembrar 265 usuarios (>250) para verificar paginación sin truncamiento ni límite fijo de 250 páginas
  for (let i = 1; i <= 265; i += 1) {
    env.seed('users', `big_u_${i}`, {
      id: `big_u_${i}`,
      complexId: 'comp_big',
      name: `Cliente Grande ${i}`,
      phone: `117000${String(i).padStart(4, '0')}`,
      createdAt: '2026-11-01T12:00:00.000Z',
    });
  }
  env.seed('users', 'other_u_1', {
    id: 'other_u_1',
    complexId: 'comp_other',
    name: 'Usuario Otro Complejo',
    phone: '1199990001',
  });

  // Simular interrupción a mitad de escritura: no debe quedar marker completed y siguiente bootstrap debe recuperarse
  let failOnce = true;
  const flakyWriteAdapter: UsersProjectionWriteAdapter = {
    ...env.writeAdapter,
    async commitBatchWrites(writes) {
      if (failOnce) {
        failOnce = false;
        throw new Error('Simulated transient crash mid-backfill');
      }
      return env.writeAdapter.commitBatchWrites(writes);
    },
  };

  await assert.rejects(
    () =>
      ensureComplexUsersProjectionReady({
        complexId: 'comp_big',
        now,
        temporalContext: tz,
        bootstrapAdapter: env.makeBootstrapAdapter({ writeAdapter: flakyWriteAdapter }),
      }),
    /Simulated transient crash/i
  );

  const markerId = buildBackfillMarkerDocId('comp_big');
  const failedMarker = env.readDoc(USERS_STATS_BUCKETS_COLLECTION, markerId);
  assert.ok(failedMarker);
  assert.equal(failedMarker.status, 'failed'); // Nunca 'completed' tras interrupción

  // Recuperación en reintento paginando con batchSize pequeño (= 1 => 265 páginas!)
  const paged265Bootstrap = env.makeBootstrapAdapter();
  const pagedSource: BackfillComplexUsersSourceAdapter = {
    async paginateClients({ complexId, onBatch }) {
      const all = env
        .listCol('users')
        .filter((u) => u.complexId === complexId)
        .sort((a, b) => a.id.localeCompare(b.id));
      for (const item of all) {
        await onBatch([{ id: item.id, data: item }]);
      }
      return all.length;
    },
    paginateBookings: paged265Bootstrap.sourceAdapter.paginateBookings,
    listExistingProjectionDocs: paged265Bootstrap.sourceAdapter.listExistingProjectionDocs,
  };

  const recovered = await ensureComplexUsersProjectionReady({
    complexId: 'comp_big',
    now,
    temporalContext: tz,
    bootstrapAdapter: {
      ...paged265Bootstrap,
      sourceAdapter: pagedSource,
    },
  });

  assert.equal(recovered.backfilled, true);
  assert.equal(recovered.result?.clientsProcessed, 265);
  const completedMarker = env.readDoc(USERS_STATS_BUCKETS_COLLECTION, markerId)!;
  assert.equal(completedMarker.status, 'completed');
  assert.equal(completedMarker.projectionVersion, USERS_PROJECTION_VERSION);

  // Verificar bucket Total con los 265 completos sin afectar comp_other
  const totalBig = env.readDoc(
    USERS_STATS_BUCKETS_COLLECTION,
    buildStatsBucketDocId('comp_big', 'total', USERS_TOTAL_PERIOD_KEY)
  )!;
  assert.equal(totalBig.newUsersCount, 265);
  assert.equal(
    env.readDoc(
      USERS_STATS_BUCKETS_COLLECTION,
      buildStatsBucketDocId('comp_other', 'total', USERS_TOTAL_PERIOD_KEY)
    ),
    null
  );

  // Introducir deriva intencional (huérfano en directorio + bucket descalibrado) y verificar reconciliación explícita + preservación de marker
  env.seed(USERS_DIRECTORY_COLLECTION, buildDirectoryDocId('comp_big', 'stale_orphan'), {
    complexId: 'comp_big',
    identityKey: 'stale_orphan',
    kind: 'derived',
    hidden: false,
    name: 'Huérfano Corrupto',
  });
  await env.writeAdapter.setDoc(
    USERS_STATS_BUCKETS_COLLECTION,
    buildStatsBucketDocId('comp_big', 'total', USERS_TOTAL_PERIOD_KEY),
    { newUsersCount: 999 },
    { merge: true }
  );

  const rec = await reconcileComplexUsersProjection({
    complexId: 'comp_big',
    now,
    temporalContext: tz,
    bootstrapAdapter: env.makeBootstrapAdapter(),
  });
  assert.equal(rec.reconciled, true);
  assert.equal(env.readDoc(USERS_DIRECTORY_COLLECTION, buildDirectoryDocId('comp_big', 'stale_orphan')), null);
  assert.ok(env.readDoc(USERS_STATS_BUCKETS_COLLECTION, markerId), 'Marker de backfill debe preservarse tras limpieza de huérfanos');
  assert.equal(
    env.readDoc(
      USERS_STATS_BUCKETS_COLLECTION,
      buildStatsBucketDocId('comp_big', 'total', USERS_TOTAL_PERIOD_KEY)
    )?.newUsersCount,
    265
  );
  // Idempotente en segunda reconciliación
  await reconcileComplexUsersProjection({
    complexId: 'comp_big',
    now,
    temporalContext: tz,
    bootstrapAdapter: env.makeBootstrapAdapter(),
  });
  assert.equal(
    env.readDoc(
      USERS_STATS_BUCKETS_COLLECTION,
      buildStatsBucketDocId('comp_big', 'total', USERS_TOTAL_PERIOD_KEY)
    )?.newUsersCount,
    265
  );
});

test('6. Fallo de sincronización post-commit marca needsReconcile y el siguiente bootstrap auto-repara la proyección', async () => {
  const now = new Date('2026-11-20T15:00:00Z');
  const tz = { timeZone: 'America/Argentina/Buenos_Aires' };
  const env = createFullStackInMemoryEnv(
    {
      comp_heal: { timeZone: 'America/Argentina/Buenos_Aires', courts: [{ id: 'c1', name: 'Cancha 1' }] },
    },
    now
  );

  env.seed('users', 'u_heal', {
    id: 'u_heal',
    complexId: 'comp_heal',
    name: 'Paciente Recuperable',
    phone: '1155880011',
    createdAt: '2026-11-10T10:00:00.000Z',
  });

  const boot1 = await ensureComplexUsersProjectionReady({
    complexId: 'comp_heal',
    now,
    temporalContext: tz,
    bootstrapAdapter: env.makeBootstrapAdapter(),
  });
  assert.equal(boot1.backfilled, true);

  // Simular wrapper de firestoreSync: falla onBookingProjectionSync, marca needsReconcile y re-lanza
  const { markComplexUsersNeedsReconcile } = await import('../src/modules/users');
  const failingAdapter: BookingMutationAdapter = {
    ...env.bookingMutationAdapter,
    onBookingProjectionSync: async ({ complexId }) => {
      try {
        throw new Error('Transient Firestore projection timeout');
      } catch (err) {
        await markComplexUsersNeedsReconcile({
          complexId,
          reason: 'booking_sync_failed',
          bootstrapAdapter: env.makeBootstrapAdapter(),
        });
        throw err;
      }
    },
  };

  await assert.rejects(
    () =>
      createBookingWithAdapter(
        {
          complexId: 'comp_heal',
          courtId: 'c1',
          courtName: 'Cancha 1',
          date: '2026-11-19',
          startTime: '20:00',
          endTime: '21:00',
          durationMinutes: 60,
          price: 20000,
          deposit: 0,
          status: 'jugado',
          paymentStatus: 'pagado',
          userId: 'u_heal',
          userName: 'Paciente Recuperable',
          userPhone: '1155880011',
        },
        failingAdapter
      ),
    /Transient Firestore projection timeout/i
  );

  const marker = env.readDoc(USERS_STATS_BUCKETS_COLLECTION, buildBackfillMarkerDocId('comp_heal'))!;
  assert.equal(marker.needsReconcile, true);

  // Siguiente entrada detecta needsReconcile y repara tanto directorio como buckets sin intervención manual
  const boot2 = await ensureComplexUsersProjectionReady({
    complexId: 'comp_heal',
    now,
    temporalContext: tz,
    bootstrapAdapter: env.makeBootstrapAdapter(),
  });
  assert.equal(boot2.backfilled, true);

  const kpis = await fetchUsersPeriodKpis({
    complexId: 'comp_heal',
    period: 'this_month',
    now,
    temporalContext: tz,
    adapter: env.statsAdapter,
  });
  assert.equal(kpis.snapshot.cards.find((c) => c.key === 'usuarios')?.value, 1);
  assert.equal(kpis.snapshot.cards.find((c) => c.key === 'activos')?.value, 1);
  assert.equal(kpis.snapshot.cards.find((c) => c.key === 'organizadores')?.value, 1);
});

