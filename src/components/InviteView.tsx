import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  ArrowLeft,
  CheckCircle2,
  Eye,
  EyeOff,
  Link2,
  Loader2,
  Lock,
  Mail,
  Pencil,
  RefreshCw,
  User as UserIcon,
} from 'lucide-react';
import { updateProfile, type User as FirebaseUser } from 'firebase/auth';
import { PhoneInput } from './shared/PhoneInput';
import {
  normalizePhoneCountryCode,
  resolveComplexPhoneCountryCode,
  resolveInitialPhoneCountry,
  toE164Phone,
} from '../shared/phone';
import { useFirebase } from './FirebaseContext';
import { APP_BRANDING } from '../lib/appBranding';
import {
  claimSaasInvitation,
  validateSaasInvitation,
  type ClaimSaasInvitationOptions,
  type ClaimSaasInvitationResult,
  type InvitationValidationResult,
} from '../lib/invitations';
import {
  consumeGoogleRedirectResult,
  registerWithEmailAndPassword,
  signInWithGoogleWithFallback,
  type AuthServiceDependencies,
} from '../lib/authService';
import {
  formatPersonFullName,
  normalizeAuthEmail,
  splitPersonDisplayName,
  validateEmailPasswordRegistration,
  validateEmployeeInviteProfile,
  type AuthFormErrors,
  type EmployeeInviteProfileErrors,
} from '../lib/authValidation';
import {
  clearInviteDraft,
  loadInviteDraft,
  markInviteDraftCompleted,
  saveInviteDraft,
  type InviteAuthSubmissionState,
  type InviteDraftState,
  type InviteDraftStep,
} from '../lib/inviteDraftStorage';
import type { EnvironmentAccessStatus } from '../lib/environmentAccess';
import type { CollaboratorProfile } from '../types';
import { EmailPasswordLoginForm } from './auth/EmailPasswordLoginForm';
import { PasswordResetForm } from './auth/PasswordResetForm';
import { EmailVerificationPendingCard } from './auth/EmailVerificationPendingCard';

type InviteAuthPanelMode = 'options' | 'register' | 'login' | 'forgot_password';

export interface InviteSuccessMeta {
  role?: string;
  isMemberInvite?: boolean;
}

export interface InviteFirebaseOverride {
  user?: FirebaseUser | null;
  collaboratorData?: CollaboratorProfile | null;
  environmentAccessStatus?: EnvironmentAccessStatus;
  hasAccess?: boolean;
  activeComplexId?: string | null;
  loading?: boolean;
  reloadCollaboratorData?: (preferredComplexId?: string) => Promise<void>;
  logout?: (options?: { preserveOnboardingDraft?: boolean } | unknown) => Promise<void>;
  refreshCurrentUser?: () => Promise<FirebaseUser | null>;
}

interface InviteViewProps {
  token: string;
  onSuccess: (complexId: string, complexName: string, meta?: InviteSuccessMeta) => void;
  onNavigateHome: () => void;
  isDarkMode?: boolean;
  isStagingOverride?: boolean;
  firebaseOverride?: InviteFirebaseOverride;
  authDepsOverride?: Partial<AuthServiceDependencies>;
  validateFnOverride?: (token: string) => Promise<InvitationValidationResult>;
  claimFnOverride?: (
    token: string,
    user: FirebaseUser,
    options?: ClaimSaasInvitationOptions
  ) => Promise<ClaimSaasInvitationResult>;
  onUpdateProfileOverride?: (user: FirebaseUser, data: { displayName?: string }) => Promise<void>;
}

const GoogleIcon: React.FC = () => (
  <svg className="w-[19px] h-[19px] shrink-0" viewBox="0 0 24 24">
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

function hasDraftValidPersonalProfile(
  draft: Pick<InviteDraftState, 'firstName' | 'lastName' | 'email' | 'phone' | 'phoneCountryCode'> | null
): boolean {
  if (!draft) return false;
  const errs = validateEmployeeInviteProfile({
    firstName: draft.firstName,
    lastName: draft.lastName,
    email: draft.email,
    phone: draft.phone,
    phoneCountryCode: draft.phoneCountryCode,
  });
  return !errs.firstName && !errs.lastName && !errs.email && !errs.phone;
}

function resolveStepFromDraft(draft: InviteDraftState | null): InviteDraftStep {
  if (!draft) return 'profile';
  if (draft.step === 'auth' && hasDraftValidPersonalProfile(draft)) {
    return 'auth';
  }
  if (draft.authSubmissionState !== 'idle' && hasDraftValidPersonalProfile(draft)) {
    return 'auth';
  }
  return 'profile';
}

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
}) => {
  const firebaseCtx = useFirebase();
  const user =
    firebaseOverride && 'user' in firebaseOverride ? (firebaseOverride.user ?? null) : firebaseCtx.user;
  const collaboratorData =
    firebaseOverride && 'collaboratorData' in firebaseOverride
      ? (firebaseOverride.collaboratorData ?? null)
      : firebaseCtx.collaboratorData;
  const environmentAccessStatus =
    firebaseOverride?.environmentAccessStatus ?? firebaseCtx.environmentAccessStatus;
  const hasAccess = firebaseOverride?.hasAccess ?? firebaseCtx.hasAccess;
  const activeComplexId =
    firebaseOverride && 'activeComplexId' in firebaseOverride
      ? (firebaseOverride.activeComplexId ?? null)
      : firebaseCtx.activeComplexId;
  const contextLoading = firebaseOverride?.loading ?? firebaseCtx.loading;
  const reloadCollaboratorData =
    firebaseOverride?.reloadCollaboratorData ?? firebaseCtx.reloadCollaboratorData;
  const logout = firebaseOverride?.logout ?? firebaseCtx.logout;
  const refreshCurrentUser =
    firebaseOverride?.refreshCurrentUser ?? firebaseCtx.refreshCurrentUser;

  const isStagingEnv = isStagingOverride ?? APP_BRANDING.isStaging;
  const isStagingAwaitingAuth =
    isStagingEnv && (!user || environmentAccessStatus !== 'authorized');

  const initialDraft = useMemo(() => loadInviteDraft(token), [token]);

  const [step, setStep] = useState<InviteDraftStep>(() => resolveStepFromDraft(initialDraft));
  const [loadingValidation, setLoadingValidation] = useState(!isStagingAwaitingAuth);
  const [validation, setValidation] = useState<InvitationValidationResult | null>(null);
  const [complexName, setComplexName] = useState<string>(
    initialDraft?.completedComplexName || ''
  );

  const [authPanelMode, setAuthPanelMode] = useState<InviteAuthPanelMode>('options');
  const [firstName, setFirstName] = useState<string>(initialDraft?.firstName || '');
  const [lastName, setLastName] = useState<string>(initialDraft?.lastName || '');
  const [email, setEmail] = useState<string>(initialDraft?.email || '');
  const [registerEmail, setRegisterEmail] = useState<string>(initialDraft?.email || '');
  const [resetTargetEmail, setResetTargetEmail] = useState<string>(initialDraft?.email || '');
  const [phone, setPhone] = useState<string>(initialDraft?.phone || '');
  const [phoneCountryCode, setPhoneCountryCode] = useState<string>(
    initialDraft?.phoneCountryCode || ''
  );
  const [password, setPassword] = useState<string>('');
  const [confirmPassword, setConfirmPassword] = useState<string>('');
  const [showPassword, setShowPassword] = useState<boolean>(false);
  const [showConfirmPassword, setShowConfirmPassword] = useState<boolean>(false);
  const [authSubmissionState, setAuthSubmissionState] = useState<InviteAuthSubmissionState>(
    initialDraft?.authSubmissionState || 'idle'
  );
  const [authMethod, setAuthMethod] = useState<'google' | 'email_password'>(
    initialDraft?.authMethod || 'google'
  );

  const [profileErrors, setProfileErrors] = useState<EmployeeInviteProfileErrors>({});
  const [registerAuthErrors, setRegisterAuthErrors] = useState<AuthFormErrors>({});
  const [verificationSendInfo, setVerificationSendInfo] = useState<{
    emailSent: boolean;
    error: string | null;
  } | null>(null);
  const [registeredPendingUser, setRegisteredPendingUser] = useState<FirebaseUser | null>(null);
  const [emailInUseSuggestion, setEmailInUseSuggestion] = useState<string | null>(null);

  const [isSigningIn, setIsSigningIn] = useState(false);
  const [isRegistering, setIsRegistering] = useState(false);
  const [isClaiming, setIsClaiming] = useState(false);
  const [claimError, setClaimError] = useState<string | null>(
    initialDraft?.lastAuthError || null
  );
  const [claimSuccess, setClaimSuccess] = useState<boolean>(false);
  const [pendingSuccessResult, setPendingSuccessResult] =
    useState<ClaimSaasInvitationResult | null>(null);
  const [accessResolutionTimeout, setAccessResolutionTimeout] = useState(false);
  const [legalModal, setLegalModal] = useState<'terms' | 'privacy' | null>(null);

  const prevTokenRef = useRef<string>(token);
  const hasUserEnteredProfileRef = useRef<boolean>(Boolean(initialDraft?.email?.trim()));
  const validatedKeyRef = useRef<string | null>(null);
  const redirectCheckedRef = useRef<boolean>(false);
  const claimInFlightRef = useRef<boolean>(false);
  const claimedForSessionKeyRef = useRef<string | null>(null);
  const onSuccessRef = useRef(onSuccess);
  onSuccessRef.current = onSuccess;

  const isMemberInviteToken = Boolean(
    token.trim().startsWith('member-') ||
      validation?.isMemberInvite ||
      (validation?.invitation?.role && validation.invitation.role !== 'owner')
  );

  const inviteComplexContext = useMemo(
    () => ({
      countryCode: validation?.complexCountryCode,
      country: validation?.complexCountry,
      timeZone: validation?.complexTimeZone,
    }),
    [
      validation?.complexCountry,
      validation?.complexCountryCode,
      validation?.complexTimeZone,
    ]
  );

  // Sync phone country prefix strictly from canonical complex geography when no explicit choice exists
  useEffect(() => {
    if (phoneCountryCode) return;
    const trimmedPhone = phone.trim();
    if (trimmedPhone.startsWith('+') || trimmedPhone.startsWith('00')) return;
    const resolvedFromComplex = resolveComplexPhoneCountryCode(inviteComplexContext);
    if (resolvedFromComplex) {
      setPhoneCountryCode(resolvedFromComplex);
    }
  }, [inviteComplexContext, phone, phoneCountryCode]);

  const persistDraftSnapshot = useCallback(
    (patch: Partial<InviteDraftState> = {}) => {
      const nextPhoneCountry =
        'phoneCountryCode' in patch
          ? patch.phoneCountryCode
          : phoneCountryCode || undefined;
      const nextDraft: InviteDraftState = {
        version: 1,
        token: token.trim(),
        step: patch.step ?? step,
        firstName: patch.firstName ?? firstName,
        lastName: patch.lastName ?? lastName,
        email: patch.email ?? email,
        phone: patch.phone ?? phone,
        ...(nextPhoneCountry ? { phoneCountryCode: nextPhoneCountry } : {}),
        authMethod: patch.authMethod ?? authMethod,
        authSubmissionState: patch.authSubmissionState ?? authSubmissionState,
        lastAuthError:
          'lastAuthError' in patch ? (patch.lastAuthError ?? null) : null,
        updatedAtMs: Date.now(),
      };
      saveInviteDraft(nextDraft);
    },
    [
      authMethod,
      authSubmissionState,
      email,
      firstName,
      lastName,
      phone,
      phoneCountryCode,
      step,
      token,
    ]
  );

  const latestDraftStateRef = useRef({
    token,
    step,
    firstName,
    lastName,
    email,
    phone,
    phoneCountryCode,
    authMethod,
    authSubmissionState,
    isMemberInviteToken,
    persistDraftSnapshot,
  });
  latestDraftStateRef.current = {
    token,
    step,
    firstName,
    lastName,
    email,
    phone,
    phoneCountryCode,
    authMethod,
    authSubmissionState,
    isMemberInviteToken,
    persistDraftSnapshot,
  };

  // Reset component state cleanly when switching between invite tokens
  useEffect(() => {
    if (prevTokenRef.current === token) return;
    prevTokenRef.current = token;
    const nextDraft = loadInviteDraft(token);
    hasUserEnteredProfileRef.current = Boolean(nextDraft?.email?.trim());
    validatedKeyRef.current = null;
    redirectCheckedRef.current = false;
    claimInFlightRef.current = false;
    claimedForSessionKeyRef.current = null;

    setStep(resolveStepFromDraft(nextDraft));
    setValidation(null);
    setLoadingValidation(!isStagingAwaitingAuth);
    setComplexName(nextDraft?.completedComplexName || '');
    setAuthPanelMode('options');
    setFirstName(nextDraft?.firstName || '');
    setLastName(nextDraft?.lastName || '');
    setEmail(nextDraft?.email || '');
    setRegisterEmail(nextDraft?.email || '');
    setResetTargetEmail(nextDraft?.email || '');
    setPhone(nextDraft?.phone || '');
    setPhoneCountryCode(nextDraft?.phoneCountryCode || '');
    setPassword('');
    setConfirmPassword('');
    setAuthSubmissionState(nextDraft?.authSubmissionState || 'idle');
    setAuthMethod(nextDraft?.authMethod || 'google');
    setProfileErrors({});
    setRegisterAuthErrors({});
    setVerificationSendInfo(null);
    setRegisteredPendingUser(null);
    setEmailInUseSuggestion(null);
    setClaimError(nextDraft?.lastAuthError || null);
    setClaimSuccess(false);
    setPendingSuccessResult(null);
    setAccessResolutionTimeout(false);
  }, [isStagingAwaitingAuth, token]);

  // Keep registerEmail synced to declared Paso 1 email whenever opening register or editing Paso 1
  useEffect(() => {
    setRegisterEmail(email);
    setResetTargetEmail(email);
  }, [email]);

  // Validate invitation token (0 Firestore reads in Staging while awaiting auth/allowlist)
  useEffect(() => {
    if (isStagingAwaitingAuth) {
      validatedKeyRef.current = null;
      setLoadingValidation(false);
      setValidation(null);
      return;
    }

    const validationKey = `${token}::authorized`;
    if (validatedKeyRef.current === validationKey && validation) {
      return;
    }

    let isMounted = true;
    const checkToken = async () => {
      setLoadingValidation(true);
      setClaimError(null);
      try {
        const validateFn = validateFnOverride || validateSaasInvitation;
        const res = await validateFn(token);
        if (!isMounted) return;
        validatedKeyRef.current = validationKey;
        setValidation(res);
        if (res.complexName) {
          setComplexName(res.complexName);
        }
      } catch (err: any) {
        if (!isMounted) return;
        console.warn('[InviteView] Token pre-check error:', err);
        setValidation({
          valid: false,
          reason: 'error',
          errorMessage: err?.message || 'No se pudo verificar el enlace de invitación.',
        });
      } finally {
        if (isMounted) {
          setLoadingValidation(false);
        }
      }
    };

    void checkToken();
    return () => {
      isMounted = false;
    };
  }, [token, isStagingAwaitingAuth, validateFnOverride, validation]);

  // Consume Google redirect outcome once without stale closures or silent email overwrite
  useEffect(() => {
    if (redirectCheckedRef.current) return;
    redirectCheckedRef.current = true;
    let active = true;

    void consumeGoogleRedirectResult(authDepsOverride).then((outcome) => {
      if (!active) return;
      const latest = latestDraftStateRef.current;
      if (outcome.status === 'signed_in') {
        const nextState: InviteAuthSubmissionState =
          outcome.user.emailVerified === true ? 'ready_to_claim' : 'awaiting_email_verification';
        setAuthMethod('google');
        setAuthSubmissionState(nextState);
        const preservedEmail =
          latest.isMemberInviteToken && latest.email.trim()
            ? latest.email
            : (outcome.user.email || latest.email);
        if (!latest.isMemberInviteToken && !latest.email.trim() && outcome.user.email) {
          setEmail(outcome.user.email);
        }
        if (
          latest.isMemberInviteToken &&
          (latest.step === 'auth' ||
            hasDraftValidPersonalProfile({
              firstName: latest.firstName,
              lastName: latest.lastName,
              email: preservedEmail,
              phone: latest.phone,
              phoneCountryCode: latest.phoneCountryCode || undefined,
            }))
        ) {
          setStep('auth');
        }
        latest.persistDraftSnapshot({
          step: latest.isMemberInviteToken ? 'auth' : latest.step,
          authMethod: 'google',
          authSubmissionState: nextState,
          email: preservedEmail,
          lastAuthError: null,
        });
      } else if (outcome.status === 'error') {
        setAuthSubmissionState('idle');
        setClaimError(outcome.error.message);
        latest.persistDraftSnapshot({
          authSubmissionState: 'idle',
          lastAuthError: outcome.error.message,
        });
      }
    });

    return () => {
      active = false;
    };
  }, [authDepsOverride, token]);

  const effectiveUser = user || registeredPendingUser;

  // Transition google_in_flight cleanly if FirebaseContext already restored the session after redirect
  useEffect(() => {
    if (!effectiveUser || isSigningIn) return;
    if (authSubmissionState !== 'google_in_flight') return;
    const nextState: InviteAuthSubmissionState =
      effectiveUser.emailVerified === true ? 'ready_to_claim' : 'awaiting_email_verification';
    setAuthSubmissionState(nextState);
    if (
      isMemberInviteToken &&
      (step === 'auth' ||
        hasDraftValidPersonalProfile({
          firstName,
          lastName,
          email,
          phone,
          phoneCountryCode: phoneCountryCode || undefined,
        }))
    ) {
      setStep('auth');
    }
    persistDraftSnapshot({
      step: isMemberInviteToken ? 'auth' : step,
      authMethod: 'google',
      authSubmissionState: nextState,
      lastAuthError: null,
    });
  }, [
    authSubmissionState,
    effectiveUser,
    email,
    firstName,
    isMemberInviteToken,
    isSigningIn,
    lastName,
    persistDraftSnapshot,
    phone,
    phoneCountryCode,
    step,
  ]);

  // Hydrate missing fields ONLY when user arrives already authenticated without a prior draft email
  useEffect(() => {
    if (!effectiveUser) return;
    if (hasUserEnteredProfileRef.current) return;
    const draftEmailClean = normalizeAuthEmail(email);
    const authEmailClean = normalizeAuthEmail(effectiveUser.email || '');
    if (draftEmailClean && authEmailClean && draftEmailClean !== authEmailClean) {
      // NEVER overwrite entered profile email or personal data on account mismatch
      return;
    }

    const colabNameParts = splitPersonDisplayName(collaboratorData?.name);
    const authNameParts = splitPersonDisplayName(effectiveUser.displayName);

    if (!draftEmailClean && effectiveUser.email) {
      setEmail(effectiveUser.email);
    }
    if (!firstName.trim()) {
      const candidateFirst = (
        collaboratorData?.firstName ||
        colabNameParts.firstName ||
        authNameParts.firstName
      ).trim();
      if (candidateFirst) setFirstName(candidateFirst);
    }
    if (!lastName.trim()) {
      const candidateLast = (
        collaboratorData?.lastName ||
        colabNameParts.lastName ||
        authNameParts.lastName
      ).trim();
      if (candidateLast) setLastName(candidateLast);
    }
    if (!phone.trim() && (collaboratorData?.phone || '').trim()) {
      setPhone((collaboratorData?.phone || '').trim());
    }
  }, [
    collaboratorData?.firstName,
    collaboratorData?.lastName,
    collaboratorData?.name,
    collaboratorData?.phone,
    effectiveUser,
    email,
    firstName,
    lastName,
    phone,
  ]);

  const resolvedProfileSnapshot = useMemo(() => {
    const colabNameParts = splitPersonDisplayName(collaboratorData?.name);
    const authNameParts = splitPersonDisplayName(effectiveUser?.displayName);
    const resolvedFirst =
      firstName.trim() ||
      (collaboratorData?.firstName || '').trim() ||
      colabNameParts.firstName ||
      authNameParts.firstName;
    const resolvedLast =
      lastName.trim() ||
      (collaboratorData?.lastName || '').trim() ||
      colabNameParts.lastName ||
      authNameParts.lastName;
    const resolvedPhone =
      phone.trim() || (collaboratorData?.phone || '').trim();
    const resolvedEmail =
      email.trim() ||
      (effectiveUser?.email || '').trim() ||
      (collaboratorData?.email || '').trim();

    return {
      firstName: resolvedFirst,
      lastName: resolvedLast,
      phone: resolvedPhone,
      email: resolvedEmail,
    };
  }, [
    collaboratorData?.email,
    collaboratorData?.firstName,
    collaboratorData?.lastName,
    collaboratorData?.name,
    collaboratorData?.phone,
    effectiveUser?.displayName,
    effectiveUser?.email,
    email,
    firstName,
    lastName,
    phone,
  ]);

  const declaredEmailClean = normalizeAuthEmail(email);
  const authenticatedEmailClean = normalizeAuthEmail(effectiveUser?.email || '');

  const hasDeclaredVsAuthEmailDiff = Boolean(
    isMemberInviteToken &&
      effectiveUser &&
      authenticatedEmailClean &&
      declaredEmailClean &&
      declaredEmailClean !== authenticatedEmailClean
  );

  const hasIdentityEmailMismatch = Boolean(
    hasDeclaredVsAuthEmailDiff && step === 'auth'
  );

  const hasCompleteExistingCollaboratorProfile = Boolean(
    collaboratorData &&
      (collaboratorData.phone || '').trim().length >= 7 &&
      ((collaboratorData.firstName && collaboratorData.lastName) ||
        (splitPersonDisplayName(collaboratorData.name).firstName.length >= 2 &&
          splitPersonDisplayName(collaboratorData.name).lastName.length >= 2))
  );

  const executeClaim = useCallback(
    async (
      targetUser: FirebaseUser,
      profileInput: {
        firstName: string;
        lastName: string;
        email: string;
        phone: string;
        phoneCountryCode?: string;
      }
    ) => {
      if (claimInFlightRef.current) return;
      const sessionClaimKey = `${targetUser.uid}::${token}`;
      if (claimedForSessionKeyRef.current === sessionClaimKey) return;

      claimInFlightRef.current = true;
      setIsClaiming(true);
      setClaimError(null);
      setAccessResolutionTimeout(false);

      try {
        const fullName = formatPersonFullName(profileInput.firstName, profileInput.lastName);
        if (fullName && !(targetUser.displayName || '').trim()) {
          try {
            if (onUpdateProfileOverride) {
              await onUpdateProfileOverride(targetUser, { displayName: fullName });
            } else if (!authDepsOverride) {
              await updateProfile(targetUser, { displayName: fullName });
            }
          } catch {
            // El perfil personal completo igual se persiste en collaborators/{uid} y members/{uid}
          }
        }

        const rawPhone = profileInput.phone.trim();
        const existingStoredPhone = (collaboratorData?.phone || '').trim();
        const resolvedPhoneCountry =
          normalizePhoneCountryCode(profileInput.phoneCountryCode ?? phoneCountryCode) ??
          resolveInitialPhoneCountry({
            existingPhone: rawPhone,
            complexContext: inviteComplexContext,
          });
        const normalizedPhone =
          rawPhone && (!existingStoredPhone || rawPhone !== existingStoredPhone)
            ? toE164Phone(rawPhone, resolvedPhoneCountry) || rawPhone
            : rawPhone;

        const claimFn = claimFnOverride || claimSaasInvitation;
        const result = await claimFn(token, targetUser, {
          knownInviteDocId: validation?.documentId,
          profile: {
            firstName: profileInput.firstName.trim(),
            lastName: profileInput.lastName.trim(),
            email: profileInput.email.trim(),
            phone: normalizedPhone,
            ...(resolvedPhoneCountry ? { phoneCountryCode: resolvedPhoneCountry } : {}),
          },
          requireVerifiedEmail: true,
          environment: isStagingEnv ? 'staging' : 'production',
        });

        claimedForSessionKeyRef.current = sessionClaimKey;
        markInviteDraftCompleted(token, result.complexId, result.complexName);
        setComplexName(result.complexName);
        setClaimSuccess(true);
        setPendingSuccessResult(result);
        setAuthSubmissionState('idle');
      } catch (err: any) {
        console.warn('[InviteView] Error claiming invitation:', err);
        const rawMsg = String(err?.message || '');
        const friendlyMsg = rawMsg.toLowerCase().includes('permission')
          ? 'No se pudo vincular tu cuenta por permisos de Firebase. Verificá que el enlace siga activo o pedí uno nuevo al propietario.'
          : rawMsg || 'Error al vincular tu cuenta con el complejo. Intentá nuevamente.';
        setClaimError(friendlyMsg);
        persistDraftSnapshot({
          authSubmissionState: 'idle',
          lastAuthError: friendlyMsg,
        });
        setAuthSubmissionState('idle');
      } finally {
        claimInFlightRef.current = false;
        setIsClaiming(false);
      }
    },
    [
      authDepsOverride,
      claimFnOverride,
      collaboratorData?.phone,
      inviteComplexContext,
      isStagingEnv,
      onUpdateProfileOverride,
      persistDraftSnapshot,
      phoneCountryCode,
      token,
      validation?.documentId,
    ]
  );

  const verifiedClaimTargetUser = useMemo(() => {
    if (user && user.emailVerified === true) return user;
    if (registeredPendingUser && registeredPendingUser.emailVerified === true) {
      return registeredPendingUser;
    }
    return null;
  }, [registeredPendingUser, user]);

  const stepAuthProfileValidation = useMemo(() => {
    if (!isMemberInviteToken || !verifiedClaimTargetUser) return null;
    return validateEmployeeInviteProfile({
      firstName: resolvedProfileSnapshot.firstName,
      lastName: resolvedProfileSnapshot.lastName,
      email: resolvedProfileSnapshot.email,
      phone: resolvedProfileSnapshot.phone,
      phoneCountryCode: phoneCountryCode || undefined,
      complexContext: inviteComplexContext,
      authenticatedEmail: verifiedClaimTargetUser.email,
    });
  }, [
    inviteComplexContext,
    isMemberInviteToken,
    phoneCountryCode,
    resolvedProfileSnapshot.email,
    resolvedProfileSnapshot.firstName,
    resolvedProfileSnapshot.lastName,
    resolvedProfileSnapshot.phone,
    verifiedClaimTargetUser,
  ]);

  const hasValidStepAuthProfile = Boolean(
    stepAuthProfileValidation &&
      !stepAuthProfileValidation.firstName &&
      !stepAuthProfileValidation.lastName &&
      !stepAuthProfileValidation.email &&
      !stepAuthProfileValidation.phone
  );

  // Automatic finalization eligibility: authenticated + verified + authorized + valid token + matched email + complete profile
  const shouldAutoClaimVerifiedUser = useMemo(() => {
    if (!verifiedClaimTargetUser) return false;
    if (isStagingAwaitingAuth) return false;
    if (loadingValidation || !validation?.valid) return false;
    if (claimSuccess || pendingSuccessResult || isClaiming || claimError) return false;
    if (isSigningIn || isRegistering) return false;
    if (hasDeclaredVsAuthEmailDiff) return false;

    if (!isMemberInviteToken) {
      return true;
    }

    if (!hasValidStepAuthProfile) return false;

    return (
      step === 'auth' ||
      (step === 'profile' &&
        hasCompleteExistingCollaboratorProfile &&
        !hasUserEnteredProfileRef.current)
    );
  }, [
    claimError,
    claimSuccess,
    hasCompleteExistingCollaboratorProfile,
    hasDeclaredVsAuthEmailDiff,
    hasValidStepAuthProfile,
    isClaiming,
    isMemberInviteToken,
    isRegistering,
    isSigningIn,
    isStagingAwaitingAuth,
    loadingValidation,
    pendingSuccessResult,
    step,
    validation?.valid,
    verifiedClaimTargetUser,
  ]);

  useEffect(() => {
    if (!shouldAutoClaimVerifiedUser || !verifiedClaimTargetUser) return;
    void executeClaim(verifiedClaimTargetUser, {
      ...resolvedProfileSnapshot,
      phoneCountryCode: phoneCountryCode || undefined,
    });
  }, [
    executeClaim,
    phoneCountryCode,
    resolvedProfileSnapshot,
    shouldAutoClaimVerifiedUser,
    verifiedClaimTargetUser,
  ]);

  // Safety guard: never leave a verified matching user stranded on an empty auth card if profile data is incomplete/invalid
  useEffect(() => {
    if (!isMemberInviteToken || step !== 'auth') return;
    if (!verifiedClaimTargetUser) return;
    if (isStagingAwaitingAuth || loadingValidation || !validation?.valid) return;
    if (claimSuccess || pendingSuccessResult || isClaiming || claimError) return;
    if (isSigningIn || isRegistering) return;
    if (hasDeclaredVsAuthEmailDiff) return;
    if (!stepAuthProfileValidation || hasValidStepAuthProfile) return;

    hasUserEnteredProfileRef.current = true;
    setProfileErrors(stepAuthProfileValidation);
    setAuthSubmissionState('idle');
    setStep('profile');
    persistDraftSnapshot({
      step: 'profile',
      authSubmissionState: 'idle',
    });
  }, [
    claimError,
    claimSuccess,
    hasDeclaredVsAuthEmailDiff,
    hasValidStepAuthProfile,
    isClaiming,
    isMemberInviteToken,
    isRegistering,
    isSigningIn,
    isStagingAwaitingAuth,
    loadingValidation,
    pendingSuccessResult,
    persistDraftSnapshot,
    step,
    stepAuthProfileValidation,
    validation?.valid,
    verifiedClaimTargetUser,
  ]);

  // Confirm live authorization & activeComplexId from FirebaseContext before entering dashboard
  useEffect(() => {
    if (!pendingSuccessResult) return;

    if (hasAccess && activeComplexId === pendingSuccessResult.complexId) {
      const timer = window.setTimeout(() => {
        clearInviteDraft();
        onSuccessRef.current(pendingSuccessResult.complexId, pendingSuccessResult.complexName, {
          role: pendingSuccessResult.role,
          isMemberInvite: pendingSuccessResult.isMemberInvite,
        });
      }, 350);
      return () => window.clearTimeout(timer);
    }

    if (!contextLoading) {
      const fallbackTimer = window.setTimeout(() => {
        setAccessResolutionTimeout(true);
      }, 2500);
      return () => window.clearTimeout(fallbackTimer);
    }
  }, [activeComplexId, contextLoading, hasAccess, pendingSuccessResult]);

  // Step 1 handler: validate personal profile locally (0 Firestore reads) & advance to Step 2
  const handleStep1ProfileSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (isClaiming) return;

    setClaimError(null);
    setEmailInUseSuggestion(null);

    const cleanFirst = firstName.trim();
    const cleanLast = lastName.trim();
    const cleanEmail = (
      user && !hasUserEnteredProfileRef.current ? user.email || email : email
    ).trim();
    if (!user) {
      hasUserEnteredProfileRef.current = true;
    }
    const cleanPhone = phone.trim();
    const existingStoredPhone = (collaboratorData?.phone || '').trim();
    const isUntouchedLegacyPhone = Boolean(
      user && existingStoredPhone && cleanPhone === existingStoredPhone
    );

    const pErrors = validateEmployeeInviteProfile({
      firstName: cleanFirst,
      lastName: cleanLast,
      email: cleanEmail,
      phone: cleanPhone,
      phoneCountryCode: phoneCountryCode || undefined,
      complexContext: inviteComplexContext,
      ...(effectiveUser?.email ? { authenticatedEmail: effectiveUser.email } : {}),
    });
    if (isUntouchedLegacyPhone && pErrors.phone) {
      delete pErrors.phone;
    }
    setProfileErrors(pErrors);

    if (pErrors.firstName || pErrors.lastName || pErrors.email || pErrors.phone) {
      return;
    }

    const resolvedCountry =
      normalizePhoneCountryCode(phoneCountryCode) ??
      resolveInitialPhoneCountry({
        existingPhone: cleanPhone,
        complexContext: inviteComplexContext,
      });
    const normalizedPhone = isUntouchedLegacyPhone
      ? cleanPhone
      : toE164Phone(cleanPhone, resolvedCountry) || cleanPhone;
    const normalizedEmail = normalizeAuthEmail(cleanEmail);

    setFirstName(cleanFirst);
    setLastName(cleanLast);
    setEmail(normalizedEmail);
    setRegisterEmail(normalizedEmail);
    setResetTargetEmail(normalizedEmail);
    setPhone(normalizedPhone);
    if (resolvedCountry) {
      setPhoneCountryCode(resolvedCountry);
    }

    if (verifiedClaimTargetUser) {
      setStep('auth');
      setAuthSubmissionState('ready_to_claim');
      persistDraftSnapshot({
        step: 'auth',
        firstName: cleanFirst,
        lastName: cleanLast,
        email: normalizedEmail,
        phone: normalizedPhone,
        ...(resolvedCountry ? { phoneCountryCode: resolvedCountry } : {}),
        authSubmissionState: 'ready_to_claim',
        lastAuthError: null,
      });
      if (!isStagingAwaitingAuth && validation?.valid) {
        await executeClaim(verifiedClaimTargetUser, {
          firstName: cleanFirst,
          lastName: cleanLast,
          email: normalizedEmail,
          phone: normalizedPhone,
          ...(resolvedCountry ? { phoneCountryCode: resolvedCountry } : {}),
        });
      }
      return;
    }

    setStep('auth');
    setAuthPanelMode('options');
    setAuthSubmissionState('idle');
    persistDraftSnapshot({
      step: 'auth',
      firstName: cleanFirst,
      lastName: cleanLast,
      email: normalizedEmail,
      phone: normalizedPhone,
      ...(resolvedCountry ? { phoneCountryCode: resolvedCountry } : {}),
      authSubmissionState: 'idle',
      lastAuthError: null,
    });
  };

  const handleEditProfileFromStep2 = () => {
    hasUserEnteredProfileRef.current = true;
    setClaimError(null);
    setEmailInUseSuggestion(null);
    setRegisterAuthErrors({});
    setAuthSubmissionState('idle');
    setAuthPanelMode('options');
    setStep('profile');
    persistDraftSnapshot({
      step: 'profile',
      authSubmissionState: 'idle',
      lastAuthError: null,
    });
  };

  const handleGoogleSignIn = async () => {
    if (isSigningIn || isClaiming || loadingValidation) return;
    if (validation && !validation.valid) return;

    setClaimError(null);
    setEmailInUseSuggestion(null);
    setAuthMethod('google');
    setAuthSubmissionState('google_in_flight');
    persistDraftSnapshot({
      step: isMemberInviteToken ? 'auth' : step,
      authMethod: 'google',
      authSubmissionState: 'google_in_flight',
      lastAuthError: null,
    });

    setIsSigningIn(true);
    try {
      const outcome = await signInWithGoogleWithFallback('invite', authDepsOverride);
      if (outcome.status === 'redirecting') {
        return;
      }
      if (outcome.status === 'error') {
        setAuthSubmissionState('idle');
        setClaimError(outcome.error.message);
        persistDraftSnapshot({
          step: isMemberInviteToken ? 'auth' : step,
          authSubmissionState: 'idle',
          lastAuthError: outcome.error.message,
        });
        return;
      }
      setRegisteredPendingUser(null);
      const nextState: InviteAuthSubmissionState =
        outcome.user.emailVerified === true ? 'ready_to_claim' : 'awaiting_email_verification';
      setAuthSubmissionState(nextState);
      const preservedEmail =
        isMemberInviteToken && email.trim() ? email : (outcome.user.email || email);
      if (!isMemberInviteToken && !email.trim() && outcome.user.email) {
        setEmail(outcome.user.email);
      }
      persistDraftSnapshot({
        step: isMemberInviteToken ? 'auth' : step,
        authMethod: 'google',
        authSubmissionState: nextState,
        email: preservedEmail,
        lastAuthError: null,
      });
    } finally {
      setIsSigningIn(false);
    }
  };

  const handleRegisterSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (isRegistering || isClaiming) return;

    setClaimError(null);
    setEmailInUseSuggestion(null);

    const declaredClean = normalizeAuthEmail(email);
    const pErrors = validateEmployeeInviteProfile({
      firstName,
      lastName,
      email,
      phone,
      phoneCountryCode: phoneCountryCode || undefined,
      complexContext: inviteComplexContext,
    });
    if (pErrors.firstName || pErrors.lastName || pErrors.email || pErrors.phone) {
      setProfileErrors(pErrors);
      setStep('profile');
      persistDraftSnapshot({ step: 'profile', authSubmissionState: 'idle' });
      return;
    }

    const aErrors = validateEmailPasswordRegistration({
      email: registerEmail,
      password,
      confirmPassword,
      ...(declaredClean ? { expectedEmail: email } : {}),
    });

    setRegisterAuthErrors(aErrors);

    if (aErrors.email || aErrors.password || aErrors.confirmPassword) {
      return;
    }

    const cleanFirst = firstName.trim();
    const cleanLast = lastName.trim();
    const cleanEmail = normalizeAuthEmail(registerEmail || email);
    const resolvedRegCountry =
      normalizePhoneCountryCode(phoneCountryCode) ??
      resolveInitialPhoneCountry({
        existingPhone: phone,
        complexContext: inviteComplexContext,
      });
    const cleanPhone =
      toE164Phone(phone.trim(), resolvedRegCountry) || phone.trim();
    const fullName = formatPersonFullName(cleanFirst, cleanLast);

    setAuthMethod('email_password');
    setAuthSubmissionState('email_register_in_flight');
    persistDraftSnapshot({
      step: 'auth',
      firstName: cleanFirst,
      lastName: cleanLast,
      email: cleanEmail,
      phone: cleanPhone,
      ...(resolvedRegCountry ? { phoneCountryCode: resolvedRegCountry } : {}),
      authMethod: 'email_password',
      authSubmissionState: 'email_register_in_flight',
      lastAuthError: null,
    });

    setIsRegistering(true);
    try {
      const outcome = await registerWithEmailAndPassword(
        {
          email: cleanEmail,
          password,
          confirmPassword,
          ...(declaredClean ? { expectedEmail: email } : {}),
          displayName: fullName,
        },
        authDepsOverride
      );

      if (outcome.status === 'error') {
        setAuthSubmissionState('idle');
        setClaimError(outcome.error.message);
        if (outcome.error.category === 'email_in_use') {
          setEmailInUseSuggestion(cleanEmail);
        }
        persistDraftSnapshot({
          step: 'auth',
          authSubmissionState: 'idle',
          lastAuthError: outcome.error.message,
        });
        return;
      }

      setPassword('');
      setConfirmPassword('');
      setRegisteredPendingUser(outcome.user);
      const nextState: InviteAuthSubmissionState =
        outcome.user.emailVerified === true ? 'ready_to_claim' : 'awaiting_email_verification';
      setAuthSubmissionState(nextState);
      setVerificationSendInfo({
        emailSent: outcome.verificationEmailSent,
        error: outcome.verificationError?.message || null,
      });
      persistDraftSnapshot({
        step: 'auth',
        firstName: cleanFirst,
        lastName: cleanLast,
        email: cleanEmail,
        phone: cleanPhone,
        authMethod: 'email_password',
        authSubmissionState: nextState,
        lastAuthError: null,
      });
    } finally {
      setIsRegistering(false);
    }
  };

  // Switch account keeping Paso 1 draft ready OR resetting cleanly to empty profile
  const handleSwitchAccount = async (options?: { clearProfile?: boolean }) => {
    const clearProfile = Boolean(options?.clearProfile);
    setClaimError(null);
    setEmailInUseSuggestion(null);
    setRegisteredPendingUser(null);
    setVerificationSendInfo(null);
    claimedForSessionKeyRef.current = null;
    setAuthSubmissionState('idle');
    setPassword('');
    setConfirmPassword('');
    setAuthPanelMode('options');

    if (clearProfile) {
      hasUserEnteredProfileRef.current = false;
      setStep('profile');
      setFirstName('');
      setLastName('');
      setEmail('');
      setRegisterEmail('');
      setResetTargetEmail('');
      setPhone('');
      setPhoneCountryCode('');
      setProfileErrors({});
      setRegisterAuthErrors({});
      clearInviteDraft();
    } else {
      persistDraftSnapshot({
        step: isMemberInviteToken ? 'auth' : step,
        authSubmissionState: 'idle',
        lastAuthError: null,
      });
    }

    await logout();
  };

  const handleBackHome = () => {
    clearInviteDraft();
    onNavigateHome();
  };

  const isInvalidToken = Boolean(!loadingValidation && validation && !validation.valid);

  const getInvalidReasonMessage = () => {
    if (!validation) return null;
    switch (validation.reason) {
      case 'claimed':
        return {
          title: 'Invitación ya utilizada',
          description:
            'Este enlace de invitación ya fue utilizado. Cada enlace de administrador es de uso único.',
        };
      case 'expired':
        return {
          title: 'Invitación expirada',
          description:
            'El plazo de vigencia de esta invitación ha vencido. Solicitá al propietario un nuevo enlace.',
        };
      case 'revoked':
        return {
          title: 'Invitación revocada',
          description:
            validation.errorMessage ||
            'Este enlace fue cancelado o deshabilitado por el propietario del complejo.',
        };
      case 'not_found':
        return {
          title: 'Invitación no válida',
          description:
            validation.errorMessage ||
            'El enlace ingresado no corresponde a ninguna invitación activa registrada.',
        };
      default:
        return {
          title: 'Error de verificación',
          description:
            validation.errorMessage || 'No se pudo verificar el enlace de invitación.',
        };
    }
  };

  const invalidInfo = isInvalidToken ? getInvalidReasonMessage() : null;
  const displayComplexName = validation?.complexName || complexName || '';
  const isUnverifiedSession = Boolean(
    effectiveUser &&
      effectiveUser.emailVerified !== true &&
      !hasDeclaredVsAuthEmailDiff &&
      !(isMemberInviteToken && step === 'profile')
  );
  const showStep1ProfileForm = Boolean(
    !loadingValidation &&
      !isInvalidToken &&
      !claimSuccess &&
      !pendingSuccessResult &&
      !isUnverifiedSession &&
      !hasIdentityEmailMismatch &&
      isMemberInviteToken &&
      step === 'profile' &&
      !shouldAutoClaimVerifiedUser
  );
  const showStep2AuthPanel = Boolean(
    !loadingValidation &&
      !isInvalidToken &&
      !claimSuccess &&
      !pendingSuccessResult &&
      !effectiveUser &&
      (!isMemberInviteToken || step === 'auth')
  );

  const activeStepNumber =
    claimSuccess || step === 'auth' || (effectiveUser && !showStep1ProfileForm) ? 2 : 1;

  const cardHeadline = claimSuccess
    ? '¡Todo listo!'
    : hasIdentityEmailMismatch
      ? 'El correo no coincide'
      : isUnverifiedSession
        ? 'Confirmá tu correo'
        : showStep1ProfileForm
          ? 'Completá tu perfil'
          : authPanelMode === 'register'
            ? 'Creá tu contraseña'
            : authPanelMode === 'login'
              ? 'Ingresá a tu cuenta'
              : authPanelMode === 'forgot_password'
                ? 'Recuperá tu clave'
                : 'Validá tu cuenta';

  const cardSubtitle = claimSuccess
    ? 'Estamos preparando tu acceso al complejo'
    : hasIdentityEmailMismatch
      ? 'La cuenta autenticada es distinta a la que declaraste en tu perfil'
      : isUnverifiedSession
        ? 'Verificá tu casilla para unirte al equipo'
        : showStep1ProfileForm
          ? 'Primero ingresá tus datos personales para unirte al equipo'
          : authPanelMode === 'register'
            ? 'Creá tu contraseña para el correo que ingresaste en el paso anterior'
            : authPanelMode === 'login'
              ? 'Ingresá con tu contraseña para confirmar tu incorporación'
              : authPanelMode === 'forgot_password'
                ? 'Te enviaremos un enlace seguro sin perder tu invitación'
                : 'Autenticate con el mismo correo que declaraste en el paso anterior';

  const hasRegisterEmailMismatch = Boolean(
    declaredEmailClean &&
      registerEmail.trim() &&
      normalizeAuthEmail(registerEmail) !== declaredEmailClean
  );

  const isEmailLockedForSignedInUser = Boolean(
    user && user.email && !hasUserEnteredProfileRef.current
  );

  return (
    <div translate="no" className="notranslate relative w-full min-h-[100dvh] overflow-x-hidden select-none">
      {/* CAPA 0: Fondo fotográfico de la cancha */}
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

      {/* CAPA 1: Superposición verde #019F3A al 86% */}
      <div
        className="absolute inset-0 w-full h-full pointer-events-none z-10"
        style={{ backgroundColor: 'rgba(1, 159, 58, 0.86)' }}
      />

      {/* CAPA 2: Contenido principal */}
      <div className="relative z-20 min-h-[100dvh] w-full flex flex-col justify-between overflow-x-hidden">
        {/* Flecha de retroceso arriba a la izquierda */}
        <button
          type="button"
          onClick={handleBackHome}
          aria-label="Volver"
          className="absolute top-[22px] left-[20px] z-30 p-1 text-white hover:opacity-80 active:opacity-60 transition-opacity cursor-pointer bg-transparent border-0"
        >
          <ArrowLeft size={24} strokeWidth={2.2} className="text-white" />
        </button>

        {/* Zona superior: Logo dependiente del entorno */}
        <div className="pt-[46px] pb-[14px] flex justify-center items-center w-full">
          {APP_BRANDING.loginLogoHasWhiteCard ? (
            <div className="bg-white rounded-2xl p-3.5 shadow-lg flex items-center justify-center">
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
                className="w-[104px] h-auto object-contain mx-auto select-none pointer-events-none"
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
              className="w-[125px] h-auto object-contain mx-auto select-none pointer-events-none drop-shadow-xs"
            />
          )}
        </div>

        {/* Bloque Central de Textos */}
        <div className="my-auto mb-[28px] px-[28px] sm:px-[36px] flex flex-col items-start text-left gap-[14px] max-w-[460px] mx-auto w-full">
          <div
            className="h-[22px] rounded-full !bg-[#EAFBEA] pl-0 pr-[10px] flex items-center gap-[6px] w-fit shadow-xs"
            style={{ backgroundColor: '#EAFBEA' }}
          >
            <span
              className="w-[22px] h-[22px] rounded-full !bg-[#129D44] flex items-center justify-center shrink-0"
              style={{ backgroundColor: '#129D44' }}
            >
              <Link2 size={11} strokeWidth={2.5} className="!text-[#EAFBEA] -rotate-45" />
            </span>
            <span className="text-[10.5px] sm:text-[11px] font-bold !text-[#129D44] leading-none tracking-[-0.01em]">
              {isMemberInviteToken ? 'Invitación de equipo' : 'Link de invitación'}
            </span>
          </div>

          {isMemberInviteToken ? (
            <h1 className="text-[28px] xs:text-[32px] sm:text-[36px] font-extrabold text-white leading-[1.1] tracking-[-0.025em]">
              Te damos la bienvenida
              <br />
              {displayComplexName ? `al Complejo ${displayComplexName}` : 'a tu equipo de trabajo'}
            </h1>
          ) : (
            <h1 className="text-[35px] xs:text-[38px] sm:text-[42px] font-extrabold text-white leading-[1.0] tracking-[-0.03em]">
              Felicidades
              <br />
              por este gran paso!
            </h1>
          )}

          {!isMemberInviteToken && (
            <p
              translate="no"
              className="notranslate text-[18px] sm:text-[20px] leading-[1.2] tracking-[-0.015em] font-normal text-white"
            >
              <span>{`Bienvenido a ${APP_BRANDING.appName}, `}</span>
              <span className="font-extrabold text-white">
                {displayComplexName || (isStagingEnv ? 'tu entorno de pruebas' : '')}.
              </span>
            </p>
          )}

          {isMemberInviteToken ? (
            <p className="text-[13.5px] sm:text-[15px] leading-[1.35] tracking-[-0.01em] text-white font-normal">
              Desde hoy formás parte del equipo de trabajo.
              <br />
              ¡Éxitos en tu gestión diaria!
            </p>
          ) : (
            <p className="text-[13.5px] sm:text-[15px] leading-[1.35] tracking-[-0.01em] text-white font-normal">
              Desde hoy, tenés una nueva herramienta que
              <br />
              te facilitará el trabajo diario y te ayudará a
              <br />
              tomar mejores decisiones!
            </p>
          )}
        </div>

        {/* Tarjeta Inferior Blanca */}
        <div
          className="rounded-t-[34px] !bg-[#FFFFFF] w-full pt-[22px] pb-[32px] sm:pb-[38px] px-[26px] sm:px-[34px] max-w-[460px] mx-auto relative z-20 shadow-none text-left"
          style={{ backgroundColor: '#FFFFFF' }}
        >
          {/* Indicador compacto de progreso para invitaciones de miembros */}
          {isMemberInviteToken && !isInvalidToken && !loadingValidation && (
            <div className="mb-3 flex items-center gap-2 text-[11px] font-semibold text-[#9CA3AF]">
              <span className={activeStepNumber === 1 ? 'text-[#129D44] font-bold' : 'text-[#4B5563]'}>
                1. Perfil
              </span>
              <span aria-hidden="true">/</span>
              <span className={activeStepNumber === 2 ? 'text-[#129D44] font-bold' : ''}>
                2. Autenticación
              </span>
            </div>
          )}

          <h2 className="text-[19px] sm:text-[20px] font-bold !text-[#707070] text-left leading-[1.15] tracking-[-0.015em]">
            {cardHeadline}
          </h2>
          <p className="text-[12.5px] sm:text-[13.5px] font-normal !text-[#9E9E9E] text-left mt-[3px] leading-[1.3]">
            {cardSubtitle}
          </p>

          {/* Cargando validación de invitación (solo tras autenticar en Staging) */}
          {loadingValidation && !claimSuccess && (
            <div className="mt-5 py-6 flex flex-col items-center justify-center gap-2.5 text-center">
              <Loader2 size={24} className="animate-spin text-[#129D44]" />
              <p className="text-xs font-medium text-gray-500">Verificando enlace de invitación...</p>
            </div>
          )}

          {/* Banner de error general */}
          {claimError && (
            <div
              role="alert"
              className="mt-3.5 w-full p-3 bg-red-50 border border-red-200 rounded-2xl text-red-700 text-xs space-y-2 text-left"
            >
              <div className="flex items-start gap-2">
                <AlertCircle size={15} className="shrink-0 text-red-500 mt-0.5" />
                <span className="flex-1 font-medium leading-snug">{claimError}</span>
              </div>
              {emailInUseSuggestion && (
                <button
                  type="button"
                  onClick={() => {
                    setClaimError(null);
                    setEmailInUseSuggestion(null);
                    setAuthPanelMode('login');
                    persistDraftSnapshot({
                      step: 'auth',
                      email: emailInUseSuggestion,
                      authMethod: 'email_password',
                      lastAuthError: null,
                    });
                  }}
                  className="text-[11.5px] font-bold text-[#129D44] hover:underline cursor-pointer pl-5"
                >
                  Iniciar sesión con {emailInUseSuggestion} →
                </button>
              )}
            </div>
          )}

          {/* Banner de invitación inválida o expirada */}
          {invalidInfo && !claimSuccess && (
            <div className="mt-3.5 w-full space-y-3">
              <div className="w-full p-3.5 bg-amber-50 border border-amber-200 rounded-2xl text-left space-y-1">
                <div className="flex items-center gap-2 text-amber-800 font-bold text-xs">
                  <AlertCircle size={15} className="text-amber-600 shrink-0" />
                  <span>{invalidInfo.title}</span>
                </div>
                <p className="text-amber-800/85 text-[11.5px] leading-relaxed pl-5">
                  {invalidInfo.description}
                </p>
              </div>
              <button
                type="button"
                onClick={handleBackHome}
                className="w-full h-[48px] sm:h-[50px] rounded-full bg-gray-900 hover:bg-black text-white font-semibold text-sm transition-colors cursor-pointer"
              >
                {`Ir al inicio de ${APP_BRANDING.appName}`}
              </button>
            </div>
          )}

          {/* Banner de éxito + espera de acceso efectivo al dashboard vía FirebaseContext */}
          {claimSuccess && (
            <div className="mt-4 w-full space-y-3">
              <div className="w-full p-3.5 bg-emerald-50 border border-[#129D44]/30 rounded-2xl text-emerald-900 text-xs flex items-center gap-2.5 text-left">
                <CheckCircle2 size={22} className="text-[#129D44] shrink-0" />
                <div>
                  <p className="font-bold text-xs">
                    {isMemberInviteToken
                      ? '¡Te uniste al equipo con éxito!'
                      : '¡Complejo vinculado con éxito!'}
                  </p>
                  <p className="text-[11px] text-emerald-800 mt-0.5">
                    {accessResolutionTimeout
                      ? 'Confirmando los permisos de tu complejo...'
                      : isMemberInviteToken
                        ? 'Entrando al panel del complejo...'
                        : 'Entrando al panel de administración...'}
                  </p>
                </div>
              </div>

              {accessResolutionTimeout && pendingSuccessResult && (
                <div className="p-3 bg-amber-50 border border-amber-200 rounded-2xl text-xs text-amber-900 space-y-2">
                  <p className="leading-relaxed">
                    Tu incorporación se guardó correctamente, pero todavía estamos terminando de sincronizar el acceso con el servidor.
                  </p>
                  <button
                    type="button"
                    onClick={() => {
                      setAccessResolutionTimeout(false);
                      void reloadCollaboratorData(pendingSuccessResult.complexId);
                    }}
                    className="w-full py-2.5 px-4 rounded-full bg-[#129D44] hover:bg-[#0f853a] text-white font-bold text-xs inline-flex items-center justify-center gap-1.5 cursor-pointer"
                  >
                    <RefreshCw size={14} />
                    <span>Reintentar ingreso al panel</span>
                  </button>
                </div>
              )}
            </div>
          )}

          {/* Conflicto explícito de correspondencia de correo (nunca sobrescribe ni reclama) */}
          {!loadingValidation &&
            !isInvalidToken &&
            !claimSuccess &&
            hasIdentityEmailMismatch &&
            effectiveUser && (
              <div
                data-invite-state="email-mismatch"
                className="mt-4 w-full space-y-3"
              >
                <div
                  role="alert"
                  className="w-full p-3.5 bg-amber-50 border border-amber-200 rounded-2xl text-left space-y-1.5"
                >
                  <div className="flex items-start gap-2 text-amber-900 font-bold text-xs">
                    <AlertCircle size={15} className="text-amber-600 shrink-0 mt-0.5" />
                    <span>
                      Autenticaste la cuenta <strong>{effectiveUser.email}</strong>, pero en tu perfil personal declaraste{' '}
                      <strong>{email}</strong>.
                    </span>
                  </div>
                  <p className="text-amber-800 text-[11.5px] leading-relaxed pl-5">
                    Por seguridad, detenemos la incorporación hasta que uses la cuenta correcta o edites el correo de tu perfil.
                  </p>
                </div>

                <button
                  type="button"
                  data-invite-action="mismatch-edit-profile"
                  onClick={handleEditProfileFromStep2}
                  className="rounded-full w-full min-h-[46px] px-5 bg-[#129D44] hover:bg-[#0F8639] text-white text-sm font-bold flex items-center justify-center gap-2 transition-all cursor-pointer"
                >
                  <Pencil size={15} />
                  <span>Volver a editar mi perfil</span>
                </button>

                <button
                  type="button"
                  data-invite-action="mismatch-switch-account"
                  onClick={() => void handleSwitchAccount({ clearProfile: false })}
                  className="rounded-full w-full min-h-[44px] px-5 bg-white hover:bg-gray-50 text-[#374151] text-xs font-bold border border-[#D9DEE7] flex items-center justify-center transition-colors cursor-pointer"
                >
                  Cambiar de cuenta
                </button>

                <button
                  type="button"
                  data-invite-action="reset-invite-profile"
                  onClick={() => void handleSwitchAccount({ clearProfile: true })}
                  className="w-full py-2 text-[11.5px] font-semibold text-gray-500 hover:text-gray-800 transition-colors cursor-pointer text-center"
                >
                  Limpiar datos e ingresar como otra persona
                </button>
              </div>
            )}

          {/* Paso 3 en curso: Reclamando invitación */}
          {!loadingValidation &&
            !isInvalidToken &&
            !claimSuccess &&
            !hasIdentityEmailMismatch &&
            isClaiming &&
            !showStep1ProfileForm && (
              <div className="mt-5 py-6 flex flex-col items-center justify-center gap-2.5 text-center">
                <Loader2 size={24} className="animate-spin text-[#129D44]" />
                <p className="text-xs font-semibold text-gray-700">
                  Vinculando tu cuenta al equipo...
                </p>
              </div>
            )}

          {/* Verificación de correo pendiente */}
          {!loadingValidation &&
            !isInvalidToken &&
            !claimSuccess &&
            !hasIdentityEmailMismatch &&
            isUnverifiedSession &&
            effectiveUser?.email && (
              <div className="mt-4 space-y-3">
                <EmailVerificationPendingCard
                  email={effectiveUser.email}
                  initialEmailSent={verificationSendInfo?.emailSent ?? true}
                  initialVerificationError={verificationSendInfo?.error ?? null}
                  context="invite"
                  isStaging={isStagingEnv}
                  onCheckVerification={refreshCurrentUser}
                  onVerified={async (verifiedUser) => {
                    setRegisteredPendingUser(verifiedUser);
                    if (isMemberInviteToken) {
                      setStep('auth');
                    }
                    setAuthSubmissionState('ready_to_claim');
                    persistDraftSnapshot({
                      step: isMemberInviteToken ? 'auth' : step,
                      authSubmissionState: 'ready_to_claim',
                      lastAuthError: null,
                    });
                    if (!isMemberInviteToken) {
                      await executeClaim(verifiedUser, resolvedProfileSnapshot);
                    }
                  }}
                  secondaryActionLabel="Usar otra cuenta o correo"
                  onSecondaryAction={() => handleSwitchAccount({ clearProfile: false })}
                />
              </div>
            )}

          {/* Paso 1: Perfil personal (Nombre, Apellido, Teléfono personal, Correo electrónico) */}
          {showStep1ProfileForm && (
            <form onSubmit={handleStep1ProfileSubmit} noValidate className="mt-4 space-y-3 text-left">
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                <div>
                  <label
                    htmlFor="invite-profile-firstname"
                    className="block text-xs font-bold text-[#374151] mb-1"
                  >
                    Nombre
                  </label>
                  <div className="relative">
                    <UserIcon className="w-4 h-4 text-[#9CA3AF] absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
                    <input
                      id="invite-profile-firstname"
                      type="text"
                      autoComplete="given-name"
                      value={firstName}
                      onChange={(e) => {
                        setFirstName(e.target.value);
                        if (profileErrors.firstName) {
                          setProfileErrors((p) => ({ ...p, firstName: undefined }));
                        }
                        persistDraftSnapshot({ step: 'profile', firstName: e.target.value });
                      }}
                      placeholder="Ej: Lucas"
                      disabled={isClaiming}
                      className="w-full min-h-[44px] pl-9 pr-3 py-2 rounded-2xl border border-[#D5DAE2] bg-[#F9FAFB] text-sm text-[#111827] placeholder:text-[#9CA3AF] focus:outline-none focus:ring-2 focus:ring-[#129D44]/35 focus:border-[#129D44]"
                    />
                  </div>
                  {profileErrors.firstName && (
                    <p className="text-[11px] text-red-600 mt-1 font-medium">
                      {profileErrors.firstName}
                    </p>
                  )}
                </div>

                <div>
                  <label
                    htmlFor="invite-profile-lastname"
                    className="block text-xs font-bold text-[#374151] mb-1"
                  >
                    Apellido
                  </label>
                  <input
                    id="invite-profile-lastname"
                    type="text"
                    autoComplete="family-name"
                    value={lastName}
                    onChange={(e) => {
                      setLastName(e.target.value);
                      if (profileErrors.lastName) {
                        setProfileErrors((p) => ({ ...p, lastName: undefined }));
                      }
                      persistDraftSnapshot({ step: 'profile', lastName: e.target.value });
                    }}
                    placeholder="Ej: Gómez"
                    disabled={isClaiming}
                    className="w-full min-h-[44px] px-3.5 py-2 rounded-2xl border border-[#D5DAE2] bg-[#F9FAFB] text-sm text-[#111827] placeholder:text-[#9CA3AF] focus:outline-none focus:ring-2 focus:ring-[#129D44]/35 focus:border-[#129D44]"
                  />
                  {profileErrors.lastName && (
                    <p className="text-[11px] text-red-600 mt-1 font-medium">
                      {profileErrors.lastName}
                    </p>
                  )}
                </div>
              </div>

              <div>
                <label
                  htmlFor="invite-profile-phone"
                  className="block text-xs font-bold text-[#374151] mb-1"
                >
                  Teléfono personal
                </label>
                <PhoneInput
                  id="invite-profile-phone"
                  variant="invite"
                  value={phone}
                  countryCode={phoneCountryCode || null}
                  complexContext={inviteComplexContext}
                  disabled={isClaiming}
                  isHistoricalValue={Boolean(user && (collaboratorData?.phone || '').trim())}
                  historicalDirty={
                    Boolean(user && (collaboratorData?.phone || '').trim()) &&
                    phone.trim() !== (collaboratorData?.phone || '').trim()
                  }
                  onChange={(nextValue, meta) => {
                    setPhone(nextValue);
                    if (meta.countryCode) {
                      setPhoneCountryCode(meta.countryCode);
                    }
                    if (profileErrors.phone) {
                      setProfileErrors((p) => ({ ...p, phone: undefined }));
                    }
                    persistDraftSnapshot({
                      step: 'profile',
                      phone: nextValue,
                      ...(meta.countryCode
                        ? { phoneCountryCode: meta.countryCode }
                        : {}),
                    });
                  }}
                  onCountryChange={(nextCountryCode) => {
                    setPhoneCountryCode(nextCountryCode);
                    if (profileErrors.phone) {
                      setProfileErrors((p) => ({ ...p, phone: undefined }));
                    }
                    persistDraftSnapshot({ step: 'profile', phoneCountryCode: nextCountryCode });
                  }}
                  error={profileErrors.phone || null}
                />
                {!profileErrors.phone && (
                  <p className="text-[11px] text-gray-400 mt-1">
                    Se guarda únicamente en tu perfil personal, sin modificar los datos del complejo.
                  </p>
                )}
              </div>

              <div>
                <label
                  htmlFor="invite-profile-email"
                  className="block text-xs font-bold text-[#374151] mb-1"
                >
                  Correo electrónico
                </label>
                <div className="relative">
                  <Mail className="w-4 h-4 text-[#9CA3AF] absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
                  <input
                    id="invite-profile-email"
                    type="email"
                    inputMode="email"
                    autoComplete="email"
                    value={isEmailLockedForSignedInUser ? (user?.email || email) : email}
                    readOnly={isEmailLockedForSignedInUser}
                    onChange={(e) => {
                      if (isEmailLockedForSignedInUser) return;
                      hasUserEnteredProfileRef.current = true;
                      setEmail(e.target.value);
                      if (profileErrors.email) {
                        setProfileErrors((p) => ({ ...p, email: undefined }));
                      }
                      persistDraftSnapshot({ step: 'profile', email: e.target.value });
                    }}
                    placeholder="tu@correo.com"
                    disabled={isClaiming}
                    className={
                      isEmailLockedForSignedInUser
                        ? 'w-full min-h-[44px] pl-9 pr-3.5 py-2 rounded-2xl border border-[#E5E7EB] bg-gray-100 text-sm text-[#4B5563] cursor-not-allowed'
                        : 'w-full min-h-[44px] pl-9 pr-3.5 py-2 rounded-2xl border border-[#D5DAE2] bg-[#F9FAFB] text-sm text-[#111827] placeholder:text-[#9CA3AF] focus:outline-none focus:ring-2 focus:ring-[#129D44]/35 focus:border-[#129D44]'
                    }
                  />
                </div>
                {profileErrors.email && (
                  <p className="text-[11px] text-red-600 mt-1 font-medium">{profileErrors.email}</p>
                )}
              </div>

              <button
                type="submit"
                data-invite-action="submit-invite-profile"
                disabled={isClaiming}
                className="rounded-full w-full min-h-[48px] px-5 bg-[#129D44] hover:bg-[#0F8639] active:scale-[0.99] text-white text-sm font-bold flex items-center justify-center gap-2 shadow-md shadow-[#129D44]/20 transition-all cursor-pointer disabled:opacity-60"
              >
                {isClaiming ? (
                  <>
                    <Loader2 size={17} className="animate-spin shrink-0" />
                    <span>Uniendo al equipo...</span>
                  </>
                ) : user && user.emailVerified === true ? (
                  <span>Confirmar y unirme al equipo</span>
                ) : (
                  <span>Continuar</span>
                )}
              </button>

              {effectiveUser && (
                <div className="flex items-center justify-between px-1 pt-1 text-[11px] text-[#6B7280]">
                  <span className="truncate max-w-[220px]">
                    Sesión: <strong className="text-[#374151]">{effectiveUser.email}</strong>
                  </span>
                  <button
                    type="button"
                    disabled={isClaiming}
                    onClick={() => void handleSwitchAccount({ clearProfile: true })}
                    className="text-[#129D44] font-semibold hover:underline cursor-pointer shrink-0"
                  >
                    Cambiar cuenta
                  </button>
                </div>
              )}
            </form>
          )}

          {/* Reintento manual si falló el reclamo con usuario ya autenticado y sin conflicto */}
          {!loadingValidation &&
            !isInvalidToken &&
            !claimSuccess &&
            !hasIdentityEmailMismatch &&
            !isUnverifiedSession &&
            !showStep1ProfileForm &&
            verifiedClaimTargetUser &&
            !isClaiming &&
            claimError && (
              <div className="mt-4 space-y-2.5">
                <button
                  type="button"
                  data-invite-action="retry-claim"
                  onClick={() =>
                    void executeClaim(verifiedClaimTargetUser, {
                      ...resolvedProfileSnapshot,
                      phoneCountryCode: phoneCountryCode || undefined,
                    })
                  }
                  className="rounded-full w-full min-h-[48px] px-5 bg-[#129D44] hover:bg-[#0F8639] text-white text-sm font-bold flex items-center justify-center gap-2 transition-all cursor-pointer"
                >
                  <RefreshCw size={16} />
                  <span>Reintentar vinculación</span>
                </button>
                <button
                  type="button"
                  onClick={() => void handleSwitchAccount({ clearProfile: false })}
                  className="w-full py-2.5 text-xs font-semibold text-gray-500 hover:text-gray-800 cursor-pointer"
                >
                  Cambiar cuenta
                </button>
              </div>
            )}

          {/* Paso 2: Autenticación sin duplicar nombre, apellido ni teléfono */}
          {showStep2AuthPanel && (
            <div className="mt-4 space-y-3">
              {isMemberInviteToken && (
                <div
                  data-invite-summary="personal-profile"
                  className="p-3 rounded-2xl border border-[#E5E7EB] bg-[#F9FAFB] flex items-center justify-between gap-2 text-left"
                >
                  <div className="min-w-0 flex-1 space-y-0.5">
                    <div className="text-xs font-bold text-[#111827] truncate">
                      {formatPersonFullName(firstName, lastName)}
                    </div>
                    <div className="text-[11px] text-[#4B5563] truncate">
                      {email} · {phone}
                    </div>
                  </div>
                  <button
                    type="button"
                    data-invite-action="edit-invite-profile"
                    disabled={isSigningIn || isRegistering || isClaiming}
                    onClick={handleEditProfileFromStep2}
                    className="shrink-0 inline-flex items-center gap-1 text-[11px] font-bold text-[#129D44] hover:underline cursor-pointer disabled:opacity-50"
                  >
                    <Pencil size={12} />
                    <span>Editar mis datos</span>
                  </button>
                </div>
              )}

              {authPanelMode === 'options' && (
                <div className="space-y-2.5">
                  <button
                    type="button"
                    data-invite-action="google-signin"
                    disabled={isSigningIn || isClaiming}
                    onClick={() => void handleGoogleSignIn()}
                    style={{ backgroundColor: '#FFFFFF' }}
                    className="rounded-full w-full h-[48px] sm:h-[50px] !bg-[#FFFFFF] border border-[#D9DEE7] flex items-center justify-center gap-[10px] cursor-pointer hover:bg-gray-50 active:scale-[0.99] transition-all disabled:opacity-50"
                  >
                    {isSigningIn ? (
                      <>
                        <Loader2 size={18} className="animate-spin text-gray-500" />
                        <span className="text-[14px] font-semibold text-gray-700">
                          Conectando con Google...
                        </span>
                      </>
                    ) : (
                      <>
                        <GoogleIcon />
                        <span className="text-[14px] sm:text-[14.5px] font-normal !text-[#1A1A1A]">
                          <span>Continuar con </span>
                          <span className="font-bold !text-[#1A1A1A]">Google</span>
                        </span>
                      </>
                    )}
                  </button>

                  <button
                    type="button"
                    data-invite-action="open-email-register"
                    onClick={() => {
                      setClaimError(null);
                      setEmailInUseSuggestion(null);
                      setRegisterAuthErrors({});
                      setRegisterEmail(email);
                      setAuthMethod('email_password');
                      setAuthPanelMode('register');
                      persistDraftSnapshot({
                        step: isMemberInviteToken ? 'auth' : step,
                        authMethod: 'email_password',
                      });
                    }}
                    className="rounded-full w-full h-[48px] sm:h-[50px] bg-[#129D44] hover:bg-[#0F8639] active:scale-[0.99] text-white text-[14px] font-bold flex items-center justify-center gap-2 shadow-md shadow-[#129D44]/20 transition-all cursor-pointer"
                  >
                    <Mail size={16} />
                    <span>Crear cuenta con correo y contraseña</span>
                  </button>

                  <button
                    type="button"
                    data-invite-action="open-email-login"
                    onClick={() => {
                      setClaimError(null);
                      setEmailInUseSuggestion(null);
                      setAuthMethod('email_password');
                      setAuthPanelMode('login');
                      persistDraftSnapshot({
                        step: isMemberInviteToken ? 'auth' : step,
                        authMethod: 'email_password',
                      });
                    }}
                    className="rounded-full w-full h-[44px] bg-[#F3F4F6] hover:bg-[#E5E7EB] text-[#374151] text-[13px] font-semibold flex items-center justify-center transition-colors cursor-pointer"
                  >
                    Ya tengo cuenta · Ingresar con correo
                  </button>
                </div>
              )}

              {authPanelMode === 'register' && (
                <form onSubmit={handleRegisterSubmit} noValidate className="space-y-3 text-left">
                  <div className="flex items-center justify-between pb-0.5">
                    <button
                      type="button"
                      disabled={isRegistering}
                      onClick={() => {
                        setClaimError(null);
                        setRegisterAuthErrors({});
                        setAuthPanelMode('options');
                      }}
                      className="inline-flex items-center gap-1.5 text-xs font-semibold text-[#4B5563] hover:text-[#111827] cursor-pointer"
                    >
                      <ArrowLeft className="w-4 h-4" />
                      <span>Elegir otro método</span>
                    </button>
                    <button
                      type="button"
                      disabled={isRegistering}
                      onClick={() => {
                        setClaimError(null);
                        setRegisterAuthErrors({});
                        setAuthPanelMode('login');
                      }}
                      className="text-xs font-semibold text-[#129D44] hover:underline cursor-pointer"
                    >
                      Ya tengo cuenta
                    </button>
                  </div>

                  <div>
                    <label
                      htmlFor="invite-reg-email"
                      className="block text-xs font-bold text-[#374151] mb-1"
                    >
                      Correo electrónico
                    </label>
                    <div className="relative">
                      <Mail className="w-4 h-4 text-[#9CA3AF] absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
                      <input
                        id="invite-reg-email"
                        type="email"
                        inputMode="email"
                        autoComplete="email"
                        value={registerEmail}
                        onChange={(e) => {
                          setRegisterEmail(e.target.value);
                          if (registerAuthErrors.email) {
                            setRegisterAuthErrors((p) => ({ ...p, email: undefined }));
                          }
                          if (claimError) setClaimError(null);
                        }}
                        placeholder="tu@correo.com"
                        disabled={isRegistering}
                        className="w-full min-h-[44px] pl-9 pr-3.5 py-2 rounded-2xl border border-[#D5DAE2] bg-[#F9FAFB] text-sm text-[#111827] placeholder:text-[#9CA3AF] focus:outline-none focus:ring-2 focus:ring-[#129D44]/35 focus:border-[#129D44]"
                      />
                    </div>
                    {registerAuthErrors.email && (
                      <div className="mt-1 space-y-1">
                        <p className="text-[11px] text-red-600 font-medium">
                          {registerAuthErrors.email}
                        </p>
                        {(hasRegisterEmailMismatch || registerAuthErrors.email.includes('Mis datos')) &&
                          isMemberInviteToken && (
                            <button
                              type="button"
                              onClick={handleEditProfileFromStep2}
                              className="text-[11px] font-bold text-[#129D44] underline cursor-pointer"
                            >
                              Editar correo en mi perfil
                            </button>
                          )}
                      </div>
                    )}
                  </div>

                  <div>
                    <label
                      htmlFor="invite-reg-password"
                      className="block text-xs font-bold text-[#374151] mb-1"
                    >
                      Contraseña
                    </label>
                    <div className="relative">
                      <Lock className="w-4 h-4 text-[#9CA3AF] absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
                      <input
                        id="invite-reg-password"
                        type={showPassword ? 'text' : 'password'}
                        autoComplete="new-password"
                        value={password}
                        onChange={(e) => {
                          setPassword(e.target.value);
                          if (registerAuthErrors.password) {
                            setRegisterAuthErrors((p) => ({ ...p, password: undefined }));
                          }
                        }}
                        placeholder="Mínimo 8 caracteres (letras y números)"
                        disabled={isRegistering}
                        className="w-full min-h-[44px] pl-9 pr-10 py-2 rounded-2xl border border-[#D5DAE2] bg-[#F9FAFB] text-sm text-[#111827] placeholder:text-[#9CA3AF] focus:outline-none focus:ring-2 focus:ring-[#129D44]/35 focus:border-[#129D44]"
                      />
                      <button
                        type="button"
                        aria-label={showPassword ? 'Ocultar contraseña' : 'Mostrar contraseña'}
                        onClick={() => setShowPassword((prev) => !prev)}
                        className="absolute right-2.5 top-1/2 -translate-y-1/2 w-8 h-8 rounded-full flex items-center justify-center text-[#6B7280] hover:text-[#111827] cursor-pointer"
                      >
                        {showPassword ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                      </button>
                    </div>
                    {registerAuthErrors.password && (
                      <p className="text-[11px] text-red-600 mt-1 font-medium">
                        {registerAuthErrors.password}
                      </p>
                    )}
                  </div>

                  <div>
                    <label
                      htmlFor="invite-reg-confirm-password"
                      className="block text-xs font-bold text-[#374151] mb-1"
                    >
                      Confirmar contraseña
                    </label>
                    <div className="relative">
                      <Lock className="w-4 h-4 text-[#9CA3AF] absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
                      <input
                        id="invite-reg-confirm-password"
                        type={showConfirmPassword ? 'text' : 'password'}
                        autoComplete="new-password"
                        value={confirmPassword}
                        onChange={(e) => {
                          setConfirmPassword(e.target.value);
                          if (registerAuthErrors.confirmPassword) {
                            setRegisterAuthErrors((p) => ({ ...p, confirmPassword: undefined }));
                          }
                        }}
                        placeholder="Repetí tu contraseña"
                        disabled={isRegistering}
                        className="w-full min-h-[44px] pl-9 pr-10 py-2 rounded-2xl border border-[#D5DAE2] bg-[#F9FAFB] text-sm text-[#111827] placeholder:text-[#9CA3AF] focus:outline-none focus:ring-2 focus:ring-[#129D44]/35 focus:border-[#129D44]"
                      />
                      <button
                        type="button"
                        aria-label={
                          showConfirmPassword ? 'Ocultar confirmación' : 'Mostrar confirmación'
                        }
                        onClick={() => setShowConfirmPassword((prev) => !prev)}
                        className="absolute right-2.5 top-1/2 -translate-y-1/2 w-8 h-8 rounded-full flex items-center justify-center text-[#6B7280] hover:text-[#111827] cursor-pointer"
                      >
                        {showConfirmPassword ? (
                          <EyeOff className="w-4 h-4" />
                        ) : (
                          <Eye className="w-4 h-4" />
                        )}
                      </button>
                    </div>
                    {registerAuthErrors.confirmPassword && (
                      <p className="text-[11px] text-red-600 mt-1 font-medium">
                        {registerAuthErrors.confirmPassword}
                      </p>
                    )}
                  </div>

                  <button
                    type="submit"
                    data-invite-action="submit-email-register"
                    disabled={isRegistering}
                    className="rounded-full w-full min-h-[48px] px-5 bg-[#129D44] hover:bg-[#0F8639] active:scale-[0.99] text-white text-sm font-bold flex items-center justify-center gap-2 shadow-md shadow-[#129D44]/20 transition-all cursor-pointer disabled:opacity-60"
                  >
                    {isRegistering ? (
                      <>
                        <Loader2 size={17} className="animate-spin shrink-0" />
                        <span>Creando cuenta...</span>
                      </>
                    ) : (
                      <span>Crear cuenta y continuar</span>
                    )}
                  </button>
                </form>
              )}

              {authPanelMode === 'login' && (
                <EmailPasswordLoginForm
                  initialEmail={resetTargetEmail || email}
                  submitLabel="Ingresar y continuar"
                  backLabel="Volver a opciones"
                  authDepsOverride={authDepsOverride}
                  onBack={() => {
                    setClaimError(null);
                    setAuthPanelMode('options');
                  }}
                  onForgotPassword={(typedEmail) => {
                    const clean = typedEmail.trim();
                    setResetTargetEmail(clean || email);
                    setClaimError(null);
                    persistDraftSnapshot({
                      step: isMemberInviteToken ? 'auth' : step,
                      authMethod: 'email_password',
                      authSubmissionState: 'idle',
                    });
                    setAuthPanelMode('forgot_password');
                  }}
                  onBeforeSubmit={() => {
                    setClaimError(null);
                    setAuthMethod('email_password');
                    setAuthSubmissionState('email_login_in_flight');
                    persistDraftSnapshot({
                      step: isMemberInviteToken ? 'auth' : step,
                      authMethod: 'email_password',
                      authSubmissionState: 'email_login_in_flight',
                      lastAuthError: null,
                    });
                  }}
                  onError={() => {
                    setAuthSubmissionState('idle');
                    persistDraftSnapshot({
                      step: isMemberInviteToken ? 'auth' : step,
                      authSubmissionState: 'idle',
                    });
                  }}
                  onSuccess={(signedInUser) => {
                    if (
                      claimInFlightRef.current ||
                      claimedForSessionKeyRef.current === `${signedInUser.uid}::${token}`
                    ) {
                      return;
                    }
                    setAuthMethod('email_password');
                    const signedEmail = normalizeAuthEmail(signedInUser.email || '');
                    const expectedDeclared = normalizeAuthEmail(email);
                    const matchesDeclared =
                      !isMemberInviteToken || !expectedDeclared || signedEmail === expectedDeclared;

                    const nextState: InviteAuthSubmissionState = !matchesDeclared
                      ? 'idle'
                      : signedInUser.emailVerified === true
                        ? 'ready_to_claim'
                        : 'awaiting_email_verification';

                    setAuthSubmissionState(nextState);
                    persistDraftSnapshot({
                      step: isMemberInviteToken ? 'auth' : step,
                      email: isMemberInviteToken && email.trim() ? email : (signedInUser.email || email),
                      authMethod: 'email_password',
                      authSubmissionState: nextState,
                      lastAuthError: null,
                    });
                    setRegisteredPendingUser(signedInUser);
                  }}
                />
              )}

              {authPanelMode === 'forgot_password' && (
                <PasswordResetForm
                  initialEmail={resetTargetEmail || email}
                  authDepsOverride={authDepsOverride}
                  onBackToLogin={(typedEmail) => {
                    const clean = typedEmail.trim();
                    setResetTargetEmail(clean || email);
                    persistDraftSnapshot({
                      step: isMemberInviteToken ? 'auth' : step,
                      authMethod: 'email_password',
                      authSubmissionState: 'idle',
                    });
                    setAuthPanelMode('login');
                  }}
                />
              )}
            </div>
          )}

          {/* Bloque Legal Inferior */}
          <div className="mt-[16px] text-center text-[9.5px] sm:text-[10px] leading-[1.35] !text-[#A0A0A0]">
            <p>
              <span>Al continuar, tu cuenta quedará</span>
              <br />
              <span>vinculada con </span>
              <span className="font-bold !text-[#888888]">{displayComplexName || 'tu complejo'}</span>
              <span> y aceptás nuestros</span>
              <br />
              <button
                type="button"
                onClick={() => setLegalModal('terms')}
                className="font-bold italic !text-[#249F87] cursor-pointer bg-transparent border-0 p-0 inline hover:underline"
              >
                Términos y Condiciones
              </button>{' '}
              y{' '}
              <button
                type="button"
                onClick={() => setLegalModal('privacy')}
                className="font-bold italic !text-[#249F87] cursor-pointer bg-transparent border-0 p-0 inline hover:underline"
              >
                Políticas de Privacidad
              </button>
            </p>
          </div>
        </div>
      </div>

      {/* Modal de Términos / Privacidad */}
      {legalModal && (
        <div
          className="fixed inset-0 z-50 !bg-[#FFFFFF] flex flex-col p-6 overflow-y-auto"
          style={{ backgroundColor: '#FFFFFF' }}
        >
          <button
            type="button"
            onClick={() => setLegalModal(null)}
            className="absolute top-[22px] left-[20px] text-gray-800 p-1 cursor-pointer hover:opacity-75 transition-opacity"
            aria-label="Volver"
          >
            <ArrowLeft size={24} strokeWidth={2.2} />
          </button>
          <div className="pt-16 max-w-lg mx-auto w-full text-left">
            <h3 className="text-xl font-bold text-gray-900 mb-4">
              {legalModal === 'terms' ? 'Términos y Condiciones' : 'Políticas de Privacidad'}
            </h3>
            <div className="text-sm text-gray-600 leading-relaxed space-y-3">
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
