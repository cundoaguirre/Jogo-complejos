import { parseTemporalValue } from './instants';
import {
  addDaysToYmd,
  DEFAULT_COMPLEX_TIMEZONE,
  getTodayYmdInTimeZone,
  getWeekdayIndexFromYmd,
  parseYmdParts,
  resolveTemporalTimeZone,
} from './timezone';
import type {
  CalendarDateFormatStyle,
  TemporalContext,
  TimelineDayGroup,
} from './types';

const MONTHS_LONG_LOWER = [
  'enero',
  'febrero',
  'marzo',
  'abril',
  'mayo',
  'junio',
  'julio',
  'agosto',
  'septiembre',
  'octubre',
  'noviembre',
  'diciembre',
] as const;

const MONTHS_LONG_CAP = [
  'Enero',
  'Febrero',
  'Marzo',
  'Abril',
  'Mayo',
  'Junio',
  'Julio',
  'Agosto',
  'Septiembre',
  'Octubre',
  'Noviembre',
  'Diciembre',
] as const;

const MONTHS_SHORT_CAP = [
  'Ene',
  'Feb',
  'Mar',
  'Abr',
  'May',
  'Jun',
  'Jul',
  'Ago',
  'Sep',
  'Oct',
  'Nov',
  'Dic',
] as const;

const MONTHS_SHORT_LOWER = [
  'ene',
  'feb',
  'mar',
  'abr',
  'may',
  'jun',
  'jul',
  'ago',
  'sep',
  'oct',
  'nov',
  'dic',
] as const;

const WEEKDAYS_LONG_CAP = [
  'Domingo',
  'Lunes',
  'Martes',
  'Miércoles',
  'Jueves',
  'Viernes',
  'Sábado',
] as const;

/**
 * Formatea una fecha calendario pura "YYYY-MM-DD" en español sin conversión por zona horaria del dispositivo.
 */
export function formatCalendarDateEs(
  ymd: string,
  style: CalendarDateFormatStyle = 'dd_mm_yyyy',
  fallback: string = '-'
): string {
  const parts = parseYmdParts(ymd);
  if (!parts) return fallback;

  const dd = String(parts.day).padStart(2, '0');
  const mm = String(parts.month).padStart(2, '0');
  const yy = String(parts.year).slice(-2);

  switch (style) {
    case 'dd_mm':
      return `${dd}/${mm}`;
    case 'dd_mm_yyyy':
      return `${dd}/${mm}/${parts.year}`;
    case 'dd_mm_yy':
      return `${dd}/${mm}/${yy}`;
    case 'short_month':
      return `${parts.day} ${MONTHS_SHORT_LOWER[parts.month - 1]}`;
    case 'short_month_year':
      return `${parts.day} ${MONTHS_SHORT_CAP[parts.month - 1]}, ${parts.year}`;
    case 'day_month_long':
      return `${parts.day} ${MONTHS_LONG_CAP[parts.month - 1]}`;
    case 'day_de_month_long':
      return `${parts.day} de ${MONTHS_LONG_LOWER[parts.month - 1]}`;
    case 'weekday_day_month_long': {
      const weekday = WEEKDAYS_LONG_CAP[getWeekdayIndexFromYmd(ymd)];
      return `${weekday}, ${parts.day} de ${MONTHS_LONG_LOWER[parts.month - 1]}`;
    }
    case 'month_year_heading':
      return `${MONTHS_LONG_CAP[parts.month - 1]} ${parts.year}`;
    default:
      return `${dd}/${mm}/${parts.year}`;
  }
}

/**
 * Formatea únicamente la hora reloj "HH:mm" de un instante o datetime en la zona horaria del complejo.
 * Si el valor es una fecha calendario pura (sin hora), devuelve `fallback`.
 */
export function formatTimeInTimeZone(
  value: unknown,
  context: TemporalContext = DEFAULT_COMPLEX_TIMEZONE,
  fallback: string = '—'
): string {
  const parsed = parseTemporalValue(value, context);
  if (!parsed.valid || !parsed.hasExplicitTime || !parsed.clockTime) {
    return fallback;
  }
  return parsed.clockTime;
}

export interface FormatInstantOptions {
  style?: CalendarDateFormatStyle;
  includeTime?: boolean;
  separator?: string;
  fallback?: string;
}

/**
 * Formatea un instante o fecha en la zona horaria del complejo en español,
 * sin depender de la zona horaria del dispositivo.
 */
export function formatInstantInTimeZoneEs(
  value: unknown,
  context: TemporalContext = DEFAULT_COMPLEX_TIMEZONE,
  options: FormatInstantOptions = {}
): string {
  const fallback = options.fallback ?? '-';
  const style = options.style ?? 'short_month_year';
  const parsed = parseTemporalValue(value, context);
  if (!parsed.valid || !parsed.calendarDate) {
    return fallback;
  }
  const dateLabel = formatCalendarDateEs(parsed.calendarDate, style, fallback);
  if (options.includeTime && parsed.hasExplicitTime && parsed.clockTime) {
    const sep = options.separator ?? ', ';
    return `${dateLabel}${sep}${parsed.clockTime}`;
  }
  return dateLabel;
}

/**
 * Agrupa un instante/fecha en etiqueta de timeline ("Hoy", "Ayer", "15 Abril")
 * evaluada estrictamente contra la zona horaria del complejo.
 */
export function formatTimelineGroupInTimeZone(
  value: unknown,
  context: TemporalContext = DEFAULT_COMPLEX_TIMEZONE,
  nowMs: number = Date.now()
): TimelineDayGroup {
  const timeZone = resolveTemporalTimeZone(context);
  const parsed = parseTemporalValue(value, timeZone);
  if (!parsed.valid || !parsed.calendarDate) {
    return { key: 'sin-fecha', label: 'Sin fecha', ymd: null };
  }

  const todayYmd = getTodayYmdInTimeZone(timeZone, nowMs);
  const yesterdayYmd = addDaysToYmd(todayYmd, -1);
  const ymd = parsed.calendarDate;

  if (ymd === todayYmd) {
    return { key: 'hoy', label: 'Hoy', ymd };
  }
  if (ymd === yesterdayYmd) {
    return { key: 'ayer', label: 'Ayer', ymd };
  }

  return {
    key: ymd,
    label: formatCalendarDateEs(ymd, 'day_month_long'),
    ymd,
  };
}

/**
 * Formatea encabezado relativo de creación ("Creada hoy, 22:30", "Creada ayer, 22:30",
 * "Creada el 11 de diciembre, 2026") en la zona horaria del complejo.
 */
export function formatRelativeCreationHeaderInTimeZone(
  value: unknown,
  context: TemporalContext = DEFAULT_COMPLEX_TIMEZONE,
  nowMs: number = Date.now(),
  fallback: string = ''
): string {
  const timeZone = resolveTemporalTimeZone(context);
  const parsed = parseTemporalValue(value, timeZone);
  if (!parsed.valid || !parsed.calendarDate) {
    return fallback;
  }

  const todayYmd = getTodayYmdInTimeZone(timeZone, nowMs);
  const yesterdayYmd = addDaysToYmd(todayYmd, -1);
  const timeSuffix = parsed.hasExplicitTime && parsed.clockTime ? `, ${parsed.clockTime}` : '';

  if (parsed.calendarDate === todayYmd) {
    return `Creada hoy${timeSuffix}`;
  }
  if (parsed.calendarDate === yesterdayYmd) {
    return `Creada ayer${timeSuffix}`;
  }

  return `Creada el ${formatCalendarDateEs(parsed.calendarDate, 'day_de_month_long')}, ${parsed.calendarDate.slice(0, 4)}`;
}
