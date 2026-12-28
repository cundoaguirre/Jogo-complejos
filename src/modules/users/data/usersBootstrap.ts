import {
  collection,
  doc,
  documentId,
  limit,
  orderBy,
  query,
  setDoc,
  startAfter,
  where,
} from 'firebase/firestore';
import { db, handleFirestoreError, OperationType } from '../../../lib/firebase';
import {
  instrumentedGetDoc,
  instrumentedGetDocs,
  isSessionGenerationCurrent,
  sharedEntityStore,
  sharedInFlightCoordinator,
} from '../../../shared/data';
import { DEFAULT_COMPLEX_TIMEZONE, type TemporalContext } from '../../../shared/temporal';
import {
  USERS_TOTAL_PERIOD_KEY,
  buildEmptyStatsBucket,
  buildStatsBucketDocId,
  encodeComplexScopeKey,
} from '../domain/userPeriods';
import {
  USERS_PROJECTION_VERSION,
  USERS_STATS_BUCKETS_COLLECTION,
  type ComplexUserStatsBucketDoc,
  type UsersProjectionWriteAdapter,
} from '../types/users.types';
import {
  backfillComplexUsersDirectoryAndAggregates,
  type BackfillComplexUsersResult,
  type BackfillComplexUsersSourceAdapter,
} from './usersBackfill';
import { createFirestoreUsersProjectionWriteAdapter } from './usersProjectionSync';
import {
  getUsersCacheEpoch,
  getUsersCurrentSessionGen,
  invalidateUsersModuleCache,
  registerUsersBootstrapResetHandler,
} from './usersSharedCache';

export interface UsersBootstrapMarkerState {
  exists: boolean;
  projectionVersion: number;
  status?: 'running' | 'completed' | 'failed';
  needsReconcile?: boolean;
  phase?: string;
  clientsProcessed?: number;
  bookingsProcessed?: number;
  writesCommitted?: number;
  totalPlannedWrites?: number;
  updatedAtMs?: number;
  completedAtMs?: number;
}

export interface UsersBootstrapAdapter {
  readMarker: (complexId: string) => Promise<UsersBootstrapMarkerState>;
  writeMarker: (complexId: string, payload: Record<string, any>) => Promise<void>;
  sourceAdapter: BackfillComplexUsersSourceAdapter;
  writeAdapter: UsersProjectionWriteAdapter;
}

const DEFAULT_USERS_BOOTSTRAP_SCOPE = {};
const verifiedBootstrapComplexIds = new Set<string>();

export function clearUsersBootstrapSession(): void {
  verifiedBootstrapComplexIds.clear();
}

export function invalidateUsersBootstrapVerification(complexId?: string): void {
  if (complexId) {
    verifiedBootstrapComplexIds.delete(String(complexId).trim());
  } else {
    verifiedBootstrapComplexIds.clear();
  }
}

registerUsersBootstrapResetHandler(() => {
  clearUsersBootstrapSession();
});

export function isUsersPermissionDeniedError(error: unknown): boolean {
  const code = String((error as any)?.code ?? '').toLowerCase();
  const msg = String((error as any)?.message ?? '').toLowerCase();
  return (
    code === 'permission-denied' ||
    code.includes('permission-denied') ||
    msg.includes('missing or insufficient permissions') ||
    msg.includes('permission-denied')
  );
}

export function buildBackfillMarkerDocId(complexId: string): string {
  return `${encodeComplexScopeKey(complexId)}__backfill_v${USERS_PROJECTION_VERSION}`;
}

export async function paginateFirestoreCollectionForComplex(params: {
  collectionName: string;
  complexId: string;
  batchSize: number;
  onBatch: (docs: Array<{ id: string; data: Record<string, any> }>) => Promise<void> | void;
}): Promise<number> {
  const { collectionName, complexId, batchSize, onBatch } = params;
  const colRef = collection(db, collectionName);
  const docIdField = documentId();
  let cursor: any = null;
  let total = 0;

  while (true) {
    const qRef = query(
      colRef,
      where('complexId', '==', complexId),
      orderBy(docIdField, 'asc'),
      ...(cursor ? [startAfter(cursor)] : []),
      limit(batchSize + 1)
    );
    let snap;
    try {
      snap = await instrumentedGetDocs(qRef, {
        module: 'users',
        operation: 'bootstrap_paginate_collection',
        collection: collectionName,
        complexId,
      });
    } catch (error) {
      if (isUsersPermissionDeniedError(error)) {
        handleFirestoreError(error, OperationType.LIST, collectionName);
      }
      throw error;
    }

    const hasMore = snap.docs.length > batchSize;
    const pageDocs = hasMore ? snap.docs.slice(0, batchSize) : snap.docs;
    if (pageDocs.length === 0) break;

    const lastSnap = pageDocs[pageDocs.length - 1];
    if (cursor && String(lastSnap.id) === String(cursor.id)) {
      throw new Error(
        `Cursor estancado paginando ${collectionName} para complejo ${complexId} (id=${String(lastSnap.id)}).`
      );
    }

    total += pageDocs.length;
    await onBatch(pageDocs.map((d) => ({ id: d.id, data: d.data() as Record<string, any> })));

    if (!hasMore) break;
    cursor = lastSnap;
  }

  return total;
}

export function createFirestoreUsersBootstrapAdapter(): UsersBootstrapAdapter {
  const firestoreWriteAdapter = createFirestoreUsersProjectionWriteAdapter();

  return {
    async readMarker(complexId) {
      const markerId = buildBackfillMarkerDocId(complexId);
      try {
        const snap = await instrumentedGetDoc(doc(db, USERS_STATS_BUCKETS_COLLECTION, markerId), {
          module: 'users',
          operation: 'bootstrap_read_marker',
          collection: USERS_STATS_BUCKETS_COLLECTION,
          complexId,
        });
        if (!snap.exists()) {
          return { exists: false, projectionVersion: 0 };
        }
        const data = snap.data() as Record<string, any>;
        return {
          exists: true,
          projectionVersion: Number(data?.projectionVersion || 0),
          status:
            data?.status === 'running' || data?.status === 'completed' || data?.status === 'failed'
              ? data.status
              : undefined,
          needsReconcile: Boolean(data?.needsReconcile),
          phase: typeof data?.phase === 'string' ? data.phase : undefined,
          clientsProcessed:
            typeof data?.clientsProcessed === 'number' ? data.clientsProcessed : undefined,
          bookingsProcessed:
            typeof data?.bookingsProcessed === 'number' ? data.bookingsProcessed : undefined,
          writesCommitted:
            typeof data?.writesCommitted === 'number' ? data.writesCommitted : undefined,
          totalPlannedWrites:
            typeof data?.totalPlannedWrites === 'number' ? data.totalPlannedWrites : undefined,
          updatedAtMs: typeof data?.updatedAtMs === 'number' ? data.updatedAtMs : undefined,
          completedAtMs: typeof data?.completedAtMs === 'number' ? data.completedAtMs : undefined,
        };
      } catch (error) {
        if (isUsersPermissionDeniedError(error)) {
          handleFirestoreError(error, OperationType.GET, USERS_STATS_BUCKETS_COLLECTION);
        }
        throw error;
      }
    },
    async writeMarker(complexId, payload) {
      const markerId = buildBackfillMarkerDocId(complexId);
      try {
        await setDoc(doc(db, USERS_STATS_BUCKETS_COLLECTION, markerId), payload, { merge: true });
      } catch (error) {
        if (isUsersPermissionDeniedError(error)) {
          handleFirestoreError(error, OperationType.WRITE, USERS_STATS_BUCKETS_COLLECTION);
        }
        throw error;
      }
    },
    sourceAdapter: {
      paginateClients: ({ complexId, batchSize, onBatch }) =>
        paginateFirestoreCollectionForComplex({
          collectionName: 'users',
          complexId,
          batchSize,
          onBatch,
        }),
      paginateBookings: ({ complexId, batchSize, onBatch }) =>
        paginateFirestoreCollectionForComplex({
          collectionName: 'bookings',
          complexId,
          batchSize,
          onBatch,
        }),
      async listExistingProjectionDocs(collectionName, complexId) {
        const docs: Array<{ id: string; data: Record<string, any> }> = [];
        await paginateFirestoreCollectionForComplex({
          collectionName,
          complexId,
          batchSize: 250,
          onBatch: (batch) => {
            docs.push(...batch);
          },
        });
        return docs;
      },
    },
    writeAdapter: firestoreWriteAdapter,
  };
}

function isMarkerCompleteForCurrentVersion(marker: UsersBootstrapMarkerState): boolean {
  if (!marker.exists) return false;
  if (Number(marker.projectionVersion || 0) < USERS_PROJECTION_VERSION) return false;
  if (marker.needsReconcile === true) return false;
  if (marker.status === 'running' || marker.status === 'failed') return false;
  return marker.status === 'completed' || marker.status === undefined;
}

async function isProjectionIntegrityIntact(
  complexId: string,
  adapter: UsersBootstrapAdapter
): Promise<boolean> {
  const startGen = getUsersCurrentSessionGen();
  const startCacheEpoch = getUsersCacheEpoch(complexId);
  const startEntityEpoch = sharedEntityStore.getCollectionEpoch(
    complexId,
    USERS_STATS_BUCKETS_COLLECTION
  );
  const readStartedAtMs = Date.now();
  const totalBucketId = buildStatsBucketDocId(complexId, 'total', USERS_TOTAL_PERIOD_KEY);
  const totalSnap = await adapter.writeAdapter.getDoc(USERS_STATS_BUCKETS_COLLECTION, totalBucketId);
  if (!totalSnap.exists || !totalSnap.data) {
    return false;
  }

  const raw = totalSnap.data as Record<string, any>;
  const rawComplexId = String(raw.complexId || '').trim();
  const rawGrain = raw.grain;
  const rawPeriodKey = String(raw.periodKey || '').trim();
  const hasPayload = Object.keys(raw).length > 0;
  const canHydrate =
    hasPayload &&
    isSessionGenerationCurrent(startGen) &&
    getUsersCacheEpoch(complexId) === startCacheEpoch &&
    sharedEntityStore.getCollectionEpoch(complexId, USERS_STATS_BUCKETS_COLLECTION) ===
      startEntityEpoch &&
    (!rawComplexId || rawComplexId === complexId) &&
    (!rawGrain || rawGrain === 'total') &&
    (!rawPeriodKey || rawPeriodKey === USERS_TOTAL_PERIOD_KEY);

  if (canHydrate) {
    const bucketDoc: ComplexUserStatsBucketDoc = {
      id: String(totalSnap.id || totalBucketId),
      complexId: rawComplexId,
      grain: 'total',
      periodKey: rawPeriodKey || USERS_TOTAL_PERIOD_KEY,
      newUsersCount: Number(raw.newUsersCount || 0),
      activePlayersCount: Number(raw.activePlayersCount || 0),
      organizersCount: Number(raw.organizersCount || 0),
      updatedAtMs: Number(raw.updatedAtMs || 0),
    };
    sharedEntityStore.upsertEntity({
      complexId,
      collection: USERS_STATS_BUCKETS_COLLECTION,
      documentId: totalBucketId,
      data: bucketDoc,
      provenance: 'point_lookup',
      fidelity: 'raw',
      representation: 'bucket_summary',
      updatedAtMs: readStartedAtMs,
      expectedEpoch: startEntityEpoch,
    });
  }

  return true;
}

async function runCheckpointedBackfill(params: {
  complexId: string;
  adapter: UsersBootstrapAdapter;
  temporalContext?: TemporalContext;
  now?: Date;
  skipInvalidation?: boolean;
}): Promise<BackfillComplexUsersResult> {
  const { complexId, adapter, temporalContext, now, skipInvalidation = true } = params;
  const markerId = buildBackfillMarkerDocId(complexId);
  const startedAtMs = Date.now();

  const buildBaseMarkerPayload = (
    status: 'running' | 'completed' | 'failed',
    extra: Record<string, any> = {}
  ) => ({
    ...buildEmptyStatsBucket(complexId, 'day', `backfill_v${USERS_PROJECTION_VERSION}`, Date.now()),
    id: markerId,
    kind: 'backfill_marker',
    projectionVersion: USERS_PROJECTION_VERSION,
    status,
    needsReconcile: status === 'completed' ? false : true,
    startedAtMs,
    updatedAtMs: Date.now(),
    ...extra,
  });

  await adapter.writeMarker(
    complexId,
    buildBaseMarkerPayload('running', {
      phase: 'starting',
    })
  );

  try {
    const result = await backfillComplexUsersDirectoryAndAggregates({
      complexId,
      sourceAdapter: adapter.sourceAdapter,
      writeAdapter: adapter.writeAdapter,
      temporalContext: temporalContext ?? DEFAULT_COMPLEX_TIMEZONE,
      now,
      skipInvalidation,
      onPhaseChange: async (progress) => {
        await adapter.writeMarker(
          complexId,
          buildBaseMarkerPayload('running', {
            phase: progress.phase,
            clientsProcessed: progress.clientsProcessed,
            bookingsProcessed: progress.bookingsProcessed,
            writesCommitted: progress.writesCommitted,
            totalPlannedWrites: progress.totalPlannedWrites,
          })
        );
      },
    });

    const totalPlannedWrites =
      result.directoryDocsWritten + result.statsBucketsWritten + result.statsMembersWritten;
    await adapter.writeMarker(
      complexId,
      buildBaseMarkerPayload('completed', {
        phase: 'completed',
        needsReconcile: false,
        clientsProcessed: result.clientsProcessed,
        bookingsProcessed: result.bookingsProcessed,
        writesCommitted: totalPlannedWrites,
        totalPlannedWrites,
        completedAtMs: Date.now(),
      })
    );

    return result;
  } catch (error: any) {
    try {
      await adapter.writeMarker(
        complexId,
        buildBaseMarkerPayload('failed', {
          phase: 'failed',
          needsReconcile: true,
          lastError: String(error?.message || error || 'unknown_error').slice(0, 300),
        })
      );
    } catch {
      // Preserve primary failure if marker update itself fails
    }
    throw error;
  }
}

export async function markComplexUsersNeedsReconcile(params: {
  complexId: string;
  reason?: string;
  bootstrapAdapter?: UsersBootstrapAdapter;
}): Promise<void> {
  const cleanComplexId = String(params.complexId || '').trim();
  if (!cleanComplexId) return;

  verifiedBootstrapComplexIds.delete(cleanComplexId);
  const adapter = params.bootstrapAdapter ?? createFirestoreUsersBootstrapAdapter();
  const markerId = buildBackfillMarkerDocId(cleanComplexId);
  await adapter.writeMarker(cleanComplexId, {
    ...buildEmptyStatsBucket(cleanComplexId, 'day', `backfill_v${USERS_PROJECTION_VERSION}`, Date.now()),
    id: markerId,
    kind: 'backfill_marker',
    projectionVersion: USERS_PROJECTION_VERSION,
    needsReconcile: true,
    reconcileReason: String(params.reason || 'sync_failure').slice(0, 200),
    updatedAtMs: Date.now(),
  });
}

export async function ensureComplexUsersProjectionReady(params: {
  complexId: string;
  temporalContext?: TemporalContext;
  bootstrapAdapter?: UsersBootstrapAdapter;
  now?: Date;
  signal?: AbortSignal;
}): Promise<{
  mode: 'firestore';
  backfilled: boolean;
  result?: BackfillComplexUsersResult;
}> {
  const cleanComplexId = String(params.complexId || '').trim();
  if (!cleanComplexId) {
    throw new Error('complexId requerido para inicializar Usuarios.');
  }
  if (params.signal?.aborted) {
    const err = new Error('Inicialización de Usuarios cancelada.');
    err.name = 'AbortError';
    throw err;
  }

  if (verifiedBootstrapComplexIds.has(cleanComplexId)) {
    return { mode: 'firestore', backfilled: false };
  }

  const adapter = params.bootstrapAdapter ?? createFirestoreUsersBootstrapAdapter();
  const dedupeKey = `users_module::${cleanComplexId}::bootstrap`;

  return sharedInFlightCoordinator.run({
    scope: DEFAULT_USERS_BOOTSTRAP_SCOPE,
    key: dedupeKey,
    signal: params.signal,
    abortMessage: 'Inicialización de Usuarios cancelada.',
    task: async () => {
      if (verifiedBootstrapComplexIds.has(cleanComplexId)) {
        return { mode: 'firestore', backfilled: false };
      }

      const startGen = getUsersCurrentSessionGen();
      const marker = await adapter.readMarker(cleanComplexId);
      if (isMarkerCompleteForCurrentVersion(marker)) {
        const intact = await isProjectionIntegrityIntact(cleanComplexId, adapter);
        if (intact) {
          if (isSessionGenerationCurrent(startGen)) {
            verifiedBootstrapComplexIds.add(cleanComplexId);
          }
          return { mode: 'firestore', backfilled: false };
        }
      }

      const result = await runCheckpointedBackfill({
        complexId: cleanComplexId,
        adapter,
        temporalContext: params.temporalContext,
        now: params.now,
        skipInvalidation: true,
      });

      if (isSessionGenerationCurrent(startGen)) {
        verifiedBootstrapComplexIds.add(cleanComplexId);
      }
      return { mode: 'firestore', backfilled: true, result };
    },
  });
}

export async function reconcileComplexUsersProjection(params: {
  complexId: string;
  temporalContext?: TemporalContext;
  bootstrapAdapter?: UsersBootstrapAdapter;
  now?: Date;
  signal?: AbortSignal;
}): Promise<{
  mode: 'firestore';
  reconciled: true;
  result: BackfillComplexUsersResult;
}> {
  const cleanComplexId = String(params.complexId || '').trim();
  if (!cleanComplexId) {
    throw new Error('complexId requerido para reconciliar proyecciones de Usuarios.');
  }
  if (params.signal?.aborted) {
    const err = new Error('Reconciliación de Usuarios cancelada.');
    err.name = 'AbortError';
    throw err;
  }

  verifiedBootstrapComplexIds.delete(cleanComplexId);
  const adapter = params.bootstrapAdapter ?? createFirestoreUsersBootstrapAdapter();
  const dedupeKey = `users_module::${cleanComplexId}::reconcile`;

  return sharedInFlightCoordinator.run({
    scope: DEFAULT_USERS_BOOTSTRAP_SCOPE,
    key: dedupeKey,
    signal: params.signal,
    abortMessage: 'Reconciliación de Usuarios cancelada.',
    task: async () => {
      const result = await runCheckpointedBackfill({
        complexId: cleanComplexId,
        adapter,
        temporalContext: params.temporalContext,
        now: params.now,
        skipInvalidation: true,
      });

      invalidateUsersModuleCache(cleanComplexId, {
        affectsStats: true,
        affectsDirectory: true,
        reason: 'reconciliation_completed',
      });
      verifiedBootstrapComplexIds.add(cleanComplexId);
      return {
        mode: 'firestore',
        reconciled: true,
        result,
      };
    },
  });
}
