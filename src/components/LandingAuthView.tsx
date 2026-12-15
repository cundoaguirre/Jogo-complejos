import React, { useState } from 'react';
import {
  AlertCircle,
  Loader2,
  Mail,
} from 'lucide-react';
import { useFirebase } from './FirebaseContext';
import { APP_BRANDING } from '../lib/appBranding';
import { EmailPasswordLoginForm } from './auth/EmailPasswordLoginForm';
import { PasswordResetForm } from './auth/PasswordResetForm';

interface LandingAuthViewProps {
  onStartRegister?: () => void;
  onLoginWithGoogle?: () => Promise<any>;
  onSignInWithGoogle?: () => Promise<any>;
  onBeforeEmailLogin?: () => void;
  initialEntryMode?: LandingEntryMode;
  initialEmail?: string;
  isDarkMode?: boolean;
  onToggleDarkMode?: () => void;
}

export type LandingEntryMode = 'options' | 'email_login' | 'password_reset';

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

export const LandingAuthView: React.FC<LandingAuthViewProps> = ({
  onStartRegister,
  onLoginWithGoogle,
  onSignInWithGoogle,
  onBeforeEmailLogin,
  initialEntryMode = 'options',
  initialEmail = '',
}) => {
  const { authError, clearAuthError } = useFirebase();
  const [isLoggingIn, setIsLoggingIn] = useState(false);
  const [entryMode, setEntryMode] = useState<LandingEntryMode>(initialEntryMode);
  const [recoveryEmail, setRecoveryEmail] = useState(initialEmail);

  const handleRegister = () => {
    if (isLoggingIn) return;
    clearAuthError();
    onStartRegister?.();
  };

  const handleLoginWithGoogle = async () => {
    if (isLoggingIn) return;
    setIsLoggingIn(true);
    clearAuthError();
    try {
      const handler = onLoginWithGoogle || onSignInWithGoogle;
      if (handler) {
        await handler();
      }
    } catch (err) {
      console.warn('[LandingAuth] login error:', err);
    } finally {
      setIsLoggingIn(false);
    }
  };

  return (
    <div translate="no" className="notranslate relative w-full min-h-[100dvh] overflow-hidden select-none">
      {/* CAPA 0: Fondo fotográfico de la cancha al 100% de alto y ancho (z-0) */}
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

      {/* CAPA 1: Superposición verde #019F3A al 86% de fuerza (14% transparencia) (z-10) */}
      <div
        className="absolute inset-0 w-full h-full pointer-events-none z-10"
        style={{ backgroundColor: 'rgba(1, 159, 58, 0.86)' }}
      />

      {/* CAPA 2: Contenido interactivo (z-20) */}
      <div className="relative z-20 min-h-[100dvh] w-full flex flex-col justify-between sm:justify-center sm:py-8 overflow-x-hidden">
        {/* Zona superior/media: Logo dependiente del entorno */}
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
                alt="Jogo"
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

        {/* Tarjeta Inferior Blanca con opciones de registro y login */}
        <div
          className="rounded-t-[32px] sm:rounded-[30px] !bg-[#FFFFFF] w-full pt-7 pb-9 sm:p-8 px-7 max-w-[440px] mx-auto relative z-20 shadow-2xl shadow-black/15"
          style={{ backgroundColor: '#FFFFFF' }}
        >
          {authError && (
            <div
              role="alert"
              className="mb-4 w-full p-3 bg-red-50 border border-red-200 rounded-2xl text-red-700 text-xs flex items-center justify-between gap-2 text-left"
            >
              <div className="flex items-center gap-2 min-w-0">
                <AlertCircle size={15} className="shrink-0 text-red-500" />
                <span className="flex-1 font-medium leading-snug">
                  {authError === 'popup-closed'
                    ? 'La ventana de Google fue cerrada antes de completar el ingreso.'
                    : authError}
                </span>
              </div>
              <button
                type="button"
                onClick={clearAuthError}
                className="text-[11px] font-semibold text-red-600 hover:text-red-800 underline cursor-pointer shrink-0 ml-1"
              >
                Cerrar
              </button>
            </div>
          )}

          {entryMode === 'options' && (
            <div className="flex flex-col gap-3 w-full">
              {/* Primer botón: Registrarme (abre el primer formulario sin iniciar Auth) */}
              <button
                type="button"
                data-entry-action="register"
                disabled={isLoggingIn}
                onClick={handleRegister}
                className="rounded-full w-full min-h-[50px] sm:min-h-[52px] px-5 bg-[#129D44] hover:bg-[#0F8639] active:scale-[0.99] text-white flex items-center justify-center shadow-md shadow-[#129D44]/25 transition-all cursor-pointer disabled:opacity-60 disabled:cursor-not-allowed"
              >
                <span className="text-[15px] sm:text-[15.5px] font-bold whitespace-nowrap">
                  Registrarme
                </span>
              </button>

              {/* Segundo botón: Iniciar sesión con Google */}
              <button
                type="button"
                data-entry-action="login"
                disabled={isLoggingIn}
                onClick={() => void handleLoginWithGoogle()}
                style={{ backgroundColor: '#FFFFFF' }}
                className="rounded-full w-full min-h-[50px] sm:min-h-[52px] px-5 !bg-[#FFFFFF] border border-[#D5DAE2] hover:bg-[#F8FAFC] active:scale-[0.99] flex items-center justify-center gap-2.5 transition-all cursor-pointer disabled:opacity-60 disabled:cursor-not-allowed"
              >
                {isLoggingIn ? (
                  <>
                    <Loader2 size={18} className="animate-spin text-gray-500 shrink-0" />
                    <span className="text-[15px] sm:text-[15.5px] font-semibold text-gray-700 whitespace-nowrap">
                      Iniciando sesión...
                    </span>
                  </>
                ) : (
                  <>
                    <GoogleIcon />
                    <span className="text-[15px] sm:text-[15.5px] font-semibold !text-[#1A1A1A] whitespace-nowrap">
                      Iniciar sesión con Google
                    </span>
                  </>
                )}
              </button>

              {/* Tercer botón: Iniciar sesión con correo y contraseña */}
              <button
                type="button"
                data-entry-action="email-login"
                disabled={isLoggingIn}
                onClick={() => {
                  clearAuthError();
                  setEntryMode('email_login');
                }}
                style={{ backgroundColor: '#FFFFFF' }}
                className="rounded-full w-full min-h-[48px] sm:min-h-[50px] px-5 !bg-[#FFFFFF] border border-[#E5E7EB] hover:bg-[#F8FAFC] active:scale-[0.99] flex items-center justify-center gap-2.5 transition-all cursor-pointer disabled:opacity-60 disabled:cursor-not-allowed"
              >
                <Mail size={17} className="text-[#4B5563] shrink-0" />
                <span className="text-[14.5px] sm:text-[15px] font-semibold !text-[#1A1A1A] whitespace-nowrap">
                  Iniciar sesión con correo y contraseña
                </span>
              </button>
            </div>
          )}

          {entryMode === 'email_login' && (
            <EmailPasswordLoginForm
              initialEmail={recoveryEmail}
              onClearGlobalError={clearAuthError}
              onBack={() => setEntryMode('options')}
              onForgotPassword={(typedEmail) => {
                setRecoveryEmail(typedEmail);
                setEntryMode('password_reset');
              }}
              onSuccess={() => {
                onBeforeEmailLogin?.();
              }}
            />
          )}

          {entryMode === 'password_reset' && (
            <PasswordResetForm
              initialEmail={recoveryEmail}
              onBackToLogin={(typedEmail) => {
                setRecoveryEmail(typedEmail);
                setEntryMode('email_login');
              }}
            />
          )}
        </div>
      </div>
    </div>
  );
};
