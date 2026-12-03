/**
 * Funciones puras de dominio para resolución de períodos financieros,
 * parseo seguro de rangos YYYY-MM-DD, filtrado temporal y fechas calendario del complejo.
 * Delegado a `src/shared/temporal/` para evitar dependencias de la zona horaria del dispositivo.
 */

import {
  DEFAULT_COMPLEX_TIMEZONE,
  extractCalendarYmdInTimeZone,
  resolveComplexPeriodRange,
  resolveComplexYmdRangePeriod,
  resolveTemporalTimeZone,
  type TemporalContext
} from '../../../shared/temporal';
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

export const FINANCE_PERIOD_OPTIONS: FinancePeriodOption[] = [
  { id: 'today', label: 'Hoy' },
  { id: 'this_week', label: 'Esta semana' },
  { id: 'last_week', label: 'Semana anterior' },
  { id: 'this_month', label: 'Este mes' },
  { id: 'last_month', label: 'Mes anterior' }
];

export function getPeriodRange(
  period: FinancePeriod,
  now = new Date(),
  context: TemporalContext = DEFAULT_COMPLEX_TIMEZONE
): FinancePeriodRange {
  const tz = resolveTemporalTimeZone(context);
  const nowMs = now instanceof Date && !Number.isNaN(now.getTime()) ? now.getTime() : Date.now();
  const resolved = resolveComplexPeriodRange(period, tz, nowMs, 1);

  return {
    current: {
      start: new Date(resolved.current.startMs),
      end: new Date(resolved.current.endMs)
    },
    previous: {
      start: new Date(resolved.previous.startMs),
      end: new Date(resolved.previous.endMs)
    },
    compareLabel: resolved.compareLabel
  };
}

/**
 * Construye de forma determinista el rango actual y el período comparable anterior
 * a partir de cadenas calendario "YYYY-MM-DD" en la zona horaria del complejo.
 */
export function parseYmdRangeToPeriod(
  startDateStr: string,
  endDateStr: string,
  mode: CustomPeriodMode = 'weekly',
  context: TemporalContext = DEFAULT_COMPLEX_TIMEZONE
): FinancePeriodRange {
  const tz = resolveTemporalTimeZone(context);
  const resolved = resolveComplexYmdRangePeriod(startDateStr, endDateStr, mode, tz);

  return {
    current: {
      start: new Date(resolved.current.startMs),
      end: new Date(resolved.current.endMs)
    },
    previous: {
      start: new Date(resolved.previous.startMs),
      end: new Date(resolved.previous.endMs)
    },
    compareLabel: resolved.compareLabel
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
 * Extrae la fecha calendario "YYYY-MM-DD" en la zona horaria del complejo.
 */
export function extractLocalYmd(
  value: RawDateValue,
  context: TemporalContext = DEFAULT_COMPLEX_TIMEZONE
): string | null {
  return extractCalendarYmdInTimeZone(value, context);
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
