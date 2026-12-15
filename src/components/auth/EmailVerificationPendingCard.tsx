import React, { useCallback, useEffect, useRef, useState } from 'react';
import { AlertCircle, CheckCircle2, Loader2, MailCheck, RefreshCw } from 'lucide-react';
import type { User as FirebaseUser } from 'firebase/auth';
import { resendVerificationEmail } from '../../lib/authService';

interface EmailVerificationPendingCardProps {
  email: string;
  initialVerificationError?: string | null;
  initialEmailSent?: boolean;
  context: 'onboarding' | 'access_denied' | 'invite';
  isStaging?: boolean;
  onCheckVerification: () => Promise<FirebaseUser | null>;
  onVerified?: (user: FirebaseUser) => void | Promise<void>;
  onSecondaryAction?: () => void | Promise<void>;
  secondaryActionLabel?: string;
}

const RESEND_COOLDOWN_SECONDS = 45;
const AUTO_CHECK_THROTTLE_MS = 5000;

export const EmailVerificationPendingCard: React.FC<EmailVerificationPendingCardProps> = ({
  email,
  initialVerificationError = null,
  initialEmailSent = true,
  context,
  isStaging = false,
  onCheckVerification,
  onVerified,
  onSecondaryAction,
  secondaryActionLabel = 'Usar otro correo o cerrar sesión',
}) => {
  const [isChecking, setIsChecking] = useState(false);
  const [isResending, setIsResending] = useState(false);
  const [cooldownSeconds, setCooldownSeconds] = useState(initialEmailSent ? RESEND_COOLDOWN_SECONDS : 0);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(initialVerificationError);
  const lastAutoCheckRef = useRef<number>(0);
  const checkingRef = useRef<boolean>(false);

  useEffect(() => {
    if (cooldownSeconds <= 0) return;
    const timer = window.setInterval(() => {
      setCooldownSeconds((prev) => (prev > 1 ? prev - 1 : 0));
    }, 1000);
    return () => window.clearInterval(timer);
  }, [cooldownSeconds]);

  const runVerificationCheck = useCallback(
    async (silentIfUnverified: boolean) => {
      if (checkingRef.current) return;
      checkingRef.current = true;
      setIsChecking(true);
      if (!silentIfUnverified) {
        setErrorMessage(null);
        setStatusMessage(null);
      }

      try {
        const refreshed = await onCheckVerification();
        if (refreshed && refreshed.emailVerified === true) {
          setStatusMessage('Correo verificado correctamente.');
          await onVerified?.(refreshed);
          return;
        }
        if (!silentIfUnverified) {
          setErrorMessage(
            'Todavía no detectamos la confirmación de tu correo. Abrí el enlace que enviamos a tu casilla y volvé a tocar "Ya verifiqué mi correo".'
          );
        }
      } catch {
        if (!silentIfUnverified) {
          setErrorMessage(
            'No pudimos consultar el estado de verificación en este momento. Intentá nuevamente.'
          );
        }
      } finally {
        checkingRef.current = false;
        setIsChecking(false);
      }
    },
    [onCheckVerification, onVerified]
  );

  // Al volver a la pestaña después de hacer clic en el enlace del correo, verificamos suavemente
  useEffect(() => {
    const maybeAutoCheck = () => {
      if (document.visibilityState === 'hidden') return;
      const now = Date.now();
      if (now - lastAutoCheckRef.current < AUTO_CHECK_THROTTLE_MS) return;
      lastAutoCheckRef.current = now;
      void runVerificationCheck(true);
    };

    window.addEventListener('focus', maybeAutoCheck);
    document.addEventListener('visibilitychange', maybeAutoCheck);
    return () => {
      window.removeEventListener('focus', maybeAutoCheck);
      document.removeEventListener('visibilitychange', maybeAutoCheck);
    };
  }, [runVerificationCheck]);

  const handleResend = async () => {
    if (isResending || cooldownSeconds > 0) return;
    setIsResending(true);
    setErrorMessage(null);
    setStatusMessage(null);

    try {
      const outcome = await resendVerificationEmail();
      if (outcome.status === 'already_verified') {
        await runVerificationCheck(false);
        return;
      }
      if (outcome.status === 'error') {
        setErrorMessage(outcome.error.message);
        return;
      }
      setStatusMessage(outcome.message);
      setCooldownSeconds(RESEND_COOLDOWN_SECONDS);
    } finally {
      setIsResending(false);
    }
  };

  return (
    <div
      data-auth-state="email-verification-pending"
      className="w-full rounded-2xl border border-slate-200 dark:border-slate-700 bg-slate-50/90 dark:bg-slate-800/70 p-4 sm:p-5 text-left space-y-4"
    >
      <div className="flex items-start gap-3">
        <div className="w-10 h-10 rounded-xl bg-emerald-100 dark:bg-emerald-950/70 text-[#129D44] dark:text-emerald-400 flex items-center justify-center shrink-0">
          <MailCheck className="w-5 h-5" />
        </div>
        <div className="min-w-0 flex-1">
          <h3 className="text-sm sm:text-base font-extrabold text-slate-900 dark:text-white">
            Verificá tu correo electrónico
          </h3>
          <p className="text-xs text-slate-600 dark:text-slate-300 mt-1 leading-relaxed">
            Enviamos un enlace de verificación a{' '}
            <span className="font-bold text-slate-900 dark:text-white break-all">{email}</span>.
            {context === 'onboarding'
              ? ' Hasta que confirmes tu casilla, tu complejo no se creará ni correrá la prueba gratuita.'
              : context === 'invite'
                ? ' Confirmá tu casilla para completar tu incorporación al complejo.'
                : ' Confirmá tu casilla para continuar.'}
          </p>
          {isStaging && (
            <p className="text-[11px] text-slate-500 dark:text-slate-400 mt-1.5 leading-relaxed">
              Luego de verificar el correo, en este entorno de pruebas tu cuenta también deberá figurar habilitada en la lista de testers autorizados.
            </p>
          )}
        </div>
      </div>

      <div className="rounded-xl bg-white dark:bg-slate-900 border border-slate-200/80 dark:border-slate-700/80 px-3.5 py-2.5 text-[11.5px] text-slate-600 dark:text-slate-300 space-y-1">
        <p className="font-semibold text-slate-800 dark:text-slate-200">Pasos para continuar:</p>
        <p>1. Abrí tu casilla (revisá también Spam o Promociones).</p>
        <p>2. Hacé clic en el enlace de verificación que te enviamos.</p>
        <p>3. Volvé acá y tocá <span className="font-semibold">“Ya verifiqué mi correo”</span>.</p>
      </div>

      {statusMessage && (
        <div
          role="status"
          className="p-3 rounded-xl bg-emerald-50 dark:bg-emerald-950/50 border border-emerald-200 dark:border-emerald-800 text-xs text-emerald-800 dark:text-emerald-200 flex items-start gap-2"
        >
          <CheckCircle2 className="w-4 h-4 text-[#129D44] shrink-0 mt-0.5" />
          <span>{statusMessage}</span>
        </div>
      )}

      {errorMessage && (
        <div
          role="alert"
          className="p-3 rounded-xl bg-amber-50 dark:bg-amber-950/40 border border-amber-200 dark:border-amber-800 text-xs text-amber-900 dark:text-amber-200 flex items-start gap-2"
        >
          <AlertCircle className="w-4 h-4 text-amber-600 shrink-0 mt-0.5" />
          <span>{errorMessage}</span>
        </div>
      )}

      <div className="space-y-2.5">
        <button
          type="button"
          data-auth-action="verify-email-recheck"
          disabled={isChecking || isResending}
          onClick={() => void runVerificationCheck(false)}
          className="w-full min-h-[48px] px-5 rounded-full bg-[#129D44] hover:bg-[#0F8639] text-white text-sm font-bold flex items-center justify-center gap-2 shadow-md shadow-[#129D44]/20 transition-all cursor-pointer disabled:opacity-60 disabled:cursor-not-allowed"
        >
          {isChecking ? (
            <>
              <Loader2 className="w-4 h-4 animate-spin shrink-0" />
              <span>Comprobando verificación...</span>
            </>
          ) : (
            <>
              <RefreshCw className="w-4 h-4 shrink-0" />
              <span>Ya verifiqué mi correo</span>
            </>
          )}
        </button>

        <button
          type="button"
          data-auth-action="verify-email-resend"
          disabled={isResending || isChecking || cooldownSeconds > 0}
          onClick={() => void handleResend()}
          className="w-full min-h-[44px] px-4 rounded-full bg-white dark:bg-slate-900 hover:bg-slate-100 dark:hover:bg-slate-800 text-slate-700 dark:text-slate-200 text-xs font-bold border border-slate-200 dark:border-slate-700 transition-colors cursor-pointer disabled:opacity-60 disabled:cursor-not-allowed"
        >
          {isResending
            ? 'Reenviando correo...'
            : cooldownSeconds > 0
              ? `Reenviar correo de verificación (${cooldownSeconds}s)`
              : 'Reenviar correo de verificación'}
        </button>

        {onSecondaryAction && (
          <button
            type="button"
            disabled={isChecking || isResending}
            onClick={() => void onSecondaryAction()}
            className="w-full min-h-[40px] px-4 rounded-full text-xs font-semibold text-slate-500 dark:text-slate-400 hover:text-slate-800 dark:hover:text-slate-200 transition-colors cursor-pointer"
          >
            {secondaryActionLabel}
          </button>
        )}
      </div>
    </div>
  );
};
