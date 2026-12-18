import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { createRequire } from 'node:module';
import ts from 'typescript';
import * as firestoreSdk from 'firebase/firestore';
import {
  initializeTestEnvironment,
  assertFails,
  assertSucceeds,
  type RulesTestEnvironment,
} from '@firebase/rules-unit-testing';
import {
  collection,
  deleteDoc,
  deleteField,
  doc,
  getDoc,
  getDocs,
  query,
  runTransaction,
  serverTimestamp,
  setDoc,
  Timestamp,
  updateDoc,
  where,
  writeBatch,
  setLogLevel,
} from 'firebase/firestore';
import {
  createSelfServiceComplexOnboarding,
  type ComplexOnboardingInput,
  type SelfServiceOnboardingTxLike,
} from '../src/lib/complexOnboarding';
import {
  materializeHistoricalMemberInviteIfNeeded,
  resetHistoricalInviteMaterializationCache,
  type MemberInviteMaterializeAdapter,
} from '../src/lib/complexPrivateData';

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

function buildValidSelfServiceComplexData(
  complexId: string,
  ownerUid: string,
  _ownerEmail: string,
  overrides: Record<string, any> = {}
): Record<string, any> {
  const validEnd = Timestamp.fromMillis(Date.now() + 7 * 24 * 60 * 60 * 1000);
  return {
    id: complexId,
    name: 'Complejo Staging Test',
    address: 'Av. Colón 900',
    timeZone: 'America/Argentina/Cordoba',
    ownerUid,
    isActivated: true,
    activatedAt: null,
    clientStatus: 'trial',
    onboardingSource: 'self_service',
    trialStartedAt: serverTimestamp(),
    trialEndsAt: validEnd,
    ...overrides,
  };
}

function buildValidPrivateOwnerData(
  complexId: string,
  ownerUid: string,
  ownerEmail: string,
  overrides: Record<string, any> = {}
): Record<string, any> {
  return {
    complexId,
    ownerUid,
    ownerEmail,
    ownerName: 'Owner Staging',
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp(),
    ...overrides,
  };
}

function makeEmulatorAdapter(testerDb: ReturnType<ReturnType<RulesTestEnvironment['authenticatedContext']>['firestore']>) {
  return {
    createComplexDocRef: () => doc(collection(testerDb, 'complejos')),
    docRef: (...segments: string[]) => doc(testerDb, ...(segments as [string, ...string[]])),
    runTransaction: <T>(fn: (tx: SelfServiceOnboardingTxLike) => Promise<T>) =>
      runTransaction(testerDb, (tx) => fn(tx as unknown as SelfServiceOnboardingTxLike)),
    serverTimestamp: () => serverTimestamp(),
    timestampFromDate: (date: Date) => Timestamp.fromDate(date),
  };
}

test('1. Anónimo y cuenta no registrada en staging_testers no pueden leer ni escribir datos operativos', async () => {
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
  await assertFails(
    setDoc(
      doc(outsiderDb, 'complejos/comp-outsider'),
      buildValidSelfServiceComplexData('comp-outsider', 'uid-outsider', 'outsider@example.com')
    )
  );
});

test('2. Cuenta con email_verified: false es bloqueada incluso si figura habilitada en staging_testers', async () => {
  await seedDocs([
    [
      'staging_testers/uid-unverified',
      { uid: 'uid-unverified', email: 'unverified@example.com', enabled: true, role: 'tester' },
    ],
    [
      'complejos/comp-1',
      { id: 'comp-1', name: 'Complejo Uno', ownerUid: 'uid-unverified', clientStatus: 'active' },
    ],
  ]);

  const unverifiedDb = testEnv
    .authenticatedContext('uid-unverified', {
      email: 'unverified@example.com',
      email_verified: false,
    })
    .firestore();

  await assertFails(getDoc(doc(unverifiedDb, 'staging_testers/uid-unverified')));
  await assertFails(getDoc(doc(unverifiedDb, 'complejos/comp-1')));
  await assertFails(
    setDoc(doc(unverifiedDb, 'complejos/staging-sandbox-uid-unverified'), {
      id: 'staging-sandbox-uid-unverified',
      name: 'Sandbox Bloqueado',
      ownerUid: 'uid-unverified',
      isActivated: true,
    })
  );
});

test('3. Tester autorizado opera su complejo sin bloqueo comercial (paused) y sin acceso a colecciones ERP', async () => {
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

  for (const erpPath of [
    'admins/any-admin',
    'crm_users/any-crm',
    'activities/act-1',
    'business_payments/bp-1',
    'jogo_crm/lead-1',
    'funnel_analytics/fa-1',
    'payment_transactions/pt-1',
  ]) {
    await assertFails(getDoc(doc(testerDb, erpPath)));
  }
});

test('4. Revocación (enabled: false) y discrepancia de correo en staging_testers bloquean acceso de inmediato', async () => {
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
      'staging_testers/uid-mismatch',
      { uid: 'uid-mismatch', email: 'real@example.com', enabled: true, role: 'tester' },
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

  const mismatchDb = testEnv
    .authenticatedContext('uid-mismatch', {
      email: 'spoof@example.com',
      email_verified: true,
    })
    .firestore();

  await assertFails(getDoc(doc(mismatchDb, 'complejos/comp-1')));
  await assertSucceeds(getDoc(doc(testerDb, 'complejos/comp-1')));

  // Admin no puede deshabilitarse ni quitarse su propio rol admin
  await assertFails(
    updateDoc(doc(adminDb, 'staging_testers/uid-admin'), {
      uid: 'uid-admin',
      email: 'admin@example.com',
      enabled: false,
      role: 'admin',
    })
  );
  await assertFails(
    updateDoc(doc(adminDb, 'staging_testers/uid-admin'), {
      uid: 'uid-admin',
      email: 'admin@example.com',
      enabled: true,
      role: 'tester',
    })
  );

  // Admin revoca al tester
  await assertSucceeds(
    updateDoc(doc(adminDb, 'staging_testers/uid-tester'), {
      uid: 'uid-tester',
      email: 'tester@example.com',
      enabled: false,
      role: 'tester',
    })
  );

  await assertFails(getDoc(doc(testerDb, 'complejos/comp-1')));
  await assertFails(
    setDoc(doc(testerDb, 'bookings/bk-after-revoke'), {
      id: 'bk-after-revoke',
      complexId: 'comp-1',
    })
  );
});

test('5. Provisión normal de sandbox Staging sin onboardingSource self_service sigue funcionando intacta', async () => {
  const sandboxComplexId = 'staging-sandbox-uid-sandbox-only';
  await seedDocs([
    [
      'staging_testers/uid-sandbox-only',
      { uid: 'uid-sandbox-only', email: 'sandbox-only@example.com', enabled: true, role: 'tester' },
    ],
  ]);

  const testerDb = testEnv
    .authenticatedContext('uid-sandbox-only', {
      email: 'sandbox-only@example.com',
      email_verified: true,
    })
    .firestore();

  // Simula ensureStagingSandboxComplex: sin ownerEmail en complejos/{cid}, guardado en private/owner y clientStatus: 'active'
  await assertSucceeds(
    runTransaction(testerDb, async (tx) => {
      tx.set(doc(testerDb, `complejos/${sandboxComplexId}`), {
        id: sandboxComplexId,
        name: 'Complejo Test · Sandbox Only',
        company: 'Complejo Test · Sandbox Only',
        city: 'Entorno Staging',
        address: 'Complejo de pruebas — Jogo Test',
        timeZone: 'America/Argentina/Buenos_Aires',
        ownerUid: 'uid-sandbox-only',
        isActivated: true,
        isStagingSandbox: true,
        clientStatus: 'active',
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
      tx.set(
        doc(testerDb, `complejos/${sandboxComplexId}/private/owner`),
        buildValidPrivateOwnerData(sandboxComplexId, 'uid-sandbox-only', 'sandbox-only@example.com')
      );
      tx.set(doc(testerDb, `complejos/${sandboxComplexId}/members/uid-sandbox-only`), {
        uid: 'uid-sandbox-only',
        email: 'sandbox-only@example.com',
        displayName: 'Sandbox Only',
        photoURL: null,
        role: 'owner',
        joinedAt: serverTimestamp(),
      });
      tx.set(doc(testerDb, 'collaborators/uid-sandbox-only'), {
        uid: 'uid-sandbox-only',
        email: 'sandbox-only@example.com',
        firstName: 'Sandbox',
        lastName: 'Only',
        name: 'Sandbox Only',
        activeComplexId: sandboxComplexId,
        complexIds: [sandboxComplexId],
        memberships: [
          {
            complexId: sandboxComplexId,
            complexName: 'Complejo Test · Sandbox Only',
            role: 'owner',
          },
        ],
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    })
  );
});

test('6. Alta autónoma self_service válida en Staging (con normalización case-insensitive de correo y preservación de sandbox)', async () => {
  await seedDocs([
    [
      'staging_testers/uid-tester',
      { uid: 'uid-tester', email: 'Tester@Example.com', enabled: true, role: 'tester' },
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
      email: 'Tester@Example.com',
      email_verified: true,
    })
    .firestore();

  await assertSucceeds(
    runTransaction(testerDb, async (tx) => {
      tx.set(
        doc(testerDb, 'complejos/comp-self-staging'),
        buildValidSelfServiceComplexData('comp-self-staging', 'uid-tester', 'tester@example.com')
      );
      tx.set(
        doc(testerDb, 'complejos/comp-self-staging/private/owner'),
        buildValidPrivateOwnerData('comp-self-staging', 'uid-tester', 'tester@example.com')
      );
      tx.set(doc(testerDb, 'complejos/comp-self-staging/members/uid-tester'), {
        uid: 'uid-tester',
        role: 'owner',
        joinedAt: serverTimestamp(),
      });
      tx.update(doc(testerDb, 'collaborators/uid-tester'), {
        uid: 'uid-tester',
        email: 'tester@example.com',
        name: 'Tester',
        phone: '+5493515551122',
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
            complexName: 'Complejo Staging Test',
            role: 'owner',
          },
        ],
        selfServiceOnboardingConsumed: true,
        selfServiceComplexId: 'comp-self-staging',
        updatedAt: serverTimestamp(),
      });
    })
  );
});

test('7. Validaciones estrictas de campos en self_service rechazan payload incompleto, correo ajeno o PII en complejos/{cid}', async () => {
  await seedDocs([
    [
      'staging_testers/uid-fields',
      { uid: 'uid-fields', email: 'fields@example.com', enabled: true, role: 'tester' },
    ],
  ]);

  const testerDb = testEnv
    .authenticatedContext('uid-fields', {
      email: 'fields@example.com',
      email_verified: true,
    })
    .firestore();

  const invalidFieldMutations: Array<{
    label: string;
    complexPatch?: Record<string, any>;
    privatePatch?: Record<string, any>;
  }> = [
    { label: 'id != complexId', complexPatch: { id: 'otro-id' } },
    { label: 'ownerUid != auth.uid', complexPatch: { ownerUid: 'uid-otro' } },
    { label: 'ownerEmail distinto del token en private/owner', privatePatch: { ownerEmail: 'otro@example.com' } },
    { label: 'ownerEmail en complejos self_service prohibido', complexPatch: { ownerEmail: 'fields@example.com' } },
    { label: 'name < 2 chars', complexPatch: { name: 'A' } },
    { label: 'address < 3 chars', complexPatch: { address: 'AB' } },
    { label: 'timeZone vacío', complexPatch: { timeZone: '' } },
    { label: 'ownerPhone en complejos self_service prohibido', complexPatch: { ownerPhone: '+5493515551122' } },
    { label: 'activatedAt no nulo', complexPatch: { activatedAt: serverTimestamp() } },
    { label: 'isActivated false', complexPatch: { isActivated: false } },
  ];

  for (let i = 0; i < invalidFieldMutations.length; i += 1) {
    const { label, complexPatch, privatePatch } = invalidFieldMutations[i];
    const cid = `comp-invalid-field-${i}`;
    try {
      await assertFails(
        runTransaction(testerDb, async (tx) => {
          tx.set(
            doc(testerDb, `complejos/${cid}`),
            buildValidSelfServiceComplexData(cid, 'uid-fields', 'fields@example.com', complexPatch || {})
          );
          tx.set(
            doc(testerDb, `complejos/${cid}/private/owner`),
            buildValidPrivateOwnerData(cid, 'uid-fields', 'fields@example.com', privatePatch || {})
          );
          tx.set(doc(testerDb, `complejos/${cid}/members/uid-fields`), {
            uid: 'uid-fields',
            role: 'owner',
            joinedAt: serverTimestamp(),
          });
          tx.set(doc(testerDb, 'collaborators/uid-fields'), {
            uid: 'uid-fields',
            email: 'fields@example.com',
            phone: '+5493515551122',
            activeComplexId: cid,
            complexIds: [cid],
            memberships: [{ complexId: cid, complexName: 'Test', role: 'owner' }],
            selfServiceOnboardingConsumed: true,
            selfServiceComplexId: cid,
            updatedAt: serverTimestamp(),
          });
        })
      );
    } catch (err: any) {
      throw new Error(`Debió rechazar ${label}: ${err?.message || err}`);
    }
  }

  // También rechaza self_service sin teléfono personal en collaborators/{uid}
  await assertFails(
    runTransaction(testerDb, async (tx) => {
      tx.set(
        doc(testerDb, 'complejos/comp-missing-colab-phone'),
        buildValidSelfServiceComplexData('comp-missing-colab-phone', 'uid-fields', 'fields@example.com')
      );
      tx.set(
        doc(testerDb, 'complejos/comp-missing-colab-phone/private/owner'),
        buildValidPrivateOwnerData('comp-missing-colab-phone', 'uid-fields', 'fields@example.com')
      );
      tx.set(doc(testerDb, 'complejos/comp-missing-colab-phone/members/uid-fields'), {
        uid: 'uid-fields',
        role: 'owner',
        joinedAt: serverTimestamp(),
      });
      tx.set(doc(testerDb, 'collaborators/uid-fields'), {
        uid: 'uid-fields',
        email: 'fields@example.com',
        phone: '123456',
        activeComplexId: 'comp-missing-colab-phone',
        complexIds: ['comp-missing-colab-phone'],
        memberships: [{ complexId: 'comp-missing-colab-phone', complexName: 'Test', role: 'owner' }],
        selfServiceOnboardingConsumed: true,
        selfServiceComplexId: 'comp-missing-colab-phone',
        updatedAt: serverTimestamp(),
      });
    })
  );
});

test('8. Validación estricta del período de prueba de 7 días y clientStatus trial en self_service', async () => {
  await seedDocs([
    [
      'staging_testers/uid-trial',
      { uid: 'uid-trial', email: 'trial@example.com', enabled: true, role: 'tester' },
    ],
  ]);

  const testerDb = testEnv
    .authenticatedContext('uid-trial', {
      email: 'trial@example.com',
      email_verified: true,
    })
    .firestore();

  const shortEnd = Timestamp.fromMillis(Date.now() + 1 * 24 * 60 * 60 * 1000);
  const longEnd = Timestamp.fromMillis(Date.now() + 30 * 24 * 60 * 60 * 1000);
  const manipulatedStart = Timestamp.fromMillis(Date.now() + 10 * 24 * 60 * 60 * 1000);

  const badTrialCases: Array<[string, Record<string, any>]> = [
    ['trialEndsAt < 7 días', { trialEndsAt: shortEnd }],
    ['trialEndsAt > 7 días', { trialEndsAt: longEnd }],
    ['trialStartedAt != request.time', { trialStartedAt: manipulatedStart }],
    ['clientStatus != trial', { clientStatus: 'active' }],
  ];

  for (let i = 0; i < badTrialCases.length; i += 1) {
    const [label, patch] = badTrialCases[i];
    const cid = `comp-bad-trial-${i}`;
    try {
      await assertFails(
        runTransaction(testerDb, async (tx) => {
          tx.set(
            doc(testerDb, `complejos/${cid}`),
            buildValidSelfServiceComplexData(cid, 'uid-trial', 'trial@example.com', patch)
          );
          tx.set(
            doc(testerDb, `complejos/${cid}/private/owner`),
            buildValidPrivateOwnerData(cid, 'uid-trial', 'trial@example.com')
          );
          tx.set(doc(testerDb, `complejos/${cid}/members/uid-trial`), {
            uid: 'uid-trial',
            role: 'owner',
            joinedAt: serverTimestamp(),
          });
          tx.set(doc(testerDb, 'collaborators/uid-trial'), {
            uid: 'uid-trial',
            email: 'trial@example.com',
            phone: '+5493515551122',
            activeComplexId: cid,
            complexIds: [cid],
            memberships: [{ complexId: cid, complexName: 'Bad Trial', role: 'owner' }],
            selfServiceOnboardingConsumed: true,
            selfServiceComplexId: cid,
            updatedAt: serverTimestamp(),
          });
        })
      );
    } catch (err: any) {
      throw new Error(`Debió rechazar ${label}: ${err?.message || err}`);
    }
  }
});

test('9. Integridad atómica de self_service: exige complejo, member owner y collaborator consistentes en la misma transacción', async () => {
  const sandboxId = 'staging-sandbox-uid-atomic';
  await seedDocs([
    [
      'staging_testers/uid-atomic',
      { uid: 'uid-atomic', email: 'atomic@example.com', enabled: true, role: 'tester' },
    ],
    [
      `complejos/${sandboxId}`,
      {
        id: sandboxId,
        name: 'Sandbox Atomic',
        ownerUid: 'uid-atomic',
        isActivated: true,
        clientStatus: 'active',
      },
    ],
    [
      'collaborators/uid-atomic',
      {
        uid: 'uid-atomic',
        email: 'atomic@example.com',
        activeComplexId: sandboxId,
        complexIds: [sandboxId],
        memberships: [{ complexId: sandboxId, complexName: 'Sandbox Atomic', role: 'owner' }],
      },
    ],
  ]);

  const testerDb = testEnv
    .authenticatedContext('uid-atomic', {
      email: 'atomic@example.com',
      email_verified: true,
    })
    .firestore();

  // Sin members/{uid}
  await assertFails(
    runTransaction(testerDb, async (tx) => {
      tx.set(
        doc(testerDb, 'complejos/comp-no-mem'),
        buildValidSelfServiceComplexData('comp-no-mem', 'uid-atomic', 'atomic@example.com')
      );
      tx.update(doc(testerDb, 'collaborators/uid-atomic'), {
        uid: 'uid-atomic',
        phone: '+5493515551122',
        activeComplexId: 'comp-no-mem',
        complexIds: [sandboxId, 'comp-no-mem'],
        memberships: [
          { complexId: sandboxId, complexName: 'Sandbox Atomic', role: 'owner' },
          { complexId: 'comp-no-mem', complexName: 'Sin Member', role: 'owner' },
        ],
        selfServiceOnboardingConsumed: true,
        selfServiceComplexId: 'comp-no-mem',
        updatedAt: serverTimestamp(),
      });
    })
  );

  // Sin actualizar collaborators/{uid}
  await assertFails(
    runTransaction(testerDb, async (tx) => {
      tx.set(
        doc(testerDb, 'complejos/comp-no-colab'),
        buildValidSelfServiceComplexData('comp-no-colab', 'uid-atomic', 'atomic@example.com')
      );
      tx.set(doc(testerDb, 'complejos/comp-no-colab/members/uid-atomic'), {
        uid: 'uid-atomic',
        role: 'owner',
        joinedAt: serverTimestamp(),
      });
    })
  );

  // Tocar flags selfService* en collaborators sin crear complejo self_service
  await assertFails(
    updateDoc(doc(testerDb, 'collaborators/uid-atomic'), {
      selfServiceOnboardingConsumed: true,
      selfServiceComplexId: sandboxId,
      selfServiceOperationId: 'op-ghost',
    })
  );
});

test('10. Integridad de memberships y complexIds en isStagingOwnerSandboxCollaboratorUpdate (rechaza newMem == oldMem en self_service y preserva sandbox)', async () => {
  const sandboxId = 'staging-sandbox-uid-mem';
  await seedDocs([
    [
      'staging_testers/uid-mem',
      { uid: 'uid-mem', email: 'mem@example.com', enabled: true, role: 'tester' },
    ],
    [
      `complejos/${sandboxId}`,
      {
        id: sandboxId,
        name: 'Sandbox Mem',
        ownerUid: 'uid-mem',
        isActivated: true,
        clientStatus: 'active',
      },
    ],
    [
      `complejos/${sandboxId}/members/uid-mem`,
      { uid: 'uid-mem', role: 'owner' },
    ],
    [
      'collaborators/uid-mem',
      {
        uid: 'uid-mem',
        email: 'mem@example.com',
        name: 'Tester Mem',
        activeComplexId: '',
        complexIds: [sandboxId],
        memberships: [{ complexId: sandboxId, complexName: 'Sandbox Mem', role: 'owner' }],
      },
    ],
  ]);

  const testerDb = testEnv
    .authenticatedContext('uid-mem', {
      email: 'mem@example.com',
      email_verified: true,
    })
    .firestore();

  // Cuando touchesSelfService == false, update de sandbox con newMem == oldMem (restaurando activeComplexId) SIGUE permitido
  await assertSucceeds(
    updateDoc(doc(testerDb, 'collaborators/uid-mem'), {
      uid: 'uid-mem',
      activeComplexId: sandboxId,
      complexIds: [sandboxId],
      memberships: [{ complexId: sandboxId, complexName: 'Sandbox Mem', role: 'owner' }],
      updatedAt: serverTimestamp(),
    })
  );

  // Cuando touchesSelfService == true, rechaza newMem == oldMem (omitir nueva membresía en memberships)
  await assertFails(
    runTransaction(testerDb, async (tx) => {
      tx.set(
        doc(testerDb, 'complejos/comp-self-stale-mem'),
        buildValidSelfServiceComplexData('comp-self-stale-mem', 'uid-mem', 'mem@example.com')
      );
      tx.set(doc(testerDb, 'complejos/comp-self-stale-mem/members/uid-mem'), {
        uid: 'uid-mem',
        role: 'owner',
        joinedAt: serverTimestamp(),
      });
      tx.update(doc(testerDb, 'collaborators/uid-mem'), {
        uid: 'uid-mem',
        phone: '+5493515551122',
        activeComplexId: 'comp-self-stale-mem',
        complexIds: [sandboxId, 'comp-self-stale-mem'],
        memberships: [{ complexId: sandboxId, complexName: 'Sandbox Mem', role: 'owner' }],
        selfServiceOnboardingConsumed: true,
        selfServiceComplexId: 'comp-self-stale-mem',
        updatedAt: serverTimestamp(),
      });
    })
  );

  // Rechaza rol != 'owner' en nueva entrada de memberships
  await assertFails(
    runTransaction(testerDb, async (tx) => {
      tx.set(
        doc(testerDb, 'complejos/comp-self-bad-role'),
        buildValidSelfServiceComplexData('comp-self-bad-role', 'uid-mem', 'mem@example.com')
      );
      tx.set(doc(testerDb, 'complejos/comp-self-bad-role/members/uid-mem'), {
        uid: 'uid-mem',
        role: 'owner',
        joinedAt: serverTimestamp(),
      });
      tx.update(doc(testerDb, 'collaborators/uid-mem'), {
        uid: 'uid-mem',
        phone: '+5493515551122',
        activeComplexId: 'comp-self-bad-role',
        complexIds: [sandboxId, 'comp-self-bad-role'],
        memberships: [
          { complexId: sandboxId, complexName: 'Sandbox Mem', role: 'owner' },
          { complexId: 'comp-self-bad-role', complexName: 'Bad Role', role: 'staff' },
        ],
        selfServiceOnboardingConsumed: true,
        selfServiceComplexId: 'comp-self-bad-role',
        updatedAt: serverTimestamp(),
      });
    })
  );

  // Rechaza eliminar sandbox previo de complexIds o memberships durante self_service
  await assertFails(
    runTransaction(testerDb, async (tx) => {
      tx.set(
        doc(testerDb, 'complejos/comp-self-drop-sandbox'),
        buildValidSelfServiceComplexData('comp-self-drop-sandbox', 'uid-mem', 'mem@example.com')
      );
      tx.set(doc(testerDb, 'complejos/comp-self-drop-sandbox/members/uid-mem'), {
        uid: 'uid-mem',
        role: 'owner',
        joinedAt: serverTimestamp(),
      });
      tx.update(doc(testerDb, 'collaborators/uid-mem'), {
        uid: 'uid-mem',
        phone: '+5493515551122',
        activeComplexId: 'comp-self-drop-sandbox',
        complexIds: ['comp-self-drop-sandbox'],
        memberships: [
          { complexId: sandboxId, complexName: 'Sandbox Mem', role: 'owner' },
          { complexId: 'comp-self-drop-sandbox', complexName: 'Drop Sandbox', role: 'owner' },
        ],
        selfServiceOnboardingConsumed: true,
        selfServiceComplexId: 'comp-self-drop-sandbox',
        updatedAt: serverTimestamp(),
      });
    })
  );
});

test('11. Protección de selfServiceOnboardingConsumed frente a eliminación y recreación de collaborators/{userId}', async () => {
  await seedDocs([
    [
      'staging_testers/uid-admin',
      { uid: 'uid-admin', email: 'admin@example.com', enabled: true, role: 'admin' },
    ],
    [
      'staging_testers/uid-del',
      { uid: 'uid-del', email: 'del@example.com', enabled: true, role: 'tester' },
    ],
    [
      'complejos/comp-first-del',
      buildValidSelfServiceComplexData('comp-first-del', 'uid-del', 'del@example.com', {
        trialStartedAt: Timestamp.now(),
      }),
    ],
    [
      'complejos/comp-first-del/members/uid-del',
      { uid: 'uid-del', role: 'owner' },
    ],
    [
      'collaborators/uid-del',
      {
        uid: 'uid-del',
        email: 'del@example.com',
        name: 'Tester Del',
        activeComplexId: 'comp-first-del',
        complexIds: ['comp-first-del'],
        memberships: [{ complexId: 'comp-first-del', complexName: 'First', role: 'owner' }],
        selfServiceOnboardingConsumed: true,
        selfServiceComplexId: 'comp-first-del',
        selfServiceOperationId: 'op-first-del',
      },
    ],
  ]);

  const testerDb = testEnv
    .authenticatedContext('uid-del', {
      email: 'del@example.com',
      email_verified: true,
    })
    .firestore();

  const adminDb = testEnv
    .authenticatedContext('uid-admin', {
      email: 'admin@example.com',
      email_verified: true,
    })
    .firestore();

  // Tester NO puede eliminar su propio collaborators/{uid} para borrar selfServiceOnboardingConsumed
  await assertFails(deleteDoc(doc(testerDb, 'collaborators/uid-del')));

  // Limpieza segura estilo cleanupRevokedMemberships preserva selfServiceOnboardingConsumed intacto
  await assertSucceeds(
    setDoc(
      doc(testerDb, 'collaborators/uid-del'),
      {
        memberships: [],
        complexIds: [],
        activeComplexId: '',
        updatedAt: serverTimestamp(),
      },
      { merge: true }
    )
  );
  const colabAfterCleanup = (await getDoc(doc(testerDb, 'collaborators/uid-del'))).data();
  assert.equal(colabAfterCleanup?.selfServiceOnboardingConsumed, true);
  assert.equal(colabAfterCleanup?.selfServiceComplexId, 'comp-first-del');

  // Tras la limpieza de membresías, un segundo onboarding sigue bloqueado
  await assertFails(
    runTransaction(testerDb, async (tx) => {
      tx.set(
        doc(testerDb, 'complejos/comp-second-after-clean'),
        buildValidSelfServiceComplexData('comp-second-after-clean', 'uid-del', 'del@example.com')
      );
      tx.set(doc(testerDb, 'complejos/comp-second-after-clean/members/uid-del'), {
        uid: 'uid-del',
        role: 'owner',
        joinedAt: serverTimestamp(),
      });
      tx.update(doc(testerDb, 'collaborators/uid-del'), {
        uid: 'uid-del',
        phone: '+5493515551122',
        activeComplexId: 'comp-second-after-clean',
        complexIds: ['comp-second-after-clean'],
        memberships: [{ complexId: 'comp-second-after-clean', complexName: 'Second', role: 'owner' }],
        selfServiceOnboardingConsumed: true,
        selfServiceComplexId: 'comp-second-after-clean',
        updatedAt: serverTimestamp(),
      });
    })
  );

  // Admin de Staging sí puede eliminar collaborators/{uid} cuando realiza soporte administrativo
  await assertSucceeds(deleteDoc(doc(adminDb, 'collaborators/uid-del')));
});

test('12. Unicidad de onboarding (1 por cuenta) e inmutabilidad de campos selfService* post-creación', async () => {
  await seedDocs([
    [
      'staging_testers/uid-uniq',
      { uid: 'uid-uniq', email: 'uniq@example.com', enabled: true, role: 'tester' },
    ],
  ]);

  const testerDb = testEnv
    .authenticatedContext('uid-uniq', {
      email: 'uniq@example.com',
      email_verified: true,
    })
    .firestore();

  await assertSucceeds(
    runTransaction(testerDb, async (tx) => {
      tx.set(
        doc(testerDb, 'complejos/comp-uniq-1'),
        buildValidSelfServiceComplexData('comp-uniq-1', 'uid-uniq', 'uniq@example.com')
      );
      tx.set(
        doc(testerDb, 'complejos/comp-uniq-1/private/owner'),
        buildValidPrivateOwnerData('comp-uniq-1', 'uid-uniq', 'uniq@example.com')
      );
      tx.set(doc(testerDb, 'complejos/comp-uniq-1/members/uid-uniq'), {
        uid: 'uid-uniq',
        role: 'owner',
        joinedAt: serverTimestamp(),
      });
      tx.set(doc(testerDb, 'collaborators/uid-uniq'), {
        uid: 'uid-uniq',
        email: 'uniq@example.com',
        phone: '+5493515551122',
        activeComplexId: 'comp-uniq-1',
        complexIds: ['comp-uniq-1'],
        memberships: [{ complexId: 'comp-uniq-1', complexName: 'Uniq 1', role: 'owner' }],
        selfServiceOnboardingConsumed: true,
        selfServiceComplexId: 'comp-uniq-1',
        selfServiceOperationId: 'op-uniq-1',
        updatedAt: serverTimestamp(),
      });
    })
  );

  // Segundo intento directo falla
  await assertFails(
    runTransaction(testerDb, async (tx) => {
      tx.set(
        doc(testerDb, 'complejos/comp-uniq-2'),
        buildValidSelfServiceComplexData('comp-uniq-2', 'uid-uniq', 'uniq@example.com')
      );
      tx.set(
        doc(testerDb, 'complejos/comp-uniq-2/private/owner'),
        buildValidPrivateOwnerData('comp-uniq-2', 'uid-uniq', 'uniq@example.com')
      );
      tx.set(doc(testerDb, 'complejos/comp-uniq-2/members/uid-uniq'), {
        uid: 'uid-uniq',
        role: 'owner',
        joinedAt: serverTimestamp(),
      });
      tx.update(doc(testerDb, 'collaborators/uid-uniq'), {
        uid: 'uid-uniq',
        activeComplexId: 'comp-uniq-2',
        complexIds: ['comp-uniq-1', 'comp-uniq-2'],
        memberships: [
          { complexId: 'comp-uniq-1', complexName: 'Uniq 1', role: 'owner' },
          { complexId: 'comp-uniq-2', complexName: 'Uniq 2', role: 'owner' },
        ],
        selfServiceOnboardingConsumed: true,
        selfServiceComplexId: 'comp-uniq-2',
        updatedAt: serverTimestamp(),
      });
    })
  );

  // Manipulación directa de los tres flags protegidos
  await assertFails(
    updateDoc(doc(testerDb, 'collaborators/uid-uniq'), {
      selfServiceOnboardingConsumed: false,
    })
  );
  await assertFails(
    updateDoc(doc(testerDb, 'collaborators/uid-uniq'), {
      selfServiceComplexId: 'comp-hijacked',
    })
  );
  await assertFails(
    updateDoc(doc(testerDb, 'collaborators/uid-uniq'), {
      selfServiceOperationId: 'op-hijacked',
    })
  );
});

test('13. Flujo real de createSelfServiceComplexOnboarding e idempotencia (servicio vs reglas)', async () => {
  const sandboxComplexId = 'staging-sandbox-uid-sandbox-tester';
  await seedDocs([
    [
      'staging_testers/uid-sandbox-tester',
      { uid: 'uid-sandbox-tester', email: 'sandbox@example.com', enabled: true, role: 'tester' },
    ],
    [
      `complejos/${sandboxComplexId}`,
      {
        id: sandboxComplexId,
        name: 'Complejo Test · Sandbox',
        ownerUid: 'uid-sandbox-tester',
        isActivated: true,
        clientStatus: 'active',
      },
    ],
    [
      `complejos/${sandboxComplexId}/members/uid-sandbox-tester`,
      { uid: 'uid-sandbox-tester', role: 'owner' },
    ],
    [
      'collaborators/uid-sandbox-tester',
      {
        uid: 'uid-sandbox-tester',
        email: 'sandbox@example.com',
        name: 'Sandbox',
        activeComplexId: sandboxComplexId,
        complexIds: [sandboxComplexId],
        memberships: [
          { complexId: sandboxComplexId, complexName: 'Complejo Test · Sandbox', role: 'owner' },
        ],
      },
    ],
  ]);

  const testerDb = testEnv
    .authenticatedContext('uid-sandbox-tester', {
      email: 'sandbox@example.com',
      email_verified: true,
    })
    .firestore();

  const emulatorAdapter = makeEmulatorAdapter(testerDb);
  const userObj = {
    uid: 'uid-sandbox-tester',
    email: 'sandbox@example.com',
    emailVerified: true,
    displayName: 'Sandbox',
    photoURL: null,
  };

  const onboardingInput: ComplexOnboardingInput = {
    name: 'Complejo Autónomo Staging',
    country: 'Argentina',
    countryCode: 'AR',
    province: 'Córdoba',
    locality: 'Córdoba',
    address: 'Av. Colón 900',
    coordinates: null,
    locationSource: 'manual',
    timeZone: 'America/Argentina/Cordoba',
    ownerName: 'Sandbox',
    ownerEmail: 'sandbox@example.com',
    ownerPhone: '+5493515551122',
  };

  const firstResult = await assertSucceeds(
    createSelfServiceComplexOnboarding(userObj, onboardingInput, 'staging', 'email_password', {
      operationId: 'op-stg-idem-001',
      resolveServerNowMs: async () => Date.now(),
      firestore: emulatorAdapter,
    })
  );
  assert.ok(firstResult.complexId);
  assert.notEqual(firstResult.alreadyCompleted, true);

  const colabAfter = (await getDoc(doc(testerDb, 'collaborators/uid-sandbox-tester'))).data();
  const selfCompAfter = (await getDoc(doc(testerDb, `complejos/${firstResult.complexId}`))).data();
  assert.deepEqual(colabAfter?.complexIds, [sandboxComplexId, firstResult.complexId]);
  assert.equal(colabAfter?.activeComplexId, firstResult.complexId);
  assert.equal(colabAfter?.phone, '+5493515551122');
  assert.equal(colabAfter?.selfServiceOnboardingConsumed, true);
  assert.equal(colabAfter?.selfServiceComplexId, firstResult.complexId);
  assert.equal(colabAfter?.selfServiceOperationId, 'op-stg-idem-001');
  assert.equal(selfCompAfter?.selfServiceOperationId, 'op-stg-idem-001');
  assert.equal('ownerPhone' in (selfCompAfter || {}), false);
  assert.equal('phone' in (selfCompAfter || {}), false);

  // Reintento en servicio con mismo operationId recupera el complejo existente sin duplicar
  const retrySameOp = await assertSucceeds(
    createSelfServiceComplexOnboarding(userObj, onboardingInput, 'staging', 'email_password', {
      operationId: 'op-stg-idem-001',
      resolveServerNowMs: async () => Date.now(),
      firestore: emulatorAdapter,
    })
  );
  assert.equal(retrySameOp.complexId, firstResult.complexId);
  assert.equal(retrySameOp.alreadyCompleted, true);

  // Intento directo en Firestore repitiendo el mismo operationId sobre otro complejo es rechazado
  await assertFails(
    runTransaction(testerDb, async (tx) => {
      tx.set(
        doc(testerDb, 'complejos/comp-stg-dup-same-op'),
        buildValidSelfServiceComplexData('comp-stg-dup-same-op', 'uid-sandbox-tester', 'sandbox@example.com', {
          selfServiceOperationId: 'op-stg-idem-001',
        })
      );
      tx.set(doc(testerDb, 'complejos/comp-stg-dup-same-op/members/uid-sandbox-tester'), {
        uid: 'uid-sandbox-tester',
        role: 'owner',
        joinedAt: serverTimestamp(),
      });
      tx.update(doc(testerDb, 'collaborators/uid-sandbox-tester'), {
        uid: 'uid-sandbox-tester',
        activeComplexId: 'comp-stg-dup-same-op',
        complexIds: [sandboxComplexId, firstResult.complexId, 'comp-stg-dup-same-op'],
        memberships: [
          { complexId: sandboxComplexId, complexName: 'Complejo Test · Sandbox', role: 'owner' },
          { complexId: firstResult.complexId, complexName: 'Complejo Autónomo Staging', role: 'owner' },
          { complexId: 'comp-stg-dup-same-op', complexName: 'Duplicado', role: 'owner' },
        ],
        selfServiceOnboardingConsumed: true,
        selfServiceComplexId: 'comp-stg-dup-same-op',
        selfServiceOperationId: 'op-stg-idem-001',
        updatedAt: serverTimestamp(),
      });
    })
  );

  // Segundo onboarding con operationId diferente falla en servicio y no crea documentos extra
  await assert.rejects(
    () =>
      createSelfServiceComplexOnboarding(
        userObj,
        { ...onboardingInput, name: 'Segundo Complejo Bloqueado' },
        'staging',
        'email_password',
        {
          operationId: 'op-stg-diff-002',
          resolveServerNowMs: async () => Date.now(),
          firestore: emulatorAdapter,
        }
      ),
    /ya tiene un complejo asociado/i
  );

  const complexesAfter = await assertSucceeds(
    getDocs(query(collection(testerDb, 'complejos'), where('ownerUid', '==', 'uid-sandbox-tester')))
  );
  assert.equal(complexesAfter.docs.length, 2);

  // Operación normal del sandbox y cambio de activeComplexId siguen permitidos
  await assertSucceeds(
    updateDoc(doc(testerDb, 'collaborators/uid-sandbox-tester'), {
      activeComplexId: sandboxComplexId,
    })
  );
  await assertSucceeds(
    setDoc(doc(testerDb, 'bookings/bk-sandbox-post-onboarding'), {
      id: 'bk-sandbox-post-onboarding',
      complexId: sandboxComplexId,
      courtName: 'Cancha 1 (F5)',
    })
  );
});

test('14. Aislamiento entre complejos, prevención de auto-escalado de rol y flujo de saasInvitations en Staging', async () => {
  await seedDocs([
    [
      'staging_testers/uid-owner-a',
      { uid: 'uid-owner-a', email: 'owner-a@example.com', enabled: true, role: 'tester' },
    ],
    [
      'staging_testers/uid-staff-b',
      { uid: 'uid-staff-b', email: 'staff-b@example.com', enabled: true, role: 'tester' },
    ],
    [
      'complejos/comp-a',
      { id: 'comp-a', name: 'Complejo A', ownerUid: 'uid-owner-a', isActivated: true, clientStatus: 'active' },
    ],
    [
      'complejos/comp-b',
      { id: 'comp-b', name: 'Complejo B', ownerUid: 'uid-other', isActivated: true, clientStatus: 'active' },
    ],
    [
      'complejos/comp-b/members/uid-staff-b',
      { uid: 'uid-staff-b', role: 'staff' },
    ],
    [
      'bookings/bk-a-1',
      { id: 'bk-a-1', complexId: 'comp-a', courtName: 'Cancha A1' },
    ],
    [
      'collaborators/uid-staff-b',
      {
        uid: 'uid-staff-b',
        email: 'staff-b@example.com',
        activeComplexId: 'comp-b',
        complexIds: ['comp-b'],
        memberships: [{ complexId: 'comp-b', complexName: 'Complejo B', role: 'staff' }],
      },
    ],
  ]);

  const ownerADb = testEnv
    .authenticatedContext('uid-owner-a', { email: 'owner-a@example.com', email_verified: true })
    .firestore();
  const staffBDb = testEnv
    .authenticatedContext('uid-staff-b', { email: 'staff-b@example.com', email_verified: true })
    .firestore();

  // Staff B no puede leer ni escribir bookings de Complejo A, ni escalar su rol en collaborators
  await assertFails(getDoc(doc(staffBDb, 'bookings/bk-a-1')));
  await assertFails(
    setDoc(doc(staffBDb, 'bookings/bk-spoof'), { id: 'bk-spoof', complexId: 'comp-a' })
  );
  await assertFails(
    updateDoc(doc(staffBDb, 'collaborators/uid-staff-b'), {
      memberships: [{ complexId: 'comp-b', complexName: 'Complejo B', role: 'owner' }],
    })
  );

  // Staff B no puede crear saasInvitations para comp-a; Owner A sí puede
  await assertFails(
    setDoc(doc(staffBDb, 'saasInvitations/inv-spoof'), {
      token: 'inv-spoof',
      complexId: 'comp-a',
      status: 'pending',
      role: 'admin',
    })
  );
  await assertSucceeds(
    setDoc(doc(ownerADb, 'saasInvitations/inv-valid-a'), {
      token: 'inv-valid-a',
      complexId: 'comp-a',
      status: 'pending',
      role: 'manager',
    })
  );

  // Staff B reclama legítimamente la invitación para comp-a en transacción atómica
  await assertSucceeds(
    runTransaction(staffBDb, async (tx) => {
      tx.update(doc(staffBDb, 'saasInvitations/inv-valid-a'), {
        status: 'claimed',
        claimedByUid: 'uid-staff-b',
        claimedByEmail: 'staff-b@example.com',
        claimedAt: serverTimestamp(),
      });
      tx.update(doc(staffBDb, 'collaborators/uid-staff-b'), {
        activeComplexId: 'comp-a',
        complexIds: ['comp-b', 'comp-a'],
        memberships: [
          { complexId: 'comp-b', complexName: 'Complejo B', role: 'staff' },
          { complexId: 'comp-a', role: 'manager' },
        ],
        claimedInvitationToken: 'inv-valid-a',
        updatedAt: serverTimestamp(),
      });
    })
  );
});

test('15. Verificación de aislamiento de archivo de reglas, proyecto emulador y nomenclatura isVerifiedEmailUser', () => {
  assert.equal(path.basename(STAGING_RULES_PATH), 'firestore.staging.rules');
  assert.equal(PROJECT_ID, 'demo-jogo-staging-rules');

  const rulesContent = fs.readFileSync(STAGING_RULES_PATH, 'utf8');
  assert.equal(rulesContent.includes('function isVerifiedEmailUser()'), true);
  assert.equal(rulesContent.includes('isVerifiedGoogleUser'), false);
  assert.equal(rulesContent.includes('function isValidSelfServiceComplexCreate(complexId)'), true);
  assert.equal(rulesContent.includes('match /staging_testers/{testerUid}'), true);
  assert.equal(rulesContent.includes('SUPER_ADMIN_EMAILS'), false);
  assert.equal(rulesContent.includes('@gmail.com'), false);
});

function loadClientInvitationsForStagingEmulatorDb(emulatorDb: any) {
  const invitationsPath = path.join(ROOT_DIR, 'src', 'lib', 'invitations.ts');
  const tsSource = fs
    .readFileSync(invitationsPath, 'utf8')
    .replace(/\(import\.meta as any\)/g, '({ env: {} })')
    .replace(/import\.meta/g, '({ env: {} })');

  const transpiled = ts.transpileModule(tsSource, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      esModuleInterop: true,
      allowSyntheticDefaultImports: true,
    },
    fileName: invitationsPath,
  });

  const mod = { exports: {} as any };
  const nodeRequire = createRequire(invitationsPath);
  const customRequire = (specifier: string) => {
    if (specifier === 'firebase/firestore') return firestoreSdk;
    if (specifier === './firebase' || specifier.endsWith('/firebase')) {
      return {
        db: emulatorDb,
        auth: { currentUser: null },
        FIREBASE_ENVIRONMENT: 'staging',
      };
    }
    if (specifier === './complexPrivateData' || specifier.endsWith('/complexPrivateData')) {
      const privPath = path.join(ROOT_DIR, 'src', 'lib', 'complexPrivateData.ts');
      const privSource = fs
        .readFileSync(privPath, 'utf8')
        .replace(/\(import\.meta as any\)/g, '({ env: {} })')
        .replace(/import\.meta/g, '({ env: {} })');
      const privTranspiled = ts.transpileModule(privSource, {
        compilerOptions: {
          module: ts.ModuleKind.CommonJS,
          target: ts.ScriptTarget.ES2022,
          esModuleInterop: true,
          allowSyntheticDefaultImports: true,
        },
        fileName: privPath,
      });
      const privMod = { exports: {} as any };
      new vm.Script(
        `(function (exports, require, module, __filename, __dirname) {\n${privTranspiled.outputText}\n})`,
        { filename: privPath }
      ).runInThisContext()(
        privMod.exports,
        customRequire,
        privMod,
        privPath,
        path.dirname(privPath)
      );
      return privMod.exports;
    }
    return nodeRequire(specifier);
  };

  new vm.Script(
    `(function (exports, require, module, __filename, __dirname) {\n${transpiled.outputText}\n})`,
    { filename: invitationsPath }
  ).runInThisContext()(
    mod.exports,
    customRequire,
    mod,
    invitationsPath,
    path.dirname(invitationsPath)
  );
  return mod.exports as {
    validateSaasInvitation: (
      token: string
    ) => Promise<{
      valid: boolean;
      reason?: string;
      complexId?: string;
      complexName?: string;
      errorMessage?: string;
      isMemberInvite?: boolean;
    }>;
    claimSaasInvitation: (
      token: string,
      user: any,
      options?: Record<string, any>
    ) => Promise<{ success: boolean; complexId: string; complexName: string; role?: string }>;
  };
}

test('16. Onboarding atómico de empleados en Staging: member-invite con staging_testers, datos personales y protección de rol/email', async () => {
  await seedDocs([
    [
      'staging_testers/uid-emp-stg-new',
      { uid: 'uid-emp-stg-new', email: 'emp.stg@example.com', enabled: true, role: 'tester' },
    ],
    [
      'staging_testers/uid-emp-stg-existing',
      { uid: 'uid-emp-stg-existing', email: 'existing.stg@example.com', enabled: true, role: 'tester' },
    ],
    [
      'complejos/comp-stg-team',
      {
        id: 'comp-stg-team',
        name: 'Complejo Staging Equipo',
        ownerUid: 'uid-owner-stg',
        clientStatus: 'paused',
      },
    ],
    [
      'complejos/comp-stg-team/member_invite_tokens/tok_stg_team_1',
      {
        complexId: 'comp-stg-team',
        token: 'tok_stg_team_1',
        enabled: true,
        complexName: 'Complejo Staging Equipo',
      },
    ],
    [
      'collaborators/uid-emp-stg-existing',
      {
        uid: 'uid-emp-stg-existing',
        email: 'Existing.Stg@Example.com',
        name: 'Sandbox Tester',
        activeComplexId: 'staging-sandbox-uid-emp-stg-existing',
        complexIds: ['staging-sandbox-uid-emp-stg-existing'],
        memberships: [
          {
            complexId: 'staging-sandbox-uid-emp-stg-existing',
            complexName: 'Sandbox',
            role: 'owner',
          },
        ],
      },
    ],
  ]);

  // Cuenta no habilitada en staging_testers es bloqueada al reclamar invitación
  const outsiderDb = testEnv
    .authenticatedContext('uid-outsider-emp', {
      email: 'outsider.emp@example.com',
      email_verified: true,
    })
    .firestore();
  const outsiderInv = loadClientInvitationsForStagingEmulatorDb(outsiderDb);
  await assertFails(
    outsiderInv.claimSaasInvitation(
      'member-comp-stg-team-tok_stg_team_1',
      {
        uid: 'uid-outsider-emp',
        email: 'outsider.emp@example.com',
        emailVerified: true,
        displayName: 'Outsider',
      },
      {
        environment: 'staging',
        requireVerifiedEmail: true,
        profile: {
          firstName: 'Out',
          lastName: 'Sider',
          email: 'outsider.emp@example.com',
          phone: '+5491111111111',
        },
      }
    )
  );

  // Tester nuevo autorizado reclama atómicamente members/{uid} + collaborators/{uid}
  const newTesterDb = testEnv
    .authenticatedContext('uid-emp-stg-new', {
      email: 'emp.stg@example.com',
      email_verified: true,
    })
    .firestore();
  const newTesterInv = loadClientInvitationsForStagingEmulatorDb(newTesterDb);
  const resNew = await assertSucceeds(
    newTesterInv.claimSaasInvitation(
      'member-comp-stg-team-tok_stg_team_1',
      {
        uid: 'uid-emp-stg-new',
        email: 'emp.stg@example.com',
        emailVerified: true,
        displayName: 'Julián Méndez',
      },
      {
        environment: 'staging',
        requireVerifiedEmail: true,
        profile: {
          firstName: 'Julián',
          lastName: 'Méndez',
          email: 'emp.stg@example.com',
          phone: '+54 9 351 777-2211',
        },
      }
    )
  );
  assert.equal(resNew.success, true);
  assert.equal(resNew.role, 'staff');

  const newColabData = (await getDoc(doc(newTesterDb, 'collaborators/uid-emp-stg-new'))).data();
  const newMemData = (
    await getDoc(doc(newTesterDb, 'complejos/comp-stg-team/members/uid-emp-stg-new'))
  ).data();
  assert.equal(newColabData?.firstName, 'Julián');
  assert.equal(newColabData?.lastName, 'Méndez');
  assert.equal(newColabData?.phone, '+5493517772211');
  assert.equal(newMemData?.displayName, 'Julián Méndez');
  assert.equal(newMemData?.role, 'staff');

  // Tester existente conserva su email previo y membresía previa de sandbox
  const existingDb = testEnv
    .authenticatedContext('uid-emp-stg-existing', {
      email: 'existing.stg@example.com',
      email_verified: true,
    })
    .firestore();
  const existingInv = loadClientInvitationsForStagingEmulatorDb(existingDb);
  await assertSucceeds(
    existingInv.claimSaasInvitation(
      'member-comp-stg-team-tok_stg_team_1',
      {
        uid: 'uid-emp-stg-existing',
        email: 'existing.stg@example.com',
        emailVerified: true,
        displayName: 'Elena Ríos',
      },
      {
        environment: 'staging',
        requireVerifiedEmail: true,
        profile: {
          firstName: 'Elena',
          lastName: 'Ríos',
          email: 'existing.stg@example.com',
          phone: '+5491188887777',
        },
      }
    )
  );
  const existingColabAfter = (
    await getDoc(doc(existingDb, 'collaborators/uid-emp-stg-existing'))
  ).data();
  assert.equal(existingColabAfter?.email, 'Existing.Stg@Example.com');
  assert.deepEqual(existingColabAfter?.complexIds, [
    'staging-sandbox-uid-emp-stg-existing',
    'comp-stg-team',
  ]);
  assert.equal(existingColabAfter?.memberships?.[0]?.role, 'owner');
  assert.equal(existingColabAfter?.memberships?.[1]?.role, 'staff');

  // Intento de escalar rol a 'owner' vía member-invite es rechazado por firestore.staging.rules
  await assertFails(
    setDoc(doc(newTesterDb, 'complejos/comp-stg-team/members/uid-emp-stg-new'), {
      uid: 'uid-emp-stg-new',
      email: 'emp.stg@example.com',
      role: 'owner',
      inviteToken: 'tok_stg_team_1',
    })
  );
});

test('17 (3A.1). Privacidad de colaboradores y auto-edición segura de collaborators/{uid} incluyendo registros históricos sin uid', async () => {
  await seedDocs([
    [
      'staging_testers/uid-owner-priv',
      { uid: 'uid-owner-priv', email: 'owner.priv@example.com', enabled: true, role: 'tester' },
    ],
    [
      'staging_testers/uid-staff-priv',
      { uid: 'uid-staff-priv', email: 'staff.priv@example.com', enabled: true, role: 'tester' },
    ],
    [
      'collaborators/uid-owner-priv',
      {
        uid: 'uid-owner-priv',
        email: 'owner.priv@example.com',
        phone: '+59899111222',
        activeComplexId: 'comp-priv',
        complexIds: ['comp-priv'],
        memberships: [{ complexId: 'comp-priv', complexName: 'Priv', role: 'owner' }],
      },
    ],
    [
      'collaborators/uid-staff-priv',
      {
        // Registro histórico sin campo uid
        email: 'staff.priv@example.com',
        activeComplexId: 'comp-priv',
        complexIds: ['comp-priv'],
        memberships: [{ complexId: 'comp-priv', complexName: 'Priv', role: 'staff' }],
      },
    ],
  ]);

  const staffDb = testEnv
    .authenticatedContext('uid-staff-priv', {
      email: 'staff.priv@example.com',
      email_verified: true,
    })
    .firestore();

  // Staff NO puede leer ni editar collaborators/{ownerUid}
  await assertFails(getDoc(doc(staffDb, 'collaborators/uid-owner-priv')));
  await assertFails(
    setDoc(
      doc(staffDb, 'collaborators/uid-owner-priv'),
      { phone: '+59899999999' },
      { merge: true }
    )
  );

  // Staff puede editar su propio teléfono personal incluso si el doc histórico no tenía campo uid
  await assertSucceeds(
    setDoc(
      doc(staffDb, 'collaborators/uid-staff-priv'),
      {
        uid: 'uid-staff-priv',
        firstName: 'Sofía',
        lastName: 'Silva',
        phone: '+59894222333',
        updatedAt: serverTimestamp(),
      },
      { merge: true }
    )
  );
  const updatedStaff = (await getDoc(doc(staffDb, 'collaborators/uid-staff-priv'))).data();
  assert.equal(updatedStaff?.phone, '+59894222333');
  assert.equal(updatedStaff?.uid, 'uid-staff-priv');
});

test('18 (3A.2 -> Fase 1). Reglas Staging: gobernanza de legacyPhoneReviewStatus y ownerPhone aislada en private/owner, bloqueo en complejos/{cid} y bloqueo a Manager/Staff', async () => {
  await seedDocs([
    [
      'staging_testers/uid-owner-3a2',
      { uid: 'uid-owner-3a2', email: 'owner.3a2@example.com', enabled: true, role: 'tester' },
    ],
    [
      'staging_testers/uid-mgr-3a2',
      { uid: 'uid-mgr-3a2', email: 'mgr.3a2@example.com', enabled: true, role: 'tester' },
    ],
    [
      'staging_testers/uid-staff-3a2',
      { uid: 'uid-staff-3a2', email: 'staff.3a2@example.com', enabled: true, role: 'tester' },
    ],
    [
      'complejos/comp-3a2',
      {
        id: 'comp-3a2',
        name: 'Club Histórico 3A.2',
        ownerUid: 'uid-owner-3a2',
        isActivated: true,
        clientStatus: 'active',
        phone: '+59899111222',
        ownerPhone: '+59899111222',
      },
    ],
    [
      'complejos/comp-3a2/private/owner',
      {
        complexId: 'comp-3a2',
        ownerUid: 'uid-owner-3a2',
        ownerEmail: 'owner.3a2@example.com',
        ownerPhone: '+59899111222',
      },
    ],
    [
      'complejos/comp-3a2/members/uid-owner-3a2',
      { uid: 'uid-owner-3a2', role: 'owner' },
    ],
    [
      'complejos/comp-3a2/members/uid-mgr-3a2',
      { uid: 'uid-mgr-3a2', role: 'manager' },
    ],
    [
      'complejos/comp-3a2/members/uid-staff-3a2',
      { uid: 'uid-staff-3a2', role: 'staff' },
    ],
    [
      'collaborators/uid-owner-3a2',
      {
        uid: 'uid-owner-3a2',
        email: 'owner.3a2@example.com',
        phone: '',
        activeComplexId: 'comp-3a2',
        complexIds: ['comp-3a2'],
        memberships: [{ complexId: 'comp-3a2', complexName: 'Club', role: 'owner' }],
      },
    ],
    [
      'collaborators/uid-mgr-3a2',
      {
        uid: 'uid-mgr-3a2',
        email: 'mgr.3a2@example.com',
        phone: '',
        activeComplexId: 'comp-3a2',
        complexIds: ['comp-3a2'],
        memberships: [{ complexId: 'comp-3a2', complexName: 'Club', role: 'manager' }],
      },
    ],
    [
      'collaborators/uid-staff-3a2',
      {
        uid: 'uid-staff-3a2',
        email: 'staff.3a2@example.com',
        phone: '',
        activeComplexId: 'comp-3a2',
        complexIds: ['comp-3a2'],
        memberships: [{ complexId: 'comp-3a2', complexName: 'Club', role: 'staff' }],
      },
    ],
  ]);

  const ownerDb = testEnv
    .authenticatedContext('uid-owner-3a2', { email: 'owner.3a2@example.com', email_verified: true })
    .firestore();
  const mgrDb = testEnv
    .authenticatedContext('uid-mgr-3a2', { email: 'mgr.3a2@example.com', email_verified: true })
    .firestore();
  const staffDb = testEnv
    .authenticatedContext('uid-staff-3a2', { email: 'staff.3a2@example.com', email_verified: true })
    .firestore();

  // Manager NO puede leer/escribir private/owner ni modificar ownerPhone o campos privados en complejos
  await assertFails(getDoc(doc(mgrDb, 'complejos/comp-3a2/private/owner')));
  await assertFails(
    updateDoc(doc(mgrDb, 'complejos/comp-3a2'), {
      ownerPhone: deleteField(),
    })
  );
  await assertFails(
    updateDoc(doc(mgrDb, 'complejos/comp-3a2/private/owner'), {
      legacyPhoneReviewStatus: 'confirmed_commercial',
      legacyPhoneReviewedByUid: 'uid-mgr-3a2',
      legacyPhoneReviewedAt: serverTimestamp(),
    })
  );
  // Manager SÍ puede editar campos operativos normales como address sin tocar privados
  await assertSucceeds(
    updateDoc(doc(mgrDb, 'complejos/comp-3a2'), {
      address: 'Av. Nueva 456',
      updatedAt: serverTimestamp(),
    })
  );

  // Staff NO puede editar complejos, leer private/owner ni leer otros colaboradores
  await assertFails(getDoc(doc(staffDb, 'complejos/comp-3a2/private/owner')));
  await assertFails(
    updateDoc(doc(staffDb, 'complejos/comp-3a2'), {
      phone: '+59829000000',
    })
  );
  await assertFails(getDoc(doc(staffDb, 'collaborators/uid-owner-3a2')));

  // Manager y Staff SÍ pueden editar su propio perfil personal (incluyendo teléfono)
  await assertSucceeds(
    updateDoc(doc(mgrDb, 'collaborators/uid-mgr-3a2'), {
      phone: '+59898111222',
      updatedAt: serverTimestamp(),
    })
  );
  await assertSucceeds(
    updateDoc(doc(staffDb, 'collaborators/uid-staff-3a2'), {
      phone: '+59894333444',
      updatedAt: serverTimestamp(),
    })
  );

  // En Staging tampoco el Owner puede escribir metadatos privados/revisión en complejos/{cid}
  await assertFails(
    updateDoc(doc(ownerDb, 'complejos/comp-3a2'), {
      legacyPhoneReviewStatus: 'confirmed_commercial',
      legacyPhoneReviewedByUid: 'uid-owner-3a2',
      legacyPhoneReviewedAt: serverTimestamp(),
    })
  );

  // Pruebas negativas de coherencia de metadatos sobre private/owner
  await assertFails(
    updateDoc(doc(ownerDb, 'complejos/comp-3a2/private/owner'), {
      legacyPhoneReviewStatus: 'confirmed_commercial',
    })
  );
  await assertFails(
    updateDoc(doc(ownerDb, 'complejos/comp-3a2/private/owner'), {
      legacyPhoneReviewStatus: 'confirmed_commercial',
      legacyPhoneReviewedAt: serverTimestamp(),
    })
  );
  await assertFails(
    updateDoc(doc(ownerDb, 'complejos/comp-3a2/private/owner'), {
      legacyPhoneReviewStatus: 'confirmed_commercial',
      legacyPhoneReviewedByUid: 'uid-owner-3a2',
    })
  );
  await assertFails(
    updateDoc(doc(ownerDb, 'complejos/comp-3a2/private/owner'), {
      legacyPhoneReviewStatus: 'confirmed_commercial',
      legacyPhoneReviewedByUid: 'uid-mgr-3a2',
      legacyPhoneReviewedAt: serverTimestamp(),
    })
  );
  await assertFails(
    updateDoc(doc(ownerDb, 'complejos/comp-3a2/private/owner'), {
      legacyPhoneReviewStatus: 'confirmed_commercial',
      legacyPhoneReviewedByUid: 'uid-owner-3a2',
      legacyPhoneReviewedAt: Timestamp.fromMillis(Date.UTC(2025, 0, 1)),
    })
  );
  await assertFails(
    updateDoc(doc(ownerDb, 'complejos/comp-3a2'), {
      ownerPhone: '+59899000000',
    })
  );

  // Operaciones legítimas de resolución sobre private/owner + limpieza en complejos/{cid}
  await assertSucceeds(
    updateDoc(doc(ownerDb, 'complejos/comp-3a2/private/owner'), {
      legacyPhoneReviewStatus: 'confirmed_commercial',
      legacyPhoneReviewedByUid: 'uid-owner-3a2',
      legacyPhoneReviewedAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    })
  );

  await assertSucceeds(
    runTransaction(ownerDb, async (tx) => {
      tx.update(doc(ownerDb, 'collaborators/uid-owner-3a2'), {
        phone: '+59899111222',
        updatedAt: serverTimestamp(),
      });
      tx.update(doc(ownerDb, 'complejos/comp-3a2/private/owner'), {
        legacyPhoneReviewStatus: 'shared_explicit',
        legacyPhoneReviewedAt: serverTimestamp(),
        legacyPhoneReviewedByUid: 'uid-owner-3a2',
        updatedAt: serverTimestamp(),
      });
    })
  );

  await assertSucceeds(
    runTransaction(ownerDb, async (tx) => {
      tx.update(doc(ownerDb, 'collaborators/uid-owner-3a2'), {
        phone: '+59899111222',
        updatedAt: serverTimestamp(),
      });
      tx.update(doc(ownerDb, 'complejos/comp-3a2'), {
        phone: deleteField(),
        ownerPhone: deleteField(),
        updatedAt: serverTimestamp(),
      });
      tx.update(doc(ownerDb, 'complejos/comp-3a2/private/owner'), {
        ownerPhone: deleteField(),
        legacyPhoneReviewStatus: 'moved_to_personal_cleared',
        legacyPhoneReviewedAt: serverTimestamp(),
        legacyPhoneReviewedByUid: 'uid-owner-3a2',
        updatedAt: serverTimestamp(),
      });
    })
  );

  const compAfter = (await getDoc(doc(ownerDb, 'complejos/comp-3a2'))).data();
  const privAfter = (await getDoc(doc(ownerDb, 'complejos/comp-3a2/private/owner'))).data();
  const ownerAfter = (await getDoc(doc(ownerDb, 'collaborators/uid-owner-3a2'))).data();
  assert.equal(ownerAfter?.phone, '+59899111222');
  assert.equal('phone' in (compAfter || {}), false);
  assert.equal('ownerPhone' in (compAfter || {}), false);
  assert.equal('ownerPhone' in (privAfter || {}), false);
  assert.equal(privAfter?.legacyPhoneReviewStatus, 'moved_to_personal_cleared');
});

test('19. Privacidad Fase 1 Staging: aislamiento private/owner, cierre de fuga en complejos/{cid}, member_invite_tokens y auto-edición segura de members/collaborators', async () => {
  await seedDocs([
    [
      'staging_testers/uid-owner-p19',
      { uid: 'uid-owner-p19', email: 'owner.p19@example.com', enabled: true, role: 'tester' },
    ],
    [
      'staging_testers/uid-mgr-p19',
      { uid: 'uid-mgr-p19', email: 'mgr.p19@example.com', enabled: true, role: 'tester' },
    ],
    [
      'staging_testers/uid-staff-p19',
      { uid: 'uid-staff-p19', email: 'staff.p19@example.com', enabled: true, role: 'tester' },
    ],
    [
      'staging_testers/uid-other-p19',
      { uid: 'uid-other-p19', email: 'other.p19@example.com', enabled: true, role: 'tester' },
    ],
    [
      'complejos/comp-p19',
      {
        id: 'comp-p19',
        name: 'Club Privado 19',
        ownerUid: 'uid-owner-p19',
        isActivated: true,
        clientStatus: 'active',
        memberInviteEnabled: true,
        memberInviteToken: 'secret-tok-19',
      },
    ],
    [
      'complejos/comp-p19/private/owner',
      {
        complexId: 'comp-p19',
        ownerUid: 'uid-owner-p19',
        ownerEmail: 'owner.p19@example.com',
        ownerName: 'Dueño Secreto',
        ownerPhone: '+59899000111',
        memberInviteEnabled: true,
        memberInviteToken: 'tok-p19',
      },
    ],
    [
      'complejos/comp-p19/member_invite_tokens/tok-p19',
      {
        complexId: 'comp-p19',
        token: 'tok-p19',
        enabled: true,
        complexName: 'Club Privado 19',
      },
    ],
    [
      'complejos/comp-p19/members/uid-owner-p19',
      { uid: 'uid-owner-p19', email: 'owner.p19@example.com', role: 'owner' },
    ],
    [
      'complejos/comp-p19/members/uid-mgr-p19',
      { uid: 'uid-mgr-p19', email: 'mgr.p19@example.com', role: 'manager' },
    ],
    [
      'complejos/comp-p19/members/uid-staff-p19',
      { uid: 'uid-staff-p19', email: 'staff.p19@example.com', displayName: 'Lucía Pérez', role: 'staff' },
    ],
    [
      'collaborators/uid-owner-p19',
      {
        uid: 'uid-owner-p19',
        email: 'owner.p19@example.com',
        phone: '+59899000111',
        activeComplexId: 'comp-p19',
        complexIds: ['comp-p19'],
        memberships: [{ complexId: 'comp-p19', complexName: 'Club Privado 19', role: 'owner' }],
      },
    ],
    [
      'collaborators/uid-staff-p19',
      {
        uid: 'uid-staff-p19',
        email: 'staff.p19@example.com',
        firstName: 'Lucía',
        lastName: 'Pérez',
        phone: '+59894000222',
        activeComplexId: 'comp-p19',
        complexIds: ['comp-p19'],
        memberships: [{ complexId: 'comp-p19', complexName: 'Club Privado 19', role: 'staff' }],
      },
    ],
    [
      'saasInvitations/inv-p19',
      {
        token: 'inv-p19',
        complexId: 'comp-p19',
        role: 'staff',
        status: 'pending',
        expiresAt: null,
      },
    ],
  ]);

  const ownerDb = testEnv
    .authenticatedContext('uid-owner-p19', { email: 'owner.p19@example.com', email_verified: true })
    .firestore();
  const mgrDb = testEnv
    .authenticatedContext('uid-mgr-p19', { email: 'mgr.p19@example.com', email_verified: true })
    .firestore();
  const staffDb = testEnv
    .authenticatedContext('uid-staff-p19', { email: 'staff.p19@example.com', email_verified: true })
    .firestore();
  const otherDb = testEnv
    .authenticatedContext('uid-other-p19', { email: 'other.p19@example.com', email_verified: true })
    .firestore();

  // 1. Staff y Manager SOLO leen su propio doc en members; NO pueden leer ni listar otros miembros; Owner SÍ
  await assertSucceeds(getDoc(doc(staffDb, 'complejos/comp-p19/members/uid-staff-p19')));
  await assertFails(getDoc(doc(staffDb, 'complejos/comp-p19/members/uid-owner-p19')));
  await assertFails(getDocs(collection(staffDb, 'complejos/comp-p19/members')));
  await assertFails(getDoc(doc(mgrDb, 'complejos/comp-p19/members/uid-staff-p19')));
  await assertFails(getDocs(collection(mgrDb, 'complejos/comp-p19/members')));
  await assertSucceeds(getDocs(collection(ownerDb, 'complejos/comp-p19/members')));

  // 2. private/owner exclusivo para Owner: Manager, Staff y tercero bloqueados
  await assertSucceeds(getDoc(doc(ownerDb, 'complejos/comp-p19/private/owner')));
  await assertFails(getDoc(doc(mgrDb, 'complejos/comp-p19/private/owner')));
  await assertFails(getDoc(doc(staffDb, 'complejos/comp-p19/private/owner')));
  await assertFails(getDoc(doc(otherDb, 'complejos/comp-p19/private/owner')));

  // 3. Cierre de fuga en complejos/{cid}: tercero ajeno NO puede hacer get ni siquiera con memberInviteEnabled: true;
  //    en cambio SÍ puede hacer get puntual a member_invite_tokens/{token}, sin listar ni escribir
  await assertFails(getDoc(doc(otherDb, 'complejos/comp-p19')));
  await assertFails(getDocs(collection(otherDb, 'complejos')));
  await assertSucceeds(getDoc(doc(otherDb, 'complejos/comp-p19/member_invite_tokens/tok-p19')));
  await assertFails(getDocs(collection(otherDb, 'complejos/comp-p19/member_invite_tokens')));
  await assertFails(
    setDoc(doc(otherDb, 'complejos/comp-p19/member_invite_tokens/tok-p19'), {
      complexId: 'comp-p19',
      token: 'tok-p19',
      enabled: false,
    })
  );
  await assertFails(getDocs(collection(otherDb, 'saasInvitations')));
  await assertSucceeds(
    getDocs(query(collection(ownerDb, 'saasInvitations'), where('complexId', '==', 'comp-p19')))
  );

  // 4. Auto-edición atómica de perfil personal: collaborators/{uid} + members/{uid}.displayName únicamente
  await assertSucceeds(
    runTransaction(staffDb, async (tx) => {
      tx.update(doc(staffDb, 'collaborators/uid-staff-p19'), {
        firstName: 'Lucía Editada',
        lastName: 'Pérez',
        name: 'Lucía Editada Pérez',
        phone: '+59894999888',
        updatedAt: serverTimestamp(),
      });
      tx.update(doc(staffDb, 'complejos/comp-p19/members/uid-staff-p19'), {
        displayName: 'Lucía Editada Pérez',
        updatedAt: serverTimestamp(),
      });
    })
  );
  await assertFails(
    updateDoc(doc(staffDb, 'complejos/comp-p19/members/uid-staff-p19'), {
      role: 'owner',
    })
  );
  await assertFails(
    updateDoc(doc(staffDb, 'collaborators/uid-staff-p19'), {
      email: 'spoof@example.com',
    })
  );
  await assertFails(
    updateDoc(doc(staffDb, 'collaborators/uid-staff-p19'), {
      phone: '',
    })
  );
  await assertFails(
    updateDoc(doc(staffDb, 'collaborators/uid-staff-p19'), {
      arbitraryAdminFlag: true,
    })
  );
  await assertFails(getDoc(doc(staffDb, 'collaborators/uid-owner-p19')));
});

test('20. Compatibilidad histórica member-* en Staging con reglas endurecidas: bloqueo previo en complejos/{cid}, materialización Owner y reclamo exclusivo vía member_invite_tokens', async () => {
  resetHistoricalInviteMaterializationCache();

  await seedDocs([
    [
      'staging_testers/uid-owner-h20',
      { uid: 'uid-owner-h20', email: 'owner.h20@example.com', enabled: true, role: 'tester' },
    ],
    [
      'staging_testers/uid-mgr-h20',
      { uid: 'uid-mgr-h20', email: 'mgr.h20@example.com', enabled: true, role: 'tester' },
    ],
    [
      'staging_testers/uid-guest-h20',
      { uid: 'uid-guest-h20', email: 'guest.h20@example.com', enabled: true, role: 'tester' },
    ],
    [
      'complejos/comp-hist-20',
      {
        id: 'comp-hist-20',
        name: 'Club Histórico 20',
        countryCode: 'UY',
        country: 'Uruguay',
        timeZone: 'America/Montevideo',
        ownerUid: 'uid-owner-h20',
        ownerEmail: 'owner.privado@example.com',
        ownerPhone: '+59899111222',
        clientStatus: 'paused',
        memberInviteEnabled: true,
        memberInviteToken: 'tok_hist_20',
      },
    ],
    [
      'complejos/comp-hist-20/members/uid-owner-h20',
      { uid: 'uid-owner-h20', email: 'owner.h20@example.com', role: 'owner' },
    ],
    [
      'complejos/comp-hist-20/members/uid-mgr-h20',
      { uid: 'uid-mgr-h20', email: 'mgr.h20@example.com', role: 'manager' },
    ],
    [
      'complejos/comp-hist-20/private/owner',
      {
        complexId: 'comp-hist-20',
        ownerUid: 'uid-owner-h20',
        ownerEmail: 'owner.privado@example.com',
        ownerPhone: '+59899111222',
      },
    ],
  ]);

  const ownerDb = testEnv
    .authenticatedContext('uid-owner-h20', { email: 'owner.h20@example.com', email_verified: true })
    .firestore();
  const mgrDb = testEnv
    .authenticatedContext('uid-mgr-h20', { email: 'mgr.h20@example.com', email_verified: true })
    .firestore();
  const guestDb = testEnv
    .authenticatedContext('uid-guest-h20', { email: 'guest.h20@example.com', email_verified: true })
    .firestore();

  const guestInv = loadClientInvitationsForStagingEmulatorDb(guestDb);

  // 1. Antes de materializar: invitado externo sigue bloqueado en complejos/{cid} y validación devuelve not_found controlado
  await assertFails(getDoc(doc(guestDb, 'complejos/comp-hist-20')));
  const preVal = await guestInv.validateSaasInvitation('member-comp-hist-20-tok_hist_20');
  assert.equal(preVal.valid, false);
  assert.equal(preVal.reason, 'not_found');

  const makeEmulatorMaterializeAdapter = (targetDb: any): MemberInviteMaterializeAdapter => ({
    docRef: (...segments: string[]) => doc(targetDb, ...(segments as [string, ...string[]])),
    getDoc: (ref) => getDoc(ref as any),
    serverTimestamp: () => serverTimestamp(),
    createBatch: () => {
      const batch = writeBatch(targetDb);
      return {
        set: (ref, data, opts) => batch.set(ref as any, data, opts),
        commit: () => batch.commit(),
      };
    },
  });

  // 2. Manager (no Owner) NO puede escribir member_invite_tokens/{token} ni private/owner
  await assertFails(
    setDoc(doc(mgrDb, 'complejos/comp-hist-20/member_invite_tokens/tok_hist_20'), {
      complexId: 'comp-hist-20',
      token: 'tok_hist_20',
      enabled: true,
      complexName: 'Club Histórico 20',
    })
  );

  // 3. Owner autenticado materializa perezosamente contra firestore.staging.rules
  const matResult = await materializeHistoricalMemberInviteIfNeeded(
    {
      complexId: 'comp-hist-20',
      currentUserUid: 'uid-owner-h20',
      isOwner: true,
      complexDoc: {
        id: 'comp-hist-20',
        name: 'Club Histórico 20',
        countryCode: 'UY',
        country: 'Uruguay',
        timeZone: 'America/Montevideo',
        ownerUid: 'uid-owner-h20',
        memberInviteEnabled: true,
        memberInviteToken: 'tok_hist_20',
      },
    },
    { environment: 'staging', firestore: makeEmulatorMaterializeAdapter(ownerDb) }
  );
  assert.equal(matResult.status, 'materialized');
  assert.equal(matResult.wroteTokenDoc, true);
  assert.equal(matResult.wrotePrivateOwnerDoc, true);

  // Re-ejecución idempotente sin escrituras adicionales
  const repeatResult = await materializeHistoricalMemberInviteIfNeeded(
    {
      complexId: 'comp-hist-20',
      currentUserUid: 'uid-owner-h20',
      isOwner: true,
      complexDoc: {
        id: 'comp-hist-20',
        name: 'Club Histórico 20',
        countryCode: 'UY',
        country: 'Uruguay',
        timeZone: 'America/Montevideo',
        ownerUid: 'uid-owner-h20',
        memberInviteEnabled: true,
        memberInviteToken: 'tok_hist_20',
      },
    },
    { environment: 'staging', firestore: makeEmulatorMaterializeAdapter(ownerDb), bypassSessionCache: true }
  );
  assert.equal(repeatResult.status, 'noop_already_materialized');

  // Verificar que private/owner conservó su PII previa
  const privateSnap = await assertSucceeds(getDoc(doc(ownerDb, 'complejos/comp-hist-20/private/owner')));
  assert.equal(privateSnap.data()?.ownerEmail, 'owner.privado@example.com');
  assert.equal(privateSnap.data()?.ownerPhone, '+59899111222');
  assert.equal(privateSnap.data()?.memberInviteToken, 'tok_hist_20');

  // 4. Invitado externo sigue SIN permiso de lectura en complejos/{cid} ni private/owner,
  //    pero valida y reclama rol staff vía member_invite_tokens/tok_hist_20
  await assertFails(getDoc(doc(guestDb, 'complejos/comp-hist-20')));
  await assertFails(getDoc(doc(guestDb, 'complejos/comp-hist-20/private/owner')));

  const postVal = await guestInv.validateSaasInvitation('member-comp-hist-20-tok_hist_20');
  assert.equal(postVal.valid, true);
  assert.equal(postVal.complexName, 'Club Histórico 20');

  const claimRes = await assertSucceeds(
    guestInv.claimSaasInvitation(
      'member-comp-hist-20-tok_hist_20',
      {
        uid: 'uid-guest-h20',
        email: 'guest.h20@example.com',
        emailVerified: true,
        displayName: 'Invitado Histórico',
      },
      {
        environment: 'staging',
        requireVerifiedEmail: true,
        profile: {
          firstName: 'Invitado',
          lastName: 'Histórico',
          email: 'guest.h20@example.com',
          phone: '+59894222333',
        },
      }
    )
  );
  assert.equal(claimRes.success, true);
  assert.equal(claimRes.role, 'staff');
});

test('21. Seguridad member-* en Staging: campos históricos en complejos/{cid} quedan inertes ante escrituras directas, pausado y regeneración', async () => {
  await seedDocs([
    [
      'staging_testers/uid-owner-s21',
      { uid: 'uid-owner-s21', email: 'owner.s21@example.com', enabled: true, role: 'tester' },
    ],
    [
      'staging_testers/uid-guest-s21a',
      { uid: 'uid-guest-s21a', email: 'guest.s21a@example.com', enabled: true, role: 'tester' },
    ],
    [
      'staging_testers/uid-guest-s21b',
      { uid: 'uid-guest-s21b', email: 'guest.s21b@example.com', enabled: true, role: 'tester' },
    ],
    [
      'staging_testers/uid-guest-s21c',
      { uid: 'uid-guest-s21c', email: 'guest.s21c@example.com', enabled: true, role: 'tester' },
    ],
    [
      'complejos/comp-sec-21',
      {
        id: 'comp-sec-21',
        name: 'Club Seguridad 21',
        ownerUid: 'uid-owner-s21',
        clientStatus: 'active',
        // Campos históricos congelados en raíz del complejo: jamás deben autorizar escrituras
        memberInviteEnabled: true,
        memberInviteToken: 'tok_legacy_frozen_21',
      },
    ],
    [
      'complejos/comp-sec-21/members/uid-owner-s21',
      { uid: 'uid-owner-s21', email: 'owner.s21@example.com', role: 'owner' },
    ],
    [
      'complejos/comp-sec-other',
      {
        id: 'comp-sec-other',
        name: 'Otro Club',
        ownerUid: 'uid-owner-s21',
        clientStatus: 'active',
      },
    ],
    [
      'complejos/comp-sec-other/member_invite_tokens/tok_other_club_21',
      {
        complexId: 'comp-sec-other',
        token: 'tok_other_club_21',
        enabled: true,
        complexName: 'Otro Club',
      },
    ],
  ]);

  const ownerDb = testEnv
    .authenticatedContext('uid-owner-s21', { email: 'owner.s21@example.com', email_verified: true })
    .firestore();
  const guestADb = testEnv
    .authenticatedContext('uid-guest-s21a', { email: 'guest.s21a@example.com', email_verified: true })
    .firestore();
  const guestBDb = testEnv
    .authenticatedContext('uid-guest-s21b', { email: 'guest.s21b@example.com', email_verified: true })
    .firestore();
  const guestCDb = testEnv
    .authenticatedContext('uid-guest-s21c', { email: 'guest.s21c@example.com', email_verified: true })
    .firestore();

  // 1. Sin member_invite_tokens/tok_legacy_frozen_21, escritura directa con token histórico raíz DEBE FALLAR
  await assertFails(
    setDoc(doc(guestADb, 'complejos/comp-sec-21/members/uid-guest-s21a'), {
      uid: 'uid-guest-s21a',
      email: 'guest.s21a@example.com',
      displayName: 'Atacante Histórico',
      role: 'staff',
      inviteToken: 'tok_legacy_frozen_21',
    })
  );
  await assertFails(
    runTransaction(guestADb, async (tx) => {
      tx.set(doc(guestADb, 'complejos/comp-sec-21/members/uid-guest-s21a'), {
        uid: 'uid-guest-s21a',
        email: 'guest.s21a@example.com',
        displayName: 'Atacante Histórico',
        role: 'staff',
        inviteToken: 'tok_legacy_frozen_21',
      });
      tx.set(doc(guestADb, 'collaborators/uid-guest-s21a'), {
        uid: 'uid-guest-s21a',
        email: 'guest.s21a@example.com',
        firstName: 'Atacante',
        lastName: 'Histórico',
        phone: '+59899111222',
        activeComplexId: 'comp-sec-21',
        complexIds: ['comp-sec-21'],
        memberships: [{ complexId: 'comp-sec-21', complexName: 'Club Seguridad 21', role: 'staff' }],
        claimedMemberComplexId: 'comp-sec-21',
        claimedMemberInviteToken: 'tok_legacy_frozen_21',
      });
    })
  );

  // 2. Owner crea token pausado (enabled: false) para tok_legacy_frozen_21; aunque raíz siga en true, DEBE FALLAR
  await assertSucceeds(
    setDoc(doc(ownerDb, 'complejos/comp-sec-21/member_invite_tokens/tok_legacy_frozen_21'), {
      complexId: 'comp-sec-21',
      token: 'tok_legacy_frozen_21',
      enabled: false,
      complexName: 'Club Seguridad 21',
    })
  );
  await assertFails(
    runTransaction(guestADb, async (tx) => {
      tx.set(doc(guestADb, 'complejos/comp-sec-21/members/uid-guest-s21a'), {
        uid: 'uid-guest-s21a',
        email: 'guest.s21a@example.com',
        displayName: 'Atacante Pausado',
        role: 'staff',
        inviteToken: 'tok_legacy_frozen_21',
      });
      tx.set(doc(guestADb, 'collaborators/uid-guest-s21a'), {
        uid: 'uid-guest-s21a',
        email: 'guest.s21a@example.com',
        firstName: 'Atacante',
        lastName: 'Pausado',
        phone: '+59899111222',
        activeComplexId: 'comp-sec-21',
        complexIds: ['comp-sec-21'],
        memberships: [{ complexId: 'comp-sec-21', complexName: 'Club Seguridad 21', role: 'staff' }],
        claimedMemberComplexId: 'comp-sec-21',
        claimedMemberInviteToken: 'tok_legacy_frozen_21',
      });
    })
  );

  // 3. Token de otro complejo no sirve para comp-sec-21
  await assertFails(
    setDoc(doc(guestADb, 'complejos/comp-sec-21/members/uid-guest-s21a'), {
      uid: 'uid-guest-s21a',
      email: 'guest.s21a@example.com',
      displayName: 'Cross Complex',
      role: 'staff',
      inviteToken: 'tok_other_club_21',
    })
  );

  // 4. Owner regenera token activo tok_new_active_21: no permite escalar a manager/owner, solo staff, y luego token previo sigue bloqueado
  await assertSucceeds(
    setDoc(doc(ownerDb, 'complejos/comp-sec-21/member_invite_tokens/tok_new_active_21'), {
      complexId: 'comp-sec-21',
      token: 'tok_new_active_21',
      enabled: true,
      complexName: 'Club Seguridad 21',
    })
  );

  // Intento de escalación de privilegios a manager con token nuevo válido DEBE FALLAR
  await assertFails(
    runTransaction(guestBDb, async (tx) => {
      tx.set(doc(guestBDb, 'complejos/comp-sec-21/members/uid-guest-s21b'), {
        uid: 'uid-guest-s21b',
        email: 'guest.s21b@example.com',
        displayName: 'Escalador',
        role: 'manager',
        inviteToken: 'tok_new_active_21',
      });
      tx.set(doc(guestBDb, 'collaborators/uid-guest-s21b'), {
        uid: 'uid-guest-s21b',
        email: 'guest.s21b@example.com',
        firstName: 'Escalador',
        lastName: 'Test',
        phone: '+59899333444',
        activeComplexId: 'comp-sec-21',
        complexIds: ['comp-sec-21'],
        memberships: [{ complexId: 'comp-sec-21', complexName: 'Club Seguridad 21', role: 'manager' }],
        claimedMemberComplexId: 'comp-sec-21',
        claimedMemberInviteToken: 'tok_new_active_21',
      });
    })
  );

  // Reclamo legítimo como staff con tok_new_active_21 DEBE PASAR
  await assertSucceeds(
    runTransaction(guestBDb, async (tx) => {
      tx.set(doc(guestBDb, 'complejos/comp-sec-21/members/uid-guest-s21b'), {
        uid: 'uid-guest-s21b',
        email: 'guest.s21b@example.com',
        displayName: 'Empleado Legítimo',
        role: 'staff',
        inviteToken: 'tok_new_active_21',
      });
      tx.set(doc(guestBDb, 'collaborators/uid-guest-s21b'), {
        uid: 'uid-guest-s21b',
        email: 'guest.s21b@example.com',
        firstName: 'Empleado',
        lastName: 'Legítimo',
        phone: '+59899333444',
        activeComplexId: 'comp-sec-21',
        complexIds: ['comp-sec-21'],
        memberships: [{ complexId: 'comp-sec-21', complexName: 'Club Seguridad 21', role: 'staff' }],
        claimedMemberComplexId: 'comp-sec-21',
        claimedMemberInviteToken: 'tok_new_active_21',
      });
    })
  );

  // 5. Al regenerar nuevamente (tok_new_active_21 -> disabled, tok_rotated_final_21 -> enabled),
  //    tok_new_active_21 queda bloqueado de inmediato y solo tok_rotated_final_21 autoriza
  await assertSucceeds(
    updateDoc(doc(ownerDb, 'complejos/comp-sec-21/member_invite_tokens/tok_new_active_21'), {
      enabled: false,
    })
  );
  await assertSucceeds(
    setDoc(doc(ownerDb, 'complejos/comp-sec-21/member_invite_tokens/tok_rotated_final_21'), {
      complexId: 'comp-sec-21',
      token: 'tok_rotated_final_21',
      enabled: true,
      complexName: 'Club Seguridad 21',
    })
  );

  await assertFails(
    setDoc(doc(guestCDb, 'complejos/comp-sec-21/members/uid-guest-s21c'), {
      uid: 'uid-guest-s21c',
      email: 'guest.s21c@example.com',
      displayName: 'Token Anterior',
      role: 'staff',
      inviteToken: 'tok_new_active_21',
    })
  );

  await assertSucceeds(
    runTransaction(guestCDb, async (tx) => {
      tx.set(doc(guestCDb, 'complejos/comp-sec-21/members/uid-guest-s21c'), {
        uid: 'uid-guest-s21c',
        email: 'guest.s21c@example.com',
        displayName: 'Empleado Rotado',
        role: 'staff',
        inviteToken: 'tok_rotated_final_21',
      });
      tx.set(doc(guestCDb, 'collaborators/uid-guest-s21c'), {
        uid: 'uid-guest-s21c',
        email: 'guest.s21c@example.com',
        firstName: 'Empleado',
        lastName: 'Rotado',
        phone: '+59899555666',
        activeComplexId: 'comp-sec-21',
        complexIds: ['comp-sec-21'],
        memberships: [{ complexId: 'comp-sec-21', complexName: 'Club Seguridad 21', role: 'staff' }],
        claimedMemberComplexId: 'comp-sec-21',
        claimedMemberInviteToken: 'tok_rotated_final_21',
      });
    })
  );
});



