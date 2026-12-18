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

import {
  isHistoricalInviteSupersededByPrivateOwner,
  isValidMemberInviteTokenValue,
  materializeHistoricalMemberInviteIfNeeded,
  resetHistoricalInviteMaterializationCache,
  type MemberInviteMaterializeAdapter,
} from '../src/lib/complexPrivateData';
import {
  STAGING_BACKFILL_CONFIRM_PHRASE,
  STAGING_BACKFILL_DATABASE_ID,
  STAGING_BACKFILL_PROJECT_ID,
  assertStagingBackfillEnvironment,
  runHistoricalMemberInviteBackfill,
  type MemberInviteBackfillAdapter,
} from '../src/lib/memberInviteBackfillStaging';
import { resetAuthActionCacheForTests, resetRedirectConsumptionCacheForTests } from '../src/lib/authService';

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
      const matched: any[] = [];
      for (const [k, v] of docs.entries()) {
        if (!k.startsWith(`${q.colRef.path}/`)) continue;
        matched.push(makeSnap(k, v));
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

function createMemoryMaterializeAdapter(seed: Record<string, Record<string, any>>) {
  const store = new Map<string, Record<string, any>>(
    Object.entries(seed).map(([k, v]) => [k, structuredClone(v)])
  );
  const reads: string[] = [];
  const commits: Array<Array<{ path: string; data: Record<string, any>; merge: boolean }>> = [];

  const adapter: MemberInviteMaterializeAdapter = {
    docRef: (...segments: string[]) => ({ path: segments.join('/') }),
    getDoc: async (ref) => {
      reads.push(ref.path);
      const data = store.get(ref.path);
      return {
        exists: () => Boolean(data),
        data: () => (data ? structuredClone(data) : undefined),
      };
    },
    serverTimestamp: () => '__SERVER_TS__',
    createBatch: () => {
      const ops: Array<{ path: string; data: Record<string, any>; merge: boolean }> = [];
      return {
        set: (ref, data, opts) => {
          ops.push({ path: ref.path, data: structuredClone(data), merge: Boolean(opts?.merge) });
        },
        commit: async () => {
          commits.push(ops);
          for (const op of ops) {
            if (op.merge) {
              store.set(op.path, { ...(store.get(op.path) || {}), ...structuredClone(op.data) });
            } else {
              store.set(op.path, structuredClone(op.data));
            }
          }
        },
      };
    },
  };

  return { store, reads, commits, adapter };
}

beforeEach(() => {
  resetHistoricalInviteMaterializationCache();
});

test('1. Staging histórico sin member_invite_tokens devuelve error controlado y jamás lee complejos/{cid}', async () => {
  const harness = loadInvitationsHarness(
    {
      'complejos/comp_hist_1': {
        id: 'comp_hist_1',
        name: 'Club Histórico Staging',
        ownerUid: 'owner-hist-1',
        ownerEmail: 'privado@club.com',
        ownerPhone: '+59899111222',
        clientStatus: 'paused',
        memberInviteEnabled: true,
        memberInviteToken: 'tok_hist_01',
      },
    },
    { environment: 'staging' }
  );

  const valRes = await harness.invitations.validateSaasInvitation('member-comp_hist_1-tok_hist_01');
  assert.equal(valRes.valid, false);
  assert.equal(valRes.reason, 'not_found');
  assert.equal(valRes.isMemberInvite, true);
  assert.equal(valRes.complexId, 'comp_hist_1');
  assert.match(valRes.errorMessage || '', /no está sincronizado|propietario/i);

  assert.equal(harness.reads.length, 1);
  assert.equal(harness.reads[0].path, 'complejos/comp_hist_1/member_invite_tokens/tok_hist_01');
  assert.equal(
    harness.reads.some((r) => r.path === 'complejos/comp_hist_1'),
    false,
    'validateSaasInvitation Staging NO debe hacer fallback a complejos/{cid}'
  );

  harness.resetMetrics();
  await assert.rejects(
    () =>
      harness.invitations.claimSaasInvitation(
        'member-comp_hist_1-tok_hist_01',
        {
          uid: 'uid-guest-1',
          email: 'invitado@club.com',
          emailVerified: true,
          displayName: 'Invitado Uno',
        } as any,
        {
          requireVerifiedEmail: true,
          profile: {
            firstName: 'Invitado',
            lastName: 'Uno',
            email: 'invitado@club.com',
            phone: '+59899333444',
          },
        }
      ),
    /no está sincronizado|propietario/i
  );

  assert.equal(
    harness.reads.some((r) => r.path === 'complejos/comp_hist_1'),
    false,
    'claimSaasInvitation Staging NO debe hacer fallback a complejos/{cid}'
  );
  assert.equal(harness.writes.length, 0);
});

test('2 & 7. Owner autenticado en Staging materializa token sin PII y sincroniza private/owner sin pisar datos existentes', async () => {
  const { store, reads, commits, adapter } = createMemoryMaterializeAdapter({
    'complejos/comp_hist_2/private/owner': {
      complexId: 'comp_hist_2',
      ownerUid: 'owner-2',
      ownerEmail: 'dueno.real@club.uy',
      ownerName: 'Juan Propietario',
      ownerPhone: '+59899000111',
      managerEmail: 'encargado@club.uy',
      legacyPhoneReviewStatus: 'confirmed_commercial',
    },
  });

  const result = await materializeHistoricalMemberInviteIfNeeded(
    {
      complexId: 'comp_hist_2',
      currentUserUid: 'owner-2',
      isOwner: true,
      complexDoc: {
        id: 'comp_hist_2',
        name: 'Pádel Carrasco',
        countryCode: 'UY',
        country: 'Uruguay',
        timeZone: 'America/Montevideo',
        ownerUid: 'owner-2',
        ownerEmail: 'legacy.ignored@club.uy',
        ownerName: 'Nombre Viejo',
        ownerPhone: '+59899999999',
        managerName: 'Manager Viejo',
        managerPhone: '+59898888888',
        managerEmail: 'manager.viejo@club.uy',
        memberInviteEnabled: true,
        memberInviteToken: 'tok_hist_02',
      },
    },
    { environment: 'staging', firestore: adapter }
  );

  assert.equal(result.status, 'materialized');
  assert.equal(result.wroteTokenDoc, true);
  assert.equal(result.wrotePrivateOwnerDoc, true);
  assert.equal(commits.length, 1);

  assert.equal(
    reads.some((p) => p === 'complejos/comp_hist_2'),
    false,
    'No debe releer complejos/{cid} cuando ya se recibió activeComplex'
  );

  const tokenDoc = store.get('complejos/comp_hist_2/member_invite_tokens/tok_hist_02')!;
  assert.equal(tokenDoc.complexId, 'comp_hist_2');
  assert.equal(tokenDoc.token, 'tok_hist_02');
  assert.equal(tokenDoc.enabled, true);
  assert.equal(tokenDoc.complexName, 'Pádel Carrasco');
  assert.equal(tokenDoc.countryCode, 'UY');
  assert.equal(tokenDoc.country, 'Uruguay');
  assert.equal(tokenDoc.timeZone, 'America/Montevideo');

  for (const forbiddenPiiKey of [
    'ownerUid',
    'ownerEmail',
    'ownerName',
    'ownerPhone',
    'managerName',
    'managerPhone',
    'managerEmail',
  ]) {
    assert.equal(
      forbiddenPiiKey in tokenDoc,
      false,
      `member_invite_tokens NO debe incluir ${forbiddenPiiKey}`
    );
  }

  const privateDoc = store.get('complejos/comp_hist_2/private/owner')!;
  assert.equal(privateDoc.ownerEmail, 'dueno.real@club.uy');
  assert.equal(privateDoc.ownerName, 'Juan Propietario');
  assert.equal(privateDoc.ownerPhone, '+59899000111');
  assert.equal(privateDoc.managerEmail, 'encargado@club.uy');
  assert.equal(privateDoc.legacyPhoneReviewStatus, 'confirmed_commercial');
  assert.equal(privateDoc.memberInviteEnabled, true);
  assert.equal(privateDoc.memberInviteToken, 'tok_hist_02');
});

test('3. Idempotencia y protección de concurrencia: reaperturas y Promise.all no reescriben ni hacen lecturas redundantes', async () => {
  const { reads, commits, adapter } = createMemoryMaterializeAdapter({});

  const params = {
    complexId: 'comp_conc',
    currentUserUid: 'owner-conc',
    isOwner: true,
    complexDoc: {
      id: 'comp_conc',
      name: 'Club Concurrencia',
      ownerUid: 'owner-conc',
      memberInviteEnabled: true,
      memberInviteToken: 'tok_conc_01',
    },
  };

  // Llamadas simultáneas antes de completar la primera
  const [r1, r2, r3] = await Promise.all([
    materializeHistoricalMemberInviteIfNeeded(params, { environment: 'staging', firestore: adapter }),
    materializeHistoricalMemberInviteIfNeeded(params, { environment: 'staging', firestore: adapter }),
    materializeHistoricalMemberInviteIfNeeded(params, { environment: 'staging', firestore: adapter }),
  ]);

  assert.equal(r1.status, 'materialized');
  assert.equal(r2.status, 'materialized');
  assert.equal(r3.status, 'materialized');
  assert.equal(commits.length, 1, 'Llamadas concurrentes comparten una sola ejecución y 1 batch');
  assert.equal(reads.length, 2, 'Solo 2 lecturas iniciales (token doc + private/owner)');

  // Reapertura dentro de la misma sesión -> deduplicado con 0 lecturas y 0 escrituras
  const r4 = await materializeHistoricalMemberInviteIfNeeded(params, {
    environment: 'staging',
    firestore: adapter,
  });
  assert.equal(r4.status, 'noop_already_materialized');
  assert.equal(r4.deduplicated, true);
  assert.equal(reads.length, 2);
  assert.equal(commits.length, 1);

  // Nueva sesión (cache limpia / bypassSessionCache) -> lee 2 docs, verifica estado completo y hace 0 escrituras
  const r5 = await materializeHistoricalMemberInviteIfNeeded(params, {
    environment: 'staging',
    firestore: adapter,
    bypassSessionCache: true,
  });
  assert.equal(r5.status, 'noop_already_materialized');
  assert.equal(reads.length, 4);
  assert.equal(commits.length, 1);
});

test('4 & 5. No-Owner (manager/staff/outsider) e invitaciones deshabilitadas o inválidas son omitidas sin escrituras', async () => {
  const { store, reads, commits, adapter } = createMemoryMaterializeAdapter({});

  for (const role of ['manager', 'staff', null, undefined] as const) {
    const res = await materializeHistoricalMemberInviteIfNeeded(
      {
        complexId: 'comp_guard',
        currentUserUid: 'uid-not-owner',
        isOwner: role === ('owner' as any),
        complexDoc: {
          id: 'comp_guard',
          name: 'Club Guard',
          ownerUid: 'owner-real',
          memberInviteEnabled: true,
          memberInviteToken: 'tok_guard',
        },
      },
      { environment: 'staging', firestore: adapter }
    );
    assert.equal(res.status, 'skipped_not_owner');
  }

  for (const badDoc of [
    { memberInviteEnabled: false, memberInviteToken: 'tok_valid' },
    { memberInviteEnabled: true, memberInviteToken: '' },
    { memberInviteEnabled: true, memberInviteToken: '   ' },
    { memberInviteEnabled: true, memberInviteToken: 'bad/slash' },
    { memberInviteEnabled: true, memberInviteToken: 'bad space' },
  ]) {
    const res = await materializeHistoricalMemberInviteIfNeeded(
      {
        complexId: 'comp_guard',
        currentUserUid: 'owner-real',
        isOwner: true,
        complexDoc: badDoc,
      },
      { environment: 'staging', firestore: adapter }
    );
    assert.equal(res.status, 'skipped_disabled_or_invalid');
  }

  assert.equal(isValidMemberInviteTokenValue('tok_ok-123'), true);
  assert.equal(isValidMemberInviteTokenValue('tok/bad'), false);
  assert.equal(reads.length, 0);
  assert.equal(commits.length, 0);
  assert.equal(store.size, 0);
});

test('6 & 8. Materialización no reactiva tokens obsoletos cuando private/owner ya los pausó o rotó; tras materializar token válido el invitado reclama rol staff', async () => {
  const { store, commits, adapter } = createMemoryMaterializeAdapter({
    'complejos/comp_sup/private/owner': {
      complexId: 'comp_sup',
      ownerUid: 'owner-sup',
      memberInviteEnabled: false,
      memberInviteToken: 'tok_legacy_old',
    },
  });

  const supRes = await materializeHistoricalMemberInviteIfNeeded(
    {
      complexId: 'comp_sup',
      currentUserUid: 'owner-sup',
      isOwner: true,
      complexDoc: {
        id: 'comp_sup',
        name: 'Club Pausado',
        ownerUid: 'owner-sup',
        memberInviteEnabled: true,
        memberInviteToken: 'tok_legacy_old',
      },
    },
    { environment: 'staging', firestore: adapter }
  );
  assert.equal(supRes.status, 'skipped_superseded_by_private_owner');
  assert.equal(commits.length, 0);
  assert.equal(store.has('complejos/comp_sup/member_invite_tokens/tok_legacy_old'), false);

  assert.equal(
    isHistoricalInviteSupersededByPrivateOwner(
      { memberInviteEnabled: true, memberInviteToken: 'tok_rotated_new' },
      'tok_legacy_old'
    ),
    true
  );

  // Flujo completo tras materialización legítima: invitado valida y reclama rol staff sin tocar complejos/{cid}
  const activeMat = createMemoryMaterializeAdapter({});
  await materializeHistoricalMemberInviteIfNeeded(
    {
      complexId: 'comp_live_hist',
      currentUserUid: 'owner-live',
      isOwner: true,
      complexDoc: {
        id: 'comp_live_hist',
        name: 'Club Histórico Activo',
        countryCode: 'AR',
        ownerUid: 'owner-live',
        ownerPhone: '+5491100000000',
        memberInviteEnabled: true,
        memberInviteToken: 'tok_live_01',
      },
    },
    { environment: 'staging', firestore: activeMat.adapter }
  );

  const materializedTokenDoc = activeMat.store.get(
    'complejos/comp_live_hist/member_invite_tokens/tok_live_01'
  )!;
  const invHarness = loadInvitationsHarness(
    {
      'complejos/comp_live_hist': {
        id: 'comp_live_hist',
        name: 'Club Histórico Activo',
        ownerUid: 'owner-live',
        ownerEmail: 'privado@club.ar',
        ownerPhone: '+5491100000000',
        clientStatus: 'paused',
        memberInviteEnabled: true,
        memberInviteToken: 'tok_live_01',
      },
      'complejos/comp_live_hist/member_invite_tokens/tok_live_01': materializedTokenDoc,
      'complejos/comp_live_hist/members/uid-existing-mgr': {
        uid: 'uid-existing-mgr',
        email: 'mgr@club.ar',
        role: 'manager',
      },
    },
    { environment: 'staging' }
  );

  const val = await invHarness.invitations.validateSaasInvitation('member-comp_live_hist-tok_live_01');
  assert.equal(val.valid, true);
  assert.equal(val.complexName, 'Club Histórico Activo');
  assert.equal(val.complexCountryCode, 'AR');

  const claimStaff = await invHarness.invitations.claimSaasInvitation(
    'member-comp_live_hist-tok_live_01',
    {
      uid: 'uid-new-staff',
      email: 'staff@club.ar',
      emailVerified: true,
      displayName: 'Mateo Díaz',
    } as any,
    {
      requireVerifiedEmail: true,
      profile: {
        firstName: 'Mateo',
        lastName: 'Díaz',
        email: 'staff@club.ar',
        phone: '+549114445566',
      },
    }
  );
  assert.equal(claimStaff.success, true);
  assert.equal(claimStaff.role, 'staff');

  const claimMgr = await invHarness.invitations.claimSaasInvitation(
    'member-comp_live_hist-tok_live_01',
    {
      uid: 'uid-existing-mgr',
      email: 'mgr@club.ar',
      emailVerified: true,
      displayName: 'Ana Manager',
    } as any,
    {
      requireVerifiedEmail: true,
      profile: {
        firstName: 'Ana',
        lastName: 'Manager',
        email: 'mgr@club.ar',
        phone: '+549116667788',
      },
    }
  );
  assert.equal(claimMgr.role, 'manager');

  assert.equal(
    invHarness.reads.some((r) => r.path === 'complejos/comp_live_hist' || r.path.includes('private/owner')),
    false
  );
});

test('9. Backfill Staging: falla en Producción o sin confirmación, corre dry-run por defecto sin PII y es idempotente al aplicar en mock', async () => {
  await assert.rejects(
    async () =>
      assertStagingBackfillEnvironment({
        environment: 'production',
        projectId: 'crm-jogo-76af9',
        databaseId: '(default)',
      }),
    /Entorno rechazado/i
  );

  await assert.rejects(
    async () =>
      assertStagingBackfillEnvironment({
        environment: 'staging',
        projectId: 'crm-jogo-76af9',
        databaseId: '(default)',
      }),
    /Proyecto rechazado/i
  );

  const mockStore = new Map<string, Record<string, any>>([
    [
      'complejos/comp_bf_needs',
      {
        id: 'comp_bf_needs',
        name: 'Club Backfill 1',
        countryCode: 'AR',
        ownerUid: 'owner-bf-1',
        ownerEmail: 'secreto1@club.com',
        ownerPhone: '+549110001111',
        memberInviteEnabled: true,
        memberInviteToken: 'tok_bf_1',
      },
    ],
    [
      'complejos/comp_bf_ready',
      {
        id: 'comp_bf_ready',
        name: 'Club Ready',
        ownerUid: 'owner-bf-2',
        memberInviteEnabled: true,
        memberInviteToken: 'tok_bf_2',
      },
    ],
    [
      'complejos/comp_bf_ready/member_invite_tokens/tok_bf_2',
      {
        complexId: 'comp_bf_ready',
        token: 'tok_bf_2',
        enabled: true,
        complexName: 'Club Ready',
      },
    ],
    [
      'complejos/comp_bf_ready/private/owner',
      {
        complexId: 'comp_bf_ready',
        ownerUid: 'owner-bf-2',
        ownerEmail: 'ready@club.com',
        memberInviteEnabled: true,
        memberInviteToken: 'tok_bf_2',
      },
    ],
    [
      'complejos/comp_bf_superseded',
      {
        id: 'comp_bf_superseded',
        name: 'Club Superseded',
        ownerUid: 'owner-bf-3',
        memberInviteEnabled: true,
        memberInviteToken: 'tok_old_3',
      },
    ],
    [
      'complejos/comp_bf_superseded/private/owner',
      {
        complexId: 'comp_bf_superseded',
        ownerUid: 'owner-bf-3',
        memberInviteEnabled: false,
        memberInviteToken: 'tok_old_3',
      },
    ],
    [
      'complejos/comp_bf_disabled',
      {
        id: 'comp_bf_disabled',
        name: 'Club Paused',
        memberInviteEnabled: false,
        memberInviteToken: 'tok_disabled_4',
      },
    ],
  ]);

  let writeCalls = 0;
  const adapter: MemberInviteBackfillAdapter = {
    listComplexes: async () =>
      Array.from(mockStore.entries())
        .filter(([k]) => /^complejos\/[^/]+$/.test(k))
        .map(([k, v]) => ({ id: k.split('/')[1], data: structuredClone(v) })),
    getTokenDoc: async (cid, tok) => {
      const d = mockStore.get(`complejos/${cid}/member_invite_tokens/${tok}`);
      return d ? structuredClone(d) : null;
    },
    getPrivateOwnerDoc: async (cid) => {
      const d = mockStore.get(`complejos/${cid}/private/owner`);
      return d ? structuredClone(d) : null;
    },
    commitWrites: async (writes) => {
      writeCalls += 1;
      for (const w of writes) {
        mockStore.set(w.path, { ...(mockStore.get(w.path) || {}), ...structuredClone(w.data) });
      }
    },
    serverTimestamp: () => '__TS__',
  };

  // Dry-run por defecto: 0 escrituras y reporte libre de PII / tokens
  const drySummary = await runHistoricalMemberInviteBackfill(adapter, {
    environmentContext: {
      environment: 'staging',
      projectId: STAGING_BACKFILL_PROJECT_ID,
      databaseId: STAGING_BACKFILL_DATABASE_ID,
    },
  });

  assert.equal(drySummary.dryRun, true);
  assert.equal(drySummary.totalComplexesScanned, 4);
  assert.equal(drySummary.activeHistoricalFound, 3);
  assert.equal(drySummary.needsMaterializationCount, 1);
  assert.equal(drySummary.alreadyMaterializedCount, 1);
  assert.equal(drySummary.skippedSupersededCount, 1);
  assert.equal(drySummary.skippedDisabledOrInvalidCount, 1);
  assert.equal(drySummary.appliedWrites, 0);
  assert.equal(writeCalls, 0);

  const serializedReport = JSON.stringify(drySummary);
  assert.equal(serializedReport.includes('secreto1@club.com'), false);
  assert.equal(serializedReport.includes('+549110001111'), false);
  assert.equal(serializedReport.includes('tok_bf_1'), false);

  // Intento de escritura sin confirmación explícita falla cerrado
  await assert.rejects(
    () =>
      runHistoricalMemberInviteBackfill(adapter, {
        environmentContext: {
          environment: 'staging',
          projectId: STAGING_BACKFILL_PROJECT_ID,
          databaseId: STAGING_BACKFILL_DATABASE_ID,
        },
        dryRun: false,
        applyWrites: true,
        confirmPhrase: 'FRASE_INCORRECTA',
      }),
    /Escritura real bloqueada/i
  );
  assert.equal(writeCalls, 0);

  // Ejecución controlada con confirmación explícita en mock
  const applySummary = await runHistoricalMemberInviteBackfill(adapter, {
    environmentContext: {
      environment: 'staging',
      projectId: STAGING_BACKFILL_PROJECT_ID,
      databaseId: STAGING_BACKFILL_DATABASE_ID,
    },
    dryRun: false,
    applyWrites: true,
    confirmPhrase: STAGING_BACKFILL_CONFIRM_PHRASE,
  });

  assert.equal(applySummary.dryRun, false);
  assert.equal(applySummary.appliedWrites, 2);
  assert.equal(writeCalls, 1);
  assert.equal(
    mockStore.get('complejos/comp_bf_needs/member_invite_tokens/tok_bf_1')?.enabled,
    true
  );
  assert.equal(
    mockStore.get('complejos/comp_bf_needs/private/owner')?.memberInviteToken,
    'tok_bf_1'
  );

  // Re-ejecución es 100% idempotente (0 escrituras adicionales)
  const rerunSummary = await runHistoricalMemberInviteBackfill(adapter, {
    environmentContext: {
      environment: 'staging',
      projectId: STAGING_BACKFILL_PROJECT_ID,
      databaseId: STAGING_BACKFILL_DATABASE_ID,
    },
    dryRun: false,
    applyWrites: true,
    confirmPhrase: STAGING_BACKFILL_CONFIRM_PHRASE,
  });
  assert.equal(rerunSummary.needsMaterializationCount, 0);
  assert.equal(rerunSummary.alreadyMaterializedCount, 2);
  assert.equal(rerunSummary.appliedWrites, 0);
  assert.equal(writeCalls, 1);
});

test('10. Producción conserva comportamiento intacto sin depender de member_invite_tokens ni private/owner', async () => {
  const prodMat = await materializeHistoricalMemberInviteIfNeeded(
    {
      complexId: 'comp_prod',
      currentUserUid: 'owner-prod',
      isOwner: true,
      complexDoc: {
        memberInviteEnabled: true,
        memberInviteToken: 'tok_prod_1',
      },
    },
    { environment: 'production' }
  );
  assert.equal(prodMat.status, 'skipped_environment');

  const prodHarness = loadInvitationsHarness(
    {
      'complejos/comp_prod': {
        id: 'comp_prod',
        name: 'Club Producción',
        ownerUid: 'owner-prod',
        clientStatus: 'active',
        memberInviteEnabled: true,
        memberInviteToken: 'tok_prod_1',
      },
    },
    { environment: 'production' }
  );

  const val = await prodHarness.invitations.validateSaasInvitation('member-comp_prod-tok_prod_1');
  assert.equal(val.valid, true);
  assert.equal(val.complexName, 'Club Producción');
  assert.equal(prodHarness.reads[0].path, 'complejos/comp_prod');

  const claim = await prodHarness.invitations.claimSaasInvitation(
    'member-comp_prod-tok_prod_1',
    {
      uid: 'uid-emp-prod',
      email: 'emp.prod@club.com',
      emailVerified: true,
      displayName: 'Empleado Prod',
    } as any,
    {
      requireVerifiedEmail: true,
      profile: {
        firstName: 'Empleado',
        lastName: 'Prod',
        email: 'emp.prod@club.com',
        phone: '+5491155556666',
      },
    }
  );
  assert.equal(claim.success, true);
  assert.equal(claim.role, 'staff');
});

test('11. Integración UI y reglas: InviteView muestra error controlado en not_found, FirebaseContext cablea materialización y firestore.rules permanece intacta', async () => {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
    url: 'https://staging.jogo.app/invite/member-comp_hist-tok_missing',
  });
  (globalThis as any).window = dom.window;
  (globalThis as any).document = dom.window.document;
  (globalThis as any).HTMLElement = dom.window.HTMLElement;
  (globalThis as any).localStorage = dom.window.localStorage;
  (globalThis as any).sessionStorage = dom.window.sessionStorage;
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
  resetAuthActionCacheForTests();
  resetRedirectConsumptionCacheForTests();

  const { createRoot } = await import('react-dom/client');
  const { InviteView } = await import('../src/components/InviteView');

  const container = dom.window.document.createElement('div');
  dom.window.document.body.appendChild(container);
  const root: Root = createRoot(container);

  await act(async () => {
    root.render(
      React.createElement(InviteView, {
        token: 'member-comp_hist-tok_missing',
        isStagingOverride: true,
        firebaseOverride: {
          user: {
            uid: 'uid-tester-invite',
            email: 'tester@club.uy',
            emailVerified: true,
            providerData: [{ providerId: 'password' }],
          } as any,
          environmentAccessStatus: 'authorized',
        },
        validateFnOverride: async () => ({
          valid: false,
          reason: 'not_found' as const,
          complexId: 'comp_hist',
          isMemberInvite: true,
          errorMessage:
            'Este enlace de invitación aún no está sincronizado o ya no es válido. Pedile al propietario del complejo que abra su panel en Jogo o te envíe un enlace nuevo.',
        }),
        onNavigateHome: () => {},
        onSuccess: () => {},
      })
    );
  });

  assert.match(container.textContent || '', /aún no está sincronizado/i);
  await act(async () => {
    root.unmount();
  });
  dom.window.close();

  const fbCtxSource = fs.readFileSync(
    path.join(ROOT_DIR, 'src', 'components', 'FirebaseContext.tsx'),
    'utf8'
  );
  assert.equal(fbCtxSource.includes('materializeHistoricalMemberInviteIfNeeded'), true);
  assert.equal(fbCtxSource.includes('resetHistoricalInviteMaterializationCache'), true);

  const stagingRules = fs.readFileSync(path.join(ROOT_DIR, 'firestore.staging.rules'), 'utf8');
  const prodRules = fs.readFileSync(path.join(ROOT_DIR, 'firestore.rules'), 'utf8');
  assert.equal(
    stagingRules.includes('resource.data.memberInviteEnabled == true'),
    false,
    'firestore.staging.rules no debe reabrir lectura en complejos/{cid}'
  );
  assert.equal(prodRules.includes('member_invite_tokens'), false);
});
