import {
  Timestamp,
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
  instrumentedGetDoc,
  instrumentedGetDocs,
  instrumentedOnSnapshot,
  readTelemetry,
  sharedEntityStore,
  sharedInFlightCoordinator,
  sharedQueryPageStore,
} from '../../shared/data';
import {
  addDaysToYmd,
  classifyBookingTemporalState,
  isValidYmd,
  normalizeComplexSchedule,
  type NormalizedComplexSchedule,
} from '../../shared/temporal';
import {
  isBookingCancelledStatus,
  resolveExistingBookingTemporal,
} from '../bookingLockProtocol';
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
  type AgendaSectionCursor,
  type AgendaSectionKey,
  type BookingPageCursor,
  type BookingQueryAdapter,
  type BookingQueryDateRange,
  type BookingRawRecord,
  type FetchAgendaSectionPageParams,
  type FetchAgendaSectionPageResult,
  type FetchBookingByIdOptions,
  type FetchBookingsInDateRangeOptions,
  type FetchBookingsInDateRangeResult,
  type FetchBookingsPageParams,
  type FetchBookingsPageResult,
  type PrefetchAgendaRecentWindowParams,
  type PrefetchAgendaRecentWindowResult,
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
  timestampFromMillis: (ms: number) => Timestamp.fromMillis(ms),
  getDoc: ((ref: any) =>
    instrumentedGetDoc(ref, {
      module: 'bookings',
      operation: 'bookings_get_doc',
      collection: BOOKINGS_COLLECTION_NAME,
    })) as BookingQueryAdapter['getDoc'],
  getDocs: ((q: any) =>
    instrumentedGetDocs(q, {
      module: 'bookings',
      operation: 'bookings_get_docs',
      collection: BOOKINGS_COLLECTION_NAME,
    })) as BookingQueryAdapter['getDocs'],
  onSnapshot: ((q: any, onNext: any, onError?: any) =>
    instrumentedOnSnapshot(q, onNext, onError, {
      module: 'bookings',
      operation: 'bookings_on_snapshot',
      collection: BOOKINGS_COLLECTION_NAME,
    })) as BookingQueryAdapter['onSnapshot'],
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

/**
 * Carga por lotes de hasta 10 IDs (`documentId() in [...]`) consultando primero `sharedEntityStore`
 * para resolver con 0 lecturas las reservas ya presentes en memoria y validando aislamiento por `complexId`.
 */
export async function fetchBookingsByIds(
  complexId: string,
  bookingIds: ReadonlyArray<string>,
  options?: FetchBookingByIdOptions
): Promise<{
  rawDocs: BookingRawRecord[];
  bookings: Match[];
  docsRead: number;
  queriesExecuted: number;
}> {
  const cleanComplexId = assertValidComplexId(complexId, 'fetch_by_id');
  throwIfAborted(options?.signal);

  const uniqueIds = Array.from(
    new Set(
      (bookingIds || [])
        .map((id) => String(id ?? '').trim())
        .filter((id) => Boolean(id))
    )
  ).sort();

  if (uniqueIds.length === 0) {
    return { rawDocs: [], bookings: [], docsRead: 0, queriesExecuted: 0 };
  }

  const rawById = new Map<string, BookingRawRecord>();
  const missingIds: string[] = [];
  const ttlMs = options?.freshnessTtlMs ?? DEFAULT_BOOKING_CACHE_TTL_MS;

  for (const bid of uniqueIds) {
    if (!options?.forceRefresh && options?.useCache !== false) {
      const cachedRaw = sharedEntityStore.getEntity<BookingRawRecord>(
        cleanComplexId,
        BOOKINGS_COLLECTION_NAME,
        bid,
        {
          freshnessTtlMs: ttlMs,
          minFidelity: 'raw',
          allowStale: false,
        }
      );
      if (cachedRaw) {
        rawById.set(bid, cachedRaw);
        continue;
      }
    }
    missingIds.push(bid);
  }

  if (rawById.size > 0) {
    readTelemetry.recordCacheHit({
      module: 'bookings',
      operation: 'fetch_bookings_by_ids',
      collection: BOOKINGS_COLLECTION_NAME,
      docsReturned: rawById.size,
      complexId: cleanComplexId,
    });
  }

  let docsRead = 0;
  let queriesExecuted = 0;

  if (missingIds.length > 0) {
    const adapter = options?.adapter ?? defaultBookingQueryAdapter;
    const dedupeKey = `bookings_by_ids::${cleanComplexId}::${missingIds.join(',')}`;

    const fetched = await sharedInFlightCoordinator.run<{
      docs: BookingRawRecord[];
      docsRead: number;
      queriesExecuted: number;
    }>({
      scope: adapter,
      key: dedupeKey,
      signal: options?.signal,
      forceNew: options?.forceRefresh,
      abortMessage: 'Consulta por lotes de reservas cancelada.',
      task: async (ctx) => {
        const requestStartedAtMs = Date.now();
        const startWriteEpoch = getComplexCacheEpoch(cleanComplexId);
        const startEntityEpoch = sharedEntityStore.getCollectionEpoch(
          cleanComplexId,
          BOOKINGS_COLLECTION_NAME
        );
        const colRef = adapter.collection(adapter.db, BOOKINGS_COLLECTION_NAME);
        const docIdField =
          typeof adapter.documentId === 'function' ? adapter.documentId() : null;

        const collected = new Map<string, BookingRawRecord>();
        let batchDocsRead = 0;
        let batchQueries = 0;

        for (let i = 0; i < missingIds.length; i += 10) {
          throwIfAborted(ctx.signal);
          const chunk = missingIds.slice(i, i + 10);
          let loadedByIn = false;

          if (docIdField) {
            try {
              batchQueries += 1;
              const q = adapter.query(
                colRef,
                adapter.where('complexId', '==', cleanComplexId),
                adapter.where(docIdField as any, 'in', chunk)
              );
              const snap = await adapter.getDocs(q);
              throwIfAborted(ctx.signal);
              batchDocsRead += snap.docs.length;
              for (const d of snap.docs) {
                const rawData = typeof d.data === 'function' ? d.data() : undefined;
                if (!rawData || typeof rawData !== 'object') continue;
                if (String(rawData.complexId ?? '').trim() !== cleanComplexId) continue;
                collected.set(String(d.id).trim(), { id: String(d.id).trim(), ...rawData });
              }
              loadedByIn = true;
            } catch (inErr: any) {
              if (inErr?.name === 'AbortError') throw inErr;
              // Fallback puntual por getDoc si el adapter/entorno no soporta `documentId() in [...]`
              loadedByIn = false;
            }
          }

          if (!loadedByIn) {
            const pointSnaps = await Promise.all(
              chunk.map(async (bid) => {
                batchQueries += 1;
                const snap = await adapter.getDoc(adapter.doc(adapter.db, BOOKINGS_COLLECTION_NAME, bid));
                return { bid, snap };
              })
            );
            throwIfAborted(ctx.signal);
            for (const { bid, snap } of pointSnaps) {
              if (!snap.exists()) continue;
              batchDocsRead += 1;
              const rawData = snap.data() as Record<string, any> | undefined;
              if (!rawData || typeof rawData !== 'object') continue;
              if (String(rawData.complexId ?? '').trim() !== cleanComplexId) continue;
              collected.set(String(snap.id || bid).trim(), {
                id: String(snap.id || bid).trim(),
                ...rawData,
              });
            }
          }
        }

        const docs = Array.from(collected.values());
        if (getComplexCacheEpoch(cleanComplexId) === startWriteEpoch) {
          for (const rawRecord of docs) {
            sharedEntityStore.upsertEntity({
              complexId: cleanComplexId,
              collection: BOOKINGS_COLLECTION_NAME,
              documentId: rawRecord.id,
              data: rawRecord,
              provenance: 'point_lookup',
              fidelity: 'raw',
              representation: 'firestore_raw',
              updatedAtMs: requestStartedAtMs,
              expectedEpoch: startEntityEpoch,
            });
          }
        }

        return {
          docs,
          docsRead: batchDocsRead,
          queriesExecuted: batchQueries,
        };
      },
    });

    docsRead = fetched.docsRead;
    queriesExecuted = fetched.queriesExecuted;
    for (const raw of fetched.docs) {
      rawById.set(raw.id, raw);
    }
  }

  const rawDocs = Array.from(rawById.values());
  return {
    rawDocs,
    bookings: rawDocs.map((raw) => formatBookingToMatch(raw, options?.users)),
    docsRead,
    queriesExecuted,
  };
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
      operation: 'fetch_range',
      complexId: cleanComplexId,
      range,
    });
  }
}

const CANCELLED_STATUS_FILTER_VALUES = ['cancelado', 'cancelled', 'canceled'] as const;
const PLAYED_STATUS_FILTER_VALUES = ['jugado', 'completed'] as const;
const MAX_AGENDA_SECTION_STEP_BATCHES = 50;
export const AGENDA_RECENT_WINDOW_CAP = 80;

function resolveSectionDirection(section: AgendaSectionKey): 'asc' | 'desc' {
  return section === 'jugados' || section === 'cancelados' ? 'desc' : 'asc';
}

function classifyRawBookingToAgendaSection(
  raw: BookingRawRecord,
  schedule: NormalizedComplexSchedule,
  nowMs: number
): { section: AgendaSectionKey; startAtMs: number | null } {
  const status = String(raw.status || '').toLowerCase().trim();
  let temporal = resolveExistingBookingTemporal(raw, schedule);
  if (!temporal.valid && temporal.reason === 'MISSING_END_OR_DURATION') {
    temporal = resolveExistingBookingTemporal({ ...raw, durationMinutes: 60 }, schedule);
  }

  if (temporal.isCancelled || isBookingCancelledStatus(status)) {
    return { section: 'cancelados', startAtMs: temporal.startAtMs };
  }
  if (status === 'jugado' || status === 'completed') {
    return { section: 'jugados', startAtMs: temporal.startAtMs };
  }

  const temporalClass = classifyBookingTemporalState(temporal, nowMs, schedule);
  if (temporalClass === 'en_juego') {
    return { section: 'en_juego', startAtMs: temporal.startAtMs };
  }
  if (temporalClass === 'proximo') {
    return { section: 'proximos', startAtMs: temporal.startAtMs };
  }
  return { section: 'jugados', startAtMs: temporal.startAtMs };
}

function compareAgendaSectionRawRecords(
  a: BookingRawRecord,
  b: BookingRawRecord,
  section: AgendaSectionKey,
  schedule: NormalizedComplexSchedule
): number {
  const aStart = classifyRawBookingToAgendaSection(a, schedule, 0).startAtMs ?? 0;
  const bStart = classifyRawBookingToAgendaSection(b, schedule, 0).startAtMs ?? 0;
  const diff =
    section === 'en_juego' || section === 'proximos' ? aStart - bStart : bStart - aStart;
  if (diff !== 0) return diff;
  const aId = String(a.id);
  const bId = String(b.id);
  return aId < bId ? -1 : aId > bId ? 1 : 0;
}

function buildAgendaSectionDescriptor(params: {
  complexId: string;
  section: AgendaSectionKey;
  todayYmd: string;
  timeZone: string;
  pageSize: number;
}) {
  return {
    complexId: params.complexId,
    collection: BOOKINGS_COLLECTION_NAME,
    namespace: BOOKING_QUERY_NAMESPACES.AGENDA_SECTION,
    filters: {
      section: params.section,
      todayYmd: params.todayYmd,
      timeZone: params.timeZone,
    },
    sort: [{ field: 'date', direction: resolveSectionDirection(params.section) }],
    pageSize: params.pageSize,
  };
}

function assertValidAgendaSectionCursor(
  cursor: unknown,
  complexId: string,
  section: AgendaSectionKey,
  todayYmd: string
): AgendaSectionCursor | null {
  if (cursor === undefined || cursor === null) return null;
  const candidate = cursor as Partial<AgendaSectionCursor>;
  if (
    !candidate ||
    typeof candidate !== 'object' ||
    candidate.complexId !== complexId ||
    candidate.section !== section ||
    candidate.todayYmd !== todayYmd ||
    typeof candidate.exhausted !== 'boolean' ||
    !Array.isArray(candidate.bufferedDocs)
  ) {
    throw new BookingQueryError(
      `Cursor de sección de Agenda inválido para "${section}" en complejo "${complexId}".`,
      {
        code: candidate?.complexId && candidate.complexId !== complexId ? 'complex-mismatch' : 'invalid-argument',
        operation: 'fetch_page',
        complexId,
      }
    );
  }
  if (candidate.docCursor) {
    assertValidPageCursor(candidate.docCursor, complexId, {}, 'fetch_page');
  }
  return candidate as AgendaSectionCursor;
}

export interface CachedAgendaSectionQuerySnapshot {
  section: AgendaSectionKey;
  items: Match[];
  rawRecords: BookingRawRecord[];
  nextCursor: AgendaSectionCursor | null;
  hasMore: boolean;
  pagesLoaded: number;
  completeness: 'none' | 'partial' | 'complete' | 'stale';
}

/**
 * Restaura todas las páginas y el cursor acumulado de una sección independiente de Vista Lista
 * desde `QueryPageStore` + `EntityStore` con 0 lecturas de Firestore mientras siga fresca.
 */
export function getCachedAgendaSectionQuery(params: {
  complexId: string;
  section: AgendaSectionKey;
  todayYmd: string;
  timeZone?: string;
  schedule?: NormalizedComplexSchedule;
  pageSize: number;
  users?: User[];
  freshnessTtlMs?: number;
  nowMs?: number;
}): CachedAgendaSectionQuerySnapshot | null {
  const cleanComplexId = assertValidComplexId(params.complexId, 'cache_lookup');
  const resolvedSchedule = params.schedule
    ? normalizeComplexSchedule(params.schedule)
    : normalizeComplexSchedule(params.timeZone);
  const descriptor = buildAgendaSectionDescriptor({
    complexId: cleanComplexId,
    section: params.section,
    todayYmd: params.todayYmd,
    timeZone: resolvedSchedule.timeZone,
    pageSize: params.pageSize,
  });

  const entry = sharedQueryPageStore.findQuery<AgendaSectionCursor>(descriptor);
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
    section: params.section,
    items: strictRes.items.map((raw) => formatBookingToMatch(raw, params.users, resolvedSchedule)),
    rawRecords: strictRes.items,
    nextCursor: entry.hasMore ? entry.nextCursor : null,
    hasMore: entry.hasMore,
    pagesLoaded: entry.pages.length,
    completeness: entry.completeness,
  };
}

/**
 * Precarga de forma coordinada y acotada la ventana operativa reciente `[hoy - 1, hoy + 1]`
 * (máximo `AGENDA_RECENT_WINDOW_CAP` docs) para que `en_juego`, `proximos` y `jugados`
 * compartan una única lectura en frío o reutilicen la cobertura de Calendario con 0 lecturas.
 */
export async function prefetchAgendaRecentWindow(
  params: PrefetchAgendaRecentWindowParams
): Promise<PrefetchAgendaRecentWindowResult> {
  const cleanComplexId = assertValidComplexId(params?.complexId, 'fetch_range');
  const todayYmd = String(params?.todayYmd || '').trim();
  if (!isValidYmd(todayYmd)) {
    throw new BookingQueryError(`Fecha todayYmd inválida: "${todayYmd}".`, {
      code: 'invalid-argument',
      operation: 'fetch_range',
      complexId: cleanComplexId,
    });
  }

  const minRecentYmd = addDaysToYmd(todayYmd, -1);
  const maxRecentYmd = addDaysToYmd(todayYmd, 1);
  const range: BookingQueryDateRange = {
    startDate: minRecentYmd,
    endDate: maxRecentYmd,
  };
  throwIfAborted(params?.signal);

  if (!params?.forceRefresh) {
    const cached = getCachedRawBookingsCoveringRange(
      cleanComplexId,
      minRecentYmd,
      maxRecentYmd,
      {
        freshnessTtlMs: params?.freshnessTtlMs,
        includeStaleData: false,
      }
    );
    if (cached.coverage.isComplete) {
      return {
        covered: true,
        rawDocs: cached.rawRecords,
        fromCache: true,
        docsRead: 0,
      };
    }
  }

  const adapter = params?.adapter ?? defaultBookingQueryAdapter;
  const dedupeKey = `agenda_recent_window::${cleanComplexId}::${minRecentYmd}::${maxRecentYmd}`;

  return sharedInFlightCoordinator.run({
    scope: adapter,
    key: dedupeKey,
    signal: params?.signal,
    forceNew: Boolean(params?.forceRefresh),
    abortMessage: 'Precarga de ventana reciente de Agenda cancelada.',
    task: async (ctx) => {
      if (!params?.forceRefresh) {
        const cachedInside = getCachedRawBookingsCoveringRange(
          cleanComplexId,
          minRecentYmd,
          maxRecentYmd,
          {
            freshnessTtlMs: params?.freshnessTtlMs,
            includeStaleData: false,
          }
        );
        if (cachedInside.coverage.isComplete) {
          return {
            covered: true,
            rawDocs: cachedInside.rawRecords,
            fromCache: true,
            docsRead: 0,
          };
        }
      }

      const requestStartedAtMs = Date.now();
      const startEpoch = getComplexCacheEpoch(cleanComplexId);
      const startEntityEpoch = sharedEntityStore.getCollectionEpoch(
        cleanComplexId,
        BOOKINGS_COLLECTION_NAME
      );

      const colRef = adapter.collection(adapter.db, BOOKINGS_COLLECTION_NAME);
      const q = adapter.query(
        colRef,
        adapter.where('complexId', '==', cleanComplexId),
        adapter.where('date', '>=', minRecentYmd),
        adapter.where('date', '<=', maxRecentYmd),
        adapter.orderBy('date', 'asc'),
        adapter.limit(AGENDA_RECENT_WINDOW_CAP + 1)
      );
      const snap = await adapter.getDocs(q);
      throwIfAborted(ctx.signal);

      if (snap.docs.length > AGENDA_RECENT_WINDOW_CAP) {
        return {
          covered: false,
          rawDocs: [],
          fromCache: false,
          docsRead: snap.docs.length,
        };
      }

      const rawDocs: BookingRawRecord[] = [];
      for (const docSnap of snap.docs) {
        const data = typeof docSnap.data === 'function' ? docSnap.data() : undefined;
        if (!data || typeof data !== 'object') continue;
        if (String(data.complexId ?? '').trim() !== cleanComplexId) continue;
        const canonicalDate = extractCanonicalBookingDate(data);
        if (!canonicalDate) continue;
        rawDocs.push({ id: docSnap.id, ...data });
      }

      storeRetainedRangeSnapshot({
        complexId: cleanComplexId,
        range,
        rawDocs,
        retainedAtMs: requestStartedAtMs,
        expectedEpoch: startEpoch,
        expectedEntityEpoch: startEntityEpoch,
      });

      return {
        covered: true,
        rawDocs,
        fromCache: false,
        docsRead: snap.docs.length,
      };
    },
  });
}

async function executeSingleOrderedBatchWithBoundaryCompletion(params: {
  adapter: BookingQueryAdapter;
  colRef: ReturnType<BookingQueryAdapter['collection']>;
  baseConstraints: any[];
  direction: 'asc' | 'desc';
  docCursor: BookingPageCursor | null;
  batchLimit: number;
  signal: AbortSignal;
}): Promise<{
  snaps: any[];
  nextDocCursor: BookingPageCursor | null;
  streamExhausted: boolean;
  docsRead: number;
  peekSnap?: any;
  ranBoundaryTail: boolean;
}> {
  const { adapter, colRef, baseConstraints, direction, docCursor, batchLimit, signal } = params;
  const constraints: any[] = [
    ...baseConstraints,
    adapter.orderBy('date', direction),
    ...(docCursor ? [adapter.startAfter(docCursor)] : []),
    adapter.limit(batchLimit + 1),
  ];

  const snap = await adapter.getDocs(adapter.query(colRef, ...constraints));
  throwIfAborted(signal);

  let docsRead = snap.docs.length;
  const streamHasMore = snap.docs.length > batchLimit;
  const batchSnaps = streamHasMore ? snap.docs.slice(0, batchLimit) : snap.docs;

  if (batchSnaps.length === 0) {
    return {
      snaps: [],
      nextDocCursor: docCursor,
      streamExhausted: true,
      docsRead,
      ranBoundaryTail: false,
    };
  }

  const collectedSnaps = [...batchSnaps];
  let lastConsumedSnap = batchSnaps[batchSnaps.length - 1];
  const peekSnap = streamHasMore ? snap.docs[batchLimit] : undefined;

  if (docCursor && String(lastConsumedSnap.id) === String((docCursor as any).id)) {
    return {
      snaps: [],
      nextDocCursor: docCursor,
      streamExhausted: true,
      docsRead,
      ranBoundaryTail: false,
    };
  }

  const lastData = typeof lastConsumedSnap.data === 'function' ? lastConsumedSnap.data() : undefined;
  const boundaryDate = lastData ? extractCanonicalBookingDate(lastData) : null;
  const peekData =
    peekSnap && typeof peekSnap.data === 'function' ? peekSnap.data() : undefined;
  const peekDate = peekData ? extractCanonicalBookingDate(peekData) : null;

  let streamExhausted = !streamHasMore;
  let ranBoundaryTail = false;

  // Si el corte de batch partió un mismo día (empate por __name__), completamos
  // todos los documentos restantes de esa fecha límite para ordenar exactamente por startAtMs.
  if (streamHasMore && boundaryDate && peekSnap && peekDate === boundaryDate) {
    ranBoundaryTail = true;
    collectedSnaps.push(peekSnap);
    lastConsumedSnap = peekSnap;

    const tailBatchSize = Math.max(4, Math.min(batchLimit, 8));
    let tailDone = false;
    let tailGuard = 0;

    while (!tailDone && tailGuard < 40) {
      tailGuard += 1;
      const tailConstraints: any[] = [
        ...baseConstraints,
        adapter.orderBy('date', direction),
        adapter.startAfter(lastConsumedSnap),
        adapter.limit(tailBatchSize),
      ];
      const tailSnap = await adapter.getDocs(adapter.query(colRef, ...tailConstraints));
      throwIfAborted(signal);
      docsRead += tailSnap.docs.length;

      if (tailSnap.docs.length === 0) {
        tailDone = true;
        streamExhausted = true;
        break;
      }

      let crossedNextDate = false;
      for (const s of tailSnap.docs) {
        const sData = typeof s.data === 'function' ? s.data() : undefined;
        const sDate = sData ? extractCanonicalBookingDate(sData) : null;
        if (sDate !== boundaryDate) {
          crossedNextDate = true;
          streamExhausted = false;
          tailDone = true;
          break;
        }
        collectedSnaps.push(s);
        lastConsumedSnap = s;
      }

      if (!crossedNextDate && tailSnap.docs.length < tailBatchSize) {
        tailDone = true;
        streamExhausted = true;
      }
    }
  }

  return {
    snaps: collectedSnaps,
    nextDocCursor: lastConsumedSnap,
    streamExhausted,
    docsRead,
    peekSnap: ranBoundaryTail ? undefined : peekSnap,
    ranBoundaryTail,
  };
}

/**
 * Paginación real e independiente por sección para la Vista Lista de Agenda (`en_juego`, `proximos`,
 * `jugados`, `cancelados`) en bloques de 10 documentos usando `startAfter(DocumentSnapshot)` y `limit(pageSize + 1)`,
 * respetando exactamente la clasificación y ordenamiento cronológico existente y evitando cortes mid-día por `__name__`.
 */
export async function fetchAgendaSectionPage(
  params: FetchAgendaSectionPageParams
): Promise<FetchAgendaSectionPageResult> {
  const cleanComplexId = assertValidComplexId(params?.complexId, 'fetch_page');
  const section = params?.section;
  if (
    section !== 'en_juego' &&
    section !== 'proximos' &&
    section !== 'jugados' &&
    section !== 'cancelados'
  ) {
    throw new BookingQueryError(`Sección de Agenda inválida: "${String(section)}".`, {
      code: 'invalid-argument',
      operation: 'fetch_page',
      complexId: cleanComplexId,
    });
  }

  const schedule = normalizeComplexSchedule(params?.schedule);
  const pageSize = assertValidPageSize(params?.pageSize, 'fetch_page', cleanComplexId);
  const todayYmd = String(params?.todayYmd || '').trim();
  const nowMs = params?.nowMs ?? Date.now();
  const validCursor = assertValidAgendaSectionCursor(params?.cursor, cleanComplexId, section, todayYmd);
  throwIfAborted(params?.signal);

  const descriptor = buildAgendaSectionDescriptor({
    complexId: cleanComplexId,
    section,
    todayYmd,
    timeZone: schedule.timeZone,
    pageSize,
  });

  if (params?.useCache === true && !params?.forceRefresh && !validCursor) {
    const existing = sharedQueryPageStore.findQuery<AgendaSectionCursor>(descriptor);
    if (
      existing &&
      existing.pages.length > 0 &&
      sharedQueryPageStore.isFresh(existing, {
        freshnessTtlMs: params?.freshnessTtlMs ?? DEFAULT_BOOKING_CACHE_TTL_MS,
      })
    ) {
      const strictPagesRes = sharedQueryPageStore.resolvePagesStrict<
        BookingRawRecord,
        AgendaSectionCursor
      >(existing.queryKey, {
        allowStale: false,
        minFidelity: 'raw',
      });
      const firstPage = strictPagesRes.pages[0];
      if (firstPage && strictPagesRes.isIntact && firstPage.items.length === firstPage.docIds.length) {
        return {
          section,
          items: firstPage.items.map((raw) => formatBookingToMatch(raw, params?.users, schedule)),
          rawRecords: firstPage.items,
          nextCursor: firstPage.hasMore ? firstPage.cursor : null,
          hasMore: firstPage.hasMore,
          pageSize,
          rawDocCount: firstPage.rawDocCount,
          fromCache: true,
        };
      }
    }
  }

  const adapter = params?.adapter ?? defaultBookingQueryAdapter;
  const cursorMarker = validCursor
    ? `${String((validCursor.docCursor as any)?.id ?? 'none')}:${validCursor.exhausted ? 1 : 0}:${validCursor.bufferedDocs.length}:${validCursor.minDateBound ?? ''}:${validCursor.maxDateBound ?? ''}:${validCursor.phase ?? ''}`
    : 'first_page';
  const dedupeKey = `${sharedQueryPageStore.buildKey(descriptor)}::${cursorMarker}`;

  try {
    const payload = await sharedInFlightCoordinator.run<{
      rawRecords: BookingRawRecord[];
      nextCursor: AgendaSectionCursor | null;
      hasMore: boolean;
      rawDocCount: number;
    }>({
      scope: adapter,
      key: dedupeKey,
      signal: params?.signal,
      forceNew: params?.forceRefresh,
      abortMessage: 'Consulta paginada por sección de Agenda cancelada.',
      task: async (ctx) => {
        const requestStartedAtMs = Date.now();
        const startEpoch = getComplexCacheEpoch(cleanComplexId);
        const startEntityEpoch = sharedEntityStore.getCollectionEpoch(
          cleanComplexId,
          BOOKINGS_COLLECTION_NAME
        );

        let docCursor: BookingPageCursor | null = validCursor ? validCursor.docCursor : null;
        let exhausted = validCursor ? validCursor.exhausted : false;
        const bufferedQueue: BookingRawRecord[] = validCursor
          ? [...validCursor.bufferedDocs]
          : [];

        const minRecentYmd = addDaysToYmd(todayYmd, -1);
        const maxRecentYmd = addDaysToYmd(todayYmd, 1);

        let minDateBound: string | undefined = validCursor?.minDateBound;
        let maxDateBound: string | undefined = validCursor?.maxDateBound;
        let futurePlayedExhausted = validCursor?.futurePlayedExhausted ?? false;
        let phase: 'future_played' | 'past_window' | undefined = validCursor?.phase;

        const excludeIds = params?.excludeIds ?? new Set<string>();
        const collected: BookingRawRecord[] = [];
        const seenIds = new Set<string>(excludeIds);
        for (const b of bufferedQueue) {
          if (b?.id !== undefined && b?.id !== null) {
            seenIds.add(String(b.id));
          }
        }
        let totalRawDocCount = 0;

        while (collected.length < pageSize && bufferedQueue.length > 0) {
          const buffered = bufferedQueue.shift()!;
          collected.push(buffered);
        }

        const pushMatchedBatchSorted = (matched: BookingRawRecord[]) => {
          if (matched.length === 0) return;
          const combined = [...bufferedQueue, ...matched];
          combined.sort((a, b) => compareAgendaSectionRawRecords(a, b, section, schedule));
          bufferedQueue.length = 0;
          for (const item of combined) {
            if (collected.length < pageSize) {
              collected.push(item);
            } else {
              bufferedQueue.push(item);
            }
          }
        };

        const scopedPrefetch =
          params?.prefetchedRecentWindow &&
          params.prefetchedRecentWindow.complexId === cleanComplexId &&
          params.prefetchedRecentWindow.todayYmd === todayYmd &&
          Array.isArray(params.prefetchedRecentWindow.rawDocs)
            ? params.prefetchedRecentWindow
            : undefined;

        const collectMatchingRecentRecords = (rawDocs: BookingRawRecord[]): BookingRawRecord[] => {
          const matchedRecent: BookingRawRecord[] = [];
          for (const raw of rawDocs) {
            if (!raw || typeof raw !== 'object') continue;
            if (String(raw.complexId ?? '').trim() !== cleanComplexId) continue;
            const canonicalDate = extractCanonicalBookingDate(raw);
            if (!canonicalDate) continue;
            const id = String(raw.id ?? '').trim();
            if (!id || seenIds.has(id)) continue;
            const { section: classified } = classifyRawBookingToAgendaSection(raw, schedule, nowMs);
            if (classified !== section) continue;
            seenIds.add(id);
            matchedRecent.push(raw);
          }
          return matchedRecent;
        };

        const consumeRecentWindowFromCache = (): boolean => {
          if (scopedPrefetch) {
            if (!scopedPrefetch.covered) return false;
            pushMatchedBatchSorted(collectMatchingRecentRecords(scopedPrefetch.rawDocs));
            return true;
          }
          if (params?.forceRefresh) return false;
          const cachedRecent = getCachedRawBookingsCoveringRange(
            cleanComplexId,
            minRecentYmd,
            maxRecentYmd,
            {
              freshnessTtlMs: params?.freshnessTtlMs,
              includeStaleData: false,
            }
          );
          if (!cachedRecent.coverage.isComplete) return false;

          pushMatchedBatchSorted(collectMatchingRecentRecords(cachedRecent.rawRecords));
          return true;
        };

        // Paso 1 para secciones activas: reutilizar la ventana reciente [hoy-1, hoy+1]
        // si ya fue precargada; si no, realizar la precarga habitual.
        if (!validCursor && !exhausted) {
          if (section === 'en_juego') {
            const recentWin =
              params?.prefetchedRecentWindow ??
              (await prefetchAgendaRecentWindow({
                complexId: cleanComplexId,
                todayYmd,
                schedule,
                forceRefresh: params?.forceRefresh,
                freshnessTtlMs: params?.freshnessTtlMs,
                signal: ctx.signal,
                adapter,
              }));

            totalRawDocCount += recentWin.docsRead;
            if (recentWin.covered) {
              const matchedRecent: BookingRawRecord[] = [];
              for (const raw of recentWin.rawDocs) {
                const id = String(raw?.id ?? '').trim();
                if (!id || seenIds.has(id)) continue;
                const { section: classified } = classifyRawBookingToAgendaSection(
                  raw,
                  schedule,
                  forceRefresh: params?.forceRefresh,
                  freshnessTtlMs: params?.freshnessTtlMs,
                  signal: ctx.signal,
                  adapter,
                });
            if (!scopedPrefetch) {
              totalRawDocCount += recentWin.docsRead;
            }
            if (recentWin.covered) {
              pushMatchedBatchSorted(collectMatchingRecentRecords(recentWin.rawDocs));
              exhausted = true;
            }
          } else if (section === 'proximos') {
            const covered = consumeRecentWindowFromCache();
            minDateBound = covered ? addDaysToYmd(maxRecentYmd, 1) : minRecentYmd;
          } else if (section === 'jugados') {
            phase = 'future_played';
          }
        }

        const colRef = adapter.collection(adapter.db, BOOKINGS_COLLECTION_NAME);
        let batchesRead = 0;
        let knownMoreAhead = false;

        while (
          !exhausted &&
          batchesRead < MAX_AGENDA_SECTION_STEP_BATCHES &&
          (collected.length < pageSize ||
            (collected.length === pageSize && bufferedQueue.length === 0 && !knownMoreAhead))
        ) {
          batchesRead += 1;

          // Transición de jugados cuando future_played aún no arrancó/terminó
          if (section === 'jugados' && phase === 'future_played' && futurePlayedExhausted) {
            phase = 'past_window';
            docCursor = null;
          }
          if (section === 'jugados' && phase === 'past_window' && maxDateBound === undefined) {
            const covered = consumeRecentWindowFromCache();
            maxDateBound = covered ? addDaysToYmd(minRecentYmd, -1) : maxRecentYmd;
            if (collected.length === pageSize && bufferedQueue.length > 0) {
              break;
            }
          }

          const baseConstraints: any[] = [adapter.where('complexId', '==', cleanComplexId)];
          const direction = resolveSectionDirection(section);

          if (section === 'cancelados') {
            baseConstraints.push(adapter.where('status', 'in', [...CANCELLED_STATUS_FILTER_VALUES]));
          } else if (section === 'jugados') {
            if (phase === 'future_played') {
              baseConstraints.push(adapter.where('status', 'in', [...PLAYED_STATUS_FILTER_VALUES]));
              baseConstraints.push(adapter.where('date', '>', maxRecentYmd));
            } else {
              baseConstraints.push(adapter.where('date', '<=', maxDateBound ?? maxRecentYmd));
            }
          } else if (section === 'proximos') {
            baseConstraints.push(adapter.where('date', '>=', minDateBound ?? minRecentYmd));
          } else {
            baseConstraints.push(adapter.where('date', '>=', minRecentYmd));
            baseConstraints.push(adapter.where('date', '<=', maxRecentYmd));
          }

          const isProbeOnly = collected.length >= pageSize && bufferedQueue.length === 0;
          const effectiveBatchLimit = isProbeOnly ? 1 : pageSize;

          const batchResult = await executeSingleOrderedBatchWithBoundaryCompletion({
            adapter,
            colRef,
            baseConstraints,
            direction,
            docCursor,
            batchLimit: effectiveBatchLimit,
            signal: ctx.signal,
          });

          totalRawDocCount += batchResult.docsRead;
          docCursor = batchResult.nextDocCursor;

          const matchedInBatch: BookingRawRecord[] = [];
          for (const docSnap of batchResult.snaps) {
            const rawData = typeof docSnap.data === 'function' ? docSnap.data() : undefined;
            if (!rawData || typeof rawData !== 'object') continue;
            if (String(rawData.complexId ?? '').trim() !== cleanComplexId) continue;
            const canonicalDate = extractCanonicalBookingDate(rawData);
            if (!canonicalDate) continue;

            const rec: BookingRawRecord = { id: docSnap.id, ...rawData };
            const { section: classified } = classifyRawBookingToAgendaSection(rec, schedule, nowMs);
            if (classified !== section) continue;

            if (seenIds.has(rec.id)) continue;
            seenIds.add(rec.id);
            matchedInBatch.push(rec);
          }

          if (matchedInBatch.length > 0) {
            pushMatchedBatchSorted(matchedInBatch);
          }

          if (batchResult.streamExhausted) {
            if (section === 'jugados' && phase === 'future_played') {
              futurePlayedExhausted = true;
              phase = 'past_window';
              docCursor = null;
              knownMoreAhead = false;
              const covered = consumeRecentWindowFromCache();
              maxDateBound = covered ? addDaysToYmd(minRecentYmd, -1) : maxRecentYmd;
              continue;
            }
            exhausted = true;
            knownMoreAhead = false;
            break;
          }

          // Si ya tenemos exactamente pageSize items y el peekSnap del siguiente día ya pertenece
          // a esta sección, sabemos sin lecturas extra que hay más resultados disponibles.
          if (
            collected.length === pageSize &&
            bufferedQueue.length === 0 &&
            batchResult.peekSnap
          ) {
            const peekData =
              typeof batchResult.peekSnap.data === 'function'
                ? batchResult.peekSnap.data()
                : undefined;
            if (
              peekData &&
              typeof peekData === 'object' &&
              String(peekData.complexId ?? '').trim() === cleanComplexId &&
              extractCanonicalBookingDate(peekData)
            ) {
              const peekRec: BookingRawRecord = { id: batchResult.peekSnap.id, ...peekData };
              const { section: peekSection } = classifyRawBookingToAgendaSection(
                peekRec,
                schedule,
                nowMs
              );
              if (peekSection === section) {
                knownMoreAhead = true;
                break;
              }
            }
          }

          if (bufferedQueue.length > 0 && collected.length >= pageSize) {
            break;
          }
        }

        const hasMore = bufferedQueue.length > 0 || !exhausted;
        const nextCursor: AgendaSectionCursor | null = hasMore
          ? {
              complexId: cleanComplexId,
              section,
              todayYmd,
              docCursor,
              exhausted,
              bufferedDocs: bufferedQueue,
              ...(minDateBound ? { minDateBound } : {}),
              ...(maxDateBound ? { maxDateBound } : {}),
              ...(section === 'jugados' ? { futurePlayedExhausted, phase } : {}),
            }
          : null;

        if (getComplexCacheEpoch(cleanComplexId) === startEpoch) {
          const existingEntry = sharedQueryPageStore.findQuery<AgendaSectionCursor>(descriptor);
          const matchedPrevIdx = validCursor
            ? existingEntry?.pages.findIndex(
                (p) =>
                  p.cursor &&
                  String((p.cursor.docCursor as any)?.id ?? '') ===
                    String((validCursor.docCursor as any)?.id ?? '') &&
                  Boolean(p.cursor.exhausted) === Boolean(validCursor.exhausted) &&
                  p.cursor.bufferedDocs.length === validCursor.bufferedDocs.length &&
                  (p.cursor.minDateBound ?? '') === (validCursor.minDateBound ?? '') &&
                  (p.cursor.maxDateBound ?? '') === (validCursor.maxDateBound ?? '') &&
                  (p.cursor.phase ?? '') === (validCursor.phase ?? '')
              ) ?? -1
            : -1;
          const targetPageIndex = !validCursor
            ? 0
            : matchedPrevIdx >= 0
              ? matchedPrevIdx + 1
              : 1;

          sharedQueryPageStore.appendPage<BookingRawRecord, AgendaSectionCursor>({
            descriptor,
            pageIndex: targetPageIndex,
            docs: collected,
            cursor: nextCursor,
            previousCursor: validCursor ?? null,
            hasMore,
            rawDocCount: totalRawDocCount,
            reset: !validCursor,
            updatedAtMs: requestStartedAtMs,
            expectedEpoch: startEntityEpoch,
            provenance: 'paged_query',
            fidelity: 'raw',
            representation: 'firestore_raw',
            coverage: {
              kind: 'paged_list',
              excludesLegacyWithoutDate: true,
            },
          });
        }

        return {
          rawRecords: collected,
          nextCursor,
          hasMore,
          rawDocCount: totalRawDocCount,
        };
      },
    });

    throwIfAborted(params?.signal);
    return {
      section,
      items: payload.rawRecords.map((raw) => formatBookingToMatch(raw, params?.users, schedule)),
      rawRecords: payload.rawRecords,
      nextCursor: payload.nextCursor,
      hasMore: payload.hasMore,
      pageSize,
      rawDocCount: payload.rawDocCount,
      fromCache: false,
    };
  } catch (err) {
    if ((err as any)?.name === 'AbortError') throw err;
    throw toBookingQueryError(err, {
      operation: 'fetch_page',
      complexId: cleanComplexId,
    });
  }
}
