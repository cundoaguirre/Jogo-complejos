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
import { resolvePostAuthActionReturnRoute } from '../src/lib/authEntryResolution';
import {
  INVITE_DRAFT_STORAGE_KEY,
  clearInviteDraft,
  getPendingInviteToken,
  loadInviteDraft,
  markInviteDraftCompleted,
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

test('1. Validación de perfil personal, helpers de nombres, borrador persistente y retorno /auth/action', () => {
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

  saveInviteDraft({
    version: 1,
    token: 'member-comp_a-tok1',
    firstName: 'Lucas',
    lastName: 'Gómez',
    email: 'lucas@equipo.com',
    phone: '+5493516001122',
    authMethod: 'email_password',
    authSubmissionState: 'awaiting_email_verification',
    lastAuthError: null,
    updatedAtMs: Date.now(),
  });

  assert.equal(getPendingInviteToken(), 'member-comp_a-tok1');
  assert.equal(
    resolvePostAuthActionReturnRoute({
      hasPendingOnboarding: false,
      pendingInviteToken: getPendingInviteToken(),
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

test('2. InviteView Staging sin autorización ejecuta 0 lecturas a Firestore y Google popup solicita datos personales faltantes antes de reclamar', async () => {
  let validateCalls = 0;

  // 2A. Staging sin autorizar -> 0 lecturas de Firestore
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

  // 2B. Staging autorizado + flujo Google -> completa teléfono y entra al dashboard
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

  const googleBtn = container.querySelector('[data-invite-action="google-signin"]') as HTMLButtonElement;
  assert.ok(googleBtn);
  await act(async () => {
    googleBtn.click();
  });

  // Llega el usuario autenticado por Google -> valida token 1 vez y muestra formulario personal prellenado sin teléfono
  await renderWithState({ user: googleUser });
  assert.equal(validateCalls, 1);
  const firstInput = container.querySelector('#invite-profile-firstname') as HTMLInputElement;
  const lastInput = container.querySelector('#invite-profile-lastname') as HTMLInputElement;
  const phoneInput = container.querySelector('#invite-profile-phone') as HTMLInputElement;
  const emailInput = container.querySelector('#invite-profile-email') as HTMLInputElement;
  assert.equal(firstInput.value, 'Ana');
  assert.equal(lastInput.value, 'Pérez');
  assert.equal(emailInput.value, 'ana.perez@gmail.com');
  assert.equal(emailInput.readOnly, true);

  // Enviar sin teléfono no reclama
  const confirmBtn = container.querySelector('[data-invite-action="confirm-profile-join"]') as HTMLButtonElement;
  await act(async () => {
    submitClosestForm(confirmBtn);
  });
  assert.equal(claimPayload, null);
  assert.match(container.textContent || '', /Ingresá tu teléfono personal/);

  // Completar teléfono y confirmar
  await act(async () => {
    setNativeInputValue(phoneInput, '+54 9 11 4555-7890');
  });
  await act(async () => {
    submitClosestForm(confirmBtn);
  });

  assert.equal(claimPayload?.profile?.firstName, 'Ana');
  assert.equal(claimPayload?.profile?.lastName, 'Pérez');
  assert.equal(claimPayload?.profile?.phone, '+54 9 11 4555-7890');
  assert.equal(claimPayload?.profile?.email, 'ana.perez@gmail.com');
  assert.equal(reloadedComplexId, 'comp_stg');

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
    meta: { role: 'staff', isMemberInvite: true },
  });
  assert.equal(dom.window.localStorage.getItem(INVITE_DRAFT_STORAGE_KEY), null);
});

test('3. InviteView: Google redirect fallback conserva retorno y maneja error auth/email-already-in-use al registrarse', async () => {
  const redirectUser = makeMockUser({
    uid: 'uid-redirect-emp',
    email: 'redir@equipo.com',
    displayName: 'Carlos Ruiz',
    emailVerified: true,
    providerData: [{ providerId: 'google.com' } as any],
  });

  let redirectCalled = false;
  await act(async () => {
    root!.render(
      React.createElement(InviteView, {
        token: 'member-comp_r-tokr1',
        isStagingOverride: false,
        firebaseOverride: {
          user: null,
          environmentAccessStatus: 'authorized',
          hasAccess: false,
          activeComplexId: null,
          loading: false,
        },
        authDepsOverride: makeAuthDeps({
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
        }),
        validateFnOverride: async () => ({
          valid: true,
          isMemberInvite: true,
          complexId: 'comp_r',
          complexName: 'Club Sur',
        }),
        onNavigateHome: () => {},
        onSuccess: () => {},
      })
    );
  });

  const googleBtn = container.querySelector('[data-invite-action="google-signin"]') as HTMLButtonElement;
  await act(async () => {
    googleBtn.click();
  });
  assert.equal(redirectCalled, true);

  // Abrir registro con email/contraseña y probar auth/email-already-in-use -> sugerencia de login con correo prellenado
  const regOpenBtn = container.querySelector('[data-invite-action="open-email-register"]') as HTMLButtonElement;
  await act(async () => {
    regOpenBtn.click();
  });

  await act(async () => {
    setNativeInputValue(container.querySelector('#invite-reg-firstname') as HTMLInputElement, 'Lucas');
    setNativeInputValue(container.querySelector('#invite-reg-lastname') as HTMLInputElement, 'Gómez');
    setNativeInputValue(container.querySelector('#invite-reg-phone') as HTMLInputElement, '+54 9 351 777-8899');
    setNativeInputValue(container.querySelector('#invite-reg-email') as HTMLInputElement, 'existente@equipo.com');
    setNativeInputValue(container.querySelector('#invite-reg-password') as HTMLInputElement, 'ClaveSegura123');
    setNativeInputValue(container.querySelector('#invite-reg-confirm-password') as HTMLInputElement, 'ClaveSegura123');
  });

  const regSubmitBtn = container.querySelector('[data-invite-action="submit-email-register"]') as HTMLButtonElement;
  await act(async () => {
    submitClosestForm(regSubmitBtn);
  });

  assert.match(container.textContent || '', /Ya existe una cuenta con este correo/);
  const switchLoginBtn = Array.from(container.querySelectorAll('button')).find((b) =>
    (b.textContent || '').includes('Iniciar sesión con existente@equipo.com')
  ) as HTMLButtonElement;
  assert.ok(switchLoginBtn);
  await act(async () => {
    switchLoginBtn.click();
  });
  const loginEmailInput = container.querySelector('#auth-login-email') as HTMLInputElement;
  assert.equal(loginEmailInput.value, 'existente@equipo.com');

  // Simular retorno de redirect en nueva instancia
  await act(async () => {
    root!.render(
      React.createElement(InviteView, {
        token: 'member-comp_r-tokr1',
        isStagingOverride: false,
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
          complexId: 'comp_r',
          complexName: 'Club Sur',
        }),
        onNavigateHome: () => {},
        onSuccess: () => {},
      })
    );
  });
  assert.equal((container.querySelector('#invite-profile-firstname') as HTMLInputElement).value, 'Carlos');
});

test('4. Registro email/contraseña + verificación de correo + auto-reclamo sin pedir datos dos veces', async () => {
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
  await act(async () => {
    (container.querySelector('[data-invite-action="open-email-register"]') as HTMLButtonElement).click();
  });

  await act(async () => {
    setNativeInputValue(container.querySelector('#invite-reg-firstname') as HTMLInputElement, 'Sofía');
    setNativeInputValue(container.querySelector('#invite-reg-lastname') as HTMLInputElement, 'Martínez');
    setNativeInputValue(container.querySelector('#invite-reg-phone') as HTMLInputElement, '+54 9 11 5555-1010');
    setNativeInputValue(container.querySelector('#invite-reg-email') as HTMLInputElement, 'nuevo@equipo.com');
    setNativeInputValue(container.querySelector('#invite-reg-password') as HTMLInputElement, 'PassValida99');
    setNativeInputValue(container.querySelector('#invite-reg-confirm-password') as HTMLInputElement, 'PassValida99');
  });

  await act(async () => {
    submitClosestForm(container.querySelector('[data-invite-action="submit-email-register"]') as HTMLButtonElement);
  });

  assert.equal(verifySent, true);
  assert.equal(claimedOpts, null);
  assert.match(container.textContent || '', /Confirmá tu casilla para completar tu incorporación al complejo/);
  assert.equal(loadInviteDraft('member-comp_em-tokem1')?.authSubmissionState, 'awaiting_email_verification');

  // Simular retorno verificado -> debe reclamar automáticamente SIN mostrar de nuevo el form personal
  await renderFlow(verifiedUser);
  assert.equal(claimedOpts?.profile?.firstName, 'Sofía');
  assert.equal(claimedOpts?.profile?.lastName, 'Martínez');
  assert.equal(claimedOpts?.profile?.phone, '+54 9 11 5555-1010');
  assert.equal(claimedOpts?.requireVerifiedEmail, true);
});

test('5. Staging AccessDeniedView preserva invitación pendiente en email_unverified y not_registered (UID allowlist)', async () => {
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

test('6. Telemetría Firestore, atomicidad, ubicación exacta de datos personales, idempotencia y protección de rol/email en claimSaasInvitation', async () => {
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
  assert.equal(newColab.phone, '+54 9 351 444-3322');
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
});

test('7. Integración App.tsx: preserva retorno de reset/verificación, omite WelcomeCelebrationModal para empleados y mantiene login por defecto', () => {
  const appSrc = fs.readFileSync(path.join(ROOT_DIR, 'src', 'App.tsx'), 'utf8');
  assert.equal(appSrc.includes('resolvePostAuthActionReturnRoute'), true);
  assert.equal(appSrc.includes('if (inviteToken) return;'), true);
  assert.equal(appSrc.includes("meta?.isMemberInvite || (meta?.role && meta.role !== 'owner')"), true);
  assert.equal(appSrc.includes('pendingInviteToken={effectivePendingInviteToken}'), true);
});

test('8. Login existente con correo/contraseña y recuperación de contraseña mantienen el token de invitación', async () => {
  const existingUser = makeMockUser({
    uid: 'uid-existing-login',
    email: 'staff.existente@equipo.com',
    displayName: 'Martín Vera',
    emailVerified: true,
    providerData: [{ providerId: 'password' } as any],
  });

  let resetSentTo = '';
  let autoClaimedOpts: any = null;

  const renderLoginView = async (currentUser: FirebaseUser | null) => {
    await act(async () => {
      root!.render(
        React.createElement(InviteView, {
          token: 'member-comp_log-toklog1',
          isStagingOverride: false,
          firebaseOverride: {
            user: currentUser,
            collaboratorData: currentUser
              ? {
                  uid: 'uid-existing-login',
                  email: 'staff.existente@equipo.com',
                  name: 'Martín Vera',
                  firstName: 'Martín',
                  lastName: 'Vera',
                  phone: '+5491122334455',
                  photoURL: null,
                  activeComplexId: 'comp_old',
                  complexIds: ['comp_old'],
                  memberships: [
                    { complexId: 'comp_old', complexName: 'Complejo Viejo', role: 'staff' },
                  ],
                }
              : null,
            environmentAccessStatus: 'authorized',
            hasAccess: false,
            activeComplexId: null,
            loading: false,
            reloadCollaboratorData: async () => {},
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
            autoClaimedOpts = opts;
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
  await act(async () => {
    (container.querySelector('[data-invite-action="open-email-login"]') as HTMLButtonElement).click();
  });

  await act(async () => {
    setNativeInputValue(container.querySelector('#auth-login-email') as HTMLInputElement, 'staff.existente@equipo.com');
  });

  // Abrir recuperación de contraseña desde la invitación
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

  const resetSubmit = container.querySelector('[data-auth-action="password-reset-submit"]') as HTMLButtonElement;
  await act(async () => {
    submitClosestForm(resetSubmit);
  });
  assert.equal(resetSentTo, 'staff.existente@equipo.com');

  // Volver a login e iniciar sesión con usuario verificado que ya tiene perfil completo -> auto-claim inmediato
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
  assert.equal(autoClaimedOpts?.profile?.firstName, 'Martín');
  assert.equal(autoClaimedOpts?.profile?.lastName, 'Vera');
  assert.equal(autoClaimedOpts?.profile?.phone, '+5491122334455');
});

