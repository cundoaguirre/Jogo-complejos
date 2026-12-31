import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { JSDOM } from 'jsdom';

import { DAILY_WELCOME_STORAGE_KEY, type DailyEntryStorageLike } from '../src/lib/dailyEntry';
import {
  INTRO_BACKGROUND_IMAGE_SRC,
  ONBOARDING_LOADING_IMAGE_SRC,
  STAGING_ENTRY_LOGO_SRC,
  STAGING_ENTRY_TIMINGS_MS,
  STAGING_RELOAD_TIMINGS_MS,
  type TransitionPhase,
} from '../src/lib/onboardingTransition';
import { DailyEntryOverlay } from '../src/components/entry/DailyEntryOverlay';
import { useDailyEntryController } from '../src/components/entry/useDailyEntryController';
import { OnboardingWelcomeExperience } from '../src/components/onboarding/OnboardingWelcomeExperience';

const ROOT_DIR = path.resolve(process.cwd());

function createMemoryStorage(initial: Record<string, string> = {}): DailyEntryStorageLike & {
  dump: () => Record<string, string>;
} {
  const map = new Map<string, string>(Object.entries(initial));
  return {
    getItem: (key) => (map.has(key) ? map.get(key)! : null),
    setItem: (key, value) => {
      map.set(key, String(value));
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
    Image: (globalThis as any).Image,
    requestAnimationFrame: globalThis.requestAnimationFrame,
    cancelAnimationFrame: globalThis.cancelAnimationFrame,
    setTimeout: globalThis.setTimeout,
    clearTimeout: globalThis.clearTimeout,
    IS_REACT_ACT_ENVIRONMENT: (globalThis as any).IS_REACT_ACT_ENVIRONMENT,
  };

  let nowMs = 1_000_000;
  let nextTimerId = 1;
  const timers = new Map<number, { fn: () => void; at: number }>();

  const fakeSetTimeout = ((fn: TimerHandler, ms = 0) => {
    const id = nextTimerId++;
    timers.set(id, {
      fn: () => {
        if (typeof fn === 'function') fn();
      },
      at: nowMs + Math.max(0, Number(ms) || 0),
    });
    return id as unknown as ReturnType<typeof setTimeout>;
  }) as typeof setTimeout;

  const fakeClearTimeout = ((id: ReturnType<typeof setTimeout>) => {
    timers.delete(Number(id));
  }) as typeof clearTimeout;

  const rafFn = (cb: FrameRequestCallback) => Number(fakeSetTimeout(() => cb(nowMs), 16));
  const cafFn = (id: number) => fakeClearTimeout(id as unknown as ReturnType<typeof setTimeout>);

  const preloadedSrcs: string[] = [];
  class FakePreloadImage {
    private _src = '';
    onload: (() => void) | null = null;
    onerror: (() => void) | null = null;
    decoding = 'async';
    get src() {
      return this._src;
    }
    set src(value: string) {
      this._src = value;
      preloadedSrcs.push(value);
      fakeSetTimeout(() => {
        this.onload?.();
      }, 0);
    }
    decode() {
      return Promise.resolve();
    }
  }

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
  (globalThis as any).Image = FakePreloadImage;
  (dom.window as any).Image = FakePreloadImage;
  (globalThis as any).setTimeout = fakeSetTimeout;
  (globalThis as any).clearTimeout = fakeClearTimeout;
  (globalThis as any).requestAnimationFrame = rafFn;
  (globalThis as any).cancelAnimationFrame = cafFn;
  (dom.window as any).setTimeout = fakeSetTimeout;
  (dom.window as any).clearTimeout = fakeClearTimeout;
  (dom.window as any).requestAnimationFrame = rafFn;
  (dom.window as any).cancelAnimationFrame = cafFn;
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

  const container = dom.window.document.getElementById('root')!;
  const root: Root = createRoot(container);

  const flushMicrotasks = async () => {
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
  };

  const flushDue = async () => {
    let guard = 0;
    while (guard < 80) {
      guard += 1;
      const due = Array.from(timers.entries())
        .filter(([, t]) => t.at <= nowMs)
        .sort((a, b) => a[1].at - b[1].at || a[0] - b[0]);
      if (due.length === 0) break;
      const [id, entry] = due[0];
      timers.delete(id);
      await act(async () => {
        entry.fn();
      });
      await flushMicrotasks();
    }
  };

  const advanceMs = async (ms: number) => {
    const target = nowMs + ms;
    while (true) {
      const next = Array.from(timers.entries())
        .filter(([, t]) => t.at <= target)
        .sort((a, b) => a[1].at - b[1].at || a[0] - b[0])[0];
      if (!next) break;
      const [id, entry] = next;
      nowMs = entry.at;
      timers.delete(id);
      await act(async () => {
        entry.fn();
      });
      await flushMicrotasks();
    }
    nowMs = target;
    await flushDue();
  };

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
    (globalThis as any).Image = prev.Image;
    (globalThis as any).requestAnimationFrame = prev.requestAnimationFrame;
    (globalThis as any).cancelAnimationFrame = prev.cancelAnimationFrame;
    (globalThis as any).setTimeout = prev.setTimeout;
    (globalThis as any).clearTimeout = prev.clearTimeout;
    (globalThis as any).IS_REACT_ACT_ENVIRONMENT = prev.IS_REACT_ACT_ENVIRONMENT;
  };

  return { dom, container, root, advanceMs, flushMicrotasks, preloadedSrcs, cleanup };
}

interface HarnessProps {
  isAuthenticated: boolean;
  isLoadingData: boolean;
  bypass?: boolean;
  isReload?: boolean;
  storage: DailyEntryStorageLike;
  onPhaseChange?: (phase: TransitionPhase) => void;
}

const StagingBlackHarness: React.FC<HarnessProps> = ({
  isAuthenticated,
  isLoadingData,
  bypass = false,
  isReload = false,
  storage,
  onPhaseChange,
}) => {
  const dailyEntry = useDailyEntryController({
    isAuthenticated,
    isLoadingData,
    bypass,
    coldStartEveryOpen: true,
    isReload,
    storage,
  });

  return React.createElement(
    'div',
    { 'data-harness-view': isAuthenticated ? 'dashboard' : 'intro' },
    React.createElement(DailyEntryOverlay, {
      active: dailyEntry.active,
      bypass: dailyEntry.bypass,
      skipWelcomeSequence: dailyEntry.skipWelcomeSequence,
      showLoadingImage: dailyEntry.showLoadingImage,
      holdBeforeDecision: dailyEntry.holdBeforeDecision,
      isDashboardReady: dailyEntry.isDashboardReady,
      mode: dailyEntry.mode,
      isReloadFlow: dailyEntry.isReloadFlow,
      theme: 'black',
      onLogoSequenceComplete: dailyEntry.onLogoSequenceComplete,
      onSequenceComplete: dailyEntry.onSequenceComplete,
      onPhaseChange: (phase: TransitionPhase) => {
        dailyEntry.onTransitionPhaseChange(phase);
        onPhaseChange?.(phase);
      },
    })
  );
};

function dispatchCenterLogoLoad(container: HTMLElement, dom: JSDOM) {
  const logo = container.querySelector<HTMLImageElement>(
    '[data-transition-center-logo="staging-black"]'
  );
  assert.ok(logo, 'El logo central de Staging debe estar montado');
  logo.dispatchEvent(new dom.window.Event('load'));
}

function dispatchLoadingImageEvent(container: HTMLElement, dom: JSDOM, eventName: 'load' | 'error') {
  const img = container.querySelector<HTMLImageElement>('[data-transition-loading-image="true"]');
  assert.ok(img, 'La capa de precarga de 1000434785.jpg debe estar montada');
  img.dispatchEvent(new dom.window.Event(eventName));
}

test('Staging splash assets, shared timings & Production isolation remain intact', () => {
  assert.equal(STAGING_ENTRY_TIMINGS_MS.logoHold, 3000);
  assert.equal(STAGING_ENTRY_TIMINGS_MS.logoFadeOut, 300);
  assert.equal(STAGING_ENTRY_TIMINGS_MS.blackPause, 250);
  assert.equal(STAGING_ENTRY_TIMINGS_MS.screenFadeIn, 300);
  assert.equal(STAGING_ENTRY_TIMINGS_MS.screenFadeOut, 300);
  assert.equal(STAGING_ENTRY_TIMINGS_MS.minLoadingVisible, 5000);

  assert.equal(STAGING_RELOAD_TIMINGS_MS.logoHold, 600);
  assert.equal(STAGING_RELOAD_TIMINGS_MS.blackPause, 200);
  assert.equal(STAGING_RELOAD_TIMINGS_MS.minLoadingVisible, 1500);

  const logoPath = path.join(ROOT_DIR, 'public', STAGING_ENTRY_LOGO_SRC.replace(/^\//, ''));
  assert.equal(fs.existsSync(logoPath), true);
  assert.equal(STAGING_ENTRY_LOGO_SRC, '/assets/aistudio/1798604196591_5fde1a77.jpg');

  const introPath = path.join(ROOT_DIR, 'public', INTRO_BACKGROUND_IMAGE_SRC.replace(/^\//, ''));
  assert.equal(fs.existsSync(introPath), true);

  const splashPath = path.join(ROOT_DIR, 'staging-assets', 'jogo-staging-splash-512-v1.png');
  assert.equal(fs.existsSync(splashPath), true);
  const png = fs.readFileSync(splashPath);
  assert.equal(png.slice(0, 8).toString('hex'), '89504e470d0a1a0a');
  assert.equal(png.readUInt32BE(16), 512);
  assert.equal(png.readUInt32BE(20), 512);

  // Confirmar Producción con identidad verde institucional aislada de Staging
  const prodManifest = JSON.parse(
    fs.readFileSync(path.join(ROOT_DIR, 'public', 'manifest.json'), 'utf8')
  ) as { background_color?: string; theme_color?: string };
  assert.equal(prodManifest.background_color, '#019F38');
  assert.equal(prodManifest.theme_color, '#019F38');
  const prodHtml = fs.readFileSync(path.join(ROOT_DIR, 'index.html'), 'utf8');
  assert.equal(prodHtml.includes('/jogo-prod-192.png'), true);
  assert.equal(prodHtml.includes('data-staging-pre-react-splash'), false);
});

test('Recorrido A + B: apertura sin sesión (3000ms logo tras decode -> 300ms fade -> 250ms negro -> precarga intro -> 300ms reveal); login posterior (sin logo -> 250ms negro -> 300ms fade unificado -> 5000ms mín -> 300ms fade-out)', async () => {
  const env = setupFakeDom();
  const storage = createMemoryStorage();
  const phases: TransitionPhase[] = [];

  try {
    await act(async () => {
      env.root.render(
        React.createElement(StagingBlackHarness, {
          isAuthenticated: false,
          isLoadingData: false,
          storage,
          onPhaseChange: (p) => phases.push(p),
        })
      );
    });

    // Frame 0: cortina negra opaca + logo persistente SIN fade-in
    const curtain = env.container.querySelector<HTMLElement>('[data-transition-curtain="black"]');
    assert.ok(curtain);
    assert.equal(curtain.style.backgroundColor, 'rgb(0, 0, 0)');
    assert.equal(curtain.style.opacity, '1');
    assert.equal(curtain.style.transition, '');

    const logo = env.container.querySelector<HTMLImageElement>('[data-transition-center-logo="staging-black"]');
    assert.ok(logo);
    assert.equal(logo.getAttribute('src'), STAGING_ENTRY_LOGO_SRC);
    assert.equal(logo.getAttribute('decoding'), 'sync');
    assert.equal(logo.style.opacity, '1');

    // Simular carga + decode del logo y primer rAF
    await act(async () => {
      dispatchCenterLogoLoad(env.container, env.dom);
    });
    await env.flushMicrotasks();
    await env.advanceMs(16);

    // Debe haberse iniciado precarga de la imagen del intro
    assert.equal(env.preloadedSrcs.includes(INTRO_BACKGROUND_IMAGE_SRC), true);

    // A los 2900 ms aún debe permanecer en el logo (3000 ms completos tras decode + rAF)
    await env.advanceMs(2900);
    assert.equal(phases.includes('logo_to_white'), false);
    await env.advanceMs(100);
    assert.equal(phases[phases.length - 1], 'logo_to_white');
    assert.equal(logo.style.opacity, '0');
    assert.match(logo.style.transition, /opacity 300ms ease-in-out/);

    // Fade-out del logo (300 ms) -> pausa negra (250 ms)
    await env.advanceMs(300);
    assert.equal(phases[phases.length - 1], 'white_before_image');
    assert.equal(storage.getItem(DAILY_WELCOME_STORAGE_KEY), null);

    await env.advanceMs(200);
    assert.equal(phases[phases.length - 1], 'white_before_image');
    await env.advanceMs(50);
    assert.equal(phases[phases.length - 1], 'exiting');
    const imageLayer = env.container.querySelector<HTMLElement>('[data-transition-image-layer="true"]');
    assert.equal(imageLayer?.getAttribute('aria-hidden'), 'true');

    // Salida de 300 ms hacia IntroPresentationView
    await env.advanceMs(300);
    assert.equal(env.container.querySelector('[data-daily-entry-overlay="true"]'), null);

    // Recorrido B: login posterior en la misma sesión JS -> NO repite logo, 250ms negro -> 300ms fade-in unificado -> 5000ms mín -> 300ms fade-out
    await act(async () => {
      dispatchLoadingImageEvent(env.container, env.dom, 'load');
    });
    await env.flushMicrotasks();

    await act(async () => {
      env.root.render(
        React.createElement(StagingBlackHarness, {
          isAuthenticated: true,
          isLoadingData: true,
          storage,
          onPhaseChange: (p) => phases.push(p),
        })
      );
    });

    assert.equal(
      env.container.querySelector('[data-transition-center-logo="staging-black"]'),
      null,
      'Recorrido B no debe repetir el logo inicial'
    );
    assert.equal(phases[phases.length - 1], 'white_before_image');

    // Pausa negra obligatoria de 250 ms
    await env.advanceMs(200);
    assert.equal(phases[phases.length - 1], 'white_before_image');
    await env.advanceMs(50);
    assert.equal(phases[phases.length - 1], 'white_to_image');

    const imageLayerForB = env.container.querySelector<HTMLElement>(
      '[data-transition-image-layer="true"]'
    );
    assert.ok(imageLayerForB);
    assert.equal(imageLayerForB.className.includes('-inset-[2px]'), true);
    assert.equal(imageLayerForB.style.backgroundColor, 'rgb(0, 0, 0)');

    const composition = env.container.querySelector<HTMLElement>(
      '[data-transition-loading-composition="true"]'
    );
    assert.ok(composition, 'Debe usar capa unificada de fade para la pantalla de carga');
    assert.equal(composition.style.backgroundColor, 'rgb(0, 0, 0)');
    assert.equal(composition.style.opacity, '0');
    assert.equal(
      composition.querySelector('img')?.getAttribute('src'),
      ONBOARDING_LOADING_IMAGE_SRC
    );

    // Primer rAF inicia la transición CSS unificada (300 ms)
    await env.advanceMs(16);
    assert.match(composition.style.transition, /opacity 300ms ease-in-out/);
    assert.equal(composition.style.opacity, '1');

    // Completa fade-in (284 ms restantes) -> recién aquí arranca el mínimo de 5000 ms
    await env.advanceMs(284);
    assert.equal(phases[phases.length - 1], 'loading_visible');

    await act(async () => {
      env.root.render(
        React.createElement(StagingBlackHarness, {
          isAuthenticated: true,
          isLoadingData: false,
          storage,
          onPhaseChange: (p) => phases.push(p),
        })
      );
    });

    await env.advanceMs(4900);
    assert.equal(phases[phases.length - 1], 'loading_visible');
    await env.advanceMs(100);
    assert.equal(phases[phases.length - 1], 'exiting');
    await env.advanceMs(300);
    assert.equal(env.container.querySelector('[data-daily-entry-overlay="true"]'), null);
  } finally {
    await env.cleanup();
  }
});

test('Recorrido C: OnboardingWelcomeExperience en Staging usa cortina negra (300ms fade-in -> 250ms negro -> 300ms reveal unificado -> 5000ms mín -> 300ms salida) sin repetir logo inicial', async () => {
  const env = setupFakeDom();
  let completed = false;

  try {
    await act(async () => {
      env.root.render(
        React.createElement(OnboardingWelcomeExperience, {
          ownerName: 'Juan Pérez',
          trialEndsAtMs: Date.UTC(2026, 10, 19, 15, 0, 0),
          timeZone: 'America/Argentina/Buenos_Aires',
          initialSlide: 1,
          theme: 'black',
          isDashboardReady: true,
          onContinue: () => {
            completed = true;
          },
        })
      );
    });

    // Botón de continuar dispara transición de Staging (sin repetir logo frío)
    const continueBtn = env.container.querySelector<HTMLButtonElement>('[data-welcome-action="continue"]');
    assert.ok(continueBtn);

    await act(async () => {
      dispatchLoadingImageEvent(env.container, env.dom, 'load');
    });
    await env.flushMicrotasks();

    await act(async () => {
      continueBtn.click();
    });

    assert.equal(
      env.container.querySelector('[data-transition-center-logo="staging-black"]'),
      null,
      'Recorrido C no debe repetir el logo de apertura fría'
    );
    const transitionRoot = env.container.querySelector<HTMLElement>('[data-onboarding-transition="true"]');
    assert.ok(transitionRoot);
    assert.equal(transitionRoot.getAttribute('data-transition-phase'), 'gift_to_white');

    // Cortina fade-in (300 ms) -> pausa negra (250 ms)
    await env.advanceMs(300);
    assert.equal(transitionRoot.getAttribute('data-transition-phase'), 'white_before_image');
    await env.advanceMs(250);
    assert.equal(transitionRoot.getAttribute('data-transition-phase'), 'white_to_image');

    const composition = env.container.querySelector<HTMLElement>(
      '[data-transition-loading-composition="true"]'
    );
    assert.ok(composition);
    assert.equal(composition.style.opacity, '0');

    // Primer rAF inicia el fade-in unificado de 300 ms
    await env.advanceMs(16);
    assert.match(composition.style.transition, /opacity 300ms ease-in-out/);
    assert.equal(composition.style.opacity, '1');

    // Fade-in completo (284 ms restantes) -> 5000 ms mín -> 300 ms salida
    await env.advanceMs(284);
    assert.equal(transitionRoot.getAttribute('data-transition-phase'), 'loading_visible');
    await env.advanceMs(4900);
    assert.equal(transitionRoot.getAttribute('data-transition-phase'), 'loading_visible');
    assert.equal(completed, false);
    await env.advanceMs(100);
    assert.equal(transitionRoot.getAttribute('data-transition-phase'), 'exiting');
    await env.advanceMs(300);
    assert.equal(completed, true);
  } finally {
    await env.cleanup();
  }
});

test('Recorrido D: apertura fría con sesión existente (3000ms logo -> 300ms fade -> 250ms negro -> 300ms fade-in -> espera dashboard y 5000ms mín -> 300ms salida)', async () => {
  const env = setupFakeDom();
  const storage = createMemoryStorage({ activeComplexId: 'complex_staging_1' });
  const phases: TransitionPhase[] = [];

  try {
    await act(async () => {
      env.root.render(
        React.createElement(StagingBlackHarness, {
          isAuthenticated: true,
          isLoadingData: true,
          storage,
          onPhaseChange: (p) => phases.push(p),
        })
      );
    });

    await act(async () => {
      dispatchCenterLogoLoad(env.container, env.dom);
      dispatchLoadingImageEvent(env.container, env.dom, 'load');
    });
    await env.flushMicrotasks();
    await env.advanceMs(16);

    await env.advanceMs(3000);
    assert.equal(phases[phases.length - 1], 'logo_to_white');
    await env.advanceMs(300);
    assert.equal(phases[phases.length - 1], 'white_before_image');
    await env.advanceMs(250);
    assert.equal(phases[phases.length - 1], 'white_to_image');
    await env.advanceMs(300);
    assert.equal(phases[phases.length - 1], 'loading_visible');

    // Aunque pasen 5000 ms, si los datos siguen cargando NO sale
    await env.advanceMs(5500);
    assert.equal(phases[phases.length - 1], 'loading_visible');

    // Cuando el dashboard termina de cargar, sale inmediatamente
    await act(async () => {
      env.root.render(
        React.createElement(StagingBlackHarness, {
          isAuthenticated: true,
          isLoadingData: false,
          storage,
          onPhaseChange: (p) => phases.push(p),
        })
      );
    });
    await env.advanceMs(16);
    assert.equal(phases[phases.length - 1], 'exiting');
    await env.advanceMs(300);
    assert.equal(env.container.querySelector('[data-daily-entry-overlay="true"]'), null);
  } finally {
    await env.cleanup();
  }
});

test('Recorrido E: recarga del navegador en Staging conserva tiempos compactos (600ms logo -> 300ms fade -> 200ms negro -> 300ms reveal -> 1500ms mín -> 300ms salida)', async () => {
  const env = setupFakeDom();
  const storage = createMemoryStorage({ activeComplexId: 'complex_staging_1' });
  const phases: TransitionPhase[] = [];

  try {
    await act(async () => {
      env.root.render(
        React.createElement(StagingBlackHarness, {
          isAuthenticated: true,
          isLoadingData: true,
          isReload: true,
          storage,
          onPhaseChange: (p) => phases.push(p),
        })
      );
    });

    await act(async () => {
      dispatchCenterLogoLoad(env.container, env.dom);
      dispatchLoadingImageEvent(env.container, env.dom, 'load');
    });
    await env.flushMicrotasks();
    await env.advanceMs(16);

    await env.advanceMs(600);
    assert.equal(phases[phases.length - 1], 'logo_to_white');
    await env.advanceMs(300);
    assert.equal(phases[phases.length - 1], 'white_before_image');
    await env.advanceMs(200);
    assert.equal(phases[phases.length - 1], 'white_to_image');
    await env.advanceMs(300);
    assert.equal(phases[phases.length - 1], 'loading_visible');

    await act(async () => {
      env.root.render(
        React.createElement(StagingBlackHarness, {
          isAuthenticated: true,
          isLoadingData: false,
          isReload: true,
          storage,
          onPhaseChange: (p) => phases.push(p),
        })
      );
    });

    await env.advanceMs(1400);
    assert.equal(phases[phases.length - 1], 'loading_visible');
    await env.advanceMs(100);
    assert.equal(phases[phases.length - 1], 'exiting');
    await env.advanceMs(300);
    assert.equal(env.container.querySelector('[data-daily-entry-overlay="true"]'), null);
  } finally {
    await env.cleanup();
  }
});

test('Fallback de error de imagen en tema negro usa texto claro legible sobre #000000', async () => {
  const env = setupFakeDom();
  const storage = createMemoryStorage();

  try {
    await act(async () => {
      env.root.render(
        React.createElement(StagingBlackHarness, {
          isAuthenticated: true,
          isLoadingData: true,
          storage,
        })
      );
    });

    await act(async () => {
      dispatchCenterLogoLoad(env.container, env.dom);
      dispatchLoadingImageEvent(env.container, env.dom, 'error');
    });
    await env.flushMicrotasks();
    await env.advanceMs(3600);

    const loadingText = env.container.querySelector<HTMLElement>('[data-transition-loading="true"]');
    assert.ok(loadingText);
    assert.equal(loadingText.style.color, 'rgb(255, 255, 255)');
  } finally {
    await env.cleanup();
  }
});

test('Pantalla inicial de acceso (LandingAuthView) conserva fondo blanco mientras el resto de Staging permanece en tema negro', () => {
  const appSrc = fs.readFileSync(path.join(ROOT_DIR, 'src', 'App.tsx'), 'utf8');
  assert.equal(
    appSrc.includes("const entryTheme = APP_BRANDING.isStaging ? 'black' : 'green';"),
    true,
    'App.tsx debe definir entryTheme en negro para Staging y verde para Producción'
  );
  const landingIdx = appSrc.indexOf('<LandingAuthView');
  assert.ok(landingIdx > 0, 'App.tsx debe renderizar LandingAuthView');
  const landingBlock = appSrc.slice(landingIdx, landingIdx + 600);
  assert.match(landingBlock, /theme="white"/);
  assert.equal(landingBlock.includes('theme={entryTheme}'), false);

  // El resto de los recorridos de entrada usan entryTheme (negro en Staging, verde en Producción)
  for (const tag of [
    '<DailyEntryOverlay',
    '<OnboardingWelcomeExperience',
    '<OnboardingComplexView',
    '<InviteView',
    '<AccessDeniedView',
  ]) {
    const idx = appSrc.indexOf(tag);
    assert.ok(idx > 0, `App.tsx debe renderizar ${tag}`);
    const block = appSrc.slice(idx, idx + 800);
    assert.equal(
      block.includes('theme={entryTheme}'),
      true,
      `${tag} debe usar theme={entryTheme}`
    );
  }
});
