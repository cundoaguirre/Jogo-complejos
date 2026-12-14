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
  Phone,
  ShieldCheck,
  Sparkles,
  User as UserIcon,
} from 'lucide-react';
import type { User as FirebaseUser } from 'firebase/auth';
import { APP_BRANDING } from '../lib/appBranding';
import { DEFAULT_COMPLEX_TIMEZONE } from '../shared/temporal/timezone';
import {
  DEFAULT_MAP_CENTER,
  areValidCoordinates,
  formatTimeZoneWithOffset,
  getBrowserDetectedTimeZone,
  getSelectableTimeZones,
  preloadTimezoneLookup,
  requestBrowserGeolocation,
  reverseGeocodeCoordinates,
  resolveTimeZoneFromCoordinates,
  type GeoCoordinates,
} from '../lib/geolocationTimezone';
import {
  createSelfServiceComplexOnboarding,
  validateComplexOnboardingStep1,
  validateComplexOnboardingStep2,
  verifyOnboardingIdentityMatchesDeclaredEmail,
  type ComplexOnboardingInput,
  type CreateSelfServiceComplexResult,
  type OnboardingValidationErrors,
} from '../lib/complexOnboarding';
import { refreshEmailVerificationStatus } from '../lib/authService';
import { classifyUserAuthProvider } from '../lib/authValidation';
import {
  clearOnboardingDraft,
  loadOnboardingDraft,
  saveOnboardingDraft,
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
  onLogout: () => Promise<void>;
  onClearAuthError?: () => void;
  onCancel: () => void;
  onSuccess: (result: CreateSelfServiceComplexResult) => Promise<void> | void;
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
}) => {
  const initialDraft = useMemo(() => loadOnboardingDraft(), []);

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

  // Formulario 2 — Mis datos (exactamente 3 campos)
  const [ownerName, setOwnerName] = useState(
    () => initialDraft?.ownerName || user?.displayName?.trim() || ''
  );
  const [ownerEmail, setOwnerEmail] = useState(
    () => initialDraft?.ownerEmail || user?.email?.trim() || ''
  );
  const [ownerPhone, setOwnerPhone] = useState(() => initialDraft?.ownerPhone || '');

  // Estado de validación, persistencia de intento Auth y envío transaccional
  const [fieldErrors, setFieldErrors] = useState<OnboardingValidationErrors>({});
  const [submitError, setSubmitError] = useState<string | null>(
    () => initialDraft?.lastAuthError || null
  );
  const [pendingGoogleAuthSubmit, setPendingGoogleAuthSubmit] = useState<boolean>(
    () => initialDraft?.pendingGoogleAuthSubmit || false
  );
  const [selectedAuthMethod, setSelectedAuthMethod] = useState<'google' | 'email_password'>(
    () => initialDraft?.authMethod || 'google'
  );
  const [showEmailRegisterSection, setShowEmailRegisterSection] = useState<boolean>(
    () => initialDraft?.authMethod === 'email_password' && !initialDraft?.pendingEmailVerification
  );
  const [pendingEmailVerification, setPendingEmailVerification] = useState<boolean>(
    () => Boolean(initialDraft?.pendingEmailVerification)
  );
  const [verificationEmailMeta, setVerificationEmailMeta] = useState<{
    sent: boolean;
    error: string | null;
  }>({ sent: true, error: null });
  const [isSubmitting, setIsSubmitting] = useState(false);

  const geocodeTimerRef = useRef<number | null>(null);
  const geocodeAbortRef = useRef<AbortController | null>(null);
  const completionLockRef = useRef(false);

  // Guardar borrador continuamente para sobrevivir a recargas, redirecciones y reintentos
  useEffect(() => {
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
      ownerName,
      ownerEmail,
      ownerPhone,
      pendingGoogleAuthSubmit,
      authMethod: selectedAuthMethod,
      pendingEmailVerification,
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
    ownerName,
    ownerEmail,
    ownerPhone,
    pendingGoogleAuthSubmit,
    selectedAuthMethod,
    pendingEmailVerification,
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
    Boolean(user) &&
    !authLoading &&
    hasAccountAssociatedComplex({
      hasAccess: hasExistingAccess,
      activeComplexId: hasExistingAccess ? 'existing' : null,
      collaboratorData,
      expiredTrialComplex,
    });

  const runReverseGeocoding = useCallback(async (coords: GeoCoordinates) => {
    if (geocodeAbortRef.current) {
      geocodeAbortRef.current.abort();
    }
    const controller = new AbortController();
    geocodeAbortRef.current = controller;
    setIsReverseGeocoding(true);

    try {
      const res = await reverseGeocodeCoordinates(coords, {
        signal: controller.signal,
        language: 'es',
      });
      if (controller.signal.aborted) return;

      if (res.ok && res.data) {
        if (res.data.country) setCountry(res.data.country);
        if (res.data.countryCode) setCountryCode(res.data.countryCode);
        if (res.data.province) setProvince(res.data.province);
        if (res.data.locality) setLocality(res.data.locality);
        if (res.data.address) setAddress(res.data.address);
        setFieldErrors((prev) => ({
          ...prev,
          country: res.data?.country ? undefined : prev.country,
          province: res.data?.province ? undefined : prev.province,
          locality: res.data?.locality ? undefined : prev.locality,
          address: res.data?.address ? undefined : prev.address,
        }));
        setLocationFeedback({
          type: 'success',
          text: 'Ubicación, datos geográficos y zona horaria completados. Podés ajustar el marcador o editar cualquier campo si hace falta.',
        });
      } else if (res.errorCode !== 'timeout') {
        setLocationFeedback({
          type: 'warning',
          text:
            res.message ||
            'No pudimos resolver la dirección exacta, pero ya detectamos tu zona horaria. Completá los datos geográficos manualmente.',
        });
      }
    } finally {
      if (!controller.signal.aborted) {
        setIsReverseGeocoding(false);
      }
    }
  }, []);

  const handleCoordinatesSelected = useCallback(
    async (
      coords: GeoCoordinates,
      source: ComplexLocationSource,
      options: { immediateGeocode?: boolean } = {}
    ) => {
      setCoordinates(coords);
      setLocationSource(source);
      setIsManualAddressMode(false);

      const tzResult = await resolveTimeZoneFromCoordinates(coords);
      setTimeZone(tzResult.timeZone);
      setTzAutoDetected(tzResult.source === 'coordinates');
      setFieldErrors((prev) => ({ ...prev, timeZone: undefined }));

      if (geocodeTimerRef.current) {
        window.clearTimeout(geocodeTimerRef.current);
        geocodeTimerRef.current = null;
      }

      if (options.immediateGeocode) {
        void runReverseGeocoding(coords);
      } else {
        geocodeTimerRef.current = window.setTimeout(() => {
          void runReverseGeocoding(coords);
        }, 550);
      }
    },
    [runReverseGeocoding]
  );

  const handleRequestGps = async () => {
    setIsLocating(true);
    setLocationFeedback(null);
    const geo = await requestBrowserGeolocation();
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
      const tzRes = await resolveTimeZoneFromCoordinates(DEFAULT_MAP_CENTER);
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
      ownerName,
      ownerEmail,
      ownerPhone,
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
      ownerName,
      ownerEmail,
      ownerPhone,
    ]
  );

  const handleNextStep = () => {
    setSubmitError(null);
    onClearAuthError?.();
    if (step === 1) {
      const errors = validateComplexOnboardingStep1({
        name,
        country,
        province,
        locality,
        address,
        timeZone,
        coordinates,
        locationSource,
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
      });
      setFieldErrors(errors);
      if (Object.keys(errors).length === 0) {
        setStep(3);
      }
    }
  };

  const handlePrevStep = () => {
    if (isSubmitting || pendingGoogleAuthSubmit) return;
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
      if (completionLockRef.current) return;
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
          setPendingGoogleAuthSubmit(false);
          setStep(1);
          return;
        }
        const s2 = validateComplexOnboardingStep2(input);
        if (Object.keys(s2).length > 0) {
          setFieldErrors(s2);
          setPendingGoogleAuthSubmit(false);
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
            setPendingEmailVerification(true);
            setShowEmailRegisterSection(false);
            setPendingGoogleAuthSubmit(true);
            return;
          }
          const msg =
            identityCheck.message ||
            'Tu cuenta no coincide con el correo electrónico declarado o aún no está verificada.';
          setPendingGoogleAuthSubmit(false);
          setPendingEmailVerification(false);
          setSubmitError(msg);
          await onLogout();
          return;
        }

        // 2. Verificar autorización de Staging (staging_testers/{uid})
        if (environment === 'staging' && environmentAccessStatus !== 'authorized') {
          setPendingGoogleAuthSubmit(false);
          return;
        }

        // 3. En Producción, impedir crear un segundo complejo o segundo trial si ya posee complejo/alta previa
        if (
          environment === 'production' &&
          hasAccountAssociatedComplex({
            hasAccess: hasExistingAccess,
            activeComplexId: hasExistingAccess ? 'existing' : null,
            collaboratorData,
            expiredTrialComplex,
          })
        ) {
          setPendingGoogleAuthSubmit(false);
          setPendingEmailVerification(false);
          clearOnboardingDraft();
          setSubmitError(
            'Esta cuenta ya tiene un complejo asociado o realizó el alta autónoma con prueba gratuita.'
          );
          return;
        }

        // 4. Ejecutar servicio transaccional existente (complejo + member owner + collaborator + trial 7 días)
        const result = await createSelfServiceComplexOnboarding(
          authenticatedUser,
          input,
          environment,
          effectiveMethod
        );
        setPendingGoogleAuthSubmit(false);
        setPendingEmailVerification(false);
        clearOnboardingDraft();
        await onSuccess(result);
      } catch (err: any) {
        setPendingGoogleAuthSubmit(false);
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
      environment,
      environmentAccessStatus,
      expiredTrialComplex,
      hasExistingAccess,
      onLogout,
      onSuccess,
      selectedAuthMethod,
    ]
  );

  const handleRefreshVerification = useCallback(async (): Promise<FirebaseUser | null> => {
    if (onRefreshAuthUser) {
      return onRefreshAuthUser();
    }
    const outcome = await refreshEmailVerificationStatus(user);
    if (outcome.status === 'verified' || outcome.status === 'pending') {
      return outcome.user;
    }
    return user;
  }, [onRefreshAuthUser, user]);

  // Si un redirect de Google falla al volver sin usuario, desbloquear estado pendiente
  useEffect(() => {
    if (pendingGoogleAuthSubmit && !user && !authLoading && authError) {
      setPendingGoogleAuthSubmit(false);
    }
  }, [pendingGoogleAuthSubmit, user, authLoading, authError]);

  // Efecto reactivo que completa el alta cuando Auth + verificación terminan (incluye recargas/redirecciones)
  useEffect(() => {
    if (!pendingGoogleAuthSubmit) return;
    if (!user) return;
    if (authLoading) return;

    const inferredMethod =
      classifyUserAuthProvider(user) === 'password' ? 'email_password' : selectedAuthMethod;

    if (inferredMethod === 'email_password' && user.emailVerified !== true) {
      setPendingEmailVerification(true);
      return;
    }

    if (environment === 'staging' && environmentAccessStatus !== 'authorized') return;
    void finalizeAuthenticatedRegistration(user, inferredMethod);
  }, [
    pendingGoogleAuthSubmit,
    user,
    authLoading,
    environment,
    environmentAccessStatus,
    selectedAuthMethod,
    finalizeAuthenticatedRegistration,
  ]);

  const handleContinueWithGoogleClick = async () => {
    if (isSubmitting || pendingGoogleAuthSubmit) return;
    setSubmitError(null);
    onClearAuthError?.();
    setSelectedAuthMethod('google');
    setShowEmailRegisterSection(false);
    setPendingEmailVerification(false);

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
      user &&
      (user.email || '').trim().toLowerCase() !== input.ownerEmail.trim().toLowerCase()
    ) {
      await onLogout();
    }

    // Si ya venía autenticado con el mismo correo verificado (ej. desde AccessDeniedView), completar directo
    if (
      user &&
      user.emailVerified === true &&
      (user.email || '').trim().toLowerCase() === input.ownerEmail.trim().toLowerCase()
    ) {
      setPendingGoogleAuthSubmit(true);
      return;
    }

    setPendingGoogleAuthSubmit(true);
    const signedInUser = await onAuthenticateWithGoogle();
    if (!signedInUser) {
      // Cancelación, redirección o cierre del popup: conservamos todos los datos para reintentar o continuar tras volver
      setPendingGoogleAuthSubmit(false);
    }
  };

  if (prodAccountBlocked && !pendingGoogleAuthSubmit) {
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
          disabled={isSubmitting || pendingGoogleAuthSubmit}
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
                      setCountry(e.target.value);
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
                      placeholder="tu@gmail.com"
                      className="w-full min-h-[48px] pl-10 pr-4 py-2.5 rounded-2xl border border-slate-200 dark:border-slate-700 bg-slate-50/70 dark:bg-slate-800/70 text-sm text-slate-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-[#129D44]/40 focus:border-[#129D44]"
                    />
                  </div>
                  <p className="text-[11px] text-slate-400 dark:text-slate-500 mt-1">
                    Usá el mismo correo de la cuenta Google con la que vas a confirmar el alta.
                  </p>
                  {fieldErrors.ownerEmail && (
                    <p className="text-xs text-red-600 dark:text-red-400 mt-1 font-medium">
                      {fieldErrors.ownerEmail}
                    </p>
                  )}
                </div>

                {/* 3. Número de teléfono (un único campo) */}
                <div>
                  <label
                    htmlFor="onboarding-owner-phone"
                    className="block text-xs font-bold text-slate-700 dark:text-slate-300 mb-1.5"
                  >
                    Número de teléfono
                  </label>
                  <div className="relative">
                    <Phone className="w-4 h-4 text-slate-400 absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none" />
                    <input
                      id="onboarding-owner-phone"
                      type="tel"
                      inputMode="tel"
                      value={ownerPhone}
                      onChange={(e) => {
                        setOwnerPhone(e.target.value);
                        if (fieldErrors.ownerPhone) setFieldErrors((p) => ({ ...p, ownerPhone: undefined }));
                      }}
                      placeholder="+54 9 11 4444-5678"
                      className="w-full min-h-[48px] pl-10 pr-4 py-2.5 rounded-2xl border border-slate-200 dark:border-slate-700 bg-slate-50/70 dark:bg-slate-800/70 text-sm text-slate-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-[#129D44]/40 focus:border-[#129D44]"
                    />
                  </div>
                  {fieldErrors.ownerPhone && (
                    <p className="text-xs text-red-600 dark:text-red-400 mt-1 font-medium">
                      {fieldErrors.ownerPhone}
                    </p>
                  )}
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

              {user && user.emailVerified !== true ? (
                <EmailVerificationPendingCard
                  email={user.email || ownerEmail}
                  initialEmailSent={verificationEmailMeta.sent}
                  initialVerificationError={verificationEmailMeta.error}
                  context="onboarding"
                  isStaging={environment === 'staging'}
                  onCheckVerification={handleRefreshVerification}
                  onVerified={(verifiedUser) => {
                    setPendingEmailVerification(false);
                    setSelectedAuthMethod('email_password');
                    if (verifiedUser.email) {
                      setOwnerEmail(verifiedUser.email);
                    }
                    void finalizeAuthenticatedRegistration(verifiedUser, 'email_password');
                  }}
                  onSecondaryAction={async () => {
                    setPendingEmailVerification(false);
                    setPendingGoogleAuthSubmit(false);
                    setShowEmailRegisterSection(true);
                    await onLogout();
                  }}
                />
              ) : showEmailRegisterSection ? (
                <EmailPasswordRegisterSection
                  declaredEmail={ownerEmail}
                  ownerName={ownerName}
                  disabled={isSubmitting}
                  onSyncDeclaredEmail={(nextEmail) => {
                    setOwnerEmail(nextEmail);
                    setFieldErrors((p) => ({ ...p, ownerEmail: undefined }));
                  }}
                  onEditOwnerData={() => {
                    setSubmitError(null);
                    setStep(2);
                  }}
                  onBeforeCreateAccount={() => {
                    setSubmitError(null);
                    onClearAuthError?.();
                    setSelectedAuthMethod('email_password');
                    setPendingGoogleAuthSubmit(true);
                  }}
                  onRegisteredPendingVerification={({
                    user: registeredUser,
                    verificationEmailSent,
                    verificationError,
                  }) => {
                    setVerificationEmailMeta({
                      sent: verificationEmailSent,
                      error: verificationError || null,
                    });
                    if (registeredUser.email) {
                      setOwnerEmail(registeredUser.email);
                    }
                    setPendingEmailVerification(true);
                    setShowEmailRegisterSection(false);
                    setPendingGoogleAuthSubmit(true);
                  }}
                  onSignedInExistingUser={(signedUser) => {
                    if (signedUser.email) {
                      setOwnerEmail(signedUser.email);
                    }
                    if (signedUser.emailVerified !== true) {
                      setPendingEmailVerification(true);
                      setShowEmailRegisterSection(false);
                      setPendingGoogleAuthSubmit(true);
                    } else {
                      setPendingEmailVerification(false);
                      setShowEmailRegisterSection(false);
                      setPendingGoogleAuthSubmit(true);
                      void finalizeAuthenticatedRegistration(signedUser, 'email_password');
                    }
                  }}
                  onCancelSection={() => {
                    setSelectedAuthMethod('google');
                    setShowEmailRegisterSection(false);
                    setPendingGoogleAuthSubmit(false);
                  }}
                />
              ) : (
                <div className="pt-1 space-y-2.5">
                  <button
                    type="button"
                    data-onboarding-submit="google"
                    disabled={isSubmitting || pendingGoogleAuthSubmit}
                    onClick={() => void handleContinueWithGoogleClick()}
                    className="w-full min-h-[52px] px-6 rounded-full bg-[#129D44] hover:bg-[#0f853a] text-white font-bold text-sm sm:text-base flex items-center justify-center gap-3 shadow-lg shadow-[#129D44]/25 transition-all cursor-pointer active:scale-[0.99] disabled:opacity-60 disabled:cursor-not-allowed"
                  >
                    {isSubmitting || pendingGoogleAuthSubmit ? (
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
                    disabled={isSubmitting || pendingGoogleAuthSubmit}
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
