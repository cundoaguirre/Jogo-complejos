export type InviteAuthSubmissionState =
  | 'idle'
  | 'google_in_flight'
  | 'email_register_in_flight'
  | 'email_login_in_flight'
  | 'awaiting_email_verification'
  | 'ready_to_claim';

export type InviteDraftStep = 'profile' | 'auth';

export interface InviteDraftState {
  version: 1;
  token: string;
  step?: InviteDraftStep;
  fullName?: string;
  firstName: string;
  lastName: string;
  email: string;
  phone: string;
  phoneCountryCode?: string;
  authMethod?: 'google' | 'email_password';
  authSubmissionState: InviteAuthSubmissionState;
  completedComplexId?: string | null;
  completedComplexName?: string | null;
  lastAuthError: string | null;
  updatedAtMs: number;
}

export const INVITE_DRAFT_STORAGE_KEY = 'jogo_employee_invite_draft_v1';
export const INVITE_DRAFT_TTL_MS = 24 * 60 * 60 * 1000;

export interface InviteStorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

const VALID_INVITE_AUTH_STATES: ReadonlySet<InviteAuthSubmissionState> = new Set([
  'idle',
  'google_in_flight',
  'email_register_in_flight',
  'email_login_in_flight',
  'awaiting_email_verification',
  'ready_to_claim',
]);

function getDefaultStorages(): InviteStorageLike[] {
  if (typeof window === 'undefined') return [];
  const targets: InviteStorageLike[] = [];
  try {
    if (window.sessionStorage) targets.push(window.sessionStorage);
  } catch {}
  try {
    if (window.localStorage) targets.push(window.localStorage);
  } catch {}
  return targets;
}

export function resolveInviteAuthSubmissionState(
  candidate: Partial<InviteDraftState>
): InviteAuthSubmissionState {
  if (
    candidate.authSubmissionState &&
    VALID_INVITE_AUTH_STATES.has(candidate.authSubmissionState)
  ) {
    return candidate.authSubmissionState;
  }
  return 'idle';
}

export function resolveInviteDraftStep(
  candidate: Partial<InviteDraftState>,
  resolvedAuthState: InviteAuthSubmissionState
): InviteDraftStep {
  if (candidate.step === 'profile' || candidate.step === 'auth') {
    return candidate.step;
  }
  const combinedLegacyName = [
    typeof candidate.firstName === 'string' ? candidate.firstName.trim() : '',
    typeof candidate.lastName === 'string' ? candidate.lastName.trim() : '',
  ]
    .filter(Boolean)
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim();
  const hasFullName =
    (typeof candidate.fullName === 'string' && candidate.fullName.trim().length > 0) ||
    combinedLegacyName.length > 0;
  const hasProfileFields =
    hasFullName &&
    typeof candidate.email === 'string' &&
    candidate.email.trim().length > 0 &&
    typeof candidate.phone === 'string' &&
    candidate.phone.trim().length > 0;
  if (resolvedAuthState !== 'idle' && hasProfileFields) {
    return 'auth';
  }
  return 'profile';
}

export function sanitizeInviteDraft(
  raw: unknown,
  nowMs: number = Date.now()
): InviteDraftState | null {
  if (!raw || typeof raw !== 'object') return null;
  const candidate = raw as Partial<InviteDraftState>;
  if (candidate.version !== 1) return null;

  const cleanToken = typeof candidate.token === 'string' ? candidate.token.trim() : '';
  if (!cleanToken) return null;

  const updatedAtMs =
    typeof candidate.updatedAtMs === 'number' && Number.isFinite(candidate.updatedAtMs)
      ? candidate.updatedAtMs
      : 0;
  if (updatedAtMs > 0 && nowMs - updatedAtMs > INVITE_DRAFT_TTL_MS) {
    return null;
  }

  const authMethod: 'google' | 'email_password' =
    candidate.authMethod === 'email_password' ? 'email_password' : 'google';
  const authSubmissionState = resolveInviteAuthSubmissionState(candidate);
  const step = resolveInviteDraftStep(candidate, authSubmissionState);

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

  const rawFirstName = typeof candidate.firstName === 'string' ? candidate.firstName : '';
  const rawLastName = typeof candidate.lastName === 'string' ? candidate.lastName : '';
  const legacyCombined = [rawFirstName.trim(), rawLastName.trim()]
    .filter(Boolean)
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim();
  const fullName =
    typeof candidate.fullName === 'string' && candidate.fullName.trim().length > 0
      ? candidate.fullName.trim().replace(/\s+/g, ' ')
      : legacyCombined;

  return {
    version: 1,
    token: cleanToken,
    step,
    ...(fullName ? { fullName } : {}),
    firstName: rawFirstName,
    lastName: rawLastName,
    email: typeof candidate.email === 'string' ? candidate.email : '',
    phone: typeof candidate.phone === 'string' ? candidate.phone : '',
    ...(typeof candidate.phoneCountryCode === 'string' &&
    /^[A-Za-z]{2}$/.test(candidate.phoneCountryCode.trim())
      ? { phoneCountryCode: candidate.phoneCountryCode.trim().toUpperCase() }
      : {}),
    authMethod,
    authSubmissionState,
    ...(completedComplexId ? { completedComplexId } : {}),
    ...(completedComplexName ? { completedComplexName } : {}),
    lastAuthError:
      typeof candidate.lastAuthError === 'string' && candidate.lastAuthError.trim()
        ? candidate.lastAuthError
        : null,
    updatedAtMs: updatedAtMs || nowMs,
  };
}

export function saveInviteDraft(
  draft: InviteDraftState,
  storages: InviteStorageLike[] = getDefaultStorages()
): void {
  const cleanToken = String(draft.token || '').trim();
  if (!cleanToken) return;

  const nowMs = Date.now();
  const sanitized = sanitizeInviteDraft(
    {
      version: 1,
      token: cleanToken,
      step: draft.step,
      fullName: draft.fullName,
      firstName: draft.firstName,
      lastName: draft.lastName,
      email: draft.email,
      phone: draft.phone,
      phoneCountryCode: draft.phoneCountryCode,
      authMethod: draft.authMethod,
      authSubmissionState: resolveInviteAuthSubmissionState(draft),
      completedComplexId: draft.completedComplexId,
      completedComplexName: draft.completedComplexName,
      lastAuthError: draft.lastAuthError,
      updatedAtMs: nowMs,
    },
    nowMs
  );
  if (!sanitized) return;

  const payload = JSON.stringify({
    ...sanitized,
    updatedAtMs: nowMs,
  });

  for (const store of storages) {
    try {
      store.setItem(INVITE_DRAFT_STORAGE_KEY, payload);
    } catch {}
  }
}

export function loadInviteDraft(
  expectedToken?: string,
  storages: InviteStorageLike[] = getDefaultStorages(),
  nowMs: number = Date.now()
): InviteDraftState | null {
  const cleanExpected = typeof expectedToken === 'string' ? expectedToken.trim() : '';
  for (const store of storages) {
    try {
      const raw = store.getItem(INVITE_DRAFT_STORAGE_KEY);
      if (!raw) continue;
      const parsed = JSON.parse(raw);
      const sanitized = sanitizeInviteDraft(parsed, nowMs);
      if (!sanitized) continue;
      if (cleanExpected && sanitized.token !== cleanExpected) continue;
      return sanitized;
    } catch {}
  }
  return null;
}

export function clearInviteDraft(
  storages: InviteStorageLike[] = getDefaultStorages()
): void {
  for (const store of storages) {
    try {
      store.removeItem(INVITE_DRAFT_STORAGE_KEY);
    } catch {}
  }
}

export function clearPendingInviteAuthFlags(
  expectedToken?: string,
  storages: InviteStorageLike[] = getDefaultStorages(),
  nowMs: number = Date.now()
): void {
  const existing = loadInviteDraft(expectedToken, storages, nowMs);
  if (!existing) return;
  saveInviteDraft(
    {
      ...existing,
      authSubmissionState: 'idle',
      lastAuthError: null,
      updatedAtMs: nowMs,
    },
    storages
  );
}

export function markInviteDraftCompleted(
  token: string,
  complexId: string,
  complexName: string,
  storages: InviteStorageLike[] = getDefaultStorages(),
  nowMs: number = Date.now()
): void {
  const existing = loadInviteDraft(token, storages, nowMs);
  const base: InviteDraftState = existing || {
    version: 1,
    token: token.trim(),
    step: 'auth',
    firstName: '',
    lastName: '',
    email: '',
    phone: '',
    authSubmissionState: 'idle',
    lastAuthError: null,
    updatedAtMs: nowMs,
  };
  saveInviteDraft(
    {
      ...base,
      authSubmissionState: 'idle',
      completedComplexId: complexId,
      completedComplexName: complexName,
      lastAuthError: null,
      updatedAtMs: nowMs,
    },
    storages
  );
}

export function getPendingInviteToken(
  storages: InviteStorageLike[] = getDefaultStorages(),
  nowMs: number = Date.now()
): string | null {
  const draft = loadInviteDraft(undefined, storages, nowMs);
  if (!draft || draft.completedComplexId) return null;
  return draft.token || null;
}

export function hasPendingInviteAuthSubmission(
  expectedToken?: string,
  storages: InviteStorageLike[] = getDefaultStorages(),
  nowMs: number = Date.now()
): boolean {
  const draft = loadInviteDraft(expectedToken, storages, nowMs);
  if (!draft || draft.completedComplexId) return false;
  return resolveInviteAuthSubmissionState(draft) !== 'idle';
}
