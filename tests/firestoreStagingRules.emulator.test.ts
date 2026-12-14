import { test, before, after, beforeEach } from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import {
  initializeTestEnvironment,
  assertFails,
  assertSucceeds,
  type RulesTestEnvironment,
} from '@firebase/rules-unit-testing';
import {
  collection,
  doc,
  getDoc,
  getDocs,
  setDoc,
  updateDoc,
  setLogLevel,
} from 'firebase/firestore';

const ROOT_DIR = path.resolve(import.meta.dirname, '..');
const STAGING_RULES_PATH = path.join(ROOT_DIR, 'firestore.staging.rules');
const PROJECT_ID = 'demo-jogo-staging-rules';

let testEnv: RulesTestEnvironment;

function parseEmulatorHostPort(): { host: string; port: number } {
  const envVal = process.env.FIRESTORE_EMULATOR_HOST || '127.0.0.1:8080';
  const [host, portStr] = envVal.split(':');
  return {
    host: host || '127.0.0.1',
    port: Number(portStr || 8080),
  };
}

before(async () => {
  setLogLevel('error');
  const { host, port } = parseEmulatorHostPort();
  testEnv = await initializeTestEnvironment({
    projectId: PROJECT_ID,
    firestore: {
      rules: fs.readFileSync(STAGING_RULES_PATH, 'utf8'),
      host,
      port,
    },
  });
});

beforeEach(async () => {
  await testEnv.clearFirestore();
});

after(async () => {
  if (testEnv) {
    await testEnv.cleanup();
  }
});

async function seedDocs(entries: Array<[string, Record<string, any>]>) {
  await testEnv.withSecurityRulesDisabled(async (ctx) => {
    const db = ctx.firestore();
    for (const [docPath, data] of entries) {
      await setDoc(doc(db, docPath), data);
    }
  });
}

test('Staging Rules: anónimo y cuenta Google no autorizada no pueden leer ni escribir datos operativos', async () => {
  await seedDocs([
    [
      'complejos/comp-1',
      { id: 'comp-1', name: 'Complejo Uno', ownerUid: 'uid-tester', clientStatus: 'paused' },
    ],
    [
      'bookings/bk-1',
      { id: 'bk-1', complexId: 'comp-1', courtName: 'Cancha 1' },
    ],
    [
      'staging_testers/uid-tester',
      { uid: 'uid-tester', email: 'tester@example.com', enabled: true, role: 'tester' },
    ],
  ]);

  const anonDb = testEnv.unauthenticatedContext().firestore();
  await assertFails(getDoc(doc(anonDb, 'complejos/comp-1')));
  await assertFails(getDoc(doc(anonDb, 'bookings/bk-1')));
  await assertFails(getDoc(doc(anonDb, 'staging_testers/uid-tester')));

  const outsiderDb = testEnv
    .authenticatedContext('uid-outsider', {
      email: 'outsider@example.com',
      email_verified: true,
    })
    .firestore();

  // Puede verificar su propio doc (que no existe -> null) pero no leer otros ni datos operativos
  await assertSucceeds(getDoc(doc(outsiderDb, 'staging_testers/uid-outsider')));
  await assertFails(getDoc(doc(outsiderDb, 'staging_testers/uid-tester')));
  await assertFails(getDocs(collection(outsiderDb, 'staging_testers')));
  await assertFails(getDoc(doc(outsiderDb, 'complejos/comp-1')));
  await assertFails(getDocs(collection(outsiderDb, 'bookings')));
  await assertFails(
    setDoc(doc(outsiderDb, 'staging_testers/uid-outsider'), {
      uid: 'uid-outsider',
      email: 'outsider@example.com',
      enabled: true,
      role: 'admin',
    })
  );
});

test('Staging Rules: tester autorizado opera su complejo sin bloqueo comercial aunque clientStatus sea paused', async () => {
  await seedDocs([
    [
      'staging_testers/uid-tester',
      { uid: 'uid-tester', email: 'tester@example.com', enabled: true, role: 'tester' },
    ],
    [
      'complejos/comp-1',
      { id: 'comp-1', name: 'Complejo Sandbox', ownerUid: 'uid-tester', clientStatus: 'paused' },
    ],
    [
      'complejos/comp-1/members/uid-tester',
      { uid: 'uid-tester', role: 'owner' },
    ],
  ]);

  const testerDb = testEnv
    .authenticatedContext('uid-tester', {
      email: 'tester@example.com',
      email_verified: true,
    })
    .firestore();

  await assertSucceeds(getDoc(doc(testerDb, 'complejos/comp-1')));
  await assertSucceeds(
    setDoc(doc(testerDb, 'bookings/bk-allowed'), {
      id: 'bk-allowed',
      complexId: 'comp-1',
      courtName: 'Cancha 1',
    })
  );

  // Pero no puede leer colecciones exclusivas ERP
  await assertFails(getDoc(doc(testerDb, 'admins/any-admin')));
  await assertFails(getDoc(doc(testerDb, 'crm_users/any-crm')));
});

test('Staging Rules: revocación (enabled: false) bloquea de inmediato lecturas y escrituras', async () => {
  await seedDocs([
    [
      'staging_testers/uid-admin',
      { uid: 'uid-admin', email: 'admin@example.com', enabled: true, role: 'admin' },
    ],
    [
      'staging_testers/uid-tester',
      { uid: 'uid-tester', email: 'tester@example.com', enabled: true, role: 'tester' },
    ],
    [
      'complejos/comp-1',
      { id: 'comp-1', name: 'Complejo Sandbox', ownerUid: 'uid-tester', clientStatus: 'active' },
    ],
  ]);

  const adminDb = testEnv
    .authenticatedContext('uid-admin', {
      email: 'admin@example.com',
      email_verified: true,
    })
    .firestore();

  const testerDb = testEnv
    .authenticatedContext('uid-tester', {
      email: 'tester@example.com',
      email_verified: true,
    })
    .firestore();

  await assertSucceeds(getDoc(doc(testerDb, 'complejos/comp-1')));

  // Admin revoca al tester
  await assertSucceeds(
    updateDoc(doc(adminDb, 'staging_testers/uid-tester'), {
      uid: 'uid-tester',
      email: 'tester@example.com',
      enabled: false,
      role: 'tester',
    })
  );

  // El tester revocado pierde inmediatamente el acceso
  await assertFails(getDoc(doc(testerDb, 'complejos/comp-1')));
  await assertFails(
    setDoc(doc(testerDb, 'bookings/bk-after-revoke'), {
      id: 'bk-after-revoke',
      complexId: 'comp-1',
    })
  );
});

test('Staging Rules: tester autorizado puede ejecutar onboarding autónomo atómico preservando sandbox previo', async () => {
  const { runTransaction, serverTimestamp, Timestamp } = await import('firebase/firestore');

  await seedDocs([
    [
      'staging_testers/uid-tester',
      { uid: 'uid-tester', email: 'tester@example.com', enabled: true, role: 'tester' },
    ],
    [
      'complejos/staging-sandbox-uid-tester',
      {
        id: 'staging-sandbox-uid-tester',
        name: 'Complejo Test · Tester',
        ownerUid: 'uid-tester',
        isActivated: true,
        clientStatus: 'active',
      },
    ],
    [
      'complejos/staging-sandbox-uid-tester/members/uid-tester',
      { uid: 'uid-tester', role: 'owner' },
    ],
    [
      'collaborators/uid-tester',
      {
        uid: 'uid-tester',
        email: 'tester@example.com',
        name: 'Tester',
        activeComplexId: 'staging-sandbox-uid-tester',
        complexIds: ['staging-sandbox-uid-tester'],
        memberships: [
          {
            complexId: 'staging-sandbox-uid-tester',
            complexName: 'Complejo Test · Tester',
            role: 'owner',
          },
        ],
      },
    ],
  ]);

  const testerDb = testEnv
    .authenticatedContext('uid-tester', {
      email: 'tester@example.com',
      email_verified: true,
    })
    .firestore();

  const trialEnd = Timestamp.fromMillis(Date.now() + 7 * 24 * 60 * 60 * 1000);

  await assertSucceeds(
    runTransaction(testerDb, async (tx) => {
      tx.set(doc(testerDb, 'complejos/comp-self-staging'), {
        id: 'comp-self-staging',
        name: 'Complejo Onboarding Staging',
        address: 'Av. Colón 900',
        timeZone: 'America/Argentina/Cordoba',
        ownerUid: 'uid-tester',
        ownerEmail: 'tester@example.com',
        ownerPhone: '+5493515551122',
        isActivated: true,
        clientStatus: 'trial',
        onboardingSource: 'self_service',
        trialStartedAt: serverTimestamp(),
        trialEndsAt: trialEnd,
      });
      tx.set(doc(testerDb, 'complejos/comp-self-staging/members/uid-tester'), {
        uid: 'uid-tester',
        role: 'owner',
        joinedAt: serverTimestamp(),
      });
      tx.update(doc(testerDb, 'collaborators/uid-tester'), {
        uid: 'uid-tester',
        email: 'tester@example.com',
        name: 'Tester',
        activeComplexId: 'comp-self-staging',
        complexIds: ['staging-sandbox-uid-tester', 'comp-self-staging'],
        memberships: [
          {
            complexId: 'staging-sandbox-uid-tester',
            complexName: 'Complejo Test · Tester',
            role: 'owner',
          },
          {
            complexId: 'comp-self-staging',
            complexName: 'Complejo Onboarding Staging',
            role: 'owner',
          },
        ],
        selfServiceOnboardingConsumed: true,
        selfServiceComplexId: 'comp-self-staging',
        updatedAt: serverTimestamp(),
      });
    })
  );

  // Outsider no autorizado no puede crear complejos ni onboarding
  const outsiderDb = testEnv
    .authenticatedContext('uid-outsider', {
      email: 'outsider@example.com',
      email_verified: true,
    })
    .firestore();

  await assertFails(
    setDoc(doc(outsiderDb, 'complejos/comp-outsider'), {
      id: 'comp-outsider',
      name: 'No autorizado',
      ownerUid: 'uid-outsider',
      isActivated: true,
      clientStatus: 'trial',
      onboardingSource: 'self_service',
      trialStartedAt: serverTimestamp(),
      trialEndsAt: trialEnd,
    })
  );
});

