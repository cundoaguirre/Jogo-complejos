import {
  deleteField as firestoreDeleteField,
  doc as firestoreDoc,
  runTransaction as firestoreRunTransaction,
  serverTimestamp as firestoreServerTimestamp,
} from 'firebase/firestore';
import { db, FIREBASE_ENVIRONMENT } from './firebase';
import {
  COMPLEX_PRIVATE_OWNER_DOC_ID,
  COMPLEX_PRIVATE_SUBCOLLECTION,
  mergeOwnerPrivateWithLegacyComplex,
} from './complexPrivateData';
import { bumpCatalogsCacheEpoch, patchComplejoDocInCache } from './catalogs/catalogCache';
import {
  arePhonesEquivalent,
  normalizePhoneMatchingKey,
  resolveInitialPhoneCountry,
  validateStructuredPhoneInput,
  type InitialPhoneCountryInput,
  type StructuredPhoneValidationResult,
} from '../shared/phone';
import type { CollaboratorProfile, LegacyPhoneReviewStatus } from '../types';

export type ComplexPhoneContext = NonNullable<InitialPhoneCountryInput['complexContext']>;

export const VALID_LEGACY_PHONE_REVIEW_STATUSES: ReadonlyArray<LegacyPhoneReviewStatus> = [
  'confirmed_commercial',
  'moved_to_personal_cleared',
  'shared_explicit',
];

export type LegacyPhoneCommercialDecision =
  | 'confirm_commercial'
  | 'move_to_personal_and_clear'
  | 'share_explicit'
  | 'none';

export type LegacyPhoneOwnerDecision = 'clear_after_personal_check' | 'none';

export type PersonalPhoneResolutionMode =
  | 'keep_existing'
  | 'save_legacy_to_personal'
  | 'replace_with_legacy';

export interface PersonalPhoneResolutionChoice {
  mode: PersonalPhoneResolutionMode;
  personalPhone?: string;
  countryCode?: string | null;
  confirmedPersonalSave?: boolean;
  confirmedReplaceDifferent?: boolean;
}

export interface LegacyPhoneReviewState {
  isOwnerEligible: boolean;
  complexPhone: string;
  ownerPhone: string;
  collaboratorPhone: string;
  reviewStatus: LegacyPhoneReviewStatus | null;
  needsComplexPhoneReview: boolean;
  needsOwnerPhoneReview: boolean;
  needsReview: boolean;
  complexContext: ComplexPhoneContext;
}

export interface LegacyPhoneCandidateAssessment {
  rawValue: string;
  normalizedE164: string | null;
  effectiveCountryCode: string | null;
  validation: StructuredPhoneValidationResult | null;
  personalPhoneState: 'empty' | 'matches' | 'differs';
  existingPersonalPhone: string;
}

export interface ResolveLegacyPhoneExpectedState {
  complexPhone: string;
  ownerPhone: string;
  collaboratorPhone: string;
  reviewStatus: LegacyPhoneReviewStatus | null;
}

export interface ResolveLegacyPhoneRequest {
  complexId: string;
  user: {
    uid: string;
    email?: string | null;
    displayName?: string | null;
  };
  expectedState: ResolveLegacyPhoneExpectedState;
  commercialDecision: LegacyPhoneCommercialDecision;
  commercialPersonalResolution?: PersonalPhoneResolutionChoice;
  ownerPhoneDecision?: LegacyPhoneOwnerDecision;
  ownerPersonalResolution?: PersonalPhoneResolutionChoice;
}

export interface ResolveLegacyPhoneResult {
  success: boolean;
  alreadyApplied: boolean;
  reviewStatus: LegacyPhoneReviewStatus | null;
  complexPhoneCleared: boolean;
  ownerPhoneCleared: boolean;
  resultingCollaboratorPhone: string;
  resultingComplexPhone: string;
}

export interface LegacyPhoneResolutionTxLike {
  get: (ref: any) => Promise<{ exists: () => boolean; data: () => Record<string, any> | undefined }>;
  set: (ref: any, data: Record<string, any>, options?: { merge?: boolean }) => void;
  update: (ref: any, data: Record<string, any>) => void;
}

export interface LegacyPhoneResolutionFirestoreAdapter {
  docRef: (...segments: string[]) => any;
  serverTimestamp: () => unknown;
  deleteField: () => unknown;
  runTransaction: <T>(fn: (tx: LegacyPhoneResolutionTxLike) => Promise<T>) => Promise<T>;
}

export type LegacyPhoneResolutionErrorCode =
  | 'unauthenticated'
  | 'invalid-input'
  | 'not-found'
  | 'permission-denied'
  | 'confirmation-required'
  | 'concurrency-conflict';

export class LegacyPhoneResolutionError extends Error {
  readonly code: LegacyPhoneResolutionErrorCode;

  constructor(code: LegacyPhoneResolutionErrorCode, message: string) {
    super(message);
    this.name = 'LegacyPhoneResolutionError';
    this.code = code;
  }
}

export function normalizeLegacyPhoneReviewStatus(raw: unknown): LegacyPhoneReviewStatus | null {
  if (
    raw === 'confirmed_commercial' ||
    raw === 'moved_to_personal_cleared' ||
    raw === 'shared_explicit'
  ) {
    return raw;
  }
  return null;
}

export function extractComplexPhoneContext(
  complexDoc: Record<string, any> | null | undefined
): ComplexPhoneContext {
  return {
    countryCode: typeof complexDoc?.countryCode === 'string' ? complexDoc.countryCode : undefined,
    country: typeof complexDoc?.country === 'string' ? complexDoc.country : undefined,
    timeZone: typeof complexDoc?.timeZone === 'string' ? complexDoc.timeZone : undefined,
  };
}

export function getLegacyPhoneReviewState(params: {
  isOwner: boolean;
  isStaff: boolean;
  complexDoc: Record<string, any> | null | undefined;
  privateOwnerDoc?: Record<string, any> | null | undefined;
  collaboratorDoc: CollaboratorProfile | Record<string, any> | null | undefined;
}): LegacyPhoneReviewState {
  const complexContext = extractComplexPhoneContext(params.complexDoc);
  const mergedOwnerView = mergeOwnerPrivateWithLegacyComplex(
    params.privateOwnerDoc,
    params.complexDoc
  );
  const complexPhone = String(params.complexDoc?.phone || '').trim();
  const ownerPhone = String(mergedOwnerView.ownerPhone || '').trim();
  const collaboratorPhone = String(params.collaboratorDoc?.phone || '').trim();
  const reviewStatus = normalizeLegacyPhoneReviewStatus(
    mergedOwnerView.legacyPhoneReviewStatus
  );
  const isOwnerEligible = Boolean(params.isOwner && !params.isStaff && params.complexDoc);

  const needsComplexPhoneReview = isOwnerEligible && complexPhone.length > 0 && reviewStatus === null;
  const needsOwnerPhoneReview = isOwnerEligible && ownerPhone.length > 0;

  return {
    isOwnerEligible,
    complexPhone,
    ownerPhone,
    collaboratorPhone,
    reviewStatus,
    needsComplexPhoneReview,
    needsOwnerPhoneReview,
    needsReview: needsComplexPhoneReview || needsOwnerPhoneReview,
    complexContext,
  };
}

export function assessLegacyPhoneCandidate(params: {
  legacyPhone: string;
  collaboratorPhone: string;
  complexContext?: ComplexPhoneContext | null;
}): LegacyPhoneCandidateAssessment {
  const rawValue = String(params.legacyPhone || '').trim();
  const existingPersonalPhone = String(params.collaboratorPhone || '').trim();
  const complexContext = params.complexContext ?? undefined;

  let validation: StructuredPhoneValidationResult | null = null;
  let effectiveCountryCode: string | null = null;
  let normalizedE164: string | null = null;

  if (rawValue) {
    const initialCountry = resolveInitialPhoneCountry({
      existingPhone: rawValue,
      complexContext,
    });
    validation = validateStructuredPhoneInput({
      rawInput: rawValue,
      countryCode: initialCountry,
      complexContext,
    });
    effectiveCountryCode = validation.effectiveCountryCode || initialCountry || null;
    normalizedE164 = validation.isValid ? validation.normalizedE164 || null : null;
  }

  let personalPhoneState: 'empty' | 'matches' | 'differs' = 'empty';
  if (existingPersonalPhone) {
    const existingCountry =
      resolveInitialPhoneCountry({
        existingPhone: existingPersonalPhone,
        complexContext,
      }) || effectiveCountryCode;
    const existingKey = normalizePhoneMatchingKey(existingPersonalPhone, {
      countryCode: existingCountry,
    });
    const candidateKey = normalizePhoneMatchingKey(normalizedE164 || rawValue, {
      countryCode: effectiveCountryCode,
    });
    const exactMatch = existingPersonalPhone === rawValue || (normalizedE164 && existingPersonalPhone === normalizedE164);
    if (exactMatch || (existingKey && candidateKey && existingKey === candidateKey)) {
      personalPhoneState = 'matches';
    } else {
      personalPhoneState = 'differs';
    }
  }

  return {
    rawValue,
    normalizedE164,
    effectiveCountryCode,
    validation,
    personalPhoneState,
    existingPersonalPhone,
  };
}

function createDefaultFirestoreAdapter(): LegacyPhoneResolutionFirestoreAdapter {
  return {
    docRef: (...segments: string[]) => firestoreDoc(db, ...(segments as [string, ...string[]])),
    serverTimestamp: () => firestoreServerTimestamp(),
    deleteField: () => firestoreDeleteField(),
    runTransaction: <T>(fn: (tx: LegacyPhoneResolutionTxLike) => Promise<T>) =>
      firestoreRunTransaction(db, (tx) => fn(tx as unknown as LegacyPhoneResolutionTxLike)),
  };
}

function areCanonicalPhonesEqual(params: {
  phoneA: string;
  countryA?: string | null;
  phoneB: string;
  countryB?: string | null;
  complexContext: ComplexPhoneContext;
}): boolean {
  const a = String(params.phoneA || '').trim();
  const b = String(params.phoneB || '').trim();
  if (!a || !b) return false;

  const resolvedCountryA =
    params.countryA !== undefined
      ? params.countryA
      : resolveInitialPhoneCountry({ existingPhone: a, complexContext: params.complexContext });
  const resolvedCountryB =
    params.countryB !== undefined
      ? params.countryB
      : resolveInitialPhoneCountry({ existingPhone: b, complexContext: params.complexContext });

  if (
    arePhonesEquivalent(a, b, {
      countryCodeA: resolvedCountryA,
      countryCodeB: resolvedCountryB,
    })
  ) {
    return true;
  }

  if (resolvedCountryA && resolvedCountryB && resolvedCountryA === resolvedCountryB) {
    const keyA = normalizePhoneMatchingKey(a, { countryCode: resolvedCountryA });
    const keyB = normalizePhoneMatchingKey(b, { countryCode: resolvedCountryB });
    if (keyA && keyB && keyA === keyB) {
      return true;
    }
  }

  return false;
}

function doesLivePersonalPhoneSatisfyChoice(params: {
  choice: PersonalPhoneResolutionChoice | undefined;
  candidateRaw: string;
  livePersonalPhone: string;
  expectedPersonalPhone: string;
  complexContext: ComplexPhoneContext;
}): boolean {
  const { choice, candidateRaw, livePersonalPhone, expectedPersonalPhone, complexContext } = params;
  if (!livePersonalPhone || !choice) return false;

  if (choice.mode === 'keep_existing') {
    if (!expectedPersonalPhone) return false;
    return (
      livePersonalPhone === expectedPersonalPhone ||
      areCanonicalPhonesEqual({
        phoneA: livePersonalPhone,
        phoneB: expectedPersonalPhone,
        complexContext,
      })
    );
  }

  if (choice.mode === 'save_legacy_to_personal' || choice.mode === 'replace_with_legacy') {
    const rawTarget = String(choice.personalPhone || candidateRaw || '').trim();
    if (!rawTarget) return false;
    const explicitCountry =
      choice.countryCode !== undefined
        ? choice.countryCode
        : resolveInitialPhoneCountry({ existingPhone: rawTarget, complexContext });
    const validation = validateStructuredPhoneInput({
      rawInput: rawTarget,
      countryCode: explicitCountry,
      complexContext,
    });
    if (!validation.isValid || !validation.normalizedE164) {
      return false;
    }
    return areCanonicalPhonesEqual({
      phoneA: validation.normalizedE164,
      countryA: validation.effectiveCountryCode || explicitCountry || null,
      phoneB: livePersonalPhone,
      complexContext,
    });
  }

  return false;
}

function resolvePersonalTargetPhoneForWrite(params: {
  choice: PersonalPhoneResolutionChoice | undefined;
  candidateRaw: string;
  livePersonalPhone: string;
  complexContext: ComplexPhoneContext;
  actionLabel: string;
}): {
  nextPhoneToWrite: string | null;
  resultingPersonalPhone: string;
} {
  const { choice, candidateRaw, livePersonalPhone, complexContext, actionLabel } = params;
  const hasExistingPersonal = livePersonalPhone.length > 0;
  const candidateAssessment = assessLegacyPhoneCandidate({
    legacyPhone: candidateRaw,
    collaboratorPhone: livePersonalPhone,
    complexContext,
  });

  if (!hasExistingPersonal) {
    if (!choice || choice.mode !== 'save_legacy_to_personal' || !choice.confirmedPersonalSave) {
      throw new LegacyPhoneResolutionError(
        'confirmation-required',
        `Confirmá el guardado de tu teléfono personal en tu cuenta antes de ${actionLabel}.`
      );
    }
    const rawTarget = String(choice.personalPhone || candidateAssessment.normalizedE164 || candidateRaw).trim();
    if (!rawTarget || rawTarget.length > 40) {
      throw new LegacyPhoneResolutionError(
        'invalid-input',
        'Ingresá un teléfono personal válido antes de continuar.'
      );
    }
    const explicitCountry =
      choice.countryCode !== undefined
        ? choice.countryCode
        : resolveInitialPhoneCountry({ existingPhone: rawTarget, complexContext });
    const validation = validateStructuredPhoneInput({
      rawInput: rawTarget,
      countryCode: explicitCountry,
      complexContext,
    });
    if (!validation.isValid || !validation.normalizedE164) {
      throw new LegacyPhoneResolutionError(
        'invalid-input',
        validation.errorMessage || 'Seleccioná el país y validá el teléfono personal antes de guardarlo.'
      );
    }
    return {
      nextPhoneToWrite: validation.normalizedE164,
      resultingPersonalPhone: validation.normalizedE164,
    };
  }

  // Ya existe un teléfono guardado en collaborators/{uid}.phone
  if (!choice) {
    throw new LegacyPhoneResolutionError(
      'confirmation-required',
      'Indicá cómo querés conservar o actualizar tu teléfono personal.'
    );
  }

  if (choice.mode === 'keep_existing') {
    return {
      nextPhoneToWrite: null,
      resultingPersonalPhone: livePersonalPhone,
    };
  }

  if (choice.mode === 'replace_with_legacy') {
    if (candidateAssessment.personalPhoneState === 'differs' && !choice.confirmedReplaceDifferent) {
      throw new LegacyPhoneResolutionError(
        'confirmation-required',
        'Tu cuenta personal ya tiene otro número guardado. Confirmá expresamente si querés reemplazarlo.'
      );
    }
    const rawTarget = String(choice.personalPhone || candidateAssessment.normalizedE164 || candidateRaw).trim();
    const explicitCountry =
      choice.countryCode !== undefined
        ? choice.countryCode
        : resolveInitialPhoneCountry({ existingPhone: rawTarget, complexContext });
    const validation = validateStructuredPhoneInput({
      rawInput: rawTarget,
      countryCode: explicitCountry,
      complexContext,
    });
    if (!validation.isValid || !validation.normalizedE164) {
      throw new LegacyPhoneResolutionError(
        'invalid-input',
        validation.errorMessage || 'Validá el teléfono personal antes de reemplazarlo.'
      );
    }
    return {
      nextPhoneToWrite: validation.normalizedE164,
      resultingPersonalPhone: validation.normalizedE164,
    };
  }

  throw new LegacyPhoneResolutionError(
    'confirmation-required',
    'Confirmá una opción válida para tu teléfono personal.'
  );
}

export async function resolveLegacyComplexPhoneAtomic(
  request: ResolveLegacyPhoneRequest,
  options?: {
    firestore?: LegacyPhoneResolutionFirestoreAdapter;
    skipCachePatch?: boolean;
    environment?: 'staging' | 'production';
  }
): Promise<ResolveLegacyPhoneResult> {
  const uid = String(request.user?.uid || '').trim();
  const complexId = String(request.complexId || '').trim();
  const effectiveEnv = options?.environment ?? FIREBASE_ENVIRONMENT;
  const isStagingEnv = effectiveEnv === 'staging';
  if (!uid) {
    throw new LegacyPhoneResolutionError('unauthenticated', 'Sesión requerida para completar esta acción.');
  }
  if (!complexId) {
    throw new LegacyPhoneResolutionError('invalid-input', 'complexId requerido para resolver teléfonos históricos.');
  }

  const commercialDecision = request.commercialDecision;
  const ownerPhoneDecision: LegacyPhoneOwnerDecision = request.ownerPhoneDecision ?? 'none';
  if (commercialDecision === 'none' && ownerPhoneDecision === 'none') {
    return {
      success: true,
      alreadyApplied: true,
      reviewStatus: request.expectedState.reviewStatus,
      complexPhoneCleared: false,
      ownerPhoneCleared: false,
      resultingCollaboratorPhone: request.expectedState.collaboratorPhone,
      resultingComplexPhone: request.expectedState.complexPhone,
    };
  }

  const fs = options?.firestore ?? createDefaultFirestoreAdapter();
  let cachePatchPayload: Record<string, any> | null = null;
  let cacheDeleteFields: string[] = [];

  const result = await fs.runTransaction(async (tx) => {
    const complexRef = fs.docRef('complejos', complexId);
    const memberRef = fs.docRef('complejos', complexId, 'members', uid);
    const collabRef = fs.docRef('collaborators', uid);
    const privateOwnerRef = fs.docRef(
      'complejos',
      complexId,
      COMPLEX_PRIVATE_SUBCOLLECTION,
      COMPLEX_PRIVATE_OWNER_DOC_ID
    );

    const [complexSnap, memberSnap, collabSnap, privateOwnerSnap] = await Promise.all([
      tx.get(complexRef),
      tx.get(memberRef),
      tx.get(collabRef),
      tx.get(privateOwnerRef),
    ]);

    if (!complexSnap.exists()) {
      throw new LegacyPhoneResolutionError('not-found', 'No se encontró el complejo.');
    }

    const complexData = complexSnap.data() || {};
    const memberData = memberSnap.exists() ? memberSnap.data() || {} : null;
    const collabExists = collabSnap.exists();
    const collabData = collabExists ? collabSnap.data() || {} : null;
    const privateOwnerData = privateOwnerSnap.exists() ? privateOwnerSnap.data() || {} : null;

    const isOwnerInComplex =
      complexData.ownerUid === uid || memberData?.role === 'owner';
    if (!isOwnerInComplex) {
      throw new LegacyPhoneResolutionError(
        'permission-denied',
        'Solo el propietario del complejo puede revisar y resolver teléfonos históricos.'
      );
    }

    if (!collabExists) {
      throw new LegacyPhoneResolutionError(
        'not-found',
        'No se encontró tu perfil de colaborador. Recargá tu sesión antes de continuar.'
      );
    }

    if (collabData && collabData.uid && collabData.uid !== uid) {
      throw new LegacyPhoneResolutionError(
        'permission-denied',
        'El documento de colaborador no coincide con la sesión autenticada.'
      );
    }

    const mergedOwnerView = mergeOwnerPrivateWithLegacyComplex(privateOwnerData, complexData);
    const complexContext = extractComplexPhoneContext(complexData);
    const liveComplexPhone = String(complexData.phone || '').trim();
    const liveOwnerPhone = String(mergedOwnerView.ownerPhone || '').trim();
    const liveCollabPhone = String(collabData?.phone || '').trim();
    const liveReviewStatus = normalizeLegacyPhoneReviewStatus(
      mergedOwnerView.legacyPhoneReviewStatus
    );
    const expectedComplexPhone = String(request.expectedState.complexPhone || '').trim();
    const expectedOwnerPhone = String(request.expectedState.ownerPhone || '').trim();
    const expectedCollabPhone = String(request.expectedState.collaboratorPhone || '').trim();
    const expectedReviewStatus = request.expectedState.reviewStatus ?? null;

    // Idempotencia real: verificar que el estado destino y el teléfono personal solicitado coincidan exactamente
    const commercialTargetSatisfied =
      commercialDecision === 'move_to_personal_and_clear' || commercialDecision === 'share_explicit'
        ? doesLivePersonalPhoneSatisfyChoice({
            choice: request.commercialPersonalResolution,
            candidateRaw: expectedComplexPhone,
            livePersonalPhone: liveCollabPhone,
            expectedPersonalPhone: expectedCollabPhone,
            complexContext,
          })
        : true;

    const isCommercialSatisfied =
      commercialDecision === 'none' ||
      (commercialDecision === 'confirm_commercial' &&
        liveReviewStatus === 'confirmed_commercial' &&
        liveComplexPhone === expectedComplexPhone) ||
      (commercialDecision === 'move_to_personal_and_clear' &&
        liveReviewStatus === 'moved_to_personal_cleared' &&
        !('phone' in complexData) &&
        liveComplexPhone === '' &&
        commercialTargetSatisfied) ||
      (commercialDecision === 'share_explicit' &&
        liveReviewStatus === 'shared_explicit' &&
        liveComplexPhone === expectedComplexPhone &&
        commercialTargetSatisfied);

    const ownerTargetSatisfied =
      ownerPhoneDecision === 'clear_after_personal_check'
        ? doesLivePersonalPhoneSatisfyChoice({
            choice: request.ownerPersonalResolution,
            candidateRaw: expectedOwnerPhone,
            livePersonalPhone: liveCollabPhone,
            expectedPersonalPhone: expectedCollabPhone,
            complexContext,
          })
        : true;

    const hasLegacyOwnerPhoneOnComplex = 'ownerPhone' in complexData;
    const hasPrivateOwnerPhone = Boolean(privateOwnerData && 'ownerPhone' in privateOwnerData);
    const isOwnerSatisfied =
      ownerPhoneDecision === 'none' ||
      (!hasLegacyOwnerPhoneOnComplex && !hasPrivateOwnerPhone && liveOwnerPhone === '' && ownerTargetSatisfied);

    if (isCommercialSatisfied && isOwnerSatisfied) {
      return {
        success: true,
        alreadyApplied: true,
        reviewStatus: liveReviewStatus,
        complexPhoneCleared: commercialDecision === 'move_to_personal_and_clear',
        ownerPhoneCleared: ownerPhoneDecision === 'clear_after_personal_check',
        resultingCollaboratorPhone: liveCollabPhone,
        resultingComplexPhone: liveComplexPhone,
      };
    }

    // Protección contra concurrencia: si el documento cambió desde que se abrió el flujo, abortar
    if (
      liveComplexPhone !== expectedComplexPhone ||
      liveOwnerPhone !== expectedOwnerPhone ||
      liveCollabPhone !== expectedCollabPhone ||
      liveReviewStatus !== expectedReviewStatus
    ) {
      throw new LegacyPhoneResolutionError(
        'concurrency-conflict',
        'Los datos telefónicos cambiaron en otra sesión. Recargá la información antes de confirmar.'
      );
    }
    let workingPersonalPhone = liveCollabPhone;
    let nextPersonalPhoneToWrite: string | null = null;
    const complexPatch: Record<string, any> = {};
    const privateOwnerPatch: Record<string, any> = {};
    const nextCachePatch: Record<string, any> = {
      updatedAt: new Date().toISOString(),
    };
    const nextDeleteFields: string[] = [];
    let resultingReviewStatus: LegacyPhoneReviewStatus | null = liveReviewStatus;
    let resultingComplexPhone = liveComplexPhone;
    let complexPhoneCleared = false;
    let ownerPhoneCleared = false;

    const writeReviewMetadata = (status: LegacyPhoneReviewStatus) => {
      resultingReviewStatus = status;
      if (isStagingEnv) {
        privateOwnerPatch.legacyPhoneReviewStatus = status;
        privateOwnerPatch.legacyPhoneReviewedAt = fs.serverTimestamp();
        privateOwnerPatch.legacyPhoneReviewedByUid = uid;
      } else {
        complexPatch.legacyPhoneReviewStatus = status;
        complexPatch.legacyPhoneReviewedAt = fs.serverTimestamp();
        complexPatch.legacyPhoneReviewedByUid = uid;
        nextCachePatch.legacyPhoneReviewStatus = status;
        nextCachePatch.legacyPhoneReviewedAt = new Date().toISOString();
        nextCachePatch.legacyPhoneReviewedByUid = uid;
      }
    };

    if (commercialDecision !== 'none') {
      if (!liveComplexPhone) {
        throw new LegacyPhoneResolutionError(
          'invalid-input',
          'No hay un teléfono general en el complejo para clasificar.'
        );
      }

      if (commercialDecision === 'confirm_commercial') {
        writeReviewMetadata('confirmed_commercial');
      } else if (commercialDecision === 'move_to_personal_and_clear') {
        const resolved = resolvePersonalTargetPhoneForWrite({
          choice: request.commercialPersonalResolution,
          candidateRaw: liveComplexPhone,
          livePersonalPhone: workingPersonalPhone,
          complexContext,
          actionLabel: 'quitar el teléfono de complejos.phone',
        });
        if (!resolved.resultingPersonalPhone.trim()) {
          throw new LegacyPhoneResolutionError(
            'confirmation-required',
            'No se puede eliminar complejos.phone sin asegurar primero tu teléfono personal.'
          );
        }
        if (resolved.nextPhoneToWrite) {
          nextPersonalPhoneToWrite = resolved.nextPhoneToWrite;
          workingPersonalPhone = resolved.nextPhoneToWrite;
        }
        resultingComplexPhone = '';
        complexPhoneCleared = true;
        complexPatch.phone = fs.deleteField();
        nextDeleteFields.push('phone');
        writeReviewMetadata('moved_to_personal_cleared');
      } else if (commercialDecision === 'share_explicit') {
        const resolved = resolvePersonalTargetPhoneForWrite({
          choice: request.commercialPersonalResolution,
          candidateRaw: liveComplexPhone,
          livePersonalPhone: workingPersonalPhone,
          complexContext,
          actionLabel: 'confirmar teléfono compartido',
        });
        if (!resolved.resultingPersonalPhone.trim()) {
          throw new LegacyPhoneResolutionError(
            'confirmation-required',
            'Asegurá primero tu teléfono personal antes de confirmar que es compartido.'
          );
        }
        if (resolved.nextPhoneToWrite) {
          nextPersonalPhoneToWrite = resolved.nextPhoneToWrite;
          workingPersonalPhone = resolved.nextPhoneToWrite;
        }
        writeReviewMetadata('shared_explicit');
      }
    }

    if (ownerPhoneDecision === 'clear_after_personal_check') {
      if (!liveOwnerPhone) {
        throw new LegacyPhoneResolutionError(
          'invalid-input',
          'No hay teléfono histórico pendiente en Dueño.'
        );
      }
      const resolvedOwner = resolvePersonalTargetPhoneForWrite({
        choice: request.ownerPersonalResolution,
        candidateRaw: liveOwnerPhone,
        livePersonalPhone: workingPersonalPhone,
        complexContext,
        actionLabel: 'limpiar el campo histórico ownerPhone',
      });
      if (!resolvedOwner.resultingPersonalPhone.trim()) {
        throw new LegacyPhoneResolutionError(
          'confirmation-required',
          'No se puede eliminar ownerPhone sin asegurar primero un teléfono personal válido.'
        );
      }
      if (resolvedOwner.nextPhoneToWrite) {
        nextPersonalPhoneToWrite = resolvedOwner.nextPhoneToWrite;
        workingPersonalPhone = resolvedOwner.nextPhoneToWrite;
      }
      ownerPhoneCleared = true;
      if (hasLegacyOwnerPhoneOnComplex) {
        complexPatch.ownerPhone = fs.deleteField();
      }
      if (isStagingEnv && hasPrivateOwnerPhone) {
        privateOwnerPatch.ownerPhone = fs.deleteField();
      }
      nextDeleteFields.push('ownerPhone');
    }

    if (nextPersonalPhoneToWrite !== null) {
      const collabPatch: Record<string, any> = {
        phone: nextPersonalPhoneToWrite,
        updatedAt: fs.serverTimestamp(),
      };
      if (!collabData?.uid) {
        collabPatch.uid = uid;
      }
      tx.update(collabRef, collabPatch);
    }

    if (Object.keys(complexPatch).length > 0) {
      complexPatch.updatedAt = fs.serverTimestamp();
      tx.update(complexRef, complexPatch);
    }

    if (isStagingEnv && Object.keys(privateOwnerPatch).length > 0) {
      privateOwnerPatch.complexId = complexId;
      privateOwnerPatch.ownerUid = String(complexData.ownerUid || uid);
      privateOwnerPatch.updatedAt = fs.serverTimestamp();
      tx.set(privateOwnerRef, privateOwnerPatch, { merge: true });
    }

    cachePatchPayload =
      nextDeleteFields.length > 0 || Object.keys(complexPatch).length > 0 ? nextCachePatch : null;
    cacheDeleteFields = nextDeleteFields;

    return {
      success: true,
      alreadyApplied: false,
      reviewStatus: resultingReviewStatus,
      complexPhoneCleared,
      ownerPhoneCleared,
      resultingCollaboratorPhone: workingPersonalPhone,
      resultingComplexPhone,
    };
  });

  if (!options?.skipCachePatch && cachePatchPayload && !result.alreadyApplied) {
    try {
      bumpCatalogsCacheEpoch(complexId, ['complejos']);
      patchComplejoDocInCache(complexId, cachePatchPayload, {
        deleteFields: cacheDeleteFields,
      });
    } catch {
      // Cache patch is best-effort for active listeners
    }
  }

  return result;
}
