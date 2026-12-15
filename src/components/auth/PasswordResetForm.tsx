import React, { useEffect, useState } from 'react';
import { AlertCircle, ArrowLeft, CheckCircle2, Loader2, Mail } from 'lucide-react';
import { requestPasswordReset, type AuthServiceDependencies } from '../../lib/authService';
import { validatePasswordResetEmail } from '../../lib/authValidation';

interface PasswordResetFormProps {
  initialEmail?: string;
  onBackToLogin: (email: string) => void;
  authDepsOverride?: Partial<AuthServiceDependencies>;
}

const RESET_COOLDOWN_SECONDS = 60;

export const PasswordResetForm: React.FC<PasswordResetFormProps> = ({
  initialEmail = '',
  onBackToLogin,
  authDepsOverride,
}) => {
  const [email, setEmail] = useState(initialEmail);
  const [emailError, setEmailError] = useState<string | null>(null);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [sentMessage, setSentMessage] = useState<string | null>(null);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [cooldownSeconds, setCooldownSeconds] = useState(0);

  useEffect(() => {
    if (cooldownSeconds <= 0) return;
    const timer = window.setInterval(() => {
      setCooldownSeconds((prev) => (prev > 1 ? prev - 1 : 0));
    }, 1000);
    return () => window.clearInterval(timer);
  }, [cooldownSeconds]);

  const handleSendReset = async (e?: React.FormEvent) => {
    e?.preventDefault();
    if (isSubmitting || cooldownSeconds > 0) return;

    const validationError = validatePasswordResetEmail(email);
    if (validationError) {
      setEmailError(validationError);
      return;
    }

    setEmailError(null);
    setSubmitError(null);
    setIsSubmitting(true);

    try {
      const outcome = await requestPasswordReset(email, authDepsOverride);
      if (outcome.status === 'error') {
        setSubmitError(outcome.error.message);
        return;
      }
      setSentMessage(outcome.message);
      setCooldownSeconds(RESET_COOLDOWN_SECONDS);
    } finally {
      setIsSubmitting(false);
    }
  };

  return (
    <div className="w-full space-y-3.5 text-left">
      <div className="flex items-center justify-between gap-2 pb-1">
        <button
          type="button"
          onClick={() => onBackToLogin(email)}
          disabled={isSubmitting}
          className="inline-flex items-center gap-1.5 text-xs font-semibold text-[#4B5563] hover:text-[#111827] transition-colors cursor-pointer disabled:opacity-50"
        >
          <ArrowLeft className="w-4 h-4" />
          <span>Volver al inicio de sesión</span>
        </button>
      </div>

      <div>
        <h2 className="text-base font-extrabold text-[#111827]">
          Recuperar contraseña
        </h2>
        <p className="text-xs text-[#6B7280] mt-0.5 leading-relaxed">
          Ingresá tu correo electrónico y te enviaremos un enlace seguro para crear una nueva contraseña.
        </p>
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

      {sentMessage ? (
        <div className="space-y-3">
          <div
            role="status"
            className="w-full p-3.5 bg-emerald-50 border border-emerald-200 rounded-2xl text-emerald-900 text-xs space-y-1.5"
          >
            <div className="flex items-start gap-2 font-bold text-[#129D44]">
              <CheckCircle2 size={16} className="shrink-0 mt-0.5" />
              <span>Solicitud procesada</span>
            </div>
            <p className="leading-relaxed text-emerald-950/85">{sentMessage}</p>
          </div>

          <div className="flex flex-col gap-2">
            <button
              type="button"
              disabled={isSubmitting || cooldownSeconds > 0}
              onClick={() => void handleSendReset()}
              className="rounded-full w-full min-h-[44px] px-4 bg-[#F3F4F6] hover:bg-[#E5E7EB] text-[#374151] text-xs font-bold transition-colors cursor-pointer disabled:opacity-60 disabled:cursor-not-allowed"
            >
              {isSubmitting
                ? 'Enviando...'
                : cooldownSeconds > 0
                  ? `Reenviar en ${cooldownSeconds}s`
                  : 'Reenviar enlace'}
            </button>
            <button
              type="button"
              onClick={() => onBackToLogin(email)}
              className="rounded-full w-full min-h-[46px] px-5 bg-[#129D44] hover:bg-[#0F8639] text-white text-sm font-bold transition-all cursor-pointer"
            >
              Volver al inicio de sesión
            </button>
          </div>
        </div>
      ) : (
        <form onSubmit={handleSendReset} noValidate className="space-y-3.5">
          <div>
            <label
              htmlFor="auth-reset-email"
              className="block text-xs font-bold text-[#374151] mb-1.5"
            >
              Correo electrónico
            </label>
            <div className="relative">
              <Mail className="w-4 h-4 text-[#9CA3AF] absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none" />
              <input
                id="auth-reset-email"
                type="email"
                inputMode="email"
                autoComplete="email"
                value={email}
                onChange={(e) => {
                  setEmail(e.target.value);
                  if (emailError) setEmailError(null);
                  if (submitError) setSubmitError(null);
                }}
                placeholder="tu@correo.com"
                disabled={isSubmitting}
                className="w-full min-h-[46px] pl-10 pr-4 py-2 rounded-2xl border border-[#D5DAE2] bg-[#F9FAFB] text-sm text-[#111827] placeholder:text-[#9CA3AF] focus:outline-none focus:ring-2 focus:ring-[#129D44]/35 focus:border-[#129D44] disabled:opacity-60"
              />
            </div>
            {emailError && (
              <p className="text-xs text-red-600 mt-1 font-medium">{emailError}</p>
            )}
          </div>

          <button
            type="submit"
            data-auth-action="password-reset-submit"
            disabled={isSubmitting || cooldownSeconds > 0}
            className="rounded-full w-full min-h-[48px] px-5 bg-[#129D44] hover:bg-[#0F8639] active:scale-[0.99] text-white text-sm font-bold flex items-center justify-center gap-2 shadow-md shadow-[#129D44]/20 transition-all cursor-pointer disabled:opacity-60 disabled:cursor-not-allowed"
          >
            {isSubmitting ? (
              <>
                <Loader2 size={17} className="animate-spin shrink-0" />
                <span>Enviando enlace...</span>
              </>
            ) : (
              <span>Enviar enlace de recuperación</span>
            )}
          </button>
        </form>
      )}
    </div>
  );
};
