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
  parseClockTime,
  parseYmdParts,
  resolveComplexTimeZone,
  type ResolvedBookingTemporal,
} from '../../../shared/temporal';
import type { Match } from '../../../types';
import { resolveBookingTemporalForAgenda } from '../domain/bookingAvailability';
import type { AgendaWeekDayItem, MatchListCardDisplay } from '../types/agenda.types';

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

export interface FormatListCardDateTimeOptions {
  endTimeStr?: string;
  timeZone?: string;
  nowMs?: number;
}

export function formatListCardCalendarDateLabel(
  dateStr?: string,
  timeZone: string = DEFAULT_COMPLEX_TIMEZONE,
  nowMs: number = Date.now()
): string {
  if (!dateStr) return '';
  const trimmed = String(dateStr).trim();
  const parts = parseYmdParts(trimmed);
  if (!parts) return trimmed;

  const tz = resolveComplexTimeZone(timeZone);
  const todayYmd = getTodayYmdInTimeZone(tz, nowMs);
  const yesterdayYmd = addDaysToYmd(todayYmd, -1);
  const tomorrowYmd = addDaysToYmd(todayYmd, 1);

  if (trimmed === yesterdayYmd) return 'Ayer';
  if (trimmed === todayYmd) return 'Hoy';
  if (trimmed === tomorrowYmd) return 'Mañana';

  const monthName = SPANISH_MONTHS_SHORT[parts.month - 1] || '';
  return `${parts.day} de ${monthName}`;
}

export function formatListCardDateTime(
  dateStr?: string,
  timeStr?: string,
  options: FormatListCardDateTimeOptions = {}
): string {
  const {
    endTimeStr,
    timeZone = DEFAULT_COMPLEX_TIMEZONE,
    nowMs = Date.now(),
  } = options;
  const normalizeDisplayClock = (raw?: string): string => {
    if (!raw) return '';
    const trimmed = String(raw).trim();
    const parsed = parseClockTime(trimmed);
    if (parsed.ok) return parsed.hhmm;
    return trimmed.substring(0, 5);
  };
  const cleanStart = normalizeDisplayClock(timeStr);
  const cleanEnd = normalizeDisplayClock(endTimeStr);
  const timeRange =
    cleanStart && cleanEnd
      ? `${cleanStart} a ${cleanEnd}`
      : cleanStart || cleanEnd || '';

  if (!dateStr) {
    return timeRange || '-';
  }

  const dateLabel = formatListCardCalendarDateLabel(dateStr, timeZone, nowMs);
  if (!timeRange) {
    return dateLabel || '-';
  }
  return `${dateLabel}, ${timeRange}`;
}

export interface AgendaBookingPaymentDisplay {
  totalPrice: number;
  paidAmount: number;
  isFullyPaid: boolean;
}

/**
 * Fuente única dentro de Agenda para derivar el estado real de pago de una reserva,
 * compartida por Calendario (AgendaGrid) y Lista (MatchListCard) sin duplicar criterios.
 */
export function resolveAgendaBookingPaymentDisplay(match: Match): AgendaBookingPaymentDisplay {
  const totalPrice = Number((match as any).price_total ?? match.price ?? 0);
  const rawPaid = Number((match as any).amount_paid ?? match.deposit ?? 0);
  const rawStatus = String(
    match.payment_status ?? (match as any).paymentStatus ?? ''
  )
    .trim()
    .toLowerCase();
  const isMarkedPaid = rawStatus === 'paid' || rawStatus === 'pagado';
  const paidAmount = isMarkedPaid
    ? rawPaid > 0
      ? Math.max(rawPaid, totalPrice)
      : totalPrice
    : rawPaid;
  const isFullyPaid =
    isMarkedPaid || (totalPrice > 0 && paidAmount >= totalPrice);

  return {
    totalPrice,
    paidAmount,
    isFullyPaid,
  };
}

export function resolveMatchListCardDisplay(params: {
  match: Match;
  courtsCount: number;
  displayClientName?: string;
  resolvedTemporal?: ResolvedBookingTemporal;
  timeZone?: string;
  nowMs?: number;
}): MatchListCardDisplay {
  const {
    match,
    courtsCount,
    displayClientName,
    resolvedTemporal,
    timeZone,
    nowMs = Date.now(),
  } = params;
  const { totalPrice, paidAmount, isFullyPaid } =
    resolveAgendaBookingPaymentDisplay(match);
  const clientName =
    displayClientName ||
    match.host_name ||
    match.userName ||
    (match as any).user_name ||
    (match as any).clientName ||
    'Cliente';
  const courtName = match.courtName || match.court_name || 'Cancha';
  const showCourt = courtsCount > 1;

  const contextTimeZone =
    timeZone ??
    (resolvedTemporal?.valid ? resolvedTemporal.timeZone : undefined) ??
    (match as any)?.timeZone;
  const effectiveTimeZone = resolveComplexTimeZone(contextTimeZone);

  const effectiveTemporal =
    resolvedTemporal?.valid
      ? resolvedTemporal
      : resolveBookingTemporalForAgenda(match, { timeZone: effectiveTimeZone });

  const fallbackDate =
    match.date || (match.start_time ? String(match.start_time).split('T')[0] : '');
  const fallbackTime =
    match.startTime ||
    (match.start_time && match.start_time.includes('T')
      ? match.start_time.split('T')[1].substring(0, 5)
      : '');
  const fallbackEndTime =
    match.endTime ||
    (match.end_time && match.end_time.includes('T')
      ? match.end_time.split('T')[1].substring(0, 5)
      : '');

  const matchDate =
    effectiveTemporal?.valid && effectiveTemporal.startCalendarDate
      ? effectiveTemporal.startCalendarDate
      : fallbackDate;
  const matchTime =
    effectiveTemporal?.valid && effectiveTemporal.startTime
      ? effectiveTemporal.startTime
      : fallbackTime;
  const matchEndTime =
    effectiveTemporal?.valid && effectiveTemporal.endTime
      ? effectiveTemporal.endTime
      : fallbackEndTime;

  return {
    clientName,
    courtName,
    showCourt,
    deposit: paidAmount,
    totalPrice,
    isFullyPaid,
    matchDate,
    matchTime,
    matchEndTime,
    formattedDateTime: formatListCardDateTime(matchDate, matchTime, {
      endTimeStr: matchEndTime,
      timeZone: effectiveTimeZone,
      nowMs,
    }),
  };
}
