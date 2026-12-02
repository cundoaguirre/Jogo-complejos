/**
 * Helpers de presentación y formateo propios del módulo de Agenda,
 * apoyados en `src/shared/temporal/` para evitar deriva por zona horaria local.
 */

import {
  addDaysToYmd,
  DEFAULT_COMPLEX_TIMEZONE,
  getTodayYmdInTimeZone,
  getWeekdayIndexFromYmd,
  isValidYmd,
  parseYmdParts,
  resolveComplexTimeZone,
} from '../../../shared/temporal';
import type { AgendaWeekDayItem } from '../types/agenda.types';

const SPANISH_MONTHS_LONG = [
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

const SPANISH_MONTHS_SHORT = [
  'ene',
  'feb',
  'mar',
  'abr',
  'may',
  'jun',
  'jul',
  'ago',
  'sept',
  'oct',
  'nov',
  'dic',
] as const;

const WEEKDAY_SHORT_LABELS = ['Lun', 'Mar', 'Mie', 'Jue', 'Vie', 'Sab', 'Dom'] as const;

export function getTodayLocalYMD(
  timeZone: string = DEFAULT_COMPLEX_TIMEZONE,
  nowMs: number = Date.now()
): string {
  return getTodayYmdInTimeZone(resolveComplexTimeZone(timeZone), nowMs);
}

export function shiftDateYMD(
  dateStr: string,
  deltaDays: number,
  timeZone: string = DEFAULT_COMPLEX_TIMEZONE
): string {
  if (!isValidYmd(dateStr)) {
    return getTodayLocalYMD(timeZone);
  }
  return addDaysToYmd(dateStr, deltaDays);
}

export function getWeekDaysArray(
  dateStr: string,
  timeZone: string = DEFAULT_COMPLEX_TIMEZONE,
  nowMs: number = Date.now()
): AgendaWeekDayItem[] {
  const tz = resolveComplexTimeZone(timeZone);
  const safeDate = isValidYmd(dateStr) ? dateStr : getTodayLocalYMD(tz, nowMs);
  const dayOfWeek = getWeekdayIndexFromYmd(safeDate); // 0 = Domingo, 1 = Lunes .. 6 = Sábado
  const mondayOffset = dayOfWeek === 0 ? -6 : 1 - dayOfWeek;
  const mondayYmd = addDaysToYmd(safeDate, mondayOffset);
  const todayStr = getTodayLocalYMD(tz, nowMs);

  return Array.from({ length: 7 }, (_, i) => {
    const curStr = addDaysToYmd(mondayYmd, i);
    const parts = parseYmdParts(curStr);
    const dayNumber = parts ? String(parts.day).padStart(2, '0') : '01';
    return {
      dateStr: curStr,
      dayLabel: WEEKDAY_SHORT_LABELS[i],
      dayNumber,
      isToday: curStr === todayStr,
      isSelected: curStr === safeDate,
    };
  });
}

export function formatMonthYearHeading(dateStr: string): string {
  const parts = parseYmdParts(dateStr);
  if (!parts) return '';
  const monthName = SPANISH_MONTHS_LONG[parts.month - 1] || '';
  return `${monthName} ${parts.year}`;
}

export function formatListCardDateTime(dateStr?: string, timeStr?: string): string {
  if (!dateStr) return timeStr ? `${timeStr}hs` : '-';
  const parts = parseYmdParts(dateStr);
  const cleanTime = timeStr ? timeStr.substring(0, 5) : '00:00';
  if (parts) {
    const monthName = SPANISH_MONTHS_SHORT[parts.month - 1] || '';
    return `${parts.day} de ${monthName}, ${cleanTime}hs`;
  }
  return `${dateStr}, ${cleanTime}hs`;
}
