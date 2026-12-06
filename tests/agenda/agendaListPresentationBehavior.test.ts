import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  AgendaListSection,
  classifyAndSortAgendaMatches,
  formatListCardCalendarDateLabel,
  formatListCardDateTime,
  MatchListCard,
  resolveMatchListCardDisplay,
} from '../../src/modules/agenda/index';
import {
  clearNavigationStateForTests,
  DEFAULT_AGENDA_COLLAPSED_SECTIONS,
  getAgendaNavState,
  hasSavedAgendaNavState,
  setAgendaNavState,
} from '../../src/shared/data/navigationState';
import { normalizeComplexSchedule } from '../../src/shared/temporal';
import type { Match } from '../../src/types';

function makeBooking(overrides: Partial<Match> = {}): Match {
  return {
    id: 'b_pres_1',
    courtId: 'c1',
    courtName: 'Cancha 1',
    date: '2026-05-12',
    startTime: '21:00',
    durationMinutes: 60,
    host_name: 'Jugador Prueba',
    price_total: 40000,
    deposit: 10000,
    status: 'confirmed',
    ...overrides,
  } as Match;
}

describe('Agenda Vista Lista — Corrección integral de presentación y comportamiento', () => {
  it('1. Estado inicial cerrado, apertura/cierre independiente y persistencia en memoria de sesión (sin storage persistente)', () => {
    clearNavigationStateForTests();
    const complexId = 'complex_list_session_1';

    // Estado inicial de sesión: todas las secciones cerradas
    const initialNav = getAgendaNavState(complexId);
    assert.deepEqual(initialNav.collapsedSections, {
      en_juego: true,
      proximos: true,
      jugados: true,
      cancelados: true,
    });
    assert.deepEqual(DEFAULT_AGENDA_COLLAPSED_SECTIONS, {
      en_juego: true,
      proximos: true,
      jugados: true,
      cancelados: true,
    });

    // Render inicial sin prop controlada: 4 secciones cerradas
    const initialMarkup = renderToStaticMarkup(
      React.createElement(AgendaListSection, {
        enJuego: [],
        proximos: [],
        jugados: [],
        cancelados: [],
        courtsCount: 2,
        getMatchHostDisplayName: () => 'Cliente',
        onMatchClick: () => {},
      })
    );
    assert.equal((initialMarkup.match(/aria-expanded="false"/g) ?? []).length, 4);
    assert.equal((initialMarkup.match(/aria-expanded="true"/g) ?? []).length, 0);

    // Abrir múltiples secciones de forma independiente (no acordeón exclusivo)
    setAgendaNavState(complexId, {
      viewMode: 'list',
      collapsedSections: {
        ...initialNav.collapsedSections,
        en_juego: false,
      },
    });
    const afterFirstOpen = getAgendaNavState(complexId);
    assert.equal(afterFirstOpen.collapsedSections.en_juego, false);
    assert.equal(afterFirstOpen.collapsedSections.proximos, true);

    setAgendaNavState(complexId, {
      collapsedSections: {
        ...afterFirstOpen.collapsedSections,
        cancelados: false,
      },
    });

    // Al volver de otro módulo en la misma sesión, se conserva exactamente el estado abierto/cerrado
    assert.equal(hasSavedAgendaNavState(complexId), true);
    const afterModuleNavigation = getAgendaNavState(complexId);
    assert.equal(afterModuleNavigation.viewMode, 'list');
    assert.deepEqual(afterModuleNavigation.collapsedSections, {
      en_juego: false,
      proximos: true,
      jugados: true,
      cancelados: false,
    });

    // Reinicio de sesión (logout / nueva apertura): vuelve a comenzar con todas cerradas
    clearNavigationStateForTests();
    assert.equal(hasSavedAgendaNavState(complexId), false);
    assert.deepEqual(getAgendaNavState(complexId).collapsedSections, {
      en_juego: true,
      proximos: true,
      jugados: true,
      cancelados: true,
    });
  });

  it('2 y 3. Espaciado vertical simétrico, divisor sutil 1px entre tarjetas y sangría horizontal uniforme', () => {
    const schedule = normalizeComplexSchedule({
      timeZone: 'America/Argentina/Buenos_Aires',
      openingTime: '10:00',
      closingTime: '23:00',
    });
    const nowMs = new Date('2026-05-12T15:00:00-03:00').getTime();

    const p1 = makeBooking({ id: 'p1', startTime: '18:00', host_name: 'Primero' });
    const p2 = makeBooking({ id: 'p2', startTime: '19:30', host_name: 'Segundo' });
    const p3 = makeBooking({ id: 'p3', startTime: '21:00', host_name: 'Tercero' });
    const c1 = makeBooking({ id: 'c1', startTime: '16:00', status: 'cancelado', host_name: 'Cancel 1' });
    const c2 = makeBooking({ id: 'c2', startTime: '17:00', status: 'cancelado', host_name: 'Cancel 2' });

    const { proximos, cancelados } = classifyAndSortAgendaMatches(
      [p1, p2, p3, c1, c2],
      schedule,
      nowMs
    );

    const html = renderToStaticMarkup(
      React.createElement(AgendaListSection, {
        enJuego: [],
        proximos,
        jugados: [],
        cancelados,
        collapsedSections: {
          en_juego: true,
          proximos: false,
          jugados: true,
          cancelados: false,
        },
        courtsCount: 2,
        getMatchHostDisplayName: (m) => m.host_name || 'Cliente',
        onMatchClick: () => {},
        timeZone: schedule.timeZone,
        nowMs,
      })
    );

    // 3 cards en Próximos -> 2 divisores; 2 cards en Cancelados -> 1 divisor; Total = 3 divisores (ninguno después del último)
    const dividers = html.match(/h-px mx-7 bg-black\/\[0\.06\]/g) ?? [];
    assert.equal(dividers.length, 3);

    // Encabezados conservan px-4 y tarjetas aplican px-7 py-3 (sangría equilibrada izq/der y simetría vertical)
    assert.equal((html.match(/px-4 py-3\.5/g) ?? []).length, 4);
    assert.equal((html.match(/px-7 py-3/g) ?? []).length, 5);

    // Sin bordes exteriores ni sombras añadidas
    assert.ok(!html.includes('shadow-sm'));
    assert.ok(!html.includes('shadow-md'));
    assert.ok(!html.includes('border-slate-'));
  });

  it('4. Fechas relativas por fecha calendario (Ayer, Hoy, Mañana) y fecha concreta existente para el resto (incl. pasado mañana)', () => {
    const tz = 'America/Argentina/Buenos_Aires';
    // 2026-05-12 22:30 -03:00 (en UTC ya es 2026-05-13 01:30Z)
    const nowLateEveningArtMs = new Date('2026-05-12T22:30:00-03:00').getTime();

    assert.equal(formatListCardCalendarDateLabel('2026-05-11', tz, nowLateEveningArtMs), 'Ayer');
    assert.equal(formatListCardCalendarDateLabel('2026-05-12', tz, nowLateEveningArtMs), 'Hoy');
    assert.equal(formatListCardCalendarDateLabel('2026-05-13', tz, nowLateEveningArtMs), 'Mañana');
    // Pasado mañana (D+2) DEBE mostrar fecha concreta existente en Jogo, jamás "Pasado mañana"
    const dayAfterTomorrow = formatListCardCalendarDateLabel('2026-05-14', tz, nowLateEveningArtMs);
    assert.equal(dayAfterTomorrow, '14 de may');
    assert.ok(!dayAfterTomorrow.toLowerCase().includes('pasado'));
    // Anteayer (D-2) también fecha concreta
    assert.equal(formatListCardCalendarDateLabel('2026-05-10', tz, nowLateEveningArtMs), '10 de may');
    // Otro mes (septiembre / diciembre conservan formato short de Jogo)
    assert.equal(formatListCardCalendarDateLabel('2026-09-04', tz, nowLateEveningArtMs), '4 de sept');
    assert.equal(formatListCardCalendarDateLabel('2026-12-08', tz, nowLateEveningArtMs), '8 de dic');

    // Cambio de día estricto por fecha calendario, NO por diferencia de 24h:
    // A las 23:55 del 2026-05-12, un turno el 2026-05-13 a las 00:30 (en 35 min) es "Mañana"
    const now2355Ms = new Date('2026-05-12T23:55:00-03:00').getTime();
    assert.equal(
      formatListCardDateTime('2026-05-13', '00:30', {
        endTimeStr: '01:30',
        timeZone: tz,
        nowMs: now2355Ms,
      }),
      'Mañana, 00:30 a 01:30'
    );

    // 10 minutos después (00:05 del 2026-05-13), ese turno pasó a ser "Hoy" y el de las 23:30 del 2026-05-12 pasó a "Ayer"
    const now0005NextDayMs = new Date('2026-05-13T00:05:00-03:00').getTime();
    assert.equal(
      formatListCardDateTime('2026-05-13', '00:30', {
        endTimeStr: '01:30',
        timeZone: tz,
        nowMs: now0005NextDayMs,
      }),
      'Hoy, 00:30 a 01:30'
    );
    assert.equal(
      formatListCardDateTime('2026-05-12', '23:30', {
        endTimeStr: '01:00',
        timeZone: tz,
        nowMs: now0005NextDayMs,
      }),
      'Ayer, 23:30 a 01:00'
    );

    // Cruce de fin de año en calendario
    const dec31Ms = new Date('2026-12-31T21:00:00-03:00').getTime();
    assert.equal(formatListCardCalendarDateLabel('2027-01-01', tz, dec31Ms), 'Mañana');
    assert.equal(formatListCardCalendarDateLabel('2027-01-02', tz, dec31Ms), '2 de ene');
  });

  it('5. Horario inicio y fin desde fuente canónica (30/60/90 min, timestamps, cruce de medianoche, sin "hs" ni falsas 2 horas)', () => {
    const schedule = normalizeComplexSchedule({
      timeZone: 'America/Argentina/Buenos_Aires',
      openingTime: '09:00',
      closingTime: '02:00',
    });
    const nowMs = new Date('2026-05-12T12:00:00-03:00').getTime();

    // 30 minutos
    const d30 = resolveMatchListCardDisplay({
      match: makeBooking({
        date: '2026-12-08',
        startTime: '18:00',
        endTime: '18:30',
        durationMinutes: 30,
      }),
      courtsCount: 2,
      timeZone: schedule.timeZone,
      nowMs,
    });
    assert.equal(d30.formattedDateTime, '8 de dic, 18:00 a 18:30');
    assert.ok(!d30.formattedDateTime.includes('hs'));

    // 60 minutos (Hoy)
    const d60 = resolveMatchListCardDisplay({
      match: makeBooking({
        date: '2026-05-12',
        startTime: '21:00',
        durationMinutes: 60,
      }),
      courtsCount: 2,
      timeZone: schedule.timeZone,
      nowMs,
    });
    assert.equal(d60.formattedDateTime, 'Hoy, 21:00 a 22:00');

    // 90 minutos (Mañana) por startAtMs/endAtMs canónicos
    const startMs = new Date('2026-05-13T09:30:00-03:00').getTime();
    const endMs = startMs + 90 * 60_000;
    const d90 = resolveMatchListCardDisplay({
      match: makeBooking({
        startAtMs: startMs,
        endAtMs: endMs,
        durationMinutes: 90,
      }),
      courtsCount: 2,
      timeZone: schedule.timeZone,
      nowMs,
    });
    assert.equal(d90.formattedDateTime, 'Mañana, 09:30 a 11:00');

    // Cruce de medianoche 23:30 a 01:00 (90 min)
    const crossMidnight = makeBooking({
      date: '2026-05-12',
      startTime: '23:30',
      endTime: '01:00',
      durationMinutes: 90,
    });
    const classified = classifyAndSortAgendaMatches([crossMidnight], schedule, nowMs);
    const crossHtml = renderToStaticMarkup(
      React.createElement(MatchListCard, {
        match: classified.proximos[0].match,
        resolvedTemporal: classified.proximos[0].temporal,
        category: 'proximos',
        courtsCount: 2,
        timeZone: schedule.timeZone,
        nowMs,
        onClick: () => {},
      })
    );
    assert.ok(crossHtml.includes('Hoy, 23:30 a 01:00'));
    assert.ok(!crossHtml.includes('hs'));
    assert.ok(!crossHtml.includes('01:30'));
  });
});
