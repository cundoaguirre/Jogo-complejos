import test, { after, before, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import React, { act } from 'react';
import type { Root } from 'react-dom/client';
import { JSDOM } from 'jsdom';
import type { User as FirebaseUser } from 'firebase/auth';

import {
  savePersonalProfileAtomic,
  validatePersonalProfileInput,
  type PersonalProfileFirestoreAdapter,
  type PersonalProfileTxLike,
} from '../src/lib/personalProfile';
import {
  buildMemberInviteTokenDocPayload,
  buildPrivateOwnerDocPayload,
  mergeOwnerPrivateWithLegacyComplex,
} from '../src/lib/complexPrivateData';
import {
  createSelfServiceComplexOnboarding,
  type SelfServiceOnboardingTxLike,
} from '../src/lib/complexOnboarding';
import {
  resolveLegacyComplexPhoneAtomic,
  type LegacyPhoneResolutionFirestoreAdapter,
  type LegacyPhoneResolutionTxLike,
} from '../src/lib/legacyPhoneResolution';
import { saveVenueProfileWithAdapter, type CatalogMutationAdapter } from '../src/lib/catalogs';
import { sanitizeComplexDocForRole } from '../src/lib/complexPrivacy';

const ROOT_DIR = path.resolve(import.meta.dirname, '..');

let dom: JSDOM;
let container: HTMLDivElement;
let root: Root | null = null;
let createRootFn: typeof import('react-dom/client').createRoot;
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
    uid: 'uid-user-1',
    email: 'usuario@club.uy',
    displayName: 'Usuario Prueba',
    emailVerified: true,
    photoURL: null,
    providerData: [{ providerId: 'password' } as any],
    getIdToken: async () => 'token-phase1',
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
  PersonalInfoModal = (await import('../src/components/PersonalInfoModal')).PersonalInfoModal;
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

test('1 & 4. Owner en PersonalInfoModal edita exclusivamente su perfil personal, sin secciones Dueño/Encargado ni edición de email/rol', async () => {
  const savedPayloads: any[] = [];
  let ownerPrivateReads = 0;

  await act(async () => {
    root!.render(
      React.createElement(PersonalInfoModal, {
        isOpen: true,
        onClose: () => {},
        complexId: 'comp-own-1',
        firebaseOverride: {
          user: makeMockUser({ uid: 'uid-owner-1', email: 'owner@club.uy' }),
          collaboratorData: {
            uid: 'uid-owner-1',
            email: 'owner@club.uy',
            firstName: 'Martín',
            lastName: 'Silva',
            name: 'Martín Silva',
            phone: '+59899111222',
            photoURL: null,
            activeComplexId: 'comp-own-1',
            complexIds: ['comp-own-1'],
            memberships: [{ complexId: 'comp-own-1', complexName: 'Club Central', role: 'owner' }],
          },
          activeComplex: {
            id: 'comp-own-1',
            name: 'Club Central',
            ownerUid: 'uid-owner-1',
            countryCode: 'UY',
            phone: '+59829001122',
          } as any,
          isOwner: true,
          isStaff: false,
        },
        fetchPrivateOwnerFnOverride: async () => {
          ownerPrivateReads += 1;
          return {
            complexId: 'comp-own-1',
            ownerUid: 'uid-owner-1',
            ownerEmail: 'owner@club.uy',
            ownerName: 'Martín Viejo',
            managerName: 'Encargado Secreto',
            managerPhone: '+59898777666',
          };
        },
        savePersonalProfileFnOverride: async (input) => {
          savedPayloads.push(input);
          return {
            uid: input.uid,
            firstName: input.firstName,
            lastName: input.lastName,
            name: `${input.firstName} ${input.lastName}`.trim(),
            phone: input.phone,
            collaboratorUpdated: true,
            memberDisplayNameSynced: true,
          };
        },
      })
    );
  });

  assert.equal(ownerPrivateReads, 1);
  assert.equal(container.querySelector('[data-personal-owner-section="true"]'), null);
  assert.equal(container.querySelector('[data-personal-manager-section="true"]'), null);
  assert.equal(container.querySelector('#personal-owner-name'), null);
  assert.equal(container.querySelector('#personal-owner-phone'), null);
  assert.equal(container.querySelector('#personal-manager-name'), null);
  assert.equal(container.querySelector('#personal-manager-phone'), null);
  assert.equal(container.querySelector('[data-personal-role-badge="true"]')?.textContent?.trim(), 'Propietario');

  const emailEl = container.querySelector('#personal-collab-email') as HTMLInputElement;
  assert.equal(emailEl.readOnly, true);
  assert.equal(emailEl.disabled, true);
  assert.equal(emailEl.value, 'owner@club.uy');

  await act(async () => {
    setNativeInputValue(container.querySelector('#personal-collab-firstname') as HTMLInputElement, 'Martín');
    setNativeInputValue(container.querySelector('#personal-collab-lastname') as HTMLInputElement, 'Silva Nuevo');
    setNativeInputValue(container.querySelector('#personal-collab-phone') as HTMLInputElement, '099 222 333');
  });

  const saveBtn = Array.from(container.querySelectorAll('button')).find((b) =>
    (b.textContent || '').trim() === 'Guardar'
  ) as HTMLButtonElement;
  await act(async () => {
    saveBtn.click();
  });

  assert.equal(savedPayloads.length, 1);
  assert.deepEqual(savedPayloads[0], {
    uid: 'uid-owner-1',
    complexId: 'comp-own-1',
    firstName: 'Martín',
    lastName: 'Silva Nuevo',
    phone: '+59899222333',
  });
});

test('2 & 3. Manager y Staff en PersonalInfoModal ven solo su identidad personal, con 0 lecturas de private/owner y sin acceso a terceros', async () => {
  for (const roleCase of [
    {
      role: 'manager' as const,
      expectedBadge: 'Encargado',
      uid: 'uid-mgr-p1',
      email: 'mgr@club.uy',
      isOwner: false,
      isStaff: false,
    },
    {
      role: 'staff' as const,
      expectedBadge: 'Staff',
      uid: 'uid-staff-p1',
      email: 'staff@club.uy',
      isOwner: false,
      isStaff: true,
    },
  ]) {
    let privateFetchCalls = 0;
    const saved: any[] = [];

    await act(async () => {
      root!.render(
        React.createElement(PersonalInfoModal, {
          isOpen: true,
          onClose: () => {},
          complexId: 'comp-priv-1',
          firebaseOverride: {
            user: makeMockUser({ uid: roleCase.uid, email: roleCase.email }),
            collaboratorData: {
              uid: roleCase.uid,
              email: roleCase.email,
              firstName: 'Nombre',
              lastName: roleCase.role,
              name: `Nombre ${roleCase.role}`,
              phone: '+59894111222',
              photoURL: null,
              activeComplexId: 'comp-priv-1',
              complexIds: ['comp-priv-1'],
              memberships: [{ complexId: 'comp-priv-1', complexName: 'Club', role: roleCase.role }],
            },
            activeComplex: {
              id: 'comp-priv-1',
              ownerUid: 'uid-owner-real',
              countryCode: 'UY',
              ownerPhone: '+59899999000',
              managerPhone: '+59898888000',
            } as any,
            isOwner: roleCase.isOwner,
            isStaff: roleCase.isStaff,
          },
          fetchPrivateOwnerFnOverride: async () => {
            privateFetchCalls += 1;
            return { ownerPhone: '+59899999000', ownerEmail: 'dueno@club.uy' };
          },
          savePersonalProfileFnOverride: async (input) => {
            saved.push(input);
            return {
              uid: input.uid,
              firstName: input.firstName,
              lastName: input.lastName,
              name: `${input.firstName} ${input.lastName}`.trim(),
              phone: input.phone,
              collaboratorUpdated: true,
              memberDisplayNameSynced: true,
            };
          },
        })
      );
    });

    assert.equal(privateFetchCalls, 0, `${roleCase.role} no debe leer private/owner`);
    assert.equal(container.querySelector('[data-personal-role-badge="true"]')?.textContent?.trim(), roleCase.expectedBadge);
    assert.equal(container.querySelector('[data-legacy-owner-review="true"]'), null);
    assert.doesNotMatch(container.textContent || '', /\+59899999000/);
    assert.doesNotMatch(container.textContent || '', /\+59898888000/);
    assert.doesNotMatch(container.textContent || '', /dueno@club\.uy/);
  }
});

test('5. validatePersonalProfileInput rechaza nombre vacío y teléfono personal vacío o inválido', () => {
  const emptyErr = validatePersonalProfileInput({
    firstName: '   ',
    lastName: 'Pérez',
    phone: '',
    phoneCountryCode: 'UY',
  });
  assert.equal(emptyErr.isValid, false);
  assert.ok(emptyErr.errors.firstName);
  assert.ok(emptyErr.errors.phone);

  const badPhoneErr = validatePersonalProfileInput({
    firstName: 'Ana',
    lastName: 'Pérez',
    phone: '123',
    phoneCountryCode: 'UY',
  });
  assert.equal(badPhoneErr.isValid, false);
  assert.ok(badPhoneErr.errors.phone);

  const ok = validatePersonalProfileInput({
    firstName: ' Ana ',
    lastName: ' Pérez ',
    phone: '099 123 456',
    phoneCountryCode: 'UY',
  });
  assert.equal(ok.isValid, true);
  assert.equal(ok.cleanFirstName, 'Ana');
  assert.equal(ok.cleanLastName, 'Pérez');
  assert.equal(ok.fullName, 'Ana Pérez');
  assert.equal(ok.normalizedPhone, '+59899123456');
});

test('6. savePersonalProfileAtomic sincroniza collaborators/{uid} y members/{uid}.displayName atómicamente sin alterar roles, memberships ni email', async () => {
  const docs = new Map<string, Record<string, any>>([
    [
      'collaborators/uid-emp-1',
      {
        uid: 'uid-emp-1',
        email: 'emp@club.uy',
        firstName: 'Lucía',
        lastName: 'Gómez',
        name: 'Lucía Gómez',
        phone: '+59894111222',
        activeComplexId: 'comp-1',
        complexIds: ['comp-1'],
        memberships: [{ complexId: 'comp-1', complexName: 'Club 1', role: 'staff' }],
      },
    ],
    [
      'complejos/comp-1/members/uid-emp-1',
      {
        uid: 'uid-emp-1',
        email: 'emp@club.uy',
        displayName: 'Lucía Gómez',
        role: 'staff',
      },
    ],
  ]);

  let simulateFailure = false;
  const writes: Array<{ path: string; data: Record<string, any> }> = [];

  const adapter: PersonalProfileFirestoreAdapter = {
    docRef: (...segments: string[]) => ({ path: segments.join('/') }),
    serverTimestamp: () => '__SERVER_TS__',
    runTransaction: async <T>(fn: (tx: PersonalProfileTxLike) => Promise<T>): Promise<T> => {
      const staged: Array<{ kind: 'set' | 'update'; path: string; data: Record<string, any> }> = [];
      const tx: PersonalProfileTxLike = {
        get: async (ref) => {
          const data = docs.get(ref.path);
          return { exists: () => Boolean(data), data: () => (data ? structuredClone(data) : undefined) };
        },
        set: (ref, data) => {
          staged.push({ kind: 'set', path: ref.path, data: structuredClone(data) });
        },
        update: (ref, data) => {
          staged.push({ kind: 'update', path: ref.path, data: structuredClone(data) });
        },
      };
      const out = await fn(tx);
      if (simulateFailure) {
        throw new Error('Simulated transaction abort');
      }
      for (const w of staged) {
        docs.set(w.path, { ...(docs.get(w.path) || {}), ...w.data });
        writes.push({ path: w.path, data: w.data });
      }
      return out;
    },
  };

  // A) Cambia nombre y teléfono -> sincroniza collaborator + member.displayName preservando email/memberships/role
  const res1 = await savePersonalProfileAtomic(
    {
      uid: 'uid-emp-1',
      complexId: 'comp-1',
      firstName: 'Lucía Editada',
      lastName: 'Gómez',
      phone: '+59894999888',
    },
    { firestore: adapter }
  );

  assert.equal(res1.collaboratorUpdated, true);
  assert.equal(res1.memberDisplayNameSynced, true);
  assert.equal(writes.length, 2);
  assert.equal(docs.get('collaborators/uid-emp-1')?.phone, '+59894999888');
  assert.equal(docs.get('collaborators/uid-emp-1')?.email, 'emp@club.uy');
  assert.equal(docs.get('collaborators/uid-emp-1')?.memberships?.[0]?.role, 'staff');
  assert.equal(docs.get('complejos/comp-1/members/uid-emp-1')?.displayName, 'Lucía Editada Gómez');
  assert.equal(docs.get('complejos/comp-1/members/uid-emp-1')?.role, 'staff');

  // B) Cambia solo teléfono manteniendo displayName -> omite escritura redundante en members/{uid}
  writes.length = 0;
  const res2 = await savePersonalProfileAtomic(
    {
      uid: 'uid-emp-1',
      complexId: 'comp-1',
      firstName: 'Lucía Editada',
      lastName: 'Gómez',
      phone: '+59894555444',
    },
    { firestore: adapter }
  );
  assert.equal(res2.memberDisplayNameSynced, false);
  assert.equal(writes.length, 1);
  assert.equal(writes[0].path, 'collaborators/uid-emp-1');

  // C) Falla de transacción -> cero mutaciones parciales
  simulateFailure = true;
  await assert.rejects(
    () =>
      savePersonalProfileAtomic(
        {
          uid: 'uid-emp-1',
          complexId: 'comp-1',
          firstName: 'No Persistido',
          lastName: 'Fallo',
          phone: '+59894000000',
        },
        { firestore: adapter }
      ),
    /Simulated transaction abort/
  );
  assert.equal(docs.get('collaborators/uid-emp-1')?.firstName, 'Lucía Editada');
  assert.equal(docs.get('complejos/comp-1/members/uid-emp-1')?.displayName, 'Lucía Editada Gómez');
});

test('7. ProfileView / catalogMutations preserva edición comercial y aísla campos privados en Staging', async () => {
  const complejoWrites: Array<Record<string, any>> = [];
  const privateOwnerWrites: Array<Record<string, any>> = [];

  const adapter: CatalogMutationAdapter = {
    environment: 'staging',
    queryAdapter: {
      fetchComplejoDoc: async () => ({ id: 'comp-com', name: 'Club Comercial', ownerUid: 'uid-owner' }),
      queryProductsByComplex: async () => [],
      fetchProductById: async () => null,
      queryCategoriesByType: async () => [],
      fetchCategoryById: async () => null,
    },
    getCurrentAuthUid: () => 'uid-owner',
    serverTimestamp: () => '__TS__',
    deleteField: () => ({ __fieldOp: 'delete' }),
    setComplejoMerge: async (_cid, payload) => {
      complejoWrites.push(payload);
    },
    updateComplejoFields: async () => {},
    setComplexPrivateOwnerMerge: async (_cid, payload) => {
      privateOwnerWrites.push(payload);
    },
    fetchProductDoc: async () => null,
    setProductDocMerge: async () => {},
    setProductDoc: async () => {},
    updateProductFields: async () => {},
    deleteProductDoc: async () => {},
    fetchCategoryDoc: async () => null,
    setCategoryDocMerge: async () => {},
    updateCategoryFields: async () => {},
    deleteCategoryDoc: async () => {},
    setComplexCounterMerge: async () => {},
    commitDefaultExpenseCategoriesBatch: async () => {},
  };

  await saveVenueProfileWithAdapter(
    'comp-com',
    {
      name: 'Club Comercial Actualizado',
      address: 'Av. Rivera 2200',
      phone: '+59827001122',
      ownerEmail: 'leak@club.uy',
      managerPhone: '+59898111222',
    },
    adapter,
    { scope: 'info', isOwner: true, confirmCommercialPhone: true }
  );

  assert.equal(complejoWrites.length, 1);
  assert.equal(complejoWrites[0].phone, '+59827001122');
  assert.equal('ownerEmail' in complejoWrites[0], false);
  assert.equal('managerPhone' in complejoWrites[0], false);
  assert.equal('legacyPhoneReviewStatus' in complejoWrites[0], false);
  assert.equal(privateOwnerWrites.length, 1);
  assert.equal(privateOwnerWrites[0].legacyPhoneReviewStatus, 'confirmed_commercial');

  // sanitizeComplexDocForRole oculta campos privados heredados si un doc aún no se migró
  const sanitizedForStaff = sanitizeComplexDocForRole(
    {
      id: 'comp-com',
      name: 'Club Comercial Actualizado',
      phone: '+59827001122',
      ownerEmail: 'priv@club.uy',
      ownerPhone: '+59899000111',
      managerPhone: '+59898000222',
      memberInviteToken: 'tok-secret',
    },
    'staff'
  )!;
  assert.equal('ownerEmail' in sanitizedForStaff, false);
  assert.equal('ownerPhone' in sanitizedForStaff, false);
  assert.equal('managerPhone' in sanitizedForStaff, false);
  assert.equal('memberInviteToken' in sanitizedForStaff, false);
  assert.equal(sanitizedForStaff.phone, '+59827001122');
});

test('8 & 9. Token de invitación de miembros y onboarding self-service Staging nunca exponen PII del propietario en docs compartidos', async () => {
  const tokenDoc = buildMemberInviteTokenDocPayload({
    complexId: 'comp-tok-1',
    token: 'tok-123',
    enabled: true,
    complexName: 'Padel Club',
    countryCode: 'UY',
  });
  assert.deepEqual(Object.keys(tokenDoc).sort(), ['complexId', 'complexName', 'countryCode', 'enabled', 'token']);
  assert.equal('ownerEmail' in (tokenDoc as any), false);
  assert.equal('ownerPhone' in (tokenDoc as any), false);

  const privateOwnerDoc = buildPrivateOwnerDocPayload({
    complexId: 'comp-tok-1',
    ownerUid: 'uid-owner-1',
    ownerEmail: 'Owner@Club.UY',
    ownerName: 'Juan Owner',
    memberInviteEnabled: true,
    memberInviteToken: 'tok-123',
  });
  assert.equal(privateOwnerDoc.ownerEmail, 'owner@club.uy');
  assert.equal(privateOwnerDoc.ownerName, 'Juan Owner');

  // Self-service en Staging escribe ownerEmail/ownerName en private/owner y NO en complejos/{id}
  const store = new Map<string, Record<string, any>>();
  const res = await createSelfServiceComplexOnboarding(
    makeMockUser({ uid: 'uid-ss-1', email: 'ss@club.uy' }),
    {
      name: 'Complejo Nuevo',
      country: 'Uruguay',
      countryCode: 'UY',
      province: 'Montevideo',
      locality: 'Montevideo',
      address: 'Bulevar Artigas 1000',
      coordinates: null,
      locationSource: 'manual',
      timeZone: 'America/Montevideo',
      phone: '2900 1122',
      phoneCountryCode: 'UY',
      ownerName: 'Diego Pérez',
      ownerEmail: 'ss@club.uy',
      ownerPhone: '099 555 666',
      ownerPhoneCountryCode: 'UY',
    },
    'staging',
    'google',
    {
      operationId: 'op-p1-ss',
      resolveServerNowMs: async () => Date.UTC(2026, 11, 17, 12, 0, 0),
      firestore: {
        createComplexDocRef: () => ({ id: 'comp-ss-p1', path: 'complejos/comp-ss-p1' }),
        docRef: (...segments: string[]) => ({ path: segments.join('/') }),
        serverTimestamp: () => '__TS__',
        timestampFromDate: (d: Date) => ({ toMillis: () => d.getTime() }),
        runTransaction: async <T>(fn: (tx: SelfServiceOnboardingTxLike) => Promise<T>): Promise<T> => {
          const writes: Array<{ kind: 'set' | 'update'; path: string; data: Record<string, any> }> = [];
          const out = await fn({
            get: async (ref) => {
              const d = store.get(ref.path);
              return { exists: () => Boolean(d), data: () => d };
            },
            set: (ref, data) => writes.push({ kind: 'set', path: ref.path, data }),
            update: (ref, data) => writes.push({ kind: 'update', path: ref.path, data }),
          });
          for (const w of writes) {
            store.set(w.path, { ...(store.get(w.path) || {}), ...w.data });
          }
          return out;
        },
      },
    }
  );

  const complexDoc = store.get(`complejos/${res.complexId}`)!;
  const privateDoc = store.get(`complejos/${res.complexId}/private/owner`)!;
  const colabDoc = store.get('collaborators/uid-ss-1')!;
  assert.equal('ownerEmail' in complexDoc, false);
  assert.equal('ownerName' in complexDoc, false);
  assert.equal('ownerPhone' in complexDoc, false);
  assert.equal(privateDoc.ownerEmail, 'ss@club.uy');
  assert.equal(privateDoc.ownerName, 'Diego Pérez');
  assert.equal(colabDoc.firstName, 'Diego');
  assert.equal(colabDoc.lastName, 'Pérez');
  assert.equal(colabDoc.phone, '+59899555666');
});

test('10. Revisión histórica Owner funciona con private/owner y fallback legado sin migrar', async () => {
  const merged = mergeOwnerPrivateWithLegacyComplex(
    { legacyPhoneReviewStatus: 'confirmed_commercial' },
    { id: 'c-leg', ownerPhone: '+59899888777', ownerEmail: 'legacy@club.uy' }
  );
  assert.equal(merged.legacyPhoneReviewStatus, 'confirmed_commercial');
  assert.equal(merged.ownerPhone, '+59899888777');
  assert.equal(merged.ownerEmail, 'legacy@club.uy');

  const docs = new Map<string, Record<string, any>>([
    ['complejos/c-leg', { id: 'c-leg', ownerUid: 'u-own', countryCode: 'UY', phone: '+59829001122', ownerPhone: '+59899888777' }],
    ['complejos/c-leg/members/u-own', { uid: 'u-own', role: 'owner' }],
    ['collaborators/u-own', { uid: 'u-own', phone: '+59899888777' }],
  ]);

  const txFs: LegacyPhoneResolutionFirestoreAdapter = {
    docRef: (...segments: string[]) => ({ path: segments.join('/') }),
    serverTimestamp: () => '__TS__',
    deleteField: () => ({ __fieldOp: 'delete' }),
    runTransaction: async <T>(fn: (tx: LegacyPhoneResolutionTxLike) => Promise<T>): Promise<T> => {
      const staged: Array<{ kind: 'set' | 'update'; path: string; data: Record<string, any> }> = [];
      const res = await fn({
        get: async (ref) => {
          const d = docs.get(ref.path);
          return { exists: () => Boolean(d), data: () => (d ? structuredClone(d) : undefined) };
        },
        set: (ref, data) => staged.push({ kind: 'set', path: ref.path, data }),
        update: (ref, data) => staged.push({ kind: 'update', path: ref.path, data }),
      });
      for (const w of staged) {
        const next = { ...(docs.get(w.path) || {}) };
        for (const [k, v] of Object.entries(w.data)) {
          if (v && typeof v === 'object' && (v as any).__fieldOp === 'delete') {
            delete next[k];
          } else {
            next[k] = v;
          }
        }
        docs.set(w.path, next);
      }
      return res;
    },
  };

  const resolved = await resolveLegacyComplexPhoneAtomic(
    {
      complexId: 'c-leg',
      user: { uid: 'u-own', email: 'own@club.uy' },
      expectedState: {
        complexPhone: '+59829001122',
        ownerPhone: '+59899888777',
        collaboratorPhone: '+59899888777',
        reviewStatus: null,
      },
      commercialDecision: 'confirm_commercial',
      ownerPhoneDecision: 'clear_after_personal_check',
      ownerPersonalResolution: { mode: 'keep_existing' },
    },
    { firestore: txFs, skipCachePatch: true, environment: 'staging' }
  );

  assert.equal(resolved.reviewStatus, 'confirmed_commercial');
  assert.equal(resolved.ownerPhoneCleared, true);
  assert.equal('ownerPhone' in docs.get('complejos/c-leg')!, false);
  assert.equal('legacyPhoneReviewStatus' in docs.get('complejos/c-leg')!, false);
  assert.equal(docs.get('complejos/c-leg/private/owner')?.legacyPhoneReviewStatus, 'confirmed_commercial');
});

test('11 & 12. Auditoría estática de firestore.staging.rules y confirmación de aislamiento total de firestore.rules (Producción)', () => {
  const stagingRules = fs.readFileSync(path.join(ROOT_DIR, 'firestore.staging.rules'), 'utf8');
  const prodRules = fs.readFileSync(path.join(ROOT_DIR, 'firestore.rules'), 'utf8');

  // Reglas nuevas y cierres en Staging
  assert.equal(stagingRules.includes('match /private/{docId}'), true);
  assert.equal(stagingRules.includes('match /member_invite_tokens/{inviteToken}'), true);
  assert.equal(stagingRules.includes('isValidLegacyPhoneReviewWrite'), true);
  assert.equal(stagingRules.includes('isMemberInviteTokenAuthorized'), true);
  assert.equal(stagingRules.includes("affectedKeys().hasOnly(['displayName', 'updatedAt'])"), true);
  assert.equal(stagingRules.includes("request.resource.data.phone.size() >= 7"), true);
  assert.equal(stagingRules.includes("request.resource.data.firstName.size() >= 1"), true);
  assert.equal(
    stagingRules.includes("resource.data.memberInviteEnabled == true"),
    false,
    'No debe quedar la lectura abierta en complejos/{cid} por memberInviteEnabled == true'
  );

  // Producción completamente intacta (sin reglas ni colecciones de Staging)
  assert.equal(prodRules.includes('match /private/{docId}'), false);
  assert.equal(prodRules.includes('member_invite_tokens'), false);
  assert.equal(prodRules.includes('staging_testers'), false);
});
