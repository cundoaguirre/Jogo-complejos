import { useCallback, useMemo, useState } from 'react';
import { useFirebase } from '../../../components/FirebaseContext';
import { resolveClientName, resolveClientPhone } from '../../../lib/firestoreSync';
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
  includeExpenseCatalog = false
}: UseFinanceDataParams) {
  const { isOwner } = useFirebase();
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
    skipUsersSubscription: Array.isArray(parentUsers) && parentUsers.length > 0
  });

  const users = useMemo(() => {
    if (Array.isArray(parentUsers) && parentUsers.length > 0) return parentUsers;
    return subscribedUsers;
  }, [parentUsers, subscribedUsers]);

  const complexTimeZone = useMemo(
    () => resolveTemporalTimeZone(venueProfile),
    [venueProfile]
  );

  // -------------------------------------------------------------------------
  // Ventana temporal del período seleccionado + período comparable anterior
  // -------------------------------------------------------------------------
  const effectiveFinancePeriod: FinancePeriod = !isOwner ? 'today' : financePeriod;

  const periodRange = useMemo(() => {
    return getPeriodRange(effectiveFinancePeriod, new Date(), complexTimeZone);
  }, [effectiveFinancePeriod, complexTimeZone]);

  const { current: currentRange, previous: previousRange } = periodRange;

  // -------------------------------------------------------------------------
  // Consultas acotadas, pendientes históricos, paginación y lecturas puntuales
  // -------------------------------------------------------------------------
  const {
    operations,
    financialMovements,
    legacyTransactions,
    bookings: rawBookings,
    loading,
    loadingMore,
    error: financeError,
    hasMoreMovements,
    hasMoreOperations,
    coverageContext,
    loadMore,
    retry,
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
    isOwner
  });

  const [activeSection, setActiveSection] = useState<FinanceSectionTab>('movements');
  const [movementFilter, setMovementFilter] = useState<MovementFilterValue>('all');
  const [operationFilter, setOperationFilter] = useState<OperationFilterValue>('all');
  const [searchQuery, setSearchQuery] = useState('');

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

  // Map lookups para resolución rápida e íntegra de entidades cruzadas
  const operationsMap = useMemo(() => {
    const map = new Map<string, OperationDocument>();
    operations.forEach((op) => {
      if (op.id) map.set(String(op.id), op);
      if (op.ticketCode) map.set(String(op.ticketCode), op);
      if (op.bookingId) {
        map.set(String(op.bookingId), op);
        map.set(`${op.bookingId}-booking`, op);
      }
      if (op.legacySaleId) map.set(String(op.legacySaleId), op);
    });
    return map;
  }, [operations]);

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

  // 1. SECCIÓN MOVIMIENTOS: Libro diario de dinero real (unificación centralizada)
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

  // 2. SECCIÓN OPERACIONES: Vista comercial unificada (unificación centralizada)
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
      const foundInDirect = operations.find((o) => o.id === opId);
      return foundInDirect || null;
    },
    [combinedOperations, operations]
  );

  // Snapshot contable acotado estrictamente al rango del período seleccionado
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
  // Filtros y Búsqueda de Tarjeta 2
  // -------------------------------------------------------------------------
  const filteredCombinedMovements = useMemo(() => {
    return combinedMovements.filter((m) =>
      matchesFinanceMovementFilter(m, {
        movementFilter,
        searchQuery,
        isOwner,
        currentRange
      })
    );
  }, [combinedMovements, movementFilter, searchQuery, isOwner, currentRange]);

  const filteredCombinedOperations = useMemo(() => {
    return combinedOperations.filter((op) =>
      matchesFinanceOperationFilter(op, {
        operationFilter,
        searchQuery,
        isOwner,
        currentRange
      })
    );
  }, [combinedOperations, operationFilter, searchQuery, isOwner, currentRange]);

  // Agrupación cronológica por fecha para el timeline
  const groupedTimelineItems = useMemo<FinanceTimelineGroup[]>(() => {
    const groups: FinanceTimelineGroup[] = [];
    const groupMap = new Map<string, FinanceTimelineGroup>();

    if (activeSection === 'movements') {
      filteredCombinedMovements.forEach((m) => {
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
      filteredCombinedOperations.forEach((op) => {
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
  }, [activeSection, filteredCombinedMovements, filteredCombinedOperations, bookingsMap, operationsMap, effectiveCourts, users, complexTimeZone]);

  const hasMore = isOwner
    ? activeSection === 'movements'
      ? hasMoreMovements
      : hasMoreOperations
    : false;

  const loadMoreActiveSection = useCallback(() => {
    return loadMore(activeSection);
  }, [loadMore, activeSection]);

  return {
    targetId,
    operations,
    financialMovements,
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
    loading,
    loadingMore,
    financeError,
    hasMore,
    hasMoreMovements,
    hasMoreOperations,
    loadMore,
    loadMoreActiveSection,
    retry,
    refresh,
    resolveOperationById,
    resolveMovementsForOperation,
    resolveBookingById,
    resolveTransactionById
  };
}
