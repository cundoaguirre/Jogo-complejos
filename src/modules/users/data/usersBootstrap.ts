import {
  collection,
  doc,
  documentId,
  getDoc,
  getDocs,
  limit,
  orderBy,
  query,
  setDoc,
  startAfter,
  where,
} from 'firebase/firestore';
import { db } from '../../../lib/firebase';
import { sharedInFlightCoordinator } from '../../../shared/data';
import { DEFAULT_COMPLEX_TIMEZONE, type TemporalContext } from '../../../shared/temporal';
import { buildEmptyStatsBucket, encodeComplexScopeKey } from '../domain/userPeriods';
import {
  USERS_DIRECTORY_COLLECTION,
  USERS_PROJECTION_VERSION,
  USERS_STATS_BUCKETS_COLLECTION,
  USERS_STATS_MEMBERS_COLLECTION,
  type ComplexUserDirectoryDoc,
  type ComplexUserStatsBucketDoc,
  type ComplexUserStatsMemberDoc,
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
  registerUsersBootstrapResetHandler,
  registerUsersMemoryInvalidationHook,
} from './usersSharedCache';

export interface UsersBootstrapMarkerState {
  exists: boolean;
  projectionVersion: number;
}

export interface UsersBootstrapAdapter {
  readMarker: (complexId: string) => Promise<UsersBootstrapMarkerState>;
  writeMarker: (complexId: string, payload: Record<string, any>) => Promise<void>;
  sourceAdapter: BackfillComplexUsersSourceAdapter;
  writeAdapter: UsersProjectionWriteAdapter;
}

interface MemoryFallbackComplexStore {
  cacheEpoch: number;
  directory: Map<string, ComplexUserDirectoryDoc>;
  buckets: Map<string, ComplexUserStatsBucketDoc>;
  members: Map<string, ComplexUserStatsMemberDoc>;
  builtAtMs: number;
}

const bootstrapModeByComplex = new Map<string, 'firestore' | 'memory_fallback'>();
const memoryStoreByComplex = new Map<string, MemoryFallbackComplexStore>();

export function clearUsersBootstrapSession(): void {
  bootstrapModeByComplex.clear();
  memoryStoreByComplex.clear();
}

registerUsersBootstrapResetHandler(() => {
  clearUsersBootstrapSession();
});

registerUsersMemoryInvalidationHook((complexId, reason) => {
  if (reason === 'backfill_completed') return;
  invalidateUsersMemoryFallbackForComplex(complexId);
});

export function invalidateUsersMemoryFallbackForComplex(complexId: string): void {
  const clean = String(complexId || '').trim();
  if (!clean) return;
  memoryStoreByComplex.delete(clean);
  if (bootstrapModeByComplex.get(clean) === 'memory_fallback') {
    bootstrapModeByComplex.delete(clean);
  }
}

export function isUsersMissingIndexError(error: unknown): boolean {
  const code = String((error as any)?.code ?? '').toLowerCase();
  const msg = String((error as any)?.message ?? '').toLowerCase();
  return (
    code === 'failed-precondition' ||
    code.includes('failed-precondition') ||
    msg.includes('requires an index') ||
    msg.includes('failed-precondition')
  );
}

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

export function isComplexInMemoryFallbackMode(complexId: string): boolean {
  const clean = String(complexId || '').trim();
  if (!clean) return false;
  return bootstrapModeByComplex.get(clean) === 'memory_fallback' && memoryStoreByComplex.has(clean);
}

export function getMemoryFallbackDirectoryDocs(complexId: string): ComplexUserDirectoryDoc[] | null {
  const clean = String(complexId || '').trim();
  if (!clean) return null;
  const store = memoryStoreByComplex.get(clean);
  if (!store || store.cacheEpoch !== getUsersCacheEpoch(clean)) return null;
  return Array.from(store.directory.values());
}

export function getMemoryFallbackBucket(
  complexId: string,
  bucketDocId: string
): ComplexUserStatsBucketDoc | null {
  const clean = String(complexId || '').trim();
  if (!clean) return null;
  const store = memoryStoreByComplex.get(clean);
  if (!store || store.cacheEpoch !== getUsersCacheEpoch(clean)) return null;
  const found = store.buckets.get(bucketDocId);
  return found ? { ...found } : null;
}

function getOrCreateMemoryStore(complexId: string): MemoryFallbackComplexStore {
  const clean = String(complexId || '').trim();
  const epoch = getUsersCacheEpoch(clean);
  const existing = memoryStoreByComplex.get(clean);
  if (existing && existing.cacheEpoch === epoch) {
    return existing;
  }
  const fresh: MemoryFallbackComplexStore = {
    cacheEpoch: epoch,
    directory: new Map(),
    buckets: new Map(),
    members: new Map(),
    builtAtMs: Date.now(),
  };
  memoryStoreByComplex.set(clean, fresh);
  return fresh;
}

export function createInMemoryUsersFallbackWriteAdapter(
  complexId: string
): UsersProjectionWriteAdapter {
  const cleanComplexId = String(complexId || '').trim();

  const getMap = (colName: string) => {
    const store = getOrCreateMemoryStore(cleanComplexId);
    if (colName === USERS_DIRECTORY_COLLECTION) return store.directory as Map<string, any>;
    if (colName === USERS_STATS_BUCKETS_COLLECTION) return store.buckets as Map<string, any>;
    return store.members as Map<string, any>;
  };

  return {
    async getDoc(colName, docId) {
      const found = getMap(colName).get(docId);
      return {
        exists: Boolean(found),
        id: docId,
        data: found ? structuredClone(found) : null,
      };
    },
    async setDoc(colName, docId, data, options) {
      const map = getMap(colName);
      if (options?.merge) {
        const prev = map.get(docId) || {};
        map.set(docId, structuredClone({ ...prev, ...data, id: docId }));
      } else {
        map.set(docId, structuredClone({ ...data, id: docId }));
      }
    },
    async deleteDoc(colName, docId) {
      getMap(colName).delete(docId);
    },
    async queryByLookupKeys(colName, cid, lookupKeys, limitCount = 10) {
      if (cid !== cleanComplexId || !lookupKeys.length) return [];
      const wanted = new Set(lookupKeys);
      const out: Array<{ id: string; data: Record<string, any> }> = [];
      for (const [id, data] of getMap(colName).entries()) {
        if (String(data?.complexId || '').trim() !== cid) continue;
        const keys: string[] = Array.isArray(data?.lookupKeys) ? data.lookupKeys : [];
        if (keys.some((k) => wanted.has(k))) {
          out.push({ id, data: structuredClone(data) });
          if (out.length >= limitCount) break;
        }
      }
      return out;
    },
    async queryAllInComplex(colName, cid) {
      if (cid !== cleanComplexId) return [];
      const out: Array<{ id: string; data: Record<string, any> }> = [];
      for (const [id, data] of getMap(colName).entries()) {
        if (String(data?.complexId || '').trim() === cid) {
          out.push({ id, data: structuredClone(data) });
        }
      }
      return out;
    },
    async commitBatchWrites(writes) {
      for (const w of writes) {
        if (w.kind === 'delete') {
          getMap(w.collectionName).delete(w.docId);
        } else {
          const map = getMap(w.collectionName);
          if (w.merge) {
            const prev = map.get(w.docId) || {};
            map.set(w.docId, structuredClone({ ...prev, ...(w.data || {}), id: w.docId }));
          } else {
            map.set(w.docId, structuredClone({ ...(w.data || {}), id: w.docId }));
          }
        }
      }
    },
  };
}

async function paginateFirestoreCollectionForComplex(params: {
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

  for (let page = 0; page < 250; page += 1) {
    const qRef = query(
      colRef,
      where('complexId', '==', complexId),
      orderBy(docIdField, 'asc'),
      ...(cursor ? [startAfter(cursor)] : []),
      limit(batchSize + 1)
    );
    let snap;
    try {
      snap = await getDocs(qRef);
    } catch (error) {
      if (!isUsersMissingIndexError(error)) {
        throw error;
      }
      const fallbackSnap = await getDocs(query(colRef, where('complexId', '==', complexId)));
      const sorted = fallbackSnap.docs
        .map((d) => ({ id: d.id, data: d.data() as Record<string, any> }))
        .sort((a, b) => a.id.localeCompare(b.id));
      for (let i = 0; i < sorted.length; i += batchSize) {
        const chunk = sorted.slice(i, i + batchSize);
        if (chunk.length > 0) {
          total += chunk.length;
          await onBatch(chunk);
        }
      }
      return total;
    }

    const hasMore = snap.docs.length > batchSize;
    const pageDocs = hasMore ? snap.docs.slice(0, batchSize) : snap.docs;
    if (pageDocs.length === 0) break;

    total += pageDocs.length;
    await onBatch(pageDocs.map((d) => ({ id: d.id, data: d.data() as Record<string, any> })));

    if (!hasMore) break;
    cursor = pageDocs[pageDocs.length - 1];
  }

  return total;
}

export function createFirestoreUsersBootstrapAdapter(): UsersBootstrapAdapter {
  const firestoreWriteAdapter = createFirestoreUsersProjectionWriteAdapter();

  return {
    async readMarker(complexId) {
      const markerId = buildBackfillMarkerDocId(complexId);
      const snap = await getDoc(doc(db, USERS_STATS_BUCKETS_COLLECTION, markerId));
      if (!snap.exists()) {
        return { exists: false, projectionVersion: 0 };
      }
      const data = snap.data() as Record<string, any>;
      return {
        exists: true,
        projectionVersion: Number(data?.projectionVersion || 0),
      };
    },
    async writeMarker(complexId, payload) {
      const markerId = buildBackfillMarkerDocId(complexId);
      await setDoc(doc(db, USERS_STATS_BUCKETS_COLLECTION, markerId), payload, { merge: true });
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
        const snap = await getDocs(
          query(collection(db, collectionName), where('complexId', '==', complexId))
        );
        return snap.docs.map((d) => ({ id: d.id, data: d.data() as Record<string, any> }));
      },
    },
    writeAdapter: firestoreWriteAdapter,
  };
}

export async function ensureComplexUsersProjectionReady(params: {
  complexId: string;
  temporalContext?: TemporalContext;
  bootstrapAdapter?: UsersBootstrapAdapter;
  forceMemoryFallback?: boolean;
  now?: Date;
  signal?: AbortSignal;
}): Promise<{
  mode: 'firestore' | 'memory_fallback';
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

  const epoch = getUsersCacheEpoch(cleanComplexId);
  const currentMode = bootstrapModeByComplex.get(cleanComplexId);
  if (!params.forceMemoryFallback && currentMode === 'firestore') {
    return { mode: 'firestore', backfilled: false };
  }
  const existingMemStore = memoryStoreByComplex.get(cleanComplexId);
  if (
    currentMode === 'memory_fallback' &&
    existingMemStore &&
    existingMemStore.cacheEpoch === epoch
  ) {
    return { mode: 'memory_fallback', backfilled: false };
  }

  const adapter = params.bootstrapAdapter ?? createFirestoreUsersBootstrapAdapter();
  const dedupeKey = `users_module::${cleanComplexId}::ep:${epoch}::bootstrap:${params.forceMemoryFallback ? 'mem' : 'auto'}`;

  return sharedInFlightCoordinator.run({
    scope: adapter,
    key: dedupeKey,
    signal: params.signal,
    abortMessage: 'Inicialización de Usuarios cancelada.',
    task: async () => {
      const recheckMode = bootstrapModeByComplex.get(cleanComplexId);
      if (!params.forceMemoryFallback && recheckMode === 'firestore') {
        return { mode: 'firestore', backfilled: false };
      }
      const recheckMem = memoryStoreByComplex.get(cleanComplexId);
      if (recheckMode === 'memory_fallback' && recheckMem && recheckMem.cacheEpoch === epoch) {
        return { mode: 'memory_fallback', backfilled: false };
      }

      const runMemoryBackfill = async () => {
        memoryStoreByComplex.delete(cleanComplexId);
        getOrCreateMemoryStore(cleanComplexId);
        const memWriteAdapter = createInMemoryUsersFallbackWriteAdapter(cleanComplexId);
        const memSourceAdapter: BackfillComplexUsersSourceAdapter = {
          paginateClients: adapter.sourceAdapter.paginateClients,
          paginateBookings: adapter.sourceAdapter.paginateBookings,
          listExistingProjectionDocs: undefined,
        };
        const result = await backfillComplexUsersDirectoryAndAggregates({
          complexId: cleanComplexId,
          sourceAdapter: memSourceAdapter,
          writeAdapter: memWriteAdapter,
          temporalContext: params.temporalContext ?? DEFAULT_COMPLEX_TIMEZONE,
          now: params.now,
          skipInvalidation: true,
        });
        bootstrapModeByComplex.set(cleanComplexId, 'memory_fallback');
        return { mode: 'memory_fallback' as const, backfilled: true, result };
      };

      if (params.forceMemoryFallback) {
        return runMemoryBackfill();
      }

      try {
        const marker = await adapter.readMarker(cleanComplexId);
        if (marker.exists && marker.projectionVersion >= USERS_PROJECTION_VERSION) {
          bootstrapModeByComplex.set(cleanComplexId, 'firestore');
          return { mode: 'firestore', backfilled: false };
        }

        const result = await backfillComplexUsersDirectoryAndAggregates({
          complexId: cleanComplexId,
          sourceAdapter: adapter.sourceAdapter,
          writeAdapter: adapter.writeAdapter,
          temporalContext: params.temporalContext ?? DEFAULT_COMPLEX_TIMEZONE,
          now: params.now,
          skipInvalidation: true,
        });

        await adapter.writeMarker(cleanComplexId, {
          ...buildEmptyStatsBucket(cleanComplexId, 'day', 'backfill_v1', Date.now()),
          id: buildBackfillMarkerDocId(cleanComplexId),
          kind: 'backfill_marker',
          projectionVersion: USERS_PROJECTION_VERSION,
        });

        bootstrapModeByComplex.set(cleanComplexId, 'firestore');
        return { mode: 'firestore', backfilled: true, result };
      } catch (err) {
        if (isUsersPermissionDeniedError(err)) {
          return runMemoryBackfill();
        }
        throw err;
      }
    },
  });
}
