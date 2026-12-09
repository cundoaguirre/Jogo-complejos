import { doc, getDoc } from 'firebase/firestore';
import { db, handleFirestoreError, OperationType } from '../../../lib/firebase';
import {
  isSessionGenerationCurrent,
  sharedEntityStore,
  sharedInFlightCoordinator,
} from '../../../shared/data';
import { DEFAULT_COMPLEX_TIMEZONE, type TemporalContext } from '../../../shared/temporal';
import {
  buildEmptyStatsBucket,
  buildStatsBucketDocId,
  buildUsersKpiSnapshot,
  resolveUsersPeriodToBuckets,
} from '../domain/userPeriods';
import {
  USERS_STATS_BUCKETS_COLLECTION,
  type ComplexUserStatsBucketDoc,
  type UsersDirectoryQueryAdapter,
  type UsersKpiSnapshot,
  type UsersPeriod,
} from '../types/users.types';
import {
  DEFAULT_USERS_CACHE_TTL_MS,
  getUsersCacheEpoch,
  getUsersCurrentSessionGen,
} from './usersSharedCache';
import {
  ensureComplexUsersProjectionReady,
  getMemoryFallbackBucket,
  isUsersPermissionDeniedError,
  type UsersBootstrapAdapter,
} from './usersBootstrap';

export interface UsersStatsReadAdapter {
  getBucketDoc: (bucketDocId: string) => Promise<ComplexUserStatsBucketDoc | null>;
}

const defaultStatsAdapter: UsersStatsReadAdapter = {
  async getBucketDoc(bucketDocId) {
    const snap = await getDoc(doc(db, USERS_STATS_BUCKETS_COLLECTION, bucketDocId));
    if (!snap.exists()) return null;
    const data = snap.data() as Record<string, any>;
    return {
      id: snap.id,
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

export function createStatsReadAdapterFromQueryAdapter(
  queryAdapter: Pick<UsersDirectoryQueryAdapter, 'db' | 'doc' | 'getDoc'>
): UsersStatsReadAdapter {
  return {
    async getBucketDoc(bucketDocId) {
      const snap = await queryAdapter.getDoc(
        queryAdapter.doc(queryAdapter.db, USERS_STATS_BUCKETS_COLLECTION, bucketDocId)
      );
      const exists = typeof snap?.exists === 'function' ? snap.exists() : Boolean(snap?.exists);
      if (!exists) return null;
      const data = (typeof snap.data === 'function' ? snap.data() : snap.data) || {};
      return {
        id: String(snap.id || bucketDocId),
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

function getFreshCachedBucket(
  complexId: string,
  bucketDocId: string,
  ttlMs: number
): ComplexUserStatsBucketDoc | null {
  return sharedEntityStore.getEntity<ComplexUserStatsBucketDoc>(
    complexId,
    USERS_STATS_BUCKETS_COLLECTION,
    bucketDocId,
    { allowStale: false, freshnessTtlMs: ttlMs }
  );
}

export async function fetchUsersPeriodKpis(params: {
  complexId: string;
  period: UsersPeriod;
  now?: Date;
  temporalContext?: TemporalContext;
  forceRefresh?: boolean;
  freshnessTtlMs?: number;
  signal?: AbortSignal;
  adapter?: UsersStatsReadAdapter;
  bootstrapAdapter?: UsersBootstrapAdapter;
}): Promise<{ snapshot: UsersKpiSnapshot; docsRead: number; fromCache: boolean }> {
  const cleanComplexId = String(params.complexId || '').trim();
  if (!cleanComplexId) {
    throw new Error('complexId requerido para consultar KPIs de Usuarios.');
  }
  if (params.signal?.aborted) {
    const err = new Error('Consulta de KPIs cancelada.');
    err.name = 'AbortError';
    throw err;
  }

  const adapter = params.adapter ?? defaultStatsAdapter;
  const now = params.now ?? new Date();
  const context = params.temporalContext ?? DEFAULT_COMPLEX_TIMEZONE;
  const ttlMs = params.freshnessTtlMs ?? DEFAULT_USERS_CACHE_TTL_MS;
  const resolution = resolveUsersPeriodToBuckets(params.period, now, context);

  const curDocId = buildStatsBucketDocId(cleanComplexId, resolution.grain, resolution.currentPeriodKey);
  const prevDocId = buildStatsBucketDocId(cleanComplexId, resolution.grain, resolution.previousPeriodKey);

  if (!params.forceRefresh) {
    const cachedCur = getFreshCachedBucket(cleanComplexId, curDocId, ttlMs);
    const cachedPrev = getFreshCachedBucket(cleanComplexId, prevDocId, ttlMs);
    if (cachedCur && cachedPrev) {
      return {
        snapshot: buildUsersKpiSnapshot({
          resolution,
          currentBucket: cachedCur,
          previousBucket: cachedPrev,
        }),
        docsRead: 0,
        fromCache: true,
      };
    }
  }

  const dedupeKey = `users_module::${cleanComplexId}::ep:${getUsersCacheEpoch(cleanComplexId)}::stats::${resolution.grain}::${resolution.currentPeriodKey}::${resolution.previousPeriodKey}`;

  return sharedInFlightCoordinator.run({
    scope: adapter,
    key: dedupeKey,
    signal: params.signal,
    forceNew: params.forceRefresh,
    abortMessage: 'Consulta de KPIs cancelada.',
    task: async (ctx) => {
      const startGen = getUsersCurrentSessionGen();
      const startEpoch = getUsersCacheEpoch(cleanComplexId);
      const startEntityEpoch = sharedEntityStore.getCollectionEpoch(
        cleanComplexId,
        USERS_STATS_BUCKETS_COLLECTION
      );
      const requestStartedAtMs = Date.now();

      const shouldUseBootstrap = !params.adapter || Boolean(params.bootstrapAdapter);
      let rawCur: ComplexUserStatsBucketDoc | null = null;
      let rawPrev: ComplexUserStatsBucketDoc | null = null;
      let docsRead = 2;

      if (shouldUseBootstrap) {
        const bootRes = await ensureComplexUsersProjectionReady({
          complexId: cleanComplexId,
          temporalContext: context,
          bootstrapAdapter: params.bootstrapAdapter,
          now,
          signal: ctx.signal,
        });
        if (bootRes.mode === 'memory_fallback') {
          rawCur = getMemoryFallbackBucket(cleanComplexId, curDocId);
          rawPrev = getMemoryFallbackBucket(cleanComplexId, prevDocId);
          docsRead = 0;
        }
      }

      if (docsRead > 0) {
        try {
          [rawCur, rawPrev] = await Promise.all([
            adapter.getBucketDoc(curDocId),
            adapter.getBucketDoc(prevDocId),
          ]);
        } catch (err: any) {
          if (isUsersPermissionDeniedError(err) && shouldUseBootstrap) {
            await ensureComplexUsersProjectionReady({
              complexId: cleanComplexId,
              temporalContext: context,
              bootstrapAdapter: params.bootstrapAdapter,
              forceMemoryFallback: true,
              now,
              signal: ctx.signal,
            });
            rawCur = getMemoryFallbackBucket(cleanComplexId, curDocId);
            rawPrev = getMemoryFallbackBucket(cleanComplexId, prevDocId);
            docsRead = 0;
          } else if (isUsersPermissionDeniedError(err)) {
            handleFirestoreError(err, OperationType.GET, `${USERS_STATS_BUCKETS_COLLECTION}/${curDocId}`);
          } else {
            throw err;
          }
        }
      }

      if (ctx.signal.aborted) {
        const err = new Error('Consulta de KPIs cancelada.');
        err.name = 'AbortError';
        throw err;
      }

      const currentBucket =
        rawCur && (!rawCur.complexId || rawCur.complexId === cleanComplexId)
          ? rawCur
          : buildEmptyStatsBucket(cleanComplexId, resolution.grain, resolution.currentPeriodKey);

      const previousBucket =
        rawPrev && (!rawPrev.complexId || rawPrev.complexId === cleanComplexId)
          ? rawPrev
          : buildEmptyStatsBucket(cleanComplexId, resolution.grain, resolution.previousPeriodKey);

      if (
        isSessionGenerationCurrent(startGen) &&
        getUsersCacheEpoch(cleanComplexId) === startEpoch
      ) {
        sharedEntityStore.upsertEntity({
          complexId: cleanComplexId,
          collection: USERS_STATS_BUCKETS_COLLECTION,
          documentId: curDocId,
          data: currentBucket,
          provenance: 'point_lookup',
          fidelity: 'raw',
          representation: 'bucket_summary',
          updatedAtMs: requestStartedAtMs,
          expectedEpoch: startEntityEpoch,
        });
        sharedEntityStore.upsertEntity({
          complexId: cleanComplexId,
          collection: USERS_STATS_BUCKETS_COLLECTION,
          documentId: prevDocId,
          data: previousBucket,
          provenance: 'point_lookup',
          fidelity: 'raw',
          representation: 'bucket_summary',
          updatedAtMs: requestStartedAtMs,
          expectedEpoch: startEntityEpoch,
        });
      }

      return {
        snapshot: buildUsersKpiSnapshot({
          resolution,
          currentBucket,
          previousBucket,
        }),
        docsRead,
        fromCache: false,
      };
    },
  });
}
