import test, { before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import React, { act } from 'react';
import type { Root } from 'react-dom/client';
import { JSDOM } from 'jsdom';
import type { User as FirebaseUser } from 'firebase/auth';
import {
  createSelfServiceComplexOnboarding,
  type ComplexOnboardingInput,
  type SelfServiceOnboardingTxLike,
} from '../src/lib/complexOnboarding';
import {
  clearOnboardingDraft,
  saveOnboardingDraft,
  type OnboardingDraftState,
} from '../src/lib/onboardingDraftStorage';

const ROOT_DIR = path.resolve(import.meta.dirname, '..');

let dom: JSDOM;
let container: HTMLDivElement;
let root: Root | null = null;
let createRootFn: typeof import('react-dom/client').createRoot;
let OnboardingComplexView: typeof import('../src/components/OnboardingComplexView').OnboardingComplexView;
let IntroPresentationView: typeof import('../src/components/auth/IntroPresentationView').IntroPresentationView;

function setNativeInputValue(input: HTMLInputElement, value: string) {
  const descriptor = Object.getOwnPropertyDescriptor(
    dom.window.HTMLInputElement.prototype,
    'value'
  );
  descriptor?.set?.call(input, value);
  input.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
  input.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
}

function buildSeededDraft(overrides: Partial<OnboardingDraftState> = {}): OnboardingDraftState {
  return {
    version: 2,
    step: 3,
    name: 'Complejo Central Pádel',
    country: 'Argentina',
    countryCode: 'AR',
    province: 'Córdoba',
    locality: 'Córdoba',
    address: 'Av. Colón 1234',
    coordinates: { lat: -31.41, lng: -64.19 },
    locationSource: 'manual',
    timeZone: 'America/Argentina/Cordoba',
    tzAutoDetected: false,
    isManualAddressMode: true,
    phone: '351 555-0000',
    phoneCountryCode: 'AR',
    ownerName: 'Facundo Aguirre',
    ownerEmail: 'existente@complejo.com',
    ownerPhone: '+54 9 351 600-1122',
    pendingGoogleAuthSubmit: false,
    authSubmissionState: 'idle',
    authMethod: 'email_password',
    pendingEmailVerification: false,
    onboardingOperationId: 'onb_fix_op_1',
    lastAuthError: null,
    updatedAtMs: Date.now(),
    ...overrides,
  };
}

function makeMockUser(overrides: Partial<FirebaseUser> = {}): FirebaseUser {
  return {
    uid: 'uid-existing-1',
    email: 'existente@complejo.com',
    displayName: 'Facundo Aguirre',
    emailVerified: true,
    photoURL: null,
    providerData: [{ providerId: 'google.com' } as any],
    metadata: {
      creationTime: '2026-01-01T12:00:00.000Z',
      lastSignInTime: '2026-01-01T12:00:01.000Z',
    } as any,
    getIdTokenResult: async () => ({ issuedAtTime: new Date().toISOString() } as any),
    ...overrides,
  } as unknown as FirebaseUser;
}

function cloneValue<T>(val: T): T {
  if (val === null || typeof val !== 'object') return val;
  if (val instanceof Date) return new Date(val.getTime()) as unknown as T;
  if (typeof (val as any).toMillis === 'function') {
    const ms = (val as any).toMillis();
    return {
      toDate: () => new Date(ms),
      toMillis: () => ms,
    } as unknown as T;
  }
  if (Array.isArray(val)) {
    return val.map((item) => cloneValue(item)) as unknown as T;
  }
  const out: Record<string, any> = {};
  for (const [k, v] of Object.entries(val as Record<string, any>)) {
    out[k] = cloneValue(v);
  }
  return out as T;
}

function createInMemoryFirestore(initialDocs: Record<string, any> = {}) {
  const store = new Map<string, any>();
  for (const [k, v] of Object.entries(initialDocs)) {
    store.set(k, cloneValue(v));
  }
  let seq = 1;
  return {
    store,
    adapter: {
      createComplexDocRef: () => ({ path: `complejos/new-comp-${seq++}`, id: `new-comp-${seq - 1}` }),
      docRef: (...segments: string[]) => ({
        path: segments.join('/'),
        id: segments[segments.length - 1],
      }),
      runTransaction: async <T,>(fn: (tx: SelfServiceOnboardingTxLike) => Promise<T>): Promise<T> => {
        const tx: SelfServiceOnboardingTxLike = {
          get: async (ref: any) => {
            const data = store.get(ref.path);
            return {
              exists: () => data !== undefined,
              data: () => (data !== undefined ? cloneValue(data) : undefined),
            };
          },
          set: (ref: any, data: any) => {
            store.set(ref.path, cloneValue(data));
          },
          update: (ref: any, data: any) => {
            const existing = store.get(ref.path) || {};
            store.set(ref.path, { ...cloneValue(existing), ...cloneValue(data) });
          },
        };
        return fn(tx);
      },
      serverTimestamp: () => ({ __type: 'serverTimestamp' }),
      timestampFromDate: (date: Date) => ({
        toDate: () => new Date(date.getTime()),
        toMillis: () => date.getTime(),
      }),
    },
  };
}

function buildValidInput(): ComplexOnboardingInput {
  return {
    name: 'Complejo Nuevo',
    country: 'Argentina',
    countryCode: 'AR',
    province: 'Córdoba',
    locality: 'Córdoba',
    address: 'Av. Colón 1234',
    coordinates: { lat: -31.41, lng: -64.19 },
    locationSource: 'manual',
    timeZone: 'America/Argentina/Cordoba',
    phone: '351 555-0000',
    phoneCountryCode: 'AR',
    ownerName: 'Facundo Aguirre',
    ownerEmail: 'existente@complejo.com',
    ownerPhone: '+54 9 351 600-1122',
  };
}

before(async () => {
  dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
    url: 'http://localhost:3000/',
    pretendToBeVisual: true,
  });

  (globalThis as any).window = dom.window;
  (globalThis as any).document = dom.window.document;
  Object.defineProperty(globalThis, 'navigator', {
    value: dom.window.navigator,
    configurable: true,
    writable: true,
  });
  (globalThis as any).localStorage = dom.window.localStorage;
  (globalThis as any).sessionStorage = dom.window.sessionStorage;
  (globalThis as any).HTMLElement = dom.window.HTMLElement;
  (globalThis as any).HTMLInputElement = dom.window.HTMLInputElement;
  (globalThis as any).SVGElement = dom.window.SVGElement;
  (globalThis as any).Event = dom.window.Event;
  (globalThis as any).KeyboardEvent = dom.window.KeyboardEvent;
  (globalThis as any).PointerEvent = dom.window.PointerEvent || dom.window.MouseEvent;
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

  container = dom.window.document.getElementById('root') as HTMLDivElement;
  ({ createRoot: createRootFn } = await import('react-dom/client'));
  ({ OnboardingComplexView } = await import('../src/components/OnboardingComplexView'));
  ({ IntroPresentationView } = await import('../src/components/auth/IntroPresentationView'));
});

beforeEach(async () => {
  if (root) {
    await act(async () => {
      root?.unmount();
    });
    root = null;
  }
  container.innerHTML = '';
  dom.window.localStorage.clear();
  dom.window.sessionStorage.clear();
  clearOnboardingDraft();
});

after(async () => {
  if (root) {
    await act(async () => {
      root?.unmount();
    });
  }
  dom.window.close();
});

test('Fix 1A: correo existente en registro con correo y contraseña detiene el alta y muestra mensaje y acciones exactas', async () => {
  saveOnboardingDraft(buildSeededDraft());
  let createCalls = 0;
  let goToLoginEmail: string | null = null;

  await act(async () => {
    root = createRootFn(container);
    root.render(
      React.createElement(OnboardingComplexView, {
        user: null,
        environment: 'staging',
        environmentAccessStatus: 'authorized',
        hasExistingAccess: false,
        collaboratorData: null,
        expiredTrialComplex: null,
        onAuthenticateWithGoogle: async () => null,
        onLogout: async () => {},
        onCancel: () => {},
        onGoToLogin: (email) => {
          goToLoginEmail = email ?? null;
        },
        onSuccess: async () => {},
        createComplexFn: async () => {
          createCalls += 1;
          throw new Error('No debe crear complejo');
        },
        registerWithEmailFn: async () => ({
          status: 'error' as const,
          error: {
            code: 'auth/email-already-in-use',
            category: 'email_in_use' as const,
            message: 'Este correo ya está registrado.',
            canRetry: false,
          },
        }),
      })
    );
  });

  const passwordInput = container.querySelector('#onboarding-register-password') as HTMLInputElement;
  const confirmInput = container.querySelector('#onboarding-register-confirm-password') as HTMLInputElement;
  const form = container.querySelector('form')!;

  await act(async () => {
    setNativeInputValue(passwordInput, 'ClaveSegura123');
    setNativeInputValue(confirmInput, 'ClaveSegura123');
  });

  await act(async () => {
    form.dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
  });

  const alertCard = container.querySelector('[data-onboarding-state="existing-email"]');
  assert.ok(alertCard, 'Debe mostrar la tarjeta de correo existente');
  assert.match(alertCard.textContent || '', /Este correo ya está registrado\./);
  assert.match(
    alertCard.textContent || '',
    /Ya existe una cuenta asociada a este correo electrónico\. Iniciá sesión para continuar\./
  );
  assert.equal(createCalls, 0, 'No debe crear ningún complejo');
  assert.equal(container.querySelector('#onboarding-register-password'), null, 'Debe ocultar el formulario');
  assert.equal(container.querySelector('[data-onboarding-submit="google"]'), null, 'Debe ocultar Google');

  const goToLoginBtn = container.querySelector('[data-onboarding-action="go-to-login"]') as HTMLButtonElement;
  const useAnotherBtn = container.querySelector('[data-onboarding-action="use-another-email"]') as HTMLButtonElement;
  assert.equal(goToLoginBtn.textContent?.trim(), 'Iniciar sesión');
  assert.equal(useAnotherBtn.textContent?.trim(), 'Usar otro correo electrónico');

  await act(async () => {
    goToLoginBtn.click();
  });
  assert.equal(goToLoginEmail, 'existente@complejo.com');
});

test('Fix 1B: "Usar otro correo electrónico" vuelve al paso 1 conservando los datos y limpia el aviso', async () => {
  saveOnboardingDraft(buildSeededDraft());

  await act(async () => {
    root = createRootFn(container);
    root.render(
      React.createElement(OnboardingComplexView, {
        user: null,
        environment: 'staging',
        environmentAccessStatus: 'authorized',
        hasExistingAccess: false,
        collaboratorData: null,
        expiredTrialComplex: null,
        onAuthenticateWithGoogle: async () => null,
        onLogout: async () => {},
        onCancel: () => {},
        onSuccess: async () => {},
        registerWithEmailFn: async () => ({
          status: 'error' as const,
          error: {
            code: 'auth/email-already-in-use',
            category: 'email_in_use' as const,
            message: 'Este correo ya está registrado.',
            canRetry: false,
          },
        }),
      })
    );
  });

  const passwordInput = container.querySelector('#onboarding-register-password') as HTMLInputElement;
  const confirmInput = container.querySelector('#onboarding-register-confirm-password') as HTMLInputElement;
  const form = container.querySelector('form')!;
  await act(async () => {
    setNativeInputValue(passwordInput, 'ClaveSegura123');
    setNativeInputValue(confirmInput, 'ClaveSegura123');
  });
  await act(async () => {
    form.dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
  });

  const useAnotherBtn = container.querySelector('[data-onboarding-action="use-another-email"]') as HTMLButtonElement;
  await act(async () => {
    useAnotherBtn.click();
  });

  assert.equal(container.querySelector('[data-onboarding-state="existing-email"]'), null);
  assert.match(container.textContent || '', /1 de 3/);
  const ownerEmailInput = container.querySelector('#onboarding-owner-email') as HTMLInputElement | null;
  if (ownerEmailInput) {
    assert.equal(ownerEmailInput.value, 'existente@complejo.com');
  }
});

test('Fix 1C: enlace "¿Ya tenés cuenta...?" en paso 3 deriva directo al inicio de sesión sin continuar alta', async () => {
  saveOnboardingDraft(buildSeededDraft());
  let goToLoginEmail: string | null = null;

  await act(async () => {
    root = createRootFn(container);
    root.render(
      React.createElement(OnboardingComplexView, {
        user: null,
        environment: 'staging',
        environmentAccessStatus: 'authorized',
        hasExistingAccess: false,
        collaboratorData: null,
        expiredTrialComplex: null,
        onAuthenticateWithGoogle: async () => null,
        onLogout: async () => {},
        onCancel: () => {},
        onGoToLogin: (email) => {
          goToLoginEmail = email ?? null;
        },
        onSuccess: async () => {},
      })
    );
  });

  const linkBtn = Array.from(container.querySelectorAll('button')).find((b) =>
    (b.textContent || '').includes('Ya tenés cuenta con correo y contraseña')
  );
  assert.ok(linkBtn, 'Debe existir el enlace de acceso al login');

  await act(async () => {
    linkBtn.click();
  });

  assert.equal(goToLoginEmail, 'existente@complejo.com');
});

test('Fix 1D: cuenta Google existente (lastGoogleSignInIsNewUser=false) detiene el alta y cierra sesión preservando borrador', async () => {
  saveOnboardingDraft(
    buildSeededDraft({
      authMethod: 'google',
      authSubmissionState: 'google_in_flight',
      pendingGoogleAuthSubmit: true,
    })
  );
  let createCalls = 0;
  let logoutPreserveDraft: boolean | undefined;

  await act(async () => {
    root = createRootFn(container);
    root.render(
      React.createElement(OnboardingComplexView, {
        user: makeMockUser(),
        environment: 'staging',
        environmentAccessStatus: 'authorized',
        hasExistingAccess: false,
        collaboratorData: null,
        expiredTrialComplex: null,
        lastGoogleSignInIsNewUser: false,
        onAuthenticateWithGoogle: async () => null,
        onLogout: async (opts) => {
          logoutPreserveDraft = opts?.preserveOnboardingDraft;
        },
        onCancel: () => {},
        onSuccess: async () => {},
        createComplexFn: async () => {
          createCalls += 1;
          throw new Error('No debe crear complejo para cuenta Google existente');
        },
      })
    );
  });

  await act(async () => {
    await Promise.resolve();
  });

  assert.equal(createCalls, 0);
  assert.equal(logoutPreserveDraft, true);
  const alertCard = container.querySelector('[data-onboarding-state="existing-email"]');
  assert.ok(alertCard, 'Debe mostrar la tarjeta de correo existente para Google');
  assert.match(alertCard.textContent || '', /Este correo ya está registrado\./);
});

test('Fix 1E: error auth/account-exists-with-different-credential en Google muestra el mismo aviso', async () => {
  saveOnboardingDraft(
    buildSeededDraft({
      authMethod: 'google',
      authSubmissionState: 'google_in_flight',
      pendingGoogleAuthSubmit: true,
    })
  );

  await act(async () => {
    root = createRootFn(container);
    root.render(
      React.createElement(OnboardingComplexView, {
        user: null,
        environment: 'staging',
        environmentAccessStatus: 'authorized',
        hasExistingAccess: false,
        collaboratorData: null,
        expiredTrialComplex: null,
        authErrorCode: 'auth/account-exists-with-different-credential',
        onAuthenticateWithGoogle: async () => null,
        onLogout: async () => {},
        onCancel: () => {},
        onSuccess: async () => {},
      })
    );
  });

  const alertCard = container.querySelector('[data-onboarding-state="existing-email"]');
  assert.ok(alertCard, 'Debe mostrar la tarjeta de correo existente ante conflicto de proveedor');
  assert.match(alertCard.textContent || '', /Este correo ya está registrado\./);
});

test('Fix 1F: createSelfServiceComplexOnboarding rechaza complejo existente no-sandbox en Staging y permite sandbox autorizado', async () => {
  const user = makeMockUser();
  const input = buildValidInput();

  // Caso 1: usuario en Staging ya tiene un complejo real (no sandbox) -> rechazado
  const realDb = createInMemoryFirestore({
    'collaborators/uid-existing-1': {
      uid: 'uid-existing-1',
      email: 'existente@complejo.com',
      complexIds: ['comp-real-1'],
      memberships: [{ complexId: 'comp-real-1', role: 'owner', status: 'active' }],
    },
  });

  await assert.rejects(
    () =>
      createSelfServiceComplexOnboarding(user, input, 'staging', 'google', {
        operationId: 'op-dup-1',
        resolveServerNowMs: async () => Date.UTC(2026, 11, 22, 12, 0, 0),
        firestore: realDb.adapter as any,
      }),
    /ya tiene un complejo asociado/
  );
  assert.equal(realDb.store.has('complejos/new-comp-1'), false, 'No debe crear complejo duplicado');

  // Caso 2: usuario en Staging solo tiene su complejo sandbox -> permitido
  const sandboxDb = createInMemoryFirestore({
    'collaborators/uid-existing-1': {
      uid: 'uid-existing-1',
      email: 'existente@complejo.com',
      complexIds: ['staging-sandbox-uid-existing-1'],
      memberships: [
        { complexId: 'staging-sandbox-uid-existing-1', role: 'owner', status: 'active' },
      ],
    },
  });

  const created = await createSelfServiceComplexOnboarding(user, input, 'staging', 'google', {
    operationId: 'op-sandbox-ok-1',
    resolveServerNowMs: async () => Date.UTC(2026, 11, 22, 12, 0, 0),
    firestore: sandboxDb.adapter as any,
  });
  assert.equal(created.complexId, 'new-comp-1');
});

test('Fix 2: IntroPresentationView aplica exactamente px-[9.5%] en contenedores internos de ambas diapositivas', async () => {
  await act(async () => {
    root = createRootFn(container);
    root.render(React.createElement(IntroPresentationView, { onStart: () => {} }));
  });

  const slide1 = container.querySelector('section[aria-label="Presentación 1 de 2"]')!;
  const slide2 = container.querySelector('section[aria-label="Presentación 2 de 2"]')!;

  assert.equal(slide1.className.includes('px-[9.5%]'), false);
  assert.equal(slide2.className.includes('px-[9.5%]'), false);

  const slide1HeadingWrapper = slide1.querySelector('h1')?.parentElement;
  const slide2HeadingWrapper = slide2.querySelector('h2')?.parentElement;
  const slide2SubtitleWrapper = slide2.querySelector('p')?.parentElement;

  assert.ok(slide1HeadingWrapper?.className.includes('px-[9.5%]'));
  assert.ok(slide2HeadingWrapper?.className.includes('px-[9.5%]'));
  assert.ok(slide2SubtitleWrapper?.className.includes('px-[9.5%]'));
});

test('Fix 3: al volver atrás desde el paso 1 del registro, App.tsx regresa a Inicio de sesión y no a la presentación inicial', () => {
  const appSrc = fs.readFileSync(path.join(ROOT_DIR, 'src', 'App.tsx'), 'utf8');
  const landingSrc = fs.readFileSync(path.join(ROOT_DIR, 'src', 'components', 'LandingAuthView.tsx'), 'utf8');

  const onCancelIdx = appSrc.indexOf('onCancel={() => {');
  assert.ok(onCancelIdx > 0, 'Debe existir el handler onCancel en OnboardingComplexView');
  const onCancelBlock = appSrc.slice(onCancelIdx, onCancelIdx + 260);

  assert.equal(
    onCancelBlock.includes("setLandingReturnState({ mode: 'email_login', email: '' });"),
    true,
    'onCancel debe fijar landingReturnState en email_login para omitir la presentación inicial'
  );
  assert.equal(
    onCancelBlock.includes('navigateToHome();'),
    true,
    'onCancel debe navegar de vuelta al inicio de sesión'
  );
  assert.equal(
    landingSrc.includes("useState(initialEntryMode === 'options')"),
    true,
    'LandingAuthView debe ocultar la presentación cuando initialEntryMode es email_login'
  );
});
