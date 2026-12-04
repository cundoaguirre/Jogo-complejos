import {
  collection,
  doc,
  getDoc,
  getDocs,
  limit,
  onSnapshot,
  orderBy,
  query,
  startAfter,
  where,
} from 'firebase/firestore';
import { db } from '../firebase';
import type { Match } from '../../types';
import { formatBookingToMatch } from './bookingMapper';
import {
  getCachedBookingsCoveringRange,
  getComplexCacheEpoch,
  registerRangeSubscription,
  storeRetainedRangeSnapshot,
} from './bookingQueryCache';
import {
  BookingQueryError,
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
  getDoc: getDoc as BookingQueryAdapter['getDoc'],
  getDocs: getDocs as BookingQueryAdapter['getDocs'],
  onSnapshot: onSnapshot as BookingQueryAdapter['onSnapshot'],
};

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
 *
 * - Valida parámetros y rangos antes de abrir consultas.
 * - Reutiliza listeners activos equivalentes para `(complexId, startDate, endDate)`.
 * - Libera el listener de Firestore inmediatamente cuando abandona el último suscriptor.
 * - Propaga errores estructurados (`BookingQueryError`) sin degradar a escaneos completos.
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
 *
 * - Usa `orderBy('date', direction)` + cursor `DocumentSnapshot` para evitar duplicados o saltos
 *   incluso cuando múltiples reservas comparten exactamente la misma fecha.
 * - Solicita `limit(pageSize + 1)` para determinar `hasMore` sin lecturas adicionales.
 * - No realiza fallbacks silenciosos a descargas completas si falla la consulta o falta un índice.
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
  const adapter = params?.adapter ?? defaultBookingQueryAdapter;

  try {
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

    const hasMore = snap.docs.length > pageSize;
    const pageDocs = hasMore ? snap.docs.slice(0, pageSize) : snap.docs;
    const nextCursor = hasMore && pageDocs.length > 0 ? pageDocs[pageDocs.length - 1] : null;

    const rawRecords = filterCanonicalBookingDocsForRange(pageDocs, cleanComplexId, bounds);
    const items = rawRecords.map((raw) => formatBookingToMatch(raw, params?.users));

    const requestedRange: BookingQueryDateRange = {
      startDate: bounds.startDate ?? '0000-01-01',
      endDate: bounds.endDate ?? '9999-12-31',
    };
    const isCompleteRange = Boolean(
      bounds.startDate && bounds.endDate && !validCursor && !hasMore
    );

    return {
      items,
      nextCursor,
      hasMore,
      pageSize,
      direction,
      rawDocCount: snap.docs.length,
      coverage: {
        status: isCompleteRange ? 'complete' : 'partial',
        isComplete: isCompleteRange,
        freshness: 'fresh',
        source: 'firestore_query',
        hasActiveListener: false,
        requestedRange,
        coveredRanges: isCompleteRange ? [requestedRange] : [],
        missingRanges: isCompleteRange ? [] : [requestedRange],
        queriedField: 'date',
        excludesLegacyWithoutDate: true,
        legacyLimitationReason: LEGACY_DATE_LIMITATION_REASON,
        retainedAtMs: Date.now(),
      },
    };
  } catch (err) {
    throw toBookingQueryError(err, {
      operation: 'fetch_page',
      complexId: cleanComplexId,
      range: bounds,
    });
  }
}

/**
 * Lectura puntual de una reserva por su ID de documento (`bookings/{bookingId}`),
 * validando pertenencia estricta a `complexId` sin ejecutar escaneos de colección.
 */
export async function fetchBookingById(
  complexId: string,
  bookingId: string,
  options?: FetchBookingByIdOptions
): Promise<Match | null> {
  const cleanComplexId = assertValidComplexId(complexId, 'fetch_by_id');
  const cleanBookingId = assertValidBookingId(bookingId, cleanComplexId, 'fetch_by_id');
  const adapter = options?.adapter ?? defaultBookingQueryAdapter;

  try {
    const docRef = adapter.doc(adapter.db, BOOKINGS_COLLECTION_NAME, cleanBookingId);
    const snap = await adapter.getDoc(docRef);
    if (!snap.exists()) {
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

    return formatBookingToMatch({ id: snap.id, ...rawData }, options?.users);
  } catch (err) {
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

const inFlightRangeFetchesByAdapter = new WeakMap<
  BookingQueryAdapter,
  Map<string, Promise<InternalRangeFetchPayload>>
>();

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    const abortErr = new Error('Consulta de reservas cancelada.');
    abortErr.name = 'AbortError';
    throw abortErr;
  }
}

function awaitWithAbortSignal<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) {
    return Promise.reject(Object.assign(new Error('Consulta de reservas cancelada.'), { name: 'AbortError' }));
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      reject(Object.assign(new Error('Consulta de reservas cancelada.'), { name: 'AbortError' }));
    };
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (val) => {
        signal.removeEventListener('abort', onAbort);
        resolve(val);
      },
      (err) => {
        signal.removeEventListener('abort', onAbort);
        reject(err);
      }
    );
  });
}

/**
 * Consulta puntual acotada a `(complexId, startDate..endDate)` sobre el campo canónico `date`.
 *
 * - Reutiliza caché en memoria cuando `coverage.isComplete === true` (0 lecturas Firestore).
 * - Deduplica solicitudes equivalentes concurrentes en vuelo sobre el mismo adaptador.
 * - Almacena snapshot pasivo en caché sin abrir listeners persistentes.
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
  }

  const adapter = options?.adapter ?? defaultBookingQueryAdapter;
  const rangeKey = buildBookingRangeKey(cleanComplexId, range.startDate, range.endDate);

  let adapterInFlight = inFlightRangeFetchesByAdapter.get(adapter);
  if (!adapterInFlight) {
    adapterInFlight = new Map<string, Promise<InternalRangeFetchPayload>>();
    inFlightRangeFetchesByAdapter.set(adapter, adapterInFlight);
  }

  let sharedPromise = options?.forceRefresh ? undefined : adapterInFlight.get(rangeKey);
  if (!sharedPromise) {
    const startEpoch = getComplexCacheEpoch(cleanComplexId);
    sharedPromise = (async (): Promise<InternalRangeFetchPayload> => {
      try {
        const colRef = adapter.collection(adapter.db, BOOKINGS_COLLECTION_NAME);
        const rangeQuery = adapter.query(
          colRef,
          adapter.where('complexId', '==', cleanComplexId),
          adapter.where('date', '>=', range.startDate),
          adapter.where('date', '<=', range.endDate)
        );
        const snap = await adapter.getDocs(rangeQuery);
        const rawDocs = filterCanonicalBookingDocsForRange(snap.docs, cleanComplexId, range);
        const receivedAtMs = Date.now();
        storeRetainedRangeSnapshot({
          complexId: cleanComplexId,
          range,
          rawDocs,
          retainedAtMs: receivedAtMs,
          expectedEpoch: startEpoch,
        });
        return { rawDocs, receivedAtMs };
      } catch (err) {
        throw toBookingQueryError(err, {
          operation: 'fetch_page',
          complexId: cleanComplexId,
          range,
        });
      } finally {
        const currentMap = inFlightRangeFetchesByAdapter.get(adapter);
        if (currentMap?.get(rangeKey) === sharedPromise) {
          currentMap.delete(rangeKey);
        }
      }
    })();
    adapterInFlight.set(rangeKey, sharedPromise);
  }

  const payload = await awaitWithAbortSignal(sharedPromise, options?.signal);
  throwIfAborted(options?.signal);

  return {
    bookings: payload.rawDocs.map((raw) => formatBookingToMatch(raw, options?.users)),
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
    rawDocCount: payload.rawDocs.length,
  };
}
