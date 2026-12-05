import {
  addDaysToYmd,
  extractCalendarYmdInTimeZone,
  resolveTemporalTimeZone,
  type TemporalContext,
} from '../shared/temporal';
import {
  assertValidComplexId,
  assertValidPageSize,
  BookingQueryError,
  defaultBookingQueryAdapter,
  fetchBookingById,
  fetchBookingsPage,
  getCachedBookingsCoveringRange,
  getComplexCacheEpoch,
  storeRetainedRangeSnapshot,
  toBookingQueryError,
  type BookingPageCursor,
  type BookingQueryAdapter,
  type BookingQueryDateRange,
  type BookingRawRecord,
} from './bookings';
import {
  DEFAULT_FINANCE_CACHE_TTL_MS,
  fetchFinanceWindowData,
  getFinanceCacheEpoch,
  type FinanceQueryAdapter,
  type FinanceRawRecord,
} from './financeQueries';
import { parseYmdRangeToPeriod } from '../modules/finance/domain/period';
import type { CustomPeriodMode, FinancePeriodRange } from '../modules/finance/types/finance.types';

export const DEFAULT_REPORT_BOOKINGS_PAGE_SIZE = 200;
export const DEFAULT_REPORT_CACHE_TTL_MS = DEFAULT_FINANCE_CACHE_TTL_MS;

const MAX_REPORT_BOOKING_PAGES = 150;
const MAX_REPORT_BOOKING_DOCS = 30_000;
const MAX_REPORT_LINKED_BOOKING_LOOKUPS = 100;

export interface ReportPeriodQueryMetrics {
  docsRead: number;
  bookingDocsRead: number;
  bookingPagesFetched: number;
  pointLookupCount: number;
  fromCache: boolean;
  bookingsFromCache: boolean;
  financeFromCache: boolean;
  usedPagination: boolean;
  bookingCount: number;
}

export interface FetchReportBookingsForPeriodParams {
  complexId: string;
  startDateStr: string;
  endDateStr: string;
  periodType?: Exclude<CustomPeriodMode, 'custom'>;
  timeZone?: string;
  pageSize?: number;
  forceRefresh?: boolean;
  freshnessTtlMs?: number;
  signal?: AbortSignal;
  adapter?: BookingQueryAdapter;
}

export interface FetchReportBookingsForPeriodResult {
  bookings: BookingRawRecord[];
  paddedRange: BookingQueryDateRange;
  docsRead: number;
  pagesFetched: number;
  fromCache: boolean;
  usedPagination: boolean;
}

export interface HydrateReportLinkedBookingsParams {
  complexId: string;
  bookings: ReadonlyArray<BookingRawRecord>;
  operations?: ReadonlyArray<Record<string, any>>;
  financialMovements?: ReadonlyArray<Record<string, any>>;
  signal?: AbortSignal;
  adapter?: BookingQueryAdapter;
}

export interface HydrateReportLinkedBookingsResult {
  bookings: BookingRawRecord[];
  pointLookupCount: number;
  hydratedIds: string[];
}

export interface FetchReportPeriodDataParams {
  complexId: string;
  startDateStr: string;
  endDateStr: string;
  periodType?: Exclude<CustomPeriodMode, 'custom'>;
  timeZone?: string;
  venueProfile?: TemporalContext | null;
  pageSize?: number;
  includeLegacyTransactions?: boolean;
  forceRefresh?: boolean;
  freshnessTtlMs?: number;
  signal?: AbortSignal;
  bookingAdapter?: BookingQueryAdapter;
  financeAdapter?: FinanceQueryAdapter;
}

export interface FetchReportPeriodDataResult {
  bookings: BookingRawRecord[];
  operations: FinanceRawRecord[];
  financialMovements: FinanceRawRecord[];
  legacyTransactions: FinanceRawRecord[];
  range: FinancePeriodRange;
  paddedDateRange: BookingQueryDateRange;
  metrics: ReportPeriodQueryMetrics;
}

interface RetainedReportPeriodEntry {
  key: string;
  complexId: string;
  bookingEpoch: number;
  financeEpoch: number;
  retainedAtMs: number;
  bookings: BookingRawRecord[];
  operations: FinanceRawRecord[];
  financialMovements: FinanceRawRecord[];
  legacyTransactions: FinanceRawRecord[];
  range: FinancePeriodRange;
  paddedDateRange: BookingQueryDateRange;
}

const retainedReportPeriodCache = new Map<string, RetainedReportPeriodEntry>();
const MAX_RETAINED_REPORT_ENTRIES_PER_COMPLEX = 16;

interface InFlightReportBookingsEntry {
  waiters: number;
  promise: Promise<Omit<FetchReportBookingsForPeriodResult, 'fromCache'>>;
}

interface InFlightReportPeriodEntry {
  waiters: number;
  promise: Promise<{
    bookings: BookingRawRecord[];
    operations: FinanceRawRecord[];
    financialMovements: FinanceRawRecord[];
    legacyTransactions: FinanceRawRecord[];
    range: FinancePeriodRange;
    paddedDateRange: BookingQueryDateRange;
    bookingDocsRead: number;
    bookingPagesFetched: number;
    pointLookupCount: number;
    bookingsFromCache: boolean;
    financeFromCache: boolean;
    usedPagination: boolean;
  }>;
}

const inFlightReportBookingsByAdapter = new WeakMap<
  BookingQueryAdapter,
  Map<string, InFlightReportBookingsEntry>
>();

const inFlightReportPeriodByKey = new Map<string, InFlightReportPeriodEntry>();

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw Object.assign(new Error('Consulta de reporte cancelada.'), {
      name: 'AbortError',
    });
  }
}

function awaitEntryWithAbort<T>(
  entry: { waiters: number; promise: Promise<T> },
  signal?: AbortSignal
): Promise<T> {
  if (!signal) {
    return entry.promise.finally(() => {
      entry.waiters = Math.max(0, entry.waiters - 1);
    });
  }
  if (signal.aborted) {
    entry.waiters = Math.max(0, entry.waiters - 1);
    return Promise.reject(
      Object.assign(new Error('Consulta de reporte cancelada.'), { name: 'AbortError' })
    );
  }
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const onAbort = () => {
      if (settled) return;
      settled = true;
      entry.waiters = Math.max(0, entry.waiters - 1);
      reject(Object.assign(new Error('Consulta de reporte cancelada.'), { name: 'AbortError' }));
    };
    signal.addEventListener('abort', onAbort, { once: true });
    entry.promise.then(
      (val) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener('abort', onAbort);
        entry.waiters = Math.max(0, entry.waiters - 1);
        resolve(val);
      },
      (err) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener('abort', onAbort);
        entry.waiters = Math.max(0, entry.waiters - 1);
        reject(err);
      }
    );
  });
}

export function computeReportWindowAndPaddedDateRange(params: {
  startDateStr: string;
  endDateStr: string;
  periodType?: Exclude<CustomPeriodMode, 'custom'>;
  timeZone?: string;
}): {
  timeZone: string;
  range: FinancePeriodRange;
  paddedDateRange: BookingQueryDateRange;
} {
  const timeZone = resolveTemporalTimeZone(params.timeZone);
  const periodType = params.periodType ?? 'weekly';
  const range = parseYmdRangeToPeriod(params.startDateStr, params.endDateStr, periodType, timeZone);

  const prevStartYmd =
    extractCalendarYmdInTimeZone(range.previous.start, timeZone) ??
    addDaysToYmd(params.startDateStr.trim(), -35);
  const currEndYmd =
    extractCalendarYmdInTimeZone(range.current.end, timeZone) ?? params.endDateStr.trim();

  const paddedDateRange: BookingQueryDateRange = {
    startDate: addDaysToYmd(prevStartYmd, -1),
    endDate: addDaysToYmd(currEndYmd, 1),
  };

  return {
    timeZone,
    range,
    paddedDateRange,
  };
}

function evictOverflowReportEntries(complexId: string): void {
  const entries: RetainedReportPeriodEntry[] = [];
  for (const entry of retainedReportPeriodCache.values()) {
    if (entry.complexId === complexId) {
      entries.push(entry);
    }
  }
  if (entries.length <= MAX_RETAINED_REPORT_ENTRIES_PER_COMPLEX) return;
  entries.sort((a, b) => a.retainedAtMs - b.retainedAtMs);
  const removeCount = entries.length - MAX_RETAINED_REPORT_ENTRIES_PER_COMPLEX;
  for (let i = 0; i < removeCount; i++) {
    retainedReportPeriodCache.delete(entries[i].key);
  }
}

/**
 * Consulta acotada y paginada por cursor (`fetchBookingsPage` sobre `(complexId ASC, date ASC)`)
 * de las reservas dentro del período comparativo del reporte (`[previous.start - 1d, current.end + 1d]`).
 * - Soporta >400 / >600 / >1000 reservas dentro de un período sin descargas completas ni nuevos índices.
 * - Reutiliza `bookingQueryCache` si otro módulo (ej. Agenda) o un reporte previo cubrió exactamente
 *   ese rango dentro del TTL vigente.
 */
export async function fetchReportBookingsForPeriod(
  params: FetchReportBookingsForPeriodParams
): Promise<FetchReportBookingsForPeriodResult> {
  const cleanComplexId = assertValidComplexId(params?.complexId, 'fetch_report_bookings');
  throwIfAborted(params?.signal);

  const pageSize = assertValidPageSize(
    params?.pageSize ?? DEFAULT_REPORT_BOOKINGS_PAGE_SIZE,
    'fetch_report_bookings',
    cleanComplexId
  );

  const { paddedDateRange } = computeReportWindowAndPaddedDateRange({
    startDateStr: params.startDateStr,
    endDateStr: params.endDateStr,
    periodType: params.periodType,
    timeZone: params.timeZone,
  });

  if (!params?.forceRefresh) {
    const cached = getCachedBookingsCoveringRange(
      cleanComplexId,
      paddedDateRange.startDate,
      paddedDateRange.endDate,
      { freshnessTtlMs: params?.freshnessTtlMs }
    );
    if (cached.coverage.isComplete) {
      return {
        bookings: cached.bookings as BookingRawRecord[],
        paddedRange: paddedDateRange,
        docsRead: 0,
        pagesFetched: 0,
        fromCache: true,
        usedPagination: false,
      };
    }
  }

  const adapter = params?.adapter ?? defaultBookingQueryAdapter;
  const dedupeKey = `${cleanComplexId}::${paddedDateRange.startDate}::${paddedDateRange.endDate}::${pageSize}`;

  let adapterMap = inFlightReportBookingsByAdapter.get(adapter);
  if (!adapterMap) {
    adapterMap = new Map<string, InFlightReportBookingsEntry>();
    inFlightReportBookingsByAdapter.set(adapter, adapterMap);
  }

  let entry = params?.forceRefresh ? undefined : adapterMap.get(dedupeKey);
  if (!entry) {
    const startEpoch = getComplexCacheEpoch(cleanComplexId);
    const localEntry: InFlightReportBookingsEntry = {
      waiters: 1,
      promise: Promise.resolve(null as any),
    };

    localEntry.promise = (async () => {
      try {
        const byId = new Map<string, BookingRawRecord>();
        let cursor: BookingPageCursor | null = null;
        let docsRead = 0;
        let pagesFetched = 0;

        const maxPages = Math.max(
          MAX_REPORT_BOOKING_PAGES,
          Math.ceil(MAX_REPORT_BOOKING_DOCS / pageSize)
        );

        while (pagesFetched < maxPages) {
          if (localEntry.waiters <= 0) {
            throw Object.assign(new Error('Consulta de reservas de reporte cancelada.'), {
              name: 'AbortError',
            });
          }

          const page = await fetchBookingsPage({
            complexId: cleanComplexId,
            startDate: paddedDateRange.startDate,
            endDate: paddedDateRange.endDate,
            pageSize,
            cursor,
            direction: 'asc',
            adapter,
          });

          docsRead += page.rawDocCount;
          pagesFetched += 1;

          const records = page.rawRecords ?? (page.items as BookingRawRecord[]);
          for (const rec of records) {
            if (!rec?.id) continue;
            const idStr = String(rec.id);
            if (!byId.has(idStr)) {
              byId.set(idStr, rec);
            }
          }

          if (!page.hasMore || !page.nextCursor) {
            break;
          }

          if (cursor && String(page.nextCursor.id) === String(cursor.id)) {
            throw new BookingQueryError(
              'El cursor de paginación no avanzó al consultar reservas para reportes.',
              {
                code: 'failed-precondition',
                operation: 'fetch_report_bookings',
                complexId: cleanComplexId,
                range: paddedDateRange,
              }
            );
          }

          cursor = page.nextCursor;
        }

        if (pagesFetched >= maxPages && cursor) {
          throw new BookingQueryError(
            `Se superó el límite máximo seguro de paginación (${maxPages} páginas) en reportes.`,
            {
              code: 'failed-precondition',
              operation: 'fetch_report_bookings',
              complexId: cleanComplexId,
              range: paddedDateRange,
            }
          );
        }

        const rawDocs = Array.from(byId.values());
        storeRetainedRangeSnapshot({
          complexId: cleanComplexId,
          range: paddedDateRange,
          rawDocs,
          retainedAtMs: Date.now(),
          expectedEpoch: startEpoch,
        });

        return {
          bookings: rawDocs,
          paddedRange: paddedDateRange,
          docsRead,
          pagesFetched,
          usedPagination: pagesFetched > 1,
        };
      } catch (err: any) {
        if (err?.name === 'AbortError') throw err;
        throw toBookingQueryError(err, {
          operation: 'fetch_report_bookings',
          complexId: cleanComplexId,
          range: paddedDateRange,
        });
      } finally {
        const currentMap = inFlightReportBookingsByAdapter.get(adapter);
        if (currentMap?.get(dedupeKey) === localEntry) {
          currentMap.delete(dedupeKey);
        }
      }
    })();

    entry = localEntry;
    adapterMap.set(dedupeKey, entry);
  } else {
    entry.waiters += 1;
  }

  const payload = await awaitEntryWithAbort(entry, params?.signal);
  throwIfAborted(params?.signal);

  return {
    ...payload,
    fromCache: false,
  };
}

/**
 * Hidrata de forma puntual (`fetchBookingById`) únicamente las reservas referenciadas por
 * `operations` o `financial_movements` del período que no hayan venido dentro de la ventana de fechas
 * (ej. reservas cobradas en este período cuya fecha de juego pertenece a otro mes, o registros
 * vinculados sin campo `date`).
 */
export async function hydrateMissingReportLinkedBookings(
  params: HydrateReportLinkedBookingsParams
): Promise<HydrateReportLinkedBookingsResult> {
  const cleanComplexId = assertValidComplexId(params?.complexId, 'fetch_report_bookings');
  throwIfAborted(params?.signal);

  const byId = new Map<string, BookingRawRecord>();
  for (const b of params.bookings) {
    if (!b || b.id === undefined || b.id === null) continue;
    byId.set(String(b.id), b);
  }

  const missingIds: string[] = [];
  const seenMissing = new Set<string>();

  const registerCandidate = (rawId: unknown) => {
    if (typeof rawId !== 'string' && typeof rawId !== 'number') return;
    const clean = String(rawId).trim().replace(/-booking$/, '');
    if (!clean || clean.includes('/')) return;
    if (byId.has(clean) || seenMissing.has(clean)) return;
    seenMissing.add(clean);
    missingIds.push(clean);
  };

  for (const op of params.operations ?? []) {
    if (!op) continue;
    registerCandidate(op.bookingId);
    if (typeof op.id === 'string' && op.id.endsWith('-booking')) {
      registerCandidate(op.id);
    }
  }

  for (const mov of params.financialMovements ?? []) {
    if (!mov) continue;
    registerCandidate(mov.bookingId);
  }

  if (missingIds.length === 0) {
    return {
      bookings: Array.from(byId.values()),
      pointLookupCount: 0,
      hydratedIds: [],
    };
  }

  const adapter = params.adapter ?? defaultBookingQueryAdapter;
  const boundedMissing = missingIds.slice(0, MAX_REPORT_LINKED_BOOKING_LOOKUPS);
  const hydratedIds: string[] = [];
  let pointLookupCount = 0;

  for (const bId of boundedMissing) {
    throwIfAborted(params?.signal);
    pointLookupCount += 1;
    try {
      const fetched = await fetchBookingById(cleanComplexId, bId, { adapter });
      throwIfAborted(params?.signal);
      if (fetched) {
        const rec = fetched as unknown as BookingRawRecord;
        byId.set(String(rec.id), rec);
        hydratedIds.push(String(rec.id));
      }
    } catch (err: any) {
      if (err?.name === 'AbortError') throw err;
      if (err instanceof BookingQueryError && (err.code === 'not-found' || err.code === 'complex-mismatch')) {
        continue;
      }
      throw toBookingQueryError(err, {
        operation: 'fetch_report_bookings',
        complexId: cleanComplexId,
        bookingId: bId,
      });
    }
  }

  return {
    bookings: Array.from(byId.values()),
    pointLookupCount,
    hydratedIds,
  };
}

/**
 * Orquestador completo y acotado para la carga bajo demanda de datos de un período semanal o
 * mensual en `ReportsModal` / generador PDF:
 * - Nunca usa el listener global ni cachés completos del complejo ni caché CRM.
 * - Combina ventana financiera acotada + reservas paginadas del rango + lookups puntuales de
 *   `bookingId` referenciados fuera del rango.
 * - Deduplica solicitudes concurrentes y reutiliza caché por período coherente con las
 *   invalidaciones de bookings y finanzas (`0` lecturas al regenerar o reabrir dentro del TTL).
 */
export async function fetchReportPeriodData(
  params: FetchReportPeriodDataParams
): Promise<FetchReportPeriodDataResult> {
  const cleanComplexId = assertValidComplexId(params?.complexId, 'fetch_report_bookings');
  throwIfAborted(params?.signal);

  const periodType = params.periodType ?? 'weekly';
  const resolvedTz = resolveTemporalTimeZone(params.timeZone ?? params.venueProfile);
  const includeLegacyTransactions = params.includeLegacyTransactions !== false;
  const pageSize = assertValidPageSize(
    params.pageSize ?? DEFAULT_REPORT_BOOKINGS_PAGE_SIZE,
    'fetch_report_bookings',
    cleanComplexId
  );
  const freshnessTtlMs = params.freshnessTtlMs ?? DEFAULT_REPORT_CACHE_TTL_MS;

  const { range, paddedDateRange } = computeReportWindowAndPaddedDateRange({
    startDateStr: params.startDateStr,
    endDateStr: params.endDateStr,
    periodType,
    timeZone: resolvedTz,
  });

  const periodKey = `${cleanComplexId}::${periodType}::${params.startDateStr.trim()}::${params.endDateStr.trim()}::${resolvedTz}::${includeLegacyTransactions}`;

  const bookingEpochNow = getComplexCacheEpoch(cleanComplexId);
  const financeEpochNow = getFinanceCacheEpoch(cleanComplexId);

  if (!params.forceRefresh) {
    const cachedPeriod = retainedReportPeriodCache.get(periodKey);
    if (
      cachedPeriod &&
      cachedPeriod.bookingEpoch === bookingEpochNow &&
      cachedPeriod.financeEpoch === financeEpochNow &&
      freshnessTtlMs >= 0 &&
      Date.now() - cachedPeriod.retainedAtMs <= freshnessTtlMs
    ) {
      return {
        bookings: cachedPeriod.bookings.map((b) => ({ ...b })),
        operations: cachedPeriod.operations.map((o) => ({ ...o })),
        financialMovements: cachedPeriod.financialMovements.map((m) => ({ ...m })),
        legacyTransactions: cachedPeriod.legacyTransactions.map((t) => ({ ...t })),
        range: cachedPeriod.range,
        paddedDateRange: { ...cachedPeriod.paddedDateRange },
        metrics: {
          docsRead: 0,
          bookingDocsRead: 0,
          bookingPagesFetched: 0,
          pointLookupCount: 0,
          fromCache: true,
          bookingsFromCache: true,
          financeFromCache: true,
          usedPagination: false,
          bookingCount: cachedPeriod.bookings.length,
        },
      };
    }
  }

  let inFlightEntry = params.forceRefresh ? undefined : inFlightReportPeriodByKey.get(periodKey);
  if (!inFlightEntry) {
    const startBookingEpoch = bookingEpochNow;
    const startFinanceEpoch = financeEpochNow;

    const localEntry: InFlightReportPeriodEntry = {
      waiters: 1,
      promise: Promise.resolve(null as any),
    };

    localEntry.promise = (async () => {
      try {
        const [financeRes, bookingsRes] = await Promise.all([
          fetchFinanceWindowData({
            complexId: cleanComplexId,
            startMs: range.previous.start.getTime(),
            endMs: range.current.end.getTime(),
            timeZone: resolvedTz,
            includeBookings: false,
            includeLegacyTransactions,
            forceRefresh: params.forceRefresh,
            freshnessTtlMs,
            adapter: params.financeAdapter,
          }),
          fetchReportBookingsForPeriod({
            complexId: cleanComplexId,
            startDateStr: params.startDateStr,
            endDateStr: params.endDateStr,
            periodType,
            timeZone: resolvedTz,
            pageSize,
            forceRefresh: params.forceRefresh,
            freshnessTtlMs,
            adapter: params.bookingAdapter,
          }),
        ]);

        if (localEntry.waiters <= 0) {
          throw Object.assign(new Error('Consulta de reporte cancelada.'), {
            name: 'AbortError',
          });
        }

        const hydrated = await hydrateMissingReportLinkedBookings({
          complexId: cleanComplexId,
          bookings: bookingsRes.bookings,
          operations: financeRes.operations,
          financialMovements: financeRes.financialMovements,
          adapter: params.bookingAdapter,
        });

        const currentBookingEpoch = getComplexCacheEpoch(cleanComplexId);
        const currentFinanceEpoch = getFinanceCacheEpoch(cleanComplexId);
        if (
          currentBookingEpoch === startBookingEpoch &&
          currentFinanceEpoch === startFinanceEpoch
        ) {
          retainedReportPeriodCache.set(periodKey, {
            key: periodKey,
            complexId: cleanComplexId,
            bookingEpoch: startBookingEpoch,
            financeEpoch: startFinanceEpoch,
            retainedAtMs: Date.now(),
            bookings: hydrated.bookings.map((b) => ({ ...b })),
            operations: financeRes.operations.map((o) => ({ ...o })),
            financialMovements: financeRes.financialMovements.map((m) => ({ ...m })),
            legacyTransactions: financeRes.legacyTransactions.map((t) => ({ ...t })),
            range,
            paddedDateRange,
          });
          evictOverflowReportEntries(cleanComplexId);
        }

        return {
          bookings: hydrated.bookings,
          operations: financeRes.operations,
          financialMovements: financeRes.financialMovements,
          legacyTransactions: financeRes.legacyTransactions,
          range,
          paddedDateRange,
          bookingDocsRead: bookingsRes.docsRead,
          bookingPagesFetched: bookingsRes.pagesFetched,
          pointLookupCount: hydrated.pointLookupCount,
          bookingsFromCache: bookingsRes.fromCache && hydrated.pointLookupCount === 0,
          financeFromCache: financeRes.fromCache,
          usedPagination: bookingsRes.usedPagination,
        };
      } finally {
        if (inFlightReportPeriodByKey.get(periodKey) === localEntry) {
          inFlightReportPeriodByKey.delete(periodKey);
        }
      }
    })();

    inFlightEntry = localEntry;
    inFlightReportPeriodByKey.set(periodKey, inFlightEntry);
  } else {
    inFlightEntry.waiters += 1;
  }

  const payload = await awaitEntryWithAbort(inFlightEntry, params?.signal);
  throwIfAborted(params?.signal);

  return {
    bookings: payload.bookings,
    operations: payload.operations,
    financialMovements: payload.financialMovements,
    legacyTransactions: payload.legacyTransactions,
    range: payload.range,
    paddedDateRange: payload.paddedDateRange,
    metrics: {
      docsRead: payload.bookingDocsRead + payload.pointLookupCount,
      bookingDocsRead: payload.bookingDocsRead,
      bookingPagesFetched: payload.bookingPagesFetched,
      pointLookupCount: payload.pointLookupCount,
      fromCache: false,
      bookingsFromCache: payload.bookingsFromCache,
      financeFromCache: payload.financeFromCache,
      usedPagination: payload.usedPagination,
      bookingCount: payload.bookings.length,
    },
  };
}

export function resetReportQueriesStateForTests(): void {
  retainedReportPeriodCache.clear();
  inFlightReportPeriodByKey.clear();
}
