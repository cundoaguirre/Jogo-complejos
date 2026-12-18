import {
  DEFAULT_COMPLEX_TIMEZONE,
  isValidTimeZone,
} from '../shared/temporal/timezone';
import {
  areValidCoordinates,
  roundCoordinate,
  type GeoCoordinates,
} from './geolocationProvider';

export {
  areValidCoordinates,
  DEFAULT_GEOLOCATION_OPTIONS,
  defaultGeolocationProvider,
  GeolocationProvider,
  requestBrowserGeolocation,
  roundCoordinate,
  type GeoCoordinates,
  type GeolocationApiLike,
  type GeolocationFailureCode,
  type GeolocationPermissionState,
  type GeolocationPermissionsLike,
  type GeolocationPolicyLike,
  type GeolocationProviderDependencies,
  type GeolocationResult,
  type GeolocationStatus,
} from './geolocationProvider';

export {
  buildReverseGeocodeCacheKey,
  classifyReverseGeocodeAddressCompleteness,
  DEFAULT_REVERSE_GEOCODE_CACHE_MAX_ENTRIES,
  DEFAULT_REVERSE_GEOCODE_CACHE_PRECISION,
  DEFAULT_REVERSE_GEOCODE_CACHE_TTL_MS,
  DEFAULT_REVERSE_GEOCODE_TIMEOUT_MS,
  defaultReverseGeocoder,
  MAP_PROVIDER_CONFIG,
  NominatimReverseGeocoder,
  normalizeNominatimResponse,
  reverseGeocodeCoordinates,
  ReverseGeocodingService,
  type ReverseGeocodeAddress,
  type ReverseGeocodeErrorCode,
  type ReverseGeocodeOptions,
  type ReverseGeocoderAdapter,
  type ReverseGeocodeResult,
  type ReverseGeocodingServiceConfig,
} from './reverseGeocodingService';

export const DEFAULT_MAP_CENTER: GeoCoordinates = {
  lat: -34.603722,
  lng: -58.381592,
};

export function getBrowserDetectedTimeZone(): string {
  try {
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
    if (isValidTimeZone(tz)) {
      return tz;
    }
  } catch {}
  return DEFAULT_COMPLEX_TIMEZONE;
}

export type TzLookupFn = (lat: number, lng: number) => string;
let cachedTzLookup: TzLookupFn | null = null;
let tzLookupLoadPromise: Promise<TzLookupFn | null> | null = null;

export async function preloadTimezoneLookup(): Promise<TzLookupFn | null> {
  if (cachedTzLookup) return cachedTzLookup;
  if (!tzLookupLoadPromise) {
    tzLookupLoadPromise = import('@photostructure/tz-lookup')
      .then((mod) => {
        const candidate = (mod as any)?.default ?? mod;
        if (typeof candidate === 'function') {
          cachedTzLookup = candidate as TzLookupFn;
          return cachedTzLookup;
        }
        return null;
      })
      .catch(() => null);
  }
  return tzLookupLoadPromise;
}

export interface TimeZoneResolutionResult {
  timeZone: string;
  source: 'coordinates' | 'browser_fallback' | 'default_fallback';
}

export async function resolveTimeZoneFromCoordinates(
  coords: GeoCoordinates,
  options: { lookupFn?: TzLookupFn } = {}
): Promise<TimeZoneResolutionResult> {
  if (areValidCoordinates(coords)) {
    try {
      const fn = options.lookupFn || (await preloadTimezoneLookup());
      if (fn) {
        const rawTz = fn(coords.lat, coords.lng);
        if (isValidTimeZone(rawTz)) {
          return {
            timeZone: rawTz,
            source: 'coordinates',
          };
        }
      }
    } catch {
      // Fallback safely if tz-lookup fails for invalid/edge points
    }
  }

  const browserTz = getBrowserDetectedTimeZone();
  if (isValidTimeZone(browserTz)) {
    return {
      timeZone: browserTz,
      source: browserTz === DEFAULT_COMPLEX_TIMEZONE ? 'default_fallback' : 'browser_fallback',
    };
  }

  return {
    timeZone: DEFAULT_COMPLEX_TIMEZONE,
    source: 'default_fallback',
  };
}

export const CURATED_SELECTABLE_TIMEZONES: readonly {
  id: string;
  label: string;
}[] = [
  { id: 'America/Argentina/Buenos_Aires', label: 'Buenos Aires / AMBA (Argentina)' },
  { id: 'America/Argentina/Cordoba', label: 'Córdoba / Centro (Argentina)' },
  { id: 'America/Argentina/Mendoza', label: 'Mendoza (Argentina)' },
  { id: 'America/Argentina/Salta', label: 'Salta / NOA (Argentina)' },
  { id: 'America/Argentina/Tucuman', label: 'Tucumán (Argentina)' },
  { id: 'America/Argentina/Ushuaia', label: 'Ushuaia / Patagonia Sur (Argentina)' },
  { id: 'America/Montevideo', label: 'Montevideo (Uruguay)' },
  { id: 'America/Santiago', label: 'Santiago (Chile)' },
  { id: 'America/Asuncion', label: 'Asunción (Paraguay)' },
  { id: 'America/La_Paz', label: 'La Paz (Bolivia)' },
  { id: 'America/Sao_Paulo', label: 'São Paulo (Brasil)' },
  { id: 'America/Bogota', label: 'Bogotá (Colombia)' },
  { id: 'America/Lima', label: 'Lima (Perú)' },
  { id: 'America/Guayaquil', label: 'Guayaquil / Quito (Ecuador)' },
  { id: 'America/Caracas', label: 'Caracas (Venezuela)' },
  { id: 'America/Mexico_City', label: 'Ciudad de México (México)' },
  { id: 'America/New_York', label: 'Nueva York / Este (EE. UU.)' },
  { id: 'Europe/Madrid', label: 'Madrid (España)' },
  { id: 'UTC', label: 'UTC' },
];

export function formatTimeZoneWithOffset(timeZone: string, date: Date = new Date()): string {
  if (!isValidTimeZone(timeZone)) return timeZone;
  try {
    const parts = new Intl.DateTimeFormat('es-AR', {
      timeZone,
      timeZoneName: 'shortOffset',
    }).formatToParts(date);
    const offsetPart = parts.find((p) => p.type === 'timeZoneName')?.value;
    if (offsetPart) {
      return `${timeZone} (${offsetPart})`;
    }
  } catch {}
  return timeZone;
}

export function getSelectableTimeZones(currentOrDetectedTz?: string | null): Array<{
  id: string;
  label: string;
}> {
  const seen = new Set<string>();
  const list: Array<{ id: string; label: string }> = [];

  const pushUnique = (id: string, label: string) => {
    if (!id || seen.has(id) || !isValidTimeZone(id)) return;
    seen.add(id);
    list.push({ id, label });
  };

  if (currentOrDetectedTz && isValidTimeZone(currentOrDetectedTz)) {
    const curatedMatch = CURATED_SELECTABLE_TIMEZONES.find((item) => item.id === currentOrDetectedTz);
    pushUnique(
      currentOrDetectedTz,
      curatedMatch ? curatedMatch.label : formatTimeZoneWithOffset(currentOrDetectedTz)
    );
  }

  for (const item of CURATED_SELECTABLE_TIMEZONES) {
    pushUnique(item.id, item.label);
  }

  return list;
}

export { roundCoordinate as normalizeCoordinateValue };
