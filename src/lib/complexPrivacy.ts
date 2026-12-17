import type { ComplexUserRole } from '../types';

const SENSITIVE_OWNER_FIELDS = [
  'ownerName',
  'ownerEmail',
  'ownerPhone',
  'memberInviteToken',
  'legacyPhoneReviewStatus',
  'legacyPhoneReviewedAt',
  'legacyPhoneReviewedByUid',
] as const;

const SENSITIVE_MANAGER_FIELDS = [
  'managerName',
  'managerPhone',
  'managerEmail',
] as const;

/**
 * Strips sensitive owner, manager, invitation-secret, and legacy governance
 * fields from in-memory complex documents according to the authenticated user's role.
 * Zero extra Firestore reads; ensures Staff/Manager client state never retains unauthorized PII.
 */
export function sanitizeComplexDocForRole<T extends Record<string, any>>(
  complexDoc: T | null | undefined,
  role: ComplexUserRole | null | undefined
): T | null {
  if (!complexDoc || typeof complexDoc !== 'object') {
    return null;
  }

  const sanitized: Record<string, any> = { ...complexDoc };

  if (role === 'owner') {
    return sanitized as T;
  }

  for (const key of SENSITIVE_OWNER_FIELDS) {
    if (key in sanitized) {
      delete sanitized[key];
    }
  }

  if (role !== 'manager') {
    for (const key of SENSITIVE_MANAGER_FIELDS) {
      if (key in sanitized) {
        delete sanitized[key];
      }
    }
  }

  return sanitized as T;
}
