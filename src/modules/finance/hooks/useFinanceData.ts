import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useFirebase } from '../../../components/FirebaseContext';
import type { BookingQueryAdapter } from '../../../lib/bookings';
import type { FinanceQueryAdapter, FinanceRawRecord } from '../../../lib/financeQueries';
import { resolveClientName, resolveClientPhone } from '../../../lib/firestoreSync';
import { getFinanceNavState, setFinanceNavState } from '../../../shared/data';
import { formatTimeInTimeZone, resolveTemporalTimeZone } from '../../../shared/temporal';
import type { Court, OperationDocument } from '../../../types';
import { unifyMovements } from '../domain/movements';
import { unifyOperations } from '../domain/operations';
import { getPeriodRange } from '../domain/period';
import {
  buildFinanceViewSnapshot,
  isBookingOperation,
  isExpenseOperation
} from '../domain/summary';
import {
  formatMovementCategoryLabel,
  formatMovementPaymentLabel,
  formatTimelineGroupDate,
  resolveFinanceRowDisplay,
  type FinanceRowDisplay
} from '../formatters/financeDisplayFormatters';
import type { FinancePeriod, UnifiedOperationRecord } from '../types/finance.types';
import {
  DEFAULT_FINANCE_TIMELINE_PAGE_SIZE,
  findAssociatedMovementsForOperation,
  useFinanceQueries
} from './useFinanceQueries';
import { useFinanceSubscriptions } from './useFinanceSubscriptions';

export { findAssociatedMovementsForOperation };

export type FinanceSectionTab = 'movements' | 'operations';
export type MovementFilterValue = 'all' | 'reservas' | 'mostrador' | 'income' | 'expense';
export type OperationFilterValue = 'all' | 'pending' | 'mostrador' | 'reservas' | 'income' | 'expense';

export interface FinanceTimelineItem {
  id: string;
  date: Date | null;
  kind: FinanceRowDisplay['kind'];
  title: string;
  subtitle: string;
  amount: number;
  amountPending: number;
  totalCollected?: number;
  flow: 'income' | 'expense';
  isExpense: boolean;
  isCancelled: boolean;
  time: string;
  operationId?: string | null;
  originalDoc?: OperationDocument;
}

export interface FinanceTimelineGroup {
  key: string;
  label: string;
  items: FinanceTimelineItem[];
}

export interface UseFinanceDataParams {
  complexId?: string;
  bookings?: any[];
  courts?: Court[];
  users?: any[];
  financePeriod?: FinancePeriod;
  includeExpenseCatalog?: boolean;
  adapter?: FinanceQueryAdapter;
  bookingAdapter?: BookingQueryAdapter;
  isOwnerOverride?: boolean;
  skipVenueProfileSubscription?: boolean;
  nowMsOverride?: number;
  searchDebounceMs?: number;
}

export function buildPendingSettleTargetFromOperation(
  op: OperationDocument,
  player?: { id?: string; name?: string; phone?: string }
) {
  return {
    id: op.id,
    ticketCode: op.ticketCode,
    clientName: player?.name || op.userName,
    userName: player?.name || op.userName,
    userPhone: player?.phone || op.userPhone,
    clientPhone: player?.phone || op.clientPhone,
    concept: op.notes || (op.operationType === 'court_booking' ? 'Alquiler Cancha' : 'Operación comercial'),
    contractualAmount: op.contractualAmount,
    amountPending: op.amountPending,
    totalCollected: op.totalCollected,
    isLegacy: (op as any).isLegacy,
    userId: player?.id || op.userId,
    bookingId: op.bookingId,
    originalDoc: op,
    ...(player !== undefined ? { targetPlayer: player } : {})
  };
}

export function matchesFinanceMovementFilter(
  m: {
    date: Date | null;
    flow: 'income' | 'expense';
    category: string;
    bookingId?: string | number;
    operationId?: string | null;
    ticketCode?: string;
    responsibleName?: string;
    notes?: string;
    paymentMethod?: string;
    paymentMethodLabel?: string;
  },
  params: {
    movementFilter: MovementFilterValue;
    searchQuery: string;
    isOwner: boolean;
    currentRange: { start: Date; end: Date };
  }
): boolean {
  const { movementFilter, searchQuery, isOwner, currentRange } = params;

  // Si no es propietario (Encargado o Staff), filtrar estrictamente por la fecha de Hoy
  if (!isOwner) {
    if (!m.date) return false;
    const t = m.date.getTime();
    if (t < currentRange.start.getTime() || t > currentRange.end.getTime()) {
      return false;
    }
  }

  const isExpense = m.flow === 'expense';
  const lowerCat = (m.category || '').toLowerCase();
  const isReserva =
    Boolean(m.bookingId) ||
    Boolean(m.operationId && m.operationId.endsWith('-booking')) ||
    (!isExpense &&
      (lowerCat.includes('reserva') ||
        lowerCat.includes('cancha') ||
        lowerCat.includes('alquiler')));
  const isMostrador = !isReserva && !isExpense;

  if (movementFilter === 'reservas' && !isReserva) return false;
  if (movementFilter === 'mostrador' && !isMostrador) return false;
  if (movementFilter === 'income' && m.flow !== 'income') return false;
  if (movementFilter === 'expense' && m.flow !== 'expense') return false;

  if (searchQuery.trim()) {
    const q = searchQuery.toLowerCase().trim();
    const matchTicket = m.ticketCode?.toLowerCase().includes(q);
    const matchName = m.responsibleName?.toLowerCase().includes(q);
    const matchCat = m.category?.toLowerCase().includes(q);
    const matchNotes = m.notes?.toLowerCase().includes(q);
    const matchMethod = m.paymentMethodLabel?.toLowerCase().includes(q) || m.paymentMethod?.toLowerCase().includes(q);
    if (!matchTicket && !matchName && !matchCat && !matchNotes && !matchMethod) {
      return false;
    }
  }
  return true;
}

export function matchesFinanceOperationFilter(
  op: UnifiedOperationRecord,
  params: {
    operationFilter: OperationFilterValue;
    searchQuery: string;
    isOwner: boolean;
    currentRange: { start: Date; end: Date };
  }
): boolean {
  const { operationFilter, searchQuery, isOwner, currentRange } = params;

  // Si no es propietario (Encargado o Staff), filtrar estrictamente por la fecha de Hoy
  if (!isOwner) {
    if (!op.date) return false;
    const opTime = op.date.getTime();
    if (opTime < currentRange.start.getTime() || opTime > currentRange.end.getTime()) {
      return false;
    }
  }

  const isExpense = isExpenseOperation(op);
  const isReserva =
    !isExpense &&
    (isBookingOperation(op) ||
      op.concept.toLowerCase().includes('alquiler') ||
      op.concept.toLowerCase().includes('cancha'));
  const isMostrador = !isReserva && !isExpense;

  if (operationFilter === 'pending' && !(op.amountPending > 0)) return false;
  if (operationFilter === 'mostrador' && !isMostrador) return false;
  if (operationFilter === 'reservas' && !isReserva) return false;
  if (operationFilter === 'income' && isExpense) return false;
  if (operationFilter === 'expense' && !isExpense) return false;

  if (searchQuery.trim()) {
    const q = searchQuery.toLowerCase().trim();
    const matchTicket = op.ticketCode?.toLowerCase().includes(q);
    const matchName = op.clientName?.toLowerCase().includes(q);
    const matchConcept = op.concept?.toLowerCase().includes(q);
    const matchPhone = op.originalDoc?.clientPhone?.toLowerCase().includes(q);
    const matchNotes = op.originalDoc?.notes?.toLowerCase().includes(q);
    if (!matchTicket && !matchName && !matchConcept && !matchPhone && !matchNotes) {
      return false;
    }
  }
  return true;
}

export function useFinanceData({
  complexId = '',
  bookings: parentBookings,
  courts: parentCourts,
  users: parentUsers,
  financePeriod = 'today',
  includeExpenseCatalog = false,
  adapter,
  bookingAdapter,
  isOwnerOverride,
  skipVenueProfileSubscription = false,
  nowMsOverride,
  searchDebounceMs = 250,
}: UseFinanceDataParams) {
  const { isOwner: firebaseIsOwner } = useFirebase();
  const isOwner = typeof isOwnerOverride === 'boolean' ? isOwnerOverride : firebaseIsOwner;
  const targetId = String(complexId || '').trim();
  const targetIds = useMemo(() => (targetId ? [targetId] : []), [targetId]);

  const {
    courts,
    users: subscribedUsers,
    venueProfile,
    expenseCategories,
    expenseItems
  } = useFinanceSubscriptions(targetId, {
    includeExpenseCatalog,
    skipCourtsSubscription: Array.isArray(parentCourts),
    skipUsersSubscription: Array.isArray(parentUsers) && parentUsers.length > 0,
    skipVenueProfileSubscription,
  });

  const users = useMemo(() => {
    if (Array.isArray(parentUsers) && parentUsers.length > 0) return parentUsers;
    return subscribedUsers;
  }, [parentUsers, subscribedUsers]);

  const complexTimeZone = useMemo(
    () => resolveTemporalTimeZone(venueProfile),
    [venueProfile]
  );

  // Estado persistente de navegación/filtros por complexId (restaurado al volver a Finanzas)
  const [activeSection, setActiveSectionState] = useState<FinanceSectionTab>(
    () => getFinanceNavState(targetId).activeSection
  );
  const [movementFilter, setMovementFilterState] = useState<MovementFilterValue>(
    () => getFinanceNavState(targetId).movementFilter
  );
  const [operationFilter, setOperationFilterState] = useState<OperationFilterValue>(
    () => getFinanceNavState(targetId).operationFilter
  );
  const [searchQuery, setSearchQueryState] = useState<string>(
    () => getFinanceNavState(targetId).searchQuery
  );
  const [debouncedSearchQuery, setDebouncedSearchQuery] = useState<string>(
    () => getFinanceNavState(targetId).searchQuery
  );
  const prevTargetIdRef = useRef<string>(targetId);

  useEffect(() => {
    if (prevTargetIdRef.current !== targetId) {
      prevTargetIdRef.current = targetId;
      const saved = getFinanceNavState(targetId);
      setActiveSectionState(saved.activeSection);
      setMovementFilterState(saved.movementFilter);
      setOperationFilterState(saved.operationFilter);
      setSearchQueryState(saved.searchQuery);
      setDebouncedSearchQuery(saved.searchQuery);
    }
  }, [targetId]);

  useEffect(() => {
    if (searchQuery === debouncedSearchQuery) return;
    const delay = Math.max(0, searchDebounceMs);
    if (delay === 0) {
      setDebouncedSearchQuery(searchQuery);
      return;
    }
    const timer = setTimeout(() => {
      setDebouncedSearchQuery(searchQuery);
    }, delay);
    return () => clearTimeout(timer);
  }, [searchQuery, debouncedSearchQuery, searchDebounceMs]);

  const setActiveSection = useCallback(
    (next: FinanceSectionTab) => {
      setActiveSectionState(next);
      setFinanceNavState(targetId, { activeSection: next });
    },
    [targetId]
  );

  const setMovementFilter = useCallback(
    (next: MovementFilterValue) => {
      setMovementFilterState(next);
      setFinanceNavState(targetId, { movementFilter: next });
    },
    [targetId]
  );

  const setOperationFilter = useCallback(
    (next: OperationFilterValue) => {
      setOperationFilterState(next);
      setFinanceNavState(targetId, { operationFilter: next });
    },
    [targetId]
  );

  const setSearchQuery = useCallback(
    (next: string) => {
      setSearchQueryState(next);
      setFinanceNavState(targetId, { searchQuery: next });
    },
    [targetId]
  );

  // -------------------------------------------------------------------------
  // Ventana temporal del período seleccionado + período comparable anterior
  // -------------------------------------------------------------------------
  const effectiveFinancePeriod: FinancePeriod = !isOwner ? 'today' : financePeriod;

  // Fijar instante de referencia solo cuando cambia el período o la sede (evita ticks que cambian `beforeMs`)
  const periodAnchorMsRef = useRef<number>(nowMsOverride ?? Date.now());
  const periodRange = useMemo(() => {
    periodAnchorMsRef.current = nowMsOverride ?? Date.now();
    return getPeriodRange(effectiveFinancePeriod, new Date(periodAnchorMsRef.current), complexTimeZone);
  }, [effectiveFinancePeriod, complexTimeZone, targetId, nowMsOverride]);

  const { current: currentRange, previous: previousRange } = periodRange;

  const debouncedTrimmedSearch = debouncedSearchQuery.trim().toLowerCase();
  const movementFilterKey = `${isOwner ? 'owner' : 'staff'}::${movementFilter}::${debouncedTrimmedSearch}`;
  const operationFilterKey = `${isOwner ? 'owner' : 'staff'}::${operationFilter}::${debouncedTrimmedSearch}`;

  // Refs estables para evaluar predicados de filtro durante stepping de paginación en Firestore
  const usersRef = useRef(users);
  usersRef.current = users;
  const bookingsLookupRef = useRef<any[]>([]);

  const movementPredicate = useMemo(() => {
    if (movementFilter === 'all' && !debouncedTrimmedSearch) {
      return undefined;
    }
    return (rawDoc: FinanceRawRecord): boolean => {
      const unified = unifyMovements({
        targetId,
        targetIds,
        financialMovements: [rawDoc],
        operations: [],
        legacyTransactions: [],
        bookings: bookingsLookupRef.current,
        temporalContext: complexTimeZone,
        clientResolver: {
          resolveName: (doc, linkedDoc) => resolveClientName(doc, usersRef.current, linkedDoc)
        }
      });
      if (unified.length === 0) return false;
      const m = unified[0];
      const formatted = {
        ...m,
        category: formatMovementCategoryLabel(m.category),
        paymentMethodLabel: formatMovementPaymentLabel(m.paymentMethod, m.paymentLines),
      };
      return matchesFinanceMovementFilter(formatted, {
        movementFilter,
        searchQuery: debouncedSearchQuery,
        isOwner,
        currentRange,
      });
    };
  }, [targetId, targetIds, complexTimeZone, movementFilter, debouncedSearchQuery, debouncedTrimmedSearch, isOwner, currentRange]);

  const operationPredicate = useMemo(() => {
    if (operationFilter === 'all' && !debouncedTrimmedSearch) {
      return undefined;
    }
    return (rawDoc: FinanceRawRecord): boolean => {
      const unified = unifyOperations({
        targetId,
        targetIds,
        operations: [rawDoc],
        bookings: bookingsLookupRef.current,
        legacyTransactions: [],
        temporalContext: complexTimeZone,
        clientResolver: {
          resolveName: (doc, linkedDoc) => resolveClientName(doc, usersRef.current, linkedDoc),
          resolvePhone: (doc, linkedDoc) => resolveClientPhone(doc, usersRef.current, linkedDoc),
        }
      });
      if (unified.length === 0) return false;
      return matchesFinanceOperationFilter(unified[0], {
        operationFilter,
        searchQuery: debouncedSearchQuery,
        isOwner,
        currentRange,
      });
    };
  }, [targetId, targetIds, complexTimeZone, operationFilter, debouncedSearchQuery, debouncedTrimmedSearch, isOwner, currentRange]);

  const timelineBeforeMs = currentRange.end.getTime() + 1;
  const timelineAfterMs = !isOwner ? currentRange.start.getTime() : undefined;

  // -------------------------------------------------------------------------
  // Consultas acotadas (KPIs completos) + Timeline paginado de a 10 por cursor
  // -------------------------------------------------------------------------
  const {
    operations,
    financialMovements,
    legacyTransactions,
    bookings: rawBookings,
    timelineMovements,
    timelineOperations,
    loading,
    error: financeError,
    hasMoreMovements,
    hasMoreOperations,
    hasMoreTimelineMovements,
    hasMoreTimelineOperations,
    loadingTimelineMovements,
    loadingTimelineOperations,
    loadingMoreTimelineMovements,
    loadingMoreTimelineOperations,
    timelineMovementsError,
    timelineOperationsError,
    coverageContext,
    loadMore,
    loadMoreTimeline,
    retry,
    retryTimeline,
    refresh,
    purgeLocalRecord,
    resolveOperationById,
    resolveMovementsForOperation,
    resolveBookingById,
    resolveTransactionById
  } = useFinanceQueries({
    complexId: targetId,
    windowStartMs: previousRange.start.getTime(),
    windowEndMs: currentRange.end.getTime(),
    timeZone: complexTimeZone,
    isOwner,
    pageSize: DEFAULT_FINANCE_TIMELINE_PAGE_SIZE,
    adapter,
    bookingAdapter,
    enableTimelinePagination: true,
    timelineBeforeMs,
    timelineAfterMs,
    movementFilterKey,
    operationFilterKey,
    movementPredicate,
    operationPredicate,
    activeTimelineSection: activeSection,
    usePendingOperationsForTimeline: operationFilter === 'pending',
  });

  const effectiveCourts = useMemo(() => {
    if (Array.isArray(parentCourts) && parentCourts.length > 0) return parentCourts;
    return courts;
  }, [parentCourts, courts]);

  // Combinación unificada de reservas (parentBookings es opcional para compatibilidad externa)
  const effectiveBookings = useMemo(() => {
    const map = new Map<string, any>();
    if (Array.isArray(parentBookings)) {
      parentBookings.forEach((b) => {
        if (b && b.id) map.set(String(b.id), b);
      });
    }
    rawBookings.forEach((b) => {
      if (b && b.id) map.set(String(b.id), b);
    });
    return Array.from(map.values());
  }, [parentBookings, rawBookings]);
  bookingsLookupRef.current = effectiveBookings;

  // Map lookups para resolución rápida e íntegra de entidades cruzadas
  const operationsMap = useMemo(() => {
    const map = new Map<string, OperationDocument>();
    const addOp = (op: OperationDocument) => {
      if (!op) return;
      if (op.id) map.set(String(op.id), op);
      if (op.ticketCode) map.set(String(op.ticketCode), op);
      if (op.bookingId) {
        map.set(String(op.bookingId), op);
        map.set(`${op.bookingId}-booking`, op);
      }
      if (op.legacySaleId) map.set(String(op.legacySaleId), op);
    };
    operations.forEach(addOp);
    timelineOperations.forEach(addOp);
    return map;
  }, [operations, timelineOperations]);

  const bookingsMap = useMemo(() => {
    const map = new Map<string, any>();
    effectiveBookings.forEach((b) => {
      if (b.id) {
        map.set(String(b.id), b);
        map.set(`${b.id}-booking`, b);
      }
    });
    return map;
  }, [effectiveBookings]);

  // 1. FUENTE ÍNTEGRA PARA KPIs (TARJETA 1): calcula métricas del período completo (nunca limitadas a 10)
  const unifiedMovements = useMemo(() => {
    return unifyMovements({
      targetId,
      targetIds,
      financialMovements,
      operations,
      legacyTransactions,
      bookings: effectiveBookings,
      temporalContext: complexTimeZone,
      coverageContext,
      clientResolver: {
        resolveName: (doc, linkedDoc) => resolveClientName(doc, users, linkedDoc)
      }
    });
  }, [targetId, targetIds, financialMovements, operations, legacyTransactions, effectiveBookings, complexTimeZone, coverageContext, users]);

  const combinedMovements = useMemo(() => {
    return unifiedMovements.map((m) => {
      const origOpType =
        m.originalDoc && 'operationType' in m.originalDoc ? m.originalDoc.operationType : undefined;
      return {
        ...m,
        rawCategory: m.category,
        category: formatMovementCategoryLabel(m.category, origOpType ? String(origOpType) : undefined),
        paymentMethodLabel: formatMovementPaymentLabel(m.paymentMethod, m.paymentLines)
      };
    });
  }, [unifiedMovements]);

  const combinedOperations = useMemo(() => {
    return unifyOperations({
      targetId,
      targetIds,
      operations,
      bookings: effectiveBookings,
      legacyTransactions,
      temporalContext: complexTimeZone,
      clientResolver: {
        resolveName: (doc, linkedDoc) => resolveClientName(doc, users, linkedDoc),
        resolvePhone: (doc, linkedDoc) => resolveClientPhone(doc, users, linkedDoc)
      }
    });
  }, [targetId, targetIds, operations, effectiveBookings, legacyTransactions, complexTimeZone, users]);

  const findOperationByMovementOpId = useCallback(
    (opId?: string | null): OperationDocument | null => {
      if (!opId) return null;
      const foundInCombined = combinedOperations.find((o) => o.id === opId)?.originalDoc;
      if (foundInCombined) return foundInCombined;
      const foundInTimeline = timelineOperations.find((o) => o.id === opId);
      if (foundInTimeline) return foundInTimeline;
      const foundInDirect = operations.find((o) => o.id === opId);
      return foundInDirect || null;
    },
    [combinedOperations, timelineOperations, operations]
  );

  // Snapshot contable acotado estrictamente al rango completo del período seleccionado (100% fidelidad)
  const financeSnapshot = useMemo(() => {
    return buildFinanceViewSnapshot({
      targetIds,
      operations: combinedOperations,
      movements: unifiedMovements,
      rawFinancialMovements: financialMovements,
      range: periodRange
    });
  }, [targetIds, combinedOperations, unifiedMovements, financialMovements, periodRange]);

  // -------------------------------------------------------------------------
  // 2. FUENTE PAGINADA DE TARJETA 2 (bloques reales de 10 vía cursor Firestore)
  // -------------------------------------------------------------------------
  const timelineUnifiedMovements = useMemo(() => {
    if (timelineMovements.length === 0) {
      // Fallback solo cuando no hay documentos en `/financial_movements` (sedes puramente legacy)
      if (!loadingTimelineMovements && !hasMoreTimelineMovements && combinedMovements.length > 0) {
        return combinedMovements
          .filter((m) =>
            matchesFinanceMovementFilter(m, {
              movementFilter,
              searchQuery,
              isOwner,
              currentRange
            })
          )
          .slice(0, DEFAULT_FINANCE_TIMELINE_PAGE_SIZE);
      }
      return [];
    }

    const linkedOpsMap = new Map<string, OperationDocument>();
    const linkedBookingsMap = new Map<string, any>();
    for (const m of timelineMovements) {
      const op =
        (m.operationId ? operationsMap.get(String(m.operationId)) : undefined) ||
        (m.ticketCode ? operationsMap.get(String(m.ticketCode)) : undefined);
      if (op?.id) linkedOpsMap.set(String(op.id), op);
      const bk =
        (m.bookingId ? bookingsMap.get(String(m.bookingId)) : undefined) ||
        (op?.bookingId ? bookingsMap.get(String(op.bookingId)) : undefined);
      if (bk?.id) linkedBookingsMap.set(String(bk.id), bk);
    }

    const unified = unifyMovements({
      targetId,
      targetIds,
      financialMovements: timelineMovements,
      operations: Array.from(linkedOpsMap.values()),
      legacyTransactions: [],
      bookings: Array.from(linkedBookingsMap.values()),
      temporalContext: complexTimeZone,
      clientResolver: {
        resolveName: (doc, linkedDoc) => resolveClientName(doc, users, linkedDoc)
      }
    });

    return unified
      .map((m) => {
        const origOpType =
          m.originalDoc && 'operationType' in m.originalDoc ? m.originalDoc.operationType : undefined;
        return {
          ...m,
          rawCategory: m.category,
          category: formatMovementCategoryLabel(m.category, origOpType ? String(origOpType) : undefined),
          paymentMethodLabel: formatMovementPaymentLabel(m.paymentMethod, m.paymentLines)
        };
      })
      .filter((m) =>
        matchesFinanceMovementFilter(m, {
          movementFilter,
          searchQuery,
          isOwner,
          currentRange
        })
      );
  }, [
    timelineMovements,
    loadingTimelineMovements,
    hasMoreTimelineMovements,
    combinedMovements,
    operationsMap,
    bookingsMap,
    targetId,
    targetIds,
    complexTimeZone,
    users,
    movementFilter,
    searchQuery,
    isOwner,
    currentRange,
  ]);

  const timelineUnifiedOperations = useMemo(() => {
    if (timelineOperations.length === 0) {
      // Fallback solo cuando no hay documentos en `/operations` (sedes puramente legacy)
      if (!loadingTimelineOperations && !hasMoreTimelineOperations && combinedOperations.length > 0) {
        return combinedOperations
          .filter((op) =>
            matchesFinanceOperationFilter(op, {
              operationFilter,
              searchQuery,
              isOwner,
              currentRange
            })
          )
          .slice(0, DEFAULT_FINANCE_TIMELINE_PAGE_SIZE);
      }
      return [];
    }

    const linkedBookingsMap = new Map<string, any>();
    for (const op of timelineOperations) {
      const bk =
        (op.bookingId ? bookingsMap.get(String(op.bookingId)) : undefined) ||
        (op.id?.endsWith('-booking') ? bookingsMap.get(op.id.replace('-booking', '')) : undefined);
      if (bk?.id) linkedBookingsMap.set(String(bk.id), bk);
    }

    const unified = unifyOperations({
      targetId,
      targetIds,
      operations: timelineOperations,
      bookings: Array.from(linkedBookingsMap.values()),
      legacyTransactions: [],
      temporalContext: complexTimeZone,
      clientResolver: {
        resolveName: (doc, linkedDoc) => resolveClientName(doc, users, linkedDoc),
        resolvePhone: (doc, linkedDoc) => resolveClientPhone(doc, users, linkedDoc)
      }
    });

    return unified.filter((op) =>
      matchesFinanceOperationFilter(op, {
        operationFilter,
        searchQuery,
        isOwner,
        currentRange
      })
    );
  }, [
    timelineOperations,
    loadingTimelineOperations,
    hasMoreTimelineOperations,
    combinedOperations,
    bookingsMap,
    targetId,
    targetIds,
    complexTimeZone,
    users,
    operationFilter,
    searchQuery,
    isOwner,
    currentRange,
  ]);

  // Agrupación cronológica por fecha para el timeline (estrictamente sobre los registros paginados)
  const groupedTimelineItems = useMemo<FinanceTimelineGroup[]>(() => {
    const groups: FinanceTimelineGroup[] = [];
    const groupMap = new Map<string, FinanceTimelineGroup>();

    if (activeSection === 'movements') {
      timelineUnifiedMovements.forEach((m) => {
        const d = m.date;
        const { key, label } = d
          ? formatTimelineGroupDate(d, complexTimeZone)
          : { key: 'sin-fecha', label: 'Sin fecha' };
        if (!groupMap.has(key)) {
          const groupObj: FinanceTimelineGroup = { key, label, items: [] };
          groupMap.set(key, groupObj);
          groups.push(groupObj);
        }

        const linkedOp =
          (m.operationId ? operationsMap.get(String(m.operationId)) : undefined) ||
          (m.ticketCode ? operationsMap.get(String(m.ticketCode)) : undefined);

        const linkedBooking =
          (m.bookingId ? bookingsMap.get(String(m.bookingId)) : undefined) ||
          (linkedOp?.bookingId ? bookingsMap.get(String(linkedOp.bookingId)) : undefined) ||
          (m.operationId ? bookingsMap.get(String(m.operationId)) : undefined) ||
          (m.operationId?.endsWith('-booking') ? bookingsMap.get(m.operationId.replace('-booking', '')) : undefined);

        const display = resolveFinanceRowDisplay(m, linkedOp, linkedBooking, effectiveCourts, users);

        groupMap.get(key)!.items.push({
          id: m.id,
          date: d,
          kind: display.kind,
          title: display.title,
          subtitle: display.subtitle,
          amount: m.amount,
          amountPending: 0,
          flow: m.flow,
          isExpense: m.flow === 'expense',
          isCancelled: Boolean(display.isCancelled),
          time: d && m.hasExplicitTime ? formatTimeInTimeZone(d, complexTimeZone, '—') : '—',
          operationId: m.operationId
        });
      });
    } else {
      timelineUnifiedOperations.forEach((op) => {
        const d = op.date;
        const { key, label } = d
          ? formatTimelineGroupDate(d, complexTimeZone)
          : { key: 'sin-fecha', label: 'Sin fecha' };
        if (!groupMap.has(key)) {
          const groupObj: FinanceTimelineGroup = { key, label, items: [] };
          groupMap.set(key, groupObj);
          groups.push(groupObj);
        }

        const linkedBooking =
          (op.originalDoc?.bookingId ? bookingsMap.get(String(op.originalDoc.bookingId)) : undefined) ||
          (op.id.endsWith('-booking') ? bookingsMap.get(op.id.replace('-booking', '')) : undefined);

        const display = resolveFinanceRowDisplay(op, op.originalDoc, linkedBooking, effectiveCourts, users);

        groupMap.get(key)!.items.push({
          id: op.id,
          date: d,
          kind: display.kind,
          title: display.title,
          subtitle: display.subtitle,
          amount: op.contractualAmount,
          amountPending: op.amountPending,
          totalCollected: op.totalCollected,
          flow: op.isExpense ? 'expense' : 'income',
          isExpense: Boolean(op.isExpense),
          isCancelled: Boolean(display.isCancelled),
          time: d && op.hasExplicitTime ? formatTimeInTimeZone(d, complexTimeZone, '—') : '—',
          originalDoc: op.originalDoc
        });
      });
    }

    return groups;
  }, [activeSection, timelineUnifiedMovements, timelineUnifiedOperations, bookingsMap, operationsMap, effectiveCourts, users, complexTimeZone]);

  const hasMore =
    activeSection === 'movements' ? hasMoreTimelineMovements : hasMoreTimelineOperations;

  const activeLoading =
    activeSection === 'movements' ? loadingTimelineMovements : loadingTimelineOperations;

  const activeLoadingMore =
    activeSection === 'movements'
      ? loadingMoreTimelineMovements
      : loadingMoreTimelineOperations;

  const activeTimelineError =
    activeSection === 'movements' ? timelineMovementsError : timelineOperationsError;

  const loadMoreActiveSection = useCallback(() => {
    return loadMoreTimeline(activeSection);
  }, [loadMoreTimeline, activeSection]);

  const retryActiveSection = useCallback(() => {
    if (activeTimelineError) {
      retryTimeline(activeSection);
    } else {
      retry();
    }
  }, [activeTimelineError, retryTimeline, activeSection, retry]);

  return {
    targetId,
    operations,
    financialMovements,
    timelineMovements,
    timelineOperations,
    rawBookings,
    effectiveBookings,
    users,
    venueProfile,
    expenseCategories,
    expenseItems,
    purgeLocalRecord,
    activeSection,
    setActiveSection,
    movementFilter,
    setMovementFilter,
    operationFilter,
    setOperationFilter,
    searchQuery,
    setSearchQuery,
    financeSnapshot,
    groupedTimelineItems,
    findOperationByMovementOpId,
    loading: loading || activeLoading,
    loadingMore: activeLoadingMore,
    financeError: activeTimelineError || financeError,
    timelineMovementsError,
    timelineOperationsError,
    hasMore,
    hasMoreMovements: hasMoreTimelineMovements || hasMoreMovements,
    hasMoreOperations: hasMoreTimelineOperations || hasMoreOperations,
    hasMoreTimelineMovements,
    hasMoreTimelineOperations,
    loadMore,
    loadMoreTimeline,
    loadMoreActiveSection,
    retry: retryActiveSection,
    refresh,
    resolveOperationById,
    resolveMovementsForOperation,
    resolveBookingById,
    resolveTransactionById
  };
}
