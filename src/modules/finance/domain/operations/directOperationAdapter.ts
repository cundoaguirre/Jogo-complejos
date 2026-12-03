/**
 * Adaptador puro para operaciones transaccionales directas de `/operations`.
 */

import {
  DEFAULT_COMPLEX_TIMEZONE,
  extractCalendarYmdInTimeZone,
  resolveTemporalTimeZone,
  type TemporalContext
} from '../../../../shared/temporal';
import type {
  ExpenseEntityType,
  OperationDocument,
  OperationPaymentStatus,
  OperationType
} from '../../../../types';
import type {
  RawBookingSource,
  RawOperationItem,
  RawOperationSource,
  UnifiedClientResolver,
  UnifiedOperationRecord
} from '../../types/finance.types';
import {
  extractYmdDatePart,
  resolveFinanceDateFromCandidates
} from '../dateParsing';
import { defaultResolveClientPhone } from '../shared/clientResolution';
import { matchesComplexScope } from '../shared/complexScope';
import {
  isEntityCancelled,
  isOperationExpense
} from '../shared/legacyClassification';

const VALID_OPERATION_TYPES: ReadonlySet<OperationType> = new Set([
  'pos_sale',
  'court_booking',
  'expense',
  'purchase',
  'sale',
  'booking',
  'historical_debt_settlement'
]);

const VALID_PAYMENT_STATUSES: ReadonlySet<OperationPaymentStatus> = new Set([
  'unpaid',
  'partial',
  'paid',
  'cancelled_unpaid',
  'cancelled_retained',
  'partial_refunded',
  'fully_refunded'
]);

export function toOperationType(raw: string | undefined, isExp: boolean): OperationType {
  if (raw && VALID_OPERATION_TYPES.has(raw as OperationType)) {
    return raw as OperationType;
  }
  return isExp ? 'expense' : 'pos_sale';
}

export function toOperationPaymentStatus(
  raw: string | undefined,
  collected: number,
  contractual: number,
  isCancelled: boolean
): OperationPaymentStatus {
  if (raw && VALID_PAYMENT_STATUSES.has(raw as OperationPaymentStatus)) {
    return raw as OperationPaymentStatus;
  }
  if (isCancelled) {
    return collected > 0 ? 'cancelled_retained' : 'cancelled_unpaid';
  }
  if (collected >= contractual && contractual > 0) return 'paid';
  if (collected > 0) return 'partial';
  return 'unpaid';
}

export function toResponsibleType(
  raw: string | undefined,
  hasUserId: boolean
): 'user' | 'anonymous' | 'supplier' {
  if (raw === 'user' || raw === 'anonymous' || raw === 'supplier') return raw;
  return hasUserId ? 'user' : 'anonymous';
}

function toEntityType(raw: string | null | undefined): ExpenseEntityType | string | null | undefined {
  return raw;
}

export function cloneOperationItems(
  items: RawOperationItem[] | undefined
): OperationDocument['items'] {
  if (!Array.isArray(items)) return undefined;
  return items.map((it, idx) => ({
    id: String(it.id || `item_${idx}`),
    ...(it.productId !== undefined ? { productId: it.productId } : {}),
    name: String(it.name || ''),
    quantity: Number(it.quantity ?? 1),
    unitPrice: Number(it.unitPrice ?? 0),
    subtotal: Number(it.subtotal ?? 0),
    ...(it.unitCost !== undefined ? { unitCost: Number(it.unitCost) } : {}),
    ...(it.totalCost !== undefined ? { totalCost: Number(it.totalCost) } : {}),
    ...(it.profit !== undefined ? { profit: Number(it.profit) } : {}),
    ...(it.category !== undefined ? { category: it.category } : {})
  }));
}

function resolveOperationConcept(op: RawOperationSource): string {
  if (op.operationType === 'court_booking' || op.operationType === 'booking') {
    return op.notes || 'Alquiler de Cancha';
  }
  if (op.operationType === 'expense') {
    return op.notes || 'Gasto Operativo';
  }
  if (op.operationType === 'purchase') {
    return op.notes || 'Compra de Mercadería';
  }
  if (op.operationType === 'historical_debt_settlement') {
    return 'Abono Deuda Histórica';
  }
  if (Array.isArray(op.items) && op.items.length > 0) {
    return op.items.map(it => `${Number(it.quantity ?? 1)}x ${String(it.name || '')}`).join(', ');
  }
  return 'Venta Mostrador';
}

function buildOperationOriginalDocCopy(params: {
  op: RawOperationSource;
  targetId: string;
  contractual: number;
  collected: number;
  pending: number;
  resolvedName: string;
  resolvedPhone: string;
  isExp: boolean;
  isCancelledOp: boolean;
  resolvedDate: Date | null;
}): OperationDocument {
  const {
    op,
    targetId,
    contractual,
    collected,
    pending,
    resolvedName,
    resolvedPhone,
    isExp,
    isCancelledOp,
    resolvedDate
  } = params;

  const userIdVal =
    op.userId !== undefined && op.userId !== null
      ? String(op.userId)
      : op.clientId !== undefined && op.clientId !== null
        ? String(op.clientId)
        : null;

  return {
    ...(op as Partial<OperationDocument>),
    id: String(op.id),
    complexId: String(op.complexId || targetId || ''),
    ticketCode: op.ticketCode || String(op.id).slice(0, 8).toUpperCase(),
    operationType: toOperationType(op.operationType, isExp),
    ...(op.bookingId !== undefined && op.bookingId !== null
      ? { bookingId: String(op.bookingId) }
      : {}),
    ...(op.legacySaleId ? { legacySaleId: String(op.legacySaleId) } : {}),
    responsibleType: toResponsibleType(op.responsibleType, Boolean(userIdVal)),
    userId: userIdVal,
    clientId: op.clientId !== undefined && op.clientId !== null ? String(op.clientId) : userIdVal,
    userName: resolvedName,
    clientName: resolvedName,
    ...(resolvedPhone ? { userPhone: resolvedPhone, clientPhone: resolvedPhone } : {}),
    ...(op.supplierId !== undefined ? { supplierId: op.supplierId } : {}),
    ...(op.supplierName !== undefined ? { supplierName: op.supplierName } : {}),
    ...(op.expenseCategoryId !== undefined ? { expenseCategoryId: op.expenseCategoryId } : {}),
    ...(op.expenseCategoryName !== undefined ? { expenseCategoryName: op.expenseCategoryName } : {}),
    ...(op.expenseConceptId !== undefined ? { expenseConceptId: op.expenseConceptId } : {}),
    ...(op.expenseConceptName !== undefined ? { expenseConceptName: op.expenseConceptName } : {}),
    ...(op.entityId !== undefined ? { entityId: op.entityId } : {}),
    ...(op.entityName !== undefined ? { entityName: op.entityName } : {}),
    ...(op.entityType !== undefined ? { entityType: toEntityType(op.entityType) } : {}),
    contractualAmount: contractual,
    totalCollected: collected,
    totalRefunded: Number(op.totalRefunded ?? 0),
    netCollected:
      op.netCollected !== undefined
        ? Number(op.netCollected)
        : Math.max(0, collected - Number(op.totalRefunded ?? 0)),
    retainedAmount: Number(op.retainedAmount ?? 0),
    amountPending: pending,
    paymentStatus: toOperationPaymentStatus(
      op.paymentStatus ? String(op.paymentStatus) : undefined,
      collected,
      contractual,
      isCancelledOp
    ),
    ...(op.status !== undefined ? { status: op.status } : {}),
    currentAccountAssigned: Boolean(op.currentAccountAssigned),
    currentAccountDebtAmount: Number(op.currentAccountDebtAmount ?? pending),
    ...(Array.isArray(op.items) ? { items: cloneOperationItems(op.items) } : {}),
    ...(op.notes !== undefined ? { notes: op.notes } : {}),
    ...(op.metadata ? { metadata: { ...op.metadata } } : {}),
    ...(op.idempotencyKey ? { idempotencyKey: op.idempotencyKey } : {}),
    ...(Array.isArray(op.idempotencyKeys) ? { idempotencyKeys: [...op.idempotencyKeys] } : {}),
    createdAt: op.createdAt ?? resolvedDate ?? null,
    updatedAt: op.updatedAt ?? resolvedDate ?? null,
    createdBy: op.createdBy || 'sistema'
  };
}

export interface DirectOperationsAdapterResult {
  records: UnifiedOperationRecord[];
  processedOpIds: Set<string>;
  processedLegacyIds: Set<string>;
}

export function adaptDirectOperations(params: {
  targetId: string;
  targetIds: ReadonlyArray<string>;
  operations: ReadonlyArray<RawOperationSource>;
  bookingsMap: ReadonlyMap<string, RawBookingSource>;
  resolver: UnifiedClientResolver;
  temporalContext?: TemporalContext;
}): DirectOperationsAdapterResult {
  const {
    targetId,
    targetIds,
    operations,
    bookingsMap,
    resolver,
    temporalContext = DEFAULT_COMPLEX_TIMEZONE
  } = params;
  const tz = resolveTemporalTimeZone(temporalContext);
  const records: UnifiedOperationRecord[] = [];
  const processedOpIds = new Set<string>();
  const processedLegacyIds = new Set<string>();

  for (const op of operations) {
    if (!op || op.id === undefined || op.id === null) continue;
    if (!matchesComplexScope(op, targetIds)) continue;

    const opId = String(op.id);
    processedOpIds.add(opId);
    if (op.legacySaleId) {
      processedLegacyIds.add(String(op.legacySaleId));
    }

    const linkedDoc =
      (op.bookingId !== undefined && op.bookingId !== null
        ? bookingsMap.get(String(op.bookingId))
        : undefined) ||
      bookingsMap.get(opId.replace(/-booking$/, '')) ||
      null;

    const isBooking =
      op.operationType === 'court_booking' ||
      op.operationType === 'booking' ||
      Boolean(op.bookingId) ||
      opId.endsWith('-booking') ||
      Boolean(linkedDoc);

    const bookingDateRaw = isBooking
      ? extractYmdDatePart(linkedDoc?.date) ||
        extractCalendarYmdInTimeZone(linkedDoc?.startTime, tz) ||
        extractCalendarYmdInTimeZone(linkedDoc?.start_time, tz) ||
        extractYmdDatePart(op.bookingDate) ||
        extractYmdDatePart(op.date)
      : null;

    // Precedencia única documentada:
    // createdAt -> effectiveDate -> paidAt -> updatedAt -> bookingDateRaw
    const resolvedDate = resolveFinanceDateFromCandidates([
      op.createdAt,
      op.effectiveDate,
      op.paidAt,
      op.updatedAt,
      bookingDateRaw
    ], tz);

    const concept = resolveOperationConcept(op);
    const resolvedName = resolver.resolveName(op, linkedDoc);
    const resolvedPhone = resolver.resolvePhone
      ? resolver.resolvePhone(op, linkedDoc)
      : defaultResolveClientPhone(op, linkedDoc);
    const isExp = isOperationExpense(op);
    const isCancelledOp = isEntityCancelled(op) || isEntityCancelled(linkedDoc);

    let contractual = Number(op.contractualAmount ?? op.total ?? op.amount ?? op.price ?? 0);
    const collected = Number(op.totalCollected ?? op.amount_paid ?? op.collected ?? op.paid ?? 0);
    let pending = Number(
      op.amountPending ?? op.pending ?? op.debt ?? Math.max(0, contractual - collected)
    );

    if (isCancelledOp) {
      contractual = collected;
      pending = 0;
    }

    const normalizedOriginalDoc = buildOperationOriginalDocCopy({
      op,
      targetId,
      contractual,
      collected,
      pending,
      resolvedName,
      resolvedPhone,
      isExp,
      isCancelledOp,
      resolvedDate: resolvedDate.date
    });

    records.push({
      id: opId,
      complexId: targetId,
      ticketCode: normalizedOriginalDoc.ticketCode,
      date: resolvedDate.date,
      hasValidDate: resolvedDate.hasValidDate,
      hasExplicitTime: resolvedDate.hasExplicitTime,
      bookingDate: bookingDateRaw || undefined,
      concept,
      clientName: resolvedName,
      contractualAmount: contractual,
      totalCollected: collected,
      amountPending: pending,
      paymentStatus: String(op.paymentStatus || normalizedOriginalDoc.paymentStatus),
      status: op.status,
      isExpense: isExp,
      operationType: op.operationType || normalizedOriginalDoc.operationType,
      bookingId: op.bookingId !== undefined && op.bookingId !== null ? String(op.bookingId) : null,
      retainedAmount: normalizedOriginalDoc.retainedAmount,
      netCollected: normalizedOriginalDoc.netCollected,
      sourceKind: 'operation',
      originalDoc: normalizedOriginalDoc
    });
  }

  return {
    records,
    processedOpIds,
    processedLegacyIds
  };
}
