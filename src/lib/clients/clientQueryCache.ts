import {
  cloneEntityData,
  getSessionGeneration,
  isSessionGenerationCurrent,
  registerSessionResetHandler,
  sharedEntityStore,
  sharedQueryPageStore,
} from '../../shared/data';
import type { GetEntityOptions, QueryIdentityDescriptor } from '../../shared/data';
import { getComplexAliasIds, isUserHiddenForComplex, normalizePhoneNumber } from '../crmActivityIndex';
import { invalidateFinanceCache } from '../financeQueries';
import {
  CLIENT_QUERY_NAMESPACES,
  DEFAULT_CLIENT_CACHE_TTL_MS,
  type ClientCacheInvalidationEvent,
  type ClientCacheInvalidationOptions,
  type ClientCacheStats,
  type ClientRawRecord,
} from './clientQueryTypes';
import {
  assertValidClientComplexId,
  compareDocIdsAsc,
  isClientAccessibleToComplex,
  isClientVisibleInComplex,
  isSyntheticClientId,
} from './clientQueryValidation';

const writeGuardEpochByComplex = new Map<string, number>();
let clientEpochFloor = 0;

const activeListenerIdsByComplex = new Map<string, Set<string>>();
const invalidationListeners = new Map<string, Set<(event?: ClientCacheInvalidationEvent) => void>>();

sharedEntityStore.registerProtectedProvider(
  'clients_active_listeners',
  'pinned',
  (complexId, collection) => {
    if (collection !== 'clients') return new Set<string>();
    return activeListenerIdsByComplex.get(complexId) ?? new Set<string>();
  }
);

export function getClientsCacheEpoch(complexId: string): number {
  const cleanComplexId = assertValidClientComplexId(complexId, 'cache_lookup');
  return Math.max(clientEpochFloor, writeGuardEpochByComplex.get(cleanComplexId) ?? 0);
}

export function bumpClientsCacheEpoch(complexId: string, bumpEntityEpoch = false): number {
  const cleanComplexId = assertValidClientComplexId(complexId, 'cache_lookup');
  const next = getClientsCacheEpoch(cleanComplexId) + 1;
  writeGuardEpochByComplex.set(cleanComplexId, next);
  if (bumpEntityEpoch) {
    sharedEntityStore.bumpCollectionEpoch(cleanComplexId, 'clients');
  }
  return next;
}

export function subscribeToClientsCacheInvalidation(
  complexId: string,
  callback: (event?: ClientCacheInvalidationEvent) => void
): () => void {
  const cleanComplexId = assertValidClientComplexId(complexId, 'cache_lookup');
  let set = invalidationListeners.get(cleanComplexId);
  if (!set) {
    set = new Set();
    invalidationListeners.set(cleanComplexId, set);
  }
  set.add(callback);
  return () => {
    const cur = invalidationListeners.get(cleanComplexId);
    if (!cur) return;
    cur.delete(callback);
    if (cur.size === 0) {
      invalidationListeners.delete(cleanComplexId);
    }
  };
}

function notifyClientsCacheInvalidation(
  complexId?: string,
  event?: ClientCacheInvalidationEvent
): void {
  if (!complexId) {
    for (const listeners of invalidationListeners.values()) {
      for (const cb of Array.from(listeners)) {
        try {
          cb(event);
        } catch (err) {
          console.warn('[clientsQueryCache] Error en listener de invalidación:', err);
        }
      }
    }
    return;
  }
  const listeners = invalidationListeners.get(complexId);
  if (!listeners) return;
  for (const cb of Array.from(listeners)) {
    try {
      cb(event);
    } catch (err) {
      console.warn('[clientsQueryCache] Error en listener de invalidación:', err);
    }
  }
}

export function buildClientsPageDescriptor(params: {
  complexId: string;
  pageSize: number;
  includeHidden?: boolean;
}): QueryIdentityDescriptor {
  return {
    complexId: assertValidClientComplexId(params.complexId, 'cache_lookup'),
    collection: 'clients',
    namespace: CLIENT_QUERY_NAMESPACES.PAGE,
    filters: {
      includeHidden: Boolean(params.includeHidden),
    },
    sort: [{ field: '__name__', direction: 'asc' }],
    pageSize: params.pageSize,
  };
}

export function buildFullComplexClientsDescriptor(
  complexId: string,
  includeHidden = false
): QueryIdentityDescriptor {
  return {
    complexId: assertValidClientComplexId(complexId, 'cache_lookup'),
    collection: 'clients',
    namespace: CLIENT_QUERY_NAMESPACES.FULL_COMPLEX,
    filters: { includeHidden: Boolean(includeHidden) },
    sort: [{ field: '__name__', direction: 'asc' }],
  };
}

export function buildPhoneLookupDescriptor(params: {
  complexId: string;
  normalizedPhone?: string;
  rawPhone?: string;
  canonicalId?: string;
  includeHidden?: boolean;
}): QueryIdentityDescriptor {
  return {
    complexId: assertValidClientComplexId(params.complexId, 'cache_lookup'),
    collection: 'clients',
    namespace: CLIENT_QUERY_NAMESPACES.PHONE_LOOKUP,
    filters: {
      normalizedPhone: params.normalizedPhone || '',
      rawPhone: params.rawPhone || '',
      canonicalId: params.canonicalId || '',
      includeHidden: Boolean(params.includeHidden),
    },
  };
}

export function isClientsScopeCompleteInMemory(
  complexId: string,
  options?: { freshnessTtlMs?: number; includeHidden?: boolean }
): boolean {
  const cleanComplexId = String(complexId ?? '').trim();
  if (!cleanComplexId) return false;
  if (activeListenerIdsByComplex.has(cleanComplexId)) {
    return true;
  }
  const descriptor = buildFullComplexClientsDescriptor(
    cleanComplexId,
    Boolean(options?.includeHidden)
  );
  const entry = sharedQueryPageStore.findQuery(descriptor);
  if (!entry || entry.completeness !== 'complete') return false;
  return sharedQueryPageStore.isFresh(entry, {
    freshnessTtlMs: options?.freshnessTtlMs ?? DEFAULT_CLIENT_CACHE_TTL_MS,
    verifyEntitiesIntact: true,
    minFidelity: 'raw',
  });
}

export function syncClientsListenerSnapshot(
  complexId: string,
  rawDocs: ReadonlyArray<Record<string, any> & { id: string }>,
  options?: {
    sessionGeneration?: number;
    updatedAtMs?: number;
  }
): ClientRawRecord[] {
  const cleanComplexId = assertValidClientComplexId(complexId, 'cache_lookup');
  if (
    options?.sessionGeneration !== undefined &&
    !isSessionGenerationCurrent(options.sessionGeneration)
  ) {
    return [];
  }

  const nowMs = options?.updatedAtMs ?? Date.now();
  const prevIds = activeListenerIdsByComplex.get(cleanComplexId) ?? new Set<string>();
  const nextIds = new Set<string>();
  const sanitizedDocs: ClientRawRecord[] = [];

  for (const raw of rawDocs) {
    if (!raw?.id) continue;
    const id = String(raw.id).trim();
    if (!id || !isClientAccessibleToComplex(raw, cleanComplexId)) continue;
    nextIds.add(id);
    sanitizedDocs.push({ ...cloneEntityData(raw), id } as ClientRawRecord);
  }

  activeListenerIdsByComplex.set(cleanComplexId, nextIds);

  for (const oldId of prevIds) {
    if (!nextIds.has(oldId)) {
      sharedEntityStore.deleteEntity(cleanComplexId, 'clients', oldId, 'listener_snapshot_removed');
    }
  }

  if (sanitizedDocs.length > 0) {
    sharedEntityStore.upsertEntities({
      complexId: cleanComplexId,
      collection: 'clients',
      docs: sanitizedDocs,
      provenance: 'live_listener',
      fidelity: 'raw',
      representation: 'raw',
      updatedAtMs: nowMs,
      forceOverwrite: true,
    });
  }

  return sanitizedDocs
    .filter((u) => isClientVisibleInComplex(u, cleanComplexId))
    .sort((a, b) => compareDocIdsAsc(String(a.id), String(b.id)));
}

export function releaseClientsListenerSnapshot(complexId: string): void {
  const cleanComplexId = String(complexId ?? '').trim();
  if (!cleanComplexId) return;
  activeListenerIdsByComplex.delete(cleanComplexId);
}

export function upsertClientInCache(
  complexId: string,
  doc: Record<string, any> & { id: string },
  options?: {
    provenance?: 'live_listener' | 'point_lookup' | 'paged_query' | 'full_collection_query' | 'mutation_patch';
    forceOverwrite?: boolean;
    updatedAtMs?: number;
  }
): boolean {
  const cleanComplexId = assertValidClientComplexId(complexId, 'cache_lookup');
  if (!doc?.id || isSyntheticClientId(doc.id)) return false;
  if (!isClientAccessibleToComplex(doc, cleanComplexId)) return false;

  const res = sharedEntityStore.upsertEntity({
    complexId: cleanComplexId,
    collection: 'clients',
    documentId: String(doc.id).trim(),
    data: { ...cloneEntityData(doc), id: String(doc.id).trim() },
    provenance: options?.provenance ?? 'mutation_patch',
    fidelity: 'raw',
    representation: 'raw',
    forceOverwrite: options?.forceOverwrite ?? true,
    updatedAtMs: options?.updatedAtMs ?? Date.now(),
  });
  return res.stored;
}

export function patchClientInCache(
  complexId: string,
  clientId: string,
  patch: Record<string, any>,
  options?: {
    updatedAtMs?: number;
  }
): boolean {
  const cleanComplexId = assertValidClientComplexId(complexId, 'cache_lookup');
  const cleanId = String(clientId ?? '').trim();
  if (!cleanId || isSyntheticClientId(cleanId)) return false;

  const existing = sharedEntityStore.getEntity<ClientRawRecord>(
    cleanComplexId,
    'clients',
    cleanId,
    { allowStale: true, touchAccess: false }
  );
  if (!existing) return false;

  const res = sharedEntityStore.upsertEntity({
    complexId: cleanComplexId,
    collection: 'clients',
    documentId: cleanId,
    data: cloneEntityData(patch),
    mode: 'patch',
    provenance: 'mutation_patch',
    fidelity: 'raw',
    representation: 'raw',
    forceOverwrite: true,
    updatedAtMs: options?.updatedAtMs ?? Date.now(),
  });
  return res.stored;
}

export function deleteClientFromCache(
  complexId: string,
  clientId: string,
  reason = 'client_deleted'
): boolean {
  const cleanComplexId = assertValidClientComplexId(complexId, 'cache_lookup');
  const cleanId = String(clientId ?? '').trim();
  if (!cleanId) return false;
  const listenerSet = activeListenerIdsByComplex.get(cleanComplexId);
  listenerSet?.delete(cleanId);
  return sharedEntityStore.deleteEntity(cleanComplexId, 'clients', cleanId, reason);
}

export function getCachedClientById(
  complexId: string,
  clientId: string,
  options?: GetEntityOptions
): ClientRawRecord | null {
  const cleanComplexId = String(complexId ?? '').trim();
  const cleanId = String(clientId ?? '').trim();
  if (!cleanComplexId || !cleanId || isSyntheticClientId(cleanId)) return null;

  const entry = sharedEntityStore.getEntity<ClientRawRecord>(
    cleanComplexId,
    'clients',
    cleanId,
    options
  );
  if (!entry || !isClientAccessibleToComplex(entry, cleanComplexId)) {
    return null;
  }
  return entry;
}

export function listCachedClientsForComplex(
  complexId: string,
  options?: {
    includeHidden?: boolean;
    allowStale?: boolean;
    freshnessTtlMs?: number;
  }
): ClientRawRecord[] {
  const cleanComplexId = String(complexId ?? '').trim();
  if (!cleanComplexId) return [];
  const includeHidden = Boolean(options?.includeHidden);

  const items = sharedEntityStore.listEntities<ClientRawRecord>(
    cleanComplexId,
    'clients',
    (doc) =>
      includeHidden
        ? isClientAccessibleToComplex(doc, cleanComplexId)
        : isClientVisibleInComplex(doc, cleanComplexId),
    {
      allowStale: options?.allowStale ?? true,
      freshnessTtlMs: options?.freshnessTtlMs,
      minFidelity: 'raw',
    }
  );

  return items.sort((a, b) => compareDocIdsAsc(String(a.id), String(b.id)));
}

export function getHiddenClientsForComplexFromCache(complexId?: string | null): ClientRawRecord[] {
  const cleanComplexId = String(complexId ?? '').trim();
  if (!cleanComplexId) return [];

  return sharedEntityStore.listEntities<ClientRawRecord>(
    cleanComplexId,
    'clients',
    (doc) => isClientAccessibleToComplex(doc, cleanComplexId) && isUserHiddenForComplex(doc, cleanComplexId),
    { allowStale: true, minFidelity: 'raw' }
  );
}

export function findHiddenOrExistingClientInCache(
  complexId: string | undefined | null,
  criteria: {
    id?: string | number | null;
    phone?: string | null;
    canonicalId?: string | null;
  }
): ClientRawRecord | null {
  const cleanComplexId = String(complexId ?? '').trim();
  if (!cleanComplexId) return null;

  const rawId = criteria.id !== undefined && criteria.id !== null ? String(criteria.id).trim() : '';
  const validId = rawId && !isSyntheticClientId(rawId) ? rawId : '';
  if (validId) {
    const direct = getCachedClientById(cleanComplexId, validId, { allowStale: true });
    if (direct) return direct;
  }

  const validCanon = criteria.canonicalId ? String(criteria.canonicalId).trim() : '';
  const normPhone = normalizePhoneNumber(criteria.phone);
  if (!validCanon && !normPhone) return null;

  const allInScope = sharedEntityStore.listEntities<ClientRawRecord>(
    cleanComplexId,
    'clients',
    (doc) => isClientAccessibleToComplex(doc, cleanComplexId),
    { allowStale: true, minFidelity: 'raw' }
  );

  // Priorizar fichas visibles/locales sobre ocultas o inactivas
  allInScope.sort((a, b) => {
    const hiddenDiff =
      Number(isUserHiddenForComplex(a, cleanComplexId)) -
      Number(isUserHiddenForComplex(b, cleanComplexId));
    if (hiddenDiff !== 0) return hiddenDiff;
    return compareDocIdsAsc(String(a.id), String(b.id));
  });

  for (const u of allInScope) {
    const uCanon = u.canonicalId || u.canonicalUserId || u.personId || u.erpUserId;
    if (validCanon && (String(uCanon || '').trim() === validCanon || String(u.id).trim() === validCanon)) {
      return u;
    }
    if (normPhone && normalizePhoneNumber(u.phone) === normPhone) {
      return u;
    }
  }

  return null;
}

export function invalidateClientsCache(
  complexId?: string,
  options?: ClientCacheInvalidationOptions
): number {
  if (!complexId) {
    clientEpochFloor += 1;
    sharedEntityStore.bumpCollectionEpoch('*', 'clients');
    const removed = sharedQueryPageStore.invalidateQueries({
      collection: 'clients',
      mode: 'evict',
    });
    notifyClientsCacheInvalidation(undefined, {
      reason: options?.reason,
      clientIds: options?.clientIds,
      invalidatedAtMs: Date.now(),
    });
    return removed;
  }

  const cleanComplexId = assertValidClientComplexId(complexId, 'cache_lookup');
  bumpClientsCacheEpoch(cleanComplexId, Boolean(options?.bumpEpoch));

  const targetNamespaces = new Set<string>();
  if (options?.invalidatePages !== false) {
    targetNamespaces.add(CLIENT_QUERY_NAMESPACES.PAGE);
  }
  if (options?.invalidateFullComplex !== false) {
    targetNamespaces.add(CLIENT_QUERY_NAMESPACES.FULL_COMPLEX);
  }
  if (options?.invalidatePhoneLookups !== false) {
    targetNamespaces.add(CLIENT_QUERY_NAMESPACES.PHONE_LOOKUP);
  }

  let removed = 0;
  for (const ns of targetNamespaces) {
    removed += sharedQueryPageStore.invalidateQueries({
      complexId: cleanComplexId,
      collection: 'clients',
      namespace: ns,
      mode: 'evict',
    });
  }

  if (options?.clientIds && options.clientIds.length > 0) {
    invalidateFinanceCache(cleanComplexId, {
      collections: ['operations', 'transactions', 'financial_movements'],
      userIds: options.clientIds,
      affectsPending: false,
      reason: options.reason || 'client_updated',
    });
  }

  notifyClientsCacheInvalidation(cleanComplexId, {
    complexId: cleanComplexId,
    reason: options?.reason,
    clientIds: options?.clientIds,
    invalidatedAtMs: Date.now(),
  });

  return removed;
}

export function markClientHiddenInCache(
  complexId: string,
  clientId: string
): boolean {
  const cleanComplexId = assertValidClientComplexId(complexId, 'mutate_client');
  const cleanId = String(clientId ?? '').trim();
  if (!cleanId || isSyntheticClientId(cleanId)) return false;

  const aliases = getComplexAliasIds(cleanComplexId);
  const existing = getCachedClientById(cleanComplexId, cleanId, { allowStale: true });
  if (!existing) {
    return false;
  }

  const prevHidden = Array.isArray(existing.hiddenForComplexIds)
    ? existing.hiddenForComplexIds.map(String)
    : [];
  const nextHidden = Array.from(new Set([...prevHidden, ...aliases]));

  return patchClientInCache(cleanComplexId, cleanId, {
    hiddenForComplexIds: nextHidden,
    updatedAt: new Date().toISOString(),
  });
}

export function getClientsCacheStats(complexId?: string): ClientCacheStats {
  const cleanComplexId = complexId ? assertValidClientComplexId(complexId, 'cache_lookup') : undefined;
  const entityStats = sharedEntityStore.getStats(cleanComplexId, 'clients');
  const queryStats = sharedQueryPageStore.getStats(cleanComplexId, 'clients');

  return {
    activeChannelCount: cleanComplexId
      ? Number(activeListenerIdsByComplex.has(cleanComplexId))
      : activeListenerIdsByComplex.size,
    entityStoreCount: entityStats.totalEntities,
    queryPageCount: queryStats.totalQueries,
    retainedScopeCount: sharedEntityStore.listScopeComplexIds('clients').length,
  };
}

export function resetClientsQueryStateForTests(): void {
  activeListenerIdsByComplex.clear();
  writeGuardEpochByComplex.clear();
  clientEpochFloor = 0;
  invalidationListeners.clear();
  sharedQueryPageStore.invalidateQueries({
    collection: 'clients',
    mode: 'evict',
  });
  sharedEntityStore.clearScope(undefined, 'clients');
}

registerSessionResetHandler(() => {
  resetClientsQueryStateForTests();
});
