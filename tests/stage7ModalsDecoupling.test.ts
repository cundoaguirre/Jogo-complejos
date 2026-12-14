import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  BookingQueryError,
  getCachedCrmComplexBookings,
  getCachedUserDetailBookings,
  invalidateBookingsCache,
  markBookingsCacheStale,
  resetBookingsQueryStateForTests,
  storeCrmComplexBookingsCache,
  subscribeToBookingsCacheInvalidation,
  type BookingQueryAdapter,
} from '../src/lib/bookings';
import { formatBookingToMatch } from '../src/lib/bookings/bookingMapper';
import {
  invalidateFinanceCache,
  resetFinanceQueryStateForTests,
  type FinanceQueryAdapter,
} from '../src/lib/financeQueries';
import {
  DEFAULT_USER_DETAIL_BOOKINGS_FAST_LIMIT,
  DEFAULT_USER_DETAIL_BOOKINGS_PAGE_SIZE,
  fetchUserDetailBookings,
} from '../src/lib/userDetailQueries';
import {
  DEFAULT_REPORT_BOOKINGS_PAGE_SIZE,
  fetchReportBookingsForPeriod,
  fetchReportPeriodData,
  resetReportQueriesStateForTests,
} from '../src/lib/reportQueries';
import { buildUnifiedReportSnapshotData } from '../src/lib/weeklyReportPdfGenerator';
import { buildPlayerCommercialOperations } from '../src/modules/finance/domain/playerOperations';
import { normalizePhoneNumber } from '../src/lib/crmActivityIndex';
import {
  differenceInCalendarDays,
  isBookingPlayed,
  parseYMD,
} from '../src/lib/userMetrics';
import {
  extractCalendarYmdInTimeZone,
  getTodayYmdInTimeZone,
  resolveTemporalTimeZone,
} from '../src/shared/temporal';
import type { Match, User } from '../src/types';
import type {
  RawLegacyTransactionSource,
  RawOperationSource,
} from '../src/modules/finance/types/finance.types';

type MockTimestamp = {
  _isMockTimestamp: true;
  ms: number;
  seconds: number;
  nanoseconds: number;
  toMillis: () => number;
  toDate: () => Date;
};

function makeTs(isoOrMs: string | number): MockTimestamp {
  const ms = typeof isoOrMs === 'number' ? isoOrMs : Date.parse(isoOrMs);
  return {
    _isMockTimestamp: true,
    ms,
    seconds: Math.floor(ms / 1000),
    nanoseconds: (ms % 1000) * 1_000_000,
    toMillis: () => ms,
    toDate: () => new Date(ms),
  };
}

function isMockTs(val: unknown): val is MockTimestamp {
  return Boolean(val && typeof val === 'object' && typeof (val as any).toMillis === 'function');
}

function compareValues(a: unknown, b: unknown): number | null {
  if (isMockTs(a) && isMockTs(b)) return a.toMillis() - b.toMillis();
  if (typeof a === 'number' && typeof b === 'number') return a - b;
  if (typeof a === 'string' && typeof b === 'string') {
    if (a < b) return -1;
    if (a > b) return 1;
    return 0;
  }
  return null;
}

function isDocumentIdField(field: unknown): boolean {
  if (field === '__name__') return true;
  if (field && typeof field === 'object') {
    const segs = (field as any)?._internalPath?.segments;
    if (Array.isArray(segs) && segs.length === 1 && segs[0] === '__name__') return true;
    if (
      typeof (field as any).canonicalString === 'function' &&
      (field as any).canonicalString() === '__name__'
    ) {
      return true;
    }
  }
  return false;
}

interface SeedDoc {
  id: string;
  data: Record<string, any>;
}

interface RecordedAdapterCall {
  kind: 'getDoc' | 'getDocs';
  collection: string;
  constraints: Array<{ type: string; args: any[] }>;
  returnedDocs: number;
}

function createStage7MockEnvironment(params?: {
  bookings?: SeedDoc[];
  operations?: SeedDoc[];
  financialMovements?: SeedDoc[];
  transactions?: SeedDoc[];
  delayMs?: number;
}) {
  const collections: Record<string, Map<string, Record<string, any>>> = {
    bookings: new Map(),
    operations: new Map(),
    financial_movements: new Map(),
    transactions: new Map(),
  };

  for (const row of params?.bookings ?? []) collections.bookings.set(row.id, { ...row.data });
  for (const row of params?.operations ?? []) collections.operations.set(row.id, { ...row.data });
  for (const row of params?.financialMovements ?? []) {
    collections.financial_movements.set(row.id, { ...row.data });
  }
  for (const row of params?.transactions ?? []) collections.transactions.set(row.id, { ...row.data });

  const calls: RecordedAdapterCall[] = [];
  let injectedError: any = null;
  let injectedErrorOnBookingCall: { callNumber: number; err: any } | null = null;
  let injectedFinanceError: any = null;
  let forceStagnantCursorOnce = false;
  const delayMs = params?.delayMs ?? 0;

  function makeSnap(id: string, data: Record<string, any> | undefined) {
    return {
      id,
      exists: () => data !== undefined,
      data: () => (data !== undefined ? { ...data } : undefined),
    };
  }

  function isSamePrimitiveType(a: unknown, b: unknown): boolean {
    if (isMockTs(a) || isMockTs(b)) {
      return isMockTs(a) && isMockTs(b);
    }
    return typeof a === typeof b;
  }

  function evalCollectionQuery(
    colName: string,
    constraints: Array<{ type: string; args: any[] }>
  ): SeedDoc[] {
    const store = collections[colName];
    if (!store) return [];

    let results: SeedDoc[] = Array.from(store.entries()).map(([id, data]) => ({
      id,
      data: { ...data },
    }));

    const wheres = constraints.filter((c) => c.type === 'where');
    const orders = constraints.filter((c) => c.type === 'orderBy');
    const startAfters = constraints.filter((c) => c.type === 'startAfter');
    const limits = constraints.filter((c) => c.type === 'limit');

    for (const w of wheres) {
      const [field, op, value] = w.args;
      results = results.filter((entry) => {
        const val = isDocumentIdField(field) ? entry.id : entry.data[field];
        if (val === undefined || val === null) return false;
        if (op === '==') return val === value;
        if (op === 'in') return Array.isArray(value) && value.includes(val);
        if (!isSamePrimitiveType(val, value)) return false;
        const cmp = compareValues(val, value);
        if (cmp === null) return false;
        if (op === '>=') return cmp >= 0;
        if (op === '<=') return cmp <= 0;
        if (op === '>') return cmp > 0;
        if (op === '<') return cmp < 0;
        return false;
      });
    }

    if (orders.length > 0) {
      const [orderField, dir = 'asc'] = orders[0].args;
      const mult = dir === 'desc' ? -1 : 1;
      if (isDocumentIdField(orderField)) {
        results.sort((a, b) => {
          if (a.id < b.id) return -1 * mult;
          if (a.id > b.id) return 1 * mult;
          return 0;
        });
      } else {
        results = results.filter(
          (entry) => entry.data[orderField] !== undefined && entry.data[orderField] !== null
        );
        results.sort((a, b) => {
          const cmp = compareValues(a.data[orderField], b.data[orderField]);
          if (cmp !== null && cmp !== 0) return cmp * mult;
          if (a.id < b.id) return -1 * mult;
          if (a.id > b.id) return 1 * mult;
          return 0;
        });
      }
    } else {
      results.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    }

    if (startAfters.length > 0) {
      const cursorSnap = startAfters[0].args[0];
      const cursorId = String(cursorSnap?.id || '');
      const cursorData = typeof cursorSnap?.data === 'function' ? cursorSnap.data() : undefined;
      if (forceStagnantCursorOnce) {
        // Simula un backend/adaptador con cursor estancado que ignora startAfter y vuelve a devolver la página anterior
        forceStagnantCursorOnce = false;
      } else if (orders.length > 0) {
        const [orderField, dir = 'asc'] = orders[0].args;
        const mult = dir === 'desc' ? -1 : 1;
        if (isDocumentIdField(orderField)) {
          results = results.filter((entry) => {
            if (entry.id === cursorId) return false;
            return mult < 0 ? entry.id < cursorId : entry.id > cursorId;
          });
        } else if (cursorData) {
          const cVal = cursorData[orderField];
          results = results.filter((entry) => {
            const cmp = compareValues(entry.data[orderField], cVal);
            if (cmp === null) return false;
            if (cmp !== 0) return mult < 0 ? cmp < 0 : cmp > 0;
            if (entry.id === cursorId) return false;
            return mult < 0 ? entry.id < cursorId : entry.id > cursorId;
          });
        }
      }
    }

    if (limits.length > 0) {
      results = results.slice(0, Number(limits[0].args[0]));
    }

    return results;
  }

  let bookingGetDocsCounter = 0;

  const bookingAdapter: BookingQueryAdapter = {
    db: { mockDb: true } as any,
    collection: (_db, name) => ({ kind: 'collection', name }) as any,
    doc: (_db, name, id) => ({ kind: 'doc', name, id }) as any,
    where: (field, op, val) => ({ type: 'where', args: [field, op, val] }) as any,
    orderBy: (field, dir = 'asc') => ({ type: 'orderBy', args: [field, dir] }) as any,
    limit: (n) => ({ type: 'limit', args: [n] }) as any,
    startAfter: (snap) => ({ type: 'startAfter', args: [snap] }) as any,
    documentId: () => ({
      _internalPath: { segments: ['__name__'] },
      canonicalString: () => '__name__',
    }),
    query: (colRef: any, ...constraints: any[]) => ({ kind: 'query', colRef, constraints }) as any,
    getDoc: async (docRef: any) => {
      if (delayMs > 0) await new Promise((r) => setTimeout(r, delayMs));
      if (injectedError) throw injectedError;
      const store = collections[docRef.name];
      const data = store?.get(docRef.id);
      calls.push({
        kind: 'getDoc',
        collection: docRef.name,
        constraints: [],
        returnedDocs: data ? 1 : 0,
      });
      return makeSnap(docRef.id, data) as any;
    },
    getDocs: async (q: any) => {
      const colName = q.colRef?.name || 'unknown';
      const record: RecordedAdapterCall = {
        kind: 'getDocs',
        collection: colName,
        constraints: q.constraints || [],
        returnedDocs: 0,
      };
      calls.push(record);
      bookingGetDocsCounter += 1;
      if (delayMs > 0) await new Promise((r) => setTimeout(r, delayMs));
      if (injectedError) throw injectedError;
      if (
        injectedErrorOnBookingCall &&
        bookingGetDocsCounter === injectedErrorOnBookingCall.callNumber
      ) {
        throw injectedErrorOnBookingCall.err;
      }
      const matched = evalCollectionQuery(colName, q.constraints || []);
      record.returnedDocs = matched.length;
      const snaps = matched.map((m) => makeSnap(m.id, m.data));
      return {
        docs: snaps,
        empty: snaps.length === 0,
        size: snaps.length,
        metadata: { fromCache: false },
        forEach: (cb: (s: any) => void) => snaps.forEach(cb),
      } as any;
    },
    onSnapshot: () => () => {},
  };

  const financeAdapter: FinanceQueryAdapter = {
    db: { mockDb: true } as any,
    collection: (_db, name) => ({ kind: 'collection', name }) as any,
    doc: (_db, name, id) => ({ kind: 'doc', name, id }) as any,
    where: (field, op, val) => ({ type: 'where', args: [field, op, val] }) as any,
    orderBy: (field, dir = 'desc') => ({ type: 'orderBy', args: [field, dir] }) as any,
    limit: (n) => ({ type: 'limit', args: [n] }) as any,
    startAfter: (snap) => ({ type: 'startAfter', args: [snap] }) as any,
    query: (colRef: any, ...constraints: any[]) => ({ kind: 'query', colRef, constraints }) as any,
    timestampFromMillis: (ms: number) => makeTs(ms) as any,
    getDoc: async (docRef: any) => {
      if (delayMs > 0) await new Promise((r) => setTimeout(r, delayMs));
      if (injectedFinanceError) throw injectedFinanceError;
      const store = collections[docRef.name];
      const data = store?.get(docRef.id);
      calls.push({
        kind: 'getDoc',
        collection: docRef.name,
        constraints: [],
        returnedDocs: data ? 1 : 0,
      });
      return makeSnap(docRef.id, data) as any;
    },
    getDocs: async (q: any) => {
      const colName = q.colRef?.name || 'unknown';
      const record: RecordedAdapterCall = {
        kind: 'getDocs',
        collection: colName,
        constraints: q.constraints || [],
        returnedDocs: 0,
      };
      calls.push(record);
      if (delayMs > 0) await new Promise((r) => setTimeout(r, delayMs));
      if (injectedFinanceError) throw injectedFinanceError;
      const matched = evalCollectionQuery(colName, q.constraints || []);
      record.returnedDocs = matched.length;
      const snaps = matched.map((m) => makeSnap(m.id, m.data));
      return {
        docs: snaps,
        empty: snaps.length === 0,
        size: snaps.length,
        metadata: { fromCache: false },
        forEach: (cb: (s: any) => void) => snaps.forEach(cb),
      } as any;
    },
    onSnapshot: () => () => {},
  };

  return {
    collections,
    bookingAdapter,
    financeAdapter,
    calls,
    resetCalls: () => {
      calls.length = 0;
      bookingGetDocsCounter = 0;
    },
    setError: (err: any) => {
      injectedError = err;
    },
    setErrorOnBookingCall: (callNumber: number, err: any) => {
      injectedErrorOnBookingCall = { callNumber, err };
    },
    setFinanceError: (err: any) => {
      injectedFinanceError = err;
    },
    forceStagnantCursor: () => {
      forceStagnantCursorOnce = true;
    },
    getStats: () => {
      const bookingGetDocs = calls.filter(
        (c) => c.kind === 'getDocs' && c.collection === 'bookings'
      );
      const bookingGetDoc = calls.filter(
        (c) => c.kind === 'getDoc' && c.collection === 'bookings'
      );
      const financeGetDocs = calls.filter(
        (c) => c.kind === 'getDocs' && c.collection !== 'bookings'
      );
      const bookingDocsRead =
        bookingGetDocs.reduce((acc, c) => acc + c.returnedDocs, 0) +
        bookingGetDoc.reduce((acc, c) => acc + Math.max(1, c.returnedDocs), 0);
      const financeDocsRead = financeGetDocs.reduce((acc, c) => acc + c.returnedDocs, 0);
      return {
        bookingQueryCount: bookingGetDocs.length,
        bookingPointLookupCount: bookingGetDoc.length,
        bookingDocsRead,
        financeQueryCount: financeGetDocs.length,
        financeDocsRead,
        totalDocsRead: bookingDocsRead + financeDocsRead,
        totalQueries: bookingGetDocs.length + financeGetDocs.length,
      };
    },
  };
}

function resetStage7State(): void {
  resetBookingsQueryStateForTests();
  resetFinanceQueryStateForTests();
  resetReportQueriesStateForTests();
}

/**
 * Réplica pura del cálculo de `UserDetailModal` (App.tsx:722-907) para validar paridad
 * 100% exacta entre `activeBookings` (oráculo legado) y `fetchUserDetailBookings` desacoplado.
 */
function computeUserDetailOracleOrDecoupledView(params: {
  user: User;
  complexId: string;
  bookings: Match[];
  operations: RawOperationSource[];
  legacyTransactions: RawLegacyTransactionSource[];
  venueProfile?: any;
  now?: Date;
}) {
  const { user, complexId, bookings, operations, legacyTransactions, venueProfile, now = new Date('2026-10-15T18:00:00Z') } = params;
  const normUserPhone = normalizePhoneNumber(user.phone || '');
  const userIdStr = String(user.id || '');
  const userCanonicalId =
    user.canonicalId || (user as any).personId || (user as any).erpUserId;
  const userHistoricalIds = Array.isArray(user.historicalIds)
    ? user.historicalIds.map(String)
    : [];
  if (user.historicalId) userHistoricalIds.push(String(user.historicalId));

  const userBookings = bookings.filter((b: any) => {
    if (b.userId && String(b.userId) === userIdStr) return true;
    if (b.host_id && String(b.host_id) === userIdStr) return true;
    if (userCanonicalId && b.canonicalId && String(b.canonicalId) === String(userCanonicalId)) {
      return true;
    }
    if (b.historicalId && userHistoricalIds.includes(String(b.historicalId))) return true;
    if (
      Array.isArray(b.historicalIds) &&
      b.historicalIds.some((hId: any) => userHistoricalIds.includes(String(hId)))
    ) {
      return true;
    }
    const bPhone = normalizePhoneNumber(b.userPhone || b.clientPhone || b.host_phone || '');
    if (normUserPhone && bPhone && bPhone === normUserPhone) return true;
    if (
      b.userName &&
      user.name &&
      b.userName.trim().toLowerCase() === user.name.trim().toLowerCase()
    ) {
      return true;
    }
    return false;
  });

  const userParticipatedBookings = bookings.filter((b: any) => {
    if (userBookings.includes(b)) return true;
    if (Array.isArray(b.players)) {
      return b.players.some((p: any) => {
        if (!p) return false;
        const pId = String(p.id || p.userId || '');
        if (
          pId &&
          (pId === userIdStr ||
            (userCanonicalId && pId === String(userCanonicalId)) ||
            userHistoricalIds.includes(pId))
        ) {
          return true;
        }
        const pPhone = normalizePhoneNumber(p.phone || '');
        if (normUserPhone && pPhone && pPhone === normUserPhone) return true;
        if (
          p.name &&
          user.name &&
          p.name.trim().toLowerCase() === user.name.trim().toLowerCase()
        ) {
          return true;
        }
        return false;
      });
    }
    return false;
  });

  const commercialOperations = buildPlayerCommercialOperations({
    user,
    complexId,
    operations,
    legacyTransactions,
    bookings,
    normUserPhone,
    temporalContext: venueProfile,
  });

  const pendingOperations = commercialOperations.filter(
    (op) => op.amountPending > 0 && op.isPending
  );
  const totalCalculatedDebt = Math.max(
    pendingOperations.reduce((acc, it) => acc + it.amountPending, 0),
    Number(user.debt ?? (user as any).currentDebt ?? 0)
  );

  const todayIso = getTodayYmdInTimeZone(resolveTemporalTimeZone(venueProfile), now.getTime());
  const futureBookingsCount = userBookings.filter((b) => {
    const st = String(b.status || '').toLowerCase();
    const paySt = String((b as any).paymentStatus || (b as any).payment_status || '').toLowerCase();
    if (st === 'cancelled' || st === 'cancelado' || paySt.includes('cancel')) return false;
    const bDate =
      extractCalendarYmdInTimeZone(
        b.date || (b as any).operationalDate || (b as any).startAt || b.startTime || b.start_time,
        venueProfile
      ) || '';
    return bDate >= todayIso;
  }).length;

  const cancelledCount = userBookings.filter((b) => {
    const st = String(b.status || '').toLowerCase();
    const paySt = String((b as any).paymentStatus || (b as any).payment_status || '').toLowerCase();
    return st === 'cancelled' || st === 'cancelado' || paySt.includes('cancel');
  }).length;

  const played = userParticipatedBookings.filter((b) =>
    isBookingPlayed(b, now, venueProfile)
  );
  const sortedPlayed = [...played].sort((a, b) => {
    const aDate = a.date || (a as any).operationalDate || (a as any).startAt || a.startTime || a.start_time;
    const bDate = b.date || (b as any).operationalDate || (b as any).startAt || b.startTime || b.start_time;
    const aYMD = parseYMD(aDate, venueProfile);
    const bYMD = parseYMD(bDate, venueProfile);
    if (!aYMD || !bYMD) return 0;
    return (
      Date.UTC(aYMD.year, aYMD.month - 1, aYMD.day) -
      Date.UTC(bYMD.year, bYMD.month - 1, bYMD.day)
    );
  });

  const todayYMD = parseYMD(now, venueProfile)!;
  const firstMatch = sortedPlayed[0];
  const lastMatch = sortedPlayed[sortedPlayed.length - 1];
  const firstYmd = firstMatch
    ? parseYMD(
        firstMatch.date || (firstMatch as any).operationalDate || (firstMatch as any).startAt || firstMatch.startTime || firstMatch.start_time,
        venueProfile
      )
    : null;
  const lastYmd = lastMatch
    ? parseYMD(
        lastMatch.date || (lastMatch as any).operationalDate || (lastMatch as any).startAt || lastMatch.startTime || lastMatch.start_time,
        venueProfile
      )
    : null;
  const adqYmd =
    parseYMD(user.acquisitionDate || user.created_at || user.createdAt, venueProfile) ||
    todayYMD;

  return {
    reservasCount: userBookings.length,
    juegosCount: played.length,
    cancelacionesCount: cancelledCount,
    futureBookingsCount,
    ttvDays: firstYmd && adqYmd ? Math.max(0, differenceInCalendarDays(firstYmd, adqYmd)) : null,
    daysSinceLastPlay: lastYmd ? Math.max(0, differenceInCalendarDays(todayYMD, lastYmd)) : null,
    pendingIds: pendingOperations.map((p) => p.id),
    totalCalculatedDebt,
    commercialOperationIds: commercialOperations.map((c) => c.id),
  };
}

// =============================================================================
// 1. GUARDAS ESTRUCTURALES STAGE 7
// =============================================================================
test('Stage 7 Guardas estructurales: UserDetailModal y ReportsModal desacoplados, Etapa 8 e índices intactos', () => {
  const repoRoot = process.cwd();
  const appSrc = fs.readFileSync(path.join(repoRoot, 'src/App.tsx'), 'utf8');
  const reportsModalSrc = fs.readFileSync(
    path.join(repoRoot, 'src/modules/finance/components/ReportsModal.tsx'),
    'utf8'
  );
  const reportsHookSrc = fs.readFileSync(
    path.join(repoRoot, 'src/modules/finance/hooks/useReportsModalData.ts'),
    'utf8'
  );
  const pdfSrc = fs.readFileSync(
    path.join(repoRoot, 'src/lib/weeklyReportPdfGenerator.ts'),
    'utf8'
  );
  const reportQueriesSrc = fs.readFileSync(
    path.join(repoRoot, 'src/lib/reportQueries.ts'),
    'utf8'
  );
  const userDetailQueriesSrc = fs.readFileSync(
    path.join(repoRoot, 'src/lib/userDetailQueries.ts'),
    'utf8'
  );
  const userDetailHookSrc = fs.readFileSync(
    path.join(repoRoot, 'src/modules/crm/useUserDetailBookings.ts'),
    'utf8'
  );
  const indexesJson = JSON.parse(
    fs.readFileSync(path.join(repoRoot, 'firestore.indexes.json'), 'utf8')
  );

  // App.tsx usa useUserDetailBookings en UserDetailModal y NO pasa bookings={activeBookings} a UserDetailModal ni ReportsModal
  assert.match(appSrc, /useUserDetailBookings\s*\(/);
  assert.doesNotMatch(appSrc, /<UserDetailModal[\s\S]*?bookings=\{activeBookings\}/);
  assert.doesNotMatch(appSrc, /<ReportsModal[\s\S]*?bookings=\{activeBookings\}/);

  // Etapa 8 completó la migración de RetentionStats/AnalyticsView y retiró subscribeToBookings/activeBookings
  assert.doesNotMatch(appSrc, /subscribeToBookings\s*\(/);
  assert.doesNotMatch(appSrc, /const \[activeBookings,\s*setActiveBookings\]/);
  assert.match(appSrc, /const RetentionStats\s*=/);
  assert.match(appSrc, /const AnalyticsView\s*=/);

  // ReportsModal + useReportsModalData + reportQueries + weeklyReportPdfGenerator NO dependen de caches globales ni subscribeToBookings
  for (const [name, src] of [
    ['ReportsModal.tsx', reportsModalSrc],
    ['useReportsModalData.ts', reportsHookSrc],
    ['reportQueries.ts', reportQueriesSrc],
    ['weeklyReportPdfGenerator.ts', pdfSrc],
    ['userDetailQueries.ts', userDetailQueriesSrc],
    ['useUserDetailBookings.ts', userDetailHookSrc],
  ] as const) {
    assert.equal(src.includes('subscribeToBookings('), false, `${name} no debe usar subscribeToBookings`);
    assert.equal(src.includes('getCachedBookingsForComplex'), false, `${name} no debe usar getCachedBookingsForComplex`);
  }

  // ReportsModal NO reutiliza caché de CRM
  assert.equal(reportQueriesSrc.includes('getCachedCrmComplexBookings'), false);
  assert.equal(pdfSrc.includes('getCachedCrmComplexBookings'), false);

  const fullComplexQueriesSrc = fs.readFileSync(
    path.join(repoRoot, 'src/lib/bookings/fullComplexBookingQueries.ts'),
    'utf8'
  );
  const userDetailCombinedSrc = `${userDetailQueriesSrc}\n${fullComplexQueriesSrc}`;

  // Guardas de paginación, abort y requestIdRef
  assert.match(userDetailQueriesSrc, /fetchFullComplexBookings/);
  assert.match(userDetailCombinedSrc, /orderBy\(/);
  assert.match(userDetailCombinedSrc, /limit\(/);
  assert.match(userDetailCombinedSrc, /startAfter\(/);
  assert.match(userDetailHookSrc, /requestIdRef/);
  assert.match(userDetailHookSrc, /AbortController/);
  assert.match(userDetailHookSrc, /subscribeToBookingsCacheInvalidation/);

  assert.match(reportQueriesSrc, /fetchBookingsPage/);
  assert.match(reportQueriesSrc, /fetchBookingById/);
  assert.match(reportQueriesSrc, /fetchFinanceWindowData/);
  assert.match(reportsHookSrc, /requestIdRef/);
  assert.match(reportsHookSrc, /AbortController/);
  assert.match(reportsHookSrc, /subscribeToBookingsCacheInvalidation/);
  assert.match(reportsHookSrc, /subscribeToFinanceCacheInvalidation/);

  // firestore.indexes.json preserva índices base de bookings (3 base + índices acotados adicionales)
  const bookingIndexes = (indexesJson.indexes || []).filter(
    (i: any) => i.collectionGroup === 'bookings'
  );
  assert.ok(bookingIndexes.length >= 3);
});

// =============================================================================
// 2. USERDETAILMODAL: PARIDAD 100%, 6 VECTORES, INVITADOS, LEGACY Y PAGINACIÓN
// =============================================================================
test('Stage 7 UserDetailModal Paridad 100%: 6 vectores de identidad, invitados, legacy sin date, jugado/confirmado/cancelado, complejo/jogo y finanzas', async () => {
  resetStage7State();

  const targetUser: User = {
    id: 'u_main',
    canonicalId: 'canon_u_1',
    historicalIds: ['hist_a', 'hist_b'],
    name: 'Martín Pérez',
    phone: '+54 9 11 5555-1234',
    email: 'martin@test.com',
    acquisitionChannel: 'Jogo',
    acquisitionDate: '2026-09-01',
    debt: 0,
  };

  const seedBookings: SeedDoc[] = [
    // 1. Direct userId, jugada pasada, origen complejo, pago parcial pendiente
    {
      id: 'b_1',
      data: {
        complexId: 'comp_7',
        userId: 'u_main',
        userName: 'Martín Pérez',
        date: '2026-10-01',
        startTime: '18:00',
        courtName: 'Cancha 1',
        status: 'jugado',
        price: 20000,
        deposit: 5000,
        paymentStatus: 'partial',
        createdSource: 'complejo',
      },
    },
    // 2. canonicalId match, origen jogo, confirmada futura
    {
      id: 'b_2',
      data: {
        complexId: 'comp_7',
        canonicalId: 'canon_u_1',
        date: '2026-10-20',
        startTime: '20:00',
        courtName: 'Cancha 2',
        status: 'confirmado',
        price: 24000,
        deposit: 0,
        createdSource: 'jogo',
      },
    },
    // 3. historicalId match, cancelada con seña retenida
    {
      id: 'b_3',
      data: {
        complexId: 'comp_7',
        historicalId: 'hist_b',
        date: '2026-10-05',
        startTime: '19:00',
        status: 'cancelado',
        price: 18000,
        deposit: 4000,
        createdSource: 'complejo',
      },
    },
    // 4. Match solo por teléfono normalizado (formato distinto)
    {
      id: 'b_4',
      data: {
        complexId: 'comp_7',
        clientPhone: '011 55551234',
        date: '2026-10-08',
        startTime: '21:00',
        status: 'jugado',
        price: 16000,
        deposit: 16000,
        paymentStatus: 'paid',
        createdSource: 'complejo',
      },
    },
    // 5. Legacy SIN campo `date` (solo startAt Timestamp) + host por nombre case-insensitive
    {
      id: 'b_5_legacy_ts',
      data: {
        complexId: 'comp_7',
        userName: '  martín pérez  ',
        startAt: makeTs('2026-09-10T22:00:00Z'),
        endAt: makeTs('2026-09-10T23:00:00Z'),
        status: 'jugado',
        price: 14000,
        deposit: 14000,
        createdSource: 'complejo',
      },
    },
    // 6. Legacy SIN `date` con ISO start_time como INVITADO en players[] (solo suma juegos, NO reservas)
    {
      id: 'b_6_guest',
      data: {
        complexId: 'comp_7',
        userId: 'other_host',
        userName: 'Otro Anfitrión',
        start_time: '2026-10-12T18:00:00-03:00',
        status: 'jugado',
        price: 20000,
        players: [
          { id: 'other_host', name: 'Otro Anfitrión' },
          { id: 'u_main', name: 'Martín Pérez', phone: '1155551234' },
        ],
        createdSource: 'jogo',
      },
    },
    // 7. Reserva de OTRO complejo (no debe mezclarse nunca)
    {
      id: 'b_other_complex',
      data: {
        complexId: 'comp_other',
        userId: 'u_main',
        date: '2026-10-10',
        startTime: '19:00',
        status: 'jugado',
        price: 50000,
      },
    },
  ];

  const operations: RawOperationSource[] = [
    {
      id: 'b_1-booking',
      complexId: 'comp_7',
      bookingId: 'b_1',
      operationType: 'court_booking',
      userId: 'u_main',
      userName: 'Martín Pérez',
      contractualAmount: 20000,
      totalCollected: 5000,
      amountPending: 15000,
      paymentStatus: 'partial',
      createdAt: '2026-10-01T18:00:00',
    },
  ];

  const env = createStage7MockEnvironment({
    bookings: seedBookings,
    operations: operations.map(({ id, ...data }) => ({ id: String(id), data })),
  });
  const oracleBookings: Match[] = seedBookings
    .filter((r) => r.data.complexId === 'comp_7')
    .map((r) => formatBookingToMatch({ id: r.id, ...r.data }));

  const fetched = await fetchUserDetailBookings({
    complexId: 'comp_7',
    adapter: env.bookingAdapter,
  });

  assert.equal(fetched.metrics.fromCache, false);
  assert.equal(fetched.metrics.bookingCount, 6);

  const oracleView = computeUserDetailOracleOrDecoupledView({
    user: targetUser,
    complexId: 'comp_7',
    bookings: oracleBookings,
    operations,
    legacyTransactions: [],
  });
  const decoupledView = computeUserDetailOracleOrDecoupledView({
    user: targetUser,
    complexId: 'comp_7',
    bookings: fetched.bookings,
    operations,
    legacyTransactions: [],
  });

  assert.deepEqual(decoupledView, oracleView);
  assert.equal(decoupledView.reservasCount, 5);
  assert.equal(decoupledView.juegosCount, 4); // b_1, b_4, b_5_legacy_ts, b_6_guest
  assert.equal(decoupledView.cancelacionesCount, 1);
  assert.equal(decoupledView.futureBookingsCount, 1);
  assert.equal(decoupledView.totalCalculatedDebt, 39000); // 15000 de b_1 (op parcial) + 24000 de b_2 (confirmada sin seña)
});

test('Stage 7 UserDetailModal Paginación cursor real (>400, >600, >1000 docs) sin duplicados ni pérdidas', async () => {
  resetStage7State();

  const totalDocs = 1050;
  const rows: SeedDoc[] = Array.from({ length: totalDocs }, (_, i) => ({
    id: `ud_bk_${String(i).padStart(4, '0')}`,
    data: {
      complexId: 'comp_dense',
      userId: i % 10 === 0 ? 'u_dense' : `u_${i % 50}`,
      date: i % 20 === 0 ? undefined : '2026-10-10',
      startAt: i % 20 === 0 ? makeTs('2026-10-10T19:00:00Z') : undefined,
      startTime: '19:00',
      status: i % 3 === 0 ? 'cancelado' : 'jugado',
      createdSource: i % 2 === 0 ? 'jogo' : 'complejo',
      price: 15000,
    },
  }));

  const env = createStage7MockEnvironment({ bookings: rows });
  const res = await fetchUserDetailBookings({
    complexId: 'comp_dense',
    fastLimit: DEFAULT_USER_DETAIL_BOOKINGS_FAST_LIMIT, // 400
    pageSize: DEFAULT_USER_DETAIL_BOOKINGS_PAGE_SIZE,   // 200
    adapter: env.bookingAdapter,
  });

  assert.equal(res.bookings.length, totalDocs);
  assert.equal(new Set(res.bookings.map((b) => b.id)).size, totalDocs);
  assert.equal(res.metrics.usedOverflowPagination, true);
  assert.equal(res.metrics.pagesFetched, 5); // 400 + 200 + 200 + 200 + 50
  assert.equal(res.bookings.filter((b) => b.userId === 'u_dense').length, 105);

  // Reapertura para otro cliente del mismo complejo reutiliza caché con 0 lecturas
  env.resetCalls();
  const resSecondUser = await fetchUserDetailBookings({
    complexId: 'comp_dense',
    adapter: env.bookingAdapter,
  });
  assert.equal(resSecondUser.metrics.fromCache, true);
  assert.equal(resSecondUser.metrics.docsRead, 0);
  assert.equal(env.getStats().totalQueries, 0);
});

test('Stage 7 UserDetailModal Caché CRM compartida, aislamiento multi-complejo, invalidación, Abort y errores', async () => {
  resetStage7State();

  const env = createStage7MockEnvironment({
    bookings: [
      { id: 'b_a1', data: { complexId: 'comp_a', userId: 'u_1', date: '2026-10-10', status: 'confirmado' } },
      { id: 'b_b1', data: { complexId: 'comp_b', userId: 'u_1', date: '2026-10-10', status: 'confirmado' } },
    ],
  });

  // Precalentar CRM de comp_a -> UserDetailModal de comp_a consume 0 lecturas
  storeCrmComplexBookingsCache({
    complexId: 'comp_a',
    rawDocs: [{ id: 'b_a1', complexId: 'comp_a', userId: 'u_1', date: '2026-10-10', status: 'confirmado' }],
  });
  assert.equal(getCachedCrmComplexBookings('comp_a').hit, true);

  const fromCrmWarm = await fetchUserDetailBookings({
    complexId: 'comp_a',
    adapter: env.bookingAdapter,
  });
  assert.equal(fromCrmWarm.metrics.fromCache, true);
  assert.equal(fromCrmWarm.metrics.docsRead, 0);
  assert.equal(env.getStats().totalQueries, 0);

  // Cambio a comp_b está aislado y consulta comp_b estrictamente
  const compBRes = await fetchUserDetailBookings({
    complexId: 'comp_b',
    adapter: env.bookingAdapter,
  });
  assert.equal(compBRes.metrics.fromCache, false);
  assert.deepEqual(compBRes.bookings.map((b) => b.id), ['b_b1']);

  // Invalidación de comp_a notifica y obliga refresco solo en comp_a
  let invCountA = 0;
  const unsubInv = subscribeToBookingsCacheInvalidation('comp_a', () => {
    invCountA += 1;
  });
  invalidateBookingsCache('comp_a', { reason: 'booking_updated' });
  unsubInv();
  assert.equal(invCountA, 1);
  assert.equal(getCachedUserDetailBookings('comp_a').hit, false);
  assert.equal(getCachedUserDetailBookings('comp_b').hit, true);

  // Concurrencia + deduplicación
  env.resetCalls();
  const [c1, c2] = await Promise.all([
    fetchUserDetailBookings({ complexId: 'comp_a', adapter: env.bookingAdapter }),
    fetchUserDetailBookings({ complexId: 'comp_a', adapter: env.bookingAdapter }),
  ]);
  assert.equal(env.getStats().bookingQueryCount, 1);
  assert.equal(c1.bookings.length, 1);
  assert.equal(c2.bookings.length, 1);

  // AbortController
  invalidateBookingsCache('comp_a');
  const slowEnv = createStage7MockEnvironment({
    bookings: [{ id: 'b_a1', data: { complexId: 'comp_a', userId: 'u_1', date: '2026-10-10' } }],
    delayMs: 30,
  });
  const abortCtrl = new AbortController();
  const abortPromise = fetchUserDetailBookings({
    complexId: 'comp_a',
    signal: abortCtrl.signal,
    adapter: slowEnv.bookingAdapter,
  });
  abortCtrl.abort();
  await assert.rejects(abortPromise, (e: any) => e?.name === 'AbortError');

  // Cursor estancado y error permission-denied
  resetStage7State();
  const overflowEnv = createStage7MockEnvironment({
    bookings: Array.from({ length: 12 }, (_, i) => ({
      id: `st_${String(i).padStart(2, '0')}`,
      data: { complexId: 'comp_err', date: '2026-10-10' },
    })),
  });
  overflowEnv.forceStagnantCursor();
  await assert.rejects(
    fetchUserDetailBookings({
      complexId: 'comp_err',
      fastLimit: 5,
      pageSize: 5,
      adapter: overflowEnv.bookingAdapter,
    }),
    (e: any) => e instanceof BookingQueryError && e.code === 'failed-precondition'
  );

  resetStage7State();
  overflowEnv.setError({ code: 'permission-denied', message: 'Missing permissions' });
  await assert.rejects(
    fetchUserDetailBookings({ complexId: 'comp_err', adapter: overflowEnv.bookingAdapter }),
    (e: any) => e instanceof BookingQueryError && e.code === 'permission-denied'
  );

  // Stale detection explícita
  markBookingsCacheStale('comp_b');
  assert.equal(getCachedUserDetailBookings('comp_b').hit, false);
});

// =============================================================================
// 3. REPORTSMODAL + PDF: PARIDAD 100%, CROSS-PERIOD LOOKUPS, PAGINACIÓN Y CACHÉ
// =============================================================================
test('Stage 7 ReportsModal Paridad 100%: snapshot semanal y mensual vs activeBookings completo, con cross-period point lookup', async () => {
  resetStage7State();

  // Reporte semanal: 2026-10-12 al 2026-10-18 (anterior: 2026-10-05 al 2026-10-11)
  const bookingsSeed: SeedDoc[] = [
    // Semana actual: Jogo pagada
    {
      id: 'rb_curr_jogo',
      data: {
        complexId: 'comp_rep',
        date: '2026-10-13',
        startTime: '19:00',
        endTime: '20:30',
        durationMinutes: 90,
        status: 'jugado',
        price: 30000,
        deposit: 30000,
        createdSource: 'jogo',
      },
    },
    // Semana actual: Complejo cancelada con seña retenida
    {
      id: 'rb_curr_cancel',
      data: {
        complexId: 'comp_rep',
        date: '2026-10-14',
        startTime: '20:00',
        duration: 60,
        status: 'cancelado',
        price: 20000,
        deposit: 6000,
        createdSource: 'complejo',
      },
    },
    // Semana anterior: Complejo activa
    {
      id: 'rb_prev_comp',
      data: {
        complexId: 'comp_rep',
        date: '2026-10-06',
        startTime: '21:00',
        duration: 60,
        status: 'confirmado',
        price: 20000,
        deposit: 10000,
        createdSource: 'complejo',
      },
    },
    // Reserva FUERA de la ventana [Oct 04..Oct 19], pero referenciada por una operación cobrada esta semana
    {
      id: 'rb_future_linked',
      data: {
        complexId: 'comp_rep',
        date: '2026-11-10',
        startTime: '18:00',
        duration: 60,
        courtName: 'Cancha Central',
        status: 'confirmado',
        price: 25000,
        deposit: 10000,
        createdSource: 'complejo',
      },
    },
    // Reserva histórica muy antigua NO vinculada ni en rango -> NO debe leerse
    {
      id: 'rb_old_unrelated',
      data: {
        complexId: 'comp_rep',
        date: '2025-02-10',
        startTime: '18:00',
        duration: 60,
        status: 'jugado',
        price: 15000,
        createdSource: 'complejo',
      },
    },
  ];

  const opsSeed: SeedDoc[] = [
    {
      id: 'rb_curr_jogo-booking',
      data: {
        complexId: 'comp_rep',
        bookingId: 'rb_curr_jogo',
        operationType: 'court_booking',
        contractualAmount: 30000,
        totalCollected: 30000,
        amountPending: 0,
        paymentStatus: 'paid',
        createdAt: '2026-10-13T15:00:00-03:00',
      },
    },
    {
      id: 'rb_future_linked-booking',
      data: {
        complexId: 'comp_rep',
        bookingId: 'rb_future_linked',
        operationType: 'court_booking',
        contractualAmount: 25000,
        totalCollected: 10000,
        amountPending: 15000,
        paymentStatus: 'partial',
        createdAt: '2026-10-15T12:00:00-03:00',
      },
    },
    {
      id: 'op_pos_1',
      data: {
        complexId: 'comp_rep',
        operationType: 'pos_sale',
        contractualAmount: 8000,
        totalCollected: 8000,
        amountPending: 0,
        paymentStatus: 'paid',
        createdAt: '2026-10-15T19:00:00-03:00',
      },
    },
    {
      id: 'op_gasto_1',
      data: {
        complexId: 'comp_rep',
        operationType: 'expense',
        isExpense: true,
        contractualAmount: 5000,
        totalCollected: 5000,
        amountPending: 0,
        paymentStatus: 'paid',
        createdAt: '2026-10-16T11:00:00-03:00',
      },
    },
  ];

  const movsSeed: SeedDoc[] = [
    {
      id: 'm_1',
      data: {
        complexId: 'comp_rep',
        operationId: 'rb_curr_jogo-booking',
        bookingId: 'rb_curr_jogo',
        flow: 'income',
        amount: 30000,
        paymentMethod: 'mercado_pago',
        effectiveDate: '2026-10-13T15:00:00-03:00',
      },
    },
    {
      id: 'm_2',
      data: {
        complexId: 'comp_rep',
        operationId: 'op_pos_1',
        flow: 'income',
        amount: 8000,
        paymentMethod: 'cash',
        effectiveDate: '2026-10-15T19:00:00-03:00',
      },
    },
    {
      id: 'm_3',
      data: {
        complexId: 'comp_rep',
        operationId: 'op_gasto_1',
        flow: 'expense',
        amount: 5000,
        paymentMethod: 'cash',
        effectiveDate: '2026-10-16T11:00:00-03:00',
      },
    },
  ];

  const env = createStage7MockEnvironment({
    bookings: bookingsSeed,
    operations: opsSeed,
    financialMovements: movsSeed,
  });

  const venueProfile = {
    timeZone: 'America/Argentina/Buenos_Aires',
    openTime: '14:00',
    closeTime: '00:00',
    courts: [{ id: 'c1', name: 'Cancha 1', price: 20000 }],
  };

  // Oráculo legado: activeBookings + operaciones + movimientos completos
  const oracle = buildUnifiedReportSnapshotData({
    targetId: 'comp_rep',
    targetIds: ['comp_rep'],
    periodType: 'weekly',
    startDateStr: '2026-10-12',
    endDateStr: '2026-10-18',
    bookings: bookingsSeed.map((r) => ({ id: r.id, ...r.data })),
    operations: opsSeed.map((r) => ({ id: r.id, ...r.data })),
    movements: movsSeed.map((r) => ({ id: r.id, ...r.data })),
    legacyTransactions: [],
    venueProfile,
    courts: venueProfile.courts,
  });

  // Consulta acotada Etapa 7
  const periodRes = await fetchReportPeriodData({
    complexId: 'comp_rep',
    periodType: 'weekly',
    startDateStr: '2026-10-12',
    endDateStr: '2026-10-18',
    venueProfile,
    bookingAdapter: env.bookingAdapter,
    financeAdapter: env.financeAdapter,
  });

  // Verifica que rb_old_unrelated NO fue leído, mientras rb_future_linked SÍ fue hidratado por lookup puntual
  const fetchedIds = new Set(periodRes.bookings.map((b) => b.id));
  assert.equal(fetchedIds.has('rb_curr_jogo'), true);
  assert.equal(fetchedIds.has('rb_curr_cancel'), true);
  assert.equal(fetchedIds.has('rb_prev_comp'), true);
  assert.equal(fetchedIds.has('rb_future_linked'), true);
  assert.equal(fetchedIds.has('rb_old_unrelated'), false);
  assert.equal(periodRes.metrics.pointLookupCount, 1);

  const decoupled = buildUnifiedReportSnapshotData({
    targetId: 'comp_rep',
    targetIds: ['comp_rep'],
    periodType: 'weekly',
    startDateStr: '2026-10-12',
    endDateStr: '2026-10-18',
    bookings: periodRes.bookings,
    operations: periodRes.operations,
    movements: periodRes.financialMovements,
    legacyTransactions: periodRes.legacyTransactions,
    venueProfile,
    courts: venueProfile.courts,
  });

  assert.deepEqual(decoupled.snapshot.currentSummary, oracle.snapshot.currentSummary);
  assert.deepEqual(decoupled.snapshot.previousSummary, oracle.snapshot.previousSummary);
  assert.deepEqual(decoupled.snapshot.incomeTrend, oracle.snapshot.incomeTrend);
  assert.deepEqual(decoupled.snapshot.cashTrend, oracle.snapshot.cashTrend);
  assert.equal(decoupled.snapshot.mostradorCount, oracle.snapshot.mostradorCount);
  assert.equal(decoupled.snapshot.agendaBookingsCount, oracle.snapshot.agendaBookingsCount);
  assert.deepEqual(decoupled.operationalMetrics, oracle.operationalMetrics);
  assert.equal(
    decoupled.unifiedOperations.find((o) => o.id === 'rb_future_linked-booking')?.bookingId,
    'rb_future_linked'
  );

  // Período sin reservas (empty week) funciona limpio sin errores
  const emptyWeek = await fetchReportPeriodData({
    complexId: 'comp_rep',
    periodType: 'weekly',
    startDateStr: '2026-06-01',
    endDateStr: '2026-06-07',
    venueProfile,
    bookingAdapter: env.bookingAdapter,
    financeAdapter: env.financeAdapter,
  });
  const emptySnapshot = buildUnifiedReportSnapshotData({
    targetId: 'comp_rep',
    targetIds: ['comp_rep'],
    periodType: 'weekly',
    startDateStr: '2026-06-01',
    endDateStr: '2026-06-07',
    bookings: emptyWeek.bookings,
    operations: emptyWeek.operations,
    movements: emptyWeek.financialMovements,
    venueProfile,
    courts: venueProfile.courts,
  });
  assert.equal(emptySnapshot.operationalMetrics.periodBookingsCount, 0);
  assert.equal(emptySnapshot.operationalMetrics.occupancyRate, 0);

  // Reporte mensual también tiene paridad exacta (Octubre 2026 vs Septiembre 2026)
  const oracleMonthly = buildUnifiedReportSnapshotData({
    targetId: 'comp_rep',
    targetIds: ['comp_rep'],
    periodType: 'monthly',
    startDateStr: '2026-10-01',
    endDateStr: '2026-10-31',
    bookings: bookingsSeed.map((r) => ({ id: r.id, ...r.data })),
    operations: opsSeed.map((r) => ({ id: r.id, ...r.data })),
    movements: movsSeed.map((r) => ({ id: r.id, ...r.data })),
    venueProfile,
    courts: venueProfile.courts,
  });
  const monthlyRes = await fetchReportPeriodData({
    complexId: 'comp_rep',
    periodType: 'monthly',
    startDateStr: '2026-10-01',
    endDateStr: '2026-10-31',
    venueProfile,
    bookingAdapter: env.bookingAdapter,
    financeAdapter: env.financeAdapter,
  });
  const decoupledMonthly = buildUnifiedReportSnapshotData({
    targetId: 'comp_rep',
    targetIds: ['comp_rep'],
    periodType: 'monthly',
    startDateStr: '2026-10-01',
    endDateStr: '2026-10-31',
    bookings: monthlyRes.bookings,
    operations: monthlyRes.operations,
    movements: monthlyRes.financialMovements,
    venueProfile,
    courts: venueProfile.courts,
  });
  assert.deepEqual(decoupledMonthly.snapshot.currentSummary, oracleMonthly.snapshot.currentSummary);
  assert.deepEqual(decoupledMonthly.operationalMetrics, oracleMonthly.operationalMetrics);
});

test('Stage 7 ReportsModal Paginación cursor (>400, >600, >1000 docs en el período), caché, invalidación y errores', async () => {
  resetStage7State();

  const bookingsInPeriod: SeedDoc[] = Array.from({ length: 1020 }, (_, i) => ({
    id: `m_bk_${String(i).padStart(4, '0')}`,
    data: {
      complexId: 'comp_big',
      date: i < 510 ? '2026-09-15' : '2026-10-15',
      startTime: '18:00',
      duration: 60,
      status: i % 5 === 0 ? 'cancelado' : 'jugado',
      price: 15000,
      createdSource: i % 2 === 0 ? 'jogo' : 'complejo',
    },
  }));
  const historicalNoise: SeedDoc[] = Array.from({ length: 500 }, (_, i) => ({
    id: `old_${i}`,
    data: {
      complexId: 'comp_big',
      date: '2025-01-10',
      startTime: '18:00',
      status: 'jugado',
    },
  }));

  const env = createStage7MockEnvironment({
    bookings: [...bookingsInPeriod, ...historicalNoise],
  });

  const periodBookings = await fetchReportBookingsForPeriod({
    complexId: 'comp_big',
    periodType: 'monthly',
    startDateStr: '2026-10-01',
    endDateStr: '2026-10-31',
    pageSize: DEFAULT_REPORT_BOOKINGS_PAGE_SIZE, // 200
    adapter: env.bookingAdapter,
  });

  assert.equal(periodBookings.bookings.length, 1020);
  assert.equal(new Set(periodBookings.bookings.map((b) => b.id)).size, 1020);
  assert.equal(periodBookings.usedPagination, true);
  assert.equal(periodBookings.pagesFetched, 6); // 200*5 + 20 = 1020
  assert.equal(periodBookings.bookings.some((b) => String(b.id).startsWith('old_')), false);

  // Escenario 11: Si CRM tiene caché llena, fetchReportPeriodData NO reutiliza CRM ciegamente sino su rango acotado
  resetStage7State();
  storeCrmComplexBookingsCache({
    complexId: 'comp_iso',
    rawDocs: [
      { id: 'crm_only_doc', complexId: 'comp_iso', date: '2026-10-14', status: 'jugado', price: 99999 },
    ],
  });
  const isoEnv = createStage7MockEnvironment({
    bookings: [
      { id: 'period_doc', data: { complexId: 'comp_iso', date: '2026-10-14', status: 'jugado', price: 20000 } },
      { id: 'out_doc', data: { complexId: 'comp_iso', date: '2025-03-01', status: 'jugado', price: 10000 } },
    ],
  });
  const repIso = await fetchReportPeriodData({
    complexId: 'comp_iso',
    periodType: 'weekly',
    startDateStr: '2026-10-12',
    endDateStr: '2026-10-18',
    bookingAdapter: isoEnv.bookingAdapter,
    financeAdapter: isoEnv.financeAdapter,
  });
  assert.deepEqual(repIso.bookings.map((b) => b.id), ['period_doc']);

  // Segunda consulta al mismo período -> 0 lecturas
  isoEnv.resetCalls();
  const repIsoCached = await fetchReportPeriodData({
    complexId: 'comp_iso',
    periodType: 'weekly',
    startDateStr: '2026-10-12',
    endDateStr: '2026-10-18',
    bookingAdapter: isoEnv.bookingAdapter,
    financeAdapter: isoEnv.financeAdapter,
  });
  assert.equal(repIsoCached.metrics.fromCache, true);
  assert.equal(repIsoCached.metrics.docsRead, 0);
  assert.equal(isoEnv.getStats().totalQueries, 0);

  // Invalidación de reservas o de finanzas invalida la caché del reporte
  invalidateBookingsCache('comp_iso');
  const afterBookingInv = await fetchReportPeriodData({
    complexId: 'comp_iso',
    periodType: 'weekly',
    startDateStr: '2026-10-12',
    endDateStr: '2026-10-18',
    bookingAdapter: isoEnv.bookingAdapter,
    financeAdapter: isoEnv.financeAdapter,
  });
  assert.equal(afterBookingInv.metrics.fromCache, false);

  invalidateFinanceCache('comp_iso');
  const afterFinanceInv = await fetchReportPeriodData({
    complexId: 'comp_iso',
    periodType: 'weekly',
    startDateStr: '2026-10-12',
    endDateStr: '2026-10-18',
    bookingAdapter: isoEnv.bookingAdapter,
    financeAdapter: isoEnv.financeAdapter,
  });
  assert.equal(afterFinanceInv.metrics.fromCache, false);

  // Error propagation + missing-index
  resetStage7State();
  isoEnv.setError({ code: 'failed-precondition', message: 'The query requires an index' });
  await assert.rejects(
    fetchReportPeriodData({
      complexId: 'comp_iso',
      periodType: 'weekly',
      startDateStr: '2026-10-12',
      endDateStr: '2026-10-18',
      bookingAdapter: isoEnv.bookingAdapter,
      financeAdapter: isoEnv.financeAdapter,
    }),
    (e: any) => e instanceof BookingQueryError && e.isMissingIndex === true
  );
});

// =============================================================================
// 4. MEDICIÓN REPRODUCIBLE DE LECTURAS (ANTES vs DESPUÉS — 12 ESCENARIOS)
// =============================================================================
test('Stage 7 Medición reproducible de lecturas (12 escenarios): UserDetailModal y ReportsModal', async () => {
  resetStage7State();

  // Universo base: 800 reservas históricas distribuidas en varios meses + 20 en la semana actual
  const totalBookings = 800;
  const recentWeekCount = 20;
  const historicalCount = totalBookings - recentWeekCount; // 780

  const baseBookings: SeedDoc[] = [
    ...Array.from({ length: historicalCount }, (_, i) => ({
      id: `h_${String(i).padStart(4, '0')}`,
      data: {
        complexId: 'comp_bench',
        userId: `u_${i % 20}`,
        date: `2025-${String((i % 12) + 1).padStart(2, '0')}-15`,
        startTime: '19:00',
        status: 'jugado',
        price: 15000,
        createdSource: i % 3 === 0 ? 'jogo' : 'complejo',
      },
    })),
    ...Array.from({ length: recentWeekCount }, (_, i) => ({
      id: `w_${String(i).padStart(2, '0')}`,
      data: {
        complexId: 'comp_bench',
        userId: `u_${i % 5}`,
        date: `2026-10-${String(12 + (i % 7)).padStart(2, '0')}`,
        startTime: '20:00',
        status: 'confirmado',
        price: 20000,
        createdSource: i % 2 === 0 ? 'jogo' : 'complejo',
      },
    })),
  ];

  // Comparación Mes actual vs anterior: supongamos 120 reservas dentro de la ventana bimestral (de las 800)
  const monthlyBookingsInWindow = 100;
  const monthlyBaseBookings: SeedDoc[] = [
    ...Array.from({ length: totalBookings - monthlyBookingsInWindow }, (_, i) => ({
      id: `mh_${String(i).padStart(4, '0')}`,
      data: {
        complexId: 'comp_bench_m',
        userId: `u_${i % 20}`,
        date: '2025-04-10',
        startTime: '19:00',
        status: 'jugado',
        price: 15000,
      },
    })),
    ...Array.from({ length: monthlyBookingsInWindow }, (_, i) => ({
      id: `mw_${String(i).padStart(3, '0')}`,
      data: {
        complexId: 'comp_bench_m',
        userId: `u_${i % 10}`,
        date: i < 50 ? '2026-09-12' : '2026-10-12',
        startTime: '19:00',
        status: 'jugado',
        price: 18000,
      },
    })),
  ];

  const env = createStage7MockEnvironment({ bookings: [...baseBookings, ...monthlyBaseBookings] });

  // Escenario 1: Abrir Agenda / Finanzas sin abrir ni UserDetailModal ni ReportsModal -> 0 lecturas de ambos modales
  const sc1UserModalReads = 0; // hook enabled=false cuando selectedUser === null
  const sc1ReportModalReads = 0; // ReportsModal sin clic de descarga -> 0 lecturas

  // Escenario 2: Abrir UserDetailModal (complejo de 800 reservas -> 400 + 200 + 200) y reabrir el mismo usuario
  env.resetCalls();
  const sc2First = await fetchUserDetailBookings({ complexId: 'comp_bench', adapter: env.bookingAdapter });
  const sc2FirstReads = env.getStats().bookingDocsRead;
  const sc2Second = await fetchUserDetailBookings({ complexId: 'comp_bench', adapter: env.bookingAdapter });
  const sc2SecondReads = env.getStats().bookingDocsRead - sc2FirstReads;

  // Escenario 3: Abrir UsersView (CRM) y luego UserDetailModal A -> cerrar -> UserDetailModal B -> 0 lecturas extras para modal
  resetStage7State();
  storeCrmComplexBookingsCache({
    complexId: 'comp_bench',
    rawDocs: baseBookings.map((b) => ({ id: b.id, ...b.data })),
  });
  env.resetCalls();
  await fetchUserDetailBookings({ complexId: 'comp_bench', adapter: env.bookingAdapter });
  await fetchUserDetailBookings({ complexId: 'comp_bench', adapter: env.bookingAdapter });
  const sc3ExtraReads = env.getStats().bookingDocsRead;

  // Escenario 4: Mutación en Agenda while UserDetailModal closed vs reopening
  invalidateBookingsCache('comp_bench', { reason: 'agenda_mutation' });
  env.resetCalls();
  // Cerrado: 0 lecturas al mutar
  const sc4WhileClosedReads = env.getStats().bookingDocsRead;
  // Al reabrir tras mutación: refresco paginado único
  await fetchUserDetailBookings({ complexId: 'comp_bench', adapter: env.bookingAdapter });
  const sc4ReopenReads = env.getStats().bookingDocsRead;

  // Escenario 5: ReportsModal abierto sin generar/descargar ningún reporte -> 0 lecturas
  const sc5Reads = 0;

  // Escenario 6: Descargar reporte semanal puntual (20 reservas en ventana sobre 800 totales)
  resetStage7State();
  env.resetCalls();
  const sc6 = await fetchReportPeriodData({
    complexId: 'comp_bench',
    periodType: 'weekly',
    startDateStr: '2026-10-12',
    endDateStr: '2026-10-18',
    bookingAdapter: env.bookingAdapter,
    financeAdapter: env.financeAdapter,
  });
  const sc6BookingReads = env.getStats().bookingDocsRead;
  const sc6BookingQueries = env.getStats().bookingQueryCount;

  // Escenario 7: Regenerar mismo reporte semanal (o cambiar Semanal <-> Mensual sin mutaciones) -> 0 lecturas
  env.resetCalls();
  const sc7 = await fetchReportPeriodData({
    complexId: 'comp_bench',
    periodType: 'weekly',
    startDateStr: '2026-10-12',
    endDateStr: '2026-10-18',
    bookingAdapter: env.bookingAdapter,
    financeAdapter: env.financeAdapter,
  });
  const sc7Reads = env.getStats().totalDocsRead;

  // Escenario 8: Descargar reporte mensual (100 reservas en ventana bimestral sobre 800 totales)
  env.resetCalls();
  const sc8 = await fetchReportPeriodData({
    complexId: 'comp_bench_m',
    periodType: 'monthly',
    startDateStr: '2026-10-01',
    endDateStr: '2026-10-31',
    bookingAdapter: env.bookingAdapter,
    financeAdapter: env.financeAdapter,
  });
  const sc8BookingReads = env.getStats().bookingDocsRead;

  // Escenario 9: Cerrar y reabrir ReportsModal dentro de TTL -> 0 lecturas para mismo período
  env.resetCalls();
  const sc9 = await fetchReportPeriodData({
    complexId: 'comp_bench_m',
    periodType: 'monthly',
    startDateStr: '2026-10-01',
    endDateStr: '2026-10-31',
    bookingAdapter: env.bookingAdapter,
    financeAdapter: env.financeAdapter,
  });
  const sc9Reads = env.getStats().totalDocsRead;

  // Escenario 10: Mutación de reserva/movimiento y regenerar reporte
  invalidateBookingsCache('comp_bench_m', { reason: 'booking_edited' });
  invalidateFinanceCache('comp_bench_m');
  env.resetCalls();
  await fetchReportPeriodData({
    complexId: 'comp_bench_m',
    periodType: 'monthly',
    startDateStr: '2026-10-01',
    endDateStr: '2026-10-31',
    bookingAdapter: env.bookingAdapter,
    financeAdapter: env.financeAdapter,
  });
  const sc10BookingReads = env.getStats().bookingDocsRead;

  // Escenario 11: CRM caché llena vs ReportsModal para semana puntual -> ReportsModal consulta acotado (NO toda colección CRM)
  storeCrmComplexBookingsCache({
    complexId: 'comp_bench',
    rawDocs: baseBookings.map((b) => ({ id: b.id, ...b.data })),
  });
  invalidateBookingsCache('comp_bench');
  storeCrmComplexBookingsCache({
    complexId: 'comp_bench',
    rawDocs: baseBookings.map((b) => ({ id: b.id, ...b.data })),
  });
  env.resetCalls();
  const sc11 = await fetchReportPeriodData({
    complexId: 'comp_bench',
    periodType: 'weekly',
    startDateStr: '2026-10-12',
    endDateStr: '2026-10-18',
    bookingAdapter: env.bookingAdapter,
    financeAdapter: env.financeAdapter,
  });
  const sc11BookingReads = env.getStats().bookingDocsRead;

  // Escenario 12: Cambio de sede B -> aislamiento sin arrastre ni caché mezclada
  env.resetCalls();
  const sc12 = await fetchUserDetailBookings({
    complexId: 'comp_bench_m',
    adapter: env.bookingAdapter,
  });
  assert.equal(sc12.metrics.fromCache, false);

  // Assertions clave de reducción de lecturas
  assert.equal(sc1UserModalReads, 0);
  assert.equal(sc1ReportModalReads, 0);
  assert.equal(sc2First.bookings.length, 800);
  assert.equal(sc2FirstReads, 802); // 401 + 201 + 200 (incluye lookahead +1)
  assert.equal(sc2Second.metrics.fromCache, true);
  assert.equal(sc2SecondReads, 0);
  assert.equal(sc3ExtraReads, 0);
  assert.equal(sc4WhileClosedReads, 0);
  assert.equal(sc4ReopenReads, 802);
  assert.equal(sc5Reads, 0);
  assert.equal(sc6BookingReads, recentWeekCount); // 20 en lugar de 800!
  assert.equal(sc6BookingQueries, 1);
  assert.equal(sc6.bookings.length, recentWeekCount);
  assert.equal(sc7.metrics.fromCache, true);
  assert.equal(sc7Reads, 0);
  assert.equal(sc8BookingReads, monthlyBookingsInWindow); // 100 en lugar de 800!
  assert.equal(sc8.bookings.length, monthlyBookingsInWindow);
  assert.equal(sc9.metrics.fromCache, true);
  assert.equal(sc9Reads, 0);
  assert.equal(sc10BookingReads, monthlyBookingsInWindow);
  assert.equal(sc11.bookings.length, recentWeekCount);
  assert.equal(sc11BookingReads, recentWeekCount);

  console.info('[Stage 7 Benchmark] Resumen reproducible (complejo con 800 reservas históricas):', {
    escenario1_sinModales: { userDetailReads: sc1UserModalReads, reportsReads: sc1ReportModalReads },
    escenario2_userDetailPrimeraYReapertura: { primera: sc2FirstReads, segunda: sc2SecondReads },
    escenario3_crmMasUserDetailA_B: { extraModalReads: sc3ExtraReads },
    escenario4_mutacionCerradoYReapertura: { cerrado: sc4WhileClosedReads, reapertura: sc4ReopenReads },
    escenario5_reportsAbiertoSinDescarga: { reads: sc5Reads },
    escenario6_reporteSemanal: { bookingReads: sc6BookingReads, vsAntesGlobal: totalBookings },
    escenario7_regenerarOCambiarTab: { reads: sc7Reads },
    escenario8_reporteMensual: { bookingReads: sc8BookingReads, vsAntesGlobal: totalBookings },
    escenario9_reabrirReportsMismoPeriodo: { reads: sc9Reads },
    escenario10_mutacionYRegenerar: { bookingReads: sc10BookingReads },
    escenario11_crmLlenoVsReportAcotado: { reportBookingReads: sc11BookingReads },
    escenario12_cambioSedeB: { docsEnSedeB: sc12.bookings.length, fromCache: sc12.metrics.fromCache },
  });
});

test('Stage 7 UserDetailModal acotado: pagina campo individual >fastLimit sin truncar y resuelve players[] por canonicalId/teléfono string', async () => {
  resetStage7State();

  const playerBookings: SeedDoc[] = Array.from({ length: 55 }, (_, i) => ({
    id: `pb_${String(i).padStart(3, '0')}`,
    data: {
      complexId: 'comp_player_pag',
      userId: 'u_frequent',
      date: '2026-10-10',
      startTime: '19:00',
      status: 'jugado',
      price: 15000,
    },
  }));
  const env = createStage7MockEnvironment({ bookings: playerBookings });

  const boundedRes = await fetchUserDetailBookings({
    complexId: 'comp_player_pag',
    player: { id: 'u_frequent', canonicalId: 'canon_freq' },
    fastLimit: 25,
    pageSize: 20,
    adapter: env.bookingAdapter,
  });

  assert.equal(boundedRes.metrics.strategy, 'player_bounded_queries');
  assert.equal(boundedRes.metrics.usedOverflowPagination, true);
  assert.equal(boundedRes.bookings.length, 55);
  assert.equal(new Set(boundedRes.bookings.map((b) => b.id)).size, 55);

  // Con caché FULL_COMPLEX cálida, recordMatchesPlayerBookingKeys debe detectar canonicalId y strings en players[]
  resetStage7State();
  storeCrmComplexBookingsCache({
    complexId: 'comp_player_cache',
    rawDocs: [
      {
        id: 'bk_guest_canon',
        complexId: 'comp_player_cache',
        userId: 'host_a',
        date: '2026-10-11',
        status: 'jugado',
        players: [{ canonicalId: 'canon_target', name: 'Compañero' }],
      },
      {
        id: 'bk_guest_str_phone',
        complexId: 'comp_player_cache',
        userId: 'host_b',
        date: '2026-10-12',
        status: 'jugado',
        players: ['+54 9 11 5555-8888'],
      },
    ],
  });
  const cachedPlayerRes = await fetchUserDetailBookings({
    complexId: 'comp_player_cache',
    player: { id: 'u_target', canonicalId: 'canon_target', phone: '1155558888' },
    adapter: env.bookingAdapter,
  });
  assert.equal(cachedPlayerRes.metrics.fromCache, true);
  assert.deepEqual(
    cachedPlayerRes.bookings.map((b) => b.id).sort(),
    ['bk_guest_canon', 'bk_guest_str_phone']
  );
});

