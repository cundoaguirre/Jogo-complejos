import type { Match } from '../types';
import {
  DEFAULT_FULL_COMPLEX_BOOKINGS_FAST_LIMIT,
  DEFAULT_FULL_COMPLEX_BOOKINGS_PAGE_SIZE,
  fetchFullComplexBookings,
  type BookingQueryAdapter,
  type BookingRawRecord,
} from './bookings';

export const DEFAULT_CRM_BOOKINGS_FAST_LIMIT = DEFAULT_FULL_COMPLEX_BOOKINGS_FAST_LIMIT;
export const DEFAULT_CRM_BOOKINGS_PAGE_SIZE = DEFAULT_FULL_COMPLEX_BOOKINGS_PAGE_SIZE;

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

/**
 * Consulta acotada, determinista y paginada de todas las reservas de un complejo para CRM.
 * Delega la paginación `(complexId ASC, documentId() ASC)`, caché compartida `FULL_COMPLEX`
 * y deduplicación en vuelo al motor transversal `fetchFullComplexBookings`.
 */
export async function fetchCrmComplexBookings(
  params: FetchCrmComplexBookingsParams
): Promise<FetchCrmComplexBookingsResult> {
  const result = await fetchFullComplexBookings({
    complexId: params?.complexId,
    complexDoc: params?.complexDoc,
    consumer: 'crm',
    operation: 'fetch_crm_bookings',
    pageSize: params?.pageSize,
    fastLimit: params?.fastLimit,
    forceRefresh: params?.forceRefresh,
    freshnessTtlMs: params?.freshnessTtlMs,
    signal: params?.signal,
    adapter: params?.adapter,
  });

  return {
    bookings: result.bookings,
    rawDocs: result.rawDocs,
    metrics: {
      docsRead: result.docsRead,
      pagesFetched: result.pagesFetched,
      bookingCount: result.bookings.length,
      fromCache: result.fromCache,
      strategy:
        result.strategy === 'shared_complex_cache' ? 'crm_cache' : result.strategy,
      usedOverflowPagination: result.usedOverflowPagination,
    },
  };
}
