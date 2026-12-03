import test from 'node:test';
import assert from 'node:assert/strict';
import {
  addMonthsToYmd,
  calendarDateToAnchorUtcMs,
  classifyBookingTemporalState,
  DEFAULT_COMPLEX_TIMEZONE,
  diffCalendarDaysYmd,
  eachYmdInRange,
  extractCalendarYmdInTimeZone,
  formatCalendarDateEs,
  formatInstantInTimeZoneEs,
  formatRelativeCreationHeaderInTimeZone,
  formatTimeInTimeZone,
  formatTimelineGroupInTimeZone,
  getComplexDateRangeFromYmds,
  getComplexDayBoundsUtcMs,
  getComplexNowParts,
  getDaysInMonth,
  getMonthBoundsYmd,
  getWeekBoundsYmd,
  isInstantInComplexRange,
  isSameCalendarDayInTimeZone,
  normalizeComplexSchedule,
  parseInstantMs,
  parseTemporalValue,
  resolveBookingTemporal,
  resolveComplexPeriodRange,
  resolveComplexYmdRangePeriod,
  resolveOperationalWindow,
  resolveTemporalFromCandidates,
  resolveTemporalTimeZone,
} from '../../src/shared/temporal';

const AR_TZ = 'America/Argentina/Buenos_Aires';
const MADRID_TZ = 'Europe/Madrid';
const NY_TZ = 'America/New_York';

test('shared temporal policy — política única compartida por complejo', async (t) => {
  await t.test('1. Resuelve la zona horaria del complejo desde string, objeto complejo o schedule normalizado con fallback a Argentina', () => {
    assert.equal(resolveTemporalTimeZone(undefined), DEFAULT_COMPLEX_TIMEZONE);
    assert.equal(resolveTemporalTimeZone(null), DEFAULT_COMPLEX_TIMEZONE);
    assert.equal(resolveTemporalTimeZone({}), DEFAULT_COMPLEX_TIMEZONE);
    assert.equal(resolveTemporalTimeZone({ timeZone: 'Invalid/Zone' }), DEFAULT_COMPLEX_TIMEZONE);
    assert.equal(resolveTemporalTimeZone(MADRID_TZ), MADRID_TZ);
    assert.equal(resolveTemporalTimeZone({ timeZone: MADRID_TZ }), MADRID_TZ);
    assert.equal(resolveTemporalTimeZone({ schedule: { timeZone: NY_TZ } }), NY_TZ);

    const normalized = normalizeComplexSchedule({ timeZone: 'America/Argentina/Mendoza' });
    assert.equal(resolveTemporalTimeZone(normalized), 'America/Argentina/Mendoza');
  });

  await t.test('2. Interpreta un mismo instante en distintas zonas horarias sin depender de la TZ del dispositivo', () => {
    // 2026-12-12T01:30:00.000Z = 11/12 22:30 en AR (-03:00), 12/12 02:30 en Madrid (+01:00), 11/12 20:30 en NY (-05:00)
    const instantIso = '2026-12-12T01:30:00.000Z';
    const instantMs = Date.UTC(2026, 11, 12, 1, 30, 0);

    const ar = parseTemporalValue(instantIso, { timeZone: AR_TZ });
    const mad = parseTemporalValue({ toDate: () => new Date(instantMs) }, { timeZone: MADRID_TZ });
    const ny = parseTemporalValue({ seconds: Math.floor(instantMs / 1000), nanoseconds: 0 }, NY_TZ);

    assert.equal(ar.valid, true);
    assert.equal(ar.kind, 'instant');
    assert.equal(ar.utcMs, instantMs);
    assert.equal(ar.calendarDate, '2026-12-11');
    assert.equal(ar.clockTime, '22:30');

    assert.equal(mad.valid, true);
    assert.equal(mad.kind, 'instant');
    assert.equal(mad.utcMs, instantMs);
    assert.equal(mad.calendarDate, '2026-12-12');
    assert.equal(mad.clockTime, '02:30');

    assert.equal(ny.valid, true);
    assert.equal(ny.kind, 'instant');
    assert.equal(ny.utcMs, instantMs);
    assert.equal(ny.calendarDate, '2026-12-11');
    assert.equal(ny.clockTime, '20:30');

    // getComplexNowParts y formateadores devuelven exactamente la hora del complejo
    const arNow = getComplexNowParts({ timeZone: AR_TZ }, instantMs);
    const madNow = getComplexNowParts({ timeZone: MADRID_TZ }, instantMs);
    assert.equal(arNow.ymd, '2026-12-11');
    assert.equal(arNow.hhmm, '22:30');
    assert.equal(madNow.ymd, '2026-12-12');
    assert.equal(madNow.hhmm, '02:30');

    assert.equal(formatTimeInTimeZone(instantIso, AR_TZ), '22:30');
    assert.equal(formatTimeInTimeZone(instantIso, MADRID_TZ), '02:30');
    assert.equal(
      formatInstantInTimeZoneEs(instantIso, AR_TZ, { includeTime: true, style: 'short_month_year' }),
      '11 Dic, 2026, 22:30'
    );
    assert.equal(
      formatInstantInTimeZoneEs(instantIso, MADRID_TZ, { includeTime: true, style: 'short_month_year' }),
      '12 Dic, 2026, 02:30'
    );

    // Timeline Hoy / Ayer depende únicamente de la TZ del complejo
    const sameDayArInstant = Date.UTC(2026, 11, 11, 15, 0, 0); // 12:00 AR del 11/12
    assert.deepEqual(formatTimelineGroupInTimeZone(instantIso, AR_TZ, sameDayArInstant), {
      key: 'hoy',
      label: 'Hoy',
      ymd: '2026-12-11',
    });
    assert.deepEqual(formatTimelineGroupInTimeZone(instantIso, MADRID_TZ, sameDayArInstant), {
      key: '2026-12-12',
      label: '12 Diciembre',
      ymd: '2026-12-12',
    });
    assert.equal(
      formatRelativeCreationHeaderInTimeZone(instantIso, AR_TZ, sameDayArInstant),
      'Creada hoy, 22:30'
    );
  });

  await t.test('3. Distingue explícitamente instante real, datetime naive y fecha calendario pura sin corrimiento UTC', () => {
    const pureDate = parseTemporalValue('2026-12-11', AR_TZ);
    assert.equal(pureDate.valid, true);
    assert.equal(pureDate.kind, 'calendar_date');
    assert.equal(pureDate.utcMs, null);
    assert.equal(pureDate.calendarDate, '2026-12-11');
    assert.equal(pureDate.clockTime, null);
    assert.equal(pureDate.hasExplicitTime, false);
    assert.equal(pureDate.hasExplicitOffset, false);

    // Incluso en zonas positivas o negativas extremas, una fecha calendario pura conserva '2026-12-11'
    assert.equal(extractCalendarYmdInTimeZone('2026-12-11', MADRID_TZ), '2026-12-11');
    assert.equal(extractCalendarYmdInTimeZone('2026-12-11', 'Asia/Tokyo'), '2026-12-11');
    assert.equal(formatTimeInTimeZone('2026-12-11', AR_TZ), '—');

    // parseInstantMs rechaza fechas calendario y datetimes naive (evita new Date('YYYY-MM-DD') UTC)
    assert.equal(parseInstantMs('2026-12-11'), null);
    assert.equal(parseInstantMs('2026-12-11T22:30:00'), null);

    // Datetime naive se interpreta en la TZ del complejo, no en la del dispositivo
    const naiveAr = parseTemporalValue('2026-12-11T22:30:00', AR_TZ);
    const naiveMad = parseTemporalValue('2026-12-11T22:30:00', MADRID_TZ);
    assert.equal(naiveAr.kind, 'naive_datetime');
    assert.equal(naiveAr.utcMs, Date.UTC(2026, 11, 12, 1, 30, 0));
    assert.equal(naiveMad.kind, 'naive_datetime');
    assert.equal(naiveMad.utcMs, Date.UTC(2026, 11, 11, 21, 30, 0));
    assert.notEqual(naiveAr.utcMs, naiveMad.utcMs);

    // Ancla de fecha calendario al mediodía del complejo
    const anchorAr = calendarDateToAnchorUtcMs('2026-12-11', AR_TZ);
    assert.equal(anchorAr, Date.UTC(2026, 11, 11, 15, 0, 0));

    // resolveTemporalFromCandidates toma el primer candidato válido
    const resolved = resolveTemporalFromCandidates([null, '', 'invalido', '2026-12-11'], AR_TZ);
    assert.equal(resolved.kind, 'calendar_date');
    assert.equal(resolved.calendarDate, '2026-12-11');
  });

  await t.test('4. Maneja cambios de día, mes, año bisiesto y horario de verano (DST 23h/25h y medianoche DST)', () => {
    // Día completo en Argentina (sin DST): 00:00:00.000 AR .. 23:59:59.999 AR
    const arDay = getComplexDayBoundsUtcMs('2026-12-11', AR_TZ);
    assert.equal(arDay.startMs, Date.UTC(2026, 11, 11, 3, 0, 0, 0));
    assert.equal(arDay.endMs, Date.UTC(2026, 11, 12, 2, 59, 59, 999));
    assert.equal(arDay.exclusiveEndMs - arDay.startMs, 24 * 3_600_000);

    // 22:30 AR del 11/12 (01:30Z del 12/12) pertenece al 11/12 AR; 00:15 AR del 12/12 (03:15Z) pertenece al 12/12 AR
    assert.equal(isInstantInComplexRange('2026-12-12T01:30:00.000Z', arDay), true);
    assert.equal(isInstantInComplexRange('2026-12-12T03:15:00.000Z', arDay), false);
    assert.equal(
      isSameCalendarDayInTimeZone('2026-12-12T01:30:00.000Z', '2026-12-11T10:00:00-03:00', AR_TZ),
      true
    );
    assert.equal(
      isSameCalendarDayInTimeZone('2026-12-12T03:15:00.000Z', '2026-12-11T22:30:00-03:00', AR_TZ),
      false
    );

    // DST Spring-Forward en Madrid (2026-03-29): día de 23 horas
    const springDay = getComplexDayBoundsUtcMs('2026-03-29', MADRID_TZ);
    assert.equal(springDay.exclusiveEndMs - springDay.startMs, 23 * 3_600_000);

    // DST Fall-Back en Madrid (2026-10-25): día de 25 horas
    const fallDay = getComplexDayBoundsUtcMs('2026-10-25', MADRID_TZ);
    assert.equal(fallDay.exclusiveEndMs - fallDay.startMs, 25 * 3_600_000);

    // DST justo a medianoche (America/Sao_Paulo 2018-11-04 saltó 00:00 -> 01:00)
    const midnightDstDay = getComplexDayBoundsUtcMs('2018-11-04', 'America/Sao_Paulo');
    assert.equal(midnightDstDay.exclusiveEndMs - midnightDstDay.startMs, 23 * 3_600_000);
    assert.equal(extractCalendarYmdInTimeZone(midnightDstDay.startMs, 'America/Sao_Paulo'), '2018-11-04');
    assert.equal(extractCalendarYmdInTimeZone(midnightDstDay.startMs - 1, 'America/Sao_Paulo'), '2018-11-03');

    // Aritmética pura de calendario: bisiestos, fin de mes, semanas y meses
    assert.equal(getDaysInMonth(2024, 2), 29);
    assert.equal(getDaysInMonth(2026, 2), 28);
    assert.equal(addMonthsToYmd('2026-03-31', -1), '2026-02-28');
    assert.equal(addMonthsToYmd('2024-03-31', -1), '2024-02-29');
    assert.equal(addMonthsToYmd('2026-12-15', 1), '2027-01-15');
    assert.equal(diffCalendarDaysYmd('2026-12-12', '2026-12-11'), 1);
    assert.deepEqual(getWeekBoundsYmd('2026-12-02', 1), {
      startYmd: '2026-11-30',
      endYmd: '2026-12-06',
    });
    assert.deepEqual(getMonthBoundsYmd('2024-02-10'), {
      startYmd: '2024-02-01',
      endYmd: '2024-02-29',
    });
    assert.deepEqual(eachYmdInRange('2026-12-30', '2027-01-02'), [
      '2026-12-30',
      '2026-12-31',
      '2027-01-01',
      '2027-01-02',
    ]);
  });

  await t.test('5. Períodos y rangos (today, this_week, last_week, this_month, last_month, custom) en TZ del complejo', () => {
    // 2026-12-12T01:30:00Z es viernes 2026-12-11 22:30 AR, pero sábado 2026-12-12 02:30 en Madrid
    const rolloverInstantMs = Date.UTC(2026, 11, 12, 1, 30, 0);

    const arToday = resolveComplexPeriodRange('today', AR_TZ, rolloverInstantMs);
    const madToday = resolveComplexPeriodRange('today', MADRID_TZ, rolloverInstantMs);
    assert.equal(arToday.current.startYmd, '2026-12-11');
    assert.equal(arToday.previous.startYmd, '2026-12-10');
    assert.equal(arToday.compareLabel, 'ayer');
    assert.equal(madToday.current.startYmd, '2026-12-12');
    assert.equal(madToday.previous.startYmd, '2026-12-11');

    // Cambio de mes en rollover 2026-12-01T01:30:00Z (30/11 22:30 AR vs 01/12 02:30 Madrid)
    const monthRolloverMs = Date.UTC(2026, 11, 1, 1, 30, 0);
    const arMonth = resolveComplexPeriodRange('this_month', AR_TZ, monthRolloverMs);
    const madMonth = resolveComplexPeriodRange('this_month', MADRID_TZ, monthRolloverMs);
    assert.equal(arMonth.current.startYmd, '2026-11-01');
    assert.equal(arMonth.current.endYmd, '2026-11-30');
    assert.equal(arMonth.previous.startYmd, '2026-10-01');
    assert.equal(madMonth.current.startYmd, '2026-12-01');
    assert.equal(madMonth.current.endYmd, '2026-12-31');
    assert.equal(madMonth.previous.startYmd, '2026-11-01');

    const lastWeekAr = resolveComplexPeriodRange('last_week', AR_TZ, rolloverInstantMs);
    assert.equal(lastWeekAr.current.startYmd, '2026-11-30');
    assert.equal(lastWeekAr.current.endYmd, '2026-12-06');
    assert.equal(lastWeekAr.previous.startYmd, '2026-11-23');
    assert.equal(lastWeekAr.previous.endYmd, '2026-11-29');

    const customRange = resolveComplexYmdRangePeriod('2026-04-02', '2026-04-04', 'custom', AR_TZ);
    assert.equal(customRange.previous.startYmd, '2026-03-30');
    assert.equal(customRange.previous.endYmd, '2026-04-01');
    assert.equal(isInstantInComplexRange('2026-04-03', customRange.current), true);
    assert.equal(isInstantInComplexRange('2026-04-05', customRange.current), false);

    // Validación de rango invertido / inválido
    assert.throws(() => getComplexDateRangeFromYmds('2026-12-12', '2026-12-10', AR_TZ));
    assert.throws(() => getComplexDayBoundsUtcMs('2026-02-30', AR_TZ));
  });

  await t.test('6. Formateo en español e interoperabilidad intacta con Agenda', () => {
    assert.equal(formatCalendarDateEs('2026-12-02', 'weekday_day_month_long'), 'Miércoles, 2 de diciembre');
    assert.equal(formatCalendarDateEs('2026-10-23', 'short_month_year'), '23 Oct, 2026');
    assert.equal(formatCalendarDateEs('2026-12-02', 'dd_mm_yy'), '02/12/26');

    const schedule = normalizeComplexSchedule({
      timeZone: AR_TZ,
      hours: [{ day: 'Viernes', open: true, start: '18:00', end: '02:00' }],
    });
    const opWin = resolveOperationalWindow(schedule, '2026-12-11');
    assert.equal(opWin.crossesMidnight, true);
    assert.deepEqual(opWin.calendarDatesSpanned, ['2026-12-11', '2026-12-12']);

    const booking = resolveBookingTemporal(
      { operationalDate: '2026-12-11', startTime: '00:15', durationMinutes: 60 },
      schedule
    );
    assert.equal(booking.valid, true);
    assert.equal(booking.startCalendarDate, '2026-12-12');
    assert.equal(booking.startAtMs, Date.UTC(2026, 11, 12, 3, 15, 0));
    assert.equal(
      classifyBookingTemporalState(booking, Date.UTC(2026, 11, 12, 3, 30, 0), schedule),
      'en_juego'
    );
  });
});
