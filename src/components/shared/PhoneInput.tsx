import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  CheckCircle2,
  ChevronDown,
  Globe,
  History,
  Search,
} from 'lucide-react';
import {
  cleanRawPhoneInput,
  detectPhoneCountry,
  formatPartialPhoneInput,
  getExampleNationalPhonePlaceholder,
  getPhoneCountryCatalog,
  getPhoneCountryOption,
  normalizePhoneCountryCode,
  resolveInitialPhoneCountry,
  searchPhoneCountryCatalog,
  stripLeadingCountryCallingCode,
  validateStructuredPhoneInput,
  type CountryCatalogOption,
  type PhoneCountryCode,
  type StructuredPhoneValidationResult,
} from '../../shared/phone';

export interface PhoneInputChangeMeta {
  countryCode: PhoneCountryCode | null;
  validation: StructuredPhoneValidationResult;
  e164: string | null;
}

export interface PhoneInputCountryChangeMeta {
  nextValue: string;
  validation: StructuredPhoneValidationResult;
}

export interface PhoneInputProps {
  id?: string;
  name?: string;
  value: string;
  countryCode?: string | null;
  complexContext?: unknown;
  onChange: (nextValue: string, meta: PhoneInputChangeMeta) => void;
  onCountryChange?: (
    nextCountryCode: PhoneCountryCode,
    meta: PhoneInputCountryChangeMeta
  ) => void;
  placeholder?: string;
  disabled?: boolean;
  readOnly?: boolean;
  error?: string | null;
  isHistoricalValue?: boolean;
  historicalDirty?: boolean;
  variant?: 'onboarding' | 'onboardingMinimal' | 'invite' | 'modal';
  compact?: boolean;
  autoComplete?: string;
  ariaLabel?: string;
  className?: string;
}

const VARIANT_CONTAINER_CLASSES: Record<
  NonNullable<PhoneInputProps['variant']>,
  {
    wrapper: string;
    button: string;
    input: string;
    dropdown: string;
  }
> = {
  onboarding: {
    wrapper: 'rounded-2xl border bg-[#F9FAFB]',
    button:
      'min-h-[48px] px-3 border-r border-[#D5DAE2] text-[#111827] hover:bg-gray-100/80 rounded-l-2xl',
    input:
      'min-h-[48px] px-3.5 py-2.5 text-sm text-[#111827] placeholder:text-[#9CA3AF] rounded-r-2xl',
    dropdown: 'bg-white border-gray-200 text-[#111827]',
  },
  onboardingMinimal: {
    wrapper: 'rounded-[10px] border bg-[#F4F5F7]',
    button:
      'h-[50px] px-3 border-r-[4px] border-white text-[#545454] hover:bg-black/[0.03] rounded-l-[10px]',
    input:
      'h-[50px] px-3.5 py-2 text-[12px] font-normal text-[#545454] placeholder:text-[#A3A3A3] rounded-r-[10px]',
    dropdown: 'bg-white border-gray-200 text-[#545454]',
  },
  invite: {
    wrapper: 'rounded-2xl border bg-[#F9FAFB]',
    button:
      'min-h-[44px] px-3 border-r border-[#D5DAE2] text-[#111827] hover:bg-gray-100/80 rounded-l-2xl',
    input:
      'min-h-[44px] px-3.5 py-2 text-sm text-[#111827] placeholder:text-[#9CA3AF] rounded-r-2xl',
    dropdown: 'bg-white border-gray-200 text-[#111827]',
  },
  modal: {
    wrapper:
      'rounded-xl border bg-slate-50 dark:bg-slate-800/80',
    button:
      'min-h-[44px] px-3 border-r border-gray-200 dark:border-slate-700 text-gray-800 dark:text-slate-100 hover:bg-slate-100 dark:hover:bg-slate-700/60 rounded-l-xl',
    input:
      'min-h-[44px] px-3 py-2 text-sm text-gray-900 dark:text-slate-100 placeholder:text-gray-400 dark:placeholder:text-slate-500 rounded-r-xl',
    dropdown:
      'bg-white dark:bg-slate-900 border-gray-200 dark:border-slate-700 text-gray-900 dark:text-slate-100',
  },
};

export const PhoneInput: React.FC<PhoneInputProps> = ({
  id,
  name,
  value,
  countryCode: controlledCountryCode,
  complexContext,
  onChange,
  onCountryChange,
  placeholder,
  disabled = false,
  readOnly = false,
  error = null,
  isHistoricalValue = false,
  historicalDirty = false,
  variant = 'onboarding',
  compact = false,
  autoComplete = 'tel',
  ariaLabel,
  className = '',
}) => {
  const containerRef = useRef<HTMLDivElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const lastValueRef = useRef<string>(value);

  const [internalCountry, setInternalCountry] = useState<PhoneCountryCode | null>(
    () =>
      resolveInitialPhoneCountry({
        explicitCountryCode: controlledCountryCode,
        existingPhone: value,
        complexContext,
      })
  );
  const [isDropdownOpen, setIsDropdownOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [hasBlurred, setHasBlurred] = useState(false);

  const normalizedControlledCountry = useMemo(
    () => normalizePhoneCountryCode(controlledCountryCode),
    [controlledCountryCode]
  );

  // Sincronizar país cuando cambia el prop explícito o el contexto del complejo
  useEffect(() => {
    if (normalizedControlledCountry) {
      setInternalCountry(normalizedControlledCountry);
      return;
    }
    const inferred = resolveInitialPhoneCountry({
      existingPhone: value,
      complexContext,
    });
    if (inferred) {
      setInternalCountry((prev) => prev ?? inferred);
    }
  }, [normalizedControlledCountry, complexContext, value]);

  // Detectar país si el valor cambia externamente con prefijo internacional
  useEffect(() => {
    lastValueRef.current = value;
    const cleaned = cleanRawPhoneInput(value);
    if (cleaned.startsWith('+') || cleaned.startsWith('00')) {
      const detected = detectPhoneCountry(cleaned, internalCountry);
      if (detected && !normalizedControlledCountry) {
        setInternalCountry(detected);
      }
    }
  }, [value, internalCountry, normalizedControlledCountry]);

  const effectiveSelectedCountry =
    normalizedControlledCountry ?? internalCountry;

  const selectedOption = useMemo<CountryCatalogOption | null>(
    () =>
      effectiveSelectedCountry
        ? getPhoneCountryOption(effectiveSelectedCountry)
        : null,
    [effectiveSelectedCountry]
  );

  const filteredCountries = useMemo(
    () =>
      searchQuery.trim()
        ? searchPhoneCountryCatalog(searchQuery)
        : getPhoneCountryCatalog(),
    [searchQuery]
  );

  const validation = useMemo(
    () =>
      validateStructuredPhoneInput({
        rawInput: value,
        countryCode: effectiveSelectedCountry,
        complexContext,
        isHistoricalValue,
      }),
    [value, effectiveSelectedCountry, complexContext, isHistoricalValue]
  );

  useEffect(() => {
    if (!isDropdownOpen) return;

    const handleOutside = (event: MouseEvent | TouchEvent) => {
      if (
        containerRef.current &&
        !containerRef.current.contains(event.target as Node)
      ) {
        setIsDropdownOpen(false);
        setSearchQuery('');
      }
    };

    const handleEscape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setIsDropdownOpen(false);
        setSearchQuery('');
      }
    };

    document.addEventListener('mousedown', handleOutside);
    document.addEventListener('touchstart', handleOutside);
    document.addEventListener('keydown', handleEscape);
    return () => {
      document.removeEventListener('mousedown', handleOutside);
      document.removeEventListener('touchstart', handleOutside);
      document.removeEventListener('keydown', handleEscape);
    };
  }, [isDropdownOpen]);

  useEffect(() => {
    if (isDropdownOpen) {
      const timer = setTimeout(() => {
        searchInputRef.current?.focus();
      }, 20);
      return () => clearTimeout(timer);
    }
  }, [isDropdownOpen]);

  const handleInputChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const rawTyped = e.target.value;
    const previousValue = lastValueRef.current || '';
    const cleaned = cleanRawPhoneInput(rawTyped);

    let nextCountry = effectiveSelectedCountry;
    if (cleaned.startsWith('+') || cleaned.startsWith('00')) {
      const detected = detectPhoneCountry(cleaned, nextCountry);
      if (detected) {
        nextCountry = detected;
        setInternalCountry(detected);
      }
    }

    const oldDigits = previousValue.replace(/\D/g, '');
    const newDigits = rawTyped.replace(/\D/g, '');
    const shouldFormatPartial =
      Boolean(cleaned) &&
      (newDigits.length > oldDigits.length ||
        (rawTyped.length >= previousValue.length && newDigits.length > 0)) &&
      !/[a-zA-Z]/.test(cleaned);

    let nextDisplayValue = rawTyped;
    if (!cleaned) {
      nextDisplayValue = '';
    } else if (shouldFormatPartial) {
      const formatted = formatPartialPhoneInput(cleaned, nextCountry);
      if (formatted && formatted.replace(/\D/g, '') === newDigits) {
        nextDisplayValue = formatted;
      }
    }

    lastValueRef.current = nextDisplayValue;
    const nextValidation = validateStructuredPhoneInput({
      rawInput: nextDisplayValue,
      countryCode: nextCountry,
      complexContext,
      isHistoricalValue: isHistoricalValue && !historicalDirty,
    });

    onChange(nextDisplayValue, {
      countryCode: nextCountry,
      validation: nextValidation,
      e164: nextValidation.normalizedE164,
    });
  };

  const handleCountrySelect = (option: CountryCatalogOption) => {
    const previousCountry = effectiveSelectedCountry;
    const nextCountry = option.countryCode;
    setInternalCountry(nextCountry);
    setIsDropdownOpen(false);
    setSearchQuery('');

    // Preservar los dígitos ingresados sin convertir silenciosamente al cambiar de país.
    // Si tenía un prefijo internacional explícito del país anterior (+598...),
    // lo removemos para conservar los dígitos nacionales y revalidar bajo el nuevo país.
    const nextValue = stripLeadingCountryCallingCode(value, previousCountry);
    lastValueRef.current = nextValue;

    const nextValidation = validateStructuredPhoneInput({
      rawInput: nextValue,
      countryCode: nextCountry,
      complexContext,
      isHistoricalValue: isHistoricalValue && !historicalDirty,
    });

    onCountryChange?.(nextCountry, {
      nextValue,
      validation: nextValidation,
    });

    onChange(nextValue, {
      countryCode: nextCountry,
      validation: nextValidation,
      e164: nextValidation.normalizedE164,
    });
  };

  const isUntouchedLegacyInvalid =
    Boolean(isHistoricalValue) &&
    !historicalDirty &&
    Boolean(cleanRawPhoneInput(value)) &&
    !validation.isValid;

  const visibleError =
    error ||
    (!isUntouchedLegacyInvalid &&
    hasBlurred &&
    Boolean(cleanRawPhoneInput(value)) &&
    !validation.isValid
      ? validation.errorMessage
      : null);

  const variantClasses = VARIANT_CONTAINER_CLASSES[variant];

  const isMinimalOnboarding = variant === 'onboardingMinimal';

  const borderStateClass = visibleError
    ? 'border-red-400 dark:border-red-500 ring-2 ring-red-500/15'
    : isUntouchedLegacyInvalid
    ? 'border-amber-300 dark:border-amber-600/70'
    : isMinimalOnboarding
    ? 'border-transparent focus-within:ring-2 focus-within:ring-[#019F3A]/20 focus-within:border-[#019F3A]'
    : validation.isValid
    ? 'border-[#129D44]/60 focus-within:ring-2 focus-within:ring-[#129D44]/25 focus-within:border-[#129D44]'
    : variant === 'modal'
    ? 'border-gray-200 dark:border-slate-700 focus-within:ring-2 focus-within:ring-indigo-500/25 focus-within:border-indigo-500'
    : 'border-[#D5DAE2] focus-within:ring-2 focus-within:ring-[#129D44]/35 focus-within:border-[#129D44]';

  const resolvedPlaceholder =
    placeholder || getExampleNationalPhonePlaceholder(effectiveSelectedCountry);

  return (
    <div ref={containerRef} className={`relative ${className}`}>
      <div
        className={`flex items-stretch transition-colors ${variantClasses.wrapper} ${borderStateClass} ${
          disabled ? 'opacity-65 cursor-not-allowed' : ''
        }`}
        style={isMinimalOnboarding ? { backgroundColor: '#F4F5F7' } : undefined}
      >
        <button
          type="button"
          data-phone-country-trigger="true"
          disabled={disabled || readOnly}
          aria-haspopup="listbox"
          aria-expanded={isDropdownOpen}
          aria-label={
            selectedOption
              ? `País seleccionado: ${selectedOption.nameEs} (${selectedOption.dialPrefix})`
              : 'Seleccionar país del teléfono'
          }
          onClick={() => {
            if (disabled || readOnly) return;
            setIsDropdownOpen((prev) => !prev);
          }}
          className={`shrink-0 flex items-center transition-colors cursor-pointer disabled:cursor-not-allowed ${variantClasses.button} ${
            compact
              ? '!min-h-[34px] h-9 !px-2 gap-1 text-xs'
              : isMinimalOnboarding
              ? 'gap-1.5 text-[12px] font-normal'
              : 'gap-1.5 text-xs sm:text-sm font-semibold'
          }`}
          style={isMinimalOnboarding ? { borderRightColor: '#FFFFFF', color: '#545454' } : undefined}
        >
          {selectedOption ? (
            <>
              <span aria-hidden="true" className={compact ? 'text-sm leading-none' : 'text-base leading-none'}>
                {selectedOption.flagEmoji}
              </span>
              <span className={isMinimalOnboarding ? 'font-normal tracking-tight' : 'font-bold tracking-tight'}>
                {selectedOption.dialPrefix}
              </span>
            </>
          ) : (
            <>
              <Globe className={compact ? 'w-3.5 h-3.5 text-[#6B7280] dark:text-slate-400 shrink-0' : 'w-4 h-4 text-[#6B7280] dark:text-slate-400 shrink-0'} />
              <span className="text-xs font-semibold text-[#6B7280] dark:text-slate-400">
                País
              </span>
            </>
          )}
          <ChevronDown
            className={`${compact ? 'w-3 h-3' : 'w-3.5 h-3.5'} ${
              isMinimalOnboarding ? 'text-[#999494]' : 'text-[#6B7280] dark:text-slate-400'
            } transition-transform ${isDropdownOpen ? 'rotate-180' : ''}`}
          />
        </button>

        <div className="relative flex-1 min-w-0 flex items-center">
          <input
            id={id}
            name={name}
            type="tel"
            inputMode="tel"
            autoComplete={autoComplete}
            aria-label={ariaLabel}
            aria-invalid={Boolean(visibleError)}
            value={value}
            disabled={disabled}
            readOnly={readOnly}
            onChange={handleInputChange}
            onBlur={() => setHasBlurred(true)}
            placeholder={resolvedPlaceholder}
            style={isMinimalOnboarding ? { color: '#545454' } : undefined}
            className={`w-full bg-transparent outline-none focus:outline-none ${variantClasses.input} ${
              compact ? '!min-h-[34px] h-9 !px-2 !py-1 !pr-7 !text-xs font-medium' : 'pr-8'
            }`}
          />
          {validation.isValid && !visibleError && !isMinimalOnboarding && (
            <CheckCircle2
              className={`${compact ? 'w-3.5 h-3.5 right-2' : 'w-4 h-4 right-2.5'} text-[#129D44] dark:text-emerald-400 absolute pointer-events-none shrink-0`}
              aria-label="Teléfono válido"
            />
          )}
          {visibleError && (
            <AlertCircle
              className={`${compact ? 'w-3.5 h-3.5 right-2' : 'w-4 h-4 right-2.5'} text-red-500 absolute pointer-events-none shrink-0`}
              aria-hidden="true"
            />
          )}
        </div>
      </div>

      {isDropdownOpen && (
        <div
          role="dialog"
          aria-label="Selector de país telefónico"
          className={`absolute left-0 z-50 mt-1.5 rounded-2xl border shadow-xl overflow-hidden ${
            compact ? 'w-[260px] sm:w-[290px] max-w-[calc(100vw-2.5rem)]' : 'right-0'
          } ${variantClasses.dropdown}`}
        >
          <div className="p-2 border-b border-gray-100 dark:border-slate-800">
            <div className="relative flex items-center">
              <Search className="w-3.5 h-3.5 text-gray-400 absolute left-3 pointer-events-none" />
              <input
                ref={searchInputRef}
                type="search"
                data-phone-country-search="true"
                aria-label="Buscar país por nombre, ISO o prefijo"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder="Buscar país (ES/EN), ISO o +prefijo..."
                className="w-full min-h-[38px] pl-8 pr-3 py-1.5 text-xs sm:text-sm rounded-xl border border-gray-200 dark:border-slate-700 bg-gray-50 dark:bg-slate-800 text-gray-900 dark:text-slate-100 placeholder:text-gray-400 focus:outline-none focus:ring-2 focus:ring-[#129D44]/30 focus:border-[#129D44]"
              />
            </div>
          </div>

          <ul
            role="listbox"
            aria-label="Países disponibles"
            className="max-h-60 overflow-y-auto divide-y divide-gray-100/70 dark:divide-slate-800/80"
          >
            {filteredCountries.length === 0 ? (
              <li className="px-3.5 py-3 text-xs text-gray-500 dark:text-slate-400 text-center">
                No se encontraron países para "{searchQuery}".
              </li>
            ) : (
              filteredCountries.map((option) => {
                const isSelected =
                  option.countryCode === effectiveSelectedCountry;
                return (
                  <li key={option.countryCode}>
                    <button
                      type="button"
                      role="option"
                      aria-selected={isSelected}
                      data-phone-country-option={option.countryCode}
                      onClick={() => handleCountrySelect(option)}
                      className={`w-full min-h-[42px] px-3.5 py-2 flex items-center justify-between gap-2 text-left text-xs sm:text-sm transition-colors cursor-pointer ${
                        isSelected
                          ? 'bg-[#129D44]/10 text-[#0F8639] dark:text-emerald-300 font-semibold'
                          : 'hover:bg-gray-50 dark:hover:bg-slate-800/80'
                      }`}
                    >
                      <span className="flex items-center gap-2.5 min-w-0">
                        <span
                          aria-hidden="true"
                          className="text-base leading-none shrink-0"
                        >
                          {option.flagEmoji}
                        </span>
                        <span className="truncate">{option.nameEs}</span>
                        <span className="text-[11px] uppercase tracking-wider text-gray-400 dark:text-slate-500 shrink-0">
                          {option.countryCode}
                        </span>
                      </span>
                      <span className="text-xs font-bold tabular-nums text-gray-600 dark:text-slate-300 shrink-0">
                        {option.dialPrefix}
                      </span>
                    </button>
                  </li>
                );
              })
            )}
          </ul>
        </div>
      )}

      {visibleError && (
        <p className="mt-1 text-[11px] text-red-600 dark:text-red-400 font-medium">
          {visibleError}
        </p>
      )}

      {!visibleError && isUntouchedLegacyInvalid && (
        <p className="mt-1 text-[11px] text-amber-700 dark:text-amber-400 flex items-center gap-1.5 font-medium">
          <History className="w-3.5 h-3.5 shrink-0" />
          <span>
            Número histórico guardado: requiere revisión si deseás actualizarlo,
            pero no bloquea otros cambios.
          </span>
        </p>
      )}
    </div>
  );
};
