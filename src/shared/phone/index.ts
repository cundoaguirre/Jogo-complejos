export type {
  CollaboratorPhoneRole,
  CountryCatalogOption,
  DefaultCountryResolutionInput,
  DefaultCountryResolutionResult,
  DefaultCountryResolutionSource,
  InitialPhoneCountryInput,
  ParsedPhoneResult,
  PhoneComparisonResult,
  PhoneCountryCode,
  PhoneDisplayOptions,
  PhoneDomain,
  PhoneDomainContext,
  PhoneIdentityDescriptor,
  PhoneNumberCategory,
  PhoneParseErrorReason,
  PhoneValidationStatus,
  StructuredPhoneStatus,
  StructuredPhoneValidationInput,
  StructuredPhoneValidationResult,
  WhatsappLinkInput,
  WhatsappLinkResult,
} from './types';

export {
  FALLBACK_PHONE_COUNTRY,
  countryCodeToFlagEmoji,
  foldSearchText,
  getPhoneCountryCatalog,
  getPhoneCountryOption,
  isSupportedPhoneCountry,
  normalizePhoneCountryCode,
  resolveComplexPhoneCountryCode,
  resolveCountryFromLocale,
  resolveCountryFromTimeZone,
  resolveDefaultPhoneCountry,
  resolveInitialPhoneCountry,
  searchPhoneCountryCatalog,
} from './countryCatalog';

export {
  cleanRawPhoneInput,
  detectPhoneCountry,
  formatPartialPhoneInput,
  formatPhoneForDisplay,
  getExampleNationalPhonePlaceholder,
  isValidInternationalPhone,
  parsePhoneInput,
  parsePhoneInputFlexible,
  stripLeadingCountryCallingCode,
  toE164Phone,
  toNationalPhone,
  validateStructuredPhoneInput,
} from './phoneEngine';

export {
  buildWhatsappLink,
  buildWhatsappUrl,
  isWhatsappCallablePhone,
  resolveWhatsappDigits,
} from './phoneWhatsapp';

export {
  arePhonesEquivalent,
  buildInternationalPhoneQueryVariants,
  buildInternationalPhoneSearchTokens,
  buildPhoneIdentityDescriptor,
  buildScopedPhoneIdentityKey,
  comparePhonesInDomain,
  getPhoneDomainIsolationPolicy,
  normalizePhoneMatchingKey,
  resolveCollaboratorPhoneDomain,
  resolvePhoneSearchQueryCandidates,
} from './phoneIdentity';
