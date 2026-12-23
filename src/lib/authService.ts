import {
  applyActionCode,
  confirmPasswordReset,
  createUserWithEmailAndPassword,
  getAdditionalUserInfo,
  getRedirectResult,
  reload,
  sendEmailVerification,
  sendPasswordResetEmail,
  signInWithEmailAndPassword,
  signInWithPopup,
  signInWithRedirect,
  signOut,
  updateProfile,
  verifyPasswordResetCode,
  type ActionCodeSettings,
  type Auth,
  type GoogleAuthProvider,
  type User as FirebaseUser,
  type UserCredential,
} from 'firebase/auth';
import { auth as defaultAuth, googleProvider as defaultGoogleProvider } from './firebase';
import {
  mapFirebaseAuthError,
  normalizeAuthEmail,
  validateAuthEmail,
  validateEmailPasswordLogin,
  validateEmailPasswordRegistration,
  validatePasswordResetConfirmation,
  type EmailPasswordLoginInput,
  type EmailPasswordRegisterInput,
  type MappedAuthError,
  type PasswordResetConfirmInput,
} from './authValidation';

export type GoogleAuthEntrySource = 'landing' | 'onboarding' | 'access_denied' | 'invite';

export const GOOGLE_REDIRECT_STATE_KEY = 'jogo_google_redirect_state_v1';
export const GOOGLE_REDIRECT_TTL_MS = 10 * 60 * 1000;
export const GOOGLE_REDIRECT_COOLDOWN_MS = 15 * 1000;

interface StoredRedirectState {
  source: GoogleAuthEntrySource;
  initiatedAtMs: number;
}

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export interface AuthServiceDependencies {
  auth: Auth;
  googleProvider: GoogleAuthProvider;
  signInWithPopupFn: typeof signInWithPopup;
  signInWithRedirectFn: typeof signInWithRedirect;
  getRedirectResultFn: typeof getRedirectResult;
  createUserWithEmailAndPasswordFn: typeof createUserWithEmailAndPassword;
  signInWithEmailAndPasswordFn: typeof signInWithEmailAndPassword;
  sendPasswordResetEmailFn: typeof sendPasswordResetEmail;
  verifyPasswordResetCodeFn: typeof verifyPasswordResetCode;
  confirmPasswordResetFn: typeof confirmPasswordReset;
  applyActionCodeFn: typeof applyActionCode;
  sendEmailVerificationFn: typeof sendEmailVerification;
  updateProfileFn: typeof updateProfile;
  reloadFn: typeof reload;
  signOutFn: typeof signOut;
  storage?: StorageLike | null;
  isIframe?: () => boolean;
  getActionOrigin?: () => string | null;
  nowMs?: () => number;
}

export type GoogleSignInOutcome =
  | { status: 'signed_in'; user: FirebaseUser; isNewUser?: boolean }
  | { status: 'redirecting'; source: GoogleAuthEntrySource }
  | { status: 'error'; error: MappedAuthError };

export type GoogleRedirectConsumptionOutcome =
  | { status: 'none' }
  | { status: 'signed_in'; user: FirebaseUser; source: GoogleAuthEntrySource | null; isNewUser?: boolean }
  | { status: 'error'; error: MappedAuthError; source: GoogleAuthEntrySource | null };

export type EmailRegisterOutcome =
  | {
      status: 'verification_pending';
      user: FirebaseUser;
      verificationEmailSent: boolean;
      usedActionCodeSettings?: boolean;
      verificationError?: MappedAuthError;
    }
  | { status: 'error'; error: MappedAuthError };

export type EmailLoginOutcome =
  | { status: 'signed_in'; user: FirebaseUser }
  | { status: 'error'; error: MappedAuthError };

export type PasswordResetOutcome =
  | { status: 'sent'; message: string; usedActionCodeSettings?: boolean }
  | { status: 'error'; error: MappedAuthError };

export type PasswordResetCodeVerifyOutcome =
  | { status: 'valid'; email: string }
  | { status: 'error'; error: MappedAuthError };

export type PasswordResetConfirmOutcome =
  | { status: 'confirmed' }
  | { status: 'error'; error: MappedAuthError };

export type EmailVerificationActionOutcome =
  | { status: 'verified' }
  | { status: 'error'; error: MappedAuthError };

export type VerificationRefreshOutcome =
  | { status: 'verified'; user: FirebaseUser }
  | { status: 'pending'; user: FirebaseUser }
  | { status: 'unauthenticated' }
  | { status: 'error'; error: MappedAuthError };

export type ResendVerificationOutcome =
  | { status: 'sent'; message: string; usedActionCodeSettings?: boolean }
  | { status: 'already_verified' }
  | { status: 'error'; error: MappedAuthError };

function getDefaultSessionStorage(): StorageLike | null {
  if (typeof window === 'undefined') return null;
  try {
    return window.sessionStorage || null;
  } catch {
    return null;
  }
}

function defaultIsIframe(): boolean {
  if (typeof window === 'undefined') return false;
  try {
    return window.self !== window.top;
  } catch {
    return true;
  }
}

function defaultGetActionOrigin(): string | null {
  if (typeof window === 'undefined') return null;
  try {
    const origin = String(window.location?.origin || '').trim();
    return /^https?:\/\//i.test(origin) ? origin : null;
  } catch {
    return null;
  }
}

export function buildAuthActionCodeSettings(
  origin?: string | null
): ActionCodeSettings | undefined {
  const cleanOrigin = String(origin ?? defaultGetActionOrigin() ?? '')
    .trim()
    .replace(/\/+$/, '');
  if (!cleanOrigin || !/^https?:\/\//i.test(cleanOrigin)) {
    return undefined;
  }
  return {
    url: `${cleanOrigin}/auth/action`,
    handleCodeInApp: true,
  };
}

export function buildPasswordResetActionCodeSettings(
  origin?: string | null
): ActionCodeSettings | undefined {
  return buildAuthActionCodeSettings(origin);
}

async function sendVerificationEmailWithFallback(
  targetUser: FirebaseUser,
  deps: AuthServiceDependencies
): Promise<{ usedActionCodeSettings: boolean }> {
  const origin = deps.getActionOrigin ? deps.getActionOrigin() : null;
  const actionCodeSettings = buildAuthActionCodeSettings(origin);

  const sendWithOptionalSettings = async (settings?: ActionCodeSettings) => {
    try {
      deps.auth.languageCode = 'es';
    } catch {}
    if (settings) {
      await deps.sendEmailVerificationFn(targetUser, settings);
      return true;
    }
    await deps.sendEmailVerificationFn(targetUser);
    return false;
  };

  try {
    const usedActionCodeSettings = await sendWithOptionalSettings(actionCodeSettings);
    return { usedActionCodeSettings };
  } catch (err: unknown) {
    const mapped = mapFirebaseAuthError(err);
    if (
      actionCodeSettings &&
      (mapped.code === 'auth/unauthorized-continue-uri' ||
        mapped.code === 'auth/invalid-continue-uri')
    ) {
      console.warn(
        '[Auth] El dominio actual no está autorizado como continueUrl para verificación; usando enlace por defecto.'
      );
      await sendWithOptionalSettings(undefined);
      return { usedActionCodeSettings: false };
    }
    throw err;
  }
}

function resolveDeps(overrides?: Partial<AuthServiceDependencies>): AuthServiceDependencies {
  return {
    auth: defaultAuth,
    googleProvider: defaultGoogleProvider,
    signInWithPopupFn: signInWithPopup,
    signInWithRedirectFn: signInWithRedirect,
    getRedirectResultFn: getRedirectResult,
    createUserWithEmailAndPasswordFn: createUserWithEmailAndPassword,
    signInWithEmailAndPasswordFn: signInWithEmailAndPassword,
    sendPasswordResetEmailFn: sendPasswordResetEmail,
    verifyPasswordResetCodeFn: verifyPasswordResetCode,
    confirmPasswordResetFn: confirmPasswordReset,
    applyActionCodeFn: applyActionCode,
    sendEmailVerificationFn: sendEmailVerification,
    updateProfileFn: updateProfile,
    reloadFn: reload,
    signOutFn: signOut,
    storage: getDefaultSessionStorage(),
    isIframe: defaultIsIframe,
    getActionOrigin: defaultGetActionOrigin,
    nowMs: () => Date.now(),
    ...overrides,
  };
}

function readRedirectState(storage: StorageLike | null | undefined, nowMs: number): StoredRedirectState | null {
  if (!storage) return null;
  try {
    const raw = storage.getItem(GOOGLE_REDIRECT_STATE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<StoredRedirectState>;
    if (!parsed || typeof parsed.initiatedAtMs !== 'number') return null;
    if (nowMs - parsed.initiatedAtMs > GOOGLE_REDIRECT_TTL_MS) {
      storage.removeItem(GOOGLE_REDIRECT_STATE_KEY);
      return null;
    }
    const source: GoogleAuthEntrySource =
      parsed.source === 'landing' ||
      parsed.source === 'onboarding' ||
      parsed.source === 'access_denied' ||
      parsed.source === 'invite'
        ? parsed.source
        : 'landing';
    return { source, initiatedAtMs: parsed.initiatedAtMs };
  } catch {
    return null;
  }
}

function writeRedirectState(
  storage: StorageLike | null | undefined,
  source: GoogleAuthEntrySource,
  nowMs: number
): void {
  if (!storage) return;
  try {
    storage.setItem(
      GOOGLE_REDIRECT_STATE_KEY,
      JSON.stringify({ source, initiatedAtMs: nowMs } satisfies StoredRedirectState)
    );
  } catch {}
}

function clearRedirectState(storage: StorageLike | null | undefined): void {
  if (!storage) return;
  try {
    storage.removeItem(GOOGLE_REDIRECT_STATE_KEY);
  } catch {}
}

function extractIsNewUser(credential: UserCredential | null | undefined): boolean | undefined {
  if (!credential) return undefined;
  try {
    const info = getAdditionalUserInfo(credential);
    return typeof info?.isNewUser === 'boolean' ? info.isNewUser : undefined;
  } catch {
    return undefined;
  }
}

export async function signInWithGoogleWithFallback(
  source: GoogleAuthEntrySource = 'landing',
  overrides?: Partial<AuthServiceDependencies>
): Promise<GoogleSignInOutcome> {
  const deps = resolveDeps(overrides);
  const now = deps.nowMs ? deps.nowMs() : Date.now();

  try {
    deps.googleProvider.setCustomParameters({ prompt: 'select_account' });
    const credential = await deps.signInWithPopupFn(deps.auth, deps.googleProvider);
    clearRedirectState(deps.storage);
    const isNewUser = extractIsNewUser(credential);
    return {
      status: 'signed_in',
      user: credential.user,
      ...(typeof isNewUser === 'boolean' ? { isNewUser } : {}),
    };
  } catch (err: unknown) {
    const mapped = mapFirebaseAuthError(err);
    const shouldTryRedirect =
      mapped.code === 'auth/popup-blocked' ||
      mapped.code === 'auth/operation-not-supported-in-this-environment';

    if (shouldTryRedirect) {
      const inIframe = deps.isIframe ? deps.isIframe() : false;
      if (inIframe) {
        return {
          status: 'error',
          error: {
            code: mapped.code,
            category: 'iframe_redirect_unsupported',
            message:
              'La ventana emergente de Google fue bloqueada dentro de esta vista embebida y la redirección directa no está soportada en iframes. Habilitá ventanas emergentes o abrí Jogo en una pestaña nueva.',
            canRetry: true,
          },
        };
      }

      const previousRedirect = readRedirectState(deps.storage, now);
      if (previousRedirect && now - previousRedirect.initiatedAtMs < GOOGLE_REDIRECT_COOLDOWN_MS) {
        return {
          status: 'error',
          error: {
            code: mapped.code,
            category: 'popup_blocked',
            message:
              'No pudimos completar la redirección con Google en este navegador. Permití ventanas emergentes o probá desde Chrome o Safari.',
            canRetry: true,
          },
        };
      }

      try {
        writeRedirectState(deps.storage, source, now);
        await deps.signInWithRedirectFn(deps.auth, deps.googleProvider);
        return { status: 'redirecting', source };
      } catch (redirectErr: unknown) {
        clearRedirectState(deps.storage);
        return { status: 'error', error: mapFirebaseAuthError(redirectErr) };
      }
    }

    return { status: 'error', error: mapped };
  }
}

let inFlightDefaultRedirectPromise: Promise<GoogleRedirectConsumptionOutcome> | null = null;
let consumedDefaultRedirectOutcome: GoogleRedirectConsumptionOutcome | null = null;

export function resetRedirectConsumptionCacheForTests(): void {
  inFlightDefaultRedirectPromise = null;
  consumedDefaultRedirectOutcome = null;
}

export async function consumeGoogleRedirectResult(
  overrides?: Partial<AuthServiceDependencies>
): Promise<GoogleRedirectConsumptionOutcome> {
  const isDefaultCall = !overrides;
  if (isDefaultCall) {
    if (consumedDefaultRedirectOutcome) {
      return consumedDefaultRedirectOutcome;
    }
    if (inFlightDefaultRedirectPromise) {
      return inFlightDefaultRedirectPromise;
    }
  }

  const run = async (): Promise<GoogleRedirectConsumptionOutcome> => {
    const deps = resolveDeps(overrides);
    const now = deps.nowMs ? deps.nowMs() : Date.now();
    const pendingState = readRedirectState(deps.storage, now);

    try {
      const result: UserCredential | null = await deps.getRedirectResultFn(deps.auth);
      clearRedirectState(deps.storage);
      if (!result?.user) {
        return { status: 'none' };
      }
      const isNewUser = extractIsNewUser(result);
      return {
        status: 'signed_in',
        user: result.user,
        source: pendingState?.source || null,
        ...(typeof isNewUser === 'boolean' ? { isNewUser } : {}),
      };
    } catch (err: unknown) {
      clearRedirectState(deps.storage);
      const code =
        typeof err === 'object' && err !== null && 'code' in err
          ? String((err as { code?: unknown }).code || '')
          : '';
      if (code === 'auth/no-auth-event') {
        return { status: 'none' };
      }
      return {
        status: 'error',
        error: mapFirebaseAuthError(err),
        source: pendingState?.source || null,
      };
    }
  };

  if (!isDefaultCall) {
    return run();
  }

  inFlightDefaultRedirectPromise = run()
    .then((outcome) => {
      consumedDefaultRedirectOutcome = outcome;
      return outcome;
    })
    .finally(() => {
      inFlightDefaultRedirectPromise = null;
    });

  return inFlightDefaultRedirectPromise;
}

export async function registerWithEmailAndPassword(
  params: EmailPasswordRegisterInput & { displayName?: string },
  overrides?: Partial<AuthServiceDependencies>
): Promise<EmailRegisterOutcome> {
  const validationErrors = validateEmailPasswordRegistration(params);
  const firstError =
    validationErrors.email || validationErrors.password || validationErrors.confirmPassword;
  if (firstError) {
    return {
      status: 'error',
      error: {
        code: 'auth/validation-error',
        category: 'invalid_email',
        message: firstError,
        canRetry: true,
      },
    };
  }

  const deps = resolveDeps(overrides);
  const cleanEmail = normalizeAuthEmail(params.email);
  const cleanDisplayName = String(params.displayName || '').trim();

  let createdUser: FirebaseUser;
  try {
    try {
      deps.auth.languageCode = 'es';
    } catch {}
    const credential = await deps.createUserWithEmailAndPasswordFn(
      deps.auth,
      cleanEmail,
      params.password
    );
    createdUser = credential.user;
  } catch (err: unknown) {
    return { status: 'error', error: mapFirebaseAuthError(err) };
  }

  if (cleanDisplayName && !createdUser.displayName?.trim()) {
    try {
      await deps.updateProfileFn(createdUser, { displayName: cleanDisplayName });
    } catch {
      // No interrumpir el registro si la actualización opcional de displayName falla transitoriamente
    }
  }

  try {
    const { usedActionCodeSettings } = await sendVerificationEmailWithFallback(createdUser, deps);
    return {
      status: 'verification_pending',
      user: createdUser,
      verificationEmailSent: true,
      usedActionCodeSettings,
    };
  } catch (verifyErr: unknown) {
    return {
      status: 'verification_pending',
      user: createdUser,
      verificationEmailSent: false,
      usedActionCodeSettings: false,
      verificationError: mapFirebaseAuthError(verifyErr),
    };
  }
}

export async function loginWithEmailAndPassword(
  input: EmailPasswordLoginInput,
  overrides?: Partial<AuthServiceDependencies>
): Promise<EmailLoginOutcome> {
  const errors = validateEmailPasswordLogin(input);
  const firstError = errors.email || errors.password;
  if (firstError) {
    return {
      status: 'error',
      error: {
        code: 'auth/validation-error',
        category: 'invalid_credentials',
        message: firstError,
        canRetry: true,
      },
    };
  }

  const deps = resolveDeps(overrides);
  const cleanEmail = normalizeAuthEmail(input.email);

  try {
    const credential = await deps.signInWithEmailAndPasswordFn(
      deps.auth,
      cleanEmail,
      input.password
    );
    return { status: 'signed_in', user: credential.user };
  } catch (err: unknown) {
    return { status: 'error', error: mapFirebaseAuthError(err) };
  }
}

const NEUTRAL_PASSWORD_RESET_SENT_MESSAGE =
  'Si existe una cuenta registrada con ese correo, te enviamos un enlace para restablecer tu contraseña. Revisá tu bandeja de entrada y spam.';

export async function requestPasswordReset(
  email: string,
  overrides?: Partial<AuthServiceDependencies>
): Promise<PasswordResetOutcome> {
  const emailErr = validateAuthEmail(email);
  if (emailErr) {
    return {
      status: 'error',
      error: {
        code: 'auth/invalid-email',
        category: 'invalid_email',
        message: emailErr,
        canRetry: true,
      },
    };
  }

  const deps = resolveDeps(overrides);
  const cleanEmail = normalizeAuthEmail(email);
  const origin = deps.getActionOrigin ? deps.getActionOrigin() : null;
  const actionCodeSettings = buildPasswordResetActionCodeSettings(origin);

  const sendEmailWithOptionalSettings = async (settings?: ActionCodeSettings) => {
    try {
      deps.auth.languageCode = 'es';
    } catch {}
    if (settings) {
      await deps.sendPasswordResetEmailFn(deps.auth, cleanEmail, settings);
      return true;
    }
    await deps.sendPasswordResetEmailFn(deps.auth, cleanEmail);
    return false;
  };

  try {
    const usedSettings = await sendEmailWithOptionalSettings(actionCodeSettings);
    return {
      status: 'sent',
      message: NEUTRAL_PASSWORD_RESET_SENT_MESSAGE,
      usedActionCodeSettings: usedSettings,
    };
  } catch (err: unknown) {
    const mapped = mapFirebaseAuthError(err);

    // En vistas embebidas o dominios efímeros aún no autorizados en Firebase Console
    // (p. ej. *.run.app), reintentamos con el enlace por defecto para no bloquear el envío.
    if (actionCodeSettings && mapped.code === 'auth/unauthorized-continue-uri') {
      console.warn(
        '[Auth] El dominio actual no está autorizado como continueUrl en Firebase Auth; usando enlace de recuperación por defecto.'
      );
      try {
        await sendEmailWithOptionalSettings(undefined);
        return {
          status: 'sent',
          message: NEUTRAL_PASSWORD_RESET_SENT_MESSAGE,
          usedActionCodeSettings: false,
        };
      } catch (fallbackErr: unknown) {
        const fallbackMapped = mapFirebaseAuthError(fallbackErr);
        if (fallbackMapped.code === 'auth/user-not-found') {
          return {
            status: 'sent',
            message: NEUTRAL_PASSWORD_RESET_SENT_MESSAGE,
            usedActionCodeSettings: false,
          };
        }
        return { status: 'error', error: fallbackMapped };
      }
    }

    // Nunca revelar si una dirección de correo existe o no en el sistema
    if (mapped.code === 'auth/user-not-found') {
      return {
        status: 'sent',
        message: NEUTRAL_PASSWORD_RESET_SENT_MESSAGE,
        usedActionCodeSettings: Boolean(actionCodeSettings),
      };
    }
    return { status: 'error', error: mapped };
  }
}

const inFlightVerifyResetPromises = new Map<string, Promise<PasswordResetCodeVerifyOutcome>>();
const inFlightVerifyEmailPromises = new Map<string, Promise<EmailVerificationActionOutcome>>();
const appliedEmailActionCodes = new Set<string>();

export function resetAuthActionCacheForTests(): void {
  inFlightVerifyResetPromises.clear();
  inFlightVerifyEmailPromises.clear();
  appliedEmailActionCodes.clear();
}

export async function verifyPasswordResetActionCode(
  oobCode: string,
  overrides?: Partial<AuthServiceDependencies>
): Promise<PasswordResetCodeVerifyOutcome> {
  const cleanCode = String(oobCode || '').trim();
  if (!cleanCode) {
    return {
      status: 'error',
      error: mapFirebaseAuthError({ code: 'auth/invalid-action-code' }),
    };
  }

  const isDefaultCall = !overrides;
  if (isDefaultCall) {
    const existing = inFlightVerifyResetPromises.get(cleanCode);
    if (existing) return existing;
  }

  const run = async (): Promise<PasswordResetCodeVerifyOutcome> => {
    const deps = resolveDeps(overrides);
    try {
      const associatedEmail = await deps.verifyPasswordResetCodeFn(deps.auth, cleanCode);
      return {
        status: 'valid',
        email: normalizeAuthEmail(associatedEmail),
      };
    } catch (err: unknown) {
      const mapped = mapFirebaseAuthError(err);
      if (mapped.code === 'auth/user-not-found') {
        return {
          status: 'error',
          error: mapFirebaseAuthError({ code: 'auth/invalid-action-code' }),
        };
      }
      return { status: 'error', error: mapped };
    }
  };

  if (!isDefaultCall) {
    return run();
  }

  const promise = run().finally(() => {
    inFlightVerifyResetPromises.delete(cleanCode);
  });
  inFlightVerifyResetPromises.set(cleanCode, promise);
  return promise;
}

export async function confirmPasswordResetAction(
  params: PasswordResetConfirmInput & { oobCode: string },
  overrides?: Partial<AuthServiceDependencies>
): Promise<PasswordResetConfirmOutcome> {
  const cleanCode = String(params.oobCode || '').trim();
  if (!cleanCode) {
    return {
      status: 'error',
      error: mapFirebaseAuthError({ code: 'auth/invalid-action-code' }),
    };
  }

  const validation = validatePasswordResetConfirmation({
    password: params.password,
    confirmPassword: params.confirmPassword,
  });
  const firstValidationError = validation.password || validation.confirmPassword;
  if (firstValidationError) {
    return {
      status: 'error',
      error: {
        code: 'auth/validation-error',
        category: 'weak_password',
        message: firstValidationError,
        canRetry: true,
      },
    };
  }

  const deps = resolveDeps(overrides);
  try {
    await deps.confirmPasswordResetFn(deps.auth, cleanCode, params.password);
    return { status: 'confirmed' };
  } catch (err: unknown) {
    const mapped = mapFirebaseAuthError(err);
    if (mapped.code === 'auth/user-not-found') {
      return {
        status: 'error',
        error: mapFirebaseAuthError({ code: 'auth/invalid-action-code' }),
      };
    }
    return { status: 'error', error: mapped };
  }
}

export async function applyEmailVerificationActionCode(
  oobCode: string,
  overrides?: Partial<AuthServiceDependencies>
): Promise<EmailVerificationActionOutcome> {
  const cleanCode = String(oobCode || '').trim();
  if (!cleanCode) {
    return {
      status: 'error',
      error: mapFirebaseAuthError({ code: 'auth/invalid-action-code' }),
    };
  }

  const isDefaultCall = !overrides;
  if (isDefaultCall) {
    if (appliedEmailActionCodes.has(cleanCode)) {
      return { status: 'verified' };
    }
    const existing = inFlightVerifyEmailPromises.get(cleanCode);
    if (existing) return existing;
  }

  const run = async (): Promise<EmailVerificationActionOutcome> => {
    const deps = resolveDeps(overrides);
    try {
      await deps.applyActionCodeFn(deps.auth, cleanCode);
      if (isDefaultCall) {
        appliedEmailActionCodes.add(cleanCode);
      }
      if (deps.auth.currentUser) {
        try {
          await deps.reloadFn(deps.auth.currentUser);
          await deps.auth.currentUser.getIdToken(true);
        } catch {}
      }
      return { status: 'verified' };
    } catch (err: unknown) {
      return { status: 'error', error: mapFirebaseAuthError(err) };
    }
  };

  if (!isDefaultCall) {
    return run();
  }

  const promise = run().finally(() => {
    inFlightVerifyEmailPromises.delete(cleanCode);
  });
  inFlightVerifyEmailPromises.set(cleanCode, promise);
  return promise;
}

export async function resendVerificationEmail(
  targetUser?: FirebaseUser | null,
  overrides?: Partial<AuthServiceDependencies>
): Promise<ResendVerificationOutcome> {
  const deps = resolveDeps(overrides);
  const activeUser = targetUser || deps.auth.currentUser;
  if (!activeUser) {
    return {
      status: 'error',
      error: {
        code: 'auth/no-current-user',
        category: 'requires_recent_login',
        message: 'No hay una sesión activa para reenviar la verificación.',
        canRetry: false,
      },
    };
  }

  if (activeUser.emailVerified === true) {
    return { status: 'already_verified' };
  }

  try {
    const { usedActionCodeSettings } = await sendVerificationEmailWithFallback(activeUser, deps);
    return {
      status: 'sent',
      message: 'Reenviamos el correo de verificación. Revisá tu bandeja de entrada y correo no deseado.',
      usedActionCodeSettings,
    };
  } catch (err: unknown) {
    return { status: 'error', error: mapFirebaseAuthError(err) };
  }
}

export async function refreshEmailVerificationStatus(
  targetUser?: FirebaseUser | null,
  overrides?: Partial<AuthServiceDependencies>
): Promise<VerificationRefreshOutcome> {
  const deps = resolveDeps(overrides);
  const current = targetUser || deps.auth.currentUser;
  if (!current) {
    return { status: 'unauthenticated' };
  }

  try {
    await deps.reloadFn(current);
    const refreshedUser = deps.auth.currentUser || current;
    if (refreshedUser.emailVerified === true) {
      await refreshedUser.getIdToken(true);
      return { status: 'verified', user: refreshedUser };
    }
    return { status: 'pending', user: refreshedUser };
  } catch (err: unknown) {
    return { status: 'error', error: mapFirebaseAuthError(err) };
  }
}

export async function signOutCurrentUser(
  overrides?: Partial<AuthServiceDependencies>
): Promise<void> {
  const deps = resolveDeps(overrides);
  clearRedirectState(deps.storage);
  await deps.signOutFn(deps.auth);
}
