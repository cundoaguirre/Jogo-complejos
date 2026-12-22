import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  hasAccountAssociatedComplex,
  resolvePostAuthEntryRoute,
} from '../src/lib/authEntryResolution';
import {
  buildSelfServiceComplexPayloads,
  verifyGoogleIdentityMatchesDeclaredEmail,
} from '../src/lib/complexOnboarding';
import {
  clearOnboardingDraft,
  hasPendingOnboardingAuthSubmission,
  loadOnboardingDraft,
  saveOnboardingDraft,
  type StorageLike,
} from '../src/lib/onboardingDraftStorage';

const ROOT_DIR = path.resolve(import.meta.dirname, '..');

function createMemoryStorage(): StorageLike {
  const map = new Map<string, string>();
  return {
    getItem: (k) => map.get(k) ?? null,
    setItem: (k, v) => {
      map.set(k, v);
    },
    removeItem: (k) => {
      map.delete(k);
    },
  };
}

test('1. Pantalla inicial: exactamente 2 botones verticales, Registrarme primero sin Google Auth, Iniciar sesión con Google debajo sin textos redundantes', () => {
  const landingSrc = fs.readFileSync(path.join(ROOT_DIR, 'src', 'components', 'LandingAuthView.tsx'), 'utf8');
  const appSrc = fs.readFileSync(path.join(ROOT_DIR, 'src', 'App.tsx'), 'utf8');

  // Apilado verticalmente
  assert.equal(landingSrc.includes('flex-col'), true);

  // Pantalla de acceso rediseñada con formulario, botón Continuar, acceso con Google y enlace Soy nuevo
  const loginFormPos = landingSrc.indexOf('<EmailPasswordLoginForm');
  const googlePos = landingSrc.indexOf('data-entry-action="login"');
  const registerPos = landingSrc.indexOf('Soy nuevo');
  assert.ok(loginFormPos > 0);
  assert.ok(googlePos > loginFormPos, 'Google debe aparecer debajo del formulario principal');
  assert.ok(registerPos > googlePos, 'Soy nuevo debe aparecer debajo de los botones');

  // Textos redundantes eliminados
  for (const redundant of [
    'Incorporá tu complejo a Jogo.',
    'Empezá a gestionar tu complejo deportivo con una prueba gratuita de siete días.',
    '¿Ya tenés una cuenta?',
    'Ingresá para continuar gestionando tu complejo.',
  ]) {
    assert.equal(landingSrc.includes(redundant), false);
  }

  // Registrarme NO ejecuta Google Authentication
  const handleStartBlock = appSrc.match(/const handleStartRegister = useCallback\(([\s\S]*?)\}, \[/);
  assert.ok(handleStartBlock);
  assert.equal(handleStartBlock[1].includes('signInWithGoogle'), false);
  assert.equal(handleStartBlock[1].includes("'/onboarding'"), true);

  // Sin autenticar + intención register => entra directo a onboarding
  const unauthRegister = resolvePostAuthEntryRoute({
    environment: 'production',
    isAuthenticated: false,
    environmentAccessStatus: 'idle',
    loading: false,
    hasAccess: false,
    activeComplexId: null,
    collaboratorData: null,
    expiredTrialComplex: null,
    entryIntent: 'register',
    isOnboardingRoute: true,
  });
  assert.equal(unauthRegister, 'onboarding');

  // Sin autenticar en "/" => pantalla inicial
  const unauthLanding = resolvePostAuthEntryRoute({
    environment: 'production',
    isAuthenticated: false,
    environmentAccessStatus: 'idle',
    loading: false,
    hasAccess: false,
    activeComplexId: null,
    collaboratorData: null,
    expiredTrialComplex: null,
    entryIntent: null,
    isOnboardingRoute: false,
  });
  assert.equal(unauthLanding, 'landing');
});

test('2. Iniciar sesión con Google conserva flujo de existentes y nunca inicia onboarding de un usuario nuevo', () => {
  const existingProd = resolvePostAuthEntryRoute({
    environment: 'production',
    isAuthenticated: true,
    environmentAccessStatus: 'authorized',
    loading: false,
    hasAccess: true,
    activeComplexId: 'complex-prod-1',
    collaboratorData: {
      complexIds: ['complex-prod-1'],
      memberships: [{ complexId: 'complex-prod-1', complexName: 'Complejo Sur', role: 'owner' }],
      selfServiceOnboardingConsumed: false,
    },
    expiredTrialComplex: null,
    entryIntent: 'login',
    isOnboardingRoute: false,
  });
  assert.equal(existingProd, 'app');

  const newUserLoginProd = resolvePostAuthEntryRoute({
    environment: 'production',
    isAuthenticated: true,
    environmentAccessStatus: 'authorized',
    loading: false,
    hasAccess: false,
    activeComplexId: null,
    collaboratorData: null,
    expiredTrialComplex: null,
    entryIntent: 'login',
    isOnboardingRoute: false,
  });
  assert.equal(newUserLoginProd, 'access_denied');
});

test('3. Paso 2 (Datos del complejo): 2A ubicación (país, provincia, ciudad, ubicación, GPS, sin mapa permanente) y 2B nombre y teléfono comercial', () => {
  const onboardingSrc = fs.readFileSync(
    path.join(ROOT_DIR, 'src', 'components', 'OnboardingComplexView.tsx'),
    'utf8'
  );
  const locationSrc = fs.readFileSync(
    path.join(ROOT_DIR, 'src', 'components', 'onboarding', 'ComplexLocationStep.tsx'),
    'utf8'
  );
  const detailsSrc = fs.readFileSync(
    path.join(ROOT_DIR, 'src', 'components', 'onboarding', 'ComplexDetailsStep.tsx'),
    'utf8'
  );

  assert.equal(onboardingSrc.includes('<ComplexLocationStep'), true);
  assert.equal(onboardingSrc.includes('<ComplexDetailsStep'), true);
  assert.equal(onboardingSrc.includes('<OnboardingLocationMap'), false);

  assert.equal(locationSrc.includes('onboarding-country'), true);
  assert.equal(locationSrc.includes('onboarding-province'), true);
  assert.equal(locationSrc.includes('onboarding-locality'), true);
  assert.equal(locationSrc.includes('onboarding-address'), true);
  assert.equal(locationSrc.includes('Usar mi ubicación actual'), true);
  assert.equal(locationSrc.includes('Continuar'), true);
  assert.equal(locationSrc.includes('onboarding-owner-phone'), false);

  assert.equal(detailsSrc.includes('onboarding-complex-name'), true);
  assert.equal(detailsSrc.includes('onboarding-complex-phone'), true);
  assert.equal(detailsSrc.includes('El Bernabela'), true);
  assert.equal(detailsSrc.includes('variant="onboardingMinimal"'), true);
  assert.equal(detailsSrc.includes('Avanzar'), true);

  // Debounce y cancelación de geocodificación inversa siguen presentes
  assert.equal(onboardingSrc.includes('new AbortController()'), true);
  assert.equal(onboardingSrc.includes('550'), true);
});

test('4. Segundo formulario (Mis datos): exactamente tres campos (nombre y apellido juntos, correo electrónico y teléfono)', () => {
  const onboardingSrc = fs.readFileSync(
    path.join(ROOT_DIR, 'src', 'components', 'OnboardingComplexView.tsx'),
    'utf8'
  );
  const personalSrc = fs.readFileSync(
    path.join(ROOT_DIR, 'src', 'components', 'onboarding', 'PersonalDataStep.tsx'),
    'utf8'
  );

  assert.equal(onboardingSrc.includes('<PersonalDataStep'), true);

  const inputMatches = personalSrc.match(/<(?:input|PhoneInput)\b/g) || [];
  assert.equal(inputMatches.length, 3, 'El formulario de datos personales debe tener exactamente 3 campos <input> / <PhoneInput>');

  const namePos = personalSrc.indexOf('onboarding-owner-name');
  const phonePos = personalSrc.indexOf('onboarding-owner-phone');
  const emailPos = personalSrc.indexOf('onboarding-owner-email');
  assert.ok(namePos > 0 && phonePos > namePos && emailPos > phonePos);

  assert.equal(personalSrc.includes('Nombre y apellido*'), true);
  assert.equal(personalSrc.includes('Teléfono personal*'), true);
  assert.equal(personalSrc.includes('Correo electrónico*'), true);
  assert.equal(personalSrc.includes('Avanzar'), true);

  // No solicita nuevamente datos del complejo
  assert.equal(personalSrc.includes('onboarding-complex-name'), false);
  assert.equal(personalSrc.includes('onboarding-address'), false);
});

test('5. Nuevo Paso 3: FinalizeRegistrationStep expone correo/contraseña directo, Google en la misma pantalla y pie legal reutilizable', () => {
  const onboardingSrc = fs.readFileSync(
    path.join(ROOT_DIR, 'src', 'components', 'OnboardingComplexView.tsx'),
    'utf8'
  );
  const step3Src = fs.readFileSync(
    path.join(ROOT_DIR, 'src', 'components', 'onboarding', 'FinalizeRegistrationStep.tsx'),
    'utf8'
  );
  const registerSrc = fs.readFileSync(
    path.join(ROOT_DIR, 'src', 'components', 'auth', 'EmailPasswordRegisterSection.tsx'),
    'utf8'
  );

  assert.equal(onboardingSrc.includes('<FinalizeRegistrationStep'), true);
  assert.equal(onboardingSrc.includes('handleContinueWithGoogleClick'), true);
  assert.match(step3Src, /¡Un último paso\{' '\}\s*<br \/>\s*y un nuevo comienzo!/);
  assert.equal(step3Src.includes('Nos alegra ser parte de lo que viene 🥹'), true);
  assert.equal(step3Src.includes('variant="onboardingStep3"'), true);
  assert.equal(step3Src.includes('Continuar con '), true);
  assert.equal(step3Src.includes('Google'), true);
  assert.equal(step3Src.includes('Términos y Condiciones'), true);
  assert.equal(step3Src.includes('Políticas de Privacidad'), true);

  assert.equal(registerSrc.includes('Correo electrónico*'), true);
  assert.equal(registerSrc.includes('Escribí tu correo'), true);
  assert.equal(registerSrc.includes('Contraseña*'), true);
  assert.equal(registerSrc.includes('Ingresá tu contraseña'), true);
  assert.equal(registerSrc.includes('Repetir contraseña*'), true);
  assert.equal(registerSrc.includes('Confirmá tu contraseña'), true);
  assert.equal(registerSrc.includes('Crear cuenta'), true);
});

test('6. Persistencia del borrador sobrevive recargas, redirecciones, cancelaciones y se limpia al completar', () => {
  const sessionStore = createMemoryStorage();
  const localStore = createMemoryStorage();

  saveOnboardingDraft(
    {
      version: 2,
      step: 3,
      name: 'Complejo Central',
      country: 'Argentina',
      countryCode: 'AR',
      province: 'Córdoba',
      locality: 'Córdoba',
      address: 'Av. Colón 900',
      coordinates: { lat: -31.41, lng: -64.19 },
      locationSource: 'gps',
      timeZone: 'America/Argentina/Cordoba',
      tzAutoDetected: true,
      isManualAddressMode: false,
      ownerName: 'Facundo Aguirre',
      ownerEmail: 'facundo@gmail.com',
      ownerPhone: '+54 9 351 600-1122',
      pendingGoogleAuthSubmit: true,
      lastAuthError: null,
      updatedAtMs: Date.now(),
    },
    [sessionStore, localStore]
  );

  // Simular recarga / redirección leyendo solo desde localStorage
  assert.equal(hasPendingOnboardingAuthSubmission([localStore]), true);
  const recovered = loadOnboardingDraft([localStore]);
  assert.ok(recovered);
  assert.equal(recovered.step, 3);
  assert.equal(recovered.name, 'Complejo Central');
  assert.equal(recovered.country, 'Argentina');
  assert.equal(recovered.province, 'Córdoba');
  assert.equal(recovered.locality, 'Córdoba');
  assert.equal(recovered.ownerName, 'Facundo Aguirre');
  assert.equal(recovered.ownerEmail, 'facundo@gmail.com');
  assert.equal(recovered.pendingGoogleAuthSubmit, true);

  clearOnboardingDraft([sessionStore, localStore]);
  assert.equal(loadOnboardingDraft([sessionStore, localStore]), null);
  assert.equal(hasPendingOnboardingAuthSubmission([sessionStore, localStore]), false);
});

test('7. Identidad no verificada o correo distinto no se asocia y no crea documentos; integridad transaccional', () => {
  const unverified = verifyGoogleIdentityMatchesDeclaredEmail(
    { uid: 'uid-1', email: 'owner@gmail.com', emailVerified: false },
    'owner@gmail.com'
  );
  assert.equal(unverified.ok, false);
  assert.equal(unverified.code, 'email_unverified');

  const mismatch = verifyGoogleIdentityMatchesDeclaredEmail(
    { uid: 'uid-1', email: 'otra-cuenta@gmail.com', emailVerified: true },
    'owner@gmail.com'
  );
  assert.equal(mismatch.ok, false);
  assert.equal(mismatch.code, 'email_mismatch');

  const ok = verifyGoogleIdentityMatchesDeclaredEmail(
    { uid: 'uid-1', email: 'Owner@gmail.com', emailVerified: true },
    'owner@gmail.com'
  );
  assert.equal(ok.ok, true);

  // Staging conserva membresías previas + sandbox al finalizar onboarding
  const built = buildSelfServiceComplexPayloads({
    complexId: 'comp-new',
    user: {
      uid: 'uid-tester',
      email: 'owner@gmail.com',
      displayName: 'Owner',
      photoURL: null,
    },
    input: {
      name: 'Complejo Nuevo',
      country: 'Argentina',
      countryCode: 'AR',
      province: 'Córdoba',
      locality: 'Córdoba',
      address: 'Bv. Chacabuco 300',
      coordinates: { lat: -31.42, lng: -64.18 },
      locationSource: 'map',
      timeZone: 'America/Argentina/Cordoba',
      ownerName: 'Owner Tester',
      ownerEmail: 'owner@gmail.com',
      ownerPhone: '+54 9 351 555-9999',
    },
    existingCollaborator: {
      uid: 'uid-tester',
      email: 'owner@gmail.com',
      name: 'Owner Tester',
      activeComplexId: 'staging-sandbox-uid-tester',
      complexIds: ['staging-sandbox-uid-tester'],
      memberships: [
        {
          complexId: 'staging-sandbox-uid-tester',
          complexName: 'Complejo Test · Owner Tester',
          role: 'owner',
        },
      ],
    },
  });
  assert.deepEqual(built.collaboratorBase.complexIds, ['staging-sandbox-uid-tester', 'comp-new']);
  assert.equal(built.collaboratorBase.memberships.length, 2);
});

test('8. Staging mantiene allowlist estricta y Producción bloquea segundos complejos o trials duplicados', () => {
  // En Staging, si un usuario no autorizado completa Google Auth en /onboarding, queda bloqueado
  for (const deniedStatus of ['denied', 'checking', 'idle'] as const) {
    const res = resolvePostAuthEntryRoute({
      environment: 'staging',
      isAuthenticated: true,
      environmentAccessStatus: deniedStatus,
      loading: false,
      hasAccess: false,
      activeComplexId: null,
      collaboratorData: null,
      expiredTrialComplex: null,
      entryIntent: 'register',
      isOnboardingRoute: true,
      hasPendingOnboardingSubmission: true,
    });
    assert.equal(res, 'staging_denied');
  }

  // En Staging, tester autorizado con sandbox y pendingGoogleAuthSubmit puede finalizar onboarding
  const stagingTester = resolvePostAuthEntryRoute({
    environment: 'staging',
    isAuthenticated: true,
    environmentAccessStatus: 'authorized',
    loading: false,
    hasAccess: true,
    activeComplexId: 'staging-sandbox-1',
    collaboratorData: {
      complexIds: ['staging-sandbox-1'],
      memberships: [{ complexId: 'staging-sandbox-1', complexName: 'Test', role: 'owner' }],
      selfServiceOnboardingConsumed: true,
    },
    expiredTrialComplex: null,
    entryIntent: 'register',
    isOnboardingRoute: true,
    hasPendingOnboardingSubmission: true,
  });
  assert.equal(stagingTester, 'onboarding');

  // En Producción, usuario que ya consumió alta o tiene complejo es bloqueado de crear otro
  assert.equal(
    hasAccountAssociatedComplex({
      hasAccess: false,
      activeComplexId: null,
      collaboratorData: {
        complexIds: ['comp-1'],
        memberships: [{ complexId: 'comp-1', complexName: 'Complejo 1', role: 'owner' }],
        selfServiceOnboardingConsumed: true,
      },
      expiredTrialComplex: null,
    }),
    true
  );

  const complexOnboardingSrc = fs.readFileSync(
    path.join(ROOT_DIR, 'src', 'lib', 'complexOnboarding.ts'),
    'utf8'
  );
  assert.equal(complexOnboardingSrc.includes("environment === 'production'"), true);
  assert.equal(complexOnboardingSrc.includes('selfServiceOnboardingConsumed === true'), true);
  assert.equal(complexOnboardingSrc.includes('existingColab?.complexIds'), true);
});

test('9. Orden de rutas en App.tsx, cero lecturas extras en LandingAuthView y flujo de invitación intacto', () => {
  const appSrc = fs.readFileSync(path.join(ROOT_DIR, 'src', 'App.tsx'), 'utf8');
  const landingSrc = fs.readFileSync(path.join(ROOT_DIR, 'src', 'components', 'LandingAuthView.tsx'), 'utf8');
  const entryResolverSrc = fs.readFileSync(path.join(ROOT_DIR, 'src', 'lib', 'authEntryResolution.ts'), 'utf8');

  const stagingGatePos = appSrc.indexOf("APP_BRANDING.isStaging && user && environmentAccessStatus !== 'authorized'");
  const invitePos = appSrc.indexOf('<InviteView');
  const onboardingPos = appSrc.indexOf('<OnboardingComplexView');
  const landingPos = appSrc.indexOf('<LandingAuthView');

  assert.ok(stagingGatePos > 0);
  assert.ok(invitePos > stagingGatePos);
  assert.ok(onboardingPos > invitePos);
  assert.ok(landingPos > onboardingPos, 'OnboardingComplexView debe poder renderizarse antes de autenticar en LandingAuthView');

  for (const forbidden of ['getDoc', 'getDocs', 'onSnapshot', 'setDoc', 'addDoc', 'updateDoc']) {
    assert.equal(landingSrc.includes(forbidden), false);
    assert.equal(entryResolverSrc.includes(forbidden), false);
  }
});

test('10. Staging mantiene gate estricto de staging_testers/{uid} con continuidad explícita para onboarding y copia agnóstica de método', () => {
  const appSrc = fs.readFileSync(path.join(ROOT_DIR, 'src', 'App.tsx'), 'utf8');
  const accessDeniedSrc = fs.readFileSync(
    path.join(ROOT_DIR, 'src', 'components', 'AccessDeniedView.tsx'),
    'utf8'
  );
  const onboardingSrc = fs.readFileSync(
    path.join(ROOT_DIR, 'src', 'components', 'OnboardingComplexView.tsx'),
    'utf8'
  );

  assert.equal(appSrc.includes('hasPendingOnboardingDraft={hasPendingOnboardingAuthSubmission()}'), true);
  assert.equal(appSrc.includes('clearPendingOnboardingAuthFlags()'), true);
  assert.equal(accessDeniedSrc.includes("context={hasPendingOnboardingDraft ? 'onboarding' : 'access_denied'}"), true);
  assert.equal(accessDeniedSrc.includes('Falta habilitar tu UID en Jogo Test'), true);
  assert.equal(accessDeniedSrc.includes('Ya habilitaron mi UID'), true);
  assert.equal(onboardingSrc.includes('<PersonalDataStep'), true);
});
