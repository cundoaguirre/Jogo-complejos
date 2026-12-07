import {
  addMonthsToYmd,
  extractCalendarYmdInTimeZone,
  parseYmdParts,
  resolveTemporalTimeZone,
  type TemporalContext,
} from '../shared/temporal';
import type { Match, User } from '../types';
import {
  DEFAULT_FULL_COMPLEX_BOOKINGS_FAST_LIMIT,
  DEFAULT_FULL_COMPLEX_BOOKINGS_PAGE_SIZE,
  fetchFullComplexBookings,
  type BookingQueryAdapter,
  type BookingRawRecord,
} from './bookings';

export const DEFAULT_ANALYTICS_BOOKINGS_FAST_LIMIT = DEFAULT_FULL_COMPLEX_BOOKINGS_FAST_LIMIT;
export const DEFAULT_ANALYTICS_BOOKINGS_PAGE_SIZE = DEFAULT_FULL_COMPLEX_BOOKINGS_PAGE_SIZE;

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

/**
 * Consulta acotada, bajo demanda y paginada por cursor de reservas del complejo para
 * `RetentionStats` y `AnalyticsView`.
 * Delega la paginación `(complexId ASC, documentId() ASC)`, caché compartida `FULL_COMPLEX`
 * y deduplicación en vuelo al motor transversal `fetchFullComplexBookings`.
 */
export async function fetchAnalyticsCohortBookings(
  params: FetchAnalyticsCohortBookingsParams
): Promise<FetchAnalyticsCohortBookingsResult> {
  const result = await fetchFullComplexBookings({
    complexId: params?.complexId,
    complexDoc: params?.complexDoc,
    consumer: 'analytics',
    operation: 'fetch_analytics_bookings',
    pageSize: params?.pageSize,
    fastLimit: params?.fastLimit,
    forceRefresh: params?.forceRefresh,
    freshnessTtlMs: params?.freshnessTtlMs,
    signal: params?.signal,
    adapter: params?.adapter,
    onPartialProgress: params?.onPartialProgress,
  });

  return {
    bookings: result.bookings,
    rawDocs: result.rawDocs,
    metrics: {
      docsRead: result.docsRead,
      pagesFetched: result.pagesFetched,
      bookingCount: result.bookings.length,
      fromCache: result.fromCache,
      strategy: result.strategy,
      completeness: 'complete',
      usedOverflowPagination: result.usedOverflowPagination,
      ...(result.cacheSourceConsumer ? { cacheSourceConsumer: result.cacheSourceConsumer } : {}),
    },
  };
}
