import test, { after, before, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import React, { act } from 'react';
import type { Root } from 'react-dom/client';
import { JSDOM } from 'jsdom';
import tzlookup from '@photostructure/tz-lookup';
import {
  GeolocationProvider,
  requestBrowserGeolocation,
} from '../src/lib/geolocationProvider';
import {
  NominatimReverseGeocoder,
  ReverseGeocodingService,
  buildReverseGeocodeCacheKey,
  normalizeNominatimResponse,
} from '../src/lib/reverseGeocodingService';
import { resolveLocationFromCoordinates } from '../src/lib/locationResolution';
import { resolveTimeZoneFromCoordinates } from '../src/lib/geolocationTimezone';
import {
  loadOnboardingDraft,
  saveOnboardingDraft,
} from '../src/lib/onboardingDraftStorage';

import { OnboardingComplexView } from '../src/components/OnboardingComplexView';

const ROOT_DIR = path.resolve(import.meta.dirname, '..');

let dom: JSDOM;
let container: HTMLDivElement;
let root: Root | null = null;
let createRootFn: typeof import('react-dom/client').createRoot;

function makePosition(lat: number, lng: number, accuracy: number = 18): GeolocationPosition {
  return {
    coords: {
      latitude: lat,
      longitude: lng,
      accuracy,
      altitude: null,
      altitudeAccuracy: null,
      heading: null,
      speed: null,
      toJSON: () => ({}),
    },
    timestamp: Date.now(),
    toJSON: () => ({}),
  } as GeolocationPosition;
}

function makePositionError(code: number, message: string): GeolocationPositionError {
  return {
    code,
    message,
    PERMISSION_DENIED: 1,
    POSITION_UNAVAILABLE: 2,
    TIMEOUT: 3,
  } as GeolocationPositionError;
}

before(async () => {
  dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
    url: 'https://staging.jogo.app/onboarding',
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

// ============================================================================
// FASE 1 & 8: metadata.json y aislamiento de módulos geográficos
// ============================================================================

test('1. metadata.json declara geolocation preservando name, description y majorCapabilities, y módulos geográficos tienen 0 dependencias Firestore', () => {
  const metadata = JSON.parse(
    fs.readFileSync(path.join(ROOT_DIR, 'metadata.json'), 'utf8')
  );
  assert.equal(metadata.name, 'Jogo');
  assert.equal(Array.isArray(metadata.requestFramePermissions), true);
  assert.equal(metadata.requestFramePermissions.includes('geolocation'), true);
  assert.deepEqual(metadata.majorCapabilities, ['MAJOR_CAPABILITY_SERVER_SIDE_GEMINI_API']);

  const geoFiles = [
    'src/lib/geolocationProvider.ts',
    'src/lib/reverseGeocodingService.ts',
    'src/lib/geolocationTimezone.ts',
    'src/lib/locationResolution.ts',
    'src/components/OnboardingLocationMap.tsx',
  ];
  for (const relPath of geoFiles) {
    const content = fs.readFileSync(path.join(ROOT_DIR, relPath), 'utf8');
    assert.equal(content.includes('firebase/firestore'), false, `${relPath} no debe importar Firestore`);
    assert.equal(content.includes('onSnapshot'), false, `${relPath} no debe registrar listeners Firestore`);
  }
});

// ============================================================================
// FASE 2: GeolocationProvider — todos los estados y diagnóstico
// ============================================================================

test('2. GeolocationProvider: permiso concedido, permiso denegado, policy_blocked y estado ambiguo', async () => {
  // Permiso concedido
  const grantedRes = await requestBrowserGeolocation(
    {},
    {
      isSecureContext: true,
      isInIframe: true,
      permissionsPolicy: { allowsFeature: () => true },
      permissions: { query: async () => ({ state: 'granted' }) },
      geolocation: {
        getCurrentPosition: (ok) => ok(makePosition(-31.4201234, -64.1887654, 12.4)),
      },
    }
  );
  assert.equal(grantedRes.ok, true);
  assert.equal(grantedRes.status, 'granted');
  assert.deepEqual(grantedRes.coordinates, { lat: -31.420123, lng: -64.188765 });
  assert.equal(grantedRes.accuracyMeters, 12);

  // Permiso denegado confirmado por Permissions API (sin política bloqueante)
  const deniedRes = await requestBrowserGeolocation(
    {},
    {
      isSecureContext: true,
      isInIframe: false,
      permissionsPolicy: { allowsFeature: () => true },
      permissions: { query: async () => ({ state: 'denied' }) },
      geolocation: {
        getCurrentPosition: (_ok, err) =>
          err?.(makePositionError(1, 'User denied Geolocation')),
      },
    }
  );
  assert.equal(deniedRes.ok, false);
  assert.equal(deniedRes.status, 'permission_denied');
  assert.equal(deniedRes.errorCode, 'permission_denied');

  // Restricción de política explícita vía Permissions-Policy API
  let getCurrentPositionCalled = false;
  const policyApiRes = await requestBrowserGeolocation(
    {},
    {
      isSecureContext: true,
      isInIframe: true,
      permissionsPolicy: { allowsFeature: () => false },
      geolocation: {
        getCurrentPosition: () => {
          getCurrentPositionCalled = true;
        },
      },
    }
  );
  assert.equal(getCurrentPositionCalled, false);
  assert.equal(policyApiRes.ok, false);
  assert.equal(policyApiRes.status, 'policy_blocked');
  assert.equal(policyApiRes.errorCode, 'policy_blocked');

  // Restricción de política explícita vía mensaje del navegador
  const policyMsgRes = await requestBrowserGeolocation(
    {},
    {
      isSecureContext: true,
      isInIframe: true,
      permissionsPolicy: null,
      permissions: null,
      geolocation: {
        getCurrentPosition: (_ok, err) =>
          err?.(
            makePositionError(
              1,
              'Geolocation has been disabled in this document by permissions policy.'
            )
          ),
      },
    }
  );
  assert.equal(policyMsgRes.ok, false);
  assert.equal(policyMsgRes.status, 'policy_blocked');
  assert.equal(policyMsgRes.errorCode, 'policy_blocked');
  assert.match(policyMsgRes.diagnosticDetail || '', /permissions policy/i);

  // Caso ambiguo en iframe sin Permissions API / sin evidencia de política: NO inferir rechazo del usuario
  const ambiguousRes = await requestBrowserGeolocation(
    {},
    {
      isSecureContext: true,
      isInIframe: true,
      permissionsPolicy: null,
      permissions: {
        query: async () => {
          throw new Error('Permissions API unsupported');
        },
      },
      geolocation: {
        getCurrentPosition: (_ok, err) => err?.(makePositionError(1, 'Origin denied')),
      },
    }
  );
  assert.equal(ambiguousRes.ok, false);
  assert.equal(ambiguousRes.status, 'ambiguous');
  assert.equal(ambiguousRes.errorCode, 'ambiguous');
  assert.equal(ambiguousRes.message?.toLowerCase().includes('no diste permiso'), false);
  assert.match(ambiguousRes.diagnosticDetail || '', /cannot_distinguish_denial_vs_policy/);
});

test('3. GeolocationProvider: contexto inseguro, API no disponible, posición no disponible, timeout y coordenadas inválidas', async () => {
  // Contexto inseguro
  const insecureRes = await requestBrowserGeolocation(
    {},
    {
      isSecureContext: false,
      geolocation: { getCurrentPosition: () => {} },
    }
  );
  assert.equal(insecureRes.ok, false);
  assert.equal(insecureRes.status, 'insecure_context');
  assert.equal(insecureRes.errorCode, 'insecure_context');

  // API no disponible
  const unsupportedRes = await requestBrowserGeolocation(
    {},
    {
      isSecureContext: true,
      geolocation: null,
    }
  );
  assert.equal(unsupportedRes.ok, false);
  assert.equal(unsupportedRes.status, 'unsupported');
  assert.equal(unsupportedRes.errorCode, 'unsupported');

  // Posición no disponible (error code 2)
  const unavailableRes = await requestBrowserGeolocation(
    {},
    {
      isSecureContext: true,
      geolocation: {
        getCurrentPosition: (_ok, err) => err?.(makePositionError(2, 'Location unknown')),
      },
    }
  );
  assert.equal(unavailableRes.ok, false);
  assert.equal(unavailableRes.status, 'position_unavailable');
  assert.equal(unavailableRes.errorCode, 'position_unavailable');

  // Timeout (error code 3)
  const timeoutRes = await requestBrowserGeolocation(
    {},
    {
      isSecureContext: true,
      geolocation: {
        getCurrentPosition: (_ok, err) => err?.(makePositionError(3, 'Timed out')),
      },
    }
  );
  assert.equal(timeoutRes.ok, false);
  assert.equal(timeoutRes.status, 'timeout');
  assert.equal(timeoutRes.errorCode, 'timeout');

  // Coordenadas inválidas (NaN / fuera de rango)
  const provider = new GeolocationProvider({
    isSecureContext: true,
    geolocation: {
      getCurrentPosition: (ok) => ok(makePosition(NaN, 250)),
    },
  });
  const invalidCoordsRes = await provider.getCurrentPosition();
  assert.equal(invalidCoordsRes.ok, false);
  assert.equal(invalidCoordsRes.errorCode, 'position_unavailable');
  assert.match(invalidCoordsRes.diagnosticDetail || '', /invalid_coordinates/);
});

// ============================================================================
// FASE 3: ReverseGeocodingService — Nominatim, caché, dedup, cancelación
// ============================================================================

test('4. ReverseGeocodingService: respuesta completa, respuesta parcial sin inventar campos y caché por coordenadas normalizadas', async () => {
  // Normalización parcial NO fabrica address a partir de display_name
  const partialParsed = normalizeNominatimResponse({
    display_name: 'Córdoba, Argentina',
    address: {
      city: 'Córdoba',
      state: 'Córdoba',
      country: 'Argentina',
      country_code: 'ar',
    },
  });
  assert.ok(partialParsed);
  assert.equal(partialParsed.address, '');
  assert.equal(partialParsed.locality, 'Córdoba');
  assert.equal(partialParsed.country, 'Argentina');

  let fetchCalls = 0;
  let mode: 'complete' | 'partial' = 'complete';
  const service = new ReverseGeocodingService({
    fetchFn: (async () => {
      fetchCalls += 1;
      if (mode === 'complete') {
        return new Response(
          JSON.stringify({
            display_name: 'Av. Colón 450, Córdoba, Córdoba, Argentina',
            address: {
              road: 'Av. Colón',
              house_number: '450',
              city: 'Córdoba',
              state: 'Córdoba',
              country: 'Argentina',
              country_code: 'ar',
            },
          }),
          { status: 200 }
        );
      }
      return new Response(
        JSON.stringify({
          display_name: 'Maldonado, Uruguay',
          address: {
            state: 'Maldonado',
            country: 'Uruguay',
            country_code: 'uy',
          },
        }),
        { status: 200 }
      );
    }) as typeof fetch,
  });

  // Primera consulta completa
  const res1 = await service.reverseGeocode({ lat: -31.416681, lng: -64.183721 });
  assert.equal(res1.ok, true);
  assert.equal(res1.completeness, 'complete');
  assert.equal(res1.source, 'nominatim');
  assert.equal(res1.fromCache, false);
  assert.equal(res1.data?.address, 'Av. Colón 450');
  assert.equal(fetchCalls, 1);

  // Coordenada equivalente dentro de la precisión normalizada reutiliza caché sin fetch
  assert.equal(
    buildReverseGeocodeCacheKey({ lat: -31.416681, lng: -64.183721 }),
    buildReverseGeocodeCacheKey({ lat: -31.416684, lng: -64.183719 })
  );
  const resCached = await service.reverseGeocode({ lat: -31.416684, lng: -64.183719 });
  assert.equal(resCached.ok, true);
  assert.equal(resCached.source, 'cache');
  assert.equal(resCached.fromCache, true);
  assert.equal(fetchCalls, 1);

  // Coordenada diferente NO reutiliza la respuesta antigua y clasifica parcial correctamente
  mode = 'partial';
  const resPartial = await service.reverseGeocode({ lat: -34.909, lng: -54.95 });
  assert.equal(resPartial.ok, true);
  assert.equal(resPartial.completeness, 'partial');
  assert.equal(resPartial.data?.country, 'Uruguay');
  assert.equal(resPartial.data?.countryCode, 'UY');
  assert.equal(resPartial.data?.address, '');
  assert.equal(fetchCalls, 2);
});

test('5. ReverseGeocodingService: errores (red, timeout, 429) NO se cachean, deduplica simultáneas y cancela obsoletas', async () => {
  let fetchCount = 0;
  let behavior: 'network_error' | 'rate_limited' | 'timeout' | 'slow_ok' = 'network_error';

  const service = new ReverseGeocodingService({
    defaultTimeoutMs: 40,
    fetchFn: ((_url: any, init?: RequestInit) => {
      fetchCount += 1;
      if (behavior === 'network_error') {
        return Promise.reject(new Error('Network down'));
      }
      if (behavior === 'rate_limited') {
        return Promise.resolve(new Response(JSON.stringify({}), { status: 429 }));
      }
      if (behavior === 'timeout') {
        return new Promise((_resolve, reject) => {
          init?.signal?.addEventListener(
            'abort',
            () => {
              const abortErr: any = new Error('Aborted');
              abortErr.name = 'AbortError';
              reject(abortErr);
            },
            { once: true }
          );
        });
      }
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          resolve(
            new Response(
              JSON.stringify({
                address: {
                  road: 'Bv. Illia',
                  house_number: '200',
                  city: 'Córdoba',
                  state: 'Córdoba',
                  country: 'Argentina',
                  country_code: 'ar',
                },
              }),
              { status: 200 }
            )
          );
        }, 25);
        init?.signal?.addEventListener(
          'abort',
          () => {
            clearTimeout(timer);
            const abortErr: any = new Error('Aborted');
            abortErr.name = 'AbortError';
            reject(abortErr);
          },
          { once: true }
        );
      });
    }) as typeof fetch,
  });

  const targetCoords = { lat: -31.425, lng: -64.185 };

  // Error de red
  const netErr = await service.reverseGeocode(targetCoords);
  assert.equal(netErr.ok, false);
  assert.equal(netErr.errorCode, 'network_error');

  // HTTP 429
  behavior = 'rate_limited';
  const rateErr = await service.reverseGeocode(targetCoords);
  assert.equal(rateErr.ok, false);
  assert.equal(rateErr.errorCode, 'rate_limited');

  // Timeout
  behavior = 'timeout';
  const timeoutErr = await service.reverseGeocode(targetCoords, { timeoutMs: 25 });
  assert.equal(timeoutErr.ok, false);
  assert.equal(timeoutErr.errorCode, 'timeout');
  assert.equal(service.getCacheSize(), 0, 'Errores temporales nunca deben cachearse');

  // Deduplicación de dos solicitudes simultáneas tras errores previos -> 1 único fetch HTTP y reintento exitoso
  behavior = 'slow_ok';
  const prevFetchCount = fetchCount;
  const [dedupA, dedupB] = await Promise.all([
    service.reverseGeocode(targetCoords, { timeoutMs: 500 }),
    service.reverseGeocode({ lat: -31.425001, lng: -64.184999 }, { timeoutMs: 500 }),
  ]);
  assert.equal(fetchCount - prevFetchCount, 1, 'Solo debe ejecutarse 1 fetch HTTP simultáneo');
  assert.equal(dedupA.ok, true);
  assert.equal(dedupB.ok, true);
  assert.equal(dedupB.deduplicated, true);

  // Cancelación de solicitud obsoleta mediante AbortController
  const cancelCoords = { lat: -34.6037, lng: -58.3816 };
  const abortController = new AbortController();
  const pendingCancelled = service.reverseGeocode(cancelCoords, {
    signal: abortController.signal,
    timeoutMs: 500,
  });
  abortController.abort();
  const cancelledRes = await pendingCancelled;
  assert.equal(cancelledRes.ok, false);
  assert.equal(cancelledRes.errorCode, 'aborted');
});

// ============================================================================
// FASE 4 & 5: Resolución geográfica e integración en OnboardingComplexView
// ============================================================================

test('6. Resolución geográfica mantiene timezone offline cuando Nominatim falla y OnboardingComplexView orquesta GPS, mapa y prefijos manuales', async () => {
  // 6A. resolveLocationFromCoordinates preserva coordenadas + timezone si falla Nominatim
  const failingGeocoder = new ReverseGeocodingService({
    fetchFn: (async () =>
      new Response(JSON.stringify({}), { status: 503 })) as typeof fetch,
  });
  const partialRes = await resolveLocationFromCoordinates(
    { lat: -34.9011, lng: -56.1645 },
    {
      coordinateSource: 'gps',
      lookupFn: tzlookup,
      adapter: failingGeocoder,
    }
  );
  assert.equal(partialRes.completeness, 'partial');
  assert.equal(partialRes.timeZone, 'America/Montevideo');
  assert.equal(partialRes.timeZoneSource, 'coordinates');
  assert.equal(partialRes.reverseGeocodeOk, false);
  assert.deepEqual(partialRes.coordinates, { lat: -34.9011, lng: -56.1645 });

  // 6B. Flujo completo en OnboardingComplexView
  const renderedMarkerCoords: Array<{ lat: number; lng: number } | null> = [];
  let currentGeoResult: any = {
    ok: true,
    status: 'granted',
    coordinates: { lat: -34.9011, lng: -56.1645 },
  };
  let currentLocationResult: any = {
    completeness: 'complete',
    coordinates: { lat: -34.9011, lng: -56.1645 },
    country: 'Uruguay',
    countryCode: 'UY',
    province: 'Montevideo',
    locality: 'Montevideo',
    address: 'Av. 18 de Julio 1234',
    timeZone: 'America/Montevideo',
    timeZoneSource: 'coordinates',
    coordinateSource: 'gps',
    geocodeSource: 'nominatim',
    sources: ['gps', 'nominatim'],
    reverseGeocodeOk: true,
  };

  let gpsCalls = 0;
  let resolveLocationCalls = 0;

  const StubMap: React.FC<{
    coordinates: { lat: number; lng: number } | null;
    onChangeCoordinates: (coords: { lat: number; lng: number }) => void;
  }> = ({ coordinates }) => {
    renderedMarkerCoords.push(coordinates);
    return React.createElement('div', { 'data-testid': 'stub-map' });
  };

  const renderOnboarding = async () => {
    await act(async () => {
      root!.render(
        React.createElement(OnboardingComplexView, {
          user: null,
          environment: 'staging',
          onAuthenticateWithGoogle: async () => null,
          onLogout: async () => {},
          onCancel: () => {},
          onSuccess: async () => {},
          locationDepsOverride: {
            requestGeolocation: async () => {
              gpsCalls += 1;
              return currentGeoResult;
            },
            resolveTimeZone: async (coords) =>
              resolveTimeZoneFromCoordinates(coords, { lookupFn: tzlookup }),
            resolveLocation: async () => {
              resolveLocationCalls += 1;
              return currentLocationResult;
            },
            mapComponent: StubMap,
          },
        })
      );
    });
  };

  saveOnboardingDraft({
    version: 2,
    step: 2,
    complexSubStep: 'location',
    name: '',
    country: '',
    countryCode: '',
    province: '',
    locality: '',
    address: '',
    coordinates: null,
    locationSource: 'manual',
    timeZone: 'America/Argentina/Buenos_Aires',
    tzAutoDetected: false,
    isManualAddressMode: false,
    phone: '',
    phoneCountryCode: 'CL',
    phoneCountryManual: true,
    ownerName: 'Juan Pérez',
    ownerEmail: 'juan@club.com',
    ownerPhone: '11 5555-6666',
    ownerPhoneCountryCode: 'AR',
    ownerPhoneCountryManual: true,
    pendingGoogleAuthSubmit: false,
    lastAuthError: null,
    updatedAtMs: Date.now(),
  });

  await renderOnboarding();
  assert.equal(gpsCalls, 0);
  assert.equal(resolveLocationCalls, 0);

  // Pulsar «Usar mi ubicación actual» -> completa campos y timezone (Uruguay) sin pisar elección manual CL ni teléfono personal AR
  const gpsBtn = Array.from(container.querySelectorAll('button')).find((b) =>
    (b.textContent || '').includes('Usar mi ubicación actual')
  ) as HTMLButtonElement;
  assert.ok(gpsBtn);

  await act(async () => {
    gpsBtn.click();
  });
  await new Promise((r) => setTimeout(r, 40));

  assert.equal(gpsCalls, 1);
  assert.equal(resolveLocationCalls, 1);
  assert.match(container.querySelector('#onboarding-country')?.textContent || '', /Uruguay/);
  assert.match(container.querySelector('#onboarding-province')?.textContent || '', /Montevideo/);
  assert.match(container.querySelector('#onboarding-locality')?.textContent || '', /Montevideo/);
  assert.equal((container.querySelector('#onboarding-address') as HTMLInputElement).value, 'Av. 18 de Julio 1234');

  // El prefijo elegido manualmente (CL) y el personal (AR) se mantienen intactos
  const draftAfterGps = loadOnboardingDraft();
  assert.equal(draftAfterGps?.country, 'Uruguay');
  assert.equal(draftAfterGps?.countryCode, 'UY');
  assert.equal(draftAfterGps?.timeZone, 'America/Montevideo');
  assert.equal(draftAfterGps?.tzAutoDetected, true);
  assert.equal(draftAfterGps?.phoneCountryCode, 'CL');
  assert.equal(draftAfterGps?.phoneCountryManual, true);
  assert.equal(draftAfterGps?.ownerPhoneCountryCode, 'AR');
  assert.equal(draftAfterGps?.ownerPhoneCountryManual, true);
  assert.deepEqual(draftAfterGps?.coordinates, { lat: -34.9011, lng: -56.1645 });

  // Si vuelve a fallar el GPS después de tener coordenadas válidas, NO borra las coordenadas existentes
  currentGeoResult = {
    ok: false,
    status: 'timeout',
    errorCode: 'timeout',
    message: 'La ubicación tardó demasiado en responder.',
  };
  await act(async () => {
    gpsBtn.click();
  });
  await new Promise((r) => setTimeout(r, 20));

  assert.match(container.textContent || '', /tardó demasiado en responder/i);
  assert.deepEqual(loadOnboardingDraft()?.coordinates, { lat: -34.9011, lng: -56.1645 });
  assert.equal(loadOnboardingDraft()?.locationSource, 'gps');

  // Si falla Nominatim al pedir GPS en nuevas coordenadas, conserva coordenadas y timezone local
  currentGeoResult = {
    ok: true,
    status: 'granted',
    coordinates: { lat: -31.4201, lng: -64.1888 },
  };
  currentLocationResult = {
    completeness: 'partial',
    coordinates: { lat: -31.4201, lng: -64.1888 },
    country: '',
    countryCode: '',
    province: '',
    locality: '',
    address: '',
    timeZone: 'America/Argentina/Cordoba',
    timeZoneSource: 'coordinates',
    coordinateSource: 'gps',
    geocodeSource: 'none',
    sources: ['gps', 'coordinates_only'],
    reverseGeocodeOk: false,
    reverseGeocodeErrorCode: 'network_error',
    reverseGeocodeMessage: 'Sin respuesta del servicio de direcciones.',
  };
  await act(async () => {
    gpsBtn.click();
  });
  await new Promise((r) => setTimeout(r, 20));

  assert.equal(loadOnboardingDraft()?.timeZone, 'America/Argentina/Cordoba');
  assert.deepEqual(loadOnboardingDraft()?.coordinates, { lat: -31.4201, lng: -64.1888 });
  assert.match(container.textContent || '', /Sin respuesta del servicio de direcciones/);

  // Recuperación del borrador en nuevo montaje NO ejecuta GPS ni Nominatim automáticamente
  const callsBeforeRestore = { gps: gpsCalls, loc: resolveLocationCalls };
  saveOnboardingDraft({
    ...loadOnboardingDraft()!,
    updatedAtMs: Date.now(),
  });
  await renderOnboarding();
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(gpsCalls, callsBeforeRestore.gps, 'Restaurar borrador no debe disparar GPS');
  assert.equal(
    resolveLocationCalls,
    callsBeforeRestore.loc,
    'Restaurar borrador no debe duplicar geocodificación inversa'
  );
  assert.equal(
    container.querySelector('[data-testid="stub-map"]'),
    null,
    'Pantalla 2A no debe renderizar mapa permanente'
  );
  assert.deepEqual(loadOnboardingDraft()?.coordinates, {
    lat: -31.4201,
    lng: -64.1888,
  });
});
