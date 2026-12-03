/**
 * Capa pura de dominio para la unificación de operaciones comerciales de Finanzas.
 * Orquesta adaptadores por fuente (/operations, /transactions, /bookings)
 * y garantiza deduplicación, inmutabilidad y orden descendente determinista.
 */

import type {
  UnifiedOperationRecord,
  UnifyOperationsParams
} from '../types/finance.types';
import {
  adaptDirectOperations
} from './operations/directOperationAdapter';
import {
  adaptLegacyBookingOperations,
  adaptLegacyTransactionOperations
} from './operations/legacyOperationAdapters';
import { buildBookingsLookupMap } from './shared/bookingHelpers';
import { buildClientResolver } from './shared/clientResolution';
import {
  CANCELLED_OPERATION_STATUSES,
  dedupeAndSortFinanceRecords
} from './shared/legacyClassification';

export { CANCELLED_OPERATION_STATUSES };

export function unifyOperations(params: UnifyOperationsParams): UnifiedOperationRecord[] {
  const {
    targetId,
    targetIds,
    operations,
    bookings,
    legacyTransactions = [],
    temporalContext
  } = params;

  const resolver = buildClientResolver(params.clientResolver);
  const bookingsMap = buildBookingsLookupMap(bookings);

  // 1. Operaciones directas de /operations
  const directResult = adaptDirectOperations({
    targetId,
    targetIds,
    operations,
    bookingsMap,
    resolver,
    temporalContext
  });

  // 2. Transacciones históricas de /transactions no migradas ni duplicadas
  const legacyTxRecords = adaptLegacyTransactionOperations({
    targetId,
    targetIds,
    legacyTransactions,
    processedOpIds: directResult.processedOpIds,
    processedLegacyIds: directResult.processedLegacyIds,
    resolver,
    temporalContext
  });

  // 3. Reservas virtuales desde /bookings sin documento en /operations ni en /transactions
  const legacyBookingRecords = adaptLegacyBookingOperations({
    targetId,
    targetIds,
    operations,
    legacyTransactions,
    bookings,
    resolver,
    temporalContext
  });

  // Deduplicación final por id conservando la primera ocurrencia y ordenamiento estable descendente.
  // Los registros sin fecha válida permanecen al final para diagnóstico sin desaparecer.
  return dedupeAndSortFinanceRecords([
    ...directResult.records,
    ...legacyTxRecords,
    ...legacyBookingRecords
  ]);
}
