/**
 * Contratos de unificación de movimientos reales de caja (compatibles con financialMath.ts).
 */

import type { UnifiedFinancialMovementInput } from '../../../lib/financialMath';
import type { TemporalContext } from '../../../shared/temporal';
import type {
  RawBookingSource,
  RawLegacyTransactionSource,
  RawMovementSource,
  RawOperationSource,
  StructuredPaymentLine,
  UnifiedClientResolver,
  UnifiedSourceKind
} from './source.types';

export interface FinanceCoverageContext {
  hasUnloadedMovements?: boolean;
  hasUnloadedOperations?: boolean;
  verifiedMovementOperationIds?: ReadonlySet<string> | ReadonlyArray<string>;
  partiallyCoveredOperationIds?: ReadonlySet<string> | ReadonlyArray<string>;
  verifiedLegacyBookingIds?: ReadonlySet<string> | ReadonlyArray<string>;
  partiallyCoveredBookingIds?: ReadonlySet<string> | ReadonlyArray<string>;
}

export interface UnifyMovementsParams {
  targetId: string;
  targetIds: string[];
  financialMovements: RawMovementSource[];
  operations?: RawOperationSource[];
  legacyTransactions?: RawLegacyTransactionSource[];
  bookings?: RawBookingSource[];
  clientResolver?: UnifiedClientResolver;
  temporalContext?: TemporalContext;
  coverageContext?: FinanceCoverageContext;
}

export interface UnifiedMovementRecord extends UnifiedFinancialMovementInput {
  date: Date | null;
  hasValidDate: boolean;
  hasExplicitTime: boolean;
  category: string;
  paymentMethod: string;
  paymentLines: StructuredPaymentLine[];
  responsibleName: string;
  ticketCode?: string;
  notes?: string;
  isLegacy?: boolean;
  sourceKind: UnifiedSourceKind;
  originalDoc?: RawMovementSource | RawOperationSource;
}
