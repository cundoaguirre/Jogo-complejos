import {
  addDaysToYmd,
  DEFAULT_COMPLEX_TIMEZONE,
  getCalendarDatesInRange,
  getWeekdayKeyFromYmd,
  isValidTimeZone,
  isValidYmd,
  resolveComplexTimeZone,
  zonedDateTimeToUtcMs,
  type ZonedDateTimeConversionOptions,
} from './timezone';
import {
  WEEKDAY_KEYS,
  type DayScheduleERP,
  type DayScheduleSaaS,
  type NormalizedComplexSchedule,
  type NormalizedDaySchedule,
  type OperationalWindow,
  type ScheduleSourceFormat,
  type ScheduleValidationIssue,
  type ScheduleValidationResult,
  type WeekdayKey,
  type WeekdayMeta,
} from './types';

export const UNIFIED_DAYS: readonly WeekdayMeta[] = [
  { key: 'lunes', label: 'Lunes', jsDay: 1 },
  { key: 'martes', label: 'Martes', jsDay: 2 },
  { key: 'miercoles', label: 'Miércoles', jsDay: 3 },
  { key: 'jueves', label: 'Jueves', jsDay: 4 },
  { key: 'viernes', label: 'Viernes', jsDay: 5 },
  { key: 'sabado', label: 'Sábado', jsDay: 6 },
  { key: 'domingo', label: 'Domingo', jsDay: 0 },
] as const;

export const DEFAULT_OPEN_TIME = '14:00';
export const DEFAULT_CLOSE_TIME = '00:00';

export const DEFAULT_WEEKLY_HOURS: DayScheduleSaaS[] = UNIFIED_DAYS.map((d) => ({
  day: d.label,
  open: true,
  start: DEFAULT_OPEN_TIME,
  end: DEFAULT_CLOSE_TIME,
}));

export interface ParsedClockTime {
  ok: true;
  hhmm: string;
  rawHhmm: string;
  minutesFromMidnight: number;
  is2400: boolean;
}

export interface InvalidClockTime {
  ok: false;
  reason: string;
}

export function parseClockTime(raw: unknown): ParsedClockTime | InvalidClockTime {
  if (typeof raw !== 'string') {
    return { ok: false, reason: 'El horario debe ser una cadena HH:mm.' };
  }
  const clean = raw.trim();
  if (!clean) {
    return { ok: false, reason: 'El horario está vacío.' };
  }
  const match = /^(\d{1,2}):(\d{2})(?::(\d{2}))?$/.exec(clean);
  if (!match) {
    return { ok: false, reason: `Formato horario inválido: "${clean}".` };
  }
  const h = Number(match[1]);
  const m = Number(match[2]);
  const s = match[3] !== undefined ? Number(match[3]) : 0;

  if (!Number.isInteger(h) || !Number.isInteger(m) || !Number.isInteger(s)) {
    return { ok: false, reason: `Formato horario inválido: "${clean}".` };
  }
  if (s < 0 || s > 59) {
    return { ok: false, reason: `Segundos fuera de rango: "${clean}".` };
  }
  if (h === 24 && m === 0 && s === 0) {
    return {
      ok: true,
      hhmm: '00:00',
      rawHhmm: '24:00',
      minutesFromMidnight: 1440,
      is2400: true,
    };
  }
  if (h < 0 || h > 23 || m < 0 || m > 59) {
    return { ok: false, reason: `Hora fuera de rango: "${clean}".` };
  }
  const formatted = `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
  return {
    ok: true,
    hhmm: formatted,
    rawHhmm: formatted,
    minutesFromMidnight: h * 60 + m,
    is2400: false,
  };
}

export function parseTimeToMinutesStrict(raw: unknown): number | null {
  const parsed = parseClockTime(raw);
  return parsed.ok ? parsed.minutesFromMidnight : null;
}

export function timeToMinutes(timeStr: string): number {
  const parsed = parseClockTime(timeStr);
  return parsed.ok ? parsed.minutesFromMidnight : 0;
}

export function resolveCloseTimeMinutes(closeStr: unknown): number | null {
  const parsed = parseClockTime(closeStr);
  if (!parsed.ok) return null;
  if (parsed.minutesFromMidnight === 0 || parsed.is2400) {
    return 1440;
  }
  return parsed.minutesFromMidnight;
}

/**
 * Determina si una franja horaria cruza la medianoche hacia el día calendario siguiente.
 * - "14:00" -> "00:00" o "24:00" NO cruza medianoche (cierra exactamente a fin del día, 1440 min).
 * - "14:00" -> "14:00" NO cruza medianoche (franja inválida con apertura == cierre).
 * - "14:00" -> "02:00" SÍ cruza medianoche (0 < close < open).
 */
export function doesCrossMidnightReal(open: string, close: string): boolean {
  const openParsed = parseClockTime(open);
  const closeParsed = parseClockTime(close);
  if (!openParsed.ok || !closeParsed.ok) return false;
  if (openParsed.is2400) return false;

  const closeMin = resolveCloseTimeMinutes(close);
  if (closeMin === null || closeMin === 1440) return false;
  if (closeMin === openParsed.minutesFromMidnight) return false;

  return closeMin < openParsed.minutesFromMidnight;
}

export function normalizeDayKey(rawDay: string): WeekdayKey | null {
  if (!rawDay || typeof rawDay !== 'string') return null;
  const s = rawDay
    .toLowerCase()
    .trim()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '');

  if (s.startsWith('lun')) return 'lunes';
  if (s.startsWith('mar')) return 'martes';
  if (s.startsWith('mie')) return 'miercoles';
  if (s.startsWith('jue')) return 'jueves';
  if (s.startsWith('vie')) return 'viernes';
  if (s.startsWith('sab')) return 'sabado';
  if (s.startsWith('dom')) return 'domingo';
  return null;
}

function getWeekdayLabel(key: WeekdayKey): string {
  return UNIFIED_DAYS.find((d) => d.key === key)?.label ?? key;
}

function parseTimestampMs(raw: unknown): number | null {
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
    const ms = Date.parse(trimmed);
    return Number.isFinite(ms) ? ms : null;
  }
  if (typeof raw === 'object') {
    const obj = raw as { toMillis?: () => number; seconds?: number; nanoseconds?: number };
    if (typeof obj.toMillis === 'function') {
      const ms = obj.toMillis();
      return Number.isFinite(ms) ? ms : null;
    }
    if (typeof obj.seconds === 'number' && Number.isFinite(obj.seconds)) {
      const ns = typeof obj.nanoseconds === 'number' && Number.isFinite(obj.nanoseconds) ? obj.nanoseconds : 0;
      return obj.seconds * 1000 + Math.floor(ns / 1_000_000);
    }
  }
  return null;
}

function extractRawOpenStr(entry: any): unknown {
  if (!entry || typeof entry !== 'object') return DEFAULT_OPEN_TIME;
  if ('start' in entry && entry.start !== undefined) return entry.start;
  if ('openTime' in entry && entry.openTime !== undefined) return entry.openTime;
  if (typeof entry.open === 'string') return entry.open;
  if ('openingTime' in entry && entry.openingTime !== undefined) return entry.openingTime;
  return DEFAULT_OPEN_TIME;
}

function extractRawCloseStr(entry: any): unknown {
  if (!entry || typeof entry !== 'object') return DEFAULT_CLOSE_TIME;
  if ('end' in entry && entry.end !== undefined) return entry.end;
  if ('closeTime' in entry && entry.closeTime !== undefined) return entry.closeTime;
  if ('close' in entry && entry.close !== undefined) return entry.close;
  if ('closingTime' in entry && entry.closingTime !== undefined) return entry.closingTime;
  return DEFAULT_CLOSE_TIME;
}

function normalizeSingleDay(key: WeekdayKey, rawEntry?: any): NormalizedDaySchedule {
  const label = getWeekdayLabel(key);
  if (!rawEntry || typeof rawEntry !== 'object') {
    return {
      key,
      label,
      isOpen: true,
      isClosed: false,
      openTime: DEFAULT_OPEN_TIME,
      closeTime: DEFAULT_CLOSE_TIME,
      openMinutes: 14 * 60,
      closeTimeMinutes: 1440,
      closeAbsoluteMinutes: 1440,
      crossesMidnight: false,
      isValid: true,
      validationErrors: [],
    };
  }

  const isClosed = rawEntry.open === false || rawEntry.isClosed === true;
  const isOpen = !isClosed;

  const rawOpen = extractRawOpenStr(rawEntry);
  const rawClose = extractRawCloseStr(rawEntry);

  const openParsed = parseClockTime(rawOpen);
  const closeParsed = parseClockTime(rawClose);

  const errors: string[] = [];

  if (isOpen) {
    if (!openParsed.ok || openParsed.is2400) {
      errors.push(`Hora de apertura inválida en ${label}.`);
    }
    if (!closeParsed.ok) {
      errors.push(`Hora de cierre inválida en ${label}.`);
    }
  }

  const openTime = openParsed.ok && !openParsed.is2400 ? openParsed.hhmm : DEFAULT_OPEN_TIME;
  const closeTime = closeParsed.ok ? closeParsed.hhmm : DEFAULT_CLOSE_TIME;
  const openMinutes = openParsed.ok && !openParsed.is2400 ? openParsed.minutesFromMidnight : 14 * 60;
  const closeTimeMinutes = closeParsed.ok
    ? closeParsed.minutesFromMidnight === 0 || closeParsed.is2400
      ? 1440
      : closeParsed.minutesFromMidnight
    : 1440;

  if (isOpen && openParsed.ok && !openParsed.is2400 && closeParsed.ok) {
    if (
      openParsed.rawHhmm === closeParsed.rawHhmm ||
      openParsed.minutesFromMidnight === closeTimeMinutes
    ) {
      errors.push(`La apertura y el cierre no pueden ser iguales (${openParsed.rawHhmm}) en ${label}.`);
    }
  }

  const crossesMidnight =
    isOpen &&
    errors.length === 0 &&
    closeTimeMinutes < 1440 &&
    closeTimeMinutes < openMinutes;

  const closeAbsoluteMinutes = crossesMidnight ? closeTimeMinutes + 1440 : closeTimeMinutes;

  if (isOpen && errors.length === 0 && closeAbsoluteMinutes <= openMinutes) {
    errors.push(`La franja horaria de ${label} no tiene duración positiva.`);
  }

  return {
    key,
    label,
    isOpen,
    isClosed,
    openTime,
    closeTime,
    openMinutes,
    closeTimeMinutes,
    closeAbsoluteMinutes,
    crossesMidnight,
    isValid: isClosed || errors.length === 0,
    validationErrors: errors,
  };
}

function buildHoursMapFromArray(hours: any[]): Partial<Record<WeekdayKey, any>> {
  const map: Partial<Record<WeekdayKey, any>> = {};
  for (const h of hours) {
    if (!h || typeof h !== 'object') continue;
    const key = normalizeDayKey(String(h.day ?? h.name ?? ''));
    if (key) {
      map[key] = h;
    }
  }
  return map;
}

function buildScheduleMapFromRecord(
  weeklySchedule: Record<string, any>
): Partial<Record<WeekdayKey, any>> {
  const map: Partial<Record<WeekdayKey, any>> = {};
  for (const [rawKey, entry] of Object.entries(weeklySchedule)) {
    const key = normalizeDayKey(rawKey);
    if (key && entry && typeof entry === 'object') {
      map[key] = entry;
    }
  }
  return map;
}

export function isNormalizedComplexSchedule(
  value: unknown
): value is NormalizedComplexSchedule {
  if (!value || typeof value !== 'object') return false;
  const candidate = value as NormalizedComplexSchedule;
  return (
    typeof candidate.timeZone === 'string' &&
    Boolean(candidate.days) &&
    Boolean(candidate.days.lunes) &&
    Array.isArray(candidate.hours) &&
    Boolean(candidate.weeklySchedule)
  );
}

/**
 * Normaliza la configuración horaria completa del complejo unificando:
 * - hours (array SaaS)
 * - weeklySchedule (mapa ERP)
 * - timestamps hoursUpdatedAt / scheduleUpdatedAt (última actualización válida)
 * - fallback legacy (openTime / closeTime / crossesMidnight)
 * - timeZone con fallback explícito America/Argentina/Buenos_Aires
 */
export function normalizeComplexSchedule(data?: any): NormalizedComplexSchedule {
  if (isNormalizedComplexSchedule(data)) {
    return data;
  }

  const timeZone = resolveComplexTimeZone(data?.timeZone);

  const rawHours = Array.isArray(data) ? data : data?.hours;
  const rawWeeklySchedule = !Array.isArray(data) ? data?.weeklySchedule : undefined;

  const hasHours = Array.isArray(rawHours) && rawHours.length > 0;
  const hasSchedule = Boolean(
    rawWeeklySchedule &&
      typeof rawWeeklySchedule === 'object' &&
      !Array.isArray(rawWeeklySchedule) &&
      Object.keys(rawWeeklySchedule).length > 0
  );

  let source: ScheduleSourceFormat = 'default';
  let entriesByDay: Partial<Record<WeekdayKey, any>> = {};

  if (hasHours && hasSchedule) {
    const hTime = parseTimestampMs(data?.hoursUpdatedAt);
    const sTime = parseTimestampMs(data?.scheduleUpdatedAt);
    if (hTime !== null && sTime !== null && sTime > hTime) {
      source = 'weeklySchedule';
      entriesByDay = buildScheduleMapFromRecord(rawWeeklySchedule);
    } else {
      source = 'hours';
      entriesByDay = buildHoursMapFromArray(rawHours);
    }
  } else if (hasSchedule) {
    source = 'weeklySchedule';
    entriesByDay = buildScheduleMapFromRecord(rawWeeklySchedule);
  } else if (hasHours) {
    source = 'hours';
    entriesByDay = buildHoursMapFromArray(rawHours);
  } else {
    const legacyOpen = data?.openTime ?? data?.openingTime;
    const legacyClose = data?.closeTime ?? data?.closingTime;
    if (typeof legacyOpen === 'string' || typeof legacyClose === 'string') {
      source = 'legacy';
      const openVal = typeof legacyOpen === 'string' && legacyOpen.trim() ? legacyOpen.trim() : DEFAULT_OPEN_TIME;
      const closeVal = typeof legacyClose === 'string' && legacyClose.trim() ? legacyClose.trim() : DEFAULT_CLOSE_TIME;
      for (const key of WEEKDAY_KEYS) {
        entriesByDay[key] = {
          open: openVal,
          close: closeVal,
          isClosed: false,
        };
      }
    }
  }

  const days = {} as Record<WeekdayKey, NormalizedDaySchedule>;
  const hours: DayScheduleSaaS[] = [];
  const weeklySchedule = {} as Record<WeekdayKey, DayScheduleERP>;

  for (const { key, label } of UNIFIED_DAYS) {
    const normalizedDay = normalizeSingleDay(key, entriesByDay[key]);
    days[key] = normalizedDay;
    hours.push({
      day: label,
      open: normalizedDay.isOpen,
      start: normalizedDay.openTime,
      end: normalizedDay.closeTime,
    });
    weeklySchedule[key] = {
      open: normalizedDay.openTime,
      close: normalizedDay.closeTime,
      isClosed: normalizedDay.isClosed,
      crossesMidnight: normalizedDay.crossesMidnight,
    };
  }

  const openDays = WEEKDAY_KEYS.map((k) => days[k]).filter((d) => d.isOpen);
  const openTime = openDays[0]?.openTime ?? DEFAULT_OPEN_TIME;
  const closeTime = openDays[0]?.closeTime ?? DEFAULT_CLOSE_TIME;
  const crossesMidnight = openDays.some((d) => d.crossesMidnight);

  return {
    timeZone,
    days,
    hours,
    weeklySchedule,
    openTime,
    closeTime,
    crossesMidnight,
    source,
  };
}

export function hoursToWeeklySchedule(hours: any[]): Record<WeekdayKey, DayScheduleERP> {
  return normalizeComplexSchedule({ hours }).weeklySchedule;
}

export function weeklyScheduleToHours(weeklySchedule: Record<string, any>): DayScheduleSaaS[] {
  return normalizeComplexSchedule({ weeklySchedule }).hours;
}

/**
 * Valida la configuración horaria completa del complejo:
 * - Zona horaria IANA si fue provista explícitamente.
 * - Formato y rango de apertura/cierre de cada día abierto.
 * - Rechaza apertura == cierre (sin interpretar 24h implícitas).
 * - Detecta solapamiento de cierre post-medianoche contra la apertura del día siguiente.
 */
export function validateComplexSchedule(data?: any): ScheduleValidationResult {
  const issues: ScheduleValidationIssue[] = [];

  if (data && !Array.isArray(data) && data.timeZone !== undefined && data.timeZone !== null && String(data.timeZone).trim() !== '') {
    if (!isValidTimeZone(data.timeZone)) {
      issues.push({
        code: 'INVALID_TIMEZONE',
        message: `Zona horaria inválida: "${String(data.timeZone)}".`,
      });
    }
  }

  const normalized = normalizeComplexSchedule(data);

  // Re-inspeccionar datos crudos para detectar códigos específicos por día
  const rawHours = Array.isArray(data) ? data : data?.hours;
  const rawWeekly = !Array.isArray(data) ? data?.weeklySchedule : undefined;
  let entriesByDay: Partial<Record<WeekdayKey, any>> = {};
  if (normalized.source === 'hours' && Array.isArray(rawHours)) {
    entriesByDay = buildHoursMapFromArray(rawHours);
  } else if (normalized.source === 'weeklySchedule' && rawWeekly) {
    entriesByDay = buildScheduleMapFromRecord(rawWeekly);
  } else if (normalized.source === 'legacy') {
    const legacyOpen = data?.openTime ?? data?.openingTime ?? DEFAULT_OPEN_TIME;
    const legacyClose = data?.closeTime ?? data?.closingTime ?? DEFAULT_CLOSE_TIME;
    for (const key of WEEKDAY_KEYS) {
      entriesByDay[key] = { open: legacyOpen, close: legacyClose, isClosed: false };
    }
  }

  for (const key of WEEKDAY_KEYS) {
    const day = normalized.days[key];
    if (!day.isOpen) continue;

    const rawEntry = entriesByDay[key];
    const openParsed = parseClockTime(rawEntry ? extractRawOpenStr(rawEntry) : day.openTime);
    const closeParsed = parseClockTime(rawEntry ? extractRawCloseStr(rawEntry) : day.closeTime);

    if (!openParsed.ok || openParsed.is2400) {
      issues.push({
        code: 'INVALID_OPEN_TIME',
        day: key,
        message: `Hora de apertura inválida en ${day.label}.`,
      });
      continue;
    }

    if (!closeParsed.ok) {
      issues.push({
        code: 'INVALID_CLOSE_TIME',
        day: key,
        message: `Hora de cierre inválida en ${day.label}.`,
      });
      continue;
    }

    const closeMin = closeParsed.minutesFromMidnight === 0 || closeParsed.is2400
      ? 1440
      : closeParsed.minutesFromMidnight;

    if (openParsed.rawHhmm === closeParsed.rawHhmm || openParsed.minutesFromMidnight === closeMin) {
      issues.push({
        code: 'EQUAL_OPEN_CLOSE',
        day: key,
        message: `En ${day.label}, el horario de apertura y cierre no puede ser igual (${openParsed.rawHhmm}).`,
      });
      continue;
    }

    if (!day.isValid) {
      issues.push({
        code: 'IMPOSSIBLE_WINDOW',
        day: key,
        message: day.validationErrors[0] || `Franja horaria inválida en ${day.label}.`,
      });
    }
  }

  for (let i = 0; i < WEEKDAY_KEYS.length; i += 1) {
    const currentKey = WEEKDAY_KEYS[i];
    const nextKey = WEEKDAY_KEYS[(i + 1) % WEEKDAY_KEYS.length];
    const currentDay = normalized.days[currentKey];
    const nextDay = normalized.days[nextKey];

    if (
      currentDay.isOpen &&
      currentDay.isValid &&
      currentDay.crossesMidnight &&
      nextDay.isOpen &&
      nextDay.isValid &&
      currentDay.closeTimeMinutes > nextDay.openMinutes
    ) {
      issues.push({
        code: 'OVERNIGHT_OVERLAP_NEXT_DAY',
        day: currentKey,
        nextDay: nextKey,
        message: `El cierre tras medianoche de ${currentDay.label} (${currentDay.closeTime}) se solapa con la apertura de ${nextDay.label} (${nextDay.openTime}).`,
      });
    }
  }

  return {
    valid: issues.length === 0,
    issues,
  };
}

export interface ResolveOperationalWindowOptions {
  timeZone?: string;
  onNonexistent?: ZonedDateTimeConversionOptions['onNonexistent'];
  onAmbiguous?: ZonedDateTimeConversionOptions['onAmbiguous'];
}

/**
 * Resuelve la ventana operativa real [openAtMs, closeAtMs) para un día operativo YYYY-MM-DD.
 */
export function resolveOperationalWindow(
  scheduleOrInput: NormalizedComplexSchedule | any,
  operationalDateYmd: string,
  options: ResolveOperationalWindowOptions = {}
): OperationalWindow {
  if (!isValidYmd(operationalDateYmd)) {
    throw new Error(`Fecha operativa inválida (se esperaba YYYY-MM-DD): "${operationalDateYmd}"`);
  }

  const normalized = normalizeComplexSchedule(scheduleOrInput);
  const timeZone = options.timeZone
    ? resolveComplexTimeZone(options.timeZone)
    : normalized.timeZone || DEFAULT_COMPLEX_TIMEZONE;

  const weekday = getWeekdayKeyFromYmd(operationalDateYmd);
  const day = normalized.days[weekday];

  if (!day || !day.isOpen || !day.isValid) {
    return {
      operationalDate: operationalDateYmd,
      weekday,
      timeZone,
      isOpen: false,
      crossesMidnight: false,
      openTime: day?.openTime ?? DEFAULT_OPEN_TIME,
      closeTime: day?.closeTime ?? DEFAULT_CLOSE_TIME,
      openAtMs: null,
      closeAtMs: null,
      calendarDatesSpanned: [],
    };
  }

  const onNonexistent = options.onNonexistent ?? 'shift_forward';
  const onAmbiguous = options.onAmbiguous ?? 'earlier';

  const openConv = zonedDateTimeToUtcMs(operationalDateYmd, day.openTime, timeZone, {
    onNonexistent,
    onAmbiguous,
  });

  const endsOnNextCalendarDay = day.crossesMidnight || day.closeTimeMinutes === 1440;
  const closeDateYmd = endsOnNextCalendarDay
    ? addDaysToYmd(operationalDateYmd, 1)
    : operationalDateYmd;
  const closeClockTime = day.closeTimeMinutes === 1440 ? '00:00' : day.closeTime;

  const closeConv = zonedDateTimeToUtcMs(closeDateYmd, closeClockTime, timeZone, {
    onNonexistent,
    onAmbiguous,
  });

  if (
    !openConv.ok ||
    !closeConv.ok ||
    openConv.utcMs === null ||
    closeConv.utcMs === null ||
    closeConv.utcMs <= openConv.utcMs
  ) {
    return {
      operationalDate: operationalDateYmd,
      weekday,
      timeZone,
      isOpen: false,
      crossesMidnight: day.crossesMidnight,
      openTime: day.openTime,
      closeTime: day.closeTime,
      openAtMs: null,
      closeAtMs: null,
      calendarDatesSpanned: [],
      dstOpenResolution: openConv.status === 'invalid_input' ? undefined : openConv.status,
      dstCloseResolution: closeConv.status === 'invalid_input' ? undefined : closeConv.status,
    };
  }

  return {
    operationalDate: operationalDateYmd,
    weekday,
    timeZone,
    isOpen: true,
    crossesMidnight: day.crossesMidnight,
    openTime: day.openTime,
    closeTime: day.closeTime,
    openAtMs: openConv.utcMs,
    closeAtMs: closeConv.utcMs,
    calendarDatesSpanned: getCalendarDatesInRange(openConv.utcMs, closeConv.utcMs, timeZone),
    dstOpenResolution: openConv.status === 'invalid_input' ? undefined : openConv.status,
    dstCloseResolution: closeConv.status === 'invalid_input' ? undefined : closeConv.status,
  };
}
