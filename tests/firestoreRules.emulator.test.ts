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
  doc,
  documentId,
  getDoc,
  getDocs,
  query,
  setDoc,
  updateDoc,
  deleteDoc,
  runTransaction,
  serverTimestamp,
  Timestamp,
  setLogLevel,
  where,
} from 'firebase/firestore';
import {
  createSelfServiceComplexOnboarding,
  type ComplexOnboardingInput,
  type SelfServiceOnboardingTxLike,
} from '../src/lib/complexOnboarding';

const ROOT_DIR = path.resolve(import.meta.dirname, '..');
const RULES_PATH = path.join(ROOT_DIR, 'firestore.rules');
const PROJECT_ID = 'demo-jogo-rules';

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
      rules: fs.readFileSync(RULES_PATH, 'utf8'),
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

function loadClientInvitationsForEmulatorDb(emulatorDb: any): {
  claimSaasInvitation: (
    token: string,
    user: any,
    knownInviteDocIdOrOptions?: string | Record<string, any>
  ) => Promise<{ success: boolean; complexId: string; complexName: string; role?: string; isMemberInvite?: boolean }>;
} {
  const invitationsPath = path.join(ROOT_DIR, 'src', 'lib', 'invitations.ts');
  const tsSource = fs.readFileSync(invitationsPath, 'utf8')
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
      return { db: emulatorDb, auth: { currentUser: null }, app: {}, FIRESTORE_DATABASE_ID: '(default)', OperationType: {} };
    }
    return nodeRequire(specifier);
  };

  const fn = new vm.Script(
    `(function (exports, require, module, __filename, __dirname) {\n${transpiled.outputText}\n})`,
    { filename: invitationsPath }
  ).runInThisContext();
  fn(mod.exports, customRequire, mod, invitationsPath, path.dirname(invitationsPath));
  return mod.exports;
}

test('FIRESTORE EMULATOR REAL — VALIDACIÓN DE REGLAS DE SEGURIDAD JOGO', async (t) => {
  // =========================================================================
  // INVITACIONES Y COLABORADORES (Escenarios 1–6)
  // =========================================================================

  await t.test('1. Un usuario legítimo puede reclamar una invitación vigente (owner SaaS + member link)', async () => {
    const futureExp = Timestamp.fromMillis(Date.now() + 24 * 60 * 60 * 1000);
    await seedDocs([
      ['complejos/comp_a', { id: 'comp_a', name: 'Complejo A', clientStatus: 'inactive', isActivated: false }],
      ['saasInvitations/tok_valid_owner', {
        token: 'tok_valid_owner',
        complexId: 'comp_a',
        complexName: 'Complejo A',
        role: 'owner',
        status: 'pending',
        createdAt: Timestamp.fromMillis(Date.now() - 1000),
        expiresAt: futureExp,
      }],
      ['complejos/comp_b', {
        id: 'comp_b',
        name: 'Complejo B',
        clientStatus: 'active',
        ownerUid: 'owner_b',
        memberInviteEnabled: true,
        memberInviteToken: 'mem_tok_b',
      }],
    ]);

    // 1A. Reclamo atómico de saasInvitation por nuevo propietario
    const ownerDb = testEnv.authenticatedContext('uid_owner_new', { email: 'nuevo@jogo.test', email_verified: true }).firestore();
    await assertSucceeds(runTransaction(ownerDb, async (tx) => {
      const invRef = doc(ownerDb, 'saasInvitations', 'tok_valid_owner');
      const colabRef = doc(ownerDb, 'collaborators', 'uid_owner_new');
      const memRef = doc(ownerDb, 'complejos', 'comp_a', 'members', 'uid_owner_new');
      const compRef = doc(ownerDb, 'complejos', 'comp_a');

      tx.update(invRef, {
        status: 'claimed',
        claimedByUid: 'uid_owner_new',
        claimedByEmail: 'nuevo@jogo.test',
        claimedAt: serverTimestamp(),
      });
      tx.set(colabRef, {
        uid: 'uid_owner_new',
        email: 'nuevo@jogo.test',
        name: 'Nuevo Owner',
        activeComplexId: 'comp_a',
        complexIds: ['comp_a'],
        memberships: [{ complexId: 'comp_a', complexName: 'Complejo A', role: 'owner' }],
        claimedInvitationToken: 'tok_valid_owner',
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
      tx.set(memRef, {
        uid: 'uid_owner_new',
        email: 'nuevo@jogo.test',
        displayName: 'Nuevo Owner',
        photoURL: null,
        role: 'owner',
        inviteToken: 'tok_valid_owner',
        joinedAt: serverTimestamp(),
      });
      tx.update(compRef, {
        updatedAt: serverTimestamp(),
        claimedInvitationToken: 'tok_valid_owner',
        isActivated: true,
        ownerUid: 'uid_owner_new',
        ownerEmail: 'nuevo@jogo.test',
        clientStatus: 'trial',
        trialStartedAt: Timestamp.now(),
        trialEndsAt: Timestamp.fromMillis(Date.now() + 30 * 24 * 60 * 60 * 1000),
      });
    }));

    // 1B. Reclamo de enlace reutilizable de miembros (member-comp_b-mem_tok_b)
    const staffDb = testEnv.authenticatedContext('uid_staff_new', { email: 'staff@jogo.test', email_verified: true }).firestore();
    await assertSucceeds(setDoc(doc(staffDb, 'complejos', 'comp_b', 'members', 'uid_staff_new'), {
      uid: 'uid_staff_new',
      email: 'staff@jogo.test',
      displayName: 'Staff Nuevo',
      photoURL: null,
      role: 'staff',
      inviteToken: 'mem_tok_b',
      joinedAt: serverTimestamp(),
    }));
    await assertSucceeds(setDoc(doc(staffDb, 'collaborators', 'uid_staff_new'), {
      uid: 'uid_staff_new',
      email: 'staff@jogo.test',
      name: 'Staff Nuevo',
      activeComplexId: 'comp_b',
      complexIds: ['comp_b'],
      memberships: [{ complexId: 'comp_b', complexName: 'Complejo B', role: 'staff' }],
      claimedMemberInviteToken: 'mem_tok_b',
      claimedMemberComplexId: 'comp_b',
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    }));
  });

  await t.test('2. Una invitación vencida, malformada, revocada o ya reclamada es rechazada', async () => {
    const pastExp = Timestamp.fromMillis(Date.now() - 60_000);
    await seedDocs([
      ['complejos/comp_a', { id: 'comp_a', name: 'Complejo A', clientStatus: 'inactive' }],
      ['saasInvitations/tok_expired', {
        token: 'tok_expired',
        complexId: 'comp_a',
        role: 'owner',
        status: 'pending',
        expiresAt: pastExp,
      }],
      ['saasInvitations/tok_bad_exp', {
        token: 'tok_bad_exp',
        complexId: 'comp_a',
        role: 'owner',
        status: 'pending',
        expiresAt: '2020-01-01T00:00:00Z',
      }],
      ['saasInvitations/tok_revoked', {
        token: 'tok_revoked',
        complexId: 'comp_a',
        role: 'owner',
        status: 'revoked',
        expiresAt: null,
      }],
      ['saasInvitations/tok_claimed', {
        token: 'tok_claimed',
        complexId: 'comp_a',
        role: 'owner',
        status: 'claimed',
        claimedByUid: 'other_user',
        expiresAt: null,
      }],
    ]);

    const userDb = testEnv.authenticatedContext('uid_user', { email: 'u@jogo.test', email_verified: true }).firestore();

    for (const tok of ['tok_expired', 'tok_bad_exp', 'tok_revoked', 'tok_claimed']) {
      await assertFails(updateDoc(doc(userDb, 'saasInvitations', tok), {
        status: 'claimed',
        claimedByUid: 'uid_user',
        claimedByEmail: 'u@jogo.test',
        claimedAt: serverTimestamp(),
      }));
    }
  });

  await t.test('3. Una invitación de un complejo no permite incorporar otro complejo al colaborador', async () => {
    const futureExp = Timestamp.fromMillis(Date.now() + 3600_000);
    await seedDocs([
      ['complejos/comp_a', { id: 'comp_a', name: 'Complejo A', clientStatus: 'active', memberInviteEnabled: true, memberInviteToken: 'mem_a' }],
      ['complejos/comp_b', { id: 'comp_b', name: 'Complejo B', clientStatus: 'active', ownerUid: 'owner_b' }],
      ['saasInvitations/tok_a', {
        token: 'tok_a',
        complexId: 'comp_a',
        role: 'owner',
        status: 'pending',
        expiresAt: futureExp,
      }],
      ['collaborators/uid_existing', {
        uid: 'uid_existing',
        email: 'ex@jogo.test',
        name: 'Existente',
        activeComplexId: 'comp_prev',
        complexIds: ['comp_prev'],
        memberships: [{ complexId: 'comp_prev', complexName: 'Previo', role: 'staff' }],
      }],
    ]);

    // 3A. Create collaborator intentando colar comp_b con invitación de comp_a
    const newDb = testEnv.authenticatedContext('uid_new', { email: 'new@jogo.test', email_verified: true }).firestore();
    await assertFails(runTransaction(newDb, async (tx) => {
      tx.update(doc(newDb, 'saasInvitations', 'tok_a'), {
        status: 'claimed',
        claimedByUid: 'uid_new',
        claimedByEmail: '',
        claimedAt: serverTimestamp(),
      });
      tx.set(doc(newDb, 'collaborators', 'uid_new'), {
        uid: 'uid_new',
        activeComplexId: 'comp_a',
        complexIds: ['comp_a', 'comp_b'],
        memberships: [
          { complexId: 'comp_a', complexName: 'Complejo A', role: 'owner' },
          { complexId: 'comp_b', complexName: 'Complejo B', role: 'owner' },
        ],
        claimedInvitationToken: 'tok_a',
      });
    }));

    // 3B. Update collaborator existente intentando inyectar comp_b junto con comp_a
    const exDb = testEnv.authenticatedContext('uid_existing', { email: 'ex@jogo.test', email_verified: true }).firestore();
    await assertFails(runTransaction(exDb, async (tx) => {
      tx.update(doc(exDb, 'saasInvitations', 'tok_a'), {
        status: 'claimed',
        claimedByUid: 'uid_existing',
        claimedByEmail: '',
        claimedAt: serverTimestamp(),
      });
      tx.update(doc(exDb, 'collaborators', 'uid_existing'), {
        complexIds: ['comp_prev', 'comp_a', 'comp_b'],
        memberships: [
          { complexId: 'comp_prev', complexName: 'Previo', role: 'staff' },
          { complexId: 'comp_a', complexName: 'Complejo A', role: 'owner' },
          { complexId: 'comp_b', complexName: 'Complejo B', role: 'owner' },
        ],
        activeComplexId: 'comp_a',
        claimedInvitationToken: 'tok_a',
        updatedAt: serverTimestamp(),
      });
    }));

    // 3C. Member invite en comp_a intentando agregar comp_b en collaborators
    await assertSucceeds(setDoc(doc(exDb, 'complejos', 'comp_a', 'members', 'uid_existing'), {
      uid: 'uid_existing',
      role: 'staff',
      inviteToken: 'mem_a',
      joinedAt: serverTimestamp(),
    }));
    await assertFails(updateDoc(doc(exDb, 'collaborators', 'uid_existing'), {
      complexIds: ['comp_prev', 'comp_a', 'comp_b'],
      memberships: [
        { complexId: 'comp_prev', complexName: 'Previo', role: 'staff' },
        { complexId: 'comp_a', complexName: 'Complejo A', role: 'staff' },
      ],
      activeComplexId: 'comp_a',
      claimedMemberInviteToken: 'mem_a',
      claimedMemberComplexId: 'comp_a',
      updatedAt: serverTimestamp(),
    }));
  });

  await t.test('4. Un colaborador no puede modificar arbitrariamente sus roles', async () => {
    await seedDocs([
      ['complejos/comp_a', { id: 'comp_a', name: 'Complejo A', clientStatus: 'active', ownerUid: 'owner_a' }],
      ['complejos/comp_b', { id: 'comp_b', name: 'Complejo B', clientStatus: 'active', ownerUid: 'owner_b' }],
      ['complejos/comp_a/members/uid_staff', { uid: 'uid_staff', role: 'staff' }],
      ['collaborators/uid_staff', {
        uid: 'uid_staff',
        email: 'staff@jogo.test',
        activeComplexId: 'comp_a',
        complexIds: ['comp_a', 'comp_b'],
        memberships: [
          { complexId: 'comp_a', complexName: 'Complejo A', role: 'staff' },
          { complexId: 'comp_b', complexName: 'Complejo B', role: 'staff' },
        ],
      }],
    ]);

    const staffDb = testEnv.authenticatedContext('uid_staff').firestore();

    // No puede escalarse el rol en collaborators
    await assertFails(updateDoc(doc(staffDb, 'collaborators', 'uid_staff'), {
      memberships: [
        { complexId: 'comp_a', complexName: 'Complejo A', role: 'owner' },
        { complexId: 'comp_b', complexName: 'Complejo B', role: 'staff' },
      ],
    }));

    // No puede agregarse un tercer complejo vía self-update
    await assertFails(updateDoc(doc(staffDb, 'collaborators', 'uid_staff'), {
      complexIds: ['comp_a', 'comp_b', 'comp_c'],
    }));

    // No puede escalarse su rol en complejos/comp_a/members/{uid}
    await assertFails(updateDoc(doc(staffDb, 'complejos', 'comp_a', 'members', 'uid_staff'), {
      role: 'owner',
    }));

    // Sí puede cambiar activeComplexId dentro de sus complejos autorizados o podar un complejo revocado
    await assertSucceeds(updateDoc(doc(staffDb, 'collaborators', 'uid_staff'), {
      activeComplexId: 'comp_b',
    }));
    await assertSucceeds(updateDoc(doc(staffDb, 'collaborators', 'uid_staff'), {
      complexIds: ['comp_a'],
      memberships: [{ complexId: 'comp_a', complexName: 'Complejo A', role: 'staff' }],
      activeComplexId: 'comp_a',
    }));
  });

  await t.test('5. No se puede crear un membership sin un token válido', async () => {
    await seedDocs([
      ['complejos/comp_enabled', {
        id: 'comp_enabled',
        clientStatus: 'active',
        ownerUid: 'owner_1',
        memberInviteEnabled: true,
        memberInviteToken: 'real_token_123',
      }],
      ['complejos/comp_disabled', {
        id: 'comp_disabled',
        clientStatus: 'active',
        ownerUid: 'owner_1',
        memberInviteEnabled: false,
        memberInviteToken: 'disabled_token_123',
      }],
      ['complejos/comp_paused', {
        id: 'comp_paused',
        clientStatus: 'paused',
        ownerUid: 'owner_1',
        memberInviteEnabled: true,
        memberInviteToken: 'paused_token_123',
      }],
    ]);

    const attackerDb = testEnv.authenticatedContext('uid_intruder', { email: 'intruder@jogo.test', email_verified: true }).firestore();

    // Sin inviteToken (antiguo bypass) -> RECHAZADO
    await assertFails(setDoc(doc(attackerDb, 'complejos', 'comp_enabled', 'members', 'uid_intruder'), {
      uid: 'uid_intruder',
      role: 'staff',
    }));

    // Con inviteToken vacío o incorrecto -> RECHAZADO
    await assertFails(setDoc(doc(attackerDb, 'complejos', 'comp_enabled', 'members', 'uid_intruder'), {
      uid: 'uid_intruder',
      role: 'staff',
      inviteToken: '',
    }));
    await assertFails(setDoc(doc(attackerDb, 'complejos', 'comp_enabled', 'members', 'uid_intruder'), {
      uid: 'uid_intruder',
      role: 'staff',
      inviteToken: 'wrong_token',
    }));

    // Con token correcto pero memberInviteEnabled == false -> RECHAZADO
    await assertFails(setDoc(doc(attackerDb, 'complejos', 'comp_disabled', 'members', 'uid_intruder'), {
      uid: 'uid_intruder',
      role: 'staff',
      inviteToken: 'disabled_token_123',
    }));

    // Con token correcto pero complejo en estado paused -> RECHAZADO
    await assertFails(setDoc(doc(attackerDb, 'complejos', 'comp_paused', 'members', 'uid_intruder'), {
      uid: 'uid_intruder',
      role: 'staff',
      inviteToken: 'paused_token_123',
    }));

    // Con token correcto pero intentando rol owner o campos extra -> RECHAZADO
    await assertFails(setDoc(doc(attackerDb, 'complejos', 'comp_enabled', 'members', 'uid_intruder'), {
      uid: 'uid_intruder',
      role: 'owner',
      inviteToken: 'real_token_123',
    }));
  });

  await t.test('6. Un token de un complejo no permite crear membresías en otro', async () => {
    const futureExp = Timestamp.fromMillis(Date.now() + 3600_000);
    await seedDocs([
      ['complejos/comp_a', {
        id: 'comp_a',
        clientStatus: 'active',
        ownerUid: 'owner_a',
        memberInviteEnabled: true,
        memberInviteToken: 'token_only_a',
      }],
      ['complejos/comp_b', {
        id: 'comp_b',
        clientStatus: 'active',
        ownerUid: 'owner_b',
        memberInviteEnabled: true,
        memberInviteToken: 'token_only_b',
      }],
      ['saasInvitations/saas_tok_a', {
        token: 'saas_tok_a',
        complexId: 'comp_a',
        role: 'staff',
        status: 'pending',
        expiresAt: futureExp,
      }],
    ]);

    const userDb = testEnv.authenticatedContext('uid_user', { email: 'user@jogo.test', email_verified: true }).firestore();

    // Member token de comp_a usado en comp_b -> RECHAZADO
    await assertFails(setDoc(doc(userDb, 'complejos', 'comp_b', 'members', 'uid_user'), {
      uid: 'uid_user',
      role: 'staff',
      inviteToken: 'token_only_a',
    }));

    // SaaS token de comp_a usado para crear miembro en comp_b -> RECHAZADO
    await assertFails(runTransaction(userDb, async (tx) => {
      tx.update(doc(userDb, 'saasInvitations', 'saas_tok_a'), {
        status: 'claimed',
        claimedByUid: 'uid_user',
        claimedByEmail: '',
        claimedAt: serverTimestamp(),
      });
      tx.set(doc(userDb, 'complejos', 'comp_b', 'members', 'uid_user'), {
        uid: 'uid_user',
        role: 'staff',
        inviteToken: 'saas_tok_a',
      });
    }));
  });

  // =========================================================================
  // PROPIEDAD Y PRIVILEGIOS (Escenarios 7–9)
  // =========================================================================

  await t.test('7. Una invitación con rol "admin" no permite obtener privilegios de propietario', async () => {
    const futureExp = Timestamp.fromMillis(Date.now() + 3600_000);
    await seedDocs([
      ['complejos/comp_unowned', { id: 'comp_unowned', name: 'Sin Owner', clientStatus: 'active' }],
      ['complejos/comp_owned', { id: 'comp_owned', name: 'Con Owner', clientStatus: 'active', ownerUid: 'real_owner' }],
      ['complejos/comp_owned/members/other_staff', { uid: 'other_staff', role: 'staff' }],
      ['saasInvitations/tok_admin_unowned', {
        token: 'tok_admin_unowned',
        complexId: 'comp_unowned',
        role: 'admin',
        status: 'pending',
        expiresAt: futureExp,
      }],
      ['saasInvitations/tok_admin_owned', {
        token: 'tok_admin_owned',
        complexId: 'comp_owned',
        role: 'admin',
        status: 'pending',
        expiresAt: futureExp,
      }],
    ]);

    const adminInviteeDb = testEnv.authenticatedContext('uid_admin_invitee', { email: 'adm@jogo.test', email_verified: true }).firestore();

    // 7A. Intento de fijar ownerUid en complejo sin dueño usando invitación 'admin' -> RECHAZADO
    await assertFails(runTransaction(adminInviteeDb, async (tx) => {
      tx.update(doc(adminInviteeDb, 'saasInvitations', 'tok_admin_unowned'), {
        status: 'claimed',
        claimedByUid: 'uid_admin_invitee',
        claimedByEmail: 'adm@jogo.test',
        claimedAt: serverTimestamp(),
      });
      tx.set(doc(adminInviteeDb, 'collaborators', 'uid_admin_invitee'), {
        uid: 'uid_admin_invitee',
        activeComplexId: 'comp_unowned',
        complexIds: ['comp_unowned'],
        memberships: [{ complexId: 'comp_unowned', complexName: 'Sin Owner', role: 'admin' }],
        claimedInvitationToken: 'tok_admin_unowned',
      });
      tx.update(doc(adminInviteeDb, 'complejos', 'comp_unowned'), {
        ownerUid: 'uid_admin_invitee',
        claimedInvitationToken: 'tok_admin_unowned',
        updatedAt: serverTimestamp(),
      });
    }));

    // 7B. Intento de crear members/{uid} con role: 'owner' usando invitación 'admin' -> RECHAZADO
    await assertFails(runTransaction(adminInviteeDb, async (tx) => {
      tx.update(doc(adminInviteeDb, 'saasInvitations', 'tok_admin_unowned'), {
        status: 'claimed',
        claimedByUid: 'uid_admin_invitee',
        claimedByEmail: 'adm@jogo.test',
        claimedAt: serverTimestamp(),
      });
      tx.set(doc(adminInviteeDb, 'complejos', 'comp_unowned', 'members', 'uid_admin_invitee'), {
        uid: 'uid_admin_invitee',
        role: 'owner',
        inviteToken: 'tok_admin_unowned',
      });
    }));

    // 7C. Intento de escribir role: 'owner' en collaborators.memberships con invitación 'admin' -> RECHAZADO
    await assertFails(runTransaction(adminInviteeDb, async (tx) => {
      tx.update(doc(adminInviteeDb, 'saasInvitations', 'tok_admin_owned'), {
        status: 'claimed',
        claimedByUid: 'uid_admin_invitee',
        claimedByEmail: 'adm@jogo.test',
        claimedAt: serverTimestamp(),
      });
      tx.set(doc(adminInviteeDb, 'collaborators', 'uid_admin_invitee'), {
        uid: 'uid_admin_invitee',
        activeComplexId: 'comp_owned',
        complexIds: ['comp_owned'],
        memberships: [{ complexId: 'comp_owned', complexName: 'Con Owner', role: 'owner' }],
        claimedInvitationToken: 'tok_admin_owned',
      });
    }));

    // 7D. Reclamo legítimo de invitación 'admin' como miembro sin privilegios de propietario -> PERMITIDO,
    //     y luego se verifica que NO puede ejercer acciones exclusivas de owner
    await assertSucceeds(runTransaction(adminInviteeDb, async (tx) => {
      tx.update(doc(adminInviteeDb, 'saasInvitations', 'tok_admin_owned'), {
        status: 'claimed',
        claimedByUid: 'uid_admin_invitee',
        claimedByEmail: 'adm@jogo.test',
        claimedAt: serverTimestamp(),
      });
      tx.set(doc(adminInviteeDb, 'collaborators', 'uid_admin_invitee'), {
        uid: 'uid_admin_invitee',
        email: 'adm@jogo.test',
        name: 'Admin Invitado',
        activeComplexId: 'comp_owned',
        complexIds: ['comp_owned'],
        memberships: [{ complexId: 'comp_owned', complexName: 'Con Owner', role: 'admin' }],
        claimedInvitationToken: 'tok_admin_owned',
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
      tx.set(doc(adminInviteeDb, 'complejos', 'comp_owned', 'members', 'uid_admin_invitee'), {
        uid: 'uid_admin_invitee',
        email: 'adm@jogo.test',
        displayName: 'Admin Invitado',
        photoURL: null,
        role: 'staff',
        inviteToken: 'tok_admin_owned',
        joinedAt: serverTimestamp(),
      });
      tx.update(doc(adminInviteeDb, 'complejos', 'comp_owned'), {
        claimedInvitationToken: 'tok_admin_owned',
        updatedAt: serverTimestamp(),
      });
    }));

    // No tiene privilegios de propietario sobre comp_owned:
    await assertFails(updateDoc(doc(adminInviteeDb, 'complejos', 'comp_owned'), { memberInviteEnabled: true }));
    await assertFails(updateDoc(doc(adminInviteeDb, 'complejos', 'comp_owned', 'members', 'other_staff'), { role: 'manager' }));
    await assertFails(deleteDoc(doc(adminInviteeDb, 'complejos', 'comp_owned', 'members', 'other_staff')));
    await assertFails(setDoc(doc(adminInviteeDb, 'saasInvitations', 'forged_by_admin'), {
      token: 'forged_by_admin',
      complexId: 'comp_owned',
      role: 'owner',
      status: 'pending',
    }));
  });

  await t.test('8. Un usuario no puede reclamar como propietario un complejo que ya tiene otro propietario', async () => {
    const futureExp = Timestamp.fromMillis(Date.now() + 3600_000);
    await seedDocs([
      ['complejos/comp_owned', {
        id: 'comp_owned',
        name: 'Complejo Con Dueño',
        clientStatus: 'active',
        isActivated: true,
        ownerUid: 'owner_original',
        ownerEmail: 'original@jogo.test',
      }],
      ['saasInvitations/tok_second_owner', {
        token: 'tok_second_owner',
        complexId: 'comp_owned',
        role: 'owner',
        status: 'pending',
        expiresAt: futureExp,
      }],
    ]);

    const secondUserDb = testEnv.authenticatedContext('uid_intruder', { email: 'intruder@jogo.test', email_verified: true }).firestore();

    // No puede sobrescribir ownerUid en complejos/comp_owned
    await assertFails(runTransaction(secondUserDb, async (tx) => {
      tx.update(doc(secondUserDb, 'saasInvitations', 'tok_second_owner'), {
        status: 'claimed',
        claimedByUid: 'uid_intruder',
        claimedByEmail: 'intruder@jogo.test',
        claimedAt: serverTimestamp(),
      });
      tx.update(doc(secondUserDb, 'complejos', 'comp_owned'), {
        ownerUid: 'uid_intruder',
        claimedInvitationToken: 'tok_second_owner',
        updatedAt: serverTimestamp(),
      });
    }));

    // No puede reclamar collaborator ni member como owner de comp_owned ya poseído por owner_original
    await assertFails(runTransaction(secondUserDb, async (tx) => {
      tx.update(doc(secondUserDb, 'saasInvitations', 'tok_second_owner'), {
        status: 'claimed',
        claimedByUid: 'uid_intruder',
        claimedByEmail: 'intruder@jogo.test',
        claimedAt: serverTimestamp(),
      });
      tx.set(doc(secondUserDb, 'collaborators', 'uid_intruder'), {
        uid: 'uid_intruder',
        activeComplexId: 'comp_owned',
        complexIds: ['comp_owned'],
        memberships: [{ complexId: 'comp_owned', complexName: 'Complejo Con Dueño', role: 'owner' }],
        claimedInvitationToken: 'tok_second_owner',
      });
    }));

    await assertFails(setDoc(doc(secondUserDb, 'complejos', 'comp_owned', 'members', 'uid_intruder'), {
      uid: 'uid_intruder',
      role: 'owner',
    }));
  });

  await t.test('9. Una invitación no puede modificarse para cambiar su complejo o rol durante la reclamación', async () => {
    const futureExp = Timestamp.fromMillis(Date.now() + 3600_000);
    await seedDocs([
      ['saasInvitations/tok_immut', {
        token: 'tok_immut',
        complexId: 'comp_a',
        complexName: 'Complejo A',
        role: 'staff',
        status: 'pending',
        createdAt: Timestamp.fromMillis(Date.now() - 1000),
        expiresAt: futureExp,
      }],
    ]);

    const userDb = testEnv.authenticatedContext('uid_user', { email: 'user@jogo.test', email_verified: true }).firestore();
    const invRef = doc(userDb, 'saasInvitations', 'tok_immut');

    // Cambiar complexId -> RECHAZADO
    await assertFails(updateDoc(invRef, {
      status: 'claimed',
      claimedByUid: 'uid_user',
      claimedAt: serverTimestamp(),
      complexId: 'comp_b',
    }));

    // Escalar role a owner -> RECHAZADO
    await assertFails(updateDoc(invRef, {
      status: 'claimed',
      claimedByUid: 'uid_user',
      claimedAt: serverTimestamp(),
      role: 'owner',
    }));

    // Falsificar claimedByUid -> RECHAZADO
    await assertFails(updateDoc(invRef, {
      status: 'claimed',
      claimedByUid: 'uid_other',
      claimedAt: serverTimestamp(),
    }));

    // Modificar expiresAt -> RECHAZADO
    await assertFails(updateDoc(invRef, {
      status: 'claimed',
      claimedByUid: 'uid_user',
      claimedAt: serverTimestamp(),
      expiresAt: Timestamp.fromMillis(Date.now() + 999999999),
    }));
  });

  // =========================================================================
  // AISLAMIENTO Y PERMISOS LEGÍTIMOS (Escenarios 10–13)
  // =========================================================================

  await t.test('10. Un colaborador legítimo conserva el acceso correspondiente a su complejo', async () => {
    await seedDocs([
      ['complejos/comp_a', { id: 'comp_a', name: 'Complejo A', clientStatus: 'active', ownerUid: 'uid_owner_a' }],
      ['complejos/comp_a/members/uid_owner_a', { uid: 'uid_owner_a', role: 'owner' }],
      ['complejos/comp_a/members/uid_staff_a', { uid: 'uid_staff_a', role: 'staff' }],
      ['complejos/comp_a/payment_obligations/obl_a1', { amount: 15000, status: 'pending' }],
      ['payment_obligations/top_obl_a1', { complexId: 'comp_a', amount: 15000, status: 'pending' }],
      ['bookings/bk_a1', { complexId: 'comp_a', courtId: 'c1', date: '2026-12-02' }],
      ['inventory_movements/mov_a1', { complexId: 'comp_a', productId: 'p1', quantity: 2 }],
    ]);

    const staffDb = testEnv.authenticatedContext('uid_staff_a').firestore();
    await assertSucceeds(getDoc(doc(staffDb, 'complejos', 'comp_a', 'payment_obligations', 'obl_a1')));
    await assertSucceeds(getDoc(doc(staffDb, 'payment_obligations', 'top_obl_a1')));
    await assertSucceeds(getDoc(doc(staffDb, 'bookings', 'bk_a1')));
    await assertSucceeds(getDoc(doc(staffDb, 'inventory_movements', 'mov_a1')));

    const ownerDb = testEnv.authenticatedContext('uid_owner_a').firestore();
    await assertSucceeds(updateDoc(doc(ownerDb, 'complejos', 'comp_a'), { memberInviteEnabled: true, memberInviteToken: 'tok123' }));
    await assertSucceeds(updateDoc(doc(ownerDb, 'complejos', 'comp_a', 'members', 'uid_staff_a'), { role: 'manager' }));
    await assertSucceeds(setDoc(doc(ownerDb, 'saasInvitations', 'owner_invite_1'), {
      token: 'owner_invite_1',
      complexId: 'comp_a',
      role: 'staff',
      status: 'pending',
    }));
  });

  await t.test('11. Un colaborador de un complejo no puede leer las obligaciones de otro', async () => {
    await seedDocs([
      ['complejos/comp_a', { id: 'comp_a', clientStatus: 'active', ownerUid: 'owner_a' }],
      ['complejos/comp_b', { id: 'comp_b', clientStatus: 'active', ownerUid: 'owner_b' }],
      ['complejos/comp_a/members/uid_staff_a', { uid: 'uid_staff_a', role: 'staff' }],
      ['collaborators/uid_staff_a', {
        uid: 'uid_staff_a',
        activeComplexId: 'comp_a',
        // Incluso con comp_b presente en complexIds legacy/manipulado, NO es miembro activo de comp_b
        complexIds: ['comp_a', 'comp_b'],
        memberships: [{ complexId: 'comp_a', complexName: 'Complejo A', role: 'staff' }],
      }],
      ['complejos/comp_b/payment_obligations/obl_b1', { amount: 99000, status: 'pending' }],
      ['payment_obligations/top_obl_b1', { complexId: 'comp_b', amount: 99000, status: 'pending' }],
    ]);

    const staffDb = testEnv.authenticatedContext('uid_staff_a').firestore();
    await assertFails(getDoc(doc(staffDb, 'complejos', 'comp_b', 'payment_obligations', 'obl_b1')));
    await assertFails(getDoc(doc(staffDb, 'payment_obligations', 'top_obl_b1')));
  });

  await t.test('12. Un administrador legítimo (superAdmin) conserva sus permisos', async () => {
    await seedDocs([
      ['admins/uid_superadmin', { uid: 'uid_superadmin', role: 'super_admin' }],
      ['complejos/comp_any', { id: 'comp_any', clientStatus: 'paused', ownerUid: 'owner_x' }],
      ['complejos/comp_any/payment_obligations/obl_1', { amount: 50000 }],
      ['payment_obligations/top_obl_1', { complexId: 'comp_any', amount: 50000 }],
    ]);

    const adminDb = testEnv.authenticatedContext('uid_superadmin', { email: 'erp@jogo.test', email_verified: true }).firestore();

    await assertSucceeds(setDoc(doc(adminDb, 'complejos', 'comp_created'), { id: 'comp_created', clientStatus: 'inactive' }));
    await assertSucceeds(setDoc(doc(adminDb, 'saasInvitations', 'admin_inv_1'), {
      token: 'admin_inv_1',
      complexId: 'comp_created',
      role: 'owner',
      status: 'pending',
    }));
    await assertSucceeds(getDoc(doc(adminDb, 'complejos', 'comp_any', 'payment_obligations', 'obl_1')));
    await assertSucceeds(getDoc(doc(adminDb, 'payment_obligations', 'top_obl_1')));
    await assertSucceeds(setDoc(doc(adminDb, 'complejos', 'comp_any', 'payment_obligations', 'obl_new'), { amount: 12000 }));
  });

  await t.test('13. Un usuario sin membresía activa no puede acceder a los datos protegidos', async () => {
    await seedDocs([
      ['complejos/comp_a', { id: 'comp_a', clientStatus: 'active', ownerUid: 'owner_a' }],
      ['complejos/comp_a/payment_obligations/obl_a1', { amount: 10000 }],
      ['payment_obligations/top_obl_a1', { complexId: 'comp_a', amount: 10000 }],
      ['bookings/bk_a1', { complexId: 'comp_a', courtId: 'c1' }],
      ['operations/op_a1', { complexId: 'comp_a', total: 5000 }],
      ['inventory_movements/mov_a1', { complexId: 'comp_a', productId: 'p1', quantity: 1 }],
      // Usuario expulsado: sin documento en complejos/comp_a/members, aunque aún figure en collaborators
      ['collaborators/uid_removed', {
        uid: 'uid_removed',
        activeComplexId: 'comp_a',
        complexIds: ['comp_a'],
        memberships: [{ complexId: 'comp_a', complexName: 'Complejo A', role: 'staff' }],
      }],
    ]);

    const removedDb = testEnv.authenticatedContext('uid_removed').firestore();
    await assertFails(getDoc(doc(removedDb, 'complejos', 'comp_a', 'payment_obligations', 'obl_a1')));
    await assertFails(getDoc(doc(removedDb, 'payment_obligations', 'top_obl_a1')));
    await assertFails(getDoc(doc(removedDb, 'bookings', 'bk_a1')));
    await assertFails(getDoc(doc(removedDb, 'operations', 'op_a1')));
    await assertFails(getDoc(doc(removedDb, 'inventory_movements', 'mov_a1')));
    await assertFails(setDoc(doc(removedDb, 'bookings', 'bk_forged'), { complexId: 'comp_a', courtId: 'c1' }));

    // Complejo pausado también bloquea acceso operativo
    await seedDocs([
      ['complejos/comp_paused', { id: 'comp_paused', clientStatus: 'paused', ownerUid: 'owner_p' }],
      ['complejos/comp_paused/members/uid_member_paused', { uid: 'uid_member_paused', role: 'staff' }],
      ['complejos/comp_paused/payment_obligations/obl_p', { amount: 1000 }],
      ['bookings/bk_p', { complexId: 'comp_paused' }],
    ]);
    const pausedMemberDb = testEnv.authenticatedContext('uid_member_paused').firestore();
    await assertFails(getDoc(doc(pausedMemberDb, 'complejos', 'comp_paused', 'payment_obligations', 'obl_p')));
    await assertFails(getDoc(doc(pausedMemberDb, 'bookings', 'bk_p')));
  });

  // =========================================================================
  // COMPATIBILIDAD END-TO-END CON src/lib/invitations.ts CONTRA EL EMULADOR REAL
  // =========================================================================

  await t.test('Compatibilidad flujos reales (src/lib/invitations.ts): alta de owner, invitación admin y member link producen documentos coherentes', async () => {
    const futureExp = Timestamp.fromMillis(Date.now() + 24 * 60 * 60 * 1000);
    await seedDocs([
      ['complejos/comp_new', { id: 'comp_new', name: 'Club Nuevo', clientStatus: 'inactive', isActivated: false }],
      ['complejos/comp_team', { id: 'comp_team', name: 'Club Equipo', clientStatus: 'active', ownerUid: 'owner_team', memberInviteEnabled: true, memberInviteToken: 'teamtok99' }],
      ['saasInvitations/tok_real_owner', {
        token: 'tok_real_owner',
        complexId: 'comp_new',
        complexName: 'Club Nuevo',
        role: 'owner',
        status: 'pending',
        expiresAt: futureExp,
      }],
      ['saasInvitations/tok_real_admin', {
        token: 'tok_real_admin',
        complexId: 'comp_team',
        complexName: 'Club Equipo',
        role: 'admin',
        status: 'pending',
        expiresAt: futureExp,
      }],
    ]);

    // A. Flujo real claimSaasInvitation (owner)
    const ownerDb = testEnv.authenticatedContext('real_owner_uid', { email: 'realowner@jogo.test', email_verified: true }).firestore();
    const ownerInv = loadClientInvitationsForEmulatorDb(ownerDb);
    const ownerClaimRes = await assertSucceeds(ownerInv.claimSaasInvitation(
      'tok_real_owner',
      { uid: 'real_owner_uid', email: 'realowner@jogo.test', displayName: 'Real Owner', photoURL: null },
      'tok_real_owner'
    ));
    assert.equal(ownerClaimRes.success, true);

    const ownerColab = (await getDoc(doc(ownerDb, 'collaborators', 'real_owner_uid'))).data();
    const ownerMember = (await getDoc(doc(ownerDb, 'complejos', 'comp_new', 'members', 'real_owner_uid'))).data();
    const ownerComp = (await getDoc(doc(ownerDb, 'complejos', 'comp_new'))).data();
    assert.deepEqual(ownerColab?.complexIds, ['comp_new']);
    assert.equal(ownerColab?.memberships?.[0]?.role, 'owner');
    assert.equal(ownerMember?.role, 'owner');
    assert.equal(ownerComp?.ownerUid, 'real_owner_uid');
    assert.equal(ownerComp?.clientStatus, 'trial');

    // B. Flujo real claimSaasInvitation (role: 'admin') NO asigna ownerUid ni role owner en members
    const adminDb = testEnv.authenticatedContext('real_admin_uid', { email: 'realadmin@jogo.test', email_verified: true }).firestore();
    const adminInv = loadClientInvitationsForEmulatorDb(adminDb);
    const adminClaimRes = await assertSucceeds(adminInv.claimSaasInvitation(
      'tok_real_admin',
      { uid: 'real_admin_uid', email: 'realadmin@jogo.test', displayName: 'Real Admin', photoURL: null },
      'tok_real_admin'
    ));
    assert.equal(adminClaimRes.success, true);

    const adminColab = (await getDoc(doc(adminDb, 'collaborators', 'real_admin_uid'))).data();
    const adminMember = (await getDoc(doc(adminDb, 'complejos', 'comp_team', 'members', 'real_admin_uid'))).data();
    const teamCompAfter = (await getDoc(doc(adminDb, 'complejos', 'comp_team'))).data();
    assert.deepEqual(adminColab?.complexIds, ['comp_team']);
    assert.equal(adminMember?.role, 'staff');
    assert.equal(teamCompAfter?.ownerUid, 'owner_team');

    // C. Flujo real claimSaasInvitation (member-comp_team-teamtok99) para colaborador con complejo previo
    const staffDb = testEnv.authenticatedContext('real_staff_uid', { email: 'realstaff@jogo.test', email_verified: true }).firestore();
    await seedDocs([
      ['collaborators/real_staff_uid', {
        uid: 'real_staff_uid',
        email: 'realstaff@jogo.test',
        name: 'Staff Multi',
        activeComplexId: 'comp_new',
        complexIds: ['comp_new'],
        memberships: [{ complexId: 'comp_new', complexName: 'Club Nuevo', role: 'staff' }],
      }],
    ]);
    const staffInv = loadClientInvitationsForEmulatorDb(staffDb);
    const staffClaimRes = await assertSucceeds(staffInv.claimSaasInvitation(
      'member-comp_team-teamtok99',
      { uid: 'real_staff_uid', email: 'realstaff@jogo.test', displayName: 'Staff Multi', photoURL: null }
    ));
    assert.equal(staffClaimRes.success, true);

    const staffColab = (await getDoc(doc(staffDb, 'collaborators', 'real_staff_uid'))).data();
    const staffMember = (await getDoc(doc(staffDb, 'complejos', 'comp_team', 'members', 'real_staff_uid'))).data();
    assert.deepEqual(staffColab?.complexIds, ['comp_new', 'comp_team']);
    assert.equal(staffColab?.activeComplexId, 'comp_team');
    assert.equal(staffMember?.role, 'staff');
  });

  await t.test('14. /users/{userId} exige complexId canónico y bloquea bypass vía associatedComplexIds/hiddenForComplexIds o sin complexId', async () => {
    await seedDocs([
      ['complejos/comp_a', { id: 'comp_a', name: 'Complejo A', clientStatus: 'active', ownerUid: 'uid_owner_a' }],
      ['complejos/comp_b', { id: 'comp_b', name: 'Complejo B', clientStatus: 'active', ownerUid: 'uid_owner_b' }],
      ['complejos/comp_a/members/uid_owner_a', { uid: 'uid_owner_a', role: 'owner' }],
      ['complejos/comp_b/members/uid_owner_b', { uid: 'uid_owner_b', role: 'owner' }],
      ['collaborators/uid_owner_b', {
        uid: 'uid_owner_b',
        activeComplexId: 'comp_b',
        complexIds: ['comp_b'],
        memberships: [{ complexId: 'comp_b', complexName: 'Complejo B', role: 'owner' }],
      }],
      ['users/cli_a_legacy_assoc', {
        id: 'cli_a_legacy_assoc',
        name: 'Cliente A con campo legacy',
        phone: '1122334455',
        complexId: 'comp_a',
        associatedComplexIds: ['comp_b'],
        hiddenForComplexIds: ['comp_b'],
      }],
      ['users/cli_orphan_no_complex', {
        id: 'cli_orphan_no_complex',
        name: 'Cliente huérfano sin complexId',
        phone: '1199887766',
        associatedComplexIds: ['comp_b'],
      }],
    ]);

    const ownerADb = testEnv.authenticatedContext('uid_owner_a').firestore();
    const ownerBDb = testEnv.authenticatedContext('uid_owner_b').firestore();

    // Complejo B NO puede leer, actualizar ni eliminar documento de Complejo A aunque tenga associatedComplexIds/hiddenForComplexIds
    await assertFails(getDoc(doc(ownerBDb, 'users', 'cli_a_legacy_assoc')));
    await assertFails(updateDoc(doc(ownerBDb, 'users', 'cli_a_legacy_assoc'), { name: 'Secuestrado' }));
    await assertFails(deleteDoc(doc(ownerBDb, 'users', 'cli_a_legacy_assoc')));

    // Complejo B NO puede leer ni apropiarse de documento sin complexId aunque figure en associatedComplexIds
    await assertFails(getDoc(doc(ownerBDb, 'users', 'cli_orphan_no_complex')));
    await assertFails(updateDoc(doc(ownerBDb, 'users', 'cli_orphan_no_complex'), { complexId: 'comp_b' }));

    // Complejo B NO puede crear documento spoofeando complexId de A ni sin complexId
    await assertFails(setDoc(doc(ownerBDb, 'users', 'cli_spoof_a'), {
      name: 'Spoof A',
      complexId: 'comp_a',
      associatedComplexIds: ['comp_b'],
    }));
    await assertFails(setDoc(doc(ownerBDb, 'users', 'cli_missing_cid'), {
      name: 'Sin complejo',
      associatedComplexIds: ['comp_b'],
    }));

    // Complejo A SÍ puede operar su propio cliente (incluyendo ocultarlo con hiddenForComplexIds), pero NO cambiarle complexId
    await assertSucceeds(getDoc(doc(ownerADb, 'users', 'cli_a_legacy_assoc')));
    await assertSucceeds(updateDoc(doc(ownerADb, 'users', 'cli_a_legacy_assoc'), {
      hiddenForComplexIds: ['comp_a'],
    }));
    await assertFails(updateDoc(doc(ownerADb, 'users', 'cli_a_legacy_assoc'), {
      complexId: 'comp_b',
    }));
  });

  await t.test('15. Proyecciones del módulo Usuarios (directory, stats_buckets, stats_members) exigen aislamiento multi-tenant estricto e inmutabilidad de complexId', async () => {
    await seedDocs([
      ['complejos/comp_a', { id: 'comp_a', name: 'Complejo A', clientStatus: 'active', ownerUid: 'uid_owner_a' }],
      ['complejos/comp_b', { id: 'comp_b', name: 'Complejo B', clientStatus: 'active', ownerUid: 'uid_owner_b' }],
      ['complejos/comp_paused', { id: 'comp_paused', name: 'Complejo Pausado', clientStatus: 'paused', ownerUid: 'uid_owner_p' }],
      ['complejos/comp_a/members/uid_owner_a', { uid: 'uid_owner_a', role: 'owner' }],
      ['complejos/comp_b/members/uid_owner_b', { uid: 'uid_owner_b', role: 'owner' }],
      ['complejos/comp_paused/members/uid_owner_p', { uid: 'uid_owner_p', role: 'owner' }],
      ['complex_user_directory/dir_a_1', { id: 'dir_a_1', complexId: 'comp_a', name: 'Jugador A', hidden: false }],
      ['complex_user_stats_buckets/bkt_a_1', { id: 'bkt_a_1', complexId: 'comp_a', grain: 'month', periodKey: '2026-11', newUsersCount: 2 }],
      ['complex_user_stats_members/mem_a_1', { id: 'mem_a_1', complexId: 'comp_a', grain: 'month', periodKey: '2026-11', identityKey: 'phone:1155001100' }],
      ['complex_user_directory/dir_orphan', { id: 'dir_orphan', name: 'Huérfano sin complexId', hidden: false }],
      ['complex_user_stats_buckets/bkt_orphan', { id: 'bkt_orphan', grain: 'month', periodKey: '2026-11', newUsersCount: 1 }],
      ['complex_user_directory/dir_paused', { id: 'dir_paused', complexId: 'comp_paused', name: 'Jugador Pausado', hidden: false }],
      ['complex_user_stats_buckets/bkt_paused', { id: 'bkt_paused', complexId: 'comp_paused', grain: 'month', periodKey: '2026-11', newUsersCount: 1 }],
    ]);

    const ownerADb = testEnv.authenticatedContext('uid_owner_a').firestore();
    const ownerBDb = testEnv.authenticatedContext('uid_owner_b').firestore();
    const pausedDb = testEnv.authenticatedContext('uid_owner_p').firestore();

    // 1. Miembro activo de comp_a puede leer, crear, actualizar y eliminar sus propios docs en las 3 colecciones
    await assertSucceeds(getDoc(doc(ownerADb, 'complex_user_directory', 'dir_a_1')));
    await assertSucceeds(getDoc(doc(ownerADb, 'complex_user_stats_buckets', 'bkt_a_1')));
    await assertSucceeds(getDoc(doc(ownerADb, 'complex_user_stats_members', 'mem_a_1')));

    await assertSucceeds(setDoc(doc(ownerADb, 'complex_user_directory', 'dir_a_2'), {
      id: 'dir_a_2',
      complexId: 'comp_a',
      name: 'Nuevo A',
      hidden: false,
    }));
    await assertSucceeds(setDoc(doc(ownerADb, 'complex_user_stats_buckets', 'bkt_a_2'), {
      id: 'bkt_a_2',
      complexId: 'comp_a',
      grain: 'day',
      periodKey: '2026-11-17',
      newUsersCount: 1,
    }));
    await assertSucceeds(setDoc(doc(ownerADb, 'complex_user_stats_members', 'mem_a_2'), {
      id: 'mem_a_2',
      complexId: 'comp_a',
      grain: 'day',
      periodKey: '2026-11-17',
      identityKey: 'client:u2',
    }));
    await assertSucceeds(updateDoc(doc(ownerADb, 'complex_user_directory', 'dir_a_1'), { name: 'Jugador A Editado' }));
    await assertSucceeds(deleteDoc(doc(ownerADb, 'complex_user_directory', 'dir_a_2')));

    // 2. Miembro activo de comp_b NO puede leer, modificar ni eliminar proyecciones/KPIs de comp_a
    await assertFails(getDoc(doc(ownerBDb, 'complex_user_directory', 'dir_a_1')));
    await assertFails(getDoc(doc(ownerBDb, 'complex_user_stats_buckets', 'bkt_a_1')));
    await assertFails(getDoc(doc(ownerBDb, 'complex_user_stats_members', 'mem_a_1')));

    await assertFails(updateDoc(doc(ownerBDb, 'complex_user_directory', 'dir_a_1'), { name: 'Secuestrado' }));
    await assertFails(updateDoc(doc(ownerBDb, 'complex_user_stats_buckets', 'bkt_a_1'), { newUsersCount: 999 }));
    await assertFails(updateDoc(doc(ownerBDb, 'complex_user_stats_members', 'mem_a_1'), { registeredRefCount: 0 }));

    await assertFails(deleteDoc(doc(ownerBDb, 'complex_user_directory', 'dir_a_1')));
    await assertFails(deleteDoc(doc(ownerBDb, 'complex_user_stats_buckets', 'bkt_a_1')));
    await assertFails(deleteDoc(doc(ownerBDb, 'complex_user_stats_members', 'mem_a_1')));

    // 3. Bloquea spoofing de complexId y documentos huérfanos sin complexId
    await assertFails(setDoc(doc(ownerBDb, 'complex_user_directory', 'dir_spoof'), { complexId: 'comp_a', name: 'Spoof' }));
    await assertFails(setDoc(doc(ownerBDb, 'complex_user_stats_buckets', 'bkt_spoof'), { complexId: 'comp_a', newUsersCount: 5 }));
    await assertFails(setDoc(doc(ownerBDb, 'complex_user_stats_members', 'mem_spoof'), { complexId: 'comp_a', identityKey: 'x' }));

    await assertFails(setDoc(doc(ownerBDb, 'complex_user_directory', 'dir_no_cid'), { name: 'Sin complejo' }));
    await assertFails(getDoc(doc(ownerBDb, 'complex_user_directory', 'dir_orphan')));
    await assertFails(getDoc(doc(ownerBDb, 'complex_user_stats_buckets', 'bkt_orphan')));

    // 4. Inmutabilidad de complexId en update incluso para el dueño legítimo
    await assertFails(updateDoc(doc(ownerADb, 'complex_user_directory', 'dir_a_1'), { complexId: 'comp_b' }));
    await assertFails(updateDoc(doc(ownerADb, 'complex_user_stats_buckets', 'bkt_a_1'), { complexId: 'comp_b' }));
    await assertFails(updateDoc(doc(ownerADb, 'complex_user_stats_members', 'mem_a_1'), { complexId: 'comp_b' }));

    // 5. Complejo pausado bloquea lectura/escritura operativa de sus proyecciones
    await assertFails(getDoc(doc(pausedDb, 'complex_user_directory', 'dir_paused')));
    await assertFails(getDoc(doc(pausedDb, 'complex_user_stats_buckets', 'bkt_paused')));
    await assertFails(setDoc(doc(pausedDb, 'complex_user_directory', 'dir_paused_new'), { complexId: 'comp_paused', name: 'X' }));
  });

  await t.test('16. Onboarding autónomo en Producción: alta atómica con prueba de 7 días, un solo uso por cuenta y bloqueo de manipulación', async () => {
    const validEnd = Timestamp.fromMillis(Date.now() + 7 * 24 * 60 * 60 * 1000);
    const shortEnd = Timestamp.fromMillis(Date.now() + 1 * 24 * 60 * 60 * 1000);
    const abusiveEnd = Timestamp.fromMillis(Date.now() + 30 * 24 * 60 * 60 * 1000);

    const newOwnerDb = testEnv
      .authenticatedContext('uid_self_1', {
        email: 'Nuevo@Complejo.com',
        email_verified: true,
      })
      .firestore();

    // Rechaza intento de crear complejo con trial acortado (<7 días) o extendido (>7 días)
    for (const badEnd of [shortEnd, abusiveEnd]) {
      await assertFails(
        runTransaction(newOwnerDb, async (tx) => {
          tx.set(doc(newOwnerDb, 'complejos/comp_bad_trial'), {
            id: 'comp_bad_trial',
            name: 'Complejo Abusivo',
            address: 'Calle 123',
            timeZone: 'America/Argentina/Buenos_Aires',
            ownerUid: 'uid_self_1',
            ownerEmail: 'nuevo@complejo.com',
            ownerPhone: '+5491155551111',
            isActivated: true,
            activatedAt: null,
            clientStatus: 'trial',
            onboardingSource: 'self_service',
            trialStartedAt: serverTimestamp(),
            trialEndsAt: badEnd,
          });
          tx.set(doc(newOwnerDb, 'complejos/comp_bad_trial/members/uid_self_1'), {
            uid: 'uid_self_1',
            role: 'owner',
            joinedAt: serverTimestamp(),
          });
          tx.set(doc(newOwnerDb, 'collaborators/uid_self_1'), {
            uid: 'uid_self_1',
            activeComplexId: 'comp_bad_trial',
            complexIds: ['comp_bad_trial'],
            memberships: [{ complexId: 'comp_bad_trial', complexName: 'Complejo Abusivo', role: 'owner' }],
            selfServiceOnboardingConsumed: true,
            selfServiceComplexId: 'comp_bad_trial',
          });
        })
      );
    }

    // Alta atómica legítima de 7 días funciona incluso con diferencia de mayúsculas en email normalizado
    await assertSucceeds(
      runTransaction(newOwnerDb, async (tx) => {
        tx.set(doc(newOwnerDb, 'complejos/comp_self_1'), {
          id: 'comp_self_1',
          name: 'Complejo Autónomo',
          address: 'Av. Corrientes 1234',
          timeZone: 'America/Argentina/Buenos_Aires',
          ownerUid: 'uid_self_1',
          ownerEmail: 'nuevo@complejo.com',
          ownerPhone: '+5491155551111',
          isActivated: true,
          activatedAt: null,
          clientStatus: 'trial',
          onboardingSource: 'self_service',
          trialStartedAt: serverTimestamp(),
          trialEndsAt: validEnd,
        });
        tx.set(doc(newOwnerDb, 'complejos/comp_self_1/members/uid_self_1'), {
          uid: 'uid_self_1',
          role: 'owner',
          joinedAt: serverTimestamp(),
        });
        tx.set(doc(newOwnerDb, 'collaborators/uid_self_1'), {
          uid: 'uid_self_1',
          email: 'nuevo@complejo.com',
          name: 'Nuevo Owner',
          activeComplexId: 'comp_self_1',
          complexIds: ['comp_self_1'],
          memberships: [{ complexId: 'comp_self_1', complexName: 'Complejo Autónomo', role: 'owner' }],
          selfServiceOnboardingConsumed: true,
          selfServiceComplexId: 'comp_self_1',
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        });
      })
    );

    // Segundo intento de onboarding por la misma cuenta es bloqueado
    await assertFails(
      runTransaction(newOwnerDb, async (tx) => {
        tx.set(doc(newOwnerDb, 'complejos/comp_self_2'), {
          id: 'comp_self_2',
          name: 'Segundo Complejo',
          address: 'Calle Falsa 123',
          timeZone: 'America/Argentina/Buenos_Aires',
          ownerUid: 'uid_self_1',
          ownerEmail: 'nuevo@complejo.com',
          ownerPhone: '+5491155551111',
          isActivated: true,
          activatedAt: null,
          clientStatus: 'trial',
          onboardingSource: 'self_service',
          trialStartedAt: serverTimestamp(),
          trialEndsAt: validEnd,
        });
        tx.set(doc(newOwnerDb, 'complejos/comp_self_2/members/uid_self_1'), {
          uid: 'uid_self_1',
          role: 'owner',
          joinedAt: serverTimestamp(),
        });
        tx.update(doc(newOwnerDb, 'collaborators/uid_self_1'), {
          uid: 'uid_self_1',
          activeComplexId: 'comp_self_2',
          complexIds: ['comp_self_1', 'comp_self_2'],
          memberships: [
            { complexId: 'comp_self_1', complexName: 'Complejo Autónomo', role: 'owner' },
            { complexId: 'comp_self_2', complexName: 'Segundo Complejo', role: 'owner' },
          ],
          selfServiceOnboardingConsumed: true,
          selfServiceComplexId: 'comp_self_2',
          updatedAt: serverTimestamp(),
        });
      })
    );
  });

  await t.test('17. Self-service Producción: integridad atómica, flags protegidos, idempotencia de servicio vs reglas y aislamiento de entorno', async () => {
    // G. Aislamiento de entorno: verificar que esta suite carga exclusivamente firestore.rules y proyecto demo-jogo-rules
    assert.equal(path.basename(RULES_PATH), 'firestore.rules');
    assert.equal(PROJECT_ID, 'demo-jogo-rules');

    const isolatedUserDb = testEnv
      .authenticatedContext('uid_self_atomic', {
        email: 'atomic@complejo.com',
        email_verified: true,
      })
      .firestore();

    // En Producción staging_testers no forma parte del modelo (default deny)
    await assertFails(getDoc(doc(isolatedUserDb, 'staging_testers/uid_self_atomic')));

    const validEnd = Timestamp.fromMillis(Date.now() + 7 * 24 * 60 * 60 * 1000);

    // E. Integridad atómica: complejo self_service SIN member/{uid} debe ser rechazado
    await assertFails(
      runTransaction(isolatedUserDb, async (tx) => {
        tx.set(doc(isolatedUserDb, 'complejos/comp_no_member'), {
          id: 'comp_no_member',
          name: 'Sin Member',
          address: 'Calle 1',
          timeZone: 'America/Argentina/Buenos_Aires',
          ownerUid: 'uid_self_atomic',
          ownerEmail: 'atomic@complejo.com',
          ownerPhone: '+5491155551111',
          isActivated: true,
          activatedAt: null,
          clientStatus: 'trial',
          onboardingSource: 'self_service',
          trialStartedAt: serverTimestamp(),
          trialEndsAt: validEnd,
        });
        tx.set(doc(isolatedUserDb, 'collaborators/uid_self_atomic'), {
          uid: 'uid_self_atomic',
          activeComplexId: 'comp_no_member',
          complexIds: ['comp_no_member'],
          memberships: [{ complexId: 'comp_no_member', complexName: 'Sin Member', role: 'owner' }],
          selfServiceOnboardingConsumed: true,
          selfServiceComplexId: 'comp_no_member',
          selfServiceOperationId: 'op-missing-member',
        });
      })
    );

    // E. Integridad atómica: complejo self_service SIN collaborators/{uid} debe ser rechazado
    await assertFails(
      runTransaction(isolatedUserDb, async (tx) => {
        tx.set(doc(isolatedUserDb, 'complejos/comp_no_colab'), {
          id: 'comp_no_colab',
          name: 'Sin Collaborator',
          address: 'Calle 2',
          timeZone: 'America/Argentina/Buenos_Aires',
          ownerUid: 'uid_self_atomic',
          ownerEmail: 'atomic@complejo.com',
          ownerPhone: '+5491155551111',
          isActivated: true,
          activatedAt: null,
          clientStatus: 'trial',
          onboardingSource: 'self_service',
          trialStartedAt: serverTimestamp(),
          trialEndsAt: validEnd,
        });
        tx.set(doc(isolatedUserDb, 'complejos/comp_no_colab/members/uid_self_atomic'), {
          uid: 'uid_self_atomic',
          role: 'owner',
          joinedAt: serverTimestamp(),
        });
      })
    );

    // E. Integridad atómica: crear collaborators con flags self_service sin complejo asociado debe ser rechazado
    await assertFails(
      setDoc(doc(isolatedUserDb, 'collaborators/uid_self_atomic'), {
        uid: 'uid_self_atomic',
        activeComplexId: 'comp_ghost',
        complexIds: ['comp_ghost'],
        memberships: [{ complexId: 'comp_ghost', complexName: 'Fantasma', role: 'owner' }],
        selfServiceOnboardingConsumed: true,
        selfServiceComplexId: 'comp_ghost',
        selfServiceOperationId: 'op-ghost',
      })
    );

    // A + B + C. Flujo real del servicio createSelfServiceComplexOnboarding contra el emulador de Producción
    const emulatorAdapter = {
      createComplexDocRef: () => doc(collection(isolatedUserDb, 'complejos')),
      docRef: (...segments: string[]) =>
        doc(isolatedUserDb, ...(segments as [string, ...string[]])),
      runTransaction: <T>(fn: (tx: SelfServiceOnboardingTxLike) => Promise<T>) =>
        runTransaction(isolatedUserDb, (tx) => fn(tx as unknown as SelfServiceOnboardingTxLike)),
      serverTimestamp: () => serverTimestamp(),
      timestampFromDate: (date: Date) => Timestamp.fromDate(date),
    };

    const userObj = {
      uid: 'uid_self_atomic',
      email: 'atomic@complejo.com',
      emailVerified: true,
      displayName: 'Owner Atomic',
      photoURL: null,
    };

    const onboardingInput: ComplexOnboardingInput = {
      name: 'Complejo Servicio Real',
      country: 'Argentina',
      countryCode: 'AR',
      province: 'Buenos Aires',
      locality: 'CABA',
      address: 'Av. Santa Fe 1500',
      coordinates: null,
      locationSource: 'manual',
      timeZone: 'America/Argentina/Buenos_Aires',
      ownerName: 'Owner Atomic',
      ownerEmail: 'atomic@complejo.com',
      ownerPhone: '+5491155551111',
    };

    // A. Primera creación válida con operationId
    const firstResult = await assertSucceeds(
      createSelfServiceComplexOnboarding(userObj, onboardingInput, 'production', 'google', {
        operationId: 'op-prod-idem-001',
        resolveServerNowMs: async () => Date.now(),
        firestore: emulatorAdapter,
      })
    );
    assert.ok(firstResult.complexId);
    assert.notEqual(firstResult.alreadyCompleted, true);

    const createdColab = (await getDoc(doc(isolatedUserDb, 'collaborators/uid_self_atomic'))).data();
    const createdMember = (
      await getDoc(doc(isolatedUserDb, `complejos/${firstResult.complexId}/members/uid_self_atomic`))
    ).data();
    const createdComp = (await getDoc(doc(isolatedUserDb, `complejos/${firstResult.complexId}`))).data();

    assert.equal(createdColab?.selfServiceOnboardingConsumed, true);
    assert.equal(createdColab?.selfServiceComplexId, firstResult.complexId);
    assert.equal(createdColab?.selfServiceOperationId, 'op-prod-idem-001');
    assert.equal(createdMember?.role, 'owner');
    assert.equal(createdComp?.selfServiceOperationId, 'op-prod-idem-001');
    assert.equal(createdComp?.ownerUid, 'uid_self_atomic');

    // B (servicio). Repetición con el MISMO operationId recupera idempotente sin crear un segundo complejo
    const retrySameOp = await assertSucceeds(
      createSelfServiceComplexOnboarding(userObj, onboardingInput, 'production', 'google', {
        operationId: 'op-prod-idem-001',
        resolveServerNowMs: async () => Date.now(),
        firestore: emulatorAdapter,
      })
    );
    assert.equal(retrySameOp.complexId, firstResult.complexId);
    assert.equal(retrySameOp.alreadyCompleted, true);

    // B (reglas). Un intento directo en Firestore creando otro complejo incluso repitiendo el mismo operationId es rechazado por reglas
    await assertFails(
      runTransaction(isolatedUserDb, async (tx) => {
        tx.set(doc(isolatedUserDb, 'complejos/comp_dup_same_op'), {
          id: 'comp_dup_same_op',
          name: 'Duplicado Mismo OpId',
          address: 'Av. Santa Fe 1500',
          timeZone: 'America/Argentina/Buenos_Aires',
          ownerUid: 'uid_self_atomic',
          ownerEmail: 'atomic@complejo.com',
          ownerPhone: '+5491155551111',
          isActivated: true,
          activatedAt: null,
          clientStatus: 'trial',
          onboardingSource: 'self_service',
          selfServiceOperationId: 'op-prod-idem-001',
          trialStartedAt: serverTimestamp(),
          trialEndsAt: validEnd,
        });
        tx.set(doc(isolatedUserDb, 'complejos/comp_dup_same_op/members/uid_self_atomic'), {
          uid: 'uid_self_atomic',
          role: 'owner',
          joinedAt: serverTimestamp(),
        });
        tx.update(doc(isolatedUserDb, 'collaborators/uid_self_atomic'), {
          uid: 'uid_self_atomic',
          activeComplexId: 'comp_dup_same_op',
          complexIds: [firstResult.complexId, 'comp_dup_same_op'],
          memberships: [
            { complexId: firstResult.complexId, complexName: 'Complejo Servicio Real', role: 'owner' },
            { complexId: 'comp_dup_same_op', complexName: 'Duplicado Mismo OpId', role: 'owner' },
          ],
          selfServiceOnboardingConsumed: true,
          selfServiceComplexId: 'comp_dup_same_op',
          selfServiceOperationId: 'op-prod-idem-001',
          updatedAt: serverTimestamp(),
        });
      })
    );

    // C. Segundo onboarding con operationId diferente falla y no crea documentos adicionales
    await assert.rejects(
      () =>
        createSelfServiceComplexOnboarding(
          userObj,
          { ...onboardingInput, name: 'Segundo Complejo Bloqueado' },
          'production',
          'google',
          {
            operationId: 'op-prod-diff-002',
            resolveServerNowMs: async () => Date.now(),
            firestore: emulatorAdapter,
          }
        ),
      /ya tiene un complejo asociado/i
    );

    await testEnv.withSecurityRulesDisabled(async (ctx) => {
      const complexesAfter = await getDocs(collection(ctx.firestore(), 'complejos'));
      assert.equal(complexesAfter.docs.length, 1);
    });

    // D. Manipulación directa de los tres campos protegidos en collaborators/{uid}
    await assertFails(
      updateDoc(doc(isolatedUserDb, 'collaborators/uid_self_atomic'), {
        selfServiceOnboardingConsumed: false,
      })
    );
    await assertFails(
      updateDoc(doc(isolatedUserDb, 'collaborators/uid_self_atomic'), {
        selfServiceComplexId: 'comp_hijacked',
      })
    );
    await assertFails(
      updateDoc(doc(isolatedUserDb, 'collaborators/uid_self_atomic'), {
        selfServiceOperationId: 'op-tampered',
      })
    );
  });

  await t.test('20. Onboarding atómico de empleados (Producción): claimSaasInvitation crea members/{uid} + collaborators/{uid} con datos personales, preserva email/membresías y bloquea escalamiento de rol', async () => {
    await seedDocs([
      ['complejos/comp_emp_prod', {
        id: 'comp_emp_prod',
        name: 'Complejo Pádel Sur',
        ownerUid: 'owner_prod',
        phone: '+5491100001111',
        clientStatus: 'active',
        memberInviteEnabled: true,
        memberInviteToken: 'tok_emp_prod',
      }],
      ['collaborators/uid_emp_multi', {
        uid: 'uid_emp_multi',
        email: 'OriginalMulti@Equipo.com',
        name: 'Nombre Anterior',
        activeComplexId: 'comp_prev_prod',
        complexIds: ['comp_prev_prod'],
        memberships: [{ complexId: 'comp_prev_prod', complexName: 'Complejo Previo', role: 'owner' }],
      }],
    ]);

    // A. Nuevo empleado reclama atómicamente en runTransaction con firstName/lastName/phone
    const newEmpDb = testEnv.authenticatedContext('uid_emp_new', {
      email: 'nuevo.empleado@equipo.com',
      email_verified: true,
    }).firestore();
    const newEmpInv = loadClientInvitationsForEmulatorDb(newEmpDb);

    const claimNew = await assertSucceeds(newEmpInv.claimSaasInvitation(
      'member-comp_emp_prod-tok_emp_prod',
      { uid: 'uid_emp_new', email: 'nuevo.empleado@equipo.com', emailVerified: true, displayName: 'Lucía Fernández', photoURL: null },
      {
        requireVerifiedEmail: true,
        profile: {
          firstName: 'Lucía',
          lastName: 'Fernández',
          email: 'nuevo.empleado@equipo.com',
          phone: '+54 9 351 600-9988',
        },
      }
    ));
    assert.equal(claimNew.success, true);
    assert.equal(claimNew.role, 'staff');

    const empColab = (await getDoc(doc(newEmpDb, 'collaborators/uid_emp_new'))).data();
    const empMember = (await getDoc(doc(newEmpDb, 'complejos/comp_emp_prod/members/uid_emp_new'))).data();
    assert.equal(empColab?.firstName, 'Lucía');
    assert.equal(empColab?.lastName, 'Fernández');
    assert.equal(empColab?.phone, '+54 9 351 600-9988');
    assert.equal(empColab?.name, 'Lucía Fernández');
    assert.equal(empMember?.displayName, 'Lucía Fernández');
    assert.equal(empMember?.role, 'staff');

    // B. Empleado existente preserva email original y membresías previas
    const multiEmpDb = testEnv.authenticatedContext('uid_emp_multi', {
      email: 'originalmulti@equipo.com',
      email_verified: true,
    }).firestore();
    const multiEmpInv = loadClientInvitationsForEmulatorDb(multiEmpDb);

    await assertSucceeds(multiEmpInv.claimSaasInvitation(
      'member-comp_emp_prod-tok_emp_prod',
      { uid: 'uid_emp_multi', email: 'originalmulti@equipo.com', emailVerified: true, displayName: 'Mateo Díaz', photoURL: null },
      {
        requireVerifiedEmail: true,
        profile: {
          firstName: 'Mateo',
          lastName: 'Díaz',
          email: 'originalmulti@equipo.com',
          phone: '+5491177776666',
        },
      }
    ));
    const multiColab = (await getDoc(doc(multiEmpDb, 'collaborators/uid_emp_multi'))).data();
    assert.equal(multiColab?.email, 'OriginalMulti@Equipo.com');
    assert.deepEqual(multiColab?.complexIds, ['comp_prev_prod', 'comp_emp_prod']);
    assert.equal(multiColab?.memberships?.[0]?.role, 'owner');
    assert.equal(multiColab?.memberships?.[1]?.role, 'staff');

    // C. Rechazar intento de forjar rol 'owner' o 'manager' en member-invite y rechazo de phone en members/{uid}
    const attackerDb = testEnv.authenticatedContext('uid_emp_attacker', {
      email: 'attacker@equipo.com',
      email_verified: true,
    }).firestore();
    await assertFails(
      setDoc(doc(attackerDb, 'complejos/comp_emp_prod/members/uid_emp_attacker'), {
        uid: 'uid_emp_attacker',
        email: 'attacker@equipo.com',
        role: 'owner',
        inviteToken: 'tok_emp_prod',
      })
    );
    await assertFails(
      setDoc(doc(attackerDb, 'complejos/comp_emp_prod/members/uid_emp_attacker'), {
        uid: 'uid_emp_attacker',
        email: 'attacker@equipo.com',
        role: 'staff',
        phone: '+5491100000000',
        inviteToken: 'tok_emp_prod',
      })
    );
  });

  await t.test('21. collaborators/{uid} prohíbe auto-eliminación para proteger flags de trial y reserva delete exclusivamente a superAdmin', async () => {
    await seedDocs([
      ['admins/uid_super_del', { uid: 'uid_super_del', role: 'super_admin' }],
      ['collaborators/uid_self_del', {
        uid: 'uid_self_del',
        email: 'owner.self@jogo.test',
        activeComplexId: 'comp_self_x',
        complexIds: ['comp_self_x'],
        memberships: [{ complexId: 'comp_self_x', complexName: 'Complejo X', role: 'owner' }],
        selfServiceOnboardingConsumed: true,
        selfServiceComplexId: 'comp_self_x',
        selfServiceOperationId: 'op-keep-locked',
      }],
      ['collaborators/uid_other_del', {
        uid: 'uid_other_del',
        email: 'other.del@jogo.test',
        activeComplexId: 'comp_self_x',
        complexIds: ['comp_self_x'],
        memberships: [{ complexId: 'comp_self_x', complexName: 'Complejo X', role: 'staff' }],
      }],
    ]);

    const selfDb = testEnv.authenticatedContext('uid_self_del', {
      email: 'owner.self@jogo.test',
      email_verified: true,
    }).firestore();

    // 1. El propio usuario NO puede borrar su documento collaborators/{uid}
    await assertFails(deleteDoc(doc(selfDb, 'collaborators/uid_self_del')));
    await assertFails(deleteDoc(doc(selfDb, 'collaborators/uid_other_del')));

    // Sus flags de onboarding permanecen intactos tras el intento rechazado
    const colabAfterAttempt = (await getDoc(doc(selfDb, 'collaborators/uid_self_del'))).data();
    assert.equal(colabAfterAttempt?.selfServiceOnboardingConsumed, true);
    assert.equal(colabAfterAttempt?.selfServiceComplexId, 'comp_self_x');
    assert.equal(colabAfterAttempt?.selfServiceOperationId, 'op-keep-locked');

    // 2. superAdmin por documento admins/{uid} SÍ puede eliminar collaborators/{uid}
    const superAdminDocDb = testEnv.authenticatedContext('uid_super_del', {
      email: 'ops@jogo.test',
      email_verified: true,
    }).firestore();
    await assertSucceeds(deleteDoc(doc(superAdminDocDb, 'collaborators/uid_other_del')));

    // 3. superAdmin por correo verificado autorizado SÍ puede eliminar collaborators/{uid}
    const superAdminEmailDb = testEnv.authenticatedContext('uid_super_email', {
      email: 'aguirrecundo@gmail.com',
      email_verified: true,
    }).firestore();
    await assertSucceeds(deleteDoc(doc(superAdminEmailDb, 'collaborators/uid_self_del')));
  });

  await t.test('22. Reclamo de invitaciones (member- y saasInvitations) exige email_verified == true en reglas, bloquea escalamiento y preserva atomicidad', async () => {
    const futureExp = Timestamp.fromMillis(Date.now() + 24 * 60 * 60 * 1000);
    await seedDocs([
      ['complejos/comp_mem_auth', {
        id: 'comp_mem_auth',
        name: 'Complejo Member Auth',
        ownerUid: 'owner_mem_auth',
        clientStatus: 'active',
        memberInviteEnabled: true,
        memberInviteToken: 'tok_mem_verify',
      }],
      ['complejos/comp_saas_auth', {
        id: 'comp_saas_auth',
        name: 'Complejo SaaS Auth',
        clientStatus: 'inactive',
        isActivated: false,
      }],
      ['saasInvitations/tok_saas_verify_staff', {
        token: 'tok_saas_verify_staff',
        complexId: 'comp_mem_auth',
        complexName: 'Complejo Member Auth',
        role: 'staff',
        status: 'pending',
        expiresAt: futureExp,
      }],
      ['saasInvitations/tok_saas_verify_owner', {
        token: 'tok_saas_verify_owner',
        complexId: 'comp_saas_auth',
        complexName: 'Complejo SaaS Auth',
        role: 'owner',
        status: 'pending',
        expiresAt: futureExp,
      }],
      ['collaborators/uid_unverified_existing', {
        uid: 'uid_unverified_existing',
        email: 'unverified.ex@jogo.test',
        activeComplexId: 'comp_prev',
        complexIds: ['comp_prev'],
        memberships: [{ complexId: 'comp_prev', complexName: 'Previo', role: 'staff' }],
      }],
    ]);

    // A. Usuario con correo NO verificado (email_verified: false y sin claim) es RECHAZADO en member-
    const unverifiedContexts = [
      testEnv.authenticatedContext('uid_unver_mem_false', { email: 'unver1@jogo.test', email_verified: false }).firestore(),
      testEnv.authenticatedContext('uid_unver_mem_omitted', { email: 'unver2@jogo.test' }).firestore(),
    ];

    for (const [idx, dbCtx] of unverifiedContexts.entries()) {
      const uid = idx === 0 ? 'uid_unver_mem_false' : 'uid_unver_mem_omitted';
      await assertFails(setDoc(doc(dbCtx, `complejos/comp_mem_auth/members/${uid}`), {
        uid,
        email: `unver${idx + 1}@jogo.test`,
        role: 'staff',
        inviteToken: 'tok_mem_verify',
      }));
      await assertFails(runTransaction(dbCtx, async (tx) => {
        tx.set(doc(dbCtx, `complejos/comp_mem_auth/members/${uid}`), {
          uid,
          email: `unver${idx + 1}@jogo.test`,
          role: 'staff',
          inviteToken: 'tok_mem_verify',
        });
        tx.set(doc(dbCtx, `collaborators/${uid}`), {
          uid,
          email: `unver${idx + 1}@jogo.test`,
          activeComplexId: 'comp_mem_auth',
          complexIds: ['comp_mem_auth'],
          memberships: [{ complexId: 'comp_mem_auth', complexName: 'Complejo Member Auth', role: 'staff' }],
          claimedMemberInviteToken: 'tok_mem_verify',
          claimedMemberComplexId: 'comp_mem_auth',
        });
      }));
    }

    // Update de collaborator existente con email_verified: false también falla en member-
    const unverExistingDb = testEnv.authenticatedContext('uid_unverified_existing', {
      email: 'unverified.ex@jogo.test',
      email_verified: false,
    }).firestore();
    await assertFails(runTransaction(unverExistingDb, async (tx) => {
      tx.set(doc(unverExistingDb, 'complejos/comp_mem_auth/members/uid_unverified_existing'), {
        uid: 'uid_unverified_existing',
        email: 'unverified.ex@jogo.test',
        role: 'staff',
        inviteToken: 'tok_mem_verify',
      });
      tx.update(doc(unverExistingDb, 'collaborators/uid_unverified_existing'), {
        complexIds: ['comp_prev', 'comp_mem_auth'],
        memberships: [
          { complexId: 'comp_prev', complexName: 'Previo', role: 'staff' },
          { complexId: 'comp_mem_auth', complexName: 'Complejo Member Auth', role: 'staff' },
        ],
        activeComplexId: 'comp_mem_auth',
        claimedMemberInviteToken: 'tok_mem_verify',
        claimedMemberComplexId: 'comp_mem_auth',
        updatedAt: serverTimestamp(),
      });
    }));

    // B. Usuario con correo NO verificado es RECHAZADO en saasInvitations/{token} (update, collaborator, member y complex)
    const unverSaasDb = testEnv.authenticatedContext('uid_unver_saas', {
      email: 'unver.saas@jogo.test',
      email_verified: false,
    }).firestore();

    await assertFails(updateDoc(doc(unverSaasDb, 'saasInvitations/tok_saas_verify_staff'), {
      status: 'claimed',
      claimedByUid: 'uid_unver_saas',
      claimedByEmail: 'unver.saas@jogo.test',
      claimedAt: serverTimestamp(),
    }));

    const unverSaasInv = loadClientInvitationsForEmulatorDb(unverSaasDb);
    await assertFails(unverSaasInv.claimSaasInvitation(
      'tok_saas_verify_owner',
      { uid: 'uid_unver_saas', email: 'unver.saas@jogo.test', emailVerified: false, displayName: 'Sin Verificar', photoURL: null },
      'tok_saas_verify_owner'
    ));

    // C. Atomicidad:
    // 1) Intentar crear collaborators/{uid} de member-invite SIN members/{uid} falla
    const verifiedDb = testEnv.authenticatedContext('uid_verified_emp', {
      email: 'verificado@jogo.test',
      email_verified: true,
    }).firestore();
    await assertFails(setDoc(doc(verifiedDb, 'collaborators/uid_verified_emp'), {
      uid: 'uid_verified_emp',
      email: 'verificado@jogo.test',
      activeComplexId: 'comp_mem_auth',
      complexIds: ['comp_mem_auth'],
      memberships: [{ complexId: 'comp_mem_auth', complexName: 'Complejo Member Auth', role: 'staff' }],
      claimedMemberInviteToken: 'tok_mem_verify',
      claimedMemberComplexId: 'comp_mem_auth',
    }));

    // 2) Intentar crear collaborators/{uid} de saasInvitation SIN reclamar saasInvitations/{token} falla
    await assertFails(setDoc(doc(verifiedDb, 'collaborators/uid_verified_emp'), {
      uid: 'uid_verified_emp',
      email: 'verificado@jogo.test',
      activeComplexId: 'comp_mem_auth',
      complexIds: ['comp_mem_auth'],
      memberships: [{ complexId: 'comp_mem_auth', complexName: 'Complejo Member Auth', role: 'staff' }],
      claimedInvitationToken: 'tok_saas_verify_staff',
    }));

    // 3) Si falla la escritura de collaborators por escalamiento de rol dentro de la transacción, members/{uid} tampoco persiste (rollback atómico)
    await assertFails(runTransaction(verifiedDb, async (tx) => {
      tx.set(doc(verifiedDb, 'complejos/comp_mem_auth/members/uid_verified_emp'), {
        uid: 'uid_verified_emp',
        email: 'verificado@jogo.test',
        role: 'staff',
        inviteToken: 'tok_mem_verify',
      });
      tx.set(doc(verifiedDb, 'collaborators/uid_verified_emp'), {
        uid: 'uid_verified_emp',
        email: 'verificado@jogo.test',
        activeComplexId: 'comp_mem_auth',
        complexIds: ['comp_mem_auth'],
        memberships: [{ complexId: 'comp_mem_auth', complexName: 'Complejo Member Auth', role: 'owner' }],
        claimedMemberInviteToken: 'tok_mem_verify',
        claimedMemberComplexId: 'comp_mem_auth',
      });
    }));
    const memberAfterRollback = await getDoc(doc(verifiedDb, 'complejos/comp_mem_auth/members/uid_verified_emp'));
    assert.equal(memberAfterRollback.exists(), false);

    // 4) Escalamiento de rol directo en members/{uid} también es rechazado
    await assertFails(setDoc(doc(verifiedDb, 'complejos/comp_mem_auth/members/uid_verified_emp'), {
      uid: 'uid_verified_emp',
      email: 'verificado@jogo.test',
      role: 'manager',
      inviteToken: 'tok_mem_verify',
    }));

    // D. Con email_verified == true, ambos flujos legítimos (member- y saasInvitations) aprueban atómicamente
    const verifiedInv = loadClientInvitationsForEmulatorDb(verifiedDb);
    const memberClaimOk = await assertSucceeds(verifiedInv.claimSaasInvitation(
      'member-comp_mem_auth-tok_mem_verify',
      { uid: 'uid_verified_emp', email: 'verificado@jogo.test', emailVerified: true, displayName: 'Verificado Emp', photoURL: null },
      {
        requireVerifiedEmail: true,
        profile: {
          firstName: 'Verificado',
          lastName: 'Emp',
          email: 'verificado@jogo.test',
          phone: '+5491144445555',
        },
      }
    ));
    assert.equal(memberClaimOk.success, true);

    const verifiedOwnerDb = testEnv.authenticatedContext('uid_verified_owner', {
      email: 'verificado.owner@jogo.test',
      email_verified: true,
    }).firestore();
    const verifiedOwnerInv = loadClientInvitationsForEmulatorDb(verifiedOwnerDb);
    const saasClaimOk = await assertSucceeds(verifiedOwnerInv.claimSaasInvitation(
      'tok_saas_verify_owner',
      { uid: 'uid_verified_owner', email: 'verificado.owner@jogo.test', emailVerified: true, displayName: 'Verificado Owner', photoURL: null },
      'tok_saas_verify_owner'
    ));
    assert.equal(saasClaimOk.success, true);

    const claimedSaasColab = (await getDoc(doc(verifiedOwnerDb, 'collaborators/uid_verified_owner'))).data();
    const claimedSaasMem = (await getDoc(doc(verifiedOwnerDb, 'complejos/comp_saas_auth/members/uid_verified_owner'))).data();
    assert.equal(claimedSaasColab?.activeComplexId, 'comp_saas_auth');
    assert.equal(claimedSaasMem?.role, 'owner');
  });

  test('members/{memberUid}: staff y manager solo pueden actualizar su propio displayName y updatedAt en Producción', async () => {
    await seedDocs([
      [
        'complejos/comp_self_upd',
        {
          id: 'comp_self_upd',
          name: 'Complejo Self Update',
          ownerUid: 'uid_owner_su',
          clientStatus: 'active',
          isActivated: true,
        },
      ],
      [
        'complejos/comp_self_upd/members/uid_owner_su',
        {
          uid: 'uid_owner_su',
          email: 'owner.su@jogo.test',
          displayName: 'Owner SU',
          role: 'owner',
        },
      ],
      [
        'complejos/comp_self_upd/members/uid_staff_su',
        {
          uid: 'uid_staff_su',
          email: 'staff.su@jogo.test',
          displayName: 'Staff Inicial',
          role: 'staff',
        },
      ],
      [
        'complejos/comp_self_upd/members/uid_mgr_su',
        {
          uid: 'uid_mgr_su',
          email: 'mgr.su@jogo.test',
          displayName: 'Manager Inicial',
          role: 'manager',
        },
      ],
    ]);

    const staffDb = testEnv.authenticatedContext('uid_staff_su', {
      email: 'staff.su@jogo.test',
      email_verified: true,
    }).firestore();
    const mgrDb = testEnv.authenticatedContext('uid_mgr_su', {
      email: 'mgr.su@jogo.test',
      email_verified: true,
    }).firestore();

    // 1. staff puede actualizar su propio displayName y updatedAt
    await assertSucceeds(updateDoc(doc(staffDb, 'complejos/comp_self_upd/members/uid_staff_su'), {
      displayName: 'Staff Actualizado',
      updatedAt: serverTimestamp(),
    }));

    // 2. manager puede actualizar su propio displayName y updatedAt
    await assertSucceeds(updateDoc(doc(mgrDb, 'complejos/comp_self_upd/members/uid_mgr_su'), {
      displayName: 'Manager Actualizado',
      updatedAt: serverTimestamp(),
    }));

    // 3. No pueden modificar displayName vacío, >160 chars ni updatedAt arbitrario
    await assertFails(updateDoc(doc(staffDb, 'complejos/comp_self_upd/members/uid_staff_su'), {
      displayName: '',
      updatedAt: serverTimestamp(),
    }));
    await assertFails(updateDoc(doc(staffDb, 'complejos/comp_self_upd/members/uid_staff_su'), {
      displayName: 'A'.repeat(161),
      updatedAt: serverTimestamp(),
    }));
    await assertFails(updateDoc(doc(staffDb, 'complejos/comp_self_upd/members/uid_staff_su'), {
      displayName: 'Staff Fecha Falsa',
      updatedAt: Timestamp.fromMillis(1700000000000),
    }));

    // 4. Ninguno puede modificar su rol ni otros campos protegidos
    await assertFails(updateDoc(doc(staffDb, 'complejos/comp_self_upd/members/uid_staff_su'), {
      role: 'owner',
      updatedAt: serverTimestamp(),
    }));
    await assertFails(updateDoc(doc(staffDb, 'complejos/comp_self_upd/members/uid_mgr_su'), {
      role: 'owner',
      updatedAt: serverTimestamp(),
    }));
    await assertFails(updateDoc(doc(staffDb, 'complejos/comp_self_upd/members/uid_staff_su'), {
      displayName: 'Staff Con Email',
      email: 'hack@jogo.test',
      updatedAt: serverTimestamp(),
    }));
    await assertFails(updateDoc(doc(staffDb, 'complejos/comp_self_upd/members/uid_mgr_su'), {
      displayName: 'Manager Con Phone',
      phone: '+5491112345678',
      updatedAt: serverTimestamp(),
    }));
    await assertFails(updateDoc(doc(staffDb, 'complejos/comp_self_upd/members/uid_staff_su'), {
      inviteToken: 'otro_token',
      updatedAt: serverTimestamp(),
    }));

    // 5. Ninguno puede modificar el documento de otro integrante ni borrar
    await assertFails(updateDoc(doc(staffDb, 'complejos/comp_self_upd/members/uid_mgr_su'), {
      displayName: 'Modificado Por Staff',
      updatedAt: serverTimestamp(),
    }));
    await assertFails(updateDoc(doc(mgrDb, 'complejos/comp_self_upd/members/uid_staff_su'), {
      displayName: 'Modificado Por Manager',
      updatedAt: serverTimestamp(),
    }));
    await assertFails(deleteDoc(doc(mgrDb, 'complejos/comp_self_upd/members/uid_staff_su')));
  });

  test('member-* Producción: usuario nuevo (existsAfter), colaborador con otras membresías, rol protegido y rechazos de seguridad', async () => {
    await seedDocs([
      [
        'complejos/comp_mi_ok',
        {
          id: 'comp_mi_ok',
          name: 'Complejo Invitación OK',
          ownerUid: 'uid_mi_owner',
          clientStatus: 'active',
          isActivated: true,
          memberInviteEnabled: true,
          memberInviteToken: 'tok_mi_ok',
        },
      ],
      [
        'complejos/comp_mi_other',
        {
          id: 'comp_mi_other',
          name: 'Otro Complejo',
          ownerUid: 'uid_mi_existing',
          clientStatus: 'active',
          isActivated: true,
        },
      ],
      [
        'complejos/comp_mi_paused',
        {
          id: 'comp_mi_paused',
          name: 'Complejo Pausado',
          ownerUid: 'uid_mi_owner',
          clientStatus: 'paused',
          memberInviteEnabled: true,
          memberInviteToken: 'tok_mi_paused',
        },
      ],
      [
        'collaborators/uid_mi_existing',
        {
          uid: 'uid_mi_existing',
          email: 'existing.mi@jogo.test',
          name: 'Existente MI',
          activeComplexId: 'comp_mi_other',
          complexIds: ['comp_mi_other'],
          memberships: [
            { complexId: 'comp_mi_other', complexName: 'Otro Complejo', role: 'owner' },
          ],
        },
      ],
    ]);

    const newUserDb = testEnv.authenticatedContext('uid_mi_new', {
      email: 'new.mi@jogo.test',
      email_verified: true,
    }).firestore();

    // 1. Usuario nuevo crea atómicamente members/{uid} + collaborators/{uid}
    await assertSucceeds(runTransaction(newUserDb, async (tx) => {
      tx.set(doc(newUserDb, 'complejos/comp_mi_ok/members/uid_mi_new'), {
        uid: 'uid_mi_new',
        email: 'new.mi@jogo.test',
        displayName: 'Nuevo Miembro',
        photoURL: null,
        role: 'staff',
        inviteToken: 'tok_mi_ok',
        joinedAt: serverTimestamp(),
      });
      tx.set(doc(newUserDb, 'collaborators/uid_mi_new'), {
        uid: 'uid_mi_new',
        email: 'new.mi@jogo.test',
        name: 'Nuevo Miembro',
        firstName: 'Nuevo',
        lastName: 'Miembro',
        phone: '+5491155550000',
        activeComplexId: 'comp_mi_ok',
        complexIds: ['comp_mi_ok'],
        memberships: [
          { complexId: 'comp_mi_ok', complexName: 'Complejo Invitación OK', role: 'staff' },
        ],
        claimedMemberInviteToken: 'tok_mi_ok',
        claimedMemberComplexId: 'comp_mi_ok',
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    }));

    // 2. Usuario existente con otra membresía se incorpora preservando la anterior y actualizando perfil
    const existingDb = testEnv.authenticatedContext('uid_mi_existing', {
      email: 'existing.mi@jogo.test',
      email_verified: true,
    }).firestore();

    await assertSucceeds(runTransaction(existingDb, async (tx) => {
      tx.set(doc(existingDb, 'complejos/comp_mi_ok/members/uid_mi_existing'), {
        uid: 'uid_mi_existing',
        email: 'existing.mi@jogo.test',
        displayName: 'Existente Actualizado',
        photoURL: null,
        role: 'staff',
        inviteToken: 'tok_mi_ok',
        joinedAt: serverTimestamp(),
      });
      tx.update(doc(existingDb, 'collaborators/uid_mi_existing'), {
        name: 'Existente Actualizado',
        firstName: 'Existente',
        lastName: 'Actualizado',
        phone: '+5493514445566',
        complexIds: ['comp_mi_other', 'comp_mi_ok'],
        memberships: [
          { complexId: 'comp_mi_other', complexName: 'Otro Complejo', role: 'owner' },
          { complexId: 'comp_mi_ok', complexName: 'Complejo Invitación OK', role: 'staff' },
        ],
        activeComplexId: 'comp_mi_ok',
        claimedMemberInviteToken: 'tok_mi_ok',
        claimedMemberComplexId: 'comp_mi_ok',
        updatedAt: serverTimestamp(),
      });
    }));

    // 3. Rechaza elevar rol a manager/owner mediante enlace member-*
    const hackerDb = testEnv.authenticatedContext('uid_mi_hacker', {
      email: 'hacker.mi@jogo.test',
      email_verified: true,
    }).firestore();

    await assertFails(runTransaction(hackerDb, async (tx) => {
      tx.set(doc(hackerDb, 'complejos/comp_mi_ok/members/uid_mi_hacker'), {
        uid: 'uid_mi_hacker',
        email: 'hacker.mi@jogo.test',
        displayName: 'Hacker',
        photoURL: null,
        role: 'manager',
        inviteToken: 'tok_mi_ok',
        joinedAt: serverTimestamp(),
      });
      tx.set(doc(hackerDb, 'collaborators/uid_mi_hacker'), {
        uid: 'uid_mi_hacker',
        email: 'hacker.mi@jogo.test',
        name: 'Hacker',
        activeComplexId: 'comp_mi_ok',
        complexIds: ['comp_mi_ok'],
        memberships: [
          { complexId: 'comp_mi_ok', complexName: 'Complejo Invitación OK', role: 'manager' },
        ],
        claimedMemberInviteToken: 'tok_mi_ok',
        claimedMemberComplexId: 'comp_mi_ok',
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    }));

    // 4. Rechaza token inválido o complejo comercialmente pausado
    await assertFails(setDoc(doc(hackerDb, 'complejos/comp_mi_ok/members/uid_mi_hacker'), {
      uid: 'uid_mi_hacker',
      email: 'hacker.mi@jogo.test',
      displayName: 'Hacker',
      role: 'staff',
      inviteToken: 'tok_falso',
      joinedAt: serverTimestamp(),
    }));
    await assertFails(setDoc(doc(hackerDb, 'complejos/comp_mi_paused/members/uid_mi_hacker'), {
      uid: 'uid_mi_hacker',
      email: 'hacker.mi@jogo.test',
      displayName: 'Hacker',
      role: 'staff',
      inviteToken: 'tok_mi_paused',
      joinedAt: serverTimestamp(),
    }));

    // 5. Rechaza crear collaborators/{uid} suelto sin crear members/{uid} en la misma transacción
    await assertFails(setDoc(doc(hackerDb, 'collaborators/uid_mi_hacker'), {
      uid: 'uid_mi_hacker',
      email: 'hacker.mi@jogo.test',
      name: 'Hacker',
      activeComplexId: 'comp_mi_ok',
      complexIds: ['comp_mi_ok'],
      memberships: [
        { complexId: 'comp_mi_ok', complexName: 'Complejo Invitación OK', role: 'staff' },
      ],
      claimedMemberInviteToken: 'tok_mi_ok',
      claimedMemberComplexId: 'comp_mi_ok',
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    }));
  });

  await t.test('23. Modelo reorganizado en Producción: self-service sin ownerEmail/ownerPhone en complejos, perfil completo en collaborators (create y update) y seguridad', async () => {
    const validEnd = Timestamp.fromMillis(Date.now() + 7 * 24 * 60 * 60 * 1000);
    const ownerDb = testEnv
      .authenticatedContext('uid_reorg_new', {
        email: 'nuevo.modelo@complejo.com',
        email_verified: true,
      })
      .firestore();
    const otherDb = testEnv
      .authenticatedContext('uid_reorg_other', {
        email: 'otro@complejo.com',
        email_verified: true,
      })
      .firestore();

    // 1. Alta self-service SIN ownerEmail ni ownerPhone en complejos/{id}, con phone comercial y perfil completo en collaborators/{uid}
    await assertSucceeds(
      runTransaction(ownerDb, async (tx) => {
        tx.set(doc(ownerDb, 'complejos/comp_reorg_rules_1'), {
          id: 'comp_reorg_rules_1',
          name: 'Complejo Nuevo Modelo',
          address: 'Av. Libertad 500',
          timeZone: 'America/Argentina/Cordoba',
          phone: '+543514445566',
          ownerUid: 'uid_reorg_new',
          isActivated: true,
          activatedAt: null,
          clientStatus: 'trial',
          onboardingSource: 'self_service',
          trialStartedAt: serverTimestamp(),
          trialEndsAt: validEnd,
        });
        tx.set(doc(ownerDb, 'complejos/comp_reorg_rules_1/members/uid_reorg_new'), {
          uid: 'uid_reorg_new',
          email: 'nuevo.modelo@complejo.com',
          displayName: 'Juan Pérez',
          role: 'owner',
          joinedAt: serverTimestamp(),
        });
        tx.set(doc(ownerDb, 'collaborators/uid_reorg_new'), {
          uid: 'uid_reorg_new',
          email: 'nuevo.modelo@complejo.com',
          name: 'Juan Pérez',
          firstName: 'Juan',
          lastName: 'Pérez',
          phone: '+543516009988',
          activeComplexId: 'comp_reorg_rules_1',
          complexIds: ['comp_reorg_rules_1'],
          memberships: [{ complexId: 'comp_reorg_rules_1', complexName: 'Complejo Nuevo Modelo', role: 'owner' }],
          selfServiceOnboardingConsumed: true,
          selfServiceComplexId: 'comp_reorg_rules_1',
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        });
      })
    );

    // 2. Si ownerEmail se envía opcionalmente pero no coincide con el token, debe rechazarse
    const spoofDb = testEnv
      .authenticatedContext('uid_reorg_spoof', {
        email: 'real@complejo.com',
        email_verified: true,
      })
      .firestore();
    await assertFails(
      runTransaction(spoofDb, async (tx) => {
        tx.set(doc(spoofDb, 'complejos/comp_reorg_spoof'), {
          id: 'comp_reorg_spoof',
          name: 'Complejo Spoof',
          address: 'Calle 123',
          timeZone: 'America/Argentina/Cordoba',
          ownerUid: 'uid_reorg_spoof',
          ownerEmail: 'otro@complejo.com',
          isActivated: true,
          activatedAt: null,
          clientStatus: 'trial',
          onboardingSource: 'self_service',
          trialStartedAt: serverTimestamp(),
          trialEndsAt: validEnd,
        });
        tx.set(doc(spoofDb, 'complejos/comp_reorg_spoof/members/uid_reorg_spoof'), {
          uid: 'uid_reorg_spoof',
          role: 'owner',
          joinedAt: serverTimestamp(),
        });
        tx.set(doc(spoofDb, 'collaborators/uid_reorg_spoof'), {
          uid: 'uid_reorg_spoof',
          email: 'real@complejo.com',
          name: 'Spoof',
          activeComplexId: 'comp_reorg_spoof',
          complexIds: ['comp_reorg_spoof'],
          memberships: [{ complexId: 'comp_reorg_spoof', complexName: 'Complejo Spoof', role: 'owner' }],
          selfServiceOnboardingConsumed: true,
          selfServiceComplexId: 'comp_reorg_spoof',
        });
      })
    );

    // 3. Collaborator existente puede actualizar firstName, lastName y phone en onboarding self-service
    await testEnv.withSecurityRulesDisabled(async (ctx) => {
      await setDoc(doc(ctx.firestore(), 'collaborators/uid_reorg_existing'), {
        uid: 'uid_reorg_existing',
        email: 'existing@complejo.com',
        name: 'Ana',
        activeComplexId: '',
        complexIds: [],
        memberships: [],
      });
    });
    const existingDb = testEnv
      .authenticatedContext('uid_reorg_existing', {
        email: 'existing@complejo.com',
        email_verified: true,
      })
      .firestore();

    // Rechaza teléfono personal inválido (<7 chars)
    await assertFails(
      runTransaction(existingDb, async (tx) => {
        tx.set(doc(existingDb, 'complejos/comp_reorg_bad_phone'), {
          id: 'comp_reorg_bad_phone',
          name: 'Complejo Mal Tel',
          address: 'Av. Colón 200',
          timeZone: 'America/Argentina/Cordoba',
          ownerUid: 'uid_reorg_existing',
          isActivated: true,
          activatedAt: null,
          clientStatus: 'trial',
          onboardingSource: 'self_service',
          trialStartedAt: serverTimestamp(),
          trialEndsAt: validEnd,
        });
        tx.set(doc(existingDb, 'complejos/comp_reorg_bad_phone/members/uid_reorg_existing'), {
          uid: 'uid_reorg_existing',
          role: 'owner',
          joinedAt: serverTimestamp(),
        });
        tx.update(doc(existingDb, 'collaborators/uid_reorg_existing'), {
          uid: 'uid_reorg_existing',
          firstName: 'Ana',
          lastName: 'Ruiz',
          phone: '123',
          activeComplexId: 'comp_reorg_bad_phone',
          complexIds: ['comp_reorg_bad_phone'],
          memberships: [{ complexId: 'comp_reorg_bad_phone', complexName: 'Complejo Mal Tel', role: 'owner' }],
          selfServiceOnboardingConsumed: true,
          selfServiceComplexId: 'comp_reorg_bad_phone',
          updatedAt: serverTimestamp(),
        });
      })
    );

    // Permite update con firstName, lastName y phone válidos
    await assertSucceeds(
      runTransaction(existingDb, async (tx) => {
        tx.set(doc(existingDb, 'complejos/comp_reorg_existing_ok'), {
          id: 'comp_reorg_existing_ok',
          name: 'Complejo Existing OK',
          address: 'Av. Colón 200',
          timeZone: 'America/Argentina/Cordoba',
          phone: '+543514001122',
          ownerUid: 'uid_reorg_existing',
          isActivated: true,
          activatedAt: null,
          clientStatus: 'trial',
          onboardingSource: 'self_service',
          trialStartedAt: serverTimestamp(),
          trialEndsAt: validEnd,
        });
        tx.set(doc(existingDb, 'complejos/comp_reorg_existing_ok/members/uid_reorg_existing'), {
          uid: 'uid_reorg_existing',
          role: 'owner',
          joinedAt: serverTimestamp(),
        });
        tx.update(doc(existingDb, 'collaborators/uid_reorg_existing'), {
          uid: 'uid_reorg_existing',
          name: 'Ana Ruiz',
          firstName: 'Ana',
          lastName: 'Ruiz',
          phone: '+543516667788',
          activeComplexId: 'comp_reorg_existing_ok',
          complexIds: ['comp_reorg_existing_ok'],
          memberships: [{ complexId: 'comp_reorg_existing_ok', complexName: 'Complejo Existing OK', role: 'owner' }],
          selfServiceOnboardingConsumed: true,
          selfServiceComplexId: 'comp_reorg_existing_ok',
          updatedAt: serverTimestamp(),
        });
      })
    );

    // 4. Propio usuario puede editar su perfil personal; tercero NO puede leer ni editarlo
    await assertSucceeds(
      updateDoc(doc(ownerDb, 'collaborators/uid_reorg_new'), {
        firstName: 'Juan Carlos',
        lastName: 'Pérez',
        name: 'Juan Carlos Pérez',
        phone: '+543516001234',
        updatedAt: serverTimestamp(),
      })
    );
    await assertFails(getDoc(doc(otherDb, 'collaborators/uid_reorg_new')));
    await assertFails(
      updateDoc(doc(otherDb, 'collaborators/uid_reorg_new'), {
        firstName: 'Intruso',
        phone: '+543510000000',
      })
    );
  });

  await t.test('24. Etapa 1 endurecimiento: allow list de complejos, isCollaboratorSelfUpdate y email en onboarding', async () => {
    const validEnd = Timestamp.fromMillis(Date.now() + 7 * 24 * 60 * 60 * 1000);

    await testEnv.withSecurityRulesDisabled(async (ctx) => {
      const adminDb = ctx.firestore();
      await setDoc(doc(adminDb, 'complejos/comp_stage1_a'), {
        id: 'comp_stage1_a',
        name: 'Complejo A',
        address: 'Calle A 123',
        timeZone: 'America/Argentina/Cordoba',
        ownerUid: 'uid_stage1_member',
        isActivated: true,
        clientStatus: 'active',
      });
      await setDoc(doc(adminDb, 'complejos/comp_stage1_a/members/uid_stage1_member'), {
        uid: 'uid_stage1_member',
        role: 'owner',
      });
      await setDoc(doc(adminDb, 'complejos/comp_stage1_b'), {
        id: 'comp_stage1_b',
        name: 'Complejo B',
        address: 'Calle B 456',
        timeZone: 'America/Argentina/Cordoba',
        ownerUid: 'uid_stage1_other',
        isActivated: true,
        clientStatus: 'active',
      });
      await setDoc(doc(adminDb, 'collaborators/uid_stage1_member'), {
        uid: 'uid_stage1_member',
        email: 'member.stage1@complejo.com',
        name: 'Lucía Gómez',
        firstName: 'Lucía',
        lastName: 'Gómez',
        phone: '+543514001122',
        activeComplexId: 'comp_stage1_a',
        complexIds: ['comp_stage1_a', 'comp_stage1_revoked'],
        memberships: [
          { complexId: 'comp_stage1_a', complexName: 'Complejo A', role: 'owner' },
          { complexId: 'comp_stage1_revoked', complexName: 'Complejo Revocado', role: 'staff' },
        ],
      });
    });

    const unauthDb = testEnv.unauthenticatedContext().firestore();
    const outsiderDb = testEnv
      .authenticatedContext('uid_stage1_outsider', {
        email: 'outsider@complejo.com',
        email_verified: true,
      })
      .firestore();
    const memberDb = testEnv
      .authenticatedContext('uid_stage1_member', {
        email: 'member.stage1@complejo.com',
        email_verified: true,
      })
      .firestore();

    // 1. Usuario no autenticado no puede listar complejos
    await assertFails(getDocs(collection(unauthDb, 'complejos')));

    // 2. Usuario autenticado ajeno no puede listar complejos ni el complejo de otro
    await assertFails(getDocs(collection(outsiderDb, 'complejos')));
    await assertFails(
      getDocs(query(collection(outsiderDb, 'complejos'), where(documentId(), '==', 'comp_stage1_a')))
    );

    // 3. Miembro activo puede ejecutar el listado permitido sobre su complejo
    await assertSucceeds(
      getDocs(query(collection(memberDb, 'complejos'), where(documentId(), '==', 'comp_stage1_a')))
    );

    // 4. Usuario puede actualizar su propio perfil personal
    await assertSucceeds(
      updateDoc(doc(memberDb, 'collaborators/uid_stage1_member'), {
        firstName: 'Lucía María',
        lastName: 'Gómez',
        name: 'Lucía María Gómez',
        phone: '+543516009988',
        updatedAt: serverTimestamp(),
      })
    );

    // 5. Usuario no puede modificar su email existente
    await assertFails(
      updateDoc(doc(memberDb, 'collaborators/uid_stage1_member'), {
        email: 'otro.correo@complejo.com',
      })
    );

    // 6. Usuario no puede modificar campos fuera de la lista autorizada ni cambiar uid ya establecido
    await assertFails(
      updateDoc(doc(memberDb, 'collaborators/uid_stage1_member'), {
        role: 'superadmin',
      })
    );
    await assertFails(
      updateDoc(doc(memberDb, 'collaborators/uid_stage1_member'), {
        uid: 'uid_stage1_outsider',
      })
    );

    // 7. Usuario no puede agregarse membresías a sí mismo
    await assertFails(
      updateDoc(doc(memberDb, 'collaborators/uid_stage1_member'), {
        complexIds: ['comp_stage1_a', 'comp_stage1_revoked', 'comp_stage1_b'],
        memberships: [
          { complexId: 'comp_stage1_a', complexName: 'Complejo A', role: 'owner' },
          { complexId: 'comp_stage1_revoked', complexName: 'Complejo Revocado', role: 'staff' },
          { complexId: 'comp_stage1_b', complexName: 'Complejo B', role: 'owner' },
        ],
      })
    );

    // 8. Limpieza de membresías revocadas sigue funcionando (reducción permitida)
    await assertSucceeds(
      updateDoc(doc(memberDb, 'collaborators/uid_stage1_member'), {
        complexIds: ['comp_stage1_a'],
        memberships: [{ complexId: 'comp_stage1_a', complexName: 'Complejo A', role: 'owner' }],
        activeComplexId: 'comp_stage1_a',
        updatedAt: serverTimestamp(),
      })
    );

    // 9. Cambio de activeComplexId a un complejo perteneciente sigue funcionando
    await assertSucceeds(
      updateDoc(doc(memberDb, 'collaborators/uid_stage1_member'), {
        activeComplexId: 'comp_stage1_a',
        updatedAt: serverTimestamp(),
      })
    );

    // 10 y 11. Onboarding rechaza email incoherente en create/update inicial y permite alta sin ownerEmail/ownerPhone
    const badEmailDb = testEnv
      .authenticatedContext('uid_stage1_bademail', {
        email: 'real.s1@complejo.com',
        email_verified: true,
      })
      .firestore();
    await assertFails(
      runTransaction(badEmailDb, async (tx) => {
        tx.set(doc(badEmailDb, 'complejos/comp_stage1_bademail'), {
          id: 'comp_stage1_bademail',
          name: 'Complejo Email Malo',
          address: 'Calle 1',
          timeZone: 'America/Argentina/Cordoba',
          ownerUid: 'uid_stage1_bademail',
          isActivated: true,
          activatedAt: null,
          clientStatus: 'trial',
          onboardingSource: 'self_service',
          trialStartedAt: serverTimestamp(),
          trialEndsAt: validEnd,
        });
        tx.set(doc(badEmailDb, 'complejos/comp_stage1_bademail/members/uid_stage1_bademail'), {
          uid: 'uid_stage1_bademail',
          role: 'owner',
          joinedAt: serverTimestamp(),
        });
        tx.set(doc(badEmailDb, 'collaborators/uid_stage1_bademail'), {
          uid: 'uid_stage1_bademail',
          email: 'suplantado@complejo.com',
          name: 'Spoof',
          activeComplexId: 'comp_stage1_bademail',
          complexIds: ['comp_stage1_bademail'],
          memberships: [{ complexId: 'comp_stage1_bademail', complexName: 'Complejo Email Malo', role: 'owner' }],
          selfServiceOnboardingConsumed: true,
          selfServiceComplexId: 'comp_stage1_bademail',
        });
      })
    );

    await testEnv.withSecurityRulesDisabled(async (ctx) => {
      await setDoc(doc(ctx.firestore(), 'collaborators/uid_stage1_existing'), {
        uid: 'uid_stage1_existing',
        email: 'existente.s1@complejo.com',
        name: 'Mario',
        activeComplexId: '',
        complexIds: [],
        memberships: [],
      });
    });
    const existingDb = testEnv
      .authenticatedContext('uid_stage1_existing', {
        email: 'existente.s1@complejo.com',
        email_verified: true,
      })
      .firestore();

    // Rechaza intentar cambiar email existente en onboarding self-service
    await assertFails(
      runTransaction(existingDb, async (tx) => {
        tx.set(doc(existingDb, 'complejos/comp_stage1_exist_spoof'), {
          id: 'comp_stage1_exist_spoof',
          name: 'Complejo Exist Spoof',
          address: 'Calle 2',
          timeZone: 'America/Argentina/Cordoba',
          ownerUid: 'uid_stage1_existing',
          isActivated: true,
          activatedAt: null,
          clientStatus: 'trial',
          onboardingSource: 'self_service',
          trialStartedAt: serverTimestamp(),
          trialEndsAt: validEnd,
        });
        tx.set(doc(existingDb, 'complejos/comp_stage1_exist_spoof/members/uid_stage1_existing'), {
          uid: 'uid_stage1_existing',
          role: 'owner',
          joinedAt: serverTimestamp(),
        });
        tx.update(doc(existingDb, 'collaborators/uid_stage1_existing'), {
          uid: 'uid_stage1_existing',
          email: 'cambiado@complejo.com',
          firstName: 'Mario',
          lastName: 'Díaz',
          phone: '+543517778899',
          activeComplexId: 'comp_stage1_exist_spoof',
          complexIds: ['comp_stage1_exist_spoof'],
          memberships: [{ complexId: 'comp_stage1_exist_spoof', complexName: 'Complejo Exist Spoof', role: 'owner' }],
          selfServiceOnboardingConsumed: true,
          selfServiceComplexId: 'comp_stage1_exist_spoof',
          updatedAt: serverTimestamp(),
        });
      })
    );
  });
});



