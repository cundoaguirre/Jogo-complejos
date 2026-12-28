import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  BookingQueryError,
  getCachedBillingJogoBookings,
  getCachedBookingsCoveringRange,
  invalidateBookingsCache,
  resetBookingsQueryStateForTests,
  subscribeToBookingsCacheInvalidation,
  fetchBookingsInDateRange,
  type BookingBatchWriteAdapter,
  type BookingQueryAdapter,
} from '../src/lib/bookings';
import {
  calculateWeeklyObligations,
  resetSyncedBookingIdsForTests,
  selectPlayedBookingIdsToSync,
} from '../src/lib/weeklyBilling';
import {
  calculateWeeklyObligationsFromFirestore,
  fetchCandidateBookingsForPlayedSync,
  fetchClosedPeriodJogoBookings,
  PLAYED_SYNC_BATCH_CHUNK_SIZE,
  resolveClosedWeeklyPeriodsContext,
  syncPlayedBookingsFromFirestore,
} from '../src/lib/weeklyBillingQueries';
import { formatBookingToMatch } from '../src/lib/bookings/bookingMapper';
import { resetFinanceQueryStateForTests } from '../src/lib/financeQueries';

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

interface BookingSeedRow {
  id: string;
  data: Record<string, any>;
}

interface RecordedCall {
  kind: 'getDoc' | 'getDocs' | 'batchCommit';
  collection: string;
  constraints?: Array<{ type: string; args: any[] }>;
  returnedDocs?: number;
  updatedDocCount?: number;
}

function isDocumentIdField(field: unknown): boolean {
  if (field === '__name__') return true;
  if (field && typeof field === 'object') {
    const segs = (field as any)?._internalPath?.segments;
    if (Array.isArray(segs) && segs.length === 1 && segs[0] === '__name__') return true;
    if (typeof (field as any).canonicalString === 'function' && (field as any).canonicalString() === '__name__') {
      return true;
    }
  }
  return false;
}

function createStage5MockEnvironment(
  initialBookings: BookingSeedRow[],
  options?: { delayMs?: number }
) {
  const bookingsMap = new Map<string, Record<string, any>>();
  for (const row of initialBookings) {
    bookingsMap.set(row.id, { ...row.data });
  }

  const calls: RecordedCall[] = [];
  let injectedQueryError: any = null;
  let injectedQueryErrorOnCall: { callNumber: number; err: any } | null = null;
  let injectedBatchErrorOnce: any = null;
  let injectedBatchErrorAlways: any = null;
  const delayMs = options?.delayMs ?? 0;

  function makeSnap(id: string, data: Record<string, any> | undefined) {
    return {
      id,
      exists: () => data !== undefined,
      data: () => (data !== undefined ? { ...data } : undefined),
    };
  }

  function evalBookingsQuery(constraints: Array<{ type: string; args: any[] }>) {
    let results: BookingSeedRow[] = Array.from(bookingsMap.entries()).map(([id, data]) => ({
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
      // Orden implícito por __name__ ASC en Firestore
      results.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    }

    if (startAfters.length > 0) {
      const cursorSnap = startAfters[0].args[0];
      const cursorId = String(cursorSnap?.id || '');
      const cursorData = typeof cursorSnap?.data === 'function' ? cursorSnap.data() : undefined;
      if (orders.length > 0) {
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

  const adapter: BookingQueryAdapter = {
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
      calls.push({ kind: 'getDoc', collection: docRef.name });
      if (injectedQueryError) throw injectedQueryError;
      return makeSnap(docRef.id, bookingsMap.get(docRef.id)) as any;
    },
    getDocs: async (q: any) => {
      const colName = q.colRef?.name || 'unknown';
      const callRecord: RecordedCall = {
        kind: 'getDocs',
        collection: colName,
        constraints: q.constraints || [],
        returnedDocs: 0,
      };
      calls.push(callRecord);
      const getDocsCount = calls.filter((c) => c.kind === 'getDocs').length;
      if (delayMs > 0) {
        await new Promise((r) => setTimeout(r, delayMs));
      }
      if (injectedQueryError) {
        throw injectedQueryError;
      }
      if (injectedQueryErrorOnCall && getDocsCount === injectedQueryErrorOnCall.callNumber) {
        throw injectedQueryErrorOnCall.err;
      }
      const matched = colName === 'bookings' ? evalBookingsQuery(q.constraints || []) : [];
      callRecord.returnedDocs = matched.length;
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

  const batchAdapter: BookingBatchWriteAdapter = {
    db: { mockDb: true } as any,
    doc: (_db, colName, id) => ({ kind: 'doc', name: colName, id }) as any,
    serverTimestamp: () => ({ _serverTimestamp: true }) as any,
    writeBatch: () => {
      const ops: Array<{ id: string; patch: Record<string, any> }> = [];
      return {
        update: (ref: any, patch: Record<string, any>) => {
          ops.push({ id: String(ref.id), patch });
        },
        set: (ref: any, data: Record<string, any>) => {
          ops.push({ id: String(ref.id), patch: data });
        },
        delete: () => {},
        commit: async () => {
          if (delayMs > 0) {
            await new Promise((r) => setTimeout(r, delayMs));
          }
          if (injectedBatchErrorAlways) {
            throw injectedBatchErrorAlways;
          }
          if (injectedBatchErrorOnce) {
            const err = injectedBatchErrorOnce;
            injectedBatchErrorOnce = null;
            throw err;
          }
          for (const op of ops) {
            const existing = bookingsMap.get(op.id);
            if (existing) {
              bookingsMap.set(op.id, { ...existing, ...op.patch });
            }
          }
          calls.push({
            kind: 'batchCommit',
            collection: 'bookings',
            updatedDocCount: ops.length,
          });
        },
      } as any;
    },
  };

  function getStats() {
    const getDocsCalls = calls.filter((c) => c.kind === 'getDocs');
    const docsRead = getDocsCalls.reduce((acc, c) => acc + (c.returnedDocs || 0), 0);
    const batchCommits = calls.filter((c) => c.kind === 'batchCommit');
    const updatedDocs = batchCommits.reduce((acc, c) => acc + (c.updatedDocCount || 0), 0);
    return {
      queryCount: getDocsCalls.length,
      docsRead,
      batchCommitCount: batchCommits.length,
      updatedDocs,
    };
  }

  return {
    adapter,
    batchAdapter,
    bookingsMap,
    calls,
    resetCalls: () => {
      calls.length = 0;
    },
    getStats,
    setQueryError: (err: any) => {
      injectedQueryError = err;
    },
    setQueryErrorOnCall: (callNumber: number | null, err: any) => {
      injectedQueryErrorOnCall = callNumber === null ? null : { callNumber, err };
    },
    setBatchErrorOnce: (err: any) => {
      injectedBatchErrorOnce = err;
    },
    setBatchErrorAlways: (err: any) => {
      injectedBatchErrorAlways = err;
    },
    upsertBooking: (id: string, data: Record<string, any>) => {
      bookingsMap.set(id, { ...data });
    },
    toMatchListForComplex: (complexId: string, complexDoc?: any) => {
      return Array.from(bookingsMap.entries())
        .filter(([, d]) => d.complexId === complexId)
        .map(([id, d]) => formatBookingToMatch({ id, ...d }, undefined, complexDoc));
    },
  };
}

function resetStage5State() {
  resetBookingsQueryStateForTests();
  resetFinanceQueryStateForTests();
  resetSyncedBookingIdsForTests();
}

test('Stage 5 Guardas estructurales: App.tsx desacoplado de activeBookings para cobranza y sync, preservando CRM/Reports e índices intactos', () => {
  const appPath = path.resolve(process.cwd(), 'src/App.tsx');
  const appContent = fs.readFileSync(appPath, 'utf8');
  const billingHookPath = path.resolve(process.cwd(), 'src/modules/billing/useWeeklyBillingAndSync.ts');
  const billingQueriesPath = path.resolve(process.cwd(), 'src/lib/weeklyBillingQueries.ts');
  const indexesPath = path.resolve(process.cwd(), 'firestore.indexes.json');

  assert.ok(fs.existsSync(billingHookPath), 'Debe existir src/modules/billing/useWeeklyBillingAndSync.ts');
  assert.ok(fs.existsSync(billingQueriesPath), 'Debe existir src/lib/weeklyBillingQueries.ts');

  // App.tsx usa los hooks desacoplados y ya no invoca calculateWeeklyObligations / syncPlayedBookings con activeBookings
  assert.match(appContent, /useWeeklyBilling\s*\(/);
  assert.match(appContent, /usePlayedBookingsSync\s*\(/);
  assert.doesNotMatch(appContent, /calculateWeeklyObligations\s*\([^)]*activeBookings/);
  assert.doesNotMatch(appContent, /syncPlayedBookings\s*\([^)]*activeBookings/);

  // Etapa 8 completó el retiro de subscribeToBookings en App.tsx y ReportsModal permanece desacoplado
  assert.doesNotMatch(appContent, /subscribeToBookings\s*\(/);
  assert.match(appContent, /buildCrmActivityIndex\s*\(/);
  assert.match(appContent, /<ReportsModal[\s\S]*?\/>/);

  // firestore.indexes.json mantiene los 3 índices base de bookings + índices compuestos adicionales
  const indexesJson = JSON.parse(fs.readFileSync(indexesPath, 'utf8'));
  const bookingIndexes = (indexesJson.indexes || []).filter((i: any) => i.collectionGroup === 'bookings');
  assert.ok(bookingIndexes.length >= 3, 'Los índices compuestos base de bookings deben permanecer intactos');

  // Guardas de concurrencia y cooldown en useWeeklyBillingAndSync.ts + cero escaneo completo en weeklyBillingQueries.ts
  const billingHookContent = fs.readFileSync(billingHookPath, 'utf8');
  const billingQueriesContent = fs.readFileSync(billingQueriesPath, 'utf8');
  assert.match(billingHookContent, /requestIdRef/);
  assert.match(billingHookContent, /AbortController/);
  assert.match(billingHookContent, /cooldownMs/);
  assert.match(billingHookContent, /subscribeToBookingsCacheInvalidation/);
  assert.doesNotMatch(billingQueriesContent, /where\(\s*'complexId'\s*,\s*'=='\s*,\s*[^)]+\)\s*\)\s*;?\s*\n\s*await\s+adapter\.getDocs/);
});

test('Stage 5 Pre-check sin lecturas: complejos en prueba, inactivos o en su primera semana consumen 0 lecturas y devuelven []', async () => {
  resetStage5State();
  const env = createStage5MockEnvironment([
    {
      id: 'b_trial_1',
      data: {
        complexId: 'comp_trial',
        createdSource: 'jogo',
        date: '2026-10-01',
        price: 20000,
        status: 'jugado',
      },
    },
  ]);

  const now = new Date('2026-10-22T14:00:00-03:00');

  // Caso 1: Trial
  const trialRes = await calculateWeeklyObligationsFromFirestore({
    complexId: 'comp_trial',
    complexDoc: { id: 'comp_trial', clientStatus: 'trial', activatedAt: '2026-09-01T12:00:00Z' },
    now,
    adapter: env.adapter,
  });
  assert.deepEqual(trialRes.obligations, []);
  assert.equal(trialRes.periodContext.hasClosedPeriods, false);
  assert.equal(trialRes.metrics.docsRead, 0);
  assert.equal(env.getStats().queryCount, 0);

  // Caso 2: Activo pero dentro de la misma primera semana (lunes 19 oct -> jueves 22 oct, sin semanas cerradas)
  const firstWeekRes = await calculateWeeklyObligationsFromFirestore({
    complexId: 'comp_first_week',
    complexDoc: { id: 'comp_first_week', clientStatus: 'active', activatedAt: '2026-10-19T10:00:00-03:00' },
    now,
    adapter: env.adapter,
  });
  assert.deepEqual(firstWeekRes.obligations, []);
  assert.equal(firstWeekRes.periodContext.hasClosedPeriods, false);
  assert.equal(firstWeekRes.metrics.docsRead, 0);
  assert.equal(env.getStats().queryCount, 0);
});

test('Stage 5 Paridad 100% Cobranza Semanal: múltiples semanas, createdSource mixto, estados, TZ, legacy startAt sin date y ERP/subcolección', async () => {
  resetStage5State();

  const complexId = 'comp_billing_parity';
  const complexDoc = {
    id: complexId,
    clientStatus: 'active',
    activatedAt: '2026-09-21T12:00:00-03:00',
    timezone: 'America/Argentina/Buenos_Aires',
    commissionPercentage: 10,
    paymentObligations: [
      {
        // Semana 1 ya pagada
        startDateStr: '2026-09-28',
        endDateStr: '2026-10-04',
        dueDateStr: '2026-10-05',
        originalAmountDue: 4000,
        amountPaid: 4000,
        remainingBalance: 0,
        status: 'paid',
      },
      {
        // Semana 2 pago parcial
        startDateStr: '2026-10-05',
        endDateStr: '2026-10-11',
        dueDateStr: '2026-10-12',
        originalAmountDue: 5000,
        amountPaid: 2000,
        remainingBalance: 3000,
        status: 'partial',
      },
    ],
  };

  const subcollectionObligations = [
    {
      id: `obl_${complexId}_2026-10-12_2026-10-18`,
      startDateStr: '2026-10-12',
      endDateStr: '2026-10-18',
      dueDateStr: '2026-10-19',
      amountPaid: 1000,
      status: 'partial',
    },
  ];

  // Semanas cerradas para now = jueves 2026-10-22 ART:
  // W1: 2026-09-28..2026-10-04
  // W2: 2026-10-05..2026-10-11
  // W3: 2026-10-12..2026-10-18
  // Abierta: 2026-10-19..2026-10-25
  const seed: BookingSeedRow[] = [
    // W1 jogo jugado ($40,000 -> comisión $4,000, conciliada como paid)
    {
      id: 'b_w1_jogo_1',
      data: { complexId, createdSource: 'jogo', date: '2026-10-01', startTime: '19:00', durationMinutes: 60, price: 40000, status: 'jugado' },
    },
    // W2 jogo confirmado pasado + legado sin campo `date` (solo startAt Timestamp domingo 2026-10-11 22:00 ART = 2026-10-12T01:00:00Z)
    {
      id: 'b_w2_jogo_1',
      data: { complexId, createdSource: 'jogo', date: '2026-10-07', startTime: '20:00', durationMinutes: 60, price: 30000, status: 'confirmado' },
    },
    {
      id: 'b_w2_jogo_legacy_nodate',
      data: {
        complexId,
        createdSource: 'jogo',
        startAt: makeTs('2026-10-12T01:00:00Z'), // 2026-10-11 22:00 ART (domingo noche!)
        startTime: '22:00',
        durationMinutes: 60,
        price: 20000,
        status: 'finalizado',
      },
    },
    // W3 jogo cancelado (debe excluirse) + jugado ($60,000 -> $6,000, menos $1,000 subcollection = $5,000)
    {
      id: 'b_w3_jogo_cancel',
      data: { complexId, createdSource: 'jogo', date: '2026-10-14', startTime: '18:00', durationMinutes: 60, price: 50000, status: 'cancelado' },
    },
    {
      id: 'b_w3_jogo_ok',
      data: { complexId, createdSource: 'jogo', date: '2026-10-18', startTime: '23:00', durationMinutes: 60, price: 60000, status: 'jugado' },
    },
    // Semana actual (abierta, NO debe computarse aunque sea createdSource: 'jogo')
    {
      id: 'b_w4_jogo_open',
      data: { complexId, createdSource: 'jogo', date: '2026-10-20', startTime: '20:00', durationMinutes: 60, price: 80000, status: 'jugado' },
    },
    // Reservas de complejo (createdSource: 'complejo') NO deben ni leerse ni contarse
    ...Array.from({ length: 18 }, (_, i) => ({
      id: `b_complejo_noise_${i}`,
      data: {
        complexId,
        createdSource: 'complejo',
        date: `2026-10-${String((i % 15) + 1).padStart(2, '0')}`,
        startTime: '18:00',
        durationMinutes: 60,
        price: 99000,
        status: 'jugado',
      },
    })),
    // Otro complejo (aislamiento estricto)
    {
      id: 'b_other_complex',
      data: {
        complexId: 'comp_other',
        createdSource: 'jogo',
        date: '2026-10-14',
        startTime: '20:00',
        durationMinutes: 60,
        price: 75000,
        status: 'jugado',
      },
    },
  ];

  const env = createStage5MockEnvironment(seed);
  const now = new Date('2026-10-22T14:00:00-03:00');

  // Oráculo legado sobre el universo completo de activeBookings del complejo
  const fullBookingsForOracle = env.toMatchListForComplex(complexId, complexDoc);
  const expectedObligations = calculateWeeklyObligations(
    complexId,
    complexDoc,
    fullBookingsForOracle,
    now,
    subcollectionObligations
  );

  // Nueva vía desacoplada
  const actualRes = await calculateWeeklyObligationsFromFirestore({
    complexId,
    complexDoc,
    now,
    subcollectionObligations,
    adapter: env.adapter,
  });

  assert.deepEqual(actualRes.obligations, expectedObligations);
  assert.equal(actualRes.metrics.strategy, 'source_jogo_bounded');
  // Solo leyó las reservas `createdSource: 'jogo'` de períodos impagos (omitió W1 ya pagada y las 18 de `'complejo'`)
  assert.equal(actualRes.metrics.docsRead, 5);
  assert.equal(env.getStats().queryCount, 2);

  // Verificar valores contables exactos: W2 = $50,000 GMV ($5k - $2k = $3k saldo); W3 = $60,000 GMV ($6k - $1k = $5k saldo)
  const w2 = actualRes.obligations.find((o) => o.startDateStr === '2026-10-05')!;
  const w3 = actualRes.obligations.find((o) => o.startDateStr === '2026-10-12')!;
  assert.equal(w2.gmv, 50000);
  assert.equal(w2.remainingBalance, 3000);
  assert.equal(w3.gmv, 60000);
  assert.equal(w3.remainingBalance, 5000);

  // Segunda llamada (ej: cambia solo ERP / subcolección) reutiliza billing_cache => 0 lecturas!
  const beforeSecondStats = env.getStats();
  const cachedRepeat = await calculateWeeklyObligationsFromFirestore({
    complexId,
    complexDoc,
    now,
    subcollectionObligations: [
      {
        ...subcollectionObligations[0],
        amountPaid: 2500,
      },
    ],
    adapter: env.adapter,
  });
  assert.equal(cachedRepeat.metrics.fromCache, true);
  assert.equal(cachedRepeat.metrics.strategy, 'billing_cache');
  assert.equal(cachedRepeat.metrics.docsRead, 0);
  assert.equal(env.getStats().queryCount, beforeSecondStats.queryCount);
  assert.equal(
    cachedRepeat.obligations.find((o) => o.startDateStr === '2026-10-12')!.remainingBalance,
    3500
  );
});

test('Stage 5 Overflow de Cobranza Semanal y zona horaria positiva (Europe/Madrid): paginación por cursor sin perder reservas ni documentos sin date', async () => {
  resetStage5State();

  const complexId = 'comp_overflow_madrid';
  const complexDoc = {
    id: complexId,
    clientStatus: 'active',
    activatedAt: '2026-09-28T10:00:00+02:00',
    timezone: 'Europe/Madrid',
    commissionPercentage: 10,
  };

  // Lunes 2026-10-19 00:30 en Madrid = Domingo 2026-10-18 22:30 UTC (día distinto en UTC vs Madrid)
  // Cerrado: W1 = 2026-10-05..2026-10-11, W2 = 2026-10-12..2026-10-18
  const seed: BookingSeedRow[] = [
    // Múltiples reservas `jogo` en la misma fecha para probar desempate estable de cursor
    { id: 'j_1', data: { complexId, createdSource: 'jogo', date: '2026-10-08', startTime: '18:00', durationMinutes: 60, price: 10000, status: 'jugado' } },
    { id: 'j_2', data: { complexId, createdSource: 'jogo', date: '2026-10-08', startTime: '19:00', durationMinutes: 60, price: 10000, status: 'jugado' } },
    { id: 'j_3', data: { complexId, createdSource: 'jogo', date: '2026-10-08', startTime: '20:00', durationMinutes: 60, price: 10000, status: 'jugado' } },
    // Reserva Domingo 2026-10-18 23:00 en Madrid via startAt (sin `date`) + otra normal en W2
    {
      id: 'j_0_legacy',
      data: {
        complexId,
        createdSource: 'jogo',
        startAt: makeTs('2026-10-18T21:00:00Z'), // 23:00 Europe/Madrid del 2026-10-18
        startTime: '23:00',
        durationMinutes: 60,
        price: 15000,
        status: 'confirmado',
      },
    },
    { id: 'j_4', data: { complexId, createdSource: 'jogo', date: '2026-10-18', startTime: '17:00', durationMinutes: 60, price: 25000, status: 'jugado' } },
    // Reservas futuras/abiertas `jogo` que provocan overflow sobre fastLimit = 3
    { id: 'j_5', data: { complexId, createdSource: 'jogo', date: '2026-10-20', startTime: '18:00', durationMinutes: 60, price: 50000, status: 'confirmado' } },
    { id: 'j_6', data: { complexId, createdSource: 'jogo', date: '2026-10-21', startTime: '18:00', durationMinutes: 60, price: 50000, status: 'confirmado' } },
  ];

  const env = createStage5MockEnvironment(seed);
  const now = new Date('2026-10-20T12:00:00+02:00');
  const oracle = calculateWeeklyObligations(complexId, complexDoc, env.toMatchListForComplex(complexId, complexDoc), now, []);

  // fastLimit: 3 -> la query rápida lee 4 docs (>3) y activa Tier 2 cursor pagination (pageSize: 2)
  const actualRes = await calculateWeeklyObligationsFromFirestore({
    complexId,
    complexDoc,
    now,
    fastLimit: 3,
    pageSize: 2,
    adapter: env.adapter,
  });

  assert.equal(actualRes.metrics.usedOverflowPagination, true);
  assert.equal(actualRes.metrics.strategy, 'source_jogo_paginated');
  const sortPlayed = (obls: typeof oracle) =>
    obls.map((o) => ({
      ...o,
      playedBookings: [...o.playedBookings].sort((a, b) => String(a.id).localeCompare(String(b.id))),
    }));
  assert.deepEqual(sortPlayed(actualRes.obligations), sortPlayed(oracle));
  const w1 = actualRes.obligations.find((o) => o.startDateStr === '2026-10-05')!;
  const w2 = actualRes.obligations.find((o) => o.startDateStr === '2026-10-12')!;
  assert.equal(w1.gmv, 30000);
  assert.equal(w2.gmv, 40000); // 15k legacy + 25k normal
});

test('Stage 5 Coherencia de Caché entre Agenda y Cobranza e invalidación selectiva por createdSource', async () => {
  resetStage5State();
  const complexId = 'comp_cache_coherence';
  const complexDoc = {
    id: complexId,
    clientStatus: 'active',
    activatedAt: '2026-10-01T10:00:00-03:00',
    commissionPercentage: 10,
  };
  const now = new Date('2026-10-22T14:00:00-03:00');

  const env = createStage5MockEnvironment([
    {
      id: 'jogo_w1',
      data: { complexId, createdSource: 'jogo', date: '2026-10-08', startTime: '18:00', durationMinutes: 60, price: 10000, status: 'jugado' },
    },
    {
      id: 'complejo_w1',
      data: { complexId, createdSource: 'complejo', date: '2026-10-09', startTime: '18:00', durationMinutes: 60, price: 20000, status: 'jugado' },
    },
  ]);

  // 1) Primera carga de Cobranza Semanal (pobla billing_cache)
  const res1 = await calculateWeeklyObligationsFromFirestore({
    complexId,
    complexDoc,
    now,
    adapter: env.adapter,
  });
  assert.equal(res1.metrics.docsRead, 1);
  assert.equal(res1.obligations.find((o) => o.startDateStr === '2026-10-05')!.gmv, 10000);

  // 2) Mutación de reserva del COMPLEJO ('complejo'): NO debe invalidar billing_cache -> 0 re-lecturas
  invalidateBookingsCache(complexId, {
    range: { startDate: '2026-10-09', endDate: '2026-10-09' },
    createdSource: 'complejo',
    reason: 'booking_updated',
  });
  const cacheHitAfterComplejo = getCachedBillingJogoBookings(complexId, {
    startDate: '2026-10-05',
    endDate: '2026-10-18',
  });
  assert.equal(cacheHitAfterComplejo.hit, true, 'La edición de turno complejo no debe invalidar la caché de Carril B');

  const res2 = await calculateWeeklyObligationsFromFirestore({
    complexId,
    complexDoc,
    now,
    adapter: env.adapter,
  });
  assert.equal(res2.metrics.fromCache, true);
  assert.equal(res2.metrics.docsRead, 0);

  // 3) Mutación de reserva de JOGO en semana cerrada -> SÍ debe invalidar y releer el nuevo monto
  env.upsertBooking('jogo_w2_new', {
    complexId,
    createdSource: 'jogo',
    date: '2026-10-15',
    startTime: '20:00',
    durationMinutes: 60,
    price: 30000,
    status: 'jugado',
  });
  invalidateBookingsCache(complexId, {
    range: { startDate: '2026-10-15', endDate: '2026-10-15' },
    createdSource: 'jogo',
    reason: 'booking_created',
  });

  const res3 = await calculateWeeklyObligationsFromFirestore({
    complexId,
    complexDoc,
    now,
    adapter: env.adapter,
  });
  assert.equal(res3.metrics.fromCache, false);
  assert.equal(res3.metrics.docsRead, 2);
  assert.equal(res3.obligations.find((o) => o.startDateStr === '2026-10-12')!.gmv, 30000);

  // 4) Si Agenda/Finanzas ya hidrató en retainedEntries el rango completo de períodos cerrados -> 0 lecturas vía booking_query_cache
  resetStage5State();
  env.resetCalls();
  const rangeRes = await fetchBookingsInDateRange(complexId, '2026-09-28', '2026-10-18', {
    adapter: env.adapter,
  });
  assert.equal(rangeRes.bookings.length, 3);
  const callsAfterRangeFetch = env.getStats().queryCount;

  const billingFromRangeCache = await calculateWeeklyObligationsFromFirestore({
    complexId,
    complexDoc,
    now,
    adapter: env.adapter,
  });
  assert.equal(billingFromRangeCache.metrics.fromCache, true);
  assert.equal(billingFromRangeCache.metrics.strategy, 'booking_query_cache');
  assert.equal(billingFromRangeCache.metrics.docsRead, 0);
  assert.equal(env.getStats().queryCount, callsAfterRangeFetch);
  const cacheCoverage = getCachedBookingsCoveringRange(complexId, '2026-09-28', '2026-10-18');
  assert.equal(cacheCoverage.coverage.isComplete, true);
});

test('Stage 5 Played Sync: elegibilidad exacta, zona horaria/medianoche, overflow por cursor, lotes >400, reintento ante error y cero bucle de invalidación', async () => {
  resetStage5State();

  const complexId = 'comp_sync_test';
  const complexDoc = {
    id: complexId,
    timezone: 'America/Argentina/Buenos_Aires',
  };
  // Jueves 2026-10-22 15:00 ART (18:00 UTC)
  const now = new Date('2026-10-22T15:00:00-03:00');

  const seed: BookingSeedRow[] = [
    // Elegibles pasadas (3 estados activos posibles)
    { id: 'sync_old_conf', data: { complexId, date: '2026-10-10', startTime: '18:00', durationMinutes: 60, status: 'confirmado' } },
    { id: 'sync_today_ended', data: { complexId, date: '2026-10-22', startTime: '13:00', durationMinutes: 60, status: 'confirmed' } }, // terminó 14:00 < 15:00
    { id: 'sync_activa_past', data: { complexId, date: '2026-10-21', startTime: '23:30', durationMinutes: 90, status: 'activa' } }, // cruza medianoche -> termina 01:00 del 22 (< 15:00)
    // Elegible legacy sin campo `date` (solo startAt Timestamp)
    { id: 'sync_legacy_nodate', data: { complexId, startAt: makeTs('2026-10-22T13:00:00-03:00'), startTime: '13:00', durationMinutes: 60, status: 'confirmado' } },
    // NO elegibles:
    { id: 'skip_future_today', data: { complexId, date: '2026-10-22', startTime: '16:00', durationMinutes: 60, status: 'confirmado' } }, // termina 17:00 > 15:00
    { id: 'skip_future_tomorrow', data: { complexId, date: '2026-10-23', startTime: '10:00', durationMinutes: 60, status: 'confirmed' } },
    { id: 'skip_cancelled_payment', data: { complexId, date: '2026-10-20', startTime: '18:00', durationMinutes: 60, status: 'confirmado', payment_status: 'cancelled' } },
    { id: 'skip_already_jugado', data: { complexId, date: '2026-10-12', startTime: '18:00', durationMinutes: 60, status: 'jugado' } },
    { id: 'skip_other_complex', data: { complexId: 'comp_other', date: '2026-10-10', startTime: '18:00', durationMinutes: 60, status: 'confirmado' } },
    // Ruido masivo histórico 'jugado' (no debe ser leído en Tier 1)
    ...Array.from({ length: 40 }, (_, i) => ({
      id: `noise_jugado_${i}`,
      data: { complexId, date: '2026-09-15', startTime: '18:00', durationMinutes: 60, status: 'jugado' },
    })),
  ];

  const env = createStage5MockEnvironment(seed);

  // Oráculo legado sobre todas las reservas del complejo
  const oracleIds = selectPlayedBookingIdsToSync(
    complexId,
    env.toMatchListForComplex(complexId, complexDoc),
    complexDoc,
    now,
    new Set()
  ).sort();

  // Escuchar invalidaciones: syncPlayedBookingsFromFirestore NO debe disparar invalidateBookingsCache (evita bucles)
  let invalidationEvents = 0;
  const unsubInv = subscribeToBookingsCacheInvalidation(complexId, () => {
    invalidationEvents += 1;
  });

  // Prueba de fallo transitorio en batch.commit y recuperación en reintento
  env.setBatchErrorOnce(Object.assign(new Error('Transient network failure'), { code: 'unavailable' }));
  const failedRun = await syncPlayedBookingsFromFirestore({
    complexId,
    temporalContext: complexDoc,
    now,
    adapter: env.adapter,
    batchAdapter: env.batchAdapter,
  });
  assert.equal(failedRun.syncedCount, 0);
  assert.equal(failedRun.metrics.failedCount, oracleIds.length);
  assert.ok(failedRun.writeError);
  assert.equal(env.bookingsMap.get('sync_old_conf')?.status, 'confirmado');

  // Reintento inmediato: los IDs liberados deben sincronizarse exitosamente en el segundo intento
  const retryRun = await syncPlayedBookingsFromFirestore({
    complexId,
    temporalContext: complexDoc,
    now,
    adapter: env.adapter,
    batchAdapter: env.batchAdapter,
  });
  unsubInv();

  assert.deepEqual([...retryRun.updatedIds].sort(), oracleIds);
  assert.equal(retryRun.syncedCount, 4);
  assert.equal(retryRun.metrics.strategy, 'status_equality_bounded');
  assert.equal(invalidationEvents, 0, 'Sync automático usa markBookingsCacheStale sin emitir bucles de invalidación');
  assert.equal(env.bookingsMap.get('sync_old_conf')?.status, 'jugado');
  assert.equal(env.bookingsMap.get('sync_today_ended')?.status, 'jugado');
  assert.equal(env.bookingsMap.get('sync_activa_past')?.status, 'jugado');
  assert.equal(env.bookingsMap.get('sync_legacy_nodate')?.status, 'jugado');
  assert.equal(env.bookingsMap.get('skip_future_today')?.status, 'confirmado');
  assert.equal(env.bookingsMap.get('skip_other_complex')?.status, 'confirmado');

  // Próximo turno pendiente por finalizar debe apuntar exactamente a skip_future_today (17:00 ART = 20:00 UTC)
  assert.equal(retryRun.nextPendingEndAtMs, Date.parse('2026-10-22T17:00:00-03:00'));

  // Verificar overflow paginado por cursor cuando hay muchas reservas futuras 'confirmado'
  resetStage5State();
  const overflowSeed: BookingSeedRow[] = [
    { id: 'over_past_1', data: { complexId, date: '2026-10-15', startTime: '18:00', durationMinutes: 60, status: 'confirmado' } },
    { id: 'over_past_2', data: { complexId, date: '2026-10-21', startTime: '20:00', durationMinutes: 60, status: 'confirmed' } },
    ...Array.from({ length: 3 }, (_, i) => ({
      id: `over_future_${i}`,
      data: { complexId, date: '2026-10-23', startTime: `${18 + i}:00`, durationMinutes: 60, status: 'confirmado' },
    })),
  ];
  const overflowEnv = createStage5MockEnvironment(overflowSeed);
  const overflowRes = await syncPlayedBookingsFromFirestore({
    complexId,
    temporalContext: complexDoc,
    now,
    fastLimit: 2,
    pageSize: 2,
    adapter: overflowEnv.adapter,
    batchAdapter: overflowEnv.batchAdapter,
  });
  assert.equal(overflowRes.metrics.usedOverflowPagination, true);
  assert.equal(overflowRes.metrics.strategy, 'status_bounded_paginated');
  assert.deepEqual([...overflowRes.updatedIds].sort(), ['over_past_1', 'over_past_2']);

  // Verificar particionamiento en chunks de >400 escrituras (450 docs -> 2 commits: 400 + 50)
  resetStage5State();
  const chunkSeed: BookingSeedRow[] = Array.from({ length: PLAYED_SYNC_BATCH_CHUNK_SIZE + 50 }, (_, i) => ({
    id: `bulk_${String(i).padStart(4, '0')}`,
    data: { complexId, date: '2026-10-18', startTime: '10:00', durationMinutes: 60, status: 'confirmado' },
  }));
  const chunkEnv = createStage5MockEnvironment(chunkSeed);
  const chunkRes = await syncPlayedBookingsFromFirestore({
    complexId,
    temporalContext: complexDoc,
    now,
    pageSize: 250,
    adapter: chunkEnv.adapter,
    batchAdapter: chunkEnv.batchAdapter,
  });
  assert.equal(chunkRes.syncedCount, 450);
  assert.equal(chunkEnv.getStats().batchCommitCount, 2);
  assert.equal(chunkEnv.getStats().updatedDocs, 450);
});

test('Stage 5 Concurrencia, AbortSignal y errores explícitos BookingQueryError', async () => {
  resetStage5State();

  const complexId = 'comp_concurrency';
  const complexDoc = { id: complexId, clientStatus: 'active', activatedAt: '2026-10-01T10:00:00-03:00' };
  const now = new Date('2026-10-22T14:00:00-03:00');
  const env = createStage5MockEnvironment(
    [
      { id: 'c_j1', data: { complexId, createdSource: 'jogo', date: '2026-10-08', startTime: '18:00', durationMinutes: 60, price: 12000, status: 'jugado' } },
      { id: 'c_s1', data: { complexId, createdSource: 'complejo', date: '2026-10-18', startTime: '18:00', durationMinutes: 60, price: 15000, status: 'confirmado' } },
    ],
    { delayMs: 20 }
  );

  // Deduplicación in-flight concurrente tanto en Cobranza como en Sync
  const [b1, b2] = await Promise.all([
    fetchClosedPeriodJogoBookings({ complexId, startDate: '2026-10-05', endDate: '2026-10-18', adapter: env.adapter }),
    fetchClosedPeriodJogoBookings({ complexId, startDate: '2026-10-05', endDate: '2026-10-18', adapter: env.adapter }),
  ]);
  assert.equal(b1.bookings.length, 1);
  assert.equal(b2.bookings.length, 1);
  assert.equal(env.getStats().queryCount, 2, 'Dos consultas concurrentes de cobranza deben deduplicarse en 1 ejecución (date + startAt)');

  env.resetCalls();
  const [s1, s2] = await Promise.all([
    syncPlayedBookingsFromFirestore({ complexId, temporalContext: complexDoc, now, adapter: env.adapter, batchAdapter: env.batchAdapter }),
    syncPlayedBookingsFromFirestore({ complexId, temporalContext: complexDoc, now, adapter: env.adapter, batchAdapter: env.batchAdapter }),
  ]);
  assert.equal(s1.syncedCount, 1);
  assert.equal(s2.syncedCount, 1);
  assert.equal(env.getStats().batchCommitCount, 1, 'Dos sync concurrentes sobre el mismo complejo deben deduplicarse en 1 commit');

  // AbortSignal
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(
    () => fetchCandidateBookingsForPlayedSync({ complexId, temporalContext: complexDoc, signal: controller.signal, adapter: env.adapter }),
    (err: any) => err?.name === 'AbortError'
  );

  // Error explícito de Firestore (no degradar silenciosamente)
  resetStage5State();
  env.setQueryError(Object.assign(new Error('Permission denied'), { code: 'permission-denied' }));
  await assert.rejects(
    () => calculateWeeklyObligationsFromFirestore({ complexId, complexDoc, now, adapter: env.adapter }),
    (err: any) => err instanceof BookingQueryError && err.code === 'permission-denied' && err.operation === 'fetch_weekly_billing'
  );
  await assert.rejects(
    () => syncPlayedBookingsFromFirestore({ complexId, temporalContext: complexDoc, now, adapter: env.adapter, batchAdapter: env.batchAdapter }),
    (err: any) => err instanceof BookingQueryError && err.code === 'permission-denied' && err.operation === 'sync_played_bookings'
  );
});

test('Stage 5 Medición real Antes vs Después en escenario representativo (160 reservas)', async () => {
  resetStage5State();

  const complexId = 'comp_benchmark_160';
  const complexDoc = {
    id: complexId,
    clientStatus: 'active',
    activatedAt: '2026-08-01T10:00:00-03:00',
    commissionPercentage: 10,
  };
  const now = new Date('2026-10-22T15:00:00-03:00');

  const seed: BookingSeedRow[] = [
    // 110 jugados históricos de complejo
    ...Array.from({ length: 110 }, (_, i) => ({
      id: `hist_jugado_${i}`,
      data: {
        complexId,
        createdSource: 'complejo',
        date: `2026-09-${String((i % 28) + 1).padStart(2, '0')}`,
        startTime: '19:00',
        durationMinutes: 60,
        price: 25000,
        status: 'jugado',
      },
    })),
    // 12 turnos 'jogo' en semanas cerradas
    ...Array.from({ length: 12 }, (_, i) => ({
      id: `closed_jogo_${i}`,
      data: {
        complexId,
        createdSource: 'jogo',
        date: `2026-10-${String((i % 14) + 1).padStart(2, '0')}`,
        startTime: '20:00',
        durationMinutes: 60,
        price: 30000,
        status: i % 5 === 0 ? 'cancelado' : 'jugado',
      },
    })),
    // 10 cancelados de complejo
    ...Array.from({ length: 10 }, (_, i) => ({
      id: `hist_cancel_${i}`,
      data: {
        complexId,
        createdSource: 'complejo',
        date: '2026-10-05',
        startTime: '17:00',
        durationMinutes: 60,
        price: 20000,
        status: 'cancelado',
      },
    })),
    // 16 de semana actual ya jugados/finalizados
    ...Array.from({ length: 16 }, (_, i) => ({
      id: `curr_jugado_${i}`,
      data: {
        complexId,
        createdSource: 'complejo',
        date: '2026-10-20',
        startTime: '18:00',
        durationMinutes: 60,
        price: 25000,
        status: 'finalizado',
      },
    })),
    // 8 confirmados/activa (4 pasados a sincronizar + 4 futuros)
    ...Array.from({ length: 4 }, (_, i) => ({
      id: `pending_past_${i}`,
      data: {
        complexId,
        createdSource: 'complejo',
        date: '2026-10-21',
        startTime: `${18 + i}:00`,
        durationMinutes: 60,
        price: 25000,
        status: i === 0 ? 'confirmed' : i === 1 ? 'activa' : 'confirmado',
      },
    })),
    ...Array.from({ length: 4 }, (_, i) => ({
      id: `pending_future_${i}`,
      data: {
        complexId,
        createdSource: 'complejo',
        date: '2026-10-24',
        startTime: `${18 + i}:00`,
        durationMinutes: 60,
        price: 25000,
        status: 'confirmado',
      },
    })),
    // 4 reservas de otro complejo (160 total)
    ...Array.from({ length: 4 }, (_, i) => ({
      id: `other_comp_${i}`,
      data: {
        complexId: 'comp_other',
        createdSource: 'jogo',
        date: '2026-10-10',
        startTime: '18:00',
        durationMinutes: 60,
        price: 40000,
        status: 'confirmado',
      },
    })),
  ];

  assert.equal(seed.length, 160);
  const env = createStage5MockEnvironment(seed);

  // ANTES: ambos consumidores recibían el universo completo de reservas del complejo (156 docs por complejo)
  const beforeDocsPerComplexDownload = env.toMatchListForComplex(complexId, complexDoc).length;
  assert.equal(beforeDocsPerComplexDownload, 156);

  // DESPUÉS - Cobranza semanal
  const billingRes = await calculateWeeklyObligationsFromFirestore({
    complexId,
    complexDoc,
    now,
    adapter: env.adapter,
  });

  // DESPUÉS - Sync jugado
  const syncRes = await syncPlayedBookingsFromFirestore({
    complexId,
    temporalContext: complexDoc,
    now,
    adapter: env.adapter,
    batchAdapter: env.batchAdapter,
  });

  const billingReductionPct =
    ((beforeDocsPerComplexDownload - billingRes.metrics.docsRead) / beforeDocsPerComplexDownload) * 100;
  const syncReductionPct =
    ((beforeDocsPerComplexDownload - syncRes.metrics.docsRead) / beforeDocsPerComplexDownload) * 100;

  assert.equal(billingRes.metrics.docsRead, 12);
  assert.equal(syncRes.metrics.docsRead, 4);
  assert.equal(syncRes.syncedCount, 4);
  assert.ok(billingReductionPct > 90, `Reducción esperada >90%, obtenida ${billingReductionPct.toFixed(1)}%`);
  assert.ok(syncReductionPct > 90, `Reducción esperada >90%, obtenida ${syncReductionPct.toFixed(1)}%`);
});

test('Regresión Crítica Caso A: >400 reservas legacy Jogo sin campo `date` (solo startAt) en períodos cerrados — cero omisiones vs oráculo y fallo explícito en página 2+', async () => {
  resetStage5State();

  const complexId = 'comp_case_a_legacy_overflow';
  const complexDoc = {
    id: complexId,
    clientStatus: 'active',
    activatedAt: '2026-09-28T10:00:00-03:00',
    timezone: 'America/Argentina/Buenos_Aires',
    commissionPercentage: 10,
  };
  // Jueves 2026-10-22 14:00 ART -> W1 = 2026-10-05..2026-10-11, W2 = 2026-10-12..2026-10-18 (cerradas), W3 = 2026-10-19..2026-10-25 (abierta)
  const now = new Date('2026-10-22T14:00:00-03:00');

  // 465 reservas legacy `createdSource: 'jogo'` SIN `date` (solo `startAt`), distribuidas en W1 y W2
  // (con fastLimit por defecto = 400, las últimas 64 quedarían fuera del corte 401 inicial).
  const legacyNoDateClosed: BookingSeedRow[] = Array.from({ length: 465 }, (_, i) => {
    const inWeek1 = i % 2 === 0;
    // W1: 2026-10-08..11 (incluye domingo noche 22:30 ART = 01:30 UTC del 12); W2: 2026-10-14..18
    const startAtIso = inWeek1
      ? i % 4 === 0
        ? '2026-10-12T01:30:00Z' // Domingo 2026-10-11 22:30 ART (W1)
        : `2026-10-${String(5 + (i % 6)).padStart(2, '0')}T21:00:00-03:00`
      : `2026-10-${String(12 + (i % 7)).padStart(2, '0')}T20:00:00-03:00`;

    return {
      id: `a_legacy_${String(i).padStart(4, '0')}`,
      data: {
        complexId,
        createdSource: 'jogo',
        startAt: makeTs(startAtIso),
        startTime: inWeek1 && i % 4 === 0 ? '22:30' : '20:00',
        durationMinutes: 60,
        price: 10000 + (i % 5) * 1000,
        status: i % 3 === 0 ? 'confirmado' : i % 3 === 1 ? 'jugado' : 'finalizado',
      },
    };
  });

  // 30 reservas canónicas con `date` en W1/W2
  const canonicalClosed: BookingSeedRow[] = Array.from({ length: 30 }, (_, i) => ({
    id: `b_canon_${String(i).padStart(3, '0')}`,
    data: {
      complexId,
      createdSource: 'jogo',
      date: i < 15 ? '2026-10-09' : '2026-10-16',
      startTime: '19:00',
      durationMinutes: 60,
      price: 20000,
      status: 'jugado',
    },
  }));

  // 25 reservas `jogo` de semana abierta (W3) + 15 canceladas legacy sin `date` (deben excluirse del cálculo)
  const openAndCancelled: BookingSeedRow[] = [
    ...Array.from({ length: 25 }, (_, i) => ({
      id: `c_open_${String(i).padStart(3, '0')}`,
      data: {
        complexId,
        createdSource: 'jogo',
        startAt: makeTs('2026-10-20T21:00:00-03:00'),
        startTime: '21:00',
        durationMinutes: 60,
        price: 50000,
        status: 'jugado',
      },
    })),
    ...Array.from({ length: 15 }, (_, i) => ({
      id: `d_cancel_${String(i).padStart(3, '0')}`,
      data: {
        complexId,
        createdSource: 'jogo',
        startAt: makeTs('2026-10-15T19:00:00-03:00'),
        startTime: '19:00',
        durationMinutes: 60,
        price: 40000,
        status: 'cancelado',
      },
    })),
  ];

  // Ruido de complejo + otro complejo (aislamiento estricto)
  const noiseAndOtherComplex: BookingSeedRow[] = [
    ...Array.from({ length: 80 }, (_, i) => ({
      id: `e_complejo_${String(i).padStart(3, '0')}`,
      data: {
        complexId,
        createdSource: 'complejo',
        startAt: makeTs('2026-10-10T18:00:00-03:00'),
        startTime: '18:00',
        durationMinutes: 60,
        price: 99000,
        status: 'jugado',
      },
    })),
    ...Array.from({ length: 25 }, (_, i) => ({
      id: `f_other_${String(i).padStart(3, '0')}`,
      data: {
        complexId: 'comp_other_isolated',
        createdSource: 'jogo',
        startAt: makeTs('2026-10-10T18:00:00-03:00'),
        startTime: '18:00',
        durationMinutes: 60,
        price: 88000,
        status: 'jugado',
      },
    })),
  ];

  const seed = [...legacyNoDateClosed, ...canonicalClosed, ...openAndCancelled, ...noiseAndOtherComplex];
  assert.equal(seed.length, 640);

  const env = createStage5MockEnvironment(seed);

  // Oráculo sobre universo completo del complejo
  const oracleBookings = env.toMatchListForComplex(complexId, complexDoc);
  const oracleObligations = calculateWeeklyObligations(complexId, complexDoc, oracleBookings, now, []);

  // Ejecución real con defaults de producción (fastLimit = 400, pageSize = 200)
  const actualRes = await calculateWeeklyObligationsFromFirestore({
    complexId,
    complexDoc,
    now,
    adapter: env.adapter,
  });

  assert.equal(actualRes.metrics.usedOverflowPagination, true);
  assert.equal(actualRes.metrics.strategy, 'source_jogo_paginated');

  // Todas las consultas getDocs ejecutadas deben estar acotadas con limit(...)
  const getDocsCalls = env.calls.filter((c) => c.kind === 'getDocs');
  assert.ok(getDocsCalls.length >= 4, 'Debe paginar Tier 1 + múltiples páginas Tier 2');
  for (const call of getDocsCalls) {
    assert.ok(
      call.constraints?.some((c) => c.type === 'limit'),
      'Ninguna consulta puede ejecutarse sin limit()'
    );
  }

  // Paridad exacta de obligaciones, GMV, deuda y 0 reservas legacy omitidas o duplicadas
  assert.equal(actualRes.obligations.length, oracleObligations.length);
  const actualPlayedIds: string[] = [];
  const oraclePlayedIds: string[] = [];

  for (let i = 0; i < oracleObligations.length; i++) {
    const act = actualRes.obligations[i];
    const exp = oracleObligations[i];
    assert.equal(act.id, exp.id);
    assert.equal(act.gmv, exp.gmv);
    assert.equal(act.originalAmountDue, exp.originalAmountDue);
    assert.equal(act.remainingBalance, exp.remainingBalance);
    assert.equal(act.playedBookings.length, exp.playedBookings.length);

    const actIds = act.playedBookings.map((b) => String(b.id)).sort();
    const expIds = exp.playedBookings.map((b) => String(b.id)).sort();
    assert.deepEqual(actIds, expIds);
    actualPlayedIds.push(...actIds);
    oraclePlayedIds.push(...expIds);
  }

  // Verificar exactamente los 495 turnos cerrados (465 legacy sin `date` + 30 canónicos), sin duplicados ni fugas
  assert.equal(actualPlayedIds.length, 495);
  assert.equal(new Set(actualPlayedIds).size, 495);
  assert.ok(actualPlayedIds.includes('a_legacy_0464'), 'No debe omitir la última reserva legacy sin date (>400)');
  assert.equal(actualPlayedIds.some((id) => id.startsWith('f_other_')), false);

  // Verificar también caché caliente tras overflow (0 lecturas adicionales)
  const callsBeforeCacheHit = env.getStats().queryCount;
  const cachedRes = await calculateWeeklyObligationsFromFirestore({
    complexId,
    complexDoc,
    now,
    adapter: env.adapter,
  });
  assert.equal(cachedRes.metrics.fromCache, true);
  assert.equal(cachedRes.metrics.docsRead, 0);
  assert.equal(env.getStats().queryCount, callsBeforeCacheHit);

  // Verificar fallo en página 2+ de paginación: propaga BookingQueryError explícito y no contamina caché
  resetStage5State();
  env.resetCalls();
  env.setQueryErrorOnCall(3, Object.assign(new Error('Network unavailable mid-pagination'), { code: 'unavailable' }));
  await assert.rejects(
    () =>
      calculateWeeklyObligationsFromFirestore({
        complexId,
        complexDoc,
        now,
        adapter: env.adapter,
      }),
    (err: any) => err instanceof BookingQueryError && err.code === 'unavailable' && err.operation === 'fetch_weekly_billing'
  );
  const cacheAfterFail = getCachedBillingJogoBookings(complexId, {
    startDate: '2026-10-05',
    endDate: '2026-10-18',
  });
  assert.equal(cacheAfterFail.hit, false, 'Un fallo a mitad de paginación no debe guardar caché parcial');
});

test('Regresión Crítica Caso B: >400 reservas elegibles para syncPlayedBookings con estados mixtos, legacy sin `date`, chunks >400, idempotencia, concurrencia y error en página 2+', async () => {
  resetStage5State();

  const complexId = 'comp_case_b_sync_overflow';
  const complexDoc = {
    id: complexId,
    timezone: 'America/Argentina/Buenos_Aires',
  };
  // Jueves 2026-10-22 15:00 ART
  const now = new Date('2026-10-22T15:00:00-03:00');

  // 435 reservas elegibles 'confirmado' legacy SIN `date` (supera por sí solo fastLimit = 400)
  // + 30 'confirmed' (mitad sin `date`) + 30 'activa' (mitad sin `date`) = 495 elegibles totales
  const legacyNoDateConfirmado: BookingSeedRow[] = Array.from({ length: 435 }, (_, i) => {
    // Incluye cruce cerca de medianoche ART (02:30 UTC = 23:30 del día anterior ART)
    const startAtIso = i % 10 === 0 ? '2026-10-22T02:30:00Z' : '2026-10-19T18:00:00-03:00';
    return {
      id: `sync_legacy_${String(i).padStart(4, '0')}`,
      data: {
        complexId,
        startAt: makeTs(startAtIso),
        startTime: i % 10 === 0 ? '23:30' : '18:00',
        durationMinutes: 60,
        status: 'confirmado',
      },
    };
  });

  // 60 reservas elegibles mixtas ('confirmed' y 'activa', mitad legacy sin `date` y mitad con `date` / cruce medianoche)
  const mixedStatusEligible: BookingSeedRow[] = Array.from({ length: 60 }, (_, i) => {
    const status = i < 30 ? 'confirmed' : 'activa';
    const isLegacyNoDate = i % 2 === 1;
    if (isLegacyNoDate) {
      return {
        id: `sync_mixed_nodate_${String(i).padStart(3, '0')}`,
        data: {
          complexId,
          startAt: makeTs('2026-10-20T19:00:00-03:00'),
          startTime: '19:00',
          durationMinutes: 60,
          status,
        },
      };
    }
    return {
      id: `sync_canon_${String(i).padStart(3, '0')}`,
      data: {
        complexId,
        date: i === 0 ? '2026-10-21' : '2026-10-20',
        startTime: i === 0 ? '23:30' : '19:00',
        durationMinutes: i === 0 ? 90 : 60,
        status,
      },
    };
  });

  // Exclusiones: futuras, canceladas (por status y payment_status), ya jugadas y otro complejo
  const exclusions: BookingSeedRow[] = [
    ...Array.from({ length: 12 }, (_, i) => ({
      id: `excl_future_${i}`,
      data: {
        complexId,
        startAt: makeTs('2026-10-22T16:30:00-03:00'), // termina 17:30 > 15:00
        startTime: '16:30',
        durationMinutes: 60,
        status: i % 2 === 0 ? 'confirmado' : 'confirmed',
      },
    })),
    ...Array.from({ length: 10 }, (_, i) => ({
      id: `excl_cancelled_status_${i}`,
      data: { complexId, startAt: makeTs('2026-10-18T18:00:00-03:00'), startTime: '18:00', durationMinutes: 60, status: 'cancelado' },
    })),
    ...Array.from({ length: 10 }, (_, i) => ({
      id: `excl_cancelled_pay_${i}`,
      data: { complexId, startAt: makeTs('2026-10-18T18:00:00-03:00'), startTime: '18:00', durationMinutes: 60, status: 'confirmado', payment_status: 'cancelled' },
    })),
    ...Array.from({ length: 50 }, (_, i) => ({
      id: `excl_already_jugado_${i}`,
      data: { complexId, date: '2026-10-10', startTime: '18:00', durationMinutes: 60, status: 'jugado' },
    })),
    ...Array.from({ length: 20 }, (_, i) => ({
      id: `excl_other_complex_${i}`,
      data: { complexId: 'comp_other_sync', startAt: makeTs('2026-10-15T18:00:00-03:00'), startTime: '18:00', durationMinutes: 60, status: 'confirmado' },
    })),
  ];

  const seed = [...legacyNoDateConfirmado, ...mixedStatusEligible, ...exclusions];
  assert.equal(seed.length, 597);

  const env = createStage5MockEnvironment(seed);

  // Oráculo legado sobre universo completo
  const oracleIds = selectPlayedBookingIdsToSync(
    complexId,
    env.toMatchListForComplex(complexId, complexDoc),
    complexDoc,
    now,
    new Set()
  ).sort();
  assert.equal(oracleIds.length, 495);

  // 1) Validar fetchCandidateBookingsForPlayedSync directamente (defaults fastLimit=400, pageSize=200)
  const candRes = await fetchCandidateBookingsForPlayedSync({
    complexId,
    temporalContext: complexDoc,
    now,
    adapter: env.adapter,
  });
  assert.equal(candRes.metrics.usedOverflowPagination, true);
  assert.equal(candRes.metrics.strategy, 'status_bounded_paginated');

  const candidateIds = candRes.candidates.map((c) => c.id);
  assert.equal(new Set(candidateIds).size, candidateIds.length, 'Cero duplicados en candidatos');
  assert.ok(candidateIds.includes('sync_legacy_0434'), 'Debe recuperar legacy sin date más allá de 400');

  const computedFromCandidates = selectPlayedBookingIdsToSync(
    complexId,
    candRes.candidates,
    complexDoc,
    now,
    new Set()
  ).sort();
  assert.deepEqual(computedFromCandidates, oracleIds);

  // 2) Validar syncPlayedBookingsFromFirestore con concurrencia (2 llamadas simultáneas) y chunks >400
  env.resetCalls();
  const [syncRun1, syncRunConcurrent] = await Promise.all([
    syncPlayedBookingsFromFirestore({
      complexId,
      temporalContext: complexDoc,
      now,
      adapter: env.adapter,
      batchAdapter: env.batchAdapter,
    }),
    syncPlayedBookingsFromFirestore({
      complexId,
      temporalContext: complexDoc,
      now,
      adapter: env.adapter,
      batchAdapter: env.batchAdapter,
    }),
  ]);

  assert.equal(syncRun1.syncedCount, 495);
  assert.equal(syncRunConcurrent.syncedCount, 495);
  assert.deepEqual([...syncRun1.updatedIds].sort(), oracleIds);
  assert.equal(env.getStats().batchCommitCount, 2, '495 docs -> 2 chunks (400 + 95), deduplicando ejecución concurrente');
  assert.equal(env.getStats().updatedDocs, 495);
  assert.equal(env.bookingsMap.get('sync_legacy_0434')?.status, 'jugado');
  assert.equal(env.bookingsMap.get('excl_future_0')?.status, 'confirmado');
  assert.equal(env.bookingsMap.get('excl_cancelled_pay_0')?.status, 'confirmado');
  assert.equal(env.bookingsMap.get('excl_other_complex_0')?.status, 'confirmado');
  assert.equal(syncRun1.nextPendingEndAtMs, Date.parse('2026-10-22T17:30:00-03:00'));

  // 3) Idempotencia tras sincronización completa (incluso simulando nueva sesión con syncedIds vacío)
  env.resetCalls();
  const secondRun = await syncPlayedBookingsFromFirestore({
    complexId,
    temporalContext: complexDoc,
    now,
    syncedIds: new Set(),
    adapter: env.adapter,
    batchAdapter: env.batchAdapter,
  });
  assert.equal(secondRun.syncedCount, 0);
  assert.equal(env.getStats().batchCommitCount, 0);
  assert.equal(secondRun.metrics.strategy, 'status_equality_bounded');

  // 4) Error explícito en página 2+ de paginación: cero escrituras parciales
  resetStage5State();
  const failEnv = createStage5MockEnvironment(seed);
  // Llamada 1 es stream 'date' (status in [...]), llamada 2 es página 1 stream 'startAt', llamada 3 es página 2 stream 'startAt'
  failEnv.setQueryErrorOnCall(3, Object.assign(new Error('Pagination page 2 unavailable'), { code: 'unavailable' }));
  await assert.rejects(
    () =>
      syncPlayedBookingsFromFirestore({
        complexId,
        temporalContext: complexDoc,
        now,
        adapter: failEnv.adapter,
        batchAdapter: failEnv.batchAdapter,
      }),
    (err: any) => err instanceof BookingQueryError && err.code === 'unavailable' && err.operation === 'sync_played_bookings'
  );
  assert.equal(failEnv.getStats().batchCommitCount, 0, 'Error en página 2+ no debe disparar escrituras');
  assert.equal(failEnv.bookingsMap.get('sync_legacy_0000')?.status, 'confirmado');

  // 5) Paginación >100 páginas (pageSize=2 con 220 docs) y fallback `'__name__'` cuando adapter.documentId no está definido
  resetStage5State();
  const smallPageSeed: BookingSeedRow[] = Array.from({ length: 220 }, (_, i) => ({
    id: `sp_${String(i).padStart(3, '0')}`,
    data: {
      complexId,
      startAt: makeTs('2026-10-19T18:00:00-03:00'),
      startTime: '18:00',
      durationMinutes: 60,
      status: 'confirmado',
    },
  }));
  const smallPageEnv = createStage5MockEnvironment(smallPageSeed);
  const adapterWithoutDocId: BookingQueryAdapter = { ...smallPageEnv.adapter };
  delete adapterWithoutDocId.documentId;
  const smallPageRes = await fetchCandidateBookingsForPlayedSync({
    complexId,
    temporalContext: complexDoc,
    now,
    fastLimit: 10,
    pageSize: 2,
    adapter: adapterWithoutDocId,
  });
  assert.equal(smallPageRes.metrics.usedOverflowPagination, true);
  assert.equal(smallPageRes.candidates.length, 220, 'No debe truncar a 100 páginas cuando pageSize=2');
  // 1 página vacía del stream 'date' + 110 páginas del stream 'startAt' (220 docs / pageSize=2)
  assert.equal(smallPageRes.metrics.pagesFetched, 111);
});

