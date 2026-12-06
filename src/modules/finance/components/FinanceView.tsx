import React, { useEffect, useRef, useState } from 'react';
import { useFirebase } from '../../../components/FirebaseContext';
import { OperationTicketCardModal } from '../../../components/OperationTicketCardModal';
import { POSModal } from '../../../components/POSModal';
import { PendingSettleModal } from '../../../components/PendingSettleModal';
import { TicketModal } from '../../../components/TicketModal';
import { auth } from '../../../lib/firebase';
import { permanentlyDeleteFinancialRecordInFirestore } from '../../../lib/firestoreSync';
import type { Court, FinancialMovementDocument, OperationDocument } from '../../../types';
import {
  buildPendingSettleTargetFromOperation,
  findAssociatedMovementsForOperation,
  useFinanceData,
  type FinanceTimelineItem
} from '../hooks/useFinanceData';
import { unifyOperations } from '../domain/operations';
import type { FinancePeriod } from '../types/finance.types';
import type { BookingQueryAdapter } from '../../../lib/bookings';
import type { FinanceQueryAdapter } from '../../../lib/financeQueries';
import {
  DeleteFinanceRecordModal,
  FinanceDeleteToast,
  type DeleteFinanceRecordTarget
} from './DeleteFinanceRecordModal';
import { FinanceCashRegisterIcon } from './FinanceIcons';
import { FinancePeriodSelector } from './FinancePeriodSelector';
import { FinanceSummaryCard } from './FinanceSummaryCard';
import { FinanceTimelineSection } from './FinanceTimelineSection';
import { ManualTransactionModal } from './ManualTransactionModal';

export interface FinanceViewProps {
  complexId?: string;
  bookings?: any[];
  courts?: Court[];
  onNavigateToUserProfile?: (userId: string) => void;
  financePeriod?: FinancePeriod;
  onPeriodChange?: (period: FinancePeriod) => void;
  isAmountsHidden?: boolean;
  users?: any[];
  onEditBooking?: (booking: any) => void;
  financeAdapter?: FinanceQueryAdapter;
  bookingAdapter?: BookingQueryAdapter;
}

export const FinanceView: React.FC<FinanceViewProps> = ({
  complexId = '',
  bookings: parentBookings,
  courts: parentCourts,
  onNavigateToUserProfile,
  financePeriod = 'today',
  onPeriodChange,
  isAmountsHidden = false,
  users: parentUsers,
  onEditBooking,
  financeAdapter,
  bookingAdapter
}) => {
  const { isOwner } = useFirebase();

  // Modals & Navigation
  const [isPOSModalOpen, setIsPOSModalOpen] = useState(false);
  const [isManualTxModalOpen, setIsManualTxModalOpen] = useState(false);
  const [ticketModalOperation, setTicketModalOperation] = useState<OperationDocument | null>(null);
  const [cardModalOperation, setCardModalOperation] = useState<OperationDocument | null>(null);
  const [ticketModalMovements, setTicketModalMovements] = useState<FinancialMovementDocument[]>([]);
  const [settleModalTarget, setSettleModalTarget] = useState<any | null>(null);
  const modalRequestSeqRef = useRef(0);

  const {
    targetId,
    financialMovements,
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
    loadMoreActiveSection,
    retry,
    resolveOperationById,
    resolveMovementsForOperation,
    resolveBookingById,
    resolveTransactionById
  } = useFinanceData({
    complexId,
    bookings: parentBookings,
    courts: parentCourts,
    users: parentUsers,
    financePeriod,
    includeExpenseCatalog: isManualTxModalOpen,
    adapter: financeAdapter,
    bookingAdapter
  });

  const effectiveUsers = parentUsers && parentUsers.length > 0 ? parentUsers : users;

  // Estado para Modal de Confirmación de Eliminación Definitiva y Toast
  const [deleteTarget, setDeleteTarget] = useState<DeleteFinanceRecordTarget | null>(null);
  const [isDeletingTarget, setIsDeletingTarget] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const [deleteToast, setDeleteToast] = useState<string | null>(null);

  useEffect(() => {
    if (!deleteToast) return;
    const timer = setTimeout(() => {
      setDeleteToast(null);
    }, 3500);
    return () => clearTimeout(timer);
  }, [deleteToast]);

  const handleConfirmPermanentDelete = async () => {
    if (!deleteTarget) return;
    setIsDeletingTarget(true);
    setDeleteError(null);
    const targetOpId =
      deleteTarget.operationId ||
      (deleteTarget.type === 'operation' || deleteTarget.type === 'pending' ? deleteTarget.id : null);
    const targetMovId = deleteTarget.movementId || (deleteTarget.type === 'movement' ? deleteTarget.id : null);
    const targetBId =
      deleteTarget.bookingId || (targetOpId && targetOpId.endsWith('-booking') ? targetOpId.replace('-booking', '') : null);

    try {
      await permanentlyDeleteFinancialRecordInFirestore({
        complexId: targetId,
        operationId: deleteTarget.operationId,
        movementId: deleteTarget.movementId,
        bookingId: deleteTarget.bookingId
      });
      const deletedTitle = deleteTarget.title;

      purgeLocalRecord({
        operationId: targetOpId,
        movementId: targetMovId,
        bookingId: targetBId
      });

      setDeleteTarget(null);
      setDeleteError(null);
      if (
        ticketModalOperation &&
        (ticketModalOperation.id === deleteTarget.operationId || ticketModalOperation.id === deleteTarget.id)
      ) {
        setTicketModalOperation(null);
      }
      setDeleteToast(`Se ha eliminado ${deletedTitle} completamente del sistema.`);
    } catch (err: any) {
      console.error('Error eliminando registro definitivamente:', err);
      setDeleteError(err?.message || 'No se pudo eliminar el registro definitivamente.');
    } finally {
      setIsDeletingTarget(false);
    }
  };

  // Hidrata bajo demanda la operación completa, sus movimientos asociados y su reserva vinculada
  const openModalWithHydration = async (
    op: OperationDocument,
    mode: 'ticket' | 'card',
    seq: number
  ) => {
    if (modalRequestSeqRef.current !== seq) return;
    const initialMovs = findAssociatedMovementsForOperation(op, financialMovements);
    setTicketModalMovements(initialMovs);
    if (mode === 'ticket') {
      setTicketModalOperation(op);
    } else {
      setCardModalOperation(op);
    }

    try {
      const bookingIdToResolve =
        op.bookingId || (op.id.endsWith('-booking') ? op.id.replace('-booking', '') : null);
      const [hydratedMovs] = await Promise.all([
        resolveMovementsForOperation(op),
        bookingIdToResolve ? resolveBookingById(bookingIdToResolve) : Promise.resolve(null)
      ]);
      if (modalRequestSeqRef.current === seq) {
        setTicketModalMovements(hydratedMovs);
      }
    } catch (err) {
      console.error('Error hidratando detalle de operación financiera:', err);
    }
  };

  const handleSelectTimelineItem = async (item: FinanceTimelineItem) => {
    const seq = ++modalRequestSeqRef.current;
    if (activeSection === 'movements') {
      let op = findOperationByMovementOpId(item.operationId);
      if (!op && item.operationId) {
        op = await resolveOperationById(item.operationId).catch(() => null);
        if (modalRequestSeqRef.current !== seq) return;
        if (!op && item.operationId.endsWith('-booking')) {
          const bk = await resolveBookingById(item.operationId).catch(() => null);
          if (modalRequestSeqRef.current !== seq) return;
          op =
            findOperationByMovementOpId(item.operationId) ||
            (bk
              ? unifyOperations({
                  targetId,
                  targetIds: [targetId],
                  operations: [],
                  bookings: [bk],
                  legacyTransactions: [],
                })[0]?.originalDoc || null
              : null);
        } else if (!op) {
          const tx = await resolveTransactionById(item.operationId).catch(() => null);
          if (modalRequestSeqRef.current !== seq) return;
          op =
            findOperationByMovementOpId(item.operationId) ||
            (tx
              ? unifyOperations({
                  targetId,
                  targetIds: [targetId],
                  operations: [],
                  bookings: [],
                  legacyTransactions: [tx],
                })[0]?.originalDoc || null
              : null);
        }
      }
      if (op && modalRequestSeqRef.current === seq) {
        await openModalWithHydration(op, 'ticket', seq);
      }
    } else if (item.originalDoc) {
      await openModalWithHydration(item.originalDoc, 'card', seq);
    }
  };

  return (
    <div className="w-full max-w-4xl lg:max-w-7xl mx-auto flex-1 flex flex-col relative pb-0">
      {/* Selector de período arriba a la derecha alineado verticalmente con el filtro inferior */}
      <div className="flex items-center justify-end pb-1.5 sm:pb-2 pr-4 sm:pr-5">
        <FinancePeriodSelector
          value={financePeriod}
          onChange={onPeriodChange}
          isOwner={isOwner}
        />
      </div>

      <div className="flex-1 flex flex-col space-y-3.5 lg:space-y-0 lg:grid lg:grid-cols-12 lg:gap-5 lg:items-start">
        {/* COLUMNA IZQUIERDA (Desktop: col-span-5, sticky): MÉTRICAS */}
        <FinanceSummaryCard
          snapshot={financeSnapshot}
          isAmountsHidden={isAmountsHidden}
        />

        {/* COLUMNA DERECHA (Desktop: col-span-7): MOVIMIENTOS & OPERACIONES */}
        <FinanceTimelineSection
          activeSection={activeSection}
          onChangeSection={setActiveSection}
          movementFilter={movementFilter}
          onChangeMovementFilter={setMovementFilter}
          operationFilter={operationFilter}
          onChangeOperationFilter={setOperationFilter}
          searchQuery={searchQuery}
          onChangeSearchQuery={setSearchQuery}
          groupedTimelineItems={groupedTimelineItems}
          onSelectItem={handleSelectTimelineItem}
          isLoading={loading}
          isLoadingMore={loadingMore}
          error={financeError}
          hasMore={hasMore}
          onLoadMore={loadMoreActiveSection}
          onRetry={retry}
        />
      </div>

      {/* 4. BOTÓN FLOTANTE (FAB): EJE, TAMAÑO Y COLOR VERDE (#129D44) + INDICADOR '+' */}
      <button
        type="button"
        onClick={() => setIsPOSModalOpen(true)}
        className="fixed bottom-20 right-4 sm:right-6 lg:bottom-8 lg:right-8 z-30 w-13 h-13 sm:w-14 sm:h-14 bg-[#129D44] hover:bg-[#099309] active:scale-95 text-white rounded-2xl shadow-lg shadow-emerald-950/20 flex items-center justify-center transition-all cursor-pointer"
        title="Abrir Mostrador (POS)"
        aria-label="Abrir Mostrador (POS)"
      >
        <div className="relative inline-flex items-center justify-center">
          <FinanceCashRegisterIcon size={26} />
          <span
            aria-hidden="true"
            className="absolute -bottom-1 -right-1.5 w-4 h-4 rounded-full bg-[#129D44] text-white flex items-center justify-center"
          >
            <svg width="8" height="8" viewBox="0 0 10 10" fill="none" aria-hidden="true">
              <path d="M5 1.5V8.5M1.5 5H8.5" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" />
            </svg>
          </span>
        </div>
      </button>

      {/* Modal del Mostrador (POS) */}
      <POSModal
        isOpen={isPOSModalOpen}
        onClose={() => setIsPOSModalOpen(false)}
        complexId={targetId}
        onNavigateToUserProfile={onNavigateToUserProfile}
        users={effectiveUsers}
      />

      {/* Modal de Tarjeta de Operación (Boleto Troquelado) */}
      <OperationTicketCardModal
        isOpen={Boolean(cardModalOperation)}
        onClose={() => {
          modalRequestSeqRef.current += 1;
          setCardModalOperation(null);
        }}
        operation={cardModalOperation}
        movements={ticketModalMovements}
        users={effectiveUsers}
        bookings={effectiveBookings}
        complexId={targetId}
        onNavigateToUserProfile={onNavigateToUserProfile}
        onOpenFullTicket={(op) => {
          setTicketModalOperation(op);
        }}
        onOpenSettleModal={(op, player) => {
          setSettleModalTarget(buildPendingSettleTargetFromOperation(op, player));
        }}
        onEditBooking={(b) => {
          modalRequestSeqRef.current += 1;
          setCardModalOperation(null);
          onEditBooking?.(b);
        }}
        onDeleted={(concept) => {
          modalRequestSeqRef.current += 1;
          if (cardModalOperation) {
            purgeLocalRecord({
              operationId: cardModalOperation.id,
              bookingId: cardModalOperation.bookingId
            });
          }
          setCardModalOperation(null);
          setDeleteToast(`Se ha eliminado ${concept || 'el registro'} completamente del sistema.`);
        }}
      />

      {/* Modal de Ticket de Venta */}
      <TicketModal
        isOpen={Boolean(ticketModalOperation)}
        onClose={() => {
          modalRequestSeqRef.current += 1;
          setTicketModalOperation(null);
        }}
        operation={ticketModalOperation}
        movements={ticketModalMovements}
        venueProfile={venueProfile}
        operatorName={auth.currentUser?.displayName || undefined}
        originSection={activeSection}
        users={effectiveUsers}
        bookings={effectiveBookings}
        complexId={targetId}
        onDeleted={(concept) => {
          modalRequestSeqRef.current += 1;
          if (ticketModalOperation) {
            purgeLocalRecord({
              operationId: ticketModalOperation.id,
              bookingId: ticketModalOperation.bookingId
            });
          }
          setTicketModalOperation(null);
          setDeleteToast(`Se ha eliminado ${concept || 'el registro'} completamente del sistema.`);
        }}
        onRegisterPayment={(op) => {
          setTicketModalOperation(null);
          setSettleModalTarget(buildPendingSettleTargetFromOperation(op));
        }}
      />

      {/* Modal de Cobro de Pendientes / Fiados */}
      <PendingSettleModal
        isOpen={Boolean(settleModalTarget)}
        onClose={() => setSettleModalTarget(null)}
        preselectedPlayer={settleModalTarget?.targetPlayer}
        operation={
          settleModalTarget
            ? {
                id: settleModalTarget.id,
                ticketCode: settleModalTarget.ticketCode,
                userName: settleModalTarget.clientName || settleModalTarget.userName,
                clientName: settleModalTarget.clientName || settleModalTarget.userName,
                concept: settleModalTarget.concept,
                contractualAmount: settleModalTarget.contractualAmount,
                amountPending: settleModalTarget.amountPending,
                totalCollected: settleModalTarget.totalCollected,
                isLegacy: settleModalTarget.isLegacy,
                userId: settleModalTarget.userId,
                bookingId: settleModalTarget.bookingId,
                originalDoc: settleModalTarget.originalDoc
              }
            : null
        }
        complexId={targetId}
        operatorId={auth.currentUser?.uid || 'pos_operator'}
        users={effectiveUsers}
        bookings={effectiveBookings}
        onSuccess={() => {
          setSettleModalTarget(null);
        }}
      />

      {/* Modal de Confirmación de Eliminación Definitiva */}
      <DeleteFinanceRecordModal
        target={deleteTarget}
        isDeleting={isDeletingTarget}
        errorMessage={deleteError}
        onCancel={() => {
          setDeleteError(null);
          setDeleteTarget(null);
        }}
        onConfirm={handleConfirmPermanentDelete}
      />

      {/* Notificación flotante Toast verde/esmeralda visible por 3.5 segundos */}
      <FinanceDeleteToast message={deleteToast} />

      {/* Modal de Carga Manual Administrativa */}
      <ManualTransactionModal
        isOpen={isManualTxModalOpen}
        onClose={() => setIsManualTxModalOpen(false)}
        complexId={targetId}
        expenseCategories={expenseCategories}
        expenseItems={expenseItems}
      />
    </div>
  );
};
