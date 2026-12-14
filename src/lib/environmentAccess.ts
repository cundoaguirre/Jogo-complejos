import type { User as FirebaseUser } from 'firebase/auth';
import {
  collection,
  doc,
  onSnapshot,
  orderBy,
  query,
  serverTimestamp,
  setDoc,
  updateDoc,
  type Unsubscribe,
} from 'firebase/firestore';
import { db, FIREBASE_ENVIRONMENT } from './firebase';

export const STAGING_TESTERS_COLLECTION = 'staging_testers';

export type EnvironmentAccessStatus =
  | 'idle'
  | 'checking'
  | 'authorized'
  | 'denied';

export type EnvironmentAccessDeniedReason =
  | 'not_registered'
  | 'revoked'
  | 'email_unverified'
  | 'email_mismatch'
  | 'permission_denied'
  | null;

export type StagingTesterRole = 'tester' | 'admin';

export interface StagingTesterRecord {
  uid: string;
  email: string;
  enabled: boolean;
  role: StagingTesterRole;
  displayName?: string | null;
  notes?: string | null;
  createdAt?: any;
  updatedAt?: any;
  revokedAt?: any;
  updatedByUid?: string | null;
}

export interface EnvironmentAccessEvaluation {
  status: EnvironmentAccessStatus;
  reason: EnvironmentAccessDeniedReason;
  isEnvironmentAdmin: boolean;
  testerRecord: StagingTesterRecord | null;
}

export function normalizeEmail(value: unknown): string {
  return typeof value === 'string' ? value.trim().toLowerCase() : '';
}

export function evaluateEnvironmentAccessDocument(params: {
  environment: 'staging' | 'production';
  user: Pick<FirebaseUser, 'uid' | 'email' | 'emailVerified'> | null;
  docExists: boolean;
  docData: Record<string, any> | null | undefined;
}): EnvironmentAccessEvaluation {
  if (params.environment !== 'staging') {
    return {
      status: params.user ? 'authorized' : 'idle',
      reason: null,
      isEnvironmentAdmin: false,
      testerRecord: null,
    };
  }

  if (!params.user) {
    return {
      status: 'idle',
      reason: null,
      isEnvironmentAdmin: false,
      testerRecord: null,
    };
  }

  if (!params.user.emailVerified) {
    return {
      status: 'denied',
      reason: 'email_unverified',
      isEnvironmentAdmin: false,
      testerRecord: null,
    };
  }

  if (!params.docExists || !params.docData) {
    return {
      status: 'denied',
      reason: 'not_registered',
      isEnvironmentAdmin: false,
      testerRecord: null,
    };
  }

  const recordUid = typeof params.docData.uid === 'string' ? params.docData.uid.trim() : '';
  if (recordUid && recordUid !== params.user.uid) {
    return {
      status: 'denied',
      reason: 'not_registered',
      isEnvironmentAdmin: false,
      testerRecord: null,
    };
  }

  const docEmail = normalizeEmail(params.docData.email);
  const userEmail = normalizeEmail(params.user.email);
  if (docEmail && (!userEmail || docEmail !== userEmail)) {
    return {
      status: 'denied',
      reason: 'email_mismatch',
      isEnvironmentAdmin: false,
      testerRecord: null,
    };
  }

  const enabled = params.docData.enabled === true;
  if (!enabled) {
    return {
      status: 'denied',
      reason: 'revoked',
      isEnvironmentAdmin: false,
      testerRecord: null,
    };
  }

  const role: StagingTesterRole =
    params.docData.role === 'admin' ? 'admin' : 'tester';

  return {
    status: 'authorized',
    reason: null,
    isEnvironmentAdmin: role === 'admin',
    testerRecord: {
      uid: recordUid || params.user.uid,
      email: docEmail || userEmail,
      enabled: true,
      role,
      displayName: params.docData.displayName || null,
      notes: params.docData.notes || null,
      createdAt: params.docData.createdAt,
      updatedAt: params.docData.updatedAt,
      revokedAt: params.docData.revokedAt || null,
      updatedByUid: params.docData.updatedByUid || null,
    },
  };
}

export function subscribeEnvironmentAccess(
  user: Pick<FirebaseUser, 'uid' | 'email' | 'emailVerified'> | null,
  onEvaluation: (evaluation: EnvironmentAccessEvaluation) => void
): Unsubscribe {
  if (FIREBASE_ENVIRONMENT !== 'staging') {
    onEvaluation(
      evaluateEnvironmentAccessDocument({
        environment: FIREBASE_ENVIRONMENT,
        user,
        docExists: false,
        docData: null,
      })
    );
    return () => {};
  }

  if (!user) {
    onEvaluation({
      status: 'idle',
      reason: null,
      isEnvironmentAdmin: false,
      testerRecord: null,
    });
    return () => {};
  }

  if (!user.emailVerified) {
    onEvaluation({
      status: 'denied',
      reason: 'email_unverified',
      isEnvironmentAdmin: false,
      testerRecord: null,
    });
    return () => {};
  }

  const testerRef = doc(db, STAGING_TESTERS_COLLECTION, user.uid);
  return onSnapshot(
    testerRef,
    (snap) => {
      onEvaluation(
        evaluateEnvironmentAccessDocument({
          environment: 'staging',
          user,
          docExists: snap.exists(),
          docData: snap.exists() ? snap.data() : null,
        })
      );
    },
    (error) => {
      console.warn('[EnvironmentAccess] Error validando acceso en Staging:', error?.code || error?.message);
      onEvaluation({
        status: 'denied',
        reason: 'permission_denied',
        isEnvironmentAdmin: false,
        testerRecord: null,
      });
    }
  );
}

export function subscribeStagingTestersList(
  onUpdate: (testers: StagingTesterRecord[]) => void,
  onError?: (err: any) => void
): Unsubscribe {
  if (FIREBASE_ENVIRONMENT !== 'staging') {
    onUpdate([]);
    return () => {};
  }

  const testersQuery = query(
    collection(db, STAGING_TESTERS_COLLECTION),
    orderBy('email', 'asc')
  );

  return onSnapshot(
    testersQuery,
    (snap) => {
      const list: StagingTesterRecord[] = snap.docs.map((d) => {
        const data = d.data() || {};
        return {
          uid: String(data.uid || d.id),
          email: String(data.email || ''),
          enabled: data.enabled === true,
          role: data.role === 'admin' ? 'admin' : 'tester',
          displayName: data.displayName || null,
          notes: data.notes || null,
          createdAt: data.createdAt,
          updatedAt: data.updatedAt,
          revokedAt: data.revokedAt || null,
          updatedByUid: data.updatedByUid || null,
        };
      });
      onUpdate(list);
    },
    (err) => {
      console.warn('[EnvironmentAccess] Error listando testers de Staging:', err);
      onError?.(err);
    }
  );
}

export async function authorizeStagingTester(params: {
  uid: string;
  email: string;
  role: StagingTesterRole;
  displayName?: string;
  notes?: string;
  actorUid: string;
}): Promise<void> {
  if (FIREBASE_ENVIRONMENT !== 'staging') {
    throw new Error('La gestión de testers solo está disponible en Staging.');
  }

  const cleanUid = params.uid.trim();
  const cleanEmail = normalizeEmail(params.email);
  if (!cleanUid || !/^[a-zA-Z0-9_-]+$/.test(cleanUid)) {
    throw new Error('UID de Firebase Auth inválido.');
  }
  if (!cleanEmail || !cleanEmail.includes('@')) {
    throw new Error('El correo electrónico es obligatorio y debe ser válido.');
  }

  const ref = doc(db, STAGING_TESTERS_COLLECTION, cleanUid);
  await setDoc(
    ref,
    {
      uid: cleanUid,
      email: cleanEmail,
      enabled: true,
      role: params.role === 'admin' ? 'admin' : 'tester',
      displayName: params.displayName?.trim() || null,
      notes: params.notes?.trim() || null,
      revokedAt: null,
      updatedByUid: params.actorUid,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    },
    { merge: true }
  );
}

export async function setStagingTesterEnabled(params: {
  uid: string;
  enabled: boolean;
  actorUid: string;
}): Promise<void> {
  if (FIREBASE_ENVIRONMENT !== 'staging') {
    throw new Error('La gestión de testers solo está disponible en Staging.');
  }
  const cleanUid = params.uid.trim();
  if (!cleanUid) throw new Error('UID inválido.');
  if (cleanUid === params.actorUid && !params.enabled) {
    throw new Error('No podés revocar tu propia cuenta administradora desde la UI.');
  }

  await updateDoc(doc(db, STAGING_TESTERS_COLLECTION, cleanUid), {
    enabled: params.enabled,
    revokedAt: params.enabled ? null : serverTimestamp(),
    updatedByUid: params.actorUid,
    updatedAt: serverTimestamp(),
  });
}
