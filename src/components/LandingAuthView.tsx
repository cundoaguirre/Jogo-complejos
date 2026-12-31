import React, { useState } from 'react';
import { AlertCircle, ChevronLeft, Loader2 } from 'lucide-react';
import { useFirebase } from './FirebaseContext';
import { EmailPasswordLoginForm } from './auth/EmailPasswordLoginForm';
import { PasswordResetForm } from './auth/PasswordResetForm';
import { IntroPresentationView } from './auth/IntroPresentationView';

interface LandingAuthViewProps {
  onStartRegister?: () => void;
  onLoginWithGoogle?: () => Promise<any>;
  onSignInWithGoogle?: () => Promise<any>;
  onBeforeEmailLogin?: () => void;
  initialEntryMode?: LandingEntryMode;
  initialEmail?: string;
  isDarkMode?: boolean;
  onToggleDarkMode?: () => void;
  theme?: 'white' | 'black';
}

export type LandingEntryMode = 'options' | 'email_login' | 'password_reset';

const JOGO_LOGO_GREEN_SRC = '/assets/aistudio/Photoroom-20260208_161338_e1bc74ca.png';
const JOGO_LOGO_GREEN_FALLBACK_SRC = '/Logo-jogo-blanco.jpg';

const GoogleIcon: React.FC = () => (
  <svg className="w-[20px] h-[20px] shrink-0" viewBox="0 0 24 24" aria-hidden="true">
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
  theme = 'white',
}) => {
  const isBlackTheme = theme === 'black';
  const { authError, clearAuthError } = useFirebase();
  const [isLoggingIn, setIsLoggingIn] = useState(false);
  const [entryMode, setEntryMode] = useState<LandingEntryMode>(initialEntryMode);
  const [recoveryEmail, setRecoveryEmail] = useState(initialEmail);
  const [showPresentation, setShowPresentation] = useState(initialEntryMode === 'options');
  const [introSlide, setIntroSlide] = useState<0 | 1>(0);

  const handleStartFromPresentation = (currentSlide: 0 | 1) => {
    setIntroSlide(currentSlide);
    setEntryMode('options');
    setShowPresentation(false);
  };

  const handleBackToPresentation = () => {
    if (isLoggingIn) return;
    clearAuthError();
    setEntryMode('options');
    setShowPresentation(true);
  };

  if (showPresentation && entryMode === 'options' && !authError) {
    return (
      <IntroPresentationView
        initialSlide={introSlide}
        onSlideChange={setIntroSlide}
        onStart={handleStartFromPresentation}
      />
    );
  }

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
    <div
      translate="no"
      data-landing-theme={theme}
      className={`notranslate relative w-full min-h-[100dvh] ${
        isBlackTheme ? 'bg-black' : 'bg-white'
      } overflow-x-hidden overflow-y-auto font-['Source_Sans_3',system-ui,sans-serif]`}
      style={isBlackTheme ? { backgroundColor: '#000000' } : { backgroundColor: '#FFFFFF' }}
    >
      <div className="relative w-full max-w-[430px] mx-auto min-h-[100dvh] flex flex-col px-[9.2%] pt-[calc(env(safe-area-inset-top)+12px)] pb-[calc(env(safe-area-inset-bottom)+28px)] sm:justify-center sm:py-10">
        {/* Flecha de retroceso minimalista en esquina superior izquierda */}
        <button
          type="button"
          data-entry-action="back-to-intro"
          aria-label="Volver a la presentación"
          disabled={isLoggingIn}
          onClick={handleBackToPresentation}
          className={`absolute top-[calc(env(safe-area-inset-top)+12px)] left-[12px] z-20 w-11 h-11 flex items-center justify-center rounded-full bg-transparent text-[#999494] ${
            isBlackTheme ? 'hover:bg-white/[0.08]' : 'hover:bg-black/[0.04]'
          } active:scale-95 transition-[background-color,transform] cursor-pointer disabled:opacity-50`}
          style={{ color: '#999494' }}
        >
          <ChevronLeft className="w-[22px] h-[22px]" strokeWidth={1.6} />
        </button>

        {/* Logo oficial de Jogo */}
        <div className="mt-[clamp(38px,7.5dvh,58px)] sm:mt-0 flex justify-center">
          <img
            src={isBlackTheme ? '/assets/jogo-logo-white.png' : JOGO_LOGO_GREEN_SRC}
            onError={(e) => {
              const target = e.currentTarget;
              if (isBlackTheme) {
                if (!target.src.includes('logo-white.png')) {
                  target.src = '/logo-white.png';
                }
                return;
              }
              if (!target.src.includes('Logo-jogo-blanco.jpg')) {
                target.src = JOGO_LOGO_GREEN_FALLBACK_SRC;
              }
            }}
            alt="Jogo"
            draggable={false}
            className="w-[104px] sm:w-[108px] h-auto object-contain select-none pointer-events-none"
          />
        </div>

        {entryMode === 'password_reset' ? (
          <div
            className={`mt-[clamp(30px,5.5dvh,44px)] w-full ${
              isBlackTheme ? 'bg-white text-[#111827] rounded-2xl p-5 shadow-2xl' : ''
            }`}
          >
            <PasswordResetForm
              initialEmail={recoveryEmail}
              onBackToLogin={(typedEmail) => {
                setRecoveryEmail(typedEmail);
                setEntryMode('options');
              }}
            />
          </div>
        ) : (
          <>
            {/* Encabezado */}
            <header className="mt-[clamp(36px,7dvh,56px)] text-center">
              <h1
                className={`m-0 text-[20px] font-bold leading-[1.25] ${
                  isBlackTheme ? 'text-white' : 'text-[#535353]'
                }`}
              >
                Qué bueno que estés por acá!
              </h1>
              <p
                className={`mt-[4px] mb-0 text-[12px] font-normal leading-[1.35] ${
                  isBlackTheme ? 'text-white/70' : 'text-[#535353]'
                }`}
              >
                Ingresa a tu cuenta o crea una nueva para comenzar.
              </p>
            </header>

            {/* Error global de autenticación (p. ej., Google) */}
            {authError && (
              <div
                role="alert"
                className="mt-5 w-full p-3 bg-red-50 border border-red-200 rounded-[8px] text-red-700 text-[12px] flex items-center justify-between gap-2 text-left"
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

            {/* Formulario de correo y contraseña + botón Continuar */}
            <div className="mt-[clamp(28px,5.8dvh,44px)] w-full">
              <EmailPasswordLoginForm
                variant="loginScreen"
                theme={theme}
                initialEmail={recoveryEmail}
                onClearGlobalError={clearAuthError}
                onBack={handleBackToPresentation}
                onForgotPassword={(typedEmail) => {
                  setRecoveryEmail(typedEmail);
                  setEntryMode('password_reset');
                }}
                onSuccess={() => {
                  onBeforeEmailLogin?.();
                }}
              />
            </div>

            {/* Separador horizontal con "o" */}
            <div
              className="my-[clamp(18px,3dvh,22px)] flex items-center w-full"
              aria-hidden="true"
            >
              <span className="flex-1 h-[1.5px] bg-[#999494]" />
              <span className="px-4 text-[14px] font-normal leading-none text-[#999494]">o</span>
              <span className="flex-1 h-[1.5px] bg-[#999494]" />
            </div>

            {/* Botón Google: exactamente mismo ancho, alto y radio que Continuar */}
            <button
              type="button"
              data-entry-action="login"
              disabled={isLoggingIn}
              onClick={() => void handleLoginWithGoogle()}
              style={
                isBlackTheme
                  ? { backgroundColor: '#141414' }
                  : { backgroundColor: '#FFFFFF' }
              }
              className={`w-full h-[clamp(48px,7dvh,54px)] rounded-[7px] border ${
                isBlackTheme
                  ? 'bg-[#141414] border-[#2E2E2E] hover:bg-[#1F1F1F]'
                  : 'bg-white border-[#C8C8C8] hover:bg-[#F8F9FA]'
              } active:scale-[0.99] px-4 flex items-center justify-center gap-3 transition-[background-color,transform] cursor-pointer disabled:opacity-60 disabled:cursor-not-allowed`}
            >
              {isLoggingIn ? (
                <>
                  <Loader2
                    size={18}
                    className={`animate-spin shrink-0 ${
                      isBlackTheme ? 'text-white/80' : 'text-[#535353]'
                    }`}
                  />
                  <span
                    className={`text-[15px] font-normal whitespace-nowrap ${
                      isBlackTheme ? 'text-white/80' : 'text-[#535353]'
                    }`}
                  >
                    Iniciando sesión...
                  </span>
                </>
              ) : (
                <>
                  <GoogleIcon />
                  <span
                    className={`text-[15px] whitespace-nowrap ${
                      isBlackTheme ? 'text-white' : 'text-[#111111]'
                    }`}
                  >
                    <span className="font-normal">Inicia sesión con </span>
                    <span className="font-bold">Google</span>
                  </span>
                </>
              )}
            </button>

            {/* Enlace inferior de registro */}
            <div className="mt-[clamp(26px,5dvh,36px)] flex justify-center">
              <button
                type="button"
                data-entry-action="register"
                disabled={isLoggingIn}
                onClick={handleRegister}
                className="text-[12px] font-normal text-[#019F3A] underline underline-offset-2 hover:text-[#018A33] py-2 px-4 cursor-pointer disabled:opacity-60 disabled:cursor-not-allowed"
                style={{ color: '#019F3A' }}
              >
                Soy nuevo
              </button>
            </div>
          </>
        )}
      </div>
    </div>
  );
};
