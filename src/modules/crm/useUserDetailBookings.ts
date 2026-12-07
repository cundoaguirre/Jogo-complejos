import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  DEFAULT_BOOKING_CACHE_TTL_MS,
  subscribeToBookingsCacheInvalidation,
  toBookingQueryError,
  type BookingQueryAdapter,
  type BookingQueryError,
} from '../../lib/bookings';
import {
  DEFAULT_USER_DETAIL_BOOKINGS_FAST_LIMIT,
  DEFAULT_USER_DETAIL_BOOKINGS_PAGE_SIZE,
  fetchUserDetailBookings,
  type UserDetailBookingsQueryMetrics,
} from '../../lib/userDetailQueries';
import type { Match } from '../../types';

export interface UseUserDetailBookingsParams {
  complexId: string;
  complexDoc?: any;
  enabled?: boolean;
  pageSize?: number;
  fastLimit?: number;
  freshnessTtlMs?: number;
  adapter?: BookingQueryAdapter;
}

export interface UseUserDetailBookingsResult {
  bookings: Match[];
  hasLoaded: boolean;
  isLoading: boolean;
  error: BookingQueryError | null;
  metrics: UserDetailBookingsQueryMetrics | null;
  retry: () => void;
  refresh: (force?: boolean) => void;
}

interface UserDetailBookingsHookState {
  scopedComplexId: string;
  bookings: Match[];
  hasLoaded: boolean;
  metrics: UserDetailBookingsQueryMetrics | null;
}

function createEmptyUserDetailBookingsState(scopedComplexId = ''): UserDetailBookingsHookState {
  return {
    scopedComplexId,
    bookings: [],
    hasLoaded: false,
    metrics: null,
  };
}

/**
 * Hook desacoplado de carga bajo demanda para `UserDetailModal`.
 * - No consume `activeBookings` globales ni abre listeners `onSnapshot`.
 * - Produce 0 lecturas mientras el modal está cerrado (`enabled = false`).
 * - Aísla estrictamente por `complexId` y protege contra race conditions mediante
 *   `AbortController` y contador `requestIdRef`.
 * - Reutiliza caché retenida entre aperturas de usuarios distintos del mismo complejo sin mutaciones.
 * - Se refresca automáticamente ante invalidaciones cuando el modal está abierto.
 */
export function useUserDetailBookings({
  complexId,
  complexDoc,
  enabled = true,
  pageSize = DEFAULT_USER_DETAIL_BOOKINGS_PAGE_SIZE,
  fastLimit = DEFAULT_USER_DETAIL_BOOKINGS_FAST_LIMIT,
  freshnessTtlMs = DEFAULT_BOOKING_CACHE_TTL_MS,
  adapter,
}: UseUserDetailBookingsParams): UseUserDetailBookingsResult {
  const targetId = String(complexId || '').trim();
  const [state, setState] = useState<UserDetailBookingsHookState>(() =>
    createEmptyUserDetailBookingsState(targetId)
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
      setState(createEmptyUserDetailBookingsState(targetId));
      setError(null);
    }

    if (!targetId) {
      setState(createEmptyUserDetailBookingsState(''));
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
        const res = await fetchUserDetailBookings({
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
          operation: 'fetch_user_detail_bookings',
          complexId: targetId,
        });
        console.warn('[UserDetailModal] Error obteniendo reservas del cliente:', queryError);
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
