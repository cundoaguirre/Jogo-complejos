import React, { useState } from 'react';
import { ArrowLeft, MessageCircle, Mail, AlertTriangle, ShieldAlert, CreditCard, FileDown, Lock, Copy, Check, Building2, Clock, MailCheck, RefreshCw } from 'lucide-react';
import type { User as FirebaseUser } from 'firebase/auth';
import { useFirebase } from './FirebaseContext';
import { APP_BRANDING } from '../lib/appBranding';
import { hasAccountAssociatedComplex } from '../lib/authEntryResolution';
import { prepareOnboardingDraftForEdit } from '../lib/onboardingDraftStorage';
import type { BillingConfig, WeeklyPaymentObligation } from '../lib/weeklyBilling';
import { formatDDMM, formatCurrencyARS, downloadWeeklyBillingPdf, getPaymentWhatsAppUrl } from '../lib/weeklyBilling';
import { resolveWhatsappDigits } from '../shared/phone';
import { EmailVerificationPendingCard } from './auth/EmailVerificationPendingCard';

const GoogleIcon: React.FC = () => (
  <svg className="w-4 h-4 shrink-0" viewBox="0 0 24 24">
    <path
      fill="#4285F4"
      d="M22.56 12.25c0-.78-.07-1.53-.2-2.25H12v4.26h5.92c-.26 1.37-1.04 2.53-2.21 3.31v2.77h3.57c2.08-1.92 3.28-4.74 3.28-8.09z"
    />
    <path
      fill="#34A853"
      d="M12 23c2.97 0 5.46-.98 7.28-2.66l-3.57-2.77c-.98.66-2.23 1.06-3.71 1.06-2.86 0-5.29-1.93-6.16-4.53H2.18v2.84C3.99 20.53 7.7 23 12 23z"
    />
    <path
      fill="#FBBC05"
      d="M5.84 14.09c-.22-.66-.35-1.36-.35-2.09s.13-1.43.35-2.09V7.06H2.18C1.43 8.55 1 10.22 1 12s.43 3.45 1.18 4.94l2.85-2.22.81-.63z"
    />
    <path
      fill="#EA4335"
      d="M12 5.38c1.62 0 3.06.56 4.21 1.64l3.15-3.15C17.45 2.09 14.97 1 12 1 7.7 1 3.99 3.47 2.18 7.06l3.66 2.84c.87-2.6 3.3-4.52 6.16-4.52z"
    />
  </svg>
);

interface AccessDeniedFirebaseOverride {
  user?: FirebaseUser | null;
  logout?: (options?: { preserveOnboardingDraft?: boolean } | unknown) => Promise<void>;
  signInWithGoogle?: (source?: 'landing' | 'onboarding' | 'access_denied' | 'invite') => Promise<FirebaseUser | null>;
  refreshCurrentUser?: () => Promise<FirebaseUser | null>;
  billingConfig?: BillingConfig;
  environmentAccessDeniedReason?: 'not_registered' | 'revoked' | 'email_unverified' | 'email_mismatch' | null;
  expiredTrialComplex?: any;
  collaboratorData?: any;
}

interface AccessDeniedViewProps {
  isDarkMode?: boolean;
  isBlockedByDebt?: boolean;
  blockingObligation?: WeeklyPaymentObligation | null;
  overdueObligations?: WeeklyPaymentObligation[];
  totalOverdueDebt?: number;
  unpaidObligations?: WeeklyPaymentObligation[];
  totalDebt?: number;
  billingConfig?: BillingConfig;
  complexName?: string;
  onOpenPayModal?: () => void;
  onStartOnboarding?: () => void;
  onExitToLanding?: () => void;
  hasPendingOnboardingDraft?: boolean;
  onReturnToOnboarding?: () => void;
  onContinuePendingOnboarding?: () => void;
  onPrepareSwitchAccountOnboarding?: () => void;
  pendingInviteToken?: string | null;
  preferPendingInvite?: boolean;
  onReturnToInvite?: () => void;
  onCancelPendingInvite?: () => void;
  isStagingOverride?: boolean;
  firebaseOverride?: AccessDeniedFirebaseOverride;
  theme?: 'white' | 'black' | 'green';
}

export const AccessDeniedView: React.FC<AccessDeniedViewProps> = ({
  isBlockedByDebt = false,
  blockingObligation,
  overdueObligations = [],
  totalOverdueDebt,
  unpaidObligations = [],
  totalDebt,
  billingConfig: propBillingConfig,
  complexName = 'Mi Complejo',
  onOpenPayModal,
  onStartOnboarding,
  onExitToLanding,
  hasPendingOnboardingDraft = false,
  onReturnToOnboarding,
  onContinuePendingOnboarding,
  onPrepareSwitchAccountOnboarding,
  pendingInviteToken = null,
  preferPendingInvite = false,
  onReturnToInvite,
  onCancelPendingInvite,
  isStagingOverride,
  firebaseOverride,
  theme = 'white',
}) => {
  const isBlackTheme = theme === 'black';
  const isGreenTheme = theme === 'green';
  const isSystemTheme = isBlackTheme || isGreenTheme;
  const outerBgClass = isBlackTheme ? 'bg-black' : isGreenTheme ? 'bg-[#019F38]' : 'bg-white';
  const outerBgColor = isBlackTheme ? '#000000' : isGreenTheme ? '#019F38' : undefined;
  const firebaseCtx = useFirebase();
  const user = firebaseOverride && 'user' in firebaseOverride ? (firebaseOverride.user ?? null) : firebaseCtx.user;
  const logout = firebaseOverride?.logout ?? firebaseCtx.logout;
  const signInWithGoogle = firebaseOverride?.signInWithGoogle ?? firebaseCtx.signInWithGoogle;
  const refreshCurrentUser = firebaseOverride?.refreshCurrentUser ?? firebaseCtx.refreshCurrentUser;
  const contextBillingConfig = firebaseOverride?.billingConfig ?? firebaseCtx.billingConfig;
  const environmentAccessDeniedReason =
    firebaseOverride && 'environmentAccessDeniedReason' in firebaseOverride
      ? (firebaseOverride.environmentAccessDeniedReason ?? null)
      : firebaseCtx.environmentAccessDeniedReason;
  const expiredTrialComplex =
    firebaseOverride && 'expiredTrialComplex' in firebaseOverride
      ? (firebaseOverride.expiredTrialComplex ?? null)
      : firebaseCtx.expiredTrialComplex;
  const collaboratorData =
    firebaseOverride && 'collaboratorData' in firebaseOverride
      ? (firebaseOverride.collaboratorData ?? null)
      : firebaseCtx.collaboratorData;

  const isStagingEnv = isStagingOverride ?? APP_BRANDING.isStaging;
  const [uidCopied, setUidCopied] = useState(false);
  const [checkingAccess, setCheckingAccess] = useState(false);

  const hasPendingInvite = Boolean(
    typeof pendingInviteToken === 'string' &&
      pendingInviteToken.trim().length > 0 &&
      (!hasPendingOnboardingDraft || preferPendingInvite)
  );
  const effectivePendingOnboardingDraft = Boolean(
    hasPendingOnboardingDraft && !hasPendingInvite
  );

  const handleReturnToEditOnboarding = async () => {
    prepareOnboardingDraftForEdit(1);
    await logout({ preserveOnboardingDraft: true });
    if (onReturnToOnboarding) {
      onReturnToOnboarding();
    } else {
      onExitToLanding?.();
    }
  };

  const handleSwitchGoogleAccount = async () => {
    try {
      if (effectivePendingOnboardingDraft) {
        await logout({ preserveOnboardingDraft: true });
        onPrepareSwitchAccountOnboarding?.();
        await signInWithGoogle('onboarding');
        return;
      }
      if (hasPendingInvite) {
        await logout();
        await signInWithGoogle('invite');
        return;
      }
      await logout();
      await signInWithGoogle('access_denied');
    } catch (err) {
      console.error('Error switching Google account:', err);
    }
  };

  if (isStagingEnv) {
    const isUnverifiedEmail = environmentAccessDeniedReason === 'email_unverified';
    const isPendingOnboardingVerification =
      isUnverifiedEmail && effectivePendingOnboardingDraft;
    const isPendingInviteVerification = isUnverifiedEmail && hasPendingInvite;
    const isPendingOnboardingAllowlist =
      environmentAccessDeniedReason === 'not_registered' && effectivePendingOnboardingDraft;
    const isPendingInviteAllowlist =
      environmentAccessDeniedReason === 'not_registered' && hasPendingInvite;
    const isPendingFlowAllowlist = isPendingOnboardingAllowlist || isPendingInviteAllowlist;

    const reasonTitle =
      environmentAccessDeniedReason === 'revoked'
        ? 'Tu acceso fue revocado'
        : environmentAccessDeniedReason === 'email_mismatch'
          ? 'Correo no coincidente'
          : isPendingOnboardingVerification
            ? 'Confirmá tu correo para continuar tu alta'
            : isPendingInviteVerification
              ? 'Confirmá tu correo para unirte al equipo'
              : isUnverifiedEmail
                ? 'Verificá tu correo electrónico'
                : isPendingOnboardingAllowlist || isPendingInviteAllowlist
                  ? 'Falta habilitar tu UID en Jogo Test'
                  : 'Cuenta no habilitada en Jogo Test';

    const reasonDescription =
      environmentAccessDeniedReason === 'revoked'
        ? 'Esta cuenta tenía acceso a Staging, pero fue deshabilitada por un administrador de Jogo Test.'
        : environmentAccessDeniedReason === 'email_mismatch'
          ? 'El correo autenticado no coincide con la habilitación registrada en Staging.'
          : isPendingOnboardingVerification
            ? 'Tu cuenta fue creada y los datos de tu complejo siguen guardados. Confirmá tu correo electrónico para habilitar el siguiente paso en Jogo Test.'
            : isPendingInviteVerification
              ? 'Tu cuenta fue creada y tu invitación al equipo sigue guardada. Confirmá tu correo electrónico para continuar tu incorporación en Jogo Test.'
              : isUnverifiedEmail
                ? 'Para continuar en Staging necesitás confirmar tu dirección de correo electrónico.'
                : isPendingOnboardingAllowlist
                  ? 'Tu correo ya está verificado y el borrador de tu complejo está guardado. Un administrador debe habilitar este UID en staging_testers para completar el alta.'
                  : isPendingInviteAllowlist
                    ? 'Tu correo ya está verificado y tu invitación al equipo está guardada. Un administrador debe habilitar este UID en staging_testers para completar tu incorporación.'
                    : 'Solo las cuentas previamente autorizadas pueden operar en el entorno Jogo Test.';

    const handleCopyUid = () => {
      if (!user?.uid) return;
      try {
        navigator.clipboard?.writeText(user.uid);
        setUidCopied(true);
        setTimeout(() => setUidCopied(false), 2000);
      } catch {}
    };

    const handleCheckStagingAccess = async () => {
      if (checkingAccess) return;
      setCheckingAccess(true);
      try {
        await refreshCurrentUser();
      } finally {
        setCheckingAccess(false);
      }
    };

    return (
      <div
        data-access-denied-theme={theme}
        className={`min-h-screen w-full flex flex-col justify-between selection:bg-[#129D44] selection:text-white ${
          isSystemTheme ? `${outerBgClass} text-white` : 'bg-white text-gray-900'
        }`}
        style={isSystemTheme ? { backgroundColor: outerBgColor } : undefined}
      >
        <header className="w-full max-w-xl mx-auto px-6 pt-6 sm:pt-8 flex items-center justify-between">
          <button
            type="button"
            onClick={() => {
              if (effectivePendingOnboardingDraft && onReturnToOnboarding) {
                void handleReturnToEditOnboarding();
                return;
              }
              if (hasPendingInvite && onCancelPendingInvite) {
                onCancelPendingInvite();
                void logout();
                return;
              }
              onExitToLanding?.();
              void logout();
            }}
            aria-label={effectivePendingOnboardingDraft && onReturnToOnboarding ? 'Volver al registro' : 'Cerrar sesión'}
            className={`p-2 -ml-2 rounded-full transition-colors cursor-pointer ${
              isSystemTheme
                ? 'text-white/85 hover:text-white hover:bg-white/15'
                : 'text-gray-700 hover:text-gray-900 hover:bg-gray-100'
            }`}
          >
            <ArrowLeft className="w-6 h-6" />
          </button>

          <div className="bg-white border border-gray-200 rounded-2xl p-1.5 shadow-xs flex items-center justify-center">
            <img
              src={APP_BRANDING.headerIconSrc}
              onError={(e) => {
                const target = e.currentTarget;
                const fallback = APP_BRANDING.headerIconFallbacks[0];
                if (fallback && !target.src.includes(fallback)) {
                  target.src = fallback;
                }
              }}
              alt="Jogo"
              className="w-8 h-8 rounded-lg object-contain"
            />
          </div>
        </header>

        <main
          className={`w-full max-w-md mx-auto flex-1 flex flex-col items-center justify-center text-center ${
            isSystemTheme ? 'px-4 py-6' : 'px-6 py-8'
          }`}
        >
          <div
            className={`w-full flex flex-col items-center justify-center text-center ${
              isSystemTheme
                ? 'bg-white text-gray-900 rounded-3xl p-6 sm:p-8 shadow-2xl border border-white/10'
                : ''
            }`}
          >
          <div
            className={`w-20 h-20 rounded-full flex items-center justify-center mb-5 ${
              isPendingOnboardingVerification || isPendingInviteVerification
                ? 'bg-emerald-500/10 text-[#129D44]'
                : 'bg-[#DE5B5B]/10 text-[#DE5B5B]'
            }`}
          >
            {isPendingOnboardingVerification || isPendingInviteVerification ? (
              <MailCheck className="w-9 h-9 stroke-[2.2]" />
            ) : (
              <Lock className="w-9 h-9 stroke-[2.2]" />
            )}
          </div>

          <h1 className="text-2xl sm:text-3xl font-extrabold text-gray-900 tracking-tight mb-2">
            {reasonTitle}
          </h1>
          <p className="text-sm text-gray-600 leading-relaxed mb-6">
            {reasonDescription}
          </p>

          {isUnverifiedEmail && user?.email ? (
            <div className="w-full space-y-3 mb-4">
              {hasPendingInvite ? (
                <EmailVerificationPendingCard
                  email={user.email}
                  context="invite"
                  isStaging={true}
                  onCheckVerification={refreshCurrentUser}
                  onVerified={onReturnToInvite}
                  secondaryActionLabel="Usar otra cuenta en la invitación"
                  onSecondaryAction={async () => {
                    await logout();
                    onReturnToInvite?.();
                  }}
                />
              ) : (
                <EmailVerificationPendingCard
                  email={user.email}
                  context={hasPendingOnboardingDraft ? 'onboarding' : 'access_denied'}
                  isStaging={true}
                  onCheckVerification={refreshCurrentUser}
                  onVerified={hasPendingOnboardingDraft ? onContinuePendingOnboarding : undefined}
                  secondaryActionLabel={
                    hasPendingOnboardingDraft && onReturnToOnboarding
                      ? 'Volver a editar mis datos'
                      : 'Cerrar sesión'
                  }
                  onSecondaryAction={() =>
                    hasPendingOnboardingDraft && onReturnToOnboarding
                      ? handleReturnToEditOnboarding()
                      : Promise.resolve().then(() => {
                          onExitToLanding?.();
                          return logout();
                        })
                  }
                />
              )}
              {effectivePendingOnboardingDraft && onExitToLanding && (
                <button
                  type="button"
                  onClick={() => {
                    onExitToLanding();
                    void logout();
                  }}
                  className="w-full py-2.5 px-4 rounded-full text-xs font-semibold text-gray-500 hover:text-gray-800 transition-colors cursor-pointer"
                >
                  Cancelar alta y volver al inicio
                </button>
              )}
              {hasPendingInvite && onCancelPendingInvite && (
                <button
                  type="button"
                  onClick={() => {
                    onCancelPendingInvite();
                    void logout();
                  }}
                  className="w-full py-2.5 px-4 rounded-full text-xs font-semibold text-gray-500 hover:text-gray-800 transition-colors cursor-pointer"
                >
                  Cancelar invitación y volver al inicio
                </button>
              )}
              <button
                type="button"
                onClick={() => void handleSwitchGoogleAccount()}
                className="w-full py-3 px-6 rounded-full bg-white hover:bg-gray-50 text-gray-700 font-semibold text-xs border border-gray-200 flex items-center justify-center gap-2.5 transition-colors cursor-pointer"
              >
                <GoogleIcon />
                <span>Probar con otra cuenta Google</span>
              </button>
            </div>
          ) : (
            <>
              <div className="w-full space-y-3 mb-6 text-left bg-gray-50/80 p-4 rounded-2xl border border-gray-100">
                {user?.email && (
                  <div>
                    <div className="text-[11px] font-bold uppercase tracking-wider text-gray-400">
                      Cuenta actual
                    </div>
                    <div className="text-xs font-semibold text-gray-800 break-all mt-0.5">
                      {user.email}
                    </div>
                  </div>
                )}
                {user?.uid && (
                  <div className="pt-2 border-t border-gray-200/70">
                    <div className="text-[11px] font-bold uppercase tracking-wider text-gray-400">
                      UID para habilitación en Staging
                    </div>
                    <div className="mt-1 flex items-center justify-between gap-2 bg-white border border-gray-200 rounded-xl px-2.5 py-1.5">
                      <code className="text-[11px] font-mono text-gray-700 truncate">
                        {user.uid}
                      </code>
                      <button
                        type="button"
                        onClick={handleCopyUid}
                        className="shrink-0 inline-flex items-center gap-1 text-[11px] font-semibold text-[#129D44] hover:underline cursor-pointer"
                      >
                        {uidCopied ? <Check size={13} /> : <Copy size={13} />}
                        <span>{uidCopied ? 'Copiado' : 'Copiar'}</span>
                      </button>
                    </div>
                  </div>
                )}
                {isPendingOnboardingAllowlist && (
                  <div className="pt-2 border-t border-gray-200/70 text-[11px] text-emerald-800 bg-emerald-50/80 border border-emerald-200/80 rounded-xl p-2.5 leading-relaxed">
                    Correo verificado y borrador guardado. Apenas un administrador habilite este UID en <code className="font-mono">staging_testers</code>, el registro continuará automáticamente.
                  </div>
                )}
                {isPendingInviteAllowlist && (
                  <div className="pt-2 border-t border-gray-200/70 text-[11px] text-emerald-800 bg-emerald-50/80 border border-emerald-200/80 rounded-xl p-2.5 leading-relaxed">
                    Correo verificado e invitación guardada. Apenas un administrador habilite este UID en <code className="font-mono">staging_testers</code>, tu incorporación al equipo continuará automáticamente.
                  </div>
                )}
                <p className="text-[11px] text-gray-500 leading-relaxed pt-1">
                  El acceso a Jogo Test se gestiona de forma independiente de Producción y no realiza consultas ni lecturas sin autorización previa.
                </p>
              </div>

              <div className="w-full space-y-2.5">
                {isPendingFlowAllowlist && (
                  <button
                    type="button"
                    disabled={checkingAccess}
                    onClick={() => void handleCheckStagingAccess()}
                    className="w-full py-3.5 px-6 rounded-full bg-[#129D44] hover:bg-[#0f853a] text-white font-bold text-sm flex items-center justify-center gap-2 shadow-md shadow-[#129D44]/25 transition-all cursor-pointer disabled:opacity-60"
                  >
                    <RefreshCw size={16} className={checkingAccess ? 'animate-spin' : ''} />
                    <span>{checkingAccess ? 'Verificando habilitación...' : 'Ya habilitaron mi UID · Reintentar'}</span>
                  </button>
                )}

                <button
                  type="button"
                  onClick={() => void handleSwitchGoogleAccount()}
                  className={
                    isPendingFlowAllowlist
                      ? 'w-full py-3 px-6 rounded-full bg-white hover:bg-gray-50 text-gray-700 font-semibold text-xs border border-gray-200 flex items-center justify-center gap-2.5 transition-colors cursor-pointer'
                      : 'w-full py-3.5 px-6 rounded-full bg-[#129D44] hover:bg-[#0f853a] text-white font-bold text-sm flex items-center justify-center gap-3 shadow-md shadow-[#129D44]/25 transition-all cursor-pointer active:scale-[0.99]'
                  }
                >
                  <div className="w-6 h-6 rounded-full bg-white flex items-center justify-center shrink-0 shadow-xs">
                    <GoogleIcon />
                  </div>
                  <span>Probar con otra cuenta Google</span>
                </button>

                {effectivePendingOnboardingDraft && onReturnToOnboarding && (
                  <button
                    type="button"
                    onClick={() => void handleReturnToEditOnboarding()}
                    className="w-full py-3 px-6 rounded-full bg-white hover:bg-gray-50 text-gray-700 font-semibold text-xs border border-gray-200 transition-colors cursor-pointer"
                  >
                    Volver a editar mis datos
                  </button>
                )}

                {hasPendingInvite && onReturnToInvite && (
                  <button
                    type="button"
                    onClick={async () => {
                      await logout();
                      onReturnToInvite();
                    }}
                    className="w-full py-3 px-6 rounded-full bg-white hover:bg-gray-50 text-gray-700 font-semibold text-xs border border-gray-200 transition-colors cursor-pointer"
                  >
                    Usar otra cuenta en la invitación
                  </button>
                )}

                <button
                  type="button"
                  onClick={() => {
                    if (hasPendingInvite && onCancelPendingInvite) {
                      onCancelPendingInvite();
                    } else {
                      onExitToLanding?.();
                    }
                    void logout();
                  }}
                  className="w-full py-3 px-6 rounded-full bg-white hover:bg-gray-50 text-gray-700 font-semibold text-xs border border-gray-200 transition-colors cursor-pointer"
                >
                  {effectivePendingOnboardingDraft
                    ? 'Cancelar alta y salir'
                    : hasPendingInvite
                      ? 'Cancelar invitación y salir'
                      : 'Cerrar sesión'}
                </button>
              </div>
            </>
          )}
          </div>
        </main>

        <footer className="w-full text-center py-5 text-[11px] text-gray-400">
          {APP_BRANDING.appName} — Entorno de pruebas aislado
        </footer>
      </div>
    );
  }

  const billingConfig = propBillingConfig || contextBillingConfig;
  const effectiveBillingConfig = billingConfig;

  // Correo dinámico leído desde la Información Oficial de Jogo en el ERP (settings/billing_config)
  const officialEmail = billingConfig?.email?.trim() || 'soporte@jogo.app';
  const emailSubject = encodeURIComponent('Consulta de acceso a complejo Jogo SaaS');
  const emailBody = encodeURIComponent(`Hola equipo Jogo,\n\nMi cuenta de Google es ${user?.email || ''}.\nQuisiera consultar sobre la habilitación del acceso a mi complejo deportivo.\n\nSaludos.`);
  const mailtoUrl = `mailto:${officialEmail}?subject=${emailSubject}&body=${emailBody}`;

  // Recopilar obligaciones relevantes para la pausa
  const relevantObligations = overdueObligations.length > 0
    ? overdueObligations
    : (unpaidObligations.length > 0
      ? unpaidObligations
      : (blockingObligation ? [blockingObligation] : []));

  const totalOutstanding = totalOverdueDebt !== undefined && totalOverdueDebt > 0
    ? totalOverdueDebt
    : (totalDebt !== undefined && totalDebt > 0
      ? totalDebt
      : relevantObligations.reduce((sum, o) => sum + (o?.remainingBalance || 0), 0));

  const isAccountPaused = Boolean(
    isBlockedByDebt ||
    (blockingObligation && blockingObligation.remainingBalance > 0) ||
    totalOutstanding > 0 ||
    relevantObligations.some(o => o.remainingBalance > 0)
  );

  const subObligations = relevantObligations.filter(
    o => o.track === 'subscription' || o.id.startsWith('sub_') || o.id.startsWith('plan_')
  );
  const commObligations = relevantObligations.filter(o => !subObligations.includes(o));
  const subSubtotal = subObligations.reduce((sum, o) => sum + (o?.remainingBalance || 0), 0);
  const commSubtotal = commObligations.reduce((sum, o) => sum + (o?.remainingBalance || 0), 0);
  const firstCommissionTarget = commObligations[0] || null;

  const amountFormatted = formatCurrencyARS(totalOutstanding);

  const rawNumber = resolveWhatsappDigits(effectiveBillingConfig?.whatsappNumber) ?? '';
  const waContactUrl = rawNumber
    ? `https://wa.me/${rawNumber}?text=${encodeURIComponent('Hola, quiero empezar a usar Jogo en mi complejo.')}`
    : `https://wa.me/?text=${encodeURIComponent('Hola, quiero empezar a usar Jogo en mi complejo.')}`;

  const waPaymentUrl = (effectiveBillingConfig && (blockingObligation || relevantObligations.length > 0))
    ? getPaymentWhatsAppUrl(effectiveBillingConfig, blockingObligation || relevantObligations[0] || null, complexName, relevantObligations, totalOutstanding)
    : `https://wa.me/?text=${encodeURIComponent('Hola, ya realicé el pago de Jogo.')}`;

  const handleDownloadPdf = (obl?: WeeklyPaymentObligation) => {
    const target = obl || firstCommissionTarget;
    if (target) {
      downloadWeeklyBillingPdf(target, complexName);
    }
  };

  // CASO CUENTA EN PAUSA (Plan Jogo vencido / regularización)
  if (isAccountPaused) {
    return (
      <div className="min-h-screen w-full bg-slate-50 dark:bg-slate-950 text-slate-900 dark:text-slate-100 flex flex-col justify-between selection:bg-[#129D44] selection:text-white transition-colors duration-200">
        <header className="w-full max-w-5xl mx-auto px-4 sm:px-6 py-6 flex items-center justify-between">
          <div className="flex items-center gap-3">
            <div className="w-10 h-10 rounded-2xl bg-gradient-to-tr from-emerald-600 to-[#129D44] flex items-center justify-center shadow-lg shadow-emerald-500/25">
              <span className="text-white font-black text-xl tracking-tighter">J</span>
            </div>
            <div>
              <span className="font-extrabold text-xl tracking-tight text-slate-900 dark:text-white">JOGO</span>
              <span className="ml-1.5 text-[10px] uppercase font-bold tracking-widest px-1.5 py-0.5 rounded bg-emerald-100 dark:bg-emerald-950/60 text-emerald-700 dark:text-emerald-400">SaaS</span>
            </div>
          </div>

          <button
            type="button"
            onClick={logout}
            className="inline-flex items-center gap-2 px-3 py-1.5 rounded-xl text-xs font-semibold text-slate-500 hover:text-slate-800 dark:text-slate-400 dark:hover:text-slate-100 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 shadow-xs transition-colors cursor-pointer"
          >
            <ArrowLeft size={14} />
            <span>Volver</span>
          </button>
        </header>

        <main className="w-full max-w-2xl mx-auto px-4 py-8 flex-1 flex flex-col items-center justify-center">
          <div className="w-full bg-white dark:bg-slate-900 rounded-3xl border border-slate-200/80 dark:border-slate-800 shadow-xl shadow-slate-200/50 dark:shadow-black/40 p-6 sm:p-8 text-center space-y-6">
            <div className="w-16 h-16 rounded-3xl bg-red-500/10 border border-red-500/20 text-red-600 dark:text-red-400 flex items-center justify-center mx-auto shadow-inner">
              <ShieldAlert size={32} />
            </div>

            <div className="space-y-2">
              <div className="inline-flex items-center gap-1.5 px-3 py-0.5 rounded-full bg-red-100 dark:bg-red-950/60 text-red-700 dark:text-red-400 text-[11px] font-semibold border border-red-200/80 dark:border-red-800/60">
                <Lock size={11} />
                <span>Cuenta en pausa</span>
              </div>
              <h1 className="text-2xl sm:text-3xl font-extrabold tracking-tight text-slate-900 dark:text-white">
                Tu cuenta está en pausa
              </h1>
              <p className="text-xs sm:text-sm text-slate-600 dark:text-slate-300">
                Regularizá tu saldo para reactivar tu complejo al instante.
              </p>
              {totalOutstanding > 0 && (
                <div className="text-3xl sm:text-4xl font-black text-red-600 dark:text-red-400 tracking-tight font-mono pt-1">
                  {amountFormatted}
                </div>
              )}
              {(subSubtotal > 0 && commSubtotal > 0) && (
                <p className="text-xs font-semibold text-slate-500 dark:text-slate-400">
                  Plan Jogo ({formatCurrencyARS(subSubtotal)}) + Turnos de Jogo ({formatCurrencyARS(commSubtotal)})
                </p>
              )}
            </div>

            <div className="p-4 rounded-2xl bg-slate-50 dark:bg-slate-850 border border-slate-200/80 dark:border-slate-800 text-xs text-left space-y-3">
              {relevantObligations.length > 0 && (
                <div className="space-y-2">
                  <span className="text-[11px] font-bold uppercase tracking-wider text-slate-400 block">
                    Detalle a regularizar:
                  </span>
                  <div className="divide-y divide-slate-200/60 dark:divide-slate-800 rounded-xl overflow-hidden border border-slate-200/60 dark:border-slate-800 bg-white dark:bg-slate-900">
                    {relevantObligations.map((obl, oblIdx) => {
                      const start = formatDDMM(obl.startDateStr);
                      const end = formatDDMM(obl.endDateStr);
                      const due = formatDDMM(obl.dueDateStr);
                      const isSub = obl.track === 'subscription' || obl.id.startsWith('sub_') || obl.id.startsWith('plan_');
                      const isPartial = obl.amountPaid > 0 && obl.remainingBalance > 0;
                      return (
                        <div key={`${obl.id || 'obl'}-${oblIdx}`} className="p-3 flex items-center justify-between gap-3 text-xs">
                          <div className="min-w-0 flex-1">
                            <div className="font-bold text-slate-900 dark:text-white flex items-center gap-2 flex-wrap">
                              <span>{isSub ? `Plan Jogo · ${start}–${end}` : `Turnos de Jogo · ${start}–${end}`}</span>
                              {isPartial && (
                                <span className="px-1.5 py-0.2 rounded text-[10px] font-semibold bg-amber-100 dark:bg-amber-950/60 text-amber-700 dark:text-amber-400">
                                  Pago parcial
                                </span>
                              )}
                            </div>
                            <div className="text-[11px] text-slate-500 dark:text-slate-400 mt-0.5">
                              Vencimiento: {due} · Importe: {formatCurrencyARS(obl.originalAmountDue)}
                              {obl.amountPaid > 0 && ` · Abonado: ${formatCurrencyARS(obl.amountPaid)}`}
                            </div>
                          </div>
                          <div className="text-right shrink-0">
                            <span className="font-mono font-bold text-red-600 dark:text-red-400 block">
                              {formatCurrencyARS(obl.remainingBalance)}
                            </span>
                            {!isSub && (
                              <button
                                type="button"
                                onClick={() => handleDownloadPdf(obl)}
                                className="text-[10px] text-[#129D44] hover:underline inline-flex items-center gap-1 cursor-pointer mt-0.5"
                                title="Descargar reporte de esta semana"
                              >
                                <FileDown size={11} />
                                <span>Reporte</span>
                              </button>
                            )}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </div>
              )}

              <p className="text-[11px] text-slate-500 dark:text-slate-400 pt-1 border-t border-slate-200/60 dark:border-slate-800">
                Una vez registrado el pago, tu acceso se reactivará automáticamente en tiempo real.
              </p>
            </div>

            <div className="space-y-3 pt-2">
              {onOpenPayModal && (
                <button
                  type="button"
                  onClick={onOpenPayModal}
                  className="w-full py-3.5 px-4 bg-[#129D44] hover:bg-[#0f853a] text-white font-bold rounded-2xl text-sm flex items-center justify-center gap-2 transition-all cursor-pointer shadow-lg shadow-[#129D44]/20 active:scale-[0.99]"
                >
                  <CreditCard size={18} />
                  <span>{totalOutstanding > 0 ? `Pagar (${amountFormatted})` : 'Pagar'}</span>
                </button>
              )}

              {firstCommissionTarget && (
                <button
                  type="button"
                  onClick={() => handleDownloadPdf(firstCommissionTarget)}
                  className="w-full py-3 px-4 bg-white dark:bg-slate-800 hover:bg-slate-50 dark:hover:bg-slate-750 text-slate-700 dark:text-slate-200 font-semibold rounded-2xl text-xs sm:text-sm border border-slate-200 dark:border-slate-700 flex items-center justify-center gap-2 transition-all cursor-pointer"
                >
                  <FileDown size={16} />
                  <span>Descargar reporte semanal</span>
                </button>
              )}

              <div className="pt-2">
                <a
                  href={waPaymentUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center gap-1.5 text-xs font-bold text-[#129D44] hover:underline underline-offset-4 cursor-pointer transition-colors"
                >
                  <MessageCircle size={15} />
                  <span>¿Ya transferiste? Avisanos por WhatsApp.</span>
                </a>
              </div>
            </div>
          </div>
        </main>

        <footer className="w-full text-center py-5 text-[11px] text-slate-400 dark:text-slate-600">
          Jogo SaaS © {new Date().getFullYear()} — Plataforma de Gestión de Canchas Deportivas
        </footer>
      </div>
    );
  }

  // CASO PRUEBA GRATUITA DE 7 DÍAS FINALIZADA (Producción)
  if (expiredTrialComplex) {
    const trialWaUrl = rawNumber
      ? `https://wa.me/${rawNumber}?text=${encodeURIComponent(`Hola equipo Jogo, finalizó la prueba gratuita de 7 días de "${expiredTrialComplex.complexName}" y quiero activar mi plan.`)}`
      : `https://wa.me/?text=${encodeURIComponent(`Hola equipo Jogo, finalizó la prueba gratuita de 7 días de "${expiredTrialComplex.complexName}" y quiero activar mi plan.`)}`;

    return (
      <div
        data-access-denied-theme={theme}
        className={`min-h-screen w-full flex flex-col justify-between selection:bg-[#129D44] selection:text-white ${
          isSystemTheme ? `${outerBgClass} text-white` : 'bg-white text-gray-900'
        }`}
        style={isSystemTheme ? { backgroundColor: outerBgColor } : undefined}
      >
        <header className="w-full max-w-xl mx-auto px-6 pt-6 sm:pt-8 flex items-center justify-start">
          <button
            type="button"
            onClick={logout}
            aria-label="Volver al inicio"
            className={`p-2 -ml-2 rounded-full transition-colors cursor-pointer ${
              isSystemTheme
                ? 'text-white/85 hover:text-white hover:bg-white/15'
                : 'text-gray-700 hover:text-gray-900 hover:bg-gray-100'
            }`}
          >
            <ArrowLeft className="w-6 h-6" />
          </button>
        </header>

        <main
          className={`w-full max-w-md mx-auto flex-1 flex flex-col items-center justify-center text-center ${
            isSystemTheme ? 'px-4 py-6' : 'px-6 py-6 sm:py-10'
          }`}
        >
          <div
            className={`w-full flex flex-col items-center justify-center text-center ${
              isSystemTheme
                ? 'bg-white text-gray-900 rounded-3xl p-6 sm:p-8 shadow-2xl border border-white/10'
                : ''
            }`}
          >
          <div className="w-20 h-20 rounded-full bg-amber-500/10 flex items-center justify-center text-amber-600 mb-6">
            <Clock className="w-10 h-10 stroke-[2.2]" />
          </div>

          <h1 className="text-2xl sm:text-3xl font-extrabold text-gray-900 tracking-tight mb-3">
            Tu prueba gratuita de 7 días finalizó
          </h1>

          <p className="text-sm text-gray-600 leading-relaxed mb-6">
            Los datos, canchas y reservas de{' '}
            <span className="font-bold text-gray-900">{expiredTrialComplex.complexName}</span>{' '}
            están guardados de forma segura. Activá tu plan para seguir gestionando tu complejo sin interrupciones.
          </p>

          <div className="w-full space-y-3 mb-4">
            <a
              href={trialWaUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="w-full py-3.5 px-6 rounded-full bg-[#129D44] hover:bg-[#0f853a] text-white font-bold text-sm sm:text-base flex items-center justify-center gap-2.5 shadow-md shadow-[#129D44]/25 transition-all cursor-pointer"
            >
              <MessageCircle className="w-5 h-5" />
              <span>Activar mi complejo por WhatsApp</span>
            </a>

            <button
              type="button"
              onClick={async () => {
                try {
                  await logout();
                  await signInWithGoogle();
                } catch (err) {
                  console.error('Error switching account:', err);
                }
              }}
              className="w-full py-3 px-6 rounded-full bg-white hover:bg-gray-50 text-gray-700 font-semibold text-xs border border-gray-200 flex items-center justify-center gap-2.5 transition-colors cursor-pointer"
            >
              <GoogleIcon />
              <span>Ingresar con otra cuenta Google</span>
            </button>
          </div>

          {user?.email && (
            <p className="mt-2 text-xs text-gray-400">
              Ingresaste como <span className="font-medium text-gray-600">{user.email}</span>
            </p>
          )}
          </div>
        </main>

        <footer
          className={`w-full max-w-md mx-auto px-6 py-6 flex flex-col sm:flex-row items-center justify-center gap-3 sm:gap-6 text-xs border-t ${
            isGreenTheme
              ? 'text-white/90 border-white/20'
              : 'text-gray-500 border-gray-100'
          }`}
        >
          <a
            href={trialWaUrl}
            target="_blank"
            rel="noopener noreferrer"
            className={`inline-flex items-center gap-1.5 font-medium transition-colors cursor-pointer ${
              isGreenTheme ? 'text-white hover:text-white/80' : 'text-gray-600 hover:text-[#129D44]'
            }`}
          >
            <MessageCircle className={`w-4 h-4 ${isGreenTheme ? 'text-white' : 'text-[#129D44]'}`} />
            <span>Contactar por WhatsApp</span>
          </a>
          <span className={`hidden sm:inline ${isGreenTheme ? 'text-white/50' : 'text-gray-300'}`}>•</span>
          <a
            href={mailtoUrl}
            className={`inline-flex items-center gap-1.5 font-medium transition-colors cursor-pointer ${
              isGreenTheme ? 'text-white hover:text-white/80' : 'text-gray-600 hover:text-[#129D44]'
            }`}
          >
            <Mail className={`w-4 h-4 ${isGreenTheme ? 'text-white/80' : 'text-gray-400'}`} />
            <span>{officialEmail}</span>
          </a>
        </footer>
      </div>
    );
  }

  const canSelfOnboard = Boolean(
    onStartOnboarding &&
      !hasAccountAssociatedComplex({
        hasAccess: false,
        activeComplexId: null,
        collaboratorData,
        expiredTrialComplex,
      })
  );

  // CASO PRODUCCIÓN CON CORREO SIN VERIFICAR
  if (user && user.emailVerified !== true) {
    return (
      <div
        data-access-denied-theme={theme}
        className={`min-h-screen w-full flex flex-col justify-between selection:bg-[#129D44] selection:text-white ${
          isSystemTheme ? `${outerBgClass} text-white` : 'bg-white text-gray-900'
        }`}
        style={isSystemTheme ? { backgroundColor: outerBgColor } : undefined}
      >
        <header className="w-full max-w-xl mx-auto px-6 pt-6 sm:pt-8 flex items-center justify-start">
          <button
            type="button"
            onClick={() => {
              if (effectivePendingOnboardingDraft && onReturnToOnboarding) {
                void handleReturnToEditOnboarding();
                return;
              }
              onExitToLanding?.();
              void logout();
            }}
            aria-label={effectivePendingOnboardingDraft && onReturnToOnboarding ? 'Volver al registro' : 'Volver al inicio'}
            className={`p-2 -ml-2 rounded-full transition-colors cursor-pointer ${
              isSystemTheme
                ? 'text-white/85 hover:text-white hover:bg-white/15'
                : 'text-gray-700 hover:text-gray-900 hover:bg-gray-100'
            }`}
          >
            <ArrowLeft className="w-6 h-6" />
          </button>
        </header>

        <main
          className={`w-full max-w-md mx-auto flex-1 flex flex-col items-center justify-center text-center ${
            isSystemTheme ? 'px-4 py-6' : 'px-6 py-6 sm:py-10'
          }`}
        >
          <div
            className={`w-full flex flex-col items-center justify-center text-center ${
              isSystemTheme
                ? 'bg-white text-gray-900 rounded-3xl p-6 sm:p-8 shadow-2xl border border-white/10'
                : ''
            }`}
          >
          <div className="w-20 h-20 rounded-full bg-emerald-500/10 flex items-center justify-center text-[#129D44] mb-5">
            <MailCheck className="w-9 h-9 stroke-[2.2]" />
          </div>

          <h1 className="text-2xl sm:text-3xl font-extrabold text-gray-900 tracking-tight mb-2">
            {effectivePendingOnboardingDraft
              ? 'Confirmá tu correo para continuar tu alta'
              : hasPendingInvite
                ? 'Confirmá tu correo para unirte al equipo'
                : 'Confirmá tu correo para continuar'}
          </h1>
          <p className="text-sm text-gray-600 leading-relaxed mb-6">
            {effectivePendingOnboardingDraft
              ? 'Tu cuenta fue creada y los datos de tu complejo siguen guardados. Verificá tu correo para activar tu prueba gratuita de 7 días.'
              : hasPendingInvite
                ? 'Tu cuenta fue creada y tu invitación al equipo sigue guardada. Verificá tu correo para completar tu incorporación.'
                : 'Tu cuenta ya fue creada, pero necesitás verificar tu dirección de correo electrónico antes de operar o crear tu complejo.'}
          </p>

          <div className="w-full space-y-3">
            {hasPendingInvite ? (
              <EmailVerificationPendingCard
                email={user.email || ''}
                context="invite"
                isStaging={false}
                onCheckVerification={refreshCurrentUser}
                onVerified={onReturnToInvite}
                secondaryActionLabel="Cancelar invitación y volver al inicio"
                onSecondaryAction={() =>
                  Promise.resolve().then(() => {
                    onCancelPendingInvite?.();
                    return logout();
                  })
                }
              />
            ) : (
              <EmailVerificationPendingCard
                email={user.email || ''}
                context={hasPendingOnboardingDraft ? 'onboarding' : 'access_denied'}
                isStaging={false}
                onCheckVerification={refreshCurrentUser}
                onVerified={hasPendingOnboardingDraft ? onContinuePendingOnboarding : undefined}
                secondaryActionLabel={
                  hasPendingOnboardingDraft && onReturnToOnboarding
                    ? 'Volver a editar mis datos'
                    : 'Volver al inicio'
                }
                onSecondaryAction={() =>
                  hasPendingOnboardingDraft && onReturnToOnboarding
                    ? handleReturnToEditOnboarding()
                    : Promise.resolve().then(() => {
                        onExitToLanding?.();
                        return logout();
                      })
                }
              />
            )}

            {effectivePendingOnboardingDraft && onExitToLanding && (
              <button
                type="button"
                onClick={() => {
                  onExitToLanding();
                  void logout();
                }}
                className="w-full py-2.5 px-4 rounded-full text-xs font-semibold text-gray-500 hover:text-gray-800 transition-colors cursor-pointer"
              >
                Cancelar alta y volver al inicio
              </button>
            )}

            <button
              type="button"
              onClick={() => void handleSwitchGoogleAccount()}
              className="w-full py-3 px-6 rounded-full bg-white hover:bg-gray-50 text-gray-700 font-semibold text-xs border border-gray-200 flex items-center justify-center gap-2.5 transition-colors cursor-pointer"
            >
              <GoogleIcon />
              <span>Probar con otra cuenta Google</span>
            </button>
          </div>
          </div>
        </main>

        <footer
          className={`w-full max-w-md mx-auto px-6 py-6 flex flex-col sm:flex-row items-center justify-center gap-3 sm:gap-6 text-xs border-t ${
            isGreenTheme
              ? 'text-white/90 border-white/20'
              : 'text-gray-500 border-gray-100'
          }`}
        >
          <a
            href={waContactUrl}
            target="_blank"
            rel="noopener noreferrer"
            className={`inline-flex items-center gap-1.5 font-medium transition-colors cursor-pointer ${
              isGreenTheme ? 'text-white hover:text-white/80' : 'text-gray-600 hover:text-[#129D44]'
            }`}
          >
            <MessageCircle className={`w-4 h-4 ${isGreenTheme ? 'text-white' : 'text-[#129D44]'}`} />
            <span>Contactar por WhatsApp</span>
          </a>
          <span className={`hidden sm:inline ${isGreenTheme ? 'text-white/50' : 'text-gray-300'}`}>•</span>
          <a
            href={mailtoUrl}
            className={`inline-flex items-center gap-1.5 font-medium transition-colors cursor-pointer ${
              isGreenTheme ? 'text-white hover:text-white/80' : 'text-gray-600 hover:text-[#129D44]'
            }`}
          >
            <Mail className={`w-4 h-4 ${isGreenTheme ? 'text-white/80' : 'text-gray-400'}`} />
            <span>{officialEmail}</span>
          </a>
        </footer>
      </div>
    );
  }

  // CASO OFICIAL: "Todavía no tenés acceso" (Fondo blanco puro, flecha atrás, triángulo coral, bullets y botón verde)
  return (
    <div
      data-access-denied-theme={theme}
      className={`min-h-screen w-full flex flex-col justify-between selection:bg-[#129D44] selection:text-white ${
        isSystemTheme ? `${outerBgClass} text-white` : 'bg-white text-gray-900'
      }`}
      style={isSystemTheme ? { backgroundColor: outerBgColor } : undefined}
    >
      {/* Botón de retroceso arriba a la izquierda */}
      <header className="w-full max-w-xl mx-auto px-6 pt-6 sm:pt-8 flex items-center justify-start">
        <button
          type="button"
          onClick={() => {
            if (hasPendingOnboardingDraft && onReturnToOnboarding) {
              void handleReturnToEditOnboarding();
              return;
            }
            void logout();
          }}
          aria-label={hasPendingOnboardingDraft && onReturnToOnboarding ? 'Volver al registro' : 'Volver al inicio'}
          className={`p-2 -ml-2 rounded-full transition-colors cursor-pointer ${
            isSystemTheme
              ? 'text-white/85 hover:text-white hover:bg-white/15'
              : 'text-gray-700 hover:text-gray-900 hover:bg-gray-100'
          }`}
        >
          <ArrowLeft className="w-6 h-6" />
        </button>
      </header>

      {/* Contenido Central */}
      <main
        className={`w-full max-w-md mx-auto flex-1 flex flex-col items-center justify-center text-center ${
          isSystemTheme ? 'px-4 py-6' : 'px-6 py-6 sm:py-10'
        }`}
      >
        <div
          className={`w-full flex flex-col items-center justify-center text-center ${
            isSystemTheme
              ? 'bg-white text-gray-900 rounded-3xl p-6 sm:p-8 shadow-2xl border border-white/10'
              : ''
          }`}
        >
        {/* Triángulo de advertencia coral */}
        <div className="w-20 h-20 rounded-full bg-[#DE5B5B]/10 flex items-center justify-center text-[#DE5B5B] mb-6">
          <AlertTriangle className="w-10 h-10 stroke-[2.2]" />
        </div>

        {/* Título Principal */}
        <h1 className="text-2xl sm:text-3xl font-extrabold text-gray-900 tracking-tight mb-6">
          Todavía no tenés acceso
        </h1>

        {/* Viñetas informativas */}
        <div className="w-full space-y-4 mb-8 text-left bg-gray-50/70 p-4 sm:p-5 rounded-2xl border border-gray-100">
          {/* Viñeta 1: Círculo rojo / coral */}
          <div className="flex items-start gap-3">
            <div className="w-2.5 h-2.5 rounded-full bg-[#DE5B5B] shrink-0 mt-1.5" />
            <p className="text-sm text-gray-700 leading-snug">
              Si ya tenés una cuenta, verificá haber ingresado con el mail correcto.
            </p>
          </div>

          {/* Viñeta 2: Círculo verde */}
          <div className="flex items-start gap-3">
            <div className="w-2.5 h-2.5 rounded-full bg-[#129D44] shrink-0 mt-1.5" />
            <p className="text-sm text-gray-700 leading-snug">
              Si querés empezar a usar Jogo en tu complejo, podés crearlo ahora con 7 días de prueba gratuita.
            </p>
          </div>
        </div>

        <div className="w-full space-y-3">
          {canSelfOnboard && (
            <button
              type="button"
              onClick={onStartOnboarding}
              className="w-full py-3.5 px-6 rounded-full bg-[#129D44] hover:bg-[#0f853a] text-white font-bold text-sm sm:text-base flex items-center justify-center gap-2.5 shadow-md shadow-[#129D44]/25 transition-all cursor-pointer active:scale-[0.99]"
            >
              <Building2 className="w-5 h-5" />
              <span>Crear mi complejo (7 días gratis)</span>
            </button>
          )}

          {hasPendingOnboardingDraft && onReturnToOnboarding && (
            <button
              type="button"
              onClick={() => void handleReturnToEditOnboarding()}
              className="w-full py-3 px-6 rounded-full bg-white hover:bg-gray-50 text-gray-700 font-semibold text-xs sm:text-sm border border-gray-200 transition-all cursor-pointer"
            >
              Volver a editar mis datos
            </button>
          )}

          {/* Botón redondeado con ícono de Google */}
          <button
            type="button"
            onClick={() => void handleSwitchGoogleAccount()}
            className={
              canSelfOnboard || hasPendingOnboardingDraft
                ? 'w-full py-3 px-6 rounded-full bg-white hover:bg-gray-50 text-gray-700 font-semibold text-xs sm:text-sm border border-gray-200 flex items-center justify-center gap-2.5 transition-all cursor-pointer'
                : 'w-full py-3.5 px-6 rounded-full bg-[#129D44] hover:bg-[#0f853a] text-white font-bold text-sm sm:text-base flex items-center justify-center gap-3 shadow-md shadow-[#129D44]/25 transition-all cursor-pointer active:scale-[0.99]'
            }
          >
            <div className="w-6 h-6 rounded-full bg-white flex items-center justify-center shrink-0 shadow-xs">
              <GoogleIcon />
            </div>
            <span>{canSelfOnboard || hasPendingOnboardingDraft ? 'Probar con otra cuenta Google' : 'Inicia sesión con Google'}</span>
          </button>
        </div>

        {/* Indicador de email conectado actualmente */}
        {user?.email && (
          <p className="mt-4 text-xs text-gray-400">
            Ingresaste como <span className="font-medium text-gray-600">{user.email}</span>
          </p>
        )}
        </div>
      </main>

      {/* Pie de pantalla con enlaces directos a WhatsApp y Gmail */}
      <footer
        className={`w-full max-w-md mx-auto px-6 py-6 flex flex-col sm:flex-row items-center justify-center gap-3 sm:gap-6 text-xs border-t ${
          isGreenTheme
            ? 'text-white/90 border-white/20'
            : 'text-gray-500 border-gray-100'
        }`}
      >
        <a
          href={waContactUrl}
          target="_blank"
          rel="noopener noreferrer"
          className={`inline-flex items-center gap-1.5 font-medium transition-colors cursor-pointer ${
            isGreenTheme ? 'text-white hover:text-white/80' : 'text-gray-600 hover:text-[#129D44]'
          }`}
        >
          <MessageCircle className={`w-4 h-4 ${isGreenTheme ? 'text-white' : 'text-[#129D44]'}`} />
          <span>Contactar por WhatsApp</span>
        </a>
        <span className={`hidden sm:inline ${isGreenTheme ? 'text-white/50' : 'text-gray-300'}`}>•</span>
        <a
          href={mailtoUrl}
          className={`inline-flex items-center gap-1.5 font-medium transition-colors cursor-pointer ${
            isGreenTheme ? 'text-white hover:text-white/80' : 'text-gray-600 hover:text-[#129D44]'
          }`}
        >
          <Mail className={`w-4 h-4 ${isGreenTheme ? 'text-white/80' : 'text-gray-400'}`} />
          <span>{officialEmail}</span>
        </a>
      </footer>
    </div>
  );
};
