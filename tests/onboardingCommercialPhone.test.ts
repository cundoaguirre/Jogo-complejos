import test, { after, before, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import React, { act } from 'react';
import type { Root } from 'react-dom/client';
import { JSDOM } from 'jsdom';
import type { User as FirebaseUser } from 'firebase/auth';

registerHooks({
  load(url, context, nextLoad) {
    if (url.endsWith('.css')) {
      return { format: 'module', source: 'export default "";', shortCircuit: true };
    }
    return nextLoad(url, context);
  },
});

import {
  ONBOARDING_TRIAL_DURATION_MS,
  buildSelfServiceComplexPayloads,
  createSelfServiceComplexOnboarding,
  validateComplexOnboardingInput,
  validateComplexOnboardingStep1,
  type SelfServiceOnboardingTxLike,
} from '../src/lib/complexOnboarding';
import {
  loadOnboardingDraft,
  sanitizeOnboardingDraft,
  saveOnboardingDraft,
} from '../src/lib/onboardingDraftStorage';

let dom: JSDOM;
let container: HTMLDivElement;
let root: Root | null = null;
let createRootFn: typeof import('react-dom/client').createRoot;
let OnboardingComplexView: typeof import('../src/components/OnboardingComplexView').OnboardingComplexView;

function setNativeInputValue(input: HTMLInputElement, value: string) {
  const descriptor = Object.getOwnPropertyDescriptor(
    dom.window.HTMLInputElement.prototype,
    'value'
  );
  descriptor?.set?.call(input, value);
  input.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
  input.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
}

function makeMockUser(overrides: Partial<FirebaseUser> = {}): FirebaseUser {
  return {
    uid: 'uid-onb-comm-1',
    email: 'owner.ar@club.com',
    displayName: 'Santiago Gómez',
    emailVerified: true,
    photoURL: null,
    providerData: [{ providerId: 'google.com' } as any],
    getIdToken: async () => 'token-comm-1',
    getIdTokenResult: async () => ({ issuedAtTime: new Date().toISOString() } as any),
    ...overrides,
  } as unknown as FirebaseUser;
}

function makeInMemoryFirestore(initialDocs?: Record<string, Record<string, any>>) {
  const store = new Map<string, Record<string, any>>(
    Object.entries(initialDocs || {})
  );
  let seq = 0;

  const firestore: {
    createComplexDocRef: () => any;
    docRef: (...segments: string[]) => any;
    runTransaction: <T>(fn: (tx: SelfServiceOnboardingTxLike) => Promise<T>) => Promise<T>;
    serverTimestamp: () => any;
    timestampFromDate: (date: Date) => any;
  } = {
    createComplexDocRef: () => {
      const id = `comp-comm-${++seq}`;
      return { id, path: `complejos/${id}` };
    },
    docRef: (...segments: string[]) => ({ path: segments.join('/') }),
    serverTimestamp: () => '__SERVER_TS__',
    timestampFromDate: (date: Date) => ({ toMillis: () => date.getTime() }),
    runTransaction: async <T>(fn: (tx: SelfServiceOnboardingTxLike) => Promise<T>): Promise<T> => {
      const writes: Array<{ kind: 'set' | 'update'; path: string; data: Record<string, any> }> = [];
      const tx: SelfServiceOnboardingTxLike = {
        get: async (ref: any) => {
          const docData = store.get(ref.path);
          return {
            exists: () => Boolean(docData),
            data: () => docData,
          };
        },
        set: (ref: any, data: Record<string, any>) => {
          writes.push({ kind: 'set', path: ref.path, data: { ...data } });
        },
        update: (ref: any, data: Record<string, any>) => {
          writes.push({ kind: 'update', path: ref.path, data: { ...data } });
        },
      };
      const out = await fn(tx);
      for (const w of writes) {
        if (w.kind === 'set') {
          store.set(w.path, w.data);
        } else {
          store.set(w.path, { ...(store.get(w.path) || {}), ...w.data });
        }
      }
      return out;
    },
  };

  return { store, firestore };
}

function getButtonByText(text: string): HTMLButtonElement | undefined {
  return Array.from(container.querySelectorAll('button')).find((b) =>
    (b.textContent || '').includes(text)
  ) as HTMLButtonElement | undefined;
}

async function selectPhoneCountryInWrapper(
  inputSelector: string,
  countryCodeToPick: string
) {
  const input = container.querySelector(inputSelector) as HTMLInputElement;
  assert.ok(input, `Debe existir ${inputSelector}`);
  const rootWrapper = input.closest('.relative')?.parentElement?.parentElement;
  const trigger = rootWrapper?.querySelector(
    '[data-phone-country-trigger]'
  ) as HTMLButtonElement | null;
  assert.ok(trigger, `Debe existir selector de país para ${inputSelector}`);

  await act(async () => {
    trigger.click();
  });

  const searchInput = rootWrapper?.querySelector(
    '[data-phone-country-search]'
  ) as HTMLInputElement | null;
  assert.ok(searchInput, 'Debe abrirse el buscador de países');
  await act(async () => {
    setNativeInputValue(searchInput, countryCodeToPick);
  });

  const option = rootWrapper?.querySelector(
    `[data-phone-country-option="${countryCodeToPick}"]`
  ) as HTMLButtonElement | null;
  assert.ok(option, `Debe encontrarse la opción ${countryCodeToPick}`);

  await act(async () => {
    option.click();
  });
}

function getPhoneTriggerText(inputSelector: string): string {
  const input = container.querySelector(inputSelector) as HTMLInputElement | null;
  assert.ok(input, `Debe existir ${inputSelector}`);
  const rootWrapper = input.closest('.relative')?.parentElement?.parentElement;
  const trigger = rootWrapper?.querySelector(
    '[data-phone-country-trigger]'
  ) as HTMLButtonElement | null;
  assert.ok(trigger, `Debe existir trigger para ${inputSelector}`);
  return trigger.textContent || '';
}

before(async () => {
  dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
    url: 'https://staging.jogo.app/',
  });
  (globalThis as any).window = dom.window;
  (globalThis as any).document = dom.window.document;
  (globalThis as any).HTMLElement = dom.window.HTMLElement;
  (globalThis as any).Element = dom.window.Element;
  (globalThis as any).Node = dom.window.Node;
  (globalThis as any).SVGElement = dom.window.SVGElement;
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
  OnboardingComplexView = (await import('../src/components/OnboardingComplexView'))
    .OnboardingComplexView;
});

beforeEach(() => {
  dom.window.localStorage.clear();
  dom.window.sessionStorage.clear();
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

test('1, 2, 3, 4 y 5. Complejo AR sugiere +54 en ambos teléfonos, cambios manuales a +1 y +34 son independientes y un cambio posterior de país no los sobrescribe', async () => {
  const createdRecords: Array<{
    input: any;
    resultComplex: Record<string, any>;
    resultColab: Record<string, any>;
    resultMember: Record<string, any>;
  }> = [];

  const user = makeMockUser({
    uid: 'uid-ar-multi-1',
    email: 'dueno.ar@club.com',
  });
  const { store, firestore } = makeInMemoryFirestore({
    'collaborators/uid-ar-multi-1': {
      uid: 'uid-ar-multi-1',
      email: 'dueno.ar@club.com',
      name: 'Santiago Gómez',
      activeComplexId: 'staging-sandbox-uid-ar-multi-1',
      complexIds: ['staging-sandbox-uid-ar-multi-1'],
      memberships: [
        {
          complexId: 'staging-sandbox-uid-ar-multi-1',
          complexName: 'Sandbox',
          role: 'owner',
        },
      ],
    },
  });

  await act(async () => {
    root!.render(
      React.createElement(OnboardingComplexView, {
        user,
        environment: 'staging',
        environmentAccessStatus: 'authorized',
        onAuthenticateWithGoogle: async () => user,
        onLogout: async () => {},
        onCancel: () => {},
        onSuccess: () => {},
        createComplexFn: async (u, input, env, method, deps) => {
          const res = await createSelfServiceComplexOnboarding(u, input, env, method, {
            ...deps,
            resolveServerNowMs: async () => Date.UTC(2026, 11, 17, 12, 0, 0),
            firestore,
          });
          createdRecords.push({
            input,
            resultComplex: store.get(`complejos/${res.complexId}`) || {},
            resultColab: store.get(`collaborators/${u.uid}`) || {},
            resultMember: store.get(`complejos/${res.complexId}/members/${u.uid}`) || {},
          });
          return res;
        },
      })
    );
  });

  // Paso 1 — Datos personales del propietario (prefijo manual +34 España)
  assert.ok(container.querySelector('#onboarding-owner-name'));
  await selectPhoneCountryInWrapper('#onboarding-owner-phone', 'ES');
  assert.match(getPhoneTriggerText('#onboarding-owner-phone'), /\+34/);
  await act(async () => {
    setNativeInputValue(
      container.querySelector('#onboarding-owner-name') as HTMLInputElement,
      'Santiago Gómez'
    );
    setNativeInputValue(
      container.querySelector('#onboarding-owner-email') as HTMLInputElement,
      'dueno.ar@club.com'
    );
    setNativeInputValue(
      container.querySelector('#onboarding-owner-phone') as HTMLInputElement,
      '612 34 56 78'
    );
  });

  await act(async () => {
    getButtonByText('Avanzar')!.click();
  });
  await new Promise((r) => setTimeout(r, 30));

  // Helper para elegir en GeoSearchSelect (filtra usando el buscador cuando corresponde)
  const pickGeo = async (testId: string, optionValue: string, searchQuery?: string) => {
    const btn = container.querySelector(`[data-geo-select="${testId}"]`) as HTMLButtonElement;
    assert.ok(btn, `Debe existir GeoSearchSelect ${testId}`);
    await act(async () => {
      btn.click();
    });
    await new Promise((r) => setTimeout(r, 20));
    const query = searchQuery ?? (testId === 'city' ? optionValue : '');
    if (query) {
      const searchInput = container.querySelector(
        `[data-geo-select-search="${testId}"]`
      ) as HTMLInputElement | null;
      if (searchInput) {
        await act(async () => {
          setNativeInputValue(searchInput, query);
        });
        await new Promise((r) => setTimeout(r, 15));
      }
    }
    const opt = container.querySelector(
      `[data-geo-select-option="${optionValue}"]`
    ) as HTMLButtonElement;
    assert.ok(opt, `Debe existir opción ${optionValue} en ${testId}`);
    await act(async () => {
      opt.click();
    });
    await new Promise((r) => setTimeout(r, 40));
  };

  // Paso 2A — Ubicación en Argentina
  await pickGeo('country', 'AR');
  await pickGeo('province', 'Buenos Aires');
  await pickGeo('city', 'La Plata');
  await act(async () => {
    setNativeInputValue(
      container.querySelector('#onboarding-address') as HTMLInputElement,
      'Calle 50 nro 420'
    );
  });

  await act(async () => {
    getButtonByText('Continuar')!.click();
  });

  // Paso 2B — Nombre y teléfono del complejo (sugiere +54 desde Argentina)
  assert.match(getPhoneTriggerText('#onboarding-complex-phone'), /\+54/);
  await act(async () => {
    setNativeInputValue(
      container.querySelector('#onboarding-complex-name') as HTMLInputElement,
      'Complejo Sur AR'
    );
  });

  // Cambio manual del prefijo comercial a +1 (US)
  await selectPhoneCountryInWrapper('#onboarding-complex-phone', 'US');
  assert.match(getPhoneTriggerText('#onboarding-complex-phone'), /\+1/);
  await act(async () => {
    setNativeInputValue(
      container.querySelector('#onboarding-complex-phone') as HTMLInputElement,
      '415 555 2671'
    );
  });

  // Volver a 2A, cambiar país a Uruguay y regresar a AR -> no sobrescribe +1 ni +34
  await act(async () => {
    (container.querySelector('[data-onboarding-action="back"]') as HTMLButtonElement)!.click();
  });
  await new Promise((r) => setTimeout(r, 30));
  await pickGeo('country', 'UY');
  await pickGeo('country', 'AR');
  await pickGeo('province', 'Buenos Aires');
  await pickGeo('city', 'La Plata');
  await act(async () => {
    setNativeInputValue(
      container.querySelector('#onboarding-address') as HTMLInputElement,
      'Calle 50 nro 420'
    );
  });
  await act(async () => {
    getButtonByText('Continuar')!.click();
  });

  assert.match(
    getPhoneTriggerText('#onboarding-complex-phone'),
    /\+1/,
    'El prefijo manual comercial (+1) no debe ser sobrescrito al cambiar país del complejo'
  );

  // Avanzar al Paso 3 y finalizar alta
  await act(async () => {
    getButtonByText('Avanzar')!.click();
  });
  const googleBtn = container.querySelector('[data-onboarding-submit="google"]') as HTMLButtonElement;
  assert.ok(googleBtn);
  await act(async () => {
    googleBtn.click();
  });

  assert.equal(createdRecords.length, 1);
  const { input, resultComplex, resultColab, resultMember } = createdRecords[0];

  // Independencia exacta de los tres datos y persistencia E.164 independiente
  assert.equal(input.country, 'Argentina');
  assert.equal(input.countryCode, 'AR');
  assert.equal(resultComplex.country, 'Argentina');
  assert.equal(resultComplex.countryCode, 'AR');
  assert.equal(resultComplex.phone, '+14155552671');
  assert.equal(resultColab.phone, '+34612345678');
  assert.equal(resultMember.role, 'owner');
  assert.equal(resultComplex.clientStatus, 'trial');
  assert.equal('ownerPhone' in resultComplex, false);
  assert.equal('managerPhone' in resultComplex, false);
});

test('5b. Si el teléfono comercial NO fue editado manualmente, cambiar país del complejo actualiza su sugerencia sin sobrescribir el teléfono personal del propietario', async () => {
  saveOnboardingDraft({
    version: 2,
    step: 2,
    complexSubStep: 'location',
    name: 'Club Híbrido',
    country: 'Argentina',
    countryCode: 'AR',
    province: 'Buenos Aires',
    locality: 'Tigre',
    address: 'Av. Libertador 100',
    coordinates: null,
    locationSource: 'manual',
    timeZone: 'America/Argentina/Buenos_Aires',
    tzAutoDetected: false,
    isManualAddressMode: true,
    phone: '',
    phoneCountryCode: 'AR',
    phoneCountryManual: false,
    ownerName: 'Ana Ruiz',
    ownerEmail: 'ana@club.com',
    ownerPhone: '11 5555-6666',
    ownerPhoneCountryCode: 'ES',
    ownerPhoneCountryManual: true,
    pendingGoogleAuthSubmit: false,
    lastAuthError: null,
    updatedAtMs: Date.now(),
  });

  await act(async () => {
    root!.render(
      React.createElement(OnboardingComplexView, {
        user: null,
        environment: 'staging',
        onAuthenticateWithGoogle: async () => null,
        onLogout: async () => {},
        onCancel: () => {},
        onSuccess: () => {},
      })
    );
  });
  await new Promise((r) => setTimeout(r, 30));

  // Cambiar país del complejo a Uruguay
  const countryBtn = container.querySelector('[data-geo-select="country"]') as HTMLButtonElement;
  await act(async () => {
    countryBtn.click();
  });
  await new Promise((r) => setTimeout(r, 20));
  const uyOpt = container.querySelector('[data-geo-select-option="UY"]') as HTMLButtonElement;
  assert.ok(uyOpt);
  await act(async () => {
    uyOpt.click();
  });
  await new Promise((r) => setTimeout(r, 30));

  // Completar departamento/ciudad/dirección de Uruguay para pasar a 2B
  const provBtn = container.querySelector('[data-geo-select="province"]') as HTMLButtonElement;
  await act(async () => {
    provBtn.click();
  });
  const mvdProv = container.querySelector('[data-geo-select-option="Montevideo"]') as HTMLButtonElement;
  assert.ok(mvdProv);
  await act(async () => {
    mvdProv.click();
  });
  await new Promise((r) => setTimeout(r, 30));
  const cityBtn = container.querySelector('[data-geo-select="city"]') as HTMLButtonElement;
  await act(async () => {
    cityBtn.click();
  });
  const mvdCity = container.querySelector('[data-geo-select-option="Montevideo"]') as HTMLButtonElement;
  assert.ok(mvdCity);
  await act(async () => {
    mvdCity.click();
  });
  await act(async () => {
    setNativeInputValue(
      container.querySelector('#onboarding-address') as HTMLInputElement,
      'Av. Brasil 100'
    );
  });
  await act(async () => {
    getButtonByText('Continuar')!.click();
  });

  // Comercial sin elección manual sugiere +598 (Uruguay), mientras personal mantiene +34 (España)
  assert.match(
    getPhoneTriggerText('#onboarding-complex-phone'),
    /\+598/,
    'Teléfono comercial sin elección manual debe sugerir +598 (Uruguay)'
  );
  const persistedDraft = sanitizeOnboardingDraft(loadOnboardingDraft());
  assert.equal(persistedDraft?.phoneCountryCode, 'UY');
  assert.equal(persistedDraft?.phoneCountryManual, false);
  assert.equal(persistedDraft?.ownerPhoneCountryCode, 'ES');
  assert.equal(persistedDraft?.ownerPhoneCountryManual, true);
});

test('6 & 9. Registro sin teléfono comercial es rechazado en Staging y Producción, y nunca cae en fallback desde ownerPhone', async () => {
  const step1Errors = validateComplexOnboardingStep1({
    name: 'Club Sin Tel Comercial',
    country: 'Argentina',
    countryCode: 'AR',
    province: 'Córdoba',
    locality: 'Córdoba',
    address: 'Bv. Chacabuco 500',
    timeZone: 'America/Argentina/Cordoba',
    coordinates: null,
    locationSource: 'manual',
    phone: '',
    phoneCountryCode: 'AR',
  });
  assert.ok(step1Errors.phone, 'El teléfono comercial vacío debe bloquear la validación de cierre');

  const inputSinComercial = {
    name: 'Club Sin Tel Comercial',
    country: 'Argentina',
    countryCode: 'AR',
    province: 'Córdoba',
    locality: 'Córdoba',
    address: 'Bv. Chacabuco 500',
    coordinates: null,
    locationSource: 'manual' as const,
    timeZone: 'America/Argentina/Cordoba',
    phone: '   ',
    phoneCountryCode: 'AR',
    ownerName: 'Lucas Díaz',
    ownerEmail: 'sin.comercial@club.com',
    ownerPhone: '351 600-1122',
    ownerPhoneCountryCode: 'AR',
  };

  for (const env of ['staging', 'production'] as const) {
    const { store, firestore } = makeInMemoryFirestore();
    const user = makeMockUser({
      uid: `uid-no-commercial-${env}`,
      email: 'sin.comercial@club.com',
    });

    await assert.rejects(
      () =>
        createSelfServiceComplexOnboarding(user, inputSinComercial, env, 'google', {
          operationId: `op-no-commercial-${env}`,
          resolveServerNowMs: async () => Date.UTC(2026, 11, 17, 15, 0, 0),
          firestore,
        }),
      /teléfono del complejo/i,
      `Debe rechazar el registro sin teléfono comercial en ${env}`
    );
    assert.equal(store.size, 0, `No debe escribir documentos en Firestore en ${env}`);

    const directPayload = buildSelfServiceComplexPayloads({
      complexId: `comp-direct-${env}`,
      user,
      input: inputSinComercial,
      environment: env,
      nowMs: Date.UTC(2026, 11, 17, 15, 0, 0),
    });
    assert.equal(
      'phone' in directPayload.complexPayload,
      false,
      `buildSelfServiceComplexPayloads no debe sustituir phone con ownerPhone en ${env}`
    );
  }
});

test('7. Validación de formato E.164 en ambos teléfonos (comercial inválido bloquea Paso 1, válidos normalizan independientemente)', async () => {
  // Validación directa de Paso 1 y formulario completo
  const invalidStep1 = validateComplexOnboardingStep1({
    name: 'Complejo Test',
    country: 'Argentina',
    countryCode: 'AR',
    province: 'Buenos Aires',
    locality: 'CABA',
    address: 'Av. Callao 1200',
    timeZone: 'America/Argentina/Buenos_Aires',
    coordinates: null,
    locationSource: 'manual',
    phone: '1234',
    phoneCountryCode: 'US',
  });
  assert.ok(invalidStep1.phone, 'Un teléfono comercial parcial no vacío debe generar error');

  const fullInvalidBoth = validateComplexOnboardingInput({
    name: 'Complejo Test',
    country: 'Argentina',
    countryCode: 'AR',
    province: 'Buenos Aires',
    locality: 'CABA',
    address: 'Av. Callao 1200',
    coordinates: null,
    locationSource: 'manual',
    timeZone: 'America/Argentina/Buenos_Aires',
    phone: '99',
    phoneCountryCode: 'US',
    ownerName: 'Juan Pérez',
    ownerEmail: 'juan@club.com',
    ownerPhone: '88',
    ownerPhoneCountryCode: 'ES',
  });
  assert.ok(fullInvalidBoth.phone);
  assert.ok(fullInvalidBoth.ownerPhone);

  // En UI Paso 2B: ingresar teléfono comercial inválido bloquea avance al Paso 3
  saveOnboardingDraft({
    version: 2,
    step: 2,
    complexSubStep: 'details',
    name: 'Complejo Val',
    country: 'Argentina',
    countryCode: 'AR',
    province: 'Buenos Aires',
    locality: 'CABA',
    address: 'Av. Callao 1200',
    coordinates: null,
    locationSource: 'manual',
    timeZone: 'America/Argentina/Buenos_Aires',
    tzAutoDetected: false,
    isManualAddressMode: false,
    phone: '',
    phoneCountryCode: 'AR',
    phoneCountryManual: false,
    ownerName: 'Lucas Díaz',
    ownerEmail: 'lucas@club.com',
    ownerPhone: '11 5555-6666',
    ownerPhoneCountryCode: 'AR',
    ownerPhoneCountryManual: true,
    pendingGoogleAuthSubmit: false,
    lastAuthError: null,
    updatedAtMs: Date.now(),
  });

  await act(async () => {
    root!.render(
      React.createElement(OnboardingComplexView, {
        user: null,
        environment: 'staging',
        onAuthenticateWithGoogle: async () => null,
        onLogout: async () => {},
        onCancel: () => {},
        onSuccess: () => {},
      })
    );
  });

  await act(async () => {
    setNativeInputValue(container.querySelector('#onboarding-complex-phone') as HTMLInputElement, '1234');
  });

  const advanceBtn = getButtonByText('Avanzar')!;
  assert.equal(advanceBtn.disabled, true, 'No debe habilitar Avanzar si el teléfono comercial es inválido');
  assert.ok(container.querySelector('#onboarding-complex-phone'));
  assert.equal(container.querySelector('[data-onboarding-submit="google"]'), null);

  // Corregir a válido con prefijo independiente -> avanza al Paso 3
  await selectPhoneCountryInWrapper('#onboarding-complex-phone', 'US');
  await act(async () => {
    setNativeInputValue(
      container.querySelector('#onboarding-complex-phone') as HTMLInputElement,
      '415 555 2671'
    );
  });
  assert.equal(getButtonByText('Avanzar')!.disabled, false);
  await act(async () => {
    getButtonByText('Avanzar')!.click();
  });
  assert.ok(
    container.querySelector('[data-onboarding-submit="google"]'),
    'Con teléfono comercial válido debe avanzar al Paso 3'
  );
});

test('8 & 9. Compatibilidad completa con transacción atómica (complejos, members, collaborators, trial 7d) y cero escritura en ownerPhone/managerPhone', () => {
  const nowMs = Date.UTC(2026, 11, 17, 10, 0, 0);
  const built = buildSelfServiceComplexPayloads({
    complexId: 'comp-ar-us-es',
    user: makeMockUser({ uid: 'uid-atomic-1', email: 'owner@club.com' }),
    input: {
      name: 'Padel House',
      country: 'Argentina',
      countryCode: 'AR',
      province: 'Santa Fe',
      locality: 'Rosario',
      address: 'Bv. Oroño 900',
      locationSource: 'manual',
      timeZone: 'America/Argentina/Cordoba',
      phone: '+1 (415) 555-2671',
      phoneCountryCode: 'US',
      ownerName: 'Camila Vera',
      ownerEmail: 'owner@club.com',
      ownerPhone: '612 34 56 78',
      ownerPhoneCountryCode: 'ES',
    },
    nowMs,
    operationId: 'op-atomic-test-1',
    environment: 'staging',
  });

  assert.equal(built.complexPayload.country, 'Argentina');
  assert.equal(built.complexPayload.countryCode, 'AR');
  assert.equal(built.complexPayload.phone, '+14155552671');
  assert.equal('ownerPhone' in built.complexPayload, false);
  assert.equal('managerPhone' in built.complexPayload, false);
  assert.equal(built.complexPayload.clientStatus, 'trial');
  assert.equal(built.complexPayload.onboardingSource, 'self_service');
  assert.equal(built.trialWindow.trialEndsAtMs, nowMs + ONBOARDING_TRIAL_DURATION_MS);

  assert.equal(built.memberPayload.uid, 'uid-atomic-1');
  assert.equal(built.memberPayload.role, 'owner');

  assert.equal(built.collaboratorBase.uid, 'uid-atomic-1');
  assert.equal(built.collaboratorBase.phone, '+34612345678');
  assert.equal(built.collaboratorBase.activeComplexId, 'comp-ar-us-es');
  assert.equal(built.collaboratorBase.selfServiceOnboardingConsumed, true);
  assert.equal(built.collaboratorBase.selfServiceComplexId, 'comp-ar-us-es');
});

test('10. Paso 3 redirige al Paso 2B conservando datos ante teléfono comercial vacío o inválido (Google y correo/contraseña) y guarda consistente en Prod/Staging si es válido', async () => {
  for (const scenario of [
    { label: 'vacío', phone: '' },
    { label: 'inválido', phone: '1234' },
  ]) {
    for (const submitSelector of ['[data-onboarding-submit="google"]']) {
      let createCalls = 0;
      let googleAuthCalls = 0;
      saveOnboardingDraft({
        version: 2,
        step: 3,
        complexSubStep: 'details',
        name: 'Complejo Guard',
        country: 'Argentina',
        countryCode: 'AR',
        province: 'Buenos Aires',
        locality: 'La Plata',
        address: 'Calle 50 420',
        coordinates: null,
        locationSource: 'manual',
        timeZone: 'America/Argentina/Buenos_Aires',
        tzAutoDetected: false,
        isManualAddressMode: false,
        phone: scenario.phone,
        phoneCountryCode: 'US',
        phoneCountryManual: true,
        ownerName: 'Lucas Díaz',
        ownerEmail: 'lucas@club.com',
        ownerPhone: '612 34 56 78',
        ownerPhoneCountryCode: 'ES',
        ownerPhoneCountryManual: true,
        pendingGoogleAuthSubmit: false,
        lastAuthError: null,
        updatedAtMs: Date.now(),
      });

      await act(async () => {
        root!.render(
          React.createElement(OnboardingComplexView, {
            key: `${scenario.label}-${submitSelector}`,
            user: null,
            environment: 'production',
            onAuthenticateWithGoogle: async () => {
              googleAuthCalls += 1;
              return null;
            },
            onLogout: async () => {},
            onCancel: () => {},
            onSuccess: () => {},
            createComplexFn: async () => {
              createCalls += 1;
              throw new Error('No debía intentar crear el complejo');
            },
          })
        );
      });

      const btn = container.querySelector(submitSelector) as HTMLButtonElement;
      assert.ok(btn, `Debe existir botón ${submitSelector}`);
      await act(async () => {
        btn.click();
      });

      assert.equal(googleAuthCalls, 0, `No debe iniciar Google Auth con teléfono ${scenario.label}`);
      assert.equal(createCalls, 0, `No debe crear complejo con teléfono ${scenario.label}`);
      assert.ok(
        container.querySelector('#onboarding-complex-phone'),
        `Debe volver al Paso 2B ante teléfono comercial ${scenario.label} en ${submitSelector}`
      );
      assert.equal(
        (container.querySelector('#onboarding-complex-name') as HTMLInputElement).value,
        'Complejo Guard'
      );
      assert.equal(
        (container.querySelector('#onboarding-complex-phone') as HTMLInputElement).value,
        scenario.phone
      );
      const draftAfter = loadOnboardingDraft();
      assert.equal(draftAfter?.ownerName, 'Lucas Díaz');
      assert.equal(draftAfter?.ownerEmail, 'lucas@club.com');
      assert.equal(draftAfter?.ownerPhoneCountryCode, 'ES');
      assert.equal(draftAfter?.phoneCountryCode, 'US');
    }

    // También si el formulario email/password ya estaba abierto (ej. tras recarga)
    let emailRegisterCalls = 0;
    saveOnboardingDraft({
      version: 2,
      step: 3,
      complexSubStep: 'details',
      name: 'Complejo Guard Email',
      country: 'Argentina',
      countryCode: 'AR',
      province: 'Buenos Aires',
      locality: 'La Plata',
      address: 'Calle 50 420',
      coordinates: null,
      locationSource: 'manual',
      timeZone: 'America/Argentina/Buenos_Aires',
      tzAutoDetected: false,
      isManualAddressMode: false,
      phone: scenario.phone,
      phoneCountryCode: 'US',
      phoneCountryManual: true,
      ownerName: 'Lucas Díaz',
      ownerEmail: 'lucas@club.com',
      ownerPhone: '612 34 56 78',
      ownerPhoneCountryCode: 'ES',
      ownerPhoneCountryManual: true,
      pendingGoogleAuthSubmit: false,
      authMethod: 'email_password',
      authSubmissionState: 'idle',
      lastAuthError: null,
      updatedAtMs: Date.now(),
    });

    await act(async () => {
      root!.render(
        React.createElement(OnboardingComplexView, {
          key: `email-open-${scenario.label}`,
          user: null,
          environment: 'staging',
          onAuthenticateWithGoogle: async () => null,
          onLogout: async () => {},
          onCancel: () => {},
          onSuccess: () => {},
          registerWithEmailFn: async () => {
            emailRegisterCalls += 1;
            throw new Error('No debía crear la cuenta sin teléfono comercial válido');
          },
        })
      );
    });

    const pwdInputs = container.querySelectorAll('input[type="password"]');
    assert.equal(pwdInputs.length, 2, 'Debe mostrar el formulario de registro por correo');
    await act(async () => {
      setNativeInputValue(pwdInputs[0] as HTMLInputElement, 'Segura1234!');
      setNativeInputValue(pwdInputs[1] as HTMLInputElement, 'Segura1234!');
    });
    const form = container.querySelector('form') as HTMLFormElement;
    await act(async () => {
      form.dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
    });
    assert.equal(emailRegisterCalls, 0, `No debe crear cuenta email/password con teléfono ${scenario.label}`);
    assert.ok(
      container.querySelector('#onboarding-complex-phone'),
      `Debe regresar al Paso 2B al enviar email/password con teléfono ${scenario.label}`
    );
    assert.equal(
      (container.querySelector('#onboarding-complex-name') as HTMLInputElement).value,
      'Complejo Guard Email'
    );
  }

  // Registro válido consistente entre Staging y Producción preservando prefijo internacional e independencia
  for (const env of ['staging', 'production'] as const) {
    const { store, firestore } = makeInMemoryFirestore();
    const user = makeMockUser({ uid: `uid-consistent-${env}`, email: 'owner@club.com' });
    const res = await createSelfServiceComplexOnboarding(
      user,
      {
        name: 'Complejo Válido',
        country: 'Argentina',
        countryCode: 'AR',
        province: 'Córdoba',
        locality: 'Córdoba',
        address: 'Av. Colón 1000',
        coordinates: null,
        locationSource: 'manual',
        timeZone: 'America/Argentina/Cordoba',
        phone: '415 555 2671',
        phoneCountryCode: 'US',
        ownerName: 'Camila Vera',
        ownerEmail: 'owner@club.com',
        ownerPhone: '612 34 56 78',
        ownerPhoneCountryCode: 'ES',
      },
      env,
      'email_password',
      {
        operationId: `op-consistent-${env}`,
        resolveServerNowMs: async () => Date.UTC(2026, 11, 17, 15, 0, 0),
        firestore,
      }
    );

    const compDoc = store.get(`complejos/${res.complexId}`)!;
    const colabDoc = store.get(`collaborators/${user.uid}`)!;
    assert.equal(compDoc.phone, '+14155552671', `Debe persistir E.164 comercial en ${env}`);
    assert.equal('email' in compDoc, false, `No debe asumir email comercial en ${env}`);
    assert.equal('ownerName' in compDoc, false, `No debe duplicar ownerName en complejos/{id} (${env})`);
    assert.equal(colabDoc.phone, '+34612345678', `Debe persistir teléfono personal en collaborators/{uid} (${env})`);
    assert.equal(colabDoc.firstName, 'Camila', `Debe persistir firstName en collaborators/{uid} (${env})`);
    assert.equal(colabDoc.lastName, 'Vera', `Debe persistir lastName en collaborators/{uid} (${env})`);
    if (env === 'production') {
      assert.equal(compDoc.ownerPhone, '+34612345678');
    } else {
      assert.equal('ownerPhone' in compDoc, false);
    }
  }
});
