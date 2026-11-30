/**
 * Tipos de dominio, período y unificación del módulo de Finanzas.
 * Capa pura independiente de React y Firestore.
 */

import type {
  FinancialMovementCategory,
  FinancialMovementFlow,
  FinancialPaymentMethod,
  OperationDocument,
  OperationPaymentStatus,
  OperationType
} from '../../../types';
import type {
  UnifiedFinancialMovementInput,
  UnifiedFinancialOperationInput
} from '../../../lib/financialMath';

export type FinancePeriod =
  | 'today'
  | 'this_week'
  | 'last_week'
  | 'this_month'
  | 'last_month';

export interface FinancePeriodOption {
  id: FinancePeriod;
  label: string;
}

export interface DateRange {
  start: Date;
  end: Date;
}

export interface FinancePeriodRange {
  current: DateRange;
  previous: DateRange;
  compareLabel: string;
}

export interface FinanceTrendResult {
  pct: string;
  isUp: boolean;
  rawPct: number;
}

// ============================================================================
// Contratos de fechas
// ============================================================================

export interface FirestoreTimestampLike {
  toDate?: () => Date;
  seconds?: number;
  nanoseconds?: number;
}

export type RawDateValue =
  | Date
  | string
  | number
  | FirestoreTimestampLike
  | null
  | undefined;

export interface ParsedFinanceDate {
  date: Date;
  hasExplicitTime: boolean;
}

export interface ResolvedFinanceDate {
  date: Date | null;
  hasValidDate: boolean;
  hasExplicitTime: boolean;
}

// ============================================================================
// Contratos de entradas históricas y actuales (sin `any` indiscriminado)
// ============================================================================

export interface RawPaymentLine {
  method?: FinancialPaymentMethod | string;
  paymentMethod?: FinancialPaymentMethod | string;
  amount?: number | string;
  notes?: string;
}

export interface StructuredPaymentLine {
  method: FinancialPaymentMethod | string;
  paymentMethod?: FinancialPaymentMethod | string;
  amount: number;
}

export interface RawOperationItem {
  id?: string;
  productId?: string;
  name?: string;
  quantity?: number;
  unitPrice?: number;
  subtotal?: number;
  unitCost?: number;
  totalCost?: number;
  profit?: number;
  category?: string;
}

export interface RawOperationMetadata {
  isExpense?: boolean;
  courtName?: string;
  courtId?: string | number;
  category?: string;
  rubro?: string;
  purchasePlace?: string;
  obligationId?: string;
  [key: string]: unknown;
}

export interface RawOperationSource {
  id: string;
  complexId?: string | null;
  complejoId?: string | null;
  ticketCode?: string;
  operationType?: OperationType | string;
  bookingId?: string | number | null;
  legacySaleId?: string | null;
  responsibleType?: 'user' | 'anonymous' | 'supplier' | string;
  userId?: string | number | null;
  clientId?: string | number | null;
  host_id?: string | number | null;
  user_id?: string | number | null;
  canonicalId?: string | null;
  canonicalUserId?: string | null;
  historicalId?: string | null;
  historicalIds?: Array<string | number>;
  userName?: string;
  clientName?: string;
  customerName?: string;
  host_name?: string;
  user_name?: string;
  responsibleName?: string;
  name?: string;
  userPhone?: string;
  clientPhone?: string;
  host_phone?: string;
  phone?: string;
  userEmail?: string;
  clientEmail?: string;
  email?: string;
  supplierId?: string | null;
  supplierName?: string | null;
  supplier?: string | null;
  entityId?: string | null;
  entityName?: string | null;
  entityType?: string | null;
  expenseCategoryId?: string | null;
  expenseCategoryName?: string | null;
  expenseConceptId?: string | null;
  expenseConceptName?: string | null;
  contractualAmount?: number | string;
  total?: number | string;
  amount?: number | string;
  price?: number | string;
  totalCollected?: number | string;
  amount_paid?: number | string;
  collected?: number | string;
  paid?: number | string;
  totalRefunded?: number | string;
  netCollected?: number | string;
  retainedAmount?: number | string;
  amountPending?: number | string;
  pending?: number | string;
  debt?: number | string;
  paymentStatus?: OperationPaymentStatus | string;
  status?: string;
  isExpense?: boolean;
  paymentMethod?: FinancialPaymentMethod | string;
  paymentLines?: RawPaymentLine[];
  currentAccountAssigned?: boolean;
  currentAccountDebtAmount?: number | string;
  items?: RawOperationItem[];
  notes?: string;
  concept?: string;
  description?: string;
  courtName?: string;
  courtId?: string | number;
  bookingDate?: RawDateValue;
  date?: RawDateValue;
  effectiveDate?: RawDateValue;
  paidAt?: RawDateValue;
  createdAt?: RawDateValue;
  updatedAt?: RawDateValue;
  createdBy?: string;
  idempotencyKey?: string;
  idempotencyKeys?: string[];
  metadata?: RawOperationMetadata;
}

export interface RawMovementSource {
  id: string;
  complexId?: string | null;
  complejoId?: string | null;
  operationId?: string | null;
  bookingId?: string | number | null;
  ticketCode?: string;
  idempotencyKey?: string;
  flow?: FinancialMovementFlow | string;
  category?: FinancialMovementCategory | string;
  amount?: number | string;
  paymentMethod?: FinancialPaymentMethod | string;
  paymentLines?: RawPaymentLine[];
  effectiveDate?: RawDateValue;
  paidAt?: RawDateValue;
  createdAt?: RawDateValue;
  updatedAt?: RawDateValue;
  date?: RawDateValue;
  status?: string;
  userId?: string | number | null;
  clientId?: string | number | null;
  host_id?: string | number | null;
  user_id?: string | number | null;
  canonicalId?: string | null;
  canonicalUserId?: string | null;
  historicalId?: string | null;
  historicalIds?: Array<string | number>;
  responsibleName?: string;
  userName?: string;
  clientName?: string;
  customerName?: string;
  host_name?: string;
  user_name?: string;
  name?: string;
  userPhone?: string;
  clientPhone?: string;
  host_phone?: string;
  phone?: string;
  userEmail?: string;
  clientEmail?: string;
  email?: string;
  clearedCurrentAccountDebt?: number;
  notes?: string;
  expenseCategoryId?: string | null;
  expenseCategoryName?: string | null;
  expenseConceptId?: string | null;
  expenseConceptName?: string | null;
  entityId?: string | null;
  entityName?: string | null;
  entityType?: string | null;
  operatorId?: string;
}

export interface RawLegacyTransactionSource {
  id: string;
  complexId?: string | null;
  complejoId?: string | null;
  type?: string;
  category?: string;
  description?: string;
  ticketCode?: string;
  bookingId?: string | number | null;
  operationId?: string | null;
  total?: number | string;
  amount?: number | string;
  totalCollected?: number | string;
  pendingAmount?: number | string;
  debtAmount?: number | string;
  retainedAmount?: number | string;
  paymentStatus?: string;
  status?: string;
  paymentMethod?: FinancialPaymentMethod | string;
  payments?: RawPaymentLine[];
  paymentLines?: RawPaymentLine[];
  items?: RawOperationItem[];
  userId?: string | number | null;
  clientId?: string | number | null;
  host_id?: string | number | null;
  user_id?: string | number | null;
  canonicalId?: string | null;
  canonicalUserId?: string | null;
  historicalId?: string | null;
  historicalIds?: Array<string | number>;
  userName?: string;
  clientName?: string;
  customerName?: string;
  host_name?: string;
  user_name?: string;
  responsibleName?: string;
  name?: string;
  userPhone?: string;
  clientPhone?: string;
  host_phone?: string;
  phone?: string;
  paidAt?: RawDateValue;
  createdAt?: RawDateValue;
  date?: RawDateValue;
}

export interface RawBookingSource {
  id: string | number;
  complexId?: string | null;
  complejoId?: string | null;
  status?: string;
  payment_status?: string;
  paymentStatus?: string;
  price?: number | string;
  price_total?: number | string;
  amount_paid?: number | string;
  deposit?: number | string;
  totalRefunded?: number | string;
  retainedAmount?: number | string;
  date?: RawDateValue;
  startTime?: RawDateValue;
  start_time?: RawDateValue;
  endTime?: RawDateValue;
  end_time?: RawDateValue;
  paidAt?: RawDateValue;
  createdAt?: RawDateValue;
  created_at?: RawDateValue;
  updatedAt?: RawDateValue;
  courtName?: string;
  court_name?: string;
  court?: string;
  courtId?: string | number;
  court_id?: string | number;
  userId?: string | number | null;
  clientId?: string | number | null;
  host_id?: string | number | null;
  user_id?: string | number | null;
  canonicalId?: string | null;
  canonicalUserId?: string | null;
  historicalId?: string | null;
  historicalIds?: Array<string | number>;
  userName?: string;
  clientName?: string;
  host_name?: string;
  user_name?: string;
  responsibleName?: string;
  name?: string;
  userPhone?: string;
  clientPhone?: string;
  host_phone?: string;
  phone?: string;
  userEmail?: string;
  clientEmail?: string;
  email?: string;
  notes?: string;
}

// ============================================================================
// Contratos de unificación (salida compatible con financialMath.ts)
// ============================================================================

export type UnifiedSourceKind =
  | 'operation'
  | 'financial_movement'
  | 'auto_from_operation'
  | 'legacy_transaction'
  | 'legacy_booking';

export type UnifiableFinanceDoc =
  | RawOperationSource
  | RawMovementSource
  | RawLegacyTransactionSource
  | RawBookingSource;

export interface UnifiedClientResolver {
  resolveName: (
    doc: UnifiableFinanceDoc,
    linkedDoc?: RawOperationSource | RawBookingSource | null
  ) => string;
  resolvePhone?: (
    doc: UnifiableFinanceDoc,
    linkedDoc?: RawOperationSource | RawBookingSource | null
  ) => string;
}

export interface UnifyOperationsParams {
  targetId: string;
  targetIds: string[];
  operations: RawOperationSource[];
  bookings: RawBookingSource[];
  legacyTransactions?: RawLegacyTransactionSource[];
  clientResolver?: UnifiedClientResolver;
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

export interface UnifyMovementsParams {
  targetId: string;
  targetIds: string[];
  financialMovements: RawMovementSource[];
  operations?: RawOperationSource[];
  legacyTransactions?: RawLegacyTransactionSource[];
  bookings?: RawBookingSource[];
  clientResolver?: UnifiedClientResolver;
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
