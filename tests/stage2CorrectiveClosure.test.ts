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
  sharedEntityStore,
  sharedQueryPageStore,
} from '../src/shared/data';
import {
  getCachedBookingsCoveringRange,
  resetBookingsQueryStateForTests,
  upsertBookingInCache,
} from '../src/lib/bookings';
import {
  resetFinanceQueryStateForTests,
  storeRetainedPendingDebts,
  upsertFinanceEntityInCache,
} from '../src/lib/financeQueries';
import { buildCrmActivityIndex } from '../src/lib/crmActivityIndex';
import type { Match, User } from '../src/types';

const ROOT_DIR = path.resolve(import.meta.dirname, '..');
const FIRESTORE_SYNC_PATH = path.join(ROOT_DIR, 'src', 'lib', 'firestoreSync.ts');

interface DocRecord {
  collection: string;
  id: string;
  data: Record<string, any>;
}

type FailureHook = (ctx: {
  op: 'getDoc' | 'getDocs' | 'setDoc' | 'updateDoc' | 'deleteDoc' | 'batchCommit' | 'runTransaction';
  collection?: string;
  docPath?: string;
  wheres?: Array<{ field: string; op: string; value: any }>;
  attempt: number;
}) => Error | null | undefined;

function createInMemoryFirestoreEnv(initialDocs: DocRecord[] = []) {
  const store = new Map<string, Record<string, any>>();
  for (const item of initialDocs) {
    store.set(`${item.collection}/${item.id}`, structuredClone(item.data));
  }

  let failHook: FailureHook | null = null;
  let opAttempts = new Map<string, number>();
  const queryLog: Array<{
    collection: string;
    wheres: Array<{ field: string; op: string; value: any }>;
    orderByFields: Array<{ field: string; dir: string }>;
    limitCount: number | null;
    hasStartAfter: boolean;
  }> = [];
  const writeLog: Array<{ op: string; path: string }> = [];

  const nextAttempt = (key: string) => {
    const n = (opAttempts.get(key) ?? 0) + 1;
    opAttempts.set(key, n);
    return n;
  };

  const maybeFail = (ctx: Omit<Parameters<FailureHook>[0], 'attempt'>) => {
    if (!failHook) return;
    const key = `${ctx.op}:${ctx.collection || ctx.docPath || 'global'}`;
    const attempt = nextAttempt(key);
    const err = failHook({ ...ctx, attempt });
    if (err) throw err;
  };

  const makeSnap = (col: string, id: string, data: Record<string, any> | undefined) => ({
    id,
    ref: { path: `${col}/${id}`, id, __collection: col },
    exists: () => data !== undefined,
    data: () => (data !== undefined ? structuredClone(data) : undefined),
  });

  const executeQuery = (qSpec: any) => {
    const col: string = qSpec.collection;
    const wheres: Array<{ field: string; op: string; value: any }> = qSpec.wheres || [];
    const orderByFields: Array<{ field: string; dir: string }> = qSpec.orderByFields || [];
    const limitCount: number | null = qSpec.limitCount ?? null;
    const cursorId: string | null = qSpec.startAfterCursor?.id ?? null;

    queryLog.push({
      collection: col,
      wheres,
      orderByFields,
      limitCount,
      hasStartAfter: Boolean(cursorId),
    });

    maybeFail({ op: 'getDocs', collection: col, wheres });

    const matched: Array<{ id: string; data: Record<string, any> }> = [];
    const prefix = `${col}/`;
    for (const [fullPath, val] of store.entries()) {
      if (!fullPath.startsWith(prefix)) continue;
      const docId = fullPath.slice(prefix.length);
      if (docId.includes('/')) continue;
      const ok = wheres.every((w) => {
        const fieldVal = w.field === '__name__' ? docId : val[w.field];
        if (w.op === '==') return fieldVal === w.value;
        if (w.op === '>=') return fieldVal >= w.value;
        if (w.op === '<=') return fieldVal <= w.value;
        return true;
      });
      if (ok) {
        matched.push({ id: docId, data: val });
      }
    }

    if (orderByFields.length > 0) {
      matched.sort((a, b) => {
        for (const ord of orderByFields) {
          const av = ord.field === '__name__' ? a.id : a.data[ord.field];
          const bv = ord.field === '__name__' ? b.id : b.data[ord.field];
          if (av === bv) continue;
          const cmp = av < bv ? -1 : 1;
          return ord.dir === 'desc' ? -cmp : cmp;
        }
        return 0;
      });
    }

    let sliced = matched;
    if (cursorId) {
      const idx = matched.findIndex((m) => m.id === cursorId);
      sliced = idx >= 0 ? matched.slice(idx + 1) : matched.filter((m) => m.id > cursorId);
    }
    if (limitCount !== null && limitCount >= 0) {
      sliced = sliced.slice(0, limitCount);
    }

    const docs = sliced.map((m) => makeSnap(col, m.id, m.data));
    return {
      empty: docs.length === 0,
      docs,
      forEach: (cb: (d: any) => void) => docs.forEach(cb),
    };
  };

  let autoIdSeq = 1;

  const applyFieldOps = (current: Record<string, any> | undefined, patch: Record<string, any>) => {
    const base = current ? structuredClone(current) : {};
    for (const [k, v] of Object.entries(patch)) {
      if (v && v.__fieldOp === 'delete') {
        if (k.includes('.')) {
          const [top, nested] = k.split('.');
          if (base[top] && typeof base[top] === 'object') {
            delete base[top][nested];
          }
        } else {
          delete base[k];
        }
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
      } else {
        base[k] = structuredClone(v);
      }
    }
    return base;
  };

  const firestoreMocks = {
    collection: (_db: any, ...segs: string[]) => ({ __collection: segs.join('/'), path: segs.join('/') }),
    doc: (_db: any, ...segs: string[]) => {
      if (segs.length === 1 && (_db?.__collection || _db?.path)) {
        const col = _db.__collection || _db.path;
        const id = segs[0];
        return { path: `${col}/${id}`, id, __collection: col };
      }
      if (segs.length === 0 && (_db?.__collection || _db?.path)) {
        const col = _db.__collection || _db.path;
        const id = `auto_${autoIdSeq++}`;
        return { path: `${col}/${id}`, id, __collection: col };
      }
      const id = segs[segs.length - 1];
      const col = segs.slice(0, -1).join('/');
      return { path: segs.join('/'), id, __collection: col };
    },
    where: (field: any, op: string, value: any) => ({
      __kind: 'where',
      field: typeof field === 'string' ? field : field?.__docId ? '__name__' : String(field),
      op,
      value,
    }),
    orderBy: (field: any, dir: string = 'asc') => ({
      __kind: 'orderBy',
      field: typeof field === 'string' ? field : field?.__docId ? '__name__' : '__name__',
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
    getDocs: async (qSpec: any) => executeQuery(qSpec),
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
      if (!store.has(ref.path)) {
        const notFound: any = new Error(`Document not found: ${ref.path}`);
        notFound.code = 'not-found';
        throw notFound;
      }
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
      const ops: Array<{ type: 'set' | 'update' | 'delete'; ref: any; payload?: any; options?: any }> = [];
      return {
        set: (ref: any, payload: any, options?: any) => ops.push({ type: 'set', ref, payload, options }),
        update: (ref: any, payload: any) => ops.push({ type: 'update', ref, payload }),
        delete: (ref: any) => ops.push({ type: 'delete', ref }),
        commit: async () => {
          if (ops.length > 500) {
            throw new Error(`Firestore batch limit exceeded: ${ops.length} > 500`);
          }
          maybeFail({ op: 'batchCommit' });
          for (const item of ops) {
            if (item.type === 'set') {
              if (item.options?.merge && store.has(item.ref.path)) {
                store.set(item.ref.path, applyFieldOps(store.get(item.ref.path), item.payload));
              } else {
                store.set(item.ref.path, applyFieldOps(undefined, item.payload));
              }
              writeLog.push({ op: 'batchSet', path: item.ref.path });
            } else if (item.type === 'update') {
              if (!store.has(item.ref.path)) {
                const err: any = new Error(`Batch update target missing: ${item.ref.path}`);
                err.code = 'not-found';
                throw err;
              }
              store.set(item.ref.path, applyFieldOps(store.get(item.ref.path), item.payload));
              writeLog.push({ op: 'batchUpdate', path: item.ref.path });
            } else {
              store.delete(item.ref.path);
              writeLog.push({ op: 'batchDelete', path: item.ref.path });
            }
          }
        },
      };
    },
    runTransaction: async (_db: any, cb: (tx: any) => Promise<any>) => {
      maybeFail({ op: 'runTransaction' });
      const stagedOps: Array<{ type: 'set' | 'update' | 'delete'; ref: any; payload?: any }> = [];
      const tx = {
        get: async (ref: any) => {
          const col = ref.__collection || ref.path.split('/').slice(0, -1).join('/');
          maybeFail({ op: 'getDoc', collection: col, docPath: ref.path });
          return makeSnap(col, ref.id, store.get(ref.path));
        },
        set: (ref: any, payload: any) => stagedOps.push({ type: 'set', ref, payload }),
        update: (ref: any, payload: any) => stagedOps.push({ type: 'update', ref, payload }),
        delete: (ref: any) => stagedOps.push({ type: 'delete', ref }),
      };
      const result = await cb(tx);
      for (const item of stagedOps) {
        if (item.type === 'set') {
          store.set(item.ref.path, applyFieldOps(undefined, item.payload));
          writeLog.push({ op: 'txSet', path: item.ref.path });
        } else if (item.type === 'update') {
          store.set(item.ref.path, applyFieldOps(store.get(item.ref.path), item.payload));
          writeLog.push({ op: 'txUpdate', path: item.ref.path });
        } else {
          store.delete(item.ref.path);
          writeLog.push({ op: 'txDelete', path: item.ref.path });
        }
      }
      return result;
    },
    onSnapshot: () => () => {},
    serverTimestamp: () => ({ __fieldOp: 'serverTimestamp' }),
    increment: (n: number) => n,
    deleteField: () => ({ __fieldOp: 'delete' }),
    arrayUnion: (...values: any[]) => ({ __fieldOp: 'arrayUnion', values }),
    arrayRemove: (...values: any[]) => ({ __fieldOp: 'arrayRemove', values }),
    Timestamp: {
      fromDate: (d: Date) => ({ toMillis: () => d.getTime() }),
      now: () => ({ toMillis: () => Date.now() }),
    },
  };

  return {
    store,
    queryLog,
    writeLog,
    setFailHook: (hook: FailureHook | null) => {
      failHook = hook;
      opAttempts = new Map();
    },
    firestoreMocks,
  };
}

function loadFirestoreSyncWithMocks(firestoreMocks: Record<string, any>): typeof import('../src/lib/firestoreSync') {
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
        auth: { currentUser: { uid: 'admin_test' } },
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

function resetAllCaches() {
  resetBookingsQueryStateForTests();
  resetFinanceQueryStateForTests();
  sharedEntityStore.clearScope();
  sharedQueryPageStore.clearScope();
}

test('CIERRE CORRECTIVO ETAPA 2 — Prioridades 1, 2, 3 y 4', async (t) => {
  await t.test('P1.1 saveClientInFirestore propaga cambios en 201, 250 y 350 documentos relacionados sin límite ni truncación a 400 escrituras', async () => {
    for (const docCount of [201, 250, 350]) {
      resetAllCaches();
      const complexId = `comp_p1_${docCount}`;
      const clientId = 'cli_heavy';
      const oldName = 'Nombre Viejo';
      const oldPhone = '1144440000';
      const newName = `Nombre Nuevo ${docCount}`;
      const newPhone = `119999${String(docCount).padStart(4, '0')}`;

      const docs: DocRecord[] = [
        {
          collection: 'complejos',
          id: complexId,
          data: { id: complexId, name: 'Complejo Test', timeZone: 'America/Argentina/Buenos_Aires' },
        },
        {
          collection: 'users',
          id: clientId,
          data: {
            id: clientId,
            complexId,
            associatedComplexIds: [complexId],
            name: oldName,
            phone: oldPhone,
            debt: 0,
            status: 'activo',
          },
        },
      ];

      for (let i = 0; i < docCount; i++) {
        const bId = `bk_${String(i).padStart(4, '0')}`;
        const opId = `${bId}-booking`;
        docs.push({
          collection: 'bookings',
          id: bId,
          data: {
            id: bId,
            complexId,
            date: '2026-07-10',
            startTime: '18:00',
            userId: clientId,
            host_id: clientId,
            userName: oldName,
            clientName: oldName,
            host_name: oldName,
            userPhone: oldPhone,
            clientPhone: oldPhone,
            host_phone: oldPhone,
            players: [{ id: clientId, name: oldName, phone: oldPhone }],
          },
        });
        docs.push({
          collection: 'operations',
          id: opId,
          data: {
            id: opId,
            complexId,
            bookingId: bId,
            userId: clientId,
            clientId,
            userName: oldName,
            clientName: oldName,
            userPhone: oldPhone,
            clientPhone: oldPhone,
          },
        });
      }

      // Pre-sembrar algunas entidades en sharedEntityStore para verificar consistencia Firestore <-> caché
      upsertBookingInCache(complexId, {
        id: 'bk_0000',
        complexId,
        date: '2026-07-10',
        startTime: '18:00',
        userId: clientId,
        userName: oldName,
        clientName: oldName,
        userPhone: oldPhone,
        clientPhone: oldPhone,
      });
      upsertFinanceEntityInCache(complexId, 'operations', {
        id: `bk_${String(docCount - 1).padStart(4, '0')}-booking`,
        complexId,
        userId: clientId,
        userName: oldName,
        clientName: oldName,
        userPhone: oldPhone,
        clientPhone: oldPhone,
      });

      const env = createInMemoryFirestoreEnv(docs);
      const fsSync = loadFirestoreSyncWithMocks(env.firestoreMocks);

      await fsSync.saveClientInFirestore(complexId, {
        id: clientId,
        name: newName,
        phone: newPhone,
        oldId: clientId,
        oldPhone,
      } as any);

      // Verificar que 100% de bookings (incluso #201, #250, #350) y 100% de operations fueron actualizados
      for (let i = 0; i < docCount; i++) {
        const b = env.store.get(`bookings/bk_${String(i).padStart(4, '0')}`)!;
        assert.equal(b.userName, newName, `Booking #${i} debe actualizar userName`);
        assert.equal(b.clientPhone, newPhone, `Booking #${i} debe actualizar clientPhone`);
        assert.equal(b.players[0].name, newName, `Booking #${i} players[0].name debe actualizarse`);
        assert.equal(b.players[0].phone, newPhone, `Booking #${i} players[0].phone debe actualizarse`);

        const op = env.store.get(`operations/bk_${String(i).padStart(4, '0')}-booking`)!;
        assert.equal(op.userName, newName, `Operation #${i} debe actualizar userName`);
        assert.equal(op.userPhone, newPhone, `Operation #${i} debe actualizar userPhone`);
      }

      // Verificar sincronización en sharedEntityStore (sin dejar registros cacheados obsoletos)
      const cachedB0 = sharedEntityStore.getEntity<any>(complexId, 'bookings', 'bk_0000', { allowStale: true });
      assert.equal(cachedB0?.userName, newName);
      assert.equal(cachedB0?.userPhone, newPhone);

      const cachedOpLast = sharedEntityStore.getEntity<any>(
        complexId,
        'operations',
        `bk_${String(docCount - 1).padStart(4, '0')}-booking`,
        { allowStale: true }
      );
      assert.equal(cachedOpLast?.userName, newName);
      assert.equal(cachedOpLast?.clientPhone, newPhone);
    }
  });

  await t.test('P1.2 saveClientInFirestore usa queries limit(200) sin paginación de complejo si <200 docs y propaga errores en cascada', async () => {
    resetAllCaches();
    const complexId = 'comp_p1_small';
    const docs: DocRecord[] = [
      { collection: 'complejos', id: complexId, data: { id: complexId, timeZone: 'America/Argentina/Buenos_Aires' } },
      { collection: 'users', id: 'cli_small', data: { id: 'cli_small', complexId, name: 'Ana', phone: '1122223333' } },
      {
        collection: 'bookings',
        id: 'bk_s1',
        data: { id: 'bk_s1', complexId, date: '2026-07-10', userId: 'cli_small', userName: 'Ana', userPhone: '1122223333' },
      },
    ];
    const env = createInMemoryFirestoreEnv(docs);
    const fsSync = loadFirestoreSyncWithMocks(env.firestoreMocks);

    await fsSync.saveClientInFirestore(complexId, {
      id: 'cli_small',
      name: 'Ana Editada',
      phone: '1122229999',
      oldId: 'cli_small',
      oldPhone: '1122223333',
    } as any);

    assert.equal(env.store.get('bookings/bk_s1')?.userName, 'Ana Editada');
    const paginatedBookingQueries = env.queryLog.filter(
      (q) => q.collection === 'bookings' && q.orderByFields.some((o) => o.field === '__name__')
    );
    assert.equal(paginatedBookingQueries.length, 0, 'Con <200 docs no debe disparar paginación por complejo');

    // Si falla batchCommit durante la cascada, debe rechazar explícitamente (no silenciar pérdida de consistencia)
    env.setFailHook(({ op }) => {
      if (op === 'batchCommit') {
        const err: any = new Error('Network unavailable');
        err.code = 'unavailable';
        return err;
      }
      return null;
    });
    await assert.rejects(
      () =>
        fsSync.saveClientInFirestore(complexId, {
          id: 'cli_small',
          name: 'Ana Fallida',
          phone: '1122229999',
          oldId: 'cli_small',
          oldPhone: '1122229999',
        } as any),
      /Network unavailable/
    );
  });

  await t.test('P2.1 deleteProductInFirestore detecta ventas en 20, 50, 51 y 120 movimientos y solo hace hard-delete cuando realmente hay 0 ventas', async () => {
    const scenarios = [
      { count: 20, saleAtIndex: null, saleType: 'sale', expectSoftDelete: false },
      { count: 50, saleAtIndex: 49, saleType: 'sale', expectSoftDelete: true },
      { count: 51, saleAtIndex: 50, saleType: 'pos_sale', expectSoftDelete: true },
      { count: 120, saleAtIndex: 119, saleType: 'POS_SALE', expectSoftDelete: true }, // casing legacy -> exige cursor fallback!
      { count: 120, saleAtIndex: null, saleType: 'restock', expectSoftDelete: false },
    ];

    for (const sc of scenarios) {
      resetAllCaches();
      const complexId = 'comp_p2';
      const productId = `prod_${sc.count}_${sc.saleAtIndex ?? 'none'}`;
      const docs: DocRecord[] = [
        {
          collection: 'products',
          id: productId,
          data: { id: productId, complexId, name: 'Agua 500ml', status: 'activo', stock: 10 },
        },
      ];
      for (let i = 0; i < sc.count; i++) {
        const mId = `mov_${String(i).padStart(4, '0')}`;
        const mType = sc.saleAtIndex === i ? sc.saleType : i % 2 === 0 ? 'restock' : 'adjustment';
        docs.push({
          collection: 'inventory_movements',
          id: mId,
          data: { id: mId, complexId, productId, type: mType, quantity: 1 },
        });
      }

      const env = createInMemoryFirestoreEnv(docs);
      const fsSync = loadFirestoreSyncWithMocks(env.firestoreMocks);

      await fsSync.deleteProductInFirestore(productId, complexId);

      const storedProd = env.store.get(`products/${productId}`);
      if (sc.expectSoftDelete) {
        assert.ok(storedProd, `Producto (${sc.count} movs, venta@${sc.saleAtIndex}) NO debe borrarse físicamente`);
        assert.equal(storedProd.status, 'inactivo');
      } else {
        assert.equal(storedProd, undefined, `Producto sin ventas (${sc.count} movs) debe borrarse definitivamente`);
      }
    }
  });

  await t.test('P2.2 deleteProductInFirestore propaga errores de permisos, red e índice sin enmascarar con soft-delete silencioso', async () => {
    for (const code of ['permission-denied', 'unavailable', 'failed-precondition']) {
      resetAllCaches();
      const complexId = 'comp_p2_err';
      const productId = `prod_${code}`;
      const env = createInMemoryFirestoreEnv([
        { collection: 'products', id: productId, data: { id: productId, complexId, status: 'activo' } },
      ]);
      env.setFailHook(({ op, collection }) => {
        if (op === 'getDocs' && collection === 'inventory_movements') {
          const err: any = new Error(`Simulated ${code}`);
          err.code = code;
          return err;
        }
        return null;
      });
      const fsSync = loadFirestoreSyncWithMocks(env.firestoreMocks);
      await assert.rejects(() => fsSync.deleteProductInFirestore(productId, complexId), (err: any) => err?.code === code);
      // Producto debe permanecer intacto (status: 'activo', no enmascarado a 'inactivo')
      assert.equal(env.store.get(`products/${productId}`)?.status, 'activo');
    }
  });

  await t.test('P3 Modelo de identidad: resolución local vs derivado invitado y edición de teléfono sin fusión automática', () => {
    const complexId = 'comp_p3';
    const users: User[] = [
      {
        id: 'u_local_1',
        name: 'Carlos Local',
        phone: '1155551111',
        email: '',
        category: 'jugador',
        status: 'activo',
        isActivated: true,
        acquisitionChannel: 'WhatsApp',
        acquisitionDate: '2026-01-01',
        acquisitionTime: '10:00',
        complexId,
        associatedComplexIds: [complexId],
        totalBookings: 1,
        totalMatchesPlayed: 1,
        lastGameDate: '2026-06-01',
        lastGameTime: '19:00',
        notes: '',
      } as User,
    ];
    const bookings: Match[] = [
      {
        id: 'b_local',
        complexId,
        courtId: 'c1',
        date: '2026-06-01',
        startTime: '19:00',
        endTime: '20:00',
        duration: 60,
        status: 'confirmado',
        userId: 'u_local_1',
        userName: 'Carlos Local',
        userPhone: '1155551111',
        players: [],
      } as any,
      {
        id: 'b_guest_phone',
        complexId,
        courtId: 'c1',
        date: '2026-06-02',
        startTime: '20:00',
        endTime: '21:00',
        duration: 60,
        status: 'confirmado',
        userId: '0',
        userName: 'Invitado Sin Ficha',
        userPhone: '1166667777',
        players: [],
      } as any,
    ];

    const index = buildCrmActivityIndex(users, bookings, complexId, new Date('2026-06-10T12:00:00Z'));
    assert.ok(index.crmUsers.some((u) => u.id === 'u_local_1' && !u.isDerived));
    assert.ok(index.crmUsers.some((u) => String(u.id).startsWith('derived_') && u.isDerived && u.phone === '1166667777'));
  });

  await t.test('P4.1 permanentlyDeleteBookingInFirestore — 8 escenarios (éxito, failed-precondition, permisos, red, retry, delete repetido, relacionados, caché)', async () => {
    const complexId = 'comp_p4_bk';
    const buildBookingDocs = (extraMovCount = 2): DocRecord[] => {
      const list: DocRecord[] = [
        { collection: 'complejos', id: complexId, data: { id: complexId, timeZone: 'America/Argentina/Buenos_Aires', openHour: 8, closeHour: 23, courts: [{ id: 'c_1', name: 'C1' }] } },
        { collection: 'users', id: 'u_bk', data: { id: 'u_bk', complexId, name: 'Laura', phone: '1133334444', debt: 15000, isActivated: true } },
        {
          collection: 'bookings',
          id: 'bk_100',
          data: {
            id: 'bk_100',
            complexId,
            courtId: 'c_1',
            date: '2026-07-15',
            startTime: '19:00',
            endTime: '20:00',
            userId: 'u_bk',
            userName: 'Laura',
            createdSource: 'complejo',
            idempotencyKey: 'idem_bk_100',
          },
        },
        {
          collection: 'booking_locks',
          id: `${complexId}__c_1__2026-07-15`,
          data: { complexId, bookings: { bk_100: { startMin: 1140, endMin: 1200 } } },
        },
        {
          collection: 'operations',
          id: 'bk_100-booking',
          data: {
            id: 'bk_100-booking',
            complexId,
            bookingId: 'bk_100',
            userId: 'u_bk',
            currentAccountDebtAmount: 5000,
            idempotencyKey: 'idem_op_100',
          },
        },
        {
          collection: 'transactions',
          id: 'tx_bk_100',
          data: { id: 'tx_bk_100', complexId, bookingId: 'bk_100', operationId: 'bk_100-booking' },
        },
        { collection: 'idempotency_keys', id: 'booking_dep_bk_100', data: { complexId } },
        { collection: 'idempotency_keys', id: 'idem_bk_100', data: { complexId } },
        { collection: 'idempotency_keys', id: 'idem_op_100', data: { complexId } },
      ];
      for (let i = 0; i < extraMovCount; i++) {
        list.push({
          collection: 'financial_movements',
          id: `mov_bk_${i}`,
          data: { id: `mov_bk_${i}`, complexId, bookingId: 'bk_100', operationId: 'bk_100-booking', amount: 1000 },
        });
      }
      return list;
    };

    // Escenario 2: failed-precondition (aborta explícitamente sin scan completo ni borrados parciales)
    {
      resetAllCaches();
      const env = createInMemoryFirestoreEnv(buildBookingDocs());
      env.setFailHook(({ op, collection }) => {
        if (op === 'getDocs' && collection === 'financial_movements') {
          const err: any = new Error('Missing index');
          err.code = 'failed-precondition';
          return err;
        }
        return null;
      });
      const fsSync = loadFirestoreSyncWithMocks(env.firestoreMocks);
      await assert.rejects(() => fsSync.permanentlyDeleteBookingInFirestore('bk_100'), /se abortó para evitar escaneo completo/);
      assert.ok(env.store.has('bookings/bk_100'), 'La reserva debe seguir intacta tras failed-precondition');
      assert.ok(env.store.has('operations/bk_100-booking'));
      assert.equal(env.store.get('users/u_bk')?.debt, 15000);
    }

    // Escenario 3: error de permisos (permission-denied) -> no borra reserva ni deja huérfanos
    {
      resetAllCaches();
      const env = createInMemoryFirestoreEnv(buildBookingDocs());
      upsertBookingInCache(complexId, { id: 'bk_100', complexId, date: '2026-07-15', startTime: '19:00' });
      env.setFailHook(({ op, collection }) => {
        if (op === 'getDocs' && collection === 'operations') {
          const err: any = new Error('Permission denied');
          err.code = 'permission-denied';
          return err;
        }
        return null;
      });
      const fsSync = loadFirestoreSyncWithMocks(env.firestoreMocks);
      await assert.rejects(() => fsSync.permanentlyDeleteBookingInFirestore('bk_100'), (e: any) => e?.code === 'permission-denied');
      assert.ok(env.store.has('bookings/bk_100'));
      assert.ok(sharedEntityStore.getEntity(complexId, 'bookings', 'bk_100', { allowStale: true }), 'Caché no debe purgarse si falló Firestore');
    }

    // Escenario 4 & 5: error de red -> nada parcial queda roto -> retry posterior completa todo limpiamente
    {
      resetAllCaches();
      const env = createInMemoryFirestoreEnv(buildBookingDocs());
      upsertBookingInCache(complexId, { id: 'bk_100', complexId, date: '2026-07-15', startTime: '19:00' });
      upsertFinanceEntityInCache(complexId, 'operations', { id: 'bk_100-booking', complexId, bookingId: 'bk_100' });
      env.setFailHook(({ op, attempt }) => {
        if (op === 'batchCommit' && attempt === 1) {
          const err: any = new Error('Network unavailable');
          err.code = 'unavailable';
          return err;
        }
        return null;
      });
      const fsSync = loadFirestoreSyncWithMocks(env.firestoreMocks);
      await assert.rejects(() => fsSync.permanentlyDeleteBookingInFirestore('bk_100'), (e: any) => e?.code === 'unavailable');
      assert.ok(env.store.has('bookings/bk_100'));
      assert.ok(env.store.has('operations/bk_100-booking'));
      assert.equal(env.store.get('users/u_bk')?.debt, 15000);

      // Reintento exitoso
      env.setFailHook(null);
      const resRetry = await fsSync.permanentlyDeleteBookingInFirestore('bk_100');
      assert.equal(resRetry.success, true);
      assert.equal(env.store.has('bookings/bk_100'), false);
      assert.equal(env.store.has('operations/bk_100-booking'), false);
      assert.equal(env.store.has('financial_movements/mov_bk_0'), false);
      assert.equal(env.store.has('transactions/tx_bk_100'), false);
      assert.equal(env.store.has('idempotency_keys/idem_bk_100'), false);
      assert.equal(env.store.get(`booking_locks/${complexId}__c_1__2026-07-15`)?.bookings?.bk_100, undefined);
      assert.equal(env.store.get('users/u_bk')?.debt, 10000);
      assert.equal(sharedEntityStore.getEntity(complexId, 'bookings', 'bk_100', { allowStale: true }), null);
      assert.equal(sharedEntityStore.getEntity(complexId, 'operations', 'bk_100-booking', { allowStale: true }), null);

      // Escenario 6: delete repetido (idempotencia)
      const resRepeat = await fsSync.permanentlyDeleteBookingInFirestore('bk_100');
      assert.equal(resRepeat.success, true);
      assert.equal(env.store.get('users/u_bk')?.debt, 10000, 'No debe volver a descontar deuda');
    }

    // Escenario 7 & 8: >460 docs vinculados (múltiples bloques) + coherencia con sharedQueryPageStore
    {
      resetAllCaches();
      const env = createInMemoryFirestoreEnv(buildBookingDocs(470));
      upsertBookingInCache(complexId, { id: 'bk_100', complexId, date: '2026-07-15', startTime: '19:00' });
      const fsSync = loadFirestoreSyncWithMocks(env.firestoreMocks);
      const res = await fsSync.permanentlyDeleteBookingInFirestore('bk_100');
      assert.equal(res.success, true);
      assert.equal(env.store.has('bookings/bk_100'), false);
      assert.equal(env.store.has('financial_movements/mov_bk_469'), false);
      assert.equal(env.store.get('users/u_bk')?.debt, 10000);
      assert.equal(getCachedBookingsCoveringRange(complexId, '2026-07-15', '2026-07-15').bookings.length, 0);
    }
  });

  await t.test('P4.2 permanentlyDeleteFinancialRecordInFirestore — 8 escenarios (éxito, failed-precondition, permisos, red, retry sin doble stock/deuda, delete repetido, huérfanos, caché)', async () => {
    const complexId = 'comp_p4_fin';
    const buildPosDocs = (): DocRecord[] => [
      { collection: 'users', id: 'u_pos', data: { id: 'u_pos', complexId, name: 'Mario', debt: 2000 } },
      { collection: 'products', id: 'prod_1', data: { id: 'prod_1', complexId, stock: 8, batches: [] } },
      {
        collection: 'operations',
        id: 'op_pos_1',
        data: {
          id: 'op_pos_1',
          complexId,
          operationType: 'pos_sale',
          userId: 'u_pos',
          currentAccountDebtAmount: 500,
          idempotencyKey: 'idem_pos_1',
          items: [{ productId: 'prod_1', quantity: 3 }],
        },
      },
      {
        collection: 'financial_movements',
        id: 'fm_pos_1',
        data: {
          id: 'fm_pos_1',
          complexId,
          operationId: 'op_pos_1',
          amount: 1500,
          idempotencyKey: 'idem_fm_1',
        },
      },
      {
        collection: 'inventory_movements',
        id: 'im_pos_1',
        data: { id: 'im_pos_1', complexId, operationId: 'op_pos_1', productId: 'prod_1', type: 'pos_sale', quantity: -3 },
      },
      {
        collection: 'transactions',
        id: 'tx_pos_1',
        data: { id: 'tx_pos_1', complexId, operationId: 'op_pos_1' },
      },
      { collection: 'idempotency_keys', id: 'idem_pos_1', data: { complexId } },
      { collection: 'idempotency_keys', id: 'idem_fm_1', data: { complexId } },
    ];

    // Escenario 2: failed-precondition
    {
      resetAllCaches();
      const env = createInMemoryFirestoreEnv(buildPosDocs());
      env.setFailHook(({ op, collection }) => {
        if (op === 'getDocs' && collection === 'inventory_movements') {
          const err: any = new Error('Missing index');
          err.code = 'failed-precondition';
          return err;
        }
        return null;
      });
      const fsSync = loadFirestoreSyncWithMocks(env.firestoreMocks);
      await assert.rejects(
        () => fsSync.permanentlyDeleteFinancialRecordInFirestore({ complexId, operationId: 'op_pos_1', movementId: 'fm_pos_1' }),
        (e: any) => e?.code === 'failed-precondition'
      );
      assert.equal(env.store.get('products/prod_1')?.stock, 8, 'No debe alterar stock si aborta por índice');
      assert.equal(env.store.get('users/u_pos')?.debt, 2000, 'No debe alterar deuda si aborta por índice');
      assert.ok(env.store.has('operations/op_pos_1'));
    }

    // Escenario 3: permission-denied leyendo movimiento u operación
    {
      resetAllCaches();
      const env = createInMemoryFirestoreEnv(buildPosDocs());
      env.setFailHook(({ op, collection }) => {
        if (op === 'getDoc' && collection === 'operations') {
          const err: any = new Error('Permission denied');
          err.code = 'permission-denied';
          return err;
        }
        return null;
      });
      const fsSync = loadFirestoreSyncWithMocks(env.firestoreMocks);
      await assert.rejects(
        () => fsSync.permanentlyDeleteFinancialRecordInFirestore({ complexId, operationId: 'op_pos_1' }),
        (e: any) => e?.code === 'permission-denied'
      );
      assert.ok(env.store.has('operations/op_pos_1'));
    }

    // Escenarios 4, 5, 6, 8: fallo de red en transacción -> estado 100% íntegro -> retry -> éxito exacto -> delete repetido + consistencia caché
    {
      resetAllCaches();
      const env = createInMemoryFirestoreEnv(buildPosDocs());
      upsertFinanceEntityInCache(complexId, 'operations', { id: 'op_pos_1', complexId, userId: 'u_pos', createdAt: '2026-07-10T10:00:00Z' });
      upsertFinanceEntityInCache(complexId, 'financial_movements', { id: 'fm_pos_1', complexId, operationId: 'op_pos_1', effectiveDate: '2026-07-10T10:00:00Z' });
      storeRetainedPendingDebts({
        complexId,
        operations: [{ id: 'op_pos_1', complexId, amountPending: 500 }],
        legacyTransactions: [],
        legacyBookings: [],
        includesLegacyBookings: true,
        includesLegacyTransactions: true,
        retainedAtMs: Date.now(),
      });

      env.setFailHook(({ op, attempt }) => {
        if (op === 'runTransaction' && attempt === 1) {
          const err: any = new Error('Network unavailable');
          err.code = 'unavailable';
          return err;
        }
        return null;
      });

      const fsSync = loadFirestoreSyncWithMocks(env.firestoreMocks);
      await assert.rejects(
        () => fsSync.permanentlyDeleteFinancialRecordInFirestore({ complexId, operationId: 'op_pos_1', movementId: 'fm_pos_1' }),
        (e: any) => e?.code === 'unavailable'
      );
      // Verificación atómica: nada cambió en Firestore ni en sharedEntityStore
      assert.equal(env.store.get('products/prod_1')?.stock, 8);
      assert.equal(env.store.get('users/u_pos')?.debt, 2000);
      assert.ok(env.store.has('operations/op_pos_1'));
      assert.ok(sharedEntityStore.getEntity(complexId, 'operations', 'op_pos_1', { allowStale: true }));

      // Escenario 5: retry tras fallo -> restaura stock (+3 => 11), revierte deuda (-500 => 1500), elimina todas las colecciones y purga cachés
      env.setFailHook(null);
      const res = await fsSync.permanentlyDeleteFinancialRecordInFirestore({
        complexId,
        operationId: 'op_pos_1',
        movementId: 'fm_pos_1',
      });
      assert.equal(res.success, true);
      assert.equal(env.store.get('products/prod_1')?.stock, 11);
      assert.equal(env.store.get('users/u_pos')?.debt, 1500);
      assert.equal(env.store.has('operations/op_pos_1'), false);
      assert.equal(env.store.has('financial_movements/fm_pos_1'), false);
      assert.equal(env.store.has('inventory_movements/im_pos_1'), false);
      assert.equal(env.store.has('transactions/tx_pos_1'), false);
      assert.equal(env.store.has('idempotency_keys/idem_pos_1'), false);
      assert.equal(sharedEntityStore.getEntity(complexId, 'operations', 'op_pos_1', { allowStale: true }), null);
      assert.equal(sharedEntityStore.getEntity(complexId, 'financial_movements', 'fm_pos_1', { allowStale: true }), null);

      // Escenario 6: delete repetido (sin doble restauración ni escrituras extra)
      const writesBeforeRepeat = env.writeLog.length;
      const resRepeat = await fsSync.permanentlyDeleteFinancialRecordInFirestore({
        complexId,
        operationId: 'op_pos_1',
        movementId: 'fm_pos_1',
      });
      assert.equal(resRepeat.success, true);
      assert.equal(env.store.get('products/prod_1')?.stock, 11, 'Delete repetido NO debe volver a sumar stock');
      assert.equal(env.store.get('users/u_pos')?.debt, 1500, 'Delete repetido NO debe volver a restar deuda');
      assert.equal(env.writeLog.length, writesBeforeRepeat, 'Delete repetido no debe emitir escrituras innecesarias');
    }

    // Caso A huérfano: si /bookings/{id} ya no existía, limpiar igual operación/movimiento huérfano de reserva
    {
      resetAllCaches();
      const env = createInMemoryFirestoreEnv([
        { collection: 'operations', id: 'bk_orphan-booking', data: { id: 'bk_orphan-booking', complexId, bookingId: 'bk_orphan', operationType: 'court_booking' } },
        { collection: 'financial_movements', id: 'fm_orphan', data: { id: 'fm_orphan', complexId, bookingId: 'bk_orphan', operationId: 'bk_orphan-booking' } },
      ]);
      upsertFinanceEntityInCache(complexId, 'operations', { id: 'bk_orphan-booking', complexId, bookingId: 'bk_orphan' });
      const fsSync = loadFirestoreSyncWithMocks(env.firestoreMocks);
      const res = await fsSync.permanentlyDeleteFinancialRecordInFirestore({
        complexId,
        operationId: 'bk_orphan-booking',
        movementId: 'fm_orphan',
        bookingId: 'bk_orphan',
      });
      assert.equal(res.success, true);
      assert.equal(env.store.has('operations/bk_orphan-booking'), false);
      assert.equal(env.store.has('financial_movements/fm_orphan'), false);
      assert.equal(sharedEntityStore.getEntity(complexId, 'operations', 'bk_orphan-booking', { allowStale: true }), null);
    }
  });
});
