import type {
  LocalToUtcAmbiguousStrategy,
  LocalToUtcGapStrategy,
  WeekdayKey,
  ZonedDateTimeParts,
  ZonedToUtcResult,
} from './types';

export const DEFAULT_COMPLEX_TIMEZONE = 'America/Argentina/Buenos_Aires';

const WEEKDAY_BY_JS_DAY: readonly WeekdayKey[] = [
  'domingo',
  'lunes',
  'martes',
  'miercoles',
  'jueves',
  'viernes',
  'sabado',
];

const formatterCache = new Map<string, Intl.DateTimeFormat>();

function getPartsFormatter(timeZone: string): Intl.DateTimeFormat {
  let cached = formatterCache.get(timeZone);
  if (!cached) {
    cached = new Intl.DateTimeFormat('en-CA', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
    });
    formatterCache.set(timeZone, cached);
  }
  return cached;
}

export function isValidTimeZone(timeZone: unknown): timeZone is string {
  if (typeof timeZone !== 'string') return false;
  const trimmed = timeZone.trim();
  if (!trimmed) return false;
  try {
    getPartsFormatter(trimmed);
    return true;
  } catch {
    return false;
  }
}

export function resolveComplexTimeZone(rawTimeZone?: unknown): string {
  if (typeof rawTimeZone === 'string') {
    const trimmed = rawTimeZone.trim();
    if (trimmed && isValidTimeZone(trimmed)) {
      return trimmed;
    }
  }
  return DEFAULT_COMPLEX_TIMEZONE;
}

export function isValidYmd(ymd: unknown): ymd is string {
  if (typeof ymd !== 'string') return false;
  const trimmed = ymd.trim();
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(trimmed);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  const dt = new Date(Date.UTC(year, month - 1, day));
  return (
    dt.getUTCFullYear() === year &&
    dt.getUTCMonth() === month - 1 &&
    dt.getUTCDate() === day
  );
}

export function parseYmdParts(
  ymd: string
): { year: number; month: number; day: number } | null {
  if (!isValidYmd(ymd)) return null;
  const [y, m, d] = ymd.trim().split('-').map(Number);
  return { year: y, month: m, day: d };
}

export function formatYmd(year: number, month: number, day: number): string {
  const yyyy = String(year).padStart(4, '0');
  const mm = String(month).padStart(2, '0');
  const dd = String(day).padStart(2, '0');
  return `${yyyy}-${mm}-${dd}`;
}

export function addDaysToYmd(ymd: string, deltaDays: number): string {
  const parts = parseYmdParts(ymd);
  if (!parts) {
    throw new Error(`Fecha YYYY-MM-DD inválida: "${ymd}"`);
  }
  const dt = new Date(Date.UTC(parts.year, parts.month - 1, parts.day + deltaDays));
  return formatYmd(dt.getUTCFullYear(), dt.getUTCMonth() + 1, dt.getUTCDate());
}

export function compareYmd(a: string, b: string): -1 | 0 | 1 {
  if (a === b) return 0;
  return a < b ? -1 : 1;
}

export function getWeekdayIndexFromYmd(ymd: string): number {
  const parts = parseYmdParts(ymd);
  if (!parts) {
    throw new Error(`Fecha YYYY-MM-DD inválida: "${ymd}"`);
  }
  return new Date(Date.UTC(parts.year, parts.month - 1, parts.day)).getUTCDay();
}

export function getWeekdayKeyFromYmd(ymd: string): WeekdayKey {
  return WEEKDAY_BY_JS_DAY[getWeekdayIndexFromYmd(ymd)];
}

export function resolveTemporalTimeZone(context?: unknown): string {
  if (!context) return DEFAULT_COMPLEX_TIMEZONE;
  if (typeof context === 'string') {
    return resolveComplexTimeZone(context);
  }
  if (typeof context === 'object') {
    const obj = context as {
      timeZone?: unknown;
      schedule?: { timeZone?: unknown } | null;
    };
    if (typeof obj.timeZone === 'string' && obj.timeZone.trim()) {
      return resolveComplexTimeZone(obj.timeZone);
    }
    if (obj.schedule && typeof obj.schedule === 'object' && typeof obj.schedule.timeZone === 'string') {
      return resolveComplexTimeZone(obj.schedule.timeZone);
    }
  }
  return DEFAULT_COMPLEX_TIMEZONE;
}

export function getDaysInMonth(year: number, month: number): number {
  if (!Number.isInteger(year) || !Number.isInteger(month) || month < 1 || month > 12) {
    throw new Error(`Año o mes inválido: ${year}-${month}`);
  }
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

export function addMonthsToYmd(ymd: string, deltaMonths: number): string {
  const parts = parseYmdParts(ymd);
  if (!parts) {
    throw new Error(`Fecha YYYY-MM-DD inválida: "${ymd}"`);
  }
  if (!Number.isInteger(deltaMonths)) {
    throw new Error(`deltaMonths debe ser entero: ${deltaMonths}`);
  }
  const zeroBasedMonth = parts.month - 1 + deltaMonths;
  const targetYear = parts.year + Math.floor(zeroBasedMonth / 12);
  const targetMonth = (((zeroBasedMonth % 12) + 12) % 12) + 1;
  const maxDay = getDaysInMonth(targetYear, targetMonth);
  const clampedDay = Math.min(parts.day, maxDay);
  return formatYmd(targetYear, targetMonth, clampedDay);
}

export function diffCalendarDaysYmd(targetYmd: string, baseYmd: string): number {
  const a = parseYmdParts(targetYmd);
  const b = parseYmdParts(baseYmd);
  if (!a || !b) {
    throw new Error(`Fechas YYYY-MM-DD inválidas para diferencia: "${targetYmd}" vs "${baseYmd}"`);
  }
  const aMs = Date.UTC(a.year, a.month - 1, a.day);
  const bMs = Date.UTC(b.year, b.month - 1, b.day);
  return Math.round((aMs - bMs) / 86_400_000);
}

export function getWeekBoundsYmd(
  ymd: string,
  weekStartsOn: 0 | 1 = 1
): { startYmd: string; endYmd: string } {
  const jsDay = getWeekdayIndexFromYmd(ymd);
  const diff = (jsDay - weekStartsOn + 7) % 7;
  const startYmd = addDaysToYmd(ymd, -diff);
  const endYmd = addDaysToYmd(startYmd, 6);
  return { startYmd, endYmd };
}

export function getMonthBoundsYmd(ymd: string): { startYmd: string; endYmd: string } {
  const parts = parseYmdParts(ymd);
  if (!parts) {
    throw new Error(`Fecha YYYY-MM-DD inválida: "${ymd}"`);
  }
  const lastDay = getDaysInMonth(parts.year, parts.month);
  return {
    startYmd: formatYmd(parts.year, parts.month, 1),
    endYmd: formatYmd(parts.year, parts.month, lastDay),
  };
}

export function eachYmdInRange(startYmd: string, endYmd: string): string[] {
  if (!isValidYmd(startYmd) || !isValidYmd(endYmd) || startYmd > endYmd) {
    return [];
  }
  const totalDays = diffCalendarDaysYmd(endYmd, startYmd);
  if (totalDays > 3660) {
    throw new Error(`Rango de días calendario excesivo (${totalDays} días): ${startYmd}..${endYmd}`);
  }
  const result: string[] = [];
  let cursor = startYmd;
  for (let i = 0; i <= totalDays; i += 1) {
    result.push(cursor);
    if (cursor === endYmd) break;
    cursor = addDaysToYmd(cursor, 1);
  }
  return result;
}

export function utcMsToZonedParts(
  utcMs: number,
  timeZone: string = DEFAULT_COMPLEX_TIMEZONE
): ZonedDateTimeParts {
  if (!Number.isFinite(utcMs)) {
    throw new Error(`Instante UTC inválido: ${utcMs}`);
  }
  const tz = resolveComplexTimeZone(timeZone);
  const formatter = getPartsFormatter(tz);
  const parts = formatter.formatToParts(new Date(utcMs));

  let year = 0;
  let month = 0;
  let day = 0;
  let hour = 0;
  let minute = 0;
  let second = 0;

  for (const part of parts) {
    if (part.type === 'year') year = Number(part.value);
    else if (part.type === 'month') month = Number(part.value);
    else if (part.type === 'day') day = Number(part.value);
    else if (part.type === 'hour') hour = Number(part.value) % 24;
    else if (part.type === 'minute') minute = Number(part.value);
    else if (part.type === 'second') second = Number(part.value);
  }

  return {
    year,
    month,
    day,
    hour,
    minute,
    second,
    ymd: formatYmd(year, month, day),
    hhmm: `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`,
  };
}

export function getCalendarDateFromInstant(
  utcMs: number,
  timeZone: string = DEFAULT_COMPLEX_TIMEZONE
): string {
  return utcMsToZonedParts(utcMs, timeZone).ymd;
}

export function getTodayYmdInTimeZone(
  timeZone: string = DEFAULT_COMPLEX_TIMEZONE,
  nowMs: number = Date.now()
): string {
  return getCalendarDateFromInstant(nowMs, timeZone);
}

export function getComplexNowParts(
  context?: unknown,
  nowMs: number = Date.now()
): ZonedDateTimeParts {
  return utcMsToZonedParts(nowMs, resolveTemporalTimeZone(context));
}

function getTimeZoneOffsetMsAtUtc(utcMs: number, timeZone: string): number {
  const secMs = Math.floor(utcMs / 1000) * 1000;
  const p = utcMsToZonedParts(secMs, timeZone);
  const wallAsUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  return wallAsUtc - secMs;
}

function matchesWallClock(
  parts: ZonedDateTimeParts,
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  second: number
): boolean {
  return (
    parts.year === year &&
    parts.month === month &&
    parts.day === day &&
    parts.hour === hour &&
    parts.minute === minute &&
    parts.second === second
  );
}

function findTransitionInstantMs(loMs: number, hiMs: number, timeZone: string): number {
  let low = Math.floor(loMs / 1000) * 1000;
  let high = Math.floor(hiMs / 1000) * 1000;
  const loOffset = getTimeZoneOffsetMsAtUtc(low, timeZone);
  while (high - low > 1000) {
    const mid = Math.floor((low + high) / 2000) * 1000;
    if (getTimeZoneOffsetMsAtUtc(mid, timeZone) === loOffset) {
      low = mid;
    } else {
      high = mid;
    }
  }
  return high;
}

export interface ZonedDateTimeConversionOptions {
  onNonexistent?: LocalToUtcGapStrategy;
  onAmbiguous?: LocalToUtcAmbiguousStrategy;
  second?: number;
}

export function zonedDateTimeToUtcMs(
  ymd: string,
  hhmm: string,
  timeZone: string = DEFAULT_COMPLEX_TIMEZONE,
  options: ZonedDateTimeConversionOptions = {}
): ZonedToUtcResult {
  const dateParts = parseYmdParts(ymd);
  if (!dateParts) {
    return {
      ok: false,
      utcMs: null,
      status: 'invalid_input',
      isAmbiguous: false,
      isNonexistent: false,
      reason: `Fecha YYYY-MM-DD inválida: "${ymd}"`,
    };
  }

  const timeMatch = /^(\d{1,2}):(\d{2})(?::(\d{2}))?$/.exec(String(hhmm || '').trim());
  if (!timeMatch) {
    return {
      ok: false,
      utcMs: null,
      status: 'invalid_input',
      isAmbiguous: false,
      isNonexistent: false,
      reason: `Hora HH:mm inválida: "${hhmm}"`,
    };
  }

  const hour = Number(timeMatch[1]);
  const minute = Number(timeMatch[2]);
  const second = options.second ?? (timeMatch[3] !== undefined ? Number(timeMatch[3]) : 0);

  if (hour < 0 || hour > 23 || minute < 0 || minute > 59 || second < 0 || second > 59) {
    return {
      ok: false,
      utcMs: null,
      status: 'invalid_input',
      isAmbiguous: false,
      isNonexistent: false,
      reason: `Componentes horarios fuera de rango: "${hhmm}"`,
    };
  }

  if (!isValidTimeZone(timeZone)) {
    return {
      ok: false,
      utcMs: null,
      status: 'invalid_input',
      isAmbiguous: false,
      isNonexistent: false,
      reason: `Zona horaria IANA inválida: "${timeZone}"`,
    };
  }

  const tz = timeZone.trim();
  const { year, month, day } = dateParts;
  const targetWallAsUtc = Date.UTC(year, month - 1, day, hour, minute, second);
  const approxUtc = targetWallAsUtc - getTimeZoneOffsetMsAtUtc(targetWallAsUtc, tz);

  // Sondeo simétrico de ±4h alrededor de approxUtc para capturar transiciones DST
  const probeOffsets = new Set<number>();
  for (const deltaHours of [-4, -2, -1, 0, 1, 2, 4]) {
    probeOffsets.add(getTimeZoneOffsetMsAtUtc(approxUtc + deltaHours * 3_600_000, tz));
  }

  const exactMatches: number[] = [];
  for (const offsetMs of probeOffsets) {
    const candidateUtc = targetWallAsUtc - offsetMs;
    const parts = utcMsToZonedParts(candidateUtc, tz);
    if (matchesWallClock(parts, year, month, day, hour, minute, second)) {
      exactMatches.push(candidateUtc);
    }
  }

  const uniqueMatches = Array.from(new Set(exactMatches)).sort((a, b) => a - b);

  if (uniqueMatches.length === 1) {
    const utcMs = uniqueMatches[0];
    return {
      ok: true,
      utcMs,
      status: 'exact',
      isAmbiguous: false,
      isNonexistent: false,
      resolvedZonedParts: utcMsToZonedParts(utcMs, tz),
    };
  }

  if (uniqueMatches.length > 1) {
    const onAmbiguous: LocalToUtcAmbiguousStrategy = options.onAmbiguous ?? 'earlier';
    if (onAmbiguous === 'reject') {
      return {
        ok: false,
        utcMs: null,
        status: 'ambiguous',
        isAmbiguous: true,
        isNonexistent: false,
        candidateUtcMs: uniqueMatches,
        reason: `Hora local ambigua por cambio de horario (${ymd} ${hhmm} en ${tz})`,
      };
    }

    const chosenMs =
      onAmbiguous === 'later'
        ? uniqueMatches[uniqueMatches.length - 1]
        : uniqueMatches[0];

    return {
      ok: true,
      utcMs: chosenMs,
      status: 'ambiguous',
      isAmbiguous: true,
      isNonexistent: false,
      candidateUtcMs: uniqueMatches,
      resolvedZonedParts: utcMsToZonedParts(chosenMs, tz),
    };
  }

  // uniqueMatches.length === 0 => hora local inexistente (salto adelante DST)
  const onNonexistent: LocalToUtcGapStrategy = options.onNonexistent ?? 'reject';
  if (onNonexistent === 'reject') {
    return {
      ok: false,
      utcMs: null,
      status: 'nonexistent',
      isAmbiguous: false,
      isNonexistent: true,
      reason: `Hora local inexistente por cambio de horario (${ymd} ${hhmm} en ${tz})`,
    };
  }

  const loProbe = approxUtc - 4 * 3_600_000;
  const hiProbe = approxUtc + 4 * 3_600_000;
  const preGapOffset = getTimeZoneOffsetMsAtUtc(loProbe, tz);
  const postGapOffset = getTimeZoneOffsetMsAtUtc(hiProbe, tz);

  let resolvedMs: number;
  if (onNonexistent === 'next_valid' && preGapOffset !== postGapOffset) {
    resolvedMs = findTransitionInstantMs(loProbe, hiProbe, tz);
  } else {
    resolvedMs = targetWallAsUtc - preGapOffset;
  }

  return {
    ok: true,
    utcMs: resolvedMs,
    status: 'nonexistent',
    isAmbiguous: false,
    isNonexistent: true,
    resolvedZonedParts: utcMsToZonedParts(resolvedMs, tz),
  };
}

export function getCalendarDatesInRange(
  startAtMs: number,
  endAtMs: number,
  timeZone: string = DEFAULT_COMPLEX_TIMEZONE
): string[] {
  if (!Number.isFinite(startAtMs) || !Number.isFinite(endAtMs)) return [];
  const tz = resolveComplexTimeZone(timeZone);
  const startYmd = getCalendarDateFromInstant(startAtMs, tz);
  if (endAtMs <= startAtMs) {
    return [startYmd];
  }
  const endInclusiveYmd = getCalendarDateFromInstant(endAtMs - 1, tz);
  const result: string[] = [];
  let cursor = startYmd;
  let guard = 0;
  while (cursor <= endInclusiveYmd && guard < 366) {
    result.push(cursor);
    if (cursor === endInclusiveYmd) break;
    cursor = addDaysToYmd(cursor, 1);
    guard += 1;
  }
  return result;
}
