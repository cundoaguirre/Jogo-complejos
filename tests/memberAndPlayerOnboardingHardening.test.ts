import test, { after, before, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import React, { act } from 'react';
import type { Root } from 'react-dom/client';
import { JSDOM } from 'jsdom';
import type { User as FirebaseUser } from 'firebase/auth';

import { sanitizeComplexDocForRole } from '../src/lib/complexPrivacy';
import { buildSelfServiceComplexPayloads } from '../src/lib/complexOnboarding';
import { resetSharedDataStoresForTests } from '../src/shared/data';
import { PersonalInfoModal } from '../src/components/PersonalInfoModal';
import { CreateUserModal } from '../src/components/CreateUserModal';
import { NewUserModal } from '../src/components/NewUserModal';

const ROOT_DIR = path.resolve(import.meta.dirname, '..');

let dom: JSDOM;
let container: HTMLDivElement;
let root: Root | null = null;
let createRootFn: typeof import('react-dom/client').createRoot;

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
    uid: 'uid-staff-1',
    email: 'staff@club.uy',
    displayName: 'Sofía Silva',
    emailVerified: true,
    photoURL: null,
    providerData: [{ providerId: 'password' } as any],
    getIdToken: async () => 'token-1',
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
});

beforeEach(() => {
  resetSharedDataStoresForTests();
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

test('1. Privacidad en cliente: sanitizeComplexDocForRole oculta campos sensibles según rol sin lecturas extra', () => {
  const rawComplex = {
    id: 'comp_uy',
    name: 'Club Montevideo',
    phone: '+59829001122',
    countryCode: 'UY',
    ownerUid: 'uid-owner',
    ownerName: 'Juan Owner',
    ownerEmail: 'owner@club.uy',
    ownerPhone: '+59899888777',
    managerName: 'Carlos Encargado',
    managerPhone: '+59898777666',
    managerEmail: 'encargado@club.uy',
    memberInviteEnabled: true,
    memberInviteToken: 'secret-member-token',
    legacyPhoneReviewStatus: 'confirmed_commercial',
    legacyPhoneReviewedAt: '2026-10-01T10:00:00Z',
    legacyPhoneReviewedByUid: 'uid-owner',
  };

  // Owner recibe todo intacto
  const ownerDoc = sanitizeComplexDocForRole(rawComplex, 'owner')!;
  assert.equal(ownerDoc.ownerName, 'Juan Owner');
  assert.equal(ownerDoc.ownerEmail, 'owner@club.uy');
  assert.equal(ownerDoc.ownerPhone, '+59899888777');
  assert.equal(ownerDoc.memberInviteToken, 'secret-member-token');
  assert.equal(ownerDoc.managerPhone, '+59898777666');

  // Manager no recibe datos personales de Owner, token de invitación ni metadata de auditoría
  const managerDoc = sanitizeComplexDocForRole(rawComplex, 'manager')!;
  assert.equal(managerDoc.phone, '+59829001122');
  assert.equal('ownerName' in managerDoc, false);
  assert.equal('ownerEmail' in managerDoc, false);
  assert.equal('ownerPhone' in managerDoc, false);
  assert.equal('memberInviteToken' in managerDoc, false);
  assert.equal('legacyPhoneReviewStatus' in managerDoc, false);
  assert.equal(managerDoc.managerName, 'Carlos Encargado');
  assert.equal(managerDoc.managerPhone, '+59898777666');

  // Staff no recibe datos personales de Owner ni de Manager ni token de invitación
  const staffDoc = sanitizeComplexDocForRole(rawComplex, 'staff')!;
  assert.equal(staffDoc.phone, '+59829001122');
  assert.equal('ownerName' in staffDoc, false);
  assert.equal('ownerEmail' in staffDoc, false);
  assert.equal('ownerPhone' in staffDoc, false);
  assert.equal('memberInviteToken' in staffDoc, false);
  assert.equal('managerName' in staffDoc, false);
  assert.equal('managerPhone' in staffDoc, false);
  assert.equal('managerEmail' in staffDoc, false);

  assert.equal(sanitizeComplexDocForRole(null, 'staff'), null);
});

test('2. CreateUserModal integra PhoneInput internacional, valida formato/email y normaliza E.164', async () => {
  const createdPayloads: Array<{ name: string; phone: string; email?: string }> = [];

  await act(async () => {
    root?.render(
      React.createElement(CreateUserModal, {
        isOpen: true,
        onClose: () => {},
        complexContext: { countryCode: 'UY', timeZone: 'America/Montevideo' },
        onCreate: async (payload) => {
          createdPayloads.push(payload);
        },
      })
    );
  });

  const nameInput = container.querySelector('#create-user-name') as HTMLInputElement;
  const phoneInput = container.querySelector('#create-user-phone') as HTMLInputElement;
  const emailInput = container.querySelector('#create-user-email') as HTMLInputElement;
  const channelSelect = container.querySelector('#create-user-channel') as HTMLSelectElement;
  const form = container.querySelector('form') as HTMLFormElement;

  assert.ok(nameInput, 'Debe renderizar input de nombre');
  assert.ok(phoneInput, 'Debe renderizar PhoneInput (#create-user-phone)');
  assert.ok(emailInput, 'Debe renderizar input de email');
  assert.ok(channelSelect, 'Debe renderizar selector de canal');
  assert.ok(form, 'Debe renderizar formulario');

  // 1) Número inválido bloquea el envío y muestra error de PhoneInput
  await act(async () => {
    setNativeInputValue(nameInput, 'Mateo Gómez');
    setNativeInputValue(phoneInput, '123');
    channelSelect.value = 'WhatsApp';
    channelSelect.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
  });
  await act(async () => {
    form.dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
  });
  assert.equal(createdPayloads.length, 0);
  assert.match(container.textContent || '', /teléfono|válido|dígitos|corto/i);

  // 2) Teléfono válido pero email inválido bloquea el envío
  await act(async () => {
    setNativeInputValue(phoneInput, '099 123 456');
    setNativeInputValue(emailInput, 'correo-mal');
  });
  await act(async () => {
    form.dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
  });
  assert.equal(createdPayloads.length, 0);
  assert.match(container.textContent || '', /correo electrónico válido/i);

  // 3) Número nacional UY válido + email válido se normaliza a E.164 (+59899123456)
  await act(async () => {
    setNativeInputValue(emailInput, '  Mateo@Club.UY ');
  });
  await act(async () => {
    form.dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
  });
  assert.equal(createdPayloads.length, 1);
  assert.equal(createdPayloads[0].name, 'Mateo Gómez');
  assert.equal(createdPayloads[0].phone, '+59899123456');
  assert.equal(createdPayloads[0].email, 'Mateo@Club.UY');
});

test('3. PersonalInfoModal permite a Staff y Manager ver y editar solo sus datos personales sin acceso a terceros', async () => {
  const collabSaves: Array<{ uid: string; data: Record<string, any> }> = [];
  let privateOwnerFetchCalls = 0;

  // Staff con override malicioso de isOwnerOverride=true igual queda bloqueado de secciones Owner
  await act(async () => {
    root?.render(
      React.createElement(PersonalInfoModal, {
        isOpen: true,
        onClose: () => {},
        complexId: 'comp-1',
        firebaseOverride: {
          user: makeMockUser({ uid: 'uid-staff-99', email: 'staff99@club.uy' }),
          activeComplex: {
            id: 'comp-1',
            name: 'Club 1',
            countryCode: 'UY',
            ownerPhone: '+59899888777',
            managerName: 'Otro Encargado',
            managerPhone: '+59898777666',
          },
          collaboratorData: {
            uid: 'uid-staff-99',
            email: 'staff99@club.uy',
            firstName: 'Sofía',
            lastName: 'Silva',
            name: 'Sofía Silva',
            phone: '+59894111222',
            photoURL: null,
            activeComplexId: 'comp-1',
            memberships: [{ complexId: 'comp-1', complexName: 'Club 1', role: 'staff' }],
          },
          isOwner: true,
          isStaff: true,
        },
        fetchPrivateOwnerFnOverride: async () => {
          privateOwnerFetchCalls += 1;
          return { ownerPhone: '+59899888777' };
        },
        saveCollabFnOverride: async (uid, data) => {
          collabSaves.push({ uid, data });
        },
      })
    );
  });

  // Secciones visibles: cuenta personal + badge de rol + correo solo lectura; sin manager/owner
  assert.ok(container.querySelector('[data-personal-self-section="true"]'));
  assert.equal(container.querySelector('[data-personal-role-badge="true"]')?.textContent?.trim(), 'Staff');
  const emailEl = container.querySelector('#personal-collab-email') as HTMLInputElement;
  assert.ok(emailEl);
  assert.equal(emailEl.readOnly, true);
  assert.equal(emailEl.disabled, true);
  assert.equal(emailEl.value, 'staff99@club.uy');
  assert.equal(container.querySelector('#personal-manager-name'), null);
  assert.equal(container.querySelector('#personal-manager-phone'), null);
  assert.equal(container.querySelector('[data-legacy-owner-review="true"]'), null);

  // Validación: no permite vaciar nombre existente
  const firstNameInput = container.querySelector('#personal-collab-firstname') as HTMLInputElement;
  const saveBtn = Array.from(container.querySelectorAll('button')).find(
    (b) => b.textContent?.trim() === 'Guardar'
  ) as HTMLButtonElement;
  assert.ok(saveBtn, 'Debe renderizar botón Guardar');
  await act(async () => {
    setNativeInputValue(firstNameInput, '   ');
  });
  await act(async () => {
    saveBtn.click();
  });
  assert.equal(collabSaves.length, 0);
  assert.match(container.textContent || '', /Ingresá tu nombre/i);

  // Guardado válido actualiza únicamente collaborators/{uid}
  await act(async () => {
    setNativeInputValue(firstNameInput, 'Sofía');
    setNativeInputValue(container.querySelector('#personal-collab-phone') as HTMLInputElement, '094 555 666');
  });
  await act(async () => {
    saveBtn.click();
  });
  assert.equal(privateOwnerFetchCalls, 0);
  assert.equal(collabSaves.length, 1);
  assert.equal(collabSaves[0].uid, 'uid-staff-99');
  assert.equal(collabSaves[0].data.firstName, 'Sofía');
  assert.equal(collabSaves[0].data.lastName, 'Silva');
  assert.equal(collabSaves[0].data.phone, '+59894555666');
  assert.equal('email' in collabSaves[0].data, false);
});

test('4. Auditoría estructural: ProfileView accesible para todo rol, PhoneInput integrado, MembersModal acotado y Producción intacta', () => {
  const appSource = fs.readFileSync(path.join(ROOT_DIR, 'src', 'App.tsx'), 'utf8');
  const sidebarUserFooterSource = fs.readFileSync(
    path.join(ROOT_DIR, 'src', 'components', 'sidebar', 'SidebarUserFooter.tsx'),
    'utf8'
  );
  const membersSource = fs.readFileSync(path.join(ROOT_DIR, 'src', 'components', 'MembersModal.tsx'), 'utf8');
  const invitationsSource = fs.readFileSync(path.join(ROOT_DIR, 'src', 'lib', 'invitations.ts'), 'utf8');
  const stagingRules = fs.readFileSync(path.join(ROOT_DIR, 'firestore.staging.rules'), 'utf8');

  const profileInfoModalSource = fs.readFileSync(
    path.join(ROOT_DIR, 'src', 'modules', 'profile', 'components', 'ProfileInfoEditModal.tsx'),
    'utf8'
  );
  const profileDataHookSource = fs.readFileSync(
    path.join(ROOT_DIR, 'src', 'modules', 'profile', 'hooks', 'useComplexProfileData.ts'),
    'utf8'
  );
  // SidebarUserFooter tiene acceso directo a Mi información personal para Owner, Manager y Staff
  assert.match(sidebarUserFooterSource, /data-open-personal-info="true"/);
  assert.match(appSource, /onOpenPersonalInfo=\{\(\) => setShowPersonalInfoModal\(true\)\}/);
  // ProfileView (extraído a src/modules/profile) integra PhoneInput en edición del complejo y sanitiza suscripción por rol
  assert.match(profileInfoModalSource, /id="venue-info-phone"/);
  assert.match(profileDataHookSource, /sanitizeComplexDocForRole\(rawVenueData,/);

  // MembersModal no suscribe ni muestra datos si !isOwner
  assert.match(membersSource, /if \(!isOpen \|\| !complexId \|\| !isOwner\)/);
  assert.match(membersSource, /if \(!isOpen \|\| !isOwner\) return null;/);
  assert.match(membersSource, /if \(isEnvironmentAdmin\)/);

  // invitations.ts prioriza getDoc directo y omite tocar complejos/{id} en saasInvitations no-owner
  const directIdx = invitationsSource.indexOf("operation: 'claim_invite_lookup_direct'");
  const queryIdx = invitationsSource.indexOf("operation: 'claim_invite_lookup_by_token'");
  assert.ok(directIdx > 0 && queryIdx > directIdx, 'claimSaasInvitation debe intentar getDoc antes de query list');
  assert.match(invitationsSource, /isOwnerInvitation \? transaction\.get\(complexRef\) : Promise\.resolve\(null\)/);
  assert.match(invitationsSource, /if \(isOwnerInvitation && compSnap && compSnap\.exists\(\)\)/);

  // Staging rules endurecidas con allowlist en collaborators/{userId}
  assert.match(stagingRules, /function isCollaboratorSelfUpdate\(userId\)[\s\S]*affected\.hasOnly\(\[/);
  assert.match(stagingRules, /allow get: if isAuthorizedStagingTester\(\) && \(request\.auth\.uid == memberUid \|\| isStagingAdminRole\(\) \|\| isComplexOwnerRole\(complexId\)\)/);
  assert.match(stagingRules, /allow list: if isAuthorizedStagingTester\(\) && \(isStagingAdminRole\(\) \|\| isComplexOwnerRole\(complexId\)\)/);

  // UserDetailModal y useCreateMatchModal pasan countryCode y limpian isDerived tras persistir
  assert.match(appSource, /excludeClientId:\s*currentUser\.isDerived \? null : String\(currentUser\.id\)/);
  assert.match(appSource, /countryCode:\s*complexCountryCode \|\| undefined/);
  assert.match(appSource, /persistedRealDoc \? \{ isDerived: false \} : \{\}/);

  const matchHookSource = fs.readFileSync(
    path.join(ROOT_DIR, 'src', 'modules', 'agenda', 'hooks', 'useCreateMatchModal.ts'),
    'utf8'
  );
  assert.match(matchHookSource, /const resolvedModalCountryCode = resolveComplexPhoneCountryCode/);
});

test('5. NewUserModal preserva preferredFoot/notes al editar jugador y normaliza teléfono E.164 según país', async () => {
  const savedPayloads: Array<Record<string, any>> = [];

  await act(async () => {
    root?.render(
      React.createElement(NewUserModal, {
        isOpen: true,
        isEdit: true,
        complexId: 'comp-uy-2',
        countryCode: 'UY',
        initialData: {
          id: 'player-1',
          name: 'Diego López',
          phone: '+59899111222',
          email: 'diego@club.uy',
          address: 'Pocitos',
          gender: 'masculino',
          category: 'jugador',
          preferredFoot: 'Zurda',
          notes: 'Socio fundador',
          status: 'activo',
        },
        onClose: () => {},
        onSave: async (payload) => {
          savedPayloads.push(payload);
        },
      })
    );
  });

  const phoneInput = container.querySelector('#new-user-phone') as HTMLInputElement;
  const form = container.querySelector('#new-user-form') as HTMLFormElement;
  assert.ok(phoneInput);
  assert.ok(form);

  await act(async () => {
    setNativeInputValue(phoneInput, '099 888 777');
  });
  await act(async () => {
    form.dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
  });

  assert.equal(savedPayloads.length, 1);
  assert.equal(savedPayloads[0].phone, '+59899888777');
  assert.equal(savedPayloads[0].preferredFoot, 'Zurda');
  assert.equal(savedPayloads[0].notes, 'Socio fundador');
});

test('6. buildSelfServiceComplexPayloads prioriza ownerName declarado sobre placeholder previo en Staging', () => {
  const built = buildSelfServiceComplexPayloads({
    complexId: 'comp-self-staging-1',
    user: {
      uid: 'uid-sandbox-tester',
      email: 'tester@club.uy',
      displayName: null,
      photoURL: null,
    },
    input: {
      name: 'Complejo Punta Carretas',
      country: 'Uruguay',
      countryCode: 'UY',
      province: 'Montevideo',
      locality: 'Montevideo',
      address: 'Ellauri 450',
      locationSource: 'manual',
      timeZone: 'America/Montevideo',
      ownerName: 'Camila Rodríguez',
      ownerEmail: 'tester@club.uy',
      ownerPhone: '099 444 555',
      ownerPhoneCountryCode: 'UY',
    },
    existingCollaborator: {
      uid: 'uid-sandbox-tester',
      email: 'tester@club.uy',
      name: 'tester',
      activeComplexId: 'staging-sandbox-uid-sandbox-tester',
      complexIds: ['staging-sandbox-uid-sandbox-tester'],
      memberships: [
        {
          complexId: 'staging-sandbox-uid-sandbox-tester',
          complexName: 'Complejo Test · tester',
          role: 'owner',
        },
      ],
    },
  });

  assert.equal(built.collaboratorBase.name, 'Camila Rodríguez');
  assert.equal(built.collaboratorBase.phone, '+59899444555');
  assert.equal('ownerPhone' in built.complexPayload, false);
});
