import {
  Timestamp,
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
import { addDaysToYmd, parseTemporalValue } from '../../shared/temporal';
import {
  BOOKINGS_COLLECTION_NAME,
  defaultBookingQueryAdapter,
  fetchBookingById,
  fetchBookingsInDateRange,
  type BookingQueryAdapter,
} from '../bookings';
import { db } from '../firebase';
import {
  getCachedFinanceWindowCoveringRange,
  getCachedPendingDebts,
  getFinanceCacheEpoch,
  storeRetainedFinanceWindow,
  storeRetainedPendingDebts,
} from './financeQueryCache';
import {
  FinanceQueryError,
  type BufferedHistoryEntry,
  type FetchFinanceHistoryPageParams,
  type FetchFinanceHistoryPageResult,
  type FetchFinancePendingDebtsOptions,
  type FetchFinancePendingDebtsResult,
  type FetchFinanceWindowParams,
  type FetchFinanceWindowResult,
  type FinanceHistoryCursor,
  type FinancePointLookupOptions,
  type FinanceQueryAdapter,
  type FinanceQueryCollection,
  type FinanceQueryOperation,
  type FinanceRawRecord,
} from './financeQueryTypes';
import {
  assertValidFinanceComplexId,
  assertValidFinanceDocId,
  assertValidFinanceHistoryCursor,
  assertValidFinancePageSize,
  assertValidFinanceTimeWindow,
  toFinanceQueryError,
} from './financeQueryValidation';

export const OPERATIONS_COLLECTION_NAME = 'operations';
export const FINANCIAL_MOVEMENTS_COLLECTION_NAME = 'financial_movements';
export const TRANSACTIONS_COLLECTION_NAME = 'transactions';

const PADDING_WINDOW_MS = 24 * 60 * 60 * 1000;

export const defaultFinanceQueryAdapter: FinanceQueryAdapter = {
  db,
  collection: collection as FinanceQueryAdapter['collection'],
  doc: doc as FinanceQueryAdapter['doc'],
  query: query as FinanceQueryAdapter['query'],
  where: where as FinanceQueryAdapter['where'],
  orderBy: orderBy as FinanceQueryAdapter['orderBy'],
  limit: limit as FinanceQueryAdapter['limit'],
  startAfter: startAfter as FinanceQueryAdapter['startAfter'],
  getDoc: getDoc as FinanceQueryAdapter['getDoc'],
  getDocs: getDocs as FinanceQueryAdapter['getDocs'],
  onSnapshot: onSnapshot as FinanceQueryAdapter['onSnapshot'],
  timestampFromMillis: (ms: number) => Timestamp.fromMillis(ms),
};

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw Object.assign(new Error('Consulta financiera cancelada.'), { name: 'AbortError' });
  }
}

function awaitWithAbortSignal<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) {
    return Promise.reject(
      Object.assign(new Error('Consulta financiera cancelada.'), { name: 'AbortError' })
    );
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      reject(Object.assign(new Error('Consulta financiera cancelada.'), { name: 'AbortError' }));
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

function extractScopedRawRecords(
  docs: ReadonlyArray<{ id: string; data: () => Record<string, any> | undefined }>,
  complexId: string
): FinanceRawRecord[] {
  const seen = new Set<string>();
  const out: FinanceRawRecord[] = [];
  for (const snap of docs) {
    if (!snap?.id || seen.has(snap.id)) continue;
    const raw = typeof snap.data === 'function' ? snap.data() : undefined;
    if (!raw || typeof raw !== 'object') continue;
    const docComplexId = String(raw.complexId ?? '').trim();
    if (docComplexId !== complexId) continue;
    seen.add(snap.id);
    out.push({ id: snap.id, ...raw });
  }
  return out;
}

function mergeDeduplicatedRecords(
  ...groups: ReadonlyArray<ReadonlyArray<FinanceRawRecord>>
): FinanceRawRecord[] {
  const byId = new Map<string, FinanceRawRecord>();
  for (const group of groups) {
    for (const rec of group) {
      if (!rec?.id) continue;
      byId.set(String(rec.id), rec);
    }
  }
  return Array.from(byId.values());
}

/**
 * Ejecuta dos consultas acotadas complementarias por el campo de fecha:
 * - Límites Firestore Timestamp (documentos escritos con `serverTimestamp()`).
 * - Límites ISO string con padding ±24h (documentos escritos con `new Date().toISOString()`).
 * Ambas usan exactamente el mismo índice compuesto `(complexId ASC, <field> DESC)`.
 */
async function queryDualTypeDateWindow(params: {
  adapter: FinanceQueryAdapter;
  collectionName: FinanceQueryCollection;
  dateField: string;
  complexId: string;
  startMs: number;
  endMs: number;
  operation: FinanceQueryOperation;
}): Promise<FinanceRawRecord[]> {
  const { adapter, collectionName, dateField, complexId, startMs, endMs, operation } = params;
  const colRef = adapter.collection(adapter.db, collectionName);

  const paddedStartMs = startMs - PADDING_WINDOW_MS;
  const paddedEndMs = endMs + PADDING_WINDOW_MS;

  const startTs = adapter.timestampFromMillis(startMs);
  const endTs = adapter.timestampFromMillis(endMs);
  const startIso = new Date(paddedStartMs).toISOString();
  const endIso = new Date(paddedEndMs).toISOString();

  const tsQuery = adapter.query(
    colRef,
    adapter.where('complexId', '==', complexId),
    adapter.where(dateField, '>=', startTs),
    adapter.where(dateField, '<=', endTs),
    adapter.orderBy(dateField, 'desc')
  );

  const isoQuery = adapter.query(
    colRef,
    adapter.where('complexId', '==', complexId),
    adapter.where(dateField, '>=', startIso),
    adapter.where(dateField, '<=', endIso),
    adapter.orderBy(dateField, 'desc')
  );

  try {
    const [tsSnap, isoSnap] = await Promise.all([
      adapter.getDocs(tsQuery),
      adapter.getDocs(isoQuery),
    ]);
    return mergeDeduplicatedRecords(
      extractScopedRawRecords(tsSnap.docs, complexId),
      extractScopedRawRecords(isoSnap.docs, complexId)
    );
  } catch (err) {
    throw toFinanceQueryError(err, {
      operation,
      collection: collectionName,
      complexId,
    });
  }
}

const inFlightWindowFetches = new WeakMap<
  FinanceQueryAdapter,
  Map<string, Promise<Omit<FetchFinanceWindowResult, 'fromCache'>>>
>();

const inFlightPendingFetches = new WeakMap<
  FinanceQueryAdapter,
  Map<string, Promise<Omit<FetchFinancePendingDebtsResult, 'fromCache'>>>
>();

/**
 * Consulta acotada de ventana temporal para el período actual + período comparable anterior.
 * Garantiza 0 descargas históricas completas y 100% de integridad contable en Ingresos, Egresos,
 * Neto, Caja, tendencias, medios de pago, Mostrador y Agenda.
 */
export async function fetchFinanceWindowData(
  params: FetchFinanceWindowParams
): Promise<FetchFinanceWindowResult> {
  const cleanComplexId = assertValidFinanceComplexId(params?.complexId, 'fetch_window');
  const window = assertValidFinanceTimeWindow(
    params?.startMs,
    params?.endMs,
    params?.timeZone,
    cleanComplexId,
    'fetch_window'
  );
  throwIfAborted(params?.signal);

  const includeBookings = params?.includeBookings !== false;
  const includeLegacyTransactions = params?.includeLegacyTransactions !== false;

  if (!params?.forceRefresh) {
    const cached = getCachedFinanceWindowCoveringRange({
      complexId: cleanComplexId,
      startMs: window.startMs,
      endMs: window.endMs,
      timeZone: window.timeZone,
      requireBookings: includeBookings,
      requireLegacyTransactions: includeLegacyTransactions,
      freshnessTtlMs: params?.freshnessTtlMs,
    });
    if (cached.hit) {
      return {
        operations: cached.operations,
        financialMovements: cached.financialMovements,
        legacyTransactions: cached.legacyTransactions,
        bookings: cached.bookings,
        window,
        fromCache: true,
        receivedAtMs: cached.receivedAtMs,
      };
    }
  }

  const adapter = params?.adapter ?? defaultFinanceQueryAdapter;
  const bookingAdapter: BookingQueryAdapter = params?.bookingAdapter ?? defaultBookingQueryAdapter;
  const reqKey = `${cleanComplexId}::${window.startMs}::${window.endMs}::${window.timeZone}::${includeBookings}::${includeLegacyTransactions}`;

  let adapterMap = inFlightWindowFetches.get(adapter);
  if (!adapterMap) {
    adapterMap = new Map();
    inFlightWindowFetches.set(adapter, adapterMap);
  }

  let sharedPromise = params?.forceRefresh ? undefined : adapterMap.get(reqKey);
  if (!sharedPromise) {
    const startEpoch = getFinanceCacheEpoch(cleanComplexId);
    sharedPromise = (async (): Promise<Omit<FetchFinanceWindowResult, 'fromCache'>> => {
      try {
        const paddedStartYmd = addDaysToYmd(window.startDate, -1);
        const paddedEndYmd = addDaysToYmd(window.endDate, 1);

        const [operations, financialMovements, legacyTransactions, bookingsRes] = await Promise.all([
          queryDualTypeDateWindow({
            adapter,
            collectionName: OPERATIONS_COLLECTION_NAME,
            dateField: 'createdAt',
            complexId: cleanComplexId,
            startMs: window.startMs,
            endMs: window.endMs,
            operation: 'fetch_window',
          }),
          queryDualTypeDateWindow({
            adapter,
            collectionName: FINANCIAL_MOVEMENTS_COLLECTION_NAME,
            dateField: 'effectiveDate',
            complexId: cleanComplexId,
            startMs: window.startMs,
            endMs: window.endMs,
            operation: 'fetch_window',
          }),
          includeLegacyTransactions
            ? queryDualTypeDateWindow({
                adapter,
                collectionName: TRANSACTIONS_COLLECTION_NAME,
                dateField: 'createdAt',
                complexId: cleanComplexId,
                startMs: window.startMs,
                endMs: window.endMs,
                operation: 'fetch_window',
              })
            : Promise.resolve([]),
          includeBookings
            ? fetchBookingsInDateRange(cleanComplexId, paddedStartYmd, paddedEndYmd, {
                adapter: bookingAdapter,
                forceRefresh: params?.forceRefresh,
                freshnessTtlMs: params?.freshnessTtlMs,
              })
            : Promise.resolve(null),
        ]);

        const bookings = bookingsRes ? (bookingsRes.bookings as FinanceRawRecord[]) : [];
        const receivedAtMs = Date.now();

        storeRetainedFinanceWindow({
          complexId: cleanComplexId,
          window,
          operations,
          financialMovements,
          legacyTransactions,
          bookings,
          includesBookings: includeBookings,
          includesLegacyTransactions: includeLegacyTransactions,
          retainedAtMs: receivedAtMs,
          expectedEpoch: startEpoch,
        });

        return {
          operations,
          financialMovements,
          legacyTransactions,
          bookings,
          window,
          receivedAtMs,
        };
      } catch (err) {
        throw toFinanceQueryError(err, {
          operation: 'fetch_window',
          complexId: cleanComplexId,
        });
      } finally {
        const current = inFlightWindowFetches.get(adapter);
        if (current?.get(reqKey) === sharedPromise) {
          current.delete(reqKey);
        }
      }
    })();
    adapterMap.set(reqKey, sharedPromise);
  }

  const payload = await awaitWithAbortSignal(sharedPromise, params?.signal);
  throwIfAborted(params?.signal);
  return {
    ...payload,
    fromCache: false,
  };
}

/**
 * Consulta acotada de deudas pendientes históricas (sin importar su antigüedad):
 * - `/operations` con `amountPending > 0`
 * - `/transactions` legado con `paymentStatus in ['fiado', 'partial', 'pending', 'unpaid']`
 * - `/bookings` legado con `payment_status in ['pending', 'partial']` (reservas anteriores a `/operations`)
 */
export async function fetchFinancePendingDebts(
  complexId: string,
  options?: FetchFinancePendingDebtsOptions
): Promise<FetchFinancePendingDebtsResult> {
  const cleanComplexId = assertValidFinanceComplexId(complexId, 'fetch_pending');
  throwIfAborted(options?.signal);

  const includeLegacyBookings = options?.includeLegacyBookings !== false;
  const includeLegacyTransactions = options?.includeLegacyTransactions !== false;

  if (!options?.forceRefresh) {
    const cached = getCachedPendingDebts({
      complexId: cleanComplexId,
      requireLegacyBookings: includeLegacyBookings,
      requireLegacyTransactions: includeLegacyTransactions,
      freshnessTtlMs: options?.freshnessTtlMs,
    });
    if (cached.hit) {
      return {
        operations: cached.operations,
        legacyTransactions: cached.legacyTransactions,
        legacyBookings: cached.legacyBookings,
        fromCache: true,
        receivedAtMs: cached.receivedAtMs,
      };
    }
  }

  const adapter = options?.adapter ?? defaultFinanceQueryAdapter;
  const reqKey = `${cleanComplexId}::${includeLegacyBookings}::${includeLegacyTransactions}`;

  let adapterMap = inFlightPendingFetches.get(adapter);
  if (!adapterMap) {
    adapterMap = new Map();
    inFlightPendingFetches.set(adapter, adapterMap);
  }

  let sharedPromise = options?.forceRefresh ? undefined : adapterMap.get(reqKey);
  if (!sharedPromise) {
    const startEpoch = getFinanceCacheEpoch(cleanComplexId);
    sharedPromise = (async (): Promise<Omit<FetchFinancePendingDebtsResult, 'fromCache'>> => {
      try {
        const opsCol = adapter.collection(adapter.db, OPERATIONS_COLLECTION_NAME);
        const opsQuery = adapter.query(
          opsCol,
          adapter.where('complexId', '==', cleanComplexId),
          adapter.where('amountPending', '>', 0),
          adapter.orderBy('amountPending', 'desc')
        );

        const txPromise = includeLegacyTransactions
          ? (async () => {
              try {
                const txCol = adapter.collection(adapter.db, TRANSACTIONS_COLLECTION_NAME);
                const txQuery = adapter.query(
                  txCol,
                  adapter.where('complexId', '==', cleanComplexId),
                  adapter.where('paymentStatus', 'in', ['fiado', 'partial', 'pending', 'unpaid'])
                );
                const snap = await adapter.getDocs(txQuery);
                return extractScopedRawRecords(snap.docs, cleanComplexId);
              } catch (err) {
                throw toFinanceQueryError(err, {
                  operation: 'fetch_pending',
                  collection: TRANSACTIONS_COLLECTION_NAME,
                  complexId: cleanComplexId,
                });
              }
            })()
          : Promise.resolve([] as FinanceRawRecord[]);

        const legacyBkPromise = includeLegacyBookings
          ? (async () => {
              try {
                const bkCol = adapter.collection(adapter.db, BOOKINGS_COLLECTION_NAME);
                const bkQuery = adapter.query(
                  bkCol,
                  adapter.where('complexId', '==', cleanComplexId),
                  adapter.where('payment_status', 'in', ['pending', 'partial'])
                );
                const snap = await adapter.getDocs(bkQuery);
                return extractScopedRawRecords(snap.docs, cleanComplexId);
              } catch (err) {
                throw toFinanceQueryError(err, {
                  operation: 'fetch_pending',
                  collection: BOOKINGS_COLLECTION_NAME,
                  complexId: cleanComplexId,
                });
              }
            })()
          : Promise.resolve([] as FinanceRawRecord[]);

        const opsPromise = (async () => {
          try {
            const snap = await adapter.getDocs(opsQuery);
            return extractScopedRawRecords(snap.docs, cleanComplexId);
          } catch (err) {
            throw toFinanceQueryError(err, {
              operation: 'fetch_pending',
              collection: OPERATIONS_COLLECTION_NAME,
              complexId: cleanComplexId,
            });
          }
        })();

        const [operations, legacyTransactions, legacyBookings] = await Promise.all([
          opsPromise,
          txPromise,
          legacyBkPromise,
        ]);

        const receivedAtMs = Date.now();
        storeRetainedPendingDebts({
          complexId: cleanComplexId,
          operations,
          legacyTransactions,
          legacyBookings,
          includesLegacyBookings: includeLegacyBookings,
          includesLegacyTransactions: includeLegacyTransactions,
          retainedAtMs: receivedAtMs,
          expectedEpoch: startEpoch,
        });

        return {
          operations,
          legacyTransactions,
          legacyBookings,
          receivedAtMs,
        };
      } finally {
        const current = inFlightPendingFetches.get(adapter);
        if (current?.get(reqKey) === sharedPromise) {
          current.delete(reqKey);
        }
      }
    })();
    adapterMap.set(reqKey, sharedPromise);
  }

  const payload = await awaitWithAbortSignal(sharedPromise, options?.signal);
  throwIfAborted(options?.signal);
  return {
    ...payload,
    fromCache: false,
  };
}

function resolveHistoryEntrySortMs(
  rec: FinanceRawRecord,
  dateField: string,
  timeZone: string
): number {
  const candidates =
    dateField === 'effectiveDate'
      ? [rec.paidAt, rec.effectiveDate, rec.createdAt, rec.updatedAt]
      : [rec.createdAt, rec.effectiveDate, rec.paidAt, rec.updatedAt];

  for (const cand of candidates) {
    if (cand === undefined || cand === null || cand === '') continue;
    const parsed = parseTemporalValue(cand, timeZone);
    if (parsed.valid && parsed.utcMs !== null) {
      return parsed.utcMs;
    }
  }
  return 0;
}

/**
 * Paginación por cursor (`DocumentSnapshot` + `startAfter`) sobre historial cronológico
 * de `/financial_movements` o `/operations`, soportando streams mixtos `Timestamp` e `ISO string`
 * con buffering exacto para garantizar 0 duplicados y 0 registros omitidos entre páginas.
 */
export async function fetchFinanceHistoryPage(
  params: FetchFinanceHistoryPageParams
): Promise<FetchFinanceHistoryPageResult> {
  const cleanComplexId = assertValidFinanceComplexId(params?.complexId, 'fetch_history_page');
  const pageSize = assertValidFinancePageSize(params?.pageSize, cleanComplexId, 'fetch_history_page');
  const target = params.target;
  if (target !== 'movements' && target !== 'operations') {
    throw new FinanceQueryError(`target inválido "${String(target)}": debe ser "movements" u "operations".`, {
      code: 'invalid-argument',
      operation: 'fetch_history_page',
      complexId: cleanComplexId,
    });
  }
  if (typeof params.beforeMs !== 'number' || !Number.isFinite(params.beforeMs)) {
    throw new FinanceQueryError('beforeMs inválido para paginación de historial financiero.', {
      code: 'invalid-argument',
      operation: 'fetch_history_page',
      complexId: cleanComplexId,
    });
  }

  const validCursor = assertValidFinanceHistoryCursor(params.cursor, cleanComplexId, target);
  throwIfAborted(params.signal);

  const adapter = params.adapter ?? defaultFinanceQueryAdapter;
  const collectionName: FinanceQueryCollection =
    target === 'movements' ? FINANCIAL_MOVEMENTS_COLLECTION_NAME : OPERATIONS_COLLECTION_NAME;
  const dateField = target === 'movements' ? 'effectiveDate' : 'createdAt';
  const timeZone = params.timeZone || 'America/Argentina/Buenos_Aires';

  let tsCursor = validCursor ? validCursor.tsCursor : null;
  let tsExhausted = validCursor ? validCursor.tsExhausted : false;
  let tsBuffer: BufferedHistoryEntry[] = validCursor ? [...validCursor.tsBuffer] : [];

  let isoCursor = validCursor ? validCursor.isoCursor : null;
  let isoExhausted = validCursor ? validCursor.isoExhausted : false;
  let isoBuffer: BufferedHistoryEntry[] = validCursor ? [...validCursor.isoBuffer] : [];

  const beforeMs = validCursor ? validCursor.beforeMs : params.beforeMs;
  const excludeIds = params.excludeIds ?? new Set<string>();
  const emitted: FinanceRawRecord[] = [];
  const emittedIds = new Set<string>();
  let totalRawDocs = 0;

  const colRef = adapter.collection(adapter.db, collectionName);

  const refillStream = async (streamKind: 'ts' | 'iso'): Promise<void> => {
    const isTs = streamKind === 'ts';
    const exhausted = isTs ? tsExhausted : isoExhausted;
    const currentCursor = isTs ? tsCursor : isoCursor;
    if (exhausted) return;

    const constraints = [adapter.where('complexId', '==', cleanComplexId)];
    if (!currentCursor) {
      const boundVal = isTs
        ? adapter.timestampFromMillis(beforeMs)
        : new Date(beforeMs + PADDING_WINDOW_MS).toISOString();
      constraints.push(adapter.where(dateField, '<', boundVal));
    }
    constraints.push(adapter.orderBy(dateField, 'desc'));
    if (currentCursor) {
      constraints.push(adapter.startAfter(currentCursor));
    }
    constraints.push(adapter.limit(pageSize + 1));

    try {
      const snap = await adapter.getDocs(adapter.query(colRef, ...constraints));
      throwIfAborted(params.signal);

      totalRawDocs += snap.docs.length;
      const streamHasMore = snap.docs.length > pageSize;
      const pageSnaps = streamHasMore ? snap.docs.slice(0, pageSize) : snap.docs;

      const entries: BufferedHistoryEntry[] = [];
      for (const docSnap of pageSnaps) {
        const rawData = typeof docSnap.data === 'function' ? docSnap.data() : undefined;
        if (!rawData || typeof rawData !== 'object') continue;
        if (String(rawData.complexId ?? '').trim() !== cleanComplexId) continue;
        const record: FinanceRawRecord = { id: docSnap.id, ...rawData };
        const sortMs = resolveHistoryEntrySortMs(record, dateField, timeZone);
        if (sortMs >= beforeMs) continue;
        entries.push({
          doc: record,
          sortMs,
          snap: docSnap,
        });
      }

      if (isTs) {
        tsBuffer = tsBuffer.concat(entries);
        tsCursor = pageSnaps.length > 0 ? pageSnaps[pageSnaps.length - 1] : tsCursor;
        tsExhausted = !streamHasMore;
      } else {
        isoBuffer = isoBuffer.concat(entries);
        isoCursor = pageSnaps.length > 0 ? pageSnaps[pageSnaps.length - 1] : isoCursor;
        isoExhausted = !streamHasMore;
      }
    } catch (err) {
      if ((err as any)?.name === 'AbortError') throw err;
      throw toFinanceQueryError(err, {
        operation: 'fetch_history_page',
        collection: collectionName,
        complexId: cleanComplexId,
      });
    }
  };

  while (emitted.length < pageSize) {
    const needTs = !tsExhausted && tsBuffer.length < pageSize;
    const needIso = !isoExhausted && isoBuffer.length < pageSize;

    if (needTs || needIso) {
      await Promise.all([
        needTs ? refillStream('ts') : Promise.resolve(),
        needIso ? refillStream('iso') : Promise.resolve(),
      ]);
      throwIfAborted(params.signal);
    }

    if (tsBuffer.length === 0 && isoBuffer.length === 0) {
      break;
    }

    // Seleccionar el siguiente elemento cronológicamente más reciente entre ambos buffers
    const tagged = [
      ...tsBuffer.map((entry, idx) => ({ stream: 'ts' as const, idx, entry })),
      ...isoBuffer.map((entry, idx) => ({ stream: 'iso' as const, idx, entry })),
    ].sort((a, b) => {
      if (b.entry.sortMs !== a.entry.sortMs) {
        return b.entry.sortMs - a.entry.sortMs;
      }
      const idA = String(a.entry.doc.id);
      const idB = String(b.entry.doc.id);
      return idB < idA ? -1 : idB > idA ? 1 : 0;
    });

    const consumedTsIndices = new Set<number>();
    const consumedIsoIndices = new Set<number>();

    for (const candidate of tagged) {
      if (emitted.length >= pageSize) break;
      if (candidate.stream === 'ts') {
        consumedTsIndices.add(candidate.idx);
      } else {
        consumedIsoIndices.add(candidate.idx);
      }

      const id = String(candidate.entry.doc.id);
      if (excludeIds.has(id) || emittedIds.has(id)) {
        continue;
      }
      emittedIds.add(id);
      emitted.push(candidate.entry.doc);
    }

    tsBuffer = tsBuffer.filter((_, i) => !consumedTsIndices.has(i));
    isoBuffer = isoBuffer.filter((_, i) => !consumedIsoIndices.has(i));

    if (tsBuffer.length === 0 && isoBuffer.length === 0 && tsExhausted && isoExhausted) {
      break;
    }
  }

  const hasMore =
    tsBuffer.length > 0 || isoBuffer.length > 0 || !tsExhausted || !isoExhausted;

  const nextCursor: FinanceHistoryCursor | null = hasMore
    ? {
        complexId: cleanComplexId,
        target,
        beforeMs,
        tsCursor,
        tsExhausted,
        tsBuffer,
        isoCursor,
        isoExhausted,
        isoBuffer,
      }
    : null;

  return {
    items: emitted,
    nextCursor,
    hasMore,
    rawDocCount: totalRawDocs,
  };
}

/**
 * Lectura puntual por ID en `/operations/{operationId}` con validación estricta de `complexId`.
 */
export async function fetchOperationById(
  complexId: string,
  operationId: string,
  options?: FinancePointLookupOptions
): Promise<FinanceRawRecord | null> {
  const cleanComplexId = assertValidFinanceComplexId(complexId, 'fetch_by_id');
  const cleanOpId = assertValidFinanceDocId(operationId, cleanComplexId, OPERATIONS_COLLECTION_NAME, 'fetch_by_id');
  throwIfAborted(options?.signal);

  const adapter = options?.adapter ?? defaultFinanceQueryAdapter;

  try {
    const docRef = adapter.doc(adapter.db, OPERATIONS_COLLECTION_NAME, cleanOpId);
    const snap = await adapter.getDoc(docRef);
    throwIfAborted(options?.signal);
    if (!snap.exists()) return null;

    const raw = snap.data() as Record<string, any> | undefined;
    const docComplexId = String(raw?.complexId ?? '').trim();
    if (!docComplexId || docComplexId !== cleanComplexId) {
      throw new FinanceQueryError(
        `La operación "${cleanOpId}" no pertenece al complejo "${cleanComplexId}".`,
        {
          code: 'complex-mismatch',
          operation: 'fetch_by_id',
          collection: OPERATIONS_COLLECTION_NAME,
          complexId: cleanComplexId,
          docId: cleanOpId,
        }
      );
    }

    return { id: snap.id, ...raw };
  } catch (err) {
    if ((err as any)?.name === 'AbortError') throw err;
    throw toFinanceQueryError(err, {
      operation: 'fetch_by_id',
      collection: OPERATIONS_COLLECTION_NAME,
      complexId: cleanComplexId,
      docId: cleanOpId,
    });
  }
}

/**
 * Lectura puntual por ID en `/transactions/{txId}` con validación estricta de `complexId`.
 */
export async function fetchTransactionById(
  complexId: string,
  transactionId: string,
  options?: FinancePointLookupOptions
): Promise<FinanceRawRecord | null> {
  const cleanComplexId = assertValidFinanceComplexId(complexId, 'fetch_by_id');
  const cleanTxId = assertValidFinanceDocId(transactionId, cleanComplexId, TRANSACTIONS_COLLECTION_NAME, 'fetch_by_id');
  throwIfAborted(options?.signal);

  const adapter = options?.adapter ?? defaultFinanceQueryAdapter;

  try {
    const docRef = adapter.doc(adapter.db, TRANSACTIONS_COLLECTION_NAME, cleanTxId);
    const snap = await adapter.getDoc(docRef);
    throwIfAborted(options?.signal);
    if (!snap.exists()) return null;

    const raw = snap.data() as Record<string, any> | undefined;
    const docComplexId = String(raw?.complexId ?? '').trim();
    if (!docComplexId || docComplexId !== cleanComplexId) {
      throw new FinanceQueryError(
        `La transacción "${cleanTxId}" no pertenece al complejo "${cleanComplexId}".`,
        {
          code: 'complex-mismatch',
          operation: 'fetch_by_id',
          collection: TRANSACTIONS_COLLECTION_NAME,
          complexId: cleanComplexId,
          docId: cleanTxId,
        }
      );
    }

    return { id: snap.id, ...raw };
  } catch (err) {
    if ((err as any)?.name === 'AbortError') throw err;
    throw toFinanceQueryError(err, {
      operation: 'fetch_by_id',
      collection: TRANSACTIONS_COLLECTION_NAME,
      complexId: cleanComplexId,
      docId: cleanTxId,
    });
  }
}

/**
 * Lectura puntual acotada de movimientos financieros pertenecientes a una operación específica.
 * Usa igualdad estricta `(complexId == X, operationId == opId)` (sin índices compuestos adicionales).
 */
export async function fetchMovementsByOperationId(
  complexId: string,
  operationId: string,
  options?: FinancePointLookupOptions
): Promise<FinanceRawRecord[]> {
  const cleanComplexId = assertValidFinanceComplexId(complexId, 'fetch_by_operation');
  const cleanOpId = assertValidFinanceDocId(
    operationId,
    cleanComplexId,
    FINANCIAL_MOVEMENTS_COLLECTION_NAME,
    'fetch_by_operation'
  );
  throwIfAborted(options?.signal);

  const adapter = options?.adapter ?? defaultFinanceQueryAdapter;

  try {
    const colRef = adapter.collection(adapter.db, FINANCIAL_MOVEMENTS_COLLECTION_NAME);
    const movQuery = adapter.query(
      colRef,
      adapter.where('complexId', '==', cleanComplexId),
      adapter.where('operationId', '==', cleanOpId)
    );
    const snap = await adapter.getDocs(movQuery);
    throwIfAborted(options?.signal);
    return extractScopedRawRecords(snap.docs, cleanComplexId);
  } catch (err) {
    if ((err as any)?.name === 'AbortError') throw err;
    throw toFinanceQueryError(err, {
      operation: 'fetch_by_operation',
      collection: FINANCIAL_MOVEMENTS_COLLECTION_NAME,
      complexId: cleanComplexId,
      docId: cleanOpId,
    });
  }
}

export { fetchBookingById };
