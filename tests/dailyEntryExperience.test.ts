import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { JSDOM } from 'jsdom';

import {
  ONBOARDING_LOADING_IMAGE_SRC,
  ONBOARDING_LOGO_GREEN_SRC,
  TRANSITION_TIMINGS_MS,
  type TransitionPhase,
} from '../src/lib/onboardingTransition';
import {
  DAILY_MIN_LOADING_VISIBLE_MS,
  DAILY_WELCOME_SEQUENCE_TOTAL_MS,
  DAILY_WELCOME_STORAGE_KEY,
  DAILY_WELCOME_TIMINGS_MS,
  getLocalCalendarDateKey,
  hasPersistedSessionHint,
  markDailyWelcomeSeen,
  readDailyWelcomeSeenDate,
  resolveDailyEntryOverlayMode,
  shouldShowDailyWelcome,
  type DailyEntryStorageLike,
} from '../src/lib/dailyEntry';
import { DailyEntryOverlay } from '../src/components/entry/DailyEntryOverlay';
import { useDailyEntryController } from '../src/components/entry/useDailyEntryController';

const ROOT_DIR = path.resolve(process.cwd());

function createMemoryStorage(initial?: Record<string, string>): DailyEntryStorageLike & {
  dump: () => Record<string, string>;
  removeItem: (key: string) => void;
} {
  const map = new Map<string, string>(Object.entries(initial || {}));
  return {
    getItem: (key) => (map.has(key) ? map.get(key)! : null),
    setItem: (key, value) => {
      map.set(key, String(value));
    },
    removeItem: (key) => {
      map.delete(key);
    },
    dump: () => Object.fromEntries(map.entries()),
  };
}

function setupFakeDom() {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
    url: 'http://localhost:3000/',
    pretendToBeVisual: true,
  });

  const prev = {
    window: globalThis.window,
    document: globalThis.document,
    navigator: globalThis.navigator,
    HTMLElement: globalThis.HTMLElement,
    SVGElement: globalThis.SVGElement,
    Event: globalThis.Event,
    requestAnimationFrame: globalThis.requestAnimationFrame,
    cancelAnimationFrame: globalThis.cancelAnimationFrame,
    IS_REACT_ACT_ENVIRONMENT: (globalThis as any).IS_REACT_ACT_ENVIRONMENT,
  };

  let nowMs = 0;
  let nextTimerId = 1;
  let nextRafId = 1;
  const timers = new Map<number, { fn: () => void; at: number }>();
  const rafs = new Map<number, FrameRequestCallback>();

  const fakeSetTimeout = (fn: TimerHandler, ms = 0) => {
    const id = nextTimerId++;
    timers.set(id, {
      fn: typeof fn === 'function' ? () => fn() : () => {},
      at: nowMs + Math.max(0, Number(ms) || 0),
    });
    return id as unknown as ReturnType<typeof setTimeout>;
  };

  const fakeClearTimeout = (id: ReturnType<typeof setTimeout> | number | undefined) => {
    if (typeof id === 'number') {
      timers.delete(id);
    }
  };

  const fakeRaf = (cb: FrameRequestCallback) => {
    const id = nextRafId++;
    rafs.set(id, cb);
    return id;
  };

  const fakeCaf = (id: number) => {
    rafs.delete(id);
  };

  (globalThis as any).window = dom.window;
  (globalThis as any).document = dom.window.document;
  Object.defineProperty(globalThis, 'navigator', {
    value: dom.window.navigator,
    configurable: true,
    writable: true,
  });
  (globalThis as any).HTMLElement = dom.window.HTMLElement;
  (globalThis as any).SVGElement = dom.window.SVGElement;
  (globalThis as any).Event = dom.window.Event;
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

  (dom.window as any).setTimeout = fakeSetTimeout;
  (dom.window as any).clearTimeout = fakeClearTimeout;
  (dom.window as any).requestAnimationFrame = fakeRaf;
  (dom.window as any).cancelAnimationFrame = fakeCaf;
  (globalThis as any).requestAnimationFrame = fakeRaf;
  (globalThis as any).cancelAnimationFrame = fakeCaf;

  const flushRafs = async () => {
    await act(async () => {
      const pending = Array.from(rafs.entries());
      rafs.clear();
      for (const [, cb] of pending) {
        cb(nowMs);
      }
    });
  };

  const advanceMs = async (deltaMs: number) => {
    const target = nowMs + deltaMs;
    while (true) {
      let earliestId: number | null = null;
      let earliestAt = Infinity;
      for (const [id, entry] of timers.entries()) {
        if (entry.at <= target && entry.at < earliestAt) {
          earliestAt = entry.at;
          earliestId = id;
        }
      }
      if (earliestId === null) break;
      const entry = timers.get(earliestId)!;
      timers.delete(earliestId);
      nowMs = entry.at;
      await act(async () => {
        entry.fn();
      });
      if (rafs.size > 0) {
        await flushRafs();
      }
    }
    nowMs = target;
    if (rafs.size > 0) {
      await flushRafs();
    }
  };

  const container = dom.window.document.getElementById('root')!;
  const root: Root = createRoot(container);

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
    (globalThis as any).SVGElement = prev.SVGElement;
    (globalThis as any).Event = prev.Event;
    (globalThis as any).requestAnimationFrame = prev.requestAnimationFrame;
    (globalThis as any).cancelAnimationFrame = prev.cancelAnimationFrame;
    (globalThis as any).IS_REACT_ACT_ENVIRONMENT = prev.IS_REACT_ACT_ENVIRONMENT;
  };

  return {
    dom,
    container,
    root,
    flushRafs,
    advanceMs,
    pendingTimersCount: () => timers.size,
    pendingRafsCount: () => rafs.size,
    cleanup,
  };
}

interface HarnessProps {
  isAuthenticated: boolean;
  isLoadingData: boolean;
  bypass?: boolean;
  storage: DailyEntryStorageLike;
  getNow: () => Date;
  onPhaseChange?: (phase: TransitionPhase) => void;
}

const DailyEntryHarness: React.FC<HarnessProps> = ({
  isAuthenticated,
  isLoadingData,
  bypass = false,
  storage,
  getNow,
  onPhaseChange,
}) => {
  const daily = useDailyEntryController({
    isAuthenticated,
    isLoadingData,
    bypass,
    storage,
    getNow,
  });

  const handlePhaseChange = (phase: TransitionPhase) => {
    daily.onTransitionPhaseChange(phase);
    onPhaseChange?.(phase);
  };

  const contentLabel = daily.isBlockingAuthBootstrap
    ? 'bootstrap'
    : !isAuthenticated
    ? 'login'
    : isLoadingData
    ? 'auth_loading'
    : 'dashboard';

  return React.createElement(
    React.Fragment,
    null,
    React.createElement('div', { 'data-harness-view': contentLabel }, contentLabel),
    React.createElement(DailyEntryOverlay, {
      active: daily.active,
      bypass: daily.bypass,
      skipWelcomeSequence: daily.skipWelcomeSequence,
      showLoadingImage: daily.showLoadingImage,
      holdBeforeDecision: daily.holdBeforeDecision,
      isDashboardReady: daily.isDashboardReady,
      mode: daily.mode,
      onLogoSequenceComplete: daily.onLogoSequenceComplete,
      onSequenceComplete: daily.onSequenceComplete,
      onPhaseChange: handlePhaseChange,
    })
  );
};

function dispatchImageEvent(
  container: HTMLElement,
  dom: JSDOM,
  eventName: 'load' | 'error'
) {
  const img = container.querySelector<HTMLImageElement>('[data-transition-loading-image="true"]');
  assert.ok(img, 'La capa de precarga de 1000434785.jpg debe estar montada');
  img.dispatchEvent(new dom.window.Event(eventName));
  return img;
}

test('0. Constantes temporales reutilizan exactamente onboardingTransition.ts y 1500 ms es exclusivo de entrada diaria', () => {
  assert.equal(DAILY_WELCOME_TIMINGS_MS.curtainIn, TRANSITION_TIMINGS_MS.giftToWhite);
  assert.equal(DAILY_WELCOME_TIMINGS_MS.whiteBeforeLogo, TRANSITION_TIMINGS_MS.whiteBeforeLogo);
  assert.equal(DAILY_WELCOME_TIMINGS_MS.whiteToLogo, TRANSITION_TIMINGS_MS.whiteToLogo);
  assert.equal(DAILY_WELCOME_TIMINGS_MS.logoHold, TRANSITION_TIMINGS_MS.logoHold);
  assert.equal(DAILY_WELCOME_TIMINGS_MS.logoToWhite, TRANSITION_TIMINGS_MS.logoToWhite);
  assert.equal(DAILY_WELCOME_TIMINGS_MS.whiteBeforeImage, TRANSITION_TIMINGS_MS.whiteBeforeImage);
  assert.equal(DAILY_WELCOME_TIMINGS_MS.revealImage, TRANSITION_TIMINGS_MS.whiteToImage);
  assert.equal(DAILY_WELCOME_TIMINGS_MS.imagePrepTimeout, TRANSITION_TIMINGS_MS.imagePrepTimeout);
  assert.equal(DAILY_WELCOME_TIMINGS_MS.exitFade, TRANSITION_TIMINGS_MS.exitFade);
  assert.equal(DAILY_WELCOME_SEQUENCE_TOTAL_MS, 1700);
  assert.equal(DAILY_MIN_LOADING_VISIBLE_MS, 1500);
  assert.equal(TRANSITION_TIMINGS_MS.minLoadingPresentation, 6000, 'El mínimo original del onboarding (6000 ms) no debe modificarse');

  const storage = createMemoryStorage();
  const day1 = new Date(2026, 11, 29, 9, 15, 0);
  const written = markDailyWelcomeSeen({ storage, now: day1 });
  assert.equal(written, '2026-12-29');
  assert.deepEqual(storage.dump(), { [DAILY_WELCOME_STORAGE_KEY]: '2026-12-29' });
  assert.equal(readDailyWelcomeSeenDate({ storage }), '2026-12-29');
});

test('1. Reutilización estricta: DailyEntryOverlay no duplica la cortina ni el logo verde sino que reutiliza OnboardingTransitionOverlay', () => {
  const dailyOverlaySrc = fs.readFileSync(
    path.join(ROOT_DIR, 'src', 'components', 'entry', 'DailyEntryOverlay.tsx'),
    'utf8'
  );
  assert.equal(
    dailyOverlaySrc.includes('OnboardingTransitionOverlay'),
    true,
    'DailyEntryOverlay debe reutilizar directamente OnboardingTransitionOverlay'
  );
  assert.equal(
    dailyOverlaySrc.includes('data-transition-curtain'),
    false,
    'DailyEntryOverlay no debe duplicar la cortina blanca'
  );
  assert.equal(
    dailyOverlaySrc.includes('data-transition-center-logo'),
    false,
    'DailyEntryOverlay no debe duplicar el logo verde'
  );
  assert.equal(
    dailyOverlaySrc.includes('data-daily-welcome'),
    false,
    'DailyEntryOverlay no debe renderizar un wrapper paralelo bg-white que oculte la secuencia'
  );
});

test('2. Primera apertura del día sin sesión: secuencia exacta original blanca -> logo verde -> blanca -> exit (sin mostrar imagen en login)', async () => {
  const env = setupFakeDom();
  const storage = createMemoryStorage();
  const today = new Date(2026, 11, 29, 8, 0, 0);
  const phases: TransitionPhase[] = [];

  try {
    await act(async () => {
      env.root.render(
        React.createElement(DailyEntryHarness, {
          isAuthenticated: false,
          isLoadingData: false,
          storage,
          getNow: () => today,
          onPhaseChange: (p) => phases.push(p),
        })
      );
    });
    await env.flushRafs();

    // Precarga oculta de 1000434785.jpg activa desde el montaje, pero invisible (sin chrome)
    const preloadLayer = env.container.querySelector('[data-transition-image-layer="true"]') as HTMLElement;
    assert.ok(preloadLayer, 'Debe precargar la imagen desde el montaje');
    assert.equal(preloadLayer.getAttribute('aria-hidden'), 'true');
    assert.equal(env.container.querySelector('[data-transition-loading="true"]'), null, 'No debe mostrar Cargando... en login');

    // Verificar logo verde original precargado eager y progresión de opacidad
    const logo = env.container.querySelector<HTMLImageElement>('[data-transition-center-logo="green"]');
    assert.ok(logo);
    assert.equal(logo.getAttribute('src'), ONBOARDING_LOGO_GREEN_SRC);
    assert.equal(logo.getAttribute('loading'), 'eager');
    assert.equal(logo.getAttribute('decoding'), 'async');
    assert.equal(logo.style.opacity, '0', 'El logo arranca oculto durante gift_to_white');

    // Wrapper raíz de la transición SIN bg-white (solo la cortina tiene bg-white)
    const transitionRoot = env.container.querySelector<HTMLElement>('[data-onboarding-transition="true"]');
    assert.ok(transitionRoot);
    assert.equal(transitionRoot.className.includes('bg-white'), false);

    // 300 ms -> white_before_logo (200 ms)
    await env.advanceMs(300);
    assert.equal(phases[phases.length - 1], 'white_before_logo');
    assert.equal(logo.style.opacity, '0');

    // +200 ms -> white_to_logo (300 ms fade in)
    await env.advanceMs(200);
    assert.equal(phases[phases.length - 1], 'white_to_logo');
    assert.equal(logo.style.opacity, '1');

    // +300 ms -> logo_hold (600 ms)
    await env.advanceMs(300);
    assert.equal(phases[phases.length - 1], 'logo_hold');
    assert.equal(logo.style.opacity, '1');

    // +600 ms -> logo_to_white (300 ms fade out)
    await env.advanceMs(600);
    assert.equal(phases[phases.length - 1], 'logo_to_white');
    assert.equal(logo.style.opacity, '0');
    assert.equal(storage.getItem(DAILY_WELCOME_STORAGE_KEY), null);

    // +300 ms -> white_before_image (1700 ms): marca la fecha local
    await env.advanceMs(300);
    assert.equal(storage.getItem(DAILY_WELCOME_STORAGE_KEY), '2026-12-29');
    assert.equal(phases[phases.length - 1], 'white_before_image');

    // +200 ms -> exiting (sin mostrar la imagen sobre login)
    await env.advanceMs(200);
    assert.equal(phases[phases.length - 1], 'exiting');
    assert.equal(preloadLayer.getAttribute('aria-hidden'), 'true');

    // +300 ms -> done -> login visible sin overlay activo
    await env.advanceMs(300);
    assert.equal(phases[phases.length - 1], 'done');
    assert.equal(env.container.querySelector('[data-daily-entry-overlay="true"]'), null);
    assert.equal(env.container.querySelector('[data-harness-view]')?.getAttribute('data-harness-view'), 'login');
  } finally {
    await env.cleanup();
  }
});

test('3. Primera apertura del día con sesión: espera carga real de imagen, exige 1500 ms desde fully_visible (NO 0 ms aunque Firebase termine a 400 ms)', async () => {
  const env = setupFakeDom();
  const storage = createMemoryStorage();
  const today = new Date(2026, 11, 29, 9, 0, 0);
  const phases: TransitionPhase[] = [];

  try {
    await act(async () => {
      env.root.render(
        React.createElement(DailyEntryHarness, {
          isAuthenticated: true,
          isLoadingData: true,
          storage,
          getNow: () => today,
          onPhaseChange: (p) => phases.push(p),
        })
      );
    });
    await env.flushRafs();

    // Datos resuelven muy rápido (400 ms) durante la secuencia del logo
    await env.advanceMs(400);
    await act(async () => {
      env.root.render(
        React.createElement(DailyEntryHarness, {
          isAuthenticated: true,
          isLoadingData: false,
          storage,
          getNow: () => today,
          onPhaseChange: (p) => phases.push(p),
        })
      );
    });
    await env.flushRafs();

    // Avanza hasta fin de white_before_image (1700 + 200 = 1900 ms) SIN que la imagen haya cargado aún
    await env.advanceMs(1500);
    assert.equal(storage.getItem(DAILY_WELCOME_STORAGE_KEY), '2026-12-29');
    assert.equal(phases[phases.length - 1], 'white_before_image');
    const preloadLayer = env.container.querySelector('[data-transition-image-layer="true"]') as HTMLElement;
    assert.equal(preloadLayer.getAttribute('aria-hidden'), 'true', 'No debe revelar la imagen antes de que cargue');

    // La imagen termina de cargar recién a los 2300 ms (+400 ms de espera)
    await env.advanceMs(400);
    await act(async () => {
      dispatchImageEvent(env.container, env.dom, 'load');
    });
    await env.flushRafs();

    assert.equal(phases[phases.length - 1], 'white_to_image');
    assert.equal(preloadLayer.getAttribute('aria-hidden'), 'false');
    assert.ok(env.container.querySelector('[data-transition-loading="true"]'));

    // +300 ms -> imagen completamente visible (`loading_visible`): aquí arrancan los 1500 ms
    await env.advanceMs(300);
    assert.equal(phases[phases.length - 1], 'loading_visible');

    // A los 1400 ms de visibilidad efectiva, TODAVÍA debe seguir visible
    await env.advanceMs(1400);
    assert.equal(phases[phases.length - 1], 'loading_visible');
    assert.ok(env.container.querySelector('[data-daily-entry-overlay="true"]'));

    // Al cumplir los 1500 ms exactos de visibilidad efectiva con datos listos -> exiting (300 ms)
    await env.advanceMs(100);
    assert.equal(phases[phases.length - 1], 'exiting');

    await env.advanceMs(300);
    assert.equal(phases[phases.length - 1], 'done');
    assert.equal(env.container.querySelector('[data-daily-entry-overlay="true"]'), null);
    assert.equal(env.container.querySelector('[data-harness-view]')?.getAttribute('data-harness-view'), 'dashboard');
  } finally {
    await env.cleanup();
  }
});

test('4. Si Firebase tarda más que los 1500 ms de la imagen, permanece visible hasta que loading sea false', async () => {
  const env = setupFakeDom();
  const storage = createMemoryStorage({
    [DAILY_WELCOME_STORAGE_KEY]: '2026-12-29',
    activeComplexId: 'complex_1',
  });
  const today = new Date(2026, 11, 29, 14, 0, 0);
  const phases: TransitionPhase[] = [];

  try {
    assert.equal(hasPersistedSessionHint(storage), true);

    await act(async () => {
      env.root.render(
        React.createElement(DailyEntryHarness, {
          isAuthenticated: false,
          isLoadingData: true,
          storage,
          getNow: () => today,
          onPhaseChange: (p) => phases.push(p),
        })
      );
    });
    await env.flushRafs();

    // Con indicio de sesión previa del mismo día, NO debe mostrar bienvenida ni pantalla blanca vacía
    assert.equal(env.container.querySelector('[data-transition-center-logo="green"]'), null);
    assert.equal(env.container.querySelector('[data-daily-entry-mode]')?.getAttribute('data-daily-entry-mode'), 'loading_image');

    await act(async () => {
      dispatchImageEvent(env.container, env.dom, 'load');
    });
    await env.flushRafs();
    await env.advanceMs(300); // loading_visible
    await env.advanceMs(2500); // > 1500 ms, pero loading=true todavía
    assert.equal(phases[phases.length - 1], 'loading_visible');

    // Finalmente resuelve auth + datos -> sale con fade de 300 ms
    await act(async () => {
      env.root.render(
        React.createElement(DailyEntryHarness, {
          isAuthenticated: true,
          isLoadingData: false,
          storage,
          getNow: () => today,
          onPhaseChange: (p) => phases.push(p),
        })
      );
    });
    await env.flushRafs();
    assert.equal(phases[phases.length - 1], 'exiting');
    await env.advanceMs(300);
    assert.equal(env.container.querySelector('[data-daily-entry-overlay="true"]'), null);
  } finally {
    await env.cleanup();
  }
});

test('5. Mismo día tras bienvenida: login posterior y cambio de cuenta muestran imagen (>= 1500 ms) sin repetir logo verde', async () => {
  const today = new Date(2026, 11, 29, 15, 0, 0);
  const storage = createMemoryStorage({ [DAILY_WELCOME_STORAGE_KEY]: '2026-12-29' });
  const env = setupFakeDom();
  const phases: TransitionPhase[] = [];

  try {
    // Login screen sin sesión
    await act(async () => {
      env.root.render(
        React.createElement(DailyEntryHarness, {
          isAuthenticated: false,
          isLoadingData: false,
          storage,
          getNow: () => today,
          onPhaseChange: (p) => phases.push(p),
        })
      );
    });
    assert.equal(env.container.querySelector('[data-daily-entry-overlay="true"]'), null);

    // Login exitoso -> loading=true -> imagen directa (>= 1500 ms)
    await act(async () => {
      env.root.render(
        React.createElement(DailyEntryHarness, {
          isAuthenticated: true,
          isLoadingData: true,
          storage,
          getNow: () => today,
          onPhaseChange: (p) => phases.push(p),
        })
      );
    });
    await env.flushRafs();
    await act(async () => {
      dispatchImageEvent(env.container, env.dom, 'load');
    });
    await env.flushRafs();
    assert.equal(env.container.querySelector('[data-transition-center-logo="green"]'), null);
    assert.equal(phases[phases.length - 1], 'white_to_image');

    await env.advanceMs(300);
    assert.equal(phases[phases.length - 1], 'loading_visible');

    // Datos listos antes de los 1500 ms -> todavía respeta el mínimo de 1500 ms
    await act(async () => {
      env.root.render(
        React.createElement(DailyEntryHarness, {
          isAuthenticated: true,
          isLoadingData: false,
          storage,
          getNow: () => today,
          onPhaseChange: (p) => phases.push(p),
        })
      );
    });
    await env.advanceMs(1000);
    assert.equal(phases[phases.length - 1], 'loading_visible');
    await env.advanceMs(500);
    assert.equal(phases[phases.length - 1], 'exiting');
    await env.advanceMs(300);
    assert.equal(env.container.querySelector('[data-daily-entry-overlay="true"]'), null);

    // Cambio de cuenta con app abierta -> vuelve a mostrar imagen sin bienvenida
    await act(async () => {
      env.root.render(
        React.createElement(DailyEntryHarness, {
          isAuthenticated: true,
          isLoadingData: true,
          storage,
          getNow: () => today,
          onPhaseChange: (p) => phases.push(p),
        })
      );
    });
    await env.flushRafs();
    assert.equal(env.container.querySelector('[data-transition-center-logo="green"]'), null);
    assert.ok(env.container.querySelector('[data-daily-entry-overlay="true"]'));
  } finally {
    await env.cleanup();
  }
});

test('6. Si la imagen falla o vence imagePrepTimeout (4000 ms), muestra fallback blanco con Cargando oscuro y nunca bloquea', async () => {
  const env = setupFakeDom();
  const storage = createMemoryStorage({ [DAILY_WELCOME_STORAGE_KEY]: '2026-12-29' });
  const today = new Date(2026, 11, 29, 16, 0, 0);
  const phases: TransitionPhase[] = [];

  try {
    await act(async () => {
      env.root.render(
        React.createElement(DailyEntryHarness, {
          isAuthenticated: true,
          isLoadingData: true,
          storage,
          getNow: () => today,
          onPhaseChange: (p) => phases.push(p),
        })
      );
    });
    await env.flushRafs();

    // Sin evento load ni error -> tras imagePrepTimeout (4000 ms) cae al fallback blanco con Cargando oscuro
    await env.advanceMs(3900);
    assert.equal(phases[phases.length - 1], 'white_before_image');

    await env.advanceMs(100);
    const fallbackText = env.container.querySelector('[data-transition-loading="true"]') as HTMLElement;
    assert.ok(fallbackText, 'Debe mostrar fallback Cargando... oscuro sobre blanco tras timeout');
    assert.equal(fallbackText.style.color, 'rgb(153, 148, 148)');

    // Al estar listos los datos, sale limpiamente sin quedarse colgado
    await act(async () => {
      env.root.render(
        React.createElement(DailyEntryHarness, {
          isAuthenticated: true,
          isLoadingData: false,
          storage,
          getNow: () => today,
          onPhaseChange: (p) => phases.push(p),
        })
      );
    });
    await env.flushRafs();
    assert.equal(phases[phases.length - 1], 'exiting');
    await env.advanceMs(300);
    assert.equal(env.container.querySelector('[data-daily-entry-overlay="true"]'), null);
  } finally {
    await env.cleanup();
  }
});

test('7. Cierre de sesión y nuevo día calendario local respetan las reglas por dispositivo', async () => {
  const storage = createMemoryStorage({ [DAILY_WELCOME_STORAGE_KEY]: '2026-12-29' });
  const day1 = new Date(2026, 11, 29, 23, 59, 59);
  const day2 = new Date(2026, 11, 30, 0, 0, 1);

  assert.equal(getLocalCalendarDateKey(day1), '2026-12-29');
  assert.equal(getLocalCalendarDateKey(day2), '2026-12-30');
  assert.equal(shouldShowDailyWelcome({ storage, now: day1 }), false);
  assert.equal(shouldShowDailyWelcome({ storage, now: day2 }), true);

  const env = setupFakeDom();
  try {
    await act(async () => {
      env.root.render(
        React.createElement(DailyEntryHarness, {
          isAuthenticated: false,
          isLoadingData: false,
          storage,
          getNow: () => day1,
        })
      );
    });
    assert.equal(storage.getItem(DAILY_WELCOME_STORAGE_KEY), '2026-12-29');
    assert.equal(env.container.querySelector('[data-daily-entry-overlay="true"]'), null);
    assert.equal(env.container.querySelector('[data-harness-view]')?.getAttribute('data-harness-view'), 'login');
  } finally {
    await env.cleanup();
  }
});

test('8. React.StrictMode (preview AI Studio): completa bienvenida, espera carga real, respeta 1500 ms y sale sin pantalla blanca', async () => {
  const env = setupFakeDom();
  const storage = createMemoryStorage();
  const today = new Date(2026, 11, 29, 10, 30, 0);
  const phases: TransitionPhase[] = [];

  try {
    await act(async () => {
      env.root.render(
        React.createElement(
          React.StrictMode,
          null,
          React.createElement(DailyEntryHarness, {
            isAuthenticated: true,
            isLoadingData: true,
            storage,
            getNow: () => today,
            onPhaseChange: (p) => phases.push(p),
          })
        )
      );
    });
    await env.flushRafs();

    // Precarga lista durante la bienvenida
    await act(async () => {
      dispatchImageEvent(env.container, env.dom, 'load');
    });

    // Logo verde alcanza opacidad 1 en logo_hold bajo StrictMode
    await env.advanceMs(900);
    const logo = env.container.querySelector<HTMLImageElement>('[data-transition-center-logo="green"]');
    assert.ok(logo);
    assert.equal(logo.style.opacity, '1');

    // Completa bienvenida + white_before_image -> revela imagen -> loading_visible
    await env.advanceMs(1000); // t=1900
    assert.equal(storage.getItem(DAILY_WELCOME_STORAGE_KEY), '2026-12-29');
    assert.equal(phases[phases.length - 1], 'white_to_image');

    await env.advanceMs(300); // t=2200
    assert.equal(phases[phases.length - 1], 'loading_visible');

    // Firebase termina pronto
    await act(async () => {
      env.root.render(
        React.createElement(
          React.StrictMode,
          null,
          React.createElement(DailyEntryHarness, {
            isAuthenticated: true,
            isLoadingData: false,
            storage,
            getNow: () => today,
            onPhaseChange: (p) => phases.push(p),
          })
        )
      );
    });

    // Respeta los 1500 ms completos bajo StrictMode
    await env.advanceMs(1400);
    assert.equal(phases[phases.length - 1], 'loading_visible');

    await env.advanceMs(100);
    assert.equal(phases[phases.length - 1], 'exiting');

    await env.advanceMs(300);
    assert.equal(phases[phases.length - 1], 'done');
    assert.equal(env.container.querySelector('[data-daily-entry-overlay="true"]'), null);
  } finally {
    await env.cleanup();
  }
});

test('9. Separación de responsabilidades, bypass de /onboarding e /invite, y protección de authLoading con Google popup', () => {
  const onboardingFiles = [
    'src/components/onboarding/OnboardingWelcomeExperience.tsx',
    'src/components/onboarding/OnboardingTransitionOverlay.tsx',
    'src/components/onboarding/TransitionLoadingImageOverlay.tsx',
    'src/components/onboarding/LoadingEllipsisText.tsx',
    'src/lib/onboardingTransition.ts',
  ];
  for (const relPath of onboardingFiles) {
    const content = fs.readFileSync(path.join(ROOT_DIR, relPath), 'utf8');
    assert.equal(
      /dailyEntry|DailyEntryOverlay|DAILY_WELCOME_STORAGE_KEY/i.test(content),
      false,
      `${relPath} no debe depender ni referenciar la entrada diaria`
    );
  }

  // resolveDailyEntryOverlayMode respeta bypass, bienvenida y sessionHint
  assert.equal(
    resolveDailyEntryOverlayMode({
      bypass: true,
      welcomePending: true,
      isAuthenticated: true,
      isLoadingData: true,
      isExiting: true,
    }),
    'hidden'
  );
  assert.equal(
    resolveDailyEntryOverlayMode({
      bypass: false,
      welcomePending: false,
      isAuthenticated: false,
      isLoadingData: true,
      isExiting: false,
      hasSessionHint: true,
    }),
    'loading_image'
  );
  assert.equal(
    resolveDailyEntryOverlayMode({
      bypass: false,
      welcomePending: false,
      isAuthenticated: false,
      isLoadingData: true,
      isExiting: false,
      hasSessionHint: false,
    }),
    'auth_bootstrap_white'
  );

  // FirebaseContext mantiene loading=false durante popup y expone isGoogleAuthPending
  const firebaseCtxSrc = fs.readFileSync(
    path.join(ROOT_DIR, 'src', 'components', 'FirebaseContext.tsx'),
    'utf8'
  );
  const fnStart = firebaseCtxSrc.indexOf('const signInWithGoogle = useCallback');
  const callIdx = firebaseCtxSrc.indexOf('await signInWithGoogleWithFallback(source)', fnStart);
  const signedInIdx = firebaseCtxSrc.indexOf("if (outcome.status === 'signed_in')", callIdx);
  assert.ok(fnStart > -1 && callIdx > fnStart && signedInIdx > callIdx);
  const beforePopup = firebaseCtxSrc.slice(fnStart, callIdx);
  assert.equal(beforePopup.includes('setLoading(true)'), false);
  assert.equal(beforePopup.includes('setIsGoogleAuthPending(true)'), true);
  assert.equal(firebaseCtxSrc.slice(signedInIdx, signedInIdx + 240).includes('setLoading(true)'), true);

  // App.tsx omite DailyEntryOverlay incondicionalmente en /onboarding y /invite, y pasa isGoogleAuthPending
  const appSrc = fs.readFileSync(path.join(ROOT_DIR, 'src', 'App.tsx'), 'utf8');
  assert.equal(appSrc.includes('Boolean(isOnboardingRoute) ||'), true);
  assert.equal(appSrc.includes('Boolean(inviteToken) ||'), true);
  assert.equal(appSrc.includes('authLoading={loading || isGoogleAuthPending}'), true);
  assert.equal(appSrc.includes('if (loading && !(isOnboardingRoute && !user))'), true);
});

test('10. Recuperación controlada ante timeout cuando no hay sesión previa ni respuesta de Firebase', async () => {
  const env = setupFakeDom();
  let retries = 0;

  try {
    await act(async () => {
      env.root.render(
        React.createElement(
          React.StrictMode,
          null,
          React.createElement(DailyEntryOverlay, {
            active: true,
            skipWelcomeSequence: true,
            showLoadingImage: false,
            holdBeforeDecision: true,
            isDashboardReady: false,
            mode: 'auth_bootstrap_white',
            bootstrapTimeoutMs: 500,
            onLogoSequenceComplete: () => {},
            onSequenceComplete: () => {},
            onRetryBootstrap: () => {
              retries += 1;
            },
          })
        )
      );
    });
    await env.flushRafs();

    assert.equal(env.container.querySelector('[data-daily-entry-bootstrap-timeout="true"]'), null);
    await env.advanceMs(500);
    const retryBtn = env.container.querySelector<HTMLButtonElement>('[data-daily-entry-retry="true"]');
    assert.ok(retryBtn);

    await act(async () => {
      retryBtn.click();
    });
    assert.equal(retries, 1);
  } finally {
    await env.cleanup();
  }
});
