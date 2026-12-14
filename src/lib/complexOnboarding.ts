import type { User as FirebaseUser } from 'firebase/auth';
import {
  collection,
  doc,
  runTransaction,
  serverTimestamp,
  Timestamp,
} from 'firebase/firestore';
import { db, FIREBASE_ENVIRONMENT } from './firebase';
import { resolveUnifiedSchedule } from './complexProfileSync';
import { isValidTimeZone } from '../shared/temporal/timezone';
import type {
  CollaboratorProfile,
  ComplexCoordinates,
  ComplexLocationSource,
} from '../types';
import { areValidCoordinates, roundCoordinate } from './geolocationTimezone';

export const ONBOARDING_TRIAL_DAYS = 7;
export const ONBOARDING_TRIAL_DURATION_MS = ONBOARDING_TRIAL_DAYS * 24 * 60 * 60 * 1000;

export interface ComplexOnboardingInput {
  name: string;
  country: string;
  province: string;
  locality: string;
  address: string;
  countryCode?: string;
  coordinates?: ComplexCoordinates | null;
  locationSource: ComplexLocationSource;
  timeZone: string;
  ownerName: string;
  ownerEmail: string;
  ownerPhone: string;
  // Campos comerciales opcionales por compatibilidad retroactiva
  email?: string;
  phone?: string;
}

export interface OnboardingValidationErrors {
  name?: string;
  country?: string;
  province?: string;
  locality?: string;
  address?: string;
  timeZone?: string;
  ownerName?: string;
  ownerEmail?: string;
  ownerPhone?: string;
}

export interface CreateSelfServiceComplexResult {
  complexId: string;
  complexName: string;
  timeZone: string;
  trialEndsAtMs: number;
}

export interface OnboardingIdentityVerificationResult {
  ok: boolean;
  verifiedEmail?: string;
  code?: 'unauthenticated' | 'email_unverified' | 'email_mismatch';
  message?: string;
}

export function isValidEmailFormat(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 254) return false;
  return /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(trimmed);
}

export function isValidPhoneFormat(value: string): boolean {
  const digits = value.replace(/\D/g, '');
  return digits.length >= 7 && digits.length <= 20;
}

/**
 * Formulario 1 — Mi complejo:
 * Nombre del complejo, País, Provincia/Estado/Departamento, Ciudad/Localidad,
 * Ubicación exacta (dirección + coordenadas/mapa opcional) y zona horaria IANA validada.
 */
export function validateComplexOnboardingStep1(
  input: Pick<
    ComplexOnboardingInput,
    'name' | 'country' | 'province' | 'locality' | 'address' | 'timeZone' | 'coordinates' | 'locationSource'
  >
): OnboardingValidationErrors {
  const errors: OnboardingValidationErrors = {};
  if (!String(input.name || '').trim() || String(input.name || '').trim().length < 2) {
    errors.name = 'Ingresá el nombre de tu complejo.';
  }
  if (!String(input.country || '').trim() || String(input.country || '').trim().length < 2) {
    errors.country = 'Ingresá o detectá el país del complejo.';
  }
  if (!String(input.province || '').trim() || String(input.province || '').trim().length < 2) {
    errors.province = 'Ingresá o detectá la provincia, estado o departamento.';
  }
  if (!String(input.locality || '').trim() || String(input.locality || '').trim().length < 2) {
    errors.locality = 'Ingresá o detectá la ciudad o localidad.';
  }
  if (!String(input.address || '').trim() || String(input.address || '').trim().length < 3) {
    errors.address = 'Confirmá o ingresá la ubicación exacta del complejo.';
  }
  if (!isValidTimeZone(input.timeZone)) {
    errors.timeZone = 'Seleccioná una zona horaria IANA válida.';
  }
  return errors;
}

/**
 * Formulario 2 — Mis datos:
 * Exactamente tres campos: Nombre y apellido, Correo electrónico personal, Número de teléfono.
 */
export function validateComplexOnboardingStep2(
  input: Pick<ComplexOnboardingInput, 'ownerName' | 'ownerEmail' | 'ownerPhone'>
): OnboardingValidationErrors {
  const errors: OnboardingValidationErrors = {};
  if (!String(input.ownerName || '').trim() || String(input.ownerName || '').trim().length < 2) {
    errors.ownerName = 'Ingresá tu nombre y apellido.';
  }
  const ownerEmail = String(input.ownerEmail || '').trim();
  if (!ownerEmail) {
    errors.ownerEmail = 'Ingresá tu correo electrónico personal.';
  } else if (!isValidEmailFormat(ownerEmail)) {
    errors.ownerEmail = 'Ingresá un correo electrónico válido.';
  }
  const ownerPhone = String(input.ownerPhone || '').trim();
  if (!ownerPhone) {
    errors.ownerPhone = 'Ingresá tu número de teléfono.';
  } else if (!isValidPhoneFormat(ownerPhone)) {
    errors.ownerPhone = 'Ingresá un número de teléfono válido (mínimo 7 dígitos).';
  }
  return errors;
}

export function validateComplexOnboardingInput(
  input: ComplexOnboardingInput
): OnboardingValidationErrors {
  return {
    ...validateComplexOnboardingStep1(input),
    ...validateComplexOnboardingStep2(input),
  };
}

/**
 * Verifica que la identidad autenticada mediante Google tenga correo verificado
 * y coincida exactamente con el correo personal declarado en el Formulario 2.
 * Nunca asocia identidades únicamente por coincidencia de cadenas sin verificación.
 */
export function verifyOnboardingIdentityMatchesDeclaredEmail(
  user: Pick<FirebaseUser, 'uid' | 'email' | 'emailVerified'> | null | undefined,
  declaredEmail: string,
  authMethod: 'google' | 'email_password' = 'google'
): OnboardingIdentityVerificationResult {
  if (!user || !user.uid) {
    return {
      ok: false,
      code: 'unauthenticated',
      message:
        authMethod === 'email_password'
          ? 'Debés crear o iniciar sesión con tu cuenta y verificar tu correo para crear tu complejo.'
          : 'Debés completar la autenticación con Google para crear tu complejo.',
    };
  }

  const authEmail = String(user.email || '').trim();
  if (!authEmail || user.emailVerified !== true) {
    return {
      ok: false,
      code: 'email_unverified',
      message:
        authMethod === 'email_password'
          ? 'Tu correo electrónico aún no está verificado. Confirmá el enlace que enviamos a tu casilla para continuar.'
          : 'Tu cuenta Google debe tener el correo electrónico verificado para completar el registro.',
    };
  }

  const normalizedDeclared = String(declaredEmail || '').trim().toLowerCase();
  const normalizedAuth = authEmail.toLowerCase();

  if (!normalizedDeclared || normalizedDeclared !== normalizedAuth) {
    return {
      ok: false,
      code: 'email_mismatch',
      message:
        authMethod === 'email_password'
          ? `Autenticaste ${authEmail}, pero declaraste ${String(declaredEmail || '').trim()} en tus datos. Usá el mismo correo o editá tus datos para continuar.`
          : `Ingresaste con ${authEmail}, pero declaraste ${String(declaredEmail || '').trim()} en tus datos. Elegí esa misma cuenta de Google o editá tu correo para continuar.`,
    };
  }

  return {
    ok: true,
    verifiedEmail: authEmail,
  };
}

export function verifyGoogleIdentityMatchesDeclaredEmail(
  user: Pick<FirebaseUser, 'uid' | 'email' | 'emailVerified'> | null | undefined,
  declaredEmail: string
): OnboardingIdentityVerificationResult {
  return verifyOnboardingIdentityMatchesDeclaredEmail(user, declaredEmail, 'google');
}

export function buildSelfServiceTrialWindow(nowMs: number = Date.now()): {
  trialStartedAtMs: number;
  trialEndsAtMs: number;
  trialEndsAtDate: Date;
} {
  return {
    trialStartedAtMs: nowMs,
    trialEndsAtMs: nowMs + ONBOARDING_TRIAL_DURATION_MS,
    trialEndsAtDate: new Date(nowMs + ONBOARDING_TRIAL_DURATION_MS),
  };
}

export function buildSelfServiceComplexPayloads(params: {
  complexId: string;
  user: Pick<FirebaseUser, 'uid' | 'email' | 'displayName' | 'photoURL'>;
  input: ComplexOnboardingInput;
  existingCollaborator?: Partial<CollaboratorProfile> | null;
  nowMs?: number;
}) {
  const { complexId, user, input, existingCollaborator, nowMs = Date.now() } = params;

  const cleanName = input.name.trim();
  const cleanOwnerEmail = user.email?.trim() || input.ownerEmail.trim();
  const cleanOwnerPhone = input.ownerPhone.trim();
  const cleanCommercialEmail = String(input.email || '').trim() || cleanOwnerEmail;
  const cleanCommercialPhone = String(input.phone || '').trim() || cleanOwnerPhone;
  const cleanAddress = input.address.trim();
  const cleanLocality = String(input.locality || '').trim();
  const cleanProvince = String(input.province || '').trim();
  const cleanCountry = String(input.country || '').trim();
  const cleanCountryCode = String(input.countryCode || '').trim().toUpperCase();
  const cleanOwnerName =
    input.ownerName.trim() || user.displayName?.trim() || cleanOwnerEmail.split('@')[0] || 'Propietario';

  const resolvedSchedule = resolveUnifiedSchedule({
    timeZone: input.timeZone,
    openTime: '08:00',
    closeTime: '23:00',
  });

  const cleanCoords = areValidCoordinates(input.coordinates)
    ? {
        lat: roundCoordinate(input.coordinates.lat),
        lng: roundCoordinate(input.coordinates.lng),
      }
    : null;

  const trialWindow = buildSelfServiceTrialWindow(nowMs);
  const cityFallback = cleanLocality || cleanProvince || '';

  const complexPayload: Record<string, any> = {
    id: complexId,
    name: cleanName,
    company: cleanName,
    email: cleanCommercialEmail,
    phone: cleanCommercialPhone,
    address: cleanAddress,
    ...(cityFallback ? { city: cityFallback } : {}),
    ...(cleanLocality ? { locality: cleanLocality } : {}),
    ...(cleanProvince ? { province: cleanProvince } : {}),
    ...(cleanCountry ? { country: cleanCountry } : {}),
    ...(cleanCountryCode ? { countryCode: cleanCountryCode } : {}),
    ...(cleanCoords ? { coordinates: cleanCoords } : {}),
    locationSource: cleanCoords ? input.locationSource : 'manual',
    hours: resolvedSchedule.hours,
    weeklySchedule: resolvedSchedule.weeklySchedule,
    openTime: resolvedSchedule.openTime,
    closeTime: resolvedSchedule.closeTime,
    crossesMidnight: resolvedSchedule.crossesMidnight,
    timeZone: resolvedSchedule.timeZone,
    courts: [],
    services: {},
    photos: [],
    ownerUid: user.uid,
    ownerEmail: user.email || '',
    ownerName: cleanOwnerName,
    ownerPhone: cleanOwnerPhone,
    isActivated: true,
    activatedAt: null,
    clientStatus: 'trial',
    trialEndsAtMs: trialWindow.trialEndsAtMs,
    onboardingSource: 'self_service',
  };

  const memberPayload = {
    uid: user.uid,
    email: user.email || '',
    displayName: cleanOwnerName,
    photoURL: user.photoURL || null,
    role: 'owner' as const,
  };

  const prevIds = Array.isArray(existingCollaborator?.complexIds)
    ? existingCollaborator!.complexIds.filter((id): id is string => typeof id === 'string' && id.trim().length > 0)
    : [];
  const prevMemberships = Array.isArray(existingCollaborator?.memberships)
    ? existingCollaborator!.memberships
    : [];

  const nextIds = prevIds.includes(complexId) ? prevIds : [...prevIds, complexId];
  const nextMemberships = prevMemberships.some((m) => m?.complexId === complexId)
    ? prevMemberships
    : [
        ...prevMemberships,
        {
          complexId,
          complexName: cleanName,
          role: 'owner',
        },
      ];

  const collaboratorBase = {
    uid: existingCollaborator?.uid || user.uid,
    email: existingCollaborator?.email || user.email || null,
    name: existingCollaborator?.name || cleanOwnerName,
    activeComplexId: complexId,
    complexIds: nextIds,
    memberships: nextMemberships,
    selfServiceOnboardingConsumed: true,
    selfServiceComplexId: complexId,
  };

  return {
    complexPayload,
    memberPayload,
    collaboratorBase,
    trialWindow,
    resolvedTimeZone: resolvedSchedule.timeZone,
  };
}

export async function createSelfServiceComplexOnboarding(
  user: Pick<FirebaseUser, 'uid' | 'email' | 'emailVerified' | 'displayName' | 'photoURL'>,
  input: ComplexOnboardingInput,
  environment: 'staging' | 'production' = FIREBASE_ENVIRONMENT,
  authMethod: 'google' | 'email_password' = 'google'
): Promise<CreateSelfServiceComplexResult> {
  const identityCheck = verifyOnboardingIdentityMatchesDeclaredEmail(
    user,
    input.ownerEmail,
    authMethod
  );
  if (!identityCheck.ok) {
    throw new Error(
      identityCheck.message || 'Debés autenticar y verificar tu cuenta para crear tu complejo.'
    );
  }

  const errors = validateComplexOnboardingInput(input);
  const firstError = Object.values(errors).find(Boolean);
  if (firstError) {
    throw new Error(firstError);
  }

  const complexRef = doc(collection(db, 'complejos'));
  const complexId = complexRef.id;
  const memberRef = doc(db, 'complejos', complexId, 'members', user.uid);
  const colabRef = doc(db, 'collaborators', user.uid);

  let resultSummary: CreateSelfServiceComplexResult = {
    complexId,
    complexName: input.name.trim(),
    timeZone: input.timeZone,
    trialEndsAtMs: Date.now() + ONBOARDING_TRIAL_DURATION_MS,
  };

  await runTransaction(db, async (tx) => {
    const colabSnap = await tx.get(colabRef);
    const existingColab = colabSnap.exists()
      ? (colabSnap.data() as Partial<CollaboratorProfile>)
      : null;

    if (
      environment === 'production' &&
      (existingColab?.selfServiceOnboardingConsumed === true ||
        (Array.isArray(existingColab?.complexIds) && existingColab.complexIds.length > 0) ||
        (Array.isArray(existingColab?.memberships) && existingColab.memberships.length > 0))
    ) {
      throw new Error(
        'Esta cuenta ya tiene un complejo asociado o realizó el alta autónoma. Si necesitás sumar otra sede, contactanos por WhatsApp o correo.'
      );
    }

    const built = buildSelfServiceComplexPayloads({
      complexId,
      user,
      input,
      existingCollaborator: existingColab,
    });

    const { trialEndsAtMs: _ignoredMs, ...complexBase } = built.complexPayload;

    tx.set(complexRef, {
      ...complexBase,
      trialStartedAt: serverTimestamp(),
      trialEndsAt: Timestamp.fromDate(built.trialWindow.trialEndsAtDate),
      onboardingCompletedAt: serverTimestamp(),
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });

    tx.set(memberRef, {
      ...built.memberPayload,
      joinedAt: serverTimestamp(),
    });

    if (!colabSnap.exists()) {
      tx.set(colabRef, {
        ...built.collaboratorBase,
        photoURL: user.photoURL || null,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    } else {
      tx.update(colabRef, {
        ...built.collaboratorBase,
        updatedAt: serverTimestamp(),
      });
    }

    resultSummary = {
      complexId,
      complexName: input.name.trim(),
      timeZone: built.resolvedTimeZone,
      trialEndsAtMs: built.trialWindow.trialEndsAtMs,
    };
  });

  try {
    if (typeof window !== 'undefined') {
      localStorage.setItem('activeComplexId', complexId);
    }
  } catch {}

  return resultSummary;
}
