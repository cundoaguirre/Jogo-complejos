import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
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

describe('Agenda — Vista de Lista modularizada', () => {
  it('resolveMatchListCardDisplay resuelve datos temporales, fallback legacy y visibilidad de cancha', () => {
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

    const multiCourtDisplay = resolveMatchListCardDisplay({
      match: classified.proximos[0].match,
      courtsCount: 3,
      displayClientName: 'Sofía Gómez CRM',
      resolvedTemporal: classified.proximos[0].temporal,
    });

    assert.equal(multiCourtDisplay.clientName, 'Sofía Gómez CRM');
    assert.equal(multiCourtDisplay.courtName, 'Cancha Central');
    assert.equal(multiCourtDisplay.showCourt, true);
    assert.equal(multiCourtDisplay.totalPrice, 32000);
    assert.equal(multiCourtDisplay.deposit, 5000);
    assert.equal(multiCourtDisplay.formattedDateTime, '12 de may, 21:30hs');

    const singleCourtDisplay = resolveMatchListCardDisplay({
      match: booking,
      courtsCount: 1,
    });
    assert.equal(singleCourtDisplay.clientName, 'Sofia Gomez');
    assert.equal(singleCourtDisplay.showCourt, false);
    assert.equal(singleCourtDisplay.formattedDateTime, '12 de may, 21:30hs');
  });

  it('AgendaListSection renderiza las 4 agrupaciones, respeta cancelados colapsado por defecto y conserva tarjetas y estados vacíos', () => {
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
      status: 'cancelado',
    });

    const { enJuego, proximos, jugados, cancelados } = classifyAndSortAgendaMatches(
      [liveBooking, upcomingBooking, cancelledBooking],
      schedule,
      nowMs
    );

    const htmlDefault = renderToStaticMarkup(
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

    assert.ok(htmlDefault.includes('En juego (1)'));
    assert.ok(htmlDefault.includes('Próximos (1)'));
    assert.ok(htmlDefault.includes('Jugados (0)'));
    assert.ok(htmlDefault.includes('Cancelados (1)'));

    assert.ok(htmlDefault.includes('Ana Live'));
    assert.ok(htmlDefault.includes('Carlos Proximo'));
    assert.ok(htmlDefault.includes('Cancha 2'));
    assert.ok(htmlDefault.includes('No hay partidos disputados registrados.'));

    // Por defecto "cancelados" arranca colapsado: no debe renderizar sus tarjetas ni estado vacío interno
    assert.ok(!htmlDefault.includes('Pedro Cancelado'));

    // Cuando se expande explícitamente (controlado), debe renderizar la tarjeta cancelada
    const htmlExpandedCancelled = renderToStaticMarkup(
      React.createElement(AgendaListSection, {
        enJuego,
        proximos,
        jugados,
        cancelados,
        collapsedSections: { cancelados: false },
        courtsCount: 2,
        getMatchHostDisplayName: (m) => m.host_name || 'Cliente',
        onMatchClick: () => {},
      })
    );
    assert.ok(htmlExpandedCancelled.includes('Pedro Cancelado'));
    assert.ok(htmlExpandedCancelled.includes('Cancelado'));
  });

  it('AgendaMatchStatusBadge, AgendaListEmptyState y MatchListCard renderizan los estados y etiquetas esperados', () => {
    const emptyHtml = renderToStaticMarkup(
      React.createElement(AgendaListEmptyState, {
        message: 'Sin turnos para mostrar.',
      })
    );
    assert.ok(emptyHtml.includes('Sin turnos para mostrar.'));

    const badgeLive = renderToStaticMarkup(
      React.createElement(AgendaMatchStatusBadge, { category: 'en_juego' })
    );
    const badgeNext = renderToStaticMarkup(
      React.createElement(AgendaMatchStatusBadge, { category: 'proximos' })
    );
    const badgePlayed = renderToStaticMarkup(
      React.createElement(AgendaMatchStatusBadge, { category: 'jugados' })
    );
    const badgeCancelled = renderToStaticMarkup(
      React.createElement(AgendaMatchStatusBadge, { category: 'cancelados' })
    );

    assert.ok(badgeLive.includes('En juego'));
    assert.ok(badgeNext.includes('Próximo'));
    assert.ok(badgePlayed.includes('Jugado'));
    assert.ok(badgeCancelled.includes('Cancelado'));

    const cardHtml = renderToStaticMarkup(
      React.createElement(MatchListCard, {
        match: makeBooking({
          host_name: 'Lucia Fernandez',
          price_total: 28000,
          deposit: 0,
        }),
        category: 'proximos',
        courtsCount: 1,
        onClick: () => {},
      })
    );
    assert.ok(cardHtml.includes('Lucia Fernandez'));
    assert.ok(cardHtml.includes('Próximo'));
    assert.ok(cardHtml.includes('Seña: $0'));
  });
});
