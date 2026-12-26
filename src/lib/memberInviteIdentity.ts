import type { User as FirebaseUser } from 'firebase/auth';
import {
  formatPersonFullName,
  normalizeAuthEmail,
  splitPersonDisplayName,
  validateAuthEmail,
} from './authValidation';
import { validateStructuredPhoneInput } from '../shared/phone';
import type { OnboardingValidationErrors } from './complexOnboarding';
import type { CollaboratorProfile } from '../types';

export interface MemberInviteProfileValues {
  fullName: string;
  email: string;
  phone: string;
  phoneCountryCode?: string;
}

export interface MemberAuthorizedComplexRef {
  complexId: string;
  role?: string | null;
}

export type InviteIdentityStatus =
  | 'unauthenticated'
  | 'owner_blocked'
  | 'email_mismatch'
  | 'email_unverified'
  | 'matched_verified';

/**
 * Extrae el complexId de un enlace reutilizable de invitación de miembros:
 * member-{complexId}-{token}
 */
export function parseMemberInviteComplexId(token: string): string | null {
  const clean = String(token || '').trim();
  if (!clean.startsWith('member-')) return null;
  const rest = clean.slice('member-'.length);
  const lastDash = rest.lastIndexOf('-');
  if (lastDash <= 0) return null;
  const complexId = rest.slice(0, lastDash).trim();
  return complexId || null;
}

function isOwnerRoleValue(role: unknown): boolean {
  const normalized = String(role || '').trim().toLowerCase();
  return normalized === 'owner' || normalized === 'propietario';
}

/**
 * Determina sin lecturas extra a Firestore si el usuario autenticado es actualmente
 * propietario del complejo al que apunta la invitación member-*.
 */
export function isOwnerOfTargetComplex(params: {
  token: string;
  user: Pick<FirebaseUser, 'uid'> | null | undefined;
  collaboratorData?: Partial<CollaboratorProfile> | null;
  activeComplex?: { id?: string | null; ownerUid?: string | null } | null;
  authorizedComplexes?: MemberAuthorizedComplexRef[] | null;
}): boolean {
  const { token, user, collaboratorData, activeComplex, authorizedComplexes } = params;
  if (!user?.uid) return false;

  const targetComplexId = parseMemberInviteComplexId(token);
  if (!targetComplexId) return false;

  if (
    activeComplex?.id === targetComplexId &&
    typeof activeComplex.ownerUid === 'string' &&
    activeComplex.ownerUid.trim() === user.uid
  ) {
    return true;
  }

  if (
    Array.isArray(authorizedComplexes) &&
    authorizedComplexes.some(
      (item) => item?.complexId === targetComplexId && isOwnerRoleValue(item.role)
    )
  ) {
    return true;
  }

  if (
    Array.isArray(collaboratorData?.memberships) &&
    collaboratorData.memberships.some(
      (m) => m?.complexId === targetComplexId && isOwnerRoleValue(m.role)
    )
  ) {
    return true;
  }

  return false;
}

/**
 * Resuelve de forma pura y explícita la relación entre la identidad autenticada
 * y la persona que completa el enlace de invitación.
 *
 * Nunca asume que una sesión previa pertenece al invitado:
 * - Si el usuario autenticado es el propietario del complejo destino -> owner_blocked.
 * - Si el correo autenticado difiere del correo declarado -> email_mismatch.
 * - Si coincide pero aún no está verificado -> email_unverified.
 * - Si coincide y está verificado -> matched_verified.
 */
export function resolveInviteIdentityState(params: {
  token: string;
  isMemberInvite: boolean;
  declaredEmail: string;
  authenticatedUser: Pick<FirebaseUser, 'uid' | 'email' | 'emailVerified'> | null | undefined;
  collaboratorData?: Partial<CollaboratorProfile> | null;
  activeComplex?: { id?: string | null; ownerUid?: string | null } | null;
  authorizedComplexes?: MemberAuthorizedComplexRef[] | null;
}): InviteIdentityStatus {
  const {
    token,
    isMemberInvite,
    declaredEmail,
    authenticatedUser,
    collaboratorData,
    activeComplex,
    authorizedComplexes,
  } = params;

  if (!authenticatedUser?.uid) {
    return 'unauthenticated';
  }

  if (
    isMemberInvite &&
    isOwnerOfTargetComplex({
      token,
      user: authenticatedUser,
      collaboratorData,
      activeComplex,
      authorizedComplexes,
    })
  ) {
    return 'owner_blocked';
  }

  const declaredClean = normalizeAuthEmail(declaredEmail);
  const authEmailClean = normalizeAuthEmail(authenticatedUser.email || '');

  if (isMemberInvite && declaredClean && authEmailClean && declaredClean !== authEmailClean) {
    return 'email_mismatch';
  }

  if (authenticatedUser.emailVerified !== true) {
    return 'email_unverified';
  }

  if (isMemberInvite && !declaredClean) {
    return 'email_mismatch';
  }

  return 'matched_verified';
}

/**
 * Valida los 3 campos del Paso 1 de un miembro invitado usando exactamente la misma
 * estructura de errores (OnboardingValidationErrors) que PersonalDataStep.
 * Permite nombres de una o varias palabras sin exigir un apellido separado.
 */
export function validateMemberInviteProfileInput(params: {
  fullName: string;
  email: string;
  phone: string;
  phoneCountryCode?: string | null;
  complexContext?: unknown;
}): { errors: OnboardingValidationErrors; isValid: boolean } {
  const errors: OnboardingValidationErrors = {};
  const cleanName = String(params.fullName || '').trim().replace(/\s+/g, ' ');
  const cleanEmail = String(params.email || '').trim();
  const cleanPhone = String(params.phone || '').trim();

  if (cleanName.length < 2) {
    errors.ownerName = 'Ingresá tu nombre y apellido.';
  }

  const emailErr = validateAuthEmail(cleanEmail);
  if (emailErr) {
    errors.ownerEmail = emailErr;
  }

  if (!cleanPhone) {
    errors.ownerPhone = 'Ingresá tu número de teléfono.';
  } else {
    const phoneValidation = validateStructuredPhoneInput({
      rawInput: cleanPhone,
      countryCode: params.phoneCountryCode,
      complexContext: params.complexContext,
    });
    if (!phoneValidation.isValid) {
      errors.ownerPhone =
        phoneValidation.errorMessage || 'Ingresá un número de teléfono válido.';
    }
  }

  const isValid = !errors.ownerName && !errors.ownerEmail && !errors.ownerPhone;
  return { errors, isValid };
}

/**
 * Convierte el campo único «Nombre y apellido» en las partes esperadas por claimSaasInvitation.
 */
export function normalizeInviteFullNameToParts(fullName: string): {
  fullName: string;
  firstName: string;
  lastName: string;
} {
  const clean = String(fullName || '').trim().replace(/\s+/g, ' ');
  const { firstName, lastName } = splitPersonDisplayName(clean);
  return {
    fullName: clean,
    firstName,
    lastName,
  };
}

/**
 * Construye el perfil que se envía a claimSaasInvitation:
 * - Solo complementa datos faltantes desde collaboratorData cuando la identidad ya fue
 *   verificada como el mismo usuario (identityStatus === 'matched_verified').
 * - Jamás toma datos de una sesión de propietario o de otra cuenta.
 */
export function resolveClaimProfileForVerifiedUser(params: {
  formProfile: MemberInviteProfileValues;
  identityStatus: InviteIdentityStatus;
  collaboratorData?: Partial<CollaboratorProfile> | null;
  authenticatedUser?: Pick<FirebaseUser, 'email' | 'displayName'> | null;
}): {
  firstName: string;
  lastName: string;
  email: string;
  phone: string;
  phoneCountryCode?: string;
  fullName: string;
} {
  const { formProfile, identityStatus, collaboratorData, authenticatedUser } = params;
  const typedParts = normalizeInviteFullNameToParts(formProfile.fullName);
  const canUseExistingCollaborator =
    identityStatus === 'matched_verified' &&
    Boolean(collaboratorData) &&
    normalizeAuthEmail(collaboratorData?.email || '') ===
      normalizeAuthEmail(authenticatedUser?.email || formProfile.email);

  const fallbackColabFullName = canUseExistingCollaborator
    ? (collaboratorData?.name || '').trim() ||
      formatPersonFullName(collaboratorData?.firstName, collaboratorData?.lastName)
    : '';
  const fallbackAuthName =
    identityStatus === 'matched_verified' ? (authenticatedUser?.displayName || '').trim() : '';

  const effectiveFullName = typedParts.fullName || fallbackColabFullName || fallbackAuthName;
  const effectiveParts = typedParts.fullName
    ? typedParts
    : normalizeInviteFullNameToParts(effectiveFullName);

  const effectivePhone =
    formProfile.phone.trim() ||
    (canUseExistingCollaborator ? (collaboratorData?.phone || '').trim() : '');

  const effectiveEmail =
    normalizeAuthEmail(formProfile.email) ||
    (identityStatus === 'matched_verified'
      ? normalizeAuthEmail(authenticatedUser?.email || '')
      : '');

  return {
    fullName: effectiveFullName,
    firstName: effectiveParts.firstName,
    lastName: effectiveParts.lastName,
    email: effectiveEmail,
    phone: effectivePhone,
    ...(formProfile.phoneCountryCode ? { phoneCountryCode: formProfile.phoneCountryCode } : {}),
  };
}

/**
 * Condición pura de preparación real del dashboard para finalizar OnboardingTransitionOverlay.
 * - Para propietarios: exige además courtsLoadedForComplexId === targetComplexId.
 * - Para miembros invitados (staff / manager): exige auth lista, acceso confirmado y complejo activo cargado,
 *   sin bloquear indefinidamente por cargas adicionales no indispensables.
 */
export function isOnboardingDashboardReady(params: {
  variant?: 'owner' | 'member';
  loading: boolean;
  hasAccess: boolean;
  activeComplexId: string | null;
  activeComplexDocId: string | null | undefined;
  courtsLoadedForComplexId: string | null;
  targetComplexId: string;
}): boolean {
  const {
    variant = 'owner',
    loading,
    hasAccess,
    activeComplexId,
    activeComplexDocId,
    courtsLoadedForComplexId,
    targetComplexId,
  } = params;

  const baseReady = Boolean(
    !loading &&
      hasAccess &&
      targetComplexId &&
      activeComplexId === targetComplexId &&
      activeComplexDocId === targetComplexId
  );
  if (!baseReady) return false;

  if (variant === 'member') {
    return true;
  }

  return courtsLoadedForComplexId === targetComplexId;
}
