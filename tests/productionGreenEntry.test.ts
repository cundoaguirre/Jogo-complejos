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
  PROD_ENTRY_BG_COLOR,
  PROD_ENTRY_LOGO_SRC,
  PROD_ENTRY_TIMINGS_MS,
  PROD_RELOAD_TIMINGS_MS,
  resolveEntryBackdropColor,
  STAGING_ENTRY_LOGO_SRC,
  STAGING_ENTRY_TIMINGS_MS,
  STAGING_RELOAD_TIMINGS_MS,
  type TransitionPhase,
} from '../src/lib/onboardingTransition';
import {
  buildFirebaseMessagingSwScript,
  PRODUCTION_FIREBASE_PROJECT_ID,
} from '../src/lib/firebaseEnvironment';
import { DailyEntryOverlay } from '../src/components/entry/DailyEntryOverlay';
import { useDailyEntryController } from '../src/components/entry/useDailyEntryController';
import { OnboardingWelcomeExperience } from '../src/components/onboarding/OnboardingWelcomeExperience';
import { TransitionLoadingImageOverlay } from '../src/components/onboarding/TransitionLoadingImageOverlay';

const ROOT_DIR = path.resolve(process.cwd());

function createMemoryStorage(initial: Record<string, string> = {}): DailyEntryStorageLike {
  const map = new Map<string, string>(Object.entries(initial));
  return {
    getItem: (key) => (map.has(key) ? map.get(key)! : null),
    setItem: (key, value) => {
      map.set(key, String(value));
    },
  };
}

function setupFakeDom() {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
    url: 'https://jogo.app/',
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

  let nowMs = 2_000_000;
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

const ProdGreenHarness: React.FC<HarnessProps> = ({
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
      theme: 'green',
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
    '[data-transition-center-logo="prod-green"]'
  );
  assert.ok(logo, 'El logo central oficial verde de Producción debe estar montado');
  logo.dispatchEvent(new dom.window.Event('load'));
}

function dispatchLoadingImageEvent(container: HTMLElement, dom: JSDOM, eventName: 'load' | 'error') {
  const img = container.querySelector<HTMLImageElement>('[data-transition-loading-image="true"]');
  assert.ok(img, 'La capa de precarga de 1000434785.jpg debe estar montada');
  img.dispatchEvent(new dom.window.Event(eventName));
}

function assertPngDimensions(relPath: string, expectedWidth: number, expectedHeight: number) {
  const fullPath = path.join(ROOT_DIR, relPath);
  assert.equal(fs.existsSync(fullPath), true, `Falta el asset ${relPath}`);
  const buf = fs.readFileSync(fullPath);
  assert.equal(buf.slice(0, 8).toString('hex'), '89504e470d0a1a0a', `${relPath} debe ser PNG válido`);
  assert.equal(buf.readUInt32BE(16), expectedWidth, `${relPath} width`);
  assert.equal(buf.readUInt32BE(20), expectedHeight, `${relPath} height`);
}

test('Producción: constantes, logo oficial 1798672253604, PNGs y paridad exacta de tiempos con Staging', () => {
  assert.equal(PROD_ENTRY_BG_COLOR, '#019F38');
  assert.equal(PROD_ENTRY_LOGO_SRC, '/assets/aistudio/1798672253604_c12a3399.jpg');
  assert.notEqual(PROD_ENTRY_LOGO_SRC, STAGING_ENTRY_LOGO_SRC);

  assert.notEqual(
    PROD_ENTRY_TIMINGS_MS,
    STAGING_ENTRY_TIMINGS_MS,
    'PROD_ENTRY_TIMINGS_MS debe ser un objeto independiente de STAGING_ENTRY_TIMINGS_MS'
  );
  assert.notEqual(
    PROD_RELOAD_TIMINGS_MS,
    STAGING_RELOAD_TIMINGS_MS,
    'PROD_RELOAD_TIMINGS_MS debe ser un objeto independiente de STAGING_RELOAD_TIMINGS_MS'
  );
  assert.deepEqual(PROD_ENTRY_TIMINGS_MS, STAGING_ENTRY_TIMINGS_MS);
  assert.deepEqual(PROD_RELOAD_TIMINGS_MS, STAGING_RELOAD_TIMINGS_MS);
  assert.equal(PROD_ENTRY_TIMINGS_MS.logoHold, 3000);
  assert.equal(PROD_ENTRY_TIMINGS_MS.logoFadeOut, 300);
  assert.equal(PROD_ENTRY_TIMINGS_MS.blackPause, 250);
  assert.equal(PROD_ENTRY_TIMINGS_MS.screenFadeIn, 300);
  assert.equal(PROD_ENTRY_TIMINGS_MS.minLoadingVisible, 5000);
  assert.equal(PROD_ENTRY_TIMINGS_MS.screenFadeOut, 300);

  assert.equal(PROD_RELOAD_TIMINGS_MS.logoHold, 600);
  assert.equal(PROD_RELOAD_TIMINGS_MS.logoFadeOut, 300);
  assert.equal(PROD_RELOAD_TIMINGS_MS.blackPause, 200);
  assert.equal(PROD_RELOAD_TIMINGS_MS.screenFadeIn, 300);
  assert.equal(PROD_RELOAD_TIMINGS_MS.minLoadingVisible, 1500);
  assert.equal(PROD_RELOAD_TIMINGS_MS.screenFadeOut, 300);

  const logoPath = path.join(ROOT_DIR, 'public', PROD_ENTRY_LOGO_SRC.replace(/^\//, ''));
  assert.equal(fs.existsSync(logoPath), true);

  assertPngDimensions('public/jogo-prod-192.png', 192, 192);
  assertPngDimensions('public/jogo-prod-512.png', 512, 512);
  assertPngDimensions('public/jogo-prod-apple-touch-icon.png', 180, 180);
  assertPngDimensions('public/jogo-prod-maskable-512.png', 512, 512);
  assertPngDimensions('public/jogo-prod-splash-512-v1.png', 512, 512);

  const prodManifest = JSON.parse(
    fs.readFileSync(path.join(ROOT_DIR, 'public', 'manifest.json'), 'utf8')
  ) as {
    background_color?: string;
    theme_color?: string;
    icons?: Array<{ src: string; sizes: string; purpose?: string }>;
  };
  assert.equal(prodManifest.background_color, '#019F38');
  assert.equal(prodManifest.theme_color, '#019F38');
  assert.equal(prodManifest.icons?.some((i) => i.src === '/jogo-prod-192.png'), true);
  assert.equal(prodManifest.icons?.some((i) => i.src === '/jogo-prod-splash-512-v1.png'), true);
  assert.equal(prodManifest.icons?.some((i) => i.src === '/jogo-prod-maskable-512.png' && i.purpose === 'maskable'), true);

  const indexHtml = fs.readFileSync(path.join(ROOT_DIR, 'index.html'), 'utf8');
  assert.equal(indexHtml.includes('viewport-fit=cover'), true);
  assert.equal(indexHtml.includes('href="/jogo-prod-192.png"'), true);
  assert.equal(indexHtml.includes('href="/jogo-prod-apple-touch-icon.png"'), true);
  assert.equal(indexHtml.includes('content="#019F38"'), true);
  assert.equal(indexHtml.includes('data-staging-pre-react-splash'), false);
});

test('Producción Recorrido A + B: cortina #019F38 + logo oficial 3000ms -> fade 300ms -> pausa 250ms -> intro; login posterior sin logo -> fade-in unificado sobre #019F38 -> 5000ms mín -> fade-out 300ms', async () => {
  const env = setupFakeDom();
  const storage = createMemoryStorage();
  const phases: TransitionPhase[] = [];

  try {
    await act(async () => {
      env.root.render(
        React.createElement(ProdGreenHarness, {
          isAuthenticated: false,
          isLoadingData: false,
          storage,
          onPhaseChange: (p) => phases.push(p),
        })
      );
    });

    const curtain = env.container.querySelector<HTMLElement>('[data-transition-curtain="green"]');
    assert.ok(curtain);
    assert.equal(curtain.style.backgroundColor, 'rgb(1, 159, 56)');
    assert.equal(curtain.style.opacity, '1');
    assert.equal(curtain.style.transition, '');

    const logo = env.container.querySelector<HTMLImageElement>('[data-transition-center-logo="prod-green"]');
    assert.ok(logo);
    assert.equal(logo.getAttribute('src'), PROD_ENTRY_LOGO_SRC);
    assert.equal(logo.getAttribute('decoding'), 'sync');
    assert.equal(logo.style.opacity, '1');

    await act(async () => {
      dispatchCenterLogoLoad(env.container, env.dom);
    });
    await env.flushMicrotasks();
    await env.advanceMs(16);

    assert.equal(env.preloadedSrcs.includes(INTRO_BACKGROUND_IMAGE_SRC), true);

    await env.advanceMs(2900);
    assert.equal(phases.includes('logo_to_white'), false);
    await env.advanceMs(100);
    assert.equal(phases[phases.length - 1], 'logo_to_white');
    assert.equal(logo.style.opacity, '0');
    assert.match(logo.style.transition, /opacity 300ms ease-in-out/);

    await env.advanceMs(300);
    assert.equal(phases[phases.length - 1], 'white_before_image');
    assert.equal(storage.getItem(DAILY_WELCOME_STORAGE_KEY), null);

    await env.advanceMs(200);
    assert.equal(phases[phases.length - 1], 'white_before_image');
    await env.advanceMs(50);
    assert.equal(phases[phases.length - 1], 'exiting');
    const imageLayer = env.container.querySelector<HTMLElement>('[data-transition-image-layer="true"]');
    assert.equal(imageLayer?.getAttribute('aria-hidden'), 'true');

    await env.advanceMs(300);
    assert.equal(env.container.querySelector('[data-daily-entry-overlay="true"]'), null);

    // Recorrido B: login posterior en misma sesión JS
    await act(async () => {
      dispatchLoadingImageEvent(env.container, env.dom, 'load');
    });
    await env.flushMicrotasks();

    await act(async () => {
      env.root.render(
        React.createElement(ProdGreenHarness, {
          isAuthenticated: true,
          isLoadingData: true,
          storage,
          onPhaseChange: (p) => phases.push(p),
        })
      );
    });

    assert.equal(env.container.querySelector('[data-transition-center-logo="prod-green"]'), null);
    assert.equal(phases[phases.length - 1], 'white_before_image');

    await env.advanceMs(200);
    assert.equal(phases[phases.length - 1], 'white_before_image');
    await env.advanceMs(50);
    assert.equal(phases[phases.length - 1], 'white_to_image');

    const imageLayerForB = env.container.querySelector<HTMLElement>(
      '[data-transition-image-layer="true"]'
    );
    assert.ok(imageLayerForB);
    assert.equal(imageLayerForB.className.includes('-inset-[2px]'), true);
    assert.equal(imageLayerForB.style.backgroundColor, 'rgb(1, 159, 56)');

    const composition = env.container.querySelector<HTMLElement>(
      '[data-transition-loading-composition="true"]'
    );
    assert.ok(composition);
    assert.equal(composition.style.backgroundColor, 'rgb(1, 159, 56)');
    assert.equal(composition.style.opacity, '0');
    assert.equal(
      composition.querySelector('img')?.getAttribute('src'),
      ONBOARDING_LOADING_IMAGE_SRC
    );

    await env.advanceMs(16);
    assert.match(composition.style.transition, /opacity 300ms ease-in-out/);
    assert.equal(composition.style.opacity, '1');

    await env.advanceMs(284);
    assert.equal(phases[phases.length - 1], 'loading_visible');

    await act(async () => {
      env.root.render(
        React.createElement(ProdGreenHarness, {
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

test('Producción Recorrido C: OnboardingWelcomeExperience verde usa logo blanco, cortina #019F38 (300ms -> 250ms -> 300ms -> 5000ms mín -> 300ms salida) sin repetir logo inicial', async () => {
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
          theme: 'green',
          isDashboardReady: true,
          onContinue: () => {
            completed = true;
          },
        })
      );
    });

    const welcomeRoot = env.container.querySelector<HTMLElement>('[data-onboarding-welcome="true"]');
    assert.ok(welcomeRoot);
    assert.equal(welcomeRoot.getAttribute('data-welcome-theme'), 'green');
    assert.equal(welcomeRoot.style.backgroundColor, 'rgb(1, 159, 56)');

    const staticLogo = env.container.querySelector<HTMLImageElement>('[data-welcome-logo="static"] img');
    assert.ok(staticLogo);
    assert.equal(staticLogo.getAttribute('src'), '/assets/jogo-logo-white.png');

    const continueBtn = env.container.querySelector<HTMLButtonElement>('[data-welcome-action="continue"]');
    assert.ok(continueBtn);
    assert.equal(continueBtn.style.backgroundColor, 'rgb(255, 255, 255)');
    assert.equal(continueBtn.style.color, 'rgb(1, 159, 56)');

    await act(async () => {
      dispatchLoadingImageEvent(env.container, env.dom, 'load');
    });
    await env.flushMicrotasks();

    await act(async () => {
      continueBtn.click();
    });

    assert.equal(env.container.querySelector('[data-transition-center-logo="prod-green"]'), null);
    const transitionRoot = env.container.querySelector<HTMLElement>('[data-onboarding-transition="true"]');
    assert.ok(transitionRoot);
    assert.equal(transitionRoot.getAttribute('data-transition-phase'), 'gift_to_white');

    await env.advanceMs(300);
    assert.equal(transitionRoot.getAttribute('data-transition-phase'), 'white_before_image');
    await env.advanceMs(250);
    assert.equal(transitionRoot.getAttribute('data-transition-phase'), 'white_to_image');

    const composition = env.container.querySelector<HTMLElement>(
      '[data-transition-loading-composition="true"]'
    );
    assert.ok(composition);
    assert.equal(composition.style.backgroundColor, 'rgb(1, 159, 56)');
    assert.equal(composition.style.opacity, '0');

    await env.advanceMs(16);
    assert.match(composition.style.transition, /opacity 300ms ease-in-out/);
    assert.equal(composition.style.opacity, '1');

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

test('Producción Recorrido D: apertura fría con sesión existente espera dashboard tras 5000ms mín sobre #019F38', async () => {
  const env = setupFakeDom();
  const storage = createMemoryStorage({ activeComplexId: 'complex_prod_1' });
  const phases: TransitionPhase[] = [];

  try {
    await act(async () => {
      env.root.render(
        React.createElement(ProdGreenHarness, {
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

    await env.advanceMs(5500);
    assert.equal(phases[phases.length - 1], 'loading_visible');

    await act(async () => {
      env.root.render(
        React.createElement(ProdGreenHarness, {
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

test('Producción Recorrido E: recarga del navegador usa tiempos compactos (600/300/200/300/1500/300)', async () => {
  const env = setupFakeDom();
  const storage = createMemoryStorage({ activeComplexId: 'complex_prod_1' });
  const phases: TransitionPhase[] = [];

  try {
    await act(async () => {
      env.root.render(
        React.createElement(ProdGreenHarness, {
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
        React.createElement(ProdGreenHarness, {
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

test('Producción: fallback de error de imagen muestra texto claro legible sobre #019F38', async () => {
  const env = setupFakeDom();
  const storage = createMemoryStorage();

  try {
    await act(async () => {
      env.root.render(
        React.createElement(ProdGreenHarness, {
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

    const curtain = env.container.querySelector<HTMLElement>('[data-transition-curtain="green"]');
    assert.ok(curtain);
    assert.equal(curtain.style.backgroundColor, 'rgb(1, 159, 56)');

    const loadingText = env.container.querySelector<HTMLElement>('[data-transition-loading="true"]');
    assert.ok(loadingText);
    assert.equal(loadingText.style.color, 'rgb(255, 255, 255)');
  } finally {
    await env.cleanup();
  }
});

test('Aislamiento Producción vs Staging: transformProductionHtml y transformStagingHtml permanecen separados', async () => {
  const viteConfigModule = await import('../vite.config.ts');
  const configFn = viteConfigModule.default as (env: { mode: string; command: string }) => any;
  const rawHtml = fs.readFileSync(path.join(ROOT_DIR, 'index.html'), 'utf8');

  // Producción
  const prodViteCfg = configFn({ mode: 'production', command: 'build' });
  const prodPlugin = prodViteCfg.plugins.find(
    (p: any) => p && p.name === 'jogo-firebase-environment-isolation'
  );
  const prodHtml = prodPlugin.transformIndexHtml(rawHtml);
  assert.equal(prodHtml.includes('data-jogo-env="production"'), true);
  assert.equal(prodHtml.includes('data-prod-pre-react-splash="true"'), true);
  assert.equal(prodHtml.includes(PROD_ENTRY_LOGO_SRC), true);
  assert.equal(prodHtml.includes('#019F38'), true);
  assert.equal(prodHtml.includes(STAGING_ENTRY_LOGO_SRC), false);
  assert.equal(prodHtml.includes('data-staging-pre-react-splash'), false);
  assert.equal(prodHtml.includes('Jogo Test'), false);

  // Staging permanece intacto con identidad negra
  const prevEnv: Record<string, string | undefined> = {};
  const synthStagingEnv = {
    VITE_JOGO_ENV: 'staging',
    VITE_FIREBASE_API_KEY: 'AIzaSyFakeKeyForIsolationTest000000000',
    VITE_FIREBASE_AUTH_DOMAIN: 'jogo-complejos-staging.firebaseapp.com',
    VITE_FIREBASE_PROJECT_ID: 'jogo-complejos-staging',
    VITE_FIREBASE_STORAGE_BUCKET: 'jogo-complejos-staging.firebasestorage.app',
    VITE_FIREBASE_MESSAGING_SENDER_ID: '999999999999',
    VITE_FIREBASE_APP_ID: '1:999999999999:web:aaaaaaaaaaaaaaaaaaaaaa',
  };
  for (const [k, v] of Object.entries(synthStagingEnv)) {
    prevEnv[k] = process.env[k];
    process.env[k] = v;
  }
  try {
    const stagingViteCfg = configFn({ mode: 'staging', command: 'serve' });
    const stagingPlugin = stagingViteCfg.plugins.find(
      (p: any) => p && p.name === 'jogo-firebase-environment-isolation'
    );
    const stagingHtml = stagingPlugin.transformIndexHtml(rawHtml);
    assert.equal(stagingHtml.includes('data-jogo-env="staging"'), true);
    assert.equal(stagingHtml.includes('data-staging-pre-react-splash="true"'), true);
    assert.equal(stagingHtml.includes(STAGING_ENTRY_LOGO_SRC), true);
    assert.equal(stagingHtml.includes('#000000'), true);
    assert.equal(stagingHtml.includes('Jogo Test'), true);
    assert.equal(stagingHtml.includes(PROD_ENTRY_LOGO_SRC), false);
    assert.equal(stagingHtml.includes('data-prod-pre-react-splash'), false);
  } finally {
    for (const [k, prev] of Object.entries(prevEnv)) {
      if (prev === undefined) delete process.env[k];
      else process.env[k] = prev;
    }
  }
});

test('Resolución centralizada de fondos (verde Producción, negro Staging, blanco) sin heredar negro en Producción', async () => {
  assert.equal(resolveEntryBackdropColor({ theme: 'green' }), '#019F38');
  assert.equal(resolveEntryBackdropColor({ backgroundColor: '   ', theme: 'green' }), '#019F38');
  assert.equal(resolveEntryBackdropColor({ theme: 'black' }), '#000000');
  assert.equal(resolveEntryBackdropColor({ backgroundColor: '', theme: 'black' }), '#000000');
  assert.equal(resolveEntryBackdropColor({ theme: 'white' }), '#FFFFFF');
  assert.equal(resolveEntryBackdropColor({ backgroundColor: '', theme: 'white' }), '#FFFFFF');
  assert.equal(resolveEntryBackdropColor({ environment: 'production' }), '#019F38');
  assert.equal(resolveEntryBackdropColor({ environment: 'staging' }), '#000000');
  assert.equal(resolveEntryBackdropColor({}), '#FFFFFF');
  assert.equal(
    resolveEntryBackdropColor({ backgroundColor: '#123456', theme: 'black' }),
    '#123456'
  );

  const env = setupFakeDom();
  try {
    for (const [theme, expectedRgb] of [
      ['green', 'rgb(1, 159, 56)'],
      ['black', 'rgb(0, 0, 0)'],
      ['white', 'rgb(255, 255, 255)'],
    ] as const) {
      await act(async () => {
        env.root.render(
          React.createElement(TransitionLoadingImageOverlay, {
            isVisible: true,
            showChrome: true,
            backgroundColor: '',
            theme,
            unifiedFade: theme !== 'white',
            onImageLoad: () => {},
            onImageError: () => {},
          })
        );
      });
      const layer = env.container.querySelector<HTMLElement>('[data-transition-image-layer="true"]');
      assert.ok(layer);
      assert.equal(layer.style.backgroundColor, expectedRgb);
      if (theme !== 'white') {
        const comp = env.container.querySelector<HTMLElement>(
          '[data-transition-loading-composition="true"]'
        );
        assert.ok(comp);
        assert.equal(comp.style.backgroundColor, expectedRgb);
      }
    }
  } finally {
    await env.cleanup();
  }
});

test('Separación entre iconos de app (jogo-prod-*) e iconos de notificaciones FCM (/Logo-jogo-verde.jpg)', () => {
  const swSrc = fs.readFileSync(path.join(ROOT_DIR, 'public', 'firebase-messaging-sw.js'), 'utf8');
  assert.equal(swSrc.includes("icon: '/Logo-jogo-verde.jpg'"), true);
  assert.equal(swSrc.includes("badge: '/Logo-jogo-verde.jpg'"), true);
  assert.equal(swSrc.includes('jogo-prod-192.png'), false);

  const generatedProdSw = buildFirebaseMessagingSwScript({
    apiKey: 'fake-key',
    authDomain: `${PRODUCTION_FIREBASE_PROJECT_ID}.firebaseapp.com`,
    projectId: PRODUCTION_FIREBASE_PROJECT_ID,
    storageBucket: `${PRODUCTION_FIREBASE_PROJECT_ID}.firebasestorage.app`,
    messagingSenderId: '942487451950',
    appId: '1:942487451950:web:test',
  });
  assert.equal(generatedProdSw.includes('"/Logo-jogo-verde.jpg"'), true);
  assert.equal(generatedProdSw.includes('jogo-prod-192.png'), false);
  assert.equal(fs.existsSync(path.join(ROOT_DIR, 'public', 'Logo-jogo-verde.jpg')), true);

  // Confirmar que Staging FCM conserva su propio override explícito
  const generatedStagingSw = buildFirebaseMessagingSwScript(
    {
      apiKey: 'fake-key',
      authDomain: 'jogo-complejos-staging.firebaseapp.com',
      projectId: 'jogo-complejos-staging',
      storageBucket: 'jogo-complejos-staging.firebasestorage.app',
      messagingSenderId: '143294753141',
      appId: '1:143294753141:web:test',
    },
    {
      defaultTitle: 'Jogo Test',
      iconPath: '/jogo-staging-192.png',
      badgePath: '/jogo-staging-192.png',
    }
  );
  assert.equal(generatedStagingSw.includes('"/jogo-staging-192.png"'), true);
  assert.equal(generatedStagingSw.includes('Logo-jogo-verde'), false);
  assert.equal(generatedStagingSw.includes('jogo-prod-'), false);
});
