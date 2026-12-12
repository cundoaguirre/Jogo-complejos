import {
  getSessionGeneration,
  registerSessionResetHandler,
  sharedEntityStore,
  sharedInFlightCoordinator,
  sharedQueryPageStore,
} from '../../../shared/data';
import { DEFAULT_COMPLEX_TIMEZONE, type TemporalContext } from '../../../shared/temporal';
import { getCachedComplejoDocSnapshot } from '../../../lib/catalogs/catalogCache';
import {
  USERS_DIRECTORY_COLLECTION,
  USERS_STATS_BUCKETS_COLLECTION,
} from '../types/users.types';

export const USERS_MODULE_NAMESPACE = 'users_directory';
export const DEFAULT_USERS_CACHE_TTL_MS = 60_000;
export const DEFAULT_COMPLEX_TEMPORAL_CACHE_TTL_MS = 5 * 60_000;

export interface UsersCacheInvalidationEvent {
  complexId: string;
  affectsStats: boolean;
  affectsDirectory: boolean;
  reason: string;
  epoch: number;
  emittedAtMs: number;
}

type InvalidationListener = (event: UsersCacheInvalidationEvent) => void;
type BootstrapResetHandler = () => void;

const cacheEpochByComplex = new Map<string, number>();
const listenersByComplex = new Map<string, Set<InvalidationListener>>();
const bootstrapResetHandlers = new Set<BootstrapResetHandler>();
const complexTemporalCache = new Map<string, { data: Record<string, any>; cachedAtMs: number }>();

export function registerUsersBootstrapResetHandler(handler: BootstrapResetHandler): void {
  bootstrapResetHandlers.add(handler);
}

export async function resolveCachedComplexTemporalContext(params: {
  complexId: string;
  temporalContext?: TemporalContext;
  getComplexData?: (complexId: string) => Promise<Record<string, any> | null>;
  ttlMs?: number;
}): Promise<TemporalContext> {
  if (params.temporalContext !== undefined) {
    return params.temporalContext;
  }

  const cleanComplexId = normalizeComplexId(params.complexId);
  if (!cleanComplexId) return DEFAULT_COMPLEX_TIMEZONE;

  const catalogSnap = getCachedComplejoDocSnapshot(cleanComplexId, { allowStale: true });
  if (catalogSnap?.exists && catalogSnap.data) {
    return catalogSnap.data;
  }

  const nowMs = Date.now();
  const ttlMs = params.ttlMs ?? DEFAULT_COMPLEX_TEMPORAL_CACHE_TTL_MS;
  const cached = complexTemporalCache.get(cleanComplexId);
  if (cached && nowMs - cached.cachedAtMs <= ttlMs) {
    return cached.data;
  }

  if (params.getComplexData) {
    const startGen = getSessionGeneration();
    try {
      const fetched = await params.getComplexData(cleanComplexId);
      if (fetched && typeof fetched === 'object' && getSessionGeneration() === startGen) {
        complexTemporalCache.set(cleanComplexId, { data: fetched, cachedAtMs: Date.now() });
        return fetched;
      }
    } catch {
      // Fallback safely to default complex timezone on transient complex fetch failure
    }
  }

  return cached?.data ?? DEFAULT_COMPLEX_TIMEZONE;
}

function normalizeComplexId(complexId: string): string {
  return String(complexId || '').trim();
}

export function getUsersCacheEpoch(complexId: string): number {
  const key = normalizeComplexId(complexId);
  return key ? cacheEpochByComplex.get(key) ?? 0 : 0;
}

export function subscribeToUsersCacheInvalidation(
  complexId: string,
  listener: InvalidationListener
): () => void {
  const key = normalizeComplexId(complexId);
  if (!key) return () => {};
  let set = listenersByComplex.get(key);
  if (!set) {
    set = new Set();
    listenersByComplex.set(key, set);
  }
  set.add(listener);
  return () => {
    const current = listenersByComplex.get(key);
    if (!current) return;
    current.delete(listener);
    if (current.size === 0) {
      listenersByComplex.delete(key);
    }
  };
}

export function invalidateUsersModuleCache(
  complexId: string,
  options: {
    affectsStats?: boolean;
    affectsDirectory?: boolean;
    reason?: string;
  } = {}
): void {
  const cleanComplexId = normalizeComplexId(complexId);
  if (!cleanComplexId) return;

  const reason = options.reason || 'mutation';
  const affectsStats = options.affectsStats ?? true;
  const affectsDirectory = options.affectsDirectory ?? true;
  const nextEpoch = (cacheEpochByComplex.get(cleanComplexId) ?? 0) + 1;
  cacheEpochByComplex.set(cleanComplexId, nextEpoch);

  if (affectsDirectory) {
    sharedQueryPageStore.invalidateQueries({
      complexId: cleanComplexId,
      collection: USERS_DIRECTORY_COLLECTION,
      namespace: USERS_MODULE_NAMESPACE,
      reason,
      mode: 'stale',
      bumpEpoch: false,
    });
    sharedQueryPageStore.invalidateQueries({
      complexId: cleanComplexId,
      collection: USERS_DIRECTORY_COLLECTION,
      namespace: 'analytics_cohorts_directory',
      reason,
      mode: 'stale',
      bumpEpoch: false,
    });
    sharedEntityStore.bumpCollectionEpoch(cleanComplexId, USERS_DIRECTORY_COLLECTION);
  }

  if (affectsStats) {
    sharedEntityStore.bumpCollectionEpoch(cleanComplexId, USERS_STATS_BUCKETS_COLLECTION);
  }

  const listeners = listenersByComplex.get(cleanComplexId);
  if (listeners && listeners.size > 0) {
    const event: UsersCacheInvalidationEvent = {
      complexId: cleanComplexId,
      affectsStats,
      affectsDirectory,
      reason,
      epoch: nextEpoch,
      emittedAtMs: Date.now(),
    };
    for (const listener of Array.from(listeners)) {
      try {
        listener(event);
      } catch (err) {
        console.warn('[UsersCache] Listener error:', err);
      }
    }
  }
}

export function clearUsersModuleCacheSession(): void {
  cacheEpochByComplex.clear();
  listenersByComplex.clear();
  complexTemporalCache.clear();
  for (const handler of bootstrapResetHandlers) {
    try {
      handler();
    } catch {
      // Ignore reset handler error
    }
  }
}

registerSessionResetHandler(() => {
  clearUsersModuleCacheSession();
});

export function resetUsersModuleStateForTests(): void {
  clearUsersModuleCacheSession();
}

export function getUsersCurrentSessionGen(): number {
  return getSessionGeneration();
}
