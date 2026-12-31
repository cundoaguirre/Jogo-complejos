import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  addDaysToYmd,
  getTodayYmdInTimeZone,
  normalizeComplexSchedule,
} from '../../shared/temporal';
import {
  DEFAULT_BOOKING_CACHE_TTL_MS,
  subscribeToBookingsCacheInvalidation,
  toBookingQueryError,
  type BookingBatchWriteAdapter,
  type BookingQueryAdapter,
  type BookingQueryError,
} from '../../lib/bookings';
import type { Match, User } from '../../types';
import {
  calculateWeeklyObligations,
  type WeeklyPaymentObligation,
} from '../../lib/weeklyBilling';
import {
  calculateWeeklyObligationsFromFirestore,
  DEFAULT_PLAYED_SYNC_FAST_LIMIT,
  DEFAULT_PLAYED_SYNC_PAGE_SIZE,
  DEFAULT_WEEKLY_BILLING_FAST_LIMIT,
  DEFAULT_WEEKLY_BILLING_PAGE_SIZE,
  PLAYED_SYNC_ELIGIBLE_STATUSES,
  resolveClosedWeeklyPeriodsContext,
  syncPlayedBookingsFromFirestore,
  type ClosedWeeklyPeriodsContext,
  type SyncPlayedBookingsFromFirestoreResult,
  type WeeklyBillingQueryMetrics,
} from '../../lib/weeklyBillingQueries';
import { syncPlayedBookingsProjectionForComplex } from '../../lib/firestoreSync';

export const DEFAULT_PLAYED_SYNC_COOLDOWN_MS = 15_000;
const MAX_PENDING_TIMER_DELAY_MS = 24 * 60 * 60 * 1000;

export interface UseWeeklyBillingParams {
  complexId: string;
  complexDoc: any;
  subcollectionObligations?: any[];
  users?: User[];
  pageSize?: number;
  fastLimit?: number;
  freshnessTtlMs?: number;
  adapter?: BookingQueryAdapter;
}

export interface UseWeeklyBillingResult {
  obligations: WeeklyPaymentObligation[];
  bookings: Match[];
  periodContext: ClosedWeeklyPeriodsContext;
  isLoading: boolean;
  error: BookingQueryError | null;
  metrics: WeeklyBillingQueryMetrics | null;
  retry: () => void;
  refresh: (force?: boolean) => void;
}

interface WeeklyBillingHookState {
  scopedComplexId: string;
  obligations: WeeklyPaymentObligation[];
  bookings: Match[];
  metrics: WeeklyBillingQueryMetrics | null;
}

function createEmptyWeeklyBillingState(scopedComplexId = ''): WeeklyBillingHookState {
  return {
    scopedComplexId,
    obligations: [],
    bookings: [],
    metrics: null,
  };
}

/**
 * Hook desacoplado de Cobranza Semanal (Carril B: Turnos de Jogo):
 * Reemplaza el cálculo sobre `activeBookings` globales en `App.tsx` por consultas acotadas
 * (`createdSource === 'jogo'`, reutilización de caché y paginación por cursor).
 */
const EMPTY_SUBCOLLECTION_OBLIGATIONS: any[] = [];

export function useWeeklyBilling({
  complexId,
  complexDoc,
  subcollectionObligations = EMPTY_SUBCOLLECTION_OBLIGATIONS,
  users,
  pageSize = DEFAULT_WEEKLY_BILLING_PAGE_SIZE,
  fastLimit = DEFAULT_WEEKLY_BILLING_FAST_LIMIT,
  freshnessTtlMs = DEFAULT_BOOKING_CACHE_TTL_MS,
  adapter,
}: UseWeeklyBillingParams): UseWeeklyBillingResult {
  const targetId = String(complexId || '').trim();
  const [state, setState] = useState<WeeklyBillingHookState>(() =>
    createEmptyWeeklyBillingState(targetId)
  );
  const [isLoading, setIsLoading] = useState<boolean>(false);
  const [error, setError] = useState<BookingQueryError | null>(null);
  const [reloadNonce, setReloadNonce] = useState<number>(0);

  const requestIdRef = useRef<number>(0);
  const requestedForceSeqRef = useRef<number>(0);
  const completedForceSeqRef = useRef<number>(0);
  const prevComplexIdRef = useRef<string>(targetId);
  const maxClosedEndDateRef = useRef<string | null>(null);
  const usersRef = useRef<User[] | undefined>(users);
  usersRef.current = users;

  const periodContext = useMemo(
    () =>
      resolveClosedWeeklyPeriodsContext(
        targetId,
        complexDoc,
        new Date(),
        subcollectionObligations
      ),
    [targetId, complexDoc, subcollectionObligations]
  );
  maxClosedEndDateRef.current = periodContext.maxEndDate;

  const refresh = useCallback((force = false) => {
    if (force) {
      requestedForceSeqRef.current += 1;
    }
    setReloadNonce((prev) => prev + 1);
  }, []);

  const retry = useCallback(() => {
    setError(null);
    requestedForceSeqRef.current += 1;
    setReloadNonce((prev) => prev + 1);
  }, []);

  // Reaccionar únicamente a invalidaciones relevantes para turnos de Jogo en períodos cerrados
  useEffect(() => {
    if (!targetId) return;
    return subscribeToBookingsCacheInvalidation(targetId, (event) => {
      if (event?.createdSource === 'complejo') {
        return;
      }
      if (
        event?.mutationKind === 'updated_irrelevant' ||
        event?.mutationKind === 'updated_participants'
      ) {
        return;
      }
      if (
        event?.range &&
        maxClosedEndDateRef.current &&
        event.range.startDate > maxClosedEndDateRef.current
      ) {
        return;
      }
      refresh(true);
    });
  }, [targetId, refresh]);

  useEffect(() => {
    const requestId = ++requestIdRef.current;

    if (prevComplexIdRef.current !== targetId) {
      prevComplexIdRef.current = targetId;
      // No filtrar una actualización forzada pendiente de otro complejo al cambiar de sede.
      completedForceSeqRef.current = requestedForceSeqRef.current;
      setState(createEmptyWeeklyBillingState(targetId));
    }

    const targetForceSeq = requestedForceSeqRef.current;

    if (!targetId || !complexDoc || !periodContext.hasClosedPeriods) {
      completedForceSeqRef.current = targetForceSeq;
      setState({
        scopedComplexId: targetId,
        obligations: [],
        bookings: [],
        metrics: {
          docsRead: 0,
          pagesFetched: 0,
          fromCache: false,
          strategy: 'no_closed_periods',
          usedOverflowPagination: false,
        },
      });
      setIsLoading(false);
      setError(null);
      return;
    }

    const controller = new AbortController();
    // Solo se consume el forceRefresh cuando una ejecución no abortada termina con éxito,
    // evitando perder invalidaciones si un snapshot concurrente aborta la consulta en curso.
    const forceRefresh = targetForceSeq > completedForceSeqRef.current;
    setIsLoading(true);
    setError(null);

    const run = async () => {
      try {
        const res = await calculateWeeklyObligationsFromFirestore({
          complexId: targetId,
          complexDoc,
          now: new Date(),
          subcollectionObligations,
          users: usersRef.current,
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

        if (targetForceSeq > completedForceSeqRef.current) {
          completedForceSeqRef.current = targetForceSeq;
        }

        setState({
          scopedComplexId: targetId,
          obligations: res.obligations,
          bookings: res.bookings,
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
          operation: 'fetch_weekly_billing',
          complexId: targetId,
        });
        console.warn('[WeeklyBilling] Error obteniendo obligaciones semanales:', queryError);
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
  }, [
    targetId,
    complexDoc,
    subcollectionObligations,
    periodContext.hasClosedPeriods,
    periodContext.minStartDate,
    periodContext.maxEndDate,
    pageSize,
    fastLimit,
    freshnessTtlMs,
    reloadNonce,
    adapter,
  ]);

  // Mientras carga la consulta inicial de un complejo con períodos cerrados,
  // calculamos un baseline inmediato con obligaciones ERP/subcolección (0 lecturas adicionales)
  const obligations = useMemo(() => {
    if (!targetId || !complexDoc || !periodContext.hasClosedPeriods) {
      return [];
    }
    if (state.scopedComplexId === targetId && state.metrics !== null) {
      return state.obligations;
    }
    return calculateWeeklyObligations(
      targetId,
      complexDoc,
      [],
      new Date(),
      subcollectionObligations
    );
  }, [
    targetId,
    complexDoc,
    subcollectionObligations,
    periodContext.hasClosedPeriods,
    state.scopedComplexId,
    state.metrics,
    state.obligations,
  ]);

  const bookings = useMemo(
    () => (state.scopedComplexId === targetId ? state.bookings : []),
    [state.scopedComplexId, state.bookings, targetId]
  );

  const metrics = useMemo(
    () => (state.scopedComplexId === targetId ? state.metrics : null),
    [state.scopedComplexId, state.metrics, targetId]
  );

  return {
    obligations,
    bookings,
    periodContext,
    isLoading,
    error,
    metrics,
    retry,
    refresh,
  };
}

export interface UsePlayedBookingsSyncParams {
  complexId: string;
  complexDoc: any;
  enabled?: boolean;
  pageSize?: number;
  fastLimit?: number;
  cooldownMs?: number;
  adapter?: BookingQueryAdapter;
  batchAdapter?: BookingBatchWriteAdapter;
  onSyncComplete?: (result: SyncPlayedBookingsFromFirestoreResult) => void;
}

export interface UsePlayedBookingsSyncResult {
  isSyncing: boolean;
  lastResult: SyncPlayedBookingsFromFirestoreResult | null;
  error: BookingQueryError | null;
  triggerSync: (options?: { ignoreCooldown?: boolean }) => Promise<SyncPlayedBookingsFromFirestoreResult | null>;
}

/**
 * Hook desacoplado de `syncPlayedBookings`:
 * Ejecuta la sincronización mediante consultas acotadas por estados elegibles al montar o cambiar
 * de complejo, ante mutaciones de reservas dentro del horizonte actual y al vencimiento del próximo turno pendiente.
 */
export function usePlayedBookingsSync({
  complexId,
  complexDoc,
  enabled = true,
  pageSize = DEFAULT_PLAYED_SYNC_PAGE_SIZE,
  fastLimit = DEFAULT_PLAYED_SYNC_FAST_LIMIT,
  cooldownMs = DEFAULT_PLAYED_SYNC_COOLDOWN_MS,
  adapter,
  batchAdapter,
  onSyncComplete,
}: UsePlayedBookingsSyncParams): UsePlayedBookingsSyncResult {
  const targetId = String(complexId || '').trim();
  const [isSyncing, setIsSyncing] = useState<boolean>(false);
  const [lastResult, setLastResult] = useState<SyncPlayedBookingsFromFirestoreResult | null>(null);
  const [error, setError] = useState<BookingQueryError | null>(null);

  const isMountedRef = useRef<boolean>(true);
  const requestIdRef = useRef<number>(0);
  const lastRunAtByComplexRef = useRef<Map<string, number>>(new Map());
  const pendingTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const activeAbortRef = useRef<AbortController | null>(null);
  const complexDocRef = useRef<any>(complexDoc);
  complexDocRef.current = complexDoc;
  const onSyncCompleteRef = useRef(onSyncComplete);
  onSyncCompleteRef.current = onSyncComplete;

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
    };
  }, []);

  const clearPendingTimer = useCallback(() => {
    if (pendingTimerRef.current !== null) {
      clearTimeout(pendingTimerRef.current);
      pendingTimerRef.current = null;
    }
  }, []);

  const runSync = useCallback(
    async (options?: { ignoreCooldown?: boolean }): Promise<SyncPlayedBookingsFromFirestoreResult | null> => {
      if (!targetId || !complexDocRef.current || !enabled) {
        return null;
      }

      const nowMs = Date.now();
      const lastRunAt = lastRunAtByComplexRef.current.get(targetId) ?? 0;
      if (!options?.ignoreCooldown && cooldownMs > 0 && nowMs - lastRunAt < cooldownMs) {
        return null;
      }

      lastRunAtByComplexRef.current.set(targetId, nowMs);
      const requestId = ++requestIdRef.current;

      if (activeAbortRef.current) {
        activeAbortRef.current.abort();
      }
      const controller = new AbortController();
      activeAbortRef.current = controller;

      clearPendingTimer();
      setIsSyncing(true);
      setError(null);

      try {
        const result = await syncPlayedBookingsFromFirestore({
          complexId: targetId,
          temporalContext: complexDocRef.current,
          now: new Date(),
          pageSize,
          fastLimit,
          signal: controller.signal,
          adapter,
          batchAdapter,
          ...(!adapter && !batchAdapter
            ? {
                onBookingsMarkedPlayed: async ({ complexId: cid, bookings: updatedList }) => {
                  await syncPlayedBookingsProjectionForComplex(cid, updatedList);
                },
              }
            : {}),
        });

        if (!isMountedRef.current || controller.signal.aborted || requestIdRef.current !== requestId) {
          return null;
        }

        setLastResult(result);
        setError(null);
        if (onSyncCompleteRef.current) {
          onSyncCompleteRef.current(result);
        }

        if (result.nextPendingEndAtMs !== null) {
          const delayMs = result.nextPendingEndAtMs - Date.now() + 1500;
          if (delayMs > 0 && delayMs <= MAX_PENDING_TIMER_DELAY_MS) {
            pendingTimerRef.current = setTimeout(() => {
              void runSync({ ignoreCooldown: true });
            }, Math.max(1000, delayMs));
          }
        }

        return result;
      } catch (err: any) {
        if (!isMountedRef.current || controller.signal.aborted || err?.name === 'AbortError' || requestIdRef.current !== requestId) {
          return null;
        }
        const queryError = toBookingQueryError(err, {
          operation: 'sync_played_bookings',
          complexId: targetId,
        });
        console.warn('[WeeklyBilling] Error sincronizando reservas transcurridas a jugado:', queryError);
        setError(queryError);
        return null;
      } finally {
        if (isMountedRef.current && requestIdRef.current === requestId) {
          setIsSyncing(false);
        }
      }
    },
    [targetId, enabled, cooldownMs, pageSize, fastLimit, adapter, batchAdapter, clearPendingTimer]
  );

  // Ejecución inicial al montar o cambiar complejo activo
  useEffect(() => {
    clearPendingTimer();
    if (!targetId || !complexDoc || !enabled) {
      setIsSyncing(false);
      return;
    }

    void runSync({ ignoreCooldown: true });

    return () => {
      clearPendingTimer();
      if (activeAbortRef.current) {
        activeAbortRef.current.abort();
        activeAbortRef.current = null;
      }
    };
  }, [targetId, Boolean(complexDoc), enabled, runSync, clearPendingTimer]);

  // Resincronizar solo si se mutó una reserva dentro de fechas que pueden vencer pronto (<= mañana)
  useEffect(() => {
    if (!targetId || !complexDoc || !enabled) return;

    return subscribeToBookingsCacheInvalidation(targetId, (event) => {
      if (
        event?.mutationKind === 'updated_irrelevant' ||
        event?.mutationKind === 'updated_participants' ||
        event?.mutationKind === 'updated_owner' ||
        event?.mutationKind === 'updated_payment' ||
        event?.mutationKind === 'cancelled' ||
        event?.mutationKind === 'deleted'
      ) {
        return;
      }
      if (event?.mutationKind === 'updated_status') {
        const normalizedNextStatus = String(event.nextStatus || '').toLowerCase().trim();
        if (
          normalizedNextStatus &&
          !(PLAYED_SYNC_ELIGIBLE_STATUSES as readonly string[]).includes(normalizedNextStatus)
        ) {
          return;
        }
      }
      const affectedRanges = [
        ...(Array.isArray(event?.ranges) ? event.ranges : []),
        ...(event?.range ? [event.range] : []),
      ];
      if (affectedRanges.length > 0) {
        const schedule = normalizeComplexSchedule(complexDocRef.current);
        const tomorrowYmd = addDaysToYmd(getTodayYmdInTimeZone(schedule.timeZone), 1);
        if (affectedRanges.every((r) => Boolean(r?.startDate) && r.startDate > tomorrowYmd)) {
          return;
        }
      }
      void runSync();
    });
  }, [targetId, Boolean(complexDoc), enabled, runSync]);

  return {
    isSyncing,
    lastResult,
    error,
    triggerSync: runSync,
  };
}
