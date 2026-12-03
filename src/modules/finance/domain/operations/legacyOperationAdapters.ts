/**
 * Adaptadores puros para fuentes históricas en la unificación de operaciones:
 * - `/transactions` (legado) no migradas ni duplicadas.
 * - `/bookings` (reservas virtuales heredadas) sin operación ni transacción equivalente.
 */

import {
  DEFAULT_COMPLEX_TIMEZONE,
  extractCalendarYmdInTimeZone,
  resolveTemporalTimeZone,
  type TemporalContext
} from '../../../../shared/temporal';
import type { OperationDocument } from '../../../../types';
import type {
  RawBookingSource,
  RawLegacyTransactionSource,
  RawOperationSource,
  UnifiedClientResolver,
  UnifiedOperationRecord
} from '../../types/finance.types';
import {
  extractYmdDatePart,
  resolveFinanceDateFromCandidates
} from '../dateParsing';
import {
  collectCoveredBookingIds,
  resolveLegacyBookingPaidAmounts
} from '../shared/bookingHelpers';
import { defaultResolveClientPhone } from '../shared/clientResolution';
import { matchesComplexScope } from '../shared/complexScope';
import {
  isEntityCancelled,
  isLegacyExpenseType
} from '../shared/legacyClassification';
import {
  cloneOperationItems,
  toOperationPaymentStatus
} from './directOperationAdapter';

export function adaptLegacyTransactionOperations(params: {
  targetId: string;
  targetIds: ReadonlyArray<string>;
  legacyTransactions: ReadonlyArray<RawLegacyTransactionSource>;
  processedOpIds: ReadonlySet<string>;
  processedLegacyIds: ReadonlySet<string>;
  resolver: UnifiedClientResolver;
  temporalContext?: TemporalContext;
}): UnifiedOperationRecord[] {
  const {
    targetId,
    targetIds,
    legacyTransactions,
    processedOpIds,
    processedLegacyIds,
    resolver,
    temporalContext = DEFAULT_COMPLEX_TIMEZONE
  } = params;
  const tz = resolveTemporalTimeZone(temporalContext);
  const records: UnifiedOperationRecord[] = [];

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
    ], tz);

    const isGasto = isLegacyExpenseType(t.type);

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

    const isCancelledTx = isEntityCancelled(t);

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

    records.push({
      id: txId,
      complexId: targetId,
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

  return records;
}

export function adaptLegacyBookingOperations(params: {
  targetId: string;
  targetIds: ReadonlyArray<string>;
  operations: ReadonlyArray<RawOperationSource>;
  legacyTransactions: ReadonlyArray<RawLegacyTransactionSource>;
  bookings: ReadonlyArray<RawBookingSource>;
  resolver: UnifiedClientResolver;
  temporalContext?: TemporalContext;
}): UnifiedOperationRecord[] {
  const {
    targetId,
    targetIds,
    operations,
    legacyTransactions,
    bookings,
    resolver,
    temporalContext = DEFAULT_COMPLEX_TIMEZONE
  } = params;
  const tz = resolveTemporalTimeZone(temporalContext);

  const existingBookingIds = collectCoveredBookingIds([operations, legacyTransactions]);
  const records: UnifiedOperationRecord[] = [];

  for (const b of bookings) {
    if (!b || b.id === undefined || b.id === null) continue;
    if (!matchesComplexScope(b, targetIds)) continue;

    const bId = String(b.id);
    if (existingBookingIds.has(bId)) continue;

    const isCancelledBooking = isEntityCancelled(b);

    // Precedencia única normalizada para reservas virtuales:
    // createdAt -> created_at -> updatedAt -> date -> startTime -> start_time
    const resolvedDate = resolveFinanceDateFromCandidates([
      b.createdAt,
      b.created_at,
      b.updatedAt,
      b.date,
      b.startTime,
      b.start_time
    ], tz);

    const { contractualTotal: rawTot, effectivePaid: paid } = resolveLegacyBookingPaidAmounts(b);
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
      extractCalendarYmdInTimeZone(b.start_time, tz) ||
      extractCalendarYmdInTimeZone(b.startTime, tz) ||
      undefined;

    records.push({
      id: `${bId}-booking`,
      complexId: targetId,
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

  return records;
}
