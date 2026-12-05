import { sharedInFlightCoordinator } from '../shared/data';
import type { Match } from '../types';
import {
  assertValidComplexId,
  assertValidPageSize,
  BookingQueryError,
  defaultBookingQueryAdapter,
  formatBookingToMatch,
  getCachedUserDetailBookings,
  getComplexCacheEpoch,
  storeUserDetailBookingsCache,
  toBookingQueryError,
  type BookingPageCursor,
  type BookingQueryAdapter,
  type BookingRawRecord,
} from './bookings';

export const DEFAULT_USER_DETAIL_BOOKINGS_FAST_LIMIT = 400;
export const DEFAULT_USER_DETAIL_BOOKINGS_PAGE_SIZE = 200;

const MAX_USER_DETAIL_PAGINATION_PAGES = 150;
const MAX_USER_DETAIL_BOOKINGS_DOCS = 50_000;

export type UserDetailBookingsFetchStrategy =
  | 'user_detail_cache'
  | 'doc_id_fast_bounded'
  | 'doc_id_cursor_paginated';

export interface UserDetailBookingsQueryMetrics {
  docsRead: number;
  pagesFetched: number;
  bookingCount: number;
  fromCache: boolean;
  strategy: UserDetailBookingsFetchStrategy;
  usedOverflowPagination: boolean;
}

export interface FetchUserDetailBookingsParams {
  complexId: string;
  complexDoc?: any;
  pageSize?: number;
  fastLimit?: number;
  forceRefresh?: boolean;
  freshnessTtlMs?: number;
  signal?: AbortSignal;
  adapter?: BookingQueryAdapter;
}

export interface FetchUserDetailBookingsResult {
  bookings: Match[];
  rawDocs: BookingRawRecord[];
  metrics: UserDetailBookingsQueryMetrics;
}

interface InternalUserDetailBookingsPayload {
  rawDocs: BookingRawRecord[];
  docsRead: number;
  pagesFetched: number;
  strategy: Exclude<UserDetailBookingsFetchStrategy, 'user_detail_cache'>;
  usedOverflowPagination: boolean;
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw Object.assign(new Error('Consulta de reservas del perfil de cliente cancelada.'), {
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

async function fetchUserDetailDocIdPage(params: {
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
 * Consulta acotada, bajo demanda y paginada por cursor de las reservas del complejo para
 * `UserDetailModal`:
 * - Solo se ejecuta cuando el modal está abierto (`enabled`), generando 0 lecturas en background.
 * - Reutiliza caché retenida en `bookingQueryCache` (incluyendo caché CRM fresca del complejo si
 *   ya fue hidratada en la misma sesión, con aislamiento estricto por `complexId` e invalidación
 *   coordinada en mutaciones).
 * - Preserva los 6 vectores de identidad, invitados en `players[]`, ambos orígenes (`complejo` y
 *   `jogo`), todos los estados (`confirmado`, `jugado`, `cancelado`) y documentos legacy sin `date`.
 * - Pagina por `(complexId ASC, documentId() ASC)` sin requerir nuevos índices compuestos.
 */
export async function fetchUserDetailBookings(
  params: FetchUserDetailBookingsParams
): Promise<FetchUserDetailBookingsResult> {
  const cleanComplexId = assertValidComplexId(params?.complexId, 'fetch_user_detail_bookings');
  throwIfAborted(params?.signal);

  const pageSize = assertValidPageSize(
    params?.pageSize ?? DEFAULT_USER_DETAIL_BOOKINGS_PAGE_SIZE,
    'fetch_user_detail_bookings',
    cleanComplexId
  );
  const fastLimit = assertValidPageSize(
    params?.fastLimit ?? DEFAULT_USER_DETAIL_BOOKINGS_FAST_LIMIT,
    'fetch_user_detail_bookings',
    cleanComplexId
  );

  if (!params?.forceRefresh) {
    const cached = getCachedUserDetailBookings(cleanComplexId, {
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
          strategy: 'user_detail_cache',
          usedOverflowPagination: false,
        },
      };
    }
  }

  const adapter = params?.adapter ?? defaultBookingQueryAdapter;
  const dedupeKey = `user_detail_bookings::${cleanComplexId}::${fastLimit}::${pageSize}`;

  const payload = await sharedInFlightCoordinator.run<InternalUserDetailBookingsPayload>({
    scope: adapter,
    key: dedupeKey,
    signal: params?.signal,
    forceNew: params?.forceRefresh,
    abortMessage: 'Consulta de reservas del perfil de cliente cancelada.',
    task: async (ctx) => {
      const startEpoch = getComplexCacheEpoch(cleanComplexId);
      try {
        const firstPage = await fetchUserDetailDocIdPage({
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
        const strategy: InternalUserDetailBookingsPayload['strategy'] = hasOverflow
          ? 'doc_id_cursor_paginated'
          : 'doc_id_fast_bounded';

        if (hasOverflow) {
          const maxPages = Math.max(
            MAX_USER_DETAIL_PAGINATION_PAGES,
            Math.ceil(MAX_USER_DETAIL_BOOKINGS_DOCS / pageSize)
          );
          let cursor = firstPage.nextCursor;
          let pageCounter = 1;

          while (cursor && pageCounter < maxPages) {
            if (!ctx.hasActiveWaiters() || ctx.signal.aborted) {
              throw Object.assign(new Error('Consulta de reservas del perfil de cliente cancelada.'), {
                name: 'AbortError',
              });
            }

            const nextPage = await fetchUserDetailDocIdPage({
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
                'El cursor de paginación por ID no avanzó al consultar reservas de UserDetailModal.',
                {
                  code: 'failed-precondition',
                  operation: 'fetch_user_detail_bookings',
                  complexId: cleanComplexId,
                }
              );
            }

            cursor = nextPage.hasMore ? nextPage.nextCursor : null;
          }

          if (cursor) {
            throw new BookingQueryError(
              `Se superó el límite máximo seguro de paginación (${maxPages} páginas) en UserDetailModal.`,
              {
                code: 'failed-precondition',
                operation: 'fetch_user_detail_bookings',
                complexId: cleanComplexId,
              }
            );
          }
        }

        const rawDocs = Array.from(collectedById.values());
        storeUserDetailBookingsCache({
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
          operation: 'fetch_user_detail_bookings',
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
