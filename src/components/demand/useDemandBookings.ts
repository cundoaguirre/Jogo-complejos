import { useCallback, useEffect, useRef, useState } from 'react';
import {
  BookingQueryError,
  fetchBookingsInDateRange,
  fetchBookingsPage,
  type BookingPageCursor,
  type BookingQueryAdapter,
  type BookingRangeCoverage,
} from '../../lib/bookings';
import type { Match } from '../../types';
import { resolveDemandPeriodRange, type PeriodFilter } from './demandAnalytics';

export const DEMAND_HISTORICAL_PAGE_SIZE = 200;
export const DEMAND_HISTORICAL_MAX_PAGES_PER_BATCH = 5;

export type DemandBookingsDataState =
  | 'idle'
  | 'loading'
  | 'complete'
  | 'partial'
  | 'empty'
  | 'error';

export interface DemandHistoricalState {
  status: 'idle' | 'loading' | 'partial' | 'complete' | 'error';
  items: Match[];
  cursor: BookingPageCursor | null;
  pagesLoaded: number;
  hasMore: boolean;
  error: BookingQueryError | null;
}

export interface UseDemandBookingsParams {
  complexId: string;
  filter: PeriodFilter;
  venue?: any;
  propBookings?: Match[];
  freshnessTtlMs?: number;
  adapter?: BookingQueryAdapter;
  historicalPageSize?: number;
  historicalMaxPagesPerBatch?: number;
}

export interface UseDemandBookingsResult {
  bookings: Match[];
  dataState: DemandBookingsDataState;
  loading: boolean;
  error: BookingQueryError | null;
  coverage: BookingRangeCoverage | null;
  fromCache: boolean;
  periodRange: { startDate: string; endDate: string; timeZone: string } | null;
  isHistoricalMode: boolean;
  historical: DemandHistoricalState;
  loadHistoricalBatch: (options?: { reset?: boolean }) => Promise<void>;
  refreshCurrentPeriod: () => void;
}

function createEmptyHistoricalState(): DemandHistoricalState {
  return {
    status: 'idle',
    items: [],
    cursor: null,
    pagesLoaded: 0,
    hasMore: false,
    error: null,
  };
}

function isAbortLikeError(err: unknown): boolean {
  return Boolean(err && typeof err === 'object' && (err as any).name === 'AbortError');
}

export interface ExecuteDemandHistoricalBatchParams {
  complexId: string;
  prevState?: DemandHistoricalState;
  reset?: boolean;
  historicalPageSize?: number;
  historicalMaxPagesPerBatch?: number;
  adapter?: BookingQueryAdapter;
  signal?: AbortSignal;
  isStale?: () => boolean;
}

/**
 * Ejecuta un lote acotado de paginación por cursor para modo histórico (`all`),
 * deduplicando IDs entre páginas y diferenciando explícitamente resultado parcial vs completo.
 * Retorna `null` si la ejecución fue cancelada o invalidada por una solicitud más reciente.
 */
export async function executeDemandHistoricalBatch({
  complexId,
  prevState: prevStateInput,
  reset = false,
  historicalPageSize = DEMAND_HISTORICAL_PAGE_SIZE,
  historicalMaxPagesPerBatch = DEMAND_HISTORICAL_MAX_PAGES_PER_BATCH,
  adapter,
  signal,
  isStale,
}: ExecuteDemandHistoricalBatchParams): Promise<DemandHistoricalState | null> {
  const cleanComplexId = String(complexId || '').trim();
  if (!cleanComplexId) {
    return createEmptyHistoricalState();
  }

  const checkStale = () => Boolean(signal?.aborted || isStale?.());

  const prevState = reset
    ? createEmptyHistoricalState()
    : prevStateInput ?? createEmptyHistoricalState();

  if (!reset && prevState.status === 'complete') {
    return prevState;
  }

  const seenIds = new Set<string>(prevState.items.map((b) => String(b.id)));
  const accumulated = [...prevState.items];
  let nextCursor = reset ? null : prevState.cursor;
  let pagesLoaded = reset ? 0 : prevState.pagesLoaded;
  let hasMore = true;

  try {
    for (let pageIdx = 0; pageIdx < historicalMaxPagesPerBatch; pageIdx++) {
      if (checkStale()) {
        return null;
      }

      const page = await fetchBookingsPage({
        complexId: cleanComplexId,
        pageSize: historicalPageSize,
        direction: 'desc',
        cursor: nextCursor,
        adapter,
      });

      if (checkStale()) {
        return null;
      }

      for (const item of page.items) {
        const itemId = String(item.id);
        if (!seenIds.has(itemId)) {
          seenIds.add(itemId);
          accumulated.push(item);
        }
      }

      pagesLoaded += 1;
      nextCursor = page.nextCursor;
      hasMore = page.hasMore;

      if (!hasMore || !nextCursor) {
        hasMore = false;
        break;
      }
    }

    return {
      status: hasMore ? 'partial' : 'complete',
      items: accumulated,
      cursor: nextCursor,
      pagesLoaded,
      hasMore,
      error: null,
    };
  } catch (err) {
    if (checkStale() || isAbortLikeError(err)) {
      return null;
    }
    const queryError =
      err instanceof BookingQueryError
        ? err
        : new BookingQueryError(
            err instanceof Error ? err.message : String(err ?? 'Error cargando histórico'),
            {
              code: 'unknown',
              operation: 'fetch_page',
              complexId: cleanComplexId,
              cause: err,
            }
          );

    return {
      status: 'error',
      items: accumulated,
      cursor: nextCursor,
      pagesLoaded,
      hasMore,
      error: queryError,
    };
  }
}

/**
 * Hook de acceso a datos bajo demanda para DemandHeatmapModal.
 *
 * - Para períodos acotados (`today`, `week`, `prev_week`, `month`, `prev_month`):
 *   reutiliza `fetchBookingsInDateRange` + caché por cobertura, sin abrir listeners globales.
 * - Para `all` (histórico completo): nunca ejecuta descarga automática al seleccionar la opción;
 *   requiere disparo explícito mediante `loadHistoricalBatch()` usando paginación por cursor
 *   controlada en lotes, diferenciando estado parcial vs completo.
 * - Descarta respuestas obsoletas ante cambios rápidos de período o cierre del modal.
 */
export function useDemandBookings({
  complexId,
  filter,
  venue,
  propBookings,
  freshnessTtlMs,
  adapter,
  historicalPageSize = DEMAND_HISTORICAL_PAGE_SIZE,
  historicalMaxPagesPerBatch = DEMAND_HISTORICAL_MAX_PAGES_PER_BATCH,
}: UseDemandBookingsParams): UseDemandBookingsResult {
  const hasBookingsProp = propBookings !== undefined;
  const cleanComplexId = String(complexId || '').trim();

  const [boundedBookings, setBoundedBookings] = useState<Match[]>([]);
  const [boundedState, setBoundedState] = useState<DemandBookingsDataState>('idle');
  const [boundedError, setBoundedError] = useState<BookingQueryError | null>(null);
  const [boundedCoverage, setBoundedCoverage] = useState<BookingRangeCoverage | null>(null);
  const [fromCache, setFromCache] = useState<boolean>(false);
  const [reloadSeq, setReloadSeq] = useState<number>(0);

  const [historical, setHistorical] = useState<DemandHistoricalState>(createEmptyHistoricalState);
  const historicalSessionByComplexRef = useRef<Map<string, DemandHistoricalState>>(new Map());
  const requestSeqRef = useRef<number>(0);
  const abortControllerRef = useRef<AbortController | null>(null);
  const isMountedRef = useRef<boolean>(true);
  const pendingForceRefreshRef = useRef<boolean>(false);

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
      abortControllerRef.current?.abort();
    };
  }, []);

  const periodRange =
    !hasBookingsProp && filter !== 'all'
      ? resolveDemandPeriodRange(filter, venue)
      : null;
  const rangeStartDate = periodRange?.startDate ?? '';
  const rangeEndDate = periodRange?.endDate ?? '';

  // Al cambiar de complejo, restaurar o reiniciar el estado histórico de sesión sin cruzar sedes
  useEffect(() => {
    if (hasBookingsProp) return;
    const saved = cleanComplexId
      ? historicalSessionByComplexRef.current.get(cleanComplexId)
      : undefined;
    setHistorical(saved ?? createEmptyHistoricalState());
  }, [cleanComplexId, hasBookingsProp]);

  // Efecto para períodos temporales acotados
  useEffect(() => {
    if (hasBookingsProp) return;

    abortControllerRef.current?.abort();

    if (!cleanComplexId) {
      setBoundedBookings([]);
      setBoundedError(null);
      setBoundedCoverage(null);
      setFromCache(false);
      setBoundedState('empty');
      return;
    }

    if (filter === 'all') {
      const saved = historicalSessionByComplexRef.current.get(cleanComplexId);
      setHistorical((prev) =>
        prev.status === 'loading' ? saved ?? createEmptyHistoricalState() : prev
      );
      return;
    }

    if (!rangeStartDate || !rangeEndDate) {
      return;
    }

    const reqId = ++requestSeqRef.current;
    const controller = new AbortController();
    abortControllerRef.current = controller;
    const shouldForceRefresh = pendingForceRefreshRef.current;

    setBoundedState('loading');
    setBoundedError(null);

    fetchBookingsInDateRange(cleanComplexId, rangeStartDate, rangeEndDate, {
      freshnessTtlMs,
      forceRefresh: shouldForceRefresh,
      signal: controller.signal,
      adapter,
    })
      .then((res) => {
        if (!isMountedRef.current || controller.signal.aborted || reqId !== requestSeqRef.current) {
          return;
        }
        pendingForceRefreshRef.current = false;
        setBoundedBookings(res.bookings);
        setBoundedCoverage(res.coverage);
        setFromCache(res.fromCache);
        setBoundedError(null);
        if (!res.coverage.isComplete) {
          setBoundedState('partial');
        } else {
          setBoundedState(res.bookings.length > 0 ? 'complete' : 'empty');
        }
      })
      .catch((err) => {
        if (
          !isMountedRef.current ||
          controller.signal.aborted ||
          reqId !== requestSeqRef.current ||
          isAbortLikeError(err)
        ) {
          return;
        }
        pendingForceRefreshRef.current = false;
        const queryError =
          err instanceof BookingQueryError
            ? err
            : new BookingQueryError(
                err instanceof Error ? err.message : String(err ?? 'Error consultando reservas'),
                {
                  code: 'unknown',
                  operation: 'fetch_page',
                  complexId: cleanComplexId,
                  range: { startDate: rangeStartDate, endDate: rangeEndDate },
                  cause: err,
                }
              );
        setBoundedError(queryError);
        setBoundedBookings([]);
        setBoundedCoverage(null);
        setFromCache(false);
        setBoundedState('error');
      });

    return () => {
      controller.abort();
    };
  }, [
    hasBookingsProp,
    cleanComplexId,
    filter,
    rangeStartDate,
    rangeEndDate,
    freshnessTtlMs,
    reloadSeq,
    adapter,
  ]);

  const loadHistoricalBatch = useCallback(
    async (options?: { reset?: boolean }) => {
      if (hasBookingsProp || !cleanComplexId) return;

      abortControllerRef.current?.abort();
      const reqId = ++requestSeqRef.current;
      const controller = new AbortController();
      abortControllerRef.current = controller;

      const prevState = options?.reset
        ? createEmptyHistoricalState()
        : historicalSessionByComplexRef.current.get(cleanComplexId) ?? createEmptyHistoricalState();

      if (!options?.reset && prevState.status === 'complete') {
        setHistorical(prevState);
        return;
      }

      setHistorical({
        status: 'loading',
        items: [...prevState.items],
        cursor: prevState.cursor,
        pagesLoaded: prevState.pagesLoaded,
        hasMore: true,
        error: null,
      });

      const result = await executeDemandHistoricalBatch({
        complexId: cleanComplexId,
        prevState,
        reset: options?.reset,
        historicalPageSize,
        historicalMaxPagesPerBatch,
        adapter,
        signal: controller.signal,
        isStale: () => !isMountedRef.current || reqId !== requestSeqRef.current,
      });

      if (!result || !isMountedRef.current || controller.signal.aborted || reqId !== requestSeqRef.current) {
        return;
      }

      historicalSessionByComplexRef.current.set(cleanComplexId, result);
      setHistorical(result);
    },
    [
      hasBookingsProp,
      cleanComplexId,
      historicalPageSize,
      historicalMaxPagesPerBatch,
      adapter,
    ]
  );

  const refreshCurrentPeriod = useCallback(() => {
    if (hasBookingsProp) return;
    if (filter === 'all') {
      historicalSessionByComplexRef.current.delete(cleanComplexId);
      void loadHistoricalBatch({ reset: true });
      return;
    }
    pendingForceRefreshRef.current = true;
    setReloadSeq((n) => n + 1);
  }, [hasBookingsProp, filter, cleanComplexId, loadHistoricalBatch]);

  if (hasBookingsProp) {
    const safeProp = Array.isArray(propBookings) ? propBookings : [];
    return {
      bookings: safeProp,
      dataState: safeProp.length > 0 ? 'complete' : 'empty',
      loading: false,
      error: null,
      coverage: null,
      fromCache: false,
      periodRange: null,
      isHistoricalMode: filter === 'all',
      historical: {
        status: 'complete',
        items: safeProp,
        cursor: null,
        pagesLoaded: 1,
        hasMore: false,
        error: null,
      },
      loadHistoricalBatch: async () => {},
      refreshCurrentPeriod: () => {},
    };
  }

  if (filter === 'all') {
    const histDataState: DemandBookingsDataState =
      historical.status === 'idle'
        ? 'idle'
        : historical.status === 'loading'
          ? 'loading'
          : historical.status === 'error'
            ? 'error'
            : historical.status === 'partial'
              ? 'partial'
              : historical.items.length > 0
                ? 'complete'
                : 'empty';

    return {
      bookings: historical.items,
      dataState: histDataState,
      loading: historical.status === 'loading',
      error: historical.error,
      coverage: null,
      fromCache: false,
      periodRange: null,
      isHistoricalMode: true,
      historical,
      loadHistoricalBatch,
      refreshCurrentPeriod,
    };
  }

  return {
    bookings: boundedBookings,
    dataState: boundedState,
    loading: boundedState === 'loading',
    error: boundedError,
    coverage: boundedCoverage,
    fromCache,
    periodRange,
    isHistoricalMode: false,
    historical,
    loadHistoricalBatch,
    refreshCurrentPeriod,
  };
}
