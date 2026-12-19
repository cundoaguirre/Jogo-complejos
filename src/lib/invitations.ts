import { 
  doc, 
  getDoc,
  getDocs,
  setDoc, 
  updateDoc,
  collection,
  query,
  where,
  limit,
  serverTimestamp, 
  runTransaction,
  Timestamp 
} from 'firebase/firestore';
import { User as FirebaseUser } from 'firebase/auth';
import { db, FIREBASE_ENVIRONMENT } from './firebase';
import {
  isAiStudioOrLocalHostname,
  isAllowedPublicHostnameForEnvironment,
  normalizeOriginUrl,
  type PublicOriginEnvironment,
} from './publicOrigin';
import {
  COMPLEX_PRIVATE_OWNER_DOC_ID,
  COMPLEX_PRIVATE_SUBCOLLECTION,
  MEMBER_INVITE_TOKENS_SUBCOLLECTION,
  buildPrivateOwnerDocPayload,
  isValidMemberInviteTokenValue,
} from './complexPrivateData';
import { instrumentedGetDoc, instrumentedGetDocs } from '../shared/data';
import {
  normalizePhoneCountryCode,
  resolveComplexPhoneCountryCode,
  resolveInitialPhoneCountry,
  toE164Phone,
} from '../shared/phone';
import type { SaaSInvitation, ComplexMembership, CollaboratorProfile } from '../types';

declare const __JOGO_FIREBASE_BUILD_ENV__: 'staging' | 'production' | undefined;

export interface InvitationValidationResult {
  valid: boolean;
  reason?: 'not_found' | 'claimed' | 'expired' | 'revoked' | 'error';
  invitation?: SaaSInvitation;
  documentId?: string;
  complexName?: string;
  complexCountryCode?: string;
  complexCountry?: string;
  complexTimeZone?: string;
  errorMessage?: string;
  isMemberInvite?: boolean;
  complexId?: string;
}

export interface InviteClaimProfileInput {
  firstName?: string;
  lastName?: string;
  email?: string;
  phone?: string;
  phoneCountryCode?: string;
}

export interface ClaimSaasInvitationOptions {
  knownInviteDocId?: string;
  profile?: InviteClaimProfileInput;
  requireVerifiedEmail?: boolean;
  environment?: 'staging' | 'production';
}

export interface ClaimSaasInvitationResult {
  success: boolean;
  complexId: string;
  complexName: string;
  role?: 'owner' | 'manager' | 'staff' | string;
  isMemberInvite?: boolean;
}

const PRODUCTION_FALLBACK_ORIGIN =
  typeof __JOGO_FIREBASE_BUILD_ENV__ !== 'undefined' && __JOGO_FIREBASE_BUILD_ENV__ === 'staging'
    ? ''
    : 'https://jogo-complejos.vercel.app';

export const DEFAULT_PUBLIC_APP_URL =
  FIREBASE_ENVIRONMENT === 'staging' ? '' : PRODUCTION_FALLBACK_ORIGIN;

export function isAiStudioOrLocalOrigin(hostname?: string): boolean {
  return isAiStudioOrLocalHostname(hostname);
}

export interface GetPublicAppOriginOptions {
  environment?: PublicOriginEnvironment;
  envPublicAppUrl?: string | null;
  windowOrigin?: string | null;
}

/**
 * Resolves the canonical public web/PWA origin isolated by environment.
 * - Staging: accepts only Staging hosting origins, ignores Vercel/Production URLs,
 *   never falls back to Production, and throws explicitly if no valid URL is available.
 * - Production: prioritizes configuredUrl / VITE_PUBLIC_APP_URL / window.origin (ignoring
 *   Staging, localhost, and AI Studio Preview) and falls back to the Production Vercel origin.
 */
export function getPublicAppOrigin(
  configuredUrl?: string | null,
  options?: GetPublicAppOriginOptions
): string {
  const env: PublicOriginEnvironment = options?.environment ?? FIREBASE_ENVIRONMENT;
  const isAllowed = (origin: string): boolean => {
    try {
      return isAllowedPublicHostnameForEnvironment(new URL(origin).hostname, env);
    } catch {
      return false;
    }
  };

  const fromConfig = normalizeOriginUrl(configuredUrl);
  if (fromConfig && isAllowed(fromConfig)) {
    return fromConfig;
  }

  const rawEnvUrl =
    options && 'envPublicAppUrl' in options
      ? options.envPublicAppUrl
      : typeof import.meta !== 'undefined'
        ? (import.meta as any).env?.VITE_PUBLIC_APP_URL
        : '';
  const trimmedEnvUrl = typeof rawEnvUrl === 'string' ? rawEnvUrl.trim() : '';
  if (trimmedEnvUrl) {
    const fromEnv = normalizeOriginUrl(trimmedEnvUrl);
    if (!fromEnv || !isAllowed(fromEnv)) {
      throw new Error(
        `[InviteOrigin] VITE_PUBLIC_APP_URL inválida o cruzada para entorno ${env}: "${trimmedEnvUrl}".`
      );
    }
    return fromEnv;
  }

  const rawWindowOrigin =
    options && 'windowOrigin' in options
      ? options.windowOrigin
      : typeof window !== 'undefined'
        ? window.location.origin
        : '';
  const fromWindow = normalizeOriginUrl(rawWindowOrigin);
  if (fromWindow && isAllowed(fromWindow)) {
    return fromWindow;
  }

  if (env === 'staging') {
    const exampleHint =
      typeof __JOGO_FIREBASE_BUILD_ENV__ !== 'undefined' && __JOGO_FIREBASE_BUILD_ENV__ === 'production'
        ? ''
        : ' (ej: https://jogo-complejos-staging.web.app)';
    throw new Error(
      `[InviteOrigin] Falta VITE_PUBLIC_APP_URL obligatoria para Staging${exampleHint}. Se bloqueó cualquier fallback a Producción.`
    );
  }

  return PRODUCTION_FALLBACK_ORIGIN;
}

/**
 * Normalizes and extracts milliseconds timestamp from multiple date representations
 * (Firestore Timestamp, Date, number, ISO string) with zero timezone ambiguity.
 */
export function parseTrialExpiration(val: any): number | null {
  if (!val) return null;
  if (typeof val.toMillis === 'function') {
    const ms = val.toMillis();
    return isNaN(ms) ? null : ms;
  }
  if (typeof val.toDate === 'function') {
    const ms = val.toDate().getTime();
    return isNaN(ms) ? null : ms;
  }
  if (typeof val.seconds === 'number') {
    return val.seconds * 1000 + (val.nanoseconds ? Math.floor(val.nanoseconds / 1000000) : 0);
  }
  if (val instanceof Date) {
    const ms = val.getTime();
    return isNaN(ms) ? null : ms;
  }
  if (typeof val === 'number') {
    return val < 10000000000 ? val * 1000 : val;
  }
  if (typeof val === 'string') {
    const parsed = Date.parse(val);
    return isNaN(parsed) ? null : parsed;
  }
  return null;
}

function extractComplexPhoneContext(data: any): {
  complexCountryCode?: string;
  complexCountry?: string;
  complexTimeZone?: string;
} {
  if (!data || typeof data !== 'object') return {};

  const resolvedIso = resolveComplexPhoneCountryCode(data);
  const rawCountry = [
    data.country,
    data.pais,
    data.location?.country,
    data.address?.country,
  ].find((v) => typeof v === 'string' && v.trim().length > 0);
  const rawTimeZone = [
    data.timeZone,
    data.timezone,
    data.schedule?.timeZone,
  ].find((v) => typeof v === 'string' && v.trim().length > 0);

  return {
    ...(resolvedIso ? { complexCountryCode: resolvedIso } : {}),
    ...(typeof rawCountry === 'string' ? { complexCountry: rawCountry.trim() } : {}),
    ...(typeof rawTimeZone === 'string' ? { complexTimeZone: rawTimeZone.trim() } : {}),
  };
}

/**
 * Evaluates whether a complex is commercially authorized:
 * active -> true
 * trial && all present trial end fields (trialEndsAt, trialEndDate) > now -> true
 * trial && missing/invalid/expired -> false (DENIED)
 * paused -> false (DENIED)
 * inactive -> false (DENIED)
 */
export function isComplexCommerciallyAuthorized(
  complexData: any,
  nowMs: number = Date.now(),
  environment: 'staging' | 'production' = FIREBASE_ENVIRONMENT
): boolean {
  if (!complexData) return false;
  if (environment === 'staging') {
    return true;
  }
  const rawStatus = (complexData.clientStatus || '').toString().toLowerCase().trim();
  if (rawStatus === 'active') {
    return true;
  }
  if (rawStatus === 'trial') {
    const hasTrialEndsAt =
      'trialEndsAt' in complexData &&
      complexData.trialEndsAt !== undefined &&
      complexData.trialEndsAt !== null;
    const hasTrialEndDate =
      'trialEndDate' in complexData &&
      complexData.trialEndDate !== undefined &&
      complexData.trialEndDate !== null;

    if (!hasTrialEndsAt && !hasTrialEndDate) {
      return false;
    }

    if (hasTrialEndsAt) {
      const endsAtMs = parseTrialExpiration(complexData.trialEndsAt);
      if (endsAtMs === null || nowMs >= endsAtMs) {
        return false;
      }
    }

    if (hasTrialEndDate) {
      const endDateMs = parseTrialExpiration(complexData.trialEndDate);
      if (endDateMs === null || nowMs >= endDateMs) {
        return false;
      }
    }

    return true;
  }
  return false;
}

/**
 * Validates a single SaaS Invitation by token
 */
export async function validateSaasInvitation(token: string): Promise<InvitationValidationResult> {
  const cleanToken = token.trim();
  if (!cleanToken) {
    return { valid: false, reason: 'not_found' };
  }

  const effectiveEnv: 'staging' | 'production' =
    FIREBASE_ENVIRONMENT === 'staging' ? 'staging' : 'production';

  // Handle reusable member invitation links: member-{complexId}-{token}
  if (cleanToken.startsWith('member-')) {
    const rest = cleanToken.slice('member-'.length);
    const lastDash = rest.lastIndexOf('-');
    if (lastDash === -1) {
      return { valid: false, reason: 'not_found' };
    }
    const complexId = rest.slice(0, lastDash);
    const inviteToken = rest.slice(lastDash + 1);
    if (!complexId || !inviteToken) {
      return { valid: false, reason: 'not_found' };
    }

    try {
      if (effectiveEnv === 'staging') {
        if (!isValidMemberInviteTokenValue(complexId) || !isValidMemberInviteTokenValue(inviteToken)) {
          return {
            valid: false,
            reason: 'not_found',
            complexId,
            isMemberInvite: true,
            errorMessage: 'Este enlace de invitación no tiene un formato válido.',
          };
        }

        const tokenSnap = await instrumentedGetDoc(
          doc(db, 'complejos', complexId, MEMBER_INVITE_TOKENS_SUBCOLLECTION, inviteToken),
          {
            module: 'invitations',
            operation: 'validate_member_invite_token',
            collection: 'member_invite_tokens',
            complexId,
            getDocImpl: getDoc,
          }
        );

        if (!tokenSnap.exists()) {
          return {
            valid: false,
            reason: 'not_found',
            complexId,
            isMemberInvite: true,
            errorMessage:
              'Este enlace de invitación aún no está sincronizado o ya no es válido. Pedile al propietario del complejo que abra su panel en Jogo o te envíe un enlace nuevo.',
          };
        }

        const tData = tokenSnap.data() || {};
        const compName = tData.complexName || 'Mi Complejo';
        if (!tData.enabled || (tData.token && tData.token !== inviteToken)) {
          return {
            valid: false,
            reason: 'revoked',
            complexName: compName,
            complexId,
            isMemberInvite: true,
            errorMessage: 'El enlace de invitación para este complejo fue pausado o restablecido.',
          };
        }

        return {
          valid: true,
          isMemberInvite: true,
          complexId,
          complexName: compName,
          ...extractComplexPhoneContext(tData),
          invitation: {
            token: cleanToken,
            complexId,
            complexName: compName,
            role: 'staff',
            status: 'pending',
            createdAt: tData.createdAt,
            expiresAt: null,
          },
        };
      }

      const compSnap = await instrumentedGetDoc(doc(db, 'complejos', complexId), {
        module: 'invitations',
        operation: 'validate_member_invite_complex',
        collection: 'complejos',
        complexId,
        getDocImpl: getDoc,
      });

      if (!compSnap || !compSnap.exists()) {
        return { valid: false, reason: 'not_found' };
      }
      const cData = compSnap.data();
      const compName = cData.name || cData.company || 'Mi Complejo';

      if (!cData.memberInviteEnabled || cData.memberInviteToken !== inviteToken) {
        return {
          valid: false,
          reason: 'revoked',
          complexName: compName,
          complexId,
          isMemberInvite: true,
          errorMessage: 'El enlace de invitación para este complejo fue pausado o restablecido.',
        };
      }

      if (!isComplexCommerciallyAuthorized(cData, Date.now(), effectiveEnv)) {
        return {
          valid: false,
          reason: 'revoked',
          complexName: compName,
          complexId,
          isMemberInvite: true,
          errorMessage: 'Este complejo no se encuentra activo actualmente para incorporar nuevos miembros.',
        };
      }

      return {
        valid: true,
        isMemberInvite: true,
        complexId,
        complexName: compName,
        ...extractComplexPhoneContext(cData),
        invitation: {
          token: cleanToken,
          complexId,
          complexName: compName,
          role: 'staff',
          status: 'pending',
          createdAt: cData.createdAt,
          expiresAt: null,
        },
      };
    } catch (err: any) {
      console.error('[Invitations] Error validating member invite token:', err);
      return {
        valid: false,
        reason: 'error',
        errorMessage: err.message || 'Error validando enlace de invitación',
      };
    }
  }

  try {
    let inviteDoc = null;
    try {
      const directDoc = await instrumentedGetDoc(doc(db, 'saasInvitations', cleanToken), {
        module: 'invitations',
        operation: 'validate_invite_direct',
        collection: 'saasInvitations',
        getDocImpl: getDoc,
      });
      if (directDoc.exists()) {
        inviteDoc = directDoc;
      }
    } catch {
      // Fallback silently if direct get failed
    }

    if (!inviteDoc) {
      try {
        const q = query(
          collection(db, 'saasInvitations'),
          where('token', '==', cleanToken),
          limit(1)
        );
        const snap = await instrumentedGetDocs(q, {
          module: 'invitations',
          operation: 'validate_invite_by_token',
          collection: 'saasInvitations',
          getDocsImpl: getDocs,
        });
        if (!snap.empty) {
          inviteDoc = snap.docs[0];
        }
      } catch {
        // Fallback silently if query failed
      }
    }

    if (!inviteDoc) {
      return { valid: false, reason: 'not_found' };
    }

    const documentId = inviteDoc.id;
    const invData = inviteDoc.data() as SaaSInvitation;
    const inv: SaaSInvitation = {
      ...invData,
      id: documentId,
      token: invData.token || cleanToken
    };

    if (inv.status === 'claimed') {
      return { valid: false, reason: 'claimed', invitation: inv, documentId, complexId: inv.complexId, complexName: inv.complexName };
    }

    if (inv.status === 'revoked') {
      return { valid: false, reason: 'revoked', invitation: inv, documentId, complexId: inv.complexId, complexName: inv.complexName };
    }

    // Check expiration
    const now = Date.now();
    let expiresMs = 0;
    if (inv.expiresAt) {
      if (typeof inv.expiresAt.toMillis === 'function') {
        expiresMs = inv.expiresAt.toMillis();
      } else if (inv.expiresAt.seconds) {
        expiresMs = inv.expiresAt.seconds * 1000;
      } else {
        expiresMs = new Date(inv.expiresAt).getTime();
      }
    }

    if (expiresMs && expiresMs <= now) {
      return { valid: false, reason: 'expired', invitation: inv, documentId, complexId: inv.complexId, complexName: inv.complexName };
    }

    if (inv.status !== 'pending') {
      return { valid: false, reason: 'revoked', invitation: inv, documentId, complexId: inv.complexId, complexName: inv.complexName };
    }

    // Fetch complex name and country context (already 1 read, 0 extra reads)
    let complexName = inv.complexName || 'Mi Complejo Deportivo';
    let complexCountryCode: string | undefined;
    let complexCountry: string | undefined;
    let complexTimeZone: string | undefined;
    if (inv.complexId) {
      try {
        const compSnap = await instrumentedGetDoc(doc(db, 'complejos', inv.complexId), {
          module: 'invitations',
          operation: 'validate_invite_fetch_complex',
          collection: 'complejos',
          complexId: inv.complexId,
          getDocImpl: getDoc,
        });
        if (compSnap.exists()) {
          const compData = compSnap.data();
          complexName = compData.name || compData.company || complexName;
          const phoneCtx = extractComplexPhoneContext(compData);
          complexCountryCode = phoneCtx.complexCountryCode;
          complexCountry = phoneCtx.complexCountry;
          complexTimeZone = phoneCtx.complexTimeZone;
        }
      } catch (e) {
        console.warn('[Invitations] Could not read complex metadata:', e);
      }
    }

    return {
      valid: true,
      invitation: inv,
      documentId,
      complexId: inv.complexId,
      complexName,
      ...(complexCountryCode ? { complexCountryCode } : {}),
      ...(complexCountry ? { complexCountry } : {}),
      ...(complexTimeZone ? { complexTimeZone } : {}),
    };
  } catch (err: any) {
    console.error('[Invitations] Error validating token:', err);
    return {
      valid: false,
      reason: 'error',
      errorMessage: err.message || 'Error validando invitación'
    };
  }
}

/**
 * Claims a SaaS invitation or reusable member link atomically via runTransaction.
 * Prevents race conditions, enforces role integrity, stores personal profile on
 * collaborators/{uid} without altering existing account emails or complex info,
 * and preserves existing user memberships.
 */
export async function claimSaasInvitation(
  token: string, 
  user: FirebaseUser,
  knownInviteDocIdOrOptions?: string | ClaimSaasInvitationOptions,
  maybeOptions?: ClaimSaasInvitationOptions
): Promise<ClaimSaasInvitationResult> {
  const cleanToken = token.trim();
  if (!cleanToken) {
    throw new Error('Token de invitación inválido.');
  }
  if (!user || !user.uid) {
    throw new Error('Usuario no autenticado.');
  }

  const options: ClaimSaasInvitationOptions =
    typeof knownInviteDocIdOrOptions === 'string'
      ? { knownInviteDocId: knownInviteDocIdOrOptions, ...(maybeOptions || {}) }
      : { ...(knownInviteDocIdOrOptions || {}), ...(maybeOptions || {}) };

  const knownInviteDocId = options.knownInviteDocId;
  const profile = options.profile;
  const effectiveEnv: 'staging' | 'production' =
    options.environment ?? (FIREBASE_ENVIRONMENT === 'staging' ? 'staging' : 'production');

  if (options.requireVerifiedEmail && user.emailVerified !== true) {
    throw new Error('Debés verificar tu correo electrónico antes de completar el acceso al complejo.');
  }

  const cleanUserEmail = (user.email || '').trim().toLowerCase();
  const cleanDeclaredEmail = (profile?.email || '').trim().toLowerCase();
  if (cleanDeclaredEmail && cleanUserEmail && cleanDeclaredEmail !== cleanUserEmail) {
    throw new Error(
      `El correo ingresado (${profile?.email?.trim()}) no coincide con tu cuenta autenticada (${user.email}).`
    );
  }

  const cleanFirstNameInput = (profile?.firstName || '').trim();
  const cleanLastNameInput = (profile?.lastName || '').trim();
  const cleanPhoneInput = (profile?.phone || '').trim();

  // Handle reusable member invitation claim: member-{complexId}-{token}
  if (cleanToken.startsWith('member-')) {
    const rest = cleanToken.slice('member-'.length);
    const lastDash = rest.lastIndexOf('-');
    if (lastDash === -1) {
      throw new Error('Token de invitación a miembros inválido.');
    }
    const complexId = rest.slice(0, lastDash);
    const inviteToken = rest.slice(lastDash + 1);
    if (!complexId || !inviteToken) {
      throw new Error('Token de invitación a miembros inválido.');
    }

    if (effectiveEnv === 'staging') {
      if (!isValidMemberInviteTokenValue(complexId) || !isValidMemberInviteTokenValue(inviteToken)) {
        throw new Error('Token de invitación a miembros inválido.');
      }
    }

    const complexRef = doc(db, 'complejos', complexId);
    const tokenRef = doc(db, 'complejos', complexId, MEMBER_INVITE_TOKENS_SUBCOLLECTION, inviteToken);
    const memberRef = doc(db, 'complejos', complexId, 'members', user.uid);
    const colabRef = doc(db, 'collaborators', user.uid);

    const txResult = await runTransaction(db, async (transaction) => {
      let cData: Record<string, any> | null = null;
      let memberSnap: any;
      let colabSnap: any;

      if (effectiveEnv === 'staging') {
        // 3 reads: token doc + member doc + collaborator doc (never reads complejos/{id})
        const [tokenSnap, mSnap, cSnap] = await Promise.all([
          transaction.get(tokenRef),
          transaction.get(memberRef),
          transaction.get(colabRef),
        ]);
        memberSnap = mSnap;
        colabSnap = cSnap;

        if (!tokenSnap.exists()) {
          throw new Error(
            'Este enlace de invitación aún no está sincronizado o fue actualizado. Pedile al propietario del complejo que abra su panel en Jogo o te envíe un enlace nuevo.'
          );
        }

        const tData = tokenSnap.data() || {};
        if (!tData.enabled || (tData.token && tData.token !== inviteToken)) {
          throw new Error('Este enlace de invitación ya no está activo.');
        }
        cData = {
          name: tData.complexName || 'Mi Complejo',
          countryCode: tData.countryCode,
          country: tData.country,
          timeZone: tData.timeZone,
        };
      } else {
        // Production: original 3 doc reads
        const [compSnap, mSnap, cSnap] = await Promise.all([
          transaction.get(complexRef),
          transaction.get(memberRef),
          transaction.get(colabRef),
        ]);
        memberSnap = mSnap;
        colabSnap = cSnap;

        if (!compSnap.exists()) {
          throw new Error('El complejo no existe.');
        }

        const prodData = compSnap.data();
        if (!prodData.memberInviteEnabled || prodData.memberInviteToken !== inviteToken) {
          throw new Error('Este enlace de invitación ya no está activo.');
        }
        if (!isComplexCommerciallyAuthorized(prodData, Date.now(), effectiveEnv)) {
          throw new Error('Este complejo no se encuentra activo para incorporar nuevos miembros.');
        }
        cData = prodData;
      }

      const compName = cData?.name || cData?.company || 'Mi Complejo';
      const existingColab = colabSnap.exists() ? (colabSnap.data() as CollaboratorProfile) : null;

      let resolvedMemberRole: 'owner' | 'manager' | 'staff' = 'staff';
      if (cData?.ownerUid && cData.ownerUid === user.uid) {
        resolvedMemberRole = 'owner';
      } else if (memberSnap.exists()) {
        const existingRole = (memberSnap.data()?.role || '').toString().toLowerCase().trim();
        if (existingRole === 'owner' || existingRole === 'propietario') {
          resolvedMemberRole = 'owner';
        } else if (existingRole === 'manager' || existingRole === 'encargado') {
          resolvedMemberRole = 'manager';
        }
      }

      const existingFirstName = (existingColab?.firstName || '').trim();
      const existingLastName = (existingColab?.lastName || '').trim();
      const existingName = (existingColab?.name || '').trim();
      const existingPhone = (existingColab?.phone || '').trim();

      const resolvedFirstName = (cleanFirstNameInput || existingFirstName).slice(0, 120);
      const resolvedLastName = (cleanLastNameInput || existingLastName).slice(0, 120);
      const combinedName = [resolvedFirstName, resolvedLastName]
        .filter(Boolean)
        .join(' ')
        .replace(/\s+/g, ' ')
        .trim();
      const resolvedFullName = (
        combinedName ||
        existingName ||
        (user.displayName || '').trim() ||
        user.email?.split('@')[0] ||
        'Miembro'
      ).slice(0, 160);
      const resolvedPhoneCountry =
        normalizePhoneCountryCode(profile?.phoneCountryCode) ??
        resolveInitialPhoneCountry({
          existingPhone: cleanPhoneInput,
          complexContext: cData,
        });
      const normalizedPhoneInput = cleanPhoneInput
        ? toE164Phone(cleanPhoneInput, resolvedPhoneCountry) || cleanPhoneInput
        : '';
      const resolvedPhone = (normalizedPhoneInput || existingPhone).slice(0, 40);

      // 1. Create canonical membership doc if absent; sync displayName if changed (never store phone or alter role)
      if (!memberSnap.exists()) {
        transaction.set(memberRef, {
          uid: user.uid,
          email: user.email || '',
          displayName: resolvedFullName,
          photoURL: user.photoURL || null,
          role: resolvedMemberRole === 'owner' ? 'owner' : 'staff',
          inviteToken,
          joinedAt: serverTimestamp(),
        });
      } else if (combinedName) {
        const existingMemberDisplayName = (memberSnap.data()?.displayName || '').toString().trim();
        const targetDisplayName = combinedName.slice(0, 160);
        if (targetDisplayName && targetDisplayName !== existingMemberDisplayName) {
          transaction.update(memberRef, {
            displayName: targetDisplayName,
            updatedAt: serverTimestamp(),
          });
        }
      }

      // 2. Atomically create or update collaborator profile preserving existing email & memberships
      if (!colabSnap.exists()) {
        transaction.set(colabRef, {
          uid: user.uid,
          email: user.email || null,
          name: resolvedFullName,
          ...(resolvedFirstName ? { firstName: resolvedFirstName } : {}),
          ...(resolvedLastName ? { lastName: resolvedLastName } : {}),
          ...(resolvedPhone ? { phone: resolvedPhone } : {}),
          photoURL: user.photoURL || null,
          activeComplexId: complexId,
          complexIds: [complexId],
          memberships: [
            {
              complexId,
              complexName: compName,
              role: resolvedMemberRole,
            },
          ],
          claimedMemberInviteToken: inviteToken,
          claimedMemberComplexId: complexId,
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        });
      } else {
        const existingMemberships = Array.isArray(existingColab?.memberships)
          ? existingColab.memberships
          : [];
        const existingComplexIds = Array.isArray(existingColab?.complexIds)
          ? existingColab.complexIds.filter(
              (id): id is string => typeof id === 'string' && id.trim().length > 0
            )
          : [];

        const alreadyHas = existingMemberships.some((m) => m.complexId === complexId);
        const updatedMemberships = alreadyHas
          ? existingMemberships
          : [...existingMemberships, { complexId, complexName: compName, role: resolvedMemberRole }];

        const updatedComplexIds = Array.from(new Set([...existingComplexIds, complexId]));
        const hasExistingEmail =
          typeof existingColab?.email === 'string' && existingColab.email.trim().length > 0;

        const colabUpdates: Record<string, any> = {
          uid: existingColab?.uid || user.uid,
          ...(!hasExistingEmail && user.email ? { email: user.email } : {}),
          ...(combinedName ? { name: combinedName.slice(0, 160) } : {}),
          ...(cleanFirstNameInput ? { firstName: cleanFirstNameInput.slice(0, 120) } : {}),
          ...(cleanLastNameInput ? { lastName: cleanLastNameInput.slice(0, 120) } : {}),
          ...(normalizedPhoneInput ? { phone: normalizedPhoneInput.slice(0, 40) } : {}),
          memberships: updatedMemberships,
          complexIds: updatedComplexIds,
          activeComplexId: complexId,
          claimedMemberInviteToken: inviteToken,
          claimedMemberComplexId: complexId,
          updatedAt: serverTimestamp(),
        };

        transaction.update(colabRef, colabUpdates);
      }

      return {
        success: true,
        complexId,
        complexName: compName,
        role: resolvedMemberRole,
        isMemberInvite: true,
      };
    });

    try {
      if (typeof window !== 'undefined') {
        localStorage.setItem('activeComplexId', txResult.complexId);
      }
    } catch {
      // Ignore storage error
    }

    return txResult;
  }

  let inviteDocId = knownInviteDocId;
  if (!inviteDocId) {
    try {
      const directDoc = await instrumentedGetDoc(doc(db, 'saasInvitations', cleanToken), {
        module: 'invitations',
        operation: 'claim_invite_lookup_direct',
        collection: 'saasInvitations',
        getDocImpl: getDoc,
      });
      if (directDoc.exists()) {
        inviteDocId = directDoc.id;
      }
    } catch {
      // Fallback silently to query lookup if direct get failed
    }
    if (!inviteDocId) {
      try {
        const q = query(
          collection(db, 'saasInvitations'),
          where('token', '==', cleanToken),
          limit(1)
        );
        const snap = await instrumentedGetDocs(q, {
          module: 'invitations',
          operation: 'claim_invite_lookup_by_token',
          collection: 'saasInvitations',
          getDocsImpl: getDocs,
        });
        if (!snap.empty) {
          inviteDocId = snap.docs[0].id;
        }
      } catch {
        // Ignored when non-owner/non-admin lacks list permission on collection
      }
    }
    if (!inviteDocId) {
      throw new Error('La invitación no existe o es inválida.');
    }
  }

  const inviteRef = doc(db, 'saasInvitations', inviteDocId);
  const colabRef = doc(db, 'collaborators', user.uid);

  const txResult = await runTransaction(db, async (transaction) => {
    // 1. Read invitation inside transaction
    const invSnap = await transaction.get(inviteRef);
    if (!invSnap.exists()) {
      throw new Error('La invitación no existe o es inválida.');
    }

    const invData = invSnap.data() as SaaSInvitation;

    if (invData.status === 'claimed') {
      throw new Error('Esta invitación ya fue reclamada por otro usuario.');
    }
    if (invData.status === 'revoked') {
      throw new Error('Esta invitación ha sido revocada.');
    }

    // Check expiration
    const now = Date.now();
    let expiresMs = 0;
    if (invData.expiresAt) {
      if (typeof invData.expiresAt.toMillis === 'function') {
        expiresMs = invData.expiresAt.toMillis();
      } else if (invData.expiresAt.seconds) {
        expiresMs = invData.expiresAt.seconds * 1000;
      } else {
        expiresMs = new Date(invData.expiresAt).getTime();
      }
    }
    if (expiresMs && expiresMs <= now) {
      throw new Error('La invitación ha expirado.');
    }

    const invRole = (invData.role || 'owner').toString().toLowerCase().trim();
    const isOwnerInvitation = invRole === 'owner';

    const complexRef = doc(db, 'complejos', invData.complexId);
    const memberRef = doc(db, 'complejos', invData.complexId, 'members', user.uid);
    const [compSnap, memberSnap, colabSnap] = await Promise.all([
      isOwnerInvitation ? transaction.get(complexRef) : Promise.resolve(null),
      transaction.get(memberRef),
      transaction.get(colabRef),
    ]);
    const compName = compSnap && compSnap.exists()
      ? (compSnap.data().name || compSnap.data().company || invData.complexName || 'Mi Complejo')
      : (invData.complexName || 'Mi Complejo');

    const existingColab = colabSnap.exists() ? (colabSnap.data() as CollaboratorProfile) : null;
    const existingFirstName = (existingColab?.firstName || '').trim();
    const existingLastName = (existingColab?.lastName || '').trim();
    const existingName = (existingColab?.name || '').trim();
    const existingPhone = (existingColab?.phone || '').trim();

    const resolvedFirstName = existingFirstName || cleanFirstNameInput;
    const resolvedLastName = existingLastName || cleanLastNameInput;
    const combinedName = [resolvedFirstName, resolvedLastName]
      .filter(Boolean)
      .join(' ')
      .replace(/\s+/g, ' ')
      .trim();
    const resolvedFullName =
      existingName ||
      combinedName ||
      (user.displayName || '').trim() ||
      user.email?.split('@')[0] ||
      (isOwnerInvitation ? 'Propietario' : 'Operador');
    const cDataForPhone = compSnap && compSnap.exists() ? compSnap.data() : null;
    const resolvedPhoneCountry =
      normalizePhoneCountryCode(profile?.phoneCountryCode) ??
      resolveInitialPhoneCountry({
        existingPhone: cleanPhoneInput,
        complexContext: cDataForPhone,
      });
    const normalizedPhoneInput = cleanPhoneInput
      ? toE164Phone(cleanPhoneInput, resolvedPhoneCountry) || cleanPhoneInput
      : '';
    const resolvedPhone = existingPhone || normalizedPhoneInput;

    // 3. Update invitation to claimed (atomic barrier)
    transaction.update(inviteRef, {
      status: 'claimed',
      claimedByUid: user.uid,
      claimedByEmail: user.email || '',
      claimedAt: serverTimestamp()
    });

    // 4. Update or create collaborator with non-destructive memberships & optional personal fields
    if (!colabSnap.exists()) {
      const newColab: CollaboratorProfile & { claimedInvitationToken?: string } = {
        uid: user.uid,
        email: user.email || null,
        name: resolvedFullName,
        ...(resolvedFirstName ? { firstName: resolvedFirstName } : {}),
        ...(resolvedLastName ? { lastName: resolvedLastName } : {}),
        ...(resolvedPhone ? { phone: resolvedPhone } : {}),
        photoURL: user.photoURL || null,
        activeComplexId: invData.complexId,
        complexIds: [invData.complexId],
        memberships: [
          {
            complexId: invData.complexId,
            complexName: compName,
            role: invData.role || 'owner'
          }
        ],
        claimedInvitationToken: inviteDocId,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp()
      };
      transaction.set(colabRef, newColab);
    } else {
      const existingMemberships = Array.isArray(existingColab?.memberships)
        ? existingColab.memberships
        : [];
      const existingComplexIds = Array.isArray(existingColab?.complexIds)
        ? existingColab.complexIds
        : existingMemberships.map((m) => m.complexId);

      const alreadyHas = existingMemberships.some(m => m.complexId === invData.complexId);
      const updatedMemberships = alreadyHas
        ? existingMemberships
        : [...existingMemberships, { complexId: invData.complexId, complexName: compName, role: invData.role || 'owner' }];

      const updatedComplexIds = Array.from(new Set([...existingComplexIds, invData.complexId]));
      const hasExistingEmail =
        typeof existingColab?.email === 'string' && existingColab.email.trim().length > 0;

      transaction.update(colabRef, {
        ...(existingColab?.uid ? {} : { uid: user.uid }),
        ...(!hasExistingEmail && user.email ? { email: user.email } : {}),
        ...(!existingName && combinedName ? { name: combinedName } : {}),
        ...(!existingFirstName && cleanFirstNameInput ? { firstName: cleanFirstNameInput } : {}),
        ...(!existingLastName && cleanLastNameInput ? { lastName: cleanLastNameInput } : {}),
        ...(!existingPhone && normalizedPhoneInput ? { phone: normalizedPhoneInput } : {}),
        memberships: updatedMemberships,
        complexIds: updatedComplexIds,
        activeComplexId: invData.complexId, // Switch to the freshly claimed venue
        claimedInvitationToken: inviteDocId,
        updatedAt: serverTimestamp()
      });
    }

    // 4b. Ensure canonical member doc exists inside complejos/{complexId}/members/{uid} without privilege escalation
    if (!memberSnap.exists() && (!isOwnerInvitation || (compSnap && compSnap.exists()))) {
      const cData = compSnap && compSnap.exists() ? compSnap.data() : null;
      const canCreateOwnerMember = Boolean(
        isOwnerInvitation && cData && (!cData.ownerUid || cData.ownerUid === user.uid)
      );
      const resolvedMemberRole = canCreateOwnerMember
        ? 'owner'
        : invRole === 'manager'
          ? 'manager'
          : 'staff';

      transaction.set(memberRef, {
        uid: user.uid,
        email: user.email || '',
        displayName: resolvedFullName || (canCreateOwnerMember ? 'Propietario' : 'Miembro'),
        photoURL: user.photoURL || null,
        role: resolvedMemberRole,
        inviteToken: inviteDocId,
        joinedAt: serverTimestamp()
      });
    }

    // 5. Update complex document according to canonical business rules (owner invitations only):
    // Identity linking is decoupled from commercial status!
    if (isOwnerInvitation && compSnap && compSnap.exists()) {
      const cData = compSnap.data();
      const rawStatus = (cData.clientStatus || 'inactive').toString().toLowerCase().trim();
      const now = new Date();
      const nowMs = now.getTime();

      // Check if trial was ever used/started previously
      const hasExistingTrialHistory = Boolean(
        cData.trialStartedAt || 
        cData.trialEndsAt || 
        cData.trialStartDate || 
        cData.trialEndDate
      );

      const complexUpdates: any = {
        updatedAt: serverTimestamp(),
        claimedInvitationToken: inviteDocId
      };

      if (!cData.isActivated) {
        complexUpdates.isActivated = true;
      }
      if (!cData.ownerUid && isOwnerInvitation) {
        complexUpdates.ownerUid = user.uid;
        if (effectiveEnv === 'production') {
          complexUpdates.ownerEmail = user.email || '';
        } else {
          const privateOwnerRef = doc(
            db,
            'complejos',
            invData.complexId,
            COMPLEX_PRIVATE_SUBCOLLECTION,
            COMPLEX_PRIVATE_OWNER_DOC_ID
          );
          transaction.set(
            privateOwnerRef,
            {
              ...buildPrivateOwnerDocPayload({
                complexId: invData.complexId,
                ownerUid: user.uid,
                ownerEmail: user.email || '',
                ownerName: resolvedFullName,
              }),
              updatedAt: serverTimestamp(),
            },
            { merge: true }
          );
        }
      }

      // CASO A — inactive + primer trial:
      // Si clientStatus === 'inactive' y el complejo nunca utilizó previamente un trial:
      // clientStatus -> 'trial', trialStartedAt -> timestamp del claim, trialEndsAt -> claim + 30 días
      if (rawStatus === 'inactive' && !hasExistingTrialHistory) {
        const trialEnds = new Date(nowMs + 30 * 24 * 60 * 60 * 1000); // exactly claim timestamp + 30 days
        complexUpdates.clientStatus = 'trial';
        complexUpdates.trialStartedAt = Timestamp.fromDate(now);
        complexUpdates.trialEndsAt = Timestamp.fromDate(trialEnds);
        console.log(`[Invitations] Claim: First trial granted to complex ${invData.complexId} until ${trialEnds.toISOString()}`);
      }
      // CASO B — trial vigente + nueva invitación:
      // Si clientStatus === 'trial' y now < trialEndsAt:
      // NO modificar trialStartedAt, trialEndsAt. NO extender el trial. NO reiniciarlo.
      else if (rawStatus === 'trial') {
        const trialEndsMs = parseTrialExpiration(cData.trialEndsAt || cData.trialEndDate);
        if (trialEndsMs !== null && nowMs < trialEndsMs) {
          console.log(`[Invitations] Claim: Complex ${invData.complexId} has active trial. Preserving existing trial dates.`);
        } else {
          // CASO C — trial expirado + nueva invitación:
          // Si clientStatus === 'trial' y now >= trialEndsAt:
          // NO reiniciar el trial. NO sumar otros 30 días.
          console.log(`[Invitations] Claim: Complex ${invData.complexId} trial is expired. Maintaining without extending.`);
        }
      }
      // CASO D — active + nueva invitación:
      // Si clientStatus === 'active': mantener clientStatus === 'active'. No modificar a 'trial'. No modificar trialStartedAt/trialEndsAt.
      else if (rawStatus === 'active') {
        console.log(`[Invitations] Claim: Complex ${invData.complexId} is active. Preserving active status.`);
      }
      // CASO E — paused + nueva invitación:
      // Si clientStatus === 'paused': mantener clientStatus === 'paused'. La invitación NO reactiva comercialmente el complejo.
      else if (rawStatus === 'paused') {
        console.log(`[Invitations] Claim: Complex ${invData.complexId} is paused. Preserving paused status.`);
      }
      // Inactive pero con trial ya consumido:
      // NO otorgar nuevo trial. Mantener inactive.
      else if (rawStatus === 'inactive' && hasExistingTrialHistory) {
        console.log(`[Invitations] Claim: Complex ${invData.complexId} is inactive and already consumed previous trial. Preserving inactive.`);
      }

      transaction.update(complexRef, complexUpdates);
    }

    return {
      success: true,
      complexId: invData.complexId,
      complexName: compName,
      role: invData.role || 'owner',
      isMemberInvite: false
    };
  });

  try {
    if (typeof window !== 'undefined') {
      localStorage.setItem('activeComplexId', txResult.complexId);
    }
  } catch {
    // Ignore storage error
  }

  return txResult;
}

/**
 * Creates a new SaaS invitation for a complex.
 * Tokens are cryptographically unguessable strings of 32 characters.
 * Expiration: exactly 24 hours per architectural specification.
 */
export async function createSaasInvitation(params: {
  complexId: string;
  complexName?: string;
  role?: string;
  durationHours?: number;
}): Promise<{ token: string; inviteUrl: string; expiresAt: Date }> {
  const { complexId, complexName = 'Mi Complejo', role = 'owner', durationHours = 24 } = params;

  // Cryptographically secure random token (32 hex characters)
  const cryptoObj = (typeof window !== 'undefined' && window.crypto) 
    ? window.crypto 
    : (typeof globalThis !== 'undefined' ? (globalThis as any).crypto : null);

  if (!cryptoObj || typeof cryptoObj.getRandomValues !== 'function') {
    throw new Error('Generador criptográficamente seguro (crypto.getRandomValues) no disponible para generar tokens de invitación.');
  }

  const randomBytes = new Uint8Array(16);
  cryptoObj.getRandomValues(randomBytes);
  const token = Array.from(randomBytes).map(b => b.toString(16).padStart(2, '0')).join('');

  const resolvedOrigin = getPublicAppOrigin();
  const baseUrl = resolvedOrigin || (typeof window !== 'undefined' ? window.location.origin : '');
  const inviteUrl = `${baseUrl}/invite/${token}`;

  const now = new Date();
  const expiresAt = new Date(now.getTime() + durationHours * 60 * 60 * 1000); // 24 hours

  const inviteRef = doc(db, 'saasInvitations', token);
  await setDoc(inviteRef, {
    token,
    complexId,
    complexName,
    role,
    status: 'pending',
    createdAt: serverTimestamp(),
    expiresAt: Timestamp.fromDate(expiresAt),
    claimedByUid: null,
    claimedByEmail: null,
    claimedAt: null
  });

  return {
    token,
    inviteUrl,
    expiresAt
  };
}
