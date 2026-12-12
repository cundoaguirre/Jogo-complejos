import {
  clearNavigationStateForTests,
  cloneEntityData,
  getSessionGeneration,
  isSessionGenerationCurrent,
  registerSessionResetHandler,
  sharedEntityStore,
  sharedQueryPageStore,
} from '../../shared/data';
import type { User } from '../../types';
import { addDaysToYmd } from '../../shared/temporal';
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
  BookingCacheInvalidationEvent,
  BookingCacheLookupResult,
  BookingCacheStats,
  BookingMutationImpactKind,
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

export const BOOKING_QUERY_NAMESPACES = {
  RANGE: 'booking_range',
  PAGE: 'booking_page',
  AGENDA_SECTION: 'booking_agenda_section',
  BILLING_JOGO: 'booking_billing_jogo',
  FULL_COMPLEX: 'booking_full_complex',
  USER_DETAIL: 'booking_user_detail',
} as const;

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
  sessionGeneration: number;
  disposed: boolean;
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

export type FullComplexBookingsConsumer = 'crm' | 'user_detail' | 'analytics' | 'shared';

const activeListeners = new Map<string, ActiveRangeChannel>();
const writeGuardEpochByComplex = new Map<string, number>();
let complexCacheEpochFloor = 0;
const invalidationListeners = new Map<string, Set<(event?: BookingCacheInvalidationEvent) => void>>();
let nextSubscriberSeq = 1;

sharedEntityStore.registerProtectedProvider(
  'bookings_active_range_listeners',
  'pinned',
  (complexId, collection) => {
    const out = new Set<string>();
    if (collection !== 'bookings') return out;
    for (const channel of activeListeners.values()) {
      if (channel.complexId !== complexId || channel.lastError) continue;
      for (const rec of channel.lastRawDocs) {
        if (rec?.id) out.add(String(rec.id));
      }
    }
    return out;
  }
);

export function subscribeToBookingsCacheInvalidation(
  complexId: string,
  callback: (event?: BookingCacheInvalidationEvent) => void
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

function notifyCacheInvalidation(complexId?: string, event?: BookingCacheInvalidationEvent): void {
  if (!complexId) {
    for (const listeners of invalidationListeners.values()) {
      for (const cb of Array.from(listeners)) {
        try {
          cb(event);
        } catch {}
      }
    }
    return;
  }
  const listeners = invalidationListeners.get(complexId);
  if (!listeners) return;
  for (const cb of Array.from(listeners)) {
    try {
      cb(event);
    } catch {}
  }
}

export function getComplexCacheEpoch(complexId: string): number {
  return Math.max(complexCacheEpochFloor, writeGuardEpochByComplex.get(complexId) ?? 0);
}

function bumpComplexCacheEpoch(complexId?: string, bumpEntityEpoch = false): void {
  if (!complexId) {
    let maxEpoch = complexCacheEpochFloor;
    for (const ep of writeGuardEpochByComplex.values()) {
      if (ep > maxEpoch) maxEpoch = ep;
    }
    complexCacheEpochFloor = maxEpoch + 1;

    const seen = new Set<string>(writeGuardEpochByComplex.keys());
    for (const q of sharedQueryPageStore.listQueries({ collection: 'bookings' })) {
      seen.add(q.complexId);
    }
    for (const key of seen) {
      writeGuardEpochByComplex.set(
        key,
        Math.max(complexCacheEpochFloor, writeGuardEpochByComplex.get(key) ?? 0) + 1
      );
    }
    if (bumpEntityEpoch) {
      sharedEntityStore.bumpCollectionEpoch(undefined, 'bookings');
    }
    return;
  }
  const current = Math.max(complexCacheEpochFloor, writeGuardEpochByComplex.get(complexId) ?? 0);
  writeGuardEpochByComplex.set(complexId, current + 1);
  if (bumpEntityEpoch) {
    sharedEntityStore.bumpCollectionEpoch(complexId, 'bookings');
  }
}

function cloneRawRecords(records: ReadonlyArray<BookingRawRecord>): BookingRawRecord[] {
  return records.map((r) => cloneEntityData(r));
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

function saveRetainedEntry(
  complexId: string,
  range: BookingQueryDateRange,
  rawDocs: BookingRawRecord[],
  retainedAtMs: number,
  provenance: 'live_listener' | 'range_query' = 'range_query',
  expectedEntityEpoch?: number
): boolean {
  const legacyKey = buildBookingRangeKey(complexId, range.startDate, range.endDate);
  const res = sharedQueryPageStore.setCompleteResult({
    descriptor: {
      complexId,
      collection: 'bookings',
      namespace: BOOKING_QUERY_NAMESPACES.RANGE,
      filters: {
        startDate: range.startDate,
        endDate: range.endDate,
      },
    },
    docs: rawDocs,
    coverage: {
      kind: 'range',
      startDate: range.startDate,
      endDate: range.endDate,
      coveredRanges: [{ ...range }],
      missingRanges: [],
      excludesLegacyWithoutDate: true,
    },
    provenance,
    fidelity: 'raw',
    representation: 'firestore_raw',
    updatedAtMs: retainedAtMs,
    expectedEpoch: expectedEntityEpoch,
    extraMeta: {
      legacyKey,
      range: { ...range },
    },
    maxEntriesInNamespace: MAX_RETAINED_ENTRIES_PER_COMPLEX,
  });
  return res.stored;
}

/**
 * Almacena un snapshot pasivo obtenido mediante consulta puntual acotada (`getDocs`),
 * respetando la invalidación concurrente mediante `expectedEpoch` y `expectedEntityEpoch`.
 */
export function storeRetainedRangeSnapshot(params: {
  complexId: string;
  range: BookingQueryDateRange;
  rawDocs: BookingRawRecord[];
  retainedAtMs: number;
  expectedEpoch?: number;
  expectedEntityEpoch?: number;
}): boolean {
  const { complexId, range, rawDocs, retainedAtMs, expectedEpoch, expectedEntityEpoch } = params;
  if (expectedEpoch !== undefined && getComplexCacheEpoch(complexId) !== expectedEpoch) {
    return false;
  }
  return saveRetainedEntry(
    complexId,
    range,
    rawDocs,
    retainedAtMs,
    'range_query',
    expectedEntityEpoch
  );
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

function isDocCoveredByOtherActiveListener(
  complexId: string,
  excludedKey: string,
  docId: string
): boolean {
  for (const channel of activeListeners.values()) {
    if (channel.key === excludedKey || channel.complexId !== complexId) continue;
    if (!channel.hasSnapshot || channel.lastError) continue;
    if (channel.lastRawDocs.some((d) => String(d.id) === docId)) {
      return true;
    }
  }
  return false;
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

  const channelSessionGen = getSessionGeneration();
  let channel = activeListeners.get(exactKey);
  if (channel && (channel.disposed || channel.sessionGeneration !== channelSessionGen)) {
    channel = undefined;
  }
  if (!channel && reuseCoveringListener) {
    const covering = findActiveCoveringChannel(complexId, range);
    if (covering && !covering.disposed && covering.sessionGeneration === channelSessionGen) {
      channel = covering;
    }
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
      sessionGeneration: channelSessionGen,
      disposed: false,
    };
    activeListeners.set(key, channel);
  }
  const ownedChannel = channel;

  const subscriber: ActiveRangeSubscriber = {
    id: nextSubscriberSeq++,
    range: { ...range },
    onData,
    onError,
    users,
  };
  ownedChannel.subscribers.add(subscriber);

  let cleanedUp = false;
  const unsubscribe = () => {
    if (cleanedUp) return;
    cleanedUp = true;

    ownedChannel.subscribers.delete(subscriber);

    if (ownedChannel.subscribers.size === 0) {
      ownedChannel.disposed = true;
      const upstream = ownedChannel.upstreamUnsub;
      ownedChannel.upstreamUnsub = null;
      if (activeListeners.get(key) === ownedChannel) {
        activeListeners.delete(key);
      }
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
          if (
            !current ||
            current !== ownedChannel ||
            current.disposed ||
            !isSessionGenerationCurrent(current.sessionGeneration)
          ) {
            return;
          }

          const prevIds = new Set(current.lastRawDocs.map((d) => String(d.id)));
          const nextIds = new Set(payload.rawDocs.map((d) => String(d.id)));

          current.hasSnapshot = true;
          current.lastRawDocs = cloneRawRecords(payload.rawDocs);
          current.lastFromCache = payload.fromCache;
          current.lastReceivedAtMs = payload.receivedAtMs;
          current.lastError = null;

          // Si un documento previamente observado en este canal vivo desapareció, eliminar de EntityStore
          // cuando ningún otro listener activo lo contiene para propagar la eliminación a las queries.
          for (const removedId of prevIds) {
            if (nextIds.has(removedId)) continue;
            if (!isDocCoveredByOtherActiveListener(current.complexId, key, removedId)) {
              sharedEntityStore.deleteEntity(
                current.complexId,
                'bookings',
                removedId,
                'live_listener_removed'
              );
            }
          }

          saveRetainedEntry(
            current.complexId,
            current.range,
            current.lastRawDocs,
            payload.receivedAtMs,
            'live_listener'
          );

          const snapshotSubscribers = Array.from(current.subscribers);
          for (const sub of snapshotSubscribers) {
            if (
              current.disposed ||
              !isSessionGenerationCurrent(current.sessionGeneration) ||
              !current.subscribers.has(sub)
            ) {
              continue;
            }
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
          if (
            !current ||
            current !== ownedChannel ||
            current.disposed ||
            !isSessionGenerationCurrent(current.sessionGeneration)
          ) {
            return;
          }

          current.disposed = true;
          current.lastError = bookingError;
          const snapshotSubscribers = Array.from(current.subscribers);
          const upstream = current.upstreamUnsub;
          current.upstreamUnsub = null;
          if (activeListeners.get(key) === current) {
            activeListeners.delete(key);
          }

          if (upstream) {
            try {
              upstream();
            } catch {}
          }

          for (const sub of snapshotSubscribers) {
            if (!isSessionGenerationCurrent(current.sessionGeneration)) {
              break;
            }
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
      if (
        !stillActive ||
        stillActive !== ownedChannel ||
        stillActive.disposed ||
        stillActive.subscribers.size === 0 ||
        !isSessionGenerationCurrent(ownedChannel.sessionGeneration)
      ) {
        ownedChannel.disposed = true;
        if (activeListeners.get(key) === ownedChannel) {
          activeListeners.delete(key);
        }
        try {
          upstreamUnsub();
        } catch {}
      } else {
        stillActive.upstreamUnsub = upstreamUnsub;
      }
    } catch (syncErr) {
      ownedChannel.disposed = true;
      if (activeListeners.get(key) === ownedChannel) {
        activeListeners.delete(key);
      }
      throw syncErr;
    }
  } else if (
    ownedChannel.hasSnapshot &&
    !ownedChannel.lastError &&
    !ownedChannel.disposed &&
    isSessionGenerationCurrent(ownedChannel.sessionGeneration)
  ) {
    const { bookings, meta } = buildDeliveryPayload(ownedChannel, subscriber.range, subscriber.users);
    try {
      subscriber.onData(bookings, meta);
    } catch (cbErr) {
      console.warn(`[BookingQueryCache] Error en replay inicial (${key}):`, cbErr);
    }
  }

  return unsubscribe;
}

function mergeRawRecordsAcrossSegments(
  segments: CacheSegment[],
  requestedRange: BookingQueryDateRange
): BookingRawRecord[] {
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
        recordsById.set(raw.id, cloneEntityData(raw));
      }
    }
  }

  return Array.from(recordsById.values());
}

export function getCachedRawBookingsCoveringRange(
  complexId: string,
  startDate: string,
  endDate: string,
  options?: Omit<GetCachedBookingsCoveringRangeOptions, 'users'>
): { rawRecords: BookingRawRecord[]; coverage: BookingRangeCoverage } {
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

  const retainedRangeQueries = sharedQueryPageStore.listQueries({
    complexId: cleanComplexId,
    collection: 'bookings',
    namespace: BOOKING_QUERY_NAMESPACES.RANGE,
  });

  for (const entry of retainedRangeQueries) {
    const start = entry.coverage.startDate;
    const end = entry.coverage.endDate;
    if (!start || !end) continue;
    const entryRange: BookingQueryDateRange = { startDate: start, endDate: end };
    if (!doRangesOverlap(entryRange, requestedRange)) continue;

    const updatedAtMs = entry.updatedAtMs ?? 0;
    const isFresh = sharedQueryPageStore.isFresh(entry, {
      freshnessTtlMs,
      nowMs,
    });

    if (isFresh) {
      const strictRes = sharedQueryPageStore.resolveEntriesStrict<BookingRawRecord>(entry.queryKey, {
        allowStale: false,
        minFidelity: 'raw',
        nowMs,
      });
      if (strictRes.isIntact) {
        freshRetainedSegments.push({
          kind: 'retained',
          range: entryRange,
          rawDocs: strictRes.items,
          timestampMs: updatedAtMs,
        });
        continue;
      }
    }

    const staleRawDocs = sharedQueryPageStore.getResolvedItems<BookingRawRecord>(entry.queryKey, {
      allowStale: true,
      minFidelity: 'raw',
      touchAccess: false,
    });
    if (staleRawDocs.length > 0 || entry.docIds.length === 0) {
      staleRetainedSegments.push({
        kind: 'retained',
        range: entryRange,
        rawDocs: staleRawDocs,
        timestampMs: updatedAtMs,
      });
    }
  }

  const usableSegments = [...activeSegments, ...freshRetainedSegments];

  if (usableSegments.length === 0) {
    if (staleRetainedSegments.length > 0) {
      const latestStaleAt = Math.max(...staleRetainedSegments.map((s) => s.timestampMs));
      return {
        rawRecords: options?.includeStaleData
          ? mergeRawRecordsAcrossSegments(staleRetainedSegments, requestedRange)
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
      rawRecords: [],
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
    rawRecords: mergeRawRecordsAcrossSegments(usableSegments, requestedRange),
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
 * Consulta la caché en memoria para un complejo y rango temporal sin abrir listeners
 * ni leer Firestore. Distingue explícitamente cobertura completa, parcial, ausente o stale.
 */
export function getCachedBookingsCoveringRange(
  complexId: string,
  startDate: string,
  endDate: string,
  options?: GetCachedBookingsCoveringRangeOptions
): BookingCacheLookupResult {
  const rawLookup = getCachedRawBookingsCoveringRange(complexId, startDate, endDate, options);
  return {
    bookings: rawLookup.rawRecords.map((raw) => formatBookingToMatch(raw, options?.users)),
    coverage: rawLookup.coverage,
  };
}

export function getCachedBillingJogoBookings(
  complexId: string,
  requestedRange: BookingQueryDateRange,
  options?: {
    users?: any[];
    complexDocData?: any;
    freshnessTtlMs?: number;
    nowMs?: number;
  }
): { hit: true; rawDocs: BookingRawRecord[]; retainedAtMs: number } | { hit: false } {
  const cleanComplexId = assertValidComplexId(complexId, 'fetch_weekly_billing');
  const range = assertValidDateRange(
    requestedRange.startDate,
    requestedRange.endDate,
    'fetch_weekly_billing',
    cleanComplexId
  );
  const entry = sharedQueryPageStore.findQuery({
    complexId: cleanComplexId,
    collection: 'bookings',
    namespace: BOOKING_QUERY_NAMESPACES.BILLING_JOGO,
  });
  if (!entry) {
    return { hit: false };
  }

  const ttlMs = options?.freshnessTtlMs ?? DEFAULT_BOOKING_CACHE_TTL_MS;
  const nowMs = options?.nowMs ?? Date.now();
  if (!sharedQueryPageStore.isFresh(entry, { freshnessTtlMs: ttlMs, nowMs })) {
    return { hit: false };
  }

  const coversAllJogo = Boolean(entry.extraMeta?.coversAllJogo);
  const coveredRange = entry.extraMeta?.coveredRange as BookingQueryDateRange | undefined;
  const coversRequested =
    coversAllJogo || (coveredRange ? doesRangeCover(coveredRange, range) : false);
  if (!coversRequested) {
    return { hit: false };
  }

  const strictRes = sharedQueryPageStore.resolveEntriesStrict<BookingRawRecord>(entry.queryKey, {
    allowStale: false,
    minFidelity: 'raw',
    nowMs,
  });
  if (!strictRes.isIntact) {
    return { hit: false };
  }

  return {
    hit: true,
    rawDocs: strictRes.items,
    retainedAtMs: entry.updatedAtMs ?? nowMs,
  };
}

export function storeBillingJogoBookingsCache(params: {
  complexId: string;
  rawDocs: BookingRawRecord[];
  coversAllJogo: boolean;
  coveredRange: BookingQueryDateRange;
  retainedAtMs?: number;
  expectedEpoch?: number;
  expectedEntityEpoch?: number;
}): boolean {
  const cleanComplexId = assertValidComplexId(params.complexId, 'fetch_weekly_billing');
  if (
    typeof params.expectedEpoch === 'number' &&
    params.expectedEpoch !== getComplexCacheEpoch(cleanComplexId)
  ) {
    return false;
  }
  const validRange = assertValidDateRange(
    params.coveredRange.startDate,
    params.coveredRange.endDate,
    'fetch_weekly_billing',
    cleanComplexId
  );

  const retainedAtMs = params.retainedAtMs ?? Date.now();
  const res = sharedQueryPageStore.setCompleteResult({
    descriptor: {
      complexId: cleanComplexId,
      collection: 'bookings',
      namespace: BOOKING_QUERY_NAMESPACES.BILLING_JOGO,
    },
    docs: params.rawDocs,
    completeness: 'complete',
    coverage: {
      kind: params.coversAllJogo ? 'full_collection' : 'range',
      startDate: validRange.startDate,
      endDate: validRange.endDate,
      coveredRanges: [validRange],
    },
    provenance: params.coversAllJogo ? 'full_collection_query' : 'range_query',
    fidelity: 'raw',
    representation: 'firestore_raw',
    updatedAtMs: retainedAtMs,
    expectedEpoch: params.expectedEntityEpoch,
    extraMeta: {
      coversAllJogo: Boolean(params.coversAllJogo),
      coveredRange: validRange,
    },
  });
  return res.stored;
}

export function getCachedFullComplexBookings(
  complexId: string,
  options?: {
    operation?: 'fetch_crm_bookings' | 'fetch_user_detail_bookings' | 'fetch_analytics_bookings' | 'cache_lookup';
    freshnessTtlMs?: number;
    nowMs?: number;
  }
):
  | {
      hit: true;
      rawDocs: BookingRawRecord[];
      retainedAtMs: number;
      sourceConsumer: FullComplexBookingsConsumer;
    }
  | { hit: false } {
  const cleanComplexId = assertValidComplexId(complexId, options?.operation ?? 'cache_lookup');
  const entry = sharedQueryPageStore.findQuery({
    complexId: cleanComplexId,
    collection: 'bookings',
    namespace: BOOKING_QUERY_NAMESPACES.FULL_COMPLEX,
  });
  if (!entry || entry.completeness !== 'complete') {
    return { hit: false };
  }
  const ttlMs = options?.freshnessTtlMs ?? DEFAULT_BOOKING_CACHE_TTL_MS;
  const nowMs = options?.nowMs ?? Date.now();
  if (!sharedQueryPageStore.isFresh(entry, { freshnessTtlMs: ttlMs, nowMs })) {
    return { hit: false };
  }

  const strictRes = sharedQueryPageStore.resolveEntriesStrict<BookingRawRecord>(entry.queryKey, {
    allowStale: false,
    minFidelity: 'raw',
    nowMs,
  });
  if (!strictRes.isIntact) {
    return { hit: false };
  }

  return {
    hit: true,
    rawDocs: strictRes.items,
    retainedAtMs: entry.updatedAtMs ?? nowMs,
    sourceConsumer: (entry.extraMeta?.sourceConsumer as FullComplexBookingsConsumer) ?? 'shared',
  };
}

export function storeFullComplexBookingsCache(params: {
  complexId: string;
  rawDocs: BookingRawRecord[];
  completeness?: 'complete' | 'partial';
  sourceConsumer?: FullComplexBookingsConsumer;
  operation?: 'fetch_crm_bookings' | 'fetch_user_detail_bookings' | 'fetch_analytics_bookings' | 'cache_lookup';
  retainedAtMs?: number;
  expectedEpoch?: number;
  expectedEntityEpoch?: number;
}): boolean {
  const cleanComplexId = assertValidComplexId(params.complexId, params.operation ?? 'cache_lookup');
  if (params.completeness === 'partial') {
    // Nunca almacenar instantáneas incompletas en la caché compartida completa del complejo.
    return false;
  }
  if (
    typeof params.expectedEpoch === 'number' &&
    params.expectedEpoch !== getComplexCacheEpoch(cleanComplexId)
  ) {
    return false;
  }

  const retainedAtMs = params.retainedAtMs ?? Date.now();
  const res = sharedQueryPageStore.setCompleteResult({
    descriptor: {
      complexId: cleanComplexId,
      collection: 'bookings',
      namespace: BOOKING_QUERY_NAMESPACES.FULL_COMPLEX,
    },
    docs: params.rawDocs,
    completeness: 'complete',
    coverage: {
      kind: 'full_collection',
    },
    provenance: 'full_collection_query',
    fidelity: 'raw',
    representation: 'firestore_raw',
    updatedAtMs: retainedAtMs,
    expectedEpoch: params.expectedEntityEpoch,
    extraMeta: {
      sourceConsumer: params.sourceConsumer ?? 'shared',
    },
  });
  return res.stored;
}

export function getCachedCrmComplexBookings(
  complexId: string,
  options?: {
    freshnessTtlMs?: number;
    nowMs?: number;
  }
): { hit: true; rawDocs: BookingRawRecord[]; retainedAtMs: number } | { hit: false } {
  const res = getCachedFullComplexBookings(complexId, {
    operation: 'fetch_crm_bookings',
    freshnessTtlMs: options?.freshnessTtlMs,
    nowMs: options?.nowMs,
  });
  return res.hit ? { hit: true, rawDocs: res.rawDocs, retainedAtMs: res.retainedAtMs } : { hit: false };
}

export function storeCrmComplexBookingsCache(params: {
  complexId: string;
  rawDocs: BookingRawRecord[];
  retainedAtMs?: number;
  expectedEpoch?: number;
}): boolean {
  return storeFullComplexBookingsCache({
    ...params,
    completeness: 'complete',
    sourceConsumer: 'crm',
    operation: 'fetch_crm_bookings',
  });
}

export function getCachedUserDetailBookings(
  complexId: string,
  options?: {
    freshnessTtlMs?: number;
    nowMs?: number;
  }
): { hit: true; rawDocs: BookingRawRecord[]; retainedAtMs: number } | { hit: false } {
  const res = getCachedFullComplexBookings(complexId, {
    operation: 'fetch_user_detail_bookings',
    freshnessTtlMs: options?.freshnessTtlMs,
    nowMs: options?.nowMs,
  });
  return res.hit ? { hit: true, rawDocs: res.rawDocs, retainedAtMs: res.retainedAtMs } : { hit: false };
}

export function storeUserDetailBookingsCache(params: {
  complexId: string;
  rawDocs: BookingRawRecord[];
  retainedAtMs?: number;
  expectedEpoch?: number;
}): boolean {
  return storeFullComplexBookingsCache({
    ...params,
    completeness: 'complete',
    sourceConsumer: 'user_detail',
    operation: 'fetch_user_detail_bookings',
  });
}

export interface InvalidateBookingsCacheOptions {
  range?: BookingQueryDateRange;
  ranges?: ReadonlyArray<BookingQueryDateRange>;
  bookingIds?: ReadonlyArray<string>;
  reason?: string;
  createdSource?: string;
  previousStatus?: string;
  nextStatus?: string;
  preserveEntityStore?: boolean;
  preservePageListOnUpdate?: boolean;
  preserveFullComplex?: boolean;
  preserveAgendaSections?: boolean;
  preserveRangeEntries?: boolean;
  mutationKind?: BookingMutationImpactKind;
  affectsFinance?: boolean;
  affectsSchedule?: boolean;
  affectsStatus?: boolean;
  affectsMembership?: boolean;
}

function updateActiveRangeListenersWithRecord(
  complexId: string,
  record: BookingRawRecord | null,
  docId: string
): void {
  const docDate = record ? extractCanonicalBookingDate(record) : null;
  for (const channel of activeListeners.values()) {
    if (channel.complexId !== complexId) continue;
    const idx = channel.lastRawDocs.findIndex((d) => String(d.id) === docId);
    const fitsChannel = Boolean(
      record &&
        docDate &&
        docDate >= channel.range.startDate &&
        docDate <= channel.range.endDate
    );
    if (fitsChannel && record) {
      const cloned = cloneEntityData(record);
      if (idx >= 0) {
        channel.lastRawDocs[idx] = cloned;
      } else {
        channel.lastRawDocs.push(cloned);
      }
    } else if (idx >= 0) {
      channel.lastRawDocs.splice(idx, 1);
    }
  }
}

export function upsertBookingInCache(
  complexId: string,
  bookingRecord: BookingRawRecord,
  options?: { updatedAtMs?: number }
): void {
  const cleanComplexId = assertValidComplexId(complexId, 'cache_lookup');
  const cleanId = String(bookingRecord?.id ?? '').trim();
  if (!cleanId) return;

  const updatedAtMs = options?.updatedAtMs ?? Date.now();
  const cloned = cloneEntityData({ ...bookingRecord, id: cleanId });
  sharedEntityStore.upsertEntity({
    complexId: cleanComplexId,
    collection: 'bookings',
    documentId: cleanId,
    data: cloned,
    provenance: 'mutation_patch',
    fidelity: 'raw',
    representation: 'firestore_raw',
    updatedAtMs,
    forceOverwrite: true,
  });
  sharedQueryPageStore.appendDocIdToIntactCompleteQuery(
    {
      complexId: cleanComplexId,
      collection: 'bookings',
      namespace: BOOKING_QUERY_NAMESPACES.FULL_COMPLEX,
    },
    cleanId,
    { updatedAtMs }
  );
  updateActiveRangeListenersWithRecord(cleanComplexId, cloned, cleanId);
}

export function patchBookingsInCache(
  complexId: string,
  patches: ReadonlyArray<{ id: string | number; patch: Record<string, any> }>,
  options?: { updatedAtMs?: number }
): { patchedIds: string[]; affectedRanges: BookingQueryDateRange[] } {
  const cleanComplexId = assertValidComplexId(complexId, 'cache_lookup');
  const nowMs = options?.updatedAtMs ?? Date.now();
  const patchedIds: string[] = [];
  const dates: string[] = [];

  for (const item of patches) {
    const cleanId = String(item?.id ?? '').trim();
    if (!cleanId) continue;
    const existing = sharedEntityStore.getEntity<BookingRawRecord>(
      cleanComplexId,
      'bookings',
      cleanId,
      { allowStale: true, touchAccess: false }
    );
    const oldDate = existing ? extractCanonicalBookingDate(existing) : null;
    if (oldDate) dates.push(oldDate);

    if (existing) {
      const res = sharedEntityStore.patchEntity({
        complexId: cleanComplexId,
        collection: 'bookings',
        documentId: cleanId,
        patch: item.patch,
        provenance: 'mutation_patch',
        updatedAtMs: nowMs,
      });
      if (res.stored) {
        const updated = sharedEntityStore.getEntity<BookingRawRecord>(
          cleanComplexId,
          'bookings',
          cleanId,
          { allowStale: true, touchAccess: false }
        );
        if (updated) {
          const newDate = extractCanonicalBookingDate(updated);
          if (newDate) dates.push(newDate);
          updateActiveRangeListenersWithRecord(cleanComplexId, updated, cleanId);
        }
      }
    } else {
      const patchDate = extractCanonicalBookingDate(item.patch);
      if (patchDate) dates.push(patchDate);
    }

    patchedIds.push(cleanId);
  }

  const validDates = Array.from(new Set(dates)).sort();
  const affectedRanges =
    validDates.length > 0
      ? [{ startDate: validDates[0], endDate: validDates[validDates.length - 1] }]
      : [];

  return { patchedIds, affectedRanges };
}

export function deleteBookingFromCache(
  complexId: string,
  bookingId: string | number,
  options?: { knownDate?: string; reason?: string }
): { deletedDate: string | null } {
  const cleanComplexId = assertValidComplexId(complexId, 'cache_lookup');
  const cleanId = String(bookingId ?? '').trim();
  if (!cleanId) return { deletedDate: options?.knownDate ?? null };

  const existing = sharedEntityStore.getEntity<BookingRawRecord>(
    cleanComplexId,
    'bookings',
    cleanId,
    { allowStale: true, touchAccess: false }
  );
  const deletedDate =
    options?.knownDate ?? (existing ? extractCanonicalBookingDate(existing) : null);

  sharedQueryPageStore.removeDocIdFromIntactCompleteQuery(
    {
      complexId: cleanComplexId,
      collection: 'bookings',
      namespace: BOOKING_QUERY_NAMESPACES.FULL_COMPLEX,
    },
    cleanId
  );
  sharedEntityStore.deleteEntity(
    cleanComplexId,
    'bookings',
    cleanId,
    options?.reason ?? 'booking_deleted'
  );
  updateActiveRangeListenersWithRecord(cleanComplexId, null, cleanId);

  return { deletedDate };
}

function normalizeBookingStatusCategoryForCache(
  rawStatus?: string
): 'cancelled' | 'played' | 'active' | null {
  const s = String(rawStatus ?? '').trim().toLowerCase();
  if (!s) return null;
  if (s === 'cancelado' || s === 'cancelled' || s === 'canceled') return 'cancelled';
  if (s === 'jugado' || s === 'completed') return 'played';
  return 'active';
}

export function invalidateBookingsCache(
  complexId?: string,
  options?: InvalidateBookingsCacheOptions
): number {
  let removed = 0;

  if (!complexId) {
    bumpComplexCacheEpoch(undefined, true);
    removed = sharedQueryPageStore.invalidateQueries({
      collection: 'bookings',
      mode: 'evict',
      predicate: (entry) => entry.namespace !== 'finance_pending',
    });
    notifyCacheInvalidation(
      undefined,
      options?.reason || options?.createdSource
        ? {
            ...(options?.reason ? { reason: options.reason } : {}),
            ...(options?.createdSource ? { createdSource: options.createdSource } : {}),
          }
        : undefined
    );
    return removed;
  }

  const cleanComplexId = assertValidComplexId(complexId, 'cache_lookup');
  const rawRanges: BookingQueryDateRange[] = [];
  if (options?.range) {
    rawRanges.push(
      assertValidDateRange(options.range.startDate, options.range.endDate, 'cache_lookup', cleanComplexId)
    );
  }
  if (Array.isArray(options?.ranges)) {
    for (const r of options.ranges) {
      if (!r?.startDate || !r?.endDate) continue;
      rawRanges.push(assertValidDateRange(r.startDate, r.endDate, 'cache_lookup', cleanComplexId));
    }
  }
  const dedupedRangeMap = new Map<string, BookingQueryDateRange>();
  for (const r of rawRanges) {
    dedupedRangeMap.set(`${r.startDate}::${r.endDate}`, r);
  }
  const filterRanges = Array.from(dedupedRangeMap.values());
  const filterRange = filterRanges.length === 1 ? filterRanges[0] : null;
  const filterBookingIdSet =
    options?.bookingIds && options.bookingIds.length > 0
      ? new Set(options.bookingIds.map((id) => String(id).trim()).filter(Boolean))
      : null;
  const isScoped = Boolean(
    filterRanges.length > 0 || (filterBookingIdSet && filterBookingIdSet.size > 0)
  );
  const prevCat = normalizeBookingStatusCategoryForCache(options?.previousStatus);
  const nextCat = normalizeBookingStatusCategoryForCache(options?.nextStatus);

  // Invalidación total del complejo -> sube epoch en EntityStore para reservas;
  // invalidación acotada por rango(s) discretos o IDs -> conserva entidades y rangos/páginas no afectados.
  bumpComplexCacheEpoch(cleanComplexId, !isScoped);

  if (isScoped && !options?.preserveEntityStore) {
    sharedEntityStore.markEntitiesStale(cleanComplexId, 'bookings', (data) => {
      if (filterBookingIdSet && filterBookingIdSet.size > 0) {
        return filterBookingIdSet.has(String(data?.id ?? '').trim());
      }
      if (filterRanges.length > 0) {
        const docDate = extractCanonicalBookingDate(data);
        if (!docDate) return true;
        return filterRanges.some((r) => docDate >= r.startDate && docDate <= r.endDate);
      }
      return false;
    });
  }

  const canPreserveFullComplex = Boolean(
    isScoped && options?.preserveFullComplex && options?.preserveEntityStore
  );
  const fullComplexStillHit =
    canPreserveFullComplex && getCachedFullComplexBookings(cleanComplexId).hit;

  removed = sharedQueryPageStore.invalidateQueries({
    complexId: cleanComplexId,
    collection: 'bookings',
    mode: 'evict',
    predicate: (entry) => {
      if (entry.namespace === 'finance_pending') return false;
      if (
        options?.createdSource === 'complejo' &&
        entry.namespace === BOOKING_QUERY_NAMESPACES.BILLING_JOGO
      ) {
        return false;
      }

      if (!isScoped) {
        return true;
      }

      if (entry.namespace === BOOKING_QUERY_NAMESPACES.FULL_COMPLEX) {
        if (canPreserveFullComplex || options?.preservePageListOnUpdate) {
          return false;
        }
        return true;
      }

      if (entry.namespace === BOOKING_QUERY_NAMESPACES.USER_DETAIL) {
        if (options?.mutationKind === 'updated_irrelevant') {
          return false;
        }
        if (
          options?.mutationKind === 'created' ||
          options?.mutationKind === 'updated_owner' ||
          options?.mutationKind === 'updated_participants' ||
          options?.reason === 'booking_created'
        ) {
          return true;
        }
        if (filterBookingIdSet && filterBookingIdSet.size > 0) {
          return entry.docIds.length === 0 || entry.docIds.some((id) => filterBookingIdSet.has(id));
        }
        return true;
      }

      if (entry.namespace === BOOKING_QUERY_NAMESPACES.AGENDA_SECTION) {
        if (options?.preserveAgendaSections && options?.preserveEntityStore) {
          return false;
        }
        const reason = String(options?.reason ?? '').toLowerCase();
        const isStructuralOrStatusMutation =
          !options?.preservePageListOnUpdate ||
          reason.includes('status') ||
          reason.includes('cancel') ||
          reason.includes('delete') ||
          reason.includes('create') ||
          reason.includes('restore');
        if (!isStructuralOrStatusMutation) {
          return false;
        }
        const sectionKey = String((entry.filters as any)?.section ?? '');
        const sectionToday = String((entry.filters as any)?.todayYmd ?? '');

        if (sectionKey === 'cancelados' && reason === 'booking_created') {
          return false;
        }
        if (prevCat && nextCat) {
          if (sectionKey === 'cancelados' && prevCat !== 'cancelled' && nextCat !== 'cancelled') {
            return false;
          }
          if (sectionKey === 'en_juego' && prevCat !== 'active' && nextCat !== 'active') {
            return false;
          }
          if (sectionKey === 'proximos' && prevCat !== 'active' && nextCat !== 'active') {
            return false;
          }
        }

        if (filterRanges.length > 0 && /^\d{4}-\d{2}-\d{2}$/.test(sectionToday)) {
          const minRecentYmd = addDaysToYmd(sectionToday, -1);
          const maxRecentYmd = addDaysToYmd(sectionToday, 1);
          if (sectionKey === 'en_juego') {
            return filterRanges.some((r) =>
              doRangesOverlap({ startDate: minRecentYmd, endDate: maxRecentYmd }, r)
            );
          }
          if (sectionKey === 'proximos') {
            return filterRanges.some((r) => r.endDate >= minRecentYmd);
          }
          if (sectionKey === 'jugados') {
            return (
              prevCat === 'played' ||
              nextCat === 'played' ||
              filterRanges.some((r) => r.startDate <= maxRecentYmd) ||
              reason.includes('delete') ||
              reason.includes('restore')
            );
          }
          if (sectionKey === 'cancelados') {
            return (
              prevCat === 'cancelled' ||
              nextCat === 'cancelled' ||
              (!prevCat && !nextCat && reason.includes('status')) ||
              reason.includes('cancel') ||
              reason.includes('delete') ||
              reason.includes('restore')
            );
          }
        }
        return true;
      }

      if (options?.preservePageListOnUpdate) {
        if (entry.namespace === BOOKING_QUERY_NAMESPACES.PAGE) {
          return false;
        }
        if (entry.namespace === BOOKING_QUERY_NAMESPACES.BILLING_JOGO) {
          return false;
        }
      }

      if (
        options?.preserveRangeEntries &&
        options?.preserveEntityStore &&
        entry.namespace === BOOKING_QUERY_NAMESPACES.RANGE
      ) {
        return false;
      }

      if (filterRanges.length > 0) {
        const cov = entry.coverage;
        if (cov.kind === 'range' || cov.kind === 'time_window') {
          if (cov.startDate && cov.endDate) {
            return filterRanges.some((r) =>
              doRangesOverlap({ startDate: cov.startDate!, endDate: cov.endDate! }, r)
            );
          }
          return true;
        }
        if (cov.kind === 'paged_list') {
          const boundStart = cov.startDate ?? '0000-01-01';
          const boundEnd = cov.endDate ?? '9999-12-31';
          return filterRanges.some((r) =>
            doRangesOverlap({ startDate: boundStart, endDate: boundEnd }, r)
          );
        }
        return true;
      }

      if (filterBookingIdSet && filterBookingIdSet.size > 0) {
        if (entry.namespace === BOOKING_QUERY_NAMESPACES.RANGE || entry.namespace === BOOKING_QUERY_NAMESPACES.PAGE) {
          return entry.docIds.some((id) => filterBookingIdSet.has(id));
        }
        return true;
      }

      return true;
    },
  });

  notifyCacheInvalidation(cleanComplexId, {
    complexId: cleanComplexId,
    ...(filterRange ? { range: filterRange } : {}),
    ...(filterRanges.length > 0 ? { ranges: filterRanges } : {}),
    ...(filterBookingIdSet ? { bookingIds: Array.from(filterBookingIdSet) } : {}),
    ...(options?.reason ? { reason: options.reason } : {}),
    ...(options?.createdSource ? { createdSource: options.createdSource } : {}),
    ...(options?.previousStatus ? { previousStatus: options.previousStatus } : {}),
    ...(options?.nextStatus ? { nextStatus: options.nextStatus } : {}),
    ...(options?.mutationKind ? { mutationKind: options.mutationKind } : {}),
    ...(options?.affectsFinance !== undefined ? { affectsFinance: options.affectsFinance } : {}),
    ...(options?.affectsSchedule !== undefined ? { affectsSchedule: options.affectsSchedule } : {}),
    ...(options?.affectsStatus !== undefined ? { affectsStatus: options.affectsStatus } : {}),
    ...(options?.affectsMembership !== undefined ? { affectsMembership: options.affectsMembership } : {}),
    ...(canPreserveFullComplex ? { fullComplexUpdatedInPlace: Boolean(fullComplexStillHit) } : {}),
  });
  return removed;
}

/**
 * Marca explícitamente como `stale` las entradas retenidas de un complejo (o rango) sin borrarlas,
 * permitiendo detectar cobertura vencida sin confundirla con caché fresca.
 */
export function markBookingsCacheStale(
  complexId?: string,
  range?: BookingQueryDateRange,
  options?: { preserveEntityStore?: boolean }
): number {
  const cleanComplexId = complexId ? assertValidComplexId(complexId, 'cache_lookup') : undefined;
  const filterRange =
    cleanComplexId && range
      ? assertValidDateRange(range.startDate, range.endDate, 'cache_lookup', cleanComplexId)
      : range
        ? assertValidDateRange(range.startDate, range.endDate, 'cache_lookup')
        : undefined;

  bumpComplexCacheEpoch(cleanComplexId, false);

  if (cleanComplexId && !options?.preserveEntityStore) {
    sharedEntityStore.markEntitiesStale(cleanComplexId, 'bookings', (data) => {
      if (!filterRange) return true;
      const docDate = extractCanonicalBookingDate(data);
      if (!docDate) return true;
      return docDate >= filterRange.startDate && docDate <= filterRange.endDate;
    });
  }

  return sharedQueryPageStore.invalidateQueries({
    ...(cleanComplexId ? { complexId: cleanComplexId } : {}),
    collection: 'bookings',
    ...(filterRange ? { range: filterRange } : {}),
    mode: 'stale',
    predicate: (entry) => entry.namespace !== 'finance_pending',
  });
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

  const retainedRangeQueries = sharedQueryPageStore.listQueries({
    ...(cleanComplexId ? { complexId: cleanComplexId } : {}),
    collection: 'bookings',
    namespace: BOOKING_QUERY_NAMESPACES.RANGE,
  });

  const retainedKeys = retainedRangeQueries.map(
    (entry) => String(entry.extraMeta?.legacyKey ?? entry.queryKey)
  );

  return {
    activeListenerCount: activeKeys.length,
    activeSubscriberCount,
    retainedEntryCount: retainedKeys.length,
    activeKeys,
    retainedKeys,
  };
}

/**
 * Limpia listeners activos, caché de rangos y estado de bookings en memoria para aislamiento de sesión.
 * Mantiene los epochs estrictamente monotónicos para bloquear cualquier escritura tardía de sesiones previas.
 */
export function clearBookingsSessionState(): void {
  for (const channel of activeListeners.values()) {
    channel.disposed = true;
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

  let maxEpoch = complexCacheEpochFloor;
  for (const ep of writeGuardEpochByComplex.values()) {
    if (ep > maxEpoch) maxEpoch = ep;
  }
  complexCacheEpochFloor = maxEpoch + 1;
  writeGuardEpochByComplex.clear();

  invalidationListeners.clear();
  nextSubscriberSeq = 1;

  sharedQueryPageStore.clearScope(undefined, 'bookings');
  sharedEntityStore.clearScope(undefined, 'bookings');
}

registerSessionResetHandler(() => {
  clearBookingsSessionState();
});

/**
 * Reinicia por completo listeners activos y caché pasiva (exclusivo para pruebas automatizadas).
 */
export function resetBookingsQueryStateForTests(): void {
  clearBookingsSessionState();
  clearNavigationStateForTests();
}
