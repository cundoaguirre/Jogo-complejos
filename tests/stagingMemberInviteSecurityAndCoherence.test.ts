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

import {
  isHistoricalInviteSupersededByPrivateOwner,
  materializeHistoricalMemberInviteIfNeeded,
  mergeOwnerPrivateWithLegacyComplex,
  resetHistoricalInviteMaterializationCache,
  saveMemberInviteSettingsInStaging,
  type MemberInviteMaterializeAdapter,
  type SaveMemberInviteSettingsAdapter,
} from '../src/lib/complexPrivateData';

const ROOT_DIR = path.resolve(import.meta.dirname, '..');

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
        FIREBASE_ENVIRONMENT: options.environment || 'staging',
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
let MembersModal: typeof import('../src/components/MembersModal').MembersModal;

before(async () => {
  dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
    url: 'https://jogo-complejos-staging.web.app/',
  });
  (globalThis as any).window = dom.window;
  (globalThis as any).document = dom.window.document;
  (globalThis as any).HTMLElement = dom.window.HTMLElement;
  (globalThis as any).localStorage = dom.window.localStorage;
  (globalThis as any).sessionStorage = dom.window.sessionStorage;
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

  const clientMod = await import('react-dom/client');
  createRootFn = clientMod.createRoot;
  MembersModal = (await import('../src/components/MembersModal')).MembersModal;
});

beforeEach(() => {
  resetHistoricalInviteMaterializationCache();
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

test('1. Reglas Staging y Producción: isMemberInviteTokenAuthorized elimina el respaldo histórico en complejos/{cid} y Producción queda intacta', () => {
  const stagingRules = fs.readFileSync(path.join(ROOT_DIR, 'firestore.staging.rules'), 'utf8');
  const fnMatch = stagingRules.match(
    /function isMemberInviteTokenAuthorized\([\s\S]*?\n    \}/
  );
  assert.ok(fnMatch, 'Debe existir isMemberInviteTokenAuthorized en firestore.staging.rules');
  const fnBody = fnMatch![0];

  assert.equal(fnBody.includes('memberInviteEnabled'), false);
  assert.equal(fnBody.includes('memberInviteToken'), false);
  assert.equal(fnBody.includes('compPath'), false);
  assert.equal(fnBody.includes('isValidId(targetCid)'), true);
  assert.equal(fnBody.includes('isValidId(inviteToken)'), true);
  assert.equal(fnBody.includes('member_invite_tokens'), true);
  assert.equal(fnBody.includes('get(tokenPath).data.enabled == true'), true);
  assert.equal(fnBody.includes('get(tokenPath).data.token == inviteToken'), true);
  assert.equal(fnBody.includes('get(tokenPath).data.complexId == targetCid'), true);

  // Producción no debe tocar member_invite_tokens ni private/owner
  const prodRules = fs.readFileSync(path.join(ROOT_DIR, 'firestore.rules'), 'utf8');
  assert.equal(prodRules.includes('member_invite_tokens'), false);
  assert.equal(prodRules.includes('match /private/{docId}'), false);
  assert.equal(prodRules.includes('compData.memberInviteEnabled == true'), true);
});

test('2. Staging client invitations.ts: token histórico raíz sin member_invite_tokens o token pausado/regenerado nunca autoriza claim', async () => {
  // Caso A: solo campos históricos en complejos/{cid} -> rechazado, 0 lecturas a complejos/{cid}
  const histOnly = loadInvitationsHarness(
    {
      'complejos/c-hist': {
        id: 'c-hist',
        name: 'Club Legacy',
        ownerUid: 'u-own',
        memberInviteEnabled: true,
        memberInviteToken: 'tok_legacy',
      },
    },
    { environment: 'staging' }
  );
  const vA = await histOnly.invitations.validateSaasInvitation('member-c-hist-tok_legacy');
  assert.equal(vA.valid, false);
  assert.equal(vA.reason, 'not_found');
  assert.equal(histOnly.reads.some((r) => r.path === 'complejos/c-hist'), false);

  // Caso B: token pausado en member_invite_tokens + nuevo token regenerado, mientras complejos/{cid} mantiene token viejo activo
  const rotated = loadInvitationsHarness(
    {
      'complejos/c-rot': {
        id: 'c-rot',
        name: 'Club Rotado',
        ownerUid: 'u-own',
        memberInviteEnabled: true,
        memberInviteToken: 'tok_old',
      },
      'complejos/c-rot/member_invite_tokens/tok_old': {
        complexId: 'c-rot',
        token: 'tok_old',
        enabled: false,
        complexName: 'Club Rotado',
      },
      'complejos/c-rot/member_invite_tokens/tok_new': {
        complexId: 'c-rot',
        token: 'tok_new',
        enabled: true,
        complexName: 'Club Rotado',
      },
    },
    { environment: 'staging' }
  );

  const vOld = await rotated.invitations.validateSaasInvitation('member-c-rot-tok_old');
  assert.equal(vOld.valid, false);
  assert.equal(vOld.reason, 'revoked');
  await assert.rejects(
    () =>
      rotated.invitations.claimSaasInvitation(
        'member-c-rot-tok_old',
        { uid: 'u-staff-1', email: 's1@club.uy', emailVerified: true } as any,
        {
          requireVerifiedEmail: true,
          profile: {
            firstName: 'Sofía',
            lastName: 'Pérez',
            email: 's1@club.uy',
            phone: '+59899111222',
          },
        }
      ),
    /ya no está activo|pausado|restablecido/i
  );

  const vNew = await rotated.invitations.validateSaasInvitation('member-c-rot-tok_new');
  assert.equal(vNew.valid, true);
  const claimNew = await rotated.invitations.claimSaasInvitation(
    'member-c-rot-tok_new',
    { uid: 'u-staff-1', email: 's1@club.uy', emailVerified: true } as any,
    {
      requireVerifiedEmail: true,
      profile: {
        firstName: 'Sofía',
        lastName: 'Pérez',
        email: 's1@club.uy',
        phone: '+59899111222',
      },
    }
  );
  assert.equal(claimNew.success, true);
  assert.equal(claimNew.role, 'staff');
  assert.equal(rotated.docs.get('complejos/c-rot/members/u-staff-1')?.role, 'staff');
});

test('3. complexPrivateData: campos históricos inertes en merge, guardado Staging atómico y materialización nunca reactiva tokens deshabilitados', async () => {
  // mergeOwnerPrivateWithLegacyComplex mantiene ownerPhone/review para Fase 1 pero ignora memberInvite* históricos
  const merged = mergeOwnerPrivateWithLegacyComplex(
    { ownerEmail: 'priv@club.uy' },
    {
      id: 'c1',
      ownerPhone: '+59899000111',
      memberInviteEnabled: true,
      memberInviteToken: 'tok_legacy_ignored',
    }
  );
  assert.equal(merged.ownerPhone, '+59899000111');
  assert.equal(merged.memberInviteEnabled, undefined);
  assert.equal(merged.memberInviteToken, undefined);

  assert.equal(
    isHistoricalInviteSupersededByPrivateOwner(
      { memberInviteEnabled: true, memberInviteToken: '' },
      'tok_legacy'
    ),
    true
  );

  // Materialización no reactiva un token que ya existe con enabled: false aunque private/owner no tenga flag
  const store = new Map<string, Record<string, any>>([
    [
      'complejos/c_disabled_tok/member_invite_tokens/tok_hist_disabled',
      {
        complexId: 'c_disabled_tok',
        token: 'tok_hist_disabled',
        enabled: false,
        complexName: 'Club',
      },
    ],
  ]);
  let commits = 0;
  const matAdapter: MemberInviteMaterializeAdapter = {
    docRef: (...segments) => ({ path: segments.join('/') }),
    getDoc: async (ref) => {
      const d = store.get(ref.path);
      return { exists: () => Boolean(d), data: () => (d ? structuredClone(d) : undefined) };
    },
    serverTimestamp: () => '__TS__',
    createBatch: () => ({
      set: () => {},
      commit: async () => {
        commits += 1;
      },
    }),
  };

  const matRes = await materializeHistoricalMemberInviteIfNeeded(
    {
      complexId: 'c_disabled_tok',
      currentUserUid: 'owner-1',
      isOwner: true,
      complexDoc: {
        id: 'c_disabled_tok',
        name: 'Club',
        ownerUid: 'owner-1',
        memberInviteEnabled: true,
        memberInviteToken: 'tok_hist_disabled',
      },
    },
    { environment: 'staging', firestore: matAdapter }
  );
  assert.equal(matRes.status, 'skipped_superseded_by_private_owner');
  assert.equal(commits, 0);
  assert.equal(
    store.get('complejos/c_disabled_tok/member_invite_tokens/tok_hist_disabled')?.enabled,
    false
  );

  // saveMemberInviteSettingsInStaging escribe private/owner + nuevo token + deshabilita previo, nunca toca complejos/{cid}
  const savedStore = new Map<string, Record<string, any>>();
  const saveAdapter: SaveMemberInviteSettingsAdapter = {
    docRef: (...segments) => ({ path: segments.join('/') }),
    serverTimestamp: () => '__TS__',
    createBatch: () => {
      const ops: Array<{ path: string; data: Record<string, any> }> = [];
      return {
        set: (ref, data) => ops.push({ path: ref.path, data: structuredClone(data) }),
        commit: async () => {
          for (const op of ops) {
            savedStore.set(op.path, { ...(savedStore.get(op.path) || {}), ...op.data });
          }
        },
      };
    },
  };

  await saveMemberInviteSettingsInStaging(
    {
      complexId: 'c_save_1',
      ownerUid: 'owner-1',
      complexName: 'Club Save',
      complexDoc: { countryCode: 'UY' },
      enabled: true,
      token: 'tok_fresh_2',
      previousToken: 'tok_prev_1',
    },
    { firestore: saveAdapter }
  );

  assert.equal(savedStore.has('complejos/c_save_1'), false);
  assert.equal(savedStore.get('complejos/c_save_1/private/owner')?.memberInviteEnabled, true);
  assert.equal(savedStore.get('complejos/c_save_1/private/owner')?.memberInviteToken, 'tok_fresh_2');
  assert.equal(
    savedStore.get('complejos/c_save_1/member_invite_tokens/tok_fresh_2')?.enabled,
    true
  );
  assert.equal(
    savedStore.get('complejos/c_save_1/member_invite_tokens/tok_prev_1')?.enabled,
    false
  );
});

test('4. MembersModal Staging: hidratación ignora campos históricos de complejos/{cid}, no reactiva enlaces y evita lecturas repetidas', async () => {
  // Escenario 4A: complejos/{cid} conserva histórico activo, pero private/owner no tiene invitación activa
  let privateFetches = 0;
  const savedCalls: any[] = [];

  await act(async () => {
    root!.render(
      React.createElement(MembersModal, {
        isOpen: true,
        onClose: () => {},
        complexId: 'comp-ui-1',
        complexName: 'Club UI',
        isOwner: true,
        currentUserId: 'owner-ui',
        environmentOverride: 'staging',
        skipMembersSubscriptionOverride: true,
        activeComplexOverride: {
          id: 'comp-ui-1',
          name: 'Club UI',
          ownerUid: 'owner-ui',
          memberInviteEnabled: true,
          memberInviteToken: 'tok_hist_stale',
        },
        fetchPrivateOwnerFnOverride: async () => {
          privateFetches += 1;
          return {
            complexId: 'comp-ui-1',
            ownerUid: 'owner-ui',
            ownerEmail: 'owner@club.uy',
          };
        },
        saveMemberInviteSettingsFnOverride: async (params) => {
          savedCalls.push(params);
        },
      })
    );
  });

  assert.equal(privateFetches, 1);
  const switchEl = container.querySelector('button[role="switch"]') as HTMLButtonElement;
  assert.equal(switchEl.getAttribute('aria-checked'), 'false');
  assert.equal(container.textContent?.includes('tok_hist_stale'), false);

  // Re-render con cambio no relacionado en activeComplex NO debe disparar lecturas extra de private/owner
  await act(async () => {
    root!.render(
      React.createElement(MembersModal, {
        isOpen: true,
        onClose: () => {},
        complexId: 'comp-ui-1',
        complexName: 'Club UI Editado',
        isOwner: true,
        currentUserId: 'owner-ui',
        environmentOverride: 'staging',
        skipMembersSubscriptionOverride: true,
        activeComplexOverride: {
          id: 'comp-ui-1',
          name: 'Club UI Editado',
          ownerUid: 'owner-ui',
          memberInviteEnabled: true,
          memberInviteToken: 'tok_hist_stale',
        },
        fetchPrivateOwnerFnOverride: async () => {
          privateFetches += 1;
          return { complexId: 'comp-ui-1', ownerUid: 'owner-ui' };
        },
        saveMemberInviteSettingsFnOverride: async (params) => {
          savedCalls.push(params);
        },
      })
    );
  });
  assert.equal(privateFetches, 1);

  // Al encender el interruptor, debe generar un token nuevo y NUNCA reutilizar tok_hist_stale
  await act(async () => {
    switchEl.click();
  });
  assert.equal(savedCalls.length, 1);
  assert.equal(savedCalls[0].enabled, true);
  assert.notEqual(savedCalls[0].token, 'tok_hist_stale');
  assert.ok(savedCalls[0].token.length >= 8);

  // Escenario 4B: private/owner con enlace pausado/rotado prevalece sobre histórico
  savedCalls.length = 0;
  await act(async () => {
    root!.render(
      React.createElement(MembersModal, {
        isOpen: true,
        onClose: () => {},
        complexId: 'comp-ui-2',
        complexName: 'Club UI 2',
        isOwner: true,
        currentUserId: 'owner-ui-2',
        environmentOverride: 'staging',
        skipMembersSubscriptionOverride: true,
        activeComplexOverride: {
          id: 'comp-ui-2',
          name: 'Club UI 2',
          ownerUid: 'owner-ui-2',
          memberInviteEnabled: true,
          memberInviteToken: 'tok_hist_stale_2',
        },
        fetchPrivateOwnerFnOverride: async () => ({
          complexId: 'comp-ui-2',
          ownerUid: 'owner-ui-2',
          memberInviteEnabled: true,
          memberInviteToken: 'tok_private_live_2',
        }),
        saveMemberInviteSettingsFnOverride: async (params) => {
          savedCalls.push(params);
        },
      })
    );
  });

  const switch2 = container.querySelector('button[role="switch"]') as HTMLButtonElement;
  assert.equal(switch2.getAttribute('aria-checked'), 'true');
  assert.equal(container.textContent?.includes('tok_private_live_2'), true);
  assert.equal(container.textContent?.includes('tok_hist_stale_2'), false);

  const resetBtn = Array.from(container.querySelectorAll('button')).find((b) =>
    (b.textContent || '').includes('Restablecer enlace')
  ) as HTMLButtonElement;
  await act(async () => {
    resetBtn.click();
  });

  assert.equal(savedCalls.length, 1);
  assert.equal(savedCalls[0].enabled, true);
  assert.equal(savedCalls[0].previousToken, 'tok_private_live_2');
  assert.notEqual(savedCalls[0].token, 'tok_private_live_2');
  assert.notEqual(savedCalls[0].token, 'tok_hist_stale_2');
});
