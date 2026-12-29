import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  OPERATIONS_COLLECTION_NAME,
  TRANSACTIONS_COLLECTION_NAME,
  getFinanceCacheEpoch,
  subscribeToFinanceCacheInvalidation,
  type FinanceQueryAdapter,
  type FinanceQueryError,
} from '../../lib/financeQueries';
import type { BookingQueryAdapter } from '../../lib/bookings';
import {
  extractPlayerFinanceQueryKeys,
  fetchMovementsForPlayerOperation,
  fetchPlayerCommercialFinanceData,
  fetchPlayerFinanceKeyDelta,
  getCachedPlayerCommercialFinanceData,
  storeCompletePlayerCommercialFinanceData,
} from '../../lib/userDetailFinanceQueries';
import { buildPhoneQueryVariants } from '../../lib/clients';
import { getCachedComplejoDocSnapshot } from '../../lib/catalogs/catalogCache';
import { sharedEntityStore } from '../../shared/data';
import { normalizePhoneMatchingKey, resolveComplexPhoneCountryCode } from '../../shared/phone';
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

interface FinanceFetchSession {
  key: string;
  complexId: string;
  adapter?: FinanceQueryAdapter;
  bookingAdapter?: BookingQueryAdapter;
  cacheEpoch: number;
  startOpsEpoch: number;
  startTxEpoch: number;
  startedAtMs: number;
  pendingDebtsCovered: boolean;
  initialScopeKey: string;
  latestScopeKey: string;
  latestCandidateIds: string[];
  latestCandidatePhones: string[];
  queriedIds: Set<string>;
  queriedPhones: Set<string>;
  opsById: Map<string, OperationDocument>;
  txById: Map<string, FinanceRawRecord>;
  controllers: Set<AbortController>;
  inFlightCount: number;
  hadError: boolean;
}

function buildBasePlayerIdentityKey(
  user: UseUserDetailFinanceParams['user'],
  countryCode: string | null
): string {
  if (!user) return '';
  const rawId = user.id !== undefined && user.id !== null ? String(user.id).trim() : '';
  const canonId = user.canonicalId ? String(user.canonicalId).trim() : '';
  if (rawId) {
    return `id:${rawId}|canon:${canonId}`;
  }
  if (canonId) {
    return `canon:${canonId}`;
  }
  const normPhone = user.phone ? normalizePhoneMatchingKey(user.phone, { countryCode }) : '';
  return `phone:${normPhone || String(user.phone || '').trim()}`;
}

function mergeById<T extends { id?: string | number | null }>(
  target: Map<string, T>,
  items: ReadonlyArray<T>
): void {
  for (const item of items) {
    const id = item?.id !== undefined && item?.id !== null ? String(item.id).trim() : '';
    if (!id) continue;
    target.set(id, item);
  }
}

function persistMergedSessionIfComplete(session: FinanceFetchSession): void {
  if (session.inFlightCount !== 0 || session.hadError || !session.pendingDebtsCovered) {
    return;
  }
  if (session.latestScopeKey === session.initialScopeKey) {
    return;
  }
  if (
    session.latestCandidateIds.length !== session.queriedIds.size ||
    session.latestCandidatePhones.length !== session.queriedPhones.size ||
    !session.latestCandidateIds.every((id) => session.queriedIds.has(id)) ||
    !session.latestCandidatePhones.every((p) => session.queriedPhones.has(p))
  ) {
    return;
  }

  storeCompletePlayerCommercialFinanceData({
    complexId: session.complexId,
    scopeKey: session.latestScopeKey,
    candidateIds: session.latestCandidateIds,
    candidatePhones: session.latestCandidatePhones,
    operations: Array.from(session.opsById.values()),
    legacyTransactions: Array.from(session.txById.values()),
    updatedAtMs: session.startedAtMs,
    expectedWriteEpoch: session.cacheEpoch,
    expectedOpsEpoch: session.startOpsEpoch,
    expectedTxEpoch: session.startTxEpoch,
  });
}

/**
 * Hook bajo demanda para la ficha financiera del jugador en `UserDetailModal`.
 * Reemplaza las 3 suscripciones globales históricas (`subscribeToOperations`,
 * `subscribeToFinancialMovements` y `subscribeToTransactions`) por consultas acotadas
 * al jugador reutilizando la caché compartida y lectura puntual de movimientos al abrir ticket.
 * Evita repetir consultas completas cuando `bookings` resuelve `extraPhones` después del montaje.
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

  const sessionTokenRef = useRef<number>(0);
  const sessionRef = useRef<FinanceFetchSession | null>(null);
  const isMountedRef = useRef<boolean>(true);

  const abortCurrentSession = useCallback(() => {
    const active = sessionRef.current;
    if (active) {
      for (const controller of active.controllers) {
        controller.abort();
      }
      active.controllers.clear();
      sessionRef.current = null;
    }
    sessionTokenRef.current += 1;
  }, []);

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
      abortCurrentSession();
    };
  }, [abortCurrentSession]);

  const cachedComplexData = cleanComplexId
    ? getCachedComplejoDocSnapshot(cleanComplexId)?.data
    : undefined;
  const resolvedCountryCode = resolveComplexPhoneCountryCode(cachedComplexData) ?? null;

  const extraPhones = useMemo(() => {
    const out: string[] = [];
    const coveredVariants = new Set<string>();
    const seenNormalized = new Set<string>();
    const seenRaw = new Set<string>();

    if (typeof user?.phone === 'string' && user.phone.trim()) {
      const info = buildPhoneQueryVariants(user.phone, {
        countryCode: resolvedCountryCode,
      });
      seenRaw.add(info.trimmed);
      if (info.normalized && info.normalized.length >= 6) {
        seenNormalized.add(info.normalized);
      }
      for (const v of info.variants) {
        coveredVariants.add(v);
      }
    }

    for (const b of bookings) {
      if (!b) continue;
      for (const p of [(b as any).userPhone, (b as any).clientPhone, (b as any).host_phone]) {
        if (typeof p !== 'string') continue;
        const trimmed = p.trim();
        if (!trimmed || seenRaw.has(trimmed) || coveredVariants.has(trimmed)) continue;
        seenRaw.add(trimmed);
        out.push(trimmed);

        const info = buildPhoneQueryVariants(trimmed, {
          countryCode: resolvedCountryCode,
        });
        const hasNormalized = Boolean(info.normalized && info.normalized.length >= 6);
        if (hasNormalized && seenNormalized.has(info.normalized)) {
          coveredVariants.add(trimmed);
        } else {
          if (hasNormalized) seenNormalized.add(info.normalized);
          for (const v of info.variants) {
            if (coveredVariants.size >= 8) break;
            coveredVariants.add(v);
          }
        }

        if (out.length >= 3) return out;
      }
    }
    return out;
  }, [bookings, user?.phone, resolvedCountryCode]);

  const playerKeys = useMemo(
    () =>
      extractPlayerFinanceQueryKeys(user, extraPhones, {
        countryCode: resolvedCountryCode,
        complexDoc: cachedComplexData,
      }),
    [user, extraPhones, resolvedCountryCode, cachedComplexData]
  );

  const basePlayerKey = buildBasePlayerIdentityKey(user, resolvedCountryCode);

  useEffect(() => {
    if (!enabled || !cleanComplexId || !user) {
      abortCurrentSession();
      setOperations([]);
      setLegacyTransactions([]);
      setIsLoading(false);
      setError(null);
      return;
    }

    const cacheEpoch = getFinanceCacheEpoch(cleanComplexId);
    const expectedSessionKey = `${cleanComplexId}::${basePlayerKey}::${reloadSeq}::${cacheEpoch}`;
    const existingSession = sessionRef.current;

    const canReuseSession =
      existingSession &&
      existingSession.key === expectedSessionKey &&
      existingSession.adapter === adapter &&
      existingSession.bookingAdapter === bookingAdapter;

    if (canReuseSession && existingSession) {
      existingSession.latestScopeKey = playerKeys.scopeKey;
      existingSession.latestCandidateIds = playerKeys.candidateIds;
      existingSession.latestCandidatePhones = playerKeys.candidatePhones;

      const deltaIds = playerKeys.candidateIds.filter((id) => !existingSession.queriedIds.has(id));
      const deltaPhones = playerKeys.candidatePhones.filter(
        (p) => !existingSession.queriedPhones.has(p)
      );

      if (deltaIds.length === 0 && deltaPhones.length === 0) {
        return;
      }

      const cachedFull = getCachedPlayerCommercialFinanceData({
        complexId: cleanComplexId,
        scopeKey: playerKeys.scopeKey,
        recordTelemetry: true,
      });
      if (cachedFull) {
        for (const id of deltaIds) existingSession.queriedIds.add(id);
        for (const p of deltaPhones) existingSession.queriedPhones.add(p);
        mergeById(existingSession.opsById, cachedFull.operations);
        mergeById(existingSession.txById, cachedFull.legacyTransactions);
        setOperations(Array.from(existingSession.opsById.values()));
        setLegacyTransactions(Array.from(existingSession.txById.values()));
        if (existingSession.inFlightCount === 0) {
          setIsLoading(false);
        }
        return;
      }

      const token = sessionTokenRef.current;
      const controller = new AbortController();
      existingSession.controllers.add(controller);
      existingSession.inFlightCount += 1;
      for (const id of deltaIds) existingSession.queriedIds.add(id);
      for (const p of deltaPhones) existingSession.queriedPhones.add(p);
      setIsLoading(true);
      setError(null);

      // Si la sesión inicial aún no cubrió deudas pendientes (ej. jugador inicialmente sin IDs ni teléfonos),
      // ejecutar la consulta completa para no omitir fetchFinancePendingDebts ni el sembrado de EntityStore.
      if (!existingSession.pendingDebtsCovered) {
        existingSession.pendingDebtsCovered = true;
        existingSession.initialScopeKey = playerKeys.scopeKey;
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
            if (!isMountedRef.current || sessionTokenRef.current !== token || controller.signal.aborted) {
              return;
            }
            existingSession.controllers.delete(controller);
            existingSession.inFlightCount = Math.max(0, existingSession.inFlightCount - 1);
            mergeById(existingSession.opsById, res.operations);
            mergeById(existingSession.txById, res.legacyTransactions);
            setOperations(Array.from(existingSession.opsById.values()));
            setLegacyTransactions(Array.from(existingSession.txById.values()));
            persistMergedSessionIfComplete(existingSession);
            if (existingSession.inFlightCount === 0) {
              setIsLoading(false);
            }
          })
          .catch((err: any) => {
            if (err?.name === 'AbortError' || controller.signal.aborted) return;
            if (!isMountedRef.current || sessionTokenRef.current !== token) return;
            existingSession.controllers.delete(controller);
            existingSession.inFlightCount = Math.max(0, existingSession.inFlightCount - 1);
            existingSession.hadError = true;
            existingSession.pendingDebtsCovered = false;
            for (const id of deltaIds) existingSession.queriedIds.delete(id);
            for (const p of deltaPhones) existingSession.queriedPhones.delete(p);
            setError(err as FinanceQueryError);
            if (existingSession.inFlightCount === 0) {
              setIsLoading(false);
            }
          });
        return;
      }

      void fetchPlayerFinanceKeyDelta({
        complexId: cleanComplexId,
        candidateIds: deltaIds,
        candidatePhones: deltaPhones,
        signal: controller.signal,
        adapter,
      })
        .then((res) => {
          if (!isMountedRef.current || sessionTokenRef.current !== token || controller.signal.aborted) {
            return;
          }
          existingSession.controllers.delete(controller);
          existingSession.inFlightCount = Math.max(0, existingSession.inFlightCount - 1);
          mergeById(existingSession.opsById, res.operations);
          mergeById(existingSession.txById, res.legacyTransactions);
          setOperations(Array.from(existingSession.opsById.values()));
          setLegacyTransactions(Array.from(existingSession.txById.values()));
          persistMergedSessionIfComplete(existingSession);
          if (existingSession.inFlightCount === 0) {
            setIsLoading(false);
          }
        })
        .catch((err: any) => {
          if (err?.name === 'AbortError' || controller.signal.aborted) return;
          if (!isMountedRef.current || sessionTokenRef.current !== token) return;
          existingSession.controllers.delete(controller);
          existingSession.inFlightCount = Math.max(0, existingSession.inFlightCount - 1);
          existingSession.hadError = true;
          for (const id of deltaIds) existingSession.queriedIds.delete(id);
          for (const p of deltaPhones) existingSession.queriedPhones.delete(p);
          setError(err as FinanceQueryError);
          if (existingSession.inFlightCount === 0) {
            setIsLoading(false);
          }
        });
      return;
    }

    abortCurrentSession();
    const token = sessionTokenRef.current;
    const controller = new AbortController();
    const hasInitialKeys =
      playerKeys.candidateIds.length > 0 || playerKeys.candidatePhones.length > 0;
    const newSession: FinanceFetchSession = {
      key: expectedSessionKey,
      complexId: cleanComplexId,
      adapter,
      bookingAdapter,
      cacheEpoch,
      startOpsEpoch: sharedEntityStore.getCollectionEpoch(
        cleanComplexId,
        OPERATIONS_COLLECTION_NAME
      ),
      startTxEpoch: sharedEntityStore.getCollectionEpoch(
        cleanComplexId,
        TRANSACTIONS_COLLECTION_NAME
      ),
      startedAtMs: Date.now(),
      pendingDebtsCovered: hasInitialKeys,
      initialScopeKey: playerKeys.scopeKey,
      latestScopeKey: playerKeys.scopeKey,
      latestCandidateIds: playerKeys.candidateIds,
      latestCandidatePhones: playerKeys.candidatePhones,
      queriedIds: new Set(playerKeys.candidateIds),
      queriedPhones: new Set(playerKeys.candidatePhones),
      opsById: new Map<string, OperationDocument>(),
      txById: new Map<string, FinanceRawRecord>(),
      controllers: new Set([controller]),
      inFlightCount: 1,
      hadError: false,
    };
    sessionRef.current = newSession;

    setOperations([]);
    setLegacyTransactions([]);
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
        if (!isMountedRef.current || sessionTokenRef.current !== token || controller.signal.aborted) {
          return;
        }
        newSession.controllers.delete(controller);
        newSession.inFlightCount = Math.max(0, newSession.inFlightCount - 1);
        mergeById(newSession.opsById, res.operations);
        mergeById(newSession.txById, res.legacyTransactions);
        setOperations(Array.from(newSession.opsById.values()));
        setLegacyTransactions(Array.from(newSession.txById.values()));
        persistMergedSessionIfComplete(newSession);
        if (newSession.inFlightCount === 0) {
          setIsLoading(false);
        }
      })
      .catch((err: any) => {
        if (err?.name === 'AbortError' || controller.signal.aborted) return;
        if (!isMountedRef.current || sessionTokenRef.current !== token) return;
        newSession.controllers.delete(controller);
        newSession.inFlightCount = Math.max(0, newSession.inFlightCount - 1);
        newSession.hadError = true;
        setError(err as FinanceQueryError);
        if (newSession.inFlightCount === 0) {
          setIsLoading(false);
        }
      });
  }, [
    enabled,
    cleanComplexId,
    basePlayerKey,
    playerKeys.scopeKey,
    reloadSeq,
    adapter,
    bookingAdapter,
    abortCurrentSession,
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
