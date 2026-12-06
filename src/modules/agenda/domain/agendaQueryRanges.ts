/**
 * Cálculo de rangos acotados, ventanas operativas y mezcla deduplicada de fuentes
 * para Agenda (Calendario, Lista y Disponibilidad de modal), sin descargas globales.
 */

import {
  doesRangeCover,
  extractCanonicalBookingDate,
  type BookingQueryDateRange,
} from '../../../lib/bookings';
import {
  addDaysToYmd,
  getTodayYmdInTimeZone,
  getWeekdayIndexFromYmd,
  isValidYmd,
  normalizeComplexSchedule,
  resolveComplexTimeZone,
  type NormalizedComplexSchedule,
} from '../../../shared/temporal';
import type { Match } from '../../../types';

export const AGENDA_LIST_PAST_DAYS = 7;
export const AGENDA_LIST_FUTURE_DAYS = 30;
export const AGENDA_LIST_PAGE_SIZE = 10;

export interface AgendaListWindowBounds {
  todayYmd: string;
  liveRange: BookingQueryDateRange;
  historyUpperEndDate: string;
  futureLowerStartDate: string;
}

function resolveSafeTargetYmd(
  dateStr: string | undefined,
  timeZone: string,
  nowMs: number = Date.now()
): string {
  const tz = resolveComplexTimeZone(timeZone);
  if (isValidYmd(dateStr)) {
    return String(dateStr).trim();
  }
  return getTodayYmdInTimeZone(tz, nowMs);
}

/**
 * Resuelve el rango semanal acotado del Calendario de Agenda:
 * `[lunes_de_la_semana - 1, domingo_de_la_semana + 1]` (9 días).
 *
 * - Garantiza margen de `[D - 1, D + 1]` para cualquier día seleccionado dentro de la semana,
 *   cubriendo turnos que cruzan medianoche, fecha operativa vs fecha calendario y bordes DST.
 * - Cambiar entre días de la misma semana mantiene el mismo rango exacto, evitando
 *   re-suscripciones y nuevas lecturas de Firestore.
 */
export function resolveAgendaCalendarWeekRange(
  selectedDateStr: string | undefined,
  scheduleOrVenue?: NormalizedComplexSchedule | any,
  nowMs: number = Date.now()
): BookingQueryDateRange {
  const schedule = normalizeComplexSchedule(scheduleOrVenue);
  const safeDate = resolveSafeTargetYmd(selectedDateStr, schedule.timeZone, nowMs);
  const dayOfWeek = getWeekdayIndexFromYmd(safeDate); // 0 = Domingo, 1 = Lunes .. 6 = Sábado
  const mondayOffset = dayOfWeek === 0 ? -6 : 1 - dayOfWeek;
  const mondayYmd = addDaysToYmd(safeDate, mondayOffset);
  const sundayYmd = addDaysToYmd(mondayYmd, 6);

  return {
    startDate: addDaysToYmd(mondayYmd, -1),
    endDate: addDaysToYmd(sundayYmd, 1),
  };
}

/**
 * Resuelve el rango mínimo seguro `[D - 1, D + 1]` para evaluar disponibilidad,
 * conflictos horarios y bloqueos mutuos de canchas en CreateMatchModal.
 */
export function resolveModalAvailabilityRange(
  targetDateStr: string | undefined,
  scheduleOrVenue?: NormalizedComplexSchedule | any,
  nowMs: number = Date.now()
): BookingQueryDateRange {
  const schedule = normalizeComplexSchedule(scheduleOrVenue);
  const safeDate = resolveSafeTargetYmd(targetDateStr, schedule.timeZone, nowMs);
  return {
    startDate: addDaysToYmd(safeDate, -1),
    endDate: addDaysToYmd(safeDate, 1),
  };
}

/**
 * Resuelve la ventana en tiempo real y los límites de paginación de la Vista Lista:
 * - Ventana viva: `[hoy - 7 días, hoy + 30 días]` (cubre En juego, Próximos inmediatos y últimos 7 días)
 * - Historial anterior (`Jugados` / `Cancelados`): `date <= hoy - 8 días` (paginado DESC por cursor)
 * - Futuro lejano (`Próximos` > 30 días): `date >= hoy + 31 días` (paginado ASC por cursor)
 */
export function resolveAgendaListLiveWindow(
  todayOrSelectedYmd: string | undefined,
  scheduleOrVenue?: NormalizedComplexSchedule | any,
  nowMs: number = Date.now()
): AgendaListWindowBounds {
  const schedule = normalizeComplexSchedule(scheduleOrVenue);
  const todayYmd = resolveSafeTargetYmd(todayOrSelectedYmd, schedule.timeZone, nowMs);
  const liveStartDate = addDaysToYmd(todayYmd, -AGENDA_LIST_PAST_DAYS);
  const liveEndDate = addDaysToYmd(todayYmd, AGENDA_LIST_FUTURE_DAYS);

  return {
    todayYmd,
    liveRange: {
      startDate: liveStartDate,
      endDate: liveEndDate,
    },
    historyUpperEndDate: addDaysToYmd(liveStartDate, -1),
    futureLowerStartDate: addDaysToYmd(liveEndDate, 1),
  };
}

/**
 * Indica si un rango externo (`outer`) cubre completamente a `inner`.
 * Se utiliza para reutilizar un único listener cuando la ventana de Lista
 * ya engloba toda la semana mostrada en Calendario.
 */
export function isAgendaRangeCoveredBy(
  outer: BookingQueryDateRange,
  inner: BookingQueryDateRange
): boolean {
  return doesRangeCover(outer, inner);
}

/**
 * Filtra una colección de reservas en memoria al rango `[startDate, endDate]` según su campo canónico `date`.
 */
export function filterMatchesToDateRange(
  matches: Match[],
  range: BookingQueryDateRange
): Match[] {
  const result: Match[] = [];
  for (const m of matches || []) {
    if (!m) continue;
    const canonicalDate = extractCanonicalBookingDate(m as any);
    if (!canonicalDate) continue;
    if (canonicalDate >= range.startDate && canonicalDate <= range.endDate) {
      result.push(m);
    }
  }
  return result;
}

/**
 * Acumula páginas de resultados preservando orden y evitando duplicados por ID.
 */
export function appendDeduplicatedBookings(
  existing: Match[],
  incoming: Match[]
): Match[] {
  if (!incoming || incoming.length === 0) return existing;
  const seenIds = new Set<string>(existing.map((b) => String(b.id)));
  const merged = [...existing];
  for (const item of incoming) {
    if (!item || item.id === undefined || item.id === null) continue;
    const itemId = String(item.id);
    if (seenIds.has(itemId)) continue;
    seenIds.add(itemId);
    merged.push(item);
  }
  return merged;
}

/**
 * Combina la ventana viva de Lista con las páginas históricas y futuras cargadas por cursor:
 * - El snapshot vivo es autoritativo dentro de `liveRange` (y por ID en toda la mezcla).
 * - Los elementos paginados cuya fecha canónica cayó dentro de `liveRange` y ya no están
 *   en el snapshot vivo se descartan para evitar resucitar reservas eliminadas o movidas.
 */
export function mergeAgendaBookingSources(params: {
  liveBookings: Match[];
  liveRange: BookingQueryDateRange;
  pastItems: Match[];
  futureItems: Match[];
}): Match[] {
  const { liveBookings, liveRange, pastItems, futureItems } = params;
  const byId = new Map<string, Match>();

  for (const b of liveBookings || []) {
    if (!b || b.id === undefined || b.id === null) continue;
    byId.set(String(b.id), b);
  }

  for (const b of futureItems || []) {
    if (!b || b.id === undefined || b.id === null) continue;
    const id = String(b.id);
    if (byId.has(id)) continue;
    const canonicalDate = extractCanonicalBookingDate(b as any);
    if (canonicalDate && canonicalDate <= liveRange.endDate) continue;
    byId.set(id, b);
  }

  for (const b of pastItems || []) {
    if (!b || b.id === undefined || b.id === null) continue;
    const id = String(b.id);
    if (byId.has(id)) continue;
    const canonicalDate = extractCanonicalBookingDate(b as any);
    if (canonicalDate && canonicalDate >= liveRange.startDate) continue;
    byId.set(id, b);
  }

  return Array.from(byId.values());
}
