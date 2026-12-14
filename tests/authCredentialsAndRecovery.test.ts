import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import type { User as FirebaseUser } from 'firebase/auth';
import {
  classifyUserAuthProvider,
  isEmailVerificationPending,
  mapFirebaseAuthError,
  validateEmailPasswordLogin,
  validateEmailPasswordRegistration,
  validatePasswordResetEmail,
} from '../src/lib/authValidation';
import {
  consumeGoogleRedirectResult,
  GOOGLE_REDIRECT_STATE_KEY,
  loginWithEmailAndPassword,
  refreshEmailVerificationStatus,
  registerWithEmailAndPassword,
  requestPasswordReset,
  resendVerificationEmail,
  signInWithGoogleWithFallback,
  signOutCurrentUser,
  type AuthServiceDependencies,
  type StorageLike,
} from '../src/lib/authService';
import {
  verifyOnboardingIdentityMatchesDeclaredEmail,
} from '../src/lib/complexOnboarding';
import {
  clearOnboardingDraft,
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
    sendPasswordResetEmailFn: (async (_auth: any, email: string) => {
      calls.push(`sendReset:${email}`);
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
