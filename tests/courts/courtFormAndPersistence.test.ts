import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import React, { act } from 'react';
import type { Root } from 'react-dom/client';
import { JSDOM } from 'jsdom';

import {
  COURT_SPORTS,
  COURT_SURFACES,
  FOOTBALL_SUBTYPES,
  formatCourtSportBadge,
  getSportColor,
} from '../../src/lib/courts/sportsConfig';
import {
  areCourtFormsEqual,
  buildCourtSavePayload,
  courtToFormValues,
  createDefaultCourtFormValues,
  generateNextDefaultCourtName,
  validateCourtForm,
} from '../../src/lib/courts/courtFormValidation';
import {
  deleteCourtWithAdapter,
  saveCourtWithAdapter,
} from '../../src/lib/catalogs/catalogMutations';
import {
  getCachedComplejoDocSnapshot,
  patchComplejoDocInCache,
} from '../../src/lib/catalogs/catalogCache';
import { clearCatalogSubscriptionsState } from '../../src/lib/catalogs/catalogSubscriptions';

let cachedClientMod: typeof import('react-dom/client') | null = null;
let cachedModalMod: typeof import('../../src/components/courts/CourtEditModal') | null = null;

async function setupDom() {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
    url: 'http://localhost:3000/',
    pretendToBeVisual: true,
  });

  const prev = {
    window: globalThis.window,
    document: globalThis.document,
    navigator: globalThis.navigator,
    HTMLElement: globalThis.HTMLElement,
    Element: (globalThis as any).Element,
    Node: (globalThis as any).Node,
    SVGElement: globalThis.SVGElement,
    Event: globalThis.Event,
    MouseEvent: (globalThis as any).MouseEvent,
    KeyboardEvent: globalThis.KeyboardEvent,
    TouchEvent: (globalThis as any).TouchEvent,
    PointerEvent: (globalThis as any).PointerEvent,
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
  (globalThis as any).TouchEvent = dom.window.TouchEvent || dom.window.Event;
  (globalThis as any).PointerEvent = dom.window.PointerEvent || dom.window.MouseEvent;
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

  if (!cachedClientMod) {
    cachedClientMod = await import('react-dom/client');
  }
  if (!cachedModalMod) {
    cachedModalMod = await import('../../src/components/courts/CourtEditModal');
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
    (globalThis as any).TouchEvent = prev.TouchEvent;
    (globalThis as any).PointerEvent = prev.PointerEvent;
    (globalThis as any).IS_REACT_ACT_ENVIRONMENT = prev.IS_REACT_ACT_ENVIRONMENT;
  };

  return { dom, container, root, cleanup, CourtEditModal: cachedModalMod.CourtEditModal };
}

function setInputValue(dom: JSDOM, selector: string, value: string) {
  const el = dom.window.document.querySelector(selector) as HTMLInputElement | null;
  assert.ok(el, `Input no encontrado: ${selector}`);
  const setter = Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, 'value')?.set;
  setter?.call(el, value);
  el.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
  el.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
}

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function createInMemoryCatalogAdapter(initialComplejo: Record<string, any>) {
  const store: Record<string, any> = { ...initialComplejo };
  const writes: Array<Record<string, any>> = [];
  const otherCollectionsUntouched = {
    bookings: [{ id: 'b1', courtId: 'c1', courtName: 'Cancha 1', price: 20000 }],
    matches: [{ id: 'm1', court_id: 'c1', status: 'jugado' }],
  };

  const adapter: any = {
    queryAdapter: {
      fetchComplejoDoc: async () => ({ ...store }),
    },
    setComplejoMerge: async (_complexId: string, payload: Record<string, any>) => {
      writes.push(payload);
      Object.assign(store, payload);
    },
  };

  return { adapter, store, writes, otherCollectionsUntouched };
}

test('1. sportsConfig y courtFormValidation: catálogo único, defaults, numeración automática y dirty check semántico', () => {
  assert.equal(COURT_SPORTS.length, 10);
  assert.equal(FOOTBALL_SUBTYPES.length, 6);
  assert.equal(COURT_SURFACES.length, 6);
  assert.equal(getSportColor('Fútbol'), '#019F3A');
  assert.equal(getSportColor('Pádel'), '#0044AA');
  assert.equal(formatCourtSportBadge({ sport: 'Fútbol', type: 'fútbol 7' }), 'Fut 7');
  assert.equal(formatCourtSportBadge({ sport: 'Pádel', type: 'Pádel' }), 'Pádel');

  // Numeración automática sin duplicar ni renombrar canchas existentes
  assert.equal(generateNextDefaultCourtName([]), 'Cancha 1');
  assert.equal(generateNextDefaultCourtName([{ name: 'Cancha 1' }]), 'Cancha 2');
  assert.equal(
    generateNextDefaultCourtName([{ name: 'Cancha 1' }, { name: 'Cancha 3' }]),
    'Cancha 4'
  );
  assert.equal(generateNextDefaultCourtName([{ name: 'cancha 2' }]), 'Cancha 3');

  // Valores predeterminados al crear
  const defaults = createDefaultCourtFormValues([]);
  assert.equal(defaults.name, 'Cancha 1');
  assert.equal(defaults.status, 'activa');
  assert.equal(defaults.sport, 'Fútbol');
  assert.equal(defaults.type, 'fútbol 5');
  assert.equal(defaults.surface, 'sintético');
  assert.equal(defaults.defaultDurationMinutes, 60);
  assert.deepEqual(defaults.pricesByDuration, {});
  assert.equal(defaults.is_roofed, false);
  assert.deepEqual(defaults.blockedCourts, []);

  // Validación: exige precio en duración seleccionada
  const invalidCheck = validateCourtForm(defaults);
  assert.equal(invalidCheck.isValid, false);
  assert.ok(invalidCheck.errors.price);

  const validValues = { ...defaults, pricesByDuration: { 60: 25000 } };
  const validCheck = validateCourtForm(validValues);
  assert.equal(validCheck.isValid, true);
  assert.equal(validCheck.derivedHourPrice, 25000);

  // Dirty check semántico: ignora orden de blockedCourts, espacios y referencias distintas
  const a = courtToFormValues({
    id: 'c1',
    name: 'Cancha 1',
    sport: 'Fútbol',
    type: 'fútbol 7',
    surface: 'sintético',
    status: 'activa',
    price_per_hour: 30000,
    blockedCourts: ['c2', 'c3'],
  });
  const b = {
    ...a,
    name: '  Cancha 1  ',
    blockedCourts: ['c3', 'c2'],
    pricesByDuration: { 60: 30000, 30: '' as const },
  };
  assert.equal(areCourtFormsEqual(a, b), true);

  const payload = buildCourtSavePayload(a, { id: 'c1' });
  assert.equal(payload.type, 'fútbol 7');
  assert.equal(payload.sport, 'Fútbol');
  assert.equal(payload.price, 30000);
});

test('2. Persistencia (saveCourtWithAdapter / deleteCourtWithAdapter): preserva subtipo fútbol, bloqueos mutuos, caché e históricos', async () => {
  clearCatalogSubscriptionsState();
  const complexId = 'comp_courts_test';
  const { adapter, store, otherCollectionsUntouched } = createInMemoryCatalogAdapter({
    id: complexId,
    name: 'Club Norte',
    courts: [
      {
        id: 'c1',
        name: 'Cancha 1',
        sport: 'Fútbol',
        type: 'fútbol 5',
        surface: 'sintético',
        price: 20000,
        price_per_hour: 20000,
        status: 'activa',
        blockedCourts: [],
      },
    ],
  });
  patchComplejoDocInCache(complexId, { ...store });

  // Crear segunda cancha con subtipo fútbol 7 y bloqueo mutuo con c1
  const createdId = await saveCourtWithAdapter(
    complexId,
    {
      id: 'c2',
      name: 'Cancha 2',
      sport: 'Fútbol',
      type: 'fútbol 7',
      surface: 'césped',
      status: 'activa',
      defaultDurationMinutes: 60,
      pricesByDuration: { 60: 36000 },
      blockedCourts: ['c1'],
    },
    adapter
  );

  assert.equal(createdId, 'c2');
  const savedC2 = store.courts.find((c: any) => c.id === 'c2');
  const updatedC1 = store.courts.find((c: any) => c.id === 'c1');
  assert.equal(savedC2.type, 'fútbol 7', 'Debe preservar subtipo fútbol 7 sin sobrescribirlo con Fútbol');
  assert.equal(savedC2.sport, 'Fútbol');
  assert.deepEqual(updatedC1.blockedCourts, ['c2']);

  // Caché actualizado
  const cached = getCachedComplejoDocSnapshot(complexId);
  assert.equal(cached?.data?.courts?.length, 2);

  // Eliminar c1 limpia bloqueos mutuos pero NO toca reservas ni partidos históricos
  await deleteCourtWithAdapter('c1', complexId, adapter);
  assert.equal(store.courts.length, 1);
  assert.equal(store.courts[0].id, 'c2');
  assert.deepEqual(store.courts[0].blockedCourts, []);
  assert.equal(otherCollectionsUntouched.bookings.length, 1);
  assert.equal(otherCollectionsUntouched.matches.length, 1);
  assert.equal(getCachedComplejoDocSnapshot(complexId)?.data?.courts?.length, 1);
});

test('3. UI Crear cancha: defaults, sin área de imagen, selectores, colores deporte y badges informativos', async () => {
  const { dom, container, root, cleanup, CourtEditModal } = await setupDom();
  let closeCalls = 0;

  try {
    await act(async () => {
      root.render(
        React.createElement(CourtEditModal, {
          editingCourt: null,
          courts: [{ id: 'c1', name: 'Cancha 1', sport: 'Fútbol', type: 'fútbol 5' }],
          onSave: async () => {},
          onDelete: async () => {},
          onClose: () => {
            closeCalls += 1;
          },
        })
      );
    });

    // Título y sin menú de 3 puntos en modo creación
    assert.equal(container.querySelector('#court-sheet-title')?.textContent, 'Agregar cancha');
    assert.equal(container.querySelector('[data-court-actions-trigger="true"]'), null);
    assert.equal(container.querySelector('input[type="file"]'), null);

    // Numeración automática -> Cancha 2
    assert.equal((container.querySelector('#court-name-input') as HTMLInputElement)?.value, 'Cancha 2');
    assert.equal(
      container.querySelector('[data-court-status="activa"]')?.getAttribute('aria-checked'),
      'true'
    );
    assert.equal(
      container.querySelector('[data-court-duration="60"]')?.getAttribute('aria-pressed'),
      'true'
    );
    assert.equal((container.querySelector('[data-court-price="60"]') as HTMLInputElement)?.value, '');
    assert.equal(
      container.querySelector('#is_roofed_checkbox')?.getAttribute('aria-checked'),
      'false'
    );

    // Asteriscos exactos: Canchas superpuestas y ¿Es techada? NO llevan asterisco
    const text = container.textContent || '';
    assert.equal(text.includes('Nombre de cancha *'), true);
    assert.equal(text.includes('Estado *'), true);
    assert.equal(text.includes('Deporte *'), true);
    assert.equal(text.includes('Tipo de cancha *'), true);
    assert.equal(text.includes('Superficie *'), true);
    assert.equal(text.includes('Duración y precio predeterminado *'), true);
    assert.equal(text.includes('Canchas superpuestas (Bloqueo mutuo)*'), false);
    assert.equal(text.includes('¿Es techada?*'), false);

    // Botones inicialmente grises (#999494)
    const cancelBtn = container.querySelector('[data-court-action="cancel"]') as HTMLButtonElement;
    const saveBtn = container.querySelector('[data-court-action="save"]') as HTMLButtonElement;
    assert.equal(cancelBtn.style.backgroundColor, 'rgb(153, 148, 148)');
    assert.equal(saveBtn.style.backgroundColor, 'rgb(153, 148, 148)');
    assert.equal(saveBtn.disabled, true);

    // Abrir selector de deporte: flecha rota 90° y solo opción seleccionada lleva color
    const sportBtn = container.querySelector('#court-sport-select') as HTMLButtonElement;
    await act(async () => {
      sportBtn.click();
    });
    const sportArrow = sportBtn.querySelector('[data-dropdown-arrow="true"]');
    assert.match(sportArrow?.getAttribute('class') || '', /rotate-90/);

    const futbolOpt = container.querySelector('[data-sport-option="Fútbol"]') as HTMLElement;
    const padelOpt = container.querySelector('[data-sport-option="Pádel"]') as HTMLElement;
    assert.equal(futbolOpt.style.backgroundColor, 'rgb(1, 159, 58)');
    assert.equal(futbolOpt.style.color, 'rgb(255, 255, 255)');
    assert.equal(padelOpt.style.backgroundColor, 'transparent');
    assert.equal(padelOpt.style.color, 'rgb(153, 148, 148)');

    // Abrir Superficie cierra Deporte automáticamente (sin 2 desplegables abiertos)
    const surfaceBtn = container.querySelector('#court-surface-select') as HTMLButtonElement;
    await act(async () => {
      surfaceBtn.click();
    });
    assert.equal(container.querySelector('[data-sport-option="Fútbol"]'), null);
    assert.ok(container.querySelector('[data-court-dropdown-panel="true"]'));

    // Touch/click afuera cierra el desplegable
    await act(async () => {
      dom.window.document.body.dispatchEvent(new dom.window.MouseEvent('mousedown', { bubbles: true }));
    });
    assert.equal(container.querySelector('[data-court-dropdown-panel="true"]'), null);

    // Íconos "i" muestran los textos exactos (renderizados por portal para evitar recorte/desbordamiento)
    await act(async () => {
      (container.querySelector('[data-court-info-trigger="pricing"]') as HTMLButtonElement).click();
    });
    assert.equal(
      dom.window.document.querySelector('[data-court-info-popover="pricing"]')?.textContent,
      'Solo el precio de la duración seleccionada es obligatorio. Los demás son opcionales y se prorratean solos si los dejás vacíos.'
    );
    await act(async () => {
      (container.querySelector('[data-court-info-trigger="overlaps"]') as HTMLButtonElement).click();
    });
    assert.equal(dom.window.document.querySelector('[data-court-info-popover="pricing"]'), null);
    assert.equal(
      dom.window.document.querySelector('[data-court-info-popover="overlaps"]')?.textContent,
      'Seleccioná las canchas que comparten el mismo espacio físico. Si esta cancha tiene un turno confirmado, las seleccionadas quedarán bloqueadas automáticamente en ese horario.'
    );

    // Cerrar sin cambios -> cierra directo sin tarjeta de confirmación
    await act(async () => {
      (container.querySelector('[data-court-info-trigger="overlaps"]') as HTMLButtonElement).click();
    });
    await act(async () => {
      cancelBtn.click();
    });
    assert.equal(closeCalls, 1);
    assert.equal(dom.window.document.querySelector('[data-court-dialog="discard-confirm"]'), null);
  } finally {
    await cleanup();
  }
});

test('4. Dirty check, confirmación de cambios sin guardar, fallo al guardar y gesto táctil de arrastre', async () => {
  const { dom, container, root, cleanup, CourtEditModal } = await setupDom();
  let closeCalls = 0;
  let shouldFailSave = true;
  let savedPayload: any = null;

  try {
    await act(async () => {
      root.render(
        React.createElement(CourtEditModal, {
          editingCourt: {
            id: 'c1',
            name: 'Cancha Central',
            sport: 'Fútbol',
            type: 'fútbol 7',
            surface: 'sintético',
            status: 'activa',
            defaultDurationMinutes: 60,
            pricesByDuration: { 60: 25000 },
            is_roofed: false,
            blockedCourts: [],
          },
          courts: [{ id: 'c1', name: 'Cancha Central' }],
          onSave: async (payload) => {
            if (shouldFailSave) {
              throw new Error('Error de red simulado');
            }
            savedPayload = payload;
          },
          onDelete: async () => {},
          onClose: () => {
            closeCalls += 1;
          },
        })
      );
    });

    // Re-seleccionar el mismo deporte NO marca dirty
    await act(async () => {
      (container.querySelector('#court-sport-select') as HTMLButtonElement).click();
    });
    await act(async () => {
      (container.querySelector('[data-sport-option="Fútbol"]') as HTMLElement).click();
    });
    assert.equal(
      container.querySelector('[data-court-sheet="true"]')?.getAttribute('data-court-dirty'),
      'false'
    );

    // Cambiar precio -> dirty=true y botón Guardar cambia a #019f3a
    await act(async () => {
      setInputValue(dom, '[data-court-price="60"]', '32000');
    });
    const saveBtn = container.querySelector('[data-court-action="save"]') as HTMLButtonElement;
    assert.equal(saveBtn.style.backgroundColor, 'rgb(1, 159, 58)');
    assert.equal(saveBtn.disabled, false);

    // Gesto de arrastre desde barra superior mayor al umbral -> abre confirmación
    const handle = container.querySelector('[data-court-drag-handle="true"]') as HTMLElement;
    const sheet = container.querySelector('[data-court-sheet="true"]') as HTMLElement;
    const makeTouchEvt = (type: string, clientY: number) => {
      const evt = new dom.window.Event(type, { bubbles: true, cancelable: true }) as any;
      evt.touches = [{ clientX: 100, clientY }];
      return evt;
    };
    await act(async () => {
      handle.dispatchEvent(makeTouchEvt('touchstart', 100));
    });
    await act(async () => {
      sheet.dispatchEvent(makeTouchEvt('touchmove', 260));
    });
    assert.equal(sheet.style.transform, 'translate3d(0px, 160px, 0px)');
    await act(async () => {
      sheet.dispatchEvent(makeTouchEvt('touchend', 260));
    });

    // Confirmación de cambios pendientes visible (sin botón X)
    const discardDialog = dom.window.document.querySelector('[data-court-dialog="discard-confirm"]');
    assert.ok(discardDialog);
    assert.match(discardDialog.textContent || '', /¿Estás seguro\?/);
    assert.match(discardDialog.textContent || '', /Hay cambios que no han sido guardados\./);
    assert.equal(discardDialog.querySelector('svg'), null);

    // Tocar afuera cierra SOLO la confirmación y preserva los cambios
    await act(async () => {
      discardDialog.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }));
    });
    assert.equal(dom.window.document.querySelector('[data-court-dialog="discard-confirm"]'), null);
    assert.equal((container.querySelector('[data-court-price="60"]') as HTMLInputElement)?.value, '$32.000');

    // Intento de guardar fallido NO descarta datos ni cierra el formulario
    await act(async () => {
      saveBtn.click();
    });
    assert.equal(closeCalls, 0);
    assert.match(container.textContent || '', /Error de red simulado/);
    assert.equal((container.querySelector('[data-court-price="60"]') as HTMLInputElement)?.value, '$32.000');

    // Guardado exitoso envía subtipo fútbol 7 preservado
    shouldFailSave = false;
    await act(async () => {
      saveBtn.click();
    });
    assert.equal(savedPayload?.type, 'fútbol 7');
    assert.equal(savedPayload?.price, 32000);

    // «No guardar» descarta y cierra
    await act(async () => {
      (container.querySelector('[data-court-action="cancel"]') as HTMLButtonElement).click();
    });
    await act(async () => {
      (dom.window.document.querySelector('[data-court-dialog-action="discard"]') as HTMLButtonElement).click();
    });
    assert.equal(closeCalls, 1);
  } finally {
    await cleanup();
  }
});

test('5. Menú de 3 puntos, confirmación sin X y eliminación con período cancelable de 6 s', async () => {
  const { dom, container, root, cleanup, CourtEditModal } = await setupDom();
  let deleteCalls = 0;
  let shouldFailDelete = false;

  try {
    await act(async () => {
      root.render(
        React.createElement(CourtEditModal, {
          editingCourt: {
            id: 'c9',
            name: 'Cancha 9',
            sport: 'Pádel',
            type: 'Pádel',
            surface: 'blindex',
            status: 'activa',
            defaultDurationMinutes: 90,
            pricesByDuration: { 90: 40000 },
          },
          courts: [{ id: 'c9', name: 'Cancha 9', sport: 'Pádel' }],
          deleteCountdownMs: 120,
          onSave: async () => {},
          onDelete: async () => {
            deleteCalls += 1;
            if (shouldFailDelete) {
              throw new Error('Fallo al borrar');
            }
          },
          onClose: () => {},
        })
      );
    });

    // Abrir menú de tres puntos
    await act(async () => {
      (container.querySelector('[data-court-actions-trigger="true"]') as HTMLButtonElement).click();
    });
    const deleteMenuBtn = container.querySelector('[data-court-action="delete"]') as HTMLButtonElement;
    assert.ok(deleteMenuBtn);
    assert.equal(deleteMenuBtn.textContent, 'Eliminar cancha');

    // Abrir tarjeta de confirmación de eliminación
    await act(async () => {
      deleteMenuBtn.click();
    });
    const confirmCard = dom.window.document.querySelector('[data-court-dialog="delete-confirm"]');
    assert.ok(confirmCard);
    assert.match(confirmCard.textContent || '', /¿Estás seguro\?/);
    assert.match(
      confirmCard.textContent || '',
      /Eliminarás esta cancha de manera permanente y perderás toda su información\./
    );
    assert.equal(confirmCard.querySelector('svg'), null);

    // Confirmar -> aparece tarjeta «Eliminando cancha» y todavía NO borra
    await act(async () => {
      (dom.window.document.querySelector('[data-court-dialog-action="confirm-delete"]') as HTMLButtonElement).click();
    });
    const progressCard = dom.window.document.querySelector('[data-court-dialog="delete-progress"]');
    assert.ok(progressCard);
    assert.match(progressCard.textContent || '', /Eliminando cancha/);
    assert.equal(deleteCalls, 0);

    // Cancelar durante la cuenta regresiva -> aborta sin ejecutar borrado
    await act(async () => {
      (dom.window.document.querySelector('[data-court-dialog-action="cancel-delete-countdown"]') as HTMLButtonElement).click();
    });
    await sleep(160);
    assert.equal(deleteCalls, 0);
    assert.equal(dom.window.document.querySelector('[data-court-dialog="delete-progress"]'), null);
    assert.equal((container.querySelector('#court-name-input') as HTMLInputElement)?.value, 'Cancha 9');

    // Probar fallo real al terminar la cuenta regresiva -> muestra estado de recuperación
    shouldFailDelete = true;
    await act(async () => {
      (container.querySelector('[data-court-actions-trigger="true"]') as HTMLButtonElement).click();
    });
    await act(async () => {
      (container.querySelector('[data-court-action="delete"]') as HTMLButtonElement).click();
    });
    await act(async () => {
      (dom.window.document.querySelector('[data-court-dialog-action="confirm-delete"]') as HTMLButtonElement).click();
    });
    await sleep(180);
    assert.equal(deleteCalls, 1);
    assert.ok(dom.window.document.querySelector('[data-court-dialog="delete-error"]'));

    // Reintentar con éxito -> ejecuta una sola vez más sin duplicar
    shouldFailDelete = false;
    await act(async () => {
      (dom.window.document.querySelector('[data-court-dialog-action="retry-delete"]') as HTMLButtonElement).click();
    });
    assert.equal(deleteCalls, 2);
  } finally {
    await cleanup();
  }
});

test('6. Auditoría estática de modularidad: sin window.confirm, sin storage/imagenes, cuenta regresiva real de 6s', () => {
  const rootDir = path.resolve(process.cwd());
  const courtEditSrc = fs.readFileSync(
    path.join(rootDir, 'src', 'components', 'courts', 'CourtEditModal.tsx'),
    'utf8'
  );
  const deleteFlowSrc = fs.readFileSync(
    path.join(rootDir, 'src', 'components', 'courts', 'useCourtDeleteFlow.ts'),
    'utf8'
  );
  const identityFieldsSrc = fs.readFileSync(
    path.join(rootDir, 'src', 'components', 'courts', 'CourtIdentityFields.tsx'),
    'utf8'
  );
  const controllerSrc = fs.readFileSync(
    path.join(rootDir, 'src', 'components', 'courts', 'useCourtFormController.ts'),
    'utf8'
  );
  const appSrc = fs.readFileSync(path.join(rootDir, 'src', 'App.tsx'), 'utf8');
  const profileCourtsCardSrc = fs.readFileSync(
    path.join(rootDir, 'src', 'modules', 'profile', 'components', 'ProfileCourtsCard.tsx'),
    'utf8'
  );

  assert.equal(courtEditSrc.includes('confirm('), false);
  assert.equal(courtEditSrc.includes('type="file"'), false);
  assert.equal(courtEditSrc.includes('firebase/storage'), false);
  assert.equal(identityFieldsSrc.includes('type="file"'), false);
  assert.equal(deleteFlowSrc.includes('COURT_DELETE_COUNTDOWN_MS = 6000'), true);
  assert.equal(controllerSrc.includes('useCourtDeleteFlow'), true);
  assert.equal(appSrc.includes('COURT_COLOR_PALETTE'), false);
  assert.equal(profileCourtsCardSrc.includes('formatCourtSportBadge'), true);
  assert.equal(profileCourtsCardSrc.includes('getSportColor'), true);
});

test('7. Correcciones QA: badges dentro del viewport, confirmación alineada con badge gris y arrastre no pasivo desde cualquier zona no interactiva', async () => {
  const { dom, container, root, cleanup, CourtEditModal } = await setupDom();
  let closeCalls = 0;

  try {
    // Simular viewport móvil angosto (320px)
    Object.defineProperty(dom.window, 'innerWidth', { value: 320, configurable: true });
    Object.defineProperty(dom.window, 'innerHeight', { value: 640, configurable: true });
    Object.defineProperty(dom.window.document.documentElement, 'clientWidth', {
      value: 320,
      configurable: true,
    });

    await act(async () => {
      root.render(
        React.createElement(CourtEditModal, {
          editingCourt: {
            id: 'c7',
            name: 'Cancha QA',
            sport: 'Fútbol',
            type: 'fútbol 5',
            surface: 'sintético',
            status: 'activa',
            defaultDurationMinutes: 60,
            pricesByDuration: { 60: 30000 },
          },
          courts: [{ id: 'c7', name: 'Cancha QA', sport: 'Fútbol' }],
          onSave: async () => {},
          onDelete: async () => {},
          onClose: () => {
            closeCalls += 1;
          },
        })
      );
    });

    // 7.1 Posicionamiento de CourtInfoBadge: clamped dentro de [12, 308] y flip vertical si no entra arriba
    const pricingTrigger = container.querySelector('[data-court-info-trigger="pricing"]') as HTMLButtonElement;
    pricingTrigger.getBoundingClientRect = () =>
      ({ top: 24, bottom: 40, left: 292, right: 308, width: 16, height: 16, x: 292, y: 24, toJSON: () => ({}) } as DOMRect);

    await act(async () => {
      pricingTrigger.click();
    });
    const popover = dom.window.document.querySelector('[data-court-info-popover="pricing"]') as HTMLElement;
    assert.ok(popover);
    assert.equal(popover.style.position, 'fixed');
    const popLeft = parseFloat(popover.style.left);
    const popMaxW = parseFloat(popover.style.maxWidth);
    assert.ok(popLeft >= 12, `left debe respetar margen izquierdo (>=12), recibido ${popLeft}`);
    assert.ok(popMaxW <= 320 - 24, `maxWidth debe caber en 320px, recibido ${popMaxW}`);
    assert.ok(popLeft + popMaxW <= 320, `popover no debe desbordar a la derecha: ${popLeft} + ${popMaxW}`);
    assert.equal(popover.getAttribute('data-popover-placement'), 'bottom');

    // Cerrar tooltip
    await act(async () => {
      pricingTrigger.click();
    });

    // 7.2 Menú de tres puntos (#999494) y diálogo de confirmación (título/desc izq, botones der + badge gris transitorio)
    await act(async () => {
      (container.querySelector('[data-court-actions-trigger="true"]') as HTMLButtonElement).click();
    });
    const deleteMenuBtn = container.querySelector('[data-court-action="delete"]') as HTMLButtonElement;
    assert.match(deleteMenuBtn.className, /text-\[#999494\]/);

    await act(async () => {
      deleteMenuBtn.click();
    });
    const confirmOverlay = dom.window.document.querySelector('[data-court-dialog="delete-confirm"]') as HTMLElement;
    assert.ok(confirmOverlay);
    const titleEl = confirmOverlay.querySelector('#court-delete-confirm-title') as HTMLElement;
    const descEl = confirmOverlay.querySelector('p') as HTMLElement;
    assert.match(titleEl.className, /text-left/);
    assert.match(descEl.className, /text-left/);

    const confirmBtn = confirmOverlay.querySelector('[data-court-dialog-action="confirm-delete"]') as HTMLButtonElement;
    const cancelBtn = confirmOverlay.querySelector('[data-court-dialog-action="cancel-delete-confirm"]') as HTMLButtonElement;
    const btnRow = confirmBtn.parentElement as HTMLElement;
    assert.match(btnRow.className, /justify-end/);
    assert.match(confirmBtn.className, /bg-transparent/);
    assert.match(cancelBtn.className, /bg-transparent/);

    // Presionar «Eliminar cancha»: aparece badge gris suave y desaparece al soltar
    await act(async () => {
      confirmBtn.dispatchEvent(new dom.window.Event('touchstart', { bubbles: true }));
    });
    assert.equal(confirmBtn.getAttribute('data-pressed'), 'true');
    assert.match(confirmBtn.className, /bg-slate-200\/70/);
    await act(async () => {
      confirmBtn.dispatchEvent(new dom.window.Event('touchend', { bubbles: true }));
    });
    assert.equal(confirmBtn.getAttribute('data-pressed'), 'false');
    assert.match(confirmBtn.className, /bg-transparent/);

    // Presionar «Cancelar»: aparece badge gris suave y desaparece al soltar
    await act(async () => {
      cancelBtn.dispatchEvent(new dom.window.Event('touchstart', { bubbles: true }));
    });
    assert.equal(cancelBtn.getAttribute('data-pressed'), 'true');
    assert.match(cancelBtn.className, /bg-slate-200\/70/);
    await act(async () => {
      cancelBtn.dispatchEvent(new dom.window.Event('touchend', { bubbles: true }));
    });
    assert.equal(cancelBtn.getAttribute('data-pressed'), 'false');

    // Cerrar confirmación para probar gestos del sheet
    await act(async () => {
      cancelBtn.click();
    });

    // 7.3 Aislamiento contra gestos globales y pull-to-refresh
    const backdrop = container.querySelector('[data-court-sheet-backdrop="true"]') as HTMLElement;
    const sheet = container.querySelector('[data-court-sheet="true"]') as HTMLElement;
    assert.equal(backdrop.getAttribute('data-no-drawer-swipe'), 'true');
    assert.equal(sheet.getAttribute('data-no-drawer-swipe'), 'true');
    assert.match(backdrop.className, /overscroll-contain/);
    assert.match(sheet.className, /overscroll-contain/);

    const makeTouchEvt = (type: string, clientY: number, cancelable = true) => {
      const evt = new dom.window.Event(type, { bubbles: true, cancelable }) as any;
      evt.touches = type === 'touchend' || type === 'touchcancel' ? [] : [{ clientX: 120, clientY }];
      return evt;
    };

    // Inicio en <input> NO debe arrastrar el sheet
    const nameInput = container.querySelector('#court-name-input') as HTMLInputElement;
    const inputMoveEvt = makeTouchEvt('touchmove', 260, true);
    await act(async () => {
      nameInput.dispatchEvent(makeTouchEvt('touchstart', 120));
      nameInput.dispatchEvent(inputMoveEvt);
    });
    assert.equal(inputMoveEvt.defaultPrevented, false);
    assert.equal(sheet.style.transform, 'translate3d(0px, 0px, 0px)');
    await act(async () => {
      nameInput.dispatchEvent(makeTouchEvt('touchend', 260));
    });
    assert.equal(closeCalls, 0);

    // Inicio en <label> estático (zona no interactiva): llama preventDefault() en touchmove y cierra con deslizamiento rápido
    const nameLabel = container.querySelector('label[for="court-name-input"]') as HTMLElement;
    assert.ok(nameLabel);
    const labelMoveEvt = makeTouchEvt('touchmove', 200, true);
    await act(async () => {
      nameLabel.dispatchEvent(makeTouchEvt('touchstart', 120));
      nameLabel.dispatchEvent(labelMoveEvt);
    });
    assert.equal(labelMoveEvt.defaultPrevented, true, 'touchmove nativo debe prevenir pull-to-refresh');
    assert.notEqual(sheet.style.transform, 'translate3d(0px, 0px, 0px)');
    await act(async () => {
      nameLabel.dispatchEvent(makeTouchEvt('touchend', 200));
    });
    assert.equal(closeCalls, 1, 'deslizamiento rápido desde label no interactivo debe cerrar la tarjeta');

    // Deslizamiento hacia arriba (scroll de contenido) NO llama preventDefault ni cierra
    const scrollUpEvt = makeTouchEvt('touchmove', 90, true);
    await act(async () => {
      nameLabel.dispatchEvent(makeTouchEvt('touchstart', 160));
      nameLabel.dispatchEvent(scrollUpEvt);
      nameLabel.dispatchEvent(makeTouchEvt('touchend', 90));
    });
    assert.equal(scrollUpEvt.defaultPrevented, false);
    assert.equal(closeCalls, 1);
  } finally {
    await cleanup();
  }
});
