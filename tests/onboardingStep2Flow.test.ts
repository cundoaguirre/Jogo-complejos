import test, { before, after, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import React, { act } from 'react';
import { JSDOM } from 'jsdom';
import type { Root } from 'react-dom/client';
import {
  clearGeoCatalogCache,
  filterGeoCities,
  filterGeoCountries,
  getSubdivisionLabel,
  loadGeoCities,
  loadGeoCountries,
  loadGeoSubdivisions,
  matchGeoSubdivisionKey,
  resolveDefaultTimeZoneForCountry,
} from '../src/lib/geoCatalog';
import {
  clearOnboardingDraft,
  loadOnboardingDraft,
} from '../src/lib/onboardingDraftStorage';

let createRootFn: typeof import('react-dom/client').createRoot;
let OnboardingComplexView: typeof import('../src/components/OnboardingComplexView').OnboardingComplexView;

const ROOT_DIR = process.cwd();

let dom: JSDOM;
let container: HTMLDivElement;
let root: Root | null = null;
const prevGlobals: Record<string, any> = {};

function installDomGlobals() {
  dom = new JSDOM('<!doctype html><html><body></body></html>', {
    url: 'https://staging.jogo.app/onboarding',
  });
  const keys = [
    'window',
    'document',
    'navigator',
    'HTMLElement',
    'HTMLInputElement',
    'HTMLButtonElement',
    'HTMLSelectElement',
    'Event',
    'MouseEvent',
    'KeyboardEvent',
    'Node',
    'localStorage',
    'sessionStorage',
    'StorageEvent',
  ];
  for (const key of keys) {
    prevGlobals[key] = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, {
      configurable: true,
      writable: true,
      value: (dom.window as any)[key],
    });
  }
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
}

function restoreDomGlobals() {
  for (const [key, desc] of Object.entries(prevGlobals)) {
    if (desc) {
      Object.defineProperty(globalThis, key, desc);
    } else {
      delete (globalThis as any)[key];
    }
  }
}

function setNativeInputValue(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(
    dom.window.HTMLInputElement.prototype,
    'value'
  )?.set;
  setter?.call(input, value);
  input.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
  input.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
}

before(async () => {
  await import('../src/lib/firebase');
  installDomGlobals();
  const reactDomClient = await import('react-dom/client');
  createRootFn = reactDomClient.createRoot;
  const viewMod = await import('../src/components/OnboardingComplexView');
  OnboardingComplexView = viewMod.OnboardingComplexView;
});

after(() => {
  restoreDomGlobals();
});

beforeEach(() => {
  clearGeoCatalogCache();
  clearOnboardingDraft();
  container = dom.window.document.createElement('div');
  dom.window.document.body.innerHTML = '';
  dom.window.document.body.appendChild(container);
  root = createRootFn(container);
});

afterEach(async () => {
  if (root) {
    await act(async () => {
      root?.unmount();
    });
    root = null;
  }
  clearOnboardingDraft();
});

test('1. Catálogo geográfico local: licencia MIT, 0 Firestore, carga diferida por país y filtrado sin tildes', async () => {
  const catalogSrc = fs.readFileSync(path.join(ROOT_DIR, 'src/lib/geoCatalog.ts'), 'utf8');
  assert.doesNotMatch(catalogSrc, /firebase\/firestore/);
  assert.doesNotMatch(catalogSrc, /fetch\(/);
  assert.match(catalogSrc, /import\('countrycitystatejson\/client'\)/);

  const countries = await loadGeoCountries();
  assert.ok(countries.length >= 200);
  const filteredAr = filterGeoCountries(countries, 'argentina');
  assert.equal(filteredAr[0]?.code, 'AR');

  assert.equal(getSubdivisionLabel('AR'), 'Provincia');
  assert.equal(getSubdivisionLabel('UY'), 'Departamento');
  assert.equal(getSubdivisionLabel('MX'), 'Estado');
  assert.equal(getSubdivisionLabel('CL'), 'Región');

  assert.equal(resolveDefaultTimeZoneForCountry('ES'), 'Europe/Madrid');
  assert.equal(resolveDefaultTimeZoneForCountry('UY'), 'America/Montevideo');

  const arStates = await loadGeoSubdivisions('AR');
  assert.equal(arStates.length, 24);
  const matchedCordoba = matchGeoSubdivisionKey(arStates, 'Provincia de Córdoba');
  assert.ok(matchedCordoba);
  assert.equal(matchedCordoba.label, 'Cordoba');

  const cordobaCities = await loadGeoCities('AR', matchedCordoba.key);
  assert.ok(cordobaCities.length > 0);
  const carlosPaz = filterGeoCities(cordobaCities, 'carlos paz');
  assert.ok(carlosPaz.some((c) => c.name === 'Villa Carlos Paz'));
});

test('2. Recorrido completo: Paso 1 -> Paso 2A (cascada, limpieza y fallback manual) -> Paso 2B -> Paso 3 -> Volver conserva datos', async () => {
  let gpsCalls = 0;

  await act(async () => {
    root!.render(
      React.createElement(OnboardingComplexView, {
        user: null,
        environment: 'staging',
        onAuthenticateWithGoogle: async () => null,
        onLogout: async () => {},
        onCancel: () => {},
        onSuccess: () => {},
        locationDepsOverride: {
          requestGeolocation: async () => {
            gpsCalls += 1;
            return {
              ok: false as const,
              status: 'permission_denied' as const,
              errorCode: 'permission_denied' as const,
              message: 'No diste permiso de ubicación.',
            };
          },
        },
      })
    );
  });

  // 1. Arranca en Paso 1 (Datos personales) con "1 de 3" y 1 segmento verde
  assert.match(container.textContent || '', /1 de 3/);
  assert.match(container.textContent || '', /Datos personales/);
  assert.equal(
    container.querySelector('[data-progress-segment="1"]')?.getAttribute('data-progress-active'),
    'true'
  );
  assert.equal(
    container.querySelector('[data-progress-segment="2"]')?.getAttribute('data-progress-active'),
    'false'
  );

  await act(async () => {
    setNativeInputValue(container.querySelector('#onboarding-owner-name') as HTMLInputElement, 'Juan Pérez');
    setNativeInputValue(container.querySelector('#onboarding-owner-phone') as HTMLInputElement, '11 5555-6666');
    setNativeInputValue(container.querySelector('#onboarding-owner-email') as HTMLInputElement, 'juan@club.com');
  });

  // Avanzar desde Paso 1 conduce a Pantalla 2A (Ubicación del complejo) — no al onboarding anterior
  const advance1Btn = container.querySelector('[data-onboarding-action="advance-personal-data"]') as HTMLButtonElement;
  assert.equal(advance1Btn.disabled, false, `Botón Avanzar en Paso 1 debe estar habilitado. Draft=${JSON.stringify(loadOnboardingDraft())}`);
  await act(async () => {
    advance1Btn.click();
  });
  await new Promise((r) => setTimeout(r, 40));

  assert.equal(gpsCalls, 0, 'No debe pedir permiso de GPS automáticamente al entrar a 2A');
  assert.match(container.textContent || '', /2 de 3/);
  assert.match(container.textContent || '', /Datos del complejo/);
  assert.equal(
    container.querySelector('[data-progress-segment="2"]')?.getAttribute('data-progress-active'),
    'true'
  );
  assert.equal(
    container.querySelector('[data-progress-segment="3"]')?.getAttribute('data-progress-active'),
    'false'
  );

  // Estado inicial de selectores: País habilitado, Provincia y Ciudad deshabilitados
  const countrySelect = container.querySelector('[data-geo-select="country"]') as HTMLButtonElement;
  const provinceSelect = container.querySelector('[data-geo-select="province"]') as HTMLButtonElement;
  const citySelect = container.querySelector('[data-geo-select="city"]') as HTMLButtonElement;
  assert.equal(countrySelect.disabled, false);
  assert.equal(provinceSelect.disabled, true);
  assert.equal(citySelect.disabled, true);

  // Rechazar GPS muestra aviso pero no bloquea registro ni inventa coordenadas
  await act(async () => {
    (container.querySelector('[data-onboarding-action="use-current-location"]') as HTMLButtonElement).click();
  });
  assert.equal(gpsCalls, 1);
  assert.match(container.textContent || '', /No diste permiso de ubicación/);
  assert.equal(loadOnboardingDraft()?.coordinates, null);

  // Seleccionar Argentina -> habilita Provincia -> seleccionar Cordoba -> habilita Ciudad -> Villa Carlos Paz
  const openAndPick = async (testId: string, optionVal: string, searchQuery?: string) => {
    const btn = container.querySelector(`[data-geo-select="${testId}"]`) as HTMLButtonElement;
    await act(async () => {
      btn.click();
    });
    await new Promise((r) => setTimeout(r, 25));
    const query = searchQuery ?? (testId === 'city' ? optionVal : '');
    if (query) {
      const searchInput = container.querySelector(`[data-geo-select-search="${testId}"]`) as HTMLInputElement | null;
      if (searchInput) {
        await act(async () => {
          setNativeInputValue(searchInput, query);
        });
        await new Promise((r) => setTimeout(r, 15));
      }
    }
    const opt = container.querySelector(`[data-geo-select-option="${optionVal}"]`) as HTMLButtonElement;
    assert.ok(opt, `Opción ${optionVal} no encontrada en ${testId}`);
    await act(async () => {
      opt.click();
    });
    await new Promise((r) => setTimeout(r, 35));
  };

  await openAndPick('country', 'AR');
  assert.equal((container.querySelector('[data-geo-select="province"]') as HTMLButtonElement).disabled, false);
  assert.equal((container.querySelector('[data-geo-select="city"]') as HTMLButtonElement).disabled, true);

  await openAndPick('province', 'Cordoba');
  assert.equal((container.querySelector('[data-geo-select="city"]') as HTMLButtonElement).disabled, false);
  await openAndPick('city', 'Villa Carlos Paz');

  // Cambiar provincia limpia ciudad anterior
  await openAndPick('province', 'Mendoza');
  assert.equal(loadOnboardingDraft()?.locality, '');

  // Cambiar país a España limpia provincia y ciudad y actualiza zona horaria a Europe/Madrid
  await openAndPick('country', 'ES');
  assert.equal(loadOnboardingDraft()?.province, '');
  assert.equal(loadOnboardingDraft()?.locality, '');
  assert.equal(loadOnboardingDraft()?.timeZone, 'Europe/Madrid');

  // Probar alternativa manual controlada para ciudad no listada
  await openAndPick('province', 'Madrid');
  await act(async () => {
    (container.querySelector('[data-geo-select="city"]') as HTMLButtonElement).click();
  });
  await act(async () => {
    setNativeInputValue(
      container.querySelector('[data-geo-select-search="city"]') as HTMLInputElement,
      'Club Barrio Nuevo'
    );
  });
  await act(async () => {
    (container.querySelector('[data-geo-select-custom="city"]') as HTMLButtonElement).click();
  });
  assert.equal(loadOnboardingDraft()?.locality, 'Club Barrio Nuevo');

  await act(async () => {
    setNativeInputValue(container.querySelector('#onboarding-address') as HTMLInputElement, 'Calle Mayor 15');
  });

  // Avanzar a 2B — sigue mostrando "2 de 3" y 2 segmentos verdes
  await act(async () => {
    (container.querySelector('[data-onboarding-action="continue-complex-location"]') as HTMLButtonElement).click();
  });
  assert.match(container.textContent || '', /2 de 3/);
  assert.equal(
    container.querySelector('[data-progress-segment="2"]')?.getAttribute('data-progress-active'),
    'true'
  );
  assert.equal(
    container.querySelector('[data-progress-segment="3"]')?.getAttribute('data-progress-active'),
    'false'
  );

  // Botón Avanzar en 2B deshabilitado hasta completar Nombre + Teléfono comercial válido
  const advance2B = container.querySelector('[data-onboarding-action="advance-complex-details"]') as HTMLButtonElement;
  assert.equal(advance2B.disabled, true);
  assert.match(container.querySelector('[data-phone-country-trigger]')?.textContent || '', /\+34/);

  await act(async () => {
    setNativeInputValue(container.querySelector('#onboarding-complex-name') as HTMLInputElement, 'El Bernabela');
    setNativeInputValue(container.querySelector('#onboarding-complex-phone') as HTMLInputElement, '612 34 56 78');
  });
  assert.equal(advance2B.disabled, false);

  // Avanzar a Paso 3 (ambos métodos visibles en la misma pantalla)
  await act(async () => {
    advance2B.click();
  });
  assert.match(container.textContent || '', /3 de 3/);
  assert.match(container.textContent || '', /¡Un último paso y un nuevo comienzo!/);
  const step3Title = container.querySelector('h1');
  assert.ok(step3Title?.querySelector('br'));
  assert.match(step3Title?.innerHTML || '', /^¡Un último paso\s*<br\s*\/?>\s*y un nuevo comienzo!$/);
  assert.match(container.textContent || '', /Nos alegra ser parte de lo que viene 🥹/);
  assert.equal(
    container.querySelector('[data-progress-segment="3"]')?.getAttribute('data-progress-active'),
    'true'
  );
  assert.ok(container.querySelector('#onboarding-register-email'));
  const pwdInput = container.querySelector('#onboarding-register-password') as HTMLInputElement;
  const confirmPwdInput = container.querySelector(
    '#onboarding-register-confirm-password'
  ) as HTMLInputElement;
  assert.equal(pwdInput.type, 'password');
  assert.equal(confirmPwdInput.type, 'password');
  assert.equal(pwdInput.placeholder, 'Ingresá tu contraseña');
  assert.equal(confirmPwdInput.placeholder, 'Confirmá tu contraseña');
  assert.ok(container.querySelector('[data-onboarding-submit="email-password"]'));
  assert.ok(container.querySelector('[data-onboarding-submit="google"]'));
  assert.equal(container.querySelector('[data-onboarding-submit="email-password-open"]'), null);

  // Toggles independientes de contraseña
  await act(async () => {
    (container.querySelector('[data-onboarding-toggle="password"]') as HTMLButtonElement).click();
  });
  assert.equal(pwdInput.type, 'text');
  assert.equal(confirmPwdInput.type, 'password');
  await act(async () => {
    (
      container.querySelector('[data-onboarding-toggle="confirm-password"]') as HTMLButtonElement
    ).click();
  });
  assert.equal(pwdInput.type, 'text');
  assert.equal(confirmPwdInput.type, 'text');

  // Pie legal abre modal reutilizado y permite volver sin perder el estado
  await act(async () => {
    (container.querySelector('[data-onboarding-legal="terms"]') as HTMLButtonElement).click();
  });
  assert.ok(container.querySelector('[role="dialog"]'));
  assert.match(container.querySelector('[role="dialog"]')?.textContent || '', /Términos y Condiciones/);
  await act(async () => {
    (container.querySelector('[role="dialog"] button[aria-label="Volver"]') as HTMLButtonElement).click();
  });
  assert.equal(container.querySelector('[role="dialog"]'), null);

  // Retroceder 3 -> 2B -> 2A -> 1 conservando todos los datos
  await act(async () => {
    (container.querySelector('[data-onboarding-action="back"]') as HTMLButtonElement).click();
  });
  assert.equal((container.querySelector('#onboarding-complex-name') as HTMLInputElement).value, 'El Bernabela');
  assert.equal((container.querySelector('#onboarding-complex-phone') as HTMLInputElement).value, '612 34 56 78');

  await act(async () => {
    (container.querySelector('[data-onboarding-action="back"]') as HTMLButtonElement).click();
  });
  assert.equal((container.querySelector('#onboarding-address') as HTMLInputElement).value, 'Calle Mayor 15');

  await act(async () => {
    (container.querySelector('[data-onboarding-action="back"]') as HTMLButtonElement).click();
  });
  assert.equal((container.querySelector('#onboarding-owner-name') as HTMLInputElement).value, 'Juan Pérez');
  assert.equal((container.querySelector('#onboarding-owner-email') as HTMLInputElement).value, 'juan@club.com');
  assert.equal(loadOnboardingDraft()?.ownerPhoneCountryCode, 'AR');
  assert.equal(loadOnboardingDraft()?.phoneCountryCode, 'ES');
});

test('3. AccessDeniedView apunta editar onboarding al nuevo Paso 1', () => {
  const accessSrc = fs.readFileSync(path.join(ROOT_DIR, 'src/components/AccessDeniedView.tsx'), 'utf8');
  assert.equal(accessSrc.includes('prepareOnboardingDraftForEdit(1)'), true);
  assert.equal(accessSrc.includes('prepareOnboardingDraftForEdit(2)'), false);
});
