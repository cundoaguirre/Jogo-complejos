import {
  Timestamp,
  doc as firestoreDoc,
  serverTimestamp as firestoreServerTimestamp,
  writeBatch as firestoreWriteBatch,
} from 'firebase/firestore';
import {
  addDaysToYmd,
  DEFAULT_COMPLEX_TIMEZONE,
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
import { readTelemetry, sharedInFlightCoordinator } from '../shared/data';
import type { Match, User } from '../types';
import {
  BookingQueryError,
  defaultBookingQueryAdapter,
  formatBookingToMatch,
  getCachedBillingJogoBookings,
  getCachedBookingsCoveringRange,
  getComplexCacheEpoch,
  markBookingsCacheStale,
  patchBookingsInCache,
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
  | 'all_periods_settled'
  | 'booking_query_cache'
  | 'billing_cache'
  | 'source_jogo_bounded'
  | 'source_jogo_paginated';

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
  onlyUnsettled?: boolean;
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
  | 'status_bounded_paginated';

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
  onBookingsMarkedPlayed?: (params: {
    complexId: string;
    bookings: Array<{ id: string; afterBooking: Record<string, any> }>;
  }) => Promise<void> | void;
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
  strategy: Exclude<
    WeeklyBillingFetchStrategy,
    'no_closed_periods' | 'all_periods_settled' | 'booking_query_cache' | 'billing_cache'
  >;
  usedOverflowPagination: boolean;
}

function buildFirestoreTimestamp(adapter: BookingQueryAdapter, ms: number): unknown {
  if (typeof adapter.timestampFromMillis === 'function') {
    return adapter.timestampFromMillis(ms);
  }
  return Timestamp.fromMillis(ms);
}

/**
 * Obtiene únicamente las reservas `createdSource === 'jogo'` dentro del rango `[startDate, endDate]`:
 * 1) Reutilización de caché existente (`bookingQueryCache` y `billing_cache`) -> 0 lecturas.
 * 2) Dos flujos paginados acotados por rango sin fallback de colección completa:
 *    - Canónico por `date >= startDate && date <= endDate`
 *    - Legacy sin `date` por `startAt >= startTs && startAt <= endTs`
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
      readTelemetry.recordCacheHit({
        module: 'billing',
        operation: 'fetch_weekly_billing',
        collection: 'bookings',
        complexId: cleanComplexId,
        queryShape: 'booking_query_cache',
      });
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
      readTelemetry.recordCacheHit({
        module: 'billing',
        operation: 'fetch_weekly_billing',
        collection: 'bookings',
        complexId: cleanComplexId,
        queryShape: 'billing_cache',
      });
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
  const tz = resolveTemporalTimeZone(params?.complexDoc as TemporalContext);
  const rawStartBounds = getComplexDayBoundsUtcMs(range.startDate, tz);
  const rawEndBounds = getComplexDayBoundsUtcMs(range.endDate, tz);
  const padMs = params?.complexDoc ? 0 : 14 * 3_600_000;
  const startTs = buildFirestoreTimestamp(adapter, rawStartBounds.startMs - padMs);
  const endTs = buildFirestoreTimestamp(adapter, rawEndBounds.endMs + padMs);
  const dedupeKey = `weekly_jogo::${cleanComplexId}::${range.startDate}::${range.endDate}::${pageSize}`;

  const payload = await sharedInFlightCoordinator.run<InternalWeeklyBillingPayload>({
    scope: adapter,
    key: dedupeKey,
    signal: params?.signal,
    forceNew: params?.forceRefresh,
    abortMessage: 'Operación de reservas cancelada.',
    task: async (ctx) => {
      const startEpoch = getComplexCacheEpoch(cleanComplexId);
      try {
        const colRef = adapter.collection(adapter.db, 'bookings');
        const collectedById = new Map<string, BookingRawRecord>();
        let docsRead = 0;
        let pagesFetched = 0;
        let usedMultiPageStream = false;
        const maxPages = Math.max(
          MAX_PAGINATION_PAGES,
          Math.ceil(MAX_OVERFLOW_PAGINATION_DOCS / pageSize)
        );

        const paginateBoundedStream = async (
          field: 'date' | 'startAt',
          lowerBound: unknown,
          upperBound: unknown
        ) => {
          let cursor: BookingPageCursor | null = null;
          let streamPages = 0;
          do {
            if (!ctx.hasActiveWaiters() || ctx.signal.aborted) {
              throw Object.assign(new Error('Operación de reservas cancelada.'), {
                name: 'AbortError',
              });
            }
            const constraints = [
              adapter.where('complexId', '==', cleanComplexId),
              adapter.where('createdSource', '==', 'jogo'),
              adapter.where(field, '>=', lowerBound),
              adapter.where(field, '<=', upperBound),
              adapter.orderBy(field, 'asc'),
              ...(cursor ? [adapter.startAfter(cursor)] : []),
              adapter.limit(pageSize + 1),
            ];
            const snap = await adapter.getDocs(adapter.query(colRef, ...constraints));
            const snapDocs = Array.isArray(snap?.docs) ? snap.docs : [];
            docsRead += snapDocs.length;
            pagesFetched += 1;
            streamPages += 1;

            const hasMore = snapDocs.length > pageSize;
            const pageSnaps = hasMore ? snapDocs.slice(0, pageSize) : snapDocs;
            for (const d of pageSnaps) {
              const data = typeof d.data === 'function' ? d.data() : undefined;
              if (!data || typeof data !== 'object') continue;
              const docComplexId = String(data.complexId ?? '').trim();
              if (docComplexId !== cleanComplexId) continue;
              if (data.createdSource !== 'jogo') continue;
              collectedById.set(String(d.id), { id: String(d.id), ...data });
            }

            if (!hasMore || pageSnaps.length === 0) {
              cursor = null;
            } else {
              const nextCursor = pageSnaps[pageSnaps.length - 1] as BookingPageCursor;
              if (cursor && String(nextCursor.id) === String(cursor.id)) {
                throw new BookingQueryError(
                  `El cursor de paginación (${field}) no avanzó al consultar cobranza semanal.`,
                  {
                    code: 'failed-precondition',
                    operation: 'fetch_weekly_billing',
                    complexId: cleanComplexId,
                    range,
                  }
                );
              }
              cursor = nextCursor;
              usedMultiPageStream = true;
            }
          } while (cursor && streamPages < maxPages);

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
        };

        await paginateBoundedStream('date', range.startDate, range.endDate);
        await paginateBoundedStream('startAt', startTs, endTs);

        const rawDocs = Array.from(collectedById.values());
        storeBillingJogoBookingsCache({
          complexId: cleanComplexId,
          rawDocs,
          coversAllJogo: false,
          coveredRange: range,
          retainedAtMs: Date.now(),
          expectedEpoch: startEpoch,
        });

        return {
          rawDocs,
          docsRead,
          pagesFetched,
          strategy: usedMultiPageStream ? 'source_jogo_paginated' : 'source_jogo_bounded',
          usedOverflowPagination: usedMultiPageStream,
        };
      } catch (err: any) {
        if (err?.name === 'AbortError') throw err;
        throw toBookingQueryError(err, {
          operation: 'fetch_weekly_billing',
          complexId: cleanComplexId,
          range,
        });
      }
    },
  });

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

function isClosedPeriodSettledInErp(
  period: ClosedWeeklyPeriodSummary,
  erpMap: ReturnType<typeof extractNormalizedErpObligations>
): boolean {
  const periodKey = `${period.startDateStr}_${period.endDateStr}`;
  const erpMatch =
    erpMap.get(periodKey) ||
    Array.from(erpMap.values()).find((e) => e.endDateStr === period.endDateStr);
  return Boolean(erpMatch && (erpMatch.status === 'paid' || erpMatch.remainingBalance === 0));
}

/**
 * Orquestador desacoplado de Cobranza Semanal:
 * Resuelve períodos cerrados antes de consultar Firestore, evita lecturas de semanas ya
 * conciliadas como pagadas (`onlyUnsettled: true` por defecto) y consulta exclusivamente
 * el rango necesario de períodos abiertos/impagos.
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

  const onlyUnsettled = params?.onlyUnsettled !== false;
  let targetStartDate = periodContext.minStartDate;
  let targetEndDate = periodContext.maxEndDate;

  if (onlyUnsettled) {
    const erpMap = extractNormalizedErpObligations(params.complexDoc, subObls);
    const unsettledPeriods = periodContext.periods.filter(
      (p) => !isClosedPeriodSettledInErp(p, erpMap)
    );
    if (unsettledPeriods.length === 0) {
      const obligations = calculateWeeklyObligations(
        params.complexId,
        params.complexDoc,
        [],
        now,
        subObls
      );
      return {
        obligations,
        bookings: [],
        periodContext,
        metrics: {
          docsRead: 0,
          pagesFetched: 0,
          fromCache: false,
          strategy: 'all_periods_settled',
          usedOverflowPagination: false,
        },
      };
    }

    targetStartDate = unsettledPeriods[0].startDateStr;
    targetEndDate = unsettledPeriods[0].endDateStr;
    for (const p of unsettledPeriods) {
      if (p.startDateStr < targetStartDate) targetStartDate = p.startDateStr;
      if (p.endDateStr > targetEndDate) targetEndDate = p.endDateStr;
    }
  }

  const fetchRes = await fetchClosedPeriodJogoBookings({
    complexId: params.complexId,
    startDate: targetStartDate,
    endDate: targetEndDate,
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
 * Para cada estado activo elegible (`'confirmado'`, `'confirmed'`, `'activa'`), ejecuta
 * dos flujos paginados estrictamente acotados al horizonte `<= upperDateBound` (o `startAt <= upperEndTs`
 * para documentos legacy sin `date`), sin leer reservas `'jugado'` ni `'cancelado'` ni futuras,
 * y sin degradar nunca a escaneo completo por ID de documento.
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

  const adapter = params?.adapter ?? defaultBookingQueryAdapter;
  const upperEndMs = getComplexDayBoundsUtcMs(upperDateBound, schedule.timeZone).endMs;
  const upperEndTs = buildFirestoreTimestamp(adapter, upperEndMs);

  try {
    const colRef = adapter.collection(adapter.db, 'bookings');
    const maxPages = Math.max(
      MAX_PAGINATION_PAGES,
      Math.ceil(MAX_OVERFLOW_PAGINATION_DOCS / pageSize)
    );
    let docsRead = 0;
    let pagesFetched = 0;
    let usedMultiPageStream = false;
    const rawById = new Map<string, BookingRawRecord>();

    const paginateStatusStream = async (
      statusValue: string,
      field: 'date' | 'startAt',
      upperValue: unknown
    ) => {
      let cursor: BookingPageCursor | null = null;
      let streamPages = 0;
      do {
        throwIfAborted(params?.signal);
        const constraints = [
          adapter.where('complexId', '==', cleanComplexId),
          adapter.where('status', '==', statusValue),
          adapter.where(field, '<=', upperValue),
          adapter.orderBy(field, 'desc'),
          ...(cursor ? [adapter.startAfter(cursor)] : []),
          adapter.limit(pageSize + 1),
        ];
        const snap = await adapter.getDocs(adapter.query(colRef, ...constraints));
        throwIfAborted(params?.signal);

        const snapDocs = Array.isArray(snap?.docs) ? snap.docs : [];
        docsRead += snapDocs.length;
        pagesFetched += 1;
        streamPages += 1;

        const hasMore = snapDocs.length > pageSize;
        const pageSnaps = hasMore ? snapDocs.slice(0, pageSize) : snapDocs;
        for (const d of pageSnaps) {
          const data = typeof d.data === 'function' ? d.data() : undefined;
          if (!data || typeof data !== 'object') continue;
          const docComplexId = String(data.complexId ?? '').trim();
          if (docComplexId !== cleanComplexId) continue;
          const rawStatus = String(data.status || '').toLowerCase().trim();
          if (rawStatus !== 'confirmado' && rawStatus !== 'confirmed' && rawStatus !== 'activa') {
            continue;
          }
          rawById.set(String(d.id), { id: String(d.id), ...data });
        }

        if (!hasMore || pageSnaps.length === 0) {
          cursor = null;
        } else {
          const nextCursor = pageSnaps[pageSnaps.length - 1] as BookingPageCursor;
          if (cursor && String(nextCursor.id) === String(cursor.id)) {
            throw new BookingQueryError(
              `El cursor de paginación (${statusValue}/${field}) no avanzó al sincronizar reservas jugadas.`,
              {
                code: 'failed-precondition',
                operation: 'sync_played_bookings',
                complexId: cleanComplexId,
              }
            );
          }
          cursor = nextCursor;
          usedMultiPageStream = true;
        }
      } while (cursor && streamPages < maxPages);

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
    };

    for (const statusValue of PLAYED_SYNC_ELIGIBLE_STATUSES) {
      await paginateStatusStream(statusValue, 'date', upperDateBound);
      await paginateStatusStream(statusValue, 'startAt', upperEndTs);
    }

    const candidates: Match[] = [];
    for (const raw of rawById.values()) {
      candidates.push(formatBookingToMatch(raw, undefined, params?.temporalContext));
    }

    return {
      candidates,
      upperDateBound,
      metrics: {
        docsRead,
        pagesFetched,
        candidateCount: candidates.length,
        strategy: usedMultiPageStream ? 'status_bounded_paginated' : 'status_equality_bounded',
        usedOverflowPagination: usedMultiPageStream,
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

  return sharedInFlightCoordinator.run<SyncPlayedBookingsFromFirestoreResult>({
    scope: adapter,
    key: `sync_played::${cleanComplexId}`,
    signal: params?.signal,
    abortMessage: 'Operación de reservas cancelada.',
    task: async (ctx) => {
      const fetchRes = await fetchCandidateBookingsForPlayedSync({
        complexId: cleanComplexId,
        temporalContext: params?.temporalContext,
        now,
        maxDate: params?.maxDate,
        pageSize: params?.pageSize,
        fastLimit: params?.fastLimit,
        signal: ctx.signal,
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
        const patchRes = patchBookingsInCache(
          cleanComplexId,
          updatedIds.map((bId) => ({ id: bId, patch: { status: 'jugado' } }))
        );
        if (params?.markCacheStaleOnWrite !== false) {
          if (patchRes.affectedRanges.length > 0) {
            for (const affectedRange of patchRes.affectedRanges) {
              markBookingsCacheStale(cleanComplexId, affectedRange, { preserveEntityStore: true });
            }
          } else {
            markBookingsCacheStale(cleanComplexId, undefined, { preserveEntityStore: true });
          }
        }
        if (params?.onBookingsMarkedPlayed) {
          const updatedIdSetForHook = new Set(updatedIds);
          const updatedBookings = fetchRes.candidates
            .filter((b) => b && b.id && updatedIdSetForHook.has(String(b.id)))
            .map((b) => ({
              id: String(b.id),
              afterBooking: { ...(b as any), status: 'jugado' },
            }));
          if (updatedBookings.length > 0) {
            try {
              await params.onBookingsMarkedPlayed({
                complexId: cleanComplexId,
                bookings: updatedBookings,
              });
            } catch (projErr) {
              console.warn('[WeeklyBilling] Error sincronizando proyección tras marcar jugado:', projErr);
            }
          }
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
    },
  });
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
