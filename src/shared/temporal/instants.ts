import {
  DEFAULT_COMPLEX_TIMEZONE,
  isValidYmd,
  resolveTemporalTimeZone,
  utcMsToZonedParts,
  zonedDateTimeToUtcMs,
  type ZonedDateTimeConversionOptions,
} from './timezone';
import type { ParsedTemporalValue, TemporalContext } from './types';

export interface NaiveIsoDateTimeParts {
  ymd: string;
  hhmm: string;
  second: number;
}

export interface ParseTemporalOptions {
  onNonexistent?: ZonedDateTimeConversionOptions['onNonexistent'];
  onAmbiguous?: ZonedDateTimeConversionOptions['onAmbiguous'];
}

/**
 * Parsea un instante real en milisegundos UTC.
 * Acepta: number (epoch ms), Date, Firestore Timestamp ({ toMillis } o { toDate }),
 * objetos { seconds, nanoseconds } / { _seconds, _nanoseconds }, y strings ISO
 * únicamente cuando incluyen zona horaria explícita (Z o ±HH:MM).
 *
 * Nunca interpreta cadenas sin zona horaria ("YYYY-MM-DD" o ISO naive) usando la TZ del dispositivo.
 */
export function parseInstantMs(raw: unknown): number | null {
  if (raw === null || raw === undefined) return null;

  if (typeof raw === 'number') {
    return Number.isFinite(raw) ? raw : null;
  }

  if (raw instanceof Date) {
    const ms = raw.getTime();
    return Number.isFinite(ms) ? ms : null;
  }

  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return null;
    if (/(?:Z|[+-]\d{2}:?\d{2})$/i.test(trimmed)) {
      const ms = Date.parse(trimmed);
      return Number.isFinite(ms) ? ms : null;
    }
    return null;
  }

  if (typeof raw === 'object') {
    const obj = raw as {
      toMillis?: () => number;
      toDate?: () => Date;
      seconds?: number;
      nanoseconds?: number;
      _seconds?: number;
      _nanoseconds?: number;
    };
    if (typeof obj.toMillis === 'function') {
      try {
        const ms = obj.toMillis();
        return Number.isFinite(ms) ? ms : null;
      } catch {
        return null;
      }
    }
    if (typeof obj.toDate === 'function') {
      try {
        const dt = obj.toDate();
        if (dt instanceof Date) {
          const ms = dt.getTime();
          return Number.isFinite(ms) ? ms : null;
        }
      } catch {
        return null;
      }
    }
    const secs =
      typeof obj.seconds === 'number' && Number.isFinite(obj.seconds)
        ? obj.seconds
        : typeof obj._seconds === 'number' && Number.isFinite(obj._seconds)
          ? obj._seconds
          : null;
    if (secs !== null) {
      const rawNs =
        typeof obj.nanoseconds === 'number' && Number.isFinite(obj.nanoseconds)
          ? obj.nanoseconds
          : typeof obj._nanoseconds === 'number' && Number.isFinite(obj._nanoseconds)
            ? obj._nanoseconds
            : 0;
      return secs * 1000 + Math.floor(rawNs / 1_000_000);
    }
  }

  return null;
}

/**
 * Parsea una fecha-hora ISO sin sufijo de zona horaria ("YYYY-MM-DDTHH:mm[:ss]" o "YYYY-MM-DD HH:mm[:ss]")
 * sin depender de la zona horaria del dispositivo.
 */
export function parseNaiveIsoDateTime(raw: unknown): NaiveIsoDateTimeParts | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  const match = /^(\d{4}-\d{2}-\d{2})[T\s](\d{1,2}):(\d{2})(?::(\d{2}))?(?:\.\d+)?$/.exec(trimmed);
  if (!match) return null;

  const ymd = match[1];
  const hour = Number(match[2]);
  const minute = Number(match[3]);
  const second = match[4] !== undefined ? Number(match[4]) : 0;

  if (!isValidYmd(ymd)) return null;
  if (
    !Number.isInteger(hour) ||
    !Number.isInteger(minute) ||
    !Number.isInteger(second) ||
    hour < 0 ||
    hour > 23 ||
    minute < 0 ||
    minute > 59 ||
    second < 0 ||
    second > 59
  ) {
    return null;
  }

  return {
    ymd,
    hhmm: `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`,
    second,
  };
}

function makeInvalidParsedValue(timeZone: string): ParsedTemporalValue {
  return {
    valid: false,
    kind: 'invalid',
    timeZone,
    utcMs: null,
    calendarDate: null,
    clockTime: null,
    hasExplicitTime: false,
    hasExplicitOffset: false,
    parts: null,
  };
}

/**
 * Interpreta un valor temporal heterogéneo en la zona horaria del complejo,
 * distinguiendo explícitamente entre:
 * - `'instant'`: instante real en UTC (Date, Timestamp, epoch ms, ISO con Z/±HH:MM).
 * - `'naive_datetime'`: fecha-hora sin offset interpretada en la zona horaria del complejo.
 * - `'calendar_date'`: fecha calendario pura "YYYY-MM-DD" sin hora ni instante UTC (`utcMs: null`).
 * - `'invalid'`: valor vacío o no interpretable.
 */
export function parseTemporalValue(
  raw: unknown,
  context: TemporalContext = DEFAULT_COMPLEX_TIMEZONE,
  options: ParseTemporalOptions = {}
): ParsedTemporalValue {
  const timeZone = resolveTemporalTimeZone(context);
  if (raw === null || raw === undefined || raw === '') {
    return makeInvalidParsedValue(timeZone);
  }

  const instantMs = parseInstantMs(raw);
  if (instantMs !== null) {
    const parts = utcMsToZonedParts(instantMs, timeZone);
    return {
      valid: true,
      kind: 'instant',
      timeZone,
      utcMs: instantMs,
      calendarDate: parts.ymd,
      clockTime: parts.hhmm,
      hasExplicitTime: true,
      hasExplicitOffset: true,
      parts,
    };
  }

  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) {
      return makeInvalidParsedValue(timeZone);
    }

    if (isValidYmd(trimmed)) {
      return {
        valid: true,
        kind: 'calendar_date',
        timeZone,
        utcMs: null,
        calendarDate: trimmed,
        clockTime: null,
        hasExplicitTime: false,
        hasExplicitOffset: false,
        parts: null,
      };
    }

    const naive = parseNaiveIsoDateTime(trimmed);
    if (naive) {
      const conv = zonedDateTimeToUtcMs(naive.ymd, naive.hhmm, timeZone, {
        onNonexistent: options.onNonexistent ?? 'shift_forward',
        onAmbiguous: options.onAmbiguous ?? 'earlier',
        second: naive.second,
      });
      if (conv.ok && conv.utcMs !== null && conv.resolvedZonedParts) {
        return {
          valid: true,
          kind: 'naive_datetime',
          timeZone,
          utcMs: conv.utcMs,
          calendarDate: conv.resolvedZonedParts.ymd,
          clockTime: conv.resolvedZonedParts.hhmm,
          hasExplicitTime: true,
          hasExplicitOffset: false,
          parts: conv.resolvedZonedParts,
          dstStatus: conv.status === 'invalid_input' ? undefined : conv.status,
        };
      }
    }
  }

  return makeInvalidParsedValue(timeZone);
}

/**
 * Resuelve el primer candidato temporal válido en orden de prioridad bajo la zona horaria del complejo.
 */
export function resolveTemporalFromCandidates(
  candidates: ReadonlyArray<unknown>,
  context: TemporalContext = DEFAULT_COMPLEX_TIMEZONE,
  options: ParseTemporalOptions = {}
): ParsedTemporalValue {
  const timeZone = resolveTemporalTimeZone(context);
  for (const candidate of candidates) {
    const parsed = parseTemporalValue(candidate, timeZone, options);
    if (parsed.valid) {
      return parsed;
    }
  }
  return makeInvalidParsedValue(timeZone);
}

/**
 * Extrae la fecha calendario "YYYY-MM-DD" en la zona horaria del complejo.
 * - Si el valor es una fecha calendario pura ("YYYY-MM-DD"), la preserva intacta.
 * - Si el valor es un instante real o datetime naive, la proyecta a la TZ del complejo.
 */
export function extractCalendarYmdInTimeZone(
  raw: unknown,
  context: TemporalContext = DEFAULT_COMPLEX_TIMEZONE
): string | null {
  const parsed = parseTemporalValue(raw, context);
  return parsed.valid ? parsed.calendarDate : null;
}

/**
 * Convierte una fecha calendario pura "YYYY-MM-DD" a un instante ancla en UTC
 * dentro de la zona horaria del complejo (por defecto 12:00 hora del complejo).
 */
export function calendarDateToAnchorUtcMs(
  ymd: string,
  context: TemporalContext = DEFAULT_COMPLEX_TIMEZONE,
  hhmm: string = '12:00'
): number | null {
  if (!isValidYmd(ymd)) return null;
  const timeZone = resolveTemporalTimeZone(context);
  const conv = zonedDateTimeToUtcMs(ymd.trim(), hhmm, timeZone, {
    onNonexistent: 'shift_forward',
    onAmbiguous: 'earlier',
    second: 0,
  });
  return conv.ok ? conv.utcMs : null;
}

/**
 * Compara si dos valores temporales pertenecen al mismo día calendario en la zona horaria del complejo.
 */
export function isSameCalendarDayInTimeZone(
  a: unknown,
  b: unknown,
  context: TemporalContext = DEFAULT_COMPLEX_TIMEZONE
): boolean {
  const tz = resolveTemporalTimeZone(context);
  const ymdA = extractCalendarYmdInTimeZone(a, tz);
  const ymdB = extractCalendarYmdInTimeZone(b, tz);
  return Boolean(ymdA && ymdB && ymdA === ymdB);
}
