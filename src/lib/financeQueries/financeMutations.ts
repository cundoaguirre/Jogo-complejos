import type {
  CancelOperationParams,
  CreateOperationParams,
  FinancialMovementCategory,
  FinancialMovementDocument,
  FinancialPaymentMethod,
  HistoricalDebtPaymentResult,
  IdempotencyRecord,
  OperationDocument,
  OperationPaymentStatus,
  OperationResult,
  PaymentRegistrationResult,
  ProductBatch,
  RegisterHistoricalDebtPaymentParams,
  RegisterOperationPaymentParams,
  TransactionItem,
  TransactionPayment,
} from '../../types';
import {
  getComplexNowParts,
  normalizeComplexSchedule,
  resolveTemporalTimeZone,
} from '../../shared/temporal';
import {
  buildLockDescriptors,
  isBookingCancelledStatus,
  resolveLockCalendarDatesForBooking,
} from '../bookingLockProtocol';
import {
  getOverlappingCourtIdsFromList,
  isGenericClientPlaceholder,
  resolveClientName,
  resolveClientPhone,
} from '../bookings/bookingMapper';
import {
  deleteBookingFromCache,
  invalidateBookingsCache,
  patchBookingsInCache,
} from '../bookings/bookingQueryCache';
import {
  extractCanonicalBookingDate,
  isValidIsoDate,
} from '../bookings/bookingRangeValidation';
import {
  CatalogQueryError,
  isCatalogDocOwnedByComplex,
  patchProductStockInCache,
} from '../catalogs';
import {
  buildUserReactivationPatch,
  findHiddenOrExistingClientInCache,
  getCachedClientById,
  isClientAccessibleToComplex,
  isSyntheticClientId,
  patchClientDebtInCache,
} from '../clients';
import { isSameComplex } from '../crmActivityIndex';
import {
  calculateCurrentAccountAssignment,
  calculateCurrentAccountClearing,
  calculateFinancialBalances,
  calculateHistoricalDebtSettlement,
  formatTicketCode,
  validateIdempotencyRequest,
  validateStateTransition,
} from '../financialMath';
import {
  consumeProductBatchesFifo,
  restoreProductBatches,
  type FifoConsumeResult,
} from '../inventoryFifo';
import {
  buildSingleMovementPayload,
  generateFinanceUUID,
  getFinanceSequenceConfig,
  isJogoBillingOperation,
  normalizeMonetaryPaymentMethod,
} from './financePaymentHelpers';
import {
  deleteFinanceEntityFromCache,
  findCachedOperationById,
  invalidateFinanceCache,
  patchFinanceEntityInCache,
  upsertFinanceEntityInCache,
} from './financeQueryCache';

const COMPLEJOS_COLLECTION = 'complejos';
const BOOKINGS_COLLECTION = 'bookings';
const USERS_COLLECTION = 'users';
const PRODUCTS_COLLECTION = 'products';
const TRANSACTIONS_COLLECTION = 'transactions';
const INVENTORY_MOVEMENTS_COLLECTION = 'inventory_movements';
const BOOKING_LOCKS_COLLECTION = 'booking_locks';
const OPERATIONS_COLLECTION = 'operations';
const FINANCIAL_MOVEMENTS_COLLECTION = 'financial_movements';
const IDEMPOTENCY_COLLECTION = 'idempotency_keys';
const COMPLEX_COUNTERS_COLLECTION = 'complex_counters';

export interface FinanceDocSnapshot {
  exists: boolean;
  id: string;
  data: Record<string, any> | null;
}

export interface FinanceTransactionContext {
  getDoc: (collectionName: string, docId: string) => Promise<FinanceDocSnapshot>;
  setDoc: (
    collectionName: string,
    docId: string,
    data: Record<string, any>,
    options?: { merge?: boolean }
  ) => void;
  setNewDoc: (collectionName: string, data: Record<string, any>) => string;
  updateDoc: (collectionName: string, docId: string, patch: Record<string, any>) => void;
  deleteDoc: (collectionName: string, docId: string) => void;
}

export interface FinanceMutationAdapter {
  runTransaction: <T>(fn: (tx: FinanceTransactionContext) => Promise<T>) => Promise<T>;
  fetchDoc: (collectionName: string, docId: string) => Promise<FinanceDocSnapshot>;
  setDoc: (
    collectionName: string,
    docId: string,
    data: Record<string, any>,
    options?: { merge?: boolean }
  ) => Promise<void>;
  updateDoc: (collectionName: string, docId: string, patch: Record<string, any>) => Promise<void>;
  deleteDoc: (collectionName: string, docId: string) => Promise<void>;
  queryWhere: (
    collectionName: string,
    filters: Array<[string, any]>,
    limitCount?: number
  ) => Promise<Array<{ id: string; data: Record<string, any> }>>;
  deleteDocsBatch: (items: Array<{ collectionName: string; id: string }>) => Promise<void>;
  serverTimestamp: () => any;
  increment: (n: number) => any;
  arrayUnion: (...els: unknown[]) => any;
  arrayRemove: (...els: unknown[]) => any;
  cleanDocument: <T extends Record<string, any>>(obj: T) => T;
  getCurrentAuthUid: () => string | null;
  fetchComplexTimeZone: (complexId?: string | null) => Promise<string>;
  getCachedComplexData: (complexId: string) => Record<string, any> | null | undefined;
  checkUserDocAccessible: (complexId: string, userId: string) => Promise<boolean>;
  permanentlyDeleteBooking: (bookingId: string) => Promise<unknown>;
  handlePermissionDeniedWrite: (err: unknown, path: string) => never;
  onBookingProjectionSync?: (params: {
    complexId: string;
    bookingId: string;
    beforeBooking?: Record<string, any> | null;
    afterBooking?: Record<string, any> | null;
  }) => Promise<void> | void;
  syncUserMetricsWithBookings?: (params: {
    userId?: string | null;
    userPhone?: string;
    complexId: string;
    preloadedUserData?: any;
  }) => Promise<void> | void;
}

function resolveBookingCanonicalDateForCache(
  docData: Record<string, any> | null | undefined
): string | null {
  const iso = extractCanonicalBookingDate(docData);
  return iso && isValidIsoDate(iso) ? iso : null;
}

function isPermissionDeniedError(err: unknown): boolean {
  const code = String((err as any)?.code || '').toLowerCase();
  const msg = String((err as any)?.message || err || '').toLowerCase();
  return (
    code === 'permission-denied' ||
    code.endsWith('/permission-denied') ||
    msg.includes('missing or insufficient permissions') ||
    msg.includes('permission-denied')
  );
}

async function resolveTimeZoneForOp(
  complexId: string,
  compData: Record<string, any> | null | undefined,
  adapter: FinanceMutationAdapter
): Promise<string> {
  if (compData) {
    return resolveTemporalTimeZone(compData);
  }
  const cached = adapter.getCachedComplexData(complexId);
  if (cached) {
    return resolveTemporalTimeZone(cached);
  }
  return adapter.fetchComplexTimeZone(complexId);
}

export async function precheckOperationExistsWithAdapter(
  targetComplexId: string,
  operationId: string,
  adapter: FinanceMutationAdapter
): Promise<{ exists: boolean; opData: OperationDocument | null }> {
  const cachedOp = findCachedOperationById(String(operationId), targetComplexId, {
    allowStale: true,
  });
  if (cachedOp) {
    return { exists: true, opData: cachedOp as OperationDocument };
  }
  try {
    const snap = await adapter.fetchDoc(OPERATIONS_COLLECTION, String(operationId));
    if (!snap.exists || !snap.data) {
      return { exists: false, opData: null };
    }
    const opData = { id: snap.id, ...snap.data } as OperationDocument;
    const docComplexId = String((opData as any).complexId || '').trim();
    if (docComplexId) {
      upsertFinanceEntityInCache(docComplexId, 'operations', { ...opData, id: String(operationId) });
    }
    return { exists: true, opData };
  } catch (err) {
    if (isPermissionDeniedError(err)) {
      return { exists: false, opData: null };
    }
    throw err;
  }
}

async function precheckUserDocAccessible(
  userId: string | null | undefined,
  targetComplexId: string,
  adapter: FinanceMutationAdapter
): Promise<boolean> {
  if (isSyntheticClientId(userId)) return false;
  const strUid = String(userId).trim();
  const cached = getCachedClientById(targetComplexId, strUid, { allowStale: true });
  if (cached) {
    return true;
  }
  try {
    return await adapter.checkUserDocAccessible(targetComplexId, strUid);
  } catch (err) {
    if (isPermissionDeniedError(err)) {
      return false;
    }
    throw err;
  }
}

export async function executeExpenseOperationWithAdapter(
  params: {
    complexId: string;
    category: string;
    categoryId?: string;
    concept: string;
    conceptId?: string;
    supplierId?: string;
    supplierName?: string;
    entityId?: string | null;
    entityName?: string | null;
    entityType?: string | null;
    amount: number;
    payments: Array<{
      amount: number;
      paymentMethod: FinancialPaymentMethod;
      notes?: string;
    }>;
    operatorId: string;
    notes?: string;
    idempotencyKey?: string;
  },
  adapter: FinanceMutationAdapter
): Promise<{
  success: boolean;
  operationId: string;
  ticketCode: string;
  totalExpense: number;
  totalPaid: number;
  amountPending: number;
  paymentStatus: OperationPaymentStatus;
}> {
  const targetId = String(params.complexId || '').trim();
  if (!targetId) {
    throw new Error('El ID de complejo (complexId) es obligatorio.');
  }
  const amount = Number(params.amount);
  if (isNaN(amount) || amount <= 0) {
    throw new Error('El importe del gasto debe ser un número mayor a 0.');
  }

  const rawPayments = Array.isArray(params.payments) ? params.payments : [];
  const validPayments = rawPayments
    .map((p) => ({
      amount: Math.max(0, Number(p.amount || 0)),
      paymentMethod: normalizeMonetaryPaymentMethod(p.paymentMethod || (p as any).method),
      notes: p.notes,
    }))
    .filter(
      (
        p
      ): p is {
        amount: number;
        paymentMethod: FinancialPaymentMethod;
        notes: string | undefined;
      } => p.amount > 0 && p.paymentMethod !== null
    );
  const totalPaid = validPayments.reduce((s, p) => s + Number(p.amount), 0);

  if (totalPaid > amount + 0.01) {
    throw new Error(
      `El pago inicial ($${totalPaid.toLocaleString()}) no puede superar el importe del gasto ($${amount.toLocaleString()}).`
    );
  }

  const amountPending = Math.max(0, amount - totalPaid);
  const paymentStatus: OperationPaymentStatus =
    totalPaid >= amount && amount > 0 ? 'paid' : totalPaid > 0 ? 'partial' : 'unpaid';

  const idemKey =
    params.idempotencyKey || `exp_op_${Date.now()}_${generateFinanceUUID().slice(0, 6)}`;

  const cleanConcept = (params.concept || '').trim() || params.category.trim();
  const cleanSupplier = (
    params.entityName ||
    params.supplierName ||
    cleanConcept ||
    'Proveedor'
  ).trim();
  const cleanCategory = (params.category || 'Gastos Generales').trim();

  const preResolvedTz = await resolveTimeZoneForOp(targetId, null, adapter);

  const expenseResult = await adapter.runTransaction(async (t) => {
    const [existingIdemSnap, counterSnap, compSnap] = await Promise.all([
      t.getDoc(IDEMPOTENCY_COLLECTION, idemKey),
      t.getDoc(COMPLEX_COUNTERS_COLLECTION, targetId),
      t.getDoc(COMPLEJOS_COLLECTION, targetId),
    ]);

    if (existingIdemSnap.exists && existingIdemSnap.data) {
      const idemData = existingIdemSnap.data as IdempotencyRecord;
      if (idemData.status === 'completed' && idemData.operationId) {
        return {
          success: true,
          operationId: idemData.operationId,
          ticketCode: idemData.ticketCode || 'E-0000',
          totalExpense: amount,
          totalPaid,
          amountPending,
          paymentStatus,
          alreadyProcessed: true as const,
        };
      }
      if (idemData.status === 'processing') {
        throw new Error('Gasto en proceso por otra solicitud concurrente.');
      }
    }

    const complexTz = compSnap.exists ? resolveTemporalTimeZone(compSnap.data) : preResolvedTz;
    const counterData = counterSnap.exists && counterSnap.data ? counterSnap.data : {};
    const seqKey = 'expense_sequence';
    const currentSeq = Number(counterData[seqKey] || 0);
    const nextSeq = currentSeq + 1;
    const currentYear = String(getComplexNowParts(complexTz).year).slice(-2);
    const ticketCode = formatTicketCode('E', currentYear, nextSeq);

    const operationId = generateFinanceUUID();

    const opDocData: OperationDocument = {
      id: operationId,
      complexId: targetId,
      ticketCode,
      operationType: 'expense',
      responsibleType: 'supplier',
      supplierId: params.supplierId || params.conceptId || null,
      supplierName: cleanSupplier,
      userName: cleanSupplier,
      clientName: cleanSupplier,
      expenseCategoryId: params.categoryId || null,
      expenseCategoryName: cleanCategory,
      expenseConceptId: params.conceptId || null,
      expenseConceptName: cleanConcept,
      entityId: params.entityId || null,
      entityName: params.entityName || null,
      entityType: params.entityType || null,
      contractualAmount: amount,
      totalCollected: totalPaid,
      totalRefunded: 0,
      netCollected: totalPaid,
      retainedAmount: 0,
      amountPending,
      paymentStatus,
      currentAccountAssigned: false,
      currentAccountDebtAmount: 0,
      idempotencyKey: idemKey,
      idempotencyKeys: [idemKey],
      items: [
        {
          id: params.conceptId || operationId,
          name: cleanConcept,
          quantity: 1,
          unitPrice: amount,
          subtotal: amount,
        },
      ],
      notes: params.notes || `Gasto: ${cleanConcept} (${cleanCategory})`,
      metadata: {
        category: cleanCategory,
        categoryId: params.categoryId || null,
        concept: cleanConcept,
        conceptId: params.conceptId || null,
        supplierId: params.supplierId || null,
        supplierName: cleanSupplier,
        entityId: params.entityId || null,
        entityName: params.entityName || null,
        entityType: params.entityType || null,
        isExpense: true,
      },
      createdAt: adapter.serverTimestamp(),
      updatedAt: adapter.serverTimestamp(),
      createdBy: params.operatorId || 'administrador',
    };
    t.setDoc(OPERATIONS_COLLECTION, operationId, opDocData);

    t.setDoc(
      COMPLEX_COUNTERS_COLLECTION,
      targetId,
      {
        [seqKey]: nextSeq,
        complexId: targetId,
        updatedAt: adapter.serverTimestamp(),
      },
      { merge: true }
    );

    const builtExpenseMov = buildSingleMovementPayload({
      payments: validPayments,
      complexId: targetId,
      operationId,
      ticketCode,
      flow: 'expense',
      category: 'expense_payment',
      responsibleName: cleanSupplier,
      operatorId: params.operatorId,
      notes: params.notes || `Pago gasto: ${cleanConcept}`,
      idempotencyKey: idemKey,
      expenseCategoryId: params.categoryId || null,
      expenseCategoryName: cleanCategory,
      expenseConceptId: params.conceptId || null,
      expenseConceptName: cleanConcept,
      entityId: params.entityId || null,
      entityName: params.entityName || null,
      entityType: params.entityType || null,
    });

    if (builtExpenseMov) {
      t.setDoc(
        FINANCIAL_MOVEMENTS_COLLECTION,
        builtExpenseMov.movId,
        builtExpenseMov.movDocData
      );
    }

    t.setDoc(IDEMPOTENCY_COLLECTION, idemKey, {
      idempotencyKey: idemKey,
      complexId: targetId,
      operationId,
      ticketCode,
      amount,
      paymentMethod: builtExpenseMov?.paymentMethod || 'other',
      flow: 'expense',
      status: 'completed',
      movementId: builtExpenseMov?.movId || null,
      createdAt: adapter.serverTimestamp(),
      completedAt: adapter.serverTimestamp(),
    });

    return {
      success: true,
      operationId,
      ticketCode,
      totalExpense: amount,
      totalPaid,
      amountPending,
      paymentStatus,
      alreadyProcessed: false as const,
    };
  });

  if (!(expenseResult as any).alreadyProcessed) {
    const nowMs = Date.now();
    invalidateFinanceCache(targetId, {
      collections: ['operations', 'financial_movements'],
      operationIds: [expenseResult.operationId],
      timeWindowMs: { startMs: nowMs - 86400000, endMs: nowMs + 86400000 },
      affectsPending: Number(expenseResult.amountPending || 0) > 0,
      userIds: [],
      reason: 'execute_expense',
    });
  }
  return {
    success: expenseResult.success,
    operationId: expenseResult.operationId,
    ticketCode: expenseResult.ticketCode,
    totalExpense: expenseResult.totalExpense,
    totalPaid: expenseResult.totalPaid,
    amountPending: expenseResult.amountPending,
    paymentStatus: expenseResult.paymentStatus,
  };
}

export async function registerMerchandisePurchaseWithAdapter(
  params: {
    complexId: string;
    productId: string;
    quantity: number;
    unitCost: number;
    purchasePlace: string;
    supplierId?: string;
    expenseCategoryId?: string;
    expenseCategoryName?: string;
    expenseConceptId?: string;
    expenseConceptName?: string;
    entityId?: string | null;
    entityName?: string | null;
    entityType?: string | null;
    payments: Array<{
      amount: number;
      paymentMethod: FinancialPaymentMethod;
      idempotencyKey?: string;
      notes?: string;
    }>;
    operatorId: string;
    notes?: string;
    idempotencyKey?: string;
  },
  adapter: FinanceMutationAdapter
): Promise<{
  success: boolean;
  operationId: string;
  ticketCode: string;
  totalPurchase: number;
  totalPaid: number;
  amountPending: number;
  newStock: number;
  batches: ProductBatch[];
}> {
  const targetId = String(params.complexId || '').trim();
  if (!targetId) {
    throw new Error('complexId requerido para registrar compra de mercadería.');
  }
  const qty = Math.floor(Number(params.quantity));
  if (isNaN(qty) || qty <= 0) {
    throw new Error('La cantidad comprada debe ser un número entero mayor a 0.');
  }
  const cost = Number(params.unitCost);
  if (isNaN(cost) || cost < 0) {
    throw new Error('El costo unitario debe ser mayor o igual a 0.');
  }

  const totalPurchase = qty * cost;
  const rawPayments = (Array.isArray(params.payments) ? params.payments : [])
    .map((p) => ({
      amount: Math.max(0, Number(p.amount) || 0),
      paymentMethod: normalizeMonetaryPaymentMethod(p.paymentMethod || (p as any).method),
      idempotencyKey: p.idempotencyKey,
      notes: p.notes,
    }))
    .filter(
      (
        p
      ): p is {
        amount: number;
        paymentMethod: FinancialPaymentMethod;
        idempotencyKey: string | undefined;
        notes: string | undefined;
      } => p.amount > 0 && p.paymentMethod !== null
    );
  const totalPaid = rawPayments.reduce((s, p) => s + p.amount, 0);

  if (totalPaid > totalPurchase + 0.01) {
    throw new Error(
      `El pago inicial ($${totalPaid.toLocaleString()}) no puede superar el total de la compra ($${totalPurchase.toLocaleString()}).`
    );
  }

  const amountPending = Math.max(0, totalPurchase - totalPaid);
  const paymentStatus: OperationPaymentStatus =
    totalPaid >= totalPurchase && totalPurchase > 0 ? 'paid' : totalPaid > 0 ? 'partial' : 'unpaid';

  const idemKey =
    params.idempotencyKey ||
    `purchase_${params.productId}_${Date.now()}_${generateFinanceUUID().slice(0, 6)}`;
  const preResolvedTz = await resolveTimeZoneForOp(targetId, null, adapter);

  const purchaseResult = await adapter.runTransaction(async (t) => {
    const [existingIdemSnap, prodSnap, counterSnap, compSnap] = await Promise.all([
      t.getDoc(IDEMPOTENCY_COLLECTION, idemKey),
      t.getDoc(PRODUCTS_COLLECTION, params.productId),
      t.getDoc(COMPLEX_COUNTERS_COLLECTION, targetId),
      t.getDoc(COMPLEJOS_COLLECTION, targetId),
    ]);

    if (existingIdemSnap.exists && existingIdemSnap.data) {
      const idemData = existingIdemSnap.data as IdempotencyRecord;
      if (idemData.status === 'completed' && idemData.operationId) {
        const prodData = prodSnap.exists && prodSnap.data ? prodSnap.data : {};
        return {
          success: true,
          operationId: idemData.operationId,
          ticketCode: idemData.ticketCode || 'E-0000',
          totalPurchase,
          totalPaid,
          amountPending,
          newStock: Number(prodData.stock || 0),
          batches: Array.isArray(prodData.batches) ? prodData.batches : [],
          alreadyProcessed: true as const,
        };
      }
      if (idemData.status === 'processing') {
        throw new Error('Compra en proceso por otra solicitud concurrente.');
      }
    }

    if (!prodSnap.exists || !prodSnap.data) {
      throw new Error('Producto no encontrado para registrar la compra.');
    }

    const prodData = prodSnap.data;
    if (!isCatalogDocOwnedByComplex(prodData, targetId)) {
      throw new CatalogQueryError(
        `Acceso bloqueado: el producto "${params.productId}" no pertenece al complejo "${targetId}".`,
        {
          code: 'cross-complex-blocked',
          operation: 'mutate_catalog',
          complexId: targetId,
        }
      );
    }
    const currentStock = Number(prodData.stock || 0);
    const newStock = currentStock + qty;

    const currentBatches: ProductBatch[] = Array.isArray(prodData.batches)
      ? [...prodData.batches]
      : [];
    if (currentBatches.length === 0 && currentStock > 0) {
      currentBatches.push({
        id: `batch_init_${params.productId.slice(0, 8)}`,
        quantity: currentStock,
        initialQuantity: currentStock,
        unitCost: Number(prodData.purchasePrice || 0),
        purchasePlace: 'Inventario inicial',
        createdAt: prodData.createdAt || new Date().toISOString(),
      });
    }

    const complexTz = compSnap.exists ? resolveTemporalTimeZone(compSnap.data) : preResolvedTz;
    const nowParts = getComplexNowParts(complexTz);
    const counterData = counterSnap.exists && counterSnap.data ? counterSnap.data : {};
    const seqKey = 'expense_sequence';
    const currentSeq = Number(counterData[seqKey] || 0);
    const nextSeq = currentSeq + 1;
    const currentYear = String(nowParts.year).slice(-2);
    const ticketCode = formatTicketCode('E', currentYear, nextSeq);

    const operationId = generateFinanceUUID();
    const newBatchId = generateFinanceUUID();
    const cleanPurchasePlace =
      (params.expenseConceptName || params.purchasePlace || '').trim() || 'Proveedor';
    const cleanExpenseCategory = (params.expenseCategoryName || '').trim() || undefined;
    const cleanExpenseConceptId = params.expenseConceptId || params.supplierId || null;
    const cleanExpenseCategoryId = params.expenseCategoryId || null;
    const cleanEntityId = params.entityId || null;
    const cleanEntityName = params.entityName || null;
    const cleanEntityType = params.entityType || null;

    const newBatch: ProductBatch = {
      id: newBatchId,
      quantity: qty,
      initialQuantity: qty,
      unitCost: cost,
      purchasePlace: cleanPurchasePlace,
      operationId,
      expenseCategoryId: cleanExpenseCategoryId,
      expenseCategoryName: cleanExpenseCategory || null,
      expenseConceptId: cleanExpenseConceptId,
      expenseConceptName: cleanPurchasePlace,
      entityId: cleanEntityId,
      entityName: cleanEntityName,
      entityType: cleanEntityType as any,
      createdAt: new Date().toISOString(),
    };
    currentBatches.push(newBatch);

    const opDocData: OperationDocument = {
      id: operationId,
      complexId: targetId,
      ticketCode,
      operationType: 'purchase',
      responsibleType: 'supplier',
      supplierId: cleanExpenseConceptId,
      supplierName: cleanPurchasePlace,
      userName: cleanPurchasePlace,
      clientName: cleanPurchasePlace,
      expenseCategoryId: cleanExpenseCategoryId,
      expenseCategoryName: cleanExpenseCategory || null,
      expenseConceptId: cleanExpenseConceptId,
      expenseConceptName: cleanPurchasePlace,
      entityId: cleanEntityId,
      entityName: cleanEntityName,
      entityType: cleanEntityType as any,
      contractualAmount: totalPurchase,
      totalCollected: totalPaid,
      totalRefunded: 0,
      netCollected: totalPaid,
      retainedAmount: 0,
      amountPending,
      paymentStatus,
      currentAccountAssigned: false,
      currentAccountDebtAmount: 0,
      idempotencyKey: idemKey,
      idempotencyKeys: [idemKey],
      items: [
        {
          id: params.productId,
          name: prodData.name || 'Producto',
          quantity: qty,
          unitPrice: cost,
          subtotal: totalPurchase,
        },
      ],
      notes:
        params.notes ||
        `Compra de mercadería · ${prodData.name} (${cleanPurchasePlace}${cleanExpenseCategory ? ` · ${cleanExpenseCategory}` : ''})`,
      metadata: {
        category: cleanExpenseCategory || 'Compra de Mercadería',
        expenseCategoryId: cleanExpenseCategoryId,
        expenseCategoryName: cleanExpenseCategory || null,
        expenseConceptId: cleanExpenseConceptId,
        expenseConceptName: cleanPurchasePlace,
        purchasePlace: cleanPurchasePlace,
        supplierId: cleanExpenseConceptId,
        supplierName: cleanPurchasePlace,
        entityId: cleanEntityId,
        entityName: cleanEntityName,
        entityType: cleanEntityType,
        productId: params.productId,
        productName: prodData.name,
        quantity: qty,
        unitCost: cost,
        batchId: newBatchId,
      },
      createdAt: adapter.serverTimestamp(),
      updatedAt: adapter.serverTimestamp(),
      createdBy: params.operatorId || 'administrador',
    };
    t.setDoc(OPERATIONS_COLLECTION, operationId, opDocData);

    t.setDoc(
      COMPLEX_COUNTERS_COLLECTION,
      targetId,
      {
        [seqKey]: nextSeq,
        complexId: targetId,
        updatedAt: adapter.serverTimestamp(),
      },
      { merge: true }
    );

    t.updateDoc(PRODUCTS_COLLECTION, params.productId, {
      stock: newStock,
      purchasePrice: cost,
      batches: currentBatches,
      updatedAt: adapter.serverTimestamp(),
    });

    const dateStr = nowParts.ymd;
    const hoursStr = nowParts.hhmm;
    t.setNewDoc(INVENTORY_MOVEMENTS_COLLECTION, {
      productId: params.productId,
      complexId: targetId,
      type: 'restock',
      typeLabel: 'Reposición de stock',
      quantity: qty,
      resultingStock: newStock,
      date: dateStr,
      time: hoursStr,
      actorName: 'Administrador',
      notes: `Compra de mercadería · ${cleanPurchasePlace}${cleanExpenseCategory ? ` (${cleanExpenseCategory})` : ''} · Ticket ${ticketCode}`,
      operationId,
      createdAt: adapter.serverTimestamp(),
    });

    const builtPurchaseMov = buildSingleMovementPayload({
      payments: rawPayments,
      complexId: targetId,
      operationId,
      ticketCode,
      flow: 'expense',
      category: 'expense_payment',
      responsibleName: cleanPurchasePlace,
      operatorId: params.operatorId || 'administrador',
      notes:
        params.notes ||
        `Pago compra mercadería · ${cleanPurchasePlace}${cleanExpenseCategory ? ` · ${cleanExpenseCategory}` : ''}`,
      idempotencyKey: idemKey,
      expenseCategoryId: cleanExpenseCategoryId,
      expenseCategoryName: cleanExpenseCategory || null,
      expenseConceptId: cleanExpenseConceptId,
      expenseConceptName: cleanPurchasePlace,
      entityId: cleanEntityId,
      entityName: cleanEntityName,
      entityType: cleanEntityType,
    });

    if (builtPurchaseMov) {
      t.setDoc(
        FINANCIAL_MOVEMENTS_COLLECTION,
        builtPurchaseMov.movId,
        builtPurchaseMov.movDocData
      );
    }

    t.setDoc(IDEMPOTENCY_COLLECTION, idemKey, {
      idempotencyKey: idemKey,
      complexId: targetId,
      operationId,
      amount: totalPurchase,
      paymentMethod: builtPurchaseMov?.paymentMethod || 'other',
      flow: 'expense',
      status: 'completed',
      movementId: builtPurchaseMov?.movId || null,
      ticketCode,
      createdAt: adapter.serverTimestamp(),
      completedAt: adapter.serverTimestamp(),
    });

    return {
      success: true,
      operationId,
      ticketCode,
      totalPurchase,
      totalPaid,
      amountPending,
      newStock,
      batches: currentBatches,
      alreadyProcessed: false as const,
    };
  });

  if (!(purchaseResult as any).alreadyProcessed) {
    patchProductStockInCache(targetId, params.productId, {
      stock: purchaseResult.newStock,
      batches: purchaseResult.batches,
      purchasePrice: cost,
    });
    const nowMs = Date.now();
    invalidateFinanceCache(targetId, {
      collections: ['operations', 'financial_movements'],
      operationIds: [purchaseResult.operationId],
      timeWindowMs: { startMs: nowMs - 86400000, endMs: nowMs + 86400000 },
      affectsPending: Number(purchaseResult.amountPending || 0) > 0,
      userIds: [],
      reason: 'register_purchase',
    });
  }
  return {
    success: purchaseResult.success,
    operationId: purchaseResult.operationId,
    ticketCode: purchaseResult.ticketCode,
    totalPurchase: purchaseResult.totalPurchase,
    totalPaid: purchaseResult.totalPaid,
    amountPending: purchaseResult.amountPending,
    newStock: purchaseResult.newStock,
    batches: purchaseResult.batches,
  };
}

export async function createOperationWithInitialPaymentWithAdapter(
  params: CreateOperationParams,
  adapter: FinanceMutationAdapter
): Promise<OperationResult> {
  if (!params.complexId) {
    throw new Error('El ID de complejo (complexId) es obligatorio.');
  }

  const operationId = generateFinanceUUID();

  const rawPayments = (
    params.initialPayments && params.initialPayments.length > 0
      ? params.initialPayments
      : params.initialPayment
        ? [params.initialPayment]
        : []
  )
    .map((p) => ({
      amount: Math.max(0, Number(p.amount || 0)),
      paymentMethod: normalizeMonetaryPaymentMethod((p as any).paymentMethod || (p as any).method),
      idempotencyKey: p.idempotencyKey,
    }))
    .filter(
      (
        p
      ): p is { amount: number; paymentMethod: FinancialPaymentMethod; idempotencyKey: string } =>
        p.amount > 0 && p.paymentMethod !== null
    );

  const opIdemKey = params.idempotencyKey ? String(params.idempotencyKey) : null;
  const paymentIdemItems = rawPayments.filter((p) => Boolean(p.idempotencyKey));

  const rawParamUserId = !isSyntheticClientId(params.userId)
    ? String(params.userId).trim()
    : !isSyntheticClientId(params.clientId)
      ? String(params.clientId).trim()
      : '';
  let resolvedParamUserId = rawParamUserId;
  if (!resolvedParamUserId) {
    const cachedMatch = findHiddenOrExistingClientInCache(params.complexId, {
      id: params.userId || params.clientId || undefined,
      phone: params.userPhone,
      canonicalId: (params as any).canonicalId,
    });
    if (cachedMatch?.id && !isSyntheticClientId(cachedMatch.id)) {
      resolvedParamUserId = String(cachedMatch.id);
    }
  }
  const hasRealUserRef = !isSyntheticClientId(resolvedParamUserId);
  const requiresCurrentAccountCard = Boolean(
    params.assignToCurrentAccount || Number(params.customDebtAmount || 0) > 0
  );
  const canAccessLocalUser =
    hasRealUserRef && (requiresCurrentAccountCard || params.clientId !== null)
      ? await precheckUserDocAccessible(resolvedParamUserId, params.complexId, adapter)
      : false;
  if (requiresCurrentAccountCard && (!hasRealUserRef || !canAccessLocalUser)) {
    throw new Error(
      'Para asignar deuda a cuenta corriente el cliente debe tener una ficha local registrada y accesible en este complejo.'
    );
  }

  const productQuantities = new Map<string, number>();
  for (const it of params.items || []) {
    if (it.productId) {
      const qty = Number(it.quantity || 1);
      productQuantities.set(it.productId, (productQuantities.get(it.productId) || 0) + qty);
    }
  }

  const preResolvedTz = await resolveTimeZoneForOp(params.complexId, null, adapter);
  let updatedBooking = false;
  let bookingDateForCache: string | null = null;

  const result = await adapter.runTransaction(async (t) => {
    const [counterSnap, compSnap, opIdemSnap, ...paymentIdemSnaps] = await Promise.all([
      t.getDoc(COMPLEX_COUNTERS_COLLECTION, params.complexId),
      t.getDoc(COMPLEJOS_COLLECTION, params.complexId),
      opIdemKey ? t.getDoc(IDEMPOTENCY_COLLECTION, opIdemKey) : Promise.resolve(null),
      ...paymentIdemItems.map((item) => t.getDoc(IDEMPOTENCY_COLLECTION, item.idempotencyKey)),
    ]);
    const userSnap = canAccessLocalUser
      ? await t.getDoc(USERS_COLLECTION, resolvedParamUserId)
      : null;
    const bookingSnap = params.bookingId
      ? await t.getDoc(BOOKINGS_COLLECTION, params.bookingId)
      : null;

    const productSnaps = new Map<
      string,
      { snap: FinanceDocSnapshot; requestedQty: number }
    >();
    for (const [prodId, reqQty] of productQuantities.entries()) {
      const snap = await t.getDoc(PRODUCTS_COLLECTION, prodId);
      productSnaps.set(prodId, { snap, requestedQty: reqQty });
    }

    if (opIdemSnap && opIdemSnap.exists && opIdemSnap.data) {
      const existingOpIdem = opIdemSnap.data as IdempotencyRecord;
      if (existingOpIdem.status === 'completed') {
        if (
          existingOpIdem.complexId === params.complexId &&
          Math.abs(Number(existingOpIdem.amount) - Number(params.contractualAmount)) < 0.01
        ) {
          return {
            success: true,
            operationId: existingOpIdem.operationId || '',
            ticketCode: (existingOpIdem as any).ticketCode || '',
            paymentStatus: (existingOpIdem as any).paymentStatus || 'paid',
            amountPending: 0,
            currentAccountDebtAmount: (existingOpIdem as any).currentAccountDebtAmount || 0,
            movementId: existingOpIdem.movementId || null,
            alreadyProcessed: true,
          };
        }
        throw new Error(
          `La clave de idempotencia '${params.idempotencyKey}' ya fue utilizada con parámetros diferentes.`
        );
      }
      if (existingOpIdem.status === 'processing') {
        throw new Error('Operación en proceso por otra solicitud concurrente.');
      }
    }

    for (let i = 0; i < paymentIdemSnaps.length; i++) {
      const pSnap = paymentIdemSnaps[i];
      const pItem = paymentIdemItems[i];
      if (pSnap.exists && pSnap.data) {
        const existingPIdem = pSnap.data as IdempotencyRecord;
        if (existingPIdem.status === 'completed') {
          const expectedAmt =
            existingPIdem.paymentMethod === 'mixed'
              ? rawPayments.reduce((s, p) => s + p.amount, 0)
              : Number(pItem.amount);
          const expectedMethod =
            existingPIdem.paymentMethod === 'mixed' ? 'mixed' : pItem.paymentMethod;
          if (
            existingPIdem.complexId === params.complexId &&
            Math.abs(Number(existingPIdem.amount) - expectedAmt) < 0.01 &&
            existingPIdem.paymentMethod === expectedMethod
          ) {
            return {
              success: true,
              operationId: existingPIdem.operationId || '',
              ticketCode: (existingPIdem as any).ticketCode || '',
              paymentStatus: (existingPIdem as any).paymentStatus || 'paid',
              amountPending: 0,
              currentAccountDebtAmount: 0,
              movementId: existingPIdem.movementId || null,
              alreadyProcessed: true,
            };
          }
          throw new Error(
            `La clave de idempotencia '${pItem.idempotencyKey}' ya fue utilizada con parámetros diferentes.`
          );
        }
        if (existingPIdem.status === 'processing') {
          throw new Error('Operación en proceso por otra solicitud concurrente.');
        }
      }
    }

    const fifoResultsMap = new Map<string, FifoConsumeResult>();
    for (const [prodId, { snap, requestedQty }] of productSnaps.entries()) {
      if (!snap.exists || !snap.data) {
        const itName = params.items?.find((it) => it.productId === prodId)?.name || prodId;
        throw new Error(`Producto '${itName}' no encontrado en el inventario.`);
      }
      const prodData = snap.data;
      if (!isCatalogDocOwnedByComplex(prodData, params.complexId)) {
        throw new CatalogQueryError(
          `Acceso bloqueado: el producto '${prodId}' no pertenece al complejo '${params.complexId}'.`,
          {
            code: 'cross-complex-blocked',
            operation: 'mutate_catalog',
            complexId: params.complexId,
          }
        );
      }
      const currentStock = Number(prodData.stock || 0);
      if (currentStock < requestedQty) {
        const itName =
          prodData.name || params.items?.find((it) => it.productId === prodId)?.name || prodId;
        throw new Error(
          `Stock insuficiente para '${itName}'. Disponible: ${currentStock}, Solicitado: ${requestedQty}.`
        );
      }
      fifoResultsMap.set(prodId, consumeProductBatchesFifo(prodData, prodId, requestedQty));
    }

    const contractualAmount = Math.max(0, Number(params.contractualAmount) || 0);
    const totalInitialPayAmount = rawPayments.reduce((sum, p) => sum + p.amount, 0);

    if (totalInitialPayAmount > contractualAmount) {
      throw new Error(
        `El cobro inicial ($${totalInitialPayAmount}) no puede superar el monto contractual ($${contractualAmount}).`
      );
    }

    const balances = calculateFinancialBalances({
      contractualAmount,
      totalCollected: totalInitialPayAmount,
      totalRefunded: 0,
    });

    const assignCC = Boolean(params.assignToCurrentAccount && hasRealUserRef);
    const ccResult = calculateCurrentAccountAssignment(
      balances.amountPending,
      assignCC,
      params.customDebtAmount
    );
    const currentAccountDebtAmount = ccResult.assignedToCurrentAccount ? ccResult.debtToAssign : 0;

    const hasVerifiedLocalUser = Boolean(
      canAccessLocalUser &&
        userSnap &&
        userSnap.exists &&
        userSnap.data &&
        isClientAccessibleToComplex(userSnap.data, params.complexId)
    );
    if ((currentAccountDebtAmount > 0 || requiresCurrentAccountCard) && !hasVerifiedLocalUser) {
      throw new Error(
        'Para asignar deuda a cuenta corriente el cliente debe tener una ficha local registrada y accesible en este complejo.'
      );
    }

    const complexTz = compSnap.exists ? resolveTemporalTimeZone(compSnap.data) : preResolvedTz;
    const nowParts = getComplexNowParts(complexTz);
    const { prefix, seqKey } = getFinanceSequenceConfig(params.operationType);
    const counterData = counterSnap.exists && counterSnap.data ? counterSnap.data : {};
    const currentSeq = Number(counterData[seqKey] || 0);
    const nextSeq = currentSeq + 1;
    const currentYear = String(nowParts.year).slice(-2);
    const ticketCode = formatTicketCode(prefix, currentYear, nextSeq);

    t.setDoc(
      COMPLEX_COUNTERS_COLLECTION,
      params.complexId,
      {
        [seqKey]: nextSeq,
        complexId: params.complexId,
        updatedAt: adapter.serverTimestamp(),
      },
      { merge: true }
    );

    let resolvedUserName = resolveClientName(params);
    let resolvedUserPhone = resolveClientPhone(params);

    if (hasVerifiedLocalUser && userSnap && userSnap.exists && userSnap.data) {
      const uData = userSnap.data;
      if (resolvedUserName === 'NN' && uData.name && !isGenericClientPlaceholder(uData.name)) {
        resolvedUserName = String(uData.name).trim();
      }
      if (!resolvedUserPhone && uData.phone) {
        resolvedUserPhone = String(uData.phone).trim();
      }
    }

    if (resolvedUserName === 'NN' && bookingSnap && bookingSnap.exists && bookingSnap.data) {
      const bData = bookingSnap.data;
      const bName = resolveClientName(bData);
      if (bName !== 'NN') {
        resolvedUserName = bName;
      }
      if (!resolvedUserPhone) {
        resolvedUserPhone = resolveClientPhone(bData);
      }
    }

    const effectiveUserId = hasRealUserRef
      ? resolvedParamUserId
      : !isSyntheticClientId(params.clientId)
        ? String(params.clientId).trim()
        : null;
    const verifiedLocalClientId = hasVerifiedLocalUser ? resolvedParamUserId : null;

    const trackedIdempotencyKeys = Array.from(
      new Set(
        [params.idempotencyKey, ...rawPayments.map((p) => p.idempotencyKey)].filter(
          (k): k is string => Boolean(k)
        )
      )
    );

    const opDocData: OperationDocument = {
      id: operationId,
      complexId: params.complexId,
      ticketCode,
      operationType: params.operationType,
      ...(params.bookingId ? { bookingId: params.bookingId } : {}),
      ...(params.legacySaleId ? { legacySaleId: params.legacySaleId } : {}),
      responsibleType: params.responsibleType || (effectiveUserId ? 'user' : 'anonymous'),
      userId: effectiveUserId,
      clientId: verifiedLocalClientId,
      userName: resolvedUserName,
      clientName: resolvedUserName,
      userPhone: resolvedUserPhone,
      clientPhone: resolvedUserPhone,
      contractualAmount: balances.contractualAmount,
      totalCollected: balances.totalCollected,
      totalRefunded: 0,
      netCollected: balances.netCollected,
      retainedAmount: 0,
      amountPending: balances.amountPending,
      paymentStatus: balances.paymentStatus,
      currentAccountAssigned: ccResult.assignedToCurrentAccount,
      currentAccountDebtAmount,
      ...(trackedIdempotencyKeys.length > 0
        ? {
            idempotencyKey: trackedIdempotencyKeys[0],
            idempotencyKeys: trackedIdempotencyKeys,
          }
        : {}),
      items: (params.items || []).map((it) => {
        const itemQty = Number(it.quantity || 1);
        const itemSubtotal = Number(it.subtotal || itemQty * Number(it.unitPrice || 0));
        const itemObj: any = {
          id: it.id || it.productId || generateFinanceUUID(),
          name: it.name,
          quantity: itemQty,
          unitPrice: Number(it.unitPrice || 0),
          subtotal: itemSubtotal,
        };
        if (it.productId) {
          itemObj.productId = it.productId;
          const fifo = fifoResultsMap.get(it.productId);
          if (fifo) {
            const totalRequested = productQuantities.get(it.productId) || itemQty;
            const lineTotalCost =
              itemQty === totalRequested
                ? Number(fifo.totalCMV.toFixed(2))
                : Number((fifo.unitCost * itemQty).toFixed(2));
            itemObj.unitCost = fifo.unitCost;
            itemObj.totalCost = lineTotalCost;
            itemObj.profit = Number((itemSubtotal - lineTotalCost).toFixed(2));
            itemObj.category = fifo.category;
          }
        }
        return itemObj;
      }),
      notes: params.notes || '',
      createdAt: adapter.serverTimestamp(),
      updatedAt: adapter.serverTimestamp(),
      createdBy: params.operatorId,
    };
    t.setDoc(OPERATIONS_COLLECTION, operationId, opDocData);

    let movementCategory: FinancialMovementCategory = 'sale_collection';
    if (params.operationType === 'court_booking') {
      movementCategory =
        balances.paymentStatus === 'paid' ? 'booking_settlement' : 'booking_deposit';
    }
    const singleIdemKey =
      params.idempotencyKey || rawPayments[0]?.idempotencyKey || `${operationId}_mov`;

    const builtOpMov = buildSingleMovementPayload({
      payments: rawPayments,
      complexId: params.complexId,
      operationId,
      bookingId: params.bookingId || null,
      ticketCode,
      flow: 'income',
      category: movementCategory,
      responsibleName: resolvedUserName,
      userId: effectiveUserId,
      userPhone: resolvedUserPhone,
      operatorId: params.operatorId,
      notes: params.notes || '',
      idempotencyKey: singleIdemKey,
    });

    const createdMovementIds: string[] = [];
    if (builtOpMov) {
      createdMovementIds.push(builtOpMov.movId);
      t.setDoc(FINANCIAL_MOVEMENTS_COLLECTION, builtOpMov.movId, builtOpMov.movDocData);
    }

    if (opIdemKey) {
      t.setDoc(IDEMPOTENCY_COLLECTION, opIdemKey, {
        idempotencyKey: opIdemKey,
        complexId: params.complexId,
        operationId,
        amount: balances.contractualAmount,
        paymentMethod: builtOpMov?.paymentMethod || 'other',
        flow: 'income',
        status: 'completed',
        movementId: builtOpMov?.movId || null,
        ticketCode,
        paymentStatus: balances.paymentStatus,
        currentAccountDebtAmount,
        createdAt: adapter.serverTimestamp(),
        completedAt: adapter.serverTimestamp(),
      });
    } else if (builtOpMov && rawPayments[0]?.idempotencyKey) {
      t.setDoc(IDEMPOTENCY_COLLECTION, rawPayments[0].idempotencyKey, {
        idempotencyKey: rawPayments[0].idempotencyKey,
        complexId: params.complexId,
        operationId,
        amount: builtOpMov.totalAmount,
        paymentMethod: builtOpMov.paymentMethod,
        flow: 'income',
        status: 'completed',
        movementId: builtOpMov.movId,
        ticketCode,
        createdAt: adapter.serverTimestamp(),
        completedAt: adapter.serverTimestamp(),
      });
    }

    const dateStr = nowParts.ymd;
    const hoursStr = nowParts.hhmm;

    for (const [prodId, { requestedQty }] of productSnaps.entries()) {
      const fifoResult = fifoResultsMap.get(prodId)!;

      t.updateDoc(PRODUCTS_COLLECTION, prodId, {
        stock: fifoResult.newStock,
        batches: fifoResult.updatedBatches,
        updatedAt: adapter.serverTimestamp(),
      });

      t.setNewDoc(INVENTORY_MOVEMENTS_COLLECTION, {
        productId: prodId,
        complexId: params.complexId,
        type: 'sale',
        typeLabel: 'Venta',
        quantity: -requestedQty,
        resultingStock: fifoResult.newStock,
        date: dateStr,
        time: hoursStr,
        actorName: params.userName || 'Punto de Venta',
        notes: `Venta Mostrador · Ticket ${ticketCode}${fifoResult.totalCMV > 0 ? ` · CMV: $${fifoResult.totalCMV.toLocaleString()}` : ''}`,
        operationId,
        createdAt: adapter.serverTimestamp(),
      });
    }

    if (hasVerifiedLocalUser && userSnap && userSnap.exists && userSnap.data) {
      const uData = userSnap.data;
      const userPatch: Record<string, any> =
        buildUserReactivationPatch(uData, params.complexId, {
          arrayUnion: adapter.arrayUnion,
          arrayRemove: adapter.arrayRemove,
        }) || {};

      if (currentAccountDebtAmount > 0) {
        userPatch.debt = adapter.increment(currentAccountDebtAmount);
        userPatch.updatedAt = adapter.serverTimestamp();
      }

      if (Object.keys(userPatch).length > 0) {
        t.updateDoc(USERS_COLLECTION, resolvedParamUserId, userPatch);
      }
    }

    if (params.bookingId && bookingSnap && bookingSnap.exists && bookingSnap.data) {
      const bExistingData = bookingSnap.data;
      bookingDateForCache = resolveBookingCanonicalDateForCache(bExistingData);
      t.updateDoc(BOOKINGS_COLLECTION, params.bookingId, {
        paymentStatus: balances.paymentStatus,
        payment_status: balances.paymentStatus,
        deposit: totalInitialPayAmount,
        amount_paid: totalInitialPayAmount,
        updatedAt: adapter.serverTimestamp(),
      });
      updatedBooking = true;
    }

    const updatedProducts = Array.from(fifoResultsMap.entries()).map(([productId, fifo]) => ({
      productId,
      stock: fifo.newStock,
      batches: fifo.updatedBatches,
    }));

    return {
      success: true,
      operationId,
      ticketCode,
      paymentStatus: balances.paymentStatus,
      amountPending: balances.amountPending,
      currentAccountDebtAmount,
      movementId: createdMovementIds[0] || null,
      movementIds: createdMovementIds,
      updatedProducts,
    };
  });

  if (!(result as any)?.alreadyProcessed && params.complexId) {
    const cleanOpComplexId = String(params.complexId).trim();
    const updatedProducts = Array.isArray((result as any).updatedProducts)
      ? ((result as any).updatedProducts as Array<{
          productId: string;
          stock: number;
          batches: ProductBatch[];
        }>)
      : [];
    for (const updProd of updatedProducts) {
      patchProductStockInCache(cleanOpComplexId, updProd.productId, {
        stock: updProd.stock,
        batches: updProd.batches,
      });
    }
    if (
      resolvedParamUserId &&
      !isSyntheticClientId(resolvedParamUserId) &&
      Number((result as any).currentAccountDebtAmount || 0) > 0
    ) {
      const cachedClient = getCachedClientById(cleanOpComplexId, resolvedParamUserId, {
        allowStale: true,
      });
      if (cachedClient && isClientAccessibleToComplex(cachedClient, cleanOpComplexId)) {
        patchClientDebtInCache(
          cleanOpComplexId,
          resolvedParamUserId,
          Math.max(
            0,
            Number(cachedClient.debt || 0) + Number((result as any).currentAccountDebtAmount || 0)
          )
        );
      }
    }
    const opTargetBookingId = params.bookingId ? String(params.bookingId).trim() : null;
    if (updatedBooking && opTargetBookingId) {
      patchBookingsInCache(cleanOpComplexId, [
        {
          id: opTargetBookingId,
          patch: {
            paymentStatus: result.paymentStatus,
            payment_status: result.paymentStatus,
          },
        },
      ]);
      invalidateBookingsCache(cleanOpComplexId, {
        ...(bookingDateForCache
          ? { range: { startDate: bookingDateForCache, endDate: bookingDateForCache } }
          : {}),
        bookingIds: [opTargetBookingId],
        createdSource: 'complejo',
        preserveEntityStore: true,
        preservePageListOnUpdate: true,
        reason: 'operation_created',
      });
    }
    const nowMs = Date.now();
    invalidateFinanceCache(cleanOpComplexId, {
      collections: ['operations', 'financial_movements'],
      operationIds: [result.operationId],
      ...(opTargetBookingId ? { bookingIds: [opTargetBookingId] } : {}),
      timeWindowMs: { startMs: nowMs - 86400000, endMs: nowMs + 86400000 },
      affectsPending: Number(result.amountPending || 0) > 0,
      userIds:
        resolvedParamUserId && !isSyntheticClientId(resolvedParamUserId) ? [resolvedParamUserId] : [],
      reason: 'operation_created',
    });
  }

  return {
    success: result.success,
    operationId: result.operationId,
    ticketCode: result.ticketCode,
    paymentStatus: result.paymentStatus,
    amountPending: result.amountPending,
    currentAccountDebtAmount: result.currentAccountDebtAmount,
    movementId: result.movementId,
    movementIds: result.movementIds,
  };
}

export async function executePOSSaleWithAdapter(
  sale: {
    complexId: string;
    items: TransactionItem[];
    payments: TransactionPayment[];
    total: number;
    userId?: string | null;
    clientId?: string | null;
    userName?: string;
    clientName?: string;
    userPhone?: string;
    clientPhone?: string;
    notes?: string;
    idempotencyKey?: string;
  },
  adapter: FinanceMutationAdapter
): Promise<string> {
  const targetId = String(sale.complexId || '').trim();
  if (!targetId) {
    throw new Error('complexId requerido para ejecutar venta POS.');
  }
  const saleIdemKey =
    sale.idempotencyKey || `pos_sale_${Date.now()}_${generateFinanceUUID().slice(0, 8)}`;

  const cashPayments = sale.payments.filter((p) => p.method !== 'fiado' && Number(p.amount) > 0);
  const fiadoPayment = sale.payments.find((p) => p.method === 'fiado' && Number(p.amount) > 0);
  const fiadoAmount = fiadoPayment ? Number(fiadoPayment.amount || 0) : 0;

  const resolvedName = resolveClientName(sale);
  const resolvedPhone = resolveClientPhone(sale);
  const rawId = sale.userId || sale.clientId;
  const hasClient =
    Boolean(
      rawId && String(rawId).trim() !== '' && String(rawId) !== '0' && String(rawId) !== 'anon'
    ) || resolvedName !== 'NN';
  const effectiveId =
    rawId && String(rawId).trim() !== '' && String(rawId) !== '0' && String(rawId) !== 'anon'
      ? String(rawId)
      : null;

  const result = await createOperationWithInitialPaymentWithAdapter(
    {
      complexId: targetId,
      operationType: 'pos_sale',
      contractualAmount: sale.total,
      operatorId: 'pos_operator',
      responsibleType: hasClient ? 'user' : 'anonymous',
      userId: effectiveId,
      clientId: effectiveId,
      userName: resolvedName,
      clientName: resolvedName,
      userPhone: resolvedPhone,
      clientPhone: resolvedPhone,
      notes: sale.notes || '',
      idempotencyKey: saleIdemKey,
      items: sale.items.map((it) => ({
        productId: it.productId,
        name: it.name,
        quantity: Number(it.quantity || 1),
        unitPrice: Number(it.unitPrice || 0),
        subtotal: Number(it.subtotal || Number(it.quantity || 1) * Number(it.unitPrice || 0)),
      })),
      initialPayments: cashPayments.map((p, idx) => ({
        amount: Number(p.amount),
        paymentMethod: (p.method === 'transferencia'
          ? 'transferencia'
          : p.method === 'tarjeta'
            ? 'tarjeta'
            : 'efectivo') as FinancialPaymentMethod,
        idempotencyKey: `${saleIdemKey}_pay_${idx}`,
        notes: `Cobro venta mostrador (${p.method})`,
      })),
      assignToCurrentAccount: fiadoAmount > 0,
      customDebtAmount: fiadoAmount > 0 ? fiadoAmount : undefined,
    },
    adapter
  );

  return result.ticketCode || result.operationId;
}

export async function settleFiadoTransactionWithAdapter(
  params: {
    transactionId: string;
    fiadoAmount: number;
    newMethod: 'efectivo' | 'transferencia' | 'tarjeta';
    userId?: string;
  },
  adapter: FinanceMutationAdapter
): Promise<void> {
  const snap = await adapter.fetchDoc(TRANSACTIONS_COLLECTION, params.transactionId);
  if (!snap.exists || !snap.data) {
    throw new Error('Transacción no encontrada');
  }

  const txData = snap.data;
  const txComplex = String(txData.complexId || '').trim();
  const rawTargetUserId = params.userId ?? txData.userId ?? txData.clientId;
  const targetUserId = !isSyntheticClientId(rawTargetUserId) ? String(rawTargetUserId).trim() : '';
  const fiadoAmt = Math.max(0, Number(params.fiadoAmount || 0));

  if (fiadoAmt > 0) {
    if (!txComplex || !targetUserId) {
      throw new Error(
        'No se puede liquidar la deuda en cuenta corriente porque la transacción no está vinculada a una ficha local válida del complejo.'
      );
    }
    const canAccessUser = await precheckUserDocAccessible(targetUserId, txComplex, adapter);
    if (!canAccessUser) {
      throw new Error(
        'Acceso denegado: la ficha local del cliente no existe o no es accesible en este complejo para liquidar la deuda.'
      );
    }
  }

  const currentPayments: TransactionPayment[] = Array.isArray(txData.payments)
    ? txData.payments
    : [];

  let replaced = false;
  const updatedPayments = currentPayments.map((p) => {
    if (p.method === 'fiado' && !replaced) {
      replaced = true;
      return {
        method: params.newMethod,
        amount: p.amount,
      };
    }
    return p;
  });

  if (!replaced) {
    updatedPayments.push({
      method: params.newMethod,
      amount: params.fiadoAmount,
    });
  }

  const stillHasFiado = updatedPayments.some((p) => p.method === 'fiado' && p.amount > 0);

  let updatedTargetUserDebt: number | null = null;
  if (fiadoAmt > 0) {
    await adapter.runTransaction(async (t) => {
      const userSnap = await t.getDoc(USERS_COLLECTION, targetUserId);
      if (
        !userSnap.exists ||
        !userSnap.data ||
        !isClientAccessibleToComplex(userSnap.data, txComplex)
      ) {
        throw new Error(
          'Acceso denegado: la ficha local del cliente no existe o no es accesible en este complejo.'
        );
      }
      const currentDebt = Math.max(0, Number(userSnap.data?.debt || 0));
      const nextDebt = Math.max(0, currentDebt - fiadoAmt);

      t.updateDoc(TRANSACTIONS_COLLECTION, params.transactionId, {
        payments: updatedPayments,
        paymentStatus: stillHasFiado ? 'fiado' : 'paid',
        settledAt: adapter.serverTimestamp(),
      });
      t.updateDoc(USERS_COLLECTION, targetUserId, {
        debt: nextDebt,
        updatedAt: adapter.serverTimestamp(),
      });
      updatedTargetUserDebt = nextDebt;
    });
  } else {
    await adapter.updateDoc(TRANSACTIONS_COLLECTION, params.transactionId, {
      payments: updatedPayments,
      paymentStatus: stillHasFiado ? 'fiado' : 'paid',
      settledAt: adapter.serverTimestamp(),
    });
  }

  if (txComplex) {
    if (updatedTargetUserDebt !== null && targetUserId) {
      patchClientDebtInCache(txComplex, targetUserId, updatedTargetUserDebt);
    }
    patchFinanceEntityInCache(txComplex, 'transactions', params.transactionId, {
      payments: updatedPayments,
      paymentStatus: stillHasFiado ? 'fiado' : 'paid',
    });
    invalidateFinanceCache(txComplex, {
      collections: ['transactions'],
      operationIds: [params.transactionId],
      affectsPending: true,
      userIds: targetUserId ? [targetUserId] : [],
      reason: 'settle_fiado_tx',
    });
  }
}

export async function registerOperationPaymentWithAdapter(
  params: RegisterOperationPaymentParams,
  adapter: FinanceMutationAdapter
): Promise<PaymentRegistrationResult> {
  if (!params.complexId || !params.operationId || !params.idempotencyKey) {
    throw new Error('complexId, operationId e idempotencyKey son obligatorios.');
  }

  const targetComplexId = String(params.complexId).trim();

  const normalizedMethod = normalizeMonetaryPaymentMethod(params.paymentMethod);
  if (!normalizedMethod || normalizedMethod === 'mixed') {
    throw new Error(
      'Debe seleccionar un medio de pago monetario válido (Efectivo, Transferencia, Tarjeta o Mercado Pago).'
    );
  }

  const preOp = await precheckOperationExistsWithAdapter(
    targetComplexId,
    params.operationId,
    adapter
  );
  if (!preOp.exists) {
    throw new Error(`Operación '${params.operationId}' no encontrada.`);
  }

  const preUserCandidate = preOp.opData ? preOp.opData.userId || preOp.opData.clientId : null;
  const shouldCheckUserDebt = Boolean(
    preOp.opData && Number(preOp.opData.currentAccountDebtAmount || 0) > 0
  );
  if (shouldCheckUserDebt && isSyntheticClientId(preUserCandidate)) {
    throw new Error(
      'No se puede registrar el cobro porque la deuda en cuenta corriente no está vinculada a una ficha local válida.'
    );
  }
  const canAccessUserDebt =
    shouldCheckUserDebt && !isSyntheticClientId(preUserCandidate)
      ? await precheckUserDocAccessible(preUserCandidate, targetComplexId, adapter)
      : false;
  if (shouldCheckUserDebt && !canAccessUserDebt) {
    throw new Error(
      'Acceso denegado: no se puede cobrar la deuda en cuenta corriente porque la ficha local del cliente no existe o no es accesible en este complejo.'
    );
  }

  let updatedBooking = false;
  let opBookingId: string | null = null;
  let opUserId: string | null = null;
  let bookingDateForCache: string | null = null;
  try {
    const result = await adapter.runTransaction(async (t) => {
      const idemSnap = await t.getDoc(IDEMPOTENCY_COLLECTION, params.idempotencyKey);
      const opSnap = await t.getDoc(OPERATIONS_COLLECTION, params.operationId);

      if (!opSnap.exists || !opSnap.data) {
        throw new Error(`Operación '${params.operationId}' no encontrada.`);
      }

      const opData = opSnap.data as OperationDocument;
      opBookingId = opData.bookingId ? String(opData.bookingId).trim() : null;
      opUserId = !isSyntheticClientId(opData.userId || opData.clientId)
        ? String(opData.userId || opData.clientId).trim()
        : null;
      const resolvedDebtUserId =
        opUserId && Number(opData.currentAccountDebtAmount || 0) > 0 && canAccessUserDebt
          ? opUserId
          : null;

      const userSnap = resolvedDebtUserId
        ? await t.getDoc(USERS_COLLECTION, resolvedDebtUserId)
        : null;
      const bookingSnap = opData.bookingId
        ? await t.getDoc(BOOKINGS_COLLECTION, String(opData.bookingId))
        : null;

      const isExpense = opData.operationType === 'expense' || opData.operationType === 'purchase';
      const movementFlow: 'income' | 'expense' = isExpense ? 'expense' : 'income';

      const idemRecord =
        idemSnap.exists && idemSnap.data ? (idemSnap.data as IdempotencyRecord) : null;
      const idemVal = validateIdempotencyRequest(idemRecord, {
        complexId: targetComplexId,
        operationId: params.operationId,
        amount: params.amount,
        paymentMethod: normalizedMethod,
        flow: movementFlow,
      });

      if (idemVal.type === 'MATCH_COMPLETED') {
        return {
          success: true,
          operationId: params.operationId,
          movementId: idemVal.movementId,
          ticketCode: opData.ticketCode,
          paymentStatus: opData.paymentStatus,
          amountPending: opData.amountPending,
          currentAccountDebtAmount: opData.currentAccountDebtAmount,
          clearedCurrentAccountDebt: 0,
          alreadyProcessed: true,
        };
      }
      if (idemVal.type === 'MISMATCH_ERROR') {
        throw new Error(idemVal.reason);
      }
      if (idemVal.type === 'IN_PROGRESS') {
        throw new Error('Cobro en proceso por otra solicitud concurrente.');
      }

      const opComplex = opData.complexId;
      if (opComplex && !isSameComplex(opComplex, targetComplexId)) {
        throw new Error('La operación no pertenece al complejo activo.');
      }
      if (isJogoBillingOperation(opData)) {
        throw new Error(
          'Los cobros de Jogo solo pueden ser registrados por la administración de Jogo.'
        );
      }
      if (
        ['cancelled_unpaid', 'cancelled_retained', 'fully_refunded'].includes(opData.paymentStatus)
      ) {
        throw new Error(
          `No se pueden registrar cobros sobre una operación cancelada (${opData.paymentStatus}).`
        );
      }
      if (params.amount <= 0) {
        throw new Error('El importe a cobrar debe ser mayor a 0.');
      }
      if (opData.amountPending <= 0) {
        throw new Error('La operación ya se encuentra totalmente saldada.');
      }

      const newTotalCollected = opData.totalCollected + params.amount;
      const balances = calculateFinancialBalances({
        contractualAmount: opData.contractualAmount,
        totalCollected: newTotalCollected,
        totalRefunded: opData.totalRefunded,
      });

      const trans = validateStateTransition(opData.paymentStatus, balances.paymentStatus);
      if (!trans.valid) {
        throw new Error(trans.reason);
      }

      let clearedDebt = 0;
      let remainingOpDebt = 0;
      if (opData.currentAccountDebtAmount > 0) {
        const clearing = calculateCurrentAccountClearing(
          opData.currentAccountDebtAmount,
          params.amount
        );
        clearedDebt = clearing.clearedDebtAmount;
        remainingOpDebt = clearing.remainingOperationDebt;
      }

      if (
        clearedDebt > 0 &&
        (!resolvedDebtUserId ||
          !userSnap ||
          !userSnap.exists ||
          !userSnap.data ||
          !isClientAccessibleToComplex(userSnap.data, targetComplexId))
      ) {
        throw new Error(
          'Acceso denegado: no se puede liquidar la deuda en cuenta corriente porque la ficha local del cliente no existe o no es accesible en este complejo.'
        );
      }

      const category: FinancialMovementCategory =
        params.category ||
        (isExpense
          ? 'expense_payment'
          : opData.operationType === 'court_booking'
            ? 'booking_settlement'
            : 'sale_collection');

      const builtPayMov = buildSingleMovementPayload({
        payments: [{ amount: params.amount, paymentMethod: normalizedMethod }],
        complexId: targetComplexId,
        operationId: params.operationId,
        bookingId: opData.bookingId || null,
        ticketCode: opData.ticketCode,
        flow: movementFlow,
        category,
        responsibleName: opData.userName || opData.clientName || 'NN',
        userId: opData.userId || opData.clientId || null,
        userPhone: opData.userPhone || opData.clientPhone || '',
        clearedCurrentAccountDebt: clearedDebt,
        notes: params.notes || '',
        operatorId: params.operatorId,
        idempotencyKey: params.idempotencyKey,
      });
      if (!builtPayMov) {
        throw new Error('El importe a cobrar debe ser mayor a 0.');
      }
      const movementId = builtPayMov.movId;
      t.setDoc(FINANCIAL_MOVEMENTS_COLLECTION, movementId, builtPayMov.movDocData);

      t.setDoc(IDEMPOTENCY_COLLECTION, params.idempotencyKey, {
        idempotencyKey: params.idempotencyKey,
        complexId: targetComplexId,
        operationId: params.operationId,
        amount: params.amount,
        paymentMethod: builtPayMov.paymentMethod,
        flow: movementFlow,
        status: 'completed',
        movementId,
        createdAt: adapter.serverTimestamp(),
        completedAt: adapter.serverTimestamp(),
      });

      t.updateDoc(OPERATIONS_COLLECTION, params.operationId, {
        totalCollected: balances.totalCollected,
        netCollected: balances.netCollected,
        amountPending: balances.amountPending,
        paymentStatus: balances.paymentStatus,
        currentAccountDebtAmount: remainingOpDebt,
        idempotencyKeys: adapter.arrayUnion(params.idempotencyKey),
        updatedAt: adapter.serverTimestamp(),
      });

      let nextUserDebt: number | null = null;
      if (clearedDebt > 0 && resolvedDebtUserId && userSnap && userSnap.exists && userSnap.data) {
        const uData = userSnap.data;
        if (isClientAccessibleToComplex(uData, targetComplexId)) {
          const currentUserDebt = Math.max(0, Number(uData?.debt || 0));
          nextUserDebt = Math.max(0, currentUserDebt - clearedDebt);
          t.updateDoc(USERS_COLLECTION, resolvedDebtUserId, {
            debt: nextUserDebt,
            updatedAt: adapter.serverTimestamp(),
          });
        }
      }

      if (opData.bookingId && bookingSnap && bookingSnap.exists && bookingSnap.data) {
        bookingDateForCache = resolveBookingCanonicalDateForCache(bookingSnap.data);
        t.updateDoc(BOOKINGS_COLLECTION, String(opData.bookingId), {
          paymentStatus: balances.paymentStatus,
          payment_status: balances.paymentStatus,
          deposit: balances.totalCollected,
          amount_paid: balances.totalCollected,
          idempotencyKeys: adapter.arrayUnion(params.idempotencyKey),
          updatedAt: adapter.serverTimestamp(),
        });
        updatedBooking = true;
      }

      return {
        success: true,
        operationId: params.operationId,
        movementId,
        ticketCode: opData.ticketCode,
        paymentStatus: balances.paymentStatus,
        amountPending: balances.amountPending,
        currentAccountDebtAmount: remainingOpDebt,
        clearedCurrentAccountDebt: clearedDebt,
        totalCollected: balances.totalCollected,
        netCollected: balances.netCollected,
        nextUserDebt,
      };
    });

    if (!(result as any)?.alreadyProcessed && targetComplexId) {
      if (
        (result as any).nextUserDebt !== null &&
        (result as any).nextUserDebt !== undefined &&
        opUserId
      ) {
        patchClientDebtInCache(targetComplexId, opUserId, Number((result as any).nextUserDebt));
      }
      patchFinanceEntityInCache(targetComplexId, 'operations', params.operationId, {
        totalCollected: (result as any).totalCollected,
        netCollected: (result as any).netCollected,
        amountPending: result.amountPending,
        paymentStatus: result.paymentStatus,
        currentAccountDebtAmount: result.currentAccountDebtAmount,
      });
      if (updatedBooking && opBookingId) {
        patchBookingsInCache(targetComplexId, [
          {
            id: opBookingId,
            patch: {
              paymentStatus: result.paymentStatus,
              payment_status: result.paymentStatus,
              deposit: (result as any).totalCollected,
              amount_paid: (result as any).totalCollected,
            },
          },
        ]);
        invalidateBookingsCache(targetComplexId, {
          ...(bookingDateForCache
            ? { range: { startDate: bookingDateForCache, endDate: bookingDateForCache } }
            : {}),
          bookingIds: [opBookingId],
          preserveEntityStore: true,
          preservePageListOnUpdate: true,
          reason: 'operation_payment',
        });
      }
      const nowMs = Date.now();
      invalidateFinanceCache(targetComplexId, {
        collections: ['operations', 'financial_movements'],
        operationIds: [params.operationId],
        ...(opBookingId ? { bookingIds: [opBookingId] } : {}),
        timeWindowMs: { startMs: nowMs - 86400000, endMs: nowMs + 86400000 },
        affectsPending: true,
        userIds: opUserId ? [opUserId] : [],
        reason: 'operation_payment',
      });
    }

    return result;
  } catch (err) {
    if (isPermissionDeniedError(err)) {
      adapter.handlePermissionDeniedWrite(err, `${OPERATIONS_COLLECTION}/${params.operationId}`);
    }
    throw err;
  }
}

export async function registerHistoricalDebtPaymentWithAdapter(
  params: RegisterHistoricalDebtPaymentParams,
  adapter: FinanceMutationAdapter
): Promise<HistoricalDebtPaymentResult> {
  if (!params.complexId || !params.userId || !params.idempotencyKey) {
    throw new Error('complexId, userId e idempotencyKey son obligatorios.');
  }

  const normalizedMethod = normalizeMonetaryPaymentMethod(params.paymentMethod);
  if (!normalizedMethod || normalizedMethod === 'mixed') {
    throw new Error(
      'Debe seleccionar un medio de pago monetario válido (Efectivo, Transferencia, Tarjeta o Mercado Pago).'
    );
  }

  if (isSyntheticClientId(params.userId)) {
    throw new Error(
      `Acceso denegado: el cliente '${params.userId}' no corresponde a una ficha local registrada.`
    );
  }
  const canAccessHistUser = await precheckUserDocAccessible(
    params.userId,
    params.complexId,
    adapter
  );
  if (!canAccessHistUser) {
    throw new Error(
      `Acceso denegado: el cliente '${params.userId}' no existe o no pertenece al complejo activo '${params.complexId}'.`
    );
  }

  const preResolvedTz = await resolveTimeZoneForOp(params.complexId, null, adapter);

  const histResult = await adapter.runTransaction(async (t) => {
    const [idemSnap, userSnap, counterSnap, compSnap] = await Promise.all([
      t.getDoc(IDEMPOTENCY_COLLECTION, params.idempotencyKey),
      t.getDoc(USERS_COLLECTION, params.userId),
      t.getDoc(COMPLEX_COUNTERS_COLLECTION, params.complexId),
      t.getDoc(COMPLEJOS_COLLECTION, params.complexId),
    ]);

    const idemRecord =
      idemSnap.exists && idemSnap.data ? (idemSnap.data as IdempotencyRecord) : null;
    const idemVal = validateIdempotencyRequest(idemRecord, {
      complexId: params.complexId,
      operationId: null,
      amount: params.amount,
      paymentMethod: normalizedMethod,
      flow: 'income',
    });

    if (idemVal.type === 'MATCH_COMPLETED') {
      const uDebt = userSnap.exists && userSnap.data ? Number(userSnap.data.debt || 0) : 0;
      return {
        success: true,
        movementId: idemVal.movementId,
        ticketCode: (idemRecord as any)?.ticketCode || '',
        userId: params.userId,
        clearedDebt: params.amount,
        remainingDebt: uDebt,
        alreadyProcessed: true,
      };
    }
    if (idemVal.type === 'MISMATCH_ERROR') {
      throw new Error(idemVal.reason);
    }
    if (idemVal.type === 'IN_PROGRESS') {
      throw new Error('Abono en proceso por otra solicitud concurrente.');
    }

    if (!userSnap.exists || !userSnap.data) {
      throw new Error(`Cliente '${params.userId}' no encontrado.`);
    }

    const userData = userSnap.data;
    if (!isClientAccessibleToComplex(userData, params.complexId)) {
      throw new Error(
        `Acceso denegado: el cliente '${params.userId}' no pertenece al complejo activo '${params.complexId}'.`
      );
    }
    const currentDebt = Math.max(0, Number(userData.debt || 0));

    if (currentDebt <= 0) {
      throw new Error(`El cliente '${userData.name || params.userId}' no registra deuda pendiente.`);
    }

    const settle = calculateHistoricalDebtSettlement(currentDebt, params.amount);
    if (!settle.valid) {
      throw new Error(settle.error);
    }

    const complexTz = compSnap.exists ? resolveTemporalTimeZone(compSnap.data) : preResolvedTz;
    const counterData = counterSnap.exists && counterSnap.data ? counterSnap.data : {};
    const currentSeq = Number(counterData.historical_debt_sequence || 0);
    const nextSeq = currentSeq + 1;
    const currentYear = String(getComplexNowParts(complexTz).year).slice(-2);
    const ticketCode = formatTicketCode('D', currentYear, nextSeq);

    t.setDoc(
      COMPLEX_COUNTERS_COLLECTION,
      params.complexId,
      {
        historical_debt_sequence: nextSeq,
        complexId: params.complexId,
        updatedAt: adapter.serverTimestamp(),
      },
      { merge: true }
    );

    const builtHistMov = buildSingleMovementPayload({
      payments: [{ amount: settle.clearedAmount, paymentMethod: normalizedMethod }],
      complexId: params.complexId,
      operationId: null,
      ticketCode,
      flow: 'income',
      category: 'historical_debt_payment',
      responsibleName: userData.name || userData.clientName || 'Cliente',
      userId: params.userId,
      userPhone: userData.phone || '',
      clearedCurrentAccountDebt: settle.clearedAmount,
      notes: params.notes || 'Abono directo a cuenta corriente histórica',
      operatorId: params.operatorId,
      idempotencyKey: params.idempotencyKey,
    });
    if (!builtHistMov) {
      throw new Error('El importe del abono debe ser mayor a 0.');
    }
    const movementId = builtHistMov.movId;
    t.setDoc(FINANCIAL_MOVEMENTS_COLLECTION, movementId, builtHistMov.movDocData);

    t.setDoc(IDEMPOTENCY_COLLECTION, params.idempotencyKey, {
      idempotencyKey: params.idempotencyKey,
      complexId: params.complexId,
      operationId: null,
      amount: settle.clearedAmount,
      paymentMethod: builtHistMov.paymentMethod,
      flow: 'income',
      status: 'completed',
      movementId,
      ticketCode,
      createdAt: adapter.serverTimestamp(),
      completedAt: adapter.serverTimestamp(),
    });

    t.updateDoc(USERS_COLLECTION, params.userId, {
      debt: Math.max(0, currentDebt - settle.clearedAmount),
      updatedAt: adapter.serverTimestamp(),
    });

    return {
      success: true,
      movementId,
      ticketCode,
      userId: params.userId,
      clearedDebt: settle.clearedAmount,
      remainingDebt: settle.remainingDebt,
    };
  });

  if (!histResult.alreadyProcessed) {
    patchClientDebtInCache(params.complexId, String(params.userId), Number(histResult.remainingDebt));
    const nowMs = Date.now();
    invalidateFinanceCache(params.complexId, {
      collections: ['financial_movements'],
      timeWindowMs: { startMs: nowMs - 86400000, endMs: nowMs + 86400000 },
      affectsPending: false,
      userIds: [String(params.userId)],
      reason: 'historical_debt_payment',
    });
  }
  return histResult;
}

export async function executeManualFinanceTransactionWithAdapter(
  params: {
    complexId: string;
    type: 'income' | 'expense';
    amount: number;
    category: string;
    concept: string;
    description?: string;
    paymentMethod: string;
    operatorId?: string;
    idempotencyKey?: string;
  },
  adapter: FinanceMutationAdapter
): Promise<{
  success: boolean;
  operationId: string;
  movementId: string;
  ticketCode: string;
}> {
  const targetId = String(params.complexId || '').trim();
  if (!targetId) {
    throw new Error('complexId requerido para registrar movimiento manual.');
  }
  const amount = Number(params.amount);
  if (isNaN(amount) || amount <= 0) {
    throw new Error('El importe del movimiento debe ser mayor a 0.');
  }

  const normalizedMethod = normalizeMonetaryPaymentMethod(params.paymentMethod);
  if (!normalizedMethod || normalizedMethod === 'mixed') {
    throw new Error(
      'Debe seleccionar un medio de pago monetario válido (Efectivo, Transferencia, Tarjeta o Mercado Pago).'
    );
  }

  const cleanConcept =
    (params.concept || '').trim() ||
    (params.type === 'income' ? 'Ingreso manual' : 'Egreso manual');
  const cleanCategory =
    (params.category || '').trim() ||
    (params.type === 'income' ? 'Otros Ingresos' : 'Gastos Generales');
  const cleanDescription = (params.description || '').trim();
  const idemKey =
    params.idempotencyKey ||
    `manual_tx_${params.type}_${Date.now()}_${generateFinanceUUID().slice(0, 6)}`;

  const preResolvedTz = await resolveTimeZoneForOp(targetId, null, adapter);

  const manualTxResult = await adapter.runTransaction(async (t) => {
    const [existingIdemSnap, counterSnap, compSnap] = await Promise.all([
      t.getDoc(IDEMPOTENCY_COLLECTION, idemKey),
      t.getDoc(COMPLEX_COUNTERS_COLLECTION, targetId),
      t.getDoc(COMPLEJOS_COLLECTION, targetId),
    ]);

    if (existingIdemSnap.exists && existingIdemSnap.data) {
      const idemData = existingIdemSnap.data as IdempotencyRecord;
      if (idemData.status === 'completed' && idemData.operationId) {
        return {
          success: true,
          operationId: idemData.operationId,
          movementId: idemData.movementId || '',
          ticketCode: idemData.ticketCode || '',
          alreadyProcessed: true as const,
        };
      }
      if (idemData.status === 'processing') {
        throw new Error('Movimiento en proceso por otra solicitud concurrente.');
      }
    }

    const complexTz = compSnap.exists ? resolveTemporalTimeZone(compSnap.data) : preResolvedTz;
    const isIncome = params.type === 'income';
    const seqKey = isIncome ? 'pos_sale_sequence' : 'expense_sequence';
    const prefix = isIncome ? 'T' : 'E';
    const counterData = counterSnap.exists && counterSnap.data ? counterSnap.data : {};
    const nextSeq = Number(counterData[seqKey] || 0) + 1;
    const currentYear = String(getComplexNowParts(complexTz).year).slice(-2);
    const ticketCode = formatTicketCode(prefix, currentYear, nextSeq);

    const operationId = generateFinanceUUID();
    const opDocData: OperationDocument = {
      id: operationId,
      complexId: targetId,
      ticketCode,
      operationType: isIncome ? 'sale' : 'expense',
      responsibleType: isIncome ? 'anonymous' : 'supplier',
      userName: cleanConcept,
      clientName: cleanConcept,
      supplierName: !isIncome ? cleanConcept : undefined,
      expenseCategoryName: !isIncome ? cleanCategory : undefined,
      expenseConceptName: !isIncome ? cleanConcept : undefined,
      contractualAmount: amount,
      totalCollected: amount,
      totalRefunded: 0,
      netCollected: amount,
      retainedAmount: 0,
      amountPending: 0,
      paymentStatus: 'paid',
      currentAccountAssigned: false,
      currentAccountDebtAmount: 0,
      idempotencyKey: idemKey,
      idempotencyKeys: [idemKey],
      items: [
        {
          id: operationId,
          name: cleanConcept,
          quantity: 1,
          unitPrice: amount,
          subtotal: amount,
        },
      ],
      notes: cleanDescription || `${cleanCategory}: ${cleanConcept}`,
      metadata: {
        isManual: true,
        category: cleanCategory,
        concept: cleanConcept,
        description: cleanDescription,
        isExpense: !isIncome,
      },
      createdAt: adapter.serverTimestamp(),
      updatedAt: adapter.serverTimestamp(),
      createdBy: params.operatorId || 'administrador',
    };
    t.setDoc(OPERATIONS_COLLECTION, operationId, adapter.cleanDocument(opDocData));

    t.setDoc(
      COMPLEX_COUNTERS_COLLECTION,
      targetId,
      {
        [seqKey]: nextSeq,
        complexId: targetId,
        updatedAt: adapter.serverTimestamp(),
      },
      { merge: true }
    );

    const builtMov = buildSingleMovementPayload({
      payments: [{ amount, paymentMethod: normalizedMethod }],
      complexId: targetId,
      operationId,
      ticketCode,
      flow: params.type,
      category: isIncome ? 'sale_collection' : 'expense_payment',
      responsibleName: cleanConcept,
      operatorId: params.operatorId || 'administrador',
      notes: cleanDescription || `${cleanCategory}: ${cleanConcept}`,
      idempotencyKey: idemKey,
      expenseCategoryName: !isIncome ? cleanCategory : undefined,
      expenseConceptName: !isIncome ? cleanConcept : undefined,
    });

    if (!builtMov) {
      throw new Error('No se pudo construir el movimiento financiero.');
    }

    const movDocWithMeta = {
      ...builtMov.movDocData,
      metadata: {
        isManual: true,
        category: cleanCategory,
        concept: cleanConcept,
        description: cleanDescription,
      },
    };
    t.setDoc(
      FINANCIAL_MOVEMENTS_COLLECTION,
      builtMov.movId,
      adapter.cleanDocument(movDocWithMeta)
    );

    t.setDoc(IDEMPOTENCY_COLLECTION, idemKey, {
      idempotencyKey: idemKey,
      complexId: targetId,
      operationId,
      ticketCode,
      amount,
      paymentMethod: builtMov.paymentMethod,
      flow: params.type,
      status: 'completed',
      movementId: builtMov.movId,
      createdAt: adapter.serverTimestamp(),
      completedAt: adapter.serverTimestamp(),
    });

    return {
      success: true,
      operationId,
      movementId: builtMov.movId,
      ticketCode,
      alreadyProcessed: false as const,
    };
  });

  if (!(manualTxResult as any).alreadyProcessed) {
    const nowMs = Date.now();
    invalidateFinanceCache(targetId, {
      collections: ['operations', 'financial_movements'],
      operationIds: [manualTxResult.operationId],
      timeWindowMs: { startMs: nowMs - 86400000, endMs: nowMs + 86400000 },
      affectsPending: false,
      userIds: [],
      reason: 'manual_finance_tx',
    });
  }
  return {
    success: manualTxResult.success,
    operationId: manualTxResult.operationId,
    movementId: manualTxResult.movementId,
    ticketCode: manualTxResult.ticketCode,
  };
}

export async function cancelOperationWithSettlementWithAdapter(
  params: CancelOperationParams,
  adapter: FinanceMutationAdapter
): Promise<{
  success: boolean;
  paymentStatus: OperationPaymentStatus;
  refundMovementId?: string;
  alreadyProcessed?: boolean;
  projectionSyncWarning?: string;
}> {
  const targetComplexId = String(params.complexId || '').trim();
  if (!targetComplexId || !params.operationId) {
    throw new Error('complexId y operationId son obligatorios para cancelar la operación.');
  }

  // Precheck liviano sin contaminar caches entre complejos antes de abrir la transacción
  let preOpData: Record<string, any> | null = findCachedOperationById(
    String(params.operationId),
    targetComplexId,
    { allowStale: true }
  ) as Record<string, any> | null;

  if (!preOpData) {
    try {
      const preOpSnap = await adapter.fetchDoc(OPERATIONS_COLLECTION, String(params.operationId));
      if (preOpSnap.exists && preOpSnap.data) {
        preOpData = preOpSnap.data;
      }
    } catch (err) {
      if (!isPermissionDeniedError(err)) {
        throw err;
      }
      preOpData = null;
    }
  }

  if (preOpData) {
    const preOpComplex = String(preOpData.complexId || '').trim();
    if (preOpComplex && !isSameComplex(preOpComplex, targetComplexId)) {
      throw new Error('La operación no pertenece al complejo activo.');
    }
    const preOpDebtAmount = Number(preOpData.currentAccountDebtAmount || 0);
    if (preOpDebtAmount > 0) {
      const preOpDebtUser = preOpData.userId || preOpData.clientId;
      if (isSyntheticClientId(preOpDebtUser)) {
        throw new Error(
          'No se puede cancelar la operación con deuda en cuenta corriente porque no está asociada a un cliente local válido del complejo.'
        );
      }
      const canAccessPreOpUser = await precheckUserDocAccessible(
        String(preOpDebtUser).trim(),
        targetComplexId,
        adapter
      );
      if (!canAccessPreOpUser) {
        throw new Error(
          'No se puede cancelar la operación con deuda en cuenta corriente porque la ficha local del cliente no existe o no es accesible en este complejo.'
        );
      }
    }
  }

  let opBookingId: string | null = null;
  let opUserId: string | null = null;
  let metricUserId: string | null = null;
  let metricUserPhone: string | undefined = undefined;
  let bookingDateForCache: string | null = null;
  const preResolvedTz = await resolveTimeZoneForOp(targetComplexId, null, adapter);

  const result = await adapter.runTransaction(async (t) => {
    opBookingId = null;
    opUserId = null;
    metricUserId = null;
    metricUserPhone = undefined;
    bookingDateForCache = null;

    const [opSnap, idemSnap] = await Promise.all([
      t.getDoc(OPERATIONS_COLLECTION, params.operationId),
      params.idempotencyKey
        ? t.getDoc(IDEMPOTENCY_COLLECTION, params.idempotencyKey)
        : Promise.resolve(null),
    ]);

    if (!opSnap.exists || !opSnap.data) {
      throw new Error(`Operación '${params.operationId}' no encontrada.`);
    }

    const opData = opSnap.data as OperationDocument;
    const opComplex = String(opData.complexId || '').trim();
    if (opComplex && !isSameComplex(opComplex, targetComplexId)) {
      throw new Error('La operación no pertenece al complejo activo.');
    }
    if ((opData as any)?.createdSource === 'jogo') {
      throw new Error(
        'Las reservas generadas por Jogo no pueden cancelarse ni eliminarse desde el complejo.'
      );
    }

    opBookingId = opData.bookingId ? String(opData.bookingId).trim() : null;
    opUserId = !isSyntheticClientId(opData.userId || opData.clientId)
      ? String(opData.userId || opData.clientId).trim()
      : null;

    const totalCollected = Math.max(0, Number(opData.totalCollected || 0));
    const priorRefunded = Math.max(0, Number(opData.totalRefunded || 0));

    const normalizedOpStatus = String((opData as any).status || '')
      .trim()
      .toLowerCase();
    const isOpAlreadyCancelled =
      ['cancelled_unpaid', 'cancelled_retained', 'partial_refunded', 'fully_refunded'].includes(
        opData.paymentStatus
      ) ||
      normalizedOpStatus === 'cancelado' ||
      normalizedOpStatus === 'cancelled';

    const idemRecord =
      params.idempotencyKey && idemSnap && idemSnap.exists && idemSnap.data
        ? (idemSnap.data as IdempotencyRecord)
        : null;
    const isSameCompletedOpIdem = Boolean(
      params.idempotencyKey &&
        idemRecord &&
        idemRecord.status === 'completed' &&
        idemRecord.complexId === targetComplexId &&
        (idemRecord.operationId ?? null) === params.operationId &&
        idemRecord.flow === 'expense' &&
        (isOpAlreadyCancelled ||
          (Array.isArray(opData.idempotencyKeys) &&
            opData.idempotencyKeys.includes(params.idempotencyKey)))
    );
    const effectivePriorRefunded = isSameCompletedOpIdem
      ? Math.max(0, priorRefunded - Math.max(0, Number(idemRecord?.amount || 0)))
      : priorRefunded;

    let refundAmount = 0;
    let retainDepositOnCancel = true;

    if (params.policy === 'retain_deposit') {
      refundAmount = 0;
      retainDepositOnCancel = true;
    } else if (params.policy === 'refund_deposit') {
      refundAmount = Math.max(0, totalCollected - effectivePriorRefunded);
      retainDepositOnCancel = false;
    } else if (params.policy === 'partial_refund') {
      refundAmount = Math.max(0, Number(params.refundAmount) || 0);
      retainDepositOnCancel = totalCollected > refundAmount;
    }

    const refundMethod =
      refundAmount > 0
        ? normalizeMonetaryPaymentMethod(params.refundPaymentMethod || 'cash') || 'cash'
        : 'cash';
    const effectiveIdemMethod: FinancialPaymentMethod =
      refundAmount > 0 ? refundMethod : 'other';

    if (params.idempotencyKey) {
      const idemVal = validateIdempotencyRequest(idemRecord, {
        complexId: targetComplexId,
        operationId: params.operationId,
        amount: refundAmount,
        paymentMethod: effectiveIdemMethod,
        flow: 'expense',
      });
      if (idemVal.type === 'MATCH_COMPLETED') {
        return {
          success: true,
          paymentStatus: opData.paymentStatus,
          refundMovementId: idemVal.movementId || undefined,
          retainedAmount: Number(opData.retainedAmount || 0),
          totalRefunded: Number(opData.totalRefunded || 0),
          nextUserDebt: null as number | null,
          updatedDebtUserId: null as string | null,
          updatedBooking: false,
          beforeBooking: null as Record<string, any> | null,
          afterBooking: null as Record<string, any> | null,
          shouldSyncUserProjection: false,
          updatedProducts: [] as Array<{ productId: string; stock: number; batches: ProductBatch[] }>,
          cancelledOpForCache: null as Record<string, any> | null,
          alreadyProcessed: true as const,
        };
      }
      if (idemVal.type === 'MISMATCH_ERROR') {
        throw new Error(idemVal.reason);
      }
      if (idemVal.type === 'IN_PROGRESS') {
        throw new Error('Cancelación en proceso por otra solicitud concurrente.');
      }
    }

    if (isOpAlreadyCancelled) {
      throw new Error(
        `La operación ya está cancelada (${opData.paymentStatus || (opData as any).status}).`
      );
    }

    if (params.policy === 'partial_refund' && priorRefunded + refundAmount > totalCollected) {
      throw new Error(
        `El importe a devolver ($${refundAmount}) supera el saldo cobrado disponible ($${Math.max(0, totalCollected - priorRefunded)}).`
      );
    }

    const resolvedDebtUserId =
      opUserId && Number(opData.currentAccountDebtAmount || 0) > 0 ? opUserId : null;

    const [userSnap, bookingSnap] = await Promise.all([
      resolvedDebtUserId ? t.getDoc(USERS_COLLECTION, resolvedDebtUserId) : Promise.resolve(null),
      opData.bookingId ? t.getDoc(BOOKINGS_COLLECTION, opData.bookingId) : Promise.resolve(null),
    ]);

    if (Number(opData.currentAccountDebtAmount || 0) > 0) {
      if (
        !opUserId ||
        !userSnap ||
        !userSnap.exists ||
        !userSnap.data ||
        !isClientAccessibleToComplex(userSnap.data, targetComplexId)
      ) {
        throw new Error(
          'No se puede cancelar la operación con deuda en cuenta corriente porque no está asociada a una ficha local válida del complejo activo.'
        );
      }
    }

    if (bookingSnap && bookingSnap.exists && bookingSnap.data?.createdSource === 'jogo') {
      throw new Error(
        'Las reservas generadas por Jogo no pueden cancelarse ni eliminarse desde el complejo.'
      );
    }
    if (
      bookingSnap &&
      bookingSnap.exists &&
      bookingSnap.data?.complexId &&
      !isSameComplex(bookingSnap.data.complexId, targetComplexId)
    ) {
      throw new Error('La reserva asociada no pertenece al complejo activo.');
    }

    const lockEntries: Array<{ lockKey: string; snap: FinanceDocSnapshot }> = [];
    let resolvedCompData: Record<string, any> | null = null;
    if (opData.bookingId && bookingSnap && bookingSnap.exists && bookingSnap.data) {
      const bData = bookingSnap.data;
      bookingDateForCache = resolveBookingCanonicalDateForCache(bData);
      const rawBookingUid = bData.userId || bData.host_id || opUserId;
      metricUserId = !isSyntheticClientId(rawBookingUid)
        ? String(rawBookingUid).trim()
        : opUserId;
      metricUserPhone =
        String(
          bData.userPhone || bData.phone || opData.userPhone || opData.clientPhone || ''
        ).trim() || undefined;
      const normalizedComplexId = String(bData.complexId || targetComplexId).trim();
      const courtId = String(bData.courtId || bData.court_id || 'c_1');
      if (normalizedComplexId && courtId) {
        const compSnap = await t.getDoc(COMPLEJOS_COLLECTION, normalizedComplexId);
        const compData = compSnap.exists ? compSnap.data : null;
        resolvedCompData = compData;
        const schedule = normalizeComplexSchedule(compData);
        const affectedCourts = getOverlappingCourtIdsFromList(compData, courtId);
        const calendarDates = resolveLockCalendarDatesForBooking(bData, schedule);
        const descriptors = buildLockDescriptors(normalizedComplexId, affectedCourts, calendarDates);
        const lockSnaps = await Promise.all(
          descriptors.map((d) => t.getDoc(BOOKING_LOCKS_COLLECTION, d.lockKey))
        );
        descriptors.forEach((desc, idx) => {
          lockEntries.push({ lockKey: desc.lockKey, snap: lockSnaps[idx] });
        });
      }
    } else {
      metricUserId = opUserId;
      metricUserPhone =
        String(opData.userPhone || opData.clientPhone || '').trim() || undefined;
    }

    const isPosSale =
      opData.operationType === 'pos_sale' || (opData.operationType as string) === 'sale';
    const isPurchase = opData.operationType === 'purchase';
    const productQtyMap = new Map<string, number>();
    if ((isPosSale || isPurchase) && Array.isArray(opData.items)) {
      for (const it of opData.items) {
        const pId = String((it as any).productId || (it as any).id || '').trim();
        const qty = Math.max(0, Number((it as any).quantity || 0));
        if (pId && qty > 0) {
          productQtyMap.set(pId, (productQtyMap.get(pId) || 0) + qty);
        }
      }
    }
    if (isPurchase && productQtyMap.size === 0 && (opData as any).metadata?.productId) {
      const pId = String((opData as any).metadata.productId).trim();
      const qty = Math.max(0, Number((opData as any).metadata.quantity || 0));
      if (pId && qty > 0) productQtyMap.set(pId, qty);
    }

    const productEntries = await Promise.all(
      Array.from(productQtyMap.entries()).map(async ([pId, qty]) => {
        const pSnap = await t.getDoc(PRODUCTS_COLLECTION, pId);
        return { pId, qty, snap: pSnap };
      })
    );
    if (!resolvedCompData && productEntries.length > 0 && targetComplexId) {
      const compSnap = await t.getDoc(COMPLEJOS_COLLECTION, targetComplexId);
      resolvedCompData = compSnap.exists ? compSnap.data : null;
    }

    for (const pEntry of productEntries) {
      if (!pEntry.snap.exists || !pEntry.snap.data) continue;
      if (!isCatalogDocOwnedByComplex(pEntry.snap.data, targetComplexId)) {
        throw new CatalogQueryError(
          `Acceso bloqueado: el producto '${pEntry.pId}' no pertenece al complejo '${targetComplexId}'.`,
          {
            code: 'cross-complex-blocked',
            operation: 'mutate_catalog',
            complexId: targetComplexId,
          }
        );
      }
    }

    const balances = calculateFinancialBalances({
      contractualAmount: opData.contractualAmount,
      totalCollected: opData.totalCollected,
      totalRefunded: priorRefunded + refundAmount,
      isCancelled: true,
      retainDepositOnCancel,
    });

    const trans = validateStateTransition(opData.paymentStatus, balances.paymentStatus);
    if (!trans.valid) {
      throw new Error(trans.reason);
    }

    const debtToExtinguish = opData.currentAccountDebtAmount > 0 ? opData.currentAccountDebtAmount : 0;
    if (
      debtToExtinguish > 0 &&
      (!resolvedDebtUserId ||
        !userSnap ||
        !userSnap.exists ||
        !userSnap.data ||
        !isClientAccessibleToComplex(userSnap.data, targetComplexId))
    ) {
      throw new Error(
        'No se puede extinguir la deuda en cuenta corriente porque la ficha local del cliente no existe o no es accesible en este complejo.'
      );
    }

    // --- FASE DE ESCRITURA (todas las lecturas ya finalizaron) ---
    const opUpdatePayload = {
      ...adapter.cleanDocument({
        totalRefunded: balances.totalRefunded,
        netCollected: balances.netCollected,
        retainedAmount: balances.retainedAmount,
        amountPending: 0,
        paymentStatus: balances.paymentStatus,
        status: 'cancelado',
        currentAccountDebtAmount: 0,
        notes: params.notes
          ? `${opData.notes ? opData.notes + ' | ' : ''}Cancelación: ${params.notes}`
          : opData.notes,
      }),
      ...(params.idempotencyKey
        ? { idempotencyKeys: adapter.arrayUnion(params.idempotencyKey) }
        : {}),
      updatedAt: adapter.serverTimestamp(),
    };
    t.updateDoc(OPERATIONS_COLLECTION, params.operationId, opUpdatePayload);

    let refundMovementId: string | undefined = undefined;
    if (refundAmount > 0) {
      refundMovementId = generateFinanceUUID();
      const refundMovData = {
        ...adapter.cleanDocument({
          id: refundMovementId,
          complexId: targetComplexId,
          operationId: params.operationId,
          ...(opData.bookingId ? { bookingId: opData.bookingId } : {}),
          ticketCode: opData.ticketCode,
          idempotencyKey: params.idempotencyKey || generateFinanceUUID(),
          flow: 'expense' as const,
          category: 'refund' as const,
          amount: refundAmount,
          paymentMethod: refundMethod,
          userId: opData.userId || opData.clientId || null,
          responsibleName: opData.userName || opData.clientName,
          clearedCurrentAccountDebt: 0,
          notes: `Reintegro por cancelación: ${params.notes || ''}`,
          operatorId: params.operatorId,
        }),
        effectiveDate: adapter.serverTimestamp(),
        createdAt: adapter.serverTimestamp(),
      } as FinancialMovementDocument;
      t.setDoc(FINANCIAL_MOVEMENTS_COLLECTION, refundMovementId, refundMovData);

      if (params.idempotencyKey) {
        t.setDoc(IDEMPOTENCY_COLLECTION, params.idempotencyKey, {
          ...adapter.cleanDocument({
            idempotencyKey: params.idempotencyKey,
            complexId: targetComplexId,
            operationId: params.operationId,
            amount: refundAmount,
            paymentMethod: effectiveIdemMethod,
            flow: 'expense',
            status: 'completed',
            movementId: refundMovementId,
          }),
          createdAt: adapter.serverTimestamp(),
          completedAt: adapter.serverTimestamp(),
        });
      }
    } else if (params.idempotencyKey) {
      t.setDoc(IDEMPOTENCY_COLLECTION, params.idempotencyKey, {
        ...adapter.cleanDocument({
          idempotencyKey: params.idempotencyKey,
          complexId: targetComplexId,
          operationId: params.operationId,
          amount: 0,
          paymentMethod: effectiveIdemMethod,
          flow: 'expense',
          status: 'completed',
        }),
        createdAt: adapter.serverTimestamp(),
        completedAt: adapter.serverTimestamp(),
      });
    }

    let nextUserDebt: number | null = null;
    let updatedDebtUserId: string | null = null;
    if (
      debtToExtinguish > 0 &&
      resolvedDebtUserId &&
      userSnap &&
      userSnap.exists &&
      userSnap.data
    ) {
      const uData = userSnap.data;
      if (isClientAccessibleToComplex(uData, targetComplexId)) {
        const currentUserDebt = Math.max(0, Number(uData?.debt || 0));
        const nextDebtVal = Math.max(0, currentUserDebt - debtToExtinguish);
        t.updateDoc(USERS_COLLECTION, resolvedDebtUserId, {
          debt: nextDebtVal,
          updatedAt: adapter.serverTimestamp(),
        });
        nextUserDebt = nextDebtVal;
        updatedDebtUserId = resolvedDebtUserId;
      }
    }

    let updatedBooking = false;
    let beforeBookingSnapshot: Record<string, any> | null = null;
    let afterBookingSnapshot: Record<string, any> | null = null;
    let shouldSyncUserProjection = false;

    if (opData.bookingId && bookingSnap && bookingSnap.exists && bookingSnap.data) {
      const wasBookingCancelled = isBookingCancelledStatus(bookingSnap.data.status);
      beforeBookingSnapshot = { id: opData.bookingId, ...bookingSnap.data };
      const bookingCancelPatch = {
        status: 'cancelado',
        cancelledSource: 'complejo',
        paymentStatus: balances.paymentStatus,
        payment_status: balances.paymentStatus,
        retainedAmount: balances.retainedAmount,
        totalRefunded: balances.totalRefunded,
      };
      t.updateDoc(BOOKINGS_COLLECTION, opData.bookingId, {
        ...bookingCancelPatch,
        ...(params.idempotencyKey
          ? { idempotencyKeys: adapter.arrayUnion(params.idempotencyKey) }
          : {}),
        cancelledAt: adapter.serverTimestamp(),
        updatedAt: adapter.serverTimestamp(),
      });
      updatedBooking = true;
      afterBookingSnapshot = {
        ...beforeBookingSnapshot,
        ...bookingCancelPatch,
      };
      shouldSyncUserProjection = !wasBookingCancelled;

      for (const entry of lockEntries) {
        if (entry.snap.exists && entry.snap.data) {
          const bMap = { ...(entry.snap.data.bookings || {}) };
          if (bMap[opData.bookingId]) {
            delete bMap[opData.bookingId];
            t.updateDoc(BOOKING_LOCKS_COLLECTION, entry.lockKey, {
              bookings: bMap,
              updatedAt: adapter.serverTimestamp(),
            });
          }
        }
      }
    }

    const cancelComplexTz = resolvedCompData
      ? resolveTemporalTimeZone(resolvedCompData)
      : preResolvedTz;
    const nowParts = getComplexNowParts(cancelComplexTz);
    const dateStr = nowParts.ymd;
    const hoursStr = nowParts.hhmm;

    const updatedProducts: Array<{ productId: string; stock: number; batches: ProductBatch[] }> =
      [];
    for (const pEntry of productEntries) {
      if (!pEntry.snap.exists || !pEntry.snap.data) continue;
      const pData = pEntry.snap.data;
      if (isPosSale) {
        const restored = restoreProductBatches(pData, pEntry.pId, pEntry.qty, () =>
          generateFinanceUUID()
        );
        t.updateDoc(PRODUCTS_COLLECTION, pEntry.pId, {
          ...adapter.cleanDocument({
            stock: restored.newStock,
            batches: restored.updatedBatches,
          }),
          updatedAt: adapter.serverTimestamp(),
        });
        updatedProducts.push({
          productId: pEntry.pId,
          stock: restored.newStock,
          batches: restored.updatedBatches,
        });
        t.setNewDoc(INVENTORY_MOVEMENTS_COLLECTION, {
          ...adapter.cleanDocument({
            productId: pEntry.pId,
            complexId: targetComplexId,
            type: 'restock',
            typeLabel: 'Ajuste por cancelación',
            quantity: pEntry.qty,
            resultingStock: restored.newStock,
            date: dateStr,
            time: hoursStr,
            actorName: params.operatorId || 'Administrador',
            notes: `Cancelación venta · Ticket ${opData.ticketCode}`,
            operationId: params.operationId,
          }),
          createdAt: adapter.serverTimestamp(),
        });
      } else if (isPurchase) {
        const currentStock = Math.max(0, Number(pData.stock || 0));
        const newStock = Math.max(0, currentStock - pEntry.qty);
        const existingBatches: ProductBatch[] = Array.isArray(pData.batches) ? pData.batches : [];
        const filteredBatches = existingBatches.filter((b) => b.operationId !== params.operationId);
        t.updateDoc(PRODUCTS_COLLECTION, pEntry.pId, {
          ...adapter.cleanDocument({
            stock: newStock,
            batches: filteredBatches,
          }),
          updatedAt: adapter.serverTimestamp(),
        });
        updatedProducts.push({
          productId: pEntry.pId,
          stock: newStock,
          batches: filteredBatches,
        });
        t.setNewDoc(INVENTORY_MOVEMENTS_COLLECTION, {
          ...adapter.cleanDocument({
            productId: pEntry.pId,
            complexId: targetComplexId,
            type: 'adjustment',
            typeLabel: 'Anulación compra',
            quantity: -pEntry.qty,
            resultingStock: newStock,
            date: dateStr,
            time: hoursStr,
            actorName: params.operatorId || 'Administrador',
            notes: `Cancelación compra · Ticket ${opData.ticketCode}`,
            operationId: params.operationId,
          }),
          createdAt: adapter.serverTimestamp(),
        });
      }
    }

    return {
      success: true,
      paymentStatus: balances.paymentStatus,
      refundMovementId,
      retainedAmount: balances.retainedAmount,
      totalRefunded: balances.totalRefunded,
      nextUserDebt,
      updatedDebtUserId,
      updatedBooking,
      beforeBooking: beforeBookingSnapshot,
      afterBooking: afterBookingSnapshot,
      shouldSyncUserProjection,
      updatedProducts,
      cancelledOpForCache: {
        ...opData,
        id: params.operationId,
        complexId: targetComplexId,
        totalRefunded: balances.totalRefunded,
        netCollected: balances.netCollected,
        retainedAmount: balances.retainedAmount,
        amountPending: 0,
        paymentStatus: balances.paymentStatus,
        status: 'cancelado',
        currentAccountDebtAmount: 0,
      } as Record<string, any>,
      alreadyProcessed: false as const,
    };
  });

  let projectionSyncWarning: string | undefined = undefined;

  if (!result.alreadyProcessed) {
    if (result.nextUserDebt !== null && result.nextUserDebt !== undefined && result.updatedDebtUserId) {
      patchClientDebtInCache(targetComplexId, result.updatedDebtUserId, result.nextUserDebt);
    }

    for (const updProd of result.updatedProducts) {
      patchProductStockInCache(targetComplexId, updProd.productId, {
        stock: updProd.stock,
        batches: updProd.batches,
      });
    }

    if (findCachedOperationById(params.operationId, targetComplexId, { allowStale: true })) {
      patchFinanceEntityInCache(targetComplexId, 'operations', params.operationId, {
        totalRefunded: result.totalRefunded,
        retainedAmount: result.retainedAmount,
        amountPending: 0,
        paymentStatus: result.paymentStatus,
        status: 'cancelado',
        currentAccountDebtAmount: 0,
      });
    } else if (result.cancelledOpForCache) {
      upsertFinanceEntityInCache(targetComplexId, 'operations', result.cancelledOpForCache as any);
    }

    if (result.updatedBooking && opBookingId) {
      patchBookingsInCache(targetComplexId, [
        {
          id: opBookingId,
          patch: {
            status: 'cancelado',
            cancelledSource: 'complejo',
            paymentStatus: result.paymentStatus,
            payment_status: result.paymentStatus,
            retainedAmount: result.retainedAmount,
            totalRefunded: result.totalRefunded,
          },
        },
      ]);
      invalidateBookingsCache(targetComplexId, {
        ...(bookingDateForCache
          ? { ranges: [{ startDate: bookingDateForCache, endDate: bookingDateForCache }] }
          : {}),
        bookingIds: [opBookingId],
        createdSource: 'complejo',
        ...(result.beforeBooking?.status
          ? { previousStatus: String(result.beforeBooking.status) }
          : {}),
        nextStatus: 'cancelado',
        preserveEntityStore: true,
        preserveFullComplex: true,
        preservePageListOnUpdate: false,
        mutationKind: 'cancelled',
        affectsFinance: true,
        affectsSchedule: true,
        affectsStatus: true,
        affectsMembership: true,
        reason: 'cancel_operation',
      });
    }

    const nowMs = Date.now();
    invalidateFinanceCache(targetComplexId, {
      collections: ['operations', 'financial_movements'],
      operationIds: [params.operationId],
      ...(opBookingId ? { bookingIds: [opBookingId] } : {}),
      timeWindowMs: { startMs: nowMs - 86400000, endMs: nowMs + 86400000 },
      affectsPending: true,
      userIds: opUserId ? [opUserId] : [],
      reason: 'cancel_operation',
    });

    if (result.updatedBooking && opBookingId && result.shouldSyncUserProjection) {
      const projectionErrors: string[] = [];

      if (adapter.onBookingProjectionSync && result.beforeBooking && result.afterBooking) {
        try {
          await adapter.onBookingProjectionSync({
            complexId: targetComplexId,
            bookingId: opBookingId,
            beforeBooking: result.beforeBooking,
            afterBooking: result.afterBooking,
          });
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          projectionErrors.push(`projection: ${msg}`);
          console.error(
            '[Finance] La cancelación financiera se confirmó, pero falló la sincronización de proyección de Usuarios:',
            { complexId: targetComplexId, operationId: params.operationId, bookingId: opBookingId, error: err }
          );
        }
      }

      if (adapter.syncUserMetricsWithBookings && (metricUserId || metricUserPhone)) {
        try {
          await adapter.syncUserMetricsWithBookings({
            userId: metricUserId,
            userPhone: metricUserPhone,
            complexId: targetComplexId,
          });
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          projectionErrors.push(`metrics: ${msg}`);
          console.error(
            '[Finance] La cancelación financiera se confirmó, pero falló la actualización de métricas de Usuarios:',
            { complexId: targetComplexId, operationId: params.operationId, bookingId: opBookingId, error: err }
          );
        }
      }

      if (projectionErrors.length > 0) {
        projectionSyncWarning = projectionErrors.join(' | ');
      }
    }
  }

  return {
    success: result.success,
    paymentStatus: result.paymentStatus,
    refundMovementId: result.refundMovementId,
    ...(result.alreadyProcessed ? { alreadyProcessed: true } : {}),
    ...(projectionSyncWarning ? { projectionSyncWarning } : {}),
  };
}

export async function permanentlyDeleteFinancialRecordWithAdapter(
  params: {
    complexId: string;
    operationId?: string | null;
    movementId?: string | null;
    bookingId?: string | null;
    isLegacyTransaction?: boolean;
  },
  adapter: FinanceMutationAdapter
): Promise<{ success: boolean }> {
  let opId = params.operationId ? String(params.operationId).trim() : null;
  const movId = params.movementId ? String(params.movementId).trim() : null;
  let bId = params.bookingId ? String(params.bookingId).trim() : null;
  const trackedIdemKeys = new Set<string>();

  let movDocData: any = null;
  let movExists = false;
  if (movId) {
    const mSnap = await adapter.fetchDoc(FINANCIAL_MOVEMENTS_COLLECTION, movId);
    if (mSnap.exists && mSnap.data) {
      movExists = true;
      movDocData = mSnap.data;
      if (movDocData.idempotencyKey) trackedIdemKeys.add(String(movDocData.idempotencyKey));
      if (!opId && movDocData.operationId) {
        opId = String(movDocData.operationId).trim();
      }
      if (!bId && movDocData.bookingId) {
        bId = String(movDocData.bookingId).trim();
      }
    }
  }

  let opDocData: any = null;
  let opDocExists = false;
  let txDocExists = false;
  if (opId) {
    const [opSnap, txSnap] = await Promise.all([
      adapter.fetchDoc(OPERATIONS_COLLECTION, opId),
      adapter.fetchDoc(TRANSACTIONS_COLLECTION, opId),
    ]);
    opDocExists = opSnap.exists;
    txDocExists = txSnap.exists;
    if (opSnap.exists && opSnap.data) {
      opDocData = opSnap.data;
    } else if (txSnap.exists && txSnap.data) {
      opDocData = txSnap.data;
    }
    if (opDocData) {
      if (opDocData.idempotencyKey) trackedIdemKeys.add(String(opDocData.idempotencyKey));
      if (Array.isArray(opDocData.idempotencyKeys)) {
        opDocData.idempotencyKeys.forEach((k: any) => k && trackedIdemKeys.add(String(k)));
      }
      if (!bId && opDocData.bookingId) {
        bId = String(opDocData.bookingId).trim();
      }
    }
  }

  let resolvedBookingId = bId;
  if (!resolvedBookingId) {
    if (opId && opId.endsWith('-booking')) {
      resolvedBookingId = opId.replace('-booking', '');
    } else if (movId && movId.includes('_deposit_legacy')) {
      resolvedBookingId = movId.split('_deposit_legacy')[0];
    } else if (movDocData?.operationId && movDocData.operationId.endsWith('-booking')) {
      resolvedBookingId = movDocData.operationId.replace('-booking', '');
    } else if (movDocData?.operationId && movDocData.operationId.includes('_deposit_legacy')) {
      resolvedBookingId = movDocData.operationId.split('_deposit_legacy')[0];
    }
  }

  const isOpBookingType = Boolean(
    resolvedBookingId ||
      (opDocData &&
        (opDocData.bookingId ||
          opDocData.operationType === 'court_booking' ||
          opDocData.operationType === 'booking')) ||
      (movDocData &&
        movDocData.category === 'Alquiler de Cancha' &&
        (movDocData.bookingId || movDocData.operationId))
  );

  // CASO A — Corresponde a una Reserva de Cancha: eliminación total en cascada
  if (isOpBookingType) {
    const finalBookingId =
      resolvedBookingId || opDocData?.bookingId || movDocData?.bookingId || opId?.replace('-booking', '');
    if (finalBookingId) {
      await adapter.permanentlyDeleteBooking(finalBookingId);
      const targetDelComplex = String(
        params.complexId || movDocData?.complexId || opDocData?.complexId || ''
      ).trim();
      const wasAlreadyCoveredByBookingCascade = Boolean(
        movId &&
          movDocData &&
          (String(movDocData.bookingId || '').trim() === String(finalBookingId) ||
            String(movDocData.operationId || '').trim() === `${finalBookingId}-booking`)
      );

      if (movId && movExists) {
        const remainingMovSnap = await adapter.fetchDoc(FINANCIAL_MOVEMENTS_COLLECTION, movId);
        if (remainingMovSnap.exists || !wasAlreadyCoveredByBookingCascade) {
          if (remainingMovSnap.exists) {
            await adapter.deleteDoc(FINANCIAL_MOVEMENTS_COLLECTION, movId);
          }
        }
      }
      const effectiveOrphanOpId =
        opId || (movDocData?.operationId ? String(movDocData.operationId).trim() : null);
      if (effectiveOrphanOpId && (opDocExists || txDocExists)) {
        const [remOpSnap, remTxSnap] = await Promise.all([
          opDocExists
            ? adapter.fetchDoc(OPERATIONS_COLLECTION, effectiveOrphanOpId)
            : Promise.resolve(null),
          txDocExists
            ? adapter.fetchDoc(TRANSACTIONS_COLLECTION, effectiveOrphanOpId)
            : Promise.resolve(null),
        ]);
        if (remOpSnap && remOpSnap.exists) {
          await adapter.deleteDoc(OPERATIONS_COLLECTION, effectiveOrphanOpId);
        }
        if (remTxSnap && remTxSnap.exists) {
          await adapter.deleteDoc(TRANSACTIONS_COLLECTION, effectiveOrphanOpId);
        }
      }

      if (targetDelComplex) {
        deleteBookingFromCache(targetDelComplex, String(finalBookingId), {
          reason: 'booking_record_deleted',
        });
        if (effectiveOrphanOpId) {
          deleteFinanceEntityFromCache(
            targetDelComplex,
            'operations',
            effectiveOrphanOpId,
            'booking_record_deleted'
          );
          deleteFinanceEntityFromCache(
            targetDelComplex,
            'transactions',
            effectiveOrphanOpId,
            'booking_record_deleted'
          );
        }
        if (movId) {
          deleteFinanceEntityFromCache(
            targetDelComplex,
            'financial_movements',
            movId,
            'booking_record_deleted'
          );
        }
        invalidateBookingsCache(targetDelComplex, {
          bookingIds: [String(finalBookingId)],
          reason: 'booking_record_deleted',
          preserveEntityStore: true,
          preserveFullComplex: true,
          mutationKind: 'deleted',
          affectsFinance: true,
          affectsSchedule: true,
          affectsStatus: true,
          affectsMembership: true,
        });
        invalidateFinanceCache(targetDelComplex, {
          collections: ['operations', 'financial_movements', 'transactions'],
          ...(effectiveOrphanOpId ? { operationIds: [effectiveOrphanOpId] } : {}),
          bookingIds: [String(finalBookingId)],
          affectsPending: true,
          reason: 'booking_record_deleted',
        });
      }
      return { success: true };
    }
  }

  // CASO B — Operación de Mostrador (pos_sale), Compra (purchase) o Gasto (expense)
  const effectiveOpId = opId || movDocData?.operationId || null;
  const targetComplexId = String(
    opDocData?.complexId || movDocData?.complexId || params.complexId || ''
  ).trim();

  const deleteRefsByPath = new Map<string, { collectionName: string; id: string }>();
  const deletedFmIds = new Set<string>();
  const deletedTxIds = new Set<string>();
  const anchorRefs: Array<{ collectionName: string; id: string }> = [];
  const subDocRefs: Array<{ collectionName: string; id: string }> = [];

  const queueSubRef = (collectionName: string, id: string) => {
    const key = `${collectionName}/${id}`;
    if (!id || deleteRefsByPath.has(key)) return;
    const item = { collectionName, id };
    deleteRefsByPath.set(key, item);
    subDocRefs.push(item);
  };
  const queueAnchorRef = (collectionName: string, id: string) => {
    const key = `${collectionName}/${id}`;
    if (!id || deleteRefsByPath.has(key)) return;
    const item = { collectionName, id };
    deleteRefsByPath.set(key, item);
    anchorRefs.push(item);
  };

  if (effectiveOpId) {
    if (opDocExists) {
      queueAnchorRef(OPERATIONS_COLLECTION, String(effectiveOpId));
    }
    if (txDocExists) {
      queueAnchorRef(TRANSACTIONS_COLLECTION, String(effectiveOpId));
      deletedTxIds.add(String(effectiveOpId));
    }

    if (targetComplexId) {
      try {
        const fmDocs = await adapter.queryWhere(FINANCIAL_MOVEMENTS_COLLECTION, [
          ['complexId', targetComplexId],
          ['operationId', String(effectiveOpId)],
        ]);
        fmDocs.forEach((d) => {
          const mData = d.data;
          if (String(mData.operationId || '') === String(effectiveOpId)) {
            if (mData.idempotencyKey) trackedIdemKeys.add(String(mData.idempotencyKey));
            deletedFmIds.add(String(d.id));
            queueSubRef(FINANCIAL_MOVEMENTS_COLLECTION, d.id);
          }
        });
      } catch (qErr: any) {
        if (qErr?.code === 'failed-precondition') {
          console.error(
            '[Firestore] Índice faltante en financial_movements (complexId, operationId): abortando sin scan completo.'
          );
        }
        throw qErr;
      }

      try {
        const imDocs = await adapter.queryWhere(INVENTORY_MOVEMENTS_COLLECTION, [
          ['complexId', targetComplexId],
          ['operationId', String(effectiveOpId)],
        ]);
        imDocs.forEach((d) => {
          if (String(d.data.operationId || '') === String(effectiveOpId)) {
            queueSubRef(INVENTORY_MOVEMENTS_COLLECTION, d.id);
          }
        });
      } catch (qErr: any) {
        if (qErr?.code === 'failed-precondition') {
          console.error(
            '[Firestore] Índice faltante en inventory_movements (complexId, operationId): abortando sin scan completo.'
          );
        }
        throw qErr;
      }

      try {
        const txDocs = await adapter.queryWhere(TRANSACTIONS_COLLECTION, [
          ['complexId', targetComplexId],
          ['operationId', String(effectiveOpId)],
        ]);
        txDocs.forEach((d) => {
          if (
            String(d.id) !== String(effectiveOpId) &&
            String(d.data.operationId || '') === String(effectiveOpId)
          ) {
            deletedTxIds.add(String(d.id));
            queueSubRef(TRANSACTIONS_COLLECTION, d.id);
          }
        });
      } catch (qErr: any) {
        if (qErr?.code === 'failed-precondition') {
          console.error(
            '[Firestore] Índice faltante en transactions (complexId, operationId): abortando sin scan completo.'
          );
        }
        throw qErr;
      }
    }
  }

  if (trackedIdemKeys.size > 0) {
    const idemSnaps = await Promise.all(
      Array.from(trackedIdemKeys).map(async (k) => {
        try {
          return await adapter.fetchDoc(IDEMPOTENCY_COLLECTION, k);
        } catch (idemErr: any) {
          if (idemErr?.code === 'permission-denied' || idemErr?.code === 'not-found') {
            return null;
          }
          throw idemErr;
        }
      })
    );
    idemSnaps.forEach((s) => {
      if (s && s.exists) queueSubRef(IDEMPOTENCY_COLLECTION, s.id);
    });
  }

  if (effectiveOpId && trackedIdemKeys.size === 0) {
    try {
      const idempDocs = await adapter.queryWhere(IDEMPOTENCY_COLLECTION, [
        ['operationId', String(effectiveOpId)],
      ]);
      idempDocs.forEach((d) => {
        if (!trackedIdemKeys.has(d.id)) {
          queueSubRef(IDEMPOTENCY_COLLECTION, d.id);
        }
      });
    } catch (listErr: any) {
      if (listErr?.code !== 'permission-denied') {
        throw listErr;
      }
    }
  }

  if (movId && movExists && !deletedFmIds.has(movId)) {
    deletedFmIds.add(movId);
    queueAnchorRef(FINANCIAL_MOVEMENTS_COLLECTION, movId);
  }

  let saleRestoreMap: Map<string, number> | null = null;
  let purchaseRevert: { productId: string; qty: number } | null = null;
  let debtRevert: { userId: string; debtAmt: number; opComplex: any } | null = null;

  if (opDocData) {
    const isSale =
      opDocData.operationType === 'pos_sale' ||
      opDocData.type === 'pos' ||
      opDocData.type === 'sale';
    const isPurchase =
      opDocData.operationType === 'purchase' ||
      opDocData.type === 'purchase' ||
      opDocData.type === 'compra';

    if (isSale && Array.isArray(opDocData.items)) {
      const qtyByProduct = new Map<string, number>();
      for (const it of opDocData.items) {
        const pId = String(it.productId || it.id || '').trim();
        const qty = Number(it.quantity) || 0;
        if (pId && qty > 0) {
          qtyByProduct.set(pId, (qtyByProduct.get(pId) || 0) + qty);
        }
      }
      if (qtyByProduct.size > 0) {
        saleRestoreMap = qtyByProduct;
      }
    } else if (isPurchase) {
      const pId =
        opDocData.productId ||
        opDocData.metadata?.productId ||
        (Array.isArray(opDocData.items) && opDocData.items[0]?.productId) ||
        (Array.isArray(opDocData.items) && opDocData.items[0]?.id);
      const qty = Number(
        opDocData.quantity ??
          opDocData.metadata?.quantity ??
          (Array.isArray(opDocData.items) && opDocData.items[0]?.quantity) ??
          0
      );
      if (pId && qty > 0) {
        purchaseRevert = { productId: String(pId), qty };
      }
    }

    const debtAmt = Number(opDocData.currentAccountDebtAmount || 0);
    const rawDebtUserId = opDocData.userId || opDocData.clientId;
    const opDebtComplex = String(opDocData.complexId || targetComplexId || '').trim();
    if (debtAmt > 0) {
      if (isSyntheticClientId(rawDebtUserId) || !opDebtComplex) {
        throw new Error(
          'No se puede eliminar la operación con deuda en cuenta corriente porque no está asociada a un cliente local válido del complejo.'
        );
      }
      const canAccessDebtUser = await precheckUserDocAccessible(
        String(rawDebtUserId).trim(),
        opDebtComplex,
        adapter
      );
      if (!canAccessDebtUser) {
        throw new Error(
          'No se puede eliminar la operación con deuda en cuenta corriente porque la ficha local del cliente no existe o no es accesible en este complejo.'
        );
      }
      debtRevert = {
        userId: String(rawDebtUserId).trim(),
        debtAmt,
        opComplex: opDebtComplex,
      };
    }
  }

  const totalReversalWrites =
    (saleRestoreMap ? saleRestoreMap.size : 0) + (purchaseRevert ? 1 : 0) + (debtRevert ? 1 : 0);
  const totalDeleteRefs = subDocRefs.length + anchorRefs.length;

  const revertedProductsForCache: Array<{
    productId: string;
    stock: number;
    batches: ProductBatch[];
  }> = [];
  if (totalReversalWrites > 0 || totalDeleteRefs > 0) {
    const runAtomicAnchorAndReversalTx = async (
      refsInsideTx: Array<{ collectionName: string; id: string }>
    ) => {
      await adapter.runTransaction(async (t) => {
        const productReads: Array<
          | { prodId: string; mode: 'sale'; qty: number }
          | { prodId: string; mode: 'purchase'; qty: number }
        > = [];
        if (saleRestoreMap) {
          for (const [pId, qty] of saleRestoreMap.entries()) {
            productReads.push({ prodId: pId, mode: 'sale', qty });
          }
        } else if (purchaseRevert) {
          productReads.push({
            prodId: purchaseRevert.productId,
            mode: 'purchase',
            qty: purchaseRevert.qty,
          });
        }

        const productSnaps = await Promise.all(
          productReads.map((item) => t.getDoc(PRODUCTS_COLLECTION, item.prodId))
        );
        const userDocSnap = debtRevert
          ? await t.getDoc(USERS_COLLECTION, debtRevert.userId)
          : null;

        if (
          debtRevert &&
          (!userDocSnap ||
            !userDocSnap.exists ||
            !userDocSnap.data ||
            !isClientAccessibleToComplex(userDocSnap.data, debtRevert.opComplex))
        ) {
          throw new Error(
            'No se puede revertir la deuda en cuenta corriente porque la ficha local del cliente no existe o no es accesible en este complejo.'
          );
        }

        revertedProductsForCache.length = 0;
        productSnaps.forEach((pSnap, idx) => {
          if (!pSnap.exists || !pSnap.data) return;
          const spec = productReads[idx];
          const pData = pSnap.data as Record<string, any>;
          const prodIdResolved = pSnap.id || spec.prodId;
          if (spec.mode === 'sale') {
            const restored = restoreProductBatches(pData, prodIdResolved, spec.qty, () =>
              generateFinanceUUID()
            );
            t.updateDoc(PRODUCTS_COLLECTION, spec.prodId, {
              stock: restored.newStock,
              batches: restored.updatedBatches,
              updatedAt: adapter.serverTimestamp(),
            });
            revertedProductsForCache.push({
              productId: prodIdResolved,
              stock: restored.newStock,
              batches: restored.updatedBatches,
            });
          } else {
            const currentStock = Number(pData.stock || 0);
            const nextStock = Math.max(0, currentStock - spec.qty);
            const existingBatches: ProductBatch[] = Array.isArray(pData.batches)
              ? pData.batches
              : [];
            const filteredBatches = effectiveOpId
              ? existingBatches.filter((b) => b.operationId !== String(effectiveOpId))
              : existingBatches;
            t.updateDoc(PRODUCTS_COLLECTION, spec.prodId, {
              stock: nextStock,
              batches: filteredBatches,
              updatedAt: adapter.serverTimestamp(),
            });
            revertedProductsForCache.push({
              productId: prodIdResolved,
              stock: nextStock,
              batches: filteredBatches,
            });
          }
        });

        let revertedDebtValue: number | null = null;
        if (debtRevert && userDocSnap && userDocSnap.exists && userDocSnap.data) {
          const uData = userDocSnap.data;
          if (isClientAccessibleToComplex(uData, debtRevert.opComplex)) {
            const currentDebt = Math.max(0, Number(uData?.debt || 0));
            const nextDebt = Math.max(0, currentDebt - debtRevert.debtAmt);
            t.updateDoc(USERS_COLLECTION, debtRevert.userId, {
              debt: nextDebt,
              updatedAt: adapter.serverTimestamp(),
            });
            revertedDebtValue = nextDebt;
          }
        }

        refsInsideTx.forEach((ref) => t.deleteDoc(ref.collectionName, ref.id));
        if (revertedDebtValue !== null && debtRevert) {
          patchClientDebtInCache(debtRevert.opComplex, debtRevert.userId, revertedDebtValue);
        }
      });
    };

    if (totalReversalWrites > 0) {
      const maxRefsInTx = Math.max(anchorRefs.length, 450 - totalReversalWrites);
      if (subDocRefs.length + anchorRefs.length <= maxRefsInTx) {
        await runAtomicAnchorAndReversalTx([...subDocRefs, ...anchorRefs]);
      } else {
        for (let i = 0; i < subDocRefs.length; i += 450) {
          await adapter.deleteDocsBatch(subDocRefs.slice(i, i + 450));
        }
        await runAtomicAnchorAndReversalTx([...anchorRefs]);
      }
    } else {
      const allRefs = [...subDocRefs, ...anchorRefs];
      for (let i = 0; i < allRefs.length; i += 450) {
        await adapter.deleteDocsBatch(allRefs.slice(i, i + 450));
      }
    }
  }

  const targetInvalidateComplex = String(
    params.complexId || movDocData?.complexId || opDocData?.complexId || ''
  ).trim();
  if (targetInvalidateComplex) {
    for (const revProd of revertedProductsForCache) {
      patchProductStockInCache(targetInvalidateComplex, revProd.productId, {
        stock: revProd.stock,
        batches: revProd.batches,
      });
    }
    if (effectiveOpId) {
      deleteFinanceEntityFromCache(
        targetInvalidateComplex,
        'operations',
        String(effectiveOpId),
        'financial_record_deleted'
      );
    }
    if (movId && !deletedFmIds.has(movId)) {
      deleteFinanceEntityFromCache(
        targetInvalidateComplex,
        'financial_movements',
        movId,
        'financial_record_deleted'
      );
    }
    for (const delFmId of deletedFmIds) {
      deleteFinanceEntityFromCache(
        targetInvalidateComplex,
        'financial_movements',
        delFmId,
        'financial_record_deleted'
      );
    }
    for (const delTxId of deletedTxIds) {
      deleteFinanceEntityFromCache(
        targetInvalidateComplex,
        'transactions',
        delTxId,
        'financial_record_deleted'
      );
    }
    if (bId) {
      invalidateBookingsCache(targetInvalidateComplex, {
        bookingIds: [bId],
        preserveEntityStore: true,
        preserveFullComplex: true,
        preserveAgendaSections: true,
        preserveRangeEntries: true,
        preservePageListOnUpdate: true,
        mutationKind: 'updated_payment',
        affectsFinance: true,
        affectsSchedule: false,
        affectsStatus: false,
        affectsMembership: false,
        reason: 'financial_record_deleted',
      });
    }
    const delUserId = !isSyntheticClientId(
      opDocData?.userId || opDocData?.clientId || movDocData?.userId
    )
      ? String(opDocData?.userId || opDocData?.clientId || movDocData?.userId).trim()
      : null;
    invalidateFinanceCache(targetInvalidateComplex, {
      collections: ['operations', 'financial_movements', 'transactions'],
      ...(effectiveOpId ? { operationIds: [String(effectiveOpId)] } : {}),
      ...(bId ? { bookingIds: [bId] } : {}),
      affectsPending: true,
      userIds: delUserId ? [delUserId] : [],
      reason: 'financial_record_deleted',
    });
  }
  return { success: true };
}

export async function registerOperationPaymentsBatchWithAdapter(
  params: {
    complexId: string;
    operationId: string;
    operatorId: string;
    payments: Array<{
      amount: number;
      paymentMethod: FinancialPaymentMethod;
      idempotencyKey: string;
      notes?: string;
    }>;
    notes?: string;
    idempotencyKey?: string;
  },
  adapter: FinanceMutationAdapter
): Promise<PaymentRegistrationResult> {
  const targetComplexId = String(params.complexId || '').trim();
  if (!targetComplexId) {
    throw new Error('complexId requerido para registrar cobros.');
  }

  const realPayments = (Array.isArray(params.payments) ? params.payments : [])
    .map((p) => ({
      amount: Math.max(0, Number(p?.amount) || 0),
      paymentMethod: normalizeMonetaryPaymentMethod(p?.paymentMethod || (p as any)?.method),
      idempotencyKey: p?.idempotencyKey,
      notes: p?.notes,
    }))
    .filter(
      (
        p
      ): p is {
        amount: number;
        paymentMethod: FinancialPaymentMethod;
        idempotencyKey: string;
        notes: string | undefined;
      } => p.amount > 0 && p.paymentMethod !== null
    );

  const totalAmount = realPayments.reduce((s, p) => s + p.amount, 0);
  if (totalAmount <= 0 || realPayments.length === 0) {
    throw new Error(
      'El importe total a cobrar debe ser mayor a 0 con un método monetario válido.'
    );
  }

  if (realPayments.length === 1) {
    const single = realPayments[0];
    return await registerOperationPaymentWithAdapter(
      {
        complexId: targetComplexId,
        operationId: params.operationId,
        amount: single.amount,
        paymentMethod: single.paymentMethod,
        idempotencyKey: params.idempotencyKey || single.idempotencyKey,
        operatorId: params.operatorId,
        notes: single.notes || params.notes,
      },
      adapter
    );
  }

  const batchIdemKey = params.idempotencyKey || realPayments[0].idempotencyKey;

  const preOp = await precheckOperationExistsWithAdapter(
    targetComplexId,
    params.operationId,
    adapter
  );
  if (!preOp.exists) {
    throw new Error(`Operación '${params.operationId}' no encontrada.`);
  }

  const preUserCandidate = preOp.opData ? preOp.opData.userId || preOp.opData.clientId : null;
  const shouldCheckUserDebt = Boolean(
    preOp.opData && Number(preOp.opData.currentAccountDebtAmount || 0) > 0
  );
  if (shouldCheckUserDebt && isSyntheticClientId(preUserCandidate)) {
    throw new Error(
      'No se puede registrar el cobro porque la deuda en cuenta corriente no está vinculada a una ficha local válida.'
    );
  }
  const canAccessUserDebt =
    shouldCheckUserDebt && !isSyntheticClientId(preUserCandidate)
      ? await precheckUserDocAccessible(preUserCandidate, targetComplexId, adapter)
      : false;
  if (shouldCheckUserDebt && !canAccessUserDebt) {
    throw new Error(
      'Acceso denegado: no se puede cobrar la deuda en cuenta corriente porque la ficha local del cliente no existe o no es accesible en este complejo.'
    );
  }

  let updatedBooking = false;
  let opBookingId: string | null = null;
  let opUserId: string | null = null;
  let bookingDateForCache: string | null = null;
  try {
    const result = await adapter.runTransaction(async (t) => {
      const opSnap = await t.getDoc(OPERATIONS_COLLECTION, params.operationId);
      if (!opSnap.exists || !opSnap.data) {
        throw new Error(`Operación '${params.operationId}' no encontrada.`);
      }

      const opData = opSnap.data as OperationDocument;
      opBookingId = opData.bookingId ? String(opData.bookingId).trim() : null;
      opUserId = !isSyntheticClientId(opData.userId || opData.clientId)
        ? String(opData.userId || opData.clientId).trim()
        : null;
      const resolvedDebtUserId =
        opUserId && Number(opData.currentAccountDebtAmount || 0) > 0 && canAccessUserDebt
          ? opUserId
          : null;

      const [userSnap, bookingSnap] = await Promise.all([
        resolvedDebtUserId ? t.getDoc(USERS_COLLECTION, resolvedDebtUserId) : Promise.resolve(null),
        opData.bookingId
          ? t.getDoc(BOOKINGS_COLLECTION, String(opData.bookingId))
          : Promise.resolve(null),
      ]);

      const idemSnaps = await Promise.all(
        [batchIdemKey, ...realPayments.map((p) => p.idempotencyKey)]
          .filter((k, idx, arr) => Boolean(k) && arr.indexOf(k) === idx)
          .map((k) => t.getDoc(IDEMPOTENCY_COLLECTION, k))
      );

      const opComplex = opData.complexId;
      if (opComplex && !isSameComplex(opComplex, targetComplexId)) {
        throw new Error('La operación no pertenece al complejo activo.');
      }
      if (isJogoBillingOperation(opData)) {
        throw new Error(
          'Los cobros de Jogo solo pueden ser registrados por la administración de Jogo.'
        );
      }
      if (
        ['cancelled_unpaid', 'cancelled_retained', 'fully_refunded'].includes(opData.paymentStatus)
      ) {
        throw new Error(
          `No se pueden registrar cobros sobre una operación cancelada (${opData.paymentStatus}).`
        );
      }
      if (opData.amountPending <= 0) {
        throw new Error('La operación ya se encuentra totalmente saldada.');
      }

      const completedSnap = idemSnaps.find(
        (s) => s.exists && (s.data as IdempotencyRecord)?.status === 'completed'
      );
      if (completedSnap) {
        return {
          success: true,
          operationId: params.operationId,
          movementId: (completedSnap.data as IdempotencyRecord)?.movementId || null,
          ticketCode: opData.ticketCode,
          paymentStatus: opData.paymentStatus,
          amountPending: opData.amountPending,
          currentAccountDebtAmount: opData.currentAccountDebtAmount,
          clearedCurrentAccountDebt: 0,
          alreadyProcessed: true,
        };
      }

      const newTotalCollected = opData.totalCollected + totalAmount;
      const balances = calculateFinancialBalances({
        contractualAmount: opData.contractualAmount,
        totalCollected: newTotalCollected,
        totalRefunded: opData.totalRefunded,
      });

      const trans = validateStateTransition(opData.paymentStatus, balances.paymentStatus);
      if (!trans.valid) {
        throw new Error(trans.reason);
      }

      let clearedDebt = 0;
      let remainingOpDebt = 0;
      if (opData.currentAccountDebtAmount > 0) {
        const clearing = calculateCurrentAccountClearing(
          opData.currentAccountDebtAmount,
          totalAmount
        );
        clearedDebt = clearing.clearedDebtAmount;
        remainingOpDebt = clearing.remainingOperationDebt;
      }

      if (
        clearedDebt > 0 &&
        (!resolvedDebtUserId ||
          !userSnap ||
          !userSnap.exists ||
          !userSnap.data ||
          !isClientAccessibleToComplex(userSnap.data, targetComplexId))
      ) {
        throw new Error(
          'Acceso denegado: no se puede liquidar la deuda en cuenta corriente porque la ficha local del cliente no existe o no es accesible en este complejo.'
        );
      }

      const isExpense = opData.operationType === 'expense' || opData.operationType === 'purchase';
      const movementFlow: 'income' | 'expense' = isExpense ? 'expense' : 'income';
      const category: FinancialMovementCategory = isExpense
        ? 'expense_payment'
        : opData.operationType === 'court_booking'
          ? 'booking_settlement'
          : 'sale_collection';

      const builtBatchMov = buildSingleMovementPayload({
        payments: realPayments,
        complexId: targetComplexId,
        operationId: params.operationId,
        bookingId: opData.bookingId || null,
        ticketCode: opData.ticketCode,
        flow: movementFlow,
        category,
        responsibleName: opData.userName || opData.clientName || 'NN',
        userId: opData.userId || opData.clientId || null,
        userPhone: opData.userPhone || opData.clientPhone || '',
        clearedCurrentAccountDebt: clearedDebt,
        notes: params.notes || '',
        operatorId: params.operatorId,
        idempotencyKey: batchIdemKey,
      });

      if (!builtBatchMov) {
        throw new Error('El importe total a cobrar debe ser mayor a 0.');
      }

      t.setDoc(FINANCIAL_MOVEMENTS_COLLECTION, builtBatchMov.movId, builtBatchMov.movDocData);

      t.setDoc(IDEMPOTENCY_COLLECTION, batchIdemKey, {
        idempotencyKey: batchIdemKey,
        complexId: targetComplexId,
        operationId: params.operationId,
        amount: builtBatchMov.totalAmount,
        paymentMethod: builtBatchMov.paymentMethod,
        flow: movementFlow,
        status: 'completed',
        movementId: builtBatchMov.movId,
        createdAt: adapter.serverTimestamp(),
        completedAt: adapter.serverTimestamp(),
      });

      t.updateDoc(OPERATIONS_COLLECTION, params.operationId, {
        totalCollected: balances.totalCollected,
        netCollected: balances.netCollected,
        amountPending: balances.amountPending,
        paymentStatus: balances.paymentStatus,
        currentAccountDebtAmount: remainingOpDebt,
        idempotencyKeys: adapter.arrayUnion(batchIdemKey),
        updatedAt: adapter.serverTimestamp(),
      });

      let nextUserDebt: number | null = null;
      if (clearedDebt > 0 && resolvedDebtUserId && userSnap && userSnap.exists && userSnap.data) {
        const uData = userSnap.data;
        if (isClientAccessibleToComplex(uData, targetComplexId)) {
          const currentUserDebt = Math.max(0, Number(uData?.debt || 0));
          nextUserDebt = Math.max(0, currentUserDebt - clearedDebt);
          t.updateDoc(USERS_COLLECTION, resolvedDebtUserId, {
            debt: nextUserDebt,
            updatedAt: adapter.serverTimestamp(),
          });
        }
      }

      if (opData.bookingId && bookingSnap && bookingSnap.exists && bookingSnap.data) {
        bookingDateForCache = resolveBookingCanonicalDateForCache(bookingSnap.data);
        t.updateDoc(BOOKINGS_COLLECTION, String(opData.bookingId), {
          paymentStatus: balances.paymentStatus,
          payment_status: balances.paymentStatus,
          deposit: balances.totalCollected,
          amount_paid: balances.totalCollected,
          idempotencyKeys: adapter.arrayUnion(batchIdemKey),
          updatedAt: adapter.serverTimestamp(),
        });
        updatedBooking = true;
      }

      return {
        success: true,
        operationId: params.operationId,
        movementId: builtBatchMov.movId,
        ticketCode: opData.ticketCode,
        paymentStatus: balances.paymentStatus,
        amountPending: balances.amountPending,
        currentAccountDebtAmount: remainingOpDebt,
        clearedCurrentAccountDebt: clearedDebt,
        totalCollected: balances.totalCollected,
        netCollected: balances.netCollected,
        nextUserDebt,
      };
    });

    if (!(result as any)?.alreadyProcessed && targetComplexId) {
      if (
        (result as any).nextUserDebt !== null &&
        (result as any).nextUserDebt !== undefined &&
        opUserId
      ) {
        patchClientDebtInCache(targetComplexId, opUserId, Number((result as any).nextUserDebt));
      }
      patchFinanceEntityInCache(targetComplexId, 'operations', params.operationId, {
        totalCollected: (result as any).totalCollected,
        netCollected: (result as any).netCollected,
        amountPending: result.amountPending,
        paymentStatus: result.paymentStatus,
        currentAccountDebtAmount: result.currentAccountDebtAmount,
      });
      if (updatedBooking && opBookingId) {
        patchBookingsInCache(targetComplexId, [
          {
            id: opBookingId,
            patch: {
              paymentStatus: result.paymentStatus,
              payment_status: result.paymentStatus,
              deposit: (result as any).totalCollected,
              amount_paid: (result as any).totalCollected,
            },
          },
        ]);
        invalidateBookingsCache(targetComplexId, {
          ...(bookingDateForCache
            ? { range: { startDate: bookingDateForCache, endDate: bookingDateForCache } }
            : {}),
          bookingIds: [opBookingId],
          preserveEntityStore: true,
          preserveFullComplex: true,
          preservePageListOnUpdate: true,
          preserveAgendaSections: true,
          preserveRangeEntries: true,
          mutationKind: 'updated_payment',
          affectsFinance: true,
          affectsSchedule: false,
          affectsStatus: false,
          affectsMembership: false,
          reason: 'operation_payments_batch',
        });
      }
      const nowMs = Date.now();
      invalidateFinanceCache(targetComplexId, {
        collections: ['operations', 'financial_movements'],
        operationIds: [params.operationId],
        ...(opBookingId ? { bookingIds: [opBookingId] } : {}),
        timeWindowMs: { startMs: nowMs - 86400000, endMs: nowMs + 86400000 },
        affectsPending: true,
        userIds: opUserId ? [opUserId] : [],
        reason: 'operation_payments_batch',
      });
    }

    return result;
  } catch (err) {
    if (isPermissionDeniedError(err)) {
      adapter.handlePermissionDeniedWrite(err, `${OPERATIONS_COLLECTION}/${params.operationId}`);
    }
    throw err;
  }
}

export async function settleLegacyOrVirtualDebtWithAdapter(
  params: {
    complexId: string;
    operationId: string;
    operatorId: string;
    payments: Array<{
      amount: number;
      paymentMethod: FinancialPaymentMethod;
      idempotencyKey: string;
      notes?: string;
    }>;
    ticketCode?: string;
    userName?: string;
    userId?: string | null;
    bookingId?: string | null;
    totalPending: number;
    notes?: string;
    isExpense?: boolean;
  },
  adapter: FinanceMutationAdapter
): Promise<void> {
  const targetComplexId = String(params.complexId || '').trim();
  if (!targetComplexId) {
    throw new Error('complexId requerido para liquidar deuda.');
  }

  const realPayments = (Array.isArray(params.payments) ? params.payments : [])
    .map((p) => ({
      amount: Math.max(0, Number(p?.amount) || 0),
      paymentMethod: normalizeMonetaryPaymentMethod(p?.paymentMethod || (p as any)?.method),
      idempotencyKey: p?.idempotencyKey,
      notes: p?.notes,
    }))
    .filter(
      (
        p
      ): p is {
        amount: number;
        paymentMethod: FinancialPaymentMethod;
        idempotencyKey: string;
        notes: string | undefined;
      } => p.amount > 0 && p.paymentMethod !== null
    );

  const totalAmount = realPayments.reduce((s, p) => s + p.amount, 0);
  if (totalAmount <= 0 || realPayments.length === 0) {
    throw new Error(
      params.isExpense
        ? 'El importe a pagar debe ser mayor a 0 con un método monetario válido.'
        : 'El importe a cobrar debe ser mayor a 0 con un método monetario válido.'
    );
  }

  const resolvedSettleName = resolveClientName(params);
  const resolvedSettlePhone = resolveClientPhone(params);
  const settleClientId = !isSyntheticClientId(params.userId) ? String(params.userId).trim() : null;
  const isExp = Boolean(params.isExpense);
  const movFlow: 'income' | 'expense' = isExp ? 'expense' : 'income';
  const category: FinancialMovementCategory = isExp
    ? 'expense_payment'
    : params.bookingId
      ? 'booking_settlement'
      : 'historical_debt_payment';
  const settleIdemKey = realPayments[0].idempotencyKey;

  const bookingSnapPre = params.bookingId
    ? await adapter.fetchDoc(BOOKINGS_COLLECTION, params.bookingId)
    : null;
  const preOpDocId = params.bookingId ? `${params.bookingId}-booking` : params.operationId;
  const opPrecheck = await precheckOperationExistsWithAdapter(targetComplexId, preOpDocId, adapter);
  const preOpData = opPrecheck.opData;
  const txSnapPre = !params.bookingId
    ? await adapter.fetchDoc(TRANSACTIONS_COLLECTION, params.operationId)
    : null;

  const opDebtAmount = preOpData
    ? Math.max(0, Number(preOpData.currentAccountDebtAmount || 0))
    : 0;
  const txHasFiadoDebt = Boolean(
    txSnapPre?.exists &&
      txSnapPre.data &&
      (String(txSnapPre.data.paymentStatus || '').toLowerCase() === 'fiado' ||
        (Array.isArray(txSnapPre.data.payments) &&
          txSnapPre.data.payments.some((p: any) => p.method === 'fiado' && Number(p.amount || 0) > 0)))
  );
  const requiresLocalUserDebtCard = !isExp && (opDebtAmount > 0 || txHasFiadoDebt);
  const resolvedDebtUserId = !isSyntheticClientId(
    settleClientId ||
      preOpData?.userId ||
      preOpData?.clientId ||
      txSnapPre?.data?.userId ||
      txSnapPre?.data?.clientId
  )
    ? String(
        settleClientId ||
          preOpData?.userId ||
          preOpData?.clientId ||
          txSnapPre?.data?.userId ||
          txSnapPre?.data?.clientId
      ).trim()
    : null;

  if (requiresLocalUserDebtCard) {
    if (!resolvedDebtUserId) {
      throw new Error(
        'No se puede liquidar la deuda en cuenta corriente porque no está asociada a un cliente local válido del complejo.'
      );
    }
    const canTouchUser = await precheckUserDocAccessible(
      resolvedDebtUserId,
      targetComplexId,
      adapter
    );
    if (!canTouchUser) {
      throw new Error(
        'No se puede liquidar la deuda en cuenta corriente porque la ficha local del cliente no existe o no es accesible en este complejo.'
      );
    }
  }

  try {
    const builtSettleMov = buildSingleMovementPayload({
      payments: realPayments,
      complexId: targetComplexId,
      operationId: params.operationId,
      bookingId: params.bookingId || null,
      ticketCode: params.ticketCode || params.operationId.slice(0, 8),
      flow: movFlow,
      category,
      responsibleName: resolvedSettleName,
      userId: settleClientId,
      userPhone: resolvedSettlePhone,
      notes: params.notes || (isExp ? 'Pago saldo pendiente proveedor' : 'Cobro saldo pendiente'),
      operatorId: params.operatorId,
      idempotencyKey: settleIdemKey,
    });

    if (builtSettleMov) {
      await adapter.setDoc(
        FINANCIAL_MOVEMENTS_COLLECTION,
        builtSettleMov.movId,
        builtSettleMov.movDocData
      );
      await adapter.setDoc(IDEMPOTENCY_COLLECTION, settleIdemKey, {
        idempotencyKey: settleIdemKey,
        complexId: targetComplexId,
        operationId: params.operationId,
        amount: builtSettleMov.totalAmount,
        paymentMethod: builtSettleMov.paymentMethod,
        flow: movFlow,
        status: 'completed',
        movementId: builtSettleMov.movId,
        createdAt: adapter.serverTimestamp(),
        completedAt: adapter.serverTimestamp(),
      });
    }
  } catch (err) {
    if (isPermissionDeniedError(err)) {
      adapter.handlePermissionDeniedWrite(
        err,
        `${FINANCIAL_MOVEMENTS_COLLECTION}/${params.operationId}`
      );
    }
    throw err;
  }

  let bookingDateForCache: string | null = null;
  if (params.bookingId) {
    try {
      const bSnap =
        bookingSnapPre || (await adapter.fetchDoc(BOOKINGS_COLLECTION, params.bookingId));
      if (bSnap.exists && bSnap.data) {
        const bData = bSnap.data;
        bookingDateForCache = resolveBookingCanonicalDateForCache(bData);
        const currentPaid = Number(bData.amount_paid || bData.deposit || 0);
        const newPaid = currentPaid + totalAmount;
        const totalPrice = Number(bData.price || bData.price_total || 0);
        const isPaid = newPaid >= totalPrice - 0.01;

        await adapter.updateDoc(BOOKINGS_COLLECTION, params.bookingId, {
          amount_paid: newPaid,
          deposit: newPaid,
          paymentStatus: isPaid ? 'paid' : 'partial',
          payment_status: isPaid ? 'paid' : 'partial',
          idempotencyKeys: adapter.arrayUnion(settleIdemKey),
          updatedAt: adapter.serverTimestamp(),
        });

        const opDocId = `${params.bookingId}-booking`;
        const opCheck = await precheckOperationExistsWithAdapter(targetComplexId, opDocId, adapter);
        if (opCheck.exists) {
          const opSnap = await adapter.fetchDoc(OPERATIONS_COLLECTION, opDocId);
          if (opSnap.exists && opSnap.data) {
            const opData = opSnap.data;
            const currentOpDebt = Math.max(0, Number(opData.currentAccountDebtAmount || 0));
            const nextNet = newPaid - (opData.totalRefunded || 0);
            const nextPending = Math.max(0, totalPrice - newPaid);
            const nextOpDebt = Math.max(0, currentOpDebt - totalAmount);
            await adapter.updateDoc(OPERATIONS_COLLECTION, opDocId, {
              totalCollected: newPaid,
              netCollected: nextNet,
              amountPending: nextPending,
              currentAccountDebtAmount: nextOpDebt,
              paymentStatus: isPaid ? 'paid' : 'partial',
              idempotencyKeys: adapter.arrayUnion(settleIdemKey),
              updatedAt: adapter.serverTimestamp(),
            });
            patchFinanceEntityInCache(targetComplexId, 'operations', opDocId, {
              totalCollected: newPaid,
              netCollected: nextNet,
              amountPending: nextPending,
              currentAccountDebtAmount: nextOpDebt,
              paymentStatus: isPaid ? 'paid' : 'partial',
            });
          }
        }
        patchBookingsInCache(targetComplexId, [
          {
            id: params.bookingId,
            patch: {
              amount_paid: newPaid,
              deposit: newPaid,
              paymentStatus: isPaid ? 'paid' : 'partial',
              payment_status: isPaid ? 'paid' : 'partial',
            },
          },
        ]);
        invalidateBookingsCache(targetComplexId, {
          ...(bookingDateForCache
            ? { range: { startDate: bookingDateForCache, endDate: bookingDateForCache } }
            : {}),
          bookingIds: [String(params.bookingId)],
          preserveEntityStore: true,
          preserveFullComplex: true,
          preservePageListOnUpdate: true,
          preserveAgendaSections: true,
          preserveRangeEntries: true,
          mutationKind: 'updated_payment',
          affectsFinance: true,
          affectsSchedule: false,
          affectsStatus: false,
          affectsMembership: false,
          reason: 'settle_legacy_debt',
        });
      }
    } catch (bErr) {
      console.warn('[Firestore] Error actualizando reserva:', bErr);
    }
  } else {
    try {
      const txSnap =
        txSnapPre || (await adapter.fetchDoc(TRANSACTIONS_COLLECTION, params.operationId));
      if (txSnap.exists && txSnap.data) {
        const txData = txSnap.data;
        const currentPayments = Array.isArray(txData.payments) ? [...txData.payments] : [];
        for (const p of realPayments) {
          currentPayments.push({
            method: p.paymentMethod,
            amount: p.amount,
          });
        }
        const totalPaidAll = currentPayments
          .filter((p) => normalizeMonetaryPaymentMethod(p.method) !== null)
          .reduce((s, p) => s + Number(p.amount || 0), 0);
        const txTotal = Number(txData.total || txData.amount || 0);
        const isFullyPaid = totalPaidAll >= txTotal - 0.01;

        await adapter.updateDoc(TRANSACTIONS_COLLECTION, params.operationId, {
          payments: currentPayments,
          paymentStatus: isFullyPaid ? 'paid' : 'partial',
          settledAt: adapter.serverTimestamp(),
        });
        patchFinanceEntityInCache(targetComplexId, 'transactions', params.operationId, {
          payments: currentPayments,
          paymentStatus: isFullyPaid ? 'paid' : 'partial',
        });
      }
    } catch (txErr) {
      console.warn('[Firestore] Error actualizando transacción histórica:', txErr);
    }
  }

  if (requiresLocalUserDebtCard && resolvedDebtUserId) {
    let settledNextDebt: number | null = null;
    await adapter.runTransaction(async (t) => {
      const userSnap = await t.getDoc(USERS_COLLECTION, resolvedDebtUserId);
      if (
        !userSnap.exists ||
        !userSnap.data ||
        !isClientAccessibleToComplex(userSnap.data, targetComplexId)
      ) {
        throw new Error(
          'No se puede liquidar la deuda en cuenta corriente porque la ficha local del cliente no existe o no es accesible en este complejo.'
        );
      }
      const currentDebt = Math.max(0, Number(userSnap.data?.debt || 0));
      settledNextDebt = Math.max(0, currentDebt - totalAmount);
      t.updateDoc(USERS_COLLECTION, resolvedDebtUserId, {
        debt: settledNextDebt,
        updatedAt: adapter.serverTimestamp(),
      });
    });
    if (settledNextDebt !== null) {
      patchClientDebtInCache(targetComplexId, resolvedDebtUserId, settledNextDebt);
    }
  }
  const nowMs = Date.now();
  invalidateFinanceCache(targetComplexId, {
    collections: params.bookingId
      ? ['operations', 'financial_movements']
      : ['operations', 'financial_movements', 'transactions'],
    operationIds: [params.operationId],
    ...(params.bookingId ? { bookingIds: [String(params.bookingId)] } : {}),
    timeWindowMs: { startMs: nowMs - 86400000, endMs: nowMs + 86400000 },
    affectsPending: true,
    userIds: settleClientId ? [settleClientId] : [],
    reason: 'settle_legacy_debt',
  });
}
