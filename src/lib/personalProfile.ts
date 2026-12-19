import {
  doc as firestoreDoc,
  runTransaction as firestoreRunTransaction,
  serverTimestamp as firestoreServerTimestamp,
} from 'firebase/firestore';
import { db } from './firebase';
import { formatPersonFullName } from './authValidation';
import { validateStructuredPhoneInput } from '../shared/phone';

export interface PersonalProfileValidationInput {
  firstName: string;
  lastName: string;
  phone: string;
  phoneCountryCode?: string | null;
  complexContext?: {
    countryCode?: string;
    country?: string;
    timeZone?: string;
  } | null;
}

export interface PersonalProfileValidationResult {
  isValid: boolean;
  cleanFirstName: string;
  cleanLastName: string;
  fullName: string;
  normalizedPhone: string;
  errors: {
    firstName?: string;
    lastName?: string;
    phone?: string;
  };
}

export interface PersonalProfileTxLike {
  get: (ref: any) => Promise<{
    exists: () => boolean;
    data: () => Record<string, any> | undefined;
  }>;
  set: (ref: any, data: Record<string, any>, options?: { merge?: boolean }) => void;
  update: (ref: any, data: Record<string, any>) => void;
}

export interface PersonalProfileFirestoreAdapter {
  docRef: (...segments: string[]) => any;
  serverTimestamp: () => unknown;
  runTransaction: <T>(fn: (tx: PersonalProfileTxLike) => Promise<T>) => Promise<T>;
}

export interface SavePersonalProfileAtomicInput {
  uid: string;
  complexId?: string | null;
  firstName: string;
  lastName: string;
  phone: string;
  syncMemberDisplayName?: boolean;
}

export interface SavePersonalProfileAtomicResult {
  uid: string;
  firstName: string;
  lastName: string;
  name: string;
  phone: string;
  collaboratorUpdated: boolean;
  memberDisplayNameSynced: boolean;
}

export function validatePersonalProfileInput(
  input: PersonalProfileValidationInput
): PersonalProfileValidationResult {
  const cleanFirstName = String(input.firstName || '').trim();
  const cleanLastName = String(input.lastName || '').trim();
  const cleanPhone = String(input.phone || '').trim();

  const errors: PersonalProfileValidationResult['errors'] = {};

  if (!cleanFirstName) {
    errors.firstName = 'Ingresá tu nombre.';
  } else if (cleanFirstName.length > 120) {
    errors.firstName = 'El nombre no puede superar los 120 caracteres.';
  }

  if (cleanLastName.length > 120) {
    errors.lastName = 'El apellido no puede superar los 120 caracteres.';
  }

  let normalizedPhone = cleanPhone;
  if (!cleanPhone) {
    errors.phone = 'Ingresá tu teléfono personal.';
  } else {
    const phoneValidation = validateStructuredPhoneInput({
      rawInput: cleanPhone,
      countryCode: input.phoneCountryCode || null,
      complexContext: input.complexContext ?? undefined,
    });
    if (!phoneValidation.isValid || !phoneValidation.normalizedE164) {
      errors.phone =
        phoneValidation.errorMessage || 'Ingresá un número de teléfono válido.';
    } else {
      normalizedPhone = phoneValidation.normalizedE164;
    }
  }

  const fullName = formatPersonFullName(cleanFirstName, cleanLastName);

  return {
    isValid: !errors.firstName && !errors.lastName && !errors.phone,
    cleanFirstName,
    cleanLastName,
    fullName,
    normalizedPhone,
    errors,
  };
}

function createDefaultPersonalProfileFirestoreAdapter(): PersonalProfileFirestoreAdapter {
  return {
    docRef: (...segments: string[]) =>
      firestoreDoc(db, ...(segments as [string, ...string[]])),
    serverTimestamp: () => firestoreServerTimestamp(),
    runTransaction: <T>(fn: (tx: PersonalProfileTxLike) => Promise<T>) =>
      firestoreRunTransaction(db, (tx) =>
        fn(tx as unknown as PersonalProfileTxLike)
      ),
  };
}

/**
 * Saves personal profile fields ONLY in collaborators/{uid} and atomically
 * syncs displayName in complejos/{complexId}/members/{uid} when changed.
 * Never modifies email, role, memberships, complexIds, or Firebase Auth displayName.
 */
export async function savePersonalProfileAtomic(
  input: SavePersonalProfileAtomicInput,
  options?: {
    firestore?: PersonalProfileFirestoreAdapter;
  }
): Promise<SavePersonalProfileAtomicResult> {
  const uid = String(input.uid || '').trim();
  if (!uid) {
    throw new Error('Sesión requerida para actualizar tu perfil personal.');
  }

  const cleanFirstName = String(input.firstName || '').trim();
  const cleanLastName = String(input.lastName || '').trim();
  const cleanPhone = String(input.phone || '').trim();
  const cleanComplexId = String(input.complexId || '').trim();
  const syncMemberDisplayName = input.syncMemberDisplayName !== false;

  if (!cleanFirstName || cleanFirstName.length > 120) {
    throw new Error('Ingresá un nombre válido.');
  }
  if (cleanLastName.length > 120) {
    throw new Error('El apellido no puede superar los 120 caracteres.');
  }
  if (!cleanPhone || cleanPhone.length < 7 || cleanPhone.length > 40) {
    throw new Error('Ingresá un teléfono personal válido.');
  }

  const fullName = formatPersonFullName(cleanFirstName, cleanLastName) || cleanFirstName;
  const fs = options?.firestore ?? createDefaultPersonalProfileFirestoreAdapter();

  let memberDisplayNameSynced = false;

  await fs.runTransaction(async (tx) => {
    const colabRef = fs.docRef('collaborators', uid);
    const memberRef = cleanComplexId
      ? fs.docRef('complejos', cleanComplexId, 'members', uid)
      : null;

    const [colabSnap, memberSnap] = await Promise.all([
      tx.get(colabRef),
      memberRef ? tx.get(memberRef) : Promise.resolve(null),
    ]);

    const existingColab = colabSnap.exists() ? colabSnap.data() || {} : null;
    const colabPatch: Record<string, any> = {
      firstName: cleanFirstName,
      lastName: cleanLastName,
      name: fullName,
      phone: cleanPhone,
      updatedAt: fs.serverTimestamp(),
    };

    if (!existingColab) {
      tx.set(
        colabRef,
        {
          uid,
          ...colabPatch,
        },
        { merge: true }
      );
    } else {
      if (!existingColab.uid) {
        colabPatch.uid = uid;
      }
      tx.update(colabRef, colabPatch);
    }

    if (syncMemberDisplayName && memberRef && memberSnap && memberSnap.exists()) {
      const existingMemberData = memberSnap.data() || {};
      const currentDisplayName = String(existingMemberData.displayName || '').trim();
      const targetDisplayName = fullName.slice(0, 160);
      if (targetDisplayName && currentDisplayName !== targetDisplayName) {
        tx.update(memberRef, {
          displayName: targetDisplayName,
          updatedAt: fs.serverTimestamp(),
        });
        memberDisplayNameSynced = true;
      }
    }
  });

  return {
    uid,
    firstName: cleanFirstName,
    lastName: cleanLastName,
    name: fullName,
    phone: cleanPhone,
    collaboratorUpdated: true,
    memberDisplayNameSynced,
  };
}
