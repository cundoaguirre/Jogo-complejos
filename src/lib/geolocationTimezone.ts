import {
  DEFAULT_COMPLEX_TIMEZONE,
  isValidTimeZone,
} from '../shared/temporal/timezone';

export interface GeoCoordinates {
  lat: number;
  lng: number;
}

export type GeolocationFailureCode =
  | 'unsupported'
  | 'permission_denied'
  | 'position_unavailable'
  | 'timeout'
  | 'unknown';

export interface GeolocationResult {
  ok: boolean;
  coordinates?: GeoCoordinates;
  accuracyMeters?: number;
  errorCode?: GeolocationFailureCode;
  message?: string;
}

export interface ReverseGeocodeAddress {
  address: string;
  locality: string;
  province: string;
  country: string;
  countryCode: string;
  formattedSummary: string;
  rawDisplayName?: string;
}

export interface ReverseGeocodeResult {
  ok: boolean;
  data?: ReverseGeocodeAddress;
  errorCode?: 'invalid_coordinates' | 'network_error' | 'timeout' | 'rate_limited' | 'empty_result';
  message?: string;
}

export interface ReverseGeocoderAdapter {
  reverseGeocode(
    coords: GeoCoordinates,
    options?: { signal?: AbortSignal; language?: string }
  ): Promise<ReverseGeocodeResult>;
}

/**
 * Proveedores configurables por entorno para mapas y geocodificación inversa.
 * Nota operativa: Los tiles estándar de OpenStreetMap y Nominatim público tienen
 * límites de uso (no uso masivo, atribución visible obligatoria). Para escalar
 * comercialmente se puede reemplazar el endpoint mediante VITE_MAP_TILE_URL y
 * VITE_REVERSE_GEOCODE_URL sin modificar la UI ni la lógica del onboarding.
 */
function readEnvString(key: string): string {
  try {
    const metaEnv = (typeof import.meta !== 'undefined' && (import.meta as any).env) || {};
    const val = metaEnv[key];
    return typeof val === 'string' ? val.trim() : '';
  } catch {
    return '';
  }
}

export const MAP_PROVIDER_CONFIG = {
  tileUrl:
    readEnvString('VITE_MAP_TILE_URL') ||
    'https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png',
  tileAttribution:
    readEnvString('VITE_MAP_TILE_ATTRIBUTION') ||
    '&copy; OpenStreetMap contributors',
  reverseGeocodeUrl:
    readEnvString('VITE_REVERSE_GEOCODE_URL') ||
    'https://nominatim.openstreetmap.org/reverse',
  isCustomTileProvider: Boolean(readEnvString('VITE_MAP_TILE_URL')),
  isCustomGeocoder: Boolean(readEnvString('VITE_REVERSE_GEOCODE_URL')),
};

export const DEFAULT_MAP_CENTER: GeoCoordinates = {
  lat: -34.603722,
  lng: -58.381592,
};

export function areValidCoordinates(coords: unknown): coords is GeoCoordinates {
  if (!coords || typeof coords !== 'object') return false;
  const { lat, lng } = coords as { lat?: unknown; lng?: unknown };
  return (
    typeof lat === 'number' &&
    typeof lng === 'number' &&
    Number.isFinite(lat) &&
    Number.isFinite(lng) &&
    lat >= -90 &&
    lat <= 90 &&
    lng >= -180 &&
    lng <= 180
  );
}

export function roundCoordinate(value: number, precision: number = 6): number {
  const factor = Math.pow(10, precision);
  return Math.round(value * factor) / factor;
}

export function getBrowserDetectedTimeZone(): string {
  try {
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
    if (isValidTimeZone(tz)) {
      return tz;
    }
  } catch {}
  return DEFAULT_COMPLEX_TIMEZONE;
}

export function requestBrowserGeolocation(
  options: PositionOptions = {}
): Promise<GeolocationResult> {
  if (
    typeof navigator === 'undefined' ||
    !navigator.geolocation ||
    typeof navigator.geolocation.getCurrentPosition !== 'function'
  ) {
    return Promise.resolve({
      ok: false,
      errorCode: 'unsupported',
      message: 'Tu navegador no permite geolocalización automática. Podés ubicar el marcador manualmente o ingresar la dirección.',
    });
  }

  return new Promise((resolve) => {
    navigator.geolocation.getCurrentPosition(
      (position) => {
        const lat = roundCoordinate(position.coords.latitude);
        const lng = roundCoordinate(position.coords.longitude);
        if (!areValidCoordinates({ lat, lng })) {
          resolve({
            ok: false,
            errorCode: 'position_unavailable',
            message: 'No pudimos obtener coordenadas válidas desde el dispositivo.',
          });
          return;
        }
        resolve({
          ok: true,
          coordinates: { lat, lng },
          accuracyMeters: Number.isFinite(position.coords.accuracy)
            ? Math.round(position.coords.accuracy)
            : undefined,
        });
      },
      (err) => {
        if (err.code === err.PERMISSION_DENIED) {
          resolve({
            ok: false,
            errorCode: 'permission_denied',
            message: 'No diste permiso de ubicación. Podés mover el marcador en el mapa o completar la dirección manualmente.',
          });
          return;
        }
        if (err.code === err.TIMEOUT) {
          resolve({
            ok: false,
            errorCode: 'timeout',
            message: 'La ubicación tardó demasiado en responder. Mové el marcador en el mapa o cargá la dirección manualmente.',
          });
          return;
        }
        if (err.code === err.POSITION_UNAVAILABLE) {
          resolve({
            ok: false,
            errorCode: 'position_unavailable',
            message: 'No se pudo determinar tu ubicación actual. Probá moviendo el pin en el mapa.',
          });
          return;
        }
        resolve({
          ok: false,
          errorCode: 'unknown',
          message: 'No pudimos obtener tu ubicación. Usá el mapa o ingresá la dirección manualmente.',
        });
      },
      {
        enableHighAccuracy: true,
        timeout: 10000,
        maximumAge: 60000,
        ...options,
      }
    );
  });
}

export function normalizeNominatimResponse(payload: any): ReverseGeocodeAddress | null {
  if (!payload || typeof payload !== 'object') return null;
  const addr = payload.address && typeof payload.address === 'object' ? payload.address : {};

  const road = String(
    addr.road ||
      addr.pedestrian ||
      addr.footway ||
      addr.cycleway ||
      addr.path ||
      addr.neighbourhood ||
      ''
  ).trim();
  const houseNumber = String(addr.house_number || '').trim();
  const streetLine = road
    ? (houseNumber ? `${road} ${houseNumber}` : road)
    : '';

  const locality = String(
    addr.city ||
      addr.town ||
      addr.village ||
      addr.municipality ||
      addr.suburb ||
      addr.city_district ||
      addr.hamlet ||
      ''
  ).trim();

  const province = String(
    addr.state ||
      addr.province ||
      addr.region ||
      addr.state_district ||
      ''
  ).trim();

  const country = String(addr.country || '').trim();
  const countryCode = String(addr.country_code || '').trim().toUpperCase();
  const rawDisplayName = String(payload.display_name || '').trim();

  const address =
    streetLine ||
    (rawDisplayName ? rawDisplayName.split(',').slice(0, 2).join(', ').trim() : '');

  const summaryParts = [address, locality, province, country].filter(Boolean);
  const formattedSummary = summaryParts.join(', ') || rawDisplayName;

  if (!address && !locality && !province && !country) {
    return null;
  }

  return {
    address,
    locality,
    province,
    country,
    countryCode,
    formattedSummary,
    rawDisplayName: rawDisplayName || undefined,
  };
}

export class NominatimReverseGeocoder implements ReverseGeocoderAdapter {
  private readonly baseUrl: string;

  constructor(baseUrl: string = MAP_PROVIDER_CONFIG.reverseGeocodeUrl) {
    this.baseUrl = baseUrl;
  }

  async reverseGeocode(
    coords: GeoCoordinates,
    options: { signal?: AbortSignal; language?: string } = {}
  ): Promise<ReverseGeocodeResult> {
    if (!areValidCoordinates(coords)) {
      return {
        ok: false,
        errorCode: 'invalid_coordinates',
        message: 'Coordenadas inválidas para consultar dirección.',
      };
    }

    const url = new URL(this.baseUrl);
    url.searchParams.set('format', 'jsonv2');
    url.searchParams.set('lat', String(roundCoordinate(coords.lat)));
    url.searchParams.set('lon', String(roundCoordinate(coords.lng)));
    url.searchParams.set('addressdetails', '1');
    url.searchParams.set('accept-language', options.language || 'es');

    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 8000);
    const onExternalAbort = () => controller.abort();
    if (options.signal) {
      if (options.signal.aborted) controller.abort();
      else options.signal.addEventListener('abort', onExternalAbort, { once: true });
    }

    try {
      const response = await fetch(url.toString(), {
        method: 'GET',
        headers: {
          Accept: 'application/json',
        },
        signal: controller.signal,
      });

      if (response.status === 429) {
        return {
          ok: false,
          errorCode: 'rate_limited',
          message: 'El servicio de direcciones está temporalmente saturado. Podés editar la dirección manualmente.',
        };
      }

      if (!response.ok) {
        return {
          ok: false,
          errorCode: 'network_error',
          message: 'No pudimos consultar la dirección en este momento. Podés escribirla manualmente.',
        };
      }

      const json = await response.json();
      const parsed = normalizeNominatimResponse(json);
      if (!parsed) {
        return {
          ok: false,
          errorCode: 'empty_result',
          message: 'No encontramos una dirección exacta para ese punto. Podés completarla manualmente.',
        };
      }

      return {
        ok: true,
        data: parsed,
      };
    } catch (err: any) {
      if (err?.name === 'AbortError') {
        return {
          ok: false,
          errorCode: 'timeout',
          message: 'La consulta de dirección demoró demasiado. Podés editar la dirección manualmente.',
        };
      }
      return {
        ok: false,
        errorCode: 'network_error',
        message: 'Sin respuesta del servicio de direcciones. Podés escribir tu dirección manualmente.',
      };
    } finally {
      clearTimeout(timeoutId);
      if (options.signal) {
        options.signal.removeEventListener('abort', onExternalAbort);
      }
    }
  }
}

export const defaultReverseGeocoder = new NominatimReverseGeocoder();

export async function reverseGeocodeCoordinates(
  coords: GeoCoordinates,
  options: {
    signal?: AbortSignal;
    language?: string;
    adapter?: ReverseGeocoderAdapter;
  } = {}
): Promise<ReverseGeocodeResult> {
  const adapter = options.adapter || defaultReverseGeocoder;
  return adapter.reverseGeocode(coords, {
    signal: options.signal,
    language: options.language,
  });
}

type TzLookupFn = (lat: number, lng: number) => string;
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
