import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  DEFAULT_BOOKING_CACHE_TTL_MS,
  subscribeToBookingsCacheInvalidation,
  toBookingQueryError,
  type BookingQueryAdapter,
  type BookingQueryError,
} from '../../lib/bookings';
import {
  buildCrmActivityIndex,
  type CrmActivityIndexResult,
} from '../../lib/crmActivityIndex';
import {
  DEFAULT_CRM_BOOKINGS_FAST_LIMIT,
  DEFAULT_CRM_BOOKINGS_PAGE_SIZE,
  fetchCrmComplexBookings,
  type CrmBookingsQueryMetrics,
} from '../../lib/crmQueries';
import type { BookingTemporalContext } from '../../shared/temporal';
import type { Match, User } from '../../types';

export interface UseCrmBookingsParams {
  complexId: string;
  complexDoc?: any;
  enabled?: boolean;
  pageSize?: number;
  fastLimit?: number;
  freshnessTtlMs?: number;
  adapter?: BookingQueryAdapter;
}

export interface UseCrmBookingsResult {
  bookings: Match[];
  hasLoaded: boolean;
  isLoading: boolean;
  error: BookingQueryError | null;
  metrics: CrmBookingsQueryMetrics | null;
  retry: () => void;
  refresh: (force?: boolean) => void;
}

interface CrmBookingsHookState {
  scopedComplexId: string;
  bookings: Match[];
  hasLoaded: boolean;
  metrics: CrmBookingsQueryMetrics | null;
}

function createEmptyCrmBookingsState(scopedComplexId = ''): CrmBookingsHookState {
  return {
    scopedComplexId,
    bookings: [],
    hasLoaded: false,
    metrics: null,
  };
}

/**
 * Hook desacoplado de carga acotada y paginada de reservas para CRM.
 * - No usa `activeBookings` globales ni `subscribeToBookings`.
 * - Aísla estrictamente por `complexId` (al cambiar de sede descarta el estado anterior de inmediato).
 * - Protege contra carreras con `AbortController` y contador `requestIdRef`.
 * - Reutiliza caché TTL (`bookingQueryCache`) entre cambios de pestaña sin mutaciones.
 * - Se invalida automáticamente mediante `subscribeToBookingsCacheInvalidation`.
 */
export function useCrmBookings({
  complexId,
  complexDoc,
  enabled = true,
  pageSize = DEFAULT_CRM_BOOKINGS_PAGE_SIZE,
  fastLimit = DEFAULT_CRM_BOOKINGS_FAST_LIMIT,
  freshnessTtlMs = DEFAULT_BOOKING_CACHE_TTL_MS,
  adapter,
}: UseCrmBookingsParams): UseCrmBookingsResult {
  const targetId = String(complexId || '').trim();
  const [state, setState] = useState<CrmBookingsHookState>(() =>
    createEmptyCrmBookingsState(targetId)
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

  // Reaccionar a mutaciones de reservas del complejo cuando CRM está activo/visible;
  // si está inactivo, `invalidateBookingsCache` ya limpió la caché y refrescará al reabrir CRM.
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
      setState(createEmptyCrmBookingsState(targetId));
      setError(null);
    }

    if (!targetId) {
      setState(createEmptyCrmBookingsState(''));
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
        const res = await fetchCrmComplexBookings({
          complexId: targetId,
          complexDoc: complexDocRef.current,
          pageSize,
          fastLimit,
          forceRefresh,
          freshnessTtlMs,
          signal: controller.signal,
          adapter,
        });

        if (controller.signal.aborted || requestIdRef.current !== requestId) {
          return;
        }

        setState({
          scopedComplexId: targetId,
          bookings: res.bookings,
          hasLoaded: true,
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
          operation: 'fetch_crm_bookings',
          complexId: targetId,
        });
        console.warn('[CRM] Error obteniendo reservas de CRM:', queryError);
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
  const metrics = state.scopedComplexId === targetId ? state.metrics : null;

  return {
    bookings,
    hasLoaded,
    isLoading,
    error,
    metrics,
    retry,
    refresh,
  };
}

export interface UseCrmActivityIndexParams extends UseCrmBookingsParams {
  users: User[];
  hiddenRegisteredUsers?: User[];
  deletedPlayerKeys?: string[];
  systemDate?: Date;
  temporalContext?: BookingTemporalContext;
}

export interface UseCrmActivityIndexResult extends CrmActivityIndexResult {
  bookings: Match[];
  hasLoadedBookings: boolean;
  isLoading: boolean;
  error: BookingQueryError | null;
  metrics: CrmBookingsQueryMetrics | null;
  retry: () => void;
  refresh: (force?: boolean) => void;
}

/**
 * Hook integral de índice de actividad CRM desacoplado de `activeBookings`.
 * Mantiene `buildCrmActivityIndex` pura: cuando solo cambian `users`, `hiddenRegisteredUsers`
 * o filtros locales, recalcula en memoria sin lecturas adicionales a Firestore.
 */
export function useCrmActivityIndex({
  complexId,
  complexDoc,
  users,
  hiddenRegisteredUsers = [],
  deletedPlayerKeys = [],
  systemDate,
  temporalContext,
  enabled = true,
  pageSize,
  fastLimit,
  freshnessTtlMs,
  adapter,
}: UseCrmActivityIndexParams): UseCrmActivityIndexResult {
  const targetId = String(complexId || '').trim();
  const {
    bookings,
    hasLoaded,
    isLoading,
    error,
    metrics,
    retry,
    refresh,
  } = useCrmBookings({
    complexId: targetId,
    complexDoc,
    enabled,
    pageSize,
    fastLimit,
    freshnessTtlMs,
    adapter,
  });

  const resolvedTemporalContext = temporalContext ?? complexDoc;

  const indexResult = useMemo(() => {
    return buildCrmActivityIndex(
      users,
      bookings,
      targetId,
      systemDate ?? new Date(),
      deletedPlayerKeys,
      hiddenRegisteredUsers,
      resolvedTemporalContext
    );
  }, [
    users,
    bookings,
    targetId,
    systemDate,
    deletedPlayerKeys,
    hiddenRegisteredUsers,
    resolvedTemporalContext,
  ]);

  return {
    ...indexResult,
    bookings,
    hasLoadedBookings: hasLoaded,
    isLoading,
    error,
    metrics,
    retry,
    refresh,
  };
}
