/**
 * Reglas unificadas de clasificación histórica (gastos/compras),
 * detección consistente de cancelaciones y deduplicación/ordenamiento determinista.
 */

import type { RawOperationSource } from '../../types/finance.types';

export const CANCELLED_OPERATION_STATUSES: ReadonlySet<string> = new Set([
  'cancelled_unpaid',
  'cancelled_retained',
  'partial_refunded',
  'fully_refunded',
  'cancelled',
  'cancelado'
]);

const LEGACY_EXPENSE_TYPES: ReadonlySet<string> = new Set([
  'expense',
  'gasto',
  'egreso',
  'purchase',
  'compra'
]);

function normalizeToken(val: unknown): string {
  return typeof val === 'string' ? val.trim().toLowerCase() : '';
}

export function isStatusCancelled(status: unknown): boolean {
  const s = normalizeToken(status);
  return s === 'cancelado' || s === 'cancelled';
}

export function isPaymentStatusCancelled(paymentStatus: unknown): boolean {
  const p = normalizeToken(paymentStatus);
  if (!p) return false;
  return CANCELLED_OPERATION_STATUSES.has(p) || p.includes('cancel');
}

export interface CancellableDocLike {
  status?: unknown;
  paymentStatus?: unknown;
  payment_status?: unknown;
}

/**
 * Regla única compartida de detección de cancelación sobre status, paymentStatus y payment_status.
 * Tolera diferencias de mayúsculas, minúsculas y espacios sin alterar cobros reales de caja.
 */
export function isEntityCancelled(doc: CancellableDocLike | null | undefined): boolean {
  if (!doc) return false;
  return (
    isStatusCancelled(doc.status) ||
    isPaymentStatusCancelled(doc.paymentStatus) ||
    isPaymentStatusCancelled(doc.payment_status)
  );
}

export function isLegacyExpenseType(rawType: unknown): boolean {
  return LEGACY_EXPENSE_TYPES.has(normalizeToken(rawType));
}

export function isOperationExpense(op: RawOperationSource): boolean {
  return Boolean(
    op.isExpense ||
      op.operationType === 'expense' ||
      op.operationType === 'purchase' ||
      op.metadata?.isExpense
  );
}

/**
 * Deduplica por `id` conservando la primera ocurrencia y ordena de forma descendente por fecha.
 * Los registros sin fecha válida (`date === null`) quedan al final para diagnóstico sin desaparecer.
 */
export function dedupeAndSortFinanceRecords<T extends { id: string; date: Date | null }>(
  records: ReadonlyArray<T>
): T[] {
  const uniqueMap = new Map<string, T>();
  for (const item of records) {
    if (!uniqueMap.has(item.id)) {
      uniqueMap.set(item.id, item);
    }
  }

  return Array.from(uniqueMap.values()).sort((a, b) => {
    if (a.date && b.date) {
      return b.date.getTime() - a.date.getTime();
    }
    if (a.date && !b.date) return -1;
    if (!a.date && b.date) return 1;
    return 0;
  });
}
