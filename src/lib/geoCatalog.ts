/**
 * Catálogo geográfico local con carga diferida por país.
 *
 * Fuente de datos: `countrycitystatejson` (licencia MIT, empaquetado localmente).
 * - Sin lecturas ni escrituras en Firestore.
 * - Sin llamadas a APIs externas para poblar los selectores.
 * - Los metadatos de países y subdivisiones se cargan recién cuando se necesita el catálogo.
 * - Las ciudades se cargan bajo demanda por país (`preloadCountry`) y se filtran en memoria.
 */

export interface GeoCountryOption {
  code: string;
  nameEs: string;
  nameEn: string;
  searchNameEs: string;
  searchNameEn: string;
  priority: number;
}

export interface GeoSubdivisionOption {
  /** Valor canónico del catálogo usado para indexar ciudades */
  key: string;
  /** Nombre legible mostrado al usuario */
  label: string;
  searchLabel: string;
}

export interface GeoCityOption {
  name: string;
  searchName: string;
}

interface CountryCityStateClientLike {
  getCountries(): Array<{ name?: string; shortName?: string }>;
  getCountriesShort(): string[];
  getStatesByShort(shortName: string): string[] | null;
  getCities(shortName: string, state: string): Promise<string[] | null>;
  preloadCountry(shortName: string): Promise<{
    shortName?: string;
    name?: string;
    states?: Record<string, Array<{ name?: string }>>;
  } | null>;
}

const PRIORITY_COUNTRIES = [
  'AR',
  'UY',
  'CL',
  'BR',
  'PY',
  'BO',
  'PE',
  'CO',
  'EC',
  'VE',
  'MX',
  'US',
  'CA',
  'ES',
  'GB',
] as const;

const PRIORITY_RANK = new Map<string, number>(
  PRIORITY_COUNTRIES.map((code, idx) => [code, idx + 1])
);

const SUBDIVISION_LABELS_BY_COUNTRY: Record<string, string> = {
  AR: 'Provincia',
  ES: 'Provincia',
  CR: 'Provincia',
  EC: 'Provincia',
  PA: 'Provincia',
  DO: 'Provincia',
  CU: 'Provincia',
  UY: 'Departamento',
  PY: 'Departamento',
  BO: 'Departamento',
  CO: 'Departamento',
  SV: 'Departamento',
  GT: 'Departamento',
  HN: 'Departamento',
  NI: 'Departamento',
  MX: 'Estado',
  BR: 'Estado',
  US: 'Estado',
  VE: 'Estado',
  CL: 'Región',
  PE: 'Región',
};

const COUNTRY_DEFAULT_TIMEZONE: Record<string, string> = {
  AR: 'America/Argentina/Buenos_Aires',
  UY: 'America/Montevideo',
  CL: 'America/Santiago',
  BR: 'America/Sao_Paulo',
  PY: 'America/Asuncion',
  BO: 'America/La_Paz',
  PE: 'America/Lima',
  CO: 'America/Bogota',
  EC: 'America/Guayaquil',
  VE: 'America/Caracas',
  MX: 'America/Mexico_City',
  CR: 'America/Costa_Rica',
  PA: 'America/Panama',
  GT: 'America/Guatemala',
  SV: 'America/El_Salvador',
  HN: 'America/Tegucigalpa',
  NI: 'America/Managua',
  DO: 'America/Santo_Domingo',
  CU: 'America/Havana',
  PR: 'America/Puerto_Rico',
  US: 'America/New_York',
  CA: 'America/Toronto',
  ES: 'Europe/Madrid',
  PT: 'Europe/Lisbon',
  GB: 'Europe/London',
  FR: 'Europe/Paris',
  DE: 'Europe/Berlin',
  IT: 'Europe/Rome',
  NL: 'Europe/Amsterdam',
  BE: 'Europe/Brussels',
  CH: 'Europe/Zurich',
  AT: 'Europe/Vienna',
  IE: 'Europe/Dublin',
  SE: 'Europe/Stockholm',
  NO: 'Europe/Oslo',
  DK: 'Europe/Copenhagen',
  FI: 'Europe/Helsinki',
  PL: 'Europe/Warsaw',
  AU: 'Australia/Sydney',
  NZ: 'Pacific/Auckland',
  JP: 'Asia/Tokyo',
  KR: 'Asia/Seoul',
  SG: 'Asia/Singapore',
};

const FALLBACK_SPANISH_NAMES: Record<string, string> = {
  AR: 'Argentina',
  UY: 'Uruguay',
  CL: 'Chile',
  BR: 'Brasil',
  PY: 'Paraguay',
  BO: 'Bolivia',
  PE: 'Perú',
  CO: 'Colombia',
  EC: 'Ecuador',
  VE: 'Venezuela',
  MX: 'México',
  US: 'Estados Unidos',
  CA: 'Canadá',
  ES: 'España',
  GB: 'Reino Unido',
  FR: 'Francia',
  DE: 'Alemania',
  IT: 'Italia',
  PT: 'Portugal',
};

let clientPromise: Promise<CountryCityStateClientLike> | null = null;
let cachedCountries: readonly GeoCountryOption[] | null = null;
let cachedRegionDisplayEs: Intl.DisplayNames | null | undefined;
const cachedSubdivisionsByCountry = new Map<string, readonly GeoSubdivisionOption[]>();
const cachedCitiesByCountryState = new Map<string, readonly GeoCityOption[]>();

export function normalizeGeoSearchText(value: string): string {
  return String(value || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

function getSpanishRegionNames(): Intl.DisplayNames | null {
  if (cachedRegionDisplayEs !== undefined) return cachedRegionDisplayEs;
  try {
    if (typeof Intl !== 'undefined' && typeof Intl.DisplayNames === 'function') {
      cachedRegionDisplayEs = new Intl.DisplayNames(['es'], { type: 'region' });
      return cachedRegionDisplayEs;
    }
  } catch {
    // Fallback below
  }
  cachedRegionDisplayEs = null;
  return null;
}

function resolveCountryNameEs(code: string, fallbackEn: string): string {
  const display = getSpanishRegionNames();
  if (display) {
    try {
      const resolved = display.of(code);
      if (resolved && resolved !== code) {
        return resolved;
      }
    } catch {
      // Fallback below
    }
  }
  return FALLBACK_SPANISH_NAMES[code] || fallbackEn || code;
}

async function loadGeoClient(): Promise<CountryCityStateClientLike> {
  if (!clientPromise) {
    clientPromise = import('countrycitystatejson/client').then((mod) => {
      const client = ((mod as any)?.default || mod) as CountryCityStateClientLike;
      return client;
    });
  }
  return clientPromise;
}

/**
 * Devuelve la denominación local de la subdivisión administrativa principal del país.
 * Siempre se almacena en el campo `province` del contrato existente.
 */
export function getSubdivisionLabel(countryCode?: string | null): string {
  const upper = String(countryCode || '').trim().toUpperCase();
  if (!upper) return 'Provincia';
  return SUBDIVISION_LABELS_BY_COUNTRY[upper] || 'Provincia';
}

/**
 * Devuelve una zona horaria IANA de referencia para el país seleccionado
 * cuando no hay coordenadas GPS/mapa disponibles.
 * No inventa coordenadas ni lee la zona horaria del dispositivo.
 */
export function resolveDefaultTimeZoneForCountry(countryCode?: string | null): string | null {
  const upper = String(countryCode || '').trim().toUpperCase();
  if (!upper) return null;
  return COUNTRY_DEFAULT_TIMEZONE[upper] || null;
}

/**
 * Carga de forma diferida la lista completa de países del catálogo local (sin ciudades).
 */
export async function loadGeoCountries(): Promise<readonly GeoCountryOption[]> {
  if (cachedCountries) return cachedCountries;
  const client = await loadGeoClient();
  const rawList = client.getCountries() || [];
  const seen = new Set<string>();
  const options: GeoCountryOption[] = [];

  for (const item of rawList) {
    const code = String(item?.shortName || '').trim().toUpperCase();
    if (!code || !/^[A-Z]{2}$/.test(code) || seen.has(code)) continue;
    seen.add(code);
    const nameEn = String(item?.name || code).trim();
    const nameEs = resolveCountryNameEs(code, nameEn);
    options.push({
      code,
      nameEs,
      nameEn,
      searchNameEs: normalizeGeoSearchText(nameEs),
      searchNameEn: normalizeGeoSearchText(nameEn),
      priority: PRIORITY_RANK.get(code) ?? 1000,
    });
  }

  options.sort((a, b) => {
    if (a.priority !== b.priority) return a.priority - b.priority;
    return a.nameEs.localeCompare(b.nameEs, 'es', { sensitivity: 'base' });
  });

  cachedCountries = Object.freeze(options.map((opt) => Object.freeze(opt)));
  return cachedCountries;
}

/**
 * Filtra localmente países por nombre en español, inglés o código ISO-2.
 */
export function filterGeoCountries(
  countries: readonly GeoCountryOption[],
  query: string
): readonly GeoCountryOption[] {
  const normalized = normalizeGeoSearchText(query);
  if (!normalized) return countries;
  return countries.filter(
    (country) =>
      country.code.toLowerCase() === normalized ||
      country.code.toLowerCase().startsWith(normalized) ||
      country.searchNameEs.includes(normalized) ||
      country.searchNameEn.includes(normalized)
  );
}

/**
 * Carga las subdivisiones administrativas (provincias/estados/departamentos/regiones)
 * del país seleccionado desde los metadatos ligeros del catálogo local.
 */
export async function loadGeoSubdivisions(
  countryCode: string
): Promise<readonly GeoSubdivisionOption[]> {
  const code = String(countryCode || '').trim().toUpperCase();
  if (!code) return [];
  const cached = cachedSubdivisionsByCountry.get(code);
  if (cached) return cached;

  const client = await loadGeoClient();
  const rawStates = client.getStatesByShort(code) || [];
  const seen = new Set<string>();
  const options: GeoSubdivisionOption[] = [];

  for (const state of rawStates) {
    const clean = String(state || '').trim();
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    options.push({
      key: clean,
      label: clean,
      searchLabel: normalizeGeoSearchText(clean),
    });
  }

  options.sort((a, b) => a.label.localeCompare(b.label, 'es', { sensitivity: 'base' }));
  const frozen = Object.freeze(options.map((opt) => Object.freeze(opt)));
  cachedSubdivisionsByCountry.set(code, frozen);
  return frozen;
}

/**
 * Filtra localmente subdivisiones administrativas sin distinción de tildes ni mayúsculas.
 */
export function filterGeoSubdivisions(
  subdivisions: readonly GeoSubdivisionOption[],
  query: string
): readonly GeoSubdivisionOption[] {
  const normalized = normalizeGeoSearchText(query);
  if (!normalized) return subdivisions;
  return subdivisions.filter((item) => item.searchLabel.includes(normalized));
}

/**
 * Resuelve la clave canónica del catálogo para un nombre de provincia/estado proveniente
 * de Nominatim, borrador guardado o entrada manual (ej. "Provincia de Córdoba" -> "Cordoba").
 */
export function matchGeoSubdivisionKey(
  subdivisions: readonly GeoSubdivisionOption[],
  rawProvince: string
): GeoSubdivisionOption | null {
  const normalizedRaw = normalizeGeoSearchText(rawProvince);
  if (!normalizedRaw) return null;

  const strippedRaw = normalizedRaw
    .replace(/^(provincia|estado|departamento|region|comunidad autonoma)\s+de\s+/, '')
    .trim();

  for (const item of subdivisions) {
    if (item.searchLabel === normalizedRaw || item.searchLabel === strippedRaw) {
      return item;
    }
  }

  for (const item of subdivisions) {
    if (
      item.searchLabel.includes(strippedRaw) ||
      (strippedRaw.length >= 4 && strippedRaw.includes(item.searchLabel))
    ) {
      return item;
    }
  }

  return null;
}

/**
 * Carga bajo demanda las ciudades de una subdivisión específica descargando
 * únicamente el chunk estático del país seleccionado.
 */
export async function loadGeoCities(
  countryCode: string,
  subdivisionKey: string
): Promise<readonly GeoCityOption[]> {
  const code = String(countryCode || '').trim().toUpperCase();
  const state = String(subdivisionKey || '').trim();
  if (!code || !state) return [];

  const cacheKey = `${code}::${normalizeGeoSearchText(state)}`;
  const cached = cachedCitiesByCountryState.get(cacheKey);
  if (cached) return cached;

  const client = await loadGeoClient();
  let effectiveStateKey = state;
  const availableStates = await loadGeoSubdivisions(code);
  const matched = matchGeoSubdivisionKey(availableStates, state);
  if (matched) {
    effectiveStateKey = matched.key;
  }

  const rawCities = (await client.getCities(code, effectiveStateKey)) || [];
  const seen = new Set<string>();
  const options: GeoCityOption[] = [];

  for (const cityName of rawCities) {
    const clean = String(cityName || '').trim();
    if (!clean) continue;
    const norm = normalizeGeoSearchText(clean);
    if (!norm || seen.has(norm)) continue;
    seen.add(norm);
    options.push({
      name: clean,
      searchName: norm,
    });
  }

  options.sort((a, b) => a.name.localeCompare(b.name, 'es', { sensitivity: 'base' }));
  const frozen = Object.freeze(options.map((opt) => Object.freeze(opt)));
  cachedCitiesByCountryState.set(cacheKey, frozen);
  return frozen;
}

/**
 * Filtra localmente ciudades por nombre sin distinción de tildes ni mayúsculas.
 */
export function filterGeoCities(
  cities: readonly GeoCityOption[],
  query: string
): readonly GeoCityOption[] {
  const normalized = normalizeGeoSearchText(query);
  if (!normalized) return cities;
  return cities.filter((city) => city.searchName.includes(normalized));
}

/**
 * Encuentra un país en el catálogo por código ISO-2 o nombre (ES/EN, insensible a tildes).
 */
export function findGeoCountry(
  countries: readonly GeoCountryOption[],
  criteria: { countryCode?: string; countryName?: string }
): GeoCountryOption | null {
  const code = String(criteria.countryCode || '').trim().toUpperCase();
  if (code) {
    const byCode = countries.find((item) => item.code === code);
    if (byCode) return byCode;
  }
  const normalizedName = normalizeGeoSearchText(criteria.countryName || '');
  if (normalizedName) {
    return (
      countries.find(
        (item) => item.searchNameEs === normalizedName || item.searchNameEn === normalizedName
      ) || null
    );
  }
  return null;
}

/**
 * Limpia cachés en memoria (útil en tests).
 */
export function clearGeoCatalogCache(): void {
  cachedSubdivisionsByCountry.clear();
  cachedCitiesByCountryState.clear();
}
