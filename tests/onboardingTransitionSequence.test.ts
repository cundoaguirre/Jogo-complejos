import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { JSDOM } from 'jsdom';

import {
  ONBOARDING_LOADING_IMAGE_SRC,
  ONBOARDING_LOGO_WHITE_SRC,
  shouldFinishTransition,
  TRANSITION_TIMINGS_MS,
  TRANSITION_TIMINGS_SECONDS,
  type TransitionPhase,
} from '../src/lib/onboardingTransition';
import { LoadingEllipsisText } from '../src/components/onboarding/LoadingEllipsisText';
import { OnboardingTransitionOverlay } from '../src/components/onboarding/OnboardingTransitionOverlay';

const ROOT_DIR = path.resolve(process.cwd());

function setupDom() {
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

  let rafIdCounter = 1;
  const rafFn = (cb: FrameRequestCallback) => {
    const id = rafIdCounter++;
    dom.window.setTimeout(() => cb(Date.now()), 16);
    return id;
  };
  const cafFn = (id: number) => {
    dom.window.clearTimeout(id);
  };
  (dom.window as any).requestAnimationFrame = rafFn;
  (dom.window as any).cancelAnimationFrame = cafFn;
  (globalThis as any).requestAnimationFrame = rafFn;
  (globalThis as any).cancelAnimationFrame = cafFn;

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
    (globalThis as any).setTimeout = prev.setTimeout;
    (globalThis as any).clearTimeout = prev.clearTimeout;
    (globalThis as any).IS_REACT_ACT_ENVIRONMENT = prev.IS_REACT_ACT_ENVIRONMENT;
  };

  return { dom, container, root, cleanup };
}

test('1. Constantes de temporización, predicado de cierre sin ciclos de video y recurso 1000434785.jpg intacto', () => {
  assert.equal(ONBOARDING_LOADING_IMAGE_SRC, '/assets/aistudio/1000434785.jpg');

  const imageDiskPath = path.join(ROOT_DIR, 'public', ONBOARDING_LOADING_IMAGE_SRC.replace(/^\//, ''));
  const attachedOriginalPath = path.join(
    ROOT_DIR,
    'public',
    'assets',
    'aistudio',
    '1797856079719_78af18be.jpg'
  );
  assert.equal(fs.existsSync(imageDiskPath), true, '1000434785.jpg debe existir en public/assets/aistudio/');
  assert.equal(
    fs.readFileSync(imageDiskPath).equals(fs.readFileSync(attachedOriginalPath)),
    true,
    '1000434785.jpg debe ser idéntico byte a byte a la ilustración original adjunta'
  );

  assert.deepEqual(TRANSITION_TIMINGS_SECONDS, {
    giftToWhite: 0.3,
    whiteBeforeLogo: 0.2,
    whiteToLogo: 0.3,
    logoHold: 0.6,
    logoToWhite: 0.3,
    whiteBeforeImage: 0.2,
    whiteToImage: 0.3,
    minLoadingPresentation: 6.0,
    imagePrepTimeout: 4.0,
    exitFade: 0.3,
  });
  assert.equal(TRANSITION_TIMINGS_MS.minLoadingPresentation, 6000);
  assert.equal(TRANSITION_TIMINGS_MS.exitFade, 300);

  // Predicado de cierre: exige dashboard listo + salida de blanco + mínimo de 6 s (sin ciclos de video)
  assert.equal(
    shouldFinishTransition({
      isDashboardReady: false,
      minLoadingElapsed: true,
      imageFailed: false,
      hasLeftWhiteBeforeImage: true,
    }),
    false
  );
  assert.equal(
    shouldFinishTransition({
      isDashboardReady: true,
      minLoadingElapsed: false,
      imageFailed: false,
      hasLeftWhiteBeforeImage: true,
    }),
    false
  );
  assert.equal(
    shouldFinishTransition({
      isDashboardReady: true,
      minLoadingElapsed: true,
      imageFailed: false,
      hasLeftWhiteBeforeImage: false,
    }),
    false
  );
  assert.equal(
    shouldFinishTransition({
      isDashboardReady: true,
      minLoadingElapsed: true,
      imageFailed: false,
      hasLeftWhiteBeforeImage: true,
    }),
    true
  );
  assert.equal(
    shouldFinishTransition({
      isDashboardReady: true,
      minLoadingElapsed: false,
      imageFailed: true,
      hasLeftWhiteBeforeImage: true,
    }),
    true
  );

  // Confirmar eliminación completa de lógica y archivos de video del flujo
  assert.equal(
    fs.existsSync(path.join(ROOT_DIR, 'src', 'components', 'onboarding', 'useOnboardingTransitionVideo.ts')),
    false
  );
  assert.equal(
    fs.existsSync(path.join(ROOT_DIR, 'src', 'components', 'onboarding', 'TransitionVideoOverlay.tsx')),
    false
  );

  const transitionOverlaySrc = fs.readFileSync(
    path.join(ROOT_DIR, 'src', 'components', 'onboarding', 'OnboardingTransitionOverlay.tsx'),
    'utf8'
  );
  const imageOverlaySrc = fs.readFileSync(
    path.join(ROOT_DIR, 'src', 'components', 'onboarding', 'TransitionLoadingImageOverlay.tsx'),
    'utf8'
  );
  for (const forbidden of ['<video', '<canvas', 'useOnboardingTransitionVideo', 'TransitionVideoOverlay', 'Screenshot_']) {
    assert.equal(transitionOverlaySrc.includes(forbidden), false, `No debe quedar ${forbidden}`);
    assert.equal(imageOverlaySrc.includes(forbidden), false, `No debe quedar ${forbidden}`);
  }
});

test('2. LoadingEllipsisText: 15px Source Sans 3 negrita blanco con sombra suave, 3 puntos reales, baseline y reduced-motion', async () => {
  const { container, root, cleanup } = setupDom();
  try {
    await act(async () => {
      root.render(React.createElement(LoadingEllipsisText));
    });

    const el = container.querySelector('[data-transition-loading="true"]') as HTMLElement;
    assert.ok(el);
    assert.equal(el.textContent, 'Cargando...');
    assert.equal(el.style.color, 'rgb(255, 255, 255)');
    assert.match(el.style.textShadow, /rgba\(0,\s*0,\s*0,\s*0\.45\)/);
    assert.match(el.className, /text-\[15px\]/);
    assert.match(el.className, /font-bold/);
    assert.match(el.className, /Source_Sans_3/);

    const dots = Array.from(el.querySelectorAll('[data-loading-dot]')) as HTMLElement[];
    assert.equal(dots.length, 3);
    for (const dot of dots) {
      assert.equal(dot.textContent, '.');
      assert.equal(dot.style.color, 'rgb(255, 255, 255)');
    }

    // Verificar variante oscura para fallback sobre fondo blanco
    await act(async () => {
      root.render(React.createElement(LoadingEllipsisText, { tone: 'dark' }));
    });
    const darkEl = container.querySelector('[data-transition-loading="true"]') as HTMLElement;
    assert.equal(darkEl.style.color, 'rgb(153, 148, 148)');
    assert.equal(darkEl.style.textShadow, '');

    const css = fs.readFileSync(path.join(ROOT_DIR, 'src', 'index.css'), 'utf8');
    assert.match(css, /@keyframes jogoEllipsisWave/);
    assert.match(css, /vertical-align:\s*baseline/);
    assert.match(css, /@media\s*\(prefers-reduced-motion:\s*reduce\)/);
  } finally {
    await cleanup();
  }
});

test('3. Secuencia exacta 1..7, capas independientes por encima de degradados y cierre suave tras 6 s sin esperar ciclo de video', async (t) => {
  const { dom, container, root, cleanup } = setupDom();
  t.mock.timers.enable({ apis: ['setTimeout'] });

  const phases: TransitionPhase[] = [];
  let completeCalls = 0;

  const advance = async (ms: number) => {
    await act(async () => {
      t.mock.timers.tick(ms);
      await Promise.resolve();
      await Promise.resolve();
    });
  };

  try {
    // 1. Montar precargando 1000434785.jpg
    await act(async () => {
      root.render(
        React.createElement(OnboardingTransitionOverlay, {
          active: false,
          isDashboardReady: true,
          onComplete: () => {
            completeCalls += 1;
          },
          onPhaseChange: (p) => phases.push(p),
        })
      );
    });

    const img = container.querySelector('[data-transition-loading-image="true"]') as HTMLImageElement;
    assert.ok(img, 'Debe precargarse la imagen estática desde el montaje');
    assert.equal(img.getAttribute('src'), ONBOARDING_LOADING_IMAGE_SRC);
    assert.match(img.className, /object-cover/);
    assert.equal(container.querySelector('video'), null);
    assert.equal(container.querySelector('canvas'), null);

    // Simular imagen precargada correctamente
    await act(async () => {
      img.dispatchEvent(new dom.window.Event('load'));
    });

    // 2. Iniciar transición (etapas 1..7)
    await act(async () => {
      root.render(
        React.createElement(OnboardingTransitionOverlay, {
          active: true,
          isDashboardReady: true,
          onComplete: () => {
            completeCalls += 1;
          },
          onPhaseChange: (p) => phases.push(p),
        })
      );
    });

    assert.equal(phases[0], 'gift_to_white');
    await advance(16);
    await advance(300); // white_before_logo
    await advance(200); // white_to_logo
    await advance(300); // logo_hold
    await advance(600); // logo_to_white
    await advance(300); // white_before_image
    await advance(200); // white_to_image + inicia conteo de 6 s
    await advance(30);

    assert.equal(phases.includes('white_to_logo'), true);
    assert.equal(phases.includes('logo_hold'), true);
    assert.equal(phases.includes('logo_to_white'), true);
    assert.equal(phases.includes('white_before_image'), true);
    assert.equal(phases.includes('white_to_image'), true);

    // Verificar capas independientes: logo blanco y texto fuera y por encima (z-10) de los degradados
    const topGrad = container.querySelector('[data-transition-gradient="top"]') as HTMLElement;
    const bottomGrad = container.querySelector('[data-transition-gradient="bottom"]') as HTMLElement;
    const whiteLogo = container.querySelector('[data-transition-loading-logo="white"]') as HTMLImageElement;
    const loadingText = container.querySelector('[data-transition-loading="true"]') as HTMLElement;
    assert.ok(topGrad && bottomGrad && whiteLogo && loadingText);
    assert.equal(whiteLogo.getAttribute('src'), ONBOARDING_LOGO_WHITE_SRC);
    assert.equal(topGrad.contains(whiteLogo), false, 'El logo blanco no debe quedar dentro del degradado superior');
    assert.equal(bottomGrad.contains(loadingText), false, 'El texto Cargando no debe quedar dentro del degradado inferior');
    assert.match(whiteLogo.parentElement?.className || '', /z-10/);
    assert.match(loadingText.parentElement?.className || '', /z-10/);
    assert.equal(topGrad.className.includes('h-[clamp(115px,19dvh,165px)]'), true);
    assert.equal(bottomGrad.className.includes('h-[clamp(115px,19dvh,165px)]'), true);

    await advance(300);
    assert.equal(phases.includes('loading_visible'), true);

    // Antes de los 6 s mínimos no debe cerrar aunque el dashboard esté listo
    await advance(5200);
    assert.equal(completeCalls, 0);

    // Al cumplirse exactamente los 6 s con dashboard listo, inicia salida suave (0,3 s) y completa
    await advance(500);
    assert.equal(phases[phases.length - 1], 'exiting');
    assert.equal(completeCalls, 0);

    await advance(300);
    assert.equal(completeCalls, 1);
    assert.equal(phases[phases.length - 1], 'done');
  } finally {
    t.mock.timers.reset();
    await cleanup();
  }
});

test('4. Si el dashboard aún no está listo tras 6 s, permanece en la imagen estática hasta estar listo', async (t) => {
  const { dom, container, root, cleanup } = setupDom();
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let completeCalls = 0;

  const advance = async (ms: number) => {
    await act(async () => {
      t.mock.timers.tick(ms);
      await Promise.resolve();
      await Promise.resolve();
    });
  };

  try {
    await act(async () => {
      root.render(
        React.createElement(OnboardingTransitionOverlay, {
          active: true,
          isDashboardReady: false,
          onComplete: () => {
            completeCalls += 1;
          },
        })
      );
    });

    const img = container.querySelector('[data-transition-loading-image="true"]') as HTMLImageElement;
    await act(async () => {
      img.dispatchEvent(new dom.window.Event('load'));
    });

    // Etapas 1..6 + etapa 7 (6 s mínimos + margen extra) avanzando cada fase para vaciar los efectos de React
    await advance(16);
    await advance(300);
    await advance(200);
    await advance(300);
    await advance(600);
    await advance(300);
    await advance(200);
    await advance(30);
    await advance(6500);
    assert.equal(completeCalls, 0);

    // Cuando el dashboard finalmente está listo, sale con disolución suave (0,3 s)
    await act(async () => {
      root.render(
        React.createElement(OnboardingTransitionOverlay, {
          active: true,
          isDashboardReady: true,
          onComplete: () => {
            completeCalls += 1;
          },
        })
      );
    });
    assert.equal(completeCalls, 0);
    await advance(300);
    assert.equal(completeCalls, 1);
  } finally {
    t.mock.timers.reset();
    await cleanup();
  }
});

test('5. Si la imagen falla al cargar, muestra fallback blanco con Cargando oscuro y no bloquea el ingreso al dashboard', async (t) => {
  const { dom, container, root, cleanup } = setupDom();
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let completeCalls = 0;

  try {
    await act(async () => {
      root.render(
        React.createElement(OnboardingTransitionOverlay, {
          active: true,
          isDashboardReady: false,
          onComplete: () => {
            completeCalls += 1;
          },
        })
      );
    });

    const img = container.querySelector('[data-transition-loading-image="true"]') as HTMLImageElement;
    await act(async () => {
      img.dispatchEvent(new dom.window.Event('error'));
    });

    await act(async () => {
      t.mock.timers.tick(500);
    });
    assert.equal(completeCalls, 0);
    assert.equal(
      container.querySelector('[data-transition-image-layer="true"]')?.getAttribute('aria-hidden'),
      'true'
    );
    const fallbackLoading = container.querySelector('[data-transition-loading="true"]') as HTMLElement;
    assert.ok(fallbackLoading);
    assert.equal(fallbackLoading.style.color, 'rgb(153, 148, 148)');

    await act(async () => {
      root.render(
        React.createElement(OnboardingTransitionOverlay, {
          active: true,
          isDashboardReady: true,
          onComplete: () => {
            completeCalls += 1;
          },
        })
      );
    });
    await act(async () => {
      t.mock.timers.tick(300);
    });
    assert.equal(completeCalls, 1);
  } finally {
    t.mock.timers.reset();
    await cleanup();
  }
});
