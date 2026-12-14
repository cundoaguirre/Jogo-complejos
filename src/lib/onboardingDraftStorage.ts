import type { ComplexCoordinates, ComplexLocationSource } from '../types';

export type OnboardingWizardStep = 1 | 2 | 3;

export interface OnboardingDraftState {
  version: 2;
  step: OnboardingWizardStep;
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
  ownerName: string;
  ownerEmail: string;
  ownerPhone: string;
  pendingGoogleAuthSubmit: boolean;
  authMethod?: 'google' | 'email_password';
  pendingEmailVerification?: boolean;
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

  return {
    version: 2,
    step,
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
    ownerName: typeof candidate.ownerName === 'string' ? candidate.ownerName : '',
    ownerEmail: typeof candidate.ownerEmail === 'string' ? candidate.ownerEmail : '',
    ownerPhone: typeof candidate.ownerPhone === 'string' ? candidate.ownerPhone : '',
    pendingGoogleAuthSubmit: Boolean(candidate.pendingGoogleAuthSubmit),
    authMethod,
    pendingEmailVerification: Boolean(candidate.pendingEmailVerification),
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
  const payload = JSON.stringify({
    ...draft,
    version: 2,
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

export function hasPendingOnboardingAuthSubmission(
  storages: StorageLike[] = getDefaultStorages(),
  nowMs: number = Date.now()
): boolean {
  const draft = loadOnboardingDraft(storages, nowMs);
  return Boolean(draft?.pendingGoogleAuthSubmit);
}
