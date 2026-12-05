import {
  doc as firestoreDoc,
  serverTimestamp as firestoreServerTimestamp,
  writeBatch as firestoreWriteBatch,
} from 'firebase/firestore';
import {
  addDaysToYmd,
  DEFAULT_COMPLEX_TIMEZONE,
  extractCalendarYmdInTimeZone,
  formatYmd,
  getComplexDayBoundsUtcMs,
  getTodayYmdInTimeZone,
  getWeekdayIndexFromYmd,
  normalizeComplexSchedule,
  parseYmdParts,
  resolveBookingTemporal,
  resolveTemporalTimeZone,
  type BookingTemporalContext,
  type TemporalContext,
} from '../shared/temporal';
import type { Match, User } from '../types';
import {
  BookingQueryError,
  defaultBookingQueryAdapter,
  formatBookingToMatch,
  getCachedBillingJogoBookings,
  getCachedBookingsCoveringRange,
  getComplexCacheEpoch,
  markBookingsCacheStale,
  storeBillingJogoBookingsCache,
  toBookingQueryError,
  assertValidComplexId,
  assertValidDateRange,
  assertValidPageSize,
  type BookingBatchWriteAdapter,
  type BookingPageCursor,
  type BookingQueryAdapter,
  type BookingQueryDateRange,
  type BookingRawRecord,
} from './bookings';
import { db } from './firebase';
import {
  calculateWeeklyObligations,
  computeClosedWeeklyPeriods,
  extractNormalizedErpObligations,
  getSyncedBookingIdsSet,
  isPeriodClosed,
  selectPlayedBookingIdsToSync,
  type WeeklyPaymentObligation,
} from './weeklyBilling';

export const DEFAULT_WEEKLY_BILLING_FAST_LIMIT = 400;
export const DEFAULT_WEEKLY_BILLING_PAGE_SIZE = 200;
export const DEFAULT_PLAYED_SYNC_FAST_LIMIT = 400;
export const DEFAULT_PLAYED_SYNC_PAGE_SIZE = 200;
export const PLAYED_SYNC_BATCH_CHUNK_SIZE = 400;
export const PLAYED_SYNC_ELIGIBLE_STATUSES = ['confirmado', 'confirmed', 'activa'] as const;

const MAX_PAGINATION_PAGES = 100;
const MAX_OVERFLOW_PAGINATION_DOCS = 50_000;

export const defaultBookingBatchWriteAdapter: BookingBatchWriteAdapter = {
  db,
  doc: firestoreDoc as BookingBatchWriteAdapter['doc'],
  writeBatch: firestoreWriteBatch as BookingBatchWriteAdapter['writeBatch'],
  serverTimestamp: firestoreServerTimestamp as BookingBatchWriteAdapter['serverTimestamp'],
};

export interface ClosedWeeklyPeriodSummary {
  startDateStr: string;
  endDateStr: string;
  dueDateStr: string;
  endTimestampMs: number;
}

export interface ClosedWeeklyPeriodsContext {
  hasClosedPeriods: boolean;
  reason:
    | 'ok'
    | 'missing_complex'
    | 'inactive_status'
    | 'missing_activation'
    | 'no_closed_periods';
  timeZone: string;
  minStartDate: string | null;
  maxEndDate: string | null;
  periods: ClosedWeeklyPeriodSummary[];
}

export type WeeklyBillingFetchStrategy =
  | 'no_closed_periods'
  | 'booking_query_cache'
  | 'billing_cache'
  | 'source_jogo_bounded'
  | 'doc_id_cursor_paginated';

export interface WeeklyBillingQueryMetrics {
  docsRead: number;
  pagesFetched: number;
  fromCache: boolean;
  strategy: WeeklyBillingFetchStrategy;
  usedOverflowPagination: boolean;
}

export interface FetchClosedPeriodJogoBookingsParams {
  complexId: string;
  startDate: string;
  endDate: string;
  complexDoc?: any;
  users?: User[];
  pageSize?: number;
  fastLimit?: number;
  forceRefresh?: boolean;
  freshnessTtlMs?: number;
  signal?: AbortSignal;
  adapter?: BookingQueryAdapter;
}

export interface FetchClosedPeriodJogoBookingsResult {
  bookings: Match[];
  rawDocs: BookingRawRecord[];
  range: BookingQueryDateRange;
  metrics: WeeklyBillingQueryMetrics;
}

export interface CalculateWeeklyObligationsFromFirestoreParams {
  complexId: string;
  complexDoc: any;
  now?: Date;
  subcollectionObligations?: any[];
  users?: User[];
  pageSize?: number;
  fastLimit?: number;
  forceRefresh?: boolean;
  freshnessTtlMs?: number;
  signal?: AbortSignal;
  adapter?: BookingQueryAdapter;
}

export interface CalculateWeeklyObligationsFromFirestoreResult {
  obligations: WeeklyPaymentObligation[];
  bookings: Match[];
  periodContext: ClosedWeeklyPeriodsContext;
  metrics: WeeklyBillingQueryMetrics;
}

export type PlayedSyncFetchStrategy =
  | 'skipped_empty_complex'
  | 'status_equality_bounded'
  | 'overflow_doc_id_cursor_paginated';

export interface SyncPlayedBookingsQueryMetrics {
  docsRead: number;
  pagesFetched: number;
  candidateCount: number;
  eligibleCount: number;
  updatedCount: number;
  failedCount: number;
  strategy: PlayedSyncFetchStrategy;
  usedOverflowPagination: boolean;
}

export interface FetchCandidateBookingsForPlayedSyncParams {
  complexId: string;
  temporalContext?: BookingTemporalContext | any;
  now?: Date;
  maxDate?: string;
  pageSize?: number;
  fastLimit?: number;
  signal?: AbortSignal;
  adapter?: BookingQueryAdapter;
}

export interface FetchCandidateBookingsForPlayedSyncResult {
  candidates: Match[];
  upperDateBound: string;
  metrics: Omit<SyncPlayedBookingsQueryMetrics, 'eligibleCount' | 'updatedCount' | 'failedCount'>;
}

export interface SyncPlayedBookingsFromFirestoreParams {
  complexId: string;
  temporalContext?: BookingTemporalContext | any;
  now?: Date;
  maxDate?: string;
  pageSize?: number;
  fastLimit?: number;
  signal?: AbortSignal;
  adapter?: BookingQueryAdapter;
  batchAdapter?: BookingBatchWriteAdapter;
  syncedIds?: Set<string>;
  markCacheStaleOnWrite?: boolean;
  throwOnWriteError?: boolean;
}

export interface SyncPlayedBookingsFromFirestoreResult {
  syncedCount: number;
  updatedIds: string[];
  nextPendingEndAtMs: number | null;
  writeError: unknown | null;
  metrics: SyncPlayedBookingsQueryMetrics;
}

function throwIfAborted(signal?: AbortSignal, message = 'Operación de reservas cancelada.'): void {
  if (signal?.aborted) {
    throw Object.assign(new Error(message), { name: 'AbortError' });
  }
}

function awaitWithAbortSignal<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) {
    return Promise.reject(
      Object.assign(new Error('Operación de reservas cancelada.'), { name: 'AbortError' })
    );
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      reject(Object.assign(new Error('Operación de reservas cancelada.'), { name: 'AbortError' }));
    };
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (val) => {
        signal.removeEventListener('abort', onAbort);
        resolve(val);
      },
      (err) => {
        signal.removeEventListener('abort', onAbort);
        reject(err);
      }
    );
  });
}

function assertValidFastLimit(
  fastLimit: number | undefined,
  defaultLimit: number,
  operation: 'fetch_weekly_billing' | 'sync_played_bookings',
  complexId: string
): number {
  if (fastLimit === undefined || fastLimit === null) {
    return defaultLimit;
  }
  return assertValidPageSize(fastLimit, operation, complexId);
}

interface DocIdCursorPageResult {
  rawRecords: BookingRawRecord[];
  nextCursor: BookingPageCursor | null;
  hasMore: boolean;
  rawDocCount: number;
}

/**
 * Pagina de forma acotada y determinista las reservas de un complejo ordenadas por ID de documento (`documentId()`).
 * Utiliza únicamente el índice automático de campo único `complexId` (`(complexId ASC, __name__ ASC)`),
 * por lo que no requiere índices compuestos adicionales y recupera tanto reservas canónicas con `date`
 * como reservas legacy sin `date` (`startAt` Timestamp únicamente).
 */
async function fetchComplexBookingsDocIdPage(params: {
  adapter: BookingQueryAdapter;
  complexId: string;
  pageSize: number;
  cursor: BookingPageCursor | null;
}): Promise<DocIdCursorPageResult> {
  const { adapter, complexId, pageSize, cursor } = params;
  const colRef = adapter.collection(adapter.db, 'bookings');
  const docIdField = (
    typeof adapter.documentId === 'function' ? adapter.documentId() : '__name__'
  ) as any;

  const constraints = [
    adapter.where('complexId', '==', complexId),
    adapter.orderBy(docIdField, 'asc'),
    ...(cursor ? [adapter.startAfter(cursor)] : []),
    adapter.limit(pageSize + 1),
  ];

  const snap = await adapter.getDocs(adapter.query(colRef, ...constraints));
  const hasMore = snap.docs.length > pageSize;
  const pageDocs = hasMore ? snap.docs.slice(0, pageSize) : snap.docs;
  const nextCursor =
    hasMore && pageDocs.length > 0 ? (pageDocs[pageDocs.length - 1] as BookingPageCursor) : null;

  const seenIds = new Set<string>();
  const rawRecords: BookingRawRecord[] = [];

  for (const d of pageDocs) {
    const docId = String(d?.id || '');
    if (!docId || seenIds.has(docId)) continue;
    const data = typeof d.data === 'function' ? d.data() : undefined;
    if (!data || typeof data !== 'object') continue;
    const docComplexId = String(data.complexId ?? '').trim();
    if (docComplexId !== complexId) continue;
    seenIds.add(docId);
    rawRecords.push({ id: docId, ...data });
  }

  return {
    rawRecords,
    nextCursor,
    hasMore,
    rawDocCount: snap.docs.length,
  };
}

/**
 * Resuelve de forma pura (0 lecturas Firestore) si el complejo tiene períodos semanales
 * cerrados elegibles para Carril B (Turnos de Jogo) y sus límites mínimo y máximo YYYY-MM-DD.
 */
export function resolveClosedWeeklyPeriodsContext(
  complexId: string,
  complexDoc: any,
  now: Date = new Date(),
  subcollectionObligations: any[] = []
): ClosedWeeklyPeriodsContext {
  const tz = resolveTemporalTimeZone(complexDoc as TemporalContext);

  if (!complexId || !complexDoc) {
    return {
      hasClosedPeriods: false,
      reason: 'missing_complex',
      timeZone: tz,
      minStartDate: null,
      maxEndDate: null,
      periods: [],
    };
  }

  const rawStatus = (complexDoc.clientStatus || '').toString().toLowerCase().trim();
  if (rawStatus !== 'active') {
    return {
      hasClosedPeriods: false,
      reason: 'inactive_status',
      timeZone: tz,
      minStartDate: null,
      maxEndDate: null,
      periods: [],
    };
  }

  const activatedAt = complexDoc.activatedAt || complexDoc.activationDate || complexDoc.createdAt;
  if (
    !activatedAt &&
    !complexDoc.paymentObligations &&
    !complexDoc.paymentPeriods &&
    subcollectionObligations.length === 0
  ) {
    return {
      hasClosedPeriods: false,
      reason: 'missing_activation',
      timeZone: tz,
      minStartDate: null,
      maxEndDate: null,
      periods: [],
    };
  }

  const erpMap = extractNormalizedErpObligations(complexDoc, subcollectionObligations);
  const closedPeriods = activatedAt ? computeClosedWeeklyPeriods(activatedAt, now, tz) : [];

  const uniquePeriods = new Map<string, ClosedWeeklyPeriodSummary>();
  const endDateToKey = new Map<string, string>();

  for (const p of closedPeriods) {
    const key = `${p.startDateStr}_${p.endDateStr}`;
    uniquePeriods.set(key, p);
    endDateToKey.set(p.endDateStr, key);
  }

  for (const [periodKey, erpItem] of erpMap.entries()) {
    const existingKey = uniquePeriods.has(periodKey)
      ? periodKey
      : endDateToKey.get(erpItem.endDateStr);
    if (!existingKey) {
      if (isPeriodClosed(erpItem.endDateStr, now, tz)) {
        const parsedEnd = parseYmdParts(erpItem.endDateStr);
        if (parsedEnd) {
          const endYmd = formatYmd(parsedEnd.year, parsedEnd.month, parsedEnd.day);
          const dueDateStr = erpItem.dueDateStr || addDaysToYmd(endYmd, 1);
          const endMs = getComplexDayBoundsUtcMs(endYmd, tz).endMs;
          uniquePeriods.set(periodKey, {
            startDateStr: erpItem.startDateStr,
            endDateStr: erpItem.endDateStr,
            dueDateStr,
            endTimestampMs: endMs,
          });
          endDateToKey.set(erpItem.endDateStr, periodKey);
        }
      }
    } else if (existingKey !== periodKey) {
      const old = uniquePeriods.get(existingKey)!;
      uniquePeriods.delete(existingKey);
      uniquePeriods.set(periodKey, {
        startDateStr: erpItem.startDateStr,
        endDateStr: erpItem.endDateStr,
        dueDateStr: erpItem.dueDateStr || old.dueDateStr,
        endTimestampMs: old.endTimestampMs,
      });
      endDateToKey.set(erpItem.endDateStr, periodKey);
    }
  }

  const closedList = Array.from(uniquePeriods.values()).filter((p) =>
    isPeriodClosed(p.endDateStr, now, tz)
  );

  if (closedList.length === 0) {
    return {
      hasClosedPeriods: false,
      reason: 'no_closed_periods',
      timeZone: tz,
      minStartDate: null,
      maxEndDate: null,
      periods: [],
    };
  }

  let minStartDate = closedList[0].startDateStr;
  let maxEndDate = closedList[0].endDateStr;
  for (const p of closedList) {
    if (p.startDateStr < minStartDate) minStartDate = p.startDateStr;
    if (p.endDateStr > maxEndDate) maxEndDate = p.endDateStr;
  }

  return {
    hasClosedPeriods: true,
    reason: 'ok',
    timeZone: tz,
    minStartDate,
    maxEndDate,
    periods: closedList,
  };
}

interface InternalWeeklyBillingPayload {
  rawDocs: BookingRawRecord[];
  docsRead: number;
  pagesFetched: number;
  strategy: Exclude<WeeklyBillingFetchStrategy, 'no_closed_periods' | 'booking_query_cache' | 'billing_cache'>;
  usedOverflowPagination: boolean;
}

const inFlightWeeklyJogoFetches = new WeakMap<
  BookingQueryAdapter,
  Map<string, Promise<InternalWeeklyBillingPayload>>
>();

/**
 * Obtiene únicamente las reservas `createdSource === 'jogo'` relevantes para los períodos cerrados
 * del complejo activo, usando:
 * 1) Reutilización de caché existente (`bookingQueryCache` y `billing_cache`) -> 0 lecturas.
 * 2) Consulta acotada `(complexId == X, createdSource == 'jogo', limit(fastLimit + 1))`
 *    sin requerir índices compuestos adicionales y preservando reservas Timestamp-only/sin `date`.
 * 3) Paginación determinista por cursor (`fetchBookingsPage` sobre `(complexId, date)`) ante overflow
 *    para no perder reservas históricas sin degradar nunca a descargas completas.
 */
export async function fetchClosedPeriodJogoBookings(
  params: FetchClosedPeriodJogoBookingsParams
): Promise<FetchClosedPeriodJogoBookingsResult> {
  const cleanComplexId = assertValidComplexId(params?.complexId, 'fetch_weekly_billing');
  const range = assertValidDateRange(
    params?.startDate,
    params?.endDate,
    'fetch_weekly_billing',
    cleanComplexId
  );
  throwIfAborted(params?.signal);

  const pageSize = assertValidPageSize(
    params?.pageSize ?? DEFAULT_WEEKLY_BILLING_PAGE_SIZE,
    'fetch_weekly_billing',
    cleanComplexId
  );
  const fastLimit = assertValidFastLimit(
    params?.fastLimit,
    DEFAULT_WEEKLY_BILLING_FAST_LIMIT,
    'fetch_weekly_billing',
    cleanComplexId
  );

  if (!params?.forceRefresh) {
    const coveredByRangeCache = getCachedBookingsCoveringRange(
      cleanComplexId,
      range.startDate,
      range.endDate,
      {
        users: params?.users,
        freshnessTtlMs: params?.freshnessTtlMs,
      }
    );
    if (coveredByRangeCache.coverage.isComplete) {
      const jogoMatches = coveredByRangeCache.bookings.filter(
        (b) => b && b.createdSource === 'jogo'
      );
      return {
        bookings: jogoMatches,
        rawDocs: jogoMatches as BookingRawRecord[],
        range,
        metrics: {
          docsRead: 0,
          pagesFetched: 0,
          fromCache: true,
          strategy: 'booking_query_cache',
          usedOverflowPagination: false,
        },
      };
    }

    const cachedBilling = getCachedBillingJogoBookings(cleanComplexId, range, {
      freshnessTtlMs: params?.freshnessTtlMs,
    });
    if (cachedBilling.hit) {
      const mapped = cachedBilling.rawDocs.map((raw) =>
        formatBookingToMatch(raw, params?.users, params?.complexDoc)
      );
      return {
        bookings: mapped,
        rawDocs: cachedBilling.rawDocs,
        range,
        metrics: {
          docsRead: 0,
          pagesFetched: 0,
          fromCache: true,
          strategy: 'billing_cache',
          usedOverflowPagination: false,
        },
      };
    }
  }

  const adapter = params?.adapter ?? defaultBookingQueryAdapter;
  const dedupeKey = `${cleanComplexId}::${range.startDate}::${range.endDate}::${fastLimit}::${pageSize}`;

  let adapterMap = inFlightWeeklyJogoFetches.get(adapter);
  if (!adapterMap) {
    adapterMap = new Map<string, Promise<InternalWeeklyBillingPayload>>();
    inFlightWeeklyJogoFetches.set(adapter, adapterMap);
  }

  let sharedPromise = params?.forceRefresh ? undefined : adapterMap.get(dedupeKey);
  if (!sharedPromise) {
    const startEpoch = getComplexCacheEpoch(cleanComplexId);
    sharedPromise = (async (): Promise<InternalWeeklyBillingPayload> => {
      try {
        const colRef = adapter.collection(adapter.db, 'bookings');
        const fastQuery = adapter.query(
          colRef,
          adapter.where('complexId', '==', cleanComplexId),
          adapter.where('createdSource', '==', 'jogo'),
          adapter.limit(fastLimit + 1)
        );
        const fastSnap = await adapter.getDocs(fastQuery);
        let docsRead = fastSnap.docs.length;
        let pagesFetched = 1;

        const collectedById = new Map<string, BookingRawRecord>();
        for (const d of fastSnap.docs) {
          const data = typeof d.data === 'function' ? d.data() : undefined;
          if (!data || typeof data !== 'object') continue;
          const docComplexId = String(data.complexId ?? '').trim();
          if (docComplexId !== cleanComplexId) continue;
          if (data.createdSource !== 'jogo') continue;
          collectedById.set(String(d.id), { id: String(d.id), ...data });
        }

        const hasOverflow = fastSnap.docs.length > fastLimit;
        let coversAllJogo = !hasOverflow;
        let strategy: InternalWeeklyBillingPayload['strategy'] = 'source_jogo_bounded';

        if (hasOverflow) {
          strategy = 'doc_id_cursor_paginated';
          coversAllJogo = true;
          collectedById.clear();

          // Nivel 2: paginación determinista por cursor de ID de documento sobre `complexId == X`.
          // No requiere índices compuestos nuevos y recupera el 100% de turnos `jogo`,
          // incluyendo reservas legacy sin campo `date` más allá de `fastLimit`.
          const maxPages = Math.max(
            MAX_PAGINATION_PAGES,
            Math.ceil(MAX_OVERFLOW_PAGINATION_DOCS / pageSize)
          );
          let cursor: BookingPageCursor | null = null;
          let pageCounter = 0;

          do {
            const page = await fetchComplexBookingsDocIdPage({
              adapter,
              complexId: cleanComplexId,
              pageSize,
              cursor,
            });
            docsRead += page.rawDocCount;
            pagesFetched += 1;
            pageCounter += 1;

            for (const rec of page.rawRecords) {
              if (rec.createdSource === 'jogo') {
                collectedById.set(rec.id, rec);
              }
            }

            if (
              page.hasMore &&
              page.nextCursor &&
              cursor &&
              String(page.nextCursor.id) === String(cursor.id)
            ) {
              throw new BookingQueryError(
                'El cursor de paginación por ID no avanzó al consultar reservas de cobranza.',
                {
                  code: 'failed-precondition',
                  operation: 'fetch_weekly_billing',
                  complexId: cleanComplexId,
                  range,
                }
              );
            }

            cursor = page.hasMore ? page.nextCursor : null;
          } while (cursor && pageCounter < maxPages);

          if (cursor) {
            throw new BookingQueryError(
              `Se superó el límite máximo seguro de paginación (${maxPages} páginas) en cobranza semanal.`,
              {
                code: 'failed-precondition',
                operation: 'fetch_weekly_billing',
                complexId: cleanComplexId,
                range,
              }
            );
          }
        }

        const rawDocs = Array.from(collectedById.values());
        storeBillingJogoBookingsCache({
          complexId: cleanComplexId,
          rawDocs,
          coversAllJogo,
          coveredRange: range,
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
      } catch (err) {
        throw toBookingQueryError(err, {
          operation: 'fetch_weekly_billing',
          complexId: cleanComplexId,
          range,
        });
      } finally {
        const currentMap = inFlightWeeklyJogoFetches.get(adapter);
        if (currentMap?.get(dedupeKey) === sharedPromise) {
          currentMap.delete(dedupeKey);
        }
      }
    })();
    adapterMap.set(dedupeKey, sharedPromise);
  }

  const payload = await awaitWithAbortSignal(sharedPromise, params?.signal);
  throwIfAborted(params?.signal);

  const bookings = payload.rawDocs.map((raw) =>
    formatBookingToMatch(raw, params?.users, params?.complexDoc)
  );

  return {
    bookings,
    rawDocs: payload.rawDocs,
    range,
    metrics: {
      docsRead: payload.docsRead,
      pagesFetched: payload.pagesFetched,
      fromCache: false,
      strategy: payload.strategy,
      usedOverflowPagination: payload.usedOverflowPagination,
    },
  };
}

/**
 * Orquestador desacoplado de Cobranza Semanal:
 * Resuelve períodos cerrados antes de consultar Firestore y calcula `WeeklyPaymentObligation[]`
 * con paridad exacta respecto a `calculateWeeklyObligations` sin depender de `activeBookings`.
 */
export async function calculateWeeklyObligationsFromFirestore(
  params: CalculateWeeklyObligationsFromFirestoreParams
): Promise<CalculateWeeklyObligationsFromFirestoreResult> {
  const now = params?.now ?? new Date();
  const subObls = params?.subcollectionObligations ?? [];
  const periodContext = resolveClosedWeeklyPeriodsContext(
    params?.complexId,
    params?.complexDoc,
    now,
    subObls
  );

  throwIfAborted(params?.signal);

  if (!periodContext.hasClosedPeriods || !periodContext.minStartDate || !periodContext.maxEndDate) {
    return {
      obligations: [],
      bookings: [],
      periodContext,
      metrics: {
        docsRead: 0,
        pagesFetched: 0,
        fromCache: false,
        strategy: 'no_closed_periods',
        usedOverflowPagination: false,
      },
    };
  }

  const fetchRes = await fetchClosedPeriodJogoBookings({
    complexId: params.complexId,
    startDate: periodContext.minStartDate,
    endDate: periodContext.maxEndDate,
    complexDoc: params.complexDoc,
    users: params.users,
    pageSize: params.pageSize,
    fastLimit: params.fastLimit,
    forceRefresh: params.forceRefresh,
    freshnessTtlMs: params.freshnessTtlMs,
    signal: params.signal,
    adapter: params.adapter,
  });

  const obligations = calculateWeeklyObligations(
    params.complexId,
    params.complexDoc,
    fetchRes.bookings,
    now,
    subObls
  );

  return {
    obligations,
    bookings: fetchRes.bookings,
    periodContext,
    metrics: fetchRes.metrics,
  };
}

/**
 * Consulta acotada de candidatos elegibles para `syncPlayedBookings`:
 * - Nivel 1: consultas por igualdad exacta `(complexId, status)` sobre los 3 estados activos
 *   elegibles (`'confirmado'`, `'confirmed'`, `'activa'`) con límite acotado. Evita leer todo
 *   el historial `'jugado'` / `'cancelado'` y no requiere nuevos índices compuestos.
 * - Nivel 2: si algún estado excede `fastLimit`, recorre mediante paginación determinista por cursor
 *   (`fetchBookingsPage` hasta `upperDateBound`) conservando reservas antiguas y sin `date`.
 */
export async function fetchCandidateBookingsForPlayedSync(
  params: FetchCandidateBookingsForPlayedSyncParams
): Promise<FetchCandidateBookingsForPlayedSyncResult> {
  const cleanComplexId = assertValidComplexId(params?.complexId, 'sync_played_bookings');
  throwIfAborted(params?.signal);

  const now = params?.now ?? new Date();
  const nowMs = now instanceof Date && Number.isFinite(now.getTime()) ? now.getTime() : Date.now();
  const schedule = normalizeComplexSchedule(params?.temporalContext);
  const defaultUpperBound = addDaysToYmd(getTodayYmdInTimeZone(schedule.timeZone, nowMs), 1);
  const upperDateBound = params?.maxDate ? String(params.maxDate).trim() : defaultUpperBound;

  const pageSize = assertValidPageSize(
    params?.pageSize ?? DEFAULT_PLAYED_SYNC_PAGE_SIZE,
    'sync_played_bookings',
    cleanComplexId
  );
  const fastLimit = assertValidFastLimit(
    params?.fastLimit,
    DEFAULT_PLAYED_SYNC_FAST_LIMIT,
    'sync_played_bookings',
    cleanComplexId
  );

  const adapter = params?.adapter ?? defaultBookingQueryAdapter;

  try {
    const colRef = adapter.collection(adapter.db, 'bookings');

    const statusSnaps = await Promise.all(
      PLAYED_SYNC_ELIGIBLE_STATUSES.map(async (statusValue) => {
        const q = adapter.query(
          colRef,
          adapter.where('complexId', '==', cleanComplexId),
          adapter.where('status', '==', statusValue),
          adapter.limit(fastLimit + 1)
        );
        const snap = await adapter.getDocs(q);
        return { statusValue, snap };
      })
    );

    throwIfAborted(params?.signal);

    let docsRead = 0;
    let pagesFetched = 0;
    let hasOverflow = false;
    const rawById = new Map<string, BookingRawRecord>();

    for (const { snap } of statusSnaps) {
      docsRead += snap.docs.length;
      pagesFetched += 1;
      if (snap.docs.length > fastLimit) {
        hasOverflow = true;
      }
      for (const d of snap.docs) {
        const data = typeof d.data === 'function' ? d.data() : undefined;
        if (!data || typeof data !== 'object') continue;
        const docComplexId = String(data.complexId ?? '').trim();
        if (docComplexId !== cleanComplexId) continue;
        rawById.set(String(d.id), { id: String(d.id), ...data });
      }
    }

    const candidatesById = new Map<string, Match>();

    if (!hasOverflow) {
      for (const [id, raw] of rawById.entries()) {
        candidatesById.set(id, formatBookingToMatch(raw, undefined, params?.temporalContext));
      }

      const candidates = Array.from(candidatesById.values());
      return {
        candidates,
        upperDateBound,
        metrics: {
          docsRead,
          pagesFetched,
          candidateCount: candidates.length,
          strategy: 'status_equality_bounded',
          usedOverflowPagination: false,
        },
      };
    }

    // Nivel 2: si algún estado excedió fastLimit, paginar determinísticamente por cursor de ID de documento
    // sobre `complexId == X` (índice automático simple, sin requerir `date` ni nuevos índices compuestos),
    // garantizando cero omisiones en reservas legacy sin `date` más allá de `fastLimit`.
    const maxPages = Math.max(
      MAX_PAGINATION_PAGES,
      Math.ceil(MAX_OVERFLOW_PAGINATION_DOCS / pageSize)
    );
    let cursor: BookingPageCursor | null = null;
    let pageCounter = 0;

    do {
      throwIfAborted(params?.signal);
      const page = await fetchComplexBookingsDocIdPage({
        adapter,
        complexId: cleanComplexId,
        pageSize,
        cursor,
      });
      docsRead += page.rawDocCount;
      pagesFetched += 1;
      pageCounter += 1;

      for (const raw of page.rawRecords) {
        const rawStatus = String(raw.status || '').toLowerCase().trim();
        if (rawStatus !== 'confirmado' && rawStatus !== 'confirmed' && rawStatus !== 'activa') {
          continue;
        }
        candidatesById.set(
          raw.id,
          formatBookingToMatch(raw, undefined, params?.temporalContext)
        );
      }

      if (
        page.hasMore &&
        page.nextCursor &&
        cursor &&
        String(page.nextCursor.id) === String(cursor.id)
      ) {
        throw new BookingQueryError(
          'El cursor de paginación por ID no avanzó al sincronizar reservas jugadas.',
          {
            code: 'failed-precondition',
            operation: 'sync_played_bookings',
            complexId: cleanComplexId,
          }
        );
      }

      cursor = page.hasMore ? page.nextCursor : null;
    } while (cursor && pageCounter < maxPages);

    if (cursor) {
      throw new BookingQueryError(
        `Se superó el límite máximo seguro de paginación (${maxPages} páginas) al sincronizar reservas jugadas.`,
        {
          code: 'failed-precondition',
          operation: 'sync_played_bookings',
          complexId: cleanComplexId,
        }
      );
    }

    const candidates = Array.from(candidatesById.values());
    return {
      candidates,
      upperDateBound,
      metrics: {
        docsRead,
        pagesFetched,
        candidateCount: candidates.length,
        strategy: 'overflow_doc_id_cursor_paginated',
        usedOverflowPagination: true,
      },
    };
  } catch (err) {
    if ((err as any)?.name === 'AbortError') {
      throw err;
    }
    throw toBookingQueryError(err, {
      operation: 'sync_played_bookings',
      complexId: cleanComplexId,
    });
  }
}

function computeNextPendingBookingEndAtMs(
  candidates: ReadonlyArray<Match>,
  updatedIdSet: ReadonlySet<string>,
  temporalContext: BookingTemporalContext | any,
  nowMs: number
): number | null {
  const schedule = normalizeComplexSchedule(temporalContext);
  let earliestEndMs: number | null = null;

  for (const b of candidates) {
    if (!b || !b.id || updatedIdSet.has(String(b.id))) continue;
    const rawStatus = String(b.status || '').toLowerCase().trim();
    if (rawStatus !== 'confirmado' && rawStatus !== 'confirmed' && rawStatus !== 'activa') continue;
    const rawPaymentStatus = String(b.payment_status || (b as any).paymentStatus || '').toLowerCase().trim();
    if (rawPaymentStatus.includes('cancel')) continue;

    const resolved = resolveBookingTemporal(b as any, schedule, { fallbackDurationMinutes: 60 });
    if (!resolved.valid || resolved.endAtMs === null) continue;
    if (resolved.endAtMs > nowMs) {
      if (earliestEndMs === null || resolved.endAtMs < earliestEndMs) {
        earliestEndMs = resolved.endAtMs;
      }
    }
  }

  return earliestEndMs;
}

const inFlightSyncByAdapter = new WeakMap<
  BookingQueryAdapter,
  Map<string, Promise<SyncPlayedBookingsFromFirestoreResult>>
>();

/**
 * Orquestador desacoplado de `syncPlayedBookings`:
 * Obtiene únicamente candidatos elegibles desde Firestore mediante consultas acotadas,
 * aplica la misma regla temporal/negocio de `selectPlayedBookingIdsToSync`,
 * actualiza por lotes de hasta 400 docs con reintento seguro ante errores transitorios
 * y deduplica ejecuciones concurrentes por complejo.
 */
export async function syncPlayedBookingsFromFirestore(
  params: SyncPlayedBookingsFromFirestoreParams
): Promise<SyncPlayedBookingsFromFirestoreResult> {
  const cleanComplexId = String(params?.complexId || '').trim();
  if (!cleanComplexId) {
    return {
      syncedCount: 0,
      updatedIds: [],
      nextPendingEndAtMs: null,
      writeError: null,
      metrics: {
        docsRead: 0,
        pagesFetched: 0,
        candidateCount: 0,
        eligibleCount: 0,
        updatedCount: 0,
        failedCount: 0,
        strategy: 'skipped_empty_complex',
        usedOverflowPagination: false,
      },
    };
  }

  assertValidComplexId(cleanComplexId, 'sync_played_bookings');
  throwIfAborted(params?.signal);

  const adapter = params?.adapter ?? defaultBookingQueryAdapter;
  const batchAdapter = params?.batchAdapter ?? defaultBookingBatchWriteAdapter;
  const now = params?.now ?? new Date();
  const nowMs = now instanceof Date && Number.isFinite(now.getTime()) ? now.getTime() : Date.now();
  const syncedSet = params?.syncedIds ?? getSyncedBookingIdsSet();

  let adapterInFlight = inFlightSyncByAdapter.get(adapter);
  if (!adapterInFlight) {
    adapterInFlight = new Map<string, Promise<SyncPlayedBookingsFromFirestoreResult>>();
    inFlightSyncByAdapter.set(adapter, adapterInFlight);
  }

  let runPromise = adapterInFlight.get(cleanComplexId);
  if (!runPromise) {
    runPromise = (async (): Promise<SyncPlayedBookingsFromFirestoreResult> => {
      try {
        const fetchRes = await fetchCandidateBookingsForPlayedSync({
          complexId: cleanComplexId,
          temporalContext: params?.temporalContext,
          now,
          maxDate: params?.maxDate,
          pageSize: params?.pageSize,
          fastLimit: params?.fastLimit,
          signal: params?.signal,
          adapter,
        });

        const toUpdate = selectPlayedBookingIdsToSync(
          cleanComplexId,
          fetchRes.candidates,
          params?.temporalContext,
          now,
          syncedSet
        );

        const updatedIds: string[] = [];
        let failedCount = 0;
        let writeError: unknown | null = null;

        for (let i = 0; i < toUpdate.length; i += PLAYED_SYNC_BATCH_CHUNK_SIZE) {
          const chunk = toUpdate.slice(i, i + PLAYED_SYNC_BATCH_CHUNK_SIZE);
          const batch = batchAdapter.writeBatch(batchAdapter.db);

          for (const bId of chunk) {
            syncedSet.add(bId);
            const bRef = batchAdapter.doc(batchAdapter.db, 'bookings', bId);
            batch.update(bRef, {
              status: 'jugado',
              updatedAt: batchAdapter.serverTimestamp(),
            });
          }

          try {
            await batch.commit();
            updatedIds.push(...chunk);
          } catch (err) {
            writeError = err;
            failedCount += chunk.length;
            console.warn('[WeeklyBilling] Error sincronizando reservas a jugado:', err);
            for (const bId of chunk) {
              syncedSet.delete(bId);
            }
            if (params?.throwOnWriteError) {
              throw err;
            }
            break;
          }
        }

        if (updatedIds.length > 0) {
          console.log(
            `[WeeklyBilling] Sincronizadas ${updatedIds.length} reservas a estado 'jugado' (consultados: ${fetchRes.metrics.docsRead}).`
          );
          if (params?.markCacheStaleOnWrite !== false) {
            markBookingsCacheStale(cleanComplexId);
          }
        }

        const updatedIdSet = new Set(updatedIds);
        const nextPendingEndAtMs = computeNextPendingBookingEndAtMs(
          fetchRes.candidates,
          updatedIdSet,
          params?.temporalContext,
          nowMs
        );

        return {
          syncedCount: updatedIds.length,
          updatedIds,
          nextPendingEndAtMs,
          writeError,
          metrics: {
            ...fetchRes.metrics,
            eligibleCount: toUpdate.length,
            updatedCount: updatedIds.length,
            failedCount,
          },
        };
      } finally {
        const currentMap = inFlightSyncByAdapter.get(adapter);
        if (currentMap?.get(cleanComplexId) === runPromise) {
          currentMap.delete(cleanComplexId);
        }
      }
    })();
    adapterInFlight.set(cleanComplexId, runPromise);
  }

  return awaitWithAbortSignal(runPromise, params?.signal);
}

// Helper interno reutilizado por el cálculo de lunes/domingo si se requiere en validaciones externas.
export function getCanonicalWeekBoundsForDate(
  ymd: string,
  context: TemporalContext = DEFAULT_COMPLEX_TIMEZONE
): BookingQueryDateRange {
  const parsed = parseYmdParts(ymd);
  if (!parsed) {
    const today = getTodayYmdInTimeZone(resolveTemporalTimeZone(context));
    const dow = getWeekdayIndexFromYmd(today);
    const diffToMon = dow === 0 ? -6 : 1 - dow;
    const startDate = addDaysToYmd(today, diffToMon);
    return { startDate, endDate: addDaysToYmd(startDate, 6) };
  }
  const normalized = formatYmd(parsed.year, parsed.month, parsed.day);
  const dow = getWeekdayIndexFromYmd(normalized);
  const diffToMon = dow === 0 ? -6 : 1 - dow;
  const startDate = addDaysToYmd(normalized, diffToMon);
  return { startDate, endDate: addDaysToYmd(startDate, 6) };
}
