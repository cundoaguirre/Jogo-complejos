/**
 * Capa pura de dominio para el resumen financiero unificado (FinanceView + PDF).
 * Centraliza clasificación de operaciones, KPI Agenda (Opción B2), Mostrador
 * y construcción del snapshot financiero completo apoyándose en financialMath.ts.
 *
 * Independiente de React y Firestore, sin strings visuales ni side effects.
 */

import {
  computeCajaPaymentBreakdown,
  computeComplexFinancialSummary,
  type UnifiedFinancialMovementInput,
  type UnifiedFinancialOperationInput
} from '../../../lib/financialMath';
import type {
  FinanceSnapshotParams,
  FinanceViewSnapshot,
  RawMovementSource,
  UnifiedMovementRecord,
  UnifiedOperationRecord
} from '../types/finance.types';
import { computeTrend, filterByDateRange } from './period';
import {
  matchesStrictComplexScope,
  normalizeTargetComplexIds
} from './shared/complexScope';
import {
  CANCELLED_OPERATION_STATUSES,
  isEntityCancelled,
  isOperationExpense
} from './shared/legacyClassification';

function normalizeStatusToken(val: unknown): string {
  return typeof val === 'string' ? val.trim().toLowerCase() : '';
}

/**
 * Identifica si una operación comercial corresponde a una reserva de cancha
 * considerando tanto los campos normalizados como `originalDoc` e IDs virtuales.
 */
export function isBookingOperation(op: UnifiedOperationRecord): boolean {
  const opType = normalizeStatusToken(op.operationType);
  const origOpType = normalizeStatusToken(op.originalDoc?.operationType);
  return (
    opType === 'court_booking' ||
    opType === 'booking' ||
    origOpType === 'court_booking' ||
    origOpType === 'booking' ||
    Boolean(op.bookingId) ||
    Boolean(op.originalDoc?.bookingId) ||
    String(op.id).endsWith('-booking')
  );
}

/**
 * Identifica si una operación corresponde a un egreso/gasto/compra.
 */
export function isExpenseOperation(op: UnifiedOperationRecord): boolean {
  if (isOperationExpense(op)) return true;
  const orig = op.originalDoc;
  if (!orig) return false;
  return Boolean(
    orig.operationType === 'expense' ||
      orig.operationType === 'purchase' ||
      orig.metadata?.isExpense
  );
}

/**
 * Identifica operaciones de venta en mostrador / POS (no reservas ni egresos).
 */
export function isMostradorOperation(op: UnifiedOperationRecord): boolean {
  return !isExpenseOperation(op) && !isBookingOperation(op);
}

/**
 * Determina si una operación cancelada conserva participación económica real neta
 * (seña o cobro retenido efectivo > 0 luego de descontar devoluciones totales).
 *
 * Nota arquitectónica documentada:
 * En `financialMath.ts` (archivo protegido), una operación `fully_refunded` aporta
 * `totalCollected` bruto a `reservasIncome` mientras el movimiento de egreso por reintegro
 * compensa ese importe dentro de `economicExpense` dejando `netResult = 0`.
 * Aquí evaluamos la participación económica neta real (`netCollected` / cobro neto tras
 * `totalRefunded` y excluyendo `fully_refunded`) para que una devolución total nunca
 * cuente como operación activa/retenida por un cobro histórico aislado.
 */
function hasRealRetainedEconomicParticipation(op: UnifiedOperationRecord): boolean {
  const opPayStatus = normalizeStatusToken(op.paymentStatus);
  const origPayStatus = normalizeStatusToken(op.originalDoc?.paymentStatus);
  if (opPayStatus === 'fully_refunded' || origPayStatus === 'fully_refunded') {
    return false;
  }

  const grossCollected = Math.max(0, Number(op.totalCollected ?? 0));
  const totalRefunded = Math.max(0, Number(op.originalDoc?.totalRefunded ?? 0));
  const afterRefunds = Math.max(0, grossCollected - totalRefunded);

  let effectiveNet = afterRefunds;
  if (op.netCollected !== undefined && op.netCollected !== null) {
    effectiveNet = Math.min(effectiveNet, Math.max(0, Number(op.netCollected)));
  }
  if (op.originalDoc?.netCollected !== undefined && op.originalDoc?.netCollected !== null) {
    effectiveNet = Math.min(effectiveNet, Math.max(0, Number(op.originalDoc.netCollected)));
  }

  return effectiveNet > 0;
}

/**
 * Regla oficial del KPI `Agenda` (Opción B2 aprobada):
 * - Reserva activa (no cancelada): cuenta siempre (haya tenido seña o no).
 * - Reserva cancelada: cuenta únicamente si conserva participación económica real neta
 *   (> $0 luego de devoluciones; nunca por un cobro histórico ya devuelto en su totalidad).
 * - Operaciones sin fecha válida (`hasValidDate === false` / `date === null`): excluidas.
 */
export function doesOperationCountInAgenda(op: UnifiedOperationRecord): boolean {
  if (!op || op.hasValidDate === false || !op.date) return false;
  if (!isBookingOperation(op) || isExpenseOperation(op)) return false;

  const isCancelled = isEntityCancelled(op) || isEntityCancelled(op.originalDoc);
  if (!isCancelled) {
    return true;
  }

  return hasRealRetainedEconomicParticipation(op);
}

/**
 * Cuenta reservas elegibles para el KPI `Agenda` según Opción B2.
 */
export function countAgendaBookings(
  operations: ReadonlyArray<UnifiedOperationRecord>
): number {
  return operations.filter(doesOperationCountInAgenda).length;
}

/**
 * Cuenta operaciones de mostrador válidas dentro del conjunto evaluado.
 * Excluye operaciones canceladas sin participación económica real neta y registros sin fecha.
 */
export function countMostradorOperations(
  operations: ReadonlyArray<UnifiedOperationRecord>
): number {
  return operations.filter((op) => {
    if (!op || op.hasValidDate === false || !op.date) return false;
    if (!isMostradorOperation(op)) return false;
    const isCancelled = isEntityCancelled(op) || isEntityCancelled(op.originalDoc);
    if (!isCancelled) return true;
    return hasRealRetainedEconomicParticipation(op);
  }).length;
}


function resolveMathPaymentStatus(op: UnifiedOperationRecord): string {
  const normalized = normalizeStatusToken(op.paymentStatus);
  if (CANCELLED_OPERATION_STATUSES.has(normalized)) {
    return normalized;
  }
  if (isEntityCancelled(op) || isEntityCancelled(op.originalDoc)) {
    return Number(op.totalCollected ?? 0) > 0
      ? 'cancelled_retained'
      : 'cancelled_unpaid';
  }
  return op.paymentStatus;
}

function toMathOperationInput(
  op: UnifiedOperationRecord
): UnifiedFinancialOperationInput {
  return {
    id: op.id,
    complexId: op.complexId,
    complejoId: op.complejoId,
    contractualAmount: op.contractualAmount,
    totalCollected: op.totalCollected,
    amountPending: op.amountPending,
    paymentStatus: resolveMathPaymentStatus(op),
    isExpense: op.isExpense,
    operationType: op.operationType,
    bookingId: op.bookingId,
    retainedAmount: op.retainedAmount,
    netCollected: op.netCollected
  };
}

function toMathMovementInput(
  mov: UnifiedMovementRecord
): UnifiedFinancialMovementInput {
  return {
    id: mov.id,
    complexId: mov.complexId,
    complejoId: mov.complejoId,
    flow: mov.flow,
    category: mov.category,
    amount: mov.amount,
    paymentMethod: mov.paymentMethod,
    paymentLines: mov.paymentLines,
    operationId: mov.operationId,
    bookingId: mov.bookingId,
    status: mov.status
  };
}

function toRawCajaMovementInput(mov: RawMovementSource): {
  id: string;
  complexId?: string | null;
  complejoId?: string | null;
  flow: 'income' | 'expense';
  amount: number;
  paymentMethod?: string;
  paymentLines?: Array<{ method?: string; paymentMethod?: string; amount: number }>;
  idempotencyKey?: string;
} {
  return {
    id: String(mov.id),
    complexId: mov.complexId,
    complejoId: mov.complejoId,
    flow: mov.flow === 'expense' ? 'expense' : 'income',
    amount: Math.max(0, Number(mov.amount) || 0),
    paymentMethod: mov.paymentMethod ? String(mov.paymentMethod) : undefined,
    paymentLines: Array.isArray(mov.paymentLines)
      ? mov.paymentLines.map((line) => ({
          method: line.method ? String(line.method) : undefined,
          paymentMethod: line.paymentMethod ? String(line.paymentMethod) : undefined,
          amount: Math.max(0, Number(line.amount) || 0)
        }))
      : undefined,
    idempotencyKey: mov.idempotencyKey
  };
}

function computeSharePct(part: number, total: number): number {
  if (total > 0) return Math.round((part / total) * 100);
  return part > 0 ? 100 : 0;
}

/**
 * Construye de forma pura e inmutable el snapshot financiero completo de un período,
 * unificando los cálculos consumidos por FinanceView y los reportes ejecutivos PDF.
 */
export function buildFinanceViewSnapshot(
  params: FinanceSnapshotParams
): FinanceViewSnapshot {
  const { targetIds, operations, movements, rawFinancialMovements = [], range } = params;
  const allowedIds = normalizeTargetComplexIds(targetIds);
  const normalizedTargetIds = Array.from(allowedIds);

  const scopedOperations = operations.filter((op) =>
    matchesStrictComplexScope(op, allowedIds)
  );
  const scopedMovements = movements.filter((mov) =>
    matchesStrictComplexScope(mov, allowedIds)
  );

  const currentOperations = filterByDateRange(scopedOperations, range.current);
  const previousOperations = filterByDateRange(scopedOperations, range.previous);
  const currentMovements = filterByDateRange(scopedMovements, range.current);
  const previousMovements = filterByDateRange(scopedMovements, range.previous);

  const currentSummary = computeComplexFinancialSummary({
    targetComplexIds: normalizedTargetIds,
    operations: currentOperations.map(toMathOperationInput),
    movements: currentMovements.map(toMathMovementInput)
  });

  const previousSummary = computeComplexFinancialSummary({
    targetComplexIds: normalizedTargetIds,
    operations: previousOperations.map(toMathOperationInput),
    movements: previousMovements.map(toMathMovementInput)
  });

  const incomeTrend = computeTrend(
    currentSummary.economicIncome,
    previousSummary.economicIncome
  );
  const cashTrend = computeTrend(
    currentSummary.cashAvailable,
    previousSummary.cashAvailable
  );

  const porCobrarPct = computeSharePct(
    currentSummary.pendingToCollect,
    currentSummary.economicIncome
  );
  const porPagarPct = computeSharePct(
    currentSummary.pendingToPay,
    currentSummary.economicExpense
  );

  const cajaBreakdown = computeCajaPaymentBreakdown({
    targetComplexIds: normalizedTargetIds,
    periodMovements: currentMovements.map((m) => ({
      id: m.id,
      flow: m.flow,
      amount: m.amount,
      paymentMethod: m.paymentMethod,
      originalDoc: m.originalDoc
    })),
    rawFinancialMovements: rawFinancialMovements.map(toRawCajaMovementInput)
  });

  const mostradorCount = countMostradorOperations(currentOperations);
  const agendaBookingsCount = countAgendaBookings(currentOperations);

  return {
    targetIds: normalizedTargetIds,
    range,
    currentOperations,
    previousOperations,
    currentMovements,
    previousMovements,
    currentSummary,
    previousSummary,
    incomeTrend,
    cashTrend,
    porCobrarPct,
    porPagarPct,
    cajaBreakdown,
    mostradorCount,
    agendaBookingsCount
  };
}
