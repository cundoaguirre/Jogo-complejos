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
  formatCourtDurationLabel,
  getCourtDefaultPriceDisplay,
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
  address: 'Av. Libertador 1234',
  phone: '+5491112345678',
  email: 'contacto@norte.com',
  instagram: '@complejonorte',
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
];

test('1. Auditoría estática de ProfileView en src/modules/profile/ y reutilización del encabezado compartido', () => {
  const appSrc = fs.readFileSync(path.join(ROOT_DIR, 'src/App.tsx'), 'utf8');
  const profileDir = path.join(ROOT_DIR, 'src/modules/profile');
  const readAllProfileFiles = (dir: string): string[] => {
    const out: string[] = [];
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) out.push(...readAllProfileFiles(full));
      else if (entry.name.endsWith('.ts') || entry.name.endsWith('.tsx')) {
        out.push(fs.readFileSync(full, 'utf8'));
      }
    }
    return out;
  };
  const allProfileSrc = readAllProfileFiles(profileDir).join('\n');

  // App.tsx mantiene el módulo desacoplado y reutiliza el encabezado compartido de Inicio/Usuarios
  assert.doesNotMatch(appSrc, /const ProfileView\s*=/);
  assert.match(appSrc, /import \{ ProfileView \} from '\.\/modules\/profile';/);
  assert.match(appSrc, /activeTab === 'finance' \|\| activeTab === 'users' \|\| activeTab === 'profile'\) \? capitalizedTodayDate :/);
  assert.doesNotMatch(appSrc, /activeTab === 'profile' \? 'Mi perfil'/);
  assert.doesNotMatch(appSrc, /Mí perfil/);
  assert.doesNotMatch(appSrc, /compressImage|handleUploadPhoto|handleDeletePhoto/);
  assert.match(appSrc, /<ProfileView[^>]*courts=\{courts\}/);
  assert.doesNotMatch(appSrc, /<ProfileView[^>]*isDarkMode=/);

  // El módulo profile no duplica listener de canchas, no usa base64/Storage ni inventa catálogo
  assert.doesNotMatch(allProfileSrc, /subscribeToCourts/);
  assert.doesNotMatch(allProfileSrc, /firebase\/storage|compressImage|handleUploadPhoto|handleDeletePhoto/);
  assert.doesNotMatch(allProfileSrc, /Estacionamiento.*Vestuarios.*Buffet/);
  assert.doesNotMatch(allProfileSrc, /favorites|favoritos|ratings|calificaciones|reviews|reseñas/i);
  assert.doesNotMatch(allProfileSrc, /DEFAULT_SERVICES|AMENITIES_CATALOG|HARDCODED_SERVICES/);

  // CourtEditModal y MostradorBottomSheet siguen integrados por sus contratos originales
  assert.match(allProfileSrc, /import \{ CourtEditModal \} from '\.\.\/\.\.\/\.\.\/components\/courts\/CourtEditModal';/);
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

test('3. Restricciones de permisos por rol (owner/manager vs staff) en tarjetas y acciones rápidas', async () => {
  const { container, root, cleanup } = await setupDom();
  try {
    // Staff: solo lectura en info y canchas, sin Editar gastos, Editar mostrador visible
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
            hours: sampleProfile.hours,
            timeZone: sampleProfile.timeZone,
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

    const staffEditProfileBtn = Array.from(container.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === 'Editar perfil'
    );
    assert.equal(staffEditProfileBtn, undefined);
    assert.equal(container.querySelector('button[title="Opciones de canchas"]'), null);
    assert.equal(container.textContent?.includes('+ nueva cancha'), false);
    assert.equal(container.textContent?.includes('Editar mostrador'), true);
    assert.equal(container.textContent?.includes('Editar gastos'), false);

    // Owner/Manager: ve Editar perfil, menú ..., + nueva cancha y Editar gastos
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
            hours: sampleProfile.hours,
            timeZone: sampleProfile.timeZone,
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

    const ownerEditProfileBtn = Array.from(container.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === 'Editar perfil'
    );
    assert.ok(ownerEditProfileBtn);
    assert.notEqual(container.querySelector('button[title="Opciones de canchas"]'), null);
    assert.equal(container.textContent?.includes('+ nueva cancha'), true);
    assert.equal(container.textContent?.includes('Editar mostrador'), true);
    assert.equal(container.textContent?.includes('Editar gastos'), true);
    assert.equal(container.textContent?.includes('Fútbol, Pádel'), true);
    assert.equal(container.textContent?.includes('60.000 h y 30m'), true);
    assert.equal(container.textContent?.includes('(Inactiva)'), true);
  } finally {
    await cleanup();
  }
});

test('4. ProfileInfoEditModal muestra aviso honesto de foto, contador 250 y conserva borrador ante error', async () => {
  const { dom, container, root, cleanup } = await setupDom();
  let closeCount = 0;
  let capturedDraftName = '';
  let capturedInitialDesc = '';

  try {
    // Fallo de guardado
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
            capturedInitialDesc = meta.initialDescription || '';
            return { ok: false, error: 'Sin conexión.' };
          },
          onClose: () => {
            closeCount += 1;
          },
        })
      );
    });

    assert.equal(
      container.textContent?.includes('Storage'),
      true,
      'Debe explicar honestamente que subir foto requiere Storage'
    );
    assert.equal(
      container.textContent?.includes(`${sampleProfile.description.length} / ${PROFILE_DESCRIPTION_MAX_LENGTH}`),
      true,
      'Debe mostrar contador de caracteres de descripción'
    );

    const nameInput = container.querySelector('input[placeholder="Ej: Complejo Jogo"]') as HTMLInputElement;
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
    assert.equal(capturedInitialDesc, 'Sede principal');
    assert.equal(closeCount, 0, 'El modal NO debe cerrarse cuando falla el guardado');
    assert.equal(nameInput.value, 'Complejo Editado', 'El borrador del usuario debe conservarse');

    // Render con mensaje de error visible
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

    assert.equal(closeCount, 1, 'El modal debe cerrarse únicamente cuando ok === true');
  } finally {
    await cleanup();
  }
});

test('5. ProfileHoursEditModal usa OpenClosedSegmented por día, no se cierra ante error y cierra cuando ok === true', async () => {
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

    const groups = container.querySelectorAll('[role="radiogroup"]');
    assert.equal(groups.length, sampleProfile.hours.length, 'Cada día debe mostrar un radiogroup Abierto/Cerrado');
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

test('6. Helpers de derivación: deportes únicos, etiquetas de duración, precio predeterminado y estado abierto/cerrado con cruce de medianoche', () => {
  const uniqueSports = extractUniqueComplexSports([
    ...sampleCourts,
    { id: 'c_3', name: 'Cancha 3', sport: 'fútbol', type: 'fútbol 7' } as Court,
  ]);
  assert.deepEqual(uniqueSports, ['Fútbol', 'Pádel']);

  assert.equal(formatCourtDurationLabel(30), '30m');
  assert.equal(formatCourtDurationLabel(60), 'h');
  assert.equal(formatCourtDurationLabel(90), 'h y 30m');
  assert.equal(formatCourtDurationLabel(120), '2h');

  const padelDisplay = getCourtDefaultPriceDisplay(sampleCourts[1]);
  assert.equal(padelDisplay.durationMinutes, 90);
  assert.equal(padelDisplay.durationLabel, 'h y 30m');
  assert.equal(padelDisplay.price, 60000);

  // Lunes 18:00 a 02:00 (cruza medianoche) en America/Argentina/Buenos_Aires (UTC-3)
  const schedule: DayScheduleSaaS[] = [
    { day: 'Lunes', open: true, start: '18:00', end: '02:00' },
    { day: 'Martes', open: false, start: '14:00', end: '00:00' },
    { day: 'Miércoles', open: false, start: '14:00', end: '00:00' },
    { day: 'Jueves', open: false, start: '14:00', end: '00:00' },
    { day: 'Viernes', open: false, start: '14:00', end: '00:00' },
    { day: 'Sábado', open: false, start: '14:00', end: '00:00' },
    { day: 'Domingo', open: false, start: '14:00', end: '00:00' },
  ];
  // 2026-12-28 es lunes. 2026-12-29 01:15 ART = 2026-12-29T04:15:00Z (abierto por la ventana del lunes)
  const mondayNightOpenMs = Date.parse('2026-12-29T04:15:00Z');
  // 2026-12-29 02:30 ART = 2026-12-29T05:30:00Z (cerrado)
  const tuesdayClosedMs = Date.parse('2026-12-29T05:30:00Z');
  // 2026-12-28 20:00 ART = 2026-12-28T23:00:00Z (abierto)
  const mondayEveningOpenMs = Date.parse('2026-12-28T23:00:00Z');

  assert.equal(
    deriveIsScheduleOpenNow({ hours: schedule, timeZone: 'America/Argentina/Buenos_Aires' }, mondayEveningOpenMs),
    true
  );
  assert.equal(
    deriveIsScheduleOpenNow({ hours: schedule, timeZone: 'America/Argentina/Buenos_Aires' }, mondayNightOpenMs),
    true
  );
  assert.equal(
    deriveIsScheduleOpenNow({ hours: schedule, timeZone: 'America/Argentina/Buenos_Aires' }, tuesdayClosedMs),
    false
  );
});

test('7. OpenClosedSegmented (exclusión mutua) y ProfileServicesCard (vacío honesto, toggle real y rol staff)', async () => {
  const { container, root, cleanup } = await setupDom();
  let lastOpenState: boolean | null = null;
  let toggledService: [string, boolean] | null = null;

  try {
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
    assert.equal(radios.length, 2);
    assert.equal(radios[0].getAttribute('aria-checked'), 'true');
    assert.equal(radios[1].getAttribute('aria-checked'), 'false');

    await act(async () => {
      (radios[1] as HTMLButtonElement).click();
    });
    assert.equal(lastOpenState, false);

    // ProfileServicesCard vacío -> mensaje honesto pendiente de catálogo
    await act(async () => {
      root.render(
        React.createElement(ProfileServicesCard, {
          services: {},
          isStaff: false,
          savingServiceKey: null,
          saveError: null,
          onToggleService: () => {},
        })
      );
    });
    assert.equal(container.textContent?.includes('catálogo definitivo'), true);
    assert.equal(container.querySelectorAll('button').length, 0);

    // ProfileServicesCard con claves reales -> renderiza y permite alternar para owner/manager
    await act(async () => {
      root.render(
        React.createElement(ProfileServicesCard, {
          services: { buffet: true, wifi: false },
          isStaff: false,
          savingServiceKey: null,
          saveError: null,
          onToggleService: (key, nextVal) => {
            toggledService = [key, nextVal];
          },
        })
      );
    });
    const chips = container.querySelectorAll('button');
    assert.equal(chips.length, 2);
    assert.equal(chips[0].getAttribute('aria-pressed'), 'true');
    assert.equal(chips[1].getAttribute('aria-pressed'), 'false');
    await act(async () => {
      chips[1].click();
    });
    assert.deepEqual(toggledService, ['wifi', true]);

    // Staff: botones deshabilitados y error visible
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
  } finally {
    await cleanup();
  }
});
