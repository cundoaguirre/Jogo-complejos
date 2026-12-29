import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { updateProfile, type User as FirebaseUser } from 'firebase/auth';
import {
  normalizePhoneCountryCode,
  resolveComplexPhoneCountryCode,
  resolveInitialPhoneCountry,
  toE164Phone,
} from '../../shared/phone';
import { useFirebase } from '../FirebaseContext';
import { APP_BRANDING } from '../../lib/appBranding';
import {
  claimSaasInvitation,
  validateSaasInvitation,
  type ClaimSaasInvitationOptions,
  type ClaimSaasInvitationResult,
  type InvitationValidationResult,
} from '../../lib/invitations';
import {
  consumeGoogleRedirectResult,
  registerWithEmailAndPassword,
  signInWithGoogleWithFallback,
  type AuthServiceDependencies,
  type EmailRegisterOutcome,
} from '../../lib/authService';
import { normalizeAuthEmail } from '../../lib/authValidation';
import {
  clearInviteDraft,
  loadInviteDraft,
  markInviteDraftCompleted,
  saveInviteDraft,
  type InviteAuthSubmissionState,
  type InviteDraftState,
  type InviteDraftStep,
} from '../../lib/inviteDraftStorage';
import type { OnboardingValidationErrors } from '../../lib/complexOnboarding';
import type { EnvironmentAccessStatus } from '../../lib/environmentAccess';
import type { CollaboratorProfile } from '../../types';
import {
  normalizeInviteFullNameToParts,
  resolveClaimProfileForVerifiedUser,
  resolveInviteIdentityState,
  validateMemberInviteProfileInput,
  type MemberAuthorizedComplexRef,
} from '../../lib/memberInviteIdentity';
import type { PhoneInputChangeMeta } from '../shared/PhoneInput';

export interface InviteSuccessMeta {
  role?: string;
  isMemberInvite?: boolean;
  memberDisplayName?: string;
}

export interface InviteFirebaseOverride {
  user?: FirebaseUser | null;
  collaboratorData?: CollaboratorProfile | null;
  activeComplex?: { id?: string | null; ownerUid?: string | null } | null;
  authorizedComplexes?: MemberAuthorizedComplexRef[] | null;
  environmentAccessStatus?: EnvironmentAccessStatus;
  hasAccess?: boolean;
  activeComplexId?: string | null;
  loading?: boolean;
  reloadCollaboratorData?: (preferredComplexId?: string) => Promise<void>;
  logout?: (options?: { preserveOnboardingDraft?: boolean } | unknown) => Promise<void>;
  refreshCurrentUser?: () => Promise<FirebaseUser | null>;
}

export interface UseInviteOnboardingParams {
  token: string;
  onSuccess: (complexId: string, complexName: string, meta?: InviteSuccessMeta) => void;
  onNavigateHome: () => void;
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

function resolveInitialDraftFullName(draft: InviteDraftState | null): string {
  if (!draft) return '';
  if (typeof draft.fullName === 'string' && draft.fullName.trim()) {
    return draft.fullName.trim().replace(/\s+/g, ' ');
  }
  return [draft.firstName?.trim(), draft.lastName?.trim()].filter(Boolean).join(' ').trim();
}

function hasValidInitialDraftProfile(draft: InviteDraftState | null): boolean {
  if (!draft) return false;
  return validateMemberInviteProfileInput({
    fullName: resolveInitialDraftFullName(draft),
    email: draft.email,
    phone: draft.phone,
    phoneCountryCode: draft.phoneCountryCode,
  }).isValid;
}

function resolveStepFromDraft(draft: InviteDraftState | null): InviteDraftStep {
  if (!draft) return 'profile';
  if (draft.step === 'auth' && hasValidInitialDraftProfile(draft)) return 'auth';
  if (draft.authSubmissionState !== 'idle' && hasValidInitialDraftProfile(draft)) return 'auth';
  return 'profile';
}

export function useInviteOnboardingController(params: UseInviteOnboardingParams) {
  const {
    token,
    onSuccess,
    onNavigateHome,
    isStagingOverride,
    firebaseOverride,
    authDepsOverride,
    validateFnOverride,
    claimFnOverride,
    onUpdateProfileOverride,
  } = params;

  const firebaseCtx = useFirebase();
  const user =
    firebaseOverride && 'user' in firebaseOverride ? (firebaseOverride.user ?? null) : firebaseCtx.user;
  const collaboratorData =
    firebaseOverride && 'collaboratorData' in firebaseOverride
      ? (firebaseOverride.collaboratorData ?? null)
      : firebaseCtx.collaboratorData;
  const activeComplex =
    firebaseOverride && 'activeComplex' in firebaseOverride
      ? (firebaseOverride.activeComplex ?? null)
      : firebaseCtx.activeComplex;
  const authorizedComplexes =
    firebaseOverride && 'authorizedComplexes' in firebaseOverride
      ? (firebaseOverride.authorizedComplexes ?? null)
      : firebaseCtx.authorizedComplexes;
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
  const [complexName, setComplexName] = useState<string>(initialDraft?.completedComplexName || '');

  // Campos del Paso 1 inicializados EXCLUSIVAMENTE desde el borrador de este token (nunca desde una sesión previa)
  const [fullName, setFullName] = useState<string>(() => resolveInitialDraftFullName(initialDraft));
  const [email, setEmail] = useState<string>(initialDraft?.email || '');
  const [phone, setPhone] = useState<string>(initialDraft?.phone || '');
  const [phoneCountryCode, setPhoneCountryCode] = useState<string>(
    initialDraft?.phoneCountryCode || ''
  );

  const [authSubmissionState, setAuthSubmissionState] = useState<InviteAuthSubmissionState>(
    initialDraft?.authSubmissionState || 'idle'
  );
  const [authMethod, setAuthMethod] = useState<'google' | 'email_password'>(
    initialDraft?.authMethod || 'google'
  );
  const [profileErrors, setProfileErrors] = useState<OnboardingValidationErrors>({});
  const [existingAccountEmail, setExistingAccountEmail] = useState<string | null>(null);
  const [registeredPendingUser, setRegisteredPendingUser] = useState<FirebaseUser | null>(null);
  const [verificationEmailMeta, setVerificationEmailMeta] = useState<{
    sent: boolean;
    error: string | null;
  }>({ sent: true, error: null });

  const [isSigningIn, setIsSigningIn] = useState(false);
  const [isClaiming, setIsClaiming] = useState(false);
  const [claimError, setClaimError] = useState<string | null>(initialDraft?.lastAuthError || null);
  const [claimSuccess, setClaimSuccess] = useState(false);
  const [pendingSuccessResult, setPendingSuccessResult] =
    useState<ClaimSaasInvitationResult | null>(null);
  const [accessResolutionTimeout, setAccessResolutionTimeout] = useState(false);

  const prevTokenRef = useRef(token);
  const validatedKeyRef = useRef<string | null>(null);
  const redirectCheckedRef = useRef(false);
  const claimInFlightRef = useRef(false);
  const claimedForSessionKeyRef = useRef<string | null>(null);
  const lastClaimedDisplayNameRef = useRef('');
  const onSuccessRef = useRef(onSuccess);
  onSuccessRef.current = onSuccess;

  const isMemberInviteToken = Boolean(
    token.trim().startsWith('member-') ||
      validation?.isMemberInvite ||
      (validation?.invitation?.role && validation.invitation.role !== 'owner')
  );

  const inviteComplexContext = useMemo(
    () => ({
      countryCode: validation?.complexCountryCode || '',
      country: validation?.complexCountry || '',
      timeZone: validation?.complexTimeZone || '',
    }),
    [validation?.complexCountry, validation?.complexCountryCode, validation?.complexTimeZone]
  );

  useEffect(() => {
    if (phoneCountryCode) return;
    const trimmedPhone = phone.trim();
    if (trimmedPhone.startsWith('+') || trimmedPhone.startsWith('00')) return;
    const resolvedFromComplex = resolveComplexPhoneCountryCode(inviteComplexContext);
    if (resolvedFromComplex) setPhoneCountryCode(resolvedFromComplex);
  }, [inviteComplexContext, phone, phoneCountryCode]);

  const persistDraftSnapshot = useCallback(
    (patch: Partial<InviteDraftState> = {}) => {
      const nextFullName = (patch.fullName ?? fullName).trim().replace(/\s+/g, ' ');
      const parts = normalizeInviteFullNameToParts(nextFullName);
      const nextPhoneCountry =
        'phoneCountryCode' in patch ? patch.phoneCountryCode : phoneCountryCode || undefined;

      saveInviteDraft({
        version: 1,
        token: token.trim(),
        step: patch.step ?? step,
        fullName: nextFullName,
        firstName: patch.firstName ?? parts.firstName,
        lastName: patch.lastName ?? parts.lastName,
        email: patch.email ?? email,
        phone: patch.phone ?? phone,
        ...(nextPhoneCountry ? { phoneCountryCode: nextPhoneCountry } : {}),
        authMethod: patch.authMethod ?? authMethod,
        authSubmissionState: patch.authSubmissionState ?? authSubmissionState,
        lastAuthError: 'lastAuthError' in patch ? (patch.lastAuthError ?? null) : null,
        updatedAtMs: Date.now(),
      });
    },
    [authMethod, authSubmissionState, email, fullName, phone, phoneCountryCode, step, token]
  );

  const latestRef = useRef({
    email,
    fullName,
    phone,
    phoneCountryCode,
    step,
    isMemberInviteToken,
    persistDraftSnapshot,
  });
  latestRef.current = {
    email,
    fullName,
    phone,
    phoneCountryCode,
    step,
    isMemberInviteToken,
    persistDraftSnapshot,
  };

  // Reinicio limpio al cambiar de token
  useEffect(() => {
    if (prevTokenRef.current === token) return;
    prevTokenRef.current = token;
    const nextDraft = loadInviteDraft(token);
    validatedKeyRef.current = null;
    redirectCheckedRef.current = false;
    claimInFlightRef.current = false;
    claimedForSessionKeyRef.current = null;
    lastClaimedDisplayNameRef.current = '';

    setStep(resolveStepFromDraft(nextDraft));
    setValidation(null);
    setLoadingValidation(!isStagingAwaitingAuth);
    setComplexName(nextDraft?.completedComplexName || '');
    setFullName(resolveInitialDraftFullName(nextDraft));
    setEmail(nextDraft?.email || '');
    setPhone(nextDraft?.phone || '');
    setPhoneCountryCode(nextDraft?.phoneCountryCode || '');
    setAuthSubmissionState(nextDraft?.authSubmissionState || 'idle');
    setAuthMethod(nextDraft?.authMethod || 'google');
    setProfileErrors({});
    setExistingAccountEmail(null);
    setRegisteredPendingUser(null);
    setVerificationEmailMeta({ sent: true, error: null });
    setClaimError(nextDraft?.lastAuthError || null);
    setClaimSuccess(false);
    setPendingSuccessResult(null);
    setAccessResolutionTimeout(false);
  }, [isStagingAwaitingAuth, token]);

  // Validación del token (0 lecturas en Staging mientras no haya usuario autorizado)
  useEffect(() => {
    if (isStagingAwaitingAuth) {
      validatedKeyRef.current = null;
      setLoadingValidation(false);
      setValidation(null);
      return;
    }

    const validationKey = `${token}::authorized`;
    if (validatedKeyRef.current === validationKey) return;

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
        if (res.complexName) setComplexName(res.complexName);
      } catch (err: any) {
        if (!isMounted) return;
        console.warn('[InviteView] Token pre-check error:', err);
        setValidation({
          valid: false,
          reason: 'error',
          errorMessage: err?.message || 'No se pudo verificar el enlace de invitación.',
        });
      } finally {
        if (isMounted) setLoadingValidation(false);
      }
    };

    void checkToken();
    return () => {
      isMounted = false;
    };
  }, [isStagingAwaitingAuth, token, validateFnOverride]);

  // Consumo único de Google Redirect (nunca pisa el correo declarado del invitado)
  useEffect(() => {
    if (redirectCheckedRef.current) return;
    redirectCheckedRef.current = true;
    let active = true;

    void consumeGoogleRedirectResult(authDepsOverride).then((outcome) => {
      if (!active) return;
      const latest = latestRef.current;
      if (outcome.status === 'signed_in') {
        const nextState: InviteAuthSubmissionState =
          outcome.user.emailVerified === true ? 'ready_to_claim' : 'awaiting_email_verification';
        setAuthMethod('google');
        setAuthSubmissionState(nextState);
        const nextStep: InviteDraftStep = latest.isMemberInviteToken ? 'auth' : latest.step;
        if (latest.isMemberInviteToken) setStep('auth');
        latest.persistDraftSnapshot({
          step: nextStep,
          authMethod: 'google',
          authSubmissionState: nextState,
          email: latest.email,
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

  const effectiveUser =
    user &&
    (!registeredPendingUser ||
      user.uid !== registeredPendingUser.uid ||
      (user.emailVerified === true && registeredPendingUser.emailVerified !== true))
      ? user
      : registeredPendingUser || user;

  // Resolución explícita de identidad (bloquea al propietario y a sesiones con otro correo)
  const identityStatus = useMemo(
    () =>
      resolveInviteIdentityState({
        token,
        isMemberInvite: isMemberInviteToken,
        declaredEmail: email,
        authenticatedUser: effectiveUser,
        collaboratorData,
        activeComplex,
        authorizedComplexes,
      }),
    [activeComplex, authorizedComplexes, collaboratorData, effectiveUser, email, isMemberInviteToken, token]
  );

  const step1Validation = useMemo(
    () =>
      validateMemberInviteProfileInput({
        fullName,
        email,
        phone,
        phoneCountryCode: phoneCountryCode || undefined,
        complexContext: inviteComplexContext,
      }),
    [email, fullName, inviteComplexContext, phone, phoneCountryCode]
  );

  const executeClaim = useCallback(
    async (targetUser: FirebaseUser) => {
      if (claimInFlightRef.current) return;
      const sessionKey = `${targetUser.uid}::${token}`;
      if (claimedForSessionKeyRef.current === sessionKey) return;

      const currentIdentity = resolveInviteIdentityState({
        token,
        isMemberInvite: isMemberInviteToken,
        declaredEmail: email,
        authenticatedUser: targetUser,
        collaboratorData,
        activeComplex,
        authorizedComplexes,
      });
      if (currentIdentity !== 'matched_verified') {
        return;
      }

      const resolvedProfile = resolveClaimProfileForVerifiedUser({
        formProfile: {
          fullName,
          email,
          phone,
          phoneCountryCode: phoneCountryCode || undefined,
        },
        identityStatus: currentIdentity,
        collaboratorData,
        authenticatedUser: targetUser,
      });

      if (isMemberInviteToken) {
        const recheck = validateMemberInviteProfileInput({
          fullName: resolvedProfile.fullName,
          email: resolvedProfile.email,
          phone: resolvedProfile.phone,
          phoneCountryCode: resolvedProfile.phoneCountryCode,
          complexContext: inviteComplexContext,
        });
        if (!recheck.isValid) {
          setProfileErrors(recheck.errors);
          setStep('profile');
          return;
        }
      }

      claimInFlightRef.current = true;
      setIsClaiming(true);
      setClaimError(null);
      setAccessResolutionTimeout(false);

      try {
        if (resolvedProfile.fullName && !(targetUser.displayName || '').trim()) {
          try {
            if (onUpdateProfileOverride) {
              await onUpdateProfileOverride(targetUser, { displayName: resolvedProfile.fullName });
            } else if (!authDepsOverride) {
              await updateProfile(targetUser, { displayName: resolvedProfile.fullName });
            }
          } catch {
            // El perfil personal se persiste igual en collaborators/{uid} y members/{uid}
          }
        }

        const resolvedCountry =
          normalizePhoneCountryCode(resolvedProfile.phoneCountryCode) ??
          resolveInitialPhoneCountry({
            existingPhone: resolvedProfile.phone,
            complexContext: inviteComplexContext,
          });
        const normalizedPhone = resolvedProfile.phone
          ? toE164Phone(resolvedProfile.phone, resolvedCountry) || resolvedProfile.phone
          : '';

        const claimFn = claimFnOverride || claimSaasInvitation;
        const result = await claimFn(token, targetUser, {
          knownInviteDocId: validation?.documentId,
          profile: {
            firstName: resolvedProfile.firstName,
            lastName: resolvedProfile.lastName,
            email: resolvedProfile.email,
            phone: normalizedPhone,
            ...(resolvedCountry ? { phoneCountryCode: resolvedCountry } : {}),
          },
          requireVerifiedEmail: true,
          environment: isStagingEnv ? 'staging' : 'production',
        });

        claimedForSessionKeyRef.current = sessionKey;
        lastClaimedDisplayNameRef.current = resolvedProfile.fullName;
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
        persistDraftSnapshot({ authSubmissionState: 'idle', lastAuthError: friendlyMsg });
        setAuthSubmissionState('idle');
      } finally {
        claimInFlightRef.current = false;
        setIsClaiming(false);
      }
    },
    [
      activeComplex,
      authDepsOverride,
      authorizedComplexes,
      claimFnOverride,
      collaboratorData,
      email,
      fullName,
      inviteComplexContext,
      isMemberInviteToken,
      isStagingEnv,
      onUpdateProfileOverride,
      persistDraftSnapshot,
      phone,
      phoneCountryCode,
      token,
      validation?.documentId,
    ]
  );

  // Disparo automático solo cuando la identidad coincide, está verificada, NO es el propietario y ya pasó al Paso 2
  const shouldAutoClaim = Boolean(
    effectiveUser &&
      identityStatus === 'matched_verified' &&
      !isStagingAwaitingAuth &&
      !loadingValidation &&
      validation?.valid &&
      !claimSuccess &&
      !pendingSuccessResult &&
      !isClaiming &&
      !claimError &&
      !isSigningIn &&
      (!isMemberInviteToken || step === 'auth')
  );

  useEffect(() => {
    if (!shouldAutoClaim || !effectiveUser) return;
    void executeClaim(effectiveUser);
  }, [effectiveUser, executeClaim, shouldAutoClaim]);

  // Esperar autorización real del nuevo complejo en FirebaseContext antes de abrir bienvenida
  useEffect(() => {
    if (!pendingSuccessResult) return;

    if (hasAccess && activeComplexId === pendingSuccessResult.complexId) {
      const timer = window.setTimeout(() => {
        clearInviteDraft();
        onSuccessRef.current(pendingSuccessResult.complexId, pendingSuccessResult.complexName, {
          role: pendingSuccessResult.role,
          isMemberInvite: pendingSuccessResult.isMemberInvite,
          memberDisplayName: lastClaimedDisplayNameRef.current || undefined,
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

  // Handlers de campos del Paso 1
  const handleChangeFullName = useCallback((value: string) => {
    setFullName(value);
    setProfileErrors((prev) => ({ ...prev, ownerName: undefined }));
  }, []);

  const handleChangePhone = useCallback((value: string, meta: PhoneInputChangeMeta) => {
    setPhone(value);
    if (meta.countryCode) setPhoneCountryCode(meta.countryCode);
    setProfileErrors((prev) => ({ ...prev, ownerPhone: undefined }));
  }, []);

  const handleChangePhoneCountry = useCallback((countryCode: string) => {
    setPhoneCountryCode(countryCode);
    setProfileErrors((prev) => ({ ...prev, ownerPhone: undefined }));
  }, []);

  const handleChangeEmail = useCallback((value: string) => {
    setEmail(value);
    setExistingAccountEmail(null);
    setProfileErrors((prev) => ({ ...prev, ownerEmail: undefined }));
  }, []);

  const handleAdvanceStep1 = useCallback(() => {
    const check = validateMemberInviteProfileInput({
      fullName,
      email,
      phone,
      phoneCountryCode: phoneCountryCode || undefined,
      complexContext: inviteComplexContext,
    });
    setProfileErrors(check.errors);
    if (!check.isValid) return;

    const cleanName = fullName.trim().replace(/\s+/g, ' ');
    const normalizedEmail = normalizeAuthEmail(email);
    const resolvedCountry =
      normalizePhoneCountryCode(phoneCountryCode) ??
      resolveInitialPhoneCountry({ existingPhone: phone, complexContext: inviteComplexContext });
    const normalizedPhone = toE164Phone(phone.trim(), resolvedCountry) || phone.trim();

    setFullName(cleanName);
    setEmail(normalizedEmail);
    setPhone(normalizedPhone);
    if (resolvedCountry) setPhoneCountryCode(resolvedCountry);
    setClaimError(null);
    setExistingAccountEmail(null);
    setStep('auth');

    const parts = normalizeInviteFullNameToParts(cleanName);
    persistDraftSnapshot({
      step: 'auth',
      fullName: cleanName,
      firstName: parts.firstName,
      lastName: parts.lastName,
      email: normalizedEmail,
      phone: normalizedPhone,
      ...(resolvedCountry ? { phoneCountryCode: resolvedCountry } : {}),
      authSubmissionState: 'idle',
      lastAuthError: null,
    });
  }, [email, fullName, inviteComplexContext, persistDraftSnapshot, phone, phoneCountryCode]);

  const handleEditProfile = useCallback(() => {
    setClaimError(null);
    setExistingAccountEmail(null);
    setStep('profile');
    persistDraftSnapshot({ step: 'profile', authSubmissionState: 'idle', lastAuthError: null });
  }, [persistDraftSnapshot]);

  const handleGoogleSignIn = useCallback(async () => {
    if (isSigningIn || isClaiming || loadingValidation) return;
    if (validation && !validation.valid) return;

    setClaimError(null);
    setExistingAccountEmail(null);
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
      if (outcome.status === 'redirecting') return;
      if (outcome.status === 'error') {
        setAuthSubmissionState('idle');
        setClaimError(outcome.error.message);
        persistDraftSnapshot({ authSubmissionState: 'idle', lastAuthError: outcome.error.message });
        return;
      }
      setRegisteredPendingUser(outcome.user);
      const nextState: InviteAuthSubmissionState =
        outcome.user.emailVerified === true ? 'ready_to_claim' : 'awaiting_email_verification';
      setAuthSubmissionState(nextState);
      persistDraftSnapshot({
        step: isMemberInviteToken ? 'auth' : step,
        authMethod: 'google',
        authSubmissionState: nextState,
        email,
        lastAuthError: null,
      });
    } finally {
      setIsSigningIn(false);
    }
  }, [authDepsOverride, email, isClaiming, isMemberInviteToken, isSigningIn, loadingValidation, persistDraftSnapshot, step, validation]);

  const registerWithEmailFn = useCallback(
    async (regParams: {
      email: string;
      password: string;
      confirmPassword: string;
      expectedEmail?: string;
      displayName?: string;
    }): Promise<EmailRegisterOutcome> => {
      return registerWithEmailAndPassword(
        {
          ...regParams,
          displayName: fullName.trim() || regParams.displayName,
        },
        authDepsOverride
      );
    },
    [authDepsOverride, fullName]
  );

  const handleBeforeCreateAccount = useCallback(() => {
    setClaimError(null);
    if (identityStatus === 'owner_blocked') {
      return false;
    }
    setAuthMethod('email_password');
    setAuthSubmissionState('email_register_in_flight');
    persistDraftSnapshot({
      step: 'auth',
      authMethod: 'email_password',
      authSubmissionState: 'email_register_in_flight',
      lastAuthError: null,
    });
    return true;
  }, [identityStatus, persistDraftSnapshot]);

  const handleRegisteredPendingVerification = useCallback(
    (payload: { user: FirebaseUser; verificationEmailSent: boolean; verificationError?: string | null }) => {
      setRegisteredPendingUser(payload.user);
      setVerificationEmailMeta({
        sent: payload.verificationEmailSent,
        error: payload.verificationError || null,
      });
      const nextState: InviteAuthSubmissionState =
        payload.user.emailVerified === true ? 'ready_to_claim' : 'awaiting_email_verification';
      setAuthSubmissionState(nextState);
      persistDraftSnapshot({
        step: 'auth',
        authMethod: 'email_password',
        authSubmissionState: nextState,
        lastAuthError: null,
      });
    },
    [persistDraftSnapshot]
  );

  const handleSignedInExistingUser = useCallback(
    (signedInUser: FirebaseUser) => {
      setExistingAccountEmail(null);
      setClaimError(null);
      setRegisteredPendingUser(signedInUser);
      const nextState: InviteAuthSubmissionState =
        signedInUser.emailVerified === true ? 'ready_to_claim' : 'awaiting_email_verification';
      setAuthSubmissionState(nextState);
      persistDraftSnapshot({
        step: 'auth',
        authMethod: 'email_password',
        authSubmissionState: nextState,
        lastAuthError: null,
      });
    },
    [persistDraftSnapshot]
  );

  const handleSwitchAccount = useCallback(
    async (options?: { clearProfile?: boolean }) => {
      const clearProfile = Boolean(options?.clearProfile);
      setClaimError(null);
      setExistingAccountEmail(null);
      setRegisteredPendingUser(null);
      setVerificationEmailMeta({ sent: true, error: null });
      claimedForSessionKeyRef.current = null;
      setAuthSubmissionState('idle');

      if (clearProfile) {
        setStep('profile');
        setFullName('');
        setEmail('');
        setPhone('');
        setPhoneCountryCode('');
        setProfileErrors({});
        clearInviteDraft();
      } else {
        persistDraftSnapshot({
          step: isMemberInviteToken ? 'auth' : step,
          authSubmissionState: 'idle',
          lastAuthError: null,
        });
      }

      await logout();
    },
    [isMemberInviteToken, logout, persistDraftSnapshot, step]
  );

  const handleCheckVerification = useCallback(async (): Promise<FirebaseUser | null> => {
    if (registeredPendingUser && typeof registeredPendingUser.reload === 'function') {
      await registeredPendingUser.reload();
      if (registeredPendingUser.emailVerified === true) {
        setRegisteredPendingUser(registeredPendingUser);
        return registeredPendingUser;
      }
    }
    const refreshed = await refreshCurrentUser();
    if (refreshed?.emailVerified === true) {
      setRegisteredPendingUser(refreshed);
    }
    return refreshed;
  }, [refreshCurrentUser, registeredPendingUser]);

  const handleBackHome = useCallback(() => {
    clearInviteDraft();
    onNavigateHome();
  }, [onNavigateHome]);

  const handleHeaderBack = useCallback(() => {
    if (isMemberInviteToken && step === 'auth' && !claimSuccess && !pendingSuccessResult) {
      handleEditProfile();
      return;
    }
    handleBackHome();
  }, [claimSuccess, handleBackHome, handleEditProfile, isMemberInviteToken, pendingSuccessResult, step]);

  const handleRetryAccess = useCallback(() => {
    setAccessResolutionTimeout(false);
    if (pendingSuccessResult?.complexId) {
      void reloadCollaboratorData(pendingSuccessResult.complexId);
    }
  }, [pendingSuccessResult?.complexId, reloadCollaboratorData]);

  const isInvalidToken = Boolean(!loadingValidation && validation && !validation.valid);
  const displayComplexName = validation?.complexName || complexName || '';
  const isOwnerBlocked = Boolean(
    !claimSuccess && !pendingSuccessResult && identityStatus === 'owner_blocked'
  );
  const isEmailMismatch = Boolean(
    !claimSuccess && !pendingSuccessResult && isMemberInviteToken && step === 'auth' && identityStatus === 'email_mismatch'
  );
  const pendingVerificationUser =
    !claimSuccess &&
    !pendingSuccessResult &&
    !isOwnerBlocked &&
    !isEmailMismatch &&
    (!isMemberInviteToken || step === 'auth') &&
    effectiveUser &&
    effectiveUser.emailVerified !== true
      ? effectiveUser
      : null;

  const canRetryClaim = Boolean(
    claimError &&
      !claimSuccess &&
      !pendingSuccessResult &&
      !isClaiming &&
      !isSigningIn &&
      !isStagingAwaitingAuth &&
      !loadingValidation &&
      validation?.valid &&
      effectiveUser &&
      effectiveUser.emailVerified === true &&
      identityStatus === 'matched_verified' &&
      (!isMemberInviteToken || step === 'auth')
  );

  const handleRetryClaim = useCallback(() => {
    if (!effectiveUser || effectiveUser.emailVerified !== true) return;
    if (identityStatus !== 'matched_verified') return;
    if (isStagingAwaitingAuth || loadingValidation || !validation?.valid) return;
    if (isMemberInviteToken && step !== 'auth') return;
    if (claimSuccess || pendingSuccessResult || isClaiming || isSigningIn) return;
    if (claimInFlightRef.current) return;
    const sessionKey = `${effectiveUser.uid}::${token}`;
    if (claimedForSessionKeyRef.current === sessionKey) return;

    setClaimError(null);
    void executeClaim(effectiveUser);
  }, [
    claimSuccess,
    effectiveUser,
    executeClaim,
    identityStatus,
    isClaiming,
    isMemberInviteToken,
    isSigningIn,
    isStagingAwaitingAuth,
    loadingValidation,
    pendingSuccessResult,
    step,
    token,
    validation?.valid,
  ]);

  return {
    step,
    isMemberInviteToken,
    isStagingEnv,
    loadingValidation,
    isInvalidToken,
    validation,
    displayComplexName,
    fullName,
    email,
    phone,
    phoneCountryCode,
    inviteComplexContext,
    profileErrors,
    isStep1Valid: step1Validation.isValid,
    claimError,
    claimSuccess,
    isClaiming,
    canRetryClaim,
    pendingSuccessResult,
    accessResolutionTimeout,
    isSigningIn,
    hasPendingAuthSubmission: authSubmissionState === 'google_in_flight',
    existingAccountEmail,
    pendingVerificationUser,
    verificationEmailMeta,
    effectiveUser,
    isOwnerBlocked,
    isEmailMismatch,
    registerWithEmailFn,
    handleChangeFullName,
    handleChangePhone,
    handleChangePhoneCountry,
    handleChangeEmail,
    handleAdvanceStep1,
    handleEditProfile,
    handleGoogleSignIn,
    handleBeforeCreateAccount,
    handleRegisteredPendingVerification,
    handleSignedInExistingUser,
    handleSwitchAccount,
    handleCheckVerification,
    handleBackHome,
    handleHeaderBack,
    handleRetryAccess,
    handleRetryClaim,
    setClaimError,
    setExistingAccountEmail,
    setAuthSubmissionState,
  };
}
