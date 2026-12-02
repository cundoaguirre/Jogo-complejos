import test from 'node:test';
import assert from 'node:assert/strict';
import {
  classifyAndSortAgendaMatches,
  getActiveMatchesForOperationalDate,
  resolveAgendaGridTimeline,
  resolveBookingGridOperationalDate,
  resolveGridEmptyCellPrefill,
} from '../../src/modules/agenda/domain/agendaTemporalHelpers';
import { normalizeComplexSchedule, zonedDateTimeToUtcMs } from '../../src/shared/temporal';
import type { Match } from '../../src/types';

// 2026-12-01 es martes, 2026-12-02 es miércoles
const TUESDAY = '2026-12-01';
const WEDNESDAY = '2026-12-02';

function makeMatch(overrides: Partial<Match> & Record<string, any>): Match {
  return {
    id: overrides.id || 'm_default',
    court_id: overrides.court_id || 'c1',
    courtId: overrides.courtId || overrides.court_id || 'c1',
    court_name: overrides.court_name || 'Cancha 1',
    host_id: overrides.host_id || 'u1',
    host_name: overrides.host_name || 'Cliente',
    host_phone: overrides.host_phone || '1155550000',
    date: overrides.date || TUESDAY,
    startTime: overrides.startTime || '18:00',
    endTime: overrides.endTime || '19:00',
    start_time: overrides.start_time || `${overrides.date || TUESDAY}T${overrides.startTime || '18:00'}:00`,
    end_time: overrides.end_time || `${overrides.date || TUESDAY}T${overrides.endTime || '19:00'}:00`,
    durationMinutes: overrides.durationMinutes ?? 60,
    is_open: false,
    max_players: 4,
    price_total: 40000,
    price: 40000,
    status: overrides.status || 'confirmado',
    payment_status: 'pending',
    amount_paid: 0,
    player_count: 4,
    players: [],
    ...overrides,
  };
}

test('agendaTemporalHelpers - timeline, overnight grid, prefill, historical and list view', async (t) => {
  await t.test('1. Jornada normal 14:00-00:00 no agrega fila 01:00 (Opción B eliminada)', () => {
    const schedule = normalizeComplexSchedule({
      hours: [{ day: 'Martes', open: true, start: '14:00', end: '00:00' }],
    });
    const nowConv = zonedDateTimeToUtcMs(TUESDAY, '19:30', schedule.timeZone);
    const timeline = resolveAgendaGridTimeline({
      schedule,
      selectedDateStr: TUESDAY,
      dayActiveMatches: [],
      nowMs: nowConv.utcMs!,
      slotHeight: 72,
    });

    assert.equal(timeline.isOpenDay, true);
    assert.equal(timeline.isHistoricalClosedDay, false);
    assert.deepEqual(
      timeline.hourRows.map((r) => r.label),
      ['14:00', '15:00', '16:00', '17:00', '18:00', '19:00', '20:00', '21:00', '22:00', '23:00']
    );
    assert.equal(timeline.closingLabel, '00:00');
    assert.equal(timeline.currentTimeLabel, '19:30');
    assert.ok(timeline.currentTimePos !== null && Math.abs(timeline.currentTimePos - 5.5 * 72) < 0.01);
  });

  await t.test('2. Turno nocturno 18:00-02:00: grilla continua, línea roja a las 00:30 y reservas D+1', () => {
    const schedule = normalizeComplexSchedule({
      hours: [
        { day: 'Martes', open: true, start: '18:00', end: '02:00', crossesMidnight: true },
        { day: 'Miércoles', open: true, start: '18:00', end: '02:00', crossesMidnight: true },
      ],
    });

    const crossMatch = makeMatch({
      id: 'm_cross',
      date: TUESDAY,
      startTime: '23:30',
      endTime: '00:30',
      durationMinutes: 60,
    });

    // Reserva guardada con fecha calendario del miércoles 00:30-01:30 pertenece al martes operativo
    const postMidnightStart = zonedDateTimeToUtcMs(WEDNESDAY, '00:30', schedule.timeZone).utcMs!;
    const postMidnightMatch = makeMatch({
      id: 'm_post',
      date: WEDNESDAY,
      startTime: '00:30',
      endTime: '01:30',
      startAtMs: postMidnightStart,
      endAtMs: postMidnightStart + 60 * 60_000,
      durationMinutes: 60,
    });

    // Reserva del miércoles a la noche (19:00-20:00) NO pertenece al martes operativo
    const wedNightMatch = makeMatch({
      id: 'm_wed_night',
      date: WEDNESDAY,
      startTime: '19:00',
      endTime: '20:00',
      durationMinutes: 60,
    });

    const tuesdayActive = getActiveMatchesForOperationalDate(
      [crossMatch, postMidnightMatch, wedNightMatch],
      TUESDAY,
      schedule
    );
    assert.deepEqual(
      tuesdayActive.map((item) => item.match.id),
      ['m_cross', 'm_post']
    );

    const wednesdayActive = getActiveMatchesForOperationalDate(
      [crossMatch, postMidnightMatch, wedNightMatch],
      WEDNESDAY,
      schedule
    );
    assert.deepEqual(
      wednesdayActive.map((item) => item.match.id),
      ['m_wed_night']
    );

    // Hora actual = miércoles 00:30 -> debe mostrar línea roja dentro de la grilla del martes operativo
    const timeline = resolveAgendaGridTimeline({
      schedule,
      selectedDateStr: TUESDAY,
      dayActiveMatches: tuesdayActive,
      nowMs: postMidnightStart,
      slotHeight: 72,
    });

    assert.deepEqual(
      timeline.hourRows.map((r) => r.label),
      ['18:00', '19:00', '20:00', '21:00', '22:00', '23:00', '00:00', '01:00']
    );
    assert.equal(timeline.closingLabel, '02:00');
    assert.equal(timeline.currentTimeLabel, '00:30');
    assert.ok(timeline.currentTimePos !== null && Math.abs(timeline.currentTimePos - 6.5 * 72) < 0.01);
  });

  await t.test('3. Reservas históricas fuera de horario actual y en día hoy cerrado siguen visibles sin habilitar filas inválidas', () => {
    // Escenario A: horario actual 18:00-22:00, existe reserva histórica a las 15:00
    const narrowedSchedule = normalizeComplexSchedule({
      hours: [
        { day: 'Martes', open: true, start: '18:00', end: '22:00' },
        { day: 'Miércoles', open: false, start: '14:00', end: '00:00' },
      ],
    });
    const historicalEarlyMatch = makeMatch({
      id: 'm_hist_early',
      date: TUESDAY,
      startTime: '15:00',
      endTime: '16:30',
      durationMinutes: 90,
    });

    const tuesdayActive = getActiveMatchesForOperationalDate(
      [historicalEarlyMatch],
      TUESDAY,
      narrowedSchedule
    );
    assert.equal(tuesdayActive.length, 1);

    const timelineA = resolveAgendaGridTimeline({
      schedule: narrowedSchedule,
      selectedDateStr: TUESDAY,
      dayActiveMatches: tuesdayActive,
      nowMs: zonedDateTimeToUtcMs(TUESDAY, '19:00', narrowedSchedule.timeZone).utcMs!,
      slotHeight: 72,
    });

    assert.equal(timelineA.hourRows[0].label, '15:00');
    assert.equal(timelineA.hourRows[0].isBookable, false);
    assert.equal(timelineA.hourRows.find((r) => r.label === '18:00')?.isBookable, true);

    // Escenario B: Miércoles ahora cerrado, pero tiene una reserva histórica
    const historicalClosedDayMatch = makeMatch({
      id: 'm_hist_closed',
      date: WEDNESDAY,
      startTime: '19:00',
      endTime: '20:00',
      durationMinutes: 60,
    });
    assert.equal(
      resolveBookingGridOperationalDate(historicalClosedDayMatch, narrowedSchedule),
      WEDNESDAY
    );

    const wedActive = getActiveMatchesForOperationalDate(
      [historicalClosedDayMatch],
      WEDNESDAY,
      narrowedSchedule
    );
    assert.equal(wedActive.length, 1);

    const timelineB = resolveAgendaGridTimeline({
      schedule: narrowedSchedule,
      selectedDateStr: WEDNESDAY,
      dayActiveMatches: wedActive,
      nowMs: zonedDateTimeToUtcMs(WEDNESDAY, '19:30', narrowedSchedule.timeZone).utcMs!,
      slotHeight: 72,
    });
    assert.equal(timelineB.isOpenDay, false);
    assert.equal(timelineB.isHistoricalClosedDay, true);
    assert.deepEqual(
      timelineB.hourRows.map((r) => ({ label: r.label, isBookable: r.isBookable })),
      [{ label: '19:00', isBookable: false }]
    );
  });

  await t.test('4. Prefill al tocar celda vacía adapta duración al cierre/colisión y bloquea filas históricas no reservables', () => {
    const schedule = normalizeComplexSchedule({
      hours: [{ day: 'Martes', open: true, start: '18:00', end: '02:00', crossesMidnight: true }],
    });
    const courts = [
      { id: 'c1', name: 'Padel 1', defaultDuration: 90 },
      { id: 'c2', name: 'Futbol 5', defaultDuration: 60 },
    ];
    // Cancha 1 ocupada 01:00-01:30 -> en fila 01:00 solo queda libre 01:30-02:00 (30 min antes del cierre)
    const busyMatch = makeMatch({
      id: 'm_busy_0100',
      court_id: 'c1',
      courtId: 'c1',
      date: TUESDAY,
      startTime: '01:00',
      endTime: '01:30',
      durationMinutes: 30,
    });
    const active = getActiveMatchesForOperationalDate([busyMatch], TUESDAY, schedule);
    const timeline = resolveAgendaGridTimeline({
      schedule,
      selectedDateStr: TUESDAY,
      dayActiveMatches: active,
      nowMs: zonedDateTimeToUtcMs(TUESDAY, '18:00', schedule.timeZone).utcMs!,
      slotHeight: 72,
    });

    const row0100 = timeline.hourRows.find((r) => r.label === '01:00')!;
    const prefill = resolveGridEmptyCellPrefill({
      court: courts[0],
      courts,
      rowStartMs: row0100.slotStartMs,
      opWindow: timeline.opWindow,
      schedule,
      dayActiveMatches: active,
    });

    assert.ok(prefill !== null);
    assert.equal(prefill.date, TUESDAY);
    assert.equal(prefill.startTime, '01:30');
    assert.equal(prefill.durationMinutes, 30);
    assert.equal(prefill.endTime, '02:00');

    // Tocar fila fuera de horario actual retorna null
    const closedRowStartMs = zonedDateTimeToUtcMs(TUESDAY, '15:00', schedule.timeZone).utcMs!;
    assert.equal(
      resolveGridEmptyCellPrefill({
        court: courts[0],
        courts,
        rowStartMs: closedRowStartMs,
        opWindow: timeline.opWindow,
        schedule,
        dayActiveMatches: active,
      }),
      null
    );
  });

  await t.test('5. Vista Lista clasifica y ordena correctamente cruces de medianoche y turnos post-medianoche', () => {
    const schedule = normalizeComplexSchedule({
      timeZone: 'America/Argentina/Buenos_Aires',
      hours: [{ day: 'Martes', open: true, start: '18:00', end: '02:00', crossesMidnight: true }],
    });

    // Ahora = miércoles 2026-12-02 00:15
    const nowMs = zonedDateTimeToUtcMs(WEDNESDAY, '00:15', schedule.timeZone).utcMs!;

    const playedMatch = makeMatch({
      id: 'm_played',
      date: TUESDAY,
      startTime: '21:00',
      endTime: '22:00',
      durationMinutes: 60,
    });
    const inProgressCrossMidnight = makeMatch({
      id: 'm_live',
      date: TUESDAY,
      startTime: '23:30',
      endTime: '00:30',
      durationMinutes: 60,
    });
    const upcomingPostMidnight = makeMatch({
      id: 'm_next',
      date: TUESDAY,
      startTime: '00:30',
      endTime: '01:30',
      durationMinutes: 60,
    });
    const cancelledMatch = makeMatch({
      id: 'm_cancelled',
      date: TUESDAY,
      startTime: '22:00',
      endTime: '23:00',
      status: 'cancelado',
    });

    const classified = classifyAndSortAgendaMatches(
      [upcomingPostMidnight, cancelledMatch, playedMatch, inProgressCrossMidnight],
      schedule,
      nowMs
    );

    assert.deepEqual(
      classified.enJuego.map((i) => i.match.id),
      ['m_live']
    );
    assert.deepEqual(
      classified.proximos.map((i) => i.match.id),
      ['m_next']
    );
    assert.deepEqual(
      classified.jugados.map((i) => i.match.id),
      ['m_played']
    );
    assert.deepEqual(
      classified.cancelados.map((i) => i.match.id),
      ['m_cancelled']
    );
  });
});
