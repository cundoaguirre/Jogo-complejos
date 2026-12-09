import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { createRequire } from 'node:module';
import ts from 'typescript';

import * as sharedDataNs from '../src/shared/data';
import * as bookingsNs from '../src/lib/bookings';
import * as financeQueriesNs from '../src/lib/financeQueries';
import * as clientsNs from '../src/lib/clients';
import {
  getSessionGeneration,
  isSessionGenerationCurrent,
  resetClientSessionState,
  resetSharedDataStoresForTests,
  setAgendaNavState,
  setFinanceNavState,
  hasSavedAgendaNavState,
  getFinanceNavState,
  sharedEntityStore,
  sharedInFlightCoordinator,
  sharedQueryPageStore,
  syncAuthenticatedSessionUid,
} from '../src/shared/data';
import {
  BOOKING_QUERY_NAMESPACES,
  getBookingsCacheStats,
  getCachedBookingsCoveringRange,
  getComplexCacheEpoch,
  registerRangeSubscription,
  resetBookingsQueryStateForTests,
  storeFullComplexBookingsCache,
  subscribeToBookingsCacheInvalidation,
  upsertBookingInCache,
} from '../src/lib/bookings';
import {
  FINANCE_QUERY_NAMESPACES,
  getFinanceCacheEpoch,
  getFinanceCacheStats,
  resetFinanceQueryStateForTests,
  storeRetainedFinanceWindow,
  storeRetainedPendingDebts,
  subscribeToFinanceCacheInvalidation,
} from '../src/lib/financeQueries';
import {
  getSyncedBookingIdsSet,
  resetSyncedBookingIdsForTests,
} from '../src/lib/weeklyBilling';
import {
  executeQuickAddUserFlow,
  isValidPersistedUserId,
  resolveValidatedBookingHostId,
} from '../src/modules/agenda/hooks/useCreateMatchModal';

const ROOT_DIR = path.resolve(import.meta.dirname, '..');
const FIRESTORE_SYNC_PATH = path.join(ROOT_DIR, 'src', 'lib', 'firestoreSync.ts');

interface DocRecord {
  collection: string;
  id: string;
  data: Record<string, any>;
}

interface SnapshotSubscriberRecord {
  id: number;
  target: any;
  onNext: (snap: any) => void;
  onError?: (err: any) => void;
  unsubscribed: boolean;
}

function createInMemoryFirestoreWithSnapshots(initialDocs: DocRecord[] = []) {
  const cloneMockValue = (val: any): any => {
    if (val === null || val === undefined || typeof val !== 'object') return val;
    if (val instanceof Date) return new Date(val.getTime());
    if (typeof val.toMillis === 'function') {
      const ms = val.toMillis();
      return { toMillis: () => ms };
    }
    if (Array.isArray(val)) return val.map(cloneMockValue);
    const out: Record<string, any> = {};
    for (const [k, v] of Object.entries(val)) {
      out[k] = cloneMockValue(v);
    }
    return out;
  };

  const store = new Map<string, Record<string, any>>();
  for (const item of initialDocs) {
    store.set(`${item.collection}/${item.id}`, cloneMockValue(item.data));
  }

  let failOp: ((ctx: { op: string; collection?: string; docPath?: string }) => Error | null) | null =
    null;
  const writeLog: Array<{ op: string; path: string }> = [];
  const snapshots: SnapshotSubscriberRecord[] = [];
  let snapSeq = 1;
  let autoIdSeq = 1;

  const maybeFail = (ctx: { op: string; collection?: string; docPath?: string }) => {
    if (!failOp) return;
    const err = failOp(ctx);
    if (err) throw err;
  };

  const makeSnap = (col: string, id: string, data: Record<string, any> | undefined) => ({
    id,
    ref: { path: `${col}/${id}`, id, __collection: col },
    exists: () => data !== undefined,
    data: () => (data !== undefined ? cloneMockValue(data) : undefined),
  });

  const makeQuerySnap = (col: string, records: Array<{ id: string; data: Record<string, any> }>) => {
    const docs = records.map((r) => makeSnap(col, r.id, r.data));
    return {
      empty: docs.length === 0,
      docs,
      forEach: (cb: (d: any) => void) => docs.forEach(cb),
    };
  };

  const executeQuery = (qSpec: any) => {
    const col: string = qSpec.collection;
    const wheres: Array<{ field: string; op: string; value: any }> = qSpec.wheres || [];
    const matched: Array<{ id: string; data: Record<string, any> }> = [];
    const prefix = `${col}/`;
    for (const [fullPath, val] of store.entries()) {
      if (!fullPath.startsWith(prefix)) continue;
      const docId = fullPath.slice(prefix.length);
      if (docId.includes('/')) continue;
      const ok = wheres.every((w) => {
        if (w.op === '==') return val[w.field] === w.value;
        if (w.op === 'array-contains') {
          return Array.isArray(val[w.field]) && val[w.field].includes(w.value);
        }
        return true;
      });
      if (ok) matched.push({ id: docId, data: val });
    }
    return makeQuerySnap(col, matched);
  };

  const applyFieldOps = (current: Record<string, any> | undefined, patch: Record<string, any>) => {
    const base = current ? cloneMockValue(current) : {};
    for (const [k, v] of Object.entries(patch)) {
      if (v && v.__fieldOp === 'delete') {
        delete base[k];
      } else if (v && v.__fieldOp === 'arrayUnion') {
        const prev = Array.isArray(base[k]) ? [...base[k]] : [];
        for (const item of v.values) {
          if (!prev.includes(item)) prev.push(item);
        }
        base[k] = prev;
      } else if (v && v.__fieldOp === 'arrayRemove') {
        const prev = Array.isArray(base[k]) ? [...base[k]] : [];
        base[k] = prev.filter((item) => !v.values.includes(item));
      } else if (v && v.__fieldOp === 'serverTimestamp') {
        base[k] = 'SERVER_TS';
      } else if (v && v.__fieldOp === 'increment') {
        base[k] = (Number(base[k]) || 0) + Number(v.value || 0);
      } else {
        base[k] = cloneMockValue(v);
      }
    }
    return base;
  };

  const firestoreMocks = {
    collection: (_db: any, ...segs: string[]) => ({
      __collection: segs.join('/'),
      path: segs.join('/'),
    }),
    doc: (_db: any, ...segs: string[]) => {
      if (segs.length === 1 && (_db?.__collection || _db?.path)) {
        const col = _db.__collection || _db.path;
        const id = segs[0];
        return { path: `${col}/${id}`, id, __collection: col };
      }
      if (segs.length === 0 && (_db?.__collection || _db?.path)) {
        const col = _db.__collection || _db.path;
        const id = `usr_real_${autoIdSeq++}`;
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
    query: (colRef: any, ...constraints: any[]) => {
      const qSpec: any = {
        collection: colRef.__collection || colRef.path,
        wheres: [],
        orderByFields: [],
        limitCount: null,
        startAfterCursor: null,
      };
      for (const c of constraints) {
        if (!c) continue;
        if (c.__kind === 'where') qSpec.wheres.push(c);
        else if (c.__kind === 'orderBy') qSpec.orderByFields.push({ field: c.field, dir: c.dir });
        else if (c.__kind === 'limit') qSpec.limitCount = c.n;
        else if (c.__kind === 'startAfter') qSpec.startAfterCursor = c.cursor;
      }
      return qSpec;
    },
    getDoc: async (ref: any) => {
      const col = ref.__collection || ref.path.split('/').slice(0, -1).join('/');
      maybeFail({ op: 'getDoc', collection: col, docPath: ref.path });
      return makeSnap(col, ref.id, store.get(ref.path));
    },
    getDocs: async (qSpec: any) => {
      maybeFail({ op: 'getDocs', collection: qSpec.collection });
      return executeQuery(qSpec);
    },
    setDoc: async (ref: any, payload: any, options?: { merge?: boolean }) => {
      const col = ref.__collection || ref.path.split('/').slice(0, -1).join('/');
      maybeFail({ op: 'setDoc', collection: col, docPath: ref.path });
      writeLog.push({ op: 'setDoc', path: ref.path });
      if (options?.merge && store.has(ref.path)) {
        store.set(ref.path, applyFieldOps(store.get(ref.path), payload));
      } else {
        store.set(ref.path, applyFieldOps(undefined, payload));
      }
    },
    updateDoc: async (ref: any, patch: any) => {
      const col = ref.__collection || ref.path.split('/').slice(0, -1).join('/');
      maybeFail({ op: 'updateDoc', collection: col, docPath: ref.path });
      writeLog.push({ op: 'updateDoc', path: ref.path });
      store.set(ref.path, applyFieldOps(store.get(ref.path), patch));
    },
    deleteDoc: async (ref: any) => {
      const col = ref.__collection || ref.path.split('/').slice(0, -1).join('/');
      maybeFail({ op: 'deleteDoc', collection: col, docPath: ref.path });
      writeLog.push({ op: 'deleteDoc', path: ref.path });
      store.delete(ref.path);
    },
    writeBatch: () => {
      const ops: Array<{ type: 'set' | 'update' | 'delete'; ref: any; payload?: any; options?: any }> =
        [];
      return {
        set: (ref: any, payload: any, options?: any) =>
          ops.push({ type: 'set', ref, payload, options }),
        update: (ref: any, payload: any) => ops.push({ type: 'update', ref, payload }),
        delete: (ref: any) => ops.push({ type: 'delete', ref }),
        commit: async () => {
          maybeFail({ op: 'batchCommit' });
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
      maybeFail({ op: 'runTransaction' });
      const staged: Array<{ type: 'set' | 'update' | 'delete'; ref: any; payload?: any }> = [];
      const tx = {
        get: async (ref: any) => {
          const col = ref.__collection || ref.path.split('/').slice(0, -1).join('/');
          maybeFail({ op: 'getDoc', collection: col, docPath: ref.path });
          return makeSnap(col, ref.id, store.get(ref.path));
        },
        set: (ref: any, payload: any) => staged.push({ type: 'set', ref, payload }),
        update: (ref: any, payload: any) => staged.push({ type: 'update', ref, payload }),
        delete: (ref: any) => staged.push({ type: 'delete', ref }),
      };
      const result = await cb(tx);
      for (const item of staged) {
        writeLog.push({ op: `tx_${item.type}`, path: item.ref.path });
        if (item.type === 'set') {
          store.set(item.ref.path, applyFieldOps(undefined, item.payload));
        } else if (item.type === 'update') {
          store.set(item.ref.path, applyFieldOps(store.get(item.ref.path), item.payload));
        } else {
          store.delete(item.ref.path);
        }
      }
      return result;
    },
    onSnapshot: (target: any, onNext: (snap: any) => void, onError?: (err: any) => void) => {
      const rec: SnapshotSubscriberRecord = {
        id: snapSeq++,
        target,
        onNext,
        onError,
        unsubscribed: false,
      };
      snapshots.push(rec);
      return () => {
        rec.unsubscribed = true;
      };
    },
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

  return {
    store,
    writeLog,
    snapshots,
    setFailHook: (
      hook: ((ctx: { op: string; collection?: string; docPath?: string }) => Error | null) | null
    ) => {
      failOp = hook;
    },
    makeSnap,
    makeQuerySnap,
    firestoreMocks,
  };
}

function loadFirestoreSyncWithMocks(
  firestoreMocks: Record<string, any>,
  currentUid = 'uid_sesion_1'
): typeof import('../src/lib/firestoreSync') {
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
    if (specifier === 'firebase/firestore') {
      return firestoreMocks;
    }
    if (specifier === './firebase' || specifier.endsWith('/firebase')) {
      return {
        db: { __mockDb: true },
        auth: { currentUser: { uid: currentUid } },
        app: {},
        FIRESTORE_DATABASE_ID: 'mock-db',
        OperationType: {},
        handleFirestoreError: (err: any) => {
          throw err;
        },
      };
    }
    if (specifier === '../shared/data') {
      return sharedDataNs;
    }
    if (specifier === './bookings') {
      return bookingsNs;
    }
    if (specifier === './financeQueries') {
      return financeQueriesNs;
    }
    if (specifier === './clients') {
      return clientsNs;
    }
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
  const fn = wrapped.runInThisContext();
  fn(mod.exports, customRequire, mod, FIRESTORE_SYNC_PATH, path.dirname(FIRESTORE_SYNC_PATH));
  return mod.exports;
}

function resetEverythingForTest() {
  resetBookingsQueryStateForTests();
  resetFinanceQueryStateForTests();
  resetSyncedBookingIdsForTests();
  resetSharedDataStoresForTests();
}

test('BLOQUE 1 / B1 — Aislamiento total de sesión, limpieza transversal y bloqueo de promesas/callbacks tardíos', async (t) => {
  await t.test(
    'B1.1 Logout tras navegar Agenda, Finanzas, Usuarios, UserDetail y Analytics limpia stores, suscripciones, navegación y tracking',
    async () => {
      resetEverythingForTest();
      const complexId = 'comp_session_a';
      syncAuthenticatedSessionUid('uid_user_a');

      const env = createInMemoryFirestoreWithSnapshots([
        {
          collection: 'complejos',
          id: complexId,
          data: { id: complexId, name: 'Complejo Sesión A', timeZone: 'America/Argentina/Buenos_Aires' },
        },
      ]);
      const fsSync = loadFirestoreSyncWithMocks(env.firestoreMocks, 'uid_user_a');

      // 1. Agenda: listener activo + caché de rango + nav state
      let unsubscribedAgendaUpstream = false;
      registerRangeSubscription({
        complexId,
        range: { startDate: '2026-08-01', endDate: '2026-08-07' },
        onData: () => {},
        startUpstream: ({ onSnapshotData }) => {
          onSnapshotData({
            rawDocs: [
              {
                id: 'bk_a1',
                complexId,
                date: '2026-08-02',
                startTime: '18:00',
                endTime: '19:00',
                courtId: 'c1',
                userName: 'Jugador Secreto A',
                price_total: 20000,
                status: 'confirmado',
              },
            ],
            fromCache: false,
            receivedAtMs: Date.now(),
          });
          return () => {
            unsubscribedAgendaUpstream = true;
          };
        },
      });
      setAgendaNavState(complexId, {
        viewMode: 'list',
        collapsedSections: { en_juego: false, proximos: false },
      });

      // 2. Finanzas: ventana retenida + pendientes + nav state
      storeRetainedFinanceWindow({
        complexId,
        window: {
          startMs: 1000,
          endMs: 5000,
          startDate: '2026-08-01',
          endDate: '2026-08-07',
          timeZone: 'America/Argentina/Buenos_Aires',
        },
        operations: [{ id: 'op_a1', complexId, amount: 15000 }],
        financialMovements: [{ id: 'mov_a1', complexId, operationId: 'op_a1', amount: 15000 }],
        legacyTransactions: [],
        bookings: [],
        includesBookings: true,
        includesLegacyTransactions: false,
        retainedAtMs: Date.now(),
      });
      storeRetainedPendingDebts({
        complexId,
        operations: [{ id: 'op_debt_a1', complexId, amountPending: 5000 }],
        legacyTransactions: [],
        legacyBookings: [],
        includesLegacyBookings: false,
        includesLegacyTransactions: false,
        retainedAtMs: Date.now(),
      });
      setFinanceNavState(complexId, {
        activeSection: 'operations',
        operationFilter: 'pending',
        searchQuery: 'deuda',
      });

      // 3. Usuarios / UserDetail / Analytics: full-complex bookings cache + clientes compartidos + syncedBookingIds
      storeFullComplexBookingsCache({
        complexId,
        rawDocs: [
          {
            id: 'bk_a1',
            complexId,
            date: '2026-08-02',
            userId: 'cli_a1',
            userName: 'Jugador Secreto A',
          },
        ],
        retainedAtMs: Date.now(),
        sourceConsumer: 'crm',
      });
      env.store.set('users/cli_a1', {
        id: 'cli_a1',
        complexId,
        name: 'Cliente Confidencial A',
        phone: '1155550001',
      });
      const clientsRes = await fsSync.fetchFullComplexClients({ complexId });
      assert.equal(clientsRes.clients.length, 1);
      assert.equal(fsSync.findHiddenOrExistingClientInCache(complexId, { id: 'cli_a1' })?.name, 'Cliente Confidencial A');

      // Complejo doc shared subscription + weekly billing tracker
      fsSync.subscribeToComplejoDoc(complexId, () => {});
      assert.equal(fsSync.subscribeToComplejoDoc.getCached(complexId), undefined); // snapshot aún no emitido
      const compSnap = env.snapshots.find((s) => s.target.path === `complejos/${complexId}`);
      compSnap?.onNext(env.makeSnap('complejos', complexId, { name: 'Complejo Sesión A' }));
      assert.ok(fsSync.subscribeToComplejoDoc.getCached(complexId)?.exists);

      getSyncedBookingIdsSet().add('bk_a1');

      let invalidations = 0;
      subscribeToBookingsCacheInvalidation(complexId, () => {
        invalidations += 1;
      });
      subscribeToFinanceCacheInvalidation(complexId, () => {
        invalidations += 1;
      });

      assert.ok(sharedEntityStore.getStats().totalEntities > 0);
      assert.ok(sharedQueryPageStore.getStats().totalQueries > 0);
      assert.equal(hasSavedAgendaNavState(complexId), true);
      assert.equal(getFinanceNavState(complexId).activeSection, 'operations');
      assert.equal(getFinanceNavState(complexId).searchQuery, 'deuda');

      // ACT: Logout explícito
      const genBefore = getSessionGeneration();
      const genAfter = resetClientSessionState('logout');

      // ASSERT: Toda infraestructura en memoria limpia y listeners cerrados
      assert.ok(genAfter > genBefore);
      assert.equal(unsubscribedAgendaUpstream, true);
      assert.equal(sharedEntityStore.getStats().totalEntities, 0);
      assert.equal(sharedQueryPageStore.getStats().totalQueries, 0);
      assert.equal(sharedInFlightCoordinator.getActiveCount(), 0);
      assert.equal(getBookingsCacheStats().activeListenerCount, 0);
      assert.equal(getBookingsCacheStats().retainedEntryCount, 0);
      assert.equal(getFinanceCacheStats().windowEntryCount, 0);
      assert.equal(getFinanceCacheStats().pendingEntryCount, 0);
      assert.equal(hasSavedAgendaNavState(complexId), false);
      assert.equal(getFinanceNavState(complexId).activeSection, 'movements');
      assert.equal(getFinanceNavState(complexId).searchQuery, '');
      assert.equal(getSyncedBookingIdsSet().size, 0);
      assert.equal(fsSync.findHiddenOrExistingClientInCache(complexId, { id: 'cli_a1' }), null);
      assert.equal(fsSync.subscribeToComplejoDoc.getCached(complexId), undefined);
      assert.equal(
        env.snapshots.every((s) => s.unsubscribed),
        true,
        'Todas las suscripciones de Firestore deben desuscribirse en logout'
      );
      assert.equal(invalidations, 0, 'El reset de sesión limpia los suscriptores antes sin re-emitir estados viejos');
    }
  );

  await t.test(
    'B1.2 Logout + re-login con cuenta distinta en misma sesión no reutiliza páginas, cursores ni entidades de sesión previa',
    () => {
      resetEverythingForTest();
      const sharedComplexId = 'comp_multi_account';

      // Sesión A
      syncAuthenticatedSessionUid('uid_cuenta_A');
      upsertBookingInCache(sharedComplexId, {
        id: 'bk_from_A',
        complexId: sharedComplexId,
        date: '2026-08-10',
        startTime: '19:00',
        endTime: '20:00',
        userName: 'Dato Sensible Sesión A',
        status: 'confirmado',
      });
      sharedQueryPageStore.setCompleteResult({
        descriptor: {
          complexId: sharedComplexId,
          collection: 'bookings',
          namespace: BOOKING_QUERY_NAMESPACES.PAGE,
          filters: { date: '2026-08-10' },
        },
        docs: [{ id: 'bk_from_A', date: '2026-08-10', userName: 'Dato Sensible Sesión A' }],
        nextCursor: { id: 'cursor_sesion_A' },
        hasMore: true,
        coverage: { kind: 'paged_list' },
      });

      assert.ok(sharedEntityStore.getEntity(sharedComplexId, 'bookings', 'bk_from_A'));
      assert.ok(
        sharedQueryPageStore.findQuery({
          complexId: sharedComplexId,
          collection: 'bookings',
          namespace: BOOKING_QUERY_NAMESPACES.PAGE,
          filters: { date: '2026-08-10' },
        })
      );

      // Logout + Login Cuenta B
      resetClientSessionState('logout');
      syncAuthenticatedSessionUid('uid_cuenta_B');

      assert.equal(sharedEntityStore.getEntity(sharedComplexId, 'bookings', 'bk_from_A'), null);
      assert.equal(
        sharedQueryPageStore.findQuery({
          complexId: sharedComplexId,
          collection: 'bookings',
          namespace: BOOKING_QUERY_NAMESPACES.PAGE,
          filters: { date: '2026-08-10' },
        }),
        null
      );

      const rangeMiss = getCachedBookingsCoveringRange(sharedComplexId, '2026-08-10', '2026-08-10');
      assert.equal(rangeMiss.coverage.status, 'missing');
      assert.equal(rangeMiss.bookings.length, 0);

      // Cambio directo uid_cuenta_B -> uid_cuenta_C sin pasar por null también limpia todo
      upsertBookingInCache(sharedComplexId, {
        id: 'bk_from_B',
        complexId: sharedComplexId,
        date: '2026-08-11',
        status: 'confirmado',
      });
      const switchRes = syncAuthenticatedSessionUid('uid_cuenta_C');
      assert.equal(switchRes.resetPerformed, true);
      assert.equal(sharedEntityStore.getEntity(sharedComplexId, 'bookings', 'bk_from_B'), null);
    }
  );

  await t.test(
    'B1.3 Promesas en vuelo previas al logout que resuelven tardíamente no contaminan stores ni son heredadas por la segunda sesión',
    async () => {
      resetEverythingForTest();
      const complexId = 'comp_inflight_race';
      syncAuthenticatedSessionUid('uid_first');

      const startBookingEpoch = getComplexCacheEpoch(complexId);
      const startFinanceEpoch = getFinanceCacheEpoch(complexId);
      const startEntityEpoch = sharedEntityStore.getCollectionEpoch(complexId, 'bookings');

      let resolveStaleFetch!: (val: string) => void;
      const stalePromise = sharedInFlightCoordinator.run({
        key: `bookings_range::${complexId}::2026-08-15`,
        task: () =>
          new Promise<string>((resolve) => {
            resolveStaleFetch = resolve;
          }),
      });

      assert.equal(sharedInFlightCoordinator.hasInFlight(`bookings_range::${complexId}::2026-08-15`), true);

      // Logout mientras la promesa sigue pendiente + Login sesión 2
      resetClientSessionState('logout');
      syncAuthenticatedSessionUid('uid_second');

      // La promesa de sesión 1 debe haber sido abortada inmediatamente
      await assert.rejects(stalePromise, (err: any) => err?.name === 'AbortError');
      assert.equal(
        sharedInFlightCoordinator.hasInFlight(`bookings_range::${complexId}::2026-08-15`),
        false
      );

      // Sesión 2 inicia la misma query: debe crear una ejecución nueva, no heredar la de Sesión 1
      let freshTaskExecutions = 0;
      const freshResult = await sharedInFlightCoordinator.run({
        key: `bookings_range::${complexId}::2026-08-15`,
        task: async () => {
          freshTaskExecutions += 1;
          return 'session_2_fresh_data';
        },
      });
      assert.equal(freshTaskExecutions, 1);
      assert.equal(freshResult, 'session_2_fresh_data');

      // Ahora la tarea ignorada de Sesión 1 resuelve tardíamente e intenta escribir usando sus epochs previos
      resolveStaleFetch('session_1_stale_data');
      await new Promise((r) => setTimeout(r, 10));

      assert.notEqual(
        getComplexCacheEpoch(complexId),
        startBookingEpoch,
        'Epoch de bookings nunca debe volver a 0 después del reset'
      );
      assert.notEqual(
        getFinanceCacheEpoch(complexId),
        startFinanceEpoch,
        'Epoch de finanzas nunca debe volver a 0 después del reset'
      );
      assert.notEqual(
        sharedEntityStore.getCollectionEpoch(complexId, 'bookings'),
        startEntityEpoch,
        'Epoch de EntityStore nunca debe volver a 0 después del reset'
      );

      const staleWriteAttempt = sharedQueryPageStore.setCompleteResult({
        descriptor: {
          complexId,
          collection: 'bookings',
          namespace: BOOKING_QUERY_NAMESPACES.RANGE,
          filters: { startDate: '2026-08-15', endDate: '2026-08-15' },
        },
        docs: [{ id: 'bk_stale_leak', date: '2026-08-15', userName: 'Contaminación' }],
        coverage: { kind: 'range', startDate: '2026-08-15', endDate: '2026-08-15' },
        expectedEpoch: startEntityEpoch,
      });
      assert.equal(staleWriteAttempt.stored, false);
      assert.equal(sharedEntityStore.getEntity(complexId, 'bookings', 'bk_stale_leak'), null);

      const staleFinanceWrite = storeRetainedFinanceWindow({
        complexId,
        window: {
          startMs: 1000,
          endMs: 2000,
          startDate: '2026-08-15',
          endDate: '2026-08-15',
          timeZone: 'America/Argentina/Buenos_Aires',
        },
        operations: [{ id: 'op_stale_leak', complexId, amount: 99999 }],
        financialMovements: [],
        legacyTransactions: [],
        bookings: [],
        includesBookings: false,
        includesLegacyTransactions: false,
        retainedAtMs: Date.now(),
        expectedEpoch: startFinanceEpoch,
      });
      assert.equal(staleFinanceWrite, false);
      assert.equal(sharedEntityStore.getEntity(complexId, 'operations', 'op_stale_leak'), null);
    }
  );

  await t.test(
    'B1.4 Cambio de cuenta o pérdida de acceso desmonta suscripciones activas e ignora emisiones tardías de listeners viejos',
    async () => {
      resetEverythingForTest();
      const complexId = 'comp_delayed_snapshot';
      syncAuthenticatedSessionUid('uid_revoked');

      const env = createInMemoryFirestoreWithSnapshots([]);
      const fsSync = loadFirestoreSyncWithMocks(env.firestoreMocks, 'uid_revoked');

      let delayedBookingCallbacks = 0;
      let lateRangeTrigger!: (payload: any) => void;

      env.store.set('users/u_ghost', {
        id: 'u_ghost',
        complexId,
        name: 'Fantasma',
        phone: '110000',
      });
      let resolveGhostDoc!: () => void;
      const ghostDocGate = new Promise<void>((resolve) => {
        resolveGhostDoc = resolve;
      });
      const origGetDoc = env.firestoreMocks.getDoc;
      const gatedMocks = {
        ...env.firestoreMocks,
        getDoc: async (ref: any) => {
          if (ref?.path === 'users/u_ghost') {
            await ghostDocGate;
          }
          return origGetDoc(ref);
        },
      };
      const gatedFsSync = loadFirestoreSyncWithMocks(gatedMocks, 'uid_owner');

      registerRangeSubscription({
        complexId,
        range: { startDate: '2026-09-01', endDate: '2026-09-01' },
        onData: () => {
          delayedBookingCallbacks += 1;
        },
        startUpstream: ({ onSnapshotData }) => {
          lateRangeTrigger = onSnapshotData;
          return () => {};
        },
      });

      const inFlightGhostClient = gatedFsSync.fetchClientById({ complexId, clientId: 'u_ghost' });
      await new Promise((r) => setTimeout(r, 10));

      // Pérdida de acceso / cambio de cuenta antes de que resuelva el request in-flight
      const sessionGenBefore = getSessionGeneration();
      syncAuthenticatedSessionUid(null);
      assert.equal(isSessionGenerationCurrent(sessionGenBefore), false);

      // Emisiones / resoluciones tardías ya invalidados por generación de sesión
      lateRangeTrigger({
        rawDocs: [{ id: 'bk_ghost', complexId, date: '2026-09-01', status: 'confirmado' }],
        fromCache: false,
        receivedAtMs: Date.now(),
      });
      resolveGhostDoc();
      await assert.rejects(
        inFlightGhostClient,
        (err: any) => err?.name === 'AbortError' || err?.code === 'query-aborted'
      );

      assert.equal(delayedBookingCallbacks, 0);
      assert.equal(sharedEntityStore.getEntity(complexId, 'bookings', 'bk_ghost'), null);
      assert.equal(sharedEntityStore.getEntity(complexId, 'clients', 'u_ghost'), null);
      assert.equal(gatedFsSync.findHiddenOrExistingClientInCache(complexId, { id: 'u_ghost' }), null);
    }
  );

  await t.test('B1.5 Logout con cachés fríos / sin listeners activos es idempotente y sin errores', () => {
    resetEverythingForTest();
    const g1 = resetClientSessionState('logout');
    const g2 = resetClientSessionState('logout');
    assert.equal(g2, g1 + 1);
    assert.equal(sharedEntityStore.getStats().totalEntities, 0);
    assert.equal(sharedQueryPageStore.getStats().totalQueries, 0);
    assert.equal(sharedInFlightCoordinator.getActiveCount(), 0);
  });

  await t.test(
    'B1.6 Limpieza de sesión jamás elimina ni modifica datos persistidos en Firestore',
    async () => {
      resetEverythingForTest();
      const complexId = 'comp_persist_safe';
      const env = createInMemoryFirestoreWithSnapshots([
        {
          collection: 'bookings',
          id: 'bk_persist_1',
          data: { id: 'bk_persist_1', complexId, date: '2026-09-10', userName: 'Intacto' },
        },
        {
          collection: 'users',
          id: 'usr_persist_1',
          data: { id: 'usr_persist_1', complexId, name: 'Usuario Real', phone: '1144445555' },
        },
      ]);
      const fsSync = loadFirestoreSyncWithMocks(env.firestoreMocks, 'uid_owner');

      await fsSync.fetchFullComplexClients({ complexId });
      resetClientSessionState('logout');

      assert.equal(env.writeLog.length, 0, 'Logout no debe ejecutar setDoc/updateDoc/deleteDoc en Firestore');
      assert.equal(env.store.get('bookings/bk_persist_1')?.userName, 'Intacto');
      assert.equal(env.store.get('users/usr_persist_1')?.name, 'Usuario Real');
    }
  );
});

test('BLOQUE 1 / B2 — Integridad del alta rápida de usuarios desde Agenda y unificación con Usuarios', async (t) => {
  await t.test(
    'B2.1 & B2.8 Alta rápida desde Agenda preserva todos los campos (incluyendo birthDate y address/city) y retorna ID real persistido',
    async () => {
      resetEverythingForTest();
      const complexId = 'comp_b2_full';
      const env = createInMemoryFirestoreWithSnapshots([
        {
          collection: 'complejos',
          id: complexId,
          data: { id: complexId, name: 'Complejo Sur', timeZone: 'America/Argentina/Buenos_Aires' },
        },
      ]);
      const fsSync = loadFirestoreSyncWithMocks(env.firestoreMocks, 'uid_operador');

      const quickInput = {
        name: '  Lucía Fernández  ',
        phone: ' +54 9 11 5555-8888 ',
        email: 'lucia@test.com',
        address: 'Av. Libertador 2400, CABA',
        city: 'CABA',
        birthDate: '1994-05-18',
        gender: 'femenino',
        acquisitionChannel: 'Instagram',
        category: 'capitán',
      };

      const { assignedId, userPayload } = await executeQuickAddUserFlow({
        userData: quickInput,
        onQuickAddUser: (payload) => fsSync.persistClientRegistration(complexId, payload),
      });

      assert.equal(isValidPersistedUserId(assignedId), true);
      assert.equal(assignedId.startsWith('temp_'), false);
      assert.notEqual(assignedId, '0');
      assert.equal(userPayload.birthDate, '1994-05-18');
      assert.equal(userPayload.address, 'Av. Libertador 2400, CABA');
      assert.equal(userPayload.city, 'CABA');

      const savedDoc = env.store.get(`users/${assignedId}`);
      assert.ok(savedDoc, 'El cliente debe existir persistido en users/{assignedId}');
      assert.equal(savedDoc.id, assignedId);
      assert.equal(savedDoc.name, 'Lucía Fernández');
      assert.equal(savedDoc.phone, '+54 9 11 5555-8888');
      assert.equal(savedDoc.email, 'lucia@test.com');
      assert.equal(savedDoc.address, 'Av. Libertador 2400, CABA');
      assert.equal(savedDoc.city, 'CABA');
      assert.equal(savedDoc.birthDate, '1994-05-18');
      assert.equal(savedDoc.gender, 'femenino');
      assert.equal(savedDoc.acquisitionChannel, 'Instagram');
      assert.equal(savedDoc.category, 'capitán');
    }
  );

  await t.test(
    'B2.2 Reserva creada inmediatamente después con ese usuario usa su ID real (incluyendo saldo pendiente) sin hostId=0 ni temp_*',
    async () => {
      resetEverythingForTest();
      const complexId = 'comp_b2_booking';
      const env = createInMemoryFirestoreWithSnapshots([
        {
          collection: 'complejos',
          id: complexId,
          data: {
            id: complexId,
            name: 'Complejo Norte',
            timeZone: 'America/Argentina/Buenos_Aires',
            schedule: { openTime: '08:00', closeTime: '23:00' },
          },
        },
        {
          collection: 'courts',
          id: 'c1',
          data: { id: 'c1', complexId, name: 'Cancha 1', price: 24000 },
        },
      ]);
      const fsSync = loadFirestoreSyncWithMocks(env.firestoreMocks, 'uid_operador');

      const { assignedId, userPayload } = await executeQuickAddUserFlow({
        userData: {
          name: 'Mateo Rossi',
          phone: '1144447777',
          email: 'mateo@test.com',
          address: 'Calle 12 450',
          birthDate: '1991-11-02',
          gender: 'masculino',
          acquisitionChannel: 'WhatsApp',
          category: 'jugador',
        },
        onQuickAddUser: (payload) => fsSync.persistClientRegistration(complexId, payload),
      });

      const resolvedHostId = resolveValidatedBookingHostId({
        selectedHost: null, // Incluso antes de que onSnapshot actualice el array `users` en memoria
        hostId: assignedId,
        hasPendingPayment: true,
        isCancelled: false,
      });
      assert.equal(resolvedHostId, assignedId);

      const bookingId = await fsSync.createBookingInFirestore({
        complexId,
        courtId: 'c1',
        courtName: 'Cancha 1',
        date: '2026-09-20',
        startTime: '19:00',
        endTime: '20:00',
        durationMinutes: 60,
        price: 24000,
        deposit: 10000,
        amountPending: 14000,
        payments: [{ amount: 10000, paymentMethod: 'cash' }],
        userId: resolvedHostId,
        host_id: resolvedHostId,
        userName: userPayload.name,
        clientName: userPayload.name,
        clientPhone: userPayload.phone,
        clientEmail: userPayload.email,
        status: 'confirmado',
        paymentStatus: 'seña',
      });

      const createdBooking = env.store.get(`bookings/${bookingId}`);
      assert.ok(createdBooking);
      assert.equal(createdBooking.userId, assignedId);
      assert.equal(createdBooking.host_id, assignedId);
      assert.equal(createdBooking.userName, 'Mateo Rossi');
      assert.equal(createdBooking.clientPhone, '1144447777');
    }
  );

  await t.test(
    'B2.3 Fallo de Firestore al crear usuario rápido propaga el error, no crea temp_* y mantiene abierto el flujo del modal',
    async () => {
      resetEverythingForTest();
      const complexId = 'comp_b2_fail';
      const env = createInMemoryFirestoreWithSnapshots([
        {
          collection: 'complejos',
          id: complexId,
          data: { id: complexId, timeZone: 'America/Argentina/Buenos_Aires' },
        },
      ]);
      env.setFailHook(({ op, collection }) => {
        if (op === 'setDoc' && collection === 'users') {
          return new Error('permission-denied: fallo simulado de Firestore');
        }
        return null;
      });
      const fsSync = loadFirestoreSyncWithMocks(env.firestoreMocks, 'uid_operador');

      let modalClosed = false;
      let formDataState: any = { host_id: '', userId: '' };

      await assert.rejects(
        async () => {
          const res = await executeQuickAddUserFlow({
            userData: {
              name: 'Sofía Error',
              phone: '1155559999',
              address: 'Belgrano 123',
              birthDate: '1995-03-10',
            },
            onQuickAddUser: (payload) => fsSync.persistClientRegistration(complexId, payload),
          });
          formDataState = { host_id: res.assignedId, userId: res.assignedId };
          modalClosed = true;
        },
        /permission-denied: fallo simulado de Firestore/
      );

      assert.equal(modalClosed, false, 'El modal no debe cerrarse si falla la persistencia');
      assert.equal(formDataState.host_id, '');
      assert.equal(
        Array.from(env.store.keys()).some((k) => k.startsWith('users/')),
        false
      );
    }
  );

  await t.test(
    'B2.4 Respuesta vacía / undefined / temp_* / 0 en alta rápida rechaza explícitamente sin fabricar temp_*',
    async () => {
      for (const badReturn of [undefined, '', '0', 'temp_12345', 'derived_abc']) {
        await assert.rejects(
          () =>
            executeQuickAddUserFlow({
              userData: { name: 'Cliente Test', phone: '1122334455' },
              onQuickAddUser: async () => badReturn as any,
            }),
          /identificador válido/
        );
      }
    }
  );

  await t.test(
    'B2.5 Confirmar reserva con host_id temporal o saldo pendiente sin cliente válido bloquea explícitamente (nunca convierte temp_* a 0)',
    () => {
      assert.throws(
        () =>
          resolveValidatedBookingHostId({
            selectedHost: null,
            hostId: 'temp_1700000000000',
            hasPendingPayment: false,
            isCancelled: false,
          }),
        /temporal inválido/
      );

      assert.throws(
        () =>
          resolveValidatedBookingHostId({
            selectedHost: null,
            hostId: '0',
            hasPendingPayment: true,
            isCancelled: false,
          }),
        /saldo pendiente/
      );

      // Walk-in sin saldo pendiente sigue permitido con '0' cuando no proviene de temp_*
      assert.equal(
        resolveValidatedBookingHostId({
          selectedHost: null,
          hostId: '',
          hasPendingPayment: false,
          isCancelled: false,
        }),
        '0'
      );
    }
  );

  await t.test(
    'B2.6 Usuario creado correctamente seguido de fallo en createBookingInFirestore permanece íntegro y sin borrado',
    async () => {
      resetEverythingForTest();
      const complexId = 'comp_b2_booking_fail';
      const env = createInMemoryFirestoreWithSnapshots([
        {
          collection: 'complejos',
          id: complexId,
          data: {
            id: complexId,
            timeZone: 'America/Argentina/Buenos_Aires',
            schedule: { openTime: '08:00', closeTime: '23:00' },
          },
        },
        {
          collection: 'courts',
          id: 'c1',
          data: { id: 'c1', complexId, name: 'Cancha 1', price: 20000 },
        },
      ]);
      const fsSync = loadFirestoreSyncWithMocks(env.firestoreMocks, 'uid_operador');

      const { assignedId } = await executeQuickAddUserFlow({
        userData: {
          name: 'Nicolás Vega',
          phone: '1166667777',
          address: 'Sarmiento 500',
          birthDate: '1990-01-15',
        },
        onQuickAddUser: (payload) => fsSync.persistClientRegistration(complexId, payload),
      });

      // Simular fallo al confirmar reserva (ej. colisión o error de transacción)
      env.setFailHook(({ op }) => {
        if (op === 'runTransaction') {
          return new Error('Este horario ya está reservado.');
        }
        return null;
      });

      await assert.rejects(
        () =>
          fsSync.createBookingInFirestore({
            complexId,
            courtId: 'c1',
            courtName: 'Cancha 1',
            date: '2026-09-21',
            startTime: '20:00',
            endTime: '21:00',
            durationMinutes: 60,
            price: 20000,
            deposit: 0,
            amountPending: 20000,
            userId: assignedId,
            host_id: assignedId,
            userName: 'Nicolás Vega',
            clientName: 'Nicolás Vega',
            clientPhone: '1166667777',
            status: 'confirmado',
            paymentStatus: 'pendiente',
          }),
        /ya está reservado/
      );

      // El usuario recién creado sigue intacto en Firestore
      const persistedUser = env.store.get(`users/${assignedId}`);
      assert.ok(persistedUser, 'El usuario creado NO debe borrarse si falla la reserva');
      assert.equal(persistedUser.name, 'Nicolás Vega');
      assert.equal(persistedUser.address, 'Sarmiento 500');
      assert.equal(persistedUser.birthDate, '1990-01-15');
    }
  );

  await t.test(
    'B2.7 Creación desde Usuarios y alta rápida desde Agenda comparten el mismo flujo y validación real',
    async () => {
      resetEverythingForTest();
      const complexId = 'comp_b2_parity';
      const env = createInMemoryFirestoreWithSnapshots([
        {
          collection: 'complejos',
          id: complexId,
          data: { id: complexId, timeZone: 'America/Argentina/Buenos_Aires' },
        },
      ]);
      const fsSync = loadFirestoreSyncWithMocks(env.firestoreMocks, 'uid_operador');

      // Validación rechaza teléfono o nombre vacío en el flujo unificado
      await assert.rejects(
        () => fsSync.persistClientRegistration(complexId, { name: 'Sin Teléfono', phone: '' }),
        /teléfono/i
      );
      await assert.rejects(
        () => fsSync.persistClientRegistration(complexId, { name: '', phone: '1155550000' }),
        /nombre/i
      );

      // Alta desde Usuarios
      const idFromUsers = await fsSync.persistClientRegistration(complexId, {
        name: 'Camila Usuarios',
        phone: '1144441111',
        email: 'camila@test.com',
        address: 'Mitre 100',
        city: 'Rosario',
        birthDate: '1993-07-08',
        gender: 'femenino',
        acquisitionChannel: 'Referido',
        category: 'jugador',
      });

      // Alta desde Agenda
      const { assignedId: idFromAgenda } = await executeQuickAddUserFlow({
        userData: {
          name: 'Camila Agenda',
          phone: '1144442222',
          email: 'camila.agenda@test.com',
          address: 'Mitre 100',
          city: 'Rosario',
          birthDate: '1993-07-08',
          gender: 'femenino',
          acquisitionChannel: 'Referido',
          category: 'jugador',
        },
        onQuickAddUser: (payload) => fsSync.persistClientRegistration(complexId, payload),
      });

      const docUsers = env.store.get(`users/${idFromUsers}`)!;
      const docAgenda = env.store.get(`users/${idFromAgenda}`)!;
      assert.equal(docUsers.address, docAgenda.address);
      assert.equal(docUsers.city, docAgenda.city);
      assert.equal(docUsers.birthDate, docAgenda.birthDate);
      assert.equal(docUsers.gender, docAgenda.gender);
      assert.equal(docUsers.acquisitionChannel, docAgenda.acquisitionChannel);
      assert.equal(docUsers.category, docAgenda.category);

      // Verificar ausencia total de generación temp_* y mapeo a host_id='0' en código fuente
      const useModalSrc = fs.readFileSync(
        path.join(ROOT_DIR, 'src', 'modules', 'agenda', 'hooks', 'useCreateMatchModal.ts'),
        'utf8'
      );
      const appSrc = fs.readFileSync(path.join(ROOT_DIR, 'src', 'App.tsx'), 'utf8');
      assert.equal(/temp_\$\{Date\.now\(\)\}/.test(useModalSrc), false);
      assert.ok(appSrc.includes('persistClientRegistration('));
    }
  );
});
