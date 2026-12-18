import {
  areValidCoordinates,
  roundCoordinate,
  type GeoCoordinates,
} from './geolocationProvider';
import {
  classifyReverseGeocodeAddressCompleteness,
  reverseGeocodeCoordinates,
  type ReverseGeocodeErrorCode,
  type ReverseGeocoderAdapter,
  type ReverseGeocodeResult,
} from './reverseGeocodingService';
import {
  getBrowserDetectedTimeZone,
  resolveTimeZoneFromCoordinates,
  type TimeZoneResolutionResult,
  type TzLookupFn,
} from './geolocationTimezone';

export type LocationCompleteness = 'complete' | 'partial' | 'failed';

export type LocationDataSource =
  | 'gps'
  | 'map'
  | 'nominatim'
  | 'cache'
  | 'coordinates_only';

export interface ResolvedComplexLocation {
  completeness: LocationCompleteness;
  coordinates: GeoCoordinates | null;
  country: string;
  countryCode: string;
  province: string;
  locality: string;
  address: string;
  timeZone: string;
  timeZoneSource: TimeZoneResolutionResult['source'];
  coordinateSource: 'gps' | 'map' | null;
  geocodeSource: 'nominatim' | 'cache' | 'none';
  sources: LocationDataSource[];
  reverseGeocodeOk: boolean;
  reverseGeocodeErrorCode?: ReverseGeocodeErrorCode;
  reverseGeocodeMessage?: string;
}

export interface ResolveLocationOptions {
  coordinateSource?: 'gps' | 'map';
  signal?: AbortSignal;
  language?: string;
  timeoutMs?: number;
  lookupFn?: TzLookupFn;
  preResolvedTimeZone?: TimeZoneResolutionResult;
  adapter?: ReverseGeocoderAdapter;
  reverseGeocodeFn?: (
    coords: GeoCoordinates,
    options?: { signal?: AbortSignal; language?: string; timeoutMs?: number; adapter?: ReverseGeocoderAdapter }
  ) => Promise<ReverseGeocodeResult>;
}

/**
 * Resuelve de forma desacoplada y sin Firestore:
 * 1) Validación/normalización de coordenadas.
 * 2) Zona horaria IANA local a partir de coordenadas (sin depender de Nominatim).
 * 3) Geocodificación inversa vía ReverseGeocodingService (Nominatim + caché + dedup).
 * 4) Clasificación de completitud: complete | partial | failed, sin inventar campos faltantes.
 */
export async function resolveLocationFromCoordinates(
  coords: GeoCoordinates,
  options: ResolveLocationOptions = {}
): Promise<ResolvedComplexLocation> {
  if (!areValidCoordinates(coords)) {
    const fallbackTz = getBrowserDetectedTimeZone();
    return {
      completeness: 'failed',
      coordinates: null,
      country: '',
      countryCode: '',
      province: '',
      locality: '',
      address: '',
      timeZone: fallbackTz,
      timeZoneSource: 'browser_fallback',
      coordinateSource: null,
      geocodeSource: 'none',
      sources: [],
      reverseGeocodeOk: false,
      reverseGeocodeErrorCode: 'invalid_coordinates',
      reverseGeocodeMessage: 'Coordenadas inválidas para resolver ubicación.',
    };
  }

  const normalizedCoords: GeoCoordinates = {
    lat: roundCoordinate(coords.lat),
    lng: roundCoordinate(coords.lng),
  };
  const coordSource = options.coordinateSource ?? 'map';

  const tzResult =
    options.preResolvedTimeZone ||
    (await resolveTimeZoneFromCoordinates(normalizedCoords, {
      lookupFn: options.lookupFn,
    }));

  const geocodeRunner = options.reverseGeocodeFn || reverseGeocodeCoordinates;
  const geocodeRes = await geocodeRunner(normalizedCoords, {
    signal: options.signal,
    language: options.language || 'es',
    timeoutMs: options.timeoutMs,
    adapter: options.adapter,
  });

  if (geocodeRes.ok && geocodeRes.data) {
    const completeness =
      geocodeRes.completeness || classifyReverseGeocodeAddressCompleteness(geocodeRes.data);
    const geocodeSource: 'nominatim' | 'cache' =
      geocodeRes.source === 'cache' ? 'cache' : 'nominatim';
    const sources: LocationDataSource[] = [coordSource, geocodeSource];

    return {
      completeness,
      coordinates: normalizedCoords,
      country: geocodeRes.data.country,
      countryCode: geocodeRes.data.countryCode,
      province: geocodeRes.data.province,
      locality: geocodeRes.data.locality,
      address: geocodeRes.data.address,
      timeZone: tzResult.timeZone,
      timeZoneSource: tzResult.source,
      coordinateSource: coordSource,
      geocodeSource,
      sources,
      reverseGeocodeOk: true,
    };
  }

  // Aun cuando falle la geocodificación inversa, conservamos coordenadas + zona horaria local
  return {
    completeness: 'partial',
    coordinates: normalizedCoords,
    country: '',
    countryCode: '',
    province: '',
    locality: '',
    address: '',
    timeZone: tzResult.timeZone,
    timeZoneSource: tzResult.source,
    coordinateSource: coordSource,
    geocodeSource: 'none',
    sources: [coordSource, 'coordinates_only'],
    reverseGeocodeOk: false,
    reverseGeocodeErrorCode: geocodeRes.errorCode,
    reverseGeocodeMessage: geocodeRes.message,
  };
}
