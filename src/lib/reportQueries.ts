import {
  sharedEntityStore,
  sharedInFlightCoordinator,
  sharedQueryPageStore,
} from '../shared/data';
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
export const REPORT_PERIOD_NAMESPACE = 'report_period';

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
  hasTruncatedLinkedBookings?: boolean;
  truncatedLinkedBookingCount?: number;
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
  freshnessTtlMs?: number;
  signal?: AbortSignal;
  adapter?: BookingQueryAdapter;
}

export interface HydrateReportLinkedBookingsResult {
  bookings: BookingRawRecord[];
  pointLookupCount: number;
  hydratedIds: string[];
  hasTruncatedLinkedBookings: boolean;
  truncatedCount: number;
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

const MAX_RETAINED_REPORT_ENTRIES_PER_COMPLEX = 16;
const REPORT_INFLIGHT_SCOPE = {};

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw Object.assign(new Error('Consulta de reporte cancelada.'), {
      name: 'AbortError',
    });
  }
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
  const opEntries = sharedQueryPageStore.listQueries({
    complexId,
    collection: 'operations',
    namespace: REPORT_PERIOD_NAMESPACE,
  });
  if (opEntries.length <= MAX_RETAINED_REPORT_ENTRIES_PER_COMPLEX) return;
  const sorted = [...opEntries].sort((a, b) => (a.updatedAtMs ?? 0) - (b.updatedAtMs ?? 0));
  const removeCount = sorted.length - MAX_RETAINED_REPORT_ENTRIES_PER_COMPLEX;
  for (let i = 0; i < removeCount; i++) {
    const periodKey = sorted[i].filters?.periodKey;
    if (!periodKey) continue;
    for (const col of ['operations', 'financial_movements', 'transactions', 'bookings'] as const) {
      const target = sharedQueryPageStore.findQuery({
        complexId,
        collection: col,
        namespace: REPORT_PERIOD_NAMESPACE,
        filters: { periodKey },
      });
      if (target) {
        sharedQueryPageStore.invalidateQueries({
          complexId,
          queryKeys: [target.queryKey],
          mode: 'evict',
        });
      }
    }
  }
}

function getCachedReportPeriodData(params: {
  complexId: string;
  periodKey: string;
  startDateStr: string;
  endDateStr: string;
  periodType: Exclude<CustomPeriodMode, 'custom'>;
  timeZone: string;
  freshnessTtlMs: number;
}): FetchReportPeriodDataResult | null {
  const { complexId, periodKey, freshnessTtlMs } = params;
  const nowMs = Date.now();

  const opsEntry = sharedQueryPageStore.findQuery({
    complexId,
    collection: 'operations',
    namespace: REPORT_PERIOD_NAMESPACE,
    filters: { periodKey },
  });
  const movsEntry = sharedQueryPageStore.findQuery({
    complexId,
    collection: 'financial_movements',
    namespace: REPORT_PERIOD_NAMESPACE,
    filters: { periodKey },
  });
  const txEntry = sharedQueryPageStore.findQuery({
    complexId,
    collection: 'transactions',
    namespace: REPORT_PERIOD_NAMESPACE,
    filters: { periodKey },
  });
  const bkEntry = sharedQueryPageStore.findQuery({
    complexId,
    collection: 'bookings',
    namespace: REPORT_PERIOD_NAMESPACE,
    filters: { periodKey },
  });

  if (!opsEntry || !movsEntry || !txEntry || !bkEntry) {
    return null;
  }

  for (const entry of [opsEntry, movsEntry, txEntry, bkEntry]) {
    if (!sharedQueryPageStore.isFresh(entry, { freshnessTtlMs, nowMs })) {
      return null;
    }
  }

  const opsRes = sharedQueryPageStore.resolveEntriesStrict<FinanceRawRecord>(opsEntry.queryKey, {
    allowStale: false,
    minFidelity: 'raw',
    nowMs,
  });
  const movsRes = sharedQueryPageStore.resolveEntriesStrict<FinanceRawRecord>(movsEntry.queryKey, {
    allowStale: false,
    minFidelity: 'raw',
    nowMs,
  });
  const txRes = sharedQueryPageStore.resolveEntriesStrict<FinanceRawRecord>(txEntry.queryKey, {
    allowStale: false,
    minFidelity: 'raw',
    nowMs,
  });
  const bkRes = sharedQueryPageStore.resolveEntriesStrict<BookingRawRecord>(bkEntry.queryKey, {
    allowStale: false,
    minFidelity: 'raw',
    nowMs,
  });

  if (!opsRes.isIntact || !movsRes.isIntact || !txRes.isIntact || !bkRes.isIntact) {
    return null;
  }

  const { range, paddedDateRange } = computeReportWindowAndPaddedDateRange({
    startDateStr: params.startDateStr,
    endDateStr: params.endDateStr,
    periodType: params.periodType,
    timeZone: params.timeZone,
  });

  return {
    bookings: bkRes.items,
    operations: opsRes.items,
    financialMovements: movsRes.items,
    legacyTransactions: txRes.items,
    range,
    paddedDateRange,
    metrics: {
      docsRead: 0,
      bookingDocsRead: 0,
      bookingPagesFetched: 0,
      pointLookupCount: 0,
      fromCache: true,
      bookingsFromCache: true,
      financeFromCache: true,
      usedPagination: false,
      bookingCount: bkRes.items.length,
      hasTruncatedLinkedBookings: Boolean(opsEntry.extraMeta?.hasTruncatedLinkedBookings),
      truncatedLinkedBookingCount: Number(opsEntry.extraMeta?.truncatedLinkedBookingCount ?? 0),
    },
  };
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
  const dedupeKey = `report_bookings::${cleanComplexId}::${paddedDateRange.startDate}::${paddedDateRange.endDate}::${pageSize}`;

  const payload = await sharedInFlightCoordinator.run<Omit<FetchReportBookingsForPeriodResult, 'fromCache'>>({
    scope: adapter,
    key: dedupeKey,
    signal: params?.signal,
    forceNew: params?.forceRefresh,
    abortMessage: 'Consulta de reservas de reporte cancelada.',
    task: async (ctx) => {
      const startEpoch = getComplexCacheEpoch(cleanComplexId);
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
          if (!ctx.hasActiveWaiters() || ctx.signal.aborted) {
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
      }
    },
  });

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
      hasTruncatedLinkedBookings: false,
      truncatedCount: 0,
    };
  }

  const adapter = params.adapter ?? defaultBookingQueryAdapter;
  const hydratedIds: string[] = [];
  let pointLookupCount = 0;

  const uncachedMissingIds: string[] = [];
  for (const bId of missingIds) {
    throwIfAborted(params?.signal);
    const cachedRaw = sharedEntityStore.getEntity<BookingRawRecord>(cleanComplexId, 'bookings', bId, {
      freshnessTtlMs: params.freshnessTtlMs ?? DEFAULT_REPORT_CACHE_TTL_MS,
      minFidelity: 'raw',
      allowStale: false,
    });
    if (cachedRaw) {
      byId.set(String(cachedRaw.id), cachedRaw);
      hydratedIds.push(String(cachedRaw.id));
    } else {
      uncachedMissingIds.push(bId);
    }
  }

  const boundedMissing = uncachedMissingIds.slice(0, MAX_REPORT_LINKED_BOOKING_LOOKUPS);
  const truncatedCount = Math.max(0, uncachedMissingIds.length - boundedMissing.length);

  for (const bId of boundedMissing) {
    throwIfAborted(params?.signal);

    pointLookupCount += 1;
    try {
      const fetched = await fetchBookingById(cleanComplexId, bId, {
        adapter,
        freshnessTtlMs: params.freshnessTtlMs,
      });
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
    hasTruncatedLinkedBookings: truncatedCount > 0,
    truncatedCount,
  };
}

/**
 * Orquestador completo y acotado para la carga bajo demanda de datos de un período semanal o
 * mensual en `ReportsModal` / generador PDF:
 * - Nunca usa el listener global ni cachés completos del complejo ni caché CRM.
 * - Combina ventana financiera acotada + reservas paginadas del rango + lookups puntuales de
 *   `bookingId` referenciados fuera del rango.
 * - Deduplica solicitudes concurrentes y reutiliza caché por período en `QueryPageStore` +
 *   `EntityStore` coherente con las invalidaciones (`0` lecturas al regenerar o reabrir dentro del TTL).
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

  if (!params.forceRefresh) {
    const cachedPeriod = getCachedReportPeriodData({
      complexId: cleanComplexId,
      periodKey,
      startDateStr: params.startDateStr,
      endDateStr: params.endDateStr,
      periodType,
      timeZone: resolvedTz,
      freshnessTtlMs,
    });
    if (cachedPeriod) {
      return cachedPeriod;
    }
  }

  const inFlightScope = params.bookingAdapter ?? params.financeAdapter ?? REPORT_INFLIGHT_SCOPE;

  const payload = await sharedInFlightCoordinator.run<{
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
    hasTruncatedLinkedBookings: boolean;
    truncatedLinkedBookingCount: number;
  }>({
    scope: inFlightScope,
    key: `report_period::${periodKey}`,
    signal: params?.signal,
    forceNew: params?.forceRefresh,
    abortMessage: 'Consulta de reporte cancelada.',
    task: async (ctx) => {
      const startBookingEpoch = getComplexCacheEpoch(cleanComplexId);
      const startFinanceEpoch = getFinanceCacheEpoch(cleanComplexId);
      const startBookingEntityEpoch = sharedEntityStore.getCollectionEpoch(cleanComplexId, 'bookings');
      const startOpsEntityEpoch = sharedEntityStore.getCollectionEpoch(cleanComplexId, 'operations');
      const startMovEntityEpoch = sharedEntityStore.getCollectionEpoch(
        cleanComplexId,
        'financial_movements'
      );
      const startTxEntityEpoch = sharedEntityStore.getCollectionEpoch(cleanComplexId, 'transactions');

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
          signal: ctx.signal,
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
          signal: ctx.signal,
          adapter: params.bookingAdapter,
        }),
      ]);

      if (!ctx.hasActiveWaiters() || ctx.signal.aborted) {
        throw Object.assign(new Error('Consulta de reporte cancelada.'), {
          name: 'AbortError',
        });
      }

      const hydrated = await hydrateMissingReportLinkedBookings({
        complexId: cleanComplexId,
        bookings: bookingsRes.bookings,
        operations: financeRes.operations,
        financialMovements: financeRes.financialMovements,
        freshnessTtlMs,
        signal: ctx.signal,
        adapter: params.bookingAdapter,
      });

      const currentBookingEpoch = getComplexCacheEpoch(cleanComplexId);
      const currentFinanceEpoch = getFinanceCacheEpoch(cleanComplexId);
      if (
        currentBookingEpoch === startBookingEpoch &&
        currentFinanceEpoch === startFinanceEpoch
      ) {
        const retainedAtMs = Date.now();
        const timeCoverage = {
          kind: 'time_window' as const,
          startMs: range.previous.start.getTime(),
          endMs: range.current.end.getTime(),
        };
        const bookingCoverage = {
          kind: 'range' as const,
          startDate: paddedDateRange.startDate,
          endDate: paddedDateRange.endDate,
          coveredRanges: [paddedDateRange],
        };

        sharedQueryPageStore.setCompleteResult({
          descriptor: {
            complexId: cleanComplexId,
            collection: 'operations',
            namespace: REPORT_PERIOD_NAMESPACE,
            filters: { periodKey },
          },
          docs: financeRes.operations,
          completeness: 'complete',
          coverage: timeCoverage,
          provenance: 'window_query',
          fidelity: 'raw',
          representation: 'firestore_raw',
          updatedAtMs: retainedAtMs,
          expectedEpoch: startOpsEntityEpoch,
          extraMeta: {
            periodKey,
            hasTruncatedLinkedBookings: hydrated.hasTruncatedLinkedBookings,
            truncatedLinkedBookingCount: hydrated.truncatedCount,
          },
        });
        sharedQueryPageStore.setCompleteResult({
          descriptor: {
            complexId: cleanComplexId,
            collection: 'financial_movements',
            namespace: REPORT_PERIOD_NAMESPACE,
            filters: { periodKey },
          },
          docs: financeRes.financialMovements,
          completeness: 'complete',
          coverage: timeCoverage,
          provenance: 'window_query',
          fidelity: 'raw',
          representation: 'firestore_raw',
          updatedAtMs: retainedAtMs,
          expectedEpoch: startMovEntityEpoch,
        });
        sharedQueryPageStore.setCompleteResult({
          descriptor: {
            complexId: cleanComplexId,
            collection: 'transactions',
            namespace: REPORT_PERIOD_NAMESPACE,
            filters: { periodKey },
          },
          docs: financeRes.legacyTransactions,
          completeness: 'complete',
          coverage: timeCoverage,
          provenance: 'window_query',
          fidelity: 'raw',
          representation: 'firestore_raw',
          updatedAtMs: retainedAtMs,
          expectedEpoch: startTxEntityEpoch,
        });
        sharedQueryPageStore.setCompleteResult({
          descriptor: {
            complexId: cleanComplexId,
            collection: 'bookings',
            namespace: REPORT_PERIOD_NAMESPACE,
            filters: { periodKey },
          },
          docs: hydrated.bookings,
          completeness: 'complete',
          coverage: bookingCoverage,
          provenance: 'range_query',
          fidelity: 'raw',
          representation: 'firestore_raw',
          updatedAtMs: retainedAtMs,
          expectedEpoch: startBookingEntityEpoch,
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
        hasTruncatedLinkedBookings: hydrated.hasTruncatedLinkedBookings,
        truncatedLinkedBookingCount: hydrated.truncatedCount,
      };
    },
  });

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
      hasTruncatedLinkedBookings: payload.hasTruncatedLinkedBookings,
      truncatedLinkedBookingCount: payload.truncatedLinkedBookingCount,
    },
  };
}

export function resetReportQueriesStateForTests(): void {
  sharedQueryPageStore.invalidateQueries({
    namespace: REPORT_PERIOD_NAMESPACE,
    mode: 'evict',
  });
}
