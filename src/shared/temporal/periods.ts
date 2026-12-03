import { calendarDateToAnchorUtcMs, parseTemporalValue } from './instants';
import {
  addDaysToYmd,
  addMonthsToYmd,
  DEFAULT_COMPLEX_TIMEZONE,
  diffCalendarDaysYmd,
  getMonthBoundsYmd,
  getTodayYmdInTimeZone,
  getWeekBoundsYmd,
  isValidYmd,
  resolveTemporalTimeZone,
  zonedDateTimeToUtcMs,
} from './timezone';
import type {
  ComplexCustomPeriodMode,
  ComplexDateRange,
  ComplexDayBounds,
  ComplexPeriodKey,
  ComplexPeriodRange,
  TemporalContext,
} from './types';

function resolveStartOfDayUtcMs(ymd: string, timeZone: string): number {
  const conv = zonedDateTimeToUtcMs(ymd, '00:00', timeZone, {
    onNonexistent: 'next_valid',
    onAmbiguous: 'earlier',
    second: 0,
  });
  if (!conv.ok || conv.utcMs === null) {
    throw new Error(`No se pudo resolver el inicio del día "${ymd}" en "${timeZone}": ${conv.reason || 'error'}`);
  }
  return conv.utcMs;
}

/**
 * Devuelve los límites exactos en epoch UTC del día calendario `ymd` en la zona horaria del complejo:
 * `[startMs, endMs]` (00:00:00.000 .. 23:59:59.999 en `timeZone`), manejando días de 23h/25h por DST.
 */
export function getComplexDayBoundsUtcMs(
  ymd: string,
  context: TemporalContext = DEFAULT_COMPLEX_TIMEZONE
): ComplexDayBounds {
  const cleanYmd = typeof ymd === 'string' ? ymd.trim() : '';
  if (!isValidYmd(cleanYmd)) {
    throw new Error(`Fecha YYYY-MM-DD inválida para límites de día: "${String(ymd)}"`);
  }
  const timeZone = resolveTemporalTimeZone(context);
  const startMs = resolveStartOfDayUtcMs(cleanYmd, timeZone);
  const exclusiveEndMs = resolveStartOfDayUtcMs(addDaysToYmd(cleanYmd, 1), timeZone);
  return {
    ymd: cleanYmd,
    timeZone,
    startMs,
    endMs: exclusiveEndMs - 1,
    exclusiveEndMs,
  };
}

/**
 * Construye un rango inclusivo `[startYmd 00:00:00.000, endYmd 23:59:59.999]` en la zona horaria del complejo.
 */
export function getComplexDateRangeFromYmds(
  startYmd: string,
  endYmd: string,
  context: TemporalContext = DEFAULT_COMPLEX_TIMEZONE
): ComplexDateRange {
  const cleanStart = typeof startYmd === 'string' ? startYmd.trim() : '';
  const cleanEnd = typeof endYmd === 'string' ? endYmd.trim() : '';
  if (!isValidYmd(cleanStart) || !isValidYmd(cleanEnd)) {
    throw new Error(
      `Rango de fechas inválido (${cleanStart || 'vacío'} .. ${cleanEnd || 'vacío'}): se requiere YYYY-MM-DD.`
    );
  }
  if (cleanStart > cleanEnd) {
    throw new Error(`Rango de fechas invertido: ${cleanStart} es posterior a ${cleanEnd}.`);
  }

  const timeZone = resolveTemporalTimeZone(context);
  const startBounds = getComplexDayBoundsUtcMs(cleanStart, timeZone);
  const endBounds =
    cleanEnd === cleanStart
      ? startBounds
      : getComplexDayBoundsUtcMs(cleanEnd, timeZone);

  return {
    startYmd: cleanStart,
    endYmd: cleanEnd,
    timeZone,
    startMs: startBounds.startMs,
    endMs: endBounds.endMs,
    exclusiveEndMs: endBounds.exclusiveEndMs,
  };
}

/**
 * Evalúa si un valor temporal (instante real, datetime naive o fecha calendario pura)
 * pertenece al rango `[startMs, endMs]` dentro de la zona horaria del complejo.
 */
export function isInstantInComplexRange(
  value: unknown,
  range: Pick<ComplexDateRange, 'startMs' | 'endMs'> & Partial<Pick<ComplexDateRange, 'startYmd' | 'endYmd' | 'timeZone'>>,
  context?: TemporalContext
): boolean {
  if (!range || !Number.isFinite(range.startMs) || !Number.isFinite(range.endMs)) {
    return false;
  }
  const timeZone = resolveTemporalTimeZone(context ?? range.timeZone);
  const parsed = parseTemporalValue(value, timeZone);
  if (!parsed.valid) return false;

  if (parsed.utcMs !== null) {
    return parsed.utcMs >= range.startMs && parsed.utcMs <= range.endMs;
  }

  if (parsed.kind === 'calendar_date' && parsed.calendarDate) {
    if (range.startYmd && range.endYmd) {
      return parsed.calendarDate >= range.startYmd && parsed.calendarDate <= range.endYmd;
    }
    const anchorMs = calendarDateToAnchorUtcMs(parsed.calendarDate, timeZone, '12:00');
    return anchorMs !== null && anchorMs >= range.startMs && anchorMs <= range.endMs;
  }

  return false;
}

/**
 * Resuelve períodos operativos/financieros (`today`, `this_week`, `last_week`, `this_month`, `last_month`)
 * y su período comparable anterior estrictamente en la zona horaria del complejo.
 */
export function resolveComplexPeriodRange(
  period: ComplexPeriodKey,
  context: TemporalContext = DEFAULT_COMPLEX_TIMEZONE,
  nowMs: number = Date.now(),
  weekStartsOn: 0 | 1 = 1
): ComplexPeriodRange {
  const timeZone = resolveTemporalTimeZone(context);
  const todayYmd = getTodayYmdInTimeZone(timeZone, nowMs);

  if (period === 'today') {
    const yesterdayYmd = addDaysToYmd(todayYmd, -1);
    return {
      current: getComplexDateRangeFromYmds(todayYmd, todayYmd, timeZone),
      previous: getComplexDateRangeFromYmds(yesterdayYmd, yesterdayYmd, timeZone),
      compareLabel: 'ayer',
      timeZone,
    };
  }

  if (period === 'this_week') {
    const cur = getWeekBoundsYmd(todayYmd, weekStartsOn);
    const prev = getWeekBoundsYmd(addDaysToYmd(cur.startYmd, -1), weekStartsOn);
    return {
      current: getComplexDateRangeFromYmds(cur.startYmd, cur.endYmd, timeZone),
      previous: getComplexDateRangeFromYmds(prev.startYmd, prev.endYmd, timeZone),
      compareLabel: 'sem. ant.',
      timeZone,
    };
  }

  if (period === 'last_week') {
    const thisW = getWeekBoundsYmd(todayYmd, weekStartsOn);
    const cur = getWeekBoundsYmd(addDaysToYmd(thisW.startYmd, -1), weekStartsOn);
    const prev = getWeekBoundsYmd(addDaysToYmd(cur.startYmd, -1), weekStartsOn);
    return {
      current: getComplexDateRangeFromYmds(cur.startYmd, cur.endYmd, timeZone),
      previous: getComplexDateRangeFromYmds(prev.startYmd, prev.endYmd, timeZone),
      compareLabel: 'sem. ant.',
      timeZone,
    };
  }

  if (period === 'this_month') {
    const cur = getMonthBoundsYmd(todayYmd);
    const prev = getMonthBoundsYmd(addMonthsToYmd(cur.startYmd, -1));
    return {
      current: getComplexDateRangeFromYmds(cur.startYmd, cur.endYmd, timeZone),
      previous: getComplexDateRangeFromYmds(prev.startYmd, prev.endYmd, timeZone),
      compareLabel: 'mes ant.',
      timeZone,
    };
  }

  // 'last_month'
  const thisM = getMonthBoundsYmd(todayYmd);
  const cur = getMonthBoundsYmd(addMonthsToYmd(thisM.startYmd, -1));
  const prev = getMonthBoundsYmd(addMonthsToYmd(cur.startYmd, -1));
  return {
    current: getComplexDateRangeFromYmds(cur.startYmd, cur.endYmd, timeZone),
    previous: getComplexDateRangeFromYmds(prev.startYmd, prev.endYmd, timeZone),
    compareLabel: 'mes ant.',
    timeZone,
  };
}

/**
 * Construye de forma determinista el rango actual y el período comparable anterior
 * a partir de cadenas calendario "YYYY-MM-DD" en la zona horaria del complejo.
 */
export function resolveComplexYmdRangePeriod(
  startYmd: string,
  endYmd: string,
  mode: ComplexCustomPeriodMode = 'weekly',
  context: TemporalContext = DEFAULT_COMPLEX_TIMEZONE
): ComplexPeriodRange {
  const timeZone = resolveTemporalTimeZone(context);
  const current = getComplexDateRangeFromYmds(startYmd, endYmd, timeZone);

  if (mode === 'monthly') {
    const monthStart = getMonthBoundsYmd(current.startYmd).startYmd;
    const prev = getMonthBoundsYmd(addMonthsToYmd(monthStart, -1));
    return {
      current,
      previous: getComplexDateRangeFromYmds(prev.startYmd, prev.endYmd, timeZone),
      compareLabel: 'mes ant.',
      timeZone,
    };
  }

  if (mode === 'weekly') {
    const prevStart = addDaysToYmd(current.startYmd, -7);
    const prevEnd = addDaysToYmd(current.startYmd, -1);
    return {
      current,
      previous: getComplexDateRangeFromYmds(prevStart, prevEnd, timeZone),
      compareLabel: 'sem. ant.',
      timeZone,
    };
  }

  const spanDays = Math.max(1, diffCalendarDaysYmd(current.endYmd, current.startYmd) + 1);
  const prevEnd = addDaysToYmd(current.startYmd, -1);
  const prevStart = addDaysToYmd(prevEnd, -(spanDays - 1));
  return {
    current,
    previous: getComplexDateRangeFromYmds(prevStart, prevEnd, timeZone),
    compareLabel: 'per. ant.',
    timeZone,
  };
}
