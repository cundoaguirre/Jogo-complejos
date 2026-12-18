import {
  areValidCoordinates,
  roundCoordinate,
  type GeoCoordinates,
} from './geolocationProvider';

export interface ReverseGeocodeAddress {
  address: string;
  locality: string;
  province: string;
  country: string;
  countryCode: string;
  formattedSummary: string;
  rawDisplayName?: string;
}

export type ReverseGeocodeErrorCode =
  | 'invalid_coordinates'
  | 'aborted'
  | 'network_error'
  | 'timeout'
  | 'rate_limited'
  | 'empty_result';

export interface ReverseGeocodeResult {
  ok: boolean;
  data?: ReverseGeocodeAddress;
  errorCode?: ReverseGeocodeErrorCode;
  message?: string;
  source?: 'nominatim' | 'cache';
  fromCache?: boolean;
  deduplicated?: boolean;
  completeness?: 'complete' | 'partial';
  diagnosticDetail?: string;
}

export interface ReverseGeocodeOptions {
  signal?: AbortSignal;
  language?: string;
  timeoutMs?: number;
}

export interface ReverseGeocoderAdapter {
  reverseGeocode(
    coords: GeoCoordinates,
    options?: ReverseGeocodeOptions
  ): Promise<ReverseGeocodeResult>;
}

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

export const DEFAULT_REVERSE_GEOCODE_CACHE_PRECISION = 5;
export const DEFAULT_REVERSE_GEOCODE_CACHE_TTL_MS = 15 * 60 * 1000;
export const DEFAULT_REVERSE_GEOCODE_CACHE_MAX_ENTRIES = 100;
export const DEFAULT_REVERSE_GEOCODE_TIMEOUT_MS = 8000;

export function buildReverseGeocodeCacheKey(
  coords: GeoCoordinates,
  language: string = 'es',
  precision: number = DEFAULT_REVERSE_GEOCODE_CACHE_PRECISION
): string {
  const lat = roundCoordinate(coords.lat, precision).toFixed(precision);
  const lng = roundCoordinate(coords.lng, precision).toFixed(precision);
  const normalizedLang = String(language || 'es').trim().toLowerCase() || 'es';
  return `${lat},${lng}:${normalizedLang}`;
}

export function classifyReverseGeocodeAddressCompleteness(
  addressData: ReverseGeocodeAddress
): 'complete' | 'partial' {
  const hasAddress = Boolean(addressData.address.trim());
  const hasLocality = Boolean(addressData.locality.trim());
  const hasProvince = Boolean(addressData.province.trim());
  const hasCountry = Boolean(addressData.country.trim());
  return hasAddress && hasLocality && hasProvince && hasCountry ? 'complete' : 'partial';
}

function cloneReverseGeocodeAddress(addr: ReverseGeocodeAddress): ReverseGeocodeAddress {
  return { ...addr };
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
      addr.street ||
      addr.residential ||
      addr.amenity ||
      addr.leisure ||
      addr.sports_centre ||
      addr.building ||
      ''
  ).trim();
  const houseNumber = String(addr.house_number || '').trim();
  const address = road ? (houseNumber ? `${road} ${houseNumber}` : road) : '';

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

interface CachedGeocodeEntry {
  data: ReverseGeocodeAddress;
  completeness: 'complete' | 'partial';
  storedAtMs: number;
}

interface InFlightGeocodeEntry {
  promise: Promise<ReverseGeocodeResult>;
  controller: AbortController;
  waiters: number;
}

export interface ReverseGeocodingServiceConfig {
  baseUrl?: string;
  fetchFn?: typeof fetch;
  cachePrecision?: number;
  cacheTtlMs?: number;
  maxCacheEntries?: number;
  defaultTimeoutMs?: number;
  nowMs?: () => number;
}

export class NominatimReverseGeocoder implements ReverseGeocoderAdapter {
  private readonly baseUrl: string;
  private readonly fetchFn?: typeof fetch;
  private readonly cachePrecision: number;
  private readonly cacheTtlMs: number;
  private readonly maxCacheEntries: number;
  private readonly defaultTimeoutMs: number;
  private readonly nowMs: () => number;
  private readonly cache = new Map<string, CachedGeocodeEntry>();
  private readonly inFlight = new Map<string, InFlightGeocodeEntry>();

  constructor(configOrBaseUrl: string | ReverseGeocodingServiceConfig = MAP_PROVIDER_CONFIG.reverseGeocodeUrl) {
    const config: ReverseGeocodingServiceConfig =
      typeof configOrBaseUrl === 'string'
        ? { baseUrl: configOrBaseUrl }
        : configOrBaseUrl;

    this.baseUrl = config.baseUrl || MAP_PROVIDER_CONFIG.reverseGeocodeUrl;
    this.fetchFn = config.fetchFn;
    this.cachePrecision = config.cachePrecision ?? DEFAULT_REVERSE_GEOCODE_CACHE_PRECISION;
    this.cacheTtlMs = config.cacheTtlMs ?? DEFAULT_REVERSE_GEOCODE_CACHE_TTL_MS;
    this.maxCacheEntries = config.maxCacheEntries ?? DEFAULT_REVERSE_GEOCODE_CACHE_MAX_ENTRIES;
    this.defaultTimeoutMs = config.defaultTimeoutMs ?? DEFAULT_REVERSE_GEOCODE_TIMEOUT_MS;
    this.nowMs = config.nowMs ?? (() => Date.now());
  }

  clearCache(): void {
    this.cache.clear();
  }

  getCacheSize(): number {
    return this.cache.size;
  }

  private readCache(cacheKey: string): CachedGeocodeEntry | null {
    const entry = this.cache.get(cacheKey);
    if (!entry) return null;
    if (this.nowMs() - entry.storedAtMs > this.cacheTtlMs) {
      this.cache.delete(cacheKey);
      return null;
    }
    // LRU touch
    this.cache.delete(cacheKey);
    this.cache.set(cacheKey, entry);
    return entry;
  }

  private writeCache(cacheKey: string, data: ReverseGeocodeAddress): 'complete' | 'partial' {
    const completeness = classifyReverseGeocodeAddressCompleteness(data);
    if (this.cache.has(cacheKey)) {
      this.cache.delete(cacheKey);
    } else if (this.cache.size >= this.maxCacheEntries) {
      const oldestKey = this.cache.keys().next().value;
      if (oldestKey !== undefined) {
        this.cache.delete(oldestKey);
      }
    }
    this.cache.set(cacheKey, {
      data: cloneReverseGeocodeAddress(data),
      completeness,
      storedAtMs: this.nowMs(),
    });
    return completeness;
  }

  private async executeHttpRequest(
    coords: GeoCoordinates,
    language: string,
    controller: AbortController,
    timeoutMs: number
  ): Promise<ReverseGeocodeResult> {
    const url = new URL(this.baseUrl);
    url.searchParams.set('format', 'jsonv2');
    url.searchParams.set('lat', String(roundCoordinate(coords.lat)));
    url.searchParams.set('lon', String(roundCoordinate(coords.lng)));
    url.searchParams.set('addressdetails', '1');
    url.searchParams.set('accept-language', language);

    let timedOut = false;
    const timeoutId = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);

    try {
      const activeFetch = this.fetchFn || globalThis.fetch;
      const response = await activeFetch(url.toString(), {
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
          message:
            'El servicio de direcciones está temporalmente saturado. Podés editar la dirección manualmente.',
          diagnosticDetail: 'http_status=429',
        };
      }

      if (!response.ok) {
        return {
          ok: false,
          errorCode: 'network_error',
          message:
            'No pudimos consultar la dirección en este momento. Podés escribirla manualmente.',
          diagnosticDetail: `http_status=${response.status}`,
        };
      }

      const json = await response.json();
      const parsed = normalizeNominatimResponse(json);
      if (!parsed) {
        return {
          ok: false,
          errorCode: 'empty_result',
          message:
            'No encontramos una dirección exacta para ese punto. Podés completarla manualmente.',
          diagnosticDetail: 'nominatim_empty_address',
        };
      }

      return {
        ok: true,
        data: parsed,
        source: 'nominatim',
        fromCache: false,
        completeness: classifyReverseGeocodeAddressCompleteness(parsed),
      };
    } catch (err: any) {
      if (timedOut) {
        return {
          ok: false,
          errorCode: 'timeout',
          message:
            'La consulta de dirección demoró demasiado. Podés editar la dirección manualmente.',
          diagnosticDetail: `timeout_ms=${timeoutMs}`,
        };
      }
      if (err?.name === 'AbortError' || controller.signal.aborted) {
        return {
          ok: false,
          errorCode: 'aborted',
          message: 'La consulta de dirección fue reemplazada por una más reciente.',
          diagnosticDetail: 'request_aborted',
        };
      }
      return {
        ok: false,
        errorCode: 'network_error',
        message:
          'Sin respuesta del servicio de direcciones. Podés escribir tu dirección manualmente.',
        diagnosticDetail: err?.message ? String(err.message) : 'fetch_failed',
      };
    } finally {
      clearTimeout(timeoutId);
    }
  }

  async reverseGeocode(
    coords: GeoCoordinates,
    options: ReverseGeocodeOptions = {}
  ): Promise<ReverseGeocodeResult> {
    if (!areValidCoordinates(coords)) {
      return {
        ok: false,
        errorCode: 'invalid_coordinates',
        message: 'Coordenadas inválidas para consultar dirección.',
      };
    }

    if (options.signal?.aborted) {
      return {
        ok: false,
        errorCode: 'aborted',
        message: 'La consulta de dirección fue cancelada.',
      };
    }

    const language = options.language || 'es';
    const timeoutMs =
      typeof options.timeoutMs === 'number' &&
      Number.isFinite(options.timeoutMs) &&
      options.timeoutMs > 0
        ? Math.round(options.timeoutMs)
        : this.defaultTimeoutMs;

    const cacheKey = buildReverseGeocodeCacheKey(coords, language, this.cachePrecision);
    const cached = this.readCache(cacheKey);
    if (cached) {
      return {
        ok: true,
        data: cloneReverseGeocodeAddress(cached.data),
        source: 'cache',
        fromCache: true,
        completeness: cached.completeness,
      };
    }

    let entry = this.inFlight.get(cacheKey);
    const isJoinedWaiter = Boolean(entry);

    if (!entry) {
      const sharedController = new AbortController();
      const promise = this.executeHttpRequest(coords, language, sharedController, timeoutMs)
        .then((res) => {
          if (res.ok && res.data) {
            const completeness = this.writeCache(cacheKey, res.data);
            return {
              ...res,
              data: cloneReverseGeocodeAddress(res.data),
              completeness,
            };
          }
          return res;
        })
        .finally(() => {
          if (this.inFlight.get(cacheKey)?.controller === sharedController) {
            this.inFlight.delete(cacheKey);
          }
        });

      entry = {
        promise,
        controller: sharedController,
        waiters: 0,
      };
      this.inFlight.set(cacheKey, entry);
    }

    entry.waiters += 1;
    const activeEntry = entry;

    if (!options.signal) {
      try {
        const res = await activeEntry.promise;
        return res.ok && res.data
          ? {
              ...res,
              data: cloneReverseGeocodeAddress(res.data),
              deduplicated: isJoinedWaiter,
            }
          : res;
      } finally {
        activeEntry.waiters = Math.max(0, activeEntry.waiters - 1);
      }
    }

    return new Promise<ReverseGeocodeResult>((resolve) => {
      let settled = false;
      const onExternalAbort = () => {
        if (settled) return;
        settled = true;
        activeEntry.waiters = Math.max(0, activeEntry.waiters - 1);
        if (activeEntry.waiters === 0) {
          activeEntry.controller.abort();
        }
        resolve({
          ok: false,
          errorCode: 'aborted',
          message: 'La consulta de dirección fue reemplazada por una más reciente.',
        });
      };

      options.signal!.addEventListener('abort', onExternalAbort, { once: true });

      activeEntry.promise.then((res) => {
        if (settled) return;
        settled = true;
        options.signal?.removeEventListener('abort', onExternalAbort);
        activeEntry.waiters = Math.max(0, activeEntry.waiters - 1);
        if (res.ok && res.data) {
          resolve({
            ...res,
            data: cloneReverseGeocodeAddress(res.data),
            deduplicated: isJoinedWaiter,
          });
        } else {
          resolve(res);
        }
      });
    });
  }
}

export const ReverseGeocodingService = NominatimReverseGeocoder;
export const defaultReverseGeocoder = new NominatimReverseGeocoder();

export async function reverseGeocodeCoordinates(
  coords: GeoCoordinates,
  options: {
    signal?: AbortSignal;
    language?: string;
    timeoutMs?: number;
    adapter?: ReverseGeocoderAdapter;
  } = {}
): Promise<ReverseGeocodeResult> {
  const adapter = options.adapter || defaultReverseGeocoder;
  return adapter.reverseGeocode(coords, {
    signal: options.signal,
    language: options.language,
    timeoutMs: options.timeoutMs,
  });
}
