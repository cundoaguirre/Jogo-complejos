import test from 'node:test';
import assert from 'node:assert/strict';
import {
  classifyBookingTemporalState,
  normalizeComplexSchedule,
  resolveBookingTemporal,
  resolveOperationalWindow,
  validateComplexSchedule,
  zonedDateTimeToUtcMs,
} from '../../src/shared/temporal';
import {
  getAvailableBookingHours,
  getAvailableDurationsForSlot,
  getVenueHalfHourSlots,
  getVenueScheduleWindow,
  isCourtOccupiedAtBookingTime,
  resolveBookingTemporalForAgenda,
} from '../../src/modules/agenda/domain/bookingAvailability';
import {
  classifyAndSortAgendaMatches,
  getActiveMatchesForOperationalDate,
  resolveAgendaGridTimeline,
  resolveBookingGridOperationalDate,
  resolveGridEmptyCellPrefill,
} from '../../src/modules/agenda/domain/agendaTemporalHelpers';
import { getTodayLocalYMD, getWeekDaysArray } from '../../src/modules/agenda/formatters/agendaDisplayFormatters';
import {
  canSwitchToCourtAtSlot,
  resolveModalInitialTemporalState,
} from '../../src/modules/agenda/hooks/useCreateMatchModal';
import {
  buildBookingLockDocId,
  buildBookingLockEntry,
  buildLockDescriptors,
  normalizeLockEntryTemporal,
  planBookingLockMutations,
  resolveBookingForPersistence,
  resolveBookingMatchTemporalFields,
  resolveLockCalendarDatesForBooking,
  resolveUpdateBookingTemporalPlan,
} from '../../src/lib/bookingLockProtocol';
import { calculateUserLifecycleMetrics, isBookingPlayed } from '../../src/lib/userMetrics';
import { selectPlayedBookingIdsToSync } from '../../src/lib/weeklyBilling';
import type { Match } from '../../src/types';

function makeMatch(overrides: Partial<Match> & Record<string, any>): Match {
  const date = overrides.date || '2026-05-09';
  const startTime = overrides.startTime || '18:00';
  const endTime = overrides.endTime || '19:00';
  return {
    id: overrides.id || 'm_1',
    court_id: overrides.court_id || overrides.courtId || 'c1',
    courtId: overrides.courtId || overrides.court_id || 'c1',
    court_name: overrides.court_name || 'Cancha 1',
    host_id: overrides.host_id || 'u1',
    host_name: overrides.host_name || 'Cliente',
    host_phone: overrides.host_phone || '1155550000',
    date,
    startTime,
    endTime,
    start_time: overrides.start_time || `${date}T${startTime}:00`,
    end_time: overrides.end_time || `${date}T${endTime}:00`,
    durationMinutes: overrides.durationMinutes ?? 60,
    is_open: false,
    max_players: 4,
    price_total: 20000,
    price: 20000,
    status: overrides.status || 'confirmado',
    payment_status: 'pending',
    amount_paid: 0,
    player_count: 4,
    players: [],
    ...overrides,
  };
}

test('Agenda Temporal — Paso 2A: Duraciones, :30, cambio de cancha y prefill/modal asíncrono', async (t) => {
  await t.test('A1. Apertura/cierre en medias horas (11:30–23:30) coherente en disponibilidad, grilla, modal y persistencia', () => {
    const venue = {
      timeZone: 'America/Argentina/Buenos_Aires',
      hours: [{ day: 'Sábado', open: true, start: '11:30', end: '23:30' }],
    };
    const schedule = normalizeComplexSchedule(venue);
    const sat = '2026-05-09';

    const win = getVenueScheduleWindow(schedule, sat);
    assert.equal(win.isOpen, true);
    assert.equal(win.slots[0], '11:30');
    assert.equal(win.slots[win.slots.length - 1], '23:00');
    assert.equal(win.slots.includes('23:30'), false);

    // 22:30 admite 30 y 60 (termina 23:30 exacto), rechaza 90 (termina 00:00 > 23:30)
    const durs2230 = getAvailableDurationsForSlot({
      date: sat,
      time: '22:30',
      courtId: 'c1',
      existingBookings: [],
      courts: [{ id: 'c1', name: 'C1', defaultDuration: 90 }],
      venue: schedule,
    });
    assert.deepEqual(durs2230, [
      { duration: 30, available: true },
      { duration: 60, available: true },
      { duration: 90, available: false, reason: 'EXCEEDS_CLOSING_TIME' },
    ]);

    // Prefill del modal en slot 22:30 con default 90m adapta automáticamente a 60m
    const modalInit = resolveModalInitialTemporalState({
      initialData: {
        courtId: 'c1',
        date: sat,
        startTime: '22:30',
        isPrefilledFromSlot: true,
      },
      courts: [{ id: 'c1', name: 'Padel 1', defaultDuration: 90, price: 20000 }],
      existingBookings: [],
      venueProfile: venue,
    });
    assert.equal(modalInit.initialTime, '22:30');
    assert.equal(modalInit.initialDuration, 60);

    // Grilla envuelve por hora entera (11:00..00:00) para alojar visualmente turnos :30;
    // al tocar la fila 11:00 el prefill elige 11:30 y en 23:00 elige 23:00 (30 min hasta 23:30)
    const timeline = resolveAgendaGridTimeline({
      schedule,
      selectedDateStr: sat,
      dayActiveMatches: [],
      nowMs: zonedDateTimeToUtcMs(sat, '15:00', schedule.timeZone).utcMs!,
      slotHeight: 72,
    });
    assert.equal(timeline.closingLabel, '00:00');
    assert.equal(timeline.hourRows[0].label, '11:00');
    assert.equal(timeline.hourRows[timeline.hourRows.length - 1].label, '23:00');

    const prefill11 = resolveGridEmptyCellPrefill({
      court: { id: 'c1', name: 'Padel 1', defaultDuration: 90 },
      courts: [{ id: 'c1', name: 'Padel 1', defaultDuration: 90 }],
      rowStartMs: timeline.hourRows[0].slotStartMs,
      opWindow: timeline.opWindow,
      schedule,
      dayActiveMatches: [],
    });
    assert.equal(prefill11?.startTime, '11:30');
    assert.equal(prefill11?.durationMinutes, 90);

    const prefill23 = resolveGridEmptyCellPrefill({
      court: { id: 'c1', name: 'Padel 1', defaultDuration: 90 },
      courts: [{ id: 'c1', name: 'Padel 1', defaultDuration: 90 }],
      rowStartMs: timeline.hourRows[timeline.hourRows.length - 1].slotStartMs,
      opWindow: timeline.opWindow,
      schedule,
      dayActiveMatches: [],
    });
    assert.equal(prefill23?.startTime, '23:00');
    assert.equal(prefill23?.durationMinutes, 30);
    assert.equal(prefill23?.endTime, '23:30');

    // Persistencia acepta 11:30 (90m -> 13:00) y 22:30 (60m -> 23:30), rechaza 11:00 y 22:30 (90m)
    assert.equal(
      resolveBookingForPersistence(
        { date: sat, startTime: '11:30', durationMinutes: 90 },
        schedule
      ).ok,
      true
    );
    assert.equal(
      resolveBookingForPersistence(
        { date: sat, startTime: '22:30', durationMinutes: 60 },
        schedule
      ).ok,
      true
    );
    assert.equal(
      resolveBookingForPersistence(
        { date: sat, startTime: '11:00', durationMinutes: 60 },
        schedule
      ).ok,
      false
    );
    assert.equal(
      resolveBookingForPersistence(
        { date: sat, startTime: '22:30', durationMinutes: 90 },
        schedule
      ).ok,
      false
    );
  });

  await t.test('A2. Cambio de cancha con restricción de duración permite cambiar si otra duración cabe en el horario', () => {
    const venue = {
      hours: [{ day: 'Sábado', open: true, start: '14:00', end: '00:00' }],
    };
    const courts = [
      { id: 'padel', name: 'Pádel 1', defaultDuration: 90 },
      { id: 'fut', name: 'Fútbol 5', defaultDuration: 60 },
      { id: 'tenis', name: 'Tenis', defaultDuration: 60 },
    ];
    const sat = '2026-05-09';
    const existingBookings = [
      // Fútbol tiene reserva 19:00-20:00 -> a las 18:00 NO entra 90m, pero SÍ entra 60m y 30m
      {
        id: 'b_fut_19',
        courtId: 'fut',
        date: sat,
        startTime: '19:00',
        endTime: '20:00',
        status: 'confirmado',
      },
      // Tenis tiene reserva 18:00-19:00 -> a las 18:00 NO entra ninguna duración (30/60/90)
      {
        id: 'b_tenis_18',
        courtId: 'tenis',
        date: sat,
        startTime: '18:00',
        endTime: '19:00',
        status: 'confirmado',
      },
    ];

    // Aunque Pádel tiene selectedDuration = 90, cambiar a Fútbol a las 18:00 debe estar HABILITADO
    assert.equal(
      canSwitchToCourtAtSlot({
        date: sat,
        time: '18:00',
        courtId: 'fut',
        existingBookings,
        courts,
        venue,
      }),
      true
    );
    // Mientras que cambiar a Tenis a las 18:00 debe estar DESHABILITADO
    assert.equal(
      canSwitchToCourtAtSlot({
        date: sat,
        time: '18:00',
        courtId: 'tenis',
        existingBookings,
        courts,
        venue,
      }),
      false
    );
  });

  await t.test('A3. Llegada asíncrona del perfil del complejo re-resuelve fecha/hora inicial según TZ y apertura real', () => {
    const courts = [{ id: 'c1', name: 'Cancha 1', defaultDuration: 60, price: 20000 }];

    // Al abrir antes de que llegue venueProfile (null): usa default AR_TZ y 14:00-00:00 -> '18:00'
    const initialWithoutVenue = resolveModalInitialTemporalState({
      courts,
      existingBookings: [],
      venueProfile: null,
    });
    assert.equal(initialWithoutVenue.initialTime, '18:00');
    assert.equal(initialWithoutVenue.scheduleSnapshot.timeZone, 'America/Argentina/Buenos_Aires');

    // Al llegar el complejo real (ej. Europe/Madrid con turno matutino 08:00-14:00), adapta a 08:00 y Madrid
    const madridVenue = {
      timeZone: 'Europe/Madrid',
      hours: [
        { day: 'Lunes', open: true, start: '08:00', end: '14:00' },
        { day: 'Martes', open: true, start: '08:00', end: '14:00' },
        { day: 'Miércoles', open: true, start: '08:00', end: '14:00' },
        { day: 'Jueves', open: true, start: '08:00', end: '14:00' },
        { day: 'Viernes', open: true, start: '08:00', end: '14:00' },
        { day: 'Sábado', open: true, start: '08:00', end: '14:00' },
        { day: 'Domingo', open: true, start: '08:00', end: '14:00' },
      ],
    };
    const resolvedWithVenue = resolveModalInitialTemporalState({
      courts,
      existingBookings: [],
      venueProfile: madridVenue,
    });
    assert.equal(resolvedWithVenue.scheduleSnapshot.timeZone, 'Europe/Madrid');
    assert.equal(resolvedWithVenue.initialDate, getTodayLocalYMD('Europe/Madrid'));
    assert.equal(resolvedWithVenue.initialTime, '08:00');
  });
});

test('Agenda Temporal — Paso 2B & 2C: Horarios iguales/inválidos y locks legacy post-medianoche', async (t) => {
  await t.test('B1. getVenueScheduleWindow sin dateYmd rechaza apertura == cierre (14:00-14:00 y 00:00-00:00)', () => {
    const equalDay = getVenueScheduleWindow({
      openTime: '14:00',
      closeTime: '14:00',
    });
    assert.equal(equalDay.isOpen, false);
    assert.deepEqual(equalDay.slots, []);

    // 00:00 a 00:00 es jornada 00:00->24:00 en fallback sin dateYmd? No, validateComplexSchedule lo rechaza;
    // pero en fallback legacy close='00:00' sin dateYmd se interpreta 1440 cuando open='14:00'.
    // Cuando open === '14:00' y close === '14:00', debe ser inválido/cerrado:
    const badSchedule = validateComplexSchedule({
      hours: [{ day: 'Martes', open: true, start: '14:00', end: '14:00' }],
    });
    assert.equal(badSchedule.valid, false);
    const badOp = resolveOperationalWindow(
      normalizeComplexSchedule({
        hours: [{ day: 'Martes', open: true, start: '14:00', end: '14:00' }],
      }),
      '2026-05-05'
    );
    assert.equal(badOp.isOpen, false);
    assert.equal(
      resolveBookingForPersistence(
        { date: '2026-05-05', startTime: '14:00', durationMinutes: 60 },
        normalizeComplexSchedule({
          hours: [{ day: 'Martes', open: true, start: '14:00', end: '14:00' }],
        })
      ).ok,
      false
    );
  });

  await t.test('C1. Lock legacy v1 post-medianoche (00:30 con date D) se normaliza a D+1 y colisiona con 00:00-01:00', () => {
    const schedule = normalizeComplexSchedule({
      timeZone: 'America/Argentina/Buenos_Aires',
      hours: [{ day: 'Sábado', open: true, start: '18:00', end: '02:00' }],
    });

    // Entry legacy v1 almacenado bajo fecha operativa D ('2026-05-09') pero turno de madrugada 00:30-01:30
    const legacyPostMidnightEntry = {
      bookingId: 'old_post_1',
      courtId: 'c1',
      date: '2026-05-09',
      startTime: '00:30',
      endTime: '01:30',
      startMin: 30,
      endMin: 90,
      status: 'confirmado',
    };

    const normalized = normalizeLockEntryTemporal(
      'old_post_1',
      legacyPostMidnightEntry,
      '2026-05-10',
      schedule
    );
    assert.equal(normalized.valid, true);
    assert.equal(normalized.operationalDate, '2026-05-09');
    assert.equal(normalized.startCalendarDate, '2026-05-10');
    assert.deepEqual(normalized.calendarDatesSpanned, ['2026-05-10']);
    const expectedStart = zonedDateTimeToUtcMs('2026-05-10', '00:30', schedule.timeZone).utcMs!;
    assert.equal(normalized.startAtMs, expectedStart);
  });
});

test('Agenda Temporal — Paso 2D: Zona horaria no-AR, rollover entre ZHs y DST Spring-Forward / Fall-Back', async (t) => {
  await t.test('D1. Rollover entre UTC / Buenos Aires (-03:00) y Madrid (+02:00) sobre el mismo instante', () => {
    // 2026-05-10T01:30:00Z = 22:30 del 2026-05-09 en Buenos Aires, y 03:30 del 2026-05-10 en Madrid
    const instantMs = Date.UTC(2026, 4, 10, 1, 30, 0);
    const arSchedule = normalizeComplexSchedule({
      timeZone: 'America/Argentina/Buenos_Aires',
      hours: [{ day: 'Sábado', open: true, start: '14:00', end: '00:00' }],
    });
    const madridSchedule = normalizeComplexSchedule({
      timeZone: 'Europe/Madrid',
      hours: [{ day: 'Domingo', open: true, start: '01:00', end: '23:00' }],
    });

    assert.equal(getTodayLocalYMD(arSchedule.timeZone, instantMs), '2026-05-09');
    assert.equal(getTodayLocalYMD(madridSchedule.timeZone, instantMs), '2026-05-10');

    const bookingDoc = {
      id: 'b_tz',
      startAtMs: instantMs,
      endAtMs: instantMs + 60 * 60_000,
    };

    const arMatchFields = resolveBookingMatchTemporalFields(bookingDoc, arSchedule);
    assert.equal(arMatchFields.dateStr, '2026-05-09');
    assert.equal(arMatchFields.startHour, '22:30');
    assert.equal(arMatchFields.endHour, '23:30');

    const madridMatchFields = resolveBookingMatchTemporalFields(bookingDoc, madridSchedule);
    assert.equal(madridMatchFields.dateStr, '2026-05-10');
    assert.equal(madridMatchFields.startHour, '03:30');
    assert.equal(madridMatchFields.endHour, '04:30');
  });

  await t.test('D2. DST Spring-Forward (Europe/Madrid 2026-03-29): salta 02:00/02:30 y mantiene paridad total', () => {
    // 2026-03-29 es domingo en Europe/Madrid: 01:59 +01:00 -> 03:00 +02:00 (02:00..02:59 no existe)
    const springDate = '2026-03-29';
    const venue = {
      timeZone: 'Europe/Madrid',
      hours: [{ day: 'Domingo', open: true, start: '01:00', end: '05:00' }],
    };
    const schedule = normalizeComplexSchedule(venue);
    const courts = [{ id: 'c1', name: 'Pista 1', defaultDuration: 60 }];

    const slots = getVenueHalfHourSlots(schedule, springDate);
    assert.deepEqual(slots, ['01:00', '01:30', '03:00', '03:30', '04:00', '04:30']);
    assert.equal(slots.includes('02:00'), false);
    assert.equal(slots.includes('02:30'), false);

    // Paridad exacta disponibilidad <-> persistencia para 30, 60 y 90 min durante el salto
    for (const dur of [30, 60, 90]) {
      const avail = new Set(
        getAvailableBookingHours({
          allHalfHourSlots: slots,
          durationMinutes: dur,
          date: springDate,
          courtId: 'c1',
          existingBookings: [],
          courts,
          venue: schedule,
        })
      );
      for (const slot of slots) {
        const persisted = resolveBookingForPersistence(
          { courtId: 'c1', date: springDate, startTime: slot, durationMinutes: dur },
          schedule
        );
        assert.equal(
          persisted.ok,
          avail.has(slot),
          `Desacople DST spring-forward en ${slot} (${dur}m)`
        );
      }
    }

    // Reserva 01:00 + 90 min reales = termina 03:30 hora local Madrid (NO 02:30!)
    const ninetyThroughDst = resolveBookingForPersistence(
      { courtId: 'c1', date: springDate, startTime: '01:00', durationMinutes: 90 },
      schedule
    );
    assert.equal(ninetyThroughDst.ok, true);
    if (ninetyThroughDst.ok) {
      assert.equal(ninetyThroughDst.persistedStartTime, '01:00');
      assert.equal(ninetyThroughDst.persistedEndTime, '03:30');
      assert.equal(
        ninetyThroughDst.temporal.endAtMs! - ninetyThroughDst.temporal.startAtMs!,
        90 * 60_000
      );
    }

    // Hora inexistente ingresada manualmente (02:00 o 02:30) es rechazada en persistencia
    assert.equal(
      resolveBookingForPersistence(
        { courtId: 'c1', date: springDate, startTime: '02:00', durationMinutes: 60 },
        schedule
      ).ok,
      false
    );
    assert.equal(
      resolveBookingForPersistence(
        { courtId: 'c1', date: springDate, startTime: '02:30', durationMinutes: 60 },
        schedule
      ).ok,
      false
    );

    // Grilla de Agenda no genera fila 02:00 durante el salto primaveral y posiciona sin NaN
    const timeline = resolveAgendaGridTimeline({
      schedule,
      selectedDateStr: springDate,
      dayActiveMatches: [],
      nowMs: zonedDateTimeToUtcMs(springDate, '03:15', 'Europe/Madrid').utcMs!,
      slotHeight: 72,
    });
    assert.deepEqual(
      timeline.hourRows.map((r) => r.label),
      ['01:00', '03:00', '04:00']
    );
    assert.ok(timeline.currentTimePos !== null && Number.isFinite(timeline.currentTimePos));
  });

  await t.test('D3. DST Fall-Back (Europe/Madrid 2026-10-25): continuidad de epoch y paridad ante hora repetida', () => {
    // 2026-10-25 es domingo en Europe/Madrid: 02:59 +02:00 vuelve a 02:00 +01:00
    const fallDate = '2026-10-25';
    const venue = {
      timeZone: 'Europe/Madrid',
      hours: [{ day: 'Domingo', open: true, start: '00:00', end: '05:00' }],
    };
    const schedule = normalizeComplexSchedule(venue);
    const courts = [{ id: 'c1', name: 'Pista 1', defaultDuration: 60 }];

    const slots = getVenueHalfHourSlots(schedule, fallDate);
    assert.equal(slots[0], '00:00');
    assert.equal(slots[slots.length - 1], '04:30');

    // Turno 01:30 (+02:00) + 90m reales = 02:00 (+01:00) -> duración real exacta 90 min (5_400_000 ms)
    const crossFallback = resolveBookingForPersistence(
      { courtId: 'c1', date: fallDate, startTime: '01:30', durationMinutes: 90 },
      schedule
    );
    assert.equal(crossFallback.ok, true);
    if (crossFallback.ok) {
      assert.equal(crossFallback.persistedStartTime, '01:30');
      assert.equal(crossFallback.persistedEndTime, '02:00');
      assert.equal(
        crossFallback.temporal.endAtMs! - crossFallback.temporal.startAtMs!,
        90 * 60_000
      );
      assert.equal(
        crossFallback.temporal.endAtMs! > crossFallback.temporal.startAtMs!,
        true
      );
    }

    // Paridad exacta entre getAvailableBookingHours y resolveBookingForPersistence
    for (const dur of [30, 60, 90]) {
      const avail = new Set(
        getAvailableBookingHours({
          allHalfHourSlots: slots,
          durationMinutes: dur,
          date: fallDate,
          courtId: 'c1',
          existingBookings: [],
          courts,
          venue: schedule,
        })
      );
      for (const slot of slots) {
        const persisted = resolveBookingForPersistence(
          { courtId: 'c1', date: fallDate, startTime: slot, durationMinutes: dur },
          schedule
        );
        assert.equal(
          persisted.ok,
          avail.has(slot),
          `Desacople DST fall-back en ${slot} (${dur}m)`
        );
      }
    }

    const timeline = resolveAgendaGridTimeline({
      schedule,
      selectedDateStr: fallDate,
      dayActiveMatches: [],
      nowMs: zonedDateTimeToUtcMs(fallDate, '01:30', 'Europe/Madrid').utcMs! + 45 * 60_000,
      slotHeight: 72,
    });
    assert.ok(timeline.hourRows.length >= 5);
    assert.ok(timeline.currentTimePos !== null && Number.isFinite(timeline.currentTimePos));
  });
});

test('Agenda Temporal — Paso 2E: Reservas históricas y coherencia Agenda <-> userMetrics.isBookingPlayed', async (t) => {
  await t.test('E1. Paridad 100% entre classifyBookingTemporalState (Agenda) e isBookingPlayed (CRM) en TZ no-AR, DST y post-medianoche', () => {
    const schedule = normalizeComplexSchedule({
      timeZone: 'Europe/Madrid',
      hours: [
        { day: 'Sábado', open: true, start: '18:00', end: '02:00' },
        { day: 'Domingo', open: true, start: '18:00', end: '00:00' },
      ],
    });

    const sat = '2026-05-09';
    const sun = '2026-05-10';
    // Turno post-medianoche legacy (guardado con date=D y startTime='00:30', duración 60m -> termina 2026-05-10 01:30 Madrid)
    const postMidnightLegacy = makeMatch({
      id: 'm_post_leg',
      date: sat,
      startTime: '00:30',
      endTime: '01:30',
      durationMinutes: 60,
      status: 'confirmado',
    });

    // Caso 1: Sábado 20:00 Madrid (ANTES de la medianoche del turno!)
    // Antes del fix de isBookingPlayed, al no ajustar la fecha operativa a D+1 comparaba contra 2026-05-09 01:30 y devolvía true 24h antes!
    const beforeMidnightMs = zonedDateTimeToUtcMs(sat, '20:00', 'Europe/Madrid').utcMs!;
    assert.equal(isBookingPlayed(postMidnightLegacy, new Date(beforeMidnightMs), schedule), false);

    // Caso 2: Domingo 01:00 Madrid (en_juego -> todavía NO jugado)
    const inProgressMs = zonedDateTimeToUtcMs(sun, '01:00', 'Europe/Madrid').utcMs!;
    assert.equal(isBookingPlayed(postMidnightLegacy, new Date(inProgressMs), schedule), false);

    // Caso 3: Domingo 01:30 exacto (nowMs === endAtMs -> SÍ jugado, paridad con classifyBookingTemporalState)
    const exactEndMs = zonedDateTimeToUtcMs(sun, '01:30', 'Europe/Madrid').utcMs!;
    assert.equal(isBookingPlayed(postMidnightLegacy, new Date(exactEndMs), schedule), true);

    // Verificar paridad directa con ScheduleView (classifyAndSortAgendaMatches) en todos los instantes
    const legacy90NoEnd = makeMatch({
      id: 'm_leg_90',
      date: sat,
      startTime: '22:00',
      endTime: undefined as any,
      end_time: undefined as any,
      durationMinutes: 90, // 22:00 -> 23:30 Madrid
      status: 'confirmado',
    });
    const cancelledOld = makeMatch({
      id: 'm_canc_old',
      date: '2026-05-01',
      startTime: '18:00',
      endTime: '19:00',
      status: 'cancelado',
    });
    const futureExplicitStatusPlayed = makeMatch({
      id: 'm_explicit_played',
      date: '2099-01-01',
      startTime: '18:00',
      endTime: '19:00',
      status: 'jugado',
    });

    const probeTimes = [
      beforeMidnightMs,
      zonedDateTimeToUtcMs(sat, '23:00', 'Europe/Madrid').utcMs!,
      zonedDateTimeToUtcMs(sat, '23:30', 'Europe/Madrid').utcMs!,
      inProgressMs,
      exactEndMs,
    ];

    for (const nowMs of probeTimes) {
      const classified = classifyAndSortAgendaMatches(
        [postMidnightLegacy, legacy90NoEnd, cancelledOld],
        schedule,
        nowMs
      );
      const playedIdsInAgenda = new Set(classified.jugados.map((i) => i.match.id));

      for (const b of [postMidnightLegacy, legacy90NoEnd, cancelledOld]) {
        assert.equal(
          isBookingPlayed(b, new Date(nowMs), schedule),
          playedIdsInAgenda.has(b.id),
          `Desacople Agenda vs isBookingPlayed para ${b.id} en ${new Date(nowMs).toISOString()}`
        );
      }
    }

    assert.equal(isBookingPlayed(cancelledOld, new Date(exactEndMs), schedule), false);
    assert.equal(isBookingPlayed(futureExplicitStatusPlayed, new Date(exactEndMs), schedule), true);

    // calculateUserLifecycleMetrics cuenta solo partidos finalizados (excluyendo en_juego/proximo/cancelado)
    const metricsAtInProgress = calculateUserLifecycleMetrics(
      { id: 'u1', createdAt: '2026-05-01' },
      [postMidnightLegacy, legacy90NoEnd, cancelledOld],
      new Date(inProgressMs),
      undefined,
      schedule
    );
    assert.equal(metricsAtInProgress.reservas, 3);
    assert.equal(metricsAtInProgress.cancelaciones, 1);
    assert.equal(metricsAtInProgress.juegos, 1); // solo legacy90NoEnd (23:30 ya terminó; postMidnightLegacy está en_juego)
  });

  await t.test('E2. Edición de reserva histórica sin startAt/endAt ni horario abierto hoy mantiene su fecha/hora y permite guardar', () => {
    const narrowedVenue = {
      timeZone: 'America/Argentina/Buenos_Aires',
      hours: [
        { day: 'Martes', open: false, start: '18:00', end: '22:00' }, // Hoy cerrado
      ],
    };
    const schedule = normalizeComplexSchedule(narrowedVenue);
    const historicalBooking = {
      id: 'b_hist_1',
      courtId: 'c1',
      date: '2026-05-05', // Martes
      startTime: '15:00',
      durationMinutes: 90,
      status: 'confirmado',
      price: 25000,
      amount_paid: 10000,
      payment_status: 'partial',
      notes: 'Nota previa',
    };

    // Modal inicializa sin pisar fecha/horario/duración históricos
    const modalInit = resolveModalInitialTemporalState({
      initialData: historicalBooking,
      courts: [{ id: 'c1', name: 'C1', defaultDuration: 60, price: 20000 }],
      existingBookings: [historicalBooking],
      venueProfile: narrowedVenue,
    });
    assert.equal(modalInit.isEditingExisting, true);
    assert.equal(modalInit.initialDate, '2026-05-05');
    assert.equal(modalInit.initialTime, '15:00');
    assert.equal(modalInit.initialDuration, 90);
    assert.equal(modalInit.courtPrice, 25000);

    // Grilla lo sigue mostrando en 2026-05-05 aunque martes esté cerrado y sea legacy sin endTime
    const active = getActiveMatchesForOperationalDate(
      [makeMatch({ ...historicalBooking, endTime: undefined as any, end_time: undefined as any })],
      '2026-05-05',
      schedule
    );
    assert.equal(active.length, 1);
    assert.equal(active[0].temporal.durationMinutes, 90);
    assert.equal(active[0].temporal.endTime, '16:30');
    assert.equal(resolveBookingGridOperationalDate(historicalBooking, schedule), '2026-05-05');

    // Al guardar edición sin cambiar slot (notes/payment), resolveBookingForPersistence con enforceOperationalWindow: false lo permite
    const persisted = resolveBookingForPersistence(
      historicalBooking,
      schedule,
      { enforceOperationalWindow: false }
    );
    assert.equal(persisted.ok, true);
    if (persisted.ok) {
      assert.equal(persisted.persistedStartTime, '15:00');
      assert.equal(persisted.persistedEndTime, '16:30');
      assert.equal(persisted.persistedDurationMinutes, 90);
    }

    // Mientras que en la grilla, tocar celda vacía en esa fila histórica NO permite crear reserva nueva
    const timeline = resolveAgendaGridTimeline({
      schedule,
      selectedDateStr: '2026-05-05',
      dayActiveMatches: active,
      nowMs: zonedDateTimeToUtcMs('2026-05-05', '15:30', schedule.timeZone).utcMs!,
      slotHeight: 72,
    });
    assert.equal(timeline.isHistoricalClosedDay, true);
    assert.equal(timeline.hourRows[0].isBookable, false);
    assert.equal(
      resolveGridEmptyCellPrefill({
        court: { id: 'c1', name: 'C1', defaultDuration: 60 },
        courts: [{ id: 'c1', name: 'C1', defaultDuration: 60 }],
        rowStartMs: timeline.hourRows[0].slotStartMs,
        opWindow: timeline.opWindow,
        schedule,
        dayActiveMatches: active,
      }),
      null
    );
  });
});

test('Agenda Temporal — Paso 2 Regresiones Integradas (A–E)', async (t) => {
  await t.test('R1 (B). getVenueScheduleWindow sin dateYmd rechaza 00:00–00:00 y semanas totalmente cerradas', () => {
    const zeroEqual = getVenueScheduleWindow({
      openTime: '00:00',
      closeTime: '00:00',
    });
    assert.equal(zeroEqual.isOpen, false);
    assert.deepEqual(zeroEqual.slots, []);

    const allClosed = getVenueScheduleWindow({
      hours: [
        { day: 'Lunes', open: false, start: '14:00', end: '22:00' },
        { day: 'Martes', open: false, start: '14:00', end: '22:00' },
        { day: 'Miércoles', open: false, start: '14:00', end: '22:00' },
        { day: 'Jueves', open: false, start: '14:00', end: '22:00' },
        { day: 'Viernes', open: false, start: '14:00', end: '22:00' },
        { day: 'Sábado', open: false, start: '14:00', end: '22:00' },
        { day: 'Domingo', open: false, start: '14:00', end: '22:00' },
      ],
    });
    assert.equal(allClosed.isOpen, false);
    assert.deepEqual(allClosed.slots, []);
  });

  await t.test('R2 (C). Turno 23:00–01:00 (120m cruzando medianoche): persistencia, grilla, locks [D, D+1] y colisión inter-jornada', () => {
    const schedule = normalizeComplexSchedule({
      timeZone: 'America/Argentina/Buenos_Aires',
      hours: [
        { day: 'Sábado', open: true, start: '18:00', end: '02:00' },
        { day: 'Domingo', open: true, start: '10:00', end: '22:00' },
      ],
    });
    const sat = '2026-05-09';
    const sun = '2026-05-10';

    // Creación 23:00–01:00 (2 horas) vía endTime o durationMinutes: 120
    const persisted = resolveBookingForPersistence(
      { courtId: 'c1', date: sat, startTime: '23:00', endTime: '01:00' },
      schedule
    );
    assert.equal(persisted.ok, true);
    if (!persisted.ok) return;

    assert.equal(persisted.persistedDurationMinutes, 120);
    assert.equal(persisted.persistedEndTime, '01:00');
    assert.deepEqual(persisted.temporal.calendarDatesSpanned, [sat, sun]);

    // Grilla del Sábado muestra el turno en 2026-05-09 con 120 min, y NO lo filtra hacia Domingo 2026-05-10
    const matchObj = makeMatch({
      id: 'm_2h',
      courtId: 'c1',
      court_id: 'c1',
      date: sat,
      startTime: '23:00',
      endTime: '01:00',
      durationMinutes: 120,
      startAtMs: persisted.temporal.startAtMs!,
      endAtMs: persisted.temporal.endAtMs!,
    });
    const satMatches = getActiveMatchesForOperationalDate([matchObj], sat, schedule);
    const sunMatches = getActiveMatchesForOperationalDate([matchObj], sun, schedule);
    assert.equal(satMatches.length, 1);
    assert.equal(satMatches[0].temporal.durationMinutes, 120);
    assert.equal(sunMatches.length, 0);

    // Turno post-medianoche 00:30–01:30 guardado con date=D o date=D+1 pertenece a la jornada Sábado
    const postMidnightAsD = makeMatch({
      id: 'm_post_d',
      date: sat,
      startTime: '00:30',
      endTime: '01:30',
      durationMinutes: 60,
    });
    const postMidnightAsDPlus1 = makeMatch({
      id: 'm_post_d1',
      date: sun,
      startTime: '00:30',
      endTime: '01:30',
      durationMinutes: 60,
    });
    assert.equal(resolveBookingGridOperationalDate(postMidnightAsD, schedule), sat);
    assert.equal(resolveBookingGridOperationalDate(postMidnightAsDPlus1, schedule), sat);
    assert.equal(getActiveMatchesForOperationalDate([postMidnightAsD, postMidnightAsDPlus1], sat, schedule).length, 2);
    assert.equal(getActiveMatchesForOperationalDate([postMidnightAsD, postMidnightAsDPlus1], sun, schedule).length, 0);

    // Locks adquiridos para [sat, sun] bloquean 23:30-00:30 y 00:30-01:30, y permiten contiguo 01:00-02:00
    const lockDesc = buildLockDescriptors('cx_1', ['c1'], persisted.temporal.calendarDatesSpanned);
    const entry = buildBookingLockEntry({
      bookingId: 'm_2h',
      courtId: 'c1',
      courtName: 'Cancha 1',
      userName: 'Cliente',
      status: 'confirmado',
      resolved: persisted,
    });
    const locksMap = {
      [buildBookingLockDocId('cx_1', 'c1', sat)]: {
        exists: true,
        data: { lockProtocolVersion: 2, bookings: { m_2h: entry } },
      },
      [buildBookingLockDocId('cx_1', 'c1', sun)]: {
        exists: true,
        data: { lockProtocolVersion: 2, bookings: { m_2h: entry } },
      },
    };

    const overlapPost = resolveBookingForPersistence(
      { courtId: 'c1', date: sat, startTime: '00:30', durationMinutes: 60 },
      schedule
    );
    assert.equal(overlapPost.ok, true);
    if (overlapPost.ok) {
      const conflictPlan = planBookingLockMutations({
        bookingId: 'm_other',
        complexId: 'cx_1',
        isCancelled: false,
        oldDescriptors: [],
        newDescriptors: buildLockDescriptors('cx_1', ['c1'], overlapPost.temporal.calendarDatesSpanned),
        newLockEntry: buildBookingLockEntry({
          bookingId: 'm_other',
          courtId: 'c1',
          courtName: 'Cancha 1',
          userName: 'Otro',
          status: 'confirmado',
          resolved: overlapPost,
        }),
        targetStartAtMs: overlapPost.temporal.startAtMs,
        targetEndAtMs: overlapPost.temporal.endAtMs,
        targetCourtName: 'Cancha 1',
        lockSnapshotsByKey: locksMap,
        affectedCourtsByLockCourtId: { c1: ['c1'] },
        legacySeedBookings: [],
        schedule,
      });
      assert.match(conflictPlan.conflictError || '', /Conflicto de turno/);
    }

    const contiguous = resolveBookingForPersistence(
      { courtId: 'c1', date: sat, startTime: '01:00', durationMinutes: 60 },
      schedule
    );
    assert.equal(contiguous.ok, true);
    if (contiguous.ok) {
      const okPlan = planBookingLockMutations({
        bookingId: 'm_contig',
        complexId: 'cx_1',
        isCancelled: false,
        oldDescriptors: [],
        newDescriptors: buildLockDescriptors('cx_1', ['c1'], contiguous.temporal.calendarDatesSpanned),
        newLockEntry: buildBookingLockEntry({
          bookingId: 'm_contig',
          courtId: 'c1',
          courtName: 'Cancha 1',
          userName: 'Contig',
          status: 'confirmado',
          resolved: contiguous,
        }),
        targetStartAtMs: contiguous.temporal.startAtMs,
        targetEndAtMs: contiguous.temporal.endAtMs,
        targetCourtName: 'Cancha 1',
        lockSnapshotsByKey: locksMap,
        affectedCourtsByLockCourtId: { c1: ['c1'] },
        legacySeedBookings: [],
        schedule,
      });
      assert.equal(okPlan.conflictError, undefined);
      assert.equal(okPlan.mutations.length, 1);
    }
    assert.deepEqual(resolveLockCalendarDatesForBooking(matchObj, schedule), [sat, sun]);
    void lockDesc;
  });

  await t.test('R3 (C). Colisión cruzada entre jornadas operativas distintas (D 23:30–01:30 vs D+1 00:30–01:30)', () => {
    const sunday00Schedule = normalizeComplexSchedule({
      timeZone: 'America/Argentina/Buenos_Aires',
      hours: [
        { day: 'Sábado', open: true, start: '18:00', end: '00:00' },
        { day: 'Domingo', open: true, start: '00:00', end: '05:00' },
      ],
    });
    const satMs = zonedDateTimeToUtcMs('2026-05-09', '23:30', sunday00Schedule.timeZone).utcMs!;
    const prevNightCarryOver = [
      makeMatch({
        id: 'b_prev_night',
        courtId: 'c1',
        court_id: 'c1',
        date: '2026-05-09',
        startTime: '23:30',
        endTime: '01:30',
        durationMinutes: 120,
        startAtMs: satMs,
        endAtMs: satMs + 120 * 60_000,
      }),
    ];

    assert.equal(
      isCourtOccupiedAtBookingTime({
        courtId: 'c1',
        date: '2026-05-10',
        time: '00:30',
        durationMinutes: 60,
        existingBookings: prevNightCarryOver,
        courts: [{ id: 'c1', name: 'C1' }],
        venue: sunday00Schedule,
      }),
      true
    );

    const sunHours = getAvailableBookingHours({
      allHalfHourSlots: getVenueHalfHourSlots(sunday00Schedule, '2026-05-10'),
      durationMinutes: 60,
      date: '2026-05-10',
      courtId: 'c1',
      existingBookings: prevNightCarryOver,
      courts: [{ id: 'c1', name: 'C1' }],
      venue: sunday00Schedule,
    });
    assert.equal(sunHours.includes('00:00'), false);
    assert.equal(sunHours.includes('00:30'), false);
    assert.equal(sunHours.includes('01:00'), false);
    assert.equal(sunHours.includes('01:30'), true);
  });

  await t.test('R4 (D & E). syncPlayedBookings (selectPlayedBookingIdsToSync) respeta TZ no-AR, DST y cruce de medianoche', () => {
    const madridVenue = {
      timeZone: 'Europe/Madrid',
      hours: [
        { day: 'Sábado', open: true, start: '18:00', end: '02:00' },
        { day: 'Domingo', open: true, start: '01:00', end: '22:00' },
      ],
    };
    const sat = '2026-05-09';
    const sun = '2026-05-10';

    const bookings = [
      // Cruza medianoche 23:30 -> 00:30 Madrid
      makeMatch({
        id: 'cross',
        complexId: 'cx_es',
        date: sat,
        startTime: '23:30',
        endTime: '00:30',
        durationMinutes: 60,
        status: 'confirmado',
      }),
      // Post-medianoche guardado con date = sat -> 00:30 -> 01:30 Madrid
      makeMatch({
        id: 'post',
        complexId: 'cx_es',
        date: sat,
        startTime: '00:30',
        endTime: '01:30',
        durationMinutes: 60,
        status: 'confirmado',
      }),
      // Legacy sin endTime con durationMinutes 90 (22:00 -> 23:30)
      makeMatch({
        id: 'leg90',
        complexId: 'cx_es',
        date: sat,
        startTime: '22:00',
        endTime: undefined as any,
        end_time: undefined as any,
        durationMinutes: 90,
        status: 'confirmado',
      }),
      // Cancelado / otro complejo -> nunca se marca jugado
      makeMatch({
        id: 'canc',
        complexId: 'cx_es',
        date: sat,
        startTime: '18:00',
        endTime: '19:00',
        status: 'cancelado',
      }),
      makeMatch({
        id: 'other_cx',
        complexId: 'cx_other',
        date: sat,
        startTime: '18:00',
        endTime: '19:00',
        status: 'confirmado',
      }),
    ];

    // Sábado 23:45 Madrid (en Argentina son 18:45):
    // - leg90 (terminó 23:30 Madrid) SÍ debe sincronizarse (sin esperar a 23:59 ni a hora AR!)
    // - cross (23:30-00:30) está en juego -> NO debe sincronizarse
    // - post (00:30-01:30 del domingo) aún no empezó -> NO debe sincronizarse
    const sat2345Madrid = new Date(zonedDateTimeToUtcMs(sat, '23:45', 'Europe/Madrid').utcMs!);
    assert.deepEqual(
      selectPlayedBookingIdsToSync('cx_es', bookings, madridVenue, sat2345Madrid),
      ['leg90']
    );

    // Domingo 00:35 Madrid -> leg90 y cross ya terminaron; post sigue en juego
    const sun0035Madrid = new Date(zonedDateTimeToUtcMs(sun, '00:35', 'Europe/Madrid').utcMs!);
    assert.deepEqual(
      selectPlayedBookingIdsToSync('cx_es', bookings, madridVenue, sun0035Madrid, new Set(['leg90'])),
      ['cross']
    );

    // DST Spring-Forward 2026-03-29: 01:00 + 90m termina a las 03:30 hora local Madrid
    const dstMatch = [
      makeMatch({
        id: 'dst_spring',
        complexId: 'cx_es',
        date: '2026-03-29',
        startTime: '01:00',
        endTime: '03:30',
        durationMinutes: 90,
        status: 'confirmado',
      }),
    ];
    const madrid0315 = new Date(zonedDateTimeToUtcMs('2026-03-29', '03:15', 'Europe/Madrid').utcMs!);
    const madrid0330 = new Date(zonedDateTimeToUtcMs('2026-03-29', '03:30', 'Europe/Madrid').utcMs!);
    assert.deepEqual(selectPlayedBookingIdsToSync('cx_es', dstMatch, madridVenue, madrid0315), []);
    assert.deepEqual(selectPlayedBookingIdsToSync('cx_es', dstMatch, madridVenue, madrid0330), ['dst_spring']);

    // getWeekDaysArray mantiene isToday correcto ante rollover entre AR y Madrid
    const instantRollover = Date.UTC(2026, 4, 10, 1, 30, 0); // 2026-05-09 22:30 AR / 2026-05-10 03:30 Madrid
    const arWeek = getWeekDaysArray('2026-05-09', 'America/Argentina/Buenos_Aires', instantRollover);
    const esWeek = getWeekDaysArray('2026-05-10', 'Europe/Madrid', instantRollover);
    assert.equal(arWeek.find((d) => d.isToday)?.dateStr, '2026-05-09');
    assert.equal(esWeek.find((d) => d.isToday)?.dateStr, '2026-05-10');
  });

  await t.test('R5 (E). resolveUpdateBookingTemporalPlan + locks preservan historial legacy y ediciones no-temporales en día cerrado', () => {
    const schedule = normalizeComplexSchedule({
      timeZone: 'America/Argentina/Buenos_Aires',
      hours: [{ day: 'Martes', open: false, start: '18:00', end: '22:00' }],
    });
    const closedTuesday = '2026-05-05';
    const legacyNoEndNoDur = {
      id: 'b_leg_min',
      complexId: 'cx_1',
      courtId: 'c1',
      date: closedTuesday,
      startTime: '15:00',
      status: 'confirmado',
    };

    // Caso 1: Actualización solo de estado ('confirmado' -> 'jugado') en legacy sin endTime/durationMinutes
    const statusOnlyPlan = resolveUpdateBookingTemporalPlan({
      curr: legacyNoEndNoDur,
      patch: { status: 'jugado' },
      schedule,
      oldCourtId: 'c1',
      newCourtId: 'c1',
      wasCancelled: false,
      isCancelled: false,
    });
    assert.equal(statusOnlyPlan.shouldCheckSlotAndWindow, false);
    assert.equal(statusOnlyPlan.errorReason, undefined);

    // planBookingLockMutations NO elimina el lock preexistente si isCancelled=false y resolvedPersistence=null
    const lockId = buildBookingLockDocId('cx_1', 'c1', closedTuesday);
    const lockPlanKeep = planBookingLockMutations({
      bookingId: 'b_leg_min',
      complexId: 'cx_1',
      isCancelled: false,
      oldDescriptors: buildLockDescriptors('cx_1', ['c1'], [closedTuesday]),
      newDescriptors: [],
      newLockEntry: null,
      targetStartAtMs: null,
      targetEndAtMs: null,
      targetCourtName: 'Cancha 1',
      lockSnapshotsByKey: {
        [lockId]: {
          exists: true,
          data: {
            bookings: {
              b_leg_min: { bookingId: 'b_leg_min', startTime: '15:00', status: 'confirmado' },
            },
          },
        },
      },
      affectedCourtsByLockCourtId: { c1: ['c1'] },
      legacySeedBookings: [],
      schedule,
      checkConflicts: false,
    });
    assert.equal(lockPlanKeep.mutations.length, 0);

    // Caso 2: Guardado desde modal (envía slot sin modificar usando fallback 60m) en día cerrado -> permitido
    const modalUnchangedPlan = resolveUpdateBookingTemporalPlan({
      curr: legacyNoEndNoDur,
      patch: {
        date: closedTuesday,
        startTime: '15:00',
        endTime: '16:00',
        durationMinutes: 60,
        notes: 'Pago completo',
      },
      schedule,
      oldCourtId: 'c1',
      newCourtId: 'c1',
      wasCancelled: false,
      isCancelled: false,
    });
    assert.equal(modalUnchangedPlan.slotChanged, false);
    assert.equal(modalUnchangedPlan.shouldCheckSlotAndWindow, false);
    assert.equal(modalUnchangedPlan.errorReason, undefined);
    assert.equal(modalUnchangedPlan.resolvedPersistence?.ok, true);

    // Caso 3: Cambiar realmente horario/duración o reactivar desde cancelado en día cerrado -> rechazado
    const movedOnClosed = resolveUpdateBookingTemporalPlan({
      curr: legacyNoEndNoDur,
      patch: { startTime: '16:00' },
      schedule,
      oldCourtId: 'c1',
      newCourtId: 'c1',
      wasCancelled: false,
      isCancelled: false,
    });
    assert.equal(movedOnClosed.slotChanged, true);
    assert.equal(movedOnClosed.shouldCheckSlotAndWindow, true);
    assert.ok(movedOnClosed.errorReason);

    const reactivatedOnClosed = resolveUpdateBookingTemporalPlan({
      curr: { ...legacyNoEndNoDur, durationMinutes: 60, status: 'cancelado' },
      patch: { status: 'confirmado' },
      schedule,
      oldCourtId: 'c1',
      newCourtId: 'c1',
      wasCancelled: true,
      isCancelled: false,
    });
    assert.equal(reactivatedOnClosed.wasReactivated, true);
    assert.equal(reactivatedOnClosed.shouldCheckSlotAndWindow, true);
    assert.ok(reactivatedOnClosed.errorReason);
  });
});
