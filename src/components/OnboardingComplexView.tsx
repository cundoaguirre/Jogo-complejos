import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  ArrowLeft,
  Loader2,
  ShieldCheck,
} from 'lucide-react';
import {
  cleanRawPhoneInput,
  normalizePhoneCountryCode,
  resolveComplexPhoneCountryCode,
  resolveInitialPhoneCountry,
  validateStructuredPhoneInput,
} from '../shared/phone';
import type { User as FirebaseUser } from 'firebase/auth';
import { APP_BRANDING } from '../lib/appBranding';
import { DEFAULT_COMPLEX_TIMEZONE } from '../shared/temporal/timezone';
import {
  requestBrowserGeolocation,
  type GeolocationProviderDependencies,
  type GeoCoordinates,
} from '../lib/geolocationProvider';
import {
  areValidCoordinates,
  preloadTimezoneLookup,
  resolveTimeZoneFromCoordinates,
  type TimeZoneResolutionResult,
} from '../lib/geolocationTimezone';
import {
  resolveLocationFromCoordinates,
  type ResolveLocationOptions,
  type ResolvedComplexLocation,
} from '../lib/locationResolution';
import {
  findGeoCountry,
  loadGeoCountries,
  loadGeoSubdivisions,
  matchGeoSubdivisionKey,
  normalizeGeoSearchText,
  resolveDefaultTimeZoneForCountry,
} from '../lib/geoCatalog';
import {
  createSelfServiceComplexOnboarding,
  validateComplexOnboardingStep1,
  validateComplexOnboardingStep2,
  verifyOnboardingIdentityMatchesDeclaredEmail,
  type ComplexOnboardingInput,
  type CreateSelfServiceComplexResult,
  type OnboardingValidationErrors,
} from '../lib/complexOnboarding';
import { refreshEmailVerificationStatus, type EmailRegisterOutcome } from '../lib/authService';
import { classifyUserAuthProvider } from '../lib/authValidation';
import {
  ONBOARDING_DRAFT_STORAGE_KEY,
  clearOnboardingDraft,
  createOnboardingOperationId,
  loadOnboardingDraft,
  markOnboardingDraftCompleted,
  resolveDraftAuthSubmissionState,
  sanitizeOnboardingDraft,
  saveOnboardingDraft,
  type OnboardingAuthSubmissionState,
  type OnboardingComplexSubStep,
  type OnboardingWizardStep,
} from '../lib/onboardingDraftStorage';
import { hasAccountAssociatedComplex } from '../lib/authEntryResolution';
import type { EnvironmentAccessStatus } from '../lib/environmentAccess';
import type { CollaboratorProfile, ComplexLocationSource } from '../types';
import { OnboardingHeader } from './onboarding/OnboardingHeader';
import { OnboardingProgressBar } from './onboarding/OnboardingProgressBar';
import { PersonalDataStep } from './onboarding/PersonalDataStep';
import { ComplexLocationStep } from './onboarding/ComplexLocationStep';
import { ComplexDetailsStep } from './onboarding/ComplexDetailsStep';
import { FinalizeRegistrationStep } from './onboarding/FinalizeRegistrationStep';

export interface OnboardingLocationDepsOverride {
  requestGeolocation?: (
    options?: PositionOptions,
    deps?: GeolocationProviderDependencies
  ) => ReturnType<typeof requestBrowserGeolocation>;
  resolveTimeZone?: (
    coords: GeoCoordinates
  ) => Promise<TimeZoneResolutionResult>;
  resolveLocation?: (
    coords: GeoCoordinates,
    options?: ResolveLocationOptions
  ) => Promise<ResolvedComplexLocation>;
  mapComponent?: React.ComponentType<{
    coordinates: GeoCoordinates | null;
    onChangeCoordinates: (coords: GeoCoordinates) => void;
    heightClassName?: string;
  }>;
}

interface OnboardingComplexViewProps {
  user: FirebaseUser | null;
  environment: 'staging' | 'production';
  environmentAccessStatus?: EnvironmentAccessStatus;
  authLoading?: boolean;
  authError?: string | null;
  authErrorCode?: string | null;
  lastGoogleSignInIsNewUser?: boolean | null;
  collaboratorData?: CollaboratorProfile | null;
  expiredTrialComplex?: { id: string } | { complexId: string } | null;
  hasExistingAccess?: boolean;
  theme?: 'white' | 'black' | 'green';
  onAuthenticateWithGoogle: () => Promise<FirebaseUser | null>;
  onRefreshAuthUser?: () => Promise<FirebaseUser | null>;
  onLogout: (options?: { preserveOnboardingDraft?: boolean }) => Promise<void>;
  onClearAuthError?: () => void;
  onGoToLogin?: (email?: string) => void | Promise<void>;
  onCancel: () => void;
  onSuccess: (result: CreateSelfServiceComplexResult) => Promise<void> | void;
  createComplexFn?: typeof createSelfServiceComplexOnboarding;
  registerWithEmailFn?: (params: {
    email: string;
    password: string;
    confirmPassword: string;
    expectedEmail?: string;
    displayName?: string;
  }) => Promise<EmailRegisterOutcome>;
  locationDepsOverride?: OnboardingLocationDepsOverride;
}

function isClearlyExistingAuthUser(
  authUser: Pick<FirebaseUser, 'metadata'> | null | undefined
): boolean {
  const creationTime = authUser?.metadata?.creationTime;
  const lastSignInTime = authUser?.metadata?.lastSignInTime;
  if (!creationTime || !lastSignInTime) return false;
  const createdMs = Date.parse(creationTime);
  const lastSignInMs = Date.parse(lastSignInTime);
  if (!Number.isFinite(createdMs) || !Number.isFinite(lastSignInMs)) return false;
  return lastSignInMs - createdMs > 5_000;
}

function hasNonSandboxComplexAssociation(
  collaborator: CollaboratorProfile | null | undefined
): boolean {
  if (!collaborator) return false;
  if (
    Array.isArray(collaborator.complexIds) &&
    collaborator.complexIds.some(
      (id) => typeof id === 'string' && id.trim().length > 0 && !id.startsWith('staging-sandbox-')
    )
  ) {
    return true;
  }
  if (
    Array.isArray(collaborator.memberships) &&
    collaborator.memberships.some(
      (m) =>
        typeof m?.complexId === 'string' &&
        m.complexId.trim().length > 0 &&
        !m.complexId.startsWith('staging-sandbox-')
    )
  ) {
    return true;
  }
  return false;
}


export const OnboardingComplexView: React.FC<OnboardingComplexViewProps> = ({
  user,
  environment,
  environmentAccessStatus = 'idle',
  authLoading = false,
  authError = null,
  authErrorCode = null,
  lastGoogleSignInIsNewUser = null,
  collaboratorData,
  expiredTrialComplex = null,
  hasExistingAccess = false,
  theme = 'white',
  onAuthenticateWithGoogle,
  onRefreshAuthUser,
  onLogout,
  onClearAuthError,
  onGoToLogin,
  onCancel,
  onSuccess,
  createComplexFn = createSelfServiceComplexOnboarding,
  registerWithEmailFn,
  locationDepsOverride,
}) => {
  const isBlackTheme = theme === 'black';
  const isGreenTheme = theme === 'green';
  const isSystemTheme = isBlackTheme || isGreenTheme;
  const outerBgClass = isBlackTheme ? 'bg-black' : isGreenTheme ? 'bg-[#019F38]' : 'bg-white';
  const outerBgColor = isBlackTheme ? '#000000' : isGreenTheme ? '#019F38' : '#FFFFFF';
  const themeAttr = isBlackTheme ? 'black' : isGreenTheme ? 'green' : 'white';
  const initialDraft = useMemo(() => loadOnboardingDraft(), []);
  const [onboardingOperationId] = useState<string>(
    () => initialDraft?.onboardingOperationId || createOnboardingOperationId()
  );

  const [step, setStep] = useState<OnboardingWizardStep>(() => initialDraft?.step || 1);
  const [complexSubStep, setComplexSubStep] = useState<OnboardingComplexSubStep>(
    () => initialDraft?.complexSubStep || 'location'
  );

  // Paso 2 — Datos del complejo (2A Ubicación, 2B Nombre y teléfono comercial)
  const [name, setName] = useState(() => initialDraft?.name || '');
  const [country, setCountry] = useState(() => initialDraft?.country || '');
  const [countryCode, setCountryCode] = useState(() => initialDraft?.countryCode || '');
  const [province, setProvince] = useState(() => initialDraft?.province || '');
  const [locality, setLocality] = useState(() => initialDraft?.locality || '');
  const [address, setAddress] = useState(() => initialDraft?.address || '');
  const [coordinates, setCoordinates] = useState<GeoCoordinates | null>(
    () => initialDraft?.coordinates || null
  );
  const [locationSource, setLocationSource] = useState<ComplexLocationSource>(
    () => initialDraft?.locationSource || 'manual'
  );
  const [isManualAddressMode, setIsManualAddressMode] = useState(
    () => initialDraft?.isManualAddressMode || false
  );
  const [timeZone, setTimeZone] = useState<string>(
    () =>
      initialDraft?.timeZone ||
      resolveDefaultTimeZoneForCountry(initialDraft?.countryCode) ||
      DEFAULT_COMPLEX_TIMEZONE
  );
  const [tzAutoDetected, setTzAutoDetected] = useState(() => initialDraft?.tzAutoDetected || false);
  const [isLocating, setIsLocating] = useState(false);
  const [isReverseGeocoding, setIsReverseGeocoding] = useState(false);
  const [locationFeedback, setLocationFeedback] = useState<{
    type: 'info' | 'warning' | 'success';
    text: string;
  } | null>(null);
  const [phone, setPhone] = useState(() => initialDraft?.phone || '');
  const [phoneCountryCode, setPhoneCountryCode] = useState<string>(() => {
    const fallbackTz =
      initialDraft?.timeZone ||
      resolveDefaultTimeZoneForCountry(initialDraft?.countryCode) ||
      DEFAULT_COMPLEX_TIMEZONE;
    return (
      initialDraft?.phoneCountryCode ||
      resolveInitialPhoneCountry({
        existingPhone: initialDraft?.phone,
        complexContext: {
          countryCode: initialDraft?.countryCode,
          country: initialDraft?.country,
          timeZone: fallbackTz,
        },
      }) ||
      ''
    );
  });
  const [phoneCountryManual, setPhoneCountryManual] = useState<boolean>(() => {
    if (typeof initialDraft?.phoneCountryManual === 'boolean') {
      return initialDraft.phoneCountryManual;
    }
    const cleanedDraftPhone = cleanRawPhoneInput(initialDraft?.phone || '');
    if (cleanedDraftPhone.startsWith('+') || cleanedDraftPhone.startsWith('00')) {
      return true;
    }
    const draftCountry = normalizePhoneCountryCode(initialDraft?.phoneCountryCode);
    const fallbackTz =
      initialDraft?.timeZone ||
      resolveDefaultTimeZoneForCountry(initialDraft?.countryCode) ||
      DEFAULT_COMPLEX_TIMEZONE;
    const draftSuggested = resolveComplexPhoneCountryCode({
      countryCode: initialDraft?.countryCode,
      country: initialDraft?.country,
      timeZone: fallbackTz,
    });
    return Boolean(draftCountry && draftSuggested && draftCountry !== draftSuggested);
  });

  // Paso 1 — Datos personales del propietario (exactamente 3 campos, independientes del complejo)
  const [ownerName, setOwnerName] = useState(
    () => initialDraft?.ownerName || user?.displayName?.trim() || ''
  );
  const [ownerEmail, setOwnerEmail] = useState(
    () => initialDraft?.ownerEmail || user?.email?.trim() || ''
  );
  const [ownerPhone, setOwnerPhone] = useState(() => initialDraft?.ownerPhone || '');
  const [ownerPhoneCountryCode, setOwnerPhoneCountryCode] = useState<string>(() => {
    const fallbackTz =
      initialDraft?.timeZone ||
      resolveDefaultTimeZoneForCountry(initialDraft?.countryCode) ||
      DEFAULT_COMPLEX_TIMEZONE;
    return (
      initialDraft?.ownerPhoneCountryCode ||
      resolveInitialPhoneCountry({
        existingPhone: initialDraft?.ownerPhone,
        complexContext: {
          countryCode: initialDraft?.countryCode,
          country: initialDraft?.country,
          timeZone: fallbackTz,
        },
      }) ||
      ''
    );
  });
  const [ownerPhoneManual, setOwnerPhoneManual] = useState<boolean>(() => {
    if (typeof initialDraft?.ownerPhoneCountryManual === 'boolean') {
      return initialDraft.ownerPhoneCountryManual;
    }
    const cleanedDraftOwnerPhone = cleanRawPhoneInput(initialDraft?.ownerPhone || '');
    if (cleanedDraftOwnerPhone.startsWith('+') || cleanedDraftOwnerPhone.startsWith('00')) {
      return true;
    }
    const draftOwnerCountry = normalizePhoneCountryCode(initialDraft?.ownerPhoneCountryCode);
    const fallbackTz =
      initialDraft?.timeZone ||
      resolveDefaultTimeZoneForCountry(initialDraft?.countryCode) ||
      DEFAULT_COMPLEX_TIMEZONE;
    const draftSuggested = resolveComplexPhoneCountryCode({
      countryCode: initialDraft?.countryCode,
      country: initialDraft?.country,
      timeZone: fallbackTz,
    });
    return Boolean(draftOwnerCountry && draftSuggested && draftOwnerCountry !== draftSuggested);
  });

  // Máquina de estado explícita para intento Auth + verificación + envío transaccional
  const [fieldErrors, setFieldErrors] = useState<OnboardingValidationErrors>({});
  const [submitError, setSubmitError] = useState<string | null>(
    () => initialDraft?.lastAuthError || null
  );
  const [existingAccountEmail, setExistingAccountEmail] = useState<string | null>(null);
  const [authSubmissionState, setAuthSubmissionState] = useState<OnboardingAuthSubmissionState>(() =>
    initialDraft ? resolveDraftAuthSubmissionState(initialDraft) : 'idle'
  );
  const [selectedAuthMethod, setSelectedAuthMethod] = useState<'google' | 'email_password'>(
    () => initialDraft?.authMethod || 'google'
  );
  const [sessionFallbackUser, setSessionFallbackUser] = useState<FirebaseUser | null>(null);
  const [verificationEmailMeta, setVerificationEmailMeta] = useState<{
    sent: boolean;
    error: string | null;
  }>({ sent: true, error: null });
  const [isSubmitting, setIsSubmitting] = useState(false);

  const effectiveUser = user || sessionFallbackUser;
  const hasPendingAuthSubmission = authSubmissionState !== 'idle';
  const pendingEmailVerification = authSubmissionState === 'awaiting_email_verification';

  const geocodeTimerRef = useRef<number | null>(null);
  const geocodeAbortRef = useRef<AbortController | null>(null);
  const completionLockRef = useRef(false);
  const completionResolvedRef = useRef(false);
  const inFlightEmailAuthRef = useRef(false);

  // Sincronizar fallback local si ya llegó user desde onAuthStateChanged
  useEffect(() => {
    if (user && sessionFallbackUser && user.uid === sessionFallbackUser.uid) {
      setSessionFallbackUser(null);
    }
  }, [user, sessionFallbackUser]);

  const suggestedComplexCountry = useMemo(
    () =>
      resolveComplexPhoneCountryCode({
        countryCode,
        country,
        timeZone,
      }) || '',
    [countryCode, country, timeZone]
  );

  // Sincroniza la sugerencia inicial del teléfono comercial según la ubicación del complejo
  // únicamente cuando el usuario no haya elegido o modificado su prefijo manualmente.
  // Nunca sobrescribe el teléfono personal del propietario (ownerPhoneCountryCode).
  useEffect(() => {
    if (!suggestedComplexCountry) return;
    if (!phoneCountryManual) {
      setPhoneCountryCode((prev) =>
        prev === suggestedComplexCountry ? prev : suggestedComplexCountry
      );
    }
  }, [suggestedComplexCountry, phoneCountryManual]);

  // Guardar borrador continuamente para sobrevivir a recargas, redirecciones y reintentos
  useEffect(() => {
    if (completionResolvedRef.current) return;
    saveOnboardingDraft({
      version: 2,
      step,
      complexSubStep,
      name,
      country,
      countryCode,
      province,
      locality,
      address,
      coordinates,
      locationSource,
      timeZone,
      tzAutoDetected,
      isManualAddressMode,
      phone,
      ...(phoneCountryCode ? { phoneCountryCode } : {}),
      phoneCountryManual,
      ownerName,
      ownerEmail,
      ownerPhone,
      ...(ownerPhoneCountryCode ? { ownerPhoneCountryCode } : {}),
      ownerPhoneCountryManual: ownerPhoneManual,
      pendingGoogleAuthSubmit: hasPendingAuthSubmission,
      authSubmissionState,
      authMethod: selectedAuthMethod,
      pendingEmailVerification,
      onboardingOperationId,
      lastAuthError: submitError,
      updatedAtMs: Date.now(),
    });
  }, [
    step,
    complexSubStep,
    name,
    country,
    countryCode,
    province,
    locality,
    address,
    coordinates,
    locationSource,
    timeZone,
    tzAutoDetected,
    isManualAddressMode,
    phone,
    phoneCountryCode,
    phoneCountryManual,
    ownerName,
    ownerEmail,
    ownerPhone,
    ownerPhoneCountryCode,
    ownerPhoneManual,
    hasPendingAuthSubmission,
    authSubmissionState,
    selectedAuthMethod,
    pendingEmailVerification,
    onboardingOperationId,
    submitError,
  ]);

  useEffect(() => {
    if (step === 2) {
      void preloadTimezoneLookup();
    }
  }, [step]);

  useEffect(() => {
    return () => {
      if (geocodeTimerRef.current) {
        window.clearTimeout(geocodeTimerRef.current);
      }
      if (geocodeAbortRef.current) {
        geocodeAbortRef.current.abort();
      }
    };
  }, []);

  const isPersonalDataValid = useMemo(
    () =>
      Object.keys(
        validateComplexOnboardingStep2({
          ownerName,
          ownerEmail,
          ownerPhone,
          ownerPhoneCountryCode,
          countryCode,
          country,
          timeZone,
        })
      ).length === 0,
    [ownerName, ownerEmail, ownerPhone, ownerPhoneCountryCode, countryCode, country, timeZone]
  );

  const isComplexLocationValid = useMemo(() => {
    const errors = validateComplexOnboardingStep1({
      name: name || 'placeholder',
      country,
      countryCode,
      province,
      locality,
      address,
      timeZone,
      coordinates,
      locationSource,
    });
    return (
      !errors.country &&
      !errors.province &&
      !errors.locality &&
      !errors.address &&
      !errors.timeZone
    );
  }, [name, country, countryCode, province, locality, address, timeZone, coordinates, locationSource]);

  const isComplexDetailsValid = useMemo(() => {
    const cleanName = name.trim();
    const cleanPhone = phone.trim();
    if (cleanName.length < 2 || !cleanPhone) return false;
    const validation = validateStructuredPhoneInput({
      rawInput: cleanPhone,
      countryCode: phoneCountryCode,
      complexContext: {
        countryCode,
        country,
        timeZone,
      },
    });
    return validation.isValid;
  }, [name, phone, phoneCountryCode, countryCode, country, timeZone]);

  const prodAccountBlocked =
    environment === 'production' &&
    Boolean(effectiveUser) &&
    !authLoading &&
    hasAccountAssociatedComplex({
      hasAccess: hasExistingAccess,
      activeComplexId: hasExistingAccess ? 'existing' : null,
      collaboratorData,
      expiredTrialComplex,
    });

  const selfServiceAlreadyConsumedElsewhere = Boolean(
    effectiveUser &&
      !authLoading &&
      collaboratorData?.selfServiceOnboardingConsumed === true &&
      (collaboratorData as (CollaboratorProfile & { selfServiceOperationId?: string }) | null)
        ?.selfServiceOperationId !== onboardingOperationId
  );

  const runReverseGeocoding = useCallback(
    async (
      coords: GeoCoordinates,
      coordSource: 'gps' | 'map',
      preResolvedTimeZone?: TimeZoneResolutionResult
    ) => {
      if (geocodeAbortRef.current) {
        geocodeAbortRef.current.abort();
      }
      const controller = new AbortController();
      geocodeAbortRef.current = controller;
      setIsReverseGeocoding(true);

      try {
        const resolver = locationDepsOverride?.resolveLocation || resolveLocationFromCoordinates;
        const resolved = await resolver(coords, {
          coordinateSource: coordSource,
          signal: controller.signal,
          language: 'es',
          preResolvedTimeZone,
        });
        if (controller.signal.aborted || resolved.reverseGeocodeErrorCode === 'aborted') {
          return;
        }

        if (resolved.timeZone) {
          setTimeZone(resolved.timeZone);
          setTzAutoDetected(resolved.timeZoneSource === 'coordinates');
          setFieldErrors((prev) => ({ ...prev, timeZone: undefined }));
        }

        if (resolved.reverseGeocodeOk) {
          let nextCountry = resolved.country;
          let nextCountryCode = resolved.countryCode;
          let nextProvince = resolved.province;

          if (resolved.country || resolved.countryCode) {
            try {
              const catalogCountries = await loadGeoCountries();
              const matchedCountry = findGeoCountry(catalogCountries, {
                countryCode: resolved.countryCode,
                countryName: resolved.country,
              });
              if (matchedCountry) {
                nextCountry = matchedCountry.nameEs;
                nextCountryCode = matchedCountry.code;
                if (resolved.province) {
                  const catalogSubdivisions = await loadGeoSubdivisions(matchedCountry.code);
                  const matchedSub = matchGeoSubdivisionKey(
                    catalogSubdivisions,
                    resolved.province
                  );
                  if (matchedSub) {
                    nextProvince = matchedSub.label;
                  }
                }
              }
            } catch {
              // Mantener los valores devueltos por el servicio de geocodificación inversa.
            }
          }

          if (nextCountry) setCountry(nextCountry);
          if (nextCountryCode) setCountryCode(nextCountryCode);
          if (nextProvince) setProvince(nextProvince);
          if (resolved.locality) setLocality(resolved.locality);
          if (resolved.address) setAddress(resolved.address);
          setFieldErrors((prev) => ({
            ...prev,
            country: nextCountry ? undefined : prev.country,
            province: nextProvince ? undefined : prev.province,
            locality: resolved.locality ? undefined : prev.locality,
            address: resolved.address ? undefined : prev.address,
          }));
          setLocationFeedback(
            resolved.completeness === 'complete'
              ? {
                  type: 'success',
                  text: 'Ubicación y datos geográficos completados. Podés corregir cualquier campo manualmente si hace falta.',
                }
              : {
                  type: 'warning',
                  text: 'Ubicación detectada, pero algunos datos no vinieron completos. Completá los campos faltantes manualmente.',
                }
          );
        } else {
          setLocationFeedback({
            type: 'warning',
            text:
              resolved.reverseGeocodeMessage ||
              'No pudimos completar la dirección automáticamente. Podés completar los datos manualmente.',
          });
        }
      } finally {
        if (!controller.signal.aborted) {
          setIsReverseGeocoding(false);
        }
      }
    },
    [locationDepsOverride?.resolveLocation]
  );

  const handleCoordinatesSelected = useCallback(
    async (
      coords: GeoCoordinates,
      source: ComplexLocationSource,
      options: { immediateGeocode?: boolean } = {}
    ) => {
      if (!areValidCoordinates(coords)) return;
      setCoordinates(coords);
      setLocationSource(source);
      setIsManualAddressMode(false);

      const tzResolver = locationDepsOverride?.resolveTimeZone || resolveTimeZoneFromCoordinates;
      const tzResult = await tzResolver(coords);
      setTimeZone(tzResult.timeZone);
      setTzAutoDetected(tzResult.source === 'coordinates');
      setFieldErrors((prev) => ({ ...prev, timeZone: undefined }));

      if (geocodeTimerRef.current) {
        window.clearTimeout(geocodeTimerRef.current);
        geocodeTimerRef.current = null;
      }

      const geocodeSource: 'gps' | 'map' = source === 'gps' ? 'gps' : 'map';
      if (options.immediateGeocode) {
        void runReverseGeocoding(coords, geocodeSource, tzResult);
      } else {
        geocodeTimerRef.current = window.setTimeout(() => {
          void runReverseGeocoding(coords, geocodeSource, tzResult);
        }, 550);
      }
    },
    [locationDepsOverride?.resolveTimeZone, runReverseGeocoding]
  );

  const handleRequestGps = async () => {
    setIsLocating(true);
    setLocationFeedback(null);
    const requestGps = locationDepsOverride?.requestGeolocation || requestBrowserGeolocation;
    const geo = await requestGps();
    setIsLocating(false);

    if (geo.ok && geo.coordinates) {
      await handleCoordinatesSelected(geo.coordinates, 'gps', { immediateGeocode: true });
      return;
    }

    setLocationFeedback({
      type: 'warning',
      text:
        geo.message ||
        'No pudimos acceder a tu ubicación. Podés completar los datos manualmente sin inconvenientes.',
    });
  };

  const handleSelectCountry = (nextCountryName: string, nextCountryCode: string) => {
    const cleanCode = nextCountryCode.trim().toUpperCase();
    const countryChanged =
      cleanCode !== countryCode.trim().toUpperCase() ||
      normalizeGeoSearchText(nextCountryName) !== normalizeGeoSearchText(country);

    setCountry(nextCountryName);
    setCountryCode(cleanCode);
    setFieldErrors((p) => ({
      ...p,
      country: undefined,
      ...(countryChanged ? { province: undefined, locality: undefined, timeZone: undefined } : {}),
    }));

    if (countryChanged) {
      setProvince('');
      setLocality('');
      setCoordinates(null);
      setLocationSource('manual');
      setLocationFeedback(null);
      const nextTz = resolveDefaultTimeZoneForCountry(cleanCode) || DEFAULT_COMPLEX_TIMEZONE;
      setTimeZone(nextTz);
      setTzAutoDetected(false);
    }
  };

  const handleSelectProvince = (nextProvinceName: string) => {
    const provinceChanged =
      normalizeGeoSearchText(nextProvinceName) !== normalizeGeoSearchText(province);

    setProvince(nextProvinceName);
    setFieldErrors((p) => ({
      ...p,
      province: undefined,
      ...(provinceChanged ? { locality: undefined } : {}),
    }));

    if (provinceChanged) {
      setLocality('');
      if (areValidCoordinates(coordinates)) {
        setCoordinates(null);
        setLocationSource('manual');
      }
      setLocationFeedback(null);
    }
  };

  const handleSelectCity = (nextCityName: string) => {
    const cityChanged =
      normalizeGeoSearchText(nextCityName) !== normalizeGeoSearchText(locality);
    setLocality(nextCityName);
    setFieldErrors((p) => ({ ...p, locality: undefined }));
    if (cityChanged && areValidCoordinates(coordinates)) {
      setCoordinates(null);
      setLocationSource('manual');
    }
  };

  const buildInputObject = useCallback(
    (): ComplexOnboardingInput => ({
      name,
      country,
      countryCode,
      province,
      locality,
      address,
      coordinates,
      locationSource,
      timeZone,
      phone,
      ...(phoneCountryCode ? { phoneCountryCode } : {}),
      ownerName,
      ownerEmail,
      ownerPhone,
      ...(ownerPhoneCountryCode ? { ownerPhoneCountryCode } : {}),
    }),
    [
      name,
      country,
      countryCode,
      province,
      locality,
      address,
      coordinates,
      locationSource,
      timeZone,
      phone,
      phoneCountryCode,
      ownerName,
      ownerEmail,
      ownerPhone,
      ownerPhoneCountryCode,
    ]
  );

  const routeToFirstInvalidStep = useCallback(
    (s1Errors: OnboardingValidationErrors, s2Errors: OnboardingValidationErrors): boolean => {
      if (Object.keys(s2Errors).length > 0) {
        setFieldErrors(s2Errors);
        setAuthSubmissionState('idle');
        setStep(1);
        return true;
      }
      if (
        s1Errors.country ||
        s1Errors.province ||
        s1Errors.locality ||
        s1Errors.address ||
        s1Errors.timeZone
      ) {
        setFieldErrors(s1Errors);
        setAuthSubmissionState('idle');
        setStep(2);
        setComplexSubStep('location');
        return true;
      }
      if (s1Errors.name || s1Errors.phone) {
        setFieldErrors(s1Errors);
        setAuthSubmissionState('idle');
        setStep(2);
        setComplexSubStep('details');
        return true;
      }
      return false;
    },
    []
  );

  const handleNextStep = () => {
    setSubmitError(null);
    onClearAuthError?.();

    if (step === 1) {
      const errors = validateComplexOnboardingStep2({
        ownerName,
        ownerEmail,
        ownerPhone,
        ownerPhoneCountryCode,
        countryCode,
        country,
        timeZone,
      });
      setFieldErrors(errors);
      if (Object.keys(errors).length === 0) {
        setStep(2);
        setComplexSubStep('location');
      }
      return;
    }

    if (step === 2 && complexSubStep === 'location') {
      const errors = validateComplexOnboardingStep1({
        name: name || 'placeholder',
        country,
        countryCode,
        province,
        locality,
        address,
        timeZone,
        coordinates,
        locationSource,
      });
      const locationErrors: OnboardingValidationErrors = {
        ...(errors.country ? { country: errors.country } : {}),
        ...(errors.province ? { province: errors.province } : {}),
        ...(errors.locality ? { locality: errors.locality } : {}),
        ...(errors.address ? { address: errors.address } : {}),
        ...(errors.timeZone ? { timeZone: errors.timeZone } : {}),
      };
      setFieldErrors(locationErrors);
      if (Object.keys(locationErrors).length === 0) {
        setComplexSubStep('details');
      }
      return;
    }

    if (step === 2 && complexSubStep === 'details') {
      const nextErrors: OnboardingValidationErrors = {};
      if (!name.trim() || name.trim().length < 2) {
        nextErrors.name = 'Ingresá el nombre de tu complejo.';
      }
      if (!phone.trim()) {
        nextErrors.phone = 'Ingresá el teléfono del complejo.';
      } else {
        const phoneValidation = validateStructuredPhoneInput({
          rawInput: phone.trim(),
          countryCode: phoneCountryCode,
          complexContext: {
            countryCode,
            country,
            timeZone,
          },
        });
        if (!phoneValidation.isValid) {
          nextErrors.phone =
            phoneValidation.errorMessage || 'Ingresá un teléfono comercial válido.';
        }
      }
      setFieldErrors(nextErrors);
      if (Object.keys(nextErrors).length === 0) {
        setStep(3);
      }
    }
  };

  const handlePrevStep = () => {
    if (isSubmitting || hasPendingAuthSubmission) return;
    setSubmitError(null);
    setExistingAccountEmail(null);
    onClearAuthError?.();
    setFieldErrors({});
    if (step === 3) {
      setStep(2);
      setComplexSubStep('details');
      return;
    }
    if (step === 2 && complexSubStep === 'details') {
      setComplexSubStep('location');
      return;
    }
    if (step === 2 && complexSubStep === 'location') {
      setStep(1);
      return;
    }
    clearOnboardingDraft();
    onCancel();
  };

  const handleGoToLogin = useCallback(
    (emailHint?: string) => {
      const targetEmail = String(emailHint || existingAccountEmail || ownerEmail || '').trim();
      setExistingAccountEmail(null);
      setSubmitError(null);
      setAuthSubmissionState('idle');
      setSessionFallbackUser(null);
      onClearAuthError?.();
      if (onGoToLogin) {
        void onGoToLogin(targetEmail);
      } else {
        clearOnboardingDraft();
        onCancel();
      }
    },
    [existingAccountEmail, onCancel, onClearAuthError, onGoToLogin, ownerEmail]
  );

  const handleUseAnotherEmail = useCallback(() => {
    inFlightEmailAuthRef.current = false;
    setExistingAccountEmail(null);
    setSubmitError(null);
    setAuthSubmissionState('idle');
    setSessionFallbackUser(null);
    onClearAuthError?.();
    setStep(1);
  }, [onClearAuthError]);

  const finalizeAuthenticatedRegistration = useCallback(
    async (
      authenticatedUser: FirebaseUser,
      authMethodOverride?: 'google' | 'email_password'
    ) => {
      if (completionLockRef.current || completionResolvedRef.current) return;
      completionLockRef.current = true;
      setIsSubmitting(true);

      const effectiveMethod: 'google' | 'email_password' =
        authMethodOverride ||
        (classifyUserAuthProvider(authenticatedUser) === 'password'
          ? 'email_password'
          : selectedAuthMethod);

      try {
        const input = buildInputObject();
        const s1 = validateComplexOnboardingStep1(input);
        const s2 = validateComplexOnboardingStep2(input);
        if (routeToFirstInvalidStep(s1, s2)) {
          return;
        }

        // 1. Verificar correo verificado y correspondencia exacta con el correo declarado
        const identityCheck = verifyOnboardingIdentityMatchesDeclaredEmail(
          authenticatedUser,
          input.ownerEmail,
          effectiveMethod
        );
        if (!identityCheck.ok) {
          if (
            identityCheck.code === 'email_unverified' &&
            effectiveMethod === 'email_password'
          ) {
            setSelectedAuthMethod('email_password');
            setSessionFallbackUser(authenticatedUser);
            setAuthSubmissionState('awaiting_email_verification');
            return;
          }
          const msg =
            identityCheck.message ||
            'Tu cuenta no coincide con el correo electrónico declarado o aún no está verificada.';
          setAuthSubmissionState('idle');
          setSessionFallbackUser(null);
          setSubmitError(msg);
          await onLogout({ preserveOnboardingDraft: true });
          return;
        }

        // 2. Verificar autorización de Staging (staging_testers/{uid})
        if (environment === 'staging' && environmentAccessStatus !== 'authorized') {
          setAuthSubmissionState('ready_to_finalize');
          return;
        }

        // 3. Impedir que una cuenta existente complete nuevamente el registro de una cuenta nueva
        const consumedOpId = (
          collaboratorData as (CollaboratorProfile & { selfServiceOperationId?: string }) | null
        )?.selfServiceOperationId;
        const isSameOperationRetry = Boolean(
          collaboratorData?.selfServiceOnboardingConsumed === true &&
            consumedOpId === onboardingOperationId
        );

        const isExistingAccountForGoogle =
          effectiveMethod === 'google' &&
          !isSameOperationRetry &&
          (lastGoogleSignInIsNewUser === false ||
            isClearlyExistingAuthUser(authenticatedUser) ||
            hasNonSandboxComplexAssociation(collaboratorData));

        if (
          isExistingAccountForGoogle ||
          (collaboratorData?.selfServiceOnboardingConsumed === true && !isSameOperationRetry) ||
          (environment === 'production' &&
            hasAccountAssociatedComplex({
              hasAccess: hasExistingAccess,
              activeComplexId: hasExistingAccess ? 'existing' : null,
              collaboratorData,
              expiredTrialComplex,
            }) &&
            !isSameOperationRetry) ||
          (!isSameOperationRetry && hasNonSandboxComplexAssociation(collaboratorData))
        ) {
          const conflictingEmail = (authenticatedUser.email || input.ownerEmail || '').trim();
          setAuthSubmissionState('idle');
          setSessionFallbackUser(null);
          setSubmitError(null);
          setExistingAccountEmail(conflictingEmail);
          await onLogout({ preserveOnboardingDraft: true });
          return;
        }

        // 4. Ejecutar servicio transaccional idempotente por onboardingOperationId
        const result = await createComplexFn(
          authenticatedUser,
          input,
          environment,
          effectiveMethod,
          { operationId: onboardingOperationId }
        );
        completionResolvedRef.current = true;
        setAuthSubmissionState('idle');
        setSessionFallbackUser(null);
        markOnboardingDraftCompleted(result.complexId, result.complexName);
        clearOnboardingDraft();
        await onSuccess(result);
      } catch (err: any) {
        setAuthSubmissionState('idle');
        const code = String(err?.code || '').toLowerCase();
        if (code.includes('permission-denied')) {
          setSubmitError(
            'No se pudo validar el alta con los permisos actuales de tu cuenta. Verificá tu sesión o contactanos para ayudarte.'
          );
        } else {
          setSubmitError(
            err?.message || 'Ocurrió un error al crear el complejo. Intentá nuevamente.'
          );
        }
      } finally {
        setIsSubmitting(false);
        completionLockRef.current = false;
      }
    },
    [
      buildInputObject,
      collaboratorData,
      createComplexFn,
      environment,
      environmentAccessStatus,
      expiredTrialComplex,
      hasExistingAccess,
      lastGoogleSignInIsNewUser,
      onboardingOperationId,
      onLogout,
      onSuccess,
      routeToFirstInvalidStep,
      selectedAuthMethod,
    ]
  );

  // Sincronización entre pestañas via Broadcast/localStorage y snapshot de collaboratorData
  useEffect(() => {
    const resolveFromCrossTab = (complexId: string, complexName?: string | null) => {
      if (completionResolvedRef.current) return;
      completionResolvedRef.current = true;
      setAuthSubmissionState('idle');
      setSessionFallbackUser(null);
      clearOnboardingDraft();
      void onSuccess({
        complexId,
        complexName: complexName || name.trim() || 'Tu complejo',
        timeZone,
        trialEndsAtMs: 0,
        ownerName: ownerName.trim() || undefined,
        alreadyCompleted: true,
      });
    };

    const colabWithOp = collaboratorData as
      | (CollaboratorProfile & { selfServiceOperationId?: string })
      | null
      | undefined;
    if (
      colabWithOp?.selfServiceOnboardingConsumed === true &&
      colabWithOp.selfServiceComplexId &&
      colabWithOp.selfServiceOperationId === onboardingOperationId
    ) {
      const matchedName = colabWithOp.memberships?.find(
        (m) => m.complexId === colabWithOp.selfServiceComplexId
      )?.complexName;
      resolveFromCrossTab(colabWithOp.selfServiceComplexId, matchedName);
      return;
    }

    if (typeof window === 'undefined') return;
    const handleStorageChange = (event: StorageEvent) => {
      if (event.key !== ONBOARDING_DRAFT_STORAGE_KEY || !event.newValue) return;
      try {
        const parsed = sanitizeOnboardingDraft(JSON.parse(event.newValue));
        if (
          parsed?.completedComplexId &&
          parsed.onboardingOperationId === onboardingOperationId
        ) {
          resolveFromCrossTab(parsed.completedComplexId, parsed.completedComplexName);
        }
      } catch {}
    };

    window.addEventListener('storage', handleStorageChange);
    return () => window.removeEventListener('storage', handleStorageChange);
  }, [collaboratorData, name, onboardingOperationId, onSuccess, ownerName, timeZone]);

  const handleRefreshVerification = useCallback(async (): Promise<FirebaseUser | null> => {
    if (onRefreshAuthUser) {
      return onRefreshAuthUser();
    }
    const targetUser = effectiveUser;
    const outcome = await refreshEmailVerificationStatus(targetUser);
    if (outcome.status === 'verified' || outcome.status === 'pending') {
      return outcome.user;
    }
    return targetUser;
  }, [onRefreshAuthUser, effectiveUser]);

  // Limpiar estados pendientes huérfanos sin romper solicitudes activas en vuelo
  useEffect(() => {
    if (authSubmissionState === 'idle') return;
    if (authLoading) return;
    if (effectiveUser) return;

    if (
      authSubmissionState === 'email_register_in_flight' ||
      authSubmissionState === 'email_login_in_flight'
    ) {
      if (inFlightEmailAuthRef.current) return;
      setAuthSubmissionState('idle');
      return;
    }

    if (authSubmissionState === 'google_in_flight') {
      if (authErrorCode === 'auth/account-exists-with-different-credential') {
        setAuthSubmissionState('idle');
        setExistingAccountEmail(ownerEmail.trim());
        onClearAuthError?.();
        return;
      }
      if (authError || !effectiveUser) {
        setAuthSubmissionState('idle');
      }
      return;
    }

    if (
      authSubmissionState === 'awaiting_email_verification' ||
      authSubmissionState === 'ready_to_finalize'
    ) {
      setAuthSubmissionState('idle');
    }
  }, [authSubmissionState, effectiveUser, authLoading, authError, authErrorCode, ownerEmail, onClearAuthError]);

  // Efecto reactivo que completa el alta cuando Auth + verificación terminan (incluye recargas/redirecciones)
  useEffect(() => {
    if (
      authSubmissionState !== 'google_in_flight' &&
      authSubmissionState !== 'awaiting_email_verification' &&
      authSubmissionState !== 'ready_to_finalize'
    ) {
      return;
    }
    if (existingAccountEmail) return;
    if (!effectiveUser) return;
    if (authLoading) return;

    const inferredMethod =
      classifyUserAuthProvider(effectiveUser) === 'password'
        ? 'email_password'
        : selectedAuthMethod;

    if (inferredMethod === 'email_password' && effectiveUser.emailVerified !== true) {
      if (authSubmissionState !== 'awaiting_email_verification') {
        setAuthSubmissionState('awaiting_email_verification');
      }
      return;
    }

    if (environment === 'staging' && environmentAccessStatus !== 'authorized') return;
    void finalizeAuthenticatedRegistration(effectiveUser, inferredMethod);
  }, [
    authSubmissionState,
    effectiveUser,
    authLoading,
    environment,
    environmentAccessStatus,
    existingAccountEmail,
    selectedAuthMethod,
    finalizeAuthenticatedRegistration,
  ]);

  const handleContinueWithGoogleClick = async () => {
    if (isSubmitting || hasPendingAuthSubmission) return;
    setSubmitError(null);
    setExistingAccountEmail(null);
    onClearAuthError?.();
    setSelectedAuthMethod('google');

    const input = buildInputObject();
    const s1 = validateComplexOnboardingStep1(input);
    const s2 = validateComplexOnboardingStep2(input);
    if (routeToFirstInvalidStep(s1, s2)) {
      return;
    }

    // Si ya hay un usuario conectado con otro correo distinto al declarado, cerramos sesión antes de pedir Google Auth
    if (
      effectiveUser &&
      (effectiveUser.email || '').trim().toLowerCase() !== input.ownerEmail.trim().toLowerCase()
    ) {
      setSessionFallbackUser(null);
      await onLogout({ preserveOnboardingDraft: true });
    }

    // Si ya venía autenticado con el mismo correo verificado (ej. desde AccessDeniedView), completar directo
    if (
      effectiveUser &&
      effectiveUser.emailVerified === true &&
      (effectiveUser.email || '').trim().toLowerCase() === input.ownerEmail.trim().toLowerCase()
    ) {
      setAuthSubmissionState('ready_to_finalize');
      return;
    }

    setAuthSubmissionState('google_in_flight');
    const signedInUser = await onAuthenticateWithGoogle();
    if (!signedInUser) {
      // Cancelación, redirección o cierre del popup: conservamos todos los datos para reintentar o continuar tras volver
      setAuthSubmissionState('idle');
    } else {
      setSessionFallbackUser(signedInUser);
      setAuthSubmissionState('ready_to_finalize');
    }
  };

  if (
    (prodAccountBlocked || selfServiceAlreadyConsumedElsewhere) &&
    !hasPendingAuthSubmission &&
    !existingAccountEmail
  ) {
    return (
      <div
        data-onboarding-complex-theme={themeAttr}
        className={`min-h-[100dvh] w-full flex flex-col ${
          isSystemTheme
            ? `${outerBgClass} text-white`
            : 'bg-[#F6F8F7] dark:bg-slate-950 text-slate-900 dark:text-slate-100'
        }`}
        style={isSystemTheme ? { backgroundColor: outerBgColor } : undefined}
      >
        <header className="w-full max-w-2xl mx-auto px-4 sm:px-6 pt-5 pb-3 flex items-center justify-between">
          <button
            type="button"
            onClick={() => {
              clearOnboardingDraft();
              onCancel();
            }}
            className={`min-h-[44px] px-3 -ml-2 inline-flex items-center gap-2 rounded-full text-sm font-semibold transition-colors cursor-pointer ${
              isSystemTheme
                ? 'text-white/85 hover:bg-white/15'
                : 'text-slate-600 dark:text-slate-300 hover:bg-slate-200/70 dark:hover:bg-slate-800'
            }`}
          >
            <ArrowLeft className="w-5 h-5" />
            <span>Volver</span>
          </button>
          <img
            src={APP_BRANDING.squareLogoSrc}
            alt="Jogo"
            className="w-9 h-9 rounded-xl object-cover border border-slate-200 dark:border-slate-700"
          />
        </header>

        <main className="flex-1 w-full max-w-lg mx-auto px-4 py-8 flex items-center justify-center">
          <div className="w-full bg-white dark:bg-slate-900 rounded-3xl border border-slate-200 dark:border-slate-800 p-6 sm:p-8 text-center shadow-lg">
            <div className="w-14 h-14 mx-auto rounded-2xl bg-emerald-50 dark:bg-emerald-950/60 text-[#129D44] flex items-center justify-center mb-4">
              <ShieldCheck className="w-7 h-7" />
            </div>
            <h1 className="text-xl font-extrabold text-slate-900 dark:text-white mb-2">
              {collaboratorData?.selfServiceOnboardingConsumed
                ? 'Tu cuenta ya registró un complejo autónomo'
                : 'Tu cuenta ya tiene un complejo asociado'}
            </h1>
            <p className="text-sm text-slate-600 dark:text-slate-300 leading-relaxed mb-6">
              El alta autónoma con prueba gratuita de 7 días se aplica una sola vez por cuenta. Si ya gestionás un complejo o querés sumar una nueva sede, escribinos y te ayudamos al instante.
            </p>
            <button
              type="button"
              onClick={() => {
                clearOnboardingDraft();
                onCancel();
              }}
              className="w-full min-h-[48px] rounded-full bg-[#129D44] hover:bg-[#0f853a] text-white font-bold text-sm transition-colors cursor-pointer"
            >
              {hasExistingAccess ? 'Volver a mi complejo' : 'Volver'}
            </button>
          </div>
        </main>
      </div>
    );
  }

  const displayedWelcomeError =
    submitError ||
    (authError === 'popup-closed'
      ? 'La ventana de Google fue cerrada antes de completar el alta. Tus datos siguen guardados para reintentar.'
      : authError);

  // Paso 1 — Datos personales (reemplaza por completo el antiguo onboarding)
  if (step === 1) {
    return (
      <div
        translate="no"
        data-onboarding-complex-theme={themeAttr}
        className={`notranslate min-h-[100dvh] w-full overflow-x-hidden overflow-y-auto font-['Source_Sans_3',system-ui,sans-serif] ${
          isSystemTheme ? `${outerBgClass} sm:py-6 sm:px-4` : 'bg-white'
        }`}
        style={{ backgroundColor: outerBgColor }}
      >
        <div
          className={`w-full max-w-[430px] mx-auto flex flex-col px-[9.2%] pb-[calc(env(safe-area-inset-bottom)+24px)] ${
            isSystemTheme
              ? 'min-h-[100dvh] sm:min-h-0 bg-white sm:rounded-3xl sm:shadow-2xl'
              : 'min-h-[100dvh]'
          }`}
        >
          <OnboardingHeader
            currentStep={1}
            totalSteps={3}
            onBack={handlePrevStep}
            disabled={isSubmitting || hasPendingAuthSubmission}
          />
          <OnboardingProgressBar currentStep={1} totalSteps={3} />
          <main className="flex-1 flex flex-col w-full">
            <PersonalDataStep
              ownerName={ownerName}
              ownerPhone={ownerPhone}
              ownerPhoneCountryCode={ownerPhoneCountryCode}
              ownerEmail={ownerEmail}
              complexContext={{
                countryCode,
                country,
                timeZone,
              }}
              fieldErrors={fieldErrors}
              isValid={isPersonalDataValid}
              onChangeOwnerName={(nextValue) => {
                setOwnerName(nextValue);
                if (fieldErrors.ownerName) setFieldErrors((p) => ({ ...p, ownerName: undefined }));
              }}
              onChangeOwnerPhone={(nextValue, meta) => {
                setOwnerPhone(nextValue);
                const cleaned = cleanRawPhoneInput(nextValue);
                if ((cleaned.startsWith('+') || cleaned.startsWith('00')) && meta.countryCode) {
                  setOwnerPhoneCountryCode(meta.countryCode);
                  setOwnerPhoneManual(true);
                } else if (meta.countryCode && !ownerPhoneCountryCode) {
                  setOwnerPhoneCountryCode(meta.countryCode);
                } else if (cleaned && ownerPhoneCountryCode) {
                  setOwnerPhoneManual(true);
                }
                if (fieldErrors.ownerPhone) {
                  setFieldErrors((p) => ({ ...p, ownerPhone: undefined }));
                }
              }}
              onChangeOwnerPhoneCountry={(nextCountryCode) => {
                setOwnerPhoneCountryCode(nextCountryCode);
                setOwnerPhoneManual(true);
                if (fieldErrors.ownerPhone) {
                  setFieldErrors((p) => ({ ...p, ownerPhone: undefined }));
                }
              }}
              onChangeOwnerEmail={(nextValue) => {
                setOwnerEmail(nextValue);
                if (fieldErrors.ownerEmail) setFieldErrors((p) => ({ ...p, ownerEmail: undefined }));
              }}
              onNext={handleNextStep}
            />
          </main>
        </div>
      </div>
    );
  }

  // Paso 2 — Datos del complejo (2A Ubicación, 2B Nombre y teléfono comercial)
  if (step === 2) {
    return (
      <div
        translate="no"
        data-onboarding-complex-theme={themeAttr}
        className={`notranslate min-h-[100dvh] w-full overflow-x-hidden overflow-y-auto font-['Source_Sans_3',system-ui,sans-serif] ${
          isSystemTheme ? `${outerBgClass} sm:py-6 sm:px-4` : 'bg-white'
        }`}
        style={{ backgroundColor: outerBgColor }}
      >
        <div
          className={`w-full max-w-[430px] mx-auto flex flex-col px-[9.2%] pb-[calc(env(safe-area-inset-bottom)+24px)] ${
            isSystemTheme
              ? 'min-h-[100dvh] sm:min-h-0 bg-white sm:rounded-3xl sm:shadow-2xl'
              : 'min-h-[100dvh]'
          }`}
        >
          <OnboardingHeader
            currentStep={2}
            totalSteps={3}
            onBack={handlePrevStep}
            disabled={isSubmitting || hasPendingAuthSubmission}
          />
          <OnboardingProgressBar currentStep={2} totalSteps={3} />
          <main className="flex-1 flex flex-col w-full">
            {complexSubStep === 'location' ? (
              <ComplexLocationStep
                country={country}
                countryCode={countryCode}
                province={province}
                locality={locality}
                address={address}
                fieldErrors={fieldErrors}
                isLocating={isLocating}
                isReverseGeocoding={isReverseGeocoding}
                locationFeedback={locationFeedback}
                isValid={isComplexLocationValid}
                onRequestGeolocation={() => void handleRequestGps()}
                onSelectCountry={handleSelectCountry}
                onSelectProvince={handleSelectProvince}
                onSelectCity={handleSelectCity}
                onChangeAddress={(nextAddress) => {
                  setAddress(nextAddress);
                  if (fieldErrors.address) setFieldErrors((p) => ({ ...p, address: undefined }));
                }}
                onContinue={handleNextStep}
              />
            ) : (
              <ComplexDetailsStep
                name={name}
                phone={phone}
                phoneCountryCode={phoneCountryCode}
                complexContext={{
                  countryCode,
                  country,
                  timeZone,
                }}
                fieldErrors={fieldErrors}
                isValid={isComplexDetailsValid}
                onChangeName={(nextName) => {
                  setName(nextName);
                  if (fieldErrors.name) setFieldErrors((p) => ({ ...p, name: undefined }));
                }}
                onChangePhone={(nextValue, meta) => {
                  setPhone(nextValue);
                  const cleaned = cleanRawPhoneInput(nextValue);
                  if ((cleaned.startsWith('+') || cleaned.startsWith('00')) && meta.countryCode) {
                    setPhoneCountryCode(meta.countryCode);
                    setPhoneCountryManual(true);
                  } else if (meta.countryCode && !phoneCountryCode) {
                    setPhoneCountryCode(meta.countryCode);
                  }
                  if (fieldErrors.phone) {
                    setFieldErrors((p) => ({ ...p, phone: undefined }));
                  }
                }}
                onChangePhoneCountry={(nextCountryCode) => {
                  setPhoneCountryCode(nextCountryCode);
                  setPhoneCountryManual(true);
                  if (fieldErrors.phone) {
                    setFieldErrors((p) => ({ ...p, phone: undefined }));
                  }
                }}
                onNext={handleNextStep}
              />
            )}
          </main>
        </div>
      </div>
    );
  }

  // Paso 3 — Finalizar registro (reutiliza íntegramente el flujo Auth/Google/Email existente)
  return (
    <div
      translate="no"
      data-onboarding-complex-theme={themeAttr}
      className={`notranslate min-h-[100dvh] w-full text-slate-900 overflow-x-hidden overflow-y-auto font-['Source_Sans_3',system-ui,sans-serif] selection:bg-[#019F3A] selection:text-white ${
        isSystemTheme ? `${outerBgClass} sm:py-6 sm:px-4` : 'bg-white'
      }`}
      style={{ backgroundColor: outerBgColor }}
    >
      <div
        className={`w-full max-w-[430px] mx-auto flex flex-col px-[9.2%] pb-[calc(env(safe-area-inset-bottom)+24px)] ${
          isSystemTheme
            ? 'min-h-[100dvh] sm:min-h-0 bg-white sm:rounded-3xl sm:shadow-2xl'
            : 'min-h-[100dvh]'
        }`}
      >
        <OnboardingHeader
          currentStep={3}
          totalSteps={3}
          onBack={handlePrevStep}
          disabled={isSubmitting || hasPendingAuthSubmission}
        />
        <OnboardingProgressBar currentStep={3} totalSteps={3} />

        <main className="flex-1 flex flex-col w-full pb-2">
          <FinalizeRegistrationStep
            complexName={name}
            declaredEmail={ownerEmail}
            ownerName={ownerName}
            environment={environment}
            displayedError={displayedWelcomeError}
            isSubmitting={isSubmitting}
            hasPendingAuthSubmission={hasPendingAuthSubmission}
            pendingVerificationUser={
              effectiveUser && effectiveUser.emailVerified !== true ? effectiveUser : null
            }
            verificationEmailMeta={verificationEmailMeta}
            registerWithEmailFn={registerWithEmailFn}
            existingAccountEmail={existingAccountEmail}
            onEditOwnerData={handleUseAnotherEmail}
            onUseAnotherEmail={handleUseAnotherEmail}
            onExistingEmailDetected={(detectedEmail) => {
              inFlightEmailAuthRef.current = false;
              setAuthSubmissionState('idle');
              setSubmitError(null);
              onClearAuthError?.();
              setExistingAccountEmail(detectedEmail);
            }}
            onGoToLogin={handleGoToLogin}
            onBeforeCreateAccount={() => {
              const input = buildInputObject();
              const s1 = validateComplexOnboardingStep1(input);
              const s2 = validateComplexOnboardingStep2(input);
              if (routeToFirstInvalidStep(s1, s2)) {
                inFlightEmailAuthRef.current = false;
                return false;
              }
              inFlightEmailAuthRef.current = true;
              setSubmitError(null);
              setExistingAccountEmail(null);
              onClearAuthError?.();
              setSelectedAuthMethod('email_password');
              setAuthSubmissionState('email_register_in_flight');
              return true;
            }}
            onAuthRequestError={() => {
              inFlightEmailAuthRef.current = false;
              setAuthSubmissionState('idle');
            }}
            onRegisteredPendingVerification={({
              user: registeredUser,
              verificationEmailSent,
              verificationError,
            }) => {
              inFlightEmailAuthRef.current = false;
              setVerificationEmailMeta({
                sent: verificationEmailSent,
                error: verificationError || null,
              });
              setSessionFallbackUser(registeredUser);
              setAuthSubmissionState('awaiting_email_verification');
            }}
            onSignedInExistingUser={(signedUser) => {
              inFlightEmailAuthRef.current = false;
              setAuthSubmissionState('idle');
              setSessionFallbackUser(null);
              setSubmitError(null);
              setExistingAccountEmail((signedUser.email || ownerEmail || '').trim());
              void onLogout({ preserveOnboardingDraft: true });
            }}
            onCancelEmailSection={() => {
              inFlightEmailAuthRef.current = false;
              setSelectedAuthMethod('google');
              setAuthSubmissionState('idle');
            }}
            onContinueWithGoogle={() => void handleContinueWithGoogleClick()}
            onCheckVerification={handleRefreshVerification}
            onVerifiedUser={(verifiedUser) => {
              setSessionFallbackUser(verifiedUser);
              setSelectedAuthMethod('email_password');
              setAuthSubmissionState('ready_to_finalize');
              void finalizeAuthenticatedRegistration(verifiedUser, 'email_password');
            }}
            onLogoutPendingVerification={async () => {
              inFlightEmailAuthRef.current = false;
              setSessionFallbackUser(null);
              setAuthSubmissionState('idle');
              await onLogout({ preserveOnboardingDraft: true });
            }}
          />
        </main>
      </div>
    </div>
  );
};

export default OnboardingComplexView;
