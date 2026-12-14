import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  DEFAULT_ANALYTICS_BOOKINGS_FAST_LIMIT,
  DEFAULT_ANALYTICS_BOOKINGS_PAGE_SIZE,
  DEFAULT_ANALYTICS_DIRECTORY_PAGE_SIZE,
  fetchAnalyticsCohortBookings,
  fetchDirectoryCohortUsers,
  type AnalyticsBookingsCompleteness,
  type AnalyticsCohortBookingsMetrics,
  type AnalyticsDirectoryCohortsMetrics,
} from '../../lib/analyticsCohortQueries';
import {
  DEFAULT_BOOKING_CACHE_TTL_MS,
  subscribeToBookingsCacheInvalidation,
  toBookingQueryError,
  type BookingQueryAdapter,
  type BookingQueryError,
} from '../../lib/bookings';
import {
  DEFAULT_USERS_CACHE_TTL_MS,
  subscribeToUsersCacheInvalidation,
  type ComplexUserDirectoryDoc,
  type UsersDirectoryQueryAdapter,
} from '../users';
import type { Match } from '../../types';

export interface UseCohortBookingsParams {
  complexId: string;
  complexDoc?: any;
  enabled?: boolean;
  pageSize?: number;
  fastLimit?: number;
  freshnessTtlMs?: number;
  adapter?: BookingQueryAdapter;
}

export interface UseCohortBookingsResult {
  bookings: Match[];
  hasLoaded: boolean;
  isLoading: boolean;
  isPartial: boolean;
  completeness: 'idle' | AnalyticsBookingsCompleteness;
  error: BookingQueryError | null;
  metrics: AnalyticsCohortBookingsMetrics | null;
  retry: () => void;
  refresh: (force?: boolean) => void;
}

interface CohortBookingsHookState {
  scopedComplexId: string;
  bookings: Match[];
  hasLoaded: boolean;
  completeness: 'idle' | AnalyticsBookingsCompleteness;
  metrics: AnalyticsCohortBookingsMetrics | null;
}

function createEmptyCohortBookingsState(scopedComplexId = ''): CohortBookingsHookState {
  return {
    scopedComplexId,
    bookings: [],
    hasLoaded: false,
    completeness: 'idle',
    metrics: null,
  };
}

/**
 * Hook desacoplado de carga bajo demanda para `RetentionStats` y `AnalyticsView`.
 * - No usa `activeBookings` globales ni abre suscripciones globales en tiempo real.
 * - Produce `0` lecturas mientras el modal o vista están cerrados (`enabled = false`).
 * - Aísla estrictamente por `complexId` y protege contra carreras con `AbortController` + `requestIdRef`.
 * - Reutiliza caché compartida del dominio (`/bookings` completos del complejo) si CRM o `UserDetailModal`
 *   ya hidrataron la instantánea fresca.
 * - Distingue explícitamente estado parcial durante paginación de estado completo.
 */
export function useCohortBookings({
  complexId,
  complexDoc,
  enabled = true,
  pageSize = DEFAULT_ANALYTICS_BOOKINGS_PAGE_SIZE,
  fastLimit = DEFAULT_ANALYTICS_BOOKINGS_FAST_LIMIT,
  freshnessTtlMs = DEFAULT_BOOKING_CACHE_TTL_MS,
  adapter,
}: UseCohortBookingsParams): UseCohortBookingsResult {
  const targetId = String(complexId || '').trim();
  const [state, setState] = useState<CohortBookingsHookState>(() =>
    createEmptyCohortBookingsState(targetId)
  );
  const [isLoading, setIsLoading] = useState<boolean>(false);
  const [error, setError] = useState<BookingQueryError | null>(null);
  const [reloadNonce, setReloadNonce] = useState<number>(0);

  const requestIdRef = useRef<number>(0);
  const prevComplexIdRef = useRef<string>(targetId);
  const pendingForceRefreshRef = useRef<boolean>(false);
  const complexDocRef = useRef<any>(complexDoc);
  complexDocRef.current = complexDoc;
  const enabledRef = useRef<boolean>(enabled);
  enabledRef.current = enabled;

  const refresh = useCallback((force = false) => {
    if (force) {
      pendingForceRefreshRef.current = true;
    }
    setReloadNonce((prev) => prev + 1);
  }, []);

  const retry = useCallback(() => {
    setError(null);
    pendingForceRefreshRef.current = true;
    setReloadNonce((prev) => prev + 1);
  }, []);

  useEffect(() => {
    if (!targetId) return;
    return subscribeToBookingsCacheInvalidation(targetId, (event) => {
      if (enabledRef.current) {
        refresh(!event?.fullComplexUpdatedInPlace);
      }
    });
  }, [targetId, refresh]);

  useEffect(() => {
    const requestId = ++requestIdRef.current;

    if (prevComplexIdRef.current !== targetId) {
      prevComplexIdRef.current = targetId;
      pendingForceRefreshRef.current = false;
      setState(createEmptyCohortBookingsState(targetId));
      setError(null);
    }

    if (!targetId) {
      setState(createEmptyCohortBookingsState(''));
      setIsLoading(false);
      setError(null);
      return;
    }

    if (!enabled) {
      setIsLoading(false);
      return;
    }

    const forceRefresh = pendingForceRefreshRef.current;
    pendingForceRefreshRef.current = false;

    const controller = new AbortController();
    setIsLoading(true);
    setError(null);

    const run = async () => {
      try {
        const res = await fetchAnalyticsCohortBookings({
          complexId: targetId,
          complexDoc: complexDocRef.current,
          pageSize,
          fastLimit,
          forceRefresh,
          freshnessTtlMs,
          signal: controller.signal,
          adapter,
          onPartialProgress: (partial) => {
            if (controller.signal.aborted || requestIdRef.current !== requestId) {
              return;
            }
            setState({
              scopedComplexId: targetId,
              bookings: partial.bookings,
              hasLoaded: false,
              completeness: 'partial',
              metrics: {
                docsRead: partial.docsRead,
                pagesFetched: partial.pagesFetched,
                bookingCount: partial.bookings.length,
                fromCache: false,
                strategy: 'doc_id_cursor_paginated',
                completeness: 'partial',
                usedOverflowPagination: true,
              },
            });
          },
        });

        if (controller.signal.aborted || requestIdRef.current !== requestId) {
          return;
        }

        setState({
          scopedComplexId: targetId,
          bookings: res.bookings,
          hasLoaded: true,
          completeness: 'complete',
          metrics: res.metrics,
        });
        setError(null);
      } catch (err: any) {
        if (
          controller.signal.aborted ||
          err?.name === 'AbortError' ||
          requestIdRef.current !== requestId
        ) {
          return;
        }
        const queryError = toBookingQueryError(err, {
          operation: 'fetch_analytics_bookings',
          complexId: targetId,
        });
        console.warn('[Analytics] Error obteniendo reservas de cohortes:', queryError);
        setError(queryError);
      } finally {
        if (!controller.signal.aborted && requestIdRef.current === requestId) {
          setIsLoading(false);
        }
      }
    };

    void run();

    return () => {
      controller.abort();
    };
  }, [targetId, enabled, pageSize, fastLimit, freshnessTtlMs, reloadNonce, adapter]);

  const bookings = useMemo(
    () => (state.scopedComplexId === targetId ? state.bookings : []),
    [state.scopedComplexId, state.bookings, targetId]
  );

  const hasLoaded = state.scopedComplexId === targetId && state.hasLoaded;
  const completeness = state.scopedComplexId === targetId ? state.completeness : 'idle';
  const metrics = state.scopedComplexId === targetId ? state.metrics : null;

  return {
    bookings,
    hasLoaded,
    isLoading,
    isPartial: completeness === 'partial',
    completeness,
    error,
    metrics,
    retry,
    refresh,
  };
}

export interface UseCohortDirectoryParams {
  complexId: string;
  complexDoc?: any;
  enabled?: boolean;
  pageSize?: number;
  freshnessTtlMs?: number;
  adapter?: UsersDirectoryQueryAdapter;
}

export interface UseCohortDirectoryResult {
  directoryDocs: ComplexUserDirectoryDoc[];
  hasLoaded: boolean;
  isLoading: boolean;
  isPartial: boolean;
  completeness: 'idle' | AnalyticsBookingsCompleteness;
  error: Error | null;
  metrics: AnalyticsDirectoryCohortsMetrics | null;
  retry: () => void;
  refresh: (force?: boolean) => void;
}

interface CohortDirectoryHookState {
  scopedComplexId: string;
  directoryDocs: ComplexUserDirectoryDoc[];
  hasLoaded: boolean;
  completeness: 'idle' | AnalyticsBookingsCompleteness;
  metrics: AnalyticsDirectoryCohortsMetrics | null;
}

function createEmptyCohortDirectoryState(scopedComplexId = ''): CohortDirectoryHookState {
  return {
    scopedComplexId,
    directoryDocs: [],
    hasLoaded: false,
    completeness: 'idle',
    metrics: null,
  };
}

/**
 * Hook desacoplado de cohortes de retención sobre `complex_user_directory`.
 * Reemplaza las descargas completas de `/users` y `/bookings` en `RetentionStats` y `AnalyticsView`.
 */
export function useCohortDirectory({
  complexId,
  complexDoc,
  enabled = true,
  pageSize = DEFAULT_ANALYTICS_DIRECTORY_PAGE_SIZE,
  freshnessTtlMs = DEFAULT_USERS_CACHE_TTL_MS,
  adapter,
}: UseCohortDirectoryParams): UseCohortDirectoryResult {
  const targetId = String(complexId || '').trim();
  const [state, setState] = useState<CohortDirectoryHookState>(() =>
    createEmptyCohortDirectoryState(targetId)
  );
  const [isLoading, setIsLoading] = useState<boolean>(false);
  const [error, setError] = useState<Error | null>(null);
  const [reloadNonce, setReloadNonce] = useState<number>(0);

  const requestIdRef = useRef<number>(0);
  const prevComplexIdRef = useRef<string>(targetId);
  const pendingForceRefreshRef = useRef<boolean>(false);
  const complexDocRef = useRef<any>(complexDoc);
  complexDocRef.current = complexDoc;
  const enabledRef = useRef<boolean>(enabled);
  enabledRef.current = enabled;

  const refresh = useCallback((force = false) => {
    if (force) {
      pendingForceRefreshRef.current = true;
    }
    setReloadNonce((prev) => prev + 1);
  }, []);

  const retry = useCallback(() => {
    setError(null);
    pendingForceRefreshRef.current = true;
    setReloadNonce((prev) => prev + 1);
  }, []);

  useEffect(() => {
    if (!targetId) return;
    return subscribeToUsersCacheInvalidation(targetId, (event) => {
      if (enabledRef.current && event.affectsDirectory) {
        refresh(true);
      }
    });
  }, [targetId, refresh]);

  useEffect(() => {
    const requestId = ++requestIdRef.current;

    if (prevComplexIdRef.current !== targetId) {
      prevComplexIdRef.current = targetId;
      pendingForceRefreshRef.current = false;
      setState(createEmptyCohortDirectoryState(targetId));
      setError(null);
    }

    if (!targetId) {
      setState(createEmptyCohortDirectoryState(''));
      setIsLoading(false);
      setError(null);
      return;
    }

    if (!enabled) {
      setIsLoading(false);
      return;
    }

    const forceRefresh = pendingForceRefreshRef.current;
    pendingForceRefreshRef.current = false;

    const controller = new AbortController();
    setIsLoading(true);
    setError(null);

    const run = async () => {
      try {
        const res = await fetchDirectoryCohortUsers({
          complexId: targetId,
          complexDoc: complexDocRef.current,
          pageSize,
          forceRefresh,
          freshnessTtlMs,
          signal: controller.signal,
          adapter,
          onPartialProgress: (partial) => {
            if (controller.signal.aborted || requestIdRef.current !== requestId) {
              return;
            }
            setState({
              scopedComplexId: targetId,
              directoryDocs: partial.directoryDocs,
              hasLoaded: false,
              completeness: 'partial',
              metrics: {
                docsRead: partial.docsRead,
                pagesFetched: partial.pagesFetched,
                userCount: partial.directoryDocs.length,
                fromCache: false,
                completeness: 'partial',
                usedOverflowPagination: true,
              },
            });
          },
        });

        if (controller.signal.aborted || requestIdRef.current !== requestId) {
          return;
        }

        setState({
          scopedComplexId: targetId,
          directoryDocs: res.directoryDocs,
          hasLoaded: true,
          completeness: res.metrics.completeness,
          metrics: res.metrics,
        });
        setError(null);
      } catch (err: any) {
        if (
          controller.signal.aborted ||
          err?.name === 'AbortError' ||
          requestIdRef.current !== requestId
        ) {
          return;
        }
        console.warn('[Analytics] Error obteniendo directorio para cohortes:', err);
        setError(err instanceof Error ? err : new Error(String(err?.message || 'Error al cargar cohortes')));
      } finally {
        if (!controller.signal.aborted && requestIdRef.current === requestId) {
          setIsLoading(false);
        }
      }
    };

    void run();

    return () => {
      controller.abort();
    };
  }, [targetId, enabled, pageSize, freshnessTtlMs, reloadNonce, adapter]);

  const directoryDocs = useMemo(
    () => (state.scopedComplexId === targetId ? state.directoryDocs : []),
    [state.scopedComplexId, state.directoryDocs, targetId]
  );

  const hasLoaded = state.scopedComplexId === targetId && state.hasLoaded;
  const completeness = state.scopedComplexId === targetId ? state.completeness : 'idle';
  const metrics = state.scopedComplexId === targetId ? state.metrics : null;

  return {
    directoryDocs,
    hasLoaded,
    isLoading,
    isPartial: completeness === 'partial',
    completeness,
    error,
    metrics,
    retry,
    refresh,
  };
}

