import { useCallback, useEffect, useRef, useState } from 'react';
import { getUsersNavState, setUsersNavState } from '../../../shared/data';
import type { TemporalContext } from '../../../shared/temporal';
import {
  fetchUsersPeriodKpis,
  type UsersStatsReadAdapter,
} from '../data/usersStatsRepository';
import { subscribeToUsersCacheInvalidation } from '../data/usersSharedCache';
import {
  USERS_TOTAL_PERIOD_KEY,
  buildEmptyStatsBucket,
  buildUsersKpiSnapshot,
  resolveUsersPeriodToBuckets,
} from '../domain/userPeriods';
import type { UsersKpiSnapshot, UsersPeriod } from '../types/users.types';

export interface UseUsersStatsParams {
  complexId: string;
  temporalContext?: TemporalContext;
  enabled?: boolean;
  adapter?: UsersStatsReadAdapter;
}

export interface UseUsersStatsResult {
  period: UsersPeriod;
  setPeriod: (nextPeriod: UsersPeriod) => void;
  snapshot: UsersKpiSnapshot;
  loading: boolean;
  error: { message: string } | null;
  retry: () => void;
}

function createEmptyKpiSnapshot(
  complexId: string,
  period: UsersPeriod,
  temporalContext?: TemporalContext
): UsersKpiSnapshot {
  const resolution = resolveUsersPeriodToBuckets(period, new Date(), temporalContext);
  return buildUsersKpiSnapshot({
    resolution,
    currentBucket: buildEmptyStatsBucket(complexId, resolution.grain, resolution.currentPeriodKey),
    previousBucket: buildEmptyStatsBucket(complexId, resolution.grain, resolution.previousPeriodKey),
    totalBucket: buildEmptyStatsBucket(complexId, 'total', USERS_TOTAL_PERIOD_KEY),
  });
}

export function useUsersStats(params: UseUsersStatsParams): UseUsersStatsResult {
  const cleanComplexId = String(params.complexId || '').trim();
  const enabled = params.enabled !== false && Boolean(cleanComplexId);

  const [period, setPeriodState] = useState<UsersPeriod>(() =>
    cleanComplexId ? getUsersNavState(cleanComplexId).period : 'today'
  );
  const [snapshot, setSnapshot] = useState<UsersKpiSnapshot>(() =>
    createEmptyKpiSnapshot(cleanComplexId || '__empty__', period, params.temporalContext)
  );
  const [loading, setLoading] = useState<boolean>(enabled);
  const [error, setError] = useState<{ message: string } | null>(null);

  const requestIdRef = useRef(0);
  const abortControllerRef = useRef<AbortController | null>(null);
  const activeComplexRef = useRef(cleanComplexId);
  const periodRef = useRef(period);

  useEffect(() => {
    if (activeComplexRef.current === cleanComplexId) return;
    activeComplexRef.current = cleanComplexId;
    const restoredPeriod = cleanComplexId ? getUsersNavState(cleanComplexId).period : 'today';
    periodRef.current = restoredPeriod;
    setPeriodState(restoredPeriod);
    setSnapshot(createEmptyKpiSnapshot(cleanComplexId || '__empty__', restoredPeriod, params.temporalContext));
    setError(null);
  }, [cleanComplexId, params.temporalContext]);

  const loadKpis = useCallback(
    async (targetPeriod: UsersPeriod, forceRefresh = false) => {
      if (!enabled || !cleanComplexId) {
        setLoading(false);
        return;
      }

      if (abortControllerRef.current) {
        abortControllerRef.current.abort();
      }
      const controller = new AbortController();
      abortControllerRef.current = controller;
      const reqId = ++requestIdRef.current;

      setLoading(true);
      setError(null);

      try {
        const result = await fetchUsersPeriodKpis({
          complexId: cleanComplexId,
          period: targetPeriod,
          temporalContext: params.temporalContext,
          forceRefresh,
          signal: controller.signal,
          adapter: params.adapter,
        });

        if (controller.signal.aborted || requestIdRef.current !== reqId) return;
        setSnapshot(result.snapshot);
        setLoading(false);
      } catch (err: any) {
        if (controller.signal.aborted || err?.name === 'AbortError' || requestIdRef.current !== reqId) {
          return;
        }
        console.error('[useUsersStats] Error cargando KPIs de Usuarios:', err);
        setError({
          message: err?.message || 'No se pudieron cargar las métricas de usuarios.',
        });
        setLoading(false);
      }
    },
    [enabled, cleanComplexId, params.temporalContext, params.adapter]
  );

  useEffect(() => {
    periodRef.current = period;
    loadKpis(period, false);

    return () => {
      abortControllerRef.current?.abort();
    };
  }, [period, loadKpis]);

  useEffect(() => {
    if (!enabled || !cleanComplexId) return;
    return subscribeToUsersCacheInvalidation(cleanComplexId, (event) => {
      if (event.affectsStats) {
        loadKpis(periodRef.current, true);
      }
    });
  }, [enabled, cleanComplexId, loadKpis]);

  const setPeriod = useCallback(
    (nextPeriod: UsersPeriod) => {
      periodRef.current = nextPeriod;
      setPeriodState(nextPeriod);
      if (cleanComplexId) {
        setUsersNavState(cleanComplexId, { period: nextPeriod });
      }
    },
    [cleanComplexId]
  );

  const retry = useCallback(() => {
    loadKpis(periodRef.current, true);
  }, [loadKpis]);

  return {
    period,
    setPeriod,
    snapshot,
    loading,
    error,
    retry,
  };
}
