import {
  collection,
  doc,
  documentId,
  getDoc,
  getDocs,
  limit,
  onSnapshot,
  orderBy,
  query,
  startAfter,
  where,
} from 'firebase/firestore';
import {
  sharedEntityStore,
  sharedInFlightCoordinator,
  sharedQueryPageStore,
} from '../../shared/data';
import { db } from '../firebase';
import type { Match, User } from '../../types';
import { formatBookingToMatch } from './bookingMapper';
import {
  BOOKING_QUERY_NAMESPACES,
  DEFAULT_BOOKING_CACHE_TTL_MS,
  getCachedBookingsCoveringRange,
  getCachedRawBookingsCoveringRange,
  getComplexCacheEpoch,
  registerRangeSubscription,
  storeRetainedRangeSnapshot,
} from './bookingQueryCache';
import {
  BookingQueryError,
  type BookingPageCursor,
  type BookingQueryAdapter,
  type BookingQueryDateRange,
  type BookingRawRecord,
  type FetchBookingByIdOptions,
  type FetchBookingsInDateRangeOptions,
  type FetchBookingsInDateRangeResult,
  type FetchBookingsPageParams,
  type FetchBookingsPageResult,
  type SubscribeToBookingsInDateRangeCallback,
  type SubscribeToBookingsInDateRangeOptions,
} from './bookingQueryTypes';
import {
  assertValidBookingId,
  assertValidComplexId,
  assertValidDateRange,
  assertValidOptionalDateBounds,
  assertValidPageCursor,
  assertValidPageSize,
  buildBookingRangeKey,
  extractCanonicalBookingDate,
  LEGACY_DATE_LIMITATION_REASON,
  toBookingQueryError,
} from './bookingRangeValidation';

export const BOOKINGS_COLLECTION_NAME = 'bookings';

export const defaultBookingQueryAdapter: BookingQueryAdapter = {
  db,
  collection: collection as BookingQueryAdapter['collection'],
  doc: doc as BookingQueryAdapter['doc'],
  query: query as BookingQueryAdapter['query'],
  where: where as BookingQueryAdapter['where'],
  orderBy: orderBy as BookingQueryAdapter['orderBy'],
  limit: limit as BookingQueryAdapter['limit'],
  startAfter: startAfter as BookingQueryAdapter['startAfter'],
  documentId: documentId as BookingQueryAdapter['documentId'],
  getDoc: getDoc as BookingQueryAdapter['getDoc'],
  getDocs: getDocs as BookingQueryAdapter['getDocs'],
  onSnapshot: onSnapshot as BookingQueryAdapter['onSnapshot'],
};

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    const abortErr = new Error('Consulta de reservas cancelada.');
    abortErr.name = 'AbortError';
    throw abortErr;
  }
}

function buildBookingPageDescriptor(params: {
  complexId: string;
  direction: 'asc' | 'desc';
  startDate?: string;
  endDate?: string;
  pageSize: number;
}) {
  return {
    complexId: params.complexId,
    collection: BOOKINGS_COLLECTION_NAME,
    namespace: BOOKING_QUERY_NAMESPACES.PAGE,
    filters: {
      ...(params.startDate ? { startDate: params.startDate } : {}),
      ...(params.endDate ? { endDate: params.endDate } : {}),
    },
    sort: [{ field: 'date', direction: params.direction }],
    pageSize: params.pageSize,
  };
}

export interface CachedBookingPagedQuerySnapshot {
  items: Match[];
  rawRecords: BookingRawRecord[];
  nextCursor: BookingPageCursor | null;
  hasMore: boolean;
  pagesLoaded: number;
  completeness: 'none' | 'partial' | 'complete' | 'stale';
}

/**
 * Permite restaurar páginas y cursor ya hidratados desde `QueryPageStore` + `EntityStore`
 * durante la navegación cuando la entrada sigue fresca y no fue invalidada.
 */
export function getCachedBookingPagedQuery(params: {
  complexId: string;
  direction: 'asc' | 'desc';
  startDate?: string;
  endDate?: string;
  pageSize: number;
  users?: User[];
  freshnessTtlMs?: number;
  nowMs?: number;
}): CachedBookingPagedQuerySnapshot | null {
  const cleanComplexId = assertValidComplexId(params.complexId, 'cache_lookup');
  const descriptor = buildBookingPageDescriptor({
    complexId: cleanComplexId,
    direction: params.direction,
    startDate: params.startDate,
    endDate: params.endDate,
    pageSize: params.pageSize,
  });
  const entry = sharedQueryPageStore.findQuery<BookingPageCursor>(descriptor);
  if (!entry || entry.pages.length === 0) return null;

  const isFresh = sharedQueryPageStore.isFresh(entry, {
    freshnessTtlMs: params.freshnessTtlMs ?? DEFAULT_BOOKING_CACHE_TTL_MS,
    nowMs: params.nowMs,
  });
  if (!isFresh) return null;

  const strictRes = sharedQueryPageStore.resolveEntriesStrict<BookingRawRecord>(entry.queryKey, {
    allowStale: false,
    minFidelity: 'raw',
    nowMs: params.nowMs,
  });
  if (!strictRes.isIntact) return null;

  return {
    items: strictRes.items.map((raw) => formatBookingToMatch(raw, params.users)),
    rawRecords: strictRes.items,
    nextCursor: entry.hasMore ? entry.nextCursor : null,
    hasMore: entry.hasMore,
    pagesLoaded: entry.pages.length,
    completeness: entry.completeness,
  };
}

function filterCanonicalBookingDocsForRange(
  docs: Array<{ id: string; data: () => Record<string, any> | undefined }>,
  complexId: string,
  bounds: Partial<BookingQueryDateRange>
): BookingRawRecord[] {
  const seenIds = new Set<string>();
  const validRecords: BookingRawRecord[] = [];

  for (const docSnap of docs) {
    if (!docSnap?.id || seenIds.has(docSnap.id)) continue;
    const rawData = typeof docSnap.data === 'function' ? docSnap.data() : undefined;
    if (!rawData || typeof rawData !== 'object') continue;

    const docComplexId = String(rawData.complexId ?? '').trim();
    if (docComplexId !== complexId) continue;

    const canonicalDate = extractCanonicalBookingDate(rawData);
    if (!canonicalDate) continue;

    if (bounds.startDate && canonicalDate < bounds.startDate) continue;
    if (bounds.endDate && canonicalDate > bounds.endDate) continue;

    seenIds.add(docSnap.id);
    validRecords.push({ id: docSnap.id, ...rawData });
  }

  return validRecords;
}

/**
 * Suscripción en tiempo real acotada al complejo y a un rango inclusivo `[startDate, endDate]`
 * sobre el campo canónico `date` (`YYYY-MM-DD`).
 */
export function subscribeToBookingsInDateRange(
  complexId: string,
  startDate: string,
  endDate: string,
  callback: SubscribeToBookingsInDateRangeCallback,
  optionsOrOnError?: ((error: BookingQueryError) => void) | SubscribeToBookingsInDateRangeOptions
): () => void {
  const cleanComplexId = assertValidComplexId(complexId, 'subscribe_range');
  const range = assertValidDateRange(startDate, endDate, 'subscribe_range', cleanComplexId);

  if (typeof callback !== 'function') {
    throw new BookingQueryError('callback inválido en subscribeToBookingsInDateRange.', {
      code: 'invalid-argument',
      operation: 'subscribe_range',
      complexId: cleanComplexId,
      range,
    });
  }

  const options: SubscribeToBookingsInDateRangeOptions =
    typeof optionsOrOnError === 'function'
      ? { onError: optionsOrOnError }
      : optionsOrOnError ?? {};

  const adapter = options.adapter ?? defaultBookingQueryAdapter;

  return registerRangeSubscription({
    complexId: cleanComplexId,
    range,
    onData: callback,
    onError: options.onError,
    users: options.users,
    reuseCoveringListener: options.reuseCoveringListener,
    startUpstream: ({ onSnapshotData, onSnapshotError }) => {
      try {
        const colRef = adapter.collection(adapter.db, BOOKINGS_COLLECTION_NAME);
        const rangeQuery = adapter.query(
          colRef,
          adapter.where('complexId', '==', cleanComplexId),
          adapter.where('date', '>=', range.startDate),
          adapter.where('date', '<=', range.endDate)
        );

        return adapter.onSnapshot(
          rangeQuery,
          (snap) => {
            const rawDocs = filterCanonicalBookingDocsForRange(snap.docs, cleanComplexId, range);
            onSnapshotData({
              rawDocs,
              fromCache: Boolean(snap.metadata?.fromCache),
              receivedAtMs: Date.now(),
            });
          },
          (err) => {
            onSnapshotError(
              toBookingQueryError(err, {
                operation: 'subscribe_range',
                complexId: cleanComplexId,
                range,
              })
            );
          }
        );
      } catch (err) {
        const queryError = toBookingQueryError(err, {
          operation: 'subscribe_range',
          complexId: cleanComplexId,
          range,
        });
        if (options.onError) {
          try {
            options.onError(queryError);
          } catch {}
        }
        throw queryError;
      }
    },
  });
}

/**
 * Recuperación paginada por cursor (`DocumentSnapshot` + `startAfter`) acotada a un complejo
 * y opcionalmente a límites `startDate` / `endDate` sobre el campo canónico `date`.
 * Integra `QueryPageStore` + `EntityStore` + `InFlightCoordinator` preservando orden y cursores.
 */
export async function fetchBookingsPage(
  params: FetchBookingsPageParams
): Promise<FetchBookingsPageResult> {
  const cleanComplexId = assertValidComplexId(params?.complexId, 'fetch_page');
  const bounds = assertValidOptionalDateBounds(
    params?.startDate,
    params?.endDate,
    'fetch_page',
    cleanComplexId
  );
  const pageSize = assertValidPageSize(params?.pageSize, 'fetch_page', cleanComplexId);
  const direction = params?.direction ?? 'desc';

  if (direction !== 'asc' && direction !== 'desc') {
    throw new BookingQueryError(
      `direction inválido ("${String(direction)}"): debe ser "asc" o "desc".`,
      {
        code: 'invalid-argument',
        operation: 'fetch_page',
        complexId: cleanComplexId,
        range: bounds,
      }
    );
  }

  const validCursor = assertValidPageCursor(params?.cursor, cleanComplexId, bounds, 'fetch_page');
  throwIfAborted(params?.signal);

  const descriptor = buildBookingPageDescriptor({
    complexId: cleanComplexId,
    direction,
    startDate: bounds.startDate,
    endDate: bounds.endDate,
    pageSize,
  });

  if (params?.useCache === true && !params?.forceRefresh && !validCursor) {
    const existing = sharedQueryPageStore.findQuery<BookingPageCursor>(descriptor);
    if (
      existing &&
      existing.pages.length > 0 &&
      sharedQueryPageStore.isFresh(existing, {
        freshnessTtlMs: params?.freshnessTtlMs ?? DEFAULT_BOOKING_CACHE_TTL_MS,
      })
    ) {
      const strictPagesRes = sharedQueryPageStore.resolvePagesStrict<
        BookingRawRecord,
        BookingPageCursor
      >(existing.queryKey, {
        allowStale: false,
        minFidelity: 'raw',
      });
      const firstPage = strictPagesRes.pages[0];
      if (
        firstPage &&
        strictPagesRes.isIntact &&
        firstPage.items.length === firstPage.docIds.length
      ) {
        const rawRecords = firstPage.items;
        const requestedRange: BookingQueryDateRange = {
          startDate: bounds.startDate ?? '0000-01-01',
          endDate: bounds.endDate ?? '9999-12-31',
        };
        const isCompleteFirstPage = !firstPage.hasMore && Boolean(bounds.startDate && bounds.endDate);
        return {
          items: rawRecords.map((raw) => formatBookingToMatch(raw, params?.users)),
          rawRecords,
          nextCursor: firstPage.hasMore ? firstPage.cursor : null,
          hasMore: firstPage.hasMore,
          pageSize,
          direction,
          rawDocCount: firstPage.rawDocCount,
          coverage: {
            status: isCompleteFirstPage ? 'complete' : 'partial',
            isComplete: isCompleteFirstPage,
            freshness: 'fresh',
            source: 'retained_snapshot',
            hasActiveListener: false,
            requestedRange,
            coveredRanges: isCompleteFirstPage ? [requestedRange] : [],
            missingRanges: isCompleteFirstPage ? [] : [requestedRange],
            queriedField: 'date',
            excludesLegacyWithoutDate: true,
            legacyLimitationReason: LEGACY_DATE_LIMITATION_REASON,
            retainedAtMs: firstPage.fetchedAtMs,
          },
          fromCache: true,
        };
      }
    }
  }

  const adapter = params?.adapter ?? defaultBookingQueryAdapter;
  const cursorMarker = validCursor ? String((validCursor as any).id ?? 'cursor') : 'first_page';
  const dedupeKey = `${sharedQueryPageStore.buildKey(descriptor)}::cursor:${cursorMarker}`;

  try {
    const payload = await sharedInFlightCoordinator.run({
      scope: adapter,
      key: dedupeKey,
      signal: params?.signal,
      forceNew: params?.forceRefresh,
      abortMessage: 'Consulta paginada de reservas cancelada.',
      task: async (ctx) => {
        const requestStartedAtMs = Date.now();
        const startEpoch = getComplexCacheEpoch(cleanComplexId);
        const startEntityEpoch = sharedEntityStore.getCollectionEpoch(
          cleanComplexId,
          BOOKINGS_COLLECTION_NAME
        );

        const colRef = adapter.collection(adapter.db, BOOKINGS_COLLECTION_NAME);
        const constraints = [adapter.where('complexId', '==', cleanComplexId)];

        if (bounds.startDate) {
          constraints.push(adapter.where('date', '>=', bounds.startDate));
        }
        if (bounds.endDate) {
          constraints.push(adapter.where('date', '<=', bounds.endDate));
        }

        constraints.push(adapter.orderBy('date', direction));

        if (validCursor) {
          constraints.push(adapter.startAfter(validCursor));
        }

        constraints.push(adapter.limit(pageSize + 1));

        const pageQuery = adapter.query(colRef, ...constraints);
        const snap = await adapter.getDocs(pageQuery);
        throwIfAborted(ctx.signal);

        const hasMore = snap.docs.length > pageSize;
        const pageDocs = hasMore ? snap.docs.slice(0, pageSize) : snap.docs;
        const nextCursor = hasMore && pageDocs.length > 0 ? pageDocs[pageDocs.length - 1] : null;

        const rawRecords = filterCanonicalBookingDocsForRange(pageDocs, cleanComplexId, bounds);
        const requestedRange: BookingQueryDateRange = {
          startDate: bounds.startDate ?? '0000-01-01',
          endDate: bounds.endDate ?? '9999-12-31',
        };
        const isCompleteRange = Boolean(
          bounds.startDate && bounds.endDate && !validCursor && !hasMore
        );
        const nowMs = Date.now();

        if (getComplexCacheEpoch(cleanComplexId) === startEpoch) {
          const existingEntry = sharedQueryPageStore.findQuery<BookingPageCursor>(descriptor);
          const matchedPrevIdx = validCursor
            ? existingEntry?.pages.findIndex(
                (p) => p.cursor && String((p.cursor as any).id) === String((validCursor as any).id)
              ) ?? -1
            : -1;
          const targetPageIndex = !validCursor
            ? 0
            : matchedPrevIdx >= 0
              ? matchedPrevIdx + 1
              : 1;

          sharedQueryPageStore.appendPage<BookingRawRecord, BookingPageCursor>({
            descriptor,
            pageIndex: targetPageIndex,
            docs: rawRecords,
            cursor: nextCursor,
            previousCursor: validCursor ?? null,
            hasMore,
            rawDocCount: snap.docs.length,
            reset: !validCursor,
            updatedAtMs: requestStartedAtMs,
            expectedEpoch: startEntityEpoch,
            provenance: 'paged_query',
            fidelity: 'raw',
            representation: 'firestore_raw',
            coverage: {
              kind: 'paged_list',
              ...(bounds.startDate ? { startDate: bounds.startDate } : {}),
              ...(bounds.endDate ? { endDate: bounds.endDate } : {}),
              excludesLegacyWithoutDate: true,
            },
          });
        }

        return {
          rawRecords,
          nextCursor,
          hasMore,
          rawDocCount: snap.docs.length,
          requestedRange,
          isCompleteRange,
          retainedAtMs: nowMs,
        };
      },
    });

    throwIfAborted(params?.signal);

    return {
      items: payload.rawRecords.map((raw) => formatBookingToMatch(raw, params?.users)),
      rawRecords: payload.rawRecords,
      nextCursor: payload.nextCursor,
      hasMore: payload.hasMore,
      pageSize,
      direction,
      rawDocCount: payload.rawDocCount,
      coverage: {
        status: payload.isCompleteRange ? 'complete' : 'partial',
        isComplete: payload.isCompleteRange,
        freshness: 'fresh',
        source: 'firestore_query',
        hasActiveListener: false,
        requestedRange: payload.requestedRange,
        coveredRanges: payload.isCompleteRange ? [payload.requestedRange] : [],
        missingRanges: payload.isCompleteRange ? [] : [payload.requestedRange],
        queriedField: 'date',
        excludesLegacyWithoutDate: true,
        legacyLimitationReason: LEGACY_DATE_LIMITATION_REASON,
        retainedAtMs: payload.retainedAtMs,
      },
      fromCache: false,
    };
  } catch (err) {
    if ((err as any)?.name === 'AbortError') throw err;
    throw toBookingQueryError(err, {
      operation: 'fetch_page',
      complexId: cleanComplexId,
      range: bounds,
    });
  }
}

/**
 * Lectura puntual de una reserva por su ID de documento (`bookings/{bookingId}`),
 * validando pertenencia estricta a `complexId`, reutilizando `EntityStore` cuando es válida
 * y deduplicando solicitudes concurrentes en vuelo sobre el mismo adaptador.
 */
export async function fetchBookingById(
  complexId: string,
  bookingId: string,
  options?: FetchBookingByIdOptions
): Promise<Match | null> {
  const cleanComplexId = assertValidComplexId(complexId, 'fetch_by_id');
  const cleanBookingId = assertValidBookingId(bookingId, cleanComplexId, 'fetch_by_id');
  throwIfAborted(options?.signal);

  if (!options?.forceRefresh && options?.useCache !== false) {
    const cachedRaw = sharedEntityStore.getEntity<BookingRawRecord>(
      cleanComplexId,
      BOOKINGS_COLLECTION_NAME,
      cleanBookingId,
      {
        freshnessTtlMs: options?.freshnessTtlMs ?? DEFAULT_BOOKING_CACHE_TTL_MS,
        minFidelity: 'raw',
        allowStale: false,
      }
    );
    if (cachedRaw) {
      return formatBookingToMatch(cachedRaw, options?.users);
    }
  }

  const adapter = options?.adapter ?? defaultBookingQueryAdapter;
  const dedupeKey = `booking_by_id::${cleanComplexId}::${cleanBookingId}`;

  try {
    const rawResult = await sharedInFlightCoordinator.run<BookingRawRecord | null>({
      scope: adapter,
      key: dedupeKey,
      signal: options?.signal,
      forceNew: options?.forceRefresh,
      abortMessage: 'Consulta puntual de reserva cancelada.',
      task: async (ctx) => {
        const requestStartedAtMs = Date.now();
        const startWriteEpoch = getComplexCacheEpoch(cleanComplexId);
        const startEntityEpoch = sharedEntityStore.getCollectionEpoch(
          cleanComplexId,
          BOOKINGS_COLLECTION_NAME
        );

        const docRef = adapter.doc(adapter.db, BOOKINGS_COLLECTION_NAME, cleanBookingId);
        const snap = await adapter.getDoc(docRef);
        throwIfAborted(ctx.signal);
        if (!snap.exists()) {
          if (getComplexCacheEpoch(cleanComplexId) === startWriteEpoch) {
            sharedEntityStore.deleteEntity(
              cleanComplexId,
              BOOKINGS_COLLECTION_NAME,
              cleanBookingId,
              'not_found_on_point_lookup'
            );
          }
          return null;
        }

        const rawData = snap.data() as Record<string, any> | undefined;
        const docComplexId = String(rawData?.complexId ?? '').trim();
        if (!docComplexId || docComplexId !== cleanComplexId) {
          throw new BookingQueryError(
            `La reserva "${cleanBookingId}" no pertenece al complejo "${cleanComplexId}".`,
            {
              code: 'complex-mismatch',
              operation: 'fetch_by_id',
              complexId: cleanComplexId,
              bookingId: cleanBookingId,
            }
          );
        }

        const rawRecord: BookingRawRecord = { id: snap.id, ...rawData };
        if (getComplexCacheEpoch(cleanComplexId) === startWriteEpoch) {
          sharedEntityStore.upsertEntity({
            complexId: cleanComplexId,
            collection: BOOKINGS_COLLECTION_NAME,
            documentId: cleanBookingId,
            data: rawRecord,
            provenance: 'point_lookup',
            fidelity: 'raw',
            representation: 'firestore_raw',
            updatedAtMs: requestStartedAtMs,
            expectedEpoch: startEntityEpoch,
          });
        }
        return rawRecord;
      },
    });

    throwIfAborted(options?.signal);
    return rawResult ? formatBookingToMatch(rawResult, options?.users) : null;
  } catch (err) {
    if ((err as any)?.name === 'AbortError') throw err;
    throw toBookingQueryError(err, {
      operation: 'fetch_by_id',
      complexId: cleanComplexId,
      bookingId: cleanBookingId,
    });
  }
}

interface InternalRangeFetchPayload {
  rawDocs: BookingRawRecord[];
  receivedAtMs: number;
}

async function queryCanonicalRangeRawDocs(params: {
  adapter: BookingQueryAdapter;
  complexId: string;
  range: BookingQueryDateRange;
}): Promise<BookingRawRecord[]> {
  const { adapter, complexId, range } = params;
  const colRef = adapter.collection(adapter.db, BOOKINGS_COLLECTION_NAME);
  const rangeQuery = adapter.query(
    colRef,
    adapter.where('complexId', '==', complexId),
    adapter.where('date', '>=', range.startDate),
    adapter.where('date', '<=', range.endDate)
  );
  const snap = await adapter.getDocs(rangeQuery);
  return filterCanonicalBookingDocsForRange(snap.docs, complexId, range);
}

/**
 * Consulta puntual acotada a `(complexId, startDate..endDate)` sobre el campo canónico `date`.
 *
 * - Reutiliza caché en memoria cuando `coverage.isComplete === true` (0 lecturas Firestore).
 * - En cobertura `partial`, consulta únicamente `coverage.missingRanges` y combina con los segmentos
 *   frescos (incluidos listeners activos) respetando prioridad y deduplicación por `id`.
 * - Deduplica solicitudes equivalentes concurrentes en vuelo sobre el mismo adaptador con
 *   cancelación independiente por consumidor.
 * - Almacena snapshot pasivo en `EntityStore` + `QueryPageStore` sin abrir listeners persistentes.
 * - Propaga `BookingQueryError` sin degradar a escaneos completos.
 */
export async function fetchBookingsInDateRange(
  complexId: string,
  startDate: string,
  endDate: string,
  options?: FetchBookingsInDateRangeOptions
): Promise<FetchBookingsInDateRangeResult> {
  const cleanComplexId = assertValidComplexId(complexId, 'fetch_page');
  const range = assertValidDateRange(startDate, endDate, 'fetch_page', cleanComplexId);
  throwIfAborted(options?.signal);

  let partialMissingRanges: BookingQueryDateRange[] | null = null;
  if (!options?.forceRefresh) {
    const cached = getCachedBookingsCoveringRange(cleanComplexId, range.startDate, range.endDate, {
      users: options?.users,
      freshnessTtlMs: options?.freshnessTtlMs,
    });
    if (cached.coverage.isComplete) {
      return {
        bookings: cached.bookings,
        coverage: cached.coverage,
        fromCache: true,
        receivedAtMs: cached.coverage.retainedAtMs ?? Date.now(),
        rawDocCount: cached.bookings.length,
      };
    }
    if (cached.coverage.status === 'partial' && cached.coverage.missingRanges.length > 0) {
      partialMissingRanges = cached.coverage.missingRanges;
    }
  }

  const adapter = options?.adapter ?? defaultBookingQueryAdapter;
  const rangeKey = `booking_range::${buildBookingRangeKey(cleanComplexId, range.startDate, range.endDate)}`;

  try {
    const payload = await sharedInFlightCoordinator.run<InternalRangeFetchPayload>({
      scope: adapter,
      key: rangeKey,
      signal: options?.signal,
      forceNew: options?.forceRefresh,
      abortMessage: 'Consulta de reservas cancelada.',
      task: async (ctx) => {
        const requestStartedAtMs = Date.now();
        const startEpoch = getComplexCacheEpoch(cleanComplexId);
        const startEntityEpoch = sharedEntityStore.getCollectionEpoch(
          cleanComplexId,
          BOOKINGS_COLLECTION_NAME
        );

        if (partialMissingRanges && partialMissingRanges.length > 0) {
          const gapResults = await Promise.all(
            partialMissingRanges.map(async (gapRange) => ({
              gapRange,
              rawDocs: await queryCanonicalRangeRawDocs({
                adapter,
                complexId: cleanComplexId,
                range: gapRange,
              }),
            }))
          );
          throwIfAborted(ctx.signal);
          const epochUnchanged = getComplexCacheEpoch(cleanComplexId) === startEpoch;
          if (epochUnchanged) {
            for (const { gapRange, rawDocs: gapDocs } of gapResults) {
              storeRetainedRangeSnapshot({
                complexId: cleanComplexId,
                range: gapRange,
                rawDocs: gapDocs,
                retainedAtMs: requestStartedAtMs,
                expectedEpoch: startEpoch,
                expectedEntityEpoch: startEntityEpoch,
              });
            }
            const merged = getCachedRawBookingsCoveringRange(
              cleanComplexId,
              range.startDate,
              range.endDate,
              {
                freshnessTtlMs: options?.freshnessTtlMs,
                nowMs: requestStartedAtMs,
              }
            );
            if (merged.coverage.isComplete) {
              return {
                rawDocs: merged.rawRecords,
                receivedAtMs: requestStartedAtMs,
              };
            }
          }
        }

        const rawDocs = await queryCanonicalRangeRawDocs({
          adapter,
          complexId: cleanComplexId,
          range,
        });
        throwIfAborted(ctx.signal);
        const receivedAtMs = Date.now();
        storeRetainedRangeSnapshot({
          complexId: cleanComplexId,
          range,
          rawDocs,
          retainedAtMs: requestStartedAtMs,
          expectedEpoch: startEpoch,
          expectedEntityEpoch: startEntityEpoch,
        });
        return { rawDocs, receivedAtMs };
      },
    });

    throwIfAborted(options?.signal);

    const bookings = payload.rawDocs.map((raw) => formatBookingToMatch(raw, options?.users));

    return {
      bookings,
      coverage: {
        status: 'complete',
        isComplete: true,
        freshness: 'fresh',
        source: 'firestore_query',
        hasActiveListener: false,
        requestedRange: { ...range },
        coveredRanges: [{ ...range }],
        missingRanges: [],
        queriedField: 'date',
        excludesLegacyWithoutDate: true,
        legacyLimitationReason: LEGACY_DATE_LIMITATION_REASON,
        retainedAtMs: payload.receivedAtMs,
      },
      fromCache: false,
      receivedAtMs: payload.receivedAtMs,
      rawDocCount: bookings.length,
    };
  } catch (err) {
    if ((err as any)?.name === 'AbortError') throw err;
    throw toBookingQueryError(err, {
      operation: 'fetch_page',
      complexId: cleanComplexId,
      range,
    });
  }
}
