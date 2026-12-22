import type { ComplexCoordinates, ComplexLocationSource } from '../types';

export type OnboardingWizardStep = 1 | 2 | 3;

export type OnboardingComplexSubStep = 'location' | 'details';

export type OnboardingAuthSubmissionState =
  | 'idle'
  | 'google_in_flight'
  | 'email_register_in_flight'
  | 'email_login_in_flight'
  | 'awaiting_email_verification'
  | 'ready_to_finalize';

export interface OnboardingDraftState {
  version: 2;
  step: OnboardingWizardStep;
  complexSubStep?: OnboardingComplexSubStep;
  name: string;
  country: string;
  countryCode: string;
  province: string;
  locality: string;
  address: string;
  coordinates: ComplexCoordinates | null;
  locationSource: ComplexLocationSource;
  timeZone: string;
  tzAutoDetected: boolean;
  isManualAddressMode: boolean;
  phone?: string;
  phoneCountryCode?: string;
  phoneCountryManual?: boolean;
  ownerName: string;
  ownerEmail: string;
  ownerPhone: string;
  ownerPhoneCountryCode?: string;
  ownerPhoneCountryManual?: boolean;
  pendingGoogleAuthSubmit: boolean;
  authSubmissionState?: OnboardingAuthSubmissionState;
  authMethod?: 'google' | 'email_password';
  pendingEmailVerification?: boolean;
  onboardingOperationId?: string;
  completedComplexId?: string | null;
  completedComplexName?: string | null;
  lastAuthError: string | null;
  updatedAtMs: number;
}

export const ONBOARDING_DRAFT_STORAGE_KEY = 'jogo_self_service_onboarding_draft_v2';
export const ONBOARDING_DRAFT_TTL_MS = 24 * 60 * 60 * 1000;

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

const VALID_AUTH_SUBMISSION_STATES: ReadonlySet<OnboardingAuthSubmissionState> = new Set([
  'idle',
  'google_in_flight',
  'email_register_in_flight',
  'email_login_in_flight',
  'awaiting_email_verification',
  'ready_to_finalize',
]);

export function createOnboardingOperationId(): string {
  try {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
      return `onb_${crypto.randomUUID()}`;
    }
  } catch {}
  return `onb_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
}

function getDefaultStorages(): StorageLike[] {
  if (typeof window === 'undefined') return [];
  const targets: StorageLike[] = [];
  try {
    if (window.sessionStorage) targets.push(window.sessionStorage);
  } catch {}
  try {
    if (window.localStorage) targets.push(window.localStorage);
  } catch {}
  return targets;
}

export function resolveDraftAuthSubmissionState(
  candidate: Partial<OnboardingDraftState>
): OnboardingAuthSubmissionState {
  if (
    candidate.authSubmissionState &&
    VALID_AUTH_SUBMISSION_STATES.has(candidate.authSubmissionState)
  ) {
    return candidate.authSubmissionState;
  }
  if (candidate.pendingEmailVerification) {
    return 'awaiting_email_verification';
  }
  if (candidate.pendingGoogleAuthSubmit) {
    return candidate.authMethod === 'email_password'
      ? 'ready_to_finalize'
      : 'google_in_flight';
  }
  return 'idle';
}

export function sanitizeOnboardingDraft(
  raw: unknown,
  nowMs: number = Date.now()
): OnboardingDraftState | null {
  if (!raw || typeof raw !== 'object') return null;
  const candidate = raw as Partial<OnboardingDraftState>;
  if (candidate.version !== 2) return null;

  const updatedAtMs =
    typeof candidate.updatedAtMs === 'number' && Number.isFinite(candidate.updatedAtMs)
      ? candidate.updatedAtMs
      : 0;
  if (updatedAtMs > 0 && nowMs - updatedAtMs > ONBOARDING_DRAFT_TTL_MS) {
    return null;
  }

  const rawStep = candidate.step;
  const step: OnboardingWizardStep =
    rawStep === 1 || rawStep === 2 || rawStep === 3 ? rawStep : 1;

  const complexSubStep: OnboardingComplexSubStep =
    candidate.complexSubStep === 'details' ? 'details' : 'location';

  const rawCoords = candidate.coordinates;
  const coordinates =
    rawCoords &&
    typeof rawCoords === 'object' &&
    typeof rawCoords.lat === 'number' &&
    typeof rawCoords.lng === 'number' &&
    Number.isFinite(rawCoords.lat) &&
    Number.isFinite(rawCoords.lng)
      ? { lat: rawCoords.lat, lng: rawCoords.lng }
      : null;

  const locationSource: ComplexLocationSource =
    candidate.locationSource === 'gps' ||
    candidate.locationSource === 'map' ||
    candidate.locationSource === 'manual'
      ? candidate.locationSource
      : 'manual';

  const authMethod: 'google' | 'email_password' =
    candidate.authMethod === 'email_password' ? 'email_password' : 'google';

  const authSubmissionState = resolveDraftAuthSubmissionState(candidate);
  const pendingEmailVerification =
    authSubmissionState === 'awaiting_email_verification' ||
    Boolean(candidate.pendingEmailVerification && authSubmissionState !== 'idle');
  const pendingGoogleAuthSubmit =
    authSubmissionState !== 'idle' || Boolean(candidate.pendingGoogleAuthSubmit);

  const onboardingOperationId =
    typeof candidate.onboardingOperationId === 'string' &&
    candidate.onboardingOperationId.trim().length > 0
      ? candidate.onboardingOperationId.trim()
      : undefined;

  const completedComplexId =
    typeof candidate.completedComplexId === 'string' &&
    candidate.completedComplexId.trim().length > 0
      ? candidate.completedComplexId.trim()
      : null;
  const completedComplexName =
    typeof candidate.completedComplexName === 'string' &&
    candidate.completedComplexName.trim().length > 0
      ? candidate.completedComplexName.trim()
      : null;

  return {
    version: 2,
    step,
    complexSubStep,
    name: typeof candidate.name === 'string' ? candidate.name : '',
    country: typeof candidate.country === 'string' ? candidate.country : '',
    countryCode: typeof candidate.countryCode === 'string' ? candidate.countryCode : '',
    province: typeof candidate.province === 'string' ? candidate.province : '',
    locality: typeof candidate.locality === 'string' ? candidate.locality : '',
    address: typeof candidate.address === 'string' ? candidate.address : '',
    coordinates,
    locationSource,
    timeZone: typeof candidate.timeZone === 'string' ? candidate.timeZone : '',
    tzAutoDetected: Boolean(candidate.tzAutoDetected),
    isManualAddressMode: Boolean(candidate.isManualAddressMode),
    ...(typeof candidate.phone === 'string' ? { phone: candidate.phone } : {}),
    ...(typeof candidate.phoneCountryCode === 'string' &&
    /^[A-Za-z]{2}$/.test(candidate.phoneCountryCode.trim())
      ? { phoneCountryCode: candidate.phoneCountryCode.trim().toUpperCase() }
      : {}),
    ...(typeof candidate.phoneCountryManual === 'boolean'
      ? { phoneCountryManual: candidate.phoneCountryManual }
      : {}),
    ownerName: typeof candidate.ownerName === 'string' ? candidate.ownerName : '',
    ownerEmail: typeof candidate.ownerEmail === 'string' ? candidate.ownerEmail : '',
    ownerPhone: typeof candidate.ownerPhone === 'string' ? candidate.ownerPhone : '',
    ...(typeof candidate.ownerPhoneCountryCode === 'string' &&
    /^[A-Za-z]{2}$/.test(candidate.ownerPhoneCountryCode.trim())
      ? { ownerPhoneCountryCode: candidate.ownerPhoneCountryCode.trim().toUpperCase() }
      : {}),
    ...(typeof candidate.ownerPhoneCountryManual === 'boolean'
      ? { ownerPhoneCountryManual: candidate.ownerPhoneCountryManual }
      : {}),
    pendingGoogleAuthSubmit,
    authSubmissionState,
    authMethod,
    pendingEmailVerification,
    ...(onboardingOperationId ? { onboardingOperationId } : {}),
    ...(completedComplexId ? { completedComplexId } : {}),
    ...(completedComplexName ? { completedComplexName } : {}),
    lastAuthError:
      typeof candidate.lastAuthError === 'string' && candidate.lastAuthError.trim()
        ? candidate.lastAuthError
        : null,
    updatedAtMs: updatedAtMs || nowMs,
  };
}

export function saveOnboardingDraft(
  draft: OnboardingDraftState,
  storages: StorageLike[] = getDefaultStorages()
): void {
  const existing = loadOnboardingDraft(storages);
  const authSubmissionState = resolveDraftAuthSubmissionState(draft);
  const operationId =
    (typeof draft.onboardingOperationId === 'string' && draft.onboardingOperationId.trim()) ||
    existing?.onboardingOperationId ||
    createOnboardingOperationId();
  const payload = JSON.stringify({
    ...draft,
    version: 2,
    authSubmissionState,
    pendingGoogleAuthSubmit: authSubmissionState !== 'idle' || Boolean(draft.pendingGoogleAuthSubmit),
    pendingEmailVerification: authSubmissionState === 'awaiting_email_verification',
    onboardingOperationId: operationId,
    updatedAtMs: Date.now(),
  });
  for (const store of storages) {
    try {
      store.setItem(ONBOARDING_DRAFT_STORAGE_KEY, payload);
    } catch {}
  }
}

export function loadOnboardingDraft(
  storages: StorageLike[] = getDefaultStorages(),
  nowMs: number = Date.now()
): OnboardingDraftState | null {
  for (const store of storages) {
    try {
      const raw = store.getItem(ONBOARDING_DRAFT_STORAGE_KEY);
      if (!raw) continue;
      const parsed = JSON.parse(raw);
      const sanitized = sanitizeOnboardingDraft(parsed, nowMs);
      if (sanitized) return sanitized;
    } catch {}
  }
  return null;
}

export function clearOnboardingDraft(
  storages: StorageLike[] = getDefaultStorages()
): void {
  for (const store of storages) {
    try {
      store.removeItem(ONBOARDING_DRAFT_STORAGE_KEY);
    } catch {}
  }
}

export function clearPendingOnboardingAuthFlags(
  storages: StorageLike[] = getDefaultStorages(),
  nowMs: number = Date.now()
): void {
  const existing = loadOnboardingDraft(storages, nowMs);
  if (!existing) return;
  saveOnboardingDraft(
    {
      ...existing,
      authSubmissionState: 'idle',
      pendingGoogleAuthSubmit: false,
      pendingEmailVerification: false,
      lastAuthError: null,
      updatedAtMs: nowMs,
    },
    storages
  );
}

export function prepareOnboardingDraftForEdit(
  targetStep: OnboardingWizardStep = 1,
  storages: StorageLike[] = getDefaultStorages(),
  nowMs: number = Date.now()
): OnboardingDraftState | null {
  const existing = loadOnboardingDraft(storages, nowMs);
  if (!existing) return null;
  const updated: OnboardingDraftState = {
    ...existing,
    step: targetStep,
    authSubmissionState: 'idle',
    pendingGoogleAuthSubmit: false,
    pendingEmailVerification: false,
    lastAuthError: null,
    updatedAtMs: nowMs,
  };
  saveOnboardingDraft(updated, storages);
  return loadOnboardingDraft(storages, nowMs);
}

export function markOnboardingDraftCompleted(
  complexId: string,
  complexName: string,
  storages: StorageLike[] = getDefaultStorages(),
  nowMs: number = Date.now()
): void {
  const existing = loadOnboardingDraft(storages, nowMs);
  if (!existing) return;
  saveOnboardingDraft(
    {
      ...existing,
      authSubmissionState: 'idle',
      pendingGoogleAuthSubmit: false,
      pendingEmailVerification: false,
      completedComplexId: complexId,
      completedComplexName: complexName,
      lastAuthError: null,
      updatedAtMs: nowMs,
    },
    storages
  );
}

export function hasPendingOnboardingAuthSubmission(
  storages: StorageLike[] = getDefaultStorages(),
  nowMs: number = Date.now()
): boolean {
  const draft = loadOnboardingDraft(storages, nowMs);
  if (!draft || draft.completedComplexId) return false;
  const state = resolveDraftAuthSubmissionState(draft);
  return state !== 'idle';
}
