import test, { after, before, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { createRequire } from 'node:module';
import ts from 'typescript';
import React, { act } from 'react';
import type { Root } from 'react-dom/client';
import { JSDOM } from 'jsdom';
import type { User as FirebaseUser } from 'firebase/auth';
import {
  resetAuthActionCacheForTests,
  resetRedirectConsumptionCacheForTests,
} from '../src/lib/authService';

const ROOT_DIR = path.resolve(import.meta.dirname, '..');

function makeMockUser(overrides: Partial<FirebaseUser> = {}): FirebaseUser {
  return {
    uid: 'uid-member-1',
    email: 'integrante@equipo.com',
    displayName: 'Ana López',
    photoURL: null,
    emailVerified: true,
    providerData: [{ providerId: 'password' } as any],
    reload: async () => {},
    getIdToken: async () => 'mock-token',
    ...overrides,
  } as FirebaseUser;
}

function loadInvitationsHarness(
  seed: Record<string, any> = {},
  options: { environment?: 'staging' | 'production' } = {}
) {
  const docs = new Map<string, any>(
    Object.entries(seed).map(([k, v]) => [k, structuredClone(v)])
  );
  const reads: Array<{ op: string; path: string }> = [];
  const writes: Array<{ op: string; path: string; data: any }> = [];

  const docFn = (_db: any, ...segments: string[]) => ({
    path: segments.join('/'),
    id: segments[segments.length - 1],
  });
  const colFn = (_db: any, ...segments: string[]) => ({ path: segments.join('/') });
  const makeSnap = (pathStr: string, data: any) => ({
    exists: () => data !== undefined,
    id: pathStr.split('/').pop() || '',
    data: () => (data !== undefined ? structuredClone(data) : undefined),
  });

  const firestoreMock = {
    doc: docFn,
    collection: colFn,
    query: (colRef: any, ...constraints: any[]) => ({ colRef, constraints }),
    where: (field: string, op: string, value: any) => ({ type: 'where', field, op, value }),
    limit: (n: number) => ({ type: 'limit', n }),
    serverTimestamp: () => ({ __serverTimestamp: true }),
    Timestamp: {
      fromDate: (d: Date) => ({ toMillis: () => d.getTime(), toDate: () => d }),
      fromMillis: (ms: number) => ({ toMillis: () => ms, toDate: () => new Date(ms) }),
    },
    getDoc: async (ref: any) => {
      reads.push({ op: 'getDoc', path: ref.path });
      return makeSnap(ref.path, docs.get(ref.path));
    },
    getDocs: async (q: any) => {
      reads.push({ op: 'getDocs', path: q.colRef.path });
      return { empty: true, docs: [] };
    },
    setDoc: async (ref: any, data: any) => {
      writes.push({ op: 'setDoc', path: ref.path, data: structuredClone(data) });
      docs.set(ref.path, structuredClone(data));
    },
    updateDoc: async (ref: any, data: any) => {
      writes.push({ op: 'updateDoc', path: ref.path, data: structuredClone(data) });
      const prev = docs.get(ref.path) || {};
      docs.set(ref.path, { ...prev, ...structuredClone(data) });
    },
    runTransaction: async (_db: any, fn: (tx: any) => Promise<any>) => {
      const stagedDocs = new Map<string, any>(
        Array.from(docs.entries()).map(([k, v]) => [k, structuredClone(v)])
      );
      const txReads: Array<{ op: string; path: string }> = [];
      const txWrites: Array<{ op: string; path: string; data: any }> = [];
      const tx = {
        get: async (ref: any) => {
          txReads.push({ op: 'tx.get', path: ref.path });
          return makeSnap(ref.path, docs.get(ref.path));
        },
        set: (ref: any, data: any) => {
          txWrites.push({ op: 'tx.set', path: ref.path, data: structuredClone(data) });
          stagedDocs.set(ref.path, structuredClone(data));
        },
        update: (ref: any, data: any) => {
          txWrites.push({ op: 'tx.update', path: ref.path, data: structuredClone(data) });
          const prev = stagedDocs.get(ref.path) || {};
          stagedDocs.set(ref.path, { ...prev, ...structuredClone(data) });
        },
      };
      const res = await fn(tx);
      reads.push(...txReads);
      writes.push(...txWrites);
      docs.clear();
      for (const [k, v] of stagedDocs.entries()) docs.set(k, v);
      return res;
    },
  };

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
    if (specifier === 'firebase/firestore') return firestoreMock;
    if (specifier === './firebase' || specifier.endsWith('/firebase')) {
      return {
        db: {},
        auth: { currentUser: null },
        FIREBASE_ENVIRONMENT: options.environment || 'production',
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
    if (specifier === './publicOrigin' || specifier.endsWith('/publicOrigin')) {
      const originPath = path.join(ROOT_DIR, 'src', 'lib', 'publicOrigin.ts');
      const originSource = fs.readFileSync(originPath, 'utf8');
      const originTranspiled = ts.transpileModule(originSource, {
        compilerOptions: {
          module: ts.ModuleKind.CommonJS,
          target: ts.ScriptTarget.ES2022,
          esModuleInterop: true,
          allowSyntheticDefaultImports: true,
        },
        fileName: originPath,
      });
      const originMod = { exports: {} as any };
      new vm.Script(
        `(function (exports, require, module, __filename, __dirname) {\n${originTranspiled.outputText}\n})`,
        { filename: originPath }
      ).runInThisContext()(
        originMod.exports,
        customRequire,
        originMod,
        originPath,
        path.dirname(originPath)
      );
      return originMod.exports;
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

  return {
    invitations: mod.exports as typeof import('../src/lib/invitations'),
    docs,
    reads,
    writes,
  };
}

let dom: JSDOM;
let container: HTMLDivElement;
let root: Root | null = null;
let createRootFn: typeof import('react-dom/client').createRoot;
let InviteView: typeof import('../src/components/InviteView').InviteView;
let normalizeMemberRole: typeof import('../src/components/FirebaseContext').normalizeMemberRole;
let resolveAuthorizedComplexSelection: typeof import('../src/components/FirebaseContext').resolveAuthorizedComplexSelection;

before(async () => {
  dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
    url: 'https://jogo-complejos.vercel.app/',
  });
  (globalThis as any).window = dom.window;
  (globalThis as any).document = dom.window.document;
  (globalThis as any).HTMLElement = dom.window.HTMLElement;
  (globalThis as any).localStorage = dom.window.localStorage;
  (globalThis as any).sessionStorage = dom.window.sessionStorage;
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

  const clientMod = await import('react-dom/client');
  createRootFn = clientMod.createRoot;
  InviteView = (await import('../src/components/InviteView')).InviteView;
  const fbCtx = await import('../src/components/FirebaseContext');
  normalizeMemberRole = fbCtx.normalizeMemberRole;
  resolveAuthorizedComplexSelection = fbCtx.resolveAuthorizedComplexSelection;
});

beforeEach(() => {
  dom.window.localStorage.clear();
  dom.window.sessionStorage.clear();
  resetAuthActionCacheForTests();
  resetRedirectConsumptionCacheForTests();
  if (root) {
    act(() => {
      root?.unmount();
    });
    root = null;
  }
  container = dom.window.document.createElement('div');
  dom.window.document.body.innerHTML = '';
  dom.window.document.body.appendChild(container);
  root = createRootFn(container);
});

after(() => {
  if (root) {
    act(() => {
      root?.unmount();
    });
  }
  dom.window.close();
});

test('1. Reglas de Producción: members/{memberUid} permite self-update acotado a displayName/updatedAt equivalente a Staging', () => {
  const prodRules = fs.readFileSync(path.join(ROOT_DIR, 'firestore.rules'), 'utf8');
  const stagingRules = fs.readFileSync(path.join(ROOT_DIR, 'firestore.staging.rules'), 'utf8');

  const selfUpdatePattern =
    /request\.auth\.uid == memberUid[\s\S]*?affectedKeys\(\)\.hasOnly\(\['displayName', 'updatedAt'\]\)[\s\S]*?displayName is string[\s\S]*?displayName\.size\(\) >= 1[\s\S]*?displayName\.size\(\) <= 160[\s\S]*?updatedAt == request\.time/;

  assert.equal(selfUpdatePattern.test(stagingRules), true, 'Staging debe conservar self-update acotado');
  assert.equal(selfUpdatePattern.test(prodRules), true, 'Producción debe igualar self-update acotado de Staging');

  // delete sigue restringido exclusivamente a owner/superAdmin
  assert.equal(
    /allow delete: if isSignedIn\(\) && \(isSuperAdmin\(\) \|\| isComplexOwnerRole\(complexId\)\);/.test(prodRules),
    true
  );

  // member-* en Producción y Staging mantiene role == 'staff'
  assert.equal(prodRules.includes("request.resource.data.role == 'staff'"), true);
  assert.equal(stagingRules.includes("request.resource.data.role == 'staff'"), true);
});

test('2. claimSaasInvitation (member-*): comportamiento unificado en Producción y Staging para colaborador existente', async () => {
  const existingColab = {
    uid: 'uid-existing-1',
    email: 'Existente@Equipo.com',
    firstName: 'Viejo',
    lastName: 'Apellido',
    name: 'Viejo Apellido',
    phone: '+5491100001111',
    activeComplexId: 'comp_prev',
    complexIds: ['comp_prev', 'comp_target'],
    memberships: [
      { complexId: 'comp_prev', complexName: 'Otro Complejo', role: 'owner' },
      { complexId: 'comp_target', complexName: 'Complejo Objetivo', role: 'manager' },
    ],
  };

  const prodHarness = loadInvitationsHarness(
    {
      'complejos/comp_target': {
        id: 'comp_target',
        name: 'Complejo Objetivo',
        ownerUid: 'uid-owner',
        clientStatus: 'active',
        memberInviteEnabled: true,
        memberInviteToken: 'tok_unified',
      },
      'collaborators/uid-existing-1': existingColab,
      'complejos/comp_target/members/uid-existing-1': {
        uid: 'uid-existing-1',
        email: 'Existente@Equipo.com',
        displayName: 'Viejo Apellido',
        role: 'manager',
      },
    },
    { environment: 'production' }
  );

  const stgHarness = loadInvitationsHarness(
    {
      'complejos/comp_target/member_invite_tokens/tok_unified': {
        complexId: 'comp_target',
        token: 'tok_unified',
        enabled: true,
        complexName: 'Complejo Objetivo',
      },
      'collaborators/uid-existing-1': existingColab,
      'complejos/comp_target/members/uid-existing-1': {
        uid: 'uid-existing-1',
        email: 'Existente@Equipo.com',
        displayName: 'Viejo Apellido',
        role: 'manager',
      },
    },
    { environment: 'staging' }
  );

  const user = makeMockUser({ uid: 'uid-existing-1', email: 'existente@equipo.com', emailVerified: true });
  const claimOpts = {
    requireVerifiedEmail: true,
    profile: {
      firstName: 'Lucía',
      lastName: 'Gómez',
      email: 'existente@equipo.com',
      phone: '+5493515556677',
    },
  };

  const prodRes = await prodHarness.invitations.claimSaasInvitation(
    'member-comp_target-tok_unified',
    user,
    { ...claimOpts, environment: 'production' }
  );
  const stgRes = await stgHarness.invitations.claimSaasInvitation(
    'member-comp_target-tok_unified',
    user,
    { ...claimOpts, environment: 'staging' }
  );

  assert.equal(prodRes.role, 'manager');
  assert.equal(stgRes.role, 'manager');

  for (const [label, h] of [['production', prodHarness], ['staging', stgHarness]] as const) {
    const colab = h.docs.get('collaborators/uid-existing-1');
    const member = h.docs.get('complejos/comp_target/members/uid-existing-1');
    assert.equal(colab.firstName, 'Lucía', `${label}: firstName actualizado`);
    assert.equal(colab.lastName, 'Gómez', `${label}: lastName actualizado`);
    assert.equal(colab.name, 'Lucía Gómez', `${label}: name actualizado`);
    assert.equal(colab.phone, '+5493515556677', `${label}: phone actualizado`);
    assert.equal(colab.email, 'Existente@Equipo.com', `${label}: email original preservado`);
    assert.equal(colab.memberships[0].role, 'owner', `${label}: membresía previa intacta`);
    assert.equal(colab.memberships[1].role, 'manager', `${label}: membresía target intacta`);
    assert.equal(member.displayName, 'Lucía Gómez', `${label}: displayName sincronizado`);
    assert.equal(member.role, 'manager', `${label}: rol real preservado`);
    assert.equal('phone' in member, false, `${label}: no guardar phone en members`);
  }
});

test('3. normalizeMemberRole y MembersModal: roles desconocidos, vacíos o inválidos se normalizan a staff', () => {
  assert.equal(normalizeMemberRole('owner'), 'owner');
  assert.equal(normalizeMemberRole('PROPIETARIO'), 'owner');
  assert.equal(normalizeMemberRole('manager'), 'manager');
  assert.equal(normalizeMemberRole('Encargado'), 'manager');
  assert.equal(normalizeMemberRole('staff'), 'staff');
  assert.equal(normalizeMemberRole(''), 'staff');
  assert.equal(normalizeMemberRole(undefined), 'staff');
  assert.equal(normalizeMemberRole(null), 'staff');
  assert.equal(normalizeMemberRole('superadmin'), 'staff');
  assert.equal(normalizeMemberRole('desconocido'), 'staff');

  const membersModalSrc = fs.readFileSync(path.join(ROOT_DIR, 'src', 'components', 'MembersModal.tsx'), 'utf8');
  assert.equal(membersModalSrc.includes('normalizeMemberRole(data.role)'), true);
  assert.equal(membersModalSrc.includes(": 'owner';"), false);
});

test('4. InviteView: login correo/contraseña ya verificado dispara reclamo inmediato sin esperar onAuthStateChanged', async () => {
  const verifiedUser = makeMockUser({
    uid: 'uid-fast-login',
    email: 'rapido@equipo.com',
    displayName: 'Sofía Ruiz',
    emailVerified: true,
    providerData: [{ providerId: 'password' } as any],
  });

  let claimCalledWithUid: string | null = null;
  let claimCalls = 0;

  await act(async () => {
    root!.render(
      React.createElement(InviteView, {
        token: 'member-comp_fast-tokfast1',
        isStagingOverride: false,
        firebaseOverride: {
          // Simula que FirebaseContext todavía NO emitió onAuthStateChanged
          user: null,
          collaboratorData: null,
          environmentAccessStatus: 'authorized',
          hasAccess: false,
          activeComplexId: null,
          loading: false,
          logout: async () => {},
          refreshCurrentUser: async () => verifiedUser,
        },
        authDepsOverride: {
          auth: { currentUser: null, languageCode: 'es' } as any,
          googleProvider: { setCustomParameters: () => {} } as any,
          signInWithPopupFn: async () => {
            throw new Error('unexpected popup');
          },
          signInWithRedirectFn: (async () => {}) as any,
          getRedirectResultFn: async () => null,
          createUserWithEmailAndPasswordFn: async () => {
            throw new Error('unexpected create');
          },
          signInWithEmailAndPasswordFn: async () => ({ user: verifiedUser } as any),
          sendPasswordResetEmailFn: async () => {},
          verifyPasswordResetCodeFn: async () => 'rapido@equipo.com',
          confirmPasswordResetFn: async () => {},
          applyActionCodeFn: async () => {},
          sendEmailVerificationFn: async () => {},
          updateProfileFn: async () => {},
          reloadFn: async () => {},
          signOutFn: async () => {},
          storage: dom.window.sessionStorage,
          isIframe: () => false,
          getActionOrigin: () => 'https://jogo-complejos.vercel.app',
        } as any,
        validateFnOverride: async () => ({
          valid: true,
          isMemberInvite: true,
          complexId: 'comp_fast',
          complexName: 'Complejo Rápido',
        }),
        claimFnOverride: async (_token, user) => {
          claimCalls += 1;
          claimCalledWithUid = user.uid;
          return {
            success: true,
            complexId: 'comp_fast',
            complexName: 'Complejo Rápido',
            role: 'staff',
            isMemberInvite: true,
          };
        },
        onNavigateHome: () => {},
        onSuccess: () => {},
      })
    );
  });

  // Paso 1: completar perfil personal
  const setInput = (id: string, val: string) => {
    const el = container.querySelector(id) as HTMLInputElement;
    assert.ok(el, `Falta input ${id}`);
    const setter = Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, 'value')?.set;
    setter?.call(el, val);
    el.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    el.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
  };

  await act(async () => {
    setInput('#invite-profile-firstname', 'Sofía');
    setInput('#invite-profile-lastname', 'Ruiz');
    setInput('#invite-profile-phone', '+5493514445566');
    setInput('#invite-profile-email', 'rapido@equipo.com');
  });

  await act(async () => {
    (container.querySelector('#invite-profile-firstname')?.closest('form') as HTMLFormElement)?.dispatchEvent(
      new dom.window.Event('submit', { bubbles: true, cancelable: true })
    );
  });

  // Paso 2: abrir formulario de inicio de sesión existente
  const openLoginBtn = Array.from(container.querySelectorAll('button')).find((b) =>
    /ya tengo cuenta|iniciar sesión/i.test(b.textContent || '')
  );
  assert.ok(openLoginBtn, 'Debe existir botón para iniciar sesión con cuenta existente');
  await act(async () => {
    openLoginBtn.click();
  });

  const pwInput = container.querySelector('input[type="password"]') as HTMLInputElement;
  assert.ok(pwInput, 'Debe mostrarse input de contraseña en EmailPasswordLoginForm');
  const emailInput = container.querySelector('input[type="email"]') as HTMLInputElement;
  assert.ok(emailInput, 'Debe mostrarse input de correo en EmailPasswordLoginForm');

  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, 'value')?.set;
    setter?.call(emailInput, 'rapido@equipo.com');
    emailInput.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    setter?.call(pwInput, 'Secreta123!');
    pwInput.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
  });

  await act(async () => {
    pwInput.closest('form')?.dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
    await Promise.resolve();
    await Promise.resolve();
  });

  assert.equal(claimCalls, 1, 'Debe disparar claimSaasInvitation sin esperar onAuthStateChanged');
  assert.equal(claimCalledWithUid, 'uid-fast-login');
});

test('5. Staging conserva gate estricto staging_testers y tokens pausados/inválidos nunca habilitan claim', async () => {
  const appSrc = fs.readFileSync(path.join(ROOT_DIR, 'src', 'App.tsx'), 'utf8');
  const ctxSrc = fs.readFileSync(path.join(ROOT_DIR, 'src', 'components', 'FirebaseContext.tsx'), 'utf8');
  const stagingRules = fs.readFileSync(path.join(ROOT_DIR, 'firestore.staging.rules'), 'utf8');

  assert.equal(
    appSrc.includes("APP_BRANDING.isStaging && user && environmentAccessStatus !== 'authorized'"),
    true
  );
  assert.equal(ctxSrc.includes('if (!isEnvironmentAuthorized || !user)'), true);
  assert.equal(stagingRules.includes('match /staging_testers/{testerUid}'), true);
  assert.equal(/allow\s+(?:read|get|list|write)\s*:\s*if\s+true\s*;/.test(stagingRules), false);

  const stgHarness = loadInvitationsHarness(
    {
      'complejos/comp_stg/member_invite_tokens/tok_paused': {
        complexId: 'comp_stg',
        token: 'tok_paused',
        enabled: false,
        complexName: 'Club Pausado',
      },
    },
    { environment: 'staging' }
  );

  const pausedVal = await stgHarness.invitations.validateSaasInvitation('member-comp_stg-tok_paused');
  assert.equal(pausedVal.valid, false);
  const invalidVal = await stgHarness.invitations.validateSaasInvitation('member-comp_stg-no_existe');
  assert.equal(invalidVal.valid, false);
  assert.equal(stgHarness.writes.length, 0);
});

test('6. Reclamo crea membresía staff y sesión posterior recupera el complejo activo', async () => {
  const prodHarness = loadInvitationsHarness(
    {
      'complejos/comp_rec': {
        id: 'comp_rec',
        name: 'Complejo Recuperable',
        ownerUid: 'uid-owner',
        clientStatus: 'active',
        memberInviteEnabled: true,
        memberInviteToken: 'tok_rec_1',
      },
    },
    { environment: 'production' }
  );

  const user = makeMockUser({ uid: 'uid-rec-1', email: 'rec@equipo.com', emailVerified: true });
  const claimRes = await prodHarness.invitations.claimSaasInvitation(
    'member-comp_rec-tok_rec_1',
    user,
    {
      requireVerifiedEmail: true,
      environment: 'production',
      profile: {
        firstName: 'Tomás',
        lastName: 'Peralta',
        email: 'rec@equipo.com',
        phone: '+5493512223344',
      },
    }
  );
  assert.equal(claimRes.success, true);
  assert.equal(claimRes.role, 'staff');

  const colab = prodHarness.docs.get('collaborators/uid-rec-1');
  const member = prodHarness.docs.get('complejos/comp_rec/members/uid-rec-1');
  assert.equal(member.role, 'staff');
  assert.equal(member.displayName, 'Tomás Peralta');
  assert.equal('phone' in member, false);
  assert.equal(colab.activeComplexId, 'comp_rec');

  // Simula sesión posterior donde FirebaseContext ya recibió respuesta de complejo y miembro
  const selection = resolveAuthorizedComplexSelection({
    authorizedComplexIds: ['comp_rec'],
    membershipComplexIds: colab.complexIds,
    respondedComplexIds: new Set(['comp_rec']),
    respondedMemberIds: new Set(['comp_rec']),
    pendingExternalComplexId: null,
    currentActiveComplexId: null,
    collaboratorActiveComplexId: colab.activeComplexId,
    savedPreferenceComplexId: null,
  });

  assert.equal(selection.status, 'resolved');
  assert.equal(selection.chosenComplexId, 'comp_rec');
});

test('7. Reglas de Producción: existsAfter acotado a staff + keys requeridas y campos de perfil en update', () => {
  const prodRules = fs.readFileSync(path.join(ROOT_DIR, 'firestore.rules'), 'utf8');

  assert.match(
    prodRules,
    /existsAfter\(memPath\)\s*&&\s*afterMemData\.keys\(\)\.hasAll\(\['uid',\s*'role',\s*'inviteToken'\]\)\s*&&\s*afterMemData\.uid == userId\s*&&\s*afterMemData\.inviteToken == inviteToken\s*&&\s*afterMemData\.role == 'staff'/
  );
  // isLegitimateMemberInviteClaimUpdateData permite firstName, lastName y phone
  const updateBlockStart = prodRules.indexOf('function isLegitimateMemberInviteClaimUpdateData(userId)');
  const updateBlockEnd = prodRules.indexOf('function isLegitimateMemberInviteClaimUpdate(userId)');
  const updateBlock = prodRules.slice(updateBlockStart, updateBlockEnd);
  assert.match(updateBlock, /'firstName'/);
  assert.match(updateBlock, /'lastName'/);
  assert.match(updateBlock, /'phone'/);
  assert.match(
    prodRules,
    /function isLegitimateMemberInviteClaimCreate\(userId\)\s*\{\s*return isVerifiedEmailUser\(\)/
  );
  assert.match(
    prodRules,
    /function isLegitimateMemberInviteClaimUpdate\(userId\)\s*\{\s*return isVerifiedEmailUser\(\)/
  );
  // No permitir delete propio de collaborators en local
  assert.match(
    prodRules,
    /match \/collaborators\/\{userId\}[\s\S]*?allow delete: if isSuperAdmin\(\);/
  );
});

test('8. Usuario nuevo sin members/{uid} ni collaborators/{uid}: creación atómica consistente con reglas', async () => {
  const prodHarness = loadInvitationsHarness(
    {
      'complejos/comp_new': {
        id: 'comp_new',
        name: 'Club Nuevo',
        ownerUid: 'uid-owner-n',
        clientStatus: 'active',
        memberInviteEnabled: true,
        memberInviteToken: 'tok_new_1',
      },
    },
    { environment: 'production' }
  );

  const user = makeMockUser({ uid: 'uid-brand-new', email: 'nuevo@equipo.com', emailVerified: true });
  const res = await prodHarness.invitations.claimSaasInvitation(
    'member-comp_new-tok_new_1',
    user,
    {
      requireVerifiedEmail: true,
      environment: 'production',
      profile: {
        firstName: 'Camila',
        lastName: 'Díaz',
        email: 'nuevo@equipo.com',
        phone: '+5491155554433',
        phoneCountryCode: 'AR',
      },
    }
  );

  assert.equal(res.success, true);
  assert.equal(res.role, 'staff');

  const member = prodHarness.docs.get('complejos/comp_new/members/uid-brand-new');
  const colab = prodHarness.docs.get('collaborators/uid-brand-new');
  assert.ok(member, 'Debe crearse members/{uid}');
  assert.ok(colab, 'Debe crearse collaborators/{uid}');
  assert.equal(member.uid, 'uid-brand-new');
  assert.equal(member.role, 'staff');
  assert.equal(member.inviteToken, 'tok_new_1');
  assert.equal(member.displayName, 'Camila Díaz');
  assert.equal('phone' in member, false);

  assert.equal(colab.uid, 'uid-brand-new');
  assert.equal(colab.email, 'nuevo@equipo.com');
  assert.equal(colab.firstName, 'Camila');
  assert.equal(colab.lastName, 'Díaz');
  assert.equal(colab.phone, '+5491155554433');
  assert.deepEqual(colab.complexIds, ['comp_new']);
  assert.equal(colab.activeComplexId, 'comp_new');
  assert.equal(colab.claimedMemberComplexId, 'comp_new');
  assert.equal(colab.claimedMemberInviteToken, 'tok_new_1');
  assert.equal(colab.memberships.length, 1);
  assert.equal(colab.memberships[0].complexId, 'comp_new');
  assert.equal(colab.memberships[0].role, 'staff');
});

test('9. Colaborador existente con otras membresías y complexIds ausente: preserva memberships y cumple hasOnly', async () => {
  const prodHarness = loadInvitationsHarness(
    {
      'complejos/comp_join': {
        id: 'comp_join',
        name: 'Club Destino',
        ownerUid: 'uid-owner-j',
        clientStatus: 'active',
        memberInviteEnabled: true,
        memberInviteToken: 'tok_join_1',
      },
      'collaborators/uid-multi-1': {
        uid: 'uid-multi-1',
        email: 'multi@equipo.com',
        name: 'Martín Pérez',
        activeComplexId: 'comp_other',
        // complexIds intencionalmente ausente para reproducir desincronización histórica
        memberships: [
          { complexId: 'comp_other', complexName: 'Otro Club', role: 'owner' },
        ],
      },
    },
    { environment: 'production' }
  );

  const user = makeMockUser({ uid: 'uid-multi-1', email: 'multi@equipo.com', emailVerified: true });
  const res = await prodHarness.invitations.claimSaasInvitation(
    'member-comp_join-tok_join_1',
    user,
    {
      requireVerifiedEmail: true,
      environment: 'production',
      profile: {
        firstName: 'Martín',
        lastName: 'Pérez',
        email: 'multi@equipo.com',
        phone: '+5493511112222',
      },
    }
  );

  assert.equal(res.success, true);
  assert.equal(res.role, 'staff');
  const colab = prodHarness.docs.get('collaborators/uid-multi-1');
  assert.equal(colab.memberships.length, 2, 'Debe preservar membresía previa y sumar la nueva');
  assert.equal(colab.memberships[0].complexId, 'comp_other');
  assert.equal(colab.memberships[0].role, 'owner');
  assert.equal(colab.memberships[1].complexId, 'comp_join');
  assert.equal(colab.memberships[1].role, 'staff');
  // Debe contener únicamente targetCid (existingIds = [] en firestore.rules)
  assert.deepEqual(colab.complexIds, ['comp_join']);
  assert.equal(colab.activeComplexId, 'comp_join');
});

test('10. Recuperación de estado parcial e idempotencia (members existe sin collaborators, y reintento posterior)', async () => {
  const prodHarness = loadInvitationsHarness(
    {
      'complejos/comp_part': {
        id: 'comp_part',
        name: 'Club Parcial',
        ownerUid: 'uid-owner-p',
        clientStatus: 'active',
        memberInviteEnabled: true,
        memberInviteToken: 'tok_part_1',
      },
      'complejos/comp_part/members/uid-partial-1': {
        uid: 'uid-partial-1',
        email: 'parcial@equipo.com',
        displayName: 'Nombre Viejo',
        role: 'manager',
        inviteToken: 'tok_part_1',
      },
    },
    { environment: 'production' }
  );

  const user = makeMockUser({ uid: 'uid-partial-1', email: 'parcial@equipo.com', emailVerified: true });
  const opts = {
    requireVerifiedEmail: true,
    environment: 'production' as const,
    profile: {
      firstName: 'Elena',
      lastName: 'Torres',
      email: 'parcial@equipo.com',
      phone: '+5491166667777',
    },
  };

  // Primera pasada: recupera collaborators faltante conservando el rol real 'manager'
  const firstRes = await prodHarness.invitations.claimSaasInvitation(
    'member-comp_part-tok_part_1',
    user,
    opts
  );
  assert.equal(firstRes.role, 'manager');

  const colab1 = prodHarness.docs.get('collaborators/uid-partial-1');
  const member1 = prodHarness.docs.get('complejos/comp_part/members/uid-partial-1');
  assert.equal(colab1.memberships.length, 1);
  assert.equal(colab1.memberships[0].role, 'manager');
  assert.equal(member1.displayName, 'Elena Torres');
  assert.equal(member1.role, 'manager');

  // Segunda pasada (reintento repetido): idempotente, no duplica memberships ni complexIds
  const secondRes = await prodHarness.invitations.claimSaasInvitation(
    'member-comp_part-tok_part_1',
    user,
    opts
  );
  assert.equal(secondRes.role, 'manager');
  const colab2 = prodHarness.docs.get('collaborators/uid-partial-1');
  assert.equal(colab2.memberships.length, 1);
  assert.deepEqual(colab2.complexIds, ['comp_part']);
});

test('11. Rechazos de seguridad: token inválido/deshabilitado, complejo inactivo, conflicto trialEndsAt/trialEndDate y email no verificado', async () => {
  const now = Date.now();
  const futureTs = { seconds: Math.floor((now + 86_400_000) / 1000), nanoseconds: 0 };
  const pastTs = { seconds: Math.floor((now - 60_000) / 1000), nanoseconds: 0 };

  const prodHarness = loadInvitationsHarness(
    {
      'complejos/comp_ok': {
        id: 'comp_ok',
        name: 'Club Activo',
        clientStatus: 'active',
        memberInviteEnabled: true,
        memberInviteToken: 'tok_real',
      },
      'complejos/comp_paused': {
        id: 'comp_paused',
        name: 'Club Pausado',
        clientStatus: 'paused',
        memberInviteEnabled: true,
        memberInviteToken: 'tok_paused',
      },
      'complejos/comp_disabled': {
        id: 'comp_disabled',
        name: 'Club Deshabilitado',
        clientStatus: 'active',
        memberInviteEnabled: false,
        memberInviteToken: 'tok_dis',
      },
      'complejos/comp_trial_conflict': {
        id: 'comp_trial_conflict',
        name: 'Club Trial Conflicto',
        clientStatus: 'trial',
        trialEndsAt: futureTs,
        trialEndDate: pastTs,
        memberInviteEnabled: true,
        memberInviteToken: 'tok_tc',
      },
    },
    { environment: 'production' }
  );

  // Validación comercial alineada con firestore.rules (ambos campos trial deben estar vigentes)
  assert.equal(
    prodHarness.invitations.isComplexCommerciallyAuthorized(
      { clientStatus: 'trial', trialEndsAt: futureTs, trialEndDate: pastTs },
      now,
      'production'
    ),
    false
  );
  assert.equal(
    prodHarness.invitations.isComplexCommerciallyAuthorized(
      { clientStatus: 'trial', trialEndsAt: futureTs, trialEndDate: futureTs },
      now,
      'production'
    ),
    true
  );
  assert.equal(
    prodHarness.invitations.isComplexCommerciallyAuthorized(
      { clientStatus: 'trial', trialEndsAt: 'not-a-date' },
      now,
      'production'
    ),
    false
  );

  const user = makeMockUser({ uid: 'uid-sec', email: 'sec@equipo.com', emailVerified: true });
  const unverifiedUser = makeMockUser({ uid: 'uid-unv', email: 'sec@equipo.com', emailVerified: false });

  await assert.rejects(() =>
    prodHarness.invitations.claimSaasInvitation('member-comp_ok-tok_otro', user, {
      requireVerifiedEmail: true,
      environment: 'production',
    })
  );
  await assert.rejects(() =>
    prodHarness.invitations.claimSaasInvitation('member-comp_paused-tok_paused', user, {
      requireVerifiedEmail: true,
      environment: 'production',
    })
  );
  await assert.rejects(() =>
    prodHarness.invitations.claimSaasInvitation('member-comp_disabled-tok_dis', user, {
      requireVerifiedEmail: true,
      environment: 'production',
    })
  );
  await assert.rejects(() =>
    prodHarness.invitations.claimSaasInvitation('member-comp_trial_conflict-tok_tc', user, {
      requireVerifiedEmail: true,
      environment: 'production',
    })
  );
  await assert.rejects(() =>
    prodHarness.invitations.claimSaasInvitation('member-comp_ok-tok_real', unverifiedUser, {
      requireVerifiedEmail: true,
      environment: 'production',
    })
  );
  assert.equal(prodHarness.writes.length, 0, 'Ningún intento rechazado debe escribir en Firestore');
});

test('12. Prefijo telefónico canónico del complejo (+54 para Argentina) en validateSaasInvitation e InviteView', async () => {
  const prodHarness = loadInvitationsHarness(
    {
      'complejos/comp_ar_name': {
        name: 'Complejo Solo Nombre',
        clientStatus: 'active',
        memberInviteEnabled: true,
        memberInviteToken: 'tok_ar1',
        country: 'Argentina',
      },
      'complejos/comp_ar_nested': {
        name: 'Complejo Anidado',
        clientStatus: 'active',
        memberInviteEnabled: true,
        memberInviteToken: 'tok_ar2',
        address: { country: 'Argentina' },
      },
      'complejos/comp_ar_tz': {
        name: 'Complejo TZ',
        clientStatus: 'active',
        memberInviteEnabled: true,
        memberInviteToken: 'tok_ar3',
        schedule: { timeZone: 'America/Argentina/Buenos_Aires' },
      },
      'complejos/comp_no_geo': {
        name: 'Complejo Sin País',
        clientStatus: 'active',
        memberInviteEnabled: true,
        memberInviteToken: 'tok_ng',
      },
    },
    { environment: 'production' }
  );

  const valName = await prodHarness.invitations.validateSaasInvitation('member-comp_ar_name-tok_ar1');
  assert.equal(valName.complexCountryCode, 'AR');

  const valNested = await prodHarness.invitations.validateSaasInvitation('member-comp_ar_nested-tok_ar2');
  assert.equal(valNested.complexCountryCode, 'AR');

  const valTz = await prodHarness.invitations.validateSaasInvitation('member-comp_ar_tz-tok_ar3');
  assert.equal(valTz.complexCountryCode, 'AR');

  const valNoGeo = await prodHarness.invitations.validateSaasInvitation('member-comp_no_geo-tok_ng');
  assert.equal(valNoGeo.complexCountryCode, undefined, 'No debe asumir AR si el complejo no tiene datos geográficos');

  // Render de InviteView con complejo argentino (solo complexCountry: 'Argentina') -> muestra +54 automáticamente
  await act(async () => {
    root!.render(
      React.createElement(InviteView, {
        token: 'member-comp_ar_name-tok_ar1',
        isStagingOverride: false,
        firebaseOverride: {
          user: null,
          collaboratorData: null,
          environmentAccessStatus: 'authorized',
          hasAccess: false,
          activeComplexId: null,
          loading: false,
          logout: async () => {},
          refreshCurrentUser: async () => null,
        },
        validateFnOverride: async () => ({
          valid: true,
          isMemberInvite: true,
          complexId: 'comp_ar_name',
          complexName: 'Complejo Solo Nombre',
          complexCountry: 'Argentina',
        }),
        onNavigateHome: () => {},
        onSuccess: () => {},
      })
    );
    await Promise.resolve();
    await Promise.resolve();
  });

  const countryTrigger = container.querySelector('[data-phone-country-trigger="true"]');
  assert.ok(countryTrigger, 'Debe renderizarse el selector de país telefónico');
  assert.match(countryTrigger.textContent || '', /\+54/, 'Debe mostrar +54 automáticamente para un complejo en Argentina');
});
