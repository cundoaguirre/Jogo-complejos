import { sharedInFlightCoordinator } from '../shared/data';
import {
  addMonthsToYmd,
  extractCalendarYmdInTimeZone,
  parseYmdParts,
  resolveTemporalTimeZone,
  type TemporalContext,
} from '../shared/temporal';
import type { Match, User } from '../types';
import {
  assertValidComplexId,
  assertValidPageSize,
  BookingQueryError,
  defaultBookingQueryAdapter,
  formatBookingToMatch,
  getCachedFullComplexBookings,
  getComplexCacheEpoch,
  storeFullComplexBookingsCache,
  toBookingQueryError,
  type BookingPageCursor,
  type BookingQueryAdapter,
  type BookingRawRecord,
} from './bookings';

export const DEFAULT_ANALYTICS_BOOKINGS_FAST_LIMIT = 400;
export const DEFAULT_ANALYTICS_BOOKINGS_PAGE_SIZE = 200;

const MAX_ANALYTICS_PAGINATION_PAGES = 250;
const MAX_ANALYTICS_BOOKINGS_DOCS = 50_000;

export type AnalyticsBookingsFetchStrategy =
  | 'shared_complex_cache'
  | 'doc_id_fast_bounded'
  | 'doc_id_cursor_paginated';

export type AnalyticsBookingsCompleteness = 'partial' | 'complete';

export interface AnalyticsCohortBookingsMetrics {
  docsRead: number;
  pagesFetched: number;
  bookingCount: number;
  fromCache: boolean;
  strategy: AnalyticsBookingsFetchStrategy;
  completeness: AnalyticsBookingsCompleteness;
  usedOverflowPagination: boolean;
  cacheSourceConsumer?: string;
}

export interface AnalyticsCohortProgressSnapshot {
  bookings: Match[];
  rawDocs: BookingRawRecord[];
  docsRead: number;
  pagesFetched: number;
  completeness: AnalyticsBookingsCompleteness;
}

export interface FetchAnalyticsCohortBookingsParams {
  complexId: string;
  complexDoc?: any;
  pageSize?: number;
  fastLimit?: number;
  forceRefresh?: boolean;
  freshnessTtlMs?: number;
  signal?: AbortSignal;
  adapter?: BookingQueryAdapter;
  onPartialProgress?: (snapshot: AnalyticsCohortProgressSnapshot) => void;
}

export interface FetchAnalyticsCohortBookingsResult {
  bookings: Match[];
  rawDocs: BookingRawRecord[];
  metrics: AnalyticsCohortBookingsMetrics;
}

export interface RetentionCohortRow {
  monthKey: string;
  month: string;
  newUsers: number;
  m1: number;
  m2: number;
  m3: number;
}

/**
 * Cálculo determinista y timezone-aware de cohortes de retención mensual.
 * Preserva paridad 100% exacta con el cálculo histórico de `RetentionStats` y `AnalyticsView`:
 * - Soporta usuarios con `created_at` / `acquisitionDate` / `createdAt`.
 * - Soporta reservas canónicas y reservas legacy sin campo `date` (`operationalDate`, `startAt`, `start_time`, `startTime`).
 * - Evalúa `YYYY-MM` en la zona horaria canónica del complejo (`TemporalContext`).
 */
export function computeRetentionCohorts(
  userList: ReadonlyArray<User>,
  bookingList: ReadonlyArray<Match>,
  temporalContext?: TemporalContext
): RetentionCohortRow[] {
  const tz = resolveTemporalTimeZone(temporalContext);
  const monthNames = ['Ene', 'Feb', 'Mar', 'Abr', 'May', 'Jun', 'Jul', 'Ago', 'Sep', 'Oct', 'Nov', 'Dic'];
  const cohortsMap: Record<
    string,
    {
      monthKey: string;
      month: string;
      newUsers: number;
      activeMonths: Record<string, string[]>;
    }
  > = {};

  (userList || []).forEach((u) => {
    const rawDate = (u as any).created_at || (u as any).acquisitionDate || (u as any).createdAt;
    if (!rawDate) return;
    const ymd = extractCalendarYmdInTimeZone(rawDate, tz);
    const parts = ymd ? parseYmdParts(ymd) : null;
    if (!parts) return;
    const joinMonth = `${parts.year}-${String(parts.month).padStart(2, '0')}`;
    if (!cohortsMap[joinMonth]) {
      cohortsMap[joinMonth] = {
        monthKey: joinMonth,
        month: `${monthNames[parts.month - 1]} ${parts.year}`,
        newUsers: 0,
        activeMonths: {},
      };
    }
    cohortsMap[joinMonth].newUsers++;
    if (!cohortsMap[joinMonth].activeMonths[String(u.id)]) {
      cohortsMap[joinMonth].activeMonths[String(u.id)] = [];
    }
  });

  (bookingList || []).forEach((b: any) => {
    const uId = String(b.userId || b.host_id || '');
    if (!uId || uId === '0') return;
    const bDate = b.date || b.operationalDate || b.startAt || b.start_time || b.startTime;
    if (!bDate) return;
    const ymd = extractCalendarYmdInTimeZone(bDate, tz);
    const parts = ymd ? parseYmdParts(ymd) : null;
    if (!parts) return;
    const matchMonth = `${parts.year}-${String(parts.month).padStart(2, '0')}`;

    Object.values(cohortsMap).forEach((c) => {
      if (c.activeMonths[uId] && !c.activeMonths[uId].includes(matchMonth)) {
        c.activeMonths[uId].push(matchMonth);
      }
    });
  });

  const result: RetentionCohortRow[] = Object.values(cohortsMap).map((c) => {
    let m1Count = 0;
    let m2Count = 0;
    let m3Count = 0;

    const getNextMonth = (offset: number) => addMonthsToYmd(`${c.monthKey}-01`, offset).slice(0, 7);

    const m1Key = getNextMonth(1);
    const m2Key = getNextMonth(2);
    const m3Key = getNextMonth(3);

    Object.values(c.activeMonths).forEach((months) => {
      if (months.includes(m1Key)) m1Count++;
      if (months.includes(m2Key)) m2Count++;
      if (months.includes(m3Key)) m3Count++;
    });

    return {
      monthKey: c.monthKey,
      month: c.month,
      newUsers: c.newUsers,
      m1: c.newUsers > 0 ? Math.round((m1Count / c.newUsers) * 100) : 0,
      m2: c.newUsers > 0 ? Math.round((m2Count / c.newUsers) * 100) : 0,
      m3: c.newUsers > 0 ? Math.round((m3Count / c.newUsers) * 100) : 0,
    };
  });

  return result.sort((a, b) => b.monthKey.localeCompare(a.monthKey));
}

interface InternalAnalyticsBookingsPayload {
  rawDocs: BookingRawRecord[];
  docsRead: number;
  pagesFetched: number;
  strategy: Exclude<AnalyticsBookingsFetchStrategy, 'shared_complex_cache'>;
  usedOverflowPagination: boolean;
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw Object.assign(new Error('Consulta de reservas de analíticas cancelada.'), {
      name: 'AbortError',
    });
  }
}

function collectScopedDocs(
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

async function fetchAnalyticsDocIdPage(params: {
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
 * Consulta acotada, bajo demanda y paginada por cursor de reservas del complejo para
 * `RetentionStats` y `AnalyticsView`:
 * - Reutiliza la caché compartida de dominio (`retainedFullComplexByComplex`) si CRM,
 *   `UserDetailModal` u otro consumidor de analíticas ya hidrató la instantánea completa fresca
 *   (`0` lecturas adicionales a Firestore).
 * - Deduplica solicitudes concurrentes en vuelo y soporta cancelación vía `AbortSignal`.
 * - Recupera reservas canónicas (`complejo` y `jogo`, todos los estados) y reservas legacy sin `date`
 *   paginando por `(complexId ASC, documentId() ASC)` sin requerir nuevos índices compuestos.
 * - Distingue explícitamente estados `partial` (mientras pagina lotes) de `complete` (al finalizar),
 *   sin almacenar ni presentar resultados parciales como completos.
 */
export async function fetchAnalyticsCohortBookings(
  params: FetchAnalyticsCohortBookingsParams
): Promise<FetchAnalyticsCohortBookingsResult> {
  const cleanComplexId = assertValidComplexId(params?.complexId, 'fetch_analytics_bookings');
  throwIfAborted(params?.signal);

  const pageSize = assertValidPageSize(
    params?.pageSize ?? DEFAULT_ANALYTICS_BOOKINGS_PAGE_SIZE,
    'fetch_analytics_bookings',
    cleanComplexId
  );
  const fastLimit = assertValidPageSize(
    params?.fastLimit ?? DEFAULT_ANALYTICS_BOOKINGS_FAST_LIMIT,
    'fetch_analytics_bookings',
    cleanComplexId
  );

  if (!params?.forceRefresh) {
    const cached = getCachedFullComplexBookings(cleanComplexId, {
      operation: 'fetch_analytics_bookings',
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
          strategy: 'shared_complex_cache',
          completeness: 'complete',
          usedOverflowPagination: false,
          cacheSourceConsumer: cached.sourceConsumer,
        },
      };
    }
  }

  const adapter = params?.adapter ?? defaultBookingQueryAdapter;
  const dedupeKey = `analytics_bookings::${cleanComplexId}::${fastLimit}::${pageSize}`;

  const payload = await sharedInFlightCoordinator.run<InternalAnalyticsBookingsPayload>({
    scope: adapter,
    key: dedupeKey,
    signal: params?.signal,
    forceNew: params?.forceRefresh,
    abortMessage: 'Consulta de reservas de analíticas cancelada.',
    task: async (ctx) => {
      const startEpoch = getComplexCacheEpoch(cleanComplexId);
      try {
        const firstPage = await fetchAnalyticsDocIdPage({
          adapter,
          complexId: cleanComplexId,
          limitCount: fastLimit,
          cursor: null,
        });

        let docsRead = firstPage.rawDocCount;
        let pagesFetched = 1;
        const collectedById = new Map<string, BookingRawRecord>();
        collectScopedDocs(firstPage.pageDocs, cleanComplexId, collectedById);

        const hasOverflow = firstPage.hasMore;
        const strategy: InternalAnalyticsBookingsPayload['strategy'] = hasOverflow
          ? 'doc_id_cursor_paginated'
          : 'doc_id_fast_bounded';

        if (hasOverflow) {
          if (typeof params?.onPartialProgress === 'function' && !params?.signal?.aborted) {
            const partialRaw = Array.from(collectedById.values());
            params.onPartialProgress({
              bookings: partialRaw.map((raw) => formatBookingToMatch(raw, undefined, params?.complexDoc)),
              rawDocs: partialRaw,
              docsRead,
              pagesFetched,
              completeness: 'partial',
            });
          }

          const maxPages = Math.max(
            MAX_ANALYTICS_PAGINATION_PAGES,
            Math.ceil(MAX_ANALYTICS_BOOKINGS_DOCS / pageSize)
          );
          let cursor = firstPage.nextCursor;
          let pageCounter = 1;

          while (cursor && pageCounter < maxPages) {
            if (!ctx.hasActiveWaiters() || ctx.signal.aborted) {
              throw Object.assign(new Error('Consulta de reservas de analíticas cancelada.'), {
                name: 'AbortError',
              });
            }

            const nextPage = await fetchAnalyticsDocIdPage({
              adapter,
              complexId: cleanComplexId,
              limitCount: pageSize,
              cursor,
            });
            docsRead += nextPage.rawDocCount;
            pagesFetched += 1;
            pageCounter += 1;

            collectScopedDocs(nextPage.pageDocs, cleanComplexId, collectedById);

            if (
              nextPage.hasMore &&
              nextPage.nextCursor &&
              String(nextPage.nextCursor.id) === String(cursor.id)
            ) {
              throw new BookingQueryError(
                'El cursor de paginación por ID no avanzó al consultar reservas para analíticas.',
                {
                  code: 'failed-precondition',
                  operation: 'fetch_analytics_bookings',
                  complexId: cleanComplexId,
                }
              );
            }

            cursor = nextPage.hasMore ? nextPage.nextCursor : null;

            if (cursor && typeof params?.onPartialProgress === 'function' && !params?.signal?.aborted) {
              const partialRaw = Array.from(collectedById.values());
              params.onPartialProgress({
                bookings: partialRaw.map((raw) =>
                  formatBookingToMatch(raw, undefined, params?.complexDoc)
                ),
                rawDocs: partialRaw,
                docsRead,
                pagesFetched,
                completeness: 'partial',
              });
            }
          }

          if (cursor) {
            throw new BookingQueryError(
              `Se superó el límite máximo seguro de paginación (${maxPages} páginas) en analíticas.`,
              {
                code: 'failed-precondition',
                operation: 'fetch_analytics_bookings',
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
          sourceConsumer: 'analytics',
          operation: 'fetch_analytics_bookings',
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
          operation: 'fetch_analytics_bookings',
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
      completeness: 'complete',
      usedOverflowPagination: payload.usedOverflowPagination,
    },
  };
}
