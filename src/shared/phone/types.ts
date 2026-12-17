import type { CountryCode } from 'libphonenumber-js/min';

/**
 * Código ISO 3166-1 alpha-2 soportado por el motor telefónico internacional.
 */
export type PhoneCountryCode = CountryCode;

/**
 * Dominios funcionales de telefonía en Jogo.
 * Comparten el mismo motor de validación/formateo, pero no comparten identidad ni almacenamiento.
 */
export type PhoneDomain = 'personal' | 'player' | 'commercial';

/**
 * Roles de colaboradores que comparten el dominio de teléfono personal.
 */
export type CollaboratorPhoneRole = 'owner' | 'manager' | 'staff';

/**
 * Contexto explícito de aislamiento de dominio telefónico.
 * - `personal`: colaboradores (owner, manager, staff).
 * - `player`: jugadores aislados estrictamente por `complexId` (sin deduplicación global).
 * - `commercial`: teléfono comercial del complejo.
 */
export type PhoneDomainContext =
  | {
      domain: 'personal';
      collaboratorUid?: string;
      role?: CollaboratorPhoneRole;
    }
  | {
      domain: 'player';
      complexId: string;
      playerId?: string;
    }
  | {
      domain: 'commercial';
      complexId?: string;
    };

export interface CountryCatalogOption {
  countryCode: PhoneCountryCode;
  nameEs: string;
  nameEn: string;
  searchName: string;
  searchNameEn: string;
  callingCode: string;
  dialPrefix: string;
  flagEmoji: string;
  priority: number;
}

export type PhoneValidationStatus =
  | 'empty'
  | 'valid'
  | 'incomplete'
  | 'invalid'
  | 'unparseable';

export type PhoneNumberCategory =
  | 'mobile'
  | 'fixed_line'
  | 'fixed_line_or_mobile'
  | 'unknown';

export type PhoneParseErrorReason =
  | 'empty'
  | 'too_short'
  | 'too_long'
  | 'invalid_country'
  | 'invalid_number'
  | 'missing_area_code'
  | 'unparseable';

export interface ParsedPhoneResult {
  rawInput: string;
  cleanedInput: string;
  status: PhoneValidationStatus;
  isValid: boolean;
  isPossible: boolean;
  countryCode: PhoneCountryCode | null;
  callingCode: string | null;
  e164: string | null;
  nationalNumber: string | null;
  nationalFormat: string | null;
  internationalFormat: string | null;
  displayValue: string;
  numberType: PhoneNumberCategory;
  isHistoricalInput: boolean;
  canFormatWhatsapp: boolean;
  errorReason?: PhoneParseErrorReason;
}

export interface PhoneDisplayOptions {
  countryCode?: string | null;
  viewerCountryCode?: string | null;
  preferNationalForSameCountry?: boolean;
  fallback?: string;
}

export interface DefaultCountryResolutionInput {
  explicitCountryCode?: string | null;
  existingPhone?: string | null;
  existingPhoneCountryCode?: string | null;
  complexCountryCode?: string | null;
  timeZone?: string | null;
  browserLanguage?: string | null;
}

export type DefaultCountryResolutionSource =
  | 'explicit_selection'
  | 'existing_phone'
  | 'complex_country_code'
  | 'time_zone'
  | 'browser_language'
  | 'fallback_ar';

export interface DefaultCountryResolutionResult {
  countryCode: PhoneCountryCode;
  source: DefaultCountryResolutionSource;
}

export interface WhatsappLinkInput {
  phone: string | null | undefined;
  countryCode?: string | null;
  message?: string | null;
}

export interface WhatsappLinkResult {
  ok: boolean;
  url: string | null;
  e164: string | null;
  whatsappDigits: string | null;
  countryCode: PhoneCountryCode | null;
  reason?: 'empty_phone' | 'invalid_phone';
}

export interface PhoneIdentityDescriptor {
  domain: PhoneDomain;
  collaboratorRole?: CollaboratorPhoneRole;
  complexId: string | null;
  isolatedByComplexId: boolean;
  allowsGlobalDeduplication: boolean;
  isValid: boolean;
  countryCode: PhoneCountryCode | null;
  e164: string | null;
  nationalFormat: string | null;
  internationalFormat: string | null;
  displayValue: string;
  scopedIdentityKey: string | null;
}

export interface PhoneComparisonResult {
  sameNormalizedNumber: boolean;
  sameDomain: boolean;
  sameComplexScope: boolean;
  equivalentInScope: boolean;
  e164A: string | null;
  e164B: string | null;
}

export type StructuredPhoneStatus =
  | 'empty'
  | 'valid'
  | 'incomplete'
  | 'invalid'
  | 'ambiguous'
  | 'needs_country'
  | 'unparseable';

export interface InitialPhoneCountryInput {
  explicitCountryCode?: string | null;
  existingPhone?: string | null;
  existingPhoneCountryCode?: string | null;
  complexContext?: unknown;
}

export interface StructuredPhoneValidationInput {
  rawInput: unknown;
  countryCode?: string | null;
  complexContext?: unknown;
  isHistoricalValue?: boolean;
}

export interface StructuredPhoneValidationResult {
  rawInput: string;
  cleanedInput: string;
  enteredDigits: string;
  selectedCountryCode: PhoneCountryCode | null;
  effectiveCountryCode: PhoneCountryCode | null;
  callingCode: string | null;
  normalizedE164: string | null;
  nationalFormatted: string | null;
  internationalFormatted: string | null;
  status: StructuredPhoneStatus;
  isValid: boolean;
  isPossible: boolean;
  isAmbiguous: boolean;
  isHistoricalInput: boolean;
  errorMessage: string | null;
  parsed: ParsedPhoneResult;
}

