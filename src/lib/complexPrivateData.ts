import {
  doc,
  getDoc,
  serverTimestamp,
  writeBatch,
} from 'firebase/firestore';
import { db, FIREBASE_ENVIRONMENT } from './firebase';
import { instrumentedGetDoc } from '../shared/data';
import type { LegacyPhoneReviewStatus } from '../types';

export const COMPLEX_PRIVATE_SUBCOLLECTION = 'private' as const;
export const COMPLEX_PRIVATE_OWNER_DOC_ID = 'owner' as const;
export const MEMBER_INVITE_TOKENS_SUBCOLLECTION = 'member_invite_tokens' as const;
export const MEMBER_INVITE_TOKEN_ID_REGEX = /^[a-zA-Z0-9_-]+$/;

export function isValidMemberInviteTokenValue(token: unknown): token is string {
  if (typeof token !== 'string') return false;
  if (token !== token.trim()) return false;
  return (
    token.length > 0 &&
    token.length <= 128 &&
    MEMBER_INVITE_TOKEN_ID_REGEX.test(token)
  );
}

export interface ComplexPrivateOwnerDoc {
  complexId?: string;
  ownerUid?: string;
  ownerEmail?: string;
  ownerName?: string;
  ownerPhone?: string;
  managerName?: string;
  managerPhone?: string;
  managerEmail?: string;
  memberInviteEnabled?: boolean;
  memberInviteToken?: string;
  legacyPhoneReviewStatus?: LegacyPhoneReviewStatus;
  legacyPhoneReviewedAt?: any;
  legacyPhoneReviewedByUid?: string;
  createdAt?: any;
  updatedAt?: any;
}

export interface MemberInviteTokenDoc {
  complexId: string;
  token: string;
  enabled: boolean;
  complexName: string;
  countryCode?: string;
  country?: string;
  timeZone?: string;
  createdAt?: any;
  updatedAt?: any;
}

export function buildPrivateOwnerDocPayload(params: {
  complexId: string;
  ownerUid: string;
  ownerEmail?: string | null;
  ownerName?: string | null;
  memberInviteEnabled?: boolean;
  memberInviteToken?: string;
}): Record<string, any> {
  const payload: Record<string, any> = {
    complexId: String(params.complexId || '').trim(),
    ownerUid: String(params.ownerUid || '').trim(),
  };

  if (typeof params.ownerEmail === 'string' && params.ownerEmail.trim()) {
    payload.ownerEmail = params.ownerEmail.trim().toLowerCase();
  }
  if (typeof params.ownerName === 'string' && params.ownerName.trim()) {
    payload.ownerName = params.ownerName.trim();
  }
  if (typeof params.memberInviteEnabled === 'boolean') {
    payload.memberInviteEnabled = params.memberInviteEnabled;
  }
  if (typeof params.memberInviteToken === 'string' && params.memberInviteToken.trim()) {
    payload.memberInviteToken = params.memberInviteToken.trim();
  }

  return payload;
}

/**
 * Builds the token-addressed invite validation document stored at
 * complejos/{complexId}/member_invite_tokens/{token}.
 * Intentionally excludes ALL owner/manager PII (ownerEmail, ownerName, ownerPhone, manager*).
 */
export function buildMemberInviteTokenDocPayload(params: {
  complexId: string;
  token: string;
  enabled: boolean;
  complexName?: string | null;
  countryCode?: string | null;
  country?: string | null;
  timeZone?: string | null;
}): MemberInviteTokenDoc {
  const cleanComplexId = String(params.complexId || '').trim();
  const cleanToken = String(params.token || '').trim();
  const cleanName = String(params.complexName || '').trim() || 'Mi Complejo';
  const cleanCountryCode =
    typeof params.countryCode === 'string' && params.countryCode.trim()
      ? params.countryCode.trim().toUpperCase()
      : undefined;
  const cleanCountry =
    typeof params.country === 'string' && params.country.trim()
      ? params.country.trim()
      : undefined;
  const cleanTimeZone =
    typeof params.timeZone === 'string' && params.timeZone.trim()
      ? params.timeZone.trim()
      : undefined;

  return {
    complexId: cleanComplexId,
    token: cleanToken,
    enabled: Boolean(params.enabled),
    complexName: cleanName,
    ...(cleanCountryCode ? { countryCode: cleanCountryCode } : {}),
    ...(cleanCountry ? { country: cleanCountry } : {}),
    ...(cleanTimeZone ? { timeZone: cleanTimeZone } : {}),
  };
}

export function isMemberInviteTokenDocUpToDate(
  existingDoc: Record<string, any> | null | undefined,
  expectedDoc: MemberInviteTokenDoc
): boolean {
  if (!existingDoc || typeof existingDoc !== 'object') return false;
  if (existingDoc.complexId !== expectedDoc.complexId) return false;
  if (existingDoc.token !== expectedDoc.token) return false;
  if (existingDoc.enabled !== expectedDoc.enabled) return false;
  if (String(existingDoc.complexName || '').trim() !== expectedDoc.complexName) return false;
  if (
    expectedDoc.countryCode &&
    String(existingDoc.countryCode || '').trim().toUpperCase() !== expectedDoc.countryCode
  ) {
    return false;
  }
  if (
    expectedDoc.country &&
    String(existingDoc.country || '').trim() !== expectedDoc.country
  ) {
    return false;
  }
  if (
    expectedDoc.timeZone &&
    String(existingDoc.timeZone || '').trim() !== expectedDoc.timeZone
  ) {
    return false;
  }
  return true;
}

/**
 * On-demand single getDoc for Owner-only private metadata (complejos/{complexId}/private/owner).
 * Must only be invoked when the authenticated user is Owner of complexId.
 */
export async function fetchComplexPrivateOwnerDoc(
  complexId: string,
  options?: {
    getDocImpl?: typeof getDoc;
  }
): Promise<ComplexPrivateOwnerDoc | null> {
  const cleanComplexId = String(complexId || '').trim();
  if (!cleanComplexId) return null;

  try {
    const privateRef = doc(
      db,
      'complejos',
      cleanComplexId,
      COMPLEX_PRIVATE_SUBCOLLECTION,
      COMPLEX_PRIVATE_OWNER_DOC_ID
    );
    const snap = await instrumentedGetDoc(privateRef, {
      screen: 'profile',
      module: 'complex_private',
      operation: 'fetch_complex_private_owner',
      collection: 'complejos_private',
      complexId: cleanComplexId,
      getDocImpl: options?.getDocImpl ?? getDoc,
    });
    if (!snap.exists()) return null;
    return (snap.data() || {}) as ComplexPrivateOwnerDoc;
  } catch (err) {
    console.warn('[ComplexPrivateData] Could not read private/owner doc:', err);
    return null;
  }
}

/**
 * Combines complejos/{complexId}/private/owner with read-only historical fallback fields
 * from unmigrated complejos/{complexId} docs for Owner-only administrative views.
 */
export function mergeOwnerPrivateWithLegacyComplex(
  privateDoc: ComplexPrivateOwnerDoc | Record<string, any> | null | undefined,
  legacyComplexDoc: Record<string, any> | null | undefined
): ComplexPrivateOwnerDoc {
  const priv = privateDoc && typeof privateDoc === 'object' ? privateDoc : {};
  const legacy = legacyComplexDoc && typeof legacyComplexDoc === 'object' ? legacyComplexDoc : {};

  return {
    complexId: priv.complexId ?? legacy.id,
    ownerUid: priv.ownerUid ?? legacy.ownerUid,
    ownerEmail: priv.ownerEmail ?? legacy.ownerEmail,
    ownerName: priv.ownerName ?? legacy.ownerName,
    ownerPhone: priv.ownerPhone ?? legacy.ownerPhone,
    managerName: priv.managerName ?? legacy.managerName,
    managerPhone: priv.managerPhone ?? legacy.managerPhone,
    managerEmail: priv.managerEmail ?? legacy.managerEmail,
    memberInviteEnabled:
      typeof priv.memberInviteEnabled === 'boolean'
        ? priv.memberInviteEnabled
        : undefined,
    memberInviteToken:
      typeof priv.memberInviteToken === 'string' && priv.memberInviteToken.trim()
        ? priv.memberInviteToken.trim()
        : undefined,
    legacyPhoneReviewStatus:
      priv.legacyPhoneReviewStatus ?? legacy.legacyPhoneReviewStatus,
    legacyPhoneReviewedAt:
      priv.legacyPhoneReviewedAt ?? legacy.legacyPhoneReviewedAt,
    legacyPhoneReviewedByUid:
      priv.legacyPhoneReviewedByUid ?? legacy.legacyPhoneReviewedByUid,
  };
}

/**
 * Saves reusable member invite state atomically in Staging across:
 * 1) complejos/{complexId}/private/owner (Owner-only config)
 * 2) complejos/{complexId}/member_invite_tokens/{token} (token-addressed public lookup without PII)
 * Never writes memberInviteEnabled or memberInviteToken onto shared complejos/{complexId}.
 */
export interface SaveMemberInviteSettingsAdapter {
  docRef: (...segments: string[]) => any;
  createBatch: () => MemberInviteMaterializeBatch;
  serverTimestamp: () => unknown;
}

function createDefaultSaveMemberInviteSettingsAdapter(): SaveMemberInviteSettingsAdapter {
  return {
    docRef: (...segments: string[]) => doc(db, ...(segments as [string, ...string[]])),
    createBatch: () => writeBatch(db),
    serverTimestamp: () => serverTimestamp(),
  };
}

export async function saveMemberInviteSettingsInStaging(
  params: {
    complexId: string;
    ownerUid?: string | null;
    complexName?: string | null;
    complexDoc?: Record<string, any> | null;
    enabled: boolean;
    token: string;
    previousToken?: string | null;
  },
  options?: {
    firestore?: SaveMemberInviteSettingsAdapter;
  }
): Promise<void> {
  const cleanComplexId = String(params.complexId || '').trim();
  const cleanToken = String(params.token || '').trim();
  const cleanPrevToken = String(params.previousToken || '').trim();
  if (!cleanComplexId || !isValidMemberInviteTokenValue(cleanComplexId)) {
    throw new Error('complexId requerido para actualizar el enlace de invitación.');
  }
  if (cleanToken && !isValidMemberInviteTokenValue(cleanToken)) {
    throw new Error('Token de invitación con formato inválido.');
  }
  if (cleanPrevToken && !isValidMemberInviteTokenValue(cleanPrevToken)) {
    throw new Error('Token anterior de invitación con formato inválido.');
  }
  if (!cleanToken && params.enabled) {
    throw new Error('Token de invitación requerido para habilitar el enlace.');
  }

  const fsAdapter = options?.firestore ?? createDefaultSaveMemberInviteSettingsAdapter();
  const batch = fsAdapter.createBatch();
  const ts = fsAdapter.serverTimestamp();

  const privateRef = fsAdapter.docRef(
    'complejos',
    cleanComplexId,
    COMPLEX_PRIVATE_SUBCOLLECTION,
    COMPLEX_PRIVATE_OWNER_DOC_ID
  );
  const resolvedOwnerUid = String(
    params.ownerUid || params.complexDoc?.ownerUid || ''
  ).trim();

  batch.set(
    privateRef,
    {
      complexId: cleanComplexId,
      ...(resolvedOwnerUid ? { ownerUid: resolvedOwnerUid } : {}),
      memberInviteEnabled: Boolean(params.enabled),
      ...(cleanToken ? { memberInviteToken: cleanToken } : {}),
      updatedAt: ts,
    },
    { merge: true }
  );

  const resolvedComplexName =
    String(
      params.complexName ||
        params.complexDoc?.name ||
        params.complexDoc?.company ||
        ''
    ).trim() || 'Mi Complejo';

  if (cleanToken) {
    const tokenRef = fsAdapter.docRef(
      'complejos',
      cleanComplexId,
      MEMBER_INVITE_TOKENS_SUBCOLLECTION,
      cleanToken
    );
    batch.set(
      tokenRef,
      {
        ...buildMemberInviteTokenDocPayload({
          complexId: cleanComplexId,
          token: cleanToken,
          enabled: Boolean(params.enabled),
          complexName: resolvedComplexName,
          countryCode: params.complexDoc?.countryCode,
          country: params.complexDoc?.country,
          timeZone: params.complexDoc?.timeZone,
        }),
        updatedAt: ts,
      },
      { merge: true }
    );
  }

  if (cleanPrevToken && cleanPrevToken !== cleanToken) {
    const prevTokenRef = fsAdapter.docRef(
      'complejos',
      cleanComplexId,
      MEMBER_INVITE_TOKENS_SUBCOLLECTION,
      cleanPrevToken
    );
    batch.set(
      prevTokenRef,
      {
        ...buildMemberInviteTokenDocPayload({
          complexId: cleanComplexId,
          token: cleanPrevToken,
          enabled: false,
          complexName: resolvedComplexName,
          countryCode: params.complexDoc?.countryCode,
          country: params.complexDoc?.country,
          timeZone: params.complexDoc?.timeZone,
        }),
        updatedAt: ts,
      },
      { merge: true }
    );
  }

  await batch.commit();
}

export type HistoricalInviteMaterializationStatus =
  | 'skipped_environment'
  | 'skipped_not_owner'
  | 'skipped_disabled_or_invalid'
  | 'skipped_superseded_by_private_owner'
  | 'noop_already_materialized'
  | 'materialized';

export interface MaterializeHistoricalMemberInviteResult {
  status: HistoricalInviteMaterializationStatus;
  complexId: string;
  token?: string;
  wroteTokenDoc: boolean;
  wrotePrivateOwnerDoc: boolean;
  deduplicated?: boolean;
}

export interface MemberInviteMaterializeDocSnap {
  exists: () => boolean;
  data: () => Record<string, any> | undefined;
}

export interface MemberInviteMaterializeBatch {
  set: (ref: any, data: Record<string, any>, options?: { merge?: boolean }) => void;
  commit: () => Promise<void>;
}

export interface MemberInviteMaterializeAdapter {
  docRef: (...segments: string[]) => any;
  getDoc: (ref: any) => Promise<MemberInviteMaterializeDocSnap>;
  createBatch: () => MemberInviteMaterializeBatch;
  serverTimestamp: () => unknown;
}

function createDefaultMemberInviteMaterializeAdapter(
  complexId: string
): MemberInviteMaterializeAdapter {
  return {
    docRef: (...segments: string[]) =>
      doc(db, ...(segments as [string, ...string[]])),
    getDoc: (ref: any) =>
      instrumentedGetDoc(ref, {
        screen: 'profile',
        module: 'complex_private',
        operation: 'materialize_check_historical_member_invite',
        collection: 'member_invite_tokens',
        complexId,
        getDocImpl: getDoc,
      }),
    createBatch: () => writeBatch(db),
    serverTimestamp: () => serverTimestamp(),
  };
}

const inFlightHistoricalMaterializations = new Map<
  string,
  Promise<MaterializeHistoricalMemberInviteResult>
>();
const completedHistoricalMaterializations = new Set<string>();

function buildHistoricalMaterializeKey(
  uid: string,
  complexId: string,
  token: string
): string {
  return `${uid}::${complexId}::${token}`;
}

export function resetHistoricalInviteMaterializationCache(): void {
  inFlightHistoricalMaterializations.clear();
  completedHistoricalMaterializations.clear();
}

export function markHistoricalMemberInviteMaterialized(params: {
  uid: string;
  complexId: string;
  token: string;
}): void {
  const uid = String(params.uid || '').trim();
  const complexId = String(params.complexId || '').trim();
  const token = String(params.token || '').trim();
  if (!uid || !complexId || !token) return;
  completedHistoricalMaterializations.add(
    buildHistoricalMaterializeKey(uid, complexId, token)
  );
}

/**
 * Evaluates whether private/owner already superseded a legacy complex invite
 * (e.g. Owner paused or regenerated the invite link after Phase 1).
 */
export function isHistoricalInviteSupersededByPrivateOwner(
  privateOwnerData: Record<string, any> | null | undefined,
  legacyToken: string
): boolean {
  if (!privateOwnerData || typeof privateOwnerData !== 'object') {
    return false;
  }
  if (privateOwnerData.memberInviteEnabled === false) {
    return true;
  }
  if (
    typeof privateOwnerData.memberInviteToken === 'string' &&
    privateOwnerData.memberInviteToken.trim().length > 0 &&
    privateOwnerData.memberInviteToken.trim() !== legacyToken
  ) {
    return true;
  }
  if (
    typeof privateOwnerData.memberInviteEnabled === 'boolean' &&
    String(privateOwnerData.memberInviteToken || '').trim() !== legacyToken
  ) {
    return true;
  }
  return false;
}

/**
 * Idempotent, concurrency-safe lazy materialization for historical member-* invites in Staging.
 * Runs exclusively for the authenticated Owner using the already-loaded complexDoc in memory
 * (0 extra reads of complejos/{cid}) and creates/syncs:
 *   1) complejos/{complexId}/member_invite_tokens/{token} (no PII)
 *   2) complejos/{complexId}/private/owner (merge-only invite fields, preserving valid private data)
 */
export async function materializeHistoricalMemberInviteIfNeeded(
  params: {
    complexId: string;
    currentUserUid: string;
    isOwner: boolean;
    complexDoc: Record<string, any> | null | undefined;
  },
  options?: {
    environment?: 'staging' | 'production';
    firestore?: MemberInviteMaterializeAdapter;
    bypassSessionCache?: boolean;
  }
): Promise<MaterializeHistoricalMemberInviteResult> {
  const cleanComplexId = String(params.complexId || '').trim();
  const cleanUid = String(params.currentUserUid || '').trim();
  const effectiveEnv = options?.environment ?? FIREBASE_ENVIRONMENT;

  if (effectiveEnv !== 'staging') {
    return {
      status: 'skipped_environment',
      complexId: cleanComplexId,
      wroteTokenDoc: false,
      wrotePrivateOwnerDoc: false,
    };
  }

  if (!cleanComplexId || !cleanUid || !params.isOwner || !params.complexDoc) {
    return {
      status: 'skipped_not_owner',
      complexId: cleanComplexId,
      wroteTokenDoc: false,
      wrotePrivateOwnerDoc: false,
    };
  }

  if (params.complexDoc.memberInviteEnabled !== true) {
    return {
      status: 'skipped_disabled_or_invalid',
      complexId: cleanComplexId,
      wroteTokenDoc: false,
      wrotePrivateOwnerDoc: false,
    };
  }

  const rawToken = params.complexDoc.memberInviteToken;
  if (!isValidMemberInviteTokenValue(rawToken)) {
    return {
      status: 'skipped_disabled_or_invalid',
      complexId: cleanComplexId,
      wroteTokenDoc: false,
      wrotePrivateOwnerDoc: false,
    };
  }

  const cleanToken = rawToken;
  const dedupeKey = buildHistoricalMaterializeKey(cleanUid, cleanComplexId, cleanToken);

  if (!options?.bypassSessionCache && completedHistoricalMaterializations.has(dedupeKey)) {
    return {
      status: 'noop_already_materialized',
      complexId: cleanComplexId,
      token: cleanToken,
      wroteTokenDoc: false,
      wrotePrivateOwnerDoc: false,
      deduplicated: true,
    };
  }

  const existingInFlight = inFlightHistoricalMaterializations.get(dedupeKey);
  if (existingInFlight) {
    return existingInFlight;
  }

  const taskPromise = (async (): Promise<MaterializeHistoricalMemberInviteResult> => {
    const fs = options?.firestore ?? createDefaultMemberInviteMaterializeAdapter(cleanComplexId);
    const tokenRef = fs.docRef(
      'complejos',
      cleanComplexId,
      MEMBER_INVITE_TOKENS_SUBCOLLECTION,
      cleanToken
    );
    const privateRef = fs.docRef(
      'complejos',
      cleanComplexId,
      COMPLEX_PRIVATE_SUBCOLLECTION,
      COMPLEX_PRIVATE_OWNER_DOC_ID
    );

    const [tokenSnap, privateSnap] = await Promise.all([
      fs.getDoc(tokenRef),
      fs.getDoc(privateRef),
    ]);

    const privateData = privateSnap.exists() ? privateSnap.data() || null : null;
    if (isHistoricalInviteSupersededByPrivateOwner(privateData, cleanToken)) {
      completedHistoricalMaterializations.add(dedupeKey);
      return {
        status: 'skipped_superseded_by_private_owner',
        complexId: cleanComplexId,
        token: cleanToken,
        wroteTokenDoc: false,
        wrotePrivateOwnerDoc: false,
      };
    }

    const resolvedComplexName =
      String(params.complexDoc?.name || params.complexDoc?.company || '').trim() ||
      'Mi Complejo';
    const expectedTokenDoc = buildMemberInviteTokenDocPayload({
      complexId: cleanComplexId,
      token: cleanToken,
      enabled: true,
      complexName: resolvedComplexName,
      countryCode: params.complexDoc?.countryCode,
      country: params.complexDoc?.country,
      timeZone: params.complexDoc?.timeZone,
    });

    const existingTokenData = tokenSnap.exists() ? tokenSnap.data() || null : null;
    if (existingTokenData && existingTokenData.enabled === false) {
      completedHistoricalMaterializations.add(dedupeKey);
      return {
        status: 'skipped_superseded_by_private_owner',
        complexId: cleanComplexId,
        token: cleanToken,
        wroteTokenDoc: false,
        wrotePrivateOwnerDoc: false,
      };
    }

    const needsTokenWrite = !isMemberInviteTokenDocUpToDate(
      existingTokenData,
      expectedTokenDoc
    );

    const privateAlreadySynced = Boolean(
      privateData &&
        privateData.memberInviteEnabled === true &&
        String(privateData.memberInviteToken || '').trim() === cleanToken &&
        String(privateData.complexId || '').trim() === cleanComplexId
    );
    const needsPrivateWrite = !privateAlreadySynced;

    if (!needsTokenWrite && !needsPrivateWrite) {
      completedHistoricalMaterializations.add(dedupeKey);
      return {
        status: 'noop_already_materialized',
        complexId: cleanComplexId,
        token: cleanToken,
        wroteTokenDoc: false,
        wrotePrivateOwnerDoc: false,
      };
    }

    const batch = fs.createBatch();
    const ts = fs.serverTimestamp();

    if (needsTokenWrite) {
      batch.set(
        tokenRef,
        {
          ...expectedTokenDoc,
          updatedAt: ts,
        },
        { merge: true }
      );
    }

    if (needsPrivateWrite) {
      const resolvedOwnerUid = String(
        privateData?.ownerUid || params.complexDoc?.ownerUid || cleanUid
      ).trim();
      batch.set(
        privateRef,
        {
          complexId: cleanComplexId,
          ...(resolvedOwnerUid ? { ownerUid: resolvedOwnerUid } : {}),
          memberInviteEnabled: true,
          memberInviteToken: cleanToken,
          updatedAt: ts,
        },
        { merge: true }
      );
    }

    await batch.commit();
    completedHistoricalMaterializations.add(dedupeKey);

    return {
      status: 'materialized',
      complexId: cleanComplexId,
      token: cleanToken,
      wroteTokenDoc: needsTokenWrite,
      wrotePrivateOwnerDoc: needsPrivateWrite,
    };
  })().finally(() => {
    inFlightHistoricalMaterializations.delete(dedupeKey);
  });

  inFlightHistoricalMaterializations.set(dedupeKey, taskPromise);
  return taskPromise;
}

