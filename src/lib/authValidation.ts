import type { User as FirebaseUser } from 'firebase/auth';
import { isValidEmailFormat } from './complexOnboarding';

export const AUTH_PASSWORD_MIN_LENGTH = 8;
export const AUTH_PASSWORD_MAX_LENGTH = 128;

export type AuthProviderKind = 'google' | 'password' | 'other' | 'none';

export type AuthErrorCategory =
  | 'invalid_credentials'
  | 'email_in_use'
  | 'weak_password'
  | 'invalid_email'
  | 'too_many_requests'
  | 'network'
  | 'popup_closed'
  | 'popup_blocked'
  | 'unauthorized_domain'
  | 'user_disabled'
  | 'requires_recent_login'
  | 'account_exists_different_credential'
  | 'iframe_redirect_unsupported'
  | 'unknown';

export interface MappedAuthError {
  code: string;
  category: AuthErrorCategory;
  message: string;
  canRetry: boolean;
}

export interface EmailPasswordLoginInput {
  email: string;
  password: string;
}

export interface EmailPasswordRegisterInput {
  email: string;
  password: string;
  confirmPassword: string;
  expectedEmail?: string;
}

export interface AuthFormErrors {
  email?: string;
  password?: string;
  confirmPassword?: string;
}

export function normalizeAuthEmail(value: string): string {
  return String(value || '').trim().toLowerCase();
}

export function validateAuthEmail(email: string): string | undefined {
  const clean = String(email || '').trim();
  if (!clean) {
    return 'Ingresá tu correo electrónico.';
  }
  if (!isValidEmailFormat(clean)) {
    return 'Ingresá un correo electrónico válido.';
  }
  return undefined;
}

export function validateNewPassword(password: string): string | undefined {
  const value = String(password || '');
  if (!value) {
    return 'Ingresá una contraseña.';
  }
  if (value.length < AUTH_PASSWORD_MIN_LENGTH) {
    return `La contraseña debe tener al menos ${AUTH_PASSWORD_MIN_LENGTH} caracteres.`;
  }
  if (value.length > AUTH_PASSWORD_MAX_LENGTH) {
    return `La contraseña no puede superar los ${AUTH_PASSWORD_MAX_LENGTH} caracteres.`;
  }
  if (!/[a-zA-Z]/.test(value) || !/\d/.test(value)) {
    return 'La contraseña debe incluir al menos una letra y un número.';
  }
  return undefined;
}

export function validateEmailPasswordLogin(
  input: EmailPasswordLoginInput
): AuthFormErrors {
  const errors: AuthFormErrors = {};
  const emailErr = validateAuthEmail(input.email);
  if (emailErr) errors.email = emailErr;

  if (!String(input.password || '')) {
    errors.password = 'Ingresá tu contraseña.';
  }
  return errors;
}

export function validateEmailPasswordRegistration(
  input: EmailPasswordRegisterInput
): AuthFormErrors {
  const errors: AuthFormErrors = {};
  const emailErr = validateAuthEmail(input.email);
  if (emailErr) {
    errors.email = emailErr;
  } else if (
    input.expectedEmail &&
    normalizeAuthEmail(input.email) !== normalizeAuthEmail(input.expectedEmail)
  ) {
    errors.email = `El correo debe coincidir con ${String(input.expectedEmail).trim()} (o editalo en "Mis datos").`;
  }

  const passwordErr = validateNewPassword(input.password);
  if (passwordErr) {
    errors.password = passwordErr;
  }

  if (!String(input.confirmPassword || '')) {
    errors.confirmPassword = 'Confirmá tu contraseña.';
  } else if (input.password !== input.confirmPassword) {
    errors.confirmPassword = 'Las contraseñas no coinciden.';
  }

  return errors;
}

export function validatePasswordResetEmail(email: string): string | undefined {
  return validateAuthEmail(email);
}

export function classifyUserAuthProvider(
  user: Pick<FirebaseUser, 'providerData'> | null | undefined
): AuthProviderKind {
  if (!user) return 'none';
  const providers = Array.isArray(user.providerData) ? user.providerData : [];
  if (providers.some((p) => p?.providerId === 'password')) {
    return 'password';
  }
  if (providers.some((p) => p?.providerId === 'google.com')) {
    return 'google';
  }
  return providers.length > 0 ? 'other' : 'none';
}

export function isEmailVerificationPending(
  user: Pick<FirebaseUser, 'uid' | 'emailVerified' | 'providerData'> | null | undefined
): boolean {
  if (!user || !user.uid) return false;
  return user.emailVerified !== true;
}

export function mapFirebaseAuthError(error: unknown): MappedAuthError {
  const rawCode =
    typeof error === 'object' && error !== null && 'code' in error
      ? String((error as { code?: unknown }).code || '')
      : '';
  const code = rawCode.trim() || 'auth/unknown';
  const originHost =
    typeof window !== 'undefined' && window.location?.hostname
      ? window.location.hostname
      : '';

  switch (code) {
    case 'auth/invalid-credential':
    case 'auth/wrong-password':
    case 'auth/user-not-found':
    case 'auth/invalid-login-credentials':
      return {
        code,
        category: 'invalid_credentials',
        message: 'Correo o contraseña incorrectos. Verificá tus datos o recuperá tu contraseña.',
        canRetry: true,
      };
    case 'auth/email-already-in-use':
      return {
        code,
        category: 'email_in_use',
        message:
          'Ya existe una cuenta con este correo electrónico. Iniciá sesión con tu contraseña o con Google.',
        canRetry: false,
      };
    case 'auth/weak-password':
      return {
        code,
        category: 'weak_password',
        message: `La contraseña es demasiado débil. Usá al menos ${AUTH_PASSWORD_MIN_LENGTH} caracteres con letras y números.`,
        canRetry: true,
      };
    case 'auth/invalid-email':
      return {
        code,
        category: 'invalid_email',
        message: 'El formato del correo electrónico no es válido.',
        canRetry: true,
      };
    case 'auth/too-many-requests':
      return {
        code,
        category: 'too_many_requests',
        message:
          'Detectamos demasiados intentos seguidos. Esperá unos minutos antes de volver a intentar.',
        canRetry: true,
      };
    case 'auth/network-request-failed':
      return {
        code,
        category: 'network',
        message:
          'No pudimos conectarnos con el servicio de autenticación. Revisá tu conexión a internet e intentá nuevamente.',
        canRetry: true,
      };
    case 'auth/popup-closed-by-user':
    case 'auth/cancelled-popup-request':
      return {
        code,
        category: 'popup_closed',
        message: 'La ventana de Google fue cerrada antes de completar el ingreso.',
        canRetry: true,
      };
    case 'auth/popup-blocked':
      return {
        code,
        category: 'popup_blocked',
        message:
          'Tu navegador bloqueó la ventana de Google. Habilitá las ventanas emergentes o abrí Jogo en una pestaña independiente.',
        canRetry: true,
      };
    case 'auth/operation-not-supported-in-this-environment':
      return {
        code,
        category: 'iframe_redirect_unsupported',
        message:
          'Este navegador o vista embebida no permite completar Google Auth en este modo. Abrí Jogo en una pestaña independiente del navegador.',
        canRetry: false,
      };
    case 'auth/unauthorized-domain':
      return {
        code,
        category: 'unauthorized_domain',
        message: originHost
          ? `El dominio "${originHost}" no está habilitado para autenticación en este entorno.`
          : 'Este dominio no está habilitado para autenticación en este entorno.',
        canRetry: false,
      };
    case 'auth/user-disabled':
      return {
        code,
        category: 'user_disabled',
        message: 'Esta cuenta se encuentra deshabilitada. Contactanos para revisar tu acceso.',
        canRetry: false,
      };
    case 'auth/requires-recent-login':
      return {
        code,
        category: 'requires_recent_login',
        message: 'Por seguridad, cerrá sesión y volvé a ingresar antes de realizar esta acción.',
        canRetry: false,
      };
    case 'auth/account-exists-with-different-credential':
      return {
        code,
        category: 'account_exists_different_credential',
        message:
          'Ya existe una cuenta con ese correo vinculada a otro método de acceso. Probá iniciar sesión con correo y contraseña o con Google.',
        canRetry: false,
      };
    default:
      return {
        code,
        category: 'unknown',
        message:
          'No pudimos completar la autenticación en este momento. Intentá nuevamente.',
        canRetry: true,
      };
  }
}
