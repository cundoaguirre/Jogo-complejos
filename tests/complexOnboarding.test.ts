import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import tzlookup from '@photostructure/tz-lookup';
import {
  NominatimReverseGeocoder,
  normalizeNominatimResponse,
  resolveTimeZoneFromCoordinates,
  getSelectableTimeZones,
} from '../src/lib/geolocationTimezone';
import {
  ONBOARDING_TRIAL_DAYS,
  ONBOARDING_TRIAL_DURATION_MS,
  buildSelfServiceComplexPayloads,
  resolveAuthoritativeServerNowMs,
  validateComplexOnboardingInput,
  validateComplexOnboardingStep1,
  validateComplexOnboardingStep2,
  verifyGoogleIdentityMatchesDeclaredEmail,
  verifyOnboardingIdentityMatchesDeclaredEmail,
} from '../src/lib/complexOnboarding';
import { isComplexCommerciallyAuthorized } from '../src/lib/invitations';
import { evaluateBillingNoticeState } from '../src/lib/weeklyBilling';

const ROOT_DIR = path.resolve(import.meta.dirname, '..');

test('1. Validación por pasos (Mi complejo y Mis datos) rechaza campos inválidos y acepta payload completo', () => {
  const s1Err = validateComplexOnboardingStep1({
    name: 'A',
    country: '',
    province: '',
    locality: '',
    address: 'ab',
    timeZone: 'America/Invalid_Zone',
    coordinates: null,
    locationSource: 'manual',
  });
  assert.ok(s1Err.name);
  assert.ok(s1Err.country);
  assert.ok(s1Err.province);
  assert.ok(s1Err.locality);
  assert.ok(s1Err.address);
  assert.ok(s1Err.timeZone);
  assert.ok(s1Err.phone);

  const s1Ok = validateComplexOnboardingStep1({
    name: 'Complejo Norte',
    country: 'Argentina',
    countryCode: 'AR',
    province: 'Buenos Aires',
    locality: 'Ciudad Autónoma de Buenos Aires',
    address: 'Av. Libertador 4200',
    timeZone: 'America/Argentina/Buenos_Aires',
    coordinates: { lat: -34.564, lng: -58.435 },
    locationSource: 'gps',
    phone: '11 5555-0101',
    phoneCountryCode: 'AR',
  });
  assert.deepEqual(s1Ok, {});

  const s2Err = validateComplexOnboardingStep2({
    ownerName: '',
    ownerEmail: 'invalido',
    ownerPhone: '99',
  });
  assert.ok(s2Err.ownerName);
  assert.ok(s2Err.ownerEmail);
  assert.ok(s2Err.ownerPhone);

  const s2Ok = validateComplexOnboardingStep2({
    ownerName: 'Facundo Aguirre',
    ownerEmail: 'facundo@gmail.com',
    ownerPhone: '+54 9 351 600-1122',
  });
  assert.deepEqual(s2Ok, {});

  const fullOk = validateComplexOnboardingInput({
    name: 'Complejo Norte',
    country: 'Argentina',
    countryCode: 'AR',
    province: 'Buenos Aires',
    locality: 'Ciudad Autónoma de Buenos Aires',
    address: 'Av. Libertador 4200',
    coordinates: { lat: -34.564, lng: -58.435 },
    locationSource: 'gps',
    timeZone: 'America/Argentina/Buenos_Aires',
    phone: '11 5555-0101',
    phoneCountryCode: 'AR',
    ownerName: 'Facundo Aguirre',
    ownerEmail: 'facundo@gmail.com',
    ownerPhone: '+54 9 351 600-1122',
  });
  assert.deepEqual(fullOk, {});

  // Verificación de correo verificado e igualdad contra correo declarado
  assert.equal(verifyGoogleIdentityMatchesDeclaredEmail(null, 'facundo@gmail.com').code, 'unauthenticated');
  assert.equal(
    verifyGoogleIdentityMatchesDeclaredEmail(
      { uid: 'u1', email: 'facundo@gmail.com', emailVerified: false },
      'facundo@gmail.com'
    ).code,
    'email_unverified'
  );
  assert.equal(
    verifyGoogleIdentityMatchesDeclaredEmail(
      { uid: 'u1', email: 'otro@gmail.com', emailVerified: true },
      'facundo@gmail.com'
    ).code,
    'email_mismatch'
  );
  assert.equal(
    verifyGoogleIdentityMatchesDeclaredEmail(
      { uid: 'u1', email: 'Facundo@gmail.com', emailVerified: true },
      'facundo@gmail.com'
    ).ok,
    true
  );
});

test('2. Geocodificación inversa normaliza respuesta Nominatim y maneja errores HTTP/429 sin romper el flujo', async () => {
  const normalized = normalizeNominatimResponse({
    display_name: 'Av. Hipólito Yrigoyen 325, Nueva Córdoba, Córdoba, Argentina',
    address: {
      road: 'Av. Hipólito Yrigoyen',
      house_number: '325',
      city: 'Córdoba',
      state: 'Córdoba',
      country: 'Argentina',
      country_code: 'ar',
    },
  });

  assert.ok(normalized);
  assert.equal(normalized.address, 'Av. Hipólito Yrigoyen 325');
  assert.equal(normalized.locality, 'Córdoba');
  assert.equal(normalized.province, 'Córdoba');
  assert.equal(normalized.country, 'Argentina');
  assert.equal(normalized.countryCode, 'AR');

  const invalidResult = await new NominatimReverseGeocoder().reverseGeocode({ lat: 999, lng: 0 });
  assert.equal(invalidResult.ok, false);
  assert.equal(invalidResult.errorCode, 'invalid_coordinates');

  const originalFetch = globalThis.fetch;
  try {
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({}), { status: 429 })) as typeof fetch;

    const rateLimited = await new NominatimReverseGeocoder().reverseGeocode({
      lat: -31.4201,
      lng: -64.1888,
    });
    assert.equal(rateLimited.ok, false);
    assert.equal(rateLimited.errorCode, 'rate_limited');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('3. Detección automática offline de zona horaria IANA desde coordenadas y fallback seguro', async () => {
  const cases: Array<{ name: string; coords: { lat: number; lng: number }; expectedPrefix: string }> = [
    { name: 'Buenos Aires', coords: { lat: -34.6037, lng: -58.3816 }, expectedPrefix: 'America/Argentina/' },
    { name: 'Córdoba', coords: { lat: -31.4201, lng: -64.1888 }, expectedPrefix: 'America/Argentina/Cordoba' },
    { name: 'Montevideo', coords: { lat: -34.9011, lng: -56.1645 }, expectedPrefix: 'America/Montevideo' },
    { name: 'Santiago', coords: { lat: -33.4489, lng: -70.6693 }, expectedPrefix: 'America/Santiago' },
    { name: 'Madrid', coords: { lat: 40.4168, lng: -3.7038 }, expectedPrefix: 'Europe/Madrid' },
    { name: 'New York', coords: { lat: 40.7128, lng: -74.006 }, expectedPrefix: 'America/New_York' },
  ];

  for (const item of cases) {
    const resolved = await resolveTimeZoneFromCoordinates(item.coords, { lookupFn: tzlookup });
    assert.equal(resolved.source, 'coordinates');
    assert.ok(
      resolved.timeZone.startsWith(item.expectedPrefix),
      `Esperado ${item.expectedPrefix} para ${item.name}, recibido ${resolved.timeZone}`
    );
  }

  const invalidTz = await resolveTimeZoneFromCoordinates({ lat: 999, lng: -999 }, { lookupFn: tzlookup });
  assert.notEqual(invalidTz.source, 'coordinates');

  const options = getSelectableTimeZones('Europe/Berlin');
  assert.equal(options[0]?.id, 'Europe/Berlin');
});

test('4. buildSelfServiceComplexPayloads genera prueba exacta de 7 días, respeta membresías previas en Staging y guarda datos geográficos y personales', () => {
  const nowMs = Date.UTC(2026, 5, 1, 15, 0, 0);
  const built = buildSelfServiceComplexPayloads({
    complexId: 'comp-onboarding-1',
    user: {
      uid: 'uid-tester-1',
      email: 'google-owner@gmail.com',
      displayName: 'Google Owner',
      photoURL: null,
    },
    input: {
      name: 'La Cancha Central',
      country: 'Argentina',
      countryCode: 'AR',
      province: 'Córdoba',
      locality: 'Córdoba',
      address: 'Bv. San Juan 500',
      coordinates: { lat: -31.42123456, lng: -64.18987654 },
      locationSource: 'map',
      timeZone: 'America/Argentina/Cordoba',
      ownerName: 'Facundo Tester',
      ownerEmail: 'google-owner@gmail.com',
      ownerPhone: '+54 9 351 999-8877',
    },
    existingCollaborator: {
      uid: 'uid-tester-1',
      email: 'google-owner@gmail.com',
      name: 'Google Owner',
      activeComplexId: 'staging-sandbox-uid-tester-1',
      complexIds: ['staging-sandbox-uid-tester-1'],
      memberships: [
        {
          complexId: 'staging-sandbox-uid-tester-1',
          complexName: 'Complejo Test · Google Owner',
          role: 'owner',
        },
      ],
    },
    nowMs,
  });

  assert.equal(ONBOARDING_TRIAL_DAYS, 7);
  assert.equal(built.complexPayload.id, 'comp-onboarding-1');
  assert.equal(built.complexPayload.country, 'Argentina');
  assert.equal(built.complexPayload.province, 'Córdoba');
  assert.equal(built.complexPayload.locality, 'Córdoba');
  assert.equal(built.complexPayload.address, 'Bv. San Juan 500');
  assert.equal('email' in built.complexPayload, false, 'No debe asumir el email personal como email comercial del complejo');
  assert.equal('phone' in built.complexPayload, false);
  assert.equal(built.complexPayload.ownerUid, 'uid-tester-1');
  assert.equal('ownerEmail' in built.complexPayload, false, 'En Staging no debe exponer ownerEmail en complejos/{cid}');
  assert.equal('ownerName' in built.complexPayload, false, 'En Staging no debe exponer ownerName en complejos/{cid}');
  assert.equal('ownerPhone' in built.complexPayload, false);
  assert.equal(built.privateOwnerPayload?.ownerEmail, 'google-owner@gmail.com');
  assert.equal(built.privateOwnerPayload?.ownerName, 'Facundo Tester');
  assert.equal(built.complexPayload.clientStatus, 'trial');
  assert.equal(built.complexPayload.onboardingSource, 'self_service');
  assert.equal(built.complexPayload.isActivated, true);
  assert.equal(built.complexPayload.activatedAt, null);
  assert.equal(built.complexPayload.timeZone, 'America/Argentina/Cordoba');
  assert.deepEqual(built.complexPayload.coordinates, { lat: -31.421235, lng: -64.189877 });
  assert.equal(built.trialWindow.trialEndsAtMs, nowMs + ONBOARDING_TRIAL_DURATION_MS);

  assert.equal(built.memberPayload.role, 'owner');
  assert.equal(built.collaboratorBase.phone, '+5493519998877');
  assert.equal(built.collaboratorBase.firstName, 'Facundo');
  assert.equal(built.collaboratorBase.lastName, 'Tester');
  assert.equal(built.collaboratorBase.activeComplexId, 'comp-onboarding-1');
  assert.deepEqual(built.collaboratorBase.complexIds, [
    'staging-sandbox-uid-tester-1',
    'comp-onboarding-1',
  ]);
  assert.equal(built.collaboratorBase.memberships.length, 2);
  assert.equal(built.collaboratorBase.selfServiceOnboardingConsumed, true);
  assert.equal(built.collaboratorBase.selfServiceComplexId, 'comp-onboarding-1');
});

test('5. Prueba gratuita de 7 días autoriza días 1–6 y bloquea al vencerse en Producción (Staging mantiene bypass)', () => {
  const startMs = Date.UTC(2026, 6, 1, 12, 0, 0);
  const endsAtMs = startMs + ONBOARDING_TRIAL_DURATION_MS;
  const trialComplex = {
    id: 'comp-trial',
    name: 'Complejo Trial',
    clientStatus: 'trial',
    trialStartedAt: new Date(startMs),
    trialEndsAt: new Date(endsAtMs),
  };

  // Día 1 y día 6 autorizados en Producción
  assert.equal(
    isComplexCommerciallyAuthorized(trialComplex, startMs + 1000, 'production'),
    true
  );
  assert.equal(
    isComplexCommerciallyAuthorized(trialComplex, endsAtMs - 60_000, 'production'),
    true
  );

  // Vencido exactamente en trialEndsAt -> bloqueado en Producción
  assert.equal(
    isComplexCommerciallyAuthorized(trialComplex, endsAtMs, 'production'),
    false
  );
  // En Staging se mantiene bypass comercial para testers
  assert.equal(
    isComplexCommerciallyAuthorized(trialComplex, endsAtMs + 86_400_000, 'staging'),
    true
  );

  // Días tempranos (día 2, quedan 5 días) -> sin aviso anticipado bloqueante
  const noticeEarly = evaluateBillingNoticeState(
    'comp-trial',
    trialComplex,
    [],
    new Date(startMs + 2 * 24 * 60 * 60 * 1000),
    [],
    'production'
  );
  assert.equal(noticeEarly.type, null);
  assert.equal(noticeEarly.isBlockedByDebt, false);

  // Últimos 3 días (día 5, quedan 2 días) -> aviso de trial restante
  const noticeLate = evaluateBillingNoticeState(
    'comp-trial',
    trialComplex,
    [],
    new Date(startMs + 5 * 24 * 60 * 60 * 1000),
    [],
    'production'
  );
  assert.equal(noticeLate.type, 'trial');
  assert.equal(noticeLate.trialDaysRemaining, 2);
  assert.equal(noticeLate.isBlockedByDebt, false);
});

test('6. Auditoría estática de reglas, bienvenida aprobada y alcance Fase 1 sin modificar InviteView/MembersModal', () => {
  const prodRules = fs.readFileSync(path.join(ROOT_DIR, 'firestore.rules'), 'utf8');
  const stagingRules = fs.readFileSync(path.join(ROOT_DIR, 'firestore.staging.rules'), 'utf8');
  const welcomeSrc = fs.readFileSync(path.join(ROOT_DIR, 'src', 'components', 'WelcomeCelebrationModal.tsx'), 'utf8');

  assert.equal(prodRules.includes('isValidSelfServiceComplexCreate'), true);
  assert.equal(prodRules.includes('isLegitimateSelfServiceOnboardingCollaboratorCreate'), true);
  assert.equal(prodRules.includes('isLegitimateSelfServiceOnboardingCollaboratorUpdate'), true);
  assert.equal(prodRules.includes('selfServiceOnboardingConsumed'), true);
  assert.equal(prodRules.includes('staging_testers'), false);

  assert.equal(stagingRules.includes('selfServiceOnboardingConsumed'), true);
  assert.equal(stagingRules.includes('selfServiceComplexId'), true);
  assert.equal(stagingRules.includes("onboardingSource != 'self_service'"), true);

  assert.equal(welcomeSrc.includes('¡Tu complejo ya es parte de Jogo!'), true);
  assert.equal(welcomeSrc.includes('Organizar reservas'), true);
  assert.equal(welcomeSrc.includes('Gestionar finanzas'), true);
  assert.equal(welcomeSrc.includes('Administrar clientes y equipo'), true);
  assert.equal(welcomeSrc.includes('Seguir la actividad del complejo'), true);
  assert.equal(welcomeSrc.includes('días gratuitos'), true);
});

test('7. Prueba de 7 días resuelve hora autoritativa del servidor aunque el reloj del dispositivo esté adelantado o atrasado', async () => {
  const realServerUtcMs = Date.UTC(2026, 7, 10, 18, 30, 0);
  const serverDateHeader = new Date(realServerUtcMs).toUTCString();

  // Caso A: reloj del dispositivo adelantado +3 días, cabecera HTTP Date autoritativa
  const fastClockMs = realServerUtcMs + 3 * 24 * 60 * 60 * 1000;
  const resolvedFast = await resolveAuthoritativeServerNowMs({
    origin: 'https://jogo.app',
    fallbackNowMs: () => fastClockMs,
    fetchImpl: (async () =>
      new Response(null, {
        status: 200,
        headers: { Date: serverDateHeader },
      })) as typeof fetch,
  });
  assert.equal(resolvedFast.source, 'http_date');
  assert.equal(resolvedFast.nowMs, realServerUtcMs);

  // Caso B: reloj del dispositivo atrasado -2 días, falla HTTP HEAD y usa issuedAtTime del token Auth
  const slowClockMs = realServerUtcMs - 2 * 24 * 60 * 60 * 1000;
  const resolvedAuthFallback = await resolveAuthoritativeServerNowMs({
    origin: 'https://jogo.app',
    fallbackNowMs: () => slowClockMs,
    fetchImpl: (async () => {
      throw new Error('network error');
    }) as typeof fetch,
    user: {
      uid: 'uid-clock-skew',
      getIdTokenResult: async () => ({
        issuedAtTime: new Date(realServerUtcMs).toUTCString(),
      }),
    },
  });
  assert.equal(resolvedAuthFallback.source, 'auth_token');
  assert.equal(resolvedAuthFallback.nowMs, realServerUtcMs);

  // Al construir payloads con la hora del servidor, trialEndsAt es exactamente realServerUtcMs + 7d
  const built = buildSelfServiceComplexPayloads({
    complexId: 'comp-server-time',
    user: { uid: 'uid-clock', email: 'clock@complejo.com', displayName: 'Owner', photoURL: null },
    input: {
      name: 'Complejo Hora Real',
      country: 'Argentina',
      province: 'Córdoba',
      locality: 'Córdoba',
      address: 'Av. Vélez Sarsfield 200',
      locationSource: 'manual',
      timeZone: 'America/Argentina/Cordoba',
      ownerName: 'Owner Clock',
      ownerEmail: 'clock@complejo.com',
      ownerPhone: '+54 9 351 555-1234',
    },
    nowMs: resolvedFast.nowMs,
  });
  assert.equal(built.trialWindow.trialEndsAtMs, realServerUtcMs + ONBOARDING_TRIAL_DURATION_MS);
});

test('8. Normalización consistente de ownerEmail (minúsculas/trim) en identidad, payloads y reglas Firestore', () => {
  const identity = verifyOnboardingIdentityMatchesDeclaredEmail(
    { uid: 'u-case', email: '  Owner.Case@Gmail.COM ', emailVerified: true },
    'owner.case@gmail.com',
    'email_password'
  );
  assert.equal(identity.ok, true);
  assert.equal(identity.verifiedEmail, 'owner.case@gmail.com');

  const built = buildSelfServiceComplexPayloads({
    complexId: 'comp-case-email',
    environment: 'staging',
    user: {
      uid: 'u-case',
      email: '  Owner.Case@Gmail.COM ',
      displayName: 'Owner Case',
      photoURL: null,
    },
    input: {
      name: 'Complejo Case',
      country: 'Argentina',
      province: 'Córdoba',
      locality: 'Córdoba',
      address: 'Calle 100',
      locationSource: 'manual',
      timeZone: 'America/Argentina/Cordoba',
      ownerName: 'Owner Case',
      ownerEmail: '  OWNER.CASE@GMAIL.COM  ',
      ownerPhone: '+54 9 351 555-7777',
    },
    nowMs: Date.UTC(2026, 7, 10, 12, 0, 0),
  });

  assert.equal('ownerEmail' in built.complexPayload, false);
  assert.equal(built.privateOwnerPayload?.ownerEmail, 'owner.case@gmail.com');
  assert.equal('email' in built.complexPayload, false);
  assert.equal(built.memberPayload.email, 'owner.case@gmail.com');
  assert.equal(built.collaboratorBase.email, 'owner.case@gmail.com');

  const builtProd = buildSelfServiceComplexPayloads({
    complexId: 'comp-case-email-prod',
    environment: 'production',
    user: {
      uid: 'u-case',
      email: '  Owner.Case@Gmail.COM ',
      displayName: 'Owner Case',
      photoURL: null,
    },
    input: {
      name: 'Complejo Case Prod',
      country: 'Argentina',
      province: 'Córdoba',
      locality: 'Córdoba',
      address: 'Calle 100',
      locationSource: 'manual',
      timeZone: 'America/Argentina/Cordoba',
      ownerName: 'Owner Case',
      ownerEmail: '  OWNER.CASE@GMAIL.COM  ',
      ownerPhone: '+54 9 351 555-7777',
    },
    nowMs: Date.UTC(2026, 7, 10, 12, 0, 0),
  });
  assert.equal(builtProd.complexPayload.ownerEmail, 'owner.case@gmail.com');
  assert.equal('ownerName' in builtProd.complexPayload, false);
  assert.equal('email' in builtProd.complexPayload, false);
  assert.equal(builtProd.collaboratorBase.email, 'owner.case@gmail.com');
  assert.equal(builtProd.collaboratorBase.firstName, 'Owner');
  assert.equal(builtProd.collaboratorBase.lastName, 'Case');
  assert.equal(builtProd.collaboratorBase.phone, '+5493515557777');

  const prodRules = fs.readFileSync(path.join(ROOT_DIR, 'firestore.rules'), 'utf8');
  assert.equal(
    prodRules.includes('request.resource.data.ownerEmail.lower() == request.auth.token.email.lower()'),
    true
  );
  assert.equal(
    prodRules.includes("request.resource.data.trialEndsAt >= request.time + duration.value(7, 'd') - duration.value(15, 'm')"),
    true
  );
});
