import {
  createUserWithEmailAndPassword,
  getRedirectResult,
  reload,
  sendEmailVerification,
  sendPasswordResetEmail,
  signInWithEmailAndPassword,
  signInWithPopup,
  signInWithRedirect,
  signOut,
  updateProfile,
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
  type EmailPasswordLoginInput,
  type EmailPasswordRegisterInput,
  type MappedAuthError,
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
  sendEmailVerificationFn: typeof sendEmailVerification;
  updateProfileFn: typeof updateProfile;
  reloadFn: typeof reload;
  signOutFn: typeof signOut;
  storage?: StorageLike | null;
  isIframe?: () => boolean;
  nowMs?: () => number;
}

export type GoogleSignInOutcome =
  | { status: 'signed_in'; user: FirebaseUser }
  | { status: 'redirecting'; source: GoogleAuthEntrySource }
  | { status: 'error'; error: MappedAuthError };

export type GoogleRedirectConsumptionOutcome =
  | { status: 'none' }
  | { status: 'signed_in'; user: FirebaseUser; source: GoogleAuthEntrySource | null }
  | { status: 'error'; error: MappedAuthError; source: GoogleAuthEntrySource | null };

export type EmailRegisterOutcome =
  | {
      status: 'verification_pending';
      user: FirebaseUser;
      verificationEmailSent: boolean;
      verificationError?: MappedAuthError;
    }
  | { status: 'error'; error: MappedAuthError };

export type EmailLoginOutcome =
  | { status: 'signed_in'; user: FirebaseUser }
  | { status: 'error'; error: MappedAuthError };

export type PasswordResetOutcome =
  | { status: 'sent'; message: string }
  | { status: 'error'; error: MappedAuthError };

export type VerificationRefreshOutcome =
  | { status: 'verified'; user: FirebaseUser }
  | { status: 'pending'; user: FirebaseUser }
  | { status: 'unauthenticated' }
  | { status: 'error'; error: MappedAuthError };

export type ResendVerificationOutcome =
  | { status: 'sent'; message: string }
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
    sendEmailVerificationFn: sendEmailVerification,
    updateProfileFn: updateProfile,
    reloadFn: reload,
    signOutFn: signOut,
    storage: getDefaultSessionStorage(),
    isIframe: defaultIsIframe,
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
    return { status: 'signed_in', user: credential.user };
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
      return {
        status: 'signed_in',
        user: result.user,
        source: pendingState?.source || null,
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
    await deps.sendEmailVerificationFn(createdUser);
    return {
      status: 'verification_pending',
      user: createdUser,
      verificationEmailSent: true,
    };
  } catch (verifyErr: unknown) {
    return {
      status: 'verification_pending',
      user: createdUser,
      verificationEmailSent: false,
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

  try {
    try {
      deps.auth.languageCode = 'es';
    } catch {}
    await deps.sendPasswordResetEmailFn(deps.auth, cleanEmail);
    return {
      status: 'sent',
      message:
        'Si existe una cuenta registrada con ese correo, te enviamos un enlace para restablecer tu contraseña. Revisá tu bandeja de entrada y spam.',
    };
  } catch (err: unknown) {
    const mapped = mapFirebaseAuthError(err);
    // Nunca revelar si una dirección de correo existe o no en el sistema
    if (mapped.code === 'auth/user-not-found') {
      return {
        status: 'sent',
        message:
          'Si existe una cuenta registrada con ese correo, te enviamos un enlace para restablecer tu contraseña. Revisá tu bandeja de entrada y spam.',
      };
    }
    return { status: 'error', error: mapped };
  }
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
    try {
      deps.auth.languageCode = 'es';
    } catch {}
    await deps.sendEmailVerificationFn(activeUser);
    return {
      status: 'sent',
      message: 'Reenviamos el correo de verificación. Revisá tu bandeja de entrada y correo no deseado.',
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
