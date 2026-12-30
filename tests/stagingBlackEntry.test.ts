import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { JSDOM } from 'jsdom';

import { DAILY_WELCOME_STORAGE_KEY, type DailyEntryStorageLike } from '../src/lib/dailyEntry';
import {
  ONBOARDING_LOADING_IMAGE_SRC,
  STAGING_ENTRY_LOGO_SRC,
  type TransitionPhase,
} from '../src/lib/onboardingTransition';
import { DailyEntryOverlay } from '../src/components/entry/DailyEntryOverlay';
import { useDailyEntryController } from '../src/components/entry/useDailyEntryController';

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

  const rafFn = (cb: FrameRequestCallback) =>
    Number(fakeSetTimeout(() => cb(nowMs), 16));
  const cafFn = (id: number) => fakeClearTimeout(id as unknown as ReturnType<typeof setTimeout>);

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

  const flushDue = async () => {
    let guard = 0;
    while (guard < 50) {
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
    (globalThis as any).requestAnimationFrame = prev.requestAnimationFrame;
    (globalThis as any).cancelAnimationFrame = prev.cancelAnimationFrame;
    (globalThis as any).setTimeout = prev.setTimeout;
    (globalThis as any).clearTimeout = prev.clearTimeout;
    (globalThis as any).IS_REACT_ACT_ENVIRONMENT = prev.IS_REACT_ACT_ENVIRONMENT;
  };

  return { dom, container, root, advanceMs, cleanup };
}

interface HarnessProps {
  isAuthenticated: boolean;
  isLoadingData: boolean;
  bypass?: boolean;
  storage: DailyEntryStorageLike;
  onPhaseChange?: (phase: TransitionPhase) => void;
}

const StagingBlackHarness: React.FC<HarnessProps> = ({
  isAuthenticated,
  isLoadingData,
  bypass = false,
  storage,
  onPhaseChange,
}) => {
  const dailyEntry = useDailyEntryController({
    isAuthenticated,
    isLoadingData,
    bypass,
    coldStartEveryOpen: true,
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

function dispatchImageEvent(container: HTMLElement, dom: JSDOM, eventName: 'load' | 'error') {
  const img = container.querySelector<HTMLImageElement>('[data-transition-loading-image="true"]');
  assert.ok(img, 'La capa de precarga de 1000434785.jpg debe estar montada');
  img.dispatchEvent(new dom.window.Event(eventName));
}

test('Staging splash assets & Production manifest remain properly isolated', () => {
  const logoPath = path.join(ROOT_DIR, 'public', STAGING_ENTRY_LOGO_SRC.replace(/^\//, ''));
  assert.equal(fs.existsSync(logoPath), true);
  assert.equal(STAGING_ENTRY_LOGO_SRC, '/assets/aistudio/1798604196591_5fde1a77.jpg');

  const splashPath = path.join(ROOT_DIR, 'staging-assets', 'jogo-staging-splash-512-v1.png');
  assert.equal(fs.existsSync(splashPath), true);
  const png = fs.readFileSync(splashPath);
  assert.equal(png.slice(0, 8).toString('hex'), '89504e470d0a1a0a');
  assert.equal(png.readUInt32BE(16), 512);
  assert.equal(png.readUInt32BE(20), 512);

  // Confirmar Producción intacta
  const prodManifest = JSON.parse(
    fs.readFileSync(path.join(ROOT_DIR, 'public', 'manifest.json'), 'utf8')
  ) as { background_color?: string; theme_color?: string };
  assert.equal(prodManifest.background_color, '#129D44');
  assert.equal(prodManifest.theme_color, '#129D44');
  const prodHtml = fs.readFileSync(path.join(ROOT_DIR, 'index.html'), 'utf8');
  assert.equal(prodHtml.includes('/Logo-jogo-verde.jpg'), true);
  assert.equal(prodHtml.includes('data-staging-pre-react-splash'), false);
});

test('Recorrido A + B: primera entrada sin sesión muestra logo negro persistente -> intro (sin imagen de carga); login posterior va directo a imagen de carga sobre negro sin repetir logo', async () => {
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

    // Frame 0: cortina negra opaca + logo 1798604196591_5fde1a77.jpg ya visible SIN fade-in
    const curtain = env.container.querySelector<HTMLElement>('[data-transition-curtain="black"]');
    assert.ok(curtain, 'Debe renderizar cortina negra en Staging');
    assert.equal(curtain.style.backgroundColor, 'rgb(0, 0, 0)');
    assert.equal(curtain.style.opacity, '1');
    assert.equal(curtain.style.transition, '');

    const logo = env.container.querySelector<HTMLImageElement>('[data-transition-center-logo="staging-black"]');
    assert.ok(logo, 'Debe renderizar el logo obligatorio de Staging');
    assert.equal(logo.getAttribute('src'), STAGING_ENTRY_LOGO_SRC);
    assert.equal(logo.getAttribute('decoding'), 'sync');
    assert.equal(logo.style.opacity, '1');
    assert.equal(logo.style.transition, '');

    const imageLayer = env.container.querySelector<HTMLElement>('[data-transition-image-layer="true"]');
    assert.ok(imageLayer);
    assert.equal(imageLayer.style.backgroundColor, 'rgb(0, 0, 0)');
    assert.equal(imageLayer.getAttribute('aria-hidden'), 'true');

    // Permanencia breve del logo (600 ms) -> fade out (300 ms)
    await env.advanceMs(600);
    assert.equal(phases[phases.length - 1], 'logo_to_white');
    assert.equal(logo.style.opacity, '0');
    assert.match(logo.style.transition, /opacity 300ms ease-in-out/);

    // Fin de fade out (+300 ms) -> pausa negra (200 ms); no escribe clave diaria en Staging
    await env.advanceMs(300);
    assert.equal(phases[phases.length - 1], 'white_before_image');
    assert.equal(storage.getItem(DAILY_WELCOME_STORAGE_KEY), null);

    // Fin de pausa negra (+200 ms) -> exiting (sin mostrar imagen de carga)
    await env.advanceMs(200);
    assert.equal(phases[phases.length - 1], 'exiting');
    assert.equal(imageLayer.getAttribute('aria-hidden'), 'true');

    // Fin de exit (+300 ms) -> intro visible
    await env.advanceMs(300);
    assert.equal(env.container.querySelector('[data-daily-entry-overlay="true"]'), null);

    // Recorrido B: el usuario ahora inicia sesión en la misma apertura -> NO repite el logo, muestra imagen de carga
    await act(async () => {
      dispatchImageEvent(env.container, env.dom, 'load');
    });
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
    await env.advanceMs(32);

    assert.equal(
      env.container.querySelector('[data-transition-center-logo="staging-black"]'),
      null,
      'El login posterior no debe repetir la presentación inicial del logo'
    );
    const activeImageLayer = env.container.querySelector<HTMLElement>('[data-transition-image-layer="true"]');
    assert.equal(activeImageLayer?.getAttribute('aria-hidden'), 'false');
    assert.equal(
      activeImageLayer?.querySelector('img')?.getAttribute('src'),
      ONBOARDING_LOADING_IMAGE_SRC
    );

    // Completa reveal (300 ms) + mínimo 1500 ms + exit (300 ms)
    await env.advanceMs(300);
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

test('Recorrido C: apertura en frío con sesión existente muestra logo negro -> transición -> imagen de carga incluso el mismo día', async () => {
  const env = setupFakeDom();
  const today = new Date();
  const todayKey = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}-${String(
    today.getDate()
  ).padStart(2, '0')}`;
  const storage = createMemoryStorage({
    [DAILY_WELCOME_STORAGE_KEY]: todayKey,
    activeComplexId: 'complex_staging_1',
  });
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

    // Incluso con fecha diaria ya guardada, en cada apertura en frío aparece el logo negro en frame 0
    const logo = env.container.querySelector<HTMLImageElement>('[data-transition-center-logo="staging-black"]');
    assert.ok(logo);
    assert.equal(logo.style.opacity, '1');

    // Simular imagen lista durante la pausa del logo
    await act(async () => {
      dispatchImageEvent(env.container, env.dom, 'load');
    });

    await env.advanceMs(600);
    assert.equal(phases[phases.length - 1], 'logo_to_white');
    await env.advanceMs(300);
    assert.equal(phases[phases.length - 1], 'white_before_image');
    await env.advanceMs(200);
    assert.equal(phases[phases.length - 1], 'white_to_image');
    await env.advanceMs(300);
    assert.equal(phases[phases.length - 1], 'loading_visible');

    const imgLayer = env.container.querySelector<HTMLElement>('[data-transition-image-layer="true"]');
    assert.equal(imgLayer?.getAttribute('aria-hidden'), 'false');
    assert.equal(imgLayer?.style.backgroundColor, 'rgb(0, 0, 0)');
    assert.ok(env.container.querySelector('[data-transition-loading="true"]'));

    // Datos resuelven -> espera mínimo de 1500 ms y luego sale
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

    await env.advanceMs(1500);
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

    await env.advanceMs(1100);
    await act(async () => {
      dispatchImageEvent(env.container, env.dom, 'error');
    });
    await env.advanceMs(20);

    const loadingText = env.container.querySelector<HTMLElement>('[data-transition-loading="true"]');
    assert.ok(loadingText);
    assert.equal(loadingText.style.color, 'rgb(255, 255, 255)');
  } finally {
    await env.cleanup();
  }
});
