import React, { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  ArrowLeft,
  ArrowRight,
  Building2,
  CheckCircle2,
  Globe,
  Loader2,
  LocateFixed,
  Mail,
  MapPin,
  ShieldCheck,
  Sparkles,
  User as UserIcon,
} from 'lucide-react';
import { PhoneInput } from './shared/PhoneInput';
import {
  cleanRawPhoneInput,
  normalizePhoneCountryCode,
  resolveComplexPhoneCountryCode,
  resolveInitialPhoneCountry,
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
  DEFAULT_MAP_CENTER,
  areValidCoordinates,
  formatTimeZoneWithOffset,
  getBrowserDetectedTimeZone,
  getSelectableTimeZones,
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
  ONBOARDING_TRIAL_DURATION_MS,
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
  type OnboardingWizardStep,
} from '../lib/onboardingDraftStorage';
import { hasAccountAssociatedComplex } from '../lib/authEntryResolution';
import type { EnvironmentAccessStatus } from '../lib/environmentAccess';
import type { CollaboratorProfile, ComplexLocationSource } from '../types';
import { EmailPasswordRegisterSection } from './auth/EmailPasswordRegisterSection';
import { EmailVerificationPendingCard } from './auth/EmailVerificationPendingCard';

const OnboardingLocationMap = lazy(() => import('./OnboardingLocationMap'));

const GoogleIcon: React.FC = () => (
  <svg className="w-[18px] h-[18px] shrink-0" viewBox="0 0 24 24" aria-hidden="true">
    <path
      fill="#4285F4"
      d="M23.745 12.27c0-.7-.06-1.4-.19-2.07H12v4.51h6.6c-.29 1.52-1.14 2.82-2.4 3.68v3.05h3.88c2.27-2.09 3.66-5.17 3.66-9.17z"
    />
    <path
      fill="#34A853"
      d="M12 24c3.24 0 5.95-1.08 7.93-2.91l-3.88-3.05c-1.08.72-2.45 1.16-4.05 1.16-3.12 0-5.77-2.1-6.72-4.93H1.25v3.15C3.26 21.36 7.34 24 12 24z"
    />
    <path
      fill="#FBBC05"
      d="M5.28 14.27c-.25-.72-.38-1.49-.38-2.27s.13-1.55.38-2.27V6.58H1.25C.45 8.18 0 9.99 0 12s.45 3.82 1.25 5.42l4.03-3.15z"
    />
    <path
      fill="#EA4335"
      d="M12 4.77c1.77 0 3.35.61 4.6 1.8l3.42-3.42C17.95 1.19 15.24 0 12 0 7.34 0 3.26 2.64 1.25 6.58l4.03 3.15c.95-2.83 3.6-4.96 6.72-4.96z"
    />
  </svg>
);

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
  collaboratorData?: CollaboratorProfile | null;
  expiredTrialComplex?: { id: string } | { complexId: string } | null;
  hasExistingAccess?: boolean;
  onAuthenticateWithGoogle: () => Promise<FirebaseUser | null>;
  onRefreshAuthUser?: () => Promise<FirebaseUser | null>;
  onLogout: (options?: { preserveOnboardingDraft?: boolean }) => Promise<void>;
  onClearAuthError?: () => void;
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

const STEP_META: Array<{ id: OnboardingWizardStep; label: string }> = [
  { id: 1, label: 'Mi complejo' },
  { id: 2, label: 'Mis datos' },
  { id: 3, label: 'Bienvenida' },
];

export const OnboardingComplexView: React.FC<OnboardingComplexViewProps> = ({
  user,
  environment,
  environmentAccessStatus = 'idle',
  authLoading = false,
  authError = null,
  collaboratorData,
  expiredTrialComplex = null,
  hasExistingAccess = false,
  onAuthenticateWithGoogle,
  onRefreshAuthUser,
  onLogout,
  onClearAuthError,
  onCancel,
  onSuccess,
  createComplexFn = createSelfServiceComplexOnboarding,
  registerWithEmailFn,
  locationDepsOverride,
}) => {
  const initialDraft = useMemo(() => loadOnboardingDraft(), []);
  const [onboardingOperationId] = useState<string>(
    () => initialDraft?.onboardingOperationId || createOnboardingOperationId()
  );

  const [step, setStep] = useState<OnboardingWizardStep>(() => initialDraft?.step || 1);

  // Formulario 1 — Mi complejo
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
    () => initialDraft?.timeZone || getBrowserDetectedTimeZone() || DEFAULT_COMPLEX_TIMEZONE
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
      initialDraft?.timeZone || getBrowserDetectedTimeZone() || DEFAULT_COMPLEX_TIMEZONE;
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
      initialDraft?.timeZone || getBrowserDetectedTimeZone() || DEFAULT_COMPLEX_TIMEZONE;
    const draftSuggested = resolveComplexPhoneCountryCode({
      countryCode: initialDraft?.countryCode,
      country: initialDraft?.country,
      timeZone: fallbackTz,
    });
    return Boolean(draftCountry && draftSuggested && draftCountry !== draftSuggested);
  });

  // Formulario 2 — Mis datos (exactamente 3 campos)
  const [ownerName, setOwnerName] = useState(
    () => initialDraft?.ownerName || user?.displayName?.trim() || ''
  );
  const [ownerEmail, setOwnerEmail] = useState(
    () => initialDraft?.ownerEmail || user?.email?.trim() || ''
  );
  const [ownerPhone, setOwnerPhone] = useState(() => initialDraft?.ownerPhone || '');
  const [ownerPhoneCountryCode, setOwnerPhoneCountryCode] = useState<string>(() => {
    const fallbackTz =
      initialDraft?.timeZone || getBrowserDetectedTimeZone() || DEFAULT_COMPLEX_TIMEZONE;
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
      initialDraft?.timeZone || getBrowserDetectedTimeZone() || DEFAULT_COMPLEX_TIMEZONE;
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
  const [authSubmissionState, setAuthSubmissionState] = useState<OnboardingAuthSubmissionState>(() =>
    initialDraft ? resolveDraftAuthSubmissionState(initialDraft) : 'idle'
  );
  const [selectedAuthMethod, setSelectedAuthMethod] = useState<'google' | 'email_password'>(
    () => initialDraft?.authMethod || 'google'
  );
  const [showEmailRegisterSection, setShowEmailRegisterSection] = useState<boolean>(
    () =>
      initialDraft?.authMethod === 'email_password' &&
      resolveDraftAuthSubmissionState(initialDraft) !== 'awaiting_email_verification'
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

  // Sincroniza la sugerencia inicial de prefijo según la ubicación del complejo
  // únicamente cuando el usuario no haya elegido o modificado un prefijo manualmente.
  useEffect(() => {
    if (!suggestedComplexCountry) return;
    if (!phoneCountryManual) {
      setPhoneCountryCode((prev) =>
        prev === suggestedComplexCountry ? prev : suggestedComplexCountry
      );
    }
    if (!ownerPhoneManual) {
      setOwnerPhoneCountryCode((prev) =>
        prev === suggestedComplexCountry ? prev : suggestedComplexCountry
      );
    }
  }, [suggestedComplexCountry, phoneCountryManual, ownerPhoneManual]);

  // Guardar borrador continuamente para sobrevivir a recargas, redirecciones y reintentos
  useEffect(() => {
    if (completionResolvedRef.current) return;
    saveOnboardingDraft({
      version: 2,
      step,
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
    if (step === 1) {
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

  const selectableTimeZones = useMemo(
    () => getSelectableTimeZones(timeZone),
    [timeZone]
  );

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
          if (resolved.country) setCountry(resolved.country);
          if (resolved.countryCode) setCountryCode(resolved.countryCode);
          if (resolved.province) setProvince(resolved.province);
          if (resolved.locality) setLocality(resolved.locality);
          if (resolved.address) setAddress(resolved.address);
          setFieldErrors((prev) => ({
            ...prev,
            country: resolved.country ? undefined : prev.country,
            province: resolved.province ? undefined : prev.province,
            locality: resolved.locality ? undefined : prev.locality,
            address: resolved.address ? undefined : prev.address,
          }));
          setLocationFeedback(
            resolved.completeness === 'complete'
              ? {
                  type: 'success',
                  text: 'Ubicación, datos geográficos y zona horaria completados. Podés ajustar el marcador o editar cualquier campo si hace falta.',
                }
              : {
                  type: 'warning',
                  text: 'Ubicación y zona horaria detectadas, pero algunos datos de dirección no vinieron completos. Revisá o completá los campos faltantes manualmente.',
                }
          );
        } else {
          setLocationFeedback({
            type: 'warning',
            text:
              resolved.reverseGeocodeMessage ||
              'No pudimos completar la dirección automáticamente, pero conservamos tus coordenadas y zona horaria. Podés completar los datos manualmente.',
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
        'No pudimos acceder a tu ubicación. Mové el marcador en el mapa o completá los datos manualmente.',
    });
    if (!areValidCoordinates(coordinates)) {
      const tzResolver = locationDepsOverride?.resolveTimeZone || resolveTimeZoneFromCoordinates;
      const tzRes = await tzResolver(DEFAULT_MAP_CENTER);
      setTimeZone(tzRes.timeZone);
      setTzAutoDetected(false);
    }
  };

  const handleToggleManualMode = () => {
    setIsManualAddressMode((prev) => {
      const next = !prev;
      if (next && !areValidCoordinates(coordinates)) {
        setLocationSource('manual');
      }
      return next;
    });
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

  const handleNextStep = () => {
    setSubmitError(null);
    onClearAuthError?.();
    if (step === 1) {
      const errors = validateComplexOnboardingStep1({
        name,
        country,
        countryCode,
        province,
        locality,
        address,
        timeZone,
        coordinates,
        locationSource,
        phone,
        phoneCountryCode,
      });
      setFieldErrors(errors);
      if (Object.keys(errors).length === 0) {
        setStep(2);
      }
      return;
    }
    if (step === 2) {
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
        setStep(3);
      }
    }
  };

  const handlePrevStep = () => {
    if (isSubmitting || hasPendingAuthSubmission) return;
    setSubmitError(null);
    onClearAuthError?.();
    setFieldErrors({});
    if (step > 1) {
      setStep((step - 1) as OnboardingWizardStep);
    } else {
      clearOnboardingDraft();
      onCancel();
    }
  };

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
        if (Object.keys(s1).length > 0) {
          setFieldErrors(s1);
          setAuthSubmissionState('idle');
          setStep(1);
          return;
        }
        const s2 = validateComplexOnboardingStep2(input);
        if (Object.keys(s2).length > 0) {
          setFieldErrors(s2);
          setAuthSubmissionState('idle');
          setStep(2);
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
            setShowEmailRegisterSection(false);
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

        // 3. Impedir segundo complejo autónomo si la cuenta ya consumió otra operación distinta
        const consumedOpId = (
          collaboratorData as (CollaboratorProfile & { selfServiceOperationId?: string }) | null
        )?.selfServiceOperationId;
        if (
          collaboratorData?.selfServiceOnboardingConsumed === true &&
          consumedOpId !== onboardingOperationId
        ) {
          setAuthSubmissionState('idle');
          clearOnboardingDraft();
          setSubmitError(
            'Esta cuenta ya tiene un complejo asociado o realizó el alta autónoma con prueba gratuita.'
          );
          return;
        }

        // En Producción también bloquear si ya posee otro complejo/membresía previa
        if (
          environment === 'production' &&
          hasAccountAssociatedComplex({
            hasAccess: hasExistingAccess,
            activeComplexId: hasExistingAccess ? 'existing' : null,
            collaboratorData,
            expiredTrialComplex,
          }) &&
          !(
            collaboratorData?.selfServiceOnboardingConsumed === true &&
            consumedOpId === onboardingOperationId
          )
        ) {
          setAuthSubmissionState('idle');
          clearOnboardingDraft();
          setSubmitError(
            'Esta cuenta ya tiene un complejo asociado o realizó el alta autónoma con prueba gratuita.'
          );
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
      onboardingOperationId,
      onLogout,
      onSuccess,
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
        trialEndsAtMs: Date.now() + ONBOARDING_TRIAL_DURATION_MS,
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
  }, [collaboratorData, name, onboardingOperationId, onSuccess, timeZone]);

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
  }, [authSubmissionState, effectiveUser, authLoading, authError]);

  // Efecto reactivo que completa el alta cuando Auth + verificación terminan (incluye recargas/redirecciones)
  useEffect(() => {
    if (
      authSubmissionState !== 'google_in_flight' &&
      authSubmissionState !== 'awaiting_email_verification' &&
      authSubmissionState !== 'ready_to_finalize'
    ) {
      return;
    }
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
    selectedAuthMethod,
    finalizeAuthenticatedRegistration,
  ]);

  const handleContinueWithGoogleClick = async () => {
    if (isSubmitting || hasPendingAuthSubmission) return;
    setSubmitError(null);
    onClearAuthError?.();
    setSelectedAuthMethod('google');
    setShowEmailRegisterSection(false);

    const input = buildInputObject();
    const s1 = validateComplexOnboardingStep1(input);
    if (Object.keys(s1).length > 0) {
      setFieldErrors(s1);
      setStep(1);
      return;
    }
    const s2 = validateComplexOnboardingStep2(input);
    if (Object.keys(s2).length > 0) {
      setFieldErrors(s2);
      setStep(2);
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

  if ((prodAccountBlocked || selfServiceAlreadyConsumedElsewhere) && !hasPendingAuthSubmission) {
    return (
      <div className="min-h-[100dvh] w-full bg-[#F6F8F7] dark:bg-slate-950 text-slate-900 dark:text-slate-100 flex flex-col">
        <header className="w-full max-w-2xl mx-auto px-4 sm:px-6 pt-5 pb-3 flex items-center justify-between">
          <button
            type="button"
            onClick={() => {
              clearOnboardingDraft();
              onCancel();
            }}
            className="min-h-[44px] px-3 -ml-2 inline-flex items-center gap-2 rounded-full text-sm font-semibold text-slate-600 dark:text-slate-300 hover:bg-slate-200/70 dark:hover:bg-slate-800 transition-colors cursor-pointer"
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

  return (
    <div className="min-h-[100dvh] w-full bg-[#F6F8F7] dark:bg-slate-950 text-slate-900 dark:text-slate-100 flex flex-col selection:bg-[#129D44] selection:text-white">
      {/* Cabecera */}
      <header className="w-full max-w-2xl mx-auto px-4 sm:px-6 pt-5 pb-3 flex items-center justify-between">
        <button
          type="button"
          onClick={handlePrevStep}
          disabled={isSubmitting || hasPendingAuthSubmission}
          className="min-h-[44px] px-3 -ml-2 inline-flex items-center gap-2 rounded-full text-sm font-semibold text-slate-700 dark:text-slate-200 hover:bg-slate-200/70 dark:hover:bg-slate-800 transition-colors cursor-pointer disabled:opacity-50"
        >
          <ArrowLeft className="w-5 h-5" />
          <span>{step === 1 ? 'Volver' : 'Atrás'}</span>
        </button>

        <div className="flex items-center gap-2.5">
          <span className="text-xs font-bold text-slate-500 dark:text-slate-400">
            Paso {step} de 3
          </span>
          <div className="w-9 h-9 rounded-xl overflow-hidden border border-slate-200 dark:border-slate-700 bg-white shadow-xs">
            <img
              src={APP_BRANDING.squareLogoSrc}
              onError={(e) => {
                const target = e.currentTarget;
                const fallback = APP_BRANDING.squareLogoFallbacks[0];
                if (fallback && !target.src.includes(fallback)) {
                  target.src = fallback;
                }
              }}
              alt="Jogo"
              className="w-full h-full object-cover"
            />
          </div>
        </div>
      </header>

      {/* Indicador de pasos */}
      <div className="w-full max-w-2xl mx-auto px-4 sm:px-6 pb-4">
        <div className="grid grid-cols-3 gap-2">
          {STEP_META.map((item) => {
            const isCompleted = step > item.id;
            const isCurrent = step === item.id;
            return (
              <div key={item.id} className="space-y-1.5">
                <div
                  className={`h-1.5 rounded-full transition-colors ${
                    isCompleted || isCurrent
                      ? 'bg-[#129D44]'
                      : 'bg-slate-200 dark:bg-slate-800'
                  }`}
                />
                <div
                  className={`text-[11px] font-semibold truncate ${
                    isCurrent
                      ? 'text-[#129D44] dark:text-emerald-400'
                      : isCompleted
                        ? 'text-slate-700 dark:text-slate-300'
                        : 'text-slate-400 dark:text-slate-500'
                  }`}
                >
                  {item.id}. {item.label}
                </div>
              </div>
            );
          })}
        </div>
      </div>

      {/* Contenido principal */}
      <main className="flex-1 w-full max-w-2xl mx-auto px-4 sm:px-6 pb-10">
        <div className="bg-white dark:bg-slate-900 rounded-3xl border border-slate-200/80 dark:border-slate-800 shadow-lg shadow-slate-200/40 dark:shadow-black/30 p-5 sm:p-8">
          {/* FORMULARIO 1: MI COMPLEJO */}
          {step === 1 && (
            <div className="space-y-5">
              <div>
                <h1 className="text-xl sm:text-2xl font-extrabold text-slate-900 dark:text-white tracking-tight">
                  Datos de mi complejo
                </h1>
                <p className="text-sm text-slate-500 dark:text-slate-400 mt-1">
                  Podés compartir tu ubicación para completar el mapa y los datos geográficos automáticamente, o cargarlos manualmente.
                </p>
              </div>

              {/* 1. Nombre del complejo */}
              <div>
                <label
                  htmlFor="onboarding-complex-name"
                  className="block text-xs font-bold text-slate-700 dark:text-slate-300 mb-1.5"
                >
                  Nombre del complejo
                </label>
                <div className="relative">
                  <Building2 className="w-4 h-4 text-slate-400 absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none" />
                  <input
                    id="onboarding-complex-name"
                    type="text"
                    value={name}
                    onChange={(e) => {
                      setName(e.target.value);
                      if (fieldErrors.name) setFieldErrors((p) => ({ ...p, name: undefined }));
                    }}
                    placeholder="Ej. Complejo Sur Pádel & Fútbol"
                    className="w-full min-h-[48px] pl-10 pr-4 py-2.5 rounded-2xl border border-slate-200 dark:border-slate-700 bg-slate-50/70 dark:bg-slate-800/70 text-sm text-slate-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-[#129D44]/40 focus:border-[#129D44]"
                  />
                </div>
                {fieldErrors.name && (
                  <p className="text-xs text-red-600 dark:text-red-400 mt-1 font-medium">
                    {fieldErrors.name}
                  </p>
                )}
              </div>

              {/* Ubicación asistida por GPS + mapa interactivo */}
              <div className="space-y-3">
                <div className="flex flex-col sm:flex-row gap-2.5">
                  <button
                    type="button"
                    onClick={handleRequestGps}
                    disabled={isLocating}
                    className="flex-1 min-h-[44px] px-4 rounded-2xl bg-emerald-50 hover:bg-emerald-100 dark:bg-emerald-950/50 dark:hover:bg-emerald-950/80 text-[#129D44] dark:text-emerald-400 border border-emerald-200 dark:border-emerald-800/70 font-bold text-xs sm:text-sm flex items-center justify-center gap-2 transition-colors cursor-pointer disabled:opacity-60"
                  >
                    {isLocating ? (
                      <Loader2 className="w-4 h-4 animate-spin" />
                    ) : (
                      <LocateFixed className="w-4 h-4" />
                    )}
                    <span>{isLocating ? 'Obteniendo ubicación...' : 'Usar mi ubicación actual'}</span>
                  </button>

                  <button
                    type="button"
                    onClick={handleToggleManualMode}
                    className="min-h-[44px] px-4 rounded-2xl bg-slate-100 hover:bg-slate-200/80 dark:bg-slate-800 dark:hover:bg-slate-700 text-slate-700 dark:text-slate-200 font-semibold text-xs sm:text-sm transition-colors cursor-pointer"
                  >
                    {isManualAddressMode ? 'Mostrar mapa interactivo' : 'Cargar sin mapa'}
                  </button>
                </div>

                {locationFeedback && (
                  <div
                    className={`px-3.5 py-2.5 rounded-2xl text-xs leading-relaxed border ${
                      locationFeedback.type === 'success'
                        ? 'bg-emerald-50 dark:bg-emerald-950/40 border-emerald-200 dark:border-emerald-800 text-emerald-800 dark:text-emerald-200'
                        : locationFeedback.type === 'warning'
                          ? 'bg-amber-50 dark:bg-amber-950/40 border-amber-200 dark:border-amber-800 text-amber-800 dark:text-amber-200'
                          : 'bg-slate-50 dark:bg-slate-800 border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-300'
                    }`}
                  >
                    {locationFeedback.text}
                  </div>
                )}

                {!isManualAddressMode && (
                  <div className="space-y-2">
                    {locationDepsOverride?.mapComponent ? (
                      <locationDepsOverride.mapComponent
                        coordinates={coordinates}
                        heightClassName="h-60 sm:h-68"
                        onChangeCoordinates={(nextCoords) => {
                          void handleCoordinatesSelected(
                            nextCoords,
                            locationSource === 'gps' ? 'gps' : 'map',
                            { immediateGeocode: false }
                          );
                        }}
                      />
                    ) : (
                      <Suspense
                        fallback={
                          <div className="w-full h-60 sm:h-68 rounded-2xl border border-slate-200 dark:border-slate-700 bg-slate-100 dark:bg-slate-800 flex items-center justify-center text-xs text-slate-500 gap-2">
                            <Loader2 className="w-4 h-4 animate-spin text-[#129D44]" />
                            <span>Cargando mapa...</span>
                          </div>
                        }
                      >
                        <OnboardingLocationMap
                          coordinates={coordinates}
                          heightClassName="h-60 sm:h-68"
                          onChangeCoordinates={(nextCoords) => {
                            void handleCoordinatesSelected(
                              nextCoords,
                              locationSource === 'gps' ? 'gps' : 'map',
                              { immediateGeocode: false }
                            );
                          }}
                        />
                      </Suspense>
                    )}

                    <div className="flex items-center justify-between text-[11px] text-slate-500 dark:text-slate-400 px-1">
                      <span>
                        {areValidCoordinates(coordinates)
                          ? `Pin confirmado en ${coordinates.lat.toFixed(5)}, ${coordinates.lng.toFixed(5)}`
                          : 'Tocá el mapa o mové el marcador para señalar la ubicación exacta'}
                      </span>
                      {isReverseGeocoding && (
                        <span className="inline-flex items-center gap-1 text-[#129D44] font-semibold">
                          <Loader2 className="w-3 h-3 animate-spin" />
                          <span>Completando datos...</span>
                        </span>
                      )}
                    </div>
                  </div>
                )}
              </div>

              {/* 2, 3 y 4. País, Provincia/Estado/Departamento y Ciudad/Localidad */}
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                <div>
                  <label
                    htmlFor="onboarding-country"
                    className="block text-xs font-bold text-slate-700 dark:text-slate-300 mb-1.5"
                  >
                    País
                  </label>
                  <input
                    id="onboarding-country"
                    type="text"
                    value={country}
                    onChange={(e) => {
                      const nextCountry = e.target.value;
                      setCountry(nextCountry);
                      setCountryCode(resolveComplexPhoneCountryCode({ country: nextCountry }) || '');
                      if (fieldErrors.country) setFieldErrors((p) => ({ ...p, country: undefined }));
                    }}
                    placeholder="Ej. Argentina"
                    className="w-full min-h-[46px] px-3.5 py-2.5 rounded-2xl border border-slate-200 dark:border-slate-700 bg-slate-50/70 dark:bg-slate-800/70 text-sm text-slate-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-[#129D44]/40 focus:border-[#129D44]"
                  />
                  {fieldErrors.country && (
                    <p className="text-xs text-red-600 dark:text-red-400 mt-1 font-medium">
                      {fieldErrors.country}
                    </p>
                  )}
                </div>

                <div>
                  <label
                    htmlFor="onboarding-province"
                    className="block text-xs font-bold text-slate-700 dark:text-slate-300 mb-1.5"
                  >
                    Provincia, estado o departamento
                  </label>
                  <input
                    id="onboarding-province"
                    type="text"
                    value={province}
                    onChange={(e) => {
                      setProvince(e.target.value);
                      if (fieldErrors.province) setFieldErrors((p) => ({ ...p, province: undefined }));
                    }}
                    placeholder="Ej. Córdoba"
                    className="w-full min-h-[46px] px-3.5 py-2.5 rounded-2xl border border-slate-200 dark:border-slate-700 bg-slate-50/70 dark:bg-slate-800/70 text-sm text-slate-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-[#129D44]/40 focus:border-[#129D44]"
                  />
                  {fieldErrors.province && (
                    <p className="text-xs text-red-600 dark:text-red-400 mt-1 font-medium">
                      {fieldErrors.province}
                    </p>
                  )}
                </div>

                <div>
                  <label
                    htmlFor="onboarding-locality"
                    className="block text-xs font-bold text-slate-700 dark:text-slate-300 mb-1.5"
                  >
                    Ciudad o localidad
                  </label>
                  <input
                    id="onboarding-locality"
                    type="text"
                    value={locality}
                    onChange={(e) => {
                      setLocality(e.target.value);
                      if (fieldErrors.locality) setFieldErrors((p) => ({ ...p, locality: undefined }));
                    }}
                    placeholder="Ej. Villa Carlos Paz"
                    className="w-full min-h-[46px] px-3.5 py-2.5 rounded-2xl border border-slate-200 dark:border-slate-700 bg-slate-50/70 dark:bg-slate-800/70 text-sm text-slate-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-[#129D44]/40 focus:border-[#129D44]"
                  />
                  {fieldErrors.locality && (
                    <p className="text-xs text-red-600 dark:text-red-400 mt-1 font-medium">
                      {fieldErrors.locality}
                    </p>
                  )}
                </div>
              </div>

              {/* 5. Ubicación exacta del complejo */}
              <div>
                <label
                  htmlFor="onboarding-address"
                  className="block text-xs font-bold text-slate-700 dark:text-slate-300 mb-1.5"
                >
                  Ubicación exacta del complejo
                </label>
                <div className="relative">
                  <MapPin className="w-4 h-4 text-slate-400 absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none" />
                  <input
                    id="onboarding-address"
                    type="text"
                    value={address}
                    onChange={(e) => {
                      setAddress(e.target.value);
                      if (fieldErrors.address) setFieldErrors((p) => ({ ...p, address: undefined }));
                    }}
                    placeholder="Ej. Av. Corrientes 1234"
                    className="w-full min-h-[48px] pl-10 pr-4 py-2.5 rounded-2xl border border-slate-200 dark:border-slate-700 bg-slate-50/70 dark:bg-slate-800/70 text-sm text-slate-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-[#129D44]/40 focus:border-[#129D44]"
                  />
                </div>
                {fieldErrors.address && (
                  <p className="text-xs text-red-600 dark:text-red-400 mt-1 font-medium">
                    {fieldErrors.address}
                  </p>
                )}
              </div>

              {/* Zona horaria IANA detectada o validada */}
              <div>
                <div className="flex items-center justify-between mb-1.5">
                  <label
                    htmlFor="onboarding-timezone"
                    className="text-xs font-bold text-slate-700 dark:text-slate-300 flex items-center gap-1.5"
                  >
                    <Globe className="w-3.5 h-3.5 text-[#129D44]" />
                    <span>Zona horaria del complejo (IANA)</span>
                  </label>
                  {tzAutoDetected && (
                    <span className="text-[11px] font-semibold text-[#129D44] dark:text-emerald-400">
                      Detectada por ubicación
                    </span>
                  )}
                </div>
                <select
                  id="onboarding-timezone"
                  value={timeZone}
                  onChange={(e) => {
                    setTimeZone(e.target.value);
                    setTzAutoDetected(false);
                    if (fieldErrors.timeZone) setFieldErrors((p) => ({ ...p, timeZone: undefined }));
                  }}
                  className="w-full min-h-[48px] px-3.5 py-2.5 rounded-2xl border border-slate-200 dark:border-slate-700 bg-slate-50/70 dark:bg-slate-800/70 text-sm text-slate-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-[#129D44]/40 focus:border-[#129D44]"
                >
                  {selectableTimeZones.map((tz) => (
                    <option key={tz.id} value={tz.id}>
                      {tz.label} — {formatTimeZoneWithOffset(tz.id)}
                    </option>
                  ))}
                </select>
                {fieldErrors.timeZone && (
                  <p className="text-xs text-red-600 dark:text-red-400 mt-1 font-medium">
                    {fieldErrors.timeZone}
                  </p>
                )}
              </div>

              {/* Teléfono comercial del complejo (opcional) */}
              <div>
                <div className="flex items-center justify-between mb-1.5">
                  <label
                    htmlFor="onboarding-complex-phone"
                    className="block text-xs font-bold text-slate-700 dark:text-slate-300"
                  >
                    Teléfono del complejo
                  </label>
                  <span className="text-[11px] font-medium text-slate-400 dark:text-slate-500">
                    Opcional
                  </span>
                </div>
                <PhoneInput
                  id="onboarding-complex-phone"
                  name="complexPhone"
                  variant="onboarding"
                  value={phone}
                  countryCode={phoneCountryCode || null}
                  complexContext={{
                    countryCode,
                    country,
                    timeZone,
                  }}
                  onChange={(nextValue, meta) => {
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
                  onCountryChange={(nextCountryCode) => {
                    setPhoneCountryCode(nextCountryCode);
                    setPhoneCountryManual(true);
                    if (fieldErrors.phone) {
                      setFieldErrors((p) => ({ ...p, phone: undefined }));
                    }
                  }}
                  error={fieldErrors.phone || null}
                />
                <p className="text-[11px] text-slate-400 dark:text-slate-500 mt-1">
                  Número comercial de atención del complejo. Si todavía no tenés uno, podés dejarlo vacío.
                </p>
              </div>

              <div className="pt-2">
                <button
                  type="button"
                  onClick={handleNextStep}
                  className="w-full min-h-[48px] px-6 rounded-full bg-[#129D44] hover:bg-[#0f853a] text-white font-bold text-sm flex items-center justify-center gap-2 shadow-md shadow-[#129D44]/20 transition-all cursor-pointer active:scale-[0.99]"
                >
                  <span>Continuar</span>
                  <ArrowRight className="w-4 h-4" />
                </button>
              </div>
            </div>
          )}

          {/* FORMULARIO 2: MIS DATOS (Exactamente 3 campos) */}
          {step === 2 && (
            <div className="space-y-5">
              <div>
                <h1 className="text-xl sm:text-2xl font-extrabold text-slate-900 dark:text-white tracking-tight">
                  Mis datos
                </h1>
                <p className="text-sm text-slate-500 dark:text-slate-400 mt-1">
                  Completá tus datos personales para vincular tu cuenta como propietario.
                </p>
              </div>

              <div className="space-y-4">
                {/* 1. Nombre y apellido (un único campo) */}
                <div>
                  <label
                    htmlFor="onboarding-owner-name"
                    className="block text-xs font-bold text-slate-700 dark:text-slate-300 mb-1.5"
                  >
                    Nombre y apellido
                  </label>
                  <div className="relative">
                    <UserIcon className="w-4 h-4 text-slate-400 absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none" />
                    <input
                      id="onboarding-owner-name"
                      type="text"
                      value={ownerName}
                      onChange={(e) => {
                        setOwnerName(e.target.value);
                        if (fieldErrors.ownerName) setFieldErrors((p) => ({ ...p, ownerName: undefined }));
                      }}
                      placeholder="Nombre y apellido"
                      className="w-full min-h-[48px] pl-10 pr-4 py-2.5 rounded-2xl border border-slate-200 dark:border-slate-700 bg-slate-50/70 dark:bg-slate-800/70 text-sm text-slate-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-[#129D44]/40 focus:border-[#129D44]"
                    />
                  </div>
                  {fieldErrors.ownerName && (
                    <p className="text-xs text-red-600 dark:text-red-400 mt-1 font-medium">
                      {fieldErrors.ownerName}
                    </p>
                  )}
                </div>

                {/* 2. Correo electrónico (un único campo) */}
                <div>
                  <label
                    htmlFor="onboarding-owner-email"
                    className="block text-xs font-bold text-slate-700 dark:text-slate-300 mb-1.5"
                  >
                    Correo electrónico
                  </label>
                  <div className="relative">
                    <Mail className="w-4 h-4 text-slate-400 absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none" />
                    <input
                      id="onboarding-owner-email"
                      type="email"
                      inputMode="email"
                      value={ownerEmail}
                      onChange={(e) => {
                        setOwnerEmail(e.target.value);
                        if (fieldErrors.ownerEmail) setFieldErrors((p) => ({ ...p, ownerEmail: undefined }));
                      }}
                      placeholder="tu@correo.com"
                      className="w-full min-h-[48px] pl-10 pr-4 py-2.5 rounded-2xl border border-slate-200 dark:border-slate-700 bg-slate-50/70 dark:bg-slate-800/70 text-sm text-slate-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-[#129D44]/40 focus:border-[#129D44]"
                    />
                  </div>
                  <p className="text-[11px] text-slate-400 dark:text-slate-500 mt-1">
                    Usá el mismo correo con el que vas a confirmar el alta (Google o correo y contraseña).
                  </p>
                  {fieldErrors.ownerEmail && (
                    <p className="text-xs text-red-600 dark:text-red-400 mt-1 font-medium">
                      {fieldErrors.ownerEmail}
                    </p>
                  )}
                </div>

                {/* 3. Número de teléfono (un único campo internacional estructurado) */}
                <div>
                  <label
                    htmlFor="onboarding-owner-phone"
                    className="block text-xs font-bold text-slate-700 dark:text-slate-300 mb-1.5"
                  >
                    Número de teléfono
                  </label>
                  <PhoneInput
                    id="onboarding-owner-phone"
                    variant="onboarding"
                    value={ownerPhone}
                    countryCode={ownerPhoneCountryCode || null}
                    complexContext={{
                      countryCode,
                      country,
                      timeZone,
                    }}
                    onChange={(nextValue, meta) => {
                      setOwnerPhone(nextValue);
                      const cleaned = cleanRawPhoneInput(nextValue);
                      if ((cleaned.startsWith('+') || cleaned.startsWith('00')) && meta.countryCode) {
                        setOwnerPhoneCountryCode(meta.countryCode);
                        setOwnerPhoneManual(true);
                      } else if (meta.countryCode && !ownerPhoneCountryCode) {
                        setOwnerPhoneCountryCode(meta.countryCode);
                      }
                      if (fieldErrors.ownerPhone) {
                        setFieldErrors((p) => ({ ...p, ownerPhone: undefined }));
                      }
                    }}
                    onCountryChange={(nextCountryCode) => {
                      setOwnerPhoneCountryCode(nextCountryCode);
                      setOwnerPhoneManual(true);
                      if (fieldErrors.ownerPhone) {
                        setFieldErrors((p) => ({ ...p, ownerPhone: undefined }));
                      }
                    }}
                    error={fieldErrors.ownerPhone || null}
                  />
                </div>
              </div>

              <div className="pt-2 flex gap-3">
                <button
                  type="button"
                  onClick={handlePrevStep}
                  className="min-h-[48px] px-5 rounded-full bg-slate-100 hover:bg-slate-200 dark:bg-slate-800 dark:hover:bg-slate-700 text-slate-700 dark:text-slate-200 font-semibold text-sm transition-colors cursor-pointer"
                >
                  Atrás
                </button>
                <button
                  type="button"
                  onClick={handleNextStep}
                  className="flex-1 min-h-[48px] px-6 rounded-full bg-[#129D44] hover:bg-[#0f853a] text-white font-bold text-sm flex items-center justify-center gap-2 shadow-md shadow-[#129D44]/20 transition-all cursor-pointer active:scale-[0.99]"
                >
                  <span>Continuar</span>
                  <ArrowRight className="w-4 h-4" />
                </button>
              </div>
            </div>
          )}

          {/* PANTALLA 3: BIENVENIDA (Previa a Google Authentication) */}
          {step === 3 && (
            <div className="space-y-5 text-center">
              <div className="mx-auto w-16 h-16 rounded-2xl overflow-hidden shadow-md shadow-[#129D44]/20 border border-slate-100 dark:border-slate-800 bg-white">
                <img
                  src={APP_BRANDING.squareLogoSrc}
                  onError={(e) => {
                    const target = e.currentTarget;
                    const fallback = APP_BRANDING.squareLogoFallbacks[0];
                    if (fallback && !target.src.includes(fallback)) {
                      target.src = fallback;
                    }
                  }}
                  alt="Jogo"
                  className="w-full h-full object-cover"
                />
              </div>

              <div className="space-y-2">
                <div className="inline-flex items-center gap-1.5 text-xs font-bold text-[#129D44] dark:text-emerald-400">
                  <Sparkles className="w-4 h-4" />
                  <span>¡Tu complejo ya es parte de Jogo!</span>
                </div>

                <h1 className="text-2xl sm:text-3xl font-black text-slate-900 dark:text-white tracking-tight">
                  ¡Bienvenido!
                </h1>

                <p className="text-sm text-slate-600 dark:text-slate-300 leading-relaxed max-w-md mx-auto">
                  Acabás de dar un paso importante hacia una gestión más organizada y profesional para{' '}
                  <span className="font-bold text-slate-900 dark:text-white">
                    {name.trim() || 'tu complejo'}
                  </span>.
                </p>
              </div>

              <div className="bg-slate-50 dark:bg-slate-800/60 rounded-2xl p-4 sm:p-5 text-left space-y-2.5 border border-slate-200/70 dark:border-slate-700/70 text-xs sm:text-sm text-slate-700 dark:text-slate-200">
                <div className="flex items-center gap-2.5">
                  <CheckCircle2 className="w-4 h-4 text-[#129D44] shrink-0" />
                  <span>Organizar reservas y canchas desde un único calendario</span>
                </div>
                <div className="flex items-center gap-2.5">
                  <CheckCircle2 className="w-4 h-4 text-[#129D44] shrink-0" />
                  <span>Gestionar finanzas, caja y ventas en tiempo real</span>
                </div>
                <div className="flex items-center gap-2.5">
                  <CheckCircle2 className="w-4 h-4 text-[#129D44] shrink-0" />
                  <span>Administrar clientes y equipo de trabajo</span>
                </div>
                <div className="flex items-center gap-2.5">
                  <CheckCircle2 className="w-4 h-4 text-[#129D44] shrink-0" />
                  <span>Seguir la actividad del complejo en cada jornada</span>
                </div>
              </div>

              <div className="p-4 rounded-2xl bg-emerald-50/80 dark:bg-emerald-950/40 border border-emerald-200/80 dark:border-emerald-800 text-left">
                <div className="font-bold text-sm text-[#129D44] dark:text-emerald-300">
                  Siete días gratuitos incluidos
                </div>
                <p className="text-xs text-emerald-950/80 dark:text-emerald-100/80 mt-0.5 leading-relaxed">
                  Tu período de prueba gratuita de 7 días comenzará recién cuando completes tu alta verificando tu cuenta ({ownerEmail.trim()}).
                </p>
              </div>

              {displayedWelcomeError && (
                <div
                  role="alert"
                  className="p-3.5 rounded-2xl bg-red-50 dark:bg-red-950/50 border border-red-200 dark:border-red-800 text-xs text-red-700 dark:text-red-300 font-medium text-left space-y-2"
                >
                  <div className="flex items-start gap-2">
                    <AlertCircle className="w-4 h-4 text-red-500 shrink-0 mt-0.5" />
                    <span>{displayedWelcomeError}</span>
                  </div>
                  <button
                    type="button"
                    onClick={() => {
                      setSubmitError(null);
                      onClearAuthError?.();
                      setStep(2);
                    }}
                    className="text-xs font-bold text-red-700 dark:text-red-300 underline cursor-pointer"
                  >
                    Editar mis datos
                  </button>
                </div>
              )}

              {effectiveUser && effectiveUser.emailVerified !== true ? (
                <EmailVerificationPendingCard
                  email={effectiveUser.email || ownerEmail}
                  initialEmailSent={verificationEmailMeta.sent}
                  initialVerificationError={verificationEmailMeta.error}
                  context="onboarding"
                  isStaging={environment === 'staging'}
                  onCheckVerification={handleRefreshVerification}
                  onVerified={(verifiedUser) => {
                    setSessionFallbackUser(verifiedUser);
                    setSelectedAuthMethod('email_password');
                    setAuthSubmissionState('ready_to_finalize');
                    void finalizeAuthenticatedRegistration(verifiedUser, 'email_password');
                  }}
                  onSecondaryAction={async () => {
                    inFlightEmailAuthRef.current = false;
                    setSessionFallbackUser(null);
                    setAuthSubmissionState('idle');
                    setShowEmailRegisterSection(true);
                    await onLogout({ preserveOnboardingDraft: true });
                  }}
                />
              ) : showEmailRegisterSection ? (
                <EmailPasswordRegisterSection
                  declaredEmail={ownerEmail}
                  ownerName={ownerName}
                  disabled={isSubmitting}
                  registerFn={registerWithEmailFn}
                  onEditOwnerData={() => {
                    inFlightEmailAuthRef.current = false;
                    setAuthSubmissionState('idle');
                    setSubmitError(null);
                    setStep(2);
                  }}
                  onBeforeCreateAccount={() => {
                    inFlightEmailAuthRef.current = true;
                    setSubmitError(null);
                    onClearAuthError?.();
                    setSelectedAuthMethod('email_password');
                    setAuthSubmissionState('email_register_in_flight');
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
                    setShowEmailRegisterSection(false);
                    setAuthSubmissionState('awaiting_email_verification');
                  }}
                  onSignedInExistingUser={(signedUser) => {
                    inFlightEmailAuthRef.current = false;
                    setSessionFallbackUser(signedUser);
                    setShowEmailRegisterSection(false);
                    if (signedUser.emailVerified !== true) {
                      setAuthSubmissionState('awaiting_email_verification');
                    } else {
                      setAuthSubmissionState('ready_to_finalize');
                      void finalizeAuthenticatedRegistration(signedUser, 'email_password');
                    }
                  }}
                  onCancelSection={() => {
                    inFlightEmailAuthRef.current = false;
                    setSelectedAuthMethod('google');
                    setShowEmailRegisterSection(false);
                    setAuthSubmissionState('idle');
                  }}
                />
              ) : (
                <div className="pt-1 space-y-2.5">
                  <button
                    type="button"
                    data-onboarding-submit="google"
                    disabled={isSubmitting || hasPendingAuthSubmission}
                    onClick={() => void handleContinueWithGoogleClick()}
                    className="w-full min-h-[52px] px-6 rounded-full bg-[#129D44] hover:bg-[#0f853a] text-white font-bold text-sm sm:text-base flex items-center justify-center gap-3 shadow-lg shadow-[#129D44]/25 transition-all cursor-pointer active:scale-[0.99] disabled:opacity-60 disabled:cursor-not-allowed"
                  >
                    {isSubmitting || hasPendingAuthSubmission ? (
                      <>
                        <Loader2 className="w-5 h-5 animate-spin shrink-0" />
                        <span>Verificando cuenta y creando complejo...</span>
                      </>
                    ) : (
                      <>
                        <span className="w-6 h-6 rounded-full bg-white flex items-center justify-center shrink-0 shadow-xs">
                          <GoogleIcon />
                        </span>
                        <span>Continuar con Google</span>
                      </>
                    )}
                  </button>

                  <button
                    type="button"
                    data-onboarding-submit="email-password-open"
                    disabled={isSubmitting || hasPendingAuthSubmission}
                    onClick={() => {
                      setSubmitError(null);
                      onClearAuthError?.();
                      setSelectedAuthMethod('email_password');
                      setShowEmailRegisterSection(true);
                    }}
                    className="w-full min-h-[48px] px-6 rounded-full bg-white dark:bg-slate-800 hover:bg-slate-50 dark:hover:bg-slate-700 text-slate-800 dark:text-slate-100 font-semibold text-sm border border-slate-200 dark:border-slate-700 flex items-center justify-center gap-2.5 transition-all cursor-pointer disabled:opacity-60 disabled:cursor-not-allowed"
                  >
                    <Mail className="w-4 h-4 text-slate-500 dark:text-slate-300 shrink-0" />
                    <span>Continuar con correo y contraseña</span>
                  </button>
                </div>
              )}
            </div>
          )}
        </div>
      </main>
    </div>
  );
};

export default OnboardingComplexView;
