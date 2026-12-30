import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { createRequire } from 'node:module';
import ts from 'typescript';

const ROOT_DIR = path.resolve(import.meta.dirname, '..');
const RULES_PATH = path.join(ROOT_DIR, 'firestore.rules');
const FIRESTORE_SYNC_PATH = path.join(ROOT_DIR, 'src', 'lib', 'firestoreSync.ts');
const INVITATIONS_PATH = path.join(ROOT_DIR, 'src', 'lib', 'invitations.ts');
const MOSTRADOR_PATH = path.join(ROOT_DIR, 'src', 'components', 'MostradorBottomSheet.tsx');

function readText(filePath: string): string {
  return fs.readFileSync(filePath, 'utf8');
}

function extractRuleBlock(source: string, headerPattern: RegExp): string {
  const match = headerPattern.exec(source);
  assert.ok(match && match.index !== undefined, `Expected block matching ${headerPattern} in firestore.rules`);
  const startIdx = source.indexOf('{', match.index + match[0].length - 1);
  assert.ok(startIdx >= 0, `Expected opening brace for ${headerPattern}`);
  let depth = 0;
  for (let i = startIdx; i < source.length; i++) {
    const ch = source[i];
    if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) {
        return source.slice(match.index, i + 1);
      }
    }
  }
  throw new Error(`Unclosed block for ${headerPattern}`);
}

/**
 * Compiles a TypeScript source file in memory and executes it with a stubbed
 * `firebase/firestore` and `./firebase` module so we can test the real exported
 * client functions against deterministic in-memory Firestore state.
 */
function loadModuleWithMockFirestore(
  filePath: string,
  firestoreMocks: Record<string, any>
): any {
  const tsSource = readText(filePath).replace(/\(import\.meta as any\)/g, '({ env: {} })').replace(/import\.meta/g, '({ env: {} })');
  const transpiled = ts.transpileModule(tsSource, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      esModuleInterop: true,
      allowSyntheticDefaultImports: true,
    },
    fileName: filePath,
  });

  const mod = { exports: {} as any };
  const nodeRequire = createRequire(filePath);
  const customRequire = (specifier: string) => {
    if (specifier === 'firebase/firestore') {
      return firestoreMocks;
    }
    if (specifier === './firebase' || specifier.endsWith('/firebase')) {
      return {
        db: { __mockDb: true },
        auth: { currentUser: null },
        app: {},
        FIRESTORE_DATABASE_ID: 'mock-db',
        OperationType: {},
      };
    }
    return nodeRequire(specifier);
  };

  const wrapped = new vm.Script(
    `(function (exports, require, module, __filename, __dirname) {\n${transpiled.outputText}\n})`,
    { filename: filePath }
  );
  const fn = wrapped.runInThisContext();
  fn(mod.exports, customRequire, mod, filePath, path.dirname(filePath));
  return mod.exports;
}

test('SEGURIDAD FIRESTORE RULES (VERIFICACIÓN ESTRUCTURAL ESTÁTICA — NO EMULATOR RUNTIME)', async (t) => {
  const rules = readText(RULES_PATH);

  await t.test('Escenario 1: Invitaciones restringen complexIds, memberships y activeComplexId en collaborators/{userId}', () => {
    const fnCreate =
      extractRuleBlock(rules, /function\s+isLegitimateCollaboratorClaimCreate\s*\([^)]*\)\s*\{/) +
      '\n' +
      extractRuleBlock(rules, /function\s+isLegitimateCollaboratorClaimCreateData\s*\([^)]*\)\s*\{/);
    const fnUpdate =
      extractRuleBlock(rules, /function\s+isLegitimateCollaboratorClaimUpdate\s*\([^)]*\)\s*\{/) +
      '\n' +
      extractRuleBlock(rules, /function\s+isLegitimateCollaboratorClaimUpdateData\s*\([^)]*\)\s*\{/);
    const fnMemberCreate =
      extractRuleBlock(rules, /function\s+isLegitimateMemberInviteClaimCreate\s*\([^)]*\)\s*\{/) +
      '\n' +
      extractRuleBlock(rules, /function\s+isLegitimateMemberInviteClaimCreateData\s*\([^)]*\)\s*\{/);
    const fnMemberUpdate =
      extractRuleBlock(rules, /function\s+isLegitimateMemberInviteClaimUpdate\s*\([^)]*\)\s*\{/) +
      '\n' +
      extractRuleBlock(rules, /function\s+isLegitimateMemberInviteClaimUpdateData\s*\([^)]*\)\s*\{/);
    const fnMemberAuth =
      extractRuleBlock(rules, /function\s+isMemberInviteComplexAuthorizedData\s*\([^)]*\)\s*\{/) +
      '\n' +
      extractRuleBlock(rules, /function\s+resolveMemberInviteRole\s*\([^)]*\)\s*\{/);
    const fnSelfUpdate =
      extractRuleBlock(rules, /function\s+isCollaboratorSelfUpdate\s*\([^)]*\)\s*\{/) +
      '\n' +
      extractRuleBlock(rules, /function\s+isCollaboratorSelfUpdateMembershipsValid\s*\([^)]*\)\s*\{/);

    // Claim create (saasInvitations) permite únicamente el complejo y rol de la invitación
    assert.match(fnCreate, /request\.resource\.data\.complexIds == \[targetCid\]/);
    assert.match(fnCreate, /request\.resource\.data\.activeComplexId == targetCid/);
    assert.match(fnCreate, /request\.resource\.data\.memberships\.size\(\) == 1/);
    assert.match(fnCreate, /request\.resource\.data\.memberships\[0\]\.complexId == targetCid/);
    assert.match(fnCreate, /request\.resource\.data\.memberships\[0\]\.role == expectedRole/);

    // Claim update (saasInvitations) impide inyectar complexIds o memberships arbitrarios
    assert.match(fnUpdate, /newIds\.hasAll\(existingIds\)/);
    assert.match(fnUpdate, /newIds\.hasOnly\(existingIds\.concat\(\[targetCid\]\)\)/);
    assert.match(fnUpdate, /newMem == oldMem \|\|/);
    assert.match(fnUpdate, /newMem == oldMem\.concat\(\[newMem\[oldMem\.size\(\)\]\]\)/);
    assert.match(fnUpdate, /newMem\[oldMem\.size\(\)\]\.complexId == targetCid/);
    assert.match(fnUpdate, /newMem\[oldMem\.size\(\)\]\.role == expectedRole/);

    // Claim create/update de enlace de miembros exige membresía real y prohíbe complexIds/roles arbitrarios
    assert.match(fnMemberCreate + '\n' + fnMemberAuth, /isMemberInviteComplexAuthorizedData\(compData, userId, targetCid, inviteToken\)/);
    assert.match(fnMemberCreate, /request\.resource\.data\.complexIds == \[targetCid\]/);
    assert.match(fnMemberCreate, /request\.resource\.data\.memberships\[0\]\.role == expectedRole/);

    assert.match(fnMemberUpdate + '\n' + fnMemberAuth, /isMemberInviteComplexAuthorizedData\(compData, userId, targetCid, inviteToken\)/);
    assert.match(fnMemberUpdate, /newIds\.hasOnly\(existingIds\.concat\(\[targetCid\]\)\)/);
    assert.match(fnMemberUpdate, /newMem\[oldMem\.size\(\)\]\.complexId == targetCid/);
    assert.match(fnMemberUpdate, /newMem\[oldMem\.size\(\)\]\.role == expectedRole/);

    // Self-update solo permite mantener o podar (nunca agregar complexIds o roles)
    assert.match(fnSelfUpdate, /oldIds\.hasAll\(newIds\)/);
    assert.match(fnSelfUpdate, /oldMem\.hasAll\(newMem\)/);
    assert.match(fnSelfUpdate, /claimedInvitationToken/);
    assert.match(fnSelfUpdate, /claimedMemberInviteToken/);
  });

  await t.test('Escenario 2 y 3: /complejos/{complexId}/members/{memberUid} exige inviteToken válido y restringe rol a staff (sin bypass)', () => {
    const membersMatch =
      extractRuleBlock(rules, /match\s+\/members\/\{memberUid\}\s*\{/) +
      '\n' +
      extractRuleBlock(rules, /function\s+isValidMemberInviteMemberDocCreate\s*\([^)]*\)\s*\{/);

    // Eliminado el bypass !('inviteToken' in request.resource.data)
    assert.doesNotMatch(membersMatch, /!\('inviteToken' in request\.resource\.data\)/);

    // Exige token no vacío coincidente con memberInviteToken y estado comercial activo
    assert.match(membersMatch, /isDocCommerciallyActive\(compData\)/);
    assert.match(membersMatch, /memberInviteEnabled == true/);
    assert.match(membersMatch, /memberInviteToken is string/);
    assert.match(membersMatch, /memberInviteToken\.size\(\) > 0/);
    assert.match(membersMatch, /'inviteToken' in request\.resource\.data/);
    assert.match(membersMatch, /request\.resource\.data\.inviteToken is string/);
    assert.match(membersMatch, /request\.resource\.data\.inviteToken\.size\(\) > 0/);
    assert.match(membersMatch, /isValidMemberInviteMemberDocCreate\(complexId, request\.resource\.data\.inviteToken\)/);
    assert.match(membersMatch, /compData\.memberInviteToken == inviteToken/);
    assert.match(membersMatch, /request\.resource\.data\.role == 'staff'/);
    assert.match(membersMatch, /request\.resource\.data\.uid == request\.auth\.uid/);
    assert.match(membersMatch, /request\.resource\.data\.keys\(\)\.hasAll\(\['uid', 'role', 'inviteToken'\]\)/);
    assert.match(membersMatch, /request\.resource\.data\.keys\(\)\.hasOnly\(\['uid', 'email', 'displayName', 'photoURL', 'role', 'inviteToken', 'joinedAt'\]\)/);
  });

  await t.test('Escenario 4 y 5: saasInvitations bloquea expiradas/revocadas/reclamadas e inmutabilidad de complexId, role, token y claimedByUid', () => {
    const fnExpired = extractRuleBlock(rules, /function\s+isInviteNotExpired\s*\([^)]*\)\s*\{/);
    const saasMatch = extractRuleBlock(rules, /match\s+\/saasInvitations\/\{token\}\s*\{/);
    const complexClaimFn = extractRuleBlock(rules, /function\s+isLegitimateComplexClaimUpdate\s*\([^)]*\)\s*\{/);

    // Corrige el bug !(expiresAt is timestamp) que dejaba pasar valores no-timestamp
    assert.doesNotMatch(fnExpired, /!\([^)]*expiresAt is timestamp\)/);
    assert.match(fnExpired, /invData\.expiresAt == null/);
    assert.match(fnExpired, /\(invData\.expiresAt is timestamp && request\.time < invData\.expiresAt\)/);

    // Create restringido a superAdmin o owner real del complejo (no staff)
    assert.match(saasMatch, /isComplexOwner\(request\.resource\.data\.complexId\)/);
    assert.doesNotMatch(saasMatch, /hasComplexAccess\(request\.resource\.data\.complexId\)/);

    // Update restringido a pending vigente -> claimed por request.auth.uid, campos exactos e inmutabilidad
    assert.match(saasMatch, /resource\.data\.status == 'pending'/);
    assert.match(saasMatch, /isInviteNotExpired\(resource\.data\)/);
    assert.match(saasMatch, /request\.resource\.data\.status == 'claimed'/);
    assert.match(saasMatch, /request\.resource\.data\.claimedByUid == request\.auth\.uid/);
    assert.match(saasMatch, /request\.resource\.data\.claimedAt == request\.time/);
    assert.match(saasMatch, /affectedKeys\(\)\.hasOnly\(\[\s*'status',\s*'claimedByUid',\s*'claimedByEmail',\s*'claimedAt'\s*\]\)/);
    assert.match(saasMatch, /request\.resource\.data\.complexId == resource\.data\.complexId/);
    assert.match(saasMatch, /request\.resource\.data\.token == resource\.data\.token/);
    assert.match(saasMatch, /request\.resource\.data\.role == resource\.data\.role/);
    assert.match(saasMatch, /request\.resource\.data\.createdAt == resource\.data\.createdAt/);
    assert.match(saasMatch, /request\.resource\.data\.expiresAt == resource\.data\.expiresAt/);

    // Complex claim solo permite setear ownerUid si la invitación es owner y complex no tenía ownerUid
    assert.match(complexClaimFn, /invData\.role == 'owner'/);
    assert.match(complexClaimFn, /affectedKeys\(\)\.hasOnly\(/);
  });

  await t.test('Escenario 6, 7 y 8: payment_obligations exige membresía real y estado comercial activo; preserva superAdmin y colaboradores legítimos', () => {
    const fnIsColab = extractRuleBlock(rules, /function\s+isCollaboratorOf\s*\([^)]*\)\s*\{/);
    const fnHasAccess = extractRuleBlock(rules, /function\s+hasComplexAccess\s*\([^)]*\)\s*\{/);
    const subOblMatch = extractRuleBlock(rules, /match\s+\/payment_obligations\/\{obligationId\}\s*\{/);
    const topOblStart = rules.lastIndexOf('match /payment_obligations/{obligationId}');
    const topOblMatch = rules.slice(topOblStart, rules.indexOf('}', rules.indexOf('{', topOblStart + 'match /payment_obligations/{obligationId}'.length)) + 1);

    // isCollaboratorOf exige isActiveComplexMember(complexId)
    assert.match(fnIsColab, /isActiveComplexMember\(complexId\)/);
    assert.match(fnIsColab, /isSuperAdmin\(\)/);

    // hasComplexAccess exige isActiveComplexMember(complexId) && isComplexCommerciallyActive(complexId)
    assert.match(fnHasAccess, /isActiveComplexMember\(complexId\)/);
    assert.match(fnHasAccess, /isComplexCommerciallyActive\(complexId\)/);
    assert.doesNotMatch(fnHasAccess, /isCollaboratorOf\(complexId\)/);
    assert.match(fnHasAccess, /isSuperAdmin\(\)/);

    // Subcolección complejos/{complexId}/payment_obligations exige hasComplexAccess(complexId) o isSuperAdmin()
    assert.match(subOblMatch, /allow read: if isSignedIn\(\) && \(isSuperAdmin\(\) \|\| hasComplexAccess\(complexId\)\)/);
    assert.doesNotMatch(subOblMatch, /allow read: if isSignedIn\(\) && \(isCollaboratorOf\(complexId\)/);

    // Colección raíz payment_obligations exige canAccessDocComplex(resource.data) o isSuperAdmin() (sin isCollaboratorOf)
    assert.match(topOblMatch, /isSuperAdmin\(\)/);
    assert.match(topOblMatch, /canAccessDocComplex\(resource\.data\)/);
    assert.doesNotMatch(topOblMatch, /isCollaboratorOf/);
  });

  await t.test('No reintroduce identificadores legacy prohibidos (complejoId / complexes)', () => {
    assert.doesNotMatch(rules, /complejoId/);
    assert.doesNotMatch(rules, /\/databases\/\$\(database\)\/documents\/complexes\//);
  });
});

test('CLIENTE INVITACIONES Y CONSULTAS DE INVENTARIO (EJECUCIÓN CONTRA MOCK FIRESTORE)', async (t) => {
  await t.test('Escenario 4 (cliente): validateSaasInvitation y claimSaasInvitation rechazan invitaciones expiradas, revocadas o ya reclamadas', async () => {
    const store = new Map<string, any>([
      ['saasInvitations/tok_claimed', { token: 'tok_claimed', complexId: 'comp_a', role: 'owner', status: 'claimed', expiresAt: null }],
      ['saasInvitations/tok_revoked', { token: 'tok_revoked', complexId: 'comp_a', role: 'owner', status: 'revoked', expiresAt: null }],
      ['saasInvitations/tok_expired', { token: 'tok_expired', complexId: 'comp_a', role: 'owner', status: 'pending', expiresAt: { toMillis: () => Date.now() - 60_000 } }],
      ['complejos/comp_a', { name: 'Complejo A', clientStatus: 'active' }],
    ]);

    let txWriteCount = 0;
    const firestoreMocks = {
      doc: (_db: any, ...segs: string[]) => ({ path: segs.join('/'), id: segs[segs.length - 1] }),
      collection: (_db: any, name: string) => ({ path: name }),
      query: (...args: any[]) => ({ args }),
      where: (field: string, op: string, value: any) => ({ field, op, value }),
      limit: (n: number) => ({ limit: n }),
      serverTimestamp: () => 'SERVER_TS',
      Timestamp: { fromDate: (d: Date) => ({ toMillis: () => d.getTime(), __date: d.toISOString() }) },
      getDoc: async (ref: { path: string; id: string }) => ({
        exists: () => store.has(ref.path),
        data: () => store.get(ref.path),
        id: ref.id,
      }),
      getDocs: async () => ({ empty: true, docs: [] }),
      setDoc: async () => { txWriteCount++; },
      updateDoc: async () => { txWriteCount++; },
      runTransaction: async (_db: any, cb: (tx: any) => Promise<any>) => {
        const tx = {
          get: async (ref: { path: string; id: string }) => ({
            exists: () => store.has(ref.path),
            data: () => store.get(ref.path),
            id: ref.id,
          }),
          update: () => { txWriteCount++; },
          set: () => { txWriteCount++; },
        };
        return cb(tx);
      },
    };

    const invitations = loadModuleWithMockFirestore(INVITATIONS_PATH, firestoreMocks);

    const resClaimed = await invitations.validateSaasInvitation('tok_claimed');
    assert.equal(resClaimed.valid, false);
    assert.equal(resClaimed.reason, 'claimed');

    const resRevoked = await invitations.validateSaasInvitation('tok_revoked');
    assert.equal(resRevoked.valid, false);
    assert.equal(resRevoked.reason, 'revoked');

    const resExpired = await invitations.validateSaasInvitation('tok_expired');
    assert.equal(resExpired.valid, false);
    assert.equal(resExpired.reason, 'expired');

    const mockUser = { uid: 'user_1', email: 'u1@jogo.test', displayName: 'Usuario 1', photoURL: null };
    await assert.rejects(() => invitations.claimSaasInvitation('tok_claimed', mockUser, 'tok_claimed'), /reclamada/i);
    await assert.rejects(() => invitations.claimSaasInvitation('tok_revoked', mockUser, 'tok_revoked'), /revocada/i);
    await assert.rejects(() => invitations.claimSaasInvitation('tok_expired', mockUser, 'tok_expired'), /expirado/i);
    assert.equal(txWriteCount, 0, 'No deben ejecutarse escrituras ante invitaciones inválidas');
  });

  await t.test('Escenario 1, 3 y 5 (cliente): claimSaasInvitation para member-token y saasInvitation escribe payload estrictamente acotado al complejo y rol esperados', async () => {
    const store = new Map<string, any>([
      ['complejos/comp_a', { name: 'Complejo A', clientStatus: 'active', memberInviteEnabled: true, memberInviteToken: 'secret123', ownerUid: 'owner_a' }],
      ['collaborators/uid_staff', {
        uid: 'uid_staff',
        email: 'staff@jogo.test',
        name: 'Staff',
        activeComplexId: 'comp_prev',
        complexIds: ['comp_prev'],
        memberships: [{ complexId: 'comp_prev', complexName: 'Previo', role: 'manager' }],
      }],
      ['saasInvitations/tok_valid', { token: 'tok_valid', complexId: 'comp_a', complexName: 'Complejo A', role: 'owner', status: 'pending', expiresAt: null }],
    ]);

    const writes: Array<{ op: string; path: string; payload: any }> = [];
    const firestoreMocks = {
      doc: (_db: any, ...segs: string[]) => ({ path: segs.join('/'), id: segs[segs.length - 1] }),
      collection: (_db: any, name: string) => ({ path: name }),
      query: (...args: any[]) => ({ args }),
      where: (field: string, op: string, value: any) => ({ field, op, value }),
      limit: (n: number) => ({ limit: n }),
      serverTimestamp: () => 'SERVER_TS',
      Timestamp: { fromDate: (d: Date) => ({ toMillis: () => d.getTime(), __date: d.toISOString() }) },
      getDoc: async (ref: { path: string; id: string }) => ({
        exists: () => store.has(ref.path),
        data: () => store.get(ref.path),
        id: ref.id,
      }),
      getDocs: async () => ({ empty: true, docs: [] }),
      setDoc: async (ref: { path: string }, payload: any) => {
        writes.push({ op: 'setDoc', path: ref.path, payload });
        store.set(ref.path, payload);
      },
      updateDoc: async (ref: { path: string }, payload: any) => {
        writes.push({ op: 'updateDoc', path: ref.path, payload });
        store.set(ref.path, { ...(store.get(ref.path) || {}), ...payload });
      },
      runTransaction: async (_db: any, cb: (tx: any) => Promise<any>) => {
        const tx = {
          get: async (ref: { path: string; id: string }) => ({
            exists: () => store.has(ref.path),
            data: () => store.get(ref.path),
            id: ref.id,
          }),
          update: (ref: { path: string }, payload: any) => {
            writes.push({ op: 'txUpdate', path: ref.path, payload });
          },
          set: (ref: { path: string }, payload: any) => {
            writes.push({ op: 'txSet', path: ref.path, payload });
          },
        };
        return cb(tx);
      },
    };

    const invitations = loadModuleWithMockFirestore(INVITATIONS_PATH, firestoreMocks);

    // 1. Member invite link: debe crear members/{uid} con inviteToken y role='staff', y preservar memberships previas sin alterarlas
    const memberRes = await invitations.claimSaasInvitation(
      'member-comp_a-secret123',
      { uid: 'uid_staff', email: 'staff@jogo.test', displayName: 'Staff', photoURL: null }
    );
    assert.equal(memberRes.success, true);
    assert.equal(memberRes.complexId, 'comp_a');

    const memberWrite = writes.find(w => w.path === 'complejos/comp_a/members/uid_staff');
    assert.ok(memberWrite, 'Debe crear el documento members/{uid}');
    assert.equal(memberWrite.payload.inviteToken, 'secret123');
    assert.equal(memberWrite.payload.role, 'staff');
    assert.equal(memberWrite.payload.uid, 'uid_staff');

    const colabWrite = writes.find(w => w.path === 'collaborators/uid_staff');
    assert.ok(colabWrite, 'Debe actualizar collaborators/{uid}');
    assert.deepEqual(colabWrite.payload.complexIds, ['comp_prev', 'comp_a']);
    assert.deepEqual(colabWrite.payload.memberships, [
      { complexId: 'comp_prev', complexName: 'Previo', role: 'manager' },
      { complexId: 'comp_a', complexName: 'Complejo A', role: 'staff' },
    ]);
    assert.equal(colabWrite.payload.activeComplexId, 'comp_a');

    // Re-claim sobre el mismo complejo debe dejar memberships idénticas (sin mutar entradas existentes)
    writes.length = 0;
    await invitations.claimSaasInvitation(
      'member-comp_a-secret123',
      { uid: 'uid_staff', email: 'staff@jogo.test', displayName: 'Staff', photoURL: null }
    );
    const colabReclaimWrite = writes.find(w => w.path === 'collaborators/uid_staff');
    assert.deepEqual(colabReclaimWrite?.payload.memberships, [
      { complexId: 'comp_prev', complexName: 'Previo', role: 'manager' },
      { complexId: 'comp_a', complexName: 'Complejo A', role: 'staff' },
    ]);

    // 2. SaaS invitation claim: solo modifica campos permitidos en saasInvitations
    writes.length = 0;
    await invitations.claimSaasInvitation(
      'tok_valid',
      { uid: 'uid_owner_new', email: 'owner@jogo.test', displayName: 'Owner', photoURL: null },
      'tok_valid'
    );
    const invUpdate = writes.find(w => w.op === 'txUpdate' && w.path === 'saasInvitations/tok_valid');
    assert.ok(invUpdate, 'Debe actualizar saasInvitations/{token} dentro de la transacción');
    assert.deepEqual(Object.keys(invUpdate.payload).sort(), ['claimedAt', 'claimedByEmail', 'claimedByUid', 'status']);
    assert.equal(invUpdate.payload.status, 'claimed');
    assert.equal(invUpdate.payload.claimedByUid, 'uid_owner_new');
  });

  await t.test('Escenario 9: subscribeToProductMovements filtra por complexId + productId, aísla entre complejos y subscribeToMovementsByOperation fue eliminada', () => {
    const capturedQueries: Array<{ collection: string; wheres: Array<{ field: string; op: string; value: any }> }> = [];
    const mockInventoryDocs = [
      { id: 'mov_a1', data: () => ({ complexId: 'comp_a', productId: 'prod_shared', quantity: 5, type: 'restock', createdAt: '2026-10-01T10:00:00Z' }) },
      { id: 'mov_b1', data: () => ({ complexId: 'comp_b', productId: 'prod_shared', quantity: 99, type: 'sale', createdAt: '2026-10-01T12:00:00Z' }) },
      { id: 'mov_a2', data: () => ({ complexId: 'comp_a', productId: 'prod_other', quantity: 2, type: 'sale', createdAt: '2026-10-01T11:00:00Z' }) },
    ];

    const firestoreMocks = {
      collection: (_db: any, name: string) => ({ name }),
      doc: (_db: any, ...segs: string[]) => ({ path: segs.join('/'), id: segs[segs.length - 1] }),
      where: (field: string, op: string, value: any) => ({ kind: 'where', field, op, value }),
      query: (col: { name: string }, ...constraints: any[]) => {
        const wheres = constraints
          .filter((c) => c && c.kind === 'where')
          .map(({ field, op, value }) => ({ field, op, value }));
        const extras = constraints.filter((c) => c && c.kind !== 'where');
        const q = { collection: col.name, wheres, extras };
        capturedQueries.push(q);
        return q;
      },
      onSnapshot: (q: { collection: string; wheres: Array<{ field: string; op: string; value: any }>; extras?: any[] }, onNext: (snap: any) => void) => {
        const matching = mockInventoryDocs.filter((d) => {
          const data = d.data();
          return q.wheres.every((w) => w.op === '==' && (data as any)[w.field] === w.value);
        });
        onNext({
          docs: matching,
          forEach: (cb: (d: any) => void) => matching.forEach(cb),
        });
        return () => {};
      },
      orderBy: (field: string, dir: string) => ({ kind: 'orderBy', field, dir }),
      limit: (n: number) => ({ kind: 'limit', value: n }),
      startAfter: (cursor: any) => ({ kind: 'startAfter', cursor }),
      getDoc: async () => ({ exists: () => false, data: () => undefined }),
      getDocs: async () => ({ empty: true, docs: [] }),
      setDoc: async () => {},
      updateDoc: async () => {},
      deleteDoc: async () => {},
      addDoc: async () => ({ id: 'new' }),
      writeBatch: () => ({ set: () => {}, update: () => {}, delete: () => {}, commit: async () => {} }),
      runTransaction: async () => {},
      serverTimestamp: () => 'TS',
      increment: (n: number) => n,
      deleteField: () => '__DEL__',
      Timestamp: { fromDate: (d: Date) => d, now: () => new Date() },
    };

    const firestoreSync = loadModuleWithMockFirestore(FIRESTORE_SYNC_PATH, firestoreMocks);

    // subscribeToMovementsByOperation no debe existir más (sin consumidores y sin alcance de complejo)
    assert.equal('subscribeToMovementsByOperation' in firestoreSync, false);

    // Con complexId vacío, no dispara consulta ni devuelve movimientos
    let receivedEmpty: any[] = ['stale'];
    const unsubEmpty = firestoreSync.subscribeToProductMovements('', 'prod_shared', (m: any[]) => {
      receivedEmpty = m;
    });
    assert.deepEqual(receivedEmpty, []);
    assert.equal(capturedQueries.length, 0);
    unsubEmpty();

    // Con comp_a + prod_shared, consulta por ambos filtros y no mezcla mov_b1
    let receivedA: any[] = [];
    const unsubA = firestoreSync.subscribeToProductMovements('comp_a', 'prod_shared', (m: any[]) => {
      receivedA = m;
    });
    assert.equal(capturedQueries.length, 1);
    assert.equal(capturedQueries[0].collection, 'inventory_movements');
    assert.deepEqual(capturedQueries[0].wheres, [
      { field: 'complexId', op: '==', value: 'comp_a' },
      { field: 'productId', op: '==', value: 'prod_shared' },
    ]);
    assert.equal(receivedA.length, 1);
    assert.equal(receivedA[0].id, 'mov_a1');
    assert.equal(receivedA[0].complexId, 'comp_a');
    unsubA();

    // Con comp_b + prod_shared, devuelve únicamente mov_b1
    let receivedB: any[] = [];
    const unsubB = firestoreSync.subscribeToProductMovements('comp_b', 'prod_shared', (m: any[]) => {
      receivedB = m;
    });
    assert.equal(receivedB.length, 1);
    assert.equal(receivedB[0].id, 'mov_b1');
    assert.equal(receivedB[0].complexId, 'comp_b');
    unsubB();
  });

  await t.test('Escenario 10: MostradorBottomSheet resetea estado y pasa targetId al suscribirse a movimientos de producto', () => {
    const mostradorSrc = readText(MOSTRADOR_PATH);

    assert.match(
      mostradorSrc,
      /useEffect\(\(\)\s*=>\s*\{[\s\S]*?setSelectedProduct\(null\);[\s\S]*?setProductMovements\(\[\]\);[\s\S]*?\},\s*\[targetId\]\)/,
      'MostradorBottomSheet debe limpiar selectedProduct y productMovements al cambiar targetId'
    );

    assert.match(
      mostradorSrc,
      /if\s*\(!isOpen\s*\|\|\s*!targetId\s*\|\|\s*!selectedProduct\?\.id\s*\|\|\s*!isHistoryExpanded\)\s*\{[\s\S]*?setProductMovements\(\[\]\);[\s\S]*?return;\s*\}/,
      'MostradorBottomSheet debe requerir isOpen, targetId, selectedProduct?.id e isHistoryExpanded'
    );

    assert.match(
      mostradorSrc,
      /subscribeToProductMovements\(\s*targetId,\s*selectedProduct\.id,/,
      'MostradorBottomSheet debe pasar targetId a subscribeToProductMovements'
    );

    assert.match(
      mostradorSrc,
      /\},\s*\[isOpen,\s*targetId,\s*selectedProduct\?\.id,\s*isHistoryExpanded\]\);/,
      'El efecto de movimientos debe depender de [isOpen, targetId, selectedProduct?.id, isHistoryExpanded]'
    );
  });
});
