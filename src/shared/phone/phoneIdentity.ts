import {
  normalizePhoneCountryCode,
  parsePhoneInput,
  parsePhoneInputFlexible,
} from './phoneEngine';
import type {
  CollaboratorPhoneRole,
  PhoneComparisonResult,
  PhoneCountryCode,
  PhoneDomain,
  PhoneDomainContext,
  PhoneIdentityDescriptor,
} from './types';

function normalizeComplexId(complexId: unknown): string | null {
  if (typeof complexId !== 'string') return null;
  const trimmed = complexId.trim();
  return trimmed ? trimmed : null;
}

function toArgentineCanonicalMatchingDigits(nationalNumber: string | null): string {
  const digits = String(nationalNumber || '').replace(/\D/g, '');
  if (!digits) return '';
  if (digits.length === 11 && digits.startsWith('9')) {
    return digits.slice(1);
  }
  return digits;
}

/**
 * Calcula la clave normalizada para matching de registros históricos y actuales:
 * - Para Argentina (`AR`), preserva la clave canónica de 10 dígitos sin `54`/`9`/`0`/`15`
 *   compatible con `users`, `complex_user_directory`, `bookings` y `operations`.
 * - Para cualquier otro país, preserva el número internacional completo sin `+` (`<prefijoPais><numero>`),
 *   evitando colisiones entre países y eliminando por completo heurísticas argentinas sobre extranjeros.
 * - Cuando no se recibe `countryCode` explícito, no fuerza `'AR'` ante entradas ambiguas.
 */
export function normalizePhoneMatchingKey(
  rawPhone?: string | null,
  options: { countryCode?: string | null } = {}
): string {
  if (!rawPhone || typeof rawPhone !== 'string') return '';
  const explicitCountry = normalizePhoneCountryCode(options.countryCode) ?? undefined;
  const parsed = parsePhoneInputFlexible(rawPhone, explicitCountry);
  if (!parsed.isValid || !parsed.e164) {
    return '';
  }

  if (parsed.countryCode === 'AR') {
    const arDigits = toArgentineCanonicalMatchingDigits(parsed.nationalNumber);
    return arDigits.length >= 7 ? arDigits : '';
  }

  return parsed.e164.slice(1);
}

/**
 * Construye variantes acotadas para consultas `phone` en Firestore (límite máximo 6),
 * preservando compatibilidad histórica sin anteponer `+549`/`549`/`+54`/`54` a números extranjeros.
 *
 * Nota de diseño sobre cobertura:
 * Firestore limita `where('phone', '==', ...)` secuenciales; aquí se priorizan las 6 formas
 * con mayor probabilidad histórica (`trimmed`, `normalized`, `+549...`, `549...`, `+54...`, `54...`),
 * mientras que las consultas de directorio usan `lookupKeys` canónicas sin depender de variantes textuales.
 */
export function buildInternationalPhoneQueryVariants(
  rawPhone?: string | null,
  options: { countryCode?: string | null } = {}
): {
  trimmed: string;
  normalized: string;
  countryCode: PhoneCountryCode | null;
  variants: string[];
} {
  const trimmed = typeof rawPhone === 'string' ? rawPhone.trim() : '';
  const explicitCountry = normalizePhoneCountryCode(options.countryCode) ?? undefined;
  const parsed = trimmed ? parsePhoneInputFlexible(trimmed, explicitCountry) : null;
  const normalized = normalizePhoneMatchingKey(trimmed, { countryCode: explicitCountry });

  const candidates: string[] = [];
  const pushUnique = (val?: string | null) => {
    const clean = typeof val === 'string' ? val.trim() : '';
    if (clean && !candidates.includes(clean)) {
      candidates.push(clean);
    }
  };

  if (trimmed) pushUnique(trimmed);

  if (parsed?.isValid && parsed.e164) {
    if (parsed.countryCode === 'AR' && normalized) {
      pushUnique(normalized);
      pushUnique(`+549${normalized}`);
      pushUnique(`549${normalized}`);
      pushUnique(`+54${normalized}`);
      pushUnique(`54${normalized}`);
      pushUnique(parsed.e164);
      pushUnique(parsed.e164.slice(1));
      pushUnique(parsed.nationalFormat);
    } else {
      pushUnique(parsed.e164);
      pushUnique(parsed.e164.slice(1));
      pushUnique(parsed.internationalFormat);
      pushUnique(parsed.nationalFormat);
      if (parsed.nationalNumber && parsed.nationalNumber.length >= 7) {
        pushUnique(parsed.nationalNumber);
      }
    }
  } else if (normalized) {
    pushUnique(normalized);
  }

  return {
    trimmed,
    normalized,
    countryCode: parsed?.isValid ? parsed.countryCode : null,
    variants: candidates.slice(0, 6),
  };
}

/**
 * Genera variantes numéricas seguras para `searchTerms` del directorio por complejo,
 * sin inyectar prefijos `54`/`549` sobre teléfonos extranjeros.
 */
export function buildInternationalPhoneSearchTokens(params: {
  phone?: string | null;
  normalizedPhone?: string | null;
  countryCode?: string | null;
}): {
  normPhone: string;
  phoneVariants: string[];
} {
  const explicitCountry = normalizePhoneCountryCode(params.countryCode) ?? undefined;
  const rawDigits = String(params.phone || '').replace(/\D/g, '');
  const sourceValue = params.normalizedPhone || params.phone || '';
  const parsed = parsePhoneInputFlexible(sourceValue, explicitCountry);
  const normPhone = normalizePhoneMatchingKey(sourceValue, {
    countryCode: explicitCountry,
  });

  const phoneVariants = new Set<string>();
  if (rawDigits.length >= 3) phoneVariants.add(rawDigits);
  if (normPhone.length >= 3) phoneVariants.add(normPhone);

  if (parsed.isValid && parsed.e164) {
    const e164Digits = parsed.e164.slice(1);
    if (e164Digits.length >= 3) phoneVariants.add(e164Digits);

    if (parsed.countryCode === 'AR' && normPhone.length >= 8) {
      phoneVariants.add(`549${normPhone}`);
      phoneVariants.add(`54${normPhone}`);
    } else if (parsed.nationalNumber && parsed.nationalNumber.length >= 3) {
      phoneVariants.add(parsed.nationalNumber);
    }
  }

  return {
    normPhone,
    phoneVariants: Array.from(phoneVariants),
  };
}

/**
 * Resuelve tokens candidatos de búsqueda numérica respetando prefijos internacionales
 * y aplicando limpieza histórica argentina `0`/`15` únicamente cuando corresponde a Argentina.
 */
export function resolvePhoneSearchQueryCandidates(
  rawSearch: string,
  options: { countryCode?: string | null } = {}
): {
  isPhoneSearch: boolean;
  digitsOnly: string;
  normPhoneDigits: string;
  queryToken: string | null;
  candidates: string[];
} {
  const rawLower = String(rawSearch || '').trim().toLowerCase();
  const digitsOnly = rawLower.replace(/\D/g, '');
  const explicitCountry = normalizePhoneCountryCode(options.countryCode) ?? undefined;
  const isPhoneSearch =
    digitsOnly.length >= 3 && /^[+\d\s\-().]+$/.test(rawLower);

  if (!isPhoneSearch) {
    return {
      isPhoneSearch: false,
      digitsOnly,
      normPhoneDigits: '',
      queryToken: null,
      candidates: [],
    };
  }

  const parsed = parsePhoneInputFlexible(rawLower, explicitCountry);
  const normPhoneDigits = normalizePhoneMatchingKey(rawLower, {
    countryCode: explicitCountry,
  });

  const candidates = new Set<string>();
  const addCandidate = (token?: string | null) => {
    const clean = String(token || '').replace(/\D/g, '').slice(0, 15);
    if (clean.length >= 3) candidates.add(clean);
  };

  addCandidate(normPhoneDigits);
  addCandidate(digitsOnly);

  const isForeignInternational = Boolean(
    parsed.isValid && parsed.countryCode && parsed.countryCode !== 'AR'
  );
  const startsWithExplicitNonArIntl =
    (rawLower.startsWith('+') && !rawLower.startsWith('+54')) ||
    (rawLower.startsWith('00') && !rawLower.startsWith('0054'));
  const unprefixedIntlProbe =
    !explicitCountry && digitsOnly.length >= 10 && !digitsOnly.startsWith('0')
      ? parsePhoneInput(`+${digitsOnly}`)
      : null;
  const isUnprefixedForeignCandidate = Boolean(
    unprefixedIntlProbe?.isValid &&
      unprefixedIntlProbe.countryCode &&
      unprefixedIntlProbe.countryCode !== 'AR'
  );

  const shouldApplyArgentineSearchHeuristics =
    !isForeignInternational &&
    !startsWithExplicitNonArIntl &&
    !isUnprefixedForeignCandidate &&
    (explicitCountry === 'AR' ||
      (!explicitCountry && (parsed.countryCode === 'AR' || !parsed.isValid)));

  if (shouldApplyArgentineSearchHeuristics) {
    const strippedZero = digitsOnly.replace(/^0+/, '');
    if (strippedZero.length >= 3) addCandidate(strippedZero);
    const strippedAr15 = strippedZero.replace(/^(\d{2,4})15(\d{6,8})$/, '$1$2');
    if (strippedAr15.length >= 3) addCandidate(strippedAr15);
  } else if (parsed.isValid && parsed.nationalNumber) {
    addCandidate(parsed.nationalNumber);
  }

  const primaryToken =
    normPhoneDigits.length >= 3
      ? normPhoneDigits.slice(0, 15)
      : digitsOnly.slice(0, 15);
  addCandidate(primaryToken);

  return {
    isPhoneSearch: true,
    digitsOnly,
    normPhoneDigits,
    queryToken: primaryToken || null,
    candidates: Array.from(candidates).slice(0, 10),
  };
}

/**
 * Todos los roles de colaboradores (owner, manager y staff) comparten el mismo
 * concepto de teléfono personal.
 */
export function resolveCollaboratorPhoneDomain(
  _role?: CollaboratorPhoneRole
): 'personal' {
  return 'personal';
}

/**
 * Reglas explícitas de aislamiento por dominio.
 * Los jugadores permanecen estrictamente aislados por `complexId` y sin deduplicación global.
 */
export function getPhoneDomainIsolationPolicy(domain: PhoneDomain): {
  domain: PhoneDomain;
  isolatedByComplexId: boolean;
  allowsGlobalDeduplication: false;
} {
  return {
    domain,
    isolatedByComplexId: domain === 'player',
    allowsGlobalDeduplication: false,
  };
}

/**
 * Construye una clave de representación pura aislada por dominio y complejo cuando corresponde.
 * Nunca crea identidad global para jugadores entre complejos distintos.
 */
export function buildScopedPhoneIdentityKey(
  e164: string | null | undefined,
  context: PhoneDomainContext
): string | null {
  if (typeof e164 !== 'string' || !e164.startsWith('+')) return null;

  if (context.domain === 'player') {
    const complexId = normalizeComplexId(context.complexId);
    if (!complexId) return null;
    return `player:${complexId}:${e164}`;
  }

  if (context.domain === 'commercial') {
    const complexId = normalizeComplexId(context.complexId);
    return complexId ? `commercial:${complexId}:${e164}` : `commercial:${e164}`;
  }

  const collaboratorUid =
    typeof context.collaboratorUid === 'string' && context.collaboratorUid.trim()
      ? context.collaboratorUid.trim()
      : null;

  return collaboratorUid
    ? `personal:${collaboratorUid}:${e164}`
    : `personal:${e164}`;
}

export function buildPhoneIdentityDescriptor(
  rawPhone: unknown,
  context: PhoneDomainContext,
  countryCode?: string | null
): PhoneIdentityDescriptor {
  const parsed = parsePhoneInput(rawPhone, countryCode);
  const policy = getPhoneDomainIsolationPolicy(context.domain);
  const complexId =
    context.domain === 'player' || context.domain === 'commercial'
      ? normalizeComplexId(context.complexId)
      : null;

  const validE164 = parsed.isValid ? parsed.e164 : null;
  const scopedIdentityKey = buildScopedPhoneIdentityKey(validE164, context);

  return {
    domain: context.domain,
    collaboratorRole: context.domain === 'personal' ? context.role : undefined,
    complexId,
    isolatedByComplexId: policy.isolatedByComplexId,
    allowsGlobalDeduplication: policy.allowsGlobalDeduplication,
    isValid: parsed.isValid,
    countryCode: parsed.countryCode,
    e164: validE164,
    nationalFormat: parsed.nationalFormat,
    internationalFormat: parsed.internationalFormat,
    displayValue: parsed.displayValue,
    scopedIdentityKey,
  };
}

/**
 * Compara dos números puros por equivalencia E.164 sin depender de heurísticas locales
 * ni asumir identidad global entre complejos.
 */
export function arePhonesEquivalent(
  rawPhoneA: unknown,
  rawPhoneB: unknown,
  options: {
    countryCodeA?: string | null;
    countryCodeB?: string | null;
  } = {}
): boolean {
  const parsedA = parsePhoneInput(rawPhoneA, options.countryCodeA);
  const parsedB = parsePhoneInput(
    rawPhoneB,
    options.countryCodeB ?? options.countryCodeA
  );
  return Boolean(parsedA.isValid && parsedB.isValid && parsedA.e164 && parsedA.e164 === parsedB.e164);
}

/**
 * Compara dos teléfonos considerando el aislamiento estricto de dominio y complejo.
 * Dos jugadores en complejos distintos con el mismo E.164 tienen `sameNormalizedNumber: true`
 * pero `sameComplexScope: false` y `equivalentInScope: false`.
 */
export function comparePhonesInDomain(
  inputA: {
    phone: unknown;
    context: PhoneDomainContext;
    countryCode?: string | null;
  },
  inputB: {
    phone: unknown;
    context: PhoneDomainContext;
    countryCode?: string | null;
  }
): PhoneComparisonResult {
  const descA = buildPhoneIdentityDescriptor(
    inputA.phone,
    inputA.context,
    inputA.countryCode
  );
  const descB = buildPhoneIdentityDescriptor(
    inputB.phone,
    inputB.context,
    inputB.countryCode
  );

  const sameNormalizedNumber = Boolean(
    descA.isValid && descB.isValid && descA.e164 && descA.e164 === descB.e164
  );
  const sameDomain = descA.domain === descB.domain;

  let sameComplexScope = false;
  if (sameDomain) {
    if (descA.domain === 'player') {
      sameComplexScope = Boolean(
        descA.complexId && descB.complexId && descA.complexId === descB.complexId
      );
    } else if (descA.domain === 'commercial') {
      sameComplexScope =
        descA.complexId === descB.complexId &&
        Boolean(descA.complexId || (!descA.complexId && !descB.complexId));
    } else {
      sameComplexScope = true;
    }
  }

  return {
    sameNormalizedNumber,
    sameDomain,
    sameComplexScope,
    equivalentInScope: sameNormalizedNumber && sameDomain && sameComplexScope,
    e164A: descA.e164,
    e164B: descB.e164,
  };
}
