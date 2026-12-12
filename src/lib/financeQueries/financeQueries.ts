import {
  Timestamp,
  collection,
  doc,
  getDoc,
  getDocs,
  limit,
  onSnapshot,
  orderBy,
  query,
  startAfter,
  where,
} from 'firebase/firestore';
import {
  instrumentedGetDoc,
  instrumentedGetDocs,
  instrumentedOnSnapshot,
  sharedEntityStore,
  sharedInFlightCoordinator,
  sharedQueryPageStore,
} from '../../shared/data';
import { addDaysToYmd, parseTemporalValue } from '../../shared/temporal';
import {
  BOOKINGS_COLLECTION_NAME,
  defaultBookingQueryAdapter,
  fetchBookingById,
  fetchBookingsInDateRange,
  type BookingQueryAdapter,
} from '../bookings';
import { db } from '../firebase';
import {
  DEFAULT_FINANCE_CACHE_TTL_MS,
  FINANCE_QUERY_NAMESPACES,
  findCachedOperationById,
  getCachedFinanceWindowSlicesCoveringRange,
  getCachedPendingDebts,
  getFinanceCacheEpoch,
  listCachedFinanceEntities,
  storeRetainedFinanceWindow,
  storeRetainedPendingDebts,
  type FinanceWindowSlicesCacheLookupResult,
} from './financeQueryCache';
import {
  FinanceQueryError,
  type BufferedHistoryEntry,
  type FetchFinanceHistoryPageParams,
  type FetchFinanceHistoryPageResult,
  type FetchFinancePendingDebtsOptions,
  type FetchFinancePendingDebtsResult,
  type FetchFinanceWindowParams,
  type FetchFinanceWindowResult,
  type FinanceHistoryCursor,
  type FinancePointLookupOptions,
  type FinanceQueryAdapter,
  type FinanceQueryCollection,
  type FinanceQueryOperation,
  type FinanceRawRecord,
} from './financeQueryTypes';
import {
  assertValidFinanceComplexId,
  assertValidFinanceDocId,
  assertValidFinanceHistoryCursor,
  assertValidFinancePageSize,
  assertValidFinanceTimeWindow,
  toFinanceQueryError,
} from './financeQueryValidation';

export const OPERATIONS_COLLECTION_NAME = 'operations';
export const FINANCIAL_MOVEMENTS_COLLECTION_NAME = 'financial_movements';
export const TRANSACTIONS_COLLECTION_NAME = 'transactions';

const PADDING_WINDOW_MS = 24 * 60 * 60 * 1000;

export const defaultFinanceQueryAdapter: FinanceQueryAdapter = {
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
    })) as FinanceQueryAdapter['getDoc'],
  getDocs: ((q: any) =>
    instrumentedGetDocs(q, {
      module: 'finance',
      operation: 'finance_get_docs',
      collection: OPERATIONS_COLLECTION_NAME,
    })) as FinanceQueryAdapter['getDocs'],
  onSnapshot: ((q: any, onNext: any, onError?: any) =>
    instrumentedOnSnapshot(q, onNext, onError, {
      module: 'finance',
      operation: 'finance_on_snapshot',
      collection: OPERATIONS_COLLECTION_NAME,
    })) as FinanceQueryAdapter['onSnapshot'],
  timestampFromMillis: (ms: number) => Timestamp.fromMillis(ms),
};

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw Object.assign(new Error('Consulta financiera cancelada.'), { name: 'AbortError' });
  }
}

function extractScopedRawRecords(
  docs: ReadonlyArray<{ id: string; data: () => Record<string, any> | undefined }>,
  complexId: string
): FinanceRawRecord[] {
  const seen = new Set<string>();
  const out: FinanceRawRecord[] = [];
  for (const snap of docs) {
    if (!snap?.id || seen.has(snap.id)) continue;
    const raw = typeof snap.data === 'function' ? snap.data() : undefined;
    if (!raw || typeof raw !== 'object') continue;
    const docComplexId = String(raw.complexId ?? '').trim();
    if (docComplexId !== complexId) continue;
    seen.add(snap.id);
    out.push({ id: snap.id, ...raw });
  }
  return out;
}

function mergeDeduplicatedRecords(
  ...groups: ReadonlyArray<ReadonlyArray<FinanceRawRecord>>
): FinanceRawRecord[] {
  const byId = new Map<string, FinanceRawRecord>();
  for (const group of groups) {
    for (const rec of group) {
      if (!rec?.id) continue;
      byId.set(String(rec.id), rec);
    }
  }
  return Array.from(byId.values());
}

/**
 * Ejecuta dos consultas acotadas complementarias por el campo de fecha:
 * - Límites Firestore Timestamp (documentos escritos con `serverTimestamp()`).
 * - Límites ISO string con padding ±24h (documentos escritos con `new Date().toISOString()`).
 * Ambas usan exactamente el mismo índice compuesto `(complexId ASC, <field> DESC)`.
 */
async function queryDualTypeDateWindow(params: {
  adapter: FinanceQueryAdapter;
  collectionName: FinanceQueryCollection;
  dateField: string;
  complexId: string;
  startMs: number;
  endMs: number;
  operation: FinanceQueryOperation;
}): Promise<FinanceRawRecord[]> {
  const { adapter, collectionName, dateField, complexId, startMs, endMs, operation } = params;
  const colRef = adapter.collection(adapter.db, collectionName);

  const paddedStartMs = startMs - PADDING_WINDOW_MS;
  const paddedEndMs = endMs + PADDING_WINDOW_MS;

  const startTs = adapter.timestampFromMillis(startMs);
  const endTs = adapter.timestampFromMillis(endMs);
  const startIso = new Date(paddedStartMs).toISOString();
  const endIso = new Date(paddedEndMs).toISOString();

  const tsQuery = adapter.query(
    colRef,
    adapter.where('complexId', '==', complexId),
    adapter.where(dateField, '>=', startTs),
    adapter.where(dateField, '<=', endTs),
    adapter.orderBy(dateField, 'desc')
  );

  const isoQuery = adapter.query(
    colRef,
    adapter.where('complexId', '==', complexId),
    adapter.where(dateField, '>=', startIso),
    adapter.where(dateField, '<=', endIso),
    adapter.orderBy(dateField, 'desc')
  );

  try {
    const [tsSnap, isoSnap] = await Promise.all([
      adapter.getDocs(tsQuery),
      adapter.getDocs(isoQuery),
    ]);
    return mergeDeduplicatedRecords(
      extractScopedRawRecords(tsSnap.docs, complexId),
      extractScopedRawRecords(isoSnap.docs, complexId)
    );
  } catch (err) {
    throw toFinanceQueryError(err, {
      operation,
      collection: collectionName,
      complexId,
    });
  }
}

function buildFinanceHistoryDescriptor(params: {
  complexId: string;
  target: 'movements' | 'operations';
  beforeMs: number;
  afterMs?: number;
  filterKey?: string;
  pageSize: number;
  timeZone: string;
}) {
  const collectionName =
    params.target === 'movements'
      ? FINANCIAL_MOVEMENTS_COLLECTION_NAME
      : OPERATIONS_COLLECTION_NAME;
  const dateField = params.target === 'movements' ? 'effectiveDate' : 'createdAt';
  const hasAfterMs = typeof params.afterMs === 'number' && Number.isFinite(params.afterMs);
  return {
    complexId: params.complexId,
    collection: collectionName,
    namespace: FINANCE_QUERY_NAMESPACES.HISTORY,
    filters: {
      target: params.target,
      beforeMs: params.beforeMs,
      afterMs: hasAfterMs ? params.afterMs : null,
      filterKey: params.filterKey ? String(params.filterKey) : '',
      timeZone: params.timeZone,
    },
    sort: [{ field: dateField, direction: 'desc' as const }],
    pageSize: params.pageSize,
  };
}

export interface CachedFinanceHistorySnapshot {
  items: FinanceRawRecord[];
  nextCursor: FinanceHistoryCursor | null;
  hasMore: boolean;
  pagesLoaded: number;
  completeness: 'none' | 'partial' | 'complete' | 'stale';
  bufferedTail?: FinanceRawRecord[];
  nextBeforeMs?: number | null;
  firestoreExhausted?: boolean;
  viaWindow?: boolean;
}

/**
 * Recupera páginas y cursor de historial financiero desde `QueryPageStore` + `EntityStore`
 * para preservar continuidad durante cambios de pestaña cuando sigue fresco.
 */
export function getCachedFinanceHistoryQuery(params: {
  complexId: string;
  target: 'movements' | 'operations';
  beforeMs: number;
  afterMs?: number;
  filterKey?: string;
  pageSize: number;
  timeZone?: string;
  freshnessTtlMs?: number;
  nowMs?: number;
}): CachedFinanceHistorySnapshot | null {
  const cleanComplexId = assertValidFinanceComplexId(params.complexId, 'cache_lookup');
  const timeZone = params.timeZone || 'America/Argentina/Buenos_Aires';
  const collectionName =
    params.target === 'movements'
      ? FINANCIAL_MOVEMENTS_COLLECTION_NAME
      : OPERATIONS_COLLECTION_NAME;
  const descriptor = buildFinanceHistoryDescriptor({
    complexId: cleanComplexId,
    target: params.target,
    beforeMs: params.beforeMs,
    afterMs: params.afterMs,
    filterKey: params.filterKey,
    pageSize: params.pageSize,
    timeZone,
  });

  const entry = sharedQueryPageStore.findQuery<FinanceHistoryCursor>(descriptor);
  if (!entry || entry.pages.length === 0) return null;

  const isFresh = sharedQueryPageStore.isFresh(entry, {
    freshnessTtlMs: params.freshnessTtlMs ?? DEFAULT_FINANCE_CACHE_TTL_MS,
    nowMs: params.nowMs,
  });
  if (!isFresh) return null;

  const strictRes = sharedQueryPageStore.resolveEntriesStrict<FinanceRawRecord>(entry.queryKey, {
    allowStale: false,
    minFidelity: 'raw',
    nowMs: params.nowMs,
  });
  if (!strictRes.isIntact) return null;

  const extra = entry.extraMeta as
    | {
        bufferedTailIds?: string[];
        nextBeforeMs?: number | null;
        firestoreExhausted?: boolean;
        viaWindow?: boolean;
      }
    | undefined;

  let bufferedTail: FinanceRawRecord[] | undefined;
  let tailComplete = true;
  if (extra && Array.isArray(extra.bufferedTailIds)) {
    const resolvedTail: FinanceRawRecord[] = [];
    for (const id of extra.bufferedTailIds) {
      const entity = sharedEntityStore.getEntity<FinanceRawRecord>(
        cleanComplexId,
        collectionName,
        id,
        { allowStale: false, minFidelity: 'raw', nowMs: params.nowMs, touchAccess: false }
      );
      if (!entity) {
        tailComplete = false;
        break;
      }
      resolvedTail.push(entity);
    }
    bufferedTail = tailComplete ? resolvedTail : [];
  }

  return {
    items: strictRes.items,
    nextCursor: entry.hasMore ? entry.nextCursor : null,
    hasMore: entry.hasMore,
    pagesLoaded: entry.pages.length,
    completeness: entry.completeness,
    ...(bufferedTail !== undefined ? { bufferedTail } : {}),
    ...(extra && extra.nextBeforeMs !== undefined ? { nextBeforeMs: extra.nextBeforeMs } : {}),
    ...(extra && extra.firestoreExhausted !== undefined
      ? {
          firestoreExhausted: tailComplete ? extra.firestoreExhausted : false,
        }
      : {}),
    ...(extra && extra.viaWindow !== undefined ? { viaWindow: Boolean(extra.viaWindow) } : {}),
  };
}

/**
 * Registra en `QueryPageStore` una página del timeline financiero derivada desde la ventana en memoria
 * para preservar la continuidad de páginas/scroll al navegar entre pestañas sin releer Firestore.
 */
export function storeDerivedFinanceHistoryPage(params: {
  complexId: string;
  target: 'movements' | 'operations';
  beforeMs: number;
  afterMs?: number;
  filterKey?: string;
  pageSize: number;
  timeZone?: string;
  pageIndex: number;
  reset?: boolean;
  items: ReadonlyArray<FinanceRawRecord>;
  hasMore: boolean;
  nextCursor: FinanceHistoryCursor | null;
  bufferedTailIds?: ReadonlyArray<string>;
  nextBeforeMs?: number | null;
  firestoreExhausted?: boolean;
  viaWindow?: boolean;
  expectedEpoch?: number;
  updatedAtMs?: number;
}): boolean {
  const cleanComplexId = assertValidFinanceComplexId(params.complexId, 'cache_lookup');
  const timeZone = params.timeZone || 'America/Argentina/Buenos_Aires';
  const descriptor = buildFinanceHistoryDescriptor({
    complexId: cleanComplexId,
    target: params.target,
    beforeMs: params.beforeMs,
    afterMs: params.afterMs,
    filterKey: params.filterKey,
    pageSize: params.pageSize,
    timeZone,
  });

  const res = sharedQueryPageStore.appendPage<FinanceRawRecord, FinanceHistoryCursor>({
    descriptor,
    pageIndex: params.pageIndex,
    docs: params.items,
    cursor: params.nextCursor,
    previousCursor: null,
    hasMore: params.hasMore,
    rawDocCount: params.items.length,
    reset: Boolean(params.reset),
    updatedAtMs: params.updatedAtMs ?? Date.now(),
    expectedEpoch: params.expectedEpoch,
    provenance: 'window_query',
    fidelity: 'raw',
    representation: 'firestore_raw',
    coverage: {
      kind: 'paged_list',
      ...(params.afterMs !== undefined ? { startMs: params.afterMs } : {}),
      endMs: params.beforeMs,
      timeZone,
    },
    extraMeta: {
      bufferedTailIds: params.bufferedTailIds ? Array.from(params.bufferedTailIds) : [],
      nextBeforeMs: params.nextBeforeMs ?? null,
      firestoreExhausted: Boolean(params.firestoreExhausted),
      viaWindow: params.viaWindow !== false,
    },
  });
  return res.stored;
}

/**
 * Consulta acotada de ventana temporal para el período actual + período comparable anterior.
 * Garantiza 0 descargas históricas completas y 100% de integridad contable en Ingresos, Egresos,
 * Neto, Caja, tendencias, medios de pago, Mostrador y Agenda.
 */
export async function fetchFinanceWindowData(
  params: FetchFinanceWindowParams
): Promise<FetchFinanceWindowResult> {
  const cleanComplexId = assertValidFinanceComplexId(params?.complexId, 'fetch_window');
  const window = assertValidFinanceTimeWindow(
    params?.startMs,
    params?.endMs,
    params?.timeZone,
    cleanComplexId,
    'fetch_window'
  );
  throwIfAborted(params?.signal);

  const includeBookings = params?.includeBookings !== false;
  const includeLegacyTransactions = params?.includeLegacyTransactions !== false;

  let cachedSlices: FinanceWindowSlicesCacheLookupResult | null = null;
  if (!params?.forceRefresh) {
    const candidate = getCachedFinanceWindowSlicesCoveringRange({
      complexId: cleanComplexId,
      startMs: window.startMs,
      endMs: window.endMs,
      timeZone: window.timeZone,
      requireBookings: includeBookings,
      requireLegacyTransactions: includeLegacyTransactions,
      freshnessTtlMs: params?.freshnessTtlMs,
    });
    if (candidate.hit && candidate.isCompleteForRequest) {
      return {
        operations: candidate.operations ?? [],
        financialMovements: candidate.financialMovements ?? [],
        legacyTransactions: candidate.legacyTransactions ?? [],
        bookings: candidate.bookings ?? [],
        window,
        fromCache: true,
        receivedAtMs: candidate.receivedAtMs ?? Date.now(),
      };
    }
    if (candidate.hit) {
      cachedSlices = candidate;
    }
  }

  const adapter = params?.adapter ?? defaultFinanceQueryAdapter;
  const bookingAdapter: BookingQueryAdapter = params?.bookingAdapter ?? defaultBookingQueryAdapter;
  const reqKey = `finance_window::${cleanComplexId}::${window.startMs}::${window.endMs}::${window.timeZone}::${includeBookings}::${includeLegacyTransactions}`;

  try {
    const payload = await sharedInFlightCoordinator.run<Omit<FetchFinanceWindowResult, 'fromCache'>>({
      scope: adapter,
      key: reqKey,
      signal: params?.signal,
      forceNew: params?.forceRefresh,
      abortMessage: 'Consulta financiera cancelada.',
      task: async () => {
        const requestStartedAtMs = Date.now();
        const startEpoch = getFinanceCacheEpoch(cleanComplexId);
        const startOpsEpoch = sharedEntityStore.getCollectionEpoch(
          cleanComplexId,
          OPERATIONS_COLLECTION_NAME
        );
        const startMovEpoch = sharedEntityStore.getCollectionEpoch(
          cleanComplexId,
          FINANCIAL_MOVEMENTS_COLLECTION_NAME
        );
        const startTxEpoch = sharedEntityStore.getCollectionEpoch(
          cleanComplexId,
          TRANSACTIONS_COLLECTION_NAME
        );
        const startBookingEpoch = sharedEntityStore.getCollectionEpoch(
          cleanComplexId,
          BOOKINGS_COLLECTION_NAME
        );
        const reusableSlices = cachedSlices;

        const paddedStartYmd = addDaysToYmd(window.startDate, -1);
        const paddedEndYmd = addDaysToYmd(window.endDate, 1);

        const canReuseCore = Boolean(
          reusableSlices?.hit && reusableSlices.operations && reusableSlices.financialMovements
        );
        const canReuseTx = Boolean(
          canReuseCore && includeLegacyTransactions && reusableSlices?.legacyTransactions !== null
        );

        const [operations, financialMovements, legacyTransactions, bookingsRes] = await Promise.all([
          canReuseCore
            ? Promise.resolve(reusableSlices!.operations!)
            : queryDualTypeDateWindow({
                adapter,
                collectionName: OPERATIONS_COLLECTION_NAME,
                dateField: 'createdAt',
                complexId: cleanComplexId,
                startMs: window.startMs,
                endMs: window.endMs,
                operation: 'fetch_window',
              }),
          canReuseCore
            ? Promise.resolve(reusableSlices!.financialMovements!)
            : queryDualTypeDateWindow({
                adapter,
                collectionName: FINANCIAL_MOVEMENTS_COLLECTION_NAME,
                dateField: 'effectiveDate',
                complexId: cleanComplexId,
                startMs: window.startMs,
                endMs: window.endMs,
                operation: 'fetch_window',
              }),
          includeLegacyTransactions
            ? canReuseTx
              ? Promise.resolve(reusableSlices!.legacyTransactions!)
              : queryDualTypeDateWindow({
                  adapter,
                  collectionName: TRANSACTIONS_COLLECTION_NAME,
                  dateField: 'createdAt',
                  complexId: cleanComplexId,
                  startMs: window.startMs,
                  endMs: window.endMs,
                  operation: 'fetch_window',
                })
            : Promise.resolve([]),
          includeBookings
            ? reusableSlices?.includesBookings && reusableSlices.bookings !== null
              ? Promise.resolve({ bookings: reusableSlices.bookings, fromCache: true })
              : fetchBookingsInDateRange(cleanComplexId, paddedStartYmd, paddedEndYmd, {
                  adapter: bookingAdapter,
                  forceRefresh: params?.forceRefresh,
                  freshnessTtlMs: params?.freshnessTtlMs,
                })
            : Promise.resolve(null),
        ]);

        const bookings = bookingsRes ? (bookingsRes.bookings as FinanceRawRecord[]) : [];
        const bookingsFromCacheOnly = Boolean(
          bookingsRes && 'fromCache' in bookingsRes && bookingsRes.fromCache
        );
        const allFromCache =
          canReuseCore &&
          (!includeLegacyTransactions || canReuseTx) &&
          (!includeBookings || bookingsFromCacheOnly);

        const effectiveRetainedAtMs =
          allFromCache && reusableSlices?.receivedAtMs
            ? reusableSlices.receivedAtMs
            : requestStartedAtMs;

        storeRetainedFinanceWindow({
          complexId: cleanComplexId,
          window,
          operations,
          financialMovements,
          legacyTransactions,
          bookings,
          includesBookings: includeBookings || Boolean(reusableSlices?.includesBookings),
          includesLegacyTransactions:
            includeLegacyTransactions || Boolean(reusableSlices?.includesLegacyTransactions),
          retainedAtMs: effectiveRetainedAtMs,
          expectedEpoch: startEpoch,
          expectedOpsEpoch: startOpsEpoch,
          expectedMovEpoch: startMovEpoch,
          expectedTxEpoch: startTxEpoch,
          expectedBookingEpoch: startBookingEpoch,
        });

        return {
          operations,
          financialMovements,
          legacyTransactions,
          bookings,
          window,
          receivedAtMs: effectiveRetainedAtMs,
        };
      },
    });

    throwIfAborted(params?.signal);
    return {
      ...payload,
      fromCache: false,
    };
  } catch (err) {
    if ((err as any)?.name === 'AbortError') throw err;
    throw toFinanceQueryError(err, {
      operation: 'fetch_window',
      complexId: cleanComplexId,
    });
  }
}

/**
 * Consulta acotada de deudas pendientes históricas (sin importar su antigüedad):
 * - `/operations` con `amountPending > 0`
 * - `/transactions` legado con `paymentStatus in ['fiado', 'partial', 'pending', 'unpaid']`
 * - `/bookings` legado con `payment_status in ['pending', 'partial']` (reservas anteriores a `/operations`)
 */
export async function fetchFinancePendingDebts(
  complexId: string,
  options?: FetchFinancePendingDebtsOptions
): Promise<FetchFinancePendingDebtsResult> {
  const cleanComplexId = assertValidFinanceComplexId(complexId, 'fetch_pending');
  throwIfAborted(options?.signal);

  const includeLegacyBookings = options?.includeLegacyBookings !== false;
  const includeLegacyTransactions = options?.includeLegacyTransactions !== false;

  if (!options?.forceRefresh) {
    const cached = getCachedPendingDebts({
      complexId: cleanComplexId,
      requireLegacyBookings: includeLegacyBookings,
      requireLegacyTransactions: includeLegacyTransactions,
      freshnessTtlMs: options?.freshnessTtlMs,
    });
    if (cached.hit) {
      return {
        operations: cached.operations,
        legacyTransactions: cached.legacyTransactions,
        legacyBookings: cached.legacyBookings,
        fromCache: true,
        receivedAtMs: cached.receivedAtMs,
      };
    }
  }

  const adapter = options?.adapter ?? defaultFinanceQueryAdapter;
  const reqKey = `finance_pending::${cleanComplexId}::${includeLegacyBookings}::${includeLegacyTransactions}`;

  if (!options?.forceRefresh) {
    const supersetKeys: string[] = [];
    if (!includeLegacyBookings && !includeLegacyTransactions) {
      supersetKeys.push(
        `finance_pending::${cleanComplexId}::true::true`,
        `finance_pending::${cleanComplexId}::false::true`,
        `finance_pending::${cleanComplexId}::true::false`
      );
    } else if (!includeLegacyBookings) {
      supersetKeys.push(`finance_pending::${cleanComplexId}::true::${includeLegacyTransactions}`);
    } else if (!includeLegacyTransactions) {
      supersetKeys.push(`finance_pending::${cleanComplexId}::${includeLegacyBookings}::true`);
    }

    const activeSupersetKey = supersetKeys.find((k) =>
      sharedInFlightCoordinator.hasInFlight(k, adapter)
    );
    if (activeSupersetKey) {
      try {
        const supersetPayload = await sharedInFlightCoordinator.run<
          Omit<FetchFinancePendingDebtsResult, 'fromCache'>
        >({
          scope: adapter,
          key: activeSupersetKey,
          signal: options?.signal,
          abortMessage: 'Consulta financiera de deudas pendientes cancelada.',
          task: async () => {
            // Fallback defensivo si el superconjunto cerró justo entre el check y run()
            return fetchFinancePendingDebts(cleanComplexId, {
              ...options,
              includeLegacyBookings: true,
              includeLegacyTransactions: true,
              forceRefresh: false,
            });
          },
        });
        throwIfAborted(options?.signal);
        return {
          operations: supersetPayload.operations,
          legacyTransactions: includeLegacyTransactions ? supersetPayload.legacyTransactions : [],
          legacyBookings: includeLegacyBookings ? supersetPayload.legacyBookings : [],
          receivedAtMs: supersetPayload.receivedAtMs,
          fromCache: false,
        };
      } catch (err) {
        if ((err as any)?.name === 'AbortError') throw err;
        throw toFinanceQueryError(err, {
          operation: 'fetch_pending',
          complexId: cleanComplexId,
        });
      }
    }
  }

  try {
    const payload = await sharedInFlightCoordinator.run<Omit<FetchFinancePendingDebtsResult, 'fromCache'>>({
      scope: adapter,
      key: reqKey,
      signal: options?.signal,
      forceNew: options?.forceRefresh,
      abortMessage: 'Consulta financiera de deudas pendientes cancelada.',
      task: async () => {
        const requestStartedAtMs = Date.now();
        const startEpoch = getFinanceCacheEpoch(cleanComplexId);
        const startOpsEpoch = sharedEntityStore.getCollectionEpoch(
          cleanComplexId,
          OPERATIONS_COLLECTION_NAME
        );
        const startTxEpoch = sharedEntityStore.getCollectionEpoch(
          cleanComplexId,
          TRANSACTIONS_COLLECTION_NAME
        );
        const startBookingEpoch = sharedEntityStore.getCollectionEpoch(
          cleanComplexId,
          BOOKINGS_COLLECTION_NAME
        );
        const opsCol = adapter.collection(adapter.db, OPERATIONS_COLLECTION_NAME);
        const opsQuery = adapter.query(
          opsCol,
          adapter.where('complexId', '==', cleanComplexId),
          adapter.where('amountPending', '>', 0),
          adapter.orderBy('amountPending', 'desc')
        );

        const txPromise = includeLegacyTransactions
          ? (async () => {
              try {
                const txCol = adapter.collection(adapter.db, TRANSACTIONS_COLLECTION_NAME);
                const txQuery = adapter.query(
                  txCol,
                  adapter.where('complexId', '==', cleanComplexId),
                  adapter.where('paymentStatus', 'in', ['fiado', 'partial', 'pending', 'unpaid'])
                );
                const snap = await adapter.getDocs(txQuery);
                return extractScopedRawRecords(snap.docs, cleanComplexId);
              } catch (err) {
                throw toFinanceQueryError(err, {
                  operation: 'fetch_pending',
                  collection: TRANSACTIONS_COLLECTION_NAME,
                  complexId: cleanComplexId,
                });
              }
            })()
          : Promise.resolve([] as FinanceRawRecord[]);

        const legacyBkPromise = includeLegacyBookings
          ? (async () => {
              try {
                const bkCol = adapter.collection(adapter.db, BOOKINGS_COLLECTION_NAME);
                const bkQuery = adapter.query(
                  bkCol,
                  adapter.where('complexId', '==', cleanComplexId),
                  adapter.where('payment_status', 'in', ['pending', 'partial'])
                );
                const snap = await adapter.getDocs(bkQuery);
                return extractScopedRawRecords(snap.docs, cleanComplexId);
              } catch (err) {
                throw toFinanceQueryError(err, {
                  operation: 'fetch_pending',
                  collection: BOOKINGS_COLLECTION_NAME,
                  complexId: cleanComplexId,
                });
              }
            })()
          : Promise.resolve([] as FinanceRawRecord[]);

        const opsPromise = (async () => {
          try {
            const snap = await adapter.getDocs(opsQuery);
            return extractScopedRawRecords(snap.docs, cleanComplexId);
          } catch (err) {
            throw toFinanceQueryError(err, {
              operation: 'fetch_pending',
              collection: OPERATIONS_COLLECTION_NAME,
              complexId: cleanComplexId,
            });
          }
        })();

        const [operations, legacyTransactions, legacyBookings] = await Promise.all([
          opsPromise,
          txPromise,
          legacyBkPromise,
        ]);

        storeRetainedPendingDebts({
          complexId: cleanComplexId,
          operations,
          legacyTransactions,
          legacyBookings,
          includesLegacyBookings: includeLegacyBookings,
          includesLegacyTransactions: includeLegacyTransactions,
          retainedAtMs: requestStartedAtMs,
          expectedEpoch: startEpoch,
          expectedOpsEpoch: startOpsEpoch,
          expectedTxEpoch: startTxEpoch,
          expectedBookingEpoch: startBookingEpoch,
        });

        return {
          operations,
          legacyTransactions,
          legacyBookings,
          receivedAtMs: requestStartedAtMs,
        };
      },
    });

    throwIfAborted(options?.signal);
    return {
      ...payload,
      fromCache: false,
    };
  } catch (err) {
    if ((err as any)?.name === 'AbortError') throw err;
    throw toFinanceQueryError(err, {
      operation: 'fetch_pending',
      complexId: cleanComplexId,
    });
  }
}

function resolveHistoryEntrySortMs(
  rec: FinanceRawRecord,
  dateField: string,
  timeZone: string
): number {
  const candidates =
    dateField === 'effectiveDate'
      ? [rec.paidAt, rec.effectiveDate, rec.createdAt, rec.updatedAt]
      : [rec.createdAt, rec.effectiveDate, rec.paidAt, rec.updatedAt];

  for (const cand of candidates) {
    if (cand === undefined || cand === null || cand === '') continue;
    const parsed = parseTemporalValue(cand, timeZone);
    if (parsed.valid && parsed.utcMs !== null) {
      return parsed.utcMs;
    }
  }
  return 0;
}

/**
 * Paginación por cursor (`DocumentSnapshot` + `startAfter`) sobre historial cronológico
 * de `/financial_movements` o `/operations`, soportando streams mixtos `Timestamp` e `ISO string`
 * con buffering exacto para garantizar 0 duplicados y 0 registros omitidos entre páginas.
 * Integra `QueryPageStore` + `EntityStore` + `InFlightCoordinator`.
 */
export async function fetchFinanceHistoryPage(
  params: FetchFinanceHistoryPageParams
): Promise<FetchFinanceHistoryPageResult> {
  const cleanComplexId = assertValidFinanceComplexId(params?.complexId, 'fetch_history_page');
  const pageSize = assertValidFinancePageSize(params?.pageSize, cleanComplexId, 'fetch_history_page');
  const target = params.target;
  if (target !== 'movements' && target !== 'operations') {
    throw new FinanceQueryError(`target inválido "${String(target)}": debe ser "movements" u "operations".`, {
      code: 'invalid-argument',
      operation: 'fetch_history_page',
      complexId: cleanComplexId,
    });
  }
  if (typeof params.beforeMs !== 'number' || !Number.isFinite(params.beforeMs)) {
    throw new FinanceQueryError('beforeMs inválido para paginación de historial financiero.', {
      code: 'invalid-argument',
      operation: 'fetch_history_page',
      complexId: cleanComplexId,
    });
  }
  if (
    params.afterMs !== undefined &&
    params.afterMs !== null &&
    (typeof params.afterMs !== 'number' || !Number.isFinite(params.afterMs))
  ) {
    throw new FinanceQueryError('afterMs inválido para paginación de historial financiero.', {
      code: 'invalid-argument',
      operation: 'fetch_history_page',
      complexId: cleanComplexId,
    });
  }

  const validCursor = assertValidFinanceHistoryCursor(params.cursor, cleanComplexId, target);
  throwIfAborted(params.signal);

  const collectionName: FinanceQueryCollection =
    target === 'movements' ? FINANCIAL_MOVEMENTS_COLLECTION_NAME : OPERATIONS_COLLECTION_NAME;
  const dateField = target === 'movements' ? 'effectiveDate' : 'createdAt';
  const timeZone = params.timeZone || 'America/Argentina/Buenos_Aires';
  const beforeMs = validCursor ? validCursor.beforeMs : params.beforeMs;
  const afterMs = validCursor
    ? validCursor.afterMs
    : typeof params.afterMs === 'number'
      ? params.afterMs
      : undefined;
  const filterKey = validCursor ? validCursor.filterKey ?? '' : params.filterKey ? String(params.filterKey) : '';

  const descriptor = buildFinanceHistoryDescriptor({
    complexId: cleanComplexId,
    target,
    beforeMs,
    afterMs,
    filterKey,
    pageSize,
    timeZone,
  });

  if (params.useCache === true && !params.forceRefresh && !validCursor) {
    const existing = sharedQueryPageStore.findQuery<FinanceHistoryCursor>(descriptor);
    if (
      existing &&
      existing.pages.length > 0 &&
      sharedQueryPageStore.isFresh(existing, {
        freshnessTtlMs: params.freshnessTtlMs ?? DEFAULT_FINANCE_CACHE_TTL_MS,
      })
    ) {
      const strictPagesRes = sharedQueryPageStore.resolvePagesStrict<
        FinanceRawRecord,
        FinanceHistoryCursor
      >(existing.queryKey, {
        allowStale: false,
        minFidelity: 'raw',
      });
      const firstPage = strictPagesRes.pages[0];
      if (
        firstPage &&
        strictPagesRes.isIntact &&
        firstPage.items.length === firstPage.docIds.length
      ) {
        const excludeIds = params.excludeIds;
        const resolvedItems = firstPage.items.filter(
          (item) => !excludeIds || !excludeIds.has(String(item.id))
        );
        return {
          items: resolvedItems,
          nextCursor: firstPage.hasMore ? firstPage.cursor : null,
          hasMore: firstPage.hasMore,
          rawDocCount: firstPage.rawDocCount,
          fromCache: true,
        };
      }
    }
  }

  const adapter = params.adapter ?? defaultFinanceQueryAdapter;
  const cursorTag = validCursor
    ? `ts:${String((validCursor.tsCursor as any)?.id ?? '')}:${validCursor.tsExhausted ? 1 : 0}|iso:${String((validCursor.isoCursor as any)?.id ?? '')}:${validCursor.isoExhausted ? 1 : 0}|buf:${validCursor.tsBuffer.length}:${validCursor.isoBuffer.length}`
    : 'first_page';
  const dedupeKey = `${sharedQueryPageStore.buildKey(descriptor)}::${cursorTag}`;

  try {
    return await sharedInFlightCoordinator.run<FetchFinanceHistoryPageResult>({
      scope: adapter,
      key: dedupeKey,
      signal: params.signal,
      forceNew: params.forceRefresh,
      abortMessage: 'Consulta paginada de historial financiero cancelada.',
      task: async (ctx) => {
        const requestStartedAtMs = Date.now();
        const startWriteEpoch = getFinanceCacheEpoch(cleanComplexId);
        const startEntityEpoch = sharedEntityStore.getCollectionEpoch(
          cleanComplexId,
          collectionName
        );

        let tsCursor = validCursor ? validCursor.tsCursor : null;
        let tsExhausted = validCursor ? validCursor.tsExhausted : false;
        let tsBuffer: BufferedHistoryEntry[] = validCursor ? [...validCursor.tsBuffer] : [];

        let isoCursor = validCursor ? validCursor.isoCursor : null;
        let isoExhausted = validCursor ? validCursor.isoExhausted : false;
        let isoBuffer: BufferedHistoryEntry[] = validCursor ? [...validCursor.isoBuffer] : [];

        const excludeIds = params.excludeIds ?? new Set<string>();
        const emitted: FinanceRawRecord[] = [];
        const emittedIds = new Set<string>();
        let totalRawDocs = 0;

        const colRef = adapter.collection(adapter.db, collectionName);

        const refillStream = async (streamKind: 'ts' | 'iso'): Promise<void> => {
          const isTs = streamKind === 'ts';
          const exhausted = isTs ? tsExhausted : isoExhausted;
          const currentCursor = isTs ? tsCursor : isoCursor;
          if (exhausted) return;

          const constraints = [adapter.where('complexId', '==', cleanComplexId)];
          const boundVal = isTs
            ? adapter.timestampFromMillis(beforeMs)
            : new Date(beforeMs + PADDING_WINDOW_MS).toISOString();
          constraints.push(adapter.where(dateField, '<', boundVal));
          if (afterMs !== undefined) {
            const lowerBoundVal = isTs
              ? adapter.timestampFromMillis(afterMs - PADDING_WINDOW_MS)
              : new Date(afterMs - PADDING_WINDOW_MS).toISOString();
            constraints.push(adapter.where(dateField, '>=', lowerBoundVal));
          }
          constraints.push(adapter.orderBy(dateField, 'desc'));
          if (currentCursor) {
            constraints.push(adapter.startAfter(currentCursor));
          }
          constraints.push(adapter.limit(pageSize + 1));

          const snap = await adapter.getDocs(adapter.query(colRef, ...constraints));
          if (ctx.signal.aborted) {
            throw Object.assign(new Error('Consulta financiera cancelada.'), { name: 'AbortError' });
          }

          totalRawDocs += snap.docs.length;
          const streamHasMore = snap.docs.length > pageSize;
          const pageSnaps = streamHasMore ? snap.docs.slice(0, pageSize) : snap.docs;

          const entries: BufferedHistoryEntry[] = [];
          let passedLowerBound = false;
          for (const docSnap of pageSnaps) {
            const rawData = typeof docSnap.data === 'function' ? docSnap.data() : undefined;
            if (!rawData || typeof rawData !== 'object') continue;
            if (String(rawData.complexId ?? '').trim() !== cleanComplexId) continue;
            const record: FinanceRawRecord = { id: docSnap.id, ...rawData };
            const sortMs = resolveHistoryEntrySortMs(record, dateField, timeZone);
            if (sortMs >= beforeMs) continue;
            if (afterMs !== undefined && sortMs < afterMs) {
              const fieldRaw = rawData[dateField];
              const fieldParsed = fieldRaw ? parseTemporalValue(fieldRaw, timeZone) : null;
              if (fieldParsed?.valid && fieldParsed.utcMs !== null && fieldParsed.utcMs < afterMs - PADDING_WINDOW_MS) {
                passedLowerBound = true;
              }
              continue;
            }
            entries.push({
              doc: record,
              sortMs,
              snap: docSnap,
            });
          }

          if (isTs) {
            tsBuffer = tsBuffer.concat(entries);
            tsCursor = pageSnaps.length > 0 ? pageSnaps[pageSnaps.length - 1] : tsCursor;
            tsExhausted = !streamHasMore || passedLowerBound;
          } else {
            isoBuffer = isoBuffer.concat(entries);
            isoCursor = pageSnaps.length > 0 ? pageSnaps[pageSnaps.length - 1] : isoCursor;
            isoExhausted = !streamHasMore || passedLowerBound;
          }
        };

        const MAX_FILTER_STEP_BATCHES = 15;
        let batchRounds = 0;

        while (emitted.length < pageSize && batchRounds < MAX_FILTER_STEP_BATCHES) {
          const needTs = !tsExhausted && tsBuffer.length < pageSize;
          const needIso = !isoExhausted && isoBuffer.length < pageSize;

          if (needTs || needIso) {
            batchRounds += 1;
            await Promise.all([
              needTs ? refillStream('ts') : Promise.resolve(),
              needIso ? refillStream('iso') : Promise.resolve(),
            ]);
          }

          if (tsBuffer.length === 0 && isoBuffer.length === 0) {
            if (tsExhausted && isoExhausted) break;
            continue;
          }

          const tagged = [
            ...tsBuffer.map((entry, idx) => ({ stream: 'ts' as const, idx, entry })),
            ...isoBuffer.map((entry, idx) => ({ stream: 'iso' as const, idx, entry })),
          ].sort((a, b) => {
            if (b.entry.sortMs !== a.entry.sortMs) {
              return b.entry.sortMs - a.entry.sortMs;
            }
            const idA = String(a.entry.doc.id);
            const idB = String(b.entry.doc.id);
            return idB < idA ? -1 : idB > idA ? 1 : 0;
          });

          const consumedTsIndices = new Set<number>();
          const consumedIsoIndices = new Set<number>();

          for (const candidate of tagged) {
            if (emitted.length >= pageSize) break;
            if (candidate.stream === 'ts') {
              consumedTsIndices.add(candidate.idx);
            } else {
              consumedIsoIndices.add(candidate.idx);
            }

            const id = String(candidate.entry.doc.id);
            if (excludeIds.has(id) || emittedIds.has(id)) {
              continue;
            }
            if (params.itemPredicate && !params.itemPredicate(candidate.entry.doc)) {
              continue;
            }
            emittedIds.add(id);
            emitted.push(candidate.entry.doc);
          }

          tsBuffer = tsBuffer.filter((_, i) => !consumedTsIndices.has(i));
          isoBuffer = isoBuffer.filter((_, i) => !consumedIsoIndices.has(i));

          if (tsBuffer.length === 0 && isoBuffer.length === 0 && tsExhausted && isoExhausted) {
            break;
          }
        }

        if (params.itemPredicate) {
          tsBuffer = tsBuffer.filter((e) => !excludeIds.has(String(e.doc.id)) && params.itemPredicate!(e.doc));
          isoBuffer = isoBuffer.filter((e) => !excludeIds.has(String(e.doc.id)) && params.itemPredicate!(e.doc));
        }

        const hasMore =
          tsBuffer.length > 0 || isoBuffer.length > 0 || !tsExhausted || !isoExhausted;

        const nextCursor: FinanceHistoryCursor | null = hasMore
          ? {
              complexId: cleanComplexId,
              target,
              beforeMs,
              ...(afterMs !== undefined ? { afterMs } : {}),
              ...(filterKey ? { filterKey } : {}),
              tsCursor,
              tsExhausted,
              tsBuffer,
              isoCursor,
              isoExhausted,
              isoBuffer,
            }
          : null;

        if (getFinanceCacheEpoch(cleanComplexId) === startWriteEpoch) {
          const existingEntry = sharedQueryPageStore.findQuery<FinanceHistoryCursor>(descriptor);
          const matchedPrevIdx = validCursor
            ? existingEntry?.pages.findIndex((p) => {
                if (!p.cursor) return false;
                return (
                  String((p.cursor.tsCursor as any)?.id ?? '') ===
                    String((validCursor.tsCursor as any)?.id ?? '') &&
                  String((p.cursor.isoCursor as any)?.id ?? '') ===
                    String((validCursor.isoCursor as any)?.id ?? '') &&
                  Boolean(p.cursor.tsExhausted) === Boolean(validCursor.tsExhausted) &&
                  Boolean(p.cursor.isoExhausted) === Boolean(validCursor.isoExhausted) &&
                  p.cursor.tsBuffer.length === validCursor.tsBuffer.length &&
                  p.cursor.isoBuffer.length === validCursor.isoBuffer.length
                );
              }) ?? -1
            : -1;
          const targetPageIndex = !validCursor
            ? 0
            : matchedPrevIdx >= 0
              ? matchedPrevIdx + 1
              : 1;

          sharedQueryPageStore.appendPage<FinanceRawRecord, FinanceHistoryCursor>({
            descriptor,
            pageIndex: targetPageIndex,
            docs: emitted,
            cursor: nextCursor,
            previousCursor: validCursor ?? null,
            hasMore,
            rawDocCount: totalRawDocs,
            reset: !validCursor,
            updatedAtMs: requestStartedAtMs,
            expectedEpoch: startEntityEpoch,
            provenance: 'paged_query',
            fidelity: 'raw',
            representation: 'firestore_raw',
            coverage: {
              kind: 'paged_list',
              ...(afterMs !== undefined ? { startMs: afterMs } : {}),
              endMs: beforeMs,
              timeZone,
            },
          });
        }

        return {
          items: emitted,
          nextCursor,
          hasMore,
          rawDocCount: totalRawDocs,
          fromCache: false,
        };
      },
    });
  } catch (err) {
    if ((err as any)?.name === 'AbortError') throw err;
    throw toFinanceQueryError(err, {
      operation: 'fetch_history_page',
      collection: collectionName,
      complexId: cleanComplexId,
    });
  }
}

/**
 * Lectura puntual por ID en `/operations/{operationId}` con validación estricta de `complexId`,
 * reutilización de `EntityStore` y deduplicación en vuelo.
 */
export async function fetchOperationById(
  complexId: string,
  operationId: string,
  options?: FinancePointLookupOptions
): Promise<FinanceRawRecord | null> {
  const cleanComplexId = assertValidFinanceComplexId(complexId, 'fetch_by_id');
  const cleanOpId = assertValidFinanceDocId(
    operationId,
    cleanComplexId,
    OPERATIONS_COLLECTION_NAME,
    'fetch_by_id'
  );
  throwIfAborted(options?.signal);

  if (!options?.forceRefresh && options?.useCache !== false) {
    const cached = sharedEntityStore.getEntity<FinanceRawRecord>(
      cleanComplexId,
      OPERATIONS_COLLECTION_NAME,
      cleanOpId,
      {
        freshnessTtlMs: options?.freshnessTtlMs ?? DEFAULT_FINANCE_CACHE_TTL_MS,
        minFidelity: 'raw',
        allowStale: false,
      }
    );
    if (cached) return cached;
  }

  const adapter = options?.adapter ?? defaultFinanceQueryAdapter;
  const dedupeKey = `operation_by_id::${cleanComplexId}::${cleanOpId}`;

  try {
    const result = await sharedInFlightCoordinator.run<FinanceRawRecord | null>({
      scope: adapter,
      key: dedupeKey,
      signal: options?.signal,
      forceNew: options?.forceRefresh,
      abortMessage: 'Consulta puntual de operación cancelada.',
      task: async () => {
        const requestStartedAtMs = Date.now();
        const startWriteEpoch = getFinanceCacheEpoch(cleanComplexId);
        const startEntityEpoch = sharedEntityStore.getCollectionEpoch(
          cleanComplexId,
          OPERATIONS_COLLECTION_NAME
        );

        const docRef = adapter.doc(adapter.db, OPERATIONS_COLLECTION_NAME, cleanOpId);
        const snap = await adapter.getDoc(docRef);
        if (!snap.exists()) {
          if (getFinanceCacheEpoch(cleanComplexId) === startWriteEpoch) {
            sharedEntityStore.deleteEntity(
              cleanComplexId,
              OPERATIONS_COLLECTION_NAME,
              cleanOpId,
              'not_found_on_point_lookup'
            );
          }
          return null;
        }

        const raw = snap.data() as Record<string, any> | undefined;
        const docComplexId = String(raw?.complexId ?? '').trim();
        if (!docComplexId || docComplexId !== cleanComplexId) {
          throw new FinanceQueryError(
            `La operación "${cleanOpId}" no pertenece al complejo "${cleanComplexId}".`,
            {
              code: 'complex-mismatch',
              operation: 'fetch_by_id',
              collection: OPERATIONS_COLLECTION_NAME,
              complexId: cleanComplexId,
              docId: cleanOpId,
            }
          );
        }

        const record: FinanceRawRecord = { id: snap.id, ...raw };
        if (getFinanceCacheEpoch(cleanComplexId) === startWriteEpoch) {
          sharedEntityStore.upsertEntity({
            complexId: cleanComplexId,
            collection: OPERATIONS_COLLECTION_NAME,
            documentId: cleanOpId,
            data: record,
            provenance: 'point_lookup',
            fidelity: 'raw',
            representation: 'firestore_raw',
            updatedAtMs: requestStartedAtMs,
            expectedEpoch: startEntityEpoch,
          });
        }
        return record;
      },
    });
    throwIfAborted(options?.signal);
    return result;
  } catch (err) {
    if ((err as any)?.name === 'AbortError') throw err;
    throw toFinanceQueryError(err, {
      operation: 'fetch_by_id',
      collection: OPERATIONS_COLLECTION_NAME,
      complexId: cleanComplexId,
      docId: cleanOpId,
    });
  }
}

/**
 * Lectura puntual por ID en `/transactions/{txId}` con validación estricta de `complexId`,
 * reutilización de `EntityStore` y deduplicación en vuelo.
 */
export async function fetchTransactionById(
  complexId: string,
  transactionId: string,
  options?: FinancePointLookupOptions
): Promise<FinanceRawRecord | null> {
  const cleanComplexId = assertValidFinanceComplexId(complexId, 'fetch_by_id');
  const cleanTxId = assertValidFinanceDocId(
    transactionId,
    cleanComplexId,
    TRANSACTIONS_COLLECTION_NAME,
    'fetch_by_id'
  );
  throwIfAborted(options?.signal);

  if (!options?.forceRefresh && options?.useCache !== false) {
    const cached = sharedEntityStore.getEntity<FinanceRawRecord>(
      cleanComplexId,
      TRANSACTIONS_COLLECTION_NAME,
      cleanTxId,
      {
        freshnessTtlMs: options?.freshnessTtlMs ?? DEFAULT_FINANCE_CACHE_TTL_MS,
        minFidelity: 'raw',
        allowStale: false,
      }
    );
    if (cached) return cached;
  }

  const adapter = options?.adapter ?? defaultFinanceQueryAdapter;
  const dedupeKey = `transaction_by_id::${cleanComplexId}::${cleanTxId}`;

  try {
    const result = await sharedInFlightCoordinator.run<FinanceRawRecord | null>({
      scope: adapter,
      key: dedupeKey,
      signal: options?.signal,
      forceNew: options?.forceRefresh,
      abortMessage: 'Consulta puntual de transacción cancelada.',
      task: async () => {
        const requestStartedAtMs = Date.now();
        const startWriteEpoch = getFinanceCacheEpoch(cleanComplexId);
        const startEntityEpoch = sharedEntityStore.getCollectionEpoch(
          cleanComplexId,
          TRANSACTIONS_COLLECTION_NAME
        );

        const docRef = adapter.doc(adapter.db, TRANSACTIONS_COLLECTION_NAME, cleanTxId);
        const snap = await adapter.getDoc(docRef);
        if (!snap.exists()) {
          if (getFinanceCacheEpoch(cleanComplexId) === startWriteEpoch) {
            sharedEntityStore.deleteEntity(
              cleanComplexId,
              TRANSACTIONS_COLLECTION_NAME,
              cleanTxId,
              'not_found_on_point_lookup'
            );
          }
          return null;
        }

        const raw = snap.data() as Record<string, any> | undefined;
        const docComplexId = String(raw?.complexId ?? '').trim();
        if (!docComplexId || docComplexId !== cleanComplexId) {
          throw new FinanceQueryError(
            `La transacción "${cleanTxId}" no pertenece al complejo "${cleanComplexId}".`,
            {
              code: 'complex-mismatch',
              operation: 'fetch_by_id',
              collection: TRANSACTIONS_COLLECTION_NAME,
              complexId: cleanComplexId,
              docId: cleanTxId,
            }
          );
        }

        const record: FinanceRawRecord = { id: snap.id, ...raw };
        if (getFinanceCacheEpoch(cleanComplexId) === startWriteEpoch) {
          sharedEntityStore.upsertEntity({
            complexId: cleanComplexId,
            collection: TRANSACTIONS_COLLECTION_NAME,
            documentId: cleanTxId,
            data: record,
            provenance: 'point_lookup',
            fidelity: 'raw',
            representation: 'firestore_raw',
            updatedAtMs: requestStartedAtMs,
            expectedEpoch: startEntityEpoch,
          });
        }
        return record;
      },
    });
    throwIfAborted(options?.signal);
    return result;
  } catch (err) {
    if ((err as any)?.name === 'AbortError') throw err;
    throw toFinanceQueryError(err, {
      operation: 'fetch_by_id',
      collection: TRANSACTIONS_COLLECTION_NAME,
      complexId: cleanComplexId,
      docId: cleanTxId,
    });
  }
}

/**
 * Lectura puntual acotada de movimientos financieros pertenecientes a una operación específica.
 * Usa igualdad estricta `(complexId == X, operationId == opId)`, comparte resultados en
 * `EntityStore` + `QueryPageStore` y deduplica solicitudes concurrentes en vuelo.
 */
export async function fetchMovementsByOperationId(
  complexId: string,
  operationId: string,
  options?: FinancePointLookupOptions
): Promise<FinanceRawRecord[]> {
  const cleanComplexId = assertValidFinanceComplexId(complexId, 'fetch_by_operation');
  const cleanOpId = assertValidFinanceDocId(
    operationId,
    cleanComplexId,
    FINANCIAL_MOVEMENTS_COLLECTION_NAME,
    'fetch_by_operation'
  );
  throwIfAborted(options?.signal);

  const descriptor = {
    complexId: cleanComplexId,
    collection: FINANCIAL_MOVEMENTS_COLLECTION_NAME,
    namespace: FINANCE_QUERY_NAMESPACES.MOVEMENTS_BY_OPERATION,
    filters: { operationId: cleanOpId },
  };

  if (!options?.forceRefresh && options?.useCache !== false) {
    const existing = sharedQueryPageStore.findQuery(descriptor);
    if (
      existing &&
      existing.completeness === 'complete' &&
      sharedQueryPageStore.isFresh(existing, {
        freshnessTtlMs: options?.freshnessTtlMs ?? DEFAULT_FINANCE_CACHE_TTL_MS,
      })
    ) {
      const strictRes = sharedQueryPageStore.resolveEntriesStrict<FinanceRawRecord>(
        existing.queryKey,
        {
          allowStale: false,
          minFidelity: 'raw',
        }
      );
      if (strictRes.isIntact) {
        return strictRes.items;
      }
    }
  }

  const adapter = options?.adapter ?? defaultFinanceQueryAdapter;
  const dedupeKey = `movements_by_op::${cleanComplexId}::${cleanOpId}`;

  try {
    const records = await sharedInFlightCoordinator.run<FinanceRawRecord[]>({
      scope: adapter,
      key: dedupeKey,
      signal: options?.signal,
      forceNew: options?.forceRefresh,
      abortMessage: 'Consulta de movimientos de operación cancelada.',
      task: async () => {
        const requestStartedAtMs = Date.now();
        const startWriteEpoch = getFinanceCacheEpoch(cleanComplexId);
        const startEntityEpoch = sharedEntityStore.getCollectionEpoch(
          cleanComplexId,
          FINANCIAL_MOVEMENTS_COLLECTION_NAME
        );

        const colRef = adapter.collection(adapter.db, FINANCIAL_MOVEMENTS_COLLECTION_NAME);
        const movQuery = adapter.query(
          colRef,
          adapter.where('complexId', '==', cleanComplexId),
          adapter.where('operationId', '==', cleanOpId)
        );
        const snap = await adapter.getDocs(movQuery);
        const scoped = extractScopedRawRecords(snap.docs, cleanComplexId);

        if (getFinanceCacheEpoch(cleanComplexId) === startWriteEpoch) {
          sharedQueryPageStore.setCompleteResult({
            descriptor,
            docs: scoped,
            completeness: 'complete',
            coverage: { kind: 'point' },
            provenance: 'paged_query',
            fidelity: 'raw',
            representation: 'firestore_raw',
            updatedAtMs: requestStartedAtMs,
            expectedEpoch: startEntityEpoch,
          });
        }
        return scoped;
      },
    });
    throwIfAborted(options?.signal);
    return records;
  } catch (err) {
    if ((err as any)?.name === 'AbortError') throw err;
    throw toFinanceQueryError(err, {
      operation: 'fetch_by_operation',
      collection: FINANCIAL_MOVEMENTS_COLLECTION_NAME,
      complexId: cleanComplexId,
      docId: cleanOpId,
    });
  }
}

export async function fetchMovementById(
  complexId: string,
  movementId: string,
  options?: FinancePointLookupOptions
): Promise<FinanceRawRecord | null> {
  const cleanComplexId = assertValidFinanceComplexId(complexId, 'fetch_by_id');
  const cleanMovId = assertValidFinanceDocId(
    movementId,
    cleanComplexId,
    FINANCIAL_MOVEMENTS_COLLECTION_NAME,
    'fetch_by_id'
  );
  throwIfAborted(options?.signal);

  if (!options?.forceRefresh && options?.useCache !== false) {
    const cached = sharedEntityStore.getEntity<FinanceRawRecord>(
      cleanComplexId,
      FINANCIAL_MOVEMENTS_COLLECTION_NAME,
      cleanMovId,
      {
        freshnessTtlMs: options?.freshnessTtlMs ?? DEFAULT_FINANCE_CACHE_TTL_MS,
        minFidelity: 'raw',
        allowStale: false,
      }
    );
    if (cached) return cached;
  }

  const adapter = options?.adapter ?? defaultFinanceQueryAdapter;
  const dedupeKey = `movement_by_id::${cleanComplexId}::${cleanMovId}`;

  try {
    const result = await sharedInFlightCoordinator.run<FinanceRawRecord | null>({
      scope: adapter,
      key: dedupeKey,
      signal: options?.signal,
      forceNew: options?.forceRefresh,
      abortMessage: 'Consulta puntual de movimiento cancelada.',
      task: async () => {
        const requestStartedAtMs = Date.now();
        const startWriteEpoch = getFinanceCacheEpoch(cleanComplexId);
        const startEntityEpoch = sharedEntityStore.getCollectionEpoch(
          cleanComplexId,
          FINANCIAL_MOVEMENTS_COLLECTION_NAME
        );

        const docRef = adapter.doc(adapter.db, FINANCIAL_MOVEMENTS_COLLECTION_NAME, cleanMovId);
        const snap = await adapter.getDoc(docRef);
        if (!snap.exists()) {
          if (getFinanceCacheEpoch(cleanComplexId) === startWriteEpoch) {
            sharedEntityStore.deleteEntity(
              cleanComplexId,
              FINANCIAL_MOVEMENTS_COLLECTION_NAME,
              cleanMovId,
              'not_found_on_point_lookup'
            );
          }
          return null;
        }

        const raw = snap.data() as Record<string, any> | undefined;
        const docComplexId = String(raw?.complexId ?? '').trim();
        if (!docComplexId || docComplexId !== cleanComplexId) {
          throw new FinanceQueryError(
            `El movimiento "${cleanMovId}" no pertenece al complejo "${cleanComplexId}".`,
            {
              code: 'complex-mismatch',
              operation: 'fetch_by_id',
              collection: FINANCIAL_MOVEMENTS_COLLECTION_NAME,
              complexId: cleanComplexId,
              docId: cleanMovId,
            }
          );
        }

        const record: FinanceRawRecord = { id: snap.id, ...raw };
        if (getFinanceCacheEpoch(cleanComplexId) === startWriteEpoch) {
          sharedEntityStore.upsertEntity({
            complexId: cleanComplexId,
            collection: FINANCIAL_MOVEMENTS_COLLECTION_NAME,
            documentId: cleanMovId,
            data: record,
            provenance: 'point_lookup',
            fidelity: 'raw',
            representation: 'firestore_raw',
            updatedAtMs: requestStartedAtMs,
            expectedEpoch: startEntityEpoch,
          });
        }
        return record;
      },
    });
    throwIfAborted(options?.signal);
    return result;
  } catch (err) {
    if ((err as any)?.name === 'AbortError') throw err;
    throw toFinanceQueryError(err, {
      operation: 'fetch_by_id',
      collection: FINANCIAL_MOVEMENTS_COLLECTION_NAME,
      complexId: cleanComplexId,
      docId: cleanMovId,
    });
  }
}

/**
 * Resuelve una operación puntual por ID reutilizando `EntityStore` cuando existe en caché
 * (y delegando a `fetchOperationById` si se provee `complexId`).
 */
export async function resolveOperationById(
  operationId: string,
  options?: FinancePointLookupOptions & { complexId?: string }
): Promise<FinanceRawRecord | null> {
  const cleanOpId = String(operationId ?? '').trim();
  if (!cleanOpId) return null;
  const cleanComplexId = String(options?.complexId ?? '').trim();
  if (cleanComplexId) {
    return fetchOperationById(cleanComplexId, cleanOpId, options);
  }
  throwIfAborted(options?.signal);

  if (!options?.forceRefresh && options?.useCache !== false) {
    const cached = findCachedOperationById(cleanOpId, undefined, {
      allowStale: false,
      freshnessTtlMs: options?.freshnessTtlMs,
    });
    if (cached) return cached;
  }

  const adapter = options?.adapter ?? defaultFinanceQueryAdapter;
  const dedupeKey = `resolve_op_by_id::${cleanOpId}`;
  const result = await sharedInFlightCoordinator.run<FinanceRawRecord | null>({
    scope: adapter,
    key: dedupeKey,
    signal: options?.signal,
    forceNew: options?.forceRefresh,
    abortMessage: 'Consulta puntual de operación cancelada.',
    task: async () => {
      const requestStartedAtMs = Date.now();
      const docRef = adapter.doc(adapter.db, OPERATIONS_COLLECTION_NAME, cleanOpId);
      const snap = await adapter.getDoc(docRef);
      if (!snap.exists()) return null;
      const raw = snap.data() as Record<string, any> | undefined;
      if (!raw || typeof raw !== 'object') return null;
      const record: FinanceRawRecord = { id: snap.id, ...raw };
      const docComplexId = String(raw.complexId ?? '').trim();
      if (docComplexId && !docComplexId.includes('/')) {
        sharedEntityStore.upsertEntity({
          complexId: docComplexId,
          collection: OPERATIONS_COLLECTION_NAME,
          documentId: cleanOpId,
          data: record,
          provenance: 'point_lookup',
          fidelity: 'raw',
          representation: 'firestore_raw',
          updatedAtMs: requestStartedAtMs,
        });
      }
      return record;
    },
  });
  throwIfAborted(options?.signal);
  return result;
}

/**
 * Verifica si un producto posee ventas históricas usando primero `sharedEntityStore`
 * (`transactions` y `operations` en memoria) y luego una consulta acotada a `/inventory_movements`.
 */
export async function checkProductHasHistoricalSalesWithCache(params: {
  complexId: string;
  productId: string;
  queryInventoryMovementsFallback: () => Promise<boolean>;
}): Promise<boolean> {
  const cleanComplexId = assertValidFinanceComplexId(params.complexId, 'fetch_by_id');
  const productId = String(params.productId ?? '').trim();
  if (!productId) return false;

  const cachedTxs = listCachedFinanceEntities(cleanComplexId, 'transactions');
  if (
    cachedTxs.some(
      (tx: any) =>
        Array.isArray(tx.items) &&
        tx.items.some((it: any) => it.productId === productId || it.id === productId)
    )
  ) {
    return true;
  }

  const cachedOps = listCachedFinanceEntities(cleanComplexId, 'operations');
  if (
    cachedOps.some(
      (op: any) =>
        Array.isArray(op.items) &&
        op.items.some((it: any) => it.productId === productId || it.id === productId)
    )
  ) {
    return true;
  }

  return params.queryInventoryMovementsFallback();
}

export { fetchBookingById };
