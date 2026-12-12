import {
  collection,
  doc,
  query,
  where,
} from 'firebase/firestore';
import {
  getSessionGeneration,
  instrumentedGetDoc,
  instrumentedGetDocs,
  isSessionGenerationCurrent,
  sharedEntityStore,
  sharedInFlightCoordinator,
} from '../../shared/data';
import { resolveTemporalTimeZone } from '../../shared/temporal';
import { db } from '../firebase';
import type { ExpenseEntity, Product, ProductCategory } from '../../types';
import {
  DEFAULT_CATALOG_CACHE_TTL_MS,
  CatalogQueryError,
  type CatalogQueryAdapter,
  type CatalogRawRecord,
  type FetchCatalogListOptions,
  type FetchComplexDocOptions,
  type FetchComplexDocResult,
  type FetchExpenseCategoriesResult,
  type FetchExpenseEntitiesResult,
  type FetchProductByIdOptions,
  type FetchProductByIdResult,
  type FetchProductsResult,
} from './catalogTypes';
import {
  assertValidCatalogComplexId,
  assertValidCatalogEntityId,
  isCatalogDocOwnedByComplex,
  mapRawDocToCommercialProduct,
  throwIfCatalogAborted,
} from './catalogValidation';
import {
  getCachedCategoryById,
  getCachedCommercialProducts,
  getCachedComplejoDocSnapshot,
  getCachedExpenseCategories,
  getCachedExpenseEntities,
  getCachedExpenseItems,
  getCachedProductById,
  getCatalogsCacheEpoch,
  isCategoriesScopeCompleteInMemory,
  isComplejoScopeFreshInMemory,
  isProductsScopeCompleteInMemory,
  syncCategoriesStreamSnapshot,
  syncComplejoDocSnapshot,
  syncProductsStreamSnapshot,
} from './catalogCache';

const COMPLEJOS_COLLECTION = 'complejos';
const PRODUCTS_COLLECTION = 'products';
const CATEGORIES_COLLECTION = 'categories';

function createDefaultCatalogQueryAdapter(): CatalogQueryAdapter {
  return {
    async fetchComplejoDoc(complexId, signal) {
      throwIfCatalogAborted(signal, 'fetch_complejo', complexId);
      const snap = await instrumentedGetDoc(doc(db, COMPLEJOS_COLLECTION, complexId), {
        module: 'catalogs',
        operation: 'fetch_complejo',
        collection: COMPLEJOS_COLLECTION,
        complexId,
      });
      throwIfCatalogAborted(signal, 'fetch_complejo', complexId);
      if (!snap.exists()) return null;
      return { id: snap.id, ...snap.data() };
    },
    async queryProductsByComplex(complexId, signal) {
      throwIfCatalogAborted(signal, 'fetch_products', complexId);
      const q = query(collection(db, PRODUCTS_COLLECTION), where('complexId', '==', complexId));
      const snap = await instrumentedGetDocs(q, {
        module: 'catalogs',
        operation: 'fetch_products',
        collection: PRODUCTS_COLLECTION,
        complexId,
      });
      throwIfCatalogAborted(signal, 'fetch_products', complexId);
      const rows: CatalogRawRecord[] = [];
      snap.forEach((d) => rows.push({ id: d.id, ...d.data() }));
      return rows;
    },
    async fetchProductById(productId, signal) {
      throwIfCatalogAborted(signal, 'fetch_product_by_id');
      const snap = await instrumentedGetDoc(doc(db, PRODUCTS_COLLECTION, productId), {
        module: 'catalogs',
        operation: 'fetch_product_by_id',
        collection: PRODUCTS_COLLECTION,
      });
      throwIfCatalogAborted(signal, 'fetch_product_by_id');
      if (!snap.exists()) return null;
      return { id: snap.id, ...snap.data() };
    },
    async queryCategoriesByType({ complexId, catalogType, signal }) {
      const op =
        catalogType === 'expense' ? 'fetch_expense_categories' : 'fetch_expense_entities';
      throwIfCatalogAborted(signal, op, complexId);
      const q = query(
        collection(db, CATEGORIES_COLLECTION),
        where('complexId', '==', complexId),
        where('catalogType', '==', catalogType)
      );
      const snap = await instrumentedGetDocs(q, {
        module: 'catalogs',
        operation: op,
        collection: CATEGORIES_COLLECTION,
        complexId,
      });
      throwIfCatalogAborted(signal, op, complexId);
      const rows: CatalogRawRecord[] = [];
      snap.forEach((d) => rows.push({ id: d.id, ...d.data() }));
      return rows;
    },
    async fetchCategoryById(categoryId, signal) {
      throwIfCatalogAborted(signal, 'fetch_expense_categories');
      const snap = await instrumentedGetDoc(doc(db, CATEGORIES_COLLECTION, categoryId), {
        module: 'catalogs',
        operation: 'fetch_category_by_id',
        collection: CATEGORIES_COLLECTION,
      });
      throwIfCatalogAborted(signal, 'fetch_expense_categories');
      if (!snap.exists()) return null;
      return { id: snap.id, ...snap.data() };
    },
  };
}

export const defaultCatalogQueryAdapter: CatalogQueryAdapter = createDefaultCatalogQueryAdapter();

export async function fetchComplexDoc(
  options: FetchComplexDocOptions
): Promise<FetchComplexDocResult> {
  const cleanComplexId = assertValidCatalogComplexId(options.complexId, 'fetch_complejo');
  throwIfCatalogAborted(options.signal, 'fetch_complejo', cleanComplexId);

  const ttlMs = options.freshnessTtlMs ?? DEFAULT_CATALOG_CACHE_TTL_MS;
  if (!options.forceRefresh && isComplejoScopeFreshInMemory(cleanComplexId, ttlMs)) {
    const cached = getCachedComplejoDocSnapshot(cleanComplexId, {
      allowStale: false,
      freshnessTtlMs: ttlMs,
      touchAccess: true,
    });
    if (cached) {
      return {
        exists: cached.exists,
        complexId: cleanComplexId,
        data: cached.data ? ({ ...cached.data, id: cleanComplexId } as CatalogRawRecord) : null,
        fromCache: true,
        docsRead: 0,
      };
    }
  }

  const adapter = options.adapter ?? defaultCatalogQueryAdapter;
  const startGen = getSessionGeneration();
  const expectedEpoch = getCatalogsCacheEpoch(cleanComplexId);
  const dedupeKey = `catalogs::complejo::g${startGen}::e${expectedEpoch}::${cleanComplexId}`;

  return sharedInFlightCoordinator.run<FetchComplexDocResult>({
    key: dedupeKey,
    signal: options.signal,
    task: async (ctx) => {
      throwIfCatalogAborted(ctx.signal, 'fetch_complejo', cleanComplexId);
      const raw = await adapter.fetchComplejoDoc(cleanComplexId, ctx.signal);
      throwIfCatalogAborted(ctx.signal, 'fetch_complejo', cleanComplexId);

      const snapshot = syncComplejoDocSnapshot(
        cleanComplexId,
        raw
          ? { exists: true, id: cleanComplexId, data: { ...raw, id: cleanComplexId } }
          : { exists: false, id: cleanComplexId, data: null },
        {
          expectedEpoch,
          sessionGeneration: startGen,
          provenance: 'point_lookup',
        }
      );

      return {
        exists: snapshot.exists,
        complexId: cleanComplexId,
        data: snapshot.data ? ({ ...snapshot.data, id: cleanComplexId } as CatalogRawRecord) : null,
        fromCache: false,
        docsRead: 1,
      };
    },
  });
}

export async function resolveComplexTimeZoneWithCache(
  complexId?: string | null,
  options?: {
    forceRefresh?: boolean;
    freshnessTtlMs?: number;
    signal?: AbortSignal;
    adapter?: CatalogQueryAdapter;
    fallbackTimeZone?: string;
  }
): Promise<string> {
  const cleanComplexId = String(complexId ?? '').trim();
  if (!cleanComplexId) {
    return options?.fallbackTimeZone ?? resolveTemporalTimeZone(null);
  }
  throwIfCatalogAborted(options?.signal, 'fetch_complejo', cleanComplexId);

  if (!options?.forceRefresh) {
    const cached = getCachedComplejoDocSnapshot(cleanComplexId, {
      allowStale: false,
      freshnessTtlMs: options?.freshnessTtlMs ?? DEFAULT_CATALOG_CACHE_TTL_MS,
      touchAccess: true,
    });
    if (cached) {
      return cached.exists && cached.data
        ? resolveTemporalTimeZone(cached.data)
        : options?.fallbackTimeZone ?? resolveTemporalTimeZone(null);
    }
  }

  try {
    const res = await fetchComplexDoc({
      complexId: cleanComplexId,
      forceRefresh: options?.forceRefresh,
      freshnessTtlMs: options?.freshnessTtlMs,
      signal: options?.signal,
      adapter: options?.adapter,
    });
    if (res.exists && res.data) {
      return resolveTemporalTimeZone(res.data);
    }
  } catch (err) {
    const errName = (err as any)?.name;
    const errCode = (err as any)?.code;
    if (
      err instanceof CatalogQueryError &&
      err.code === 'query-aborted'
    ) {
      throw err;
    }
    if (
      errName === 'AbortError' ||
      errCode === 'permission-denied' ||
      errCode === 'unavailable'
    ) {
      throw err;
    }
  }

  return options?.fallbackTimeZone ?? resolveTemporalTimeZone(null);
}

async function fetchFullProductsStream(
  options: FetchCatalogListOptions
): Promise<{ commercialProducts: Product[]; expenseItems: Product[]; docsRead: number }> {
  const cleanComplexId = assertValidCatalogComplexId(options.complexId, 'fetch_products');
  const adapter = options.adapter ?? defaultCatalogQueryAdapter;
  const startGen = getSessionGeneration();
  const expectedEpoch = getCatalogsCacheEpoch(cleanComplexId);
  const dedupeKey = `catalogs::products_stream::g${startGen}::e${expectedEpoch}::${cleanComplexId}`;

  return sharedInFlightCoordinator.run({
    key: dedupeKey,
    signal: options.signal,
    task: async (ctx) => {
      throwIfCatalogAborted(ctx.signal, 'fetch_products', cleanComplexId);
      const rawDocs = await adapter.queryProductsByComplex(cleanComplexId, ctx.signal);
      throwIfCatalogAborted(ctx.signal, 'fetch_products', cleanComplexId);

      const synced = syncProductsStreamSnapshot(cleanComplexId, rawDocs, {
        expectedEpoch,
        sessionGeneration: startGen,
        provenance: 'full_collection_query',
      });
      return {
        ...synced,
        docsRead: rawDocs.length,
      };
    },
  });
}

export async function fetchCommercialProducts(
  options: FetchCatalogListOptions
): Promise<FetchProductsResult> {
  const cleanComplexId = assertValidCatalogComplexId(options.complexId, 'fetch_products');
  throwIfCatalogAborted(options.signal, 'fetch_products', cleanComplexId);

  const ttlMs = options.freshnessTtlMs ?? DEFAULT_CATALOG_CACHE_TTL_MS;
  if (!options.forceRefresh && isProductsScopeCompleteInMemory(cleanComplexId, 'sale', ttlMs)) {
    return {
      products: getCachedCommercialProducts(cleanComplexId),
      fromCache: true,
      docsRead: 0,
    };
  }

  const fetched = await fetchFullProductsStream(options);
  return {
    products: fetched.commercialProducts,
    fromCache: false,
    docsRead: fetched.docsRead,
  };
}

export async function fetchExpenseItems(
  options: FetchCatalogListOptions
): Promise<FetchProductsResult> {
  const cleanComplexId = assertValidCatalogComplexId(options.complexId, 'fetch_expense_items');
  throwIfCatalogAborted(options.signal, 'fetch_expense_items', cleanComplexId);

  const ttlMs = options.freshnessTtlMs ?? DEFAULT_CATALOG_CACHE_TTL_MS;
  if (!options.forceRefresh && isProductsScopeCompleteInMemory(cleanComplexId, 'expense', ttlMs)) {
    return {
      products: getCachedExpenseItems(cleanComplexId),
      fromCache: true,
      docsRead: 0,
    };
  }

  const fetched = await fetchFullProductsStream(options);
  return {
    products: fetched.expenseItems,
    fromCache: false,
    docsRead: fetched.docsRead,
  };
}

export async function fetchProductById(
  options: FetchProductByIdOptions
): Promise<FetchProductByIdResult> {
  const cleanComplexId = assertValidCatalogComplexId(options.complexId, 'fetch_product_by_id');
  const cleanProductId = assertValidCatalogEntityId(
    options.productId,
    'fetch_product_by_id',
    cleanComplexId
  );
  throwIfCatalogAborted(options.signal, 'fetch_product_by_id', cleanComplexId);

  const ttlMs = options.freshnessTtlMs ?? DEFAULT_CATALOG_CACHE_TTL_MS;
  if (!options.forceRefresh) {
    const cached = getCachedProductById(cleanComplexId, cleanProductId, {
      allowStale: false,
      freshnessTtlMs: ttlMs,
      touchAccess: true,
    });
    if (cached) {
      return {
        product:
          cached.catalogType === 'expense'
            ? null
            : mapRawDocToCommercialProduct(cleanComplexId, cached),
        found: cached.catalogType !== 'expense',
        accessDeniedByTenant: false,
        fromCache: true,
        docsRead: 0,
      };
    }
    if (isProductsScopeCompleteInMemory(cleanComplexId, 'sale', ttlMs)) {
      return {
        product: null,
        found: false,
        accessDeniedByTenant: false,
        fromCache: true,
        docsRead: 0,
      };
    }
  }

  const adapter = options.adapter ?? defaultCatalogQueryAdapter;
  const startGen = getSessionGeneration();
  const expectedEpoch = getCatalogsCacheEpoch(cleanComplexId);
  const dedupeKey = `catalogs::product_by_id::g${startGen}::e${expectedEpoch}::${cleanComplexId}::${cleanProductId}`;

  return sharedInFlightCoordinator.run<FetchProductByIdResult>({
    key: dedupeKey,
    signal: options.signal,
    task: async (ctx) => {
      throwIfCatalogAborted(ctx.signal, 'fetch_product_by_id', cleanComplexId);
      const raw = await adapter.fetchProductById(cleanProductId, ctx.signal);
      throwIfCatalogAborted(ctx.signal, 'fetch_product_by_id', cleanComplexId);

      if (!raw) {
        return {
          product: null,
          found: false,
          accessDeniedByTenant: false,
          fromCache: false,
          docsRead: 1,
        };
      }

      if (!isCatalogDocOwnedByComplex(raw, cleanComplexId)) {
        return {
          product: null,
          found: false,
          accessDeniedByTenant: true,
          fromCache: false,
          docsRead: 1,
        };
      }

      if (
        isSessionGenerationCurrent(startGen) &&
        expectedEpoch === getCatalogsCacheEpoch(cleanComplexId)
      ) {
        const normalized = { ...raw, id: cleanProductId, complexId: cleanComplexId };
        sharedEntityStore.upsertEntity({
          complexId: cleanComplexId,
          collection: 'products',
          documentId: cleanProductId,
          data: normalized,
          provenance: 'point_lookup',
          fidelity: 'raw',
          representation: 'firestore_raw',
          expectedEpoch,
        });
      }

      return {
        product:
          raw.catalogType === 'expense'
            ? null
            : mapRawDocToCommercialProduct(cleanComplexId, {
                ...raw,
                id: cleanProductId,
                complexId: cleanComplexId,
              }),
        found: raw.catalogType !== 'expense',
        accessDeniedByTenant: false,
        fromCache: false,
        docsRead: 1,
      };
    },
  });
}

export async function fetchExpenseCategories(
  options: FetchCatalogListOptions
): Promise<FetchExpenseCategoriesResult> {
  const cleanComplexId = assertValidCatalogComplexId(options.complexId, 'fetch_expense_categories');
  throwIfCatalogAborted(options.signal, 'fetch_expense_categories', cleanComplexId);

  const ttlMs = options.freshnessTtlMs ?? DEFAULT_CATALOG_CACHE_TTL_MS;
  if (!options.forceRefresh && isCategoriesScopeCompleteInMemory(cleanComplexId, 'expense', ttlMs)) {
    return {
      categories: getCachedExpenseCategories(cleanComplexId),
      fromCache: true,
      docsRead: 0,
    };
  }

  const adapter = options.adapter ?? defaultCatalogQueryAdapter;
  const startGen = getSessionGeneration();
  const expectedEpoch = getCatalogsCacheEpoch(cleanComplexId);
  const dedupeKey = `catalogs::expense_categories::g${startGen}::e${expectedEpoch}::${cleanComplexId}`;

  return sharedInFlightCoordinator.run<FetchExpenseCategoriesResult>({
    key: dedupeKey,
    signal: options.signal,
    task: async (ctx) => {
      throwIfCatalogAborted(ctx.signal, 'fetch_expense_categories', cleanComplexId);
      const rawDocs = await adapter.queryCategoriesByType({
        complexId: cleanComplexId,
        catalogType: 'expense',
        signal: ctx.signal,
      });
      throwIfCatalogAborted(ctx.signal, 'fetch_expense_categories', cleanComplexId);

      const categories = syncCategoriesStreamSnapshot(cleanComplexId, 'expense', rawDocs, {
        expectedEpoch,
        sessionGeneration: startGen,
        provenance: 'full_collection_query',
      }) as ProductCategory[];

      return {
        categories,
        fromCache: false,
        docsRead: rawDocs.length,
      };
    },
  });
}

export async function fetchExpenseEntities(
  options: FetchCatalogListOptions
): Promise<FetchExpenseEntitiesResult> {
  const cleanComplexId = assertValidCatalogComplexId(options.complexId, 'fetch_expense_entities');
  throwIfCatalogAborted(options.signal, 'fetch_expense_entities', cleanComplexId);

  const ttlMs = options.freshnessTtlMs ?? DEFAULT_CATALOG_CACHE_TTL_MS;
  if (!options.forceRefresh && isCategoriesScopeCompleteInMemory(cleanComplexId, 'entity', ttlMs)) {
    return {
      entities: getCachedExpenseEntities(cleanComplexId),
      fromCache: true,
      docsRead: 0,
    };
  }

  const adapter = options.adapter ?? defaultCatalogQueryAdapter;
  const startGen = getSessionGeneration();
  const expectedEpoch = getCatalogsCacheEpoch(cleanComplexId);
  const dedupeKey = `catalogs::expense_entities::g${startGen}::e${expectedEpoch}::${cleanComplexId}`;

  return sharedInFlightCoordinator.run<FetchExpenseEntitiesResult>({
    key: dedupeKey,
    signal: options.signal,
    task: async (ctx) => {
      throwIfCatalogAborted(ctx.signal, 'fetch_expense_entities', cleanComplexId);
      const rawDocs = await adapter.queryCategoriesByType({
        complexId: cleanComplexId,
        catalogType: 'entity',
        signal: ctx.signal,
      });
      throwIfCatalogAborted(ctx.signal, 'fetch_expense_entities', cleanComplexId);

      const entities = syncCategoriesStreamSnapshot(cleanComplexId, 'entity', rawDocs, {
        expectedEpoch,
        sessionGeneration: startGen,
        provenance: 'full_collection_query',
      }) as ExpenseEntity[];

      return {
        entities,
        fromCache: false,
        docsRead: rawDocs.length,
      };
    },
  });
}

export { getCachedCategoryById };
