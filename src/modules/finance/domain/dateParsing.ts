/**
 * Parser puro y determinista de fechas para el módulo de Finanzas.
 * Delegado a la infraestructura temporal compartida (`src/shared/temporal/`)
 * para garantizar que todas las fechas se interpreten en la zona horaria del complejo.
 */

import {
  calendarDateToAnchorUtcMs,
  DEFAULT_COMPLEX_TIMEZONE,
  isValidYmd,
  parseTemporalValue,
  resolveTemporalTimeZone,
  type TemporalContext
} from '../../../shared/temporal';
import type {
  ParsedFinanceDate,
  RawDateValue,
  ResolvedFinanceDate
} from '../types/finance.types';

export function parseFinanceDate(
  val: RawDateValue,
  context: TemporalContext = DEFAULT_COMPLEX_TIMEZONE
): ParsedFinanceDate | null {
  if (val === null || val === undefined || val === '') return null;

  const tz = resolveTemporalTimeZone(context);
  const parsed = parseTemporalValue(val, tz);
  if (!parsed.valid) return null;

  if (parsed.kind === 'calendar_date' && parsed.calendarDate) {
    const anchorMs = calendarDateToAnchorUtcMs(parsed.calendarDate, tz, '12:00');
    if (anchorMs === null) return null;
    return {
      date: new Date(anchorMs),
      hasExplicitTime: false
    };
  }

  if (parsed.utcMs === null) return null;
  return {
    date: new Date(parsed.utcMs),
    hasExplicitTime: parsed.hasExplicitTime
  };
}

export function resolveFinanceDateFromCandidates(
  candidates: ReadonlyArray<RawDateValue>,
  context: TemporalContext = DEFAULT_COMPLEX_TIMEZONE
): ResolvedFinanceDate {
  const tz = resolveTemporalTimeZone(context);
  for (const candidate of candidates) {
    const parsed = parseFinanceDate(candidate, tz);
    if (parsed) {
      return {
        date: parsed.date,
        hasValidDate: true,
        hasExplicitTime: parsed.hasExplicitTime
      };
    }
  }

  return {
    date: null,
    hasValidDate: false,
    hasExplicitTime: false
  };
}

export function extractYmdDatePart(val: RawDateValue): string | null {
  if (typeof val === 'string') {
    const raw = val.trim();
    if (!raw) return null;
    if (isValidYmd(raw)) return raw;
    const tPart = val.trim().split('T')[0];
    if (tPart && isValidYmd(tPart)) return tPart;
  }
  return null;
}
