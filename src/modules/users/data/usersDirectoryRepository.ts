import {
  collection,
  doc,
  documentId,
  getDoc,
  getDocs,
  limit,
  orderBy,
  query,
  startAfter,
  where,
} from 'firebase/firestore';
import { db, handleFirestoreError, OperationType } from '../../../lib/firebase';
import { normalizePhoneNumber } from '../../../lib/crmActivityIndex';
import {
  isSessionGenerationCurrent,
  sharedEntityStore,
  sharedInFlightCoordinator,
  sharedQueryPageStore,
  type QueryIdentityDescriptor,
} from '../../../shared/data';
import {
  DEFAULT_COMPLEX_TIMEZONE,
  getTodayYmdInTimeZone,
  resolveTemporalTimeZone,
  type TemporalContext,
} from '../../../shared/temporal';
import {
  resolveSearchQueryToken,
  buildLookupKeys,
} from '../domain/identityResolver';
import {
  hydrateDirectoryDocDynamicFields,
  matchesDirectoryItemFilters,
  selectPrimaryFilterBucketToken,
} from '../domain/userDirectoryMetrics';
import { resolveDaysInactiveLastPlayedRange } from '../domain/userPeriods';
import {
  DEFAULT_USERS_PAGE_SIZE,
  USERS_DIRECTORY_COLLECTION,
  type ComplexUserDirectoryDoc,
  type UserDirectoryListItem,
  type UsersCountFilter,
  type UsersDaysInactiveFilter,
  type UsersDirectoryPageCursor,
  type UsersDirectoryPageResult,
  type UsersDirectoryQueryAdapter,
} from '../types/users.types';
import {
  DEFAULT_USERS_CACHE_TTL_MS,
  USERS_MODULE_NAMESPACE,
  getUsersCacheEpoch,
  getUsersCurrentSessionGen,
} from './usersSharedCache';

import {
  ensureComplexUsersProjectionReady,
  getMemoryFallbackDirectoryDocs,
  isComplexInMemoryFallbackMode,
  isUsersMissingIndexError,
  isUsersPermissionDeniedError,
  type UsersBootstrapAdapter,
} from './usersBootstrap';

const MAX_SCAN_PAGES_PER_FETCH = 15;

export const defaultUsersDirectoryQueryAdapter: UsersDirectoryQueryAdapter = {
  db,
  collection,
  doc,
  query,
  where,
  orderBy,
  limit,
  startAfter,
  documentId,
  getDoc(docRef) {
    return getDoc(docRef);
  },
  getDocs(q) {
    return getDocs(q);
  },
};

function sortDirectoryDocs(
  docs: ComplexUserDirectoryDoc[],
  diasFilter: UsersDaysInactiveFilter
): ComplexUserDirectoryDoc[] {
  const sortByLastPlayed = diasFilter !== 'total';
  return [...docs].sort((a, b) => {
    if (sortByLastPlayed) {
      const ay = a.lastPlayedYmd || '';
      const by = b.lastPlayedYmd || '';
      if (ay !== by) return by.localeCompare(ay);
    } else {
      const diff = Number(b.sortActivityMs || 0) - Number(a.sortActivityMs || 0);
      if (diff !== 0) return diff;
    }
    return a.id.localeCompare(b.id);
  });
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    const err = new Error('Consulta paginada de Usuarios cancelada.');
    err.name = 'AbortError';
    throw err;
  }
}

function buildDirectoryQueryDescriptor(params: {
  complexId: string;
  search: string;
  reservasFilter: UsersCountFilter;
  juegosFilter: UsersCountFilter;
  diasFilter: UsersDaysInactiveFilter;
  todayYmd: string;
  pageSize: number;
}): QueryIdentityDescriptor {
  return {
    complexId: params.complexId,
    collection: USERS_DIRECTORY_COLLECTION,
    namespace: USERS_MODULE_NAMESPACE,
    filters: {
      search: params.search.trim().toLowerCase(),
      reservasFilter: params.reservasFilter,
      juegosFilter: params.juegosFilter,
      diasFilter: params.diasFilter,
      todayYmd: params.diasFilter === 'total' ? 'any' : params.todayYmd,
    },
    sort: [
      {
        field: params.diasFilter === 'total' ? 'sortActivityMs' : 'lastPlayedYmd',
        direction: 'desc',
      },
      { field: '__name__', direction: 'asc' },
    ],
    pageSize: params.pageSize,
  };
}

function normalizeDirectorySnapshotDoc(snap: any): ComplexUserDirectoryDoc | null {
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
    acquisitionChannel: String(raw.acquisitionChannel || 'Jogo'),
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
      raw.bookingSummaries && typeof raw.bookingSummaries === 'object'
        ? raw.bookingSummaries
        : {},
    updatedAtMs: Number(raw.updatedAtMs || 0),
    projectionVersion: Number(raw.projectionVersion || 1),
  };
}

export async function fetchUsersDirectoryPage(params: {
  complexId: string;
  search?: string;
  reservasFilter?: UsersCountFilter;
  juegosFilter?: UsersCountFilter;
  diasFilter?: UsersDaysInactiveFilter;
  pageSize?: number;
  cursor?: UsersDirectoryPageCursor | null;
  now?: Date;
  temporalContext?: TemporalContext;
  forceRefresh?: boolean;
  freshnessTtlMs?: number;
  signal?: AbortSignal;
  adapter?: UsersDirectoryQueryAdapter;
  bootstrapAdapter?: UsersBootstrapAdapter;
}): Promise<UsersDirectoryPageResult> {
  const cleanComplexId = String(params.complexId || '').trim();
  if (!cleanComplexId) {
    throw new Error('complexId requerido para paginar Usuarios.');
  }
  throwIfAborted(params.signal);

  const adapter = params.adapter ?? defaultUsersDirectoryQueryAdapter;
  const search = String(params.search || '');
  const reservasFilter: UsersCountFilter = params.reservasFilter ?? 'total';
  const juegosFilter: UsersCountFilter = params.juegosFilter ?? 'total';
  const diasFilter: UsersDaysInactiveFilter = params.diasFilter ?? 'total';
  const pageSize = Math.max(1, Math.min(50, Number(params.pageSize || DEFAULT_USERS_PAGE_SIZE)));

  const now = params.now ?? new Date();
  const context = params.temporalContext ?? DEFAULT_COMPLEX_TIMEZONE;
  const timeZone = resolveTemporalTimeZone(context);
  const todayYmd = getTodayYmdInTimeZone(timeZone, now.getTime());

  const descriptor = buildDirectoryQueryDescriptor({
    complexId: cleanComplexId,
    search,
    reservasFilter,
    juegosFilter,
    diasFilter,
    todayYmd,
    pageSize,
  });
  const querySignature = sharedQueryPageStore.buildKey(descriptor);

  const validCursor =
    params.cursor &&
    params.cursor.complexId === cleanComplexId &&
    params.cursor.querySignature === querySignature
      ? params.cursor
      : null;

  if (!params.forceRefresh && !validCursor) {
    const existing = sharedQueryPageStore.findQuery<UsersDirectoryPageCursor>(descriptor);
    if (
      existing &&
      existing.pages.length > 0 &&
      sharedQueryPageStore.isFresh(existing, {
        freshnessTtlMs: params.freshnessTtlMs ?? DEFAULT_USERS_CACHE_TTL_MS,
      })
    ) {
      const strictPages = sharedQueryPageStore.resolvePagesStrict<
        ComplexUserDirectoryDoc,
        UsersDirectoryPageCursor
      >(existing.queryKey, {
        allowStale: false,
        minFidelity: 'raw',
      });
      const cachedDocs = strictPages.pages.flatMap((p) => p.items);
      const lastPage = strictPages.pages[strictPages.pages.length - 1];
      if (
        lastPage &&
        strictPages.isIntact &&
        cachedDocs.length === existing.docIds.length
      ) {
        const items = cachedDocs.map((rawDoc) =>
          hydrateDirectoryDocDynamicFields(rawDoc, now, context)
        );
        return {
          items,
          rawDocs: cachedDocs,
          nextCursor: lastPage.hasMore ? lastPage.cursor : null,
          hasMore: lastPage.hasMore,
          pageSize,
          docsRead: 0,
          fromCache: true,
        };
      }
    }
  }

  const cursorMarker = validCursor
    ? `${String((validCursor.docCursor as any)?.id ?? 'none')}:${validCursor.exhausted ? 1 : 0}:${validCursor.bufferedDocs.length}`
    : 'first_page';
  const dedupeKey = `users_module::${cleanComplexId}::ep:${getUsersCacheEpoch(cleanComplexId)}::page::${querySignature}::${cursorMarker}`;

  return sharedInFlightCoordinator.run<UsersDirectoryPageResult>({
    scope: adapter,
    key: dedupeKey,
    signal: params.signal,
    forceNew: params.forceRefresh,
    abortMessage: 'Consulta paginada de Usuarios cancelada.',
    task: async (ctx) => {
      const startGen = getUsersCurrentSessionGen();
      const startEpoch = getUsersCacheEpoch(cleanComplexId);
      const startEntityEpoch = sharedEntityStore.getCollectionEpoch(
        cleanComplexId,
        USERS_DIRECTORY_COLLECTION
      );
      const requestStartedAtMs = Date.now();

      const colRef = adapter.collection(adapter.db, USERS_DIRECTORY_COLLECTION);
      const docIdField =
        typeof adapter.documentId === 'function' ? adapter.documentId() : '__name__';

      const searchParsed = resolveSearchQueryToken(search);
      const daysRange = resolveDaysInactiveLastPlayedRange(diasFilter, todayYmd);
      const filterBucketToken = selectPrimaryFilterBucketToken(reservasFilter, juegosFilter);

      let docCursor: any = validCursor ? validCursor.docCursor : null;
      let exhausted = validCursor ? validCursor.exhausted : false;
      const bufferedQueue: ComplexUserDirectoryDoc[] = validCursor
        ? [...validCursor.bufferedDocs]
        : [];
      const collectedDocs: ComplexUserDirectoryDoc[] = [];
      const collectedItems: UserDirectoryListItem[] = [];
      const seenIds = new Set<string>();
      let docsRead = 0;

      const tryPushDoc = (rawDoc: ComplexUserDirectoryDoc) => {
        if (!rawDoc || seenIds.has(rawDoc.id)) return false;
        if (rawDoc.complexId !== cleanComplexId || rawDoc.hidden) return false;
        const item = hydrateDirectoryDocDynamicFields(rawDoc, now, context);
        if (
          !matchesDirectoryItemFilters(item, {
            search,
            reservasFilter,
            juegosFilter,
            diasFilter,
          })
        ) {
          return false;
        }
        seenIds.add(rawDoc.id);
        if (collectedDocs.length < pageSize) {
          collectedDocs.push(rawDoc);
          collectedItems.push(item);
        } else {
          bufferedQueue.push(rawDoc);
        }
        return true;
      };

      while (collectedDocs.length < pageSize && bufferedQueue.length > 0) {
        const nextBuffered = bufferedQueue.shift()!;
        tryPushDoc(nextBuffered);
      }

      const needsClientRefinement = Boolean(
        searchParsed.normalizedText ||
          searchParsed.digitsOnly ||
          (searchParsed.queryToken && filterBucketToken) ||
          (reservasFilter !== 'total' && juegosFilter !== 'total') ||
          diasFilter !== 'total'
      );

      let scanIterations = 0;
      const shouldUseBootstrap = !params.adapter || Boolean(params.bootstrapAdapter);

      const pushFromMemoryFallback = async () => {
        await ensureComplexUsersProjectionReady({
          complexId: cleanComplexId,
          temporalContext: context,
          bootstrapAdapter: params.bootstrapAdapter,
          forceMemoryFallback: true,
          now,
          signal: ctx.signal,
        });
        const memDocs = getMemoryFallbackDirectoryDocs(cleanComplexId) || [];
        for (const rawDoc of sortDirectoryDocs(memDocs, diasFilter)) {
          tryPushDoc(rawDoc);
        }
        exhausted = true;
      };

      if (!validCursor && shouldUseBootstrap) {
        const bootRes = await ensureComplexUsersProjectionReady({
          complexId: cleanComplexId,
          temporalContext: context,
          bootstrapAdapter: params.bootstrapAdapter,
          now,
          signal: ctx.signal,
        });
        throwIfAborted(ctx.signal);
        if (bootRes.mode === 'memory_fallback') {
          const memDocs = getMemoryFallbackDirectoryDocs(cleanComplexId) || [];
          for (const rawDoc of sortDirectoryDocs(memDocs, diasFilter)) {
            tryPushDoc(rawDoc);
          }
          exhausted = true;
        }
      } else if (!validCursor && isComplexInMemoryFallbackMode(cleanComplexId)) {
        const memDocs = getMemoryFallbackDirectoryDocs(cleanComplexId) || [];
        for (const rawDoc of sortDirectoryDocs(memDocs, diasFilter)) {
          tryPushDoc(rawDoc);
        }
        exhausted = true;
      }

      while (collectedDocs.length < pageSize && !exhausted && scanIterations < MAX_SCAN_PAGES_PER_FETCH) {
        throwIfAborted(ctx.signal);
        scanIterations += 1;

        const batchLimit = needsClientRefinement ? Math.max(pageSize * 2, 20) : pageSize;
        const constraints: any[] = [
          adapter.where('complexId', '==', cleanComplexId),
          adapter.where('hidden', '==', false),
        ];

        if (searchParsed.queryToken) {
          constraints.push(adapter.where('searchTerms', 'array-contains', searchParsed.queryToken));
        } else if (filterBucketToken) {
          constraints.push(adapter.where('filterBuckets', 'array-contains', filterBucketToken));
        }

        if (daysRange) {
          constraints.push(adapter.where('lastPlayedYmd', '>=', daysRange.minYmd));
          constraints.push(adapter.where('lastPlayedYmd', '<=', daysRange.maxYmd));
          constraints.push(adapter.orderBy('lastPlayedYmd', 'desc'));
        } else {
          constraints.push(adapter.orderBy('sortActivityMs', 'desc'));
        }

        constraints.push(adapter.orderBy(docIdField, 'asc'));
        if (docCursor) {
          constraints.push(adapter.startAfter(docCursor));
        }
        constraints.push(adapter.limit(batchLimit + 1));

        let snap: any;
        try {
          snap = await adapter.getDocs(adapter.query(colRef, ...constraints));
        } catch (err: any) {
          if (isUsersMissingIndexError(err)) {
            const fallbackSnap = await adapter.getDocs(
              adapter.query(colRef, adapter.where('complexId', '==', cleanComplexId))
            );
            throwIfAborted(ctx.signal);
            const fallbackDocs: any[] = Array.isArray(fallbackSnap?.docs) ? fallbackSnap.docs : [];
            docsRead += fallbackDocs.length;
            const parsedDocs = fallbackDocs
              .map((s) => normalizeDirectorySnapshotDoc(s))
              .filter((d): d is ComplexUserDirectoryDoc => Boolean(d));
            for (const rawDoc of sortDirectoryDocs(parsedDocs, diasFilter)) {
              tryPushDoc(rawDoc);
            }
            exhausted = true;
            break;
          }
          if (isUsersPermissionDeniedError(err) && shouldUseBootstrap) {
            await pushFromMemoryFallback();
            break;
          }
          if (isUsersPermissionDeniedError(err)) {
            handleFirestoreError(err, OperationType.LIST, USERS_DIRECTORY_COLLECTION);
          }
          throw err;
        }

        throwIfAborted(ctx.signal);

        const snapDocs: any[] = Array.isArray(snap?.docs) ? snap.docs : [];
        docsRead += snapDocs.length;

        const streamHasMore = snapDocs.length > batchLimit;
        const pageSnaps = streamHasMore ? snapDocs.slice(0, batchLimit) : snapDocs;

        if (pageSnaps.length === 0) {
          exhausted = true;
          break;
        }

        const lastSnap = pageSnaps[pageSnaps.length - 1];
        if (docCursor && String(lastSnap.id) === String(docCursor.id)) {
          exhausted = true;
          break;
        }
        docCursor = lastSnap;
        if (!streamHasMore) {
          exhausted = true;
        }

        for (const s of pageSnaps) {
          const parsed = normalizeDirectorySnapshotDoc(s);
          if (parsed) {
            tryPushDoc(parsed);
          }
        }
      }

      const hasMore = bufferedQueue.length > 0 || !exhausted;
      const pageIndex = validCursor ? (validCursor.pageIndex ?? 0) + 1 : 0;
      const nextCursor: UsersDirectoryPageCursor | null = hasMore
        ? {
            complexId: cleanComplexId,
            querySignature,
            pageIndex,
            docCursor,
            exhausted,
            bufferedDocs: bufferedQueue,
          }
        : null;

      if (
        isSessionGenerationCurrent(startGen) &&
        getUsersCacheEpoch(cleanComplexId) === startEpoch
      ) {
        sharedQueryPageStore.appendPage<ComplexUserDirectoryDoc, UsersDirectoryPageCursor>({
          descriptor,
          pageIndex,
          docs: collectedDocs,
          cursor: nextCursor,
          previousCursor: validCursor,
          hasMore,
          rawDocCount: docsRead,
          coverage: { kind: 'paged_list' },
          reset: !validCursor,
          updatedAtMs: requestStartedAtMs,
          expectedEpoch: startEntityEpoch,
          provenance: 'paged_query',
          fidelity: 'raw',
          representation: 'directory_projection',
        });
      }

      return {
        items: collectedItems,
        rawDocs: collectedDocs,
        nextCursor,
        hasMore,
        pageSize,
        docsRead,
        fromCache: false,
      };
    },
  });
}

export async function findDirectoryUserByPhone(params: {
  complexId: string;
  phone: string;
  adapter?: UsersDirectoryQueryAdapter;
}): Promise<ComplexUserDirectoryDoc | null> {
  const cleanComplexId = String(params.complexId || '').trim();
  const normPhone = normalizePhoneNumber(params.phone || '');
  if (!cleanComplexId || normPhone.length < 7) return null;

  const adapter = params.adapter ?? defaultUsersDirectoryQueryAdapter;
  const lookupKeys = buildLookupKeys({ normalizedPhone: normPhone });
  if (lookupKeys.length === 0) return null;

  const colRef = adapter.collection(adapter.db, USERS_DIRECTORY_COLLECTION);
  const q = adapter.query(
    colRef,
    adapter.where('complexId', '==', cleanComplexId),
    adapter.where('lookupKeys', 'array-contains-any', lookupKeys),
    adapter.limit(3)
  );
  try {
    const snap = await adapter.getDocs(q);
    for (const s of snap?.docs || []) {
      const parsed = normalizeDirectorySnapshotDoc(s);
      if (parsed && parsed.complexId === cleanComplexId && !parsed.hidden && parsed.kind === 'registered') {
        return parsed;
      }
    }
    return null;
  } catch (err: any) {
    if (isUsersMissingIndexError(err)) {
      const fallbackSnap = await adapter.getDocs(
        adapter.query(colRef, adapter.where('complexId', '==', cleanComplexId))
      );
      for (const s of fallbackSnap?.docs || []) {
        const parsed = normalizeDirectorySnapshotDoc(s);
        if (
          parsed &&
          parsed.complexId === cleanComplexId &&
          !parsed.hidden &&
          parsed.kind === 'registered' &&
          parsed.lookupKeys.some((k) => lookupKeys.includes(k))
        ) {
          return parsed;
        }
      }
      return null;
    }
    if (isUsersPermissionDeniedError(err)) {
      const memDocs = getMemoryFallbackDirectoryDocs(cleanComplexId);
      if (memDocs) {
        return (
          memDocs.find(
            (d) =>
              d.complexId === cleanComplexId &&
              !d.hidden &&
              d.kind === 'registered' &&
              d.lookupKeys.some((k) => lookupKeys.includes(k))
          ) ?? null
        );
      }
      return null;
    }
    throw err;
  }
}
