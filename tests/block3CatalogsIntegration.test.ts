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
import * as catalogsNs from '../src/lib/catalogs';
import {
  DataStoreError,
  getSessionGeneration,
  resetClientSessionState,
  resetSharedDataStoresForTests,
  sharedEntityStore,
  sharedQueryPageStore,
  syncAuthenticatedSessionUid,
} from '../src/shared/data';
import { resetBookingsQueryStateForTests } from '../src/lib/bookings';
import { resetFinanceQueryStateForTests } from '../src/lib/financeQueries';
import { resetClientsQueryStateForTests } from '../src/lib/clients';
import {
  CatalogQueryError,
  DEFAULT_EXPENSE_RUBROS,
  createCatalogSubscriptionHub,
  fetchCommercialProducts,
  fetchComplexDoc,
  fetchExpenseCategories,
  fetchExpenseEntities,
  fetchExpenseItems,
  fetchProductById,
  getCachedCommercialProducts,
  getCachedExpenseCategories,
  getCachedExpenseEntities,
  getCachedExpenseItems,
  getCachedProductById,
  getCatalogsCacheStats,
  invalidateCatalogCache,
  isCategoriesScopeCompleteInMemory,
  isProductsScopeCompleteInMemory,
  resetCatalogsQueryStateForTests,
  resolveComplexTimeZoneWithCache,
  type CatalogQueryAdapter,
  type CatalogRawRecord,
  type CatalogSubscriptionAdapter,
} from '../src/lib/catalogs';

const ROOT_DIR = path.resolve(import.meta.dirname, '..');
const FIRESTORE_SYNC_PATH = path.join(ROOT_DIR, 'src', 'lib', 'firestoreSync.ts');
const MEMBERS_MODAL_PATH = path.join(ROOT_DIR, 'src', 'components', 'MembersModal.tsx');
const FINANCE_CHART_HOOK_PATH = path.join(
  ROOT_DIR,
  'src',
  'modules',
  'finance',
  'hooks',
  'useFinanceChartData.ts'
);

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
  const getDocOverrides = new Map<string, () => Promise<any>>();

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

  const emitMatchingSnapshotsForCollection = (colName: string) => {
    for (const rec of snapshots) {
      if (rec.unsubscribed) continue;
      if (rec.target?.path && rec.target.path.startsWith(`${colName}/`)) {
        const id = rec.target.id;
        rec.onNext(makeSnap(colName, id, store.get(rec.target.path)));
      } else if (rec.target?.collection === colName) {
        const matched: Array<{ id: string; data: Record<string, any> }> = [];
        for (const [fullPath, data] of store.entries()) {
          if (!fullPath.startsWith(`${colName}/`)) continue;
          const docId = fullPath.slice(colName.length + 1);
          if (docId.includes('/')) continue;
          const ok = (rec.target.wheres || []).every((w: any) => evalWhere(data, docId, w));
          if (ok) matched.push({ id: docId, data: clone(data) });
        }
        rec.onNext(makeQuerySnap(colName, matched));
      }
    }
  };

  const firestoreMocks: Record<string, any> = {
    collection: (_db: any, ...segs: string[]) => ({
      path: segs.join('/'),
      __collection: segs.join('/'),
    }),
    doc: (_db: any, ...segs: string[]) => {
      if (segs.length === 0 && (_db?.__collection || _db?.path)) {
        const col = _db.__collection || _db.path;
        const id = `cat_auto_${String(autoSeq++).padStart(4, '0')}`;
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
      const override = getDocOverrides.get(ref.path);
      if (override) {
        return override();
      }
      const col = ref.__collection || ref.path.split('/').slice(0, -1).join('/');
      reads.push({ op: 'getDoc', pathOrCol: ref.path });
      return makeSnap(col, ref.id, store.get(ref.path));
    },
    getDocs: async (qSpec: any) => executeQuery(qSpec),
    addDoc: async (colRef: any, payload: any) => {
      const col = colRef.__collection || colRef.path;
      const id = `cat_add_${String(autoSeq++).padStart(4, '0')}`;
      const fullPath = `${col}/${id}`;
      writes.push({ op: 'addDoc', path: fullPath, payload: clone(payload) });
      store.set(fullPath, applyFieldOps(undefined, payload));
      return { path: fullPath, id, __collection: col };
    },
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
      const staged: Array<{ type: 'set' | 'update' | 'delete'; ref: any; payload?: any; options?: any }> = [];
      const tx = {
        get: async (ref: any) => {
          const col = ref.__collection || ref.path.split('/').slice(0, -1).join('/');
          reads.push({ op: 'getDoc', pathOrCol: ref.path });
          return makeSnap(col, ref.id, store.get(ref.path));
        },
        set: (ref: any, payload: any, options?: any) => staged.push({ type: 'set', ref, payload, options }),
        update: (ref: any, payload: any) => staged.push({ type: 'update', ref, payload }),
        delete: (ref: any) => staged.push({ type: 'delete', ref }),
      };
      const result = await cb(tx);
      for (const item of staged) {
        writes.push({ op: `tx_${item.type}`, path: item.ref.path, payload: clone(item.payload) });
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
    onSnapshot: (target: any, onNext: (snap: any) => void, onError?: (err: any) => void) => {
      const rec: SnapshotRecord = { target, onNext, onError, unsubscribed: false };
      snapshots.push(rec);
      if (target?.path && !target.collection) {
        const col = target.__collection || target.path.split('/').slice(0, -1).join('/');
        onNext(makeSnap(col, target.id, store.get(target.path)));
      } else if (target?.collection) {
        const col = String(target.collection);
        const matched: Array<{ id: string; data: Record<string, any> }> = [];
        for (const [fullPath, data] of store.entries()) {
          if (!fullPath.startsWith(`${col}/`)) continue;
          const docId = fullPath.slice(col.length + 1);
          if (docId.includes('/')) continue;
          const ok = (target.wheres || []).every((w: any) => evalWhere(data, docId, w));
          if (ok) matched.push({ id: docId, data: clone(data) });
        }
        onNext(makeQuerySnap(col, matched));
      }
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
    reads,
    writes,
    snapshots,
    getDocOverrides,
    makeSnap,
    makeQuerySnap,
    emitMatchingSnapshotsForCollection,
    firestoreMocks,
  };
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
        auth: { currentUser: currentUid ? { uid: currentUid } : null },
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
    if (specifier === './catalogs') return catalogsNs;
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

function resetAllForTest(uid = 'uid_catalogs_test') {
  resetCatalogsQueryStateForTests();
  resetClientsQueryStateForTests();
  resetBookingsQueryStateForTests();
  resetFinanceQueryStateForTests();
  resetSharedDataStoresForTests();
  syncAuthenticatedSessionUid(uid);
}

test('BLOQUE 3.2 — Integración y consolidación de catálogos en infraestructura compartida', async (t) => {
  await t.test(
    '1. Consolidación de /products: un único onSnapshot comparte y separa productos comerciales y conceptos de egreso',
    async () => {
      resetAllForTest();
      const harness = createInMemoryFirestoreHarness([
        {
          collection: 'products',
          id: 'prod_agua',
          data: {
            complexId: 'comp_a',
            name: 'Agua Mineral',
            category: 'Bebidas',
            price: 1500,
            stock: 12,
            status: 'activo',
          },
        },
        {
          collection: 'products',
          id: 'exp_luz',
          data: {
            complexId: 'comp_a',
            catalogType: 'expense',
            name: 'Factura de Luz',
            category: 'Servicios',
            categoryId: 'cat_serv',
            price: 45000,
            status: 'activo',
          },
        },
        {
          collection: 'products',
          id: 'prod_other_complex',
          data: {
            complexId: 'comp_b',
            name: 'Pelota Ajena',
            price: 9000,
            stock: 4,
            status: 'activo',
          },
        },
      ]);
      const fsSync = loadFirestoreSyncWithMocks(harness.firestoreMocks);

      let latestProducts: any[] = [];
      let latestExpenseItems: any[] = [];

      const unsubProd = fsSync.subscribeToProducts('comp_a', (list) => {
        latestProducts = list;
      });
      const unsubExp = fsSync.subscribeToExpenseItems('comp_a', (list) => {
        latestExpenseItems = list;
      });

      const activeProductListeners = harness.snapshots.filter(
        (s) => !s.unsubscribed && s.target?.collection === 'products'
      );
      assert.equal(
        activeProductListeners.length,
        1,
        'subscribeToProducts + subscribeToExpenseItems deben compartir UN SOLO onSnapshot sobre /products'
      );
      assert.equal(latestProducts.length, 1);
      assert.equal(latestProducts[0].id, 'prod_agua');
      assert.equal(latestExpenseItems.length, 1);
      assert.equal(latestExpenseItems[0].id, 'exp_luz');

      // El stream activo marca ambos scopes completos en memoria -> consultas bajo demanda cuestan 0 lecturas
      const readsBefore = harness.reads.length;
      const fetchedComm = await fsSync.fetchCommercialProducts({ complexId: 'comp_a' });
      const fetchedExp = await fsSync.fetchExpenseItems({ complexId: 'comp_a' });
      const fetchedOne = await fsSync.fetchProductById({ complexId: 'comp_a', productId: 'prod_agua' });
      assert.equal(fetchedComm.fromCache, true);
      assert.equal(fetchedComm.docsRead, 0);
      assert.equal(fetchedExp.fromCache, true);
      assert.equal(fetchedExp.docsRead, 0);
      assert.equal(fetchedOne.fromCache, true);
      assert.equal(fetchedOne.found, true);
      assert.equal(harness.reads.length, readsBefore);

      // Si desuscribe solo productos, el canal compartido sigue vivo para expenseItems
      unsubProd();
      assert.equal(
        harness.snapshots.filter((s) => !s.unsubscribed && s.target?.collection === 'products').length,
        1
      );

      // Al desuscribir el último consumidor, se cierra el listener upstream
      unsubExp();
      assert.equal(
        harness.snapshots.filter((s) => !s.unsubscribed && s.target?.collection === 'products').length,
        0
      );

      fsSync.clearFirestoreSyncSessionState();
    }
  );

  await t.test(
    '2. Consolidación de /complejos/{id}: 1 solo listener alimenta complejos, canchas, perfil, categorías y timezone/MembersModal',
    async () => {
      resetAllForTest();
      const harness = createInMemoryFirestoreHarness([
        {
          collection: 'complejos',
          id: 'comp_a',
          data: {
            name: 'Complejo Norte',
            company: 'Norte SA',
            timeZone: 'America/Argentina/Cordoba',
            courts: [
              { id: 'c1', name: 'Cancha 1', sport: 'fútbol 5', price: 20000, status: 'activa' },
            ],
            inventoryCategories: ['Bebidas', 'Kiosco'],
            memberInviteEnabled: true,
            memberInviteToken: 'tok_abc',
          },
        },
      ]);
      const fsSync = loadFirestoreSyncWithMocks(harness.firestoreMocks);

      let docSnap: any = null;
      let courtsList: any[] = [];
      let venueProfile: any = null;
      let invCats: string[] = [];

      const u1 = fsSync.subscribeToComplejoDoc('comp_a', (s) => {
        docSnap = s;
      });
      const u2 = fsSync.subscribeToCourts('comp_a', (c) => {
        courtsList = c;
      });
      const u3 = fsSync.subscribeToVenueProfile('comp_a', (p) => {
        venueProfile = p;
      });
      const u4 = fsSync.subscribeToInventoryCategories('comp_a', (cats) => {
        invCats = cats;
      });

      const activeCompListeners = harness.snapshots.filter(
        (s) => !s.unsubscribed && s.target?.path === 'complejos/comp_a'
      );
      assert.equal(
        activeCompListeners.length,
        1,
        'Todos los suscriptores del complejo deben compartir un único listener sobre complejos/comp_a'
      );
      assert.equal(docSnap?.exists, true);
      assert.equal(courtsList.length, 1);
      assert.equal(venueProfile?.name, 'Complejo Norte');
      assert.deepEqual(invCats, ['Bebidas', 'Kiosco']);
      assert.equal(fsSync.getCachedVenueProfile('comp_a')?.name, 'Complejo Norte');

      // resolveComplexTimeZoneWithCache y fetchComplexDoc deben resolver desde EntityStore con 0 lecturas
      const readsBefore = harness.reads.length;
      const tz = await resolveComplexTimeZoneWithCache('comp_a');
      const docFromFsSync = await fsSync.fetchComplexDoc({ complexId: 'comp_a' });
      assert.equal(tz, 'America/Argentina/Cordoba');
      assert.equal(docFromFsSync.fromCache, true);
      assert.equal(docFromFsSync.docsRead, 0);
      assert.equal(harness.reads.length, readsBefore);

      // Mutaciones de complejo / cancha / inventario actualizan caché compartida inmediatamente
      await fsSync.saveCourtInFirestore('comp_a', {
        id: 'c2',
        name: 'Cancha 2',
        sport: 'pádel',
        price: 25000,
      });
      await fsSync.saveInventoryCategories('comp_a', ['Bebidas', 'Kiosco', 'Paletas']);
      const cachedProfileAfter = fsSync.getCachedVenueProfile('comp_a');
      assert.equal(cachedProfileAfter?.courts.length, 2);

      await fsSync.deleteCourtInFirestore('c2', 'comp_a');
      assert.equal(fsSync.getCachedVenueProfile('comp_a')?.courts.length, 1);

      u1();
      u2();
      u3();
      assert.equal(
        harness.snapshots.filter((s) => !s.unsubscribed && s.target?.path === 'complejos/comp_a').length,
        1
      );
      u4();
      assert.equal(
        harness.snapshots.filter((s) => !s.unsubscribed && s.target?.path === 'complejos/comp_a').length,
        0
      );

      // Verificar estáticamente que MembersModal y useFinanceChartData consumen la capa consolidada
      const membersSrc = fs.readFileSync(MEMBERS_MODAL_PATH, 'utf8');
      assert.match(membersSrc, /subscribeToComplejoDoc\s*\(/);
      assert.doesNotMatch(membersSrc, /onSnapshot\s*\(\s*doc\s*\(\s*db\s*,\s*['"]complejos['"]/);

      const financeChartSrc = fs.readFileSync(FINANCE_CHART_HOOK_PATH, 'utf8');
      assert.match(financeChartSrc, /resolveComplexTimeZoneWithCache\s*\(/);
      assert.doesNotMatch(
        financeChartSrc,
        /getDoc\s*\(\s*doc\s*\(\s*db\s*,\s*COMPLEJOS_COLLECTION\s*,\s*complexId\s*\)\s*\)/
      );

      fsSync.clearFirestoreSyncSessionState();
    }
  );

  await t.test(
    '3. /categories filtrado por catalogType (expense vs entity), cache-first en entidades y siembra segura de rubros',
    async () => {
      resetAllForTest();
      const harness = createInMemoryFirestoreHarness([
        {
          collection: 'categories',
          id: 'ent_zeta',
          data: {
            complexId: 'comp_a',
            catalogType: 'entity',
            name: 'Zeta Distribuidora',
            type: 'proveedor',
            taxId: '30-11111111-9',
            status: 'activo',
          },
        },
        {
          collection: 'categories',
          id: 'ent_alfa',
          data: {
            complexId: 'comp_a',
            catalogType: 'entity',
            name: 'Alfa Bebidas',
            type: 'proveedor',
            taxId: '30-22222222-3',
            status: 'activo',
          },
        },
        {
          collection: 'categories',
          id: 'cat_exp_1',
          data: {
            complexId: 'comp_a',
            catalogType: 'expense',
            name: 'Limpieza',
            status: 'activo',
          },
        },
      ]);
      const fsSync = loadFirestoreSyncWithMocks(harness.firestoreMocks);

      let latestEntities: any[] = [];
      let latestExpenseCats: any[] = [];

      const unsubEnt = fsSync.subscribeToExpenseEntities('comp_a', (list) => {
        latestEntities = list;
      });
      const unsubExpCat = fsSync.subscribeToExpenseCategories('comp_a', (list) => {
        latestExpenseCats = list;
      });

      const entitySnap = harness.snapshots.find(
        (s) =>
          s.target?.collection === 'categories' &&
          s.target?.wheres?.some((w: any) => w.field === 'catalogType' && w.value === 'entity')
      );
      const expenseSnap = harness.snapshots.find(
        (s) =>
          s.target?.collection === 'categories' &&
          s.target?.wheres?.some((w: any) => w.field === 'catalogType' && w.value === 'expense')
      );
      assert.ok(entitySnap, 'subscribeToExpenseEntities debe filtrar explícitamente por catalogType == entity');
      assert.ok(expenseSnap, 'subscribeToExpenseCategories debe filtrar explícitamente por catalogType == expense');
      assert.equal(latestEntities.length, 2);
      assert.equal(latestEntities[0].name, 'Alfa Bebidas');
      assert.equal(latestEntities[1].name, 'Zeta Distribuidora');
      assert.equal(latestExpenseCats.length, 1);
      assert.equal(latestExpenseCats[0].id, 'cat_exp_1');

      // Validación de duplicado en saveExpenseEntityInFirestore reutiliza caché en memoria (0 getDocs adicionales)
      const readsBeforeDup = harness.reads.length;
      await assert.rejects(
        () =>
          fsSync.saveExpenseEntityInFirestore('comp_a', {
            name: 'alfa bebidas',
            type: 'Empresa',
          }),
        /Ya existe una entidad registrada/i
      );
      assert.equal(
        harness.reads.length,
        readsBeforeDup,
        'La validación de entidad duplicada debe usar getCachedExpenseEntities sin leer Firestore'
      );

      unsubEnt();
      unsubExpCat();

      // Prueba de siembra segura de rubros:
      // (A) Error de permisos / red en complex_counters NO debe disparar escritura ciega de rubros
      resetAllForTest();
      const errHarness = createInMemoryFirestoreHarness([]);
      errHarness.getDocOverrides.set('complex_counters/comp_err', async () => {
        const e: any = new Error('Missing or insufficient permissions.');
        e.code = 'permission-denied';
        throw e;
      });
      const fsErr = loadFirestoreSyncWithMocks(errHarness.firestoreMocks);
      let emittedOnError: any[] = [];
      const uErr = fsErr.subscribeToExpenseCategories('comp_err', (cats) => {
        emittedOnError = cats;
      });
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(emittedOnError.length, 0);
      assert.equal(
        errHarness.writes.length,
        0,
        'Ante permission-denied en complex_counters no debe sembrarse DEFAULT_EXPENSE_RUBROS a ciegas'
      );
      uErr();
      fsErr.clearFirestoreSyncSessionState();

      // (B) Complejo virgen con counter ausente siembra DEFAULT_EXPENSE_RUBROS una sola vez e idempotente
      resetAllForTest('uid_seed_1');
      const freshHarness = createInMemoryFirestoreHarness([]);
      const fsFresh = loadFirestoreSyncWithMocks(freshHarness.firestoreMocks, 'uid_seed_1');
      let seededCats: any[] = [];
      const uSeed1 = fsFresh.subscribeToExpenseCategories('comp_virgin', (cats) => {
        seededCats = cats;
      });
      await new Promise((r) => setTimeout(r, 25));
      assert.equal(seededCats.length, DEFAULT_EXPENSE_RUBROS.length);
      const writesAfterFirstSeed = freshHarness.writes.length;
      assert.ok(writesAfterFirstSeed >= DEFAULT_EXPENSE_RUBROS.length);

      uSeed1();
      // Re-suscribir en el mismo complejo no vuelve a escribir
      const uSeed2 = fsFresh.subscribeToExpenseCategories('comp_virgin', () => {});
      await new Promise((r) => setTimeout(r, 15));
      assert.equal(freshHarness.writes.length, writesAfterFirstSeed);
      uSeed2();
      fsFresh.clearFirestoreSyncSessionState();
    }
  );

  await t.test(
    '4. Aislamiento multi-tenant estricto en EntityStore, consultas puntuales y mutaciones',
    async () => {
      resetAllForTest();

      // EntityStore rechaza complejos cruzados, products/categories sin complexId o de otro complejo
      assert.throws(
        () =>
          sharedEntityStore.upsertEntity({
            complexId: 'comp_a',
            collection: 'complejos',
            documentId: 'comp_b',
            data: { id: 'comp_b', name: 'Otro' },
            provenance: 'point_lookup',
            fidelity: 'raw',
          }),
        (err: unknown) => err instanceof DataStoreError && err.code === 'cross-complex-contamination'
      );

      assert.throws(
        () =>
          sharedEntityStore.upsertEntity({
            complexId: 'comp_a',
            collection: 'products',
            documentId: 'prod_orphan',
            data: { id: 'prod_orphan', name: 'Sin complejo' },
            provenance: 'point_lookup',
            fidelity: 'raw',
          }),
        (err: unknown) => err instanceof DataStoreError && err.code === 'cross-complex-contamination'
      );

      assert.throws(
        () =>
          sharedEntityStore.upsertEntity({
            complexId: 'comp_a',
            collection: 'categories',
            documentId: 'cat_b',
            data: { id: 'cat_b', complexId: 'comp_b', catalogType: 'expense', name: 'Ajena' },
            provenance: 'point_lookup',
            fidelity: 'raw',
          }),
        (err: unknown) => err instanceof DataStoreError && err.code === 'cross-complex-contamination'
      );

      const harness = createInMemoryFirestoreHarness([
        {
          collection: 'products',
          id: 'prod_of_b',
          data: {
            complexId: 'comp_b',
            name: 'Producto B',
            price: 5000,
            stock: 8,
            status: 'activo',
          },
        },
        {
          collection: 'categories',
          id: 'cat_of_b',
          data: {
            complexId: 'comp_b',
            catalogType: 'expense',
            name: 'Rubro B',
            status: 'activo',
          },
        },
        {
          collection: 'categories',
          id: 'ent_of_b',
          data: {
            complexId: 'comp_b',
            catalogType: 'entity',
            name: 'Proveedor B',
            type: 'proveedor',
            status: 'activo',
          },
        },
      ]);
      const fsSync = loadFirestoreSyncWithMocks(harness.firestoreMocks);

      // fetchProductById bloquea acceso cruzado y NO guarda en caché de comp_a
      const crossLookup = await fsSync.fetchProductById({
        complexId: 'comp_a',
        productId: 'prod_of_b',
      });
      assert.equal(crossLookup.found, false);
      assert.equal(crossLookup.accessDeniedByTenant, true);
      assert.equal(getCachedProductById('comp_a', 'prod_of_b', { allowStale: true }), null);

      // Todas las mutaciones sobre IDs de comp_b ejecutadas bajo comp_a deben fallar sin escribir en Firestore
      const writesBefore = harness.writes.length;

      await assert.rejects(
        () =>
          fsSync.saveProductInFirestore('comp_a', {
            id: 'prod_of_b',
            name: 'Hackeado',
            categoryId: 'Bebidas',
            salePrice: 10,
          }),
        (err: unknown) => err instanceof CatalogQueryError && err.code === 'cross-complex-blocked'
      );

      await assert.rejects(
        () =>
          fsSync.adjustProductStockInFirestore({
            complexId: 'comp_a',
            productId: 'prod_of_b',
            delta: 5,
            type: 'restock',
            typeLabel: 'Reposición',
          }),
        (err: unknown) => err instanceof CatalogQueryError && err.code === 'cross-complex-blocked'
      );

      await assert.rejects(
        () => fsSync.deleteProductInFirestore('prod_of_b', 'comp_a'),
        (err: unknown) => err instanceof CatalogQueryError && err.code === 'cross-complex-blocked'
      );

      await assert.rejects(
        () =>
          fsSync.saveExpenseCategoryInFirestore('comp_a', {
            id: 'cat_of_b',
            name: 'Hack Rubro',
          }),
        (err: unknown) => err instanceof CatalogQueryError && err.code === 'cross-complex-blocked'
      );

      await assert.rejects(
        () => fsSync.deleteExpenseCategoryInFirestore('cat_of_b', 'comp_a', true),
        (err: unknown) => err instanceof CatalogQueryError && err.code === 'cross-complex-blocked'
      );

      await assert.rejects(
        () =>
          fsSync.saveExpenseItemInFirestore('comp_a', {
            id: 'prod_of_b',
            name: 'Hack Item',
            categoryId: 'cat_1',
            price: 1,
          }),
        (err: unknown) => err instanceof CatalogQueryError && err.code === 'cross-complex-blocked'
      );

      await assert.rejects(
        () =>
          fsSync.saveExpenseEntityInFirestore('comp_a', {
            id: 'ent_of_b',
            name: 'Hack Entidad',
            type: 'Empresa',
          }),
        (err: unknown) => err instanceof CatalogQueryError && err.code === 'cross-complex-blocked'
      );

      await assert.rejects(
        () => fsSync.toggleExpenseCategoryStatus('cat_of_b', 'inactivo', 'comp_a'),
        (err: unknown) => err instanceof CatalogQueryError && err.code === 'cross-complex-blocked'
      );

      await assert.rejects(
        () => fsSync.toggleExpenseEntityStatus('ent_of_b', 'activo', 'comp_a'),
        (err: unknown) => err instanceof CatalogQueryError && err.code === 'cross-complex-blocked'
      );

      await assert.rejects(() =>
        fsSync.registerMerchandisePurchaseInFirestore({
          complexId: 'comp_a',
          productId: 'prod_of_b',
          quantity: 2,
          unitCost: 100,
          purchasePlace: 'Proveedor X',
          payments: [{ amount: 200, paymentMethod: 'cash' }],
          operatorId: 'op_1',
        })
      );

      await assert.rejects(() =>
        fsSync.createOperationWithInitialPayment({
          complexId: 'comp_a',
          operationType: 'pos_sale',
          contractualAmount: 5000,
          items: [{ productId: 'prod_of_b', name: 'Producto B', quantity: 1, unitPrice: 5000, subtotal: 5000 }],
          operatorId: 'op_1',
          initialPayment: { amount: 5000, paymentMethod: 'cash', idempotencyKey: 'idem_cross_sale_1' },
        })
      );

      assert.equal(harness.writes.length, writesBefore, 'Ningún ataque cross-complex debe escribir en Firestore');
      fsSync.clearFirestoreSyncSessionState();
    }
  );

  await t.test(
    '5. Deduplicación InFlightCoordinator, AbortSignal por caller y aislamiento de sesión/respuestas tardías',
    async () => {
      resetAllForTest('uid_A');

      let releaseRemote!: (rows: CatalogRawRecord[]) => void;
      let remoteCalls = 0;

      const delayedAdapter: CatalogQueryAdapter = {
        async fetchComplejoDoc() {
          remoteCalls += 1;
          return { id: 'comp_a', name: 'Complejo A', timeZone: 'America/Argentina/Buenos_Aires' };
        },
        async queryProductsByComplex() {
          remoteCalls += 1;
          return new Promise<CatalogRawRecord[]>((resolve) => {
            releaseRemote = resolve;
          });
        },
        async fetchProductById() {
          return null;
        },
        async queryCategoriesByType() {
          return [];
        },
        async fetchCategoryById() {
          return null;
        },
      };

      const ac1 = new AbortController();
      const ac2 = new AbortController();
      const p1 = fetchCommercialProducts({ complexId: 'comp_a', signal: ac1.signal, adapter: delayedAdapter });
      const p2 = fetchCommercialProducts({ complexId: 'comp_a', signal: ac2.signal, adapter: delayedAdapter });
      const p3 = fetchExpenseItems({ complexId: 'comp_a', adapter: delayedAdapter });

      assert.equal(remoteCalls, 1, 'Concurrencia entre productos comerciales e items debe deduplicarse a 1 lectura');

      // Abortar únicamente al caller 1 no cancela al resto
      ac1.abort();
      await assert.rejects(p1, (err: any) => err?.name === 'AbortError' || err?.code === 'query-aborted');

      releaseRemote([
        { id: 'p1', complexId: 'comp_a', name: 'Gatorade', price: 2000, stock: 5, status: 'activo' },
        { id: 'e1', complexId: 'comp_a', catalogType: 'expense', name: 'Gas', price: 30000, status: 'activo' },
      ]);

      const [r2, r3] = await Promise.all([p2, p3]);
      assert.equal(r2.products.length, 1);
      assert.equal(r3.products.length, 1);

      // Ahora verificar respuesta tardía tras cambio de sesión (generation change)
      let resolveLateComplejo!: (doc: CatalogRawRecord | null) => void;
      const lateAdapter: CatalogQueryAdapter = {
        ...delayedAdapter,
        async fetchComplejoDoc() {
          return new Promise<CatalogRawRecord | null>((resolve) => {
            resolveLateComplejo = resolve;
          });
        },
      };

      invalidateCatalogCache('comp_a', { collections: ['complejos'] });
      const genBefore = getSessionGeneration();
      const latePromise = fetchComplexDoc({ complexId: 'comp_a', adapter: lateAdapter });

      // Cambiar UID -> resetClientSessionState limpia stores e invalida generación
      syncAuthenticatedSessionUid('uid_B');
      assert.ok(getSessionGeneration() > genBefore);

      // La promesa en vuelo recibe abort/reset o su respuesta tardía NO contamina la sesión B
      resolveLateComplejo({ id: 'comp_a', name: 'Complejo Viejo' });
      try {
        await latePromise;
      } catch {}

      assert.equal(getCachedCommercialProducts('comp_a').length, 0);
      assert.equal(getCachedExpenseItems('comp_a').length, 0);
      assert.equal(getCachedExpenseCategories('comp_a').length, 0);
      assert.equal(getCachedExpenseEntities('comp_a').length, 0);
      assert.equal(sharedEntityStore.getEntity('comp_a', 'complejos', 'comp_a', { allowStale: true }), null);
      assert.equal(isProductsScopeCompleteInMemory('comp_a', 'sale'), false);
      assert.equal(isCategoriesScopeCompleteInMemory('comp_a', 'expense'), false);
      assert.ok(getCatalogsCacheStats().entityStoreCount === 0);

      resetClientSessionState();
    }
  );

  await t.test(
    '6. Coherencia de stock (compra -> venta POS -> anulación -> borrado definitivo) y cascada de rubros',
    async () => {
      resetAllForTest();
      const harness = createInMemoryFirestoreHarness([
        {
          collection: 'complejos',
          id: 'comp_a',
          data: { name: 'Complejo A', timeZone: 'America/Argentina/Buenos_Aires' },
        },
        {
          collection: 'products',
          id: 'prod_coca',
          data: {
            complexId: 'comp_a',
            name: 'Coca Cola',
            category: 'Bebidas',
            price: 2500,
            purchasePrice: 1200,
            stock: 5,
            batches: [{ id: 'b_init', quantity: 5, unitCost: 1200, date: '2026-01-01' }],
            status: 'activo',
          },
        },
        {
          collection: 'categories',
          id: 'rubro_serv',
          data: {
            complexId: 'comp_a',
            catalogType: 'expense',
            name: 'Servicios',
            status: 'activo',
          },
        },
        {
          collection: 'products',
          id: 'item_agua',
          data: {
            complexId: 'comp_a',
            catalogType: 'expense',
            name: 'Agua Corriente',
            categoryId: 'rubro_serv',
            categoryName: 'Servicios',
            price: 15000,
            status: 'activo',
          },
        },
      ]);
      const fsSync = loadFirestoreSyncWithMocks(harness.firestoreMocks);

      // Precalentar productos e ítems mediante suscripción
      const uProd = fsSync.subscribeToProducts('comp_a', () => {});
      const uItem = fsSync.subscribeToExpenseItems('comp_a', () => {});
      const uCat = fsSync.subscribeToExpenseCategories('comp_a', () => {});
      await new Promise((r) => setTimeout(r, 15));

      // A) Compra de mercadería (+10 => stock 15) sincroniza EntityStore inmediatamente
      const purchaseRes = await fsSync.registerMerchandisePurchaseInFirestore({
        complexId: 'comp_a',
        productId: 'prod_coca',
        quantity: 10,
        unitCost: 1300,
        purchasePlace: 'Mayorista',
        payments: [{ amount: 13000, paymentMethod: 'cash' }],
        operatorId: 'op_1',
      });
      assert.equal(purchaseRes.newStock, 15);
      assert.equal(getCachedCommercialProducts('comp_a')[0].stock, 15);

      // B) Venta POS (-4 => stock 11) sincroniza EntityStore inmediatamente
      const saleRes = await fsSync.createOperationWithInitialPayment({
        complexId: 'comp_a',
        operationType: 'pos_sale',
        contractualAmount: 10000,
        items: [{ productId: 'prod_coca', name: 'Coca Cola', quantity: 4, unitPrice: 2500, subtotal: 10000 }],
        operatorId: 'op_1',
        initialPayment: { amount: 10000, paymentMethod: 'cash', idempotencyKey: 'idem_pos_sale_1' },
      });
      assert.equal(getCachedCommercialProducts('comp_a')[0].stock, 11);

      // C) Cancelación con devolución total (+4 => stock 15) sincroniza EntityStore inmediatamente
      await fsSync.cancelOperationWithSettlement({
        complexId: 'comp_a',
        operationId: saleRes.operationId,
        policy: 'refund_deposit',
        refundPaymentMethod: 'cash',
        operatorId: 'op_1',
        notes: 'Devolución cliente',
      });
      assert.equal(getCachedCommercialProducts('comp_a')[0].stock, 15);

      // D) Otra venta POS (-3 => stock 12) y borrado definitivo (+3 => stock 15)
      const sale2Res = await fsSync.createOperationWithInitialPayment({
        complexId: 'comp_a',
        operationType: 'pos_sale',
        contractualAmount: 7500,
        items: [{ productId: 'prod_coca', name: 'Coca Cola', quantity: 3, unitPrice: 2500, subtotal: 7500 }],
        operatorId: 'op_1',
        initialPayment: { amount: 7500, paymentMethod: 'cash', idempotencyKey: 'idem_pos_sale_2' },
      });
      assert.equal(getCachedCommercialProducts('comp_a')[0].stock, 12);

      await fsSync.permanentlyDeleteFinancialRecordInFirestore({
        complexId: 'comp_a',
        operationId: sale2Res.operationId,
      });
      assert.equal(getCachedCommercialProducts('comp_a')[0].stock, 15);

      // E) Renombre en cascada de rubro de gasto actualiza item_agua tanto en Firestore como en EntityStore
      await fsSync.saveExpenseCategoryInFirestore('comp_a', {
        id: 'rubro_serv',
        name: 'Servicios Públicos',
        oldName: 'Servicios',
      });
      assert.equal(harness.store.get('products/item_agua')?.categoryName, 'Servicios Públicos');
      assert.equal(getCachedExpenseItems('comp_a')[0].categoryName, 'Servicios Públicos');
      assert.equal(getCachedExpenseCategories('comp_a')[0].name, 'Servicios Públicos');

      uProd();
      uItem();
      uCat();
      fsSync.clearFirestoreSyncSessionState();
    }
  );
});
