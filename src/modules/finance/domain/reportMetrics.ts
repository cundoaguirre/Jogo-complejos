/**
 * Capa pura de dominio para métricas operativas y físicas de reservas
 * (ocupación, horas jugadas, capacidad horaria, cancelaciones, atribución y serie temporal).
 *
 * Independiente de React, Firestore y jsPDF.
 */

import {
  DEFAULT_COMPLEX_TIMEZONE,
  eachYmdInRange,
  extractCalendarYmdInTimeZone,
  formatCalendarDateEs,
  getWeekdayIndexFromYmd,
  resolveTemporalTimeZone,
  type TemporalContext
} from '../../../shared/temporal';
import type {
  BookingMetricSource,
  ComputeOperationalReportMetricsParams,
  CourtRateSource,
  CustomPeriodMode,
  OperationalReportMetrics,
  ReportChartPoint,
  ReportChartSeries,
  ResolvedFinanceDate,
  VenueScheduleProfile,
  WeeklyScheduleDayConfig
} from '../types/finance.types';
import { parseFinanceDate, resolveFinanceDateFromCandidates } from './dateParsing';
import { parseYmdRangeToPeriod } from './period';
import {
  matchesStrictComplexScope,
  normalizeTargetComplexIds
} from './shared/complexScope';
import { isEntityCancelled } from './shared/legacyClassification';

type CanonicalWeekdayKey =
  | 'domingo'
  | 'lunes'
  | 'martes'
  | 'miercoles'
  | 'jueves'
  | 'viernes'
  | 'sabado';

const CANONICAL_WEEKDAYS_BY_JS_DAY: readonly CanonicalWeekdayKey[] = [
  'domingo',
  'lunes',
  'martes',
  'miercoles',
  'jueves',
  'viernes',
  'sabado'
];

const WEEKLY_CHART_LABELS: readonly string[] = [
  'Lun',
  'Mar',
  'Mie',
  'Jue',
  'Vie',
  'Sab',
  'Dom'
];

const WEEKLY_CHART_KEYS: readonly string[] = [
  'lunes',
  'martes',
  'miercoles',
  'jueves',
  'viernes',
  'sabado',
  'domingo'
];

const HH_MM_REGEX = /^(\d{1,2}):(\d{2})(?::(\d{2}))?$/;

function normalizeWeekdayKey(raw: string): CanonicalWeekdayKey | null {
  if (!raw) return null;
  const clean = raw
    .toLowerCase()
    .trim()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '');

  if (clean.startsWith('dom') || clean.startsWith('sun')) return 'domingo';
  if (clean.startsWith('lun') || clean.startsWith('mon')) return 'lunes';
  if (clean.startsWith('mar') || clean.startsWith('tue')) return 'martes';
  if (clean.startsWith('mie') || clean.startsWith('wed')) return 'miercoles';
  if (clean.startsWith('jue') || clean.startsWith('thu')) return 'jueves';
  if (clean.startsWith('vie') || clean.startsWith('fri')) return 'viernes';
  if (clean.startsWith('sab') || clean.startsWith('sat')) return 'sabado';
  return null;
}

function parseClockTimeHours(raw: string, allow24HourClose: boolean): number | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const match = HH_MM_REGEX.exec(trimmed);
  if (!match) return null;

  const hours = Number(match[1]);
  const minutes = Number(match[2]);
  const seconds = match[3] ? Number(match[3]) : 0;

  if (
    !Number.isInteger(hours) ||
    !Number.isInteger(minutes) ||
    !Number.isInteger(seconds) ||
    minutes < 0 ||
    minutes > 59 ||
    seconds < 0 ||
    seconds > 59
  ) {
    return null;
  }

  if (hours === 24) {
    return allow24HourClose && minutes === 0 && seconds === 0 ? 24 : null;
  }

  if (hours < 0 || hours > 23) {
    return null;
  }

  return hours + minutes / 60 + seconds / 3600;
}

/**
 * Convierte horas "HH:mm" a cantidad de horas decimales contemplando cruce de medianoche.
 * Valida rango estricto de reloj (`00:00..23:59` para apertura; `24:00` permitido solo en cierre).
 */
export function parseHoursFromTimes(open: string, close: string): number {
  if (typeof open !== 'string' || typeof close !== 'string') return 0;
  const startHours = parseClockTimeHours(open, false);
  const endHours = parseClockTimeHours(close, true);
  if (startHours === null || endHours === null) return 0;
  if (startHours === endHours) return 0;

  const adjustedEnd = endHours < startHours ? endHours + 24 : endHours;
  return Math.max(0, adjustedEnd - startHours);
}

/**
 * Calcula duración en minutos de un turno expresado como reloj "HH:mm" → "HH:mm",
 * preservando turnos nocturnos (`23:00 → 00:30` = 90m) y evitando que `00:00 → 24:00`
 * convierta una reserva individual en un turno de 24 horas.
 */
function parseBookingClockSpanMinutes(startStr: string, endStr: string): number | null {
  const spanHours = parseHoursFromTimes(startStr, endStr);
  if (spanHours <= 0 || spanHours >= 24) return null;
  return Math.round(spanHours * 60);
}

/**
 * Resuelve únicamente la fecha programada física del turno (`date`, `startTime`, `start_time`, `start`).
 * Nunca recurre a `createdAt` ni a `new Date()`, evitando que reservas creadas fuera del
 * período (o sin horario programado) distorsionen ocupación, horas jugadas o gráficos.
 */
export function resolveScheduledBookingDate(
  booking: BookingMetricSource,
  context: TemporalContext = DEFAULT_COMPLEX_TIMEZONE
): ResolvedFinanceDate {
  return resolveFinanceDateFromCandidates(
    [
      booking.date,
      booking.startTime,
      booking.start_time,
      booking.start
    ],
    context
  );
}

function calculateBookingDurationMinutes(
  booking: BookingMetricSource,
  context: TemporalContext = DEFAULT_COMPLEX_TIMEZONE
): number {
  const explicitDuration = Number(booking.durationMinutes ?? booking.duration);
  if (Number.isFinite(explicitDuration) && explicitDuration > 0) {
    return explicitDuration;
  }

  const startCandidate = booking.startTime ?? booking.start_time ?? booking.start;
  const endCandidate = booking.endTime ?? booking.end_time ?? booking.end;

  if (typeof startCandidate === 'string' && typeof endCandidate === 'string') {
    const clockMinutes = parseBookingClockSpanMinutes(startCandidate, endCandidate);
    if (clockMinutes !== null) {
      return clockMinutes;
    }
  }

  const startParsed = parseFinanceDate(startCandidate, context);
  const endParsed = parseFinanceDate(endCandidate, context);
  if (startParsed && endParsed) {
    const diffMinutes = Math.round(
      (endParsed.date.getTime() - startParsed.date.getTime()) / 60000
    );
    if (diffMinutes > 0 && diffMinutes < 24 * 60) {
      return diffMinutes;
    }
  }

  return 60;
}

function buildWeeklyScheduleMap(
  weeklySchedule: Record<string, WeeklyScheduleDayConfig>
): Map<CanonicalWeekdayKey, WeeklyScheduleDayConfig> {
  const map = new Map<CanonicalWeekdayKey, WeeklyScheduleDayConfig>();
  for (const [rawKey, cfg] of Object.entries(weeklySchedule)) {
    if (!cfg || typeof cfg !== 'object') continue;
    const normalizedKey = normalizeWeekdayKey(rawKey);
    if (normalizedKey && !map.has(normalizedKey)) {
      map.set(normalizedKey, cfg);
    }
  }
  return map;
}

/**
 * Calcula la capacidad horaria real del complejo sobre todos los días calendario
 * incluidos en `[startDateStr, endDateStr]`.
 *
 * Precedencia:
 * 1. `venueProfile.weeklySchedule` (por día calendario del período).
 * 2. `venueProfile.hours[]` normalizado por nombre de día y proyectado sobre cada día
 *    calendario real del período (soporta semanas y meses de 28/29/30/31 días sin perder escala).
 * 3. Fallback a `openTime` / `closeTime` (por defecto `14:00` a `00:00` = 10 h/día).
 */
export function calculatePeriodCapacityHours(
  venueProfile: VenueScheduleProfile | null | undefined,
  startDateStr: string,
  endDateStr: string,
  courtsCount: number,
  context?: TemporalContext
): number {
  const resolvedContext = context ?? venueProfile ?? DEFAULT_COMPLEX_TIMEZONE;
  // Valida rango con la misma regla estricta que el período del reporte
  parseYmdRangeToPeriod(startDateStr, endDateStr, 'custom', resolvedContext);
  const calendarDaysYmd = eachYmdInRange(startDateStr.trim(), endDateStr.trim());

  const count = Math.max(1, Number.isFinite(courtsCount) ? courtsCount : 1);
  let totalVenueHours = 0;
  let hasConfiguredSchedule = false;

  if (
    venueProfile?.weeklySchedule &&
    typeof venueProfile.weeklySchedule === 'object' &&
    Object.keys(venueProfile.weeklySchedule).length > 0
  ) {
    const scheduleMap = buildWeeklyScheduleMap(venueProfile.weeklySchedule);
    if (scheduleMap.size > 0) {
      hasConfiguredSchedule = true;
      for (const dayYmd of calendarDaysYmd) {
        const weekdayKey = CANONICAL_WEEKDAYS_BY_JS_DAY[getWeekdayIndexFromYmd(dayYmd)];
        const dayCfg = scheduleMap.get(weekdayKey);
        if (!dayCfg) continue;
        const openStr = dayCfg.open || dayCfg.start || '';
        const closeStr = dayCfg.close || dayCfg.end || '';
        if (!dayCfg.isClosed && openStr && closeStr) {
          totalVenueHours += parseHoursFromTimes(openStr, closeStr);
        }
      }
    }
  }

  if (
    !hasConfiguredSchedule &&
    Array.isArray(venueProfile?.hours) &&
    venueProfile.hours.length > 0
  ) {
    const hoursByDay = new Map<
      CanonicalWeekdayKey,
      { isClosed: boolean; open: string; close: string }
    >();
    let fallbackOpenSum = 0;
    let fallbackOpenDays = 0;
    let hasHourEntries = false;

    for (const h of venueProfile.hours) {
      if (!h || typeof h !== 'object') continue;
      hasHourEntries = true;
      const openStr = h.start || h.openTime || (typeof h.open === 'string' ? h.open : '');
      const closeStr = h.end || h.closeTime || '';
      const isClosed = h.open === false || h.isClosed === true;
      const dayKey = normalizeWeekdayKey(h.day || h.name || '');

      if (dayKey) {
        hoursByDay.set(dayKey, {
          isClosed,
          open: openStr,
          close: closeStr
        });
      } else if (!isClosed && openStr && closeStr) {
        const hrs = parseHoursFromTimes(openStr, closeStr);
        if (hrs > 0) {
          fallbackOpenSum += hrs;
          fallbackOpenDays += 1;
        }
      }
    }

    if (hoursByDay.size > 0) {
      hasConfiguredSchedule = true;
      for (const dayYmd of calendarDaysYmd) {
        const weekdayKey = CANONICAL_WEEKDAYS_BY_JS_DAY[getWeekdayIndexFromYmd(dayYmd)];
        const dayCfg = hoursByDay.get(weekdayKey);
        if (!dayCfg) continue;
        if (!dayCfg.isClosed && dayCfg.open && dayCfg.close) {
          totalVenueHours += parseHoursFromTimes(dayCfg.open, dayCfg.close);
        }
      }
    } else if (fallbackOpenDays > 0) {
      hasConfiguredSchedule = true;
      const avgDailyHours = fallbackOpenSum / fallbackOpenDays;
      totalVenueHours = avgDailyHours * calendarDaysYmd.length;
    } else if (hasHourEntries) {
      hasConfiguredSchedule = true;
    }
  }

  if (!hasConfiguredSchedule) {
    const rawOpen = (venueProfile?.openTime || venueProfile?.openingTime || '').trim();
    const rawClose = (venueProfile?.closeTime || venueProfile?.closingTime || '').trim();

    if (rawOpen || rawClose) {
      const open = rawOpen || '14:00';
      const close = rawClose || '00:00';
      const daily = parseHoursFromTimes(open, close);
      totalVenueHours = daily * calendarDaysYmd.length;
    } else {
      const daily = parseHoursFromTimes('14:00', '00:00');
      totalVenueHours = daily * calendarDaysYmd.length;
    }
  }

  return Math.round(totalVenueHours * count);
}

/**
 * Calcula la tarifa promedio por hora de cancha.
 */
export function getAverageCourtPrice(
  courts: ReadonlyArray<CourtRateSource> = [],
  activeBookings: ReadonlyArray<BookingMetricSource> = [],
  defaultPrice = 15000
): number {
  if (Array.isArray(courts) && courts.length > 0) {
    const prices = courts
      .map((c) =>
        Number(c.price || c.price_per_hour || c.pricePerHour || c.hourlyRate || c.rate || 0)
      )
      .filter((p) => Number.isFinite(p) && p > 0);
    if (prices.length > 0) {
      return Math.round(prices.reduce((a, b) => a + b, 0) / prices.length);
    }
  }

  if (Array.isArray(activeBookings) && activeBookings.length > 0) {
    const bookingPrices = activeBookings
      .map((b) =>
        Number(b.price || b.price_total || b.totalCollected || b.amount_paid || 0)
      )
      .filter((p) => Number.isFinite(p) && p > 0);
    if (bookingPrices.length > 0) {
      return Math.round(
        bookingPrices.reduce((a, b) => a + b, 0) / bookingPrices.length
      );
    }
  }

  return defaultPrice;
}

export function isJogoAttributedBooking(booking: BookingMetricSource): boolean {
  const src = String(booking.createdSource || booking.source || '')
    .trim()
    .toLowerCase();
  return src === 'jogo' || src === 'erp' || Boolean(booking.isExternalBooking);
}

function buildReportChartSeries(params: {
  mode: CustomPeriodMode;
  startDateStr: string;
  endDateStr: string;
  timeZone: string;
  scheduledEntries: ReadonlyArray<{ booking: BookingMetricSource; scheduledDate: Date }>;
}): ReportChartSeries {
  const { mode, startDateStr, endDateStr, timeZone, scheduledEntries } = params;

  if (mode === 'monthly') {
    const labels = ['Sem 1', 'Sem 2', 'Sem 3', 'Sem 4', 'Sem 5'];
    const keys = ['sem_1', 'sem_2', 'sem_3', 'sem_4', 'sem_5'];
    const counts = [0, 0, 0, 0, 0];

    for (const entry of scheduledEntries) {
      const localYmd = extractCalendarYmdInTimeZone(entry.scheduledDate, timeZone);
      if (!localYmd) continue;
      const dayNum = Number(localYmd.split('-')[2]);
      if (!Number.isFinite(dayNum) || dayNum < 1) continue;
      if (dayNum <= 7) counts[0]++;
      else if (dayNum <= 14) counts[1]++;
      else if (dayNum <= 21) counts[2]++;
      else if (dayNum <= 28) counts[3]++;
      else counts[4]++;
    }

    const points: ReportChartPoint[] = labels.map((label, idx) => ({
      key: keys[idx],
      label,
      count: counts[idx]
    }));

    return {
      mode,
      points,
      labels,
      counts,
      totalInChart: counts.reduce((sum, n) => sum + n, 0)
    };
  }

  if (mode === 'custom') {
    const dayYmds = eachYmdInRange(startDateStr.trim(), endDateStr.trim());
    const countByYmd = new Map<string, number>();
    for (const ymd of dayYmds) {
      countByYmd.set(ymd, 0);
    }

    for (const entry of scheduledEntries) {
      const localYmd = extractCalendarYmdInTimeZone(entry.scheduledDate, timeZone);
      if (!localYmd || !countByYmd.has(localYmd)) continue;
      countByYmd.set(localYmd, (countByYmd.get(localYmd) ?? 0) + 1);
    }

    const points: ReportChartPoint[] = dayYmds.map((ymd) => ({
      key: ymd,
      label: formatCalendarDateEs(ymd, 'dd_mm'),
      count: countByYmd.get(ymd) ?? 0
    }));

    return {
      mode,
      points,
      labels: points.map((p) => p.label),
      counts: points.map((p) => p.count),
      totalInChart: points.reduce((sum, p) => sum + p.count, 0)
    };
  }

  // 'weekly'
  const counts = [0, 0, 0, 0, 0, 0, 0];
  for (const entry of scheduledEntries) {
    const localYmd = extractCalendarYmdInTimeZone(entry.scheduledDate, timeZone);
    if (!localYmd) continue;
    const jsDay = getWeekdayIndexFromYmd(localYmd); // 0=Dom, 1=Lun..6=Sab
    const idx = jsDay === 0 ? 6 : jsDay - 1;
    if (idx >= 0 && idx < 7) {
      counts[idx]++;
    }
  }

  const points: ReportChartPoint[] = WEEKLY_CHART_LABELS.map((label, idx) => ({
    key: WEEKLY_CHART_KEYS[idx],
    label,
    count: counts[idx]
  }));

  return {
    mode,
    points,
    labels: [...WEEKLY_CHART_LABELS],
    counts,
    totalInChart: counts.reduce((sum, n) => sum + n, 0)
  };
}

/**
 * Calcula las métricas operativas y físicas puras de un período para un complejo.
 */
export function computeOperationalReportMetrics(
  params: ComputeOperationalReportMetricsParams
): OperationalReportMetrics {
  const {
    targetIds = [],
    bookings,
    courts = [],
    venueProfile = null,
    temporalContext,
    startDateStr,
    endDateStr,
    periodType = 'weekly',
    defaultCourtPrice = 15000
  } = params;

  const timeZone = resolveTemporalTimeZone(temporalContext ?? venueProfile);
  const periodRange = parseYmdRangeToPeriod(startDateStr, endDateStr, periodType, timeZone);
  const startMs = periodRange.current.start.getTime();
  const endMs = periodRange.current.end.getTime();

  const allowedComplexIds = normalizeTargetComplexIds(targetIds);
  const seenIds = new Set<string>();
  const scheduledEntries: Array<{ booking: BookingMetricSource; scheduledDate: Date }> = [];

  for (const booking of bookings) {
    if (!booking) continue;
    if (allowedComplexIds.size > 0 && !matchesStrictComplexScope(booking, allowedComplexIds)) {
      continue;
    }

    if (booking.id !== undefined && booking.id !== null && String(booking.id) !== '') {
      const bId = String(booking.id);
      if (seenIds.has(bId)) continue;
      seenIds.add(bId);
    }

    const resolved = resolveScheduledBookingDate(booking, timeZone);
    if (!resolved.hasValidDate || !resolved.date) continue;

    const t = resolved.date.getTime();
    if (t >= startMs && t <= endMs) {
      scheduledEntries.push({
        booking,
        scheduledDate: resolved.date
      });
    }
  }

  const periodBookings = scheduledEntries.map((entry) => entry.booking);
  const activeBookings = periodBookings.filter((b) => !isEntityCancelled(b));
  const cancelledBookings = periodBookings.filter((b) => isEntityCancelled(b));

  const rawPlayedHours = activeBookings.reduce(
    (sum, b) => sum + calculateBookingDurationMinutes(b, timeZone) / 60,
    0
  );
  const totalPlayedHours = Math.round(rawPlayedHours);

  const resolvedCourts = courts.length > 0 ? courts : (venueProfile?.courts ?? []);
  const courtsCount = Math.max(1, resolvedCourts.length || 1);
  const totalCapacityHours = calculatePeriodCapacityHours(
    venueProfile,
    startDateStr,
    endDateStr,
    courtsCount,
    timeZone
  );
  const emptyAvailableHours = Math.max(0, totalCapacityHours - totalPlayedHours);
  const occupancyRate =
    totalCapacityHours > 0
      ? Math.round((totalPlayedHours / totalCapacityHours) * 100)
      : 0;

  const avgCourtPrice = getAverageCourtPrice(
    resolvedCourts,
    activeBookings,
    defaultCourtPrice
  );
  const lostIncome = Math.round(emptyAvailableHours * avgCourtPrice);

  const cancelCount = cancelledBookings.length;
  const cancelRate =
    periodBookings.length > 0
      ? Math.round((cancelCount / periodBookings.length) * 100)
      : 0;

  const totalCreatedBookings = periodBookings.length;
  const jogoCount = periodBookings.filter(isJogoAttributedBooking).length;
  const complejoCount = totalCreatedBookings - jogoCount;
  const pctComplejo =
    totalCreatedBookings > 0
      ? Math.round((complejoCount / totalCreatedBookings) * 100)
      : 100;
  const pctJogo =
    totalCreatedBookings > 0
      ? Math.round((jogoCount / totalCreatedBookings) * 100)
      : 0;

  const chartSeries = buildReportChartSeries({
    mode: periodType,
    startDateStr,
    endDateStr,
    timeZone,
    scheduledEntries
  });

  return {
    periodStartStr: startDateStr.trim(),
    periodEndStr: endDateStr.trim(),
    periodBookingsCount: periodBookings.length,
    activeBookingsCount: activeBookings.length,
    cancelledBookingsCount: cancelledBookings.length,
    totalPlayedHours,
    courtsCount,
    totalCapacityHours,
    emptyAvailableHours,
    occupancyRate,
    avgCourtPrice,
    lostIncome,
    cancelCount,
    cancelRate,
    complejoCount,
    jogoCount,
    pctComplejo,
    pctJogo,
    chartSeries
  };
}
