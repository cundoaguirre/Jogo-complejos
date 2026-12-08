import { resolveBookingMatchTemporalFields } from '../bookingLockProtocol';
import { findMatchingLocalUser } from '../crmActivityIndex';
import { normalizeComplexSchedule } from '../../shared/temporal';
import type { BookingCreatedSource, Match, User } from '../../types';

export type ComplexDocCacheReader = (
  complexId: string
) => { exists: boolean; id: string; data: any } | undefined;

let complexDocCacheReader: ComplexDocCacheReader | null = null;

/**
 * Permite que la capa de sincronización registre la lectura de complejos cacheados
 * sin introducir dependencias circulares entre `src/lib/bookings/*` y `firestoreSync.ts`.
 */
export function setComplexDocCacheReader(reader: ComplexDocCacheReader | null): void {
  complexDocCacheReader = reader;
}

const PLACEHOLDER_NAMES = new Set([
  'nn',
  'n/n',
  'cliente',
  'cliente mostrador',
  'cliente registrado',
  'cliente no identificado',
  'no identificado',
  'sin identificar',
  'anónimo',
  'anonimo',
  'sin nombre',
  'anonymous',
  'consumidor final',
]);

/**
 * Determina si un nombre pertenece a un placeholder genérico o de invitado anónimo
 * que nunca debe prevalecer sobre el nombre real del cliente.
 */
export function isGenericClientPlaceholder(name?: string | null): boolean {
  if (!name || typeof name !== 'string') return true;
  const clean = name.trim().toLowerCase();
  return clean === '' || clean === 'nn' || clean === 'n/n' || PLACEHOLDER_NAMES.has(clean);
}

/**
 * Resuelve de forma unificada el nombre real del cliente a mostrar en Agenda, Finanzas y Tickets.
 * Prioriza el documento principal, luego el documento vinculado y el padrón de usuarios,
 * evitando etiquetas genéricas como "Usuario", "Invitado", "Cliente" o "NN".
 */
export function resolveClientName(
  docOrRecord?: any,
  users?: Array<{ id?: string | number; name?: string; phone?: string; [key: string]: any }> | null,
  linkedDocOrBooking?: any
): string {
  if (!docOrRecord && !linkedDocOrBooking) return 'NN';

  if (Array.isArray(users) && users.length > 0) {
    const rawId =
      docOrRecord?.userId ||
      docOrRecord?.clientId ||
      docOrRecord?.host_id ||
      docOrRecord?.user_id ||
      linkedDocOrBooking?.userId ||
      linkedDocOrBooking?.clientId ||
      linkedDocOrBooking?.host_id;
    const rawCanon =
      docOrRecord?.canonicalId ||
      docOrRecord?.canonicalUserId ||
      docOrRecord?.personId ||
      docOrRecord?.erpUserId ||
      linkedDocOrBooking?.canonicalId ||
      linkedDocOrBooking?.canonicalUserId;
    const rawHist =
      docOrRecord?.historicalId ||
      docOrRecord?.historicalUserId ||
      linkedDocOrBooking?.historicalId;
    const rawHistList = docOrRecord?.historicalIds || linkedDocOrBooking?.historicalIds;
    const rawPhone =
      docOrRecord?.userPhone ||
      docOrRecord?.clientPhone ||
      docOrRecord?.host_phone ||
      docOrRecord?.phone ||
      linkedDocOrBooking?.userPhone ||
      linkedDocOrBooking?.clientPhone ||
      linkedDocOrBooking?.phone;
    const rawEmail =
      docOrRecord?.userEmail ||
      docOrRecord?.clientEmail ||
      docOrRecord?.email ||
      linkedDocOrBooking?.userEmail ||
      linkedDocOrBooking?.clientEmail ||
      linkedDocOrBooking?.email;

    const targetComplexId = String(
      docOrRecord?.complexId || linkedDocOrBooking?.complexId || ''
    ).trim() || undefined;
    const matchedUser = findMatchingLocalUser(users as User[], {
      id: rawId,
      canonicalId: rawCanon,
      historicalId: rawHist,
      historicalIds: rawHistList,
      phone: rawPhone,
      email: rawEmail,
    }, targetComplexId);
    if (matchedUser && matchedUser.name && !isGenericClientPlaceholder(matchedUser.name)) {
      return matchedUser.name.trim();
    }
  }

  const directFields = [
    docOrRecord?.clientName,
    docOrRecord?.userName,
    docOrRecord?.host_name,
    docOrRecord?.user_name,
    docOrRecord?.customerName,
    docOrRecord?.responsibleName,
    docOrRecord?.name,
  ];

  for (const field of directFields) {
    if (typeof field === 'string' && !isGenericClientPlaceholder(field)) {
      return field.trim();
    }
  }

  if (linkedDocOrBooking) {
    const linkedFields = [
      linkedDocOrBooking?.clientName,
      linkedDocOrBooking?.userName,
      linkedDocOrBooking?.host_name,
      linkedDocOrBooking?.user_name,
      linkedDocOrBooking?.customerName,
      linkedDocOrBooking?.responsibleName,
      linkedDocOrBooking?.name,
    ];
    for (const field of linkedFields) {
      if (typeof field === 'string' && !isGenericClientPlaceholder(field)) {
        return field.trim();
      }
    }
  }

  const candidateIds = [
    docOrRecord?.userId,
    docOrRecord?.clientId,
    docOrRecord?.host_id,
    docOrRecord?.user_id,
    linkedDocOrBooking?.userId,
    linkedDocOrBooking?.clientId,
    linkedDocOrBooking?.host_id,
    linkedDocOrBooking?.user_id,
  ];

  if (Array.isArray(users) && users.length > 0) {
    for (const rawId of candidateIds) {
      if (rawId !== undefined && rawId !== null) {
        const idStr = String(rawId).trim();
        if (idStr !== '' && idStr !== '0' && idStr !== 'anon' && idStr !== 'null' && idStr !== 'undefined') {
          const found = users.find((u) => String(u.id).trim() === idStr || String((u as any).userId).trim() === idStr);
          if (found && typeof found.name === 'string' && !isGenericClientPlaceholder(found.name)) {
            return found.name.trim();
          }
        }
      }
    }

    const candidatePhones = [
      docOrRecord?.userPhone,
      docOrRecord?.clientPhone,
      docOrRecord?.host_phone,
      docOrRecord?.phone,
      linkedDocOrBooking?.userPhone,
      linkedDocOrBooking?.clientPhone,
      linkedDocOrBooking?.host_phone,
      linkedDocOrBooking?.phone,
    ];
    for (const rawPhone of candidatePhones) {
      if (rawPhone && typeof rawPhone === 'string') {
        const cleanPhone = rawPhone.replace(/\D/g, '');
        if (cleanPhone.length >= 6) {
          const found = users.find((u) => u.phone && String(u.phone).replace(/\D/g, '').includes(cleanPhone));
          if (found && typeof found.name === 'string' && !isGenericClientPlaceholder(found.name)) {
            return found.name.trim();
          }
        }
      }
    }
  }

  return 'NN';
}

/**
 * Resuelve de forma unificada el teléfono del cliente para el comprobante (ticket)
 */
export function resolveClientPhone(
  docOrRecord?: any,
  users?: Array<{ id?: string | number; name?: string; phone?: string; [key: string]: any }> | null,
  linkedDocOrBooking?: any
): string {
  if (!docOrRecord && !linkedDocOrBooking) return '';

  const directPhones = [
    docOrRecord?.userPhone,
    docOrRecord?.clientPhone,
    docOrRecord?.host_phone,
    docOrRecord?.phone,
    docOrRecord?.user_phone,
    linkedDocOrBooking?.userPhone,
    linkedDocOrBooking?.clientPhone,
    linkedDocOrBooking?.host_phone,
    linkedDocOrBooking?.phone,
    linkedDocOrBooking?.user_phone,
  ];

  for (const phone of directPhones) {
    if (typeof phone === 'string' && phone.trim() !== '') {
      return phone.trim();
    }
  }

  const candidateIds = [
    docOrRecord?.userId,
    docOrRecord?.clientId,
    docOrRecord?.host_id,
    docOrRecord?.user_id,
    linkedDocOrBooking?.userId,
    linkedDocOrBooking?.clientId,
    linkedDocOrBooking?.host_id,
    linkedDocOrBooking?.user_id,
  ];

  if (Array.isArray(users) && users.length > 0) {
    for (const rawId of candidateIds) {
      if (rawId !== undefined && rawId !== null) {
        const idStr = String(rawId).trim();
        if (idStr !== '' && idStr !== '0' && idStr !== 'anon' && idStr !== 'null' && idStr !== 'undefined') {
          const found = users.find((u) => String(u.id).trim() === idStr || String((u as any).userId).trim() === idStr);
          if (found && typeof found.phone === 'string' && found.phone.trim() !== '') {
            return found.phone.trim();
          }
        }
      }
    }
  }

  return '';
}

/**
 * Normalizes a booking from Firestore into the Match structure required by UI
 */
export function formatBookingToMatch(b: any, users?: User[], complexDocData?: any): Match {
  const targetComplexId = String(b.complexId || '').trim();
  const cachedComp =
    !complexDocData && targetComplexId && complexDocCacheReader
      ? complexDocCacheReader(targetComplexId)
      : undefined;
  const complexSchedule = complexDocData
    ? normalizeComplexSchedule(complexDocData)
    : cachedComp?.exists && cachedComp.data
      ? normalizeComplexSchedule(cachedComp.data)
      : normalizeComplexSchedule({ timeZone: b.timeZone });

  const {
    dateStr,
    startHour,
    endHour,
    durationMinutes,
    startIsoDate,
    endIsoDate,
    startAtMs,
    endAtMs,
  } = resolveBookingMatchTemporalFields(b, complexSchedule);

  const price = Number(b.price ?? b.price_total ?? 0);
  const deposit = Number(b.deposit ?? b.amount_paid ?? 0);

  let payment_status = b.paymentStatus || b.payment_status || 'pending';
  if (payment_status === 'pagado') payment_status = 'paid';
  else if (payment_status === 'seña') payment_status = 'partial';
  else if (payment_status === 'pendiente') payment_status = 'pending';
  else if (deposit >= price && price > 0) payment_status = 'paid';
  else if (deposit > 0) payment_status = 'partial';

  const resolvedName = resolveClientName(b, users);
  const resolvedPhone = resolveClientPhone(b, users);
  const resolvedEmail = (b.userEmail || b.clientEmail || b.email || '').trim();
  const rawUserId = b.userId || b.host_id || b.user_id || b.clientId || '';
  const resolvedUserId = rawUserId && String(rawUserId) !== '0' ? String(rawUserId) : undefined;

  const resolvedSource: BookingCreatedSource = b.createdSource === 'jogo' ? 'jogo' : 'complejo';

  return {
    id: b.id,
    court_id: b.courtId || b.court_id || (b.courtName ? b.courtName : '1'),
    courtId: b.courtId || b.court_id || (b.courtName ? b.courtName : '1'),
    complexId: b.complexId || '',
    complexName: b.complexName || '',
    date: dateStr,
    startTime: startHour,
    endTime: endHour,
    start_time: `${startIsoDate}T${startHour.length === 5 ? `${startHour}:00` : startHour}`,
    end_time: `${endIsoDate}T${endHour.length === 5 ? `${endHour}:00` : endHour}`,
    ...(b.startAt !== undefined ? { startAt: b.startAt } : {}),
    ...(b.endAt !== undefined ? { endAt: b.endAt } : {}),
    ...(startAtMs !== undefined ? { startAtMs } : {}),
    ...(endAtMs !== undefined ? { endAtMs } : {}),
    durationMinutes,
    host_id: resolvedUserId || resolvedPhone || (resolvedName !== 'NN' ? resolvedName : '0'),
    userId: resolvedUserId,
    host_name: resolvedName,
    userName: resolvedName,
    clientName: resolvedName,
    host_phone: resolvedPhone,
    userPhone: resolvedPhone,
    clientPhone: resolvedPhone,
    userEmail: resolvedEmail,
    clientEmail: resolvedEmail,
    court_name: b.courtName || b.court_name || 'Cancha',
    courtName: b.courtName || b.court_name || 'Cancha',
    price,
    price_total: price,
    deposit,
    amount_paid: deposit,
    payment_status,
    paymentStatus: payment_status,
    status: b.status === 'jugado' ? 'jugado' : b.status === 'cancelado' ? 'cancelado' : b.status || 'confirmado',
    notes: b.notes || '',
    ownerId: b.ownerId || '',
    adminId: b.adminId || '',
    createdSource: resolvedSource,
    cancelledSource:
      b.cancelledSource || (b.status === 'cancelado' && b.createdSource === 'complejo' ? 'complejo' : b.cancelledSource),
    cancelledAt: b.cancelledAt || undefined,
    cancellationReason: b.cancellationReason || undefined,
    retainedAmount: Number(b.retainedAmount ?? 0),
    totalRefunded: Number(b.totalRefunded ?? 0),
    canonicalId: b.canonicalId || b.canonicalUserId || b.personId || b.erpUserId || undefined,
    canonicalUserId: b.canonicalUserId || b.canonicalId || b.personId || b.erpUserId || undefined,
    canonicalName: b.canonicalName || undefined,
    personId: b.personId || b.canonicalId || undefined,
    erpUserId: b.erpUserId || b.canonicalUserId || undefined,
    historicalId: b.historicalId || b.historicalUserId || undefined,
    historicalIds: Array.isArray(b.historicalIds)
      ? b.historicalIds
      : b.historicalId
        ? [String(b.historicalId)]
        : undefined,
    is_open: false,
    mode: b.mode || 'complete',
    max_players: b.max_players || 10,
    player_count: b.player_count || 1,
    players: b.players || [],
  };
}

/**
 * Identifies all courts that physically share space with targetCourtId
 * (e.g. 1 large court that can be split into 2 smaller courts).
 */
export function getOverlappingCourtIdsFromList(data: any, targetCourtId: string): string[] {
  const targetStr = String(targetCourtId);
  if (!data || typeof data !== 'object') return [targetStr];
  const courtsList = Array.isArray(data.courts)
    ? data.courts
    : Array.isArray(data.canchas)
      ? data.canchas
      : [];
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

