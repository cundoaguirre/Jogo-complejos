import {
  formatIncompletePhoneNumber,
  getCountryCallingCode,
  parsePhoneNumberFromString,
  validatePhoneNumberLength,
  type PhoneNumber,
} from 'libphonenumber-js/min';
import {
  FALLBACK_PHONE_COUNTRY,
  getPhoneCountryOption,
  normalizePhoneCountryCode,
  resolveComplexPhoneCountryCode,
} from './countryCatalog';
import type {
  ParsedPhoneResult,
  PhoneCountryCode,
  PhoneDisplayOptions,
  PhoneNumberCategory,
  PhoneParseErrorReason,
  StructuredPhoneStatus,
  StructuredPhoneValidationInput,
  StructuredPhoneValidationResult,
} from './types';

const INVISIBLE_DIRECTIONAL_MARKS = /[\u200E\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/g;
const MAX_SAFE_PHONE_INPUT_LENGTH = 64;

function coerceSafeRawInput(rawInput: unknown): string {
  if (typeof rawInput === 'string') return rawInput;
  if (typeof rawInput === 'number' && Number.isFinite(rawInput)) {
    return String(rawInput);
  }
  return '';
}

export { normalizePhoneCountryCode, resolveComplexPhoneCountryCode };

export function resolvePhoneCountryOrFallback(
  countryCode?: string | null
): PhoneCountryCode {
  return normalizePhoneCountryCode(countryCode) ?? FALLBACK_PHONE_COUNTRY;
}

export function cleanRawPhoneInput(rawInput: unknown): string {
  const coerced = coerceSafeRawInput(rawInput);
  if (!coerced) return '';
  return coerced
    .replace(INVISIBLE_DIRECTIONAL_MARKS, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, MAX_SAFE_PHONE_INPUT_LENGTH);
}

function mapPhoneNumberType(parsed: PhoneNumber | undefined): PhoneNumberCategory {
  if (!parsed) return 'unknown';
  try {
    const type = parsed.getType();
    if (type === 'MOBILE') return 'mobile';
    if (type === 'FIXED_LINE') return 'fixed_line';
    if (type === 'FIXED_LINE_OR_MOBILE') return 'fixed_line_or_mobile';
    return 'unknown';
  } catch {
    return 'unknown';
  }
}

function detectHistoricalArgentinePattern(
  cleaned: string,
  effectiveCountry: PhoneCountryCode | undefined
): { isHistorical: boolean; isBareLocal15WithoutAreaCode: boolean } {
  if (effectiveCountry !== 'AR') {
    return { isHistorical: false, isBareLocal15WithoutAreaCode: false };
  }

  const digits = cleaned.replace(/\D/g, '');
  const compactDial = cleaned.replace(/[\s().-]/g, '');
  const hasExplicit15Separator =
    /^(?:0?\d{2,4}[\s-]+15[\s-]+\d|\+54[\s-]*\d{2,4}[\s-]+15[\s-]+\d)/.test(
      cleaned
    );
  const isBare15 =
    !cleaned.startsWith('+') &&
    /^(?:0?15)\d{6,8}$/.test(compactDial) &&
    digits.length >= 8 &&
    digits.length <= 10;

  return {
    isHistorical: hasExplicit15Separator || isBare15,
    isBareLocal15WithoutAreaCode: isBare15,
  };
}

function mapLengthValidationReason(
  lengthStatus: ReturnType<typeof validatePhoneNumberLength>,
  isBareLocal15: boolean
): PhoneParseErrorReason {
  if (isBareLocal15) return 'missing_area_code';
  switch (lengthStatus) {
    case 'TOO_SHORT':
      return 'too_short';
    case 'TOO_LONG':
      return 'too_long';
    case 'INVALID_COUNTRY':
      return 'invalid_country';
    case 'NOT_A_NUMBER':
      return 'unparseable';
    case 'INVALID_LENGTH':
    default:
      return 'invalid_number';
  }
}

function buildEmptyResult(rawInput: string): ParsedPhoneResult {
  return {
    rawInput,
    cleanedInput: '',
    status: 'empty',
    isValid: false,
    isPossible: false,
    countryCode: null,
    callingCode: null,
    e164: null,
    nationalNumber: null,
    nationalFormat: null,
    internationalFormat: null,
    displayValue: '',
    numberType: 'unknown',
    isHistoricalInput: false,
    canFormatWhatsapp: false,
    errorReason: 'empty',
  };
}

function resolveEffectiveParseCountry(
  cleaned: string,
  defaultCountry?: string | null
): PhoneCountryCode | undefined {
  const normalized = normalizePhoneCountryCode(defaultCountry);
  if (normalized) return normalized;
  if (cleaned.startsWith('+') || cleaned.startsWith('00')) {
    return undefined;
  }
  return undefined;
}

/**
 * Normaliza entradas internacionales con prefijo troncal internacional `00` si no tienen `+`,
 * siempre que se provea país o contexto internacional conocido.
 */
function parseWithSafeFallback(
  cleaned: string,
  defaultCountry?: PhoneCountryCode
): PhoneNumber | undefined {
  try {
    const direct = parsePhoneNumberFromString(cleaned, defaultCountry);
    if (direct) return direct;

    if (cleaned.startsWith('00')) {
      const plusCandidate = `+${cleaned.slice(2).replace(/^[\s-]+/, '')}`;
      if (plusCandidate.length > 1) {
        return parsePhoneNumberFromString(plusCandidate, defaultCountry);
      }
    }
    return undefined;
  } catch {
    return undefined;
  }
}

/**
 * Parsea y valida un número telefónico internacional sin lanzar excepciones.
 * No considera válido ningún número simplemente por tener entre 7 y 15 dígitos:
 * delega la validación estricta al plan de numeración nacional de libphonenumber-js/min.
 */
export function parsePhoneInput(
  rawInput: unknown,
  defaultCountry?: string | null
): ParsedPhoneResult {
  const rawString = coerceSafeRawInput(rawInput);
  const cleaned = cleanRawPhoneInput(rawInput);
  if (!cleaned) {
    return buildEmptyResult(rawString);
  }

  const digits = cleaned.replace(/\D/g, '');
  if (!digits) {
    return {
      rawInput: rawString,
      cleanedInput: cleaned,
      status: 'unparseable',
      isValid: false,
      isPossible: false,
      countryCode: null,
      callingCode: null,
      e164: null,
      nationalNumber: null,
      nationalFormat: null,
      internationalFormat: null,
      displayValue: cleaned,
      numberType: 'unknown',
      isHistoricalInput: false,
      canFormatWhatsapp: false,
      errorReason: 'unparseable',
    };
  }

  const effectiveDefaultCountry = resolveEffectiveParseCountry(
    cleaned,
    defaultCountry
  );

  // Evitar que prefijos "00..." sin defaultCountry queden sin interpretarse como internacional
  const parseInputCandidate =
    !effectiveDefaultCountry && cleaned.startsWith('00')
      ? `+${cleaned.slice(2).replace(/^[\s-]+/, '')}`
      : cleaned;

  const parsed = parseWithSafeFallback(parseInputCandidate, effectiveDefaultCountry);
  const resolvedCountry = parsed?.country ?? effectiveDefaultCountry ?? null;

  const { isHistorical, isBareLocal15WithoutAreaCode } =
    detectHistoricalArgentinePattern(cleaned, resolvedCountry ?? undefined);

  if (!parsed) {
    let lengthStatus: ReturnType<typeof validatePhoneNumberLength>;
    try {
      lengthStatus = validatePhoneNumberLength(
        parseInputCandidate,
        effectiveDefaultCountry
      );
    } catch {
      lengthStatus = 'NOT_A_NUMBER';
    }

    const isIncomplete = lengthStatus === 'TOO_SHORT';
    return {
      rawInput: rawString,
      cleanedInput: cleaned,
      status:
        lengthStatus === 'NOT_A_NUMBER'
          ? 'unparseable'
          : isIncomplete
          ? 'incomplete'
          : 'invalid',
      isValid: false,
      isPossible: false,
      countryCode: effectiveDefaultCountry ?? null,
      callingCode: effectiveDefaultCountry
        ? getCountryCallingCode(effectiveDefaultCountry)
        : null,
      e164: null,
      nationalNumber: null,
      nationalFormat: null,
      internationalFormat: null,
      displayValue: cleaned,
      numberType: 'unknown',
      isHistoricalInput: isHistorical,
      canFormatWhatsapp: false,
      errorReason: mapLengthValidationReason(
        lengthStatus,
        isBareLocal15WithoutAreaCode
      ),
    };
  }

  let isValid = false;
  let isPossible = false;
  try {
    isValid = parsed.isValid();
    isPossible = parsed.isPossible();
  } catch {
    isValid = false;
    isPossible = false;
  }

  let lengthStatus: ReturnType<typeof validatePhoneNumberLength>;
  try {
    lengthStatus = validatePhoneNumberLength(
      parseInputCandidate,
      effectiveDefaultCountry
    );
  } catch {
    lengthStatus = undefined;
  }

  const nationalFormat = (() => {
    try {
      return parsed.formatNational() || null;
    } catch {
      return null;
    }
  })();

  const internationalFormat = (() => {
    try {
      return parsed.formatInternational() || null;
    } catch {
      return null;
    }
  })();

  if (isValid && !isBareLocal15WithoutAreaCode) {
    const e164 = parsed.number || null;
    return {
      rawInput: rawString,
      cleanedInput: cleaned,
      status: 'valid',
      isValid: true,
      isPossible: true,
      countryCode: parsed.country ?? effectiveDefaultCountry ?? null,
      callingCode: parsed.countryCallingCode || null,
      e164,
      nationalNumber: parsed.nationalNumber || null,
      nationalFormat,
      internationalFormat,
      displayValue: internationalFormat || e164 || cleaned,
      numberType: mapPhoneNumberType(parsed),
      isHistoricalInput: isHistorical,
      canFormatWhatsapp: Boolean(e164),
    };
  }

  const isIncomplete =
    isBareLocal15WithoutAreaCode ||
    lengthStatus === 'TOO_SHORT' ||
    digits.length < 6;

  return {
    rawInput: rawString,
    cleanedInput: cleaned,
    status: isIncomplete ? 'incomplete' : 'invalid',
    isValid: false,
    isPossible,
    countryCode: parsed.country ?? effectiveDefaultCountry ?? null,
    callingCode: parsed.countryCallingCode || null,
    e164: null,
    nationalNumber: parsed.nationalNumber || null,
    nationalFormat,
    internationalFormat,
    displayValue: internationalFormat || nationalFormat || cleaned,
    numberType: mapPhoneNumberType(parsed),
    isHistoricalInput: isHistorical,
    canFormatWhatsapp: false,
    errorReason: mapLengthValidationReason(
      lengthStatus,
      isBareLocal15WithoutAreaCode
    ),
  };
}

export function isValidInternationalPhone(
  rawInput: unknown,
  defaultCountry?: string | null
): boolean {
  return parsePhoneInput(rawInput, defaultCountry).isValid;
}

export function toE164Phone(
  rawInput: unknown,
  defaultCountry?: string | null
): string | null {
  const parsed = parsePhoneInput(rawInput, defaultCountry);
  return parsed.isValid ? parsed.e164 : null;
}

export function toNationalPhone(
  rawInput: unknown,
  defaultCountry?: string | null
): string | null {
  const parsed = parsePhoneInput(rawInput, defaultCountry);
  return parsed.nationalFormat;
}

export function formatPhoneForDisplay(
  rawInput: unknown,
  options: PhoneDisplayOptions = {}
): string {
  const fallback = options.fallback ?? '';
  const parsed = parsePhoneInput(rawInput, options.countryCode);
  if (parsed.status === 'empty') return fallback;

  const viewerCountry = normalizePhoneCountryCode(options.viewerCountryCode);
  if (
    parsed.isValid &&
    options.preferNationalForSameCountry &&
    viewerCountry &&
    parsed.countryCode === viewerCountry &&
    parsed.nationalFormat
  ) {
    return parsed.nationalFormat;
  }

  if (parsed.isValid) {
    return parsed.internationalFormat || parsed.e164 || parsed.cleanedInput;
  }

  return parsed.cleanedInput || fallback;
}

/**
 * Formatea entradas parciales mientras el usuario escribe sin lanzar excepciones
 * ni asumir `'AR'` silenciosamente cuando no hay país seleccionado.
 */
export function formatPartialPhoneInput(
  rawInput: unknown,
  countryCode?: string | null
): string {
  const cleaned = cleanRawPhoneInput(rawInput);
  if (!cleaned) return '';
  if (cleaned.startsWith('+')) {
    try {
      return formatIncompletePhoneNumber(cleaned);
    } catch {
      return cleaned;
    }
  }
  const normalizedCountry = normalizePhoneCountryCode(countryCode);
  if (!normalizedCountry) {
    return cleaned;
  }
  try {
    return formatIncompletePhoneNumber(cleaned, normalizedCountry);
  } catch {
    return cleaned;
  }
}

/**
 * Identifica el código ISO de país de un número cuando puede determinarse de forma confiable.
 */
export function detectPhoneCountry(
  rawInput: unknown,
  defaultCountry?: string | null
): PhoneCountryCode | null {
  const cleaned = cleanRawPhoneInput(rawInput);
  if (!cleaned) return null;

  if (cleaned.startsWith('+') || cleaned.startsWith('00')) {
    const normalized = cleaned.startsWith('00')
      ? `+${cleaned.slice(2).replace(/^[\s-]+/, '')}`
      : cleaned;
    try {
      const parsed = parsePhoneNumberFromString(normalized);
      if (parsed?.country && (parsed.isValid() || parsed.isPossible())) {
        return parsed.country;
      }
    } catch {
      return null;
    }
    return null;
  }

  const parsedWithDefault = parsePhoneInput(cleaned, defaultCountry);
  return parsedWithDefault.isValid ? parsedWithDefault.countryCode : null;
}

/**
 * Variante de compatibilidad histórica para lectura/matching:
 * 1) Cuando `defaultCountry` se provee explícitamente, prioriza ese país (protegiendo números
 *    de 11 dígitos sin prefijo internacional que comienzan con `9` y colisionan con otro país).
 * 2) Cuando NO hay `defaultCountry`, detecta ambigüedad real entre interpretación internacional
 *    (`+<dígitos>` != `AR`) y local argentina en lugar de asumir `'AR'` silenciosamente.
 * 3) Conserva compatibilidad con E.164 históricos sin `+` (ej. `59899123456`, `4520123456`, `4791234567`)
 *    y formatos locales/históricos argentinos inequívocos (`1144556677`, `011 15 4455-6677`, etc.).
 */
export function parsePhoneInputFlexible(
  rawInput: unknown,
  defaultCountry?: string | null
): ParsedPhoneResult {
  const explicitCountry = normalizePhoneCountryCode(defaultCountry) ?? undefined;
  const direct = parsePhoneInput(rawInput, explicitCountry);
  const cleaned = direct.cleanedInput;

  if (!cleaned) {
    return direct;
  }

  if (cleaned.startsWith('+') || cleaned.startsWith('00')) {
    return direct;
  }

  const digits = cleaned.replace(/\D/g, '');
  const asInternational =
    digits.length >= 10 && digits.length <= 15 && !digits.startsWith('0')
      ? parsePhoneInput(`+${digits}`)
      : null;

  if (explicitCountry) {
    if (direct.isValid) {
      if (
        explicitCountry === 'AR' &&
        !digits.startsWith('0') &&
        !digits.startsWith('54') &&
        !direct.isHistoricalInput &&
        digits.length === 11 &&
        digits.startsWith('9') &&
        asInternational?.isValid &&
        asInternational.countryCode &&
        asInternational.countryCode !== 'AR'
      ) {
        return {
          ...direct,
          status: 'invalid',
          isValid: false,
          isPossible: false,
          countryCode: null,
          callingCode: null,
          e164: null,
          nationalFormat: null,
          internationalFormat: null,
          canFormatWhatsapp: false,
          errorReason: 'invalid_country',
        };
      }
      return direct;
    }

    if (asInternational?.isValid) {
      return asInternational;
    }

    return direct;
  }

  const asArgentine = parsePhoneInput(rawInput, 'AR');

  if (
    asInternational?.isValid &&
    asArgentine.isValid &&
    asInternational.countryCode &&
    asInternational.countryCode !== 'AR'
  ) {
    return {
      ...direct,
      status: 'invalid',
      isValid: false,
      isPossible: false,
      countryCode: null,
      callingCode: null,
      e164: null,
      nationalNumber: null,
      nationalFormat: null,
      internationalFormat: null,
      displayValue: cleaned,
      isHistoricalInput: false,
      canFormatWhatsapp: false,
      errorReason: 'invalid_country',
    };
  }

  if (asInternational?.isValid) {
    return asInternational;
  }

  if (asArgentine.isValid) {
    return asArgentine;
  }

  return direct;
}

const EXAMPLE_NATIONAL_PLACEHOLDERS: Partial<Record<PhoneCountryCode, string>> = {
  AR: '11 5555-1234',
  UY: '99 123 456',
  CL: '9 8765 4321',
  BR: '11 91234-5678',
  PY: '981 123 456',
  BO: '712 34567',
  PE: '987 654 321',
  CO: '300 123 4567',
  EC: '99 123 4567',
  VE: '412 123 4567',
  MX: '55 1234 5678',
  US: '415 555 2671',
  CA: '416 555 0199',
  ES: '612 34 56 78',
  GB: '7400 123456',
  FR: '6 12 34 56 78',
  DE: '151 23456789',
  IT: '312 345 6789',
  PT: '912 345 678',
};

export function getExampleNationalPhonePlaceholder(
  countryCode?: string | null
): string {
  const normalized = normalizePhoneCountryCode(countryCode);
  if (!normalized) return 'Ej: +54 9 11 5555-1234';
  return EXAMPLE_NATIONAL_PLACEHOLDERS[normalized] || 'Número nacional';
}

/**
 * Cuando el usuario cambia manualmente de país en el selector y el input todavía
 * conserva un prefijo internacional explícito del país anterior (`+598 ...`),
 * remueve únicamente ese prefijo para preservar los dígitos nacionales intactos
 * y revalidar bajo el nuevo país sin conversiones silenciosas ni pérdida de dígitos.
 */
export function stripLeadingCountryCallingCode(
  rawInput: unknown,
  previousCountryCode?: string | null
): string {
  const cleaned = cleanRawPhoneInput(rawInput);
  if (!cleaned) return '';

  const isPlus = cleaned.startsWith('+');
  const isDoubleZero = cleaned.startsWith('00');
  if (!isPlus && !isDoubleZero) {
    return cleaned;
  }

  const detected = detectPhoneCountry(cleaned, previousCountryCode) ??
    normalizePhoneCountryCode(previousCountryCode);

  if (detected) {
    try {
      const parsed = parseWithSafeFallback(
        isDoubleZero ? `+${cleaned.slice(2).replace(/^[\s-]+/, '')}` : cleaned
      );
      if (parsed && parsed.nationalNumber) {
        return parsed.nationalNumber;
      }
    } catch {
      // Fallback below
    }
    try {
      const callingCode = getCountryCallingCode(detected);
      const withoutIntl = isPlus
        ? cleaned.slice(1).trimStart()
        : cleaned.slice(2).replace(/^[\s-]+/, '');
      if (withoutIntl.startsWith(callingCode)) {
        const remainder = withoutIntl.slice(callingCode.length).replace(/^[\s()-]+/, '');
        if (remainder) return remainder;
      }
    } catch {
      // Return cleaned below
    }
  }

  return cleaned;
}

function resolveStructuredErrorMessage(
  parsed: ParsedPhoneResult,
  countryCode: PhoneCountryCode | null
): string {
  if (parsed.errorReason === 'missing_area_code') {
    return 'Incluí el código de área completo antes del número.';
  }
  if (parsed.errorReason === 'too_long') {
    return 'El número tiene demasiados dígitos para el país seleccionado.';
  }
  if (parsed.errorReason === 'invalid_country') {
    return 'El código de país ingresado no es válido.';
  }
  if (parsed.status === 'incomplete' || parsed.errorReason === 'too_short') {
    return 'Faltan dígitos para completar el número telefónico.';
  }
  if (parsed.status === 'unparseable') {
    return 'Ingresá un número de teléfono válido.';
  }
  const countryName = countryCode
    ? getPhoneCountryOption(countryCode)?.nameEs || countryCode
    : null;
  return countryName
    ? `El número no es válido para ${countryName}.`
    : 'El número de teléfono no es válido.';
}

/**
 * Valida una entrada telefónica en formularios estructurados sin asumir `'AR'`
 * silenciosamente cuando falta contexto de país.
 */
export function validateStructuredPhoneInput(
  input: StructuredPhoneValidationInput
): StructuredPhoneValidationResult {
  const rawString = coerceSafeRawInput(input.rawInput);
  const cleaned = cleanRawPhoneInput(rawString);
  const enteredDigits = cleaned.replace(/\D/g, '');
  const selectedCountryCode = normalizePhoneCountryCode(input.countryCode);
  const contextCountry = resolveComplexPhoneCountryCode(input.complexContext);

  if (!cleaned) {
    const emptyParsed = parsePhoneInput('', selectedCountryCode ?? undefined);
    return {
      rawInput: rawString,
      cleanedInput: '',
      enteredDigits: '',
      selectedCountryCode,
      effectiveCountryCode: selectedCountryCode ?? contextCountry,
      callingCode: (selectedCountryCode ?? contextCountry)
        ? getCountryCallingCode((selectedCountryCode ?? contextCountry)!)
        : null,
      normalizedE164: null,
      nationalFormatted: null,
      internationalFormatted: null,
      status: 'empty',
      isValid: false,
      isPossible: false,
      isAmbiguous: false,
      isHistoricalInput: false,
      errorMessage: null,
      parsed: emptyParsed,
    };
  }

  if (!enteredDigits) {
    const unparseable = parsePhoneInput(cleaned, selectedCountryCode ?? undefined);
    return {
      rawInput: rawString,
      cleanedInput: cleaned,
      enteredDigits: '',
      selectedCountryCode,
      effectiveCountryCode: selectedCountryCode ?? contextCountry,
      callingCode: (selectedCountryCode ?? contextCountry)
        ? getCountryCallingCode((selectedCountryCode ?? contextCountry)!)
        : null,
      normalizedE164: null,
      nationalFormatted: null,
      internationalFormatted: null,
      status: 'unparseable',
      isValid: false,
      isPossible: false,
      isAmbiguous: false,
      isHistoricalInput: false,
      errorMessage: 'Ingresá un número de teléfono válido.',
      parsed: unparseable,
    };
  }

  const hasExplicitIntlPrefix = cleaned.startsWith('+') || cleaned.startsWith('00');

  if (hasExplicitIntlPrefix) {
    const parsed = parsePhoneInput(cleaned, selectedCountryCode ?? undefined);
    const effective = parsed.countryCode ?? selectedCountryCode;
    return {
      rawInput: rawString,
      cleanedInput: cleaned,
      enteredDigits,
      selectedCountryCode,
      effectiveCountryCode: effective,
      callingCode:
        parsed.callingCode ??
        (effective ? getCountryCallingCode(effective) : null),
      normalizedE164: parsed.isValid ? parsed.e164 : null,
      nationalFormatted: parsed.nationalFormat,
      internationalFormatted: parsed.internationalFormat,
      status: parsed.status as StructuredPhoneStatus,
      isValid: parsed.isValid,
      isPossible: parsed.isPossible,
      isAmbiguous: false,
      isHistoricalInput: parsed.isHistoricalInput || Boolean(input.isHistoricalValue && !parsed.isValid),
      errorMessage: parsed.isValid ? null : resolveStructuredErrorMessage(parsed, effective),
      parsed,
    };
  }

  const effectiveCountryCode = selectedCountryCode ?? contextCountry;

  if (!effectiveCountryCode) {
    const unparsed = parsePhoneInput(cleaned, undefined);
    const matchesAnotherIntl =
      enteredDigits.length >= 10 &&
      enteredDigits.length <= 15 &&
      !enteredDigits.startsWith('0') &&
      parsePhoneInput(`+${enteredDigits}`).isValid;

    return {
      rawInput: rawString,
      cleanedInput: cleaned,
      enteredDigits,
      selectedCountryCode: null,
      effectiveCountryCode: null,
      callingCode: null,
      normalizedE164: null,
      nationalFormatted: null,
      internationalFormatted: null,
      status: matchesAnotherIntl ? 'ambiguous' : 'needs_country',
      isValid: false,
      isPossible: false,
      isAmbiguous: true,
      isHistoricalInput: Boolean(input.isHistoricalValue),
      errorMessage: matchesAnotherIntl
        ? 'El número sin código (+) es ambiguo: seleccioná el país o agregá el prefijo internacional.'
        : 'Seleccioná el país del teléfono o ingresalo con prefijo internacional (+).',
      parsed: unparsed,
    };
  }

  const parsed = parsePhoneInput(cleaned, effectiveCountryCode);
  if (parsed.isValid) {
    return {
      rawInput: rawString,
      cleanedInput: cleaned,
      enteredDigits,
      selectedCountryCode,
      effectiveCountryCode: parsed.countryCode ?? effectiveCountryCode,
      callingCode:
        parsed.callingCode ?? getCountryCallingCode(effectiveCountryCode),
      normalizedE164: parsed.e164,
      nationalFormatted: parsed.nationalFormat,
      internationalFormatted: parsed.internationalFormat,
      status: 'valid',
      isValid: true,
      isPossible: true,
      isAmbiguous: false,
      isHistoricalInput: parsed.isHistoricalInput,
      errorMessage: null,
      parsed,
    };
  }

  const matchesDifferentCountryAsIntl =
    enteredDigits.length >= 10 &&
    enteredDigits.length <= 15 &&
    !enteredDigits.startsWith('0') &&
    (() => {
      const intlCandidate = parsePhoneInput(`+${enteredDigits}`);
      return Boolean(
        intlCandidate.isValid &&
          intlCandidate.countryCode &&
          intlCandidate.countryCode !== effectiveCountryCode
      );
    })();

  const effectiveName =
    getPhoneCountryOption(effectiveCountryCode)?.nameEs || effectiveCountryCode;

  return {
    rawInput: rawString,
    cleanedInput: cleaned,
    enteredDigits,
    selectedCountryCode,
    effectiveCountryCode,
    callingCode: getCountryCallingCode(effectiveCountryCode),
    normalizedE164: null,
    nationalFormatted: parsed.nationalFormat,
    internationalFormatted: parsed.internationalFormat,
    status: matchesDifferentCountryAsIntl
      ? 'ambiguous'
      : (parsed.status as StructuredPhoneStatus),
    isValid: false,
    isPossible: parsed.isPossible,
    isAmbiguous: matchesDifferentCountryAsIntl,
    isHistoricalInput:
      parsed.isHistoricalInput || Boolean(input.isHistoricalValue),
    errorMessage: matchesDifferentCountryAsIntl
      ? `El número no coincide con ${effectiveName}. Si incluye código de otro país, seleccioná ese país o agregá "+".`
      : resolveStructuredErrorMessage(parsed, effectiveCountryCode),
    parsed,
  };
}

