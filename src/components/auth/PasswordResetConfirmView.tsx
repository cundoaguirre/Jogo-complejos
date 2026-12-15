import React, { useEffect, useState } from 'react';
import {
  AlertCircle,
  ArrowLeft,
  CheckCircle2,
  Eye,
  EyeOff,
  KeyRound,
  Loader2,
  Lock,
} from 'lucide-react';
import { APP_BRANDING } from '../../lib/appBranding';
import {
  confirmPasswordResetAction,
  verifyPasswordResetActionCode,
} from '../../lib/authService';
import {
  AUTH_PASSWORD_MIN_LENGTH,
  validatePasswordResetConfirmation,
  type AuthFormErrors,
  type MappedAuthError,
} from '../../lib/authValidation';
import { PasswordResetForm } from './PasswordResetForm';

interface PasswordResetConfirmViewProps {
  oobCode: string;
  initialInvalid?: boolean;
  onGoToLogin: (email?: string) => void | Promise<void>;
}

type RecoveryViewState =
  | { status: 'verifying' }
  | { status: 'ready'; email: string }
  | { status: 'confirmed'; email: string }
  | { status: 'invalid'; error: MappedAuthError }
  | { status: 'request_new'; email: string };

const FALLBACK_INVALID_ERROR: MappedAuthError = {
  code: 'auth/invalid-action-code',
  category: 'invalid_action_code',
  message: 'Este enlace es inválido, venció o ya fue utilizado. Solicitá uno nuevo para continuar.',
  canRetry: false,
};

export const PasswordResetConfirmView: React.FC<PasswordResetConfirmViewProps> = ({
  oobCode,
  initialInvalid = false,
  onGoToLogin,
}) => {
  const [viewState, setViewState] = useState<RecoveryViewState>(() =>
    initialInvalid || !oobCode.trim()
      ? { status: 'invalid', error: FALLBACK_INVALID_ERROR }
      : { status: 'verifying' }
  );
  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [showConfirmPassword, setShowConfirmPassword] = useState(false);
  const [fieldErrors, setFieldErrors] = useState<AuthFormErrors>({});
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [isSubmitting, setIsSubmitting] = useState(false);

  useEffect(() => {
    const cleanCode = String(oobCode || '').trim();
    if (initialInvalid || !cleanCode) {
      setViewState({ status: 'invalid', error: FALLBACK_INVALID_ERROR });
      return;
    }

    let cancelled = false;
    setViewState({ status: 'verifying' });
    setSubmitError(null);
    setFieldErrors({});
    setPassword('');
    setConfirmPassword('');

    void verifyPasswordResetActionCode(cleanCode).then((outcome) => {
      if (cancelled) return;
      if (outcome.status === 'valid') {
        setViewState({ status: 'ready', email: outcome.email });
      } else {
        setViewState({ status: 'invalid', error: outcome.error });
      }
    });

    return () => {
      cancelled = true;
    };
  }, [oobCode, initialInvalid]);

  const handleConfirmSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (isSubmitting || viewState.status !== 'ready') return;

    const validation = validatePasswordResetConfirmation({ password, confirmPassword });
    setFieldErrors(validation);
    if (validation.password || validation.confirmPassword) {
      return;
    }

    setSubmitError(null);
    setIsSubmitting(true);

    try {
      const outcome = await confirmPasswordResetAction({
        oobCode,
        password,
        confirmPassword,
      });

      if (outcome.status === 'error') {
        if (
          outcome.error.category === 'expired_action_code' ||
          outcome.error.category === 'invalid_action_code'
        ) {
          setViewState({ status: 'invalid', error: outcome.error });
          return;
        }
        setSubmitError(outcome.error.message);
        return;
      }

      if (typeof window !== 'undefined') {
        try {
          window.history.replaceState({}, '', '/auth/action');
        } catch {}
      }
      setPassword('');
      setConfirmPassword('');
      setViewState({ status: 'confirmed', email: viewState.email });
    } finally {
      setIsSubmitting(false);
    }
  };

  return (
    <div translate="no" className="notranslate relative w-full min-h-[100dvh] overflow-hidden select-none">
      <img
        src="/assets/invite-turf-bg.jpg"
        alt="Cancha de fútbol"
        className="absolute inset-0 w-full h-full object-cover object-center opacity-100 pointer-events-none z-0"
        onError={(e) => {
          const target = e.currentTarget;
          if (!target.src.includes('0be87cd4.jpg')) {
            target.src = '/assets/aistudio/9b17478566e4541d0358a0917f54a00e_0be87cd4.jpg';
          }
        }}
      />

      <div
        className="absolute inset-0 w-full h-full pointer-events-none z-10"
        style={{ backgroundColor: 'rgba(1, 159, 58, 0.86)' }}
      />

      <div className="relative z-20 min-h-[100dvh] w-full flex flex-col justify-between sm:justify-center sm:py-8 overflow-x-hidden">
        <div className="flex-1 sm:flex-none flex flex-col justify-center items-center px-6 py-6 sm:pb-8 sm:pt-0">
          {APP_BRANDING.loginLogoHasWhiteCard ? (
            <div className="bg-white rounded-[28px] p-5 sm:p-6 shadow-xl flex items-center justify-center border border-white/80">
              <img
                src={APP_BRANDING.loginLogoSrc}
                onError={(e) => {
                  const target = e.currentTarget;
                  const fallback = APP_BRANDING.loginLogoFallbacks[0];
                  if (fallback && !target.src.includes(fallback)) {
                    target.src = fallback;
                  }
                }}
                alt={APP_BRANDING.appName}
                className="w-[156px] sm:w-[180px] h-auto object-contain select-none pointer-events-none"
              />
            </div>
          ) : (
            <img
              src={APP_BRANDING.loginLogoSrc}
              onError={(e) => {
                const target = e.currentTarget;
                if (!target.src.includes('jogo-logo-white.png')) {
                  target.src = '/assets/jogo-logo-white.png';
                } else if (!target.src.includes('logo-white.png')) {
                  target.src = '/logo-white.png';
                }
              }}
              alt={APP_BRANDING.appName}
              className="w-[210px] sm:w-[236px] h-auto object-contain select-none pointer-events-none drop-shadow-md"
            />
          )}
        </div>

        <div
          className="rounded-t-[32px] sm:rounded-[30px] !bg-[#FFFFFF] w-full pt-7 pb-9 sm:p-8 px-7 max-w-[440px] mx-auto relative z-20 shadow-2xl shadow-black/15 text-left"
          style={{ backgroundColor: '#FFFFFF' }}
        >
          {viewState.status === 'verifying' && (
            <div
              data-auth-state="password-reset-verifying"
              className="py-6 flex flex-col items-center text-center gap-3"
            >
              <Loader2 className="w-8 h-8 text-[#129D44] animate-spin" />
              <div>
                <h2 className="text-base font-extrabold text-[#111827]">
                  Verificando enlace de recuperación
                </h2>
                <p className="text-xs text-[#6B7280] mt-1">
                  Estamos comprobando que el enlace sea válido...
                </p>
              </div>
            </div>
          )}

          {viewState.status === 'ready' && (
            <form
              onSubmit={handleConfirmSubmit}
              noValidate
              data-auth-state="password-reset-ready"
              className="space-y-3.5"
            >
              <div className="flex items-start gap-3">
                <div className="w-10 h-10 rounded-xl bg-emerald-50 text-[#129D44] flex items-center justify-center shrink-0">
                  <KeyRound className="w-5 h-5" />
                </div>
                <div className="min-w-0 flex-1">
                  <h2 className="text-base font-extrabold text-[#111827]">
                    Creá tu nueva contraseña
                  </h2>
                  {viewState.email && (
                    <p className="text-xs text-[#6B7280] mt-0.5 truncate">
                      Cuenta: <span className="font-semibold text-[#374151]">{viewState.email}</span>
                    </p>
                  )}
                </div>
              </div>

              {submitError && (
                <div
                  role="alert"
                  className="w-full p-3 bg-red-50 border border-red-200 rounded-2xl text-red-700 text-xs flex items-start gap-2"
                >
                  <AlertCircle size={15} className="shrink-0 text-red-500 mt-0.5" />
                  <span className="font-medium leading-snug">{submitError}</span>
                </div>
              )}

              <div>
                <label
                  htmlFor="auth-reset-new-password"
                  className="block text-xs font-bold text-[#374151] mb-1.5"
                >
                  Nueva contraseña
                </label>
                <div className="relative">
                  <Lock className="w-4 h-4 text-[#9CA3AF] absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none" />
                  <input
                    id="auth-reset-new-password"
                    type={showPassword ? 'text' : 'password'}
                    autoComplete="new-password"
                    value={password}
                    onChange={(e) => {
                      setPassword(e.target.value);
                      if (fieldErrors.password) setFieldErrors((p) => ({ ...p, password: undefined }));
                      if (submitError) setSubmitError(null);
                    }}
                    placeholder={`Mínimo ${AUTH_PASSWORD_MIN_LENGTH} caracteres`}
                    disabled={isSubmitting}
                    className="w-full min-h-[46px] pl-10 pr-11 py-2 rounded-2xl border border-[#D5DAE2] bg-[#F9FAFB] text-sm text-[#111827] placeholder:text-[#9CA3AF] focus:outline-none focus:ring-2 focus:ring-[#129D44]/35 focus:border-[#129D44] disabled:opacity-60"
                  />
                  <button
                    type="button"
                    aria-label={showPassword ? 'Ocultar contraseña' : 'Mostrar contraseña'}
                    onClick={() => setShowPassword((prev) => !prev)}
                    className="absolute right-2.5 top-1/2 -translate-y-1/2 w-8 h-8 rounded-full flex items-center justify-center text-[#6B7280] hover:text-[#111827] hover:bg-black/5 cursor-pointer"
                  >
                    {showPassword ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                  </button>
                </div>
                <p className="text-[11px] text-[#6B7280] mt-1">
                  Al menos {AUTH_PASSWORD_MIN_LENGTH} caracteres, incluyendo letras y números.
                </p>
                {fieldErrors.password && (
                  <p className="text-xs text-red-600 mt-1 font-medium">{fieldErrors.password}</p>
                )}
              </div>

              <div>
                <label
                  htmlFor="auth-reset-confirm-password"
                  className="block text-xs font-bold text-[#374151] mb-1.5"
                >
                  Confirmar nueva contraseña
                </label>
                <div className="relative">
                  <Lock className="w-4 h-4 text-[#9CA3AF] absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none" />
                  <input
                    id="auth-reset-confirm-password"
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
                    placeholder="Repetí tu nueva contraseña"
                    disabled={isSubmitting}
                    className="w-full min-h-[46px] pl-10 pr-11 py-2 rounded-2xl border border-[#D5DAE2] bg-[#F9FAFB] text-sm text-[#111827] placeholder:text-[#9CA3AF] focus:outline-none focus:ring-2 focus:ring-[#129D44]/35 focus:border-[#129D44] disabled:opacity-60"
                  />
                  <button
                    type="button"
                    aria-label={showConfirmPassword ? 'Ocultar contraseña' : 'Mostrar contraseña'}
                    onClick={() => setShowConfirmPassword((prev) => !prev)}
                    className="absolute right-2.5 top-1/2 -translate-y-1/2 w-8 h-8 rounded-full flex items-center justify-center text-[#6B7280] hover:text-[#111827] hover:bg-black/5 cursor-pointer"
                  >
                    {showConfirmPassword ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                  </button>
                </div>
                {fieldErrors.confirmPassword && (
                  <p className="text-xs text-red-600 mt-1 font-medium">
                    {fieldErrors.confirmPassword}
                  </p>
                )}
              </div>

              <button
                type="submit"
                data-auth-action="password-reset-confirm-submit"
                disabled={isSubmitting}
                className="rounded-full w-full min-h-[48px] px-5 bg-[#129D44] hover:bg-[#0F8639] active:scale-[0.99] text-white text-sm font-bold flex items-center justify-center gap-2 shadow-md shadow-[#129D44]/20 transition-all cursor-pointer disabled:opacity-60 disabled:cursor-not-allowed"
              >
                {isSubmitting ? (
                  <>
                    <Loader2 size={17} className="animate-spin shrink-0" />
                    <span>Guardando contraseña...</span>
                  </>
                ) : (
                  <span>Guardar nueva contraseña</span>
                )}
              </button>

              <button
                type="button"
                disabled={isSubmitting}
                onClick={() => void onGoToLogin(viewState.email)}
                className="w-full min-h-[40px] px-4 rounded-full text-xs font-semibold text-[#4B5563] hover:text-[#111827] transition-colors cursor-pointer"
              >
                Volver al inicio de sesión
              </button>
            </form>
          )}

          {viewState.status === 'confirmed' && (
            <div
              data-auth-state="password-reset-confirmed"
              className="space-y-4 text-center"
            >
              <div className="w-12 h-12 rounded-2xl bg-emerald-50 text-[#129D44] flex items-center justify-center mx-auto">
                <CheckCircle2 className="w-6 h-6" />
              </div>
              <div>
                <h2 className="text-lg font-extrabold text-[#111827]">
                  Contraseña actualizada
                </h2>
                <p className="text-xs text-[#6B7280] mt-1 leading-relaxed">
                  Tu nueva contraseña ya está guardada. Ahora podés ingresar a Jogo con tu correo electrónico.
                </p>
              </div>
              <button
                type="button"
                data-auth-action="password-reset-go-login"
                onClick={() => void onGoToLogin(viewState.email)}
                className="rounded-full w-full min-h-[48px] px-5 bg-[#129D44] hover:bg-[#0F8639] text-white text-sm font-bold flex items-center justify-center shadow-md shadow-[#129D44]/20 transition-all cursor-pointer"
              >
                Ir a iniciar sesión
              </button>
            </div>
          )}

          {viewState.status === 'invalid' && (
            <div
              data-auth-state="password-reset-invalid"
              className="space-y-4"
            >
              <div className="flex items-start gap-3">
                <div className="w-10 h-10 rounded-xl bg-amber-50 text-amber-600 flex items-center justify-center shrink-0">
                  <AlertCircle className="w-5 h-5" />
                </div>
                <div className="min-w-0 flex-1">
                  <h2 className="text-base font-extrabold text-[#111827]">
                    {viewState.error.category === 'expired_action_code'
                      ? 'El enlace de recuperación venció'
                      : 'Enlace inválido o ya utilizado'}
                  </h2>
                  <p className="text-xs text-[#6B7280] mt-1 leading-relaxed">
                    {viewState.error.message}
                  </p>
                </div>
              </div>

              <div className="rounded-2xl bg-[#F9FAFB] border border-[#E5E7EB] p-3 text-[11.5px] text-[#4B5563] leading-relaxed">
                Por seguridad, los enlaces para restablecer contraseña tienen validez limitada y funcionan una única vez. Solicitá un nuevo enlace desde acá.
              </div>

              <div className="space-y-2.5">
                <button
                  type="button"
                  data-auth-action="password-reset-request-new"
                  onClick={() => setViewState({ status: 'request_new', email: '' })}
                  className="rounded-full w-full min-h-[48px] px-5 bg-[#129D44] hover:bg-[#0F8639] text-white text-sm font-bold flex items-center justify-center shadow-md shadow-[#129D44]/20 transition-all cursor-pointer"
                >
                  Solicitar nuevo enlace
                </button>
                <button
                  type="button"
                  onClick={() => void onGoToLogin()}
                  className="rounded-full w-full min-h-[44px] px-4 bg-[#F3F4F6] hover:bg-[#E5E7EB] text-[#374151] text-xs font-bold inline-flex items-center justify-center gap-1.5 transition-colors cursor-pointer"
                >
                  <ArrowLeft className="w-3.5 h-3.5" />
                  <span>Volver al inicio de sesión</span>
                </button>
              </div>
            </div>
          )}

          {viewState.status === 'request_new' && (
            <PasswordResetForm
              initialEmail={viewState.email}
              onBackToLogin={(typedEmail) => void onGoToLogin(typedEmail)}
            />
          )}
        </div>
      </div>
    </div>
  );
};
