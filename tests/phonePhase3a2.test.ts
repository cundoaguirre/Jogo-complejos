import test, { after, before, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import React, { act } from 'react';
import type { Root } from 'react-dom/client';
import { JSDOM } from 'jsdom';
import type { User as FirebaseUser } from 'firebase/auth';

import {
  LegacyPhoneResolutionError,
  getLegacyPhoneReviewState,
  resolveLegacyComplexPhoneAtomic,
  type LegacyPhoneResolutionFirestoreAdapter,
  type LegacyPhoneResolutionTxLike,
} from '../src/lib/legacyPhoneResolution';
import {
  getCachedComplejoDocSnapshot,
  patchComplejoDocInCache,
  resetCatalogsQueryStateForTests,
  saveVenueProfileWithAdapter,
  syncComplejoDocSnapshot,
  type CatalogMutationAdapter,
} from '../src/lib/catalogs';
import { resetSharedDataStoresForTests } from '../src/shared/data';

const ROOT_DIR = path.resolve(import.meta.dirname, '..');

let dom: JSDOM;
let container: HTMLDivElement;
let root: Root | null = null;
let createRootFn: typeof import('react-dom/client').createRoot;
let PersonalInfoModal: typeof import('../src/components/PersonalInfoModal').PersonalInfoModal;

function clone<T>(val: T): T {
  if (val === undefined || val === null) return val;
  return JSON.parse(JSON.stringify(val));
}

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
    uid: 'uid-owner-3a2',
    email: 'owner@club.uy',
    displayName: 'Diego Rodríguez',
    emailVerified: true,
    photoURL: null,
    providerData: [{ providerId: 'password' } as any],
    getIdToken: async () => 'token-3a2',
    getIdTokenResult: async () => ({ issuedAtTime: new Date().toISOString() } as any),
    ...overrides,
  } as unknown as FirebaseUser;
}

function createTxStore(initialDocs: Record<string, Record<string, any>>) {
  const store = new Map<string, Record<string, any>>();
  for (const [docPath, docData] of Object.entries(initialDocs)) {
    store.set(docPath, clone(docData));
  }

  const txWrites: Array<{ kind: 'set' | 'update'; path: string; keys: string[]; deletedKeys: string[] }> = [];
  let failOnCommit = false;

  const applyPatch = (base: Record<string, any> | undefined, patch: Record<string, any>) => {
    const next = base ? clone(base) : {};
    const deletedKeys: string[] = [];
    for (const [k, v] of Object.entries(patch)) {
      if (v && typeof v === 'object' && v.__fieldOp === 'delete') {
        delete next[k];
        deletedKeys.push(k);
      } else if (v && typeof v === 'object' && v.__fieldOp === 'serverTimestamp') {
        next[k] = '__SERVER_TS__';
      } else {
        next[k] = clone(v);
      }
    }
    return { next, deletedKeys };
  };

  const firestore: LegacyPhoneResolutionFirestoreAdapter = {
    docRef: (...segments: string[]) => ({ path: segments.join('/') }),
    serverTimestamp: () => ({ __fieldOp: 'serverTimestamp' }),
    deleteField: () => ({ __fieldOp: 'delete' }),
    runTransaction: async <T>(fn: (tx: LegacyPhoneResolutionTxLike) => Promise<T>): Promise<T> => {
      const staged: Array<{ kind: 'set' | 'update'; path: string; data: Record<string, any> }> = [];
      const tx: LegacyPhoneResolutionTxLike = {
        get: async (ref) => {
          const data = store.get(ref.path);
          return {
            exists: () => Boolean(data),
            data: () => (data ? clone(data) : undefined),
          };
        },
        set: (ref, data) => {
          staged.push({ kind: 'set', path: ref.path, data: { ...data } });
        },
        update: (ref, data) => {
          staged.push({ kind: 'update', path: ref.path, data: { ...data } });
        },
      };

      const result = await fn(tx);
      if (failOnCommit) {
        throw new Error('Simulated Firestore transaction commit failure');
      }
      for (const write of staged) {
        const prev = write.kind === 'update' ? store.get(write.path) : store.get(write.path);
        const applied = applyPatch(prev, write.data);
        store.set(write.path, applied.next);
        txWrites.push({
          kind: write.kind,
          path: write.path,
          keys: Object.keys(write.data),
          deletedKeys: applied.deletedKeys,
        });
      }
      return result;
    },
  };

  return {
    store,
    txWrites,
    setFailOnCommit: (val: boolean) => {
      failOnCommit = val;
    },
    firestore,
  };
}

function createMockCatalogMutationAdapter(initialComplexDoc: Record<string, any>, authUid = 'uid-owner-3a2'): {
  complejoWrites: Array<{ op: 'setMerge' | 'update'; payload: Record<string, any>; deletedKeys: string[] }>;
  privateOwnerWrites: Array<{ payload: Record<string, any>; deletedKeys: string[] }>;
  liveDoc: () => Record<string, any>;
  livePrivateOwnerDoc: () => Record<string, any>;
  adapter: CatalogMutationAdapter;
} {
  let currentDoc = clone(initialComplexDoc);
  let currentPrivateOwnerDoc: Record<string, any> = {};
  const complejoWrites: Array<{ op: 'setMerge' | 'update'; payload: Record<string, any>; deletedKeys: string[] }> = [];
  const privateOwnerWrites: Array<{ payload: Record<string, any>; deletedKeys: string[] }> = [];

  const applyPatchTo = (base: Record<string, any>, patch: Record<string, any>, merge: boolean) => {
    const next = merge ? clone(base) : {};
    const deletedKeys: string[] = [];
    for (const [k, v] of Object.entries(patch)) {
      if (v && typeof v === 'object' && v.__fieldOp === 'delete') {
        delete next[k];
        deletedKeys.push(k);
      } else if (v && typeof v === 'object' && v.__fieldOp === 'serverTimestamp') {
        next[k] = '__SERVER_TS__';
      } else {
        next[k] = clone(v);
      }
    }
    return { next, deletedKeys };
  };

  const adapter: CatalogMutationAdapter = {
    environment: 'staging',
    queryAdapter: {
      fetchComplejoDoc: async (cid: string) => ({
        id: String(currentDoc.id || cid),
        ...clone(currentDoc),
      }),
      queryProductsByComplex: async () => [],
      fetchProductById: async () => null,
      queryCategoriesByType: async () => [],
      fetchCategoryById: async () => null,
    },
    getCurrentAuthUid: () => authUid,
    serverTimestamp: () => ({ __fieldOp: 'serverTimestamp' }),
    deleteField: () => ({ __fieldOp: 'delete' }),
    setComplejoMerge: async (_cid, payload) => {
      const applied = applyPatchTo(currentDoc, payload, true);
      currentDoc = applied.next;
      complejoWrites.push({ op: 'setMerge', payload: { ...payload }, deletedKeys: applied.deletedKeys });
    },
    updateComplejoFields: async (_cid, patch) => {
      const applied = applyPatchTo(currentDoc, patch, true);
      currentDoc = applied.next;
      complejoWrites.push({ op: 'update', payload: { ...patch }, deletedKeys: applied.deletedKeys });
    },
    setComplexPrivateOwnerMerge: async (_cid, payload) => {
      const applied = applyPatchTo(currentPrivateOwnerDoc, payload, true);
      currentPrivateOwnerDoc = applied.next;
      privateOwnerWrites.push({ payload: { ...payload }, deletedKeys: applied.deletedKeys });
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

  return {
    complejoWrites,
    privateOwnerWrites,
    liveDoc: () => clone(currentDoc),
    livePrivateOwnerDoc: () => clone(currentPrivateOwnerDoc),
    adapter,
  };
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
  PersonalInfoModal = (await import('../src/components/PersonalInfoModal'))
    .PersonalInfoModal;
});

beforeEach(() => {
  resetCatalogsQueryStateForTests();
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

test('15.1 (3A.2). Clasificación completa de complejos.phone: confirmed_commercial, moved_to_personal_cleared, shared_explicit, cancelar, sin teléfono, ya revisado e idempotencia', async () => {
  // A) Confirmar como teléfono comercial del complejo
  {
    const txEnv = createTxStore({
      'complejos/c_a': {
        id: 'c_a',
        ownerUid: 'uid-owner-a',
        countryCode: 'UY',
        phone: '+59829001122',
      },
      'complejos/c_a/members/uid-owner-a': { uid: 'uid-owner-a', role: 'owner' },
      'collaborators/uid-owner-a': { uid: 'uid-owner-a', email: 'a@uy.com', phone: '' },
    });

    const res = await resolveLegacyComplexPhoneAtomic(
      {
        complexId: 'c_a',
        user: { uid: 'uid-owner-a', email: 'a@uy.com' },
        expectedState: {
          complexPhone: '+59829001122',
          ownerPhone: '',
          collaboratorPhone: '',
          reviewStatus: null,
        },
        commercialDecision: 'confirm_commercial',
      },
      { firestore: txEnv.firestore, skipCachePatch: true }
    );

    assert.equal(res.success, true);
    assert.equal(res.alreadyApplied, false);
    assert.equal(res.reviewStatus, 'confirmed_commercial');
    assert.equal(txEnv.store.get('complejos/c_a')?.phone, '+59829001122');
    assert.equal('legacyPhoneReviewStatus' in (txEnv.store.get('complejos/c_a') || {}), false, 'En Staging reviewStatus va a private/owner');
    assert.equal(txEnv.store.get('complejos/c_a/private/owner')?.legacyPhoneReviewStatus, 'confirmed_commercial');
    assert.equal(txEnv.store.get('complejos/c_a/private/owner')?.legacyPhoneReviewedByUid, 'uid-owner-a');
    assert.equal(txEnv.store.get('collaborators/uid-owner-a')?.phone, '');
    assert.equal(txEnv.txWrites.filter((w) => w.path.startsWith('collaborators/')).length, 0);

    // Idempotencia al reintentar
    const resRetry = await resolveLegacyComplexPhoneAtomic(
      {
        complexId: 'c_a',
        user: { uid: 'uid-owner-a', email: 'a@uy.com' },
        expectedState: {
          complexPhone: '+59829001122',
          ownerPhone: '',
          collaboratorPhone: '',
          reviewStatus: null,
        },
        commercialDecision: 'confirm_commercial',
      },
      { firestore: txEnv.firestore, skipCachePatch: true }
    );
    assert.equal(resRetry.alreadyApplied, true);
    assert.equal(txEnv.txWrites.length, 1, 'Reintento idempotente no debe generar escrituras');
  }

  // B) Indicar que es teléfono personal y quitarlo de complejos.phone con deleteField() real
  {
    const txEnv = createTxStore({
      'complejos/c_b': {
        id: 'c_b',
        ownerUid: 'uid-owner-b',
        countryCode: 'UY',
        phone: '099 555 333',
      },
      'complejos/c_b/members/uid-owner-b': { uid: 'uid-owner-b', role: 'owner' },
      'collaborators/uid-owner-b': { uid: 'uid-owner-b', email: 'b@uy.com', phone: '' },
    });

    const res = await resolveLegacyComplexPhoneAtomic(
      {
        complexId: 'c_b',
        user: { uid: 'uid-owner-b', email: 'b@uy.com' },
        expectedState: {
          complexPhone: '099 555 333',
          ownerPhone: '',
          collaboratorPhone: '',
          reviewStatus: null,
        },
        commercialDecision: 'move_to_personal_and_clear',
        commercialPersonalResolution: {
          mode: 'save_legacy_to_personal',
          personalPhone: '099 555 333',
          countryCode: 'UY',
          confirmedPersonalSave: true,
        },
      },
      { firestore: txEnv.firestore, skipCachePatch: true }
    );

    assert.equal(res.success, true);
    assert.equal(res.complexPhoneCleared, true);
    assert.equal(res.resultingCollaboratorPhone, '+59899555333');
    assert.equal(txEnv.store.get('collaborators/uid-owner-b')?.phone, '+59899555333');
    const compAfter = txEnv.store.get('complejos/c_b')!;
    const privAfter = txEnv.store.get('complejos/c_b/private/owner')!;
    assert.equal('phone' in compAfter, false, 'Debe eliminar complejos.phone con deleteField, nunca escribir ""');
    assert.equal('legacyPhoneReviewStatus' in compAfter, false);
    assert.equal(privAfter.legacyPhoneReviewStatus, 'moved_to_personal_cleared');

    // Idempotencia al reintentar
    const resRetry = await resolveLegacyComplexPhoneAtomic(
      {
        complexId: 'c_b',
        user: { uid: 'uid-owner-b', email: 'b@uy.com' },
        expectedState: {
          complexPhone: '099 555 333',
          ownerPhone: '',
          collaboratorPhone: '',
          reviewStatus: null,
        },
        commercialDecision: 'move_to_personal_and_clear',
        commercialPersonalResolution: {
          mode: 'save_legacy_to_personal',
          personalPhone: '099 555 333',
          countryCode: 'UY',
          confirmedPersonalSave: true,
        },
      },
      { firestore: txEnv.firestore, skipCachePatch: true }
    );
    assert.equal(resRetry.alreadyApplied, true);
    assert.equal(txEnv.txWrites.length, 3, 'Solo las 3 escrituras de la tx original en Staging (collaborators, complejos, private/owner)');
  }

  // C) Confirmar compartido explícito (guarda en collaborators y conserva complejos.phone) + paridad Producción
  {
    const txEnv = createTxStore({
      'complejos/c_c': {
        id: 'c_c',
        ownerUid: 'uid-owner-c',
        countryCode: 'AR',
        phone: '+5491155558888',
      },
      'complejos/c_c/members/uid-owner-c': { uid: 'uid-owner-c', role: 'owner' },
      'collaborators/uid-owner-c': { uid: 'uid-owner-c', email: 'c@ar.com', phone: '' },
    });

    const res = await resolveLegacyComplexPhoneAtomic(
      {
        complexId: 'c_c',
        user: { uid: 'uid-owner-c', email: 'c@ar.com' },
        expectedState: {
          complexPhone: '+5491155558888',
          ownerPhone: '',
          collaboratorPhone: '',
          reviewStatus: null,
        },
        commercialDecision: 'share_explicit',
        commercialPersonalResolution: {
          mode: 'save_legacy_to_personal',
          personalPhone: '+5491155558888',
          confirmedPersonalSave: true,
        },
      },
      { firestore: txEnv.firestore, skipCachePatch: true }
    );

    assert.equal(res.reviewStatus, 'shared_explicit');
    assert.equal(txEnv.store.get('collaborators/uid-owner-c')?.phone, '+5491155558888');
    assert.equal(txEnv.store.get('complejos/c_c')?.phone, '+5491155558888');
    assert.equal(txEnv.store.get('complejos/c_c/private/owner')?.legacyPhoneReviewStatus, 'shared_explicit');

    // En Producción explícito sigue guardando metadata en complejos/{id}
    const txProd = createTxStore({
      'complejos/c_prod': {
        id: 'c_prod',
        ownerUid: 'uid-owner-p',
        countryCode: 'AR',
        phone: '+5491155558888',
      },
      'complejos/c_prod/members/uid-owner-p': { uid: 'uid-owner-p', role: 'owner' },
      'collaborators/uid-owner-p': { uid: 'uid-owner-p', email: 'p@ar.com', phone: '' },
    });
    const resProd = await resolveLegacyComplexPhoneAtomic(
      {
        complexId: 'c_prod',
        user: { uid: 'uid-owner-p', email: 'p@ar.com' },
        expectedState: {
          complexPhone: '+5491155558888',
          ownerPhone: '',
          collaboratorPhone: '',
          reviewStatus: null,
        },
        commercialDecision: 'confirm_commercial',
      },
      { firestore: txProd.firestore, skipCachePatch: true, environment: 'production' }
    );
    assert.equal(resProd.reviewStatus, 'confirmed_commercial');
    assert.equal(txProd.store.get('complejos/c_prod')?.legacyPhoneReviewStatus, 'confirmed_commercial');
    assert.equal(txProd.store.has('complejos/c_prod/private/owner'), false);
  }

  // D) Detección de visibilidad: sin teléfono ni ownerPhone o ya revisado (incluso en private/owner) -> no muestra asistente
  assert.equal(
    getLegacyPhoneReviewState({
      isOwner: true,
      isStaff: false,
      complexDoc: { id: 'c_none', ownerUid: 'u1' },
      collaboratorDoc: { uid: 'u1', phone: '' },
    }).needsReview,
    false
  );
  assert.equal(
    getLegacyPhoneReviewState({
      isOwner: true,
      isStaff: false,
      complexDoc: {
        id: 'c_rev',
        ownerUid: 'u1',
        phone: '+59829001122',
      },
      privateOwnerDoc: {
        legacyPhoneReviewStatus: 'confirmed_commercial',
      },
      collaboratorDoc: { uid: 'u1', phone: '+59899111222' },
    }).needsReview,
    false
  );
  assert.equal(
    getLegacyPhoneReviewState({
      isOwner: true,
      isStaff: false,
      complexDoc: {
        id: 'c_owner_pending',
        ownerUid: 'u1',
        phone: '+59829001122',
      },
      privateOwnerDoc: {
        legacyPhoneReviewStatus: 'confirmed_commercial',
        ownerPhone: '+59899111222',
      },
      collaboratorDoc: { uid: 'u1', phone: '+59899111222' },
    }).needsReview,
    true,
    'ownerPhone pendiente en private/owner debe activar revisión independiente aunque complejos.phone ya esté revisado'
  );
});

test('15.1 UI & 15.2. Conflicto con teléfono personal diferente exige elección explícita, cancelar no escribe y falla/concurrencia abortan atómicamente', async () => {
  const atomicCalls: any[] = [];
  let onCloseCount = 0;

  // 1. UI: complejos.phone + collaborators.phone diferente exige confirmación expresa antes de reemplazar o mantener
  await act(async () => {
    root!.render(
      React.createElement(PersonalInfoModal, {
        isOpen: true,
        onClose: () => {
          onCloseCount += 1;
        },
        complexId: 'comp_conflict',
        firebaseOverride: {
          user: makeMockUser({ uid: 'uid-conflict' }),
          collaboratorData: {
            uid: 'uid-conflict',
            email: 'owner@club.uy',
            name: 'Owner Conflict',
            firstName: 'Owner',
            lastName: 'Conflict',
            phone: '+59899000999',
            photoURL: null,
            activeComplexId: 'comp_conflict',
            complexIds: ['comp_conflict'],
            memberships: [{ complexId: 'comp_conflict', complexName: 'Club', role: 'owner' }],
          },
          activeComplex: {
            id: 'comp_conflict',
            ownerUid: 'uid-conflict',
            countryCode: 'UY',
            phone: '+59899111222',
          } as any,
          isStaff: false,
          isOwner: true,
        },
        fetchPrivateOwnerFnOverride: async () => null,
        resolveLegacyPhoneFnOverride: async (req) => {
          atomicCalls.push(req);
          return {
            success: true,
            alreadyApplied: false,
            reviewStatus: 'moved_to_personal_cleared',
            complexPhoneCleared: true,
            ownerPhoneCleared: false,
            resultingCollaboratorPhone:
              req.commercialPersonalResolution?.mode === 'replace_with_legacy'
                ? '+59899111222'
                : '+59899000999',
            resultingComplexPhone: '',
          };
        },
      })
    );
  });

  // Elegir opción B ("Es mi teléfono personal")
  await act(async () => {
    (container.querySelector('[data-legacy-choice="move_to_personal_and_clear"]') as HTMLButtonElement).click();
  });
  assert.ok(container.querySelector('[data-legacy-personal-conflict="commercial"]'));

  // Confirmar sin elegir qué hacer con el número personal diferente -> bloquea sin llamar tx
  await act(async () => {
    (container.querySelector('[data-legacy-confirm-btn="commercial"]') as HTMLButtonElement).click();
  });
  assert.equal(atomicCalls.length, 0);
  assert.ok(container.querySelector('[data-legacy-phone-error="true"]'));

  // Cancelar revisión -> 0 escrituras
  await act(async () => {
    (container.querySelector('[data-legacy-cancel-btn="commercial"]') as HTMLButtonElement).click();
  });
  assert.equal(atomicCalls.length, 0);

  // Cerrar modal sin confirmar -> 0 escrituras
  await act(async () => {
    (container.querySelector('[aria-label="Cerrar información personal"]') as HTMLButtonElement).click();
  });
  assert.equal(onCloseCount, 1);
  assert.equal(atomicCalls.length, 0);

  // Re-abrir y elegir reemplazar + check de confirmación expresa
  await act(async () => {
    root!.render(
      React.createElement(PersonalInfoModal, {
        isOpen: true,
        onClose: () => {},
        complexId: 'comp_conflict',
        firebaseOverride: {
          user: makeMockUser({ uid: 'uid-conflict' }),
          collaboratorData: {
            uid: 'uid-conflict',
            email: 'owner@club.uy',
            name: 'Owner Conflict',
            firstName: 'Owner',
            lastName: 'Conflict',
            phone: '+59899000999',
            photoURL: null,
            activeComplexId: 'comp_conflict',
            complexIds: ['comp_conflict'],
            memberships: [{ complexId: 'comp_conflict', complexName: 'Club', role: 'owner' }],
          },
          activeComplex: {
            id: 'comp_conflict',
            ownerUid: 'uid-conflict',
            countryCode: 'UY',
            phone: '+59899111222',
          } as any,
          isStaff: false,
          isOwner: true,
        },
        fetchPrivateOwnerFnOverride: async () => null,
        resolveLegacyPhoneFnOverride: async (req) => {
          atomicCalls.push(req);
          return {
            success: true,
            alreadyApplied: false,
            reviewStatus: 'moved_to_personal_cleared',
            complexPhoneCleared: true,
            ownerPhoneCleared: false,
            resultingCollaboratorPhone: '+59899111222',
            resultingComplexPhone: '',
          };
        },
      })
    );
  });

  await act(async () => {
    (container.querySelector('[data-legacy-choice="move_to_personal_and_clear"]') as HTMLButtonElement).click();
  });
  const replaceRadio = container.querySelectorAll('input[name="legacy-commercial-conflict"]')[1] as HTMLInputElement;
  await act(async () => {
    replaceRadio.click();
  });
  // Sin tildar confirmación expresa -> bloquea
  await act(async () => {
    (container.querySelector('[data-legacy-confirm-btn="commercial"]') as HTMLButtonElement).click();
  });
  assert.equal(atomicCalls.length, 0);

  // Con confirmación expresa -> ejecuta atómicamente
  await act(async () => {
    (container.querySelector('[data-legacy-confirm-replace="commercial"]') as HTMLInputElement).click();
  });
  await act(async () => {
    (container.querySelector('[data-legacy-confirm-btn="commercial"]') as HTMLButtonElement).click();
  });
  assert.equal(atomicCalls.length, 1);
  assert.equal(atomicCalls[0].commercialPersonalResolution?.mode, 'replace_with_legacy');
  assert.equal(atomicCalls[0].commercialPersonalResolution?.confirmedReplaceDifferent, true);
  assert.equal(atomicCalls[0].commercialPersonalResolution?.personalPhone, '+59899111222');

  // 2. Integridad transaccional: nunca borra sin asegurar personal, falla de commit aborta todo, concurrencia aborta todo
  const txIntegrity = createTxStore({
    'complejos/c_int': {
      id: 'c_int',
      ownerUid: 'uid-int',
      countryCode: 'UY',
      phone: '+59899222333',
      ownerPhone: '+59899444555',
    },
    'complejos/c_int/members/uid-int': { uid: 'uid-int', role: 'owner' },
    'collaborators/uid-int': { uid: 'uid-int', email: 'int@uy.com', phone: '' },
  });

  // 2a. Intentar borrar complejos.phone sin confirmación de guardado personal
  await assert.rejects(
    () =>
      resolveLegacyComplexPhoneAtomic(
        {
          complexId: 'c_int',
          user: { uid: 'uid-int' },
          expectedState: {
            complexPhone: '+59899222333',
            ownerPhone: '+59899444555',
            collaboratorPhone: '',
            reviewStatus: null,
          },
          commercialDecision: 'move_to_personal_and_clear',
        },
        { firestore: txIntegrity.firestore, skipCachePatch: true }
      ),
    (err: any) => err instanceof LegacyPhoneResolutionError && err.code === 'confirmation-required'
  );
  assert.equal(txIntegrity.store.get('complejos/c_int')?.phone, '+59899222333');

  // 2b. Intentar borrar ownerPhone sin asegurar teléfono personal
  await assert.rejects(
    () =>
      resolveLegacyComplexPhoneAtomic(
        {
          complexId: 'c_int',
          user: { uid: 'uid-int' },
          expectedState: {
            complexPhone: '+59899222333',
            ownerPhone: '+59899444555',
            collaboratorPhone: '',
            reviewStatus: null,
          },
          commercialDecision: 'none',
          ownerPhoneDecision: 'clear_after_personal_check',
        },
        { firestore: txIntegrity.firestore, skipCachePatch: true }
      ),
    (err: any) => err instanceof LegacyPhoneResolutionError && err.code === 'confirmation-required'
  );
  assert.equal(txIntegrity.store.get('complejos/c_int')?.ownerPhone, '+59899444555');

  // 2c. Fallo en commit de transacción: ninguno de los 2 documentos debe quedar modificado
  txIntegrity.setFailOnCommit(true);
  await assert.rejects(
    () =>
      resolveLegacyComplexPhoneAtomic(
        {
          complexId: 'c_int',
          user: { uid: 'uid-int' },
          expectedState: {
            complexPhone: '+59899222333',
            ownerPhone: '+59899444555',
            collaboratorPhone: '',
            reviewStatus: null,
          },
          commercialDecision: 'move_to_personal_and_clear',
          commercialPersonalResolution: {
            mode: 'save_legacy_to_personal',
            personalPhone: '+59899222333',
            confirmedPersonalSave: true,
          },
        },
        { firestore: txIntegrity.firestore, skipCachePatch: true }
      ),
    /Simulated Firestore transaction commit failure/
  );
  txIntegrity.setFailOnCommit(false);
  assert.equal(txIntegrity.store.get('collaborators/uid-int')?.phone, '');
  assert.equal(txIntegrity.store.get('complejos/c_int')?.phone, '+59899222333');
  assert.equal(txIntegrity.store.get('complejos/c_int')?.legacyPhoneReviewStatus, undefined);

  // 2d. Cambio concurrente antes de confirmar: aborta sin escrituras
  await assert.rejects(
    () =>
      resolveLegacyComplexPhoneAtomic(
        {
          complexId: 'c_int',
          user: { uid: 'uid-int' },
          expectedState: {
            complexPhone: '+59899000000', // Stale
            ownerPhone: '+59899444555',
            collaboratorPhone: '',
            reviewStatus: null,
          },
          commercialDecision: 'confirm_commercial',
        },
        { firestore: txIntegrity.firestore, skipCachePatch: true }
      ),
    (err: any) => err instanceof LegacyPhoneResolutionError && err.code === 'concurrency-conflict'
  );
  assert.equal(txIntegrity.store.get('complejos/c_int')?.legacyPhoneReviewStatus, undefined);

  // 2e. Rol no-owner bloqueado en dominio
  await assert.rejects(
    () =>
      resolveLegacyComplexPhoneAtomic(
        {
          complexId: 'c_int',
          user: { uid: 'uid-manager' },
          expectedState: {
            complexPhone: '+59899222333',
            ownerPhone: '+59899444555',
            collaboratorPhone: '',
            reviewStatus: null,
          },
          commercialDecision: 'confirm_commercial',
        },
        { firestore: txIntegrity.firestore, skipCachePatch: true }
      ),
    (err: any) => err instanceof LegacyPhoneResolutionError && err.code === 'permission-denied'
  );

  // 2f. Caché limpia elimina claves borradas en lugar de guardar sentinels deleteField()
  syncComplejoDocSnapshot('c_cache', {
    exists: true,
    id: 'c_cache',
    data: { id: 'c_cache', name: 'Cache Club', phone: '+59829001111', ownerPhone: '+59899888777' },
  });
  patchComplejoDocInCache(
    'c_cache',
    {
      phone: { __fieldOp: 'delete' },
      ownerPhone: { __fieldOp: 'delete' },
      legacyPhoneReviewStatus: 'moved_to_personal_cleared',
    }
  );
  const cachedAfter = getCachedComplejoDocSnapshot('c_cache');
  assert.equal('phone' in (cachedAfter?.data || {}), false);
  assert.equal('ownerPhone' in (cachedAfter?.data || {}), false);
  assert.equal(cachedAfter?.data?.legacyPhoneReviewStatus, 'moved_to_personal_cleared');
});

test('15.3 (3A.2). Anti-recontaminación en ProfileView / catalogMutations y aislamiento de roles en PersonalInfoModal (Owner vs Manager vs Staff)', async () => {
  // 1. catalogMutations scoped saves nunca reintroducen ownerPhone y preservan metadata de revisión
  const mockEnv = createMockCatalogMutationAdapter(
    {
      id: 'comp_clean',
      name: 'Club Limpio',
      company: 'Club Limpio',
      address: 'Av. 18 de Julio 100',
      phone: '+59829001234',
      legacyPhoneReviewStatus: 'confirmed_commercial',
      legacyPhoneReviewedByUid: 'uid-owner-3a2',
      legacyPhoneReviewedAt: '2026-12-01T10:00:00.000Z',
      photos: [{ id: 'p1', url: 'data:image/jpeg;base64,abc' }],
    },
    'uid-owner-3a2'
  );

  // Guardar fotos no debe tocar ownerPhone, phone, managerPhone ni legacyPhoneReviewStatus
  await saveVenueProfileWithAdapter(
    'comp_clean',
    { photos: [{ id: 'p1', url: 'data:image/jpeg;base64,abc' }, { id: 'p2', url: 'data:image/jpeg;base64,def' }] },
    mockEnv.adapter,
    { scope: 'photos', isOwner: true }
  );
  assert.equal('ownerPhone' in mockEnv.complejoWrites[0].payload, false);
  assert.equal('phone' in mockEnv.complejoWrites[0].payload, false);
  assert.equal('managerPhone' in mockEnv.complejoWrites[0].payload, false);
  assert.equal('legacyPhoneReviewStatus' in mockEnv.complejoWrites[0].payload, false);
  assert.equal(mockEnv.liveDoc().legacyPhoneReviewStatus, 'confirmed_commercial');

  // Guardar horarios no debe reintroducir ownerPhone ni borrar reviewStatus
  await saveVenueProfileWithAdapter(
    'comp_clean',
    { hours: [{ day: 'Lunes', open: '08:00', close: '23:00', isOpen: true }], timeZone: 'America/Montevideo' },
    mockEnv.adapter,
    { scope: 'hours', isOwner: true }
  );
  assert.equal('ownerPhone' in mockEnv.complejoWrites[1].payload, false);
  assert.equal('phone' in mockEnv.complejoWrites[1].payload, false);
  assert.equal(mockEnv.liveDoc().legacyPhoneReviewStatus, 'confirmed_commercial');

  // Owner edita manualmente Teléfono general en Editar Información -> guarda phone en complejos y marca confirmed_commercial en private/owner (Staging)
  await saveVenueProfileWithAdapter(
    'comp_clean',
    {
      name: 'Club Limpio',
      address: 'Av. 18 de Julio 100',
      phone: '+59829009999',
    },
    mockEnv.adapter,
    { scope: 'info', isOwner: true, confirmCommercialPhone: true }
  );
  assert.equal(mockEnv.complejoWrites[2].payload.phone, '+59829009999');
  assert.equal('legacyPhoneReviewStatus' in mockEnv.complejoWrites[2].payload, false);
  assert.equal('ownerPhone' in mockEnv.complejoWrites[2].payload, false);
  assert.equal(mockEnv.privateOwnerWrites.length, 1);
  assert.equal(mockEnv.privateOwnerWrites[0].payload.legacyPhoneReviewStatus, 'confirmed_commercial');
  assert.equal(mockEnv.privateOwnerWrites[0].payload.legacyPhoneReviewedByUid, 'uid-owner-3a2');

  // Owner deja vacío Teléfono general explícitamente -> elimina complejos.phone con deleteField (sin fallback)
  await saveVenueProfileWithAdapter(
    'comp_clean',
    {
      name: 'Club Limpio',
      address: 'Av. 18 de Julio 100',
      phone: '',
    },
    mockEnv.adapter,
    { scope: 'info', isOwner: true, confirmCommercialPhone: false }
  );
  assert.equal(mockEnv.complejoWrites[3].deletedKeys.includes('phone'), true);
  assert.equal('phone' in mockEnv.liveDoc(), false);

  // 2. Privacidad por rol en PersonalInfoModal: Manager solo edita su perfil personal, NO lee private/owner y NO ve Dueño/Encargado ni asistente histórico
  const managerCollabSaves: any[] = [];
  let managerPrivateOwnerFetchCalls = 0;
  await act(async () => {
    root!.render(
      React.createElement(PersonalInfoModal, {
        isOpen: true,
        onClose: () => {},
        complexId: 'comp_roles',
        firebaseOverride: {
          user: makeMockUser({ uid: 'uid-mgr-1', email: 'mgr@club.uy' }),
          collaboratorData: {
            uid: 'uid-mgr-1',
            email: 'mgr@club.uy',
            name: 'Marcos Encargado',
            firstName: 'Marcos',
            lastName: 'Encargado',
            phone: '+59898111222',
            photoURL: null,
            activeComplexId: 'comp_roles',
            complexIds: ['comp_roles'],
            memberships: [{ complexId: 'comp_roles', complexName: 'Club', role: 'manager' }],
          },
          activeComplex: {
            id: 'comp_roles',
            ownerUid: 'uid-owner-real',
            countryCode: 'UY',
            ownerPhone: '+59899777666',
          } as any,
          isStaff: false,
          isOwner: false,
        },
        fetchPrivateOwnerFnOverride: async () => {
          managerPrivateOwnerFetchCalls += 1;
          return { ownerPhone: '+59899777666', ownerEmail: 'dueno@club.uy' };
        },
        saveCollabFnOverride: async (uid, upd) => {
          managerCollabSaves.push({ uid, ...upd });
        },
      })
    );
  });

  assert.equal(managerPrivateOwnerFetchCalls, 0, 'Manager no debe consultar private/owner');
  assert.equal(container.querySelector('[data-personal-owner-section="true"]'), null, 'Manager no debe ver sección Dueño');
  assert.equal(container.querySelector('[data-personal-manager-section="true"]'), null, 'Manager no debe ver sección Encargado');
  assert.equal(container.querySelector('#personal-owner-phone'), null, 'Manager no debe ver ownerPhone');
  assert.equal(container.querySelector('#personal-manager-name'), null, 'Manager no debe editar managerName del complejo');
  assert.equal(container.querySelector('[data-legacy-phone-wizard="true"]'), null, 'Manager no debe ver asistente histórico del dueño');
  assert.equal(container.querySelector('[data-personal-role-badge="true"]')?.textContent?.trim(), 'Encargado');
  assert.doesNotMatch(container.textContent || '', /\+59899777666/, 'Teléfono histórico del dueño no debe filtrarse al Manager');

  // Manager edita exclusivamente su nombre personal en collaborators/{uid}
  await act(async () => {
    setNativeInputValue(
      container.querySelector('#personal-collab-firstname') as HTMLInputElement,
      'Marcos Actualizado'
    );
  });
  await act(async () => {
    const saveBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      (b.textContent || '').includes('Guardar')
    ) as HTMLButtonElement;
    saveBtn.click();
  });
  assert.equal(managerCollabSaves.length, 1);
  assert.equal(managerCollabSaves[0].uid, 'uid-mgr-1');
  assert.equal(managerCollabSaves[0].firstName, 'Marcos Actualizado');
});

test('15.3b (3A.2). Verificación estática: comprobantes sin fallback a ownerPhone/collaborators, ProfileView limpio y Producción intacta', () => {
  const appCode = fs.readFileSync(path.join(ROOT_DIR, 'src/App.tsx'), 'utf8');
  const profileMutationsCode = fs.readFileSync(
    path.join(ROOT_DIR, 'src/modules/profile/hooks/useComplexProfileMutations.ts'),
    'utf8'
  );
  const profileDataCode = fs.readFileSync(
    path.join(ROOT_DIR, 'src/modules/profile/hooks/useComplexProfileData.ts'),
    'utf8'
  );
  assert.doesNotMatch(appCode, /const ProfileView\s*=/);
  assert.match(profileMutationsCode, /confirmCommercialPhone/);
  assert.match(profileMutationsCode, /scope:\s*'hours'/);
  assert.doesNotMatch(profileDataCode, /vData\.phone\s*\|\|\s*activeComplex\?\.phone\s*\|\|\s*prev\?\.phone/);
  assert.doesNotMatch(profileDataCode, /scope:\s*'photos'/);

  const ticketModalCode = fs.readFileSync(path.join(ROOT_DIR, 'src/components/TicketModal.tsx'), 'utf8');
  assert.doesNotMatch(ticketModalCode, /ownerPhone|collaborators/);

  const opTicketModalCode = fs.readFileSync(
    path.join(ROOT_DIR, 'src/components/OperationTicketCardModal.tsx'),
    'utf8'
  );
  assert.doesNotMatch(opTicketModalCode, /ownerPhone|collaborators/);

  // Producción firestore.rules intacto
  const prodRules = fs.readFileSync(path.join(ROOT_DIR, 'firestore.rules'), 'utf8');
  assert.equal(prodRules.includes('legacyPhoneReviewStatus'), false);
});

test('15.4 (3A.2 corrección focalizada). Idempotencia exacta vs conflicto por teléfono distinto, operación posterior legítima y rechazo sin documento collaborator', async () => {
  // 1 & 3. Dos sesiones con el MISMO teléfono solicitado -> la segunda reconoce alreadyApplied: true con 0 escrituras
  {
    const txEnv = createTxStore({
      'complejos/c_same': {
        id: 'c_same',
        ownerUid: 'uid-same',
        countryCode: 'UY',
        phone: '+59899111222',
        ownerPhone: '+59899333444',
      },
      'complejos/c_same/members/uid-same': { uid: 'uid-same', role: 'owner' },
      'collaborators/uid-same': { uid: 'uid-same', email: 'same@uy.com', phone: '' },
    });

    const firstReq = {
      complexId: 'c_same',
      user: { uid: 'uid-same', email: 'same@uy.com' },
      expectedState: {
        complexPhone: '+59899111222',
        ownerPhone: '+59899333444',
        collaboratorPhone: '',
        reviewStatus: null,
      },
      commercialDecision: 'move_to_personal_and_clear' as const,
      commercialPersonalResolution: {
        mode: 'save_legacy_to_personal' as const,
        personalPhone: '099 111 222',
        countryCode: 'UY',
        confirmedPersonalSave: true,
      },
    };

    const res1 = await resolveLegacyComplexPhoneAtomic(firstReq, {
      firestore: txEnv.firestore,
      skipCachePatch: true,
    });
    assert.equal(res1.alreadyApplied, false);
    assert.equal(res1.resultingCollaboratorPhone, '+59899111222');
    const writesAfterFirst = txEnv.txWrites.length;
    assert.equal(writesAfterFirst, 3);

    // Sesión B (mismo estado inicial y mismo teléfono solicitado en formato E.164 equivalente)
    const res2 = await resolveLegacyComplexPhoneAtomic(
      {
        ...firstReq,
        commercialPersonalResolution: {
          mode: 'save_legacy_to_personal',
          personalPhone: '+59899111222',
          countryCode: 'UY',
          confirmedPersonalSave: true,
        },
      },
      { firestore: txEnv.firestore, skipCachePatch: true }
    );
    assert.equal(res2.alreadyApplied, true);
    assert.equal(res2.resultingCollaboratorPhone, '+59899111222');
    assert.equal(txEnv.txWrites.length, writesAfterFirst, 'Reintento idempotente con mismo teléfono no debe generar escrituras');

    // 4. Operación posterior legítima: ahora el Owner limpia ownerPhone con estado actualizado
    const resNext = await resolveLegacyComplexPhoneAtomic(
      {
        complexId: 'c_same',
        user: { uid: 'uid-same', email: 'same@uy.com' },
        expectedState: {
          complexPhone: '',
          ownerPhone: '+59899333444',
          collaboratorPhone: '+59899111222',
          reviewStatus: 'moved_to_personal_cleared',
        },
        commercialDecision: 'none',
        ownerPhoneDecision: 'clear_after_personal_check',
        ownerPersonalResolution: {
          mode: 'keep_existing',
        },
      },
      { firestore: txEnv.firestore, skipCachePatch: true }
    );
    assert.equal(resNext.alreadyApplied, false);
    assert.equal(resNext.ownerPhoneCleared, true);
    assert.equal('ownerPhone' in (txEnv.store.get('complejos/c_same') || {}), false);
    assert.equal(txEnv.store.get('collaborators/uid-same')?.phone, '+59899111222');
  }

  // 2. Dos sesiones con teléfonos personales DIFERENTES -> la segunda recibe concurrency-conflict y no sobrescribe
  {
    const txEnv = createTxStore({
      'complejos/c_diff': {
        id: 'c_diff',
        ownerUid: 'uid-diff',
        countryCode: 'UY',
        phone: '+59899111222',
      },
      'complejos/c_diff/members/uid-diff': { uid: 'uid-diff', role: 'owner' },
      'collaborators/uid-diff': { uid: 'uid-diff', email: 'diff@uy.com', phone: '' },
    });

    // Sesión A guarda +59899111222
    const resA = await resolveLegacyComplexPhoneAtomic(
      {
        complexId: 'c_diff',
        user: { uid: 'uid-diff', email: 'diff@uy.com' },
        expectedState: {
          complexPhone: '+59899111222',
          ownerPhone: '',
          collaboratorPhone: '',
          reviewStatus: null,
        },
        commercialDecision: 'move_to_personal_and_clear',
        commercialPersonalResolution: {
          mode: 'save_legacy_to_personal',
          personalPhone: '+59899111222',
          countryCode: 'UY',
          confirmedPersonalSave: true,
        },
      },
      { firestore: txEnv.firestore, skipCachePatch: true }
    );
    assert.equal(resA.alreadyApplied, false);
    const writesAfterA = txEnv.txWrites.length;

    // Sesión B (con snapshot inicial obsoleto) intenta guardar un teléfono distinto +59899888777
    await assert.rejects(
      () =>
        resolveLegacyComplexPhoneAtomic(
          {
            complexId: 'c_diff',
            user: { uid: 'uid-diff', email: 'diff@uy.com' },
            expectedState: {
              complexPhone: '+59899111222',
              ownerPhone: '',
              collaboratorPhone: '',
              reviewStatus: null,
            },
            commercialDecision: 'move_to_personal_and_clear',
            commercialPersonalResolution: {
              mode: 'save_legacy_to_personal',
              personalPhone: '+59899888777',
              countryCode: 'UY',
              confirmedPersonalSave: true,
            },
          },
          { firestore: txEnv.firestore, skipCachePatch: true }
        ),
      (err: any) => err instanceof LegacyPhoneResolutionError && err.code === 'concurrency-conflict'
    );
    assert.equal(txEnv.store.get('collaborators/uid-diff')?.phone, '+59899111222', 'No debe sobrescribir el teléfono guardado por la Sesión A');
    assert.equal(txEnv.txWrites.length, writesAfterA);
  }

  // 5. Documento collaborators/{uid} inexistente: aborta antes de escribir y no modifica complejos/{cid}
  {
    const txEnv = createTxStore({
      'complejos/c_nocollab': {
        id: 'c_nocollab',
        ownerUid: 'uid-nocollab',
        countryCode: 'UY',
        phone: '+59899555666',
        ownerPhone: '+59899777888',
      },
      'complejos/c_nocollab/members/uid-nocollab': { uid: 'uid-nocollab', role: 'owner' },
    });

    await assert.rejects(
      () =>
        resolveLegacyComplexPhoneAtomic(
          {
            complexId: 'c_nocollab',
            user: { uid: 'uid-nocollab', email: 'nocollab@uy.com' },
            expectedState: {
              complexPhone: '+59899555666',
              ownerPhone: '+59899777888',
              collaboratorPhone: '',
              reviewStatus: null,
            },
            commercialDecision: 'move_to_personal_and_clear',
            commercialPersonalResolution: {
              mode: 'save_legacy_to_personal',
              personalPhone: '+59899555666',
              countryCode: 'UY',
              confirmedPersonalSave: true,
            },
          },
          { firestore: txEnv.firestore, skipCachePatch: true }
        ),
      (err: any) => err instanceof LegacyPhoneResolutionError && err.code === 'not-found'
    );
    assert.equal(txEnv.txWrites.length, 0, 'No debe ejecutar ninguna escritura parcial si falta collaborators/{uid}');
    assert.equal(txEnv.store.get('complejos/c_nocollab')?.phone, '+59899555666');
    assert.equal(txEnv.store.get('complejos/c_nocollab')?.ownerPhone, '+59899777888');
    assert.equal(txEnv.store.get('collaborators/uid-nocollab'), undefined);
  }
});
