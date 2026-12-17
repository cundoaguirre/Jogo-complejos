import type { User } from '../../../types';
import { isBookingCancelledStatus } from '../../../lib/bookingLockProtocol';
import { isBookingPlayed } from '../../../lib/userMetrics';
import {
  DEFAULT_COMPLEX_TIMEZONE,
  diffCalendarDaysYmd,
  extractCalendarYmdInTimeZone,
  getTodayYmdInTimeZone,
  normalizeComplexSchedule,
  resolveBookingTemporal,
  resolveTemporalTimeZone,
  type TemporalContext,
} from '../../../shared/temporal';
import {
  USERS_PROJECTION_VERSION,
  type ComplexUserDirectoryDoc,
  type UserDirectoryListItem,
  type UsersBookingSummaryEntry,
  type UsersCountFilter,
  type UsersDaysInactiveFilter,
} from '../types/users.types';
import {
  buildSearchTermsForDirectory,
  resolveSearchQueryToken,
  stripAccents,
} from './identityResolver';

export function buildBookingSummaryEntry(params: {
  booking: Record<string, any>;
  isOrganizer: boolean;
  temporalContext?: TemporalContext;
  now?: Date;
}): UsersBookingSummaryEntry {
  const { booking, isOrganizer, temporalContext = DEFAULT_COMPLEX_TIMEZONE } = params;
  const schedule = normalizeComplexSchedule(temporalContext);
  const now = params.now ?? new Date();

  const resolved = resolveBookingTemporal(booking as any, schedule, { fallbackDurationMinutes: 60 });
  const canonicalYmd =
    resolved.operationalDate ||
    resolved.startCalendarDate ||
    extractCalendarYmdInTimeZone(
      booking.date || booking.startAt || booking.startTime || booking.start_time,
      schedule.timeZone
    ) ||
    null;

  const st = String(booking.status || '').trim().toLowerCase();
  const cancelled = isBookingCancelledStatus(st) ? 1 : 0;
  const explicitPlayed = st === 'jugado' || st === 'completed';
  const played =
    !cancelled &&
    (explicitPlayed ||
      isBookingPlayed(booking as any, now, { timeZone: schedule.timeZone, schedule }))
      ? 1
      : 0;

  return {
    d: canonicalYmd && /^\d{4}-\d{2}-\d{2}$/.test(canonicalYmd) ? canonicalYmd : null,
    endMs: resolved.endAtMs ?? null,
    st,
    o: isOrganizer ? 1 : 0,
    p: played,
    c: cancelled,
    a: 1,
  };
}

export function getCountFilterBucket(count: number): Exclude<UsersCountFilter, 'total'> {
  const n = Math.max(0, Math.floor(Number(count) || 0));
  if (n <= 5) return '0-5';
  if (n <= 10) return '6-10';
  if (n <= 20) return '11-20';
  if (n <= 50) return '21-50';
  return '50+';
}

export function matchesCountFilterRange(count: number, filter: UsersCountFilter): boolean {
  if (filter === 'total') return true;
  const n = Math.max(0, Math.floor(Number(count) || 0));
  if (filter === '0-5') return n >= 0 && n <= 5;
  if (filter === '6-10') return n >= 6 && n <= 10;
  if (filter === '11-20') return n >= 11 && n <= 20;
  if (filter === '21-50') return n >= 21 && n <= 50;
  if (filter === '50+') return n >= 51;
  return true;
}

export function buildFilterBuckets(reservasCount: number, playedCount: number): string[] {
  const rBucket = getCountFilterBucket(reservasCount);
  const jBucket = getCountFilterBucket(playedCount);
  return [`r_${rBucket}`, `j_${jBucket}`, `rj_${rBucket}_${jBucket}`];
}

export function selectPrimaryFilterBucketToken(
  reservasFilter: UsersCountFilter,
  juegosFilter: UsersCountFilter
): string | null {
  if (reservasFilter !== 'total' && juegosFilter !== 'total') {
    return `rj_${reservasFilter}_${juegosFilter}`;
  }
  if (reservasFilter !== 'total') {
    return `r_${reservasFilter}`;
  }
  if (juegosFilter !== 'total') {
    return `j_${juegosFilter}`;
  }
  return null;
}

export function recomputeDirectoryMetricsFromSummaries(params: {
  bookingSummaries: Record<string, UsersBookingSummaryEntry>;
  createdAtMs: number;
  now?: Date;
  temporalContext?: TemporalContext;
}): {
  reservasCount: number;
  playedCount: number;
  associatedCount: number;
  organizedCount: number;
  lastPlayedYmd: string | null;
  lastPlayedAtMs: number | null;
  firstPlayedYmd: string | null;
  firstPlayedAtMs: number | null;
  sortActivityMs: number;
  filterBuckets: string[];
} {
  const now = params.now ?? new Date();
  const nowMs = now.getTime();
  const timeZone = resolveTemporalTimeZone(params.temporalContext);

  let reservasCount = 0;
  let playedCount = 0;
  let associatedCount = 0;
  let organizedCount = 0;
  let lastPlayedYmd: string | null = null;
  let lastPlayedAtMs: number | null = null;
  let firstPlayedYmd: string | null = null;
  let firstPlayedAtMs: number | null = null;
  let latestBookingEndMs = 0;

  for (const entry of Object.values(params.bookingSummaries || {})) {
    if (!entry) continue;
    if (entry.o === 1) {
      reservasCount += 1;
    }
    if (entry.endMs && entry.endMs > latestBookingEndMs) {
      latestBookingEndMs = entry.endMs;
    }

    if (entry.c === 1) {
      continue;
    }

    associatedCount += 1;
    if (entry.o === 1) {
      organizedCount += 1;
    }

    const isElapsedByTime = entry.endMs !== null && entry.endMs <= nowMs;
    const isPlayed = entry.p === 1 || isElapsedByTime;

    if (isPlayed) {
      playedCount += 1;
      if (entry.d) {
        if (!firstPlayedYmd || entry.d < firstPlayedYmd) {
          firstPlayedYmd = entry.d;
          firstPlayedAtMs = entry.endMs ?? null;
        }
        if (!lastPlayedYmd || entry.d > lastPlayedYmd) {
          lastPlayedYmd = entry.d;
          lastPlayedAtMs = entry.endMs ?? null;
        } else if (entry.d === lastPlayedYmd && entry.endMs && (!lastPlayedAtMs || entry.endMs > lastPlayedAtMs)) {
          lastPlayedAtMs = entry.endMs;
        }
      }
    }
  }

  // Fallback anchor if a booking date wasn't parsed into endMs
  if (!lastPlayedAtMs && lastPlayedYmd) {
    const parsedLast = extractCalendarYmdInTimeZone(lastPlayedYmd, timeZone);
    if (parsedLast) {
      lastPlayedAtMs = Date.parse(`${parsedLast}T12:00:00Z`) || null;
    }
  }

  const sortActivityMs = Math.max(
    lastPlayedAtMs || 0,
    latestBookingEndMs || 0,
    params.createdAtMs || 0
  );

  return {
    reservasCount,
    playedCount,
    associatedCount,
    organizedCount,
    lastPlayedYmd,
    lastPlayedAtMs,
    firstPlayedYmd,
    firstPlayedAtMs,
    sortActivityMs,
    filterBuckets: buildFilterBuckets(reservasCount, playedCount),
  };
}

export function hydrateDirectoryDocDynamicFields(
  doc: ComplexUserDirectoryDoc,
  now: Date = new Date(),
  temporalContext: TemporalContext = DEFAULT_COMPLEX_TIMEZONE
): UserDirectoryListItem {
  const timeZone = resolveTemporalTimeZone(temporalContext);
  const nowMs = now instanceof Date && Number.isFinite(now.getTime()) ? now.getTime() : Date.now();
  const todayYmd = getTodayYmdInTimeZone(timeZone, nowMs);

  // Re-evalúa en tiempo real cualquier reserva cuya hora de fin ya venció desde la última proyección
  let playedCount = doc.playedCount || 0;
  let lastPlayedYmd = doc.lastPlayedYmd || null;
  let firstPlayedYmd = doc.firstPlayedYmd || null;

  if (doc.bookingSummaries && Object.keys(doc.bookingSummaries).length > 0) {
    let dynamicPlayed = 0;
    let dynLast: string | null = null;
    let dynFirst: string | null = null;
    for (const entry of Object.values(doc.bookingSummaries)) {
      if (!entry || entry.c === 1) continue;
      const isPlayed = entry.p === 1 || (entry.endMs !== null && entry.endMs <= nowMs);
      if (isPlayed) {
        dynamicPlayed += 1;
        if (entry.d) {
          if (!dynFirst || entry.d < dynFirst) dynFirst = entry.d;
          if (!dynLast || entry.d > dynLast) dynLast = entry.d;
        }
      }
    }
    playedCount = dynamicPlayed;
    lastPlayedYmd = dynLast;
    firstPlayedYmd = dynFirst;
  }

  const sinJugarDays = lastPlayedYmd
    ? Math.max(0, diffCalendarDaysYmd(todayYmd, lastPlayedYmd))
    : null;

  const actividadDays = firstPlayedYmd
    ? Math.max(0, diffCalendarDaysYmd(todayYmd, firstPlayedYmd))
    : null;

  const actividadFormatted = actividadDays !== null ? `${actividadDays}d` : '-';

  const isRegistered = doc.kind === 'registered' && Boolean(doc.clientId);
  const modalId = isRegistered
    ? doc.clientId!
    : doc.normalizedPhone
    ? `derived_phone_${doc.normalizedPhone}`
    : `derived_${doc.id}`;

  const userForModal: User = {
    id: modalId,
    name: doc.name,
    phone: doc.phone || '',
    email: doc.email || (doc.normalizedPhone ? `${doc.normalizedPhone}@sin-correo.com` : ''),
    complexId: doc.complexId,
    canonicalId: doc.canonicalId || undefined,
    canonicalUserId: doc.canonicalUserId || undefined,
    personId: doc.personId || undefined,
    erpUserId: doc.erpUserId || undefined,
    historicalIds: Array.isArray(doc.historicalIds) && doc.historicalIds.length > 0 ? doc.historicalIds : undefined,
    category: doc.category || (isRegistered ? 'jugador' : 'invitado'),
    gender: doc.gender || '',
    birthDate: doc.birthDate || '',
    address: doc.address || '',
    city: doc.city || doc.address || '',
    preferredFoot: doc.preferredFoot || '',
    acquisitionChannel: doc.acquisitionChannel || '',
    acquisitionDate: doc.acquisitionDate || '',
    isDerived: !isRegistered,
    isActivated: playedCount > 0 || isRegistered,
    totalBookings: doc.reservasCount,
    totalMatchesPlayed: playedCount,
    participatedMatches: playedCount,
    lastGameDate: lastPlayedYmd || '',
    notes: isRegistered ? undefined : 'Participante registrado en reservas del complejo',
  };

  return {
    id: doc.id,
    complexId: doc.complexId,
    identityKey: doc.identityKey,
    kind: doc.kind,
    clientId: doc.clientId,
    canonicalId: doc.canonicalId,
    name: doc.name,
    phone: doc.phone,
    normalizedPhone: doc.normalizedPhone,
    email: doc.email,
    reservas: doc.reservasCount,
    jugados: playedCount,
    sinJugarDays,
    actividadDays,
    actividadFormatted,
    lastPlayedYmd,
    firstPlayedYmd,
    userForModal,
    rawDoc: doc,
  };
}

export function matchesDirectoryItemFilters(
  item: UserDirectoryListItem,
  filters: {
    search?: string;
    reservasFilter: UsersCountFilter;
    juegosFilter: UsersCountFilter;
    diasFilter: UsersDaysInactiveFilter;
    countryCode?: string | null;
  }
): boolean {
  if (item.rawDoc.hidden) return false;

  const { search = '', reservasFilter, juegosFilter, diasFilter, countryCode } = filters;
  if (search.trim()) {
    const parsedSearch = resolveSearchQueryToken(search, { countryCode });
    const normName = stripAccents(item.name);
    const phoneDigits = String(item.phone || '').replace(/\D/g, '');
    const normItemPhone = item.normalizedPhone || '';

    const matchesName = Boolean(
      parsedSearch.normalizedText && normName.includes(parsedSearch.normalizedText)
    );
    const matchesPhone = Boolean(
      (parsedSearch.rawLower && item.phone.toLowerCase().includes(parsedSearch.rawLower)) ||
        (parsedSearch.digitsOnly.length >= 3 &&
          (phoneDigits.includes(parsedSearch.digitsOnly) ||
            normItemPhone.includes(parsedSearch.digitsOnly) ||
            (parsedSearch.normPhoneDigits.length >= 3 &&
              normItemPhone.includes(parsedSearch.normPhoneDigits))))
    );
    if (!matchesName && !matchesPhone) {
      return false;
    }
  }

  if (reservasFilter !== 'total') {
    if (!matchesCountFilterRange(item.reservas, reservasFilter)) return false;
  }

  if (juegosFilter !== 'total') {
    if (!matchesCountFilterRange(item.jugados, juegosFilter)) return false;
  }

  if (diasFilter !== 'total') {
    const days = item.sinJugarDays;
    if (days === null) return false;
    if (diasFilter === '0-15' && (days < 0 || days > 15)) return false;
    if (diasFilter === '16-30' && (days < 16 || days > 30)) return false;
    if (diasFilter === '31-60' && (days < 31 || days > 60)) return false;
    if (diasFilter === '60+' && days < 61) return false;
  }

  return true;
}

export function buildEmptyDirectoryDoc(params: {
  id: string;
  complexId: string;
  identityKey: string;
  kind: 'registered' | 'derived';
  name: string;
  phone: string;
  normalizedPhone: string;
  email: string;
  lookupKeys: string[];
  clientId?: string | null;
  canonicalId?: string | null;
  canonicalUserId?: string | null;
  personId?: string | null;
  erpUserId?: string | null;
  historicalIds?: string[];
  acquisitionChannel?: string;
  acquisitionDate?: string;
  provenanceSource?: string;
  membershipEligible?: boolean;
  statsRegYmd?: string | null;
  statsRegActive?: boolean;
  countryCode?: string | null;
  createdAtMs?: number;
  nowMs?: number;
}): ComplexUserDirectoryDoc {
  const nowMs = params.nowMs ?? Date.now();
  return {
    id: params.id,
    complexId: params.complexId,
    identityKey: params.identityKey,
    kind: params.kind,
    clientId: params.kind === 'registered' ? (params.clientId ?? null) : null,
    canonicalId: params.canonicalId ?? null,
    canonicalUserId: params.canonicalUserId ?? null,
    personId: params.personId ?? null,
    erpUserId: params.erpUserId ?? null,
    historicalIds: params.historicalIds ?? [],
    lookupKeys: params.lookupKeys,
    name: params.name,
    nameLower: stripAccents(params.name),
    phone: params.phone,
    normalizedPhone: params.normalizedPhone,
    email: params.email,
    searchTerms: buildSearchTermsForDirectory({
      name: params.name,
      phone: params.phone,
      normalizedPhone: params.normalizedPhone,
      countryCode: params.countryCode,
    }),
    filterBuckets: buildFilterBuckets(0, 0),
    category: params.kind === 'registered' ? 'jugador' : 'invitado',
    gender: '',
    birthDate: '',
    address: '',
    city: '',
    preferredFoot: '',
    acquisitionChannel: params.acquisitionChannel || '',
    acquisitionDate: params.acquisitionDate || '',
    ...(params.provenanceSource ? { provenanceSource: params.provenanceSource } : {}),
    ...(typeof params.membershipEligible === 'boolean'
      ? { membershipEligible: params.membershipEligible }
      : {}),
    createdAtMs: params.createdAtMs ?? nowMs,
    hidden: false,
    status: 'activo',
    reservasCount: 0,
    playedCount: 0,
    associatedCount: 0,
    organizedCount: 0,
    lastPlayedYmd: null,
    lastPlayedAtMs: null,
    firstPlayedYmd: null,
    firstPlayedAtMs: null,
    sortActivityMs: params.createdAtMs ?? nowMs,
    bookingSummaries: {},
    updatedAtMs: nowMs,
    projectionVersion: USERS_PROJECTION_VERSION,
    statsRegYmd:
      params.statsRegYmd !== undefined
        ? params.statsRegYmd
        : params.acquisitionDate
        ? params.acquisitionDate
        : null,
    statsRegActive: params.statsRegActive ?? false,
  };
}

function isCanonicalYmd(val: unknown): val is string {
  return typeof val === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(val.trim());
}

export function resolveEarliestValidYmd(candidates: Array<unknown>): string | null {
  let earliest: string | null = null;
  for (const cand of candidates) {
    if (!isCanonicalYmd(cand)) continue;
    const clean = cand.trim();
    if (!earliest || clean < earliest) {
      earliest = clean;
    }
  }
  return earliest;
}

export function resolveEarliestBookingSummaryYmd(
  bookingSummaries?: Record<string, UsersBookingSummaryEntry> | null
): string | null {
  if (!bookingSummaries) return null;
  const nonCancelledDates: string[] = [];
  const anyDates: string[] = [];
  for (const entry of Object.values(bookingSummaries)) {
    if (!entry || !isCanonicalYmd(entry.d)) continue;
    const clean = entry.d.trim();
    anyDates.push(clean);
    if (entry.c !== 1) {
      nonCancelledDates.push(clean);
    }
  }
  return resolveEarliestValidYmd(nonCancelledDates.length > 0 ? nonCancelledDates : anyDates);
}

export function resolveDirectoryDocEffectiveRegYmd(params: {
  kind: 'registered' | 'derived';
  clientRegYmd?: string | null;
  existingStatsRegYmd?: string | null;
  existingAcquisitionDate?: string | null;
  firstPlayedYmd?: string | null;
  bookingSummaries?: Record<string, UsersBookingSummaryEntry> | null;
  preserveEarlierDerivedHistory?: boolean;
}): string | null {
  const summaryEarliest = resolveEarliestBookingSummaryYmd(params.bookingSummaries);
  const existingCandidates: Array<string | null> = [
    isCanonicalYmd(params.existingStatsRegYmd) ? params.existingStatsRegYmd.trim() : null,
    isCanonicalYmd(params.existingAcquisitionDate) ? params.existingAcquisitionDate.trim() : null,
    isCanonicalYmd(params.firstPlayedYmd) ? params.firstPlayedYmd.trim() : null,
    summaryEarliest,
  ];

  if (params.kind === 'registered') {
    const clientYmd = isCanonicalYmd(params.clientRegYmd) ? params.clientRegYmd.trim() : null;
    if (params.preserveEarlierDerivedHistory) {
      return resolveEarliestValidYmd([clientYmd, ...existingCandidates]);
    }
    if (clientYmd) {
      return clientYmd;
    }
    return resolveEarliestValidYmd([
      isCanonicalYmd(params.existingAcquisitionDate) ? params.existingAcquisitionDate.trim() : null,
      isCanonicalYmd(params.existingStatsRegYmd) ? params.existingStatsRegYmd.trim() : null,
    ]);
  }

  return resolveEarliestValidYmd(existingCandidates);
}
