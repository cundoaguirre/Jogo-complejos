import {
  isNormalizedComplexSchedule,
  normalizeComplexSchedule,
  parseClockTime,
  resolveOperationalWindow,
} from './complexSchedule';
import {
  addDaysToYmd,
  DEFAULT_COMPLEX_TIMEZONE,
  getCalendarDatesInRange,
  isValidYmd,
  resolveComplexTimeZone,
  utcMsToZonedParts,
  zonedDateTimeToUtcMs,
  type ZonedDateTimeConversionOptions,
} from './timezone';
import type {
  BookingTemporalClassification,
  BookingTemporalSourceFormat,
  BookingWindowValidationResult,
  LocalToUtcResolutionKind,
  NormalizedComplexSchedule,
  OperationalWindow,
  ResolvedBookingTemporal,
} from './types';

export type BookingTemporalContext =
  | NormalizedComplexSchedule
  | {
      timeZone?: string;
      schedule?: NormalizedComplexSchedule | any;
    }
  | string
  | undefined
  | null;

export interface ResolveBookingTemporalOptions {
  onNonexistent?: ZonedDateTimeConversionOptions['onNonexistent'];
  onAmbiguous?: ZonedDateTimeConversionOptions['onAmbiguous'];
  /** Política explícita opcional cuando faltan tanto endTime como durationMinutes (por defecto falla sin inventar). */
  fallbackDurationMinutes?: number;
}

function resolveContext(context?: BookingTemporalContext): {
  timeZone: string;
  schedule: NormalizedComplexSchedule | null;
} {
  if (!context) {
    return { timeZone: DEFAULT_COMPLEX_TIMEZONE, schedule: null };
  }
  if (typeof context === 'string') {
    return { timeZone: resolveComplexTimeZone(context), schedule: null };
  }
  if (isNormalizedComplexSchedule(context)) {
    return { timeZone: context.timeZone, schedule: context };
  }
  const schedule = context.schedule ? normalizeComplexSchedule(context.schedule) : null;
  const timeZone = context.timeZone
    ? resolveComplexTimeZone(context.timeZone)
    : schedule?.timeZone ?? DEFAULT_COMPLEX_TIMEZONE;
  return { timeZone, schedule };
}

function isBookingCancelled(booking: any): boolean {
  const status = String(booking?.status || '').toLowerCase().trim();
  return status === 'cancelado' || status === 'cancelled' || status === 'canceled';
}

function makeUnresolved(
  reason: string,
  timeZone: string,
  isCancelled: boolean,
  operationalDate: string | null = null
): ResolvedBookingTemporal {
  return {
    valid: false,
    reason,
    sourceFormat: 'unresolved',
    timeZone,
    startAtMs: null,
    endAtMs: null,
    durationMinutes: null,
    operationalDate,
    startCalendarDate: null,
    endCalendarDate: null,
    calendarDatesSpanned: [],
    startTime: null,
    endTime: null,
    crossesMidnight: false,
    isCancelled,
  };
}

function parseInstantValue(raw: unknown): number | null {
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
    // Solo aceptar string como instante UTC directo si incluye zona horaria explícita (Z o ±HH:MM)
    if (/(?:Z|[+-]\d{2}:?\d{2})$/i.test(trimmed)) {
      const ms = Date.parse(trimmed);
      return Number.isFinite(ms) ? ms : null;
    }
    return null;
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

function parseNaiveIsoDateTime(
  raw: unknown
): { ymd: string; hhmm: string; second: number } | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  const match = /^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2})(?::(\d{2}))?(?:\.\d+)?$/.exec(trimmed);
  if (!match) return null;
  const ymd = match[1];
  const hhmm = match[2];
  const second = match[3] !== undefined ? Number(match[3]) : 0;
  if (!isValidYmd(ymd)) return null;
  const parsedTime = parseClockTime(hhmm);
  if (!parsedTime.ok || parsedTime.is2400) return null;
  if (second < 0 || second > 59) return null;
  return { ymd, hhmm: parsedTime.hhmm, second };
}

function extractClockTimeFromField(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const isoMatch = /^\d{4}-\d{2}-\d{2}T(\d{2}:\d{2})/.exec(trimmed);
  const candidate = isoMatch ? isoMatch[1] : trimmed;
  const parsed = parseClockTime(candidate);
  if (!parsed.ok) return null;
  return parsed.hhmm;
}

function parsePositiveDuration(raw: unknown): number | null {
  if (raw === null || raw === undefined || raw === '') return null;
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return null;
  return n;
}

function inferOperationalDate(
  startAtMs: number,
  startCalendarDate: string,
  explicitOperationalDate: string | null,
  schedule: NormalizedComplexSchedule | null,
  timeZone: string
): string {
  if (explicitOperationalDate && isValidYmd(explicitOperationalDate)) {
    return explicitOperationalDate;
  }
  if (schedule) {
    const prevYmd = addDaysToYmd(startCalendarDate, -1);
    const prevWindow = resolveOperationalWindow(schedule, prevYmd, { timeZone });
    if (
      prevWindow.isOpen &&
      prevWindow.crossesMidnight &&
      prevWindow.openAtMs !== null &&
      prevWindow.closeAtMs !== null &&
      startAtMs >= prevWindow.openAtMs &&
      startAtMs < prevWindow.closeAtMs
    ) {
      return prevYmd;
    }
  }
  return startCalendarDate;
}

function finalizeResolvedBooking(params: {
  sourceFormat: BookingTemporalSourceFormat;
  timeZone: string;
  startAtMs: number;
  endAtMs: number;
  explicitOperationalDate: string | null;
  schedule: NormalizedComplexSchedule | null;
  isCancelled: boolean;
  dstStatus?: { start?: LocalToUtcResolutionKind; end?: LocalToUtcResolutionKind };
}): ResolvedBookingTemporal {
  const {
    sourceFormat,
    timeZone,
    startAtMs,
    endAtMs,
    explicitOperationalDate,
    schedule,
    isCancelled,
    dstStatus,
  } = params;

  if (!Number.isFinite(startAtMs) || !Number.isFinite(endAtMs) || endAtMs <= startAtMs) {
    return makeUnresolved('INTERVALO_TEMPORAL_INVALIDO', timeZone, isCancelled, explicitOperationalDate);
  }

  const startParts = utcMsToZonedParts(startAtMs, timeZone);
  const endParts = utcMsToZonedParts(endAtMs, timeZone);
  const calendarDatesSpanned = getCalendarDatesInRange(startAtMs, endAtMs, timeZone);
  const durationMinutes = Math.round((endAtMs - startAtMs) / 60_000);
  const operationalDate = inferOperationalDate(
    startAtMs,
    startParts.ymd,
    explicitOperationalDate,
    schedule,
    timeZone
  );

  return {
    valid: true,
    sourceFormat,
    timeZone,
    startAtMs,
    endAtMs,
    durationMinutes,
    operationalDate,
    startCalendarDate: startParts.ymd,
    endCalendarDate: endParts.ymd,
    calendarDatesSpanned,
    startTime: startParts.hhmm,
    endTime: endParts.hhmm,
    crossesMidnight: calendarDatesSpanned.length > 1,
    isCancelled,
    ...(dstStatus ? { dstStatus } : {}),
  };
}

export function computeBookingEndAtMs(
  startAtMs: number,
  durationMinutes: number
): number | null {
  if (!Number.isFinite(startAtMs) || !Number.isFinite(durationMinutes) || durationMinutes <= 0) {
    return null;
  }
  return startAtMs + Math.round(durationMinutes * 60_000);
}

/**
 * Evalúa superposición entre dos intervalos semiabiertos [aStartMs, aEndMs) y [bStartMs, bEndMs).
 * Intervalos contiguos (aEndMs === bStartMs) NO se consideran superpuestos.
 */
export function intervalsOverlapMs(
  aStartMs: number,
  aEndMs: number,
  bStartMs: number,
  bEndMs: number
): boolean {
  if (
    !Number.isFinite(aStartMs) ||
    !Number.isFinite(aEndMs) ||
    !Number.isFinite(bStartMs) ||
    !Number.isFinite(bEndMs)
  ) {
    return false;
  }
  if (aEndMs <= aStartMs || bEndMs <= bStartMs) {
    return false;
  }
  return aStartMs < bEndMs && bStartMs < aEndMs;
}

/**
 * Resuelve la representación temporal canónica [startAtMs, endAtMs) de una reserva
 * sin mutar el input y sin inventar fechas faltantes.
 *
 * Orden de prioridad:
 * 1. startAtMs (+ endAtMs / endAt / durationMinutes)
 * 2. startAt (+ endAt / durationMinutes)
 * 3. operationalDate + startTime (+ durationMinutes / endTime)
 * 4. start_time ISO completo (+ end_time ISO / durationMinutes)
 * 5. date + startTime (+ durationMinutes / endTime)
 */
export function resolveBookingTemporal(
  booking: any,
  context?: BookingTemporalContext,
  options: ResolveBookingTemporalOptions = {}
): ResolvedBookingTemporal {
  const { timeZone, schedule } = resolveContext(context);
  const isCancelled = isBookingCancelled(booking);

  if (!booking || typeof booking !== 'object') {
    return makeUnresolved('RESERVA_VACIA_O_INVALIDA', timeZone, false);
  }

  const explicitOperationalDate = isValidYmd(booking.operationalDate)
    ? booking.operationalDate.trim()
    : null;
  const explicitDuration = parsePositiveDuration(booking.durationMinutes);
  const fallbackDuration = parsePositiveDuration(options.fallbackDurationMinutes);
  const onNonexistent = options.onNonexistent ?? 'reject';
  const onAmbiguous = options.onAmbiguous ?? 'earlier';

  // 1. canonical_epoch_ms
  if (typeof booking.startAtMs === 'number' && Number.isFinite(booking.startAtMs)) {
    const startAtMs = booking.startAtMs;
    let endAtMs: number | null = null;
    if (typeof booking.endAtMs === 'number' && Number.isFinite(booking.endAtMs)) {
      endAtMs = booking.endAtMs;
    } else {
      const parsedEndAt = parseInstantValue(booking.endAt);
      if (parsedEndAt !== null) {
        endAtMs = parsedEndAt;
      } else if (explicitDuration !== null) {
        endAtMs = computeBookingEndAtMs(startAtMs, explicitDuration);
      } else if (fallbackDuration !== null) {
        endAtMs = computeBookingEndAtMs(startAtMs, fallbackDuration);
      }
    }

    if (endAtMs === null) {
      return makeUnresolved('MISSING_END_OR_DURATION', timeZone, isCancelled, explicitOperationalDate);
    }

    return finalizeResolvedBooking({
      sourceFormat: 'canonical_epoch_ms',
      timeZone,
      startAtMs,
      endAtMs,
      explicitOperationalDate,
      schedule,
      isCancelled,
    });
  }

  // 2. canonical_timestamp
  const parsedStartAt = parseInstantValue(booking.startAt);
  if (parsedStartAt !== null) {
    let endAtMs = parseInstantValue(booking.endAt);
    if (endAtMs === null && explicitDuration !== null) {
      endAtMs = computeBookingEndAtMs(parsedStartAt, explicitDuration);
    } else if (endAtMs === null && fallbackDuration !== null) {
      endAtMs = computeBookingEndAtMs(parsedStartAt, fallbackDuration);
    }
    if (endAtMs === null) {
      return makeUnresolved('MISSING_END_OR_DURATION', timeZone, isCancelled, explicitOperationalDate);
    }

    return finalizeResolvedBooking({
      sourceFormat: 'canonical_timestamp',
      timeZone,
      startAtMs: parsedStartAt,
      endAtMs,
      explicitOperationalDate,
      schedule,
      isCancelled,
    });
  }

  // Extraer horarios de inicio/fin en formato HH:mm para pasos 3, 4 y 5
  const rawStartTime =
    extractClockTimeFromField(booking.startTime) ??
    extractClockTimeFromField(booking.time) ??
    extractClockTimeFromField(booking.start_time);

  const rawEndTime =
    extractClockTimeFromField(booking.endTime) ??
    extractClockTimeFromField(booking.end_time);

  const resolveEndFromStartAndWallClock = (
    startAtMs: number,
    startCalendarDate: string,
    startHHmm: string
  ): { ok: true; endAtMs: number; endDst?: LocalToUtcResolutionKind } | { ok: false; reason: string } => {
    if (explicitDuration !== null) {
      const endMs = computeBookingEndAtMs(startAtMs, explicitDuration);
      return endMs !== null
        ? { ok: true, endAtMs: endMs }
        : { ok: false, reason: 'DURACION_INVALIDA' };
    }
    if (rawEndTime !== null) {
      const startClock = parseClockTime(startHHmm);
      const endClock = parseClockTime(rawEndTime);
      if (startClock.ok && endClock.ok) {
        const startMin = startClock.minutesFromMidnight;
        const endMin = endClock.is2400 ? 1440 : endClock.minutesFromMidnight;
        const endDateYmd =
          endMin <= startMin ? addDaysToYmd(startCalendarDate, 1) : startCalendarDate;
        const endHHmm = endClock.is2400 ? '00:00' : endClock.hhmm;
        const endConv = zonedDateTimeToUtcMs(endDateYmd, endHHmm, timeZone, {
          onNonexistent,
          onAmbiguous,
        });
        if (!endConv.ok || endConv.utcMs === null) {
          return { ok: false, reason: endConv.reason || 'END_DST_ERROR' };
        }
        return {
          ok: true,
          endAtMs: endConv.utcMs,
          endDst: endConv.status === 'invalid_input' ? undefined : endConv.status,
        };
      }
    }
    if (fallbackDuration !== null) {
      const endMs = computeBookingEndAtMs(startAtMs, fallbackDuration);
      return endMs !== null
        ? { ok: true, endAtMs: endMs }
        : { ok: false, reason: 'DURACION_INVALIDA' };
    }
    return { ok: false, reason: 'MISSING_END_OR_DURATION' };
  };

  // 3. operational_date_with_times
  if (explicitOperationalDate && rawStartTime !== null) {
    let startCalendarDate = explicitOperationalDate;
    if (isValidYmd(booking.date) && booking.date.trim() !== explicitOperationalDate) {
      startCalendarDate = booking.date.trim();
    } else if (schedule) {
      const opWin = resolveOperationalWindow(schedule, explicitOperationalDate, { timeZone });
      const dayConfig = schedule.days[opWin.weekday];
      const parsedStart = parseClockTime(rawStartTime);
      if (
        opWin.isOpen &&
        dayConfig.crossesMidnight &&
        parsedStart.ok &&
        !parsedStart.is2400 &&
        parsedStart.minutesFromMidnight < dayConfig.openMinutes &&
        parsedStart.minutesFromMidnight <= dayConfig.closeTimeMinutes
      ) {
        startCalendarDate = addDaysToYmd(explicitOperationalDate, 1);
      }
    }

    const startConv = zonedDateTimeToUtcMs(startCalendarDate, rawStartTime, timeZone, {
      onNonexistent,
      onAmbiguous,
    });
    if (!startConv.ok || startConv.utcMs === null) {
      return makeUnresolved(
        startConv.reason || 'START_TIME_UNRESOLVABLE',
        timeZone,
        isCancelled,
        explicitOperationalDate
      );
    }

    const endRes = resolveEndFromStartAndWallClock(
      startConv.utcMs,
      startCalendarDate,
      rawStartTime
    );
    if (!endRes.ok || 'reason' in endRes) {
      const reason = 'reason' in endRes ? endRes.reason : 'END_TIME_UNRESOLVABLE';
      return makeUnresolved(reason, timeZone, isCancelled, explicitOperationalDate);
    }

    return finalizeResolvedBooking({
      sourceFormat: 'operational_date_with_times',
      timeZone,
      startAtMs: startConv.utcMs,
      endAtMs: endRes.endAtMs,
      explicitOperationalDate,
      schedule,
      isCancelled,
      dstStatus: {
        start: startConv.status === 'invalid_input' ? undefined : startConv.status,
        end: endRes.endDst,
      },
    });
  }

  // 4. iso_datetime (priorizar ISO explícito con TZ, o ISO completo sin `date`+`startTime` legacy)
  const isoStartWithTz = parseInstantValue(booking.start_time);
  if (isoStartWithTz !== null) {
    let endAtMs = parseInstantValue(booking.end_time);
    if (endAtMs === null && explicitDuration !== null) {
      endAtMs = computeBookingEndAtMs(isoStartWithTz, explicitDuration);
    } else if (endAtMs === null && fallbackDuration !== null) {
      endAtMs = computeBookingEndAtMs(isoStartWithTz, fallbackDuration);
    }
    if (endAtMs === null) {
      return makeUnresolved('MISSING_END_OR_DURATION', timeZone, isCancelled, explicitOperationalDate);
    }

    return finalizeResolvedBooking({
      sourceFormat: 'iso_datetime',
      timeZone,
      startAtMs: isoStartWithTz,
      endAtMs,
      explicitOperationalDate,
      schedule,
      isCancelled,
    });
  }

  const hasLegacyDateAndStart = isValidYmd(booking.date) && Boolean(extractClockTimeFromField(booking.startTime) || extractClockTimeFromField(booking.time));
  if (!hasLegacyDateAndStart) {
    const naiveStart = parseNaiveIsoDateTime(booking.start_time);
    if (naiveStart) {
      const startConv = zonedDateTimeToUtcMs(naiveStart.ymd, naiveStart.hhmm, timeZone, {
        onNonexistent,
        onAmbiguous,
        second: naiveStart.second,
      });
      if (!startConv.ok || startConv.utcMs === null) {
        return makeUnresolved(
          startConv.reason || 'START_TIME_UNRESOLVABLE',
          timeZone,
          isCancelled,
          explicitOperationalDate
        );
      }

      let endAtMs: number | null = null;
      let endDst: LocalToUtcResolutionKind | undefined;
      if (explicitDuration !== null) {
        endAtMs = computeBookingEndAtMs(startConv.utcMs, explicitDuration);
      } else {
        const naiveEnd = parseNaiveIsoDateTime(booking.end_time);
        if (naiveEnd) {
          let endYmd = naiveEnd.ymd;
          if (endYmd === naiveStart.ymd && naiveEnd.hhmm <= naiveStart.hhmm) {
            endYmd = addDaysToYmd(naiveEnd.ymd, 1);
          }
          const endConv = zonedDateTimeToUtcMs(endYmd, naiveEnd.hhmm, timeZone, {
            onNonexistent,
            onAmbiguous,
            second: naiveEnd.second,
          });
          if (!endConv.ok || endConv.utcMs === null) {
            return makeUnresolved(
              endConv.reason || 'END_TIME_UNRESOLVABLE',
              timeZone,
              isCancelled,
              explicitOperationalDate
            );
          }
          endAtMs = endConv.utcMs;
          endDst = endConv.status === 'invalid_input' ? undefined : endConv.status;
        } else if (fallbackDuration !== null) {
          endAtMs = computeBookingEndAtMs(startConv.utcMs, fallbackDuration);
        }
      }

      if (endAtMs === null) {
        return makeUnresolved('MISSING_END_OR_DURATION', timeZone, isCancelled, explicitOperationalDate);
      }

      return finalizeResolvedBooking({
        sourceFormat: 'iso_datetime',
        timeZone,
        startAtMs: startConv.utcMs,
        endAtMs,
        explicitOperationalDate,
        schedule,
        isCancelled,
        dstStatus: {
          start: startConv.status === 'invalid_input' ? undefined : startConv.status,
          end: endDst,
        },
      });
    }
  }

  // 5. legacy_date_with_times
  if (!isValidYmd(booking.date)) {
    return makeUnresolved('MISSING_OR_INVALID_DATE', timeZone, isCancelled, explicitOperationalDate);
  }
  if (rawStartTime === null) {
    return makeUnresolved('MISSING_OR_INVALID_START_TIME', timeZone, isCancelled, explicitOperationalDate);
  }

  const startCalendarDate = booking.date.trim();
  const startConv = zonedDateTimeToUtcMs(startCalendarDate, rawStartTime, timeZone, {
    onNonexistent,
    onAmbiguous,
  });
  if (!startConv.ok || startConv.utcMs === null) {
    return makeUnresolved(
      startConv.reason || 'START_TIME_UNRESOLVABLE',
      timeZone,
      isCancelled,
      explicitOperationalDate
    );
  }

  const endRes = resolveEndFromStartAndWallClock(
    startConv.utcMs,
    startCalendarDate,
    rawStartTime
  );
  if (!endRes.ok || 'reason' in endRes) {
    const reason = 'reason' in endRes ? endRes.reason : 'END_TIME_UNRESOLVABLE';
    return makeUnresolved(reason, timeZone, isCancelled, explicitOperationalDate);
  }

  return finalizeResolvedBooking({
    sourceFormat: 'legacy_date_with_times',
    timeZone,
    startAtMs: startConv.utcMs,
    endAtMs: endRes.endAtMs,
    explicitOperationalDate,
    schedule,
    isCancelled,
    dstStatus: {
      start: startConv.status === 'invalid_input' ? undefined : startConv.status,
      end: endRes.endDst,
    },
  });
}

/**
 * Valida que una reserva resuelta pertenezca íntegramente a la ventana operativa [openAtMs, closeAtMs).
 */
export function validateBookingAgainstWindow(
  bookingOrTemporal: ResolvedBookingTemporal | any,
  window: OperationalWindow,
  context?: BookingTemporalContext
): BookingWindowValidationResult {
  const temporal: ResolvedBookingTemporal =
    bookingOrTemporal &&
    typeof bookingOrTemporal === 'object' &&
    'sourceFormat' in bookingOrTemporal &&
    'startAtMs' in bookingOrTemporal
      ? (bookingOrTemporal as ResolvedBookingTemporal)
      : resolveBookingTemporal(bookingOrTemporal, context);

  if (!temporal.valid || temporal.startAtMs === null || temporal.endAtMs === null) {
    return {
      valid: false,
      reason: 'BOOKING_INVALID_TEMPORAL',
      window,
    };
  }

  if (!window.isOpen || window.openAtMs === null || window.closeAtMs === null) {
    return {
      valid: false,
      reason: 'COMPLEX_CLOSED',
      window,
    };
  }

  if (temporal.startAtMs < window.openAtMs) {
    return {
      valid: false,
      reason: 'OUTSIDE_OPENING_HOURS',
      window,
    };
  }

  if (temporal.endAtMs > window.closeAtMs) {
    return {
      valid: false,
      reason: 'EXCEEDS_CLOSING_TIME',
      window,
    };
  }

  return {
    valid: true,
    window,
  };
}

export function classifyBookingTemporalState(
  bookingOrTemporal: ResolvedBookingTemporal | any,
  nowMs: number = Date.now(),
  context?: BookingTemporalContext
): BookingTemporalClassification {
  const temporal: ResolvedBookingTemporal =
    bookingOrTemporal &&
    typeof bookingOrTemporal === 'object' &&
    'sourceFormat' in bookingOrTemporal &&
    'startAtMs' in bookingOrTemporal
      ? (bookingOrTemporal as ResolvedBookingTemporal)
      : resolveBookingTemporal(bookingOrTemporal, context);

  if (temporal.isCancelled) {
    return 'cancelado';
  }
  if (!temporal.valid || temporal.startAtMs === null || temporal.endAtMs === null) {
    return 'invalid';
  }
  if (nowMs >= temporal.startAtMs && nowMs < temporal.endAtMs) {
    return 'en_juego';
  }
  if (nowMs < temporal.startAtMs) {
    return 'proximo';
  }
  return 'jugado';
}
