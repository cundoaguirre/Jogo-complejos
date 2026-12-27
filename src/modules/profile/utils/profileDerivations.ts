import type { Court } from '../../../types';
import { resolveSportValue } from '../../../lib/courts/sportsConfig';
import {
  getCourtDefaultDuration,
  getCourtPriceForDuration,
} from '../../../lib/scheduleUtils';
import {
  addDaysToYmd,
  getTodayYmdInTimeZone,
  resolveComplexTimeZone,
  resolveOperationalWindow,
  type DayScheduleSaaS,
} from '../../../shared/temporal';

export const PROFILE_DESCRIPTION_MAX_LENGTH = 250;

/**
 * Extrae la lista deduplicada de deportes reales a partir de las canchas del complejo,
 * preservando el orden de aparición y usando el resolver canónico de sportsConfig.ts.
 */
export function extractUniqueComplexSports(courts: Court[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];

  for (const court of courts) {
    if (!court) continue;
    const sport = resolveSportValue(court.sport, court.type);
    if (!sport || seen.has(sport)) continue;
    seen.add(sport);
    result.push(sport);
  }

  return result;
}

/**
 * Formatea una duración en minutos al texto compacto mostrado junto al precio.
 */
export function formatCourtDurationLabel(durationMinutes: number): string {
  const dur = Number(durationMinutes) || 60;
  if (dur === 30) return '30m';
  if (dur === 60) return 'h';
  if (dur === 90) return 'h y 30m';
  if (dur % 60 === 0) return `${dur / 60}h`;
  const hours = Math.floor(dur / 60);
  const mins = dur % 60;
  return hours > 0 ? `${hours}h y ${mins}m` : `${mins}m`;
}

/**
 * Obtiene precio y duración predeterminados de una cancha reutilizando
 * las funciones canónicas de src/lib/scheduleUtils.ts.
 */
export function getCourtDefaultPriceDisplay(court: Court): {
  price: number;
  durationMinutes: number;
  durationLabel: string;
} {
  const durationMinutes = getCourtDefaultDuration(court);
  const price = getCourtPriceForDuration(court, durationMinutes);
  return {
    price: Number.isFinite(price) && price > 0 ? price : 0,
    durationMinutes,
    durationLabel: formatCourtDurationLabel(durationMinutes),
  };
}

/**
 * Deriva en tiempo real si el complejo se encuentra abierto o cerrado según sus
 * horarios configurados y zona horaria, sin introducir una segunda fuente de verdad.
 * Evalúa también la ventana del día anterior para cubrir cierres tras medianoche.
 */
export function deriveIsScheduleOpenNow(
  schedule: { hours: DayScheduleSaaS[]; timeZone?: string | null },
  nowMs: number = Date.now()
): boolean {
  if (!Array.isArray(schedule.hours) || schedule.hours.length === 0) {
    return false;
  }

  const timeZone = resolveComplexTimeZone(schedule.timeZone);
  const todayYmd = getTodayYmdInTimeZone(timeZone, nowMs);
  const yesterdayYmd = addDaysToYmd(todayYmd, -1);

  for (const candidateYmd of [yesterdayYmd, todayYmd]) {
    try {
      const win = resolveOperationalWindow(
        { hours: schedule.hours, timeZone },
        candidateYmd,
        { timeZone }
      );
      if (
        win.isOpen &&
        win.openAtMs !== null &&
        win.closeAtMs !== null &&
        nowMs >= win.openAtMs &&
        nowMs < win.closeAtMs
      ) {
        return true;
      }
    } catch {
      continue;
    }
  }

  return false;
}
