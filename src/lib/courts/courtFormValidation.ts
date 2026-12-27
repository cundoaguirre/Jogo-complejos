import type { Court } from '../../types';
import {
  DURATION_OPTIONS,
  getCourtDefaultDuration,
  getCourtPriceForDuration,
  sanitizePricesByDuration,
} from '../scheduleUtils';
import { normalizeFootballSubtype, resolveSportValue } from './sportsConfig';

export type CourtStatusValue = 'activa' | 'inactiva';
export type CourtDurationOption = (typeof DURATION_OPTIONS)[number];

export interface CourtFormValues {
  id?: string | number;
  name: string;
  status: CourtStatusValue;
  sport: string;
  type: string;
  surface: string;
  is_roofed: boolean;
  defaultDurationMinutes: CourtDurationOption;
  pricesByDuration: Partial<Record<CourtDurationOption, number | ''>>;
  blockedCourts: string[];
}

export interface CourtFormErrors {
  name?: string;
  price?: string;
}

export interface CourtFormValidationResult {
  isValid: boolean;
  errors: CourtFormErrors;
  hasValidDefaultPrice: boolean;
  cleanedPricesByDuration?: { 30?: number; 60?: number; 90?: number };
  derivedHourPrice: number;
}

/**
 * Genera el próximo nombre predeterminado («Cancha 1», «Cancha 2», ...)
 * evitando duplicados contra las canchas ya existentes.
 */
export function generateNextDefaultCourtName(existingCourts: Array<Partial<Court>>): string {
  const existingNames = new Set(
    (existingCourts || [])
      .map((c) => String(c?.name || '').trim().toLowerCase())
      .filter(Boolean)
  );

  let maxNum = 0;
  for (const name of existingNames) {
    const match = name.match(/^cancha\s+(\d+)$/);
    if (match) {
      const num = parseInt(match[1], 10);
      if (Number.isFinite(num) && num > maxNum) {
        maxNum = num;
      }
    }
  }

  let candidate = maxNum + 1;
  while (existingNames.has(`cancha ${candidate}`)) {
    candidate += 1;
  }
  return `Cancha ${candidate}`;
}

export function createDefaultCourtFormValues(
  existingCourts: Array<Partial<Court>>
): CourtFormValues {
  return {
    name: generateNextDefaultCourtName(existingCourts),
    status: 'activa',
    sport: 'Fútbol',
    type: 'fútbol 5',
    surface: 'sintético',
    is_roofed: false,
    defaultDurationMinutes: 60,
    pricesByDuration: {},
    blockedCourts: [],
  };
}

function normalizeDurationOption(raw: unknown): CourtDurationOption {
  const num = Number(raw);
  if (num === 30 || num === 60 || num === 90) return num;
  return 60;
}

function normalizeSurfaceValue(raw?: string | null): string {
  const clean = String(raw || '').trim().toLowerCase();
  return clean || 'sintético';
}

export function courtToFormValues(
  court: Partial<Court> & { isCovered?: boolean; defaultDuration?: number }
): CourtFormValues {
  const sport = resolveSportValue(court.sport, court.type);
  const type =
    sport === 'Fútbol'
      ? normalizeFootballSubtype(court.type || court.sport)
      : sport;

  const defaultDurationMinutes = normalizeDurationOption(getCourtDefaultDuration(court));

  const pricesByDuration: Partial<Record<CourtDurationOption, number | ''>> = {};
  const rawPrices = court.pricesByDuration;
  if (rawPrices && typeof rawPrices === 'object') {
    for (const dur of DURATION_OPTIONS) {
      const rawVal = (rawPrices as Record<string | number, unknown>)[dur] ??
        (rawPrices as Record<string | number, unknown>)[String(dur)];
      if (rawVal !== undefined && rawVal !== null && rawVal !== '') {
        const numVal = Number(rawVal);
        if (Number.isFinite(numVal) && numVal > 0) {
          pricesByDuration[dur] = numVal;
        }
      }
    }
  } else {
    const legacyHourPrice = Number(court.price_per_hour ?? court.price ?? 0);
    if (court.id && Number.isFinite(legacyHourPrice) && legacyHourPrice > 0) {
      pricesByDuration[60] = legacyHourPrice;
    }
  }

  const blockedCourts = Array.isArray(court.blockedCourts)
    ? Array.from(new Set(court.blockedCourts.map(String).filter(Boolean)))
    : [];

  return {
    id: court.id,
    name: String(court.name ?? ''),
    status: court.status === 'inactiva' ? 'inactiva' : 'activa',
    sport,
    type,
    surface: normalizeSurfaceValue(court.surface),
    is_roofed: Boolean(court.is_roofed ?? court.isCovered),
    defaultDurationMinutes,
    pricesByDuration,
    blockedCourts,
  };
}

function normalizePriceEntry(raw: unknown): number | null {
  if (raw === '' || raw === null || raw === undefined) return null;
  const num = Number(raw);
  if (!Number.isFinite(num) || num <= 0) return null;
  return num;
}

/**
 * Comparación semántica real entre el estado inicial y el actual del formulario,
 * evitando falsos positivos por referencias de objetos, orden de IDs o vacíos equivalentes.
 */
export function areCourtFormsEqual(a: CourtFormValues, b: CourtFormValues): boolean {
  if (a.name.trim() !== b.name.trim()) return false;
  if (a.status !== b.status) return false;
  if (a.sport !== b.sport) return false;
  if (a.type.trim().toLowerCase() !== b.type.trim().toLowerCase()) return false;
  if (normalizeSurfaceValue(a.surface) !== normalizeSurfaceValue(b.surface)) return false;
  if (Boolean(a.is_roofed) !== Boolean(b.is_roofed)) return false;
  if (a.defaultDurationMinutes !== b.defaultDurationMinutes) return false;

  for (const dur of DURATION_OPTIONS) {
    if (
      normalizePriceEntry(a.pricesByDuration[dur]) !==
      normalizePriceEntry(b.pricesByDuration[dur])
    ) {
      return false;
    }
  }

  const blockedA = Array.from(new Set(a.blockedCourts.map(String))).sort();
  const blockedB = Array.from(new Set(b.blockedCourts.map(String))).sort();
  if (blockedA.length !== blockedB.length) return false;
  for (let i = 0; i < blockedA.length; i += 1) {
    if (blockedA[i] !== blockedB[i]) return false;
  }

  return true;
}

export function validateCourtForm(values: CourtFormValues): CourtFormValidationResult {
  const errors: CourtFormErrors = {};
  const trimmedName = values.name.trim();
  if (!trimmedName) {
    errors.name = 'Ingresá el nombre de la cancha.';
  }

  const currentDur = values.defaultDurationMinutes;
  const defaultPrice = normalizePriceEntry(values.pricesByDuration[currentDur]);
  const hasValidDefaultPrice = defaultPrice !== null && defaultPrice > 0;
  if (!hasValidDefaultPrice) {
    errors.price = 'Ingresá el precio para la duración seleccionada.';
  }

  const cleanedPricesByDuration = sanitizePricesByDuration(values.pricesByDuration);
  const derivedHourPrice = cleanedPricesByDuration
    ? cleanedPricesByDuration[60] ??
      getCourtPriceForDuration(
        {
          defaultDurationMinutes: currentDur,
          pricesByDuration: cleanedPricesByDuration,
        },
        60
      )
    : 0;

  return {
    isValid: Boolean(trimmedName) && hasValidDefaultPrice,
    errors,
    hasValidDefaultPrice,
    cleanedPricesByDuration,
    derivedHourPrice: Number.isFinite(derivedHourPrice) ? derivedHourPrice : 0,
  };
}

export function buildCourtSavePayload(
  values: CourtFormValues,
  existingCourt?: Partial<Court> | null
): Partial<Court> & { isCovered: boolean; defaultDurationMinutes: number } {
  const validation = validateCourtForm(values);
  const sport = values.sport || 'Fútbol';
  const type =
    sport === 'Fútbol'
      ? normalizeFootballSubtype(values.type)
      : sport;

  const base: Record<string, any> = existingCourt ? { ...existingCourt } : {};
  delete base.pricesByDuration;

  return {
    ...base,
    id: values.id ? String(values.id) : `c_${Date.now()}`,
    name: values.name.trim(),
    sport,
    type,
    surface: normalizeSurfaceValue(values.surface),
    price: validation.derivedHourPrice,
    price_per_hour: validation.derivedHourPrice,
    status: values.status === 'inactiva' ? 'inactiva' : 'activa',
    is_roofed: Boolean(values.is_roofed),
    isCovered: Boolean(values.is_roofed),
    blockedCourts: Array.from(new Set(values.blockedCourts.map(String).filter(Boolean))),
    defaultDurationMinutes: values.defaultDurationMinutes,
    ...(validation.cleanedPricesByDuration
      ? { pricesByDuration: validation.cleanedPricesByDuration }
      : {}),
  };
}
