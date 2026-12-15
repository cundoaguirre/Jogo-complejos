import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  evaluateEnvironmentAccessDocument,
} from '../src/lib/environmentAccess';
import { resolveAppBranding } from '../src/lib/appBranding';
import { isComplexCommerciallyAuthorized } from '../src/lib/invitations';
import { evaluateBillingNoticeState } from '../src/lib/weeklyBilling';
import {
  getActiveSessionUid,
  getSessionGeneration,
  isSessionGenerationCurrent,
  resetClientSessionState,
  resetSharedDataStoresForTests,
  sharedEntityStore,
  sharedQueryPageStore,
  syncAuthenticatedSessionUid,
} from '../src/shared/data';
import {
  ensureStagingSandboxComplex,
  isAuthActionRoute,
  isStagingSandboxAutoProvisionRoute,
  shouldAutoProvisionStagingSandbox,
  type StagingSandboxTxLike,
} from '../src/lib/stagingSandbox';
import { resolvePostAuthEntryRoute } from '../src/lib/authEntryResolution';
import {
  applyEmailVerificationActionCode,
  confirmPasswordResetAction,
  resetAuthActionCacheForTests,
  verifyPasswordResetActionCode,
} from '../src/lib/authService';

const ROOT_DIR = path.resolve(import.meta.dirname, '..');

test('1. Cuenta autorizada en Staging accede como tester o admin con email verificado', () => {
  const testerEval = evaluateEnvironmentAccessDocument({
    environment: 'staging',
    user: {
      uid: 'uid-tester-01',
      email: 'Tester.One@Gmail.com',
      emailVerified: true,
    },
    docExists: true,
    docData: {
      uid: 'uid-tester-01',
      email: 'tester.one@gmail.com',
      enabled: true,
      role: 'tester',
    },
  });

  assert.equal(testerEval.status, 'authorized');
  assert.equal(testerEval.reason, null);
  assert.equal(testerEval.isEnvironmentAdmin, false);
  assert.equal(testerEval.testerRecord?.role, 'tester');

  const adminEval = evaluateEnvironmentAccessDocument({
    environment: 'staging',
    user: {
      uid: 'uid-admin-01',
      email: 'admin.staging@gmail.com',
      emailVerified: true,
    },
    docExists: true,
    docData: {
      uid: 'uid-admin-01',
      email: 'admin.staging@gmail.com',
      enabled: true,
      role: 'admin',
    },
  });

  assert.equal(adminEval.status, 'authorized');
  assert.equal(adminEval.reason, null);
  assert.equal(adminEval.isEnvironmentAdmin, true);
  assert.equal(adminEval.testerRecord?.role, 'admin');
});

test('2. Cuenta Google no autorizada (inexistente, no verificada o correo distinto) queda bloqueada sin acceso', () => {
  const notRegistered = evaluateEnvironmentAccessDocument({
    environment: 'staging',
    user: {
      uid: 'uid-unauth-01',
      email: 'unknown@gmail.com',
      emailVerified: true,
    },
    docExists: false,
    docData: null,
  });
  assert.equal(notRegistered.status, 'denied');
  assert.equal(notRegistered.reason, 'not_registered');
  assert.equal(notRegistered.isEnvironmentAdmin, false);

  const unverified = evaluateEnvironmentAccessDocument({
    environment: 'staging',
    user: {
      uid: 'uid-unverified',
      email: 'unverified@gmail.com',
      emailVerified: false,
    },
    docExists: true,
    docData: {
      uid: 'uid-unverified',
      email: 'unverified@gmail.com',
      enabled: true,
      role: 'tester',
    },
  });
  assert.equal(unverified.status, 'denied');
  assert.equal(unverified.reason, 'email_unverified');

  const emailMismatch = evaluateEnvironmentAccessDocument({
    environment: 'staging',
    user: {
      uid: 'uid-mismatch',
      email: 'attacker@gmail.com',
      emailVerified: true,
    },
    docExists: true,
    docData: {
      uid: 'uid-mismatch',
      email: 'expected@gmail.com',
      enabled: true,
      role: 'tester',
    },
  });
  assert.equal(emailMismatch.status, 'denied');
  assert.equal(emailMismatch.reason, 'email_mismatch');
});

test('3. Cuenta revocada (enabled: false) pierde acceso inmediatamente', () => {
  const activeFirst = evaluateEnvironmentAccessDocument({
    environment: 'staging',
    user: {
      uid: 'uid-revocable',
      email: 'qa@gmail.com',
      emailVerified: true,
    },
    docExists: true,
    docData: {
      uid: 'uid-revocable',
      email: 'qa@gmail.com',
      enabled: true,
      role: 'admin',
    },
  });
  assert.equal(activeFirst.status, 'authorized');
  assert.equal(activeFirst.isEnvironmentAdmin, true);

  const afterRevoke = evaluateEnvironmentAccessDocument({
    environment: 'staging',
    user: {
      uid: 'uid-revocable',
      email: 'qa@gmail.com',
      emailVerified: true,
    },
    docExists: true,
    docData: {
      uid: 'uid-revocable',
      email: 'qa@gmail.com',
      enabled: false,
      role: 'admin',
    },
  });
  assert.equal(afterRevoke.status, 'denied');
  assert.equal(afterRevoke.reason, 'revoked');
  assert.equal(afterRevoke.isEnvironmentAdmin, false);
});

test('4. Cuenta autorizada en Staging no es bloqueada por deuda, trial vencido ni estados ERP', () => {
  const expiredTrialComplex = {
    id: 'complex-test',
    clientStatus: 'paused',
    isSaaSBlockedByDebt: true,
    trialEndsAt: new Date('2020-01-01T00:00:00Z'),
  };

  assert.equal(
    isComplexCommerciallyAuthorized(expiredTrialComplex, Date.now(), 'staging'),
    true
  );
  assert.equal(
    isComplexCommerciallyAuthorized({ clientStatus: 'inactive' }, Date.now(), 'staging'),
    true
  );
  assert.equal(
    isComplexCommerciallyAuthorized(expiredTrialComplex, Date.now(), 'production'),
    false
  );

  const stagingBilling = evaluateBillingNoticeState(
    'complex-test',
    expiredTrialComplex,
    [
      {
        id: 'obl-overdue',
        complexId: 'complex-test',
        startDateStr: '2025-01-06',
        endDateStr: '2025-01-12',
        dueDateStr: '2025-01-13',
        originalAmountDue: 50000,
        amountPaid: 0,
        remainingBalance: 50000,
        daysAfterDue: 30,
        status: 'overdue',
      } as any,
    ],
    new Date('2026-01-01T00:00:00Z'),
    [],
    'staging'
  );

  assert.equal(stagingBilling.isBlockedByDebt, false);
  assert.equal(stagingBilling.type, null);
  assert.equal(stagingBilling.totalDebt, 0);
  assert.equal(stagingBilling.unpaidObligations.length, 0);
});

test('5 & 6. Cierre de sesión y cambio de cuenta limpian cachés, queries e invalidan generaciones previas', () => {
  resetSharedDataStoresForTests();

  const startSync = syncAuthenticatedSessionUid('uid-account-A');
  assert.equal(startSync.currentUid, 'uid-account-A');
  const genA = getSessionGeneration();

  sharedEntityStore.upsertEntity({
    complexId: 'complex-a',
    collection: 'clients',
    documentId: 'client-1',
    data: { id: 'client-1', complexId: 'complex-a', name: 'Jugador A' },
    fidelity: 'raw',
    provenance: 'manual_seed',
  });
  sharedQueryPageStore.setCompleteResult({
    descriptor: {
      collection: 'clients',
      complexId: 'complex-a',
      filters: { scope: 'test' },
      pageSize: 20,
    },
    docIds: ['client-1'],
    coverage: { kind: 'paged_list' },
  });

  // Cambio de cuenta A -> B limpia automáticamente caché e invalida genA
  const switchSync = syncAuthenticatedSessionUid('uid-account-B');
  assert.equal(switchSync.resetPerformed, true);
  assert.equal(getActiveSessionUid(), 'uid-account-B');
  assert.equal(isSessionGenerationCurrent(genA), false);
  assert.equal(
    sharedEntityStore.getEntityEntry('complex-a', 'clients', 'client-1'),
    null
  );
  assert.equal(sharedQueryPageStore.getStats().totalQueries, 0);

  // Logout limpia stores y sesión activa
  const genB = getSessionGeneration();
  resetClientSessionState('logout');
  assert.equal(getActiveSessionUid(), null);
  assert.equal(isSessionGenerationCurrent(genB), false);
  assert.equal(sharedQueryPageStore.getStats().totalQueries, 0);
});

test('7. Identidad visual y aislamiento respecto a Producción permanecen intactos', () => {
  const stagingBranding = resolveAppBranding('staging');
  const prodBranding = resolveAppBranding('production');

  assert.equal(stagingBranding.isStaging, true);
  assert.equal(stagingBranding.appName, 'Jogo Test');
  assert.equal(stagingBranding.shortName, 'Jogo Test');
  assert.equal(stagingBranding.environmentBadge, null);
  assert.equal(stagingBranding.loginLogoSrc, '/Logo-jogo-blanco.jpg');
  assert.equal(stagingBranding.squareLogoSrc, '/Logo-jogo-blanco.jpg');

  assert.equal(prodBranding.isStaging, false);
  assert.equal(prodBranding.appName, 'Jogo');
  assert.equal(prodBranding.shortName, 'Jogo');
  assert.equal(prodBranding.squareLogoSrc, '/Logo-jogo-verde.jpg');

  // El logo de Staging debe renderizarse limpio sin etiquetas "Jogo Test" ni "Staging" adheridas
  const landingSrc = fs.readFileSync(path.join(ROOT_DIR, 'src', 'components', 'LandingAuthView.tsx'), 'utf8');
  assert.equal(landingSrc.includes('alt="Jogo"'), true);
  const landingWhiteCardMatch = landingSrc.match(/loginLogoHasWhiteCard\s*\?\s*\(([\s\S]*?)\)\s*:\s*\(/);
  assert.ok(landingWhiteCardMatch, 'Debe existir el bloque condicional de logo con tarjeta blanca');
  assert.equal(landingWhiteCardMatch[1].includes('APP_BRANDING.appName'), false);
  assert.equal(landingWhiteCardMatch[1].includes('Jogo Test'), false);

  const accessDeniedSrc = fs.readFileSync(path.join(ROOT_DIR, 'src', 'components', 'AccessDeniedView.tsx'), 'utf8');
  const accessHeaderMatch = accessDeniedSrc.match(/<header[\s\S]*?<\/header>/);
  assert.ok(accessHeaderMatch, 'Debe existir el header de AccessDeniedView');
  assert.equal(accessHeaderMatch[0].includes('APP_BRANDING.appName'), false);
  assert.equal(accessHeaderMatch[0].includes('Jogo Test'), false);

  const inviteSrc = fs.readFileSync(path.join(ROOT_DIR, 'src', 'components', 'InviteView.tsx'), 'utf8');
  const inviteWhiteCardMatch = inviteSrc.match(/loginLogoHasWhiteCard\s*\?\s*\(([\s\S]*?)\)\s*:\s*\(/);
  assert.ok(inviteWhiteCardMatch, 'Debe existir el bloque condicional de logo en InviteView');
  assert.equal(inviteWhiteCardMatch[1].includes('APP_BRANDING.appName'), false);
  assert.equal(inviteWhiteCardMatch[1].includes('Jogo Test'), false);

  const sandboxSrc = fs.readFileSync(path.join(ROOT_DIR, 'src', 'lib', 'stagingSandbox.ts'), 'utf8');
  assert.equal(sandboxSrc.includes('staging-sandbox-'), true);
  assert.equal(sandboxSrc.includes("role: 'owner'"), true);

  // Firebase.json y firestore.rules productivos siguen apuntando intactos a Producción
  const firebaseJson = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, 'firebase.json'), 'utf8'));
  const stagingEntry = firebaseJson.firestore.find((entry: any) => entry.target === 'staging');
  const prodEntry = firebaseJson.firestore.find((entry: any) => entry.target === 'production');
  assert.equal(stagingEntry?.rules, 'firestore.staging.rules');
  assert.equal(prodEntry?.rules, 'firestore.rules');

  const prodRules = fs.readFileSync(path.join(ROOT_DIR, 'firestore.rules'), 'utf8');
  assert.equal(prodRules.includes('staging_testers'), false);
});

test('8. Auditoría estática de firestore.staging.rules y gating previo en cliente', () => {
  const stagingRules = fs.readFileSync(path.join(ROOT_DIR, 'firestore.staging.rules'), 'utf8');

  // Cero correos hardcodeados en reglas de Staging
  assert.equal(stagingRules.includes('SUPER_ADMIN_EMAILS'), false);
  assert.equal(stagingRules.includes('@gmail.com'), false);

  // Sin reglas permisivas públicas de Producción en Staging
  assert.equal(/allow\s+(?:read|get|list|write)\s*:\s*if\s+true\s*;/.test(stagingRules), false);

  // Colección staging_testers presente y controlada por isStagingAdmin()
  assert.equal(stagingRules.includes('match /staging_testers/{testerUid}'), true);
  assert.equal(stagingRules.includes('isAuthorizedStagingTester()'), true);
  assert.equal(stagingRules.includes('isStagingAdmin()'), true);

  // Colecciones exclusivas ERP bloqueadas explícitamente
  for (const erpCol of ['admins', 'crm_users', 'activities', 'business_payments', 'jogo_crm', 'funnel_analytics', 'payment_transactions']) {
    assert.equal(
      stagingRules.includes(`match /${erpCol}/`),
      true,
      `Falta bloqueo explícito de colección ERP /${erpCol} en firestore.staging.rules`
    );
  }

  // FirebaseContext y App.tsx deben bloquear listeners y rutas antes de confirmar environmentAccessStatus
  const ctxSrc = fs.readFileSync(path.join(ROOT_DIR, 'src', 'components', 'FirebaseContext.tsx'), 'utf8');
  assert.equal(ctxSrc.includes('subscribeEnvironmentAccess'), true);
  assert.equal(ctxSrc.includes('if (!isEnvironmentAuthorized)'), true);
  assert.equal(ctxSrc.includes("environmentAccessStatus === 'authorized'"), true);

  const appSrc = fs.readFileSync(path.join(ROOT_DIR, 'src', 'App.tsx'), 'utf8');
  assert.equal(appSrc.includes("APP_BRANDING.isStaging && user && environmentAccessStatus !== 'authorized'"), true);
});

function createSandboxAdapterSpy() {
  const store = new Map<string, Record<string, any>>();
  let txCount = 0;
  const writes: Array<{ kind: 'set' | 'update'; path: string }> = [];

  const firestore = {
    docRef: (...segments: string[]) => ({ path: segments.join('/') }),
    runTransaction: async <T>(fn: (tx: StagingSandboxTxLike) => Promise<T>): Promise<T> => {
      txCount += 1;
      const tx: StagingSandboxTxLike = {
        get: async (ref: { path: string }) => ({
          exists: () => store.has(ref.path),
          data: () => store.get(ref.path),
        }),
        set: (ref: { path: string }, data: Record<string, any>) => {
          writes.push({ kind: 'set', path: ref.path });
          store.set(ref.path, data);
        },
        update: (ref: { path: string }, data: Record<string, any>) => {
          writes.push({ kind: 'update', path: ref.path });
          store.set(ref.path, { ...(store.get(ref.path) || {}), ...data });
        },
      };
      return fn(tx);
    },
    serverTimestamp: () => 'SERVER_TIMESTAMP',
  };

  return {
    firestore,
    store,
    getTxCount: () => txCount,
    getWrites: () => writes,
  };
}

test('9. /auth/action y /__/auth/action no disparan provisión automática de sandbox ni escriben en Firestore', async () => {
  const mockUser = {
    uid: 'uid-auth-action-tester',
    email: 'tester@complejo.com',
    displayName: 'Tester Action',
    photoURL: null,
  };

  const excludedRoutes = [
    { pathname: '/auth/action', search: '' },
    { pathname: '/auth/action/', search: '' },
    { pathname: '/Auth/Action', search: '?mode=verifyEmail&oobCode=CODE-1' },
    { pathname: '/__/auth/action', search: '' },
    { pathname: '/__/auth/action/', search: '' },
    { pathname: '/__/auth/action', search: '?mode=resetPassword&oobCode=CODE-2' },
    { pathname: '/invite/token-xyz', search: '' },
    { pathname: '/onboarding', search: '' },
    { pathname: '/', search: '?onboarding=1' },
  ];

  for (const route of excludedRoutes) {
    assert.equal(
      isStagingSandboxAutoProvisionRoute(route.pathname, route.search),
      false,
      `Ruta excluida debe bloquear auto-provisión: ${route.pathname}${route.search}`
    );
    assert.equal(
      shouldAutoProvisionStagingSandbox({
        environment: 'staging',
        pathname: route.pathname,
        search: route.search,
      }),
      false
    );

    const spy = createSandboxAdapterSpy();
    const res = await ensureStagingSandboxComplex(mockUser, {
      pathname: route.pathname,
      search: route.search,
      firestore: spy.firestore,
    });
    assert.equal(res.created, false);
    assert.equal(spy.getTxCount(), 0, `No debe iniciar transacción en ${route.pathname}${route.search}`);
    assert.equal(spy.getWrites().length, 0);
  }
});

test('10. Verificar correo y recuperar contraseña (en /auth/action, /__/auth/action o raíz) no crean sandbox', async () => {
  resetAuthActionCacheForTests();
  const mockUser = {
    uid: 'uid-verify-reset-01',
    email: 'owner@complejo.com',
    displayName: 'Owner Test',
    photoURL: null,
  };

  // A. Verificación de correo en /auth/action, /__/auth/action y /?mode=verifyEmail
  for (const route of [
    { pathname: '/auth/action', search: '?mode=verifyEmail&oobCode=VERIFY-ABC' },
    { pathname: '/__/auth/action', search: '?mode=verifyEmail&oobCode=VERIFY-ABC' },
    { pathname: '/', search: '?mode=verifyEmail&oobCode=VERIFY-ABC' },
  ]) {
    assert.equal(isAuthActionRoute(route.pathname, route.search), true);
    assert.equal(
      shouldAutoProvisionStagingSandbox({
        environment: 'staging',
        pathname: route.pathname,
        search: route.search,
      }),
      false
    );

    const spy = createSandboxAdapterSpy();
    const sandboxRes = await ensureStagingSandboxComplex(mockUser, {
      pathname: route.pathname,
      search: route.search,
      firestore: spy.firestore,
    });
    assert.equal(sandboxRes.created, false);
    assert.equal(spy.getTxCount(), 0);
  }

  const verifyOutcome = await applyEmailVerificationActionCode('VERIFY-ABC', {
    auth: { currentUser: mockUser as any } as any,
    applyActionCodeFn: (async () => {}) as any,
    reloadFn: (async () => {}) as any,
  });
  assert.deepEqual(verifyOutcome, { status: 'verified' });

  // Tras replaceState a '/auth/action' sin query, sigue excluido de sandbox
  assert.equal(
    shouldAutoProvisionStagingSandbox({
      environment: 'staging',
      pathname: '/auth/action',
      search: '',
    }),
    false
  );

  // B. Recuperación de contraseña en /auth/action, /__/auth/action y /?mode=resetPassword
  for (const route of [
    { pathname: '/auth/action', search: '?mode=resetPassword&oobCode=RESET-XYZ' },
    { pathname: '/__/auth/action', search: '?mode=resetPassword&oobCode=RESET-XYZ' },
    { pathname: '/', search: '?mode=resetPassword&oobCode=RESET-XYZ' },
    { pathname: '/', search: '?mode=resetPassword' },
  ]) {
    assert.equal(isAuthActionRoute(route.pathname, route.search), true);
    assert.equal(
      shouldAutoProvisionStagingSandbox({
        environment: 'staging',
        pathname: route.pathname,
        search: route.search,
      }),
      false
    );

    const spy = createSandboxAdapterSpy();
    const sandboxRes = await ensureStagingSandboxComplex(mockUser, {
      pathname: route.pathname,
      search: route.search,
      firestore: spy.firestore,
    });
    assert.equal(sandboxRes.created, false);
    assert.equal(spy.getTxCount(), 0);
  }

  const resetCheck = await verifyPasswordResetActionCode('RESET-XYZ', {
    auth: {} as any,
    verifyPasswordResetCodeFn: (async () => 'owner@complejo.com') as any,
  });
  assert.deepEqual(resetCheck, { status: 'valid', email: 'owner@complejo.com' });

  const resetConfirm = await confirmPasswordResetAction(
    { oobCode: 'RESET-XYZ', password: 'Password123', confirmPassword: 'Password123' },
    {
      auth: {} as any,
      confirmPasswordResetFn: (async () => {}) as any,
    }
  );
  assert.deepEqual(resetConfirm, { status: 'confirmed' });
});

test('11. Rutas normales en Staging conservan provisión de sandbox, Producción nunca la habilita y onboarding self-service sigue intacto', async () => {
  const mockUser = {
    uid: 'uid-normal-tester',
    email: 'normal@complejo.com',
    displayName: 'Tester Normal',
    photoURL: null,
  };

  for (const route of [
    { pathname: '/', search: '' },
    { pathname: '/', search: '?tab=schedule' },
    { pathname: '/agenda', search: '' },
    { pathname: '/', search: '?mode=other' },
  ]) {
    assert.equal(isAuthActionRoute(route.pathname, route.search), false);
    assert.equal(
      shouldAutoProvisionStagingSandbox({
        environment: 'staging',
        pathname: route.pathname,
        search: route.search,
      }),
      true
    );
    assert.equal(
      shouldAutoProvisionStagingSandbox({
        environment: 'production',
        pathname: route.pathname,
        search: route.search,
      }),
      false
    );
  }

  const spy = createSandboxAdapterSpy();
  const createdRes = await ensureStagingSandboxComplex(mockUser, {
    pathname: '/',
    search: '',
    firestore: spy.firestore,
  });
  assert.equal(createdRes.complexId, 'staging-sandbox-uid-normal-tester');
  assert.equal(createdRes.created, true);
  assert.equal(spy.getTxCount(), 1);
  assert.equal(spy.store.has('complejos/staging-sandbox-uid-normal-tester'), true);
  assert.equal(
    spy.store.has('complejos/staging-sandbox-uid-normal-tester/members/uid-normal-tester'),
    true
  );
  assert.equal(spy.store.has('collaborators/uid-normal-tester'), true);

  // Onboarding self-service sigue resolviendo hacia 'onboarding' en Staging y Producción
  assert.equal(
    resolvePostAuthEntryRoute({
      environment: 'staging',
      isAuthenticated: true,
      environmentAccessStatus: 'authorized',
      loading: false,
      hasAccess: false,
      activeComplexId: null,
      collaboratorData: null,
      expiredTrialComplex: null,
      entryIntent: 'register',
      isOnboardingRoute: true,
      hasPendingOnboardingSubmission: true,
    }),
    'onboarding'
  );
});

test('12. FirebaseContext delega los tres puntos de provisión de sandbox a shouldAutoProvisionStagingSandbox sin alterar cleanupRevokedMemberships', () => {
  const ctxSrc = fs.readFileSync(path.join(ROOT_DIR, 'src', 'components', 'FirebaseContext.tsx'), 'utf8');
  const guardMatches = ctxSrc.match(/shouldAutoProvisionStagingSandbox\(\{\s*environment:\s*FIREBASE_ENVIRONMENT\s*\}\)/g) || [];
  assert.equal(guardMatches.length, 3, 'Los 3 puntos de bootstrap de sandbox deben usar shouldAutoProvisionStagingSandbox');
  assert.equal(ctxSrc.includes('if (revokedComplexIds.length > 0 && !isInviteRoute)'), true);
});

