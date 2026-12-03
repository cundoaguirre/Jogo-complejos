/**
 * complexProfileSync.ts
 * Módulo de unificación de la Ficha Única del Complejo entre SaaS y ERP.
 * 
 * Sincroniza bidireccionalmente los formatos de horarios (hours en SaaS vs weeklySchedule en ERP)
 * y normaliza la estructura de canchas y datos de contacto.
 */

import {
  DEFAULT_COMPLEX_TIMEZONE,
  doesCrossMidnightReal,
  hoursToWeeklySchedule as sharedHoursToWeeklySchedule,
  normalizeComplexSchedule,
  normalizeDayKey as sharedNormalizeDayKey,
  timeToMinutes as sharedTimeToMinutes,
  UNIFIED_DAYS as SHARED_UNIFIED_DAYS,
  weeklyScheduleToHours as sharedWeeklyScheduleToHours,
  type DayScheduleERP,
  type DayScheduleSaaS,
  type WeekdayKey,
} from '../shared/temporal';

export const UNIFIED_DAYS = SHARED_UNIFIED_DAYS;

export type UnifiedDayKey = WeekdayKey;

export type { DayScheduleERP, DayScheduleSaaS };

/**
 * Convierte una cadena de hora "HH:mm" a minutos desde 00:00.
 * Preserva '24:00' como 1440 para evitar colisión con '00:00'.
 */
export function timeToMinutes(timeStr: string): number {
  return sharedTimeToMinutes(timeStr);
}

/**
 * Retorna true únicamente si el cierre pertenece al día calendario siguiente
 * (0 < close < open, excluyendo cierres exactos a medianoche '00:00'/'24:00' y apertura == cierre).
 */
export function doesCrossMidnight(open: string, close: string): boolean {
  return doesCrossMidnightReal(open, close);
}

/**
 * Normaliza nombres de días (removiendo tildes y mayúsculas) a la clave estándar.
 */
export function normalizeDayKey(rawDay: string): UnifiedDayKey | null {
  return sharedNormalizeDayKey(rawDay);
}

/**
 * Convierte el array hours del SaaS al objeto weeklySchedule del ERP usando el dominio temporal compartido.
 */
export function hoursToWeeklySchedule(hours: any[]): Record<string, DayScheduleERP> {
  return sharedHoursToWeeklySchedule(hours);
}

/**
 * Convierte el objeto weeklySchedule del ERP al array hours de 7 días del SaaS.
 */
export function weeklyScheduleToHours(weeklySchedule: Record<string, any>): DayScheduleSaaS[] {
  return sharedWeeklyScheduleToHours(weeklySchedule);
}

/**
 * Resuelve y sincroniza el horario unificado a partir de los datos del documento de Firestore.
 */
export function resolveUnifiedSchedule(data: any): {
  hours: DayScheduleSaaS[];
  weeklySchedule: Record<string, DayScheduleERP>;
  openTime: string;
  closeTime: string;
  crossesMidnight: boolean;
  timeZone: string;
} {
  const normalized = normalizeComplexSchedule(data);
  return {
    hours: normalized.hours,
    weeklySchedule: normalized.weeklySchedule,
    openTime: normalized.openTime,
    closeTime: normalized.closeTime,
    crossesMidnight: normalized.crossesMidnight,
    timeZone: normalized.timeZone || DEFAULT_COMPLEX_TIMEZONE,
  };
}

/**
 * Normaliza un objeto cancha asegurando la presencia de todos los campos
 * requeridos por la UI del SaaS y por el ERP.
 */
export function normalizeUnifiedCourt(c: any, idx: number) {
  const id = c?.id ? String(c.id) : `c_${idx + 1}`;
  const name = String(c?.name || `Cancha ${idx + 1}`).trim();
  const sport = c?.sport || c?.type || 'fútbol 5';
  const type = c?.type || c?.sport || 'fútbol 5';
  const surface = c?.surface || 'sintético';
  const price = Number(c?.price ?? c?.price_per_hour ?? 0);
  const price_per_hour = Number(c?.price_per_hour ?? c?.price ?? 0);

  // Normalizado para la UI del SaaS: 'available' | 'maintenance' | 'inactiva'
  const rawStatus = String(c?.status || '').toLowerCase().trim();
  const status = (rawStatus === 'mantenimiento' || rawStatus === 'maintenance')
    ? 'maintenance'
    : (rawStatus === 'inactiva' ? 'inactiva' : 'available');

  const isCovered = Boolean(c?.is_roofed ?? c?.isCovered ?? false);
  const blockedCourts = Array.isArray(c?.blockedCourts) ? c.blockedCourts.map(String) : [];
  const rawDefaultDur = Number(c?.defaultDurationMinutes ?? c?.defaultDuration);
  const defaultDurationMinutes =
    rawDefaultDur === 30 || rawDefaultDur === 60 || rawDefaultDur === 90
      ? rawDefaultDur
      : undefined;

  let pricesByDuration: { 30?: number; 60?: number; 90?: number } | undefined;
  if (c?.pricesByDuration && typeof c.pricesByDuration === 'object') {
    const cleaned: { 30?: number; 60?: number; 90?: number } = {};
    for (const dur of [30, 60, 90] as const) {
      const val = Number(c.pricesByDuration[dur] ?? c.pricesByDuration[String(dur)]);
      if (Number.isFinite(val) && val > 0) {
        cleaned[dur] = val;
      }
    }
    if (Object.keys(cleaned).length > 0) {
      pricesByDuration = cleaned;
    }
  }

  return {
    id,
    name,
    sport,
    type,
    surface,
    price,
    price_per_hour,
    status,
    is_roofed: isCovered,
    isCovered,
    blockedCourts,
    ...(defaultDurationMinutes ? { defaultDurationMinutes } : {}),
    ...(pricesByDuration ? { pricesByDuration } : {}),
  };
}
