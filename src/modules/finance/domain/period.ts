/**
 * Funciones puras de dominio para resolución de períodos financieros,
 * parseo seguro de rangos YYYY-MM-DD, filtrado temporal y fechas locales.
 * Independiente de React y Firestore.
 */

import {
  differenceInCalendarDays,
  endOfDay,
  endOfMonth,
  endOfWeek,
  format,
  startOfDay,
  startOfMonth,
  startOfWeek,
  subDays,
  subMonths
} from 'date-fns';
import type {
  CustomPeriodMode,
  DateRange,
  DatedFinanceRecord,
  FinancePeriod,
  FinancePeriodOption,
  FinancePeriodRange,
  FinanceTrendResult,
  RawDateValue
} from '../types/finance.types';
import { parseFinanceDate } from './dateParsing';

const YMD_STRICT_REGEX = /^\d{4}-\d{2}-\d{2}$/;

export const FINANCE_PERIOD_OPTIONS: FinancePeriodOption[] = [
  { id: 'today', label: 'Hoy' },
  { id: 'this_week', label: 'Esta semana' },
  { id: 'last_week', label: 'Semana anterior' },
  { id: 'this_month', label: 'Este mes' },
  { id: 'last_month', label: 'Mes anterior' }
];

export function getPeriodRange(
  period: FinancePeriod,
  now = new Date()
): FinancePeriodRange {
  const tStart = startOfDay(now);
  const tEnd = endOfDay(now);

  if (period === 'today') {
    const yDate = subDays(now, 1);
    return {
      current: { start: tStart, end: tEnd },
      previous: { start: startOfDay(yDate), end: endOfDay(yDate) },
      compareLabel: 'ayer'
    };
  }
  if (period === 'this_week') {
    const cStart = startOfWeek(now, { weekStartsOn: 1 });
    const cEnd = endOfWeek(now, { weekStartsOn: 1 });
    const pRef = subDays(cStart, 1);
    return {
      current: { start: cStart, end: cEnd },
      previous: {
        start: startOfWeek(pRef, { weekStartsOn: 1 }),
        end: endOfWeek(pRef, { weekStartsOn: 1 })
      },
      compareLabel: 'sem. ant.'
    };
  }
  if (period === 'last_week') {
    const thisWStart = startOfWeek(now, { weekStartsOn: 1 });
    const lRef = subDays(thisWStart, 1);
    const cStart = startOfWeek(lRef, { weekStartsOn: 1 });
    const cEnd = endOfWeek(lRef, { weekStartsOn: 1 });
    const pRef = subDays(cStart, 1);
    return {
      current: { start: cStart, end: cEnd },
      previous: {
        start: startOfWeek(pRef, { weekStartsOn: 1 }),
        end: endOfWeek(pRef, { weekStartsOn: 1 })
      },
      compareLabel: 'sem. ant.'
    };
  }
  if (period === 'this_month') {
    const cStart = startOfMonth(now);
    const cEnd = endOfMonth(now);
    const pRef = subMonths(cStart, 1);
    return {
      current: { start: cStart, end: cEnd },
      previous: { start: startOfMonth(pRef), end: endOfMonth(pRef) },
      compareLabel: 'mes ant.'
    };
  }
  // 'last_month'
  const thisMStart = startOfMonth(now);
  const lRef = subMonths(thisMStart, 1);
  const cStart = startOfMonth(lRef);
  const cEnd = endOfMonth(lRef);
  const pRef = subMonths(cStart, 1);
  return {
    current: { start: cStart, end: cEnd },
    previous: { start: startOfMonth(pRef), end: endOfMonth(pRef) },
    compareLabel: 'mes ant.'
  };
}

/**
 * Construye de forma determinista el rango actual y el período comparable anterior
 * a partir de cadenas calendario "YYYY-MM-DD" en hora local.
 *
 * Modos:
 * - 'weekly': período anterior = 7 días inmediatamente anteriores a startDateStr.
 * - 'monthly': período anterior = mes calendario completo previo al mes de startDateStr.
 * - 'custom': período anterior = bloque contiguo de igual cantidad de días calendario
 *   finalizado el día previo a startDateStr.
 */
export function parseYmdRangeToPeriod(
  startDateStr: string,
  endDateStr: string,
  mode: CustomPeriodMode = 'weekly'
): FinancePeriodRange {
  const cleanStart = typeof startDateStr === 'string' ? startDateStr.trim() : '';
  const cleanEnd = typeof endDateStr === 'string' ? endDateStr.trim() : '';

  if (!YMD_STRICT_REGEX.test(cleanStart) || !YMD_STRICT_REGEX.test(cleanEnd)) {
    throw new Error(
      `Rango de fechas inválido (${cleanStart || 'vacío'} .. ${cleanEnd || 'vacío'}): se requiere formato YYYY-MM-DD.`
    );
  }

  const parsedStart = parseFinanceDate(cleanStart);
  const parsedEnd = parseFinanceDate(cleanEnd);

  if (!parsedStart || !parsedEnd) {
    throw new Error(
      `Fecha calendario inexistente en rango (${cleanStart} .. ${cleanEnd}).`
    );
  }

  const curStart = startOfDay(parsedStart.date);
  const curEnd = endOfDay(parsedEnd.date);

  if (curStart.getTime() > curEnd.getTime()) {
    throw new Error(
      `Rango de fechas invertido: ${cleanStart} es posterior a ${cleanEnd}.`
    );
  }

  if (mode === 'monthly') {
    const prevMonthRef = subMonths(curStart, 1);
    return {
      current: { start: curStart, end: curEnd },
      previous: {
        start: startOfMonth(prevMonthRef),
        end: endOfMonth(prevMonthRef)
      },
      compareLabel: 'mes ant.'
    };
  }

  if (mode === 'weekly') {
    return {
      current: { start: curStart, end: curEnd },
      previous: {
        start: startOfDay(subDays(curStart, 7)),
        end: endOfDay(subDays(curStart, 1))
      },
      compareLabel: 'sem. ant.'
    };
  }

  // 'custom': ventana inmediatamente anterior con exactamente la misma cantidad de días calendario
  const spanDays = Math.max(1, differenceInCalendarDays(curEnd, curStart) + 1);
  const prevEnd = endOfDay(subDays(curStart, 1));
  const prevStart = startOfDay(subDays(prevEnd, spanDays - 1));
  return {
    current: { start: curStart, end: curEnd },
    previous: { start: prevStart, end: prevEnd },
    compareLabel: 'per. ant.'
  };
}

/**
 * Filtra registros normalizados dentro de los límites inclusivos [start, end].
 * Excluye registros sin fecha válida (`date === null` o `hasValidDate === false`).
 */
export function filterByDateRange<T extends DatedFinanceRecord>(
  records: ReadonlyArray<T>,
  range: DateRange
): T[] {
  const startMs = range.start.getTime();
  const endMs = range.end.getTime();
  if (Number.isNaN(startMs) || Number.isNaN(endMs)) return [];

  return records.filter((record) => {
    if (!record || record.hasValidDate === false || !record.date) return false;
    const t = record.date.getTime();
    if (Number.isNaN(t)) return false;
    return t >= startMs && t <= endMs;
  });
}

/**
 * Extrae la fecha calendario local "YYYY-MM-DD" sin usar `toISOString().split('T')[0]`
 * para evitar corrimientos de día en horarios nocturnos (ej. 22:30 UTC-3).
 */
export function extractLocalYmd(value: RawDateValue): string | null {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (YMD_STRICT_REGEX.test(trimmed)) {
      const validYmd = parseFinanceDate(trimmed);
      return validYmd ? trimmed : null;
    }
  }

  const parsed = parseFinanceDate(value);
  if (!parsed) return null;
  return format(parsed.date, 'yyyy-MM-dd');
}

export function computeTrend(current: number, previous: number): FinanceTrendResult {
  if (previous === 0) {
    if (current > 0) return { pct: '+100%', isUp: true, rawPct: 100 };
    return { pct: '+0%', isUp: true, rawPct: 0 };
  }
  const pctNum = Math.round(((current - previous) / previous) * 100);
  if (pctNum >= 0) {
    return { pct: `+${pctNum}%`, isUp: true, rawPct: pctNum };
  }
  return { pct: `${pctNum}%`, isUp: false, rawPct: pctNum };
}
