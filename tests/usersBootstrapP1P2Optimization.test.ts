import test from 'node:test';
import assert from 'node:assert/strict';

import {
  resetClientSessionState,
  resetSharedDataStoresForTests,
  sharedEntityStore,
} from '../src/shared/data';
import {
  USERS_PROJECTION_VERSION,
  USERS_STATS_BUCKETS_COLLECTION,
  type ComplexUserStatsBucketDoc,
  type UsersProjectionWriteAdapter,
} from '../src/modules/users/types/users.types';
import {
  USERS_TOTAL_PERIOD_KEY,
  buildEmptyStatsBucket,
  buildStatsBucketDocId,
  resolveUsersPeriodToBuckets,
} from '../src/modules/users/domain/userPeriods';
import {
  ensureComplexUsersProjectionReady,
  type UsersBootstrapAdapter,
  type UsersBootstrapMarkerState,
} from '../src/modules/users/data/usersBootstrap';
import {
  invalidateUsersModuleCache,
  resetUsersModuleStateForTests,
} from '../src/modules/users/data/usersSharedCache';
import {
  fetchUsersPeriodKpis,
  type UsersStatsReadAdapter,
} from '../src/modules/users/data/usersStatsRepository';
import {
  syncBookingProjectionAndStats,
  syncClientProjectionAndStats,
} from '../src/modules/users/data/usersProjectionSync';
import {
  isTransientUsersProjectionSyncError,
  runUsersProjectionSyncWithIntegrityFlag,
} from '../src/lib/firestoreSync';

const TEST_TZ = 'America/Argentina/Buenos_Aires';
const TEST_NOW = new Date('2026-10-20T15:00:00-03:00');

function resetAll(): void {
  resetClientSessionState();
  resetSharedDataStoresForTests();
  resetUsersModuleStateForTests();
}

function makeMemoryWriteAdapter(
  initial: Map<string, Record<string, any>> = new Map(),
  hooks?: {
    onGetDoc?: (colName: string, docId: string) => Promise<void> | void;
    onTransactionCommit?: () => void;
    onAfterFirstTransactionCommit?: () => void;
  }
): {
  store: Map<string, Record<string, any>>;
  getDocCalls: Array<{ colName: string; docId: string }>;
  setDocCalls: Array<{ colName: string; docId: string }>;
  adapter: UsersProjectionWriteAdapter;
} {
  const store = new Map<string, Record<string, any>>();
  for (const [k, v] of initial.entries()) {
    store.set(k, structuredClone(v));
  }
  const getDocCalls: Array<{ colName: string; docId: string }> = [];
  const setDocCalls: Array<{ colName: string; docId: string }> = [];
  let txCommitCount = 0;

  const readEntry = async (colName: string, docId: string) => {
    await hooks?.onGetDoc?.(colName, docId);
    getDocCalls.push({ colName, docId });
    const data = store.get(`${colName}/${docId}`);
    return {
      exists: Boolean(data),
      id: docId,
      data: data ? structuredClone(data) : null,
    };
  };

  const adapter: UsersProjectionWriteAdapter = {
    getDoc: readEntry,
    setDoc: async (colName, docId, data, options) => {
      setDocCalls.push({ colName, docId });
      const key = `${colName}/${docId}`;
      if (options?.merge && store.has(key)) {
        store.set(key, { ...store.get(key)!, ...structuredClone(data) });
      } else {
        store.set(key, structuredClone(data));
      }
    },
    deleteDoc: async (colName, docId) => {
      store.delete(`${colName}/${docId}`);
    },
    queryByLookupKeys: async (colName, complexId, lookupKeys) => {
      const want = new Set(lookupKeys);
      const out: Array<{ id: string; data: Record<string, any> }> = [];
      for (const [key, data] of store.entries()) {
        if (!key.startsWith(`${colName}/`)) continue;
        if (String(data.complexId || '').trim() !== complexId) continue;
        const keys = Array.isArray(data.lookupKeys) ? data.lookupKeys : [];
        if (keys.some((k: string) => want.has(k))) {
          out.push({ id: key.slice(colName.length + 1), data: structuredClone(data) });
        }
      }
      return out;
    },
    findRegisteredClient: async () => null,
    getComplexData: async () => ({ timeZone: TEST_TZ, country: 'AR' }),
    commitBatchWrites: async (writes) => {
      for (const w of writes) {
        const key = `${w.collectionName}/${w.docId}`;
        if (w.kind === 'delete') {
          store.delete(key);
        } else if (w.merge && store.has(key)) {
          setDocCalls.push({ colName: w.collectionName, docId: w.docId });
          store.set(key, { ...store.get(key)!, ...structuredClone(w.data || {}) });
        } else {
          setDocCalls.push({ colName: w.collectionName, docId: w.docId });
          store.set(key, structuredClone(w.data || {}));
        }
      }
    },
    runTransaction: async (fn) => {
      const pending: Array<() => void> = [];
      const result = await fn({
        getDoc: async (colName, docId) => readEntry(colName, docId),
        setDoc: (colName, docId, data, options) => {
          pending.push(() => {
            setDocCalls.push({ colName, docId });
            const key = `${colName}/${docId}`;
            if (options?.merge && store.has(key)) {
              store.set(key, { ...store.get(key)!, ...structuredClone(data) });
            } else {
              store.set(key, structuredClone(data));
            }
          });
        },
        deleteDoc: (colName, docId) => {
          pending.push(() => {
            store.delete(`${colName}/${docId}`);
          });
        },
      });
      for (const apply of pending) apply();
      txCommitCount += 1;
      hooks?.onTransactionCommit?.();
      if (txCommitCount === 1) {
        hooks?.onAfterFirstTransactionCommit?.();
      }
      return result;
    },
  };

  return { store, getDocCalls, setDocCalls, adapter };
}

function makeBootstrapAdapter(params: {
  marker: UsersBootstrapMarkerState;
  writeAdapter: UsersProjectionWriteAdapter;
  onMarkerRead?: () => void;
  onBackfillCalled?: () => void;
}): UsersBootstrapAdapter {
  return {
    readMarker: async () => {
      params.onMarkerRead?.();
      return params.marker;
    },
    writeMarker: async () => {},
    sourceAdapter: {
      paginateClients: async () => {
        params.onBackfillCalled?.();
        return 0;
      },
      paginateBookings: async () => {
        params.onBackfillCalled?.();
        return 0;
      },
      listExistingProjectionDocs: async () => [],
    },
    writeAdapter: params.writeAdapter,
  };
}

function makeStatsAdapter(
  store: Map<string, Record<string, any>>,
  reads: string[]
): UsersStatsReadAdapter {
  return {
    getBucketDoc: async (bucketDocId) => {
      reads.push(bucketDocId);
      const data = store.get(`${USERS_STATS_BUCKETS_COLLECTION}/${bucketDocId}`);
      if (!data) return null;
      return {
        id: bucketDocId,
        complexId: String(data.complexId || ''),
        grain: data.grain,
        periodKey: String(data.periodKey || ''),
        newUsersCount: Number(data.newUsersCount || 0),
        activePlayersCount: Number(data.activePlayersCount || 0),
        organizersCount: Number(data.organizersCount || 0),
        updatedAtMs: Number(data.updatedAtMs || 0),
      };
    },
  };
}

function seedBucketsForComplex(
  complexId: string,
  counts: { totalUsers: number; totalActive: number; totalOrg: number; curUsers: number; prevUsers: number }
): {
  initial: Map<string, Record<string, any>>;
  totalId: string;
  curId: string;
  prevId: string;
} {
  const resolution = resolveUsersPeriodToBuckets('this_month', TEST_NOW, TEST_TZ);
  const totalId = buildStatsBucketDocId(complexId, 'total', USERS_TOTAL_PERIOD_KEY);
  const curId = buildStatsBucketDocId(complexId, resolution.grain, resolution.currentPeriodKey);
  const prevId = buildStatsBucketDocId(complexId, resolution.grain, resolution.previousPeriodKey);

  const initial = new Map<string, Record<string, any>>();
  initial.set(`${USERS_STATS_BUCKETS_COLLECTION}/${totalId}`, {
    ...buildEmptyStatsBucket(complexId, 'total', USERS_TOTAL_PERIOD_KEY, TEST_NOW.getTime()),
    newUsersCount: counts.totalUsers,
    activePlayersCount: counts.totalActive,
    organizersCount: counts.totalOrg,
  });
  initial.set(`${USERS_STATS_BUCKETS_COLLECTION}/${curId}`, {
    ...buildEmptyStatsBucket(complexId, resolution.grain, resolution.currentPeriodKey, TEST_NOW.getTime()),
    newUsersCount: counts.curUsers,
    activePlayersCount: 3,
    organizersCount: 2,
  });
  initial.set(`${USERS_STATS_BUCKETS_COLLECTION}/${prevId}`, {
    ...buildEmptyStatsBucket(complexId, resolution.grain, resolution.previousPeriodKey, TEST_NOW.getTime()),
    newUsersCount: counts.prevUsers,
    activePlayersCount: 1,
    organizersCount: 1,
  });

  return { initial, totalId, curId, prevId };
}

// ============================================================================
// P1 — Reutilización del bucket total en sharedEntityStore
// ============================================================================

test('P1.1 — Camino frío con marcador válido y total__all existente: 1 sola lectura de total__all y KPI idéntico', async () => {
  resetAll();
  const complexId = 'comp_p1_cold';
  const { initial, totalId, curId, prevId } = seedBucketsForComplex(complexId, {
    totalUsers: 42,
    totalActive: 17,
    totalOrg: 9,
    curUsers: 8,
    prevUsers: 5,
  });

  const mem = makeMemoryWriteAdapter(initial);
  const statsReads: string[] = [];
  const bootstrapAdapter = makeBootstrapAdapter({
    marker: {
      exists: true,
      projectionVersion: USERS_PROJECTION_VERSION,
      status: 'completed',
      needsReconcile: false,
    },
    writeAdapter: mem.adapter,
  });

  const resCold = await fetchUsersPeriodKpis({
    complexId,
    period: 'this_month',
    now: TEST_NOW,
    temporalContext: TEST_TZ,
    adapter: makeStatsAdapter(mem.store, statsReads),
    bootstrapAdapter,
  });

  // Bootstrap leyó total__all una vez; fetchUsersPeriodKpis NO volvió a leer total__all
  const bootstrapTotalReads = mem.getDocCalls.filter(
    (c) => c.colName === USERS_STATS_BUCKETS_COLLECTION && c.docId === totalId
  ).length;
  const statsTotalReads = statsReads.filter((id) => id === totalId).length;

  assert.equal(bootstrapTotalReads, 1);
  assert.equal(statsTotalReads, 0);
  assert.equal(bootstrapTotalReads + statsTotalReads, 1);
  assert.equal(resCold.docsRead, 2);
  assert.deepEqual(statsReads.sort(), [curId, prevId].sort());

  // Comparar con lectura forzada directa desde Firestore => KPI bit a bit idéntico
  const controlReads: string[] = [];
  const resControl = await fetchUsersPeriodKpis({
    complexId,
    period: 'this_month',
    now: TEST_NOW,
    temporalContext: TEST_TZ,
    forceRefresh: true,
    adapter: makeStatsAdapter(mem.store, controlReads),
    bootstrapAdapter,
  });

  assert.equal(resControl.docsRead, 3);
  assert.deepEqual(resCold.snapshot, resControl.snapshot);
});

test('P1.2 — Aislamiento por complexId: no hidrata ni expone total__all de otro complejo', async () => {
  resetAll();
  const compA = 'comp_iso_a';
  const compB = 'comp_iso_b';
  const seededA = seedBucketsForComplex(compA, {
    totalUsers: 10,
    totalActive: 4,
    totalOrg: 2,
    curUsers: 3,
    prevUsers: 1,
  });

  // Simular documento corrupto perteneciente a compB bajo el docId de compA
  seededA.initial.set(`${USERS_STATS_BUCKETS_COLLECTION}/${seededA.totalId}`, {
    ...buildEmptyStatsBucket(compB, 'total', USERS_TOTAL_PERIOD_KEY, TEST_NOW.getTime()),
    newUsersCount: 999,
  });

  const mem = makeMemoryWriteAdapter(seededA.initial);
  const bootstrapAdapter = makeBootstrapAdapter({
    marker: {
      exists: true,
      projectionVersion: USERS_PROJECTION_VERSION,
      status: 'completed',
      needsReconcile: false,
    },
    writeAdapter: mem.adapter,
  });

  await ensureComplexUsersProjectionReady({
    complexId: compA,
    temporalContext: TEST_TZ,
    bootstrapAdapter,
  });

  assert.equal(
    sharedEntityStore.getEntity(compA, USERS_STATS_BUCKETS_COLLECTION, seededA.totalId),
    null
  );
  assert.equal(
    sharedEntityStore.getEntity(compB, USERS_STATS_BUCKETS_COLLECTION, seededA.totalId),
    null
  );

  // Además, hidratar compA válido no aparece bajo compB
  resetAll();
  const cleanA = seedBucketsForComplex(compA, {
    totalUsers: 15,
    totalActive: 6,
    totalOrg: 3,
    curUsers: 2,
    prevUsers: 2,
  });
  const memClean = makeMemoryWriteAdapter(cleanA.initial);
  await ensureComplexUsersProjectionReady({
    complexId: compA,
    temporalContext: TEST_TZ,
    bootstrapAdapter: makeBootstrapAdapter({
      marker: {
        exists: true,
        projectionVersion: USERS_PROJECTION_VERSION,
        status: 'completed',
        needsReconcile: false,
      },
      writeAdapter: memClean.adapter,
    }),
  });
  assert.equal(
    sharedEntityStore.getEntity<ComplexUserStatsBucketDoc>(
      compA,
      USERS_STATS_BUCKETS_COLLECTION,
      cleanA.totalId
    )?.newUsersCount,
    15
  );
  assert.equal(
    sharedEntityStore.getEntity(compB, USERS_STATS_BUCKETS_COLLECTION, cleanA.totalId),
    null
  );
});

test('P1.3 — Invalidación concurrente durante bootstrap no hidrata datos de una época anterior', async () => {
  resetAll();
  const complexId = 'comp_p1_invalidation';
  const seeded = seedBucketsForComplex(complexId, {
    totalUsers: 20,
    totalActive: 8,
    totalOrg: 4,
    curUsers: 5,
    prevUsers: 3,
  });

  let invalidated = false;
  const mem = makeMemoryWriteAdapter(seeded.initial, {
    onGetDoc: (colName, docId) => {
      if (!invalidated && colName === USERS_STATS_BUCKETS_COLLECTION && docId === seeded.totalId) {
        invalidated = true;
        invalidateUsersModuleCache(complexId, {
          affectsStats: true,
          affectsDirectory: false,
          reason: 'concurrent_mutation_test',
        });
      }
    },
  });

  const statsReads: string[] = [];
  const res = await fetchUsersPeriodKpis({
    complexId,
    period: 'this_month',
    now: TEST_NOW,
    temporalContext: TEST_TZ,
    adapter: makeStatsAdapter(mem.store, statsReads),
    bootstrapAdapter: makeBootstrapAdapter({
      marker: {
        exists: true,
        projectionVersion: USERS_PROJECTION_VERSION,
        status: 'completed',
        needsReconcile: false,
      },
      writeAdapter: mem.adapter,
    }),
  });

  assert.equal(invalidated, true);
  // Como hubo invalidación concurrente, total__all NO se reutilizó y se volvió a leer
  assert.equal(statsReads.includes(seeded.totalId), true);
  assert.equal(res.docsRead, 3);
});

test('P1.4 — Reset de sesión limpia caché y evita hidratar o marcar verificado en vuelo', async () => {
  resetAll();
  const complexId = 'comp_p1_reset';
  const seeded = seedBucketsForComplex(complexId, {
    totalUsers: 11,
    totalActive: 5,
    totalOrg: 2,
    curUsers: 2,
    prevUsers: 1,
  });

  let resetTriggered = false;
  const mem = makeMemoryWriteAdapter(seeded.initial, {
    onGetDoc: (colName, docId) => {
      if (!resetTriggered && colName === USERS_STATS_BUCKETS_COLLECTION && docId === seeded.totalId) {
        resetTriggered = true;
        resetClientSessionState();
      }
    },
  });

  let markerReads = 0;
  const bootstrapAdapter = makeBootstrapAdapter({
    marker: {
      exists: true,
      projectionVersion: USERS_PROJECTION_VERSION,
      status: 'completed',
      needsReconcile: false,
    },
    writeAdapter: mem.adapter,
    onMarkerRead: () => {
      markerReads += 1;
    },
  });

  await assert.rejects(
    () =>
      ensureComplexUsersProjectionReady({
        complexId,
        temporalContext: TEST_TZ,
        bootstrapAdapter,
      }),
    { name: 'AbortError' }
  );

  // Dejar que la continuación de la promesa en vuelo termine tras el reset
  await new Promise((resolve) => setTimeout(resolve, 10));

  assert.equal(resetTriggered, true);
  // No debe quedar hidratado en la nueva sesión
  assert.equal(
    sharedEntityStore.getEntity(complexId, USERS_STATS_BUCKETS_COLLECTION, seeded.totalId),
    null
  );

  // Tampoco debe haberse quedado marcado como verificado en la nueva sesión
  await ensureComplexUsersProjectionReady({
    complexId,
    temporalContext: TEST_TZ,
    bootstrapAdapter,
  });
  assert.equal(markerReads, 2);
});

test('P1.5 — Bucket total ausente o vacío mantiene la recuperación por backfill y no hidrata caché', async () => {
  resetAll();
  const complexId = 'comp_p1_missing';
  const totalId = buildStatsBucketDocId(complexId, 'total', USERS_TOTAL_PERIOD_KEY);
  const mem = makeMemoryWriteAdapter(new Map());
  let backfillCalled = 0;

  const res = await ensureComplexUsersProjectionReady({
    complexId,
    temporalContext: TEST_TZ,
    bootstrapAdapter: makeBootstrapAdapter({
      marker: {
        exists: true,
        projectionVersion: USERS_PROJECTION_VERSION,
        status: 'completed',
        needsReconcile: false,
      },
      writeAdapter: mem.adapter,
      onBackfillCalled: () => {
        backfillCalled += 1;
      },
    }),
  });

  assert.equal(res.backfilled, true);
  assert.ok(backfillCalled > 0);
  assert.equal(
    sharedEntityStore.getEntity(complexId, USERS_STATS_BUCKETS_COLLECTION, totalId),
    null
  );

  // Documento vacío ({}): no se hidrata en sharedEntityStore como ceros ficticios
  resetAll();
  const emptyMap = new Map<string, Record<string, any>>();
  emptyMap.set(`${USERS_STATS_BUCKETS_COLLECTION}/${totalId}`, {});
  const memEmpty = makeMemoryWriteAdapter(emptyMap);
  await ensureComplexUsersProjectionReady({
    complexId,
    temporalContext: TEST_TZ,
    bootstrapAdapter: makeBootstrapAdapter({
      marker: {
        exists: true,
        projectionVersion: USERS_PROJECTION_VERSION,
        status: 'completed',
        needsReconcile: false,
      },
      writeAdapter: memEmpty.adapter,
    }),
  });
  assert.equal(
    sharedEntityStore.getEntity(complexId, USERS_STATS_BUCKETS_COLLECTION, totalId),
    null
  );
});

// ============================================================================
// P2 — Reintento incremental acotado antes de marcar needsReconcile
// ============================================================================

test('P2.1 — Clasificación de errores transitorios vs no reintentables', () => {
  assert.equal(isTransientUsersProjectionSyncError({ code: 'unavailable' }), true);
  assert.equal(isTransientUsersProjectionSyncError({ code: 'firestore/unavailable' }), true);
  assert.equal(isTransientUsersProjectionSyncError({ code: 'deadline-exceeded' }), true);
  assert.equal(isTransientUsersProjectionSyncError({ code: 'aborted' }), true);
  assert.equal(isTransientUsersProjectionSyncError({ code: 'resource-exhausted' }), true);
  assert.equal(isTransientUsersProjectionSyncError({ code: 'internal' }), true);

  // Nunca reintentables
  assert.equal(isTransientUsersProjectionSyncError({ code: 'permission-denied' }), false);
  assert.equal(isTransientUsersProjectionSyncError({ code: 'firestore/permission-denied' }), false);
  assert.equal(
    isTransientUsersProjectionSyncError(new Error('Missing or insufficient permissions.')),
    false
  );
  assert.equal(isTransientUsersProjectionSyncError({ code: 'invalid-argument' }), false);
  assert.equal(isTransientUsersProjectionSyncError({ code: 'failed-precondition' }), false);
  assert.equal(isTransientUsersProjectionSyncError({ code: 'not-found' }), false);
  assert.equal(isTransientUsersProjectionSyncError({ name: 'AbortError', code: 'aborted' }), false);
  assert.equal(isTransientUsersProjectionSyncError(new Error('validation failed')), false);
  assert.equal(isTransientUsersProjectionSyncError(null), false);
});

test('P2.2 — Error transitorio recuperado en el 2.º intento no marca needsReconcile', async () => {
  let runs = 0;
  let marked = 0;

  await runUsersProjectionSyncWithIntegrityFlag(
    'comp_p2',
    'booking_sync_failed:b1',
    async () => {
      runs += 1;
      if (runs === 1) {
        const err: any = new Error('Service unavailable');
        err.code = 'unavailable';
        throw err;
      }
    },
    {
      allowTransientRetry: true,
      markNeedsReconcile: async () => {
        marked += 1;
      },
    }
  );

  assert.equal(runs, 2);
  assert.equal(marked, 0);
});

test('P2.3 — Error transitorio persistente: máximo 1 reintento, marca needsReconcile y propaga error', async () => {
  let runs = 0;
  const markedCalls: Array<{ complexId: string; reason?: string }> = [];
  const boom: any = new Error('Deadline exceeded');
  boom.code = 'deadline-exceeded';

  await assert.rejects(
    () =>
      runUsersProjectionSyncWithIntegrityFlag(
        'comp_p2',
        'client_sync_failed:c1',
        async () => {
          runs += 1;
          throw boom;
        },
        {
          allowTransientRetry: true,
          markNeedsReconcile: async (p) => {
            markedCalls.push(p);
          },
        }
      ),
    (err) => err === boom
  );

  assert.equal(runs, 2);
  assert.deepEqual(markedCalls, [{ complexId: 'comp_p2', reason: 'client_sync_failed:c1' }]);
});

test('P2.4 — permission-denied, error permanente y operación no idempotente NO se reintentan', async () => {
  const cases = [
    {
      label: 'permission-denied',
      err: Object.assign(new Error('Missing or insufficient permissions'), {
        code: 'permission-denied',
      }),
      allowTransientRetry: true,
    },
    {
      label: 'invalid-argument',
      err: Object.assign(new Error('Invalid doc'), { code: 'invalid-argument' }),
      allowTransientRetry: true,
    },
    {
      label: 'non-idempotent-batch',
      err: Object.assign(new Error('Service unavailable'), { code: 'unavailable' }),
      allowTransientRetry: false,
    },
  ];

  for (const c of cases) {
    let runs = 0;
    let marked = 0;
    await assert.rejects(
      () =>
        runUsersProjectionSyncWithIntegrityFlag(
          'comp_p2',
          `reason:${c.label}`,
          async () => {
            runs += 1;
            throw c.err;
          },
          {
            allowTransientRetry: c.allowTransientRetry,
            markNeedsReconcile: async () => {
              marked += 1;
            },
          }
        ),
      (err) => err === c.err
    );
    assert.equal(runs, 1, `No debe reintentar caso: ${c.label}`);
    assert.equal(marked, 1, `Debe marcar needsReconcile en caso: ${c.label}`);
  }
});

test('P2.5 — Idempotencia real tras ACK perdido: booking sync y client sync no duplican contadores ni miembros', async () => {
  resetAll();
  const complexId = 'comp_p2_idem';
  const totalId = buildStatsBucketDocId(complexId, 'total', USERS_TOTAL_PERIOD_KEY);

  // --- Booking sync: 1er intento hace commit y simula ACK perdido ('unavailable') ---
  const memBooking = makeMemoryWriteAdapter(new Map(), {
    onAfterFirstTransactionCommit: () => {
      const err: any = new Error('Simulated lost ACK');
      err.code = 'unavailable';
      throw err;
    },
  });
  let markedBooking = 0;
  let bookingAttempts = 0;

  await runUsersProjectionSyncWithIntegrityFlag(
    complexId,
    'booking_sync_failed:bk_1',
    async () => {
      bookingAttempts += 1;
      await syncBookingProjectionAndStats({
        complexId,
        bookingId: 'bk_1',
        beforeBooking: null,
        afterBooking: {
          id: 'bk_1',
          complexId,
          date: '2026-10-20',
          status: 'jugado',
          userId: 'usr_1',
          userName: 'Ana Pérez',
          userPhone: '1155551111',
        },
        adapter: memBooking.adapter,
        temporalContext: TEST_TZ,
        now: TEST_NOW,
      });
    },
    {
      allowTransientRetry: true,
      markNeedsReconcile: async () => {
        markedBooking += 1;
      },
    }
  );

  assert.equal(bookingAttempts, 2);
  assert.equal(markedBooking, 0);
  const bookingTotalBucket = memBooking.store.get(`${USERS_STATS_BUCKETS_COLLECTION}/${totalId}`);
  assert.equal(bookingTotalBucket?.newUsersCount, 1);
  assert.equal(bookingTotalBucket?.activePlayersCount, 1);
  assert.equal(bookingTotalBucket?.organizersCount, 1);

  // --- Client sync: 1er intento hace commit y simula ACK perdido ('unavailable') ---
  resetAll();
  const memClient = makeMemoryWriteAdapter(new Map(), {
    onAfterFirstTransactionCommit: () => {
      const err: any = new Error('Simulated lost ACK');
      err.code = 'unavailable';
      throw err;
    },
  });
  let markedClient = 0;
  let clientAttempts = 0;

  await runUsersProjectionSyncWithIntegrityFlag(
    complexId,
    'client_sync_failed:cli_1',
    async () => {
      clientAttempts += 1;
      await syncClientProjectionAndStats({
        complexId,
        client: {
          id: 'cli_1',
          complexId,
          name: 'Luis Gómez',
          phone: '1155552222',
          createdAt: '2026-10-20T12:00:00-03:00',
        },
        previousClient: null,
        adapter: memClient.adapter,
        temporalContext: TEST_TZ,
        now: TEST_NOW,
      });
    },
    {
      allowTransientRetry: true,
      markNeedsReconcile: async () => {
        markedClient += 1;
      },
    }
  );

  assert.equal(clientAttempts, 2);
  assert.equal(markedClient, 0);
  const clientTotalBucket = memClient.store.get(`${USERS_STATS_BUCKETS_COLLECTION}/${totalId}`);
  assert.equal(clientTotalBucket?.newUsersCount, 1);
});
