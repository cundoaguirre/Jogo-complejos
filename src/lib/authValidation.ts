import type { User as FirebaseUser } from 'firebase/auth';
import { isValidEmailFormat } from './complexOnboarding';
import { validateStructuredPhoneInput } from '../shared/phone';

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
  | 'expired_action_code'
  | 'invalid_action_code'
  | 'unauthorized_continue_uri'
  | 'invalid_continue_uri'
  | 'operation_not_allowed'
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
  expectedEmailLabel?: string;
}

export interface PasswordResetConfirmInput {
  password: string;
  confirmPassword: string;
}

export type AuthActionMode = 'resetPassword' | 'verifyEmail' | 'recoverEmail' | 'other';

export type ParsedAuthActionKind =
  | 'reset_password'
  | 'invalid_reset_request'
  | 'verify_email'
  | 'none';

export interface ParsedAuthActionParams {
  isActionPath: boolean;
  mode: AuthActionMode | null;
  rawMode: string | null;
  oobCode: string;
  continueUrl: string | null;
  lang: string | null;
  kind: ParsedAuthActionKind;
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

export interface EmployeeInviteProfileInput {
  firstName: string;
  lastName: string;
  email: string;
  phone: string;
  phoneCountryCode?: string | null;
  complexContext?: unknown;
  authenticatedEmail?: string | null;
}

export interface EmployeeInviteProfileErrors {
  firstName?: string;
  lastName?: string;
  email?: string;
  phone?: string;
}

export function splitPersonDisplayName(fullName?: string | null): {
  firstName: string;
  lastName: string;
} {
  const clean = String(fullName || '').trim().replace(/\s+/g, ' ');
  if (!clean) return { firstName: '', lastName: '' };
  const spaceIndex = clean.indexOf(' ');
  if (spaceIndex === -1) {
    return { firstName: clean, lastName: '' };
  }
  return {
    firstName: clean.slice(0, spaceIndex).trim(),
    lastName: clean.slice(spaceIndex + 1).trim(),
  };
}

export function formatPersonFullName(firstName?: string | null, lastName?: string | null): string {
  return [String(firstName || '').trim(), String(lastName || '').trim()]
    .filter(Boolean)
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function validateEmployeeInviteProfile(
  input: EmployeeInviteProfileInput
): EmployeeInviteProfileErrors {
  const errors: EmployeeInviteProfileErrors = {};
  const cleanFirst = String(input.firstName || '').trim();
  const cleanLast = String(input.lastName || '').trim();
  const cleanEmail = String(input.email || '').trim();
  const cleanPhone = String(input.phone || '').trim();

  if (cleanFirst.length < 2) {
    errors.firstName = 'Ingresá tu nombre (mínimo 2 caracteres).';
  }
  if (cleanLast.length < 2) {
    errors.lastName = 'Ingresá tu apellido (mínimo 2 caracteres).';
  }

  const emailErr = validateAuthEmail(cleanEmail);
  if (emailErr) {
    errors.email = emailErr;
  } else if (
    input.authenticatedEmail &&
    normalizeAuthEmail(cleanEmail) !== normalizeAuthEmail(input.authenticatedEmail)
  ) {
    errors.email = `El correo debe coincidir con tu cuenta autenticada (${String(input.authenticatedEmail).trim()}).`;
  }

  if (!cleanPhone) {
    errors.phone = 'Ingresá tu teléfono personal.';
  } else {
    const phoneValidation = validateStructuredPhoneInput({
      rawInput: cleanPhone,
      countryCode: input.phoneCountryCode,
      complexContext: input.complexContext,
    });
    if (!phoneValidation.isValid) {
      errors.phone =
        phoneValidation.errorMessage || 'Ingresá un número de teléfono válido.';
    }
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
    const label = input.expectedEmailLabel || 'Mis datos';
    errors.email = `El correo debe coincidir con ${String(input.expectedEmail).trim()} (o editalo en "${label}").`;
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

export function validatePasswordResetConfirmation(
  input: PasswordResetConfirmInput
): AuthFormErrors {
  const errors: AuthFormErrors = {};
  const passwordErr = validateNewPassword(input.password);
  if (passwordErr) {
    errors.password = passwordErr;
  }

  if (!String(input.confirmPassword || '')) {
    errors.confirmPassword = 'Confirmá tu nueva contraseña.';
  } else if (input.password !== input.confirmPassword) {
    errors.confirmPassword = 'Las contraseñas no coinciden.';
  }

  return errors;
}

export function parseAuthActionParams(
  pathname: string,
  search: string | URLSearchParams
): ParsedAuthActionParams {
  const normalizedPath = String(pathname || '/').trim().toLowerCase().replace(/\/+$/, '') || '/';
  const isActionPath =
    normalizedPath === '/auth/action' || normalizedPath === '/__/auth/action';

  const params =
    search instanceof URLSearchParams
      ? search
      : new URLSearchParams(String(search || '').replace(/^\?/, ''));

  const rawModeVal = params.get('mode');
  const rawMode = rawModeVal !== null ? rawModeVal.trim() : null;
  const oobCode = String(params.get('oobCode') || '').trim();
  const continueUrlRaw = params.get('continueUrl');
  const continueUrl = continueUrlRaw && continueUrlRaw.trim() ? continueUrlRaw.trim() : null;
  const langRaw = params.get('lang');
  const lang = langRaw && langRaw.trim() ? langRaw.trim() : null;

  let mode: AuthActionMode | null = null;
  if (rawMode === 'resetPassword') mode = 'resetPassword';
  else if (rawMode === 'verifyEmail') mode = 'verifyEmail';
  else if (rawMode === 'recoverEmail') mode = 'recoverEmail';
  else if (rawMode) mode = 'other';

  let kind: ParsedAuthActionKind = 'none';
  if (mode === 'resetPassword') {
    kind = oobCode ? 'reset_password' : 'invalid_reset_request';
  } else if (mode === 'verifyEmail' && (oobCode || isActionPath)) {
    kind = 'verify_email';
  } else if (isActionPath && rawMode !== null) {
    // En /auth/action con parámetros explícitos no reconocidos o sin oobCode de recuperación
    kind = 'invalid_reset_request';
  }

  return {
    isActionPath,
    mode,
    rawMode,
    oobCode,
    continueUrl,
    lang,
    kind,
  };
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
    case 'auth/expired-action-code':
      return {
        code,
        category: 'expired_action_code',
        message:
          'Este enlace de recuperación venció. Solicitá uno nuevo para restablecer tu contraseña.',
        canRetry: false,
      };
    case 'auth/invalid-action-code':
      return {
        code,
        category: 'invalid_action_code',
        message:
          'Este enlace es inválido o ya fue utilizado. Solicitá uno nuevo para continuar.',
        canRetry: false,
      };
    case 'auth/unauthorized-continue-uri':
      return {
        code,
        category: 'unauthorized_continue_uri',
        message:
          'El dominio actual no está habilitado para enlaces de retorno en este entorno.',
        canRetry: false,
      };
    case 'auth/invalid-continue-uri':
    case 'auth/missing-continue-uri':
      return {
        code,
        category: 'invalid_continue_uri',
        message: 'La dirección de retorno del enlace de recuperación no es válida.',
        canRetry: false,
      };
    case 'auth/operation-not-allowed':
      return {
        code,
        category: 'operation_not_allowed',
        message:
          'El proveedor de correo y contraseña no está habilitado actualmente en este entorno.',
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
