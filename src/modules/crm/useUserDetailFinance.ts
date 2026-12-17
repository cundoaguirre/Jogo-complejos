import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  subscribeToFinanceCacheInvalidation,
  type FinanceQueryAdapter,
  type FinanceQueryError,
} from '../../lib/financeQueries';
import type { BookingQueryAdapter } from '../../lib/bookings';
import {
  extractPlayerFinanceQueryKeys,
  fetchMovementsForPlayerOperation,
  fetchPlayerCommercialFinanceData,
} from '../../lib/userDetailFinanceQueries';
import { getCachedComplejoDocSnapshot } from '../../lib/catalogs/catalogCache';
import { resolveComplexPhoneCountryCode } from '../../shared/phone';
import type { FinancialMovementDocument, Match, OperationDocument } from '../../types';
import type { FinanceRawRecord } from '../../lib/financeQueries';

export interface UseUserDetailFinanceParams {
  complexId: string;
  user: {
    id?: string | number | null;
    name?: string | null;
    phone?: string | null;
    canonicalId?: string | null;
    personId?: string | null;
    erpUserId?: string | null;
    historicalId?: string | number | null;
    historicalIds?: ReadonlyArray<string | number>;
  } | null;
  bookings?: ReadonlyArray<Match>;
  enabled: boolean;
  adapter?: FinanceQueryAdapter;
  bookingAdapter?: BookingQueryAdapter;
}

export interface UseUserDetailFinanceResult {
  operations: OperationDocument[];
  legacyTransactions: FinanceRawRecord[];
  isLoading: boolean;
  error: FinanceQueryError | null;
  reload: () => void;
  loadMovementsForOperation: (
    operation: Pick<OperationDocument, 'id' | 'bookingId'>
  ) => Promise<FinancialMovementDocument[]>;
}

/**
 * Hook bajo demanda para la ficha financiera del jugador en `UserDetailModal`.
 * Reemplaza las 3 suscripciones globales históricas (`subscribeToOperations`,
 * `subscribeToFinancialMovements` y `subscribeToTransactions`) por consultas acotadas
 * al jugador reutilizando la caché compartida y lectura puntual de movimientos al abrir ticket.
 */
export function useUserDetailFinance({
  complexId,
  user,
  bookings = [],
  enabled,
  adapter,
  bookingAdapter,
}: UseUserDetailFinanceParams): UseUserDetailFinanceResult {
  const cleanComplexId = String(complexId || '').trim();
  const [operations, setOperations] = useState<OperationDocument[]>([]);
  const [legacyTransactions, setLegacyTransactions] = useState<FinanceRawRecord[]>([]);
  const [isLoading, setIsLoading] = useState<boolean>(false);
  const [error, setError] = useState<FinanceQueryError | null>(null);
  const [reloadSeq, setReloadSeq] = useState<number>(0);

  const reqSeqRef = useRef<number>(0);
  const isMountedRef = useRef<boolean>(true);

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
    };
  }, []);

  const extraPhones = useMemo(() => {
    const out: string[] = [];
    for (const b of bookings) {
      if (!b) continue;
      for (const p of [(b as any).userPhone, (b as any).clientPhone, (b as any).host_phone]) {
        if (typeof p === 'string' && p.trim() && !out.includes(p.trim())) {
          out.push(p.trim());
        }
      }
      if (out.length >= 3) break;
    }
    return out;
  }, [bookings]);

  const cachedComplexData = cleanComplexId
    ? getCachedComplejoDocSnapshot(cleanComplexId)?.data
    : undefined;
  const resolvedCountryCode = resolveComplexPhoneCountryCode(cachedComplexData);

  const playerKeys = useMemo(
    () =>
      extractPlayerFinanceQueryKeys(user, extraPhones, {
        countryCode: resolvedCountryCode,
        complexDoc: cachedComplexData,
      }),
    [user, extraPhones, resolvedCountryCode, cachedComplexData]
  );

  useEffect(() => {
    if (!enabled || !cleanComplexId || !user) {
      reqSeqRef.current += 1;
      setOperations([]);
      setLegacyTransactions([]);
      setIsLoading(false);
      setError(null);
      return;
    }

    const seq = ++reqSeqRef.current;
    const controller = new AbortController();
    setIsLoading(true);
    setError(null);

    void fetchPlayerCommercialFinanceData({
      complexId: cleanComplexId,
      complexDoc: cachedComplexData,
      countryCode: resolvedCountryCode,
      player: user,
      extraPhones,
      signal: controller.signal,
      adapter,
      bookingAdapter,
    })
      .then((res) => {
        if (!isMountedRef.current || reqSeqRef.current !== seq || controller.signal.aborted) {
          return;
        }
        setOperations(res.operations);
        setLegacyTransactions(res.legacyTransactions);
        setIsLoading(false);
      })
      .catch((err: any) => {
        if (err?.name === 'AbortError' || controller.signal.aborted) return;
        if (!isMountedRef.current || reqSeqRef.current !== seq) return;
        setError(err as FinanceQueryError);
        setIsLoading(false);
      });

    return () => {
      controller.abort();
    };
  }, [
    enabled,
    cleanComplexId,
    playerKeys.scopeKey,
    reloadSeq,
    adapter,
    bookingAdapter,
  ]);

  useEffect(() => {
    if (!enabled || !cleanComplexId || !user) return;
    return subscribeToFinanceCacheInvalidation(cleanComplexId, () => {
      setReloadSeq((n) => n + 1);
    });
  }, [enabled, cleanComplexId, Boolean(user)]);

  const reload = useCallback(() => {
    setReloadSeq((n) => n + 1);
  }, []);

  const loadMovementsForOperation = useCallback(
    async (operation: Pick<OperationDocument, 'id' | 'bookingId'>) => {
      if (!cleanComplexId) return [];
      return fetchMovementsForPlayerOperation(cleanComplexId, operation, {
        adapter,
      });
    },
    [cleanComplexId, adapter]
  );

  return {
    operations,
    legacyTransactions,
    isLoading,
    error,
    reload,
    loadMovementsForOperation,
  };
}
