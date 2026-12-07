import type { Match } from '../types';
import {
  DEFAULT_FULL_COMPLEX_BOOKINGS_FAST_LIMIT,
  DEFAULT_FULL_COMPLEX_BOOKINGS_PAGE_SIZE,
  fetchFullComplexBookings,
  type BookingQueryAdapter,
  type BookingRawRecord,
} from './bookings';

export const DEFAULT_USER_DETAIL_BOOKINGS_FAST_LIMIT = DEFAULT_FULL_COMPLEX_BOOKINGS_FAST_LIMIT;
export const DEFAULT_USER_DETAIL_BOOKINGS_PAGE_SIZE = DEFAULT_FULL_COMPLEX_BOOKINGS_PAGE_SIZE;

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

/**
 * Consulta acotada, bajo demanda y paginada por cursor de las reservas del complejo para `UserDetailModal`.
 * Delega la paginación `(complexId ASC, documentId() ASC)`, caché compartida `FULL_COMPLEX`
 * y deduplicación en vuelo al motor transversal `fetchFullComplexBookings`.
 */
export async function fetchUserDetailBookings(
  params: FetchUserDetailBookingsParams
): Promise<FetchUserDetailBookingsResult> {
  const result = await fetchFullComplexBookings({
    complexId: params?.complexId,
    complexDoc: params?.complexDoc,
    consumer: 'user_detail',
    operation: 'fetch_user_detail_bookings',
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
        result.strategy === 'shared_complex_cache' ? 'user_detail_cache' : result.strategy,
      usedOverflowPagination: result.usedOverflowPagination,
    },
  };
}
