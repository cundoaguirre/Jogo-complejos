import { useCallback, useEffect, useRef, useState } from 'react';
import {
  subscribeToBookingsCacheInvalidation,
  toBookingQueryError,
  type BookingQueryAdapter,
} from '../../../lib/bookings';
import {
  subscribeToFinanceCacheInvalidation,
  type FinanceQueryAdapter,
} from '../../../lib/financeQueries';
import {
  fetchReportPeriodData,
  type ReportPeriodQueryMetrics,
} from '../../../lib/reportQueries';
import { downloadUnifiedWeeklyReportPdf } from '../../../lib/weeklyReportPdfGenerator';
import { resolveTemporalTimeZone } from '../../../shared/temporal';
import type { CustomPeriodMode } from '../types/finance.types';

export interface ReportPeriodRequestSpec {
  key: string;
  periodType: Exclude<CustomPeriodMode, 'custom'>;
  startDateStr: string;
  endDateStr: string;
  periodLabel?: string;
}

export interface UseReportsModalDataParams {
  isOpen: boolean;
  complexId: string;
  complexName?: string;
  venueProfile?: any;
  courts?: any[];
  bookings?: any[];
  operations?: any[];
  financialMovements?: any[];
  transactions?: any[];
  bookingAdapter?: BookingQueryAdapter;
  financeAdapter?: FinanceQueryAdapter;
  onGeneratePdf?: (
    params: Parameters<typeof downloadUnifiedWeeklyReportPdf>[0]
  ) => Promise<void>;
}

export interface UseReportsModalDataResult {
  activeRequestKey: string | null;
  activePeriodType: Exclude<CustomPeriodMode, 'custom'> | null;
  isLoading: boolean;
  error: Error | null;
  lastFailedRequest: ReportPeriodRequestSpec | null;
  lastMetrics: ReportPeriodQueryMetrics | null;
  downloadReport: (spec: ReportPeriodRequestSpec) => Promise<void>;
  retry: () => Promise<void>;
  clearError: () => void;
}

/**
 * Hook desacoplado de gestión de descarga/generación de reportes para `ReportsModal`.
 * - No consume `activeBookings` globales ni realiza lecturas al abrirse o cambiar de tab.
 * - Cancela solicitudes en vuelo (`AbortController` + `requestIdRef`) al cerrar el modal,
 *   desmontarse o cambiar de complejo (`complexId`).
 * - Deduplica clics concurrentes, expone errores explícitos con `"Reintentar"` y reacciona a
 *   invalidaciones de caché de reservas y finanzas.
 */
export function useReportsModalData({
  isOpen,
  complexId,
  complexName = 'Mi Complejo',
  venueProfile,
  courts,
  bookings,
  operations,
  financialMovements,
  transactions,
  bookingAdapter,
  financeAdapter,
  onGeneratePdf = downloadUnifiedWeeklyReportPdf,
}: UseReportsModalDataParams): UseReportsModalDataResult {
  const targetComplexId = String(complexId || '').trim();
  const [activeRequestKey, setActiveRequestKey] = useState<string | null>(null);
  const [activePeriodType, setActivePeriodType] =
    useState<Exclude<CustomPeriodMode, 'custom'> | null>(null);
  const [error, setError] = useState<Error | null>(null);
  const [lastFailedRequest, setLastFailedRequest] = useState<ReportPeriodRequestSpec | null>(
    null
  );
  const [lastMetrics, setLastMetrics] = useState<ReportPeriodQueryMetrics | null>(null);

  const requestIdRef = useRef<number>(0);
  const abortControllerRef = useRef<AbortController | null>(null);
  const inFlightPromiseRef = useRef<Promise<void> | null>(null);
  const prevComplexIdRef = useRef<string>(targetComplexId);
  const forceNextFetchRef = useRef<boolean>(false);

  const cancelActiveRequest = useCallback(() => {
    requestIdRef.current += 1;
    if (abortControllerRef.current) {
      abortControllerRef.current.abort();
      abortControllerRef.current = null;
    }
    inFlightPromiseRef.current = null;
    setActiveRequestKey(null);
    setActivePeriodType(null);
  }, []);

  // Cancelar descargas en vuelo y limpiar estado al cambiar de complejo
  useEffect(() => {
    if (prevComplexIdRef.current !== targetComplexId) {
      prevComplexIdRef.current = targetComplexId;
      forceNextFetchRef.current = false;
      cancelActiveRequest();
      setError(null);
      setLastFailedRequest(null);
      setLastMetrics(null);
    }
  }, [targetComplexId, cancelActiveRequest]);

  // Cancelar descargas en vuelo cuando el modal se cierra o se desmonta
  useEffect(() => {
    if (!isOpen) {
      cancelActiveRequest();
      setError(null);
    }
    return () => {
      cancelActiveRequest();
    };
  }, [isOpen, cancelActiveRequest]);

  // Marcar forceRefresh si ocurren invalidaciones relevantes mientras el modal está abierto
  useEffect(() => {
    if (!targetComplexId) return;
    const unsubBookings = subscribeToBookingsCacheInvalidation(targetComplexId, (event) => {
      if (
        event?.mutationKind === 'updated_irrelevant' ||
        event?.mutationKind === 'updated_participants'
      ) {
        return;
      }
      forceNextFetchRef.current = true;
    });
    const unsubFinance = subscribeToFinanceCacheInvalidation(targetComplexId, () => {
      forceNextFetchRef.current = true;
    });
    return () => {
      unsubBookings();
      unsubFinance();
    };
  }, [targetComplexId]);

  const clearError = useCallback(() => {
    setError(null);
  }, []);

  const executeDownload = useCallback(
    async (spec: ReportPeriodRequestSpec, forceRefresh = false) => {
      if (!targetComplexId || !isOpen) return;
      if (inFlightPromiseRef.current) {
        return inFlightPromiseRef.current;
      }

      const requestId = ++requestIdRef.current;
      const controller = new AbortController();
      abortControllerRef.current = controller;

      const shouldForce = forceRefresh || forceNextFetchRef.current;
      forceNextFetchRef.current = false;

      setActiveRequestKey(spec.key);
      setActivePeriodType(spec.periodType);
      setError(null);

      const timeZone = resolveTemporalTimeZone(venueProfile);

      const task = (async () => {
        try {
          const allPropsProvided =
            bookings !== undefined &&
            operations !== undefined &&
            financialMovements !== undefined &&
            transactions !== undefined;

          if (allPropsProvided) {
            await onGeneratePdf({
              complexId: targetComplexId,
              complexName: complexName || 'Mi Complejo',
              periodType: spec.periodType,
              startDateStr: spec.startDateStr,
              endDateStr: spec.endDateStr,
              periodLabel: spec.periodLabel,
              bookings,
              operations,
              financialMovements,
              transactions,
              ...(courts !== undefined ? { courts } : {}),
              ...(venueProfile !== undefined ? { venueProfile } : {}),
              signal: controller.signal,
            });
            return;
          }

          const periodData = await fetchReportPeriodData({
            complexId: targetComplexId,
            startDateStr: spec.startDateStr,
            endDateStr: spec.endDateStr,
            periodType: spec.periodType,
            timeZone,
            venueProfile,
            includeLegacyTransactions: transactions === undefined,
            forceRefresh: shouldForce,
            signal: controller.signal,
            bookingAdapter,
            financeAdapter,
          });

          if (controller.signal.aborted || requestIdRef.current !== requestId) {
            return;
          }

          setLastMetrics(periodData.metrics);

          await onGeneratePdf({
            complexId: targetComplexId,
            complexName: complexName || 'Mi Complejo',
            periodType: spec.periodType,
            startDateStr: spec.startDateStr,
            endDateStr: spec.endDateStr,
            periodLabel: spec.periodLabel,
            bookings: bookings !== undefined ? bookings : periodData.bookings,
            operations: operations !== undefined ? operations : periodData.operations,
            financialMovements:
              financialMovements !== undefined
                ? financialMovements
                : periodData.financialMovements,
            transactions:
              transactions !== undefined ? transactions : periodData.legacyTransactions,
            ...(courts !== undefined ? { courts } : {}),
            ...(venueProfile !== undefined ? { venueProfile } : {}),
            signal: controller.signal,
          });

          if (!controller.signal.aborted && requestIdRef.current === requestId) {
            setLastFailedRequest(null);
            setError(null);
          }
        } catch (err: any) {
          if (
            controller.signal.aborted ||
            err?.name === 'AbortError' ||
            requestIdRef.current !== requestId
          ) {
            return;
          }
          const normalizedError =
            err instanceof Error
              ? err
              : toBookingQueryError(err, {
                  operation: 'fetch_report_bookings',
                  complexId: targetComplexId,
                });
          console.error('[ReportsModal] Error generando reporte:', normalizedError);
          setError(normalizedError);
          setLastFailedRequest(spec);
        } finally {
          if (requestIdRef.current === requestId) {
            abortControllerRef.current = null;
            inFlightPromiseRef.current = null;
            setActiveRequestKey(null);
            setActivePeriodType(null);
          }
        }
      })();

      inFlightPromiseRef.current = task;
      return task;
    },
    [
      targetComplexId,
      isOpen,
      complexName,
      venueProfile,
      courts,
      bookings,
      operations,
      financialMovements,
      transactions,
      bookingAdapter,
      financeAdapter,
      onGeneratePdf,
    ]
  );

  const downloadReport = useCallback(
    async (spec: ReportPeriodRequestSpec) => {
      await executeDownload(spec, false);
    },
    [executeDownload]
  );

  const retry = useCallback(async () => {
    if (!lastFailedRequest) return;
    await executeDownload(lastFailedRequest, true);
  }, [lastFailedRequest, executeDownload]);

  return {
    activeRequestKey,
    activePeriodType,
    isLoading: Boolean(activeRequestKey),
    error,
    lastFailedRequest,
    lastMetrics,
    downloadReport,
    retry,
    clearError,
  };
}
