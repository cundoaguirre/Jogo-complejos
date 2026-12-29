import React, { useState } from 'react';
import { AlertCircle, ArrowLeft, Loader2 } from 'lucide-react';
import type { User as FirebaseUser } from 'firebase/auth';
import type { AuthServiceDependencies, EmailRegisterOutcome } from '../../lib/authService';
import { EmailPasswordRegisterSection } from '../auth/EmailPasswordRegisterSection';
import { EmailVerificationPendingCard } from '../auth/EmailVerificationPendingCard';

const GoogleIcon: React.FC = () => (
  <svg className="w-[19px] h-[19px] shrink-0" viewBox="0 0 24 24" aria-hidden="true">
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

interface FinalizeRegistrationStepProps {
  complexName: string;
  declaredEmail: string;
  ownerName: string;
  environment: 'staging' | 'production';
  displayedError: string | null;
  isSubmitting: boolean;
  hasPendingAuthSubmission: boolean;
  pendingVerificationUser: FirebaseUser | null;
  verificationEmailMeta: {
    sent: boolean;
    error: string | null;
  };
  registerWithEmailFn?: (params: {
    email: string;
    password: string;
    confirmPassword: string;
    expectedEmail?: string;
    displayName?: string;
  }) => Promise<EmailRegisterOutcome>;
  authDepsOverride?: Partial<AuthServiceDependencies>;
  existingAccountEmail?: string | null;
  title?: React.ReactNode;
  subtitle?: React.ReactNode;
  copyContext?: 'onboarding' | 'invite';
  inlineExistingLoginOnGoToLogin?: boolean;
  onClearExistingAccountEmail?: () => void;
  onEditOwnerData: () => void;
  onBeforeCreateAccount: () => boolean | void;
  onAuthRequestError?: (message?: string | null) => void;
  onExistingEmailDetected?: (email: string) => void;
  onGoToLogin?: (email?: string) => void;
  onUseAnotherEmail?: () => void;
  onRegisteredPendingVerification: (params: {
    user: FirebaseUser;
    verificationEmailSent: boolean;
    verificationError?: string | null;
  }) => void;
  onSignedInExistingUser: (user: FirebaseUser) => void;
  onCancelEmailSection: () => void;
  onContinueWithGoogle: () => void;
  onCheckVerification: () => Promise<FirebaseUser | null>;
  onVerifiedUser: (user: FirebaseUser) => void;
  onLogoutPendingVerification: () => Promise<void>;
  onRetryClaim?: () => void;
}

export const FinalizeRegistrationStep: React.FC<FinalizeRegistrationStepProps> = ({
  complexName,
  declaredEmail,
  ownerName,
  environment,
  displayedError,
  isSubmitting,
  hasPendingAuthSubmission,
  pendingVerificationUser,
  verificationEmailMeta,
  registerWithEmailFn,
  authDepsOverride,
  existingAccountEmail = null,
  title,
  subtitle,
  copyContext = 'onboarding',
  inlineExistingLoginOnGoToLogin = false,
  onClearExistingAccountEmail,
  onEditOwnerData,
  onBeforeCreateAccount,
  onAuthRequestError,
  onExistingEmailDetected,
  onGoToLogin,
  onUseAnotherEmail,
  onRegisteredPendingVerification,
  onSignedInExistingUser,
  onCancelEmailSection,
  onContinueWithGoogle,
  onCheckVerification,
  onVerifiedUser,
  onLogoutPendingVerification,
  onRetryClaim,
}) => {
  const [authSubMode, setAuthSubMode] = useState<'register' | 'existing_login' | 'forgot_password'>('register');
  const [legalModal, setLegalModal] = useState<'terms' | 'privacy' | null>(null);

  const isGoogleDisabled = isSubmitting || hasPendingAuthSubmission;
  const displayComplexName = complexName.trim() || 'tu complejo';
  const resolvedTitle = title ?? (
    <>
      ¡Un último paso{' '}
      <br />
      y un nuevo comienzo!
    </>
  );
  const resolvedSubtitle = subtitle ?? 'Nos alegra ser parte de lo que viene 🥹';

  return (
    <div className="flex-1 flex flex-col w-full font-['Source_Sans_3',system-ui,sans-serif]">
      {/* Encabezado del paso */}
      <div className="mt-[clamp(22px,4dvh,32px)] text-left">
        <h1
          className="m-0 text-[20px] font-bold leading-[1.25] text-[#545454]"
          style={{ color: '#545454' }}
        >
          {resolvedTitle}
        </h1>
        <p
          className="mt-[4px] mb-0 text-[12px] font-normal leading-[1.35] text-[#999494]"
          style={{ color: '#999494' }}
        >
          {resolvedSubtitle}
        </p>
      </div>

      {/* Errores generales conservando datos ingresados */}
      {displayedError && (
        <div
          role="alert"
          className="mt-4 p-3 rounded-[10px] bg-red-50 border border-red-200 text-[12px] text-red-700 font-medium text-left space-y-2"
        >
          <div className="flex items-start gap-2">
            <AlertCircle className="w-4 h-4 text-red-500 shrink-0 mt-0.5" />
            <span>{displayedError}</span>
          </div>
          <div className="flex flex-wrap items-center gap-3">
            {onRetryClaim && (
              <button
                type="button"
                data-invite-action="retry-claim"
                disabled={isSubmitting}
                onClick={onRetryClaim}
                style={{ backgroundColor: '#019F3A' }}
                className="px-3 h-[34px] rounded-[7px] bg-[#019F3A] hover:bg-[#018A33] text-white text-[12px] font-bold cursor-pointer disabled:opacity-60 disabled:cursor-not-allowed transition-colors"
              >
                Reintentar vinculación
              </button>
            )}
            <button
              type="button"
              onClick={onEditOwnerData}
              className="text-[12px] font-bold text-red-700 underline cursor-pointer"
            >
              Editar mis datos
            </button>
          </div>
        </div>
      )}

      {/* Contenido principal: correo existente, verificación pendiente o formulario directo + Google */}
      <div className="mt-[clamp(24px,4.5dvh,38px)] flex-1 flex flex-col">
        {existingAccountEmail ? (
          <div
            role="alert"
            data-onboarding-state="existing-email"
            className="w-full rounded-[12px] border border-[#E5E7EB] bg-[#F4F5F7] p-5 text-left space-y-4"
            style={{ backgroundColor: '#F4F5F7' }}
          >
            <div className="space-y-2">
              <div className="flex items-start gap-2.5">
                <AlertCircle className="w-5 h-5 text-[#019F3A] shrink-0 mt-0.5" aria-hidden="true" />
                <h2
                  className="m-0 text-[16px] font-bold leading-[1.3] text-[#545454]"
                  style={{ color: '#545454' }}
                >
                  Este correo ya está registrado.
                </h2>
              </div>
              <p
                className="m-0 text-[13px] font-normal leading-[1.45] text-[#545454]"
                style={{ color: '#545454' }}
              >
                Ya existe una cuenta asociada a este correo electrónico. Iniciá sesión para continuar.
              </p>
              {existingAccountEmail.trim() && (
                <p
                  className="m-0 text-[12px] font-bold text-[#999494] break-all"
                  style={{ color: '#999494' }}
                >
                  {existingAccountEmail}
                </p>
              )}
            </div>

            <div className="flex flex-col gap-2.5 pt-1">
              <button
                type="button"
                data-onboarding-action="go-to-login"
                onClick={() => {
                  if (inlineExistingLoginOnGoToLogin) {
                    onClearExistingAccountEmail?.();
                    setAuthSubMode('existing_login');
                    return;
                  }
                  onGoToLogin?.(existingAccountEmail);
                }}
                style={{ backgroundColor: '#019F3A' }}
                className="w-full h-[clamp(48px,7dvh,54px)] rounded-[7px] bg-[#019F3A] hover:bg-[#018A33] active:scale-[0.99] text-white font-normal text-[clamp(16px,4.5vw,18px)] leading-none flex items-center justify-center transition-[background-color,transform] cursor-pointer"
              >
                Iniciar sesión
              </button>
              <button
                type="button"
                data-onboarding-action="use-another-email"
                onClick={() => (onUseAnotherEmail ? onUseAnotherEmail() : onEditOwnerData())}
                style={{ backgroundColor: '#FFFFFF', color: '#545454' }}
                className="w-full h-[clamp(46px,6.5dvh,50px)] rounded-[7px] bg-white border border-[#C8C8C8] hover:bg-[#F8F9FA] active:scale-[0.99] text-[#545454] font-bold text-[14px] leading-none flex items-center justify-center transition-[background-color,transform] cursor-pointer"
              >
                Usar otro correo electrónico
              </button>
            </div>
          </div>
        ) : pendingVerificationUser ? (
          <EmailVerificationPendingCard
            email={pendingVerificationUser.email || declaredEmail}
            initialEmailSent={verificationEmailMeta.sent}
            initialVerificationError={verificationEmailMeta.error}
            context={copyContext}
            isStaging={environment === 'staging'}
            onCheckVerification={onCheckVerification}
            onVerified={onVerifiedUser}
            onSecondaryAction={onLogoutPendingVerification}
          />
        ) : (
          <>
            <EmailPasswordRegisterSection
              variant="onboardingStep3"
              copyContext={copyContext}
              inlineExistingLoginOnGoToLogin={inlineExistingLoginOnGoToLogin}
              initialSubMode={authSubMode}
              declaredEmail={declaredEmail}
              ownerName={ownerName}
              disabled={isGoogleDisabled}
              registerFn={registerWithEmailFn}
              authDepsOverride={authDepsOverride}
              onSubModeChange={setAuthSubMode}
              onEditOwnerData={onEditOwnerData}
              onBeforeCreateAccount={onBeforeCreateAccount}
              onAuthRequestError={onAuthRequestError}
              onExistingEmailDetected={onExistingEmailDetected}
              onGoToLogin={onGoToLogin}
              onRegisteredPendingVerification={onRegisteredPendingVerification}
              onSignedInExistingUser={onSignedInExistingUser}
              onCancelSection={onCancelEmailSection}
            />

            {authSubMode === 'register' && (
              <>
                {/* Separador horizontal con «o» centrada */}
                <div className="my-[clamp(16px,2.8dvh,22px)] flex items-center w-full">
                  <span className="flex-1 h-[1.5px] bg-[#999494]" />
                  <span className="px-4 text-[14px] font-normal leading-none text-[#999494]">o</span>
                  <span className="flex-1 h-[1.5px] bg-[#999494]" />
                </div>

                {/* Botón de ancho completo para Google sin exigir campos de contraseña */}
                <button
                  type="button"
                  data-onboarding-submit="google"
                  disabled={isGoogleDisabled}
                  onClick={onContinueWithGoogle}
                  style={{ backgroundColor: '#FFFFFF' }}
                  className="w-full h-[clamp(48px,7dvh,54px)] rounded-[7px] bg-white border border-[#C8C8C8] hover:bg-[#F8F9FA] active:scale-[0.99] px-4 flex items-center justify-center gap-3 transition-[background-color,transform] cursor-pointer disabled:opacity-60 disabled:cursor-not-allowed"
                >
                  {isGoogleDisabled ? (
                    <>
                      <Loader2 className="w-[18px] h-[18px] animate-spin text-[#545454] shrink-0" />
                      <span className="text-[15px] font-normal text-[#545454] whitespace-nowrap">
                        Verificando cuenta...
                      </span>
                    </>
                  ) : (
                    <>
                      <GoogleIcon />
                      <span className="text-[15px] text-[#111111] whitespace-nowrap">
                        <span className="font-normal">Continuar con </span>
                        <span className="font-bold">Google</span>
                      </span>
                    </>
                  )}
                </button>
              </>
            )}

            {/* Pie legal discreto reutilizando el mecanismo existente en InviteView */}
            <div className="mt-auto pt-6 pb-2 text-center text-[10px] leading-[1.4] text-[#A0A0A0]">
              <p className="m-0">
                <span>Al continuar, tu cuenta quedará vinculada con </span>
                <span className="font-bold text-[#888888]">{displayComplexName}</span>
                <span> y aceptás nuestros</span>
                <br />
                <button
                  type="button"
                  data-onboarding-legal="terms"
                  onClick={() => setLegalModal('terms')}
                  className="font-bold italic text-[#249F87] cursor-pointer bg-transparent border-0 p-0 inline hover:underline"
                >
                  Términos y Condiciones
                </button>{' '}
                y{' '}
                <button
                  type="button"
                  data-onboarding-legal="privacy"
                  onClick={() => setLegalModal('privacy')}
                  className="font-bold italic text-[#249F87] cursor-pointer bg-transparent border-0 p-0 inline hover:underline"
                >
                  Políticas de Privacidad
                </button>
              </p>
            </div>
          </>
        )}
      </div>

      {/* Modal legal existente reutilizado (sin URLs ni documentos inventados) */}
      {legalModal && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label={legalModal === 'terms' ? 'Términos y Condiciones' : 'Políticas de Privacidad'}
          className="fixed inset-0 z-50 bg-white flex flex-col p-6 overflow-y-auto font-['Source_Sans_3',system-ui,sans-serif]"
          style={{ backgroundColor: '#FFFFFF' }}
        >
          <button
            type="button"
            onClick={() => setLegalModal(null)}
            className="absolute top-[22px] left-[20px] text-[#545454] p-1 cursor-pointer hover:opacity-75 transition-opacity"
            aria-label="Volver"
          >
            <ArrowLeft size={24} strokeWidth={2.2} />
          </button>
          <div className="pt-16 max-w-lg mx-auto w-full text-left">
            <h2 className="text-[20px] font-bold text-[#545454] mb-4">
              {legalModal === 'terms' ? 'Términos y Condiciones' : 'Políticas de Privacidad'}
            </h2>
            <div className="text-[13px] text-[#6B7280] leading-relaxed space-y-3">
              <p>
                {legalModal === 'terms'
                  ? 'La aplicación se está actualizando constantemente...'
                  : 'Seguimos trabajando, la aplicación se está actualizando constantemente...'}
              </p>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
