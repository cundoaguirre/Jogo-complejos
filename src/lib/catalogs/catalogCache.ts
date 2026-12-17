import {
  cloneEntityData,
  getActiveSessionUid,
  getSessionGeneration,
  isSessionGenerationCurrent,
  registerSessionResetHandler,
  sharedEntityStore,
  sharedQueryPageStore,
} from '../../shared/data';
import type { GetEntityOptions, QueryIdentityDescriptor } from '../../shared/data';
import type { ExpenseEntity, Product, ProductBatch, ProductCategory } from '../../types';
import {
  CATALOG_QUERY_NAMESPACES,
  DEFAULT_CATALOG_CACHE_TTL_MS,
  type CatalogCacheInvalidationEvent,
  type CatalogCacheInvalidationOptions,
  type CatalogCacheStats,
  type CatalogDomainCollection,
  type CatalogRawRecord,
  type ComplejoDocSnapshot,
  type VenueProfileRecord,
} from './catalogTypes';
import {
  assertValidCatalogComplexId,
  isCatalogDocOwnedByComplex,
  mapComplejoDocToVenueProfile,
  mapRawDocToCommercialProduct,
  mapRawDocToExpenseCategory,
  mapRawDocToExpenseEntity,
  mapRawDocToExpenseItem,
  sortExpenseEntitiesEs,
} from './catalogValidation';

const writeGuardEpochByComplex = new Map<string, number>();
let catalogEpochFloor = 0;

const activePinnedProductIdsByComplex = new Map<string, Set<string>>();
const activePinnedCategoryIdsByComplex = new Map<string, Set<string>>();
const activePinnedComplejoIdsByComplex = new Map<string, Set<string>>();
const activeProductStreamComplexes = new Set<string>();
const activeExpenseCategoryStreamComplexes = new Set<string>();
const activeExpenseEntityStreamComplexes = new Set<string>();
const activeComplejoStreamComplexes = new Set<string>();

const seededExpenseRubrosTracker = new Set<string>();
const invalidationListeners = new Map<string, Set<(event?: CatalogCacheInvalidationEvent) => void>>();

sharedEntityStore.registerProtectedProvider(
  'catalogs_active_listeners',
  'pinned',
  (complexId, collection) => {
    if (collection === 'products') {
      return activePinnedProductIdsByComplex.get(complexId) ?? new Set<string>();
    }
    if (collection === 'categories') {
      return activePinnedCategoryIdsByComplex.get(complexId) ?? new Set<string>();
    }
    if (collection === 'complejos') {
      return activePinnedComplejoIdsByComplex.get(complexId) ?? new Set<string>();
    }
    return new Set<string>();
  }
);

function getSeedTrackerKey(complexId: string, uid?: string | null): string {
  const cleanUid = String(uid ?? getActiveSessionUid() ?? '').trim() || 'anon';
  return `${cleanUid}::${complexId}`;
}

export function getExpenseRubrosSeedStorageKey(complexId: string, uid?: string | null): string {
  const cleanUid = String(uid ?? getActiveSessionUid() ?? '').trim();
  return cleanUid
    ? `jogo_expense_rubros_seeded_${cleanUid}_${complexId}`
    : `jogo_expense_rubros_seeded_${complexId}`;
}

export function isExpenseRubrosMarkedSeeded(complexId: string, uid?: string | null): boolean {
  const cleanComplexId = assertValidCatalogComplexId(complexId, 'seed_expense_categories');
  const trackerKey = getSeedTrackerKey(cleanComplexId, uid);
  if (seededExpenseRubrosTracker.has(trackerKey)) {
    return true;
  }
  if (typeof window !== 'undefined' && typeof window.localStorage !== 'undefined') {
    try {
      const uidKey = getExpenseRubrosSeedStorageKey(cleanComplexId, uid);
      if (window.localStorage.getItem(uidKey) === 'true') {
        return true;
      }
      // Backwards-compatible check when session has no uid explicitly tracked yet
      if (!String(uid ?? getActiveSessionUid() ?? '').trim()) {
        const legacyKey = `jogo_expense_rubros_seeded_${cleanComplexId}`;
        if (window.localStorage.getItem(legacyKey) === 'true') {
          return true;
        }
      }
    } catch {}
  }
  return false;
}

export function markExpenseRubrosSeeded(complexId: string, uid?: string | null): void {
  const cleanComplexId = assertValidCatalogComplexId(complexId, 'seed_expense_categories');
  seededExpenseRubrosTracker.add(getSeedTrackerKey(cleanComplexId, uid));
  if (typeof window !== 'undefined' && typeof window.localStorage !== 'undefined') {
    try {
      window.localStorage.setItem(getExpenseRubrosSeedStorageKey(cleanComplexId, uid), 'true');
    } catch {}
  }
}

export function getCatalogsCacheEpoch(complexId: string): number {
  const cleanComplexId = assertValidCatalogComplexId(complexId, 'cache_lookup');
  return Math.max(catalogEpochFloor, writeGuardEpochByComplex.get(cleanComplexId) ?? 0);
}

export function bumpCatalogsCacheEpoch(
  complexId: string,
  collections?: CatalogDomainCollection[],
  bumpEntityEpoch = false
): number {
  const cleanComplexId = assertValidCatalogComplexId(complexId, 'cache_lookup');
  const next = getCatalogsCacheEpoch(cleanComplexId) + 1;
  writeGuardEpochByComplex.set(cleanComplexId, next);
  if (bumpEntityEpoch) {
    const targets: CatalogDomainCollection[] =
      collections && collections.length > 0 ? collections : ['complejos', 'products', 'categories'];
    for (const col of targets) {
      sharedEntityStore.bumpCollectionEpoch(cleanComplexId, col);
    }
  }
  return next;
}

export function subscribeToCatalogsCacheInvalidation(
  complexId: string,
  callback: (event?: CatalogCacheInvalidationEvent) => void
): () => void {
  const cleanComplexId = assertValidCatalogComplexId(complexId, 'cache_lookup');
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

function notifyCatalogsCacheInvalidation(
  complexId?: string,
  event?: CatalogCacheInvalidationEvent
): void {
  if (!complexId) {
    for (const listeners of invalidationListeners.values()) {
      for (const cb of Array.from(listeners)) {
        try {
          cb(event);
        } catch (err) {
          console.warn('[catalogCache] Error en listener de invalidación:', err);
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
      console.warn('[catalogCache] Error en listener de invalidación:', err);
    }
  }
}

export function buildComplejoDocDescriptor(complexId: string): QueryIdentityDescriptor {
  const clean = assertValidCatalogComplexId(complexId, 'cache_lookup');
  return {
    complexId: clean,
    collection: 'complejos',
    namespace: CATALOG_QUERY_NAMESPACES.COMPLEJO_DOC,
    filters: { id: clean },
  };
}

export function buildCommercialProductsDescriptor(complexId: string): QueryIdentityDescriptor {
  return {
    complexId: assertValidCatalogComplexId(complexId, 'cache_lookup'),
    collection: 'products',
    namespace: CATALOG_QUERY_NAMESPACES.COMMERCIAL_PRODUCTS,
    filters: { catalogType: 'sale' },
  };
}

export function buildExpenseItemsDescriptor(complexId: string): QueryIdentityDescriptor {
  return {
    complexId: assertValidCatalogComplexId(complexId, 'cache_lookup'),
    collection: 'products',
    namespace: CATALOG_QUERY_NAMESPACES.EXPENSE_ITEMS,
    filters: { catalogType: 'expense' },
  };
}

export function buildExpenseCategoriesDescriptor(complexId: string): QueryIdentityDescriptor {
  return {
    complexId: assertValidCatalogComplexId(complexId, 'cache_lookup'),
    collection: 'categories',
    namespace: CATALOG_QUERY_NAMESPACES.EXPENSE_CATEGORIES,
    filters: { catalogType: 'expense' },
  };
}

export function buildExpenseEntitiesDescriptor(complexId: string): QueryIdentityDescriptor {
  return {
    complexId: assertValidCatalogComplexId(complexId, 'cache_lookup'),
    collection: 'categories',
    namespace: CATALOG_QUERY_NAMESPACES.EXPENSE_ENTITIES,
    filters: { catalogType: 'entity' },
  };
}

export function isProductsScopeCompleteInMemory(
  complexId: string,
  catalogType: 'sale' | 'expense',
  freshnessTtlMs = DEFAULT_CATALOG_CACHE_TTL_MS
): boolean {
  const clean = String(complexId ?? '').trim();
  if (!clean) return false;
  if (activeProductStreamComplexes.has(clean)) {
    return true;
  }
  const descriptor =
    catalogType === 'expense'
      ? buildExpenseItemsDescriptor(clean)
      : buildCommercialProductsDescriptor(clean);
  const entry = sharedQueryPageStore.findQuery(descriptor);
  if (!entry || entry.completeness !== 'complete') return false;
  return sharedQueryPageStore.isFresh(entry, {
    freshnessTtlMs,
    verifyEntitiesIntact: true,
    minFidelity: 'raw',
  });
}

export function isCategoriesScopeCompleteInMemory(
  complexId: string,
  catalogType: 'expense' | 'entity',
  freshnessTtlMs = DEFAULT_CATALOG_CACHE_TTL_MS
): boolean {
  const clean = String(complexId ?? '').trim();
  if (!clean) return false;
  if (catalogType === 'expense' && activeExpenseCategoryStreamComplexes.has(clean)) {
    return true;
  }
  if (catalogType === 'entity' && activeExpenseEntityStreamComplexes.has(clean)) {
    return true;
  }
  const descriptor =
    catalogType === 'expense'
      ? buildExpenseCategoriesDescriptor(clean)
      : buildExpenseEntitiesDescriptor(clean);
  const entry = sharedQueryPageStore.findQuery(descriptor);
  if (!entry || entry.completeness !== 'complete') return false;
  return sharedQueryPageStore.isFresh(entry, {
    freshnessTtlMs,
    verifyEntitiesIntact: true,
    minFidelity: 'raw',
  });
}

export function isComplejoScopeFreshInMemory(
  complexId: string,
  freshnessTtlMs = DEFAULT_CATALOG_CACHE_TTL_MS
): boolean {
  const clean = String(complexId ?? '').trim();
  if (!clean) return false;
  if (activeComplejoStreamComplexes.has(clean)) {
    const entry = sharedEntityStore.getEntityEntry(clean, 'complejos', clean, {
      freshnessTtlMs: Number.POSITIVE_INFINITY,
    });
    return Boolean(entry);
  }
  const entry = sharedQueryPageStore.findQuery(buildComplejoDocDescriptor(clean));
  if (!entry || entry.completeness !== 'complete') return false;
  return sharedQueryPageStore.isFresh(entry, {
    freshnessTtlMs,
    verifyEntitiesIntact: entry.docIds.length > 0,
    minFidelity: 'raw',
  });
}

export function syncComplejoDocSnapshot(
  complexId: string,
  snapshot: ComplejoDocSnapshot,
  options?: {
    expectedEpoch?: number;
    sessionGeneration?: number;
    provenance?: 'live_listener' | 'point_lookup' | 'mutation_patch';
    fromActiveListener?: boolean;
  }
): ComplejoDocSnapshot {
  const cleanComplexId = assertValidCatalogComplexId(complexId, 'fetch_complejo');
  if (
    options?.sessionGeneration !== undefined &&
    !isSessionGenerationCurrent(options.sessionGeneration)
  ) {
    return snapshot;
  }
  if (
    options?.expectedEpoch !== undefined &&
    options.expectedEpoch !== getCatalogsCacheEpoch(cleanComplexId)
  ) {
    return snapshot;
  }

  const nowMs = Date.now();
  const docDescriptor = buildComplejoDocDescriptor(cleanComplexId);
  const queryKey = sharedQueryPageStore.buildKey(docDescriptor);

  if (options?.fromActiveListener) {
    activeComplejoStreamComplexes.add(cleanComplexId);
    if (snapshot.exists && snapshot.data) {
      activePinnedComplejoIdsByComplex.set(cleanComplexId, new Set([cleanComplexId]));
    } else {
      activePinnedComplejoIdsByComplex.delete(cleanComplexId);
    }
  }

  if (snapshot.exists && snapshot.data) {
    const record: CatalogRawRecord = {
      ...cloneEntityData(snapshot.data),
      id: cleanComplexId,
    };
    sharedEntityStore.upsertEntity({
      complexId: cleanComplexId,
      collection: 'complejos',
      documentId: cleanComplexId,
      data: record,
      provenance: options?.provenance ?? 'live_listener',
      fidelity: 'raw',
      representation: 'firestore_raw',
      sourceQueryKey: queryKey,
      updatedAtMs: nowMs,
    });
    sharedQueryPageStore.setCompleteResult({
      descriptor: docDescriptor,
      docIds: [cleanComplexId],
      coverage: {
        kind: 'point',
        hasActiveListener: Boolean(options?.fromActiveListener),
      },
      updatedAtMs: nowMs,
      fidelity: 'raw',
    });
    return {
      exists: true,
      id: cleanComplexId,
      data: record,
    };
  }

  sharedEntityStore.deleteEntity(cleanComplexId, 'complejos', cleanComplexId);
  sharedQueryPageStore.setCompleteResult({
    descriptor: docDescriptor,
    docIds: [],
    coverage: {
      kind: 'point',
      hasActiveListener: Boolean(options?.fromActiveListener),
    },
    updatedAtMs: nowMs,
    fidelity: 'raw',
  });
  return {
    exists: false,
    id: cleanComplexId,
    data: null,
  };
}

export function releaseComplejoListenerSnapshot(complexId: string): void {
  const cleanComplexId = String(complexId ?? '').trim();
  if (!cleanComplexId) return;
  activeComplejoStreamComplexes.delete(cleanComplexId);
  activePinnedComplejoIdsByComplex.delete(cleanComplexId);
}

export function getCachedComplejoDocSnapshot(
  complexId?: string | null,
  options?: GetEntityOptions
): ComplejoDocSnapshot | undefined {
  const cleanComplexId = String(complexId ?? '').trim();
  if (!cleanComplexId) return undefined;
  const cached = sharedEntityStore.getEntity<CatalogRawRecord>(
    cleanComplexId,
    'complejos',
    cleanComplexId,
    {
      allowStale: options?.allowStale ?? true,
      freshnessTtlMs: options?.freshnessTtlMs,
      touchAccess: options?.touchAccess ?? false,
    }
  );
  if (cached) {
    return { exists: true, id: cleanComplexId, data: cached };
  }
  const descriptorEntry = sharedQueryPageStore.findQuery(buildComplejoDocDescriptor(cleanComplexId));
  if (
    descriptorEntry &&
    descriptorEntry.completeness === 'complete' &&
    descriptorEntry.docIds.length === 0 &&
    !descriptorEntry.forcedStale
  ) {
    return { exists: false, id: cleanComplexId, data: null };
  }
  return undefined;
}

export function getCachedVenueProfileFromStore(
  complexId?: string | null
): VenueProfileRecord | null {
  const cached = getCachedComplejoDocSnapshot(complexId);
  if (cached?.exists && cached.data) {
    return mapComplejoDocToVenueProfile(cached.id, cached.data);
  }
  return null;
}

function isDeleteFieldSentinel(val: unknown): boolean {
  if (!val || typeof val !== 'object') return false;
  const candidate = val as Record<string, any>;
  return (
    candidate._methodName === 'deleteField' ||
    candidate.__fieldOp === 'delete' ||
    (typeof candidate.isEqual === 'function' &&
      typeof candidate.constructor?.name === 'string' &&
      candidate.constructor.name.toLowerCase().includes('deletefield'))
  );
}

export function patchComplejoDocInCache(
  complexId: string,
  patch: Record<string, any>,
  options?: { deleteFields?: string[] }
): ComplejoDocSnapshot | null {
  const cleanComplexId = assertValidCatalogComplexId(complexId, 'mutate_catalog');
  const existing = sharedEntityStore.getEntity<CatalogRawRecord>(
    cleanComplexId,
    'complejos',
    cleanComplexId,
    { allowStale: true, touchAccess: false }
  );
  const nextData: CatalogRawRecord = {
    ...(existing ? cloneEntityData(existing) : {}),
    id: cleanComplexId,
  };
  for (const [key, val] of Object.entries(patch || {})) {
    if (key === 'id') continue;
    if (isDeleteFieldSentinel(val)) {
      delete nextData[key];
      continue;
    }
    if (val === undefined) continue;
    nextData[key] = cloneEntityData(val);
  }
  if (Array.isArray(options?.deleteFields)) {
    for (const delKey of options.deleteFields) {
      if (delKey && delKey !== 'id') {
        delete nextData[delKey];
      }
    }
  }
  return syncComplejoDocSnapshot(
    cleanComplexId,
    { exists: true, id: cleanComplexId, data: nextData },
    { provenance: 'mutation_patch', fromActiveListener: activeComplejoStreamComplexes.has(cleanComplexId) }
  );
}

export function syncProductsStreamSnapshot(
  complexId: string,
  rawDocs: ReadonlyArray<CatalogRawRecord>,
  options?: {
    expectedEpoch?: number;
    sessionGeneration?: number;
    provenance?: 'live_listener' | 'full_collection_query';
    fromActiveListener?: boolean;
  }
): {
  commercialProducts: Product[];
  expenseItems: Product[];
} {
  const cleanComplexId = assertValidCatalogComplexId(complexId, 'fetch_products');
  if (
    options?.sessionGeneration !== undefined &&
    !isSessionGenerationCurrent(options.sessionGeneration)
  ) {
    return {
      commercialProducts: getCachedCommercialProducts(cleanComplexId),
      expenseItems: getCachedExpenseItems(cleanComplexId),
    };
  }
  if (
    options?.expectedEpoch !== undefined &&
    options.expectedEpoch !== getCatalogsCacheEpoch(cleanComplexId)
  ) {
    return {
      commercialProducts: getCachedCommercialProducts(cleanComplexId),
      expenseItems: getCachedExpenseItems(cleanComplexId),
    };
  }

  const nowMs = Date.now();
  const saleDescriptor = buildCommercialProductsDescriptor(cleanComplexId);
  const expenseDescriptor = buildExpenseItemsDescriptor(cleanComplexId);
  const saleQueryKey = sharedQueryPageStore.buildKey(saleDescriptor);
  const expenseQueryKey = sharedQueryPageStore.buildKey(expenseDescriptor);

  const validRawDocs: CatalogRawRecord[] = [];
  const nextAllIds = new Set<string>();
  const saleDocIds: string[] = [];
  const expenseDocIds: string[] = [];
  const commercialProducts: Product[] = [];
  const expenseItems: Product[] = [];

  for (const raw of rawDocs) {
    if (!raw?.id || !isCatalogDocOwnedByComplex(raw, cleanComplexId)) continue;
    const cloned = cloneEntityData(raw);
    cloned.id = String(raw.id);
    cloned.complexId = cleanComplexId;
    validRawDocs.push(cloned);
    nextAllIds.add(cloned.id);

    if (cloned.catalogType === 'expense') {
      expenseDocIds.push(cloned.id);
      expenseItems.push(mapRawDocToExpenseItem(cleanComplexId, cloned));
    } else {
      saleDocIds.push(cloned.id);
      commercialProducts.push(mapRawDocToCommercialProduct(cleanComplexId, cloned));
    }
  }

  if (options?.fromActiveListener) {
    activeProductStreamComplexes.add(cleanComplexId);
    activePinnedProductIdsByComplex.set(cleanComplexId, nextAllIds);
  }

  const existingStored = sharedEntityStore.listEntities<CatalogRawRecord>(
    cleanComplexId,
    'products',
    undefined,
    { allowStale: true, touchAccess: false }
  );
  const removedIds = existingStored
    .map((item) => String(item.id))
    .filter((id) => !nextAllIds.has(id));
  if (removedIds.length > 0) {
    sharedEntityStore.deleteEntities(cleanComplexId, 'products', removedIds);
  }

  if (validRawDocs.length > 0) {
    const saleRaw = validRawDocs.filter((d) => d.catalogType !== 'expense');
    const expenseRaw = validRawDocs.filter((d) => d.catalogType === 'expense');
    if (saleRaw.length > 0) {
      sharedEntityStore.upsertEntities({
        complexId: cleanComplexId,
        collection: 'products',
        docs: saleRaw,
        provenance: options?.provenance ?? 'live_listener',
        fidelity: 'raw',
        representation: 'firestore_raw',
        sourceQueryKey: saleQueryKey,
        updatedAtMs: nowMs,
      });
    }
    if (expenseRaw.length > 0) {
      sharedEntityStore.upsertEntities({
        complexId: cleanComplexId,
        collection: 'products',
        docs: expenseRaw,
        provenance: options?.provenance ?? 'live_listener',
        fidelity: 'raw',
        representation: 'firestore_raw',
        sourceQueryKey: expenseQueryKey,
        updatedAtMs: nowMs,
      });
    }
  }

  sharedQueryPageStore.setCompleteResult({
    descriptor: saleDescriptor,
    docIds: saleDocIds,
    coverage: {
      kind: 'full_collection',
      hasActiveListener: Boolean(options?.fromActiveListener),
    },
    updatedAtMs: nowMs,
    fidelity: 'raw',
  });
  sharedQueryPageStore.setCompleteResult({
    descriptor: expenseDescriptor,
    docIds: expenseDocIds,
    coverage: {
      kind: 'full_collection',
      hasActiveListener: Boolean(options?.fromActiveListener),
    },
    updatedAtMs: nowMs,
    fidelity: 'raw',
  });

  return { commercialProducts, expenseItems };
}

export function releaseProductsListenerSnapshot(complexId: string): void {
  const clean = String(complexId ?? '').trim();
  if (!clean) return;
  activeProductStreamComplexes.delete(clean);
  activePinnedProductIdsByComplex.delete(clean);
}

function updatePinnedCategoryIdsForType(
  complexId: string,
  catalogType: 'expense' | 'entity',
  incomingIds: Set<string>
): void {
  const current = activePinnedCategoryIdsByComplex.get(complexId) ?? new Set<string>();
  const next = new Set<string>();
  for (const id of current) {
    const existing = sharedEntityStore.getEntity<CatalogRawRecord>(complexId, 'categories', id, {
      allowStale: true,
      touchAccess: false,
    });
    const existingType = existing?.catalogType;
    if (existingType && existingType !== catalogType) {
      next.add(id);
    }
  }
  for (const id of incomingIds) {
    next.add(id);
  }
  if (next.size > 0) {
    activePinnedCategoryIdsByComplex.set(complexId, next);
  } else {
    activePinnedCategoryIdsByComplex.delete(complexId);
  }
}

export function syncCategoriesStreamSnapshot(
  complexId: string,
  catalogType: 'expense' | 'entity',
  rawDocs: ReadonlyArray<CatalogRawRecord>,
  options?: {
    expectedEpoch?: number;
    sessionGeneration?: number;
    provenance?: 'live_listener' | 'full_collection_query';
    fromActiveListener?: boolean;
  }
): ProductCategory[] | ExpenseEntity[] {
  const cleanComplexId = assertValidCatalogComplexId(
    complexId,
    catalogType === 'expense' ? 'fetch_expense_categories' : 'fetch_expense_entities'
  );

  if (
    options?.sessionGeneration !== undefined &&
    !isSessionGenerationCurrent(options.sessionGeneration)
  ) {
    return catalogType === 'expense'
      ? getCachedExpenseCategories(cleanComplexId)
      : getCachedExpenseEntities(cleanComplexId);
  }
  if (
    options?.expectedEpoch !== undefined &&
    options.expectedEpoch !== getCatalogsCacheEpoch(cleanComplexId)
  ) {
    return catalogType === 'expense'
      ? getCachedExpenseCategories(cleanComplexId)
      : getCachedExpenseEntities(cleanComplexId);
  }

  const nowMs = Date.now();
  const descriptor =
    catalogType === 'expense'
      ? buildExpenseCategoriesDescriptor(cleanComplexId)
      : buildExpenseEntitiesDescriptor(cleanComplexId);
  const queryKey = sharedQueryPageStore.buildKey(descriptor);

  const validRawDocs: CatalogRawRecord[] = [];
  const nextIds = new Set<string>();

  for (const raw of rawDocs) {
    if (!raw?.id || !isCatalogDocOwnedByComplex(raw, cleanComplexId)) continue;
    if (raw.catalogType !== catalogType) continue;
    const cloned = cloneEntityData(raw);
    cloned.id = String(raw.id);
    cloned.complexId = cleanComplexId;
    validRawDocs.push(cloned);
    nextIds.add(cloned.id);
  }

  if (options?.fromActiveListener) {
    if (catalogType === 'expense') {
      activeExpenseCategoryStreamComplexes.add(cleanComplexId);
    } else {
      activeExpenseEntityStreamComplexes.add(cleanComplexId);
    }
    updatePinnedCategoryIdsForType(cleanComplexId, catalogType, nextIds);
  }

  // Delete only docs of THIS catalogType that disappeared
  const existingStored = sharedEntityStore.listEntities<CatalogRawRecord>(
    cleanComplexId,
    'categories',
    undefined,
    { allowStale: true, touchAccess: false }
  );
  const removedIds = existingStored
    .filter((item) => item.catalogType === catalogType && !nextIds.has(String(item.id)))
    .map((item) => String(item.id));
  if (removedIds.length > 0) {
    sharedEntityStore.deleteEntities(cleanComplexId, 'categories', removedIds);
  }

  if (validRawDocs.length > 0) {
    sharedEntityStore.upsertEntities({
      complexId: cleanComplexId,
      collection: 'categories',
      docs: validRawDocs,
      provenance: options?.provenance ?? 'live_listener',
      fidelity: 'raw',
      representation: 'firestore_raw',
      sourceQueryKey: queryKey,
      updatedAtMs: nowMs,
    });
  }

  if (catalogType === 'expense') {
    const categories = validRawDocs.map((d) => mapRawDocToExpenseCategory(cleanComplexId, d));
    sharedQueryPageStore.setCompleteResult({
      descriptor,
      docIds: categories.map((c) => c.id),
      coverage: {
        kind: 'full_collection',
        hasActiveListener: Boolean(options?.fromActiveListener),
      },
      updatedAtMs: nowMs,
      fidelity: 'raw',
    });
    return categories;
  }

  const entities = sortExpenseEntitiesEs(
    validRawDocs.map((d) => mapRawDocToExpenseEntity(cleanComplexId, d))
  );
  sharedQueryPageStore.setCompleteResult({
    descriptor,
    docIds: entities.map((e) => e.id),
    coverage: {
      kind: 'full_collection',
      hasActiveListener: Boolean(options?.fromActiveListener),
    },
    updatedAtMs: nowMs,
    fidelity: 'raw',
  });
  return entities;
}

export function releaseCategoriesListenerSnapshot(
  complexId: string,
  catalogType: 'expense' | 'entity'
): void {
  const clean = String(complexId ?? '').trim();
  if (!clean) return;
  if (catalogType === 'expense') {
    activeExpenseCategoryStreamComplexes.delete(clean);
  } else {
    activeExpenseEntityStreamComplexes.delete(clean);
  }
  updatePinnedCategoryIdsForType(clean, catalogType, new Set<string>());
}

export function getCachedCommercialProducts(complexId?: string | null): Product[] {
  const clean = String(complexId ?? '').trim();
  if (!clean) return [];
  const descriptor = buildCommercialProductsDescriptor(clean);
  const entry = sharedQueryPageStore.findQuery(descriptor);
  if (entry && entry.completeness === 'complete' && !entry.forcedStale) {
    const resolved = sharedQueryPageStore.resolveEntriesStrict<CatalogRawRecord>(descriptor, {
      allowStale: true,
    });
    if (resolved.isIntact) {
      return resolved.items
        .filter((d) => d.catalogType !== 'expense' && isCatalogDocOwnedByComplex(d, clean))
        .map((d) => mapRawDocToCommercialProduct(clean, d));
    }
  }
  return sharedEntityStore
    .listEntities<CatalogRawRecord>(
      clean,
      'products',
      (d) => d.catalogType !== 'expense' && isCatalogDocOwnedByComplex(d, clean),
      { allowStale: true, touchAccess: false }
    )
    .map((d) => mapRawDocToCommercialProduct(clean, d));
}

export function getCachedExpenseItems(complexId?: string | null): Product[] {
  const clean = String(complexId ?? '').trim();
  if (!clean) return [];
  const descriptor = buildExpenseItemsDescriptor(clean);
  const entry = sharedQueryPageStore.findQuery(descriptor);
  if (entry && entry.completeness === 'complete' && !entry.forcedStale) {
    const resolved = sharedQueryPageStore.resolveEntriesStrict<CatalogRawRecord>(descriptor, {
      allowStale: true,
    });
    if (resolved.isIntact) {
      return resolved.items
        .filter((d) => d.catalogType === 'expense' && isCatalogDocOwnedByComplex(d, clean))
        .map((d) => mapRawDocToExpenseItem(clean, d));
    }
  }
  return sharedEntityStore
    .listEntities<CatalogRawRecord>(
      clean,
      'products',
      (d) => d.catalogType === 'expense' && isCatalogDocOwnedByComplex(d, clean),
      { allowStale: true, touchAccess: false }
    )
    .map((d) => mapRawDocToExpenseItem(clean, d));
}

export function getCachedExpenseCategories(complexId?: string | null): ProductCategory[] {
  const clean = String(complexId ?? '').trim();
  if (!clean) return [];
  const descriptor = buildExpenseCategoriesDescriptor(clean);
  const entry = sharedQueryPageStore.findQuery(descriptor);
  if (entry && entry.completeness === 'complete' && !entry.forcedStale) {
    const resolved = sharedQueryPageStore.resolveEntriesStrict<CatalogRawRecord>(descriptor, {
      allowStale: true,
    });
    if (resolved.isIntact) {
      return resolved.items
        .filter((d) => d.catalogType === 'expense' && isCatalogDocOwnedByComplex(d, clean))
        .map((d) => mapRawDocToExpenseCategory(clean, d));
    }
  }
  return sharedEntityStore
    .listEntities<CatalogRawRecord>(
      clean,
      'categories',
      (d) => d.catalogType === 'expense' && isCatalogDocOwnedByComplex(d, clean),
      { allowStale: true, touchAccess: false }
    )
    .map((d) => mapRawDocToExpenseCategory(clean, d));
}

export function getCachedExpenseEntities(complexId?: string | null): ExpenseEntity[] {
  const clean = String(complexId ?? '').trim();
  if (!clean) return [];
  const descriptor = buildExpenseEntitiesDescriptor(clean);
  const entry = sharedQueryPageStore.findQuery(descriptor);
  if (entry && entry.completeness === 'complete' && !entry.forcedStale) {
    const resolved = sharedQueryPageStore.resolveEntriesStrict<CatalogRawRecord>(descriptor, {
      allowStale: true,
    });
    if (resolved.isIntact) {
      return sortExpenseEntitiesEs(
        resolved.items
          .filter((d) => d.catalogType === 'entity' && isCatalogDocOwnedByComplex(d, clean))
          .map((d) => mapRawDocToExpenseEntity(clean, d))
      );
    }
  }
  return sortExpenseEntitiesEs(
    sharedEntityStore
      .listEntities<CatalogRawRecord>(
        clean,
        'categories',
        (d) => d.catalogType === 'entity' && isCatalogDocOwnedByComplex(d, clean),
        { allowStale: true, touchAccess: false }
      )
      .map((d) => mapRawDocToExpenseEntity(clean, d))
  );
}

export function getCachedProductById(
  complexId?: string | null,
  productId?: string | null,
  options?: GetEntityOptions
): CatalogRawRecord | null {
  const cleanComplexId = String(complexId ?? '').trim();
  const cleanProductId = String(productId ?? '').trim();
  if (!cleanComplexId || !cleanProductId) return null;
  const cached = sharedEntityStore.getEntity<CatalogRawRecord>(
    cleanComplexId,
    'products',
    cleanProductId,
    {
      allowStale: options?.allowStale ?? false,
      freshnessTtlMs: options?.freshnessTtlMs,
      touchAccess: options?.touchAccess ?? false,
    }
  );
  if (!cached || !isCatalogDocOwnedByComplex(cached, cleanComplexId)) {
    return null;
  }
  return cached;
}

export function getCachedCategoryById(
  complexId?: string | null,
  categoryId?: string | null,
  options?: GetEntityOptions
): CatalogRawRecord | null {
  const cleanComplexId = String(complexId ?? '').trim();
  const cleanCategoryId = String(categoryId ?? '').trim();
  if (!cleanComplexId || !cleanCategoryId) return null;
  const cached = sharedEntityStore.getEntity<CatalogRawRecord>(
    cleanComplexId,
    'categories',
    cleanCategoryId,
    {
      allowStale: options?.allowStale ?? false,
      freshnessTtlMs: options?.freshnessTtlMs,
      touchAccess: options?.touchAccess ?? false,
    }
  );
  if (!cached || !isCatalogDocOwnedByComplex(cached, cleanComplexId)) {
    return null;
  }
  return cached;
}

/**
 * Busca el complexId dueño de un documento ya almacenado en EntityStore cuando una
 * mutación heredada no recibe `complexId` explícito.
 */
export function findCachedCatalogScopeForEntityId(
  collection: 'products' | 'categories',
  entityId: string
): string | null {
  const cleanId = String(entityId || '').trim();
  if (!cleanId) return null;
  for (const complexId of new Set<string>([
    ...activePinnedProductIdsByComplex.keys(),
    ...activePinnedCategoryIdsByComplex.keys(),
    ...activeProductStreamComplexes,
    ...activeExpenseCategoryStreamComplexes,
    ...activeExpenseEntityStreamComplexes,
    ...writeGuardEpochByComplex.keys(),
  ])) {
    const entry = sharedEntityStore.getEntity<CatalogRawRecord>(complexId, collection, cleanId, {
      allowStale: true,
      touchAccess: false,
    });
    if (entry && isCatalogDocOwnedByComplex(entry, complexId)) {
      return complexId;
    }
  }
  return null;
}

export function upsertProductInCache(
  complexId: string,
  productDoc: CatalogRawRecord
): void {
  const cleanComplexId = assertValidCatalogComplexId(complexId, 'mutate_catalog');
  if (!productDoc?.id || !isCatalogDocOwnedByComplex(productDoc, cleanComplexId)) return;
  const normalized: CatalogRawRecord = {
    ...cloneEntityData(productDoc),
    id: String(productDoc.id),
    complexId: cleanComplexId,
  };
  sharedEntityStore.upsertEntity({
    complexId: cleanComplexId,
    collection: 'products',
    documentId: normalized.id,
    data: normalized,
    provenance: 'mutation_patch',
    fidelity: 'raw',
    representation: 'firestore_raw',
  });

  const isExpense = normalized.catalogType === 'expense';
  if (isExpense) {
    sharedQueryPageStore.appendDocIdToIntactCompleteQuery(
      buildExpenseItemsDescriptor(cleanComplexId),
      normalized.id
    );
    sharedQueryPageStore.removeDocIdFromIntactCompleteQuery(
      buildCommercialProductsDescriptor(cleanComplexId),
      normalized.id
    );
  } else {
    sharedQueryPageStore.appendDocIdToIntactCompleteQuery(
      buildCommercialProductsDescriptor(cleanComplexId),
      normalized.id
    );
    sharedQueryPageStore.removeDocIdFromIntactCompleteQuery(
      buildExpenseItemsDescriptor(cleanComplexId),
      normalized.id
    );
  }
  if (activeProductStreamComplexes.has(cleanComplexId)) {
    const set = activePinnedProductIdsByComplex.get(cleanComplexId) ?? new Set<string>();
    set.add(normalized.id);
    activePinnedProductIdsByComplex.set(cleanComplexId, set);
  }
}

export function patchProductStockInCache(
  complexId: string,
  productId: string,
  patch: { stock?: number; batches?: ProductBatch[]; purchasePrice?: number; status?: 'activo' | 'inactivo'; categoryId?: string; categoryName?: string }
): boolean {
  const cleanComplexId = String(complexId ?? '').trim();
  const cleanProductId = String(productId ?? '').trim();
  if (!cleanComplexId || !cleanProductId) return false;
  const existing = getCachedProductById(cleanComplexId, cleanProductId, { allowStale: true });
  if (!existing) return false;
  const res = sharedEntityStore.patchEntity({
    complexId: cleanComplexId,
    collection: 'products',
    documentId: cleanProductId,
    patch: cloneEntityData(patch),
    provenance: 'mutation_patch',
  });
  return res.stored;
}

export function deleteProductFromCache(
  complexId: string,
  productId: string
): void {
  const cleanComplexId = String(complexId ?? '').trim();
  const cleanProductId = String(productId ?? '').trim();
  if (!cleanComplexId || !cleanProductId) return;
  const pinned = activePinnedProductIdsByComplex.get(cleanComplexId);
  pinned?.delete(cleanProductId);
  sharedEntityStore.deleteEntity(cleanComplexId, 'products', cleanProductId);
  sharedQueryPageStore.removeDocIdFromIntactCompleteQuery(
    buildCommercialProductsDescriptor(cleanComplexId),
    cleanProductId
  );
  sharedQueryPageStore.removeDocIdFromIntactCompleteQuery(
    buildExpenseItemsDescriptor(cleanComplexId),
    cleanProductId
  );
}

export function upsertCategoryInCache(
  complexId: string,
  categoryDoc: CatalogRawRecord
): void {
  const cleanComplexId = assertValidCatalogComplexId(complexId, 'mutate_catalog');
  if (!categoryDoc?.id || !isCatalogDocOwnedByComplex(categoryDoc, cleanComplexId)) return;
  const catalogType = categoryDoc.catalogType === 'entity' ? 'entity' : 'expense';
  const normalized = {
    ...cloneEntityData(categoryDoc),
    id: String(categoryDoc.id),
    complexId: cleanComplexId,
    catalogType,
  };
  sharedEntityStore.upsertEntity({
    complexId: cleanComplexId,
    collection: 'categories',
    documentId: normalized.id,
    data: normalized,
    provenance: 'mutation_patch',
    fidelity: 'raw',
    representation: 'firestore_raw',
  });
  sharedQueryPageStore.appendDocIdToIntactCompleteQuery(
    catalogType === 'expense'
      ? buildExpenseCategoriesDescriptor(cleanComplexId)
      : buildExpenseEntitiesDescriptor(cleanComplexId),
    normalized.id
  );
  if (
    (catalogType === 'expense' && activeExpenseCategoryStreamComplexes.has(cleanComplexId)) ||
    (catalogType === 'entity' && activeExpenseEntityStreamComplexes.has(cleanComplexId))
  ) {
    const set = activePinnedCategoryIdsByComplex.get(cleanComplexId) ?? new Set<string>();
    set.add(normalized.id);
    activePinnedCategoryIdsByComplex.set(cleanComplexId, set);
  }
}

export function patchCategoryInCache(
  complexId: string,
  categoryId: string,
  patch: Record<string, any>
): boolean {
  const cleanComplexId = String(complexId ?? '').trim();
  const cleanCatId = String(categoryId ?? '').trim();
  if (!cleanComplexId || !cleanCatId) return false;
  const existing = getCachedCategoryById(cleanComplexId, cleanCatId, { allowStale: true });
  if (!existing) return false;
  const res = sharedEntityStore.patchEntity({
    complexId: cleanComplexId,
    collection: 'categories',
    documentId: cleanCatId,
    patch: cloneEntityData(patch),
    provenance: 'mutation_patch',
  });
  return res.stored;
}

export function deleteCategoryFromCache(
  complexId: string,
  categoryId: string
): void {
  const cleanComplexId = String(complexId ?? '').trim();
  const cleanCatId = String(categoryId ?? '').trim();
  if (!cleanComplexId || !cleanCatId) return;
  const pinned = activePinnedCategoryIdsByComplex.get(cleanComplexId);
  pinned?.delete(cleanCatId);
  sharedEntityStore.deleteEntity(cleanComplexId, 'categories', cleanCatId);
  sharedQueryPageStore.removeDocIdFromIntactCompleteQuery(
    buildExpenseCategoriesDescriptor(cleanComplexId),
    cleanCatId
  );
  sharedQueryPageStore.removeDocIdFromIntactCompleteQuery(
    buildExpenseEntitiesDescriptor(cleanComplexId),
    cleanCatId
  );
}

export function invalidateCatalogCache(
  complexId?: string,
  options?: CatalogCacheInvalidationOptions
): void {
  const cleanComplexId = complexId
    ? assertValidCatalogComplexId(complexId, 'cache_lookup')
    : undefined;
  const targetCollections: CatalogDomainCollection[] =
    options?.collections && options.collections.length > 0
      ? options.collections
      : ['complejos', 'products', 'categories'];

  if (!cleanComplexId) {
    const allScopes = new Set<string>([
      ...writeGuardEpochByComplex.keys(),
      ...activeProductStreamComplexes,
      ...activeExpenseCategoryStreamComplexes,
      ...activeExpenseEntityStreamComplexes,
      ...activeComplejoStreamComplexes,
    ]);
    for (const col of targetCollections) {
      sharedQueryPageStore.invalidateQueries({ collection: col });
      const storedScopes = sharedEntityStore.listScopeComplexIds(col);
      for (const cid of new Set([...allScopes, ...storedScopes])) {
        sharedEntityStore.markEntitiesStale(cid, col);
      }
    }
    if (options?.bumpEpoch ?? true) {
      let maxFloor = catalogEpochFloor;
      for (const cid of allScopes) {
        maxFloor = Math.max(maxFloor, writeGuardEpochByComplex.get(cid) ?? 0);
      }
      catalogEpochFloor = maxFloor + 1;
      for (const cid of allScopes) {
        bumpCatalogsCacheEpoch(cid, targetCollections, false);
      }
      for (const col of targetCollections) {
        sharedEntityStore.bumpCollectionEpoch(undefined, col);
      }
    }
    notifyCatalogsCacheInvalidation(undefined, {
      reason: options?.reason,
      collections: targetCollections,
      productIds: options?.productIds,
      categoryIds: options?.categoryIds,
      invalidatedAtMs: Date.now(),
    });
    return;
  }

  if (options?.bumpEpoch ?? true) {
    bumpCatalogsCacheEpoch(cleanComplexId, targetCollections, true);
  }

  for (const col of targetCollections) {
    sharedQueryPageStore.invalidateQueries({
      complexId: cleanComplexId,
      collection: col,
    });
    if (col === 'products' && options?.productIds && options.productIds.length > 0) {
      const targetIds = new Set(options.productIds.map((id) => String(id).trim()).filter(Boolean));
      sharedEntityStore.markEntitiesStale(cleanComplexId, 'products', (d) =>
        targetIds.has(String(d?.id ?? ''))
      );
    } else if (col === 'categories' && options?.categoryIds && options.categoryIds.length > 0) {
      const targetIds = new Set(options.categoryIds.map((id) => String(id).trim()).filter(Boolean));
      sharedEntityStore.markEntitiesStale(cleanComplexId, 'categories', (d) =>
        targetIds.has(String(d?.id ?? ''))
      );
    } else {
      sharedEntityStore.markEntitiesStale(cleanComplexId, col);
    }
  }

  notifyCatalogsCacheInvalidation(cleanComplexId, {
    complexId: cleanComplexId,
    reason: options?.reason,
    collections: targetCollections,
    productIds: options?.productIds,
    categoryIds: options?.categoryIds,
    invalidatedAtMs: Date.now(),
  });
}

export function getCatalogsCacheStats(): CatalogCacheStats {
  const esStats = sharedEntityStore.getRetentionStats();
  const qpStats = sharedQueryPageStore.getStats();
  return {
    activeChannelCount:
      activeProductStreamComplexes.size +
      activeExpenseCategoryStreamComplexes.size +
      activeExpenseEntityStreamComplexes.size +
      activeComplejoStreamComplexes.size,
    entityStoreCount: esStats.totalEntities,
    queryPageCount: qpStats.totalQueries,
    retainedScopeCount: esStats.scopeCount,
  };
}

export function clearCatalogsSessionState(): void {
  const allComplexes = new Set<string>([
    ...writeGuardEpochByComplex.keys(),
    ...activePinnedProductIdsByComplex.keys(),
    ...activePinnedCategoryIdsByComplex.keys(),
    ...activePinnedComplejoIdsByComplex.keys(),
    ...activeProductStreamComplexes,
    ...activeExpenseCategoryStreamComplexes,
    ...activeExpenseEntityStreamComplexes,
    ...activeComplejoStreamComplexes,
  ]);
  for (const complexId of allComplexes) {
    bumpCatalogsCacheEpoch(complexId, ['complejos', 'products', 'categories'], true);
  }
  activePinnedProductIdsByComplex.clear();
  activePinnedCategoryIdsByComplex.clear();
  activePinnedComplejoIdsByComplex.clear();
  activeProductStreamComplexes.clear();
  activeExpenseCategoryStreamComplexes.clear();
  activeExpenseEntityStreamComplexes.clear();
  activeComplejoStreamComplexes.clear();
  seededExpenseRubrosTracker.clear();
  invalidationListeners.clear();

  for (const col of ['complejos', 'products', 'categories'] as const) {
    sharedQueryPageStore.clearScope(undefined, col);
    sharedEntityStore.clearScope(undefined, col);
  }
}

export function resetCatalogsQueryStateForTests(): void {
  clearCatalogsSessionState();
  writeGuardEpochByComplex.clear();
  catalogEpochFloor = 0;
}

registerSessionResetHandler(() => {
  clearCatalogsSessionState();
});
