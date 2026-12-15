import React, { useEffect, useState } from 'react';
import { AlertCircle, CheckCircle2, Loader2 } from 'lucide-react';
import { APP_BRANDING } from '../../lib/appBranding';
import { applyEmailVerificationActionCode } from '../../lib/authService';

interface EmailVerificationActionViewProps {
  oobCode: string;
  onContinue: () => void | Promise<void>;
}

type VerifyEmailState =
  | { status: 'verifying' }
  | { status: 'verified' }
  | { status: 'error'; message: string };

export const EmailVerificationActionView: React.FC<EmailVerificationActionViewProps> = ({
  oobCode,
  onContinue,
}) => {
  const [state, setState] = useState<VerifyEmailState>({ status: 'verifying' });

  useEffect(() => {
    let cancelled = false;
    setState({ status: 'verifying' });

    void applyEmailVerificationActionCode(oobCode).then((outcome) => {
      if (cancelled) return;
      if (outcome.status === 'verified') {
        if (typeof window !== 'undefined') {
          try {
            window.history.replaceState({}, '', '/auth/action');
          } catch {}
        }
        setState({ status: 'verified' });
      } else {
        setState({ status: 'error', message: outcome.error.message });
      }
    });

    return () => {
      cancelled = true;
    };
  }, [oobCode]);

  return (
    <div translate="no" className="notranslate relative w-full min-h-[100dvh] overflow-hidden select-none">
      <img
        src="/assets/invite-turf-bg.jpg"
        alt="Cancha de fútbol"
        className="absolute inset-0 w-full h-full object-cover object-center opacity-100 pointer-events-none z-0"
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
                alt={APP_BRANDING.appName}
                className="w-[156px] sm:w-[180px] h-auto object-contain select-none pointer-events-none"
              />
            </div>
          ) : (
            <img
              src={APP_BRANDING.loginLogoSrc}
              alt={APP_BRANDING.appName}
              className="w-[210px] sm:w-[236px] h-auto object-contain select-none pointer-events-none drop-shadow-md"
            />
          )}
        </div>

        <div
          className="rounded-t-[32px] sm:rounded-[30px] !bg-[#FFFFFF] w-full pt-7 pb-9 sm:p-8 px-7 max-w-[440px] mx-auto relative z-20 shadow-2xl shadow-black/15 text-center"
          style={{ backgroundColor: '#FFFFFF' }}
        >
          {state.status === 'verifying' && (
            <div data-auth-state="verify-email-verifying" className="py-6 flex flex-col items-center gap-3">
              <Loader2 className="w-8 h-8 text-[#129D44] animate-spin" />
              <div>
                <h2 className="text-base font-extrabold text-[#111827]">
                  Verificando tu correo electrónico
                </h2>
                <p className="text-xs text-[#6B7280] mt-1">
                  Confirmando tu enlace de verificación...
                </p>
              </div>
            </div>
          )}

          {state.status === 'verified' && (
            <div data-auth-state="verify-email-confirmed" className="space-y-4">
              <div className="w-12 h-12 rounded-2xl bg-emerald-50 text-[#129D44] flex items-center justify-center mx-auto">
                <CheckCircle2 className="w-6 h-6" />
              </div>
              <div>
                <h2 className="text-lg font-extrabold text-[#111827]">
                  Correo verificado
                </h2>
                <p className="text-xs text-[#6B7280] mt-1 leading-relaxed">
                  Tu dirección de correo electrónico quedó confirmada correctamente.
                </p>
              </div>
              <button
                type="button"
                onClick={() => void onContinue()}
                className="rounded-full w-full min-h-[48px] px-5 bg-[#129D44] hover:bg-[#0F8639] text-white text-sm font-bold flex items-center justify-center shadow-md shadow-[#129D44]/20 transition-all cursor-pointer"
              >
                Continuar a Jogo
              </button>
            </div>
          )}

          {state.status === 'error' && (
            <div data-auth-state="verify-email-error" className="space-y-4">
              <div className="w-12 h-12 rounded-2xl bg-amber-50 text-amber-600 flex items-center justify-center mx-auto">
                <AlertCircle className="w-6 h-6" />
              </div>
              <div>
                <h2 className="text-base font-extrabold text-[#111827]">
                  No pudimos verificar este enlace
                </h2>
                <p className="text-xs text-[#6B7280] mt-1 leading-relaxed">{state.message}</p>
              </div>
              <button
                type="button"
                onClick={() => void onContinue()}
                className="rounded-full w-full min-h-[48px] px-5 bg-[#129D44] hover:bg-[#0F8639] text-white text-sm font-bold flex items-center justify-center shadow-md shadow-[#129D44]/20 transition-all cursor-pointer"
              >
                Volver a Jogo
              </button>
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
