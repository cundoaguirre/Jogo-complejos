import { sharedInFlightCoordinator } from '../../shared/data';
import type { Match } from '../../types';
import { formatBookingToMatch } from './bookingMapper';
import {
  getCachedFullComplexBookings,
  getComplexCacheEpoch,
  storeFullComplexBookingsCache,
  type FullComplexBookingsConsumer,
} from './bookingQueryCache';
import {
  assertValidComplexId,
  assertValidPageSize,
  toBookingQueryError,
} from './bookingRangeValidation';
import {
  BookingQueryError,
  type BookingPageCursor,
  type BookingQueryAdapter,
  type BookingRawRecord,
} from './bookingQueryTypes';

export const DEFAULT_FULL_COMPLEX_BOOKINGS_FAST_LIMIT = 400;
export const DEFAULT_FULL_COMPLEX_BOOKINGS_PAGE_SIZE = 200;
const DEFAULT_MAX_PAGINATION_PAGES = 250;
const DEFAULT_MAX_BOOKINGS_DOCS = 50_000;

export type FullComplexFetchStrategy =
  | 'cache_hit'
  | 'doc_id_fast_bounded'
  | 'doc_id_cursor_paginated';

export interface FullComplexProgressSnapshot {
  bookings: Match[];
  rawDocs: BookingRawRecord[];
  docsRead: number;
  pagesFetched: number;
  completeness: 'partial';
}

export interface FullComplexProgressListenerEntry {
  complexDoc?: any;
  signal?: AbortSignal;
  callback: (snapshot: FullComplexProgressSnapshot) => void;
}

export interface FetchFullComplexBookingsParams {
  complexId: string;
  consumer: FullComplexBookingsConsumer;
  operation: 'fetch_crm_bookings' | 'fetch_user_detail_bookings' | 'fetch_analytics_bookings';
  adapter: BookingQueryAdapter;
  complexDoc?: any;
  pageSize?: number;
  fastLimit?: number;
  maxPagesFloor?: number;
  maxDocsCeiling?: number;
  forceRefresh?: boolean;
  freshnessTtlMs?: number;
  signal?: AbortSignal;
  abortMessage?: string;
  cursorStalledMessage?: string;
  maxPagesExceededMessage?: (maxPages: number) => string;
  onPartialProgress?: (snapshot: FullComplexProgressSnapshot) => void;
}

export interface FetchFullComplexBookingsResult {
  bookings: Match[];
  rawDocs: BookingRawRecord[];
  docsRead: number;
  pagesFetched: number;
  fromCache: boolean;
  strategy: FullComplexFetchStrategy;
  usedOverflowPagination: boolean;
  cacheSourceConsumer?: string;
}

interface InternalFullComplexPayload {
  rawDocs: BookingRawRecord[];
  docsRead: number;
  pagesFetched: number;
  strategy: Exclude<FullComplexFetchStrategy, 'cache_hit'>;
  usedOverflowPagination: boolean;
}

const progressListenersByAdapter = new WeakMap<
  BookingQueryAdapter,
  Map<string, Set<FullComplexProgressListenerEntry>>
>();

function registerProgressListener(
  adapter: BookingQueryAdapter,
  dedupeKey: string,
  entry: FullComplexProgressListenerEntry
): () => void {
  let adapterMap = progressListenersByAdapter.get(adapter);
  if (!adapterMap) {
    adapterMap = new Map<string, Set<FullComplexProgressListenerEntry>>();
    progressListenersByAdapter.set(adapter, adapterMap);
  }
  let listeners = adapterMap.get(dedupeKey);
  if (!listeners) {
    listeners = new Set<FullComplexProgressListenerEntry>();
    adapterMap.set(dedupeKey, listeners);
  }
  listeners.add(entry);
  return () => {
    const currentAdapterMap = progressListenersByAdapter.get(adapter);
    const currentListeners = currentAdapterMap?.get(dedupeKey);
    if (!currentListeners) return;
    currentListeners.delete(entry);
    if (currentListeners.size === 0) {
      currentAdapterMap?.delete(dedupeKey);
    }
  };
}

function emitPartialProgress(
  adapter: BookingQueryAdapter,
  dedupeKey: string,
  partialRaw: BookingRawRecord[],
  docsRead: number,
  pagesFetched: number
): void {
  const listeners = progressListenersByAdapter.get(adapter)?.get(dedupeKey);
  if (!listeners || listeners.size === 0) return;

  for (const listener of Array.from(listeners)) {
    if (listener.signal?.aborted) continue;
    try {
      listener.callback({
        bookings: partialRaw.map((raw) => formatBookingToMatch(raw, undefined, listener.complexDoc)),
        rawDocs: partialRaw,
        docsRead,
        pagesFetched,
        completeness: 'partial',
      });
    } catch {}
  }
}

function throwIfAborted(signal: AbortSignal | undefined, message: string): void {
  if (signal?.aborted) {
    throw Object.assign(new Error(message), { name: 'AbortError' });
  }
}

function collectScopedBookingDocs(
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

async function fetchComplexBookingsDocIdPage(params: {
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
 * Infraestructura compartida y consolidada de paginación por `(complexId ASC, documentId() ASC)`
 * sobre `/bookings` para consumidores históricos del complejo (CRM, UserDetailModal, Analytics).
 * - Reutiliza caché compartida `FULL_COMPLEX` (`0` lecturas en hit).
 * - Unifica clave en vuelo por adaptador/complejo/parámetros para deduplicar lecturas concurrentes
 *   incluso entre módulos distintos (p. ej. CRM + UserDetail + Analytics abriendo al mismo tiempo).
 * - Soporta notificaciones `onPartialProgress` por suscriptor sin duplicar queries en Firestore.
 */
export async function fetchFullComplexBookingsPaginated(
  params: FetchFullComplexBookingsParams
): Promise<FetchFullComplexBookingsResult> {
  const cleanComplexId = assertValidComplexId(params?.complexId, params.operation);
  const abortMessage = params.abortMessage ?? 'Consulta de reservas del complejo cancelada.';
  throwIfAborted(params?.signal, abortMessage);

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
        strategy: 'cache_hit',
        usedOverflowPagination: false,
        cacheSourceConsumer: cached.sourceConsumer,
      };
    }
  }

  const adapter = params.adapter;
  const dedupeKey = `full_complex_bookings::${cleanComplexId}::${fastLimit}::${pageSize}`;
  const unregisterProgress =
    typeof params?.onPartialProgress === 'function'
      ? registerProgressListener(adapter, dedupeKey, {
          complexDoc: params.complexDoc,
          signal: params.signal,
          callback: params.onPartialProgress,
        })
      : null;

  try {
    const payload = await sharedInFlightCoordinator.run<InternalFullComplexPayload>({
      scope: adapter,
      key: dedupeKey,
      signal: params?.signal,
      forceNew: params?.forceRefresh,
      abortMessage,
      task: async (ctx) => {
        const startEpoch = getComplexCacheEpoch(cleanComplexId);
        try {
          const firstPage = await fetchComplexBookingsDocIdPage({
            adapter,
            complexId: cleanComplexId,
            limitCount: fastLimit,
            cursor: null,
          });

          let docsRead = firstPage.rawDocCount;
          let pagesFetched = 1;
          const collectedById = new Map<string, BookingRawRecord>();
          collectScopedBookingDocs(firstPage.pageDocs, cleanComplexId, collectedById);

          const hasOverflow = firstPage.hasMore;
          const strategy: InternalFullComplexPayload['strategy'] = hasOverflow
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

            const maxPagesFloor = params.maxPagesFloor ?? DEFAULT_MAX_PAGINATION_PAGES;
            const maxDocsCeiling = params.maxDocsCeiling ?? DEFAULT_MAX_BOOKINGS_DOCS;
            const maxPages = Math.max(maxPagesFloor, Math.ceil(maxDocsCeiling / pageSize));
            let cursor = firstPage.nextCursor;
            let pageCounter = 1;

            while (cursor && pageCounter < maxPages) {
              if (!ctx.hasActiveWaiters() || ctx.signal.aborted) {
                throw Object.assign(new Error(abortMessage), {
                  name: 'AbortError',
                });
              }

              const nextPage = await fetchComplexBookingsDocIdPage({
                adapter,
                complexId: cleanComplexId,
                limitCount: pageSize,
                cursor,
              });
              docsRead += nextPage.rawDocCount;
              pagesFetched += 1;
              pageCounter += 1;

              collectScopedBookingDocs(nextPage.pageDocs, cleanComplexId, collectedById);

              if (
                nextPage.hasMore &&
                nextPage.nextCursor &&
                String(nextPage.nextCursor.id) === String(cursor.id)
              ) {
                throw new BookingQueryError(
                  params.cursorStalledMessage ??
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
                params.maxPagesExceededMessage
                  ? params.maxPagesExceededMessage(maxPages)
                  : `Se superó el límite máximo seguro de paginación (${maxPages} páginas).`,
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

    throwIfAborted(params?.signal, abortMessage);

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
  } finally {
    if (unregisterProgress) {
      unregisterProgress();
    }
  }
}
