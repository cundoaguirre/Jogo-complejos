import { sharedInFlightCoordinator } from '../../shared/data';
import type { Match } from '../../types';
import { formatBookingToMatch } from './bookingMapper';
import {
  getCachedFullComplexBookings,
  getComplexCacheEpoch,
  storeFullComplexBookingsCache,
  type FullComplexBookingsConsumer,
} from './bookingQueryCache';
import { defaultBookingQueryAdapter } from './bookingQueries';
import {
  BookingQueryError,
  type BookingPageCursor,
  type BookingQueryAdapter,
  type BookingRawRecord,
} from './bookingQueryTypes';
import {
  assertValidComplexId,
  assertValidPageSize,
  toBookingQueryError,
} from './bookingRangeValidation';

export const DEFAULT_FULL_COMPLEX_BOOKINGS_FAST_LIMIT = 400;
export const DEFAULT_FULL_COMPLEX_BOOKINGS_PAGE_SIZE = 200;

const MAX_FULL_COMPLEX_PAGINATION_PAGES = 250;
const MAX_FULL_COMPLEX_BOOKINGS_DOCS = 50_000;

export type FullComplexBookingsOperation =
  | 'fetch_crm_bookings'
  | 'fetch_user_detail_bookings'
  | 'fetch_analytics_bookings';

export type FullComplexBookingsStrategy =
  | 'shared_complex_cache'
  | 'doc_id_fast_bounded'
  | 'doc_id_cursor_paginated';

export interface FullComplexProgressSnapshot {
  rawDocs: BookingRawRecord[];
  docsRead: number;
  pagesFetched: number;
  completeness: 'partial';
}

export interface FetchFullComplexBookingsParams {
  complexId: string;
  complexDoc?: any;
  consumer: FullComplexBookingsConsumer;
  operation: FullComplexBookingsOperation;
  pageSize?: number;
  fastLimit?: number;
  forceRefresh?: boolean;
  freshnessTtlMs?: number;
  signal?: AbortSignal;
  adapter?: BookingQueryAdapter;
  onPartialProgress?: (snapshot: FullComplexProgressSnapshot & { bookings: Match[] }) => void;
}

export interface FetchFullComplexBookingsResult {
  bookings: Match[];
  rawDocs: BookingRawRecord[];
  docsRead: number;
  pagesFetched: number;
  fromCache: boolean;
  strategy: FullComplexBookingsStrategy;
  usedOverflowPagination: boolean;
  cacheSourceConsumer?: string;
}

interface InternalFullComplexBookingsPayload {
  rawDocs: BookingRawRecord[];
  docsRead: number;
  pagesFetched: number;
  strategy: Exclude<FullComplexBookingsStrategy, 'shared_complex_cache'>;
  usedOverflowPagination: boolean;
}

interface PartialProgressListener {
  complexDoc?: any;
  signal?: AbortSignal;
  callback: (snapshot: FullComplexProgressSnapshot & { bookings: Match[] }) => void;
}

const partialListenersByAdapter = new WeakMap<
  object,
  Map<string, Set<PartialProgressListener>>
>();

function registerPartialListener(
  adapterScope: object,
  dedupeKey: string,
  listener: PartialProgressListener
): () => void {
  let byKey = partialListenersByAdapter.get(adapterScope);
  if (!byKey) {
    byKey = new Map();
    partialListenersByAdapter.set(adapterScope, byKey);
  }
  let listeners = byKey.get(dedupeKey);
  if (!listeners) {
    listeners = new Set();
    byKey.set(dedupeKey, listeners);
  }
  listeners.add(listener);

  return () => {
    const currentMap = partialListenersByAdapter.get(adapterScope);
    const currentSet = currentMap?.get(dedupeKey);
    if (!currentSet) return;
    currentSet.delete(listener);
    if (currentSet.size === 0) {
      currentMap?.delete(dedupeKey);
    }
  };
}

function emitPartialProgress(
  adapterScope: object,
  dedupeKey: string,
  rawDocs: BookingRawRecord[],
  docsRead: number,
  pagesFetched: number
): void {
  const listeners = partialListenersByAdapter.get(adapterScope)?.get(dedupeKey);
  if (!listeners || listeners.size === 0) return;
  for (const listener of Array.from(listeners)) {
    if (listener.signal?.aborted) continue;
    try {
      listener.callback({
        bookings: rawDocs.map((raw) => formatBookingToMatch(raw, undefined, listener.complexDoc)),
        rawDocs,
        docsRead,
        pagesFetched,
        completeness: 'partial',
      });
    } catch {}
  }
}

function throwIfAborted(signal?: AbortSignal, operation?: FullComplexBookingsOperation): void {
  if (signal?.aborted) {
    const label =
      operation === 'fetch_crm_bookings'
        ? 'Consulta de reservas de CRM cancelada.'
        : operation === 'fetch_user_detail_bookings'
          ? 'Consulta de reservas del perfil de cliente cancelada.'
          : 'Consulta de reservas de analíticas cancelada.';
    throw Object.assign(new Error(label), {
      name: 'AbortError',
    });
  }
}

function collectScopedComplexDocs(
  docs: Array<{ id: string; data: () => Record<string, any> | undefined }>,
  complexId: string,
  targetMap: Map<string, BookingRawRecord>
): void {
  for (const d of docs) {
    const docId = String(d?.id || '');
    if (!docId || targetMap.has(docId)) continue;
    const data = typeof d.data === 'function' ? d.data() : undefined;
    if (!data || typeof data !== 'object') continue;
    const docComplexId = String(data.complexId ?? '').trim();
    if (docComplexId !== complexId) continue;
    targetMap.set(docId, { id: docId, ...data });
  }
}

async function fetchDocIdCursorPage(params: {
  adapter: BookingQueryAdapter;
  complexId: string;
  limitCount: number;
  cursor: BookingPageCursor | null;
}): Promise<{
  pageDocs: Array<{ id: string; data: () => Record<string, any> | undefined }>;
  nextCursor: BookingPageCursor | null;
  hasMore: boolean;
  rawDocCount: number;
}> {
  const { adapter, complexId, limitCount, cursor } = params;
  const colRef = adapter.collection(adapter.db, 'bookings');
  const docIdField = (
    typeof adapter.documentId === 'function' ? adapter.documentId() : '__name__'
  ) as any;

  const constraints = [
    adapter.where('complexId', '==', complexId),
    adapter.orderBy(docIdField, 'asc'),
    ...(cursor ? [adapter.startAfter(cursor)] : []),
    adapter.limit(limitCount + 1),
  ];

  const snap = await adapter.getDocs(adapter.query(colRef, ...constraints));
  const hasMore = snap.docs.length > limitCount;
  const pageDocs = hasMore ? snap.docs.slice(0, limitCount) : snap.docs;
  const nextCursor =
    hasMore && pageDocs.length > 0 ? (pageDocs[pageDocs.length - 1] as BookingPageCursor) : null;

  return {
    pageDocs,
    nextCursor,
    hasMore,
    rawDocCount: snap.docs.length,
  };
}

/**
 * Motor compartido de lectura paginada por `(complexId ASC, documentId() ASC)` para instantáneas
 * completas del complejo (`FULL_COMPLEX`), utilizado por CRM, UserDetailModal y Analytics/Retención.
 * - Comparte caché (`BOOKING_QUERY_NAMESPACES.FULL_COMPLEX`) y clave única en `sharedInFlightCoordinator`
 *   para deduplicar llamadas simultáneas entre consumidores distintos.
 * - Preserva reservas canónicas (`complejo` y `jogo`, todos los estados) y legacy sin campo `date`.
 */
export async function fetchFullComplexBookings(
  params: FetchFullComplexBookingsParams
): Promise<FetchFullComplexBookingsResult> {
  const cleanComplexId = assertValidComplexId(params?.complexId, params.operation);
  throwIfAborted(params?.signal, params.operation);

  const pageSize = assertValidPageSize(
    params?.pageSize ?? DEFAULT_FULL_COMPLEX_BOOKINGS_PAGE_SIZE,
    params.operation,
    cleanComplexId
  );
  const fastLimit = assertValidPageSize(
    params?.fastLimit ?? DEFAULT_FULL_COMPLEX_BOOKINGS_FAST_LIMIT,
    params.operation,
    cleanComplexId
  );

  if (!params?.forceRefresh) {
    const cached = getCachedFullComplexBookings(cleanComplexId, {
      operation: params.operation,
      freshnessTtlMs: params?.freshnessTtlMs,
    });
    if (cached.hit) {
      const bookings = cached.rawDocs.map((raw) =>
        formatBookingToMatch(raw, undefined, params?.complexDoc)
      );
      return {
        bookings,
        rawDocs: cached.rawDocs,
        docsRead: 0,
        pagesFetched: 0,
        fromCache: true,
        strategy: 'shared_complex_cache',
        usedOverflowPagination: false,
        cacheSourceConsumer: cached.sourceConsumer,
      };
    }
  }

  const adapter = params?.adapter ?? defaultBookingQueryAdapter;
  const dedupeKey = `full_complex_bookings::${cleanComplexId}::${fastLimit}::${pageSize}`;

  const unregisterPartial =
    typeof params?.onPartialProgress === 'function'
      ? registerPartialListener(adapter, dedupeKey, {
          complexDoc: params?.complexDoc,
          signal: params?.signal,
          callback: params.onPartialProgress,
        })
      : undefined;

  let payload: InternalFullComplexBookingsPayload;
  try {
    payload = await sharedInFlightCoordinator.run<InternalFullComplexBookingsPayload>({
      scope: adapter,
      key: dedupeKey,
      signal: params?.signal,
      forceNew: params?.forceRefresh,
      abortMessage:
        params.operation === 'fetch_crm_bookings'
          ? 'Consulta de reservas de CRM cancelada.'
          : params.operation === 'fetch_user_detail_bookings'
            ? 'Consulta de reservas del perfil de cliente cancelada.'
            : 'Consulta de reservas de analíticas cancelada.',
      task: async (ctx) => {
        const startEpoch = getComplexCacheEpoch(cleanComplexId);
        try {
          const firstPage = await fetchDocIdCursorPage({
            adapter,
            complexId: cleanComplexId,
            limitCount: fastLimit,
            cursor: null,
          });

          let docsRead = firstPage.rawDocCount;
          let pagesFetched = 1;
          const collectedById = new Map<string, BookingRawRecord>();
          collectScopedComplexDocs(firstPage.pageDocs, cleanComplexId, collectedById);

          const hasOverflow = firstPage.hasMore;
          const strategy: InternalFullComplexBookingsPayload['strategy'] = hasOverflow
            ? 'doc_id_cursor_paginated'
            : 'doc_id_fast_bounded';

          if (hasOverflow) {
            emitPartialProgress(
              adapter,
              dedupeKey,
              Array.from(collectedById.values()),
              docsRead,
              pagesFetched
            );

            const maxPages = Math.max(
              MAX_FULL_COMPLEX_PAGINATION_PAGES,
              Math.ceil(MAX_FULL_COMPLEX_BOOKINGS_DOCS / pageSize)
            );
            let cursor = firstPage.nextCursor;
            let pageCounter = 1;

            while (cursor && pageCounter < maxPages) {
              if (!ctx.hasActiveWaiters() || ctx.signal.aborted) {
                throw Object.assign(new Error('Consulta completa de reservas cancelada.'), {
                  name: 'AbortError',
                });
              }

              const nextPage = await fetchDocIdCursorPage({
                adapter,
                complexId: cleanComplexId,
                limitCount: pageSize,
                cursor,
              });
              docsRead += nextPage.rawDocCount;
              pagesFetched += 1;
              pageCounter += 1;

              collectScopedComplexDocs(nextPage.pageDocs, cleanComplexId, collectedById);

              if (
                nextPage.hasMore &&
                nextPage.nextCursor &&
                String(nextPage.nextCursor.id) === String(cursor.id)
              ) {
                throw new BookingQueryError(
                  'El cursor de paginación por ID no avanzó al consultar reservas del complejo.',
                  {
                    code: 'failed-precondition',
                    operation: params.operation,
                    complexId: cleanComplexId,
                  }
                );
              }

              cursor = nextPage.hasMore ? nextPage.nextCursor : null;

              if (cursor) {
                emitPartialProgress(
                  adapter,
                  dedupeKey,
                  Array.from(collectedById.values()),
                  docsRead,
                  pagesFetched
                );
              }
            }

            if (cursor) {
              throw new BookingQueryError(
                `Se superó el límite máximo seguro de paginación (${maxPages} páginas) al consultar reservas del complejo.`,
                {
                  code: 'failed-precondition',
                  operation: params.operation,
                  complexId: cleanComplexId,
                }
              );
            }
          }

          const rawDocs = Array.from(collectedById.values());
          storeFullComplexBookingsCache({
            complexId: cleanComplexId,
            rawDocs,
            completeness: 'complete',
            sourceConsumer: params.consumer,
            operation: params.operation,
            retainedAtMs: Date.now(),
            expectedEpoch: startEpoch,
          });

          return {
            rawDocs,
            docsRead,
            pagesFetched,
            strategy,
            usedOverflowPagination: hasOverflow,
          };
        } catch (err: any) {
          if (err?.name === 'AbortError') {
            throw err;
          }
          throw toBookingQueryError(err, {
            operation: params.operation,
            complexId: cleanComplexId,
          });
        }
      },
    });
  } catch (err: any) {
    if (err?.name === 'AbortError') {
      throw err;
    }
    throw toBookingQueryError(err, {
      operation: params.operation,
      complexId: cleanComplexId,
    });
  } finally {
    unregisterPartial?.();
  }

  throwIfAborted(params?.signal, params.operation);

  const bookings = payload.rawDocs.map((raw) =>
    formatBookingToMatch(raw, undefined, params?.complexDoc)
  );

  return {
    bookings,
    rawDocs: payload.rawDocs,
    docsRead: payload.docsRead,
    pagesFetched: payload.pagesFetched,
    fromCache: false,
    strategy: payload.strategy,
    usedOverflowPagination: payload.usedOverflowPagination,
  };
}
