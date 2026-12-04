import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { doc, getDoc } from 'firebase/firestore';
import {
  BookingQueryError,
  fetchBookingsInDateRange,
  type BookingQueryAdapter,
  type BookingRangeCoverage,
} from '../../../lib/bookings';
import { db } from '../../../lib/firebase';
import { COMPLEJOS_COLLECTION, getCachedVenueProfile } from '../../../lib/firestoreSync';
import { DEFAULT_COMPLEX_TIMEZONE, resolveTemporalTimeZone } from '../../../shared/temporal';
import type { Match } from '../../../types';
import {
  computeFinanceIncomeChartData,
  resolveFinanceChartPeriodRange,
  type FinanceChartDateBounds,
  type FinanceChartPeriod,
  type FinanceChartPoint,
} from '../domain/incomeChart';

export type FinanceChartDataState =
  | 'idle'
  | 'loading'
  | 'complete'
  | 'partial'
  | 'empty'
  | 'error';

export type VenueTimeZoneResolver = (complexId: string, signal?: AbortSignal) => Promise<string>;

export interface UseFinanceChartDataParams {
  isOpen: boolean;
  complexId?: string;
  period: FinanceChartPeriod;
  freshnessTtlMs?: number;
  adapter?: BookingQueryAdapter;
  resolveTimeZone?: VenueTimeZoneResolver;
  nowMs?: number;
}

export interface UseFinanceChartDataResult {
  chartData: FinanceChartPoint[];
  totalAmount: number;
  includedBookingsCount: number;
  bookingsCount: number;
  complexTimeZone: string;
  periodRange: FinanceChartDateBounds;
  coverage: BookingRangeCoverage | null;
  fromCache: boolean;
  dataState: FinanceChartDataState;
  loading: boolean;
  error: BookingQueryError | null;
  reload: () => void;
}

async function defaultResolveComplexTimeZone(
  complexId: string,
  signal?: AbortSignal
): Promise<string> {
  const cached = getCachedVenueProfile(complexId);
  if (cached) {
    return resolveTemporalTimeZone(cached);
  }
  if (signal?.aborted) {
    const abortErr = new Error('Consulta de zona horaria cancelada.');
    abortErr.name = 'AbortError';
    throw abortErr;
  }
  try {
    const snap = await getDoc(doc(db, COMPLEJOS_COLLECTION, complexId));
    if (snap.exists()) {
      return resolveTemporalTimeZone(snap.data());
    }
  } catch (err) {
    // Si falla el perfil del complejo por falta de conectividad, no ocultamos un error de permisos
    const code = (err as any)?.code;
    if (code === 'permission-denied' || code === 'unavailable') {
      throw err;
    }
  }
  return DEFAULT_COMPLEX_TIMEZONE;
}

function isAbortLikeError(err: unknown): boolean {
  return Boolean(err && typeof err === 'object' && (err as any).name === 'AbortError');
}

export interface FetchFinanceChartSnapshotParams {
  complexId: string;
  period: FinanceChartPeriod;
  cachedTimeZone?: string;
  freshnessTtlMs?: number;
  forceRefresh?: boolean;
  signal?: AbortSignal;
  adapter?: BookingQueryAdapter;
  resolveTimeZone?: VenueTimeZoneResolver;
  nowMs?: number;
}

export interface FetchFinanceChartSnapshotResult {
  complexTimeZone: string;
  bookings: Match[];
  coverage: BookingRangeCoverage;
  fromCache: boolean;
  dataState: Extract<FinanceChartDataState, 'complete' | 'partial' | 'empty'>;
}

/**
 * Resuelve la zona horaria del complejo (priorizando caché compartida de `complejos/{id}`),
 * calcula los límites exactos del período y consulta `/bookings` bajo demanda.
 */
export async function fetchFinanceChartSnapshot({
  complexId,
  period,
  cachedTimeZone,
  freshnessTtlMs,
  forceRefresh = false,
  signal,
  adapter,
  resolveTimeZone = defaultResolveComplexTimeZone,
  nowMs,
}: FetchFinanceChartSnapshotParams): Promise<FetchFinanceChartSnapshotResult> {
  const cleanComplexId = String(complexId || '').trim();
  let resolvedTz = cachedTimeZone;
  if (!resolvedTz) {
    const fromShared = getCachedVenueProfile(cleanComplexId);
    if (fromShared) {
      resolvedTz = resolveTemporalTimeZone(fromShared);
    } else {
      resolvedTz = await resolveTimeZone(cleanComplexId, signal);
    }
  }

  if (signal?.aborted) {
    const abortErr = new Error('Consulta financiera cancelada.');
    abortErr.name = 'AbortError';
    throw abortErr;
  }

  const targetRange = resolveFinanceChartPeriodRange(period, resolvedTz, nowMs);
  const res = await fetchBookingsInDateRange(
    cleanComplexId,
    targetRange.startDate,
    targetRange.endDate,
    {
      freshnessTtlMs,
      forceRefresh,
      signal,
      adapter,
    }
  );

  const dataState: Extract<FinanceChartDataState, 'complete' | 'partial' | 'empty'> =
    !res.coverage.isComplete
      ? 'partial'
      : res.bookings.length > 0
        ? 'complete'
        : 'empty';

  return {
    complexTimeZone: resolvedTz,
    bookings: res.bookings,
    coverage: res.coverage,
    fromCache: res.fromCache,
    dataState,
  };
}

/**
 * Hook de datos bajo demanda para FinanceChartModal.
 *
 * - Solo consulta cuando `isOpen === true` y `complexId` está definido.
 * - No abre listeners globales ni descarga toda la colección `/bookings`.
 * - Reutiliza caché en memoria cuando cubre el período seleccionado.
 * - Protege contra respuestas obsoletas si el usuario cambia rápido de período o cierra el modal.
 */
export function useFinanceChartData({
  isOpen,
  complexId = '',
  period,
  freshnessTtlMs,
  adapter,
  resolveTimeZone = defaultResolveComplexTimeZone,
  nowMs,
}: UseFinanceChartDataParams): UseFinanceChartDataResult {
  const cleanComplexId = String(complexId || '').trim();
  const cachedInitialProfile = cleanComplexId ? getCachedVenueProfile(cleanComplexId) : null;
  const initialTz = cachedInitialProfile
    ? resolveTemporalTimeZone(cachedInitialProfile)
    : DEFAULT_COMPLEX_TIMEZONE;

  const [complexTimeZone, setComplexTimeZone] = useState<string>(initialTz);
  const [bookings, setBookings] = useState<Match[]>([]);
  const [coverage, setCoverage] = useState<BookingRangeCoverage | null>(null);
  const [fromCache, setFromCache] = useState<boolean>(false);
  const [dataState, setDataState] = useState<FinanceChartDataState>('idle');
  const [error, setError] = useState<BookingQueryError | null>(null);
  const [reloadSeq, setReloadSeq] = useState<number>(0);

  const requestSeqRef = useRef<number>(0);
  const abortControllerRef = useRef<AbortController | null>(null);
  const isMountedRef = useRef<boolean>(true);
  const tzCacheRef = useRef<Map<string, string>>(new Map());
  const pendingForceRefreshRef = useRef<boolean>(false);

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
      abortControllerRef.current?.abort();
    };
  }, []);

  useEffect(() => {
    if (!isOpen || !cleanComplexId) {
      abortControllerRef.current?.abort();
      setDataState('idle');
      setError(null);
      return;
    }

    abortControllerRef.current?.abort();
    const reqId = ++requestSeqRef.current;
    const controller = new AbortController();
    abortControllerRef.current = controller;
    const shouldForceRefresh = pendingForceRefreshRef.current;

    setDataState('loading');
    setError(null);

    fetchFinanceChartSnapshot({
      complexId: cleanComplexId,
      period,
      cachedTimeZone: tzCacheRef.current.get(cleanComplexId),
      freshnessTtlMs,
      forceRefresh: shouldForceRefresh,
      signal: controller.signal,
      adapter,
      resolveTimeZone,
      nowMs,
    })
      .then((snapshot) => {
        if (!isMountedRef.current || controller.signal.aborted || reqId !== requestSeqRef.current) {
          return;
        }
        pendingForceRefreshRef.current = false;
        tzCacheRef.current.set(cleanComplexId, snapshot.complexTimeZone);
        setComplexTimeZone(snapshot.complexTimeZone);
        setBookings(snapshot.bookings);
        setCoverage(snapshot.coverage);
        setFromCache(snapshot.fromCache);
        setError(null);
        setDataState(snapshot.dataState);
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
              err instanceof Error ? err.message : String(err ?? 'Error cargando gráfico financiero'),
              {
                code:
                  (err as any)?.code === 'permission-denied'
                    ? 'permission-denied'
                    : (err as any)?.code === 'unavailable'
                      ? 'unavailable'
                      : 'unknown',
                firestoreCode: (err as any)?.code,
                operation: 'fetch_page',
                complexId: cleanComplexId,
                cause: err,
              }
            );
      setError(queryError);
      setBookings([]);
      setCoverage(null);
      setFromCache(false);
      setDataState('error');
    });

    return () => {
      controller.abort();
    };
  }, [
    isOpen,
    cleanComplexId,
    period,
    freshnessTtlMs,
    reloadSeq,
    adapter,
    resolveTimeZone,
    nowMs,
  ]);

  const computed = useMemo(
    () =>
      computeFinanceIncomeChartData({
        bookings,
        period,
        complexTimeZone,
        nowMs,
      }),
    [bookings, period, complexTimeZone, nowMs]
  );

  const reload = useCallback(() => {
    pendingForceRefreshRef.current = true;
    setReloadSeq((n) => n + 1);
  }, []);

  return {
    chartData: computed.chartData,
    totalAmount: computed.totalAmount,
    includedBookingsCount: computed.includedBookingsCount,
    bookingsCount: bookings.length,
    complexTimeZone,
    periodRange: computed.range,
    coverage,
    fromCache,
    dataState,
    loading: dataState === 'loading',
    error,
    reload,
  };
}
