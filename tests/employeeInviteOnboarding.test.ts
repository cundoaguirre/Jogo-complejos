import test, { before, after, beforeEach } from 'node:test';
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
  formatPersonFullName,
  splitPersonDisplayName,
  validateEmployeeInviteProfile,
} from '../src/lib/authValidation';
import {
  resolvePostAuthActionReturnRoute,
  shouldPreferInviteOverOnboarding,
} from '../src/lib/authEntryResolution';
import {
  INVITE_DRAFT_STORAGE_KEY,
  clearInviteDraft,
  getPendingInviteToken,
  hasPendingInviteAuthSubmission,
  loadInviteDraft,
  markInviteDraftCompleted,
  resolveInviteDraftStep,
  saveInviteDraft,
} from '../src/lib/inviteDraftStorage';
import {
  resetAuthActionCacheForTests,
  resetRedirectConsumptionCacheForTests,
  type AuthServiceDependencies,
} from '../src/lib/authService';

const ROOT_DIR = path.resolve(import.meta.dirname, '..');

let dom: JSDOM;
let container: HTMLDivElement;
let root: Root | null = null;
let createRootFn: typeof import('react-dom/client').createRoot;
let InviteView: typeof import('../src/components/InviteView').InviteView;
let AccessDeniedView: typeof import('../src/components/AccessDeniedView').AccessDeniedView;

function setNativeInputValue(input: HTMLInputElement, value: string) {
  const descriptor = Object.getOwnPropertyDescriptor(
    dom.window.HTMLInputElement.prototype,
    'value'
  );
  descriptor?.set?.call(input, value);
  input.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
  input.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
}

function submitClosestForm(btn: HTMLButtonElement) {
  const form = btn.closest('form');
  if (form) {
    form.dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
  } else {
    btn.click();
  }
}

function makeMockUser(overrides: Partial<FirebaseUser> = {}): FirebaseUser {
  return {
    uid: 'uid-emp-1',
    email: 'lucas.gomez@equipo.com',
    displayName: 'Lucas Gómez',
    emailVerified: true,
    photoURL: null,
    providerData: [{ providerId: 'password' } as any],
    getIdToken: async () => 'token-123',
    getIdTokenResult: async () => ({ issuedAtTime: new Date().toISOString() } as any),
    ...overrides,
  } as unknown as FirebaseUser;
}

function makeAuthDeps(overrides: Partial<AuthServiceDependencies> = {}): Partial<AuthServiceDependencies> {
  return {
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
    signInWithEmailAndPasswordFn: async () => {
      throw new Error('unexpected login');
    },
    sendPasswordResetEmailFn: async () => {},
    verifyPasswordResetCodeFn: async () => 'lucas.gomez@equipo.com',
    confirmPasswordResetFn: async () => {},
    applyActionCodeFn: async () => {},
    sendEmailVerificationFn: async () => {},
    updateProfileFn: async () => {},
    reloadFn: async () => {},
    signOutFn: async () => {},
    storage: dom.window.sessionStorage,
    isIframe: () => false,
    getActionOrigin: () => 'https://staging.jogo.app',
    ...overrides,
  };
}

function loadInvitationsWithMockDb(
  seed: Record<string, any> = {},
  options: { environment?: 'staging' | 'production'; failOnWriteIndex?: number } = {}
) {
  const docs = new Map<string, any>(
    Object.entries(seed).map(([k, v]) => [k, structuredClone(v)])
  );
  const reads: Array<{ op: string; path: string }> = [];
  const writes: Array<{ op: string; path: string; data: any }> = [];
  let writeCount = 0;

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
      fromDate: (d: Date) => ({
        toMillis: () => d.getTime(),
        toDate: () => d,
      }),
      fromMillis: (ms: number) => ({
        toMillis: () => ms,
        toDate: () => new Date(ms),
      }),
    },
    getDoc: async (ref: any) => {
      reads.push({ op: 'getDoc', path: ref.path });
      return makeSnap(ref.path, docs.get(ref.path));
    },
    getDocs: async (q: any) => {
      reads.push({ op: 'getDocs', path: q.colRef.path });
      const matched: any[] = [];
      for (const [k, v] of docs.entries()) {
        if (!k.startsWith(`${q.colRef.path}/`)) continue;
        let ok = true;
        for (const c of q.constraints || []) {
          if (c.type === 'where' && c.op === '==' && v?.[c.field] !== c.value) {
            ok = false;
            break;
          }
        }
        if (ok) matched.push(makeSnap(k, v));
      }
      return {
        empty: matched.length === 0,
        docs: matched,
      };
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
          writeCount += 1;
          if (options.failOnWriteIndex && writeCount === options.failOnWriteIndex) {
            throw new Error('Simulated transaction failure mid-write');
          }
          txWrites.push({ op: 'tx.set', path: ref.path, data: structuredClone(data) });
          stagedDocs.set(ref.path, structuredClone(data));
        },
        update: (ref: any, data: any) => {
          writeCount += 1;
          if (options.failOnWriteIndex && writeCount === options.failOnWriteIndex) {
            throw new Error('Simulated transaction failure mid-write');
          }
          txWrites.push({ op: 'tx.update', path: ref.path, data: structuredClone(data) });
          const prev = stagedDocs.get(ref.path) || {};
          stagedDocs.set(ref.path, { ...prev, ...structuredClone(data) });
        },
      };

      const res = await fn(tx);
      reads.push(...txReads);
      writes.push(...txWrites);
      docs.clear();
      for (const [k, v] of stagedDocs.entries()) {
        docs.set(k, v);
      }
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
    resetMetrics: () => {
      reads.length = 0;
      writes.length = 0;
    },
  };
}

before(async () => {
  dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
    url: 'https://staging.jogo.app/invite/member-comp_team-tok123',
  });
  (globalThis as any).window = dom.window;
  (globalThis as any).document = dom.window.document;
  (globalThis as any).HTMLElement = dom.window.HTMLElement;
  (globalThis as any).localStorage = dom.window.localStorage;
  (globalThis as any).sessionStorage = dom.window.sessionStorage;
  if (!globalThis.navigator) {
    Object.defineProperty(globalThis, 'navigator', {
      value: dom.window.navigator,
      configurable: true,
    });
  }
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

  const clientMod = await import('react-dom/client');
  createRootFn = clientMod.createRoot;
  InviteView = (await import('../src/components/InviteView')).InviteView;
  AccessDeniedView = (await import('../src/components/AccessDeniedView')).AccessDeniedView;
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

test('1. Validación de perfil personal, borrador sin contraseñas, pasos y prioridad sobre onboarding viejo', () => {
  assert.deepEqual(splitPersonDisplayName('Lucas Gómez'), {
    firstName: 'Lucas',
    lastName: 'Gómez',
  });
  assert.deepEqual(splitPersonDisplayName('Sofía'), {
    firstName: 'Sofía',
    lastName: '',
  });
  assert.equal(formatPersonFullName('  Lucas ', '  Gómez  '), 'Lucas Gómez');

  const badErrors = validateEmployeeInviteProfile({
    firstName: 'L',
    lastName: '',
    email: 'lucas@equipo.com',
    phone: '123',
    authenticatedEmail: 'otro@equipo.com',
  });
  assert.ok(badErrors.firstName);
  assert.ok(badErrors.lastName);
  assert.ok(badErrors.email);
  assert.ok(badErrors.phone);

  const okErrors = validateEmployeeInviteProfile({
    firstName: 'Lucas',
    lastName: 'Gómez',
    email: 'LUCAS@EQUIPO.COM',
    phone: '+54 9 351 600-1122',
    authenticatedEmail: 'lucas@equipo.com',
  });
  assert.deepEqual(okErrors, {});

  // Guardar borrador incluyendo propiedades extra sensibles simuladas -> sanitize nunca persiste contraseñas
  const nowMs = Date.now();
  saveInviteDraft({
    version: 1,
    token: 'member-comp_a-tok1',
    step: 'auth',
    firstName: 'Lucas',
    lastName: 'Gómez',
    email: 'lucas@equipo.com',
    phone: '+5493516001122',
    authMethod: 'email_password',
    authSubmissionState: 'awaiting_email_verification',
    lastAuthError: null,
    updatedAtMs: nowMs,
    ...({ password: 'SecretPassword123', confirmPassword: 'SecretPassword123' } as any),
  });

  const rawStored = dom.window.localStorage.getItem(INVITE_DRAFT_STORAGE_KEY) || '';
  assert.equal(rawStored.includes('SecretPassword123'), false, 'Nunca debe guardarse contraseña en storage');
  assert.equal(resolveInviteDraftStep({ authSubmissionState: 'awaiting_email_verification', firstName: 'Lucas', lastName: 'Gómez', email: 'lucas@equipo.com', phone: '+5493516001122' }, 'awaiting_email_verification'), 'auth');
  assert.equal(hasPendingInviteAuthSubmission('member-comp_a-tok1'), true);
  assert.equal(getPendingInviteToken(), 'member-comp_a-tok1');

  // Prioridad de invitación frente a borrador de onboarding más viejo o ruta /invite/
  assert.equal(
    shouldPreferInviteOverOnboarding({
      hasPendingOnboarding: true,
      onboardingUpdatedAtMs: nowMs - 10_000,
      pendingInviteToken: getPendingInviteToken(),
      inviteUpdatedAtMs: nowMs,
      currentPath: '/auth/action',
    }),
    true
  );
  assert.equal(
    shouldPreferInviteOverOnboarding({
      hasPendingOnboarding: true,
      onboardingUpdatedAtMs: nowMs + 10_000,
      pendingInviteToken: getPendingInviteToken(),
      inviteUpdatedAtMs: nowMs,
      currentPath: '/invite/member-comp_a-tok1',
    }),
    true
  );
  assert.equal(
    resolvePostAuthActionReturnRoute({
      hasPendingOnboarding: true,
      pendingInviteToken: getPendingInviteToken(),
      preferInvite: true,
    }),
    '/invite/member-comp_a-tok1'
  );
  assert.equal(
    resolvePostAuthActionReturnRoute({
      hasPendingOnboarding: true,
      pendingInviteToken: getPendingInviteToken(),
    }),
    '/onboarding'
  );

  // Al completarse deja de ser pendiente
  markInviteDraftCompleted('member-comp_a-tok1', 'comp_a', 'Complejo A');
  assert.equal(getPendingInviteToken(), null);
  clearInviteDraft();
  assert.equal(loadInviteDraft('member-comp_a-tok1'), null);
});

test('2. InviteView Staging: 0 lecturas previas, Paso 1 (Perfil) -> Paso 2 (Google popup) -> Paso 3 (Validación + Reclamo sin lectura redundante)', async () => {
  let validateCalls = 0;

  // 2A. Staging sin autenticar -> muestra Paso 1 (Perfil personal) con 0 lecturas a Firestore
  await act(async () => {
    root!.render(
      React.createElement(InviteView, {
        token: 'member-comp_stg-tok01',
        isStagingOverride: true,
        firebaseOverride: {
          user: null,
          environmentAccessStatus: 'idle',
        },
        validateFnOverride: async () => {
          validateCalls += 1;
          return { valid: true, isMemberInvite: true, complexId: 'comp_stg', complexName: 'Staging FC' };
        },
        authDepsOverride: makeAuthDeps(),
        onNavigateHome: () => {},
        onSuccess: () => {},
      })
    );
  });
  assert.equal(validateCalls, 0, 'En Staging sin autenticar NO se deben ejecutar lecturas');
  assert.ok(container.querySelector('#onboarding-owner-name'), 'Paso 1 debe mostrar perfil personal antes de autenticar');
  assert.equal(container.querySelector('[data-onboarding-submit="google"]'), null, 'No debe mostrar Google antes de completar Paso 1');

  // 2B. Flujo completo Staging: Paso 1 -> Paso 2 -> Google signIn -> Validación + Reclamo atómico sin llamar reloadCollaboratorData
  const googleUser = makeMockUser({
    uid: 'uid-google-emp',
    email: 'ana.perez@gmail.com',
    displayName: 'Ana Pérez',
    emailVerified: true,
    providerData: [{ providerId: 'google.com' } as any],
  });

  let claimPayload: any = null;
  let reloadedComplexId: string | undefined;
  let enteredComplex: { id: string; name: string; meta: any } | null = null;

  const renderWithState = async (fbPatch: any) => {
    await act(async () => {
      root!.render(
        React.createElement(InviteView, {
          token: 'member-comp_stg-tok01',
          isStagingOverride: true,
          firebaseOverride: {
            user: null,
            collaboratorData: null,
            environmentAccessStatus: 'authorized',
            hasAccess: false,
            activeComplexId: null,
            loading: false,
            reloadCollaboratorData: async (cid?: string) => {
              reloadedComplexId = cid;
            },
            logout: async () => {},
            refreshCurrentUser: async () => googleUser,
            ...fbPatch,
          },
          authDepsOverride: makeAuthDeps({
            signInWithPopupFn: async () => ({ user: googleUser } as any),
          }),
          validateFnOverride: async () => {
            validateCalls += 1;
            return {
              valid: true,
              isMemberInvite: true,
              complexId: 'comp_stg',
              complexName: 'Complejo Norte',
            };
          },
          claimFnOverride: async (_tok, _u, opts) => {
            claimPayload = opts;
            return {
              success: true,
              complexId: 'comp_stg',
              complexName: 'Complejo Norte',
              role: 'staff',
              isMemberInvite: true,
            };
          },
          onNavigateHome: () => {},
          onSuccess: (id, name, meta) => {
            enteredComplex = { id, name, meta };
          },
        })
      );
    });
  };

  await renderWithState({ user: null });
  assert.equal(validateCalls, 0, 'En Staging con user null no debe validar token todavía');

  // Intentar avanzar con teléfono vacío -> bloquea localmente en Paso 1 (botón Avanzar deshabilitado)
  await act(async () => {
    setNativeInputValue(container.querySelector('#onboarding-owner-name') as HTMLInputElement, 'Ana Pérez');
    setNativeInputValue(container.querySelector('#onboarding-owner-email') as HTMLInputElement, 'ana.perez@gmail.com');
  });
  const advanceBtn = container.querySelector('[data-onboarding-action="advance-personal-data"]') as HTMLButtonElement;
  assert.ok(advanceBtn, 'Debe renderizar botón Avanzar en Paso 1');
  assert.equal(advanceBtn.disabled, true, 'Avanzar debe permanecer deshabilitado sin teléfono');
  await act(async () => {
    advanceBtn.click();
  });
  assert.equal(container.querySelector('[data-onboarding-submit="google"]'), null);

  // Completar teléfono y avanzar a Paso 2
  await act(async () => {
    setNativeInputValue(container.querySelector('#onboarding-owner-phone') as HTMLInputElement, '+54 9 11 4555-7890');
  });
  assert.equal(advanceBtn.disabled, false, 'Avanzar debe habilitarse con datos completos');
  await act(async () => {
    advanceBtn.click();
  });

  // Paso 2: progreso 2 de 2, correo declarado precargado y opciones de auth (0 lecturas previas en Staging)
  assert.match(container.textContent || '', /2 de 2/);
  assert.equal((container.querySelector('#onboarding-register-email') as HTMLInputElement)?.value, 'ana.perez@gmail.com');
  assert.equal(validateCalls, 0, 'Antes de autenticarse en Staging deben seguir siendo 0 lecturas');

  const googleBtn = container.querySelector('[data-onboarding-submit="google"]') as HTMLButtonElement;
  assert.ok(googleBtn);
  await act(async () => {
    googleBtn.click();
  });

  // Llega el usuario autenticado por Google y autorizado -> valida token 1 vez y reclama automáticamente con el perfil guardado
  await renderWithState({ user: googleUser });
  assert.equal(validateCalls, 1);
  assert.equal(claimPayload?.profile?.firstName, 'Ana');
  assert.equal(claimPayload?.profile?.lastName, 'Pérez');
  assert.equal(claimPayload?.profile?.phone, '+5491145557890');
  assert.equal(claimPayload?.profile?.email, 'ana.perez@gmail.com');
  assert.equal(reloadedComplexId, undefined, 'No debe ejecutar reloadCollaboratorData redundante al reclamar (FirebaseContext usa listeners)');

  // Todavía no navegó hasta que FirebaseContext informe hasAccess && activeComplexId
  assert.equal(enteredComplex, null);

  await renderWithState({
    user: googleUser,
    hasAccess: true,
    activeComplexId: 'comp_stg',
  });
  await new Promise((r) => setTimeout(r, 420));
  assert.deepEqual(enteredComplex, {
    id: 'comp_stg',
    name: 'Complejo Norte',
    meta: { role: 'staff', isMemberInvite: true, memberDisplayName: 'Ana Pérez' },
  });
  assert.equal(dom.window.localStorage.getItem(INVITE_DRAFT_STORAGE_KEY), null);
});

test('3. Paso 2 Google redirect fallback, error auth/email-already-in-use sin duplicar campos y bloqueo explícito por mismatch tras redirect', async () => {
  const wrongGoogleUser = makeMockUser({
    uid: 'uid-redirect-wrong',
    email: 'otra.cuenta@gmail.com',
    displayName: 'Carlos Otro',
    emailVerified: true,
    providerData: [{ providerId: 'google.com' } as any],
  });

  let redirectCalled = false;
  let claimedCalls = 0;

  const renderStep = async (fbUser: FirebaseUser | null, authOverrides: Partial<AuthServiceDependencies> = {}) => {
    await act(async () => {
      root!.render(
        React.createElement(InviteView, {
          token: 'member-comp_r-tokr1',
          isStagingOverride: false,
          firebaseOverride: {
            user: fbUser,
            environmentAccessStatus: 'authorized',
            hasAccess: false,
            activeComplexId: null,
            loading: false,
            logout: async () => {},
          },
          authDepsOverride: makeAuthDeps(authOverrides),
          validateFnOverride: async () => ({
            valid: true,
            isMemberInvite: true,
            complexId: 'comp_r',
            complexName: 'Club Sur',
          }),
          claimFnOverride: async () => {
            claimedCalls += 1;
            return {
              success: true,
              complexId: 'comp_r',
              complexName: 'Club Sur',
              role: 'staff',
              isMemberInvite: true,
            };
          },
          onNavigateHome: () => {},
          onSuccess: () => {},
        })
      );
    });
  };

  await renderStep(null, {
    signInWithPopupFn: async () => {
      const err: any = new Error('blocked');
      err.code = 'auth/popup-blocked';
      throw err;
    },
    signInWithRedirectFn: (async () => {
      redirectCalled = true;
    }) as any,
    createUserWithEmailAndPasswordFn: async () => {
      const err: any = new Error('already in use');
      err.code = 'auth/email-already-in-use';
      throw err;
    },
  });

  // Paso 1 completo
  await act(async () => {
    setNativeInputValue(container.querySelector('#onboarding-owner-name') as HTMLInputElement, 'Lucas Gómez');
    setNativeInputValue(container.querySelector('#onboarding-owner-phone') as HTMLInputElement, '+54 9 351 777-8899');
    setNativeInputValue(container.querySelector('#onboarding-owner-email') as HTMLInputElement, 'existente@equipo.com');
  });
  await act(async () => {
    (container.querySelector('[data-onboarding-action="advance-personal-data"]') as HTMLButtonElement).click();
  });

  // Paso 2: registro integrado con email/contraseña NO debe duplicar nombre ni teléfono
  assert.equal(container.querySelector('#onboarding-owner-name'), null);
  assert.equal(container.querySelector('#onboarding-owner-phone'), null);
  assert.equal((container.querySelector('#onboarding-register-email') as HTMLInputElement).value, 'existente@equipo.com');

  await act(async () => {
    setNativeInputValue(container.querySelector('#onboarding-register-password') as HTMLInputElement, 'ClaveSegura123');
    setNativeInputValue(container.querySelector('#onboarding-register-confirm-password') as HTMLInputElement, 'ClaveSegura123');
  });
  await act(async () => {
    submitClosestForm(container.querySelector('[data-onboarding-submit="email-password"]') as HTMLButtonElement);
  });

  assert.ok(container.querySelector('[data-onboarding-state="existing-email"]'));
  assert.match(container.textContent || '', /Este correo ya está registrado/);
  const switchLoginBtn = container.querySelector('[data-onboarding-action="go-to-login"]') as HTMLButtonElement;
  assert.ok(switchLoginBtn);
  await act(async () => {
    switchLoginBtn.click();
  });
  assert.equal((container.querySelector('#auth-login-email') as HTMLInputElement).value, 'existente@equipo.com');

  // Volver al registro integrado y probar Google redirect fallback -> guarda estado google_in_flight y datos personales
  await act(async () => {
    const backBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      (b.textContent || '').includes('Volver al registro')
    ) as HTMLButtonElement;
    assert.ok(backBtn, 'Debe mostrar botón Volver al registro');
    backBtn.click();
  });
  await act(async () => {
    (container.querySelector('[data-onboarding-submit="google"]') as HTMLButtonElement).click();
  });
  assert.equal(redirectCalled, true);
  assert.equal(loadInviteDraft('member-comp_r-tokr1')?.authSubmissionState, 'google_in_flight');
  assert.equal(loadInviteDraft('member-comp_r-tokr1')?.email, 'existente@equipo.com');

  // Simular retorno de redirect en nueva instancia con cuenta Google DISTINTA -> bloquea reclamo y conserva email original del borrador
  resetRedirectConsumptionCacheForTests();
  await renderStep(wrongGoogleUser, {
    getRedirectResultFn: async () => ({ user: wrongGoogleUser } as any),
  });
  assert.equal(claimedCalls, 0, 'Mismatch de correo no debe reclamar ni sobrescribir el borrador');
  assert.ok(container.querySelector('[data-invite-state="email-mismatch"]'));
  assert.equal(loadInviteDraft('member-comp_r-tokr1')?.email, 'existente@equipo.com');
  assert.ok(container.querySelector('[data-invite-action="edit-profile"]'));
  assert.ok(container.querySelector('[data-invite-action="switch-account"]'));
});

test('4. Paso 1 -> Registro email/contraseña + verificación de correo + auto-reclamo tras verificar sin perder perfil ni repetir preguntas', async () => {
  const unverifiedUser = makeMockUser({
    uid: 'uid-email-emp',
    email: 'nuevo@equipo.com',
    displayName: 'Sofía Martínez',
    emailVerified: false,
  });
  const verifiedUser = makeMockUser({
    uid: 'uid-email-emp',
    email: 'nuevo@equipo.com',
    displayName: 'Sofía Martínez',
    emailVerified: true,
  });

  let verifySent = false;
  let claimedOpts: any = null;

  const renderFlow = async (currentUser: FirebaseUser | null) => {
    await act(async () => {
      root!.render(
        React.createElement(InviteView, {
          token: 'member-comp_em-tokem1',
          isStagingOverride: false,
          firebaseOverride: {
            user: currentUser,
            collaboratorData: null,
            environmentAccessStatus: 'authorized',
            hasAccess: false,
            activeComplexId: null,
            loading: false,
            reloadCollaboratorData: async () => {},
            refreshCurrentUser: async () => verifiedUser,
          },
          authDepsOverride: makeAuthDeps({
            createUserWithEmailAndPasswordFn: async () => ({ user: unverifiedUser } as any),
            sendEmailVerificationFn: async () => {
              verifySent = true;
            },
          }),
          validateFnOverride: async () => ({
            valid: true,
            isMemberInvite: true,
            complexId: 'comp_em',
            complexName: 'Estadio Central',
          }),
          claimFnOverride: async (_t, _u, opts) => {
            claimedOpts = opts;
            return {
              success: true,
              complexId: 'comp_em',
              complexName: 'Estadio Central',
              role: 'staff',
              isMemberInvite: true,
            };
          },
          onNavigateHome: () => {},
          onSuccess: () => {},
        })
      );
    });
  };

  await renderFlow(null);

  // Paso 1: completar perfil personal
  await act(async () => {
    setNativeInputValue(container.querySelector('#onboarding-owner-name') as HTMLInputElement, 'Sofía Martínez');
    setNativeInputValue(container.querySelector('#onboarding-owner-phone') as HTMLInputElement, '+54 9 11 5555-1010');
    setNativeInputValue(container.querySelector('#onboarding-owner-email') as HTMLInputElement, 'nuevo@equipo.com');
  });
  await act(async () => {
    (container.querySelector('[data-onboarding-action="advance-personal-data"]') as HTMLButtonElement).click();
  });

  // Paso 2: crear contraseña para el correo declarado (formulario integrado)
  assert.equal((container.querySelector('#onboarding-register-email') as HTMLInputElement).value, 'nuevo@equipo.com');

  await act(async () => {
    setNativeInputValue(container.querySelector('#onboarding-register-password') as HTMLInputElement, 'PassValida99');
    setNativeInputValue(container.querySelector('#onboarding-register-confirm-password') as HTMLInputElement, 'PassValida99');
  });

  await act(async () => {
    submitClosestForm(container.querySelector('[data-onboarding-submit="email-password"]') as HTMLButtonElement);
  });

  assert.equal(verifySent, true);
  assert.equal(claimedOpts, null);
  assert.match(container.textContent || '', /Confirmá tu casilla para completar tu incorporación al complejo/);
  assert.equal(loadInviteDraft('member-comp_em-tokem1')?.authSubmissionState, 'awaiting_email_verification');
  assert.equal(loadInviteDraft('member-comp_em-tokem1')?.step, 'auth');

  // Simular retorno verificado -> debe reclamar automáticamente SIN volver a pedir Paso 1
  await renderFlow(verifiedUser);
  assert.equal(claimedOpts?.profile?.firstName, 'Sofía');
  assert.equal(claimedOpts?.profile?.lastName, 'Martínez');
  assert.equal(claimedOpts?.profile?.phone, '+5491155551010');
  assert.equal(claimedOpts?.profile?.email, 'nuevo@equipo.com');
  assert.equal(claimedOpts?.requireVerifiedEmail, true);
});

test('5. Staging AccessDeniedView preserva invitación pendiente en email_unverified y not_registered incluso si existe onboarding previo', async () => {
  const unverifiedUser = makeMockUser({
    uid: 'uid-stg-emp',
    email: 'stg@equipo.com',
    emailVerified: false,
  });

  await act(async () => {
    root!.render(
      React.createElement(AccessDeniedView, {
        isStagingOverride: true,
        pendingInviteToken: 'member-comp_stg-tok1',
        hasPendingOnboardingDraft: true,
        preferPendingInvite: true,
        onReturnToInvite: () => {},
        onCancelPendingInvite: () => {},
        firebaseOverride: {
          user: unverifiedUser,
          environmentAccessDeniedReason: 'email_unverified',
          logout: async () => {},
          signInWithGoogle: async () => null,
          refreshCurrentUser: async () => unverifiedUser,
        },
      })
    );
  });

  assert.match(container.textContent || '', /Confirmá tu correo para unirte al equipo/);
  assert.match(container.textContent || '', /Confirmá tu casilla para completar tu incorporación al complejo/);

  // Verificar paso a not_registered en Staging
  const verifiedNotRegistered = makeMockUser({
    uid: 'uid-stg-emp',
    email: 'stg@equipo.com',
    emailVerified: true,
  });

  await act(async () => {
    root!.render(
      React.createElement(AccessDeniedView, {
        isStagingOverride: true,
        pendingInviteToken: 'member-comp_stg-tok1',
        hasPendingOnboardingDraft: true,
        preferPendingInvite: true,
        onReturnToInvite: () => {},
        onCancelPendingInvite: () => {},
        firebaseOverride: {
          user: verifiedNotRegistered,
          environmentAccessDeniedReason: 'not_registered',
          logout: async () => {},
          signInWithGoogle: async () => null,
          refreshCurrentUser: async () => verifiedNotRegistered,
        },
      })
    );
  });

  assert.match(container.textContent || '', /Falta habilitar tu UID en Jogo Test/);
  assert.match(container.textContent || '', /uid-stg-emp/);
  assert.match(container.textContent || '', /Ya habilitaron mi UID/);
});

test('6. Telemetría Firestore, atomicidad, Staging updates de perfil/displayName, idempotencia y protección de rol/email en claimSaasInvitation', async () => {
  const futureExp = new Date(Date.now() + 24 * 60 * 60 * 1000);
  const { invitations, docs, reads, resetMetrics } = loadInvitationsWithMockDb({
    'complejos/comp_emp': {
      id: 'comp_emp',
      name: 'Complejo Sur',
      ownerUid: 'owner-1',
      phone: '+5491100000000',
      clientStatus: 'active',
      memberInviteEnabled: true,
      memberInviteToken: 'tokemp99',
    },
    'complejos/comp_paused': {
      id: 'comp_paused',
      name: 'Complejo Pausado',
      ownerUid: 'owner-2',
      clientStatus: 'paused',
      memberInviteEnabled: true,
      memberInviteToken: 'tokpaused',
    },
    'saasInvitations/tok_revoked': {
      token: 'tok_revoked',
      complexId: 'comp_emp',
      status: 'revoked',
      expiresAt: futureExp,
    },
    'collaborators/uid-existing': {
      uid: 'uid-existing',
      email: 'OriginalAccount@Equipo.com',
      name: 'Nombre Viejo',
      activeComplexId: 'comp_prev',
      complexIds: ['comp_prev'],
      memberships: [{ complexId: 'comp_prev', complexName: 'Complejo Previo', role: 'owner' }],
    },
  });

  // A. Validación de token de empleado: exactamente 1 lectura
  const valRes = await invitations.validateSaasInvitation('member-comp_emp-tokemp99');
  assert.equal(valRes.valid, true);
  assert.equal(valRes.complexId, 'comp_emp');
  assert.equal(reads.length, 1, 'validateSaasInvitation(member-...) debe consumir exactamente 1 lectura');

  // B. Rechazar complejo pausado en Producción, correo no verificado y discrepancia de email
  const pausedVal = await invitations.validateSaasInvitation('member-comp_paused-tokpaused');
  assert.equal(pausedVal.valid, false);
  const revokedVal = await invitations.validateSaasInvitation('tok_revoked');
  assert.equal(revokedVal.valid, false);
  assert.equal(revokedVal.reason, 'revoked');

  await assert.rejects(
    () =>
      invitations.claimSaasInvitation(
        'member-comp_emp-tokemp99',
        makeMockUser({ uid: 'uid-new', email: 'new@equipo.com', emailVerified: false }),
        { requireVerifiedEmail: true }
      ),
    /verificar tu correo/i
  );

  await assert.rejects(
    () =>
      invitations.claimSaasInvitation(
        'member-comp_emp-tokemp99',
        makeMockUser({ uid: 'uid-new', email: 'new@equipo.com', emailVerified: true }),
        {
          requireVerifiedEmail: true,
          profile: {
            firstName: 'Nuevo',
            lastName: 'Empleado',
            email: 'spoof@equipo.com',
            phone: '+5491199998888',
          },
        }
      ),
    /no coincide/i
  );

  // C. Nuevo empleado: reclamo atómico (exactamente 3 lecturas transaccionales), phone SOLO en collaborators
  resetMetrics();
  const newClaim = await invitations.claimSaasInvitation(
    'member-comp_emp-tokemp99',
    makeMockUser({ uid: 'uid-new-emp', email: 'nuevo.emp@equipo.com', emailVerified: true }),
    {
      requireVerifiedEmail: true,
      profile: {
        firstName: 'Valentina',
        lastName: 'Sosa',
        email: 'nuevo.emp@equipo.com',
        phone: '+54 9 351 444-3322',
      },
    }
  );
  assert.equal(newClaim.complexId, 'comp_emp');
  assert.equal(newClaim.role, 'staff');
  assert.equal(reads.length, 3, 'claimSaasInvitation(member-...) debe consumir exactamente 3 lecturas');

  const newColab = docs.get('collaborators/uid-new-emp');
  const newMember = docs.get('complejos/comp_emp/members/uid-new-emp');
  const complexAfter = docs.get('complejos/comp_emp');
  assert.equal(newColab.firstName, 'Valentina');
  assert.equal(newColab.lastName, 'Sosa');
  assert.equal(newColab.name, 'Valentina Sosa');
  assert.equal(newColab.phone, '+5493514443322');
  assert.equal(newColab.email, 'nuevo.emp@equipo.com');
  assert.equal(newMember.displayName, 'Valentina Sosa');
  assert.equal(newMember.role, 'staff');
  assert.equal('phone' in newMember, false, 'members/{uid} no debe duplicar teléfono personal');
  assert.equal(complexAfter.phone, '+5491100000000', 'complejos/{cid}.phone no debe alterarse');

  // D. Idempotencia en reintento -> no duplica memberships ni complexIds
  await invitations.claimSaasInvitation(
    'member-comp_emp-tokemp99',
    makeMockUser({ uid: 'uid-new-emp', email: 'nuevo.emp@equipo.com', emailVerified: true }),
    {
      requireVerifiedEmail: true,
      profile: {
        firstName: 'Valentina',
        lastName: 'Sosa',
        email: 'nuevo.emp@equipo.com',
        phone: '+54 9 351 444-3322',
      },
    }
  );
  const colabRetry = docs.get('collaborators/uid-new-emp');
  assert.deepEqual(colabRetry.complexIds, ['comp_emp']);
  assert.equal(colabRetry.memberships.length, 1);

  // E. Usuario existente multi-complejo: preserva email original y memberships previas
  await invitations.claimSaasInvitation(
    'member-comp_emp-tokemp99',
    makeMockUser({ uid: 'uid-existing', email: 'originalaccount@equipo.com', emailVerified: true }),
    {
      requireVerifiedEmail: true,
      profile: {
        firstName: 'Diego',
        lastName: 'Paz',
        email: 'originalaccount@equipo.com',
        phone: '+5493518889900',
      },
    }
  );
  const existingAfter = docs.get('collaborators/uid-existing');
  assert.equal(existingAfter.email, 'OriginalAccount@Equipo.com');
  assert.equal(existingAfter.firstName, 'Diego');
  assert.equal(existingAfter.phone, '+5493518889900');
  assert.deepEqual(existingAfter.complexIds, ['comp_prev', 'comp_emp']);
  assert.equal(existingAfter.memberships[0].role, 'owner');
  assert.equal(existingAfter.memberships[1].role, 'staff');

  // F. Fallo transaccional a mitad de escritura -> cero documentos huérfanos
  const atomicHarness = loadInvitationsWithMockDb(
    {
      'complejos/comp_emp': {
        id: 'comp_emp',
        name: 'Complejo Sur',
        ownerUid: 'owner-1',
        clientStatus: 'active',
        memberInviteEnabled: true,
        memberInviteToken: 'tokemp99',
      },
    },
    { failOnWriteIndex: 2 }
  );
  await assert.rejects(
    () =>
      atomicHarness.invitations.claimSaasInvitation(
        'member-comp_emp-tokemp99',
        makeMockUser({ uid: 'uid-atomic-fail', email: 'fail@equipo.com', emailVerified: true }),
        {
          requireVerifiedEmail: true,
          profile: {
            firstName: 'Fail',
            lastName: 'Safe',
            email: 'fail@equipo.com',
            phone: '+5491111223344',
          },
        }
      ),
    /Simulated transaction failure/
  );
  assert.equal(atomicHarness.docs.has('complejos/comp_emp/members/uid-atomic-fail'), false);
  assert.equal(atomicHarness.docs.has('collaborators/uid-atomic-fail'), false);

  // G. Staging Fase 1 + Paso 1: valida vía member_invite_tokens, actualiza datos personales en collaborators/{uid} existente, sincroniza displayName en members/{uid} sin cambiar rol ni leer complejos/{cid}
  const stgHarness = loadInvitationsWithMockDb(
    {
      'complejos/comp_stg/member_invite_tokens/tokstg1': {
        complexId: 'comp_stg',
        token: 'tokstg1',
        enabled: true,
        complexName: 'Club Staging Sin PII',
        countryCode: 'AR',
        country: 'Argentina',
        timeZone: 'America/Argentina/Cordoba',
      },
      'complejos/comp_stg/member_invite_tokens/tokpaused': {
        complexId: 'comp_stg',
        token: 'tokpaused',
        enabled: false,
        complexName: 'Club Staging Sin PII',
      },
      'complejos/comp_stg/private/owner': {
        complexId: 'comp_stg',
        ownerUid: 'owner-stg',
        ownerEmail: 'privado.dueno@club.com',
        ownerName: 'Dueño Privado',
        ownerPhone: '+5493510000000',
        memberInviteEnabled: true,
        memberInviteToken: 'tokstg1',
      },
      'collaborators/uid-stg-existing': {
        uid: 'uid-stg-existing',
        email: 'Emp.Existente@Equipo.com',
        firstName: 'Viejo',
        lastName: 'Nombre',
        name: 'Viejo Nombre',
        phone: '+5491100001111',
        activeComplexId: 'comp_other',
        complexIds: ['comp_other', 'comp_stg'],
        memberships: [
          { complexId: 'comp_other', complexName: 'Otro Club', role: 'owner' },
          { complexId: 'comp_stg', complexName: 'Club Staging Sin PII', role: 'manager' },
        ],
      },
      'complejos/comp_stg/members/uid-stg-existing': {
        uid: 'uid-stg-existing',
        complexId: 'comp_stg',
        displayName: 'Viejo Nombre',
        email: 'Emp.Existente@Equipo.com',
        role: 'manager',
      },
    },
    { environment: 'staging' }
  );

  // Token deshabilitado en Staging -> rechazado sin escrituras
  const disabledStg = await stgHarness.invitations.validateSaasInvitation('member-comp_stg-tokpaused');
  assert.equal(disabledStg.valid, false);
  await assert.rejects(
    () =>
      stgHarness.invitations.claimSaasInvitation(
        'member-comp_stg-tokpaused',
        makeMockUser({ uid: 'uid-stg-emp-1', email: 'emp.stg@equipo.com', emailVerified: true }),
        {
          requireVerifiedEmail: true,
          environment: 'staging',
          profile: {
            firstName: 'Camila',
            lastName: 'Vega',
            email: 'emp.stg@equipo.com',
            phone: '+5493517776655',
          },
        }
      ),
    /no está activo|deshabilit|no encontrad/i
  );
  assert.equal(stgHarness.writes.length, 0);

  stgHarness.resetMetrics();
  const stgVal = await stgHarness.invitations.validateSaasInvitation('member-comp_stg-tokstg1');
  assert.equal(stgVal.valid, true);
  assert.equal(stgVal.complexName, 'Club Staging Sin PII');
  assert.equal(stgVal.complexCountryCode, 'AR');
  assert.equal(stgHarness.reads.length, 1);
  assert.equal(stgHarness.reads[0].path, 'complejos/comp_stg/member_invite_tokens/tokstg1');

  stgHarness.resetMetrics();
  const stgClaim = await stgHarness.invitations.claimSaasInvitation(
    'member-comp_stg-tokstg1',
    makeMockUser({ uid: 'uid-stg-emp-1', email: 'emp.stg@equipo.com', emailVerified: true }),
    {
      requireVerifiedEmail: true,
      environment: 'staging',
      profile: {
        firstName: 'Camila',
        lastName: 'Vega',
        email: 'emp.stg@equipo.com',
        phone: '+5493517776655',
      },
    }
  );
  assert.equal(stgClaim.success, true);
  assert.equal(stgClaim.role, 'staff');
  assert.equal(stgClaim.complexName, 'Club Staging Sin PII');
  assert.equal(stgHarness.reads.length, 3);
  assert.equal(
    stgHarness.reads.some((r) => r.path === 'complejos/comp_stg' || r.path.includes('private/owner')),
    false,
    'Staging member-invite no debe leer complejos/{cid} ni private/owner'
  );

  // En Staging, colaborador ya existente actualiza su perfil de Paso 1 y displayName sin alterar rol manager ni email original
  stgHarness.resetMetrics();
  const stgExistingClaim = await stgHarness.invitations.claimSaasInvitation(
    'member-comp_stg-tokstg1',
    makeMockUser({ uid: 'uid-stg-existing', email: 'emp.existente@equipo.com', emailVerified: true }),
    {
      requireVerifiedEmail: true,
      environment: 'staging',
      profile: {
        firstName: 'Camila',
        lastName: 'Actualizada',
        email: 'emp.existente@equipo.com',
        phone: '+5493519998877',
      },
    }
  );
  assert.equal(stgExistingClaim.role, 'manager');
  const stgColabAfter = stgHarness.docs.get('collaborators/uid-stg-existing');
  const stgMemberAfter = stgHarness.docs.get('complejos/comp_stg/members/uid-stg-existing');
  assert.equal(stgColabAfter.firstName, 'Camila');
  assert.equal(stgColabAfter.lastName, 'Actualizada');
  assert.equal(stgColabAfter.name, 'Camila Actualizada');
  assert.equal(stgColabAfter.phone, '+5493519998877');
  assert.equal(stgColabAfter.email, 'Emp.Existente@Equipo.com');
  assert.equal(stgColabAfter.memberships[0].role, 'owner');
  assert.equal(stgColabAfter.memberships[1].role, 'manager');
  assert.equal(stgMemberAfter.displayName, 'Camila Actualizada');
  assert.equal(stgMemberAfter.role, 'manager');
  assert.equal('phone' in stgMemberAfter, false);
});

test('7. Integración App.tsx: preserva retorno de reset/verificación, prioriza invitación activa, omite WelcomeCelebrationModal y mantiene login por defecto', () => {
  const appSrc = fs.readFileSync(path.join(ROOT_DIR, 'src', 'App.tsx'), 'utf8');
  assert.equal(appSrc.includes('resolvePostAuthActionReturnRoute'), true);
  assert.equal(appSrc.includes('shouldPreferInviteOverOnboarding'), true);
  assert.equal(appSrc.includes('preferInvite'), true);
  assert.equal(appSrc.includes('if (inviteToken) return;'), true);
  assert.equal(appSrc.includes("meta?.isMemberInvite || (meta?.role && meta.role !== 'owner')"), true);
  assert.equal(appSrc.includes('pendingInviteToken={effectivePendingInviteToken}'), true);
});

test('8. Login existente, recuperación de contraseña y recuperación ante mismatch de correo en login', async () => {
  const existingUser = makeMockUser({
    uid: 'uid-existing-login',
    email: 'staff.existente@equipo.com',
    displayName: 'Martín Vera',
    emailVerified: true,
    providerData: [{ providerId: 'password' } as any],
  });

  let resetSentTo = '';
  let claimedOpts: any = null;
  let logoutCount = 0;

  const renderLoginView = async (currentUser: FirebaseUser | null) => {
    await act(async () => {
      root!.render(
        React.createElement(InviteView, {
          token: 'member-comp_log-toklog1',
          isStagingOverride: false,
          firebaseOverride: {
            user: currentUser,
            collaboratorData: null,
            environmentAccessStatus: 'authorized',
            hasAccess: false,
            activeComplexId: null,
            loading: false,
            logout: async () => {
              logoutCount += 1;
            },
          },
          authDepsOverride: makeAuthDeps({
            signInWithEmailAndPasswordFn: async () => ({ user: existingUser } as any),
            sendPasswordResetEmailFn: async (_auth, targetEmail) => {
              resetSentTo = targetEmail;
            },
          }),
          validateFnOverride: async () => ({
            valid: true,
            isMemberInvite: true,
            complexId: 'comp_log',
            complexName: 'Complejo Nuevo',
          }),
          claimFnOverride: async (_t, _u, opts) => {
            claimedOpts = opts;
            return {
              success: true,
              complexId: 'comp_log',
              complexName: 'Complejo Nuevo',
              role: 'staff',
              isMemberInvite: true,
            };
          },
          onNavigateHome: () => {},
          onSuccess: () => {},
        })
      );
    });
  };

  await renderLoginView(null);

  // Paso 1: completar con un correo distinto inicialmente para verificar protección de mismatch en login
  await act(async () => {
    setNativeInputValue(container.querySelector('#onboarding-owner-name') as HTMLInputElement, 'Martín Vera');
    setNativeInputValue(container.querySelector('#onboarding-owner-phone') as HTMLInputElement, '+54 9 11 2233-4455');
    setNativeInputValue(container.querySelector('#onboarding-owner-email') as HTMLInputElement, 'otro.correo@equipo.com');
  });
  await act(async () => {
    (container.querySelector('[data-onboarding-action="advance-personal-data"]') as HTMLButtonElement).click();
  });

  // Paso 2 -> login integrado en EmailPasswordRegisterSection -> recuperar contraseña conservando token
  await act(async () => {
    const openLoginBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      (b.textContent || '').includes('Ya tenés cuenta')
    ) as HTMLButtonElement;
    assert.ok(openLoginBtn, 'Debe renderizar botón para abrir login existente');
    openLoginBtn.click();
  });
  await act(async () => {
    setNativeInputValue(container.querySelector('#auth-login-email') as HTMLInputElement, 'staff.existente@equipo.com');
  });

  const forgotBtn = Array.from(container.querySelectorAll('button')).find((b) =>
    (b.textContent || '').includes('¿Olvidaste tu contraseña?')
  ) as HTMLButtonElement;
  assert.ok(forgotBtn);
  await act(async () => {
    forgotBtn.click();
  });

  assert.equal(getPendingInviteToken(), 'member-comp_log-toklog1');
  assert.equal(
    resolvePostAuthActionReturnRoute({
      hasPendingOnboarding: false,
      pendingInviteToken: getPendingInviteToken(),
    }),
    '/invite/member-comp_log-toklog1'
  );

  await act(async () => {
    submitClosestForm(container.querySelector('[data-auth-action="password-reset-submit"]') as HTMLButtonElement);
  });
  assert.equal(resetSentTo, 'staff.existente@equipo.com');

  // Volver a login e iniciar sesión con correo diferente al declarado en Paso 1 -> dispara bloqueo de mismatch
  const backToLogin = Array.from(container.querySelectorAll('button')).find((b) =>
    (b.textContent || '').includes('Volver al inicio de sesión')
  ) as HTMLButtonElement;
  await act(async () => {
    backToLogin.click();
  });
  await act(async () => {
    setNativeInputValue(container.querySelector('#auth-login-password') as HTMLInputElement, 'ClaveExistente1');
  });
  await act(async () => {
    submitClosestForm(container.querySelector('[data-auth-action="email-login-submit"]') as HTMLButtonElement);
  });
  await renderLoginView(existingUser);

  assert.equal(claimedOpts, null, 'No debe reclamar cuando el correo autenticado difiere del declarado en Paso 1');
  assert.ok(container.querySelector('[data-invite-state="email-mismatch"]'));

  // Pulsar "Editar mis datos" debe permitir editar el correo sin quedar bloqueado ni volver a pisarse con user.email
  await act(async () => {
    (container.querySelector('[data-invite-action="edit-profile"]') as HTMLButtonElement).click();
  });
  const editEmailInput = container.querySelector('#onboarding-owner-email') as HTMLInputElement;
  assert.equal(editEmailInput.readOnly, false, 'Tras mismatch debe permitir corregir el correo en Paso 1');
  assert.equal(editEmailInput.value, 'otro.correo@equipo.com');

  await act(async () => {
    setNativeInputValue(editEmailInput, 'staff.existente@equipo.com');
  });
  await act(async () => {
    (container.querySelector('[data-onboarding-action="advance-personal-data"]') as HTMLButtonElement).click();
  });

  // Ya coincide -> ejecuta reclamo con los datos de Paso 1
  assert.equal(claimedOpts?.profile?.firstName, 'Martín');
  assert.equal(claimedOpts?.profile?.lastName, 'Vera');
  assert.equal(claimedOpts?.profile?.phone, '+5491122334455');
  assert.equal(claimedOpts?.profile?.email, 'staff.existente@equipo.com');

  // También verificar botón "Cerrar sesión y usar otra cuenta" desde estado mismatch
  resetRedirectConsumptionCacheForTests();
  saveInviteDraft({
    version: 1,
    token: 'member-comp_clean-tok1',
    step: 'auth',
    firstName: 'Persona',
    lastName: 'Uno',
    email: 'uno@equipo.com',
    phone: '+5491111111111',
    authMethod: 'google',
    authSubmissionState: 'idle',
    lastAuthError: null,
    updatedAtMs: Date.now(),
  });
  await act(async () => {
    root!.render(
      React.createElement(InviteView, {
        token: 'member-comp_clean-tok1',
        isStagingOverride: false,
        firebaseOverride: {
          user: existingUser,
          environmentAccessStatus: 'authorized',
          hasAccess: false,
          activeComplexId: null,
          loading: false,
          logout: async () => {
            logoutCount += 1;
          },
        },
        authDepsOverride: makeAuthDeps(),
        validateFnOverride: async () => ({
          valid: true,
          isMemberInvite: true,
          complexId: 'comp_clean',
          complexName: 'Club Limpio',
        }),
        onNavigateHome: () => {},
        onSuccess: () => {},
      })
    );
  });
  assert.ok(container.querySelector('[data-invite-state="email-mismatch"]'));
  await act(async () => {
    (container.querySelector('[data-invite-action="switch-account"]') as HTMLButtonElement).click();
  });
  assert.equal(logoutCount, 1);
  assert.equal(loadInviteDraft('member-comp_clean-tok1')?.authSubmissionState, 'idle');
});

test('9. Editar mis datos en Paso 2, sesión pre-autenticada (incompleta vs completa) y aislamiento entre tokens', async () => {
  const preAuthUser = makeMockUser({
    uid: 'uid-preauth',
    email: 'preauth@equipo.com',
    displayName: 'Elena Ruiz',
    emailVerified: true,
    providerData: [{ providerId: 'google.com' } as any],
  });

  let claimOpts: any = null;

  // A. Ronda "Editar mis datos" desde Paso 2 preserva los campos y actualiza el resumen
  await act(async () => {
    root!.render(
      React.createElement(InviteView, {
        token: 'member-comp_edit-tok1',
        isStagingOverride: true,
        firebaseOverride: { user: null, environmentAccessStatus: 'idle' },
        authDepsOverride: makeAuthDeps(),
        onNavigateHome: () => {},
        onSuccess: () => {},
      })
    );
  });

  await act(async () => {
    setNativeInputValue(container.querySelector('#onboarding-owner-name') as HTMLInputElement, 'Elena Ruiz');
    setNativeInputValue(container.querySelector('#onboarding-owner-phone') as HTMLInputElement, '+54 9 351 222-3344');
    setNativeInputValue(container.querySelector('#onboarding-owner-email') as HTMLInputElement, 'elena@equipo.com');
  });
  await act(async () => {
    (container.querySelector('[data-onboarding-action="advance-personal-data"]') as HTMLButtonElement).click();
  });
  assert.match(container.textContent || '', /2 de 2/);
  assert.equal((container.querySelector('#onboarding-register-email') as HTMLInputElement)?.value, 'elena@equipo.com');

  await act(async () => {
    (container.querySelector('[data-onboarding-action="back"]') as HTMLButtonElement).click();
  });
  assert.equal((container.querySelector('#onboarding-owner-name') as HTMLInputElement).value, 'Elena Ruiz');
  await act(async () => {
    setNativeInputValue(container.querySelector('#onboarding-owner-name') as HTMLInputElement, 'Elena María Ruiz');
  });
  await act(async () => {
    (container.querySelector('[data-onboarding-action="advance-personal-data"]') as HTMLButtonElement).click();
  });
  assert.equal(loadInviteDraft('member-comp_edit-tok1')?.firstName, 'Elena');
  assert.equal(loadInviteDraft('member-comp_edit-tok1')?.lastName, 'María Ruiz');
  assert.match(container.textContent || '', /2 de 2/);

  // B. Cambiar a otro token limpia estado previo (no hereda datos de otro token ni de sesión previa)
  await act(async () => {
    root!.render(
      React.createElement(InviteView, {
        token: 'member-comp_preauth-tok2',
        isStagingOverride: true,
        firebaseOverride: {
          user: preAuthUser,
          collaboratorData: {
            uid: 'uid-preauth',
            email: 'preauth@equipo.com',
            name: 'Elena Ruiz',
            firstName: 'Elena',
            lastName: 'Ruiz',
            phone: '',
            photoURL: null,
            activeComplexId: null,
            complexIds: [],
            memberships: [],
          },
          environmentAccessStatus: 'authorized',
          hasAccess: false,
          activeComplexId: null,
          loading: false,
        },
        authDepsOverride: makeAuthDeps(),
        validateFnOverride: async () => ({
          valid: true,
          isMemberInvite: true,
          complexId: 'comp_preauth',
          complexName: 'Club Preauth',
        }),
        claimFnOverride: async (_t, _u, opts) => {
          claimOpts = opts;
          return {
            success: true,
            complexId: 'comp_preauth',
            complexName: 'Club Preauth',
            role: 'staff',
            isMemberInvite: true,
          };
        },
        onNavigateHome: () => {},
        onSuccess: () => {},
      })
    );
  });

  // Aislamiento estricto: Paso 1 arranca vacío sin heredar datos del token anterior ni de collaboratorData
  assert.equal((container.querySelector('#onboarding-owner-name') as HTMLInputElement).value, '');
  assert.equal((container.querySelector('#onboarding-owner-email') as HTMLInputElement).value, '');
  assert.equal(claimOpts, null);

  await act(async () => {
    setNativeInputValue(container.querySelector('#onboarding-owner-name') as HTMLInputElement, 'Elena Ruiz');
    setNativeInputValue(container.querySelector('#onboarding-owner-phone') as HTMLInputElement, '+54 9 351 666-7788');
    setNativeInputValue(container.querySelector('#onboarding-owner-email') as HTMLInputElement, 'preauth@equipo.com');
  });
  await act(async () => {
    (container.querySelector('[data-onboarding-action="advance-personal-data"]') as HTMLButtonElement).click();
  });
  assert.equal(claimOpts?.profile?.phone, '+5493516667788');

  // C. Cambiar a tercer token con draft ya en step='auth' y usuario verificado con perfil completo en collaboratorData -> auto-reclama directamente
  claimOpts = null;
  saveInviteDraft({
    version: 1,
    token: 'member-comp_complete-tok3',
    step: 'auth',
    firstName: 'Elena',
    lastName: 'Ruiz',
    email: 'preauth@equipo.com',
    phone: '+5493516667788',
    authMethod: 'google',
    authSubmissionState: 'ready_to_claim',
    lastAuthError: null,
    updatedAtMs: Date.now(),
  });
  await act(async () => {
    root!.render(
      React.createElement(InviteView, {
        token: 'member-comp_complete-tok3',
        isStagingOverride: true,
        firebaseOverride: {
          user: preAuthUser,
          collaboratorData: {
            uid: 'uid-preauth',
            email: 'preauth@equipo.com',
            name: 'Elena Ruiz',
            firstName: 'Elena',
            lastName: 'Ruiz',
            phone: '+5493516667788',
            photoURL: null,
            activeComplexId: 'comp_old',
            complexIds: ['comp_old'],
            memberships: [{ complexId: 'comp_old', complexName: 'Otro', role: 'staff' }],
          },
          environmentAccessStatus: 'authorized',
          hasAccess: false,
          activeComplexId: null,
          loading: false,
        },
        authDepsOverride: makeAuthDeps(),
        validateFnOverride: async () => ({
          valid: true,
          isMemberInvite: true,
          complexId: 'comp_complete',
          complexName: 'Club Completo',
        }),
        claimFnOverride: async (_t, _u, opts) => {
          claimOpts = opts;
          return {
            success: true,
            complexId: 'comp_complete',
            complexName: 'Club Completo',
            role: 'staff',
            isMemberInvite: true,
          };
        },
        onNavigateHome: () => {},
        onSuccess: () => {},
      })
    );
  });
  assert.equal(claimOpts?.profile?.firstName, 'Elena');
  assert.equal(claimOpts?.profile?.phone, '+5493516667788');
});

test('10. Defecto #2: Recuperación real de Paso 1 tras email-mismatch con initialDraft (recarga, Google redirect, retorno de AccessDeniedView y sesión no verificada)', async () => {
  const token = 'member-comp_mismatch-tok1';
  const googleMismatchUser = makeMockUser({
    uid: 'uid-google-mismatch',
    email: 'otro.google@gmail.com',
    displayName: 'Carlos Otro',
    emailVerified: true,
    providerData: [{ providerId: 'google.com' } as any],
  });

  // Simular borrador persistido antes de recarga / Google redirect / retorno desde AccessDeniedView
  saveInviteDraft({
    version: 1,
    token,
    step: 'auth',
    firstName: 'Lucía',
    lastName: 'Fernández',
    email: 'declarado@equipo.com',
    phone: '+5491133445566',
    phoneCountryCode: 'AR',
    authMethod: 'google',
    authSubmissionState: 'ready_to_claim',
    lastAuthError: null,
    updatedAtMs: Date.now(),
  });

  let claimCalls = 0;
  let lastClaimOpts: any = null;
  let reloadCalls = 0;

  const renderMismatchInvite = async (targetUser: FirebaseUser | null) => {
    await act(async () => {
      root!.render(
        React.createElement(InviteView, {
          token,
          isStagingOverride: true,
          firebaseOverride: {
            user: targetUser,
            collaboratorData: targetUser
              ? {
                  uid: targetUser.uid,
                  email: targetUser.email || '',
                  firstName: 'Carlos',
                  lastName: 'Otro',
                  name: 'Carlos Otro',
                  phone: '+5491199998888',
                  photoURL: null,
                  activeComplexId: 'staging-sandbox-uid-google-mismatch',
                  complexIds: ['staging-sandbox-uid-google-mismatch'],
                  memberships: [
                    {
                      complexId: 'staging-sandbox-uid-google-mismatch',
                      complexName: 'Sandbox',
                      role: 'owner',
                    },
                  ],
                }
              : null,
            environmentAccessStatus: 'authorized',
            hasAccess: true,
            activeComplexId: 'staging-sandbox-uid-google-mismatch',
            loading: false,
            reloadCollaboratorData: async () => {
              reloadCalls += 1;
            },
          },
          authDepsOverride: makeAuthDeps(),
          validateFnOverride: async () => ({
            valid: true,
            isMemberInvite: true,
            complexId: 'comp_mismatch',
            complexName: 'Complejo Equipo',
            complexCountryCode: 'AR',
          }),
          claimFnOverride: async (_t, _u, opts) => {
            claimCalls += 1;
            lastClaimOpts = opts;
            return {
              success: true,
              complexId: 'comp_mismatch',
              complexName: 'Complejo Equipo',
              role: 'staff',
              isMemberInvite: true,
            };
          },
          onNavigateHome: () => {},
          onSuccess: () => {},
        })
      );
    });
  };

  // A. Montaje tras recarga / redirect / retorno de AccessDeniedView -> detecta email-mismatch y NO reclama
  await renderMismatchInvite(googleMismatchUser);
  assert.equal(claimCalls, 0);
  assert.ok(container.querySelector('[data-invite-state="email-mismatch"]'));
  assert.equal(container.querySelector('#onboarding-owner-name'), null);

  // B. Pulsar "Editar mis datos" -> habilita formulario Paso 1, preserva nombre/teléfono/correo y token
  await act(async () => {
    (container.querySelector('[data-invite-action="edit-profile"]') as HTMLButtonElement).click();
  });

  assert.equal(container.querySelector('[data-invite-state="email-mismatch"]'), null);
  const nameInput = container.querySelector('#onboarding-owner-name') as HTMLInputElement;
  const emailInput = container.querySelector('#onboarding-owner-email') as HTMLInputElement;
  const phoneInput = container.querySelector('#onboarding-owner-phone') as HTMLInputElement;
  assert.ok(nameInput && emailInput && phoneInput, 'Paso 1 debe quedar visible y editable');
  assert.equal(nameInput.value, 'Lucía Fernández');
  assert.equal(emailInput.value, 'declarado@equipo.com');
  assert.equal(emailInput.readOnly, false);
  assert.equal(loadInviteDraft(token)?.step, 'profile');
  assert.equal(getPendingInviteToken(), token);

  // C. Simular otra recarga con el draft ya en step='profile' -> debe seguir en Paso 1 editable sin volver a bloquear ni auto-reclamar
  await act(async () => {
    root!.unmount();
  });
  root = createRootFn(container);
  await renderMismatchInvite(googleMismatchUser);

  assert.equal(claimCalls, 0);
  assert.equal(container.querySelector('[data-invite-state="email-mismatch"]'), null);
  const reloadedEmailInput = container.querySelector('#onboarding-owner-email') as HTMLInputElement;
  assert.ok(reloadedEmailInput);
  assert.equal(reloadedEmailInput.readOnly, false);
  assert.equal((container.querySelector('#onboarding-owner-name') as HTMLInputElement).value, 'Lucía Fernández');

  // D. Intentar enviar con un tercer correo que sigue sin coincidir -> permanece bloqueado en mismatch sin reclamar
  await act(async () => {
    setNativeInputValue(reloadedEmailInput, 'tercero@equipo.com');
  });
  await act(async () => {
    (container.querySelector('[data-onboarding-action="advance-personal-data"]') as HTMLButtonElement).click();
  });
  assert.equal(claimCalls, 0);
  assert.ok(container.querySelector('[data-invite-state="email-mismatch"]'));

  // Volver a editar, corregir correo para que coincida con otro.google@gmail.com y avanzar -> reclama con datos personales preservados
  await act(async () => {
    (container.querySelector('[data-invite-action="edit-profile"]') as HTMLButtonElement).click();
  });
  await act(async () => {
    setNativeInputValue(container.querySelector('#onboarding-owner-email') as HTMLInputElement, 'otro.google@gmail.com');
  });
  await act(async () => {
    (container.querySelector('[data-onboarding-action="advance-personal-data"]') as HTMLButtonElement).click();
  });

  assert.equal(claimCalls, 1);
  assert.equal(lastClaimOpts?.profile?.firstName, 'Lucía');
  assert.equal(lastClaimOpts?.profile?.lastName, 'Fernández');
  assert.equal(lastClaimOpts?.profile?.phone, '+5491133445566');
  assert.equal(lastClaimOpts?.profile?.email, 'otro.google@gmail.com');
  assert.equal(reloadCalls, 0);

  // F. Mismo escenario con sesión NO verificada (emailVerified: false) -> "Editar mis datos" NO debe quedar oculto por email-verification-pending
  const unverifiedToken = 'member-comp_unverified_mismatch-tok2';
  saveInviteDraft({
    version: 1,
    token: unverifiedToken,
    step: 'auth',
    firstName: 'Sofía',
    lastName: 'Paz',
    email: 'sofia.declarada@equipo.com',
    phone: '+5493514445566',
    authMethod: 'email_password',
    authSubmissionState: 'awaiting_email_verification',
    lastAuthError: null,
    updatedAtMs: Date.now(),
  });
  const unverifiedUser = makeMockUser({
    uid: 'uid-unverified-mismatch',
    email: 'otra.noverificada@equipo.com',
    emailVerified: false,
  });

  await act(async () => {
    root!.render(
      React.createElement(InviteView, {
        token: unverifiedToken,
        isStagingOverride: false,
        firebaseOverride: {
          user: unverifiedUser,
          environmentAccessStatus: 'authorized',
          hasAccess: false,
          activeComplexId: null,
          loading: false,
        },
        authDepsOverride: makeAuthDeps(),
        validateFnOverride: async () => ({
          valid: true,
          isMemberInvite: true,
          complexId: 'comp_unverified_mismatch',
          complexName: 'Club Verificación',
        }),
        claimFnOverride: async () => {
          throw new Error('No debe reclamar con correo no verificado');
        },
        onNavigateHome: () => {},
        onSuccess: () => {},
      })
    );
  });

  assert.ok(container.querySelector('[data-invite-state="email-mismatch"]'));
  await act(async () => {
    (container.querySelector('[data-invite-action="edit-profile"]') as HTMLButtonElement).click();
  });

  assert.equal(container.querySelector('[data-invite-state="email-mismatch"]'), null);
  assert.ok(container.querySelector('#onboarding-owner-email'), 'Debe abrir Paso 1 editable aún con sesión no verificada');
  assert.equal(
    (container.querySelector('#onboarding-owner-email') as HTMLInputElement).value,
    'sofia.declarada@equipo.com'
  );

  // Corregir correo al de la sesión no verificada y avanzar -> pasa limpiamente a confirmación de correo sin reclamar
  await act(async () => {
    setNativeInputValue(
      container.querySelector('#onboarding-owner-email') as HTMLInputElement,
      'otra.noverificada@equipo.com'
    );
  });
  await act(async () => {
    (container.querySelector('[data-onboarding-action="advance-personal-data"]') as HTMLButtonElement).click();
  });
  assert.equal(container.querySelector('#onboarding-owner-email'), null);
  assert.match(container.textContent || '', /Confirmá tu casilla/i);
});

test('11. Defecto #1 Integración InviteView: espera transición del complejo previo/sandbox al nuevo complejo y entra sin timeout ni reloadCollaboratorData', async () => {
  const token = 'member-comp_stg-toksync1';
  const empUser = makeMockUser({
    uid: 'uid-sync-emp',
    email: 'sync.emp@equipo.com',
    displayName: 'Mateo Ríos',
    emailVerified: true,
  });

  saveInviteDraft({
    version: 1,
    token,
    step: 'auth',
    firstName: 'Mateo',
    lastName: 'Ríos',
    email: 'sync.emp@equipo.com',
    phone: '+5491155667788',
    authMethod: 'google',
    authSubmissionState: 'ready_to_claim',
    lastAuthError: null,
    updatedAtMs: Date.now(),
  });

  let reloadCalls = 0;
  let successPayload: { cid: string; name: string; meta: any } | null = null;

  const renderWithActiveComplex = async (activeComplexId: string, hasAccess = true) => {
    await act(async () => {
      root!.render(
        React.createElement(InviteView, {
          token,
          isStagingOverride: true,
          firebaseOverride: {
            user: empUser,
            environmentAccessStatus: 'authorized',
            hasAccess,
            activeComplexId,
            loading: false,
            reloadCollaboratorData: async () => {
              reloadCalls += 1;
            },
          },
          authDepsOverride: makeAuthDeps(),
          validateFnOverride: async () => ({
            valid: true,
            isMemberInvite: true,
            complexId: 'comp_stg',
            complexName: 'Complejo Destino',
          }),
          claimFnOverride: async () => ({
            success: true,
            complexId: 'comp_stg',
            complexName: 'Complejo Destino',
            role: 'staff',
            isMemberInvite: true,
          }),
          onNavigateHome: () => {},
          onSuccess: (cid, name, meta) => {
            successPayload = { cid, name, meta };
          },
        })
      );
    });
  };

  // Inicialmente el usuario tenía activo su sandbox previo -> reclama comp_stg
  await renderWithActiveComplex('staging-sandbox-uid-sync-emp', true);
  assert.equal(successPayload, null, 'No debe redirigir mientras activeComplexId siga siendo el complejo previo');
  assert.equal(reloadCalls, 0);

  // FirebaseContext sincroniza activeComplexId a comp_stg
  await renderWithActiveComplex('comp_stg', true);
  await act(async () => {
    await new Promise((r) => setTimeout(r, 420));
  });

  assert.deepEqual(successPayload, {
    cid: 'comp_stg',
    name: 'Complejo Destino',
    meta: { role: 'staff', isMemberInvite: true, memberDisplayName: 'Mateo Ríos' },
  });
  assert.equal(reloadCalls, 0, 'No debe necesitar reloadCollaboratorData ni clic de reintento');
});

test('12. Cierre 2 pasos: sin paso "3. Ingreso", sin tarjeta vacía ante race de login email/password ni recarga en idle/email_login_in_flight', async () => {
  const token = 'member-comp_stg-tok2step';
  const verifiedLoginUser = makeMockUser({
    uid: 'uid-login-race',
    email: 'race.login@equipo.com',
    displayName: 'Valentina Gómez',
    emailVerified: true,
    providerData: [{ providerId: 'password' } as any],
  });

  // A. Paso 1 y Paso 2 solo muestran "1. Perfil" y "2. Autenticación" (nunca "3. Ingreso")
  let claimCalls = 0;
  let beforeSubmitDraftState: string | null = null;
  let successMeta: any = null;

  const renderRaceInvite = async (
    currentUser: FirebaseUser | null,
    activeComplexId: string | null,
    hasAccess: boolean,
    authDepsOverride = makeAuthDeps()
  ) => {
    await act(async () => {
      root!.render(
        React.createElement(InviteView, {
          token,
          isStagingOverride: true,
          firebaseOverride: {
            user: currentUser,
            environmentAccessStatus: 'authorized',
            hasAccess,
            activeComplexId,
            loading: false,
          },
          authDepsOverride,
          validateFnOverride: async () => ({
            valid: true,
            isMemberInvite: true,
            complexId: 'comp_stg',
            complexName: 'Club Dos Pasos',
            complexCountryCode: 'AR',
          }),
          claimFnOverride: async () => {
            claimCalls += 1;
            return {
              success: true,
              complexId: 'comp_stg',
              complexName: 'Club Dos Pasos',
              role: 'staff',
              isMemberInvite: true,
            };
          },
          onNavigateHome: () => {},
          onSuccess: (cid, name, meta) => {
            successMeta = { cid, name, meta };
          },
        })
      );
    });
  };

  await renderRaceInvite(null, null, false);
  assert.match(container.textContent || '', /1 de 2/);
  assert.equal((container.textContent || '').includes('3. Ingreso'), false);

  // Completar Paso 1
  await act(async () => {
    setNativeInputValue(container.querySelector('#onboarding-owner-name') as HTMLInputElement, 'Valentina Gómez');
    setNativeInputValue(container.querySelector('#onboarding-owner-phone') as HTMLInputElement, '+54 9 11 4455-6677');
    setNativeInputValue(container.querySelector('#onboarding-owner-email') as HTMLInputElement, 'race.login@equipo.com');
  });
  await act(async () => {
    (container.querySelector('[data-onboarding-action="advance-personal-data"]') as HTMLButtonElement).click();
  });
  assert.match(container.textContent || '', /2 de 2/);
  assert.equal((container.textContent || '').includes('3. Ingreso'), false);

  // Abrir login email/password integrado en EmailPasswordRegisterSection -> probar error primero
  let resolveLogin!: (val: any) => void;
  const loginAuthDeps = makeAuthDeps({
    signInWithEmailAndPasswordFn: async () => {
      beforeSubmitDraftState = loadInviteDraft(token)?.authSubmissionState ?? null;
      return { user: verifiedLoginUser } as any;
    },
  });
  const failingAuthDeps = makeAuthDeps({
    signInWithEmailAndPasswordFn: async () => {
      beforeSubmitDraftState = loadInviteDraft(token)?.authSubmissionState ?? null;
      const err: any = new Error('auth/wrong-password');
      err.code = 'auth/wrong-password';
      throw err;
    },
  });

  await renderRaceInvite(null, null, false, failingAuthDeps);
  await act(async () => {
    const openLoginBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      (b.textContent || '').includes('Ya tenés cuenta')
    ) as HTMLButtonElement;
    assert.ok(openLoginBtn);
    openLoginBtn.click();
  });
  await act(async () => {
    setNativeInputValue(container.querySelector('#auth-login-password') as HTMLInputElement, 'ClaveIncorrecta1');
  });
  await act(async () => {
    submitClosestForm(container.querySelector('[data-auth-action="email-login-submit"]') as HTMLButtonElement);
  });
  assert.equal(loadInviteDraft(token)?.authSubmissionState, 'idle');
  assert.equal(loadInviteDraft(token)?.email, 'race.login@equipo.com');
  assert.equal(claimCalls, 0);

  // B. Simular race real: Firebase dispara onAuthStateChanged ANTES de que onSuccess escriba ready_to_claim
  const pendingAuthDeps = makeAuthDeps({
    signInWithEmailAndPasswordFn: () =>
      new Promise((resolve) => {
        beforeSubmitDraftState = loadInviteDraft(token)?.authSubmissionState ?? null;
        resolveLogin = resolve;
      }),
  });
  await renderRaceInvite(null, null, false, pendingAuthDeps);
  await act(async () => {
    setNativeInputValue(container.querySelector('#auth-login-password') as HTMLInputElement, 'ClaveCorrecta1');
  });
  await act(async () => {
    submitClosestForm(container.querySelector('[data-auth-action="email-login-submit"]') as HTMLButtonElement);
  });

  // FirebaseContext entrega el usuario verificado antes de que resuelva signInWithEmailAndPasswordFn
  await renderRaceInvite(verifiedLoginUser, null, false, loginAuthDeps);
  assert.equal(claimCalls, 1, 'Debe reclamar automáticamente sin esperar ready_to_claim ni quedar en tarjeta vacía');
  assert.equal((container.textContent || '').includes('3. Ingreso'), false);

  await renderRaceInvite(verifiedLoginUser, 'comp_stg', true, loginAuthDeps);
  await act(async () => {
    await new Promise((r) => setTimeout(r, 420));
  });
  assert.deepEqual(successMeta, {
    cid: 'comp_stg',
    name: 'Club Dos Pasos',
    meta: { role: 'staff', isMemberInvite: true, memberDisplayName: 'Valentina Gómez' },
  });
  await act(async () => {
    resolveLogin({ user: verifiedLoginUser });
  });

  // C. Simular recarga con step='auth' y authSubmissionState='idle' (usuario ya autenticado y verificado)
  const reloadToken = 'member-comp_stg-tokidle';
  saveInviteDraft({
    version: 1,
    token: reloadToken,
    step: 'auth',
    firstName: 'Valentina',
    lastName: 'Gómez',
    email: 'race.login@equipo.com',
    phone: '+5491144556677',
    authMethod: 'email_password',
    authSubmissionState: 'idle',
    lastAuthError: null,
    updatedAtMs: Date.now(),
  });
  let idleReloadClaims = 0;
  await act(async () => {
    root!.unmount();
  });
  root = createRootFn(container);
  await act(async () => {
    root!.render(
      React.createElement(InviteView, {
        token: reloadToken,
        isStagingOverride: true,
        firebaseOverride: {
          user: verifiedLoginUser,
          environmentAccessStatus: 'authorized',
          hasAccess: true,
          activeComplexId: 'comp_stg',
          loading: false,
        },
        authDepsOverride: makeAuthDeps(),
        validateFnOverride: async () => ({
          valid: true,
          isMemberInvite: true,
          complexId: 'comp_stg',
          complexName: 'Club Dos Pasos',
          complexCountryCode: 'AR',
        }),
        claimFnOverride: async () => {
          idleReloadClaims += 1;
          return {
            success: true,
            complexId: 'comp_stg',
            complexName: 'Club Dos Pasos',
            role: 'staff',
            isMemberInvite: true,
          };
        },
        onNavigateHome: () => {},
        onSuccess: () => {},
      })
    );
  });
  assert.equal(idleReloadClaims, 1, 'Recarga en step=auth + idle con usuario verificado debe reclamar automáticamente');
  assert.equal((container.textContent || '').includes('3. Ingreso'), false);
});

test('13. Retorno de Google Redirect desde step=profile y resguardo ante perfil inválido en step=auth', async () => {
  // A. Google Redirect retorna con draft válido pero estado inicial en profile -> pasa a auth y reclama
  const redirectToken = 'member-comp_stg-tokredir';
  const redirectUser = makeMockUser({
    uid: 'uid-google-redir',
    email: 'redir.user@gmail.com',
    displayName: 'Tomás Díaz',
    emailVerified: true,
  });
  saveInviteDraft({
    version: 1,
    token: redirectToken,
    step: 'profile',
    firstName: 'Tomás',
    lastName: 'Díaz',
    email: 'redir.user@gmail.com',
    phone: '+5491166778899',
    authMethod: 'google',
    authSubmissionState: 'idle',
    lastAuthError: null,
    updatedAtMs: Date.now(),
  });

  let redirectClaimCalls = 0;
  await act(async () => {
    root!.render(
      React.createElement(InviteView, {
        token: redirectToken,
        isStagingOverride: true,
        firebaseOverride: {
          user: redirectUser,
          environmentAccessStatus: 'authorized',
          hasAccess: false,
          activeComplexId: null,
          loading: false,
        },
        authDepsOverride: makeAuthDeps({
          getRedirectResultFn: async () => ({ user: redirectUser } as any),
        }),
        validateFnOverride: async () => ({
          valid: true,
          isMemberInvite: true,
          complexId: 'comp_stg',
          complexName: 'Club Redirect',
          complexCountryCode: 'AR',
        }),
        claimFnOverride: async () => {
          redirectClaimCalls += 1;
          return {
            success: true,
            complexId: 'comp_stg',
            complexName: 'Club Redirect',
            role: 'staff',
            isMemberInvite: true,
          };
        },
        onNavigateHome: () => {},
        onSuccess: () => {},
      })
    );
  });
  assert.equal(redirectClaimCalls, 1, 'Al regresar de Google Redirect con perfil completo debe pasar a auth y reclamar');

  // B. Usuario verificado en step=auth pero con teléfono inválido -> regresa a Paso 1 editable en vez de tarjeta vacía
  const badProfileToken = 'member-comp_stg-tokbad';
  const badProfileUser = makeMockUser({
    uid: 'uid-bad-phone',
    email: 'bad.phone@equipo.com',
    emailVerified: true,
  });
  saveInviteDraft({
    version: 1,
    token: badProfileToken,
    step: 'auth',
    firstName: 'Ana',
    lastName: 'Ruiz',
    email: 'bad.phone@equipo.com',
    phone: '123',
    authMethod: 'email_password',
    authSubmissionState: 'idle',
    lastAuthError: null,
    updatedAtMs: Date.now(),
  });
  let badProfileClaims = 0;
  await act(async () => {
    root!.unmount();
  });
  root = createRootFn(container);
  await act(async () => {
    root!.render(
      React.createElement(InviteView, {
        token: badProfileToken,
        isStagingOverride: true,
        firebaseOverride: {
          user: badProfileUser,
          environmentAccessStatus: 'authorized',
          hasAccess: false,
          activeComplexId: null,
          loading: false,
        },
        authDepsOverride: makeAuthDeps(),
        validateFnOverride: async () => ({
          valid: true,
          isMemberInvite: true,
          complexId: 'comp_stg',
          complexName: 'Club Guard',
          complexCountryCode: 'AR',
        }),
        claimFnOverride: async () => {
          badProfileClaims += 1;
          return {
            success: true,
            complexId: 'comp_stg',
            complexName: 'Club Guard',
            role: 'staff',
            isMemberInvite: true,
          };
        },
        onNavigateHome: () => {},
        onSuccess: () => {},
      })
    );
  });
  assert.equal(badProfileClaims, 0);
  assert.ok(container.querySelector('#onboarding-owner-phone'), 'Debe volver a Paso 1 editable y nunca quedar en pantalla vacía');
});

test('14. Reintento ante fallo de red con usuario verificado (registeredPendingUser): preserva phoneCountryCode y entra sin duplicar', async () => {
  const token = 'member-comp_uy-tokretry';
  const verifiedPending = makeMockUser({
    uid: 'uid-retry-pending',
    email: 'uy.retry@equipo.com',
    displayName: 'Diego Silva',
    emailVerified: false,
  });
  const verifiedReloaded = makeMockUser({
    uid: 'uid-retry-pending',
    email: 'uy.retry@equipo.com',
    displayName: 'Diego Silva',
    emailVerified: true,
  });

  saveInviteDraft({
    version: 1,
    token,
    step: 'auth',
    firstName: 'Diego',
    lastName: 'Silva',
    email: 'uy.retry@equipo.com',
    phone: '+59899123456',
    phoneCountryCode: 'UY',
    authMethod: 'email_password',
    authSubmissionState: 'ready_to_claim',
    lastAuthError: null,
    updatedAtMs: Date.now(),
  });

  const claimAttempts: any[] = [];
  let shouldFail = true;
  let successPayload: any = null;

  const renderRetry = async (activeComplexId: string | null, hasAccess: boolean) => {
    await act(async () => {
      root!.render(
        React.createElement(InviteView, {
          token,
          isStagingOverride: false,
          firebaseOverride: {
            user: null,
            environmentAccessStatus: 'authorized',
            hasAccess,
            activeComplexId,
            loading: false,
            refreshCurrentUser: async () => verifiedReloaded,
          },
          authDepsOverride: makeAuthDeps({
            signInWithEmailAndPasswordFn: async () => ({ user: verifiedPending } as any),
          }),
          validateFnOverride: async () => ({
            valid: true,
            isMemberInvite: true,
            complexId: 'comp_uy',
            complexName: 'Complejo Montevideo',
            complexCountryCode: 'UY',
          }),
          claimFnOverride: async (_t, _u, opts) => {
            claimAttempts.push(opts);
            if (shouldFail) {
              throw new Error('Error de red temporal al conectar.');
            }
            return {
              success: true,
              complexId: 'comp_uy',
              complexName: 'Complejo Montevideo',
              role: 'staff',
              isMemberInvite: true,
            };
          },
          onNavigateHome: () => {},
          onSuccess: (cid, name, meta) => {
            successPayload = { cid, name, meta };
          },
        })
      );
    });
  };

  // Inicia sesión no verificado en registeredPendingUser (user de FirebaseContext sigue null)
  await renderRetry(null, false);
  await act(async () => {
    const openLoginBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      (b.textContent || '').includes('Ya tenés cuenta')
    ) as HTMLButtonElement;
    assert.ok(openLoginBtn, 'Debe renderizar botón para abrir login existente');
    openLoginBtn.click();
  });
  await act(async () => {
    setNativeInputValue(container.querySelector('#auth-login-password') as HTMLInputElement, 'ClaveUy123');
  });
  await act(async () => {
    submitClosestForm(container.querySelector('[data-auth-action="email-login-submit"]') as HTMLButtonElement);
  });

  // Simular clic en "Ya verifiqué mi correo" -> pasa a verifiedReloaded -> primer reclamo falla por red
  const checkVerifiedBtn = container.querySelector('[data-auth-action="verify-email-recheck"]') as HTMLButtonElement;
  assert.ok(checkVerifiedBtn, 'Debe renderizarse el botón para verificar el correo');
  await act(async () => {
    checkVerifiedBtn.click();
  });

  assert.equal(claimAttempts.length, 1, 'No debe entrar en bucle infinito ante fallo de red');
  assert.match(container.textContent || '', /Error de red temporal/);
  const retryBtn = container.querySelector('[data-invite-action="retry-claim"]') as HTMLButtonElement;
  assert.ok(retryBtn, 'Debe mostrar botón Reintentar vinculación incluso cuando solo registeredPendingUser está verificado');

  // Reintentar con éxito -> conserva phoneCountryCode 'UY' y entra automáticamente
  shouldFail = false;
  await act(async () => {
    retryBtn.click();
  });
  assert.equal(claimAttempts.length, 2);
  assert.equal(claimAttempts[1]?.profile?.phoneCountryCode, 'UY');
  assert.equal(claimAttempts[1]?.profile?.phone, '+59899123456');

  await renderRetry('comp_uy', true);
  await act(async () => {
    await new Promise((r) => setTimeout(r, 420));
  });
  assert.deepEqual(successPayload, {
    cid: 'comp_uy',
    name: 'Complejo Montevideo',
    meta: { role: 'staff', isMemberInvite: true, memberDisplayName: 'Diego Silva' },
  });
});

test('15. handleRetryClaim: error persistente, usuario no verificado, identidad no coincidente y prevención de concurrencia', async () => {
  // A. Error persistente después de reintentar -> mantiene error, botón Reintentar vinculación y Editar mis datos
  const persistToken = 'member-comp_uy-tokpersist';
  const verifiedUser = makeMockUser({
    uid: 'uid-retry-persist',
    email: 'persist@equipo.com',
    displayName: 'Clara Méndez',
    emailVerified: true,
  });
  saveInviteDraft({
    version: 1,
    token: persistToken,
    step: 'auth',
    firstName: 'Clara',
    lastName: 'Méndez',
    email: 'persist@equipo.com',
    phone: '+59899555666',
    phoneCountryCode: 'UY',
    authMethod: 'google',
    authSubmissionState: 'ready_to_claim',
    lastAuthError: null,
    updatedAtMs: Date.now(),
  });

  let persistCalls = 0;
  let lastMeta: any = null;
  await act(async () => {
    root!.render(
      React.createElement(InviteView, {
        token: persistToken,
        isStagingOverride: false,
        firebaseOverride: {
          user: verifiedUser,
          environmentAccessStatus: 'authorized',
          hasAccess: false,
          activeComplexId: null,
          loading: false,
        },
        authDepsOverride: makeAuthDeps(),
        validateFnOverride: async () => ({
          valid: true,
          isMemberInvite: true,
          complexId: 'comp_uy',
          complexName: 'Club Persistencia',
          complexCountryCode: 'UY',
        }),
        claimFnOverride: async () => {
          persistCalls += 1;
          throw new Error(`Fallo persistente #${persistCalls}`);
        },
        onNavigateHome: () => {},
        onSuccess: (_cid, _name, meta) => {
          lastMeta = meta;
        },
      })
    );
  });

  assert.equal(persistCalls, 1);
  assert.match(container.textContent || '', /Fallo persistente #1/);
  const persistRetryBtn = container.querySelector('[data-invite-action="retry-claim"]') as HTMLButtonElement;
  assert.ok(persistRetryBtn, 'Debe renderizar Reintentar vinculación');
  assert.match(container.textContent || '', /Editar mis datos/);

  await act(async () => {
    persistRetryBtn.click();
  });
  assert.equal(persistCalls, 2);
  assert.match(container.textContent || '', /Fallo persistente #2/);
  assert.ok(container.querySelector('[data-invite-action="retry-claim"]'), 'Debe seguir permitiendo reintentar');
  assert.equal(lastMeta, null);

  // B. Usuario no verificado -> NO debe mostrar botón Reintentar vinculación ni ejecutar claim
  await act(async () => {
    root!.unmount();
  });
  root = createRootFn(container);
  const unverifiedToken = 'member-comp_uy-tokunver';
  saveInviteDraft({
    version: 1,
    token: unverifiedToken,
    step: 'auth',
    firstName: 'Nico',
    lastName: 'Paz',
    email: 'nico@equipo.com',
    phone: '+59899111222',
    phoneCountryCode: 'UY',
    authMethod: 'email_password',
    authSubmissionState: 'awaiting_email_verification',
    lastAuthError: 'Error previo',
    updatedAtMs: Date.now(),
  });
  let unverifiedClaims = 0;
  await act(async () => {
    root!.render(
      React.createElement(InviteView, {
        token: unverifiedToken,
        isStagingOverride: false,
        firebaseOverride: {
          user: makeMockUser({ uid: 'uid-unver', email: 'nico@equipo.com', emailVerified: false }),
          environmentAccessStatus: 'authorized',
          hasAccess: false,
          activeComplexId: null,
          loading: false,
        },
        authDepsOverride: makeAuthDeps(),
        validateFnOverride: async () => ({
          valid: true,
          isMemberInvite: true,
          complexId: 'comp_uy',
          complexName: 'Club Persistencia',
        }),
        claimFnOverride: async () => {
          unverifiedClaims += 1;
          return { success: true, complexId: 'comp_uy', complexName: 'Club Persistencia', role: 'staff', isMemberInvite: true };
        },
        onNavigateHome: () => {},
        onSuccess: () => {},
      })
    );
  });
  assert.equal(container.querySelector('[data-invite-action="retry-claim"]'), null);
  assert.equal(unverifiedClaims, 0);

  // C. Identidad no coincidente -> NO debe mostrar botón Reintentar vinculación ni ejecutar claim
  await act(async () => {
    root!.unmount();
  });
  root = createRootFn(container);
  const mismatchToken = 'member-comp_uy-tokmm';
  saveInviteDraft({
    version: 1,
    token: mismatchToken,
    step: 'auth',
    firstName: 'Laura',
    lastName: 'Gil',
    email: 'laura@equipo.com',
    phone: '+59899333444',
    phoneCountryCode: 'UY',
    authMethod: 'google',
    authSubmissionState: 'idle',
    lastAuthError: 'Error previo',
    updatedAtMs: Date.now(),
  });
  let mismatchClaims = 0;
  await act(async () => {
    root!.render(
      React.createElement(InviteView, {
        token: mismatchToken,
        isStagingOverride: false,
        firebaseOverride: {
          user: makeMockUser({ uid: 'uid-other', email: 'otro@equipo.com', emailVerified: true }),
          environmentAccessStatus: 'authorized',
          hasAccess: false,
          activeComplexId: null,
          loading: false,
        },
        authDepsOverride: makeAuthDeps(),
        validateFnOverride: async () => ({
          valid: true,
          isMemberInvite: true,
          complexId: 'comp_uy',
          complexName: 'Club Persistencia',
        }),
        claimFnOverride: async () => {
          mismatchClaims += 1;
          return { success: true, complexId: 'comp_uy', complexName: 'Club Persistencia', role: 'staff', isMemberInvite: true };
        },
        onNavigateHome: () => {},
        onSuccess: () => {},
      })
    );
  });
  assert.ok(container.querySelector('[data-invite-state="email-mismatch"]'));
  assert.equal(container.querySelector('[data-invite-action="retry-claim"]'), null);
  assert.equal(mismatchClaims, 0);

  // D. Prevención de ejecuciones simultáneas + conservación de metadatos del miembro
  await act(async () => {
    root!.unmount();
  });
  root = createRootFn(container);
  const concurrentToken = 'member-comp_uy-tokconc';
  saveInviteDraft({
    version: 1,
    token: concurrentToken,
    step: 'auth',
    firstName: 'Pedro',
    lastName: 'Suárez',
    email: 'pedro@equipo.com',
    phone: '+59899777888',
    phoneCountryCode: 'UY',
    authMethod: 'google',
    authSubmissionState: 'ready_to_claim',
    lastAuthError: null,
    updatedAtMs: Date.now(),
  });
  const concurrentClaims: any[] = [];
  let resolveRetry!: (val: any) => void;
  let concurrentAttempt = 0;
  let concurrentSuccess: any = null;
  const concUser = makeMockUser({ uid: 'uid-conc', email: 'pedro@equipo.com', displayName: 'Pedro Suárez', emailVerified: true });

  const renderConcurrent = async (activeComplexId: string | null, hasAccess: boolean) => {
    await act(async () => {
      root!.render(
        React.createElement(InviteView, {
          token: concurrentToken,
          isStagingOverride: false,
          firebaseOverride: {
            user: concUser,
            environmentAccessStatus: 'authorized',
            hasAccess,
            activeComplexId,
            loading: false,
          },
          authDepsOverride: makeAuthDeps(),
          validateFnOverride: async () => ({
            valid: true,
            isMemberInvite: true,
            complexId: 'comp_uy',
            complexName: 'Club Concurrente',
            complexCountryCode: 'UY',
          }),
          claimFnOverride: async (_t, _u, opts) => {
            concurrentAttempt += 1;
            concurrentClaims.push(opts);
            if (concurrentAttempt === 1) {
              throw new Error('Timeout de red');
            }
            return new Promise((resolve) => {
              resolveRetry = resolve;
            });
          },
          onNavigateHome: () => {},
          onSuccess: (cid, name, meta) => {
            concurrentSuccess = { cid, name, meta };
          },
        })
      );
    });
  };

  await renderConcurrent(null, false);
  assert.equal(concurrentAttempt, 1);
  const concRetryBtn = container.querySelector('[data-invite-action="retry-claim"]') as HTMLButtonElement;
  assert.ok(concRetryBtn);

  // Dos clics sincrónicos sobre Reintentar vinculación -> solo 1 llamada adicional en vuelo
  await act(async () => {
    concRetryBtn.click();
    concRetryBtn.click();
  });
  assert.equal(concurrentAttempt, 2, 'No debe disparar dos ejecuciones simultáneas');
  assert.equal(concurrentClaims[1]?.profile?.firstName, 'Pedro');
  assert.equal(concurrentClaims[1]?.profile?.lastName, 'Suárez');
  assert.equal(concurrentClaims[1]?.profile?.phone, '+59899777888');
  assert.equal(concurrentClaims[1]?.profile?.phoneCountryCode, 'UY');

  await act(async () => {
    resolveRetry({
      success: true,
      complexId: 'comp_uy',
      complexName: 'Club Concurrente',
      role: 'manager',
      isMemberInvite: true,
    });
  });
  await renderConcurrent('comp_uy', true);
  await act(async () => {
    await new Promise((r) => setTimeout(r, 420));
  });
  assert.deepEqual(concurrentSuccess, {
    cid: 'comp_uy',
    name: 'Club Concurrente',
    meta: { role: 'manager', isMemberInvite: true, memberDisplayName: 'Pedro Suárez' },
  });
});
