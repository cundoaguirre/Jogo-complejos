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
  DataStoreError,
  getSessionGeneration,
  resetClientSessionState,
  resetSharedDataStoresForTests,
  sharedEntityStore,
  sharedInFlightCoordinator,
  sharedQueryPageStore,
  syncAuthenticatedSessionUid,
} from '../src/shared/data';
import {
  resetBookingsQueryStateForTests,
  upsertBookingInCache,
} from '../src/lib/bookings';
import {
  invalidateFinanceCache,
  resetFinanceQueryStateForTests,
  upsertFinanceEntityInCache,
} from '../src/lib/financeQueries';
import {
  CLIENT_QUERY_NAMESPACES,
  ClientQueryError,
  buildUserReactivationPatch,
  fetchClientById,
  fetchClientsPage,
  fetchFullComplexClients,
  findClientByPhone,
  getCachedClientById,
  getClientsCacheStats,
  getHiddenClientsForComplexFromCache,
  invalidateClientsCache,
  isClientAccessibleToComplex,
  isClientVisibleInComplex,
  patchClientDebtInCache,
  patchClientInCache,
  resetClientsQueryStateForTests,
  upsertClientInCache,
  type ClientQueryAdapter,
  type ClientRawRecord,
} from '../src/lib/clients';
import {
  buildCrmActivityIndex,
  findMatchingLocalUser,
} from '../src/lib/crmActivityIndex';

const ROOT_DIR = path.resolve(import.meta.dirname, '..');
const FIRESTORE_SYNC_PATH = path.join(ROOT_DIR, 'src', 'lib', 'firestoreSync.ts');
const APP_TSX_PATH = path.join(ROOT_DIR, 'src', 'App.tsx');

interface DocRecord {
  collection: string;
  id: string;
  data: Record<string, any>;
}

interface SnapshotRecord {
  target: any;
  onNext: (snap: any) => void;
  onError?: (err: any) => void;
  unsubscribed: boolean;
}

function clone<T>(val: T): T {
  if (val === undefined || val === null) return val;
  return JSON.parse(JSON.stringify(val));
}

function createInMemoryFirestoreHarness(seedDocs: DocRecord[] = []) {
  const store = new Map<string, Record<string, any>>();
  for (const rec of seedDocs) {
    store.set(`${rec.collection}/${rec.id}`, clone({ ...rec.data, id: rec.id }));
  }

  let autoSeq = 1;
  const reads: Array<{ op: 'getDoc' | 'getDocs'; pathOrCol: string; wheres?: any[]; limit?: number }> = [];
  const writes: Array<{ op: string; path: string; payload?: any }> = [];
  const snapshots: SnapshotRecord[] = [];

  const applyFieldOps = (current: Record<string, any> | undefined, patch: Record<string, any>) => {
    const next = current ? clone(current) : {};
    for (const [key, val] of Object.entries(patch || {})) {
      if (val && typeof val === 'object' && '__fieldOp' in val) {
        const op = (val as any).__fieldOp;
        if (op === 'serverTimestamp') {
          next[key] = new Date().toISOString();
        } else if (op === 'increment') {
          next[key] = Number(next[key] || 0) + Number((val as any).value || 0);
        } else if (op === 'delete') {
          delete next[key];
        } else if (op === 'arrayUnion') {
          const prevArr = Array.isArray(next[key]) ? [...next[key]] : [];
          for (const item of (val as any).values || []) {
            if (!prevArr.some((x) => JSON.stringify(x) === JSON.stringify(item))) {
              prevArr.push(item);
            }
          }
          next[key] = prevArr;
        } else if (op === 'arrayRemove') {
          const prevArr = Array.isArray(next[key]) ? [...next[key]] : [];
          const removeSet = ((val as any).values || []).map((x: any) => JSON.stringify(x));
          next[key] = prevArr.filter((x) => !removeSet.includes(JSON.stringify(x)));
        }
      } else {
        next[key] = clone(val);
      }
    }
    return next;
  };

  const makeSnap = (col: string, id: string, data: Record<string, any> | undefined) => ({
    id,
    exists: () => data !== undefined,
    data: () => (data !== undefined ? clone(data) : undefined),
    ref: { path: `${col}/${id}`, id, __collection: col },
  });

  const makeQuerySnap = (col: string, items: Array<{ id: string; data: Record<string, any> }>) => {
    const docs = items.map((item) => makeSnap(col, item.id, item.data));
    return {
      empty: docs.length === 0,
      size: docs.length,
      docs,
      forEach: (cb: (d: any) => void) => docs.forEach(cb),
    };
  };

  const evalWhere = (docData: Record<string, any>, docId: string, w: { field: string; op: string; value: any }) => {
    const val = w.field === '__name__' ? docId : docData[w.field];
    if (w.op === '==') return val === w.value;
    if (w.op === '!=') return val !== w.value;
    if (w.op === 'array-contains') return Array.isArray(val) && val.includes(w.value);
    if (w.op === 'in') return Array.isArray(w.value) && w.value.includes(val);
    if (w.op === '>=') return String(val ?? '') >= String(w.value ?? '');
    if (w.op === '<=') return String(val ?? '') <= String(w.value ?? '');
    return false;
  };

  const executeQuery = (qSpec: any) => {
    const col = String(qSpec.collection);
    const matched: Array<{ id: string; data: Record<string, any> }> = [];
    for (const [fullPath, data] of store.entries()) {
      if (!fullPath.startsWith(`${col}/`)) continue;
      const docId = fullPath.slice(col.length + 1);
      if (docId.includes('/')) continue;
      const ok = (qSpec.wheres || []).every((w: any) => evalWhere(data, docId, w));
      if (ok) matched.push({ id: docId, data: clone(data) });
    }
    if (Array.isArray(qSpec.orderByFields) && qSpec.orderByFields.length > 0) {
      matched.sort((a, b) => {
        for (const ord of qSpec.orderByFields) {
          const av = ord.field === '__name__' ? a.id : a.data[ord.field] ?? '';
          const bv = ord.field === '__name__' ? b.id : b.data[ord.field] ?? '';
          if (av < bv) return ord.dir === 'desc' ? 1 : -1;
          if (av > bv) return ord.dir === 'desc' ? -1 : 1;
        }
        return 0;
      });
    }
    let sliced = matched;
    if (qSpec.startAfterCursor !== null && qSpec.startAfterCursor !== undefined) {
      const cursorId =
        typeof qSpec.startAfterCursor === 'string'
          ? qSpec.startAfterCursor
          : String(qSpec.startAfterCursor.id ?? '');
      const idx = sliced.findIndex((item) => item.id === cursorId);
      if (idx >= 0) {
        sliced = sliced.slice(idx + 1);
      } else {
        sliced = sliced.filter((item) => item.id > cursorId);
      }
    }
    if (typeof qSpec.limitCount === 'number' && qSpec.limitCount >= 0) {
      sliced = sliced.slice(0, qSpec.limitCount);
    }
    reads.push({
      op: 'getDocs',
      pathOrCol: col,
      wheres: clone(qSpec.wheres || []),
      limit: qSpec.limitCount ?? undefined,
    });
    return makeQuerySnap(col, sliced);
  };

  const firestoreMocks: Record<string, any> = {
    collection: (_db: any, ...segs: string[]) => ({
      path: segs.join('/'),
      __collection: segs.join('/'),
    }),
    doc: (_db: any, ...segs: string[]) => {
      if (segs.length === 0 && (_db?.__collection || _db?.path)) {
        const col = _db.__collection || _db.path;
        const id = `cli_auto_${String(autoSeq++).padStart(4, '0')}`;
        return { path: `${col}/${id}`, id, __collection: col };
      }
      const id = segs[segs.length - 1];
      const col = segs.slice(0, -1).join('/');
      return { path: segs.join('/'), id, __collection: col };
    },
    where: (field: string, op: string, value: any) => ({ __kind: 'where', field, op, value }),
    orderBy: (field: any, dir = 'asc') => ({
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
      reads.push({ op: 'getDoc', pathOrCol: ref.path });
      return makeSnap(col, ref.id, store.get(ref.path));
    },
    getDocs: async (qSpec: any) => executeQuery(qSpec),
    setDoc: async (ref: any, payload: any, options?: { merge?: boolean }) => {
      writes.push({ op: 'setDoc', path: ref.path, payload: clone(payload) });
      if (options?.merge && store.has(ref.path)) {
        store.set(ref.path, applyFieldOps(store.get(ref.path), payload));
      } else {
        store.set(ref.path, applyFieldOps(undefined, payload));
      }
    },
    updateDoc: async (ref: any, patch: any) => {
      writes.push({ op: 'updateDoc', path: ref.path, payload: clone(patch) });
      store.set(ref.path, applyFieldOps(store.get(ref.path), patch));
    },
    deleteDoc: async (ref: any) => {
      writes.push({ op: 'deleteDoc', path: ref.path });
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
            writes.push({ op: `batch_${item.type}`, path: item.ref.path, payload: clone(item.payload) });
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
      const staged: Array<{ type: 'set' | 'update' | 'delete'; ref: any; payload?: any }> = [];
      const tx = {
        get: async (ref: any) => {
          const col = ref.__collection || ref.path.split('/').slice(0, -1).join('/');
          reads.push({ op: 'getDoc', pathOrCol: ref.path });
          return makeSnap(col, ref.id, store.get(ref.path));
        },
        set: (ref: any, payload: any) => staged.push({ type: 'set', ref, payload }),
        update: (ref: any, payload: any) => staged.push({ type: 'update', ref, payload }),
        delete: (ref: any) => staged.push({ type: 'delete', ref }),
      };
      const result = await cb(tx);
      for (const item of staged) {
        writes.push({ op: `tx_${item.type}`, path: item.ref.path, payload: clone(item.payload) });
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
      const rec: SnapshotRecord = { target, onNext, onError, unsubscribed: false };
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

  return { store, reads, writes, snapshots, makeSnap, makeQuerySnap, firestoreMocks };
}

function loadFirestoreSyncWithMocks(
  firestoreMocks: Record<string, any>,
  currentUid = 'operator_1'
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
    if (specifier === 'firebase/firestore') return firestoreMocks;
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
  return mod.exports;
}

function resetAllForTest() {
  resetClientsQueryStateForTests();
  resetBookingsQueryStateForTests();
  resetFinanceQueryStateForTests();
  resetSharedDataStoresForTests();
  syncAuthenticatedSessionUid('uid_test_session');
}

test('BLOQUE 3.1 — Integración completa de clientes (/users) independientes por complejo con infraestructura compartida', async (t) => {
  await t.test(
    '1. EntityStore exige aislamiento estricto multi-tenant para clientes (bloquea contaminación cruzada aunque exista associatedComplexIds)',
    () => {
      resetAllForTest();

      // Cliente propio del complejo comp_a
      const rOwn = sharedEntityStore.upsertEntity({
        complexId: 'comp_a',
        collection: 'clients',
        documentId: 'u_own',
        data: { id: 'u_own', complexId: 'comp_a', name: 'Propio' },
        provenance: 'point_lookup',
        fidelity: 'raw',
      });
      assert.equal(rOwn.stored, true);

      // Documento sin complexId ni evidencia explícita de pertenencia bloqueado (no se asume propio)
      assert.throws(
        () =>
          sharedEntityStore.upsertEntity({
            complexId: 'comp_a',
            collection: 'clients',
            documentId: 'u_ownerless',
            data: {
              id: 'u_ownerless',
              name: 'Sin Origen',
              associatedComplexIds: ['comp_a'],
              hiddenForComplexIds: ['comp_a'],
              complexName: 'Complejo A',
            },
            provenance: 'point_lookup',
            fidelity: 'raw',
          }),
        (err: unknown) => err instanceof DataStoreError && err.code === 'cross-complex-contamination'
      );

      // Documento legacy sin complexId SOLO se acepta con evidencia explícita y consistente
      const rLegacyExplicit = sharedEntityStore.upsertEntity({
        complexId: 'comp_a',
        collection: 'clients',
        documentId: 'u_legacy_explicit',
        data: { id: 'u_legacy_explicit', originComplexId: 'comp_a', name: 'Legacy Con Origen' },
        provenance: 'point_lookup',
        fidelity: 'raw',
      });
      assert.equal(rLegacyExplicit.stored, true);

      // Documento con origen legacy conflictivo bloqueado
      assert.throws(
        () =>
          sharedEntityStore.upsertEntity({
            complexId: 'comp_a',
            collection: 'clients',
            documentId: 'u_legacy_conflict',
            data: {
              id: 'u_legacy_conflict',
              complejoId: 'comp_a',
              originComplexId: 'comp_b',
              name: 'Legacy Conflictivo',
            },
            provenance: 'point_lookup',
            fidelity: 'raw',
          }),
        (err: unknown) => err instanceof DataStoreError && err.code === 'cross-complex-contamination'
      );

      // Cliente de comp_b bloqueado en comp_a incluso si trae associatedComplexIds o hiddenForComplexIds
      assert.throws(
        () =>
          sharedEntityStore.upsertEntity({
            complexId: 'comp_a',
            collection: 'clients',
            documentId: 'u_assoc_rejected',
            data: {
              id: 'u_assoc_rejected',
              complexId: 'comp_b',
              associatedComplexIds: ['comp_a'],
              hiddenForComplexIds: ['comp_a'],
              name: 'Ajeno con associatedComplexIds',
            },
            provenance: 'point_lookup',
            fidelity: 'raw',
          }),
        (err: unknown) => err instanceof DataStoreError && err.code === 'cross-complex-contamination'
      );

      // Cliente ajeno estándar bloqueado
      assert.throws(
        () =>
          sharedEntityStore.upsertEntity({
            complexId: 'comp_a',
            collection: 'clients',
            documentId: 'u_foreign',
            data: {
              id: 'u_foreign',
              complexId: 'comp_c',
              name: 'Ajeno',
            },
            provenance: 'point_lookup',
            fidelity: 'raw',
          }),
        (err: unknown) => err instanceof DataStoreError && err.code === 'cross-complex-contamination'
      );
    }
  );

  await t.test(
    '2. fetchClientById: cache hit 0 lecturas, deduplicación InFlight, abort independiente, rechazo tenant estricto y guardia post-logout',
    async () => {
      resetAllForTest();
      let backendReads = 0;
      let releaseSlow!: () => void;

      const docs = new Map<string, ClientRawRecord>([
        ['cli_a', { id: 'cli_a', complexId: 'comp_a', name: 'Ana A', phone: '1122334455', email: '', debt: 500 }],
        ['cli_a2', { id: 'cli_a2', complexId: 'comp_a', name: 'Ana Dos', phone: '1133445566', email: '' }],
        [
          'cli_assoc_other',
          {
            id: 'cli_assoc_other',
            complexId: 'comp_b',
            associatedComplexIds: ['comp_a'],
            name: 'Beto de Otra Sede',
            phone: '1199887766',
            email: '',
          },
        ],
        [
          'cli_hidden',
          {
            id: 'cli_hidden',
            complexId: 'comp_a',
            hiddenForComplexIds: ['comp_a'],
            name: 'Carlos Oculto',
            phone: '',
            email: '',
          },
        ],
        ['cli_foreign', { id: 'cli_foreign', complexId: 'comp_other', name: 'Espía C', phone: '', email: '' }],
      ]);

      const adapter: ClientQueryAdapter = {
        async queryPage() {
          return [];
        },
        async fetchById(clientId, signal) {
          backendReads += 1;
          if (clientId === 'cli_a') {
            await new Promise<void>((resolve, reject) => {
              releaseSlow = resolve;
              signal?.addEventListener('abort', () => reject(new Error('Aborted')), { once: true });
            });
          }
          return docs.get(clientId) ?? null;
        },
        async queryByPhoneField() {
          return [];
        },
      };

      // Dos llamados concurrentes comparten 1 lectura; si el primero aborta, el segundo completa
      const c1 = new AbortController();
      const p1 = fetchClientById({ complexId: 'comp_a', clientId: 'cli_a', signal: c1.signal, adapter });
      const p2 = fetchClientById({ complexId: 'comp_a', clientId: 'cli_a', adapter });
      c1.abort();
      await assert.rejects(p1, (err: any) => err?.name === 'AbortError');
      releaseSlow();
      const res2 = await p2;
      assert.equal(backendReads, 1);
      assert.equal(res2.found, true);
      assert.equal(res2.client?.name, 'Ana A');

      // Re-consulta inmediata: cache hit con 0 lecturas
      const resCached = await fetchClientById({ complexId: 'comp_a', clientId: 'cli_a', adapter });
      assert.equal(resCached.fromCache, true);
      assert.equal(resCached.docsRead, 0);
      assert.equal(backendReads, 1);

      // Rechazo multi-tenant para documento ajeno (con o sin associatedComplexIds)
      const resForeign = await fetchClientById({ complexId: 'comp_a', clientId: 'cli_foreign', adapter });
      assert.equal(resForeign.found, false);
      assert.equal(resForeign.accessDeniedByTenant, true);
      assert.equal(getCachedClientById('comp_a', 'cli_foreign', { allowStale: true }), null);

      const resAssocForeign = await fetchClientById({
        complexId: 'comp_a',
        clientId: 'cli_assoc_other',
        adapter,
      });
      assert.equal(resAssocForeign.found, false);
      assert.equal(resAssocForeign.accessDeniedByTenant, true);
      assert.equal(getCachedClientById('comp_a', 'cli_assoc_other', { allowStale: true }), null);

      // Política allowHidden (intra-complejo)
      const resHiddenDenied = await fetchClientById({
        complexId: 'comp_a',
        clientId: 'cli_hidden',
        allowHidden: false,
        adapter,
      });
      assert.equal(resHiddenDenied.found, true);
      assert.equal(resHiddenDenied.hiddenForComplex, true);
      assert.equal(resHiddenDenied.client, null);
      const resHiddenAllowed = await fetchClientById({
        complexId: 'comp_a',
        clientId: 'cli_hidden',
        allowHidden: true,
        adapter,
      });
      assert.equal(resHiddenAllowed.client?.name, 'Carlos Oculto');

      // Promesa en vuelo no escribe tras resetClientSessionState
      let resolvePostLogout!: (val: ClientRawRecord | null) => void;
      const lateAdapter: ClientQueryAdapter = {
        ...adapter,
        async fetchById() {
          return await new Promise<ClientRawRecord | null>((resolve) => {
            resolvePostLogout = resolve;
          });
        },
      };
      const latePromise = fetchClientById({
        complexId: 'comp_a',
        clientId: 'cli_a2',
        adapter: lateAdapter,
      });
      resetClientSessionState('logout');
      resolvePostLogout(docs.get('cli_a2')!);
      await assert.rejects(latePromise, (err: any) => err?.name === 'AbortError');
      assert.equal(getCachedClientById('comp_a', 'cli_a2', { allowStale: true }), null);
    }
  );

  await t.test(
    '3. findClientByPhone: variantes normalizadas, cache QueryPageStore/EntityStore y queries acotadas por complexId sin scan',
    async () => {
      resetAllForTest();
      const queriesSeen: Array<{ complexId: string; field: string; value: string; limitCount: number }> = [];
      const adapter: ClientQueryAdapter = {
        async queryPage() {
          return [];
        },
        async fetchById() {
          return null;
        },
        async queryByPhoneField({ complexId, field, value, limitCount }) {
          queriesSeen.push({ complexId, field, value, limitCount });
          if (complexId === 'comp_p' && value === '1138032662') {
            return [
              {
                id: 'cli_phone_1',
                complexId: 'comp_p',
                name: 'Jugador Teléfono',
                phone: '1138032662',
                email: '',
              },
            ];
          }
          return [];
        },
        async queryByCanonicalIdField({ complexId, field, value, limitCount }) {
          queriesSeen.push({ complexId, field, value, limitCount });
          return [];
        },
      };

      const first = await findClientByPhone({
        complexId: 'comp_p',
        phone: '+54 9 11 3803-2662',
        adapter,
      });
      assert.equal(first.found, true);
      assert.equal(first.client?.id, 'cli_phone_1');
      assert.equal(first.fromCache, false);
      assert.ok(queriesSeen.length >= 1);
      assert.ok(queriesSeen.every((q) => q.limitCount <= 5 && q.complexId === 'comp_p'));

      // Segunda consulta idéntica reutiliza EntityStore/QueryPageStore con 0 lecturas
      const callsBefore = queriesSeen.length;
      const second = await findClientByPhone({
        complexId: 'comp_p',
        phone: '1138032662',
        adapter,
      });
      assert.equal(second.found, true);
      assert.equal(second.fromCache, true);
      assert.equal(second.docsRead, 0);
      assert.equal(queriesSeen.length, callsBefore);
    }
  );

  await t.test(
    '4. fetchClientsPage + fetchFullComplexClients: stream único por complexId ordenado por docId, ocultos locales, aislamiento y navegación ida/vuelta sin relecturas',
    async () => {
      resetAllForTest();
      const dataset: ClientRawRecord[] = [];
      for (let i = 1; i <= 25; i++) {
        const id = `cli_${String(i).padStart(3, '0')}`;
        if (i === 5 || i === 12 || i === 24) {
          // Oculto intra-complejo en comp_pag
          dataset.push({
            id,
            complexId: 'comp_pag',
            name: `Oculto ${i}`,
            phone: '',
            email: '',
            hiddenForComplexIds: ['comp_pag'],
          });
        } else {
          // Propio de comp_pag
          dataset.push({
            id,
            complexId: 'comp_pag',
            name: `Propio ${i}`,
            phone: '',
            email: '',
          });
        }
      }
      // Ruido de complejos ajenos (incluso con associatedComplexIds legacy, jamás debe filtrarse)
      dataset.push({
        id: 'cli_000_foreign',
        complexId: 'comp_unrelated',
        associatedComplexIds: ['comp_pag'],
        name: 'Ajeno',
        phone: '',
        email: '',
      });

      const queryLog: Array<{ complexId: string; afterDocId: string | null; limitCount: number }> = [];
      const adapter: ClientQueryAdapter = {
        async queryPage({ complexId, afterDocId, limitCount }) {
          queryLog.push({ complexId, afterDocId, limitCount });
          return dataset
            .filter((d) => d.complexId === complexId && (!afterDocId || d.id > afterDocId))
            .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
            .slice(0, limitCount);
        },
        async fetchById(id) {
          return dataset.find((d) => d.id === id) ?? null;
        },
        async queryByPhoneField() {
          return [];
        },
      };

      const p1 = await fetchClientsPage({ complexId: 'comp_pag', pageSize: 10, adapter });
      assert.equal(p1.items.length, 10);
      assert.equal(p1.hasMore, true);
      assert.ok(p1.nextCursor);

      const p2 = await fetchClientsPage({
        complexId: 'comp_pag',
        pageSize: 10,
        cursor: p1.nextCursor,
        adapter,
      });
      assert.equal(p2.items.length, 10);
      assert.equal(p2.hasMore, true);
      assert.ok(p2.nextCursor);

      const p3 = await fetchClientsPage({
        complexId: 'comp_pag',
        pageSize: 10,
        cursor: p2.nextCursor,
        adapter,
      });
      // 25 propios - 3 ocultos (5, 12, 24) = 22 visibles => página 3 tiene 2 elementos
      assert.equal(p3.items.length, 2);
      assert.equal(p3.hasMore, false);
      assert.equal(p3.nextCursor, null);

      const allCombined = [...p1.items, ...p2.items, ...p3.items];
      const allIds = allCombined.map((x) => x.id);
      assert.equal(new Set(allIds).size, 22);
      assert.ok(!allIds.includes('cli_005'));
      assert.ok(!allIds.includes('cli_012'));
      assert.ok(!allIds.includes('cli_024'));
      assert.ok(!allIds.includes('cli_000_foreign'));
      for (let idx = 1; idx < allIds.length; idx++) {
        assert.ok(allIds[idx - 1] < allIds[idx], 'Orden ascendente por docId');
      }

      // Navegación ida y vuelta: página 1 y página 2 desde QueryPageStore con 0 lecturas
      const callsBeforeCache = queryLog.length;
      const p1Cached = await fetchClientsPage({ complexId: 'comp_pag', pageSize: 10, adapter });
      const p2Cached = await fetchClientsPage({
        complexId: 'comp_pag',
        pageSize: 10,
        cursor: p1.nextCursor,
        adapter,
      });
      assert.equal(p1Cached.fromCache, true);
      assert.equal(p1Cached.docsRead, 0);
      assert.equal(p2Cached.fromCache, true);
      assert.equal(p2Cached.docsRead, 0);
      assert.equal(queryLog.length, callsBeforeCache);

      // fetchFullComplexClients pagina y cachea FULL_COMPLEX reutilizable
      const fullRes = await fetchFullComplexClients({ complexId: 'comp_pag', pageSize: 10, adapter });
      assert.equal(fullRes.clients.length, 22);
      const callsBeforeFullCache = queryLog.length;
      const fullCached = await fetchFullComplexClients({ complexId: 'comp_pag', pageSize: 10, adapter });
      assert.equal(fullCached.fromCache, true);
      assert.equal(fullCached.docsRead, 0);
      assert.equal(queryLog.length, callsBeforeFullCache);
    }
  );

  await t.test(
    '5. saveClientInFirestore / persistClientRegistration / deleteClientInFirestore: independencia entre complejos, invalidación selectiva de user_detail_finance, cascada completa y syncUserMetricsWithBookings aislado',
    async () => {
      resetAllForTest();
      const complexA = 'comp_main';
      const complexB = 'comp_secondary';
      const cliIdA = 'cli_main_1';
      const cliIdB = 'cli_sec_1';

      const seed: DocRecord[] = [
        {
          collection: 'complejos',
          id: complexA,
          data: { id: complexA, timeZone: 'America/Argentina/Buenos_Aires' },
        },
        {
          collection: 'complejos',
          id: complexB,
          data: { id: complexB, timeZone: 'America/Argentina/Buenos_Aires' },
        },
        {
          collection: 'users',
          id: cliIdA,
          data: {
            id: cliIdA,
            complexId: complexA,
            name: 'Juan Original',
            phone: '1144441111',
            debt: 2500,
            status: 'activo',
          },
        },
        {
          collection: 'users',
          id: cliIdB,
          data: {
            id: cliIdB,
            complexId: complexB,
            name: 'Juan Sede B',
            phone: '1144441111',
            debt: 9999,
            status: 'activo',
          },
        },
        {
          collection: 'bookings',
          id: 'bk_c1',
          data: {
            id: 'bk_c1',
            complexId: complexA,
            date: '2026-08-10',
            startTime: '18:00',
            status: 'confirmado',
            userId: cliIdA,
            userName: 'Juan Original',
            clientName: 'Juan Original',
            userPhone: '1144441111',
            clientPhone: '1144441111',
            players: [{ id: cliIdA, name: 'Juan Original', phone: '1144441111' }],
          },
        },
        {
          collection: 'operations',
          id: 'op_c1',
          data: {
            id: 'op_c1',
            complexId: complexA,
            operationType: 'court_booking',
            userId: cliIdA,
            clientId: cliIdA,
            userName: 'Juan Original',
            clientName: 'Juan Original',
            userPhone: '1144441111',
            clientPhone: '1144441111',
          },
        },
        {
          collection: 'operations',
          id: 'op_jogo_billing',
          data: {
            id: 'op_jogo_billing',
            complexId: complexA,
            operationType: 'jogo_billing',
            paymentTrack: 'commission',
            userId: cliIdA,
            userName: 'Juan Original',
          },
        },
        {
          collection: 'transactions',
          id: 'tx_c1',
          data: {
            id: 'tx_c1',
            complexId: complexA,
            userId: cliIdA,
            userName: 'Juan Original',
            clientName: 'Juan Original',
            userPhone: '1144441111',
            clientPhone: '1144441111',
          },
        },
        {
          collection: 'financial_movements',
          id: 'mov_c1',
          data: {
            id: 'mov_c1',
            complexId: complexA,
            operationId: 'op_c1',
            userId: cliIdA,
            clientId: cliIdA,
            responsibleName: 'Juan Original',
            userName: 'Juan Original',
            clientName: 'Juan Original',
            userPhone: '1144441111',
            clientPhone: '1144441111',
          },
        },
        {
          collection: 'financial_movements',
          id: 'mov_jogo_sub',
          data: {
            id: 'mov_jogo_sub',
            complexId: complexA,
            paymentTrack: 'subscription',
            userId: cliIdA,
            responsibleName: 'Juan Original',
          },
        },
      ];

      const env = createInMemoryFirestoreHarness(seed);
      const fsSync = loadFirestoreSyncWithMocks(env.firestoreMocks, 'uid_admin');

      // Pre-poblar comp_B con su cliente independiente
      upsertClientInCache(complexB, {
        id: cliIdB,
        complexId: complexB,
        name: 'Juan Sede B',
        phone: '1144441111',
        debt: 9999,
      });

      // Pre-poblar reservas/finanzas y user_detail_finance para cli_main_1 y otro jugador
      upsertBookingInCache(complexA, seed[4].data as any);
      upsertFinanceEntityInCache(complexA, 'operations', { id: 'op_c1', ...seed[5].data });
      upsertFinanceEntityInCache(complexA, 'financial_movements', { id: 'mov_c1', ...seed[8].data });

      sharedQueryPageStore.setCompleteResult({
        descriptor: {
          complexId: complexA,
          collection: 'operations',
          namespace: 'user_detail_finance',
          filters: { scopeKey: `ids:${cliIdA}|phones:1144441111` },
          sort: [],
        },
        docs: [],
        completeness: 'complete',
        coverage: { kind: 'unbounded_filter' },
        hasMore: false,
        nextCursor: null,
        extraMeta: { playerCandidateIds: [cliIdA], playerCandidatePhones: ['1144441111'] },
      });
      sharedQueryPageStore.setCompleteResult({
        descriptor: {
          complexId: complexA,
          collection: 'operations',
          namespace: 'user_detail_finance',
          filters: { scopeKey: 'ids:cli_other|phones:1177778888' },
          sort: [],
        },
        docs: [],
        completeness: 'complete',
        coverage: { kind: 'unbounded_filter' },
        hasMore: false,
        nextCursor: null,
        extraMeta: { playerCandidateIds: ['cli_other'], playerCandidatePhones: ['1177778888'] },
      });

      // Editar cliente desde comp_main
      await fsSync.saveClientInFirestore(complexA, {
        id: cliIdA,
        name: 'Juan Actualizado',
        phone: '1155552222',
        oldId: cliIdA,
        oldPhone: '1144441111',
      } as any);

      // EntityStore actualizado en comp_main sin escribir associatedComplexIds ni tocar comp_secondary
      const savedA = getCachedClientById(complexA, cliIdA, { allowStale: true });
      assert.equal(savedA?.name, 'Juan Actualizado');
      assert.equal(env.store.get(`users/${cliIdA}`)?.associatedComplexIds, undefined);
      const docB = env.store.get(`users/${cliIdB}`);
      assert.equal(docB?.name, 'Juan Sede B');
      assert.equal(docB?.phone, '1144441111');
      assert.equal(docB?.debt, 9999);
      const cachedB = getCachedClientById(complexB, cliIdB, { allowStale: true });
      assert.equal(cachedB?.name, 'Juan Sede B');

      // Cascada completa en Firestore (respetando docs billing de Jogo)
      assert.equal(env.store.get('bookings/bk_c1')?.userName, 'Juan Actualizado');
      assert.equal(env.store.get('operations/op_c1')?.userName, 'Juan Actualizado');
      assert.equal(env.store.get('transactions/tx_c1')?.userName, 'Juan Actualizado');
      assert.equal(env.store.get('financial_movements/mov_c1')?.responsibleName, 'Juan Actualizado');
      assert.equal(env.store.get('financial_movements/mov_c1')?.userPhone, '1155552222');
      assert.equal(env.store.get('operations/op_jogo_billing')?.userName, 'Juan Original');
      assert.equal(env.store.get('financial_movements/mov_jogo_sub')?.responsibleName, 'Juan Original');

      // Invalidación selectiva: user_detail_finance de cli_main_1 fue invalidado, cli_other preservado
      assert.equal(
        sharedQueryPageStore.findQuery({
          complexId: complexA,
          collection: 'operations',
          namespace: 'user_detail_finance',
          filters: { scopeKey: `ids:${cliIdA}|phones:1144441111` },
          sort: [],
        }),
        null
      );
      assert.ok(
        sharedQueryPageStore.findQuery({
          complexId: complexA,
          collection: 'operations',
          namespace: 'user_detail_finance',
          filters: { scopeKey: 'ids:cli_other|phones:1177778888' },
          sort: [],
        })
      );

      // Alta rápida con el mismo teléfono en comp_secondary crea ficha independiente sin tocar comp_main
      const createdInB = await fsSync.persistClientRegistration(complexB, {
        name: 'Cliente Independiente B',
        phone: '1155552222',
      });
      assert.notEqual(createdInB, cliIdA);
      assert.equal(env.store.get(`users/${createdInB}`)?.complexId, complexB);
      assert.equal(env.store.get(`users/${createdInB}`)?.associatedComplexIds, undefined);
      assert.equal(env.store.get(`users/${cliIdA}`)?.name, 'Juan Actualizado');

      // Alta rápida en comp_main actualiza EntityStore e invalida PAGE
      const cliStored = { id: cliIdA, ...env.store.get(`users/${cliIdA}`)! };
      sharedQueryPageStore.setCompleteResult({
        descriptor: {
          complexId: complexA,
          collection: 'clients',
          namespace: CLIENT_QUERY_NAMESPACES.PAGE,
          filters: { includeHidden: false, pageSize: 10 },
          sort: [{ field: 'documentId', direction: 'asc' }],
        },
        docs: [cliStored],
        completeness: 'complete',
        coverage: { kind: 'paged_list' },
        hasMore: false,
        nextCursor: null,
      });

      const createdId = await fsSync.persistClientRegistration(complexA, {
        name: 'Nuevo Jugador Rápido',
        phone: '1166663333',
      });
      assert.ok(createdId && !createdId.startsWith('temp_') && createdId !== '0');
      assert.equal(
        getCachedClientById(complexA, createdId, { allowStale: true })?.name,
        'Nuevo Jugador Rápido'
      );
      assert.equal(
        sharedQueryPageStore.findQuery({
          complexId: complexA,
          collection: 'clients',
          namespace: CLIENT_QUERY_NAMESPACES.PAGE,
          filters: { includeHidden: false, pageSize: 10 },
          sort: [{ field: 'documentId', direction: 'asc' }],
        }),
        null
      );

      // Eliminación no destructiva: nunca deleteDoc, conserva doc en EntityStore con hiddenForComplexIds
      await fsSync.deleteClientInFirestore(createdId, complexA);
      assert.equal(
        env.writes.some((w) => w.op === 'deleteDoc' && w.path === `users/${createdId}`),
        false
      );
      assert.ok(env.store.has(`users/${createdId}`));
      const hiddenList = fsSync.getHiddenClientsForComplex(complexA);
      assert.equal(hiddenList.some((u) => String(u.id) === createdId), true);

      // syncUserMetricsWithBookings no hace scan global por phone sin complexId
      env.reads.length = 0;
      await fsSync.syncUserMetricsWithBookings('', '1155552222', complexA);
      const userQueries = env.reads.filter((r) => r.op === 'getDocs' && r.pathOrCol === 'users');
      assert.ok(
        userQueries.every((q) => (q.wheres || []).some((w: any) => w.field === 'complexId')),
        'Toda query sobre users debe incluir complexId'
      );
    }
  );

  await t.test(
    '6. Consistencia de debt en EntityStore tras mutaciones financieras y carga compartida fetchFullComplexClients sin listener global ni fugas entre sesiones',
    async () => {
      resetAllForTest();
      const complexId = 'comp_debt';
      const clientId = 'cli_debt_1';
      const env = createInMemoryFirestoreHarness([
        {
          collection: 'users',
          id: clientId,
          data: { id: clientId, complexId, name: 'Deudor', phone: '1122001122', debt: 1000, status: 'activo' },
        },
        {
          collection: 'operations',
          id: 'op_fiado_1',
          data: {
            id: 'op_fiado_1',
            complexId,
            operationType: 'pos_sale',
            userId: clientId,
            clientId,
            contractualAmount: 1000,
            totalCollected: 0,
            totalRefunded: 0,
            amountPending: 1000,
            currentAccountAssigned: true,
            currentAccountDebtAmount: 1000,
            paymentStatus: 'unpaid',
          },
        },
      ]);
      const fsSync = loadFirestoreSyncWithMocks(env.firestoreMocks, 'uid_fin');

      const clientsRes = await fsSync.fetchFullComplexClients({ complexId });
      assert.equal(clientsRes.clients.length, 1);
      assert.equal(env.snapshots.filter((s) => s.target.collection === 'users').length, 0, 'No debe abrir listeners globales sobre /users');
      assert.equal(getCachedClientById(complexId, clientId, { allowStale: true })?.debt, 1000);
      assert.equal(getClientsCacheStats().activeChannelCount, 0);

      // Pagar parcialmente la deuda -> Firestore y EntityStore actualizan debt coherentemente
      await fsSync.registerOperationPayment({
        complexId,
        operationId: 'op_fiado_1',
        amount: 400,
        paymentMethod: 'cash',
        operatorId: 'uid_fin',
        idempotencyKey: 'pay_debt_1',
      });
      assert.equal(env.store.get(`users/${clientId}`)?.debt, 600);
      assert.equal(getCachedClientById(complexId, clientId, { allowStale: true })?.debt, 600);

      // Resetear sesión limpia todos los stores sin fugas
      resetClientSessionState('logout');
      assert.equal(sharedEntityStore.getStats().totalEntities, 0);
      assert.equal(sharedQueryPageStore.getStats().totalQueries, 0);
      assert.equal(sharedInFlightCoordinator.getActiveCount(), 0);
    }
  );

  await t.test(
    '7. Verificación estática: App.tsx usa fetchClientById y el dominio clients carece de dependencias associatedComplexIds',
    () => {
      const appSrc = fs.readFileSync(APP_TSX_PATH, 'utf8');
      assert.equal(/getDoc\s*\(\s*doc\s*\(\s*db\s*,\s*['"]users['"]/.test(appSrc), false);
      assert.match(appSrc, /fetchClientById\(/);
      assert.match(appSrc, /isSessionGenerationCurrent\(/);

      const clientsDir = path.join(ROOT_DIR, 'src', 'lib', 'clients');
      for (const fileName of fs.readdirSync(clientsDir)) {
        const content = fs.readFileSync(path.join(clientsDir, fileName), 'utf8');
        assert.equal(
          /associatedComplexIds|queryAssociatedPage|syncOtherScopes/.test(content),
          false,
          `${fileName} no debe contener referencias cross-complex associatedComplexIds/queryAssociatedPage/syncOtherScopes`
        );
      }

      const fsSyncSrc = fs.readFileSync(FIRESTORE_SYNC_PATH, 'utf8');
      assert.equal(/queryAssociatedPage/.test(fsSyncSrc), false);
      assert.equal(/where\(\s*['"]associatedComplexIds['"]/.test(fsSyncSrc), false);
    }
  );

  await t.test(
    '8. Auditoría multi-tenant estricta: documentos /users sin complexId rechazados salvo evidencia explícita confiable en lectura, stores, mutaciones y CRM',
    async () => {
      resetAllForTest();
      const compA = 'comp_iso_a';
      const compB = 'comp_iso_b';

      // A. Validación base y compatibilidad legacy explícita
      const ownerlessDoc = {
        id: 'u_ownerless_1',
        name: 'Sin Complejo',
        phone: '1155550001',
        email: '',
        debt: 1500,
        status: 'inactivo',
        hiddenForComplexIds: [compA],
        associatedComplexIds: [compA],
        complexName: 'Complejo A',
      };
      const legacyExplicitA = {
        id: 'u_legacy_a',
        originComplexId: compA,
        name: 'Legacy A',
        phone: '1155550002',
        email: '',
      };
      const legacyConflict = {
        id: 'u_legacy_conflict',
        complejoId: compA,
        originComplexId: compB,
        name: 'Conflictivo',
        phone: '1155550003',
        email: '',
      };
      const foreignWithAssoc = {
        id: 'u_foreign_b',
        complexId: compB,
        associatedComplexIds: [compA],
        hiddenForComplexIds: [compA],
        name: 'Ajeno B',
        phone: '1155550004',
        email: '',
        debt: 2000,
        status: 'inactivo',
      };

      assert.equal(isClientAccessibleToComplex(ownerlessDoc, compA), false);
      assert.equal(isClientVisibleInComplex(ownerlessDoc, compA), false);
      assert.equal(isClientAccessibleToComplex(legacyExplicitA, compA), true);
      assert.equal(isClientAccessibleToComplex(legacyExplicitA, compB), false);
      assert.equal(isClientAccessibleToComplex(legacyConflict, compA), false);
      assert.equal(isClientAccessibleToComplex(foreignWithAssoc, compA), false);

      // B. fetchClientById + EntityStore + QueryPageStore
      const docsMap = new Map<string, ClientRawRecord>([
        ['u_ownerless_1', ownerlessDoc],
        ['u_legacy_a', legacyExplicitA],
        ['u_legacy_conflict', legacyConflict],
        ['u_foreign_b', foreignWithAssoc],
      ]);
      const queryAdapter: ClientQueryAdapter = {
        async queryPage() {
          return [];
        },
        async fetchById(clientId) {
          return docsMap.get(clientId) ?? null;
        },
        async queryByPhoneField() {
          return [];
        },
      };

      const resOwnerless = await fetchClientById({
        complexId: compA,
        clientId: 'u_ownerless_1',
        adapter: queryAdapter,
      });
      assert.equal(resOwnerless.found, false);
      assert.equal(resOwnerless.client, null);
      assert.equal(resOwnerless.accessDeniedByTenant, true);
      assert.equal(getCachedClientById(compA, 'u_ownerless_1', { allowStale: true }), null);

      const resConflict = await fetchClientById({
        complexId: compA,
        clientId: 'u_legacy_conflict',
        adapter: queryAdapter,
      });
      assert.equal(resConflict.found, false);
      assert.equal(resConflict.accessDeniedByTenant, true);

      const resLegacyA = await fetchClientById({
        complexId: compA,
        clientId: 'u_legacy_a',
        adapter: queryAdapter,
      });
      assert.equal(resLegacyA.found, true);
      assert.equal(resLegacyA.client?.name, 'Legacy A');

      // QueryPageStore también bloquea ingreso de docs sin origen demostrable
      assert.throws(
        () =>
          sharedQueryPageStore.setCompleteResult({
            descriptor: {
              complexId: compA,
              collection: 'clients',
              namespace: CLIENT_QUERY_NAMESPACES.FULL_COMPLEX,
              filters: { includeHidden: false },
              sort: [],
            },
            docs: [ownerlessDoc],
            completeness: 'complete',
            coverage: { kind: 'full_collection' },
            hasMore: false,
            nextCursor: null,
          }),
        (err: unknown) => err instanceof DataStoreError && err.code === 'cross-complex-contamination'
      );

      // C. Reactivación, guardado, ocultamiento y flujos financieros rechazan docs sin complexId
      assert.equal(
        buildUserReactivationPatch(ownerlessDoc, compA, {
          arrayUnion: (...els) => ({ __op: 'arrayUnion', els }),
          arrayRemove: (...els) => ({ __op: 'arrayRemove', els }),
        }),
        null
      );

      const env = createInMemoryFirestoreHarness([
        { collection: 'complejos', id: compA, data: { id: compA, timeZone: 'America/Argentina/Buenos_Aires' } },
        { collection: 'users', id: 'u_ownerless_1', data: ownerlessDoc },
        { collection: 'users', id: 'u_foreign_b', data: foreignWithAssoc },
        {
          collection: 'operations',
          id: 'op_ownerless',
          data: {
            id: 'op_ownerless',
            complexId: compA,
            operationType: 'pos_sale',
            userId: 'u_ownerless_1',
            clientId: 'u_ownerless_1',
            contractualAmount: 1500,
            totalCollected: 0,
            totalRefunded: 0,
            amountPending: 1500,
            currentAccountAssigned: true,
            currentAccountDebtAmount: 1500,
            paymentStatus: 'unpaid',
          },
        },
      ]);
      const fsSync = loadFirestoreSyncWithMocks(env.firestoreMocks, 'uid_admin');

      await assert.rejects(
        () =>
          fsSync.saveClientInFirestore(compA, {
            id: 'u_ownerless_1',
            name: 'Intento Apropiación',
            phone: '1155550001',
          }),
        (err: any) => err instanceof ClientQueryError || /Acceso denegado/i.test(String(err?.message))
      );
      assert.equal(env.store.get('users/u_ownerless_1')?.complexId, undefined);
      assert.equal(env.store.get('users/u_ownerless_1')?.name, 'Sin Complejo');

      await assert.rejects(
        () =>
          fsSync.saveClientInFirestore(compA, {
            id: 'u_foreign_b',
            name: 'Intento Ajeno',
            phone: '1155550004',
          }),
        (err: any) => err instanceof ClientQueryError || /Acceso denegado/i.test(String(err?.message))
      );
      assert.equal(env.store.get('users/u_foreign_b')?.complexId, compB);

      await assert.rejects(
        () => fsSync.deleteClientInFirestore('u_ownerless_1', compA),
        (err: any) => err instanceof ClientQueryError || /Acceso denegado/i.test(String(err?.message))
      );
      await assert.rejects(
        () => fsSync.deleteClientInFirestore('u_foreign_b', compA),
        (err: any) => err instanceof ClientQueryError || /Acceso denegado/i.test(String(err?.message))
      );

      await assert.rejects(
        () =>
          fsSync.registerHistoricalDebtPayment({
            complexId: compA,
            userId: 'u_ownerless_1',
            amount: 500,
            paymentMethod: 'cash',
            operatorId: 'uid_admin',
            idempotencyKey: 'hist_pay_ownerless',
          }),
        /Acceso denegado/i
      );
      assert.equal(env.store.get('users/u_ownerless_1')?.debt, 1500);

      await assert.rejects(
        () =>
          fsSync.registerOperationPayment({
            complexId: compA,
            operationId: 'op_ownerless',
            amount: 500,
            paymentMethod: 'cash',
            operatorId: 'uid_admin',
            idempotencyKey: 'op_pay_ownerless',
          }),
        /Acceso denegado/i
      );
      // Ni la deuda del documento sin pertenencia ni la operación deben modificarse parcialmente
      assert.equal(env.store.get('users/u_ownerless_1')?.debt, 1500);
      assert.equal(env.store.get('operations/op_ownerless')?.currentAccountDebtAmount, 1500);

      await fsSync.syncUserMetricsWithBookings('u_ownerless_1', '1155550001');
      assert.equal(env.store.get('users/u_ownerless_1')?.totalBookings, undefined);

      // D. findMatchingLocalUser y buildCrmActivityIndex rechazan fichas sin complexId y fichas ajenas aunque tengan associatedComplexIds/hiddenForComplexIds
      assert.equal(
        findMatchingLocalUser([ownerlessDoc as any], { id: 'u_ownerless_1', phone: '1155550001' }, compA),
        null
      );
      assert.equal(
        findMatchingLocalUser(
          [ownerlessDoc as any],
          { id: 'u_ownerless_1', phone: '1155550001' },
          compA,
          { includeHidden: true }
        ),
        null
      );
      assert.equal(
        findMatchingLocalUser(
          [foreignWithAssoc as any],
          { id: 'u_foreign_b', phone: '1155550004' },
          compA,
          { includeHidden: true }
        ),
        null
      );
      assert.equal(
        findMatchingLocalUser([legacyConflict as any], { phone: '1155550003' }, compA),
        null
      );
      assert.equal(
        findMatchingLocalUser([legacyExplicitA as any], { phone: '1155550002' }, compA)?.id,
        'u_legacy_a'
      );

      const crmRes = buildCrmActivityIndex(
        [ownerlessDoc as any, foreignWithAssoc as any, legacyExplicitA as any],
        [
          {
            id: 'bk_crm_iso',
            complexId: compA,
            date: '2026-08-15',
            startTime: '19:00',
            userId: 'u_ownerless_1',
            userName: 'Reserva Sin Ficha Propia',
            userPhone: '1155550001',
            players: [],
          } as any,
        ],
        compA
      );
      assert.equal(
        crmRes.crmUsers.some((u) => String(u.id) === 'u_ownerless_1' || String(u.id) === 'u_foreign_b'),
        false,
        'CRM no debe exponer ni vincular fichas sin pertenencia demostrable o de otra sede'
      );
      assert.equal(
        crmRes.crmUsers.some((u) => String(u.id) === 'u_legacy_a'),
        true
      );
      assert.equal(
        crmRes.crmUsers.some((u) => String(u.id).startsWith('derived_')),
        true,
        'El participante sin ficha local válida en la sede debe quedar como derivado aislado de la sede'
      );
    }
  );
});
