/**
 * Capa pura de dominio para la unificación de movimientos reales de caja.
 * Orquesta adaptadores por fuente (/financial_movements, _mov_auto, /transactions, _deposit_legacy)
 * y garantiza deduplicación, inmutabilidad y orden descendente determinista.
 */

import type {
  UnifiedMovementRecord,
  UnifyMovementsParams
} from '../types/finance.types';
import {
  adaptAutoMovementsFromOperations,
  adaptDirectMovements,
  normalizeFlow
} from './movements/directMovementAdapter';
import {
  adaptLegacyBookingMovements,
  adaptLegacyTransactionMovements
} from './movements/legacyMovementAdapters';
import {
  buildBookingsLookupMap,
  buildOperationsLookupMap
} from './shared/bookingHelpers';
import { buildClientResolver } from './shared/clientResolution';
import { dedupeAndSortFinanceRecords } from './shared/legacyClassification';

export { normalizeFlow };

export function unifyMovements(params: UnifyMovementsParams): UnifiedMovementRecord[] {
  const {
    targetId,
    targetIds,
    financialMovements,
    operations = [],
    legacyTransactions = [],
    bookings = [],
    temporalContext,
    coverageContext
  } = params;

  const resolver = buildClientResolver(params.clientResolver);
  const operationsMap = buildOperationsLookupMap(operations);
  const bookingsMap = buildBookingsLookupMap(bookings);

  // 1.1 Movimientos reales de /financial_movements
  const directResult = adaptDirectMovements({
    targetId,
    targetIds,
    financialMovements,
    operationsMap,
    bookingsMap,
    resolver,
    temporalContext
  });

  // 1.2 Movimientos sintetizados (_mov_auto) desde /operations con cobro/pago real sin movimiento explícito
  const autoMovRecords = adaptAutoMovementsFromOperations({
    targetId,
    targetIds,
    operations,
    bookingsMap,
    processedMovOperationIds: directResult.processedMovOperationIds,
    resolver,
    temporalContext,
    coverageContext
  });

  // 1.3 Movimientos históricos de /transactions no duplicados
  const legacyTxRecords = adaptLegacyTransactionMovements({
    targetId,
    targetIds,
    operations,
    financialMovements,
    legacyTransactions,
    processedMovOperationIds: directResult.processedMovOperationIds,
    resolver,
    temporalContext
  });

  // 1.4 Cobros heredados (_deposit_legacy) de /bookings sin movimiento ni operación previa
  const legacyBookingRecords = adaptLegacyBookingMovements({
    targetId,
    targetIds,
    financialMovements,
    operations,
    bookings,
    resolver,
    temporalContext,
    coverageContext
  });

  // Deduplicación final por id conservando primera ocurrencia y orden descendente determinista.
  return dedupeAndSortFinanceRecords([
    ...directResult.records,
    ...autoMovRecords,
    ...legacyTxRecords,
    ...legacyBookingRecords
  ]);
}
