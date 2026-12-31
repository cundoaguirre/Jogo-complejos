import {
  collection,
  doc,
  getDoc,
  getDocs,
  setDoc,
  deleteDoc,
  updateDoc,
  deleteField,
  onSnapshot,
  query,
  where,
  serverTimestamp,
  increment,
  writeBatch,
  runTransaction,
  limit,
  orderBy,
  startAfter,
  documentId,
  arrayUnion,
  arrayRemove,
  Timestamp,
} from 'firebase/firestore';
import {
  db,
  auth,
  FIREBASE_ENVIRONMENT,
  handleFirestoreError,
  OperationType as FirestoreOpType,
} from './firebase';
import {
  COMPLEX_PRIVATE_OWNER_DOC_ID,
  COMPLEX_PRIVATE_SUBCOLLECTION,
} from './complexPrivateData';
import type {
  User,
  Court,
  Product,
  ProductCategory,
  InventoryMovement,
  TransactionPayment,
  TransactionItem,
  SupportTicket,
  OperationDocument,
  OperationPaymentStatus,
  FinancialPaymentMethod,
  CreateOperationParams,
  RegisterOperationPaymentParams,
  RegisterHistoricalDebtPaymentParams,
  CancelOperationParams,
  OperationResult,
  PaymentRegistrationResult,
  HistoricalDebtPaymentResult,
  ExpenseEntity,
} from '../types';
import {
  calendarDateToAnchorUtcMs,
  getComplexNowParts,
  parseTemporalValue,
  resolveTemporalTimeZone,
} from '../shared/temporal';
import { resolveWhatsappDigits } from '../shared/phone';
import {
  BookingQueryError,
  DEFAULT_BOOKING_CACHE_TTL_MS,
  DEFAULT_BOOKING_PAGE_SIZE,
  MAX_BOOKING_PAGE_SIZE,
  cancelBookingWithPolicyWithAdapter,
  createBookingWithAdapter,
  fetchBookingById,
  fetchBookingsInDateRange,
  fetchBookingsPage,
  formatBookingToMatch,
  getBookingsCacheStats,
  getCachedBookingsCoveringRange,
  getCachedFullComplexBookings,
  getCachedRawBookingsCoveringRange,
  getOverlappingCourtIdsFromList,
  getOverlappingCourtIdsWithAdapter,
  invalidateBookingsCache,
  isGenericClientPlaceholder,
  markBookingsCacheStale,
  permanentlyDeleteBookingWithAdapter,
  registerBookingPaymentWithAdapter,
  resolveClientName,
  resolveClientPhone,
  setComplexDocCacheReader,
  storeFullComplexBookingsCache,
  subscribeToBookingsInDateRange,
  syncUserMetricsWithBookingsWithAdapter,
  updateBookingWithAdapter,
  type BookingCacheLookupResult,
  type BookingCacheStats,
  type BookingCoverageStatus,
  type BookingDataFreshness,
  type BookingDataSource,
  type BookingMutationAdapter,
  type BookingPageCursor,
  type BookingQueryAdapter,
  type BookingQueryDateRange,
  type BookingQueryErrorCode,
  type BookingQueryOperation,
  type BookingRangeCoverage,
  type CancelBookingWithPolicyParams,
  type FetchBookingByIdOptions,
  type FetchBookingsInDateRangeOptions,
  type FetchBookingsInDateRangeResult,
  type FetchBookingsPageParams,
  type FetchBookingsPageResult,
  type FullComplexBookingsConsumer,
  type GetCachedBookingsCoveringRangeOptions,
  type SubscribeToBookingsInDateRangeCallback,
  type SubscribeToBookingsInDateRangeMeta,
  type SubscribeToBookingsInDateRangeOptions,
} from './bookings';
import {
  NON_MONETARY_PAYMENT_METHODS,
  OPERATIONS_COLLECTION_NAME,
  cancelOperationWithSettlementWithAdapter,
  checkProductHasHistoricalSalesWithCache,
  createOperationWithInitialPaymentWithAdapter,
  executeExpenseOperationWithAdapter,
  executeManualFinanceTransactionWithAdapter,
  executePOSSaleWithAdapter,
  generateFinanceUUID,
  isJogoBillingOperation,
  normalizeMonetaryPaymentMethod,
  permanentlyDeleteFinancialRecordWithAdapter,
  registerHistoricalDebtPaymentWithAdapter,
  registerMerchandisePurchaseWithAdapter,
  registerOperationPaymentWithAdapter,
  registerOperationPaymentsBatchWithAdapter,
  resolveOperationById,
  settleFiadoTransactionWithAdapter,
  settleLegacyOrVirtualDebtWithAdapter,
  type FinanceMutationAdapter,
  type FinanceQueryAdapter,
} from './financeQueries';
import {
  getSessionGeneration,
  instrumentedGetDoc,
  instrumentedGetDocs,
  instrumentedOnSnapshot,
  isSessionGenerationCurrent,
  registerSessionResetHandler,
} from '../shared/data';
import {
  CLIENT_QUERY_NAMESPACES,
  ClientQueryError,
  DEFAULT_CLIENT_CACHE_TTL_MS,
  DEFAULT_CLIENT_PAGE_SIZE,
  MAX_CLIENT_PAGE_SIZE,
  buildUserReactivationPatch as buildClientReactivationPatchCore,
  deleteClientNonDestructiveWithAdapter,
  fetchClientById as fetchClientByIdCore,
  fetchClientsPage as fetchClientsPageCore,
  fetchFullComplexClients as fetchFullComplexClientsCore,
  findClientByPhone as findClientByPhoneCore,
  findHiddenOrExistingClientInCache,
  getCachedClientById,
  getClientsCacheStats,
  getHiddenClientsForComplexFromCache,
  invalidateClientsCache,
  isClientAccessibleToComplex,
  isSyntheticClientId,
  listCachedClientsForComplex,
  normalizeClientRegistrationInput,
  persistClientRegistrationWithAdapter,
  resetClientsQueryStateForTests,
  saveClientWithAdapter,
  shouldRunClientCascade,
  subscribeToClientsCacheInvalidation,
  upsertClientInCache,
  type ClientCascadeCheckParams,
  type ClientMutationAdapter,
  type ClientPageCursor,
  type ClientQueryAdapter,
  type ClientRawRecord,
  type FetchClientByIdOptions,
  type FetchClientByIdResult,
  type FetchClientsPageParams,
  type FetchClientsPageResult,
  type FetchFullComplexClientsParams,
  type FetchFullComplexClientsResult,
  type FindClientByPhoneOptions,
  type FindClientByPhoneResult,
} from './clients';
import {
  CATALOG_QUERY_NAMESPACES,
  CatalogQueryError,
  DEFAULT_CATALOG_CACHE_TTL_MS,
  DEFAULT_EXPENSE_RUBROS,
  adjustProductStockWithAdapter,
  clearCatalogSubscriptionsState,
  createCatalogSubscriptionHub,
  deleteCourtWithAdapter,
  deleteExpenseCategoryWithAdapter,
  deleteExpenseEntityWithAdapter,
  deleteExpenseItemWithAdapter,
  deleteProductWithAdapter,
  fetchCommercialProducts as fetchCommercialProductsCore,
  fetchComplexDoc as fetchComplexDocCore,
  fetchExpenseCategories as fetchExpenseCategoriesCore,
  fetchExpenseEntities as fetchExpenseEntitiesCore,
  fetchExpenseItems as fetchExpenseItemsCore,
  fetchProductById as fetchProductByIdCore,
  getCachedCommercialProducts,
  getCachedComplejoDocSnapshot,
  getCachedExpenseCategories,
  getCachedExpenseEntities,
  getCachedExpenseItems,
  getCachedProductById,
  getCatalogsCacheStats,
  invalidateCatalogCache,
  patchProductStockInCache,
  resetCatalogsQueryStateForTests,
  resolveComplexTimeZoneWithCache,
  saveCourtWithAdapter,
  saveExpenseCategoryWithAdapter,
  saveExpenseEntityWithAdapter,
  saveExpenseItemWithAdapter,
  saveInventoryCategoriesWithAdapter,
  saveProductWithAdapter,
  saveSupplierConceptWithAdapter,
  saveVenueProfileWithAdapter,
  type SaveVenueProfileOptions,
  seedDefaultExpenseCategoriesWithAdapter,
  subscribeToCatalogsCacheInvalidation,
  toggleExpenseCategoryStatusWithAdapter,
  toggleExpenseEntityStatusWithAdapter,
  toggleExpenseItemStatusWithAdapter,
  type CatalogMutationAdapter,
  type CatalogQueryAdapter,
  type CatalogRawRecord,
  type CatalogSubscriptionAdapter,
  type ComplejoDocSnapshot,
  type FetchCatalogListOptions,
  type FetchComplexDocOptions,
  type FetchComplexDocResult,
  type FetchExpenseCategoriesResult,
  type FetchExpenseEntitiesResult,
  type FetchProductByIdOptions,
  type FetchProductByIdResult,
  type FetchProductsResult,
  type SaveExpenseEntityInput,
  type VenueProfileRecord,
} from './catalogs';
import {
  createFirestoreUsersProjectionWriteAdapter,
  syncBookingProjectionAndStats,
  syncClientProjectionAndStats,
  syncPlayedBookingsProjectionBatch,
} from '../modules/users/data/usersProjectionSync';
import {
  isUsersPermissionDeniedError,
  markComplexUsersNeedsReconcile,
} from '../modules/users/data/usersBootstrap';

const TRANSIENT_USERS_PROJECTION_SYNC_ERROR_CODES = new Set([
  'unavailable',
  'deadline-exceeded',
  'aborted',
  'resource-exhausted',
  'internal',
]);

export function isTransientUsersProjectionSyncError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  if (isUsersPermissionDeniedError(error)) return false;
  if (String((error as any)?.name || '') === 'AbortError') return false;

  const rawCode = String((error as any)?.code || '').trim().toLowerCase();
  const normalizedCode = rawCode.startsWith('firestore/')
    ? rawCode.slice('firestore/'.length)
    : rawCode;

  return TRANSIENT_USERS_PROJECTION_SYNC_ERROR_CODES.has(normalizedCode);
}

export async function runUsersProjectionSyncWithIntegrityFlag(
  complexId: string | undefined,
  reason: string,
  task: () => Promise<void>,
  options?: {
    allowTransientRetry?: boolean;
    markNeedsReconcile?: typeof markComplexUsersNeedsReconcile;
  }
): Promise<void> {
  const allowTransientRetry = Boolean(options?.allowTransientRetry);
  const markFn = options?.markNeedsReconcile ?? markComplexUsersNeedsReconcile;
  let attempts = 0;

  while (true) {
    try {
      await task();
      return;
    } catch (err) {
      attempts += 1;
      const canRetry =
        allowTransientRetry &&
        attempts === 1 &&
        isTransientUsersProjectionSyncError(err);

      if (canRetry) {
        continue;
      }

      const cleanComplexId = String(complexId || '').trim();
      if (cleanComplexId) {
        await markFn({ complexId: cleanComplexId, reason }).catch(() => {});
      }
      throw err;
    }
  }
}

async function paginateComplexCollectionByDocId(params: {
  collectionName: string;
  complexId: string;
  pageSize?: number;
  earlyStopMatch?: (docId: string, data: Record<string, any>) => boolean;
}): Promise<{ entries: Array<{ id: string; data: Record<string, any> }>; matchedEarly: boolean }> {
  const { collectionName, complexId, pageSize = 200, earlyStopMatch } = params;
  const entries: Array<{ id: string; data: Record<string, any> }> = [];
  const seenIds = new Set<string>();
  const colRef = collection(db, collectionName);
  const docIdField = documentId();
  let cursor: any = null;

  while (true) {
    const constraints: any[] = [
      where('complexId', '==', complexId),
      orderBy(docIdField, 'asc'),
      ...(cursor ? [startAfter(cursor)] : []),
      limit(pageSize + 1),
    ];
    const snap = await instrumentedGetDocs(query(colRef, ...constraints), {
      module: 'sync',
      operation: 'paginate_complex_collection',
      collection: collectionName,
      complexId,
      getDocsImpl: getDocs,
    });
    const hasMore = snap.docs.length > pageSize;
    const pageDocs = hasMore ? snap.docs.slice(0, pageSize) : snap.docs;

    for (const d of pageDocs) {
      if (seenIds.has(d.id)) continue;
      seenIds.add(d.id);
      const data = d.data() || {};
      entries.push({ id: d.id, data });
      if (earlyStopMatch && earlyStopMatch(d.id, data)) {
        return { entries, matchedEarly: true };
      }
    }

    if (!hasMore || pageDocs.length === 0) {
      break;
    }

    const nextCursor = pageDocs[pageDocs.length - 1];
    if (cursor && String(nextCursor.id) === String(cursor.id)) {
      throw new Error(`El cursor de paginación en ${collectionName} no avanzó (complexId=${complexId}).`);
    }
    cursor = nextCursor;
  }

  return { entries, matchedEarly: false };
}

export {
  CLIENT_QUERY_NAMESPACES,
  ClientQueryError,
  DEFAULT_CLIENT_CACHE_TTL_MS,
  DEFAULT_CLIENT_PAGE_SIZE,
  MAX_CLIENT_PAGE_SIZE,
  findHiddenOrExistingClientInCache,
  getCachedClientById,
  getClientsCacheStats,
  invalidateClientsCache,
  listCachedClientsForComplex,
  normalizeClientRegistrationInput,
  shouldRunClientCascade,
  subscribeToClientsCacheInvalidation,
  type ClientCascadeCheckParams,
  type ClientPageCursor,
  type ClientQueryAdapter,
  type ClientRawRecord,
  type FetchClientByIdOptions,
  type FetchClientByIdResult,
  type FetchClientsPageParams,
  type FetchClientsPageResult,
  type FetchFullComplexClientsParams,
  type FetchFullComplexClientsResult,
  type FindClientByPhoneOptions,
  type FindClientByPhoneResult,
};

export {
  CATALOG_QUERY_NAMESPACES,
  CatalogQueryError,
  DEFAULT_CATALOG_CACHE_TTL_MS,
  DEFAULT_EXPENSE_RUBROS,
  getCachedCommercialProducts,
  getCachedComplejoDocSnapshot,
  getCachedExpenseCategories,
  getCachedExpenseEntities,
  getCachedExpenseItems,
  getCachedProductById,
  getCatalogsCacheStats,
  invalidateCatalogCache,
  patchProductStockInCache,
  subscribeToCatalogsCacheInvalidation,
  type CatalogQueryAdapter,
  type CatalogRawRecord,
  type ComplejoDocSnapshot,
  type FetchCatalogListOptions,
  type FetchComplexDocOptions,
  type FetchComplexDocResult,
  type FetchExpenseCategoriesResult,
  type FetchExpenseEntitiesResult,
  type FetchProductByIdOptions,
  type FetchProductByIdResult,
  type FetchProductsResult,
  type VenueProfileRecord,
};

export {
  formatBookingToMatch,
  getOverlappingCourtIdsFromList,
  isGenericClientPlaceholder,
  resolveClientName,
  resolveClientPhone,
  BookingQueryError,
  DEFAULT_BOOKING_CACHE_TTL_MS,
  DEFAULT_BOOKING_PAGE_SIZE,
  MAX_BOOKING_PAGE_SIZE,
  fetchBookingById,
  fetchBookingsInDateRange,
  fetchBookingsPage,
  getBookingsCacheStats,
  getCachedBookingsCoveringRange,
  getCachedFullComplexBookings,
  getCachedRawBookingsCoveringRange,
  invalidateBookingsCache,
  markBookingsCacheStale,
  storeFullComplexBookingsCache,
  subscribeToBookingsInDateRange,
  type BookingCacheLookupResult,
  type BookingCacheStats,
  type BookingCoverageStatus,
  type BookingDataFreshness,
  type BookingDataSource,
  type BookingPageCursor,
  type BookingQueryAdapter,
  type BookingQueryDateRange,
  type BookingQueryErrorCode,
  type BookingQueryOperation,
  type BookingRangeCoverage,
  type CancelBookingWithPolicyParams,
  type FetchBookingByIdOptions,
  type FetchBookingsInDateRangeOptions,
  type FetchBookingsInDateRangeResult,
  type FetchBookingsPageParams,
  type FetchBookingsPageResult,
  type FullComplexBookingsConsumer,
  type GetCachedBookingsCoveringRangeOptions,
  type SubscribeToBookingsInDateRangeCallback,
  type SubscribeToBookingsInDateRangeMeta,
  type SubscribeToBookingsInDateRangeOptions,
};

export {
  NON_MONETARY_PAYMENT_METHODS,
  normalizeMonetaryPaymentMethod,
  isJogoBillingOperation,
};

export const COMPLEJOS_COLLECTION = 'complejos';
export const BOOKINGS_COLLECTION = 'bookings';
export const USERS_COLLECTION = 'users';
export const COLLABORATORS_COLLECTION = 'collaborators';
export const PRODUCTS_COLLECTION = 'products';
export const TRANSACTIONS_COLLECTION = 'transactions';
export const INVENTORY_MOVEMENTS_COLLECTION = 'inventory_movements';
export const CATEGORIES_COLLECTION = 'categories';
export const BOOKING_LOCKS_COLLECTION = 'booking_locks';
export const SUPPORT_TICKETS_COLLECTION = 'support_tickets';
export const OPERATIONS_COLLECTION = 'operations';
export const FINANCIAL_MOVEMENTS_COLLECTION = 'financial_movements';
export const IDEMPOTENCY_COLLECTION = 'idempotency_keys';
export const COMPLEX_COUNTERS_COLLECTION = 'complex_counters';
export const EXPENSE_ENTITIES_COLLECTION = 'categories';

/**
 * Returns current complexId for scoping data to the active complex (no unauthorized fallbacks)
 */
export function getActiveComplexId(user?: any, customComplexId?: string): string {
  if (customComplexId) {
    return customComplexId;
  }
  if (user && user.activeComplexId) {
    return user.activeComplexId;
  }
  return '';
}

/**
 * Sanitiza recursivamente un documento u objeto eliminando cualquier clave cuyo valor sea 'undefined',
 * garantizando compatibilidad absoluta con Transaction.set(), setDoc() y updateDoc() en Firebase Firestore.
 */
export function cleanFirestoreDocument<T extends Record<string, any>>(obj: T): T {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return obj;
  const result: any = {};
  for (const [key, value] of Object.entries(obj)) {
    if (value !== undefined) {
      if (
        value !== null &&
        typeof value === 'object' &&
        !Array.isArray(value) &&
        !(value instanceof Date) &&
        typeof (value as any).toDate !== 'function'
      ) {
        result[key] = cleanFirestoreDocument(value);
      } else {
        result[key] = value;
      }
    }
  }
  return result;
}

const registeredSharedSubscriptionClearers = new Set<() => void>();

export type SharedSubscriptionFn<T> = ((key: string, cb: (val: T) => void) => () => void) & {
  getCached: (key: string) => T | undefined;
  clear: () => void;
};

export function createSharedSubscription<T>(
  subscribeFn: (key: string, emit: (val: T) => void) => () => void
): SharedSubscriptionFn<T> {
  const channels = new Map<string, {
    listeners: Set<(val: T) => void>;
    hasValue: boolean;
    lastValue?: T;
    unsub?: () => void;
    sessionGeneration: number;
    disposed: boolean;
  }>();

  const subscribe = ((key: string, cb: (val: T) => void) => {
    const callerGen = getSessionGeneration();
    let ch = channels.get(key);
    if (ch && (ch.disposed || ch.sessionGeneration !== callerGen)) {
      ch = undefined;
    }

    if (!ch) {
      const ownedChannel = {
        listeners: new Set<(val: T) => void>(),
        hasValue: false,
        sessionGeneration: callerGen,
        disposed: false,
      } as {
        listeners: Set<(val: T) => void>;
        hasValue: boolean;
        lastValue?: T;
        unsub?: () => void;
        sessionGeneration: number;
        disposed: boolean;
      };
      ch = ownedChannel;
      channels.set(key, ownedChannel);
      const upstreamUnsub = subscribeFn(key, (val: T) => {
        const entry = channels.get(key);
        if (
          !entry ||
          entry !== ownedChannel ||
          entry.disposed ||
          !isSessionGenerationCurrent(entry.sessionGeneration)
        ) {
          return;
        }
        entry.hasValue = true;
        entry.lastValue = val;
        entry.listeners.forEach(fn => {
          if (entry.disposed || !isSessionGenerationCurrent(entry.sessionGeneration)) {
            return;
          }
          try {
            fn(val);
          } catch (e) {
            console.warn('[FirestoreSharedSub] Listener error:', e);
          }
        });
      });

      if (
        ownedChannel.disposed ||
        channels.get(key) !== ownedChannel ||
        !isSessionGenerationCurrent(ownedChannel.sessionGeneration)
      ) {
        try {
          upstreamUnsub?.();
        } catch {}
      } else {
        ownedChannel.unsub = upstreamUnsub;
      }
    }

    ch.listeners.add(cb);
    if (
      ch.hasValue &&
      !ch.disposed &&
      isSessionGenerationCurrent(ch.sessionGeneration)
    ) {
      try {
        cb(ch.lastValue as T);
      } catch (e) {
        console.warn('[FirestoreSharedSub] Initial replay error:', e);
      }
    }

    const capturedChannel = ch;
    return () => {
      capturedChannel.listeners.delete(cb);
      if (capturedChannel.listeners.size === 0) {
        capturedChannel.disposed = true;
        const upstream = capturedChannel.unsub;
        capturedChannel.unsub = undefined;
        if (channels.get(key) === capturedChannel) {
          channels.delete(key);
        }
        try {
          upstream?.();
        } catch {}
      }
    };
  }) as SharedSubscriptionFn<T>;

  subscribe.getCached = (key: string): T | undefined => {
    const ch = channels.get(key);
    if (!ch || ch.disposed || !ch.hasValue || !isSessionGenerationCurrent(ch.sessionGeneration)) {
      return undefined;
    }
    return ch.lastValue;
  };

  subscribe.clear = (): void => {
    const snapshot = Array.from(channels.entries());
    channels.clear();
    for (const [, entry] of snapshot) {
      entry.disposed = true;
      entry.listeners.clear();
      const upstream = entry.unsub;
      entry.unsub = undefined;
      try {
        upstream?.();
      } catch {}
    }
  };

  registeredSharedSubscriptionClearers.add(subscribe.clear);

  return subscribe;
}

const firestoreSyncCatalogQueryAdapter: CatalogQueryAdapter = {
  fetchComplejoDoc: async (complexId) => {
    const snap = await instrumentedGetDoc(doc(db, COMPLEJOS_COLLECTION, complexId), {
      module: 'catalogs',
      operation: 'fetch_complejo',
      collection: COMPLEJOS_COLLECTION,
      complexId,
      getDocImpl: getDoc,
    });
    return snap.exists() ? { id: snap.id, ...snap.data() } : null;
  },
  queryProductsByComplex: async (complexId) => {
    const q = query(collection(db, PRODUCTS_COLLECTION), where('complexId', '==', complexId));
    const snap = await instrumentedGetDocs(q, {
      module: 'catalogs',
      operation: 'fetch_products',
      collection: PRODUCTS_COLLECTION,
      complexId,
      getDocsImpl: getDocs,
    });
    const rows: CatalogRawRecord[] = [];
    snap.forEach((d) => rows.push({ id: d.id, ...d.data() }));
    return rows;
  },
  fetchProductById: async (productId) => {
    const snap = await instrumentedGetDoc(doc(db, PRODUCTS_COLLECTION, productId), {
      module: 'catalogs',
      operation: 'fetch_product_by_id',
      collection: PRODUCTS_COLLECTION,
      getDocImpl: getDoc,
    });
    return snap.exists() ? { id: snap.id, ...snap.data() } : null;
  },
  queryCategoriesByType: async ({ complexId, catalogType }) => {
    const q = query(
      collection(db, CATEGORIES_COLLECTION),
      where('complexId', '==', complexId),
      where('catalogType', '==', catalogType)
    );
    const snap = await instrumentedGetDocs(q, {
      module: 'catalogs',
      operation: `fetch_categories_${catalogType}`,
      collection: CATEGORIES_COLLECTION,
      complexId,
      getDocsImpl: getDocs,
    });
    const rows: CatalogRawRecord[] = [];
    snap.forEach((d) => rows.push({ id: d.id, ...d.data() }));
    return rows;
  },
  fetchCategoryById: async (categoryId) => {
    const snap = await instrumentedGetDoc(doc(db, CATEGORIES_COLLECTION, categoryId), {
      module: 'catalogs',
      operation: 'fetch_category_by_id',
      collection: CATEGORIES_COLLECTION,
      getDocImpl: getDoc,
    });
    return snap.exists() ? { id: snap.id, ...snap.data() } : null;
  },
};

const firestoreSyncCatalogSubscriptionAdapter: CatalogSubscriptionAdapter = {
  subscribeComplejoDoc: (complexId, onData, onError) => {
    const compRef = doc(db, COMPLEJOS_COLLECTION, complexId);
    return instrumentedOnSnapshot(
      compRef,
      (snap) => {
        onData({
          exists: snap.exists(),
          id: snap.id,
          data: snap.exists() ? snap.data() : null,
        });
      },
      onError,
      {
        module: 'catalogs',
        operation: 'subscribe_complejo_doc',
        collection: COMPLEJOS_COLLECTION,
        complexId,
        isDocumentRef: true,
        onSnapshotImpl: onSnapshot,
      }
    );
  },
  subscribeProducts: (complexId, onDocs, onError) => {
    const q = query(collection(db, PRODUCTS_COLLECTION), where('complexId', '==', complexId));
    return instrumentedOnSnapshot(
      q,
      (snap) => {
        const rows: CatalogRawRecord[] = [];
        snap.forEach((d) => rows.push({ id: d.id, ...d.data() }));
        onDocs(rows);
      },
      onError,
      {
        module: 'catalogs',
        operation: 'subscribe_products',
        collection: PRODUCTS_COLLECTION,
        complexId,
        onSnapshotImpl: onSnapshot,
      }
    );
  },
  subscribeCategoriesByType: (complexId, catalogType, onDocs, onError) => {
    const q = query(
      collection(db, CATEGORIES_COLLECTION),
      where('complexId', '==', complexId),
      where('catalogType', '==', catalogType)
    );
    return instrumentedOnSnapshot(
      q,
      (snap) => {
        const rows: CatalogRawRecord[] = [];
        snap.forEach((d) => rows.push({ id: d.id, ...d.data() }));
        onDocs(rows);
      },
      onError,
      {
        module: 'catalogs',
        operation: `subscribe_categories_${catalogType}`,
        collection: CATEGORIES_COLLECTION,
        complexId,
        onSnapshotImpl: onSnapshot,
      }
    );
  },
  getComplexCounterDoc: async (complexId) => {
    const snap = await instrumentedGetDoc(doc(db, COMPLEX_COUNTERS_COLLECTION, complexId), {
      module: 'catalogs',
      operation: 'get_complex_counter_doc',
      collection: COMPLEX_COUNTERS_COLLECTION,
      complexId,
      getDocImpl: getDoc,
    });
    return {
      exists: snap.exists(),
      data: snap.exists() ? snap.data() : null,
    };
  },
  getCurrentAuthUid: () => auth.currentUser?.uid || null,
  seedDefaultExpenseCategories: async (complexId) => {
    return seedDefaultExpenseCategoriesWithAdapter(complexId, getFirestoreSyncCatalogMutationAdapter());
  },
};

function getFirestoreSyncCatalogMutationAdapter(): CatalogMutationAdapter {
  return {
    queryAdapter: firestoreSyncCatalogQueryAdapter,
    environment: FIREBASE_ENVIRONMENT,
    getCurrentAuthUid: () => auth.currentUser?.uid || null,
    serverTimestamp: () => serverTimestamp(),
    deleteField: () => deleteField(),
    generateId: (prefix) => `${prefix}_${Date.now()}_${generateUUID().slice(0, 6)}`,
    setComplejoMerge: async (complexId, payload) => {
      await setDoc(doc(db, COMPLEJOS_COLLECTION, complexId), payload, { merge: true });
    },
    setComplexPrivateOwnerMerge: async (complexId, payload) => {
      await setDoc(
        doc(
          db,
          COMPLEJOS_COLLECTION,
          complexId,
          COMPLEX_PRIVATE_SUBCOLLECTION,
          COMPLEX_PRIVATE_OWNER_DOC_ID
        ),
        payload,
        { merge: true }
      );
    },
    updateComplejoFields: async (complexId, patch) => {
      await updateDoc(doc(db, COMPLEJOS_COLLECTION, complexId), patch);
    },
    fetchProductDoc: async (productId) => {
      const snap = await instrumentedGetDoc(doc(db, PRODUCTS_COLLECTION, productId), {
        module: 'catalogs',
        operation: 'mutation_fetch_product',
        collection: PRODUCTS_COLLECTION,
        getDocImpl: getDoc,
      });
      return snap.exists() ? { id: snap.id, ...snap.data() } : null;
    },
    setProductDocMerge: async (productId, payload) => {
      await setDoc(doc(db, PRODUCTS_COLLECTION, productId), payload, { merge: true });
    },
    setProductDoc: async (productId, payload) => {
      await setDoc(doc(db, PRODUCTS_COLLECTION, productId), payload);
    },
    updateProductFields: async (productId, patch) => {
      await updateDoc(doc(db, PRODUCTS_COLLECTION, productId), patch);
    },
    deleteProductDoc: async (productId) => {
      await deleteDoc(doc(db, PRODUCTS_COLLECTION, productId));
    },
    fetchCategoryDoc: async (categoryId) => {
      const snap = await instrumentedGetDoc(doc(db, CATEGORIES_COLLECTION, categoryId), {
        module: 'catalogs',
        operation: 'mutation_fetch_category',
        collection: CATEGORIES_COLLECTION,
        getDocImpl: getDoc,
      });
      return snap.exists() ? { id: snap.id, ...snap.data() } : null;
    },
    setCategoryDocMerge: async (categoryId, payload) => {
      await setDoc(doc(db, CATEGORIES_COLLECTION, categoryId), payload, { merge: true });
    },
    updateCategoryFields: async (categoryId, patch) => {
      await updateDoc(doc(db, CATEGORIES_COLLECTION, categoryId), patch);
    },
    deleteCategoryDoc: async (categoryId) => {
      await deleteDoc(doc(db, CATEGORIES_COLLECTION, categoryId));
    },
    setComplexCounterMerge: async (complexId, payload) => {
      await setDoc(doc(db, COMPLEX_COUNTERS_COLLECTION, complexId), payload, { merge: true });
    },
    commitDefaultExpenseCategoriesBatch: async ({ complexId, entries, counterPayload }) => {
      const batch = writeBatch(db);
      for (const entry of entries) {
        batch.set(doc(db, CATEGORIES_COLLECTION, entry.id), entry.payload, { merge: true });
      }
      try {
        batch.set(doc(db, COMPLEX_COUNTERS_COLLECTION, complexId), counterPayload, { merge: true });
      } catch {}
      await batch.commit();
    },
    cascadeRenameExpenseCategoryItems: async ({ complexId, categoryId, previousName, newName }) => {
      const q = query(
        collection(db, PRODUCTS_COLLECTION),
        where('complexId', '==', complexId),
        where('catalogType', '==', 'expense')
      );
      const itemsSnap = await instrumentedGetDocs(q, {
        module: 'catalogs',
        operation: 'cascade_rename_expense_category_items',
        collection: PRODUCTS_COLLECTION,
        complexId,
        getDocsImpl: getDocs,
      });
      if (itemsSnap.empty) return [];
      const batch = writeBatch(db);
      const updatedIds: string[] = [];
      itemsSnap.forEach((d) => {
        const itData = d.data();
        if (
          itData.categoryId === previousName ||
          itData.categoryName === previousName ||
          itData.categoryId === categoryId
        ) {
          batch.update(d.ref, {
            categoryId: newName,
            categoryName: newName,
            updatedAt: serverTimestamp(),
          });
          updatedIds.push(d.id);
        }
      });
      if (updatedIds.length > 0) {
        await batch.commit();
      }
      return updatedIds;
    },
    checkProductHasHistoricalSales: async ({ complexId, productId }) =>
      checkProductHasHistoricalSalesWithCache({
        complexId,
        productId,
        queryInventoryMovementsFallback: async () => {
          const qInvMov = query(
            collection(db, INVENTORY_MOVEMENTS_COLLECTION),
            where('complexId', '==', complexId),
            where('productId', '==', productId),
            limit(50)
          );
          const invSnap = await instrumentedGetDocs(qInvMov, {
            module: 'catalogs',
            operation: 'check_product_historical_sales_recent',
            collection: INVENTORY_MOVEMENTS_COLLECTION,
            complexId,
            getDocsImpl: getDocs,
          });
          for (const d of invSnap.docs) {
            const mType = String(d.data()?.type || '').toLowerCase();
            if (mType === 'sale' || mType === 'pos_sale') {
              return true;
            }
          }

          if (invSnap.docs.length >= 50) {
            const [saleSnap, posSaleSnap] = await Promise.all([
              instrumentedGetDocs(
                query(
                  collection(db, INVENTORY_MOVEMENTS_COLLECTION),
                  where('complexId', '==', complexId),
                  where('productId', '==', productId),
                  where('type', '==', 'sale'),
                  limit(1)
                ),
                {
                  module: 'catalogs',
                  operation: 'check_product_historical_sales_sale',
                  collection: INVENTORY_MOVEMENTS_COLLECTION,
                  complexId,
                  getDocsImpl: getDocs,
                }
              ),
              instrumentedGetDocs(
                query(
                  collection(db, INVENTORY_MOVEMENTS_COLLECTION),
                  where('complexId', '==', complexId),
                  where('productId', '==', productId),
                  where('type', '==', 'pos_sale'),
                  limit(1)
                ),
                {
                  module: 'catalogs',
                  operation: 'check_product_historical_sales_pos_sale',
                  collection: INVENTORY_MOVEMENTS_COLLECTION,
                  complexId,
                  getDocsImpl: getDocs,
                }
              ),
            ]);
            if (!saleSnap.empty || !posSaleSnap.empty) {
              return true;
            }
            const paginated = await paginateComplexCollectionByDocId({
              collectionName: INVENTORY_MOVEMENTS_COLLECTION,
              complexId,
              pageSize: 200,
              earlyStopMatch: (_docId, data) => {
                if (String(data?.productId || '') !== String(productId)) return false;
                const mType = String(data?.type || '').toLowerCase();
                return mType === 'sale' || mType === 'pos_sale';
              },
            });
            return paginated.matchedEarly;
          }
          return false;
        },
      }),
    appendInventoryMovement: async (payload) => {
      const movRef = doc(collection(db, INVENTORY_MOVEMENTS_COLLECTION));
      await setDoc(movRef, payload);
    },
    fetchComplexTimeZone: (cId) => fetchComplexTimeZoneForSync(cId),
    getNowParts: (tz) => getComplexNowParts(tz),
  };
}

const firestoreSyncCatalogHub = createCatalogSubscriptionHub(() => firestoreSyncCatalogSubscriptionAdapter);
registeredSharedSubscriptionClearers.add(firestoreSyncCatalogHub.clear);

export const subscribeToComplejoDoc = firestoreSyncCatalogHub.subscribeToComplejoDoc;

export async function fetchComplexDoc(
  options: Omit<FetchComplexDocOptions, 'adapter'> & { adapter?: CatalogQueryAdapter }
): Promise<FetchComplexDocResult> {
  return fetchComplexDocCore({
    ...options,
    adapter: options.adapter ?? firestoreSyncCatalogQueryAdapter,
  });
}

export async function fetchCommercialProducts(
  options: Omit<FetchCatalogListOptions, 'adapter'> & { adapter?: CatalogQueryAdapter }
): Promise<FetchProductsResult> {
  return fetchCommercialProductsCore({
    ...options,
    adapter: options.adapter ?? firestoreSyncCatalogQueryAdapter,
  });
}

export async function fetchExpenseItems(
  options: Omit<FetchCatalogListOptions, 'adapter'> & { adapter?: CatalogQueryAdapter }
): Promise<FetchProductsResult> {
  return fetchExpenseItemsCore({
    ...options,
    adapter: options.adapter ?? firestoreSyncCatalogQueryAdapter,
  });
}

export async function fetchProductById(
  options: Omit<FetchProductByIdOptions, 'adapter'> & { adapter?: CatalogQueryAdapter }
): Promise<FetchProductByIdResult> {
  return fetchProductByIdCore({
    ...options,
    adapter: options.adapter ?? firestoreSyncCatalogQueryAdapter,
  });
}

export async function fetchExpenseCategories(
  options: Omit<FetchCatalogListOptions, 'adapter'> & { adapter?: CatalogQueryAdapter }
): Promise<FetchExpenseCategoriesResult> {
  return fetchExpenseCategoriesCore({
    ...options,
    adapter: options.adapter ?? firestoreSyncCatalogQueryAdapter,
  });
}

export async function fetchExpenseEntities(
  options: Omit<FetchCatalogListOptions, 'adapter'> & { adapter?: CatalogQueryAdapter }
): Promise<FetchExpenseEntitiesResult> {
  return fetchExpenseEntitiesCore({
    ...options,
    adapter: options.adapter ?? firestoreSyncCatalogQueryAdapter,
  });
}

setComplexDocCacheReader((targetId) => subscribeToComplejoDoc.getCached(targetId));

export function generateUUID(): string {
  return generateFinanceUUID();
}

/**
 * Calculates duration in minutes between two "HH:mm" strings
 */
export function calculateDurationMinutes(startTime: string, endTime: string): number {
  if (!startTime || !endTime) return 60;
  const [sh, sm] = startTime.split(':').map(Number);
  const [eh, em] = endTime.split(':').map(Number);
  if (isNaN(sh) || isNaN(eh)) return 60;
  let diff = (eh * 60 + (em || 0)) - (sh * 60 + (sm || 0));
  if (diff <= 0) diff += 24 * 60;
  return diff;
}

// =========================================================================
// 2.1. Colección Canónica: complejos & Manejo de Canchas (courts array)
// =========================================================================

/**
 * Escucha las canchas del complejo activo leyendo EXCLUSIVAMENTE
 * desde el array courts del documento complejos/{activeComplejoId}
 */
export function subscribeToCourts(
  complexId: string,
  onUpdate: (courts: Court[]) => void
): () => void {
  return firestoreSyncCatalogHub.subscribeToCourts(complexId, onUpdate);
}

/**
 * Guarda o edita una Cancha actualizando el array courts en complejos/{activeComplejoId}
 */
export async function saveCourtInFirestore(
  complexId: string,
  court: Partial<Court>
): Promise<string> {
  const courtId = await saveCourtWithAdapter(
    complexId,
    court,
    getFirestoreSyncCatalogMutationAdapter()
  );
  console.log('[Firestore] Cancha guardada en complejos/' + String(complexId || '').trim() + ' courts array:', courtId);
  return courtId;
}

/**
 * Elimina una Cancha del array courts en complejos/{activeComplejoId}
 */
export async function deleteCourtInFirestore(courtId: string | number, complexId?: string): Promise<void> {
  await deleteCourtWithAdapter(courtId, complexId, getFirestoreSyncCatalogMutationAdapter());
}

export function getCachedVenueProfile(complexId: string): any | null {
  return firestoreSyncCatalogHub.getCachedVenueProfile(complexId);
}

function resolveComplexTimeZoneForSync(
  complexId?: string | null,
  complexDocData?: Record<string, any> | null
): string {
  if (complexDocData) {
    return resolveTemporalTimeZone(complexDocData);
  }
  const targetId = String(complexId || '').trim();
  if (targetId) {
    const cached = subscribeToComplejoDoc.getCached(targetId);
    if (cached?.exists && cached.data) {
      return resolveTemporalTimeZone(cached.data);
    }
  }
  return resolveTemporalTimeZone(null);
}

async function fetchComplexTimeZoneForSync(complexId?: string | null): Promise<string> {
  const targetId = String(complexId || '').trim();
  if (!targetId) return resolveTemporalTimeZone(null);
  const cached = subscribeToComplejoDoc.getCached(targetId);
  if (cached?.exists && cached.data) {
    return resolveTemporalTimeZone(cached.data);
  }
  try {
    return await resolveComplexTimeZoneWithCache(targetId, {
      adapter: firestoreSyncCatalogQueryAdapter,
    });
  } catch {
    return resolveTemporalTimeZone(null);
  }
}

function getSortTimeMsForComplex(item: any, complexId?: string | null): number {
  const tz = resolveComplexTimeZoneForSync(complexId);
  const v = item?.createdAt ?? item?.effectiveDate ?? item?.created_at ?? item?.date;
  if (!v) return 0;
  const parsed = parseTemporalValue(v, tz);
  if (parsed.utcMs !== null) return parsed.utcMs;
  if (parsed.calendarDate) {
    return calendarDateToAnchorUtcMs(parsed.calendarDate, tz, '12:00') ?? 0;
  }
  return 0;
}

/**
 * Escucha el perfil de la sede deportiva en complejos/{activeComplejoId}
 */
export function subscribeToVenueProfile(
  complexId: string,
  onUpdate: (profile: any) => void
): () => void {
  return firestoreSyncCatalogHub.subscribeToVenueProfile(complexId, onUpdate);
}

/**
 * Guarda los datos del Complejo en complejos/{activeComplejoId}
 */
export async function saveVenueProfileInFirestore(
  complexId: string,
  profile: Record<string, any>,
  options?: SaveVenueProfileOptions
): Promise<void> {
  return saveVenueProfileWithAdapter(
    complexId,
    profile,
    getFirestoreSyncCatalogMutationAdapter(),
    options
  );
}

// =========================================================================
// 2.2. Colección Canónica: bookings (Fachada de escritura delegada en src/lib/bookings/)
// =========================================================================

// La suscripción global histórica a /bookings (`subscribeToBookings` / `getCachedBookingsForComplex`)
// fue retirada en Etapa 8. Todo acceso a /bookings usa consultas acotadas/paginadas en `src/lib/bookings/`.

export { timeStringToMinutes, intervalsOverlap } from './scheduleUtils';

const firestoreSyncBookingQueryAdapter: BookingQueryAdapter = {
  db,
  collection: collection as BookingQueryAdapter['collection'],
  doc: doc as BookingQueryAdapter['doc'],
  query: query as BookingQueryAdapter['query'],
  where: where as BookingQueryAdapter['where'],
  orderBy: orderBy as BookingQueryAdapter['orderBy'],
  limit: limit as BookingQueryAdapter['limit'],
  startAfter: startAfter as BookingQueryAdapter['startAfter'],
  documentId: documentId as BookingQueryAdapter['documentId'],
  getDoc: ((ref: any) =>
    instrumentedGetDoc(ref, {
      module: 'bookings',
      operation: 'bookings_get_doc',
      collection: BOOKINGS_COLLECTION,
      getDocImpl: getDoc,
    })) as BookingQueryAdapter['getDoc'],
  getDocs: ((q: any) =>
    instrumentedGetDocs(q, {
      module: 'bookings',
      operation: 'bookings_get_docs',
      collection: BOOKINGS_COLLECTION,
      getDocsImpl: getDocs,
    })) as BookingQueryAdapter['getDocs'],
  onSnapshot: ((q: any, onNext: any, onError?: any) =>
    instrumentedOnSnapshot(q, onNext, onError, {
      module: 'bookings',
      operation: 'bookings_on_snapshot',
      collection: BOOKINGS_COLLECTION,
      onSnapshotImpl: onSnapshot,
    })) as BookingQueryAdapter['onSnapshot'],
};

async function checkUserDocAccessibleScoped(
  complexId: string,
  userId: string
): Promise<boolean> {
  const cleanComplexId = String(complexId || '').trim();
  const cleanUserId = String(userId || '').trim();
  if (!cleanComplexId || !cleanUserId || isSyntheticClientId(cleanUserId)) {
    return false;
  }

  const cached = getCachedClientById(cleanComplexId, cleanUserId, { allowStale: true });
  if (cached) {
    return isClientAccessibleToComplex(cached, cleanComplexId);
  }

  try {
    const qRef = query(
      collection(db, USERS_COLLECTION),
      where('complexId', '==', cleanComplexId),
      where(documentId(), '==', cleanUserId),
      limit(1)
    );
    const snap = await instrumentedGetDocs(qRef, {
      module: 'clients',
      operation: 'check_user_doc_accessible_scoped',
      collection: USERS_COLLECTION,
      complexId: cleanComplexId,
      getDocsImpl: getDocs,
    });
    if (snap.empty) {
      return false;
    }
    const first = snap.docs[0];
    const raw = { id: first.id, ...first.data() } as ClientRawRecord;
    if (!isClientAccessibleToComplex(raw, cleanComplexId)) {
      return false;
    }
    upsertClientInCache(cleanComplexId, raw, {
      provenance: 'point_lookup',
      forceOverwrite: false,
    });
    return true;
  } catch (err: any) {
    const code = String(err?.code || '').toLowerCase();
    const msg = String(err?.message || '').toLowerCase();
    if (
      code === 'permission-denied' ||
      code.includes('permission-denied') ||
      msg.includes('permission')
    ) {
      return false;
    }
    if (code === 'failed-precondition' || msg.includes('index')) {
      try {
        const res = await fetchClientByIdCore({
          complexId: cleanComplexId,
          clientId: cleanUserId,
          allowHidden: true,
          adapter: firestoreSyncClientQueryAdapter,
        });
        return res.found;
      } catch (fallbackErr: any) {
        const fbCode = String(fallbackErr?.code || '').toLowerCase();
        const fbMsg = String(fallbackErr?.message || '').toLowerCase();
        if (
          fbCode === 'permission-denied' ||
          fbCode.includes('permission-denied') ||
          fbMsg.includes('permission')
        ) {
          return false;
        }
        throw fallbackErr;
      }
    }
    throw err;
  }
}

function getFirestoreSyncBookingMutationAdapter(): BookingMutationAdapter {
  return {
    queryAdapter: firestoreSyncBookingQueryAdapter,
    generateNewBookingId: () => doc(collection(db, BOOKINGS_COLLECTION)).id,
    getCurrentAuthUid: () => auth.currentUser?.uid || null,
    runTransaction: async <T>(
      fn: (tx: {
        getDoc: (collectionName: string, docId: string) => Promise<{ exists: boolean; id: string; data: Record<string, any> | null }>;
        setDoc: (collectionName: string, docId: string, data: Record<string, any>, options?: { merge?: boolean }) => void;
        updateDoc: (collectionName: string, docId: string, patch: Record<string, any>) => void;
        deleteDoc: (collectionName: string, docId: string) => void;
      }) => Promise<T>
    ) => {
      return runTransaction(db, async (t) =>
        fn({
          getDoc: async (colName, docId) => {
            const s = await t.get(doc(db, colName, docId));
            return {
              exists: s.exists(),
              id: s.id,
              data: s.exists() ? (s.data() as Record<string, any>) : null,
            };
          },
          setDoc: (colName, docId, payload, options) => {
            const ref = doc(db, colName, docId);
            if (options?.merge !== undefined) {
              t.set(ref, payload, options);
            } else {
              t.set(ref, payload);
            }
          },
          updateDoc: (colName, docId, patch) => {
            t.update(doc(db, colName, docId), patch);
          },
          deleteDoc: (colName, docId) => {
            t.delete(doc(db, colName, docId));
          },
        })
      );
    },
    fetchDoc: async (colName, docId) => {
      const s = await instrumentedGetDoc(doc(db, colName, docId), {
        module: 'bookings',
        operation: 'mutation_fetch_doc',
        collection: colName,
        getDocImpl: getDoc,
      });
      return {
        exists: s.exists(),
        id: s.id,
        data: s.exists() ? (s.data() as Record<string, any>) : null,
      };
    },
    setDoc: async (colName, docId, payload, options) => {
      const ref = doc(db, colName, docId);
      if (options?.merge !== undefined) {
        await setDoc(ref, payload, options);
      } else {
        await setDoc(ref, payload);
      }
    },
    updateDoc: async (colName, docId, patch) => {
      await updateDoc(doc(db, colName, docId), patch);
    },
    queryWhereLimit: async (colName, filters, limitCount) => {
      const constraints: any[] = filters.map(([field, val]) => where(field, '==', val));
      if (limitCount && limitCount > 0) {
        constraints.push(limit(limitCount));
      }
      const snap = await instrumentedGetDocs(query(collection(db, colName), ...constraints), {
        module: 'bookings',
        operation: 'mutation_query_where_limit',
        collection: colName,
        getDocsImpl: getDocs,
      });
      return snap.docs.map((d) => ({ id: d.id, data: d.data() as Record<string, any> }));
    },
    releaseLockFieldOrRemoveBooking: async (lockKey, bookingId) => {
      const lockRef = doc(db, BOOKING_LOCKS_COLLECTION, lockKey);
      try {
        await updateDoc(lockRef, {
          [`bookings.${bookingId}`]: deleteField(),
          updatedAt: serverTimestamp(),
        });
      } catch (lockErr: any) {
        if (lockErr?.code === 'not-found') return;
        if (lockErr?.code === 'permission-denied' || lockErr?.code === 'unavailable') {
          throw lockErr;
        }
        const lSnap = await instrumentedGetDoc(lockRef, {
          module: 'bookings',
          operation: 'release_lock_fallback_read',
          collection: BOOKING_LOCKS_COLLECTION,
          getDocImpl: getDoc,
        });
        if (lSnap && lSnap.exists()) {
          const bMap = { ...(lSnap.data().bookings || {}) };
          if (bMap[bookingId]) {
            delete bMap[bookingId];
            await setDoc(
              lockRef,
              {
                bookings: bMap,
                updatedAt: serverTimestamp(),
              },
              { merge: true }
            );
          }
        }
      }
    },
    commitDeleteBookingBatches: async ({ dependencyDeletes, bookingId, userDebtUpdate }) => {
      const docRef = doc(db, BOOKINGS_COLLECTION, bookingId);
      const userDebtUpdateRef = userDebtUpdate
        ? doc(db, USERS_COLLECTION, userDebtUpdate.userId)
        : null;
      const finalSlotReservedCount = userDebtUpdateRef ? 2 : 1;
      const maxDepsInFinalBatch = 450 - finalSlotReservedCount;

      if (dependencyDeletes.length <= maxDepsInFinalBatch) {
        const batch = writeBatch(db);
        dependencyDeletes.forEach((item) => batch.delete(doc(db, item.collectionName, item.id)));
        if (userDebtUpdateRef && userDebtUpdate) {
          batch.update(userDebtUpdateRef, {
            debt: userDebtUpdate.nextDebt,
            updatedAt: serverTimestamp(),
          });
        }
        batch.delete(docRef);
        await batch.commit();
      } else {
        const headCount = dependencyDeletes.length - maxDepsInFinalBatch;
        for (let i = 0; i < headCount; i += 450) {
          const chunkBatch = writeBatch(db);
          dependencyDeletes
            .slice(i, Math.min(i + 450, headCount))
            .forEach((item) => chunkBatch.delete(doc(db, item.collectionName, item.id)));
          await chunkBatch.commit();
        }
        const tailBatch = writeBatch(db);
        dependencyDeletes
          .slice(headCount)
          .forEach((item) => tailBatch.delete(doc(db, item.collectionName, item.id)));
        if (userDebtUpdateRef && userDebtUpdate) {
          tailBatch.update(userDebtUpdateRef, {
            debt: userDebtUpdate.nextDebt,
            updatedAt: serverTimestamp(),
          });
        }
        tailBatch.delete(docRef);
        await tailBatch.commit();
      }
    },
    fetchComplexDocData: async (complexId) => {
      const fetched = await fetchComplexDocCore({
        complexId,
        adapter: firestoreSyncCatalogQueryAdapter,
      });
      return fetched.exists ? (fetched.data as Record<string, any>) : null;
    },
    getCachedComplexDoc: (complexId) => subscribeToComplejoDoc.getCached(complexId),
    getCachedFullComplexBookings: (cId) => getCachedFullComplexBookings(cId),
    fetchClientByIdForSync: async ({ complexId, clientId, allowHidden, forceRefresh }) => {
      return fetchClientByIdCore({
        complexId,
        clientId,
        allowHidden,
        forceRefresh,
        adapter: firestoreSyncClientQueryAdapter,
      });
    },
    findClientByPhoneForSync: async ({ complexId, phone, includeHidden }) => {
      return findClientByPhoneCore({
        complexId,
        phone,
        includeHidden,
        adapter: firestoreSyncClientQueryAdapter,
      });
    },
    checkUserDocAccessible: async (complexId, userId) =>
      checkUserDocAccessibleScoped(complexId, userId),
    timestampFromMillis: (ms) => Timestamp.fromMillis(ms),
    serverTimestamp: () => serverTimestamp(),
    arrayUnion: (...els) => arrayUnion(...els),
    arrayRemove: (...els) => arrayRemove(...els),
    cleanDocument: (obj) => cleanFirestoreDocument(obj),
    handlePermissionDeniedWrite: (err, path) => handleFirestoreError(err, FirestoreOpType.WRITE, path),
    onBookingProjectionSync: async ({ complexId, bookingId, beforeBooking, afterBooking }) => {
      await runUsersProjectionSyncWithIntegrityFlag(
        complexId,
        `booking_sync_failed:${bookingId}`,
        () =>
          syncBookingProjectionAndStats({
            complexId,
            bookingId,
            beforeBooking,
            afterBooking,
            adapter: createFirestoreUsersProjectionWriteAdapter(),
          }),
        { allowTransientRetry: true }
      );
    },
    onClientProjectionSync: async ({ complexId, client, previousClient }) => {
      await runUsersProjectionSyncWithIntegrityFlag(
        complexId,
        `booking_client_sync_failed:${String(client?.id || '')}`,
        () =>
          syncClientProjectionAndStats({
            complexId,
            client,
            previousClient,
            adapter: createFirestoreUsersProjectionWriteAdapter(),
          }),
        { allowTransientRetry: true }
      );
    },
  };
}

export async function syncPlayedBookingsProjectionForComplex(
  complexId: string,
  bookings: Array<{ id: string; afterBooking: Record<string, any> }>
): Promise<void> {
  await runUsersProjectionSyncWithIntegrityFlag(
    complexId,
    'played_bookings_batch_sync_failed',
    () =>
      syncPlayedBookingsProjectionBatch({
        complexId,
        bookings,
        adapter: createFirestoreUsersProjectionWriteAdapter(),
      }),
    // Lote secuencial sin cursor por reserva: reintentar repetiría escrituras e invalidaciones en ítems ya confirmados.
    { allowTransientRetry: false }
  );
}

/**
 * Sincroniza las métricas y estado del usuario en Firestore a partir de sus reservas reales
 */
export async function syncUserMetricsWithBookings(
  userId: string | number,
  userPhone?: string,
  complexId?: string,
  preloadedUserData?: any
): Promise<void> {
  return syncUserMetricsWithBookingsWithAdapter(
    userId,
    userPhone,
    complexId,
    preloadedUserData,
    getFirestoreSyncBookingMutationAdapter()
  );
}

export async function getOverlappingCourtIds(complexId: string, targetCourtId: string): Promise<string[]> {
  return getOverlappingCourtIdsWithAdapter(
    complexId,
    targetCourtId,
    getFirestoreSyncBookingMutationAdapter()
  );
}

/**
 * Creates a booking atomically with guaranteed mutual exclusion.
 */
export async function createBookingInFirestore(data: {
  complexId: string;
  complexName?: string;
  courtName: string;
  courtId?: string | number;
  date: string;
  startTime: string;
  endTime: string;
  durationMinutes?: number;
  price: number;
  deposit?: number;
  status?: string;
  paymentStatus?: string;
  userId?: string;
  userName: string;
  userPhone?: string;
  userEmail?: string;
  notes?: string;
  ownerId?: string;
  adminId?: string;
  [key: string]: any;
}): Promise<string> {
  return createBookingWithAdapter(data, getFirestoreSyncBookingMutationAdapter());
}

/**
 * Actualiza una reserva en la colección canónica 'bookings'.
 */
export async function updateBookingInFirestore(
  bookingId: string | number,
  patch: Record<string, any>
): Promise<void> {
  return updateBookingWithAdapter(bookingId, patch, getFirestoreSyncBookingMutationAdapter());
}

/**
 * Elimina DEFINITIVAMENTE una reserva y TODOS sus datos asociados exclusivamente a ella.
 */
export async function permanentlyDeleteBookingInFirestore(
  bookingId: string | number
): Promise<{ success: boolean; deletedUserId?: string | null }> {
  return permanentlyDeleteBookingWithAdapter(bookingId, getFirestoreSyncBookingMutationAdapter());
}

/**
 * Elimina una reserva de la colección canónica 'bookings' y limpia todas sus dependencias.
 */
export async function deleteBookingInFirestore(bookingId: string | number): Promise<void> {
  await permanentlyDeleteBookingInFirestore(bookingId);
}

// =========================================================================
// 2.2.1. Colección Canónica: support_tickets
// =========================================================================

/**
 * Crea un ticket de soporte en la colección canónica /support_tickets
 */
export async function createSupportTicketInFirestore(data: {
  complexId?: string;
  complexName?: string;
  type: string;
  priority: string;
  module: string;
  title: string;
  description: string;
  admin_name: string;
  admin_phone?: string;
  admin_email?: string;
  system_info?: string;
  channel?: string;
}): Promise<SupportTicket> {
  const colRef = collection(db, SUPPORT_TICKETS_COLLECTION);
  const ticketRef = doc(colRef);

  const prefix =
    data.type === 'bug'
      ? 'BUG'
      : data.type === 'feature'
        ? 'MEJ'
        : data.type === 'urgent'
          ? 'URG'
          : 'SUP';
  const randomDigits = Math.floor(100000 + Math.random() * 900000);
  const ticketCode = `#${prefix}-${randomDigits}`;
  const nowIso = new Date().toISOString();

  const ticketData: any = {
    id: ticketRef.id,
    ticket_code: ticketCode,
    complexId: data.complexId || '',
    complexName: data.complexName || 'Complejo Deportivo',
    type: data.type || 'bug',
    priority: data.priority || 'medium',
    module: data.module || 'General',
    title: (data.title || '').trim(),
    description: (data.description || '').trim(),
    admin_name: data.admin_name || 'Administrador',
    admin_phone: data.admin_phone || '',
    admin_email: data.admin_email || '',
    createdByUid: auth.currentUser?.uid || null,
    system_info: data.system_info || '',
    status: 'pending',
    channel: data.channel || 'system',
    created_at: nowIso,
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp(),
  };

  await setDoc(ticketRef, ticketData);
  console.log('[Firestore] Ticket de soporte creado en support_tickets/', ticketRef.id);

  return {
    id: Date.now(),
    ...ticketData,
  };
}

/**
 * Escucha los tickets de soporte del complejo activo en tiempo real
 */
export function subscribeToSupportTickets(
  complexId: string,
  cb: (tickets: SupportTicket[]) => void
): () => void {
  const targetId = String(complexId || '').trim();
  if (!targetId) {
    cb([]);
    return () => {};
  }
  const colRef = collection(db, SUPPORT_TICKETS_COLLECTION);
  const q = query(colRef, where('complexId', '==', targetId));

  return instrumentedOnSnapshot(
    q,
    (snap) => {
      const list: SupportTicket[] = [];
      snap.forEach((d) => {
        const data = d.data();
        list.push({
          id: data.id || d.id,
          ticket_code: data.ticket_code || `#SUP-${d.id.slice(0, 6)}`,
          type: data.type || 'inquiry',
          priority: data.priority || 'medium',
          module: data.module || 'General',
          title: data.title || '',
          description: data.description || '',
          admin_name: data.admin_name || 'Administrador',
          admin_phone: data.admin_phone || '',
          admin_email: data.admin_email || '',
          system_info:
            typeof data.system_info === 'object'
              ? JSON.stringify(data.system_info)
              : data.system_info || '',
          status: data.status || 'pending',
          channel: data.channel || 'system',
          created_at:
            data.created_at ||
            (data.createdAt?.toDate ? data.createdAt.toDate().toISOString() : new Date().toISOString()),
        });
      });

      list.sort((a, b) => getSortTimeMsForComplex(b, targetId) - getSortTimeMsForComplex(a, targetId));
      cb(list);
    },
    (err) => {
      console.warn('[Firestore] Error escuchando support_tickets:', err);
      cb([]);
    },
    {
      module: 'support',
      operation: 'subscribe_support_tickets',
      collection: SUPPORT_TICKETS_COLLECTION,
      complexId: targetId,
      onSnapshotImpl: onSnapshot,
    }
  );
}

/**
 * Actualiza el estado de un ticket de soporte
 */
export async function updateSupportTicketStatusInFirestore(ticketId: string, status: string): Promise<void> {
  const ticketRef = doc(db, SUPPORT_TICKETS_COLLECTION, String(ticketId));
  await updateDoc(ticketRef, {
    status,
    updatedAt: serverTimestamp(),
  });
}

// =========================================================================
// 2.3. Colección Canónica: users (Clientes y jugadores del complejo)
// =========================================================================

const firestoreSyncClientQueryAdapter: ClientQueryAdapter = {
  async queryPage({ complexId, afterDocId, limitCount }) {
    const colRef = collection(db, USERS_COLLECTION);
    const qRef = query(
      colRef,
      where('complexId', '==', complexId),
      orderBy(documentId(), 'asc'),
      ...(afterDocId ? [startAfter(doc(colRef, afterDocId))] : []),
      limit(limitCount)
    );
    const snap = await instrumentedGetDocs(qRef, {
      module: 'clients',
      operation: 'client_query_page',
      collection: USERS_COLLECTION,
      complexId,
      getDocsImpl: getDocs,
    });
    return snap.docs.map((d) => ({ id: d.id, ...d.data() }) as ClientRawRecord);
  },

  async fetchById(clientId) {
    const snap = await instrumentedGetDoc(doc(db, USERS_COLLECTION, clientId), {
      module: 'clients',
      operation: 'client_fetch_by_id',
      collection: USERS_COLLECTION,
      getDocImpl: getDoc,
    });
    if (!snap.exists()) return null;
    return { id: snap.id, ...snap.data() } as ClientRawRecord;
  },

  async queryByPhoneField({ complexId, field, value, limitCount }) {
    const colRef = collection(db, USERS_COLLECTION);
    const qRef = query(
      colRef,
      where('complexId', '==', complexId),
      where(field, '==', value),
      limit(limitCount)
    );
    const snap = await instrumentedGetDocs(qRef, {
      module: 'clients',
      operation: `client_query_by_${field}`,
      collection: USERS_COLLECTION,
      complexId,
      getDocsImpl: getDocs,
    });
    return snap.docs.map((d) => ({ id: d.id, ...d.data() }) as ClientRawRecord);
  },

  async queryByCanonicalIdField({ complexId, field, value, limitCount }) {
    const colRef = collection(db, USERS_COLLECTION);
    const qRef = query(
      colRef,
      where('complexId', '==', complexId),
      where(field, '==', value),
      limit(limitCount)
    );
    const snap = await instrumentedGetDocs(qRef, {
      module: 'clients',
      operation: `client_query_by_${field}`,
      collection: USERS_COLLECTION,
      complexId,
      getDocsImpl: getDocs,
    });
    return snap.docs.map((d) => ({ id: d.id, ...d.data() }) as ClientRawRecord);
  },
};

function getFirestoreSyncClientMutationAdapter(): ClientMutationAdapter {
  return {
    queryAdapter: firestoreSyncClientQueryAdapter,
    generateNewClientId: () => doc(collection(db, USERS_COLLECTION)).id,
    getCurrentAuthUid: () => auth.currentUser?.uid || null,
    fetchComplexTimeZone: (cId) => fetchComplexTimeZoneForSync(cId),
    getNowParts: (tz) => getComplexNowParts(tz),
    updateClientFields: async (clientId, patch) => {
      await updateDoc(doc(db, USERS_COLLECTION, clientId), patch);
    },
    setClientDocument: async (clientId, payload) => {
      await setDoc(doc(db, USERS_COLLECTION, clientId), payload, { merge: true });
    },
    arrayUnion: (...els) => arrayUnion(...els),
    arrayRemove: (...els) => arrayRemove(...els),
    queryCascadeTargets: async ({
      complexId,
      clientIdCandidates,
      phoneCandidates,
      includeBookings,
      includeOperations,
      includeTransactions,
      includeFinancialMovements,
    }) => {
      const runBoundedCollectionQueries = async (
        collectionName: string,
        idFields: string[],
        phoneFields: string[]
      ): Promise<Array<{ id: string; data: Record<string, any> }>> => {
        const queries = [
          ...clientIdCandidates.flatMap((cidVal) =>
            idFields.map((f) =>
              query(
                collection(db, collectionName),
                where('complexId', '==', complexId),
                where(f, '==', cidVal),
                limit(200)
              )
            )
          ),
          ...phoneCandidates.flatMap((pVal) =>
            phoneFields.map((f) =>
              query(
                collection(db, collectionName),
                where('complexId', '==', complexId),
                where(f, '==', pVal),
                limit(200)
              )
            )
          ),
        ];
        if (queries.length === 0) return [];

        const byId = new Map<string, Record<string, any>>();
        const snaps = await Promise.all(
          queries.map((qRef) =>
            instrumentedGetDocs(qRef, {
              module: 'clients',
              operation: 'query_cascade_targets',
              collection: collectionName,
              complexId,
              getDocsImpl: getDocs,
            })
          )
        );
        let saturated = false;
        for (const s of snaps) {
          if (s.docs.length >= 200) saturated = true;
          s.docs.forEach((d) => {
            if (!byId.has(d.id)) {
              byId.set(d.id, d.data());
            }
          });
        }
        if (saturated) {
          const paginated = await paginateComplexCollectionByDocId({
            collectionName,
            complexId,
            pageSize: 200,
          });
          paginated.entries.forEach((entry) => {
            if (!byId.has(entry.id)) {
              byId.set(entry.id, entry.data);
            }
          });
        }
        return Array.from(byId.entries()).map(([id, data]) => ({ id, data }));
      };

      const [bookings, operations, transactions, financialMovements] = await Promise.all([
        includeBookings
          ? runBoundedCollectionQueries(BOOKINGS_COLLECTION, ['userId', 'host_id'], ['userPhone', 'clientPhone'])
          : Promise.resolve([]),
        includeOperations
          ? runBoundedCollectionQueries(OPERATIONS_COLLECTION, ['userId', 'clientId'], ['userPhone', 'clientPhone'])
          : Promise.resolve([]),
        includeTransactions
          ? runBoundedCollectionQueries(TRANSACTIONS_COLLECTION, ['userId'], ['userPhone', 'clientPhone'])
          : Promise.resolve([]),
        includeFinancialMovements
          ? runBoundedCollectionQueries(FINANCIAL_MOVEMENTS_COLLECTION, ['userId', 'clientId'], ['userPhone', 'clientPhone'])
          : Promise.resolve([]),
      ]);

      return { bookings, operations, transactions, financialMovements };
    },
    commitCascadeBatchChunk: async (writes) => {
      const batch = writeBatch(db);
      for (const item of writes) {
        const colName =
          item.kind === 'booking'
            ? BOOKINGS_COLLECTION
            : item.kind === 'operation'
              ? OPERATIONS_COLLECTION
              : item.kind === 'transaction'
                ? TRANSACTIONS_COLLECTION
                : FINANCIAL_MOVEMENTS_COLLECTION;
        batch.update(doc(db, colName, item.id), item.patch);
      }
      await batch.commit();
    },
    onClientSynced: async ({ complexId, client, previousClient }) => {
      await runUsersProjectionSyncWithIntegrityFlag(
        complexId,
        `client_sync_failed:${String(client?.id || '')}`,
        () =>
          syncClientProjectionAndStats({
            complexId,
            client,
            previousClient,
            adapter: createFirestoreUsersProjectionWriteAdapter(),
          }),
        { allowTransientRetry: true }
      );
    },
  };
}

export async function fetchClientById(
  options: Omit<FetchClientByIdOptions, 'adapter'> & { adapter?: ClientQueryAdapter }
): Promise<FetchClientByIdResult> {
  return fetchClientByIdCore({
    ...options,
    adapter: options.adapter ?? firestoreSyncClientQueryAdapter,
  });
}

export async function findClientByPhone(
  options: Omit<FindClientByPhoneOptions, 'adapter'> & { adapter?: ClientQueryAdapter }
): Promise<FindClientByPhoneResult> {
  return findClientByPhoneCore({
    ...options,
    adapter: options.adapter ?? firestoreSyncClientQueryAdapter,
  });
}

export async function fetchClientsPage(
  params: Omit<FetchClientsPageParams, 'adapter'> & { adapter?: ClientQueryAdapter }
): Promise<FetchClientsPageResult> {
  return fetchClientsPageCore({
    ...params,
    adapter: params.adapter ?? firestoreSyncClientQueryAdapter,
  });
}

export async function fetchFullComplexClients(
  params: Omit<FetchFullComplexClientsParams, 'adapter'> & { adapter?: ClientQueryAdapter }
): Promise<FetchFullComplexClientsResult> {
  return fetchFullComplexClientsCore({
    ...params,
    adapter: params.adapter ?? firestoreSyncClientQueryAdapter,
  });
}

export function getHiddenClientsForComplex(complexId?: string | null): User[] {
  return getHiddenClientsForComplexFromCache(complexId);
}

function buildUserReactivationPatch(
  uData: Record<string, any> | undefined,
  targetComplexId: string
): Record<string, any> | null {
  return buildClientReactivationPatchCore(uData, targetComplexId, {
    arrayUnion: (...els) => arrayUnion(...els),
    arrayRemove: (...els) => arrayRemove(...els),
  });
}

export async function persistClientRegistration(
  complexId: string,
  clientInput: Partial<User> & Record<string, any>
): Promise<string> {
  return persistClientRegistrationWithAdapter(
    complexId,
    clientInput,
    getFirestoreSyncClientMutationAdapter()
  );
}

/**
 * Guarda o actualiza un cliente en la colección canónica 'users'
 */
export async function saveClientInFirestore(
  complexId: string,
  client: Partial<User>
): Promise<string> {
  return saveClientWithAdapter(
    complexId,
    client,
    getFirestoreSyncClientMutationAdapter()
  );
}

/**
 * Formatea un número telefónico para enlace de WhatsApp utilizando el motor internacional de Jogo:
 * - Respeta números internacionales válidos sin prefijos argentinos indiscriminados.
 * - Preserva el prefijo internacional 549 para móviles argentinos válidos (ej: 11 3803 2662 -> 5491138032662).
 * - Rechaza de forma segura números inválidos o incompletos devolviendo ''.
 */
export function formatPhoneForWhatsApp(
  rawPhone?: string | null,
  countryCode?: string | null
): string {
  return resolveWhatsappDigits(rawPhone, { countryCode }) ?? '';
}

/**
 * Elimina/desvincula un cliente de la sede activa de forma NO DESTRUCTIVA.
 */
export async function deleteClientInFirestore(clientId: string | number, complexId?: string): Promise<void> {
  return deleteClientNonDestructiveWithAdapter(clientId, complexId, {
    queryAdapter: firestoreSyncClientQueryAdapter,
    updateClientFields: async (id, patch) => {
      await updateDoc(doc(db, USERS_COLLECTION, id), patch);
    },
    arrayUnion: (...els) => arrayUnion(...els),
    arrayRemove: (...els) => arrayRemove(...els),
    onClientSynced: async ({ complexId, client, previousClient }) => {
      await runUsersProjectionSyncWithIntegrityFlag(
        complexId,
        `client_delete_sync_failed:${String(client?.id || clientId || '')}`,
        () =>
          syncClientProjectionAndStats({
            complexId,
            client,
            previousClient,
            adapter: createFirestoreUsersProjectionWriteAdapter(),
          }),
        { allowTransientRetry: true }
      );
    },
  });
}

// ============================================================================
// DIRECTIVA MAESTRA POS, INVENTARIO Y CATALOGOS DE GASTOS
// ============================================================================

export function subscribeToInventoryCategories(
  complexId: string,
  cb: (categories: string[]) => void
): () => void {
  return firestoreSyncCatalogHub.subscribeToInventoryCategories(complexId, cb);
}

export async function saveInventoryCategories(
  complexId: string,
  categories: string[]
): Promise<void> {
  return saveInventoryCategoriesWithAdapter(
    complexId,
    categories,
    getFirestoreSyncCatalogMutationAdapter()
  );
}

export function clearFirestoreSyncSessionState(): void {
  for (const clearFn of Array.from(registeredSharedSubscriptionClearers)) {
    try {
      clearFn();
    } catch {}
  }
  resetClientsQueryStateForTests();
  resetCatalogsQueryStateForTests();
  clearCatalogSubscriptionsState();
}

registerSessionResetHandler(() => {
  clearFirestoreSyncSessionState();
});

export async function seedDefaultExpenseCategoriesInFirestore(complexId: string): Promise<ProductCategory[]> {
  return seedDefaultExpenseCategoriesWithAdapter(
    complexId,
    getFirestoreSyncCatalogMutationAdapter()
  );
}

export function subscribeToExpenseCategories(
  complexId: string,
  cb: (categories: ProductCategory[]) => void
): () => void {
  return firestoreSyncCatalogHub.subscribeToExpenseCategories(complexId, cb);
}

export async function saveExpenseCategoryInFirestore(
  complexId: string,
  category: { id?: string; name: string; oldName?: string; status?: 'activo' | 'inactivo'; description?: string }
): Promise<string> {
  return saveExpenseCategoryWithAdapter(
    complexId,
    category,
    getFirestoreSyncCatalogMutationAdapter()
  );
}

export async function deleteExpenseCategoryInFirestore(
  categoryId: string,
  complexId: string,
  hardDelete: boolean = true
): Promise<{ deleted: boolean; status: 'deleted' | 'inactivo' }> {
  return deleteExpenseCategoryWithAdapter(
    categoryId,
    complexId,
    hardDelete,
    getFirestoreSyncCatalogMutationAdapter()
  );
}

export async function toggleExpenseCategoryStatus(
  categoryId: string,
  status: 'activo' | 'inactivo',
  complexId?: string
): Promise<void> {
  return toggleExpenseCategoryStatusWithAdapter(
    categoryId,
    status,
    getFirestoreSyncCatalogMutationAdapter(),
    complexId
  );
}

export function subscribeToExpenseItems(
  complexId: string,
  cb: (items: Product[]) => void
): () => void {
  return firestoreSyncCatalogHub.subscribeToExpenseItems(complexId, cb);
}

export async function saveExpenseItemInFirestore(
  complexId: string,
  item: {
    id?: string;
    name: string;
    categoryId: string;
    categoryName?: string;
    price: number;
    status?: 'activo' | 'inactivo';
    isSupplier?: boolean;
  }
): Promise<string> {
  return saveExpenseItemWithAdapter(
    complexId,
    item,
    getFirestoreSyncCatalogMutationAdapter()
  );
}

export async function deleteExpenseItemInFirestore(
  itemId: string,
  complexId: string,
  hardDelete: boolean = true
): Promise<{ deleted: boolean; status: 'deleted' | 'inactivo' }> {
  return deleteExpenseItemWithAdapter(
    itemId,
    complexId,
    hardDelete,
    getFirestoreSyncCatalogMutationAdapter()
  );
}

export async function toggleExpenseItemStatus(
  itemId: string,
  status: 'activo' | 'inactivo',
  complexId?: string
): Promise<void> {
  return toggleExpenseItemStatusWithAdapter(
    itemId,
    status,
    getFirestoreSyncCatalogMutationAdapter(),
    complexId
  );
}

export function subscribeToExpenseEntities(
  complexId: string,
  cb: (entities: ExpenseEntity[]) => void
): () => void {
  return firestoreSyncCatalogHub.subscribeToExpenseEntities(complexId, cb);
}

export async function saveExpenseEntityInFirestore(
  complexId: string,
  entity: SaveExpenseEntityInput
): Promise<ExpenseEntity> {
  return saveExpenseEntityWithAdapter(
    complexId,
    entity,
    getFirestoreSyncCatalogMutationAdapter()
  );
}

export async function toggleExpenseEntityStatus(
  entityId: string,
  currentStatus: 'activo' | 'inactivo',
  complexId?: string
): Promise<'activo' | 'inactivo'> {
  return toggleExpenseEntityStatusWithAdapter(
    entityId,
    currentStatus,
    getFirestoreSyncCatalogMutationAdapter(),
    complexId
  );
}

export async function deleteExpenseEntityInFirestore(
  entityId: string,
  complexId?: string
): Promise<void> {
  return deleteExpenseEntityWithAdapter(
    entityId,
    getFirestoreSyncCatalogMutationAdapter(),
    complexId
  );
}

export async function saveSupplierConceptInFirestore(
  complexId: string,
  supplier: {
    name: string;
    categoryName?: string;
    price?: number;
  }
): Promise<Product> {
  return saveSupplierConceptWithAdapter(
    complexId,
    supplier,
    getFirestoreSyncCatalogMutationAdapter()
  );
}

export function subscribeToProducts(
  complexId: string,
  cb: (products: Product[]) => void
): () => void {
  return firestoreSyncCatalogHub.subscribeToProducts(complexId, cb);
}

export async function saveProductInFirestore(
  complexId: string,
  product: Partial<Product>
): Promise<string> {
  return saveProductWithAdapter(
    complexId,
    product,
    getFirestoreSyncCatalogMutationAdapter()
  );
}

export const DEFAULT_PRODUCT_MOVEMENTS_PAGE_SIZE = 20;

export interface ProductMovementsSubscriptionMeta {
  hasMore: boolean;
  lastCursor: any | null;
  docsRead: number;
}

export interface SubscribeProductMovementsOptions {
  pageSize?: number;
  onMeta?: (meta: ProductMovementsSubscriptionMeta) => void;
  onError?: (error: unknown) => void;
}

export interface FetchProductMovementsPageParams {
  complexId: string;
  productId: string;
  cursor: any;
  pageSize?: number;
}

export interface FetchProductMovementsPageResult {
  movements: InventoryMovement[];
  lastCursor: any | null;
  hasMore: boolean;
  docsRead: number;
}

function normalizeProductMovementsPageSize(pageSize?: number): number {
  if (typeof pageSize !== 'number' || !Number.isFinite(pageSize) || pageSize <= 0) {
    return DEFAULT_PRODUCT_MOVEMENTS_PAGE_SIZE;
  }
  return Math.min(Math.floor(pageSize), DEFAULT_PRODUCT_MOVEMENTS_PAGE_SIZE);
}

function extractSnapshotDocs(snap: any): any[] {
  if (Array.isArray(snap?.docs)) return snap.docs;
  const collected: any[] = [];
  if (typeof snap?.forEach === 'function') {
    snap.forEach((d: any) => collected.push(d));
  }
  return collected;
}

function mapInventoryMovementDoc(
  docSnap: any,
  cleanComplexId: string,
  cleanProductId: string
): InventoryMovement | null {
  if (!docSnap || typeof docSnap.data !== 'function') return null;
  const data = docSnap.data();
  if (!data || typeof data !== 'object') return null;
  const docComplexId = String(data.complexId ?? '').trim();
  const docProductId = String(data.productId ?? '').trim();
  if (docComplexId && docComplexId !== cleanComplexId) return null;
  if (docProductId && docProductId !== cleanProductId) return null;
  return {
    id: docSnap.id,
    productId: docProductId || cleanProductId,
    complexId: docComplexId || cleanComplexId,
    type: data.type || 'adjustment',
    typeLabel: data.typeLabel || 'Ajuste manual',
    quantity: Number(data.quantity || 0),
    resultingStock: Number(data.resultingStock || 0),
    date: data.date || '',
    time: data.time || '',
    actorName: data.actorName || 'Administrador',
    notes: data.notes || '',
    operationId: data.operationId,
    // No se inventan fechas para documentos legacy sin createdAt
    createdAt: data.createdAt,
  };
}

function getMovementSortTimestampMs(mov: InventoryMovement, complexTz: string): number {
  const source = mov.createdAt || (mov.date ? `${mov.date} ${mov.time || '00:00'}` : null);
  return parseTemporalValue(source, complexTz).utcMs ?? 0;
}

export function sortProductMovementsDesc(
  movements: InventoryMovement[],
  complexId: string
): InventoryMovement[] {
  const complexTz = resolveComplexTimeZoneForSync(String(complexId || '').trim());
  return [...movements].sort((a, b) => {
    const diff = getMovementSortTimestampMs(b, complexTz) - getMovementSortTimestampMs(a, complexTz);
    if (diff !== 0) return diff;
    return String(b.id || '').localeCompare(String(a.id || ''));
  });
}

/**
 * Combina los movimientos del listener en tiempo real con las páginas anteriores
 * cargadas bajo demanda:
 * - Aísla estrictamente por complexId y productId.
 * - Deduplica por id dando prioridad al snapshot en tiempo real (liveMovements).
 * - Conserva el orden cronológico descendente sin inventar fechas legacy.
 */
export function mergeProductMovements(params: {
  complexId: string;
  productId: string;
  liveMovements: InventoryMovement[];
  olderMovements: InventoryMovement[];
}): InventoryMovement[] {
  const cleanComplexId = String(params?.complexId || '').trim();
  const cleanProductId = String(params?.productId || '').trim();
  if (!cleanComplexId || !cleanProductId) return [];

  const byId = new Map<string, InventoryMovement>();

  const ingest = (list: InventoryMovement[]) => {
    for (const mov of list || []) {
      if (!mov || !mov.id) continue;
      if (String(mov.complexId || '').trim() !== cleanComplexId) continue;
      if (String(mov.productId || '').trim() !== cleanProductId) continue;
      byId.set(String(mov.id), mov);
    }
  };

  // Primero páginas anteriores, luego liveMovements para que el dato más reciente prevalezca.
  ingest(params.olderMovements);
  ingest(params.liveMovements);

  return sortProductMovementsDesc(Array.from(byId.values()), cleanComplexId);
}

/**
 * Detecta documentos que salieron de la ventana viva de `windowSize` porque entraron
 * movimientos más nuevos (empujándolos por debajo del límite inferior de la ventana),
 * sin retener documentos eliminados dentro de la ventana vigente.
 */
export function collectEvictedLiveTail(params: {
  complexId: string;
  previousLive: InventoryMovement[];
  nextLive: InventoryMovement[];
  windowSize?: number;
}): InventoryMovement[] {
  const windowSize = normalizeProductMovementsPageSize(params?.windowSize);
  const previousLive = params?.previousLive || [];
  const nextLive = params?.nextLive || [];
  if (!previousLive.length || nextLive.length < windowSize) return [];

  const cleanComplexId = String(params?.complexId || '').trim();
  const complexTz = resolveComplexTimeZoneForSync(cleanComplexId);
  const nextIds = new Set(nextLive.map((m) => String(m?.id || '')));
  const nextSorted = sortProductMovementsDesc(nextLive, cleanComplexId);
  const oldestNext = nextSorted[nextSorted.length - 1];
  if (!oldestNext) return [];

  const oldestNextMs = getMovementSortTimestampMs(oldestNext, complexTz);
  const oldestNextId = String(oldestNext.id || '');

  return previousLive.filter((item) => {
    const id = String(item?.id || '');
    if (!id || nextIds.has(id)) return false;
    const itemMs = getMovementSortTimestampMs(item, complexTz);
    if (itemMs < oldestNextMs) return true;
    if (itemMs === oldestNextMs && id.localeCompare(oldestNextId) < 0) return true;
    return false;
  });
}

/**
 * Escucha los movimientos más recientes de un producto dentro de un complejo
 * (orderBy createdAt desc + limit(20)), conservando actualizaciones en tiempo real.
 *
 * NOTA LEGACY: Firestore excluye documentos sin el campo `createdAt` al ordenar
 * por `createdAt`. Los 7 escritores actuales siempre escriben `createdAt: serverTimestamp()`,
 * pero eventuales documentos históricos previos sin ese campo requieren backfill o un
 * índice/consulta secundaria explícita sobre `date` (sin inventar fechas).
 */
export function subscribeToProductMovements(
  complexId: string,
  productId: string,
  cb: (movements: InventoryMovement[]) => void,
  options?: SubscribeProductMovementsOptions
): () => void {
  const cleanComplexId = String(complexId || '').trim();
  const cleanProductId = String(productId || '').trim();
  if (!cleanComplexId || !cleanProductId) {
    cb([]);
    options?.onMeta?.({ hasMore: false, lastCursor: null, docsRead: 0 });
    return () => {};
  }

  const pageSize = normalizeProductMovementsPageSize(options?.pageSize);
  const colRef = collection(db, INVENTORY_MOVEMENTS_COLLECTION);
  const q = query(
    colRef,
    where('complexId', '==', cleanComplexId),
    where('productId', '==', cleanProductId),
    orderBy('createdAt', 'desc'),
    limit(pageSize)
  );

  return instrumentedOnSnapshot(
    q,
    (snap) => {
      const rawDocs = extractSnapshotDocs(snap);
      const list: InventoryMovement[] = [];
      for (const d of rawDocs) {
        const mapped = mapInventoryMovementDoc(d, cleanComplexId, cleanProductId);
        if (mapped) list.push(mapped);
      }

      const sorted = sortProductMovementsDesc(list, cleanComplexId);
      cb(sorted);
      options?.onMeta?.({
        hasMore: rawDocs.length >= pageSize,
        lastCursor: rawDocs.length > 0 ? rawDocs[rawDocs.length - 1] : null,
        docsRead: rawDocs.length,
      });
    },
    (err) => {
      console.warn('[Firestore] Error escuchando movimientos:', err);
      cb([]);
      options?.onMeta?.({ hasMore: false, lastCursor: null, docsRead: 0 });
      options?.onError?.(err);
    },
    {
      module: 'catalogs',
      operation: 'subscribe_product_movements',
      collection: INVENTORY_MOVEMENTS_COLLECTION,
      complexId: cleanComplexId,
      onSnapshotImpl: onSnapshot,
    }
  );
}

/**
 * Carga bajo demanda una página anterior de movimientos de inventario de un producto
 * usando `startAfter(cursor)` + `orderBy('createdAt', 'desc')` + `limit(20)`.
 * Nunca ejecuta lecturas sin cursor ni sin alcance estricto de complejo y producto.
 */
export async function fetchProductMovementsPage(
  params: FetchProductMovementsPageParams
): Promise<FetchProductMovementsPageResult> {
  const cleanComplexId = String(params?.complexId || '').trim();
  const cleanProductId = String(params?.productId || '').trim();
  if (!cleanComplexId || !cleanProductId || !params?.cursor) {
    return {
      movements: [],
      lastCursor: null,
      hasMore: false,
      docsRead: 0,
    };
  }

  const pageSize = normalizeProductMovementsPageSize(params?.pageSize);
  const colRef = collection(db, INVENTORY_MOVEMENTS_COLLECTION);
  const q = query(
    colRef,
    where('complexId', '==', cleanComplexId),
    where('productId', '==', cleanProductId),
    orderBy('createdAt', 'desc'),
    startAfter(params.cursor),
    limit(pageSize)
  );

  const snap = await instrumentedGetDocs(q, {
    module: 'catalogs',
    operation: 'fetch_product_movements_page',
    collection: INVENTORY_MOVEMENTS_COLLECTION,
    complexId: cleanComplexId,
    getDocsImpl: getDocs,
  });

  const rawDocs = extractSnapshotDocs(snap);
  const list: InventoryMovement[] = [];
  for (const d of rawDocs) {
    const mapped = mapInventoryMovementDoc(d, cleanComplexId, cleanProductId);
    if (mapped) list.push(mapped);
  }

  return {
    movements: sortProductMovementsDesc(list, cleanComplexId),
    lastCursor: rawDocs.length > 0 ? rawDocs[rawDocs.length - 1] : null,
    hasMore: rawDocs.length >= pageSize,
    docsRead: rawDocs.length,
  };
}

export async function adjustProductStockInFirestore(params: {
  complexId: string;
  productId: string;
  delta: number;
  type: 'restock' | 'adjustment' | string;
  typeLabel: string;
  notes?: string;
  actorName?: string;
}): Promise<number> {
  return adjustProductStockWithAdapter(params, getFirestoreSyncCatalogMutationAdapter());
}

export async function deleteProductInFirestore(
  productId: string,
  complexId: string
): Promise<void> {
  return deleteProductWithAdapter(
    productId,
    complexId,
    getFirestoreSyncCatalogMutationAdapter()
  );
}

// =========================================================================
// 3. FACHADA FINANCIERA UNIFICADA (Delegada en src/lib/financeQueries/)
// =========================================================================

// Nota arquitectónica (Bloque 4):
// Las antiguas suscripciones globales `subscribeToOperations`, `subscribeToFinancialMovements`,
// `subscribeToTransactions` y sus `getCached*ForComplex` fueron retiradas definitivamente.
// Toda lectura financiera acotada o puntual vive en `src/lib/financeQueries/`.

const firestoreSyncFinanceQueryAdapter: FinanceQueryAdapter = {
  db,
  collection: collection as FinanceQueryAdapter['collection'],
  doc: doc as FinanceQueryAdapter['doc'],
  query: query as FinanceQueryAdapter['query'],
  where: where as FinanceQueryAdapter['where'],
  orderBy: orderBy as FinanceQueryAdapter['orderBy'],
  limit: limit as FinanceQueryAdapter['limit'],
  startAfter: startAfter as FinanceQueryAdapter['startAfter'],
  getDoc: ((ref: any) =>
    instrumentedGetDoc(ref, {
      module: 'finance',
      operation: 'finance_get_doc',
      collection: OPERATIONS_COLLECTION_NAME,
      getDocImpl: getDoc,
    })) as FinanceQueryAdapter['getDoc'],
  getDocs: ((q: any) =>
    instrumentedGetDocs(q, {
      module: 'finance',
      operation: 'finance_get_docs',
      collection: OPERATIONS_COLLECTION_NAME,
      getDocsImpl: getDocs,
    })) as FinanceQueryAdapter['getDocs'],
  onSnapshot: ((q: any, onNext: any, onError?: any) =>
    instrumentedOnSnapshot(q, onNext, onError, {
      module: 'finance',
      operation: 'finance_on_snapshot',
      collection: OPERATIONS_COLLECTION_NAME,
      onSnapshotImpl: onSnapshot,
    })) as FinanceQueryAdapter['onSnapshot'],
  timestampFromMillis: (ms: number) => Timestamp.fromMillis(ms),
};

function getFirestoreSyncFinanceMutationAdapter(): FinanceMutationAdapter {
  return {
    runTransaction: async <T>(
      fn: (tx: {
        getDoc: (collectionName: string, docId: string) => Promise<{ exists: boolean; id: string; data: Record<string, any> | null }>;
        setDoc: (collectionName: string, docId: string, data: Record<string, any>, options?: { merge?: boolean }) => void;
        setNewDoc: (collectionName: string, data: Record<string, any>) => string;
        updateDoc: (collectionName: string, docId: string, patch: Record<string, any>) => void;
        deleteDoc: (collectionName: string, docId: string) => void;
      }) => Promise<T>
    ) => {
      return runTransaction(db, async (t) =>
        fn({
          getDoc: async (colName, docId) => {
            const s = await t.get(doc(db, colName, docId));
            return {
              exists: s.exists(),
              id: s.id,
              data: s.exists() ? (s.data() as Record<string, any>) : null,
            };
          },
          setDoc: (colName, docId, payload, options) => {
            const ref = doc(db, colName, docId);
            if (options?.merge !== undefined) {
              t.set(ref, payload, options);
            } else {
              t.set(ref, payload);
            }
          },
          setNewDoc: (colName, payload) => {
            const ref = doc(collection(db, colName));
            t.set(ref, payload);
            return ref.id;
          },
          updateDoc: (colName, docId, patch) => {
            t.update(doc(db, colName, docId), patch);
          },
          deleteDoc: (colName, docId) => {
            t.delete(doc(db, colName, docId));
          },
        })
      );
    },
    fetchDoc: async (colName, docId) => {
      const s = await instrumentedGetDoc(doc(db, colName, docId), {
        module: 'finance',
        operation: 'mutation_fetch_doc',
        collection: colName,
        getDocImpl: getDoc,
      });
      return {
        exists: s.exists(),
        id: s.id,
        data: s.exists() ? (s.data() as Record<string, any>) : null,
      };
    },
    setDoc: async (colName, docId, payload, options) => {
      const ref = doc(db, colName, docId);
      if (options?.merge !== undefined) {
        await setDoc(ref, payload, options);
      } else {
        await setDoc(ref, payload);
      }
    },
    updateDoc: async (colName, docId, patch) => {
      await updateDoc(doc(db, colName, docId), patch);
    },
    deleteDoc: async (colName, docId) => {
      await deleteDoc(doc(db, colName, docId));
    },
    queryWhere: async (colName, filters, limitCount) => {
      const constraints: any[] = filters.map(([field, val]) => where(field, '==', val));
      if (limitCount && limitCount > 0) {
        constraints.push(limit(limitCount));
      }
      const snap = await instrumentedGetDocs(query(collection(db, colName), ...constraints), {
        module: 'finance',
        operation: 'mutation_query_where',
        collection: colName,
        getDocsImpl: getDocs,
      });
      return snap.docs.map((d) => ({ id: d.id, data: d.data() as Record<string, any> }));
    },
    deleteDocsBatch: async (items) => {
      for (let i = 0; i < items.length; i += 450) {
        const chunk = items.slice(i, i + 450);
        const batch = writeBatch(db);
        chunk.forEach((item) => batch.delete(doc(db, item.collectionName, item.id)));
        await batch.commit();
      }
    },
    serverTimestamp: () => serverTimestamp(),
    increment: (n) => increment(n),
    arrayUnion: (...els) => arrayUnion(...els),
    arrayRemove: (...els) => arrayRemove(...els),
    cleanDocument: (obj) => cleanFirestoreDocument(obj),
    getCurrentAuthUid: () => auth.currentUser?.uid || null,
    fetchComplexTimeZone: (cId) => fetchComplexTimeZoneForSync(cId),
    getCachedComplexData: (cId) => subscribeToComplejoDoc.getCached(cId)?.data ?? null,
    checkUserDocAccessible: async (complexId, userId) =>
      checkUserDocAccessibleScoped(complexId, userId),
    permanentlyDeleteBooking: (bookingId) => permanentlyDeleteBookingInFirestore(bookingId),
    handlePermissionDeniedWrite: (err, path) => handleFirestoreError(err, FirestoreOpType.WRITE, path),
    onBookingProjectionSync: async ({ complexId, bookingId, beforeBooking, afterBooking }) => {
      await runUsersProjectionSyncWithIntegrityFlag(
        complexId,
        `finance_booking_sync_failed:${bookingId}`,
        () =>
          syncBookingProjectionAndStats({
            complexId,
            bookingId,
            beforeBooking,
            afterBooking,
            adapter: createFirestoreUsersProjectionWriteAdapter(),
          }),
        { allowTransientRetry: true }
      );
    },
    syncUserMetricsWithBookings: async ({ userId, userPhone, complexId, preloadedUserData }) => {
      await syncUserMetricsWithBookingsWithAdapter(
        userId || '',
        userPhone,
        complexId,
        preloadedUserData,
        getFirestoreSyncBookingMutationAdapter(),
        { rethrowOnError: true }
      );
    },
  };
}

export async function executeExpenseOperation(params: {
  complexId: string;
  category: string;
  categoryId?: string;
  concept: string;
  conceptId?: string;
  supplierId?: string;
  supplierName?: string;
  entityId?: string | null;
  entityName?: string | null;
  entityType?: string | null;
  amount: number;
  payments: Array<{
    amount: number;
    paymentMethod: FinancialPaymentMethod;
    notes?: string;
  }>;
  operatorId: string;
  notes?: string;
  idempotencyKey?: string;
}): Promise<{
  success: boolean;
  operationId: string;
  ticketCode: string;
  totalExpense: number;
  totalPaid: number;
  amountPending: number;
  paymentStatus: OperationPaymentStatus;
}> {
  return executeExpenseOperationWithAdapter(params, getFirestoreSyncFinanceMutationAdapter());
}

export async function registerMerchandisePurchaseInFirestore(params: {
  complexId: string;
  productId: string;
  quantity: number;
  unitCost: number;
  purchasePlace: string;
  supplierId?: string;
  expenseCategoryId?: string;
  expenseCategoryName?: string;
  expenseConceptId?: string;
  expenseConceptName?: string;
  entityId?: string | null;
  entityName?: string | null;
  entityType?: string | null;
  payments: Array<{
    amount: number;
    paymentMethod: FinancialPaymentMethod;
    idempotencyKey?: string;
    notes?: string;
  }>;
  operatorId: string;
  notes?: string;
  idempotencyKey?: string;
}): Promise<{
  success: boolean;
  operationId: string;
  ticketCode: string;
  newStock: number;
  batches: any[];
}> {
  return registerMerchandisePurchaseWithAdapter(params, getFirestoreSyncFinanceMutationAdapter());
}

export async function createOperationWithInitialPayment(
  params: CreateOperationParams
): Promise<OperationResult> {
  return createOperationWithInitialPaymentWithAdapter(
    params,
    getFirestoreSyncFinanceMutationAdapter()
  );
}

export async function executePOSSale(sale: {
  complexId: string;
  items: TransactionItem[];
  payments: TransactionPayment[];
  total: number;
  userId?: string | null;
  clientId?: string | null;
  userName?: string;
  clientName?: string;
  userPhone?: string;
  clientPhone?: string;
  notes?: string;
  idempotencyKey?: string;
}): Promise<string> {
  return executePOSSaleWithAdapter(sale, getFirestoreSyncFinanceMutationAdapter());
}

export async function settleFiadoTransaction(params: {
  transactionId: string;
  fiadoAmount: number;
  newMethod: 'efectivo' | 'transferencia' | 'tarjeta';
  userId?: string;
}): Promise<void> {
  return settleFiadoTransactionWithAdapter(params, getFirestoreSyncFinanceMutationAdapter());
}

export async function registerOperationPayment(
  params: RegisterOperationPaymentParams
): Promise<PaymentRegistrationResult> {
  return registerOperationPaymentWithAdapter(params, getFirestoreSyncFinanceMutationAdapter());
}

export async function registerHistoricalDebtPayment(
  params: RegisterHistoricalDebtPaymentParams
): Promise<HistoricalDebtPaymentResult> {
  return registerHistoricalDebtPaymentWithAdapter(
    params,
    getFirestoreSyncFinanceMutationAdapter()
  );
}

export async function executeManualFinanceTransaction(params: {
  complexId: string;
  type: 'income' | 'expense';
  amount: number;
  category: string;
  concept: string;
  description?: string;
  paymentMethod: string;
  operatorId?: string;
  idempotencyKey?: string;
}): Promise<{
  success: boolean;
  operationId: string;
  movementId: string;
  ticketCode: string;
}> {
  return executeManualFinanceTransactionWithAdapter(
    params,
    getFirestoreSyncFinanceMutationAdapter()
  );
}

export async function cancelOperationWithSettlement(
  params: CancelOperationParams
): Promise<{
  success: boolean;
  paymentStatus: OperationPaymentStatus;
  refundMovementId?: string;
  alreadyProcessed?: boolean;
  projectionSyncWarning?: string;
}> {
  return cancelOperationWithSettlementWithAdapter(
    params,
    getFirestoreSyncFinanceMutationAdapter()
  );
}

export async function permanentlyDeleteFinancialRecordInFirestore(params: {
  complexId: string;
  operationId?: string | null;
  movementId?: string | null;
  bookingId?: string | null;
  isLegacyTransaction?: boolean;
}): Promise<{ success: boolean }> {
  return permanentlyDeleteFinancialRecordWithAdapter(
    params,
    getFirestoreSyncFinanceMutationAdapter()
  );
}

/**
 * Obtiene una operación por su ID reutilizando sharedEntityStore cuando está disponible.
 */
export async function getOperationById(
  operationId: string,
  complexId?: string
): Promise<OperationDocument | null> {
  const res = await resolveOperationById(operationId, {
    complexId,
    adapter: firestoreSyncFinanceQueryAdapter,
  });
  return res as OperationDocument | null;
}

export async function registerOperationPaymentsBatch(params: {
  complexId: string;
  operationId: string;
  operatorId: string;
  payments: Array<{
    amount: number;
    paymentMethod: FinancialPaymentMethod;
    idempotencyKey: string;
    notes?: string;
  }>;
  notes?: string;
  idempotencyKey?: string;
}): Promise<PaymentRegistrationResult> {
  return registerOperationPaymentsBatchWithAdapter(
    params,
    getFirestoreSyncFinanceMutationAdapter()
  );
}

export async function settleLegacyOrVirtualDebt(params: {
  complexId: string;
  operationId: string;
  operatorId: string;
  payments: Array<{
    amount: number;
    paymentMethod: FinancialPaymentMethod;
    idempotencyKey: string;
    notes?: string;
  }>;
  ticketCode?: string;
  userName?: string;
  userId?: string | null;
  bookingId?: string | null;
  totalPending: number;
  notes?: string;
  isExpense?: boolean;
}): Promise<void> {
  return settleLegacyOrVirtualDebtWithAdapter(
    params,
    getFirestoreSyncFinanceMutationAdapter()
  );
}

export async function registerBookingPaymentInFirestore(params: {
  bookingId: string | number;
  complexId: string;
  amount: number;
  paymentMethod?: FinancialPaymentMethod;
  payments?: Array<{
    amount: number;
    paymentMethod: FinancialPaymentMethod | string;
    notes?: string;
  }>;
  playerUpdate?: {
    id?: string;
    userId?: string;
    name: string;
    phone?: string;
    isHost?: boolean;
    amount: number;
  } | null;
  operatorId?: string;
  idempotencyKey?: string;
  notes?: string;
}): Promise<{ success: boolean; movementId: string }> {
  return registerBookingPaymentWithAdapter(params, getFirestoreSyncBookingMutationAdapter());
}

export async function cancelBookingWithPolicy(
  params: CancelBookingWithPolicyParams
): Promise<{
  success: boolean;
  refundAmount: number;
  retainedAmount: number;
  finalPaymentStatus: string;
  refundMovementId?: string;
  alreadyProcessed?: boolean;
}> {
  return cancelBookingWithPolicyWithAdapter(params, getFirestoreSyncBookingMutationAdapter());
}
