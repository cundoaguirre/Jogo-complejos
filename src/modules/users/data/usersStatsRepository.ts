import { doc } from 'firebase/firestore';
import { db, handleFirestoreError, OperationType } from '../../../lib/firebase';
import {
  instrumentedGetDoc,
  isSessionGenerationCurrent,
  readTelemetry,
  sharedEntityStore,
  sharedInFlightCoordinator,
} from '../../../shared/data';
import { DEFAULT_COMPLEX_TIMEZONE, type TemporalContext } from '../../../shared/temporal';
import {
  USERS_TOTAL_PERIOD_KEY,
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
  isUsersPermissionDeniedError,
  type UsersBootstrapAdapter,
} from './usersBootstrap';

export interface UsersStatsReadAdapter {
  getBucketDoc: (bucketDocId: string) => Promise<ComplexUserStatsBucketDoc | null>;
}

const defaultStatsAdapter: UsersStatsReadAdapter = {
  async getBucketDoc(bucketDocId) {
    const snap = await instrumentedGetDoc(doc(db, USERS_STATS_BUCKETS_COLLECTION, bucketDocId), {
      module: 'users',
      operation: 'stats_bucket_get',
      collection: USERS_STATS_BUCKETS_COLLECTION,
    });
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

function sanitizeBucketForComplex(
  raw: ComplexUserStatsBucketDoc | null,
  complexId: string,
  grain: ComplexUserStatsBucketDoc['grain'],
  periodKey: string
): ComplexUserStatsBucketDoc {
  return raw && (!raw.complexId || raw.complexId === complexId)
    ? raw
    : buildEmptyStatsBucket(complexId, grain, periodKey);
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
  const totalDocId = buildStatsBucketDocId(cleanComplexId, 'total', USERS_TOTAL_PERIOD_KEY);

  const neededMeta = new Map<string, { grain: ComplexUserStatsBucketDoc['grain']; periodKey: string }>();
  neededMeta.set(curDocId, { grain: resolution.grain, periodKey: resolution.currentPeriodKey });
  neededMeta.set(prevDocId, { grain: resolution.grain, periodKey: resolution.previousPeriodKey });
  neededMeta.set(totalDocId, { grain: 'total', periodKey: USERS_TOTAL_PERIOD_KEY });

  if (!params.forceRefresh) {
    const cachedMap = new Map<string, ComplexUserStatsBucketDoc>();
    let allCached = true;
    for (const id of neededMeta.keys()) {
      const hit = getFreshCachedBucket(cleanComplexId, id, ttlMs);
      if (hit) {
        cachedMap.set(id, hit);
      } else {
        allCached = false;
        break;
      }
    }
    if (allCached) {
      readTelemetry.recordCacheHit({
        module: 'users',
        operation: 'fetch_users_period_kpis',
        collection: USERS_STATS_BUCKETS_COLLECTION,
        docsReturned: neededMeta.size,
        complexId: cleanComplexId,
      });
      return {
        snapshot: buildUsersKpiSnapshot({
          resolution,
          currentBucket: cachedMap.get(curDocId)!,
          previousBucket: cachedMap.get(prevDocId)!,
          totalBucket: cachedMap.get(totalDocId)!,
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
      if (shouldUseBootstrap) {
        await ensureComplexUsersProjectionReady({
          complexId: cleanComplexId,
          temporalContext: context,
          bootstrapAdapter: params.bootstrapAdapter,
          now,
          signal: ctx.signal,
        });
      }

      const resolvedBuckets = new Map<string, ComplexUserStatsBucketDoc>();
      const missingIds: string[] = [];

      for (const id of neededMeta.keys()) {
        if (!params.forceRefresh) {
          const hit = getFreshCachedBucket(cleanComplexId, id, ttlMs);
          if (hit) {
            resolvedBuckets.set(id, hit);
            continue;
          }
        }
        missingIds.push(id);
      }

      const docsRead = missingIds.length;

      if (missingIds.length > 0) {
        let fetched: Array<ComplexUserStatsBucketDoc | null> = [];
        try {
          fetched = await Promise.all(missingIds.map((id) => adapter.getBucketDoc(id)));
        } catch (err: any) {
          if (isUsersPermissionDeniedError(err)) {
            handleFirestoreError(err, OperationType.GET, `${USERS_STATS_BUCKETS_COLLECTION}/${curDocId}`);
          }
          throw err;
        }

        if (ctx.signal.aborted) {
          const err = new Error('Consulta de KPIs cancelada.');
          err.name = 'AbortError';
          throw err;
        }

        const canCache =
          isSessionGenerationCurrent(startGen) &&
          getUsersCacheEpoch(cleanComplexId) === startEpoch;

        for (let i = 0; i < missingIds.length; i += 1) {
          const id = missingIds[i];
          const meta = neededMeta.get(id)!;
          const bucket = sanitizeBucketForComplex(fetched[i], cleanComplexId, meta.grain, meta.periodKey);
          resolvedBuckets.set(id, bucket);

          if (canCache) {
            sharedEntityStore.upsertEntity({
              complexId: cleanComplexId,
              collection: USERS_STATS_BUCKETS_COLLECTION,
              documentId: id,
              data: bucket,
              provenance: 'point_lookup',
              fidelity: 'raw',
              representation: 'bucket_summary',
              updatedAtMs: requestStartedAtMs,
              expectedEpoch: startEntityEpoch,
            });
          }
        }
      }

      return {
        snapshot: buildUsersKpiSnapshot({
          resolution,
          currentBucket: resolvedBuckets.get(curDocId)!,
          previousBucket: resolvedBuckets.get(prevDocId)!,
          totalBucket: resolvedBuckets.get(totalDocId)!,
        }),
        docsRead,
        fromCache: docsRead === 0,
      };
    },
  });
}
