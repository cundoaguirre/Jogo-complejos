import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  BookingQueryError,
  fetchBookingsInDateRange,
  getBookingsCacheStats,
  invalidateBookingsCache,
  resetBookingsQueryStateForTests,
  type BookingQueryAdapter,
} from '../src/lib/bookings';
import {
  computeDemandAnalytics,
  COURT_COLOR_PALETTE,
  resolveDemandPeriodRange,
} from '../src/components/demand/demandAnalytics';
import { executeDemandHistoricalBatch } from '../src/components/demand/useDemandBookings';
import { DemandHeatmapModal } from '../src/components/DemandHeatmapModal';
import {
  computeFinanceIncomeChartData,
  resolveFinanceChartPeriodRange,
  type FinanceChartPeriod,
} from '../src/modules/finance/domain/incomeChart';
import { fetchFinanceChartSnapshot } from '../src/modules/finance/hooks/useFinanceChartData';
import { FinanceChartModal } from '../src/modules/finance/components/FinanceChartModal';
import {
  diffCalendarDaysYmd,
  extractCalendarYmdInTimeZone,
  getComplexNowParts,
  isValidYmd,
  parseYmdParts,
} from '../src/shared/temporal';
import type { Match } from '../src/types';

type StoredDoc = { id: string; data: Record<string, any> };
type RecordedCall =
  | { kind: 'onSnapshot'; constraints: Array<{ type: string; args: any[] }> }
  | { kind: 'getDocs'; constraints: Array<{ type: string; args: any[] }> }
  | { kind: 'getDoc'; id: string };

function createStage2MockAdapter(
  initialDocs: StoredDoc[] = [],
  options?: { delayMs?: number }
) {
  const docs = new Map<string, Record<string, any>>();
  for (const d of initialDocs) {
    docs.set(d.id, { ...d.data });
  }

  const calls: RecordedCall[] = [];
  let injectedGetDocsError: any = null;
  let injectedGetDocsErrorOnce: any = null;
  let delayMs = options?.delayMs ?? 0;

  function makeDocSnapshot(id: string, data: Record<string, any> | undefined) {
    return {
      id,
      exists: () => data !== undefined,
      data: () => (data !== undefined ? { ...data } : undefined),
    };
  }

  function evaluateConstraints(constraints: Array<{ type: string; args: any[] }>) {
    let results: StoredDoc[] = Array.from(docs.entries()).map(([id, data]) => ({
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
        const fieldVal = entry.data[field];
        if (fieldVal === undefined || fieldVal === null) return false;
        if (op === '==') return fieldVal === value;
        if (op === '>=') return fieldVal >= value;
        if (op === '<=') return fieldVal <= value;
        if (op === '>') return fieldVal > value;
        if (op === '<') return fieldVal < value;
        return false;
      });
    }

    if (orders.length > 0) {
      const [orderField, dir = 'asc'] = orders[0].args;
      results = results.filter(
        (entry) => entry.data[orderField] !== undefined && entry.data[orderField] !== null
      );
      const mult = dir === 'desc' ? -1 : 1;
      results.sort((a, b) => {
        const va = String(a.data[orderField]);
        const vb = String(b.data[orderField]);
        if (va < vb) return -1 * mult;
        if (va > vb) return 1 * mult;
        if (a.id < b.id) return -1 * mult;
        if (a.id > b.id) return 1 * mult;
        return 0;
      });
    }

    if (startAfters.length > 0) {
      const cursorSnap = startAfters[0].args[0];
      const cursorId = String(cursorSnap?.id || '');
      const cursorData =
        typeof cursorSnap?.data === 'function' ? cursorSnap.data() : undefined;
      if (orders.length > 0 && cursorData) {
        const [orderField, dir = 'asc'] = orders[0].args;
        const mult = dir === 'desc' ? -1 : 1;
        const cVal = String(cursorData[orderField]);
        results = results.filter((entry) => {
          const eVal = String(entry.data[orderField]);
          if (eVal !== cVal) {
            return eVal < cVal ? mult < 0 : mult > 0;
          }
          if (entry.id === cursorId) return false;
          return entry.id < cursorId ? mult < 0 : mult > 0;
        });
      }
    }

    if (limits.length > 0) {
      const limitCount = Number(limits[0].args[0]);
      results = results.slice(0, limitCount);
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
    query: (colRef: any, ...constraints: any[]) => ({
      kind: 'query',
      colRef,
      constraints,
    }) as any,
    getDoc: async (docRef: any) => {
      calls.push({ kind: 'getDoc', id: docRef.id });
      return makeDocSnapshot(docRef.id, docs.get(docRef.id)) as any;
    },
    getDocs: async (q: any) => {
      calls.push({ kind: 'getDocs', constraints: q.constraints || [] });
      if (delayMs > 0) {
        await new Promise((r) => setTimeout(r, delayMs));
      }
      if (injectedGetDocsErrorOnce) {
        const err = injectedGetDocsErrorOnce;
        injectedGetDocsErrorOnce = null;
        throw err;
      }
      if (injectedGetDocsError) {
        throw injectedGetDocsError;
      }
      const matched = evaluateConstraints(q.constraints || []);
      const docSnaps = matched.map((m) => makeDocSnapshot(m.id, m.data));
      return {
        docs: docSnaps,
        empty: docSnaps.length === 0,
        size: docSnaps.length,
        metadata: { fromCache: false },
        forEach: (cb: (snap: any) => void) => docSnaps.forEach(cb),
      } as any;
    },
    onSnapshot: (q: any) => {
      calls.push({ kind: 'onSnapshot', constraints: q.constraints || [] });
      return () => {};
    },
  };

  return {
    adapter,
    calls,
    setGetDocsError: (err: any) => {
      injectedGetDocsError = err;
    },
    setGetDocsErrorOnce: (err: any) => {
      injectedGetDocsErrorOnce = err;
    },
    setDelayMs: (ms: number) => {
      delayMs = ms;
    },
    upsertDoc: (id: string, data: Record<string, any>) => {
      docs.set(id, { ...data });
    },
    getDocsCalls: () => calls.filter((c) => c.kind === 'getDocs'),
    getOnSnapshotCalls: () => calls.filter((c) => c.kind === 'onSnapshot'),
  };
}

/**
 * Oráculo exacto de la lógica previa de FinanceChartModal.tsx (líneas 52-121)
 * para verificar paridad 100% contra el nuevo módulo de dominio + hook bajo demanda.
 */
function legacyFinanceChartOracle(
  bookings: Match[],
  chartPeriod: FinanceChartPeriod,
  complexTimeZone: string,
  nowMs: number
) {
  const MONTHS_SHORT_CAP = ['Ene', 'Feb', 'Mar', 'Abr', 'May', 'Jun', 'Jul', 'Ago', 'Sep', 'Oct', 'Nov', 'Dic'];
  const nowParts = getComplexNowParts(complexTimeZone, nowMs);
  const todayYmd = nowParts.ymd;
  const todayMonthKey = todayYmd.slice(0, 7);

  let incomeTx = bookings
    .filter((b) => b.status !== 'cancelled' && b.status !== 'cancelado')
    .map((b) => {
      const price = Number(b.price || b.price_total || 0);
      const paid = b.payment_status === 'paid' ? price : Number(b.amount_paid || b.deposit || 0);
      const ymd =
        extractCalendarYmdInTimeZone(b.date, complexTimeZone) ||
        extractCalendarYmdInTimeZone(b.start_time || b.startAt, complexTimeZone) ||
        todayYmd;
      return {
        ymd,
        time: b.startTime || '18:00',
        amount: paid > 0 ? paid : price,
      };
    });

  if (chartPeriod === 'today') {
    incomeTx = incomeTx.filter((t) => t.ymd === todayYmd);
  } else if (chartPeriod === 'week') {
    incomeTx = incomeTx.filter((t) => {
      if (!isValidYmd(t.ymd)) return false;
      const delta = diffCalendarDaysYmd(todayYmd, t.ymd);
      return delta >= 0 && delta <= 7;
    });
  } else if (chartPeriod === 'month') {
    incomeTx = incomeTx.filter((t) => t.ymd.startsWith(todayMonthKey));
  }

  const grouped: Record<string, number> = {};
  incomeTx.forEach((tx) => {
    const ymdParts = parseYmdParts(tx.ymd);
    if (!ymdParts) return;
    let key = '';
    if (chartPeriod === 'today') {
      key = tx.time.split(':')[0].padStart(2, '0') + ':00';
    } else if (chartPeriod === 'week' || chartPeriod === 'month') {
      key = `${String(ymdParts.day).padStart(2, '0')}/${String(ymdParts.month).padStart(2, '0')}`;
    } else if (chartPeriod === 'year') {
      key = MONTHS_SHORT_CAP[ymdParts.month - 1];
    }
    grouped[key] = (grouped[key] || 0) + tx.amount;
  });

  if (chartPeriod === 'today') {
    const hours: string[] = [];
    for (let i = 8; i <= 23; i++) hours.push(i.toString().padStart(2, '0') + ':00');
    hours.forEach((h) => {
      if (!grouped[h]) grouped[h] = 0;
    });
  } else if (chartPeriod === 'year') {
    MONTHS_SHORT_CAP.forEach((m) => {
      if (!grouped[m]) grouped[m] = 0;
    });
  }

  const dataArray = Object.entries(grouped).map(([time, amount]) => ({ time, amount }));
  if (chartPeriod === 'today' || chartPeriod === 'week' || chartPeriod === 'month') {
    dataArray.sort((a, b) => {
      if (chartPeriod === 'today') return a.time.localeCompare(b.time);
      const [dA, mA] = a.time.split('/');
      const [dB, mB] = b.time.split('/');
      return Number(mA) !== Number(mB) ? Number(mA) - Number(mB) : Number(dA) - Number(dB);
    });
  } else {
    dataArray.sort((a, b) => MONTHS_SHORT_CAP.indexOf(a.time) - MONTHS_SHORT_CAP.indexOf(b.time));
  }

  return dataArray;
}

const SAMPLE_MULTI_MONTH_DOCS: StoredDoc[] = [
  // Mes anterior (2026-04)
  {
    id: 'bk_apr_1',
    data: {
      complexId: 'c_alpha',
      date: '2026-04-12',
      startTime: '19:00',
      endTime: '20:30',
      courtId: 'c1',
      courtName: 'Cancha 1',
      status: 'jugado',
      payment_status: 'paid',
      price: 24000,
      amount_paid: 24000,
      clientName: 'Ana Pérez',
      clientPhone: '1155550001',
      createdSource: 'jogo',
    },
  },
  // Mes en curso (2026-05), fuera de los últimos 7 días
  {
    id: 'bk_may_early',
    data: {
      complexId: 'c_alpha',
      date: '2026-05-03',
      startTime: '20:00',
      endTime: '21:00',
      courtId: 'c2',
      courtName: 'Cancha 2',
      status: 'confirmado',
      payment_status: 'partial',
      price: 30000,
      amount_paid: 10000,
      clientName: 'Luis Gómez',
      clientPhone: '1155550002',
      createdSource: 'manual',
    },
  },
  // Dentro de últimos 7 días (2026-05-14) - cancelada
  {
    id: 'bk_may_cancelled',
    data: {
      complexId: 'c_alpha',
      date: '2026-05-14',
      startTime: '21:00',
      endTime: '22:00',
      courtId: 'c1',
      courtName: 'Cancha 1',
      status: 'cancelled',
      payment_status: 'pending',
      price: 22000,
      amount_paid: 0,
      clientName: 'Cancelado Test',
      createdSource: 'manual',
    },
  },
  // Dentro de últimos 7 días (2026-05-16) - paga parcial
  {
    id: 'bk_may_week',
    data: {
      complexId: 'c_alpha',
      date: '2026-05-16',
      startTime: '18:00',
      endTime: '19:00',
      courtId: 'c1',
      courtName: 'Cancha 1',
      status: 'jugado',
      payment_status: 'partial',
      price: 20000,
      deposit: 7500,
      clientName: 'Marta Silva',
      userId: 'usr_marta',
      createdSource: 'jogo',
    },
  },
  // Hoy (2026-05-18) - pagada
  {
    id: 'bk_may_today_1',
    data: {
      complexId: 'c_alpha',
      date: '2026-05-18',
      startTime: '18:00',
      endTime: '19:00',
      courtId: 'c1',
      courtName: 'Cancha 1',
      status: 'confirmado',
      payment_status: 'paid',
      price: 26000,
      amount_paid: 13000,
      clientName: 'Carlos Ruiz',
      userId: 'usr_carlos',
      createdSource: 'jogo',
    },
  },
  // Hoy (2026-05-18) - sin seña aún (usa price en FinanceChart)
  {
    id: 'bk_may_today_2',
    data: {
      complexId: 'c_alpha',
      date: '2026-05-18',
      startTime: '21:00',
      endTime: '22:30',
      courtId: 'c2',
      courtName: 'Cancha 2',
      status: 'pendiente',
      payment_status: 'pending',
      price: 32000,
      amount_paid: 0,
      clientName: 'Sofía Castro',
      clientPhone: '1155550009',
      createdSource: 'manual',
    },
  },
  // Otro complejo (aislamiento multi-complejo)
  {
    id: 'bk_other_complex',
    data: {
      complexId: 'c_beta',
      date: '2026-05-18',
      startTime: '18:00',
      endTime: '19:00',
      courtId: 'cb1',
      courtName: 'Cancha Beta',
      status: 'confirmado',
      payment_status: 'paid',
      price: 99000,
      amount_paid: 99000,
      clientName: 'Otro Complejo',
      createdSource: 'manual',
    },
  },
];

// 2026-05-18T15:00:00Z => en Buenos Aires (UTC-3) es 2026-05-18 12:00
const NOW_MS_MAY_18 = Date.UTC(2026, 4, 18, 15, 0, 0);

test('ETAPA 2 — Consultas acotadas, caché por cobertura, invalidación y aislamiento multi-complejo', async () => {
  resetBookingsQueryStateForTests();
  const mock = createStage2MockAdapter(SAMPLE_MULTI_MONTH_DOCS);

  // 1. Consulta acotada del mes (2026-05-01 .. 2026-05-31)
  const monthRes = await fetchBookingsInDateRange('c_alpha', '2026-05-01', '2026-05-31', {
    adapter: mock.adapter,
  });

  assert.equal(mock.getDocsCalls().length, 1);
  assert.equal(mock.getOnSnapshotCalls().length, 0);
  assert.equal(monthRes.fromCache, false);
  assert.equal(monthRes.coverage.isComplete, true);
  assert.equal(monthRes.coverage.excludesLegacyWithoutDate, true);
  assert.deepEqual(
    monthRes.bookings.map((b) => b.id).sort(),
    ['bk_may_cancelled', 'bk_may_early', 'bk_may_today_1', 'bk_may_today_2', 'bk_may_week']
  );

  // 2. Subrango contenido (semana 2026-05-11 .. 2026-05-18) reutiliza caché con 0 lecturas Firestore
  const weekRes = await fetchBookingsInDateRange('c_alpha', '2026-05-11', '2026-05-18', {
    adapter: mock.adapter,
  });

  assert.equal(mock.getDocsCalls().length, 1, 'No debe volver a consultar Firestore cuando la caché cubre el subrango');
  assert.equal(weekRes.fromCache, true);
  assert.equal(weekRes.coverage.status, 'complete');
  assert.deepEqual(
    weekRes.bookings.map((b) => b.id).sort(),
    ['bk_may_cancelled', 'bk_may_today_1', 'bk_may_today_2', 'bk_may_week']
  );

  // 3. Aislamiento entre complejos: c_beta no lee caché de c_alpha
  const betaRes = await fetchBookingsInDateRange('c_beta', '2026-05-01', '2026-05-31', {
    adapter: mock.adapter,
  });
  assert.equal(mock.getDocsCalls().length, 2);
  assert.deepEqual(
    betaRes.bookings.map((b) => b.id),
    ['bk_other_complex']
  );

  // 4. Deduplicación en vuelo para dos consultas idénticas simultáneas
  resetBookingsQueryStateForTests();
  const slowMock = createStage2MockAdapter(SAMPLE_MULTI_MONTH_DOCS, { delayMs: 25 });
  const [p1, p2] = await Promise.all([
    fetchBookingsInDateRange('c_alpha', '2026-05-01', '2026-05-31', { adapter: slowMock.adapter }),
    fetchBookingsInDateRange('c_alpha', '2026-05-01', '2026-05-31', { adapter: slowMock.adapter }),
  ]);
  assert.equal(slowMock.getDocsCalls().length, 1);
  assert.equal(p1.bookings.length, p2.bookings.length);

  // 5. Invalidación por escritura en c_alpha no afecta a c_beta y fuerza refresco en c_alpha
  await fetchBookingsInDateRange('c_beta', '2026-05-01', '2026-05-31', { adapter: slowMock.adapter });
  assert.equal(slowMock.getDocsCalls().length, 2);
  slowMock.upsertDoc('bk_may_new', {
    complexId: 'c_alpha',
    date: '2026-05-18',
    startTime: '22:00',
    endTime: '23:00',
    courtId: 'c1',
    courtName: 'Cancha 1',
    status: 'confirmado',
    price: 19000,
  });
  invalidateBookingsCache('c_alpha');

  const betaCached = await fetchBookingsInDateRange('c_beta', '2026-05-01', '2026-05-31', {
    adapter: slowMock.adapter,
  });
  assert.equal(betaCached.fromCache, true);
  assert.equal(slowMock.getDocsCalls().length, 2);

  const alphaRefreshed = await fetchBookingsInDateRange('c_alpha', '2026-05-01', '2026-05-31', {
    adapter: slowMock.adapter,
  });
  assert.equal(alphaRefreshed.fromCache, false);
  assert.equal(slowMock.getDocsCalls().length, 3);
  assert.ok(alphaRefreshed.bookings.some((b) => b.id === 'bk_may_new'));
});

test('ETAPA 2 — Errores explícitos (missing-index, failed-precondition, permission-denied, unavailable) sin ocultar como [] ni escanear colección', async () => {
  resetBookingsQueryStateForTests();
  const mock = createStage2MockAdapter(SAMPLE_MULTI_MONTH_DOCS);

  const cases = [
    {
      injected: {
        code: 'failed-precondition',
        message: 'The query requires an index. https://console.firebase.google.com/v1/r/project/x/indexes',
      },
      expectedCode: 'failed-precondition',
      expectedMissingIndex: true,
      expectedIndexUrl: 'https://console.firebase.google.com/v1/r/project/x/indexes',
    },
    {
      injected: { code: 'missing-index', message: 'Missing composite index' },
      expectedCode: 'missing-index',
      expectedMissingIndex: true,
    },
    {
      injected: { code: 'permission-denied', message: 'Permission denied' },
      expectedCode: 'permission-denied',
      expectedMissingIndex: false,
    },
    {
      injected: { code: 'unavailable', message: 'Backend unavailable' },
      expectedCode: 'unavailable',
      expectedMissingIndex: false,
    },
  ] as const;

  for (const c of cases) {
    mock.setGetDocsErrorOnce(c.injected);
    await assert.rejects(
      () =>
        fetchBookingsInDateRange('c_alpha', '2026-05-01', '2026-05-31', {
          adapter: mock.adapter,
        }),
      (err: unknown) => {
        assert.ok(err instanceof BookingQueryError);
        assert.equal(err.code, c.expectedCode);
        assert.equal(err.isMissingIndex, c.expectedMissingIndex);
        if ('expectedIndexUrl' in c && c.expectedIndexUrl) {
          assert.equal(err.indexUrl, c.expectedIndexUrl);
        }
        return true;
      }
    );
  }
  // Exactamente 4 intentos fallidos, 0 fallbacks sin filtro ni onSnapshot
  assert.equal(mock.getDocsCalls().length, 4);
  assert.equal(mock.getOnSnapshotCalls().length, 0);
  assert.equal(getBookingsCacheStats('c_alpha').retainedEntryCount, 0);
});

test('ETAPA 2 — DemandHeatmapModal: modo histórico paginado explícito (parcial -> completo), abort y paridad 100%', async () => {
  resetBookingsQueryStateForTests();

  // 1. Paginación controlada por lotes (página de 2, máx 1 página por lote => batch1 parcial, batch2 parcial, batch3 completo)
  const pagedDocs: StoredDoc[] = [
    { id: 'h1', data: { complexId: 'c_hist', date: '2026-05-18', startTime: '18:00', price: 1000, status: 'confirmado' } },
    { id: 'h2', data: { complexId: 'c_hist', date: '2026-05-17', startTime: '18:00', price: 1000, status: 'confirmado' } },
    { id: 'h3', data: { complexId: 'c_hist', date: '2026-05-16', startTime: '18:00', price: 1000, status: 'confirmado' } },
    { id: 'h4', data: { complexId: 'c_hist', date: '2026-05-15', startTime: '18:00', price: 1000, status: 'confirmado' } },
    { id: 'h5', data: { complexId: 'c_hist', date: '2026-05-14', startTime: '18:00', price: 1000, status: 'confirmado' } },
  ];
  const mockHist = createStage2MockAdapter(pagedDocs);

  const batch1 = await executeDemandHistoricalBatch({
    complexId: 'c_hist',
    historicalPageSize: 2,
    historicalMaxPagesPerBatch: 1,
    adapter: mockHist.adapter,
  });
  assert.ok(batch1);
  assert.equal(batch1.status, 'partial');
  assert.equal(batch1.hasMore, true);
  assert.equal(batch1.pagesLoaded, 1);
  assert.deepEqual(batch1.items.map((b) => b.id), ['h1', 'h2']);

  const batch2 = await executeDemandHistoricalBatch({
    complexId: 'c_hist',
    prevState: batch1,
    historicalPageSize: 2,
    historicalMaxPagesPerBatch: 1,
    adapter: mockHist.adapter,
  });
  assert.ok(batch2);
  assert.equal(batch2.status, 'partial');
  assert.equal(batch2.hasMore, true);
  assert.equal(batch2.pagesLoaded, 2);
  assert.deepEqual(batch2.items.map((b) => b.id), ['h1', 'h2', 'h3', 'h4']);

  const batch3 = await executeDemandHistoricalBatch({
    complexId: 'c_hist',
    prevState: batch2,
    historicalPageSize: 2,
    historicalMaxPagesPerBatch: 2,
    adapter: mockHist.adapter,
  });
  assert.ok(batch3);
  assert.equal(batch3.status, 'complete');
  assert.equal(batch3.hasMore, false);
  assert.deepEqual(batch3.items.map((b) => b.id), ['h1', 'h2', 'h3', 'h4', 'h5']);
  assert.equal(mockHist.getOnSnapshotCalls().length, 0);

  // 2. Abort / respuesta obsoleta en paginación histórica retorna null
  const slowHist = createStage2MockAdapter(pagedDocs, { delayMs: 25 });
  const abortController = new AbortController();
  const pendingAbort = executeDemandHistoricalBatch({
    complexId: 'c_hist',
    historicalPageSize: 2,
    historicalMaxPagesPerBatch: 2,
    adapter: slowHist.adapter,
    signal: abortController.signal,
  });
  abortController.abort();
  const abortedResult = await pendingAbort;
  assert.equal(abortedResult, null);

  // 3. Paridad 100% de computeDemandAnalytics: consulta acotada vs colección completa histórica
  resetBookingsQueryStateForTests();
  const parityMock = createStage2MockAdapter(SAMPLE_MULTI_MONTH_DOCS);
  const fullAlphaMatches: Match[] = (
    await fetchBookingsInDateRange('c_alpha', '2026-01-01', '2026-12-31', {
      adapter: parityMock.adapter,
    })
  ).bookings;

  resetBookingsQueryStateForTests();
  const boundedParityMock = createStage2MockAdapter(SAMPLE_MULTI_MONTH_DOCS);

  const courts = [
    { id: 'c1', name: 'Cancha 1', sport: 'Fútbol 5', active: true },
    { id: 'c2', name: 'Cancha 2', sport: 'Fútbol 7', active: true },
  ];
  const courtColorMap = new Map<string, string>([
    ['cancha 1', COURT_COLOR_PALETTE[0]],
    ['cancha 2', COURT_COLOR_PALETTE[1]],
  ]);

  for (const tz of ['America/Argentina/Buenos_Aires', 'Europe/Madrid'] as const) {
    const venue = { timeZone: tz, courts };
    for (const period of ['today', 'week', 'prev_week', 'month', 'prev_month'] as const) {
      const bounds = resolveDemandPeriodRange(period, venue, NOW_MS_MAY_18);
      assert.ok(bounds);
      const bounded = await fetchBookingsInDateRange(
        'c_alpha',
        bounds.startDate,
        bounds.endDate,
        { adapter: boundedParityMock.adapter }
      );

      const analyticsFromBounded = computeDemandAnalytics({
        bookings: bounded.bookings,
        effectiveCourts: courts,
        visibleCourts: courts,
        venue,
        filter: period,
        selectedSports: [],
        selectedCourtIds: [],
        courtColorMap,
        complexName: 'Complejo Alpha',
        nowMs: NOW_MS_MAY_18,
      });

      const analyticsFromFull = computeDemandAnalytics({
        bookings: fullAlphaMatches,
        effectiveCourts: courts,
        visibleCourts: courts,
        venue,
        filter: period,
        selectedSports: [],
        selectedCourtIds: [],
        courtColorMap,
        complexName: 'Complejo Alpha',
        nowMs: NOW_MS_MAY_18,
      });

      assert.deepEqual(analyticsFromBounded.kpis, analyticsFromFull.kpis, `KPIs ${period} (${tz})`);
      assert.deepEqual(
        Array.from(analyticsFromBounded.hourTotals.entries()),
        Array.from(analyticsFromFull.hourTotals.entries()),
        `hourTotals ${period} (${tz})`
      );
      assert.deepEqual(
        Array.from(analyticsFromBounded.hourRevenues.entries()),
        Array.from(analyticsFromFull.hourRevenues.entries()),
        `hourRevenues ${period} (${tz})`
      );
      assert.deepEqual(
        Array.from(analyticsFromBounded.dayTotals.entries()),
        Array.from(analyticsFromFull.dayTotals.entries()),
        `dayTotals ${period} (${tz})`
      );
      assert.deepEqual(
        Array.from(analyticsFromBounded.dayRevenues.entries()),
        Array.from(analyticsFromFull.dayRevenues.entries()),
        `dayRevenues ${period} (${tz})`
      );
      assert.deepEqual(
        Array.from(analyticsFromBounded.matrix.entries()),
        Array.from(analyticsFromFull.matrix.entries()),
        `matrix ${period} (${tz})`
      );
      assert.equal(analyticsFromBounded.maxCellCount, analyticsFromFull.maxCellCount);
      assert.deepEqual(analyticsFromBounded.courtBreakdown, analyticsFromFull.courtBreakdown);
      assert.deepEqual(analyticsFromBounded.originBreakdown, analyticsFromFull.originBreakdown);
    }
  }
});

test('ETAPA 2 — FinanceChartModal: ventanas acotadas, caché compartida, abort/errores y paridad 100%', async () => {
  resetBookingsQueryStateForTests();
  const mock = createStage2MockAdapter(SAMPLE_MULTI_MONTH_DOCS);

  // 1. Cuando está cerrado (`isOpen: false`), FinanceChartModal no renderiza ni dispara efectos
  const closedHtml = renderToStaticMarkup(
    React.createElement(FinanceChartModal, {
      isOpen: false,
      onClose: () => {},
      complexId: 'c_alpha',
      adapter: mock.adapter,
    })
  );
  assert.equal(closedHtml, '');
  assert.equal(mock.getDocsCalls().length, 0);

  // 2. Carga inicial de mes consulta solo el mes en curso
  let tzLookups = 0;
  const resolveMadridTz = async () => {
    tzLookups += 1;
    return 'Europe/Madrid';
  };

  const monthSnap = await fetchFinanceChartSnapshot({
    complexId: 'c_alpha',
    period: 'month',
    adapter: mock.adapter,
    resolveTimeZone: resolveMadridTz,
    nowMs: NOW_MS_MAY_18,
  });

  assert.equal(tzLookups, 1);
  assert.equal(monthSnap.complexTimeZone, 'Europe/Madrid');
  assert.equal(monthSnap.fromCache, false);
  assert.equal(monthSnap.dataState, 'complete');
  assert.equal(mock.getDocsCalls().length, 1);
  assert.equal(mock.getOnSnapshotCalls().length, 0);

  // 3. Cambio rápido a 'week' y 'today' reutiliza caché del mes con 0 consultas nuevas
  const weekSnap = await fetchFinanceChartSnapshot({
    complexId: 'c_alpha',
    period: 'week',
    cachedTimeZone: monthSnap.complexTimeZone,
    adapter: mock.adapter,
    resolveTimeZone: resolveMadridTz,
    nowMs: NOW_MS_MAY_18,
  });
  const todaySnap = await fetchFinanceChartSnapshot({
    complexId: 'c_alpha',
    period: 'today',
    cachedTimeZone: monthSnap.complexTimeZone,
    adapter: mock.adapter,
    resolveTimeZone: resolveMadridTz,
    nowMs: NOW_MS_MAY_18,
  });
  assert.equal(weekSnap.fromCache, true);
  assert.equal(todaySnap.fromCache, true);
  assert.equal(mock.getDocsCalls().length, 1);
  assert.equal(tzLookups, 1);

  // 4. Cancelación por cambio rápido o cierre de modal
  const slowMock = createStage2MockAdapter(SAMPLE_MULTI_MONTH_DOCS, { delayMs: 25 });
  const abortController = new AbortController();
  const inFlight = fetchFinanceChartSnapshot({
    complexId: 'c_alpha',
    period: 'year',
    cachedTimeZone: 'America/Argentina/Buenos_Aires',
    adapter: slowMock.adapter,
    signal: abortController.signal,
    nowMs: NOW_MS_MAY_18,
  });
  abortController.abort();
  await assert.rejects(
    () => inFlight,
    (err: unknown) => Boolean(err && (err as any).name === 'AbortError')
  );
  await new Promise((r) => setTimeout(r, 35));

  // 5. Error propagado sin ocultarse como $0
  slowMock.setGetDocsErrorOnce({ code: 'permission-denied', message: 'Sin permisos' });
  await assert.rejects(
    () =>
      fetchFinanceChartSnapshot({
        complexId: 'c_alpha',
        period: 'year',
        cachedTimeZone: 'America/Argentina/Buenos_Aires',
        adapter: slowMock.adapter,
        nowMs: NOW_MS_MAY_18,
      }),
    (err: unknown) => {
      assert.ok(err instanceof BookingQueryError);
      assert.equal(err.code, 'permission-denied');
      return true;
    }
  );

  // 6. Paridad 100% contra oráculo original de FinanceChartModal en múltiples períodos y zonas horarias
  resetBookingsQueryStateForTests();
  const fullMock = createStage2MockAdapter(SAMPLE_MULTI_MONTH_DOCS);
  const fullAlphaMatches = (
    await fetchBookingsInDateRange('c_alpha', '2026-01-01', '2026-12-31', {
      adapter: fullMock.adapter,
    })
  ).bookings;

  for (const tz of ['America/Argentina/Buenos_Aires', 'Europe/Madrid'] as const) {
    resetBookingsQueryStateForTests();
    const boundedMock = createStage2MockAdapter(SAMPLE_MULTI_MONTH_DOCS);

    for (const period of ['today', 'week', 'month', 'year'] as const) {
      const snap = await fetchFinanceChartSnapshot({
        complexId: 'c_alpha',
        period,
        cachedTimeZone: tz,
        adapter: boundedMock.adapter,
        nowMs: NOW_MS_MAY_18,
      });

      const newResult = computeFinanceIncomeChartData({
        bookings: snap.bookings,
        period,
        complexTimeZone: tz,
        nowMs: NOW_MS_MAY_18,
      });

      const oracleChartData = legacyFinanceChartOracle(fullAlphaMatches, period, tz, NOW_MS_MAY_18);
      const oracleTotal = oracleChartData.reduce((acc, p) => acc + p.amount, 0);

      assert.deepEqual(
        newResult.chartData,
        oracleChartData,
        `Paridad chartData ${period} (${tz})`
      );
      assert.equal(
        newResult.totalAmount,
        oracleTotal,
        `Paridad totalAmount ${period} (${tz})`
      );
      const bounds = resolveFinanceChartPeriodRange(period, tz, NOW_MS_MAY_18);
      assert.equal(newResult.range.startDate, bounds.startDate);
      assert.equal(newResult.range.endDate, bounds.endDate);
    }
  }
});

test('ETAPA 2 — Verificación SSR de UI explícita e invariantes de arquitectura en repositorio', () => {
  const repoRoot = path.resolve('.');
  const demandSource = fs.readFileSync(
    path.join(repoRoot, 'src/components/DemandHeatmapModal.tsx'),
    'utf8'
  );
  const financeChartSource = fs.readFileSync(
    path.join(repoRoot, 'src/modules/finance/components/FinanceChartModal.tsx'),
    'utf8'
  );
  const appSource = fs.readFileSync(path.join(repoRoot, 'src/App.tsx'), 'utf8');
  const indexesRaw = fs.readFileSync(path.join(repoRoot, 'firestore.indexes.json'), 'utf8');
  const indexesJson = JSON.parse(indexesRaw);

  // 1. Ninguno de los dos modales importará ni usará subscribeToBookings
  assert.equal(demandSource.includes('subscribeToBookings'), false);
  assert.equal(financeChartSource.includes('subscribeToBookings'), false);
  assert.equal(financeChartSource.includes('subscribeToVenueProfile'), false);

  // 2. App.tsx ya no pasa bookings={activeBookings} a DemandHeatmapModal y en Etapa 8 retiró definitivamente subscribeToBookings global
  assert.doesNotMatch(appSource, /subscribeToBookings\(/);
  assert.doesNotMatch(appSource, /<DemandHeatmapModal[^>]*bookings=\{activeBookings\}/);

  // 3. DemandHeatmapModal en modo 'all' inicial sin propBookings muestra carga explícita (no automática)
  const idleHistoricalHtml = renderToStaticMarkup(
    React.createElement(DemandHeatmapModal, {
      onClose: () => {},
      complexId: 'c_alpha',
      complexName: 'Alpha',
      initialPeriod: 'all',
      courts: [{ id: 'c1', name: 'Cancha 1', sport: 'Fútbol 5', active: true }],
      venueProfile: { timeZone: 'America/Argentina/Buenos_Aires' },
    })
  );
  assert.match(idleHistoricalHtml, /Histórico completo bajo demanda/);
  assert.match(idleHistoricalHtml, /Cargar historial/);

  // 4. firestore.indexes.json mantiene los 3 índices base de /bookings (más índices compuestos adicionales de etapa 9)
  const bookingIndexes = (indexesJson.indexes || []).filter(
    (idx: any) => idx.collectionGroup === 'bookings'
  );
  assert.ok(bookingIndexes.length >= 3);
  const serializedFieldLists = new Set(bookingIndexes.map((idx: any) => JSON.stringify(idx.fields)));
  for (const requiredFields of [
    [
      { fieldPath: 'complexId', order: 'ASCENDING' },
      { fieldPath: 'date', order: 'ASCENDING' },
    ],
    [
      { fieldPath: 'complexId', order: 'ASCENDING' },
      { fieldPath: 'date', order: 'DESCENDING' },
    ],
    [
      { fieldPath: 'complexId', order: 'ASCENDING' },
      { fieldPath: 'status', order: 'ASCENDING' },
      { fieldPath: 'date', order: 'DESCENDING' },
    ],
  ]) {
    assert.ok(serializedFieldLists.has(JSON.stringify(requiredFields)));
  }
});
