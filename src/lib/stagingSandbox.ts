import type { User as FirebaseUser } from 'firebase/auth';
import { doc, runTransaction, serverTimestamp } from 'firebase/firestore';
import { db, FIREBASE_ENVIRONMENT } from './firebase';
import { normalizeUnifiedCourt, resolveUnifiedSchedule } from './complexProfileSync';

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
  user: Pick<FirebaseUser, 'uid' | 'email' | 'displayName' | 'photoURL'>
): Promise<{ complexId: string; created: boolean }> {
  if (FIREBASE_ENVIRONMENT !== 'staging') {
    throw new Error('ensureStagingSandboxComplex solo puede ejecutarse en Staging.');
  }

  const complexId = buildStagingSandboxComplexId(user.uid);
  const labelBase =
    user.displayName?.trim() ||
    user.email?.split('@')[0] ||
    'Tester';
  const complexName = `Complejo Test · ${labelBase}`;
  const schedule = resolveUnifiedSchedule({
    openTime: '08:00',
    closeTime: '23:00',
  });

  const complexRef = doc(db, 'complejos', complexId);
  const memberRef = doc(db, 'complejos', complexId, 'members', user.uid);
  const colabRef = doc(db, 'collaborators', user.uid);

  let created = false;

  await runTransaction(db, async (tx) => {
    const [complexSnap, memberSnap, colabSnap] = await Promise.all([
      tx.get(complexRef),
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
        ownerEmail: user.email || '',
        isActivated: true,
        isStagingSandbox: true,
        clientStatus: 'active',
        courts: buildDefaultCourts(),
        hours: schedule.hours,
        weeklySchedule: schedule.weeklySchedule,
        openTime: schedule.openTime,
        closeTime: schedule.closeTime,
        crossesMidnight: schedule.crossesMidnight,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    }

    if (!memberSnap.exists()) {
      tx.set(memberRef, {
        uid: user.uid,
        email: user.email || '',
        displayName: labelBase,
        photoURL: user.photoURL || null,
        role: 'owner',
        joinedAt: serverTimestamp(),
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
        activeComplexId: complexId,
        complexIds: nextIds,
        memberships: nextMemberships,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    } else if (!hasComplexInIds || !hasMembership || !prevColab.activeComplexId) {
      tx.update(colabRef, {
        uid: user.uid,
        email: user.email || prevColab.email || '',
        name: labelBase,
        activeComplexId: prevColab.activeComplexId || complexId,
        complexIds: nextIds,
        memberships: nextMemberships,
        updatedAt: serverTimestamp(),
      });
    }
  });

  return { complexId, created };
}
