import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  BookingQueryError,
  fetchBookingsInDateRange,
  getCachedBookingsCoveringRange,
  getCachedFullComplexBookings,
  invalidateBookingsCache,
  markBookingsCacheStale,
  resetBookingsQueryStateForTests,
  storeFullComplexBookingsCache,
  storeRetainedRangeSnapshot,
  subscribeToBookingsCacheInvalidation,
  subscribeToBookingsInDateRange,
  type BookingQueryAdapter,
} from '../src/lib/bookings';
import {
  computeRetentionCohorts,
  computeRetentionCohortsFromDirectory,
  fetchAnalyticsCohortBookings,
} from '../src/lib/analyticsCohortQueries';
import { fetchCrmComplexBookings } from '../src/lib/crmQueries';
import { fetchUserDetailBookings } from '../src/lib/userDetailQueries';
import { buildCrmActivityIndex } from '../src/lib/crmActivityIndex';
import {
  fetchFinanceWindowData,
  getFinanceCacheStats,
  invalidateFinanceCache,
  resetFinanceQueryStateForTests,
  subscribeToFinanceCacheInvalidation,
  type FinanceQueryAdapter,
} from '../src/lib/financeQueries';
import * as firestoreSyncModule from '../src/lib/firestoreSync';
import type { User } from '../src/types';

interface SeedDoc {
  id: string;
  data: Record<string, any>;
}

interface QueryConstraintRecord {
  type: 'where' | 'orderBy' | 'limit' | 'startAfter';
  args: any[];
}

function createStage8BookingsAdapter(
  initialDocs: SeedDoc[],
  options?: {
    delayMs?: number;
    failOnPage?: number;
    failError?: any;
  }
) {
  const docs = new Map<string, Record<string, any>>();
  for (const d of initialDocs) {
    docs.set(d.id, { ...d.data });
  }

  let delayMs = options?.delayMs ?? 0;
  let failOnPage = options?.failOnPage ?? 0;
  let failError = options?.failError ?? null;
  let getDocsCount = 0;
  let totalDocsRead = 0;
  const recordedQueries: QueryConstraintRecord[][] = [];
  const activeListeners = new Map<
    number,
    {
      constraints: QueryConstraintRecord[];
      onNext: (snap: any) => void;
    }
  >();
  let nextListenerId = 1;

  function toComparableValue(val: any): any {
    if (val && typeof val === 'object' && typeof val.toMillis === 'function') {
      return val.toMillis();
    }
    return val;
  }

  function evaluateConstraints(constraints: QueryConstraintRecord[]) {
    const wheres = constraints.filter((c) => c.type === 'where');
    const orders = constraints.filter((c) => c.type === 'orderBy');
    const startAfterC = constraints.find((c) => c.type === 'startAfter');
    const limitC = constraints.find((c) => c.type === 'limit');

    let rows = Array.from(docs.entries()).map(([id, data]) => ({ id, data: { ...data } }));

    for (const w of wheres) {
      const [field, op, value] = w.args;
      rows = rows.filter((r) => {
        const rawVal = field === '__name__' ? r.id : r.data[field];
        if (rawVal === undefined || rawVal === null) return false;
        const a = toComparableValue(rawVal);
        const b = toComparableValue(value);
        if (op === '==') return a === b;
        if (op === '>=') return a >= b;
        if (op === '<=') return a <= b;
        if (op === '>') return a > b;
        if (op === '<') return a < b;
        if (op === 'in') return Array.isArray(value) && value.includes(rawVal);
        return false;
      });
    }

    if (orders.length > 0) {
      const [orderField, dir] = orders[0].args;
      const mult = dir === 'desc' ? -1 : 1;
      rows.sort((a, b) => {
        const av = toComparableValue(orderField === '__name__' ? a.id : a.data[orderField]);
        const bv = toComparableValue(orderField === '__name__' ? b.id : b.data[orderField]);
        if (av === bv) return (a.id < b.id ? -1 : a.id > b.id ? 1 : 0) * mult;
        return (av < bv ? -1 : 1) * mult;
      });
    } else {
      rows.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    }

    if (startAfterC) {
      const cursorSnap = startAfterC.args[0];
      const cursorId = String(cursorSnap?.id ?? '');
      const idx = rows.findIndex((r) => r.id === cursorId);
      if (idx >= 0) {
        rows = rows.slice(idx + 1);
      }
    }

    if (limitC) {
      rows = rows.slice(0, Number(limitC.args[0]));
    }

    return rows;
  }

  function makeSnap(rows: Array<{ id: string; data: Record<string, any> }>) {
    const docSnaps = rows.map((r) => ({
      id: r.id,
      exists: () => true,
      data: () => ({ ...r.data }),
    }));
    return {
      docs: docSnaps,
      empty: docSnaps.length === 0,
      size: docSnaps.length,
      metadata: { fromCache: false },
      forEach: (cb: (d: any) => void) => docSnaps.forEach(cb),
    };
  }

  const adapter: BookingQueryAdapter = {
    db: {} as any,
    collection: (_db, colPath) => ({ path: colPath }) as any,
    doc: (_db, _colPath, id) => ({ id }) as any,
    query: (_target, ...constraints) => ({ constraints: constraints as any }) as any,
    where: (fieldPath, opStr, value) => ({ type: 'where', args: [fieldPath, opStr, value] }) as any,
    orderBy: (fieldPath, dir) => ({ type: 'orderBy', args: [fieldPath, dir ?? 'asc'] }) as any,
    limit: (n) => ({ type: 'limit', args: [n] }) as any,
    startAfter: (snap) => ({ type: 'startAfter', args: [snap] }) as any,
    documentId: () => '__name__',
    getDoc: async (ref: any) => {
      const id = String(ref?.id ?? '');
      const raw = docs.get(id);
      return {
        id,
        exists: () => Boolean(raw),
        data: () => (raw ? { ...raw } : undefined),
      } as any;
    },
    getDocs: async (q: any) => {
      const constraints = (q?.constraints ?? []) as QueryConstraintRecord[];
      recordedQueries.push(constraints);
      getDocsCount += 1;
      if (delayMs > 0) {
        await new Promise((r) => setTimeout(r, delayMs));
      }
      if (failOnPage > 0 && getDocsCount === failOnPage) {
        throw failError ?? { code: 'unavailable', message: 'Injected Stage 8 page failure' };
      }
      const rows = evaluateConstraints(constraints);
      totalDocsRead += rows.length;
      return makeSnap(rows) as any;
    },
    onSnapshot: (q: any, onNext: any) => {
      const constraints = (q?.constraints ?? []) as QueryConstraintRecord[];
      const id = nextListenerId++;
      activeListeners.set(id, { constraints, onNext });
      queueMicrotask(() => {
        if (!activeListeners.has(id)) return;
        const rows = evaluateConstraints(constraints);
        totalDocsRead += rows.length;
        onNext(makeSnap(rows));
      });
      return () => {
        activeListeners.delete(id);
      };
    },
  };

  return {
    adapter,
    docs,
    setDelayMs: (ms: number) => {
      delayMs = ms;
    },
    setFailure: (page: number, err?: any) => {
      failOnPage = page;
      failError = err ?? null;
    },
    getStats: () => ({
      getDocsCount,
      totalDocsRead,
      recordedQueries,
      activeListenerCount: activeListeners.size,
    }),
    resetStats: () => {
      getDocsCount = 0;
      totalDocsRead = 0;
      recordedQueries.length = 0;
    },
    emitLiveMutation: (mutator: (d: Map<string, Record<string, any>>) => void) => {
      mutator(docs);
      for (const listener of activeListeners.values()) {
        const rows = evaluateConstraints(listener.constraints);
        totalDocsRead += rows.length;
        listener.onNext(makeSnap(rows));
      }
    },
  };
}

function createStage8FinanceAdapter(initialCollections: {
  operations?: SeedDoc[];
  financial_movements?: SeedDoc[];
  transactions?: SeedDoc[];
}) {
  const store = new Map<string, Map<string, Record<string, any>>>([
    ['operations', new Map((initialCollections.operations ?? []).map((d) => [d.id, { ...d.data }]))],
    [
      'financial_movements',
      new Map((initialCollections.financial_movements ?? []).map((d) => [d.id, { ...d.data }])),
    ],
    ['transactions', new Map((initialCollections.transactions ?? []).map((d) => [d.id, { ...d.data }]))],
  ]);

  const queryCallsByCollection = new Map<string, number>();

  function toMillisOrStr(val: any): string | number {
    if (val && typeof val === 'object' && typeof val.toMillis === 'function') {
      return val.toMillis();
    }
    return val;
  }

  const adapter: FinanceQueryAdapter = {
    db: {} as any,
    collection: (_db, colPath) => ({ path: colPath }) as any,
    doc: (_db, colPath, id) => ({ path: colPath, id }) as any,
    query: (target: any, ...constraints) => ({
      collectionName: target?.path,
      constraints,
    }) as any,
    where: (fieldPath, opStr, value) => ({ type: 'where', args: [fieldPath, opStr, value] }) as any,
    orderBy: (fieldPath, dir) => ({ type: 'orderBy', args: [fieldPath, dir ?? 'asc'] }) as any,
    limit: (n) => ({ type: 'limit', args: [n] }) as any,
    startAfter: (snap) => ({ type: 'startAfter', args: [snap] }) as any,
    timestampFromMillis: (ms: number) => ({
      toMillis: () => ms,
      toDate: () => new Date(ms),
    }) as any,
    getDoc: async (ref: any) => {
      const col = store.get(String(ref?.path));
      const raw = col?.get(String(ref?.id));
      return {
        id: String(ref?.id ?? ''),
        exists: () => Boolean(raw),
        data: () => (raw ? { ...raw } : undefined),
      } as any;
    },
    getDocs: async (q: any) => {
      const colName = String(q?.collectionName ?? '');
      queryCallsByCollection.set(colName, (queryCallsByCollection.get(colName) ?? 0) + 1);
      const col = store.get(colName) ?? new Map();
      let rows = Array.from(col.entries()).map(([id, data]) => ({ id, data: { ...data } }));
      for (const c of (q?.constraints ?? []) as QueryConstraintRecord[]) {
        if (c.type !== 'where') continue;
        const [field, op, val] = c.args;
        rows = rows.filter((r) => {
          const rv = r.data[field];
          if (rv === undefined || rv === null) return false;
          const a = toMillisOrStr(rv);
          const b = toMillisOrStr(val);
          if (typeof a !== typeof b && (op === '>=' || op === '<=' || op === '<' || op === '>')) {
            // Igual que Firestore: queries Timestamp no machean strings ISO y viceversa
            return false;
          }
          if (op === '==') return a === b;
          if (op === '>=') return a >= b;
          if (op === '<=') return a <= b;
          if (op === '>') return a > b;
          if (op === '<') return a < b;
          return false;
        });
      }
      const docSnaps = rows.map((r) => ({
        id: r.id,
        exists: () => true,
        data: () => ({ ...r.data }),
      }));
      return {
        docs: docSnaps,
        empty: docSnaps.length === 0,
        size: docSnaps.length,
        metadata: { fromCache: false },
        forEach: (cb: (d: any) => void) => docSnaps.forEach(cb),
      } as any;
    },
    onSnapshot: () => () => {},
  };

  return {
    adapter,
    getCallCounts: () => ({
      operations: queryCallsByCollection.get('operations') ?? 0,
      financial_movements: queryCallsByCollection.get('financial_movements') ?? 0,
      transactions: queryCallsByCollection.get('transactions') ?? 0,
    }),
    resetCounts: () => queryCallsByCollection.clear(),
  };
}

test('Stage 8 A: Retiro definitivo de suscripción global subscribeToBookings/activeBookings y código obsoleto', () => {
  const root = process.cwd();
  const appSrc = fs.readFileSync(path.join(root, 'src/App.tsx'), 'utf8');
  const firestoreSyncSrc = fs.readFileSync(path.join(root, 'src/lib/firestoreSync.ts'), 'utf8');
  const analyticsHookSrc = fs.readFileSync(path.join(root, 'src/modules/analytics/useCohortBookings.ts'), 'utf8');
  const analyticsQueriesSrc = fs.readFileSync(path.join(root, 'src/lib/analyticsCohortQueries.ts'), 'utf8');
  const complexBookingsQuerySrc = fs.readFileSync(
    path.join(root, 'src/lib/bookings/complexBookingsQuery.ts'),
    'utf8'
  );
  const indexesJson = JSON.parse(fs.readFileSync(path.join(root, 'firestore.indexes.json'), 'utf8'));

  // 1. App.tsx ya no importa ni usa subscribeToBookings ni mantiene estado global activeBookings
  assert.doesNotMatch(appSrc, /subscribeToBookings\s*\(/);
  assert.doesNotMatch(appSrc, /\bsubscribeToBookings\b/);
  assert.doesNotMatch(appSrc, /const \[activeBookings,\s*setActiveBookings\]/);
  assert.doesNotMatch(appSrc, /setActiveBookings\(/);

  // 2. RetentionStats y AnalyticsView usan useCohortDirectory + computeRetentionCohortsFromDirectory bajo demanda
  assert.match(appSrc, /useCohortDirectory\s*\(/);
  assert.match(appSrc, /computeRetentionCohortsFromDirectory\s*\(/);
  assert.doesNotMatch(analyticsHookSrc, /\bonSnapshot\s*\(/);
  assert.doesNotMatch(analyticsQueriesSrc, /\bonSnapshot\s*\(/);
  assert.match(analyticsQueriesSrc, /fetchDirectoryCohortUsers/);
  assert.match(complexBookingsQuerySrc, /getCachedFullComplexBookings/);
  assert.match(complexBookingsQuerySrc, /storeFullComplexBookingsCache/);

  // 3. firestoreSync.ts retiró subscribeToBookings, sharedSubscribeBookings y getCachedBookingsForComplex
  assert.equal((firestoreSyncModule as any).subscribeToBookings, undefined);
  assert.equal((firestoreSyncModule as any).getCachedBookingsForComplex, undefined);
  assert.doesNotMatch(firestoreSyncSrc, /const sharedSubscribeBookings\s*=/);
  assert.doesNotMatch(firestoreSyncSrc, /export function subscribeToBookings\b/);
  assert.doesNotMatch(firestoreSyncSrc, /export function getCachedBookingsForComplex\b/);
  assert.match(firestoreSyncSrc, /getCachedFullComplexBookings\(/);

  // 4. firestore.indexes.json contiene los índices base (bookings/operations/financial_movements/transactions) además de los índices de Usuarios/Clientes e inventario
  const bookingIndexes = (indexesJson.indexes || []).filter((i: any) => i.collectionGroup === 'bookings');
  const coreIndexes = (indexesJson.indexes || []).filter(
    (i: any) =>
      !['complex_user_directory', 'complex_user_stats_members', 'users'].includes(
        String(i.collectionGroup || '')
      )
  );
  assert.ok(bookingIndexes.length >= 3);
  assert.ok(coreIndexes.length >= 7);
  assert.ok(
    bookingIndexes.some(
      (i: any) =>
        Array.isArray(i.fields) &&
        i.fields.length === 3 &&
        i.fields[0]?.fieldPath === 'complexId' &&
        i.fields[1]?.fieldPath === 'status' &&
        i.fields[2]?.fieldPath === 'date' &&
        i.fields[2]?.order === 'DESCENDING'
    )
  );
});

test('Stage 8 B: Analytics & RetentionStats paridad 100%, legacy sin date, timezone DST/UTC, canceladas/jogo, aislamiento por complejo y overflow pagination', async () => {
  resetBookingsQueryStateForTests();

  const complexId = 'comp_analytics_a';
  const complexDoc = { id: complexId, timeZone: 'America/Argentina/Buenos_Aires' };

  const users: User[] = [
    // Usuario alta Enero 2026
    { id: 'u1', name: 'Camila', email: '', phone: '1155001100', created_at: '2026-01-10T15:00:00Z' } as any,
    // Usuario alta fin de mes UTC límite: 2026-02-01T02:00:00Z == 2026-01-31 23:00 en AR (-03:00) -> Enero 2026!
    { id: 'u2', name: 'Tomas', email: '', phone: '1155002200', acquisitionDate: '2026-02-01T02:00:00Z' } as any,
    // Usuario alta Febrero 2026
    { id: 'u3', name: 'Lucia', email: '', phone: '1155003300', createdAt: '2026-02-05T12:00:00Z' } as any,
  ];

  // Oráculo histórico completo del complejo A (mezcla complejo, jogo, cancelada, legacy sin date, límite TZ)
  const rawDocsComplexA: SeedDoc[] = [
    {
      id: 'bk_1',
      data: {
        complexId,
        userId: 'u1',
        date: '2026-02-12',
        startTime: '19:00',
        status: 'jugado',
        createdSource: 'complejo',
      },
    },
    {
      // Reserva Jogo en Marzo (M2 de cohorte Enero)
      id: 'bk_2',
      data: {
        complexId,
        host_id: 'u2',
        date: '2026-03-15',
        startTime: '20:00',
        status: 'confirmado',
        createdSource: 'jogo',
      },
    },
    {
      // Reserva legacy SIN campo `date`, pero con `startAt` en 2026-04-01T01:30:00Z (= 2026-03-31 22:30 AR -> Marzo M1 para u3)
      id: 'bk_legacy_tz',
      data: {
        complexId,
        userId: 'u3',
        startAt: '2026-04-01T01:30:00Z',
        endAt: '2026-04-01T02:30:00Z',
        durationMinutes: 60,
        status: 'jugado',
        createdSource: 'complejo',
      },
    },
    {
      // Reserva cancelada en Abril (M3 de cohorte Enero; computeCohorts histórico la incluye igual que antes)
      id: 'bk_cancelled',
      data: {
        complexId,
        userId: 'u1',
        date: '2026-04-10',
        startTime: '18:00',
        status: 'cancelado',
        createdSource: 'complejo',
      },
    },
  ];

  // +460 docs adicionales paginados (>400, >200 pageSize) y docs de otro complejo para probar aislamiento
  const overflowDocs: SeedDoc[] = [];
  for (let i = 1; i <= 460; i++) {
    overflowDocs.push({
      id: `bk_over_${String(i).padStart(4, '0')}`,
      data: {
        complexId,
        userId: 'other_user',
        date: '2026-01-20',
        startTime: '10:00',
        status: 'confirmado',
        createdSource: i % 2 === 0 ? 'jogo' : 'complejo',
      },
    });
  }
  const foreignDocs: SeedDoc[] = [
    {
      id: 'bk_foreign_1',
      data: {
        complexId: 'comp_other_b',
        userId: 'u1',
        date: '2026-03-20',
        startTime: '21:00',
        status: 'jugado',
      },
    },
  ];

  const env = createStage8BookingsAdapter([...rawDocsComplexA, ...overflowDocs, ...foreignDocs]);
  const partialEvents: Array<{ count: number; pages: number; completeness: string }> = [];

  const result = await fetchAnalyticsCohortBookings({
    complexId,
    complexDoc,
    fastLimit: 250,
    pageSize: 150,
    adapter: env.adapter,
    onPartialProgress: (snap) => {
      partialEvents.push({
        count: snap.bookings.length,
        pages: snap.pagesFetched,
        completeness: snap.completeness,
      });
    },
  });

  // Debe paginar en 3 páginas (250 + 150 + 64 = 464 docs de comp_analytics_a), excluyendo comp_other_b
  assert.equal(result.bookings.length, 464);
  assert.equal(result.metrics.completeness, 'complete');
  assert.equal(result.metrics.strategy, 'doc_id_cursor_paginated');
  assert.equal(result.metrics.usedOverflowPagination, true);
  assert.equal(result.metrics.pagesFetched, 3);
  assert.ok(result.bookings.every((b: any) => b.complexId === complexId));

  // Emisiones intermedias explícitamente marcadas como 'partial'
  assert.equal(partialEvents.length, 2);
  assert.equal(partialEvents[0].completeness, 'partial');
  assert.equal(partialEvents[0].count, 250);
  assert.equal(partialEvents[1].completeness, 'partial');
  assert.equal(partialEvents[1].count, 400);

  // Paridad 100% exacta contra el oráculo completo (todos los docs del complejo A formateados)
  const cohortsFromQuery = computeRetentionCohorts(users, result.bookings, complexDoc);
  assert.equal(cohortsFromQuery.length, 2); // 2026-02 y 2026-01 (u2 02:00Z cuenta como Enero en AR)
  const janCohort = cohortsFromQuery.find((c) => c.monthKey === '2026-01');
  const febCohort = cohortsFromQuery.find((c) => c.monthKey === '2026-02');
  assert.ok(janCohort);
  assert.ok(febCohort);
  assert.equal(janCohort.newUsers, 2);
  // u1 en Febrero -> 1/2 = 50%
  assert.equal(janCohort.m1, 50);
  // u2 (Jogo) en Marzo -> 1/2 = 50%
  assert.equal(janCohort.m2, 50);
  // u1 en Abril -> 1/2 = 50%
  assert.equal(janCohort.m3, 50);
  // u3 con legacy sin date en 2026-04-01T01:30:00Z (Marzo en AR) -> 1/1 = 100% M1
  assert.equal(febCohort.newUsers, 1);
  assert.equal(febCohort.m1, 100);

  // Segunda consulta sin invalidación reutiliza la caché compartida con 0 lecturas
  env.resetStats();
  const cachedResult = await fetchAnalyticsCohortBookings({
    complexId,
    complexDoc,
    adapter: env.adapter,
  });
  assert.equal(cachedResult.metrics.fromCache, true);
  assert.equal(cachedResult.metrics.docsRead, 0);
  assert.equal(cachedResult.bookings.length, 464);

  // Volumen > 1000 docs (1050 docs en comp_large)
  const largeDocs: SeedDoc[] = Array.from({ length: 1050 }, (_, idx) => ({
    id: `lg_${String(idx + 1).padStart(4, '0')}`,
    data: {
      complexId: 'comp_large',
      userId: 'u_large',
      date: '2026-05-01',
      startTime: '12:00',
      status: 'jugado',
    },
  }));
  const largeEnv = createStage8BookingsAdapter(largeDocs);
  const largeRes = await fetchAnalyticsCohortBookings({
    complexId: 'comp_large',
    fastLimit: 400,
    pageSize: 200,
    adapter: largeEnv.adapter,
  });
  assert.equal(largeRes.bookings.length, 1050);
  // Pág 1: 400, Pág 2: 200, Pág 3: 200, Pág 4: 200, Pág 5: 50 => 5 páginas
  assert.equal(largeRes.metrics.pagesFetched, 5);
  assert.equal(largeRes.metrics.completeness, 'complete');
});

test('Stage 8 B2: Error en página intermedia y AbortSignal en Analytics no contaminan caché ni producen fallbacks silenciosos', async () => {
  resetBookingsQueryStateForTests();

  const docs: SeedDoc[] = Array.from({ length: 25 }, (_, i) => ({
    id: `err_bk_${String(i + 1).padStart(2, '0')}`,
    data: { complexId: 'comp_err', date: '2026-05-01', status: 'confirmado' },
  }));

  // 1. Error en página 2
  const errEnv = createStage8BookingsAdapter(docs, { failOnPage: 2 });
  await assert.rejects(
    () =>
      fetchAnalyticsCohortBookings({
        complexId: 'comp_err',
        fastLimit: 10,
        pageSize: 10,
        adapter: errEnv.adapter,
      }),
    (err: any) => err instanceof BookingQueryError && err.operation === 'fetch_analytics_bookings'
  );
  // Nunca guarda instantánea parcial en caché completa
  assert.equal(getCachedFullComplexBookings('comp_err').hit, false);
  // Nunca guarda manual parcial explícita
  assert.equal(
    storeFullComplexBookingsCache({
      complexId: 'comp_err',
      rawDocs: [{ id: 'x' }],
      completeness: 'partial',
    }),
    false
  );

  // 2. AbortController y deduplicación concurrente
  const docsAbort: SeedDoc[] = Array.from({ length: 25 }, (_, i) => ({
    id: `abort_bk_${String(i + 1).padStart(2, '0')}`,
    data: { complexId: 'comp_abort', date: '2026-05-01', status: 'confirmado' },
  }));
  const slowEnv = createStage8BookingsAdapter(docsAbort, { delayMs: 25 });
  const c1 = new AbortController();
  const c2 = new AbortController();

  const p1 = fetchAnalyticsCohortBookings({
    complexId: 'comp_abort',
    fastLimit: 10,
    pageSize: 10,
    signal: c1.signal,
    adapter: slowEnv.adapter,
  });
  const p2 = fetchAnalyticsCohortBookings({
    complexId: 'comp_abort',
    fastLimit: 10,
    pageSize: 10,
    signal: c2.signal,
    adapter: slowEnv.adapter,
  });

  c1.abort();
  await assert.rejects(() => p1, (e: any) => e?.name === 'AbortError');
  // p2 sigue compartiendo el mismo vuelo sin duplicar página 1 y termina OK
  const res2 = await p2;
  assert.equal(res2.bookings.length, 25);
  assert.equal(getCachedFullComplexBookings('comp_abort').hit, true);
});

test('Stage 8 C1: Caché compartida bidireccional entre CRM, UserDetailModal y AnalyticsView/RetentionStats + aislamiento estricto de rangos parciales', async () => {
  resetBookingsQueryStateForTests();

  const complexId = 'comp_shared_domain';
  const seedDocs: SeedDoc[] = [
    {
      id: 'b_std',
      data: {
        complexId,
        userId: 'u_main',
        userName: 'Juan',
        userPhone: '1155667788',
        date: '2026-05-10',
        startTime: '18:00',
        status: 'confirmado',
      },
    },
    {
      id: 'b_legacy_no_date',
      data: {
        complexId,
        userId: 'u_main',
        startAt: '2025-11-05T20:00:00Z',
        status: 'jugado',
      },
    },
  ];
  const env = createStage8BookingsAdapter(seedDocs);

  // Guardar primero un rango acotado (Agenda / Finanzas) -> NO debe habilitar caché full-complex
  storeRetainedRangeSnapshot({
    complexId,
    range: { startDate: '2026-05-01', endDate: '2026-05-31' },
    rawDocs: [seedDocs[0].data ? { id: seedDocs[0].id, ...seedDocs[0].data } : { id: 'b_std' }],
    retainedAtMs: Date.now(),
  });
  assert.equal(getCachedFullComplexBookings(complexId).hit, false);

  // Flujo 1: Analytics/Retention hidrata primero -> CRM y UserDetailModal consumen 0 lecturas
  const analyticsRes = await fetchAnalyticsCohortBookings({
    complexId,
    adapter: env.adapter,
  });
  assert.equal(analyticsRes.metrics.fromCache, false);
  assert.equal(analyticsRes.bookings.length, 2);

  env.resetStats();
  const crmRes = await fetchCrmComplexBookings({
    complexId,
    adapter: env.adapter,
  });
  assert.equal(crmRes.metrics.fromCache, true);
  assert.equal(crmRes.metrics.docsRead, 0);
  assert.equal(crmRes.bookings.length, 2);

  const detailRes = await fetchUserDetailBookings({
    complexId,
    adapter: env.adapter,
  });
  assert.equal(detailRes.metrics.fromCache, true);
  assert.equal(detailRes.metrics.docsRead, 0);
  assert.equal(detailRes.bookings.length, 2);
  assert.equal(env.getStats().getDocsCount, 0);

  // Verificar paridad CRM con caché compartida (incluye b_legacy_no_date)
  const users: User[] = [
    { id: 'u_main', complexId, name: 'Juan', email: '', phone: '1155667788', totalBookings: 0 } as any,
  ];
  const crmIndex = buildCrmActivityIndex(users, crmRes.bookings, complexId, new Date('2026-05-12T12:00:00Z'));
  assert.equal(crmIndex.userMetricsMap.get('u_main')?.reservas, 2);

  // Invalidación por mutación borra la caché compartida y dispara eventos
  let invalidationCount = 0;
  const unsub = subscribeToBookingsCacheInvalidation(complexId, () => {
    invalidationCount += 1;
  });
  invalidateBookingsCache(complexId, { reason: 'booking_updated' });
  unsub();
  assert.equal(invalidationCount, 1);
  assert.equal(getCachedFullComplexBookings(complexId).hit, false);

  // Flujo 2 (inverso): UserDetailModal hidrata primero -> CRM y Analytics consumen 0 lecturas
  env.resetStats();
  const detail2 = await fetchUserDetailBookings({ complexId, adapter: env.adapter });
  assert.equal(detail2.metrics.fromCache, false);
  assert.equal(env.getStats().getDocsCount, 1);

  env.resetStats();
  const crm2 = await fetchCrmComplexBookings({ complexId, adapter: env.adapter });
  const analytics2 = await fetchAnalyticsCohortBookings({ complexId, adapter: env.adapter });
  assert.equal(crm2.metrics.fromCache, true);
  assert.equal(crm2.metrics.docsRead, 0);
  assert.equal(analytics2.metrics.fromCache, true);
  assert.equal(analytics2.metrics.docsRead, 0);
  assert.equal(env.getStats().getDocsCount, 0);

  // markBookingsCacheStale marca como stale e impide falsa frescura
  markBookingsCacheStale(complexId);
  assert.equal(getCachedFullComplexBookings(complexId).hit, false);
});

test('Stage 8 C2: fetchBookingsInDateRange con cobertura parcial consulta únicamente missingRanges y combina sin duplicados ni pérdida de deletes en listener activo', async () => {
  resetBookingsQueryStateForTests();

  const complexId = 'comp_gap_fill';
  const env = createStage8BookingsAdapter([
    { id: 'd_01', data: { complexId, date: '2026-05-01', startTime: '10:00', status: 'confirmado' } },
    { id: 'd_02', data: { complexId, date: '2026-05-03', startTime: '11:00', status: 'confirmado' } },
    { id: 'd_05', data: { complexId, date: '2026-05-05', startTime: '14:00', status: 'confirmado' } },
    { id: 'd_08', data: { complexId, date: '2026-05-08', startTime: '16:00', status: 'confirmado' } },
    { id: 'd_12', data: { complexId, date: '2026-05-12', startTime: '18:00', status: 'confirmado' } },
  ]);

  // 1. Agenda abre listener activo para 2026-05-04..2026-05-10
  let latestAgendaCount = 0;
  const unsubAgenda = subscribeToBookingsInDateRange(
    complexId,
    '2026-05-04',
    '2026-05-10',
    (items) => {
      latestAgendaCount = items.length;
    },
    { adapter: env.adapter }
  );
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(latestAgendaCount, 2); // d_05 y d_08

  // Simular eliminación en tiempo real en listener activo (d_08 borrada)
  env.emitLiveMutation((docsMap) => {
    docsMap.delete('d_08');
  });
  assert.equal(latestAgendaCount, 1);

  env.resetStats();

  // 2. Otro módulo pide rango extendido [2026-05-01..2026-05-12]:
  //    Cobertura parcial -> debe consultar ONLY [2026-05-01..2026-05-03] y [2026-05-11..2026-05-12],
  //    NO re-leer 2026-05-04..2026-05-10, y NO resucitar d_08 borrada.
  const partialCheck = getCachedBookingsCoveringRange(complexId, '2026-05-01', '2026-05-12');
  assert.equal(partialCheck.coverage.status, 'partial');
  assert.deepEqual(partialCheck.coverage.missingRanges, [
    { startDate: '2026-05-01', endDate: '2026-05-03' },
    { startDate: '2026-05-11', endDate: '2026-05-12' },
  ]);

  const extended = await fetchBookingsInDateRange(complexId, '2026-05-01', '2026-05-12', {
    adapter: env.adapter,
  });

  // 2 queries acotadas solo para los 2 gaps (2026-05-01..03 y 2026-05-11..12)
  assert.equal(env.getStats().getDocsCount, 2);
  assert.deepEqual(
    extended.bookings.map((b) => b.id).sort(),
    ['d_01', 'd_02', 'd_05', 'd_12']
  );

  // 3. Reconsulta del mismo rango -> 100% cache hit (0 lecturas)
  env.resetStats();
  const second = await fetchBookingsInDateRange(complexId, '2026-05-01', '2026-05-12', {
    adapter: env.adapter,
  });
  assert.equal(second.fromCache, true);
  assert.equal(env.getStats().getDocsCount, 0);
  assert.deepEqual(
    second.bookings.map((b) => b.id).sort(),
    ['d_01', 'd_02', 'd_05', 'd_12']
  );

  unsubAgenda();
});

test('Stage 8 C3: Reutilización compartida en dominio Finanzas entre ReportsModal, FinanceView y bookingQueryCache', async () => {
  resetBookingsQueryStateForTests();
  resetFinanceQueryStateForTests();

  const complexId = 'comp_shared_fin';
  const timeZone = 'America/Argentina/Buenos_Aires';
  const startMs = Date.parse('2026-05-04T03:00:00.000Z'); // 2026-05-04 00:00 AR
  const endMs = Date.parse('2026-05-11T02:59:59.999Z');   // 2026-05-10 23:59 AR

  const bookingEnv = createStage8BookingsAdapter([
    {
      id: 'bk_fin_1',
      data: {
        complexId,
        date: '2026-05-06',
        startTime: '19:00',
        status: 'jugado',
        price: 20000,
      },
    },
  ]);

  const financeEnv = createStage8FinanceAdapter({
    operations: [
      {
        id: 'op_1',
        data: {
          complexId,
          createdAt: '2026-05-06T15:00:00.000Z',
          contractualAmount: 20000,
          totalCollected: 20000,
          amountPending: 0,
        },
      },
    ],
    financial_movements: [
      {
        id: 'mov_1',
        data: {
          complexId,
          effectiveDate: '2026-05-06T15:00:00.000Z',
          amount: 20000,
          flow: 'income',
        },
      },
    ],
    transactions: [
      {
        id: 'tx_1',
        data: {
          complexId,
          createdAt: '2026-05-05T14:00:00.000Z',
          total: 5000,
        },
      },
    ],
  });

  // 1. Agenda ya pre-hidrató el rango acolchado 2026-05-03..2026-05-11
  await fetchBookingsInDateRange(complexId, '2026-05-03', '2026-05-11', {
    adapter: bookingEnv.adapter,
  });
  bookingEnv.resetStats();

  // 2. ReportsModal ejecuta fetchFinanceWindowData con includeBookings: false
  const reportRes = await fetchFinanceWindowData({
    complexId,
    startMs,
    endMs,
    timeZone,
    includeBookings: false,
    includeLegacyTransactions: true,
    adapter: financeEnv.adapter,
    bookingAdapter: bookingEnv.adapter,
  });
  assert.equal(reportRes.operations.length, 1);
  assert.equal(reportRes.financialMovements.length, 1);
  assert.equal(reportRes.legacyTransactions.length, 1);
  assert.deepEqual(financeEnv.getCallCounts(), {
    operations: 2, // ts + iso
    financial_movements: 2,
    transactions: 2,
  });

  // 3. Ahora FinanceView pide la MISMA ventana con includeBookings: true ->
  //    Debe reutilizar 100% operations, financial_movements y transactions de caché financiera (0 lecturas)
  //    y reutilizar bookings de bookingQueryCache (0 lecturas)!
  financeEnv.resetCounts();
  bookingEnv.resetStats();

  const financeViewRes = await fetchFinanceWindowData({
    complexId,
    startMs,
    endMs,
    timeZone,
    includeBookings: true,
    includeLegacyTransactions: true,
    adapter: financeEnv.adapter,
    bookingAdapter: bookingEnv.adapter,
  });
  assert.equal(financeViewRes.operations.length, 1);
  assert.equal(financeViewRes.financialMovements.length, 1);
  assert.equal(financeViewRes.legacyTransactions.length, 1);
  assert.equal(financeViewRes.bookings.length, 1);
  assert.deepEqual(financeEnv.getCallCounts(), {
    operations: 0,
    financial_movements: 0,
    transactions: 0,
  });
  assert.equal(bookingEnv.getStats().getDocsCount, 0);

  // 4. Invalidación financiera limpia caché y dispara evento
  let finInvalidations = 0;
  const unsubFin = subscribeToFinanceCacheInvalidation(complexId, () => {
    finInvalidations += 1;
  });
  invalidateFinanceCache(complexId);
  unsubFin();
  assert.equal(finInvalidations, 1);
  assert.equal(getFinanceCacheStats(complexId).windowEntryCount, 0);
});

test('Stage 8 D: Benchmark reproducible Etapa 0 vs Etapa 8 (flujo Agenda -> CRM -> UserDetail -> Retention -> Analytics + mutación)', async () => {
  resetBookingsQueryStateForTests();
  resetFinanceQueryStateForTests();

  const complexId = 'comp_bench_stage8';
  // 500 reservas históricas, de las cuales 18 pertenecen a la semana actual de Agenda
  const docs: SeedDoc[] = Array.from({ length: 500 }, (_, i) => {
    const isCurrentWeek = i < 18;
    const day = isCurrentWeek
      ? `2026-05-${String(4 + (i % 7)).padStart(2, '0')}`
      : `2025-${String(1 + (i % 12)).padStart(2, '0')}-15`;
    return {
      id: `bench_${String(i + 1).padStart(4, '0')}`,
      data: {
        complexId,
        userId: `u_${(i % 25) + 1}`,
        date: day,
        startTime: '18:00',
        status: isCurrentWeek ? 'confirmado' : 'jugado',
      },
    };
  });

  // Escenario A (Etapa 0):
  // - App startup suscribe globalmente subscribeToBookings -> 500 lecturas iniciales
  // - RetentionStats abre otra suscripción independiente -> +500 lecturas
  // - AnalyticsView abre otra suscripción independiente -> +500 lecturas
  const baselineStage0DocsRead = 500 + 500 + 500;

  // Escenario B (Etapa 8 - implementación real):
  const env = createStage8BookingsAdapter(docs);

  // Paso 1: Inicio en Agenda (solo rango semanal 2026-05-04..2026-05-10)
  const unsubAgenda = subscribeToBookingsInDateRange(
    complexId,
    '2026-05-04',
    '2026-05-10',
    () => {},
    { adapter: env.adapter }
  );
  await new Promise((r) => setTimeout(r, 15));
  const startupReads = env.getStats().totalDocsRead;
  assert.equal(startupReads, 18); // frente a 500 en Etapa 0 (-96.4% al iniciar!)

  // Paso 2: Navegar a CRM (hidrata caché compartida paginada una única vez)
  const crmRes = await fetchCrmComplexBookings({
    complexId,
    fastLimit: 400,
    pageSize: 200,
    adapter: env.adapter,
  });
  assert.equal(crmRes.bookings.length, 500);

  // Paso 3: Abrir UserDetailModal -> 0 lecturas adicionales
  const detailRes = await fetchUserDetailBookings({
    complexId,
    adapter: env.adapter,
  });
  assert.equal(detailRes.metrics.docsRead, 0);

  // Paso 4: Abrir RetentionStats -> 0 lecturas adicionales
  const retRes = await fetchAnalyticsCohortBookings({
    complexId,
    adapter: env.adapter,
  });
  assert.equal(retRes.metrics.docsRead, 0);

  // Paso 5: Abrir AnalyticsView -> 0 lecturas adicionales
  const analyticsRes = await fetchAnalyticsCohortBookings({
    complexId,
    adapter: env.adapter,
  });
  assert.equal(analyticsRes.metrics.docsRead, 0);

  const stage8SessionReads = env.getStats().totalDocsRead;
  const savingsPct = Math.round(((baselineStage0DocsRead - stage8SessionReads) / baselineStage0DocsRead) * 1000) / 10;

  assert.ok(
    stage8SessionReads < baselineStage0DocsRead,
    `Etapa 8 (${stage8SessionReads}) debe leer significativamente menos que Etapa 0 (${baselineStage0DocsRead})`
  );
  assert.ok(savingsPct >= 60, `Ahorro medido esperado >= 60%, obtenido ${savingsPct}%`);

  unsubAgenda();
});

test('Stage 8 B3: Cohortes distinguen meses futuros (null -> "-") de 0% real en meses ya transcurridos', () => {
  const complexDoc = { timeZone: 'America/Argentina/Buenos_Aires' };
  const refNow = new Date('2026-12-12T15:00:00Z'); // Diciembre 2026 en AR

  const cohortsLegacy = computeRetentionCohorts(
    [
      { id: 'u_nov', name: 'Nov', email: '', phone: '1111111111', acquisitionDate: '2026-11-05' } as any,
      { id: 'u_oct', name: 'Oct', email: '', phone: '1122222222', acquisitionDate: '2026-10-05' } as any,
    ],
    [
      { id: 'b_oct_1', userId: 'u_oct', date: '2026-11-10', status: 'jugado' } as any,
      // Sin actividad en 2026-12 -> M2 de Oct es 0% real, mientras M3/M4 son futuros (null)
    ],
    complexDoc,
    refNow
  );

  const novCohort = cohortsLegacy.find((c) => c.monthKey === '2026-11');
  const octCohort = cohortsLegacy.find((c) => c.monthKey === '2026-10');
  assert.ok(novCohort);
  assert.ok(octCohort);
  assert.equal(novCohort.m1, 0);
  assert.equal(novCohort.m2, null);
  assert.equal(novCohort.m3, null);
  assert.equal(novCohort.m4, null);
  assert.equal(octCohort.m1, 100);
  assert.equal(octCohort.m2, 0);
  assert.equal(octCohort.m3, null);
  assert.equal(octCohort.m4, null);

  const cohortsDir = computeRetentionCohortsFromDirectory(
    [
      {
        id: 'd_nov',
        complexId: 'c1',
        identityKey: 'client:u_nov',
        kind: 'registered',
        clientId: 'u_nov',
        statsRegYmd: '2026-11-05',
        bookingSummaries: {},
      } as any,
      {
        id: 'd_oct',
        complexId: 'c1',
        identityKey: 'client:u_oct',
        kind: 'registered',
        clientId: 'u_oct',
        statsRegYmd: '2026-10-05',
        bookingSummaries: { b_oct_1: { d: '2026-11-10', endMs: Date.parse('2026-11-10T20:00:00Z'), c: 0, s: 'complejo', g: 0 } },
      } as any,
    ],
    complexDoc,
    refNow
  );

  assert.deepEqual(cohortsDir, cohortsLegacy);
});

