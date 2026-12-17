export const WEEKDAY_KEYS = [
  'lunes',
  'martes',
  'miercoles',
  'jueves',
  'viernes',
  'sabado',
  'domingo',
] as const;

export type WeekdayKey = (typeof WEEKDAY_KEYS)[number];

export interface WeekdayMeta {
  key: WeekdayKey;
  label: string;
  jsDay: number; // 0 = Domingo .. 6 = Sábado
}

export interface DayScheduleERP {
  open: string;
  close: string;
  isClosed: boolean;
  crossesMidnight: boolean;
}

export interface DayScheduleSaaS {
  day: string;
  open: boolean;
  start: string;
  end: string;
}

export interface NormalizedDaySchedule {
  key: WeekdayKey;
  label: string;
  isOpen: boolean;
  isClosed: boolean;
  openTime: string;
  closeTime: string;
  openMinutes: number;
  closeTimeMinutes: number; // 1..1440 ('00:00'/'24:00' como cierre = 1440; madrugada ej. '02:00' = 120)
  closeAbsoluteMinutes: number; // Relativo al día operativo: openMinutes < closeAbsoluteMinutes
  crossesMidnight: boolean; // Solo true si cierra al día calendario siguiente (00:01..open-1)
  isValid: boolean;
  validationErrors: string[];
}

export type ScheduleSourceFormat = 'hours' | 'weeklySchedule' | 'legacy' | 'default';

export interface NormalizedComplexSchedule {
  timeZone: string;
  days: Record<WeekdayKey, NormalizedDaySchedule>;
  hours: DayScheduleSaaS[];
  weeklySchedule: Record<WeekdayKey, DayScheduleERP>;
  openTime: string;
  closeTime: string;
  crossesMidnight: boolean;
  source: ScheduleSourceFormat;
}

export type ScheduleValidationIssueCode =
  | 'INVALID_TIMEZONE'
  | 'INVALID_OPEN_TIME'
  | 'INVALID_CLOSE_TIME'
  | 'EQUAL_OPEN_CLOSE'
  | 'IMPOSSIBLE_WINDOW'
  | 'OVERNIGHT_OVERLAP_NEXT_DAY';

export interface ScheduleValidationIssue {
  code: ScheduleValidationIssueCode;
  day?: WeekdayKey;
  nextDay?: WeekdayKey;
  message: string;
}

export interface ScheduleValidationResult {
  valid: boolean;
  issues: ScheduleValidationIssue[];
}

export type LocalToUtcResolutionKind = 'exact' | 'ambiguous' | 'nonexistent';

export type LocalToUtcGapStrategy = 'reject' | 'shift_forward' | 'next_valid';

export type LocalToUtcAmbiguousStrategy = 'earlier' | 'later' | 'reject';

export interface ZonedDateTimeParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
  ymd: string;
  hhmm: string;
}

export interface ZonedToUtcResult {
  ok: boolean;
  utcMs: number | null;
  status: LocalToUtcResolutionKind | 'invalid_input';
  isAmbiguous: boolean;
  isNonexistent: boolean;
  candidateUtcMs?: number[];
  resolvedZonedParts?: ZonedDateTimeParts;
  reason?: string;
}

export interface OperationalWindow {
  operationalDate: string;
  weekday: WeekdayKey;
  timeZone: string;
  isOpen: boolean;
  crossesMidnight: boolean;
  openTime: string;
  closeTime: string;
  openAtMs: number | null;
  closeAtMs: number | null;
  calendarDatesSpanned: string[];
  dstOpenResolution?: LocalToUtcResolutionKind;
  dstCloseResolution?: LocalToUtcResolutionKind;
}

export type BookingTemporalSourceFormat =
  | 'canonical_epoch_ms'
  | 'canonical_timestamp'
  | 'operational_date_with_times'
  | 'iso_datetime'
  | 'legacy_date_with_times'
  | 'unresolved';

export type BookingTemporalClassification =
  | 'en_juego'
  | 'proximo'
  | 'jugado'
  | 'cancelado'
  | 'invalid';

export interface ResolvedBookingTemporal {
  valid: boolean;
  reason?: string;
  sourceFormat: BookingTemporalSourceFormat;
  timeZone: string;
  startAtMs: number | null;
  endAtMs: number | null;
  durationMinutes: number | null;
  operationalDate: string | null;
  startCalendarDate: string | null;
  endCalendarDate: string | null;
  calendarDatesSpanned: string[];
  startTime: string | null;
  endTime: string | null;
  crossesMidnight: boolean;
  isCancelled: boolean;
  dstStatus?: {
    start?: LocalToUtcResolutionKind;
    end?: LocalToUtcResolutionKind;
  };
}

export type BookingWindowValidationReason =
  | 'BOOKING_INVALID_TEMPORAL'
  | 'COMPLEX_CLOSED'
  | 'OUTSIDE_OPENING_HOURS'
  | 'EXCEEDS_CLOSING_TIME';

export interface BookingWindowValidationResult {
  valid: boolean;
  reason?: BookingWindowValidationReason;
  window: OperationalWindow;
}

export type TemporalContext =
  | NormalizedComplexSchedule
  | {
      timeZone?: unknown;
      countryCode?: unknown;
      country?: unknown;
      schedule?: NormalizedComplexSchedule | Record<string, any> | null;
    }
  | string
  | null
  | undefined;

export type ParsedTemporalKind =
  | 'instant'
  | 'naive_datetime'
  | 'calendar_date'
  | 'invalid';

export interface ParsedTemporalValue {
  valid: boolean;
  kind: ParsedTemporalKind;
  timeZone: string;
  /** Milisegundos UTC reales del instante. Es null cuando kind === 'calendar_date' o 'invalid'. */
  utcMs: number | null;
  /** Fecha calendario YYYY-MM-DD en la zona horaria del complejo (o la fecha calendario literal si kind === 'calendar_date'). */
  calendarDate: string | null;
  /** Hora reloj HH:mm en la zona horaria del complejo. Es null cuando kind === 'calendar_date' o 'invalid'. */
  clockTime: string | null;
  hasExplicitTime: boolean;
  hasExplicitOffset: boolean;
  parts: ZonedDateTimeParts | null;
  dstStatus?: LocalToUtcResolutionKind;
}

export interface ComplexDayBounds {
  ymd: string;
  timeZone: string;
  startMs: number;
  endMs: number;
  exclusiveEndMs: number;
}

export interface ComplexDateRange {
  startYmd: string;
  endYmd: string;
  timeZone: string;
  startMs: number;
  endMs: number;
  exclusiveEndMs: number;
}

export type ComplexPeriodKey =
  | 'today'
  | 'this_week'
  | 'last_week'
  | 'this_month'
  | 'last_month';

export type ComplexCustomPeriodMode = 'weekly' | 'monthly' | 'custom';

export interface ComplexPeriodRange {
  current: ComplexDateRange;
  previous: ComplexDateRange;
  compareLabel: string;
  timeZone: string;
}

export type CalendarDateFormatStyle =
  | 'dd_mm'
  | 'dd_mm_yyyy'
  | 'dd_mm_yy'
  | 'short_month'
  | 'short_month_year'
  | 'day_month_long'
  | 'day_de_month_long'
  | 'weekday_day_month_long'
  | 'month_year_heading';

export interface TimelineDayGroup {
  key: string;
  label: string;
  ymd: string | null;
}

