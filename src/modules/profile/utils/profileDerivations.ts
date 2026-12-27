import type { Court } from '../../../types';
import { COURT_SPORTS, type SportDefinition } from '../../../lib/courts/sportsConfig';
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

import { areValidCoordinates, roundCoordinate, type GeoCoordinates } from '../../../lib/geolocationProvider';
import type { ComplexInfoDraft } from '../types/profile.types';

export const PROFILE_DESCRIPTION_MAX_LENGTH = 250;

function normalizeSportToken(raw: string): string {
  return String(raw || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .trim();
}

function matchCanonicalSport(raw: string | null | undefined): SportDefinition | null {
  const norm = normalizeSportToken(raw || '');
  if (!norm) return null;

  if (norm.includes('futbol') || norm.includes('football') || norm === 'fut') {
    return COURT_SPORTS.find((s) => s.value === 'Fútbol') ?? null;
  }
  if (norm.includes('padel')) {
    return COURT_SPORTS.find((s) => s.value === 'Pádel') ?? null;
  }
  if (norm.includes('tenis') || norm.includes('tennis')) {
    return COURT_SPORTS.find((s) => s.value === 'Tenis') ?? null;
  }
  if (norm.includes('pickleball')) {
    return COURT_SPORTS.find((s) => s.value === 'Pickleball') ?? null;
  }
  if (norm.includes('squash')) {
    return COURT_SPORTS.find((s) => s.value === 'Squash') ?? null;
  }
  if (norm.includes('voley') || norm.includes('volley')) {
    return COURT_SPORTS.find((s) => s.value === 'Vóley') ?? null;
  }
  if (norm.includes('basquet') || norm.includes('basket')) {
    return COURT_SPORTS.find((s) => s.value === 'Básquet') ?? null;
  }
  if (norm.includes('hockey')) {
    return COURT_SPORTS.find((s) => s.value === 'Hockey') ?? null;
  }
  if (norm.includes('handball')) {
    return COURT_SPORTS.find((s) => s.value === 'Handball') ?? null;
  }
  if (norm === 'otro') {
    return COURT_SPORTS.find((s) => s.value === 'Otro') ?? null;
  }
  return null;
}

/**
 * Resuelve el deporte canónico real de una cancha priorizando el campo explícito `sport`.
 * Solo consulta `type` si `sport` no está definido o no es reconocible.
 * Devuelve `null` si no se puede determinar con certeza (no inventa "Fútbol").
 */
export function resolveCourtSport(
  court: { sport?: string | null; type?: string | null } | null | undefined
): SportDefinition | null {
  if (!court) return null;
  const fromSport = matchCanonicalSport(court.sport);
  if (fromSport) return fromSport;
  return matchCanonicalSport(court.type);
}

/**
 * Extrae la lista deduplicada de deportes reales a partir de las canchas del complejo,
 * preservando el orden de aparición y sin inventar deportes para canchas indeterminadas.
 */
export function extractUniqueComplexSports(courts: Court[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];

  for (const court of courts) {
    const sportDef = resolveCourtSport(court);
    if (!sportDef || seen.has(sportDef.value)) continue;
    seen.add(sportDef.value);
    result.push(sportDef.value);
  }

  return result;
}

/**
 * Formatea la ubicación real del complejo combinando dirección exacta y jerarquía
 * geográfica almacenada sin inventar ni completar datos faltantes.
 */
export function formatComplexLocationLine(location: {
  address?: string | null;
  locality?: string | null;
  province?: string | null;
  country?: string | null;
}): { primary: string; secondary: string | null } {
  const address = String(location.address || '').trim();
  const locality = String(location.locality || '').trim();
  const province = String(location.province || '').trim();
  const country = String(location.country || '').trim();

  const regionParts: string[] = [];
  for (const part of [locality, province, country]) {
    if (!part) continue;
    if (regionParts.some((existing) => existing.toLowerCase() === part.toLowerCase())) continue;
    regionParts.push(part);
  }
  const regionLine = regionParts.length > 0 ? regionParts.join(', ') : null;

  if (address) {
    return { primary: address, secondary: regionLine };
  }
  if (regionLine) {
    return { primary: regionLine, secondary: null };
  }
  return { primary: 'Sin dirección', secondary: null };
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

export interface NormalizedProfileInfoForCompare {
  name: string;
  description: string;
  alias: string;
  phone: string;
  country: string;
  countryCode: string;
  province: string;
  locality: string;
  address: string;
  coordinates: GeoCoordinates | null;
}

/**
 * Normaliza un borrador de información del complejo para comparar cambios reales
 * ignorando espacios exteriores, diferencias entre null/undefined/'' y decimales
 * insignificantes de coordenadas GPS.
 */
export function normalizeProfileInfoForCompare(
  draft: Partial<ComplexInfoDraft> | null | undefined
): NormalizedProfileInfoForCompare {
  const cleanStr = (val: unknown): string =>
    typeof val === 'string' ? val.trim() : val == null ? '' : String(val).trim();

  const rawCoords = draft?.coordinates;
  const coordinates: GeoCoordinates | null =
    rawCoords && areValidCoordinates(rawCoords)
      ? {
          lat: roundCoordinate(rawCoords.lat),
          lng: roundCoordinate(rawCoords.lng),
        }
      : null;

  return {
    name: cleanStr(draft?.name),
    description: cleanStr(draft?.description),
    alias: cleanStr(draft?.alias),
    phone: cleanStr(draft?.phone),
    country: cleanStr(draft?.country),
    countryCode: cleanStr(draft?.countryCode).toUpperCase(),
    province: cleanStr(draft?.province),
    locality: cleanStr(draft?.locality),
    address: cleanStr(draft?.address),
    coordinates,
  };
}

/**
 * Compara profundamente dos borradores normalizados de perfil para determinar
 * si existen cambios pendientes reales que justifiquen habilitar Guardar.
 */
export function areProfileInfoDraftsEqual(
  a: Partial<ComplexInfoDraft> | null | undefined,
  b: Partial<ComplexInfoDraft> | null | undefined
): boolean {
  const normA = normalizeProfileInfoForCompare(a);
  const normB = normalizeProfileInfoForCompare(b);

  if (
    normA.name !== normB.name ||
    normA.description !== normB.description ||
    normA.alias !== normB.alias ||
    normA.phone !== normB.phone ||
    normA.country !== normB.country ||
    normA.countryCode !== normB.countryCode ||
    normA.province !== normB.province ||
    normA.locality !== normB.locality ||
    normA.address !== normB.address
  ) {
    return false;
  }

  if (normA.coordinates === null && normB.coordinates === null) {
    return true;
  }
  if (normA.coordinates === null || normB.coordinates === null) {
    return false;
  }

  return (
    normA.coordinates.lat === normB.coordinates.lat &&
    normA.coordinates.lng === normB.coordinates.lng
  );
}
