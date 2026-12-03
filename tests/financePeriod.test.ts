import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_COMPLEX_TIMEZONE,
  getWeekdayIndexFromYmd,
  utcMsToZonedParts
} from '../src/shared/temporal';
import {
  FINANCE_PERIOD_OPTIONS,
  getPeriodRange,
  computeTrend
} from '../src/modules/finance/domain/period';
import type { FinancePeriod } from '../src/modules/finance/types/finance.types';

function assertLocalDate(
  actual: Date,
  year: number,
  month1Based: number,
  day: number,
  hours: number,
  minutes: number,
  seconds: number,
  ms: number,
  label: string,
  tz: string = DEFAULT_COMPLEX_TIMEZONE
) {
  const zoned = utcMsToZonedParts(actual.getTime(), tz);
  assert.equal(zoned.year, year, `${label} year`);
  assert.equal(zoned.month, month1Based, `${label} month`);
  assert.equal(zoned.day, day, `${label} day`);
  assert.equal(zoned.hour, hours, `${label} hours`);
  assert.equal(zoned.minute, minutes, `${label} minutes`);
  assert.equal(zoned.second, seconds, `${label} seconds`);
  assert.equal(((actual.getTime() % 1000) + 1000) % 1000, ms, `${label} ms`);
}

test('JOGO SAAS — FINANZAS: PERÍODOS Y TENDENCIAS', async (t) => {
  await t.test('FINANCE_PERIOD_OPTIONS expone exactamente los 5 períodos esperados', () => {
    const expectedIds: FinancePeriod[] = [
      'today',
      'this_week',
      'last_week',
      'this_month',
      'last_month'
    ];
    assert.deepEqual(
      FINANCE_PERIOD_OPTIONS.map((o) => o.id),
      expectedIds
    );
    assert.deepEqual(
      FINANCE_PERIOD_OPTIONS.map((o) => o.label),
      ['Hoy', 'Esta semana', 'Semana anterior', 'Este mes', 'Mes anterior']
    );
  });

  await t.test('today: rango del día y ayer con cruce de mes y año', () => {
    // Día común (miércoles 15 de abril 2026, 14:30 ART)
    const midMonth = new Date('2026-04-15T14:30:00-03:00');
    const rMid = getPeriodRange('today', midMonth);
    assert.equal(rMid.compareLabel, 'ayer');
    assertLocalDate(rMid.current.start, 2026, 4, 15, 0, 0, 0, 0, 'today current.start');
    assertLocalDate(rMid.current.end, 2026, 4, 15, 23, 59, 59, 999, 'today current.end');
    assertLocalDate(rMid.previous.start, 2026, 4, 14, 0, 0, 0, 0, 'today previous.start');
    assertLocalDate(rMid.previous.end, 2026, 4, 14, 23, 59, 59, 999, 'today previous.end');

    // Límite entre meses: 1 de marzo 2026 (no bisiesto) -> ayer 28 de febrero 2026
    const marFirstNonLeap = new Date('2026-03-01T09:00:00-03:00');
    const rMar2026 = getPeriodRange('today', marFirstNonLeap);
    assertLocalDate(rMar2026.current.start, 2026, 3, 1, 0, 0, 0, 0, 'mar1 current.start');
    assertLocalDate(rMar2026.previous.start, 2026, 2, 28, 0, 0, 0, 0, 'feb28 previous.start');
    assertLocalDate(rMar2026.previous.end, 2026, 2, 28, 23, 59, 59, 999, 'feb28 previous.end');

    // Límite año bisiesto: 1 de marzo 2024 -> ayer 29 de febrero 2024
    const marFirstLeap = new Date('2024-03-01T10:00:00-03:00');
    const rMar2024 = getPeriodRange('today', marFirstLeap);
    assertLocalDate(rMar2024.previous.start, 2024, 2, 29, 0, 0, 0, 0, 'feb29 leap previous.start');

    // Límite entre años: 1 de enero 2026 -> ayer 31 de diciembre 2025
    const janFirst = new Date('2026-01-01T12:00:00-03:00');
    const rJanFirst = getPeriodRange('today', janFirst);
    assertLocalDate(rJanFirst.current.start, 2026, 1, 1, 0, 0, 0, 0, 'jan1 current.start');
    assertLocalDate(rJanFirst.previous.start, 2025, 12, 31, 0, 0, 0, 0, 'dec31 previous.start');
    assertLocalDate(rJanFirst.previous.end, 2025, 12, 31, 23, 59, 59, 999, 'dec31 previous.end');
  });

  await t.test('this_week: inicio de semana en lunes y cierre en domingo', () => {
    // Domingo 19 de abril 2026 debe pertenecer a la semana lun 13 .. dom 19
    const sunday = new Date('2026-04-19T18:00:00-03:00');
    const rSun = getPeriodRange('this_week', sunday);
    assert.equal(rSun.compareLabel, 'sem. ant.');
    assert.equal(
      getWeekdayIndexFromYmd(utcMsToZonedParts(rSun.current.start.getTime(), DEFAULT_COMPLEX_TIMEZONE).ymd),
      1,
      'current.start debe ser lunes'
    );
    assert.equal(
      getWeekdayIndexFromYmd(utcMsToZonedParts(rSun.current.end.getTime(), DEFAULT_COMPLEX_TIMEZONE).ymd),
      0,
      'current.end debe ser domingo'
    );
    assertLocalDate(rSun.current.start, 2026, 4, 13, 0, 0, 0, 0, 'sunday this_week current.start');
    assertLocalDate(rSun.current.end, 2026, 4, 19, 23, 59, 59, 999, 'sunday this_week current.end');
    assertLocalDate(rSun.previous.start, 2026, 4, 6, 0, 0, 0, 0, 'sunday this_week previous.start');
    assertLocalDate(rSun.previous.end, 2026, 4, 12, 23, 59, 59, 999, 'sunday this_week previous.end');

    // Lunes exacto 20 de abril 2026 -> semana lun 20 .. dom 26, anterior lun 13 .. dom 19
    const monday = new Date('2026-04-20T08:15:00-03:00');
    const rMon = getPeriodRange('this_week', monday);
    assertLocalDate(rMon.current.start, 2026, 4, 20, 0, 0, 0, 0, 'monday current.start');
    assertLocalDate(rMon.current.end, 2026, 4, 26, 23, 59, 59, 999, 'monday current.end');
    assertLocalDate(rMon.previous.start, 2026, 4, 13, 0, 0, 0, 0, 'monday previous.start');
    assertLocalDate(rMon.previous.end, 2026, 4, 19, 23, 59, 59, 999, 'monday previous.end');

    // Cruce de año y mes: jueves 1 de enero 2026 -> semana lun 29 dic 2025 .. dom 4 ene 2026
    const jan1Thu = new Date('2026-01-01T12:00:00-03:00');
    const rYearCross = getPeriodRange('this_week', jan1Thu);
    assert.equal(
      getWeekdayIndexFromYmd(utcMsToZonedParts(rYearCross.current.start.getTime(), DEFAULT_COMPLEX_TIMEZONE).ymd),
      1
    );
    assertLocalDate(rYearCross.current.start, 2025, 12, 29, 0, 0, 0, 0, 'cross-year current.start');
    assertLocalDate(rYearCross.current.end, 2026, 1, 4, 23, 59, 59, 999, 'cross-year current.end');
    assertLocalDate(rYearCross.previous.start, 2025, 12, 22, 0, 0, 0, 0, 'cross-year previous.start');
    assertLocalDate(rYearCross.previous.end, 2025, 12, 28, 23, 59, 59, 999, 'cross-year previous.end');
  });

  await t.test('last_week: semana previa lunes-domingo y límites entre meses/años', () => {
    // Jueves 2 de abril 2026 -> esta semana es lun 30 mar .. dom 5 abr -> last_week es lun 23 mar .. dom 29 mar
    const thuApr2 = new Date('2026-04-02T15:00:00-03:00');
    const rMonthCross = getPeriodRange('last_week', thuApr2);
    assert.equal(rMonthCross.compareLabel, 'sem. ant.');
    assert.equal(
      getWeekdayIndexFromYmd(utcMsToZonedParts(rMonthCross.current.start.getTime(), DEFAULT_COMPLEX_TIMEZONE).ymd),
      1
    );
    assert.equal(
      getWeekdayIndexFromYmd(utcMsToZonedParts(rMonthCross.current.end.getTime(), DEFAULT_COMPLEX_TIMEZONE).ymd),
      0
    );
    assertLocalDate(rMonthCross.current.start, 2026, 3, 23, 0, 0, 0, 0, 'last_week cross-month current.start');
    assertLocalDate(rMonthCross.current.end, 2026, 3, 29, 23, 59, 59, 999, 'last_week cross-month current.end');
    assertLocalDate(rMonthCross.previous.start, 2026, 3, 16, 0, 0, 0, 0, 'last_week cross-month previous.start');
    assertLocalDate(rMonthCross.previous.end, 2026, 3, 22, 23, 59, 59, 999, 'last_week cross-month previous.end');

    // Lunes 5 de enero 2026 -> esta semana lun 5..dom 11 -> last_week es lun 29 dic 2025 .. dom 4 ene 2026
    const monJan5 = new Date('2026-01-05T10:00:00-03:00');
    const rYearCross = getPeriodRange('last_week', monJan5);
    assertLocalDate(rYearCross.current.start, 2025, 12, 29, 0, 0, 0, 0, 'last_week cross-year current.start');
    assertLocalDate(rYearCross.current.end, 2026, 1, 4, 23, 59, 59, 999, 'last_week cross-year current.end');
    assertLocalDate(rYearCross.previous.start, 2025, 12, 22, 0, 0, 0, 0, 'last_week cross-year previous.start');
    assertLocalDate(rYearCross.previous.end, 2025, 12, 28, 23, 59, 59, 999, 'last_week cross-year previous.end');
  });

  await t.test('this_month: mes en curso vs mes anterior en límites de mes y año', () => {
    // Enero 2026 -> previous es diciembre 2025
    const jan2026 = new Date('2026-01-18T11:00:00-03:00');
    const rJan = getPeriodRange('this_month', jan2026);
    assert.equal(rJan.compareLabel, 'mes ant.');
    assertLocalDate(rJan.current.start, 2026, 1, 1, 0, 0, 0, 0, 'this_month jan current.start');
    assertLocalDate(rJan.current.end, 2026, 1, 31, 23, 59, 59, 999, 'this_month jan current.end');
    assertLocalDate(rJan.previous.start, 2025, 12, 1, 0, 0, 0, 0, 'this_month jan previous.start');
    assertLocalDate(rJan.previous.end, 2025, 12, 31, 23, 59, 59, 999, 'this_month jan previous.end');

    // Marzo 2026 -> previous es febrero 2026 (28 días)
    const mar2026 = new Date('2026-03-31T23:00:00-03:00');
    const rMar = getPeriodRange('this_month', mar2026);
    assertLocalDate(rMar.current.start, 2026, 3, 1, 0, 0, 0, 0, 'this_month mar current.start');
    assertLocalDate(rMar.current.end, 2026, 3, 31, 23, 59, 59, 999, 'this_month mar current.end');
    assertLocalDate(rMar.previous.start, 2026, 2, 1, 0, 0, 0, 0, 'this_month mar previous.start');
    assertLocalDate(rMar.previous.end, 2026, 2, 28, 23, 59, 59, 999, 'this_month mar previous.end');

    // Marzo 2024 (bisiesto) -> previous es febrero 2024 (29 días)
    const mar2024 = new Date('2024-03-10T10:00:00-03:00');
    const rMarLeap = getPeriodRange('this_month', mar2024);
    assertLocalDate(rMarLeap.previous.end, 2024, 2, 29, 23, 59, 59, 999, 'this_month leap previous.end');
  });

  await t.test('last_month: mes anterior vs dos meses atrás con cambio de año', () => {
    // Enero 2026 -> current es diciembre 2025, previous es noviembre 2025
    const jan2026 = new Date('2026-01-10T10:00:00-03:00');
    const rJan = getPeriodRange('last_month', jan2026);
    assert.equal(rJan.compareLabel, 'mes ant.');
    assertLocalDate(rJan.current.start, 2025, 12, 1, 0, 0, 0, 0, 'last_month jan current.start');
    assertLocalDate(rJan.current.end, 2025, 12, 31, 23, 59, 59, 999, 'last_month jan current.end');
    assertLocalDate(rJan.previous.start, 2025, 11, 1, 0, 0, 0, 0, 'last_month jan previous.start');
    assertLocalDate(rJan.previous.end, 2025, 11, 30, 23, 59, 59, 999, 'last_month jan previous.end');

    // Febrero 2026 -> current es enero 2026, previous es diciembre 2025
    const feb2026 = new Date('2026-02-05T10:00:00-03:00');
    const rFeb = getPeriodRange('last_month', feb2026);
    assertLocalDate(rFeb.current.start, 2026, 1, 1, 0, 0, 0, 0, 'last_month feb current.start');
    assertLocalDate(rFeb.current.end, 2026, 1, 31, 23, 59, 59, 999, 'last_month feb current.end');
    assertLocalDate(rFeb.previous.start, 2025, 12, 1, 0, 0, 0, 0, 'last_month feb previous.start');
    assertLocalDate(rFeb.previous.end, 2025, 12, 31, 23, 59, 59, 999, 'last_month feb previous.end');
  });

  await t.test('computeTrend: período anterior en cero, tendencias positivas y negativas', () => {
    // Período anterior === 0
    assert.deepEqual(computeTrend(0, 0), { pct: '+0%', isUp: true, rawPct: 0 });
    assert.deepEqual(computeTrend(25000, 0), { pct: '+100%', isUp: true, rawPct: 100 });
    assert.deepEqual(computeTrend(-5000, 0), { pct: '+0%', isUp: true, rawPct: 0 });

    // Tendencias positivas y neutras
    assert.deepEqual(computeTrend(150, 100), { pct: '+50%', isUp: true, rawPct: 50 });
    assert.deepEqual(computeTrend(100, 100), { pct: '+0%', isUp: true, rawPct: 0 });
    assert.deepEqual(computeTrend(350, 300), { pct: '+17%', isUp: true, rawPct: 17 });
    assert.deepEqual(computeTrend(300, 100), { pct: '+200%', isUp: true, rawPct: 200 });

    // Tendencias negativas
    assert.deepEqual(computeTrend(75, 100), { pct: '-25%', isUp: false, rawPct: -25 });
    assert.deepEqual(computeTrend(0, 100), { pct: '-100%', isUp: false, rawPct: -100 });
    assert.deepEqual(computeTrend(200, 300), { pct: '-33%', isUp: false, rawPct: -33 });
  });
});
