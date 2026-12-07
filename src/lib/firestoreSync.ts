import { 
  collection, 
  doc, 
  getDoc, 
  getDocs, 
  setDoc, 
  addDoc, 
  deleteDoc, 
  updateDoc, 
  deleteField,
  onSnapshot, 
  query, 
  where, 
  serverTimestamp, 
  increment, 
  writeBatch,
  runTransaction,
  limit,
  orderBy,
  startAfter,
  documentId,
  arrayUnion,
  arrayRemove,
  Timestamp
} from 'firebase/firestore';
import { db, auth, handleFirestoreError, OperationType as FirestoreOpType } from './firebase';
import type { 
  User, Court, Match, Product, ProductCategory, InventoryMovement, ProductBatch,
  POSTransaction, TransactionPayment, TransactionItem, SupportTicket,
  OperationDocument, FinancialMovementDocument, IdempotencyRecord,
  ComplexCountersDocument, OperationType, OperationPaymentStatus,
  FinancialMovementCategory, FinancialPaymentMethod, FinancialMovementFlow,
  CreateOperationParams, RegisterOperationPaymentParams,
  RegisterHistoricalDebtPaymentParams, CancelOperationParams,
  OperationResult, PaymentRegistrationResult, HistoricalDebtPaymentResult,
  ExpenseEntity, ExpenseEntityType, BookingCreatedSource
} from '../types';
import {
  calculateFinancialBalances,
  validateStateTransition,
  calculateCurrentAccountAssignment,
  calculateCurrentAccountClearing,
  calculateHistoricalDebtSettlement,
  validateIdempotencyRequest,
  formatTicketCode
} from './financialMath';
import { calculateCancellationFinancialPlan } from './cancellationPolicy';
import { isBookingPlayed } from './userMetrics';
import { consumeProductBatchesFifo, reduceProductBatchesFifo, restoreProductBatches, type FifoConsumeResult } from './inventoryFifo';
import { 
  normalizeUnifiedCourt, 
  resolveUnifiedSchedule
} from './complexProfileSync';
import {
  findMatchingLocalUser,
  isSameComplex,
  normalizePhoneNumber,
  isGenericPlaceholderName,
  getComplexAliasIds,
  isUserHiddenForComplex
} from './crmActivityIndex';
import { getCourtPriceForDuration, sanitizePricesByDuration } from './scheduleUtils';
import {
  calendarDateToAnchorUtcMs,
  DEFAULT_WEEKLY_HOURS,
  getComplexNowParts,
  normalizeComplexSchedule,
  parseTemporalValue,
  resolveComplexTimeZone,
  resolveTemporalTimeZone,
} from '../shared/temporal';
import {
  BOOKING_LOCK_PROTOCOL_VERSION,
  buildBookingLockEntry,
  buildLockDescriptors,
  buildPersistedBookingTemporalFields,
  computeBoundedLegacySeedDates,
  hasScheduleOrCourtOrStatusChange,
  isBookingCancelledStatus,
  isResolvedBookingPersistence,
  planBookingLockMutations,
  resolveBookingForPersistence,
  resolveBookingMatchTemporalFields,
  resolveExistingBookingTemporal,
  resolveLockCalendarDatesForBooking,
  resolveUpdateBookingTemporalPlan,
  type LockKeyDescriptor,
  type ResolvedBookingPersistence,
} from './bookingLockProtocol';
import {
  formatBookingToMatch,
  isGenericClientPlaceholder,
  resolveClientName,
  resolveClientPhone,
  setComplexDocCacheReader,
} from './bookings/bookingMapper';
import {
  deleteBookingFromCache,
  extractCanonicalBookingDate,
  getCachedFullComplexBookings,
  invalidateBookingsCache,
  isValidIsoDate,
  patchBookingsInCache,
  upsertBookingInCache,
} from './bookings';
import {
  deleteFinanceEntityFromCache,
  invalidateFinanceCache,
  patchFinanceEntityInCache,
} from './financeQueries';
import {
  getSessionGeneration,
  isSessionGenerationCurrent,
  registerSessionResetHandler,
  sharedEntityStore,
} from '../shared/data';

function resolveBookingCanonicalDateForCache(
  docData: Record<string, any> | null | undefined
): string | null {
  const iso = extractCanonicalBookingDate(docData);
  return iso && isValidIsoDate(iso) ? iso : null;
}

const MAX_SAFE_DOC_ID_PAGES = 250;
const SAFE_WRITE_BATCH_CHUNK_SIZE = 400;

async function paginateComplexCollectionByDocId(params: {
  collectionName: string;
  complexId: string;
  pageSize?: number;
  earlyStopMatch?: (docId: string, data: Record<string, any>) => boolean;
}): Promise<{ entries: Array<{ id: string; data: Record<string, any> }>; matchedEarly: boolean }> {
  const { collectionName, complexId, pageSize = 200, earlyStopMatch } = params;
  const entries: Array<{ id: string; data: Record<string, any> }> = [];
  const seenIds = new Set<string>();
  const colRef = collection(db, collectionName);
  const docIdField = documentId();
  let cursor: any = null;
  let pageCount = 0;

  while (pageCount < MAX_SAFE_DOC_ID_PAGES) {
    const constraints: any[] = [
      where('complexId', '==', complexId),
      orderBy(docIdField, 'asc'),
      ...(cursor ? [startAfter(cursor)] : []),
      limit(pageSize + 1),
    ];
    const snap = await getDocs(query(colRef, ...constraints));
    const hasMore = snap.docs.length > pageSize;
    const pageDocs = hasMore ? snap.docs.slice(0, pageSize) : snap.docs;

    for (const d of pageDocs) {
      if (seenIds.has(d.id)) continue;
      seenIds.add(d.id);
      const data = d.data() || {};
      entries.push({ id: d.id, data });
      if (earlyStopMatch && earlyStopMatch(d.id, data)) {
        return { entries, matchedEarly: true };
      }
    }

    if (!hasMore || pageDocs.length === 0) {
      break;
    }

    const nextCursor = pageDocs[pageDocs.length - 1];
    if (cursor && String(nextCursor.id) === String(cursor.id)) {
      throw new Error(`El cursor de paginación en ${collectionName} no avanzó (complexId=${complexId}).`);
    }
    cursor = nextCursor;
    pageCount++;
  }

  return { entries, matchedEarly: false };
}
export {
  formatBookingToMatch,
  isGenericClientPlaceholder,
  resolveClientName,
  resolveClientPhone,
  BookingQueryError,
  DEFAULT_BOOKING_CACHE_TTL_MS,
  DEFAULT_BOOKING_PAGE_SIZE,
  MAX_BOOKING_PAGE_SIZE,
  fetchBookingById,
  fetchBookingsInDateRange,
  fetchBookingsPage,
  getBookingsCacheStats,
  getCachedBookingsCoveringRange,
  getCachedFullComplexBookings,
  getCachedRawBookingsCoveringRange,
  invalidateBookingsCache,
  markBookingsCacheStale,
  storeFullComplexBookingsCache,
  subscribeToBookingsInDateRange,
  type BookingCacheLookupResult,
  type BookingCacheStats,
  type BookingCoverageStatus,
  type BookingDataFreshness,
  type BookingDataSource,
  type BookingPageCursor,
  type BookingQueryAdapter,
  type BookingQueryDateRange,
  type BookingQueryErrorCode,
  type BookingQueryOperation,
  type BookingRangeCoverage,
  type FetchBookingByIdOptions,
  type FetchBookingsInDateRangeOptions,
  type FetchBookingsInDateRangeResult,
  type FetchBookingsPageParams,
  type FetchBookingsPageResult,
  type FullComplexBookingsConsumer,
  type GetCachedBookingsCoveringRangeOptions,
  type SubscribeToBookingsInDateRangeCallback,
  type SubscribeToBookingsInDateRangeMeta,
  type SubscribeToBookingsInDateRangeOptions,
} from './bookings';

export const COMPLEJOS_COLLECTION = 'complejos';
export const BOOKINGS_COLLECTION = 'bookings';
export const USERS_COLLECTION = 'users';
export const COLLABORATORS_COLLECTION = 'collaborators';
export const PRODUCTS_COLLECTION = 'products';
export const TRANSACTIONS_COLLECTION = 'transactions';
export const INVENTORY_MOVEMENTS_COLLECTION = 'inventory_movements';
export const CATEGORIES_COLLECTION = 'categories';
export const BOOKING_LOCKS_COLLECTION = 'booking_locks';
export const SUPPORT_TICKETS_COLLECTION = 'support_tickets';
export const OPERATIONS_COLLECTION = 'operations';
export const FINANCIAL_MOVEMENTS_COLLECTION = 'financial_movements';
export const IDEMPOTENCY_COLLECTION = 'idempotency_keys';
export const COMPLEX_COUNTERS_COLLECTION = 'complex_counters';
export const EXPENSE_ENTITIES_COLLECTION = 'categories';


/**
 * Returns current complexId for scoping data to the active complex (no unauthorized fallbacks)
 */
export function getActiveComplexId(user?: any, customComplexId?: string): string {
  if (customComplexId) {
    return customComplexId;
  }
  if (user && user.activeComplexId) {
    return user.activeComplexId;
  }
  return '';
}

/**
 * Sanitiza recursivamente un documento u objeto eliminando cualquier clave cuyo valor sea 'undefined',
 * garantizando compatibilidad absoluta con Transaction.set(), setDoc() y updateDoc() en Firebase Firestore.
 */
export function cleanFirestoreDocument<T extends Record<string, any>>(obj: T): T {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return obj;
  const result: any = {};
  for (const [key, value] of Object.entries(obj)) {
    if (value !== undefined) {
      if (value !== null && typeof value === 'object' && !Array.isArray(value) && !(value instanceof Date) && typeof (value as any).toDate !== 'function') {
        result[key] = cleanFirestoreDocument(value);
      } else {
        result[key] = value;
      }
    }
  }
  return result;
}

const registeredSharedSubscriptionClearers = new Set<() => void>();

export type SharedSubscriptionFn<T> = ((key: string, cb: (val: T) => void) => () => void) & {
  getCached: (key: string) => T | undefined;
  clear: () => void;
};

export function createSharedSubscription<T>(
  subscribeFn: (key: string, emit: (val: T) => void) => () => void
): SharedSubscriptionFn<T> {
  const channels = new Map<string, {
    listeners: Set<(val: T) => void>;
    hasValue: boolean;
    lastValue?: T;
    unsub?: () => void;
    sessionGeneration: number;
    disposed: boolean;
  }>();

  const subscribe = ((key: string, cb: (val: T) => void) => {
    const callerGen = getSessionGeneration();
    let ch = channels.get(key);
    if (ch && (ch.disposed || ch.sessionGeneration !== callerGen)) {
      ch = undefined;
    }

    if (!ch) {
      const ownedChannel = {
        listeners: new Set<(val: T) => void>(),
        hasValue: false,
        sessionGeneration: callerGen,
        disposed: false,
      } as {
        listeners: Set<(val: T) => void>;
        hasValue: boolean;
        lastValue?: T;
        unsub?: () => void;
        sessionGeneration: number;
        disposed: boolean;
      };
      ch = ownedChannel;
      channels.set(key, ownedChannel);
      const upstreamUnsub = subscribeFn(key, (val: T) => {
        const entry = channels.get(key);
        if (
          !entry ||
          entry !== ownedChannel ||
          entry.disposed ||
          !isSessionGenerationCurrent(entry.sessionGeneration)
        ) {
          return;
        }
        entry.hasValue = true;
        entry.lastValue = val;
        entry.listeners.forEach(fn => {
          if (entry.disposed || !isSessionGenerationCurrent(entry.sessionGeneration)) {
            return;
          }
          try {
            fn(val);
          } catch (e) {
            console.warn('[FirestoreSharedSub] Listener error:', e);
          }
        });
      });

      if (
        ownedChannel.disposed ||
        channels.get(key) !== ownedChannel ||
        !isSessionGenerationCurrent(ownedChannel.sessionGeneration)
      ) {
        try {
          upstreamUnsub?.();
        } catch {}
      } else {
        ownedChannel.unsub = upstreamUnsub;
      }
    }

    ch.listeners.add(cb);
    if (
      ch.hasValue &&
      !ch.disposed &&
      isSessionGenerationCurrent(ch.sessionGeneration)
    ) {
      try {
        cb(ch.lastValue as T);
      } catch (e) {
        console.warn('[FirestoreSharedSub] Initial replay error:', e);
      }
    }

    const capturedChannel = ch;
    return () => {
      capturedChannel.listeners.delete(cb);
      if (capturedChannel.listeners.size === 0) {
        capturedChannel.disposed = true;
        const upstream = capturedChannel.unsub;
        capturedChannel.unsub = undefined;
        if (channels.get(key) === capturedChannel) {
          channels.delete(key);
        }
        try {
          upstream?.();
        } catch {}
      }
    };
  }) as SharedSubscriptionFn<T>;

  subscribe.getCached = (key: string): T | undefined => {
    const ch = channels.get(key);
    if (!ch || ch.disposed || !ch.hasValue || !isSessionGenerationCurrent(ch.sessionGeneration)) {
      return undefined;
    }
    return ch.lastValue;
  };

  subscribe.clear = (): void => {
    const snapshot = Array.from(channels.entries());
    channels.clear();
    for (const [, entry] of snapshot) {
      entry.disposed = true;
      entry.listeners.clear();
      const upstream = entry.unsub;
      entry.unsub = undefined;
      try {
        upstream?.();
      } catch {}
    }
  };

  registeredSharedSubscriptionClearers.add(subscribe.clear);

  return subscribe;
}

export const subscribeToComplejoDoc = createSharedSubscription<{ exists: boolean; id: string; data: any }>(
  (targetId, emit) => {
    const cleanId = String(targetId || '').trim();
    if (!cleanId) {
      emit({ exists: false, id: '', data: null });
      return () => {};
    }
    try {
      const compRef = doc(db, COMPLEJOS_COLLECTION, cleanId);
      return onSnapshot(
        compRef,
        (snap) => {
          emit({ exists: snap.exists(), id: snap.id, data: snap.exists() ? snap.data() : null });
        },
        (err) => {
          console.warn(`[Firestore] Error en snapshot compartido complejos/${cleanId}:`, err);
          emit({ exists: false, id: cleanId, data: null });
        }
      );
    } catch (e) {
      console.warn(`[Firestore] Error al suscribir complejos/${cleanId}:`, e);
      emit({ exists: false, id: cleanId, data: null });
      return () => {};
    }
  }
);

setComplexDocCacheReader((targetId) => subscribeToComplejoDoc.getCached(targetId));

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
  'none'
]);

export function normalizeMonetaryPaymentMethod(rawMethod?: string | null): FinancialPaymentMethod | null {
  const m = String(rawMethod || '').toLowerCase().trim();
  if (!m || NON_MONETARY_PAYMENT_METHODS.has(m)) return null;
  if (m === 'cash' || m === 'efectivo' || m.includes('efect')) return 'cash';
  if (m === 'transfer' || m === 'transferencia' || m.includes('transf')) return 'transfer';
  if (m === 'mercado_pago' || m === 'mercadopago' || m === 'mp' || m.includes('mercado')) return 'mercado_pago';
  if (m === 'debit' || m.includes('débit') || m.includes('debit')) return 'debit';
  if (m === 'credit' || m === 'card' || m === 'tarjeta' || m.includes('tarj') || m.includes('crédit') || m.includes('credit')) return 'credit';
  if (m === 'mixed' || m === 'mixto') return 'mixed';
  return null;
}

function formatMethodLabel(method?: string): string {
  const norm = normalizeMonetaryPaymentMethod(method);
  if (norm === 'transfer') return 'Transferencia';
  if (norm === 'mercado_pago') return 'Mercado Pago';
  if (norm === 'debit' || norm === 'credit') return 'Tarjeta';
  if (norm === 'cash') return 'Efectivo';
  return 'Otro';
}

function buildSingleMovementPayload(params: {
  payments: Array<{ amount: number; paymentMethod?: FinancialPaymentMethod | string; method?: string; notes?: string }>;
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
}): {
  movId: string;
  totalAmount: number;
  paymentMethod: FinancialPaymentMethod;
  movDocData: FinancialMovementDocument;
} | null {
  const realPayments = (Array.isArray(params.payments) ? params.payments : [])
    .map(p => {
      const rawMethod = p?.paymentMethod !== undefined ? p.paymentMethod : p?.method;
      const normalized = normalizeMonetaryPaymentMethod(rawMethod);
      return {
        amount: Math.max(0, Number(p?.amount) || 0),
        paymentMethod: normalized,
        notes: p?.notes
      };
    })
    .filter((p): p is { amount: number; paymentMethod: FinancialPaymentMethod; notes: string | undefined } =>
      p.amount > 0 && p.paymentMethod !== null
    );

  if (realPayments.length === 0) {
    return null;
  }

  const totalAmount = realPayments.reduce((sum, p) => sum + Number(p.amount), 0);
  const paymentMethod: FinancialPaymentMethod = realPayments.length === 1
    ? realPayments[0].paymentMethod
    : 'mixed';
  const paymentLines = realPayments.map(p => ({
    method: formatMethodLabel(p.paymentMethod),
    paymentMethod: p.paymentMethod,
    amount: Number(p.amount)
  }));

  const nowIso = new Date().toISOString();
  const movId = generateUUID();
  const cleanUserId = params.userId && String(params.userId).trim() !== '' && String(params.userId) !== '0'
    ? String(params.userId).trim()
    : null;
  const cleanName = params.responsibleName || 'NN';
  const cleanPhone = params.userPhone || '';
  const resolvedNotes = params.notes || (realPayments.length === 1 ? realPayments[0].notes : '') || '';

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
    ...(params.expenseCategoryId !== undefined ? { expenseCategoryId: params.expenseCategoryId } : {}),
    ...(params.expenseCategoryName !== undefined ? { expenseCategoryName: params.expenseCategoryName } : {}),
    ...(params.expenseConceptId !== undefined ? { expenseConceptId: params.expenseConceptId } : {}),
    ...(params.expenseConceptName !== undefined ? { expenseConceptName: params.expenseConceptName } : {}),
    ...(params.entityId !== undefined ? { entityId: params.entityId } : {}),
    ...(params.entityName !== undefined ? { entityName: params.entityName } : {}),
    ...(params.entityType !== undefined ? { entityType: params.entityType as any } : {}),
    notes: resolvedNotes,
    operatorId: params.operatorId || 'pos_operator',
    createdAt: nowIso
  };

  return {
    movId,
    totalAmount,
    paymentMethod,
    movDocData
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

/**
 * Calculates duration in minutes between two "HH:mm" strings
 */
export function calculateDurationMinutes(startTime: string, endTime: string): number {
  if (!startTime || !endTime) return 60;
  const [sh, sm] = startTime.split(':').map(Number);
  const [eh, em] = endTime.split(':').map(Number);
  if (isNaN(sh) || isNaN(eh)) return 60;
  let diff = (eh * 60 + (em || 0)) - (sh * 60 + (sm || 0));
  if (diff <= 0) diff += 24 * 60; // Crosses midnight
  return diff;
}

// =========================================================================
// 2.1. Colección Canónica: complejos & Manejo de Canchas (courts array)
// =========================================================================

export const defaultComplexHours = DEFAULT_WEEKLY_HOURS.map((h) => ({ ...h }));

/**
 * Escucha las canchas del complejo activo leyendo EXCLUSIVAMENTE
 * desde el array courts del documento complejos/{activeComplejoId}
 */
export function subscribeToCourts(
  complexId: string, 
  onUpdate: (courts: Court[]) => void
): () => void {
  const targetId = String(complexId || '').trim();
  if (!targetId) {
    onUpdate([]);
    return () => {};
  }
  return subscribeToComplejoDoc(targetId, ({ exists, data }) => {
    if (exists && data) {
      const courtsArray = Array.isArray(data.courts) ? data.courts : (Array.isArray(data.canchas) ? data.canchas : []);
      const mappedCourts: Court[] = courtsArray.map((c: any, idx: number) => normalizeUnifiedCourt(c, idx) as unknown as Court);
      onUpdate(mappedCourts);
    } else {
      onUpdate([]);
    }
  });
}

/**
 * Guarda o edita una Cancha actualizando el array courts en complejos/{activeComplejoId}
 */
export async function saveCourtInFirestore(
  complexId: string, 
  court: Partial<Court>
): Promise<string> {
  const targetId = String(complexId || '').trim();
  if (!targetId) {
    throw new Error('complexId requerido para guardar cancha.');
  }
  const compRef = doc(db, COMPLEJOS_COLLECTION, targetId);
  const courtId = court.id ? String(court.id) : `c_${Date.now()}`;

  const cSnap = await getDoc(compRef);
  let existingCourts: any[] = [];
  if (cSnap.exists()) {
    const data = cSnap.data();
    if (Array.isArray(data.courts)) {
      existingCourts = [...data.courts];
    } else if (Array.isArray(data.canchas)) {
      existingCourts = [...data.canchas];
    }
  }

  const normalizedBlockedCourts = Array.isArray((court as any).blockedCourts)
    ? (court as any).blockedCourts.map(String)
    : [];

  const cleanedPricesByDuration = sanitizePricesByDuration((court as any).pricesByDuration);
  const resolvedDefaultDuration =
    Number((court as any).defaultDurationMinutes ?? (court as any).defaultDuration) || 60;
  const resolvedHourPrice = cleanedPricesByDuration
    ? cleanedPricesByDuration[60] ??
      getCourtPriceForDuration(
        {
          defaultDurationMinutes: resolvedDefaultDuration,
          pricesByDuration: cleanedPricesByDuration,
        },
        60
      )
    : getCourtPriceForDuration(court, 60);

  const courtItem: Record<string, any> = {
    id: courtId,
    name: (court.name || 'Cancha').trim(),
    sport: court.sport || court.type || 'fútbol 5',
    type: court.sport || court.type || 'fútbol 5',
    surface: court.surface || 'sintético',
    price: Number(resolvedHourPrice || 0),
    price_per_hour: Number(resolvedHourPrice || 0),
    status: court.status === 'inactiva' ? 'inactiva' : 'activa',
    is_roofed: Boolean(court.is_roofed ?? (court as any).isCovered),
    isCovered: Boolean(court.is_roofed ?? (court as any).isCovered),
    blockedCourts: normalizedBlockedCourts,
    defaultDurationMinutes: resolvedDefaultDuration,
    ...(cleanedPricesByDuration ? { pricesByDuration: cleanedPricesByDuration } : {}),
  };

  const idx = existingCourts.findIndex(c => String(c.id) === String(courtId));
  if (idx >= 0) {
    const mergedCourt = { ...existingCourts[idx], ...courtItem };
    if (!cleanedPricesByDuration) {
      delete mergedCourt.pricesByDuration;
    }
    existingCourts[idx] = mergedCourt;
  } else {
    existingCourts.push(courtItem);
  }

  // Guardado bidireccional y simétrico de canchas superpuestas (bloqueo mutuo)
  existingCourts = existingCourts.map(otherCourt => {
    const otherId = String(otherCourt.id);
    if (otherId === String(courtId)) return otherCourt;

    let otherBlocked: string[] = Array.isArray(otherCourt.blockedCourts)
      ? otherCourt.blockedCourts.map(String)
      : [];

    if (normalizedBlockedCourts.includes(otherId)) {
      if (!otherBlocked.includes(String(courtId))) {
        otherBlocked = [...otherBlocked, String(courtId)];
      }
    } else {
      otherBlocked = otherBlocked.filter(id => id !== String(courtId));
    }

    return {
      ...otherCourt,
      blockedCourts: otherBlocked
    };
  });

  await setDoc(compRef, { 
    courts: existingCourts, 
    updatedAt: new Date().toISOString() 
  }, { merge: true });

  console.log('[Firestore] Cancha guardada en complejos/' + targetId + ' courts array:', courtId);
  return courtId;
}

/**
 * Elimina una Cancha del array courts en complejos/{activeComplejoId}
 */
export async function deleteCourtInFirestore(courtId: string | number, complexId?: string): Promise<void> {
  const targetId = String(complexId || '').trim();
  if (!targetId) return;
  const strId = String(courtId);
  const compRef = doc(db, COMPLEJOS_COLLECTION, targetId);

  const cSnap = await getDoc(compRef);
  if (cSnap.exists()) {
    const data = cSnap.data();
    let existingCourts = Array.isArray(data.courts) ? [...data.courts] : (Array.isArray(data.canchas) ? [...data.canchas] : []);
    existingCourts = existingCourts
      .filter(c => String(c.id) !== strId)
      .map(c => ({
        ...c,
        blockedCourts: Array.isArray(c.blockedCourts) ? c.blockedCourts.filter((bId: any) => String(bId) !== strId) : []
      }));
    await setDoc(compRef, { 
      courts: existingCourts, 
      updatedAt: new Date().toISOString() 
    }, { merge: true });
    console.log('[Firestore] Cancha removida de complejos/' + targetId + ' courts array:', strId);
  }
}

function mapComplejoDocToVenueProfile(id: string, data: any) {
  const { hours, weeklySchedule, openTime, closeTime, crossesMidnight, timeZone } = resolveUnifiedSchedule(data);
  return {
    id,
    name: data.name || data.company || '',
    company: data.company || data.name || '',
    phone: data.phone || '',
    email: data.email || '',
    address: data.address || '',
    instagram: data.instagram || '',
    description: data.description || data.notes || '',
    alias: data.alias || '',
    ownerName: data.ownerName || '',
    ownerPhone: data.ownerPhone || '',
    ownerEmail: data.ownerEmail || '',
    managerName: data.managerName || '',
    managerPhone: data.managerPhone || '',
    managerEmail: data.managerEmail || '',
    contactChannel: data.contactChannel || 'WhatsApp',
    hours,
    weeklySchedule,
    openTime,
    closeTime,
    crossesMidnight,
    timeZone,
    services: data.services || {},
    photos: Array.isArray(data.photos) ? data.photos : [],
    courts: Array.isArray(data.courts) ? data.courts.map(normalizeUnifiedCourt) : []
  };
}

export function getCachedVenueProfile(complexId: string): any | null {
  const targetId = String(complexId || '').trim();
  if (!targetId) return null;
  const cached = subscribeToComplejoDoc.getCached(targetId);
  if (cached?.exists && cached.data) {
    return mapComplejoDocToVenueProfile(cached.id, cached.data);
  }
  return null;
}

function resolveComplexTimeZoneForSync(
  complexId?: string | null,
  complexDocData?: Record<string, any> | null
): string {
  if (complexDocData) {
    return resolveTemporalTimeZone(complexDocData);
  }
  const targetId = String(complexId || '').trim();
  if (targetId) {
    const cached = subscribeToComplejoDoc.getCached(targetId);
    if (cached?.exists && cached.data) {
      return resolveTemporalTimeZone(cached.data);
    }
  }
  return resolveTemporalTimeZone(null);
}

async function fetchComplexTimeZoneForSync(complexId?: string | null): Promise<string> {
  const targetId = String(complexId || '').trim();
  if (!targetId) return resolveTemporalTimeZone(null);
  const cached = subscribeToComplejoDoc.getCached(targetId);
  if (cached?.exists && cached.data) {
    return resolveTemporalTimeZone(cached.data);
  }
  try {
    const compSnap = await getDoc(doc(db, COMPLEJOS_COLLECTION, targetId));
    if (compSnap.exists()) {
      return resolveTemporalTimeZone(compSnap.data());
    }
  } catch {}
  return resolveTemporalTimeZone(null);
}

function getSortTimeMsForComplex(item: any, complexId?: string | null): number {
  const tz = resolveComplexTimeZoneForSync(complexId);
  const v = item?.createdAt ?? item?.effectiveDate ?? item?.created_at ?? item?.date;
  if (!v) return 0;
  const parsed = parseTemporalValue(v, tz);
  if (parsed.utcMs !== null) return parsed.utcMs;
  if (parsed.calendarDate) {
    return calendarDateToAnchorUtcMs(parsed.calendarDate, tz, '12:00') ?? 0;
  }
  return 0;
}

/**
 * Escucha el perfil de la sede deportiva en complejos/{activeComplejoId}
 */
export function subscribeToVenueProfile(
  complexId: string,
  onUpdate: (profile: any) => void
): () => void {
  const targetId = String(complexId || '').trim();
  if (!targetId) {
    return () => {};
  }
  return subscribeToComplejoDoc(targetId, ({ exists, id, data }) => {
    if (exists && data) {
      onUpdate(mapComplejoDocToVenueProfile(id, data));
    }
  });
}

/**
 * Guarda los datos del Complejo en complejos/{activeComplejoId}
 */
export async function saveVenueProfileInFirestore(
  complexId: string,
  profile: any
): Promise<void> {
  const targetId = String(complexId || '').trim();
  if (!targetId) {
    throw new Error('complexId requerido para guardar el perfil del complejo.');
  }
  const compRef = doc(db, COMPLEJOS_COLLECTION, targetId);
  const rawHours = Array.isArray(profile.hours) && profile.hours.length > 0
    ? profile.hours
    : defaultComplexHours;
  const resolvedTimeZone = resolveComplexTimeZone(profile.timeZone);
  const normalizedSchedule = normalizeComplexSchedule({
    hours: rawHours,
    timeZone: resolvedTimeZone,
  });

  await setDoc(compRef, {
    name: profile.name || '',
    company: profile.name || profile.company || '',
    phone: profile.phone || '',
    email: profile.email || '',
    address: profile.address || '',
    instagram: profile.instagram || '',
    description: profile.description || '',
    alias: profile.alias || '',
    ownerName: profile.ownerName || '',
    ownerPhone: profile.ownerPhone || '',
    ownerEmail: profile.ownerEmail || '',
    managerName: profile.managerName || '',
    managerPhone: profile.managerPhone || '',
    managerEmail: profile.managerEmail || '',
    hours: normalizedSchedule.hours,
    weeklySchedule: normalizedSchedule.weeklySchedule,
    openTime: normalizedSchedule.openTime,
    closeTime: normalizedSchedule.closeTime,
    crossesMidnight: normalizedSchedule.crossesMidnight,
    timeZone: normalizedSchedule.timeZone,
    services: profile.services || {},
    photos: Array.isArray(profile.photos) ? profile.photos : [],
    hoursUpdatedAt: new Date().toISOString(),
    updatedAt: new Date().toISOString()
  }, { merge: true });
}

// =========================================================================
// 2.2. Colección Canónica: bookings (Reservas con complexId estricto)
// =========================================================================

// La suscripción global histórica a /bookings (`subscribeToBookings` / `getCachedBookingsForComplex`)
// fue retirada en Etapa 8. Todo acceso a /bookings usa consultas acotadas/paginadas en `src/lib/bookings/`.

/**
 * Sincroniza las métricas y estado del usuario en Firestore a partir de sus reservas reales
 */
export async function syncUserMetricsWithBookings(
  userId: string | number,
  userPhone?: string,
  complexId?: string,
  preloadedUserData?: any
): Promise<void> {
  const uId = String(userId || '');
  if ((!uId || uId === '0') && !userPhone) return;

  try {
    const colRef = collection(db, BOOKINGS_COLLECTION);
    let bookings: any[] = [];
    const normalizedComplexKey = complexId ? String(complexId).trim() : undefined;

    // Buscar doc de usuario primero en memoria (rawClientsByComplexMap) antes de ir a Firestore
    let targetDocRef = uId && uId !== '0' ? doc(db, USERS_COLLECTION, uId) : null;
    let uData: any = preloadedUserData || null;
    let resolvedUserDocId: string = uId;

    if (!uData && uId && uId !== '0' && normalizedComplexKey) {
      const cachedRaw = rawClientsByComplexMap.get(normalizedComplexKey)?.get(uId);
      if (cachedRaw) uData = cachedRaw;
    }

    if (!uData) {
      let uSnap = targetDocRef ? await getDoc(targetDocRef) : null;

      // Si no se encontró por ID pero hay userPhone, buscar en caché primero y luego en Firestore
      if ((!uSnap || !uSnap.exists()) && userPhone) {
        const cleanPhone = String(userPhone).trim();
        if (normalizedComplexKey) {
          const cachedMap = rawClientsByComplexMap.get(normalizedComplexKey);
          if (cachedMap) {
            const matchedCached = Array.from(cachedMap.values()).find(
              u => String(u.phone || '').trim() === cleanPhone
            );
            if (matchedCached?.id) {
              targetDocRef = doc(db, USERS_COLLECTION, String(matchedCached.id));
              uData = matchedCached;
              resolvedUserDocId = String(matchedCached.id);
            }
          }
        }
        if (!uData) {
          const usersCol = collection(db, USERS_COLLECTION);
          const qUser = query(usersCol, where('phone', '==', cleanPhone));
          const userSnap = await getDocs(qUser);
          if (!userSnap.empty) {
            let bestDoc = userSnap.docs[0];
            if (complexId) {
              const matched = userSnap.docs.find(d => {
                const org = d.data().complexId;
                return org && isSameComplex(org, complexId);
              });
              if (matched) bestDoc = matched;
            }
            targetDocRef = doc(db, USERS_COLLECTION, bestDoc.id);
            uSnap = bestDoc;
          }
        }
      }

      if (!uData) {
        if (!targetDocRef || !uSnap || !uSnap.exists()) return;
        uData = uSnap.data();
        resolvedUserDocId = uSnap.id;
      }
    }

    if (!targetDocRef || !uData) return;

    const effectiveComplexId = complexId || uData.complexId;
    const effectiveCacheKey = effectiveComplexId ? String(effectiveComplexId).trim() : undefined;
    const cachedBookingsLookup = effectiveCacheKey ? getCachedFullComplexBookings(effectiveCacheKey) : undefined;

    if (cachedBookingsLookup?.hit) {
      // 0 lecturas a Firestore: usar caché compartida fresca de bookings del complejo
      bookings = cachedBookingsLookup.rawDocs.filter(b => {
        const matchId = uId && uId !== '0' && String((b as any).userId || (b as any).host_id || '') === uId;
        const matchPhone = userPhone && String((b as any).userPhone || (b as any).host_phone || '').trim() === String(userPhone).trim();
        return matchId || matchPhone;
      });
    } else {
      if (uId && uId !== '0') {
        const q = effectiveCacheKey
          ? query(colRef, where('complexId', '==', effectiveCacheKey), where('userId', '==', uId))
          : query(colRef, where('userId', '==', uId));
        const snap = await getDocs(q);
        bookings = snap.docs.map(d => d.data());
      }

      if (bookings.length === 0 && userPhone) {
        const cleanPhone = String(userPhone).trim();
        const qPhone = effectiveCacheKey
          ? query(colRef, where('complexId', '==', effectiveCacheKey), where('userPhone', '==', cleanPhone))
          : query(colRef, where('userPhone', '==', cleanPhone));
        const snapPhone = await getDocs(qPhone);
        bookings = snapPhone.docs.map(d => d.data());
      }
    }

    // Filtrar estrictamente por complejo para aislar las métricas del jugador
    if (effectiveComplexId) {
      bookings = bookings.filter(b => {
        const bComp = b.complexId;
        return !bComp || isSameComplex(bComp, effectiveComplexId);
      });
    }

    const totalBookings = bookings.length;
    const validBookings = bookings.filter(b => {
      const st = String(b.status || '').toLowerCase();
      return st !== 'cancelled' && st !== 'cancelado';
    });

    const cachedComp = effectiveCacheKey ? subscribeToComplejoDoc.getCached(effectiveCacheKey) : undefined;
    const complexSchedule = cachedComp?.exists && cachedComp.data
      ? normalizeComplexSchedule(cachedComp.data)
      : normalizeComplexSchedule(null);
    const now = new Date();
    const totalPlayed = validBookings.filter(b => isBookingPlayed(b, now, complexSchedule)).length;

    const dates = validBookings.map(b => b.date).filter(Boolean).sort();
    const firstDate = dates[0] || null;
    const lastDate = dates[dates.length - 1] || '';

    const existingActivationDate = uData.activationDate || null;
    const activationDate = existingActivationDate || firstDate;
    const lastGameDate = (!uData.lastGameDate || (lastDate && lastDate > uData.lastGameDate)) ? (lastDate || uData.lastGameDate || '') : uData.lastGameDate;
    const nextIsActivated = Boolean(activationDate);

    // No-op write suppression: omitir updateDoc si las métricas computadas ya coinciden con las almacenadas
    if (
      Number(uData.totalBookings ?? -1) === totalBookings &&
      Number(uData.totalMatchesPlayed ?? uData.matches_played ?? -1) === totalPlayed &&
      Boolean(uData.isActivated) === nextIsActivated &&
      (uData.activationDate || null) === activationDate &&
      String(uData.lastGameDate || '') === String(lastGameDate || '')
    ) {
      return;
    }

    await updateDoc(targetDocRef, {
      totalBookings,
      totalMatchesPlayed: totalPlayed,
      matches_played: totalPlayed,
      isActivated: nextIsActivated,
      activationDate,
      lastGameDate,
      updatedAt: new Date().toISOString()
    });
    console.log(`[Firestore] Métricas de ciclo de vida actualizadas para usuario ${resolvedUserDocId}: ${totalBookings} reservas, ${totalPlayed} jugados`);
  } catch (err) {
    console.warn('[Firestore] Error sincronizando métricas de usuario:', err);
  }
}

/**
 * Helper to convert "HH:mm" time string into minutes since 00:00 (handling 24h wraps)
 */
export function timeStringToMinutes(timeStr: string): number {
  if (!timeStr) return 0;
  const parts = String(timeStr).trim().split(':');
  const h = parseInt(parts[0], 10) || 0;
  const m = parseInt(parts[1] || '0', 10) || 0;
  return h * 60 + m;
}

/**
 * Mathematically evaluates if two half-open time intervals [startA, endA) and [startB, endB) overlap
 */
export function intervalsOverlap(startA: number, endA: number, startB: number, endB: number): boolean {
  const normEndA = endA <= startA ? endA + 1440 : endA;
  const normEndB = endB <= startB ? endB + 1440 : endB;
  return Math.max(startA, startB) < Math.min(normEndA, normEndB);
}

/**
 * Identifies all courts that physically share space with targetCourtId
 * (e.g. 1 large court that can be split into 2 smaller courts)
 */
export function getOverlappingCourtIdsFromList(data: any, targetCourtId: string): string[] {
  const targetStr = String(targetCourtId);
  if (!data || typeof data !== 'object') return [targetStr];
  const courtsList = Array.isArray(data.courts) ? data.courts : (Array.isArray(data.canchas) ? data.canchas : []);
  const overlapping = new Set<string>([targetStr]);

  const targetCourt = courtsList.find((c: any) => String(c.id) === targetStr);
  if (targetCourt && Array.isArray(targetCourt.blockedCourts)) {
    targetCourt.blockedCourts.forEach((id: any) => overlapping.add(String(id)));
  }

  courtsList.forEach((c: any) => {
    if (Array.isArray(c.blockedCourts) && c.blockedCourts.some((id: any) => String(id) === targetStr)) {
      overlapping.add(String(c.id));
    }
  });

  return Array.from(overlapping);
}

export async function getOverlappingCourtIds(complexId: string, targetCourtId: string): Promise<string[]> {
  try {
    const cacheKey = String(complexId || '').trim();
    if (!cacheKey) return [String(targetCourtId)];
    const cachedComp = subscribeToComplejoDoc.getCached(cacheKey);
    if (cachedComp) {
      return cachedComp.exists && cachedComp.data
        ? getOverlappingCourtIdsFromList(cachedComp.data, targetCourtId)
        : [String(targetCourtId)];
    }
    const compRef = doc(db, COMPLEJOS_COLLECTION, cacheKey);
    const snap = await getDoc(compRef);
    if (!snap.exists()) return [String(targetCourtId)];
    return getOverlappingCourtIdsFromList(snap.data(), targetCourtId);
  } catch (e) {
    console.warn('[BookingLock] Error reading overlapping courts:', e);
    return [String(targetCourtId)];
  }
}

class LegacyBookingSeedRequiredError extends Error {
  seedDates: string[];
  compatibilityDate?: string | null;

  constructor(seedDates: string[], compatibilityDate?: string | null) {
    super('LEGACY_BOOKING_SEED_REQUIRED');
    this.seedDates = seedDates;
    this.compatibilityDate = compatibilityDate;
  }
}

async function loadComplexDataForBookingOps(complexId: string): Promise<any | null> {
  const cacheKey = String(complexId || '').trim();
  if (!cacheKey) return null;
  const cached = subscribeToComplejoDoc.getCached(cacheKey);
  if (cached) {
    return cached.exists ? cached.data : null;
  }
  try {
    const snap = await getDoc(doc(db, COMPLEJOS_COLLECTION, cacheKey));
    return snap.exists() ? snap.data() : null;
  } catch (e) {
    console.warn('[BookingLock] Error leyendo complejo para normalización:', e);
    return null;
  }
}

async function fetchBoundedLegacyBookingsForDates(
  complexId: string,
  calendarDates: string[],
  compatibilityDate?: string | null
): Promise<Array<Record<string, any>>> {
  const seedDates = computeBoundedLegacySeedDates(calendarDates, compatibilityDate);
  if (seedDates.length === 0) return [];

  const bookingsById = new Map<string, Record<string, any>>();
  try {
    const queries = seedDates.map((d) =>
      getDocs(
        query(
          collection(db, BOOKINGS_COLLECTION),
          where('complexId', '==', complexId),
          where('date', '==', d)
        )
      )
    );
    const snaps = await Promise.all(queries);
    snaps.forEach((snap) => {
      snap.forEach((docSnap) => {
        if (!bookingsById.has(docSnap.id)) {
          bookingsById.set(docSnap.id, { id: docSnap.id, ...docSnap.data() });
        }
      });
    });
  } catch (seedErr) {
    console.warn('[BookingLock] Notice pre-reading legacy bookings:', seedErr);
  }
  return Array.from(bookingsById.values());
}

function buildAffectedCourtsByLockCourt(
  compData: any,
  descriptors: LockKeyDescriptor[]
): Record<string, string[]> {
  const map: Record<string, string[]> = {};
  for (const desc of descriptors) {
    if (!map[desc.courtId]) {
      map[desc.courtId] = getOverlappingCourtIdsFromList(compData, desc.courtId);
    }
  }
  return map;
}

/**
 * Creates a booking atomically with guaranteed mutual exclusion.
 * Prevents double-booking even under concurrent writes by locking
 * deterministic multi-day schedule lock documents per court and calendar date inside runTransaction.
 */
export async function createBookingInFirestore(data: {
  complexId: string;
  complexName?: string;
  courtName: string;
  courtId?: string | number;
  date: string;
  startTime: string;
  endTime: string;
  durationMinutes?: number;
  price: number;
  deposit?: number;
  status?: string;
  paymentStatus?: string;
  userId?: string;
  userName: string;
  userPhone?: string;
  userEmail?: string;
  notes?: string;
  ownerId?: string;
  adminId?: string;
  [key: string]: any;
}): Promise<string> {
  const targetComplexId = String(data.complexId || '').trim();
  if (!targetComplexId) {
    throw new Error('Identificador de complejo (complexId) inválido o ausente.');
  }
  const resolvedCourtId = String(data.courtId || data.court_id || '').trim();
  if (!resolvedCourtId) {
    throw new Error('Identificador de cancha (courtId) inválido o ausente.');
  }
  const resolvedCourtName = data.courtName || data.court_name || 'Cancha 1';
  const rawStartTime = data.startTime || '18:00';
  const price = Math.max(0, Number(data.price) || 0);
  const deposit = Math.max(0, Number(data.deposit) || 0);
  if (price > 0 && deposit > price + 0.01) {
    throw new Error(`La seña o pago inicial ($${deposit.toLocaleString()}) no puede superar el precio de la reserva ($${price.toLocaleString()}).`);
  }

  const status = data.status === 'confirmed' ? 'confirmado' : (data.status === 'cancelled' ? 'cancelado' : (data.status || 'confirmado'));
  const isCancelledBooking = isBookingCancelledStatus(status);
  const rawUserIdInput = String(data.userId || data.host_id || '0').trim();
  let resolvedUserId = rawUserIdInput;
  let resolvedUserName = resolveClientName(data);

  if (!resolvedUserId || resolvedUserId === '0' || resolvedUserId.startsWith('derived_')) {
    const cachedMatch = findHiddenOrExistingClientInCache(targetComplexId, {
      id: rawUserIdInput,
      phone: data.userPhone || data.clientPhone,
      canonicalId: data.canonicalId || (data as any).canonicalUserId
    });
    if (cachedMatch?.id && !String(cachedMatch.id).startsWith('derived_')) {
      resolvedUserId = String(cachedMatch.id);
      if (resolvedUserName === 'NN' && cachedMatch.name && !isGenericClientPlaceholder(cachedMatch.name)) {
        resolvedUserName = cachedMatch.name.trim();
      }
    }
  }

  const effectiveReactivateUserId = (resolvedUserId && resolvedUserId !== '0' && !resolvedUserId.startsWith('derived_'))
    ? resolvedUserId
    : null;

  if (resolvedUserName === 'NN' && effectiveReactivateUserId) {
    const cachedRawUser = rawClientsByComplexMap.get(targetComplexId)?.get(effectiveReactivateUserId);
    if (cachedRawUser?.name && !isGenericClientPlaceholder(cachedRawUser.name)) {
      resolvedUserName = cachedRawUser.name.trim();
    }
  }

  const newBookingRef = doc(collection(db, BOOKINGS_COLLECTION));
  const newBookingId = newBookingRef.id;

  const rawCanonId = data.canonicalId || (data as any).canonicalUserId || (data as any).personId || (data as any).erpUserId;
  const validCanonId = typeof rawCanonId === 'string' && rawCanonId.trim() ? rawCanonId.trim() : (typeof rawCanonId === 'number' ? String(rawCanonId) : null);

  const rawCanonName = (data as any).canonicalName;
  const validCanonName = typeof rawCanonName === 'string' && rawCanonName.trim() ? rawCanonName.trim() : null;

  const rawHistId = (data as any).historicalId;
  const validHistId = typeof rawHistId === 'string' && rawHistId.trim() ? rawHistId.trim() : (typeof rawHistId === 'number' ? String(rawHistId) : null);

  const rawHistIds = (data as any).historicalIds;
  const validHistIds = Array.isArray(rawHistIds)
    ? rawHistIds.map((h: any) => String(h || '').trim()).filter(Boolean)
    : [];

  const bookingPhone = (data.userPhone || data.clientPhone || '').trim();
  const bookingClientId = (resolvedUserId && resolvedUserId !== '0') ? resolvedUserId : null;
  const ticketCode = `B-${newBookingId.slice(0, 6).toUpperCase()}`;
  const idemKey = data.idempotencyKey ? String(data.idempotencyKey) : `booking_dep_${newBookingId}`;

  const rawPayments: Array<{ amount: number; paymentMethod?: FinancialPaymentMethod | string; method?: string; notes?: string }> =
    Array.isArray(data.payments)
      ? data.payments
      : (deposit > 0 ? [{ amount: deposit, paymentMethod: data.paymentMethod !== undefined ? data.paymentMethod : 'cash' }] : []);

  const movCategory: FinancialMovementCategory = deposit >= price && price > 0 ? 'booking_settlement' : 'booking_deposit';

  let legacySeedBookings: Array<Record<string, any>> = [];
  let didFetchSeed = false;
  let finalPersistedDate = data.date;
  let finalPersistedStartTime = rawStartTime;
  let finalActualCollected = deposit;
  let createdCachePayload: Record<string, any> | null = null;

  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      await runTransaction(db, async (transaction) => {
        const compRef = doc(db, COMPLEJOS_COLLECTION, targetComplexId);
        const userRef = effectiveReactivateUserId ? doc(db, USERS_COLLECTION, effectiveReactivateUserId) : null;

        const [compSnap, userSnap] = await Promise.all([
          transaction.get(compRef),
          userRef ? transaction.get(userRef) : Promise.resolve(null),
        ]);

        // Resolver nombre del jugador desde userSnap de la transacción (evita lectura getDoc duplicada pre-transacción)
        let txResolvedUserName = resolvedUserName;
        if (txResolvedUserName === 'NN' && userSnap && userSnap.exists()) {
          const uData = userSnap.data();
          if (uData?.name && !isGenericClientPlaceholder(uData.name)) {
            txResolvedUserName = String(uData.name).trim();
          }
        }

        const compData = compSnap.exists() ? compSnap.data() : null;
        const schedule = normalizeComplexSchedule(compData);
        const resolved = resolveBookingForPersistence(data, schedule, {
          enforceOperationalWindow: !isCancelledBooking,
        });
        if (!isResolvedBookingPersistence(resolved)) {
          throw new Error('reason' in resolved ? resolved.reason : 'Reserva temporalmente inválida.');
        }

        const built = (price > 0 || deposit > 0)
          ? buildSingleMovementPayload({
              payments: rawPayments,
              complexId: targetComplexId,
              operationId: `${newBookingId}-booking`,
              bookingId: newBookingId,
              ticketCode,
              flow: 'income',
              category: movCategory,
              responsibleName: txResolvedUserName,
              userId: bookingClientId,
              userPhone: bookingPhone,
              operatorId: auth.currentUser?.uid || data.ownerId || 'pos_operator',
              notes: data.notes || `Cobro reserva ${resolvedCourtName} ${resolved.persistedDate} ${resolved.persistedStartTime}`,
              idempotencyKey: idemKey
            })
          : null;

        const actualCollected = built ? built.totalAmount : (Array.isArray(data.payments) ? 0 : deposit);
        finalActualCollected = actualCollected;
        const trackedKeys = built ? [idemKey] : [];

        const affectedCourts = getOverlappingCourtIdsFromList(compData, resolvedCourtId);
        const lockDescriptors = buildLockDescriptors(
          targetComplexId,
          affectedCourts,
          resolved.temporal.calendarDatesSpanned
        );
        const lockRefs = lockDescriptors.map((d) =>
          doc(db, BOOKING_LOCKS_COLLECTION, d.lockKey)
        );
        const lockSnaps = await Promise.all(lockRefs.map((ref) => transaction.get(ref)));

        const lockSnapshotsByKey: Record<string, { exists: boolean; data: Record<string, any> | null }> = {};
        let hasUninitializedLock = false;
        lockDescriptors.forEach((desc, idx) => {
          const snap = lockSnaps[idx];
          const snapData = snap.exists() ? snap.data() : null;
          lockSnapshotsByKey[desc.lockKey] = {
            exists: snap.exists(),
            data: snapData,
          };
          if (snapData?.lockProtocolVersion !== BOOKING_LOCK_PROTOCOL_VERSION) {
            hasUninitializedLock = true;
          }
        });

        if (!didFetchSeed && !isCancelledBooking && hasUninitializedLock) {
          throw new LegacyBookingSeedRequiredError(
            resolved.temporal.calendarDatesSpanned,
            resolved.persistedDate
          );
        }

        const newLockEntry = isCancelledBooking
          ? null
          : buildBookingLockEntry({
              bookingId: newBookingId,
              courtId: resolvedCourtId,
              courtName: resolvedCourtName,
              userName: txResolvedUserName,
              status,
              resolved,
            });

        const affectedCourtsByLockCourtId = buildAffectedCourtsByLockCourt(compData, lockDescriptors);
        const lockPlan = planBookingLockMutations({
          bookingId: newBookingId,
          complexId: targetComplexId,
          isCancelled: isCancelledBooking,
          oldDescriptors: [],
          newDescriptors: lockDescriptors,
          newLockEntry,
          targetStartAtMs: resolved.temporal.startAtMs,
          targetEndAtMs: resolved.temporal.endAtMs,
          targetCourtName: resolvedCourtName,
          lockSnapshotsByKey,
          affectedCourtsByLockCourtId,
          legacySeedBookings,
          schedule,
          checkConflicts: !isCancelledBooking,
        });

        if (lockPlan.conflictError) {
          throw new Error(lockPlan.conflictError);
        }

        const temporalFields = buildPersistedBookingTemporalFields(resolved, (ms) =>
          Timestamp.fromMillis(ms)
        );
        finalPersistedDate = temporalFields.date;
        finalPersistedStartTime = temporalFields.startTime;

        const payload: Record<string, any> = {
          id: newBookingId,
          complexId: targetComplexId,
          complexName: data.complexName || '',
          courtId: resolvedCourtId,
          court_id: resolvedCourtId,
          courtName: resolvedCourtName,
          court_name: resolvedCourtName,
          price,
          deposit: actualCollected,
          amount_paid: actualCollected,
          status,
          paymentStatus: actualCollected >= price && price > 0 ? 'pagado' : (actualCollected > 0 ? 'seña' : 'pendiente'),
          payment_status: actualCollected >= price && price > 0 ? 'paid' : (actualCollected > 0 ? 'partial' : 'pending'),
          userId: resolvedUserId,
          host_id: resolvedUserId,
          userName: txResolvedUserName,
          clientName: txResolvedUserName,
          host_name: txResolvedUserName,
          userPhone: bookingPhone,
          clientPhone: bookingPhone,
          userEmail: (data.userEmail || data.clientEmail || '').trim(),
          clientEmail: (data.userEmail || data.clientEmail || '').trim(),
          notes: data.notes || '',
          createdSource: data.createdSource === 'jogo' ? 'jogo' : 'complejo',
          retainedAmount: Number(data.retainedAmount ?? 0),
          totalRefunded: Number(data.totalRefunded ?? 0),
          ...(trackedKeys.length > 0 ? { idempotencyKey: idemKey, idempotencyKeys: trackedKeys } : {}),
          ...(validCanonId ? { canonicalId: validCanonId, canonicalUserId: validCanonId } : {}),
          ...(validCanonName ? { canonicalName: validCanonName } : {}),
          ...(validHistId ? { historicalId: validHistId } : {}),
          ...(validHistIds.length > 0 ? { historicalIds: validHistIds } : {}),
          ownerId: auth.currentUser?.uid || data.ownerId || '',
          adminId: data.adminId || '',
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
          ...temporalFields,
        };

        for (const mutation of lockPlan.mutations) {
          if (!mutation.shouldWrite) continue;
          const lockRef = doc(db, BOOKING_LOCKS_COLLECTION, mutation.descriptor.lockKey);
          transaction.set(
            lockRef,
            {
              complexId: targetComplexId,
              courtId: mutation.descriptor.courtId,
              date: mutation.descriptor.calendarDate,
              bookings: mutation.bookingsMap,
              lockProtocolVersion: mutation.lockProtocolVersion,
              updatedAt: serverTimestamp(),
            },
            { merge: true }
          );
        }

        transaction.set(newBookingRef, cleanFirestoreDocument(payload));
        createdCachePayload = {
          ...payload,
          startAt: new Date(resolved.temporal.startAtMs).toISOString(),
          endAt: new Date(resolved.temporal.endAtMs).toISOString(),
        };

        if (price > 0 || actualCollected > 0) {
          const opRef = doc(db, OPERATIONS_COLLECTION, `${newBookingId}-booking`);
          const amountPending = Math.max(0, price - actualCollected);
          const initialPaymentStatus: OperationPaymentStatus =
            actualCollected >= price && price > 0 ? 'paid' : (actualCollected > 0 ? 'partial' : 'unpaid');

          transaction.set(opRef, {
            id: `${newBookingId}-booking`,
            complexId: targetComplexId,
            ticketCode,
            operationType: 'court_booking',
            bookingId: newBookingId,
            responsibleType: bookingClientId ? 'user' : 'anonymous',
            userId: bookingClientId,
            clientId: bookingClientId,
            userName: txResolvedUserName,
            clientName: txResolvedUserName,
            userPhone: bookingPhone,
            clientPhone: bookingPhone,
            contractualAmount: price,
            totalCollected: actualCollected,
            totalRefunded: 0,
            netCollected: actualCollected,
            retainedAmount: 0,
            amountPending,
            paymentStatus: initialPaymentStatus,
            currentAccountAssigned: false,
            currentAccountDebtAmount: 0,
            ...(trackedKeys.length > 0 ? { idempotencyKey: idemKey, idempotencyKeys: trackedKeys } : {}),
            notes: payload.notes || `Reserva ${resolvedCourtName} ${temporalFields.date} ${temporalFields.startTime}`,
            createdAt: serverTimestamp(),
            updatedAt: serverTimestamp(),
            createdBy: auth.currentUser?.uid || payload.ownerId || 'pos_operator'
          });

          if (built) {
            const movRef = doc(db, FINANCIAL_MOVEMENTS_COLLECTION, built.movId);
            transaction.set(movRef, built.movDocData);

            const idemRef = doc(db, IDEMPOTENCY_COLLECTION, idemKey);
            transaction.set(idemRef, {
              idempotencyKey: idemKey,
              complexId: targetComplexId,
              operationId: `${newBookingId}-booking`,
              bookingId: newBookingId,
              amount: built.totalAmount,
              paymentMethod: built.paymentMethod,
              flow: 'income',
              status: 'completed',
              movementId: built.movId,
              createdAt: serverTimestamp(),
              completedAt: serverTimestamp()
            });
          }
        }

        // Reactivar usuario si estaba oculto o sin asociar en este complejo (sin alterar su origen ni otros complejos)
        if (userRef && userSnap && userSnap.exists()) {
          const reactivatePatch = buildUserReactivationPatch(userSnap.data(), targetComplexId);
          if (reactivatePatch) {
            transaction.update(userRef, reactivatePatch);
          }
        }
      });
      break;
    } catch (err) {
      if (err instanceof LegacyBookingSeedRequiredError && !didFetchSeed) {
        legacySeedBookings = await fetchBoundedLegacyBookingsForDates(
          targetComplexId,
          err.seedDates,
          err.compatibilityDate
        );
        didFetchSeed = true;
        continue;
      }
      throw err;
    }
  }

  const createdSourceTag = data.createdSource === 'jogo' ? 'jogo' : 'complejo';
  const createdRange =
    finalPersistedDate && isValidIsoDate(finalPersistedDate)
      ? { startDate: finalPersistedDate, endDate: finalPersistedDate }
      : undefined;
  upsertBookingInCache(
    targetComplexId,
    (createdCachePayload as any) || {
      id: newBookingId,
      complexId: targetComplexId,
      date: finalPersistedDate,
      startTime: finalPersistedStartTime,
      courtId: resolvedCourtId,
      court_id: resolvedCourtId,
      courtName: resolvedCourtName,
      price,
      deposit: finalActualCollected,
      amount_paid: finalActualCollected,
      status,
      paymentStatus:
        finalActualCollected >= price && price > 0
          ? 'pagado'
          : finalActualCollected > 0
            ? 'seña'
            : 'pendiente',
      payment_status:
        finalActualCollected >= price && price > 0
          ? 'paid'
          : finalActualCollected > 0
            ? 'partial'
            : 'pending',
      userId: resolvedUserId,
      host_id: resolvedUserId,
      userName: resolvedUserName,
      clientName: resolvedUserName,
      host_name: resolvedUserName,
      userPhone: bookingPhone,
      clientPhone: bookingPhone,
      createdSource: createdSourceTag,
    }
  );
  const createdAffectsFinance = price > 0 || finalActualCollected > 0;
  invalidateBookingsCache(targetComplexId, {
    ...(createdRange ? { range: createdRange } : {}),
    bookingIds: [newBookingId],
    createdSource: createdSourceTag,
    reason: 'booking_created',
    preserveEntityStore: true,
    preserveFullComplex: true,
    mutationKind: 'created',
    affectsFinance: createdAffectsFinance,
    affectsSchedule: true,
    affectsStatus: true,
    affectsMembership: true,
  });
  if (price > 0 || finalActualCollected > 0) {
    const nowMs = Date.now();
    const clientUid = (resolvedUserId && resolvedUserId !== '0' && !resolvedUserId.startsWith('derived_'))
      ? [resolvedUserId]
      : [];
    invalidateFinanceCache(targetComplexId, {
      collections: finalActualCollected > 0 ? ['operations', 'financial_movements'] : ['operations'],
      operationIds: [`${newBookingId}-booking`],
      bookingIds: [newBookingId],
      timeWindowMs: { startMs: nowMs, endMs: nowMs },
      affectsPending: finalActualCollected < price,
      userIds: clientUid,
      reason: 'booking_created',
    });
  }
  console.log('[Firestore] Reserva creada atómicamente sin colisiones en bookings/', newBookingId, finalPersistedDate, finalPersistedStartTime);

  if (resolvedUserId && resolvedUserId !== '0') {
    syncUserMetricsWithBookings(resolvedUserId, bookingPhone, targetComplexId);
  } else if (bookingPhone) {
    syncUserMetricsWithBookings('', bookingPhone, targetComplexId);
  }

  return newBookingId;
}

/**
 * Actualiza una reserva en la colección canónica 'bookings'.
 * Si se modifica fecha, cancha, duración, horario o estado, actualiza atómicamente
 * el candado multi-día de horarios para liberar o reasignar bloques sin colisiones.
 */
export async function updateBookingInFirestore(
  bookingId: string | number, 
  patch: Record<string, any>
): Promise<void> {
  const strBookingId = String(bookingId);
  const docRef = doc(db, BOOKINGS_COLLECTION, strBookingId);
  const opRef = doc(db, OPERATIONS_COLLECTION, `${strBookingId}-booking`);

  const isScheduleChange = hasScheduleOrCourtOrStatusChange(patch);

  const editIdemKey = patch.idempotencyKey ? String(patch.idempotencyKey).trim() : null;
  const idemRef = editIdemKey ? doc(db, IDEMPOTENCY_COLLECTION, editIdemKey) : null;

  let legacySeedBookings: Array<Record<string, any>> = [];
  let didFetchSeed = false;
  let resolvedBookingComplexId = '';
  let resolvedBookingCreatedSource: 'jogo' | 'complejo' = 'complejo';
  const invalidationDates: string[] = [];
  let previousUserIdForSync = '';
  let previousUserPhoneForSync = '';
  let txMeta = {
    hasFinancialImpact: false,
    hasDeltaPayment: false,
    temporalChanged: false,
    courtChanged: false,
    statusChanged: false,
    cancelledTransition: false,
    ownerChanged: false,
    participantsChanged: false,
    opExisted: false,
    opPatchForCache: null as Record<string, any> | null,
    bookingCachePatch: null as Record<string, any> | null,
    nextUserId: '',
    nextUserPhone: '',
  };

  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      await runTransaction(db, async (transaction) => {
        // --- FASE 1: TODAS LAS LECTURAS ANTES DE CUALQUIER ESCRITURA ---
        const bSnap = await transaction.get(docRef);
        if (!bSnap.exists()) {
          throw new Error('Reserva no encontrada');
        }

        const curr = bSnap.data();
        previousUserIdForSync = String(curr.userId || curr.host_id || '').trim();
        previousUserPhoneForSync = String(curr.userPhone || curr.clientPhone || curr.host_phone || '').trim();
        const targetComplexId = String(curr.complexId || patch.complexId || '').trim();
        if (!targetComplexId) {
          throw new Error('La reserva no tiene un complexId válido.');
        }
        resolvedBookingComplexId = targetComplexId;
        resolvedBookingCreatedSource = curr.createdSource === 'jogo' ? 'jogo' : 'complejo';
        const existingDate = extractCanonicalBookingDate(curr);
        if (existingDate) invalidationDates.push(existingDate);

        const opSnap = await transaction.get(opRef);
        const opData = opSnap.exists() ? opSnap.data() : null;
        const idemSnap = idemRef ? await transaction.get(idemRef) : null;
        const compSnap = isScheduleChange
          ? await transaction.get(doc(db, COMPLEJOS_COLLECTION, targetComplexId))
          : null;

        const hasExplicitClientIdPatch = patch.userId !== undefined || patch.host_id !== undefined;
        let effectiveUserId = hasExplicitClientIdPatch
          ? String(patch.userId ?? patch.host_id ?? '0').trim()
          : String(curr.userId || opData?.userId || '').trim();
        if (!effectiveUserId || effectiveUserId === '0' || effectiveUserId.startsWith('derived_')) {
          const fallbackPhone = hasExplicitClientIdPatch
            ? (patch.userPhone ?? patch.clientPhone ?? '')
            : (patch.userPhone || patch.clientPhone || curr.userPhone || curr.clientPhone);
          const cachedMatch = findHiddenOrExistingClientInCache(targetComplexId, {
            id: effectiveUserId,
            phone: fallbackPhone,
            canonicalId: hasExplicitClientIdPatch ? patch.canonicalId : (patch.canonicalId || curr.canonicalId)
          });
          if (cachedMatch?.id && !String(cachedMatch.id).startsWith('derived_')) {
            effectiveUserId = String(cachedMatch.id);
          }
        }
        const userRef = (effectiveUserId && effectiveUserId !== '0' && !effectiveUserId.startsWith('derived_'))
          ? doc(db, USERS_COLLECTION, effectiveUserId)
          : null;
        const userSnap = userRef ? await transaction.get(userRef) : null;

        const oldCourtId = String(curr.courtId || curr.court_id || 'c_1');
        const oldDate = curr.date;
        const newCourtId = String(patch.courtId || patch.court_id || oldCourtId);
        const newDate = patch.date || oldDate;
        const newStart = patch.startTime || curr.startTime || '18:00';
        const newStatus = patch.status !== undefined ? patch.status : curr.status;
        const isCancelled = isBookingCancelledStatus(newStatus) ||
          isBookingCancelledStatus(patch.paymentStatus) ||
          isBookingCancelledStatus(patch.payment_status);

        let compData: any = null;
        let schedule = normalizeComplexSchedule(null);
        let oldDescriptors: LockKeyDescriptor[] = [];
        let newDescriptors: LockKeyDescriptor[] = [];
        let resolvedPersistence: ResolvedBookingPersistence | null = null;
        let temporalPlanHasTemporalPatch = false;
        let temporalPlanSlotChanged = false;
        let shouldCheckSlotAndWindow = false;
        const lockSnapshotsByKey: Record<string, { exists: boolean; data: Record<string, any> | null }> = {};
        let affectedCourtsByLockCourtId: Record<string, string[]> = {};

        if (isScheduleChange) {
          compData = compSnap && compSnap.exists() ? compSnap.data() : null;
          schedule = normalizeComplexSchedule(compData);

          const oldDates = resolveLockCalendarDatesForBooking(curr, schedule);
          const oldAffectedCourts = getOverlappingCourtIdsFromList(compData, oldCourtId);
          oldDescriptors = buildLockDescriptors(targetComplexId, oldAffectedCourts, oldDates);

          const wasCancelled = isBookingCancelledStatus(curr.status);
          const temporalPlan = resolveUpdateBookingTemporalPlan({
            curr,
            patch,
            schedule,
            oldCourtId,
            newCourtId,
            wasCancelled,
            isCancelled,
          });
          temporalPlanHasTemporalPatch = temporalPlan.hasTemporalPatch;
          temporalPlanSlotChanged = temporalPlan.slotChanged;
          shouldCheckSlotAndWindow = temporalPlan.shouldCheckSlotAndWindow;
          if (temporalPlan.errorReason) {
            throw new Error(temporalPlan.errorReason);
          }
          resolvedPersistence = temporalPlan.resolvedPersistence;

          const newAffectedCourts = !isCancelled
            ? getOverlappingCourtIdsFromList(compData, newCourtId)
            : [];
          newDescriptors =
            !isCancelled && resolvedPersistence
              ? buildLockDescriptors(
                  targetComplexId,
                  newAffectedCourts,
                  resolvedPersistence.temporal.calendarDatesSpanned
                )
              : [];

          // Deduplicar lecturas de locks entre viejos y nuevos
          const uniqueDescriptors = new Map<string, LockKeyDescriptor>();
          oldDescriptors.forEach((d) => uniqueDescriptors.set(d.lockKey, d));
          newDescriptors.forEach((d) => uniqueDescriptors.set(d.lockKey, d));

          const descriptorList = Array.from(uniqueDescriptors.values());
          const lockRefs = descriptorList.map((d) =>
            doc(db, BOOKING_LOCKS_COLLECTION, d.lockKey)
          );
          const lockSnaps = await Promise.all(lockRefs.map((ref) => transaction.get(ref)));

          descriptorList.forEach((desc, idx) => {
            const snap = lockSnaps[idx];
            lockSnapshotsByKey[desc.lockKey] = {
              exists: snap.exists(),
              data: snap.exists() ? snap.data() : null,
            };
          });

          if (
            !didFetchSeed &&
            shouldCheckSlotAndWindow &&
            resolvedPersistence &&
            newDescriptors.some(
              (d) => lockSnapshotsByKey[d.lockKey]?.data?.lockProtocolVersion !== BOOKING_LOCK_PROTOCOL_VERSION
            )
          ) {
            throw new LegacyBookingSeedRequiredError(
              resolvedPersistence.temporal.calendarDatesSpanned,
              resolvedPersistence.persistedDate
            );
          }

          affectedCourtsByLockCourtId = buildAffectedCourtsByLockCourt(compData, descriptorList);
        }

        // --- FASE 2: VALIDACIONES Y CÁLCULOS ---
        if (isCancelled && curr.createdSource === 'jogo') {
          throw new Error('Las reservas generadas por Jogo no pueden cancelarse ni eliminarse desde el complejo.');
        }

        const resolvedClientName = resolveClientName({ ...curr, ...patch }, null, opData);
        const resolvedClientPhone = resolveClientPhone({ ...curr, ...patch }, null, opData);

        let lockMutationsToApply: ReturnType<typeof planBookingLockMutations>['mutations'] = [];
        if (isScheduleChange) {
          const newLockEntry =
            !isCancelled && resolvedPersistence
              ? buildBookingLockEntry({
                  bookingId: strBookingId,
                  courtId: newCourtId,
                  courtName: patch.courtName || curr.courtName || 'Cancha',
                  userName: resolvedClientName,
                  status: newStatus || 'confirmado',
                  resolved: resolvedPersistence,
                })
              : null;

          const lockPlan = planBookingLockMutations({
            bookingId: strBookingId,
            complexId: targetComplexId,
            isCancelled,
            oldDescriptors,
            newDescriptors,
            newLockEntry,
            targetStartAtMs: resolvedPersistence ? resolvedPersistence.temporal.startAtMs : null,
            targetEndAtMs: resolvedPersistence ? resolvedPersistence.temporal.endAtMs : null,
            targetCourtName: patch.courtName || curr.courtName || 'Cancha',
            lockSnapshotsByKey,
            affectedCourtsByLockCourtId,
            legacySeedBookings,
            schedule,
            checkConflicts: shouldCheckSlotAndWindow,
          });

          if (lockPlan.conflictError) {
            throw new Error(lockPlan.conflictError);
          }
          lockMutationsToApply = lockPlan.mutations;
        }

        // Saneamiento de campos transitorios antes de persistir en /bookings
        const sanitizedPatch: Record<string, any> = { ...patch };
        delete sanitizedPatch.payments;
        delete sanitizedPatch.deltaPaid;
        delete sanitizedPatch.deltaPayments;
        delete sanitizedPatch.previousDeposit;
        delete sanitizedPatch.idempotencyKey;
        delete sanitizedPatch.paymentMethod;
        delete sanitizedPatch.operationalDate;
        delete sanitizedPatch.start_time;
        delete sanitizedPatch.end_time;

        let cacheTemporalPatch: Record<string, any> | null = null;
        if (!isCancelled && isScheduleChange && resolvedPersistence) {
          const persistedTemporal = buildPersistedBookingTemporalFields(resolvedPersistence, (ms) =>
            Timestamp.fromMillis(ms)
          );
          Object.assign(sanitizedPatch, persistedTemporal);
          cacheTemporalPatch = {
            ...persistedTemporal,
            startAt: new Date(resolvedPersistence.temporal.startAtMs).toISOString(),
            endAt: new Date(resolvedPersistence.temporal.endAtMs).toISOString(),
          };
        }

        if (curr.createdSource === 'jogo') {
          sanitizedPatch.createdSource = 'jogo';
        } else if (sanitizedPatch.createdSource !== undefined && sanitizedPatch.createdSource !== 'jogo') {
          sanitizedPatch.createdSource = 'complejo';
        }

        const currPrice = Math.max(0, Number(curr.price ?? curr.price_total ?? opData?.contractualAmount ?? 0));
        const currPaid = Math.max(0, Number(opData?.totalCollected ?? curr.deposit ?? curr.amount_paid ?? 0));
        const nextPrice = patch.price !== undefined
          ? Math.max(0, Number(patch.price) || 0)
          : (patch.price_total !== undefined ? Math.max(0, Number(patch.price_total) || 0) : currPrice);

        const hasExplicitDelta = patch.deltaPaid !== undefined || patch.deltaPayments !== undefined;
        const isIdemCompleted = Boolean(idemSnap && idemSnap.exists() && idemSnap.data()?.status === 'completed');

        const deltaPaymentsList: Array<{ amount: number; paymentMethod?: FinancialPaymentMethod | string; method?: string; notes?: string }> =
          Array.isArray(patch.deltaPayments) && patch.deltaPayments.length > 0
            ? patch.deltaPayments
            : (Number(patch.deltaPaid || 0) > 0
                ? [{ amount: Number(patch.deltaPaid), paymentMethod: normalizeMonetaryPaymentMethod(patch.paymentMethod) || 'cash' }]
                : []);

        const ticketCode = opData?.ticketCode || `B-${strBookingId.slice(0, 6).toUpperCase()}`;
        const bookingClientId = (effectiveUserId && effectiveUserId !== '0') ? effectiveUserId : null;

        const movementIdemKey = editIdemKey || `booking_edit_${strBookingId}_${Date.now()}`;
        const provisionalNextPaid = currPaid + deltaPaymentsList.reduce((s, p) => s + Math.max(0, Number(p.amount) || 0), 0);
        const deltaCategory: FinancialMovementCategory =
          (provisionalNextPaid >= nextPrice && nextPrice > 0) ? 'booking_settlement' : 'booking_deposit';

        const effectiveNotesDate = resolvedPersistence?.persistedDate || newDate;
        const effectiveNotesStart = resolvedPersistence?.persistedStartTime || newStart;

        const builtDeltaMov = (!isCancelled && !isIdemCompleted && deltaPaymentsList.length > 0)
          ? buildSingleMovementPayload({
              payments: deltaPaymentsList,
              complexId: targetComplexId,
              operationId: `${strBookingId}-booking`,
              bookingId: strBookingId,
              ticketCode,
              flow: 'income',
              category: deltaCategory,
              responsibleName: resolvedClientName,
              userId: bookingClientId,
              userPhone: resolvedClientPhone,
              operatorId: auth.currentUser?.uid || curr.ownerId || 'pos_operator',
              notes: patch.notes || `Cobro reserva ${patch.courtName || curr.courtName || 'Cancha'} ${effectiveNotesDate} ${effectiveNotesStart}`,
              idempotencyKey: movementIdemKey
            })
          : null;

        const deltaPaidAmount = builtDeltaMov ? builtDeltaMov.totalAmount : 0;
        const nextTotalPaid = isCancelled
          ? currPaid
          : (hasExplicitDelta
              ? Math.max(0, currPaid + deltaPaidAmount)
              : (patch.deposit !== undefined
                  ? Math.max(0, Number(patch.deposit) || 0)
                  : (patch.amount_paid !== undefined ? Math.max(0, Number(patch.amount_paid) || 0) : currPaid)));

        if (!isCancelled && nextPrice > 0 && nextTotalPaid > nextPrice + 0.01) {
          throw new Error(`El monto cobrado ($${nextTotalPaid.toLocaleString()}) no puede superar el precio total de la reserva ($${nextPrice.toLocaleString()}).`);
        }

        const totalRefunded = Number(opData?.totalRefunded ?? curr.totalRefunded ?? 0);
        const opBalances = calculateFinancialBalances({
          contractualAmount: nextPrice,
          totalCollected: nextTotalPaid,
          totalRefunded,
          isCancelled,
          retainDepositOnCancel: true
        });

        const bookingPayStatusEs = isCancelled
          ? 'cancelled'
          : (nextTotalPaid >= nextPrice && nextPrice > 0 ? 'pagado' : (nextTotalPaid > 0 ? 'seña' : 'pendiente'));
        const bookingPayStatusEn = isCancelled
          ? 'cancelled'
          : (nextTotalPaid >= nextPrice && nextPrice > 0 ? 'paid' : (nextTotalPaid > 0 ? 'partial' : 'pending'));

        if (hasExplicitDelta || patch.price !== undefined || patch.price_total !== undefined) {
          sanitizedPatch.deposit = nextTotalPaid;
          sanitizedPatch.amount_paid = nextTotalPaid;
          sanitizedPatch.hostAmountPaid = nextTotalPaid;
          sanitizedPatch.host_amount_paid = nextTotalPaid;
          sanitizedPatch.amountPending = opBalances.amountPending;
          sanitizedPatch.paymentStatus = bookingPayStatusEs;
          sanitizedPatch.payment_status = bookingPayStatusEn;
        }

        if (builtDeltaMov && deltaPaidAmount > 0) {
          sanitizedPatch.idempotencyKeys = arrayUnion(movementIdemKey);
        }

        let clearedDebt = 0;
        let remainingOpDebt = Number(opData?.currentAccountDebtAmount || 0);
        if (deltaPaidAmount > 0 && remainingOpDebt > 0) {
          const clearing = calculateCurrentAccountClearing(remainingOpDebt, deltaPaidAmount);
          clearedDebt = clearing.clearedDebtAmount;
          remainingOpDebt = clearing.remainingOperationDebt;
        }

        // --- FASE 3: TODAS LAS ESCRITURAS ATÓMICAS ---
        if (isScheduleChange && lockMutationsToApply.length > 0) {
          for (const mutation of lockMutationsToApply) {
            if (!mutation.shouldWrite) continue;
            const lockRef = doc(db, BOOKING_LOCKS_COLLECTION, mutation.descriptor.lockKey);
            transaction.set(
              lockRef,
              {
                complexId: targetComplexId,
                courtId: mutation.descriptor.courtId,
                date: mutation.descriptor.calendarDate,
                bookings: mutation.bookingsMap,
                lockProtocolVersion: mutation.lockProtocolVersion,
                updatedAt: serverTimestamp(),
              },
              { merge: true }
            );
          }
        }

        const currStatusNorm = String(curr.status || '').toLowerCase().trim();
        const nextStatusNorm = String(newStatus || '').toLowerCase().trim();
        const wasCancelledBefore = isBookingCancelledStatus(currStatusNorm);
        const statusActuallyChanged = nextStatusNorm !== currStatusNorm;
        const cancelledTransition = isCancelled && !wasCancelledBefore;

        const currCanonicalDate = extractCanonicalBookingDate(curr) || String(curr.date || '').trim();
        const nextCanonicalDate = resolvedPersistence?.persistedDate || String(newDate || '').trim();
        const currStartTimeStr = String(curr.startTime || curr.start_time || '').trim();
        const nextStartTimeStr = resolvedPersistence?.persistedStartTime || String(newStart || '').trim();
        const currEndTimeStr = String(curr.endTime || curr.end_time || '').trim();
        const nextEndTimeStr =
          resolvedPersistence?.persistedEndTime ||
          (patch.endTime !== undefined ? String(patch.endTime).trim() : currEndTimeStr);
        const currDurationNum = Number(curr.durationMinutes || curr.duration || 0);
        const nextDurationNum =
          resolvedPersistence?.temporal?.durationMinutes ??
          (patch.durationMinutes !== undefined
            ? Number(patch.durationMinutes)
            : patch.duration !== undefined
              ? Number(patch.duration)
              : currDurationNum);

        const currStartAtParsedMs =
          curr.startAt !== undefined ? parseTemporalValue(curr.startAt)?.utcMs : undefined;
        const currStartAtMs =
          typeof currStartAtParsedMs === 'number' && Number.isFinite(currStartAtParsedMs)
            ? currStartAtParsedMs
            : (typeof curr.startAtMs === 'number' && Number.isFinite(curr.startAtMs)
                ? curr.startAtMs
                : undefined);

        const hasAnyTemporalPatchField = Boolean(
          temporalPlanHasTemporalPatch ||
            patch.start_time !== undefined ||
            patch.end_time !== undefined ||
            patch.duration !== undefined
        );
        const temporalActuallyChanged = Boolean(
          hasAnyTemporalPatchField &&
            (temporalPlanSlotChanged ||
              (nextCanonicalDate && nextCanonicalDate !== currCanonicalDate) ||
              (nextStartTimeStr && nextStartTimeStr !== currStartTimeStr) ||
              (nextEndTimeStr && nextEndTimeStr !== currEndTimeStr) ||
              (nextDurationNum > 0 && nextDurationNum !== currDurationNum) ||
              (resolvedPersistence?.temporal?.startAtMs !== undefined &&
                currStartAtMs !== undefined &&
                Number(resolvedPersistence.temporal.startAtMs) !== currStartAtMs))
        );
        const courtActuallyChanged =
          newCourtId !== oldCourtId ||
          (patch.courtName !== undefined &&
            String(patch.courtName).trim() !== String(curr.courtName || '').trim());

        const currOwnerId = String(curr.userId || curr.host_id || '').trim();
        const nextOwnerId = hasExplicitClientIdPatch ? effectiveUserId : currOwnerId;
        const currOwnerPhone = String(curr.userPhone || curr.clientPhone || curr.host_phone || '').trim();
        const nextOwnerPhone =
          patch.userPhone !== undefined || patch.clientPhone !== undefined
            ? String(patch.userPhone ?? patch.clientPhone ?? '').trim()
            : currOwnerPhone;
        const currOwnerName = String(curr.userName || curr.clientName || curr.host_name || '').trim();
        const nextOwnerName =
          patch.userName !== undefined || patch.clientName !== undefined
            ? String(patch.userName ?? patch.clientName ?? '').trim()
            : currOwnerName;
        const ownerActuallyChanged =
          (hasExplicitClientIdPatch && nextOwnerId !== currOwnerId) ||
          nextOwnerPhone !== currOwnerPhone ||
          nextOwnerName !== currOwnerName;

        const participantsChanged =
          patch.players !== undefined && JSON.stringify(patch.players) !== JSON.stringify(curr.players);

        const currPayStatusRaw = String(curr.paymentStatus || curr.payment_status || '').toLowerCase().trim();
        const priceOrPaidChanged =
          Math.abs(nextPrice - currPrice) > 0.001 ||
          Math.abs(nextTotalPaid - currPaid) > 0.001 ||
          deltaPaidAmount > 0;
        const explicitPayStatusChanged =
          (patch.paymentStatus !== undefined || patch.payment_status !== undefined) &&
          String(patch.paymentStatus ?? patch.payment_status ?? '').toLowerCase().trim() !== currPayStatusRaw;
        const createdNewOp = !opSnap.exists() && !isCancelled && (nextPrice > 0 || nextTotalPaid > 0);
        const hasFinancialImpact = Boolean(
          priceOrPaidChanged ||
            explicitPayStatusChanged ||
            (cancelledTransition &&
              (opSnap.exists() || currPrice > 0 || nextPrice > 0 || currPaid > 0 || nextTotalPaid > 0)) ||
            createdNewOp ||
            (opSnap.exists() && ownerActuallyChanged) ||
            clearedDebt > 0
        );

        const cacheNowIso = new Date().toISOString();
        const persistedPatchDate = extractCanonicalBookingDate(sanitizedPatch);
        if (persistedPatchDate) invalidationDates.push(persistedPatchDate);
        if (isCancelled) {
          transaction.update(docRef, cleanFirestoreDocument({
            ...sanitizedPatch,
            status: 'cancelado',
            cancelledSource: 'complejo',
            cancelledAt: cacheNowIso,
            updatedAt: cacheNowIso
          }));
        } else {
          transaction.update(docRef, cleanFirestoreDocument({
            ...sanitizedPatch,
            updatedAt: cacheNowIso
          }));
        }

        const bookingCachePatch: Record<string, any> = {
          ...sanitizedPatch,
          ...(cacheTemporalPatch || {}),
          updatedAt: cacheNowIso,
          ...(isCancelled
            ? {
                status: 'cancelado',
                cancelledSource: 'complejo',
                cancelledAt: cacheNowIso,
              }
            : {}),
        };
        delete bookingCachePatch.idempotencyKeys;

        let opPatchForCache: Record<string, any> | null = null;
        if (opSnap.exists()) {
          const opPatch: Record<string, any> = {
            updatedAt: serverTimestamp()
          };
          const plainOpPatch: Record<string, any> = {
            updatedAt: cacheNowIso,
          };
          if (isCancelled) {
            opPatch.paymentStatus = 'cancelled';
            opPatch.status = 'cancelado';
            opPatch.amountPending = 0;
            plainOpPatch.paymentStatus = 'cancelled';
            plainOpPatch.status = 'cancelado';
            plainOpPatch.amountPending = 0;
          } else {
            if (patch.status) {
              opPatch.status = patch.status;
              plainOpPatch.status = patch.status;
            }
            if (hasExplicitDelta || patch.price !== undefined || patch.price_total !== undefined) {
              opPatch.contractualAmount = nextPrice;
              opPatch.totalCollected = nextTotalPaid;
              opPatch.netCollected = opBalances.netCollected;
              opPatch.amountPending = opBalances.amountPending;
              opPatch.paymentStatus = opBalances.paymentStatus;
              plainOpPatch.contractualAmount = nextPrice;
              plainOpPatch.totalCollected = nextTotalPaid;
              plainOpPatch.netCollected = opBalances.netCollected;
              plainOpPatch.amountPending = opBalances.amountPending;
              plainOpPatch.paymentStatus = opBalances.paymentStatus;
              if (deltaPaidAmount > 0 && opData?.currentAccountDebtAmount > 0) {
                opPatch.currentAccountDebtAmount = remainingOpDebt;
                plainOpPatch.currentAccountDebtAmount = remainingOpDebt;
              }
            } else if (patch.payment_status || patch.paymentStatus) {
              const ps = patch.payment_status || patch.paymentStatus;
              const mappedPs = ps === 'pagado' ? 'paid' : (ps === 'seña' ? 'partial' : (ps === 'pendiente' ? 'unpaid' : ps));
              opPatch.paymentStatus = mappedPs;
              plainOpPatch.paymentStatus = mappedPs;
            }
          }
          if (patch.userId !== undefined || patch.host_id !== undefined) {
            opPatch.userId = bookingClientId;
            opPatch.clientId = bookingClientId;
            opPatch.responsibleType = bookingClientId ? 'user' : 'anonymous';
            plainOpPatch.userId = bookingClientId;
            plainOpPatch.clientId = bookingClientId;
            plainOpPatch.responsibleType = bookingClientId ? 'user' : 'anonymous';
          }
          if (patch.userName !== undefined || patch.clientName !== undefined) {
            const nextOpName = String(patch.userName ?? patch.clientName ?? '').trim() || 'Cliente';
            opPatch.userName = nextOpName;
            opPatch.clientName = nextOpName;
            plainOpPatch.userName = nextOpName;
            plainOpPatch.clientName = nextOpName;
          }
          if (patch.userPhone !== undefined || patch.clientPhone !== undefined) {
            const nextOpPhone = String(patch.userPhone ?? patch.clientPhone ?? '');
            opPatch.userPhone = nextOpPhone;
            opPatch.clientPhone = nextOpPhone;
            plainOpPatch.userPhone = nextOpPhone;
            plainOpPatch.clientPhone = nextOpPhone;
          }
          if (builtDeltaMov && deltaPaidAmount > 0) {
            opPatch.idempotencyKeys = arrayUnion(movementIdemKey);
          }
          transaction.update(opRef, cleanFirestoreDocument(opPatch));
          opPatchForCache = plainOpPatch;
        }

        txMeta = {
          hasFinancialImpact,
          hasDeltaPayment: Boolean(builtDeltaMov && deltaPaidAmount > 0),
          temporalChanged: temporalActuallyChanged,
          courtChanged: courtActuallyChanged,
          statusChanged: statusActuallyChanged,
          cancelledTransition,
          ownerChanged: ownerActuallyChanged,
          participantsChanged,
          opExisted: opSnap.exists(),
          opPatchForCache,
          bookingCachePatch,
          nextUserId: nextOwnerId,
          nextUserPhone: nextOwnerPhone,
        };

        if (!opSnap.exists() && !isCancelled && (nextPrice > 0 || nextTotalPaid > 0)) {
          transaction.set(opRef, {
            id: `${strBookingId}-booking`,
            complexId: targetComplexId,
            ticketCode,
            operationType: 'court_booking',
            bookingId: strBookingId,
            responsibleType: bookingClientId ? 'user' : 'anonymous',
            userId: bookingClientId,
            clientId: bookingClientId,
            userName: resolvedClientName,
            clientName: resolvedClientName,
            userPhone: resolvedClientPhone,
            clientPhone: resolvedClientPhone,
            contractualAmount: nextPrice,
            totalCollected: nextTotalPaid,
            totalRefunded: 0,
            netCollected: opBalances.netCollected,
            retainedAmount: 0,
            amountPending: opBalances.amountPending,
            paymentStatus: opBalances.paymentStatus,
            currentAccountAssigned: false,
            currentAccountDebtAmount: 0,
            ...(builtDeltaMov ? { idempotencyKey: movementIdemKey, idempotencyKeys: [movementIdemKey] } : {}),
            notes: patch.notes || curr.notes || `Reserva ${patch.courtName || curr.courtName || 'Cancha'} ${effectiveNotesDate} ${effectiveNotesStart}`,
            createdAt: serverTimestamp(),
            updatedAt: serverTimestamp(),
            createdBy: auth.currentUser?.uid || curr.ownerId || 'pos_operator'
          });
        }

        if (builtDeltaMov && deltaPaidAmount > 0) {
          const movRef = doc(db, FINANCIAL_MOVEMENTS_COLLECTION, builtDeltaMov.movId);
          transaction.set(movRef, builtDeltaMov.movDocData);

          const targetIdemRef = idemRef || doc(db, IDEMPOTENCY_COLLECTION, movementIdemKey);
          transaction.set(targetIdemRef, {
            idempotencyKey: movementIdemKey,
            complexId: targetComplexId,
            operationId: `${strBookingId}-booking`,
            bookingId: strBookingId,
            amount: builtDeltaMov.totalAmount,
            paymentMethod: builtDeltaMov.paymentMethod,
            flow: 'income',
            status: 'completed',
            movementId: builtDeltaMov.movId,
            createdAt: serverTimestamp(),
            completedAt: serverTimestamp()
          });
        }

        if (userRef && userSnap && userSnap.exists()) {
          const uData = userSnap.data();
          const uOrigin = uData?.complexId;
          const isOwnOrigin = !uOrigin || isSameComplex(uOrigin, targetComplexId);
          const userPatch: Record<string, any> = !isCancelled
            ? (buildUserReactivationPatch(uData, targetComplexId) || {})
            : {};

          if (clearedDebt > 0 && isOwnOrigin) {
            const currentUserDebt = Math.max(0, Number(uData?.debt || 0));
            userPatch.debt = Math.max(0, currentUserDebt - clearedDebt);
            userPatch.updatedAt = serverTimestamp();
          }

          if (Object.keys(userPatch).length > 0) {
            transaction.update(userRef, userPatch);
          }
        }
      });
      break;
    } catch (err) {
      if (err instanceof LegacyBookingSeedRequiredError && !didFetchSeed) {
        const targetComplexId = String(patch.complexId || '').trim();
        let resolvedCompId = targetComplexId;
        if (!resolvedCompId) {
          const fallbackSnap = await getDoc(docRef).catch(() => null);
          const fData = fallbackSnap && fallbackSnap.exists() ? fallbackSnap.data() : null;
          resolvedCompId = String(fData?.complexId || '').trim();
        }
        if (resolvedCompId) {
          legacySeedBookings = await fetchBoundedLegacyBookingsForDates(
            resolvedCompId,
            err.seedDates,
            err.compatibilityDate
          );
          didFetchSeed = true;
          continue;
        }
      }
      throw err;
    }
  }

  const affectedComplexId = String(resolvedBookingComplexId || patch.complexId || '').trim();
  if (affectedComplexId) {
    const validInvalidationDates = invalidationDates.filter((d) => isValidIsoDate(d)).sort();
    const updatedRange =
      validInvalidationDates.length > 0
        ? {
            startDate: validInvalidationDates[0],
            endDate: validInvalidationDates[validInvalidationDates.length - 1],
          }
        : undefined;
    const hasScheduleOrStatusOrCancelDiff =
      txMeta.temporalChanged ||
      txMeta.courtChanged ||
      txMeta.statusChanged ||
      txMeta.cancelledTransition;
    const mutationKind = txMeta.cancelledTransition
      ? 'cancelled'
      : txMeta.hasFinancialImpact
        ? 'updated_payment'
        : txMeta.temporalChanged || txMeta.courtChanged
          ? 'updated_schedule'
          : txMeta.statusChanged
            ? 'updated_status'
            : txMeta.ownerChanged
              ? 'updated_owner'
              : txMeta.participantsChanged
                ? 'updated_participants'
                : 'updated_irrelevant';

    const cachePatchPayload: Record<string, any> = txMeta.bookingCachePatch
      ? { ...txMeta.bookingCachePatch }
      : { ...patch, updatedAt: new Date().toISOString() };
    delete cachePatchPayload.payments;
    delete cachePatchPayload.deltaPaid;
    delete cachePatchPayload.deltaPayments;

    patchBookingsInCache(affectedComplexId, [{ id: strBookingId, patch: cachePatchPayload }]);
    if (txMeta.opExisted && txMeta.opPatchForCache) {
      patchFinanceEntityInCache(
        affectedComplexId,
        'operations',
        `${strBookingId}-booking`,
        txMeta.opPatchForCache
      );
    }

    invalidateBookingsCache(affectedComplexId, {
      ...(updatedRange ? { range: updatedRange } : {}),
      bookingIds: [strBookingId],
      createdSource: resolvedBookingCreatedSource,
      reason: txMeta.cancelledTransition
        ? 'booking_cancelled'
        : txMeta.statusChanged
          ? 'booking_status_updated'
          : 'booking_updated',
      preserveEntityStore: true,
      preserveFullComplex: true,
      preservePageListOnUpdate: !hasScheduleOrStatusOrCancelDiff,
      preserveAgendaSections: !hasScheduleOrStatusOrCancelDiff,
      preserveRangeEntries: !txMeta.temporalChanged && !txMeta.cancelledTransition,
      mutationKind,
      affectsFinance: txMeta.hasFinancialImpact,
      affectsSchedule: txMeta.temporalChanged || txMeta.courtChanged,
      affectsStatus: txMeta.statusChanged || txMeta.cancelledTransition,
      affectsMembership: txMeta.temporalChanged || txMeta.cancelledTransition,
    });

    if (txMeta.hasFinancialImpact) {
      const nowMs = Date.now();
      const touchedUsers = [txMeta.nextUserId || patch.userId || previousUserIdForSync]
        .filter((u): u is string => Boolean(u && String(u) !== '0' && !String(u).startsWith('derived_')));
      invalidateFinanceCache(affectedComplexId, {
        collections: txMeta.hasDeltaPayment ? ['operations', 'financial_movements'] : ['operations'],
        operationIds: [`${strBookingId}-booking`],
        bookingIds: [strBookingId],
        timeWindowMs: { startMs: nowMs, endMs: nowMs },
        affectsPending: true,
        userIds: touchedUsers,
        reason: txMeta.cancelledTransition ? 'booking_cancelled' : 'booking_updated',
      });
    }
  }

  // Lifecycle metrics synchronization: omitir cuando solo cambian notas, cancha, participantes o cobros sin alterar titular/estado/horario
  const shouldSyncUserMetrics =
    txMeta.ownerChanged ||
    txMeta.statusChanged ||
    txMeta.cancelledTransition ||
    txMeta.temporalChanged;
  if (shouldSyncUserMetrics) {
    const finalUserId = txMeta.nextUserId || patch.userId;
    const finalPhone = txMeta.nextUserPhone || patch.userPhone || patch.clientPhone;
    if ((finalUserId && finalUserId !== '0') || finalPhone) {
      syncUserMetricsWithBookings(finalUserId || '', finalPhone, resolvedBookingComplexId || patch.complexId);
    }
    if (
      previousUserIdForSync &&
      previousUserIdForSync !== '0' &&
      previousUserIdForSync !== String(finalUserId || '')
    ) {
      syncUserMetricsWithBookings(previousUserIdForSync, previousUserPhoneForSync, resolvedBookingComplexId || patch.complexId);
    }
  }
}

/**
 * Elimina DEFINITIVAMENTE una reserva y TODOS sus datos asociados exclusivamente a ella:
 * - Documento de la reserva en 'bookings'
 * - Liberación del bloqueo de horario multi-día en 'booking_locks'
 * - Operaciones comerciales generadas exclusivamente por ella en 'operations'
 * - Movimientos financieros generados exclusivamente por ella en 'financial_movements'
 * - Transacciones históricas vinculadas en 'transactions'
 * - Claves de idempotencia vinculadas (verificando existencia previa antes de borrar)
 * - Usuarios creados exclusivamente para esta reserva (si no tienen otras reservas ni operaciones)
 */
export async function permanentlyDeleteBookingInFirestore(bookingId: string | number): Promise<{ success: boolean; deletedUserId?: string | null }> {
  const strId = String(bookingId);
  const docRef = doc(db, BOOKINGS_COLLECTION, strId);

  // 1. Obtener datos de la reserva antes de eliminar (1 lectura autoritativa de seguridad)
  const bookingSnap = await getDoc(docRef);
  if (!bookingSnap.exists()) {
    return { success: true };
  }

  const bData = bookingSnap.data();
  if (bData?.createdSource === 'jogo') {
    throw new Error('Las reservas generadas por Jogo no pueden cancelarse ni eliminarse desde el complejo.');
  }
  const deletedCreatedSource: 'jogo' | 'complejo' =
    bData?.createdSource === 'jogo' ? 'jogo' : 'complejo';
  const deletedBookingDate = extractCanonicalBookingDate(bData);
  const deletedInvalidationRange =
    deletedBookingDate && isValidIsoDate(deletedBookingDate)
      ? { startDate: deletedBookingDate, endDate: deletedBookingDate }
      : undefined;
  const userId = bData.userId || bData.host_id || null;
  const targetComplexId = String(bData.complexId || '').trim();
  const complexCandidates = targetComplexId ? [targetComplexId] : [];
  const courtId = String(bData.courtId || bData.court_id || 'c_1');

  // 2. Liberar todos los bloqueos multi-día y de canchas solapadas en booking_locks
  if (targetComplexId) {
    const compData = await loadComplexDataForBookingOps(targetComplexId);
    const schedule = normalizeComplexSchedule(compData);
    const affectedCourts = getOverlappingCourtIdsFromList(compData, courtId);
    const calendarDates = resolveLockCalendarDatesForBooking(bData, schedule);
    const descriptors = buildLockDescriptors(targetComplexId, affectedCourts, calendarDates);
    const lockRefs = descriptors.map((d) =>
      doc(db, BOOKING_LOCKS_COLLECTION, d.lockKey)
    );

    await Promise.all(
      lockRefs.map(async (lockRef) => {
        try {
          await updateDoc(lockRef, {
            [`bookings.${strId}`]: deleteField(),
            updatedAt: serverTimestamp()
          });
        } catch (lockErr: any) {
          if (lockErr?.code === 'not-found') return;
          if (lockErr?.code === 'permission-denied' || lockErr?.code === 'unavailable') {
            throw lockErr;
          }
          const lSnap = await getDoc(lockRef);
          if (lSnap && lSnap.exists()) {
            const bMap = { ...(lSnap.data().bookings || {}) };
            if (bMap[strId]) {
              delete bMap[strId];
              await setDoc(lockRef, {
                bookings: bMap,
                updatedAt: serverTimestamp()
              }, { merge: true });
            }
          }
        }
      })
    );
  }

  // 3. Recolectar documentos existentes priorizando caché en memoria (0 lecturas) y queries acotadas
  const directOpId = `${strId}-booking`;
  const directOpRef = doc(db, OPERATIONS_COLLECTION, directOpId);
  let debtToRevert = 0;

  const trackedIdemKeys = new Set<string>([`booking_dep_${strId}`]);
  if (bData.idempotencyKey) trackedIdemKeys.add(String(bData.idempotencyKey));
  if (Array.isArray(bData.idempotencyKeys)) {
    bData.idempotencyKeys.forEach((k: any) => k && trackedIdemKeys.add(String(k)));
  }

  const deletedOpIds = new Set<string>([directOpId]);
  const deletedMovIds = new Set<string>();
  const deletedTxIds = new Set<string>();
  const dependencyDeleteRefs: Array<{ ref: any; kind: 'op' | 'mov' | 'tx' | 'idem'; id: string }> = [];
  const queuedDeletePaths = new Set<string>();
  const queueDeleteRef = (ref: any, kind: 'op' | 'mov' | 'tx' | 'idem', id: string) => {
    const key = ref?.path || `${kind}/${id}`;
    if (queuedDeletePaths.has(key)) return;
    queuedDeletePaths.add(key);
    dependencyDeleteRefs.push({ ref, kind, id });
  };

  const cachedOps = sharedSubscribeOperations.getCached(targetComplexId);

  if (cachedOps) {
    const matchingOps = cachedOps.filter(
      op => op.id === directOpId || op.bookingId === strId
    );
    matchingOps.forEach(opD => {
      deletedOpIds.add(opD.id);
      debtToRevert += Number(opD.currentAccountDebtAmount || 0);
      if (opD.idempotencyKey) trackedIdemKeys.add(String(opD.idempotencyKey));
      if (Array.isArray((opD as any).idempotencyKeys)) {
        (opD as any).idempotencyKeys.forEach((k: any) => k && trackedIdemKeys.add(String(k)));
      }
      queueDeleteRef(doc(db, OPERATIONS_COLLECTION, opD.id), 'op', opD.id);
    });
  } else {
    const directOpSnap = await getDoc(directOpRef);
    if (directOpSnap.exists()) {
      const opD = directOpSnap.data();
      debtToRevert += Number(opD.currentAccountDebtAmount || 0);
      if (opD.idempotencyKey) trackedIdemKeys.add(String(opD.idempotencyKey));
      if (Array.isArray(opD.idempotencyKeys)) {
        opD.idempotencyKeys.forEach((k: any) => k && trackedIdemKeys.add(String(k)));
      }
      queueDeleteRef(directOpRef, 'op', directOpId);
    }

    const runOpsQuery = async (cid: string) => {
      return await getDocs(
        query(
          collection(db, OPERATIONS_COLLECTION),
          where('complexId', '==', cid),
          where('bookingId', '==', strId)
        )
      );
    };

    try {
      const opSnaps = await Promise.all(complexCandidates.map(cid => runOpsQuery(cid)));
      opSnaps.forEach(snap => {
        snap.forEach(opDoc => {
          const opD = opDoc.data();
          if (opD.bookingId === strId && !deletedOpIds.has(opDoc.id)) {
            deletedOpIds.add(opDoc.id);
            debtToRevert += Number(opD.currentAccountDebtAmount || 0);
            if (opD.idempotencyKey) trackedIdemKeys.add(String(opD.idempotencyKey));
            if (Array.isArray(opD.idempotencyKeys)) {
              opD.idempotencyKeys.forEach((k: any) => k && trackedIdemKeys.add(String(k)));
            }
            queueDeleteRef(opDoc.ref, 'op', opDoc.id);
          }
        });
      });
    } catch (err: any) {
      if (err?.code === 'failed-precondition') {
        throw new Error('La consulta acotada de operaciones por reserva requiere índice en Firestore; se abortó para evitar escaneo completo.');
      }
      throw err;
    }
  }

  // 4. Movimientos financieros: caché compartida primero (0 lecturas), luego queries acotadas por bookingId/operationId (sin escaneo completo)
  const cachedMovs = sharedSubscribeFinancialMovements.getCached(targetComplexId);
  if (cachedMovs) {
    cachedMovs.forEach(mD => {
      if (mD.bookingId === strId || (mD.operationId && deletedOpIds.has(String(mD.operationId)))) {
        deletedMovIds.add(String(mD.id));
        if (mD.idempotencyKey) trackedIdemKeys.add(String(mD.idempotencyKey));
        queueDeleteRef(doc(db, FINANCIAL_MOVEMENTS_COLLECTION, mD.id), 'mov', String(mD.id));
      }
    });
  } else {
    const runMovsQuery = async (cid: string) => {
      const [byBooking, ...byOps] = await Promise.all([
        getDocs(
          query(
            collection(db, FINANCIAL_MOVEMENTS_COLLECTION),
            where('complexId', '==', cid),
            where('bookingId', '==', strId)
          )
        ),
        ...Array.from(deletedOpIds).map(opKey =>
          getDocs(
            query(
              collection(db, FINANCIAL_MOVEMENTS_COLLECTION),
              where('complexId', '==', cid),
              where('operationId', '==', opKey)
            )
          )
        )
      ]);
      return [byBooking, ...byOps];
    };

    try {
      const movSnapGroups = await Promise.all(complexCandidates.map(cid => runMovsQuery(cid)));
      movSnapGroups.flat().forEach(snap => {
        snap.forEach(mDoc => {
          const mD = mDoc.data();
          if (
            !deletedMovIds.has(mDoc.id) &&
            (mD.bookingId === strId || (mD.operationId && deletedOpIds.has(String(mD.operationId))))
          ) {
            deletedMovIds.add(mDoc.id);
            if (mD.idempotencyKey) trackedIdemKeys.add(String(mD.idempotencyKey));
            queueDeleteRef(mDoc.ref, 'mov', mDoc.id);
          }
        });
      });
    } catch (err: any) {
      if (err?.code === 'failed-precondition') {
        throw new Error('La consulta acotada de movimientos financieros por reserva requiere índice en Firestore; se abortó para evitar escaneo completo.');
      }
      throw err;
    }
  }

  // 5. Transacciones históricas vinculadas: caché compartida primero (0 lecturas), luego queries acotadas (sin escaneo completo)
  const cachedTxs = sharedSubscribeTransactions.getCached(targetComplexId);
  if (cachedTxs) {
    cachedTxs.forEach(tD => {
      if (tD.bookingId === strId || (tD.operationId && deletedOpIds.has(String(tD.operationId)))) {
        deletedTxIds.add(String(tD.id));
        queueDeleteRef(doc(db, TRANSACTIONS_COLLECTION, tD.id), 'tx', String(tD.id));
      }
    });
  } else {
    const runTxQuery = async (cid: string) => {
      const [byBooking, ...byOps] = await Promise.all([
        getDocs(
          query(
            collection(db, TRANSACTIONS_COLLECTION),
            where('complexId', '==', cid),
            where('bookingId', '==', strId)
          )
        ),
        ...Array.from(deletedOpIds).map(opKey =>
          getDocs(
            query(
              collection(db, TRANSACTIONS_COLLECTION),
              where('complexId', '==', cid),
              where('operationId', '==', opKey)
            )
          )
        )
      ]);
      return [byBooking, ...byOps];
    };

    try {
      const txSnapGroups = await Promise.all(complexCandidates.map(cid => runTxQuery(cid)));
      txSnapGroups.flat().forEach(snap => {
        snap.forEach(tDoc => {
          const tD = tDoc.data();
          if (!deletedTxIds.has(tDoc.id) && (tD.bookingId === strId || (tD.operationId && deletedOpIds.has(String(tD.operationId))))) {
            deletedTxIds.add(tDoc.id);
            queueDeleteRef(tDoc.ref, 'tx', tDoc.id);
          }
        });
      });
    } catch (err: any) {
      if (err?.code === 'failed-precondition') {
        throw new Error('La consulta acotada de transacciones legacy por reserva requiere índice en Firestore; se abortó para evitar escaneo completo.');
      }
      throw err;
    }
  }

  // 5.1 Limpiar claves de idempotencia rastreadas por doc() directo (compatible con firestore.rules)
  const idemRefs = Array.from(trackedIdemKeys).filter(Boolean).map(k => doc(db, IDEMPOTENCY_COLLECTION, k));
  const idemSnaps = await Promise.all(
    idemRefs.map(async (ref) => {
      try {
        return await getDoc(ref);
      } catch (idemErr: any) {
        if (idemErr?.code === 'permission-denied' || idemErr?.code === 'not-found') {
          return null;
        }
        throw idemErr;
      }
    })
  );
  idemSnaps.forEach(snap => {
    if (snap && snap.exists()) {
      queueDeleteRef(snap.ref, 'idem', snap.id);
    }
  });

  // 6. Leer documento del usuario ANTES del commit para incluir reversión de deuda en el lote atómico
  let cachedUserData: any = null;
  let userExists = false;
  let userDebtUpdateRef: any = null;
  let userDebtNextValue: number | null = null;

  if (userId && String(userId) !== '0') {
    const strUserId = String(userId);
    const userDocRef = doc(db, USERS_COLLECTION, strUserId);
    const rawUserInMemory = debtToRevert > 0 ? undefined : rawClientsByComplexMap.get(targetComplexId)?.get(strUserId);

    if (rawUserInMemory) {
      cachedUserData = rawUserInMemory;
      userExists = true;
    } else {
      const userSnap = await getDoc(userDocRef);
      if (userSnap.exists()) {
        cachedUserData = userSnap.data();
        userExists = true;
      }
    }

    if (debtToRevert > 0 && userExists && cachedUserData) {
      const uOrigin = cachedUserData?.complexId;
      if (!uOrigin || isSameComplex(uOrigin, targetComplexId)) {
        const currentDebt = Math.max(0, Number(cachedUserData?.debt || 0));
        const nextDebt = Math.max(0, currentDebt - debtToRevert);
        cachedUserData = { ...cachedUserData, debt: nextDebt };
        userDebtUpdateRef = userDocRef;
        userDebtNextValue = nextDebt;
      }
    }
  }

  // 6.1 Ejecutar eliminación atómica en bloques seguros (<= 450 ops por batch); docRef + deuda siempre van en el ÚLTIMO bloque
  const finalSlotReservedCount = userDebtUpdateRef ? 2 : 1;
  const maxDepsInFinalBatch = 450 - finalSlotReservedCount;

  if (dependencyDeleteRefs.length <= maxDepsInFinalBatch) {
    const batch = writeBatch(db);
    dependencyDeleteRefs.forEach((item) => batch.delete(item.ref));
    if (userDebtUpdateRef && userDebtNextValue !== null) {
      batch.update(userDebtUpdateRef, {
        debt: userDebtNextValue,
        updatedAt: serverTimestamp(),
      });
    }
    batch.delete(docRef);
    await batch.commit();
  } else {
    const headCount = dependencyDeleteRefs.length - maxDepsInFinalBatch;
    for (let i = 0; i < headCount; i += 450) {
      const chunkBatch = writeBatch(db);
      const slice = dependencyDeleteRefs.slice(i, Math.min(i + 450, headCount));
      slice.forEach((item) => chunkBatch.delete(item.ref));
      await chunkBatch.commit();
    }
    const tailBatch = writeBatch(db);
    dependencyDeleteRefs.slice(headCount).forEach((item) => tailBatch.delete(item.ref));
    if (userDebtUpdateRef && userDebtNextValue !== null) {
      tailBatch.update(userDebtUpdateRef, {
        debt: userDebtNextValue,
        updatedAt: serverTimestamp(),
      });
    }
    tailBatch.delete(docRef);
    await tailBatch.commit();
  }

  // 7. Evaluar el usuario / cliente asociado: ocultar SOLO si fue placeholder creado exclusivamente para esta reserva
  let deletedUserId: string | null = null;
  if (userId && String(userId) !== '0') {
    const strUserId = String(userId);
    const userDocRef = doc(db, USERS_COLLECTION, strUserId);
    try {
      const isCurrentAuthUser = auth.currentUser?.uid === strUserId;
      const uData = cachedUserData;
      const isActivatedOrAdmin = uData && (
        uData.category === 'admin' ||
        uData.isActivated === true ||
        uData.isOwner === true
      );
      const isPermanentOrForeignUser = uData && (
        (uData.complexId && !isSameComplex(uData.complexId, targetComplexId)) ||
        (Array.isArray(uData.associatedComplexIds) && uData.associatedComplexIds.length > 1) ||
        Boolean(uData.canonicalId || uData.canonicalUserId || uData.personId) ||
        (uData.phone && uData.name && !isGenericPlaceholderName(uData.name))
      );

      // Si es usuario real/permanente, evitar por completo escanear reservas/operaciones del complejo
      if (!userExists || isCurrentAuthUser || isActivatedOrAdmin || isPermanentOrForeignUser) {
        if (userExists) {
          await syncUserMetricsWithBookings(strUserId, uData?.phone, targetComplexId, uData);
        }
        if (targetComplexId) {
          deleteBookingFromCache(targetComplexId, strId, {
            knownDate: deletedBookingDate ?? undefined,
            reason: 'booking_deleted',
          });
          deletedOpIds.forEach((id) =>
            deleteFinanceEntityFromCache(targetComplexId, 'operations', id, 'booking_deleted')
          );
          deletedMovIds.forEach((id) =>
            deleteFinanceEntityFromCache(targetComplexId, 'financial_movements', id, 'booking_deleted')
          );
          deletedTxIds.forEach((id) =>
            deleteFinanceEntityFromCache(targetComplexId, 'transactions', id, 'booking_deleted')
          );
          const hadFinancialImpact =
            deletedMovIds.size > 0 ||
            deletedTxIds.size > 0 ||
            debtToRevert > 0 ||
            dependencyDeleteRefs.some((d) => d.kind === 'op' || d.kind === 'mov' || d.kind === 'tx') ||
            Number(bData.price ?? bData.price_total ?? 0) > 0 ||
            Number(bData.deposit ?? bData.amount_paid ?? 0) > 0;
          invalidateBookingsCache(targetComplexId, {
            ...(deletedInvalidationRange ? { range: deletedInvalidationRange } : {}),
            bookingIds: [strId],
            createdSource: deletedCreatedSource,
            reason: 'booking_deleted',
            preserveEntityStore: true,
            preserveFullComplex: true,
            mutationKind: 'deleted',
            affectsFinance: hadFinancialImpact,
            affectsSchedule: true,
            affectsStatus: true,
            affectsMembership: true,
          });
          if (hadFinancialImpact) {
            invalidateFinanceCache(targetComplexId, {
              operationIds: Array.from(deletedOpIds),
              bookingIds: [strId],
              affectsPending: true,
              userIds: userId && String(userId) !== '0' ? [String(userId)] : [],
              reason: 'booking_deleted',
            });
          }
        }
        return { success: true, deletedUserId: null };
      }

      // Solo para posibles placeholders temporales: revisar caché compartida primero (0 lecturas)
      const cachedBookingsLookup = targetComplexId ? getCachedFullComplexBookings(targetComplexId) : undefined;
      let hasRemainingBooking = false;
      if (cachedBookingsLookup?.hit) {
        hasRemainingBooking = cachedBookingsLookup.rawDocs.some(
          d => String(d.id) !== strId && String((d as any).userId || (d as any).host_id || '') === strUserId
        );
      } else {
        const otherBookingsSnaps = await Promise.all(
          complexCandidates.map((cid) =>
            getDocs(
              query(
                collection(db, BOOKINGS_COLLECTION),
                where('complexId', '==', cid),
                where('userId', '==', strUserId),
                limit(2)
              )
            )
          )
        );
        hasRemainingBooking = otherBookingsSnaps
          .flatMap(s => s.docs)
          .some(d => d.id !== strId && String(d.data().userId || d.data().host_id || '') === strUserId);
      }

      let hasRemainingOp = false;
      if (!hasRemainingBooking) {
        const cachedOpsList = sharedSubscribeOperations.getCached(targetComplexId);
        if (cachedOpsList) {
          hasRemainingOp = cachedOpsList.some(
            d => d.bookingId !== strId && !deletedOpIds.has(d.id) && String(d.userId || (d as any).clientId || '') === strUserId
          );
        } else {
          const otherOpsSnaps = await Promise.all(
            complexCandidates.map(async (cid) => {
              try {
                return await getDocs(
                  query(collection(db, OPERATIONS_COLLECTION), where('complexId', '==', cid), where('userId', '==', strUserId), limit(5))
                );
              } catch {
                // Evitar escaneo completo ante fallo de índice/consulta
                return { docs: [] as Array<{ id: string; data: () => Record<string, any> }> };
              }
            })
          );
          hasRemainingOp = otherOpsSnaps
            .flatMap(s => s.docs)
            .some(d => d.data().bookingId !== strId && !deletedOpIds.has(d.id) && String(d.data().userId || d.data().clientId || '') === strUserId);
        }
      }

      if (!hasRemainingBooking && !hasRemainingOp) {
        const aliases = getComplexAliasIds(targetComplexId);
        await updateDoc(userDocRef, {
          hiddenForComplexIds: arrayUnion(...aliases),
          associatedComplexIds: arrayRemove(...aliases),
          updatedAt: new Date().toISOString()
        });
        deletedUserId = strUserId;
      } else {
        await syncUserMetricsWithBookings(strUserId, uData?.phone, targetComplexId, uData);
      }
    } catch (err) {
      console.warn('[Firestore] Error checking/cleaning associated user:', err);
      await syncUserMetricsWithBookings(strUserId, cachedUserData?.phone, targetComplexId, cachedUserData);
    }
  }

  if (targetComplexId) {
    deleteBookingFromCache(targetComplexId, strId, {
      knownDate: deletedBookingDate ?? undefined,
      reason: 'booking_deleted',
    });
    deletedOpIds.forEach((id) =>
      deleteFinanceEntityFromCache(targetComplexId, 'operations', id, 'booking_deleted')
    );
    deletedMovIds.forEach((id) =>
      deleteFinanceEntityFromCache(targetComplexId, 'financial_movements', id, 'booking_deleted')
    );
    deletedTxIds.forEach((id) =>
      deleteFinanceEntityFromCache(targetComplexId, 'transactions', id, 'booking_deleted')
    );
    const hadFinancialImpact =
      deletedMovIds.size > 0 ||
      deletedTxIds.size > 0 ||
      debtToRevert > 0 ||
      dependencyDeleteRefs.some((d) => d.kind === 'op' || d.kind === 'mov' || d.kind === 'tx') ||
      Number(bData.price ?? bData.price_total ?? 0) > 0 ||
      Number(bData.deposit ?? bData.amount_paid ?? 0) > 0;
    invalidateBookingsCache(targetComplexId, {
      ...(deletedInvalidationRange ? { range: deletedInvalidationRange } : {}),
      bookingIds: [strId],
      createdSource: deletedCreatedSource,
      reason: 'booking_deleted',
      preserveEntityStore: true,
      preserveFullComplex: true,
      mutationKind: 'deleted',
      affectsFinance: hadFinancialImpact,
      affectsSchedule: true,
      affectsStatus: true,
      affectsMembership: true,
    });
    if (hadFinancialImpact) {
      invalidateFinanceCache(targetComplexId, {
        operationIds: Array.from(deletedOpIds),
        bookingIds: [strId],
        affectsPending: true,
        userIds: userId && String(userId) !== '0' ? [String(userId)] : [],
        reason: 'booking_deleted',
      });
    }
  }

  return { success: true, deletedUserId };
}

/**
 * Elimina una reserva de la colección canónica 'bookings' y limpia todas sus dependencias.
 */
export async function deleteBookingInFirestore(bookingId: string | number): Promise<void> {
  await permanentlyDeleteBookingInFirestore(bookingId);
}

// =========================================================================
// 2.2.1. Colección Canónica: support_tickets
// =========================================================================

/**
 * Crea un ticket de soporte en la colección canónica /support_tickets
 */
export async function createSupportTicketInFirestore(data: {
  complexId?: string;
  complexName?: string;
  type: string;
  priority: string;
  module: string;
  title: string;
  description: string;
  admin_name: string;
  admin_phone?: string;
  admin_email?: string;
  system_info?: string;
  channel?: string;
}): Promise<SupportTicket> {
  const colRef = collection(db, SUPPORT_TICKETS_COLLECTION);
  const ticketRef = doc(colRef);
  
  const prefix = data.type === 'bug' ? 'BUG' : data.type === 'feature' ? 'MEJ' : data.type === 'urgent' ? 'URG' : 'SUP';
  const randomDigits = Math.floor(100000 + Math.random() * 900000);
  const ticketCode = `#${prefix}-${randomDigits}`;
  const nowIso = new Date().toISOString();

  const ticketData: any = {
    id: ticketRef.id,
    ticket_code: ticketCode,
    complexId: data.complexId || '',
    complexName: data.complexName || 'Complejo Deportivo',
    type: data.type || 'bug',
    priority: data.priority || 'medium',
    module: data.module || 'General',
    title: (data.title || '').trim(),
    description: (data.description || '').trim(),
    admin_name: data.admin_name || 'Administrador',
    admin_phone: data.admin_phone || '',
    admin_email: data.admin_email || '',
    createdByUid: auth.currentUser?.uid || null,
    system_info: data.system_info || '',
    status: 'pending',
    channel: data.channel || 'system',
    created_at: nowIso,
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp()
  };

  await setDoc(ticketRef, ticketData);
  console.log('[Firestore] Ticket de soporte creado en support_tickets/', ticketRef.id);
  
  return {
    id: Date.now(),
    ...ticketData
  };
}

/**
 * Escucha los tickets de soporte del complejo activo en tiempo real
 */
export function subscribeToSupportTickets(
  complexId: string,
  cb: (tickets: SupportTicket[]) => void
): () => void {
  const targetId = String(complexId || '').trim();
  if (!targetId) {
    cb([]);
    return () => {};
  }
  const colRef = collection(db, SUPPORT_TICKETS_COLLECTION);
  
  const q = query(colRef, where('complexId', '==', targetId));
  
  return onSnapshot(q, (snap) => {
    const list: SupportTicket[] = [];
    snap.forEach((d) => {
      const data = d.data();
      list.push({
        id: data.id || d.id,
        ticket_code: data.ticket_code || `#SUP-${d.id.slice(0, 6)}`,
        type: data.type || 'inquiry',
        priority: data.priority || 'medium',
        module: data.module || 'General',
        title: data.title || '',
        description: data.description || '',
        admin_name: data.admin_name || 'Administrador',
        admin_phone: data.admin_phone || '',
        admin_email: data.admin_email || '',
        system_info: typeof data.system_info === 'object' ? JSON.stringify(data.system_info) : (data.system_info || ''),
        status: data.status || 'pending',
        channel: data.channel || 'system',
        created_at: data.created_at || (data.createdAt?.toDate ? data.createdAt.toDate().toISOString() : new Date().toISOString())
      });
    });

    list.sort((a, b) => getSortTimeMsForComplex(b, targetId) - getSortTimeMsForComplex(a, targetId));
    cb(list);
  }, (err) => {
    console.warn('[Firestore] Error escuchando support_tickets:', err);
    cb([]);
  });
}

/**
 * Actualiza el estado de un ticket de soporte
 */
export async function updateSupportTicketStatusInFirestore(ticketId: string, status: string): Promise<void> {
  const ticketRef = doc(db, SUPPORT_TICKETS_COLLECTION, String(ticketId));
  await updateDoc(ticketRef, {
    status,
    updatedAt: serverTimestamp()
  });
}

// =========================================================================
// 2.3. Colección Canónica: users (Clientes y jugadores del complejo)
// =========================================================================

// Caché en memoria de fichas crudas de /users (incluyendo ocultas) por complejo para evitar lecturas extra
const rawClientsByComplexMap = new Map<string, Map<string, User>>();

export function getHiddenClientsForComplex(complexId?: string | null): User[] {
  const targetId = String(complexId || '').trim();
  if (!targetId) return [];
  const rawMap = rawClientsByComplexMap.get(targetId);
  if (!rawMap) return [];
  const hidden: User[] = [];
  rawMap.forEach((user) => {
    if (isUserHiddenForComplex(user, targetId)) {
      hidden.push(user);
    }
  });
  return hidden;
}

export function findHiddenOrExistingClientInCache(
  complexId: string | undefined | null,
  criteria: {
    id?: string | number | null;
    phone?: string | null;
    canonicalId?: string | null;
  }
): User | null {
  const targetId = String(complexId || '').trim();
  if (!targetId) return null;
  const rawMap = rawClientsByComplexMap.get(targetId);
  if (!rawMap || rawMap.size === 0) return null;

  const rawId = criteria.id !== undefined && criteria.id !== null ? String(criteria.id).trim() : '';
  const validId = rawId && rawId !== '0' && !rawId.startsWith('derived_') ? rawId : '';
  const validCanon = criteria.canonicalId ? String(criteria.canonicalId).trim() : '';
  const normPhone = normalizePhoneNumber(criteria.phone);

  if (validId && rawMap.has(validId)) {
    return rawMap.get(validId)!;
  }

  for (const u of rawMap.values()) {
    const uCanon = u.canonicalId || u.canonicalUserId || (u as any).personId || (u as any).erpUserId;
    if (validCanon && (String(uCanon || '').trim() === validCanon || String(u.id).trim() === validCanon)) {
      return u;
    }
    if (normPhone && normalizePhoneNumber(u.phone) === normPhone) {
      return u;
    }
  }
  return null;
}

function buildUserReactivationPatch(uData: Record<string, any> | undefined, targetComplexId: string): Record<string, any> | null {
  if (!uData || !targetComplexId) return null;
  const aliases = getComplexAliasIds(targetComplexId);
  const hiddenArr = Array.isArray(uData.hiddenForComplexIds) ? uData.hiddenForComplexIds.map(String) : [];
  const legacyDeletedArr = Array.isArray(uData.deletedByComplexIds) ? uData.deletedByComplexIds.map(String) : [];
  const assocArr = Array.isArray(uData.associatedComplexIds) ? uData.associatedComplexIds.map(String) : [];

  const isHiddenHere = aliases.some(a => hiddenArr.includes(a) || legacyDeletedArr.includes(a));
  const isAssociatedHere = assocArr.includes(targetComplexId);
  const uOrigin = uData.complexId;
  const isOwnOrigin = !uOrigin || isSameComplex(uOrigin, targetComplexId);
  const needsStatusReactivate = isOwnOrigin && uData.status === 'inactivo';

  if (!isHiddenHere && isAssociatedHere && !needsStatusReactivate) {
    return null;
  }

  const patch: Record<string, any> = {
    associatedComplexIds: arrayUnion(targetComplexId),
    updatedAt: new Date().toISOString()
  };

  if (hiddenArr.length > 0) {
    patch.hiddenForComplexIds = arrayRemove(...aliases);
  }
  if (legacyDeletedArr.length > 0) {
    patch.deletedByComplexIds = arrayRemove(...aliases);
  }
  if (needsStatusReactivate) {
    patch.status = 'activo';
  }

  return patch;
}

/**
 * Escucha clientes en la colección canónica 'users' filtrando con exactamente 2 suscripciones canónicas:
 * complexId == targetId y associatedComplexIds array-contains targetId.
 */
const sharedSubscribeClients = createSharedSubscription<User[]>((targetId, emit) => {
  const subSessionGen = getSessionGeneration();
  let subDisposed = false;

  try {
    const colRef = collection(db, USERS_COLLECTION);
    const qOwn = query(colRef, where('complexId', '==', targetId));
    const qAssociated = query(colRef, where('associatedComplexIds', 'array-contains', targetId));

    const mapOwn = new Map<string, User>();
    const mapAssociated = new Map<string, User>();

    const emitMerged = () => {
      if (subDisposed || !isSessionGenerationCurrent(subSessionGen)) return;

      const rawAll = new Map<string, User>();
      mapOwn.forEach((user) => {
        if (user?.id) rawAll.set(String(user.id), user);
      });
      mapAssociated.forEach((user) => {
        if (user?.id) rawAll.set(String(user.id), user);
      });
      rawClientsByComplexMap.set(targetId, rawAll);

      const merged = new Map<string, User>();
      const aliases = getComplexAliasIds(targetId);

      rawAll.forEach((user) => {
        if (isUserHiddenForComplex(user, targetId)) {
          return;
        }
        const uOrigin = user.complexId;
        const assocList = Array.isArray(user.associatedComplexIds) ? user.associatedComplexIds.map(String) : [];
        const isAssociated = aliases.some(a => assocList.includes(a));
        const isOriginMatch = Boolean(uOrigin && isSameComplex(uOrigin, targetId));

        if (isOriginMatch || isAssociated) {
          merged.set(String(user.id), user);
        }
      });

      emit(Array.from(merged.values()));
    };

    const unsubOwn = onSnapshot(qOwn, (snap) => {
      if (subDisposed || !isSessionGenerationCurrent(subSessionGen)) return;
      mapOwn.clear();
      snap.forEach(d => mapOwn.set(d.id, { id: d.id, ...d.data() } as unknown as User));
      emitMerged();
    }, (err) => {
      console.warn('[Firestore] Escucha users (complexId):', err);
    });

    const unsubAssociated = onSnapshot(qAssociated, (snap) => {
      if (subDisposed || !isSessionGenerationCurrent(subSessionGen)) return;
      mapAssociated.clear();
      snap.forEach(d => mapAssociated.set(d.id, { id: d.id, ...d.data() } as unknown as User));
      emitMerged();
    }, () => {});

    return () => {
      subDisposed = true;
      unsubOwn();
      unsubAssociated();
    };
  } catch (e) {
    console.error('[Firestore] Error subscribing to clients:', e);
    if (!subDisposed && isSessionGenerationCurrent(subSessionGen)) {
      emit([]);
    }
    return () => {
      subDisposed = true;
    };
  }
});

export function subscribeToClients(
  complexId: string, 
  onUpdate: (users: User[]) => void
): () => void {
  const targetId = String(complexId || '').trim();
  if (!targetId) {
    onUpdate([]);
    return () => {};
  }
  return sharedSubscribeClients(targetId, onUpdate);
}

export interface ClientCascadeCheckParams {
  finalClientId: string;
  oldId?: string | number | null;
  oldPhone?: string | null;
  existingName?: string | null;
  existingPhone?: string | null;
  newName: string;
  newPhone: string;
  isNewOrUnmatched: boolean;
}

export function shouldRunClientCascade(params: ClientCascadeCheckParams): boolean {
  const oldPhoneClean = normalizePhoneNumber(params.oldPhone || params.existingPhone || '');
  const newPhoneClean = normalizePhoneNumber(params.newPhone || '');
  const oldIdStr = params.oldId !== undefined && params.oldId !== null ? String(params.oldId).trim() : '';
  const hasValidOldId = Boolean(oldIdStr && oldIdStr !== '0');
  const hasIdentityToMatch = Boolean(params.finalClientId || hasValidOldId || oldPhoneClean || newPhoneClean);
  if (!hasIdentityToMatch) return false;

  const hadPreviousReference = Boolean(
    (hasValidOldId && oldIdStr !== params.finalClientId) ||
    (params.oldPhone && normalizePhoneNumber(params.oldPhone) !== '' && normalizePhoneNumber(params.oldPhone) !== newPhoneClean)
  );

  if (params.isNewOrUnmatched && !hadPreviousReference) {
    return false;
  }

  const prevName = String(params.existingName || '').trim();
  const nextName = String(params.newName || '').trim();
  const nameChanged = prevName !== nextName;
  const phoneChanged =
    oldPhoneClean !== newPhoneClean ||
    String(params.existingPhone || '').trim() !== String(params.newPhone || '').trim();

  return hadPreviousReference || nameChanged || phoneChanged;
}

export function normalizeClientRegistrationInput(
  rawInput: Partial<User> & Record<string, any>
): Partial<User> & Record<string, any> {
  const trimmedName = String(rawInput?.name ?? '').trim();
  const trimmedPhone = String(rawInput?.phone ?? '').trim();
  const trimmedEmail = String(rawInput?.email ?? '').trim();
  const hasAddressField = rawInput?.address !== undefined;
  const hasCityField = rawInput?.city !== undefined;
  const trimmedAddress = String(rawInput?.address ?? '').trim();
  const trimmedCity = String(rawInput?.city ?? '').trim();
  const resolvedAddress = hasAddressField ? trimmedAddress : trimmedCity;
  const resolvedCity = hasCityField ? trimmedCity : trimmedAddress;

  const normalized: Partial<User> & Record<string, any> = {
    ...rawInput,
    name: trimmedName,
    phone: trimmedPhone,
    email: trimmedEmail,
    ...(hasAddressField || hasCityField
      ? {
          address: resolvedAddress,
          city: resolvedCity,
        }
      : {}),
    ...(rawInput?.birthDate !== undefined
      ? { birthDate: String(rawInput.birthDate ?? '').trim() }
      : {}),
    ...(rawInput?.gender !== undefined
      ? { gender: String(rawInput.gender ?? '').trim() }
      : {}),
    ...(rawInput?.acquisitionChannel !== undefined
      ? { acquisitionChannel: String(rawInput.acquisitionChannel ?? '').trim() || 'WhatsApp' }
      : {}),
    ...(rawInput?.category !== undefined
      ? { category: String(rawInput.category ?? '').trim() || 'jugador' }
      : {}),
    ...(rawInput?.preferredFoot !== undefined
      ? { preferredFoot: String(rawInput.preferredFoot ?? '').trim() }
      : {}),
    ...(rawInput?.notes !== undefined
      ? { notes: String(rawInput.notes ?? '').trim() }
      : {}),
  };

  return normalized;
}

export async function persistClientRegistration(
  complexId: string,
  clientInput: Partial<User> & Record<string, any>
): Promise<string> {
  const targetId = String(complexId || '').trim();
  if (!targetId) {
    throw new Error('No hay un complejo activo para registrar el usuario.');
  }

  const normalized = normalizeClientRegistrationInput(clientInput);
  if (!normalized.name || isGenericPlaceholderName(normalized.name)) {
    throw new Error('El nombre y apellido del cliente es obligatorio.');
  }
  if (!normalized.phone) {
    throw new Error('El teléfono del cliente es obligatorio.');
  }

  const createdId = await saveClientInFirestore(targetId, normalized);
  const cleanCreatedId = String(createdId || '').trim();
  if (
    !cleanCreatedId ||
    cleanCreatedId === '0' ||
    cleanCreatedId.startsWith('temp_') ||
    cleanCreatedId.startsWith('derived_')
  ) {
    throw new Error('No se pudo obtener un identificador válido para el usuario creado.');
  }
  return cleanCreatedId;
}

/**
 * Guarda o actualiza un cliente en la colección canónica 'users'
 */
export async function saveClientInFirestore(
  complexId: string, 
  client: Partial<User>
): Promise<string> {
  const targetId = String(complexId || '').trim();
  if (!targetId) {
    throw new Error('complexId requerido para guardar cliente.');
  }
  const aliases = getComplexAliasIds(targetId);
  const complexTz = await fetchComplexTimeZoneForSync(targetId);
  const nowParts = getComplexNowParts(complexTz);
  const dateStr = nowParts.ymd;
  const timeStr = nowParts.hhmm;

  // 1. Verificar si client.id apunta a un documento existente accesible por ESTE complejo (sin lecturas extra si está en caché)
  let existingData: any = null;
  let isOwnDocument = false;
  let isForeignSharedDoc = false;
  let resolvedDocId: string | null = null;

  const cachedByCriteria = findHiddenOrExistingClientInCache(targetId, {
    id: client.id,
    phone: client.phone,
    canonicalId: client.canonicalId || (client as any).canonicalUserId
  });

  if (cachedByCriteria && cachedByCriteria.id && !String(cachedByCriteria.id).startsWith('derived_')) {
    const docOrigin = cachedByCriteria.complexId;
    const assocArr = Array.isArray(cachedByCriteria.associatedComplexIds) ? cachedByCriteria.associatedComplexIds.map(String) : [];
    const hiddenArr = Array.isArray((cachedByCriteria as any).hiddenForComplexIds) ? (cachedByCriteria as any).hiddenForComplexIds.map(String) : [];
    const isOriginHere = !docOrigin || isSameComplex(docOrigin, targetId);
    const isLinkedHere = aliases.some(a => assocArr.includes(a) || hiddenArr.includes(a));

    if (isOriginHere || isLinkedHere) {
      isOwnDocument = true;
      isForeignSharedDoc = !isOriginHere;
      resolvedDocId = String(cachedByCriteria.id);
      existingData = cachedByCriteria;
    } else {
      existingData = cachedByCriteria;
    }
  } else if (client.id && !String(client.id).startsWith('derived_')) {
    try {
      const candidateDocRef = doc(db, USERS_COLLECTION, String(client.id));
      const existingDoc = await getDoc(candidateDocRef);
      if (existingDoc.exists()) {
        const docData = existingDoc.data();
        const docOrigin = docData.complexId;
        const assocArr = Array.isArray(docData.associatedComplexIds) ? docData.associatedComplexIds.map(String) : [];
        const hiddenArr = Array.isArray(docData.hiddenForComplexIds) ? docData.hiddenForComplexIds.map(String) : [];
        const isOriginHere = !docOrigin || isSameComplex(docOrigin, targetId);
        const isLinkedHere = aliases.some(a => assocArr.includes(a) || hiddenArr.includes(a));

        if (isOriginHere || isLinkedHere) {
          isOwnDocument = true;
          isForeignSharedDoc = !isOriginHere;
          resolvedDocId = String(client.id);
          existingData = docData;
        } else {
          // El documento pertenece a OTRO complejo. Conservamos datos de persona para heredar si aplica, pero NUNCA sobrescribimos su origen.
          existingData = docData;
        }
      }
    } catch (e) {
      // Ignorar si no existe o no tiene permiso de lectura previo
    }
  }

  // 2. Fallback si caché frío: comprobar si ya existe un documento local en complexId que coincida con canonicalId o teléfono
  if (!isOwnDocument && !rawClientsByComplexMap.has(targetId)) {
    const normPhone = normalizePhoneNumber(client.phone || existingData?.phone);
    const canonId = client.canonicalId || (client as any).canonicalUserId || existingData?.canonicalId || existingData?.canonicalUserId;

    if (normPhone || canonId) {
      try {
        const usersCol = collection(db, USERS_COLLECTION);
        const qOrigin = query(usersCol, where('complexId', '==', targetId));
        const snapOrigin = await getDocs(qOrigin);

        const localMatchDoc = snapOrigin.docs.find(d => {
          const dData = d.data();
          if (canonId && (dData.canonicalId === canonId || dData.canonicalUserId === canonId)) return true;
          if (normPhone && normalizePhoneNumber(dData.phone) === normPhone) return true;
          return false;
        });

        if (localMatchDoc) {
          resolvedDocId = localMatchDoc.id;
          existingData = localMatchDoc.data();
          isOwnDocument = true;
        }
      } catch (err) {
        console.warn('[Firestore] Error buscando ficha local existente:', err);
      }
    }
  }

  // 3. Si aún no hay ID propio, generar un ID nuevo para la ficha local de este complejo
  const finalClientId = (isOwnDocument && resolvedDocId)
    ? resolvedDocId
    : doc(collection(db, USERS_COLLECTION)).id;

  // Si es una ficha compartida cuyo complejo de origen es OTRO complejo, solo reactivamos/asociamos sin alterar campos de origen ni deuda ajena
  if (isForeignSharedDoc && resolvedDocId) {
    const reactivatePatch = buildUserReactivationPatch(existingData, targetId) || {
      associatedComplexIds: arrayUnion(targetId),
      updatedAt: new Date().toISOString()
    };
    await updateDoc(doc(db, USERS_COLLECTION, resolvedDocId), reactivatePatch);
    return resolvedDocId;
  }

  const candidateName = client.name !== undefined
    ? String(client.name).trim()
    : String(isOwnDocument ? (existingData?.name ?? '') : (existingData?.name ?? '')).trim();
  const candidatePhone = client.phone !== undefined
    ? String(client.phone).trim()
    : String(existingData?.phone ?? '').trim();

  if (!isOwnDocument) {
    if (!candidateName || isGenericPlaceholderName(candidateName)) {
      throw new Error('El nombre y apellido del cliente es obligatorio.');
    }
    if (!candidatePhone) {
      throw new Error('El teléfono del cliente es obligatorio.');
    }
  }

  // 4. Preservar metadatos canónicos e históricos
  const resolvedCanonId = client.canonicalId || (client as any).canonicalUserId || existingData?.canonicalId || existingData?.canonicalUserId;
  const resolvedCanonUserId = (client as any).canonicalUserId || client.canonicalId || existingData?.canonicalUserId || existingData?.canonicalId;
  const resolvedCanonName = (client as any).canonicalName || existingData?.canonicalName;

  const histSet = new Set<string>();
  if (Array.isArray(existingData?.historicalIds)) existingData.historicalIds.forEach((h: any) => histSet.add(String(h)));
  if (Array.isArray(client.historicalIds)) client.historicalIds.forEach((h: any) => histSet.add(String(h)));
  if (client.historicalId) histSet.add(String(client.historicalId));
  if (existingData?.historicalId) histSet.add(String(existingData.historicalId));
  if ((client as any).oldId) histSet.add(String((client as any).oldId));
  if ((client as any).oldPhone) histSet.add(String((client as any).oldPhone));
  if (client.id && String(client.id) !== finalClientId) {
    histSet.add(String(client.id));
  }
  const resolvedHistoricalIds = Array.from(histSet);

  // Deuda: aislada por complejo. NUNCA copiar debt de otra sede
  let assignedDebt: number | undefined = undefined;
  if (client.debt !== undefined) {
    assignedDebt = Number(client.debt);
  } else if (isOwnDocument && existingData?.debt !== undefined) {
    assignedDebt = Number(existingData.debt);
  } else {
    assignedDebt = 0;
  }

  const preservedComplexId = (isOwnDocument && existingData?.complexId) ? existingData.complexId : targetId;

  const mergedAssociatedIds = Array.from(new Set([
    ...(isOwnDocument && Array.isArray(existingData?.associatedComplexIds) ? existingData.associatedComplexIds.map(String) : []),
    targetId
  ]));

  const resolvedStatus = client.status !== undefined
    ? client.status
    : ((isOwnDocument && existingData?.status && existingData.status !== 'inactivo') ? existingData.status : 'activo');

  const payload: any = {
    id: finalClientId,
    name: candidateName || 'Cliente',
    phone: candidatePhone,
    email: (client.email !== undefined ? client.email : (existingData?.email || '')).trim(),
    address: client.address !== undefined ? client.address : (existingData?.address || existingData?.city || ''),
    city: client.city !== undefined ? client.city : (client.address !== undefined ? client.address : (existingData?.city || existingData?.address || '')),
    preferredFoot: client.preferredFoot !== undefined ? client.preferredFoot : (existingData?.preferredFoot || ''),
    birthDate: client.birthDate !== undefined ? client.birthDate : (existingData?.birthDate || ''),
    gender: client.gender !== undefined ? client.gender : (existingData?.gender || ''),
    category: client.category !== undefined ? client.category : (isOwnDocument ? existingData?.category : 'jugador') || 'jugador',
    status: resolvedStatus,
    isActivated: client.isActivated !== undefined ? client.isActivated : (isOwnDocument ? (existingData?.isActivated ?? false) : false),
    acquisitionChannel: client.acquisitionChannel !== undefined ? client.acquisitionChannel : (isOwnDocument ? existingData?.acquisitionChannel : 'WhatsApp') || 'WhatsApp',
    acquisitionDate: (isOwnDocument && existingData?.acquisitionDate) || client.acquisitionDate || client.created_at || dateStr,
    acquisitionTime: (isOwnDocument && existingData?.acquisitionTime) || client.acquisitionTime || timeStr,
    activationDate: client.activationDate !== undefined ? client.activationDate : (isOwnDocument ? (existingData?.activationDate || null) : null),
    activationTime: client.activationTime !== undefined ? client.activationTime : (isOwnDocument ? (existingData?.activationTime || null) : null),
    complexId: preservedComplexId,
    complexName: (isOwnDocument && existingData?.complexName) || client.complexName || targetId,
    associatedComplexIds: mergedAssociatedIds,
    ...(isOwnDocument && Array.isArray(existingData?.hiddenForComplexIds)
      ? { hiddenForComplexIds: existingData.hiddenForComplexIds.map(String).filter((id: string) => !aliases.includes(id)) }
      : {}),
    ...(isOwnDocument && Array.isArray(existingData?.deletedByComplexIds)
      ? { deletedByComplexIds: existingData.deletedByComplexIds.map(String).filter((id: string) => !aliases.includes(id)) }
      : {}),
    totalBookings: isOwnDocument ? (client.totalBookings !== undefined ? Number(client.totalBookings) : Number(existingData?.totalBookings ?? 0)) : (client.totalBookings !== undefined ? Number(client.totalBookings) : 0),
    totalMatchesPlayed: isOwnDocument ? (client.totalMatchesPlayed !== undefined ? Number(client.totalMatchesPlayed) : Number(existingData?.totalMatchesPlayed ?? existingData?.matches_played ?? 0)) : 0,
    participatedMatches: isOwnDocument ? (client.participatedMatches !== undefined ? Number(client.participatedMatches) : Number(existingData?.participatedMatches ?? 0)) : 0,
    lastGameDate: isOwnDocument ? (client.lastGameDate !== undefined ? client.lastGameDate : (existingData?.lastGameDate || '')) : (client.lastGameDate || ''),
    lastGameTime: isOwnDocument ? (client.lastGameTime !== undefined ? client.lastGameTime : (existingData?.lastGameTime || '')) : (client.lastGameTime || ''),
    debt: assignedDebt,
    notes: client.notes !== undefined ? client.notes : (isOwnDocument ? (existingData?.notes || '') : ''),
    ownerId: (isOwnDocument && existingData?.ownerId) || auth.currentUser?.uid || client.ownerId || '',
    adminId: (isOwnDocument && existingData?.adminId) || client.adminId || '',
    createdAt: (isOwnDocument && existingData?.createdAt) || client.createdAt || new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    ...(resolvedCanonId ? { canonicalId: resolvedCanonId } : {}),
    ...(resolvedCanonUserId ? { canonicalUserId: resolvedCanonUserId } : {}),
    ...(resolvedCanonName ? { canonicalName: resolvedCanonName } : {}),
    ...(resolvedHistoricalIds.length > 0 ? { historicalIds: resolvedHistoricalIds } : {})
  };

  await setDoc(doc(db, USERS_COLLECTION, finalClientId), payload, { merge: true });

  // 5. Propagación en cascada selectiva (cache-first + solo cuando nombre o teléfono cambiaron)
  const newName = payload.name;
  const newPhone = payload.phone;
  const oldPhoneVal = (client as any).oldPhone || existingData?.phone;
  const oldIdVal = (client as any).oldId || client.id;
  const normNewPhone = normalizePhoneNumber(newPhone);
  const normOldPhone = normalizePhoneNumber(oldPhoneVal);

  const runCascade = shouldRunClientCascade({
    finalClientId,
    oldId: oldIdVal,
    oldPhone: (client as any).oldPhone,
    existingName: existingData?.name,
    existingPhone: existingData?.phone,
    newName,
    newPhone,
    isNewOrUnmatched: !isOwnDocument,
  });

  if (runCascade) {
    const bookingPatchesForCache: Array<{ id: string; patch: Record<string, any> }> = [];
    const bookingDatesForInvalidation: string[] = [];
    const opPatchesForCache: Array<{ id: string; patch: Record<string, any> }> = [];
    let anyWriteCommitted = false;

    try {
      // A. Actualizar bookings del cliente (caché compartida primero; queries acotadas por cliente con continuación paginada si satura limit(200))
      const cachedBookingsLookup = getCachedFullComplexBookings(targetId);
      let bookingEntries: Array<{ id: string; data: any }> = [];
      if (cachedBookingsLookup.hit) {
        bookingEntries = cachedBookingsLookup.rawDocs.map((b) => ({ id: String(b.id), data: b }));
      } else {
        const clientIdCandidates = Array.from(
          new Set(
            [finalClientId, String(oldIdVal ?? '')]
              .map((s) => s.trim())
              .filter((s) => s && s !== '0' && !s.startsWith('derived_'))
          )
        );
        const phoneCandidates = Array.from(
          new Set(
            [oldPhoneVal ? String(oldPhoneVal).trim() : '', newPhone ? String(newPhone).trim() : '']
              .filter(Boolean)
          )
        );
        const targetedBookingQueries = [
          ...clientIdCandidates.flatMap((cidVal) => [
            query(collection(db, BOOKINGS_COLLECTION), where('complexId', '==', targetId), where('userId', '==', cidVal), limit(200)),
            query(collection(db, BOOKINGS_COLLECTION), where('complexId', '==', targetId), where('host_id', '==', cidVal), limit(200)),
          ]),
          ...phoneCandidates.flatMap((pVal) => [
            query(collection(db, BOOKINGS_COLLECTION), where('complexId', '==', targetId), where('userPhone', '==', pVal), limit(200)),
            query(collection(db, BOOKINGS_COLLECTION), where('complexId', '==', targetId), where('clientPhone', '==', pVal), limit(200)),
          ]),
        ];
        const byBookingId = new Map<string, any>();
        const snaps = await Promise.all(
          targetedBookingQueries.map((qRef) => getDocs(qRef))
        );
        let isBookingsQuerySaturated = false;
        for (const s of snaps) {
          if (s.docs.length >= 200) {
            isBookingsQuerySaturated = true;
          }
          s.docs.forEach((d) => {
            if (!byBookingId.has(d.id)) {
              byBookingId.set(d.id, d.data());
            }
          });
        }
        if (isBookingsQuerySaturated) {
          const paginated = await paginateComplexCollectionByDocId({
            collectionName: BOOKINGS_COLLECTION,
            complexId: targetId,
            pageSize: 200,
          });
          paginated.entries.forEach((entry) => {
            if (!byBookingId.has(entry.id)) {
              byBookingId.set(entry.id, entry.data);
            }
          });
        }
        bookingEntries = Array.from(byBookingId.entries()).map(([id, data]) => ({ id, data }));
      }

      const pendingUpdates: Array<{
        kind: 'booking' | 'operation';
        id: string;
        ref: any;
        patch: Record<string, any>;
        bookingDate?: string | null;
      }> = [];

      for (const { id: bId, data: bData } of bookingEntries) {
        let shouldUpdate = false;
        const bPatch: Record<string, any> = {};

        const isHost = (
          (bData.userId && (String(bData.userId) === finalClientId || String(bData.userId) === String(oldIdVal))) ||
          (bData.host_id && (String(bData.host_id) === finalClientId || String(bData.host_id) === String(oldIdVal))) ||
          (normOldPhone && normalizePhoneNumber(bData.userPhone || bData.host_phone || bData.clientPhone) === normOldPhone)
        );

        if (isHost) {
          const curNameMatch =
            String(bData.userName || '') === newName &&
            String(bData.clientName || '') === newName &&
            String(bData.host_name || '') === newName;
          const curPhoneMatch =
            String(bData.userPhone || '') === newPhone &&
            String(bData.clientPhone || '') === newPhone &&
            String(bData.host_phone || '') === newPhone;
          if (!curNameMatch || !curPhoneMatch) {
            shouldUpdate = true;
            bPatch.userName = newName;
            bPatch.clientName = newName;
            bPatch.host_name = newName;
            bPatch.userPhone = newPhone;
            bPatch.clientPhone = newPhone;
            bPatch.host_phone = newPhone;
          }
        }

        if (Array.isArray(bData.players) && bData.players.length > 0) {
          let playersChanged = false;
          const updatedPlayers = bData.players.map((p: any) => {
            if (!p) return p;
            const pId = String(p.id || p.userId || '');
            const pNorm = normalizePhoneNumber(p.phone || '');
            const isMatch = (
              (pId && (pId === finalClientId || pId === String(oldIdVal))) ||
              (normOldPhone && pNorm && pNorm === normOldPhone) ||
              (normNewPhone && pNorm && pNorm === normNewPhone)
            );
            if (isMatch && (String(p.name || '') !== newName || String(p.phone || '') !== newPhone)) {
              playersChanged = true;
              return {
                ...p,
                name: newName,
                phone: newPhone
              };
            }
            return p;
          });

          if (playersChanged) {
            shouldUpdate = true;
            bPatch.players = updatedPlayers;
          }
        }

        if (shouldUpdate) {
          const d = extractCanonicalBookingDate(bData);
          pendingUpdates.push({
            kind: 'booking',
            id: bId,
            ref: doc(db, BOOKINGS_COLLECTION, bId),
            patch: bPatch,
            bookingDate: d && isValidIsoDate(d) ? d : null,
          });
        }
      }

      // B. Actualizar operations del cliente (caché/EntityStore primero; queries acotadas con continuación paginada si satura limit(200))
      const cachedOps = sharedSubscribeOperations.getCached(targetId);
      let opEntries: Array<{ id: string; data: any }> = [];
      if (cachedOps) {
        opEntries = cachedOps.map((op) => ({ id: String(op.id), data: op }));
      } else {
        const clientIdCandidates = Array.from(
          new Set(
            [finalClientId, String(oldIdVal ?? '')]
              .map((s) => s.trim())
              .filter((s) => s && s !== '0' && !s.startsWith('derived_'))
          )
        );
        const phoneCandidates = Array.from(
          new Set(
            [oldPhoneVal ? String(oldPhoneVal).trim() : '', newPhone ? String(newPhone).trim() : '']
              .filter(Boolean)
          )
        );
        const targetedOpQueries = [
          ...clientIdCandidates.flatMap((cidVal) => [
            query(collection(db, OPERATIONS_COLLECTION), where('complexId', '==', targetId), where('userId', '==', cidVal), limit(200)),
            query(collection(db, OPERATIONS_COLLECTION), where('complexId', '==', targetId), where('clientId', '==', cidVal), limit(200)),
          ]),
          ...phoneCandidates.flatMap((pVal) => [
            query(collection(db, OPERATIONS_COLLECTION), where('complexId', '==', targetId), where('userPhone', '==', pVal), limit(200)),
            query(collection(db, OPERATIONS_COLLECTION), where('complexId', '==', targetId), where('clientPhone', '==', pVal), limit(200)),
          ]),
        ];
        const byOpId = new Map<string, any>();
        const opSnaps = await Promise.all(
          targetedOpQueries.map((qRef) => getDocs(qRef))
        );
        let isOpsQuerySaturated = false;
        for (const s of opSnaps) {
          if (s.docs.length >= 200) {
            isOpsQuerySaturated = true;
          }
          s.docs.forEach((d) => {
            if (!byOpId.has(d.id)) {
              byOpId.set(d.id, d.data());
            }
          });
        }
        if (isOpsQuerySaturated) {
          const paginatedOps = await paginateComplexCollectionByDocId({
            collectionName: OPERATIONS_COLLECTION,
            complexId: targetId,
            pageSize: 200,
          });
          paginatedOps.entries.forEach((entry) => {
            if (!byOpId.has(entry.id)) {
              byOpId.set(entry.id, entry.data);
            }
          });
        }
        opEntries = Array.from(byOpId.entries()).map(([id, data]) => ({ id, data }));
      }

      for (const { id: opId, data: opData } of opEntries) {
        const isOpMatch = (
          (opData.userId && (String(opData.userId) === finalClientId || String(opData.userId) === String(oldIdVal))) ||
          (opData.clientId && (String(opData.clientId) === finalClientId || String(opData.clientId) === String(oldIdVal))) ||
          (normOldPhone && normalizePhoneNumber(opData.userPhone || opData.clientPhone) === normOldPhone)
        );

        const opAlreadySynced =
          String(opData.userName || '') === newName &&
          String(opData.clientName || '') === newName &&
          String(opData.userPhone || '') === newPhone &&
          String(opData.clientPhone || '') === newPhone;

        if (isOpMatch && !opAlreadySynced) {
          const opPatch = {
            userName: newName,
            clientName: newName,
            userPhone: newPhone,
            clientPhone: newPhone
          };
          pendingUpdates.push({
            kind: 'operation',
            id: opId,
            ref: doc(db, OPERATIONS_COLLECTION, opId),
            patch: opPatch,
          });
        }
      }

      // C. Ejecutar actualizaciones en bloques de hasta 400 escrituras y actualizar cachés tras cada commit exitoso
      for (let offset = 0; offset < pendingUpdates.length; offset += SAFE_WRITE_BATCH_CHUNK_SIZE) {
        const chunk = pendingUpdates.slice(offset, offset + SAFE_WRITE_BATCH_CHUNK_SIZE);
        const chunkBatch = writeBatch(db);
        chunk.forEach((item) => {
          chunkBatch.update(item.ref, item.patch);
        });
        await chunkBatch.commit();
        anyWriteCommitted = true;

        const chunkBookingPatches: Array<{ id: string; patch: Record<string, any> }> = [];
        chunk.forEach((item) => {
          if (item.kind === 'booking') {
            chunkBookingPatches.push({ id: item.id, patch: item.patch });
            bookingPatchesForCache.push({ id: item.id, patch: item.patch });
            if (item.bookingDate) {
              bookingDatesForInvalidation.push(item.bookingDate);
            }
          } else {
            patchFinanceEntityInCache(targetId, 'operations', item.id, item.patch);
            opPatchesForCache.push({ id: item.id, patch: item.patch });
          }
        });
        if (chunkBookingPatches.length > 0) {
          patchBookingsInCache(targetId, chunkBookingPatches);
        }
      }
    } finally {
      if (anyWriteCommitted) {
        if (bookingPatchesForCache.length > 0) {
          const sortedDates = bookingDatesForInvalidation.sort();
          invalidateBookingsCache(targetId, {
            ...(sortedDates.length > 0
              ? { range: { startDate: sortedDates[0], endDate: sortedDates[sortedDates.length - 1] } }
              : {}),
            bookingIds: bookingPatchesForCache.map((p) => p.id),
            preserveEntityStore: true,
            preserveFullComplex: true,
            preservePageListOnUpdate: true,
            preserveAgendaSections: true,
            preserveRangeEntries: true,
            mutationKind: 'updated_owner',
            affectsFinance: opPatchesForCache.length > 0,
            affectsSchedule: false,
            affectsStatus: false,
            affectsMembership: false,
            reason: 'client_cascade_updated',
          });
        }
        if (opPatchesForCache.length > 0) {
          invalidateFinanceCache(targetId, {
            collections: ['operations'],
            operationIds: opPatchesForCache.map((p) => p.id),
            affectsPending: false,
            userIds: [finalClientId],
            reason: 'client_cascade_updated',
          });
        }
      }
    }
  }

  return finalClientId;
}

/**
 * Formatea un número telefónico para enlace de WhatsApp garantizando:
 * - Prefijo internacional 549 para Argentina.
 * - NUNCA recortar el primer '1' para números de AMBA (ej: 11 3803 2662 -> 5491138032662).
 */
export function formatPhoneForWhatsApp(rawPhone?: string | null): string {
  if (!rawPhone || typeof rawPhone !== 'string') return '';
  let digits = rawPhone.replace(/\D/g, '');
  if (!digits) return '';

  if (digits.startsWith('549') && digits.length >= 12) {
    return digits;
  }
  if (digits.startsWith('54') && !digits.startsWith('549') && digits.length >= 11) {
    const after = digits.slice(2);
    const clean = after.startsWith('0') ? after.slice(1) : after;
    return `549${clean}`;
  }

  while (digits.startsWith('0')) {
    digits = digits.slice(1);
  }

  if (digits.startsWith('1115') && digits.length === 12) {
    digits = '11' + digits.slice(4);
  } else if (digits.startsWith('15') && digits.length === 10) {
    digits = '11' + digits.slice(2);
  } else if (digits.length === 12 && digits.slice(3, 5) === '15') {
    digits = digits.slice(0, 3) + digits.slice(5);
  } else if (digits.length === 13 && digits.slice(4, 6) === '15') {
    digits = digits.slice(0, 4) + digits.slice(6);
  }

  if (digits.length === 10) {
    return `549${digits}`;
  }
  if (digits.length === 11 && digits.startsWith('9')) {
    return `54${digits}`;
  }
  if (digits.length > 10) {
    return digits.startsWith('54') ? digits : `549${digits}`;
  }
  return `549${digits}`;
}

/**
 * Elimina/desvincula un cliente de la sede activa de forma NO DESTRUCTIVA.
 * NUNCA llama a deleteDoc, para preservar la trazabilidad contable, reservas pasadas
 * y fichas de clientes en otros complejos o ERP central.
 */
export async function deleteClientInFirestore(clientId: string | number, complexId?: string): Promise<void> {
  const strId = String(clientId || '').trim();
  if (!strId || strId === '0' || strId.startsWith('derived_')) return;

  const targetId = String(complexId || '').trim();
  if (!targetId) return;
  const aliases = getComplexAliasIds(targetId);

  try {
    const uRef = doc(db, USERS_COLLECTION, strId);
    await updateDoc(uRef, {
      hiddenForComplexIds: arrayUnion(...aliases),
      associatedComplexIds: arrayRemove(...aliases),
      updatedAt: new Date().toISOString()
    });
    console.log(`[Firestore] Cliente ${strId} ocultado para sede ${targetId} de forma no destructiva`);
  } catch (e: any) {
    if (e?.code === 'not-found') {
      return;
    }
    console.error('[Firestore] Error ocultando cliente de sede:', e);
    throw e;
  }
}

// -------------------------------------------------------------
// Aliases para máxima compatibilidad con código existente
// -------------------------------------------------------------
export const syncTurnoToFirestore = (data: any, complexId?: string) => {
  const cId = complexId || getActiveComplexId();
  if (data.id && typeof data.id === 'string' && data.id.length > 5) {
    return updateBookingInFirestore(data.id, { ...data, complexId: cId });
  }
  return createBookingInFirestore({ ...data, complexId: cId });
};

export const updateTurnoStatusInFirestore = (id: string | number, status: string) => {
  return updateBookingInFirestore(id, { status });
};

export const syncCourtToFirestore = (court: Partial<Court>, complexId?: string) => {
  return saveCourtInFirestore(complexId || getActiveComplexId(), court);
};

export const deleteCourtFromFirestore = (courtId: string | number, complexId?: string) => {
  return deleteCourtInFirestore(courtId, complexId || getActiveComplexId());
};

export const syncUsuarioToFirestore = (user: Partial<User>, complexId?: string) => {
  return saveClientInFirestore(complexId || getActiveComplexId(), user);
};

export const deleteUsuarioFromFirestore = (userId: string | number, complexId?: string) => {
  return deleteClientInFirestore(userId, complexId || getActiveComplexId());
};

export const syncComplejoToFirestore = (profile: any, complexId?: string) => {
  return saveVenueProfileInFirestore(complexId || getActiveComplexId(), profile);
};

export const listenToFirestoreUsuarios = (cb: (users: User[]) => void, complexId?: string) => {
  return subscribeToClients(complexId || getActiveComplexId(), cb);
};

export const listenToFirestoreCourts = (cb: (courts: Court[]) => void, complexId?: string) => {
  return subscribeToCourts(complexId || getActiveComplexId(), cb);
};

// ============================================================================
// DIRECTIVA MAESTRA POS, INVENTARIO Y FINANZAS
// ============================================================================

export const DEFAULT_INVENTORY_CATEGORIES: string[] = [];

/**
 * Escucha las categorías de mostrador desde complejos/{complejoId}.inventoryCategories
 * 100% configurable por el dueño, comienza vacío.
 */
export function subscribeToInventoryCategories(
  complexId: string,
  cb: (categories: string[]) => void
): () => void {
  const targetId = String(complexId || '').trim();
  if (!targetId) {
    cb([]);
    return () => {};
  }
  return subscribeToComplejoDoc(targetId, ({ exists, data }) => {
    if (exists && data && Array.isArray(data.inventoryCategories)) {
      cb(data.inventoryCategories);
      return;
    }
    cb([]);
  });
}

/**
 * Guarda el array de categorías en complejos/{complejoId}
 */
export async function saveInventoryCategories(
  complexId: string,
  categories: string[]
): Promise<void> {
  const targetId = String(complexId || '').trim();
  if (!targetId) {
    throw new Error('complexId requerido para guardar categorías de inventario.');
  }
  const compRef = doc(db, COMPLEJOS_COLLECTION, targetId);
  await updateDoc(compRef, {
    inventoryCategories: categories
  });
}

/**
 * Escucha los productos del complejo activo.
 * Cero productos predeterminados, comienza 100% vacío.
 */
export const DEFAULT_EXPENSE_RUBROS: string[] = [
  'Servicios',
  'Mantenimiento',
  'Proveedores',
  'Sueldos y Personal',
  'Limpieza',
  'Impuestos y Tasas',
  'Insumos y Mostrador',
  'Otros'
];

const seededComplexesTracker = new Set<string>();

export function clearFirestoreSyncSessionState(): void {
  for (const clearFn of Array.from(registeredSharedSubscriptionClearers)) {
    try {
      clearFn();
    } catch {}
  }
  rawClientsByComplexMap.clear();
  seededComplexesTracker.clear();
}

registerSessionResetHandler(() => {
  clearFirestoreSyncSessionState();
});

/**
 * Siembra los rubros de egreso iniciales en /categories con catalogType: 'expense'
 * como documentos reales para que tengan un ID válido y persistan en Firestore.
 */
export async function seedDefaultExpenseCategoriesInFirestore(complexId: string): Promise<ProductCategory[]> {
  const targetId = String(complexId || '').trim();
  if (!targetId) return [];
  const batch = writeBatch(db);
  const defaults: ProductCategory[] = [];

  for (const rubro of DEFAULT_EXPENSE_RUBROS) {
    const rubroSlug = rubro.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[^a-z0-9]/g, '_');
    const catId = `exp_rubro_${targetId}_${rubroSlug}`;
    const catDocRef = doc(db, CATEGORIES_COLLECTION, catId);
    batch.set(catDocRef, {
      complexId: targetId,
      name: rubro,
      description: `Rubro de egresos: ${rubro}`,
      catalogType: 'expense',
      status: 'activo',
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp()
    }, { merge: true });

    defaults.push({
      id: catId,
      complexId: targetId,
      name: rubro,
      description: '',
      catalogType: 'expense',
      status: 'activo'
    });
  }

  try {
    const counterRef = doc(db, COMPLEX_COUNTERS_COLLECTION, targetId);
    batch.set(counterRef, {
      expenseCategoriesInitialized: true,
      complexId: targetId,
      updatedAt: serverTimestamp()
    }, { merge: true });
  } catch (e) {
    // Si complex_counters no está accesible, no bloquea las categorías
  }

  await batch.commit();
  return defaults;
}

/**
 * Escucha los rubros de gastos configurados en /categories con catalogType: 'expense'.
 * Si el complejo no tiene rubros creados, los siembra automáticamente en Firestore como documentos reales.
 */
const sharedSubscribeExpenseCategories = createSharedSubscription<ProductCategory[]>((targetId, emit) => {
  const subSessionGen = getSessionGeneration();
  let subDisposed = false;

  const colRef = collection(db, CATEGORIES_COLLECTION);
  const q = query(
    colRef,
    where('complexId', '==', targetId),
    where('catalogType', '==', 'expense')
  );

  let isSeeding = false;

  const unsub = onSnapshot(q, async (snap) => {
    if (subDisposed || !isSessionGenerationCurrent(subSessionGen)) return;

    const list: ProductCategory[] = [];
    snap.forEach((d) => {
      const data = d.data();
      if (data.catalogType === 'expense') {
        list.push({
          id: d.id,
          complexId: data.complexId || targetId,
          name: data.name || '',
          description: data.description || '',
          catalogType: 'expense',
          status: data.status === 'inactivo' ? 'inactivo' : 'activo',
          createdAt: data.createdAt,
          updatedAt: data.updatedAt
        });
      }
    });

    const isSeededLocally = typeof window !== 'undefined' && localStorage.getItem(`jogo_expense_rubros_seeded_${targetId}`) === 'true';

    if (list.length === 0 && !isSeeding && !seededComplexesTracker.has(targetId) && !isSeededLocally) {
      seededComplexesTracker.add(targetId);
      const counterRef = doc(db, COMPLEX_COUNTERS_COLLECTION, targetId);
      try {
        const counterSnap = await getDoc(counterRef);
        if (subDisposed || !isSessionGenerationCurrent(subSessionGen)) return;
        const alreadyInit = counterSnap.exists() && counterSnap.data()?.expenseCategoriesInitialized;
        if (!alreadyInit) {
          isSeeding = true;
          const defaults = await seedDefaultExpenseCategoriesInFirestore(targetId);
          if (subDisposed || !isSessionGenerationCurrent(subSessionGen)) return;
          if (typeof window !== 'undefined') {
            localStorage.setItem(`jogo_expense_rubros_seeded_${targetId}`, 'true');
          }
          emit(defaults);
          return;
        }
      } catch (seedErr) {
        if (subDisposed || !isSessionGenerationCurrent(subSessionGen)) return;
        console.warn('[Firestore] Error comprobando/sembrando rubros de gastos:', seedErr);
        if (!isSeededLocally) {
          try {
            isSeeding = true;
            const defaults = await seedDefaultExpenseCategoriesInFirestore(targetId);
            if (subDisposed || !isSessionGenerationCurrent(subSessionGen)) return;
            if (typeof window !== 'undefined') {
              localStorage.setItem(`jogo_expense_rubros_seeded_${targetId}`, 'true');
            }
            emit(defaults);
            return;
          } catch (e) {
            console.warn('[Firestore] Fallo al sembrar rubros directamente:', e);
          }
        }
      } finally {
        isSeeding = false;
      }
    }

    if (!subDisposed && isSessionGenerationCurrent(subSessionGen)) {
      emit(list);
    }
  }, (err) => {
    if (subDisposed || !isSessionGenerationCurrent(subSessionGen)) return;
    console.warn('[Firestore] Error escuchando rubros de gastos:', err);
    emit([]);
  });

  return () => {
    subDisposed = true;
    unsub();
  };
});

export function subscribeToExpenseCategories(
  complexId: string,
  cb: (categories: ProductCategory[]) => void
): () => void {
  const targetId = String(complexId || '').trim();
  if (!targetId) {
    cb([]);
    return () => {};
  }
  return sharedSubscribeExpenseCategories(targetId, cb);
}

/**
 * Crea o edita un rubro de gastos en /categories.
 * Si se modifica el nombre del rubro, migra en cascada los conceptos asociados.
 */
export async function saveExpenseCategoryInFirestore(
  complexId: string,
  category: { id?: string; name: string; oldName?: string; status?: 'activo' | 'inactivo'; description?: string }
): Promise<string> {
  const targetId = String(complexId || '').trim();
  if (!targetId) {
    throw new Error('complexId requerido para guardar rubro de gastos.');
  }
  const newName = category.name.trim();
  const catId = category.id?.trim() || `exp_rubro_${Date.now()}_${generateUUID().slice(0, 6)}`;
  const catRef = doc(db, CATEGORIES_COLLECTION, catId);

  await setDoc(catRef, {
    complexId: targetId,
    name: newName,
    description: category.description || '',
    catalogType: 'expense',
    status: category.status || 'activo',
    updatedAt: serverTimestamp(),
    createdAt: serverTimestamp()
  }, { merge: true });

  // Marcar flag de inicialización en el contador del complejo de forma autorizada
  try {
    const counterRef = doc(db, COMPLEX_COUNTERS_COLLECTION, targetId);
    await setDoc(counterRef, { expenseCategoriesInitialized: true, complexId: targetId }, { merge: true });
  } catch (e) {
    // ignorar
  }

  // Si se modificó el nombre de la categoría, actualizar los conceptos que apuntaban al nombre anterior
  const previousName = category.oldName?.trim();
  if (previousName && previousName !== newName) {
    try {
      const q = query(
        collection(db, PRODUCTS_COLLECTION),
        where('complexId', '==', targetId),
        where('catalogType', '==', 'expense')
      );
      const itemsSnap = await getDocs(q);
      if (!itemsSnap.empty) {
        const batch = writeBatch(db);
        let count = 0;
        itemsSnap.forEach(d => {
          const itData = d.data();
          if (itData.categoryId === previousName || itData.categoryName === previousName || itData.categoryId === catId) {
            batch.update(d.ref, {
              categoryId: newName,
              categoryName: newName,
              updatedAt: serverTimestamp()
            });
            count++;
          }
        });
        if (count > 0) {
          await batch.commit();
        }
      }
    } catch (migErr) {
      console.warn('[Firestore] Error migrando conceptos asociados al renombrar categoría:', migErr);
    }
  }

  return catId;
}

/**
 * Da de baja de forma segura una categoría de gastos o la elimina físicamente si es seguro.
 */
export async function deleteExpenseCategoryInFirestore(
  categoryId: string,
  complexId: string,
  hardDelete: boolean = true
): Promise<{ deleted: boolean; status: 'deleted' | 'inactivo' }> {
  const targetId = String(complexId || '').trim();
  if (!targetId) {
    throw new Error('complexId requerido para eliminar rubro de gastos.');
  }
  const catRef = doc(db, CATEGORIES_COLLECTION, categoryId);

  // Asegurar que no se vuelva a auto-sembrar si el usuario elimina un rubro
  try {
    if (typeof window !== 'undefined') {
      localStorage.setItem(`jogo_expense_rubros_seeded_${targetId}`, 'true');
    }
    const counterRef = doc(db, COMPLEX_COUNTERS_COLLECTION, targetId);
    setDoc(counterRef, { expenseCategoriesInitialized: true, complexId: targetId }, { merge: true }).catch(() => {});
  } catch (e) {}

  try {
    await deleteDoc(catRef);
    return { deleted: true, status: 'deleted' };
  } catch (err: any) {
    console.warn('[Firestore] Error eliminando rubro directamente, aplicando baja lógica:', err);
    try {
      await updateDoc(catRef, {
        status: 'inactivo',
        updatedAt: serverTimestamp()
      });
      return { deleted: true, status: 'inactivo' };
    } catch (updateErr) {
      console.error('[Firestore] Error al actualizar estado inactivo de rubro:', updateErr);
      throw updateErr;
    }
  }
}

/**
 * Activa o desactiva una categoría de gastos
 */
export async function toggleExpenseCategoryStatus(
  categoryId: string,
  status: 'activo' | 'inactivo'
): Promise<void> {
  const catRef = doc(db, CATEGORIES_COLLECTION, categoryId);
  await updateDoc(catRef, {
    status,
    updatedAt: serverTimestamp()
  });
}

/**
 * Escucha los ítems o conceptos de gasto configurados en /products con catalogType: 'expense'
 */
const sharedSubscribeExpenseItems = createSharedSubscription<Product[]>((targetId, emit) => {
  const colRef = collection(db, PRODUCTS_COLLECTION);
  const q = query(
    colRef,
    where('complexId', '==', targetId),
    where('catalogType', '==', 'expense')
  );

  return onSnapshot(q, (snap) => {
    const list: Product[] = [];
    snap.forEach((d) => {
      const data = d.data();
      list.push({
        id: d.id,
        complexId: data.complexId || targetId,
        name: data.name || 'Sin nombre',
        categoryId: data.categoryId || '',
        categoryName: data.categoryName || data.categoryId || '',
        purchasePrice: Number(data.price || data.purchasePrice || 0),
        salePrice: Number(data.price || data.salePrice || 0),
        stock: 0,
        status: data.status === 'inactivo' ? 'inactivo' : 'activo',
        catalogType: 'expense',
        createdAt: data.createdAt,
        updatedAt: data.updatedAt
      });
    });
    emit(list);
  }, (err) => {
    console.warn('[Firestore] Error escuchando ítems de gastos:', err);
    emit([]);
  });
});

export function subscribeToExpenseItems(
  complexId: string,
  cb: (items: Product[]) => void
): () => void {
  const targetId = String(complexId || '').trim();
  if (!targetId) {
    cb([]);
    return () => {};
  }
  return sharedSubscribeExpenseItems(targetId, cb);
}

/**
 * Guarda o edita un ítem/concepto de gasto en /products
 */
export async function saveExpenseItemInFirestore(
  complexId: string,
  item: { 
    id?: string; 
    name: string; 
    categoryId: string; 
    categoryName?: string;
    price: number; 
    status?: 'activo' | 'inactivo';
    isSupplier?: boolean;
  }
): Promise<string> {
  const targetId = String(complexId || '').trim();
  if (!targetId) {
    throw new Error('complexId requerido para guardar concepto de gasto.');
  }
  const itemId = item.id || `exp_item_${Date.now()}_${generateUUID().slice(0, 6)}`;
  const itemRef = doc(db, PRODUCTS_COLLECTION, itemId);

  const cleanCategory = item.categoryId.trim();
  const cleanName = item.name.trim();

  await setDoc(itemRef, {
    complexId: targetId,
    name: cleanName,
    categoryId: cleanCategory,
    categoryName: (item.categoryName || cleanCategory).trim(),
    price: Number(item.price || 0),
    salePrice: Number(item.price || 0),
    purchasePrice: Number(item.price || 0),
    stock: 0,
    catalogType: 'expense',
    status: item.status || 'activo',
    isSupplier: Boolean(item.isSupplier),
    updatedAt: serverTimestamp(),
    createdAt: serverTimestamp()
  }, { merge: true });

  return itemId;
}

/**
 * Da de baja o elimina un ítem/concepto de gasto
 */
export async function deleteExpenseItemInFirestore(
  itemId: string,
  complexId: string,
  hardDelete: boolean = true
): Promise<{ deleted: boolean; status: 'deleted' | 'inactivo' }> {
  const targetId = String(complexId || '').trim();
  if (!targetId) {
    throw new Error('complexId requerido para eliminar concepto de gasto.');
  }
  const itemRef = doc(db, PRODUCTS_COLLECTION, itemId);
  
  try {
    await deleteDoc(itemRef);
    return { deleted: true, status: 'deleted' };
  } catch (err: any) {
    console.warn('[Firestore] Error eliminando concepto directamente, aplicando baja lógica:', err);
    try {
      await updateDoc(itemRef, {
        status: 'inactivo',
        updatedAt: serverTimestamp()
      });
      return { deleted: true, status: 'inactivo' };
    } catch (updateErr) {
      console.error('[Firestore] Error al actualizar estado inactivo de concepto:', updateErr);
      throw updateErr;
    }
  }
}

/**
 * Alterna el estado activo / inactivo de un concepto de gasto
 */
export async function toggleExpenseItemStatus(
  itemId: string,
  status: 'activo' | 'inactivo'
): Promise<void> {
  const itemRef = doc(db, PRODUCTS_COLLECTION, itemId);
  await updateDoc(itemRef, {
    status,
    updatedAt: serverTimestamp()
  });
}

/**
 * Escucha en tiempo real las entidades de gastos del complejo dentro de /categories con catalogType: 'entity'
 */
const sharedSubscribeExpenseEntities = createSharedSubscription<ExpenseEntity[]>((targetId, emit) => {
  const colRef = collection(db, CATEGORIES_COLLECTION);
  const q = query(colRef, where('complexId', '==', targetId));

  return onSnapshot(q, (snapshot) => {
    const list: ExpenseEntity[] = [];
    snapshot.forEach((d) => {
      const data = d.data();
      if (data.catalogType === 'entity') {
        list.push({
          id: d.id,
          complexId: data.complexId || targetId,
          name: data.name || '',
          type: (data.type as ExpenseEntityType) || 'Otro',
          location: data.location || '',
          cuit: data.cuit || '',
          phone: data.phone || '',
          email: data.email || '',
          notes: data.notes || '',
          status: (data.status as 'activo' | 'inactivo') || 'activo',
          createdAt: data.createdAt,
          updatedAt: data.updatedAt
        });
      }
    });

    list.sort((a, b) => a.name.localeCompare(b.name, 'es', { sensitivity: 'base' }));
    emit(list);
  }, (err) => {
    console.warn('[Firestore] Error escuchando expense entities:', err);
    emit([]);
  });
});

export function subscribeToExpenseEntities(
  complexId: string,
  cb: (entities: ExpenseEntity[]) => void
): () => void {
  const targetId = String(complexId || '').trim();
  if (!targetId) {
    cb([]);
    return () => {};
  }
  return sharedSubscribeExpenseEntities(targetId, cb);
}

/**
 * Guarda o actualiza una entidad de gastos en Firestore (/categories con catalogType: 'entity')
 */
export async function saveExpenseEntityInFirestore(
  complexId: string,
  entity: Partial<ExpenseEntity> & { name: string; type: ExpenseEntityType }
): Promise<ExpenseEntity> {
  const targetId = String(complexId || '').trim();
  if (!targetId) {
    throw new Error('complexId requerido para guardar entidad de gasto.');
  }
  const cleanName = (entity.name || '').trim();
  if (!cleanName) {
    throw new Error('El nombre de la entidad es obligatorio.');
  }

  // Normalizar nombre para prevención de duplicados (minúsculas, sin tildes ni caracteres extra)
  const normalize = (str: string) =>
    str.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/\s+/g, ' ').trim();
  const normalizedName = normalize(cleanName);

  const cleanCuit = (entity.cuit || '').replace(/\D/g, '');

  // Chequeo de duplicados en la colección categories con catalogType === 'entity'
  const colRef = collection(db, CATEGORIES_COLLECTION);
  const q = query(colRef, where('complexId', '==', targetId));
  const snap = await getDocs(q);
  for (const d of snap.docs) {
    if (entity.id && d.id === entity.id) continue;
    const data = d.data();
    if (data.catalogType !== 'entity') continue;

    // Verificar nombre
    if (data.name && normalize(data.name) === normalizedName) {
      throw new Error(`Ya existe una entidad registrada con el nombre "${cleanName}".`);
    }

    // Verificar CUIT si fue provisto
    if (cleanCuit.length >= 8 && data.cuit) {
      const existingCuit = String(data.cuit).replace(/\D/g, '');
      if (existingCuit === cleanCuit) {
        throw new Error(`Ya existe una entidad ("${data.name}") con el mismo CUIT/CUIL (${entity.cuit}).`);
      }
    }
  }

  const isNew = !entity.id;
  const entityId = entity.id || `ent_${Date.now()}_${generateUUID().slice(0, 6)}`;
  const entityRef = doc(colRef, entityId);

  const payload: any = {
    complexId: targetId,
    catalogType: 'entity',
    name: cleanName,
    type: entity.type,
    location: entity.location?.trim() || '',
    cuit: entity.cuit?.trim() || '',
    phone: entity.phone?.trim() || '',
    email: entity.email?.trim() || '',
    notes: entity.notes?.trim() || '',
    status: entity.status || 'activo',
    updatedAt: serverTimestamp()
  };

  if (isNew) {
    payload.createdAt = serverTimestamp();
  }

  await setDoc(entityRef, payload, { merge: true });

  return {
    id: entityId,
    complexId: targetId,
    name: cleanName,
    type: entity.type,
    location: payload.location,
    cuit: payload.cuit,
    phone: payload.phone,
    email: payload.email,
    notes: payload.notes,
    status: payload.status as 'activo' | 'inactivo',
    createdAt: isNew ? new Date().toISOString() : entity.createdAt,
    updatedAt: new Date().toISOString()
  };
}

/**
 * Alterna el estado activo / inactivo de una entidad de gasto
 */
export async function toggleExpenseEntityStatus(
  entityId: string,
  currentStatus: 'activo' | 'inactivo'
): Promise<'activo' | 'inactivo'> {
  const nextStatus: 'activo' | 'inactivo' = currentStatus === 'activo' ? 'inactivo' : 'activo';
  const ref = doc(db, CATEGORIES_COLLECTION, entityId);
  await updateDoc(ref, {
    status: nextStatus,
    updatedAt: serverTimestamp()
  });
  return nextStatus;
}

/**
 * Elimina una entidad de gasto
 */
export async function deleteExpenseEntityInFirestore(
  entityId: string
): Promise<void> {
  const ref = doc(db, CATEGORIES_COLLECTION, entityId);
  await deleteDoc(ref);
}

/**
 * Busca o crea un concepto de proveedor persistente dentro de /products con catalogType: 'expense'
 */
export async function saveSupplierConceptInFirestore(
  complexId: string,
  supplier: {
    name: string;
    categoryName?: string;
    price?: number;
  }
): Promise<Product> {
  const targetId = String(complexId || '').trim();
  if (!targetId) {
    throw new Error('complexId requerido para guardar proveedor.');
  }
  const cleanName = supplier.name.trim();
  const categoryName = (supplier.categoryName || 'Proveedores').trim();
  
  const colRef = collection(db, PRODUCTS_COLLECTION);
  const q = query(
    colRef,
    where('complexId', '==', targetId),
    where('catalogType', '==', 'expense')
  );
  const snap = await getDocs(q);
  const normNew = cleanName.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").trim();
  
  let existing: Product | null = null;
  snap.forEach(d => {
    const data = d.data();
    const normCur = (data.name || '').toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").trim();
    if (normCur === normNew) {
      existing = {
        id: d.id,
        complexId: data.complexId || targetId,
        name: data.name,
        categoryId: data.categoryId || categoryName,
        categoryName: data.categoryName || categoryName,
        purchasePrice: Number(data.price || data.purchasePrice || 0),
        salePrice: Number(data.price || data.salePrice || 0),
        stock: 0,
        status: data.status || 'activo',
        catalogType: 'expense'
      };
    }
  });

  if (existing) {
    return existing;
  }

  // Asegurar la categoría si no existe aún
  const catSlug = categoryName.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[^a-z0-9]/g, '_');
  const catRef = doc(db, CATEGORIES_COLLECTION, `exp_cat_${targetId}_${catSlug}`);
  await setDoc(catRef, {
    complexId: targetId,
    name: categoryName,
    catalogType: 'expense',
    status: 'activo',
    updatedAt: serverTimestamp()
  }, { merge: true });

  const itemId = `exp_supplier_${Date.now()}_${generateUUID().slice(0, 6)}`;
  const itemRef = doc(db, PRODUCTS_COLLECTION, itemId);
  const newProduct: Product = {
    id: itemId,
    complexId: targetId,
    name: cleanName,
    categoryId: categoryName,
    categoryName: categoryName,
    purchasePrice: Number(supplier.price || 0),
    salePrice: Number(supplier.price || 0),
    stock: 0,
    status: 'activo',
    catalogType: 'expense'
  };

  await setDoc(itemRef, {
    complexId: targetId,
    name: cleanName,
    categoryId: categoryName,
    categoryName: categoryName,
    price: Number(supplier.price || 0),
    purchasePrice: Number(supplier.price || 0),
    salePrice: Number(supplier.price || 0),
    stock: 0,
    catalogType: 'expense',
    status: 'activo',
    isSupplier: true,
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp()
  });

  return newProduct;
}

/**
 * Registra un gasto operativo del complejo de manera atómica con los 4 métodos de pago unificados:
 * Efectivo, Transferencia, Crédito y Pendiente.
 * Genera egresos exclusivamente en /financial_movements por los importes efectivamente pagados,
 * registra la operación en /operations con operationType: 'expense', e imputa la deuda pendiente.
 */
export async function executeExpenseOperation(params: {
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
}): Promise<{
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
    .map(p => ({
      amount: Math.max(0, Number(p.amount || 0)),
      paymentMethod: normalizeMonetaryPaymentMethod(p.paymentMethod || (p as any).method),
      notes: p.notes
    }))
    .filter((p): p is { amount: number; paymentMethod: FinancialPaymentMethod; notes: string | undefined } =>
      p.amount > 0 && p.paymentMethod !== null
    );
  const totalPaid = validPayments.reduce((s, p) => s + Number(p.amount), 0);

  if (totalPaid > amount + 0.01) {
    throw new Error(`El pago inicial ($${totalPaid.toLocaleString()}) no puede superar el importe del gasto ($${amount.toLocaleString()}).`);
  }

  const amountPending = Math.max(0, amount - totalPaid);
  const paymentStatus: OperationPaymentStatus = 
    totalPaid >= amount && amount > 0 ? 'paid' : (totalPaid > 0 ? 'partial' : 'unpaid');

  const idemKey = params.idempotencyKey || `exp_op_${Date.now()}_${generateUUID().slice(0, 6)}`;
  const idemRef = doc(db, IDEMPOTENCY_COLLECTION, idemKey);

  const cleanConcept = (params.concept || '').trim() || params.category.trim();
  const cleanSupplier = (params.entityName || params.supplierName || cleanConcept || 'Proveedor').trim();
  const cleanCategory = (params.category || 'Gastos Generales').trim();

  const expenseResult = await runTransaction(db, async (t) => {
    // 1. Lecturas previas (idempotencia + correlativo secuencial con prefijo 'E' + complejo)
    const counterRef = doc(db, COMPLEX_COUNTERS_COLLECTION, targetId);
    const compRef = doc(db, COMPLEJOS_COLLECTION, targetId);
    const [existingIdemSnap, counterSnap, compSnap] = await Promise.all([
      t.get(idemRef),
      t.get(counterRef),
      t.get(compRef)
    ]);

    if (existingIdemSnap.exists()) {
      const idemData = existingIdemSnap.data() as IdempotencyRecord;
      if (idemData.status === 'completed' && idemData.operationId) {
        return {
          success: true,
          operationId: idemData.operationId,
          ticketCode: idemData.ticketCode || 'E-0000',
          totalExpense: amount,
          totalPaid,
          amountPending,
          paymentStatus,
          alreadyProcessed: true as const
        };
      }
      if (idemData.status === 'processing') {
        throw new Error('Gasto en proceso por otra solicitud concurrente.');
      }
    }

    const complexTz = resolveComplexTimeZoneForSync(targetId, compSnap.exists() ? compSnap.data() : null);
    const counterData = counterSnap.exists() ? counterSnap.data() : {};
    const seqKey = 'expense_sequence';
    const currentSeq = Number(counterData[seqKey] || 0);
    const nextSeq = currentSeq + 1;
    const currentYear = String(getComplexNowParts(complexTz).year).slice(-2);
    const ticketCode = formatTicketCode('E', currentYear, nextSeq);

    const operationId = generateUUID();

    // 2. Crear documento de Operación en /operations con operationType: 'expense'
    const opRef = doc(db, OPERATIONS_COLLECTION, operationId);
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
      items: [{
        id: params.conceptId || operationId,
        name: cleanConcept,
        quantity: 1,
        unitPrice: amount,
        subtotal: amount
      }],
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
        isExpense: true
      },
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
      createdBy: params.operatorId || 'administrador'
    };
    t.set(opRef, opDocData);

    // 3. Actualizar contador secuencial
    t.set(counterRef, {
      [seqKey]: nextSeq,
      complexId: targetId,
      updatedAt: serverTimestamp()
    }, { merge: true });

    // 4. Crear movimiento financiero único en /financial_movements por los pagos efectivamente desembolsados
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
      entityType: params.entityType || null
    });

    if (builtExpenseMov) {
      const movRef = doc(db, FINANCIAL_MOVEMENTS_COLLECTION, builtExpenseMov.movId);
      t.set(movRef, builtExpenseMov.movDocData);
    }

    // 5. Clave de idempotencia única por acto de pago/operación
    t.set(idemRef, {
      idempotencyKey: idemKey,
      complexId: targetId,
      operationId,
      ticketCode,
      amount,
      paymentMethod: builtExpenseMov?.paymentMethod || 'other',
      flow: 'expense',
      status: 'completed',
      movementId: builtExpenseMov?.movId || null,
      createdAt: serverTimestamp(),
      completedAt: serverTimestamp()
    });

    return {
      success: true,
      operationId,
      ticketCode,
      totalExpense: amount,
      totalPaid,
      amountPending,
      paymentStatus,
      alreadyProcessed: false as const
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
    paymentStatus: expenseResult.paymentStatus
  };
}


/**
 * Escucha los productos de venta del complejo activo.
 * Ignora ítems con catalogType: 'expense'.
 */
const sharedSubscribeProducts = createSharedSubscription<Product[]>((targetId, emit) => {
  const colRef = collection(db, PRODUCTS_COLLECTION);
  const q = query(colRef, where('complexId', '==', targetId));

  return onSnapshot(q, (snap) => {
    const list: Product[] = [];
    snap.forEach((d) => {
      const data = d.data();
      if (data.catalogType === 'expense') return;

      const rawBatches = Array.isArray(data.batches) ? data.batches : [];
      list.push({
        id: d.id,
        complexId: data.complexId || targetId,
        name: data.name || 'Sin nombre',
        categoryId: data.categoryId || '',
        categoryName: data.categoryName || data.categoryId || '',
        purchasePrice: Number(data.purchasePrice || 0),
        salePrice: Number(data.salePrice || 0),
        stock: Number(data.stock || 0),
        status: data.status === 'inactivo' ? 'inactivo' : 'activo',
        catalogType: 'sale',
        batches: rawBatches,
        createdAt: data.createdAt,
        updatedAt: data.updatedAt
      });
    });

    emit(list);
  }, (err) => {
    console.warn('[Firestore] Error escuchando productos:', err);
    emit([]);
  });
});

export function subscribeToProducts(
  complexId: string,
  cb: (products: Product[]) => void
): () => void {
  const targetId = String(complexId || '').trim();
  if (!targetId) {
    cb([]);
    return () => {};
  }
  return sharedSubscribeProducts(targetId, cb);
}

/**
 * Guarda o actualiza un producto en Firestore.
 * Si es nuevo, registra el movimiento de Stock Inicial en inventory_movements e inicializa tanda.
 * Si se modifican unidades manualmente, ajusta las tandas determinísticamente sin crear gastos.
 */
export async function saveProductInFirestore(
  complexId: string,
  product: Partial<Product>
): Promise<string> {
  const targetId = String(complexId || '').trim();
  if (!targetId) {
    throw new Error('complexId requerido para guardar producto.');
  }
  const colRef = collection(db, PRODUCTS_COLLECTION);
  const isNew = !product.id;
  const prodId = product.id || `prod_${Date.now()}`;
  const prodRef = doc(colRef, prodId);

  let existingData: any = null;
  if (!isNew) {
    const snap = await getDoc(prodRef);
    if (snap.exists()) {
      existingData = snap.data();
    }
  }

  const newStock = Number(product.stock !== undefined ? product.stock : (existingData?.stock || 0));
  const oldStock = existingData ? Number(existingData.stock || 0) : 0;
  const delta = newStock - oldStock;

  let resolvedComplexTz: string | null = null;
  const getComplexTz = async () => {
    if (!resolvedComplexTz) {
      resolvedComplexTz = await fetchComplexTimeZoneForSync(targetId);
    }
    return resolvedComplexTz;
  };

  // Manejo de tandas PEPS
  let batches: ProductBatch[] = Array.isArray(product.batches)
    ? [...product.batches]
    : (existingData && Array.isArray(existingData.batches) ? [...existingData.batches] : []);

  if (isNew && newStock > 0 && batches.length === 0) {
    batches.push({
      id: generateUUID(),
      quantity: newStock,
      initialQuantity: newStock,
      unitCost: Number(product.purchasePrice || 0),
      purchasePlace: 'Inventario inicial',
      createdAt: new Date().toISOString()
    });
  } else if (!isNew && delta !== 0 && !product.batches) {
    // Ajuste manual de stock desde formulario de datos:
    // Mantener la suma de tandas igual al nuevo stock
    if (batches.length === 0 && oldStock > 0) {
      batches.push({
        id: `batch_compat_${prodId.slice(0, 8)}`,
        quantity: oldStock,
        initialQuantity: oldStock,
        unitCost: Number(existingData?.purchasePrice || product.purchasePrice || 0),
        purchasePlace: 'Inventario inicial',
        createdAt: existingData?.createdAt || new Date().toISOString()
      });
    }

    if (delta > 0) {
      batches.push({
        id: generateUUID(),
        quantity: delta,
        initialQuantity: delta,
        unitCost: Number(product.purchasePrice || existingData?.purchasePrice || 0),
        purchasePlace: 'Ajuste manual',
        createdAt: new Date().toISOString()
      });
    } else {
      const complexTz = await getComplexTz();
      batches = reduceProductBatchesFifo(batches, Math.abs(delta), complexTz);
    }
  }

  const payload: any = {
    complexId: targetId,
    name: (product.name || existingData?.name || '').trim(),
    categoryId: (product.categoryId || existingData?.categoryId || '').trim(),
    categoryName: (product.categoryName || product.categoryId || existingData?.categoryId || '').trim(),
    purchasePrice: Number(product.purchasePrice !== undefined ? product.purchasePrice : (existingData?.purchasePrice || 0)),
    salePrice: Number(product.salePrice !== undefined ? product.salePrice : (existingData?.salePrice || 0)),
    stock: newStock,
    status: product.status || existingData?.status || 'activo',
    catalogType: product.catalogType || existingData?.catalogType || 'sale',
    batches,
    updatedAt: serverTimestamp()
  };

  if (isNew) {
    payload.createdAt = serverTimestamp();
  }

  await setDoc(prodRef, payload, { merge: true });

  const shouldLogInventoryMovement = (isNew && payload.stock > 0) || (!isNew && delta !== 0);
  const nowParts = shouldLogInventoryMovement
    ? getComplexNowParts(await getComplexTz())
    : null;
  const dateStr = nowParts?.ymd || '';
  const hoursStr = nowParts?.hhmm || '';

  if (isNew && payload.stock > 0) {
    try {
      const movRef = doc(collection(db, INVENTORY_MOVEMENTS_COLLECTION));
      await setDoc(movRef, {
        productId: prodId,
        complexId: targetId,
        type: 'initial',
        typeLabel: 'Stock inicial',
        quantity: Number(payload.stock),
        resultingStock: Number(payload.stock),
        date: dateStr,
        time: hoursStr,
        actorName: 'Administrador',
        notes: 'Carga inicial de producto',
        createdAt: serverTimestamp()
      });
    } catch (e) {
      console.warn('[Inventory] Error registrando stock inicial:', e);
    }
  } else if (!isNew && delta !== 0) {
    try {
      const movRef = doc(collection(db, INVENTORY_MOVEMENTS_COLLECTION));
      await setDoc(movRef, {
        productId: prodId,
        complexId: targetId,
        type: 'adjustment',
        typeLabel: 'Ajuste manual',
        quantity: delta,
        resultingStock: newStock,
        date: dateStr,
        time: hoursStr,
        actorName: 'Administrador',
        notes: 'Ajuste manual de inventario',
        createdAt: serverTimestamp()
      });
    } catch (e) {
      console.warn('[Inventory] Error registrando ajuste manual:', e);
    }
  }

  return prodId;
}

/**
 * Escucha el historial de movimientos de inventario de un producto dentro de un complejo
 */
export function subscribeToProductMovements(
  complexId: string,
  productId: string,
  cb: (movements: InventoryMovement[]) => void
): () => void {
  const cleanComplexId = String(complexId || '').trim();
  const cleanProductId = String(productId || '').trim();
  if (!cleanComplexId || !cleanProductId) {
    cb([]);
    return () => {};
  }
  const colRef = collection(db, INVENTORY_MOVEMENTS_COLLECTION);
  const q = query(
    colRef,
    where('complexId', '==', cleanComplexId),
    where('productId', '==', cleanProductId)
  );

  return onSnapshot(q, (snap) => {
    const list: InventoryMovement[] = [];
    snap.forEach((d) => {
      const data = d.data();
      if (data.complexId && data.complexId !== cleanComplexId) return;
      list.push({
        id: d.id,
        productId: data.productId,
        complexId: data.complexId || cleanComplexId,
        type: data.type || 'adjustment',
        typeLabel: data.typeLabel || 'Ajuste manual',
        quantity: Number(data.quantity || 0),
        resultingStock: Number(data.resultingStock || 0),
        date: data.date || '',
        time: data.time || '',
        actorName: data.actorName || 'Administrador',
        notes: data.notes || '',
        operationId: data.operationId,
        createdAt: data.createdAt
      });
    });

    const complexTz = resolveComplexTimeZoneForSync(cleanComplexId);
    list.sort((a, b) => {
      const tA = parseTemporalValue(a.createdAt || (a.date ? `${a.date} ${a.time || '00:00'}` : null), complexTz).utcMs ?? 0;
      const tB = parseTemporalValue(b.createdAt || (b.date ? `${b.date} ${b.time || '00:00'}` : null), complexTz).utcMs ?? 0;
      return tB - tA;
    });

    cb(list);
  }, (err) => {
    console.warn('[Firestore] Error escuchando movimientos:', err);
    cb([]);
  });
}

/**
 * Ajusta el stock de un producto manualmente y actualiza las tandas determinísticamente
 */
export async function adjustProductStockInFirestore(params: {
  complexId: string;
  productId: string;
  delta: number; // positivo (+X) o negativo (-X)
  type: 'restock' | 'adjustment' | string;
  typeLabel: string; // 'Reposición de stock' | 'Ajuste manual'
  notes?: string;
  actorName?: string;
}): Promise<number> {
  const targetId = String(params.complexId || '').trim();
  if (!targetId) {
    throw new Error('complexId requerido para ajustar stock.');
  }
  const prodRef = doc(db, PRODUCTS_COLLECTION, params.productId);
  const snap = await getDoc(prodRef);
  if (!snap.exists()) {
    throw new Error('Producto no encontrado');
  }

  const prodData = snap.data();
  const currentStock = Number(prodData.stock || 0);
  let newStock = Math.max(0, currentStock + params.delta);
  let batches: ProductBatch[] = Array.isArray(prodData.batches) ? [...prodData.batches] : [];

  if (params.delta < 0) {
    const fifoResult = consumeProductBatchesFifo(
      prodData,
      params.productId,
      Math.abs(params.delta)
    );
    newStock = fifoResult.newStock;
    batches = fifoResult.updatedBatches;
  } else {
    if (batches.length === 0 && currentStock > 0) {
      batches.push({
        id: `batch_compat_${params.productId.slice(0, 8)}`,
        quantity: currentStock,
        initialQuantity: currentStock,
        unitCost: Number(prodData.purchasePrice || 0),
        purchasePlace: 'Inventario inicial',
        createdAt: prodData.createdAt || new Date().toISOString()
      });
    }

    if (params.delta > 0) {
      batches.push({
        id: generateUUID(),
        quantity: params.delta,
        initialQuantity: params.delta,
        unitCost: Number(prodData.purchasePrice || 0),
        purchasePlace: 'Ajuste manual',
        createdAt: new Date().toISOString()
      });
    }
  }

  await updateDoc(prodRef, {
    stock: newStock,
    batches,
    updatedAt: serverTimestamp()
  });

  const complexTz = await fetchComplexTimeZoneForSync(targetId);
  const nowParts = getComplexNowParts(complexTz);
  const dateStr = nowParts.ymd;
  const hoursStr = nowParts.hhmm;

  const movRef = doc(collection(db, INVENTORY_MOVEMENTS_COLLECTION));
  await setDoc(movRef, {
    productId: params.productId,
    complexId: targetId,
    type: params.type,
    typeLabel: params.typeLabel,
    quantity: params.delta,
    resultingStock: newStock,
    date: dateStr,
    time: hoursStr,
    actorName: params.actorName || 'Administrador',
    notes: params.notes || '',
    createdAt: serverTimestamp()
  });

  return newStock;
}

/**
 * Registra una compra de mercadería de manera atómica, creando la tanda PEPS,
 * la operación de tipo expense, los movimientos financieros de pago y el movimiento de inventario.
 */
export async function registerMerchandisePurchaseInFirestore(params: {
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
}): Promise<{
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
    .map(p => ({
      amount: Math.max(0, Number(p.amount) || 0),
      paymentMethod: normalizeMonetaryPaymentMethod(p.paymentMethod || (p as any).method),
      idempotencyKey: p.idempotencyKey,
      notes: p.notes
    }))
    .filter((p): p is { amount: number; paymentMethod: FinancialPaymentMethod; idempotencyKey: string | undefined; notes: string | undefined } =>
      p.amount > 0 && p.paymentMethod !== null
    );
  const totalPaid = rawPayments.reduce((s, p) => s + p.amount, 0);

  if (totalPaid > totalPurchase + 0.01) {
    throw new Error(`El pago inicial ($${totalPaid.toLocaleString()}) no puede superar el total de la compra ($${totalPurchase.toLocaleString()}).`);
  }

  const amountPending = Math.max(0, totalPurchase - totalPaid);
  const paymentStatus: OperationPaymentStatus = 
    totalPaid >= totalPurchase && totalPurchase > 0 ? 'paid' : (totalPaid > 0 ? 'partial' : 'unpaid');

  const idemKey = params.idempotencyKey || `purchase_${params.productId}_${Date.now()}_${generateUUID().slice(0, 6)}`;
  const idemRef = doc(db, IDEMPOTENCY_COLLECTION, idemKey);

  const purchaseResult = await runTransaction(db, async (t) => {
    const prodRef = doc(db, PRODUCTS_COLLECTION, params.productId);
    const counterRef = doc(db, COMPLEX_COUNTERS_COLLECTION, targetId);
    const compRef = doc(db, COMPLEJOS_COLLECTION, targetId);

    const [existingIdemSnap, prodSnap, counterSnap, compSnap] = await Promise.all([
      t.get(idemRef),
      t.get(prodRef),
      t.get(counterRef),
      t.get(compRef)
    ]);

    if (existingIdemSnap.exists()) {
      const idemData = existingIdemSnap.data() as IdempotencyRecord;
      if (idemData.status === 'completed' && idemData.operationId) {
        const prodData = prodSnap.exists() ? prodSnap.data() : {};
        return {
          success: true,
          operationId: idemData.operationId,
          ticketCode: idemData.ticketCode || 'E-0000',
          totalPurchase,
          totalPaid,
          amountPending,
          newStock: Number(prodData.stock || 0),
          batches: Array.isArray(prodData.batches) ? prodData.batches : [],
          alreadyProcessed: true as const
        };
      }
      if (idemData.status === 'processing') {
        throw new Error('Compra en proceso por otra solicitud concurrente.');
      }
    }

    if (!prodSnap.exists()) {
      throw new Error('Producto no encontrado para registrar la compra.');
    }

    const prodData = prodSnap.data();
    const currentStock = Number(prodData.stock || 0);
    const newStock = currentStock + qty;

    let currentBatches: ProductBatch[] = Array.isArray(prodData.batches) ? [...prodData.batches] : [];
    if (currentBatches.length === 0 && currentStock > 0) {
      currentBatches.push({
        id: `batch_init_${params.productId.slice(0, 8)}`,
        quantity: currentStock,
        initialQuantity: currentStock,
        unitCost: Number(prodData.purchasePrice || 0),
        purchasePlace: 'Inventario inicial',
        createdAt: prodData.createdAt || new Date().toISOString()
      });
    }

    const complexTz = resolveComplexTimeZoneForSync(targetId, compSnap.exists() ? compSnap.data() : null);
    const nowParts = getComplexNowParts(complexTz);
    const counterData = counterSnap.exists() ? counterSnap.data() : {};
    const seqKey = 'expense_sequence';
    const currentSeq = Number(counterData[seqKey] || 0);
    const nextSeq = currentSeq + 1;
    const currentYear = String(nowParts.year).slice(-2);
    const ticketCode = formatTicketCode('E', currentYear, nextSeq);

    const operationId = generateUUID();
    const newBatchId = generateUUID();
    const cleanPurchasePlace = (params.expenseConceptName || params.purchasePlace || '').trim() || 'Proveedor';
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
      createdAt: new Date().toISOString()
    };
    currentBatches.push(newBatch);

    // 1. Crear documento de Operación en /operations
    const opRef = doc(db, OPERATIONS_COLLECTION, operationId);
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
      items: [{
        id: params.productId,
        name: prodData.name || 'Producto',
        quantity: qty,
        unitPrice: cost,
        subtotal: totalPurchase
      }],
      notes: params.notes || `Compra de mercadería · ${prodData.name} (${cleanPurchasePlace}${cleanExpenseCategory ? ` · ${cleanExpenseCategory}` : ''})`,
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
        batchId: newBatchId
      },
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
      createdBy: params.operatorId || 'administrador'
    };
    t.set(opRef, opDocData);

    // 2. Actualizar contador secuencial
    t.set(counterRef, {
      [seqKey]: nextSeq,
      complexId: targetId,
      updatedAt: serverTimestamp()
    }, { merge: true });

    // 3. Actualizar /products (stock, precio de compra y tandas)
    t.update(prodRef, {
      stock: newStock,
      purchasePrice: cost,
      batches: currentBatches,
      updatedAt: serverTimestamp()
    });

    // 4. Registrar movimiento de entrada en /inventory_movements
    const dateStr = nowParts.ymd;
    const hoursStr = nowParts.hhmm;
    const invMovRef = doc(collection(db, INVENTORY_MOVEMENTS_COLLECTION));
    t.set(invMovRef, {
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
      createdAt: serverTimestamp()
    });

    // 5. Crear movimiento financiero único en /financial_movements
    const builtPurchaseMov = buildSingleMovementPayload({
      payments: rawPayments,
      complexId: targetId,
      operationId,
      ticketCode,
      flow: 'expense',
      category: 'expense_payment',
      responsibleName: cleanPurchasePlace,
      operatorId: params.operatorId || 'administrador',
      notes: params.notes || `Pago compra mercadería · ${cleanPurchasePlace}${cleanExpenseCategory ? ` · ${cleanExpenseCategory}` : ''}`,
      idempotencyKey: idemKey,
      expenseCategoryId: cleanExpenseCategoryId,
      expenseCategoryName: cleanExpenseCategory || null,
      expenseConceptId: cleanExpenseConceptId,
      expenseConceptName: cleanPurchasePlace,
      entityId: cleanEntityId,
      entityName: cleanEntityName,
      entityType: cleanEntityType
    });

    if (builtPurchaseMov) {
      const movRef = doc(db, FINANCIAL_MOVEMENTS_COLLECTION, builtPurchaseMov.movId);
      t.set(movRef, builtPurchaseMov.movDocData);
    }

    // 6. Idempotencia única de la compra
    t.set(idemRef, {
      idempotencyKey: idemKey,
      complexId: targetId,
      operationId,
      amount: totalPurchase,
      paymentMethod: builtPurchaseMov?.paymentMethod || 'other',
      flow: 'expense',
      status: 'completed',
      movementId: builtPurchaseMov?.movId || null,
      ticketCode,
      createdAt: serverTimestamp(),
      completedAt: serverTimestamp()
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
      alreadyProcessed: false as const
    };
  });

  if (!(purchaseResult as any).alreadyProcessed) {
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
    batches: purchaseResult.batches
  };
}

/**
 * Elimina un producto. Si tiene ventas históricas, cambia su status a 'inactivo'
 * para preservar referencias e inmutabilidad histórica.
 */
export async function deleteProductInFirestore(
  productId: string,
  complexId: string
): Promise<void> {
  const targetId = String(complexId || '').trim();
  if (!targetId) {
    throw new Error('complexId requerido para eliminar producto.');
  }
  // Verificar si el producto tiene ventas históricas sin escanear colecciones completas:
  // 1) Caché / EntityStore primero (0 lecturas)
  let hasSales = false;
  const cachedTxs =
    sharedSubscribeTransactions.getCached(targetId) ??
    sharedEntityStore.listEntities<any>(targetId, 'transactions', undefined, { allowStale: true });
  if (Array.isArray(cachedTxs) && cachedTxs.length > 0) {
    hasSales = cachedTxs.some((tx: any) =>
      Array.isArray(tx.items) && tx.items.some((it: any) => it.productId === productId || it.id === productId)
    );
  }

  if (!hasSales) {
    const cachedOps =
      sharedSubscribeOperations.getCached(targetId) ??
      sharedEntityStore.listEntities<any>(targetId, 'operations', undefined, { allowStale: true });
    if (Array.isArray(cachedOps) && cachedOps.length > 0) {
      hasSales = cachedOps.some((op: any) =>
        Array.isArray(op.items) && op.items.some((it: any) => it.productId === productId || it.id === productId)
      );
    }
  }

  // 2) Si no se detectó en caché, consultar movimientos de inventario del producto acotados (limit(50))
  //    y, si el producto tiene >= 50 movimientos sin venta detectada en esa primera ventana, verificar ventas
  //    puntuales (type == 'sale' / 'pos_sale') y continuar con cursor por documentId sin nuevos índices.
  if (!hasSales) {
    const qInvMov = query(
      collection(db, INVENTORY_MOVEMENTS_COLLECTION),
      where('complexId', '==', targetId),
      where('productId', '==', productId),
      limit(50)
    );
    const invSnap = await getDocs(qInvMov);
    for (const d of invSnap.docs) {
      const mType = String(d.data()?.type || '').toLowerCase();
      if (mType === 'sale' || mType === 'pos_sale') {
        hasSales = true;
        break;
      }
    }

    if (!hasSales && invSnap.docs.length >= 50) {
      const [saleSnap, posSaleSnap] = await Promise.all([
        getDocs(
          query(
            collection(db, INVENTORY_MOVEMENTS_COLLECTION),
            where('complexId', '==', targetId),
            where('productId', '==', productId),
            where('type', '==', 'sale'),
            limit(1)
          )
        ),
        getDocs(
          query(
            collection(db, INVENTORY_MOVEMENTS_COLLECTION),
            where('complexId', '==', targetId),
            where('productId', '==', productId),
            where('type', '==', 'pos_sale'),
            limit(1)
          )
        ),
      ]);
      if (!saleSnap.empty || !posSaleSnap.empty) {
        hasSales = true;
      } else {
        const paginated = await paginateComplexCollectionByDocId({
          collectionName: INVENTORY_MOVEMENTS_COLLECTION,
          complexId: targetId,
          pageSize: 200,
          earlyStopMatch: (_docId, data) => {
            if (String(data?.productId || '') !== String(productId)) return false;
            const mType = String(data?.type || '').toLowerCase();
            return mType === 'sale' || mType === 'pos_sale';
          },
        });
        hasSales = paginated.matchedEarly;
      }
    }
  }

  const prodRef = doc(db, PRODUCTS_COLLECTION, productId);
  if (hasSales) {
    // Regla de Eliminación: cambiar status a 'inactivo'
    await updateDoc(prodRef, {
      status: 'inactivo',
      updatedAt: serverTimestamp()
    });
  } else {
    // Sin ventas: borrado definitivo
    await deleteDoc(prodRef);
  }
}

/**
 * Impacta la transacción de venta del POS en Firestore.
 * Delegada al motor transaccional unificado (createOperationWithInitialPayment) para
 * garantizar que la venta se registre en /operations y /financial_movements sin
 * doble descuento de stock ni fallbacks silenciosos que generen escrituras parciales.
 */
export async function executePOSSale(sale: {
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
}): Promise<string> {
  const targetId = String(sale.complexId || '').trim();
  if (!targetId) {
    throw new Error('complexId requerido para ejecutar venta POS.');
  }
  const saleIdemKey = sale.idempotencyKey || `pos_sale_${Date.now()}_${generateUUID().slice(0, 8)}`;

  // Separar cobros efectivos de asignación a fiado (cuenta corriente)
  const cashPayments = sale.payments.filter(p => p.method !== 'fiado' && Number(p.amount) > 0);
  const fiadoPayment = sale.payments.find(p => p.method === 'fiado' && Number(p.amount) > 0);
  const fiadoAmount = fiadoPayment ? Number(fiadoPayment.amount || 0) : 0;

  const resolvedName = resolveClientName(sale);
  const resolvedPhone = resolveClientPhone(sale);
  const rawId = sale.userId || sale.clientId;
  const hasClient = Boolean(rawId && String(rawId).trim() !== '' && String(rawId) !== '0' && String(rawId) !== 'anon') || resolvedName !== 'NN';
  const effectiveId = (rawId && String(rawId).trim() !== '' && String(rawId) !== '0' && String(rawId) !== 'anon') ? String(rawId) : null;

  const result = await createOperationWithInitialPayment({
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
    items: sale.items.map(it => ({
      productId: it.productId,
      name: it.name,
      quantity: Number(it.quantity || 1),
      unitPrice: Number(it.unitPrice || 0),
      subtotal: Number(it.subtotal || (Number(it.quantity || 1) * Number(it.unitPrice || 0)))
    })),
    initialPayments: cashPayments.map((p, idx) => ({
      amount: Number(p.amount),
      paymentMethod: (p.method === 'transferencia' ? 'transferencia' : (p.method === 'tarjeta' ? 'tarjeta' : 'efectivo')) as FinancialPaymentMethod,
      idempotencyKey: `${saleIdemKey}_pay_${idx}`,
      notes: `Cobro venta mostrador (${p.method})`
    })),
    assignToCurrentAccount: fiadoAmount > 0,
    customDebtAmount: fiadoAmount > 0 ? fiadoAmount : undefined
  });

  return result.ticketCode || result.operationId;
}

/**
 * Salda la deuda de un fiado en una transacción existente:
 * - Actualiza la transacción original cambiando su método de 'fiado' al nuevo método
 * - Cambia paymentStatus a 'paid'
 * - Resta el monto del campo debt del usuario en users/{userId}
 */
export async function settleFiadoTransaction(params: {
  transactionId: string;
  fiadoAmount: number;
  newMethod: 'efectivo' | 'transferencia' | 'tarjeta';
  userId?: string;
}): Promise<void> {
  const txRef = doc(db, TRANSACTIONS_COLLECTION, params.transactionId);
  const snap = await getDoc(txRef);
  if (!snap.exists()) {
    throw new Error('Transacción no encontrada');
  }

  const txData = snap.data();
  const currentPayments: TransactionPayment[] = Array.isArray(txData.payments) ? txData.payments : [];

  let replaced = false;
  const updatedPayments = currentPayments.map(p => {
    if (p.method === 'fiado' && !replaced) {
      replaced = true;
      return {
        method: params.newMethod,
        amount: p.amount
      };
    }
    return p;
  });

  if (!replaced) {
    updatedPayments.push({
      method: params.newMethod,
      amount: params.fiadoAmount
    });
  }

  const stillHasFiado = updatedPayments.some(p => p.method === 'fiado' && p.amount > 0);

  await updateDoc(txRef, {
    payments: updatedPayments,
    paymentStatus: stillHasFiado ? 'fiado' : 'paid',
    settledAt: serverTimestamp()
  });

  // Restar de la deuda del cliente si pertenece a la sede de la transacción
  const targetUserId = params.userId || txData.userId;
  if (targetUserId && params.fiadoAmount > 0) {
    try {
      const userRef = doc(db, USERS_COLLECTION, String(targetUserId));
      await runTransaction(db, async (t) => {
        const userSnap = await t.get(userRef);
        if (!userSnap.exists()) return;
        const uData = userSnap.data();
        const uOrigin = uData?.complexId;
        const txComplex = txData.complexId;
        if (!uOrigin || isSameComplex(uOrigin, txComplex)) {
          const currentDebt = Math.max(0, Number(uData?.debt || 0));
          t.update(userRef, {
            debt: Math.max(0, currentDebt - Number(params.fiadoAmount)),
            updatedAt: serverTimestamp()
          });
        }
      });
    } catch (err) {
      console.warn(`[Firestore] Error al restar deuda del usuario ${targetUserId}:`, err);
    }
  }
  if (txData?.complexId) {
    const cleanTxComplexId = String(txData.complexId).trim();
    patchFinanceEntityInCache(cleanTxComplexId, 'transactions', params.transactionId, {
      payments: updatedPayments,
      paymentStatus: stillHasFiado ? 'fiado' : 'paid',
    });
    invalidateFinanceCache(cleanTxComplexId, {
      collections: ['transactions'],
      operationIds: [params.transactionId],
      affectsPending: true,
      userIds: targetUserId ? [String(targetUserId)] : [],
      reason: 'settle_fiado_tx',
    });
  }
}

/**
 * Escucha las transacciones en tiempo real (/transactions) usando el campo canónico complexId.
 */
const sharedSubscribeTransactions = createSharedSubscription<any[]>((targetId, emit) => {
  const cleanId = String(targetId || '').trim();
  if (!cleanId) {
    emit([]);
    return () => {};
  }
  const colRef = collection(db, TRANSACTIONS_COLLECTION);
  const q1 = query(colRef, where('complexId', '==', cleanId));

  return onSnapshot(q1, (snap) => {
    const list: any[] = [];
    snap.forEach((d) => list.push({ id: d.id, ...d.data() }));
    list.sort((a, b) => getSortTimeMsForComplex(b, cleanId) - getSortTimeMsForComplex(a, cleanId));
    emit(list);
  }, (err) => {
    console.warn(`[Firestore] Error escuchando transacciones (complexId: ${cleanId}):`, err);
  });
});

export function getCachedTransactionsForComplex(complexId: string): any[] | undefined {
  const targetId = String(complexId || '').trim();
  if (!targetId) return undefined;
  return sharedSubscribeTransactions.getCached(targetId);
}

export function subscribeToTransactions(
  complexId: string,
  cb: (transactions: any[]) => void
): () => void {
  const targetId = String(complexId || '').trim();
  if (!targetId) {
    cb([]);
    return () => {};
  }
  return sharedSubscribeTransactions(targetId, cb);
}

// =========================================================================
// 3. MODELO FINANCIERO UNIFICADO TRANSACCIONAL (FASE 2 / ETAPA 2)
// =========================================================================

export function generateUUID(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0;
    const v = c === 'x' ? r : (r & 0x3) | 0x8;
    return v.toString(16);
  });
}

function getSequenceConfig(operationType: OperationType): { prefix: 'T' | 'B' | 'G' | 'D'; seqKey: 'pos_sale_sequence' | 'court_booking_sequence' | 'expense_sequence' | 'historical_debt_sequence' } {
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

/**
 * Crea una operación en Firestore de manera atómica con su cobro inicial optativo,
 * Crea una operación en Firestore de manera atómica con su cobro inicial optativo (simple o split),
 * control estricto de inventario (lecturas previas y descuento atómico), asignación de deuda a cuenta corriente
 * y numeración secuencial de tickets por complejo.
 * 
 * Regla de Oro: Todas las lecturas se ejecutan estrictamente antes de cualquier escritura.
 * Si el stock no alcanza o falla una validación, la transacción aborta sin escrituras parciales.
 */
export async function createOperationWithInitialPayment(
  params: CreateOperationParams
): Promise<OperationResult> {
  if (!params.complexId) {
    throw new Error('El ID de complejo (complexId) es obligatorio.');
  }

  const operationId = generateUUID();
  const opRef = doc(db, OPERATIONS_COLLECTION, operationId);
  const counterRef = doc(db, COMPLEX_COUNTERS_COLLECTION, params.complexId);

  // Normalizar pagos iniciales (soporta pago único o split payments), excluyendo métodos no monetarios
  const rawPayments = (params.initialPayments && params.initialPayments.length > 0
    ? params.initialPayments
    : (params.initialPayment ? [params.initialPayment] : [])
  )
    .map(p => ({
      amount: Math.max(0, Number(p.amount || 0)),
      paymentMethod: normalizeMonetaryPaymentMethod((p as any).paymentMethod || (p as any).method),
      idempotencyKey: p.idempotencyKey
    }))
    .filter((p): p is { amount: number; paymentMethod: FinancialPaymentMethod; idempotencyKey: string } =>
      p.amount > 0 && p.paymentMethod !== null
    );

  const opIdemRef = params.idempotencyKey
    ? doc(db, IDEMPOTENCY_COLLECTION, params.idempotencyKey)
    : null;

  const paymentIdemRefs = rawPayments
    .filter(p => Boolean(p.idempotencyKey))
    .map(p => ({ p, ref: doc(db, IDEMPOTENCY_COLLECTION, p.idempotencyKey) }));

  let resolvedParamUserId = (params.userId && String(params.userId).trim() !== '' && String(params.userId) !== '0')
    ? String(params.userId).trim()
    : '';
  if (!resolvedParamUserId || resolvedParamUserId.startsWith('derived_')) {
    const cachedMatch = findHiddenOrExistingClientInCache(params.complexId, {
      id: resolvedParamUserId,
      phone: params.userPhone,
      canonicalId: (params as any).canonicalId
    });
    if (cachedMatch?.id && !String(cachedMatch.id).startsWith('derived_')) {
      resolvedParamUserId = String(cachedMatch.id);
    }
  }
  const userRef = (resolvedParamUserId && !resolvedParamUserId.startsWith('derived_'))
    ? doc(db, USERS_COLLECTION, resolvedParamUserId)
    : null;
  const bookingRef = params.bookingId ? doc(db, BOOKINGS_COLLECTION, params.bookingId) : null;

  // Agrupar cantidades requeridas por producto para deduplicar lecturas de stock
  const productQuantities = new Map<string, number>();
  for (const it of (params.items || [])) {
    if (it.productId) {
      const qty = Number(it.quantity || 1);
      productQuantities.set(it.productId, (productQuantities.get(it.productId) || 0) + qty);
    }
  }

  let updatedBooking = false;
  let bookingDateForCache: string | null = null;
  const result = await runTransaction(db, async (t) => {
    // --- FASE 1: LECTURAS (TODAS ESTRICTAMENTE ANTES DE CUALQUIER ESCRITURA) ---
    const compRef = doc(db, COMPLEJOS_COLLECTION, params.complexId);
    const [counterSnap, compSnap, opIdemSnap, ...paymentIdemSnaps] = await Promise.all([
      t.get(counterRef),
      t.get(compRef),
      opIdemRef ? t.get(opIdemRef) : Promise.resolve(null),
      ...paymentIdemRefs.map(item => t.get(item.ref))
    ]);
    const userSnap = userRef ? await t.get(userRef) : null;
    const bookingSnap = bookingRef ? await t.get(bookingRef) : null;

    // Lectura previa obligatoria del stock de todos los productos
    const productSnaps = new Map<string, { snap: any; ref: any; requestedQty: number }>();
    for (const [prodId, reqQty] of productQuantities.entries()) {
      const prodRef = doc(db, PRODUCTS_COLLECTION, prodId);
      const snap = await t.get(prodRef);
      productSnaps.set(prodId, { snap, ref: prodRef, requestedQty: reqQty });
    }

    // --- FASE 2: VALIDACIONES Y CÁLCULOS DETERMINISTAS ---
    // 2.1 Verificación de idempotencia a nivel operación
    if (opIdemSnap && opIdemSnap.exists()) {
      const existingOpIdem = opIdemSnap.data() as IdempotencyRecord;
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
            alreadyProcessed: true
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

    // 2.2 Verificación de idempotencia a nivel pago individual
    for (let i = 0; i < paymentIdemSnaps.length; i++) {
      const pSnap = paymentIdemSnaps[i];
      const pItem = paymentIdemRefs[i].p;
      if (pSnap.exists()) {
        const existingPIdem = pSnap.data() as IdempotencyRecord;
        if (existingPIdem.status === 'completed') {
          const expectedAmt = existingPIdem.paymentMethod === 'mixed'
            ? rawPayments.reduce((s, p) => s + p.amount, 0)
            : Number(pItem.amount);
          const expectedMethod = existingPIdem.paymentMethod === 'mixed' ? 'mixed' : pItem.paymentMethod;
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
              alreadyProcessed: true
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

    // 2.3 Validación atómica de inventario y cálculo PEPS en memoria (sin lecturas nuevas)
    const fifoResultsMap = new Map<string, FifoConsumeResult>();
    for (const [prodId, { snap, requestedQty }] of productSnaps.entries()) {
      if (!snap.exists()) {
        const itName = params.items?.find(it => it.productId === prodId)?.name || prodId;
        throw new Error(`Producto '${itName}' no encontrado en el inventario.`);
      }
      const prodData = snap.data();
      const currentStock = Number(prodData.stock || 0);
      if (currentStock < requestedQty) {
        const itName = prodData.name || params.items?.find(it => it.productId === prodId)?.name || prodId;
        throw new Error(`Stock insuficiente para '${itName}'. Disponible: ${currentStock}, Solicitado: ${requestedQty}.`);
      }
      fifoResultsMap.set(prodId, consumeProductBatchesFifo(prodData, prodId, requestedQty));
    }

    // 2.4 Cálculos de saldos financieros
    const contractualAmount = Math.max(0, Number(params.contractualAmount) || 0);
    const totalInitialPayAmount = rawPayments.reduce((sum, p) => sum + p.amount, 0);
    
    if (totalInitialPayAmount > contractualAmount) {
      throw new Error(`El cobro inicial ($${totalInitialPayAmount}) no puede superar el monto contractual ($${contractualAmount}).`);
    }

    const balances = calculateFinancialBalances({
      contractualAmount,
      totalCollected: totalInitialPayAmount,
      totalRefunded: 0
    });

    // 2.5 Asignación de deuda a cuenta corriente ("Fiado")
    const assignCC = Boolean(params.assignToCurrentAccount && params.userId);
    const ccResult = calculateCurrentAccountAssignment(
      balances.amountPending,
      assignCC,
      params.customDebtAmount
    );
    const currentAccountDebtAmount = ccResult.assignedToCurrentAccount ? ccResult.debtToAssign : 0;

    // 2.6 Generación de código de ticket secuencial sin colisiones
    const complexTz = resolveComplexTimeZoneForSync(params.complexId, compSnap.exists() ? compSnap.data() : null);
    const nowParts = getComplexNowParts(complexTz);
    const { prefix, seqKey } = getSequenceConfig(params.operationType);
    const counterData = counterSnap.exists() ? counterSnap.data() : {};
    const currentSeq = Number(counterData[seqKey] || 0);
    const nextSeq = currentSeq + 1;
    const currentYear = String(nowParts.year).slice(-2);
    const ticketCode = formatTicketCode(prefix, currentYear, nextSeq);

    // --- FASE 3: ESCRITURAS ATÓMICAS (DESPUÉS DE TODAS LAS LECTURAS) ---
    // 3.1 Actualizar contador secuencial
    t.set(counterRef, {
      [seqKey]: nextSeq,
      complexId: params.complexId,
      updatedAt: serverTimestamp()
    }, { merge: true });

    // Determinar nombre y teléfono con la lógica unificada
    let resolvedUserName = resolveClientName(params);
    let resolvedUserPhone = resolveClientPhone(params);

    if (userSnap && userSnap.exists()) {
      const uData = userSnap.data();
      if (resolvedUserName === 'NN' && uData.name && !isGenericClientPlaceholder(uData.name)) {
        resolvedUserName = uData.name.trim();
      }
      if (!resolvedUserPhone && uData.phone) {
        resolvedUserPhone = String(uData.phone).trim();
      }
    }

    if (resolvedUserName === 'NN' && bookingSnap && bookingSnap.exists()) {
      const bData = bookingSnap.data();
      const bName = resolveClientName(bData);
      if (bName !== 'NN') {
        resolvedUserName = bName;
      }
      if (!resolvedUserPhone) {
        resolvedUserPhone = resolveClientPhone(bData);
      }
    }

    const effectiveUserId = (resolvedParamUserId && !resolvedParamUserId.startsWith('derived_'))
      ? resolvedParamUserId
      : (params.clientId && String(params.clientId).trim() !== '' && String(params.clientId) !== '0' ? String(params.clientId).trim() : null);

    const trackedIdempotencyKeys = Array.from(new Set(
      [params.idempotencyKey, ...rawPayments.map(p => p.idempotencyKey)].filter((k): k is string => Boolean(k))
    ));

    // 3.2 Crear documento de operación
    const opDocData: OperationDocument = {
      id: operationId,
      complexId: params.complexId,
      ticketCode,
      operationType: params.operationType,
      ...(params.bookingId ? { bookingId: params.bookingId } : {}),
      ...(params.legacySaleId ? { legacySaleId: params.legacySaleId } : {}),
      responsibleType: params.responsibleType || (effectiveUserId ? 'user' : 'anonymous'),
      userId: effectiveUserId,
      clientId: effectiveUserId,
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
      ...(trackedIdempotencyKeys.length > 0 ? {
        idempotencyKey: trackedIdempotencyKeys[0],
        idempotencyKeys: trackedIdempotencyKeys
      } : {}),
      items: (params.items || []).map(it => {
        const itemQty = Number(it.quantity || 1);
        const itemSubtotal = Number(it.subtotal || (itemQty * Number(it.unitPrice || 0)));
        const itemObj: any = {
          id: it.id || it.productId || generateUUID(),
          name: it.name,
          quantity: itemQty,
          unitPrice: Number(it.unitPrice || 0),
          subtotal: itemSubtotal
        };
        if (it.productId) {
          itemObj.productId = it.productId;
          const fifo = fifoResultsMap.get(it.productId);
          if (fifo) {
            const totalRequested = productQuantities.get(it.productId) || itemQty;
            const lineTotalCost = itemQty === totalRequested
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
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
      createdBy: params.operatorId
    };
    t.set(opRef, opDocData);

    // 3.3 Crear movimiento financiero único y registro único de idempotencia para cobros reales
    let movementCategory: FinancialMovementCategory = 'sale_collection';
    if (params.operationType === 'court_booking') {
      movementCategory = balances.paymentStatus === 'paid' ? 'booking_settlement' : 'booking_deposit';
    }
    const singleIdemKey = params.idempotencyKey || rawPayments[0]?.idempotencyKey || `${operationId}_mov`;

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
      idempotencyKey: singleIdemKey
    });

    const createdMovementIds: string[] = [];
    if (builtOpMov) {
      createdMovementIds.push(builtOpMov.movId);
      const movRef = doc(db, FINANCIAL_MOVEMENTS_COLLECTION, builtOpMov.movId);
      t.set(movRef, builtOpMov.movDocData);
    }

    // Registro único de idempotencia por operación/acto de pago apuntando al movId único
    if (opIdemRef && params.idempotencyKey) {
      t.set(opIdemRef, {
        idempotencyKey: params.idempotencyKey,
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
        createdAt: serverTimestamp(),
        completedAt: serverTimestamp()
      });
    } else if (builtOpMov && rawPayments[0]?.idempotencyKey) {
      const pIdemRef = doc(db, IDEMPOTENCY_COLLECTION, rawPayments[0].idempotencyKey);
      t.set(pIdemRef, {
        idempotencyKey: rawPayments[0].idempotencyKey,
        complexId: params.complexId,
        operationId,
        amount: builtOpMov.totalAmount,
        paymentMethod: builtOpMov.paymentMethod,
        flow: 'income',
        status: 'completed',
        movementId: builtOpMov.movId,
        ticketCode,
        createdAt: serverTimestamp(),
        completedAt: serverTimestamp()
      });
    }

    // 3.4 Descuento atómico de stock y registro inmutable de inventario con PEPS (FIFO)
    const dateStr = nowParts.ymd;
    const hoursStr = nowParts.hhmm;

    for (const [prodId, { ref: prodRef, requestedQty }] of productSnaps.entries()) {
      const fifoResult = fifoResultsMap.get(prodId)!;

      t.update(prodRef, {
        stock: fifoResult.newStock,
        batches: fifoResult.updatedBatches,
        updatedAt: serverTimestamp()
      } as any);

      const invMovRef = doc(collection(db, INVENTORY_MOVEMENTS_COLLECTION));
      t.set(invMovRef, {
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
        createdAt: serverTimestamp()
      });
    }

    // 3.5 Asignación de deuda en users/{userId}.debt y reactivación automática en el complejo activo si estaba oculto
    if (userRef) {
      if (userSnap && userSnap.exists()) {
        const uData = userSnap.data();
        const uOrigin = uData?.complexId;
        const isOwnOrigin = !uOrigin || isSameComplex(uOrigin, params.complexId);
        const userPatch: Record<string, any> = buildUserReactivationPatch(uData, params.complexId) || {};

        if (currentAccountDebtAmount > 0 && isOwnOrigin) {
          userPatch.debt = increment(currentAccountDebtAmount);
          userPatch.updatedAt = serverTimestamp();
        }

        if (Object.keys(userPatch).length > 0) {
          t.update(userRef, userPatch);
        }
      } else if (!userSnap && currentAccountDebtAmount > 0) {
        t.set(userRef, {
          debt: increment(currentAccountDebtAmount),
          updatedAt: serverTimestamp()
        }, { merge: true });
      }
    }

    // 3.6 Sincronizar documento de reserva si aplica
    if (bookingRef && bookingSnap && bookingSnap.exists()) {
      const bExistingData = bookingSnap.data();
      bookingDateForCache = resolveBookingCanonicalDateForCache(bExistingData);
      t.update(bookingRef, {
        paymentStatus: balances.paymentStatus,
        payment_status: balances.paymentStatus,
        deposit: totalInitialPayAmount,
        amount_paid: totalInitialPayAmount,
        updatedAt: serverTimestamp()
      });
      updatedBooking = true;
    }

    return {
      success: true,
      operationId,
      ticketCode,
      paymentStatus: balances.paymentStatus,
      amountPending: balances.amountPending,
      currentAccountDebtAmount,
      movementId: createdMovementIds[0] || null,
      movementIds: createdMovementIds
    };
  });

  if (!(result as any)?.alreadyProcessed && params.complexId) {
    const cleanOpComplexId = String(params.complexId).trim();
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
      userIds: resolvedParamUserId && !isSyntheticUserId(resolvedParamUserId) ? [resolvedParamUserId] : [],
      reason: 'operation_created',
    });
  }

  return result;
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

function isSyntheticUserId(uid?: string | null): boolean {
  if (!uid) return true;
  const s = String(uid).trim();
  return (
    !s ||
    s === '0' ||
    s.startsWith('derived_') ||
    s.startsWith('phone_') ||
    s.startsWith('player_') ||
    s.startsWith('host_')
  );
}

async function precheckOperationExists(
  opRef: ReturnType<typeof doc>,
  targetComplexId: string,
  operationId: string
): Promise<{ exists: boolean; opData: OperationDocument | null }> {
  const cachedOp = sharedEntityStore.getEntity<OperationDocument>(
    targetComplexId,
    'operations',
    String(operationId),
    { allowStale: true }
  );
  if (cachedOp) {
    return { exists: true, opData: cachedOp };
  }
  const cachedOps = sharedSubscribeOperations.getCached(targetComplexId);
  if (Array.isArray(cachedOps)) {
    const found = cachedOps.find(o => String(o.id) === String(operationId)) || null;
    return { exists: Boolean(found), opData: found };
  }
  try {
    const snap = await getDoc(opRef);
    return {
      exists: snap.exists(),
      opData: snap.exists() ? ({ id: snap.id, ...snap.data() } as OperationDocument) : null
    };
  } catch (err) {
    if (isPermissionDeniedError(err)) {
      // Under security rules without `resource == null` on get, reading a missing doc yields permission-denied
      return { exists: false, opData: null };
    }
    throw err;
  }
}

async function precheckUserDocAccessible(
  userId: string | null | undefined,
  targetComplexId: string
): Promise<boolean> {
  if (isSyntheticUserId(userId)) return false;
  const strUid = String(userId).trim();
  const cachedRaw = rawClientsByComplexMap.get(targetComplexId);
  if (cachedRaw && cachedRaw.has(strUid)) {
    return true;
  }
  try {
    const snap = await getDoc(doc(db, USERS_COLLECTION, strUid));
    return snap.exists();
  } catch (err) {
    if (isPermissionDeniedError(err)) {
      return false;
    }
    throw err;
  }
}

/**
 * Registra un cobro posterior sobre una operación existente.
 * Garantiza consistencia estricta: descuenta exactamente el importe correspondiente
 * de currentAccountDebtAmount de la operación y de users/{userId}.debt simultáneamente.
 */
export async function registerOperationPayment(
  params: RegisterOperationPaymentParams
): Promise<PaymentRegistrationResult> {
  if (!params.complexId || !params.operationId || !params.idempotencyKey) {
    throw new Error('complexId, operationId e idempotencyKey son obligatorios.');
  }

  const targetComplexId = String(params.complexId).trim();

  const normalizedMethod = normalizeMonetaryPaymentMethod(params.paymentMethod);
  if (!normalizedMethod || normalizedMethod === 'mixed') {
    throw new Error('Debe seleccionar un medio de pago monetario válido (Efectivo, Transferencia, Tarjeta o Mercado Pago).');
  }

  const idemRef = doc(db, IDEMPOTENCY_COLLECTION, params.idempotencyKey);
  const opRef = doc(db, OPERATIONS_COLLECTION, params.operationId);

  const preOp = await precheckOperationExists(opRef, targetComplexId, params.operationId);
  if (!preOp.exists) {
    throw new Error(`Operación '${params.operationId}' no encontrada.`);
  }

  const shouldCheckUserDebt = Boolean(
    preOp.opData &&
    Number(preOp.opData.currentAccountDebtAmount || 0) > 0 &&
    !isSyntheticUserId(preOp.opData.userId)
  );
  const canAccessUserDebt = shouldCheckUserDebt
    ? await precheckUserDocAccessible(preOp.opData?.userId, targetComplexId)
    : false;

  let updatedBooking = false;
  let opBookingId: string | null = null;
  let opUserId: string | null = null;
  let bookingDateForCache: string | null = null;
  try {
    const result = await runTransaction(db, async (t) => {
      // --- FASE 1: LECTURAS (TODAS ANTES DE CUALQUIER ESCRITURA) ---
      const idemSnap = await t.get(idemRef);
      const opSnap = await t.get(opRef);

      if (!opSnap.exists()) {
        throw new Error(`Operación '${params.operationId}' no encontrada.`);
      }

      const opData = opSnap.data() as OperationDocument;
      opBookingId = opData.bookingId ? String(opData.bookingId).trim() : null;
      opUserId = !isSyntheticUserId(opData.userId || opData.clientId)
        ? String(opData.userId || opData.clientId).trim()
        : null;
      const userRef = (opData.userId && Number(opData.currentAccountDebtAmount || 0) > 0 && canAccessUserDebt)
        ? doc(db, USERS_COLLECTION, String(opData.userId))
        : null;
      const bookingRef = opData.bookingId ? doc(db, BOOKINGS_COLLECTION, String(opData.bookingId)) : null;

      const userSnap = userRef ? await t.get(userRef) : null;
      const bookingSnap = bookingRef ? await t.get(bookingRef) : null;

      const isExpense = opData.operationType === 'expense' || opData.operationType === 'purchase';
      const movementFlow: 'income' | 'expense' = isExpense ? 'expense' : 'income';

      // --- FASE 2: VALIDACIONES Y CÁLCULOS DETERMINISTAS ---
      // 2.1 Validación de idempotencia
      const idemRecord = idemSnap.exists() ? (idemSnap.data() as IdempotencyRecord) : null;
      const idemVal = validateIdempotencyRequest(idemRecord, {
        complexId: targetComplexId,
        operationId: params.operationId,
        amount: params.amount,
        paymentMethod: normalizedMethod,
        flow: movementFlow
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
          alreadyProcessed: true
        };
      }
      if (idemVal.type === 'MISMATCH_ERROR') {
        throw new Error(idemVal.reason);
      }
      if (idemVal.type === 'IN_PROGRESS') {
        throw new Error('Cobro en proceso por otra solicitud concurrente.');
      }

      // 2.2 Validaciones de negocio sobre la operación
      const opComplex = opData.complexId;
      if (opComplex && !isSameComplex(opComplex, targetComplexId)) {
        throw new Error('La operación no pertenece al complejo activo.');
      }
      if (isJogoBillingOperation(opData)) {
        throw new Error('Los cobros de Jogo solo pueden ser registrados por la administración de Jogo.');
      }
      if (['cancelled_unpaid', 'cancelled_retained', 'fully_refunded'].includes(opData.paymentStatus)) {
        throw new Error(`No se pueden registrar cobros sobre una operación cancelada (${opData.paymentStatus}).`);
      }
      if (params.amount <= 0) {
        throw new Error('El importe a cobrar debe ser mayor a 0.');
      }
      if (opData.amountPending <= 0) {
        throw new Error('La operación ya se encuentra totalmente saldada.');
      }

      // 2.3 Cálculo de saldos y transición de estado
      const newTotalCollected = opData.totalCollected + params.amount;
      const balances = calculateFinancialBalances({
        contractualAmount: opData.contractualAmount,
        totalCollected: newTotalCollected,
        totalRefunded: opData.totalRefunded
      });

      const trans = validateStateTransition(opData.paymentStatus, balances.paymentStatus);
      if (!trans.valid) {
        throw new Error(trans.reason);
      }

      // 2.4 Consistencia estricta de cuenta corriente y deuda personal:
      // Si la operación tiene deuda asignada a CC, se reduce primero esa deuda
      let clearedDebt = 0;
      let remainingOpDebt = 0;
      if (opData.currentAccountDebtAmount > 0) {
        const clearing = calculateCurrentAccountClearing(opData.currentAccountDebtAmount, params.amount);
        clearedDebt = clearing.clearedDebtAmount;
        remainingOpDebt = clearing.remainingOperationDebt;
      }

      const category: FinancialMovementCategory = params.category || 
        (isExpense ? 'expense_payment' : (opData.operationType === 'court_booking' ? 'booking_settlement' : 'sale_collection'));

      // --- FASE 3: ESCRITURAS ATÓMICAS (DESPUÉS DE TODAS LAS LECTURAS) ---
      // 3.1 Registrar movimiento financiero único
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
        idempotencyKey: params.idempotencyKey
      });
      if (!builtPayMov) {
        throw new Error('El importe a cobrar debe ser mayor a 0.');
      }
      const movementId = builtPayMov.movId;
      const movRef = doc(db, FINANCIAL_MOVEMENTS_COLLECTION, movementId);
      t.set(movRef, builtPayMov.movDocData);

      // 3.2 Registrar clave de idempotencia completada
      t.set(idemRef, {
        idempotencyKey: params.idempotencyKey,
        complexId: targetComplexId,
        operationId: params.operationId,
        amount: params.amount,
        paymentMethod: builtPayMov.paymentMethod,
        flow: movementFlow,
        status: 'completed',
        movementId,
        createdAt: serverTimestamp(),
        completedAt: serverTimestamp()
      });

      // 3.3 Actualizar documento de operación
      t.update(opRef, {
        totalCollected: balances.totalCollected,
        netCollected: balances.netCollected,
        amountPending: balances.amountPending,
        paymentStatus: balances.paymentStatus,
        currentAccountDebtAmount: remainingOpDebt,
        idempotencyKeys: arrayUnion(params.idempotencyKey),
        updatedAt: serverTimestamp()
      });

      // 3.4 Reducir users/{userId}.debt exactamente por clearedDebt si aplica (con clamp >= 0)
      if (clearedDebt > 0 && userRef && userSnap && userSnap.exists()) {
        const uData = userSnap.data();
        const uOrigin = uData?.complexId;
        if (!uOrigin || isSameComplex(uOrigin, targetComplexId)) {
          const currentUserDebt = Math.max(0, Number(uData?.debt || 0));
          t.update(userRef, {
            debt: Math.max(0, currentUserDebt - clearedDebt),
            updatedAt: serverTimestamp()
          });
        }
      }

      // 3.5 Actualizar reserva asociada si existe
      if (bookingRef && bookingSnap && bookingSnap.exists()) {
        bookingDateForCache = resolveBookingCanonicalDateForCache(bookingSnap.data());
        t.update(bookingRef, {
          paymentStatus: balances.paymentStatus,
          payment_status: balances.paymentStatus,
          deposit: balances.totalCollected,
          amount_paid: balances.totalCollected,
          idempotencyKeys: arrayUnion(params.idempotencyKey),
          updatedAt: serverTimestamp()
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
      };
    });

    if (!(result as any)?.alreadyProcessed && targetComplexId) {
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
      handleFirestoreError(err, FirestoreOpType.WRITE, `${OPERATIONS_COLLECTION}/${params.operationId}`);
    }
    throw err;
  }
}

/**
 * Registra un abono directo a la deuda histórica acumulada en users/{userId}.debt sin ticket previo.
 * - No crea operaciones ni ventas ficticias (operationId = null).
 * - Utiliza exclusivamente la categoría canónica 'historical_debt_payment'.
 * - Rechaza estrictamente sobrepagos para evitar saldos negativos o excedentes no contabilizados.
 * - Descuenta atómicamente users/{userId}.debt y genera ticket de recibo consecutivo 'D-YY-XXXXXX'.
 */
export async function registerHistoricalDebtPayment(
  params: RegisterHistoricalDebtPaymentParams
): Promise<HistoricalDebtPaymentResult> {
  if (!params.complexId || !params.userId || !params.idempotencyKey) {
    throw new Error('complexId, userId e idempotencyKey son obligatorios.');
  }

  const normalizedMethod = normalizeMonetaryPaymentMethod(params.paymentMethod);
  if (!normalizedMethod || normalizedMethod === 'mixed') {
    throw new Error('Debe seleccionar un medio de pago monetario válido (Efectivo, Transferencia, Tarjeta o Mercado Pago).');
  }

  const idemRef = doc(db, IDEMPOTENCY_COLLECTION, params.idempotencyKey);
  const userRef = doc(db, USERS_COLLECTION, params.userId);
  const counterRef = doc(db, COMPLEX_COUNTERS_COLLECTION, params.complexId);

  const compRef = doc(db, COMPLEJOS_COLLECTION, params.complexId);

  const histResult = await runTransaction(db, async (t) => {
    // --- FASE 1: LECTURAS (TODAS ANTES DE CUALQUIER ESCRITURA) ---
    const [idemSnap, userSnap, counterSnap, compSnap] = await Promise.all([
      t.get(idemRef),
      t.get(userRef),
      t.get(counterRef),
      t.get(compRef)
    ]);

    // --- FASE 2: VALIDACIONES Y CÁLCULOS DETERMINISTAS ---
    // 2.1 Validación de idempotencia
    const idemRecord = idemSnap.exists() ? (idemSnap.data() as IdempotencyRecord) : null;
    const idemVal = validateIdempotencyRequest(idemRecord, {
      complexId: params.complexId,
      operationId: null,
      amount: params.amount,
      paymentMethod: normalizedMethod,
      flow: 'income'
    });

    if (idemVal.type === 'MATCH_COMPLETED') {
      const uDebt = userSnap.exists() ? Number(userSnap.data().debt || 0) : 0;
      return {
        success: true,
        movementId: idemVal.movementId,
        ticketCode: (idemRecord as any)?.ticketCode || '',
        userId: params.userId,
        clearedDebt: params.amount,
        remainingDebt: uDebt,
        alreadyProcessed: true
      };
    }
    if (idemVal.type === 'MISMATCH_ERROR') {
      throw new Error(idemVal.reason);
    }
    if (idemVal.type === 'IN_PROGRESS') {
      throw new Error('Abono en proceso por otra solicitud concurrente.');
    }

    // 2.2 Validación del cliente
    if (!userSnap.exists()) {
      throw new Error(`Cliente '${params.userId}' no encontrado.`);
    }

    const userData = userSnap.data();
    const currentDebt = Math.max(0, Number(userData.debt || 0));

    if (currentDebt <= 0) {
      throw new Error(`El cliente '${userData.name || params.userId}' no registra deuda pendiente.`);
    }

    // 2.3 Cálculo estricto de liquidación de deuda histórica (rechaza sobrepago)
    const settle = calculateHistoricalDebtSettlement(currentDebt, params.amount);
    if (!settle.valid) {
      throw new Error(settle.error);
    }

    // 2.4 Generación de código de recibo secuencial para abonos (Prefijo 'D')
    const complexTz = resolveComplexTimeZoneForSync(params.complexId, compSnap.exists() ? compSnap.data() : null);
    const counterData = counterSnap.exists() ? counterSnap.data() : {};
    const currentSeq = Number(counterData.historical_debt_sequence || 0);
    const nextSeq = currentSeq + 1;
    const currentYear = String(getComplexNowParts(complexTz).year).slice(-2);
    const ticketCode = formatTicketCode('D', currentYear, nextSeq);

    // --- FASE 3: ESCRITURAS ATÓMICAS (DESPUÉS DE TODAS LAS LECTURAS) ---
    // 3.1 Actualizar contador de abonos
    t.set(counterRef, {
      historical_debt_sequence: nextSeq,
      complexId: params.complexId,
      updatedAt: serverTimestamp()
    }, { merge: true });

    // 3.2 Crear movimiento financiero con categoría canónica 'historical_debt_payment' y operationId = null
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
      idempotencyKey: params.idempotencyKey
    });
    if (!builtHistMov) {
      throw new Error('El importe del abono debe ser mayor a 0.');
    }
    const movementId = builtHistMov.movId;
    const movRef = doc(db, FINANCIAL_MOVEMENTS_COLLECTION, movementId);
    t.set(movRef, builtHistMov.movDocData);

    // 3.3 Registrar clave de idempotencia completada
    t.set(idemRef, {
      idempotencyKey: params.idempotencyKey,
      complexId: params.complexId,
      operationId: null,
      amount: settle.clearedAmount,
      paymentMethod: builtHistMov.paymentMethod,
      flow: 'income',
      status: 'completed',
      movementId,
      ticketCode,
      createdAt: serverTimestamp(),
      completedAt: serverTimestamp()
    });

    // 3.4 Descontar deuda atómicamente de users/{userId}.debt con clamp >= 0
    t.update(userRef, {
      debt: Math.max(0, currentDebt - settle.clearedAmount),
      updatedAt: serverTimestamp()
    });

    return {
      success: true,
      movementId,
      ticketCode,
      userId: params.userId,
      clearedDebt: settle.clearedAmount,
      remainingDebt: settle.remainingDebt
    };
  });

  if (!histResult.alreadyProcessed) {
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

/**
 * Registra un ingreso o egreso manual desde Finanzas de manera 100% transaccional,
 * utilizando complex_counters, idempotency_keys e IDs deterministas sin addDoc sueltos.
 */
export async function executeManualFinanceTransaction(params: {
  complexId: string;
  type: 'income' | 'expense';
  amount: number;
  category: string;
  concept: string;
  description?: string;
  paymentMethod: string;
  operatorId?: string;
  idempotencyKey?: string;
}): Promise<{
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
    throw new Error('Debe seleccionar un medio de pago monetario válido (Efectivo, Transferencia, Tarjeta o Mercado Pago).');
  }

  const cleanConcept = (params.concept || '').trim() || (params.type === 'income' ? 'Ingreso manual' : 'Egreso manual');
  const cleanCategory = (params.category || '').trim() || (params.type === 'income' ? 'Otros Ingresos' : 'Gastos Generales');
  const cleanDescription = (params.description || '').trim();
  const idemKey = params.idempotencyKey || `manual_tx_${params.type}_${Date.now()}_${generateUUID().slice(0, 6)}`;
  const idemRef = doc(db, IDEMPOTENCY_COLLECTION, idemKey);

  const manualTxResult = await runTransaction(db, async (t) => {
    const counterRef = doc(db, COMPLEX_COUNTERS_COLLECTION, targetId);
    const compRef = doc(db, COMPLEJOS_COLLECTION, targetId);
    const [existingIdemSnap, counterSnap, compSnap] = await Promise.all([
      t.get(idemRef),
      t.get(counterRef),
      t.get(compRef)
    ]);

    if (existingIdemSnap.exists()) {
      const idemData = existingIdemSnap.data() as IdempotencyRecord;
      if (idemData.status === 'completed' && idemData.operationId) {
        return {
          success: true,
          operationId: idemData.operationId,
          movementId: idemData.movementId || '',
          ticketCode: idemData.ticketCode || '',
          alreadyProcessed: true as const
        };
      }
      if (idemData.status === 'processing') {
        throw new Error('Movimiento en proceso por otra solicitud concurrente.');
      }
    }

    const complexTz = resolveComplexTimeZoneForSync(targetId, compSnap.exists() ? compSnap.data() : null);
    const isIncome = params.type === 'income';
    const seqKey = isIncome ? 'pos_sale_sequence' : 'expense_sequence';
    const prefix = isIncome ? 'T' : 'E';
    const counterData = counterSnap.exists() ? counterSnap.data() : {};
    const nextSeq = Number(counterData[seqKey] || 0) + 1;
    const currentYear = String(getComplexNowParts(complexTz).year).slice(-2);
    const ticketCode = formatTicketCode(prefix, currentYear, nextSeq);

    const operationId = generateUUID();
    const opRef = doc(db, OPERATIONS_COLLECTION, operationId);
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
      items: [{
        id: operationId,
        name: cleanConcept,
        quantity: 1,
        unitPrice: amount,
        subtotal: amount
      }],
      notes: cleanDescription || `${cleanCategory}: ${cleanConcept}`,
      metadata: {
        isManual: true,
        category: cleanCategory,
        concept: cleanConcept,
        description: cleanDescription,
        isExpense: !isIncome
      },
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
      createdBy: params.operatorId || 'administrador'
    };
    t.set(opRef, cleanFirestoreDocument(opDocData));

    t.set(counterRef, {
      [seqKey]: nextSeq,
      complexId: targetId,
      updatedAt: serverTimestamp()
    }, { merge: true });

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
      expenseConceptName: !isIncome ? cleanConcept : undefined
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
        description: cleanDescription
      }
    };
    t.set(doc(db, FINANCIAL_MOVEMENTS_COLLECTION, builtMov.movId), cleanFirestoreDocument(movDocWithMeta));

    t.set(idemRef, {
      idempotencyKey: idemKey,
      complexId: targetId,
      operationId,
      ticketCode,
      amount,
      paymentMethod: builtMov.paymentMethod,
      flow: params.type,
      status: 'completed',
      movementId: builtMov.movId,
      createdAt: serverTimestamp(),
      completedAt: serverTimestamp()
    });

    return {
      success: true,
      operationId,
      movementId: builtMov.movId,
      ticketCode,
      alreadyProcessed: false as const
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
    ticketCode: manualTxResult.ticketCode
  };
}

/**
 * Cancela una operación aplicando la política de liquidación elegida (retención de seña o reintegro).
 * Si la operación tenía saldo impago asignado a cuenta corriente, lo extingue de users/{userId}.debt
 * para preservar la justicia contable (no exigir deuda por un servicio cancelado).
 */
export async function cancelOperationWithSettlement(
  params: CancelOperationParams
): Promise<{ success: boolean; paymentStatus: OperationPaymentStatus; refundMovementId?: string }> {
  const opRef = doc(db, OPERATIONS_COLLECTION, params.operationId);
  const idemRef = params.idempotencyKey ? doc(db, IDEMPOTENCY_COLLECTION, params.idempotencyKey) : null;

  let updatedBooking = false;
  let opBookingId: string | null = null;
  let opUserId: string | null = null;
  let bookingDateForCache: string | null = null;
  const result = await runTransaction(db, async (t) => {
    // --- FASE 1: LECTURAS ---
    const [opSnap, idemSnap] = await Promise.all([
      t.get(opRef),
      idemRef ? t.get(idemRef) : Promise.resolve(null)
    ]);

    if (!opSnap.exists()) {
      throw new Error(`Operación '${params.operationId}' no encontrada.`);
    }

    const opData = opSnap.data() as OperationDocument;
    opBookingId = opData.bookingId ? String(opData.bookingId).trim() : null;
    opUserId = !isSyntheticUserId(opData.userId || opData.clientId)
      ? String(opData.userId || opData.clientId).trim()
      : null;
    if (idemSnap && idemSnap.exists() && idemSnap.data()?.status === 'completed') {
      return {
        success: true,
        paymentStatus: opData.paymentStatus,
        refundMovementId: idemSnap.data()?.movementId,
        alreadyProcessed: true as const
      };
    }

    const userRef = opData.userId ? doc(db, USERS_COLLECTION, opData.userId) : null;
    const bookingRef = opData.bookingId ? doc(db, BOOKINGS_COLLECTION, opData.bookingId) : null;

    const [userSnap, bookingSnap] = await Promise.all([
      userRef ? t.get(userRef) : Promise.resolve(null),
      bookingRef ? t.get(bookingRef) : Promise.resolve(null)
    ]);

    // Lectura de complejo y locks multi-día si corresponde a una reserva
    let lockEntries: Array<{ ref: ReturnType<typeof doc>; snap: any }> = [];
    let resolvedCompData: Record<string, any> | null = null;
    if (opData.bookingId && bookingSnap && bookingSnap.exists()) {
      const bData = bookingSnap.data();
      bookingDateForCache = resolveBookingCanonicalDateForCache(bData);
      const normalizedComplexId = String(bData.complexId || params.complexId || '').trim();
      const courtId = String(bData.courtId || bData.court_id || 'c_1');
      if (normalizedComplexId && courtId) {
        const compSnap = await t.get(doc(db, COMPLEJOS_COLLECTION, normalizedComplexId));
        const compData = compSnap.exists() ? compSnap.data() : null;
        resolvedCompData = compData;
        const schedule = normalizeComplexSchedule(compData);
        const affectedCourts = getOverlappingCourtIdsFromList(compData, courtId);
        const calendarDates = resolveLockCalendarDatesForBooking(bData, schedule);
        const descriptors = buildLockDescriptors(normalizedComplexId, affectedCourts, calendarDates);
        const lockRefs = descriptors.map((d) =>
          doc(db, BOOKING_LOCKS_COLLECTION, d.lockKey)
        );
        const lockSnaps = await Promise.all(lockRefs.map(ref => t.get(ref)));
        lockEntries = lockRefs.map((ref, idx) => ({ ref, snap: lockSnaps[idx] }));
      }
    }

    // Lectura de productos si corresponde a una venta POS o compra para revertir stock atómicamente
    const isPosSale = opData.operationType === 'pos_sale' || (opData.operationType as string) === 'sale';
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
        const pRef = doc(db, PRODUCTS_COLLECTION, pId);
        const pSnap = await t.get(pRef);
        return { pId, qty, ref: pRef, snap: pSnap };
      })
    );
    if (!resolvedCompData && productEntries.length > 0 && params.complexId) {
      const compSnap = await t.get(doc(db, COMPLEJOS_COLLECTION, params.complexId));
      resolvedCompData = compSnap.exists() ? compSnap.data() : null;
    }

    // --- FASE 2: VALIDACIONES Y CÁLCULOS DETERMINISTAS ---
    if ((opData as any)?.createdSource === 'jogo' || (bookingSnap && bookingSnap.exists() && bookingSnap.data()?.createdSource === 'jogo')) {
      throw new Error('Las reservas generadas por Jogo no pueden cancelarse ni eliminarse desde el complejo.');
    }
    if (opData.complexId !== params.complexId) {
      throw new Error('La operación no pertenece al complejo activo.');
    }
    if (['cancelled_unpaid', 'cancelled_retained', 'fully_refunded'].includes(opData.paymentStatus)) {
      throw new Error(`La operación ya está cancelada (${opData.paymentStatus}).`);
    }

    let refundAmount = 0;
    let retainDepositOnCancel = true;

    if (params.policy === 'retain_deposit') {
      refundAmount = 0;
      retainDepositOnCancel = true;
    } else if (params.policy === 'refund_deposit') {
      refundAmount = opData.totalCollected;
      retainDepositOnCancel = false;
    } else if (params.policy === 'partial_refund') {
      refundAmount = Math.max(0, Number(params.refundAmount) || 0);
      if (refundAmount > opData.totalCollected) {
        throw new Error(`El importe a devolver ($${refundAmount}) no puede superar lo cobrado ($${opData.totalCollected}).`);
      }
      retainDepositOnCancel = opData.totalCollected > refundAmount;
    }

    const refundMethod = refundAmount > 0
      ? (normalizeMonetaryPaymentMethod(params.refundPaymentMethod || 'cash') || 'cash')
      : 'cash';

    const balances = calculateFinancialBalances({
      contractualAmount: opData.contractualAmount,
      totalCollected: opData.totalCollected,
      totalRefunded: refundAmount,
      isCancelled: true,
      retainDepositOnCancel
    });

    const trans = validateStateTransition(opData.paymentStatus, balances.paymentStatus);
    if (!trans.valid) {
      throw new Error(trans.reason);
    }

    // Extinción de deuda pendiente fiada si la operación se cancela
    const debtToExtinguish = opData.currentAccountDebtAmount > 0 ? opData.currentAccountDebtAmount : 0;

    // --- FASE 3: ESCRITURAS ATÓMICAS ---
    // 3.1 Actualizar operación
    t.update(opRef, {
      totalRefunded: balances.totalRefunded,
      netCollected: balances.netCollected,
      retainedAmount: balances.retainedAmount,
      amountPending: 0,
      paymentStatus: balances.paymentStatus,
      currentAccountDebtAmount: 0,
      ...(params.idempotencyKey ? { idempotencyKeys: arrayUnion(params.idempotencyKey) } : {}),
      notes: params.notes ? `${opData.notes ? opData.notes + ' | ' : ''}Cancelación: ${params.notes}` : opData.notes,
      updatedAt: serverTimestamp()
    });

    // 3.2 Si hay reintegro monetario, emitir movimiento de egreso
    let refundMovementId: string | undefined = undefined;
    if (refundAmount > 0) {
      refundMovementId = generateUUID();
      const refundMovRef = doc(db, FINANCIAL_MOVEMENTS_COLLECTION, refundMovementId);
      const refundMovData: FinancialMovementDocument = {
        id: refundMovementId,
        complexId: params.complexId,
        operationId: params.operationId,
        ...(opData.bookingId ? { bookingId: opData.bookingId } : {}),
        ticketCode: opData.ticketCode,
        idempotencyKey: params.idempotencyKey || generateUUID(),
        flow: 'expense',
        category: 'refund',
        amount: refundAmount,
        paymentMethod: refundMethod,
        effectiveDate: serverTimestamp(),
        userId: opData.userId || null,
        responsibleName: opData.userName,
        clearedCurrentAccountDebt: 0,
        notes: `Reintegro por cancelación: ${params.notes || ''}`,
        operatorId: params.operatorId,
        createdAt: serverTimestamp()
      };
      t.set(refundMovRef, refundMovData);

      if (idemRef) {
        t.set(idemRef, {
          idempotencyKey: params.idempotencyKey,
          complexId: params.complexId,
          operationId: params.operationId,
          amount: refundAmount,
          paymentMethod: refundMethod,
          flow: 'expense',
          status: 'completed',
          movementId: refundMovementId,
          createdAt: serverTimestamp(),
          completedAt: serverTimestamp()
        });
      }
    } else if (idemRef) {
      t.set(idemRef, {
        idempotencyKey: params.idempotencyKey,
        complexId: params.complexId,
        operationId: params.operationId,
        amount: 0,
        paymentMethod: 'other',
        flow: 'expense',
        status: 'completed',
        createdAt: serverTimestamp(),
        completedAt: serverTimestamp()
      });
    }

    // 3.3 Si había deuda fiada sin cobrar, descontarla de users/{userId}.debt con clamp >= 0
    if (debtToExtinguish > 0 && userRef && userSnap && userSnap.exists()) {
      const uData = userSnap.data();
      const uOrigin = uData?.complexId;
      if (!uOrigin || isSameComplex(uOrigin, params.complexId)) {
        const currentUserDebt = Math.max(0, Number(uData?.debt || 0));
        t.update(userRef, {
          debt: Math.max(0, currentUserDebt - debtToExtinguish),
          updatedAt: serverTimestamp()
        });
      }
    }

    // 3.4 Sincronizar estado de reserva y liberar locks atómicamente dentro de la transacción
    if (bookingRef && bookingSnap && bookingSnap.exists()) {
      t.update(bookingRef, {
        status: 'cancelado',
        cancelledSource: 'complejo',
        paymentStatus: balances.paymentStatus,
        payment_status: balances.paymentStatus,
        retainedAmount: balances.retainedAmount,
        totalRefunded: balances.totalRefunded,
        ...(params.idempotencyKey ? { idempotencyKeys: arrayUnion(params.idempotencyKey) } : {}),
        cancelledAt: serverTimestamp(),
        updatedAt: serverTimestamp()
      });
      updatedBooking = true;

      for (const entry of lockEntries) {
        if (entry.snap.exists()) {
          const bMap = { ...(entry.snap.data().bookings || {}) };
          if (bMap[opData.bookingId!]) {
            delete bMap[opData.bookingId!];
            t.update(entry.ref, {
              bookings: bMap,
              updatedAt: serverTimestamp()
            });
          }
        }
      }
    }

    // 3.5 Restaurar/revertir inventario PEPS si se cancela una venta POS o una compra
    const cancelComplexTz = resolveComplexTimeZoneForSync(params.complexId, resolvedCompData);
    const nowParts = getComplexNowParts(cancelComplexTz);
    const dateStr = nowParts.ymd;
    const hoursStr = nowParts.hhmm;

    for (const pEntry of productEntries) {
      if (!pEntry.snap.exists()) continue;
      const pData = pEntry.snap.data();
      if (isPosSale) {
        const restored = restoreProductBatches(pData, pEntry.pId, pEntry.qty, () => generateUUID());
        t.update(pEntry.ref, {
          stock: restored.newStock,
          batches: restored.updatedBatches,
          updatedAt: serverTimestamp()
        });
        const invMovRef = doc(collection(db, INVENTORY_MOVEMENTS_COLLECTION));
        t.set(invMovRef, {
          productId: pEntry.pId,
          complexId: params.complexId,
          type: 'restock',
          typeLabel: 'Ajuste por cancelación',
          quantity: pEntry.qty,
          resultingStock: restored.newStock,
          date: dateStr,
          time: hoursStr,
          actorName: params.operatorId || 'Administrador',
          notes: `Cancelación venta · Ticket ${opData.ticketCode}`,
          operationId: params.operationId,
          createdAt: serverTimestamp()
        });
      } else if (isPurchase) {
        const currentStock = Math.max(0, Number(pData.stock || 0));
        const newStock = Math.max(0, currentStock - pEntry.qty);
        const existingBatches: ProductBatch[] = Array.isArray(pData.batches) ? pData.batches : [];
        const filteredBatches = existingBatches.filter(b => b.operationId !== params.operationId);
        t.update(pEntry.ref, {
          stock: newStock,
          batches: filteredBatches,
          updatedAt: serverTimestamp()
        });
        const invMovRef = doc(collection(db, INVENTORY_MOVEMENTS_COLLECTION));
        t.set(invMovRef, {
          productId: pEntry.pId,
          complexId: params.complexId,
          type: 'adjustment',
          typeLabel: 'Anulación compra',
          quantity: -pEntry.qty,
          resultingStock: newStock,
          date: dateStr,
          time: hoursStr,
          actorName: params.operatorId || 'Administrador',
          notes: `Cancelación compra · Ticket ${opData.ticketCode}`,
          operationId: params.operationId,
          createdAt: serverTimestamp()
        });
      }
    }

    return {
      success: true,
      paymentStatus: balances.paymentStatus,
      refundMovementId,
      retainedAmount: balances.retainedAmount,
      totalRefunded: balances.totalRefunded,
    };
  });

  if (params.complexId && !(result as any)?.alreadyProcessed) {
    const cleanCancelComplexId = String(params.complexId).trim();
    patchFinanceEntityInCache(cleanCancelComplexId, 'operations', params.operationId, {
      totalRefunded: (result as any).totalRefunded,
      retainedAmount: (result as any).retainedAmount,
      amountPending: 0,
      paymentStatus: result.paymentStatus,
      currentAccountDebtAmount: 0,
    });
    if (updatedBooking && opBookingId) {
      patchBookingsInCache(cleanCancelComplexId, [
        {
          id: opBookingId,
          patch: {
            status: 'cancelado',
            cancelledSource: 'complejo',
            paymentStatus: result.paymentStatus,
            payment_status: result.paymentStatus,
            retainedAmount: (result as any).retainedAmount,
            totalRefunded: (result as any).totalRefunded,
          },
        },
      ]);
      invalidateBookingsCache(cleanCancelComplexId, {
        ...(bookingDateForCache
          ? { range: { startDate: bookingDateForCache, endDate: bookingDateForCache } }
          : {}),
        bookingIds: [opBookingId],
        createdSource: 'complejo',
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
    invalidateFinanceCache(cleanCancelComplexId, {
      collections: ['operations', 'financial_movements'],
      operationIds: [params.operationId],
      ...(opBookingId ? { bookingIds: [opBookingId] } : {}),
      timeWindowMs: { startMs: nowMs - 86400000, endMs: nowMs + 86400000 },
      affectsPending: true,
      userIds: opUserId ? [opUserId] : [],
      reason: 'cancel_operation',
    });
  }

  return result;
}

/**
 * Escucha en tiempo real las operaciones de un complejo ordenadas cronológicamente usando complexId.
 */
const sharedSubscribeOperations = createSharedSubscription<OperationDocument[]>((targetId, emit) => {
  const cleanId = String(targetId || '').trim();
  if (!cleanId) {
    emit([]);
    return () => {};
  }
  const colRef = collection(db, OPERATIONS_COLLECTION);
  const q1 = query(colRef, where('complexId', '==', cleanId));

  return onSnapshot(q1, (snap) => {
    const list: OperationDocument[] = [];
    snap.forEach((d) => list.push({ id: d.id, ...d.data() } as OperationDocument));
    list.sort((a, b) => getSortTimeMsForComplex(b, cleanId) - getSortTimeMsForComplex(a, cleanId));
    emit(list);
  }, (err) => {
    console.warn(`[Firestore] Error escuchando operaciones (complexId: ${cleanId}):`, err);
  });
});

export function getCachedOperationsForComplex(complexId: string): OperationDocument[] | undefined {
  const targetId = String(complexId || '').trim();
  if (!targetId) return undefined;
  return sharedSubscribeOperations.getCached(targetId);
}

export function subscribeToOperations(
  complexId: string,
  cb: (operations: OperationDocument[]) => void
): () => void {
  const targetId = String(complexId || '').trim();
  if (!targetId) {
    cb([]);
    return () => {};
  }
  return sharedSubscribeOperations(targetId, cb);
}

/**
 * Escucha en tiempo real los movimientos de caja (/financial_movements) de un complejo usando complexId.
 */
const sharedSubscribeFinancialMovements = createSharedSubscription<FinancialMovementDocument[]>((targetId, emit) => {
  const cleanId = String(targetId || '').trim();
  if (!cleanId) {
    emit([]);
    return () => {};
  }
  const colRef = collection(db, FINANCIAL_MOVEMENTS_COLLECTION);
  const q1 = query(colRef, where('complexId', '==', cleanId));

  return onSnapshot(q1, (snap) => {
    const list: FinancialMovementDocument[] = [];
    snap.forEach((d) => list.push({ id: d.id, ...d.data() } as FinancialMovementDocument));
    list.sort((a, b) => getSortTimeMsForComplex(b, cleanId) - getSortTimeMsForComplex(a, cleanId));
    emit(list);
  }, (err) => {
    console.warn(`[Firestore] Error escuchando movimientos (complexId: ${cleanId}):`, err);
  });
});

export function getCachedFinancialMovementsForComplex(complexId: string): FinancialMovementDocument[] | undefined {
  const targetId = String(complexId || '').trim();
  if (!targetId) return undefined;
  return sharedSubscribeFinancialMovements.getCached(targetId);
}

export function subscribeToFinancialMovements(
  complexId: string,
  cb: (movements: FinancialMovementDocument[]) => void
): () => void {
  const targetId = String(complexId || '').trim();
  if (!targetId) {
    cb([]);
    return () => {};
  }
  return sharedSubscribeFinancialMovements(targetId, cb);
}

/**
 * Elimina definitivamente cualquier registro financiero (operación, movimiento o reserva)
 * revirtiendo stock, deudas de cuenta corriente y borrando de todas las colecciones vinculadas sin dejar rastros.
 */
export async function permanentlyDeleteFinancialRecordInFirestore(params: {
  complexId: string;
  operationId?: string | null;
  movementId?: string | null;
  bookingId?: string | null;
  isLegacyTransaction?: boolean;
}): Promise<{ success: boolean }> {
  let opId = params.operationId ? String(params.operationId).trim() : null;
  const movId = params.movementId ? String(params.movementId).trim() : null;
  let bId = params.bookingId ? String(params.bookingId).trim() : null;
  const trackedIdemKeys = new Set<string>();

  // 1. Si se invocó desde un movimiento, leer primero el documento para extraer operationId y bookingId
  let movDocData: any = null;
  let movExists = false;
  if (movId) {
    const mSnap = await getDoc(doc(db, FINANCIAL_MOVEMENTS_COLLECTION, movId));
    if (mSnap.exists()) {
      movExists = true;
      movDocData = mSnap.data();
      if (movDocData.idempotencyKey) trackedIdemKeys.add(String(movDocData.idempotencyKey));
      if (!opId && movDocData.operationId) {
        opId = String(movDocData.operationId).trim();
      }
      if (!bId && movDocData.bookingId) {
        bId = String(movDocData.bookingId).trim();
      }
    }
  }

  // 2. Si se tiene operationId, leer los datos del documento de operación o transacción
  let opDocData: any = null;
  let opDocExists = false;
  let txDocExists = false;
  if (opId) {
    const [opSnap, txSnap] = await Promise.all([
      getDoc(doc(db, OPERATIONS_COLLECTION, opId)),
      getDoc(doc(db, TRANSACTIONS_COLLECTION, opId))
    ]);
    opDocExists = opSnap.exists();
    txDocExists = txSnap.exists();
    if (opSnap.exists()) {
      opDocData = opSnap.data();
    } else if (txSnap.exists()) {
      opDocData = txSnap.data();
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

  // 3. Resolución unificada de ID de Reserva de Cancha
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
    (opDocData && (
      opDocData.bookingId ||
      opDocData.operationType === 'court_booking' ||
      opDocData.operationType === 'booking'
    )) ||
    (movDocData && (
      movDocData.category === 'Alquiler de Cancha' && (movDocData.bookingId || movDocData.operationId)
    ))
  );

  // CASO A — Corresponde a una Reserva de Cancha: eliminación total en cascada
  if (isOpBookingType) {
    const finalBookingId = resolvedBookingId || opDocData?.bookingId || movDocData?.bookingId || opId?.replace('-booking', '');
    if (finalBookingId) {
      await permanentlyDeleteBookingInFirestore(finalBookingId);
      const targetDelComplex = String(params.complexId || movDocData?.complexId || opDocData?.complexId || '').trim();
      const wasAlreadyCoveredByBookingCascade = Boolean(
        movId &&
        movDocData &&
        (String(movDocData.bookingId || '').trim() === String(finalBookingId) ||
          String(movDocData.operationId || '').trim() === `${finalBookingId}-booking`)
      );

      // Si la reserva ya había sido eliminada previamente (huérfanos remanentes), limpiar el movimiento/operación remanente
      if (movId && movExists) {
        const remainingMovSnap = await getDoc(doc(db, FINANCIAL_MOVEMENTS_COLLECTION, movId));
        if (remainingMovSnap.exists() || !wasAlreadyCoveredByBookingCascade) {
          if (remainingMovSnap.exists()) {
            await deleteDoc(remainingMovSnap.ref);
          }
        }
      }
      const effectiveOrphanOpId = opId || (movDocData?.operationId ? String(movDocData.operationId).trim() : null);
      if (effectiveOrphanOpId && (opDocExists || txDocExists)) {
        const [remOpSnap, remTxSnap] = await Promise.all([
          opDocExists ? getDoc(doc(db, OPERATIONS_COLLECTION, effectiveOrphanOpId)) : Promise.resolve(null),
          txDocExists ? getDoc(doc(db, TRANSACTIONS_COLLECTION, effectiveOrphanOpId)) : Promise.resolve(null),
        ]);
        if (remOpSnap && remOpSnap.exists()) {
          await deleteDoc(remOpSnap.ref);
        }
        if (remTxSnap && remTxSnap.exists()) {
          await deleteDoc(remTxSnap.ref);
        }
      }

      if (targetDelComplex) {
        deleteBookingFromCache(targetDelComplex, String(finalBookingId), {
          reason: 'booking_record_deleted',
        });
        if (effectiveOrphanOpId) {
          deleteFinanceEntityFromCache(targetDelComplex, 'operations', effectiveOrphanOpId, 'booking_record_deleted');
          deleteFinanceEntityFromCache(targetDelComplex, 'transactions', effectiveOrphanOpId, 'booking_record_deleted');
        }
        if (movId) {
          deleteFinanceEntityFromCache(targetDelComplex, 'financial_movements', movId, 'booking_record_deleted');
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
  const targetComplexId = String(opDocData?.complexId || movDocData?.complexId || params.complexId || '').trim();

  // B.1. Recolectar primero todos los documentos dependientes a eliminar (propagando fallos de índice/permiso/red antes de revertir stock o deuda)
  const deleteRefsByPath = new Map<string, any>();
  const deletedFmIds = new Set<string>();
  const deletedTxIds = new Set<string>();
  const anchorRefs: any[] = [];
  const subDocRefs: any[] = [];

  const queueSubRef = (ref: any) => {
    const key = ref?.path;
    if (!key || deleteRefsByPath.has(key)) return;
    deleteRefsByPath.set(key, ref);
    subDocRefs.push(ref);
  };
  const queueAnchorRef = (ref: any) => {
    const key = ref?.path;
    if (!key || deleteRefsByPath.has(key)) return;
    deleteRefsByPath.set(key, ref);
    anchorRefs.push(ref);
  };

  if (effectiveOpId) {
    if (opDocExists) {
      queueAnchorRef(doc(db, OPERATIONS_COLLECTION, String(effectiveOpId)));
    }
    if (txDocExists) {
      queueAnchorRef(doc(db, TRANSACTIONS_COLLECTION, String(effectiveOpId)));
      deletedTxIds.add(String(effectiveOpId));
    }

    // Documentos en financial_movements: caché completo si existe o query canónica acotada (sin fallback de complejo completo)
    const cachedFm = sharedSubscribeFinancialMovements.getCached(targetComplexId);
    if (cachedFm) {
      cachedFm.forEach(mData => {
        if (String(mData.operationId || '') === String(effectiveOpId)) {
          if (mData.idempotencyKey) trackedIdemKeys.add(String(mData.idempotencyKey));
          deletedFmIds.add(String(mData.id));
          queueSubRef(doc(db, FINANCIAL_MOVEMENTS_COLLECTION, mData.id));
        }
      });
    } else if (targetComplexId) {
      try {
        const fmSnap = await getDocs(
          query(
            collection(db, FINANCIAL_MOVEMENTS_COLLECTION),
            where('complexId', '==', targetComplexId),
            where('operationId', '==', String(effectiveOpId))
          )
        );
        fmSnap.forEach(d => {
          const mData = d.data();
          if (String(mData.operationId || '') === String(effectiveOpId)) {
            if (mData.idempotencyKey) trackedIdemKeys.add(String(mData.idempotencyKey));
            deletedFmIds.add(String(d.id));
            queueSubRef(d.ref);
          }
        });
      } catch (qErr: any) {
        if (qErr?.code === 'failed-precondition') {
          console.error('[Firestore] Índice faltante en financial_movements (complexId, operationId): abortando sin scan completo.');
        }
        throw qErr;
      }
    }

    // Documentos en inventory_movements acotados por operationId (sin fallback de complejo completo)
    if (targetComplexId) {
      try {
        const imSnap = await getDocs(
          query(
            collection(db, INVENTORY_MOVEMENTS_COLLECTION),
            where('complexId', '==', targetComplexId),
            where('operationId', '==', String(effectiveOpId))
          )
        );
        imSnap.forEach(d => {
          if (String(d.data().operationId || '') === String(effectiveOpId)) {
            queueSubRef(d.ref);
          }
        });
      } catch (qErr: any) {
        if (qErr?.code === 'failed-precondition') {
          console.error('[Firestore] Índice faltante en inventory_movements (complexId, operationId): abortando sin scan completo.');
        }
        throw qErr;
      }
    }

    // Documentos en transactions: caché completo si existe o query canónica acotada (sin fallback de complejo completo)
    const cachedTxList = sharedSubscribeTransactions.getCached(targetComplexId);
    if (cachedTxList) {
      cachedTxList.forEach(tData => {
        if (String(tData.id) !== String(effectiveOpId) && String(tData.operationId || '') === String(effectiveOpId)) {
          deletedTxIds.add(String(tData.id));
          queueSubRef(doc(db, TRANSACTIONS_COLLECTION, tData.id));
        }
      });
    } else if (targetComplexId) {
      try {
        const txSnap = await getDocs(
          query(
            collection(db, TRANSACTIONS_COLLECTION),
            where('complexId', '==', targetComplexId),
            where('operationId', '==', String(effectiveOpId))
          )
        );
        txSnap.forEach(d => {
          if (String(d.id) !== String(effectiveOpId) && String(d.data().operationId || '') === String(effectiveOpId)) {
            deletedTxIds.add(String(d.id));
            queueSubRef(d.ref);
          }
        });
      } catch (qErr: any) {
        if (qErr?.code === 'failed-precondition') {
          console.error('[Firestore] Índice faltante en transactions (complexId, operationId): abortando sin scan completo.');
        }
        throw qErr;
      }
    }
  }

  // Eliminar claves de idempotencia rastreadas por get() directo (compatible con firestore.rules)
  if (trackedIdemKeys.size > 0) {
    const idemSnaps = await Promise.all(
      Array.from(trackedIdemKeys).map(async (k) => {
        try {
          return await getDoc(doc(db, IDEMPOTENCY_COLLECTION, k));
        } catch (idemErr: any) {
          if (idemErr?.code === 'permission-denied' || idemErr?.code === 'not-found') {
            return null;
          }
          throw idemErr;
        }
      })
    );
    idemSnaps.forEach(s => {
      if (s && s.exists()) queueSubRef(s.ref);
    });
  }

  // Fallback opcional solo si no se rastreó ninguna clave y el usuario posee permisos list (superAdmin en rules)
  if (effectiveOpId && trackedIdemKeys.size === 0) {
    try {
      const idempSnap = await getDocs(
        query(collection(db, IDEMPOTENCY_COLLECTION), where('operationId', '==', String(effectiveOpId)))
      );
      idempSnap.forEach(d => {
        if (!trackedIdemKeys.has(d.id)) {
          queueSubRef(d.ref);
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
    queueAnchorRef(doc(db, FINANCIAL_MOVEMENTS_COLLECTION, movId));
  }

  // B.2. Planificar reversiones de stock y deuda (si existe opDocData)
  let saleRestoreMap: Map<string, number> | null = null;
  let purchaseRevert: { productId: string; qty: number } | null = null;
  let debtRevert: { userId: string; debtAmt: number; opComplex: any } | null = null;

  if (opDocData) {
    const isSale = opDocData.operationType === 'pos_sale' || opDocData.type === 'pos' || opDocData.type === 'sale';
    const isPurchase = opDocData.operationType === 'purchase' || opDocData.type === 'purchase' || opDocData.type === 'compra';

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
      const pId = opDocData.productId || opDocData.metadata?.productId || (Array.isArray(opDocData.items) && opDocData.items[0]?.productId) || (Array.isArray(opDocData.items) && opDocData.items[0]?.id);
      const qty = Number(opDocData.quantity ?? opDocData.metadata?.quantity ?? (Array.isArray(opDocData.items) && opDocData.items[0]?.quantity) ?? 0);
      if (pId && qty > 0) {
        purchaseRevert = { productId: String(pId), qty };
      }
    }

    const debtAmt = Number(opDocData.currentAccountDebtAmount || 0);
    const userId = opDocData.userId || opDocData.clientId;
    if (debtAmt > 0 && userId && String(userId) !== '0') {
      debtRevert = {
        userId: String(userId),
        debtAmt,
        opComplex: opDocData.complexId,
      };
    }
  }

  const totalReversalWrites = (saleRestoreMap ? saleRestoreMap.size : 0) + (purchaseRevert ? 1 : 0) + (debtRevert ? 1 : 0);
  const totalDeleteRefs = subDocRefs.length + anchorRefs.length;

  // B.3. Ejecutar reversiones y eliminaciones de forma atómica / idempotente ante reintentos
  if (totalReversalWrites > 0 || totalDeleteRefs > 0) {
    const runAtomicAnchorAndReversalTx = async (refsInsideTx: any[]) => {
      await runTransaction(db, async (t) => {
        const productReads: Array<{ ref: ReturnType<typeof doc>; mode: 'sale'; qty: number } | { ref: ReturnType<typeof doc>; mode: 'purchase'; qty: number }> = [];
        if (saleRestoreMap) {
          for (const [pId, qty] of saleRestoreMap.entries()) {
            productReads.push({ ref: doc(db, PRODUCTS_COLLECTION, pId), mode: 'sale', qty });
          }
        } else if (purchaseRevert) {
          productReads.push({ ref: doc(db, PRODUCTS_COLLECTION, purchaseRevert.productId), mode: 'purchase', qty: purchaseRevert.qty });
        }

        const productSnaps = await Promise.all(productReads.map((item) => t.get(item.ref)));
        const userDocRef = debtRevert ? doc(db, USERS_COLLECTION, debtRevert.userId) : null;
        const userDocSnap = userDocRef ? await t.get(userDocRef) : null;

        productSnaps.forEach((pSnap, idx) => {
          if (!pSnap.exists()) return;
          const spec = productReads[idx];
          const pData = pSnap.data() as Record<string, any>;
          if (spec.mode === 'sale') {
            const restored = restoreProductBatches(pData, pSnap.id || spec.ref.id, spec.qty, () => generateUUID());
            t.update(spec.ref, {
              stock: restored.newStock,
              batches: restored.updatedBatches,
              updatedAt: serverTimestamp()
            } as any);
          } else {
            const currentStock = Number(pData.stock || 0);
            const existingBatches: ProductBatch[] = Array.isArray(pData.batches) ? pData.batches : [];
            const filteredBatches = effectiveOpId
              ? existingBatches.filter(b => b.operationId !== String(effectiveOpId))
              : existingBatches;
            t.update(spec.ref, {
              stock: Math.max(0, currentStock - spec.qty),
              batches: filteredBatches,
              updatedAt: serverTimestamp()
            } as any);
          }
        });

        if (debtRevert && userDocRef && userDocSnap && userDocSnap.exists()) {
          const uData = userDocSnap.data();
          const uOrigin = uData?.complexId;
          if (!uOrigin || isSameComplex(uOrigin, debtRevert.opComplex)) {
            const currentDebt = Math.max(0, Number(uData?.debt || 0));
            t.update(userDocRef, {
              debt: Math.max(0, currentDebt - debtRevert.debtAmt),
              updatedAt: serverTimestamp()
            });
          }
        }

        refsInsideTx.forEach((ref) => t.delete(ref));
      });
    };

    if (totalReversalWrites > 0) {
      const maxRefsInTx = Math.max(anchorRefs.length, 450 - totalReversalWrites);
      if (subDocRefs.length + anchorRefs.length <= maxRefsInTx) {
        await runAtomicAnchorAndReversalTx([...subDocRefs, ...anchorRefs]);
      } else {
        // Primero limpiar subdocumentos excedentes en bloques de 450 dejando las anclas (operation/tx/mov) intactas para retry seguro
        for (let i = 0; i < subDocRefs.length; i += 450) {
          const chunkBatch = writeBatch(db);
          subDocRefs.slice(i, i + 450).forEach((ref) => chunkBatch.delete(ref));
          await chunkBatch.commit();
        }
        await runAtomicAnchorAndReversalTx([...anchorRefs]);
      }
    } else {
      const allRefs = [...subDocRefs, ...anchorRefs];
      for (let i = 0; i < allRefs.length; i += 450) {
        const chunkBatch = writeBatch(db);
        allRefs.slice(i, i + 450).forEach((ref) => chunkBatch.delete(ref));
        await chunkBatch.commit();
      }
    }
  }

  const targetInvalidateComplex = String(params.complexId || movDocData?.complexId || opDocData?.complexId || '').trim();
  if (targetInvalidateComplex) {
    if (effectiveOpId) {
      deleteFinanceEntityFromCache(targetInvalidateComplex, 'operations', String(effectiveOpId), 'financial_record_deleted');
    }
    if (movId && !deletedFmIds.has(movId)) {
      deleteFinanceEntityFromCache(targetInvalidateComplex, 'financial_movements', movId, 'financial_record_deleted');
    }
    for (const delFmId of deletedFmIds) {
      deleteFinanceEntityFromCache(targetInvalidateComplex, 'financial_movements', delFmId, 'financial_record_deleted');
    }
    for (const delTxId of deletedTxIds) {
      deleteFinanceEntityFromCache(targetInvalidateComplex, 'transactions', delTxId, 'financial_record_deleted');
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
    const delUserId = !isSyntheticUserId(opDocData?.userId || opDocData?.clientId || movDocData?.userId)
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

/**
 * Obtiene una operación por su ID.
 */
export async function getOperationById(operationId: string): Promise<OperationDocument | null> {
  const opRef = doc(db, OPERATIONS_COLLECTION, operationId);
  const snap = await getDoc(opRef);
  if (!snap.exists()) return null;
  return snap.data() as OperationDocument;
}

/**
 * Registra un cobro de una operación existente soportando uno o varios métodos de pago
 * de forma atómica y consistente con la deuda del usuario y saldo pendiente.
 */
export async function registerOperationPaymentsBatch(params: {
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
}): Promise<PaymentRegistrationResult> {
  const targetComplexId = String(params.complexId || '').trim();
  if (!targetComplexId) {
    throw new Error('complexId requerido para registrar cobros.');
  }

  const realPayments = (Array.isArray(params.payments) ? params.payments : [])
    .map(p => ({
      amount: Math.max(0, Number(p?.amount) || 0),
      paymentMethod: normalizeMonetaryPaymentMethod(p?.paymentMethod || (p as any)?.method),
      idempotencyKey: p?.idempotencyKey,
      notes: p?.notes
    }))
    .filter((p): p is { amount: number; paymentMethod: FinancialPaymentMethod; idempotencyKey: string; notes: string | undefined } =>
      p.amount > 0 && p.paymentMethod !== null
    );

  const totalAmount = realPayments.reduce((s, p) => s + p.amount, 0);
  if (totalAmount <= 0 || realPayments.length === 0) {
    throw new Error('El importe total a cobrar debe ser mayor a 0 con un método monetario válido.');
  }

  // Si es un solo método real, ejecutar registerOperationPayment estándar
  if (realPayments.length === 1) {
    const single = realPayments[0];
    return await registerOperationPayment({
      complexId: targetComplexId,
      operationId: params.operationId,
      amount: single.amount,
      paymentMethod: single.paymentMethod,
      idempotencyKey: params.idempotencyKey || single.idempotencyKey,
      operatorId: params.operatorId,
      notes: single.notes || params.notes
    });
  }

  // Para pagos divididos sobre la misma operación, ejecutar atómicamente en una transacción generando 1 único movimiento
  const opRef = doc(db, OPERATIONS_COLLECTION, params.operationId);
  const batchIdemKey = params.idempotencyKey || realPayments[0].idempotencyKey;

  const preOp = await precheckOperationExists(opRef, targetComplexId, params.operationId);
  if (!preOp.exists) {
    throw new Error(`Operación '${params.operationId}' no encontrada.`);
  }

  const shouldCheckUserDebt = Boolean(
    preOp.opData &&
    Number(preOp.opData.currentAccountDebtAmount || 0) > 0 &&
    !isSyntheticUserId(preOp.opData.userId)
  );
  const canAccessUserDebt = shouldCheckUserDebt
    ? await precheckUserDocAccessible(preOp.opData?.userId, targetComplexId)
    : false;

  let updatedBooking = false;
  let opBookingId: string | null = null;
  let opUserId: string | null = null;
  let bookingDateForCache: string | null = null;
  try {
    const result = await runTransaction(db, async (t) => {
      // 1. Lecturas
      const opSnap = await t.get(opRef);
      if (!opSnap.exists()) {
        throw new Error(`Operación '${params.operationId}' no encontrada.`);
      }

      const opData = opSnap.data() as OperationDocument;
      opBookingId = opData.bookingId ? String(opData.bookingId).trim() : null;
      opUserId = !isSyntheticUserId(opData.userId || opData.clientId)
        ? String(opData.userId || opData.clientId).trim()
        : null;
      const userRef = (opData.userId && Number(opData.currentAccountDebtAmount || 0) > 0 && canAccessUserDebt)
        ? doc(db, USERS_COLLECTION, String(opData.userId))
        : null;
      const bookingRef = opData.bookingId ? doc(db, BOOKINGS_COLLECTION, String(opData.bookingId)) : null;

      const [userSnap, bookingSnap] = await Promise.all([
        userRef ? t.get(userRef) : Promise.resolve(null),
        bookingRef ? t.get(bookingRef) : Promise.resolve(null)
      ]);

      // Lectura de idempotencia del acto de cobro
      const idemSnaps = await Promise.all(
        [batchIdemKey, ...realPayments.map(p => p.idempotencyKey)]
          .filter((k, idx, arr) => Boolean(k) && arr.indexOf(k) === idx)
          .map(k => t.get(doc(db, IDEMPOTENCY_COLLECTION, k)))
      );

      // 2. Validaciones
      const opComplex = opData.complexId;
      if (opComplex && !isSameComplex(opComplex, targetComplexId)) {
        throw new Error('La operación no pertenece al complejo activo.');
      }
      if (isJogoBillingOperation(opData)) {
        throw new Error('Los cobros de Jogo solo pueden ser registrados por la administración de Jogo.');
      }
      if (['cancelled_unpaid', 'cancelled_retained', 'fully_refunded'].includes(opData.paymentStatus)) {
        throw new Error(`No se pueden registrar cobros sobre una operación cancelada (${opData.paymentStatus}).`);
      }
      if (opData.amountPending <= 0) {
        throw new Error('La operación ya se encuentra totalmente saldada.');
      }

      // Si el acto de cobro ya fue completado, detectar idempotencia
      const completedSnap = idemSnaps.find(s => s.exists() && (s.data() as IdempotencyRecord).status === 'completed');
      if (completedSnap) {
        return {
          success: true,
          operationId: params.operationId,
          movementId: (completedSnap.data() as IdempotencyRecord)?.movementId || null,
          ticketCode: opData.ticketCode,
          paymentStatus: opData.paymentStatus,
          amountPending: opData.amountPending,
          currentAccountDebtAmount: opData.currentAccountDebtAmount,
          clearedCurrentAccountDebt: 0,
          alreadyProcessed: true
        };
      }

      const newTotalCollected = opData.totalCollected + totalAmount;
      const balances = calculateFinancialBalances({
        contractualAmount: opData.contractualAmount,
        totalCollected: newTotalCollected,
        totalRefunded: opData.totalRefunded
      });

      const trans = validateStateTransition(opData.paymentStatus, balances.paymentStatus);
      if (!trans.valid) {
        throw new Error(trans.reason);
      }

      let clearedDebt = 0;
      let remainingOpDebt = 0;
      if (opData.currentAccountDebtAmount > 0) {
        const clearing = calculateCurrentAccountClearing(opData.currentAccountDebtAmount, totalAmount);
        clearedDebt = clearing.clearedDebtAmount;
        remainingOpDebt = clearing.remainingOperationDebt;
      }

      const isExpense = opData.operationType === 'expense' || opData.operationType === 'purchase';
      const movementFlow: 'income' | 'expense' = isExpense ? 'expense' : 'income';
      const category: FinancialMovementCategory = isExpense ? 'expense_payment' : (opData.operationType === 'court_booking' ? 'booking_settlement' : 'sale_collection');

      // 3. Escrituras: 1 ÚNICO documento en /financial_movements y 1 registro de idempotencia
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
        idempotencyKey: batchIdemKey
      });

      if (!builtBatchMov) {
        throw new Error('El importe total a cobrar debe ser mayor a 0.');
      }

      const movRef = doc(db, FINANCIAL_MOVEMENTS_COLLECTION, builtBatchMov.movId);
      t.set(movRef, builtBatchMov.movDocData);

      const pIdemRef = doc(db, IDEMPOTENCY_COLLECTION, batchIdemKey);
      t.set(pIdemRef, {
        idempotencyKey: batchIdemKey,
        complexId: targetComplexId,
        operationId: params.operationId,
        amount: builtBatchMov.totalAmount,
        paymentMethod: builtBatchMov.paymentMethod,
        flow: movementFlow,
        status: 'completed',
        movementId: builtBatchMov.movId,
        createdAt: serverTimestamp(),
        completedAt: serverTimestamp()
      });

      // Actualizar operación
      t.update(opRef, {
        totalCollected: balances.totalCollected,
        netCollected: balances.netCollected,
        amountPending: balances.amountPending,
        paymentStatus: balances.paymentStatus,
        currentAccountDebtAmount: remainingOpDebt,
        idempotencyKeys: arrayUnion(batchIdemKey),
        updatedAt: serverTimestamp()
      });

      // Descontar users/{userId}.debt con clamp >= 0
      if (clearedDebt > 0 && userRef && userSnap && userSnap.exists()) {
        const uData = userSnap.data();
        const uOrigin = uData?.complexId;
        if (!uOrigin || isSameComplex(uOrigin, targetComplexId)) {
          const currentUserDebt = Math.max(0, Number(uData?.debt || 0));
          t.update(userRef, {
            debt: Math.max(0, currentUserDebt - clearedDebt),
            updatedAt: serverTimestamp()
          });
        }
      }

      // Sincronizar reserva si aplica
      if (bookingRef && bookingSnap && bookingSnap.exists()) {
        bookingDateForCache = resolveBookingCanonicalDateForCache(bookingSnap.data());
        t.update(bookingRef, {
          paymentStatus: balances.paymentStatus,
          payment_status: balances.paymentStatus,
          deposit: balances.totalCollected,
          amount_paid: balances.totalCollected,
          idempotencyKeys: arrayUnion(batchIdemKey),
          updatedAt: serverTimestamp()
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
      };
    });

    if (!(result as any)?.alreadyProcessed && targetComplexId) {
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
      handleFirestoreError(err, FirestoreOpType.WRITE, `${OPERATIONS_COLLECTION}/${params.operationId}`);
    }
    throw err;
  }
}

/**
 * Liquida cobros sobre transacciones históricas (/transactions) o reservas virtuales
 * registrando un único movimiento financiero en /financial_movements y actualizando
 * el estado y la deuda de los clientes de forma atómica y consistente.
 */
export async function settleLegacyOrVirtualDebt(params: {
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
}): Promise<void> {
  const targetComplexId = String(params.complexId || '').trim();
  if (!targetComplexId) {
    throw new Error('complexId requerido para liquidar deuda.');
  }

  const realPayments = (Array.isArray(params.payments) ? params.payments : [])
    .map(p => ({
      amount: Math.max(0, Number(p?.amount) || 0),
      paymentMethod: normalizeMonetaryPaymentMethod(p?.paymentMethod || (p as any)?.method),
      idempotencyKey: p?.idempotencyKey,
      notes: p?.notes
    }))
    .filter((p): p is { amount: number; paymentMethod: FinancialPaymentMethod; idempotencyKey: string; notes: string | undefined } =>
      p.amount > 0 && p.paymentMethod !== null
    );

  const totalAmount = realPayments.reduce((s, p) => s + p.amount, 0);
  if (totalAmount <= 0 || realPayments.length === 0) {
    throw new Error(params.isExpense ? 'El importe a pagar debe ser mayor a 0 con un método monetario válido.' : 'El importe a cobrar debe ser mayor a 0 con un método monetario válido.');
  }

  const resolvedSettleName = resolveClientName(params);
  const resolvedSettlePhone = resolveClientPhone(params);
  const settleClientId = !isSyntheticUserId(params.userId) ? String(params.userId) : null;
  const isExp = Boolean(params.isExpense);
  const movFlow: 'income' | 'expense' = isExp ? 'expense' : 'income';
  const category: FinancialMovementCategory = isExp
    ? 'expense_payment'
    : (params.bookingId ? 'booking_settlement' : 'historical_debt_payment');
  const settleIdemKey = realPayments[0].idempotencyKey;

  try {
    // 1. Registrar 1 único movimiento financiero y 1 registro de idempotencia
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
      idempotencyKey: settleIdemKey
    });

    if (builtSettleMov) {
      const movRef = doc(db, FINANCIAL_MOVEMENTS_COLLECTION, builtSettleMov.movId);
      await setDoc(movRef, builtSettleMov.movDocData);

      const idemRef = doc(db, IDEMPOTENCY_COLLECTION, settleIdemKey);
      await setDoc(idemRef, {
        idempotencyKey: settleIdemKey,
        complexId: targetComplexId,
        operationId: params.operationId,
        amount: builtSettleMov.totalAmount,
        paymentMethod: builtSettleMov.paymentMethod,
        flow: movFlow,
        status: 'completed',
        movementId: builtSettleMov.movId,
        createdAt: serverTimestamp(),
        completedAt: serverTimestamp()
      });
    }
  } catch (err) {
    if (isPermissionDeniedError(err)) {
      handleFirestoreError(err, FirestoreOpType.WRITE, `${FINANCIAL_MOVEMENTS_COLLECTION}/${params.operationId}`);
    }
    throw err;
  }

  // 2. Si es una reserva, actualizar documento en bookings
  let bookingDateForCache: string | null = null;
  if (params.bookingId) {
    try {
      const bRef = doc(db, BOOKINGS_COLLECTION, params.bookingId);
      const bSnap = await getDoc(bRef);
      if (bSnap.exists()) {
        const bData = bSnap.data();
        bookingDateForCache = resolveBookingCanonicalDateForCache(bData);
        const currentPaid = Number(bData.amount_paid || bData.deposit || 0);
        const newPaid = currentPaid + totalAmount;
        const totalPrice = Number(bData.price || bData.price_total || 0);
        const isPaid = newPaid >= totalPrice - 0.01;

        await updateDoc(bRef, {
          amount_paid: newPaid,
          deposit: newPaid,
          paymentStatus: isPaid ? 'paid' : 'partial',
          payment_status: isPaid ? 'paid' : 'partial',
          idempotencyKeys: arrayUnion(settleIdemKey),
          updatedAt: serverTimestamp()
        });

        // Sincronizar también la operación comercial única de la reserva si existe
        const opDocId = `${params.bookingId}-booking`;
        const opRef = doc(db, OPERATIONS_COLLECTION, opDocId);
        const opCheck = await precheckOperationExists(opRef, targetComplexId, opDocId);
        if (opCheck.exists) {
          const opSnap = await getDoc(opRef);
          if (opSnap.exists()) {
            const opData = opSnap.data();
            const currentOpDebt = Math.max(0, Number(opData.currentAccountDebtAmount || 0));
            const nextNet = newPaid - (opData.totalRefunded || 0);
            const nextPending = Math.max(0, totalPrice - newPaid);
            const nextOpDebt = Math.max(0, currentOpDebt - totalAmount);
            await updateDoc(opRef, {
              totalCollected: newPaid,
              netCollected: nextNet,
              amountPending: nextPending,
              currentAccountDebtAmount: nextOpDebt,
              paymentStatus: isPaid ? 'paid' : 'partial',
              idempotencyKeys: arrayUnion(settleIdemKey),
              updatedAt: serverTimestamp()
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
    // 3. Si es una transacción en /transactions, actualizar su desglose
    try {
      const cachedTxs = sharedSubscribeTransactions.getCached(targetComplexId);
      const txKnownPresent = !Array.isArray(cachedTxs) || cachedTxs.some(t => String(t.id) === String(params.operationId));
      if (txKnownPresent) {
        const txRef = doc(db, TRANSACTIONS_COLLECTION, params.operationId);
        const txSnap = await getDoc(txRef);
        if (txSnap.exists()) {
          const txData = txSnap.data();
          const currentPayments = Array.isArray(txData.payments) ? [...txData.payments] : [];
          for (const p of realPayments) {
            currentPayments.push({
              method: p.paymentMethod,
              amount: p.amount
            });
          }
          const totalPaidAll = currentPayments
            .filter(p => normalizeMonetaryPaymentMethod(p.method) !== null)
            .reduce((s, p) => s + Number(p.amount || 0), 0);
          const txTotal = Number(txData.total || txData.amount || 0);
          const isFullyPaid = totalPaidAll >= txTotal - 0.01;

          await updateDoc(txRef, {
            payments: currentPayments,
            paymentStatus: isFullyPaid ? 'paid' : 'partial',
            settledAt: serverTimestamp()
          });
          patchFinanceEntityInCache(targetComplexId, 'transactions', params.operationId, {
            payments: currentPayments,
            paymentStatus: isFullyPaid ? 'paid' : 'partial',
          });
        }
      }
    } catch (txErr) {
      console.warn('[Firestore] Error actualizando transacción histórica:', txErr);
    }
  }

  // 4. Si el cliente tiene cuenta con deuda, reducir users/{userId}.debt con clamp >= 0
  if (settleClientId) {
    try {
      const canTouchUser = await precheckUserDocAccessible(settleClientId, targetComplexId);
      if (canTouchUser) {
        const userRef = doc(db, USERS_COLLECTION, settleClientId);
        await runTransaction(db, async (t) => {
          const userSnap = await t.get(userRef);
          if (!userSnap.exists()) return;
          const uData = userSnap.data();
          const uOrigin = uData?.complexId;
          if (!uOrigin || isSameComplex(uOrigin, targetComplexId)) {
            const currentDebt = Math.max(0, Number(uData?.debt || 0));
            t.update(userRef, {
              debt: Math.max(0, currentDebt - totalAmount),
              updatedAt: serverTimestamp()
            });
          }
        });
      }
    } catch (uErr) {
      console.warn('[Firestore] Error actualizando deuda de usuario:', uErr);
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

/**
 * Registra un cobro adicional o seña sobre una reserva desde su tarjeta de detalle.
 * Actualiza atómicamente la reserva, la operación comercial única y crea un movimiento
 * independiente en /financial_movements sin duplicar operaciones comerciales.
 */
export async function registerBookingPaymentInFirestore(params: {
  bookingId: string | number;
  complexId: string;
  amount: number;
  paymentMethod?: FinancialPaymentMethod;
  payments?: Array<{
    amount: number;
    paymentMethod: FinancialPaymentMethod | string;
    notes?: string;
  }>;
  playerUpdate?: {
    id?: string;
    userId?: string;
    name: string;
    phone?: string;
    isHost?: boolean;
    amount: number;
  } | null;
  operatorId?: string;
  idempotencyKey?: string;
  notes?: string;
}): Promise<{ success: boolean; movementId: string }> {
  const strBookingId = String(params.bookingId);
  const targetComplexId = String(params.complexId || '').trim();
  if (!targetComplexId) {
    throw new Error('complexId requerido para registrar pago de reserva.');
  }

  const rawPaymentsList = (Array.isArray(params.payments) && params.payments.length > 0
    ? params.payments
    : [{ amount: params.amount, paymentMethod: params.paymentMethod || 'cash', notes: params.notes }]
  )
    .map(p => ({
      amount: Math.max(0, Number(p?.amount) || 0),
      paymentMethod: normalizeMonetaryPaymentMethod(p?.paymentMethod),
      notes: p?.notes
    }))
    .filter((p): p is { amount: number; paymentMethod: FinancialPaymentMethod; notes: string | undefined } =>
      p.amount > 0 && p.paymentMethod !== null && p.paymentMethod !== 'mixed'
    );

  const payAmt = rawPaymentsList.reduce((sum, p) => sum + p.amount, 0);
  if (payAmt <= 0 || rawPaymentsList.length === 0) {
    throw new Error('Debe seleccionar un medio de pago monetario válido (Efectivo, Transferencia, Tarjeta o Mercado Pago) con importe mayor a $0.');
  }

  const bRef = doc(db, BOOKINGS_COLLECTION, strBookingId);
  const opDocId = `${strBookingId}-booking`;
  const opRef = doc(db, OPERATIONS_COLLECTION, opDocId);
  const idemKey = params.idempotencyKey || `pay_booking_${strBookingId}_${Date.now()}`;
  const idemRef = doc(db, IDEMPOTENCY_COLLECTION, idemKey);

  // Precheck before transaction so we never trigger `resource == null` permission-denied on missing op/user docs
  const preOp = await precheckOperationExists(opRef, targetComplexId, opDocId);
  const opDebtHint = Number(preOp.opData?.currentAccountDebtAmount || 0);
  const opUserHint = preOp.opData?.userId || preOp.opData?.clientId || null;
  const canReadOpUserDebt = (preOp.exists && opDebtHint > 0 && !isSyntheticUserId(opUserHint))
    ? await precheckUserDocAccessible(opUserHint, targetComplexId)
    : false;

  let bookingDateForCache: string | null = null;
  let resolvedClientIdForCache: string | null = null;
  try {
    const txRes = await runTransaction(db, async (t) => {
      // 1. Lecturas
      const [bSnap, opSnap, idemSnap] = await Promise.all([
        t.get(bRef),
        preOp.exists ? t.get(opRef) : Promise.resolve(null),
        t.get(idemRef)
      ]);

      if (!bSnap.exists()) {
        throw new Error(`Reserva '${strBookingId}' no encontrada.`);
      }

      // Idempotencia
      if (idemSnap.exists() && idemSnap.data()?.status === 'completed') {
        return {
          success: true,
          movementId: idemSnap.data()?.movementId || '',
          alreadyProcessed: true as const
        };
      }

      const bData = bSnap.data();
      bookingDateForCache = resolveBookingCanonicalDateForCache(bData);
      const opExists = Boolean(opSnap && opSnap.exists());
      const opDataExisting = opExists ? opSnap!.data() : null;
      const bookingClientId = bData.userId || bData.host_id || opDataExisting?.userId || null;
      if (!isSyntheticUserId(bookingClientId)) {
        resolvedClientIdForCache = String(bookingClientId).trim();
      }

      let canReadUserNow = canReadOpUserDebt;
      const hasOpDebt = opExists && Number(opDataExisting?.currentAccountDebtAmount || 0) > 0;
      const resolvedDebtUserId = opDataExisting?.userId || bookingClientId;
      if (!canReadUserNow && hasOpDebt && !isSyntheticUserId(resolvedDebtUserId)) {
        const cachedRaw = rawClientsByComplexMap.get(targetComplexId);
        canReadUserNow = Boolean(cachedRaw && cachedRaw.has(String(resolvedDebtUserId)));
      }

      const userRef = (hasOpDebt && canReadUserNow && !isSyntheticUserId(resolvedDebtUserId))
        ? doc(db, USERS_COLLECTION, String(resolvedDebtUserId))
        : null;
      const userSnap = userRef ? await t.get(userRef) : null;

      const totalPrice = Number(bData.price ?? bData.price_total ?? 0);
      const previousPaid = Number(bData.amount_paid ?? bData.deposit ?? 0);
      const newPaid = previousPaid + payAmt;
      const newPending = Math.max(0, totalPrice - newPaid);
      const isFullyPaid = newPaid >= totalPrice - 0.01 && totalPrice > 0;
      const paymentStatusEs = isFullyPaid ? 'pagado' : 'seña';
      const paymentStatusEn = isFullyPaid ? 'paid' : 'partial';

      const ticketCode = (opExists && opDataExisting?.ticketCode)
        ? opDataExisting.ticketCode
        : `B-${strBookingId.slice(0, 6).toUpperCase()}`;

      const movCategory: FinancialMovementCategory = isFullyPaid ? 'booking_settlement' : 'booking_deposit';

      const resolvedBookingClient = resolveClientName(bData, null, opDataExisting);
      const resolvedBookingPhone = resolveClientPhone(bData, null, opDataExisting);

      let clearedDebt = 0;
      let remainingOpDebt = 0;
      if (hasOpDebt) {
        const clearing = calculateCurrentAccountClearing(Number(opDataExisting?.currentAccountDebtAmount || 0), payAmt);
        clearedDebt = clearing.clearedDebtAmount;
        remainingOpDebt = clearing.remainingOperationDebt;
      }

      const builtBookingPayMov = buildSingleMovementPayload({
        payments: rawPaymentsList,
        complexId: targetComplexId,
        operationId: opDocId,
        bookingId: strBookingId,
        ticketCode,
        flow: 'income',
        category: movCategory,
        responsibleName: resolvedBookingClient,
        userId: !isSyntheticUserId(bookingClientId) ? String(bookingClientId) : null,
        userPhone: resolvedBookingPhone,
        clearedCurrentAccountDebt: clearedDebt,
        notes: params.notes || `Cobro seña/saldo reserva ${bData.courtName || bData.court_name || 'Cancha'}`,
        operatorId: params.operatorId || 'pos_operator',
        idempotencyKey: idemKey
      });

      if (!builtBookingPayMov) {
        throw new Error('El importe a cobrar debe ser mayor a $0.');
      }

      const movId = builtBookingPayMov.movId;
      const movRef = doc(db, FINANCIAL_MOVEMENTS_COLLECTION, movId);

      // 2. Escrituras atómicas
      // 2.1 Movimiento financiero en /financial_movements
      t.set(movRef, builtBookingPayMov.movDocData);

      // 2.2 Registro de idempotencia
      t.set(idemRef, {
        idempotencyKey: idemKey,
        complexId: targetComplexId,
        operationId: opDocId,
        bookingId: strBookingId,
        amount: payAmt,
        paymentMethod: builtBookingPayMov.paymentMethod,
        flow: 'income',
        status: 'completed',
        movementId: movId,
        createdAt: serverTimestamp(),
        completedAt: serverTimestamp()
      });

      // 2.3 Operación comercial única (conserva una sola fila para la reserva)
      if (opExists && opDataExisting) {
        t.update(opRef, {
          totalCollected: newPaid,
          netCollected: newPaid - (opDataExisting.totalRefunded || 0),
          amountPending: newPending,
          paymentStatus: paymentStatusEn,
          currentAccountDebtAmount: remainingOpDebt,
          idempotencyKeys: arrayUnion(idemKey),
          updatedAt: serverTimestamp()
        });
      } else {
        t.set(opRef, {
          id: opDocId,
          complexId: targetComplexId,
          ticketCode,
          operationType: 'court_booking',
          bookingId: strBookingId,
          responsibleType: bData.userId && bData.userId !== '0' ? 'user' : 'anonymous',
          userId: bData.userId && bData.userId !== '0' ? bData.userId : null,
          userName: resolvedBookingClient,
          userPhone: bData.userPhone || bData.clientPhone || '',
          contractualAmount: totalPrice,
          totalCollected: newPaid,
          totalRefunded: 0,
          netCollected: newPaid,
          retainedAmount: 0,
          amountPending: newPending,
          paymentStatus: paymentStatusEn,
          currentAccountAssigned: false,
          currentAccountDebtAmount: 0,
          idempotencyKey: idemKey,
          idempotencyKeys: [idemKey],
          notes: bData.notes || `Reserva ${bData.courtName || 'Cancha'} ${bData.date || ''}`,
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
          createdBy: params.operatorId || 'pos_operator'
        });
      }

      // 2.4 Descontar deuda de usuario si correspondía
      if (clearedDebt > 0 && userRef && userSnap && userSnap.exists()) {
        const uData = userSnap.data();
        const uOrigin = uData?.complexId;
        if (!uOrigin || isSameComplex(uOrigin, targetComplexId)) {
          const currentUserDebt = Math.max(0, Number(uData?.debt || 0));
          t.update(userRef, {
            debt: Math.max(0, currentUserDebt - clearedDebt),
            updatedAt: serverTimestamp()
          });
        }
      }

      // 2.5 Actualizar documento de la reserva (incluyendo imputación de jugador si aplica)
      const bookingUpdatePayload: Record<string, any> = {
        deposit: newPaid,
        amount_paid: newPaid,
        paymentStatus: paymentStatusEs,
        payment_status: paymentStatusEn,
        idempotencyKeys: arrayUnion(idemKey),
        updatedAt: serverTimestamp()
      };

      if (params.playerUpdate) {
        const pUpd = params.playerUpdate;
        const pAmt = Math.max(0, Number(pUpd.amount || payAmt));
        const playersList = Array.isArray(bData.players) ? [...bData.players] : [];

        const isTargetHost = Boolean(
          pUpd.isHost ||
          (pUpd.id && (pUpd.id === bData.userId || pUpd.id === bData.host_id)) ||
          (bData.host_name && pUpd.name && String(bData.host_name).trim().toLowerCase() === String(pUpd.name).trim().toLowerCase()) ||
          (bData.userName && pUpd.name && String(bData.userName).trim().toLowerCase() === String(pUpd.name).trim().toLowerCase())
        );

        const pIdx = playersList.findIndex((p: any) =>
          (pUpd.id && (String(p.id) === String(pUpd.id) || String(p.userId) === String(pUpd.id))) ||
          (p.name && pUpd.name && String(p.name).trim().toLowerCase() === String(pUpd.name).trim().toLowerCase())
        );

        if (pIdx >= 0) {
          const prevAmt = Number(playersList[pIdx].amountPaid || playersList[pIdx].amount_paid || 0);
          playersList[pIdx] = {
            ...playersList[pIdx],
            amountPaid: prevAmt + pAmt,
            amount_paid: prevAmt + pAmt,
            has_paid: true,
            ...(isTargetHost ? { isHost: true } : {})
          };
        } else if (!isTargetHost && pUpd.name && pUpd.name !== 'NN') {
          playersList.push({
            id: pUpd.id || `player_${Date.now()}`,
            ...(pUpd.userId ? { userId: pUpd.userId } : {}),
            name: pUpd.name,
            phone: pUpd.phone || '',
            amountPaid: pAmt,
            amount_paid: pAmt,
            has_paid: true,
            isHost: false
          });
        }

        bookingUpdatePayload.players = playersList;
        if (isTargetHost) {
          const prevHostAmt = Number(bData.hostAmountPaid ?? bData.host_amount_paid ?? 0);
          bookingUpdatePayload.hostAmountPaid = prevHostAmt + pAmt;
          bookingUpdatePayload.host_amount_paid = prevHostAmt + pAmt;
        }
      }

      t.update(bRef, bookingUpdatePayload);

      return {
        success: true,
        movementId: movId,
        bookingPatch: bookingUpdatePayload,
        opPatch: {
          totalCollected: newPaid,
          netCollected: opExists && opDataExisting ? newPaid - (opDataExisting.totalRefunded || 0) : newPaid,
          amountPending: newPending,
          paymentStatus: paymentStatusEn,
          currentAccountDebtAmount: opExists ? remainingOpDebt : 0,
        }
      };
    });
    if (!(txRes as any)?.alreadyProcessed) {
      if ((txRes as any).bookingPatch) {
        const cleanPatch = { ...(txRes as any).bookingPatch };
        delete cleanPatch.updatedAt;
        delete cleanPatch.idempotencyKeys;
        patchBookingsInCache(targetComplexId, [{ id: strBookingId, patch: cleanPatch }]);
      }
      if ((txRes as any).opPatch) {
        patchFinanceEntityInCache(targetComplexId, 'operations', opDocId, (txRes as any).opPatch);
      }
      invalidateBookingsCache(targetComplexId, {
        ...(bookingDateForCache
          ? { range: { startDate: bookingDateForCache, endDate: bookingDateForCache } }
          : {}),
        bookingIds: [strBookingId],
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
        reason: 'booking_payment',
      });
      const nowMs = Date.now();
      invalidateFinanceCache(targetComplexId, {
        collections: ['operations', 'financial_movements'],
        operationIds: [opDocId],
        bookingIds: [strBookingId],
        timeWindowMs: { startMs: nowMs - 86400000, endMs: nowMs + 86400000 },
        affectsPending: true,
        userIds: resolvedClientIdForCache ? [resolvedClientIdForCache] : [],
        reason: 'booking_payment',
      });
    }
    return {
      success: txRes.success,
      movementId: txRes.movementId
    };
  } catch (err) {
    if (isPermissionDeniedError(err)) {
      handleFirestoreError(err, FirestoreOpType.WRITE, `${BOOKINGS_COLLECTION}/${strBookingId}`);
    }
    throw err;
  }
}

export interface CancelBookingWithPolicyParams {
  complexId: string;
  bookingId: string;
  operatorId: string;
  refundChoice: 'full' | 'none' | 'partial';
  partialRefundAmount?: number;
  refundPaymentMethod?: FinancialPaymentMethod;
  idempotencyKey?: string;
  reason?: string;
}

/**
 * Cancela una reserva aplicando la política de cancelación y registrando
 * atómicamente la devolución y los estados sin inconsistencias ni escrituras parciales.
 */
export async function cancelBookingWithPolicy(
  params: CancelBookingWithPolicyParams
): Promise<{
  success: boolean;
  refundAmount: number;
  retainedAmount: number;
  finalPaymentStatus: string;
  refundMovementId?: string;
  alreadyProcessed?: boolean;
}> {
  const bRef = doc(db, BOOKINGS_COLLECTION, params.bookingId);
  const idemRef = params.idempotencyKey ? doc(db, IDEMPOTENCY_COLLECTION, params.idempotencyKey) : null;
  let userIdToSync: string | null = null;
  let resolvedComplexIdForCache: string = String(params.complexId || '').trim();
  let bookingDateForCache: string | null = null;

  const result = await runTransaction(db, async (t) => {
    // 1. Lecturas (todas antes de cualquier escritura)
    const [bSnap, idemSnap] = await Promise.all([
      t.get(bRef),
      idemRef ? t.get(idemRef) : Promise.resolve(null)
    ]);

    if (!bSnap.exists()) {
      throw new Error(`Reserva '${params.bookingId}' no encontrada.`);
    }

    const bData = bSnap.data();
    bookingDateForCache = resolveBookingCanonicalDateForCache(bData);
    if (bData?.createdSource === 'jogo') {
      throw new Error('Las reservas generadas por Jogo no pueden cancelarse ni eliminarse desde el complejo.');
    }
    const isAlreadyCancelled = bData.status === 'cancelado' || bData.status === 'cancelled';

    if (idemSnap && idemSnap.exists() && idemSnap.data()?.status === 'completed') {
      return {
        success: true,
        refundAmount: Number(idemSnap.data()?.amount || 0),
        retainedAmount: Number(bData.retainedAmount || 0),
        finalPaymentStatus: bData.paymentStatus || bData.payment_status || 'cancelled_unpaid',
        refundMovementId: idemSnap.data()?.movementId,
        alreadyProcessed: true
      };
    }

    if (isAlreadyCancelled) {
      return {
        success: true,
        refundAmount: Number(bData.totalRefunded || 0),
        retainedAmount: Number(bData.retainedAmount || 0),
        finalPaymentStatus: bData.paymentStatus || bData.payment_status || 'cancelled_unpaid',
        alreadyProcessed: true
      };
    }

    const directOpRef = doc(db, OPERATIONS_COLLECTION, `${params.bookingId}-booking`);
    const directOpSnap = await t.get(directOpRef);
    const opRef = directOpSnap.exists() ? directOpRef : null;
    const opSnap = directOpSnap.exists() ? directOpSnap : null;

    const rawUserId = bData.userId || bData.host_id || (opSnap?.exists() ? opSnap.data().userId : null);
    if (rawUserId && String(rawUserId) !== '0') {
      userIdToSync = String(rawUserId);
    }
    const userRef = userIdToSync ? doc(db, USERS_COLLECTION, userIdToSync) : null;
    const userSnap = userRef ? await t.get(userRef) : null;

    // Leer complejo y booking_locks multi-día en Fase 1 para liberarlos dentro de la transacción
    const targetComplexId = String(bData.complexId || params.complexId || '').trim();
    if (targetComplexId) {
      resolvedComplexIdForCache = targetComplexId;
    }
    const courtId = String(bData.courtId || bData.court_id || 'c_1');

    let lockEntries: Array<{ ref: ReturnType<typeof doc>; snap: any }> = [];
    if (targetComplexId && courtId) {
      const compSnap = await t.get(doc(db, COMPLEJOS_COLLECTION, targetComplexId));
      const compData = compSnap.exists() ? compSnap.data() : null;
      const schedule = normalizeComplexSchedule(compData);
      const affectedCourts = getOverlappingCourtIdsFromList(compData, courtId);
      const calendarDates = resolveLockCalendarDatesForBooking(bData, schedule);
      const descriptors = buildLockDescriptors(targetComplexId, affectedCourts, calendarDates);
      const lockRefs = descriptors.map((d) =>
        doc(db, BOOKING_LOCKS_COLLECTION, d.lockKey)
      );
      const lockSnaps = await Promise.all(lockRefs.map(ref => t.get(ref)));
      lockEntries = lockRefs.map((ref, idx) => ({ ref, snap: lockSnaps[idx] }));
    }

    const contractualAmount = Number(bData.price ?? bData.price_total ?? 0);
    const totalCollected = Number(bData.deposit ?? bData.amount_paid ?? 0);
    const previousRefunds = Number(bData.totalRefunded ?? 0);

    const plan = calculateCancellationFinancialPlan({
      contractualAmount,
      totalCollected,
      previousRefunds,
      refundChoice: params.refundChoice,
      partialAmount: params.partialRefundAmount
    });

    const refundMethod = (plan.refundAmount > 0 && totalCollected > 0)
      ? (normalizeMonetaryPaymentMethod(params.refundPaymentMethod || 'cash') || 'cash')
      : 'other';

    // 2. Escrituras atómicas
    // 2.1 Actualizar documento en bookings
    t.update(bRef, {
      status: 'cancelado',
      cancelledSource: 'complejo',
      paymentStatus: plan.finalPaymentStatus,
      payment_status: plan.finalPaymentStatus,
      amountPending: 0,
      totalRefunded: previousRefunds + plan.refundAmount,
      retainedAmount: plan.retainedAmount,
      cancellationReason: params.reason || '',
      ...(params.idempotencyKey ? { idempotencyKeys: arrayUnion(params.idempotencyKey) } : {}),
      cancelledAt: serverTimestamp(),
      updatedAt: serverTimestamp()
    });

    // 2.2 Liberar booking_locks atómicamente
    for (const entry of lockEntries) {
      if (entry.snap.exists()) {
        const bMap = { ...(entry.snap.data().bookings || {}) };
        if (bMap[params.bookingId]) {
          delete bMap[params.bookingId];
          t.update(entry.ref, {
            bookings: bMap,
            updatedAt: serverTimestamp()
          });
        }
      }
    }

    // 2.3 Registrar movimiento de egreso si hay devolución
    let refundMovementId: string | undefined = undefined;
    if (plan.refundAmount > 0 && totalCollected > 0) {
      refundMovementId = generateUUID();
      const refundMovRef = doc(db, FINANCIAL_MOVEMENTS_COLLECTION, refundMovementId);
      const ticketCode = (opSnap?.exists() && opSnap.data()?.ticketCode)
        ? opSnap.data().ticketCode
        : `B-${params.bookingId.slice(0, 6).toUpperCase()}`;

      t.set(refundMovRef, {
        id: refundMovementId,
        complexId: targetComplexId || params.complexId,
        operationId: opRef ? opRef.id : `${params.bookingId}-booking`,
        bookingId: params.bookingId,
        ticketCode,
        idempotencyKey: params.idempotencyKey || generateUUID(),
        flow: 'expense',
        category: 'refund',
        amount: plan.refundAmount,
        paymentMethod: refundMethod,
        effectiveDate: serverTimestamp(),
        userId: bData.userId || null,
        responsibleName: resolveClientName(bData),
        clearedCurrentAccountDebt: 0,
        notes: `Devolución seña reserva ${params.bookingId}: ${params.reason || ''}`,
        operatorId: params.operatorId,
        createdAt: serverTimestamp()
      });

      if (idemRef) {
        t.set(idemRef, {
          idempotencyKey: params.idempotencyKey,
          complexId: targetComplexId || params.complexId,
          operationId: `${params.bookingId}-booking`,
          bookingId: params.bookingId,
          amount: plan.refundAmount,
          paymentMethod: refundMethod,
          flow: 'expense',
          status: 'completed',
          movementId: refundMovementId,
          createdAt: serverTimestamp(),
          completedAt: serverTimestamp()
        });
      }
    } else if (idemRef) {
      t.set(idemRef, {
        idempotencyKey: params.idempotencyKey,
        complexId: targetComplexId || params.complexId,
        bookingId: params.bookingId,
        amount: 0,
        paymentMethod: 'other',
        flow: 'expense',
        status: 'completed',
        createdAt: serverTimestamp(),
        completedAt: serverTimestamp()
      });
    }

    // 2.4 Actualizar operación si existía y extinguir deuda fiada con clamp >= 0
    if (opRef && opSnap) {
      const opData = opSnap.data();
      const debtToExtinguish = Number(opData.currentAccountDebtAmount || 0);

      t.update(opRef, {
        originalContractualAmount: opData.contractualAmount ?? contractualAmount,
        contractualAmount: totalCollected,
        totalRefunded: (opData.totalRefunded || 0) + plan.refundAmount,
        netCollected: totalCollected - (opData.totalRefunded || 0) - plan.refundAmount,
        retainedAmount: plan.retainedAmount,
        amountPending: 0,
        paymentStatus: plan.finalPaymentStatus,
        status: 'cancelado',
        currentAccountDebtAmount: 0,
        ...(params.idempotencyKey ? { idempotencyKeys: arrayUnion(params.idempotencyKey) } : {}),
        notes: `${opData.notes ? opData.notes + ' | ' : ''}Cancelado: ${params.reason || ''}`,
        updatedAt: serverTimestamp()
      });

      if (debtToExtinguish > 0 && userRef && userSnap && userSnap.exists()) {
        const uData = userSnap.data();
        const uOrigin = uData?.complexId;
        if (!uOrigin || isSameComplex(uOrigin, targetComplexId || params.complexId)) {
          const currentUserDebt = Math.max(0, Number(uData?.debt || 0));
          t.update(userRef, {
            debt: Math.max(0, currentUserDebt - debtToExtinguish),
            updatedAt: serverTimestamp()
          });
        }
      }
    }

    return {
      success: true,
      refundAmount: plan.refundAmount,
      retainedAmount: plan.retainedAmount,
      finalPaymentStatus: plan.finalPaymentStatus,
      refundMovementId,
      hadFinancialImpact: contractualAmount > 0 || totalCollected > 0 || Boolean(opRef),
    };
  });

  const complexToInvalidate = resolvedComplexIdForCache || String(params.complexId || '').trim();
  if (complexToInvalidate && !result.alreadyProcessed) {
    const cancelHasFinance = Boolean((result as any).hadFinancialImpact);
    patchBookingsInCache(complexToInvalidate, [
      {
        id: params.bookingId,
        patch: {
          status: 'cancelado',
          cancelledSource: 'complejo',
          paymentStatus: result.finalPaymentStatus,
          payment_status: result.finalPaymentStatus,
          amountPending: 0,
          retainedAmount: result.retainedAmount,
        },
      },
    ]);
    if (cancelHasFinance) {
      patchFinanceEntityInCache(complexToInvalidate, 'operations', `${params.bookingId}-booking`, {
        retainedAmount: result.retainedAmount,
        amountPending: 0,
        paymentStatus: result.finalPaymentStatus,
        status: 'cancelado',
        currentAccountDebtAmount: 0,
      });
    }
    invalidateBookingsCache(complexToInvalidate, {
      ...(bookingDateForCache
        ? { range: { startDate: bookingDateForCache, endDate: bookingDateForCache } }
        : {}),
      bookingIds: [params.bookingId],
      createdSource: 'complejo',
      preserveEntityStore: true,
      preserveFullComplex: true,
      mutationKind: 'cancelled',
      affectsFinance: cancelHasFinance,
      affectsSchedule: true,
      affectsStatus: true,
      affectsMembership: true,
      reason: 'cancel_booking_policy',
    });
    if (cancelHasFinance) {
      const nowMs = Date.now();
      invalidateFinanceCache(complexToInvalidate, {
        collections: ['operations', 'financial_movements'],
        operationIds: [`${params.bookingId}-booking`],
        bookingIds: [params.bookingId],
        timeWindowMs: { startMs: nowMs - 86400000, endMs: nowMs + 86400000 },
        affectsPending: true,
        userIds: userIdToSync && !isSyntheticUserId(userIdToSync) ? [userIdToSync] : [],
        reason: 'cancel_booking_policy',
      });
    }
  }

  if (userIdToSync) {
    try {
      syncUserMetricsWithBookings(userIdToSync, undefined, complexToInvalidate || params.complexId);
    } catch {}
  }

  return result;
}


