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
  type DocumentData,
  type DocumentSnapshot,
} from 'firebase/firestore';
import {
  getSessionGeneration,
  isSessionGenerationCurrent,
  sharedInFlightCoordinator,
  sharedQueryPageStore,
} from '../../shared/data';
import { isUserHiddenForComplex, normalizePhoneNumber } from '../crmActivityIndex';
import { db } from '../firebase';
import {
  buildFullComplexClientsDescriptor,
  buildPhoneLookupDescriptor,
  buildClientsPageDescriptor,
  findHiddenOrExistingClientInCache,
  getCachedClientById,
  getClientsCacheEpoch,
  isClientsScopeCompleteInMemory,
  listCachedClientsForComplex,
  upsertClientInCache,
} from './clientQueryCache';
import {
  CLIENT_QUERY_NAMESPACES,
  DEFAULT_CLIENT_CACHE_TTL_MS,
  MAX_CLIENT_PAGE_SIZE,
  type ClientPageCursor,
  type ClientQueryAdapter,
  type ClientRawRecord,
  type FetchClientByIdOptions,
  type FetchClientByIdResult,
  type FetchClientsPageParams,
  type FetchClientsPageResult,
  type FetchFullComplexClientsParams,
  type FetchFullComplexClientsResult,
  type FindClientByPhoneOptions,
  type FindClientByPhoneResult,
} from './clientQueryTypes';
import {
  areClientCursorsEqual,
  assertValidClientComplexId,
  assertValidClientPageSize,
  buildPhoneQueryVariants,
  compareDocIdsAsc,
  isClientAccessibleToComplex,
  isClientVisibleInComplex,
  isSyntheticClientId,
  mergeSortedClientRecords,
  throwIfClientQueryAborted,
  toClientQueryError,
  validateClientPageCursor,
} from './clientQueryValidation';

const USERS_COLLECTION = 'users';
const MAX_CLIENT_FETCH_ROUNDS = 50;
const MAX_FULL_COMPLEX_CLIENT_PAGES = 250;

const docSnapshotAnchorCache = new Map<string, DocumentSnapshot<DocumentData>>();

function rememberDocAnchors(docs: ReadonlyArray<DocumentSnapshot<DocumentData>>): void {
  if (docSnapshotAnchorCache.size > 2000) {
    docSnapshotAnchorCache.clear();
  }
  for (const snap of docs) {
    if (snap?.id) {
      docSnapshotAnchorCache.set(snap.id, snap);
    }
  }
}

function isMissingIndexError(err: unknown): boolean {
  const code = String((err as any)?.code ?? '').toLowerCase();
  const msg = String((err as any)?.message ?? '').toLowerCase();
  return (
    code === 'failed-precondition' ||
    code.includes('failed-precondition') ||
    msg.includes('requires an index') ||
    msg.includes('failed-precondition')
  );
}

export const defaultClientQueryAdapter: ClientQueryAdapter = {
  async queryPage({ complexId, afterDocId, limitCount, signal }) {
    throwIfClientQueryAborted(signal, 'fetch_page', complexId);
    const colRef = collection(db, USERS_COLLECTION);
    const afterAnchor = afterDocId
      ? docSnapshotAnchorCache.get(afterDocId) ?? doc(colRef, afterDocId)
      : null;
    const qRef = query(
      colRef,
      where('complexId', '==', complexId),
      orderBy(documentId(), 'asc'),
      ...(afterAnchor ? [startAfter(afterAnchor)] : []),
      limit(limitCount)
    );
    try {
      const snap = await getDocs(qRef);
      rememberDocAnchors(snap.docs);
      return snap.docs.map((d) => ({ id: d.id, ...d.data() }) as ClientRawRecord);
    } catch (err) {
      if (!isMissingIndexError(err)) {
        throw err;
      }
      throwIfClientQueryAborted(signal, 'fetch_page', complexId);
      const fallbackSnap = await getDocs(query(colRef, where('complexId', '==', complexId)));
      rememberDocAnchors(fallbackSnap.docs);
      const sorted = fallbackSnap.docs
        .map((d) => ({ id: d.id, ...d.data() }) as ClientRawRecord)
        .sort((a, b) => compareDocIdsAsc(String(a.id), String(b.id)))
        .filter((r) => !afterDocId || compareDocIdsAsc(String(r.id), afterDocId) > 0);
      return sorted.slice(0, limitCount);
    }
  },

  async fetchById(clientId, signal) {
    throwIfClientQueryAborted(signal, 'fetch_by_id');
    const snap = await getDoc(doc(db, USERS_COLLECTION, clientId));
    if (!snap.exists()) return null;
    rememberDocAnchors([snap]);
    return { id: snap.id, ...snap.data() } as ClientRawRecord;
  },

  async queryByPhoneField({ complexId, field, value, limitCount, signal }) {
    throwIfClientQueryAborted(signal, 'find_by_phone', complexId);
    const colRef = collection(db, USERS_COLLECTION);
    const qRef = query(
      colRef,
      where('complexId', '==', complexId),
      where(field, '==', value),
      limit(limitCount)
    );
    const snap = await getDocs(qRef);
    rememberDocAnchors(snap.docs);
    return snap.docs.map((d) => ({ id: d.id, ...d.data() }) as ClientRawRecord);
  },

  async queryByCanonicalIdField({ complexId, field, value, limitCount, signal }) {
    throwIfClientQueryAborted(signal, 'find_by_phone', complexId);
    const colRef = collection(db, USERS_COLLECTION);
    const qRef = query(
      colRef,
      where('complexId', '==', complexId),
      where(field, '==', value),
      limit(limitCount)
    );
    const snap = await getDocs(qRef);
    rememberDocAnchors(snap.docs);
    return snap.docs.map((d) => ({ id: d.id, ...d.data() }) as ClientRawRecord);
  },
};

export async function fetchClientById(
  options: FetchClientByIdOptions
): Promise<FetchClientByIdResult> {
  const cleanComplexId = assertValidClientComplexId(options?.complexId, 'fetch_by_id');
  throwIfClientQueryAborted(options?.signal, 'fetch_by_id', cleanComplexId);

  const cleanClientId = String(options?.clientId ?? '').trim();
  if (!cleanClientId || isSyntheticClientId(cleanClientId)) {
    return {
      client: null,
      found: false,
      hiddenForComplex: false,
      accessDeniedByTenant: false,
      fromCache: true,
      docsRead: 0,
    };
  }

  const allowHidden = options?.allowHidden !== false;
  const ttlMs = options?.freshnessTtlMs ?? DEFAULT_CLIENT_CACHE_TTL_MS;

  if (!options?.forceRefresh) {
    const cached = getCachedClientById(cleanComplexId, cleanClientId, {
      allowStale: false,
      freshnessTtlMs: ttlMs,
      minFidelity: 'raw',
    });
    if (cached) {
      const hidden = isUserHiddenForComplex(cached, cleanComplexId);
      return {
        client: !allowHidden && hidden ? null : cached,
        found: true,
        hiddenForComplex: hidden,
        accessDeniedByTenant: false,
        fromCache: true,
        docsRead: 0,
      };
    }
  }

  const adapter = options?.adapter ?? defaultClientQueryAdapter;
  const expectedEpoch = getClientsCacheEpoch(cleanComplexId);
  const startGen = getSessionGeneration();

  return await sharedInFlightCoordinator.run({
    key: `clients:${cleanComplexId}:fetch_by_id:${cleanClientId}:h${allowHidden ? 1 : 0}`,
    signal: options?.signal,
    task: async ({ signal: runSignal }) => {
      throwIfClientQueryAborted(runSignal, 'fetch_by_id', cleanComplexId);
      const raw = await adapter.fetchById(cleanClientId, runSignal);
      throwIfClientQueryAborted(runSignal, 'fetch_by_id', cleanComplexId);

      if (!raw) {
        return {
          client: null,
          found: false,
          hiddenForComplex: false,
          accessDeniedByTenant: false,
          fromCache: false,
          docsRead: 1,
        };
      }

      const normalized = { ...raw, id: String(raw.id || cleanClientId).trim() } as ClientRawRecord;
      if (!isClientAccessibleToComplex(normalized, cleanComplexId)) {
        return {
          client: null,
          found: false,
          hiddenForComplex: false,
          accessDeniedByTenant: true,
          fromCache: false,
          docsRead: 1,
        };
      }

      if (
        isSessionGenerationCurrent(startGen) &&
        getClientsCacheEpoch(cleanComplexId) === expectedEpoch
      ) {
        upsertClientInCache(cleanComplexId, normalized, {
          provenance: 'point_lookup',
          forceOverwrite: true,
        });
      }

      const hidden = isUserHiddenForComplex(normalized, cleanComplexId);
      return {
        client: !allowHidden && hidden ? null : normalized,
        found: true,
        hiddenForComplex: hidden,
        accessDeniedByTenant: false,
        fromCache: false,
        docsRead: 1,
      };
    },
  });
}

export async function findClientByPhone(
  options: FindClientByPhoneOptions
): Promise<FindClientByPhoneResult> {
  const cleanComplexId = assertValidClientComplexId(options?.complexId, 'find_by_phone');
  throwIfClientQueryAborted(options?.signal, 'find_by_phone', cleanComplexId);

  const includeHidden = options?.includeHidden !== false;
  const cleanCanon = options?.canonicalId ? String(options.canonicalId).trim() : '';
  const phoneInfo = buildPhoneQueryVariants(options?.phone);

  if (!phoneInfo.trimmed && !phoneInfo.normalized && !cleanCanon) {
    return {
      client: null,
      found: false,
      fromCache: true,
      docsRead: 0,
      queriesExecuted: 0,
    };
  }

  const ttlMs = options?.freshnessTtlMs ?? DEFAULT_CLIENT_CACHE_TTL_MS;

  if (!options?.forceRefresh) {
    const cachedMatch = findHiddenOrExistingClientInCache(cleanComplexId, {
      phone: phoneInfo.trimmed,
      canonicalId: cleanCanon || undefined,
    });
    if (cachedMatch) {
      const visibleOrAllowed = includeHidden || !isUserHiddenForComplex(cachedMatch, cleanComplexId);
      if (visibleOrAllowed) {
        return {
          client: cachedMatch,
          found: true,
          fromCache: true,
          docsRead: 0,
          queriesExecuted: 0,
        };
      }
      if (!includeHidden && isClientsScopeCompleteInMemory(cleanComplexId, { freshnessTtlMs: ttlMs })) {
        return {
          client: null,
          found: false,
          fromCache: true,
          docsRead: 0,
          queriesExecuted: 0,
        };
      }
    } else if (isClientsScopeCompleteInMemory(cleanComplexId, { freshnessTtlMs: ttlMs, includeHidden })) {
      return {
        client: null,
        found: false,
        fromCache: true,
        docsRead: 0,
        queriesExecuted: 0,
      };
    }
  }

  const descriptor = buildPhoneLookupDescriptor({
    complexId: cleanComplexId,
    normalizedPhone: phoneInfo.normalized,
    rawPhone: phoneInfo.trimmed,
    canonicalId: cleanCanon,
    includeHidden,
  });

  if (!options?.forceRefresh) {
    const existingEntry = sharedQueryPageStore.findQuery(descriptor);
    if (
      existingEntry &&
      sharedQueryPageStore.isFresh(existingEntry, {
        freshnessTtlMs: ttlMs,
        verifyEntitiesIntact: true,
        minFidelity: 'raw',
      })
    ) {
      const resolved = sharedQueryPageStore.resolveEntriesStrict<ClientRawRecord>(descriptor, {
        allowStale: false,
        freshnessTtlMs: ttlMs,
        minFidelity: 'raw',
      });
      if (resolved.isIntact) {
        const hit =
          resolved.items.find(
            (item) =>
              isClientAccessibleToComplex(item, cleanComplexId) &&
              (includeHidden || !isUserHiddenForComplex(item, cleanComplexId))
          ) ?? null;
        return {
          client: hit,
          found: Boolean(hit),
          fromCache: true,
          docsRead: 0,
          queriesExecuted: 0,
        };
      }
    }
  }

  const adapter = options?.adapter ?? defaultClientQueryAdapter;
  const expectedEpoch = getClientsCacheEpoch(cleanComplexId);
  const startGen = getSessionGeneration();
  const inFlightKey = `${sharedQueryPageStore.buildKey(descriptor)}:raw:${phoneInfo.trimmed}:canon:${cleanCanon}`;

  return await sharedInFlightCoordinator.run({
    key: inFlightKey,
    signal: options?.signal,
    task: async ({ signal: runSignal }) => {
      throwIfClientQueryAborted(runSignal, 'find_by_phone', cleanComplexId);
      let docsRead = 0;
      let queriesExecuted = 0;
      let foundClient: ClientRawRecord | null = null;

      try {
        // Búsqueda acotada por variantes de teléfono exacto dentro de complexId
        for (const variant of phoneInfo.variants) {
          throwIfClientQueryAborted(runSignal, 'find_by_phone', cleanComplexId);
          queriesExecuted += 1;
          const rows = await adapter.queryByPhoneField({
            complexId: cleanComplexId,
            field: 'phone',
            value: variant,
            limitCount: 5,
            signal: runSignal,
          });
          docsRead += rows.length;

          const matched = rows.find((r) => {
            if (!isClientAccessibleToComplex(r, cleanComplexId)) return false;
            if (!includeHidden && isUserHiddenForComplex(r, cleanComplexId)) return false;
            if (phoneInfo.normalized) {
              return normalizePhoneNumber(r.phone) === phoneInfo.normalized;
            }
            return String(r.phone ?? '').trim() === phoneInfo.trimmed;
          });
          if (matched) {
            foundClient = { ...matched, id: String(matched.id).trim() };
            break;
          }
        }

        // Búsqueda acotada por canonicalId dentro de complexId si aplica
        if (!foundClient && cleanCanon && adapter.queryByCanonicalIdField) {
          for (const field of ['canonicalId', 'canonicalUserId'] as const) {
            throwIfClientQueryAborted(runSignal, 'find_by_phone', cleanComplexId);
            queriesExecuted += 1;
            const rows = await adapter.queryByCanonicalIdField({
              complexId: cleanComplexId,
              field,
              value: cleanCanon,
              limitCount: 5,
              signal: runSignal,
            });
            docsRead += rows.length;
            const matched = rows.find((r) => {
              if (!isClientAccessibleToComplex(r, cleanComplexId)) return false;
              if (!includeHidden && isUserHiddenForComplex(r, cleanComplexId)) return false;
              return true;
            });
            if (matched) {
              foundClient = { ...matched, id: String(matched.id).trim() };
              break;
            }
          }
        }

        if (
          isSessionGenerationCurrent(startGen) &&
          getClientsCacheEpoch(cleanComplexId) === expectedEpoch
        ) {
          sharedQueryPageStore.setCompleteResult({
            descriptor,
            docs: foundClient ? [foundClient] : [],
            completeness: 'complete',
            coverage: { kind: 'point' },
            hasMore: false,
            nextCursor: null,
            rawDocCount: docsRead,
            provenance: 'point_lookup',
            fidelity: 'raw',
            representation: 'raw',
            maxEntriesInNamespace: 40,
          });
        }

        return {
          client: foundClient,
          found: Boolean(foundClient),
          fromCache: false,
          docsRead,
          queriesExecuted,
        };
      } catch (err) {
        throw toClientQueryError(err, 'find_by_phone', cleanComplexId);
      }
    },
  });
}

export async function fetchClientsPage(
  params: FetchClientsPageParams
): Promise<FetchClientsPageResult> {
  const cleanComplexId = assertValidClientComplexId(params?.complexId, 'fetch_page');
  throwIfClientQueryAborted(params?.signal, 'fetch_page', cleanComplexId);

  const pageSize = assertValidClientPageSize(params?.pageSize, 'fetch_page', cleanComplexId);
  const includeHidden = Boolean(params?.includeHidden);
  const validCursor = validateClientPageCursor(
    params?.cursor,
    cleanComplexId,
    includeHidden,
    'fetch_page'
  );
  const ttlMs = params?.freshnessTtlMs ?? DEFAULT_CLIENT_CACHE_TTL_MS;

  const descriptor = buildClientsPageDescriptor({
    complexId: cleanComplexId,
    pageSize,
    includeHidden,
  });

  if (!params?.forceRefresh) {
    const resolved = sharedQueryPageStore.resolvePagesStrict<ClientRawRecord, ClientPageCursor>(
      descriptor,
      {
        allowStale: false,
        freshnessTtlMs: ttlMs,
        minFidelity: 'raw',
      }
    );
    if (
      resolved.entry &&
      resolved.isIntact &&
      sharedQueryPageStore.isFresh(resolved.entry, {
        freshnessTtlMs: ttlMs,
        verifyEntitiesIntact: true,
        minFidelity: 'raw',
      })
    ) {
      const targetPage = validCursor
        ? resolved.pages.find((p) => areClientCursorsEqual(p.previousCursor, validCursor))
        : resolved.pages[0];
      if (targetPage) {
        const safeItems = targetPage.items.filter((item) =>
          includeHidden
            ? isClientAccessibleToComplex(item, cleanComplexId)
            : isClientVisibleInComplex(item, cleanComplexId)
        );
        return {
          items: safeItems,
          nextCursor: targetPage.hasMore ? targetPage.cursor : null,
          hasMore: targetPage.hasMore,
          fromCache: true,
          docsRead: 0,
          queriesExecuted: 0,
        };
      }
    }
  }

  const adapter = params?.adapter ?? defaultClientQueryAdapter;
  const expectedWriteEpoch = getClientsCacheEpoch(cleanComplexId);
  const startGen = getSessionGeneration();
  const existingEntry = sharedQueryPageStore.findQuery<ClientPageCursor>(descriptor);
  const matchedPageIdx =
    validCursor && existingEntry
      ? existingEntry.pages.findIndex((p) => areClientCursorsEqual(p.previousCursor, validCursor))
      : -1;
  const targetPageIndex = !validCursor
    ? 0
    : matchedPageIdx >= 0
    ? matchedPageIdx
    : Math.max(1, existingEntry?.pages.length ?? 1);

  return await sharedInFlightCoordinator.run({
    key: `${sharedQueryPageStore.buildKey(descriptor)}:after:${validCursor?.lastDocId ?? 'FIRST'}`,
    signal: params?.signal,
    task: async ({ signal: runSignal }) => {
      throwIfClientQueryAborted(runSignal, 'fetch_page', cleanComplexId);
      try {
        let afterDocId: string | null = validCursor?.lastDocId ?? null;
        let lastConsumedDocId = validCursor?.lastDocId ?? '';
        const collected: ClientRawRecord[] = [];
        const touchedRaw: ClientRawRecord[] = [];
        let docsRead = 0;
        let queriesExecuted = 0;
        let hasMore = false;
        let round = 0;

        while (round < MAX_CLIENT_FETCH_ROUNDS) {
          round += 1;
          throwIfClientQueryAborted(runSignal, 'fetch_page', cleanComplexId);

          const remainingNeeded = pageSize - collected.length;
          const limitCount = remainingNeeded + 1;
          queriesExecuted += 1;
          const rows = await adapter.queryPage({
            complexId: cleanComplexId,
            afterDocId,
            limitCount,
            signal: runSignal,
          });
          throwIfClientQueryAborted(runSignal, 'fetch_page', cleanComplexId);

          docsRead += rows.length;
          if (rows.length === 0) {
            hasMore = false;
            break;
          }

          const sortedRows = [...rows]
            .filter((r) => r?.id)
            .map((r) => ({ ...r, id: String(r.id).trim() }) as ClientRawRecord)
            .sort((a, b) => compareDocIdsAsc(a.id, b.id));

          const rawExhausted = rows.length < limitCount;
          let foundExtraVisibleAfterPage = false;

          for (const candidate of sortedRows) {
            if (afterDocId && compareDocIdsAsc(candidate.id, afterDocId) <= 0) {
              continue;
            }
            if (isClientAccessibleToComplex(candidate, cleanComplexId)) {
              touchedRaw.push(candidate);
            }

            const visible = includeHidden
              ? isClientAccessibleToComplex(candidate, cleanComplexId)
              : isClientVisibleInComplex(candidate, cleanComplexId);

            if (collected.length < pageSize) {
              lastConsumedDocId = candidate.id;
              if (visible) {
                collected.push(candidate);
              }
            } else if (visible) {
              foundExtraVisibleAfterPage = true;
              break;
            } else {
              // Registro oculto posterior al corte de página: avanzar cursor para no re-escanearlo
              lastConsumedDocId = candidate.id;
            }
          }

          afterDocId =
            lastConsumedDocId || (sortedRows[sortedRows.length - 1]?.id ?? afterDocId);

          if (foundExtraVisibleAfterPage) {
            hasMore = true;
            break;
          }
          if (rawExhausted) {
            hasMore = false;
            break;
          }
        }

        const nextCursor: ClientPageCursor | null =
          hasMore && lastConsumedDocId
            ? {
                version: 1,
                complexId: cleanComplexId,
                includeHidden,
                lastReturnedId: collected[collected.length - 1]?.id ?? lastConsumedDocId,
                lastDocId: lastConsumedDocId,
              }
            : null;

        if (
          isSessionGenerationCurrent(startGen) &&
          getClientsCacheEpoch(cleanComplexId) === expectedWriteEpoch
        ) {
          const allTouchedRaw = mergeSortedClientRecords([...collected, ...touchedRaw]).filter(
            (d) => isClientAccessibleToComplex(d, cleanComplexId)
          );

          if (!validCursor) {
            sharedQueryPageStore.setCompleteResult({
              descriptor,
              docs: allTouchedRaw,
              docIds: collected.map((d) => d.id),
              completeness: hasMore ? 'partial' : 'complete',
              coverage: { kind: 'paged_list' },
              hasMore,
              nextCursor,
              rawDocCount: docsRead,
              provenance: 'paged_query',
              fidelity: 'raw',
              representation: 'raw',
            });
          } else {
            sharedQueryPageStore.appendPage({
              descriptor,
              pageIndex: targetPageIndex,
              docs: allTouchedRaw,
              docIds: collected.map((d) => d.id),
              previousCursor: validCursor,
              cursor: nextCursor,
              hasMore,
              rawDocCount: docsRead,
              coverage: { kind: 'paged_list' },
              provenance: 'paged_query',
              fidelity: 'raw',
              representation: 'raw',
            });
          }
        }

        return {
          items: collected,
          nextCursor,
          hasMore,
          fromCache: false,
          docsRead,
          queriesExecuted,
        };
      } catch (err) {
        throw toClientQueryError(err, 'fetch_page', cleanComplexId);
      }
    },
  });
}

export async function fetchFullComplexClients(
  params: FetchFullComplexClientsParams
): Promise<FetchFullComplexClientsResult> {
  const cleanComplexId = assertValidClientComplexId(params?.complexId, 'fetch_full_complex');
  throwIfClientQueryAborted(params?.signal, 'fetch_full_complex', cleanComplexId);

  const includeHidden = Boolean(params?.includeHidden);
  const pageSize = assertValidClientPageSize(
    params?.pageSize ?? MAX_CLIENT_PAGE_SIZE,
    'fetch_full_complex',
    cleanComplexId
  );
  const ttlMs = params?.freshnessTtlMs ?? DEFAULT_CLIENT_CACHE_TTL_MS;
  const fullDescriptor = buildFullComplexClientsDescriptor(cleanComplexId, includeHidden);

  if (!params?.forceRefresh) {
    const resolved = sharedQueryPageStore.resolveEntriesStrict<ClientRawRecord>(fullDescriptor, {
      allowStale: false,
      freshnessTtlMs: ttlMs,
      minFidelity: 'raw',
    });
    if (
      resolved.entry &&
      resolved.isIntact &&
      resolved.entry.completeness === 'complete' &&
      sharedQueryPageStore.isFresh(resolved.entry, {
        freshnessTtlMs: ttlMs,
        verifyEntitiesIntact: true,
        minFidelity: 'raw',
      })
    ) {
      return {
        clients: resolved.items.filter((item) =>
          includeHidden
            ? isClientAccessibleToComplex(item, cleanComplexId)
            : isClientVisibleInComplex(item, cleanComplexId)
        ),
        fromCache: true,
        docsRead: 0,
        pagesFetched: 0,
      };
    }

    if (isClientsScopeCompleteInMemory(cleanComplexId, { freshnessTtlMs: ttlMs, includeHidden })) {
      return {
        clients: listCachedClientsForComplex(cleanComplexId, {
          includeHidden,
          allowStale: false,
          freshnessTtlMs: ttlMs,
        }),
        fromCache: true,
        docsRead: 0,
        pagesFetched: 0,
      };
    }
  }

  const expectedEpoch = getClientsCacheEpoch(cleanComplexId);
  const startGen = getSessionGeneration();

  return await sharedInFlightCoordinator.run({
    key: sharedQueryPageStore.buildKey(fullDescriptor),
    signal: params?.signal,
    task: async ({ signal: runSignal }) => {
      let cursor: ClientPageCursor | null = null;
      const all: ClientRawRecord[] = [];
      let totalDocsRead = 0;
      let pagesFetched = 0;

      while (pagesFetched < MAX_FULL_COMPLEX_CLIENT_PAGES) {
        throwIfClientQueryAborted(runSignal, 'fetch_full_complex', cleanComplexId);
        const page = await fetchClientsPage({
          complexId: cleanComplexId,
          pageSize,
          cursor,
          includeHidden,
          forceRefresh: params?.forceRefresh,
          freshnessTtlMs: ttlMs,
          signal: runSignal,
          adapter: params?.adapter,
        });
        pagesFetched += 1;
        totalDocsRead += page.docsRead;
        all.push(...page.items);
        if (!page.hasMore || !page.nextCursor) {
          break;
        }
        cursor = page.nextCursor;
      }

      const merged = mergeSortedClientRecords(all);
      if (
        isSessionGenerationCurrent(startGen) &&
        getClientsCacheEpoch(cleanComplexId) === expectedEpoch
      ) {
        sharedQueryPageStore.setCompleteResult({
          descriptor: fullDescriptor,
          docs: merged,
          completeness: 'complete',
          coverage: { kind: 'full_collection' },
          hasMore: false,
          nextCursor: null,
          rawDocCount: totalDocsRead,
          provenance: 'full_collection_query',
          fidelity: 'raw',
          representation: 'raw',
        });
      }

      return {
        clients: merged,
        fromCache: false,
        docsRead: totalDocsRead,
        pagesFetched,
      };
    },
  });
}
