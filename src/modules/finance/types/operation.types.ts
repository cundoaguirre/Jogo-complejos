/**
 * Contratos de unificación de operaciones comerciales (compatibles con financialMath.ts).
 */

import type { OperationDocument } from '../../../types';
import type { UnifiedFinancialOperationInput } from '../../../lib/financialMath';
import type { TemporalContext } from '../../../shared/temporal';
import type {
  RawBookingSource,
  RawLegacyTransactionSource,
  RawOperationSource,
  UnifiedClientResolver,
  UnifiedSourceKind
} from './source.types';

export interface UnifyOperationsParams {
  targetId: string;
  targetIds: string[];
  operations: RawOperationSource[];
  bookings: RawBookingSource[];
  legacyTransactions?: RawLegacyTransactionSource[];
  clientResolver?: UnifiedClientResolver;
  temporalContext?: TemporalContext;
}

export interface UnifiedOperationRecord extends UnifiedFinancialOperationInput {
  ticketCode: string;
  date: Date | null;
  hasValidDate: boolean;
  hasExplicitTime: boolean;
  bookingDate?: string;
  concept: string;
  clientName: string;
  status?: string;
  isLegacy?: boolean;
  sourceKind: UnifiedSourceKind;
  originalDoc: OperationDocument;
}
