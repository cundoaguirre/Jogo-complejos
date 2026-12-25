import type { User as FirebaseUser } from 'firebase/auth';
import {
  collection,
  doc,
  runTransaction,
  serverTimestamp,
  Timestamp,
} from 'firebase/firestore';
import { db, FIREBASE_ENVIRONMENT } from './firebase';
import { splitPersonDisplayName } from './authValidation';
import { buildPrivateOwnerDocPayload } from './complexPrivateData';
import { resolveUnifiedSchedule } from './complexProfileSync';
import { isValidTimeZone } from '../shared/temporal/timezone';
import type {
  CollaboratorProfile,
  ComplexCoordinates,
  ComplexLocationSource,
} from '../types';
import { areValidCoordinates, roundCoordinate } from './geolocationTimezone';
import {
  normalizePhoneCountryCode,
  resolveComplexPhoneCountryCode,
  resolveInitialPhoneCountry,
  toE164Phone,
  validateStructuredPhoneInput,
} from '../shared/phone';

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
  ownerPhoneCountryCode?: string;
  // Campos comerciales opcionales por compatibilidad retroactiva
  email?: string;
  phone?: string;
  phoneCountryCode?: string;
}

export interface OnboardingValidationErrors {
  name?: string;
  country?: string;
  province?: string;
  locality?: string;
  address?: string;
  timeZone?: string;
  phone?: string;
  ownerName?: string;
  ownerEmail?: string;
  ownerPhone?: string;
}

export interface CreateSelfServiceComplexResult {
  complexId: string;
  complexName: string;
  timeZone: string;
  trialEndsAtMs: number;
  ownerName?: string;
  alreadyCompleted?: boolean;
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

export function isValidPhoneFormat(
  value: string,
  countryCode?: string | null,
  complexContext?: unknown
): boolean {
  return validateStructuredPhoneInput({
    rawInput: value,
    countryCode,
    complexContext,
  }).isValid;
}

/**
 * Formulario 1 — Mi complejo:
 * Nombre del complejo, País, Provincia/Estado/Departamento, Ciudad/Localidad,
 * Ubicación exacta (dirección + coordenadas/mapa opcional), zona horaria IANA validada
 * y teléfono comercial del complejo (obligatorio).
 */
export function resolveOnboardingComplexCountryCode(params: {
  countryCode?: string;
  country?: string;
  timeZone?: string;
}): string {
  return (
    resolveComplexPhoneCountryCode({
      countryCode: params.countryCode,
      country: params.country,
      timeZone: params.timeZone,
    }) || ''
  );
}

export function validateComplexOnboardingStep1(
  input: Pick<
    ComplexOnboardingInput,
    'name' | 'country' | 'province' | 'locality' | 'address' | 'timeZone' | 'coordinates' | 'locationSource'
  > &
    Partial<
      Pick<ComplexOnboardingInput, 'countryCode' | 'phone' | 'phoneCountryCode'>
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
  const commercialPhone = String(input.phone || '').trim();
  if (!commercialPhone) {
    errors.phone = 'Ingresá el teléfono del complejo.';
  } else {
    const commercialValidation = validateStructuredPhoneInput({
      rawInput: commercialPhone,
      countryCode: input.phoneCountryCode,
      complexContext: {
        countryCode: input.countryCode,
        country: input.country,
        timeZone: input.timeZone,
      },
    });
    if (!commercialValidation.isValid) {
      errors.phone =
        commercialValidation.errorMessage ||
        'Ingresá un teléfono comercial válido.';
    }
  }
  return errors;
}

/**
 * Formulario 2 — Mis datos:
 * Exactamente tres campos: Nombre y apellido, Correo electrónico personal, Número de teléfono.
 */
export function validateComplexOnboardingStep2(
  input: Pick<ComplexOnboardingInput, 'ownerName' | 'ownerEmail' | 'ownerPhone'> &
    Partial<
      Pick<
        ComplexOnboardingInput,
        'ownerPhoneCountryCode' | 'countryCode' | 'country' | 'timeZone'
      >
    >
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
  } else {
    const phoneValidation = validateStructuredPhoneInput({
      rawInput: ownerPhone,
      countryCode: input.ownerPhoneCountryCode,
      complexContext: {
        countryCode: input.countryCode,
        country: input.country,
        timeZone: input.timeZone,
      },
    });
    if (!phoneValidation.isValid) {
      errors.ownerPhone =
        phoneValidation.errorMessage || 'Ingresá un número de teléfono válido.';
    }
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
    verifiedEmail: normalizedAuth,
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

export interface ResolveServerTimeOptions {
  fetchImpl?: typeof fetch;
  origin?: string | null;
  timeoutMs?: number;
  fallbackNowMs?: () => number;
  user?: Pick<FirebaseUser, 'uid'> & {
    getIdTokenResult?: (forceRefresh?: boolean) => Promise<{ issuedAtTime?: string | number }>;
  };
}

export async function resolveAuthoritativeServerNowMs(
  options: ResolveServerTimeOptions = {}
): Promise<{ nowMs: number; source: 'http_date' | 'auth_token' | 'device_clock' }> {
  const fallbackNowMs = options.fallbackNowMs || (() => Date.now());
  const timeoutMs =
    typeof options.timeoutMs === 'number' && options.timeoutMs > 0 ? options.timeoutMs : 2500;
  const fetchImpl =
    options.fetchImpl ??
    (typeof window !== 'undefined' && typeof window.fetch === 'function'
      ? window.fetch.bind(window)
      : typeof fetch === 'function'
        ? fetch
        : undefined);

  const origin =
    options.origin !== undefined
      ? options.origin
      : typeof window !== 'undefined' && window.location?.origin
        ? window.location.origin
        : null;

  if (fetchImpl && origin && /^https?:\/\//i.test(origin)) {
    const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const timer =
      controller && typeof setTimeout === 'function'
        ? setTimeout(() => controller.abort(), timeoutMs)
        : null;

    try {
      const cacheBust = `?_st=${fallbackNowMs()}`;
      const res = await fetchImpl(`${origin.replace(/\/+$/, '')}/${cacheBust}`, {
        method: 'HEAD',
        cache: 'no-store',
        ...(controller ? { signal: controller.signal } : {}),
      });
      const dateHeader = res.headers?.get('date');
      if (dateHeader) {
        const parsedMs = Date.parse(dateHeader);
        if (Number.isFinite(parsedMs) && parsedMs > 1_577_836_800_000) {
          return { nowMs: parsedMs, source: 'http_date' };
        }
      }
    } catch {
      // Continuar con fallback de Firebase Auth o reloj local
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  if (options.user && typeof options.user.getIdTokenResult === 'function') {
    try {
      const tokenResult = await options.user.getIdTokenResult(true);
      const rawIat = tokenResult?.issuedAtTime;
      const parsedIat =
        typeof rawIat === 'number' ? rawIat : typeof rawIat === 'string' ? Date.parse(rawIat) : NaN;
      if (Number.isFinite(parsedIat) && parsedIat > 1_577_836_800_000) {
        return { nowMs: parsedIat, source: 'auth_token' };
      }
    } catch {
      // Continuar con reloj local si Auth falla o está offline
    }
  }

  return { nowMs: fallbackNowMs(), source: 'device_clock' };
}

export function buildSelfServiceComplexPayloads(params: {
  complexId: string;
  user: Pick<FirebaseUser, 'uid' | 'email' | 'displayName' | 'photoURL'>;
  input: ComplexOnboardingInput;
  existingCollaborator?: Partial<CollaboratorProfile> | null;
  nowMs?: number;
  operationId?: string;
  environment?: 'staging' | 'production';
}) {
  const {
    complexId,
    user,
    input,
    existingCollaborator,
    nowMs = Date.now(),
    operationId,
    environment = 'staging',
  } = params;
  const cleanOperationId =
    typeof operationId === 'string' && operationId.trim().length > 0 ? operationId.trim() : '';

  const cleanName = input.name.trim();
  const normalizedAuthEmail = (user.email || '').trim().toLowerCase();
  const normalizedDeclaredEmail = input.ownerEmail.trim().toLowerCase();
  const cleanOwnerEmail = normalizedAuthEmail || normalizedDeclaredEmail;
  const cleanAddress = input.address.trim();
  const cleanLocality = String(input.locality || '').trim();
  const cleanProvince = String(input.province || '').trim();
  const cleanCountry = String(input.country || '').trim();
  const cleanCountryCode =
    String(input.countryCode || '').trim().toUpperCase() ||
    resolveComplexPhoneCountryCode({ country: cleanCountry }) ||
    '';
  const cleanOwnerPhoneRaw = input.ownerPhone.trim();
  const resolvedOwnerPhoneCountry =
    normalizePhoneCountryCode(input.ownerPhoneCountryCode) ??
    resolveInitialPhoneCountry({
      existingPhone: cleanOwnerPhoneRaw,
      complexContext: {
        countryCode: cleanCountryCode,
        country: cleanCountry,
        timeZone: input.timeZone,
      },
    });
  const cleanOwnerPhone =
    toE164Phone(cleanOwnerPhoneRaw, resolvedOwnerPhoneCountry) || cleanOwnerPhoneRaw;
  const cleanCommercialEmail = String(input.email || '').trim().toLowerCase();
  const explicitCommercialPhone = String(input.phone || '').trim();
  const resolvedCommercialPhoneCountry = explicitCommercialPhone
    ? normalizePhoneCountryCode(input.phoneCountryCode) ??
      resolveInitialPhoneCountry({
        existingPhone: explicitCommercialPhone,
        complexContext: {
          countryCode: cleanCountryCode,
          country: cleanCountry,
          timeZone: input.timeZone,
        },
      })
    : null;
  const cleanCommercialPhone = explicitCommercialPhone
    ? toE164Phone(explicitCommercialPhone, resolvedCommercialPhoneCountry) || ''
    : '';
  const cleanOwnerName =
    input.ownerName.trim() || user.displayName?.trim() || cleanOwnerEmail.split('@')[0] || 'Propietario';
  const ownerNameParts = splitPersonDisplayName(cleanOwnerName);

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
    ...(cleanCommercialEmail ? { email: cleanCommercialEmail } : {}),
    ...(cleanCommercialPhone ? { phone: cleanCommercialPhone } : {}),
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
    ...(environment === 'production'
      ? {
          // Transitional compatibility: deployed firestore.rules (isValidSelfServiceComplexCreate)
          // still requires ownerEmail and ownerPhone on complejos/{complexId}.
          // ownerName is NOT required by Production rules and lives canonically in collaborators/{uid}.
          ownerEmail: cleanOwnerEmail,
          ownerPhone: cleanOwnerPhone,
        }
      : {}),
    isActivated: true,
    activatedAt: null,
    clientStatus: 'trial',
    trialEndsAtMs: trialWindow.trialEndsAtMs,
    onboardingSource: 'self_service',
    ...(cleanOperationId ? { selfServiceOperationId: cleanOperationId } : {}),
  };

  const privateOwnerPayload = buildPrivateOwnerDocPayload({
    complexId,
    ownerUid: user.uid,
    ownerEmail: cleanOwnerEmail,
    ownerName: cleanOwnerName,
  });

  const memberPayload = {
    uid: user.uid,
    email: cleanOwnerEmail,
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

  const normalizedColabEmail = (existingCollaborator?.email || '').trim().toLowerCase();
  const collaboratorBase = {
    uid: existingCollaborator?.uid || user.uid,
    email: normalizedColabEmail || cleanOwnerEmail || null,
    name: cleanOwnerName || existingCollaborator?.name || '',
    ...(ownerNameParts.firstName ? { firstName: ownerNameParts.firstName } : {}),
    ...(ownerNameParts.lastName ? { lastName: ownerNameParts.lastName } : {}),
    ...(cleanOwnerPhone ? { phone: cleanOwnerPhone } : {}),
    activeComplexId: complexId,
    complexIds: nextIds,
    memberships: nextMemberships,
    selfServiceOnboardingConsumed: true,
    selfServiceComplexId: complexId,
    ...(cleanOperationId ? { selfServiceOperationId: cleanOperationId } : {}),
  };

  return {
    complexPayload,
    privateOwnerPayload,
    memberPayload,
    collaboratorBase,
    trialWindow,
    resolvedTimeZone: resolvedSchedule.timeZone,
  };
}

export interface SelfServiceOnboardingTxLike {
  get(ref: any): Promise<{ exists(): boolean; data(): any }>;
  set(ref: any, data: Record<string, any>): void;
  update(ref: any, data: Record<string, any>): void;
}

export interface CreateSelfServiceComplexDeps {
  resolveServerNowMs?: () => Promise<number>;
  operationId?: string;
  firestore?: {
    createComplexDocRef: () => any;
    docRef: (...segments: string[]) => any;
    runTransaction: <T>(fn: (tx: SelfServiceOnboardingTxLike) => Promise<T>) => Promise<T>;
    serverTimestamp: () => any;
    timestampFromDate: (date: Date) => any;
  };
}

export async function createSelfServiceComplexOnboarding(
  user: Pick<FirebaseUser, 'uid' | 'email' | 'emailVerified' | 'displayName' | 'photoURL'> & {
    getIdTokenResult?: (forceRefresh?: boolean) => Promise<{ issuedAtTime?: string | number }>;
  },
  input: ComplexOnboardingInput,
  environment: 'staging' | 'production' = FIREBASE_ENVIRONMENT,
  authMethod: 'google' | 'email_password' = 'google',
  deps?: CreateSelfServiceComplexDeps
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

  const authoritativeNowMs = deps?.resolveServerNowMs
    ? await deps.resolveServerNowMs()
    : (await resolveAuthoritativeServerNowMs({ user })).nowMs;

  const fsAdapter = deps?.firestore ?? {
    createComplexDocRef: () => doc(collection(db, 'complejos')),
    docRef: (...segments: string[]) => doc(db, ...(segments as [string, ...string[]])),
    runTransaction: <T>(fn: (tx: SelfServiceOnboardingTxLike) => Promise<T>) =>
      runTransaction(db, (tx) => fn(tx as unknown as SelfServiceOnboardingTxLike)),
    serverTimestamp: () => serverTimestamp(),
    timestampFromDate: (date: Date) => Timestamp.fromDate(date),
  };

  const complexRef = fsAdapter.createComplexDocRef();
  const complexId = String(complexRef.id);
  const memberRef = fsAdapter.docRef('complejos', complexId, 'members', user.uid);
  const colabRef = fsAdapter.docRef('collaborators', user.uid);
  const cleanOperationId =
    typeof deps?.operationId === 'string' && deps.operationId.trim().length > 0
      ? deps.operationId.trim()
      : undefined;

  let resultSummary: CreateSelfServiceComplexResult = {
    complexId,
    complexName: input.name.trim(),
    timeZone: input.timeZone,
    trialEndsAtMs: authoritativeNowMs + ONBOARDING_TRIAL_DURATION_MS,
    ownerName: input.ownerName.trim() || undefined,
  };

  await fsAdapter.runTransaction(async (tx) => {
    const colabSnap = await tx.get(colabRef);
    const existingColab = colabSnap.exists()
      ? (colabSnap.data() as (Partial<CollaboratorProfile> & { selfServiceOperationId?: string }) | null)
      : null;

    if (existingColab?.selfServiceOnboardingConsumed === true) {
      const existingCid =
        typeof existingColab.selfServiceComplexId === 'string'
          ? existingColab.selfServiceComplexId.trim()
          : '';
      if (
        cleanOperationId &&
        existingCid &&
        existingColab.selfServiceOperationId === cleanOperationId
      ) {
        const existingCompSnap = await tx.get(fsAdapter.docRef('complejos', existingCid));
        const existingCompData = existingCompSnap.exists() ? existingCompSnap.data() : null;
        const membershipMatch = Array.isArray(existingColab.memberships)
          ? existingColab.memberships.find((m) => m?.complexId === existingCid)
          : undefined;
        resultSummary = {
          complexId: existingCid,
          complexName:
            (existingCompData?.name as string) ||
            membershipMatch?.complexName ||
            input.name.trim(),
          timeZone: (existingCompData?.timeZone as string) || input.timeZone,
          trialEndsAtMs:
            typeof existingCompData?.trialEndsAt?.toMillis === 'function'
              ? existingCompData.trialEndsAt.toMillis()
              : authoritativeNowMs + ONBOARDING_TRIAL_DURATION_MS,
          ownerName: input.ownerName.trim() || undefined,
          alreadyCompleted: true,
        };
        return;
      }

      throw new Error(
        'Esta cuenta ya tiene un complejo asociado o realizó el alta autónoma. Si necesitás sumar otra sede, contactanos por WhatsApp o correo.'
      );
    }

    const hasNonSandboxComplex =
      (Array.isArray(existingColab?.complexIds) &&
        existingColab.complexIds.some(
          (id) => typeof id === 'string' && id.trim().length > 0 && !id.startsWith('staging-sandbox-')
        )) ||
      (Array.isArray(existingColab?.memberships) &&
        existingColab.memberships.some(
          (m) =>
            typeof m?.complexId === 'string' &&
            m.complexId.trim().length > 0 &&
            !m.complexId.startsWith('staging-sandbox-')
        ));

    if (
      (environment === 'production' &&
        ((Array.isArray(existingColab?.complexIds) && existingColab.complexIds.length > 0) ||
          (Array.isArray(existingColab?.memberships) && existingColab.memberships.length > 0))) ||
      (environment === 'staging' && hasNonSandboxComplex)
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
      nowMs: authoritativeNowMs,
      operationId: cleanOperationId,
      environment,
    });

    const { trialEndsAtMs: _ignoredMs, ...complexBase } = built.complexPayload;

    tx.set(complexRef, {
      ...complexBase,
      trialStartedAt: fsAdapter.serverTimestamp(),
      trialEndsAt: fsAdapter.timestampFromDate(built.trialWindow.trialEndsAtDate),
      onboardingCompletedAt: fsAdapter.serverTimestamp(),
      createdAt: fsAdapter.serverTimestamp(),
      updatedAt: fsAdapter.serverTimestamp(),
    });

    if (environment === 'staging') {
      const privateOwnerRef = fsAdapter.docRef('complejos', complexId, 'private', 'owner');
      tx.set(privateOwnerRef, {
        ...built.privateOwnerPayload,
        createdAt: fsAdapter.serverTimestamp(),
        updatedAt: fsAdapter.serverTimestamp(),
      });
    }

    tx.set(memberRef, {
      ...built.memberPayload,
      joinedAt: fsAdapter.serverTimestamp(),
    });

    if (!colabSnap.exists()) {
      tx.set(colabRef, {
        ...built.collaboratorBase,
        photoURL: user.photoURL || null,
        createdAt: fsAdapter.serverTimestamp(),
        updatedAt: fsAdapter.serverTimestamp(),
      });
    } else {
      // Transitional compatibility: deployed Production firestore.rules
      // (isLegitimateSelfServiceOnboardingCollaboratorUpdateData) does not yet allow
      // firstName/lastName/phone inside affectedKeys() on collaborator UPDATE.
      // New collaborator CREATE above always persists all personal fields in both environments.
      const colabUpdatePayload: Record<string, any> = { ...built.collaboratorBase };
      if (environment === 'production') {
        delete colabUpdatePayload.firstName;
        delete colabUpdatePayload.lastName;
        delete colabUpdatePayload.phone;
      }
      tx.update(colabRef, {
        ...colabUpdatePayload,
        updatedAt: fsAdapter.serverTimestamp(),
      });
    }

    resultSummary = {
      complexId,
      complexName: input.name.trim(),
      timeZone: built.resolvedTimeZone,
      trialEndsAtMs: built.trialWindow.trialEndsAtMs,
      ownerName: input.ownerName.trim() || undefined,
    };
  });

  try {
    if (typeof window !== 'undefined') {
      localStorage.setItem('activeComplexId', resultSummary.complexId);
    }
  } catch {}

  return resultSummary;
}
