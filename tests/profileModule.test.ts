import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { JSDOM } from 'jsdom';
import React, { act } from 'react';
import type { Root } from 'react-dom/client';
import {
  PROFILE_TIMEZONE_OPTIONS,
  buildProfileTimezoneOptions,
} from '../src/modules/profile/constants/profileTimezones';
import {
  COMPLEX_SERVICES_CATALOG,
  resolveServiceEntryState,
} from '../src/modules/profile/constants/complexServicesCatalog';
import { ProfileInfoCard } from '../src/modules/profile/components/ProfileInfoCard';
import { ProfileServicesCard } from '../src/modules/profile/components/ProfileServicesCard';
import { ProfileCourtsCard } from '../src/modules/profile/components/ProfileCourtsCard';
import { OpenClosedSegmented } from '../src/modules/profile/components/OpenClosedSegmented';
import { ProfileQuickActions } from '../src/modules/profile/components/ProfileQuickActions';
import { ProfileInfoEditModal } from '../src/modules/profile/components/ProfileInfoEditModal';
import { ProfileHoursEditModal } from '../src/modules/profile/components/ProfileHoursEditModal';
import {
  PROFILE_DESCRIPTION_MAX_LENGTH,
  deriveIsScheduleOpenNow,
  extractUniqueComplexSports,
  formatComplexLocationLine,
  formatCourtDurationLabel,
  getCourtDefaultPriceDisplay,
  resolveCourtSport,
} from '../src/modules/profile/utils/profileDerivations';
import { DEFAULT_WEEKLY_HOURS, type DayScheduleSaaS } from '../src/shared/temporal';
import type { ComplexProfileState } from '../src/modules/profile/types/profile.types';
import type { Court } from '../src/types';

const ROOT_DIR = process.cwd();
let cachedClientMod: typeof import('react-dom/client') | null = null;

async function setupDom() {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
    url: 'http://localhost:3000',
    pretendToBeVisual: true,
  });
  const prev = {
    window: (globalThis as any).window,
    document: (globalThis as any).document,
    navigator: (globalThis as any).navigator,
    HTMLElement: (globalThis as any).HTMLElement,
    Element: (globalThis as any).Element,
    Node: (globalThis as any).Node,
    SVGElement: (globalThis as any).SVGElement,
    Event: (globalThis as any).Event,
    MouseEvent: (globalThis as any).MouseEvent,
    KeyboardEvent: (globalThis as any).KeyboardEvent,
    IS_REACT_ACT_ENVIRONMENT: (globalThis as any).IS_REACT_ACT_ENVIRONMENT,
  };

  (globalThis as any).window = dom.window;
  (globalThis as any).document = dom.window.document;
  Object.defineProperty(globalThis, 'navigator', {
    value: dom.window.navigator,
    configurable: true,
    writable: true,
  });
  (globalThis as any).HTMLElement = dom.window.HTMLElement;
  (globalThis as any).Element = dom.window.Element;
  (globalThis as any).Node = dom.window.Node;
  (globalThis as any).SVGElement = dom.window.SVGElement;
  (globalThis as any).Event = dom.window.Event;
  (globalThis as any).MouseEvent = dom.window.MouseEvent;
  (globalThis as any).KeyboardEvent = dom.window.KeyboardEvent;
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

  if (!cachedClientMod) {
    cachedClientMod = await import('react-dom/client');
  }

  const container = dom.window.document.getElementById('root')!;
  const root: Root = cachedClientMod.createRoot(container);

  const cleanup = async () => {
    await act(async () => {
      root.unmount();
    });
    dom.window.close();
    (globalThis as any).window = prev.window;
    (globalThis as any).document = prev.document;
    Object.defineProperty(globalThis, 'navigator', {
      value: prev.navigator,
      configurable: true,
      writable: true,
    });
    (globalThis as any).HTMLElement = prev.HTMLElement;
    (globalThis as any).Element = prev.Element;
    (globalThis as any).Node = prev.Node;
    (globalThis as any).SVGElement = prev.SVGElement;
    (globalThis as any).Event = prev.Event;
    (globalThis as any).MouseEvent = prev.MouseEvent;
    (globalThis as any).KeyboardEvent = prev.KeyboardEvent;
    (globalThis as any).IS_REACT_ACT_ENVIRONMENT = prev.IS_REACT_ACT_ENVIRONMENT;
  };

  return { dom, container, root, cleanup };
}

const sampleProfile: ComplexProfileState = {
  name: 'Complejo Norte',
  company: 'Complejo Norte',
  country: 'Argentina',
  countryCode: 'AR',
  province: 'Buenos Aires',
  locality: 'Palermo',
  address: 'Av. Libertador 1234',
  coordinates: { lat: -34.57, lng: -58.42 },
  locationSource: 'gps',
  phone: '+5491112345678',
  description: 'Sede principal',
  alias: 'complejo.norte.mp',
  hours: DEFAULT_WEEKLY_HOURS.map((h) => ({ ...h })),
  timeZone: 'America/Argentina/Buenos_Aires',
  services: {},
};

const sampleCourts: Court[] = [
  {
    id: 'c_1',
    name: 'Cancha 1',
    sport: 'fútbol',
    type: 'fútbol 5',
    surface: 'sintético',
    price_per_hour: 40000,
    status: 'available',
    is_roofed: false,
  } as Court,
  {
    id: 'c_2',
    name: 'Cancha 2',
    sport: 'pádel',
    type: 'pádel',
    surface: 'sintético',
    default_duration: 90,
    prices_by_duration: { 90: 60000 },
    price_per_hour: 40000,
    status: 'inactiva',
    is_roofed: true,
  } as Court,
  {
    id: 'c_3',
    name: 'Cancha Misterio',
    sport: '',
    type: 'espacio multiuso',
    surface: 'cemento',
    price_per_hour: 30000,
    status: 'available',
    is_roofed: false,
  } as Court,
];

test('1. Auditoría estática de Perfil: arquitectura modular, diseño plano rounded-[6px], sin instagram/email y Abierto/Cerrado solo en horarios', () => {
  const appSrc = fs.readFileSync(path.join(ROOT_DIR, 'src/App.tsx'), 'utf8');
  const profileDir = path.join(ROOT_DIR, 'src/modules/profile');
  const readFile = (rel: string) => fs.readFileSync(path.join(profileDir, rel), 'utf8');
  const infoCardSrc = readFile('components/ProfileInfoCard.tsx');
  const infoModalSrc = readFile('components/ProfileInfoEditModal.tsx');
  const servicesCardSrc = readFile('components/ProfileServicesCard.tsx');
  const courtsCardSrc = readFile('components/ProfileCourtsCard.tsx');
  const hoursModalSrc = readFile('components/ProfileHoursEditModal.tsx');
  const quickActionsSrc = readFile('components/ProfileQuickActions.tsx');
  const mutationsSrc = readFile('hooks/useComplexProfileMutations.ts');
  const dataSrc = readFile('hooks/useComplexProfileData.ts');

  const allProfileSrc = [
    infoCardSrc,
    infoModalSrc,
    servicesCardSrc,
    courtsCardSrc,
    hoursModalSrc,
    quickActionsSrc,
    mutationsSrc,
    dataSrc,
  ].join('\n');

  // App.tsx desacoplado con encabezado compartido
  assert.doesNotMatch(appSrc, /const ProfileView\s*=/);
  assert.match(appSrc, /import \{ ProfileView \} from '\.\/modules\/profile';/);
  assert.match(appSrc, /activeTab === 'finance' \|\| activeTab === 'users' \|\| activeTab === 'profile'\) \? capitalizedTodayDate :/);
  assert.doesNotMatch(appSrc, /activeTab === 'profile' \? 'Mi perfil'/);
  assert.match(appSrc, /<ProfileView[^>]*courts=\{courts\}/);

  // Sin listeners duplicados, sin Storage/Base64, sin Instagram/email en UI ni mutaciones
  assert.doesNotMatch(allProfileSrc, /subscribeToCourts/);
  assert.doesNotMatch(allProfileSrc, /firebase\/storage|compressImage|handleUploadPhoto|handleDeletePhoto/);
  assert.doesNotMatch(allProfileSrc, /instagram/i);
  assert.doesNotMatch(allProfileSrc, /favorites|favoritos|ratings|calificaciones|reviews|reseñas/i);
  assert.doesNotMatch(infoModalSrc, /Correo electrónico|type="email"|Storage|Firebase/i);
  assert.match(infoModalSrc, /La carga de fotos de perfil aún no está disponible\./);

  // Diseño plano coherente con Finanzas/Agenda/Usuarios (rounded-[6px] + shadow-none)
  for (const cardSrc of [infoCardSrc, servicesCardSrc, courtsCardSrc, quickActionsSrc]) {
    assert.match(cardSrc, /rounded-\[6px\]/);
    assert.match(cardSrc, /shadow-none/);
    assert.doesNotMatch(cardSrc, /rounded-\[24px\]|shadow-xs|shadow-sm|shadow-lg/);
  }

  // Abierto/Cerrado eliminado de tarjetas de canchas y preservado en edición de horarios
  assert.doesNotMatch(courtsCardSrc, /OpenClosedSegmented|deriveIsScheduleOpenNow|formatCourtSportBadge/);
  assert.match(hoursModalSrc, /OpenClosedSegmented/);
  assert.match(courtsCardSrc, /resolveCourtSport/);
  assert.match(courtsCardSrc, /getSportColor/);

  // Catálogo oficial de 11 características sin mensaje pendiente
  assert.equal(COMPLEX_SERVICES_CATALOG.length, 11);
  assert.doesNotMatch(servicesCardSrc, /catálogo definitivo|Sin características configuradas/i);
  assert.match(appSrc, /<MostradorBottomSheet/);
});

test('2. buildProfileTimezoneOptions mantiene opciones base y agrega zona horaria actual sin duplicados', () => {
  const defaultList = buildProfileTimezoneOptions('America/Argentina/Buenos_Aires');
  assert.equal(defaultList.length, new Set(PROFILE_TIMEZONE_OPTIONS).size);
  assert.ok(defaultList.includes('America/Argentina/Buenos_Aires'));

  const customList = buildProfileTimezoneOptions('Europe/London');
  assert.ok(customList.includes('Europe/London'));
  assert.equal(customList.length, new Set(customList).size);
});

test('3. Restricciones por rol, ubicación real, deporte explícito (no Fut 5), nombre en negrita y sin Abierto/Cerrado en canchas', async () => {
  const { container, root, cleanup } = await setupDom();
  try {
    await act(async () => {
      root.render(
        React.createElement(
          React.Fragment,
          null,
          React.createElement(ProfileInfoCard, {
            profile: sampleProfile,
            courts: sampleCourts,
            isStaff: true,
            onEditInfo: () => {},
          }),
          React.createElement(ProfileCourtsCard, {
            courts: sampleCourts,
            isStaff: true,
            onEditHours: () => {},
            onCreateCourt: () => {},
            onEditCourt: () => {},
          }),
          React.createElement(ProfileQuickActions, {
            isStaff: true,
            onOpenMostradorSheet: () => {},
          })
        )
      );
    });

    const text = container.textContent || '';
    // Staff restrictions
    assert.equal(
      Array.from(container.querySelectorAll('button')).find((b) => b.textContent?.trim() === 'Editar perfil'),
      undefined
    );
    assert.equal(container.querySelector('button[title="Opciones de canchas"]'), null);
    assert.equal(text.includes('+ nueva cancha'), false);
    assert.equal(text.includes('Editar mostrador'), true);
    assert.equal(text.includes('Editar gastos'), false);

    // Ubicación real completa en tarjeta Info
    assert.equal(text.includes('Av. Libertador 1234'), true);
    assert.equal(text.includes('Palermo, Buenos Aires, Argentina'), true);

    // Canchas: sin Abierto/Cerrado, muestra Fútbol (NO Fut 5), nombre en negrita, sin inventar deporte
    assert.equal(text.includes('Abierto'), false);
    assert.equal(text.includes('Cerrado'), false);
    assert.equal(text.includes('Fut 5'), false);
    assert.equal(text.includes('Fútbol'), true);
    assert.equal(text.includes('Pádel'), true);
    assert.equal(container.querySelector('[data-open-state]'), null);

    const court1NameEl = Array.from(container.querySelectorAll('span')).find(
      (s) => s.textContent?.trim() === 'Cancha 1'
    );
    assert.ok(court1NameEl?.className.includes('font-bold'), 'El nombre de la cancha debe estar en negrita');

    // Owner/Manager ve controles de edición
    await act(async () => {
      root.render(
        React.createElement(
          React.Fragment,
          null,
          React.createElement(ProfileInfoCard, {
            profile: sampleProfile,
            courts: sampleCourts,
            isStaff: false,
            onEditInfo: () => {},
          }),
          React.createElement(ProfileCourtsCard, {
            courts: sampleCourts,
            isStaff: false,
            onEditHours: () => {},
            onCreateCourt: () => {},
            onEditCourt: () => {},
          }),
          React.createElement(ProfileQuickActions, {
            isStaff: false,
            onOpenMostradorSheet: () => {},
          })
        )
      );
    });

    assert.ok(
      Array.from(container.querySelectorAll('button')).find((b) => b.textContent?.trim() === 'Editar perfil')
    );
    assert.notEqual(container.querySelector('button[title="Opciones de canchas"]'), null);
    assert.equal(container.textContent?.includes('+ nueva cancha'), true);
    assert.equal(container.textContent?.includes('Editar gastos'), true);
    assert.equal(container.textContent?.includes('60.000 h y 30m'), true);
    assert.equal(container.textContent?.includes('(Inactiva)'), true);
  } finally {
    await cleanup();
  }
});

test('4. ProfileInfoEditModal: bottom sheet estilo canchas, texto definitivo de foto, ubicación onboarding, sin email/instagram y contador 250', async () => {
  const { dom, container, root, cleanup } = await setupDom();
  let closeCount = 0;
  let capturedDraftName = '';
  let capturedCountry = '';
  let capturedProvince = '';
  let capturedLocality = '';
  let capturedAddress = '';
  let capturedInitialDesc = '';

  try {
    await act(async () => {
      root.render(
        React.createElement(ProfileInfoEditModal, {
          profile: sampleProfile,
          complexContext: sampleProfile,
          isSaving: false,
          phoneError: null,
          saveError: null,
          onClearPhoneError: () => {},
          onClearErrors: () => {},
          onSave: async (draft, meta) => {
            capturedDraftName = draft.name;
            capturedCountry = draft.country;
            capturedProvince = draft.province;
            capturedLocality = draft.locality;
            capturedAddress = draft.address;
            capturedInitialDesc = meta.initialDescription || '';
            return { ok: false, error: 'Sin conexión.' };
          },
          onClose: () => {
            closeCount += 1;
          },
        })
      );
    });

    assert.notEqual(container.querySelector('[data-profile-sheet="true"]'), null);
    assert.equal(
      container.textContent?.includes('La carga de fotos de perfil aún no está disponible.'),
      true
    );
    assert.equal(container.textContent?.includes('Storage'), false);
    assert.equal(container.textContent?.includes('Instagram'), false);
    assert.equal(container.textContent?.includes('Correo electrónico'), false);
    assert.equal(container.textContent?.includes('Usar mi ubicación actual'), true);
    assert.equal(container.textContent?.includes('País'), true);
    assert.equal(container.textContent?.includes('Ciudad o localidad'), true);
    assert.equal(container.textContent?.includes('Dirección exacta'), true);
    assert.equal(
      container.textContent?.includes(`${sampleProfile.description.length} / ${PROFILE_DESCRIPTION_MAX_LENGTH}`),
      true
    );

    const nameInput = container.querySelector('#venue-info-name') as HTMLInputElement;
    assert.ok(nameInput);
    const nativeSetter = Object.getOwnPropertyDescriptor(
      dom.window.HTMLInputElement.prototype,
      'value'
    )?.set;
    await act(async () => {
      nativeSetter?.call(nameInput, 'Complejo Editado');
      nameInput.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
      nameInput.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
    });

    const saveBtn = Array.from(container.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === 'Guardar'
    )!;
    await act(async () => {
      saveBtn.click();
    });

    assert.equal(capturedDraftName, 'Complejo Editado');
    assert.equal(capturedCountry, 'Argentina');
    assert.equal(capturedProvince, 'Buenos Aires');
    assert.equal(capturedLocality, 'Palermo');
    assert.equal(capturedAddress, 'Av. Libertador 1234');
    assert.equal(capturedInitialDesc, 'Sede principal');
    assert.equal(closeCount, 0);
    assert.equal(nameInput.value, 'Complejo Editado');

    await act(async () => {
      root.render(
        React.createElement(ProfileInfoEditModal, {
          profile: sampleProfile,
          complexContext: sampleProfile,
          isSaving: false,
          phoneError: null,
          saveError: 'No tenés permisos para guardar estos cambios.',
          onClearPhoneError: () => {},
          onClearErrors: () => {},
          onSave: async () => ({ ok: true }),
          onClose: () => {
            closeCount += 1;
          },
        })
      );
    });

    assert.equal(
      container.querySelector('[role="alert"]')?.textContent,
      'No tenés permisos para guardar estos cambios.'
    );
    const saveBtnOk = Array.from(container.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === 'Guardar'
    )!;
    await act(async () => {
      saveBtnOk.click();
    });
    assert.equal(closeCount, 1);
  } finally {
    await cleanup();
  }
});

test('5. ProfileHoursEditModal conserva OpenClosedSegmented por día, no se cierra ante error y cierra cuando ok === true', async () => {
  const { container, root, cleanup } = await setupDom();
  let closeCount = 0;

  try {
    await act(async () => {
      root.render(
        React.createElement(ProfileHoursEditModal, {
          initialHours: sampleProfile.hours,
          initialTimeZone: sampleProfile.timeZone,
          isSaving: false,
          validationError: null,
          saveError: 'No se pudo guardar el horario. Intentá nuevamente.',
          onClearErrors: () => {},
          onSave: async () => ({ ok: false, error: 'fail' }),
          onClose: () => {
            closeCount += 1;
          },
        })
      );
    });

    assert.equal(container.querySelectorAll('[role="radiogroup"]').length, sampleProfile.hours.length);
    assert.equal(
      container.querySelector('[role="alert"]')?.textContent,
      'No se pudo guardar el horario. Intentá nuevamente.'
    );
    const saveBtn = Array.from(container.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === 'Guardar'
    )!;
    await act(async () => {
      saveBtn.click();
    });
    assert.equal(closeCount, 0);

    await act(async () => {
      root.render(
        React.createElement(ProfileHoursEditModal, {
          initialHours: sampleProfile.hours,
          initialTimeZone: sampleProfile.timeZone,
          isSaving: false,
          validationError: null,
          saveError: null,
          onClearErrors: () => {},
          onSave: async () => ({ ok: true }),
          onClose: () => {
            closeCount += 1;
          },
        })
      );
    });

    const saveBtnOk = Array.from(container.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === 'Guardar'
    )!;
    await act(async () => {
      saveBtnOk.click();
    });
    assert.equal(closeCount, 1);
  } finally {
    await cleanup();
  }
});

test('6. Helpers de derivación: resolveCourtSport estricto, deportes únicos, ubicación real, duración y cruce de medianoche', () => {
  assert.equal(resolveCourtSport({ sport: 'fútbol', type: 'fútbol 5' })?.label, 'Fútbol');
  assert.equal(resolveCourtSport({ sport: 'pádel', type: 'blindex' })?.label, 'Pádel');
  assert.equal(resolveCourtSport({ sport: '', type: 'espacio multiuso' }), null);

  assert.deepEqual(extractUniqueComplexSports(sampleCourts), ['Fútbol', 'Pádel']);

  assert.deepEqual(
    formatComplexLocationLine({
      address: 'Av. Libertador 1234',
      locality: 'Palermo',
      province: 'Buenos Aires',
      country: 'Argentina',
    }),
    { primary: 'Av. Libertador 1234', secondary: 'Palermo, Buenos Aires, Argentina' }
  );
  assert.deepEqual(
    formatComplexLocationLine({ address: '', locality: 'Palermo', province: 'Palermo', country: 'Argentina' }),
    { primary: 'Palermo, Argentina', secondary: null }
  );
  assert.deepEqual(formatComplexLocationLine({}), { primary: 'Sin dirección', secondary: null });

  assert.equal(formatCourtDurationLabel(30), '30m');
  assert.equal(formatCourtDurationLabel(60), 'h');
  assert.equal(formatCourtDurationLabel(90), 'h y 30m');
  assert.equal(formatCourtDurationLabel(120), '2h');

  const padelDisplay = getCourtDefaultPriceDisplay(sampleCourts[1]);
  assert.equal(padelDisplay.durationMinutes, 90);
  assert.equal(padelDisplay.durationLabel, 'h y 30m');
  assert.equal(padelDisplay.price, 60000);

  const schedule: DayScheduleSaaS[] = [
    { day: 'Lunes', open: true, start: '18:00', end: '02:00' },
    { day: 'Martes', open: false, start: '14:00', end: '00:00' },
    { day: 'Miércoles', open: false, start: '14:00', end: '00:00' },
    { day: 'Jueves', open: false, start: '14:00', end: '00:00' },
    { day: 'Viernes', open: false, start: '14:00', end: '00:00' },
    { day: 'Sábado', open: false, start: '14:00', end: '00:00' },
    { day: 'Domingo', open: false, start: '14:00', end: '00:00' },
  ];
  assert.equal(
    deriveIsScheduleOpenNow(
      { hours: schedule, timeZone: 'America/Argentina/Buenos_Aires' },
      Date.parse('2026-12-29T04:15:00Z')
    ),
    true
  );
  assert.equal(
    deriveIsScheduleOpenNow(
      { hours: schedule, timeZone: 'America/Argentina/Buenos_Aires' },
      Date.parse('2026-12-29T05:30:00Z')
    ),
    false
  );
});

test('7. Catálogo de 11 características, alias históricos sin duplicados, toggle real, rol staff y OpenClosedSegmented', async () => {
  const { container, root, cleanup } = await setupDom();
  let toggledArgs: [string, boolean, string] | null = null;
  let lastOpenState: boolean | null = null;

  try {
    // Resolución de alias históricos sin duplicar claves
    const vestuarioItem = COMPLEX_SERVICES_CATALOG.find((c) => c.key === 'vestuario')!;
    const wifiItem = COMPLEX_SERVICES_CATALOG.find((c) => c.key === 'wifi')!;
    assert.deepEqual(resolveServiceEntryState({ vestuarios: true }, vestuarioItem), {
      targetKey: 'vestuarios',
      enabled: true,
      matchedHistoricalKey: 'vestuarios',
    });
    assert.deepEqual(resolveServiceEntryState({ 'wi-fi': true }, wifiItem), {
      targetKey: 'wi-fi',
      enabled: true,
      matchedHistoricalKey: 'wi-fi',
    });

    // ProfileServicesCard muestra exactamente las 11 características
    await act(async () => {
      root.render(
        React.createElement(ProfileServicesCard, {
          services: { vestuarios: true, buffet: false },
          isStaff: false,
          savingServiceKey: null,
          saveError: null,
          onToggleService: (targetKey, nextVal, busyId) => {
            toggledArgs = [targetKey, nextVal, busyId];
          },
        })
      );
    });

    const buttons = container.querySelectorAll('button');
    assert.equal(buttons.length, 11);
    const vestuarioBtn = container.querySelector('button[data-service-key="vestuario"]') as HTMLButtonElement;
    assert.equal(vestuarioBtn.getAttribute('aria-pressed'), 'true');
    const wifiBtn = container.querySelector('button[data-service-key="wifi"]') as HTMLButtonElement;
    assert.equal(wifiBtn.getAttribute('aria-pressed'), 'false');

    // Alternar característica histórica usa la clave real existente (no duplica)
    await act(async () => {
      vestuarioBtn.click();
    });
    assert.deepEqual(toggledArgs, ['vestuarios', false, 'vestuario']);

    // Alternar característica nueva usa la clave canónica
    await act(async () => {
      wifiBtn.click();
    });
    assert.deepEqual(toggledArgs, ['wifi', true, 'wifi']);

    // Staff: solo lectura y error visible
    await act(async () => {
      root.render(
        React.createElement(ProfileServicesCard, {
          services: { buffet: true },
          isStaff: true,
          savingServiceKey: null,
          saveError: 'No tenés permisos para guardar estos cambios.',
          onToggleService: () => {},
        })
      );
    });
    assert.equal(container.querySelector('button')?.disabled, true);
    assert.equal(
      container.querySelector('[role="alert"]')?.textContent,
      'No tenés permisos para guardar estos cambios.'
    );

    // OpenClosedSegmented interactivo
    await act(async () => {
      root.render(
        React.createElement(OpenClosedSegmented, {
          isOpen: true,
          onChange: (next) => {
            lastOpenState = next;
          },
        })
      );
    });
    const radios = container.querySelectorAll('[role="radio"]');
    await act(async () => {
      (radios[1] as HTMLButtonElement).click();
    });
    assert.equal(lastOpenState, false);
  } finally {
    await cleanup();
  }
});
