import { sharedInFlightCoordinator } from '../shared/data';
import type { Match } from '../types';
import {
  assertValidComplexId,
  assertValidPageSize,
  BookingQueryError,
  defaultBookingQueryAdapter,
  formatBookingToMatch,
  getCachedCrmComplexBookings,
  getComplexCacheEpoch,
  storeCrmComplexBookingsCache,
  toBookingQueryError,
  type BookingPageCursor,
  type BookingQueryAdapter,
  type BookingRawRecord,
} from './bookings';

export const DEFAULT_CRM_BOOKINGS_FAST_LIMIT = 400;
export const DEFAULT_CRM_BOOKINGS_PAGE_SIZE = 200;

const MAX_CRM_PAGINATION_PAGES = 150;
const MAX_CRM_BOOKINGS_DOCS = 50_000;

export type CrmBookingsFetchStrategy =
  | 'crm_cache'
  | 'doc_id_fast_bounded'
  | 'doc_id_cursor_paginated';

export interface CrmBookingsQueryMetrics {
  docsRead: number;
  pagesFetched: number;
  bookingCount: number;
  fromCache: boolean;
  strategy: CrmBookingsFetchStrategy;
  usedOverflowPagination: boolean;
}

export interface FetchCrmComplexBookingsParams {
  complexId: string;
  complexDoc?: any;
  pageSize?: number;
  fastLimit?: number;
  forceRefresh?: boolean;
  freshnessTtlMs?: number;
  signal?: AbortSignal;
  adapter?: BookingQueryAdapter;
}

export interface FetchCrmComplexBookingsResult {
  bookings: Match[];
  rawDocs: BookingRawRecord[];
  metrics: CrmBookingsQueryMetrics;
}

interface InternalCrmBookingsPayload {
  rawDocs: BookingRawRecord[];
  docsRead: number;
  pagesFetched: number;
  strategy: Exclude<CrmBookingsFetchStrategy, 'crm_cache'>;
  usedOverflowPagination: boolean;
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw Object.assign(new Error('Consulta de reservas de CRM cancelada.'), {
      name: 'AbortError',
    });
  }
}

function collectComplexDocsFromSnapshot(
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

async function fetchCrmDocIdPage(params: {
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
 * Consulta acotada, determinista y paginada de todas las reservas de un complejo para CRM:
 * - Reutiliza caché retenida de CRM en `bookingQueryCache` cuando está fresca (`0` lecturas).
 * - Deduplica solicitudes concurrentes en vuelo sobre el mismo adaptador.
 * - Pagina por `(complexId ASC, documentId() ASC)` sin requerir nuevos índices compuestos
 *   y recuperando el 100% de reservas canónicas (`complejo` y `jogo`, activas, jugadas,
 *   canceladas, futuras e históricas) + reservas legacy sin campo `date`.
 * - En `<= fastLimit` documentos completa en 1 sola página sin lecturas duplicadas; en overflow
 *   continúa desde el cursor de la página 1 sin descartar los documentos ya leídos.
 */
export async function fetchCrmComplexBookings(
  params: FetchCrmComplexBookingsParams
): Promise<FetchCrmComplexBookingsResult> {
  const cleanComplexId = assertValidComplexId(params?.complexId, 'fetch_crm_bookings');
  throwIfAborted(params?.signal);

  const pageSize = assertValidPageSize(
    params?.pageSize ?? DEFAULT_CRM_BOOKINGS_PAGE_SIZE,
    'fetch_crm_bookings',
    cleanComplexId
  );
  const fastLimit = assertValidPageSize(
    params?.fastLimit ?? DEFAULT_CRM_BOOKINGS_FAST_LIMIT,
    'fetch_crm_bookings',
    cleanComplexId
  );

  if (!params?.forceRefresh) {
    const cached = getCachedCrmComplexBookings(cleanComplexId, {
      freshnessTtlMs: params?.freshnessTtlMs,
    });
    if (cached.hit) {
      const bookings = cached.rawDocs.map((raw) =>
        formatBookingToMatch(raw, undefined, params?.complexDoc)
      );
      return {
        bookings,
        rawDocs: cached.rawDocs,
        metrics: {
          docsRead: 0,
          pagesFetched: 0,
          bookingCount: bookings.length,
          fromCache: true,
          strategy: 'crm_cache',
          usedOverflowPagination: false,
        },
      };
    }
  }

  const adapter = params?.adapter ?? defaultBookingQueryAdapter;
  const dedupeKey = `crm_bookings::${cleanComplexId}::${fastLimit}::${pageSize}`;

  const payload = await sharedInFlightCoordinator.run<InternalCrmBookingsPayload>({
    scope: adapter,
    key: dedupeKey,
    signal: params?.signal,
    forceNew: params?.forceRefresh,
    abortMessage: 'Consulta de reservas de CRM cancelada.',
    task: async (ctx) => {
      const startEpoch = getComplexCacheEpoch(cleanComplexId);
      try {
        const firstPage = await fetchCrmDocIdPage({
          adapter,
          complexId: cleanComplexId,
          limitCount: fastLimit,
          cursor: null,
        });

        let docsRead = firstPage.rawDocCount;
        let pagesFetched = 1;
        const collectedById = new Map<string, BookingRawRecord>();
        collectComplexDocsFromSnapshot(firstPage.pageDocs, cleanComplexId, collectedById);

        const hasOverflow = firstPage.hasMore;
        const strategy: InternalCrmBookingsPayload['strategy'] = hasOverflow
          ? 'doc_id_cursor_paginated'
          : 'doc_id_fast_bounded';

        if (hasOverflow) {
          const maxPages = Math.max(
            MAX_CRM_PAGINATION_PAGES,
            Math.ceil(MAX_CRM_BOOKINGS_DOCS / pageSize)
          );
          let cursor = firstPage.nextCursor;
          let pageCounter = 1;

          while (cursor && pageCounter < maxPages) {
            if (!ctx.hasActiveWaiters() || ctx.signal.aborted) {
              throw Object.assign(new Error('Consulta de reservas de CRM cancelada.'), {
                name: 'AbortError',
              });
            }

            const nextPage = await fetchCrmDocIdPage({
              adapter,
              complexId: cleanComplexId,
              limitCount: pageSize,
              cursor,
            });
            docsRead += nextPage.rawDocCount;
            pagesFetched += 1;
            pageCounter += 1;

            collectComplexDocsFromSnapshot(nextPage.pageDocs, cleanComplexId, collectedById);

            if (
              nextPage.hasMore &&
              nextPage.nextCursor &&
              String(nextPage.nextCursor.id) === String(cursor.id)
            ) {
              throw new BookingQueryError(
                'El cursor de paginación por ID no avanzó al consultar reservas de CRM.',
                {
                  code: 'failed-precondition',
                  operation: 'fetch_crm_bookings',
                  complexId: cleanComplexId,
                }
              );
            }

            cursor = nextPage.hasMore ? nextPage.nextCursor : null;
          }

          if (cursor) {
            throw new BookingQueryError(
              `Se superó el límite máximo seguro de paginación (${maxPages} páginas) en CRM.`,
              {
                code: 'failed-precondition',
                operation: 'fetch_crm_bookings',
                complexId: cleanComplexId,
              }
            );
          }
        }

        const rawDocs = Array.from(collectedById.values());
        storeCrmComplexBookingsCache({
          complexId: cleanComplexId,
          rawDocs,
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
          operation: 'fetch_crm_bookings',
          complexId: cleanComplexId,
        });
      }
    },
  });

  throwIfAborted(params?.signal);

  const bookings = payload.rawDocs.map((raw) =>
    formatBookingToMatch(raw, undefined, params?.complexDoc)
  );

  return {
    bookings,
    rawDocs: payload.rawDocs,
    metrics: {
      docsRead: payload.docsRead,
      pagesFetched: payload.pagesFetched,
      bookingCount: bookings.length,
      fromCache: false,
      strategy: payload.strategy,
      usedOverflowPagination: payload.usedOverflowPagination,
    },
  };
}
