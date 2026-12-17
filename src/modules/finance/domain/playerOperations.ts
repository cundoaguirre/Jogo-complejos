/**
 * Capa pura de dominio para el historial comercial por jugador (UserDetailModal -> Historial / Deuda).
 * Reutiliza `unifyOperations` como única fuente de verdad evitando reconstrucciones paralelas
 * sobre `/operations`, `/transactions` y `/bookings`.
 */

import { normalizePhoneNumber } from '../../../lib/crmActivityIndex';
import { getCachedComplejoDocSnapshot } from '../../../lib/catalogs/catalogCache';
import { resolveComplexPhoneCountryCode } from '../../../shared/phone';
import {
  DEFAULT_COMPLEX_TIMEZONE,
  resolveTemporalTimeZone,
  type TemporalContext
} from '../../../shared/temporal';
import type { OperationDocument } from '../../../types';
import type {
  RawBookingSource,
  RawLegacyTransactionSource,
  RawOperationSource,
  UnifiedOperationRecord
} from '../types/finance.types';
import { parseFinanceDate } from './dateParsing';
import { unifyOperations } from './operations';
import { isEntityCancelled, isLegacyExpenseType } from './shared/legacyClassification';
import { isBookingOperation, isExpenseOperation } from './summary';

export interface PlayerIdentitySource {
  id?: string | number | null;
  name?: string | null;
  phone?: string | null;
  canonicalId?: string | null;
  personId?: string | null;
  erpUserId?: string | null;
  historicalId?: string | number | null;
  historicalIds?: ReadonlyArray<string | number>;
}

export interface BuildPlayerCommercialOperationsParams {
  user: PlayerIdentitySource | null | undefined;
  complexId?: string;
  operations: ReadonlyArray<RawOperationSource>;
  legacyTransactions: ReadonlyArray<RawLegacyTransactionSource>;
  bookings: ReadonlyArray<RawBookingSource>;
  normUserPhone?: string;
  formatDate?: (dateVal: any, timeFallback?: string) => string;
  temporalContext?: TemporalContext;
}

export interface PlayerCommercialOperationItem {
  id: string;
  ticketCode: string;
  rawDate: any;
  formattedDate: string;
  title: string;
  iconType: 'booking' | 'pos';
  contractualAmount: number;
  totalCollected: number;
  amountPending: number;
  isPending: boolean;
  originalDoc: OperationDocument;
  isCancelled: boolean;
  status: string;
  paymentStatus: string;
}

function getDateMillis(
  val: any,
  context: TemporalContext = DEFAULT_COMPLEX_TIMEZONE
): number {
  if (!val) return 0;
  const parsed = parseFinanceDate(val, context);
  if (parsed) return parsed.date.getTime();
  return 0;
}

export function buildPlayerCommercialOperations(
  params: BuildPlayerCommercialOperationsParams
): PlayerCommercialOperationItem[] {
  const {
    user,
    complexId = '',
    operations,
    legacyTransactions,
    bookings,
    formatDate,
    temporalContext
  } = params;

  if (!user) return [];

  const targetId = String(complexId || '').trim();
  const targetIds = targetId ? [targetId] : [];
  const cachedComplexDoc = targetId ? getCachedComplejoDocSnapshot(targetId)?.data : null;
  const tz = resolveTemporalTimeZone(temporalContext ?? cachedComplexDoc ?? DEFAULT_COMPLEX_TIMEZONE);
  const complexCountryCode =
    resolveComplexPhoneCountryCode(temporalContext) ??
    resolveComplexPhoneCountryCode(cachedComplexDoc);
  const normPhone =
    params.normUserPhone !== undefined
      ? params.normUserPhone
      : normalizePhoneNumber(user.phone || '', { countryCode: complexCountryCode });

  const userIdStr = String(user.id || '');
  const userCanonicalId = user.canonicalId || user.personId || user.erpUserId;
  const userHistoricalIds = Array.isArray(user.historicalIds)
    ? user.historicalIds.map(String)
    : [];
  if (user.historicalId !== undefined && user.historicalId !== null && String(user.historicalId) !== '') {
    userHistoricalIds.push(String(user.historicalId));
  }
  const userNameLower = user.name ? user.name.trim().toLowerCase() : '';

  const matchesPlayer = (entity: any): boolean => {
    if (!entity) return false;
    const eUserId = entity.userId || entity.clientId || entity.host_id;
    if (eUserId && userIdStr && String(eUserId) === userIdStr) return true;
    if (
      userCanonicalId &&
      entity.canonicalId &&
      String(entity.canonicalId) === String(userCanonicalId)
    ) {
      return true;
    }
    if (entity.historicalId && userHistoricalIds.includes(String(entity.historicalId))) {
      return true;
    }
    if (
      Array.isArray(entity.historicalIds) &&
      entity.historicalIds.some((hId: any) => userHistoricalIds.includes(String(hId)))
    ) {
      return true;
    }
    const ePhone = normalizePhoneNumber(
      entity.userPhone || entity.clientPhone || entity.phone || entity.host_phone || '',
      { countryCode: complexCountryCode }
    );
    if (normPhone && ePhone && ePhone === normPhone) return true;
    if (
      entity.userName &&
      userNameLower &&
      String(entity.userName).trim().toLowerCase() === userNameLower
    ) {
      return true;
    }
    if (
      entity.clientName &&
      userNameLower &&
      String(entity.clientName).trim().toLowerCase() === userNameLower
    ) {
      return true;
    }
    return false;
  };

  const bookingsById = new Map<string, RawBookingSource>();
  for (const b of bookings) {
    if (b && b.id !== undefined && b.id !== null) {
      bookingsById.set(String(b.id), b);
    }
  }

  const legacyTxById = new Map<string, RawLegacyTransactionSource>();
  for (const t of legacyTransactions) {
    if (t && t.id !== undefined && t.id !== null) {
      legacyTxById.set(String(t.id), t);
    }
  }

  const unifiedOps: UnifiedOperationRecord[] = unifyOperations({
    targetId,
    targetIds,
    operations: [...operations],
    bookings: [...bookings],
    legacyTransactions: [...legacyTransactions],
    temporalContext: tz
  });

  const list: PlayerCommercialOperationItem[] = [];

  for (const uOp of unifiedOps) {
    const rawTx = uOp.sourceKind === 'legacy_transaction' ? legacyTxById.get(uOp.id) : undefined;
    if (isExpenseOperation(uOp) || (rawTx && isLegacyExpenseType(rawTx.type))) {
      continue;
    }

    const resolvedBookingId =
      uOp.bookingId || (uOp.id.endsWith('-booking') ? uOp.id.replace(/-booking$/, '') : '');
    const linkedBooking = resolvedBookingId
      ? bookingsById.get(String(resolvedBookingId))
      : undefined;

    if (!matchesPlayer(uOp.originalDoc) && !matchesPlayer(linkedBooking) && !matchesPlayer(rawTx)) {
      continue;
    }

    const isBooking = isBookingOperation(uOp);
    const isCancelledOp =
      isEntityCancelled(uOp) ||
      isEntityCancelled(uOp.originalDoc) ||
      isEntityCancelled(linkedBooking) ||
      isEntityCancelled(rawTx);

    const collected = Number(uOp.totalCollected ?? 0);
    const contractual = isCancelledOp ? collected : Number(uOp.contractualAmount ?? 0);
    const pending = isCancelledOp ? 0 : Math.max(0, Number(uOp.amountPending ?? 0));
    const isPending = pending > 0 && uOp.paymentStatus !== 'paid' && !isCancelledOp;

    let title = 'Mostrador';
    if (isBooking) {
      if (linkedBooking && (linkedBooking.courtName || linkedBooking.court_name)) {
        title = `Reserva (${linkedBooking.courtName || linkedBooking.court_name})`;
      } else if (uOp.sourceKind === 'legacy_transaction') {
        title = 'Reserva (Cancha 1)';
      } else if (uOp.originalDoc?.notes && uOp.originalDoc.notes.includes('Reserva')) {
        title = uOp.originalDoc.notes;
      } else {
        title = uOp.originalDoc?.notes || 'Reserva (Cancha 1)';
      }
    }

    const rawDate =
      uOp.sourceKind === 'legacy_booking' && linkedBooking
        ? linkedBooking.startTime ||
          linkedBooking.start_time ||
          linkedBooking.date ||
          uOp.originalDoc?.createdAt ||
          uOp.date
        : uOp.originalDoc?.createdAt || rawTx?.createdAt || rawTx?.date || uOp.date;

    const rawTimeFallback =
      uOp.sourceKind === 'legacy_booking' && linkedBooking
        ? linkedBooking.startTime || linkedBooking.start_time
        : undefined;
    const timeFallback = typeof rawTimeFallback === 'string' ? rawTimeFallback : undefined;

    const formattedDate = formatDate
      ? formatDate(rawDate, timeFallback)
      : rawDate
        ? String(rawDate)
        : '—';

    const fallbackName = user.name || 'NN';
    const resolvedUserName =
      uOp.originalDoc?.userName && uOp.originalDoc.userName !== 'NN'
        ? uOp.originalDoc.userName
        : fallbackName;
    const resolvedClientName =
      uOp.originalDoc?.clientName && uOp.originalDoc.clientName !== 'NN'
        ? uOp.originalDoc.clientName
        : fallbackName;

    const normalizedOriginalDoc: OperationDocument = {
      ...uOp.originalDoc,
      id: uOp.id,
      complexId: uOp.originalDoc?.complexId || targetId,
      ticketCode: uOp.ticketCode,
      contractualAmount: contractual,
      totalCollected: collected,
      amountPending: pending,
      userName: resolvedUserName,
      clientName: resolvedClientName,
      userPhone: uOp.originalDoc?.userPhone || user.phone || '',
      clientPhone: uOp.originalDoc?.clientPhone || user.phone || '',
      ...(isCancelledOp ? { status: 'cancelado' } : {})
    };

    const paymentStatusStr = isCancelledOp
      ? String(uOp.paymentStatus || 'cancelled')
      : String(uOp.paymentStatus || normalizedOriginalDoc.paymentStatus || 'paid');

    list.push({
      id: uOp.id,
      ticketCode: uOp.ticketCode,
      rawDate,
      formattedDate,
      title,
      iconType: isBooking ? 'booking' : 'pos',
      contractualAmount: contractual,
      totalCollected: collected,
      amountPending: pending,
      isPending,
      isCancelled: isCancelledOp,
      status: isCancelledOp ? 'cancelado' : String(uOp.status || 'completed'),
      paymentStatus: paymentStatusStr,
      originalDoc: normalizedOriginalDoc
    });
  }

  list.sort((a, b) => getDateMillis(b.rawDate, tz) - getDateMillis(a.rawDate, tz));
  return list;
}
