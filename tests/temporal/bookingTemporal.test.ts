import test from 'node:test';
import assert from 'node:assert/strict';
import {
  classifyBookingTemporalState,
  computeBookingEndAtMs,
  intervalsOverlapMs,
  normalizeComplexSchedule,
  resolveBookingTemporal,
  resolveOperationalWindow,
  validateBookingAgainstWindow,
} from '../../src/shared/temporal';

const AR_TZ = 'America/Argentina/Buenos_Aires';

test('shared temporal - bookingTemporal', async (t) => {
  await t.test('1. Prioridad de formatos sin mutar la reserva de entrada', () => {
    const startMs = Date.UTC(2026, 4, 10, 1, 0, 0); // 22:00 AR del 2026-05-09
    const endMs = startMs + 60 * 60_000;

    // Formato 1: canonical_epoch_ms
    const b1 = Object.freeze({
      id: 'b1',
      startAtMs: startMs,
      endAtMs: endMs,
      date: '2020-01-01', // debe ser ignorado por menor prioridad
      startTime: '10:00',
    });
    const r1 = resolveBookingTemporal(b1, AR_TZ);
    assert.equal(r1.valid, true);
    assert.equal(r1.sourceFormat, 'canonical_epoch_ms');
    assert.equal(r1.startAtMs, startMs);
    assert.equal(r1.endAtMs, endMs);
    assert.equal(r1.startCalendarDate, '2026-05-09');
    assert.equal(r1.startTime, '22:00');
    assert.equal(r1.endTime, '23:00');

    // Formato 2: canonical_timestamp (simula Firestore Timestamp)
    const r2 = resolveBookingTemporal(
      {
        startAt: { toMillis: () => startMs },
        durationMinutes: 90,
      },
      AR_TZ
    );
    assert.equal(r2.valid, true);
    assert.equal(r2.sourceFormat, 'canonical_timestamp');
    assert.equal(r2.durationMinutes, 90);
    assert.equal(r2.endAtMs, startMs + 90 * 60_000);

    // Formato 3: operational_date_with_times (turno de madrugada 01:00 pertenece al día operativo 2026-05-09)
    const schedule = normalizeComplexSchedule({
      timeZone: AR_TZ,
      hours: [{ day: 'Sábado', open: true, start: '18:00', end: '02:00' }],
    });
    const r3 = resolveBookingTemporal(
      {
        operationalDate: '2026-05-09',
        startTime: '01:00',
        durationMinutes: 60,
      },
      schedule
    );
    assert.equal(r3.valid, true);
    assert.equal(r3.sourceFormat, 'operational_date_with_times');
    assert.equal(r3.operationalDate, '2026-05-09');
    assert.equal(r3.startCalendarDate, '2026-05-10');
    assert.equal(r3.endCalendarDate, '2026-05-10');
    assert.deepEqual(r3.calendarDatesSpanned, ['2026-05-10']);

    // Formato 4: iso_datetime con offset explícito
    const r4 = resolveBookingTemporal(
      {
        start_time: '2026-05-09T23:30:00-03:00',
        end_time: '2026-05-10T00:30:00-03:00',
      },
      AR_TZ
    );
    assert.equal(r4.valid, true);
    assert.equal(r4.sourceFormat, 'iso_datetime');
    assert.equal(r4.crossesMidnight, true);
    assert.deepEqual(r4.calendarDatesSpanned, ['2026-05-09', '2026-05-10']);

    // Formato 5: legacy date + startTime + durationMinutes / endTime
    const r5 = resolveBookingTemporal(
      {
        date: '2026-05-09',
        startTime: '20:00',
        endTime: '21:00',
      },
      AR_TZ
    );
    assert.equal(r5.valid, true);
    assert.equal(r5.sourceFormat, 'legacy_date_with_times');
    assert.equal(r5.durationMinutes, 60);
  });

  await t.test('2. Cruce de medianoche 23:30 + 60m vs cierre exacto 23:00 + 60m', () => {
    const cross = resolveBookingTemporal(
      {
        date: '2026-05-09',
        startTime: '23:30',
        endTime: '00:30',
        durationMinutes: 60,
      },
      AR_TZ
    );
    assert.equal(cross.valid, true);
    assert.ok(cross.endAtMs! > cross.startAtMs!);
    assert.equal(cross.durationMinutes, 60);
    assert.equal(cross.crossesMidnight, true);
    assert.equal(cross.startCalendarDate, '2026-05-09');
    assert.equal(cross.endCalendarDate, '2026-05-10');
    assert.deepEqual(cross.calendarDatesSpanned, ['2026-05-09', '2026-05-10']);

    // Cierre exacto 00:00: intervalo semiabierto [23:00, 00:00) pertenece únicamente al día 2026-05-09
    const atMidnight = resolveBookingTemporal(
      {
        date: '2026-05-09',
        startTime: '23:00',
        endTime: '00:00',
      },
      AR_TZ
    );
    assert.equal(atMidnight.valid, true);
    assert.equal(atMidnight.durationMinutes, 60);
    assert.equal(atMidnight.crossesMidnight, false);
    assert.deepEqual(atMidnight.calendarDatesSpanned, ['2026-05-09']);

    // Incluso con ISO naive bugueado de formatBookingToMatch (mismo día en end_time)
    const naiveIsoCross = resolveBookingTemporal(
      {
        start_time: '2026-05-09T23:30:00',
        end_time: '2026-05-09T00:30:00',
      },
      AR_TZ
    );
    assert.equal(naiveIsoCross.valid, true);
    assert.equal(naiveIsoCross.durationMinutes, 60);
    assert.deepEqual(naiveIsoCross.calendarDatesSpanned, ['2026-05-09', '2026-05-10']);
  });

  await t.test('3. Validación contra ventana operativa (duraciones 30, 60, 90 y límite de cierre)', () => {
    const schedule = normalizeComplexSchedule({
      timeZone: AR_TZ,
      hours: [
        { day: 'Viernes', open: true, start: '14:00', end: '00:00' },
        { day: 'Sábado', open: true, start: '14:00', end: '02:00' },
        { day: 'Domingo', open: false, start: '14:00', end: '00:00' },
      ],
    });

    const fridayWindow = resolveOperationalWindow(schedule, '2026-05-08');
    const saturdayWindow = resolveOperationalWindow(schedule, '2026-05-09');
    const sundayWindow = resolveOperationalWindow(schedule, '2026-05-10');

    // Viernes 14:00 - 00:00
    assert.equal(
      validateBookingAgainstWindow(
        { date: '2026-05-08', startTime: '23:00', durationMinutes: 60 },
        fridayWindow,
        schedule
      ).valid,
      true
    );
    assert.equal(
      validateBookingAgainstWindow(
        { date: '2026-05-08', startTime: '23:30', durationMinutes: 30 },
        fridayWindow,
        schedule
      ).valid,
      true
    );

    const exceeds60 = validateBookingAgainstWindow(
      { date: '2026-05-08', startTime: '23:30', durationMinutes: 60 },
      fridayWindow,
      schedule
    );
    assert.equal(exceeds60.valid, false);
    assert.equal(exceeds60.reason, 'EXCEEDS_CLOSING_TIME');

    const exceeds90 = validateBookingAgainstWindow(
      { date: '2026-05-08', startTime: '23:00', durationMinutes: 90 },
      fridayWindow,
      schedule
    );
    assert.equal(exceeds90.valid, false);
    assert.equal(exceeds90.reason, 'EXCEEDS_CLOSING_TIME');

    const beforeOpen = validateBookingAgainstWindow(
      { date: '2026-05-08', startTime: '13:30', durationMinutes: 60 },
      fridayWindow,
      schedule
    );
    assert.equal(beforeOpen.valid, false);
    assert.equal(beforeOpen.reason, 'OUTSIDE_OPENING_HOURS');

    // Sábado 14:00 - 02:00 acepta 23:30 + 60m y 01:00 + 60m
    assert.equal(
      validateBookingAgainstWindow(
        { date: '2026-05-09', startTime: '23:30', durationMinutes: 60 },
        saturdayWindow,
        schedule
      ).valid,
      true
    );
    assert.equal(
      validateBookingAgainstWindow(
        { operationalDate: '2026-05-09', startTime: '01:00', durationMinutes: 60 },
        saturdayWindow,
        schedule
      ).valid,
      true
    );

    const closed = validateBookingAgainstWindow(
      { date: '2026-05-10', startTime: '18:00', durationMinutes: 60 },
      sundayWindow,
      schedule
    );
    assert.equal(closed.valid, false);
    assert.equal(closed.reason, 'COMPLEX_CLOSED');
  });

  await t.test('4. Superposición de intervalos en epoch ms (contiguos vs solapados tras medianoche)', () => {
    const a = resolveBookingTemporal(
      { date: '2026-05-09', startTime: '23:30', durationMinutes: 60 },
      AR_TZ
    );
    const bContiguous = resolveBookingTemporal(
      { date: '2026-05-10', startTime: '00:30', durationMinutes: 60 },
      AR_TZ
    );
    const bOverlapping = resolveBookingTemporal(
      { date: '2026-05-10', startTime: '00:00', durationMinutes: 60 },
      AR_TZ
    );

    assert.equal(
      intervalsOverlapMs(a.startAtMs!, a.endAtMs!, bContiguous.startAtMs!, bContiguous.endAtMs!),
      false
    );
    assert.equal(
      intervalsOverlapMs(a.startAtMs!, a.endAtMs!, bOverlapping.startAtMs!, bOverlapping.endAtMs!),
      true
    );
    assert.equal(computeBookingEndAtMs(a.startAtMs!, 60), a.endAtMs);
  });

  await t.test('5. Clasificación temporal (en_juego, proximo, jugado, cancelado, invalid)', () => {
    const booking = resolveBookingTemporal(
      { date: '2026-05-09', startTime: '23:30', durationMinutes: 60, status: 'confirmado' },
      AR_TZ
    );
    assert.equal(classifyBookingTemporalState(booking, booking.startAtMs! - 1), 'proximo');
    assert.equal(classifyBookingTemporalState(booking, booking.startAtMs!), 'en_juego');
    assert.equal(classifyBookingTemporalState(booking, booking.startAtMs! + 30 * 60_000), 'en_juego');
    assert.equal(classifyBookingTemporalState(booking, booking.endAtMs!), 'jugado');

    const cancelled = resolveBookingTemporal(
      { date: '2026-05-09', startTime: '23:30', durationMinutes: 60, status: 'cancelado' },
      AR_TZ
    );
    assert.equal(classifyBookingTemporalState(cancelled, booking.startAtMs!), 'cancelado');
  });

  await t.test('6. Reservas incompletas o con hora DST inexistente fallan sin inventar fechas', () => {
    const missingDate = resolveBookingTemporal({ startTime: '18:00', durationMinutes: 60 }, AR_TZ);
    assert.equal(missingDate.valid, false);
    assert.equal(missingDate.sourceFormat, 'unresolved');
    assert.equal(missingDate.startAtMs, null);

    const missingEndAndDuration = resolveBookingTemporal(
      { date: '2026-05-09', startTime: '18:00' },
      AR_TZ
    );
    assert.equal(missingEndAndDuration.valid, false);
    assert.equal(missingEndAndDuration.reason, 'MISSING_END_OR_DURATION');

    const invalidDate = resolveBookingTemporal(
      { date: '2026-02-30', startTime: '18:00', durationMinutes: 60 },
      AR_TZ
    );
    assert.equal(invalidDate.valid, false);

    // Hora inexistente por DST en Europe/Madrid (2026-03-29 02:30)
    const dstNonexistent = resolveBookingTemporal(
      { date: '2026-03-29', startTime: '02:30', durationMinutes: 60 },
      'Europe/Madrid'
    );
    assert.equal(dstNonexistent.valid, false);
    assert.equal(classifyBookingTemporalState(dstNonexistent), 'invalid');
  });
});
