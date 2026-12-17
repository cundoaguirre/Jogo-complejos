import test, { after, before, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import React, { act } from 'react';
import type { Root } from 'react-dom/client';
import { JSDOM } from 'jsdom';
import type { User as FirebaseUser } from 'firebase/auth';

import {
  formatPartialPhoneInput,
  getPhoneCountryCatalog,
  getPhoneCountryOption,
  resolveInitialPhoneCountry,
  searchPhoneCountryCatalog,
  validateStructuredPhoneInput,
} from '../src/shared/phone';
import {
  buildSelfServiceComplexPayloads,
  createSelfServiceComplexOnboarding,
  validateComplexOnboardingStep2,
  type SelfServiceOnboardingTxLike,
} from '../src/lib/complexOnboarding';
import {
  loadOnboardingDraft,
  saveOnboardingDraft,
  sanitizeOnboardingDraft,
} from '../src/lib/onboardingDraftStorage';
import {
  loadInviteDraft,
  saveInviteDraft,
  sanitizeInviteDraft,
} from '../src/lib/inviteDraftStorage';
import { validateEmployeeInviteProfile } from '../src/lib/authValidation';

const ROOT_DIR = path.resolve(import.meta.dirname, '..');

let dom: JSDOM;
let container: HTMLDivElement;
let root: Root | null = null;
let createRootFn: typeof import('react-dom/client').createRoot;
let PhoneInput: typeof import('../src/components/shared/PhoneInput').PhoneInput;
let OnboardingComplexView: typeof import('../src/components/OnboardingComplexView').OnboardingComplexView;
let InviteView: typeof import('../src/components/InviteView').InviteView;
let PersonalInfoModal: typeof import('../src/components/PersonalInfoModal').PersonalInfoModal;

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
    uid: 'uid-3a-1',
    email: 'owner.uy@complejo.uy',
    displayName: 'Diego Rodríguez',
    emailVerified: true,
    photoURL: null,
    providerData: [{ providerId: 'password' } as any],
    getIdToken: async () => 'token-3a',
    getIdTokenResult: async () => ({ issuedAtTime: new Date().toISOString() } as any),
    ...overrides,
  } as unknown as FirebaseUser;
}

before(async () => {
  dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
    url: 'https://staging.jogo.app/',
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
  PhoneInput = (await import('../src/components/shared/PhoneInput')).PhoneInput;
  OnboardingComplexView = (await import('../src/components/OnboardingComplexView'))
    .OnboardingComplexView;
  InviteView = (await import('../src/components/InviteView')).InviteView;
  PersonalInfoModal = (await import('../src/components/PersonalInfoModal'))
    .PersonalInfoModal;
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

test('1 & 2. Catálogo con bandera, prefijo y búsqueda bilingüe (español + inglés + ISO + prefijo)', () => {
  const catalog = getPhoneCountryCatalog();
  assert.ok(catalog.length >= 240);

  const es = getPhoneCountryOption('ES');
  assert.ok(es);
  assert.equal(es.dialPrefix, '+34');
  assert.ok(es.flagEmoji.length > 0);
  assert.ok(es.nameEs.length > 0);
  assert.ok(es.nameEn.length > 0);

  // Búsqueda en español
  assert.ok(searchPhoneCountryCatalog('espana').some((c) => c.countryCode === 'ES'));
  assert.ok(searchPhoneCountryCatalog('alemania').some((c) => c.countryCode === 'DE'));
  assert.ok(searchPhoneCountryCatalog('estados unidos').some((c) => c.countryCode === 'US'));

  // Búsqueda en inglés
  assert.ok(searchPhoneCountryCatalog('spain').some((c) => c.countryCode === 'ES'));
  assert.ok(searchPhoneCountryCatalog('germany').some((c) => c.countryCode === 'DE'));
  assert.ok(searchPhoneCountryCatalog('united states').some((c) => c.countryCode === 'US'));
  assert.ok(searchPhoneCountryCatalog('brazil').some((c) => c.countryCode === 'BR'));

  // Búsqueda por ISO y prefijo
  assert.equal(searchPhoneCountryCatalog('uy')[0]?.countryCode, 'UY');
  assert.ok(searchPhoneCountryCatalog('+598').some((c) => c.countryCode === 'UY'));
  assert.ok(searchPhoneCountryCatalog('45').some((c) => c.countryCode === 'DK'));
});

test('3, 4 & 5. Formateo en vivo, validación nacional/internacional multi-país y rechazo de incompletos/inválidos', () => {
  assert.equal(formatPartialPhoneInput('099123456', 'UY'), '099 123 456');
  assert.equal(formatPartialPhoneInput('612345678', 'ES'), '612 34 56 78');
  // Sin país ni '+': nunca formatea con heurística AR
  assert.equal(formatPartialPhoneInput('1155551234', null), '1155551234');

  const validSamples = [
    { raw: '11 5555-1234', cc: 'AR', e164: '+541155551234' },
    { raw: '011 15 5555-1234', cc: 'AR', e164: '+5491155551234' },
    { raw: '099 123 456', cc: 'UY', e164: '+59899123456' },
    { raw: '9 8765 4321', cc: 'CL', e164: '+56987654321' },
    { raw: '11 91234-5678', cc: 'BR', e164: '+5511912345678' },
    { raw: '55 1234 5678', cc: 'MX', e164: '+525512345678' },
    { raw: '415 555 2671', cc: 'US', e164: '+14155552671' },
    { raw: '612 34 56 78', cc: 'ES', e164: '+34612345678' },
    { raw: '20 12 34 56', cc: 'DK', e164: '+4520123456' },
  ];

  for (const sample of validSamples) {
    const res = validateStructuredPhoneInput({
      rawInput: sample.raw,
      countryCode: sample.cc,
    });
    assert.equal(res.isValid, true, `Esperado válido ${sample.cc}: ${sample.raw}`);
    assert.equal(res.status, 'valid');
    assert.equal(res.normalizedE164, sample.e164);
  }

  const incomplete = validateStructuredPhoneInput({
    rawInput: '99 12',
    countryCode: 'UY',
  });
  assert.equal(incomplete.isValid, false);
  assert.equal(incomplete.status, 'incomplete');
  assert.ok(incomplete.errorMessage);

  const invalid = validateStructuredPhoneInput({
    rawInput: '1234567890',
    countryCode: 'US',
  });
  assert.equal(invalid.isValid, false);
  assert.equal(invalid.status, 'invalid');
  assert.ok(invalid.errorMessage);
});

test('6. Cambio manual de país conserva dígitos ingresados sin conversión silenciosa ni pérdida', async () => {
  let latestValue = '099 123 456';
  let latestCountry: string | null = 'UY';
  let latestValidation: any = null;

  const Harness: React.FC = () => {
    const [val, setVal] = React.useState('099 123 456');
    const [cc, setCc] = React.useState<string | null>('UY');
    return React.createElement(PhoneInput, {
      id: 'harness-phone',
      value: val,
      countryCode: cc,
      onChange: (nextVal, meta) => {
        setVal(nextVal);
        setCc(meta.countryCode);
        latestValue = nextVal;
        latestCountry = meta.countryCode;
        latestValidation = meta.validation;
      },
    });
  };

  await act(async () => {
    root!.render(React.createElement(Harness));
  });

  const trigger = container.querySelector('[data-phone-country-trigger]') as HTMLButtonElement;
  assert.ok(trigger);
  assert.match(trigger.textContent || '', /\+598/);

  await act(async () => {
    trigger.click();
  });

  const searchInput = container.querySelector('[data-phone-country-search]') as HTMLInputElement;
  assert.ok(searchInput);
  await act(async () => {
    setNativeInputValue(searchInput, 'Spain');
  });

  const esOption = container.querySelector('[data-phone-country-option="ES"]') as HTMLButtonElement;
  assert.ok(esOption, 'Búsqueda en inglés "Spain" debe encontrar ES');

  await act(async () => {
    esOption.click();
  });

  assert.equal(latestCountry, 'ES');
  assert.equal(latestValue, '099 123 456', 'No debe convertir ni perder los dígitos nacionales ingresados');
  assert.equal(latestValidation?.isValid, false, 'Debe revalidar el mismo número bajo ES');
});

test('7. Números ambiguos o sin contexto de país NO se auto-interpretan como AR', async () => {
  assert.equal(
    resolveInitialPhoneCountry({ existingPhone: '11 5555-1234', complexContext: {} }),
    null
  );

  const bareNoContext = validateStructuredPhoneInput({
    rawInput: '11 5555-1234',
    countryCode: null,
    complexContext: {},
  });
  assert.equal(bareNoContext.isValid, false);
  assert.equal(bareNoContext.isAmbiguous, true);
  assert.equal(bareNoContext.status, 'needs_country');
  assert.equal(bareNoContext.effectiveCountryCode, null);

  const ambigDigits = validateStructuredPhoneInput({
    rawInput: '59899123456',
    countryCode: null,
    complexContext: {},
  });
  assert.equal(ambigDigits.isValid, false);
  assert.equal(ambigDigits.isAmbiguous, true);
  assert.equal(ambigDigits.status, 'ambiguous');

  const ambigMismatch = validateStructuredPhoneInput({
    rawInput: '59899123456',
    countryCode: 'AR',
  });
  assert.equal(ambigMismatch.isValid, false);
  assert.equal(ambigMismatch.isAmbiguous, true);
  assert.equal(ambigMismatch.status, 'ambiguous');

  const step2Err = validateComplexOnboardingStep2({
    ownerName: 'Juan Pérez',
    ownerEmail: 'juan@test.com',
    ownerPhone: '11 5555-1234',
  });
  assert.ok(step2Err.ownerPhone, 'Onboarding Step 2 no debe asumir AR sin contexto');

  const inviteErr = validateEmployeeInviteProfile({
    firstName: 'Juan',
    lastName: 'Pérez',
    email: 'juan@test.com',
    phone: '11 5555-1234',
  });
  assert.ok(inviteErr.phone, 'Invitación no debe asumir AR sin contexto');

  // En UI sin contexto ni teléfono con +, muestra estado neutro "País" (no AR)
  await act(async () => {
    root!.render(
      React.createElement(PhoneInput, {
        id: 'neutral-phone',
        value: '',
        countryCode: null,
        complexContext: {},
        onChange: () => {},
      })
    );
  });
  const trigger = container.querySelector('[data-phone-country-trigger]') as HTMLButtonElement;
  assert.match(trigger.textContent || '', /País/);
  assert.doesNotMatch(trigger.textContent || '', /\+54/);
});

test('8 & 11. PersonalInfoModal preserva teléfonos históricos inválidos sin bloquear edición de otros campos, distingue error nuevo y permite perfil personal de staff con 0 lecturas extra', async () => {
  const venueSaves: any[] = [];
  const collabSaves: any[] = [];
  let subscribeCalls = 0;

  // Caso A: Dueño con teléfono histórico inválido en Encargado ("1234") edita ownerName sin tocar managerPhone -> guarda preservando "1234" y sin exponer campo activo ownerPhone
  await act(async () => {
    root!.render(
      React.createElement(PersonalInfoModal, {
        isOpen: true,
        onClose: () => {},
        complexId: 'comp_uy_hist',
        firebaseOverride: {
          user: makeMockUser({ uid: 'owner-1', email: 'owner@uy.com' }),
          collaboratorData: {
            uid: 'owner-1',
            email: 'owner@uy.com',
            name: 'Diego Rodríguez',
            firstName: 'Diego',
            lastName: 'Rodríguez',
            phone: '999-old',
            photoURL: null,
            activeComplexId: 'comp_uy_hist',
            complexIds: ['comp_uy_hist'],
            memberships: [{ complexId: 'comp_uy_hist', complexName: 'Punta Pádel', role: 'owner' }],
          },
          activeComplex: { id: 'comp_uy_hist', countryCode: 'UY', country: 'Uruguay', timeZone: 'America/Montevideo' } as any,
          isStaff: false,
          isOwner: true,
        },
        subscribeFnOverride: (_cid, cb) => {
          subscribeCalls += 1;
          cb({
            id: 'comp_uy_hist',
            countryCode: 'UY',
            country: 'Uruguay',
            timeZone: 'America/Montevideo',
            ownerName: 'Diego Antiguo',
            ownerPhone: '+59899000111',
            ownerEmail: 'owner@uy.com',
            managerName: 'Lucía',
            managerPhone: '1234',
            managerEmail: 'lucia@uy.com',
          });
          return () => {};
        },
        saveVenueFnOverride: async (_cid, prof) => {
          venueSaves.push(prof);
        },
        saveCollabFnOverride: async (uid, upd) => {
          collabSaves.push({ uid, ...upd });
        },
      })
    );
  });

  assert.equal(subscribeCalls, 1, 'Debe usar únicamente la suscripción existente del modal (0 lecturas extra)');
  assert.equal(container.querySelector('#personal-owner-phone'), null, '3A.2: ownerPhone no debe seguir como input activo editable');
  assert.match(container.textContent || '', /Número histórico guardado/);

  const ownerNameInput = container.querySelector('#personal-owner-name') as HTMLInputElement;
  await act(async () => {
    setNativeInputValue(ownerNameInput, 'Diego Actualizado');
  });

  const saveBtn = Array.from(container.querySelectorAll('button')).find((b) =>
    (b.textContent || '').includes('Guardar')
  ) as HTMLButtonElement;
  await act(async () => {
    saveBtn.click();
  });

  assert.equal(venueSaves.length, 1, 'No debe bloquear guardado de otros campos por teléfono histórico');
  assert.equal(venueSaves[0].ownerName, 'Diego Actualizado');
  assert.equal('ownerPhone' in venueSaves[0], false, 'Editar Dueño nombre/email no debe tocar ownerPhone');

  // Caso B: Usuario reemplaza managerPhone histórico por un número nuevo INVÁLIDO -> bloquea guardado y muestra error distinto
  const managerPhoneInput = container.querySelector('#personal-manager-phone') as HTMLInputElement;
  await act(async () => {
    setNativeInputValue(managerPhoneInput, '12');
  });
  await act(async () => {
    saveBtn.click();
  });
  assert.equal(venueSaves.length, 1, 'Un teléfono nuevo inválido sí debe bloquear el guardado');
  assert.match(container.textContent || '', /Faltan dígitos/);

  // Caso C: Usuario corrige a teléfono uruguayo nacional válido "099 555 444" -> normaliza a E.164 "+59899555444"
  await act(async () => {
    setNativeInputValue(managerPhoneInput, '099 555 444');
  });
  await act(async () => {
    saveBtn.click();
  });
  assert.equal(venueSaves.length, 2);
  assert.equal(venueSaves[1].managerPhone, '+59899555444');
  assert.equal('ownerPhone' in venueSaves[1], false);

  // Caso D: Colaborador staff edita su teléfono personal en collaborators/{uid} sin escribir a complejos/{cid}, sin suscribirse a complejos y sin ver teléfonos de dueño/encargado
  venueSaves.length = 0;
  collabSaves.length = 0;
  let staffSubscribeCalls = 0;

  await act(async () => {
    root!.render(
      React.createElement(PersonalInfoModal, {
        isOpen: true,
        onClose: () => {},
        complexId: 'comp_uy_hist',
        firebaseOverride: {
          user: makeMockUser({ uid: 'staff-1', email: 'staff@uy.com' }),
          collaboratorData: {
            uid: 'staff-1',
            email: 'staff@uy.com',
            name: 'Sofía Silva',
            firstName: 'Sofía',
            lastName: 'Silva',
            phone: '',
            photoURL: null,
            activeComplexId: 'comp_uy_hist',
            complexIds: ['comp_uy_hist'],
            memberships: [{ complexId: 'comp_uy_hist', complexName: 'Punta Pádel', role: 'staff' }],
          },
          activeComplex: {
            id: 'comp_uy_hist',
            countryCode: 'UY',
            country: 'Uruguay',
            timeZone: 'America/Montevideo',
            ownerPhone: '+59899555444',
            managerPhone: '+59899123456',
          } as any,
          isStaff: true,
          isOwner: false,
        },
        subscribeFnOverride: (_cid, cb) => {
          staffSubscribeCalls += 1;
          cb({
            id: 'comp_uy_hist',
            countryCode: 'UY',
            ownerName: 'Diego',
            ownerPhone: '+59899555444',
            managerPhone: '+59899123456',
          });
          return () => {};
        },
        saveVenueFnOverride: async (_cid, prof) => {
          venueSaves.push(prof);
        },
        saveCollabFnOverride: async (uid, upd) => {
          collabSaves.push({ uid, ...upd });
        },
      })
    );
  });

  assert.equal(staffSubscribeCalls, 0, 'Staff no debe suscribirse a contactos del complejo desde PersonalInfoModal');
  assert.equal(container.querySelector('#personal-owner-phone'), null, 'Staff no debe ver sección Dueño');
  assert.equal(container.querySelector('#personal-manager-phone'), null, 'Staff no debe ver sección Encargado');
  assert.doesNotMatch(container.textContent || '', /\+59899555444/);
  assert.doesNotMatch(container.textContent || '', /\+59899123456/);

  const collabPhoneInput = container.querySelector('#personal-collab-phone') as HTMLInputElement;
  await act(async () => {
    setNativeInputValue(collabPhoneInput, '094 222 333');
  });
  const saveStaffBtn = Array.from(container.querySelectorAll('button')).find((b) =>
    (b.textContent || '').includes('Guardar')
  ) as HTMLButtonElement;
  await act(async () => {
    saveStaffBtn.click();
  });

  assert.equal(venueSaves.length, 0, 'Staff nunca debe intentar escribir en complejos/{cid}');
  assert.equal(collabSaves.length, 1);
  assert.equal(collabSaves[0].uid, 'staff-1');
  assert.equal(collabSaves[0].phone, '+59894222333');
});

test('9 & 10. OnboardingComplexView hereda país del Paso 1, persiste país en draft y normaliza a E.164 en payload', async () => {
  saveOnboardingDraft({
    version: 2,
    step: 2,
    name: 'Complejo Montevideo',
    country: 'Uruguay',
    countryCode: 'UY',
    province: 'Montevideo',
    locality: 'Montevideo',
    address: 'Av. Brasil 2500',
    coordinates: null,
    locationSource: 'manual',
    timeZone: 'America/Montevideo',
    tzAutoDetected: false,
    isManualAddressMode: true,
    ownerName: 'Martín Silva',
    ownerEmail: 'martin@complejo.uy',
    ownerPhone: '',
    pendingGoogleAuthSubmit: false,
    lastAuthError: null,
    updatedAtMs: Date.now(),
  });

  const restoredDraft = loadOnboardingDraft();
  assert.equal(restoredDraft?.countryCode, 'UY');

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

  const trigger = container.querySelector('[data-phone-country-trigger]') as HTMLButtonElement;
  assert.ok(trigger);
  assert.match(trigger.textContent || '', /\+598/, 'Step 2 debe iniciar con +598 heredado de Uruguay');

  const phoneInput = container.querySelector('#onboarding-owner-phone') as HTMLInputElement;
  await act(async () => {
    setNativeInputValue(phoneInput, '099 765 432');
  });

  const savedDraft = sanitizeOnboardingDraft(loadOnboardingDraft());
  assert.equal(savedDraft?.ownerPhoneCountryCode, 'UY');
  assert.equal(savedDraft?.ownerPhone, '099 765 432');

  const built = buildSelfServiceComplexPayloads({
    complexId: 'comp_uy_1',
    user: makeMockUser({ uid: 'uid-uy', email: 'martin@complejo.uy' }),
    input: {
      name: 'Complejo Montevideo',
      country: 'Uruguay',
      countryCode: 'UY',
      province: 'Montevideo',
      locality: 'Montevideo',
      address: 'Av. Brasil 2500',
      locationSource: 'manual',
      timeZone: 'America/Montevideo',
      ownerName: 'Martín Silva',
      ownerEmail: 'martin@complejo.uy',
      ownerPhone: savedDraft!.ownerPhone,
      ownerPhoneCountryCode: savedDraft!.ownerPhoneCountryCode,
    },
  });

  assert.equal(built.collaboratorBase.phone, '+59899765432');
  assert.equal('ownerPhone' in built.complexPayload, false);
  assert.equal('phone' in built.complexPayload, false);
});

test('11. InviteView hereda país del complejo, persiste phoneCountryCode en draft y normaliza a E.164 en envío', async () => {
  saveInviteDraft({
    version: 1,
    token: 'member-comp_es-tok999',
    firstName: 'Lucía',
    lastName: 'Fernández',
    email: 'lucia@club.es',
    phone: '612 34 56 78',
    phoneCountryCode: 'ES',
    authSubmissionState: 'idle',
    lastAuthError: null,
    updatedAtMs: Date.now(),
  });
  assert.equal(sanitizeInviteDraft(loadInviteDraft('member-comp_es-tok999'))?.phoneCountryCode, 'ES');

  let claimedProfile: any = null;
  await act(async () => {
    root!.render(
      React.createElement(InviteView, {
        token: 'member-comp_es-tok999',
        isStagingOverride: true,
        onSuccess: () => {},
        onNavigateHome: () => {},
        firebaseOverride: {
          user: makeMockUser({ uid: 'uid-es-1', email: 'lucia@club.es', emailVerified: true }),
          collaboratorData: {
            uid: 'uid-es-1',
            email: 'lucia@club.es',
            name: 'Lucía Fernández',
            photoURL: null,
            activeComplexId: null,
            complexIds: [],
            memberships: [],
          },
          environmentAccessStatus: 'authorized',
          hasAccess: false,
          loading: false,
          reloadCollaboratorData: async () => {},
          logout: async () => {},
        },
        validateFnOverride: async () => ({
          valid: true,
          isMemberInvite: true,
          complexId: 'comp_es',
          complexName: 'Madrid Pádel',
          complexCountryCode: 'ES',
          complexCountry: 'España',
          complexTimeZone: 'Europe/Madrid',
        }),
        claimFnOverride: async (_tok, _user, opts) => {
          claimedProfile = opts?.profile;
          return {
            success: true,
            complexId: 'comp_es',
            complexName: 'Madrid Pádel',
            role: 'staff',
            isMemberInvite: true,
          };
        },
      })
    );
  });

  // Esperar ciclo async de validación + auto-claim (el draft tenía ES + 612 34 56 78 válido, aunque si authSubmissionState es idle abre formulario si no tenía profile completo)
  const trigger = container.querySelector('[data-phone-country-trigger]') as HTMLButtonElement | null;
  if (trigger) {
    assert.match(trigger.textContent || '', /\+34/);
    const confirmBtn = container.querySelector('[data-invite-action="confirm-profile-join"]') as HTMLButtonElement;
    assert.ok(confirmBtn);
    await act(async () => {
      confirmBtn.closest('form')?.dispatchEvent(
        new dom.window.Event('submit', { bubbles: true, cancelable: true })
      );
    });
  }

  assert.equal(claimedProfile?.phone, '+34612345678');
  assert.equal(claimedProfile?.phoneCountryCode, 'ES');
});

test('12. Invariantes de fase 3A: encapsulación estricta en src/shared/phone, sin cambios en reglas/índices ni fugas a Producción', () => {
  const phoneInputCode = fs.readFileSync(
    path.join(ROOT_DIR, 'src/components/shared/PhoneInput.tsx'),
    'utf8'
  );
  assert.doesNotMatch(phoneInputCode, /libphonenumber-js/);
  assert.doesNotMatch(phoneInputCode, /firebase\/firestore/);

  const appCode = fs.readFileSync(path.join(ROOT_DIR, 'src/App.tsx'), 'utf8');
  assert.doesNotMatch(appCode, /libphonenumber-js/);
  assert.doesNotMatch(appCode, /crm-jogo-76af9/);

  assert.equal(fs.existsSync(path.join(ROOT_DIR, 'firestore.staging.rules')), true);
  assert.equal(fs.existsSync(path.join(ROOT_DIR, 'firestore.rules')), true);
  assert.equal(fs.existsSync(path.join(ROOT_DIR, 'firestore.indexes.json')), true);
});

test('13 (3A.1). Onboarding autónomo en Staging guarda teléfono personal en collaborators/{uid}.phone en E.164, no lo copia a complejos/{cid} y soporta idempotencia', async () => {
  const store = new Map<string, Record<string, any>>();
  store.set('collaborators/uid-onb-stg', {
    uid: 'uid-onb-stg',
    email: 'owner.stg@club.uy',
    name: 'Owner UY',
    activeComplexId: 'staging-sandbox-uid-onb-stg',
    complexIds: ['staging-sandbox-uid-onb-stg'],
    memberships: [{ complexId: 'staging-sandbox-uid-onb-stg', complexName: 'Sandbox', role: 'owner' }],
  });

  let seq = 0;
  const firestoreMock = {
    createComplexDocRef: () => ({ id: `comp-stg-${++seq}`, path: `complejos/comp-stg-${seq}` }),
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

  const userObj = makeMockUser({ uid: 'uid-onb-stg', email: 'owner.stg@club.uy', emailVerified: true });
  const input = {
    name: 'Club Montevideo',
    country: 'Uruguay',
    countryCode: 'UY',
    province: 'Montevideo',
    locality: 'Montevideo',
    address: 'Av. Italia 3200',
    coordinates: null,
    locationSource: 'manual' as const,
    timeZone: 'America/Montevideo',
    ownerName: 'Martín Silva',
    ownerEmail: 'owner.stg@club.uy',
    ownerPhone: '099 765 432',
    ownerPhoneCountryCode: 'UY',
  };

  const res1 = await createSelfServiceComplexOnboarding(userObj, input, 'staging', 'email_password', {
    operationId: 'op-3a1-uy-001',
    resolveServerNowMs: async () => Date.UTC(2026, 11, 16, 12, 0, 0),
    firestore: firestoreMock,
  });

  const compDoc = store.get(`complejos/${res1.complexId}`);
  const colabDoc = store.get('collaborators/uid-onb-stg');
  const memberDoc = store.get(`complejos/${res1.complexId}/members/uid-onb-stg`);

  assert.equal(colabDoc?.phone, '+59899765432');
  assert.equal('ownerPhone' in (compDoc || {}), false, 'No debe copiar teléfono personal a complejos.ownerPhone');
  assert.equal('phone' in (compDoc || {}), false, 'No debe inventar fallback en complejos.phone');
  assert.equal(memberDoc?.role, 'owner');

  // Reintento idempotente con mismo operationId preserva el teléfono y no duplica complejos
  const res2 = await createSelfServiceComplexOnboarding(userObj, input, 'staging', 'email_password', {
    operationId: 'op-3a1-uy-001',
    resolveServerNowMs: async () => Date.UTC(2026, 11, 16, 12, 0, 0),
    firestore: firestoreMock,
  });
  assert.equal(res2.complexId, res1.complexId);
  assert.equal(res2.alreadyCompleted, true);
  assert.equal(store.get('collaborators/uid-onb-stg')?.phone, '+59899765432');
});

test('14 (3A.1). PersonalInfoModal: owner y manager editan su propio teléfono sin escribir en complejos/{cid}, sin fallbacks y sin cruce de usuarios', async () => {
  for (const roleCase of [
    { role: 'owner' as const, uid: 'uid-owner-profile', isOwner: true, phoneInput: '099 111 222', expected: '+59899111222' },
    { role: 'manager' as const, uid: 'uid-manager-profile', isOwner: false, phoneInput: '098 333 444', expected: '+59898333444' },
  ]) {
    const venueSaves: any[] = [];
    const collabSaves: any[] = [];

    await act(async () => {
      root!.render(
        React.createElement(PersonalInfoModal, {
          isOpen: true,
          onClose: () => {},
          complexId: 'comp_uy_roles',
          firebaseOverride: {
            user: makeMockUser({ uid: roleCase.uid, email: `${roleCase.role}@uy.com` }),
            collaboratorData: {
              uid: roleCase.uid,
              email: `${roleCase.role}@uy.com`,
              name: `Usuario ${roleCase.role}`,
              firstName: 'Usuario',
              lastName: roleCase.role,
              phone: '',
              photoURL: null,
              activeComplexId: 'comp_uy_roles',
              complexIds: ['comp_uy_roles'],
              memberships: [{ complexId: 'comp_uy_roles', complexName: 'Punta', role: roleCase.role }],
            },
            activeComplex: { id: 'comp_uy_roles', countryCode: 'UY', country: 'Uruguay', timeZone: 'America/Montevideo' } as any,
            isStaff: false,
            isOwner: roleCase.isOwner,
          },
          subscribeFnOverride: (_cid, cb) => {
            cb({
              id: 'comp_uy_roles',
              countryCode: 'UY',
              ownerName: 'Dueño',
              ownerPhone: '+59899000111',
              ownerEmail: 'owner@uy.com',
              managerName: 'Encargado',
              managerPhone: '+59899000222',
              managerEmail: 'manager@uy.com',
              phone: '+59829001122',
            });
            return () => {};
          },
          saveVenueFnOverride: async (_cid, prof) => {
            venueSaves.push(prof);
          },
          saveCollabFnOverride: async (uid, upd) => {
            collabSaves.push({ uid, ...upd });
          },
        })
      );
    });

    const collabPhoneEl = container.querySelector('#personal-collab-phone') as HTMLInputElement;
    assert.equal(collabPhoneEl.value, '', 'Nunca debe hacer fallback a ownerPhone ni managerPhone');

    await act(async () => {
      setNativeInputValue(collabPhoneEl, roleCase.phoneInput);
    });

    const saveBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      (b.textContent || '').includes('Guardar')
    ) as HTMLButtonElement;
    await act(async () => {
      saveBtn.click();
    });

    assert.equal(collabSaves.length, 1);
    assert.equal(collabSaves[0].uid, roleCase.uid);
    assert.equal(collabSaves[0].phone, roleCase.expected);
    assert.equal(venueSaves.length, 0, `${roleCase.role}: editar solo Mi cuenta personal debe ejecutar 0 escrituras en complejos/{cid}`);
  }
});

test('15 (3A.1 -> 3A.2). Registros históricos: valores ambiguos no se autocompletan ni migran; el asistente guiado exige país o confirmación explícita antes de resolver atómicamente', async () => {
  const venueSaves: any[] = [];
  const collabSaves: any[] = [];
  const atomicCalls: any[] = [];

  // 1. Caso ambiguo / sin contexto de país: NO autocompleta ni migra sin selección de país y confirmación explícita
  await act(async () => {
    root!.render(
      React.createElement(PersonalInfoModal, {
        isOpen: true,
        onClose: () => {},
        complexId: 'comp_ambig',
        firebaseOverride: {
          user: makeMockUser({ uid: 'owner-ambig', email: 'ambig@club.com' }),
          collaboratorData: {
            uid: 'owner-ambig',
            email: 'ambig@club.com',
            name: 'Owner Ambig',
            firstName: 'Owner',
            lastName: 'Ambig',
            phone: '',
            photoURL: null,
            activeComplexId: 'comp_ambig',
            complexIds: ['comp_ambig'],
            memberships: [{ complexId: 'comp_ambig', complexName: 'Ambig', role: 'owner' }],
          },
          activeComplex: { id: 'comp_ambig', ownerUid: 'owner-ambig' } as any,
          isStaff: false,
          isOwner: true,
        },
        subscribeFnOverride: (_cid, cb) => {
          cb({
            id: 'comp_ambig',
            ownerUid: 'owner-ambig',
            ownerPhone: '11 5555-1234', // Sin country/timezone: ambiguo
            managerPhone: '+5491144445555',
            phone: '+541140001111',
            legacyPhoneReviewStatus: 'confirmed_commercial',
          });
          return () => {};
        },
        saveVenueFnOverride: async (_cid, prof) => {
          venueSaves.push(prof);
        },
        saveCollabFnOverride: async (uid, upd) => {
          collabSaves.push({ uid, ...upd });
        },
        resolveLegacyPhoneFnOverride: async (req) => {
          atomicCalls.push(req);
          return {
            success: true,
            alreadyApplied: false,
            reviewStatus: req.expectedState.reviewStatus,
            complexPhoneCleared: false,
            ownerPhoneCleared: true,
            resultingCollaboratorPhone: '+5491155551234',
            resultingComplexPhone: '+541140001111',
          };
        },
      })
    );
  });

  assert.equal((container.querySelector('#personal-collab-phone') as HTMLInputElement).value, '', 'No debe autocompletar el perfil personal sin confirmación');
  const startOwnerReviewBtn = container.querySelector('[data-legacy-owner-start="true"]') as HTMLButtonElement;
  assert.ok(startOwnerReviewBtn);
  await act(async () => {
    startOwnerReviewBtn.click();
  });
  // Al intentar confirmar un ambiguo sin país, debe bloquear y mostrar error (0 llamadas atómicas)
  const confirmOwnerBtnAmbig = container.querySelector('[data-legacy-confirm-btn="owner"]') as HTMLButtonElement;
  await act(async () => {
    confirmOwnerBtnAmbig.click();
  });
  assert.equal(atomicCalls.length, 0, 'Valores ambiguos sin país no deben migrarse ni resolverse silenciosamente');
  assert.ok(container.querySelector('[data-legacy-phone-error="true"]'));

  // 2. Caso válido histórico: no autocompleta ni escribe al guardar, y resuelve atómicamente con confirmación explícita
  await act(async () => {
    root!.render(
      React.createElement(PersonalInfoModal, {
        isOpen: true,
        onClose: () => {},
        complexId: 'comp_legacy_valid',
        firebaseOverride: {
          user: makeMockUser({ uid: 'owner-hist-1', email: 'owner@club.uy' }),
          collaboratorData: {
            uid: 'owner-hist-1',
            email: 'owner@club.uy',
            name: 'Diego López',
            firstName: 'Diego',
            lastName: 'López',
            phone: '',
            photoURL: null,
            activeComplexId: 'comp_legacy_valid',
            complexIds: ['comp_legacy_valid'],
            memberships: [{ complexId: 'comp_legacy_valid', complexName: 'Club', role: 'owner' }],
          },
          activeComplex: { id: 'comp_legacy_valid', ownerUid: 'owner-hist-1', countryCode: 'UY' } as any,
          isStaff: false,
          isOwner: true,
        },
        subscribeFnOverride: (_cid, cb) => {
          cb({
            id: 'comp_legacy_valid',
            ownerUid: 'owner-hist-1',
            countryCode: 'UY',
            ownerName: 'Diego López',
            ownerPhone: '+59899888777',
            ownerEmail: 'owner@club.uy',
            managerName: 'Encargado',
            managerPhone: '+59899111222',
            managerEmail: 'enc@club.uy',
            phone: '+59829000000',
            legacyPhoneReviewStatus: 'confirmed_commercial',
          });
          return () => {};
        },
        saveVenueFnOverride: async (_cid, prof) => {
          venueSaves.push(prof);
        },
        saveCollabFnOverride: async (uid, upd) => {
          collabSaves.push({ uid, ...upd });
        },
        resolveLegacyPhoneFnOverride: async (req) => {
          atomicCalls.push(req);
          return {
            success: true,
            alreadyApplied: false,
            reviewStatus: 'confirmed_commercial',
            complexPhoneCleared: false,
            ownerPhoneCleared: true,
            resultingCollaboratorPhone: '+59899888777',
            resultingComplexPhone: '+59829000000',
          };
        },
      })
    );
  });

  const ownerWizardCard = container.querySelector('[data-legacy-owner-review="true"]');
  assert.ok(ownerWizardCard, 'Debe mostrar revisión de ownerPhone cuando está presente');
  assert.equal((container.querySelector('#personal-collab-phone') as HTMLInputElement).value, '', 'No debe autocompletar silenciosamente sin confirmación');

  await act(async () => {
    (container.querySelector('[data-legacy-owner-start="true"]') as HTMLButtonElement).click();
  });
  await act(async () => {
    (container.querySelector('[data-legacy-confirm-btn="owner"]') as HTMLButtonElement).click();
  });

  assert.equal(atomicCalls.length, 1);
  assert.equal(atomicCalls[0].ownerPhoneDecision, 'clear_after_personal_check');
  assert.equal(atomicCalls[0].ownerPersonalResolution?.personalPhone, '+59899888777');
  assert.equal(venueSaves.length, 0);
  assert.equal(collabSaves.length, 0);
  assert.equal(container.querySelector('[data-legacy-owner-review="true"]'), null, 'Idempotencia UI: bloque desaparece tras resolverse');
});

test('16 (3A.1). Auditoría estática de reglas Staging y aislamiento estricto de Producción (firestore.rules intacto)', () => {
  const stagingRules = fs.readFileSync(path.join(ROOT_DIR, 'firestore.staging.rules'), 'utf8');
  assert.equal(stagingRules.includes("!('ownerPhone' in request.resource.data)"), true);
  assert.equal(stagingRules.includes("'phone' in getAfter(colabPath).data"), true);
  assert.equal(stagingRules.includes("allow read: if isAuthorizedStagingTester() && (request.auth.uid == userId || isStagingAdminRole());"), true);

  // firestore.rules de Producción no debe haber sido alterada por 3A.1
  const prodRules = fs.readFileSync(path.join(ROOT_DIR, 'firestore.rules'), 'utf8');
  assert.equal(prodRules.includes("'ownerPhone' in request.resource.data"), true);
});
