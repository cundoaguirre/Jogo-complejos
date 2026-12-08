import {
  sharedEntityStore,
  sharedInFlightCoordinator,
} from '../../shared/data';
import { computeBoundedLegacySeedDates } from '../bookingLockProtocol';
import {
  BOOKING_QUERY_NAMESPACES,
  getCachedFullComplexBookings,
  getCachedRawBookingsCoveringRange,
  getComplexCacheEpoch,
  storeRetainedRangeSnapshot,
} from './bookingQueryCache';
import {
  type BookingPageCursor,
  type BookingQueryAdapter,
  type BookingQueryDateRange,
  type BookingRawRecord,
} from './bookingQueryTypes';
import {
  assertValidComplexId,
  assertValidDateRange,
  extractCanonicalBookingDate,
  mergeDateRanges,
  toBookingQueryError,
} from './bookingRangeValidation';

export const BOOKINGS_COLLECTION_NAME = 'bookings';
export const DEFAULT_PLAYER_METRICS_PAGE_SIZE = 200;
const MAX_PLAYER_METRICS_PAGES = 50;

export interface FetchBookingsDocIdCursorPageParams {
  adapter: BookingQueryAdapter;
  complexId: string;
  limitCount?: number;
  pageSize?: number;
  cursor: BookingPageCursor | null;
}

export interface FetchBookingsDocIdCursorPageResult {
  pageDocs: Array<{ id: string; data: () => Record<string, any> | undefined }>;
  rawRecords: BookingRawRecord[];
  nextCursor: BookingPageCursor | null;
  hasMore: boolean;
  rawDocCount: number;
}

export function collectScopedBookingDocs(
  docs: Array<{ id: string; data: () => Record<string, any> | undefined }>,
  complexId: string,
  targetMap: Map<string, BookingRawRecord>
): void {
  for (const d of docs) {
    const docId = String(d?.id || '');
    if (!docId || targetMap.has(docId)) continue;
    const data = typeof d.data === 'function' ? d.data() : undefined;
    if (!data || typeof data !== 'object') continue;
    const docComplexId = String(data.complexId ?? '').trim();
    if (docComplexId !== complexId) continue;
    targetMap.set(docId, { id: docId, ...data });
  }
}

/**
 * Helper canónico único de paginación determinista por `(complexId ASC, documentId() ASC)`
 * sobre `/bookings`.
 * Utiliza únicamente el índice automático de campo único `complexId` (`(complexId ASC, __name__ ASC)`),
 * preservando tanto reservas canónicas con `date` como reservas legacy sin `date`.
 */
export async function fetchBookingsDocIdCursorPage(
  params: FetchBookingsDocIdCursorPageParams
): Promise<FetchBookingsDocIdCursorPageResult> {
  const { adapter, complexId, cursor } = params;
  const effectiveLimit = params.limitCount ?? params.pageSize ?? 200;
  const colRef = adapter.collection(adapter.db, BOOKINGS_COLLECTION_NAME);
  const docIdField = (
    typeof adapter.documentId === 'function' ? adapter.documentId() : '__name__'
  ) as any;

  const constraints = [
    adapter.where('complexId', '==', complexId),
    adapter.orderBy(docIdField, 'asc'),
    ...(cursor ? [adapter.startAfter(cursor)] : []),
    adapter.limit(effectiveLimit + 1),
  ];

  const snap = await adapter.getDocs(adapter.query(colRef, ...constraints));
  const hasMore = snap.docs.length > effectiveLimit;
  const pageDocs = hasMore ? snap.docs.slice(0, effectiveLimit) : snap.docs;
  const nextCursor =
    hasMore && pageDocs.length > 0 ? (pageDocs[pageDocs.length - 1] as BookingPageCursor) : null;

  const rawById = new Map<string, BookingRawRecord>();
  collectScopedBookingDocs(pageDocs, complexId, rawById);

  return {
    pageDocs,
    rawRecords: Array.from(rawById.values()),
    nextCursor,
    hasMore,
    rawDocCount: snap.docs.length,
  };
}

/**
 * Obtiene reservas canónicas acotadas para las fechas de siembra de lock legacy,
 * reutilizando la caché compartida (`activeListeners` / `sharedQueryPageStore`) cuando
 * ya cubre las fechas solicitadas y consultando Firestore únicamente para las fechas faltantes.
 */
export async function fetchBoundedLegacyBookingsForDatesWithCache(params: {
  complexId: string;
  calendarDates: string[];
  compatibilityDate?: string | null;
  adapter: BookingQueryAdapter;
  freshnessTtlMs?: number;
}): Promise<Array<Record<string, any>>> {
  const cleanComplexId = assertValidComplexId(params.complexId, 'fetch_range');
  const seedDates = computeBoundedLegacySeedDates(
    params.calendarDates,
    params.compatibilityDate
  );
  if (seedDates.length === 0) return [];

  const bookingsById = new Map<string, Record<string, any>>();
  const missingSingleDateRanges: BookingQueryDateRange[] = [];

  for (const d of seedDates) {
    const validDay = assertValidDateRange(d, d, 'fetch_range', cleanComplexId);
    const cachedDay = getCachedRawBookingsCoveringRange(
      cleanComplexId,
      validDay.startDate,
      validDay.endDate,
      {
        freshnessTtlMs: params.freshnessTtlMs,
        includeStaleData: false,
      }
    );
    if (cachedDay.coverage.isComplete) {
      for (const raw of cachedDay.rawRecords) {
        const id = String(raw?.id ?? '').trim();
        if (id && !bookingsById.has(id)) {
          bookingsById.set(id, raw);
        }
      }
    } else {
      missingSingleDateRanges.push(validDay);
    }
  }

  if (missingSingleDateRanges.length === 0) {
    return Array.from(bookingsById.values());
  }

  const mergedMissing = mergeDateRanges(missingSingleDateRanges);
  try {
    await Promise.all(
      mergedMissing.map(async (gapRange) => {
        const key = `legacy_seed_range::${cleanComplexId}::${gapRange.startDate}::${gapRange.endDate}`;
        const records = await sharedInFlightCoordinator.run<BookingRawRecord[]>({
          scope: params.adapter,
          key,
          abortMessage: 'Consulta de reservas legacy para lock cancelada.',
          task: async () => {
            const requestStartedAtMs = Date.now();
            const startEpoch = getComplexCacheEpoch(cleanComplexId);
            const startEntityEpoch = sharedEntityStore.getCollectionEpoch(
              cleanComplexId,
              BOOKINGS_COLLECTION_NAME
            );
            const colRef = params.adapter.collection(params.adapter.db, BOOKINGS_COLLECTION_NAME);
            const isSingleDay = gapRange.startDate === gapRange.endDate;
            const rangeQuery = isSingleDay
              ? params.adapter.query(
                  colRef,
                  params.adapter.where('complexId', '==', cleanComplexId),
                  params.adapter.where('date', '==', gapRange.startDate)
                )
              : params.adapter.query(
                  colRef,
                  params.adapter.where('complexId', '==', cleanComplexId),
                  params.adapter.where('date', '>=', gapRange.startDate),
                  params.adapter.where('date', '<=', gapRange.endDate)
                );
            const snap = await params.adapter.getDocs(rangeQuery);
            const seen = new Set<string>();
            const scoped: BookingRawRecord[] = [];
            for (const docSnap of snap.docs) {
              const id = String(docSnap?.id ?? '').trim();
              if (!id || seen.has(id)) continue;
              const data = typeof docSnap.data === 'function' ? docSnap.data() : undefined;
              if (!data || typeof data !== 'object') continue;
              if (String(data.complexId ?? '').trim() !== cleanComplexId) continue;
              const canonicalDate = extractCanonicalBookingDate(data);
              if (!canonicalDate) continue;
              if (canonicalDate < gapRange.startDate || canonicalDate > gapRange.endDate) continue;
              seen.add(id);
              scoped.push({ id, ...data });
            }
            storeRetainedRangeSnapshot({
              complexId: cleanComplexId,
              range: gapRange,
              rawDocs: scoped,
              retainedAtMs: requestStartedAtMs,
              expectedEpoch: startEpoch,
              expectedEntityEpoch: startEntityEpoch,
            });
            return scoped;
          },
        });
        for (const raw of records) {
          const id = String(raw?.id ?? '').trim();
          if (id && !bookingsById.has(id)) {
            bookingsById.set(id, raw);
          }
        }
      })
    );
  } catch (seedErr) {
    console.warn('[BookingLock] Notice pre-reading legacy bookings:', seedErr);
  }

  return Array.from(bookingsById.values());
}

/**
 * Recupera de forma acotada y cache-aware las reservas de un jugador dentro de un complejo
 * para el recálculo de métricas (`syncUserMetricsWithBookings`):
 * 1) Si `FULL_COMPLEX` está fresca en caché compartida, resuelve con 0 lecturas Firestore.
 * 2) Caso contrario, ejecuta consultas paginadas/acotadas por `(complexId, userId)` y `(complexId, userPhone)`
 *    con deduplicación en vuelo e hidrata `sharedEntityStore`.
 */
export async function fetchPlayerBookingsForMetricsSync(params: {
  complexId: string;
  userId?: string;
  userPhone?: string;
  adapter: BookingQueryAdapter;
  pageSize?: number;
  freshnessTtlMs?: number;
}): Promise<BookingRawRecord[]> {
  const cleanComplexId = assertValidComplexId(params.complexId, 'fetch_page');
  const uId = String(params.userId ?? '').trim();
  const cleanPhone = String(params.userPhone ?? '').trim();

  const cachedFull = getCachedFullComplexBookings(cleanComplexId, {
    freshnessTtlMs: params.freshnessTtlMs,
  });
  if (cachedFull.hit) {
    return cachedFull.rawDocs.filter((b) => {
      const matchId = uId && uId !== '0' && String((b as any).userId || (b as any).host_id || '') === uId;
      const matchPhone =
        cleanPhone &&
        String((b as any).userPhone || (b as any).host_phone || '').trim() === cleanPhone;
      return Boolean(matchId || matchPhone);
    });
  }

  const pageSize = params.pageSize ?? DEFAULT_PLAYER_METRICS_PAGE_SIZE;
  const dedupeKey = `player_metrics_bookings::${cleanComplexId}::${uId || 'none'}::${cleanPhone || 'none'}`;

  return sharedInFlightCoordinator.run<BookingRawRecord[]>({
    scope: params.adapter,
    key: dedupeKey,
    abortMessage: 'Consulta de reservas del jugador cancelada.',
    task: async () => {
      const requestStartedAtMs = Date.now();
      const startEpoch = getComplexCacheEpoch(cleanComplexId);
      const startEntityEpoch = sharedEntityStore.getCollectionEpoch(
        cleanComplexId,
        BOOKINGS_COLLECTION_NAME
      );
      const colRef = params.adapter.collection(params.adapter.db, BOOKINGS_COLLECTION_NAME);
      const docIdField = (
        typeof params.adapter.documentId === 'function' ? params.adapter.documentId() : '__name__'
      ) as any;

      const queryByFieldPaginated = async (fieldName: 'userId' | 'userPhone', fieldVal: string) => {
        const collected = new Map<string, BookingRawRecord>();
        let cursor: BookingPageCursor | null = null;
        let pages = 0;

        while (pages < MAX_PLAYER_METRICS_PAGES) {
          pages += 1;
          const q = params.adapter.query(
            colRef,
            params.adapter.where('complexId', '==', cleanComplexId),
            params.adapter.where(fieldName, '==', fieldVal),
            params.adapter.orderBy(docIdField, 'asc'),
            ...(cursor ? [params.adapter.startAfter(cursor)] : []),
            params.adapter.limit(pageSize + 1)
          );
          let snap;
          try {
            snap = await params.adapter.getDocs(q);
          } catch (orderedErr: any) {
            // Fallback seguro con índice automático si el entorno mock o de reglas no soporta orderBy(__name__) combinado
            if (pages === 1) {
              const boundedFallback = params.adapter.query(
                colRef,
                params.adapter.where('complexId', '==', cleanComplexId),
                params.adapter.where(fieldName, '==', fieldVal),
                params.adapter.limit(pageSize)
              );
              snap = await params.adapter.getDocs(boundedFallback);
              collectScopedBookingDocs(snap.docs, cleanComplexId, collected);
              break;
            }
            throw toBookingQueryError(orderedErr, {
              operation: 'fetch_page',
              complexId: cleanComplexId,
            });
          }

          const hasMore = snap.docs.length > pageSize;
          const pageDocs = hasMore ? snap.docs.slice(0, pageSize) : snap.docs;
          collectScopedBookingDocs(pageDocs, cleanComplexId, collected);

          if (!hasMore || pageDocs.length === 0) break;
          const nextCursor = pageDocs[pageDocs.length - 1] as BookingPageCursor;
          if (cursor && String(nextCursor.id) === String((cursor as any).id)) break;
          cursor = nextCursor;
        }

        return Array.from(collected.values());
      };

      let results: BookingRawRecord[] = [];
      if (uId && uId !== '0') {
        results = await queryByFieldPaginated('userId', uId);
      }
      if (results.length === 0 && cleanPhone) {
        results = await queryByFieldPaginated('userPhone', cleanPhone);
      }

      if (getComplexCacheEpoch(cleanComplexId) === startEpoch && results.length > 0) {
        for (const rec of results) {
          sharedEntityStore.upsertEntity({
            complexId: cleanComplexId,
            collection: BOOKINGS_COLLECTION_NAME,
            documentId: rec.id,
            data: rec,
            provenance: 'point_lookup',
            fidelity: 'raw',
            representation: 'firestore_raw',
            updatedAtMs: requestStartedAtMs,
            expectedEpoch: startEntityEpoch,
          });
        }
      }

      return results;
    },
  });
}

// Re-export namespace reference check to ensure callers keep single store contract
export { BOOKING_QUERY_NAMESPACES };
