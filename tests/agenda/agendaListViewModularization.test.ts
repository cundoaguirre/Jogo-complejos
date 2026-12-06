import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  AgendaBookingCard,
  AgendaListEmptyState,
  AgendaListSection,
  AgendaMatchStatusBadge,
  classifyAndSortAgendaMatches,
  MatchListCard,
  resolveMatchListCardDisplay,
} from '../../src/modules/agenda/index';
import { normalizeComplexSchedule } from '../../src/shared/temporal';
import type { Match } from '../../src/types';

function makeBooking(overrides: Partial<Match> = {}): Match {
  return {
    id: 'b_list_1',
    courtId: 'c1',
    courtName: 'Cancha 1',
    date: '2026-05-12',
    startTime: '20:00',
    endTime: '21:00',
    durationMinutes: 60,
    host_name: 'Juan Perez',
    price_total: 40000,
    deposit: 10000,
    status: 'confirmed',
    ...overrides,
  } as Match;
}

describe('Agenda — Vista de Lista modularizada y rediseño visual', () => {
  it('resolveMatchListCardDisplay resuelve datos temporales, pago real, fallback legacy y visibilidad de cancha', () => {
    const schedule = normalizeComplexSchedule({
      timeZone: 'America/Argentina/Buenos_Aires',
      openingTime: '18:00',
      closingTime: '02:00',
    });
    const booking = makeBooking({
      startTime: undefined,
      start_time: '2026-05-12T21:30:00',
      host_name: undefined,
      clientName: 'Sofia Gomez',
      price_total: undefined,
      price: 32000,
      deposit: undefined,
      amount_paid: 5000,
      courtName: 'Cancha Central',
    });

    const classified = classifyAndSortAgendaMatches(
      [booking],
      schedule,
      new Date('2026-05-12T20:00:00-03:00').getTime()
    );
    assert.equal(classified.proximos.length, 1);

    const nowOnSameDayMs = new Date('2026-05-12T20:00:00-03:00').getTime();
    const nowOutsideWindowMs = new Date('2026-05-20T12:00:00-03:00').getTime();

    const multiCourtDisplay = resolveMatchListCardDisplay({
      match: classified.proximos[0].match,
      courtsCount: 3,
      displayClientName: 'Sofía Gómez CRM',
      resolvedTemporal: classified.proximos[0].temporal,
      timeZone: schedule.timeZone,
      nowMs: nowOutsideWindowMs,
    });

    assert.equal(multiCourtDisplay.clientName, 'Sofía Gómez CRM');
    assert.equal(multiCourtDisplay.courtName, 'Cancha Central');
    assert.equal(multiCourtDisplay.showCourt, true);
    assert.equal(multiCourtDisplay.totalPrice, 32000);
    assert.equal(multiCourtDisplay.deposit, 5000);
    assert.equal(multiCourtDisplay.isFullyPaid, false);
    assert.equal(multiCourtDisplay.matchEndTime, '22:30');
    assert.equal(multiCourtDisplay.formattedDateTime, '12 de may, 21:30 a 22:30');

    const singleCourtDisplay = resolveMatchListCardDisplay({
      match: booking,
      courtsCount: 1,
      timeZone: schedule.timeZone,
      nowMs: nowOnSameDayMs,
    });
    assert.equal(singleCourtDisplay.clientName, 'Sofia Gomez');
    assert.equal(singleCourtDisplay.showCourt, false);
    assert.equal(singleCourtDisplay.formattedDateTime, 'Hoy, 21:30 a 22:30');
  });

  it('AgendaListSection respeta el orden exacto, oculta contadores, usa colores y espaciado especificados y mantiene colapsable Cancelados', () => {
    const schedule = normalizeComplexSchedule({
      timeZone: 'America/Argentina/Buenos_Aires',
      openingTime: '18:00',
      closingTime: '02:00',
    });
    const nowMs = new Date('2026-05-12T20:30:00-03:00').getTime();

    const liveBooking = makeBooking({
      id: 'b_live',
      startTime: '20:00',
      endTime: '21:00',
      host_name: 'Ana Live',
      price_total: 42000,
      deposit: 42000,
      payment_status: 'paid',
    });
    const upcomingBooking = makeBooking({
      id: 'b_next',
      startTime: '22:00',
      endTime: '23:00',
      host_name: 'Carlos Proximo',
      price_total: 35000,
      deposit: 0,
      courtName: 'Cancha 2',
    });
    const cancelledBooking = makeBooking({
      id: 'b_cancel',
      startTime: '19:00',
      endTime: '20:00',
      host_name: 'Pedro Cancelado',
      price_total: 50000,
      deposit: 5000,
      status: 'cancelado',
    });

    const { enJuego, proximos, jugados, cancelados } = classifyAndSortAgendaMatches(
      [liveBooking, upcomingBooking, cancelledBooking],
      schedule,
      nowMs
    );

    const htmlDefaultCollapsed = renderToStaticMarkup(
      React.createElement(AgendaListSection, {
        enJuego,
        proximos,
        jugados,
        cancelados,
        courtsCount: 2,
        getMatchHostDisplayName: (m) => m.host_name || 'Cliente',
        onMatchClick: () => {},
      })
    );

    // Orden obligatorio: En juego -> Próximos -> Finalizados -> Cancelados
    const idxEnJuego = htmlDefaultCollapsed.indexOf('>En juego<');
    const idxProximos = htmlDefaultCollapsed.indexOf('>Próximos<');
    const idxFinalizados = htmlDefaultCollapsed.indexOf('>Finalizados<');
    const idxCancelados = htmlDefaultCollapsed.indexOf('>Cancelados<');

    assert.ok(idxEnJuego !== -1 && idxProximos !== -1 && idxFinalizados !== -1 && idxCancelados !== -1);
    assert.ok(idxEnJuego < idxProximos);
    assert.ok(idxProximos < idxFinalizados);
    assert.ok(idxFinalizados < idxCancelados);

    // Por defecto (nueva sesión) TODAS las secciones comienzan cerradas: 4 botones con aria-expanded="false" y sin tarjetas renderizadas
    assert.equal((htmlDefaultCollapsed.match(/aria-expanded="false"/g) ?? []).length, 4);
    assert.ok(!htmlDefaultCollapsed.includes('Ana Live'));
    assert.ok(!htmlDefaultCollapsed.includes('Carlos Proximo'));
    assert.ok(!htmlDefaultCollapsed.includes('Pedro Cancelado'));
    assert.ok(!htmlDefaultCollapsed.includes('No hay partidos disputados registrados.'));

    // Sin contadores numéricos en encabezados
    assert.ok(!htmlDefaultCollapsed.includes('En juego ('));
    assert.ok(!htmlDefaultCollapsed.includes('Próximos ('));
    assert.ok(!htmlDefaultCollapsed.includes('Finalizados ('));
    assert.ok(!htmlDefaultCollapsed.includes('Jugados ('));
    assert.ok(!htmlDefaultCollapsed.includes('Cancelados ('));

    // Al expandir En juego, Próximos y Finalizados (dejando Cancelados cerrado)
    const htmlActiveExpanded = renderToStaticMarkup(
      React.createElement(AgendaListSection, {
        enJuego,
        proximos,
        jugados,
        cancelados,
        collapsedSections: {
          en_juego: false,
          proximos: false,
          jugados: false,
          cancelados: true,
        },
        courtsCount: 2,
        getMatchHostDisplayName: (m) => m.host_name || 'Cliente',
        onMatchClick: () => {},
      })
    );

    // Tipografía, colores, sangría horizontal (px-7 vs px-4 encabezado), padding vertical simétrico (py-3) y estado de pago real
    assert.ok(htmlActiveExpanded.includes('text-[12px]'));
    assert.ok(htmlActiveExpanded.includes('text-[#535353]'));
    assert.ok(htmlActiveExpanded.includes('px-4 py-3.5'));
    assert.ok(htmlActiveExpanded.includes('px-7 py-3'));
    assert.ok(htmlActiveExpanded.includes('bg-[#FFFFFF]'));
    assert.ok(htmlActiveExpanded.includes('bg-[#FFEBEB]'));

    assert.ok(htmlActiveExpanded.includes('Ana Live'));
    assert.ok(htmlActiveExpanded.includes('Pagado'));
    assert.ok(htmlActiveExpanded.includes('bg-[#062EFC]'));
    assert.ok(htmlActiveExpanded.includes('Carlos Proximo'));
    assert.ok(htmlActiveExpanded.includes('Cancha 2'));
    assert.ok(htmlActiveExpanded.includes('Seña: $0'));
    assert.ok(htmlActiveExpanded.includes('No hay partidos disputados registrados.'));
    // Con 1 solo registro en cada sección abierta, NO debe existir divisor innecesario ni después del último
    assert.ok(!htmlActiveExpanded.includes('h-px mx-7'));

    // Cancelados continúa colapsado hasta expandirlo explícitamente
    assert.ok(!htmlActiveExpanded.includes('Pedro Cancelado'));

    // Con 2 reservas consecutivas en la misma sección, debe haber exactamente 1 divisor sutil 1px mx-7 entre ellas (y ninguno después de la última)
    const secondUpcoming = makeBooking({
      id: 'b_next_2',
      startTime: '23:00',
      endTime: '23:59',
      host_name: 'Lucia Segunda',
      price_total: 40000,
      deposit: 10000,
      courtName: 'Cancha 3',
    });
    const twoUpcoming = classifyAndSortAgendaMatches(
      [upcomingBooking, secondUpcoming],
      schedule,
      nowMs
    ).proximos;
    const htmlMultipleConsecutive = renderToStaticMarkup(
      React.createElement(AgendaListSection, {
        enJuego: [],
        proximos: twoUpcoming,
        jugados: [],
        cancelados: [],
        collapsedSections: {
          en_juego: true,
          proximos: false,
          jugados: true,
          cancelados: true,
        },
        courtsCount: 3,
        getMatchHostDisplayName: (m) => m.host_name || 'Cliente',
        onMatchClick: () => {},
      })
    );
    assert.equal((htmlMultipleConsecutive.match(/h-px mx-7/g) ?? []).length, 1);
    assert.ok(htmlMultipleConsecutive.includes('bg-black/[0.06]'));
    assert.ok(!htmlMultipleConsecutive.includes('flex-col gap-1 pb-2'));

    // Cuando se expande Cancelados explícitamente (controlado), debe renderizar la tarjeta cancelada sobre #FFEBEB con px-7 py-3
    const htmlExpandedCancelled = renderToStaticMarkup(
      React.createElement(AgendaListSection, {
        enJuego,
        proximos,
        jugados,
        cancelados,
        collapsedSections: {
          en_juego: true,
          proximos: true,
          jugados: true,
          cancelados: false,
        },
        courtsCount: 2,
        getMatchHostDisplayName: (m) => m.host_name || 'Cliente',
        onMatchClick: () => {},
      })
    );
    assert.ok(htmlExpandedCancelled.includes('Pedro Cancelado'));
    assert.ok(htmlExpandedCancelled.includes('Seña: $5.000'));
    assert.ok(htmlExpandedCancelled.includes('text-red-600'));
  });

  it('MatchListCard renderiza los 3 renglones con iconos sólidos 9.5px y estados de pago reales (Pagado, Seña parcial, $0)', () => {
    const emptyHtml = renderToStaticMarkup(
      React.createElement(AgendaListEmptyState, {
        message: 'Sin turnos para mostrar.',
      })
    );
    assert.ok(emptyHtml.includes('Sin turnos para mostrar.'));

    // Conservación de exportación legacy AgendaMatchStatusBadge sin romper contratos
    const badgeLive = renderToStaticMarkup(
      React.createElement(AgendaMatchStatusBadge, { category: 'en_juego' })
    );
    assert.ok(badgeLive.includes('En juego'));

    const unpaidCardHtml = renderToStaticMarkup(
      React.createElement(MatchListCard, {
        match: makeBooking({
          host_name: 'Lucia Fernandez',
          price_total: 28000,
          deposit: 0,
        }),
        category: 'proximos',
        courtsCount: 2,
        onClick: () => {},
      })
    );
    assert.ok(unpaidCardHtml.includes('Lucia Fernandez'));
    assert.ok(unpaidCardHtml.includes('$28.000'));
    assert.ok(unpaidCardHtml.includes('Cancha 1'));
    assert.ok(unpaidCardHtml.includes('Seña: $0'));
    assert.ok(unpaidCardHtml.includes('text-red-600'));
    assert.ok(!unpaidCardHtml.includes('Pagado'));
    assert.ok(!unpaidCardHtml.includes('Próximo'));
    assert.ok(unpaidCardHtml.includes('width="9.5"'));
    assert.ok(unpaidCardHtml.includes('text-[9.5px]'));
    assert.ok(unpaidCardHtml.includes('text-[8px]'));
    assert.ok(unpaidCardHtml.includes('text-[#999494]'));

    const partialCardHtml = renderToStaticMarkup(
      React.createElement(MatchListCard, {
        match: makeBooking({
          host_name: 'Fernando Gutierrez',
          price_total: 50000,
          deposit: 5000,
        }),
        category: 'jugados',
        courtsCount: 3,
        onClick: () => {},
      })
    );
    assert.ok(partialCardHtml.includes('Fernando Gutierrez'));
    assert.ok(partialCardHtml.includes('$50.000'));
    assert.ok(partialCardHtml.includes('Seña: $5.000'));
    assert.ok(partialCardHtml.includes('text-red-600'));
    assert.ok(!partialCardHtml.includes('Pagado'));

    const paidCardHtml = renderToStaticMarkup(
      React.createElement(MatchListCard, {
        match: makeBooking({
          host_name: 'Agustin Alonso',
          price_total: 50000,
          deposit: 50000,
          payment_status: 'paid',
        }),
        category: 'jugados',
        courtsCount: 3,
        onClick: () => {},
      })
    );
    assert.ok(paidCardHtml.includes('Agustin Alonso'));
    assert.ok(paidCardHtml.includes('$50.000'));
    assert.ok(paidCardHtml.includes('Pagado'));
    assert.ok(paidCardHtml.includes('bg-[#062EFC]'));
    assert.ok(paidCardHtml.includes('rounded-full'));
    assert.ok(!paidCardHtml.includes('Seña:'));
  });

  it('AgendaBookingCard en Calendario usa #FFEBEB para reservas impagas/con seña y conserva #CBEBD6 para pagadas', () => {
    const unpaidCalendarCard = renderToStaticMarkup(
      React.createElement(AgendaBookingCard, {
        topPx: 2,
        heightPx: 60,
        hostName: 'Cliente Seña',
        paidAmount: 5000,
        isFullyPaid: false,
        onClick: () => {},
      })
    );
    assert.ok(unpaidCalendarCard.includes('bg-[#FFEBEB]'));
    assert.ok(!unpaidCalendarCard.includes('bg-[#FFCACA]'));

    const paidCalendarCard = renderToStaticMarkup(
      React.createElement(AgendaBookingCard, {
        topPx: 2,
        heightPx: 60,
        hostName: 'Cliente Pagado',
        paidAmount: 50000,
        isFullyPaid: true,
        onClick: () => {},
      })
    );
    assert.ok(paidCalendarCard.includes('bg-[#CBEBD6]'));
  });
});
