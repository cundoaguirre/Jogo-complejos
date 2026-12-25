import type { User as FirebaseUser } from 'firebase/auth';
import { doc, runTransaction, serverTimestamp } from 'firebase/firestore';
import { db, FIREBASE_ENVIRONMENT } from './firebase';
import { normalizeUnifiedCourt, resolveUnifiedSchedule } from './complexProfileSync';
import { parseAuthActionParams, splitPersonDisplayName } from './authValidation';
import { buildPrivateOwnerDocPayload } from './complexPrivateData';

export interface StagingSandboxTxLike {
  get(ref: any): Promise<{ exists(): boolean; data(): any }>;
  set(ref: any, data: Record<string, any>): void;
  update(ref: any, data: Record<string, any>): void;
}

export interface EnsureStagingSandboxOptions {
  pathname?: string;
  search?: string | URLSearchParams;
  firestore?: {
    docRef: (...segments: string[]) => any;
    runTransaction: <T>(fn: (tx: StagingSandboxTxLike) => Promise<T>) => Promise<T>;
    serverTimestamp: () => any;
  };
}

export function isAuthActionRoute(
  pathname: string = typeof window !== 'undefined' ? window.location.pathname : '/',
  search: string | URLSearchParams = typeof window !== 'undefined' ? window.location.search : ''
): boolean {
  const parsed = parseAuthActionParams(pathname, search);
  return parsed.isActionPath || parsed.kind !== 'none';
}

export function isStagingSandboxAutoProvisionRoute(
  pathname: string = typeof window !== 'undefined' ? window.location.pathname : '/',
  search: string | URLSearchParams = typeof window !== 'undefined' ? window.location.search : ''
): boolean {
  const cleanPath = String(pathname || '/').trim();
  const normalizedPath = cleanPath.toLowerCase();
  if (normalizedPath.startsWith('/invite/')) {
    return false;
  }
  if (normalizedPath.startsWith('/onboarding')) {
    return false;
  }
  const params =
    search instanceof URLSearchParams
      ? search
      : new URLSearchParams(String(search || '').replace(/^\?/, ''));
  if (params.get('onboarding') === '1') {
    return false;
  }
  if (isAuthActionRoute(cleanPath, params)) {
    return false;
  }
  return true;
}

export function shouldAutoProvisionStagingSandbox(params?: {
  environment?: 'staging' | 'production';
  pathname?: string;
  search?: string | URLSearchParams;
}): boolean {
  const environment = params?.environment ?? FIREBASE_ENVIRONMENT;
  if (environment !== 'staging') {
    return false;
  }
  return isStagingSandboxAutoProvisionRoute(params?.pathname, params?.search);
}

function buildStagingSandboxComplexId(uid: string): string {
  const sanitized = uid.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 64);
  return `staging-sandbox-${sanitized}`;
}

function buildDefaultCourts() {
  return [
    normalizeUnifiedCourt(
      {
        id: 'court-1',
        name: 'Cancha 1 (F5)',
        sport: 'fútbol 5',
        type: 'Fútbol 5',
        surface: 'sintético',
        price: 28000,
        status: 'activa',
      },
      0
    ),
    normalizeUnifiedCourt(
      {
        id: 'court-2',
        name: 'Cancha 2 (F7)',
        sport: 'fútbol 7',
        type: 'Fútbol 7',
        surface: 'sintético',
        price: 42000,
        status: 'activa',
      },
      1
    ),
    normalizeUnifiedCourt(
      {
        id: 'court-3',
        name: 'Cancha 3 (Pádel)',
        sport: 'pádel',
        type: 'Pádel',
        surface: 'blindex',
        price: 24000,
        status: 'activa',
      },
      2
    ),
  ];
}

/**
 * En Staging (Jogo Test), garantiza que toda cuenta autorizada pueda operar
 * de forma inmediata en su complejo de pruebas sin exigir invitaciones del ERP
 * ni membresías comerciales de Producción.
 */
export async function ensureStagingSandboxComplex(
  user: Pick<FirebaseUser, 'uid' | 'email' | 'displayName' | 'photoURL'>,
  options?: EnsureStagingSandboxOptions
): Promise<{ complexId: string; created: boolean }> {
  if (FIREBASE_ENVIRONMENT !== 'staging') {
    throw new Error('ensureStagingSandboxComplex solo puede ejecutarse en Staging.');
  }

  const complexId = buildStagingSandboxComplexId(user.uid);
  if (!isStagingSandboxAutoProvisionRoute(options?.pathname, options?.search)) {
    return { complexId, created: false };
  }

  const fsAdapter = options?.firestore ?? {
    docRef: (...segments: string[]) => doc(db, ...(segments as [string, ...string[]])),
    runTransaction: <T>(fn: (tx: StagingSandboxTxLike) => Promise<T>) =>
      runTransaction(db, (tx) => fn(tx as unknown as StagingSandboxTxLike)),
    serverTimestamp: () => serverTimestamp(),
  };

  const labelBase =
    user.displayName?.trim() ||
    user.email?.split('@')[0] ||
    'Tester';
  const nameParts = splitPersonDisplayName(labelBase);
  const complexName = `Complejo Test · ${labelBase}`;
  const schedule = resolveUnifiedSchedule({
    openTime: '08:00',
    closeTime: '23:00',
  });

  const complexRef = fsAdapter.docRef('complejos', complexId);
  const privateOwnerRef = fsAdapter.docRef('complejos', complexId, 'private', 'owner');
  const memberRef = fsAdapter.docRef('complejos', complexId, 'members', user.uid);
  const colabRef = fsAdapter.docRef('collaborators', user.uid);

  let created = false;

  await fsAdapter.runTransaction(async (tx) => {
    const [complexSnap, privateOwnerSnap, memberSnap, colabSnap] = await Promise.all([
      tx.get(complexRef),
      tx.get(privateOwnerRef),
      tx.get(memberRef),
      tx.get(colabRef),
    ]);

    if (!complexSnap.exists()) {
      created = true;
      tx.set(complexRef, {
        id: complexId,
        name: complexName,
        company: complexName,
        city: 'Entorno Staging',
        address: 'Complejo de pruebas — Jogo Test',
        timeZone: schedule.timeZone,
        ownerUid: user.uid,
        isActivated: true,
        isStagingSandbox: true,
        clientStatus: 'active',
        courts: buildDefaultCourts(),
        hours: schedule.hours,
        weeklySchedule: schedule.weeklySchedule,
        openTime: schedule.openTime,
        closeTime: schedule.closeTime,
        crossesMidnight: schedule.crossesMidnight,
        createdAt: fsAdapter.serverTimestamp(),
        updatedAt: fsAdapter.serverTimestamp(),
      });
    }

    if (!privateOwnerSnap.exists()) {
      tx.set(privateOwnerRef, {
        ...buildPrivateOwnerDocPayload({
          complexId,
          ownerUid: user.uid,
          ownerEmail: user.email || '',
          ownerName: labelBase,
        }),
        createdAt: fsAdapter.serverTimestamp(),
        updatedAt: fsAdapter.serverTimestamp(),
      });
    }

    if (!memberSnap.exists()) {
      tx.set(memberRef, {
        uid: user.uid,
        email: user.email || '',
        displayName: labelBase,
        photoURL: user.photoURL || null,
        role: 'owner',
        joinedAt: fsAdapter.serverTimestamp(),
      });
    }

    const prevColab = colabSnap.exists() ? colabSnap.data() || {} : {};
    const prevIds: string[] = Array.isArray(prevColab.complexIds)
      ? prevColab.complexIds.filter((id: any) => typeof id === 'string' && id.trim().length > 0)
      : [];
    const prevMemberships: Array<{ complexId: string; complexName: string; role: string }> =
      Array.isArray(prevColab.memberships) ? prevColab.memberships : [];

    const hasComplexInIds = prevIds.includes(complexId);
    const hasMembership = prevMemberships.some((m) => m?.complexId === complexId);

    const nextIds = hasComplexInIds ? prevIds : [...prevIds, complexId];
    const nextMemberships = hasMembership
      ? prevMemberships
      : [
          ...prevMemberships,
          {
            complexId,
            complexName: complexSnap.exists() ? (complexSnap.data()?.name || complexName) : complexName,
            role: 'owner',
          },
        ];

    if (!colabSnap.exists()) {
      tx.set(colabRef, {
        uid: user.uid,
        email: user.email || '',
        name: labelBase,
        ...(nameParts.firstName ? { firstName: nameParts.firstName } : {}),
        ...(nameParts.lastName ? { lastName: nameParts.lastName } : {}),
        activeComplexId: complexId,
        complexIds: nextIds,
        memberships: nextMemberships,
        createdAt: fsAdapter.serverTimestamp(),
        updatedAt: fsAdapter.serverTimestamp(),
      });
    } else if (!hasComplexInIds || !hasMembership || !prevColab.activeComplexId) {
      const existingName = typeof prevColab.name === 'string' ? prevColab.name.trim() : '';
      const existingEmail = typeof prevColab.email === 'string' ? prevColab.email.trim() : '';
      const existingFirstName = typeof prevColab.firstName === 'string' ? prevColab.firstName.trim() : '';
      const existingLastName = typeof prevColab.lastName === 'string' ? prevColab.lastName.trim() : '';
      const resolvedName = existingName || labelBase;
      const resolvedNameParts = splitPersonDisplayName(resolvedName);
      tx.update(colabRef, {
        uid: prevColab.uid || user.uid,
        email: existingEmail || user.email || '',
        name: resolvedName,
        ...(!existingFirstName && resolvedNameParts.firstName ? { firstName: resolvedNameParts.firstName } : {}),
        ...(!existingLastName && resolvedNameParts.lastName ? { lastName: resolvedNameParts.lastName } : {}),
        activeComplexId: prevColab.activeComplexId || complexId,
        complexIds: nextIds,
        memberships: nextMemberships,
        updatedAt: fsAdapter.serverTimestamp(),
      });
    }
  });

  return { complexId, created };
}
