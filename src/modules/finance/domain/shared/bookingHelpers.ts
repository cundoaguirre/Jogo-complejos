/**
 * Helpers puros compartidos para indexación de operaciones/reservas,
 * cobertura de IDs de reserva y cálculo de cobros heredados en reservas.
 */

import type { RawBookingSource, RawOperationSource } from '../../types/finance.types';

export function buildBookingsLookupMap(
  bookings: ReadonlyArray<RawBookingSource>
): Map<string, RawBookingSource> {
  const map = new Map<string, RawBookingSource>();
  for (const b of bookings) {
    if (!b || b.id === undefined || b.id === null) continue;
    const bId = String(b.id);
    map.set(bId, b);
    map.set(`${bId}-booking`, b);
  }
  return map;
}

export function buildOperationsLookupMap(
  operations: ReadonlyArray<RawOperationSource>
): Map<string, RawOperationSource> {
  const map = new Map<string, RawOperationSource>();
  for (const op of operations) {
    if (!op || op.id === undefined || op.id === null) continue;
    const opId = String(op.id);
    map.set(opId, op);
    if (op.ticketCode) map.set(String(op.ticketCode), op);
    if (op.bookingId !== undefined && op.bookingId !== null) {
      const bId = String(op.bookingId);
      map.set(bId, op);
      map.set(`${bId}-booking`, op);
    }
    if (op.legacySaleId) map.set(String(op.legacySaleId), op);
  }
  return map;
}

/**
 * Recolecta los IDs de reservas ya cubiertos por documentos vinculados
 * (por ejemplo /operations, /financial_movements o /transactions).
 */
export function collectCoveredBookingIds(
  sources: ReadonlyArray<
    ReadonlyArray<{
      id?: string | number | null;
      bookingId?: string | number | null;
      operationId?: string | null;
    }>
  >
): Set<string> {
  const covered = new Set<string>();
  for (const collection of sources) {
    for (const item of collection) {
      if (!item) continue;
      if (item.bookingId !== undefined && item.bookingId !== null && String(item.bookingId) !== '') {
        covered.add(String(item.bookingId));
        continue;
      }
      const opRef = item.operationId ? String(item.operationId) : item.id ? String(item.id) : '';
      if (opRef.endsWith('-booking')) {
        covered.add(opRef.replace(/-booking$/, ''));
      }
    }
  }
  return covered;
}

export function resolveLegacyBookingPaidAmounts(b: RawBookingSource): {
  contractualTotal: number;
  effectivePaid: number;
} {
  const contractualTotal = Number(b.price || b.price_total || 0);
  const isPaid =
    b.payment_status === 'paid' ||
    b.paymentStatus === 'paid' ||
    b.payment_status === 'pagado';
  const rawPaid = Number(b.amount_paid ?? b.deposit ?? 0);
  const effectivePaid = isPaid
    ? rawPaid > 0
      ? Math.max(rawPaid, contractualTotal)
      : contractualTotal
    : rawPaid;

  return {
    contractualTotal,
    effectivePaid
  };
}
