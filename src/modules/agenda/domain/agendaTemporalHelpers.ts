import {
  addDaysToYmd,
  classifyBookingTemporalState,
  intervalsOverlapMs,
  isValidYmd,
  normalizeComplexSchedule,
  resolveOperationalWindow,
  utcMsToZonedParts,
  zonedDateTimeToUtcMs,
  type NormalizedComplexSchedule,
  type OperationalWindow,
  type ResolvedBookingTemporal,
} from '../../../shared/temporal';
import { isBookingCancelledStatus } from '../../../lib/bookingLockProtocol';
import {
  areCourtsMutuallyBlocked,
  getCourtDefaultDuration,
} from '../../../lib/scheduleUtils';
import type { Match } from '../../../types';
import type {
  AgendaGridHourRow,
  AgendaSlotPrefill,
} from '../types/agenda.types';
import { resolveBookingTemporalForAgenda } from './bookingAvailability';

export interface AgendaBookingMatchWithTemporal {
  match: Match;
  temporal: ResolvedBookingTemporal;
}

export interface AgendaGridTimeline {
  opWindow: OperationalWindow | null;
  isOpenDay: boolean;
  isHistoricalClosedDay: boolean;
  rangeStartMs: number;
  rangeEndMs: number;
  hourRows: AgendaGridHourRow[];
  closingLabel: string;
  currentTimePos: number | null;
  currentTimeLabel: string;
}

export interface ClassifiedAgendaMatches {
  enJuego: AgendaBookingMatchWithTemporal[];
  proximos: AgendaBookingMatchWithTemporal[];
  jugados: AgendaBookingMatchWithTemporal[];
  cancelados: AgendaBookingMatchWithTemporal[];
}

const HOUR_MS = 3_600_000;
const HALF_HOUR_MS = 1_800_000;

/**
 * Resuelve la fecha operativa (YYYY-MM-DD) a la que pertenece una reserva en la grilla de Agenda.
 * Maneja:
 * - `operationalDate` explícita
 * - Reservas post-medianoche dentro de un turno que cruza medianoche (incluso si se guardaron con fecha calendario D+1)
 * - Reservas históricas que quedaron fuera de la nueva configuración horaria
 */
export function resolveBookingGridOperationalDate(
  booking: any,
  schedule: NormalizedComplexSchedule,
  preResolvedTemporal?: ResolvedBookingTemporal
): string | null {
  if (isValidYmd(booking?.operationalDate)) {
    return String(booking.operationalDate).trim();
  }

  const temporal = preResolvedTemporal || resolveBookingTemporalForAgenda(booking, schedule);
  if (temporal.valid && temporal.startAtMs !== null && temporal.startCalendarDate) {
    if (
      temporal.operationalDate &&
      temporal.operationalDate !== temporal.startCalendarDate
    ) {
      return temporal.operationalDate;
    }

    if (isValidYmd(booking?.date)) {
      const rawDate = String(booking.date).trim();
      if (rawDate === temporal.startCalendarDate) {
        return rawDate;
      }
      if (rawDate === addDaysToYmd(temporal.startCalendarDate, -1)) {
        return rawDate;
      }
    }

    return temporal.operationalDate || temporal.startCalendarDate;
  }

  if (isValidYmd(booking?.date)) {
    return String(booking.date).trim();
  }

  if (booking?.start_time && typeof booking.start_time === 'string') {
    const candidate = booking.start_time.split('T')[0];
    if (isValidYmd(candidate)) return candidate;
  }

  return null;
}

/**
 * Filtra las reservas activas (no canceladas) que corresponden a la fecha operativa seleccionada
 * para su visualización en grilla y conteo diario.
 */
export function getActiveMatchesForOperationalDate(
  matches: Match[],
  selectedDateStr: string,
  schedule: NormalizedComplexSchedule
): AgendaBookingMatchWithTemporal[] {
  if (!isValidYmd(selectedDateStr)) return [];
  const opWindow = resolveOperationalWindow(schedule, selectedDateStr);
  const results: AgendaBookingMatchWithTemporal[] = [];

  for (const m of matches || []) {
    if (!m) continue;
    if (isBookingCancelledStatus(m.status)) continue;

    const temporal = resolveBookingTemporalForAgenda(m, schedule);

    if (
      opWindow.isOpen &&
      opWindow.openAtMs !== null &&
      opWindow.closeAtMs !== null &&
      temporal.valid &&
      temporal.startAtMs !== null
    ) {
      if (
        temporal.startAtMs >= opWindow.openAtMs &&
        temporal.startAtMs < opWindow.closeAtMs
      ) {
        results.push({ match: m, temporal });
        continue;
      }
    }

    const opDate = resolveBookingGridOperationalDate(m, schedule, temporal);
    if (opDate === selectedDateStr) {
      results.push({ match: m, temporal });
    }
  }

  return results;
}

function floorHourInTimeZone(utcMs: number, timeZone: string): number {
  const parts = utcMsToZonedParts(utcMs, timeZone);
  const hhmm = `${String(parts.hour).padStart(2, '0')}:00`;
  const floored = zonedDateTimeToUtcMs(parts.ymd, hhmm, timeZone, {
    onNonexistent: 'shift_forward',
    onAmbiguous: 'earlier',
  });
  return floored.ok && floored.utcMs !== null
    ? floored.utcMs
    : Math.floor(utcMs / HOUR_MS) * HOUR_MS;
}

function ceilHourInTimeZone(utcMs: number, timeZone: string): number {
  const parts = utcMsToZonedParts(utcMs, timeZone);
  if (parts.minute === 0 && parts.second === 0) {
    return floorHourInTimeZone(utcMs, timeZone);
  }
  return floorHourInTimeZone(utcMs, timeZone) + HOUR_MS;
}

/**
 * Construye la línea temporal exacta de la grilla para `selectedDateStr`,
 * manteniendo visibles reservas históricas fuera del horario actual y ubicando
 * con precisión el indicador de hora actual según la zona horaria del complejo.
 */
export function resolveAgendaGridTimeline(params: {
  schedule: NormalizedComplexSchedule;
  selectedDateStr: string;
  dayActiveMatches: AgendaBookingMatchWithTemporal[];
  nowMs: number;
  slotHeight: number;
}): AgendaGridTimeline {
  const { schedule, selectedDateStr, dayActiveMatches, nowMs, slotHeight } = params;
  const tz = schedule.timeZone;
  const currentTimeLabel = utcMsToZonedParts(nowMs, tz).hhmm;

  if (!isValidYmd(selectedDateStr)) {
    return {
      opWindow: null,
      isOpenDay: false,
      isHistoricalClosedDay: false,
      rangeStartMs: 0,
      rangeEndMs: 0,
      hourRows: [],
      closingLabel: '00:00',
      currentTimePos: null,
      currentTimeLabel,
    };
  }

  const opWindow = resolveOperationalWindow(schedule, selectedDateStr);
  const hasHistoricalMatches = dayActiveMatches.length > 0;

  if (!opWindow.isOpen || opWindow.openAtMs === null || opWindow.closeAtMs === null) {
    if (!hasHistoricalMatches) {
      return {
        opWindow,
        isOpenDay: false,
        isHistoricalClosedDay: false,
        rangeStartMs: 0,
        rangeEndMs: 0,
        hourRows: [],
        closingLabel: opWindow.closeTime,
        currentTimePos: null,
        currentTimeLabel,
      };
    }

    let minStart = Infinity;
    let maxEnd = -Infinity;
    for (const item of dayActiveMatches) {
      if (item.temporal.valid && item.temporal.startAtMs !== null && item.temporal.endAtMs !== null) {
        if (item.temporal.startAtMs < minStart) minStart = item.temporal.startAtMs;
        if (item.temporal.endAtMs > maxEnd) maxEnd = item.temporal.endAtMs;
      }
    }
    if (!Number.isFinite(minStart) || !Number.isFinite(maxEnd)) {
      return {
        opWindow,
        isOpenDay: false,
        isHistoricalClosedDay: false,
        rangeStartMs: 0,
        rangeEndMs: 0,
        hourRows: [],
        closingLabel: opWindow.closeTime,
        currentTimePos: null,
        currentTimeLabel,
      };
    }

    const rangeStartMs = floorHourInTimeZone(minStart, tz);
    const rangeEndMs = Math.max(rangeStartMs + HOUR_MS, ceilHourInTimeZone(maxEnd, tz));
    const hourRows = buildHourRowsFromRange(rangeStartMs, rangeEndMs, opWindow, tz);
    const closingLabel = utcMsToZonedParts(rangeEndMs, tz).hhmm;

    return {
      opWindow,
      isOpenDay: false,
      isHistoricalClosedDay: true,
      rangeStartMs,
      rangeEndMs,
      hourRows,
      closingLabel,
      currentTimePos: null,
      currentTimeLabel,
    };
  }

  let rangeStartMs = floorHourInTimeZone(opWindow.openAtMs, tz);
  let rangeEndMs = ceilHourInTimeZone(opWindow.closeAtMs, tz);

  for (const item of dayActiveMatches) {
    if (item.temporal.valid && item.temporal.startAtMs !== null && item.temporal.endAtMs !== null) {
      const mFloor = floorHourInTimeZone(item.temporal.startAtMs, tz);
      const mCeil = ceilHourInTimeZone(item.temporal.endAtMs, tz);
      if (mFloor < rangeStartMs) rangeStartMs = mFloor;
      if (mCeil > rangeEndMs) rangeEndMs = mCeil;
    }
  }

  if (rangeEndMs <= rangeStartMs) {
    rangeEndMs = rangeStartMs + HOUR_MS;
  }

  const hourRows = buildHourRowsFromRange(rangeStartMs, rangeEndMs, opWindow, tz);
  const closingLabel = utcMsToZonedParts(rangeEndMs, tz).hhmm;

  let currentTimePos: number | null = null;
  if (
    nowMs >= opWindow.openAtMs &&
    nowMs <= opWindow.closeAtMs &&
    nowMs >= rangeStartMs &&
    nowMs <= rangeEndMs
  ) {
    currentTimePos = ((nowMs - rangeStartMs) / HOUR_MS) * slotHeight;
  }

  return {
    opWindow,
    isOpenDay: true,
    isHistoricalClosedDay: false,
    rangeStartMs,
    rangeEndMs,
    hourRows,
    closingLabel,
    currentTimePos,
    currentTimeLabel,
  };
}

function buildHourRowsFromRange(
  rangeStartMs: number,
  rangeEndMs: number,
  opWindow: OperationalWindow,
  timeZone: string
): AgendaGridHourRow[] {
  const rows: AgendaGridHourRow[] = [];
  for (let ms = rangeStartMs; ms < rangeEndMs; ms += HOUR_MS) {
    const parts = utcMsToZonedParts(ms, timeZone);
    const hasOpenSlotInsideHour =
      opWindow.isOpen &&
      opWindow.openAtMs !== null &&
      opWindow.closeAtMs !== null &&
      ((ms >= opWindow.openAtMs && ms + HALF_HOUR_MS <= opWindow.closeAtMs) ||
        (ms + HALF_HOUR_MS >= opWindow.openAtMs && ms + HOUR_MS <= opWindow.closeAtMs));
    rows.push({
      slotStartMs: ms,
      label: parts.hhmm,
      isBookable: hasOpenSlotInsideHour,
    });
  }
  return rows;
}

/**
 * Resuelve qué horario y duración preseleccionar al tocar una celda horaria en AgendaGrid.
 * Respeta el cierre del complejo, apertura y reservas superpuestas/mutuamente bloqueadas.
 */
export function resolveGridEmptyCellPrefill(params: {
  court: any;
  courts: any[];
  rowStartMs: number;
  opWindow: OperationalWindow | null;
  schedule: NormalizedComplexSchedule;
  dayActiveMatches: AgendaBookingMatchWithTemporal[];
}): AgendaSlotPrefill | null {
  const { court, courts, rowStartMs, opWindow, schedule, dayActiveMatches } = params;
  if (!opWindow || !opWindow.isOpen || opWindow.openAtMs === null || opWindow.closeAtMs === null) {
    return null;
  }

  const relevantIntervals: Array<{ startAtMs: number; endAtMs: number }> = [];
  for (const item of dayActiveMatches) {
    if (!item.temporal.valid || item.temporal.startAtMs === null || item.temporal.endAtMs === null) {
      continue;
    }
    const m = item.match;
    const mCourtId = String((m as any).courtId ?? m.court_id ?? '');
    const sameCourt =
      mCourtId === String(court.id) ||
      Boolean(court.name && (m.court_name === court.name || m.courtName === court.name));
    const isBlocked = areCourtsMutuallyBlocked(court.id, mCourtId, courts);
    if (sameCourt || isBlocked) {
      relevantIntervals.push({
        startAtMs: item.temporal.startAtMs,
        endAtMs: item.temporal.endAtMs,
      });
    }
  }

  const isRangeFreeAndInsideWindow = (startMs: number, endMs: number): boolean => {
    if (startMs < opWindow.openAtMs! || endMs > opWindow.closeAtMs!) {
      return false;
    }
    return !relevantIntervals.some((iv) =>
      intervalsOverlapMs(startMs, endMs, iv.startAtMs, iv.endAtMs)
    );
  };

  const candidates = [rowStartMs, rowStartMs + HALF_HOUR_MS];
  let chosenStartMs: number | null = null;
  for (const cand of candidates) {
    if (isRangeFreeAndInsideWindow(cand, cand + HALF_HOUR_MS)) {
      chosenStartMs = cand;
      break;
    }
  }

  if (chosenStartMs === null) {
    return null;
  }

  const defaultDur = getCourtDefaultDuration(court);
  const candidateDurations = Array.from(new Set([defaultDur, 60, 30])).sort((a, b) => {
    if (a === defaultDur) return -1;
    if (b === defaultDur) return 1;
    return b - a;
  });

  let chosenDuration = 30;
  for (const dur of candidateDurations) {
    if (isRangeFreeAndInsideWindow(chosenStartMs, chosenStartMs + dur * 60_000)) {
      chosenDuration = dur;
      break;
    }
  }

  const startParts = utcMsToZonedParts(chosenStartMs, schedule.timeZone);
  const endParts = utcMsToZonedParts(
    chosenStartMs + chosenDuration * 60_000,
    schedule.timeZone
  );

  return {
    court_id: court.id,
    courtId: court.id,
    courtName: court.name,
    date: opWindow.operationalDate,
    startTime: startParts.hhmm,
    time: startParts.hhmm,
    endTime: endParts.hhmm,
    durationMinutes: chosenDuration,
    isPrefilledFromSlot: true,
  };
}

/**
 * Clasifica y ordena cronológicamente los partidos para la Vista Lista de Agenda
 * utilizando exclusivamente `src/shared/temporal/`.
 */
export function classifyAndSortAgendaMatches(
  matches: Match[],
  scheduleInput?: NormalizedComplexSchedule | any,
  nowMs: number = Date.now()
): ClassifiedAgendaMatches {
  const schedule = normalizeComplexSchedule(scheduleInput);
  const enJuego: AgendaBookingMatchWithTemporal[] = [];
  const proximos: AgendaBookingMatchWithTemporal[] = [];
  const jugados: AgendaBookingMatchWithTemporal[] = [];
  const cancelados: AgendaBookingMatchWithTemporal[] = [];

  for (const m of matches || []) {
    if (!m) continue;
    const temporal = resolveBookingTemporalForAgenda(m, schedule);
    const status = String(m.status || '').toLowerCase().trim();

    if (temporal.isCancelled || isBookingCancelledStatus(status)) {
      cancelados.push({ match: m, temporal });
      continue;
    }

    if (status === 'jugado' || status === 'completed') {
      jugados.push({ match: m, temporal });
      continue;
    }

    const classification = classifyBookingTemporalState(temporal, nowMs, schedule);
    if (classification === 'en_juego') {
      enJuego.push({ match: m, temporal });
    } else if (classification === 'proximo') {
      proximos.push({ match: m, temporal });
    } else {
      jugados.push({ match: m, temporal });
    }
  }

  const sortAsc = (
    a: AgendaBookingMatchWithTemporal,
    b: AgendaBookingMatchWithTemporal
  ) => (a.temporal.startAtMs ?? 0) - (b.temporal.startAtMs ?? 0);

  const sortDesc = (
    a: AgendaBookingMatchWithTemporal,
    b: AgendaBookingMatchWithTemporal
  ) => (b.temporal.startAtMs ?? 0) - (a.temporal.startAtMs ?? 0);

  enJuego.sort(sortAsc);
  proximos.sort(sortAsc);
  jugados.sort(sortDesc);
  cancelados.sort(sortDesc);

  return { enJuego, proximos, jugados, cancelados };
}
