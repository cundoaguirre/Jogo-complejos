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
  ONBOARDING_DRAFT_STORAGE_KEY,
  clearOnboardingDraft,
  loadOnboardingDraft,
  saveOnboardingDraft,
  type OnboardingDraftState,
} from '../src/lib/onboardingDraftStorage';

const ROOT_DIR = path.resolve(import.meta.dirname, '..');

let dom: JSDOM;
let container: HTMLDivElement;
let root: Root | null = null;
let createRootFn: typeof import('react-dom/client').createRoot;
let OnboardingComplexView: typeof import('../src/components/OnboardingComplexView').OnboardingComplexView;
let EmailPasswordRegisterSection: typeof import('../src/components/auth/EmailPasswordRegisterSection').EmailPasswordRegisterSection;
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

function submitOnboardingForm(btn: HTMLButtonElement) {
  const form = btn.closest('form');
  if (form) {
    form.dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
  } else {
    btn.click();
  }
}

function findButtonByText(rootEl: HTMLElement, text: string): HTMLButtonElement {
  const buttons = Array.from(rootEl.querySelectorAll('button'));
  const found = buttons.find((b) => (b.textContent || '').includes(text));
  assert.ok(found, `No se encontró botón con texto "${text}"`);
  return found;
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
    ownerEmail: 'facundo@complejo.com',
    ownerPhone: '+54 9 351 600-1122',
    pendingGoogleAuthSubmit: false,
    authSubmissionState: 'idle',
    authMethod: 'email_password',
    pendingEmailVerification: false,
    onboardingOperationId: 'onb_test_op_123',
    lastAuthError: null,
    updatedAtMs: Date.now(),
    ...overrides,
  };
}

function makeMockUser(overrides: Partial<FirebaseUser> = {}): FirebaseUser {
  return {
    uid: 'uid-owner-1',
    email: 'facundo@complejo.com',
    displayName: 'Facundo Aguirre',
    emailVerified: false,
    photoURL: null,
    providerData: [{ providerId: 'password' } as any],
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

/**
 * Simulador transaccional fiel a Firestore con optimistic locking / serialización en BD.
 * Garantiza ejecución real de createSelfServiceComplexOnboarding bajo concurrencia
 * sin depender de locks en memoria del cliente.
 */
function createInMemoryFirestoreHarness() {
  const store = new Map<string, Record<string, any>>();
  let idSeq = 0;
  let txChain = Promise.resolve();

  const adapter = {
    createComplexDocRef: () => {
      idSeq += 1;
      return { id: `comp-tx-${idSeq}`, path: `complejos/comp-tx-${idSeq}` };
    },
    docRef: (...segments: string[]) => ({
      id: segments[segments.length - 1],
      path: segments.join('/'),
    }),
    serverTimestamp: () => ({ __serverTimestamp: true, ms: Date.now() }),
    timestampFromDate: (d: Date) => ({
      toDate: () => d,
      toMillis: () => d.getTime(),
    }),
    runTransaction: async <T>(fn: (tx: SelfServiceOnboardingTxLike) => Promise<T>): Promise<T> => {
      const execute = async () => {
        const stagingWrites: Array<{ path: string; op: 'set' | 'update'; data: Record<string, any> }> = [];
        const tx: SelfServiceOnboardingTxLike = {
          get: async (ref) => {
            const existing = store.get(ref.path);
            return {
              exists: () => Boolean(existing),
              data: () => (existing ? cloneValue(existing) : undefined),
            };
          },
          set: (ref, data) => {
            stagingWrites.push({ path: ref.path, op: 'set', data: cloneValue(data) });
          },
          update: (ref, data) => {
            stagingWrites.push({ path: ref.path, op: 'update', data: cloneValue(data) });
          },
        };
        const result = await fn(tx);
        for (const w of stagingWrites) {
          if (w.op === 'set') {
            store.set(w.path, w.data);
          } else {
            const prev = store.get(w.path);
            if (!prev) throw new Error(`No existe documento para update: ${w.path}`);
            store.set(w.path, { ...prev, ...w.data });
          }
        }
        return result;
      };

      const next = txChain.then(execute, execute);
      txChain = next.then(
        () => undefined,
        () => undefined
      );
      return next;
    },
  };

  return { store, adapter };
}

before(async () => {
  dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
    url: 'http://localhost/',
  });
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
  (globalThis as any).window = dom.window;
  (globalThis as any).document = dom.window.document;
  (globalThis as any).HTMLElement = dom.window.HTMLElement;
  (globalThis as any).HTMLInputElement = dom.window.HTMLInputElement;
  (globalThis as any).Element = dom.window.Element;
  (globalThis as any).Node = dom.window.Node;
  (globalThis as any).Event = dom.window.Event;
  (globalThis as any).StorageEvent = dom.window.StorageEvent;
  (globalThis as any).localStorage = dom.window.localStorage;
  (globalThis as any).sessionStorage = dom.window.sessionStorage;
  try {
    Object.defineProperty(globalThis, 'navigator', {
      value: dom.window.navigator,
      configurable: true,
    });
  } catch {}
  dom.window.matchMedia = (() => ({
    matches: false,
    media: '',
    onchange: null,
    addListener: () => {},
    removeListener: () => {},
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => false,
  })) as any;

  // Cargar react-dom/client y componentes UI después de exponer JSDOM en globalThis
  // para que React DOM inicialice canUseDOM=true y registre eventos de input/change.
  const reactDomClient = await import('react-dom/client');
  createRootFn = reactDomClient.createRoot;
  ({ OnboardingComplexView } = await import('../src/components/OnboardingComplexView'));
  ({ EmailPasswordRegisterSection } = await import('../src/components/auth/EmailPasswordRegisterSection'));
  ({ AccessDeniedView } = await import('../src/components/AccessDeniedView'));
});

beforeEach(() => {
  dom.window.localStorage.clear();
  dom.window.sessionStorage.clear();
  dom.window.history.replaceState({}, '', '/onboarding');
  document.body.innerHTML = '';
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRootFn(container);
});

after(async () => {
  if (root) {
    await act(async () => {
      root?.unmount();
    });
    root = null;
  }
  dom?.window?.close();
});

test('1. Registro con email/password en curso NO se resetea antes de crear sesión ni muestra falsos errores', async () => {
  saveOnboardingDraft(buildSeededDraft({ authSubmissionState: 'idle', authMethod: 'email_password' }));

  let resolveRegister!: (val: any) => void;
  const registerPromise = new Promise((resolve) => {
    resolveRegister = resolve;
  });

  await act(async () => {
    root!.render(
      React.createElement(OnboardingComplexView, {
        user: null,
        environment: 'staging',
        environmentAccessStatus: 'idle',
        authLoading: false,
        onAuthenticateWithGoogle: async () => null,
        onLogout: async () => {},
        onCancel: () => {},
        onSuccess: () => {},
        registerWithEmailFn: () => registerPromise as any,
      })
    );
  });

  const emailInput = container.querySelector('#onboarding-register-email') as HTMLInputElement;
  const passInput = container.querySelector('#onboarding-register-password') as HTMLInputElement;
  const confirmInput = container.querySelector('#onboarding-register-confirm-password') as HTMLInputElement;
  assert.ok(emailInput && passInput && confirmInput);

  await act(async () => {
    setNativeInputValue(passInput, 'PassSegura123');
    setNativeInputValue(confirmInput, 'PassSegura123');
  });

  const submitBtn = container.querySelector('[data-onboarding-submit="email-password"]') as HTMLButtonElement;
  await act(async () => {
    submitOnboardingForm(submitBtn);
  });

  // Mientras la promesa sigue pendiente con user=null y authLoading=false:
  // el botón debe seguir en "Creando cuenta..." y el borrador en email_register_in_flight
  assert.equal((container.textContent || '').includes('Creando cuenta...'), true);
  assert.equal(submitBtn.disabled, true);
  assert.equal(loadOnboardingDraft()?.authSubmissionState, 'email_register_in_flight');

  const registeredUser = makeMockUser({ emailVerified: false });
  await act(async () => {
    resolveRegister({
      status: 'verification_pending',
      user: registeredUser,
      verificationEmailSent: true,
    });
    await registerPromise;
  });

  // Inmediatamente pasa a pantalla de verificación pendiente aunque FirebaseContext.user aún no emita
  assert.ok(container.querySelector('[data-auth-state="email-verification-pending"]'));
  assert.equal(loadOnboardingDraft()?.authSubmissionState, 'awaiting_email_verification');
});

test('2. Error al crear cuenta por email/password libera bloqueo y conserva todos los datos cargados', async () => {
  saveOnboardingDraft(buildSeededDraft({ authSubmissionState: 'idle', authMethod: 'email_password' }));

  await act(async () => {
    root!.render(
      React.createElement(OnboardingComplexView, {
        user: null,
        environment: 'staging',
        environmentAccessStatus: 'idle',
        authLoading: false,
        onAuthenticateWithGoogle: async () => null,
        onLogout: async () => {},
        onCancel: () => {},
        onSuccess: () => {},
        registerWithEmailFn: async () => ({
          status: 'error' as const,
          error: {
            code: 'auth/network-request-failed',
            category: 'network' as const,
            message: 'No pudimos conectar con el servidor. Revisá tu conexión e intentá nuevamente.',
            canRetry: true,
          },
        }),
      })
    );
  });

  const passInput = container.querySelector('#onboarding-register-password') as HTMLInputElement;
  const confirmInput = container.querySelector('#onboarding-register-confirm-password') as HTMLInputElement;

  await act(async () => {
    setNativeInputValue(passInput, 'PassSegura123');
    setNativeInputValue(confirmInput, 'PassSegura123');
  });

  const submitBtn = container.querySelector('[data-onboarding-submit="email-password"]') as HTMLButtonElement;
  await act(async () => {
    submitOnboardingForm(submitBtn);
  });

  const alertBox = container.querySelector('[role="alert"]');
  assert.ok(alertBox);
  assert.equal((alertBox.textContent || '').includes('No pudimos conectar'), true);
  assert.equal(submitBtn.disabled, false);

  const draft = loadOnboardingDraft();
  assert.equal(draft?.name, 'Complejo Central Pádel');
  assert.equal(draft?.ownerEmail, 'facundo@complejo.com');
  assert.equal(draft?.authSubmissionState, 'idle');
});

test('3. Correo distinto al declarado en Mis datos NO sobrescribe ownerEmail y muestra error + acceso a editar', async () => {
  let syncedCalled = false;
  let editClicked = false;
  let registerCalled = false;

  await act(async () => {
    root!.render(
      React.createElement(EmailPasswordRegisterSection, {
        declaredEmail: 'declarado@complejo.com',
        ownerName: 'Facundo',
        onSyncDeclaredEmail: () => {
          syncedCalled = true;
        },
        onEditOwnerData: () => {
          editClicked = true;
        },
        onBeforeCreateAccount: () => {},
        onRegisteredPendingVerification: () => {},
        onSignedInExistingUser: () => {},
        onCancelSection: () => {},
        registerFn: async () => {
          registerCalled = true;
          return {
            status: 'verification_pending' as const,
            user: makeMockUser(),
            verificationEmailSent: true,
          };
        },
      })
    );
  });

  const emailInput = container.querySelector('#onboarding-register-email') as HTMLInputElement;
  const passInput = container.querySelector('#onboarding-register-password') as HTMLInputElement;
  const confirmInput = container.querySelector('#onboarding-register-confirm-password') as HTMLInputElement;

  await act(async () => {
    setNativeInputValue(emailInput, 'distinto@gmail.com');
    setNativeInputValue(passInput, 'PassSegura123');
    setNativeInputValue(confirmInput, 'PassSegura123');
  });

  assert.equal(syncedCalled, false, 'Cambiar el email no debe mutar silenciosamente ownerEmail');

  await act(async () => {
    submitOnboardingForm(
      container.querySelector('[data-onboarding-submit="email-password"]') as HTMLButtonElement
    );
  });

  assert.equal(registerCalled, false, 'No debe registrar cuando difiere del correo declarado');
  assert.equal((container.textContent || '').includes('El correo debe coincidir con declarado@complejo.com'), true);

  const editBtn = findButtonByText(container, 'Editar correo en Mis datos');
  await act(async () => {
    editBtn.click();
  });
  assert.equal(editClicked, true);
});

test('4. Tras recarga en medio de verificación, email pendiente se restaura si hay usuario y se recupera si no hay sesión', async () => {
  saveOnboardingDraft(
    buildSeededDraft({
      authSubmissionState: 'awaiting_email_verification',
      pendingGoogleAuthSubmit: true,
      pendingEmailVerification: true,
    })
  );

  // Con usuario no verificado tras recargar: muestra tarjeta de verificación sin perder borrador
  const unverifiedUser = makeMockUser({ emailVerified: false });
  await act(async () => {
    root!.render(
      React.createElement(OnboardingComplexView, {
        user: unverifiedUser,
        environment: 'production',
        authLoading: false,
        onAuthenticateWithGoogle: async () => null,
        onLogout: async () => {},
        onCancel: () => {},
        onSuccess: () => {},
      })
    );
  });

  assert.ok(container.querySelector('[data-auth-state="email-verification-pending"]'));

  // Sin usuario tras cierre/expiración al recargar: desbloquea estado pendiente conservando datos
  await act(async () => {
    root!.render(
      React.createElement(OnboardingComplexView, {
        user: null,
        environment: 'production',
        authLoading: false,
        onAuthenticateWithGoogle: async () => null,
        onLogout: async () => {},
        onCancel: () => {},
        onSuccess: () => {},
      })
    );
  });

  const recoveredDraft = loadOnboardingDraft();
  assert.equal(recoveredDraft?.name, 'Complejo Central Pádel');
  assert.equal(recoveredDraft?.authSubmissionState, 'idle');
  assert.ok(container.querySelector('[data-onboarding-submit="google"]'));
});

test('5. Verificación en segunda pestaña: dos llamadas concurrentes con mismo operationId crean UN solo complejo e idempotencia', async () => {
  const { store, adapter } = createInMemoryFirestoreHarness();
  const verifiedUser = makeMockUser({ emailVerified: true });
  const input: ComplexOnboardingInput = {
    name: 'Complejo Concurrencia',
    country: 'Argentina',
    countryCode: 'AR',
    province: 'Córdoba',
    locality: 'Córdoba',
    address: 'Bv. San Juan 500',
    coordinates: null,
    locationSource: 'manual',
    timeZone: 'America/Argentina/Cordoba',
    phone: '+54 351 555-0000',
    phoneCountryCode: 'AR',
    ownerName: 'Facundo Aguirre',
    ownerEmail: 'facundo@complejo.com',
    ownerPhone: '+54 9 351 600-1122',
  };

  // Disparo simultáneo (Pestaña A + Pestaña B) en Staging con sandbox previo
  store.set('collaborators/uid-owner-1', {
    uid: 'uid-owner-1',
    email: 'facundo@complejo.com',
    name: 'Facundo',
    activeComplexId: 'staging-sandbox-uid-owner-1',
    complexIds: ['staging-sandbox-uid-owner-1'],
    memberships: [{ complexId: 'staging-sandbox-uid-owner-1', complexName: 'Sandbox', role: 'owner' }],
  });

  const sharedOpId = 'onb_shared_cross_tab_999';
  const [resA, resB] = await Promise.all([
    createSelfServiceComplexOnboarding(verifiedUser, input, 'staging', 'email_password', {
      operationId: sharedOpId,
      resolveServerNowMs: async () => Date.UTC(2026, 11, 14),
      firestore: adapter,
    }),
    createSelfServiceComplexOnboarding(verifiedUser, input, 'staging', 'email_password', {
      operationId: sharedOpId,
      resolveServerNowMs: async () => Date.UTC(2026, 11, 14),
      firestore: adapter,
    }),
  ]);

  // Solo 1 complejo creado y ambas pestañas resuelven el mismo complexId
  const createdComplexDocs = Array.from(store.keys()).filter((k) => /^complejos\/comp-tx-\d+$/.test(k));
  assert.equal(createdComplexDocs.length, 1);
  assert.equal(resA.complexId, resB.complexId);
  assert.equal(Boolean(resA.alreadyCompleted) !== Boolean(resB.alreadyCompleted), true);
  assert.equal(store.get('collaborators/uid-owner-1')?.selfServiceOnboardingConsumed, true);
  assert.equal(store.get('collaborators/uid-owner-1')?.selfServiceOperationId, sharedOpId);

  // Además, en React: si otra pestaña escribe completedComplexId en localStorage, la pestaña abierta completa sin relanzar transacción
  let crossTabCreateCalls = 0;
  let crossTabSuccessId: string | null = null;
  saveOnboardingDraft(
    buildSeededDraft({
      onboardingOperationId: sharedOpId,
      authSubmissionState: 'awaiting_email_verification',
    })
  );

  await act(async () => {
    root!.render(
      React.createElement(OnboardingComplexView, {
        user: makeMockUser({ emailVerified: false }),
        environment: 'staging',
        environmentAccessStatus: 'authorized',
        authLoading: false,
        onAuthenticateWithGoogle: async () => null,
        onLogout: async () => {},
        onCancel: () => {},
        onSuccess: (r) => {
          crossTabSuccessId = r.complexId;
        },
        createComplexFn: async () => {
          crossTabCreateCalls += 1;
          throw new Error('No debía crear otro complejo');
        },
      })
    );
  });

  await act(async () => {
    const completedPayload = JSON.stringify(
      buildSeededDraft({
        onboardingOperationId: sharedOpId,
        authSubmissionState: 'idle',
        completedComplexId: resA.complexId,
        completedComplexName: resA.complexName,
      })
    );
    dom.window.dispatchEvent(
      new dom.window.StorageEvent('storage', {
        key: ONBOARDING_DRAFT_STORAGE_KEY,
        newValue: completedPayload,
      })
    );
  });

  assert.equal(crossTabSuccessId, resA.complexId);
  assert.equal(crossTabCreateCalls, 0);
});

test('6. Reingreso después de completar: cuenta con selfServiceOnboardingConsumed no puede crear un segundo complejo ni en Staging ni en Producción', async () => {
  const { store, adapter } = createInMemoryFirestoreHarness();
  const verifiedUser = makeMockUser({ emailVerified: true });
  const input: ComplexOnboardingInput = {
    name: 'Complejo Primero',
    country: 'Argentina',
    countryCode: 'AR',
    province: 'Córdoba',
    locality: 'Córdoba',
    address: 'Bv. San Juan 500',
    coordinates: null,
    locationSource: 'manual',
    timeZone: 'America/Argentina/Cordoba',
    phone: '+54 351 555-0000',
    phoneCountryCode: 'AR',
    ownerName: 'Facundo Aguirre',
    ownerEmail: 'facundo@complejo.com',
    ownerPhone: '+54 9 351 600-1122',
  };

  store.set('collaborators/uid-owner-1', {
    uid: 'uid-owner-1',
    email: 'facundo@complejo.com',
    name: 'Facundo',
    activeComplexId: 'staging-sandbox-uid-owner-1',
    complexIds: ['staging-sandbox-uid-owner-1'],
    memberships: [{ complexId: 'staging-sandbox-uid-owner-1', complexName: 'Sandbox', role: 'owner' }],
  });

  await createSelfServiceComplexOnboarding(verifiedUser, input, 'staging', 'google', {
    operationId: 'onb_first_attempt',
    resolveServerNowMs: async () => Date.UTC(2026, 11, 14),
    firestore: adapter,
  });

  // Un nuevo intento de onboarding con distinto operationId debe fallar tanto en Staging como en Producción
  await assert.rejects(
    () =>
      createSelfServiceComplexOnboarding(
        verifiedUser,
        { ...input, name: 'Segundo Complejo Staging' },
        'staging',
        'google',
        {
          operationId: 'onb_second_attempt',
          resolveServerNowMs: async () => Date.UTC(2026, 11, 14),
          firestore: adapter,
        }
      ),
    /ya tiene un complejo asociado/i
  );

  await assert.rejects(
    () =>
      createSelfServiceComplexOnboarding(
        verifiedUser,
        { ...input, name: 'Segundo Complejo Prod' },
        'production',
        'google',
        {
          operationId: 'onb_second_attempt',
          resolveServerNowMs: async () => Date.UTC(2026, 11, 14),
          firestore: adapter,
        }
      ),
    /ya tiene un complejo asociado/i
  );
});

test('7. AccessDeniedView -> "Volver a editar mis datos": espera logout, conserva datos y vuelve al paso 1 (Staging y Producción)', async () => {
  for (const isStagingEnv of [true, false]) {
    saveOnboardingDraft(
      buildSeededDraft({
        step: 3,
        authSubmissionState: 'ready_to_finalize',
        pendingGoogleAuthSubmit: true,
      })
    );

    const events: string[] = [];
    let logoutPreserveFlag: boolean | undefined;

    await act(async () => {
      root!.render(
        React.createElement(AccessDeniedView, {
          isStagingOverride: isStagingEnv,
          hasPendingOnboardingDraft: true,
          onReturnToOnboarding: () => {
            events.push('navigated_onboarding');
          },
          onExitToLanding: () => {
            events.push('exited_landing');
          },
          firebaseOverride: {
            user: makeMockUser({ emailVerified: true }),
            environmentAccessDeniedReason: isStagingEnv ? 'not_registered' : null,
            logout: async (opts) => {
              await new Promise((r) => setTimeout(r, 10));
              logoutPreserveFlag = (opts as { preserveOnboardingDraft?: boolean } | undefined)?.preserveOnboardingDraft;
              events.push('logout_finished');
            },
            signInWithGoogle: async () => null,
            refreshCurrentUser: async () => null,
          },
        })
      );
    });

    const editBtn = findButtonByText(container, 'Volver a editar mis datos');
    await act(async () => {
      editBtn.click();
      await new Promise((r) => setTimeout(r, 30));
    });

    assert.equal(logoutPreserveFlag, true, 'Debe preservar el borrador en logout');
    assert.deepEqual(
      events,
      ['logout_finished', 'navigated_onboarding'],
      'Debe esperar a que termine logout antes de navegar'
    );

    const recovered = loadOnboardingDraft();
    assert.ok(recovered);
    assert.equal(recovered.step, 1);
    assert.equal(recovered.name, 'Complejo Central Pádel');
    assert.equal(recovered.ownerEmail, 'facundo@complejo.com');
    assert.equal(recovered.authSubmissionState, 'idle');

    clearOnboardingDraft();
  }
});

test('8. AccessDeniedView -> "Probar con otra cuenta Google" preserva borrador y prepara retorno a onboarding', async () => {
  saveOnboardingDraft(
    buildSeededDraft({
      step: 3,
      authSubmissionState: 'ready_to_finalize',
      pendingGoogleAuthSubmit: true,
    })
  );

  const calls: string[] = [];
  let logoutPreserve: boolean | undefined;
  let googleSource: string | undefined;

  await act(async () => {
    root!.render(
      React.createElement(AccessDeniedView, {
        isStagingOverride: true,
        hasPendingOnboardingDraft: true,
        onReturnToOnboarding: () => {},
        onPrepareSwitchAccountOnboarding: () => {
          calls.push('prepare_onboarding_route');
        },
        firebaseOverride: {
          user: makeMockUser({ emailVerified: true }),
          environmentAccessDeniedReason: 'not_registered',
          logout: async (opts) => {
            logoutPreserve = (opts as { preserveOnboardingDraft?: boolean } | undefined)?.preserveOnboardingDraft;
            calls.push('logout');
          },
          signInWithGoogle: async (src) => {
            googleSource = src;
            calls.push('google_signin');
            return null;
          },
          refreshCurrentUser: async () => null,
        },
      })
    );
  });

  const switchBtn = findButtonByText(container, 'Probar con otra cuenta Google');
  await act(async () => {
    switchBtn.click();
    await new Promise((r) => setTimeout(r, 20));
  });

  assert.equal(logoutPreserve, true);
  assert.equal(googleSource, 'onboarding');
  assert.deepEqual(calls, ['logout', 'prepare_onboarding_route', 'google_signin']);
  assert.equal(loadOnboardingDraft()?.name, 'Complejo Central Pádel');
});

test('9. /auth/action verificación exitosa sin sesión activa o sin borrador pendiente redirige a ingreso con correo', async () => {
  const appSrc = fs.readFileSync(path.join(ROOT_DIR, 'src', 'App.tsx'), 'utf8');
  const continueBlock = appSrc.match(
    /const handleContinueAfterEmailVerification = useCallback\(([\s\S]*?)\}, \[refreshCurrentUser, user\]\);/
  );
  assert.ok(continueBlock, 'Debe existir handleContinueAfterEmailVerification');
  const body = continueBlock[1];

  // Verifica explícitamente: si hay sesión + borrador pendiente -> /onboarding, si no hay sesión -> mode: 'email_login' en '/'
  assert.equal(body.includes("activeUser && hasPendingOnboardingAuthSubmission()"), true);
  assert.equal(body.includes("mode: 'email_login'"), true);
  assert.equal(body.includes("window.history.replaceState({}, '', '/')") || body.includes("setCurrentPath('/')"), true);
});
