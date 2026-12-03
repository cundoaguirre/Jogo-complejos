import {
  addDaysToYmd,
  computeBookingEndAtMs,
  isValidYmd,
  normalizeComplexSchedule,
  parseClockTime,
  resolveOperationalWindow,
  timeToMinutes,
  utcMsToZonedParts,
  validateBookingAgainstWindow,
  zonedDateTimeToUtcMs,
  intervalsOverlapMs,
  type BookingWindowValidationReason,
  type NormalizedComplexSchedule,
  type OperationalWindow,
  type ResolvedBookingTemporal,
} from '../../../shared/temporal';
import { resolveExistingBookingTemporal } from '../../../lib/bookingLockProtocol';
import { areCourtsMutuallyBlocked, DURATION_OPTIONS } from '../../../lib/scheduleUtils';

export interface VenueHourConfig {
  day?: string;
  name?: string;
  open?: boolean;
  isClosed?: boolean;
  start?: string;
  end?: string;
  openTime?: string;
  closeTime?: string;
  crossesMidnight?: boolean;
}

export interface VenueScheduleInput {
  hours?: VenueHourConfig[];
  weeklySchedule?: Record<string, any>;
  timeZone?: string;
  hoursUpdatedAt?: any;
  scheduleUpdatedAt?: any;
  openTime?: string;
  closeTime?: string;
  crossesMidnight?: boolean;
}

export interface VenueScheduleWindow {
  isOpen: boolean;
  startMin: number;
  closeAbsMin: number;
  crossesMidnight: boolean;
  slots: string[];
  openAtMs: number | null;
  closeAtMs: number | null;
  timeZone: string;
  openTime: string;
  closeTime: string;
  operationalDate: string | null;
}

export interface AvailableBookingHoursParams {
  allHalfHourSlots: string[];
  durationMinutes: number;
  date: string;
  courtId: string | number;
  excludeBookingId?: string | number;
  existingBookings: any[];
  selectedCourt?: any;
  courts: any[];
  venue?: VenueScheduleInput | NormalizedComplexSchedule | null;
}

export interface CourtOccupancyParams {
  courtId: string | number;
  date: string;
  time: string;
  durationMinutes: number;
  excludeBookingId?: string | number;
  existingBookings: any[];
  courts: any[];
  venue?: VenueScheduleInput | NormalizedComplexSchedule | null;
}

export interface BookingTimeInterval {
  startMin: number;
  endMin: number;
}

export type DurationUnavailabilityReason =
  | BookingWindowValidationReason
  | 'COURT_OCCUPIED';

export interface AvailableDurationOption {
  duration: number;
  available: boolean;
  reason?: DurationUnavailabilityReason;
}

export interface AvailableDurationsParams {
  date: string;
  time: string;
  courtId: string | number;
  excludeBookingId?: string | number;
  existingBookings: any[];
  selectedCourt?: any;
  courts: any[];
  venue?: VenueScheduleInput | NormalizedComplexSchedule | null;
  candidateDurations?: readonly number[];
}

export interface ResolvedSlotRange {
  valid: boolean;
  startAtMs: number | null;
  endAtMs: number | null;
  operationalWindow: OperationalWindow | null;
  reason?: BookingWindowValidationReason;
}

function formatMinutesHHmm(totalMin: number): string {
  const modMin = ((totalMin % 1440) + 1440) % 1440;
  const hh = String(Math.floor(modMin / 60)).padStart(2, '0');
  const mm = String(modMin % 60).padStart(2, '0');
  return `${hh}:${mm}`;
}

function buildHalfHourSlotsFromEpochRange(
  openAtMs: number,
  closeAtMs: number,
  timeZone: string
): string[] {
  if (closeAtMs <= openAtMs) return [];
  const slots: string[] = [];
  const seen = new Set<string>();
  const stepMs = 30 * 60_000;
  for (let ms = openAtMs; ms < closeAtMs; ms += stepMs) {
    const label = utcMsToZonedParts(ms, timeZone).hhmm;
    if (!seen.has(label)) {
      seen.add(label);
      slots.push(label);
    }
  }
  return slots;
}

function buildHalfHourSlotsFromMinuteRange(startMin: number, closeAbsMin: number): string[] {
  if (closeAbsMin <= startMin) return [];
  const slots: string[] = [];
  for (let m = startMin; m < closeAbsMin; m += 30) {
    const label = formatMinutesHHmm(m);
    if (!slots.includes(label)) {
      slots.push(label);
    }
  }
  return slots;
}

/**
 * Resuelve la ventana horaria del complejo para una fecha operativa (YYYY-MM-DD)
 * usando exclusivamente `src/shared/temporal/` (sin extensión Opción B ni truncados).
 */
export function getVenueScheduleWindow(
  venue?: VenueScheduleInput | NormalizedComplexSchedule | null,
  dateYmd?: string
): VenueScheduleWindow {
  const schedule = normalizeComplexSchedule(venue);

  if (dateYmd !== undefined && dateYmd !== '') {
    if (!isValidYmd(dateYmd)) {
      return {
        isOpen: false,
        startMin: 0,
        closeAbsMin: 0,
        crossesMidnight: false,
        slots: [],
        openAtMs: null,
        closeAtMs: null,
        timeZone: schedule.timeZone,
        openTime: schedule.openTime,
        closeTime: schedule.closeTime,
        operationalDate: null,
      };
    }

    const opWindow = resolveOperationalWindow(schedule, dateYmd);
    const dayCfg = schedule.days[opWindow.weekday];

    if (!opWindow.isOpen || opWindow.openAtMs === null || opWindow.closeAtMs === null) {
      return {
        isOpen: false,
        startMin: 0,
        closeAbsMin: 0,
        crossesMidnight: false,
        slots: [],
        openAtMs: null,
        closeAtMs: null,
        timeZone: opWindow.timeZone,
        openTime: opWindow.openTime,
        closeTime: opWindow.closeTime,
        operationalDate: opWindow.operationalDate,
      };
    }

    return {
      isOpen: true,
      startMin: dayCfg.openMinutes,
      closeAbsMin: dayCfg.closeAbsoluteMinutes,
      crossesMidnight: opWindow.crossesMidnight,
      slots: buildHalfHourSlotsFromEpochRange(
        opWindow.openAtMs,
        opWindow.closeAtMs,
        opWindow.timeZone
      ),
      openAtMs: opWindow.openAtMs,
      closeAtMs: opWindow.closeAtMs,
      timeZone: opWindow.timeZone,
      openTime: opWindow.openTime,
      closeTime: opWindow.closeTime,
      operationalDate: opWindow.operationalDate,
    };
  }

  const startParsed = parseClockTime(schedule.openTime);
  const startMin = startParsed.ok ? startParsed.minutesFromMidnight : 14 * 60;
  const closeParsed = parseClockTime(schedule.closeTime);
  const closeMin = closeParsed.ok
    ? closeParsed.minutesFromMidnight === 0 || closeParsed.is2400
      ? 1440
      : closeParsed.minutesFromMidnight
    : 1440;
  const hasEqualOpenClose =
    startParsed.ok &&
    closeParsed.ok &&
    (startParsed.rawHhmm === closeParsed.rawHhmm ||
      startParsed.minutesFromMidnight === closeMin);
  const scheduleDays = Object.values(schedule.days);
  const allExplicitDaysClosedOrInvalid =
    schedule.source !== 'default' && scheduleDays.every((d) => !d.isOpen || !d.isValid);
  const crossesMidnight =
    !hasEqualOpenClose && !allExplicitDaysClosedOrInvalid && closeMin < 1440 && closeMin < startMin;
  const closeAbsMin = crossesMidnight ? closeMin + 1440 : closeMin;
  const isOpen =
    !hasEqualOpenClose && !allExplicitDaysClosedOrInvalid && closeAbsMin > startMin;

  return {
    isOpen,
    startMin: isOpen ? startMin : 0,
    closeAbsMin: isOpen ? closeAbsMin : 0,
    crossesMidnight,
    slots: isOpen ? buildHalfHourSlotsFromMinuteRange(startMin, closeAbsMin) : [],
    openAtMs: null,
    closeAtMs: null,
    timeZone: schedule.timeZone,
    openTime: schedule.openTime,
    closeTime: schedule.closeTime,
    operationalDate: null,
  };
}

export function getVenueHalfHourSlots(
  venue?: VenueScheduleInput | NormalizedComplexSchedule | null,
  dateYmd?: string
): string[] {
  return getVenueScheduleWindow(venue, dateYmd).slots;
}

/**
 * Normaliza un minuto del día sobre la línea temporal continua de la ventana dada
 * (solo cuando la ventana explícitamente cruza la medianoche).
 */
export function normalizeTimeToOperationalDay(
  rawMin: number,
  scheduleStartMin: number,
  closeAbsMin: number
): number {
  if (scheduleStartMin <= 0 || rawMin >= scheduleStartMin) {
    return rawMin;
  }

  if (closeAbsMin > 1440) {
    const postMidnightClose = closeAbsMin - 1440;
    if (rawMin <= postMidnightClose) {
      return rawMin + 1440;
    }
  }

  return rawMin;
}

/**
 * Resuelve la representación temporal de una reserva existente para Agenda,
 * respetando `endTime` / `durationMinutes` y manteniendo compatibilidad legacy (60 min)
 * únicamente cuando ambos faltan por completo.
 */
export function resolveBookingTemporalForAgenda(
  booking: any,
  scheduleOrVenue?: NormalizedComplexSchedule | VenueScheduleInput | null
): ResolvedBookingTemporal {
  const schedule = normalizeComplexSchedule(scheduleOrVenue);
  const resolved = resolveExistingBookingTemporal(booking, schedule);
  if (!resolved.valid && resolved.reason === 'MISSING_END_OR_DURATION') {
    return resolveExistingBookingTemporal(
      { ...booking, durationMinutes: 60 },
      schedule
    );
  }
  return resolved;
}

/**
 * Resuelve el intervalo [startMin, endMin) de una reserva existente en minutos relativos
 * a la ventana operativa dada.
 */
export function resolveBookingInterval(
  booking: any,
  scheduleStartMin: number,
  closeAbsMin: number
): BookingTimeInterval | null {
  const startStr =
    booking?.startTime ||
    booking?.time ||
    (booking?.start_time && String(booking.start_time).includes('T')
      ? String(booking.start_time).split('T')[1].substring(0, 5)
      : '');
  const endStr =
    booking?.endTime ||
    (booking?.end_time && String(booking.end_time).includes('T')
      ? String(booking.end_time).split('T')[1].substring(0, 5)
      : '');
  if (!startStr) return null;

  const startParsed = parseClockTime(startStr);
  if (!startParsed.ok) return null;

  const startMin = normalizeTimeToOperationalDay(
    startParsed.minutesFromMidnight,
    scheduleStartMin,
    closeAbsMin
  );

  let endMin: number;
  if (endStr) {
    const endParsed = parseClockTime(endStr);
    if (!endParsed.ok) return null;
    const rawEnd = endParsed.is2400 ? 1440 : endParsed.minutesFromMidnight;
    endMin = normalizeTimeToOperationalDay(rawEnd, scheduleStartMin, closeAbsMin);
    if (endMin <= startMin) {
      endMin += 1440;
    }
  } else {
    const rawDuration = Number(booking?.durationMinutes);
    const fallbackDuration =
      Number.isFinite(rawDuration) && rawDuration > 0 ? rawDuration : 60;
    endMin = startMin + fallbackDuration;
  }

  return { startMin, endMin };
}

/**
 * Convierte un slot (fecha operativa + hora HH:mm + duración) a instantes epoch ms [startAtMs, endAtMs)
 * sin validar límites de apertura/cierre (útil para evaluar ocupación en horarios históricos).
 */
export function resolveSlotClockInstants(params: {
  date: string;
  time: string;
  durationMinutes: number;
  schedule: NormalizedComplexSchedule;
}): {
  ok: boolean;
  startAtMs: number | null;
  endAtMs: number | null;
  opWindow: OperationalWindow | null;
} {
  const { date, time, durationMinutes, schedule } = params;
  if (!isValidYmd(date)) {
    return { ok: false, startAtMs: null, endAtMs: null, opWindow: null };
  }

  const parsedStart = parseClockTime(time);
  if (!parsedStart.ok || parsedStart.is2400) {
    return { ok: false, startAtMs: null, endAtMs: null, opWindow: null };
  }

  const opWindow = resolveOperationalWindow(schedule, date);
  const dayCfg = schedule.days[opWindow.weekday];
  const isPostMidnightSlot =
    opWindow.isOpen &&
    opWindow.crossesMidnight &&
    parsedStart.minutesFromMidnight < dayCfg.openMinutes &&
    parsedStart.minutesFromMidnight <= dayCfg.closeTimeMinutes;

  const slotCalendarDate = isPostMidnightSlot ? addDaysToYmd(date, 1) : date;
  const startConv = zonedDateTimeToUtcMs(
    slotCalendarDate,
    parsedStart.hhmm,
    schedule.timeZone,
    { onNonexistent: 'reject', onAmbiguous: 'earlier' }
  );
  if (!startConv.ok || startConv.utcMs === null) {
    return { ok: false, startAtMs: null, endAtMs: null, opWindow };
  }

  const endAtMs = computeBookingEndAtMs(startConv.utcMs, durationMinutes);
  if (endAtMs === null) {
    return { ok: false, startAtMs: null, endAtMs: null, opWindow };
  }

  return {
    ok: true,
    startAtMs: startConv.utcMs,
    endAtMs,
    opWindow,
  };
}

/**
 * Resuelve y valida un slot candidato (fecha operativa + hora + duración) contra la ventana operativa
 * del complejo en `src/shared/temporal/`.
 */
export function resolveSlotWindowMs(params: {
  date: string;
  time: string;
  durationMinutes: number;
  scheduleOrVenue?: NormalizedComplexSchedule | VenueScheduleInput | null;
}): ResolvedSlotRange {
  const schedule = normalizeComplexSchedule(params.scheduleOrVenue);
  const clock = resolveSlotClockInstants({
    date: params.date,
    time: params.time,
    durationMinutes: params.durationMinutes,
    schedule,
  });

  if (!clock.opWindow) {
    return {
      valid: false,
      startAtMs: null,
      endAtMs: null,
      operationalWindow: null,
      reason: 'BOOKING_INVALID_TEMPORAL',
    };
  }

  if (!clock.opWindow.isOpen || clock.opWindow.openAtMs === null || clock.opWindow.closeAtMs === null) {
    return {
      valid: false,
      startAtMs: clock.startAtMs,
      endAtMs: clock.endAtMs,
      operationalWindow: clock.opWindow,
      reason: 'COMPLEX_CLOSED',
    };
  }

  if (!clock.ok || clock.startAtMs === null || clock.endAtMs === null) {
    const parsedTime = parseClockTime(params.time);
    const reason: BookingWindowValidationReason =
      parsedTime.ok && parsedTime.is2400
        ? 'EXCEEDS_CLOSING_TIME'
        : 'BOOKING_INVALID_TEMPORAL';
    return {
      valid: false,
      startAtMs: null,
      endAtMs: null,
      operationalWindow: clock.opWindow,
      reason,
    };
  }

  const temporalCandidate: ResolvedBookingTemporal = {
    valid: true,
    sourceFormat: 'operational_date_with_times',
    timeZone: schedule.timeZone,
    startAtMs: clock.startAtMs,
    endAtMs: clock.endAtMs,
    durationMinutes: params.durationMinutes,
    operationalDate: params.date,
    startCalendarDate: utcMsToZonedParts(clock.startAtMs, schedule.timeZone).ymd,
    endCalendarDate: utcMsToZonedParts(clock.endAtMs, schedule.timeZone).ymd,
    calendarDatesSpanned: [],
    startTime: utcMsToZonedParts(clock.startAtMs, schedule.timeZone).hhmm,
    endTime: utcMsToZonedParts(clock.endAtMs, schedule.timeZone).hhmm,
    crossesMidnight: false,
    isCancelled: false,
  };

  const validation = validateBookingAgainstWindow(
    temporalCandidate,
    clock.opWindow,
    schedule
  );

  if (!validation.valid) {
    return {
      valid: false,
      startAtMs: clock.startAtMs,
      endAtMs: clock.endAtMs,
      operationalWindow: clock.opWindow,
      reason: validation.reason,
    };
  }

  return {
    valid: true,
    startAtMs: clock.startAtMs,
    endAtMs: clock.endAtMs,
    operationalWindow: clock.opWindow,
  };
}

function getRelevantActiveBookingIntervalsMs(params: {
  bookings: any[];
  courtId: string | number;
  courts: any[];
  schedule: NormalizedComplexSchedule;
  excludeBookingId?: string | number;
  selectedCourt?: any;
  windowOpenAtMs?: number | null;
  windowCloseAtMs?: number | null;
}): Array<{ startAtMs: number; endAtMs: number }> {
  const {
    bookings,
    courtId,
    courts,
    schedule,
    excludeBookingId,
    selectedCourt,
    windowOpenAtMs,
    windowCloseAtMs,
  } = params;

  const targetCourt =
    selectedCourt || (courts || []).find((c) => String(c?.id) === String(courtId));

  const intervals: Array<{ startAtMs: number; endAtMs: number }> = [];

  for (const b of bookings || []) {
    if (!b) continue;
    if (
      excludeBookingId !== undefined &&
      excludeBookingId !== null &&
      excludeBookingId !== '' &&
      String(b.id) === String(excludeBookingId)
    ) {
      continue;
    }

    const bStatus = String(b.status || '').toLowerCase().trim();
    if (bStatus === 'cancelado' || bStatus === 'cancelled' || bStatus === 'canceled') {
      continue;
    }

    const bookingCourtId = b.courtId ?? b.court_id;
    const sameCourt =
      String(bookingCourtId) === String(courtId) ||
      Boolean(
        targetCourt &&
          (b.court_name === targetCourt.name || b.courtName === targetCourt.name)
      );
    const isOverlapBlocked = areCourtsMutuallyBlocked(courtId, bookingCourtId, courts);
    if (!sameCourt && !isOverlapBlocked) continue;

    const temporal = resolveBookingTemporalForAgenda(b, schedule);
    if (!temporal.valid || temporal.startAtMs === null || temporal.endAtMs === null) {
      continue;
    }

    if (
      typeof windowOpenAtMs === 'number' &&
      typeof windowCloseAtMs === 'number' &&
      !intervalsOverlapMs(temporal.startAtMs, temporal.endAtMs, windowOpenAtMs, windowCloseAtMs)
    ) {
      continue;
    }

    intervals.push({
      startAtMs: temporal.startAtMs,
      endAtMs: temporal.endAtMs,
    });
  }

  return intervals;
}

/**
 * Devuelve los horarios de inicio disponibles dentro de `allHalfHourSlots`
 * para una cancha, fecha y duración determinadas, validando:
 * - Ventana operativa real del complejo (`openAtMs <= startAtMs` y `endAtMs <= closeAtMs`)
 * - Cero superposiciones con reservas activas en la cancha y canchas mutuamente bloqueadas
 *   (incluso cruces de medianoche o registros guardados con fecha calendario D+1).
 */
export function getAvailableBookingHours(params: AvailableBookingHoursParams): string[] {
  const {
    allHalfHourSlots,
    durationMinutes,
    date,
    courtId,
    excludeBookingId,
    existingBookings,
    selectedCourt,
    courts,
    venue,
  } = params;

  if (!allHalfHourSlots || allHalfHourSlots.length === 0 || !isValidYmd(date)) {
    return [];
  }

  const parsedDur = Number(durationMinutes);
  const effectiveDuration = Number.isFinite(parsedDur) && parsedDur > 0 ? parsedDur : 60;
  const schedule = normalizeComplexSchedule(venue);
  const opWindow = resolveOperationalWindow(schedule, date);

  if (!opWindow.isOpen || opWindow.openAtMs === null || opWindow.closeAtMs === null) {
    return [];
  }

  const activeIntervals = getRelevantActiveBookingIntervalsMs({
    bookings: existingBookings,
    courtId,
    courts,
    schedule,
    excludeBookingId,
    selectedCourt,
    windowOpenAtMs: opWindow.openAtMs,
    windowCloseAtMs: opWindow.closeAtMs,
  });

  const result: string[] = [];
  for (const timeStr of allHalfHourSlots) {
    const slotRes = resolveSlotWindowMs({
      date,
      time: timeStr,
      durationMinutes: effectiveDuration,
      scheduleOrVenue: schedule,
    });
    if (!slotRes.valid || slotRes.startAtMs === null || slotRes.endAtMs === null) {
      continue;
    }

    const hasCollision = activeIntervals.some((interval) =>
      intervalsOverlapMs(slotRes.startAtMs!, slotRes.endAtMs!, interval.startAtMs, interval.endAtMs)
    );

    if (!hasCollision && !result.includes(timeStr)) {
      result.push(timeStr);
    }
  }

  return result;
}

/**
 * Evalúa si una cancha específica está ocupada por otra reserva activa para la fecha,
 * hora de inicio y duración indicadas (considerando bloqueos mutuos entre canchas).
 */
export function isCourtOccupiedAtBookingTime(params: CourtOccupancyParams): boolean {
  const {
    courtId,
    date,
    time,
    durationMinutes,
    excludeBookingId,
    existingBookings,
    courts,
    venue,
  } = params;

  if (!date || !time || courtId === undefined || courtId === null || courtId === '') {
    return false;
  }

  const parsedDur = Number(durationMinutes);
  const effectiveDuration = Number.isFinite(parsedDur) && parsedDur > 0 ? parsedDur : 60;
  const schedule = normalizeComplexSchedule(venue);

  const slotClock = resolveSlotClockInstants({
    date,
    time,
    durationMinutes: effectiveDuration,
    schedule,
  });
  if (!slotClock.ok || slotClock.startAtMs === null || slotClock.endAtMs === null) {
    return false;
  }

  const activeIntervals = getRelevantActiveBookingIntervalsMs({
    bookings: existingBookings,
    courtId,
    courts,
    schedule,
    excludeBookingId,
  });

  return activeIntervals.some((interval) =>
    intervalsOverlapMs(slotClock.startAtMs!, slotClock.endAtMs!, interval.startAtMs, interval.endAtMs)
  );
}

/**
 * Evalúa qué duraciones (30, 60, 90 min) son válidas para un horario de inicio,
 * adaptándose al tiempo restante antes del cierre y a las reservas posteriores.
 */
export function getAvailableDurationsForSlot(
  params: AvailableDurationsParams
): AvailableDurationOption[] {
  const {
    date,
    time,
    courtId,
    excludeBookingId,
    existingBookings,
    selectedCourt,
    courts,
    venue,
    candidateDurations = DURATION_OPTIONS,
  } = params;

  const schedule = normalizeComplexSchedule(venue);
  const opWindow = isValidYmd(date) ? resolveOperationalWindow(schedule, date) : null;

  const activeIntervals =
    opWindow && opWindow.isOpen && opWindow.openAtMs !== null && opWindow.closeAtMs !== null
      ? getRelevantActiveBookingIntervalsMs({
          bookings: existingBookings,
          courtId,
          courts,
          schedule,
          excludeBookingId,
          selectedCourt,
          windowOpenAtMs: opWindow.openAtMs,
          windowCloseAtMs: opWindow.closeAtMs,
        })
      : [];

  return candidateDurations.map((dur) => {
    if (!isValidYmd(date) || !time) {
      return { duration: dur, available: false, reason: 'BOOKING_INVALID_TEMPORAL' };
    }

    const slotRes = resolveSlotWindowMs({
      date,
      time,
      durationMinutes: dur,
      scheduleOrVenue: schedule,
    });

    if (!slotRes.valid || slotRes.startAtMs === null || slotRes.endAtMs === null) {
      return {
        duration: dur,
        available: false,
        reason: slotRes.reason || 'EXCEEDS_CLOSING_TIME',
      };
    }

    const hasCollision = activeIntervals.some((interval) =>
      intervalsOverlapMs(slotRes.startAtMs!, slotRes.endAtMs!, interval.startAtMs, interval.endAtMs)
    );
    if (hasCollision) {
      return {
        duration: dur,
        available: false,
        reason: 'COURT_OCCUPIED',
      };
    }

    return {
      duration: dur,
      available: true,
    };
  });
}

export { timeToMinutes };
