/**
 * Adaptadores puros para fuentes históricas de movimientos de caja:
 * - `/transactions` (legado) no migradas ni duplicadas.
 * - `_deposit_legacy` desde `/bookings` activos pagados sin operación ni movimiento previo.
 */

import {
  DEFAULT_COMPLEX_TIMEZONE,
  resolveTemporalTimeZone,
  type TemporalContext
} from '../../../../shared/temporal';
import type {
  FinanceCoverageContext,
  RawBookingSource,
  RawLegacyTransactionSource,
  RawMovementSource,
  RawOperationSource,
  StructuredPaymentLine,
  UnifiedClientResolver,
  UnifiedMovementRecord
} from '../../types/finance.types';
import { resolveFinanceDateFromCandidates } from '../dateParsing';
import {
  collectCoveredBookingIds,
  resolveLegacyBookingPaidAmounts
} from '../shared/bookingHelpers';
import { matchesComplexScope } from '../shared/complexScope';
import {
  isEntityCancelled,
  isLegacyExpenseType
} from '../shared/legacyClassification';

function toCoverageIdSet(
  input: ReadonlySet<string> | ReadonlyArray<string> | undefined
): ReadonlySet<string> | null {
  if (!input) return null;
  if (input instanceof Set) return input;
  return new Set(Array.from(input, (id) => String(id)));
}

export function adaptLegacyTransactionMovements(params: {
  targetId: string;
  targetIds: ReadonlyArray<string>;
  operations: ReadonlyArray<RawOperationSource>;
  financialMovements: ReadonlyArray<RawMovementSource>;
  legacyTransactions: ReadonlyArray<RawLegacyTransactionSource>;
  processedMovOperationIds: ReadonlySet<string>;
  resolver: UnifiedClientResolver;
  temporalContext?: TemporalContext;
}): UnifiedMovementRecord[] {
  const {
    targetId,
    targetIds,
    operations,
    financialMovements,
    legacyTransactions,
    processedMovOperationIds,
    resolver,
    temporalContext = DEFAULT_COMPLEX_TIMEZONE
  } = params;
  const tz = resolveTemporalTimeZone(temporalContext);

  const records: UnifiedMovementRecord[] = [];
  const modernOpIds = new Set(
    operations.filter(o => o?.id !== undefined && o?.id !== null).map(o => String(o.id))
  );
  const modernLegacyIds = new Set(
    operations.filter(o => o?.legacySaleId).map(o => String(o.legacySaleId))
  );
  const directMovRefIds = new Set<string>();
  for (const m of financialMovements) {
    if (!m) continue;
    if (m.id !== undefined && m.id !== null) directMovRefIds.add(String(m.id));
    if (m.operationId) directMovRefIds.add(String(m.operationId));
  }

  for (const t of legacyTransactions) {
    if (!t || t.id === undefined || t.id === null) continue;
    if (!matchesComplexScope(t, targetIds)) continue;

    const txId = String(t.id);
    if (
      modernOpIds.has(txId) ||
      modernLegacyIds.has(txId) ||
      processedMovOperationIds.has(txId) ||
      directMovRefIds.has(txId)
    ) {
      continue;
    }

    // Precedencia única documentada: paidAt -> createdAt -> date
    const resolvedDate = resolveFinanceDateFromCandidates([
      t.paidAt,
      t.createdAt,
      t.date
    ], tz);

    const txTypeLower = String(t.type || '').trim().toLowerCase();
    const isVenta = txTypeLower === 'venta' || txTypeLower === 'income';
    const isGasto = isLegacyExpenseType(t.type);
    const flow: 'income' | 'expense' = isGasto ? 'expense' : 'income';
    const resolvedName = resolver.resolveName(t, null);
    const defaultCategory = t.category || (isVenta ? 'Venta Mostrador' : 'Gasto');

    if (Array.isArray(t.payments) && t.payments.length > 0) {
      t.payments.forEach((p, pIdx) => {
        const pAmt = Number(p.amount || 0);
        const pMethodRaw = String(p.method || p.paymentMethod || 'Efectivo');
        if (pAmt > 0 && pMethodRaw !== 'fiado' && pMethodRaw !== 'pending') {
          records.push({
            id: `${txId}_pay_${pIdx}`,
            complexId: targetId,
            date: resolvedDate.date,
            hasValidDate: resolvedDate.hasValidDate,
            hasExplicitTime: resolvedDate.hasExplicitTime,
            flow,
            category: defaultCategory,
            amount: pAmt,
            paymentMethod: pMethodRaw,
            paymentLines: [
              {
                method: pMethodRaw,
                paymentMethod: pMethodRaw,
                amount: pAmt
              }
            ],
            responsibleName: resolvedName,
            operationId: txId,
            bookingId:
              t.bookingId !== undefined && t.bookingId !== null ? String(t.bookingId) : null,
            status: 'completed',
            ticketCode: t.ticketCode || txId.slice(0, 8),
            notes: t.description,
            isLegacy: true,
            sourceKind: 'legacy_transaction'
          });
        }
      });
    } else {
      const tot = Number(t.total ?? t.amount ?? 0);
      let collected = tot;
      if (
        t.paymentStatus === 'fiado' ||
        t.paymentStatus === 'partial' ||
        t.paymentStatus === 'pending' ||
        t.paymentStatus === 'unpaid'
      ) {
        const fiadoAmt = Number(
          t.pendingAmount ?? t.debtAmount ?? (t.paymentStatus === 'unpaid' ? tot : 0)
        );
        collected = Math.max(0, tot - fiadoAmt);
      }

      if (collected > 0) {
        const singleMethod = String(t.paymentMethod || 'Efectivo');
        const lines: StructuredPaymentLine[] =
          singleMethod === 'mixed' && Array.isArray(t.paymentLines) && t.paymentLines.length > 0
            ? t.paymentLines.map(l => ({
                method: String(l.method || l.paymentMethod || 'Efectivo'),
                paymentMethod: String(l.paymentMethod || l.method || 'Efectivo'),
                amount: Number(l.amount || 0)
              }))
            : [
                {
                  method: singleMethod,
                  paymentMethod: singleMethod,
                  amount: collected
                }
              ];

        records.push({
          id: txId,
          complexId: targetId,
          date: resolvedDate.date,
          hasValidDate: resolvedDate.hasValidDate,
          hasExplicitTime: resolvedDate.hasExplicitTime,
          flow,
          category: defaultCategory,
          amount: collected,
          paymentMethod: singleMethod,
          paymentLines: lines,
          responsibleName: resolvedName,
          operationId: txId,
          bookingId:
            t.bookingId !== undefined && t.bookingId !== null ? String(t.bookingId) : null,
          status: 'completed',
          ticketCode: t.ticketCode || txId.slice(0, 8),
          notes: t.description,
          isLegacy: true,
          sourceKind: 'legacy_transaction'
        });
      }
    }
  }

  return records;
}

export function adaptLegacyBookingMovements(params: {
  targetId: string;
  targetIds: ReadonlyArray<string>;
  financialMovements: ReadonlyArray<RawMovementSource>;
  operations: ReadonlyArray<RawOperationSource>;
  bookings: ReadonlyArray<RawBookingSource>;
  resolver: UnifiedClientResolver;
  temporalContext?: TemporalContext;
  coverageContext?: FinanceCoverageContext;
}): UnifiedMovementRecord[] {
  const {
    targetId,
    targetIds,
    financialMovements,
    operations,
    bookings,
    resolver,
    temporalContext = DEFAULT_COMPLEX_TIMEZONE,
    coverageContext
  } = params;
  const tz = resolveTemporalTimeZone(temporalContext);

  const partiallyCoveredBookingSet = toCoverageIdSet(coverageContext?.partiallyCoveredBookingIds);
  const verifiedLegacyBookingSet = toCoverageIdSet(coverageContext?.verifiedLegacyBookingIds);
  const enforceVerifiedBooking = Boolean(
    coverageContext?.hasUnloadedMovements || coverageContext?.hasUnloadedOperations
  );

  const seenBookingMovs = collectCoveredBookingIds([financialMovements, operations]);
  const records: UnifiedMovementRecord[] = [];

  for (const b of bookings) {
    if (!b || b.id === undefined || b.id === null) continue;
    if (!matchesComplexScope(b, targetIds)) continue;

    // Regla unificada con operations.ts: detecta cancelación sobre status, paymentStatus y payment_status.
    if (isEntityCancelled(b)) continue;

    const bId = String(b.id);
    if (seenBookingMovs.has(bId)) continue;
    if (partiallyCoveredBookingSet && partiallyCoveredBookingSet.has(bId)) continue;
    if (enforceVerifiedBooking && !(verifiedLegacyBookingSet && verifiedLegacyBookingSet.has(bId))) {
      continue;
    }

    const { contractualTotal: tot, effectivePaid } = resolveLegacyBookingPaidAmounts(b);

    if (effectivePaid > 0) {
      // Precedencia única normalizada:
      // paidAt -> createdAt -> created_at -> updatedAt -> date -> startTime -> start_time
      const resolvedDate = resolveFinanceDateFromCandidates([
        b.paidAt,
        b.createdAt,
        b.created_at,
        b.updatedAt,
        b.date,
        b.startTime,
        b.start_time
      ], tz);

      const resolvedName = resolver.resolveName(b, null);
      const isFullSettlement = effectivePaid >= tot && tot > 0;
      const courtLabel = b.courtName || b.court_name || 'Cancha';

      records.push({
        id: `${bId}_deposit_legacy`,
        complexId: targetId,
        date: resolvedDate.date,
        hasValidDate: resolvedDate.hasValidDate,
        hasExplicitTime: resolvedDate.hasExplicitTime,
        flow: 'income',
        category: isFullSettlement ? 'booking_settlement' : 'booking_deposit',
        amount: effectivePaid,
        paymentMethod: 'Efectivo',
        paymentLines: [
          {
            method: 'Efectivo',
            paymentMethod: 'Efectivo',
            amount: effectivePaid
          }
        ],
        responsibleName: resolvedName,
        operationId: `${bId}-booking`,
        bookingId: bId,
        status: 'completed',
        ticketCode: `B-${bId.slice(0, 6).toUpperCase()}`,
        notes: `Cobro reserva ${courtLabel}`,
        isLegacy: true,
        sourceKind: 'legacy_booking'
      });
    }
  }

  return records;
}
