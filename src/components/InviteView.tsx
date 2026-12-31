import React from 'react';
import { OnboardingHeader } from './onboarding/OnboardingHeader';
import { OnboardingProgressBar } from './onboarding/OnboardingProgressBar';
import { PersonalDataStep } from './onboarding/PersonalDataStep';
import { FinalizeRegistrationStep } from './onboarding/FinalizeRegistrationStep';
import {
  InviteClaimingView,
  InviteEmailMismatchView,
  InviteInvalidView,
  InviteLegacyOwnerAuthView,
  InviteLoadingView,
  InviteOwnerBlockedView,
} from './invite/InviteStatusView';
import {
  useInviteOnboardingController,
  type InviteFirebaseOverride,
  type InviteSuccessMeta,
  type UseInviteOnboardingParams,
} from './invite/useInviteOnboardingController';

export type { InviteFirebaseOverride, InviteSuccessMeta };

interface InviteViewProps extends UseInviteOnboardingParams {
  isDarkMode?: boolean;
  theme?: 'white' | 'black' | 'green';
}

/**
 * Orquestador visual del onboarding de invitaciones (member-*).
 * Reutiliza la misma estructura, encabezado, barra de progreso y componentes de pasos
 * del onboarding de propietarios, delegando estado, validación, identidad y persistencia
 * a sus módulos propios.
 */
export const InviteView: React.FC<InviteViewProps> = ({
  token,
  onSuccess,
  onNavigateHome,
  isStagingOverride,
  firebaseOverride,
  authDepsOverride,
  validateFnOverride,
  claimFnOverride,
  onUpdateProfileOverride,
  theme = 'white',
}) => {
  const c = useInviteOnboardingController({
    token,
    onSuccess,
    onNavigateHome,
    isStagingOverride,
    firebaseOverride,
    authDepsOverride,
    validateFnOverride,
    claimFnOverride,
    onUpdateProfileOverride,
  });

  const isClaimingOrSuccess = Boolean(c.isClaiming || c.claimSuccess || c.pendingSuccessResult);
  const currentStepNumber =
    c.isMemberInviteToken && c.step === 'profile' && !isClaimingOrSuccess ? 1 : 2;
  const totalSteps = c.isMemberInviteToken ? 2 : 1;

  const step1Title = c.displayComplexName
    ? `Te damos la bienvenida al complejo ${c.displayComplexName}`
    : 'Te damos la bienvenida al complejo';

  const step1Subtitle = (
    <>
      Desde hoy formás parte del equipo de trabajo.
      <br />
      ¡Éxitos en tu gestión diaria!
    </>
  );

  const step2Subtitle = (
    <>
      Elegí cómo querés ingresar
      <br />
      para empezar a trabajar en {c.displayComplexName || 'el complejo'}.
    </>
  );

  const showProgressChrome = !c.loadingValidation && !c.isInvalidToken && !isClaimingOrSuccess;
  const isBlackTheme = theme === 'black';
  const isGreenTheme = theme === 'green';
  const isSystemTheme = isBlackTheme || isGreenTheme;
  const outerBgClass = isBlackTheme ? 'bg-black' : isGreenTheme ? 'bg-[#019F38]' : 'bg-white';
  const outerBgColor = isBlackTheme ? '#000000' : isGreenTheme ? '#019F38' : '#FFFFFF';

  return (
    <div
      translate="no"
      data-invite-onboarding="true"
      data-invite-theme={theme}
      className={`notranslate min-h-[100dvh] w-full text-[#545454] flex flex-col font-['Source_Sans_3',system-ui,sans-serif] overflow-x-hidden ${
        isSystemTheme ? `${outerBgClass} sm:py-6 sm:px-4` : 'bg-white'
      }`}
      style={{ backgroundColor: outerBgColor }}
    >
      <div
        className={`w-full max-w-[430px] mx-auto flex-1 flex flex-col px-[9.2%] pb-[calc(env(safe-area-inset-bottom)+24px)] ${
          isSystemTheme ? 'bg-white sm:rounded-3xl sm:shadow-2xl' : ''
        }`}
      >
        <OnboardingHeader
          currentStep={c.isMemberInviteToken ? currentStepNumber : 1}
          totalSteps={totalSteps}
          onBack={c.handleHeaderBack}
          disabled={c.isSigningIn || c.isClaiming}
        />

        {showProgressChrome && c.isMemberInviteToken && (
          <OnboardingProgressBar currentStep={currentStepNumber} totalSteps={2} />
        )}

        <main className="flex-1 flex flex-col w-full">
          {c.loadingValidation ? (
            <InviteLoadingView />
          ) : c.isInvalidToken ? (
            <InviteInvalidView validation={c.validation} onBackHome={c.handleBackHome} />
          ) : isClaimingOrSuccess ? (
            <InviteClaimingView
              complexName={c.displayComplexName}
              isSuccess={Boolean(c.claimSuccess || c.pendingSuccessResult)}
              showRetry={c.accessResolutionTimeout}
              onRetryAccess={c.handleRetryAccess}
            />
          ) : c.isOwnerBlocked ? (
            <InviteOwnerBlockedView
              complexName={c.displayComplexName}
              ownerEmail={c.effectiveUser?.email || ''}
              onSwitchAccount={() => c.handleSwitchAccount({ clearProfile: false })}
              onGoBack={c.handleBackHome}
            />
          ) : c.isEmailMismatch ? (
            <InviteEmailMismatchView
              declaredEmail={c.email}
              authenticatedEmail={c.effectiveUser?.email || ''}
              onSwitchAccount={() => c.handleSwitchAccount({ clearProfile: false })}
              onEditProfile={c.handleEditProfile}
            />
          ) : !c.isMemberInviteToken ? (
            <InviteLegacyOwnerAuthView
              complexName={c.displayComplexName}
              errorMessage={c.claimError}
              isSigningIn={c.isSigningIn}
              onContinueWithGoogle={() => void c.handleGoogleSignIn()}
            />
          ) : c.step === 'profile' ? (
            <PersonalDataStep
              ownerName={c.fullName}
              ownerPhone={c.phone}
              ownerPhoneCountryCode={c.phoneCountryCode}
              ownerEmail={c.email}
              complexContext={c.inviteComplexContext}
              fieldErrors={c.profileErrors}
              isValid={c.isStep1Valid}
              title={step1Title}
              subtitle={step1Subtitle}
              submitLabel="Avanzar"
              onChangeOwnerName={c.handleChangeFullName}
              onChangeOwnerPhone={c.handleChangePhone}
              onChangeOwnerPhoneCountry={c.handleChangePhoneCountry}
              onChangeOwnerEmail={c.handleChangeEmail}
              onNext={c.handleAdvanceStep1}
            />
          ) : (
            <FinalizeRegistrationStep
              complexName={c.displayComplexName}
              declaredEmail={c.email}
              ownerName={c.fullName}
              environment={c.isStagingEnv ? 'staging' : 'production'}
              displayedError={c.claimError}
              isSubmitting={c.isSigningIn || c.isClaiming}
              hasPendingAuthSubmission={c.hasPendingAuthSubmission}
              pendingVerificationUser={c.pendingVerificationUser}
              verificationEmailMeta={c.verificationEmailMeta}
              registerWithEmailFn={c.registerWithEmailFn}
              authDepsOverride={authDepsOverride}
              existingAccountEmail={c.existingAccountEmail}
              title="¡Ya casi estás en el equipo!"
              subtitle={step2Subtitle}
              copyContext="invite"
              inlineExistingLoginOnGoToLogin={true}
              onClearExistingAccountEmail={() => c.setExistingAccountEmail(null)}
              onEditOwnerData={c.handleEditProfile}
              onBeforeCreateAccount={c.handleBeforeCreateAccount}
              onAuthRequestError={(msg) => c.setClaimError(msg ?? null)}
              onExistingEmailDetected={(detectedEmail) => {
                c.setClaimError(null);
                c.setExistingAccountEmail(detectedEmail);
              }}
              onUseAnotherEmail={c.handleEditProfile}
              onRegisteredPendingVerification={c.handleRegisteredPendingVerification}
              onSignedInExistingUser={c.handleSignedInExistingUser}
              onCancelEmailSection={c.handleEditProfile}
              onContinueWithGoogle={() => void c.handleGoogleSignIn()}
              onCheckVerification={c.handleCheckVerification}
              onVerifiedUser={(verifiedUser) => {
                c.handleSignedInExistingUser(verifiedUser);
              }}
              onLogoutPendingVerification={() => c.handleSwitchAccount({ clearProfile: false })}
              onRetryClaim={c.canRetryClaim ? c.handleRetryClaim : undefined}
            />
          )}
        </main>
      </div>
    </div>
  );
};
