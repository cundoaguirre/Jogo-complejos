import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_COMPLEX_TIMEZONE,
  utcMsToZonedParts
} from '../../src/shared/temporal';
import {
  extractLocalYmd,
  filterByDateRange,
  getPeriodRange,
  parseYmdRangeToPeriod
} from '../../src/modules/finance/domain/period';

function assertLocalBounds(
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

test('JOGO SAAS — FINANZAS 2D.2a: domain/period.ts', async (t) => {
  await t.test('getPeriodRange preserva límites calendario sin aritmética fija en ms', () => {
    // Cruce de cambio de año en this_month (enero 2026 -> diciembre 2025)
    const jan = new Date('2026-01-15T16:45:00-03:00');
    const rMonth = getPeriodRange('this_month', jan);
    assertLocalBounds(rMonth.current.start, 2026, 1, 1, 0, 0, 0, 0, 'jan current.start');
    assertLocalBounds(rMonth.current.end, 2026, 1, 31, 23, 59, 59, 999, 'jan current.end');
    assertLocalBounds(rMonth.previous.start, 2025, 12, 1, 0, 0, 0, 0, 'dec previous.start');
    assertLocalBounds(rMonth.previous.end, 2025, 12, 31, 23, 59, 59, 999, 'dec previous.end');

    // Día de cambio de mes en año bisiesto (1 de marzo 2024 -> 29 de febrero 2024)
    const mar1Leap = new Date('2024-03-01T08:00:00-03:00');
    const rTodayLeap = getPeriodRange('today', mar1Leap);
    assertLocalBounds(rTodayLeap.previous.start, 2024, 2, 29, 0, 0, 0, 0, 'feb29 prev.start');
    assertLocalBounds(rTodayLeap.previous.end, 2024, 2, 29, 23, 59, 59, 999, 'feb29 prev.end');

    // Fechas cercanas a transición DST típica de marzo/octubre en US/EU (sin desvío de día)
    const dstMarch = new Date('2026-03-09T01:00:00-03:00'); // día posterior al 2do domingo de marzo US
    const rDstWeek = getPeriodRange('this_week', dstMarch);
    assertLocalBounds(rDstWeek.current.start, 2026, 3, 9, 0, 0, 0, 0, 'dst week cur.start');
    assertLocalBounds(rDstWeek.current.end, 2026, 3, 15, 23, 59, 59, 999, 'dst week cur.end');
    assertLocalBounds(rDstWeek.previous.start, 2026, 3, 2, 0, 0, 0, 0, 'dst week prev.start');
    assertLocalBounds(rDstWeek.previous.end, 2026, 3, 8, 23, 59, 59, 999, 'dst week prev.end');
  });

  await t.test('parseYmdRangeToPeriod: semanal, mensual y custom con cruces de mes y año', () => {
    // Semanal con cruce de año: lun 2025-12-29 .. dom 2026-01-04
    const weekly = parseYmdRangeToPeriod('2025-12-29', '2026-01-04', 'weekly');
    assert.equal(weekly.compareLabel, 'sem. ant.');
    assertLocalBounds(weekly.current.start, 2025, 12, 29, 0, 0, 0, 0, 'weekly cur.start');
    assertLocalBounds(weekly.current.end, 2026, 1, 4, 23, 59, 59, 999, 'weekly cur.end');
    assertLocalBounds(weekly.previous.start, 2025, 12, 22, 0, 0, 0, 0, 'weekly prev.start');
    assertLocalBounds(weekly.previous.end, 2025, 12, 28, 23, 59, 59, 999, 'weekly prev.end');

    // Mensual: marzo 2026 (31 días) -> febrero 2026 (28 días)
    const monthlyMar = parseYmdRangeToPeriod('2026-03-01', '2026-03-31', 'monthly');
    assert.equal(monthlyMar.compareLabel, 'mes ant.');
    assertLocalBounds(monthlyMar.current.start, 2026, 3, 1, 0, 0, 0, 0, 'monthly cur.start');
    assertLocalBounds(monthlyMar.current.end, 2026, 3, 31, 23, 59, 59, 999, 'monthly cur.end');
    assertLocalBounds(monthlyMar.previous.start, 2026, 2, 1, 0, 0, 0, 0, 'monthly prev.start');
    assertLocalBounds(monthlyMar.previous.end, 2026, 2, 28, 23, 59, 59, 999, 'monthly prev.end');

    // Mensual cruce de año: enero 2026 -> diciembre 2025
    const monthlyJan = parseYmdRangeToPeriod('2026-01-01', '2026-01-31', 'monthly');
    assertLocalBounds(monthlyJan.previous.start, 2025, 12, 1, 0, 0, 0, 0, 'monthly jan prev.start');
    assertLocalBounds(monthlyJan.previous.end, 2025, 12, 31, 23, 59, 59, 999, 'monthly jan prev.end');

    // Custom de 3 días: 2026-04-02 .. 2026-04-04 -> previo 2026-03-30 .. 2026-04-01
    const custom = parseYmdRangeToPeriod('2026-04-02', '2026-04-04', 'custom');
    assert.equal(custom.compareLabel, 'per. ant.');
    assertLocalBounds(custom.current.start, 2026, 4, 2, 0, 0, 0, 0, 'custom cur.start');
    assertLocalBounds(custom.current.end, 2026, 4, 4, 23, 59, 59, 999, 'custom cur.end');
    assertLocalBounds(custom.previous.start, 2026, 3, 30, 0, 0, 0, 0, 'custom prev.start');
    assertLocalBounds(custom.previous.end, 2026, 4, 1, 23, 59, 59, 999, 'custom prev.end');
  });

  await t.test('parseYmdRangeToPeriod rechaza fechas inválidas, inexistentes o invertidas', () => {
    assert.throws(() => parseYmdRangeToPeriod('2026-02-31', '2026-03-05', 'weekly'));
    assert.throws(() => parseYmdRangeToPeriod('2026-04-10', '2026-04-05', 'weekly'));
    assert.throws(() => parseYmdRangeToPeriod('invalido', '2026-04-05', 'monthly'));
    assert.throws(() => parseYmdRangeToPeriod('', '2026-04-05', 'custom'));
  });

  await t.test('extractLocalYmd maneja YMD, Timestamp, seconds, ISO y evita corrimiento UTC en 22:30', () => {
    assert.equal(extractLocalYmd('2026-04-15'), '2026-04-15');
    assert.equal(extractLocalYmd('2026-02-31'), null);
    assert.equal(extractLocalYmd(null), null);
    assert.equal(extractLocalYmd('no-es-fecha'), null);

    // 22:30 hora del complejo jamás debe correrse al día siguiente
    const lateLocal = new Date('2026-04-15T22:30:00-03:00');
    assert.equal(extractLocalYmd(lateLocal), '2026-04-15');

    // Timestamp tipo Firestore
    const tsLate = { toDate: () => new Date('2026-04-15T23:45:00-03:00') };
    assert.equal(extractLocalYmd(tsLate), '2026-04-15');

    // ISO local sin sufijo Z (22:30)
    assert.equal(extractLocalYmd('2026-04-15T22:30:00'), '2026-04-15');

    // { seconds } coincide exactamente con la fecha en la zona horaria del complejo
    const epochSec = Math.floor(lateLocal.getTime() / 1000);
    assert.equal(extractLocalYmd({ seconds: epochSec }), '2026-04-15');
  });

  await t.test('filterByDateRange aplica límites inclusivos, excluye inválidas y no muta el arreglo original', () => {
    const range = parseYmdRangeToPeriod('2026-04-13', '2026-04-19', 'weekly').current;
    const records = [
      { id: 'before', date: new Date('2026-04-12T23:59:59.999-03:00'), hasValidDate: true },
      { id: 'exact-start', date: new Date('2026-04-13T00:00:00.000-03:00'), hasValidDate: true },
      { id: 'mid', date: new Date('2026-04-15T22:30:00.000-03:00'), hasValidDate: true },
      { id: 'exact-end', date: new Date('2026-04-19T23:59:59.999-03:00'), hasValidDate: true },
      { id: 'after', date: new Date('2026-04-20T00:00:00.000-03:00'), hasValidDate: true },
      { id: 'null-date', date: null, hasValidDate: false },
      { id: 'flagged-invalid', date: new Date('2026-04-15T12:00:00.000-03:00'), hasValidDate: false }
    ];
    const snapshot = [...records];

    const filtered = filterByDateRange(records, range);
    assert.deepEqual(
      filtered.map((r) => r.id),
      ['exact-start', 'mid', 'exact-end']
    );
    assert.deepEqual(records, snapshot);
  });
});
