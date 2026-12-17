import {
  readTelemetry,
  sharedEntityStore,
  sharedInFlightCoordinator,
  sharedQueryPageStore,
} from '../shared/data';
import { buildLookupKeys } from '../modules/users/domain/identityResolver';
import type { Match, User } from '../types';
import {
  BOOKINGS_COLLECTION_NAME,
  BOOKING_QUERY_NAMESPACES,
  BookingQueryError,
  DEFAULT_BOOKING_CACHE_TTL_MS,
  DEFAULT_FULL_COMPLEX_BOOKINGS_FAST_LIMIT,
  DEFAULT_FULL_COMPLEX_BOOKINGS_PAGE_SIZE,
  assertValidComplexId,
  defaultBookingQueryAdapter,
  fetchBookingsByIds,
  fetchFullComplexBookings,
  formatBookingToMatch,
  getCachedFullComplexBookings,
  getComplexCacheEpoch,
  toBookingQueryError,
  type BookingPageCursor,
  type BookingQueryAdapter,
  type BookingRawRecord,
} from './bookings';
import { buildPhoneQueryVariants } from './clients';
import { normalizePhoneNumber } from './crmActivityIndex';
import { getCachedComplejoDocSnapshot } from './catalogs/catalogCache';
import { resolveComplexPhoneCountryCode } from '../shared/phone';

export const DEFAULT_USER_DETAIL_BOOKINGS_FAST_LIMIT = DEFAULT_FULL_COMPLEX_BOOKINGS_FAST_LIMIT;
export const DEFAULT_USER_DETAIL_BOOKINGS_PAGE_SIZE = DEFAULT_FULL_COMPLEX_BOOKINGS_PAGE_SIZE;

const USERS_DIRECTORY_COLLECTION = 'complex_user_directory';
const MAX_USER_DETAIL_FIELD_PAGES = 25;
const MAX_DIRECTORY_LOOKUP_CHUNKS = 3;

export type UserDetailBookingsFetchStrategy =
  | 'user_detail_cache'
  | 'player_bounded_queries'
  | 'doc_id_fast_bounded'
  | 'doc_id_cursor_paginated';

export interface UserDetailBookingsQueryMetrics {
  docsRead: number;
  pagesFetched: number;
  bookingCount: number;
  fromCache: boolean;
  strategy: UserDetailBookingsFetchStrategy;
  usedOverflowPagination: boolean;
}

export interface PlayerBookingIdentityInput {
  id?: string | number | null;
  userId?: string | number | null;
  clientId?: string | number | null;
  canonicalId?: string | null;
  canonicalUserId?: string | null;
  personId?: string | null;
  erpUserId?: string | null;
  historicalId?: string | number | null;
  historicalIds?: ReadonlyArray<string | number>;
  phone?: string | null;
  normalizedPhone?: string | null;
  identityKey?: string | null;
  bookingSummaries?: Record<string, any> | null;
}

export interface FetchUserDetailBookingsParams {
  complexId: string;
  complexDoc?: any;
  player?: User | PlayerBookingIdentityInput | null;
  users?: User[];
  pageSize?: number;
  fastLimit?: number;
  forceRefresh?: boolean;
  freshnessTtlMs?: number;
  signal?: AbortSignal;
  adapter?: BookingQueryAdapter;
  directoryAdapter?: BookingQueryAdapter;
}

export interface FetchUserDetailBookingsResult {
  bookings: Match[];
  rawDocs: BookingRawRecord[];
  metrics: UserDetailBookingsQueryMetrics;
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw Object.assign(new Error('Consulta de reservas del jugador cancelada.'), {
      name: 'AbortError',
    });
  }
}

function isSyntheticOrEmptyId(val: unknown): boolean {
  if (val === undefined || val === null) return true;
  const s = String(val).trim();
  return !s || s === '0' || s.startsWith('derived_');
}

export function extractPlayerBookingQueryKeys(
  player: PlayerBookingIdentityInput | User | null | undefined,
  options?: { countryCode?: string | null; complexDoc?: unknown }
): {
  candidateIds: string[];
  candidatePhoneVariants: string[];
  normalizedPhone: string;
  lookupKeys: string[];
  inlineSummaryBookingIds: string[];
  scopeKey: string;
} {
  if (!player) {
    return {
      candidateIds: [],
      candidatePhoneVariants: [],
      normalizedPhone: '',
      lookupKeys: [],
      inlineSummaryBookingIds: [],
      scopeKey: 'empty',
    };
  }

  const resolvedCountryCode =
    resolveComplexPhoneCountryCode(options?.countryCode ?? options?.complexDoc) ?? null;

  const idSet = new Set<string>();
  const rawIds = [
    player.id,
    (player as any).userId,
    (player as any).clientId,
    player.canonicalId,
    (player as any).canonicalUserId,
    (player as any).personId,
    (player as any).erpUserId,
    player.historicalId,
    ...(Array.isArray(player.historicalIds) ? player.historicalIds : []),
  ];
  for (const rId of rawIds) {
    if (isSyntheticOrEmptyId(rId)) continue;
    idSet.add(String(rId).trim());
  }

  const phoneVariantSet = new Set<string>();
  const rawPhones = [
    player.phone,
    (player as any).normalizedPhone,
  ].filter((p): p is string => typeof p === 'string' && p.trim().length > 0);
  let normalizedPhone = '';
  for (const rawP of rawPhones) {
    const info = buildPhoneQueryVariants(rawP, { countryCode: resolvedCountryCode });
    if (!normalizedPhone && info.normalized) {
      normalizedPhone = info.normalized;
    }
    for (const v of info.variants) {
      phoneVariantSet.add(v);
    }
    const isArgentinePhone = info.countryCode === 'AR' || (!info.countryCode && resolvedCountryCode === 'AR');
    if (
      isArgentinePhone &&
      info.normalized &&
      info.normalized.length === 10 &&
      !info.normalized.startsWith('0')
    ) {
      phoneVariantSet.add(`0${info.normalized}`);
    }
  }
  if (!normalizedPhone && typeof player.phone === 'string') {
    normalizedPhone = normalizePhoneNumber(player.phone, { countryCode: resolvedCountryCode });
  }

  const candidateIds = Array.from(idSet).sort();
  const candidatePhoneVariants = Array.from(phoneVariantSet).slice(0, 8);
  const playerRecord = player as PlayerBookingIdentityInput & Record<string, any>;
  const inlineSummaryBookingIds =
    playerRecord.bookingSummaries && typeof playerRecord.bookingSummaries === 'object'
      ? Object.keys(playerRecord.bookingSummaries).map((k) => String(k).trim()).filter(Boolean)
      : [];

  const mergedHistoricalIds = Array.isArray(player.historicalIds)
    ? player.historicalIds.map(String)
    : player.historicalId !== undefined && player.historicalId !== null
      ? [String(player.historicalId)]
      : [];

  const lookupKeys = buildLookupKeys({
    clientId:
      playerRecord.clientId !== undefined && playerRecord.clientId !== null
        ? String(playerRecord.clientId)
        : !isSyntheticOrEmptyId(player.id)
          ? String(player.id)
          : null,
    canonicalId: player.canonicalId ?? null,
    canonicalUserId: playerRecord.canonicalUserId ?? null,
    personId: playerRecord.personId ?? null,
    erpUserId: playerRecord.erpUserId ?? null,
    historicalIds: mergedHistoricalIds,
    normalizedPhone,
  });

  const scopeKey = [
    `id:${String(playerRecord.identityKey || player.id || '').trim()}`,
    `ids:${candidateIds.join(',')}`,
    `normPhone:${normalizedPhone}`,
    `phones:${candidatePhoneVariants.join(',')}`,
  ].join('|');

  return {
    candidateIds,
    candidatePhoneVariants,
    normalizedPhone,
    lookupKeys,
    inlineSummaryBookingIds,
    scopeKey,
  };
}

function recordMatchesPlayerBookingKeys(
  raw: Record<string, any>,
  keys: ReturnType<typeof extractPlayerBookingQueryKeys>,
  countryCode?: string | null
): boolean {
  const idSet = new Set(keys.candidateIds);
  const recIds = [
    raw.userId,
    raw.host_id,
    raw.canonicalId,
    raw.canonicalUserId,
    raw.personId,
    raw.erpUserId,
    raw.historicalId,
    ...(Array.isArray(raw.historicalIds) ? raw.historicalIds : []),
  ]
    .filter((v) => v !== undefined && v !== null)
    .map((v) => String(v).trim());
  if (recIds.some((id) => idSet.has(id))) return true;

  const variantSet = new Set(keys.candidatePhoneVariants);
  for (const rawP of [raw.userPhone, raw.clientPhone, raw.host_phone]) {
    const trimmed = typeof rawP === 'string' ? rawP.trim() : '';
    if (!trimmed) continue;
    if (variantSet.has(trimmed)) return true;
    const norm = normalizePhoneNumber(trimmed, { countryCode });
    if (norm && keys.normalizedPhone && norm === keys.normalizedPhone) return true;
  }

  if (Array.isArray(raw.players)) {
    for (const p of raw.players) {
      if (!p) continue;
      if (typeof p === 'string') {
        const cleanStr = p.trim();
        if (!cleanStr) continue;
        if (idSet.has(cleanStr) || variantSet.has(cleanStr)) return true;
        const pNorm = normalizePhoneNumber(cleanStr, { countryCode });
        if (pNorm && keys.normalizedPhone && pNorm === keys.normalizedPhone) return true;
        continue;
      }
      if (typeof p !== 'object') continue;
      const pIds = [
        p.id,
        p.userId,
        p.canonicalId,
        p.canonicalUserId,
        p.personId,
        p.erpUserId,
        p.clientId,
      ]
        .filter((v) => v !== undefined && v !== null)
        .map((v) => String(v).trim())
        .filter(Boolean);
      if (pIds.some((id) => idSet.has(id))) return true;
      for (const rawPlayerPhone of [p.phone, p.userPhone, p.clientPhone, p.normalizedPhone]) {
        const trimmedPhone = typeof rawPlayerPhone === 'string' ? rawPlayerPhone.trim() : '';
        if (!trimmedPhone) continue;
        if (variantSet.has(trimmedPhone)) return true;
        const pPhone = normalizePhoneNumber(trimmedPhone, { countryCode });
        if (pPhone && keys.normalizedPhone && pPhone === keys.normalizedPhone) return true;
      }
    }
  }

  return false;
}

function collectScopedBookingDocs(
  docs: ReadonlyArray<{ id: string; data: () => Record<string, any> | undefined }>,
  complexId: string,
  targetMap: Map<string, BookingRawRecord>
): number {
  let count = 0;
  for (const d of docs) {
    count += 1;
    const docId = String(d?.id || '').trim();
    if (!docId || targetMap.has(docId)) continue;
    const raw = typeof d.data === 'function' ? d.data() : undefined;
    if (!raw || typeof raw !== 'object') continue;
    if (String(raw.complexId ?? '').trim() !== complexId) continue;
    targetMap.set(docId, { id: docId, ...raw });
  }
  return count;
}

function buildUserDetailBookingsDescriptor(complexId: string, scopeKey: string) {
  return {
    complexId,
    collection: BOOKINGS_COLLECTION_NAME,
    namespace: BOOKING_QUERY_NAMESPACES.USER_DETAIL,
    filters: { scopeKey },
  };
}

/**
 * Consulta acotada y bajo demanda de las reservas de un jugador para `UserDetailModal`:
 * - Cuando `params.player` está presente, NUNCA ejecuta `fetchFullComplexBookings`:
 *   1) Verifica caché `FULL_COMPLEX` o `USER_DETAIL` en `sharedQueryPageStore` (0 lecturas).
 *   2) Ejecuta consultas acotadas de igualdad por identificadores (`userId`, `host_id`, `canonicalId`,
 *      `canonicalUserId`, `historicalId`) y variantes de teléfono (`userPhone`, `clientPhone`, `host_phone`).
 *   3) Completa reservas donde participó como invitado usando `bookingSummaries` del directorio
 *      (en memoria o mediante 1 consulta puntual por `lookupKeys`) + `fetchBookingsByIds`.
 * - Si se invoca sin `params.player` (compatibilidad con llamadas heredadas), delega en `fetchFullComplexBookings`.
 */
export async function fetchUserDetailBookings(
  params: FetchUserDetailBookingsParams
): Promise<FetchUserDetailBookingsResult> {
  if (!params?.player) {
    const result = await fetchFullComplexBookings({
      complexId: params?.complexId,
      complexDoc: params?.complexDoc,
      consumer: 'user_detail',
      operation: 'fetch_user_detail_bookings',
      pageSize: params?.pageSize,
      fastLimit: params?.fastLimit,
      forceRefresh: params?.forceRefresh,
      freshnessTtlMs: params?.freshnessTtlMs,
      signal: params?.signal,
      adapter: params?.adapter,
    });

    if (result.fromCache) {
      readTelemetry.recordCacheHit({
        module: 'crm',
        collection: BOOKINGS_COLLECTION_NAME,
        operation: 'fetch_user_detail_bookings',
        complexId: String(params?.complexId || '').trim(),
        docsReturned: result.rawDocs.length,
      });
    }

    return {
      bookings: result.bookings,
      rawDocs: result.rawDocs,
      metrics: {
        docsRead: result.docsRead,
        pagesFetched: result.pagesFetched,
        bookingCount: result.bookings.length,
        fromCache: result.fromCache,
        strategy:
          result.strategy === 'shared_complex_cache' ? 'user_detail_cache' : result.strategy,
        usedOverflowPagination: result.usedOverflowPagination,
      },
    };
  }

  const cleanComplexId = assertValidComplexId(params.complexId, 'fetch_user_detail_bookings');
  throwIfAborted(params.signal);

  const ttlMs = params.freshnessTtlMs ?? DEFAULT_BOOKING_CACHE_TTL_MS;
  const resolvedComplexDoc =
    params.complexDoc ?? getCachedComplejoDocSnapshot(cleanComplexId)?.data;
  const resolvedCountryCode = resolveComplexPhoneCountryCode(resolvedComplexDoc);
  const keys = extractPlayerBookingQueryKeys(params.player, {
    countryCode: resolvedCountryCode,
    complexDoc: resolvedComplexDoc,
  });
  const firstPageLimit = Math.max(
    20,
    Math.min(500, Number(params.fastLimit ?? DEFAULT_USER_DETAIL_BOOKINGS_FAST_LIMIT))
  );
  const overflowPageSize = Math.max(
    10,
    Math.min(500, Number(params.pageSize ?? DEFAULT_USER_DETAIL_BOOKINGS_PAGE_SIZE))
  );

  if (
    keys.candidateIds.length === 0 &&
    keys.candidatePhoneVariants.length === 0 &&
    keys.inlineSummaryBookingIds.length === 0 &&
    keys.lookupKeys.length === 0
  ) {
    return {
      bookings: [],
      rawDocs: [],
      metrics: {
        docsRead: 0,
        pagesFetched: 0,
        bookingCount: 0,
        fromCache: true,
        strategy: 'user_detail_cache',
        usedOverflowPagination: false,
      },
    };
  }

  if (!params.forceRefresh) {
    const cachedFull = getCachedFullComplexBookings(cleanComplexId, {
      freshnessTtlMs: ttlMs,
    });
    if (cachedFull.hit) {
      const summarySet = new Set(keys.inlineSummaryBookingIds);
      const filteredRaw = cachedFull.rawDocs.filter(
        (raw) =>
          summarySet.has(String(raw.id)) ||
          recordMatchesPlayerBookingKeys(raw, keys, resolvedCountryCode)
      );
      readTelemetry.recordCacheHit({
        module: 'crm',
        collection: BOOKINGS_COLLECTION_NAME,
        operation: 'fetch_user_detail_bookings',
        complexId: cleanComplexId,
        docsReturned: filteredRaw.length,
      });
      const bookings = filteredRaw.map((raw) =>
        formatBookingToMatch(raw, params.users, params.complexDoc)
      );
      return {
        bookings,
        rawDocs: filteredRaw,
        metrics: {
          docsRead: 0,
          pagesFetched: 0,
          bookingCount: bookings.length,
          fromCache: true,
          strategy: 'user_detail_cache',
          usedOverflowPagination: false,
        },
      };
    }

    const descriptor = buildUserDetailBookingsDescriptor(cleanComplexId, keys.scopeKey);
    const cachedPlayerEntry = sharedQueryPageStore.findQuery(descriptor);
    if (
      cachedPlayerEntry &&
      cachedPlayerEntry.completeness === 'complete' &&
      sharedQueryPageStore.isFresh(cachedPlayerEntry, { freshnessTtlMs: ttlMs })
    ) {
      const strict = sharedQueryPageStore.resolveEntriesStrict<BookingRawRecord>(
        cachedPlayerEntry.queryKey,
        { allowStale: false, minFidelity: 'raw' }
      );
      if (strict.isIntact) {
        readTelemetry.recordCacheHit({
          module: 'crm',
          collection: BOOKINGS_COLLECTION_NAME,
          operation: 'fetch_user_detail_bookings',
          complexId: cleanComplexId,
          docsReturned: strict.items.length,
        });
        const bookings = strict.items.map((raw) =>
          formatBookingToMatch(raw, params.users, params.complexDoc)
        );
        return {
          bookings,
          rawDocs: strict.items,
          metrics: {
            docsRead: 0,
            pagesFetched: 0,
            bookingCount: bookings.length,
            fromCache: true,
            strategy: 'user_detail_cache',
            usedOverflowPagination: false,
          },
        };
      }
    }
  }

  const adapter = params.adapter ?? defaultBookingQueryAdapter;
  const dirAdapter = params.directoryAdapter ?? adapter;
  const descriptor = buildUserDetailBookingsDescriptor(cleanComplexId, keys.scopeKey);
  const dedupeKey = `user_detail_bounded::${cleanComplexId}::${keys.scopeKey}`;

  try {
    const payload = await sharedInFlightCoordinator.run<{
      rawDocs: BookingRawRecord[];
      docsRead: number;
      queriesExecuted: number;
      usedOverflowPagination: boolean;
    }>({
      scope: adapter,
      key: dedupeKey,
      signal: params.signal,
      forceNew: params.forceRefresh,
      abortMessage: 'Consulta de reservas del jugador cancelada.',
      task: async (ctx) => {
        const requestStartedAtMs = Date.now();
        const startEpoch = getComplexCacheEpoch(cleanComplexId);
        const startEntityEpoch = sharedEntityStore.getCollectionEpoch(
          cleanComplexId,
          BOOKINGS_COLLECTION_NAME
        );

        const rawById = new Map<string, BookingRawRecord>();
        let docsRead = 0;
        let queriesExecuted = 0;
        let usedOverflowPagination = false;
        let hitPageCap = false;

        const bookingsCol = adapter.collection(adapter.db, BOOKINGS_COLLECTION_NAME);
        const docIdField = (
          typeof adapter.documentId === 'function' ? adapter.documentId() : '__name__'
        ) as any;

        const paginateFieldQuery = async (fieldName: string, fieldValue: string) => {
          let cursor: BookingPageCursor | null = null;
          let pages = 0;

          while (pages < MAX_USER_DETAIL_FIELD_PAGES) {
            if (!ctx.hasActiveWaiters() || ctx.signal.aborted) {
              throw Object.assign(new Error('Consulta de reservas del jugador cancelada.'), {
                name: 'AbortError',
              });
            }

            pages += 1;
            const currentLimit = pages === 1 ? firstPageLimit : overflowPageSize;
            const orderedQuery = adapter.query(
              bookingsCol,
              adapter.where('complexId', '==', cleanComplexId),
              adapter.where(fieldName, '==', fieldValue),
              adapter.orderBy(docIdField, 'asc'),
              ...(cursor ? [adapter.startAfter(cursor)] : []),
              adapter.limit(currentLimit + 1)
            );

            let snap: any;
            try {
              snap = await adapter.getDocs(orderedQuery);
              queriesExecuted += 1;
            } catch (orderedErr: any) {
              if (orderedErr?.name === 'AbortError') throw orderedErr;
              const errCode = String(orderedErr?.code || '').toLowerCase();
              if (errCode === 'permission-denied' || errCode === 'unauthenticated') {
                throw orderedErr;
              }
              if (pages === 1) {
                const fallbackQuery = adapter.query(
                  bookingsCol,
                  adapter.where('complexId', '==', cleanComplexId),
                  adapter.where(fieldName, '==', fieldValue),
                  adapter.limit(currentLimit)
                );
                snap = await adapter.getDocs(fallbackQuery);
                queriesExecuted += 1;
                const fbDocs = Array.isArray(snap?.docs) ? snap.docs : [];
                docsRead += collectScopedBookingDocs(fbDocs, cleanComplexId, rawById);
                break;
              }
              throw orderedErr;
            }

            const snapDocs: any[] = Array.isArray(snap?.docs) ? snap.docs : [];
            const hasMore = snapDocs.length > currentLimit;
            const pageSnaps = hasMore ? snapDocs.slice(0, currentLimit) : snapDocs;
            docsRead += snapDocs.length;
            collectScopedBookingDocs(pageSnaps, cleanComplexId, rawById);

            if (pages > 1) {
              usedOverflowPagination = true;
            }

            if (!hasMore || pageSnaps.length === 0) {
              cursor = null;
              break;
            }

            if (pages >= MAX_USER_DETAIL_FIELD_PAGES) {
              hitPageCap = true;
              break;
            }

            const nextCursor = pageSnaps[pageSnaps.length - 1] as BookingPageCursor;
            if (cursor && String(nextCursor.id) === String(cursor.id)) {
              throw new BookingQueryError(
                `El cursor de paginación (${fieldName}) no avanzó al consultar reservas del jugador.`,
                {
                  code: 'failed-precondition',
                  operation: 'fetch_user_detail_bookings',
                  complexId: cleanComplexId,
                }
              );
            }
            cursor = nextCursor;
          }
        };

        const fieldQueryTasks: Array<Promise<void>> = [];
        for (const uid of keys.candidateIds) {
          fieldQueryTasks.push(
            paginateFieldQuery('userId', uid),
            paginateFieldQuery('host_id', uid),
            paginateFieldQuery('canonicalId', uid),
            paginateFieldQuery('canonicalUserId', uid),
            paginateFieldQuery('historicalId', uid)
          );
        }

        for (const phone of keys.candidatePhoneVariants) {
          fieldQueryTasks.push(
            paginateFieldQuery('userPhone', phone),
            paginateFieldQuery('clientPhone', phone),
            paginateFieldQuery('host_phone', phone)
          );
        }

        const summaryBookingIdSet = new Set<string>(keys.inlineSummaryBookingIds);
        if (summaryBookingIdSet.size === 0) {
          const cachedDirDocs = sharedEntityStore.listEntities<Record<string, any>>(
            cleanComplexId,
            USERS_DIRECTORY_COLLECTION,
            (dir) => {
              if (!dir || dir.hidden) return false;
              const dirLookupKeys = Array.isArray(dir.lookupKeys)
                ? dir.lookupKeys.map(String)
                : [];
              if (keys.lookupKeys.some((k) => dirLookupKeys.includes(k))) return true;
              const dirIds = [dir.id, dir.clientId, dir.identityKey, dir.canonicalId]
                .filter(Boolean)
                .map(String);
              if (keys.candidateIds.some((id) => dirIds.includes(id))) return true;
              if (keys.normalizedPhone && dir.normalizedPhone === keys.normalizedPhone) return true;
              return false;
            },
            { allowStale: false, touchAccess: false }
          );
          for (const d of cachedDirDocs) {
            if (d.bookingSummaries && typeof d.bookingSummaries === 'object') {
              for (const bId of Object.keys(d.bookingSummaries)) {
                if (bId) summaryBookingIdSet.add(String(bId).trim());
              }
            }
          }
        }

        const shouldLookupDirSummaries =
          summaryBookingIdSet.size === 0 && keys.lookupKeys.length > 0;

        const dirSummaryPromise: Promise<string[]> = shouldLookupDirSummaries
          ? (async () => {
              try {
                const dirCol = dirAdapter.collection(dirAdapter.db, USERS_DIRECTORY_COLLECTION);
                const lookupChunks: string[][] = [];
                for (let i = 0; i < keys.lookupKeys.length; i += 10) {
                  lookupChunks.push(keys.lookupKeys.slice(i, i + 10));
                  if (lookupChunks.length >= MAX_DIRECTORY_LOOKUP_CHUNKS) break;
                }
                const foundIds = new Set<string>();
                for (const chunk of lookupChunks) {
                  if (!ctx.hasActiveWaiters() || ctx.signal.aborted) break;
                  const dirQ = dirAdapter.query(
                    dirCol,
                    dirAdapter.where('complexId', '==', cleanComplexId),
                    dirAdapter.where('lookupKeys', 'array-contains-any', chunk),
                    dirAdapter.limit(15)
                  );
                  const dirSnap = await dirAdapter.getDocs(dirQ);
                  queriesExecuted += 1;
                  docsRead += dirSnap.docs.length;
                  for (const d of dirSnap.docs) {
                    const data = typeof d.data === 'function' ? d.data() : undefined;
                    if (!data || String(data.complexId ?? '').trim() !== cleanComplexId) continue;
                    if (data.bookingSummaries && typeof data.bookingSummaries === 'object') {
                      for (const bId of Object.keys(data.bookingSummaries)) {
                        if (bId) foundIds.add(String(bId).trim());
                      }
                    }
                  }
                }
                return Array.from(foundIds);
              } catch {
                return [];
              }
            })()
          : Promise.resolve([]);

        const [, fetchedSummaryIds] = await Promise.all([
          Promise.all(fieldQueryTasks),
          dirSummaryPromise,
        ]);

        for (const bId of fetchedSummaryIds) {
          summaryBookingIdSet.add(bId);
        }

        const missingSummaryIds = Array.from(summaryBookingIdSet).filter((bId) => !rawById.has(bId));
        if (missingSummaryIds.length > 0) {
          const extraRes = await fetchBookingsByIds(cleanComplexId, missingSummaryIds, {
            adapter,
            freshnessTtlMs: ttlMs,
            forceRefresh: params.forceRefresh,
            signal: params.signal,
          });
          docsRead += extraRes.docsRead;
          queriesExecuted += extraRes.queriesExecuted;
          for (const rec of extraRes.rawDocs) {
            if (rec?.id && !rawById.has(rec.id)) {
              rawById.set(rec.id, rec);
            }
          }
        }

        const rawDocs = Array.from(rawById.values());
        if (!hitPageCap && getComplexCacheEpoch(cleanComplexId) === startEpoch) {
          sharedQueryPageStore.setCompleteResult({
            descriptor,
            docs: rawDocs,
            completeness: 'complete',
            coverage: { kind: 'point' },
            provenance: 'point_lookup',
            fidelity: 'raw',
            representation: 'firestore_raw',
            updatedAtMs: requestStartedAtMs,
            expectedEpoch: startEntityEpoch,
          });
        }

        return {
          rawDocs,
          docsRead,
          queriesExecuted,
          usedOverflowPagination,
        };
      },
    });

    throwIfAborted(params.signal);

    const bookings = payload.rawDocs.map((raw) =>
      formatBookingToMatch(raw, params.users, params.complexDoc)
    );

    return {
      bookings,
      rawDocs: payload.rawDocs,
      metrics: {
        docsRead: payload.docsRead,
        pagesFetched: payload.queriesExecuted,
        bookingCount: bookings.length,
        fromCache: false,
        strategy: 'player_bounded_queries',
        usedOverflowPagination: payload.usedOverflowPagination,
      },
    };
  } catch (err: any) {
    if (err?.name === 'AbortError') throw err;
    throw toBookingQueryError(err, {
      operation: 'fetch_user_detail_bookings',
      complexId: cleanComplexId,
    });
  }
}
