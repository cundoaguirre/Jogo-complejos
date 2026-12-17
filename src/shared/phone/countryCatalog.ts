import {
  getCountries,
  getCountryCallingCode,
  isSupportedCountry,
  parsePhoneNumberFromString,
} from 'libphonenumber-js/min';
import type {
  CountryCatalogOption,
  DefaultCountryResolutionInput,
  DefaultCountryResolutionResult,
  InitialPhoneCountryInput,
  PhoneCountryCode,
} from './types';

export const FALLBACK_PHONE_COUNTRY: PhoneCountryCode = 'AR';

const PRIORITY_COUNTRY_ORDER: readonly PhoneCountryCode[] = [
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
];

const PRIORITY_RANK = new Map<PhoneCountryCode, number>(
  PRIORITY_COUNTRY_ORDER.map((code, index) => [code, index + 1])
);

const FALLBACK_SPANISH_NAMES: Partial<Record<PhoneCountryCode, string>> = {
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
  AU: 'Australia',
};

const FALLBACK_ENGLISH_NAMES: Partial<Record<PhoneCountryCode, string>> = {
  AR: 'Argentina',
  UY: 'Uruguay',
  CL: 'Chile',
  BR: 'Brazil',
  PY: 'Paraguay',
  BO: 'Bolivia',
  PE: 'Peru',
  CO: 'Colombia',
  EC: 'Ecuador',
  VE: 'Venezuela',
  MX: 'Mexico',
  US: 'United States',
  CA: 'Canada',
  ES: 'Spain',
  GB: 'United Kingdom',
  FR: 'France',
  DE: 'Germany',
  IT: 'Italy',
  PT: 'Portugal',
  AU: 'Australia',
};

const TIMEZONE_TO_COUNTRY_CODE: Record<string, PhoneCountryCode> = {
  // Argentina
  'America/Argentina/Buenos_Aires': 'AR',
  'America/Argentina/Cordoba': 'AR',
  'America/Argentina/Salta': 'AR',
  'America/Argentina/Jujuy': 'AR',
  'America/Argentina/Tucuman': 'AR',
  'America/Argentina/Catamarca': 'AR',
  'America/Argentina/La_Rioja': 'AR',
  'America/Argentina/San_Juan': 'AR',
  'America/Argentina/Mendoza': 'AR',
  'America/Argentina/San_Luis': 'AR',
  'America/Argentina/Rio_Gallegos': 'AR',
  'America/Argentina/Ushuaia': 'AR',
  'America/Buenos_Aires': 'AR',
  'America/Cordoba': 'AR',
  'America/Mendoza': 'AR',
  'America/Catamarca': 'AR',
  'America/Jujuy': 'AR',
  'America/Rosario': 'AR',
  // Cono Sur y Sudamérica
  'America/Montevideo': 'UY',
  'America/Santiago': 'CL',
  'America/Punta_Arenas': 'CL',
  'America/Coyhaique': 'CL',
  'Pacific/Easter': 'CL',
  'America/Sao_Paulo': 'BR',
  'America/Fortaleza': 'BR',
  'America/Recife': 'BR',
  'America/Bahia': 'BR',
  'America/Belem': 'BR',
  'America/Manaus': 'BR',
  'America/Cuiaba': 'BR',
  'America/Porto_Velho': 'BR',
  'America/Boa_Vista': 'BR',
  'America/Campo_Grande': 'BR',
  'America/Rio_Branco': 'BR',
  'America/Maceio': 'BR',
  'America/Araguaina': 'BR',
  'America/Santarem': 'BR',
  'America/Noronha': 'BR',
  'America/Asuncion': 'PY',
  'America/La_Paz': 'BO',
  'America/Lima': 'PE',
  'America/Bogota': 'CO',
  'America/Guayaquil': 'EC',
  'Pacific/Galapagos': 'EC',
  'America/Caracas': 'VE',
  // México, Centroamérica y Caribe
  'America/Mexico_City': 'MX',
  'America/Cancun': 'MX',
  'America/Merida': 'MX',
  'America/Monterrey': 'MX',
  'America/Matamoros': 'MX',
  'America/Mazatlan': 'MX',
  'America/Chihuahua': 'MX',
  'America/Ojinaga': 'MX',
  'America/Hermosillo': 'MX',
  'America/Tijuana': 'MX',
  'America/Bahia_Banderas': 'MX',
  'America/Ciudad_Juarez': 'MX',
  'America/Costa_Rica': 'CR',
  'America/Panama': 'PA',
  'America/Guatemala': 'GT',
  'America/El_Salvador': 'SV',
  'America/Tegucigalpa': 'HN',
  'America/Managua': 'NI',
  'America/Santo_Domingo': 'DO',
  'America/Havana': 'CU',
  'America/Puerto_Rico': 'PR',
  // Estados Unidos y Canadá
  'America/New_York': 'US',
  'America/Chicago': 'US',
  'America/Denver': 'US',
  'America/Los_Angeles': 'US',
  'America/Phoenix': 'US',
  'America/Anchorage': 'US',
  'America/Detroit': 'US',
  'America/Indiana/Indianapolis': 'US',
  'America/Kentucky/Louisville': 'US',
  'Pacific/Honolulu': 'US',
  'America/Toronto': 'CA',
  'America/Vancouver': 'CA',
  'America/Edmonton': 'CA',
  'America/Winnipeg': 'CA',
  'America/Halifax': 'CA',
  'America/St_Johns': 'CA',
  'America/Regina': 'CA',
  'America/Montreal': 'CA',
  // Europa y otros mercados principales
  'Europe/Madrid': 'ES',
  'Atlantic/Canary': 'ES',
  'Africa/Ceuta': 'ES',
  'Europe/London': 'GB',
  'Europe/Paris': 'FR',
  'Europe/Berlin': 'DE',
  'Europe/Rome': 'IT',
  'Europe/Lisbon': 'PT',
  'Atlantic/Madeira': 'PT',
  'Atlantic/Azores': 'PT',
  'Europe/Amsterdam': 'NL',
  'Europe/Brussels': 'BE',
  'Europe/Zurich': 'CH',
  'Europe/Dublin': 'IE',
  'Australia/Sydney': 'AU',
  'Australia/Melbourne': 'AU',
  'Australia/Perth': 'AU',
  // Europa adicional y Asia/Oceanía frecuentes en pruebas internacionales
  'Europe/Copenhagen': 'DK',
  'Europe/Oslo': 'NO',
  'Europe/Stockholm': 'SE',
  'Europe/Helsinki': 'FI',
  'Europe/Warsaw': 'PL',
  'Europe/Vienna': 'AT',
  'Asia/Singapore': 'SG',
  'Asia/Kabul': 'AF',
  'Asia/Colombo': 'LK',
  'Asia/Yangon': 'MM',
  'Asia/Tokyo': 'JP',
  'Asia/Seoul': 'KR',
};

let cachedRegionDisplayNames: Intl.DisplayNames | null | undefined;
let cachedEnglishRegionDisplayNames: Intl.DisplayNames | null | undefined;
let cachedCatalog: readonly CountryCatalogOption[] | null = null;
let cachedCatalogByCode: Map<PhoneCountryCode, CountryCatalogOption> | null = null;

function getRegionDisplayNames(): Intl.DisplayNames | null {
  if (cachedRegionDisplayNames !== undefined) {
    return cachedRegionDisplayNames;
  }
  try {
    if (typeof Intl !== 'undefined' && typeof Intl.DisplayNames === 'function') {
      cachedRegionDisplayNames = new Intl.DisplayNames(['es'], { type: 'region' });
      return cachedRegionDisplayNames;
    }
  } catch {
    // Fallback below
  }
  cachedRegionDisplayNames = null;
  return null;
}

function getEnglishRegionDisplayNames(): Intl.DisplayNames | null {
  if (cachedEnglishRegionDisplayNames !== undefined) {
    return cachedEnglishRegionDisplayNames;
  }
  try {
    if (typeof Intl !== 'undefined' && typeof Intl.DisplayNames === 'function') {
      cachedEnglishRegionDisplayNames = new Intl.DisplayNames(['en'], { type: 'region' });
      return cachedEnglishRegionDisplayNames;
    }
  } catch {
    // Fallback below
  }
  cachedEnglishRegionDisplayNames = null;
  return null;
}

export function foldSearchText(value: string): string {
  return value
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .trim();
}

export function countryCodeToFlagEmoji(countryCode: string): string {
  const upper = countryCode.trim().toUpperCase();
  if (!/^[A-Z]{2}$/.test(upper)) return '';
  const codePoints = [
    0x1f1e6 + (upper.charCodeAt(0) - 65),
    0x1f1e6 + (upper.charCodeAt(1) - 65),
  ];
  return String.fromCodePoint(...codePoints);
}

export function isSupportedPhoneCountry(
  countryCode: unknown
): countryCode is PhoneCountryCode {
  if (typeof countryCode !== 'string') return false;
  const upper = countryCode.trim().toUpperCase();
  if (!/^[A-Z]{2}$/.test(upper)) return false;
  return isSupportedCountry(upper);
}

export function normalizePhoneCountryCode(
  countryCode: unknown
): PhoneCountryCode | null {
  if (typeof countryCode !== 'string') return null;
  const upper = countryCode.trim().toUpperCase();
  if (!/^[A-Z]{2}$/.test(upper)) return null;
  return isSupportedCountry(upper) ? (upper as PhoneCountryCode) : null;
}

function resolveCountryNameEs(countryCode: PhoneCountryCode): string {
  const displayNames = getRegionDisplayNames();
  if (displayNames) {
    try {
      const resolved = displayNames.of(countryCode);
      if (resolved && resolved !== countryCode) {
        return resolved;
      }
    } catch {
      // Fallback below
    }
  }
  return FALLBACK_SPANISH_NAMES[countryCode] || countryCode;
}

function resolveCountryNameEn(countryCode: PhoneCountryCode): string {
  const displayNames = getEnglishRegionDisplayNames();
  if (displayNames) {
    try {
      const resolved = displayNames.of(countryCode);
      if (resolved && resolved !== countryCode) {
        return resolved;
      }
    } catch {
      // Fallback below
    }
  }
  return FALLBACK_ENGLISH_NAMES[countryCode] || resolveCountryNameEs(countryCode);
}

function buildCatalog(): readonly CountryCatalogOption[] {
  const rawCountries = getCountries() as PhoneCountryCode[];
  const options: CountryCatalogOption[] = rawCountries.map((countryCode) => {
    const callingCode = getCountryCallingCode(countryCode);
    const nameEs = resolveCountryNameEs(countryCode);
    const nameEn = resolveCountryNameEn(countryCode);
    return {
      countryCode,
      nameEs,
      nameEn,
      searchName: foldSearchText(nameEs),
      searchNameEn: foldSearchText(nameEn),
      callingCode,
      dialPrefix: `+${callingCode}`,
      flagEmoji: countryCodeToFlagEmoji(countryCode),
      priority: PRIORITY_RANK.get(countryCode) ?? 1000,
    };
  });

  options.sort((a, b) => {
    if (a.priority !== b.priority) {
      return a.priority - b.priority;
    }
    return a.nameEs.localeCompare(b.nameEs, 'es', { sensitivity: 'base' });
  });

  return Object.freeze(options.map((item) => Object.freeze(item)));
}

function ensureCatalog(): {
  list: readonly CountryCatalogOption[];
  byCode: Map<PhoneCountryCode, CountryCatalogOption>;
} {
  if (!cachedCatalog || !cachedCatalogByCode) {
    cachedCatalog = buildCatalog();
    cachedCatalogByCode = new Map(
      cachedCatalog.map((option) => [option.countryCode, option])
    );
  }
  return {
    list: cachedCatalog,
    byCode: cachedCatalogByCode,
  };
}

/**
 * Catálogo internacional estático completo derivado de los metadatos locales de libphonenumber-js/min.
 * No realiza lecturas de Firestore ni llamadas de red.
 */
export function getPhoneCountryCatalog(): readonly CountryCatalogOption[] {
  return ensureCatalog().list;
}

export function getPhoneCountryOption(
  countryCode: unknown
): CountryCatalogOption | null {
  const normalized = normalizePhoneCountryCode(countryCode);
  if (!normalized) return null;
  return ensureCatalog().byCode.get(normalized) ?? null;
}

/**
 * Busca opciones del catálogo por nombre localizado (español o inglés, sin tildes), código ISO o prefijo telefónico.
 */
export function searchPhoneCountryCatalog(
  query: string
): readonly CountryCatalogOption[] {
  const catalog = getPhoneCountryCatalog();
  const trimmed = String(query || '').trim();
  if (!trimmed) return catalog;

  const normalizedText = foldSearchText(trimmed);
  const digitsOnly = trimmed.replace(/\D/g, '');
  const isPlusPrefixSearch = trimmed.startsWith('+');

  return catalog.filter((option) => {
    if (option.countryCode.toLowerCase() === normalizedText) return true;
    if (option.countryCode.toLowerCase().startsWith(normalizedText)) return true;
    if (option.searchName.includes(normalizedText)) return true;
    if (option.searchNameEn.includes(normalizedText)) return true;
    if (digitsOnly) {
      if (option.callingCode === digitsOnly) return true;
      if (option.callingCode.startsWith(digitsOnly)) return true;
      if (isPlusPrefixSearch && option.dialPrefix.startsWith(`+${digitsOnly}`)) {
        return true;
      }
    }
    return false;
  });
}

export function resolveCountryFromTimeZone(
  timeZone: unknown
): PhoneCountryCode | null {
  if (typeof timeZone !== 'string') return null;
  const trimmed = timeZone.trim();
  if (!trimmed) return null;

  const exact = TIMEZONE_TO_COUNTRY_CODE[trimmed];
  if (exact && isSupportedPhoneCountry(exact)) {
    return exact;
  }

  if (trimmed.startsWith('America/Argentina/')) {
    return 'AR';
  }

  return null;
}

export function resolveCountryFromLocale(
  localeInput: unknown
): PhoneCountryCode | null {
  if (typeof localeInput !== 'string') return null;
  const trimmed = localeInput.trim();
  if (!trimmed) return null;

  try {
    if (typeof Intl !== 'undefined' && typeof Intl.Locale === 'function') {
      const parsedLocale = new Intl.Locale(trimmed);
      if (parsedLocale.region) {
        const normalized = normalizePhoneCountryCode(parsedLocale.region);
        if (normalized) return normalized;
      }
    }
  } catch {
    // Fallback regex below
  }

  const match = /^[a-z]{2,3}(?:[-_][A-Za-z]{4})?[-_]([A-Za-z]{2})\b/.exec(trimmed);
  if (match?.[1]) {
    return normalizePhoneCountryCode(match[1]);
  }
  return null;
}

function getSafeBrowserLanguage(override?: string | null): string | null {
  if (typeof override === 'string' && override.trim()) {
    return override.trim();
  }
  try {
    if (typeof navigator !== 'undefined' && typeof navigator.language === 'string') {
      return navigator.language;
    }
  } catch {
    // Ignore non-browser runtime errors
  }
  return null;
}

function resolveCountryFromExistingPhone(
  existingPhone: unknown,
  existingPhoneCountryCode?: unknown
): PhoneCountryCode | null {
  if (typeof existingPhone !== 'string') return null;
  const trimmed = existingPhone.trim();
  if (!trimmed) return null;

  const normalizedHint = normalizePhoneCountryCode(existingPhoneCountryCode);

  try {
    if (trimmed.startsWith('+') || trimmed.startsWith('00')) {
      const normalizedInternational = trimmed.startsWith('00')
        ? `+${trimmed.slice(2).replace(/^[\s-]+/, '')}`
        : trimmed;
      const parsed = parsePhoneNumberFromString(normalizedInternational);
      if (parsed) {
        if (
          normalizedHint &&
          parsed.countryCallingCode === getCountryCallingCode(normalizedHint) &&
          (!parsed.country || parsed.country === normalizedHint)
        ) {
          return normalizedHint;
        }
        if (parsed.country && (parsed.isValid() || parsed.isPossible())) {
          return parsed.country;
        }
      }
    }

    if (normalizedHint) {
      const parsedWithHint = parsePhoneNumberFromString(trimmed, normalizedHint);
      if (parsedWithHint && parsedWithHint.isValid() && parsedWithHint.country) {
        return parsedWithHint.country;
      }
    }
  } catch {
    return null;
  }

  return null;
}

/**
 * Resuelve el país telefónico predeterminado sin lecturas Firestore ni geolocalización.
 *
 * Prioridad estricta:
 * 1. País explícitamente seleccionado por el usuario al editar un número.
 * 2. País asociado al teléfono existente, cuando pueda reconocerse inequívocamente.
 * 3. `countryCode` del complejo ya disponible en memoria.
 * 4. Correspondencia conocida de `timeZone`.
 * 5. `navigator.language` (o `browserLanguage` inyectado).
 * 6. Argentina (`AR`) como último fallback.
 */
export function resolveDefaultPhoneCountry(
  input: DefaultCountryResolutionInput = {}
): DefaultCountryResolutionResult {
  const explicit = normalizePhoneCountryCode(input.explicitCountryCode);
  if (explicit) {
    return { countryCode: explicit, source: 'explicit_selection' };
  }

  const fromExistingPhone = resolveCountryFromExistingPhone(
    input.existingPhone,
    input.existingPhoneCountryCode
  );
  if (fromExistingPhone) {
    return { countryCode: fromExistingPhone, source: 'existing_phone' };
  }

  const fromComplex = normalizePhoneCountryCode(input.complexCountryCode);
  if (fromComplex) {
    return { countryCode: fromComplex, source: 'complex_country_code' };
  }

  const fromTimeZone = resolveCountryFromTimeZone(input.timeZone);
  if (fromTimeZone) {
    return { countryCode: fromTimeZone, source: 'time_zone' };
  }

  const fromLanguage = resolveCountryFromLocale(
    getSafeBrowserLanguage(input.browserLanguage)
  );
  if (fromLanguage) {
    return { countryCode: fromLanguage, source: 'browser_language' };
  }

  return {
    countryCode: FALLBACK_PHONE_COUNTRY,
    source: 'fallback_ar',
  };
}

function resolveCountryByDisplayName(rawCountry: unknown): PhoneCountryCode | null {
  if (typeof rawCountry !== 'string') return null;
  const trimmed = rawCountry.trim();
  if (!trimmed) return null;

  const directIso = normalizePhoneCountryCode(trimmed);
  if (directIso) return directIso;

  const folded = foldSearchText(trimmed);
  if (!folded) return null;

  const catalog = getPhoneCountryCatalog();
  for (const option of catalog) {
    if (option.searchName === folded) {
      return option.countryCode;
    }
  }

  const enDisplay = getEnglishRegionDisplayNames();
  if (enDisplay) {
    for (const option of catalog) {
      try {
        const enName = enDisplay.of(option.countryCode);
        if (enName && foldSearchText(enName) === folded) {
          return option.countryCode;
        }
      } catch {
        // Ignore locale lookup errors
      }
    }
  }

  return null;
}

/**
 * Resuelve el `countryCode` ISO de un complejo a partir de su contexto en memoria
 * (`complexDoc`, `venueProfile`, `TemporalContext` o IANA timeZone).
 * Devuelve `null` cuando no puede determinarse sin asumir `'AR'` silenciosamente.
 */
export function resolveComplexPhoneCountryCode(
  context?: unknown
): PhoneCountryCode | null {
  if (!context) return null;

  if (typeof context === 'string') {
    const directIso = normalizePhoneCountryCode(context);
    if (directIso) return directIso;
    return resolveCountryFromTimeZone(context);
  }

  if (typeof context !== 'object') return null;

  const ctx = context as Record<string, any>;

  const isoCandidates = [
    ctx.countryCode,
    ctx.country_code,
    ctx.isoCountryCode,
    ctx.phoneCountryCode,
    ctx.location?.countryCode,
    ctx.address?.countryCode,
    ctx.complexDoc?.countryCode,
  ];
  for (const candidate of isoCandidates) {
    const normalized = normalizePhoneCountryCode(candidate);
    if (normalized) return normalized;
  }

  const countryNameCandidates = [
    ctx.country,
    ctx.pais,
    ctx.location?.country,
    ctx.address?.country,
    ctx.complexDoc?.country,
  ];
  for (const candidate of countryNameCandidates) {
    const resolvedByName = resolveCountryByDisplayName(candidate);
    if (resolvedByName) return resolvedByName;
  }

  const tzCandidates = [
    ctx.timeZone,
    ctx.timezone,
    ctx.schedule?.timeZone,
    ctx.complexDoc?.timeZone,
  ];
  for (const tz of tzCandidates) {
    const fromTz = resolveCountryFromTimeZone(tz);
    if (fromTz) return fromTz;
  }

  return null;
}

/**
 * Resuelve el país inicial para formularios de captura telefónica estructurada.
 * A diferencia de `resolveDefaultPhoneCountry`, NO asume `'AR'` silenciosamente cuando
 * no existe país explícito, teléfono internacional inequívoco ni contexto de complejo.
 */
export function resolveInitialPhoneCountry(
  input: InitialPhoneCountryInput = {}
): PhoneCountryCode | null {
  const explicit = normalizePhoneCountryCode(input.explicitCountryCode);
  if (explicit) return explicit;

  const fromExistingPhone = resolveCountryFromExistingPhone(
    input.existingPhone,
    input.existingPhoneCountryCode
  );
  if (fromExistingPhone) return fromExistingPhone;

  return resolveComplexPhoneCountryCode(input.complexContext);
}


