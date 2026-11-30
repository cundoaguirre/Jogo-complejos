/**
 * Capa pura de dominio para la unificación de operaciones comerciales de Finanzas.
 *
 * Fuentes integradas (única fuente de verdad para FinanceView y PDF):
 * 1. /operations (operaciones transaccionales directas).
 * 2. /transactions (registro histórico/legado, deduplicado por id y legacySaleId).
 * 3. /bookings (reservas heredadas sin documento equivalente en /operations ni /transactions).
 *
 * Reglas documentadas:
 * - Aislamiento por complejo (compatibilidad histórica): `!complexId || targetIds.includes(complexId)`.
 *   Tolerancia heredada documentada; NO constituye una garantía de aislamiento multi-tenant
 *   por sí misma ni amplía excepciones permisivas.
 * - Fechas: precedencia determinista sin fallback implícito a `new Date()`.
 *   - Operaciones: `createdAt -> effectiveDate -> paidAt -> updatedAt -> bookingDateRaw`.
 *   - Transacciones legado: `paidAt -> createdAt -> date`.
 *   - Reservas virtuales: `createdAt -> created_at -> updatedAt -> date -> startTime -> start_time`.
 * - Cancelaciones: evalúa `paymentStatus`, `op.status` y `linkedDoc.status` (reserva vinculada).
 *   Cuando está cancelada: `contractualAmount = totalCollected` y `amountPending = 0`.
 * - Inmutabilidad: ningún documento de entrada es mutado; `originalDoc` se construye como copia.
 * - Sin dependencias de React ni Firestore.
 */

import type {
  ExpenseEntityType,
  OperationDocument,
  OperationPaymentStatus,
  OperationType
} from '../../../types';
import type {
  RawBookingSource,
  RawLegacyTransactionSource,
  RawOperationItem,
  RawOperationSource,
  UnifiableFinanceDoc,
  UnifiedClientResolver,
  UnifiedOperationRecord,
  UnifyOperationsParams
} from '../types/finance.types';
import {
  extractYmdDatePart,
  resolveFinanceDateFromCandidates
} from './dateParsing';

export const CANCELLED_OPERATION_STATUSES: ReadonlySet<string> = new Set([
  'cancelled_unpaid',
  'cancelled_retained',
  'partial_refunded',
  'fully_refunded',
  'cancelled',
  'cancelado'
]);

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

const GENERIC_CLIENT_NAMES = new Set([
  '',
  'nn',
  'cliente mostrador',
  'anonimo',
  'anónimo',
  'consumidor final'
]);

function matchesComplexScope(
  doc: { complexId?: string | null; complejoId?: string | null },
  targetIds: ReadonlyArray<string>
): boolean {
  const c = doc.complexId || doc.complejoId;
  // Compatibilidad histórica documentada: !complexId || targetIds.includes(complexId).
  // No constituye una garantía de aislamiento multi-tenant ni debe ampliarse.
  if (!c) return true;
  return targetIds.includes(String(c));
}

function defaultResolveClientName(
  doc: UnifiableFinanceDoc,
  linkedDoc?: RawOperationSource | RawBookingSource | null
): string {
  const tryFields = (src: UnifiableFinanceDoc | null | undefined): string | null => {
    if (!src) return null;
    const candidates: Array<unknown> = [
      'clientName' in src ? src.clientName : undefined,
      'userName' in src ? src.userName : undefined,
      'host_name' in src ? src.host_name : undefined,
      'user_name' in src ? src.user_name : undefined,
      'customerName' in src ? src.customerName : undefined,
      'responsibleName' in src ? src.responsibleName : undefined,
      'name' in src ? src.name : undefined
    ];
    for (const val of candidates) {
      if (typeof val === 'string') {
        const trimmed = val.trim();
        if (!GENERIC_CLIENT_NAMES.has(trimmed.toLowerCase())) {
          return trimmed;
        }
      }
    }
    return null;
  };

  return tryFields(doc) || tryFields(linkedDoc) || 'NN';
}

function defaultResolveClientPhone(
  doc: UnifiableFinanceDoc,
  linkedDoc?: RawOperationSource | RawBookingSource | null
): string {
  const tryFields = (src: UnifiableFinanceDoc | null | undefined): string | null => {
    if (!src) return null;
    const candidates: Array<unknown> = [
      'userPhone' in src ? src.userPhone : undefined,
      'clientPhone' in src ? src.clientPhone : undefined,
      'host_phone' in src ? src.host_phone : undefined,
      'phone' in src ? src.phone : undefined
    ];
    for (const val of candidates) {
      if (typeof val === 'string' && val.trim() !== '') {
        return val.trim();
      }
    }
    return null;
  };

  return tryFields(doc) || tryFields(linkedDoc) || '';
}

function toOperationType(raw: string | undefined, isExp: boolean): OperationType {
  if (raw && VALID_OPERATION_TYPES.has(raw as OperationType)) {
    return raw as OperationType;
  }
  return isExp ? 'expense' : 'pos_sale';
}

function toOperationPaymentStatus(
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

function toResponsibleType(
  raw: string | undefined,
  hasUserId: boolean
): 'user' | 'anonymous' | 'supplier' {
  if (raw === 'user' || raw === 'anonymous' || raw === 'supplier') return raw;
  return hasUserId ? 'user' : 'anonymous';
}

function toEntityType(raw: string | null | undefined): ExpenseEntityType | string | null | undefined {
  return raw;
}

function cloneOperationItems(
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
    complexId: String(op.complexId || op.complejoId || targetId || ''),
    ...(op.complejoId ? { complejoId: String(op.complejoId) } : {}),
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

function buildClientResolver(custom?: UnifiedClientResolver): UnifiedClientResolver {
  if (custom) return custom;
  return {
    resolveName: defaultResolveClientName,
    resolvePhone: defaultResolveClientPhone
  };
}

function buildBookingsMap(bookings: ReadonlyArray<RawBookingSource>): Map<string, RawBookingSource> {
  const map = new Map<string, RawBookingSource>();
  for (const b of bookings) {
    if (!b || b.id === undefined || b.id === null) continue;
    const bId = String(b.id);
    map.set(bId, b);
    map.set(`${bId}-booking`, b);
  }
  return map;
}

export function unifyOperations(params: UnifyOperationsParams): UnifiedOperationRecord[] {
  const {
    targetId,
    targetIds,
    operations,
    bookings,
    legacyTransactions = []
  } = params;

  const resolver = buildClientResolver(params.clientResolver);
  const bookingsMap = buildBookingsMap(bookings);
  const list: UnifiedOperationRecord[] = [];
  const processedOpIds = new Set<string>();
  const processedLegacyIds = new Set<string>();

  // 1. Operaciones directas de /operations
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
        extractYmdDatePart(linkedDoc?.startTime) ||
        extractYmdDatePart(linkedDoc?.start_time) ||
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
    ]);

    let concept = 'Venta Mostrador';
    if (op.operationType === 'court_booking' || op.operationType === 'booking') {
      concept = op.notes || 'Alquiler de Cancha';
    } else if (op.operationType === 'expense') {
      concept = op.notes || 'Gasto Operativo';
    } else if (op.operationType === 'purchase') {
      concept = op.notes || 'Compra de Mercadería';
    } else if (op.operationType === 'historical_debt_settlement') {
      concept = 'Abono Deuda Histórica';
    } else if (Array.isArray(op.items) && op.items.length > 0) {
      concept = op.items.map(it => `${Number(it.quantity ?? 1)}x ${String(it.name || '')}`).join(', ');
    }

    const resolvedName = resolver.resolveName(op, linkedDoc);
    const resolvedPhone = resolver.resolvePhone
      ? resolver.resolvePhone(op, linkedDoc)
      : defaultResolveClientPhone(op, linkedDoc);
    const isExp = Boolean(
      op.isExpense ||
      op.operationType === 'expense' ||
      op.operationType === 'purchase' ||
      op.metadata?.isExpense
    );

    const opStatusLower = String(op.status || '').toLowerCase();
    const linkedStatusLower = String(linkedDoc?.status || '').toLowerCase();
    const isCancelledOp =
      CANCELLED_OPERATION_STATUSES.has(String(op.paymentStatus || '')) ||
      opStatusLower === 'cancelado' ||
      opStatusLower === 'cancelled' ||
      linkedStatusLower === 'cancelado' ||
      linkedStatusLower === 'cancelled';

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

    list.push({
      id: opId,
      complexId: targetId,
      complejoId: targetId,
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

  // 2. Transacciones históricas de /transactions no migradas ni duplicadas
  for (const t of legacyTransactions) {
    if (!t || t.id === undefined || t.id === null) continue;
    if (!matchesComplexScope(t, targetIds)) continue;

    const txId = String(t.id);
    if (processedOpIds.has(txId) || processedLegacyIds.has(txId)) continue;

    // Precedencia única documentada: paidAt -> createdAt -> date
    const resolvedDate = resolveFinanceDateFromCandidates([
      t.paidAt,
      t.createdAt,
      t.date
    ]);

    const txTypeLower = String(t.type || '').toLowerCase();
    const isGasto =
      txTypeLower === 'expense' ||
      txTypeLower === 'gasto' ||
      txTypeLower === 'egreso' ||
      txTypeLower === 'purchase' ||
      txTypeLower === 'compra';

    let tot = Number(t.total ?? t.amount ?? 0);
    let collected = tot;
    let pending = 0;
    let statusStr = 'paid';

    if (
      t.paymentStatus === 'fiado' ||
      t.paymentStatus === 'partial' ||
      t.paymentStatus === 'pending' ||
      t.paymentStatus === 'unpaid'
    ) {
      const fiadoAmt = Array.isArray(t.payments)
        ? t.payments
            .filter(p => p.method === 'fiado' || p.method === 'pending')
            .reduce((sum, p) => sum + Number(p.amount || 0), 0)
        : Number(t.pendingAmount ?? t.debtAmount ?? (t.paymentStatus === 'unpaid' ? tot : 0));
      pending = fiadoAmt;
      collected = Math.max(0, tot - pending);
      statusStr = collected >= tot && tot > 0 ? 'paid' : collected > 0 ? 'partial' : 'unpaid';
    }

    const txStatusLower = String(t.status || '').toLowerCase();
    const txPayStatusLower = String(t.paymentStatus || '').toLowerCase();
    const isCancelledTx =
      CANCELLED_OPERATION_STATUSES.has(String(t.paymentStatus || '')) ||
      txStatusLower === 'cancelado' ||
      txStatusLower === 'cancelled' ||
      txPayStatusLower.includes('cancel');

    if (isCancelledTx) {
      collected = Number(t.totalCollected ?? collected);
      tot = collected;
      pending = 0;
      statusStr = 'cancelled';
    }

    let concept = t.category || (isGasto ? 'Gasto' : 'Venta Mostrador');
    if (Array.isArray(t.items) && t.items.length > 0) {
      concept = t.items.map(it => `${Number(it.quantity ?? 1)}x ${String(it.name || '')}`).join(', ');
    }

    const resolvedName = resolver.resolveName(t, null);
    const resolvedPhone = resolver.resolvePhone
      ? resolver.resolvePhone(t, null)
      : defaultResolveClientPhone(t, null);
    const ticketCode = t.ticketCode || txId.slice(0, 8).toUpperCase();
    const userIdVal =
      t.userId !== undefined && t.userId !== null
        ? String(t.userId)
        : t.clientId !== undefined && t.clientId !== null
          ? String(t.clientId)
          : null;

    const virtualOp: OperationDocument = {
      id: txId,
      complexId: targetId,
      complejoId: targetId,
      ticketCode,
      operationType: isGasto ? 'expense' : 'pos_sale',
      ...(t.bookingId !== undefined && t.bookingId !== null
        ? { bookingId: String(t.bookingId) }
        : {}),
      responsibleType: userIdVal ? 'user' : 'anonymous',
      userId: userIdVal,
      clientId: userIdVal,
      userName: resolvedName,
      clientName: resolvedName,
      userPhone: resolvedPhone,
      clientPhone: resolvedPhone,
      contractualAmount: tot,
      totalCollected: collected,
      totalRefunded: 0,
      netCollected: collected,
      retainedAmount: Number(t.retainedAmount ?? 0),
      amountPending: pending,
      paymentStatus: toOperationPaymentStatus(statusStr, collected, tot, isCancelledTx),
      ...(isCancelledTx ? { status: 'cancelado' } : {}),
      currentAccountAssigned: pending > 0,
      currentAccountDebtAmount: pending,
      ...(Array.isArray(t.items) ? { items: cloneOperationItems(t.items) } : {}),
      notes: t.description || '',
      createdAt: resolvedDate.date,
      updatedAt: resolvedDate.date,
      createdBy: 'histórico'
    };

    list.push({
      id: txId,
      complexId: targetId,
      complejoId: targetId,
      ticketCode,
      date: resolvedDate.date,
      hasValidDate: resolvedDate.hasValidDate,
      hasExplicitTime: resolvedDate.hasExplicitTime,
      concept,
      clientName: resolvedName,
      contractualAmount: tot,
      totalCollected: collected,
      amountPending: pending,
      paymentStatus: statusStr,
      status: virtualOp.status,
      isExpense: isGasto,
      operationType: virtualOp.operationType,
      bookingId: t.bookingId !== undefined && t.bookingId !== null ? String(t.bookingId) : null,
      retainedAmount: virtualOp.retainedAmount,
      netCollected: virtualOp.netCollected,
      isLegacy: true,
      sourceKind: 'legacy_transaction',
      originalDoc: virtualOp
    });
  }

  // 3. Reservas virtuales desde /bookings sin documento en /operations ni en /transactions
  const existingBookingIds = new Set<string>();
  for (const o of operations) {
    if (!o) continue;
    const opIdStr = String(o.id || '');
    if (o.bookingId !== undefined && o.bookingId !== null && String(o.bookingId) !== '') {
      existingBookingIds.add(String(o.bookingId));
    } else if (opIdStr.endsWith('-booking')) {
      existingBookingIds.add(opIdStr.replace(/-booking$/, ''));
    }
  }
  for (const t of legacyTransactions) {
    if (!t) continue;
    const txIdStr = String(t.id || '');
    if (t.bookingId !== undefined && t.bookingId !== null && String(t.bookingId) !== '') {
      existingBookingIds.add(String(t.bookingId));
    } else if (txIdStr.endsWith('-booking')) {
      existingBookingIds.add(txIdStr.replace(/-booking$/, ''));
    }
  }

  for (const b of bookings) {
    if (!b || b.id === undefined || b.id === null) continue;
    if (!matchesComplexScope(b, targetIds)) continue;

    const bId = String(b.id);
    if (existingBookingIds.has(bId)) continue;

    const bStatus = String(b.status || '').toLowerCase();
    const bPayStatus = String(b.payment_status || b.paymentStatus || '').toLowerCase();
    const isCancelledBooking =
      bStatus === 'cancelado' ||
      bStatus === 'cancelled' ||
      bPayStatus.includes('cancel');

    // Precedencia única normalizada para reservas virtuales:
    // createdAt -> created_at -> updatedAt -> date -> startTime -> start_time
    const resolvedDate = resolveFinanceDateFromCandidates([
      b.createdAt,
      b.created_at,
      b.updatedAt,
      b.date,
      b.startTime,
      b.start_time
    ]);

    const rawTot = Number(b.price || b.price_total || 0);
    const isPaid =
      b.payment_status === 'paid' ||
      b.paymentStatus === 'paid' ||
      b.payment_status === 'pagado';
    const rawPaid = Number(b.amount_paid ?? b.deposit ?? 0);
    const paid = isPaid ? (rawPaid > 0 ? Math.max(rawPaid, rawTot) : rawTot) : rawPaid;

    const tot = isCancelledBooking ? paid : rawTot;
    const pending = isCancelledBooking ? 0 : Math.max(0, tot - paid);
    const statusStr = isCancelledBooking
      ? 'cancelled'
      : paid >= tot && tot > 0
        ? 'paid'
        : paid > 0
          ? 'partial'
          : 'unpaid';

    const resolvedName = resolver.resolveName(b, null);
    const resolvedPhone = resolver.resolvePhone
      ? resolver.resolvePhone(b, null)
      : defaultResolveClientPhone(b, null);
    const courtLabel = b.courtName || b.court_name || 'Cancha';
    const ticketCode = `B-${bId.slice(0, 6).toUpperCase()}`;
    const userIdVal =
      b.userId !== undefined && b.userId !== null
        ? String(b.userId)
        : b.clientId !== undefined && b.clientId !== null
          ? String(b.clientId)
          : null;

    const virtualBookingOp: OperationDocument = {
      id: `${bId}-booking`,
      complexId: targetId,
      complejoId: targetId,
      ticketCode,
      operationType: 'court_booking',
      bookingId: bId,
      responsibleType: userIdVal ? 'user' : 'anonymous',
      userId: userIdVal,
      clientId: userIdVal,
      userName: resolvedName,
      clientName: resolvedName,
      userPhone: resolvedPhone,
      clientPhone: resolvedPhone,
      contractualAmount: tot,
      totalCollected: paid,
      totalRefunded: Number(b.totalRefunded ?? 0),
      netCollected: paid,
      retainedAmount: Number(b.retainedAmount ?? 0),
      amountPending: pending,
      paymentStatus: toOperationPaymentStatus(undefined, paid, tot, isCancelledBooking),
      ...(isCancelledBooking ? { status: 'cancelado' } : b.status ? { status: b.status } : {}),
      currentAccountAssigned: false,
      currentAccountDebtAmount: 0,
      notes: `Reserva Cancha: ${courtLabel}`,
      createdAt: resolvedDate.date,
      updatedAt: resolvedDate.date,
      createdBy: 'sistema'
    };

    const bDateStr =
      extractYmdDatePart(b.date) ||
      extractYmdDatePart(b.start_time) ||
      extractYmdDatePart(b.startTime) ||
      undefined;

    list.push({
      id: `${bId}-booking`,
      complexId: targetId,
      complejoId: targetId,
      ticketCode,
      date: resolvedDate.date,
      hasValidDate: resolvedDate.hasValidDate,
      hasExplicitTime: resolvedDate.hasExplicitTime,
      bookingDate: bDateStr,
      concept: `Alquiler Cancha (${courtLabel})`,
      clientName: resolvedName,
      contractualAmount: tot,
      totalCollected: paid,
      amountPending: pending,
      paymentStatus: statusStr,
      status: virtualBookingOp.status,
      isExpense: false,
      operationType: 'court_booking',
      bookingId: bId,
      retainedAmount: virtualBookingOp.retainedAmount,
      netCollected: virtualBookingOp.netCollected,
      sourceKind: 'legacy_booking',
      originalDoc: virtualBookingOp
    });
  }

  // Deduplicación final por id conservando la primera ocurrencia y ordenamiento estable descendente.
  // Los registros sin fecha válida permanecen al final para diagnóstico sin desaparecer.
  const uniqueOpsMap = new Map<string, UnifiedOperationRecord>();
  for (const item of list) {
    if (!uniqueOpsMap.has(item.id)) {
      uniqueOpsMap.set(item.id, item);
    }
  }

  return Array.from(uniqueOpsMap.values()).sort((a, b) => {
    if (a.date && b.date) {
      return b.date.getTime() - a.date.getTime();
    }
    if (a.date && !b.date) return -1;
    if (!a.date && b.date) return 1;
    return 0;
  });
}
