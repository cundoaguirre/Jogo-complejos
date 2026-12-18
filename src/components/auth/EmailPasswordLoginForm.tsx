import React, { useState } from 'react';
import { AlertCircle, ArrowLeft, Eye, EyeOff, Loader2, Lock, Mail } from 'lucide-react';
import type { User as FirebaseUser } from 'firebase/auth';
import { loginWithEmailAndPassword, type AuthServiceDependencies } from '../../lib/authService';
import { validateEmailPasswordLogin, type AuthFormErrors } from '../../lib/authValidation';

interface EmailPasswordLoginFormProps {
  initialEmail?: string;
  onBeforeSubmit?: (email: string) => void;
  onSuccess?: (user: FirebaseUser) => void | Promise<void>;
  onError?: () => void;
  onForgotPassword: (currentEmail: string) => void;
  onBack: () => void;
  onClearGlobalError?: () => void;
  submitLabel?: string;
  backLabel?: string;
  authDepsOverride?: Partial<AuthServiceDependencies>;
}

export const EmailPasswordLoginForm: React.FC<EmailPasswordLoginFormProps> = ({
  initialEmail = '',
  onBeforeSubmit,
  onSuccess,
  onError,
  onForgotPassword,
  onBack,
  onClearGlobalError,
  submitLabel = 'Iniciar sesión',
  backLabel = 'Volver a las opciones de ingreso',
  authDepsOverride,
}) => {
  const [email, setEmail] = useState(initialEmail);
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [fieldErrors, setFieldErrors] = useState<AuthFormErrors>({});
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [isSubmitting, setIsSubmitting] = useState(false);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (isSubmitting) return;

    onClearGlobalError?.();
    setSubmitError(null);

    const validation = validateEmailPasswordLogin({ email, password });
    setFieldErrors(validation);
    if (validation.email || validation.password) {
      return;
    }

    onBeforeSubmit?.(email.trim());
    setIsSubmitting(true);
    try {
      const outcome = await loginWithEmailAndPassword({ email, password }, authDepsOverride);
      if (outcome.status === 'error') {
        setSubmitError(outcome.error.message);
        onError?.();
        return;
      }
      await onSuccess?.(outcome.user);
    } finally {
      setIsSubmitting(false);
    }
  };

  return (
    <form onSubmit={handleSubmit} noValidate className="w-full space-y-3.5 text-left">
      <div className="flex items-center justify-between gap-2 pb-1">
        <button
          type="button"
          onClick={onBack}
          disabled={isSubmitting}
          className="inline-flex items-center gap-1.5 text-xs font-semibold text-[#4B5563] hover:text-[#111827] transition-colors cursor-pointer disabled:opacity-50"
        >
          <ArrowLeft className="w-4 h-4" />
          <span>{backLabel}</span>
        </button>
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
          htmlFor="auth-login-email"
          className="block text-xs font-bold text-[#374151] mb-1.5"
        >
          Correo electrónico
        </label>
        <div className="relative">
          <Mail className="w-4 h-4 text-[#9CA3AF] absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none" />
          <input
            id="auth-login-email"
            type="email"
            inputMode="email"
            autoComplete="email"
            value={email}
            onChange={(e) => {
              setEmail(e.target.value);
              if (fieldErrors.email) setFieldErrors((p) => ({ ...p, email: undefined }));
              if (submitError) setSubmitError(null);
            }}
            placeholder="tu@correo.com"
            disabled={isSubmitting}
            className="w-full min-h-[46px] pl-10 pr-4 py-2 rounded-2xl border border-[#D5DAE2] bg-[#F9FAFB] text-sm text-[#111827] placeholder:text-[#9CA3AF] focus:outline-none focus:ring-2 focus:ring-[#129D44]/35 focus:border-[#129D44] disabled:opacity-60"
          />
        </div>
        {fieldErrors.email && (
          <p className="text-xs text-red-600 mt-1 font-medium">{fieldErrors.email}</p>
        )}
      </div>

      <div>
        <div className="flex items-center justify-between gap-2 mb-1.5">
          <label
            htmlFor="auth-login-password"
            className="block text-xs font-bold text-[#374151]"
          >
            Contraseña
          </label>
          <button
            type="button"
            disabled={isSubmitting}
            onClick={() => onForgotPassword(email)}
            className="text-xs font-semibold text-[#129D44] hover:text-[#0F8639] hover:underline cursor-pointer disabled:opacity-50"
          >
            ¿Olvidaste tu contraseña?
          </button>
        </div>
        <div className="relative">
          <Lock className="w-4 h-4 text-[#9CA3AF] absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none" />
          <input
            id="auth-login-password"
            type={showPassword ? 'text' : 'password'}
            autoComplete="current-password"
            value={password}
            onChange={(e) => {
              setPassword(e.target.value);
              if (fieldErrors.password) setFieldErrors((p) => ({ ...p, password: undefined }));
              if (submitError) setSubmitError(null);
            }}
            placeholder="Tu contraseña"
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
        {fieldErrors.password && (
          <p className="text-xs text-red-600 mt-1 font-medium">{fieldErrors.password}</p>
        )}
      </div>

      <button
        type="submit"
        data-auth-action="email-login-submit"
        disabled={isSubmitting}
        className="rounded-full w-full min-h-[48px] px-5 bg-[#129D44] hover:bg-[#0F8639] active:scale-[0.99] text-white text-sm font-bold flex items-center justify-center gap-2 shadow-md shadow-[#129D44]/20 transition-all cursor-pointer disabled:opacity-60 disabled:cursor-not-allowed"
      >
        {isSubmitting ? (
          <>
            <Loader2 size={17} className="animate-spin shrink-0" />
            <span>Ingresando...</span>
          </>
        ) : (
          <span>{submitLabel}</span>
        )}
      </button>
    </form>
  );
};
