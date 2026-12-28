import {
  clearNavigationStateForTests,
  cloneEntityData,
  registerSessionResetHandler,
  sharedEntityStore,
  sharedQueryPageStore,
} from '../../shared/data';
import { parseTemporalValue } from '../../shared/temporal';
import { formatBookingToMatch } from '../bookings/bookingMapper';
import type {
  FinanceCacheStats,
  FinanceRawRecord,
  FinanceTimeWindow,
} from './financeQueryTypes';
import { assertValidFinanceComplexId } from './financeQueryValidation';

export const DEFAULT_FINANCE_CACHE_TTL_MS = 2 * 60 * 1000;
export const MAX_RETAINED_FINANCE_WINDOWS_PER_COMPLEX = 12;

export const FINANCE_QUERY_NAMESPACES = {
  WINDOW: 'finance_window',
  PENDING: 'finance_pending',
  HISTORY: 'finance_history',
  MOVEMENTS_BY_OPERATION: 'movements_by_operation',
} as const;

const writeGuardEpochByComplex = new Map<string, number>();
let financeCacheEpochFloor = 0;
const invalidationListeners = new Map<
  string,
  Set<(event?: InvalidateFinanceCacheOptions) => void>
>();

function buildWindowKey(complexId: string, startMs: number, endMs: number): string {
  return `${complexId}::${startMs}::${endMs}`;
}

export function getFinanceCacheEpoch(complexId: string): number {
  return Math.max(financeCacheEpochFloor, writeGuardEpochByComplex.get(complexId) ?? 0);
}

function bumpFinanceCacheEpoch(complexId?: string, bumpEntityEpochs = true): void {
  if (!complexId) {
    let maxEpoch = financeCacheEpochFloor;
    for (const ep of writeGuardEpochByComplex.values()) {
      if (ep > maxEpoch) maxEpoch = ep;
    }
    financeCacheEpochFloor = maxEpoch + 1;

    const seen = new Set<string>(writeGuardEpochByComplex.keys());
    for (const q of sharedQueryPageStore.listQueries({
      predicate: (entry) =>
        entry.collection === 'operations' ||
        entry.collection === 'financial_movements' ||
        entry.collection === 'transactions' ||
        entry.namespace === FINANCE_QUERY_NAMESPACES.PENDING,
    })) {
      seen.add(q.complexId);
    }
    for (const key of seen) {
      writeGuardEpochByComplex.set(
        key,
        Math.max(financeCacheEpochFloor, writeGuardEpochByComplex.get(key) ?? 0) + 1
      );
    }
    if (bumpEntityEpochs) {
      sharedEntityStore.bumpCollectionEpoch(undefined, 'operations');
      sharedEntityStore.bumpCollectionEpoch(undefined, 'financial_movements');
      sharedEntityStore.bumpCollectionEpoch(undefined, 'transactions');
    }
    return;
  }

  const current = Math.max(financeCacheEpochFloor, writeGuardEpochByComplex.get(complexId) ?? 0);
  writeGuardEpochByComplex.set(complexId, current + 1);
  if (bumpEntityEpochs) {
    sharedEntityStore.bumpCollectionEpoch(complexId, 'operations');
    sharedEntityStore.bumpCollectionEpoch(complexId, 'financial_movements');
    sharedEntityStore.bumpCollectionEpoch(complexId, 'transactions');
  }
}

export function subscribeToFinanceCacheInvalidation(
  complexId: string,
  callback: (event?: InvalidateFinanceCacheOptions) => void
): () => void {
  const cleanComplexId = assertValidFinanceComplexId(complexId, 'cache_lookup');
  let listeners = invalidationListeners.get(cleanComplexId);
  if (!listeners) {
    listeners = new Set();
    invalidationListeners.set(cleanComplexId, listeners);
  }
  listeners.add(callback);
  return () => {
    const current = invalidationListeners.get(cleanComplexId);
    if (!current) return;
    current.delete(callback);
    if (current.size === 0) {
      invalidationListeners.delete(cleanComplexId);
    }
  };
}

function notifyFinanceInvalidation(
  complexId?: string,
  event?: InvalidateFinanceCacheOptions
): void {
  if (!complexId) {
    for (const listeners of invalidationListeners.values()) {
      for (const cb of Array.from(listeners)) {
        try {
          cb(event);
        } catch {}
      }
    }
    return;
  }
  const listeners = invalidationListeners.get(complexId);
  if (!listeners) return;
  for (const cb of Array.from(listeners)) {
    try {
      cb(event);
    } catch {}
  }
}

function pruneOverflowWindowSubQueries(complexId: string): void {
  const activeOpsWindows = new Set<string>();
  for (const entry of sharedQueryPageStore.listQueries({
    complexId,
    collection: 'operations',
    namespace: FINANCE_QUERY_NAMESPACES.WINDOW,
  })) {
    const legacyKey = String(entry.extraMeta?.legacyKey ?? '');
    if (legacyKey) activeOpsWindows.add(legacyKey);
  }

  for (const col of ['financial_movements', 'transactions', 'bookings'] as const) {
    for (const entry of sharedQueryPageStore.listQueries({
      complexId,
      collection: col,
      namespace: FINANCE_QUERY_NAMESPACES.WINDOW,
    })) {
      const legacyKey = String(entry.extraMeta?.legacyKey ?? '');
      if (legacyKey && !activeOpsWindows.has(legacyKey)) {
        sharedQueryPageStore.invalidateQueries({
          complexId,
          queryKeys: [entry.queryKey],
          mode: 'evict',
        });
      }
    }
  }
}

function isMappedMatchRecord(rec: FinanceRawRecord | null | undefined): boolean {
  return Boolean(
    rec &&
      typeof rec === 'object' &&
      'host_name' in rec &&
      'court_id' in rec &&
      'start_time' in rec
  );
}

export function storeRetainedFinanceWindow(params: {
  complexId: string;
  window: FinanceTimeWindow;
  operations: FinanceRawRecord[];
  financialMovements: FinanceRawRecord[];
  legacyTransactions: FinanceRawRecord[];
  bookings: FinanceRawRecord[];
  includesBookings: boolean;
  includesLegacyTransactions: boolean;
  retainedAtMs: number;
  expectedEpoch?: number;
  expectedOpsEpoch?: number;
  expectedMovEpoch?: number;
  expectedTxEpoch?: number;
  expectedBookingEpoch?: number;
}): boolean {
  const { complexId, expectedEpoch } = params;
  if (expectedEpoch !== undefined && getFinanceCacheEpoch(complexId) !== expectedEpoch) {
    return false;
  }

  const windowFilters = {
    startMs: params.window.startMs,
    endMs: params.window.endMs,
    timeZone: params.window.timeZone,
  };
  const coverage = {
    kind: 'time_window' as const,
    startMs: params.window.startMs,
    endMs: params.window.endMs,
    startDate: params.window.startDate,
    endDate: params.window.endDate,
    timeZone: params.window.timeZone,
  };
  const legacyKey = buildWindowKey(complexId, params.window.startMs, params.window.endMs);

  const bookingIds: string[] = [];
  const seenBookingIds = new Set<string>();
  for (const b of params.bookings) {
    if (!b?.id) continue;
    const id = String(b.id).trim();
    if (!id || seenBookingIds.has(id)) continue;
    seenBookingIds.add(id);
    bookingIds.push(id);

    const mapped = isMappedMatchRecord(b);
    // Respetar documentos crudos ya presentes en EntityStore para `bookings` y etiquetar
    // explícitamente `mapped_match` como `transformed` para nunca satisfacer consumidores raw.
    if (
      !sharedEntityStore.hasEntity(complexId, 'bookings', id, {
        allowStale: false,
        minFidelity: 'raw',
        touchAccess: false,
      })
    ) {
      sharedEntityStore.upsertEntity({
        complexId,
        collection: 'bookings',
        documentId: id,
        data: b,
        provenance: 'window_query',
        fidelity: mapped ? 'transformed' : 'raw',
        representation: mapped ? 'mapped_match' : 'firestore_raw',
        sourceQueryKey: legacyKey,
        updatedAtMs: params.retainedAtMs,
        expectedEpoch: params.expectedBookingEpoch,
      });
    }
  }

  sharedQueryPageStore.setCompleteResult({
    descriptor: {
      complexId,
      collection: 'operations',
      namespace: FINANCE_QUERY_NAMESPACES.WINDOW,
      filters: windowFilters,
    },
    docs: params.operations,
    completeness: 'complete',
    coverage,
    provenance: 'window_query',
    fidelity: 'raw',
    representation: 'firestore_raw',
    updatedAtMs: params.retainedAtMs,
    expectedEpoch: params.expectedOpsEpoch,
    extraMeta: {
      legacyKey,
      window: { ...params.window },
      includesBookings: params.includesBookings,
      includesLegacyTransactions: params.includesLegacyTransactions,
      bookingIds,
    },
    maxEntriesInNamespace: MAX_RETAINED_FINANCE_WINDOWS_PER_COMPLEX,
  });

  sharedQueryPageStore.setCompleteResult({
    descriptor: {
      complexId,
      collection: 'financial_movements',
      namespace: FINANCE_QUERY_NAMESPACES.WINDOW,
      filters: windowFilters,
    },
    docs: params.financialMovements,
    completeness: 'complete',
    coverage,
    provenance: 'window_query',
    fidelity: 'raw',
    representation: 'firestore_raw',
    updatedAtMs: params.retainedAtMs,
    expectedEpoch: params.expectedMovEpoch,
    extraMeta: {
      legacyKey,
      window: { ...params.window },
    },
    maxEntriesInNamespace: MAX_RETAINED_FINANCE_WINDOWS_PER_COMPLEX,
  });

  if (params.includesLegacyTransactions) {
    sharedQueryPageStore.setCompleteResult({
      descriptor: {
        complexId,
        collection: 'transactions',
        namespace: FINANCE_QUERY_NAMESPACES.WINDOW,
        filters: windowFilters,
      },
      docs: params.legacyTransactions,
      completeness: 'complete',
      coverage,
      provenance: 'window_query',
      fidelity: 'raw',
      representation: 'firestore_raw',
      updatedAtMs: params.retainedAtMs,
      expectedEpoch: params.expectedTxEpoch,
      extraMeta: {
        legacyKey,
        window: { ...params.window },
      },
      maxEntriesInNamespace: MAX_RETAINED_FINANCE_WINDOWS_PER_COMPLEX,
    });
  }

  if (params.includesBookings) {
    sharedQueryPageStore.setCompleteResult({
      descriptor: {
        complexId,
        collection: 'bookings',
        namespace: FINANCE_QUERY_NAMESPACES.WINDOW,
        filters: windowFilters,
      },
      docIds: bookingIds,
      skipEntityUpsert: true,
      completeness: 'complete',
      coverage,
      provenance: 'window_query',
      updatedAtMs: params.retainedAtMs,
      expectedEpoch: params.expectedBookingEpoch,
      extraMeta: {
        legacyKey,
        window: { ...params.window },
      },
      maxEntriesInNamespace: MAX_RETAINED_FINANCE_WINDOWS_PER_COMPLEX,
    });
  }

  pruneOverflowWindowSubQueries(complexId);
  return true;
}

function resolveDocEpochMs(
  record: FinanceRawRecord,
  fields: string[],
  timeZone: string
): number | null {
  for (const f of fields) {
    const val = record[f];
    if (val === undefined || val === null || val === '') continue;
    const parsed = parseTemporalValue(val, timeZone);
    if (parsed.valid && parsed.utcMs !== null) {
      return parsed.utcMs;
    }
  }
  return null;
}

function filterDocsByWindowOverlap(
  records: ReadonlyArray<FinanceRawRecord>,
  fields: string[],
  startMs: number,
  endMs: number,
  timeZone: string
): FinanceRawRecord[] {
  // Mantiene margen de 24h al recortar subventanas desde caché igual que la consulta Firestore
  const padMs = 24 * 60 * 60 * 1000;
  const minMs = startMs - padMs;
  const maxMs = endMs + padMs;
  return records.filter((rec) => {
    const ms = resolveDocEpochMs(rec, fields, timeZone);
    if (ms === null) return true;
    return ms >= minMs && ms <= maxMs;
  });
}

export interface FinanceWindowSlicesCacheLookupResult {
  hit: boolean;
  isCompleteForRequest: boolean;
  operations: FinanceRawRecord[] | null;
  financialMovements: FinanceRawRecord[] | null;
  legacyTransactions: FinanceRawRecord[] | null;
  bookings: FinanceRawRecord[] | null;
  includesBookings: boolean;
  includesLegacyTransactions: boolean;
  receivedAtMs: number | null;
}

export function getCachedFinanceWindowSlicesCoveringRange(params: {
  complexId: string;
  startMs: number;
  endMs: number;
  timeZone: string;
  requireBookings: boolean;
  requireLegacyTransactions: boolean;
  freshnessTtlMs?: number;
  nowMs?: number;
}): FinanceWindowSlicesCacheLookupResult {
  const {
    complexId,
    startMs,
    endMs,
    timeZone,
    requireBookings,
    requireLegacyTransactions,
    freshnessTtlMs = DEFAULT_FINANCE_CACHE_TTL_MS,
    nowMs = Date.now(),
  } = params;

  const candidateOpsQueries = sharedQueryPageStore.listQueries({
    complexId,
    collection: 'operations',
    namespace: FINANCE_QUERY_NAMESPACES.WINDOW,
  });

  let bestComplete: typeof candidateOpsQueries[number] | null = null;
  let bestCore: typeof candidateOpsQueries[number] | null = null;

  for (const entry of candidateOpsQueries) {
    const win = entry.extraMeta?.window as FinanceTimeWindow | undefined;
    if (!win) continue;
    if (win.timeZone !== timeZone) continue;
    if (win.startMs > startMs || win.endMs < endMs) continue;
    if (!sharedQueryPageStore.isFresh(entry, { freshnessTtlMs, nowMs })) continue;

    const entryUpdatedAt = entry.updatedAtMs ?? 0;
    if (!bestCore || entryUpdatedAt > (bestCore.updatedAtMs ?? 0)) {
      bestCore = entry;
    }
    const includesBookings = Boolean(entry.extraMeta?.includesBookings);
    const includesTx = Boolean(entry.extraMeta?.includesLegacyTransactions);
    const satisfiesBookings = !requireBookings || includesBookings;
    const satisfiesTx = !requireLegacyTransactions || includesTx;
    if (satisfiesBookings && satisfiesTx) {
      if (!bestComplete || entryUpdatedAt > (bestComplete.updatedAtMs ?? 0)) {
        bestComplete = entry;
      }
    }
  }

  const emptyMiss: FinanceWindowSlicesCacheLookupResult = {
    hit: false,
    isCompleteForRequest: false,
    operations: null,
    financialMovements: null,
    legacyTransactions: null,
    bookings: null,
    includesBookings: false,
    includesLegacyTransactions: false,
    receivedAtMs: null,
  };

  const chosen = bestComplete ?? bestCore;
  if (!chosen) {
    return emptyMiss;
  }

  const chosenWindow = chosen.extraMeta?.window as FinanceTimeWindow;
  const includesBookings = Boolean(chosen.extraMeta?.includesBookings);
  const includesLegacyTransactions = Boolean(chosen.extraMeta?.includesLegacyTransactions);
  const windowFilters = {
    startMs: chosenWindow.startMs,
    endMs: chosenWindow.endMs,
    timeZone: chosenWindow.timeZone,
  };

  const movQuery = sharedQueryPageStore.findQuery({
    complexId,
    collection: 'financial_movements',
    namespace: FINANCE_QUERY_NAMESPACES.WINDOW,
    filters: windowFilters,
  });
  if (!movQuery || !sharedQueryPageStore.isFresh(movQuery, { freshnessTtlMs, nowMs })) {
    return emptyMiss;
  }

  const opsStrict = sharedQueryPageStore.resolveEntriesStrict<FinanceRawRecord>(chosen.queryKey, {
    allowStale: false,
    minFidelity: 'raw',
    nowMs,
  });
  const movStrict = sharedQueryPageStore.resolveEntriesStrict<FinanceRawRecord>(movQuery.queryKey, {
    allowStale: false,
    minFidelity: 'raw',
    nowMs,
  });
  if (!opsStrict.isIntact || !movStrict.isIntact) {
    return emptyMiss;
  }

  const rawOps = opsStrict.items;
  const rawMovs = movStrict.items;

  let rawTxs: FinanceRawRecord[] | null = null;
  let effectiveIncludesLegacyTransactions = false;
  if (includesLegacyTransactions) {
    const txQuery = sharedQueryPageStore.findQuery({
      complexId,
      collection: 'transactions',
      namespace: FINANCE_QUERY_NAMESPACES.WINDOW,
      filters: windowFilters,
    });
    if (txQuery && sharedQueryPageStore.isFresh(txQuery, { freshnessTtlMs, nowMs })) {
      const txStrict = sharedQueryPageStore.resolveEntriesStrict<FinanceRawRecord>(txQuery.queryKey, {
        allowStale: false,
        minFidelity: 'raw',
        nowMs,
      });
      if (txStrict.isIntact) {
        rawTxs = txStrict.items;
        effectiveIncludesLegacyTransactions = true;
      }
    }
  }

  const isExact = chosenWindow.startMs === startMs && chosenWindow.endMs === endMs;
  const operations = isExact
    ? rawOps
    : filterDocsByWindowOverlap(
        rawOps,
        ['createdAt', 'effectiveDate', 'paidAt', 'updatedAt'],
        startMs,
        endMs,
        timeZone
      );
  const financialMovements = isExact
    ? rawMovs
    : filterDocsByWindowOverlap(
        rawMovs,
        ['paidAt', 'effectiveDate', 'createdAt', 'updatedAt'],
        startMs,
        endMs,
        timeZone
      );
  const legacyTransactions =
    rawTxs !== null
      ? isExact
        ? rawTxs
        : filterDocsByWindowOverlap(
            rawTxs,
            ['paidAt', 'createdAt', 'date'],
            startMs,
            endMs,
            timeZone
          )
      : null;

  let bookings: FinanceRawRecord[] | null = null;
  let effectiveIncludesBookings = false;
  if (includesBookings) {
    const bkQuery = sharedQueryPageStore.findQuery({
      complexId,
      collection: 'bookings',
      namespace: FINANCE_QUERY_NAMESPACES.WINDOW,
      filters: windowFilters,
    });
    if (bkQuery && sharedQueryPageStore.isFresh(bkQuery, { freshnessTtlMs, nowMs })) {
      const bkStrict = sharedQueryPageStore.resolveEntriesStrict<FinanceRawRecord>(bkQuery.queryKey, {
        allowStale: false,
        minFidelity: 'transformed',
        nowMs,
      });
      if (bkStrict.isIntact) {
        effectiveIncludesBookings = true;
        bookings = bkStrict.items.map((rec) =>
          isMappedMatchRecord(rec)
            ? rec
            : (formatBookingToMatch(rec) as unknown as FinanceRawRecord)
        );
      }
    }
  }

  const isCompleteForRequest = Boolean(
    (!requireBookings || effectiveIncludesBookings) &&
      (!requireLegacyTransactions || effectiveIncludesLegacyTransactions)
  );

  return {
    hit: true,
    isCompleteForRequest,
    operations,
    financialMovements,
    legacyTransactions,
    bookings,
    includesBookings: effectiveIncludesBookings,
    includesLegacyTransactions: effectiveIncludesLegacyTransactions,
    receivedAtMs: chosen.updatedAtMs ?? nowMs,
  };
}

export function getCachedFinanceWindowCoveringRange(params: {
  complexId: string;
  startMs: number;
  endMs: number;
  timeZone: string;
  requireBookings: boolean;
  requireLegacyTransactions: boolean;
  freshnessTtlMs?: number;
  nowMs?: number;
}): {
  hit: true;
  operations: FinanceRawRecord[];
  financialMovements: FinanceRawRecord[];
  legacyTransactions: FinanceRawRecord[];
  bookings: FinanceRawRecord[];
  receivedAtMs: number;
} | { hit: false } {
  const res = getCachedFinanceWindowSlicesCoveringRange(params);
  if (!res.hit || !res.isCompleteForRequest) {
    return { hit: false };
  }
  return {
    hit: true,
    operations: res.operations ?? [],
    financialMovements: res.financialMovements ?? [],
    legacyTransactions: res.legacyTransactions ?? [],
    bookings: res.bookings ?? [],
    receivedAtMs: res.receivedAtMs ?? Date.now(),
  };
}

export function storeRetainedPendingDebts(params: {
  complexId: string;
  operations: FinanceRawRecord[];
  legacyTransactions: FinanceRawRecord[];
  legacyBookings: FinanceRawRecord[];
  includesLegacyBookings: boolean;
  includesLegacyTransactions: boolean;
  retainedAtMs: number;
  expectedEpoch?: number;
  expectedOpsEpoch?: number;
  expectedTxEpoch?: number;
  expectedBookingEpoch?: number;
}): boolean {
  const { complexId, expectedEpoch } = params;
  if (expectedEpoch !== undefined && getFinanceCacheEpoch(complexId) !== expectedEpoch) {
    return false;
  }

  sharedQueryPageStore.setCompleteResult({
    descriptor: {
      complexId,
      collection: 'operations',
      namespace: FINANCE_QUERY_NAMESPACES.PENDING,
    },
    docs: params.operations,
    completeness: 'complete',
    coverage: { kind: 'unbounded_filter' },
    provenance: 'window_query',
    fidelity: 'raw',
    representation: 'firestore_raw',
    updatedAtMs: params.retainedAtMs,
    expectedEpoch: params.expectedOpsEpoch,
    extraMeta: {
      includesLegacyBookings: params.includesLegacyBookings,
      includesLegacyTransactions: params.includesLegacyTransactions,
    },
  });

  if (params.includesLegacyTransactions) {
    sharedQueryPageStore.setCompleteResult({
      descriptor: {
        complexId,
        collection: 'transactions',
        namespace: FINANCE_QUERY_NAMESPACES.PENDING,
      },
      docs: params.legacyTransactions,
      completeness: 'complete',
      coverage: { kind: 'unbounded_filter' },
      provenance: 'window_query',
      fidelity: 'raw',
      representation: 'firestore_raw',
      updatedAtMs: params.retainedAtMs,
      expectedEpoch: params.expectedTxEpoch,
    });
  }

  if (params.includesLegacyBookings) {
    sharedQueryPageStore.setCompleteResult({
      descriptor: {
        complexId,
        collection: 'bookings',
        namespace: FINANCE_QUERY_NAMESPACES.PENDING,
      },
      docs: params.legacyBookings,
      completeness: 'complete',
      coverage: { kind: 'unbounded_filter' },
      provenance: 'window_query',
      fidelity: 'raw',
      representation: 'firestore_raw',
      updatedAtMs: params.retainedAtMs,
      expectedEpoch: params.expectedBookingEpoch,
    });
  }

  return true;
}

export function getCachedPendingDebts(params: {
  complexId: string;
  requireLegacyBookings: boolean;
  requireLegacyTransactions: boolean;
  freshnessTtlMs?: number;
  nowMs?: number;
}): {
  hit: true;
  operations: FinanceRawRecord[];
  legacyTransactions: FinanceRawRecord[];
  legacyBookings: FinanceRawRecord[];
  receivedAtMs: number;
} | { hit: false } {
  const {
    complexId,
    requireLegacyBookings,
    requireLegacyTransactions,
    freshnessTtlMs = DEFAULT_FINANCE_CACHE_TTL_MS,
    nowMs = Date.now(),
  } = params;

  const opsEntry = sharedQueryPageStore.findQuery({
    complexId,
    collection: 'operations',
    namespace: FINANCE_QUERY_NAMESPACES.PENDING,
  });
  if (!opsEntry || !sharedQueryPageStore.isFresh(opsEntry, { freshnessTtlMs, nowMs })) {
    return { hit: false };
  }

  const includesLegacyBookings = Boolean(opsEntry.extraMeta?.includesLegacyBookings);
  const includesLegacyTransactions = Boolean(opsEntry.extraMeta?.includesLegacyTransactions);
  if (requireLegacyBookings && !includesLegacyBookings) return { hit: false };
  if (requireLegacyTransactions && !includesLegacyTransactions) return { hit: false };

  const opsStrict = sharedQueryPageStore.resolveEntriesStrict<FinanceRawRecord>(opsEntry.queryKey, {
    allowStale: false,
    minFidelity: 'raw',
    nowMs,
  });
  if (!opsStrict.isIntact) {
    return { hit: false };
  }

  let legacyTransactions: FinanceRawRecord[] = [];
  if (includesLegacyTransactions) {
    const txEntry = sharedQueryPageStore.findQuery({
      complexId,
      collection: 'transactions',
      namespace: FINANCE_QUERY_NAMESPACES.PENDING,
    });
    if (!txEntry || !sharedQueryPageStore.isFresh(txEntry, { freshnessTtlMs, nowMs })) {
      return { hit: false };
    }
    const txStrict = sharedQueryPageStore.resolveEntriesStrict<FinanceRawRecord>(txEntry.queryKey, {
      allowStale: false,
      minFidelity: 'raw',
      nowMs,
    });
    if (!txStrict.isIntact) {
      return { hit: false };
    }
    legacyTransactions = txStrict.items;
  }

  let legacyBookings: FinanceRawRecord[] = [];
  if (includesLegacyBookings) {
    const bkEntry = sharedQueryPageStore.findQuery({
      complexId,
      collection: 'bookings',
      namespace: FINANCE_QUERY_NAMESPACES.PENDING,
    });
    if (!bkEntry || !sharedQueryPageStore.isFresh(bkEntry, { freshnessTtlMs, nowMs })) {
      return { hit: false };
    }
    const bkStrict = sharedQueryPageStore.resolveEntriesStrict<FinanceRawRecord>(bkEntry.queryKey, {
      allowStale: false,
      minFidelity: 'raw',
      nowMs,
    });
    if (!bkStrict.isIntact) {
      return { hit: false };
    }
    legacyBookings = bkStrict.items;
  }

  return {
    hit: true,
    operations: opsStrict.items,
    legacyTransactions,
    legacyBookings,
    receivedAtMs: opsEntry.updatedAtMs ?? nowMs,
  };
}

export type FinanceCacheCollectionName = 'operations' | 'financial_movements' | 'transactions';

export interface InvalidateFinanceCacheOptions {
  collections?: ReadonlyArray<FinanceCacheCollectionName>;
  operationIds?: ReadonlyArray<string>;
  bookingIds?: ReadonlyArray<string>;
  timeWindowMs?: { startMs: number; endMs: number };
  affectsPending?: boolean;
  userIds?: ReadonlyArray<string>;
  reason?: string;
  bumpEntityEpochs?: boolean;
}

export function upsertFinanceEntityInCache(
  complexId: string,
  collection: FinanceCacheCollectionName,
  record: FinanceRawRecord,
  options?: { updatedAtMs?: number }
): void {
  const cleanComplexId = assertValidFinanceComplexId(complexId, 'cache_lookup');
  const cleanId = String(record?.id ?? '').trim();
  if (!cleanId) return;

  sharedEntityStore.upsertEntity({
    complexId: cleanComplexId,
    collection,
    documentId: cleanId,
    data: cloneEntityData({ ...record, id: cleanId }),
    provenance: 'mutation_patch',
    fidelity: 'raw',
    representation: 'firestore_raw',
    updatedAtMs: options?.updatedAtMs ?? Date.now(),
    forceOverwrite: true,
  });
}

export function patchFinanceEntityInCache(
  complexId: string,
  collection: FinanceCacheCollectionName,
  documentId: string,
  patch: Record<string, any>,
  options?: { updatedAtMs?: number }
): void {
  const cleanComplexId = assertValidFinanceComplexId(complexId, 'cache_lookup');
  const cleanId = String(documentId ?? '').trim();
  if (!cleanId) return;

  sharedEntityStore.patchEntity({
    complexId: cleanComplexId,
    collection,
    documentId: cleanId,
    patch,
    provenance: 'mutation_patch',
    updatedAtMs: options?.updatedAtMs ?? Date.now(),
  });
}

export function deleteFinanceEntityFromCache(
  complexId: string,
  collection: FinanceCacheCollectionName,
  documentId: string,
  reason = 'deleted'
): boolean {
  const cleanComplexId = assertValidFinanceComplexId(complexId, 'cache_lookup');
  const cleanId = String(documentId ?? '').trim();
  if (!cleanId) return false;
  return sharedEntityStore.deleteEntity(cleanComplexId, collection, cleanId, reason);
}

export function getCachedFinanceEntity(
  complexId: string,
  collection: FinanceCacheCollectionName,
  documentId: string,
  options?: {
    allowStale?: boolean;
    freshnessTtlMs?: number;
    nowMs?: number;
  }
): FinanceRawRecord | null {
  const cleanComplexId = assertValidFinanceComplexId(complexId, 'cache_lookup');
  const cleanId = String(documentId ?? '').trim();
  if (!cleanId) return null;
  return sharedEntityStore.getEntity<FinanceRawRecord>(cleanComplexId, collection, cleanId, {
    allowStale: options?.allowStale ?? false,
    minFidelity: 'raw',
    freshnessTtlMs: options?.freshnessTtlMs ?? DEFAULT_FINANCE_CACHE_TTL_MS,
    nowMs: options?.nowMs,
  });
}

export function listCachedFinanceEntities(
  complexId: string,
  collection: FinanceCacheCollectionName,
  options?: {
    allowStale?: boolean;
    freshnessTtlMs?: number;
    nowMs?: number;
  }
): FinanceRawRecord[] {
  const cleanComplexId = assertValidFinanceComplexId(complexId, 'cache_lookup');
  return sharedEntityStore.listEntities<FinanceRawRecord>(
    cleanComplexId,
    collection,
    undefined,
    {
      allowStale: options?.allowStale ?? true,
      minFidelity: 'raw',
      freshnessTtlMs: options?.freshnessTtlMs,
      nowMs: options?.nowMs,
    }
  );
}

export function findCachedOperationById(
  operationId: string,
  complexId?: string,
  options?: {
    allowStale?: boolean;
    freshnessTtlMs?: number;
    nowMs?: number;
  }
): FinanceRawRecord | null {
  const cleanId = String(operationId ?? '').trim();
  if (!cleanId) return null;
  const cleanComplexId = String(complexId ?? '').trim();
  if (cleanComplexId) {
    return getCachedFinanceEntity(cleanComplexId, 'operations', cleanId, options);
  }
  const seenComplexIds = new Set<string>(sharedEntityStore.listScopeComplexIds('operations'));
  for (const entry of sharedQueryPageStore.listQueries({ collection: 'operations' })) {
    if (entry.complexId) seenComplexIds.add(entry.complexId);
  }
  for (const cId of seenComplexIds) {
    const found = sharedEntityStore.getEntity<FinanceRawRecord>(cId, 'operations', cleanId, {
      allowStale: options?.allowStale ?? false,
      minFidelity: 'raw',
      freshnessTtlMs: options?.freshnessTtlMs ?? DEFAULT_FINANCE_CACHE_TTL_MS,
      nowMs: options?.nowMs,
    });
    if (found) return found;
  }
  return null;
}

const WINDOW_QUERY_PAD_MS = 24 * 60 * 60 * 1000;

export function invalidateFinanceCache(
  complexId?: string,
  options?: InvalidateFinanceCacheOptions
): number {
  let removed = 0;

  if (!complexId) {
    bumpFinanceCacheEpoch(undefined, true);
    removed += sharedQueryPageStore.invalidateQueries({
      collection: ['operations', 'financial_movements', 'transactions'],
      mode: 'evict',
    });
    removed += sharedQueryPageStore.invalidateQueries({
      collection: 'bookings',
      namespace: FINANCE_QUERY_NAMESPACES.PENDING,
      mode: 'evict',
    });
    removed += sharedQueryPageStore.invalidateQueries({
      collection: 'bookings',
      namespace: FINANCE_QUERY_NAMESPACES.WINDOW,
      mode: 'evict',
    });
    notifyFinanceInvalidation();
    return removed;
  }

  const cleanComplexId = assertValidFinanceComplexId(complexId, 'cache_lookup');
  const isScoped = Boolean(
    options &&
      (options.collections ||
        options.operationIds !== undefined ||
        options.bookingIds !== undefined ||
        options.timeWindowMs ||
        options.affectsPending !== undefined ||
        options.userIds !== undefined)
  );

  // En invalidaciones selectivas conservamos EntityStore y páginas no afectadas, subiendo
  // únicamente writeGuardEpoch para bloquear escrituras tardías de fetches previos.
  bumpFinanceCacheEpoch(cleanComplexId, isScoped ? Boolean(options?.bumpEntityEpochs) : true);

  if (!isScoped || !options) {
    removed += sharedQueryPageStore.invalidateQueries({
      complexId: cleanComplexId,
      collection: ['operations', 'financial_movements', 'transactions'],
      mode: 'evict',
    });
    removed += sharedQueryPageStore.invalidateQueries({
      complexId: cleanComplexId,
      collection: 'bookings',
      namespace: FINANCE_QUERY_NAMESPACES.PENDING,
      mode: 'evict',
    });
    removed += sharedQueryPageStore.invalidateQueries({
      complexId: cleanComplexId,
      collection: 'bookings',
      namespace: FINANCE_QUERY_NAMESPACES.WINDOW,
      mode: 'evict',
    });

    notifyFinanceInvalidation(cleanComplexId);
    return removed;
  }

  const targetCollections = new Set<string>(
    options.collections && options.collections.length > 0
      ? options.collections
      : ['operations', 'financial_movements', 'transactions']
  );
  const opIdSet =
    options.operationIds !== undefined
      ? new Set(options.operationIds.map((id) => String(id).trim()).filter(Boolean))
      : null;
  const userIdSet =
    options.userIds !== undefined
      ? new Set(options.userIds.map((id) => String(id).trim()).filter(Boolean))
      : null;
  const winFilter = options.timeWindowMs;

  removed += sharedQueryPageStore.invalidateQueries({
    complexId: cleanComplexId,
    collection: ['operations', 'financial_movements', 'transactions'],
    mode: 'evict',
    predicate: (entry) => {
      if (!targetCollections.has(entry.collection)) {
        return false;
      }

      if (entry.namespace === FINANCE_QUERY_NAMESPACES.PENDING) {
        return options.affectsPending !== false;
      }

      if (entry.namespace === FINANCE_QUERY_NAMESPACES.MOVEMENTS_BY_OPERATION) {
        if (opIdSet !== null) {
          const entryOpId = String(entry.filters?.operationId ?? '').trim();
          return entryOpId !== '' && opIdSet.has(entryOpId);
        }
        return true;
      }

      if (entry.namespace === 'user_detail_finance') {
        if (userIdSet !== null) {
          if (userIdSet.size === 0) return false;
          const entryUserId = String(entry.filters?.userId ?? '').trim();
          if (entryUserId) {
            return userIdSet.has(entryUserId);
          }
          const metaIds = Array.isArray((entry.extraMeta as any)?.playerCandidateIds)
            ? ((entry.extraMeta as any).playerCandidateIds as any[])
                .map((id) => String(id ?? '').trim())
                .filter(Boolean)
            : [];
          if (metaIds.length > 0) {
            return metaIds.some((id) => userIdSet.has(id));
          }
          const scopeKeyStr = String(entry.filters?.scopeKey ?? '').trim();
          if (scopeKeyStr) {
            const idsMatch = /(?:^|\|)ids:([^|]*)/.exec(scopeKeyStr);
            const scopeIds = idsMatch?.[1]
              ? idsMatch[1]
                  .split(',')
                  .map((s) => s.trim())
                  .filter(Boolean)
              : [];
            if (scopeIds.length > 0) {
              return scopeIds.some((id) => userIdSet.has(id));
            }
            return false;
          }
          return true;
        }
        return true;
      }

      if (entry.namespace === FINANCE_QUERY_NAMESPACES.WINDOW || entry.namespace === 'report_period') {
        if (winFilter && entry.coverage.startMs !== undefined && entry.coverage.endMs !== undefined) {
          const paddedStart = entry.coverage.startMs - WINDOW_QUERY_PAD_MS;
          const paddedEnd = entry.coverage.endMs + WINDOW_QUERY_PAD_MS;
          return winFilter.endMs >= paddedStart && winFilter.startMs <= paddedEnd;
        }
        return true;
      }

      if (entry.namespace === FINANCE_QUERY_NAMESPACES.HISTORY) {
        if (winFilter && entry.coverage.endMs !== undefined) {
          const afterBound =
            entry.coverage.startMs !== undefined
              ? entry.coverage.startMs - WINDOW_QUERY_PAD_MS
              : -Infinity;
          return (
            winFilter.startMs <= entry.coverage.endMs + WINDOW_QUERY_PAD_MS &&
            winFilter.endMs >= afterBound
          );
        }
        return true;
      }

      return true;
    },
  });

  if (
    options.affectsPending !== false &&
    (targetCollections.has('transactions') || (options.bookingIds && options.bookingIds.length > 0))
  ) {
    removed += sharedQueryPageStore.invalidateQueries({
      complexId: cleanComplexId,
      collection: 'bookings',
      namespace: FINANCE_QUERY_NAMESPACES.PENDING,
      mode: 'evict',
    });
  }

  if (options.bookingIds && options.bookingIds.length > 0) {
    removed += sharedQueryPageStore.invalidateQueries({
      complexId: cleanComplexId,
      collection: 'bookings',
      namespace: FINANCE_QUERY_NAMESPACES.WINDOW,
      mode: 'evict',
      predicate: (entry) => {
        if (winFilter && entry.coverage.startMs !== undefined && entry.coverage.endMs !== undefined) {
          const paddedStart = entry.coverage.startMs - WINDOW_QUERY_PAD_MS;
          const paddedEnd = entry.coverage.endMs + WINDOW_QUERY_PAD_MS;
          if (winFilter.endMs < paddedStart || winFilter.startMs > paddedEnd) {
            return false;
          }
        }
        return true;
      },
    });
  }

  notifyFinanceInvalidation(cleanComplexId, options);
  return removed;
}

export function getFinanceCacheStats(complexId?: string): FinanceCacheStats {
  const cleanComplexId = complexId ? String(complexId).trim() : undefined;
  const windowOps = sharedQueryPageStore.listQueries({
    ...(cleanComplexId ? { complexId: cleanComplexId } : {}),
    collection: 'operations',
    namespace: FINANCE_QUERY_NAMESPACES.WINDOW,
  });
  const pendingOps = sharedQueryPageStore.listQueries({
    ...(cleanComplexId ? { complexId: cleanComplexId } : {}),
    collection: 'operations',
    namespace: FINANCE_QUERY_NAMESPACES.PENDING,
  });

  const windowKeys = windowOps.map((entry) =>
    String(entry.extraMeta?.legacyKey ?? entry.queryKey)
  );
  const pendingKeys = pendingOps.map((entry) => entry.complexId);

  return {
    windowEntryCount: windowKeys.length,
    pendingEntryCount: pendingKeys.length,
    windowKeys,
    pendingKeys,
  };
}

export function clearFinanceSessionState(): void {
  let maxEpoch = financeCacheEpochFloor;
  for (const ep of writeGuardEpochByComplex.values()) {
    if (ep > maxEpoch) maxEpoch = ep;
  }
  financeCacheEpochFloor = maxEpoch + 1;
  writeGuardEpochByComplex.clear();
  invalidationListeners.clear();

  for (const col of ['operations', 'financial_movements', 'transactions'] as const) {
    sharedQueryPageStore.clearScope(undefined, col);
    sharedEntityStore.clearScope(undefined, col);
  }
  sharedQueryPageStore.clearScope(undefined, 'bookings', FINANCE_QUERY_NAMESPACES.PENDING);
  sharedQueryPageStore.clearScope(undefined, 'bookings', FINANCE_QUERY_NAMESPACES.WINDOW);
}

registerSessionResetHandler(() => {
  clearFinanceSessionState();
});

export function resetFinanceQueryStateForTests(): void {
  clearFinanceSessionState();
  clearNavigationStateForTests();
}
