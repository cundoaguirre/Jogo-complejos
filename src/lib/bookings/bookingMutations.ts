import type {
  FinancialMovementCategory,
  FinancialPaymentMethod,
  OperationDocument,
  OperationPaymentStatus,
} from '../../types';
import { resolveExplicitClientOriginComplexId } from '../../shared/data';
import { normalizeComplexSchedule, parseTemporalValue } from '../../shared/temporal';
import {
  BOOKING_LOCK_PROTOCOL_VERSION,
  buildBookingLockEntry,
  buildLockDescriptors,
  buildPersistedBookingTemporalFields,
  hasScheduleOrCourtOrStatusChange,
  isBookingCancelledStatus,
  isResolvedBookingPersistence,
  planBookingLockMutations,
  resolveBookingForPersistence,
  resolveLockCalendarDatesForBooking,
  resolveUpdateBookingTemporalPlan,
  type LockKeyDescriptor,
  type ResolvedBookingPersistence,
} from '../bookingLockProtocol';
import { calculateCancellationFinancialPlan } from '../cancellationPolicy';
import {
  buildUserReactivationPatch,
  findHiddenOrExistingClientInCache,
  getCachedClientById,
  invalidateClientsCache,
  isClientAccessibleToComplex,
  isSyntheticClientId,
  markClientHiddenInCache,
  patchClientDebtInCache,
  patchClientInCache,
  upsertClientInCache,
} from '../clients';
import {
  getComplexAliasIds,
  isGenericPlaceholderName,
  isSameComplex,
  isUserHiddenForComplex,
} from '../crmActivityIndex';
import {
  buildSingleMovementPayload,
  generateFinanceUUID,
  normalizeMonetaryPaymentMethod,
} from '../financeQueries/financePaymentHelpers';
import {
  deleteFinanceEntityFromCache,
  findCachedOperationById,
  invalidateFinanceCache,
  patchFinanceEntityInCache,
  upsertFinanceEntityInCache,
} from '../financeQueries/financeQueryCache';
import { calculateCurrentAccountClearing, calculateFinancialBalances } from '../financialMath';
import { isBookingPlayed } from '../userMetrics';
import {
  getOverlappingCourtIdsFromList,
  isGenericClientPlaceholder,
  resolveClientName,
  resolveClientPhone,
} from './bookingMapper';
import {
  deleteBookingFromCache,
  getCachedFullComplexBookings,
  invalidateBookingsCache,
  patchBookingsInCache,
  upsertBookingInCache,
} from './bookingQueryCache';
import type { BookingQueryAdapter } from './bookingQueryTypes';
import { extractCanonicalBookingDate, isValidIsoDate } from './bookingRangeValidation';
import {
  fetchBoundedLegacyBookingsForDatesWithCache,
  fetchPlayerBookingsForMetricsSync,
} from './fullComplexBookingQueries';

const COMPLEJOS_COLLECTION = 'complejos';
const BOOKINGS_COLLECTION = 'bookings';
const USERS_COLLECTION = 'users';
const TRANSACTIONS_COLLECTION = 'transactions';
const BOOKING_LOCKS_COLLECTION = 'booking_locks';
const OPERATIONS_COLLECTION = 'operations';
const FINANCIAL_MOVEMENTS_COLLECTION = 'financial_movements';
const IDEMPOTENCY_COLLECTION = 'idempotency_keys';

export interface BookingMutationDocSnapshot {
  exists: boolean;
  id: string;
  data: Record<string, any> | null;
}

export interface BookingMutationTransactionContext {
  getDoc: (collectionName: string, docId: string) => Promise<BookingMutationDocSnapshot>;
  setDoc: (
    collectionName: string,
    docId: string,
    data: Record<string, any>,
    options?: { merge?: boolean }
  ) => void;
  updateDoc: (collectionName: string, docId: string, patch: Record<string, any>) => void;
  deleteDoc: (collectionName: string, docId: string) => void;
}

export interface BookingMutationAdapter {
  queryAdapter: BookingQueryAdapter;
  generateNewBookingId: () => string;
  getCurrentAuthUid: () => string | null;
  runTransaction: <T>(fn: (tx: BookingMutationTransactionContext) => Promise<T>) => Promise<T>;
  fetchDoc: (collectionName: string, docId: string) => Promise<BookingMutationDocSnapshot>;
  setDoc: (
    collectionName: string,
    docId: string,
    data: Record<string, any>,
    options?: { merge?: boolean }
  ) => Promise<void>;
  updateDoc: (collectionName: string, docId: string, patch: Record<string, any>) => Promise<void>;
  queryWhereLimit: (
    collectionName: string,
    filters: Array<[string, any]>,
    limitCount?: number
  ) => Promise<Array<{ id: string; data: Record<string, any> }>>;
  releaseLockFieldOrRemoveBooking: (lockKey: string, bookingId: string) => Promise<void>;
  commitDeleteBookingBatches: (params: {
    dependencyDeletes: Array<{ collectionName: string; id: string }>;
    bookingId: string;
    userDebtUpdate?: { userId: string; nextDebt: number } | null;
  }) => Promise<void>;
  fetchComplexDocData: (complexId: string) => Promise<Record<string, any> | null>;
  getCachedComplexDoc: (
    complexId: string
  ) => { exists: boolean; id: string; data: any } | undefined;
  getCachedFullComplexBookings: (
    complexId: string
  ) => ReturnType<typeof getCachedFullComplexBookings>;
  fetchClientByIdForSync: (params: {
    complexId: string;
    clientId: string;
    allowHidden?: boolean;
    forceRefresh?: boolean;
  }) => Promise<{ found: boolean; client?: any }>;
  findClientByPhoneForSync: (params: {
    complexId: string;
    phone: string;
    includeHidden?: boolean;
  }) => Promise<{ found: boolean; client?: any }>;
  checkUserDocAccessible: (complexId: string, userId: string) => Promise<boolean>;
  timestampFromMillis: (ms: number) => any;
  serverTimestamp: () => any;
  arrayUnion: (...els: unknown[]) => any;
  arrayRemove: (...els: unknown[]) => any;
  cleanDocument: <T extends Record<string, any>>(obj: T) => T;
  handlePermissionDeniedWrite: (err: unknown, path: string) => never;
  onBookingProjectionSync?: (params: {
    complexId: string;
    bookingId: string;
    beforeBooking?: Record<string, any> | null;
    afterBooking?: Record<string, any> | null;
  }) => Promise<void> | void;
  onClientProjectionSync?: (params: {
    complexId: string;
    client: Record<string, any>;
    previousClient?: Record<string, any> | null;
  }) => Promise<void> | void;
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

class LegacyBookingSeedRequiredError extends Error {
  seedDates: string[];
  compatibilityDate?: string | null;

  constructor(seedDates: string[], compatibilityDate?: string | null) {
    super('LEGACY_BOOKING_SEED_REQUIRED');
    this.seedDates = seedDates;
    this.compatibilityDate = compatibilityDate;
  }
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

async function loadComplexDataForBookingOps(
  complexId: string,
  adapter: BookingMutationAdapter
): Promise<any | null> {
  const cacheKey = String(complexId || '').trim();
  if (!cacheKey) return null;
  const cached = adapter.getCachedComplexDoc(cacheKey);
  if (cached) {
    return cached.exists ? cached.data : null;
  }
  try {
    return await adapter.fetchComplexDocData(cacheKey);
  } catch (e) {
    console.warn('[BookingLock] Error leyendo complejo para normalización:', e);
    return null;
  }
}

async function precheckOperationExistsForBooking(
  targetComplexId: string,
  operationId: string,
  adapter: BookingMutationAdapter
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

async function precheckUserDocAccessibleForBooking(
  userId: string | null | undefined,
  targetComplexId: string,
  adapter: BookingMutationAdapter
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

export async function getOverlappingCourtIdsWithAdapter(
  complexId: string,
  targetCourtId: string,
  adapter: BookingMutationAdapter
): Promise<string[]> {
  try {
    const cacheKey = String(complexId || '').trim();
    if (!cacheKey) return [String(targetCourtId)];
    const cachedComp = adapter.getCachedComplexDoc(cacheKey);
    if (cachedComp) {
      return cachedComp.exists && cachedComp.data
        ? getOverlappingCourtIdsFromList(cachedComp.data, targetCourtId)
        : [String(targetCourtId)];
    }
    const fetchedData = await adapter.fetchComplexDocData(cacheKey);
    if (!fetchedData) return [String(targetCourtId)];
    return getOverlappingCourtIdsFromList(fetchedData, targetCourtId);
  } catch (e) {
    console.warn('[BookingLock] Error reading overlapping courts:', e);
    return [String(targetCourtId)];
  }
}

export async function syncUserMetricsWithBookingsWithAdapter(
  userId: string | number,
  userPhone: string | undefined,
  complexId: string | undefined,
  preloadedUserData: any | undefined,
  adapter: BookingMutationAdapter,
  options?: { rethrowOnError?: boolean }
): Promise<void> {
  const uId = String(userId || '');
  if ((!uId || uId === '0') && !userPhone) return;

  try {
    let bookings: any[] = [];
    const normalizedComplexKey = complexId ? String(complexId).trim() : undefined;

    let hasTargetUser = Boolean(uId && !isSyntheticClientId(uId));
    let uData: any = preloadedUserData || null;
    let resolvedUserDocId: string = uId;

    if (!uData && hasTargetUser && normalizedComplexKey) {
      const cachedRaw = getCachedClientById(normalizedComplexKey, uId, { allowStale: true });
      if (cachedRaw) uData = cachedRaw;
    }

    if (!uData) {
      if (hasTargetUser) {
        if (normalizedComplexKey) {
          try {
            const accessible = await precheckUserDocAccessibleForBooking(
              uId,
              normalizedComplexKey,
              adapter
            );
            if (accessible) {
              const pointRes = await adapter.fetchClientByIdForSync({
                complexId: normalizedComplexKey,
                clientId: uId,
                allowHidden: true,
              });
              if (pointRes.found && pointRes.client) {
                uData = pointRes.client;
                resolvedUserDocId = String(pointRes.client.id);
              }
            }
          } catch (pointErr) {
            if (!isPermissionDeniedError(pointErr)) {
              throw pointErr;
            }
          }
        } else {
          try {
            const uSnap = await adapter.fetchDoc(USERS_COLLECTION, uId);
            if (uSnap.exists && uSnap.data) {
              uData = uSnap.data;
              resolvedUserDocId = uSnap.id;
            }
          } catch (docErr) {
            if (!isPermissionDeniedError(docErr)) {
              throw docErr;
            }
          }
        }
      }

      if (!uData && userPhone && normalizedComplexKey) {
        const cleanPhone = String(userPhone).trim();
        const phoneLookup = await adapter.findClientByPhoneForSync({
          complexId: normalizedComplexKey,
          phone: cleanPhone,
          includeHidden: true,
        });
        if (phoneLookup.found && phoneLookup.client?.id) {
          hasTargetUser = true;
          uData = phoneLookup.client;
          resolvedUserDocId = String(phoneLookup.client.id);
        }
      }

      if (!uData) {
        return;
      }
    }

    if (!hasTargetUser || !uData) return;

    const effectiveComplexId = complexId || resolveExplicitClientOriginComplexId(uData);
    const effectiveCacheKey = effectiveComplexId ? String(effectiveComplexId).trim() : undefined;
    if (!effectiveCacheKey || !isClientAccessibleToComplex(uData, effectiveCacheKey)) {
      return;
    }
    if (effectiveCacheKey && resolvedUserDocId && !isSyntheticClientId(resolvedUserDocId)) {
      upsertClientInCache(
        effectiveCacheKey,
        { id: resolvedUserDocId, ...uData },
        { provenance: 'point_lookup', forceOverwrite: false }
      );
    }

    const cachedComplexForSync = effectiveCacheKey
      ? adapter.getCachedComplexDoc(effectiveCacheKey)
      : undefined;
    bookings = await fetchPlayerBookingsForMetricsSync({
      complexId: effectiveCacheKey,
      complexDoc: cachedComplexForSync?.data,
      userId: uId,
      canonicalId: uData?.canonicalId ? String(uData.canonicalId) : undefined,
      userPhone,
      adapter: adapter.queryAdapter,
    });

    if (effectiveComplexId) {
      bookings = bookings.filter((b) => {
        const bComp = b.complexId;
        return !bComp || isSameComplex(bComp, effectiveComplexId);
      });
    }

    const totalBookings = bookings.length;
    const validBookings = bookings.filter((b) => {
      const st = String(b.status || '').toLowerCase();
      return st !== 'cancelled' && st !== 'cancelado';
    });

    const cachedComp = effectiveCacheKey ? adapter.getCachedComplexDoc(effectiveCacheKey) : undefined;
    const complexSchedule =
      cachedComp?.exists && cachedComp.data
        ? normalizeComplexSchedule(cachedComp.data)
        : normalizeComplexSchedule(null);
    const now = new Date();
    const totalPlayed = validBookings.filter((b) => isBookingPlayed(b, now, complexSchedule)).length;

    const dates = validBookings.map((b) => b.date).filter(Boolean).sort();
    const firstDate = dates[0] || null;
    const lastDate = dates[dates.length - 1] || '';

    const existingActivationDate = uData.activationDate || null;
    const activationDate = existingActivationDate || firstDate;
    const lastGameDate =
      !uData.lastGameDate || (lastDate && lastDate > uData.lastGameDate)
        ? lastDate || uData.lastGameDate || ''
        : uData.lastGameDate;
    const nextIsActivated = Boolean(activationDate);

    if (
      Number(uData.totalBookings ?? -1) === totalBookings &&
      Number(uData.totalMatchesPlayed ?? uData.matches_played ?? -1) === totalPlayed &&
      Boolean(uData.isActivated) === nextIsActivated &&
      (uData.activationDate || null) === activationDate &&
      String(uData.lastGameDate || '') === String(lastGameDate || '')
    ) {
      return;
    }

    const nextUpdatedIso = new Date().toISOString();
    await adapter.updateDoc(USERS_COLLECTION, resolvedUserDocId, {
      totalBookings,
      totalMatchesPlayed: totalPlayed,
      matches_played: totalPlayed,
      isActivated: nextIsActivated,
      activationDate,
      lastGameDate,
      updatedAt: nextUpdatedIso,
    });
    if (effectiveCacheKey && resolvedUserDocId && !isSyntheticClientId(resolvedUserDocId)) {
      patchClientInCache(effectiveCacheKey, resolvedUserDocId, {
        totalBookings,
        totalMatchesPlayed: totalPlayed,
        matches_played: totalPlayed,
        isActivated: nextIsActivated,
        activationDate,
        lastGameDate,
        updatedAt: nextUpdatedIso,
      });
    }
    console.log(
      `[Firestore] Métricas de ciclo de vida actualizadas para usuario ${resolvedUserDocId}: ${totalBookings} reservas, ${totalPlayed} jugados`
    );
  } catch (err) {
    console.warn('[Firestore] Error sincronizando métricas de usuario:', err);
    if (options?.rethrowOnError) {
      throw err;
    }
  }
}

export async function createBookingWithAdapter(
  data: {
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
  },
  adapter: BookingMutationAdapter
): Promise<string> {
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
    throw new Error(
      `La seña o pago inicial ($${deposit.toLocaleString()}) no puede superar el precio de la reserva ($${price.toLocaleString()}).`
    );
  }

  const status =
    data.status === 'confirmed'
      ? 'confirmado'
      : data.status === 'cancelled'
        ? 'cancelado'
        : data.status || 'confirmado';
  const isCancelledBooking = isBookingCancelledStatus(status);
  const rawUserIdInput = String(data.userId || data.host_id || '0').trim();
  let resolvedUserId = rawUserIdInput;
  let resolvedUserName = resolveClientName(data);

  if (!resolvedUserId || resolvedUserId === '0' || resolvedUserId.startsWith('derived_')) {
    const cachedMatch = findHiddenOrExistingClientInCache(targetComplexId, {
      id: rawUserIdInput,
      phone: data.userPhone || data.clientPhone,
      canonicalId: data.canonicalId || (data as any).canonicalUserId,
    });
    if (cachedMatch?.id && !String(cachedMatch.id).startsWith('derived_')) {
      resolvedUserId = String(cachedMatch.id);
      if (resolvedUserName === 'NN' && cachedMatch.name && !isGenericClientPlaceholder(cachedMatch.name)) {
        resolvedUserName = cachedMatch.name.trim();
      }
    }
  }

  const effectiveReactivateUserId = !isSyntheticClientId(resolvedUserId) ? resolvedUserId : null;
  const isJogoSource = data.createdSource === 'jogo';
  const canAccessUserDoc =
    !isJogoSource && effectiveReactivateUserId
      ? await precheckUserDocAccessibleForBooking(effectiveReactivateUserId, targetComplexId, adapter)
      : false;
  const verifiedLocalClientId =
    canAccessUserDoc && effectiveReactivateUserId ? effectiveReactivateUserId : null;

  if (resolvedUserName === 'NN' && verifiedLocalClientId) {
    const cachedRawUser = getCachedClientById(targetComplexId, verifiedLocalClientId, {
      allowStale: true,
    });
    if (cachedRawUser?.name && !isGenericClientPlaceholder(cachedRawUser.name)) {
      resolvedUserName = cachedRawUser.name.trim();
    }
  }

  const newBookingId = adapter.generateNewBookingId();

  const rawCanonId =
    data.canonicalId || (data as any).canonicalUserId || (data as any).personId || (data as any).erpUserId;
  const validCanonId =
    typeof rawCanonId === 'string' && rawCanonId.trim()
      ? rawCanonId.trim()
      : typeof rawCanonId === 'number'
        ? String(rawCanonId)
        : null;

  const rawCanonName = (data as any).canonicalName;
  const validCanonName =
    typeof rawCanonName === 'string' && rawCanonName.trim() ? rawCanonName.trim() : null;

  const rawHistId = (data as any).historicalId;
  const validHistId =
    typeof rawHistId === 'string' && rawHistId.trim()
      ? rawHistId.trim()
      : typeof rawHistId === 'number'
        ? String(rawHistId)
        : null;

  const rawHistIds = (data as any).historicalIds;
  const validHistIds = Array.isArray(rawHistIds)
    ? rawHistIds.map((h: any) => String(h || '').trim()).filter(Boolean)
    : [];

  const bookingPhone = (data.userPhone || data.clientPhone || '').trim();
  const bookingUserRef = !isSyntheticClientId(resolvedUserId) ? resolvedUserId : null;
  const ticketCode = `B-${newBookingId.slice(0, 6).toUpperCase()}`;
  const idemKey = data.idempotencyKey ? String(data.idempotencyKey) : `booking_dep_${newBookingId}`;

  const rawPayments: Array<{
    amount: number;
    paymentMethod?: FinancialPaymentMethod | string;
    method?: string;
    notes?: string;
  }> = Array.isArray(data.payments)
    ? data.payments
    : deposit > 0
      ? [
          {
            amount: deposit,
            paymentMethod: data.paymentMethod !== undefined ? data.paymentMethod : 'cash',
          },
        ]
      : [];

  const movCategory: FinancialMovementCategory =
    deposit >= price && price > 0 ? 'booking_settlement' : 'booking_deposit';

  let legacySeedBookings: Array<Record<string, any>> = [];
  let didFetchSeed = false;
  let finalPersistedDate = data.date;
  let finalPersistedStartTime = rawStartTime;
  let finalActualCollected = deposit;
  let createdCachePayload: Record<string, any> | null = null;
  let reactivatedUserTransition: {
    client: Record<string, any>;
    previousClient: Record<string, any>;
  } | null = null;

  for (let attempt = 0; attempt < 2; attempt++) {
    reactivatedUserTransition = null;
    try {
      await adapter.runTransaction(async (transaction) => {
        const [compSnap, userSnap] = await Promise.all([
          transaction.getDoc(COMPLEJOS_COLLECTION, targetComplexId),
          verifiedLocalClientId
            ? transaction.getDoc(USERS_COLLECTION, verifiedLocalClientId)
            : Promise.resolve(null),
        ]);

        let txResolvedUserName = resolvedUserName;
        if (txResolvedUserName === 'NN' && userSnap && userSnap.exists && userSnap.data) {
          const uData = userSnap.data;
          if (uData?.name && !isGenericClientPlaceholder(uData.name)) {
            txResolvedUserName = String(uData.name).trim();
          }
        }

        const compData = compSnap.exists ? compSnap.data : null;
        const schedule = normalizeComplexSchedule(compData);
        const resolved = resolveBookingForPersistence(data, schedule, {
          enforceOperationalWindow: !isCancelledBooking,
        });
        if (!isResolvedBookingPersistence(resolved)) {
          throw new Error('reason' in resolved ? resolved.reason : 'Reserva temporalmente inválida.');
        }

        const authUid = adapter.getCurrentAuthUid();
        const built =
          price > 0 || deposit > 0
            ? buildSingleMovementPayload({
                payments: rawPayments,
                complexId: targetComplexId,
                operationId: `${newBookingId}-booking`,
                bookingId: newBookingId,
                ticketCode,
                flow: 'income',
                category: movCategory,
                responsibleName: txResolvedUserName,
                userId: verifiedLocalClientId || bookingUserRef,
                userPhone: bookingPhone,
                operatorId: authUid || data.ownerId || 'pos_operator',
                notes:
                  data.notes ||
                  `Cobro reserva ${resolvedCourtName} ${resolved.persistedDate} ${resolved.persistedStartTime}`,
                idempotencyKey: idemKey,
              })
            : null;

        const actualCollected = built
          ? built.totalAmount
          : Array.isArray(data.payments)
            ? 0
            : deposit;
        finalActualCollected = actualCollected;
        const trackedKeys = built ? [idemKey] : [];

        const affectedCourts = getOverlappingCourtIdsFromList(compData, resolvedCourtId);
        const lockDescriptors = buildLockDescriptors(
          targetComplexId,
          affectedCourts,
          resolved.temporal.calendarDatesSpanned
        );
        const lockSnaps = await Promise.all(
          lockDescriptors.map((d) => transaction.getDoc(BOOKING_LOCKS_COLLECTION, d.lockKey))
        );

        const lockSnapshotsByKey: Record<
          string,
          { exists: boolean; data: Record<string, any> | null }
        > = {};
        let hasUninitializedLock = false;
        lockDescriptors.forEach((desc, idx) => {
          const snap = lockSnaps[idx];
          const snapData = snap.exists ? snap.data : null;
          lockSnapshotsByKey[desc.lockKey] = {
            exists: snap.exists,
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
          adapter.timestampFromMillis(ms)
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
          paymentStatus:
            actualCollected >= price && price > 0
              ? 'pagado'
              : actualCollected > 0
                ? 'seña'
                : 'pendiente',
          payment_status:
            actualCollected >= price && price > 0
              ? 'paid'
              : actualCollected > 0
                ? 'partial'
                : 'pending',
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
          ...(trackedKeys.length > 0
            ? { idempotencyKey: idemKey, idempotencyKeys: trackedKeys }
            : {}),
          ...(validCanonId ? { canonicalId: validCanonId, canonicalUserId: validCanonId } : {}),
          ...(validCanonName ? { canonicalName: validCanonName } : {}),
          ...(validHistId ? { historicalId: validHistId } : {}),
          ...(validHistIds.length > 0 ? { historicalIds: validHistIds } : {}),
          ownerId: authUid || data.ownerId || '',
          adminId: data.adminId || '',
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
          ...temporalFields,
        };

        for (const mutation of lockPlan.mutations) {
          if (!mutation.shouldWrite) continue;
          transaction.setDoc(
            BOOKING_LOCKS_COLLECTION,
            mutation.descriptor.lockKey,
            {
              complexId: targetComplexId,
              courtId: mutation.descriptor.courtId,
              date: mutation.descriptor.calendarDate,
              bookings: mutation.bookingsMap,
              lockProtocolVersion: mutation.lockProtocolVersion,
              updatedAt: adapter.serverTimestamp(),
            },
            { merge: true }
          );
        }

        transaction.setDoc(BOOKINGS_COLLECTION, newBookingId, adapter.cleanDocument(payload));
        createdCachePayload = {
          ...payload,
          startAt: new Date(resolved.temporal.startAtMs).toISOString(),
          endAt: new Date(resolved.temporal.endAtMs).toISOString(),
        };

        if (price > 0 || actualCollected > 0) {
          const amountPending = Math.max(0, price - actualCollected);
          const initialPaymentStatus: OperationPaymentStatus =
            actualCollected >= price && price > 0
              ? 'paid'
              : actualCollected > 0
                ? 'partial'
                : 'unpaid';

          transaction.setDoc(OPERATIONS_COLLECTION, `${newBookingId}-booking`, {
            id: `${newBookingId}-booking`,
            complexId: targetComplexId,
            ticketCode,
            operationType: 'court_booking',
            bookingId: newBookingId,
            responsibleType: bookingUserRef ? 'user' : 'anonymous',
            userId: bookingUserRef,
            clientId: verifiedLocalClientId,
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
            ...(trackedKeys.length > 0
              ? { idempotencyKey: idemKey, idempotencyKeys: trackedKeys }
              : {}),
            notes:
              payload.notes ||
              `Reserva ${resolvedCourtName} ${temporalFields.date} ${temporalFields.startTime}`,
            createdAt: adapter.serverTimestamp(),
            updatedAt: adapter.serverTimestamp(),
            createdBy: authUid || payload.ownerId || 'pos_operator',
          });

          if (built) {
            transaction.setDoc(FINANCIAL_MOVEMENTS_COLLECTION, built.movId, built.movDocData);

            transaction.setDoc(IDEMPOTENCY_COLLECTION, idemKey, {
              idempotencyKey: idemKey,
              complexId: targetComplexId,
              operationId: `${newBookingId}-booking`,
              bookingId: newBookingId,
              amount: built.totalAmount,
              paymentMethod: built.paymentMethod,
              flow: 'income',
              status: 'completed',
              movementId: built.movId,
              createdAt: adapter.serverTimestamp(),
              completedAt: adapter.serverTimestamp(),
            });
          }
        }

        if (verifiedLocalClientId && userSnap && userSnap.exists && userSnap.data) {
          const reactivatePatch = buildUserReactivationPatch(userSnap.data, targetComplexId, {
            arrayUnion: adapter.arrayUnion,
            arrayRemove: adapter.arrayRemove,
          });
          if (reactivatePatch) {
            transaction.updateDoc(USERS_COLLECTION, verifiedLocalClientId, reactivatePatch);
            const aliases = getComplexAliasIds(targetComplexId);
            const prevHidden = Array.isArray(userSnap.data.hiddenForComplexIds)
              ? userSnap.data.hiddenForComplexIds.map(String)
              : [];
            const prevDeleted = Array.isArray(userSnap.data.deletedByComplexIds)
              ? userSnap.data.deletedByComplexIds.map(String)
              : [];
            reactivatedUserTransition = {
              previousClient: { id: verifiedLocalClientId, ...userSnap.data },
              client: {
                ...userSnap.data,
                id: verifiedLocalClientId,
                hiddenForComplexIds: prevHidden.filter((h) => !aliases.includes(h)),
                deletedByComplexIds: prevDeleted.filter((h) => !aliases.includes(h)),
                ...(userSnap.data.status === 'inactivo' ? { status: 'activo' } : {}),
                updatedAt: new Date().toISOString(),
              },
            };
          }
        }
      });
      if (verifiedLocalClientId && reactivatedUserTransition) {
        upsertClientInCache(targetComplexId, reactivatedUserTransition.client as any, {
          provenance: 'mutation_patch',
          forceOverwrite: true,
        });
        invalidateClientsCacheCompat(targetComplexId, [verifiedLocalClientId]);
      } else if (verifiedLocalClientId) {
        const prevCachedUser = getCachedClientById(targetComplexId, verifiedLocalClientId, {
          allowStale: true,
        });
        if (
          prevCachedUser &&
          isClientAccessibleToComplex(prevCachedUser, targetComplexId) &&
          (isUserHiddenForComplex(prevCachedUser, targetComplexId) ||
            prevCachedUser.status === 'inactivo')
        ) {
          const aliases = getComplexAliasIds(targetComplexId);
          const prevHidden = Array.isArray((prevCachedUser as any).hiddenForComplexIds)
            ? (prevCachedUser as any).hiddenForComplexIds.map(String)
            : [];
          patchClientInCache(targetComplexId, verifiedLocalClientId, {
            hiddenForComplexIds: prevHidden.filter((h) => !aliases.includes(h)),
            ...(prevCachedUser.status === 'inactivo' ? { status: 'activo' } : {}),
            updatedAt: new Date().toISOString(),
          });
          invalidateClientsCacheCompat(targetComplexId, [verifiedLocalClientId]);
        }
      }
      break;
    } catch (err) {
      if (err instanceof LegacyBookingSeedRequiredError && !didFetchSeed) {
        legacySeedBookings = await fetchBoundedLegacyBookingsForDatesWithCache({
          complexId: targetComplexId,
          calendarDates: err.seedDates,
          compatibilityDate: err.compatibilityDate,
          adapter: adapter.queryAdapter,
        });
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
    ...(createdRange ? { ranges: [createdRange] } : {}),
    bookingIds: [newBookingId],
    createdSource: createdSourceTag,
    nextStatus: status,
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
    const clientUid = verifiedLocalClientId ? [verifiedLocalClientId] : [];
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
  console.log(
    '[Firestore] Reserva creada atómicamente sin colisiones en bookings/',
    newBookingId,
    finalPersistedDate,
    finalPersistedStartTime
  );

  if (verifiedLocalClientId) {
    syncUserMetricsWithBookingsWithAdapter(
      verifiedLocalClientId,
      bookingPhone,
      targetComplexId,
      undefined,
      adapter
    );
  } else if (!bookingUserRef && bookingPhone && !isJogoSource) {
    syncUserMetricsWithBookingsWithAdapter('', bookingPhone, targetComplexId, undefined, adapter);
  }

  if (reactivatedUserTransition && adapter.onClientProjectionSync) {
    await adapter.onClientProjectionSync({
      complexId: targetComplexId,
      client: reactivatedUserTransition.client,
      previousClient: reactivatedUserTransition.previousClient,
    });
  }

  if (adapter.onBookingProjectionSync && createdCachePayload) {
    await adapter.onBookingProjectionSync({
      complexId: targetComplexId,
      bookingId: newBookingId,
      beforeBooking: null,
      afterBooking: createdCachePayload,
    });
  }

  return newBookingId;
}

function invalidateClientsCacheCompat(complexId: string, clientIds: string[]) {
  invalidateClientsCache(complexId, {
    clientIds,
    reason: 'booking_reactivated_client',
  });
}

export async function updateBookingWithAdapter(
  bookingId: string | number,
  patch: Record<string, any>,
  adapter: BookingMutationAdapter
): Promise<void> {
  const strBookingId = String(bookingId);
  const opDocId = `${strBookingId}-booking`;

  const isScheduleChange = hasScheduleOrCourtOrStatusChange(patch);

  const editIdemKey = patch.idempotencyKey ? String(patch.idempotencyKey).trim() : null;

  let legacySeedBookings: Array<Record<string, any>> = [];
  let didFetchSeed = false;
  let resolvedBookingComplexId = '';
  let resolvedBookingCreatedSource: 'jogo' | 'complejo' = 'complejo';
  const invalidationDates: string[] = [];
  let previousUserIdForSync = '';
  let previousUserPhoneForSync = '';
  let beforeBookingSnapshot: Record<string, any> | null = null;
  let reactivatedUserTransition: {
    client: Record<string, any>;
    previousClient: Record<string, any>;
  } | null = null;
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
    nextUserDebt: undefined as number | undefined,
    createdSource: 'complejo' as 'jogo' | 'complejo',
    previousStatus: undefined as string | undefined,
    nextStatus: undefined as string | undefined,
  };

  const precheckedUserAccessMap = new Map<string, boolean>();
  let preBookingData: Record<string, any> | null = null;
  try {
    const preBookingSnap = await adapter.fetchDoc(BOOKINGS_COLLECTION, strBookingId);
    if (preBookingSnap.exists && preBookingSnap.data) {
      preBookingData = preBookingSnap.data;
    }
  } catch (preErr) {
    if (!isPermissionDeniedError(preErr)) {
      throw preErr;
    }
  }

  const preComplexHint = String(preBookingData?.complexId || patch.complexId || '').trim();
  const preOpCheck =
    preComplexHint
      ? await precheckOperationExistsForBooking(preComplexHint, opDocId, adapter)
      : { exists: false, opData: null };
  const preIsJogo = preBookingData?.createdSource === 'jogo';
  const preOrigHostId = String(preBookingData?.userId || preBookingData?.host_id || '').trim();
  const prePatchHostId =
    patch.userId !== undefined || patch.host_id !== undefined
      ? String(patch.userId ?? patch.host_id ?? '').trim()
      : '';
  const candidatePrecheckUserIds = Array.from(
    new Set(
      [
        prePatchHostId,
        preOrigHostId,
        String(preOpCheck.opData?.userId || '').trim(),
      ].filter((id) => Boolean(id) && !isSyntheticClientId(id))
    )
  );
  if (preComplexHint) {
    for (const candUid of candidatePrecheckUserIds) {
      if (preIsJogo && preOrigHostId && candUid === preOrigHostId) {
        precheckedUserAccessMap.set(candUid, false);
        continue;
      }
      const accessible = await precheckUserDocAccessibleForBooking(candUid, preComplexHint, adapter);
      precheckedUserAccessMap.set(candUid, accessible);
    }
  }

  for (let attempt = 0; attempt < 2; attempt++) {
    reactivatedUserTransition = null;
    try {
      await adapter.runTransaction(async (transaction) => {
        const bSnap = await transaction.getDoc(BOOKINGS_COLLECTION, strBookingId);
        if (!bSnap.exists || !bSnap.data) {
          throw new Error('Reserva no encontrada');
        }

        const curr = bSnap.data;
        beforeBookingSnapshot = { id: strBookingId, ...curr };
        previousUserIdForSync = String(curr.userId || curr.host_id || '').trim();
        previousUserPhoneForSync = String(
          curr.userPhone || curr.clientPhone || curr.host_phone || ''
        ).trim();
        const targetComplexId = String(curr.complexId || patch.complexId || '').trim();
        if (!targetComplexId) {
          throw new Error('La reserva no tiene un complexId válido.');
        }
        resolvedBookingComplexId = targetComplexId;
        resolvedBookingCreatedSource = curr.createdSource === 'jogo' ? 'jogo' : 'complejo';
        txMeta.createdSource = resolvedBookingCreatedSource;
        const existingDate = extractCanonicalBookingDate(curr);
        if (existingDate) invalidationDates.push(existingDate);

        const opSnap = await transaction.getDoc(OPERATIONS_COLLECTION, opDocId);
        const opData = opSnap.exists ? opSnap.data : null;
        const idemSnap = editIdemKey
          ? await transaction.getDoc(IDEMPOTENCY_COLLECTION, editIdemKey)
          : null;
        const compSnap = isScheduleChange
          ? await transaction.getDoc(COMPLEJOS_COLLECTION, targetComplexId)
          : null;

        const hasExplicitClientIdPatch = patch.userId !== undefined || patch.host_id !== undefined;
        let effectiveUserId = hasExplicitClientIdPatch
          ? String(patch.userId ?? patch.host_id ?? '0').trim()
          : String(curr.userId || opData?.userId || '').trim();
        if (!effectiveUserId || effectiveUserId === '0' || effectiveUserId.startsWith('derived_')) {
          const fallbackPhone = hasExplicitClientIdPatch
            ? (patch.userPhone ?? patch.clientPhone ?? '')
            : patch.userPhone || patch.clientPhone || curr.userPhone || curr.clientPhone;
          const cachedMatch = findHiddenOrExistingClientInCache(targetComplexId, {
            id: effectiveUserId,
            phone: fallbackPhone,
            canonicalId: hasExplicitClientIdPatch
              ? patch.canonicalId
              : patch.canonicalId || curr.canonicalId,
          });
          if (cachedMatch?.id && !String(cachedMatch.id).startsWith('derived_')) {
            effectiveUserId = String(cachedMatch.id);
          }
        }
        const hasRealUserRef = !isSyntheticClientId(effectiveUserId);
        const isUnchangedJogoHost =
          curr.createdSource === 'jogo' &&
          effectiveUserId === String(curr.userId || curr.host_id || '').trim();
        const cachedUserAccess =
          hasRealUserRef && !isUnchangedJogoHost
            ? Boolean(getCachedClientById(targetComplexId, effectiveUserId, { allowStale: true }))
            : false;
        const canAccessEffectiveUser =
          hasRealUserRef &&
          !isUnchangedJogoHost &&
          (precheckedUserAccessMap.get(effectiveUserId) === true || cachedUserAccess);
        const userSnap = canAccessEffectiveUser
          ? await transaction.getDoc(USERS_COLLECTION, effectiveUserId)
          : null;

        const oldCourtId = String(curr.courtId || curr.court_id || 'c_1');
        const oldDate = curr.date;
        const newCourtId = String(patch.courtId || patch.court_id || oldCourtId);
        const newDate = patch.date || oldDate;
        const newStart = patch.startTime || curr.startTime || '18:00';
        const newStatus = patch.status !== undefined ? patch.status : curr.status;
        const isCancelled =
          isBookingCancelledStatus(newStatus) ||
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
        const lockSnapshotsByKey: Record<
          string,
          { exists: boolean; data: Record<string, any> | null }
        > = {};
        let affectedCourtsByLockCourtId: Record<string, string[]> = {};

        if (isScheduleChange) {
          compData = compSnap && compSnap.exists ? compSnap.data : null;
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

          const uniqueDescriptors = new Map<string, LockKeyDescriptor>();
          oldDescriptors.forEach((d) => uniqueDescriptors.set(d.lockKey, d));
          newDescriptors.forEach((d) => uniqueDescriptors.set(d.lockKey, d));

          const descriptorList = Array.from(uniqueDescriptors.values());
          const lockSnaps = await Promise.all(
            descriptorList.map((d) => transaction.getDoc(BOOKING_LOCKS_COLLECTION, d.lockKey))
          );

          descriptorList.forEach((desc, idx) => {
            const snap = lockSnaps[idx];
            lockSnapshotsByKey[desc.lockKey] = {
              exists: snap.exists,
              data: snap.exists ? snap.data : null,
            };
          });

          if (
            !didFetchSeed &&
            shouldCheckSlotAndWindow &&
            resolvedPersistence &&
            newDescriptors.some(
              (d) =>
                lockSnapshotsByKey[d.lockKey]?.data?.lockProtocolVersion !==
                BOOKING_LOCK_PROTOCOL_VERSION
            )
          ) {
            throw new LegacyBookingSeedRequiredError(
              resolvedPersistence.temporal.calendarDatesSpanned,
              resolvedPersistence.persistedDate
            );
          }

          affectedCourtsByLockCourtId = buildAffectedCourtsByLockCourt(compData, descriptorList);
        }

        if (isCancelled && curr.createdSource === 'jogo') {
          throw new Error(
            'Las reservas generadas por Jogo no pueden cancelarse ni eliminarse desde el complejo.'
          );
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
            adapter.timestampFromMillis(ms)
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
        } else if (
          sanitizedPatch.createdSource !== undefined &&
          sanitizedPatch.createdSource !== 'jogo'
        ) {
          sanitizedPatch.createdSource = 'complejo';
        }

        const currPrice = Math.max(
          0,
          Number(curr.price ?? curr.price_total ?? opData?.contractualAmount ?? 0)
        );
        const currPaid = Math.max(
          0,
          Number(opData?.totalCollected ?? curr.deposit ?? curr.amount_paid ?? 0)
        );
        const nextPrice =
          patch.price !== undefined
            ? Math.max(0, Number(patch.price) || 0)
            : patch.price_total !== undefined
              ? Math.max(0, Number(patch.price_total) || 0)
              : currPrice;

        const hasExplicitDelta =
          patch.deltaPaid !== undefined || patch.deltaPayments !== undefined;
        const isIdemCompleted = Boolean(
          idemSnap && idemSnap.exists && idemSnap.data?.status === 'completed'
        );

        const deltaPaymentsList: Array<{
          amount: number;
          paymentMethod?: FinancialPaymentMethod | string;
          method?: string;
          notes?: string;
        }> =
          Array.isArray(patch.deltaPayments) && patch.deltaPayments.length > 0
            ? patch.deltaPayments
            : Number(patch.deltaPaid || 0) > 0
              ? [
                  {
                    amount: Number(patch.deltaPaid),
                    paymentMethod: normalizeMonetaryPaymentMethod(patch.paymentMethod) || 'cash',
                  },
                ]
              : [];

        const ticketCode = opData?.ticketCode || `B-${strBookingId.slice(0, 6).toUpperCase()}`;
        const bookingClientId = hasRealUserRef ? effectiveUserId : null;
        const verifiedLocalClientId =
          canAccessEffectiveUser && bookingClientId ? bookingClientId : null;

        const movementIdemKey = editIdemKey || `booking_edit_${strBookingId}_${Date.now()}`;
        const provisionalNextPaid =
          currPaid + deltaPaymentsList.reduce((s, p) => s + Math.max(0, Number(p.amount) || 0), 0);
        const deltaCategory: FinancialMovementCategory =
          provisionalNextPaid >= nextPrice && nextPrice > 0
            ? 'booking_settlement'
            : 'booking_deposit';

        const effectiveNotesDate = resolvedPersistence?.persistedDate || newDate;
        const effectiveNotesStart = resolvedPersistence?.persistedStartTime || newStart;

        const authUid = adapter.getCurrentAuthUid();
        const builtDeltaMov =
          !isCancelled && !isIdemCompleted && deltaPaymentsList.length > 0
            ? buildSingleMovementPayload({
                payments: deltaPaymentsList,
                complexId: targetComplexId,
                operationId: opDocId,
                bookingId: strBookingId,
                ticketCode,
                flow: 'income',
                category: deltaCategory,
                responsibleName: resolvedClientName,
                userId: bookingClientId,
                userPhone: resolvedClientPhone,
                operatorId: authUid || curr.ownerId || 'pos_operator',
                notes:
                  patch.notes ||
                  `Cobro reserva ${patch.courtName || curr.courtName || 'Cancha'} ${effectiveNotesDate} ${effectiveNotesStart}`,
                idempotencyKey: movementIdemKey,
              })
            : null;

        const deltaPaidAmount = builtDeltaMov ? builtDeltaMov.totalAmount : 0;
        const nextTotalPaid = isCancelled
          ? currPaid
          : hasExplicitDelta
            ? Math.max(0, currPaid + deltaPaidAmount)
            : patch.deposit !== undefined
              ? Math.max(0, Number(patch.deposit) || 0)
              : patch.amount_paid !== undefined
                ? Math.max(0, Number(patch.amount_paid) || 0)
                : currPaid;

        if (!isCancelled && nextPrice > 0 && nextTotalPaid > nextPrice + 0.01) {
          throw new Error(
            `El monto cobrado ($${nextTotalPaid.toLocaleString()}) no puede superar el precio total de la reserva ($${nextPrice.toLocaleString()}).`
          );
        }

        const totalRefunded = Number(opData?.totalRefunded ?? curr.totalRefunded ?? 0);
        const opBalances = calculateFinancialBalances({
          contractualAmount: nextPrice,
          totalCollected: nextTotalPaid,
          totalRefunded,
          isCancelled,
          retainDepositOnCancel: true,
        });

        const bookingPayStatusEs = isCancelled
          ? 'cancelled'
          : nextTotalPaid >= nextPrice && nextPrice > 0
            ? 'pagado'
            : nextTotalPaid > 0
              ? 'seña'
              : 'pendiente';
        const bookingPayStatusEn = isCancelled
          ? 'cancelled'
          : nextTotalPaid >= nextPrice && nextPrice > 0
            ? 'paid'
            : nextTotalPaid > 0
              ? 'partial'
              : 'pending';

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
          sanitizedPatch.idempotencyKeys = adapter.arrayUnion(movementIdemKey);
        }

        let clearedDebt = 0;
        let remainingOpDebt = Number(opData?.currentAccountDebtAmount || 0);
        if (deltaPaidAmount > 0 && remainingOpDebt > 0) {
          const clearing = calculateCurrentAccountClearing(remainingOpDebt, deltaPaidAmount);
          clearedDebt = clearing.clearedDebtAmount;
          remainingOpDebt = clearing.remainingOperationDebt;
        }

        if (clearedDebt > 0) {
          if (
            !verifiedLocalClientId ||
            !userSnap ||
            !userSnap.exists ||
            !userSnap.data ||
            !isClientAccessibleToComplex(userSnap.data, targetComplexId)
          ) {
            throw new Error(
              'No es posible modificar la deuda en cuenta corriente porque la operación no tiene una ficha local válida en el complejo activo.'
            );
          }
        }

        if (isScheduleChange && lockMutationsToApply.length > 0) {
          for (const mutation of lockMutationsToApply) {
            if (!mutation.shouldWrite) continue;
            transaction.setDoc(
              BOOKING_LOCKS_COLLECTION,
              mutation.descriptor.lockKey,
              {
                complexId: targetComplexId,
                courtId: mutation.descriptor.courtId,
                date: mutation.descriptor.calendarDate,
                bookings: mutation.bookingsMap,
                lockProtocolVersion: mutation.lockProtocolVersion,
                updatedAt: adapter.serverTimestamp(),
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
        const nextCanonicalDate =
          resolvedPersistence?.persistedDate || String(newDate || '').trim();
        const currStartTimeStr = String(curr.startTime || curr.start_time || '').trim();
        const nextStartTimeStr =
          resolvedPersistence?.persistedStartTime || String(newStart || '').trim();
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
            : typeof curr.startAtMs === 'number' && Number.isFinite(curr.startAtMs)
              ? curr.startAtMs
              : undefined;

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
        const currOwnerPhone = String(
          curr.userPhone || curr.clientPhone || curr.host_phone || ''
        ).trim();
        const nextOwnerPhone =
          patch.userPhone !== undefined || patch.clientPhone !== undefined
            ? String(patch.userPhone ?? patch.clientPhone ?? '').trim()
            : currOwnerPhone;
        const currOwnerName = String(
          curr.userName || curr.clientName || curr.host_name || ''
        ).trim();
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

        const currPayStatusRaw = String(curr.paymentStatus || curr.payment_status || '')
          .toLowerCase()
          .trim();
        const priceOrPaidChanged =
          Math.abs(nextPrice - currPrice) > 0.001 ||
          Math.abs(nextTotalPaid - currPaid) > 0.001 ||
          deltaPaidAmount > 0;
        const explicitPayStatusChanged =
          (patch.paymentStatus !== undefined || patch.payment_status !== undefined) &&
          String(patch.paymentStatus ?? patch.payment_status ?? '')
            .toLowerCase()
            .trim() !== currPayStatusRaw;
        const createdNewOp = !opSnap.exists && !isCancelled && (nextPrice > 0 || nextTotalPaid > 0);
        const hasFinancialImpact = Boolean(
          priceOrPaidChanged ||
            explicitPayStatusChanged ||
            (cancelledTransition &&
              (opSnap.exists ||
                currPrice > 0 ||
                nextPrice > 0 ||
                currPaid > 0 ||
                nextTotalPaid > 0)) ||
            createdNewOp ||
            (opSnap.exists && ownerActuallyChanged) ||
            clearedDebt > 0
        );

        const cacheNowIso = new Date().toISOString();
        const persistedPatchDate = extractCanonicalBookingDate(sanitizedPatch);
        if (persistedPatchDate) invalidationDates.push(persistedPatchDate);
        if (isCancelled) {
          transaction.updateDoc(
            BOOKINGS_COLLECTION,
            strBookingId,
            adapter.cleanDocument({
              ...sanitizedPatch,
              status: 'cancelado',
              cancelledSource: 'complejo',
              cancelledAt: cacheNowIso,
              updatedAt: cacheNowIso,
            })
          );
        } else {
          transaction.updateDoc(
            BOOKINGS_COLLECTION,
            strBookingId,
            adapter.cleanDocument({
              ...sanitizedPatch,
              updatedAt: cacheNowIso,
            })
          );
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
        if (opSnap.exists) {
          const opPatch: Record<string, any> = {
            updatedAt: adapter.serverTimestamp(),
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
              const mappedPs =
                ps === 'pagado'
                  ? 'paid'
                  : ps === 'seña'
                    ? 'partial'
                    : ps === 'pendiente'
                      ? 'unpaid'
                      : ps;
              opPatch.paymentStatus = mappedPs;
              plainOpPatch.paymentStatus = mappedPs;
            }
          }
          if (patch.userId !== undefined || patch.host_id !== undefined) {
            opPatch.userId = bookingClientId;
            opPatch.clientId = verifiedLocalClientId;
            opPatch.responsibleType = bookingClientId ? 'user' : 'anonymous';
            plainOpPatch.userId = bookingClientId;
            plainOpPatch.clientId = verifiedLocalClientId;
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
            opPatch.idempotencyKeys = adapter.arrayUnion(movementIdemKey);
          }
          transaction.updateDoc(OPERATIONS_COLLECTION, opDocId, adapter.cleanDocument(opPatch));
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
          opExisted: opSnap.exists,
          opPatchForCache,
          bookingCachePatch,
          nextUserId: verifiedLocalClientId || '',
          nextUserPhone: nextOwnerPhone,
          nextUserDebt: undefined,
          createdSource: resolvedBookingCreatedSource,
          previousStatus: curr.status ? String(curr.status) : undefined,
          nextStatus: isCancelled
            ? 'cancelado'
            : patch.status !== undefined
              ? String(patch.status)
              : curr.status
                ? String(curr.status)
                : undefined,
        };

        if (!opSnap.exists && !isCancelled && (nextPrice > 0 || nextTotalPaid > 0)) {
          transaction.setDoc(OPERATIONS_COLLECTION, opDocId, {
            id: opDocId,
            complexId: targetComplexId,
            ticketCode,
            operationType: 'court_booking',
            bookingId: strBookingId,
            responsibleType: bookingClientId ? 'user' : 'anonymous',
            userId: bookingClientId,
            clientId: verifiedLocalClientId,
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
            ...(builtDeltaMov
              ? { idempotencyKey: movementIdemKey, idempotencyKeys: [movementIdemKey] }
              : {}),
            notes:
              patch.notes ||
              curr.notes ||
              `Reserva ${patch.courtName || curr.courtName || 'Cancha'} ${effectiveNotesDate} ${effectiveNotesStart}`,
            createdAt: adapter.serverTimestamp(),
            updatedAt: adapter.serverTimestamp(),
            createdBy: authUid || curr.ownerId || 'pos_operator',
          });
        }

        if (builtDeltaMov && deltaPaidAmount > 0) {
          transaction.setDoc(
            FINANCIAL_MOVEMENTS_COLLECTION,
            builtDeltaMov.movId,
            builtDeltaMov.movDocData
          );

          const targetIdemKey = editIdemKey || movementIdemKey;
          transaction.setDoc(IDEMPOTENCY_COLLECTION, targetIdemKey, {
            idempotencyKey: movementIdemKey,
            complexId: targetComplexId,
            operationId: opDocId,
            bookingId: strBookingId,
            amount: builtDeltaMov.totalAmount,
            paymentMethod: builtDeltaMov.paymentMethod,
            flow: 'income',
            status: 'completed',
            movementId: builtDeltaMov.movId,
            createdAt: adapter.serverTimestamp(),
            completedAt: adapter.serverTimestamp(),
          });
        }

        if (hasRealUserRef && userSnap && userSnap.exists && userSnap.data) {
          const uData = userSnap.data;
          const isOwnOrigin = isClientAccessibleToComplex(uData, targetComplexId);
          const reactivationPatch = !isCancelled
            ? buildUserReactivationPatch(uData, targetComplexId, {
                arrayUnion: adapter.arrayUnion,
                arrayRemove: adapter.arrayRemove,
              })
            : null;
          const userPatch: Record<string, any> = reactivationPatch ? { ...reactivationPatch } : {};

          if (clearedDebt > 0 && isOwnOrigin) {
            const currentUserDebt = Math.max(0, Number(uData?.debt || 0));
            const nextDebtVal = Math.max(0, currentUserDebt - clearedDebt);
            userPatch.debt = nextDebtVal;
            userPatch.updatedAt = adapter.serverTimestamp();
            txMeta.nextUserDebt = nextDebtVal;
          }

          if (reactivationPatch) {
            const aliases = getComplexAliasIds(targetComplexId);
            const prevHidden = Array.isArray(uData.hiddenForComplexIds)
              ? uData.hiddenForComplexIds.map(String)
              : [];
            const prevDeleted = Array.isArray(uData.deletedByComplexIds)
              ? uData.deletedByComplexIds.map(String)
              : [];
            reactivatedUserTransition = {
              previousClient: { id: effectiveUserId, ...uData },
              client: {
                ...uData,
                id: effectiveUserId,
                hiddenForComplexIds: prevHidden.filter((h) => !aliases.includes(h)),
                deletedByComplexIds: prevDeleted.filter((h) => !aliases.includes(h)),
                ...(uData.status === 'inactivo' ? { status: 'activo' } : {}),
                ...(txMeta.nextUserDebt !== undefined ? { debt: txMeta.nextUserDebt } : {}),
                updatedAt: new Date().toISOString(),
              },
            };
          }

          if (Object.keys(userPatch).length > 0) {
            transaction.updateDoc(USERS_COLLECTION, effectiveUserId, userPatch);
          }
        }
      });
      if (reactivatedUserTransition && resolvedBookingComplexId) {
        upsertClientInCache(resolvedBookingComplexId, reactivatedUserTransition.client as any, {
          provenance: 'mutation_patch',
          forceOverwrite: true,
        });
        invalidateClientsCacheCompat(resolvedBookingComplexId, [reactivatedUserTransition.client.id]);
      }
      break;
    } catch (err) {
      if (err instanceof LegacyBookingSeedRequiredError && !didFetchSeed) {
        const targetComplexId = String(patch.complexId || '').trim();
        let resolvedCompId = targetComplexId;
        if (!resolvedCompId) {
          const fallbackSnap = await adapter.fetchDoc(BOOKINGS_COLLECTION, strBookingId).catch(() => null);
          const fData = fallbackSnap && fallbackSnap.exists ? fallbackSnap.data : null;
          resolvedCompId = String(fData?.complexId || '').trim();
        }
        if (resolvedCompId) {
          legacySeedBookings = await fetchBoundedLegacyBookingsForDatesWithCache({
            complexId: resolvedCompId,
            calendarDates: err.seedDates,
            compatibilityDate: err.compatibilityDate,
            adapter: adapter.queryAdapter,
          });
          didFetchSeed = true;
          continue;
        }
      }
      throw err;
    }
  }

  const affectedComplexId = String(resolvedBookingComplexId || patch.complexId || '').trim();
  if (affectedComplexId) {
    const validInvalidationDates = Array.from(
      new Set(invalidationDates.filter((d) => isValidIsoDate(d)))
    ).sort();
    const updatedRanges = validInvalidationDates.map((d) => ({ startDate: d, endDate: d }));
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
      patchFinanceEntityInCache(affectedComplexId, 'operations', opDocId, txMeta.opPatchForCache);
    }
    if (
      txMeta.nextUserDebt !== undefined &&
      txMeta.nextUserId &&
      !isSyntheticClientId(txMeta.nextUserId)
    ) {
      patchClientDebtInCache(affectedComplexId, String(txMeta.nextUserId), Number(txMeta.nextUserDebt));
    }

    invalidateBookingsCache(affectedComplexId, {
      ...(updatedRanges.length > 0 ? { ranges: updatedRanges } : {}),
      bookingIds: [strBookingId],
      createdSource: txMeta.createdSource,
      ...(txMeta.previousStatus ? { previousStatus: txMeta.previousStatus } : {}),
      ...(txMeta.nextStatus ? { nextStatus: txMeta.nextStatus } : {}),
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
      const touchedUsers = [
        txMeta.nextUserId || patch.userId || previousUserIdForSync,
      ].filter((u): u is string => Boolean(u && String(u) !== '0' && !String(u).startsWith('derived_')));
      invalidateFinanceCache(affectedComplexId, {
        collections: txMeta.hasDeltaPayment ? ['operations', 'financial_movements'] : ['operations'],
        operationIds: [opDocId],
        bookingIds: [strBookingId],
        timeWindowMs: { startMs: nowMs, endMs: nowMs },
        affectsPending: true,
        userIds: touchedUsers,
        reason: txMeta.cancelledTransition ? 'booking_cancelled' : 'booking_updated',
      });
    }
  }

  const shouldSyncUserMetrics =
    txMeta.ownerChanged ||
    txMeta.statusChanged ||
    txMeta.cancelledTransition ||
    txMeta.temporalChanged;
  if (shouldSyncUserMetrics) {
    const finalUserId = txMeta.nextUserId;
    const finalPhone = txMeta.nextUserPhone || patch.userPhone || patch.clientPhone;
    const canSyncFinalUser = Boolean(
      finalUserId &&
        !isSyntheticClientId(finalUserId) &&
        (precheckedUserAccessMap.get(finalUserId) === true ||
          Boolean(
            affectedComplexId && getCachedClientById(affectedComplexId, finalUserId, { allowStale: true })
          ))
    );
    if (canSyncFinalUser) {
      syncUserMetricsWithBookingsWithAdapter(
        finalUserId,
        finalPhone,
        resolvedBookingComplexId || patch.complexId,
        undefined,
        adapter
      );
    } else if (finalPhone && txMeta.createdSource !== 'jogo') {
      syncUserMetricsWithBookingsWithAdapter(
        '',
        finalPhone,
        resolvedBookingComplexId || patch.complexId,
        undefined,
        adapter
      );
    }
    const canSyncPrevUser = Boolean(
      previousUserIdForSync &&
        !isSyntheticClientId(previousUserIdForSync) &&
        previousUserIdForSync !== String(finalUserId || '') &&
        (precheckedUserAccessMap.get(previousUserIdForSync) === true ||
          Boolean(
            affectedComplexId &&
              getCachedClientById(affectedComplexId, previousUserIdForSync, { allowStale: true })
          ))
    );
    if (canSyncPrevUser) {
      syncUserMetricsWithBookingsWithAdapter(
        previousUserIdForSync,
        previousUserPhoneForSync,
        resolvedBookingComplexId || patch.complexId,
        undefined,
        adapter
      );
    }
  }

  if (reactivatedUserTransition && affectedComplexId && adapter.onClientProjectionSync) {
    await adapter.onClientProjectionSync({
      complexId: affectedComplexId,
      client: reactivatedUserTransition.client,
      previousClient: reactivatedUserTransition.previousClient,
    });
  }

  if (adapter.onBookingProjectionSync && affectedComplexId && beforeBookingSnapshot) {
    const mergedAfterSnapshot: Record<string, any> = {
      ...beforeBookingSnapshot,
      ...(txMeta.bookingCachePatch || {}),
      ...(patch.players !== undefined ? { players: patch.players } : {}),
    };
    await adapter.onBookingProjectionSync({
      complexId: affectedComplexId,
      bookingId: strBookingId,
      beforeBooking: beforeBookingSnapshot,
      afterBooking: mergedAfterSnapshot,
    });
  }
}

export async function permanentlyDeleteBookingWithAdapter(
  bookingId: string | number,
  adapter: BookingMutationAdapter
): Promise<{ success: boolean; deletedUserId?: string | null }> {
  const strId = String(bookingId);

  const bookingSnap = await adapter.fetchDoc(BOOKINGS_COLLECTION, strId);
  if (!bookingSnap.exists || !bookingSnap.data) {
    return { success: true };
  }

  const bData = bookingSnap.data;
  if (bData?.createdSource === 'jogo') {
    throw new Error(
      'Las reservas generadas por Jogo no pueden cancelarse ni eliminarse desde el complejo.'
    );
  }
  const deletedCreatedSource: 'jogo' | 'complejo' =
    bData?.createdSource === 'jogo' ? 'jogo' : 'complejo';
  const deletedPreviousStatus = bData?.status ? String(bData.status) : undefined;
  const deletedBookingDate = extractCanonicalBookingDate(bData);
  const deletedInvalidationRange =
    deletedBookingDate && isValidIsoDate(deletedBookingDate)
      ? { startDate: deletedBookingDate, endDate: deletedBookingDate }
      : undefined;
  const userId = bData.userId || bData.host_id || null;
  const targetComplexId = String(bData.complexId || '').trim();
  const complexCandidates = targetComplexId ? [targetComplexId] : [];
  const courtId = String(bData.courtId || bData.court_id || 'c_1');

  const directOpId = `${strId}-booking`;
  let debtToRevert = 0;

  const trackedIdemKeys = new Set<string>([`booking_dep_${strId}`]);
  if (bData.idempotencyKey) trackedIdemKeys.add(String(bData.idempotencyKey));
  if (Array.isArray(bData.idempotencyKeys)) {
    bData.idempotencyKeys.forEach((k: any) => k && trackedIdemKeys.add(String(k)));
  }

  const deletedOpIds = new Set<string>([directOpId]);
  const deletedMovIds = new Set<string>();
  const deletedTxIds = new Set<string>();
  const dependencyDeleteRefs: Array<{
    collectionName: string;
    kind: 'op' | 'mov' | 'tx' | 'idem';
    id: string;
  }> = [];
  const queuedDeletePaths = new Set<string>();
  const queueDeleteRef = (
    collectionName: string,
    kind: 'op' | 'mov' | 'tx' | 'idem',
    id: string
  ) => {
    const key = `${collectionName}/${id}`;
    if (!id || queuedDeletePaths.has(key)) return;
    queuedDeletePaths.add(key);
    dependencyDeleteRefs.push({ collectionName, kind, id });
  };

  const directOpSnap = await adapter.fetchDoc(OPERATIONS_COLLECTION, directOpId);
  if (directOpSnap.exists && directOpSnap.data) {
    const opD = directOpSnap.data;
    debtToRevert += Number(opD.currentAccountDebtAmount || 0);
    if (opD.idempotencyKey) trackedIdemKeys.add(String(opD.idempotencyKey));
    if (Array.isArray(opD.idempotencyKeys)) {
      opD.idempotencyKeys.forEach((k: any) => k && trackedIdemKeys.add(String(k)));
    }
    queueDeleteRef(OPERATIONS_COLLECTION, 'op', directOpId);
  }

  try {
    const opDocGroups = await Promise.all(
      complexCandidates.map((cid) =>
        adapter.queryWhereLimit(OPERATIONS_COLLECTION, [
          ['complexId', cid],
          ['bookingId', strId],
        ])
      )
    );
    opDocGroups.forEach((docsList) => {
      docsList.forEach((opDoc) => {
        const opD = opDoc.data;
        if (opD.bookingId === strId && !deletedOpIds.has(opDoc.id)) {
          deletedOpIds.add(opDoc.id);
          debtToRevert += Number(opD.currentAccountDebtAmount || 0);
          if (opD.idempotencyKey) trackedIdemKeys.add(String(opD.idempotencyKey));
          if (Array.isArray(opD.idempotencyKeys)) {
            opD.idempotencyKeys.forEach((k: any) => k && trackedIdemKeys.add(String(k)));
          }
          queueDeleteRef(OPERATIONS_COLLECTION, 'op', opDoc.id);
        }
      });
    });
  } catch (err: any) {
    if (err?.code === 'failed-precondition') {
      throw new Error(
        'La consulta acotada de operaciones por reserva requiere índice en Firestore; se abortó para evitar escaneo completo.'
      );
    }
    throw err;
  }

  let preResolvedUserData: any = null;
  let preResolvedUserExists = false;
  if (!isSyntheticClientId(userId)) {
    const strUserId = String(userId).trim();
    const rawUserInMemory =
      debtToRevert > 0 ? undefined : getCachedClientById(targetComplexId, strUserId, { allowStale: true });

    if (rawUserInMemory) {
      preResolvedUserData = rawUserInMemory;
      preResolvedUserExists = true;
    } else if (targetComplexId) {
      const pointUser = await adapter
        .fetchClientByIdForSync({
          complexId: targetComplexId,
          clientId: strUserId,
          allowHidden: true,
          forceRefresh: debtToRevert > 0,
        })
        .catch(() => null);
      if (pointUser?.found && pointUser.client) {
        preResolvedUserData = pointUser.client;
        preResolvedUserExists = true;
      }
    }
  }

  if (
    debtToRevert > 0 &&
    (!preResolvedUserExists ||
      !preResolvedUserData ||
      !targetComplexId ||
      !isClientAccessibleToComplex(preResolvedUserData, targetComplexId))
  ) {
    throw new Error(
      'No es posible eliminar la reserva porque mantiene deuda en cuenta corriente sin una ficha local válida en el complejo activo.'
    );
  }

  if (targetComplexId) {
    const compData = await loadComplexDataForBookingOps(targetComplexId, adapter);
    const schedule = normalizeComplexSchedule(compData);
    const affectedCourts = getOverlappingCourtIdsFromList(compData, courtId);
    const calendarDates = resolveLockCalendarDatesForBooking(bData, schedule);
    const descriptors = buildLockDescriptors(targetComplexId, affectedCourts, calendarDates);

    await Promise.all(
      descriptors.map((d) => adapter.releaseLockFieldOrRemoveBooking(d.lockKey, strId))
    );
  }

  try {
    const movDocGroups = await Promise.all(
      complexCandidates.map(async (cid) => {
        const [byBooking, ...byOps] = await Promise.all([
          adapter.queryWhereLimit(FINANCIAL_MOVEMENTS_COLLECTION, [
            ['complexId', cid],
            ['bookingId', strId],
          ]),
          ...Array.from(deletedOpIds).map((opKey) =>
            adapter.queryWhereLimit(FINANCIAL_MOVEMENTS_COLLECTION, [
              ['complexId', cid],
              ['operationId', opKey],
            ])
          ),
        ]);
        return [byBooking, ...byOps];
      })
    );
    movDocGroups
      .flat()
      .flat()
      .forEach((mDoc) => {
        const mD = mDoc.data;
        if (
          !deletedMovIds.has(mDoc.id) &&
          (mD.bookingId === strId || (mD.operationId && deletedOpIds.has(String(mD.operationId))))
        ) {
          deletedMovIds.add(mDoc.id);
          if (mD.idempotencyKey) trackedIdemKeys.add(String(mD.idempotencyKey));
          queueDeleteRef(FINANCIAL_MOVEMENTS_COLLECTION, 'mov', mDoc.id);
        }
      });
  } catch (err: any) {
    if (err?.code === 'failed-precondition') {
      throw new Error(
        'La consulta acotada de movimientos financieros por reserva requiere índice en Firestore; se abortó para evitar escaneo completo.'
      );
    }
    throw err;
  }

  try {
    const txDocGroups = await Promise.all(
      complexCandidates.map(async (cid) => {
        const [byBooking, ...byOps] = await Promise.all([
          adapter.queryWhereLimit(TRANSACTIONS_COLLECTION, [
            ['complexId', cid],
            ['bookingId', strId],
          ]),
          ...Array.from(deletedOpIds).map((opKey) =>
            adapter.queryWhereLimit(TRANSACTIONS_COLLECTION, [
              ['complexId', cid],
              ['operationId', opKey],
            ])
          ),
        ]);
        return [byBooking, ...byOps];
      })
    );
    txDocGroups
      .flat()
      .flat()
      .forEach((tDoc) => {
        const tD = tDoc.data;
        if (
          !deletedTxIds.has(tDoc.id) &&
          (tD.bookingId === strId || (tD.operationId && deletedOpIds.has(String(tD.operationId))))
        ) {
          deletedTxIds.add(tDoc.id);
          queueDeleteRef(TRANSACTIONS_COLLECTION, 'tx', tDoc.id);
        }
      });
  } catch (err: any) {
    if (err?.code === 'failed-precondition') {
      throw new Error(
        'La consulta acotada de transacciones legacy por reserva requiere índice en Firestore; se abortó para evitar escaneo completo.'
      );
    }
    throw err;
  }

  const idemSnaps = await Promise.all(
    Array.from(trackedIdemKeys)
      .filter(Boolean)
      .map(async (k) => {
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
  idemSnaps.forEach((snap) => {
    if (snap && snap.exists) {
      queueDeleteRef(IDEMPOTENCY_COLLECTION, 'idem', snap.id);
    }
  });

  let cachedUserData: any = preResolvedUserData;
  const userExists = preResolvedUserExists;
  let userDebtUpdateTargetId: string | null = null;
  let userDebtNextValue: number | null = null;

  if (!isSyntheticClientId(userId) && debtToRevert > 0 && userExists && cachedUserData) {
    const strUserId = String(userId).trim();
    if (isClientAccessibleToComplex(cachedUserData, targetComplexId)) {
      const currentDebt = Math.max(0, Number(cachedUserData?.debt || 0));
      const nextDebt = Math.max(0, currentDebt - debtToRevert);
      cachedUserData = { ...cachedUserData, debt: nextDebt };
      userDebtUpdateTargetId = strUserId;
      userDebtNextValue = nextDebt;
    }
  }

  await adapter.commitDeleteBookingBatches({
    dependencyDeletes: dependencyDeleteRefs.map((d) => ({
      collectionName: d.collectionName,
      id: d.id,
    })),
    bookingId: strId,
    userDebtUpdate:
      userDebtUpdateTargetId && userDebtNextValue !== null
        ? { userId: userDebtUpdateTargetId, nextDebt: userDebtNextValue }
        : null,
  });

  if (userDebtUpdateTargetId && userDebtNextValue !== null && userId && targetComplexId) {
    patchClientDebtInCache(targetComplexId, String(userId), userDebtNextValue);
  }

  let deletedUserId: string | null = null;
  let hiddenOrphanClientTransition: {
    client: Record<string, any>;
    previousClient: Record<string, any>;
  } | null = null;
  if (userId && String(userId) !== '0') {
    const strUserId = String(userId);
    try {
      const isCurrentAuthUser = adapter.getCurrentAuthUid() === strUserId;
      const uData = cachedUserData;
      const isActivatedOrAdmin =
        uData && (uData.category === 'admin' || uData.isActivated === true || uData.isOwner === true);
      const isPermanentOrForeignUser =
        uData &&
        (!isClientAccessibleToComplex(uData, targetComplexId) ||
          Boolean(uData.canonicalId || uData.canonicalUserId || uData.personId) ||
          (uData.phone && uData.name && !isGenericPlaceholderName(uData.name)));

      if (!userExists || isCurrentAuthUser || isActivatedOrAdmin || isPermanentOrForeignUser) {
        if (userExists) {
          await syncUserMetricsWithBookingsWithAdapter(
            strUserId,
            uData?.phone,
            targetComplexId,
            uData,
            adapter
          );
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
            deleteFinanceEntityFromCache(
              targetComplexId,
              'financial_movements',
              id,
              'booking_deleted'
            )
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
            ...(deletedInvalidationRange ? { ranges: [deletedInvalidationRange] } : {}),
            bookingIds: [strId],
            createdSource: deletedCreatedSource,
            ...(deletedPreviousStatus ? { previousStatus: deletedPreviousStatus } : {}),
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
          if (adapter.onBookingProjectionSync) {
            await adapter.onBookingProjectionSync({
              complexId: targetComplexId,
              bookingId: strId,
              beforeBooking: { id: strId, ...bData },
              afterBooking: null,
            });
          }
        }
        return { success: true, deletedUserId: null };
      }

      const cachedBookingsLookup = targetComplexId
        ? adapter.getCachedFullComplexBookings(targetComplexId)
        : undefined;
      let hasRemainingBooking = false;
      if (cachedBookingsLookup?.hit) {
        hasRemainingBooking = cachedBookingsLookup.rawDocs.some(
          (d) =>
            String(d.id) !== strId && String((d as any).userId || (d as any).host_id || '') === strUserId
        );
      } else {
        const otherBookingsGroups = await Promise.all(
          complexCandidates.map((cid) =>
            adapter.queryWhereLimit(
              BOOKINGS_COLLECTION,
              [
                ['complexId', cid],
                ['userId', strUserId],
              ],
              2
            )
          )
        );
        hasRemainingBooking = otherBookingsGroups
          .flat()
          .some(
            (d) => d.id !== strId && String(d.data.userId || d.data.host_id || '') === strUserId
          );
      }

      let hasRemainingOp = false;
      if (!hasRemainingBooking) {
        const otherOpsGroups = await Promise.all(
          complexCandidates.map(async (cid) => {
            try {
              return await adapter.queryWhereLimit(
                OPERATIONS_COLLECTION,
                [
                  ['complexId', cid],
                  ['userId', strUserId],
                ],
                5
              );
            } catch {
              return [] as Array<{ id: string; data: Record<string, any> }>;
            }
          })
        );
        hasRemainingOp = otherOpsGroups
          .flat()
          .some(
            (d) =>
              d.data.bookingId !== strId &&
              !deletedOpIds.has(d.id) &&
              String(d.data.userId || d.data.clientId || '') === strUserId
          );
      }

      if (
        !hasRemainingBooking &&
        !hasRemainingOp &&
        userExists &&
        uData &&
        isClientAccessibleToComplex(uData, targetComplexId)
      ) {
        const aliases = getComplexAliasIds(targetComplexId);
        const updatedIso = new Date().toISOString();
        await adapter.updateDoc(USERS_COLLECTION, strUserId, {
          hiddenForComplexIds: adapter.arrayUnion(...aliases),
          updatedAt: updatedIso,
        });
        deletedUserId = strUserId;
        markClientHiddenInCache(targetComplexId, strUserId);
        invalidateClientsCache(targetComplexId, {
          clientIds: [strUserId],
          invalidatePages: true,
          invalidateFullComplex: true,
          invalidatePhoneLookups: true,
          reason: 'booking_deleted_orphan_user',
        });
        const nextHiddenArr = Array.from(
          new Set([
            ...(Array.isArray(uData.hiddenForComplexIds) ? uData.hiddenForComplexIds.map(String) : []),
            ...aliases,
          ])
        );
        hiddenOrphanClientTransition = {
          previousClient: { id: strUserId, ...uData },
          client: {
            ...uData,
            id: strUserId,
            hiddenForComplexIds: nextHiddenArr,
            updatedAt: updatedIso,
          },
        };
      } else {
        await syncUserMetricsWithBookingsWithAdapter(
          strUserId,
          uData?.phone,
          targetComplexId,
          uData,
          adapter
        );
      }
    } catch (err) {
      console.warn('[Firestore] Error checking/cleaning associated user:', err);
      await syncUserMetricsWithBookingsWithAdapter(
        strUserId,
        cachedUserData?.phone,
        targetComplexId,
        cachedUserData,
        adapter
      );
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
      ...(deletedInvalidationRange ? { ranges: [deletedInvalidationRange] } : {}),
      bookingIds: [strId],
      createdSource: deletedCreatedSource,
      ...(deletedPreviousStatus ? { previousStatus: deletedPreviousStatus } : {}),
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
    if (adapter.onBookingProjectionSync) {
      await adapter.onBookingProjectionSync({
        complexId: targetComplexId,
        bookingId: strId,
        beforeBooking: { id: strId, ...bData },
        afterBooking: null,
      });
    }
    if (hiddenOrphanClientTransition && adapter.onClientProjectionSync) {
      await adapter.onClientProjectionSync({
        complexId: targetComplexId,
        client: hiddenOrphanClientTransition.client,
        previousClient: hiddenOrphanClientTransition.previousClient,
      });
    }
  }

  return { success: true, deletedUserId };
}

export async function registerBookingPaymentWithAdapter(
  params: {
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
  },
  adapter: BookingMutationAdapter
): Promise<{ success: boolean; movementId: string }> {
  const strBookingId = String(params.bookingId);
  const targetComplexId = String(params.complexId || '').trim();
  if (!targetComplexId) {
    throw new Error('complexId requerido para registrar pago de reserva.');
  }

  const rawPaymentsList = (
    Array.isArray(params.payments) && params.payments.length > 0
      ? params.payments
      : [{ amount: params.amount, paymentMethod: params.paymentMethod || 'cash', notes: params.notes }]
  )
    .map((p) => ({
      amount: Math.max(0, Number(p?.amount) || 0),
      paymentMethod: normalizeMonetaryPaymentMethod(p?.paymentMethod),
      notes: p?.notes,
    }))
    .filter(
      (
        p
      ): p is {
        amount: number;
        paymentMethod: FinancialPaymentMethod;
        notes: string | undefined;
      } => p.amount > 0 && p.paymentMethod !== null && p.paymentMethod !== 'mixed'
    );

  const payAmt = rawPaymentsList.reduce((sum, p) => sum + p.amount, 0);
  if (payAmt <= 0 || rawPaymentsList.length === 0) {
    throw new Error(
      'Debe seleccionar un medio de pago monetario válido (Efectivo, Transferencia, Tarjeta o Mercado Pago) con importe mayor a $0.'
    );
  }

  const opDocId = `${strBookingId}-booking`;
  const idemKey = params.idempotencyKey || `pay_booking_${strBookingId}_${Date.now()}`;

  const preOp = await precheckOperationExistsForBooking(targetComplexId, opDocId, adapter);
  const opDebtHint = Number(preOp.opData?.currentAccountDebtAmount || 0);
  const opUserHint = preOp.opData?.userId || preOp.opData?.clientId || null;
  const canReadOpUserDebt =
    preOp.exists && opDebtHint > 0 && !isSyntheticClientId(opUserHint)
      ? await precheckUserDocAccessibleForBooking(opUserHint, targetComplexId, adapter)
      : false;

  let bookingDateForCache: string | null = null;
  let resolvedClientIdForCache: string | null = null;
  try {
    const txRes = await adapter.runTransaction(async (t) => {
      const [bSnap, opSnap, idemSnap] = await Promise.all([
        t.getDoc(BOOKINGS_COLLECTION, strBookingId),
        preOp.exists ? t.getDoc(OPERATIONS_COLLECTION, opDocId) : Promise.resolve(null),
        t.getDoc(IDEMPOTENCY_COLLECTION, idemKey),
      ]);

      if (!bSnap.exists || !bSnap.data) {
        throw new Error(`Reserva '${strBookingId}' no encontrada.`);
      }

      if (idemSnap.exists && idemSnap.data?.status === 'completed') {
        return {
          success: true,
          movementId: idemSnap.data?.movementId || '',
          alreadyProcessed: true as const,
        };
      }

      const bData = bSnap.data;
      bookingDateForCache = resolveBookingCanonicalDateForCache(bData);
      const opExists = Boolean(opSnap && opSnap.exists);
      const opDataExisting = opExists ? opSnap!.data : null;
      const bookingClientId = bData.userId || bData.host_id || opDataExisting?.userId || null;
      if (!isSyntheticClientId(bookingClientId)) {
        resolvedClientIdForCache = String(bookingClientId).trim();
      }

      let canReadUserNow = canReadOpUserDebt;
      const hasOpDebt = opExists && Number(opDataExisting?.currentAccountDebtAmount || 0) > 0;
      const resolvedDebtUserId = opDataExisting?.userId || bookingClientId;
      if (!canReadUserNow && hasOpDebt && !isSyntheticClientId(resolvedDebtUserId)) {
        const cachedClient = getCachedClientById(targetComplexId, String(resolvedDebtUserId), {
          allowStale: true,
        });
        canReadUserNow = Boolean(cachedClient);
      }

      const targetDebtUserId =
        hasOpDebt && canReadUserNow && !isSyntheticClientId(resolvedDebtUserId)
          ? String(resolvedDebtUserId)
          : null;
      const userSnap = targetDebtUserId ? await t.getDoc(USERS_COLLECTION, targetDebtUserId) : null;

      const totalPrice = Number(bData.price ?? bData.price_total ?? 0);
      const previousPaid = Number(bData.amount_paid ?? bData.deposit ?? 0);
      const newPaid = previousPaid + payAmt;
      const newPending = Math.max(0, totalPrice - newPaid);
      const isFullyPaid = newPaid >= totalPrice - 0.01 && totalPrice > 0;
      const paymentStatusEs = isFullyPaid ? 'pagado' : 'seña';
      const paymentStatusEn = isFullyPaid ? 'paid' : 'partial';

      const ticketCode =
        opExists && opDataExisting?.ticketCode
          ? opDataExisting.ticketCode
          : `B-${strBookingId.slice(0, 6).toUpperCase()}`;

      const movCategory: FinancialMovementCategory = isFullyPaid
        ? 'booking_settlement'
        : 'booking_deposit';

      const resolvedBookingClient = resolveClientName(bData, null, opDataExisting);
      const resolvedBookingPhone = resolveClientPhone(bData, null, opDataExisting);

      let clearedDebt = 0;
      let remainingOpDebt = 0;
      if (hasOpDebt) {
        const clearing = calculateCurrentAccountClearing(
          Number(opDataExisting?.currentAccountDebtAmount || 0),
          payAmt
        );
        clearedDebt = clearing.clearedDebtAmount;
        remainingOpDebt = clearing.remainingOperationDebt;
      }

      if (clearedDebt > 0) {
        if (
          !targetDebtUserId ||
          !userSnap ||
          !userSnap.exists ||
          !userSnap.data ||
          !isClientAccessibleToComplex(userSnap.data, targetComplexId)
        ) {
          throw new Error(
            'No es posible modificar la deuda en cuenta corriente porque la operación no tiene una ficha local válida en el complejo activo.'
          );
        }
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
        userId: !isSyntheticClientId(bookingClientId) ? String(bookingClientId) : null,
        userPhone: resolvedBookingPhone,
        clearedCurrentAccountDebt: clearedDebt,
        notes:
          params.notes || `Cobro seña/saldo reserva ${bData.courtName || bData.court_name || 'Cancha'}`,
        operatorId: params.operatorId || 'pos_operator',
        idempotencyKey: idemKey,
      });

      if (!builtBookingPayMov) {
        throw new Error('El importe a cobrar debe ser mayor a $0.');
      }

      const movId = builtBookingPayMov.movId;

      t.setDoc(FINANCIAL_MOVEMENTS_COLLECTION, movId, builtBookingPayMov.movDocData);

      t.setDoc(IDEMPOTENCY_COLLECTION, idemKey, {
        idempotencyKey: idemKey,
        complexId: targetComplexId,
        operationId: opDocId,
        bookingId: strBookingId,
        amount: payAmt,
        paymentMethod: builtBookingPayMov.paymentMethod,
        flow: 'income',
        status: 'completed',
        movementId: movId,
        createdAt: adapter.serverTimestamp(),
        completedAt: adapter.serverTimestamp(),
      });

      if (opExists && opDataExisting) {
        t.updateDoc(OPERATIONS_COLLECTION, opDocId, {
          totalCollected: newPaid,
          netCollected: newPaid - (opDataExisting.totalRefunded || 0),
          amountPending: newPending,
          paymentStatus: paymentStatusEn,
          currentAccountDebtAmount: remainingOpDebt,
          idempotencyKeys: adapter.arrayUnion(idemKey),
          updatedAt: adapter.serverTimestamp(),
        });
      } else {
        const canAssociateLocalClient = Boolean(
          bData.createdSource !== 'jogo' &&
            !isSyntheticClientId(bookingClientId) &&
            (canReadOpUserDebt ||
              Boolean(
                getCachedClientById(targetComplexId, String(bookingClientId).trim(), {
                  allowStale: true,
                })
              ))
        );
        t.setDoc(OPERATIONS_COLLECTION, opDocId, {
          id: opDocId,
          complexId: targetComplexId,
          ticketCode,
          operationType: 'court_booking',
          bookingId: strBookingId,
          responsibleType: !isSyntheticClientId(bookingClientId) ? 'user' : 'anonymous',
          userId: !isSyntheticClientId(bookingClientId) ? String(bookingClientId).trim() : null,
          clientId: canAssociateLocalClient ? String(bookingClientId).trim() : null,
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
          createdAt: adapter.serverTimestamp(),
          updatedAt: adapter.serverTimestamp(),
          createdBy: params.operatorId || 'pos_operator',
        });
      }

      let bookingPayNextUserDebt: number | null = null;
      if (clearedDebt > 0 && targetDebtUserId && userSnap && userSnap.exists && userSnap.data) {
        const uData = userSnap.data;
        if (isClientAccessibleToComplex(uData, targetComplexId)) {
          const currentUserDebt = Math.max(0, Number(uData?.debt || 0));
          bookingPayNextUserDebt = Math.max(0, currentUserDebt - clearedDebt);
          t.updateDoc(USERS_COLLECTION, targetDebtUserId, {
            debt: bookingPayNextUserDebt,
            updatedAt: adapter.serverTimestamp(),
          });
        }
      }

      const bookingUpdatePayload: Record<string, any> = {
        deposit: newPaid,
        amount_paid: newPaid,
        paymentStatus: paymentStatusEs,
        payment_status: paymentStatusEn,
        idempotencyKeys: adapter.arrayUnion(idemKey),
        updatedAt: adapter.serverTimestamp(),
      };

      if (params.playerUpdate) {
        const pUpd = params.playerUpdate;
        const pAmt = Math.max(0, Number(pUpd.amount || payAmt));
        const playersList = Array.isArray(bData.players) ? [...bData.players] : [];

        const isTargetHost = Boolean(
          pUpd.isHost ||
            (pUpd.id && (pUpd.id === bData.userId || pUpd.id === bData.host_id)) ||
            (bData.host_name &&
              pUpd.name &&
              String(bData.host_name).trim().toLowerCase() === String(pUpd.name).trim().toLowerCase()) ||
            (bData.userName &&
              pUpd.name &&
              String(bData.userName).trim().toLowerCase() === String(pUpd.name).trim().toLowerCase())
        );

        const pIdx = playersList.findIndex(
          (p: any) =>
            (pUpd.id && (String(p.id) === String(pUpd.id) || String(p.userId) === String(pUpd.id))) ||
            (p.name &&
              pUpd.name &&
              String(p.name).trim().toLowerCase() === String(pUpd.name).trim().toLowerCase())
        );

        if (pIdx >= 0) {
          const prevAmt = Number(
            playersList[pIdx].amountPaid || playersList[pIdx].amount_paid || 0
          );
          playersList[pIdx] = {
            ...playersList[pIdx],
            amountPaid: prevAmt + pAmt,
            amount_paid: prevAmt + pAmt,
            has_paid: true,
            ...(isTargetHost ? { isHost: true } : {}),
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
            isHost: false,
          });
        }

        bookingUpdatePayload.players = playersList;
        if (isTargetHost) {
          const prevHostAmt = Number(bData.hostAmountPaid ?? bData.host_amount_paid ?? 0);
          bookingUpdatePayload.hostAmountPaid = prevHostAmt + pAmt;
          bookingUpdatePayload.host_amount_paid = prevHostAmt + pAmt;
        }
      }

      t.updateDoc(BOOKINGS_COLLECTION, strBookingId, bookingUpdatePayload);

      return {
        success: true,
        movementId: movId,
        beforeBooking: { id: strBookingId, ...bData },
        bookingPatch: bookingUpdatePayload,
        nextUserDebt: bookingPayNextUserDebt,
        opPatch: {
          totalCollected: newPaid,
          netCollected:
            opExists && opDataExisting ? newPaid - (opDataExisting.totalRefunded || 0) : newPaid,
          amountPending: newPending,
          paymentStatus: paymentStatusEn,
          currentAccountDebtAmount: opExists ? remainingOpDebt : 0,
        },
      };
    });
    if (!(txRes as any)?.alreadyProcessed) {
      if (
        (txRes as any).nextUserDebt !== null &&
        (txRes as any).nextUserDebt !== undefined &&
        resolvedClientIdForCache
      ) {
        patchClientDebtInCache(
          targetComplexId,
          resolvedClientIdForCache,
          Number((txRes as any).nextUserDebt)
        );
      }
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
      if (adapter.onBookingProjectionSync && params.playerUpdate && (txRes as any).beforeBooking) {
        const beforeB = (txRes as any).beforeBooking as Record<string, any>;
        const patchB = { ...((txRes as any).bookingPatch || {}) };
        delete patchB.updatedAt;
        delete patchB.idempotencyKeys;
        await adapter.onBookingProjectionSync({
          complexId: targetComplexId,
          bookingId: strBookingId,
          beforeBooking: beforeB,
          afterBooking: { ...beforeB, ...patchB },
        });
      }
    }
    return {
      success: txRes.success,
      movementId: txRes.movementId,
    };
  } catch (err) {
    if (isPermissionDeniedError(err)) {
      adapter.handlePermissionDeniedWrite(err, `${BOOKINGS_COLLECTION}/${strBookingId}`);
    }
    throw err;
  }
}

export async function cancelBookingWithPolicyWithAdapter(
  params: CancelBookingWithPolicyParams,
  adapter: BookingMutationAdapter
): Promise<{
  success: boolean;
  refundAmount: number;
  retainedAmount: number;
  finalPaymentStatus: string;
  refundMovementId?: string;
  alreadyProcessed?: boolean;
}> {
  let userIdToSync: string | null = null;
  let userAccessibleForSync = false;
  let resolvedComplexIdForCache: string = String(params.complexId || '').trim();
  let bookingDateForCache: string | null = null;
  const opDocId = `${params.bookingId}-booking`;

  const precheckedUserAccess = new Map<string, boolean>();
  let preCancelBooking: Record<string, any> | null = null;
  try {
    const preSnap = await adapter.fetchDoc(BOOKINGS_COLLECTION, params.bookingId);
    if (preSnap.exists && preSnap.data) {
      preCancelBooking = preSnap.data;
    }
  } catch (preErr) {
    if (!isPermissionDeniedError(preErr)) {
      throw preErr;
    }
  }
  const preCancelComplexHint = String(preCancelBooking?.complexId || params.complexId || '').trim();
  const preCancelOp =
    preCancelComplexHint
      ? await precheckOperationExistsForBooking(preCancelComplexHint, opDocId, adapter)
      : { exists: false, opData: null };
  const preCancelUserHint =
    preCancelBooking?.userId || preCancelBooking?.host_id || preCancelOp.opData?.userId || null;
  if (
    preCancelComplexHint &&
    preCancelBooking?.createdSource !== 'jogo' &&
    !isSyntheticClientId(preCancelUserHint)
  ) {
    const strHintUid = String(preCancelUserHint).trim();
    const ok = await precheckUserDocAccessibleForBooking(strHintUid, preCancelComplexHint, adapter);
    precheckedUserAccess.set(strHintUid, ok);
  }

  const result = await adapter.runTransaction(async (t) => {
    const [bSnap, idemSnap] = await Promise.all([
      t.getDoc(BOOKINGS_COLLECTION, params.bookingId),
      params.idempotencyKey
        ? t.getDoc(IDEMPOTENCY_COLLECTION, params.idempotencyKey)
        : Promise.resolve(null),
    ]);

    if (!bSnap.exists || !bSnap.data) {
      throw new Error(`Reserva '${params.bookingId}' no encontrada.`);
    }

    const bData = bSnap.data;
    bookingDateForCache = resolveBookingCanonicalDateForCache(bData);
    if (bData?.createdSource === 'jogo') {
      throw new Error(
        'Las reservas generadas por Jogo no pueden cancelarse ni eliminarse desde el complejo.'
      );
    }
    const isAlreadyCancelled = bData.status === 'cancelado' || bData.status === 'cancelled';

    if (idemSnap && idemSnap.exists && idemSnap.data?.status === 'completed') {
      return {
        success: true,
        refundAmount: Number(idemSnap.data?.amount || 0),
        retainedAmount: Number(bData.retainedAmount || 0),
        finalPaymentStatus: bData.paymentStatus || bData.payment_status || 'cancelled_unpaid',
        refundMovementId: idemSnap.data?.movementId,
        alreadyProcessed: true,
      };
    }

    if (isAlreadyCancelled) {
      return {
        success: true,
        refundAmount: Number(bData.totalRefunded || 0),
        retainedAmount: Number(bData.retainedAmount || 0),
        finalPaymentStatus: bData.paymentStatus || bData.payment_status || 'cancelled_unpaid',
        alreadyProcessed: true,
      };
    }

    const directOpSnap = await t.getDoc(OPERATIONS_COLLECTION, opDocId);
    const hasOp = directOpSnap.exists && Boolean(directOpSnap.data);

    const targetComplexId = String(bData.complexId || params.complexId || '').trim();
    if (targetComplexId) {
      resolvedComplexIdForCache = targetComplexId;
    }

    const rawUserId = bData.userId || bData.host_id || (hasOp ? directOpSnap.data!.userId : null);
    const cleanUserIdCandidate = !isSyntheticClientId(rawUserId) ? String(rawUserId).trim() : null;
    if (cleanUserIdCandidate) {
      userIdToSync = cleanUserIdCandidate;
    }
    const canReadUser = Boolean(
      cleanUserIdCandidate &&
        (precheckedUserAccess.get(cleanUserIdCandidate) === true ||
          Boolean(
            targetComplexId &&
              getCachedClientById(targetComplexId, cleanUserIdCandidate, { allowStale: true })
          ))
    );
    userAccessibleForSync = canReadUser;
    const userSnap =
      canReadUser && cleanUserIdCandidate
        ? await t.getDoc(USERS_COLLECTION, cleanUserIdCandidate)
        : null;

    const courtId = String(bData.courtId || bData.court_id || 'c_1');

    const lockEntries: Array<{ lockKey: string; snap: BookingMutationDocSnapshot }> = [];
    if (targetComplexId && courtId) {
      const compSnap = await t.getDoc(COMPLEJOS_COLLECTION, targetComplexId);
      const compData = compSnap.exists ? compSnap.data : null;
      const schedule = normalizeComplexSchedule(compData);
      const affectedCourts = getOverlappingCourtIdsFromList(compData, courtId);
      const calendarDates = resolveLockCalendarDatesForBooking(bData, schedule);
      const descriptors = buildLockDescriptors(targetComplexId, affectedCourts, calendarDates);
      const lockSnaps = await Promise.all(
        descriptors.map((d) => t.getDoc(BOOKING_LOCKS_COLLECTION, d.lockKey))
      );
      descriptors.forEach((desc, idx) => {
        lockEntries.push({ lockKey: desc.lockKey, snap: lockSnaps[idx] });
      });
    }

    const debtToExtinguishBeforeWrites =
      hasOp && directOpSnap.data ? Math.max(0, Number(directOpSnap.data.currentAccountDebtAmount || 0)) : 0;
    if (debtToExtinguishBeforeWrites > 0) {
      if (
        !cleanUserIdCandidate ||
        !canReadUser ||
        !userSnap ||
        !userSnap.exists ||
        !userSnap.data ||
        !isClientAccessibleToComplex(userSnap.data, String(targetComplexId || params.complexId))
      ) {
        throw new Error(
          'No es posible cancelar la reserva porque mantiene deuda en cuenta corriente sin una ficha local válida en el complejo activo.'
        );
      }
    }

    const contractualAmount = Number(bData.price ?? bData.price_total ?? 0);
    const totalCollected = Number(bData.deposit ?? bData.amount_paid ?? 0);
    const previousRefunds = Number(bData.totalRefunded ?? 0);

    const plan = calculateCancellationFinancialPlan({
      contractualAmount,
      totalCollected,
      previousRefunds,
      refundChoice: params.refundChoice,
      partialAmount: params.partialRefundAmount,
    });

    const refundMethod =
      plan.refundAmount > 0 && totalCollected > 0
        ? normalizeMonetaryPaymentMethod(params.refundPaymentMethod || 'cash') || 'cash'
        : 'other';

    t.updateDoc(BOOKINGS_COLLECTION, params.bookingId, {
      status: 'cancelado',
      cancelledSource: 'complejo',
      paymentStatus: plan.finalPaymentStatus,
      payment_status: plan.finalPaymentStatus,
      amountPending: 0,
      totalRefunded: previousRefunds + plan.refundAmount,
      retainedAmount: plan.retainedAmount,
      cancellationReason: params.reason || '',
      ...(params.idempotencyKey
        ? { idempotencyKeys: adapter.arrayUnion(params.idempotencyKey) }
        : {}),
      cancelledAt: adapter.serverTimestamp(),
      updatedAt: adapter.serverTimestamp(),
    });

    for (const entry of lockEntries) {
      if (entry.snap.exists && entry.snap.data) {
        const bMap = { ...(entry.snap.data.bookings || {}) };
        if (bMap[params.bookingId]) {
          delete bMap[params.bookingId];
          t.updateDoc(BOOKING_LOCKS_COLLECTION, entry.lockKey, {
            bookings: bMap,
            updatedAt: adapter.serverTimestamp(),
          });
        }
      }
    }

    let refundMovementId: string | undefined = undefined;
    if (plan.refundAmount > 0 && totalCollected > 0) {
      refundMovementId = generateFinanceUUID();
      const ticketCode =
        hasOp && directOpSnap.data?.ticketCode
          ? directOpSnap.data.ticketCode
          : `B-${params.bookingId.slice(0, 6).toUpperCase()}`;

      t.setDoc(FINANCIAL_MOVEMENTS_COLLECTION, refundMovementId, {
        id: refundMovementId,
        complexId: targetComplexId || params.complexId,
        operationId: opDocId,
        bookingId: params.bookingId,
        ticketCode,
        idempotencyKey: params.idempotencyKey || generateFinanceUUID(),
        flow: 'expense',
        category: 'refund',
        amount: plan.refundAmount,
        paymentMethod: refundMethod,
        effectiveDate: adapter.serverTimestamp(),
        userId: bData.userId || null,
        responsibleName: resolveClientName(bData),
        clearedCurrentAccountDebt: 0,
        notes: `Devolución seña reserva ${params.bookingId}: ${params.reason || ''}`,
        operatorId: params.operatorId,
        createdAt: adapter.serverTimestamp(),
      });

      if (params.idempotencyKey) {
        t.setDoc(IDEMPOTENCY_COLLECTION, params.idempotencyKey, {
          idempotencyKey: params.idempotencyKey,
          complexId: targetComplexId || params.complexId,
          operationId: opDocId,
          bookingId: params.bookingId,
          amount: plan.refundAmount,
          paymentMethod: refundMethod,
          flow: 'expense',
          status: 'completed',
          movementId: refundMovementId,
          createdAt: adapter.serverTimestamp(),
          completedAt: adapter.serverTimestamp(),
        });
      }
    } else if (params.idempotencyKey) {
      t.setDoc(IDEMPOTENCY_COLLECTION, params.idempotencyKey, {
        idempotencyKey: params.idempotencyKey,
        complexId: targetComplexId || params.complexId,
        bookingId: params.bookingId,
        amount: 0,
        paymentMethod: 'other',
        flow: 'expense',
        status: 'completed',
        createdAt: adapter.serverTimestamp(),
        completedAt: adapter.serverTimestamp(),
      });
    }

    if (hasOp && directOpSnap.data) {
      const opData = directOpSnap.data;
      const debtToExtinguish = Number(opData.currentAccountDebtAmount || 0);

      t.updateDoc(OPERATIONS_COLLECTION, opDocId, {
        originalContractualAmount: opData.contractualAmount ?? contractualAmount,
        contractualAmount: totalCollected,
        totalRefunded: (opData.totalRefunded || 0) + plan.refundAmount,
        netCollected: totalCollected - (opData.totalRefunded || 0) - plan.refundAmount,
        retainedAmount: plan.retainedAmount,
        amountPending: 0,
        paymentStatus: plan.finalPaymentStatus,
        status: 'cancelado',
        currentAccountDebtAmount: 0,
        ...(params.idempotencyKey
          ? { idempotencyKeys: adapter.arrayUnion(params.idempotencyKey) }
          : {}),
        notes: `${opData.notes ? opData.notes + ' | ' : ''}Cancelado: ${params.reason || ''}`,
        updatedAt: adapter.serverTimestamp(),
      });

      if (debtToExtinguish > 0 && userIdToSync && userSnap && userSnap.exists && userSnap.data) {
        const uData = userSnap.data;
        if (isClientAccessibleToComplex(uData, String(targetComplexId || params.complexId))) {
          const currentUserDebt = Math.max(0, Number(uData?.debt || 0));
          const nextUserDebt = Math.max(0, currentUserDebt - debtToExtinguish);
          t.updateDoc(USERS_COLLECTION, userIdToSync, {
            debt: nextUserDebt,
            updatedAt: adapter.serverTimestamp(),
          });
          if (userIdToSync && !isSyntheticClientId(userIdToSync)) {
            patchClientDebtInCache(
              String(targetComplexId || params.complexId),
              userIdToSync,
              nextUserDebt
            );
          }
        }
      }
    }

    return {
      success: true,
      refundAmount: plan.refundAmount,
      retainedAmount: plan.retainedAmount,
      finalPaymentStatus: plan.finalPaymentStatus,
      refundMovementId,
      hadFinancialImpact: contractualAmount > 0 || totalCollected > 0 || hasOp,
      beforeBooking: { id: params.bookingId, ...bData },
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
      patchFinanceEntityInCache(complexToInvalidate, 'operations', opDocId, {
        retainedAmount: result.retainedAmount,
        amountPending: 0,
        paymentStatus: result.finalPaymentStatus,
        status: 'cancelado',
        currentAccountDebtAmount: 0,
      });
    }
    invalidateBookingsCache(complexToInvalidate, {
      ...(bookingDateForCache
        ? { ranges: [{ startDate: bookingDateForCache, endDate: bookingDateForCache }] }
        : {}),
      bookingIds: [params.bookingId],
      createdSource: 'complejo',
      ...((result as any).beforeBooking?.status
        ? { previousStatus: String((result as any).beforeBooking.status) }
        : {}),
      nextStatus: 'cancelado',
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
        operationIds: [opDocId],
        bookingIds: [params.bookingId],
        timeWindowMs: { startMs: nowMs - 86400000, endMs: nowMs + 86400000 },
        affectsPending: true,
        userIds:
          userAccessibleForSync && userIdToSync && !isSyntheticClientId(userIdToSync)
            ? [userIdToSync]
            : [],
        reason: 'cancel_booking_policy',
      });
    }
  }

  if (userAccessibleForSync && userIdToSync) {
    try {
      syncUserMetricsWithBookingsWithAdapter(
        userIdToSync,
        undefined,
        complexToInvalidate || params.complexId,
        undefined,
        adapter
      );
    } catch {}
  }

  if (
    adapter.onBookingProjectionSync &&
    complexToInvalidate &&
    !result.alreadyProcessed &&
    (result as any).beforeBooking
  ) {
    const beforeB = (result as any).beforeBooking as Record<string, any>;
    await adapter.onBookingProjectionSync({
      complexId: complexToInvalidate,
      bookingId: params.bookingId,
      beforeBooking: beforeB,
      afterBooking: {
        ...beforeB,
        status: 'cancelado',
        cancelledSource: 'complejo',
        paymentStatus: result.finalPaymentStatus,
        payment_status: result.finalPaymentStatus,
        amountPending: 0,
        retainedAmount: result.retainedAmount,
      },
    });
  }

  return result;
}
