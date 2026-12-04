import { parseTemporalValue } from '../../shared/temporal';
import type {
  FinanceCacheStats,
  FinanceRawRecord,
  FinanceTimeWindow,
} from './financeQueryTypes';
import { assertValidFinanceComplexId } from './financeQueryValidation';

export const DEFAULT_FINANCE_CACHE_TTL_MS = 2 * 60 * 1000;
export const MAX_RETAINED_FINANCE_WINDOWS_PER_COMPLEX = 12;

interface RetainedFinanceWindowEntry {
  key: string;
  complexId: string;
  window: FinanceTimeWindow;
  operations: FinanceRawRecord[];
  financialMovements: FinanceRawRecord[];
  legacyTransactions: FinanceRawRecord[];
  bookings: FinanceRawRecord[];
  includesBookings: boolean;
  includesLegacyTransactions: boolean;
  retainedAtMs: number;
}

interface RetainedPendingEntry {
  complexId: string;
  operations: FinanceRawRecord[];
  legacyTransactions: FinanceRawRecord[];
  legacyBookings: FinanceRawRecord[];
  includesLegacyBookings: boolean;
  includesLegacyTransactions: boolean;
  retainedAtMs: number;
}

const windowEntries = new Map<string, RetainedFinanceWindowEntry>();
const pendingEntries = new Map<string, RetainedPendingEntry>();
const cacheEpochByComplex = new Map<string, number>();
const invalidationListeners = new Map<string, Set<() => void>>();

function buildWindowKey(complexId: string, startMs: number, endMs: number): string {
  return `${complexId}::${startMs}::${endMs}`;
}

function cloneRecords(records: ReadonlyArray<FinanceRawRecord>): FinanceRawRecord[] {
  return records.map((r) => ({ ...r }));
}

export function getFinanceCacheEpoch(complexId: string): number {
  return cacheEpochByComplex.get(complexId) ?? 0;
}

function bumpFinanceCacheEpoch(complexId?: string): void {
  if (!complexId) {
    for (const key of cacheEpochByComplex.keys()) {
      cacheEpochByComplex.set(key, (cacheEpochByComplex.get(key) ?? 0) + 1);
    }
    for (const entry of windowEntries.values()) {
      cacheEpochByComplex.set(entry.complexId, (cacheEpochByComplex.get(entry.complexId) ?? 0) + 1);
    }
    for (const key of pendingEntries.keys()) {
      cacheEpochByComplex.set(key, (cacheEpochByComplex.get(key) ?? 0) + 1);
    }
    return;
  }
  cacheEpochByComplex.set(complexId, (cacheEpochByComplex.get(complexId) ?? 0) + 1);
}

export function subscribeToFinanceCacheInvalidation(
  complexId: string,
  callback: () => void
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

function notifyFinanceInvalidation(complexId?: string): void {
  if (!complexId) {
    for (const listeners of invalidationListeners.values()) {
      for (const cb of Array.from(listeners)) {
        try {
          cb();
        } catch {}
      }
    }
    return;
  }
  const listeners = invalidationListeners.get(complexId);
  if (!listeners) return;
  for (const cb of Array.from(listeners)) {
    try {
      cb();
    } catch {}
  }
}

function evictOverflowWindowsForComplex(complexId: string): void {
  const list: RetainedFinanceWindowEntry[] = [];
  for (const entry of windowEntries.values()) {
    if (entry.complexId === complexId) {
      list.push(entry);
    }
  }
  if (list.length <= MAX_RETAINED_FINANCE_WINDOWS_PER_COMPLEX) return;
  list.sort((a, b) => a.retainedAtMs - b.retainedAtMs);
  const toDelete = list.length - MAX_RETAINED_FINANCE_WINDOWS_PER_COMPLEX;
  for (let i = 0; i < toDelete; i++) {
    windowEntries.delete(list[i].key);
  }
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
}): boolean {
  const { complexId, expectedEpoch } = params;
  if (expectedEpoch !== undefined && getFinanceCacheEpoch(complexId) !== expectedEpoch) {
    return false;
  }
  const key = buildWindowKey(complexId, params.window.startMs, params.window.endMs);
  windowEntries.set(key, {
    key,
    complexId,
    window: { ...params.window },
    operations: cloneRecords(params.operations),
    financialMovements: cloneRecords(params.financialMovements),
    legacyTransactions: cloneRecords(params.legacyTransactions),
    bookings: cloneRecords(params.bookings),
    includesBookings: params.includesBookings,
    includesLegacyTransactions: params.includesLegacyTransactions,
    retainedAtMs: params.retainedAtMs,
  });
  evictOverflowWindowsForComplex(complexId);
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

  let best: RetainedFinanceWindowEntry | null = null;
  for (const entry of windowEntries.values()) {
    if (entry.complexId !== complexId) continue;
    if (entry.window.timeZone !== timeZone) continue;
    if (requireBookings && !entry.includesBookings) continue;
    if (requireLegacyTransactions && !entry.includesLegacyTransactions) continue;
    if (entry.window.startMs > startMs || entry.window.endMs < endMs) continue;
    if (freshnessTtlMs >= 0 && nowMs - entry.retainedAtMs > freshnessTtlMs) continue;
    if (!best || entry.retainedAtMs > best.retainedAtMs) {
      best = entry;
    }
  }

  if (!best) {
    return { hit: false };
  }

  const isExact = best.window.startMs === startMs && best.window.endMs === endMs;
  if (isExact) {
    return {
      hit: true,
      operations: cloneRecords(best.operations),
      financialMovements: cloneRecords(best.financialMovements),
      legacyTransactions: cloneRecords(best.legacyTransactions),
      bookings: cloneRecords(best.bookings),
      receivedAtMs: best.retainedAtMs,
    };
  }

  return {
    hit: true,
    operations: cloneRecords(
      filterDocsByWindowOverlap(
        best.operations,
        ['createdAt', 'effectiveDate', 'paidAt', 'updatedAt'],
        startMs,
        endMs,
        timeZone
      )
    ),
    financialMovements: cloneRecords(
      filterDocsByWindowOverlap(
        best.financialMovements,
        ['paidAt', 'effectiveDate', 'createdAt', 'updatedAt'],
        startMs,
        endMs,
        timeZone
      )
    ),
    legacyTransactions: cloneRecords(
      filterDocsByWindowOverlap(
        best.legacyTransactions,
        ['paidAt', 'createdAt', 'date'],
        startMs,
        endMs,
        timeZone
      )
    ),
    bookings: cloneRecords(best.bookings),
    receivedAtMs: best.retainedAtMs,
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
}): boolean {
  const { complexId, expectedEpoch } = params;
  if (expectedEpoch !== undefined && getFinanceCacheEpoch(complexId) !== expectedEpoch) {
    return false;
  }
  pendingEntries.set(complexId, {
    complexId,
    operations: cloneRecords(params.operations),
    legacyTransactions: cloneRecords(params.legacyTransactions),
    legacyBookings: cloneRecords(params.legacyBookings),
    includesLegacyBookings: params.includesLegacyBookings,
    includesLegacyTransactions: params.includesLegacyTransactions,
    retainedAtMs: params.retainedAtMs,
  });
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

  const entry = pendingEntries.get(complexId);
  if (!entry) return { hit: false };
  if (requireLegacyBookings && !entry.includesLegacyBookings) return { hit: false };
  if (requireLegacyTransactions && !entry.includesLegacyTransactions) return { hit: false };
  if (freshnessTtlMs >= 0 && nowMs - entry.retainedAtMs > freshnessTtlMs) return { hit: false };

  return {
    hit: true,
    operations: cloneRecords(entry.operations),
    legacyTransactions: cloneRecords(entry.legacyTransactions),
    legacyBookings: cloneRecords(entry.legacyBookings),
    receivedAtMs: entry.retainedAtMs,
  };
}

export function invalidateFinanceCache(complexId?: string): number {
  let removed = 0;

  if (!complexId) {
    bumpFinanceCacheEpoch();
    removed = windowEntries.size + pendingEntries.size;
    windowEntries.clear();
    pendingEntries.clear();
    notifyFinanceInvalidation();
    return removed;
  }

  const cleanComplexId = assertValidFinanceComplexId(complexId, 'cache_lookup');
  bumpFinanceCacheEpoch(cleanComplexId);

  for (const [key, entry] of windowEntries.entries()) {
    if (entry.complexId === cleanComplexId) {
      windowEntries.delete(key);
      removed += 1;
    }
  }
  if (pendingEntries.delete(cleanComplexId)) {
    removed += 1;
  }

  notifyFinanceInvalidation(cleanComplexId);
  return removed;
}

export function getFinanceCacheStats(complexId?: string): FinanceCacheStats {
  const cleanComplexId = complexId ? String(complexId).trim() : undefined;
  const windowKeys: string[] = [];
  for (const entry of windowEntries.values()) {
    if (cleanComplexId && entry.complexId !== cleanComplexId) continue;
    windowKeys.push(entry.key);
  }
  const pendingKeys: string[] = [];
  for (const key of pendingEntries.keys()) {
    if (cleanComplexId && key !== cleanComplexId) continue;
    pendingKeys.push(key);
  }
  return {
    windowEntryCount: windowKeys.length,
    pendingEntryCount: pendingKeys.length,
    windowKeys,
    pendingKeys,
  };
}

export function resetFinanceQueryStateForTests(): void {
  windowEntries.clear();
  pendingEntries.clear();
  cacheEpochByComplex.clear();
  invalidationListeners.clear();
}
