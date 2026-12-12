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
  resetClientSessionState,
  resetSharedDataStoresForTests,
  sharedEntityStore,
  syncAuthenticatedSessionUid,
} from '../src/shared/data';
import {
  fetchBoundedLegacyBookingsForDatesWithCache,
  fetchFullComplexBookings,
  fetchPlayerBookingsForMetricsSync,
  getCachedFullComplexBookings,
  resetBookingsQueryStateForTests,
  storeRetainedRangeSnapshot,
  upsertBookingInCache,
  type BookingQueryAdapter,
} from '../src/lib/bookings';
import {
  checkProductHasHistoricalSalesWithCache,
  fetchMovementById,
  resetFinanceQueryStateForTests,
  resolveOperationById,
  upsertFinanceEntityInCache,
  type FinanceQueryAdapter,
} from '../src/lib/financeQueries';
import { resetClientsQueryStateForTests } from '../src/lib/clients';
import { resetCatalogsQueryStateForTests } from '../src/lib/catalogs';

const ROOT_DIR = path.resolve(import.meta.dirname, '..');
const FIRESTORE_SYNC_PATH = path.join(ROOT_DIR, 'src', 'lib', 'firestoreSync.ts');
const WEEKLY_BILLING_PATH = path.join(ROOT_DIR, 'src', 'lib', 'weeklyBilling.ts');
const WEEKLY_BILLING_QUERIES_PATH = path.join(ROOT_DIR, 'src', 'lib', 'weeklyBillingQueries.ts');
const PDF_GENERATOR_PATH = path.join(ROOT_DIR, 'src', 'lib', 'weeklyReportPdfGenerator.ts');

function clone<T>(val: T): T {
  if (val === undefined || val === null) return val;
  return JSON.parse(JSON.stringify(val));
}

function createInMemoryFirestoreHarness(
  seedDocs: Array<{ collection: string; id: string; data: Record<string, any> }> = []
) {
  const store = new Map<string, Record<string, any>>();
  for (const rec of seedDocs) {
    store.set(`${rec.collection}/${rec.id}`, clone({ ...rec.data, id: rec.id }));
  }

  let autoSeq = 1;
  let snapshotCreatedCount = 0;
  const reads: Array<{ op: 'getDoc' | 'getDocs'; pathOrCol: string }> = [];
  const writes: Array<{ op: string; path: string }> = [];
  const snapshots: Array<{
    target: any;
    onNext: (snap: any) => void;
    onError?: (err: any) => void;
    unsubscribed: boolean;
  }> = [];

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
        // Handle dot-notation fields like `bookings.bk_1`
        if (key.includes('.')) {
          const [head, tail] = key.split('.');
          const obj = next[head] && typeof next[head] === 'object' ? { ...next[head] } : {};
          if (val && typeof val === 'object' && (val as any).__fieldOp === 'delete') {
            delete obj[tail];
          } else {
            obj[tail] = clone(val);
          }
          next[head] = obj;
        } else {
          next[key] = clone(val);
        }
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
    if (w.op === 'in') return Array.isArray(w.value) && w.value.includes(val);
    if (w.op === 'array-contains') return Array.isArray(val) && val.includes(w.value);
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
          const av = ord.field === '__name__' ? a.id : (a.data[ord.field] ?? '');
          const bv = ord.field === '__name__' ? b.id : (b.data[ord.field] ?? '');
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
      if (idx >= 0) sliced = sliced.slice(idx + 1);
      else sliced = sliced.filter((item) => item.id > cursorId);
    }
    if (typeof qSpec.limitCount === 'number' && qSpec.limitCount >= 0) {
      sliced = sliced.slice(0, qSpec.limitCount);
    }
    reads.push({ op: 'getDocs', pathOrCol: col });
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
        const id = `auto_${String(autoSeq++).padStart(4, '0')}`;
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
      writes.push({ op: 'setDoc', path: ref.path });
      if (options?.merge && store.has(ref.path)) {
        store.set(ref.path, applyFieldOps(store.get(ref.path), payload));
      } else {
        store.set(ref.path, applyFieldOps(undefined, payload));
      }
    },
    updateDoc: async (ref: any, patch: any) => {
      if (!store.has(ref.path)) {
        throw Object.assign(new Error(`not-found: ${ref.path}`), { code: 'not-found' });
      }
      writes.push({ op: 'updateDoc', path: ref.path });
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
            writes.push({ op: `batch_${item.type}`, path: item.ref.path });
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
        writes.push({ op: `tx_${item.type}`, path: item.ref.path });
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
      snapshotCreatedCount += 1;
      const rec = { target, onNext, onError, unsubscribed: false };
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
      fromMillis: (ms: number) => ({
        toMillis: () => ms,
        toDate: () => new Date(ms),
      }),
    },
  };

  const bookingAdapter: BookingQueryAdapter = {
    db: { __mock: true } as any,
    collection: firestoreMocks.collection,
    doc: firestoreMocks.doc,
    query: firestoreMocks.query,
    where: firestoreMocks.where,
    orderBy: firestoreMocks.orderBy,
    limit: firestoreMocks.limit,
    startAfter: firestoreMocks.startAfter,
    documentId: firestoreMocks.documentId,
    getDoc: firestoreMocks.getDoc,
    getDocs: firestoreMocks.getDocs,
    onSnapshot: firestoreMocks.onSnapshot,
  };

  const financeAdapter: FinanceQueryAdapter = {
    db: { __mock: true } as any,
    collection: firestoreMocks.collection,
    doc: firestoreMocks.doc,
    query: firestoreMocks.query,
    where: firestoreMocks.where,
    orderBy: firestoreMocks.orderBy,
    limit: firestoreMocks.limit,
    startAfter: firestoreMocks.startAfter,
    getDoc: firestoreMocks.getDoc,
    getDocs: firestoreMocks.getDocs,
    onSnapshot: firestoreMocks.onSnapshot,
    timestampFromMillis: (ms: number) => firestoreMocks.Timestamp.fromMillis(ms),
  };

  return {
    store,
    reads,
    writes,
    snapshots,
    getSnapshotCreatedCount: () => snapshotCreatedCount,
    resetCounters: () => {
      reads.length = 0;
      writes.length = 0;
    },
    firestoreMocks,
    bookingAdapter,
    financeAdapter,
    makeSnap,
    makeQuerySnap,
  };
}

function loadTsModuleWithMocks(filePath: string, firestoreMocks: Record<string, any>) {
  const source = fs.readFileSync(filePath, 'utf8');
  const transpiled = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      esModuleInterop: true,
    },
    fileName: filePath,
  });

  const nodeRequire = createRequire(filePath);
  const mod = { exports: {} as Record<string, any> };
  const customRequire = (specifier: string) => {
    if (specifier === 'firebase/firestore') return firestoreMocks;
    if (specifier === './firebase') {
      return {
        db: { __mock: true },
        auth: { currentUser: { uid: 'uid_owner_test' } },
        handleFirestoreError: (err: unknown) => {
          throw err;
        },
        OperationType: { WRITE: 'write', READ: 'read', DELETE: 'delete' },
      };
    }
    if (specifier === '../shared/data' || specifier === './shared/data') return sharedDataNs;
    if (specifier === './bookings' || specifier === '../lib/bookings') return bookingsNs;
    if (specifier === './financeQueries' || specifier === '../lib/financeQueries') return financeQueriesNs;
    if (specifier === './clients' || specifier === '../lib/clients') return clientsNs;
    if (specifier === './catalogs' || specifier === '../lib/catalogs') return catalogsNs;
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
    `(function(exports, require, module, __filename, __dirname) {\n${transpiled.outputText}\n})`,
    { filename: filePath }
  );
  const fn = wrapped.runInThisContext();
  fn(mod.exports, customRequire, mod, filePath, path.dirname(filePath));
  return mod.exports;
}

function resetAllState() {
  resetSharedDataStoresForTests();
  resetBookingsQueryStateForTests();
  resetFinanceQueryStateForTests();
  resetClientsQueryStateForTests();
  resetCatalogsQueryStateForTests();
  syncAuthenticatedSessionUid('uid_owner_test');
}

test('BLOQUE 4 — Consolidación modular transversal (Reservas, Finanzas, Fachada y Consumidores)', async (t) => {
  await t.test('1. Retiro de los 6 globales de Finanzas, ausencia de callers legacy y limpieza de PDF/firestoreSync', () => {
    const syncSrc = fs.readFileSync(FIRESTORE_SYNC_PATH, 'utf8');
    const pdfSrc = fs.readFileSync(PDF_GENERATOR_PATH, 'utf8');
    const billingQueriesSrc = fs.readFileSync(WEEKLY_BILLING_QUERIES_PATH, 'utf8');

    // Los 6 símbolos globales legados ya no se exportan ni se suscriben en firestoreSync.ts
    for (const retiredSymbol of [
      'subscribeToOperations',
      'subscribeToFinancialMovements',
      'subscribeToTransactions',
      'getCachedOperationsForComplex',
      'getCachedFinancialMovementsForComplex',
      'getCachedTransactionsForComplex',
    ]) {
      assert.equal(
        new RegExp(`export\\s+(?:async\\s+)?function\\s+${retiredSymbol}\\b`).test(syncSrc),
        false,
        `${retiredSymbol} debe estar retirado de firestoreSync.ts`
      );
    }

    // Ningún archivo en src/ debe invocar esos 6 símbolos
    const srcFiles: string[] = [];
    const walk = (dir: string) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (/\.(ts|tsx)$/.test(entry.name)) srcFiles.push(full);
      }
    };
    walk(path.join(ROOT_DIR, 'src'));
    for (const file of srcFiles) {
      const rawContent = fs.readFileSync(file, 'utf8');
      if (file === FIRESTORE_SYNC_PATH) continue;
      const codeOnly = rawContent
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .replace(/\/\/[^\n]*/g, '');
      for (const sym of [
        'subscribeToOperations',
        'subscribeToFinancialMovements',
        'subscribeToTransactions',
        'getCachedOperationsForComplex',
        'getCachedFinancialMovementsForComplex',
        'getCachedTransactionsForComplex',
      ]) {
        assert.equal(
          new RegExp(`\\b${sym}\\b`).test(codeOnly),
          false,
          `${path.relative(ROOT_DIR, file)} no debe referenciar ${sym}`
        );
      }
    }

    // weeklyReportPdfGenerator.ts ya no importa firebase/firestore ni llama getDoc directo
    assert.equal(pdfSrc.includes("from 'firebase/firestore'"), false);
    assert.match(pdfSrc, /fetchComplexDoc\(/);

    // weeklyBillingQueries usa paginación acotada por cursor con startAfter/limit sobre bookings
    assert.match(billingQueriesSrc, /startAfter/);
    assert.match(billingQueriesSrc, /limit\(/);

    // firestoreSync.ts delega en los módulos propietarios y redujo drásticamente su tamaño (8481 -> ~2803 líneas)
    const lineCount = syncSrc.split('\n').length;
    assert.ok(lineCount < 3000, `firestoreSync.ts reducido a fachada cohesiva (actual: ${lineCount} líneas)`);
  });

  await t.test('2. Consolidación Reservas: paginación canónica por docId, bounded legacy cache hit y metrics sync', async () => {
    resetAllState();
    const complexId = 'comp_b4_res';
    const seedDocs = Array.from({ length: 12 }, (_, idx) => {
      const id = `bk_${String(idx + 1).padStart(3, '0')}`;
      return {
        collection: 'bookings',
        id,
        data: {
          complexId,
          date: idx % 2 === 0 ? '2026-07-10' : '2026-07-11',
          startTime: '18:00',
          endTime: '19:00',
          status: 'confirmado',
          price: 10000,
          userId: idx < 3 ? 'cli_metrics_1' : 'cli_other',
          userPhone: idx === 3 ? '1155550000' : '1100000000',
        },
      };
    });

    const env = createInMemoryFirestoreHarness(seedDocs);

    // Paginación completa >pageSize con complexBookingsQuery (vía canonical fetchBookingsDocIdCursorPage)
    const fullRes = await fetchFullComplexBookings({
      complexId,
      consumer: 'crm',
      operation: 'fetch_crm_bookings',
      pageSize: 5,
      fastLimit: 4,
      adapter: env.bookingAdapter,
    });
    assert.equal(fullRes.rawDocs.length, 12);
    assert.equal(fullRes.usedOverflowPagination, true);
    assert.ok(fullRes.pagesFetched >= 3);

    // Con FULL_COMPLEX cacheado, fetchPlayerBookingsForMetricsSync consume 0 lecturas
    env.resetCounters();
    const metricsCached = await fetchPlayerBookingsForMetricsSync({
      complexId,
      userId: 'cli_metrics_1',
      adapter: env.bookingAdapter,
    });
    assert.equal(metricsCached.length, 3);
    assert.equal(env.reads.length, 0, 'Debe resolver métricas desde caché FULL_COMPLEX con 0 lecturas');

    // En frío (sin FULL_COMPLEX), consulta acotada por userId o userPhone con paginación
    resetAllState();
    env.resetCounters();
    const metricsUser = await fetchPlayerBookingsForMetricsSync({
      complexId,
      userId: 'cli_metrics_1',
      pageSize: 2,
      adapter: env.bookingAdapter,
    });
    assert.equal(metricsUser.length, 3);
    assert.ok(env.reads.length >= 2, 'Debe paginar por cursor cuando hay >pageSize docs del jugador');

    const metricsPhone = await fetchPlayerBookingsForMetricsSync({
      complexId,
      userId: '',
      userPhone: '1155550000',
      adapter: env.bookingAdapter,
    });
    assert.equal(metricsPhone.length, 1);
    assert.equal(metricsPhone[0].id, 'bk_004');

    // fetchBoundedLegacyBookingsForDatesWithCache reutiliza rango cubierto en bookingQueryCache (0 lecturas)
    // Nota: computeBoundedLegacySeedDates incluye día previo por posibles cruces de medianoche
    resetAllState();
    storeRetainedRangeSnapshot({
      complexId,
      range: { startDate: '2026-07-09', endDate: '2026-07-10' },
      rawDocs: [{ id: 'bk_001', complexId, date: '2026-07-10', startTime: '18:00' }],
      retainedAtMs: Date.now(),
    });
    env.resetCounters();
    const cachedDay = await fetchBoundedLegacyBookingsForDatesWithCache({
      complexId,
      calendarDates: ['2026-07-10'],
      adapter: env.bookingAdapter,
    });
    assert.equal(cachedDay.length, 1);
    assert.equal(env.reads.length, 0);

    // Si falta un día, consulta solo la fecha faltante y combina ambos
    const twoDays = await fetchBoundedLegacyBookingsForDatesWithCache({
      complexId,
      calendarDates: ['2026-07-10', '2026-07-11'],
      adapter: env.bookingAdapter,
    });
    assert.equal(env.reads.length, 1, 'Solo consulta el día faltante (2026-07-11)');
    assert.ok(twoDays.some((b) => b.id === 'bk_001'));
    assert.ok(twoDays.some((b) => b.id === 'bk_002'));
  });

  await t.test('3. Consolidación Finanzas: resolveOperationById, fetchMovementById y checkProductHasHistoricalSalesWithCache', async () => {
    resetAllState();
    const complexA = 'comp_b4_fin_a';
    const complexB = 'comp_b4_fin_b';
    const env = createInMemoryFirestoreHarness([
      {
        collection: 'operations',
        id: 'op_b4_1',
        data: { complexId: complexA, operationType: 'pos_sale', contractualAmount: 5000, ticketCode: 'T-26-0001' },
      },
      {
        collection: 'financial_movements',
        id: 'mov_b4_1',
        data: { complexId: complexA, operationId: 'op_b4_1', flow: 'income', amount: 5000 },
      },
      {
        collection: 'financial_movements',
        id: 'mov_b4_other',
        data: { complexId: complexB, operationId: 'op_b', flow: 'income', amount: 1000 },
      },
    ]);

    // Primera lectura puntual de operación hidrata EntityStore; segunda con o sin complexId = 0 lecturas
    const opFirst = await resolveOperationById('op_b4_1', {
      complexId: complexA,
      adapter: env.financeAdapter,
    });
    assert.equal(opFirst?.ticketCode, 'T-26-0001');
    assert.equal(env.reads.length, 1);

    const opHitWithoutComplex = await resolveOperationById('op_b4_1', { adapter: env.financeAdapter });
    assert.equal(opHitWithoutComplex?.id, 'op_b4_1');
    assert.equal(env.reads.length, 1, 'Segunda resolución reutiliza sharedEntityStore con 0 lecturas');

    // fetchMovementById reutiliza EntityStore y bloquea fuga entre sedes
    const movFirst = await fetchMovementById(complexA, 'mov_b4_1', { adapter: env.financeAdapter });
    assert.equal(movFirst?.amount, 5000);
    assert.equal(env.reads.length, 2);

    const movCached = await fetchMovementById(complexA, 'mov_b4_1', { adapter: env.financeAdapter });
    assert.equal(movCached?.id, 'mov_b4_1');
    assert.equal(env.reads.length, 2);

    await assert.rejects(
      () => fetchMovementById(complexA, 'mov_b4_other', { adapter: env.financeAdapter }),
      (err: any) => err?.code === 'complex-mismatch'
    );

    // checkProductHasHistoricalSalesWithCache resuelve desde EntityStore (0 reads fallback) antes de ir a Firestore
    let fallbackCalled = 0;
    upsertFinanceEntityInCache(complexA, 'operations', {
      id: 'op_pos_prod',
      complexId: complexA,
      items: [{ productId: 'prod_cached_1', quantity: 1 }],
    });
    const hasCachedSale = await checkProductHasHistoricalSalesWithCache({
      complexId: complexA,
      productId: 'prod_cached_1',
      queryInventoryMovementsFallback: async () => {
        fallbackCalled++;
        return false;
      },
    });
    assert.equal(hasCachedSale, true);
    assert.equal(fallbackCalled, 0);

    const hasUncachedSale = await checkProductHasHistoricalSalesWithCache({
      complexId: complexA,
      productId: 'prod_never_sold',
      queryInventoryMovementsFallback: async () => {
        fallbackCalled++;
        return true;
      },
    });
    assert.equal(hasUncachedSale, true);
    assert.equal(fallbackCalled, 1);
  });

  await t.test('4. weeklyBilling: canales compartidos, aislamiento entre sesiones (logout) y patch de caché en syncPlayedBookings', async () => {
    resetAllState();
    const env = createInMemoryFirestoreHarness([
      {
        collection: 'bookings',
        id: 'bk_past_due',
        data: {
          complexId: 'comp_bill',
          date: '2025-01-10',
          startTime: '10:00',
          endTime: '11:00',
          status: 'confirmado',
        },
      },
    ]);
    const billingMod = loadTsModuleWithMocks(WEEKLY_BILLING_PATH, env.firestoreMocks);

    // Dos suscriptores simultáneos comparten 1 único onSnapshot por clave
    const seenCfgA: any[] = [];
    const seenCfgB: any[] = [];
    const unsubCfgA = billingMod.subscribeBillingConfig((cfg: any) => seenCfgA.push(cfg));
    const unsubCfgB = billingMod.subscribeBillingConfig((cfg: any) => seenCfgB.push(cfg));
    assert.equal(env.getSnapshotCreatedCount(), 1, 'subscribeBillingConfig debe compartir 1 solo listener');

    const cfgSnapRec = env.snapshots[0];
    cfgSnapRec.onNext(
      env.makeSnap('settings', 'billing_config', {
        accountHolder: 'Jogo SA',
        alias: 'JOGO.ALIAS',
        cvu: '000000',
        whatsappNumber: '5491111111111',
      })
    );
    assert.equal(seenCfgA.length, 1);
    assert.equal(seenCfgB.length, 1);
    assert.equal(billingMod.getCachedBillingConfig()?.alias, 'JOGO.ALIAS');

    // Late subscriber recibe valor inmediato sin abrir otro snapshot
    const seenCfgC: any[] = [];
    const unsubCfgC = billingMod.subscribeBillingConfig((cfg: any) => seenCfgC.push(cfg));
    assert.equal(env.getSnapshotCreatedCount(), 1);
    assert.equal(seenCfgC.length, 1);

    // subscribeComplexPaymentObligations también comparte 1 listener
    const seenOblA: any[] = [];
    const seenOblB: any[] = [];
    const unsubOblA = billingMod.subscribeComplexPaymentObligations('comp_bill', (list: any[]) => seenOblA.push(list));
    const unsubOblB = billingMod.subscribeComplexPaymentObligations('comp_bill', (list: any[]) => seenOblB.push(list));
    assert.equal(env.getSnapshotCreatedCount(), 2);

    const oblSnapRec = env.snapshots[1];
    oblSnapRec.onNext(env.makeQuerySnap('complejos/comp_bill/payment_obligations', [{ id: 'obl_1', data: { status: 'pending' } }]));
    assert.equal(seenOblA[0].length, 1);
    assert.equal(seenOblB[0].length, 1);

    // Logout: resetClientSessionState debe cortar listeners activos, invalidar caché y descartar emisiones tardías
    resetClientSessionState();
    assert.equal(cfgSnapRec.unsubscribed, true);
    assert.equal(oblSnapRec.unsubscribed, true);
    assert.equal(billingMod.getCachedBillingConfig(), undefined);
    assert.equal(billingMod.getCachedComplexPaymentObligations('comp_bill'), undefined);

    // Emisión tardía de la sesión previa es ignorada completamente
    cfgSnapRec.onNext(env.makeSnap('settings', 'billing_config', { alias: 'STALE.SESSION' }));
    assert.equal(seenCfgA.length, 1);
    assert.equal(billingMod.getCachedBillingConfig(), undefined);

    unsubCfgA();
    unsubCfgB();
    unsubCfgC();
    unsubOblA();
    unsubOblB();

    // Legacy syncPlayedBookings sincroniza el patch 'jugado' en bookingQueryCache
    upsertBookingInCache('comp_bill', {
      id: 'bk_past_due',
      complexId: 'comp_bill',
      date: '2025-01-10',
      startTime: '10:00',
      endTime: '11:00',
      status: 'confirmado',
    });
    const updatedCount = await billingMod.syncPlayedBookings(
      'comp_bill',
      [
        {
          id: 'bk_past_due',
          complexId: 'comp_bill',
          date: '2025-01-10',
          time: '10:00',
          duration: 60,
          status: 'confirmado',
        },
      ],
      { timeZone: 'America/Argentina/Buenos_Aires' }
    );
    assert.equal(updatedCount, 1);
    assert.equal(env.store.get('bookings/bk_past_due')?.status, 'jugado');
    const cachedBk = sharedEntityStore.getEntity<any>('comp_bill', 'bookings', 'bk_past_due', { allowStale: true });
    assert.equal(cachedBk?.status, 'jugado');
  });

  await t.test('5. Fachada firestoreSync.ts: backward-compatibility completa tras extracción de mutaciones de Reservas y Finanzas', async () => {
    resetAllState();
    const complexId = 'comp_b4_e2e';
    const env = createInMemoryFirestoreHarness([
      {
        collection: 'complejos',
        id: complexId,
        data: {
          id: complexId,
          timeZone: 'America/Argentina/Buenos_Aires',
          openingTime: '08:00',
          closingTime: '23:59',
          courts: [{ id: 'c1', name: 'Cancha 1' }],
        },
      },
      {
        collection: 'users',
        id: 'cli_e2e',
        data: {
          id: 'cli_e2e',
          complexId,
          name: 'Ana Test',
          phone: '1144445555',
          debt: 0,
        },
      },
      {
        collection: 'products',
        id: 'prod_e2e',
        data: {
          id: 'prod_e2e',
          complexId,
          name: 'Gatorade',
          price: 2500,
          stock: 10,
          batches: [{ id: 'batch_1', quantity: 10, remainingQuantity: 10, unitCost: 1200 }],
        },
      },
    ]);

    const fsSync = loadTsModuleWithMocks(FIRESTORE_SYNC_PATH, env.firestoreMocks);

    // 1. Booking create -> update -> register payment -> getOperationById -> permanent delete
    const bookingId = await fsSync.createBookingInFirestore({
      complexId,
      courtId: 'c1',
      courtName: 'Cancha 1',
      date: '2026-08-20',
      startTime: '18:00',
      endTime: '19:00',
      durationMinutes: 60,
      price: 20000,
      deposit: 5000,
      paymentMethod: 'cash',
      userId: 'cli_e2e',
      userName: 'Ana Test',
      userPhone: '1144445555',
      createdSource: 'complejo',
    });
    assert.ok(bookingId);
    assert.equal(env.store.get(`bookings/${bookingId}`)?.price, 20000);

    const opFromBooking = await fsSync.getOperationById(`${bookingId}-booking`, complexId);
    assert.equal(opFromBooking?.bookingId, bookingId);
    assert.equal(opFromBooking?.totalCollected, 5000);

    await fsSync.registerBookingPaymentInFirestore({
      bookingId,
      complexId,
      amount: 15000,
      paymentMethod: 'transfer',
      operatorId: 'op_test',
      idempotencyKey: 'pay_e2e_1',
    });
    assert.equal(env.store.get(`bookings/${bookingId}`)?.paymentStatus, 'pagado');

    await fsSync.updateBookingInFirestore(bookingId, {
      notes: 'Nota actualizada Bloque 4',
    });
    assert.equal(env.store.get(`bookings/${bookingId}`)?.notes, 'Nota actualizada Bloque 4');

    const delBookingRes = await fsSync.permanentlyDeleteBookingInFirestore(bookingId);
    assert.equal(delBookingRes.success, true);
    assert.equal(env.store.has(`bookings/${bookingId}`), false);
    assert.equal(env.store.has(`operations/${bookingId}-booking`), false);

    // 2. POS Sale -> Operation Payment -> Permanent Delete (with FIFO stock reversal)
    const saleOpRes = await fsSync.createOperationWithInitialPayment({
      complexId,
      operationType: 'pos_sale',
      contractualAmount: 5000,
      operatorId: 'op_pos',
      responsibleType: 'user',
      userId: 'cli_e2e',
      clientId: 'cli_e2e',
      userName: 'Ana Test',
      clientName: 'Ana Test',
      userPhone: '1144445555',
      idempotencyKey: 'pos_e2e_1',
      items: [{ productId: 'prod_e2e', name: 'Gatorade', quantity: 2, unitPrice: 2500, subtotal: 5000 }],
      initialPayments: [{ amount: 2000, paymentMethod: 'cash', idempotencyKey: 'pos_pay_1' }],
      assignToCurrentAccount: true,
    });
    assert.equal(saleOpRes.operationId.length > 0, true);
    assert.equal(env.store.get('products/prod_e2e')?.stock, 8);
    assert.equal(env.store.get('users/cli_e2e')?.debt, 3000);

    await fsSync.registerOperationPayment({
      complexId,
      operationId: saleOpRes.operationId,
      amount: 3000,
      paymentMethod: 'transfer',
      operatorId: 'op_pos',
      idempotencyKey: 'pos_pay_2',
    });
    assert.equal(env.store.get(`operations/${saleOpRes.operationId}`)?.paymentStatus, 'paid');
    assert.equal(env.store.get('users/cli_e2e')?.debt, 0);

    await fsSync.permanentlyDeleteFinancialRecordInFirestore({
      complexId,
      operationId: saleOpRes.operationId,
    });
    assert.equal(env.store.has(`operations/${saleOpRes.operationId}`), false);
    assert.equal(env.store.get('products/prod_e2e')?.stock, 10);

    // 3. Booking cancelWithPolicy round-trip
    const cancelBkId = await fsSync.createBookingInFirestore({
      complexId,
      courtId: 'c1',
      courtName: 'Cancha 1',
      date: '2026-08-21',
      startTime: '20:00',
      endTime: '21:00',
      durationMinutes: 60,
      price: 18000,
      deposit: 6000,
      paymentMethod: 'cash',
      userId: 'cli_e2e',
      userName: 'Ana Test',
      userPhone: '1144445555',
      createdSource: 'complejo',
    });
    const cancelRes = await fsSync.cancelBookingWithPolicy({
      complexId,
      bookingId: cancelBkId,
      operatorId: 'op_cancel',
      refundChoice: 'full',
      refundPaymentMethod: 'cash',
      idempotencyKey: 'cancel_e2e_1',
      reason: 'Lluvia',
    });
    assert.equal(cancelRes.success, true);
    assert.equal(cancelRes.refundAmount, 6000);
    assert.equal(env.store.get(`bookings/${cancelBkId}`)?.status, 'cancelado');

    fsSync.clearFirestoreSyncSessionState();
  });
});
