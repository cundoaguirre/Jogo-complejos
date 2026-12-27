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
import { doesCrossMidnightReal, parseClockTime } from '../src/shared/temporal';
import { formatListCardDateTime } from '../src/modules/agenda/formatters/agendaDisplayFormatters';
import {
  PROFILE_DESCRIPTION_MAX_LENGTH,
  areProfileInfoDraftsEqual,
  deriveIsScheduleOpenNow,
  extractUniqueComplexSports,
  formatComplexLocationLine,
  formatCourtDurationLabel,
  getCourtDefaultPriceDisplay,
  normalizeProfileInfoForCompare,
  resolveCourtSport,
} from '../src/modules/profile/utils/profileDerivations';
import { useSheetDragDismiss } from '../src/components/courts/useSheetDragDismiss';
import {
  mapComplejoDocToVenueProfile,
  saveVenueProfileWithAdapter,
  type CatalogMutationAdapter,
} from '../src/lib/catalogs';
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

    // Owner/Manager ve menú de tres puntos en Perfil (sin botón visible "Editar perfil") y controles de Canchas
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

    assert.equal(
      Array.from(container.querySelectorAll('button')).find((b) => b.textContent?.trim() === 'Editar perfil'),
      undefined
    );
    assert.notEqual(container.querySelector('button[title="Opciones del perfil"]'), null);
    assert.notEqual(container.querySelector('button[title="Opciones de canchas"]'), null);
    assert.equal(container.textContent?.includes('+ nueva cancha'), true);
    assert.equal(container.textContent?.includes('Editar gastos'), true);
    assert.equal(container.textContent?.includes('60.000 h y 30m'), true);
    assert.equal(container.textContent?.includes('(Inactiva)'), true);
  } finally {
    await cleanup();
  }
});

test('4. ProfileInfoEditModal: orden exacto de campos, foto simple, indicador FileText, etiquetas #999494, dirty state real y validación obligatoria de nombre', async () => {
  const { dom, container, root, cleanup } = await setupDom();
  let closeCount = 0;
  let saveCalls = 0;
  let capturedDraftName = '';
  let capturedCountry = '';
  let capturedProvince = '';
  let capturedLocality = '';
  let capturedAddress = '';
  let capturedInitialDesc = '';

  const renderModal = async (
    overrides: Partial<React.ComponentProps<typeof ProfileInfoEditModal>> = {}
  ) => {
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
            saveCalls += 1;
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
          ...overrides,
        })
      );
    });
  };

  try {
    await renderModal();

    assert.notEqual(container.querySelector('[data-profile-sheet="true"]'), null);
    assert.equal(
      container.textContent?.includes('La carga de fotos de perfil aún no está disponible.'),
      true
    );
    // Texto de foto fuera de contenedor editable/badge
    const photoText = Array.from(container.querySelectorAll('p')).find((p) =>
      p.textContent?.includes('La carga de fotos de perfil aún no está disponible.')
    );
    assert.ok(photoText);
    assert.equal(photoText.parentElement?.className.includes('bg-[#F4F5F7]'), false);

    assert.equal(container.textContent?.includes('Storage'), false);
    assert.equal(container.textContent?.includes('Instagram'), false);
    assert.equal(container.textContent?.includes('Correo electrónico'), false);
    assert.equal(container.textContent?.includes('Usar mi ubicación actual'), true);
    assert.equal(container.textContent?.includes('País'), true);
    assert.equal(container.textContent?.includes('Ciudad o localidad'), true);
    assert.equal(container.textContent?.includes('Dirección exacta'), true);
    assert.equal(
      container.textContent?.includes(
        `${sampleProfile.description.length} / ${PROFILE_DESCRIPTION_MAX_LENGTH}`
      ),
      true
    );

    // Orden exacto de campos: Nombre -> Descripción -> Alias -> Teléfono -> Ubicación
    const htmlOrder = container.innerHTML;
    const idxName = htmlOrder.indexOf('venue-info-name');
    const idxDesc = htmlOrder.indexOf('venue-info-description');
    const idxAlias = htmlOrder.indexOf('venue-info-alias');
    const idxPhone = htmlOrder.indexOf('venue-info-phone');
    const idxLocation = htmlOrder.indexOf('profile-country');
    assert.ok(
      idxName > 0 && idxName < idxDesc && idxDesc < idxAlias && idxAlias < idxPhone && idxPhone < idxLocation,
      'Los campos deben seguir el orden: Nombre, Descripción, Alias, Teléfono, Ubicación'
    );

    // Ubicación no debe bloquear el arrastre del sheet con data-court-no-drag="true"
    assert.equal(container.querySelector('[data-court-no-drag="true"]'), null);
    // Override de etiquetas de GeoSearchSelect a #999494 y peso normal
    const locationWrapper = container.querySelector('#profile-country')?.closest('div.space-y-3\\.5');
    assert.ok(locationWrapper?.className.includes('[&_label]:!text-[#999494]'));
    assert.ok(locationWrapper?.className.includes('[&_label]:!font-normal'));
    assert.ok(locationWrapper?.className.includes('[&_button[data-geo-select]]:!h-[42px]'));

    // Placeholder orientado al jugador e indicador ámbar (ícono + texto) igual que BookingStepOneForm
    const descTextarea = container.querySelector('#venue-info-description') as HTMLTextAreaElement;
    assert.ok(
      descTextarea.placeholder.includes('Contale a los jugadores'),
      'La descripción debe tener placeholder orientado a jugadores'
    );
    assert.equal(descTextarea.placeholder.includes('sus instalaciones'), false);
    assert.equal(descTextarea.className.includes('bg-[#fef7d8]'), true);
    assert.equal(descTextarea.className.includes('border-amber-200/60'), true);
    assert.equal(descTextarea.className.includes('text-amber-700/60'), true);
    assert.equal(descTextarea.className.includes('text-[#535353]'), false);
    assert.equal(descTextarea.className.includes('placeholder:text-amber-900/40'), true);
    const fileTextIcon = descTextarea.parentElement?.querySelector('svg');
    assert.ok(fileTextIcon?.getAttribute('class')?.includes('text-amber-700/60'));

    // Al abrir sin cambios, Guardar está deshabilitado y gris
    const getSaveBtn = () =>
      Array.from(container.querySelectorAll('button')).find(
        (b) => b.textContent?.trim() === 'Guardar'
      )!;
    assert.equal(getSaveBtn().disabled, true);
    assert.equal(getSaveBtn().className.includes('bg-[#999494]'), true);
    await act(async () => {
      getSaveBtn().click();
    });
    assert.equal(saveCalls, 0);

    const nameInput = container.querySelector('#venue-info-name') as HTMLInputElement;
    const nativeSetter = Object.getOwnPropertyDescriptor(
      dom.window.HTMLInputElement.prototype,
      'value'
    )?.set;

    // Borrar nombre -> error inline obligatorio y Guardar deshabilitado
    await act(async () => {
      nativeSetter?.call(nameInput, '   ');
      nameInput.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    });
    assert.equal(getSaveBtn().disabled, true);
    assert.equal(
      container.textContent?.includes('Ingresá el nombre del complejo.'),
      true
    );

    // Revertir exactamente al valor inicial -> Guardar sigue deshabilitado (no dirty)
    await act(async () => {
      nativeSetter?.call(nameInput, sampleProfile.name);
      nameInput.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    });
    assert.equal(getSaveBtn().disabled, true);

    // Editar nombre a valor válido -> Guardar se habilita y pasa a verde Jogo
    await act(async () => {
      nativeSetter?.call(nameInput, 'Complejo Editado');
      nameInput.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
      nameInput.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
    });
    assert.equal(getSaveBtn().disabled, false);
    assert.equal(getSaveBtn().className.includes('bg-[#019F3A]'), true);

    // Guardar falla -> conserva borrador, no cierra y Guardar sigue habilitado
    await act(async () => {
      getSaveBtn().click();
    });
    assert.equal(saveCalls, 1);
    assert.equal(capturedDraftName, 'Complejo Editado');
    assert.equal(capturedCountry, 'Argentina');
    assert.equal(capturedProvince, 'Buenos Aires');
    assert.equal(capturedLocality, 'Palermo');
    assert.equal(capturedAddress, 'Av. Libertador 1234');
    assert.equal(capturedInitialDesc, 'Sede principal');
    assert.equal(closeCount, 0);
    assert.equal(nameInput.value, 'Complejo Editado');
    assert.equal(getSaveBtn().disabled, false);

    // Guardar exitoso -> limpia dirty state y cierra modal
    await renderModal({
      saveError: 'No tenés permisos para guardar estos cambios.',
      onSave: async () => ({ ok: true }),
    });
    assert.equal(
      container.querySelector('[role="alert"]')?.textContent,
      'No tenés permisos para guardar estos cambios.'
    );
    await act(async () => {
      getSaveBtn().click();
    });
    assert.equal(closeCount, 1);
    assert.equal(getSaveBtn().disabled, true);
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

test('8. Menús de tres puntos de Perfil y Canchas (#535353 en todos los estados), sin botón visible Editar perfil y alineación de ícono', async () => {
  const { dom, container, root, cleanup } = await setupDom();
  let editHoursCalled = 0;
  let editInfoCalled = 0;

  try {
    await act(async () => {
      root.render(
        React.createElement(
          React.Fragment,
          null,
          React.createElement(ProfileInfoCard, {
            profile: sampleProfile,
            courts: sampleCourts,
            isStaff: false,
            onEditInfo: () => {
              editInfoCalled += 1;
            },
          }),
          React.createElement(ProfileCourtsCard, {
            courts: sampleCourts,
            isStaff: false,
            onEditHours: () => {
              editHoursCalled += 1;
            },
            onCreateCourt: () => {},
            onEditCourt: () => {},
          })
        )
      );
    });

    // No existe botón visible Editar perfil
    assert.equal(
      Array.from(container.querySelectorAll('button')).find(
        (b) => b.textContent?.trim() === 'Editar perfil'
      ),
      undefined
    );

    // Menú de tres puntos en Perfil abre Editar perfil y conserva #535353 en todos los estados
    const profileTrigger = container.querySelector('button[title="Opciones del perfil"]') as HTMLButtonElement;
    assert.ok(profileTrigger);
    await act(async () => {
      profileTrigger.click();
    });
    const profileMenu = container.querySelector('[role="menu"]') as HTMLElement;
    assert.ok(profileMenu);
    const editInfoItem = profileMenu.querySelector('[data-profile-action="edit-info"]') as HTMLButtonElement;
    assert.equal(editInfoItem.textContent?.trim(), 'Editar perfil');
    assert.equal(editInfoItem.className.includes('text-[#535353]'), true);
    assert.equal(editInfoItem.className.includes('hover:text-[#535353]'), true);
    assert.equal(editInfoItem.className.includes('focus:text-[#535353]'), true);
    assert.equal(editInfoItem.className.includes('active:text-[#535353]'), true);
    assert.equal(editInfoItem.className.includes('#019F3A'), false);

    await act(async () => {
      editInfoItem.dispatchEvent(new dom.window.Event('pointerdown', { bubbles: true }));
    });
    assert.equal(editInfoItem.className.includes('bg-[#F4F5F7]'), true);
    assert.equal(editInfoItem.className.includes('#019F3A'), false);
    await act(async () => {
      editInfoItem.dispatchEvent(new dom.window.Event('pointerup', { bubbles: true }));
      editInfoItem.click();
    });
    assert.equal(editInfoCalled, 1);
    assert.equal(container.querySelector('[role="menu"]'), null);

    // Ícono de cancha en la misma fila horizontal que el nombre en negrita y superficie alineada debajo
    const courtNameSpan = Array.from(container.querySelectorAll('span')).find(
      (s) => s.textContent?.trim() === 'Cancha 1'
    )!;
    const nameRow = courtNameSpan.parentElement?.parentElement;
    assert.ok(nameRow?.className.includes('flex items-center gap-2'));
    assert.notEqual(nameRow?.querySelector('svg'), null);
    const surfaceSpan = nameRow?.parentElement?.querySelector('span.pl-\\[24px\\]');
    assert.equal(surfaceSpan?.textContent?.trim(), 'Sintético');

    // Menú Editar horario sin borde, sombra sutil, estado pressed y #535353 en todos los estados
    const trigger = container.querySelector('button[title="Opciones de canchas"]') as HTMLButtonElement;
    await act(async () => {
      trigger.click();
    });

    const menu = container.querySelector('[role="menu"]') as HTMLElement;
    assert.ok(menu);
    assert.equal(menu.className.includes('border-0'), true);
    assert.equal(menu.className.includes('rounded-[12px]'), true);
    assert.equal(menu.className.includes('shadow-[0_8px_28px_rgba(0,0,0,0.14)]'), true);

    const hoursItem = menu.querySelector('[data-profile-action="edit-hours"]') as HTMLButtonElement;
    assert.equal(hoursItem.className.includes('bg-transparent'), true);
    assert.equal(hoursItem.className.includes('text-[#535353]'), true);
    assert.equal(hoursItem.className.includes('hover:text-[#535353]'), true);
    assert.equal(hoursItem.className.includes('focus:text-[#535353]'), true);
    assert.equal(hoursItem.className.includes('active:text-[#535353]'), true);
    assert.equal(hoursItem.className.includes('#019F3A'), false);

    await act(async () => {
      hoursItem.dispatchEvent(new dom.window.Event('pointerdown', { bubbles: true }));
    });
    assert.equal(hoursItem.className.includes('bg-[#F4F5F7]'), true);
    assert.equal(hoursItem.className.includes('#019F3A'), false);

    await act(async () => {
      hoursItem.dispatchEvent(new dom.window.Event('pointerup', { bubbles: true }));
    });
    assert.equal(hoursItem.className.includes('bg-transparent'), true);

    await act(async () => {
      dom.window.document.dispatchEvent(
        new dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true })
      );
    });
    assert.equal(container.querySelector('[role="menu"]'), null);

    await act(async () => {
      trigger.click();
    });
    const hoursItem2 = container.querySelector('[data-profile-action="edit-hours"]') as HTMLButtonElement;
    await act(async () => {
      hoursItem2.click();
    });
    assert.equal(editHoursCalled, 1);
    assert.equal(container.querySelector('[role="menu"]'), null);

    // Staff no ve ninguno de los menús de opciones
    await act(async () => {
      root.render(
        React.createElement(ProfileInfoCard, {
          profile: sampleProfile,
          courts: sampleCourts,
          isStaff: true,
          onEditInfo: () => {},
        })
      );
    });
    assert.equal(container.querySelector('button[title="Opciones del perfil"]'), null);
  } finally {
    await cleanup();
  }
});

test('9. Comparación de dirty state real y handoffFromScroll en useSheetDragDismiss', async () => {
  // Comparación profunda y normalización
  assert.deepEqual(
    normalizeProfileInfoForCompare({
      name: '  Complejo Norte  ',
      countryCode: 'ar',
      description: undefined as any,
      coordinates: { lat: -34.5700001, lng: -58.4200002 },
    }).countryCode,
    'AR'
  );
  assert.equal(
    areProfileInfoDraftsEqual(
      {
        name: 'Complejo',
        description: '  Hola  ',
        alias: '',
        phone: undefined as any,
        country: 'Argentina',
        countryCode: 'ar',
        province: 'Buenos Aires',
        locality: 'Palermo',
        address: 'Av 1',
        coordinates: { lat: -34.5700001, lng: -58.4200001 },
      },
      {
        name: '  Complejo ',
        description: 'Hola',
        alias: null as any,
        phone: '',
        country: 'Argentina',
        countryCode: 'AR',
        province: 'Buenos Aires',
        locality: 'Palermo',
        address: 'Av 1',
        coordinates: { lat: -34.5700002, lng: -58.4200002 },
      }
    ),
    true
  );
  assert.equal(
    areProfileInfoDraftsEqual(
      { name: 'Complejo', coordinates: { lat: -34.57, lng: -58.42 } },
      { name: 'Complejo', coordinates: { lat: -34.58, lng: -58.42 } }
    ),
    false
  );
  assert.equal(
    areProfileInfoDraftsEqual(
      { name: 'Complejo', coordinates: { lat: -34.57, lng: -58.42 } },
      { name: 'Complejo', coordinates: null }
    ),
    false
  );

  // Test handoffFromScroll en useSheetDragDismiss
  const { dom, container, root, cleanup } = await setupDom();
  let dismissCount = 0;

  const createTouchEvent = (type: string, clientY: number, target: EventTarget) => {
    const ev = new dom.window.Event(type, { bubbles: true, cancelable: true }) as any;
    const touch = { clientX: 100, clientY, identifier: 1 };
    ev.touches = type === 'touchend' || type === 'touchcancel' ? [] : [touch];
    ev.changedTouches = [touch];
    Object.defineProperty(ev, 'target', { value: target, enumerable: true });
    return ev as TouchEvent;
  };

  const SheetHarness: React.FC<{ handoffFromScroll: boolean }> = ({ handoffFromScroll }) => {
    const drag = useSheetDragDismiss({
      onDismissRequest: () => {
        dismissCount += 1;
      },
      handoffFromScroll,
      distanceThresholdPx: 80,
    });
    return React.createElement(
      'div',
      { ref: drag.sheetRef, 'data-testid': 'sheet', 'data-offset': String(drag.dragOffsetY) },
      React.createElement('div', { 'data-testid': 'scroller', style: { overflowY: 'auto' } })
    );
  };

  try {
    await act(async () => {
      root.render(React.createElement(SheetHarness, { handoffFromScroll: true }));
    });
    const sheet = container.querySelector('[data-testid="sheet"]') as HTMLElement;
    const scroller = container.querySelector('[data-testid="scroller"]') as HTMLElement;
    Object.defineProperty(scroller, 'scrollHeight', { value: 900, configurable: true });
    Object.defineProperty(scroller, 'clientHeight', { value: 400, configurable: true });
    Object.defineProperty(sheet, 'offsetHeight', { value: 500, configurable: true });
    let simulatedScrollTop = 120;
    Object.defineProperty(scroller, 'scrollTop', {
      get: () => simulatedScrollTop,
      set: (v: number) => {
        simulatedScrollTop = v;
      },
      configurable: true,
    });

    // Inicia scrolleado -> llega a 0 -> continúa deslizando hacia abajo -> cierra sheet
    await act(async () => {
      sheet.dispatchEvent(createTouchEvent('touchstart', 100, scroller));
      sheet.dispatchEvent(createTouchEvent('touchmove', 160, scroller));
    });
    assert.equal(sheet.getAttribute('data-offset'), '0');

    simulatedScrollTop = 0;
    await act(async () => {
      sheet.dispatchEvent(createTouchEvent('touchmove', 280, scroller));
    });
    assert.ok(Number(sheet.getAttribute('data-offset')) > 80);

    await act(async () => {
      sheet.dispatchEvent(createTouchEvent('touchend', 280, scroller));
    });
    assert.equal(dismissCount, 1);

    // Con handoffFromScroll: false (comportamiento default de CourtEditModal), queda bloqueado
    await act(async () => {
      root.render(React.createElement(SheetHarness, { handoffFromScroll: false }));
    });
    simulatedScrollTop = 120;
    await act(async () => {
      sheet.dispatchEvent(createTouchEvent('touchstart', 100, scroller));
      simulatedScrollTop = 0;
      sheet.dispatchEvent(createTouchEvent('touchmove', 280, scroller));
      sheet.dispatchEvent(createTouchEvent('touchend', 280, scroller));
    });
    assert.equal(dismissCount, 1);
  } finally {
    await cleanup();
  }
});

test('10. Contrato de persistencia saveVenueProfileWithAdapter: mapeo exacto y preservación de campos protegidos y hermanos', async () => {
  const venueStore: Record<string, any> = {
    createdAt: '2026-01-01T00:00:00.000Z',
    ownerUid: 'uid_owner_real',
    members: { uid_owner_real: 'owner' },
    subscription: { plan: 'pro', active: true },
    email: 'historico@complejo.test',
    instagram: '@historico',
    services: { buffet: true },
    hours: DEFAULT_WEEKLY_HOURS,
  };
  let lastWrittenPayload: Record<string, any> | null = null;
  const privateOwnerWrites: Array<Record<string, any>> = [];

  const adapter: CatalogMutationAdapter = {
    environment: 'staging',
    queryAdapter: {
      fetchComplejoDoc: async () => ({ id: 'cx_staging_test', ...venueStore }),
      queryProductsByComplex: async () => [],
      fetchProductById: async () => null,
      queryCategoriesByType: async () => [],
      fetchCategoryById: async () => null,
    },
    deleteField: () => ({ __deleteField: true }),
    serverTimestamp: () => ({ __serverTimestamp: true }),
    getCurrentAuthUid: () => 'uid_owner_real',
    setComplejoMerge: async (_complexId, payload) => {
      lastWrittenPayload = payload;
      for (const [key, val] of Object.entries(payload)) {
        if (val && typeof val === 'object' && (val as any).__deleteField) {
          delete venueStore[key];
        } else {
          venueStore[key] = val;
        }
      }
    },
    updateComplejoFields: async () => {},
    setComplexPrivateOwnerMerge: async (_complexId, payload) => {
      privateOwnerWrites.push(payload);
    },
    fetchProductDoc: async () => null,
    setProductDocMerge: async () => {},
    setProductDoc: async () => {},
    updateProductFields: async () => {},
    deleteProductDoc: async () => {},
    fetchCategoryDoc: async () => null,
    setCategoryDocMerge: async () => {},
    updateCategoryFields: async () => {},
    deleteCategoryDoc: async () => {},
    setComplexCounterMerge: async () => {},
    commitDefaultExpenseCategoriesBatch: async () => {},
  };

  await saveVenueProfileWithAdapter(
    'cx_staging_test',
    {
      name: 'Complejo Actualizado',
      company: 'Complejo Actualizado',
      description: 'Canchas techadas y estacionamiento',
      alias: 'juego.mp',
      phone: '+5491155551111',
      country: 'Argentina',
      countryCode: 'AR',
      province: 'Buenos Aires',
      locality: 'Palermo',
      city: 'Palermo',
      address: 'Av. Santa Fe 4000',
      coordinates: { lat: -34.581234, lng: -58.420987 },
      locationSource: 'gps',
    },
    adapter,
    { scope: 'info', isOwner: true, confirmCommercialPhone: true }
  );

  assert.ok(lastWrittenPayload);
  const written = lastWrittenPayload as Record<string, any>;
  assert.equal(written.name, 'Complejo Actualizado');
  assert.equal(written.description, 'Canchas techadas y estacionamiento');
  assert.equal(written.alias, 'juego.mp');
  assert.equal(written.phone, '+5491155551111');
  assert.equal(written.country, 'Argentina');
  assert.equal(written.countryCode, 'AR');
  assert.equal(written.province, 'Buenos Aires');
  assert.equal(written.locality, 'Palermo');
  assert.equal(written.city, 'Palermo');
  assert.equal(written.address, 'Av. Santa Fe 4000');
  assert.deepEqual(written.coordinates, { lat: -34.581234, lng: -58.420987 });
  assert.equal(written.locationSource, 'gps');

  // Ningún campo protegido/ajeno fue escrito ni borrado
  for (const forbidden of ['complexId', 'ownerUid', 'createdAt', 'members', 'role', 'subscription', 'email', 'instagram']) {
    assert.equal(
      Object.prototype.hasOwnProperty.call(written, forbidden),
      false,
      `No debe escribirse ${forbidden}`
    );
  }
  assert.equal(venueStore.createdAt, '2026-01-01T00:00:00.000Z');
  assert.equal(venueStore.ownerUid, 'uid_owner_real');
  assert.deepEqual(venueStore.members, { uid_owner_real: 'owner' });
  assert.deepEqual(venueStore.subscription, { plan: 'pro', active: true });
  assert.equal(venueStore.email, 'historico@complejo.test');
  assert.equal(venueStore.instagram, '@historico');
  assert.deepEqual(venueStore.services, { buffet: true });
  assert.equal(venueStore.hours, DEFAULT_WEEKLY_HOURS);
  assert.equal(privateOwnerWrites.length, 1);
  assert.equal(privateOwnerWrites[0].legacyPhoneReviewStatus, 'confirmed_commercial');

  // Round-trip de recuperación real mediante mapComplejoDocToVenueProfile (incluyendo compatibilidad legacy city -> locality)
  const recovered = mapComplejoDocToVenueProfile('cx_staging_test', venueStore);
  assert.equal(recovered.country, 'Argentina');
  assert.equal(recovered.countryCode, 'AR');
  assert.equal(recovered.province, 'Buenos Aires');
  assert.equal(recovered.locality, 'Palermo');
  assert.equal(recovered.city, 'Palermo');
  assert.equal(recovered.address, 'Av. Santa Fe 4000');
  assert.deepEqual(recovered.coordinates, { lat: -34.581234, lng: -58.420987 });
  assert.equal(recovered.locationSource, 'gps');

  const legacyRecovered = mapComplejoDocToVenueProfile('cx_legacy', {
    name: 'Club Legacy',
    country: 'Uruguay',
    countryCode: 'UY',
    province: 'Montevideo',
    city: 'Pocitos',
    address: 'Bv. España 123',
  });
  assert.equal(legacyRecovered.locality, 'Pocitos');
  assert.equal(legacyRecovered.city, 'Pocitos');
  assert.equal(legacyRecovered.country, 'Uruguay');
  assert.equal(legacyRecovered.countryCode, 'UY');
  assert.equal(legacyRecovered.province, 'Montevideo');
  assert.equal(legacyRecovered.address, 'Bv. España 123');
});

test('11. MostradorBottomSheet (Editar mostrador / Editar gastos): useSheetDragDismiss con isOpen/handoff, AnimatePresence de cierre, sin X y protección contra recarga', async () => {
  const mostradorSrc = fs.readFileSync(
    path.join(ROOT_DIR, 'src/components/MostradorBottomSheet.tsx'),
    'utf8'
  );

  // Reutiliza useSheetDragDismiss con isOpen, handoffFromScroll y bloqueo por sub-modales
  assert.match(mostradorSrc, /import \{ useSheetDragDismiss \} from '\.\/courts\/useSheetDragDismiss';/);
  assert.match(mostradorSrc, /isOpen,\s*disabled: hasOpenSubModal,\s*onDismissRequest: onClose,\s*handoffFromScroll: true,/);
  // AnimatePresence envuelve el render condicional para animar el cierre
  assert.match(mostradorSrc, /<AnimatePresence>\s*\{isOpen && \(/);
  // Protección contra pull-to-refresh / recarga y drawer swipe global
  assert.match(mostradorSrc, /data-mostrador-sheet="true"/);
  assert.match(mostradorSrc, /data-no-drawer-swipe="true"/);
  assert.match(mostradorSrc, /data-court-drag-handle="true"/);
  assert.match(mostradorSrc, /overflow-y-auto overscroll-contain touch-pan-y/);
  // Botones X de esquina superior derecha eliminados en ambos modos
  assert.doesNotMatch(mostradorSrc, /title="Cerrar Gastos"/);
  assert.doesNotMatch(mostradorSrc, /title="Cerrar Mostrador"/);

  // Verifica que isOpen: false -> true re-vincula los listeners nativos correctamente
  const { dom, container, root, cleanup } = await setupDom();
  let dismissCount = 0;

  const MountWhileClosedHarness: React.FC<{ open: boolean }> = ({ open }) => {
    const drag = useSheetDragDismiss({
      isOpen: open,
      handoffFromScroll: true,
      distanceThresholdPx: 80,
      onDismissRequest: () => {
        dismissCount += 1;
      },
    });
    if (!open) return null;
    return React.createElement(
      'div',
      { ref: drag.sheetRef, 'data-testid': 'sheet', 'data-offset': String(drag.dragOffsetY) },
      React.createElement('div', { 'data-testid': 'scroller', style: { overflowY: 'auto' } })
    );
  };

  try {
    await act(async () => {
      root.render(React.createElement(MountWhileClosedHarness, { open: false }));
    });
    await act(async () => {
      root.render(React.createElement(MountWhileClosedHarness, { open: true }));
    });

    const sheet = container.querySelector('[data-testid="sheet"]') as HTMLElement;
    const scroller = container.querySelector('[data-testid="scroller"]') as HTMLElement;
    Object.defineProperty(scroller, 'scrollHeight', { value: 900, configurable: true });
    Object.defineProperty(scroller, 'clientHeight', { value: 400, configurable: true });
    Object.defineProperty(scroller, 'scrollTop', { value: 0, configurable: true });
    Object.defineProperty(sheet, 'offsetHeight', { value: 500, configurable: true });

    const makeTouch = (type: string, clientY: number) => {
      const ev = new dom.window.Event(type, { bubbles: true, cancelable: true }) as any;
      const touch = { clientX: 100, clientY, identifier: 1 };
      ev.touches = type === 'touchend' ? [] : [touch];
      ev.changedTouches = [touch];
      Object.defineProperty(ev, 'target', { value: scroller, enumerable: true });
      return ev as TouchEvent;
    };

    const moveEvent = makeTouch('touchmove', 240);
    let prevented = false;
    moveEvent.preventDefault = () => {
      prevented = true;
    };

    await act(async () => {
      sheet.dispatchEvent(makeTouch('touchstart', 100));
      sheet.dispatchEvent(moveEvent);
    });
    assert.equal(prevented, true, 'touchmove descendente debe prevenir el pull-to-refresh nativo');
    assert.ok(Number(sheet.getAttribute('data-offset')) > 80);

    await act(async () => {
      sheet.dispatchEvent(makeTouch('touchend', 240));
    });
    assert.equal(dismissCount, 1);
  } finally {
    await cleanup();
  }
});

test('12. Altura estable y transiciones mode="wait" en Editar mostrador + adaptación al teclado móvil en Editar perfil', async () => {
  const mostradorSrc = fs.readFileSync(
    path.join(ROOT_DIR, 'src/components/MostradorBottomSheet.tsx'),
    'utf8'
  );
  const profileModalSrc = fs.readFileSync(
    path.join(ROOT_DIR, 'src/modules/profile/components/ProfileInfoEditModal.tsx'),
    'utf8'
  );
  const dragHookSrc = fs.readFileSync(
    path.join(ROOT_DIR, 'src/components/courts/useSheetDragDismiss.ts'),
    'utf8'
  );

  // Altura compartida estable para Categorías, Productos y Rubros (sin crecer ni achicarse)
  assert.match(mostradorSrc, /h-\[85dvh\] max-h-\[85dvh\]/);
  assert.match(mostradorSrc, /data-mostrador-scroll="true"/);
  assert.match(mostradorSrc, /<AnimatePresence mode="wait" initial=\{false\}>/);
  assert.match(mostradorSrc, /view-expenses/);
  assert.match(mostradorSrc, /view-products/);
  assert.match(mostradorSrc, /view-categories/);
  assert.match(mostradorSrc, /mainScrollRef\.current\.scrollTop = 0/);
  assert.match(mostradorSrc, /flex-1 min-h-\[260px\] flex flex-col items-center justify-center/);

  // Adaptación al teclado móvil con visualViewport y auto-scroll en selectores geográficos
  assert.match(profileModalSrc, /window\.visualViewport/);
  assert.match(profileModalSrc, /onOpen=\{\(\) => handleGeoOpen\('profile-country'\)\}/);
  assert.match(profileModalSrc, /onOpen=\{\(\) => handleGeoOpen\('profile-province'\)\}/);
  assert.match(profileModalSrc, /onOpen=\{\(\) => handleGeoOpen\('profile-locality'\)\}/);
  assert.match(profileModalSrc, /pb-\[280px\]/);
  assert.match(dragHookSrc, /\[data-geo-select-panel\]/);
});

test('13. Horarios estrictamente en formato 24 horas (00:00–23:59): 01:00 vs 13:00, 00:00, 12:00, legado 24:00 y normalización', async () => {
  const { dom, container, root, cleanup } = await setupDom();
  let savedHours: Array<{ day: string; open: boolean; start: string; end: string }> | null = null;

  const initialHours = [
    { day: 'Lunes', open: true, start: '00:00', end: '12:00' },
    { day: 'Martes', open: true, start: '14:00', end: '01:00' },
    { day: 'Miércoles', open: true, start: '08:00', end: '13:00' },
    { day: 'Jueves', open: true, start: '1:00', end: '23:59' },
    { day: 'Viernes', open: true, start: '14:00', end: '24:00' },
    { day: 'Sábado', open: false, start: '14:00', end: '00:00' },
    { day: 'Domingo', open: false, start: '14:00', end: '00:00' },
  ];

  const changeSelect = async (ariaLabel: string, nextValue: string) => {
    const select = container.querySelector(
      `select[aria-label="${ariaLabel}"]`
    ) as HTMLSelectElement | null;
    assert.ok(select, `Debe existir select "${ariaLabel}"`);
    const setter = Object.getOwnPropertyDescriptor(
      dom.window.HTMLSelectElement.prototype,
      'value'
    )?.set;
    await act(async () => {
      setter?.call(select, nextValue);
      select.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
    });
  };

  try {
    await act(async () => {
      root.render(
        React.createElement(ProfileHoursEditModal, {
          initialHours,
          initialTimeZone: sampleProfile.timeZone,
          isSaving: false,
          validationError: null,
          saveError: null,
          onClearErrors: () => {},
          onSave: async (draft) => {
            savedHours = draft.hours.map((entry) => ({ ...entry }));
            return { ok: true };
          },
          onClose: () => {},
        })
      );
    });

    // Sin <input type="time"> nativos que dependan del locale 12h del dispositivo
    assert.equal(container.querySelectorAll('input[type="time"]').length, 0);
    const groups = Array.from(container.querySelectorAll('[data-time-format="24h"]'));
    assert.equal(groups.length, 10);

    // Opciones completas 00..23 y 00..59
    const mondayStartHour = container.querySelector(
      'select[aria-label="Hora de apertura Lunes (horas)"]'
    ) as HTMLSelectElement;
    const mondayStartMin = container.querySelector(
      'select[aria-label="Hora de apertura Lunes (minutos)"]'
    ) as HTMLSelectElement;
    assert.equal(mondayStartHour.options.length, 24);
    assert.equal(mondayStartHour.options[0].value, '00');
    assert.equal(mondayStartHour.options[1].value, '01');
    assert.equal(mondayStartHour.options[12].value, '12');
    assert.equal(mondayStartHour.options[13].value, '13');
    assert.equal(mondayStartHour.options[23].value, '23');
    assert.equal(mondayStartMin.options.length, 60);
    assert.equal(mondayStartMin.options[0].value, '00');
    assert.equal(mondayStartMin.options[59].value, '59');

    // Representación visual exacta sin AM/PM ni colapso 1:00
    assert.equal(
      container.querySelector('[aria-label="Hora de apertura Lunes"]')?.getAttribute('data-time-value'),
      '00:00'
    );
    assert.equal(
      container.querySelector('[aria-label="Hora de cierre Lunes"]')?.getAttribute('data-time-value'),
      '12:00'
    );
    assert.equal(
      container.querySelector('[aria-label="Hora de cierre Martes"]')?.getAttribute('data-time-value'),
      '01:00'
    );
    assert.equal(
      container.querySelector('[aria-label="Hora de cierre Miércoles"]')?.getAttribute('data-time-value'),
      '13:00'
    );
    assert.equal(
      container.querySelector('[aria-label="Hora de apertura Jueves"]')?.getAttribute('data-time-value'),
      '01:00'
    );
    assert.equal(
      container.querySelector('[aria-label="Hora de cierre Jueves"]')?.getAttribute('data-time-value'),
      '23:59'
    );
    assert.equal(
      container.querySelector('[aria-label="Hora de cierre Viernes"]')?.getAttribute('data-time-value'),
      '00:00'
    );

    // Editar Martes cierre -> 13:00 (tarde) y Miércoles apertura -> 01:00 (madrugada)
    await changeSelect('Hora de cierre Martes (horas)', '13');
    await changeSelect('Hora de apertura Miércoles (horas)', '01');
    await changeSelect('Hora de apertura Miércoles (minutos)', '30');

    const saveBtn = Array.from(container.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === 'Guardar'
    )!;
    await act(async () => {
      saveBtn.click();
    });

    assert.ok(savedHours);
    assert.equal(savedHours[0].start, '00:00');
    assert.equal(savedHours[0].end, '12:00');
    assert.equal(savedHours[1].start, '14:00');
    assert.equal(savedHours[1].end, '13:00');
    assert.equal(savedHours[2].start, '01:30');
    assert.equal(savedHours[2].end, '13:00');
    // Jueves y Viernes no editados conservan valores originales exactos
    assert.equal(savedHours[3].start, '1:00');
    assert.equal(savedHours[3].end, '23:59');
    assert.equal(savedHours[4].end, '24:00');

    // Reabrir con lo guardado conserva exactamente 00:00, 01:30, 12:00, 13:00, 23:59
    await act(async () => {
      root.render(
        React.createElement(ProfileHoursEditModal, {
          initialHours: savedHours!,
          initialTimeZone: sampleProfile.timeZone,
          isSaving: false,
          validationError: null,
          saveError: null,
          onClearErrors: () => {},
          onSave: async () => ({ ok: true }),
          onClose: () => {},
        })
      );
    });
    assert.equal(
      container.querySelector('[aria-label="Hora de cierre Martes"]')?.getAttribute('data-time-value'),
      '13:00'
    );
    assert.equal(
      container.querySelector('[aria-label="Hora de apertura Miércoles"]')?.getAttribute('data-time-value'),
      '01:30'
    );

    // Interpretación semántica 24h: madrugada vs tarde
    const oneAm = parseClockTime('01:00');
    const onePm = parseClockTime('13:00');
    assert.equal(oneAm.ok && oneAm.minutesFromMidnight, 60);
    assert.equal(onePm.ok && onePm.minutesFromMidnight, 780);
    assert.equal(doesCrossMidnightReal('14:00', '01:00'), true);
    assert.equal(doesCrossMidnightReal('08:00', '13:00'), false);
    assert.equal(doesCrossMidnightReal('14:00', '24:00'), false);

    // Formateo de respaldo en Agenda siempre HH:mm con cero a la izquierda
    assert.equal(
      formatListCardDateTime('2026-12-27', '1:00', { endTimeStr: '13:00' }).endsWith('01:00 a 13:00'),
      true
    );
    assert.equal(
      formatListCardDateTime('2026-12-27', '8:00', { endTimeStr: '00:00' }).endsWith('08:00 a 00:00'),
      true
    );
  } finally {
    await cleanup();
  }
});

