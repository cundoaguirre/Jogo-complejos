import React, { useEffect, useState } from 'react';
import { AlertCircle, ArrowLeft, Eye, EyeOff, Loader2, Lock, Mail } from 'lucide-react';
import type { User as FirebaseUser } from 'firebase/auth';
import {
  registerWithEmailAndPassword,
  type AuthServiceDependencies,
  type EmailRegisterOutcome,
} from '../../lib/authService';
import {
  AUTH_PASSWORD_MIN_LENGTH,
  normalizeAuthEmail,
  validateEmailPasswordRegistration,
  type AuthFormErrors,
} from '../../lib/authValidation';
import { EmailPasswordLoginForm } from './EmailPasswordLoginForm';
import { PasswordResetForm } from './PasswordResetForm';

interface EmailPasswordRegisterSectionProps {
  declaredEmail: string;
  ownerName: string;
  disabled?: boolean;
  variant?: 'default' | 'onboardingStep3';
  copyContext?: 'onboarding' | 'invite';
  inlineExistingLoginOnGoToLogin?: boolean;
  initialSubMode?: 'register' | 'existing_login' | 'forgot_password';
  onSubModeChange?: (subMode: 'register' | 'existing_login' | 'forgot_password') => void;
  onSyncDeclaredEmail?: (email: string) => void;
  onEditOwnerData: () => void;
  onBeforeCreateAccount: () => boolean | void;
  onAuthRequestError?: (message?: string | null) => void;
  onExistingEmailDetected?: (email: string) => void;
  onGoToLogin?: (email: string) => void;
  onRegisteredPendingVerification: (params: {
    user: FirebaseUser;
    verificationEmailSent: boolean;
    verificationError?: string | null;
  }) => void;
  onSignedInExistingUser: (user: FirebaseUser) => void;
  onCancelSection: () => void;
  registerFn?: (params: {
    email: string;
    password: string;
    confirmPassword: string;
    expectedEmail?: string;
    displayName?: string;
  }) => Promise<EmailRegisterOutcome>;
  authDepsOverride?: Partial<AuthServiceDependencies>;
}

type SectionSubMode = 'register' | 'existing_login' | 'forgot_password';

export const EmailPasswordRegisterSection: React.FC<EmailPasswordRegisterSectionProps> = ({
  declaredEmail,
  ownerName,
  disabled = false,
  variant = 'default',
  copyContext = 'onboarding',
  inlineExistingLoginOnGoToLogin = false,
  initialSubMode = 'register',
  onSubModeChange,
  onEditOwnerData,
  onBeforeCreateAccount,
  onAuthRequestError,
  onExistingEmailDetected,
  onGoToLogin,
  onRegisteredPendingVerification,
  onSignedInExistingUser,
  onCancelSection,
  registerFn = registerWithEmailAndPassword,
  authDepsOverride,
}) => {
  const [subMode, setSubMode] = useState<SectionSubMode>(initialSubMode);
  const [email, setEmail] = useState(declaredEmail);
  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [showConfirmPassword, setShowConfirmPassword] = useState(false);
  const [fieldErrors, setFieldErrors] = useState<AuthFormErrors>({});
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [offerExistingLogin, setOfferExistingLogin] = useState(false);
  const [isSubmitting, setIsSubmitting] = useState(false);

  const isOnboardingStep3 = variant === 'onboardingStep3';
  const isInviteContext = copyContext === 'invite';
  const expectedEmailLabel = isInviteContext ? 'Datos personales' : 'Mis datos';

  useEffect(() => {
    setEmail(declaredEmail);
    setFieldErrors((prev) => ({ ...prev, email: undefined }));
  }, [declaredEmail]);

  useEffect(() => {
    onSubModeChange?.(subMode);
  }, [subMode, onSubModeChange]);

  const hasDeclaredEmailMismatch =
    Boolean(declaredEmail.trim()) &&
    Boolean(email.trim()) &&
    normalizeAuthEmail(email) !== normalizeAuthEmail(declaredEmail);

  const handleRegisterSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (isSubmitting || disabled) return;

    setSubmitError(null);
    setOfferExistingLogin(false);

    const validation = validateEmailPasswordRegistration({
      email,
      password,
      confirmPassword,
      expectedEmail: declaredEmail,
      expectedEmailLabel,
    });
    setFieldErrors(validation);
    if (validation.email || validation.password || validation.confirmPassword) {
      return;
    }

    if (onBeforeCreateAccount() === false) {
      return;
    }
    setIsSubmitting(true);

    try {
      const outcome = await registerFn({
        email,
        password,
        confirmPassword,
        expectedEmail: declaredEmail,
        displayName: ownerName,
      });

      if (outcome.status === 'error') {
        if (outcome.error.code === 'auth/email-already-in-use') {
          if (isOnboardingStep3 && onExistingEmailDetected) {
            onAuthRequestError?.(null);
            onExistingEmailDetected(normalizeAuthEmail(email));
            return;
          }
          setOfferExistingLogin(true);
        }
        setSubmitError(outcome.error.message);
        onAuthRequestError?.(outcome.error.message);
        return;
      }

      onRegisteredPendingVerification({
        user: outcome.user,
        verificationEmailSent: outcome.verificationEmailSent,
        verificationError: outcome.verificationError?.message || null,
      });
    } catch (err: any) {
      const fallbackMsg =
        err?.message || 'No pudimos crear tu cuenta en este momento. Intentá nuevamente.';
      setSubmitError(fallbackMsg);
      onAuthRequestError?.(fallbackMsg);
    } finally {
      setIsSubmitting(false);
    }
  };

  if (subMode === 'forgot_password') {
    return (
      <div className="w-full rounded-2xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 p-4 sm:p-5 text-left">
        <PasswordResetForm
          initialEmail={email}
          authDepsOverride={authDepsOverride}
          onBackToLogin={(resetEmail) => {
            setEmail(resetEmail);
            setSubMode('existing_login');
          }}
        />
      </div>
    );
  }

  if (subMode === 'existing_login') {
    return (
      <div className="w-full rounded-2xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 p-4 sm:p-5 text-left space-y-3">
        <p className="text-xs text-slate-600 dark:text-slate-300 leading-relaxed">
          {isInviteContext
            ? 'Ingresá con tu contraseña existente para unirte al equipo sin perder los datos cargados.'
            : 'Ingresá con tu contraseña existente para continuar con el alta de tu complejo sin perder los datos cargados.'}
        </p>
        <EmailPasswordLoginForm
          initialEmail={declaredEmail || email}
          backLabel="Volver al registro"
          submitLabel={isInviteContext ? 'Ingresar y unirme al equipo' : 'Ingresar y continuar alta'}
          onBack={() => setSubMode('register')}
          onForgotPassword={(currentEmail) => {
            setEmail(currentEmail);
            setSubMode('forgot_password');
          }}
          onSuccess={(signedInUser) => {
            if (onBeforeCreateAccount() === false) {
              return;
            }
            onSignedInExistingUser(signedInUser);
          }}
          authDepsOverride={authDepsOverride}
        />
      </div>
    );
  }

  if (isOnboardingStep3) {
    return (
      <form
        onSubmit={handleRegisterSubmit}
        noValidate
        className="w-full text-left space-y-[16px] font-['Source_Sans_3',system-ui,sans-serif]"
      >
        {submitError && (
          <div
            role="alert"
            className="p-3 rounded-[10px] bg-red-50 border border-red-200 text-[12px] text-red-700 space-y-1.5"
          >
            <div className="flex items-start gap-2 font-medium">
              <AlertCircle className="w-4 h-4 text-red-500 shrink-0 mt-0.5" />
              <span>{submitError}</span>
            </div>
            {offerExistingLogin && (
              <div className="flex flex-wrap items-center gap-x-4 gap-y-1 pt-0.5">
                <button
                  type="button"
                  onClick={() => {
                    setSubmitError(null);
                    setOfferExistingLogin(false);
                    if (!inlineExistingLoginOnGoToLogin && onGoToLogin) {
                      onGoToLogin(normalizeAuthEmail(email));
                    } else {
                      setSubMode('existing_login');
                    }
                  }}
                  className="text-[12px] font-bold text-[#019F3A] underline cursor-pointer"
                >
                  Iniciar sesión
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setSubmitError(null);
                    setOfferExistingLogin(false);
                    onEditOwnerData();
                  }}
                  className="text-[12px] font-bold text-[#545454] underline cursor-pointer"
                >
                  Usar otro correo electrónico
                </button>
              </div>
            )}
          </div>
        )}

        <div>
          <label
            htmlFor="onboarding-register-email"
            className="block text-[12px] font-bold leading-[1.25] text-[#545454] mb-[7px]"
            style={{ color: '#545454' }}
          >
            Correo electrónico*
          </label>
          <input
            id="onboarding-register-email"
            type="email"
            inputMode="email"
            autoComplete="email"
            value={email}
            onChange={(e) => {
              setEmail(e.target.value);
              if (fieldErrors.email) setFieldErrors((p) => ({ ...p, email: undefined }));
              if (submitError) setSubmitError(null);
            }}
            placeholder="Escribí tu correo"
            disabled={isSubmitting || disabled}
            style={{ backgroundColor: '#F4F5F7', color: '#545454' }}
            className={`w-full h-[50px] px-4 rounded-[10px] border bg-[#F4F5F7] text-[12px] font-normal text-[#545454] placeholder:text-[#A3A3A3] focus:outline-none transition-[border-color,box-shadow] disabled:opacity-60 disabled:cursor-not-allowed ${
              fieldErrors.email
                ? 'border-red-400 ring-2 ring-red-500/15'
                : 'border-transparent focus:border-[#019F3A] focus:ring-2 focus:ring-[#019F3A]/20'
            }`}
          />
          {fieldErrors.email && (
            <div className="mt-1 space-y-1">
              <p className="text-[12px] text-red-600 font-medium">{fieldErrors.email}</p>
              {(hasDeclaredEmailMismatch || fieldErrors.email.includes(expectedEmailLabel)) && (
                <button
                  type="button"
                  onClick={onEditOwnerData}
                  className="text-[12px] font-bold text-[#019F3A] underline cursor-pointer"
                >
                  {isInviteContext ? 'Editar correo' : 'Editar correo en Mis datos'}
                </button>
              )}
            </div>
          )}
        </div>

        <div>
          <label
            htmlFor="onboarding-register-password"
            className="block text-[12px] font-bold leading-[1.25] text-[#545454] mb-[7px]"
            style={{ color: '#545454' }}
          >
            Contraseña*
          </label>
          <div className="relative">
            <input
              id="onboarding-register-password"
              type={showPassword ? 'text' : 'password'}
              autoComplete="new-password"
              value={password}
              onChange={(e) => {
                setPassword(e.target.value);
                if (fieldErrors.password) setFieldErrors((p) => ({ ...p, password: undefined }));
                if (submitError) setSubmitError(null);
              }}
              placeholder="Ingresá tu contraseña"
              disabled={isSubmitting || disabled}
              style={{ backgroundColor: '#F4F5F7', color: '#545454' }}
              className={`w-full h-[50px] pl-4 pr-12 rounded-[10px] border bg-[#F4F5F7] text-[12px] font-normal text-[#545454] placeholder:text-[#A3A3A3] focus:outline-none transition-[border-color,box-shadow] disabled:opacity-60 disabled:cursor-not-allowed ${
                fieldErrors.password
                  ? 'border-red-400 ring-2 ring-red-500/15'
                  : 'border-transparent focus:border-[#019F3A] focus:ring-2 focus:ring-[#019F3A]/20'
              }`}
            />
            <button
              type="button"
              data-onboarding-toggle="password"
              aria-label={showPassword ? 'Ocultar contraseña' : 'Mostrar contraseña'}
              onClick={() => setShowPassword((p) => !p)}
              disabled={isSubmitting || disabled}
              className="absolute right-2 top-1/2 -translate-y-1/2 w-9 h-9 rounded-full flex items-center justify-center text-[#999494] hover:text-[#545454] transition-colors cursor-pointer disabled:opacity-60"
            >
              {showPassword ? <Eye className="w-[19px] h-[19px]" /> : <EyeOff className="w-[19px] h-[19px]" />}
            </button>
          </div>
          {fieldErrors.password && (
            <p className="text-[12px] text-red-600 mt-1 font-medium">{fieldErrors.password}</p>
          )}
        </div>

        <div>
          <label
            htmlFor="onboarding-register-confirm-password"
            className="block text-[12px] font-bold leading-[1.25] text-[#545454] mb-[7px]"
            style={{ color: '#545454' }}
          >
            Repetir contraseña*
          </label>
          <div className="relative">
            <input
              id="onboarding-register-confirm-password"
              type={showConfirmPassword ? 'text' : 'password'}
              autoComplete="new-password"
              value={confirmPassword}
              onChange={(e) => {
                setConfirmPassword(e.target.value);
                if (fieldErrors.confirmPassword) {
                  setFieldErrors((p) => ({ ...p, confirmPassword: undefined }));
                }
                if (submitError) setSubmitError(null);
              }}
              placeholder="Confirmá tu contraseña"
              disabled={isSubmitting || disabled}
              style={{ backgroundColor: '#F4F5F7', color: '#545454' }}
              className={`w-full h-[50px] pl-4 pr-12 rounded-[10px] border bg-[#F4F5F7] text-[12px] font-normal text-[#545454] placeholder:text-[#A3A3A3] focus:outline-none transition-[border-color,box-shadow] disabled:opacity-60 disabled:cursor-not-allowed ${
                fieldErrors.confirmPassword
                  ? 'border-red-400 ring-2 ring-red-500/15'
                  : 'border-transparent focus:border-[#019F3A] focus:ring-2 focus:ring-[#019F3A]/20'
              }`}
            />
            <button
              type="button"
              data-onboarding-toggle="confirm-password"
              aria-label={
                showConfirmPassword
                  ? 'Ocultar confirmación de contraseña'
                  : 'Mostrar confirmación de contraseña'
              }
              onClick={() => setShowConfirmPassword((p) => !p)}
              disabled={isSubmitting || disabled}
              className="absolute right-2 top-1/2 -translate-y-1/2 w-9 h-9 rounded-full flex items-center justify-center text-[#999494] hover:text-[#545454] transition-colors cursor-pointer disabled:opacity-60"
            >
              {showConfirmPassword ? (
                <Eye className="w-[19px] h-[19px]" />
              ) : (
                <EyeOff className="w-[19px] h-[19px]" />
              )}
            </button>
          </div>
          {fieldErrors.confirmPassword && (
            <p className="text-[12px] text-red-600 mt-1 font-medium">
              {fieldErrors.confirmPassword}
            </p>
          )}
        </div>

        <div className="pt-2">
          <button
            type="submit"
            data-onboarding-submit="email-password"
            disabled={isSubmitting || disabled}
            style={{ backgroundColor: isSubmitting || disabled ? '#999494' : '#019F3A' }}
            className={`w-full h-[clamp(48px,7dvh,54px)] rounded-[7px] text-white font-normal text-[clamp(18px,5vw,20px)] leading-none flex items-center justify-center gap-2 transition-[background-color,transform] ${
              isSubmitting || disabled
                ? 'cursor-not-allowed opacity-90'
                : 'hover:!bg-[#018A33] active:scale-[0.99] cursor-pointer'
            }`}
          >
            {isSubmitting ? (
              <>
                <Loader2 className="w-5 h-5 animate-spin shrink-0" />
                <span>Creando cuenta...</span>
              </>
            ) : (
              <span>Crear cuenta</span>
            )}
          </button>
        </div>

        <div className="text-center">
          <button
            type="button"
            disabled={isSubmitting || disabled}
            onClick={() => {
              setSubmitError(null);
              if (!inlineExistingLoginOnGoToLogin && onGoToLogin) {
                onGoToLogin(normalizeAuthEmail(email));
              } else {
                setSubMode('existing_login');
              }
            }}
            className="text-[11px] font-normal text-[#999494] hover:text-[#019F3A] underline underline-offset-2 cursor-pointer disabled:opacity-60"
          >
            ¿Ya tenés cuenta con correo y contraseña? Ingresá acá
          </button>
        </div>
      </form>
    );
  }

  return (
    <form
      onSubmit={handleRegisterSubmit}
      noValidate
      className="w-full rounded-2xl border border-slate-200 dark:border-slate-700 bg-slate-50/80 dark:bg-slate-800/60 p-4 sm:p-5 text-left space-y-3.5"
    >
      <div className="flex items-center justify-between gap-2">
        <button
          type="button"
          onClick={onCancelSection}
          disabled={isSubmitting || disabled}
          className="inline-flex items-center gap-1.5 text-xs font-semibold text-slate-600 dark:text-slate-300 hover:text-slate-900 dark:hover:text-white transition-colors cursor-pointer"
        >
          <ArrowLeft className="w-4 h-4" />
          <span>Elegir otro método</span>
        </button>
        <button
          type="button"
          onClick={onEditOwnerData}
          disabled={isSubmitting || disabled}
          className="text-xs font-semibold text-[#129D44] dark:text-emerald-400 hover:underline cursor-pointer"
        >
          Editar mis datos
        </button>
      </div>

      <div>
        <h3 className="text-sm font-extrabold text-slate-900 dark:text-white">
          Crear cuenta con correo y contraseña
        </h3>
        <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
          {isInviteContext
            ? 'Te enviaremos un enlace de verificación antes de confirmar tu ingreso al equipo.'
            : 'Te enviaremos un enlace de verificación antes de activar tu prueba gratuita.'}
        </p>
      </div>

      {submitError && (
        <div
          role="alert"
          className="p-3 rounded-xl bg-red-50 dark:bg-red-950/50 border border-red-200 dark:border-red-800 text-xs text-red-700 dark:text-red-300 space-y-2"
        >
          <div className="flex items-start gap-2 font-medium">
            <AlertCircle className="w-4 h-4 text-red-500 shrink-0 mt-0.5" />
            <span>{submitError}</span>
          </div>
          {offerExistingLogin && (
            <button
              type="button"
              onClick={() => {
                setSubmitError(null);
                setSubMode('existing_login');
              }}
              className="text-xs font-bold text-[#129D44] dark:text-emerald-400 underline cursor-pointer"
            >
              Ingresar con mi contraseña existente
            </button>
          )}
        </div>
      )}

      <div>
        <label
          htmlFor="onboarding-register-email"
          className="block text-xs font-bold text-slate-700 dark:text-slate-300 mb-1.5"
        >
          Correo electrónico
        </label>
        <div className="relative">
          <Mail className="w-4 h-4 text-slate-400 absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none" />
          <input
            id="onboarding-register-email"
            type="email"
            inputMode="email"
            autoComplete="email"
            value={email}
            onChange={(e) => {
              setEmail(e.target.value);
              if (fieldErrors.email) setFieldErrors((p) => ({ ...p, email: undefined }));
              if (submitError) setSubmitError(null);
            }}
            disabled={isSubmitting || disabled}
            className="w-full min-h-[46px] pl-10 pr-4 py-2 rounded-2xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-sm text-slate-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-[#129D44]/40 focus:border-[#129D44]"
          />
        </div>
        {fieldErrors.email && (
          <div className="mt-1 space-y-1">
            <p className="text-xs text-red-600 dark:text-red-400 font-medium">{fieldErrors.email}</p>
            {(hasDeclaredEmailMismatch || fieldErrors.email.includes('Mis datos')) && (
              <button
                type="button"
                onClick={onEditOwnerData}
                className="text-xs font-bold text-[#129D44] dark:text-emerald-400 underline cursor-pointer"
              >
                Editar correo en Mis datos
              </button>
            )}
          </div>
        )}
      </div>

      <div>
        <label
          htmlFor="onboarding-register-password"
          className="block text-xs font-bold text-slate-700 dark:text-slate-300 mb-1.5"
        >
          Contraseña
        </label>
        <div className="relative">
          <Lock className="w-4 h-4 text-slate-400 absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none" />
          <input
            id="onboarding-register-password"
            type={showPassword ? 'text' : 'password'}
            autoComplete="new-password"
            value={password}
            onChange={(e) => {
              setPassword(e.target.value);
              if (fieldErrors.password) setFieldErrors((p) => ({ ...p, password: undefined }));
              if (submitError) setSubmitError(null);
            }}
            placeholder={`Mínimo ${AUTH_PASSWORD_MIN_LENGTH} caracteres`}
            disabled={isSubmitting || disabled}
            className="w-full min-h-[46px] pl-10 pr-11 py-2 rounded-2xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-sm text-slate-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-[#129D44]/40 focus:border-[#129D44]"
          />
          <button
            type="button"
            aria-label={showPassword ? 'Ocultar contraseña' : 'Mostrar contraseña'}
            onClick={() => setShowPassword((p) => !p)}
            className="absolute right-2.5 top-1/2 -translate-y-1/2 w-8 h-8 rounded-full flex items-center justify-center text-slate-500 hover:text-slate-800 dark:hover:text-slate-200 cursor-pointer"
          >
            {showPassword ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
          </button>
        </div>
        <p className="text-[11px] text-slate-500 dark:text-slate-400 mt-1">
          Al menos {AUTH_PASSWORD_MIN_LENGTH} caracteres, incluyendo letras y números.
        </p>
        {fieldErrors.password && (
          <p className="text-xs text-red-600 dark:text-red-400 mt-1 font-medium">{fieldErrors.password}</p>
        )}
      </div>

      <div>
        <label
          htmlFor="onboarding-register-confirm-password"
          className="block text-xs font-bold text-slate-700 dark:text-slate-300 mb-1.5"
        >
          Confirmar contraseña
        </label>
        <div className="relative">
          <Lock className="w-4 h-4 text-slate-400 absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none" />
          <input
            id="onboarding-register-confirm-password"
            type={showConfirmPassword ? 'text' : 'password'}
            autoComplete="new-password"
            value={confirmPassword}
            onChange={(e) => {
              setConfirmPassword(e.target.value);
              if (fieldErrors.confirmPassword) {
                setFieldErrors((p) => ({ ...p, confirmPassword: undefined }));
              }
              if (submitError) setSubmitError(null);
            }}
            placeholder="Repetí tu contraseña"
            disabled={isSubmitting || disabled}
            className="w-full min-h-[46px] pl-10 pr-11 py-2 rounded-2xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-sm text-slate-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-[#129D44]/40 focus:border-[#129D44]"
          />
          <button
            type="button"
            aria-label={showConfirmPassword ? 'Ocultar contraseña' : 'Mostrar contraseña'}
            onClick={() => setShowConfirmPassword((p) => !p)}
            className="absolute right-2.5 top-1/2 -translate-y-1/2 w-8 h-8 rounded-full flex items-center justify-center text-slate-500 hover:text-slate-800 dark:hover:text-slate-200 cursor-pointer"
          >
            {showConfirmPassword ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
          </button>
        </div>
        {fieldErrors.confirmPassword && (
          <p className="text-xs text-red-600 dark:text-red-400 mt-1 font-medium">
            {fieldErrors.confirmPassword}
          </p>
        )}
      </div>

      <button
        type="submit"
        data-onboarding-submit="email-password"
        disabled={isSubmitting || disabled}
        className="w-full min-h-[48px] px-5 rounded-full bg-[#129D44] hover:bg-[#0F8639] text-white font-bold text-sm flex items-center justify-center gap-2 shadow-md shadow-[#129D44]/20 transition-all cursor-pointer disabled:opacity-60 disabled:cursor-not-allowed"
      >
        {isSubmitting ? (
          <>
            <Loader2 className="w-4 h-4 animate-spin shrink-0" />
            <span>Creando cuenta...</span>
          </>
        ) : (
          <span>Crear cuenta y verificar correo</span>
        )}
      </button>

      <div className="text-center pt-1">
        <button
          type="button"
          disabled={isSubmitting || disabled}
          onClick={() => {
            setSubmitError(null);
            setSubMode('existing_login');
          }}
          className="text-xs font-semibold text-slate-600 dark:text-slate-300 hover:text-[#129D44] underline cursor-pointer"
        >
          ¿Ya tenés cuenta con correo y contraseña? Ingresá acá
        </button>
      </div>
    </form>
  );
};
