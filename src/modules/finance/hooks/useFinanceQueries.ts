import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { readTelemetry, sharedEntityStore } from '../../../shared/data';
import { parseTemporalValue } from '../../../shared/temporal';
import { fetchBookingsByIds, formatBookingToMatch, subscribeToBookingsCacheInvalidation, type BookingQueryAdapter } from '../../../lib/bookings';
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
  storeDerivedFinanceHistoryPage,
  subscribeToFinanceCacheInvalidation,
  toFinanceQueryError,
  type FinanceHistoryCursor,
  type FinanceQueryAdapter,
  type FinanceQueryError,
  type FinanceRawRecord,
  type InvalidateFinanceCacheOptions,
} from '../../../lib/financeQueries';
import type { FinancialMovementDocument, OperationDocument } from '../../../types';
import type { FinanceCoverageContext } from '../types/finance.types';
import type { PurgeLocalFinanceRecordParams } from './useFinanceSubscriptions';

export const DEFAULT_FINANCE_TIMELINE_PAGE_SIZE = 10;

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
  enableTimelinePagination?: boolean;
  timelineBeforeMs?: number;
  timelineAfterMs?: number;
  movementFilterKey?: string;
  operationFilterKey?: string;
  movementPredicate?: (record: FinanceRawRecord) => boolean;
  operationPredicate?: (record: FinanceRawRecord) => boolean;
  activeTimelineSection?: 'movements' | 'operations';
  usePendingOperationsForTimeline?: boolean;
}

export interface UseFinanceQueriesResult {
  operations: OperationDocument[];
  financialMovements: FinancialMovementDocument[];
  legacyTransactions: any[];
  bookings: any[];
  timelineMovements: FinancialMovementDocument[];
  timelineOperations: OperationDocument[];
  loading: boolean;
  loadingMore: boolean;
  error: FinanceQueryError | null;
  hasMoreMovements: boolean;
  hasMoreOperations: boolean;
  hasMoreTimelineMovements: boolean;
  hasMoreTimelineOperations: boolean;
  loadingTimelineMovements: boolean;
  loadingTimelineOperations: boolean;
  loadingMoreTimelineMovements: boolean;
  loadingMoreTimelineOperations: boolean;
  timelineMovementsError: FinanceQueryError | null;
  timelineOperationsError: FinanceQueryError | null;
  coverageContext: FinanceCoverageContext;
  lastUpdatedAtMs: number | null;
  loadMore: (target: 'movements' | 'operations') => Promise<void>;
  loadMoreTimeline: (target: 'movements' | 'operations') => Promise<void>;
  retry: () => void;
  retryTimeline: (target?: 'movements' | 'operations') => void;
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

interface TimelineSliceState<T> {
  scopedComplexId: string;
  items: T[];
  hasMore: boolean;
  loading: boolean;
  loadingMore: boolean;
  error: FinanceQueryError | null;
}

function createEmptyTimelineSlice<T>(scopedComplexId = '', loading = false): TimelineSliceState<T> {
  return {
    scopedComplexId,
    items: [],
    hasMore: false,
    loading,
    loadingMore: false,
    error: null,
  };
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

interface SharedFinanceWindowPayload {
  key: string;
  operations: OperationDocument[];
  financialMovements: FinancialMovementDocument[];
}

interface TimelineCursorState<T> {
  bufferedTail: T[];
  nextBeforeMs: number | null;
  firestoreCursor: FinanceHistoryCursor | null;
  firestoreExhausted: boolean;
  viaWindow?: boolean;
  loadedPagesCount?: number;
}

function resolveTimelineSortMs(
  rec: Record<string, any>,
  target: 'movements' | 'operations',
  timeZone: string
): number {
  const candidates =
    target === 'movements'
      ? [rec.paidAt, rec.effectiveDate, rec.createdAt, rec.updatedAt]
      : [rec.createdAt, rec.effectiveDate, rec.paidAt, rec.updatedAt];
  for (const cand of candidates) {
    if (cand === undefined || cand === null || cand === '') continue;
    const parsed = parseTemporalValue(cand, timeZone);
    if (parsed.valid && parsed.utcMs !== null) {
      return parsed.utcMs;
    }
  }
  return 0;
}

function filterAndSortInWindowTimeline<T extends Record<string, any>>(params: {
  records: ReadonlyArray<T>;
  target: 'movements' | 'operations';
  windowStartMs: number;
  beforeMs: number;
  afterMs?: number;
  timeZone: string;
  predicate?: (record: FinanceRawRecord) => boolean;
}): T[] {
  const lowerBound =
    typeof params.afterMs === 'number' && Number.isFinite(params.afterMs)
      ? Math.max(params.windowStartMs, params.afterMs)
      : params.windowStartMs;
  const seen = new Set<string>();
  const rows: Array<{ rec: T; sortMs: number; id: string }> = [];

  for (const rec of params.records) {
    if (!rec || rec.id === undefined || rec.id === null) continue;
    const id = String(rec.id);
    if (seen.has(id)) continue;
    seen.add(id);

    const sortMs = resolveTimelineSortMs(rec, params.target, params.timeZone);
    if (sortMs >= params.beforeMs || sortMs < lowerBound) continue;
    if (params.predicate && !params.predicate(rec as FinanceRawRecord)) continue;
    rows.push({ rec, sortMs, id });
  }

  rows.sort((a, b) => {
    if (b.sortMs !== a.sortMs) return b.sortMs - a.sortMs;
    return b.id < a.id ? -1 : b.id > a.id ? 1 : 0;
  });

  return rows.map((r) => r.rec);
}

const DEFAULT_PAGE_SIZE = DEFAULT_FINANCE_TIMELINE_PAGE_SIZE;
const MAX_BATCH_HYDRATIONS = 15;
const FINANCE_INVALIDATION_PADDING_MS = 24 * 60 * 60 * 1000;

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
  enableTimelinePagination = false,
  timelineBeforeMs,
  timelineAfterMs,
  movementFilterKey = '',
  operationFilterKey = '',
  movementPredicate,
  operationPredicate,
  activeTimelineSection,
  usePendingOperationsForTimeline = false,
}: UseFinanceQueriesParams): UseFinanceQueriesResult {
  const targetId = String(complexId || '').trim();
  const effectiveTimelineBeforeMs = timelineBeforeMs ?? windowEndMs + 1;
  const isMovementsTimelineActive =
    enableTimelinePagination &&
    (!activeTimelineSection || activeTimelineSection === 'movements');
  const isOperationsTimelineActive =
    enableTimelinePagination &&
    (!activeTimelineSection || activeTimelineSection === 'operations');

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

  // Estado independiente de Timeline (Movimientos vs Operaciones) en bloques reales de 10
  const [timelineMovState, setTimelineMovState] = useState<TimelineSliceState<FinancialMovementDocument>>(
    () => createEmptyTimelineSlice(targetId, Boolean(targetId && isMovementsTimelineActive))
  );
  const [timelineOpState, setTimelineOpState] = useState<TimelineSliceState<OperationDocument>>(
    () => createEmptyTimelineSlice(targetId, Boolean(targetId && isOperationsTimelineActive))
  );
  const [movReloadNonce, setMovReloadNonce] = useState<{ count: number; force: boolean }>({
    count: 0,
    force: false,
  });
  const [opReloadNonce, setOpReloadNonce] = useState<{ count: number; force: boolean }>({
    count: 0,
    force: false,
  });

  const isMountedRef = useRef<boolean>(true);
  const requestIdRef = useRef<number>(0);
  const movTimelineReqIdRef = useRef<number>(0);
  const opTimelineReqIdRef = useRef<number>(0);
  const prevComplexIdRef = useRef<string>(targetId);
  const prevWindowStartRef = useRef<number>(windowStartMs);
  const lastHandledReloadCountRef = useRef<number>(0);
  const lastHandledMovReloadRef = useRef<number>(0);
  const lastHandledOpReloadRef = useRef<number>(0);
  const movCursorRef = useRef<FinanceHistoryCursor | null>(null);
  const opCursorRef = useRef<FinanceHistoryCursor | null>(null);
  const timelineMovCursorRef = useRef<FinanceHistoryCursor | null>(null);
  const timelineOpCursorRef = useRef<FinanceHistoryCursor | null>(null);
  const timelineMovCursorStateRef = useRef<TimelineCursorState<FinancialMovementDocument>>({
    bufferedTail: [],
    nextBeforeMs: null,
    firestoreCursor: null,
    firestoreExhausted: true,
  });
  const timelineOpCursorStateRef = useRef<TimelineCursorState<OperationDocument>>({
    bufferedTail: [],
    nextBeforeMs: null,
    firestoreCursor: null,
    firestoreExhausted: true,
  });
  const windowRunRef = useRef<{
    key: string;
    promise: Promise<SharedFinanceWindowPayload | null>;
  } | null>(null);
  const resolvedWindowSnapshotRef = useRef<SharedFinanceWindowPayload | null>(null);

  const movPredicateRef = useRef(movementPredicate);
  movPredicateRef.current = movementPredicate;
  const opPredicateRef = useRef(operationPredicate);
  opPredicateRef.current = operationPredicate;

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
    };
  }, []);

  // Refs estables de rango y alcance de recarga forzada para invalidación selectiva real (P1)
  const activeRangeRef = useRef<{ windowStartMs: number; windowEndMs: number }>({
    windowStartMs,
    windowEndMs,
  });
  activeRangeRef.current = { windowStartMs, windowEndMs };
  const pendingWindowForceRef = useRef<boolean>(false);
  const pendingDebtsForceRef = useRef<boolean>(false);

  // Deduplicación de hidrataciones puntuales ya ejecutadas por compleja
  const hydratedMovOpIdsRef = useRef<Set<string>>(new Set());
  const hydratedOpIdsRef = useRef<Set<string>>(new Set());
  const hydratedBookingIdsRef = useRef<Set<string>>(new Set());
  const hydratedTxIdsRef = useRef<Set<string>>(new Set());

  const refresh = useCallback((force = false) => {
    if (force) {
      pendingWindowForceRef.current = true;
      pendingDebtsForceRef.current = true;
    }
    setReloadNonce((prev) => ({ count: prev.count + 1, force }));
    setMovReloadNonce((prev) => ({ count: prev.count + 1, force }));
    setOpReloadNonce((prev) => ({ count: prev.count + 1, force }));
  }, []);

  const retry = useCallback(() => {
    setError(null);
    pendingWindowForceRef.current = true;
    pendingDebtsForceRef.current = true;
    setReloadNonce((prev) => ({ count: prev.count + 1, force: true }));
    setMovReloadNonce((prev) => ({ count: prev.count + 1, force: true }));
    setOpReloadNonce((prev) => ({ count: prev.count + 1, force: true }));
  }, []);

  const retryTimeline = useCallback((target?: 'movements' | 'operations') => {
    if (!target || target === 'movements') {
      setMovReloadNonce((prev) => ({ count: prev.count + 1, force: true }));
    }
    if (!target || target === 'operations') {
      setOpReloadNonce((prev) => ({ count: prev.count + 1, force: true }));
    }
  }, []);

  // Escuchar invalidaciones de caché tras mutaciones financieras o de reservas
  useEffect(() => {
    if (!targetId) return;
    const unsubFinance = subscribeToFinanceCacheInvalidation(
      targetId,
      (event?: InvalidateFinanceCacheOptions) => {
        const hasAnyScope = Boolean(
          event &&
            ((event.collections && event.collections.length > 0) ||
              event.operationIds !== undefined ||
              event.bookingIds !== undefined ||
              event.timeWindowMs !== undefined ||
              event.affectsPending !== undefined ||
              event.userIds !== undefined)
        );

        // Evento sin metadata suficiente: conservar recarga completa segura
        if (!hasAnyScope || !event) {
          hydratedMovOpIdsRef.current.clear();
          hydratedOpIdsRef.current.clear();
          hydratedBookingIdsRef.current.clear();
          hydratedTxIdsRef.current.clear();
          refresh(true);
          return;
        }

        const targetCollections =
          event.collections && event.collections.length > 0
            ? new Set(event.collections)
            : null;
        const affectsOperations = !targetCollections || targetCollections.has('operations');
        const affectsMovements = !targetCollections || targetCollections.has('financial_movements');
        const affectsTransactions = !targetCollections || targetCollections.has('transactions');
        const bookingIds =
          event.bookingIds && event.bookingIds.length > 0
            ? event.bookingIds.map((id) => String(id).trim()).filter(Boolean)
            : [];
        const opIds =
          event.operationIds && event.operationIds.length > 0
            ? event.operationIds.map((id) => String(id).trim()).filter(Boolean)
            : [];
        const hasBookingIds = bookingIds.length > 0;
        const hasOperationIds = opIds.length > 0;

        const { windowStartMs: curStart, windowEndMs: curEnd } = activeRangeRef.current;
        const eventWin = event.timeWindowMs;
        const hasValidEventWin = Boolean(
          eventWin &&
            typeof eventWin.startMs === 'number' &&
            Number.isFinite(eventWin.startMs) &&
            typeof eventWin.endMs === 'number' &&
            Number.isFinite(eventWin.endMs)
        );
        const overlapsActiveWindow = !hasValidEventWin
          ? true
          : eventWin!.endMs >= curStart - FINANCE_INVALIDATION_PADDING_MS &&
            eventWin!.startMs <= curEnd + FINANCE_INVALIDATION_PADDING_MS;

        // Limpiar únicamente los refs de hidratación afectados por el evento
        const linkedOpIds = new Set<string>(opIds);
        bookingIds.forEach((bId) => linkedOpIds.add(`${bId}-booking`));

        if (affectsMovements || affectsOperations || hasBookingIds) {
          if (hasOperationIds || hasBookingIds) {
            linkedOpIds.forEach((id) => hydratedMovOpIdsRef.current.delete(id));
          } else {
            hydratedMovOpIdsRef.current.clear();
          }
        }
        if (affectsOperations || hasBookingIds) {
          if (hasOperationIds || hasBookingIds) {
            linkedOpIds.forEach((id) => hydratedOpIdsRef.current.delete(id));
          } else {
            hydratedOpIdsRef.current.clear();
          }
        }
        if (hasBookingIds) {
          bookingIds.forEach((id) => hydratedBookingIdsRef.current.delete(id));
        } else if (!targetCollections && !hasValidEventWin) {
          hydratedBookingIdsRef.current.clear();
        }
        if (affectsTransactions) {
          hydratedTxIdsRef.current.clear();
        }

        const shouldReloadWindow =
          (affectsOperations || affectsMovements || affectsTransactions || hasBookingIds) &&
          overlapsActiveWindow;
        const shouldReloadPending =
          event.affectsPending !== false &&
          (affectsOperations || affectsTransactions || hasBookingIds);
        const shouldReloadMovTimeline = affectsMovements && overlapsActiveWindow;
        const shouldReloadOpTimeline = (affectsOperations || hasBookingIds) && overlapsActiveWindow;

        if (shouldReloadWindow || shouldReloadPending) {
          if (shouldReloadWindow) pendingWindowForceRef.current = true;
          if (shouldReloadPending) pendingDebtsForceRef.current = true;
          setReloadNonce((prev) => ({ count: prev.count + 1, force: true }));
        }
        if (shouldReloadMovTimeline) {
          setMovReloadNonce((prev) => ({ count: prev.count + 1, force: true }));
        }
        if (shouldReloadOpTimeline) {
          setOpReloadNonce((prev) => ({ count: prev.count + 1, force: true }));
        }
      }
    );
    const unsubBookings = subscribeToBookingsCacheInvalidation(targetId, (event) => {
      if (event?.affectsFinance === false) {
        if (event.bookingIds && event.bookingIds.length > 0) {
          const affectedIds = new Set(event.bookingIds.map((id) => String(id).trim()).filter(Boolean));
          if (event.mutationKind === 'deleted') {
            affectedIds.forEach((id) => hydratedBookingIdsRef.current.delete(id));
            setState((prev) => {
              if (prev.scopedComplexId !== targetId) return prev;
              return {
                ...prev,
                windowBookings: prev.windowBookings.filter((b) => !affectedIds.has(String(b?.id ?? ''))),
                pendingBookings: prev.pendingBookings.filter((b) => !affectedIds.has(String(b?.id ?? ''))),
                resolvedBookings: prev.resolvedBookings.filter((b) => !affectedIds.has(String(b?.id ?? ''))),
              };
            });
          } else {
            const latestBookingsById = new Map<string, any>();
            const latestOpsById = new Map<string, OperationDocument>();
            for (const id of affectedIds) {
              hydratedBookingIdsRef.current.delete(id);
              const rawBk = sharedEntityStore.getEntity<Record<string, any>>(targetId, 'bookings', id, {
                allowStale: true,
                touchAccess: false,
              });
              if (rawBk) {
                latestBookingsById.set(id, formatBookingToMatch(rawBk));
              }
              const opId = `${id}-booking`;
              const rawOp = sharedEntityStore.getEntity<OperationDocument>(targetId, 'operations', opId, {
                allowStale: true,
                touchAccess: false,
              });
              if (rawOp) {
                latestOpsById.set(opId, rawOp);
              }
            }
            if (latestBookingsById.size > 0 || latestOpsById.size > 0) {
              const replaceBooking = (list: any[]) =>
                latestBookingsById.size === 0
                  ? list
                  : list.map((b) => latestBookingsById.get(String(b?.id ?? '')) ?? b);
              const replaceOp = (list: OperationDocument[]) =>
                latestOpsById.size === 0
                  ? list
                  : list.map((o) => latestOpsById.get(String(o?.id ?? '')) ?? o);
              setState((prev) => {
                if (prev.scopedComplexId !== targetId) return prev;
                return {
                  ...prev,
                  windowBookings: replaceBooking(prev.windowBookings),
                  pendingBookings: replaceBooking(prev.pendingBookings),
                  resolvedBookings: replaceBooking(prev.resolvedBookings),
                  windowOperations: replaceOp(prev.windowOperations),
                  pendingOperations: replaceOp(prev.pendingOperations),
                  historyOperations: replaceOp(prev.historyOperations),
                  resolvedOperations: replaceOp(prev.resolvedOperations),
                };
              });
              if (latestOpsById.size > 0) {
                setTimelineOpState((prev) =>
                  prev.scopedComplexId === targetId
                    ? { ...prev, items: replaceOp(prev.items) }
                    : prev
                );
              }
            }
          }
        }
        return;
      }
      hydratedBookingIdsRef.current.clear();
      refresh(true);
    });
    return () => {
      unsubFinance();
      unsubBookings();
    };
  }, [targetId, refresh]);

  // Carga principal acotada (ventana temporal + deudas pendientes para KPIs 100% íntegros)
  useEffect(() => {
    const requestId = ++requestIdRef.current;

    if (prevComplexIdRef.current !== targetId) {
      prevComplexIdRef.current = targetId;
      prevWindowStartRef.current = windowStartMs;
      movCursorRef.current = null;
      opCursorRef.current = null;
      timelineMovCursorRef.current = null;
      timelineOpCursorRef.current = null;
      timelineMovCursorStateRef.current = {
        bufferedTail: [],
        nextBeforeMs: null,
        firestoreCursor: null,
        firestoreExhausted: true,
      };
      timelineOpCursorStateRef.current = {
        bufferedTail: [],
        nextBeforeMs: null,
        firestoreCursor: null,
        firestoreExhausted: true,
      };
      resolvedWindowSnapshotRef.current = null;
      windowRunRef.current = null;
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
      windowRunRef.current = null;
      resolvedWindowSnapshotRef.current = null;
      setState(createEmptyLoadedState(''));
      setLoading(false);
      setLoadingMore(false);
      setError(null);
      return;
    }

    const controller = new AbortController();
    const isExplicitReload = reloadNonce.count !== lastHandledReloadCountRef.current;
    lastHandledReloadCountRef.current = reloadNonce.count;
    const forceWindow = isExplicitReload && reloadNonce.force && pendingWindowForceRef.current;
    const forcePending = isExplicitReload && reloadNonce.force && pendingDebtsForceRef.current;
    const forceRefresh = forceWindow;
    if (isExplicitReload) {
      pendingWindowForceRef.current = false;
      pendingDebtsForceRef.current = false;
    }

    const windowShareKey = `${targetId}::${windowStartMs}::${windowEndMs}::${timeZone}`;
    let resolveWindowShare!: (value: SharedFinanceWindowPayload | null) => void;
    let settledWindowShare = false;
    const finishWindowShare = (value: SharedFinanceWindowPayload | null) => {
      if (settledWindowShare) return;
      settledWindowShare = true;
      resolveWindowShare(value);
    };
    const windowSharePromise = new Promise<SharedFinanceWindowPayload | null>((resolve) => {
      resolveWindowShare = resolve;
    });
    windowRunRef.current = {
      key: windowShareKey,
      promise: windowSharePromise,
    };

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
            forceRefresh: forceWindow,
            freshnessTtlMs,
            signal: controller.signal,
            adapter,
            bookingAdapter,
          }),
          fetchFinancePendingDebts(targetId, {
            includeLegacyBookings: true,
            includeLegacyTransactions: true,
            forceRefresh: forcePending,
            freshnessTtlMs,
            signal: controller.signal,
            adapter,
          }),
        ]);

        if (controller.signal.aborted || requestIdRef.current !== requestId) {
          finishWindowShare(null);
          return;
        }

        const sharedPayload: SharedFinanceWindowPayload = {
          key: windowShareKey,
          operations: windowRes.operations as OperationDocument[],
          financialMovements: windowRes.financialMovements as FinancialMovementDocument[],
        };
        resolvedWindowSnapshotRef.current = sharedPayload;
        finishWindowShare(sharedPayload);

        // Compatibilidad con consumidores legacy sin timeline paginada independiente
        // Se ejecuta antes de hidratar operaciones parciales pendientes para evitar lecturas
        // redundantes de movimientos ya presentes en historyPage(0).
        let firstMovPageItems: FinancialMovementDocument[] = [];
        let firstOpPageItems: OperationDocument[] = [];
        let hasMoreMovs = false;
        let hasMoreOps = false;

        if (isOwner && !enableTimelinePagination) {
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
        } else if (!enableTimelinePagination) {
          movCursorRef.current = null;
          opCursorRef.current = null;
        }

        // Hidratar movimientos reales de operaciones pendientes parciales históricas para evitar
        // que directMovementAdapter sintetice _mov_auto fantasmas y pre-hidratar modales
        const loadedMovOpIds = new Set<string>();
        for (const m of [...windowRes.financialMovements, ...firstMovPageItems]) {
          if (m.operationId) loadedMovOpIds.add(String(m.operationId));
          if (m.ticketCode) loadedMovOpIds.add(String(m.ticketCode));
        }

        const allPendingPartialOps = pendingRes.operations.filter((op) => {
          const collected = Number(op.totalCollected ?? op.amount_paid ?? 0);
          if (!(collected > 0) || !op.id) return false;
          const opId = String(op.id);
          if (loadedMovOpIds.has(opId)) return false;
          if (op.ticketCode && loadedMovOpIds.has(String(op.ticketCode))) return false;
          const opTimeMs = resolveDocTimeMs(op, timeZone);
          if (opTimeMs !== null && opTimeMs >= windowStartMs) return false;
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
        const bookingsPendingHydration = forceRefresh
          ? candidateBookingIdList
          : candidateBookingIdList.filter((bId) => !hydratedBookingIdsRef.current.has(bId));
        const truncatedLinkedBookingIds = bookingsPendingHydration.slice(MAX_BATCH_HYDRATIONS);

        let resolvedExtraBookings: any[] = [];
        if (bookingsPendingHydration.length > 0) {
          const batchIds = bookingsPendingHydration.slice(0, MAX_BATCH_HYDRATIONS);
          try {
            const fetchedBookings = await fetchBookingsByIds(targetId, batchIds, {
              adapter: bookingAdapter,
              freshnessTtlMs,
              signal: controller.signal,
            });
            for (const bId of batchIds) {
              hydratedBookingIdsRef.current.add(bId);
            }
            resolvedExtraBookings = fetchedBookings.bookings.filter(Boolean);
          } catch (batchErr: any) {
            if (batchErr?.name === 'AbortError') {
              throw batchErr;
            }
            resolvedExtraBookings = [];
          }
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
        finishWindowShare(null);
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
        finishWindowShare(null);
        if (!controller.signal.aborted && requestIdRef.current === requestId) {
          setLoading(false);
        }
      }
    };

    void run();

    return () => {
      finishWindowShare(null);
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
    enableTimelinePagination,
    adapter,
    bookingAdapter,
  ]);

  // Timeline independiente 1: Movimientos paginados de a 10 registros (reutiliza ventana cuando aplica)
  useEffect(() => {
    if (!isMovementsTimelineActive) return;
    const reqId = ++movTimelineReqIdRef.current;

    if (!targetId) {
      timelineMovCursorRef.current = null;
      timelineMovCursorStateRef.current = {
        bufferedTail: [],
        nextBeforeMs: null,
        firestoreCursor: null,
        firestoreExhausted: true,
      };
      setTimelineMovState(createEmptyTimelineSlice('', false));
      return;
    }

    const isExplicitReload = movReloadNonce.count !== lastHandledMovReloadRef.current;
    lastHandledMovReloadRef.current = movReloadNonce.count;
    const forceRefresh = isExplicitReload && movReloadNonce.force;

    if (!forceRefresh) {
      const cached = getCachedFinanceHistoryQuery({
        complexId: targetId,
        target: 'movements',
        beforeMs: effectiveTimelineBeforeMs,
        afterMs: timelineAfterMs,
        filterKey: movementFilterKey,
        pageSize,
        timeZone,
        freshnessTtlMs,
      });
      if (cached) {
        timelineMovCursorRef.current = cached.nextCursor;
        timelineMovCursorStateRef.current = {
          bufferedTail: (cached.bufferedTail as FinancialMovementDocument[] | undefined) ?? [],
          nextBeforeMs: cached.nextBeforeMs ?? null,
          firestoreCursor: cached.nextCursor,
          firestoreExhausted: cached.firestoreExhausted ?? !cached.hasMore,
          viaWindow: Boolean(cached.viaWindow),
          loadedPagesCount: cached.pagesLoaded,
        };
        setTimelineMovState({
          scopedComplexId: targetId,
          items: cached.items as FinancialMovementDocument[],
          hasMore: cached.hasMore,
          loading: false,
          loadingMore: false,
          error: null,
        });
        return;
      }
    }

    const controller = new AbortController();
    timelineMovCursorRef.current = null;
    timelineMovCursorStateRef.current = {
      bufferedTail: [],
      nextBeforeMs: null,
      firestoreCursor: null,
      firestoreExhausted: true,
    };
    setTimelineMovState({
      scopedComplexId: targetId,
      items: [],
      hasMore: false,
      loading: true,
      loadingMore: false,
      error: null,
    });

    const expectedWindowKey = `${targetId}::${windowStartMs}::${windowEndMs}::${timeZone}`;
    const canSliceFromWindow = effectiveTimelineBeforeMs <= windowEndMs + 1;
    const startMovEpoch = sharedEntityStore.getCollectionEpoch(targetId, 'financial_movements');

    const run = async () => {
      try {
        if (canSliceFromWindow) {
          let windowData: SharedFinanceWindowPayload | null = null;
          if (windowRunRef.current?.key === expectedWindowKey) {
            windowData = await windowRunRef.current.promise;
          } else if (resolvedWindowSnapshotRef.current?.key === expectedWindowKey) {
            windowData = resolvedWindowSnapshotRef.current;
          }

          if (controller.signal.aborted || !isMountedRef.current || movTimelineReqIdRef.current !== reqId) {
            return;
          }

          if (windowData) {
            const inWindowMatching = filterAndSortInWindowTimeline<FinancialMovementDocument>({
              records: windowData.financialMovements,
              target: 'movements',
              windowStartMs,
              beforeMs: effectiveTimelineBeforeMs,
              afterMs: timelineAfterMs,
              timeZone,
              predicate: movPredicateRef.current,
            });
            const canGoBeforeWindow =
              timelineAfterMs === undefined || timelineAfterMs < windowStartMs;

            if (inWindowMatching.length >= pageSize || !canGoBeforeWindow) {
              readTelemetry.recordCacheHit({
                module: 'finance',
                operation: 'finance_timeline_movements_window_slice',
                collection: 'financial_movements',
                complexId: targetId,
                queryShape: 'finance_window_snapshot',
              });
              const firstItems = inWindowMatching.slice(0, pageSize);
              const tail = inWindowMatching.slice(pageSize);
              const hasMore = tail.length > 0 || canGoBeforeWindow;
              timelineMovCursorRef.current = null;
              timelineMovCursorStateRef.current = {
                bufferedTail: tail,
                nextBeforeMs: canGoBeforeWindow ? windowStartMs : null,
                firestoreCursor: null,
                firestoreExhausted: !canGoBeforeWindow,
                viaWindow: true,
                loadedPagesCount: 1,
              };
              storeDerivedFinanceHistoryPage({
                complexId: targetId,
                target: 'movements',
                beforeMs: effectiveTimelineBeforeMs,
                afterMs: timelineAfterMs,
                filterKey: movementFilterKey,
                pageSize,
                timeZone,
                pageIndex: 0,
                reset: true,
                items: firstItems,
                hasMore,
                nextCursor: null,
                bufferedTailIds: tail.map((i) => String(i.id)),
                nextBeforeMs: canGoBeforeWindow ? windowStartMs : null,
                firestoreExhausted: !canGoBeforeWindow,
                viaWindow: true,
                expectedEpoch: startMovEpoch,
              });
              setTimelineMovState({
                scopedComplexId: targetId,
                items: firstItems,
                hasMore,
                loading: false,
                loadingMore: false,
                error: null,
              });
              return;
            }

            const inWindowIds = new Set(inWindowMatching.map((m) => String(m.id)));
            const histPage = await fetchFinanceHistoryPage({
              complexId: targetId,
              target: 'movements',
              beforeMs: windowStartMs,
              afterMs: timelineAfterMs,
              filterKey: movementFilterKey,
              itemPredicate: movPredicateRef.current,
              excludeIds: inWindowIds,
              cursor: null,
              pageSize,
              timeZone,
              useCache: !forceRefresh,
              forceRefresh,
              freshnessTtlMs,
              signal: controller.signal,
              adapter,
            });

            if (controller.signal.aborted || !isMountedRef.current || movTimelineReqIdRef.current !== reqId) {
              return;
            }

            const combined = [...inWindowMatching, ...(histPage.items as FinancialMovementDocument[])];
            const firstItems = combined.slice(0, pageSize);
            const tail = combined.slice(pageSize);
            const hasMore = tail.length > 0 || histPage.hasMore;
            timelineMovCursorRef.current = histPage.nextCursor;
            timelineMovCursorStateRef.current = {
              bufferedTail: tail,
              nextBeforeMs: null,
              firestoreCursor: histPage.nextCursor,
              firestoreExhausted: !histPage.hasMore,
              viaWindow: true,
              loadedPagesCount: 1,
            };
            storeDerivedFinanceHistoryPage({
              complexId: targetId,
              target: 'movements',
              beforeMs: effectiveTimelineBeforeMs,
              afterMs: timelineAfterMs,
              filterKey: movementFilterKey,
              pageSize,
              timeZone,
              pageIndex: 0,
              reset: true,
              items: firstItems,
              hasMore,
              nextCursor: histPage.nextCursor,
              bufferedTailIds: tail.map((i) => String(i.id)),
              nextBeforeMs: null,
              firestoreExhausted: !histPage.hasMore,
              viaWindow: true,
              expectedEpoch: startMovEpoch,
            });
            setTimelineMovState({
              scopedComplexId: targetId,
              items: firstItems,
              hasMore,
              loading: false,
              loadingMore: false,
              error: null,
            });
            return;
          }
        }

        const page = await fetchFinanceHistoryPage({
          complexId: targetId,
          target: 'movements',
          beforeMs: effectiveTimelineBeforeMs,
          afterMs: timelineAfterMs,
          filterKey: movementFilterKey,
          itemPredicate: movPredicateRef.current,
          cursor: null,
          pageSize,
          timeZone,
          useCache: !forceRefresh,
          forceRefresh,
          freshnessTtlMs,
          signal: controller.signal,
          adapter,
        });

        if (controller.signal.aborted || !isMountedRef.current || movTimelineReqIdRef.current !== reqId) {
          return;
        }
        timelineMovCursorRef.current = page.nextCursor;
        timelineMovCursorStateRef.current = {
          bufferedTail: [],
          nextBeforeMs: null,
          firestoreCursor: page.nextCursor,
          firestoreExhausted: !page.hasMore,
        };
        setTimelineMovState({
          scopedComplexId: targetId,
          items: page.items as FinancialMovementDocument[],
          hasMore: page.hasMore,
          loading: false,
          loadingMore: false,
          error: null,
        });
      } catch (err: any) {
        if (controller.signal.aborted || err?.name === 'AbortError' || !isMountedRef.current || movTimelineReqIdRef.current !== reqId) {
          return;
        }
        setTimelineMovState((prev) => ({
          ...prev,
          scopedComplexId: targetId,
          loading: false,
          loadingMore: false,
          error: toFinanceQueryError(err, {
            operation: 'fetch_history_page',
            collection: 'financial_movements',
            complexId: targetId,
          }),
        }));
      }
    };

    void run();

    return () => {
      controller.abort();
    };
  }, [
    isMovementsTimelineActive,
    targetId,
    windowStartMs,
    windowEndMs,
    effectiveTimelineBeforeMs,
    timelineAfterMs,
    movementFilterKey,
    pageSize,
    timeZone,
    freshnessTtlMs,
    movReloadNonce,
    adapter,
  ]);

  const pendingOpsForEffect = usePendingOperationsForTimeline ? state.pendingOperations : null;
  const pendingLoadingForEffect = usePendingOperationsForTimeline ? loading : false;
  const pendingErrorForEffect = usePendingOperationsForTimeline ? error : null;
  const pendingScopeForEffect = usePendingOperationsForTimeline ? state.scopedComplexId : '';

  // Timeline independiente 2: Operaciones paginadas de a 10 registros (reutiliza ventana y pendingOperations)
  useEffect(() => {
    if (!isOperationsTimelineActive) return;
    const reqId = ++opTimelineReqIdRef.current;

    if (!targetId) {
      timelineOpCursorRef.current = null;
      timelineOpCursorStateRef.current = {
        bufferedTail: [],
        nextBeforeMs: null,
        firestoreCursor: null,
        firestoreExhausted: true,
      };
      setTimelineOpState(createEmptyTimelineSlice('', false));
      return;
    }

    const isExplicitReload = opReloadNonce.count !== lastHandledOpReloadRef.current;
    lastHandledOpReloadRef.current = opReloadNonce.count;
    const forceRefresh = isExplicitReload && opReloadNonce.force;

    // P3: Resolver filtro 'pending' desde state.pendingOperations ya cargado por fetchFinancePendingDebts
    if (usePendingOperationsForTimeline) {
      if (pendingScopeForEffect !== targetId || pendingLoadingForEffect) {
        setTimelineOpState((prev) => ({
          ...prev,
          scopedComplexId: targetId,
          loading: true,
          loadingMore: false,
          error: null,
        }));
        return;
      }
      if (!pendingErrorForEffect && pendingOpsForEffect) {
        const matchingPending = filterAndSortInWindowTimeline<OperationDocument>({
          records: pendingOpsForEffect,
          target: 'operations',
          windowStartMs: Number.NEGATIVE_INFINITY,
          beforeMs: effectiveTimelineBeforeMs,
          afterMs: timelineAfterMs,
          timeZone,
          predicate: opPredicateRef.current,
        });
        const firstItems = matchingPending.slice(0, pageSize);
        const tail = matchingPending.slice(pageSize);
        timelineOpCursorRef.current = null;
        timelineOpCursorStateRef.current = {
          bufferedTail: tail,
          nextBeforeMs: null,
          firestoreCursor: null,
          firestoreExhausted: true,
          viaWindow: false,
          loadedPagesCount: 1,
        };
        setTimelineOpState({
          scopedComplexId: targetId,
          items: firstItems,
          hasMore: tail.length > 0,
          loading: false,
          loadingMore: false,
          error: null,
        });
        return;
      }
    }

    if (!forceRefresh) {
      const cached = getCachedFinanceHistoryQuery({
        complexId: targetId,
        target: 'operations',
        beforeMs: effectiveTimelineBeforeMs,
        afterMs: timelineAfterMs,
        filterKey: operationFilterKey,
        pageSize,
        timeZone,
        freshnessTtlMs,
      });
      if (cached) {
        timelineOpCursorRef.current = cached.nextCursor;
        timelineOpCursorStateRef.current = {
          bufferedTail: (cached.bufferedTail as OperationDocument[] | undefined) ?? [],
          nextBeforeMs: cached.nextBeforeMs ?? null,
          firestoreCursor: cached.nextCursor,
          firestoreExhausted: cached.firestoreExhausted ?? !cached.hasMore,
          viaWindow: Boolean(cached.viaWindow),
          loadedPagesCount: cached.pagesLoaded,
        };
        setTimelineOpState({
          scopedComplexId: targetId,
          items: cached.items as OperationDocument[],
          hasMore: cached.hasMore,
          loading: false,
          loadingMore: false,
          error: null,
        });
        return;
      }
    }

    const controller = new AbortController();
    timelineOpCursorRef.current = null;
    timelineOpCursorStateRef.current = {
      bufferedTail: [],
      nextBeforeMs: null,
      firestoreCursor: null,
      firestoreExhausted: true,
    };
    setTimelineOpState({
      scopedComplexId: targetId,
      items: [],
      hasMore: false,
      loading: true,
      loadingMore: false,
      error: null,
    });

    const expectedWindowKey = `${targetId}::${windowStartMs}::${windowEndMs}::${timeZone}`;
    const canSliceFromWindow = effectiveTimelineBeforeMs <= windowEndMs + 1;
    const startOpEpoch = sharedEntityStore.getCollectionEpoch(targetId, 'operations');

    const run = async () => {
      try {
        if (canSliceFromWindow) {
          let windowData: SharedFinanceWindowPayload | null = null;
          if (windowRunRef.current?.key === expectedWindowKey) {
            windowData = await windowRunRef.current.promise;
          } else if (resolvedWindowSnapshotRef.current?.key === expectedWindowKey) {
            windowData = resolvedWindowSnapshotRef.current;
          }

          if (controller.signal.aborted || !isMountedRef.current || opTimelineReqIdRef.current !== reqId) {
            return;
          }

          if (windowData) {
            const inWindowMatching = filterAndSortInWindowTimeline<OperationDocument>({
              records: windowData.operations,
              target: 'operations',
              windowStartMs,
              beforeMs: effectiveTimelineBeforeMs,
              afterMs: timelineAfterMs,
              timeZone,
              predicate: opPredicateRef.current,
            });
            const canGoBeforeWindow =
              timelineAfterMs === undefined || timelineAfterMs < windowStartMs;

            if (inWindowMatching.length >= pageSize || !canGoBeforeWindow) {
              readTelemetry.recordCacheHit({
                module: 'finance',
                operation: 'finance_timeline_operations_window_slice',
                collection: 'operations',
                complexId: targetId,
                queryShape: 'finance_window_snapshot',
              });
              const firstItems = inWindowMatching.slice(0, pageSize);
              const tail = inWindowMatching.slice(pageSize);
              const hasMore = tail.length > 0 || canGoBeforeWindow;
              timelineOpCursorRef.current = null;
              timelineOpCursorStateRef.current = {
                bufferedTail: tail,
                nextBeforeMs: canGoBeforeWindow ? windowStartMs : null,
                firestoreCursor: null,
                firestoreExhausted: !canGoBeforeWindow,
                viaWindow: true,
                loadedPagesCount: 1,
              };
              storeDerivedFinanceHistoryPage({
                complexId: targetId,
                target: 'operations',
                beforeMs: effectiveTimelineBeforeMs,
                afterMs: timelineAfterMs,
                filterKey: operationFilterKey,
                pageSize,
                timeZone,
                pageIndex: 0,
                reset: true,
                items: firstItems,
                hasMore,
                nextCursor: null,
                bufferedTailIds: tail.map((i) => String(i.id)),
                nextBeforeMs: canGoBeforeWindow ? windowStartMs : null,
                firestoreExhausted: !canGoBeforeWindow,
                viaWindow: true,
                expectedEpoch: startOpEpoch,
              });
              setTimelineOpState({
                scopedComplexId: targetId,
                items: firstItems,
                hasMore,
                loading: false,
                loadingMore: false,
                error: null,
              });
              return;
            }

            const inWindowIds = new Set(inWindowMatching.map((o) => String(o.id)));
            const histPage = await fetchFinanceHistoryPage({
              complexId: targetId,
              target: 'operations',
              beforeMs: windowStartMs,
              afterMs: timelineAfterMs,
              filterKey: operationFilterKey,
              itemPredicate: opPredicateRef.current,
              excludeIds: inWindowIds,
              cursor: null,
              pageSize,
              timeZone,
              useCache: !forceRefresh,
              forceRefresh,
              freshnessTtlMs,
              signal: controller.signal,
              adapter,
            });

            if (controller.signal.aborted || !isMountedRef.current || opTimelineReqIdRef.current !== reqId) {
              return;
            }

            const combined = [...inWindowMatching, ...(histPage.items as OperationDocument[])];
            const firstItems = combined.slice(0, pageSize);
            const tail = combined.slice(pageSize);
            const hasMore = tail.length > 0 || histPage.hasMore;
            timelineOpCursorRef.current = histPage.nextCursor;
            timelineOpCursorStateRef.current = {
              bufferedTail: tail,
              nextBeforeMs: null,
              firestoreCursor: histPage.nextCursor,
              firestoreExhausted: !histPage.hasMore,
              viaWindow: true,
              loadedPagesCount: 1,
            };
            storeDerivedFinanceHistoryPage({
              complexId: targetId,
              target: 'operations',
              beforeMs: effectiveTimelineBeforeMs,
              afterMs: timelineAfterMs,
              filterKey: operationFilterKey,
              pageSize,
              timeZone,
              pageIndex: 0,
              reset: true,
              items: firstItems,
              hasMore,
              nextCursor: histPage.nextCursor,
              bufferedTailIds: tail.map((i) => String(i.id)),
              nextBeforeMs: null,
              firestoreExhausted: !histPage.hasMore,
              viaWindow: true,
              expectedEpoch: startOpEpoch,
            });
            setTimelineOpState({
              scopedComplexId: targetId,
              items: firstItems,
              hasMore,
              loading: false,
              loadingMore: false,
              error: null,
            });
            return;
          }
        }

        const page = await fetchFinanceHistoryPage({
          complexId: targetId,
          target: 'operations',
          beforeMs: effectiveTimelineBeforeMs,
          afterMs: timelineAfterMs,
          filterKey: operationFilterKey,
          itemPredicate: opPredicateRef.current,
          cursor: null,
          pageSize,
          timeZone,
          useCache: !forceRefresh,
          forceRefresh,
          freshnessTtlMs,
          signal: controller.signal,
          adapter,
        });

        if (controller.signal.aborted || !isMountedRef.current || opTimelineReqIdRef.current !== reqId) {
          return;
        }
        timelineOpCursorRef.current = page.nextCursor;
        timelineOpCursorStateRef.current = {
          bufferedTail: [],
          nextBeforeMs: null,
          firestoreCursor: page.nextCursor,
          firestoreExhausted: !page.hasMore,
        };
        setTimelineOpState({
          scopedComplexId: targetId,
          items: page.items as OperationDocument[],
          hasMore: page.hasMore,
          loading: false,
          loadingMore: false,
          error: null,
        });
      } catch (err: any) {
        if (controller.signal.aborted || err?.name === 'AbortError' || !isMountedRef.current || opTimelineReqIdRef.current !== reqId) {
          return;
        }
        setTimelineOpState((prev) => ({
          ...prev,
          scopedComplexId: targetId,
          loading: false,
          loadingMore: false,
          error: toFinanceQueryError(err, {
            operation: 'fetch_history_page',
            collection: 'operations',
            complexId: targetId,
          }),
        }));
      }
    };

    void run();

    return () => {
      controller.abort();
    };
  }, [
    isOperationsTimelineActive,
    usePendingOperationsForTimeline,
    pendingOpsForEffect,
    pendingLoadingForEffect,
    pendingErrorForEffect,
    pendingScopeForEffect,
    targetId,
    windowStartMs,
    windowEndMs,
    effectiveTimelineBeforeMs,
    timelineAfterMs,
    operationFilterKey,
    pageSize,
    timeZone,
    freshnessTtlMs,
    opReloadNonce,
    adapter,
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

  const loadMoreTimeline = useCallback(
    async (target: 'movements' | 'operations') => {
      if (!targetId || !enableTimelinePagination) return;

      if (target === 'movements') {
        const cursorState = timelineMovCursorStateRef.current;
        const cursor = cursorState.firestoreCursor ?? timelineMovCursorRef.current;
        const canFetchMore =
          timelineMovState.hasMore || cursorState.bufferedTail.length > 0 || !cursorState.firestoreExhausted || Boolean(cursor);
        if (!canFetchMore) return;
        if (timelineMovState.loading || timelineMovState.loadingMore) return;

        if (cursorState.bufferedTail.length >= pageSize) {
          const nextBatch = cursorState.bufferedTail.slice(0, pageSize);
          const remainingTail = cursorState.bufferedTail.slice(pageSize);
          cursorState.bufferedTail = remainingTail;
          const nextHasMore = remainingTail.length > 0 || !cursorState.firestoreExhausted;
          if (cursorState.viaWindow) {
            const pageIndex =
              cursorState.loadedPagesCount ?? Math.max(1, Math.ceil(timelineMovState.items.length / pageSize));
            cursorState.loadedPagesCount = pageIndex + 1;
            storeDerivedFinanceHistoryPage({
              complexId: targetId,
              target: 'movements',
              beforeMs: effectiveTimelineBeforeMs,
              afterMs: timelineAfterMs,
              filterKey: movementFilterKey,
              pageSize,
              timeZone,
              pageIndex,
              reset: false,
              items: nextBatch,
              hasMore: nextHasMore,
              nextCursor: cursorState.firestoreCursor,
              bufferedTailIds: remainingTail.map((i) => String(i.id)),
              nextBeforeMs: cursorState.nextBeforeMs,
              firestoreExhausted: cursorState.firestoreExhausted,
              viaWindow: true,
            });
          }
          setTimelineMovState((prev) =>
            prev.scopedComplexId === targetId
              ? {
                  ...prev,
                  items: mergeUniqueById(prev.items, nextBatch),
                  hasMore: nextHasMore,
                  loadingMore: false,
                  error: null,
                }
              : prev
          );
          return;
        }

        const reqId = ++movTimelineReqIdRef.current;
        const startMovEpoch = sharedEntityStore.getCollectionEpoch(targetId, 'financial_movements');
        const wasViaWindow = Boolean(cursorState.viaWindow);
        const nextPageIndex =
          cursorState.loadedPagesCount ?? Math.max(1, Math.ceil(timelineMovState.items.length / pageSize));
        setTimelineMovState((prev) => ({ ...prev, loadingMore: true, error: null }));

        try {
          const collected: FinancialMovementDocument[] = [...cursorState.bufferedTail];
          let workingCursor = cursorState.firestoreCursor ?? timelineMovCursorRef.current;
          let workingBeforeMs = cursorState.nextBeforeMs ?? effectiveTimelineBeforeMs;
          let workingExhausted = cursorState.firestoreExhausted && !workingCursor && cursorState.nextBeforeMs === null;
          const excludeIds = new Set([
            ...timelineMovState.items.map((m) => String(m.id)),
            ...collected.map((m) => String(m.id)),
          ]);

          while (collected.length < pageSize && !workingExhausted) {
            const page = await fetchFinanceHistoryPage({
              complexId: targetId,
              target: 'movements',
              beforeMs: workingCursor ? workingCursor.beforeMs : workingBeforeMs,
              afterMs: workingCursor ? workingCursor.afterMs : timelineAfterMs,
              filterKey: movementFilterKey,
              itemPredicate: movPredicateRef.current,
              cursor: workingCursor,
              pageSize,
              timeZone,
              excludeIds,
              adapter,
            });
            if (!isMountedRef.current || movTimelineReqIdRef.current !== reqId) return;
            for (const item of page.items as FinancialMovementDocument[]) {
              const id = String(item.id);
              if (!excludeIds.has(id)) {
                excludeIds.add(id);
                collected.push(item);
              }
            }
            workingCursor = page.nextCursor;
            workingExhausted = !page.hasMore;
          }

          const nextBatch = collected.slice(0, pageSize);
          const nextTail = collected.slice(pageSize);
          const nextHasMore = nextTail.length > 0 || !workingExhausted;
          timelineMovCursorRef.current = workingCursor;
          timelineMovCursorStateRef.current = {
            bufferedTail: nextTail,
            nextBeforeMs: null,
            firestoreCursor: workingCursor,
            firestoreExhausted: workingExhausted,
            viaWindow: wasViaWindow,
            loadedPagesCount: nextPageIndex + 1,
          };
          if (wasViaWindow) {
            storeDerivedFinanceHistoryPage({
              complexId: targetId,
              target: 'movements',
              beforeMs: effectiveTimelineBeforeMs,
              afterMs: timelineAfterMs,
              filterKey: movementFilterKey,
              pageSize,
              timeZone,
              pageIndex: nextPageIndex,
              reset: false,
              items: nextBatch,
              hasMore: nextHasMore,
              nextCursor: workingCursor,
              bufferedTailIds: nextTail.map((i) => String(i.id)),
              nextBeforeMs: null,
              firestoreExhausted: workingExhausted,
              viaWindow: true,
              expectedEpoch: startMovEpoch,
            });
          }
          setTimelineMovState((prev) =>
            prev.scopedComplexId === targetId
              ? {
                  ...prev,
                  items: mergeUniqueById(prev.items, nextBatch),
                  hasMore: nextHasMore,
                  loadingMore: false,
                  error: null,
                }
              : prev
          );
        } catch (err) {
          if (!isMountedRef.current || movTimelineReqIdRef.current !== reqId) return;
          setTimelineMovState((prev) => ({
            ...prev,
            loadingMore: false,
            error: toFinanceQueryError(err, {
              operation: 'fetch_history_page',
              collection: 'financial_movements',
              complexId: targetId,
            }),
          }));
        }
        return;
      }

      const cursorState = timelineOpCursorStateRef.current;
      const cursor = cursorState.firestoreCursor ?? timelineOpCursorRef.current;
      const canFetchMore =
        timelineOpState.hasMore || cursorState.bufferedTail.length > 0 || !cursorState.firestoreExhausted || Boolean(cursor);
      if (!canFetchMore) return;
      if (timelineOpState.loading || timelineOpState.loadingMore) return;

      if (cursorState.bufferedTail.length >= pageSize) {
        const nextBatch = cursorState.bufferedTail.slice(0, pageSize);
        const remainingTail = cursorState.bufferedTail.slice(pageSize);
        cursorState.bufferedTail = remainingTail;
        const nextHasMore = remainingTail.length > 0 || !cursorState.firestoreExhausted;
        if (cursorState.viaWindow) {
          const pageIndex =
            cursorState.loadedPagesCount ?? Math.max(1, Math.ceil(timelineOpState.items.length / pageSize));
          cursorState.loadedPagesCount = pageIndex + 1;
          storeDerivedFinanceHistoryPage({
            complexId: targetId,
            target: 'operations',
            beforeMs: effectiveTimelineBeforeMs,
            afterMs: timelineAfterMs,
            filterKey: operationFilterKey,
            pageSize,
            timeZone,
            pageIndex,
            reset: false,
            items: nextBatch,
            hasMore: nextHasMore,
            nextCursor: cursorState.firestoreCursor,
            bufferedTailIds: remainingTail.map((i) => String(i.id)),
            nextBeforeMs: cursorState.nextBeforeMs,
            firestoreExhausted: cursorState.firestoreExhausted,
            viaWindow: true,
          });
        }
        setTimelineOpState((prev) =>
          prev.scopedComplexId === targetId
            ? {
                ...prev,
                items: mergeUniqueById(prev.items, nextBatch),
                hasMore: nextHasMore,
                loadingMore: false,
                error: null,
              }
            : prev
        );
        return;
      }

      const reqId = ++opTimelineReqIdRef.current;
      const startOpEpoch = sharedEntityStore.getCollectionEpoch(targetId, 'operations');
      const wasViaWindow = Boolean(cursorState.viaWindow);
      const nextPageIndex =
        cursorState.loadedPagesCount ?? Math.max(1, Math.ceil(timelineOpState.items.length / pageSize));
      setTimelineOpState((prev) => ({ ...prev, loadingMore: true, error: null }));

      try {
        const collected: OperationDocument[] = [...cursorState.bufferedTail];
        let workingCursor = cursorState.firestoreCursor ?? timelineOpCursorRef.current;
        let workingBeforeMs = cursorState.nextBeforeMs ?? effectiveTimelineBeforeMs;
        let workingExhausted = cursorState.firestoreExhausted && !workingCursor && cursorState.nextBeforeMs === null;
        const excludeIds = new Set([
          ...timelineOpState.items.map((o) => String(o.id)),
          ...collected.map((o) => String(o.id)),
        ]);

        while (collected.length < pageSize && !workingExhausted) {
          const page = await fetchFinanceHistoryPage({
            complexId: targetId,
            target: 'operations',
            beforeMs: workingCursor ? workingCursor.beforeMs : workingBeforeMs,
            afterMs: workingCursor ? workingCursor.afterMs : timelineAfterMs,
            filterKey: operationFilterKey,
            itemPredicate: opPredicateRef.current,
            cursor: workingCursor,
            pageSize,
            timeZone,
            excludeIds,
            adapter,
          });
          if (!isMountedRef.current || opTimelineReqIdRef.current !== reqId) return;
          for (const item of page.items as OperationDocument[]) {
            const id = String(item.id);
            if (!excludeIds.has(id)) {
              excludeIds.add(id);
              collected.push(item);
            }
          }
          workingCursor = page.nextCursor;
          workingExhausted = !page.hasMore;
        }

        const nextBatch = collected.slice(0, pageSize);
        const nextTail = collected.slice(pageSize);
        const nextHasMore = nextTail.length > 0 || !workingExhausted;
        timelineOpCursorRef.current = workingCursor;
        timelineOpCursorStateRef.current = {
          bufferedTail: nextTail,
          nextBeforeMs: null,
          firestoreCursor: workingCursor,
          firestoreExhausted: workingExhausted,
          viaWindow: wasViaWindow,
          loadedPagesCount: nextPageIndex + 1,
        };
        if (wasViaWindow) {
          storeDerivedFinanceHistoryPage({
            complexId: targetId,
            target: 'operations',
            beforeMs: effectiveTimelineBeforeMs,
            afterMs: timelineAfterMs,
            filterKey: operationFilterKey,
            pageSize,
            timeZone,
            pageIndex: nextPageIndex,
            reset: false,
            items: nextBatch,
            hasMore: nextHasMore,
            nextCursor: workingCursor,
            bufferedTailIds: nextTail.map((i) => String(i.id)),
            nextBeforeMs: null,
            firestoreExhausted: workingExhausted,
            viaWindow: true,
            expectedEpoch: startOpEpoch,
          });
        }
        setTimelineOpState((prev) =>
          prev.scopedComplexId === targetId
            ? {
                ...prev,
                items: mergeUniqueById(prev.items, nextBatch),
                hasMore: nextHasMore,
                loadingMore: false,
                error: null,
              }
            : prev
        );
      } catch (err) {
        if (!isMountedRef.current || opTimelineReqIdRef.current !== reqId) return;
        setTimelineOpState((prev) => ({
          ...prev,
          loadingMore: false,
          error: toFinanceQueryError(err, {
            operation: 'fetch_history_page',
            collection: 'operations',
            complexId: targetId,
          }),
        }));
      }
    },
    [
      targetId,
      enableTimelinePagination,
      timelineMovState.hasMore,
      timelineMovState.loading,
      timelineMovState.loadingMore,
      timelineMovState.items,
      timelineOpState.hasMore,
      timelineOpState.loading,
      timelineOpState.loadingMore,
      timelineOpState.items,
      effectiveTimelineBeforeMs,
      timelineAfterMs,
      movementFilterKey,
      operationFilterKey,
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

      setTimelineMovState((prev) => ({
        ...prev,
        items: removeDeletedFromList(prev.items, shouldDropMov),
      }));

      setTimelineOpState((prev) => ({
        ...prev,
        items: removeDeletedFromList(prev.items, shouldDropOp),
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

      const existing =
        operations.find(
          (o) =>
            o.id === cleanId ||
            o.ticketCode === cleanId ||
            o.legacySaleId === cleanId ||
            (o.bookingId && `${o.bookingId}-booking` === cleanId)
        ) ||
        timelineOpState.items.find(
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
    [targetId, operations, timelineOpState.items, adapter]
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
    timelineMovements:
      enableTimelinePagination && timelineMovState.scopedComplexId === targetId
        ? timelineMovState.items
        : [],
    timelineOperations:
      enableTimelinePagination && timelineOpState.scopedComplexId === targetId
        ? timelineOpState.items
        : [],
    loading,
    loadingMore,
    error,
    hasMoreMovements: state.hasMoreMovements,
    hasMoreOperations: state.hasMoreOperations,
    hasMoreTimelineMovements:
      enableTimelinePagination && timelineMovState.scopedComplexId === targetId
        ? timelineMovState.hasMore
        : false,
    hasMoreTimelineOperations:
      enableTimelinePagination && timelineOpState.scopedComplexId === targetId
        ? timelineOpState.hasMore
        : false,
    loadingTimelineMovements:
      enableTimelinePagination && timelineMovState.scopedComplexId === targetId
        ? timelineMovState.loading
        : false,
    loadingTimelineOperations:
      enableTimelinePagination && timelineOpState.scopedComplexId === targetId
        ? timelineOpState.loading
        : false,
    loadingMoreTimelineMovements:
      enableTimelinePagination && timelineMovState.scopedComplexId === targetId
        ? timelineMovState.loadingMore
        : false,
    loadingMoreTimelineOperations:
      enableTimelinePagination && timelineOpState.scopedComplexId === targetId
        ? timelineOpState.loadingMore
        : false,
    timelineMovementsError:
      enableTimelinePagination && timelineMovState.scopedComplexId === targetId
        ? timelineMovState.error
        : null,
    timelineOperationsError:
      enableTimelinePagination && timelineOpState.scopedComplexId === targetId
        ? timelineOpState.error
        : null,
    coverageContext,
    lastUpdatedAtMs: state.lastUpdatedAtMs,
    loadMore,
    loadMoreTimeline,
    retry,
    retryTimeline,
    refresh,
    purgeLocalRecord,
    resolveOperationById,
    resolveMovementsForOperation,
    resolveBookingById,
    resolveTransactionById,
  };
}
