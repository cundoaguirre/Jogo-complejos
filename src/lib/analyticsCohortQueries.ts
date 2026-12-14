import {
  isSessionGenerationCurrent,
  readTelemetry,
  sharedEntityStore,
  sharedInFlightCoordinator,
  sharedQueryPageStore,
} from '../shared/data';
import {
  addMonthsToYmd,
  extractCalendarYmdInTimeZone,
  parseYmdParts,
  resolveTemporalTimeZone,
  type TemporalContext,
} from '../shared/temporal';
import type { Match, User } from '../types';
import {
  USERS_DIRECTORY_COLLECTION,
  type ComplexUserDirectoryDoc,
  type UsersDirectoryQueryAdapter,
} from '../modules/users/types/users.types';
import {
  defaultUsersDirectoryQueryAdapter,
} from '../modules/users/data/usersDirectoryRepository';
import {
  ensureComplexUsersProjectionReady,
  type UsersBootstrapAdapter,
} from '../modules/users/data/usersBootstrap';
import {
  DEFAULT_USERS_CACHE_TTL_MS,
  getUsersCacheEpoch,
  getUsersCurrentSessionGen,
} from '../modules/users/data/usersSharedCache';
import {
  DEFAULT_FULL_COMPLEX_BOOKINGS_FAST_LIMIT,
  DEFAULT_FULL_COMPLEX_BOOKINGS_PAGE_SIZE,
  fetchFullComplexBookings,
  type BookingQueryAdapter,
  type BookingRawRecord,
} from './bookings';

export const DEFAULT_ANALYTICS_BOOKINGS_FAST_LIMIT = DEFAULT_FULL_COMPLEX_BOOKINGS_FAST_LIMIT;
export const DEFAULT_ANALYTICS_BOOKINGS_PAGE_SIZE = DEFAULT_FULL_COMPLEX_BOOKINGS_PAGE_SIZE;
export const DEFAULT_ANALYTICS_DIRECTORY_PAGE_SIZE = 200;
export const ANALYTICS_DIRECTORY_COHORTS_NAMESPACE = 'analytics_cohorts_directory';

const MAX_DIRECTORY_COHORT_PAGES = 250;

export type AnalyticsBookingsFetchStrategy =
  | 'shared_complex_cache'
  | 'doc_id_fast_bounded'
  | 'doc_id_cursor_paginated';

export type AnalyticsBookingsCompleteness = 'partial' | 'complete';

export interface AnalyticsCohortBookingsMetrics {
  docsRead: number;
  pagesFetched: number;
  bookingCount: number;
  fromCache: boolean;
  strategy: AnalyticsBookingsFetchStrategy;
  completeness: AnalyticsBookingsCompleteness;
  usedOverflowPagination: boolean;
  cacheSourceConsumer?: string;
}

export interface AnalyticsCohortProgressSnapshot {
  bookings: Match[];
  rawDocs: BookingRawRecord[];
  docsRead: number;
  pagesFetched: number;
  completeness: AnalyticsBookingsCompleteness;
}

export interface FetchAnalyticsCohortBookingsParams {
  complexId: string;
  complexDoc?: any;
  pageSize?: number;
  fastLimit?: number;
  forceRefresh?: boolean;
  freshnessTtlMs?: number;
  signal?: AbortSignal;
  adapter?: BookingQueryAdapter;
  onPartialProgress?: (snapshot: AnalyticsCohortProgressSnapshot) => void;
}

export interface FetchAnalyticsCohortBookingsResult {
  bookings: Match[];
  rawDocs: BookingRawRecord[];
  metrics: AnalyticsCohortBookingsMetrics;
}

export interface AnalyticsDirectoryCohortsMetrics {
  docsRead: number;
  pagesFetched: number;
  userCount: number;
  fromCache: boolean;
  completeness: AnalyticsBookingsCompleteness;
  usedOverflowPagination: boolean;
}

export interface AnalyticsDirectoryProgressSnapshot {
  directoryDocs: ComplexUserDirectoryDoc[];
  docsRead: number;
  pagesFetched: number;
  completeness: AnalyticsBookingsCompleteness;
}

export interface FetchDirectoryCohortUsersParams {
  complexId: string;
  complexDoc?: any;
  pageSize?: number;
  forceRefresh?: boolean;
  freshnessTtlMs?: number;
  signal?: AbortSignal;
  adapter?: UsersDirectoryQueryAdapter;
  bootstrapAdapter?: UsersBootstrapAdapter;
  onPartialProgress?: (snapshot: AnalyticsDirectoryProgressSnapshot) => void;
}

export interface FetchDirectoryCohortUsersResult {
  directoryDocs: ComplexUserDirectoryDoc[];
  metrics: AnalyticsDirectoryCohortsMetrics;
}

export interface RetentionCohortRow {
  monthKey: string;
  month: string;
  newUsers: number;
  m1: number | null;
  m2: number | null;
  m3: number | null;
  m4?: number | null;
  m1Count?: number | null;
  m2Count?: number | null;
  m3Count?: number | null;
  m4Count?: number | null;
}

function resolveCurrentMonthKeyInTimeZone(tz: string, now?: Date): string {
  const nowRef = now instanceof Date && Number.isFinite(now.getTime()) ? now : new Date();
  const todayYmd = extractCalendarYmdInTimeZone(nowRef, tz);
  return todayYmd ? todayYmd.slice(0, 7) : nowRef.toISOString().slice(0, 7);
}

/**
 * Cálculo determinista y timezone-aware de cohortes de retención mensual.
 * Preserva paridad 100% exacta con el cálculo histórico de `RetentionStats` y `AnalyticsView`:
 * - Soporta usuarios con `created_at` / `acquisitionDate` / `createdAt`.
 * - Soporta reservas canónicas y reservas legacy sin campo `date` (`operationalDate`, `startAt`, `start_time`, `startTime`).
 * - Evalúa `YYYY-MM` en la zona horaria canónica del complejo (`TemporalContext`).
 * - Devuelve `null` para meses futuros aún no transcurridos y `0` para retención 0% real.
 */
export function computeRetentionCohorts(
  userList: ReadonlyArray<User>,
  bookingList: ReadonlyArray<Match>,
  temporalContext?: TemporalContext,
  now: Date = new Date()
): RetentionCohortRow[] {
  const tz = resolveTemporalTimeZone(temporalContext);
  const currentMonthKey = resolveCurrentMonthKeyInTimeZone(tz, now);
  const monthNames = ['Ene', 'Feb', 'Mar', 'Abr', 'May', 'Jun', 'Jul', 'Ago', 'Sep', 'Oct', 'Nov', 'Dic'];
  const cohortsMap: Record<
    string,
    {
      monthKey: string;
      month: string;
      newUsers: number;
      activeMonths: Record<string, string[]>;
    }
  > = {};

  (userList || []).forEach((u) => {
    const rawDate = (u as any).created_at || (u as any).acquisitionDate || (u as any).createdAt;
    if (!rawDate) return;
    const ymd = extractCalendarYmdInTimeZone(rawDate, tz);
    const parts = ymd ? parseYmdParts(ymd) : null;
    if (!parts) return;
    const joinMonth = `${parts.year}-${String(parts.month).padStart(2, '0')}`;
    if (!cohortsMap[joinMonth]) {
      cohortsMap[joinMonth] = {
        monthKey: joinMonth,
        month: `${monthNames[parts.month - 1]} ${parts.year}`,
        newUsers: 0,
        activeMonths: {},
      };
    }
    cohortsMap[joinMonth].newUsers++;
    if (!cohortsMap[joinMonth].activeMonths[String(u.id)]) {
      cohortsMap[joinMonth].activeMonths[String(u.id)] = [];
    }
  });

  (bookingList || []).forEach((b: any) => {
    const uId = String(b.userId || b.host_id || '');
    if (!uId || uId === '0') return;
    const bDate = b.date || b.operationalDate || b.startAt || b.start_time || b.startTime;
    if (!bDate) return;
    const ymd = extractCalendarYmdInTimeZone(bDate, tz);
    const parts = ymd ? parseYmdParts(ymd) : null;
    if (!parts) return;
    const matchMonth = `${parts.year}-${String(parts.month).padStart(2, '0')}`;

    Object.values(cohortsMap).forEach((c) => {
      if (c.activeMonths[uId] && !c.activeMonths[uId].includes(matchMonth)) {
        c.activeMonths[uId].push(matchMonth);
      }
    });
  });

  const result: RetentionCohortRow[] = Object.values(cohortsMap).map((c) => {
    let m1Count = 0;
    let m2Count = 0;
    let m3Count = 0;
    let m4Count = 0;

    const getNextMonth = (offset: number) => addMonthsToYmd(`${c.monthKey}-01`, offset).slice(0, 7);

    const m1Key = getNextMonth(1);
    const m2Key = getNextMonth(2);
    const m3Key = getNextMonth(3);
    const m4Key = getNextMonth(4);

    Object.values(c.activeMonths).forEach((months) => {
      if (months.includes(m1Key)) m1Count++;
      if (months.includes(m2Key)) m2Count++;
      if (months.includes(m3Key)) m3Count++;
      if (months.includes(m4Key)) m4Count++;
    });

    const resolveCell = (targetMonthKey: string, count: number) => {
      if (currentMonthKey && targetMonthKey > currentMonthKey) {
        return { pct: null, count: null };
      }
      return {
        pct: c.newUsers > 0 ? Math.round((count / c.newUsers) * 100) : 0,
        count,
      };
    };

    const m1Cell = resolveCell(m1Key, m1Count);
    const m2Cell = resolveCell(m2Key, m2Count);
    const m3Cell = resolveCell(m3Key, m3Count);
    const m4Cell = resolveCell(m4Key, m4Count);

    return {
      monthKey: c.monthKey,
      month: c.month,
      newUsers: c.newUsers,
      m1: m1Cell.pct,
      m2: m2Cell.pct,
      m3: m3Cell.pct,
      m4: m4Cell.pct,
      m1Count: m1Cell.count,
      m2Count: m2Cell.count,
      m3Count: m3Cell.count,
      m4Count: m4Cell.count,
    };
  });

  return result.sort((a, b) => b.monthKey.localeCompare(a.monthKey));
}

/**
 * Calcula cohortes mensuales de retención directamente a partir de `complex_user_directory`,
 * evitando descargas completas de `/users` y `/bookings`:
 * - Contabiliza usuarios válidos pertenecientes al complejo (`registered` y `derived`, excluyendo ocultos).
 * - Usa fecha de alta canónica (`statsRegYmd` / `acquisitionDate` / `createdAtMs` / `firstPlayedYmd`).
 * - Extrae actividad mensual desde `bookingSummaries` en la zona horaria canónica del complejo.
 * - Devuelve `null` para meses futuros aún no transcurridos y `0` para retención 0% real.
 */
export function computeRetentionCohortsFromDirectory(
  directoryDocs: ReadonlyArray<ComplexUserDirectoryDoc>,
  temporalContext?: TemporalContext,
  now: Date = new Date()
): RetentionCohortRow[] {
  const tz = resolveTemporalTimeZone(temporalContext);
  const currentMonthKey = resolveCurrentMonthKeyInTimeZone(tz, now);
  const monthNames = ['Ene', 'Feb', 'Mar', 'Abr', 'May', 'Jun', 'Jul', 'Ago', 'Sep', 'Oct', 'Nov', 'Dic'];
  const cohortsMap: Record<
    string,
    {
      monthKey: string;
      month: string;
      newUsers: number;
      activeMonthsByIdentity: Map<string, Set<string>>;
    }
  > = {};

  for (const doc of directoryDocs || []) {
    if (!doc || doc.hidden || doc.membershipEligible === false) continue;

    const rawJoinDate =
      doc.statsRegYmd ||
      doc.acquisitionDate ||
      (doc.createdAtMs && doc.createdAtMs > 0 ? doc.createdAtMs : null) ||
      (doc as any).createdAt ||
      (doc as any).created_at ||
      doc.firstPlayedYmd ||
      null;
    if (!rawJoinDate) continue;

    const joinYmd = extractCalendarYmdInTimeZone(rawJoinDate, tz);
    const joinParts = joinYmd ? parseYmdParts(joinYmd) : null;
    if (!joinParts) continue;

    const joinMonth = `${joinParts.year}-${String(joinParts.month).padStart(2, '0')}`;
    if (!cohortsMap[joinMonth]) {
      cohortsMap[joinMonth] = {
        monthKey: joinMonth,
        month: `${monthNames[joinParts.month - 1]} ${joinParts.year}`,
        newUsers: 0,
        activeMonthsByIdentity: new Map(),
      };
    }

    const identityId = String(doc.identityKey || doc.id);
    if (!cohortsMap[joinMonth].activeMonthsByIdentity.has(identityId)) {
      cohortsMap[joinMonth].newUsers += 1;
      cohortsMap[joinMonth].activeMonthsByIdentity.set(identityId, new Set<string>());
    }
    const activeMonths = cohortsMap[joinMonth].activeMonthsByIdentity.get(identityId)!;

    const summaries = Object.values(doc.bookingSummaries || {});
    if (summaries.length > 0) {
      for (const s of summaries) {
        if (!s) continue;
        const summaryYmd =
          s.d && /^\d{4}-\d{2}-\d{2}$/.test(s.d)
            ? s.d
            : s.endMs
              ? extractCalendarYmdInTimeZone(s.endMs, tz)
              : null;
        if (summaryYmd) {
          activeMonths.add(summaryYmd.slice(0, 7));
        }
      }
    } else {
      if (doc.firstPlayedYmd) activeMonths.add(doc.firstPlayedYmd.slice(0, 7));
      if (doc.lastPlayedYmd) activeMonths.add(doc.lastPlayedYmd.slice(0, 7));
    }
  }

  const result: RetentionCohortRow[] = Object.values(cohortsMap).map((c) => {
    let m1Count = 0;
    let m2Count = 0;
    let m3Count = 0;
    let m4Count = 0;

    const getNextMonth = (offset: number) => addMonthsToYmd(`${c.monthKey}-01`, offset).slice(0, 7);
    const m1Key = getNextMonth(1);
    const m2Key = getNextMonth(2);
    const m3Key = getNextMonth(3);
    const m4Key = getNextMonth(4);

    for (const months of c.activeMonthsByIdentity.values()) {
      if (months.has(m1Key)) m1Count += 1;
      if (months.has(m2Key)) m2Count += 1;
      if (months.has(m3Key)) m3Count += 1;
      if (months.has(m4Key)) m4Count += 1;
    }

    const resolveCell = (targetMonthKey: string, count: number) => {
      if (currentMonthKey && targetMonthKey > currentMonthKey) {
        return { pct: null, count: null };
      }
      return {
        pct: c.newUsers > 0 ? Math.round((count / c.newUsers) * 100) : 0,
        count,
      };
    };

    const m1Cell = resolveCell(m1Key, m1Count);
    const m2Cell = resolveCell(m2Key, m2Count);
    const m3Cell = resolveCell(m3Key, m3Count);
    const m4Cell = resolveCell(m4Key, m4Count);

    return {
      monthKey: c.monthKey,
      month: c.month,
      newUsers: c.newUsers,
      m1: m1Cell.pct,
      m2: m2Cell.pct,
      m3: m3Cell.pct,
      m4: m4Cell.pct,
      m1Count: m1Cell.count,
      m2Count: m2Cell.count,
      m3Count: m3Cell.count,
      m4Count: m4Cell.count,
    };
  });

  return result.sort((a, b) => b.monthKey.localeCompare(a.monthKey));
}

function normalizeCohortDirectoryDoc(snap: any): ComplexUserDirectoryDoc | null {
  if (!snap) return null;
  const raw = typeof snap.data === 'function' ? snap.data() : snap;
  if (!raw || typeof raw !== 'object') return null;
  const id = String(snap.id || raw.id || '').trim();
  if (!id) return null;

  return {
    id,
    complexId: String(raw.complexId || '').trim(),
    identityKey: String(raw.identityKey || id),
    kind: raw.kind === 'registered' ? 'registered' : 'derived',
    clientId: raw.clientId ? String(raw.clientId) : null,
    canonicalId: raw.canonicalId ? String(raw.canonicalId) : null,
    canonicalUserId: raw.canonicalUserId ? String(raw.canonicalUserId) : null,
    personId: raw.personId ? String(raw.personId) : null,
    erpUserId: raw.erpUserId ? String(raw.erpUserId) : null,
    historicalIds: Array.isArray(raw.historicalIds) ? raw.historicalIds.map(String) : [],
    lookupKeys: Array.isArray(raw.lookupKeys) ? raw.lookupKeys.map(String) : [],
    name: String(raw.name || 'Jugador'),
    nameLower: String(raw.nameLower || ''),
    phone: String(raw.phone || ''),
    normalizedPhone: String(raw.normalizedPhone || ''),
    email: String(raw.email || ''),
    searchTerms: Array.isArray(raw.searchTerms) ? raw.searchTerms.map(String) : [],
    filterBuckets: Array.isArray(raw.filterBuckets) ? raw.filterBuckets.map(String) : [],
    category: String(raw.category || 'jugador'),
    gender: String(raw.gender || ''),
    birthDate: String(raw.birthDate || ''),
    address: String(raw.address || ''),
    city: String(raw.city || ''),
    preferredFoot: String(raw.preferredFoot || ''),
    acquisitionChannel: String(raw.acquisitionChannel || ''),
    acquisitionDate: String(raw.acquisitionDate || ''),
    createdAtMs: Number(raw.createdAtMs || 0),
    hidden: Boolean(raw.hidden),
    status: raw.status === 'inactivo' ? 'inactivo' : 'activo',
    reservasCount: Number(raw.reservasCount || 0),
    playedCount: Number(raw.playedCount || 0),
    associatedCount: Number(raw.associatedCount || 0),
    organizedCount: Number(raw.organizedCount || 0),
    lastPlayedYmd: typeof raw.lastPlayedYmd === 'string' && raw.lastPlayedYmd ? raw.lastPlayedYmd : null,
    lastPlayedAtMs: typeof raw.lastPlayedAtMs === 'number' ? raw.lastPlayedAtMs : null,
    firstPlayedYmd: typeof raw.firstPlayedYmd === 'string' && raw.firstPlayedYmd ? raw.firstPlayedYmd : null,
    firstPlayedAtMs: typeof raw.firstPlayedAtMs === 'number' ? raw.firstPlayedAtMs : null,
    sortActivityMs: Number(raw.sortActivityMs || 0),
    bookingSummaries:
      raw.bookingSummaries && typeof raw.bookingSummaries === 'object' ? raw.bookingSummaries : {},
    updatedAtMs: Number(raw.updatedAtMs || 0),
    projectionVersion: Number(raw.projectionVersion || 1),
    ...(raw.statsRegYmd !== undefined ? { statsRegYmd: raw.statsRegYmd ?? null } : {}),
    ...(typeof raw.statsRegActive === 'boolean' ? { statsRegActive: raw.statsRegActive } : {}),
    ...(typeof raw.membershipEligible === 'boolean'
      ? { membershipEligible: raw.membershipEligible }
      : {}),
    ...(typeof raw.provenanceSource === 'string' && raw.provenanceSource
      ? { provenanceSource: raw.provenanceSource }
      : {}),
  };
}

/**
 * Consulta bajo demanda y paginada por cursor sobre `complex_user_directory` para `RetentionStats`
 * y `AnalyticsView`, evitando descargas completas de `/users` y `/bookings`.
 */
export async function fetchDirectoryCohortUsers(
  params: FetchDirectoryCohortUsersParams
): Promise<FetchDirectoryCohortUsersResult> {
  const cleanComplexId = String(params?.complexId || '').trim();
  if (!cleanComplexId) {
    throw new Error('complexId requerido para calcular cohortes.');
  }
  if (params?.signal?.aborted) {
    const abortErr = new Error('Consulta de cohortes cancelada.');
    abortErr.name = 'AbortError';
    throw abortErr;
  }

  const pageSize = Math.max(
    1,
    Math.min(500, Number(params?.pageSize || DEFAULT_ANALYTICS_DIRECTORY_PAGE_SIZE))
  );
  const freshnessTtlMs = params?.freshnessTtlMs ?? DEFAULT_USERS_CACHE_TTL_MS;
  const descriptor = {
    complexId: cleanComplexId,
    collection: USERS_DIRECTORY_COLLECTION,
    namespace: ANALYTICS_DIRECTORY_COHORTS_NAMESPACE,
  };

  if (!params?.forceRefresh) {
    const existing = sharedQueryPageStore.findQuery(descriptor);
    const currentEntityEpoch = sharedEntityStore.getCollectionEpoch(
      cleanComplexId,
      USERS_DIRECTORY_COLLECTION
    );
    if (
      existing &&
      existing.completeness === 'complete' &&
      existing.epoch === currentEntityEpoch &&
      sharedQueryPageStore.isFresh(existing, { freshnessTtlMs })
    ) {
      const strictRes = sharedQueryPageStore.resolveEntriesStrict<ComplexUserDirectoryDoc>(
        existing.queryKey,
        {
          allowStale: false,
          minFidelity: 'raw',
        }
      );
      if (strictRes.isIntact) {
        readTelemetry.recordCacheHit({
          module: 'analytics',
          operation: 'fetch_analytics_cohorts_directory',
          collection: USERS_DIRECTORY_COLLECTION,
          complexId: cleanComplexId,
          queryShape: 'shared_query_page_store',
        });
        return {
          directoryDocs: strictRes.items,
          metrics: {
            docsRead: 0,
            pagesFetched: 0,
            userCount: strictRes.items.length,
            fromCache: true,
            completeness: 'complete',
            usedOverflowPagination: false,
          },
        };
      }
    }
  }

  const adapter = params?.adapter ?? defaultUsersDirectoryQueryAdapter;
  const dedupeKey = `analytics_directory::${cleanComplexId}::ep:${getUsersCacheEpoch(cleanComplexId)}::ps:${pageSize}`;

  return sharedInFlightCoordinator.run<FetchDirectoryCohortUsersResult>({
    scope: adapter,
    key: dedupeKey,
    signal: params?.signal,
    forceNew: params?.forceRefresh,
    abortMessage: 'Consulta de cohortes cancelada.',
    task: async (ctx) => {
      const startGen = getUsersCurrentSessionGen();
      const startEpoch = getUsersCacheEpoch(cleanComplexId);
      const startEntityEpoch = sharedEntityStore.getCollectionEpoch(
        cleanComplexId,
        USERS_DIRECTORY_COLLECTION
      );

      if (!params?.adapter || Boolean(params?.bootstrapAdapter)) {
        await ensureComplexUsersProjectionReady({
          complexId: cleanComplexId,
          temporalContext: params?.complexDoc,
          bootstrapAdapter: params?.bootstrapAdapter,
          signal: ctx.signal,
        });
        if (ctx.signal.aborted) {
          const abortErr = new Error('Consulta de cohortes cancelada.');
          abortErr.name = 'AbortError';
          throw abortErr;
        }
      }

      const colRef = adapter.collection(adapter.db, USERS_DIRECTORY_COLLECTION);
      const docIdField =
        typeof adapter.documentId === 'function' ? adapter.documentId() : '__name__';

      const byId = new Map<string, ComplexUserDirectoryDoc>();
      let cursor: any = null;
      let docsRead = 0;
      let pagesFetched = 0;

      do {
        if (!ctx.hasActiveWaiters() || ctx.signal.aborted) {
          const abortErr = new Error('Consulta de cohortes cancelada.');
          abortErr.name = 'AbortError';
          throw abortErr;
        }

        const constraints = [
          adapter.where('complexId', '==', cleanComplexId),
          adapter.where('hidden', '==', false),
          adapter.orderBy(docIdField, 'asc'),
          ...(cursor ? [adapter.startAfter(cursor)] : []),
          adapter.limit(pageSize + 1),
        ];

        const snap = await adapter.getDocs(adapter.query(colRef, ...constraints));
        if (ctx.signal.aborted) {
          const abortErr = new Error('Consulta de cohortes cancelada.');
          abortErr.name = 'AbortError';
          throw abortErr;
        }

        const snapDocs: any[] = Array.isArray(snap?.docs) ? snap.docs : [];
        docsRead += snapDocs.length;
        pagesFetched += 1;

        const hasMore = snapDocs.length > pageSize;
        const pageSnaps = hasMore ? snapDocs.slice(0, pageSize) : snapDocs;
        for (const s of pageSnaps) {
          const parsed = normalizeCohortDirectoryDoc(s);
          if (parsed && parsed.complexId === cleanComplexId && !parsed.hidden) {
            byId.set(parsed.id, parsed);
          }
        }

        if (hasMore && params?.onPartialProgress) {
          params.onPartialProgress({
            directoryDocs: Array.from(byId.values()),
            docsRead,
            pagesFetched,
            completeness: 'partial',
          });
        }

        if (!hasMore || pageSnaps.length === 0) {
          cursor = null;
        } else {
          const nextCursor = pageSnaps[pageSnaps.length - 1];
          if (cursor && String(nextCursor.id) === String(cursor.id)) {
            throw new Error('El cursor de paginación en cohortes no avanzó.');
          }
          cursor = nextCursor;
        }
      } while (cursor && pagesFetched < MAX_DIRECTORY_COHORT_PAGES);

      const directoryDocs = Array.from(byId.values());
      if (
        !cursor &&
        isSessionGenerationCurrent(startGen) &&
        getUsersCacheEpoch(cleanComplexId) === startEpoch
      ) {
        sharedQueryPageStore.setCompleteResult({
          descriptor,
          docs: directoryDocs,
          completeness: 'complete',
          coverage: { kind: 'full_collection' },
          provenance: 'full_collection_query',
          fidelity: 'raw',
          representation: 'directory_projection',
          updatedAtMs: Date.now(),
          expectedEpoch: startEntityEpoch,
        });
      }

      const completeness: AnalyticsBookingsCompleteness = cursor ? 'partial' : 'complete';

      return {
        directoryDocs,
        metrics: {
          docsRead,
          pagesFetched,
          userCount: directoryDocs.length,
          fromCache: false,
          completeness,
          usedOverflowPagination: pagesFetched > 1,
        },
      };
    },
  });
}

/**
 * Consulta acotada, bajo demanda y paginada por cursor de reservas del complejo para
 * `RetentionStats` y `AnalyticsView`.
 * Delega la paginación `(complexId ASC, documentId() ASC)`, caché compartida `FULL_COMPLEX`
 * y deduplicación en vuelo al motor transversal `fetchFullComplexBookings`.
 */
export async function fetchAnalyticsCohortBookings(
  params: FetchAnalyticsCohortBookingsParams
): Promise<FetchAnalyticsCohortBookingsResult> {
  const result = await fetchFullComplexBookings({
    complexId: params?.complexId,
    complexDoc: params?.complexDoc,
    consumer: 'analytics',
    operation: 'fetch_analytics_bookings',
    pageSize: params?.pageSize,
    fastLimit: params?.fastLimit,
    forceRefresh: params?.forceRefresh,
    freshnessTtlMs: params?.freshnessTtlMs,
    signal: params?.signal,
    adapter: params?.adapter,
    onPartialProgress: params?.onPartialProgress,
  });

  return {
    bookings: result.bookings,
    rawDocs: result.rawDocs,
    metrics: {
      docsRead: result.docsRead,
      pagesFetched: result.pagesFetched,
      bookingCount: result.bookings.length,
      fromCache: result.fromCache,
      strategy: result.strategy,
      completeness: 'complete',
      usedOverflowPagination: result.usedOverflowPagination,
      ...(result.cacheSourceConsumer ? { cacheSourceConsumer: result.cacheSourceConsumer } : {}),
    },
  };
}
