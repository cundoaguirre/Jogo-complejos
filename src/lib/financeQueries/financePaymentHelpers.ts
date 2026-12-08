import type {
  FinancialMovementCategory,
  FinancialMovementDocument,
  FinancialMovementFlow,
  FinancialPaymentMethod,
  OperationType,
} from '../../types';

export const NON_MONETARY_PAYMENT_METHODS = new Set([
  'pendiente',
  'pending',
  'fiado',
  'cuenta corriente',
  'cuenta_corriente',
  'cta cte',
  'cta. cte.',
  'ctacte',
  'account',
  'unpaid',
  'other',
  'otro',
  'ninguno',
  'none',
]);

export function normalizeMonetaryPaymentMethod(
  rawMethod?: string | null
): FinancialPaymentMethod | null {
  const m = String(rawMethod || '').toLowerCase().trim();
  if (!m || NON_MONETARY_PAYMENT_METHODS.has(m)) return null;
  if (m === 'cash' || m === 'efectivo' || m.includes('efect')) return 'cash';
  if (m === 'transfer' || m === 'transferencia' || m.includes('transf')) return 'transfer';
  if (m === 'mercado_pago' || m === 'mercadopago' || m === 'mp' || m.includes('mercado')) {
    return 'mercado_pago';
  }
  if (m === 'debit' || m.includes('débit') || m.includes('debit')) return 'debit';
  if (
    m === 'credit' ||
    m === 'card' ||
    m === 'tarjeta' ||
    m.includes('tarj') ||
    m.includes('crédit') ||
    m.includes('credit')
  ) {
    return 'credit';
  }
  if (m === 'mixed' || m === 'mixto') return 'mixed';
  return null;
}

export function formatFinancialMethodLabel(method?: string): string {
  const norm = normalizeMonetaryPaymentMethod(method);
  if (norm === 'transfer') return 'Transferencia';
  if (norm === 'mercado_pago') return 'Mercado Pago';
  if (norm === 'debit' || norm === 'credit') return 'Tarjeta';
  if (norm === 'cash') return 'Efectivo';
  return 'Otro';
}

export function generateFinanceUUID(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0;
    const v = c === 'x' ? r : (r & 0x3) | 0x8;
    return v.toString(16);
  });
}

export function getFinanceSequenceConfig(operationType: OperationType): {
  prefix: 'T' | 'B' | 'G' | 'D';
  seqKey:
    | 'pos_sale_sequence'
    | 'court_booking_sequence'
    | 'expense_sequence'
    | 'historical_debt_sequence';
} {
  switch (operationType) {
    case 'court_booking':
      return { prefix: 'B', seqKey: 'court_booking_sequence' };
    case 'expense':
      return { prefix: 'G', seqKey: 'expense_sequence' };
    case 'historical_debt_settlement':
      return { prefix: 'D', seqKey: 'historical_debt_sequence' };
    case 'pos_sale':
    default:
      return { prefix: 'T', seqKey: 'pos_sale_sequence' };
  }
}

export interface BuildSingleMovementPayloadParams {
  payments: Array<{
    amount: number;
    paymentMethod?: FinancialPaymentMethod | string;
    method?: string;
    notes?: string;
  }>;
  complexId: string;
  operationId?: string | null;
  ticketCode: string;
  flow: FinancialMovementFlow;
  category: FinancialMovementCategory;
  responsibleName: string;
  userId?: string | null;
  userPhone?: string;
  bookingId?: string | null;
  operatorId: string;
  notes?: string;
  idempotencyKey: string;
  clearedCurrentAccountDebt?: number;
  expenseCategoryId?: string | null;
  expenseCategoryName?: string | null;
  expenseConceptId?: string | null;
  expenseConceptName?: string | null;
  entityId?: string | null;
  entityName?: string | null;
  entityType?: string | null;
}

export function buildSingleMovementPayload(
  params: BuildSingleMovementPayloadParams
): {
  movId: string;
  totalAmount: number;
  paymentMethod: FinancialPaymentMethod;
  movDocData: FinancialMovementDocument;
} | null {
  const realPayments = (Array.isArray(params.payments) ? params.payments : [])
    .map((p) => {
      const rawMethod = p?.paymentMethod !== undefined ? p.paymentMethod : p?.method;
      const normalized = normalizeMonetaryPaymentMethod(rawMethod);
      return {
        amount: Math.max(0, Number(p?.amount) || 0),
        paymentMethod: normalized,
        notes: p?.notes,
      };
    })
    .filter(
      (
        p
      ): p is {
        amount: number;
        paymentMethod: FinancialPaymentMethod;
        notes: string | undefined;
      } => p.amount > 0 && p.paymentMethod !== null
    );

  if (realPayments.length === 0) {
    return null;
  }

  const totalAmount = realPayments.reduce((sum, p) => sum + Number(p.amount), 0);
  const paymentMethod: FinancialPaymentMethod =
    realPayments.length === 1 ? realPayments[0].paymentMethod : 'mixed';
  const paymentLines = realPayments.map((p) => ({
    method: formatFinancialMethodLabel(p.paymentMethod),
    paymentMethod: p.paymentMethod,
    amount: Number(p.amount),
  }));

  const nowIso = new Date().toISOString();
  const movId = generateFinanceUUID();
  const cleanUserId =
    params.userId && String(params.userId).trim() !== '' && String(params.userId) !== '0'
      ? String(params.userId).trim()
      : null;
  const cleanName = params.responsibleName || 'NN';
  const cleanPhone = params.userPhone || '';
  const resolvedNotes =
    params.notes || (realPayments.length === 1 ? realPayments[0].notes : '') || '';

  const movDocData: FinancialMovementDocument = {
    id: movId,
    complexId: params.complexId,
    operationId: params.operationId ?? null,
    ...(params.bookingId ? { bookingId: String(params.bookingId) } : {}),
    ticketCode: params.ticketCode,
    idempotencyKey: params.idempotencyKey,
    flow: params.flow,
    category: params.category,
    amount: totalAmount,
    paymentMethod,
    paymentLines,
    effectiveDate: nowIso,
    userId: cleanUserId,
    clientId: cleanUserId,
    responsibleName: cleanName,
    userName: cleanName,
    clientName: cleanName,
    userPhone: cleanPhone,
    clientPhone: cleanPhone,
    clearedCurrentAccountDebt: Number(params.clearedCurrentAccountDebt || 0),
    ...(params.expenseCategoryId !== undefined
      ? { expenseCategoryId: params.expenseCategoryId }
      : {}),
    ...(params.expenseCategoryName !== undefined
      ? { expenseCategoryName: params.expenseCategoryName }
      : {}),
    ...(params.expenseConceptId !== undefined
      ? { expenseConceptId: params.expenseConceptId }
      : {}),
    ...(params.expenseConceptName !== undefined
      ? { expenseConceptName: params.expenseConceptName }
      : {}),
    ...(params.entityId !== undefined ? { entityId: params.entityId } : {}),
    ...(params.entityName !== undefined ? { entityName: params.entityName } : {}),
    ...(params.entityType !== undefined ? { entityType: params.entityType as any } : {}),
    notes: resolvedNotes,
    operatorId: params.operatorId || 'pos_operator',
    createdAt: nowIso,
  };

  return {
    movId,
    totalAmount,
    paymentMethod,
    movDocData,
  };
}

export function isJogoBillingOperation(op: any): boolean {
  if (!op) return false;
  const id = String(op.id || '');
  const concept = String(op.concept || op.userName || op.clientName || '').trim();
  return Boolean(
    op.paymentTrack ||
      op.obligationId ||
      op.metadata?.obligationId ||
      id.startsWith('op_jogo_') ||
      id.startsWith('op_servicio_jogo_') ||
      ['Suscripción Jogo', 'Comisión Jogo', 'Servicio Jogo'].includes(concept)
  );
}
