import test from 'node:test';
import assert from 'node:assert/strict';
import React, { act } from 'react';
import type { Root } from 'react-dom/client';
import { JSDOM } from 'jsdom';

import { deleteCourtWithAdapter } from '../../src/lib/catalogs/catalogMutations';
import { patchComplejoDocInCache } from '../../src/lib/catalogs/catalogCache';
import { clearCatalogSubscriptionsState } from '../../src/lib/catalogs/catalogSubscriptions';
import { formatBookingToMatch } from '../../src/lib/bookings/bookingMapper';
import {
  resolveFinanceCourtName,
  resolveFinanceRowDisplay,
} from '../../src/modules/finance/formatters/financeDisplayFormatters';
import { computeDemandAnalytics } from '../../src/components/demand/demandAnalytics';
import { adaptLegacyBookingMovements } from '../../src/modules/finance/domain/movements/legacyMovementAdapters';
import { adaptLegacyBookingOperations } from '../../src/modules/finance/domain/operations/legacyOperationAdapters';

async function setupDom() {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
    url: 'http://localhost:3000/',
    pretendToBeVisual: true,
  });

  const prev = {
    window: globalThis.window,
    document: globalThis.document,
    navigator: globalThis.navigator,
    HTMLElement: globalThis.HTMLElement,
    Element: (globalThis as any).Element,
    Node: (globalThis as any).Node,
    SVGElement: globalThis.SVGElement,
    Event: globalThis.Event,
    MouseEvent: (globalThis as any).MouseEvent,
    KeyboardEvent: globalThis.KeyboardEvent,
    localStorage: (globalThis as any).localStorage,
    IS_REACT_ACT_ENVIRONMENT: (globalThis as any).IS_REACT_ACT_ENVIRONMENT,
  };

  (globalThis as any).window = dom.window;
  (globalThis as any).document = dom.window.document;
  Object.defineProperty(globalThis, 'navigator', {
    value: dom.window.navigator,
    configurable: true,
    writable: true,
  });
  (globalThis as any).HTMLElement = dom.window.HTMLElement;
  (globalThis as any).Element = dom.window.Element;
  (globalThis as any).Node = dom.window.Node;
  (globalThis as any).SVGElement = dom.window.SVGElement;
  (globalThis as any).Event = dom.window.Event;
  (globalThis as any).MouseEvent = dom.window.MouseEvent;
  (globalThis as any).KeyboardEvent = dom.window.KeyboardEvent;
  Object.defineProperty(globalThis, 'localStorage', {
    value: dom.window.localStorage,
    configurable: true,
    writable: true,
  });
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

  const clientMod = await import('react-dom/client');
  const scheduleMod = await import('../../src/modules/agenda/components/ScheduleView');

  const container = dom.window.document.getElementById('root') as HTMLDivElement;
  const root: Root = clientMod.createRoot(container);

  const cleanup = async () => {
    await act(async () => {
      root.unmount();
    });
    dom.window.close();
    (globalThis as any).window = prev.window;
    (globalThis as any).document = prev.document;
    Object.defineProperty(globalThis, 'navigator', {
      value: prev.navigator,
      configurable: true,
      writable: true,
    });
    (globalThis as any).HTMLElement = prev.HTMLElement;
    (globalThis as any).Element = prev.Element;
    (globalThis as any).Node = prev.Node;
    (globalThis as any).SVGElement = prev.SVGElement;
    (globalThis as any).Event = prev.Event;
    (globalThis as any).MouseEvent = prev.MouseEvent;
    (globalThis as any).KeyboardEvent = prev.KeyboardEvent;
    Object.defineProperty(globalThis, 'localStorage', {
      value: prev.localStorage,
      configurable: true,
      writable: true,
    });
    (globalThis as any).IS_REACT_ACT_ENVIRONMENT = prev.IS_REACT_ACT_ENVIRONMENT;
  };

  return { dom, container, root, ScheduleView: scheduleMod.ScheduleView, cleanup };
}

function createFakeCatalogAdapter(complexId: string, initialCourts: any[]) {
  const store: {
    complejos: Record<string, any>;
    bookings: Record<string, any>;
    operations: Record<string, any>;
    movements: Record<string, any>;
  } = {
    complejos: {
      [complexId]: {
        name: 'Complejo Norte',
        timeZone: 'America/Argentina/Buenos_Aires',
        courts: initialCourts,
      },
    },
    bookings: {
      bk_hist_1: {
        id: 'bk_hist_1',
        complexId,
        courtId: 'c_del_1',
        court_id: 'c_del_1',
        courtName: 'Cancha Sur',
        court_name: 'Cancha Sur',
        clientName: 'Marcos Gómez',
        date: '2026-12-20',
        startTime: '20:00',
        endTime: '21:00',
        start_time: '2026-12-20T20:00:00',
        end_time: '2026-12-20T21:00:00',
        durationMinutes: 60,
        price: 42000,
        price_total: 42000,
        deposit: 42000,
        amount_paid: 42000,
        paymentStatus: 'paid',
        status: 'jugado',
        createdSource: 'complejo',
        notes: 'Reserva (Cancha Sur)',
      },
      bk_hist_2: {
        id: 'bk_hist_2',
        complexId,
        courtId: 'c_del_1',
        court_id: 'c_del_1',
        courtName: 'Cancha Sur',
        court_name: 'Cancha Sur',
        clientName: 'Lucía Pérez',
        date: '2026-12-21',
        startTime: '21:00',
        endTime: '22:00',
        start_time: '2026-12-21T21:00:00',
        end_time: '2026-12-21T22:00:00',
        durationMinutes: 60,
        price: 38000,
        deposit: 10000,
        paymentStatus: 'partial',
        status: 'cancelado',
        createdSource: 'jogo',
      },
    },
    operations: {
      op_hist_1: {
        id: 'op_hist_1',
        complexId,
        operationType: 'court_booking',
        bookingId: 'bk_hist_1',
        courtId: 'c_del_1',
        courtName: 'Cancha Sur',
        notes: 'Cobro reserva (Cancha Sur)',
        amount: 42000,
      },
    },
    movements: {
      mov_hist_1: {
        id: 'mov_hist_1',
        complexId,
        bookingId: 'bk_hist_1',
        operationId: 'op_hist_1',
        flow: 'income',
        amount: 42000,
        notes: 'Cobro reserva (Cancha Sur)',
      },
    },
  };

  const adapter: any = {
    queryAdapter: {
      fetchComplejoDoc: async (cid: string) => ({ ...store.complejos[cid] }),
    },
    setComplejoMerge: async (cid: string, payload: Record<string, any>) => {
      store.complejos[cid] = { ...store.complejos[cid], ...payload };
    },
  };

  return { store, adapter };
}

test('1. Eliminar una cancha y luego la última preserva reservas, operaciones y movimientos históricos intactos', async () => {
  clearCatalogSubscriptionsState();
  const complexId = 'cmp_hist_test';
  const { store, adapter } = createFakeCatalogAdapter(complexId, [
    { id: 'c_del_1', name: 'Cancha Sur', sport: 'Fútbol', type: 'fútbol 7', blockedCourts: ['c_keep_2'] },
    { id: 'c_keep_2', name: 'Cancha Norte', sport: 'Fútbol', type: 'fútbol 5', blockedCourts: ['c_del_1'] },
  ]);
  patchComplejoDocInCache(complexId, store.complejos[complexId]);

  // Borrar Cancha Sur (queda Cancha Norte sin referencia en blockedCourts)
  await deleteCourtWithAdapter('c_del_1', complexId, adapter);
  assert.equal(store.complejos[complexId].courts.length, 1);
  assert.equal(store.complejos[complexId].courts[0].id, 'c_keep_2');
  assert.deepEqual(store.complejos[complexId].courts[0].blockedCourts, []);

  // Borrar también la última cancha (catálogo queda vacío)
  await deleteCourtWithAdapter('c_keep_2', complexId, adapter);
  assert.deepEqual(store.complejos[complexId].courts, []);

  // Ningún documento histórico fue eliminado en cascada
  assert.ok(store.bookings.bk_hist_1);
  assert.ok(store.bookings.bk_hist_2);
  assert.ok(store.operations.op_hist_1);
  assert.ok(store.movements.mov_hist_1);
});

test('2. Mappers, Finanzas y Analítica de Demanda siguen mostrando registros históricos sin depender del catálogo activo', () => {
  const complexId = 'cmp_hist_display';
  const rawPlayed = {
    id: 'bk_hist_1',
    complexId,
    courtId: 'c_del_1',
    courtName: 'Cancha Sur',
    clientName: 'Marcos Gómez',
    date: '2026-12-20',
    startTime: '20:00',
    endTime: '21:00',
    start_time: '2026-12-20T20:00:00',
    end_time: '2026-12-20T21:00:00',
    durationMinutes: 60,
    price: 42000,
    deposit: 42000,
    paymentStatus: 'paid',
    status: 'jugado',
    createdSource: 'complejo',
    notes: 'Reserva (Cancha Sur)',
  };

  // formatBookingToMatch preserva identidad histórica de la cancha eliminada
  const mappedMatch = formatBookingToMatch(rawPlayed, [], {
    timeZone: 'America/Argentina/Buenos_Aires',
    courts: [],
  });
  assert.equal(mappedMatch.courtId, 'c_del_1');
  assert.equal(mappedMatch.courtName, 'Cancha Sur');
  assert.equal(mappedMatch.court_name, 'Cancha Sur');
  assert.equal(mappedMatch.price, 42000);
  assert.equal(mappedMatch.status, 'jugado');

  // Finanzas resuelve el nombre histórico aun con catálogo de canchas vacío
  const resolvedName = resolveFinanceCourtName(
    { bookingId: 'bk_hist_1', notes: 'Cobro reserva (Cancha Sur)', courtId: 'c_del_1' },
    rawPlayed,
    { operationType: 'court_booking', courtName: 'Cancha Sur', courtId: 'c_del_1' },
    []
  );
  assert.equal(resolvedName, 'Cancha Sur');

  const rowDisplay = resolveFinanceRowDisplay(
    { id: 'mov_hist_1', bookingId: 'bk_hist_1', flow: 'income', notes: 'Cobro reserva (Cancha Sur)' },
    { operationType: 'court_booking', courtName: 'Cancha Sur' },
    rawPlayed,
    [],
    []
  );
  assert.equal(rowDisplay.kind, 'booking');
  assert.equal(rowDisplay.title, 'Reserva (Cancha Sur)');
  assert.equal(rowDisplay.subtitle, 'Marcos Gómez');

  // Adaptadores legacy de movimientos y operaciones conservan el nombre de cancha histórico
  const resolver = {
    resolveName: (b: any) => b?.clientName || 'NN',
    resolvePhone: () => '',
  };
  const legacyOps = adaptLegacyBookingOperations({
    targetId: complexId,
    targetIds: [complexId],
    operations: [],
    legacyTransactions: [],
    bookings: [rawPlayed],
    resolver,
    temporalContext: 'America/Argentina/Buenos_Aires',
  });
  assert.equal(legacyOps.length, 1);
  assert.match(legacyOps[0].originalDoc?.notes || '', /Cancha Sur/);

  const legacyMovs = adaptLegacyBookingMovements({
    targetId: complexId,
    targetIds: [complexId],
    financialMovements: [],
    operations: [],
    bookings: [rawPlayed],
    resolver,
    temporalContext: 'America/Argentina/Buenos_Aires',
  });
  assert.equal(legacyMovs.length, 1);
  assert.equal(legacyMovs[0].amount, 42000);
  assert.match(legacyMovs[0].notes || '', /Cancha Sur/);

  // Analítica de demanda incluye reservas e ingresos de la cancha eliminada cuando courts = []
  const analytics = computeDemandAnalytics({
    bookings: [mappedMatch],
    effectiveCourts: [],
    visibleCourts: [],
    venue: { timeZone: 'America/Argentina/Buenos_Aires', courts: [] },
    filter: 'all',
    selectedSports: [],
    selectedCourtIds: [],
    courtColorMap: new Map(),
    complexName: 'Complejo Norte',
    nowMs: Date.parse('2026-12-26T18:00:00Z'),
  });
  assert.equal(analytics.kpis.validCount, 1);
  assert.equal(analytics.kpis.totalRevenue, 42000);
  assert.equal(analytics.courtBreakdown.length, 1);
  assert.equal(analytics.courtBreakdown[0].name, 'Cancha Sur');
  assert.equal(analytics.courtBreakdown[0].revenue, 42000);
});

test('3. Agenda Lista sigue siendo accesible para consultar historial cuando todas las canchas fueron eliminadas', async () => {
  const { dom, container, root, ScheduleView, cleanup } = await setupDom();
  try {
    const historicalBookings = [
      formatBookingToMatch(
        {
          id: 'bk_hist_done',
          complexId: 'cmp_empty_courts',
          courtId: 'c_del_1',
          courtName: 'Cancha Sur',
          clientName: 'Marcos Gómez',
          date: '2026-12-20',
          startTime: '20:00',
          endTime: '21:00',
          start_time: '2026-12-20T20:00:00',
          end_time: '2026-12-20T21:00:00',
          durationMinutes: 60,
          price: 42000,
          deposit: 42000,
          paymentStatus: 'paid',
          status: 'jugado',
          createdSource: 'complejo',
        },
        [],
        { timeZone: 'America/Argentina/Buenos_Aires', courts: [] }
      ),
      formatBookingToMatch(
        {
          id: 'bk_hist_cancel',
          complexId: 'cmp_empty_courts',
          courtId: 'c_del_1',
          courtName: 'Cancha Sur',
          clientName: 'Lucía Pérez',
          date: '2026-12-21',
          startTime: '21:00',
          endTime: '22:00',
          start_time: '2026-12-21T21:00:00',
          end_time: '2026-12-21T22:00:00',
          durationMinutes: 60,
          price: 38000,
          deposit: 10000,
          paymentStatus: 'partial',
          status: 'cancelado',
          createdSource: 'jogo',
        },
        [],
        { timeZone: 'America/Argentina/Buenos_Aires', courts: [] }
      ),
    ];

    let openedMatchId: string | null = null;

    await act(async () => {
      root.render(
        React.createElement(ScheduleView, {
          complexId: 'cmp_empty_courts',
          initialCourts: [],
          initialBookings: historicalBookings,
          initialViewMode: 'list',
          onMatchClick: (m: any) => {
            openedMatchId = String(m.id);
          },
          onNewBooking: () => {},
        })
      );
    });

    // En vista Lista, NO se bloquea la pantalla con "No hay canchas configuradas"
    assert.doesNotMatch(container.textContent || '', /No hay canchas configuradas/);

    // Las secciones Finalizados y Cancelados siguen presentes con sus registros históricos
    const buttons = Array.from(container.querySelectorAll('button'));
    const finalizadosBtn = buttons.find((b) => (b.textContent || '').includes('Finalizados'));
    const canceladosBtn = buttons.find((b) => (b.textContent || '').includes('Cancelados'));
    assert.ok(finalizadosBtn);
    assert.ok(canceladosBtn);

    // Expandir Finalizados y abrir el registro histórico
    await act(async () => {
      finalizadosBtn.click();
    });
    assert.match(container.textContent || '', /Marcos Gómez/);
    assert.match(container.textContent || '', /42\.000/);

    const card = Array.from(container.querySelectorAll('[role="button"]')).find((el) =>
      (el.textContent || '').includes('Marcos Gómez')
    ) as HTMLElement;
    assert.ok(card);
    await act(async () => {
      card.click();
    });
    assert.equal(openedMatchId, 'bk_hist_done');
  } finally {
    await cleanup();
  }
});
