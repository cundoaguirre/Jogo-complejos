import type { CollaboratorProfile } from '../types';
import type { EnvironmentAccessStatus } from './environmentAccess';
import type { FirebaseAppEnvironment } from './firebaseEnvironment';

export type AuthEntryIntent = 'register' | 'login' | null;

export type AuthEntryDestination =
  | 'landing'
  | 'loading'
  | 'staging_denied'
  | 'onboarding'
  | 'app'
  | 'access_denied';

export interface AccountComplexAssociationInput {
  hasAccess: boolean;
  activeComplexId: string | null;
  collaboratorData?: Pick<
    CollaboratorProfile,
    'complexIds' | 'memberships' | 'selfServiceOnboardingConsumed'
  > | null;
  expiredTrialComplex?: { id: string } | { complexId: string } | null;
}

export interface PostAuthEntryResolutionInput extends AccountComplexAssociationInput {
  environment: FirebaseAppEnvironment;
  isAuthenticated: boolean;
  environmentAccessStatus: EnvironmentAccessStatus;
  loading: boolean;
  entryIntent: AuthEntryIntent;
  isOnboardingRoute: boolean;
  hasPendingOnboardingSubmission?: boolean;
}

/**
 * Determina si una cuenta ya posee algún complejo asociado o ya consumió
 * su alta autónoma con prueba gratuita, sin ejecutar lecturas adicionales.
 */
export function hasAccountAssociatedComplex(
  input: AccountComplexAssociationInput
): boolean {
  if (input.hasAccess || Boolean(input.activeComplexId) || Boolean(input.expiredTrialComplex)) {
    return true;
  }

  const colab = input.collaboratorData;
  if (!colab) return false;

  if (colab.selfServiceOnboardingConsumed === true) {
    return true;
  }

  if (Array.isArray(colab.memberships) && colab.memberships.length > 0) {
    return true;
  }

  if (Array.isArray(colab.complexIds) && colab.complexIds.length > 0) {
    return true;
  }

  return false;
}

/**
 * Resuelve de manera determinística el destino para:
 * - "Registrarme" sin autenticación previa (Pantalla inicial -> Formulario 1 -> Formulario 2 -> Bienvenida -> Continuar con Google)
 * - "Iniciar sesión con Google" (acceso directo para cuentas existentes, sin lanzar onboarding)
 * - Gating estricto de Staging y restricciones de Producción tras autenticar.
 */
export function resolvePostAuthEntryRoute(
  input: PostAuthEntryResolutionInput
): AuthEntryDestination {
  // Antes de autenticarse con Google, "Registrarme" (o /onboarding) abre los formularios
  // sin solicitar Google Authentication previamente.
  if (!input.isAuthenticated) {
    if (
      input.entryIntent === 'register' ||
      (input.entryIntent !== 'login' && input.isOnboardingRoute)
    ) {
      return 'onboarding';
    }
    return 'landing';
  }

  // En Staging el gate por allowlist (staging_testers/{uid}) prevalece siempre,
  // incluso tras pulsar "Continuar con Google" en el registro.
  if (
    input.environment === 'staging' &&
    input.environmentAccessStatus !== 'authorized'
  ) {
    return 'staging_denied';
  }

  if (input.loading) {
    return 'loading';
  }

  // Mientras OnboardingComplexView está completando validaciones post-Google Auth
  // (email verificado, correspondencia de correo y elegibilidad), permanece montado
  // para manejar errores/mismatches o completar la transacción de alta.
  if (input.hasPendingOnboardingSubmission && input.isOnboardingRoute) {
    return 'onboarding';
  }

  // En Staging los testers autorizados pueden recorrer el onboarding real.
  if (input.environment === 'staging') {
    if (
      input.entryIntent === 'register' ||
      (input.entryIntent !== 'login' && input.isOnboardingRoute)
    ) {
      return 'onboarding';
    }

    if (input.hasAccess && input.activeComplexId) {
      return 'app';
    }

    return 'access_denied';
  }

  // En Producción:
  const hasAssociatedComplex = hasAccountAssociatedComplex(input);
  const requestedOnboarding =
    input.entryIntent === 'register' ||
    (input.entryIntent !== 'login' && input.isOnboardingRoute);

  if (requestedOnboarding) {
    if (!hasAssociatedComplex) {
      return 'onboarding';
    }
    if (input.hasAccess && input.activeComplexId) {
      return 'app';
    }
    return 'access_denied';
  }

  // Camino "Iniciar sesión con Google": nunca fuerza onboarding automático.
  if (input.hasAccess && input.activeComplexId) {
    return 'app';
  }

  return 'access_denied';
}

export interface PostAuthActionReturnInput {
  hasPendingOnboarding: boolean;
  pendingInviteToken?: string | null;
  preferInvite?: boolean;
}

export interface InviteVsOnboardingPriorityInput {
  hasPendingOnboarding: boolean;
  onboardingUpdatedAtMs?: number | null;
  pendingInviteToken?: string | null;
  inviteUpdatedAtMs?: number | null;
  currentPath?: string | null;
}

/**
 * Determina si una invitación activa debe tener prioridad sobre un borrador
 * de onboarding (por ejemplo cuando el invitado proviene de /invite/{token}
 * o su borrador de invitación es más reciente que un borrador viejo de onboarding).
 */
export function shouldPreferInviteOverOnboarding(
  input: InviteVsOnboardingPriorityInput
): boolean {
  const cleanToken = String(input.pendingInviteToken || '').trim();
  if (!cleanToken) return false;
  const pathStr = String(input.currentPath || '').trim();
  if (pathStr.startsWith('/invite/')) {
    return true;
  }
  if (!input.hasPendingOnboarding) {
    return true;
  }
  const inviteTs =
    typeof input.inviteUpdatedAtMs === 'number' && Number.isFinite(input.inviteUpdatedAtMs)
      ? input.inviteUpdatedAtMs
      : 0;
  const onboardingTs =
    typeof input.onboardingUpdatedAtMs === 'number' &&
    Number.isFinite(input.onboardingUpdatedAtMs)
      ? input.onboardingUpdatedAtMs
      : 0;
  return inviteTs > 0 && inviteTs >= onboardingTs;
}

/**
 * Resuelve a qué ruta retornar luego de completar o salir de /auth/action
 * (verificación de correo o restablecimiento de contraseña), preservando el
 * contexto de onboarding de propietarios o de invitación de empleados.
 */
export function resolvePostAuthActionReturnRoute(
  input: PostAuthActionReturnInput
): string {
  const cleanToken = String(input.pendingInviteToken || '').trim();
  if (input.preferInvite && cleanToken) {
    return `/invite/${cleanToken}`;
  }
  if (input.hasPendingOnboarding) {
    return '/onboarding';
  }
  if (cleanToken) {
    return `/invite/${cleanToken}`;
  }
  return '/';
}

