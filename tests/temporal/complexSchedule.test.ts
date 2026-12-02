import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_COMPLEX_TIMEZONE,
  doesCrossMidnightReal,
  normalizeComplexSchedule,
  resolveOperationalWindow,
  timeToMinutes,
  utcMsToZonedParts,
  validateComplexSchedule,
  zonedDateTimeToUtcMs,
} from '../../src/shared/temporal';
import {
  doesCrossMidnight,
  resolveUnifiedSchedule,
  timeToMinutes as legacySyncTimeToMinutes,
} from '../../src/lib/complexProfileSync';

test('shared temporal - complexSchedule & timezone', async (t) => {
  await t.test('1. Interpreta 00:00 y 24:00 como cierre exacto de medianoche (1440) sin cruce al día siguiente', () => {
    assert.equal(timeToMinutes('24:00'), 1440);
    assert.equal(legacySyncTimeToMinutes('24:00'), 1440);
    assert.equal(timeToMinutes('00:00'), 0);

    assert.equal(doesCrossMidnightReal('14:00', '00:00'), false);
    assert.equal(doesCrossMidnightReal('14:00', '24:00'), false);
    assert.equal(doesCrossMidnight('14:00', '00:00'), false);
    assert.equal(doesCrossMidnightReal('14:00', '02:00'), true);
    assert.equal(doesCrossMidnight('14:00', '02:00'), true);

    // Incluso si un documento viejo guardó crossesMidnight: true para 14:00-00:00 o 24:00, normaliza a false
    const normalized = normalizeComplexSchedule({
      weeklySchedule: {
        lunes: { open: '14:00', close: '00:00', isClosed: false, crossesMidnight: true },
        martes: { open: '14:00', close: '24:00', isClosed: false, crossesMidnight: true },
        viernes: { open: '14:00', close: '02:00', isClosed: false, crossesMidnight: true },
      },
    });

    assert.equal(normalized.days.lunes.closeTime, '00:00');
    assert.equal(normalized.days.lunes.closeTimeMinutes, 1440);
    assert.equal(normalized.days.lunes.closeAbsoluteMinutes, 1440);
    assert.equal(normalized.days.lunes.crossesMidnight, false);

    assert.equal(normalized.days.martes.closeTime, '00:00');
    assert.equal(normalized.days.martes.closeTimeMinutes, 1440);
    assert.equal(normalized.days.martes.crossesMidnight, false);

    assert.equal(normalized.days.viernes.closeTime, '02:00');
    assert.equal(normalized.days.viernes.closeTimeMinutes, 120);
    assert.equal(normalized.days.viernes.closeAbsoluteMinutes, 1560);
    assert.equal(normalized.days.viernes.crossesMidnight, true);
  });

  await t.test('2. Precedencia entre hours, weeklySchedule, timestamps y legacy openTime/closeTime', () => {
    const newerSchedule = resolveUnifiedSchedule({
      hours: [{ day: 'Lunes', open: true, start: '09:00', end: '21:00' }],
      weeklySchedule: {
        lunes: { open: '16:00', close: '01:00', isClosed: false, crossesMidnight: true },
      },
      hoursUpdatedAt: '2026-05-01T10:00:00.000Z',
      scheduleUpdatedAt: '2026-05-02T10:00:00.000Z',
    });
    assert.equal(newerSchedule.weeklySchedule.lunes.open, '16:00');
    assert.equal(newerSchedule.weeklySchedule.lunes.close, '01:00');
    assert.equal(newerSchedule.weeklySchedule.lunes.crossesMidnight, true);

    const newerHours = resolveUnifiedSchedule({
      hours: [{ day: 'Lunes', open: true, start: '10:00', end: '22:00' }],
      weeklySchedule: {
        lunes: { open: '16:00', close: '01:00', isClosed: false, crossesMidnight: true },
      },
      hoursUpdatedAt: '2026-05-03T10:00:00.000Z',
      scheduleUpdatedAt: '2026-05-02T10:00:00.000Z',
    });
    assert.equal(newerHours.weeklySchedule.lunes.open, '10:00');
    assert.equal(newerHours.weeklySchedule.lunes.close, '22:00');
    assert.equal(newerHours.weeklySchedule.lunes.crossesMidnight, false);

    // Fallback legacy cuando no existen ni hours ni weeklySchedule
    const legacyOnly = normalizeComplexSchedule({
      openTime: '17:00',
      closeTime: '01:30',
    });
    assert.equal(legacyOnly.source, 'legacy');
    assert.equal(legacyOnly.openTime, '17:00');
    assert.equal(legacyOnly.closeTime, '01:30');
    assert.equal(legacyOnly.crossesMidnight, true);
    assert.equal(legacyOnly.timeZone, DEFAULT_COMPLEX_TIMEZONE);
  });

  await t.test('3. Validación de horarios: rechaza apertura == cierre, formatos inválidos y solapamiento post-medianoche', () => {
    assert.equal(doesCrossMidnightReal('14:00', '14:00'), false);
    assert.equal(doesCrossMidnightReal('00:00', '00:00'), false);

    const equalHours = validateComplexSchedule({
      hours: [
        { day: 'Lunes', open: true, start: '14:00', end: '14:00' },
        { day: 'Martes', open: true, start: '00:00', end: '00:00' },
      ],
    });
    assert.equal(equalHours.valid, false);
    assert.ok(equalHours.issues.some((i) => i.code === 'EQUAL_OPEN_CLOSE' && i.day === 'lunes'));
    assert.ok(equalHours.issues.some((i) => i.code === 'EQUAL_OPEN_CLOSE' && i.day === 'martes'));

    // Viernes cierra 03:00 del sábado y sábado abre 02:00 -> solapamiento
    const overlap = validateComplexSchedule({
      hours: [
        { day: 'Viernes', open: true, start: '18:00', end: '03:00' },
        { day: 'Sábado', open: true, start: '02:00', end: '23:00' },
      ],
    });
    assert.equal(overlap.valid, false);
    assert.ok(
      overlap.issues.some(
        (i) => i.code === 'OVERNIGHT_OVERLAP_NEXT_DAY' && i.day === 'viernes' && i.nextDay === 'sabado'
      )
    );

    // Si el sábado está cerrado o abre a las 08:00, es válido
    const validOvernight = validateComplexSchedule({
      hours: [
        { day: 'Viernes', open: true, start: '18:00', end: '03:00' },
        { day: 'Sábado', open: true, start: '08:00', end: '23:00' },
      ],
    });
    assert.equal(validOvernight.valid, true);

    const invalidTz = validateComplexSchedule({
      timeZone: 'Invalid/Timezone',
      hours: [{ day: 'Lunes', open: true, start: '14:00', end: '00:00' }],
    });
    assert.equal(invalidTz.valid, false);
    assert.ok(invalidTz.issues.some((i) => i.code === 'INVALID_TIMEZONE'));
  });

  await t.test('4. Resolución de ventana operativa y calendarDatesSpanned', () => {
    const schedule = normalizeComplexSchedule({
      timeZone: 'America/Argentina/Buenos_Aires',
      hours: [
        { day: 'Viernes', open: true, start: '14:00', end: '00:00' },
        { day: 'Sábado', open: true, start: '14:00', end: '02:00' },
        { day: 'Domingo', open: false, start: '14:00', end: '00:00' },
      ],
    });

    // 2026-05-08 es viernes (14:00 -> 00:00 exacto)
    const fridayWin = resolveOperationalWindow(schedule, '2026-05-08');
    assert.equal(fridayWin.isOpen, true);
    assert.equal(fridayWin.crossesMidnight, false);
    assert.deepEqual(fridayWin.calendarDatesSpanned, ['2026-05-08']);
    assert.equal(
      (fridayWin.closeAtMs! - fridayWin.openAtMs!) / 3_600_000,
      10
    );

    // 2026-05-09 es sábado (14:00 -> 02:00 día siguiente)
    const saturdayWin = resolveOperationalWindow(schedule, '2026-05-09');
    assert.equal(saturdayWin.isOpen, true);
    assert.equal(saturdayWin.crossesMidnight, true);
    assert.deepEqual(saturdayWin.calendarDatesSpanned, ['2026-05-09', '2026-05-10']);
    assert.equal(
      (saturdayWin.closeAtMs! - saturdayWin.openAtMs!) / 3_600_000,
      12
    );

    // 2026-05-10 es domingo (cerrado)
    const sundayWin = resolveOperationalWindow(schedule, '2026-05-10');
    assert.equal(sundayWin.isOpen, false);
    assert.equal(sundayWin.openAtMs, null);
    assert.equal(sundayWin.closeAtMs, null);
    assert.deepEqual(sundayWin.calendarDatesSpanned, []);
  });

  await t.test('5. DST explícito en zonas horarias con cambio estacional (Europe/Madrid)', () => {
    // Primavera (spring forward): 2026-03-29 en Europe/Madrid salta 02:00 -> 03:00
    const strictNonexistent = zonedDateTimeToUtcMs(
      '2026-03-29',
      '02:30',
      'Europe/Madrid',
      { onNonexistent: 'reject' }
    );
    assert.equal(strictNonexistent.ok, false);
    assert.equal(strictNonexistent.status, 'nonexistent');
    assert.equal(strictNonexistent.isNonexistent, true);

    const nextValid = zonedDateTimeToUtcMs(
      '2026-03-29',
      '02:30',
      'Europe/Madrid',
      { onNonexistent: 'next_valid' }
    );
    assert.equal(nextValid.ok, true);
    assert.equal(nextValid.isNonexistent, true);
    assert.equal(utcMsToZonedParts(nextValid.utcMs!, 'Europe/Madrid').hhmm, '03:00');

    const shifted = zonedDateTimeToUtcMs(
      '2026-03-29',
      '02:30',
      'Europe/Madrid',
      { onNonexistent: 'shift_forward' }
    );
    assert.equal(shifted.ok, true);
    assert.equal(utcMsToZonedParts(shifted.utcMs!, 'Europe/Madrid').hhmm, '03:30');

    // Otoño (fall back): 2026-10-25 en Europe/Madrid repite 02:00..03:00
    const strictAmbiguous = zonedDateTimeToUtcMs(
      '2026-10-25',
      '02:30',
      'Europe/Madrid',
      { onAmbiguous: 'reject' }
    );
    assert.equal(strictAmbiguous.ok, false);
    assert.equal(strictAmbiguous.status, 'ambiguous');
    assert.equal(strictAmbiguous.isAmbiguous, true);
    assert.equal(strictAmbiguous.candidateUtcMs?.length, 2);

    const earlier = zonedDateTimeToUtcMs(
      '2026-10-25',
      '02:30',
      'Europe/Madrid',
      { onAmbiguous: 'earlier' }
    );
    const later = zonedDateTimeToUtcMs(
      '2026-10-25',
      '02:30',
      'Europe/Madrid',
      { onAmbiguous: 'later' }
    );
    assert.equal(earlier.ok, true);
    assert.equal(later.ok, true);
    assert.equal(later.utcMs! - earlier.utcMs!, 3_600_000);
    assert.equal(utcMsToZonedParts(earlier.utcMs!, 'Europe/Madrid').hhmm, '02:30');
    assert.equal(utcMsToZonedParts(later.utcMs!, 'Europe/Madrid').hhmm, '02:30');

    // Ventana operativa que cierra en horario inexistente por DST resuelve sin romper orden ni inventario
    const madridSchedule = normalizeComplexSchedule({
      timeZone: 'Europe/Madrid',
      hours: [{ day: 'Sábado', open: true, start: '18:00', end: '02:30' }],
    });
    const springNightWindow = resolveOperationalWindow(madridSchedule, '2026-03-28');
    assert.equal(springNightWindow.isOpen, true);
    assert.equal(springNightWindow.dstCloseResolution, 'nonexistent');
    assert.ok(springNightWindow.closeAtMs! > springNightWindow.openAtMs!);
  });
});
