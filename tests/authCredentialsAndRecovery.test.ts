import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import type { User as FirebaseUser } from 'firebase/auth';
import {
  classifyUserAuthProvider,
  isEmailVerificationPending,
  mapFirebaseAuthError,
  parseAuthActionParams,
  validateEmailPasswordLogin,
  validateEmailPasswordRegistration,
  validatePasswordResetConfirmation,
  validatePasswordResetEmail,
} from '../src/lib/authValidation';
import {
  applyEmailVerificationActionCode,
  buildAuthActionCodeSettings,
  buildPasswordResetActionCodeSettings,
  confirmPasswordResetAction,
  consumeGoogleRedirectResult,
  GOOGLE_REDIRECT_STATE_KEY,
  loginWithEmailAndPassword,
  refreshEmailVerificationStatus,
  registerWithEmailAndPassword,
  requestPasswordReset,
  resendVerificationEmail,
  resetAuthActionCacheForTests,
  signInWithGoogleWithFallback,
  signOutCurrentUser,
  verifyPasswordResetActionCode,
  type AuthServiceDependencies,
  type StorageLike,
} from '../src/lib/authService';
import {
  verifyOnboardingIdentityMatchesDeclaredEmail,
} from '../src/lib/complexOnboarding';
import {
  clearOnboardingDraft,
  clearPendingOnboardingAuthFlags,
  hasPendingOnboardingAuthSubmission,
  loadOnboardingDraft,
  saveOnboardingDraft,
} from '../src/lib/onboardingDraftStorage';
import { evaluateEnvironmentAccessDocument } from '../src/lib/environmentAccess';
import { resolvePostAuthEntryRoute } from '../src/lib/authEntryResolution';

const ROOT_DIR = path.resolve(import.meta.dirname, '..');

function createMemoryStorage(): StorageLike {
  const map = new Map<string, string>();
  return {
    getItem: (key) => map.get(key) ?? null,
    setItem: (key, value) => {
      map.set(key, value);
    },
    removeItem: (key) => {
      map.delete(key);
    },
  };
}

function createFakeUser(overrides: Partial<FirebaseUser> & { emailVerified?: boolean } = {}): FirebaseUser {
  return {
    uid: 'uid-test-1',
    email: 'owner@complejo.com',
    displayName: 'Facundo Test',
    photoURL: null,
    emailVerified: false,
    providerData: [{ providerId: 'password' } as any],
    getIdToken: async () => 'fake-token',
    ...overrides,
  } as unknown as FirebaseUser;
}

function createMockDeps(
  overrides: Partial<AuthServiceDependencies> = {}
): {
  deps: Partial<AuthServiceDependencies>;
  storage: StorageLike;
  calls: string[];
  mockAuth: any;
} {
  const storage = overrides.storage ?? createMemoryStorage();
  const calls: string[] = [];
  const mockAuth: any = overrides.auth ?? {
    currentUser: null,
    languageCode: null,
  };
  const mockProvider: any = overrides.googleProvider ?? {
    setCustomParameters: (p: any) => calls.push(`setCustomParameters:${JSON.stringify(p)}`),
  };

  const deps: Partial<AuthServiceDependencies> = {
    auth: mockAuth,
    googleProvider: mockProvider,
    storage,
    isIframe: () => false,
    nowMs: () => 1_700_000_000_000,
    signInWithPopupFn: (async () => {
      calls.push('signInWithPopup');
      const user = createFakeUser({
        emailVerified: true,
        providerData: [{ providerId: 'google.com' } as any],
      });
      mockAuth.currentUser = user;
      return { user } as any;
    }) as any,
    signInWithRedirectFn: (async () => {
      calls.push('signInWithRedirect');
    }) as any,
    getRedirectResultFn: (async () => {
      calls.push('getRedirectResult');
      return null;
    }) as any,
    createUserWithEmailAndPasswordFn: (async (_auth: any, email: string) => {
      calls.push(`createUser:${email}`);
      const user = createFakeUser({ email, emailVerified: false, displayName: '' });
      mockAuth.currentUser = user;
      return { user } as any;
    }) as any,
    signInWithEmailAndPasswordFn: (async (_auth: any, email: string) => {
      calls.push(`signInEmail:${email}`);
      const user = createFakeUser({ email, emailVerified: true });
      mockAuth.currentUser = user;
      return { user } as any;
    }) as any,
    sendPasswordResetEmailFn: (async (_auth: any, email: string, settings?: any) => {
      calls.push(`sendReset:${email}:${settings?.url || 'none'}`);
    }) as any,
    verifyPasswordResetCodeFn: (async (_auth: any, code: string) => {
      calls.push(`verifyReset:${code}`);
      return 'owner@complejo.com';
    }) as any,
    confirmPasswordResetFn: (async (_auth: any, code: string) => {
      calls.push(`confirmReset:${code}`);
    }) as any,
    applyActionCodeFn: (async (_auth: any, code: string) => {
      calls.push(`applyAction:${code}`);
    }) as any,
    sendEmailVerificationFn: (async (u: any) => {
      calls.push(`sendVerification:${u?.email}`);
    }) as any,
    updateProfileFn: (async (u: any, data: any) => {
      calls.push(`updateProfile:${data?.displayName}`);
      u.displayName = data?.displayName;
    }) as any,
    reloadFn: (async () => {
      calls.push('reload');
    }) as any,
    signOutFn: (async () => {
      calls.push('signOut');
      mockAuth.currentUser = null;
    }) as any,
    getActionOrigin: () => 'https://jogo-complejos-staging.web.app',
    ...overrides,
  };

  return { deps, storage, calls, mockAuth };
}

test('1. Validaciones de registro, login y recuperación de contraseña', () => {
  const weak = validateEmailPasswordRegistration({
    email: 'dueño@complejo.com',
    password: 'abc',
    confirmPassword: 'abc',
  });
  assert.ok(weak.password?.includes('8 caracteres'));

  const noDigits = validateEmailPasswordRegistration({
    email: 'owner@complejo.com',
    password: 'abcdefgh',
    confirmPassword: 'abcdefgh',
  });
  assert.ok(noDigits.password?.includes('letra y un número'));

  const mismatch = validateEmailPasswordRegistration({
    email: 'owner@complejo.com',
    password: 'Password123',
    confirmPassword: 'Password124',
  });
  assert.equal(mismatch.confirmPassword, 'Las contraseñas no coinciden.');

  const emailDiff = validateEmailPasswordRegistration({
    email: 'otro@complejo.com',
    password: 'Password123',
    confirmPassword: 'Password123',
    expectedEmail: 'owner@complejo.com',
  });
  assert.ok(emailDiff.email?.includes('owner@complejo.com'));

  const validReg = validateEmailPasswordRegistration({
    email: 'Owner@Complejo.com',
    password: 'Password123',
    confirmPassword: 'Password123',
    expectedEmail: 'owner@complejo.com',
  });
  assert.deepEqual(validReg, {});

  const badLogin = validateEmailPasswordLogin({ email: 'invalido', password: '' });
  assert.ok(badLogin.email);
  assert.ok(badLogin.password);

  assert.ok(validatePasswordResetEmail('sin-arroba'));
  assert.equal(validatePasswordResetEmail('user@domain.com'), undefined);
});

test('2. Mapeo amigable de errores Firebase sin filtrar mensajes crudos ni enumerar correos', () => {
  const wrongPass = mapFirebaseAuthError({ code: 'auth/wrong-password' });
  const notFound = mapFirebaseAuthError({ code: 'auth/user-not-found' });
  const invalidCred = mapFirebaseAuthError({ code: 'auth/invalid-credential' });

  // No diferencia user-not-found vs wrong-password en login
  assert.equal(wrongPass.message, notFound.message);
  assert.equal(notFound.message, invalidCred.message);

  assert.equal(mapFirebaseAuthError({ code: 'auth/email-already-in-use' }).category, 'email_in_use');
  assert.equal(mapFirebaseAuthError({ code: 'auth/weak-password' }).category, 'weak_password');
  assert.equal(mapFirebaseAuthError({ code: 'auth/too-many-requests' }).category, 'too_many_requests');
  assert.equal(mapFirebaseAuthError({ code: 'auth/network-request-failed' }).category, 'network');
  assert.equal(mapFirebaseAuthError({ code: 'auth/popup-closed-by-user' }).category, 'popup_closed');
  assert.equal(mapFirebaseAuthError({ code: 'auth/popup-blocked' }).category, 'popup_blocked');
  assert.equal(mapFirebaseAuthError({ code: 'auth/unauthorized-domain' }).category, 'unauthorized_domain');
  assert.equal(mapFirebaseAuthError({ code: 'auth/user-disabled' }).category, 'user_disabled');
  assert.equal(mapFirebaseAuthError({ code: 'auth/operation-not-allowed' }).category, 'operation_not_allowed');
});

test('3. Registro con correo y contraseña crea usuario, actualiza displayName y exige verificación previa', async () => {
  const { deps, calls } = createMockDeps();

  const res = await registerWithEmailAndPassword(
    {
      email: '  NuevoOwner@Complejo.com  ',
      password: 'Password123',
      confirmPassword: 'Password123',
      expectedEmail: 'nuevoowner@complejo.com',
      displayName: 'Juan Pérez',
    },
    deps
  );

  assert.equal(res.status, 'verification_pending');
  if (res.status === 'verification_pending') {
    assert.equal(res.verificationEmailSent, true);
    assert.equal(res.user.email, 'nuevoowner@complejo.com');
    assert.equal(res.user.displayName, 'Juan Pérez');
    assert.equal(isEmailVerificationPending(res.user), true);
    assert.equal(classifyUserAuthProvider(res.user), 'password');
  }
  assert.deepEqual(calls, [
    'createUser:nuevoowner@complejo.com',
    'updateProfile:Juan Pérez',
    'sendVerification:nuevoowner@complejo.com',
  ]);

  // Si sendEmailVerification falla transitoriamente, conserva estado pending para reintentar sin quedar atrapado en email-already-in-use
  const { deps: depsVerifyFail } = createMockDeps({
    sendEmailVerificationFn: async () => {
      throw { code: 'auth/too-many-requests' };
    },
  });
  const resWithRetryableVerifyErr = await registerWithEmailAndPassword(
    {
      email: 'retry@complejo.com',
      password: 'Password123',
      confirmPassword: 'Password123',
      displayName: 'Ana Gómez',
    },
    depsVerifyFail
  );
  assert.equal(resWithRetryableVerifyErr.status, 'verification_pending');
  if (resWithRetryableVerifyErr.status === 'verification_pending') {
    assert.equal(resWithRetryableVerifyErr.verificationEmailSent, false);
    assert.equal(resWithRetryableVerifyErr.verificationError?.code, 'auth/too-many-requests');
  }
});

test('4. Verificación pendiente bloquea alta autónoma hasta confirmar reload() + emailVerified === true', async () => {
  const fakeUser = createFakeUser({
    email: 'owner@complejo.com',
    emailVerified: false,
  });
  let tokenRefreshed = false;
  (fakeUser as any).getIdToken = async (forceRefresh?: boolean) => {
    if (forceRefresh) tokenRefreshed = true;
    return 'fresh-id-token';
  };

  // Bloqueado mientras emailVerified === false
  const blockedIdentity = verifyOnboardingIdentityMatchesDeclaredEmail(
    fakeUser,
    'owner@complejo.com',
    'email_password'
  );
  assert.equal(blockedIdentity.ok, false);
  assert.equal(blockedIdentity.code, 'email_unverified');

  const { deps, mockAuth } = createMockDeps({
    reloadFn: async (u: any) => {
      u.emailVerified = true;
    },
  });
  mockAuth.currentUser = fakeUser;

  const refreshed = await refreshEmailVerificationStatus(fakeUser, deps);
  assert.equal(refreshed.status, 'verified');
  assert.equal(tokenRefreshed, true);

  const verifiedIdentity = verifyOnboardingIdentityMatchesDeclaredEmail(
    fakeUser,
    'owner@complejo.com',
    'email_password'
  );
  assert.equal(verifiedIdentity.ok, true);

  const resendAlreadyVerified = await resendVerificationEmail(fakeUser, deps);
  assert.equal(resendAlreadyVerified.status, 'already_verified');
});

test('5. Login con correo y recuperación de contraseña anti-enumeración', async () => {
  const { deps, calls } = createMockDeps();

  const loginOk = await loginWithEmailAndPassword(
    { email: '  Owner@Complejo.com ', password: 'Password123' },
    deps
  );
  assert.equal(loginOk.status, 'signed_in');
  assert.equal(calls[0], 'signInEmail:owner@complejo.com');

  const { deps: depsNotFound } = createMockDeps({
    sendPasswordResetEmailFn: async () => {
      throw { code: 'auth/user-not-found' };
    },
  });
  const resetMissing = await requestPasswordReset('inexistente@complejo.com', depsNotFound);
  const resetExisting = await requestPasswordReset('existente@complejo.com', deps);

  // Idéntica respuesta pública para evitar enumeración de correos
  assert.equal(resetMissing.status, 'sent');
  assert.equal(resetExisting.status, 'sent');
  if (resetMissing.status === 'sent' && resetExisting.status === 'sent') {
    assert.equal(resetMissing.message, resetExisting.message);
  }
});

test('6. Google Auth usa popup primero, fallback controlado a redirect fuera de iframe y evita bucles', async () => {
  // Caso A: popup bloqueado fuera de iframe -> dispara redirect y guarda estado
  const { deps: redirectDeps, storage, calls } = createMockDeps({
    signInWithPopupFn: async () => {
      throw { code: 'auth/popup-blocked' };
    },
    isIframe: () => false,
    nowMs: () => 1_700_000_000_000,
  });

  const redirectOutcome = await signInWithGoogleWithFallback('onboarding', redirectDeps);
  assert.equal(redirectOutcome.status, 'redirecting');
  assert.equal(calls.includes('signInWithRedirect'), true);
  assert.ok(storage.getItem(GOOGLE_REDIRECT_STATE_KEY));

  // Caso B: segundo intento inmediato dentro de cooldown evita bucle infinito
  const secondAttempt = await signInWithGoogleWithFallback('onboarding', redirectDeps);
  assert.equal(secondAttempt.status, 'error');

  // Caso C: retorno del redirect consume getRedirectResult una vez y limpia estado
  const returnedUser = createFakeUser({
    email: 'google@complejo.com',
    emailVerified: true,
    providerData: [{ providerId: 'google.com' } as any],
  });
  const { deps: consumeDeps } = createMockDeps({
    storage,
    nowMs: () => 1_700_000_002_000,
    getRedirectResultFn: async () => ({ user: returnedUser } as any),
  });
  const consumed = await consumeGoogleRedirectResult(consumeDeps);
  assert.equal(consumed.status, 'signed_in');
  if (consumed.status === 'signed_in') {
    assert.equal(consumed.source, 'onboarding');
    assert.equal(consumed.user.email, 'google@complejo.com');
  }
  assert.equal(storage.getItem(GOOGLE_REDIRECT_STATE_KEY), null);

  // Caso D: popup bloqueado dentro de iframe no intenta signInWithRedirect
  const iframeCalls: string[] = [];
  const { deps: iframeDeps } = createMockDeps({
    isIframe: () => true,
    signInWithPopupFn: async () => {
      throw { code: 'auth/popup-blocked' };
    },
    signInWithRedirectFn: (async () => {
      iframeCalls.push('unexpected-redirect');
    }) as any,
  });
  const iframeOutcome = await signInWithGoogleWithFallback('landing', iframeDeps);
  assert.equal(iframeOutcome.status, 'error');
  if (iframeOutcome.status === 'error') {
    assert.equal(iframeOutcome.error.category, 'iframe_redirect_unsupported');
  }
  assert.equal(iframeCalls.length, 0);
});

test('7. Persistencia del borrador email/password, limpieza en signOut y aislamiento Staging/Producción', async () => {
  const store = createMemoryStorage();
  saveOnboardingDraft(
    {
      version: 2,
      step: 3,
      name: 'Complejo Norte',
      country: 'Argentina',
      countryCode: 'AR',
      province: 'Córdoba',
      locality: 'Córdoba',
      address: 'Av. Rafael Núñez 4100',
      coordinates: { lat: -31.37, lng: -64.23 },
      locationSource: 'map',
      timeZone: 'America/Argentina/Cordoba',
      tzAutoDetected: true,
      isManualAddressMode: false,
      ownerName: 'Lucía Fernández',
      ownerEmail: 'lucia@complejo.com',
      ownerPhone: '+54 9 351 777-8899',
      pendingGoogleAuthSubmit: true,
      authMethod: 'email_password',
      pendingEmailVerification: true,
      lastAuthError: null,
      updatedAtMs: Date.now(),
    },
    [store]
  );

  const loaded = loadOnboardingDraft([store]);
  assert.ok(loaded);
  assert.equal(loaded.authMethod, 'email_password');
  assert.equal(loaded.pendingEmailVerification, true);
  assert.equal(loaded.pendingGoogleAuthSubmit, true);

  // Staging: cuenta email/password sin verificar o no en staging_testers queda bloqueada
  const stagingUnverified = evaluateEnvironmentAccessDocument({
    environment: 'staging',
    user: { uid: 'uid-ep', email: 'lucia@complejo.com', emailVerified: false },
    docExists: true,
    docData: { uid: 'uid-ep', email: 'lucia@complejo.com', enabled: true, role: 'tester' },
  });
  assert.equal(stagingUnverified.status, 'denied');
  assert.equal(stagingUnverified.reason, 'email_unverified');

  const stagingVerifiedUnauthorized = evaluateEnvironmentAccessDocument({
    environment: 'staging',
    user: { uid: 'uid-ep', email: 'lucia@complejo.com', emailVerified: true },
    docExists: false,
    docData: null,
  });
  assert.equal(stagingVerifiedUnauthorized.status, 'denied');
  assert.equal(stagingVerifiedUnauthorized.reason, 'not_registered');

  assert.equal(
    resolvePostAuthEntryRoute({
      environment: 'staging',
      isAuthenticated: true,
      environmentAccessStatus: 'denied',
      loading: false,
      hasAccess: false,
      activeComplexId: null,
      collaboratorData: null,
      expiredTrialComplex: null,
      entryIntent: 'register',
      isOnboardingRoute: true,
      hasPendingOnboardingSubmission: true,
    }),
    'staging_denied'
  );

  const { deps, storage, calls } = createMockDeps();
  storage.setItem(GOOGLE_REDIRECT_STATE_KEY, '{"source":"landing","initiatedAtMs":1}');
  await signOutCurrentUser(deps);
  assert.equal(storage.getItem(GOOGLE_REDIRECT_STATE_KEY), null);
  assert.equal(calls.includes('signOut'), true);

  clearOnboardingDraft([store]);
  assert.equal(loadOnboardingDraft([store]), null);
});

test('8. Contratos modulares de UI y protección de InviteView contra doble consumo de redirect', () => {
  const firebaseCtxSrc = fs.readFileSync(
    path.join(ROOT_DIR, 'src', 'components', 'FirebaseContext.tsx'),
    'utf8'
  );
  assert.equal(firebaseCtxSrc.includes('consumeGoogleRedirectResult'), true);
  assert.equal(firebaseCtxSrc.includes('refreshCurrentUser'), true);
  assert.equal(firebaseCtxSrc.includes("startsWith('/invite/')"), true);
  assert.equal(firebaseCtxSrc.includes('authRefreshVersion'), true);

  const accessDeniedSrc = fs.readFileSync(
    path.join(ROOT_DIR, 'src', 'components', 'AccessDeniedView.tsx'),
    'utf8'
  );
  assert.equal(accessDeniedSrc.includes('EmailVerificationPendingCard'), true);
  assert.equal(accessDeniedSrc.includes('refreshCurrentUser'), true);

  const landingSrc = fs.readFileSync(
    path.join(ROOT_DIR, 'src', 'components', 'LandingAuthView.tsx'),
    'utf8'
  );
  assert.equal(landingSrc.includes('EmailPasswordLoginForm'), true);
  assert.equal(landingSrc.includes('PasswordResetForm'), true);
  assert.equal(landingSrc.includes('Iniciar sesión con correo y contraseña'), true);
});

test('9. ActionCodeSettings en requestPasswordReset y fallback seguro ante continueUrl no autorizado', async () => {
  const settings = buildPasswordResetActionCodeSettings('https://jogo-complejos-staging.web.app/');
  assert.deepEqual(settings, {
    url: 'https://jogo-complejos-staging.web.app/auth/action',
    handleCodeInApp: true,
  });

  const { deps, calls } = createMockDeps();
  const res = await requestPasswordReset('User@Complejo.com', deps);
  assert.equal(res.status, 'sent');
  if (res.status === 'sent') {
    assert.equal(res.usedActionCodeSettings, true);
  }
  assert.deepEqual(calls, [
    'sendReset:user@complejo.com:https://jogo-complejos-staging.web.app/auth/action',
  ]);

  // En dominio efímero no autorizado aún en Firebase Console, reintenta sin actionCodeSettings para no bloquear el envío
  const fallbackCalls: string[] = [];
  const { deps: fallbackDeps } = createMockDeps({
    getActionOrigin: () => 'https://ais-preview-temporal.run.app',
    sendPasswordResetEmailFn: (async (_auth: any, email: string, s?: any) => {
      fallbackCalls.push(`${email}:${s?.url || 'default'}`);
      if (s) {
        throw { code: 'auth/unauthorized-continue-uri' };
      }
    }) as any,
  });
  const fallbackRes = await requestPasswordReset('owner@complejo.com', fallbackDeps);
  assert.equal(fallbackRes.status, 'sent');
  if (fallbackRes.status === 'sent') {
    assert.equal(fallbackRes.usedActionCodeSettings, false);
  }
  assert.deepEqual(fallbackCalls, [
    'owner@complejo.com:https://ais-preview-temporal.run.app/auth/action',
    'owner@complejo.com:default',
  ]);
});

test('10. Verificación de oobCode: válido, vencido, ya usado/inválido, red y sin enumeración', async () => {
  resetAuthActionCacheForTests();

  const { deps: validDeps } = createMockDeps({
    verifyPasswordResetCodeFn: async () => '  Dueño@Complejo.com ',
  });
  const valid = await verifyPasswordResetActionCode('OOB-VALID-123', validDeps);
  assert.deepEqual(valid, { status: 'valid', email: 'dueño@complejo.com' });

  const { deps: expiredDeps } = createMockDeps({
    verifyPasswordResetCodeFn: async () => {
      throw { code: 'auth/expired-action-code' };
    },
  });
  const expired = await verifyPasswordResetActionCode('OOB-EXPIRED', expiredDeps);
  assert.equal(expired.status, 'error');
  if (expired.status === 'error') {
    assert.equal(expired.error.category, 'expired_action_code');
    assert.ok(expired.error.message.includes('venció'));
  }

  const { deps: usedDeps } = createMockDeps({
    verifyPasswordResetCodeFn: async () => {
      throw { code: 'auth/invalid-action-code' };
    },
  });
  const used = await verifyPasswordResetActionCode('OOB-USED', usedDeps);
  assert.equal(used.status, 'error');
  if (used.status === 'error') {
    assert.equal(used.error.category, 'invalid_action_code');
    assert.ok(used.error.message.includes('ya fue utilizado'));
  }

  // auth/user-not-found tratado de forma neutra sin filtrar existencia
  const { deps: userMissingDeps } = createMockDeps({
    verifyPasswordResetCodeFn: async () => {
      throw { code: 'auth/user-not-found' };
    },
  });
  const missing = await verifyPasswordResetActionCode('OOB-MISSING', userMissingDeps);
  assert.equal(missing.status, 'error');
  if (missing.status === 'error') {
    assert.equal(missing.error.category, 'invalid_action_code');
  }

  const { deps: netDeps } = createMockDeps({
    verifyPasswordResetCodeFn: async () => {
      throw { code: 'auth/network-request-failed' };
    },
  });
  const netErr = await verifyPasswordResetActionCode('OOB-NET', netDeps);
  assert.equal(netErr.status, 'error');
  if (netErr.status === 'error') {
    assert.equal(netErr.error.category, 'network');
  }

  const empty = await verifyPasswordResetActionCode('   ', validDeps);
  assert.equal(empty.status, 'error');
  if (empty.status === 'error') {
    assert.equal(empty.error.category, 'invalid_action_code');
  }
});

test('11. Confirmación de nueva contraseña: validación local, éxito, código vencido/usado y errores de red', async () => {
  const localWeak = validatePasswordResetConfirmation({
    password: 'short',
    confirmPassword: 'short',
  });
  assert.ok(localWeak.password?.includes('8 caracteres'));

  const localMismatch = validatePasswordResetConfirmation({
    password: 'Password123',
    confirmPassword: 'Password124',
  });
  assert.equal(localMismatch.confirmPassword, 'Las contraseñas no coinciden.');

  let confirmCalled = false;
  const { deps: invalidInputDeps } = createMockDeps({
    confirmPasswordResetFn: async () => {
      confirmCalled = true;
    },
  });
  const rejectedLocally = await confirmPasswordResetAction(
    { oobCode: 'OOB-123', password: 'abc', confirmPassword: 'abc' },
    invalidInputDeps
  );
  assert.equal(rejectedLocally.status, 'error');
  assert.equal(confirmCalled, false);

  const { deps: okDeps, calls } = createMockDeps();
  const confirmed = await confirmPasswordResetAction(
    { oobCode: 'OOB-123', password: 'NewPassword123', confirmPassword: 'NewPassword123' },
    okDeps
  );
  assert.deepEqual(confirmed, { status: 'confirmed' });
  assert.equal(calls.includes('confirmReset:OOB-123'), true);

  const { deps: confirmNetFail } = createMockDeps({
    confirmPasswordResetFn: async () => {
      throw { code: 'auth/network-request-failed' };
    },
  });
  const netConfirmErr = await confirmPasswordResetAction(
    { oobCode: 'OOB-123', password: 'NewPassword123', confirmPassword: 'NewPassword123' },
    confirmNetFail
  );
  assert.equal(netConfirmErr.status, 'error');
  if (netConfirmErr.status === 'error') {
    assert.equal(netConfirmErr.error.category, 'network');
  }
});

test('12. Parsing de URL en recarga directa, separación resetPassword vs verifyEmail y navegación post-recuperación', async () => {
  const actionPathReset = parseAuthActionParams(
    '/auth/action',
    '?mode=resetPassword&oobCode=CODE-999&lang=es'
  );
  assert.equal(actionPathReset.kind, 'reset_password');
  assert.equal(actionPathReset.oobCode, 'CODE-999');

  const rootQueryReset = parseAuthActionParams('/', '?mode=resetPassword&oobCode=CODE-ROOT');
  assert.equal(rootQueryReset.kind, 'reset_password');
  assert.equal(rootQueryReset.oobCode, 'CODE-ROOT');

  const missingCodeReset = parseAuthActionParams('/auth/action', '?mode=resetPassword');
  assert.equal(missingCodeReset.kind, 'invalid_reset_request');

  const verifyEmailRoute = parseAuthActionParams(
    '/auth/action',
    '?mode=verifyEmail&oobCode=VERIFY-123'
  );
  assert.equal(verifyEmailRoute.kind, 'verify_email');
  assert.notEqual(verifyEmailRoute.kind, 'reset_password');

  const cleanActionLanding = parseAuthActionParams('/auth/action', '');
  assert.equal(cleanActionLanding.isActionPath, true);
  assert.equal(cleanActionLanding.kind, 'none');

  // applyEmailVerificationActionCode funciona de forma separada
  const fakeUser = createFakeUser({ emailVerified: false });
  let reloaded = false;
  const { deps: verifyEmailDeps } = createMockDeps({
    auth: { currentUser: fakeUser, languageCode: null } as any,
    reloadFn: async () => {
      reloaded = true;
      (fakeUser as any).emailVerified = true;
    },
  });
  const applied = await applyEmailVerificationActionCode('VERIFY-123', verifyEmailDeps);
  assert.deepEqual(applied, { status: 'verified' });
  assert.equal(reloaded, true);

  // Contrato de App.tsx y componentes: intercepta antes de loading/stagingGate y permite volver a login o pedir nuevo enlace
  const appSrc = fs.readFileSync(path.join(ROOT_DIR, 'src', 'App.tsx'), 'utf8');
  const confirmViewSrc = fs.readFileSync(
    path.join(ROOT_DIR, 'src', 'components', 'auth', 'PasswordResetConfirmView.tsx'),
    'utf8'
  );
  const actionRoutePos = appSrc.indexOf("authActionRoute.kind === 'reset_password'");
  const loadingPos = appSrc.indexOf('if (loading && !(isOnboardingRoute && !user))');
  assert.ok(actionRoutePos > 0);
  assert.ok(loadingPos > actionRoutePos, 'La recuperación debe evaluarse antes de loading y recargar directo');
  assert.equal(appSrc.includes('PasswordResetConfirmView'), true);
  assert.equal(appSrc.includes('EmailVerificationActionView'), true);
  assert.equal(appSrc.includes('handleExitPasswordResetToLogin'), true);
  assert.equal(confirmViewSrc.includes('Solicitar nuevo enlace'), true);
  assert.equal(confirmViewSrc.includes('Ir a iniciar sesión'), true);
  assert.equal(confirmViewSrc.includes('<PasswordResetForm'), true);
});

test('13. Verificación de correo usa ActionCodeSettings con origen del entorno, fallback seguro y maneja códigos vencidos/usados', async () => {
  resetAuthActionCacheForTests();

  assert.deepEqual(buildAuthActionCodeSettings('https://app.jogo.ar/'), {
    url: 'https://app.jogo.ar/auth/action',
    handleCodeInApp: true,
  });
  assert.equal(buildAuthActionCodeSettings('javascript:alert(1)'), undefined);
  assert.equal(buildAuthActionCodeSettings(''), undefined);

  // Registro envía ActionCodeSettings con origen del entorno activo
  const registerSettingsSeen: Array<any> = [];
  const { deps: regDeps } = createMockDeps({
    getActionOrigin: () => 'https://jogo-complejos-staging.web.app/',
    sendEmailVerificationFn: (async (_u: any, settings?: any) => {
      registerSettingsSeen.push(settings ?? null);
    }) as any,
  });
  const regOutcome = await registerWithEmailAndPassword(
    {
      email: 'tester-verify@complejo.com',
      password: 'Password123',
      confirmPassword: 'Password123',
    },
    regDeps
  );
  assert.equal(regOutcome.status, 'verification_pending');
  if (regOutcome.status === 'verification_pending') {
    assert.equal(regOutcome.verificationEmailSent, true);
    assert.equal(regOutcome.usedActionCodeSettings, true);
  }
  assert.deepEqual(registerSettingsSeen, [
    { url: 'https://jogo-complejos-staging.web.app/auth/action', handleCodeInApp: true },
  ]);

  // Reenvío con fallback cuando el dominio efímero aún no está autorizado en continueUrl
  const resendCalls: Array<string> = [];
  const unverifiedUser = createFakeUser({ email: 'pending@complejo.com', emailVerified: false });
  const { deps: resendFallbackDeps } = createMockDeps({
    getActionOrigin: () => 'https://ephemeral-preview.run.app',
    sendEmailVerificationFn: (async (_u: any, settings?: any) => {
      resendCalls.push(settings?.url || 'default');
      if (settings) {
        throw { code: 'auth/unauthorized-continue-uri' };
      }
    }) as any,
  });
  const resendOutcome = await resendVerificationEmail(unverifiedUser, resendFallbackDeps);
  assert.equal(resendOutcome.status, 'sent');
  if (resendOutcome.status === 'sent') {
    assert.equal(resendOutcome.usedActionCodeSettings, false);
  }
  assert.deepEqual(resendCalls, [
    'https://ephemeral-preview.run.app/auth/action',
    'default',
  ]);

  // Enlaces verifyEmail con oobCode faltante en /auth/action y códigos vencidos/usados
  const missingVerifyCode = parseAuthActionParams('/auth/action', '?mode=verifyEmail');
  assert.equal(missingVerifyCode.kind, 'verify_email');
  assert.equal(missingVerifyCode.oobCode, '');

  const { deps: expiredVerifyDeps } = createMockDeps({
    applyActionCodeFn: async () => {
      throw { code: 'auth/expired-action-code' };
    },
  });
  const expiredVerify = await applyEmailVerificationActionCode('V-EXPIRED', expiredVerifyDeps);
  assert.equal(expiredVerify.status, 'error');
  if (expiredVerify.status === 'error') {
    assert.equal(expiredVerify.error.category, 'expired_action_code');
  }

  const { deps: invalidVerifyDeps } = createMockDeps({
    applyActionCodeFn: async () => {
      throw { code: 'auth/invalid-action-code' };
    },
  });
  const invalidVerify = await applyEmailVerificationActionCode('V-USED', invalidVerifyDeps);
  assert.equal(invalidVerify.status, 'error');
  if (invalidVerify.status === 'error') {
    assert.equal(invalidVerify.error.category, 'invalid_action_code');
  }
});

test('14. Continuidad del borrador en Staging al volver a editar mis datos tras bloqueo de verificación o allowlist', () => {
  const store = createMemoryStorage();
  saveOnboardingDraft(
    {
      version: 2,
      step: 3,
      name: 'Complejo Test Staging',
      country: 'Argentina',
      countryCode: 'AR',
      province: 'Córdoba',
      locality: 'Córdoba',
      address: 'Av. Colón 1500',
      coordinates: null,
      locationSource: 'manual',
      timeZone: 'America/Argentina/Cordoba',
      tzAutoDetected: false,
      isManualAddressMode: true,
      ownerName: 'Tester Staging',
      ownerEmail: 'tester@complejo.com',
      ownerPhone: '+54 9 351 555-0000',
      pendingGoogleAuthSubmit: true,
      authMethod: 'email_password',
      pendingEmailVerification: true,
      lastAuthError: 'Error previo',
      updatedAtMs: Date.now(),
    },
    [store]
  );

  assert.equal(hasPendingOnboardingAuthSubmission([store]), true);
  clearPendingOnboardingAuthFlags([store]);
  assert.equal(hasPendingOnboardingAuthSubmission([store]), false);

  const recovered = loadOnboardingDraft([store]);
  assert.ok(recovered);
  assert.equal(recovered.name, 'Complejo Test Staging');
  assert.equal(recovered.ownerEmail, 'tester@complejo.com');
  assert.equal(recovered.pendingGoogleAuthSubmit, false);
  assert.equal(recovered.pendingEmailVerification, false);
  assert.equal(recovered.lastAuthError, null);
});

