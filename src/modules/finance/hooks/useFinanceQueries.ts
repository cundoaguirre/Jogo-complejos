import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { parseTemporalValue } from '../../../shared/temporal';
import type { BookingQueryAdapter } from '../../../lib/bookings';
import {
  DEFAULT_FINANCE_CACHE_TTL_MS,
  fetchBookingById,
  fetchFinanceHistoryPage,
  fetchFinancePendingDebts,
  fetchFinanceWindowData,
  fetchMovementsByOperationId,
  fetchOperationById,
  fetchTransactionById,
  getCachedFinanceHistoryQuery,
  subscribeToFinanceCacheInvalidation,
  toFinanceQueryError,
  type FinanceHistoryCursor,
  type FinanceQueryAdapter,
  type FinanceQueryError,
} from '../../../lib/financeQueries';
import { subscribeToBookingsCacheInvalidation } from '../../../lib/bookings';
import type { FinancialMovementDocument, OperationDocument } from '../../../types';
import type { FinanceCoverageContext } from '../types/finance.types';
import type { PurgeLocalFinanceRecordParams } from './useFinanceSubscriptions';

export function findAssociatedMovementsForOperation(
  op: OperationDocument,
  financialMovements: ReadonlyArray<FinancialMovementDocument>
): FinancialMovementDocument[] {
  return financialMovements.filter(
    (m) =>
      m.operationId === op.id ||
      (op.bookingId && (m.bookingId === op.bookingId || m.operationId === `${op.bookingId}-booking`)) ||
      (op.id.endsWith('-booking') && (m.bookingId === op.id.replace('-booking', '') || m.operationId === op.id))
  );
}

export interface UseFinanceQueriesParams {
  complexId: string;
  windowStartMs: number;
  windowEndMs: number;
  timeZone?: string;
  isOwner: boolean;
  pageSize?: number;
  freshnessTtlMs?: number;
  adapter?: FinanceQueryAdapter;
  bookingAdapter?: BookingQueryAdapter;
}

export interface UseFinanceQueriesResult {
  operations: OperationDocument[];
  financialMovements: FinancialMovementDocument[];
  legacyTransactions: any[];
  bookings: any[];
  loading: boolean;
  loadingMore: boolean;
  error: FinanceQueryError | null;
  hasMoreMovements: boolean;
  hasMoreOperations: boolean;
  coverageContext: FinanceCoverageContext;
  lastUpdatedAtMs: number | null;
  loadMore: (target: 'movements' | 'operations') => Promise<void>;
  retry: () => void;
  refresh: (force?: boolean) => void;
  purgeLocalRecord: (params: PurgeLocalFinanceRecordParams) => void;
  resolveOperationById: (operationId: string) => Promise<OperationDocument | null>;
  resolveMovementsForOperation: (op: OperationDocument) => Promise<FinancialMovementDocument[]>;
  resolveBookingById: (bookingId: string) => Promise<any | null>;
  resolveTransactionById: (transactionId: string) => Promise<any | null>;
}

interface FinanceQueriesLoadedState {
  scopedComplexId: string;
  windowOperations: OperationDocument[];
  windowMovements: FinancialMovementDocument[];
  windowTransactions: any[];
  windowBookings: any[];
  pendingOperations: OperationDocument[];
  pendingTransactions: any[];
  pendingBookings: any[];
  historyMovements: FinancialMovementDocument[];
  historyOperations: OperationDocument[];
  resolvedOperations: OperationDocument[];
  resolvedMovements: FinancialMovementDocument[];
  resolvedTransactions: any[];
  resolvedBookings: any[];
  hasMoreMovements: boolean;
  hasMoreOperations: boolean;
  truncatedPendingPartialOpIds: string[];
  truncatedLinkedBookingIds: string[];
  verifiedHydratedMovOpIds: string[];
  lastUpdatedAtMs: number | null;
}

function createEmptyLoadedState(scopedComplexId = ''): FinanceQueriesLoadedState {
  return {
    scopedComplexId,
    windowOperations: [],
    windowMovements: [],
    windowTransactions: [],
    windowBookings: [],
    pendingOperations: [],
    pendingTransactions: [],
    pendingBookings: [],
    historyMovements: [],
    historyOperations: [],
    resolvedOperations: [],
    resolvedMovements: [],
    resolvedTransactions: [],
    resolvedBookings: [],
    hasMoreMovements: false,
    hasMoreOperations: false,
    truncatedPendingPartialOpIds: [],
    truncatedLinkedBookingIds: [],
    verifiedHydratedMovOpIds: [],
    lastUpdatedAtMs: null,
  };
}

function mergeUniqueById<T extends Record<string, any>>(
  ...groups: ReadonlyArray<ReadonlyArray<T>>
): T[] {
  const byId = new Map<string, T>();
  for (const group of groups) {
    for (const item of group) {
      if (!item || item.id === undefined || item.id === null) continue;
      byId.set(String(item.id), item);
    }
  }
  return Array.from(byId.values());
}

function removeDeletedFromList<T extends Record<string, any>>(
  items: ReadonlyArray<T>,
  predicate: (item: T) => boolean
): T[] {
  return items.filter((item) => !predicate(item));
}

function resolveDocTimeMs(doc: Record<string, any> | null | undefined, timeZone?: string): number | null {
  if (!doc) return null;
  const candidates = [doc.createdAt, doc.effectiveDate, doc.paidAt, doc.updatedAt];
  for (const cand of candidates) {
    if (cand === undefined || cand === null || cand === '') continue;
    const parsed = parseTemporalValue(cand, timeZone);
    if (parsed.valid && parsed.utcMs !== null) {
      return parsed.utcMs;
    }
  }
  return null;
}

function resolveBookingCoverageTimeMs(
  doc: Record<string, any> | null | undefined,
  timeZone?: string
): number | null {
  if (!doc) return null;
  const candidates = [
    doc.createdAt,
    doc.created_at,
    doc.paidAt,
    doc.updatedAt,
    doc.date,
    doc.startTime,
    doc.start_time,
  ];
  for (const cand of candidates) {
    if (cand === undefined || cand === null || cand === '') continue;
    const parsed = parseTemporalValue(cand, timeZone);
    if (parsed.valid && parsed.utcMs !== null) {
      return parsed.utcMs;
    }
  }
  return null;
}

const DEFAULT_PAGE_SIZE = 25;
const MAX_BATCH_HYDRATIONS = 15;

export function useFinanceQueries({
  complexId,
  windowStartMs,
  windowEndMs,
  timeZone = 'America/Argentina/Buenos_Aires',
  isOwner,
  pageSize = DEFAULT_PAGE_SIZE,
  freshnessTtlMs = DEFAULT_FINANCE_CACHE_TTL_MS,
  adapter,
  bookingAdapter,
}: UseFinanceQueriesParams): UseFinanceQueriesResult {
  const targetId = String(complexId || '').trim();

  const [state, setState] = useState<FinanceQueriesLoadedState>(() =>
    createEmptyLoadedState(targetId)
  );
  const [loading, setLoading] = useState<boolean>(Boolean(targetId));
  const [loadingMore, setLoadingMore] = useState<boolean>(false);
  const [error, setError] = useState<FinanceQueryError | null>(null);
  const [reloadNonce, setReloadNonce] = useState<{ count: number; force: boolean }>({
    count: 0,
    force: false,
  });

  const isMountedRef = useRef<boolean>(true);
  const requestIdRef = useRef<number>(0);
  const prevComplexIdRef = useRef<string>(targetId);
  const prevWindowStartRef = useRef<number>(windowStartMs);
  const lastHandledReloadCountRef = useRef<number>(0);
  const movCursorRef = useRef<FinanceHistoryCursor | null>(null);
  const opCursorRef = useRef<FinanceHistoryCursor | null>(null);

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
    };
  }, []);

  // Deduplicación de hidrataciones puntuales ya ejecutadas por compleja
  const hydratedMovOpIdsRef = useRef<Set<string>>(new Set());
  const hydratedOpIdsRef = useRef<Set<string>>(new Set());
  const hydratedBookingIdsRef = useRef<Set<string>>(new Set());
  const hydratedTxIdsRef = useRef<Set<string>>(new Set());

  const refresh = useCallback((force = false) => {
    setReloadNonce((prev) => ({ count: prev.count + 1, force }));
  }, []);

  const retry = useCallback(() => {
    setError(null);
    setReloadNonce((prev) => ({ count: prev.count + 1, force: true }));
  }, []);

  // Escuchar invalidaciones de caché tras mutaciones financieras o de reservas
  useEffect(() => {
    if (!targetId) return;
    const unsubFinance = subscribeToFinanceCacheInvalidation(targetId, () => {
      hydratedMovOpIdsRef.current.clear();
      hydratedOpIdsRef.current.clear();
      hydratedBookingIdsRef.current.clear();
      hydratedTxIdsRef.current.clear();
      refresh(true);
    });
    const unsubBookings = subscribeToBookingsCacheInvalidation(targetId, () => {
      hydratedBookingIdsRef.current.clear();
      refresh(true);
    });
    return () => {
      unsubFinance();
      unsubBookings();
    };
  }, [targetId, refresh]);

  // Carga principal acotada (ventana temporal + deudas pendientes + 1ra página historial si isOwner)
  useEffect(() => {
    const requestId = ++requestIdRef.current;

    if (prevComplexIdRef.current !== targetId) {
      prevComplexIdRef.current = targetId;
      prevWindowStartRef.current = windowStartMs;
      movCursorRef.current = null;
      opCursorRef.current = null;
      hydratedMovOpIdsRef.current.clear();
      hydratedOpIdsRef.current.clear();
      hydratedBookingIdsRef.current.clear();
      hydratedTxIdsRef.current.clear();
      setLoadingMore(false);
      setState(createEmptyLoadedState(targetId));
    } else if (prevWindowStartRef.current !== windowStartMs) {
      prevWindowStartRef.current = windowStartMs;
      movCursorRef.current = null;
      opCursorRef.current = null;
      setLoadingMore(false);
      setState((prev) => ({
        ...prev,
        historyMovements: [],
        historyOperations: [],
        hasMoreMovements: false,
        hasMoreOperations: false,
      }));
    }

    if (!targetId) {
      setState(createEmptyLoadedState(''));
      setLoading(false);
      setLoadingMore(false);
      setError(null);
      return;
    }

    const controller = new AbortController();
    const isExplicitReload = reloadNonce.count !== lastHandledReloadCountRef.current;
    lastHandledReloadCountRef.current = reloadNonce.count;
    const forceRefresh = isExplicitReload && reloadNonce.force;

    setLoading(true);
    setError(null);

    const run = async () => {
      try {
        const [windowRes, pendingRes] = await Promise.all([
          fetchFinanceWindowData({
            complexId: targetId,
            startMs: windowStartMs,
            endMs: windowEndMs,
            timeZone,
            includeBookings: true,
            includeLegacyTransactions: true,
            forceRefresh,
            freshnessTtlMs,
            signal: controller.signal,
            adapter,
            bookingAdapter,
          }),
          fetchFinancePendingDebts(targetId, {
            includeLegacyBookings: true,
            includeLegacyTransactions: true,
            forceRefresh,
            freshnessTtlMs,
            signal: controller.signal,
            adapter,
          }),
        ]);

        if (controller.signal.aborted || requestIdRef.current !== requestId) return;

        // Hidratar movimientos reales de operaciones pendientes parciales históricas para evitar
        // que directMovementAdapter sintetice _mov_auto fantasmas y pre-hidratar modales
        const loadedMovOpIds = new Set<string>();
        for (const m of windowRes.financialMovements) {
          if (m.operationId) loadedMovOpIds.add(String(m.operationId));
          if (m.ticketCode) loadedMovOpIds.add(String(m.ticketCode));
        }

        const allPendingPartialOps = pendingRes.operations.filter((op) => {
          const collected = Number(op.totalCollected ?? op.amount_paid ?? 0);
          if (!(collected > 0) || !op.id) return false;
          const opId = String(op.id);
          if (loadedMovOpIds.has(opId)) return false;
          if (op.ticketCode && loadedMovOpIds.has(String(op.ticketCode))) return false;
          return true;
        });
        const pendingPartialOpsToHydrate = allPendingPartialOps.slice(0, MAX_BATCH_HYDRATIONS);
        const truncatedPendingPartialOpIds = allPendingPartialOps
          .slice(MAX_BATCH_HYDRATIONS)
          .map((op) => String(op.id))
          .filter((opId) => !hydratedMovOpIdsRef.current.has(opId));

        let hydratedPendingMovs: FinancialMovementDocument[] = [];
        if (pendingPartialOpsToHydrate.length > 0) {
          const movGroups = await Promise.all(
            pendingPartialOpsToHydrate.map((op) =>
              fetchMovementsByOperationId(targetId, String(op.id), {
                adapter,
                signal: controller.signal,
              }).then((movs) => {
                hydratedMovOpIdsRef.current.add(String(op.id));
                return movs as FinancialMovementDocument[];
              })
            )
          );
          hydratedPendingMovs = movGroups.flat();
        }

        if (controller.signal.aborted || requestIdRef.current !== requestId) return;

        // Hidratar primera página de historial cronológico para propietarios (si isOwner)
        let firstMovPageItems: FinancialMovementDocument[] = [];
        let firstOpPageItems: OperationDocument[] = [];
        let hasMoreMovs = false;
        let hasMoreOps = false;

        if (isOwner) {
          const windowMovIds = new Set(windowRes.financialMovements.map((m) => String(m.id)));
          const windowAndPendingOpIds = new Set([
            ...windowRes.operations.map((o) => String(o.id)),
            ...pendingRes.operations.map((o) => String(o.id)),
          ]);

          const cachedMovHist = !forceRefresh
            ? getCachedFinanceHistoryQuery({
                complexId: targetId,
                target: 'movements',
                beforeMs: windowStartMs,
                pageSize,
                timeZone,
                freshnessTtlMs,
              })
            : null;
          const cachedOpHist = !forceRefresh
            ? getCachedFinanceHistoryQuery({
                complexId: targetId,
                target: 'operations',
                beforeMs: windowStartMs,
                pageSize,
                timeZone,
                freshnessTtlMs,
              })
            : null;

          const [movPage, opPage] = await Promise.all([
            cachedMovHist
              ? Promise.resolve(null)
              : fetchFinanceHistoryPage({
                  complexId: targetId,
                  target: 'movements',
                  beforeMs: windowStartMs,
                  cursor: null,
                  pageSize,
                  timeZone,
                  excludeIds: windowMovIds,
                  signal: controller.signal,
                  adapter,
                }),
            cachedOpHist
              ? Promise.resolve(null)
              : fetchFinanceHistoryPage({
                  complexId: targetId,
                  target: 'operations',
                  beforeMs: windowStartMs,
                  cursor: null,
                  pageSize,
                  timeZone,
                  excludeIds: windowAndPendingOpIds,
                  signal: controller.signal,
                  adapter,
                }),
          ]);

          if (controller.signal.aborted || requestIdRef.current !== requestId) return;

          if (cachedMovHist) {
            firstMovPageItems = cachedMovHist.items.filter(
              (m) => !windowMovIds.has(String(m.id))
            ) as FinancialMovementDocument[];
            movCursorRef.current = cachedMovHist.nextCursor;
            hasMoreMovs = cachedMovHist.hasMore;
          } else if (movPage) {
            firstMovPageItems = movPage.items as FinancialMovementDocument[];
            movCursorRef.current = movPage.nextCursor;
            hasMoreMovs = movPage.hasMore;
          }

          if (cachedOpHist) {
            firstOpPageItems = cachedOpHist.items.filter(
              (o) => !windowAndPendingOpIds.has(String(o.id))
            ) as OperationDocument[];
            opCursorRef.current = cachedOpHist.nextCursor;
            hasMoreOps = cachedOpHist.hasMore;
          } else if (opPage) {
            firstOpPageItems = opPage.items as OperationDocument[];
            opCursorRef.current = opPage.nextCursor;
            hasMoreOps = opPage.hasMore;
          }
        } else {
          movCursorRef.current = null;
          opCursorRef.current = null;
        }

        // Resolver reservas vinculadas faltantes (p. ej. reserva futura pagada hoy o reserva de deuda histórica)
        const loadedBookingIds = new Set<string>([
          ...windowRes.bookings.map((b) => String(b.id)),
          ...pendingRes.legacyBookings.map((b) => String(b.id)),
        ]);

        const candidateBookingIds = new Set<string>();
        const collectBookingId = (rec: Record<string, any>) => {
          const rawBId =
            rec?.bookingId ||
            (typeof rec?.operationId === 'string' && rec.operationId.endsWith('-booking')
              ? rec.operationId.replace('-booking', '')
              : typeof rec?.id === 'string' && rec.id.endsWith('-booking')
                ? rec.id.replace('-booking', '')
                : null);
          if (rawBId && !loadedBookingIds.has(String(rawBId))) {
            candidateBookingIds.add(String(rawBId));
          }
        };

        windowRes.operations.forEach(collectBookingId);
        windowRes.financialMovements.forEach(collectBookingId);
        pendingRes.operations.forEach(collectBookingId);
        firstMovPageItems.forEach(collectBookingId);
        firstOpPageItems.forEach(collectBookingId);

        const candidateBookingIdList = Array.from(candidateBookingIds);
        const truncatedLinkedBookingIds = candidateBookingIdList
          .slice(MAX_BATCH_HYDRATIONS)
          .filter((bId) => !hydratedBookingIdsRef.current.has(bId));

        let resolvedExtraBookings: any[] = [];
        if (candidateBookingIdList.length > 0) {
          const batchIds = candidateBookingIdList.slice(0, MAX_BATCH_HYDRATIONS);
          const fetchedBookings = await Promise.all(
            batchIds.map((bId) =>
              fetchBookingById(targetId, bId, {
                adapter: bookingAdapter,
              })
                .then((bk) => {
                  hydratedBookingIdsRef.current.add(bId);
                  return bk;
                })
                .catch(() => null)
            )
          );
          resolvedExtraBookings = fetchedBookings.filter(Boolean);
        }

        if (controller.signal.aborted || requestIdRef.current !== requestId) return;

        setState((prev) => ({
          scopedComplexId: targetId,
          windowOperations: windowRes.operations as OperationDocument[],
          windowMovements: windowRes.financialMovements as FinancialMovementDocument[],
          windowTransactions: windowRes.legacyTransactions,
          windowBookings: windowRes.bookings,
          pendingOperations: pendingRes.operations as OperationDocument[],
          pendingTransactions: pendingRes.legacyTransactions,
          pendingBookings: pendingRes.legacyBookings,
          historyMovements: firstMovPageItems,
          historyOperations: firstOpPageItems,
          resolvedOperations: prev.scopedComplexId === targetId ? prev.resolvedOperations : [],
          resolvedMovements: mergeUniqueById(
            prev.scopedComplexId === targetId ? prev.resolvedMovements : [],
            hydratedPendingMovs
          ),
          resolvedTransactions: prev.scopedComplexId === targetId ? prev.resolvedTransactions : [],
          resolvedBookings: mergeUniqueById(
            prev.scopedComplexId === targetId ? prev.resolvedBookings : [],
            resolvedExtraBookings
          ),
          hasMoreMovements: hasMoreMovs,
          hasMoreOperations: hasMoreOps,
          truncatedPendingPartialOpIds,
          truncatedLinkedBookingIds,
          verifiedHydratedMovOpIds: Array.from(hydratedMovOpIdsRef.current),
          lastUpdatedAtMs: Date.now(),
        }));
        setError(null);
      } catch (err: any) {
        if (controller.signal.aborted || err?.name === 'AbortError' || requestIdRef.current !== requestId) {
          return;
        }
        setError(
          toFinanceQueryError(err, {
            operation: 'fetch_window',
            complexId: targetId,
          })
        );
      } finally {
        if (!controller.signal.aborted && requestIdRef.current === requestId) {
          setLoading(false);
        }
      }
    };

    void run();

    return () => {
      controller.abort();
    };
  }, [
    targetId,
    windowStartMs,
    windowEndMs,
    timeZone,
    isOwner,
    pageSize,
    freshnessTtlMs,
    reloadNonce,
    adapter,
    bookingAdapter,
  ]);

  const operations = useMemo(
    () =>
      state.scopedComplexId === targetId
        ? mergeUniqueById<OperationDocument>(
            state.historyOperations,
            state.pendingOperations,
            state.resolvedOperations,
            state.windowOperations
          )
        : [],
    [state, targetId]
  );

  const financialMovements = useMemo(
    () =>
      state.scopedComplexId === targetId
        ? mergeUniqueById<FinancialMovementDocument>(
            state.historyMovements,
            state.resolvedMovements,
            state.windowMovements
          )
        : [],
    [state, targetId]
  );

  const legacyTransactions = useMemo(
    () =>
      state.scopedComplexId === targetId
        ? mergeUniqueById(
            state.pendingTransactions,
            state.resolvedTransactions,
            state.windowTransactions
          )
        : [],
    [state, targetId]
  );

  const bookings = useMemo(
    () =>
      state.scopedComplexId === targetId
        ? mergeUniqueById(
            state.pendingBookings,
            state.resolvedBookings,
            state.windowBookings
          )
        : [],
    [state, targetId]
  );

  const loadMore = useCallback(
    async (target: 'movements' | 'operations') => {
      if (!targetId || !isOwner || loading || loadingMore) return;

      const cursor = target === 'movements' ? movCursorRef.current : opCursorRef.current;
      const hasMore = target === 'movements' ? state.hasMoreMovements : state.hasMoreOperations;
      if (!hasMore && !cursor) return;

      const activeRequestId = requestIdRef.current;
      setLoadingMore(true);
      setError(null);

      try {
        const excludeIds = new Set<string>(
          target === 'movements'
            ? financialMovements.map((m) => String(m.id))
            : operations.map((o) => String(o.id))
        );

        const page = await fetchFinanceHistoryPage({
          complexId: targetId,
          target,
          beforeMs: cursor ? cursor.beforeMs : windowStartMs,
          cursor,
          pageSize,
          timeZone,
          excludeIds,
          adapter,
        });

        if (!isMountedRef.current || requestIdRef.current !== activeRequestId) return;

        if (target === 'movements') {
          movCursorRef.current = page.nextCursor;
          setState((prev) =>
            prev.scopedComplexId === targetId
              ? {
                  ...prev,
                  historyMovements: mergeUniqueById(
                    prev.historyMovements,
                    page.items as FinancialMovementDocument[]
                  ),
                  hasMoreMovements: page.hasMore,
                }
              : prev
          );
        } else {
          opCursorRef.current = page.nextCursor;
          setState((prev) =>
            prev.scopedComplexId === targetId
              ? {
                  ...prev,
                  historyOperations: mergeUniqueById(
                    prev.historyOperations,
                    page.items as OperationDocument[]
                  ),
                  hasMoreOperations: page.hasMore,
                }
              : prev
          );
        }
      } catch (err) {
        if (!isMountedRef.current || requestIdRef.current !== activeRequestId) return;
        setError(
          toFinanceQueryError(err, {
            operation: 'fetch_history_page',
            collection: target === 'movements' ? 'financial_movements' : 'operations',
            complexId: targetId,
          })
        );
      } finally {
        if (isMountedRef.current && requestIdRef.current === activeRequestId) {
          setLoadingMore(false);
        }
      }
    },
    [
      targetId,
      isOwner,
      loading,
      loadingMore,
      state.hasMoreMovements,
      state.hasMoreOperations,
      financialMovements,
      operations,
      windowStartMs,
      pageSize,
      timeZone,
      adapter,
    ]
  );

  const purgeLocalRecord = useCallback(
    ({ operationId, movementId, bookingId }: PurgeLocalFinanceRecordParams) => {
      const resolvedBookingId =
        bookingId ||
        (operationId && operationId.endsWith('-booking')
          ? operationId.replace('-booking', '')
          : null);

      const shouldDropOp = (o: OperationDocument) =>
        Boolean(operationId && o.id === operationId) ||
        Boolean(resolvedBookingId && (o.bookingId === resolvedBookingId || o.id === `${resolvedBookingId}-booking`));

      const shouldDropMov = (m: FinancialMovementDocument) =>
        Boolean(movementId && m.id === movementId) ||
        Boolean(
          operationId &&
            (m.operationId === operationId ||
              (resolvedBookingId && m.operationId === `${resolvedBookingId}-booking`))
        ) ||
        Boolean(resolvedBookingId && m.bookingId === resolvedBookingId);

      const shouldDropBooking = (b: any) =>
        Boolean(resolvedBookingId && String(b.id) === String(resolvedBookingId));

      const shouldDropTx = (t: any) =>
        Boolean(operationId && (t.id === operationId || t.operationId === operationId)) ||
        Boolean(resolvedBookingId && t.bookingId === resolvedBookingId);

      setState((prev) => ({
        ...prev,
        windowOperations: removeDeletedFromList(prev.windowOperations, shouldDropOp),
        pendingOperations: removeDeletedFromList(prev.pendingOperations, shouldDropOp),
        historyOperations: removeDeletedFromList(prev.historyOperations, shouldDropOp),
        resolvedOperations: removeDeletedFromList(prev.resolvedOperations, shouldDropOp),
        windowMovements: removeDeletedFromList(prev.windowMovements, shouldDropMov),
        historyMovements: removeDeletedFromList(prev.historyMovements, shouldDropMov),
        resolvedMovements: removeDeletedFromList(prev.resolvedMovements, shouldDropMov),
        windowBookings: removeDeletedFromList(prev.windowBookings, shouldDropBooking),
        pendingBookings: removeDeletedFromList(prev.pendingBookings, shouldDropBooking),
        resolvedBookings: removeDeletedFromList(prev.resolvedBookings, shouldDropBooking),
        windowTransactions: removeDeletedFromList(prev.windowTransactions, shouldDropTx),
        pendingTransactions: removeDeletedFromList(prev.pendingTransactions, shouldDropTx),
        resolvedTransactions: removeDeletedFromList(prev.resolvedTransactions, shouldDropTx),
      }));
    },
    []
  );

  const resolveOperationById = useCallback(
    async (operationId: string): Promise<OperationDocument | null> => {
      const cleanId = String(operationId || '').trim();
      const activeComplex = targetId;
      const activeEpoch = requestIdRef.current;
      if (!activeComplex || !cleanId) return null;

      const existing = operations.find(
        (o) =>
          o.id === cleanId ||
          o.ticketCode === cleanId ||
          o.legacySaleId === cleanId ||
          (o.bookingId && `${o.bookingId}-booking` === cleanId)
      );
      if (existing) return existing;

      if (hydratedOpIdsRef.current.has(cleanId)) return null;

      const fetched = await fetchOperationById(activeComplex, cleanId, { adapter });
      if (!isMountedRef.current || requestIdRef.current !== activeEpoch || prevComplexIdRef.current !== activeComplex) {
        return null;
      }

      hydratedOpIdsRef.current.add(cleanId);
      if (!fetched) return null;

      const opDoc = fetched as OperationDocument;
      setState((prev) =>
        prev.scopedComplexId === activeComplex
          ? {
              ...prev,
              resolvedOperations: mergeUniqueById(prev.resolvedOperations, [opDoc]),
            }
          : prev
      );
      return opDoc;
    },
    [targetId, operations, adapter]
  );

  const resolveMovementsForOperation = useCallback(
    async (op: OperationDocument): Promise<FinancialMovementDocument[]> => {
      const localMovs = findAssociatedMovementsForOperation(op, financialMovements);
      const activeComplex = targetId;
      const activeEpoch = requestIdRef.current;
      if (!activeComplex || !op?.id) return localMovs;

      const opId = String(op.id);
      if (hydratedMovOpIdsRef.current.has(opId)) {
        return localMovs;
      }

      const opTimeMs = resolveDocTimeMs(op, timeZone);
      const localSum = localMovs.reduce((acc, m) => acc + Math.max(0, Number(m.amount) || 0), 0);
      const expectedCollected = Math.max(0, Number(op.totalCollected ?? 0));
      const needsLookup =
        (opTimeMs !== null && opTimeMs < windowStartMs) ||
        (expectedCollected > 0 && localSum + 0.01 < expectedCollected);

      if (!needsLookup) {
        return localMovs;
      }

      const fetchedMovs = (await fetchMovementsByOperationId(activeComplex, opId, {
        adapter,
      })) as FinancialMovementDocument[];

      if (!isMountedRef.current || requestIdRef.current !== activeEpoch || prevComplexIdRef.current !== activeComplex) {
        return localMovs;
      }

      hydratedMovOpIdsRef.current.add(opId);
      setState((prev) => {
        if (prev.scopedComplexId !== activeComplex) return prev;
        return {
          ...prev,
          resolvedMovements:
            fetchedMovs.length > 0
              ? mergeUniqueById(prev.resolvedMovements, fetchedMovs)
              : prev.resolvedMovements,
          truncatedPendingPartialOpIds: prev.truncatedPendingPartialOpIds.filter(
            (id) => id !== opId
          ),
          verifiedHydratedMovOpIds: Array.from(hydratedMovOpIdsRef.current),
        };
      });

      if (fetchedMovs.length === 0) {
        return localMovs;
      }

      return mergeUniqueById(localMovs, fetchedMovs);
    },
    [targetId, financialMovements, timeZone, windowStartMs, adapter]
  );

  const resolveBookingById = useCallback(
    async (bookingId: string): Promise<any | null> => {
      const cleanId = String(bookingId || '').trim().replace(/-booking$/, '');
      const activeComplex = targetId;
      const activeEpoch = requestIdRef.current;
      if (!activeComplex || !cleanId) return null;

      const existing = bookings.find((b) => String(b.id) === cleanId);
      if (existing) return existing;

      if (hydratedBookingIdsRef.current.has(cleanId)) return null;

      const fetched = await fetchBookingById(activeComplex, cleanId, { adapter: bookingAdapter });
      if (!isMountedRef.current || requestIdRef.current !== activeEpoch || prevComplexIdRef.current !== activeComplex) {
        return null;
      }

      hydratedBookingIdsRef.current.add(cleanId);
      setState((prev) =>
        prev.scopedComplexId === activeComplex
          ? {
              ...prev,
              resolvedBookings: fetched
                ? mergeUniqueById(prev.resolvedBookings, [fetched])
                : prev.resolvedBookings,
              truncatedLinkedBookingIds: prev.truncatedLinkedBookingIds.filter(
                (id) => id !== cleanId
              ),
            }
          : prev
      );
      if (!fetched) return null;

      return fetched;
    },
    [targetId, bookings, bookingAdapter]
  );

  const resolveTransactionById = useCallback(
    async (transactionId: string): Promise<any | null> => {
      const cleanId = String(transactionId || '').trim();
      const activeComplex = targetId;
      const activeEpoch = requestIdRef.current;
      if (!activeComplex || !cleanId) return null;

      const existing = legacyTransactions.find((t) => String(t.id) === cleanId);
      if (existing) return existing;

      if (hydratedTxIdsRef.current.has(cleanId)) return null;

      const fetched = await fetchTransactionById(activeComplex, cleanId, { adapter });
      if (!isMountedRef.current || requestIdRef.current !== activeEpoch || prevComplexIdRef.current !== activeComplex) {
        return null;
      }

      hydratedTxIdsRef.current.add(cleanId);
      if (!fetched) return null;

      setState((prev) =>
        prev.scopedComplexId === activeComplex
          ? {
              ...prev,
              resolvedTransactions: mergeUniqueById(prev.resolvedTransactions, [fetched]),
            }
          : prev
      );
      return fetched;
    },
    [targetId, legacyTransactions, adapter]
  );

  const coverageContext = useMemo<FinanceCoverageContext>(() => {
    if (state.scopedComplexId !== targetId) {
      return {
        hasUnloadedMovements: false,
        hasUnloadedOperations: false,
      };
    }

    const truncatedOpSet = new Set(state.truncatedPendingPartialOpIds);
    const truncatedBookingSet = new Set(state.truncatedLinkedBookingIds);

    const verifiedOpIds = new Set<string>(state.verifiedHydratedMovOpIds);
    for (const op of state.windowOperations) {
      if (!op?.id) continue;
      const opId = String(op.id);
      if (truncatedOpSet.has(opId)) continue;
      const opTimeMs = resolveDocTimeMs(op, timeZone);
      if (opTimeMs !== null && opTimeMs >= windowStartMs) {
        verifiedOpIds.add(opId);
      }
    }

    const verifiedBookingIds = new Set<string>();
    for (const b of state.windowBookings) {
      if (!b || b.id === undefined || b.id === null) continue;
      const bId = String(b.id);
      if (truncatedBookingSet.has(bId)) continue;
      const bTimeMs = resolveBookingCoverageTimeMs(b, timeZone);
      if (bTimeMs !== null && bTimeMs >= windowStartMs) {
        verifiedBookingIds.add(bId);
      }
    }

    return {
      hasUnloadedMovements:
        state.hasMoreMovements || state.truncatedPendingPartialOpIds.length > 0,
      hasUnloadedOperations:
        state.hasMoreOperations || state.truncatedLinkedBookingIds.length > 0,
      verifiedMovementOperationIds: verifiedOpIds,
      partiallyCoveredOperationIds: state.truncatedPendingPartialOpIds,
      verifiedLegacyBookingIds: verifiedBookingIds,
      partiallyCoveredBookingIds: state.truncatedLinkedBookingIds,
    };
  }, [state, targetId, timeZone, windowStartMs]);

  return {
    operations,
    financialMovements,
    legacyTransactions,
    bookings,
    loading,
    loadingMore,
    error,
    hasMoreMovements: state.hasMoreMovements,
    hasMoreOperations: state.hasMoreOperations,
    coverageContext,
    lastUpdatedAtMs: state.lastUpdatedAtMs,
    loadMore,
    retry,
    refresh,
    purgeLocalRecord,
    resolveOperationById,
    resolveMovementsForOperation,
    resolveBookingById,
    resolveTransactionById,
  };
}
