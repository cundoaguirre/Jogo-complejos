import type { User } from '../../types';
import { formatBookingToMatch } from './bookingMapper';
import {
  assertValidComplexId,
  assertValidDateRange,
  buildBookingRangeKey,
  computeMissingDateRanges,
  doesRangeCover,
  doRangesOverlap,
  extractCanonicalBookingDate,
  LEGACY_DATE_LIMITATION_REASON,
  mergeDateRanges,
} from './bookingRangeValidation';
import type {
  BookingCacheLookupResult,
  BookingCacheStats,
  BookingQueryDateRange,
  BookingQueryError,
  BookingRangeCoverage,
  BookingRawRecord,
  GetCachedBookingsCoveringRangeOptions,
  SubscribeToBookingsInDateRangeCallback,
  SubscribeToBookingsInDateRangeMeta,
} from './bookingQueryTypes';

export const DEFAULT_BOOKING_CACHE_TTL_MS = 5 * 60 * 1000;
export const MAX_RETAINED_ENTRIES_PER_COMPLEX = 24;

interface ActiveRangeSubscriber {
  id: number;
  range: BookingQueryDateRange;
  onData: SubscribeToBookingsInDateRangeCallback;
  onError?: (error: BookingQueryError) => void;
  users?: User[];
}

interface ActiveRangeChannel {
  key: string;
  complexId: string;
  range: BookingQueryDateRange;
  subscribers: Set<ActiveRangeSubscriber>;
  hasSnapshot: boolean;
  lastRawDocs: BookingRawRecord[];
  lastFromCache: boolean;
  lastReceivedAtMs: number | null;
  lastError: BookingQueryError | null;
  upstreamUnsub: (() => void) | null;
}

interface RetainedRangeEntry {
  key: string;
  complexId: string;
  range: BookingQueryDateRange;
  rawDocs: BookingRawRecord[];
  retainedAtMs: number;
  forcedStale: boolean;
}

interface CacheSegment {
  kind: 'active' | 'retained';
  range: BookingQueryDateRange;
  rawDocs: BookingRawRecord[];
  timestampMs: number;
}

export interface UpstreamSnapshotPayload {
  rawDocs: BookingRawRecord[];
  fromCache: boolean;
  receivedAtMs: number;
}

export type StartUpstreamRangeFn = (handlers: {
  onSnapshotData: (payload: UpstreamSnapshotPayload) => void;
  onSnapshotError: (error: BookingQueryError) => void;
}) => () => void;

const activeListeners = new Map<string, ActiveRangeChannel>();
const retainedEntries = new Map<string, RetainedRangeEntry>();
const cacheEpochByComplex = new Map<string, number>();
const invalidationListeners = new Map<string, Set<() => void>>();
let nextSubscriberSeq = 1;

export function subscribeToBookingsCacheInvalidation(
  complexId: string,
  callback: () => void
): () => void {
  const cleanComplexId = assertValidComplexId(complexId, 'cache_lookup');
  let listeners = invalidationListeners.get(cleanComplexId);
  if (!listeners) {
    listeners = new Set();
    invalidationListeners.set(cleanComplexId, listeners);
  }
  listeners.add(callback);
  return () => {
    const current = invalidationListeners.get(cleanComplexId);
    if (!current) return;
    current.delete(callback);
    if (current.size === 0) {
      invalidationListeners.delete(cleanComplexId);
    }
  };
}

function notifyCacheInvalidation(complexId?: string): void {
  if (!complexId) {
    for (const listeners of invalidationListeners.values()) {
      for (const cb of Array.from(listeners)) {
        try {
          cb();
        } catch {}
      }
    }
    return;
  }
  const listeners = invalidationListeners.get(complexId);
  if (!listeners) return;
  for (const cb of Array.from(listeners)) {
    try {
      cb();
    } catch {}
  }
}

export function getComplexCacheEpoch(complexId: string): number {
  return cacheEpochByComplex.get(complexId) ?? 0;
}

function bumpComplexCacheEpoch(complexId?: string): void {
  if (!complexId) {
    for (const key of cacheEpochByComplex.keys()) {
      cacheEpochByComplex.set(key, (cacheEpochByComplex.get(key) ?? 0) + 1);
    }
    for (const entry of retainedEntries.values()) {
      cacheEpochByComplex.set(entry.complexId, (cacheEpochByComplex.get(entry.complexId) ?? 0) + 1);
    }
    return;
  }
  cacheEpochByComplex.set(complexId, (cacheEpochByComplex.get(complexId) ?? 0) + 1);
}

function cloneRawRecords(records: BookingRawRecord[]): BookingRawRecord[] {
  return records.map((r) => ({ ...r }));
}

function buildRangeCoverage(params: {
  status: BookingRangeCoverage['status'];
  isComplete: boolean;
  freshness: BookingRangeCoverage['freshness'];
  source: BookingRangeCoverage['source'];
  hasActiveListener: boolean;
  requestedRange: BookingQueryDateRange;
  coveredRanges: BookingQueryDateRange[];
  missingRanges: BookingQueryDateRange[];
  retainedAtMs: number | null;
}): BookingRangeCoverage {
  return {
    status: params.status,
    isComplete: params.isComplete,
    freshness: params.freshness,
    source: params.source,
    hasActiveListener: params.hasActiveListener,
    requestedRange: { ...params.requestedRange },
    coveredRanges: params.coveredRanges.map((r) => ({ ...r })),
    missingRanges: params.missingRanges.map((r) => ({ ...r })),
    queriedField: 'date',
    excludesLegacyWithoutDate: true,
    legacyLimitationReason: LEGACY_DATE_LIMITATION_REASON,
    retainedAtMs: params.retainedAtMs,
  };
}

function evictOverflowRetainedEntriesForComplex(complexId: string): void {
  const entriesForComplex: RetainedRangeEntry[] = [];
  for (const entry of retainedEntries.values()) {
    if (entry.complexId === complexId) {
      entriesForComplex.push(entry);
    }
  }
  if (entriesForComplex.length <= MAX_RETAINED_ENTRIES_PER_COMPLEX) return;

  entriesForComplex.sort((a, b) => a.retainedAtMs - b.retainedAtMs);
  const toRemoveCount = entriesForComplex.length - MAX_RETAINED_ENTRIES_PER_COMPLEX;
  for (let i = 0; i < toRemoveCount; i++) {
    retainedEntries.delete(entriesForComplex[i].key);
  }
}

function saveRetainedEntry(
  complexId: string,
  range: BookingQueryDateRange,
  rawDocs: BookingRawRecord[],
  retainedAtMs: number
): void {
  const key = buildBookingRangeKey(complexId, range.startDate, range.endDate);
  retainedEntries.set(key, {
    key,
    complexId,
    range: { ...range },
    rawDocs: cloneRawRecords(rawDocs),
    retainedAtMs,
    forcedStale: false,
  });
  evictOverflowRetainedEntriesForComplex(complexId);
}

/**
 * Almacena un snapshot pasivo obtenido mediante consulta puntual acotada (`getDocs`),
 * respetando la invalidación concurrente mediante `expectedEpoch`.
 */
export function storeRetainedRangeSnapshot(params: {
  complexId: string;
  range: BookingQueryDateRange;
  rawDocs: BookingRawRecord[];
  retainedAtMs: number;
  expectedEpoch?: number;
}): boolean {
  const { complexId, range, rawDocs, retainedAtMs, expectedEpoch } = params;
  if (expectedEpoch !== undefined && getComplexCacheEpoch(complexId) !== expectedEpoch) {
    return false;
  }
  saveRetainedEntry(complexId, range, rawDocs, retainedAtMs);
  return true;
}

function buildDeliveryPayload(
  channel: ActiveRangeChannel,
  subscriberRange: BookingQueryDateRange,
  users?: User[]
): { bookings: ReturnType<typeof formatBookingToMatch>[]; meta: SubscribeToBookingsInDateRangeMeta } {
  const receivedAtMs = channel.lastReceivedAtMs ?? Date.now();
  const isSubRange =
    subscriberRange.startDate !== channel.range.startDate ||
    subscriberRange.endDate !== channel.range.endDate;
  const filteredRawDocs = isSubRange
    ? channel.lastRawDocs.filter((raw) => {
        const docDate = extractCanonicalBookingDate(raw);
        return Boolean(
          docDate &&
            docDate >= subscriberRange.startDate &&
            docDate <= subscriberRange.endDate
        );
      })
    : channel.lastRawDocs;

  const coverage = buildRangeCoverage({
    status: 'complete',
    isComplete: true,
    freshness: 'live',
    source: 'active_listener',
    hasActiveListener: true,
    requestedRange: subscriberRange,
    coveredRanges: [subscriberRange],
    missingRanges: [],
    retainedAtMs: receivedAtMs,
  });

  return {
    bookings: filteredRawDocs.map((raw) => formatBookingToMatch(raw, users)),
    meta: {
      complexId: channel.complexId,
      range: { ...subscriberRange },
      coverage,
      fromCache: channel.lastFromCache,
      receivedAtMs,
      rawDocCount: filteredRawDocs.length,
    },
  };
}

function findActiveCoveringChannel(
  complexId: string,
  requestedRange: BookingQueryDateRange
): ActiveRangeChannel | undefined {
  let bestChannel: ActiveRangeChannel | undefined;
  for (const candidate of activeListeners.values()) {
    if (candidate.complexId !== complexId) continue;
    if (candidate.lastError) continue;
    if (!doesRangeCover(candidate.range, requestedRange)) continue;
    if (!bestChannel || candidate.hasSnapshot) {
      bestChannel = candidate;
      if (candidate.hasSnapshot) break;
    }
  }
  return bestChannel;
}

/**
 * Registra un suscriptor local en un canal activo acotado por `(complexId, startDate, endDate)`.
 * Reutiliza el listener de Firestore mientras existan suscriptores activos para ese canal
 * y cierra el listener inmediatamente cuando el último suscriptor abandona el canal.
 */
export function registerRangeSubscription(params: {
  complexId: string;
  range: BookingQueryDateRange;
  onData: SubscribeToBookingsInDateRangeCallback;
  onError?: (error: BookingQueryError) => void;
  users?: User[];
  reuseCoveringListener?: boolean;
  startUpstream: StartUpstreamRangeFn;
}): () => void {
  const { complexId, range, onData, onError, users, reuseCoveringListener, startUpstream } = params;
  const exactKey = buildBookingRangeKey(complexId, range.startDate, range.endDate);

  let channel = activeListeners.get(exactKey);
  if (!channel && reuseCoveringListener) {
    channel = findActiveCoveringChannel(complexId, range);
  }
  const key = channel ? channel.key : exactKey;
  const isNewChannel = !channel;

  if (!channel) {
    channel = {
      key,
      complexId,
      range: { ...range },
      subscribers: new Set(),
      hasSnapshot: false,
      lastRawDocs: [],
      lastFromCache: false,
      lastReceivedAtMs: null,
      lastError: null,
      upstreamUnsub: null,
    };
    activeListeners.set(key, channel);
  }

  const subscriber: ActiveRangeSubscriber = {
    id: nextSubscriberSeq++,
    range: { ...range },
    onData,
    onError,
    users,
  };
  channel.subscribers.add(subscriber);

  let cleanedUp = false;
  const unsubscribe = () => {
    if (cleanedUp) return;
    cleanedUp = true;

    const current = activeListeners.get(key);
    if (!current) return;
    current.subscribers.delete(subscriber);

    if (current.subscribers.size === 0) {
      const upstream = current.upstreamUnsub;
      current.upstreamUnsub = null;
      activeListeners.delete(key);
      if (upstream) {
        try {
          upstream();
        } catch (err) {
          console.warn(`[BookingQueryCache] Error al cerrar listener upstream (${key}):`, err);
        }
      }
    }
  };

  if (isNewChannel) {
    try {
      const upstreamUnsub = startUpstream({
        onSnapshotData: (payload) => {
          const current = activeListeners.get(key);
          if (!current) return;

          current.hasSnapshot = true;
          current.lastRawDocs = cloneRawRecords(payload.rawDocs);
          current.lastFromCache = payload.fromCache;
          current.lastReceivedAtMs = payload.receivedAtMs;
          current.lastError = null;

          saveRetainedEntry(
            current.complexId,
            current.range,
            current.lastRawDocs,
            payload.receivedAtMs
          );

          const snapshotSubscribers = Array.from(current.subscribers);
          for (const sub of snapshotSubscribers) {
            if (!current.subscribers.has(sub)) continue;
            const { bookings, meta } = buildDeliveryPayload(current, sub.range, sub.users);
            try {
              sub.onData(bookings, meta);
            } catch (cbErr) {
              console.warn(`[BookingQueryCache] Error en callback de suscriptor (${key}):`, cbErr);
            }
          }
        },
        onSnapshotError: (bookingError) => {
          const current = activeListeners.get(key);
          if (!current) return;

          current.lastError = bookingError;
          const snapshotSubscribers = Array.from(current.subscribers);
          const upstream = current.upstreamUnsub;
          current.upstreamUnsub = null;
          activeListeners.delete(key);

          if (upstream) {
            try {
              upstream();
            } catch {}
          }

          for (const sub of snapshotSubscribers) {
            if (sub.onError) {
              try {
                sub.onError(bookingError);
              } catch (cbErr) {
                console.warn(`[BookingQueryCache] Error en callback onError (${key}):`, cbErr);
              }
            } else {
              console.error(
                `[BookingQueryCache] Error en listener de rango (${key}) sin handler onError:`,
                bookingError
              );
            }
          }
        },
      });

      const stillActive = activeListeners.get(key);
      if (!stillActive || stillActive.subscribers.size === 0) {
        activeListeners.delete(key);
        try {
          upstreamUnsub();
        } catch {}
      } else {
        stillActive.upstreamUnsub = upstreamUnsub;
      }
    } catch (syncErr) {
      activeListeners.delete(key);
      throw syncErr;
    }
  } else if (channel.hasSnapshot && !channel.lastError) {
    const { bookings, meta } = buildDeliveryPayload(channel, subscriber.range, subscriber.users);
    try {
      subscriber.onData(bookings, meta);
    } catch (cbErr) {
      console.warn(`[BookingQueryCache] Error en replay inicial (${key}):`, cbErr);
    }
  }

  return unsubscribe;
}

function mergeRecordsAcrossSegments(
  segments: CacheSegment[],
  requestedRange: BookingQueryDateRange,
  users?: User[]
) {
  // Ordenar por prioridad descendente: listener activo primero, luego más reciente
  const sortedByPriority = [...segments].sort((a, b) => {
    if (a.kind !== b.kind) {
      return a.kind === 'active' ? -1 : 1;
    }
    return b.timestampMs - a.timestampMs;
  });

  const recordsById = new Map<string, BookingRawRecord>();

  for (const segment of sortedByPriority) {
    for (const raw of segment.rawDocs) {
      const docDate = extractCanonicalBookingDate(raw);
      if (!docDate) continue;
      if (docDate < requestedRange.startDate || docDate > requestedRange.endDate) continue;

      // Para cada fecha, solo el segmento de mayor prioridad que cubre esa fecha es autoritativo
      // (evita resucitar reservas borradas en un listener activo desde un snapshot pasivo viejo).
      const authoritativeSegment = sortedByPriority.find(
        (candidate) => docDate >= candidate.range.startDate && docDate <= candidate.range.endDate
      );
      if (authoritativeSegment !== segment) continue;

      if (!recordsById.has(raw.id)) {
        recordsById.set(raw.id, raw);
      }
    }
  }

  return Array.from(recordsById.values()).map((raw) => formatBookingToMatch(raw, users));
}

/**
 * Consulta la caché en memoria para un complejo y rango temporal sin abrir listeners
 * ni leer Firestore. Distingue explícitamente cobertura completa, parcial, ausente o stale.
 */
export function getCachedBookingsCoveringRange(
  complexId: string,
  startDate: string,
  endDate: string,
  options?: GetCachedBookingsCoveringRangeOptions
): BookingCacheLookupResult {
  const cleanComplexId = assertValidComplexId(complexId, 'cache_lookup');
  const requestedRange = assertValidDateRange(startDate, endDate, 'cache_lookup', cleanComplexId);
  const nowMs = options?.nowMs ?? Date.now();
  const freshnessTtlMs = options?.freshnessTtlMs ?? DEFAULT_BOOKING_CACHE_TTL_MS;

  const activeSegments: CacheSegment[] = [];
  const freshRetainedSegments: CacheSegment[] = [];
  const staleRetainedSegments: CacheSegment[] = [];

  for (const channel of activeListeners.values()) {
    if (channel.complexId !== cleanComplexId) continue;
    if (!channel.hasSnapshot || channel.lastError) continue;
    if (!doRangesOverlap(channel.range, requestedRange)) continue;

    activeSegments.push({
      kind: 'active',
      range: channel.range,
      rawDocs: channel.lastRawDocs,
      timestampMs: channel.lastReceivedAtMs ?? nowMs,
    });
  }

  for (const entry of retainedEntries.values()) {
    if (entry.complexId !== cleanComplexId) continue;
    if (!doRangesOverlap(entry.range, requestedRange)) continue;

    const isFresh =
      !entry.forcedStale && freshnessTtlMs >= 0 && nowMs - entry.retainedAtMs <= freshnessTtlMs;

    const seg: CacheSegment = {
      kind: 'retained',
      range: entry.range,
      rawDocs: entry.rawDocs,
      timestampMs: entry.retainedAtMs,
    };

    if (isFresh) {
      freshRetainedSegments.push(seg);
    } else {
      staleRetainedSegments.push(seg);
    }
  }

  const usableSegments = [...activeSegments, ...freshRetainedSegments];

  if (usableSegments.length === 0) {
    if (staleRetainedSegments.length > 0) {
      const latestStaleAt = Math.max(...staleRetainedSegments.map((s) => s.timestampMs));
      return {
        bookings: options?.includeStaleData
          ? mergeRecordsAcrossSegments(staleRetainedSegments, requestedRange, options?.users)
          : [],
        coverage: buildRangeCoverage({
          status: 'stale',
          isComplete: false,
          freshness: 'stale',
          source: 'retained_snapshot',
          hasActiveListener: false,
          requestedRange,
          coveredRanges: [],
          missingRanges: [{ ...requestedRange }],
          retainedAtMs: latestStaleAt,
        }),
      };
    }

    return {
      bookings: [],
      coverage: buildRangeCoverage({
        status: 'missing',
        isComplete: false,
        freshness: 'none',
        source: 'none',
        hasActiveListener: false,
        requestedRange,
        coveredRanges: [],
        missingRanges: [{ ...requestedRange }],
        retainedAtMs: null,
      }),
    };
  }

  const mergedUsable = mergeDateRanges(usableSegments.map((s) => s.range));
  const clippedCovered = mergedUsable
    .map((r) => ({
      startDate: r.startDate < requestedRange.startDate ? requestedRange.startDate : r.startDate,
      endDate: r.endDate > requestedRange.endDate ? requestedRange.endDate : r.endDate,
    }))
    .filter((r) => r.startDate <= r.endDate);

  const missingRanges = computeMissingDateRanges(requestedRange, clippedCovered);
  const isComplete = missingRanges.length === 0;

  const activeMerged = mergeDateRanges(activeSegments.map((s) => s.range));
  const activeCoversAll =
    activeMerged.length > 0 && activeMerged.some((r) => doesRangeCover(r, requestedRange));
  const hasActiveListener = activeSegments.length > 0;
  const latestTimestamp = Math.max(...usableSegments.map((s) => s.timestampMs));

  const source: BookingRangeCoverage['source'] = activeCoversAll
    ? 'active_listener'
    : freshRetainedSegments.length > 0
      ? 'retained_snapshot'
      : 'active_listener';

  const freshness: BookingRangeCoverage['freshness'] =
    activeCoversAll || (hasActiveListener && freshRetainedSegments.length === 0) ? 'live' : 'fresh';

  return {
    bookings: mergeRecordsAcrossSegments(usableSegments, requestedRange, options?.users),
    coverage: buildRangeCoverage({
      status: isComplete ? 'complete' : 'partial',
      isComplete,
      freshness,
      source,
      hasActiveListener,
      requestedRange,
      coveredRanges: clippedCovered,
      missingRanges,
      retainedAtMs: latestTimestamp,
    }),
  };
}

/**
 * Invalida (elimina) entradas retenidas en caché para un complejo (o rango puntual dentro de ese complejo),
 * o para todos los complejos si no se especifica `complexId`.
 * No cierra listeners activos suscriptos por componentes vivos salvo que se indique explícitamente en tests.
 */
export function invalidateBookingsCache(
  complexId?: string,
  options?: { range?: BookingQueryDateRange }
): number {
  let removed = 0;

  if (!complexId) {
    bumpComplexCacheEpoch();
    removed = retainedEntries.size;
    retainedEntries.clear();
    notifyCacheInvalidation();
    return removed;
  }

  const cleanComplexId = assertValidComplexId(complexId, 'cache_lookup');
  bumpComplexCacheEpoch(cleanComplexId);
  const filterRange = options?.range
    ? assertValidDateRange(options.range.startDate, options.range.endDate, 'cache_lookup', cleanComplexId)
    : null;

  for (const [key, entry] of retainedEntries.entries()) {
    if (entry.complexId !== cleanComplexId) continue;
    if (filterRange && !doRangesOverlap(entry.range, filterRange)) continue;
    retainedEntries.delete(key);
    removed += 1;
  }

  notifyCacheInvalidation(cleanComplexId);
  return removed;
}

/**
 * Marca explícitamente como `stale` las entradas retenidas de un complejo (o rango) sin borrarlas,
 * permitiendo detectar cobertura vencida sin confundirla con caché fresca.
 */
export function markBookingsCacheStale(
  complexId?: string,
  range?: BookingQueryDateRange
): number {
  let marked = 0;
  const cleanComplexId = complexId ? assertValidComplexId(complexId, 'cache_lookup') : undefined;
  bumpComplexCacheEpoch(cleanComplexId);
  const filterRange =
    cleanComplexId && range
      ? assertValidDateRange(range.startDate, range.endDate, 'cache_lookup', cleanComplexId)
      : range
        ? assertValidDateRange(range.startDate, range.endDate, 'cache_lookup')
        : undefined;

  for (const entry of retainedEntries.values()) {
    if (cleanComplexId && entry.complexId !== cleanComplexId) continue;
    if (filterRange && !doRangesOverlap(entry.range, filterRange)) continue;
    if (!entry.forcedStale) {
      entry.forcedStale = true;
      marked += 1;
    }
  }

  return marked;
}

/**
 * Devuelve métricas observables del estado interno de listeners activos y caché pasiva.
 */
export function getBookingsCacheStats(complexId?: string): BookingCacheStats {
  const cleanComplexId = complexId ? String(complexId).trim() : undefined;
  const activeKeys: string[] = [];
  let activeSubscriberCount = 0;

  for (const channel of activeListeners.values()) {
    if (cleanComplexId && channel.complexId !== cleanComplexId) continue;
    activeKeys.push(channel.key);
    activeSubscriberCount += channel.subscribers.size;
  }

  const retainedKeys: string[] = [];
  for (const entry of retainedEntries.values()) {
    if (cleanComplexId && entry.complexId !== cleanComplexId) continue;
    retainedKeys.push(entry.key);
  }

  return {
    activeListenerCount: activeKeys.length,
    activeSubscriberCount,
    retainedEntryCount: retainedKeys.length,
    activeKeys,
    retainedKeys,
  };
}

/**
 * Reinicia por completo listeners activos y caché pasiva (exclusivo para pruebas automatizadas).
 */
export function resetBookingsQueryStateForTests(): void {
  for (const channel of activeListeners.values()) {
    const upstream = channel.upstreamUnsub;
    channel.upstreamUnsub = null;
    channel.subscribers.clear();
    if (upstream) {
      try {
        upstream();
      } catch {}
    }
  }
  activeListeners.clear();
  retainedEntries.clear();
  cacheEpochByComplex.clear();
  invalidationListeners.clear();
  nextSubscriberSeq = 1;
}
