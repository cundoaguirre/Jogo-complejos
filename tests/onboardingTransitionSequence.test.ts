import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { JSDOM } from 'jsdom';

import {
  computeReverseVideoTime,
  enforceVideoSilence,
  ONBOARDING_TRANSITION_VIDEO_SRC,
  resolveVideoLoopBounds,
  resolveVideoStartTime,
  shouldFinishTransition,
  TRANSITION_TIMINGS_MS,
  TRANSITION_TIMINGS_SECONDS,
  VIDEO_FORWARD_DURATION_SECONDS,
  VIDEO_LOOP_END_SECONDS,
  VIDEO_PING_PONG_CYCLE_SECONDS,
  VIDEO_START_TIME_SECONDS,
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
    HTMLVideoElement: (globalThis as any).HTMLVideoElement,
    Event: globalThis.Event,
    requestAnimationFrame: globalThis.requestAnimationFrame,
    cancelAnimationFrame: globalThis.cancelAnimationFrame,
    setTimeout: globalThis.setTimeout,
    clearTimeout: globalThis.clearTimeout,
    performance: globalThis.performance,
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
  (globalThis as any).HTMLVideoElement = dom.window.HTMLVideoElement;
  (globalThis as any).Event = dom.window.Event;
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

  let virtualNow = 1000;
  const prevPerfNow = globalThis.performance.now.bind(globalThis.performance);
  const patchPerfNow = (msGetter: () => number) => {
    try {
      Object.defineProperty(globalThis.performance, 'now', {
        value: msGetter,
        configurable: true,
        writable: true,
      });
    } catch {
      // Fallback si el entorno no permite redefinir performance.now
    }
  };
  patchPerfNow(() => virtualNow);

  // Stub limpio de rAF para avanzar determinísticamente en pruebas
  let rafIdCounter = 1;
  const rafFn = (cb: FrameRequestCallback) => {
    const id = rafIdCounter++;
    dom.window.setTimeout(() => cb(virtualNow), 16);
    return id;
  };
  const cafFn = (id: number) => {
    dom.window.clearTimeout(id);
  };
  (dom.window as any).requestAnimationFrame = rafFn;
  (dom.window as any).cancelAnimationFrame = cafFn;
  (globalThis as any).requestAnimationFrame = rafFn;
  (globalThis as any).cancelAnimationFrame = cafFn;

  // Stub mínimo de media element para jsdom
  let playCalls = 0;
  let pauseCalls = 0;
  let lastPlayReturn: Promise<void> | undefined = Promise.resolve();
  Object.defineProperty(dom.window.HTMLMediaElement.prototype, 'play', {
    configurable: true,
    value: function () {
      playCalls += 1;
      return lastPlayReturn;
    },
  });
  Object.defineProperty(dom.window.HTMLMediaElement.prototype, 'pause', {
    configurable: true,
    value: function () {
      pauseCalls += 1;
    },
  });
  Object.defineProperty(dom.window.HTMLMediaElement.prototype, 'load', {
    configurable: true,
    value: function () {},
  });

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
    (globalThis as any).HTMLVideoElement = prev.HTMLVideoElement;
    (globalThis as any).Event = prev.Event;
    (globalThis as any).requestAnimationFrame = prev.requestAnimationFrame;
    (globalThis as any).cancelAnimationFrame = prev.cancelAnimationFrame;
    (globalThis as any).setTimeout = prev.setTimeout;
    (globalThis as any).clearTimeout = prev.clearTimeout;
    try {
      Object.defineProperty(globalThis.performance, 'now', {
        value: prevPerfNow,
        configurable: true,
        writable: true,
      });
    } catch {
      // Safe cleanup
    }
    (globalThis as any).IS_REACT_ACT_ENVIRONMENT = prev.IS_REACT_ACT_ENVIRONMENT;
  };

  return {
    dom,
    container,
    root,
    cleanup,
    getPlayCalls: () => playCalls,
    getPauseCalls: () => pauseCalls,
    advanceVirtualNow: (ms: number) => {
      virtualNow += ms;
    },
    setPlayReturn: (p: Promise<void> | undefined) => {
      lastPlayReturn = p;
    },
  };
}

function setVideoProps(
  video: HTMLVideoElement,
  props: { readyState?: number; duration?: number; currentTime?: number }
) {
  if (props.readyState !== undefined) {
    Object.defineProperty(video, 'readyState', { value: props.readyState, configurable: true });
  }
  if (props.duration !== undefined) {
    Object.defineProperty(video, 'duration', { value: props.duration, configurable: true });
  }
  if (props.currentTime !== undefined) {
    video.currentTime = props.currentTime;
  }
}

test('1. Intervalo ping-pong [0,8, 6,0], helper inverso acotado y predicado de cierre por ciclo completo', () => {
  assert.equal(VIDEO_START_TIME_SECONDS, 0.8);
  assert.equal(VIDEO_LOOP_END_SECONDS, 6.0);
  assert.ok(Math.abs(VIDEO_FORWARD_DURATION_SECONDS - 5.2) < 1e-9);
  assert.ok(Math.abs(VIDEO_PING_PONG_CYCLE_SECONDS - 10.4) < 1e-9);

  assert.deepEqual(resolveVideoLoopBounds(10.027), { start: 0.8, end: 6.0 });
  assert.deepEqual(resolveVideoLoopBounds(4.0), { start: 0.8, end: 3.95 });
  assert.equal(resolveVideoStartTime(10.027), 0.8);

  // Cálculo inverso estrictamente dentro de [0,8, 6,0]
  assert.equal(computeReverseVideoTime({ start: 0.8, end: 6.0, elapsedSeconds: 0 }), 6.0);
  assert.ok(Math.abs(computeReverseVideoTime({ start: 0.8, end: 6.0, elapsedSeconds: 2.6 }) - 3.4) < 1e-9);
  assert.equal(computeReverseVideoTime({ start: 0.8, end: 6.0, elapsedSeconds: 5.2 }), 0.8);
  assert.equal(computeReverseVideoTime({ start: 0.8, end: 6.0, elapsedSeconds: 99 }), 0.8);
  assert.equal(computeReverseVideoTime({ start: 0.8, end: 6.0, elapsedSeconds: -5 }), 6.0);

  assert.deepEqual(TRANSITION_TIMINGS_SECONDS, {
    giftToWhite: 0.3,
    whiteBeforeLogo: 0.2,
    whiteToLogo: 0.3,
    logoHold: 0.6,
    logoToWhite: 0.3,
    whiteBeforeVideo: 0.2,
    whiteToVideo: 0.3,
    minVideoPresentation: 6.0,
    videoPrepTimeout: 6.0,
  });
  assert.equal(TRANSITION_TIMINGS_MS.minVideoPresentation, 6000);

  // No permite cerrar a mitad de ciclo ni sin cumplir el mínimo de 6 s
  assert.equal(
    shouldFinishTransition({
      isDashboardReady: true,
      minVideoElapsed: true,
      videoFailed: false,
      hasLeftWhiteBeforeVideo: true,
      completedCycles: 0,
      isAtCycleBoundary: true,
    }),
    false
  );
  assert.equal(
    shouldFinishTransition({
      isDashboardReady: true,
      minVideoElapsed: true,
      videoFailed: false,
      hasLeftWhiteBeforeVideo: true,
      completedCycles: 1,
      isAtCycleBoundary: false,
    }),
    false
  );
  assert.equal(
    shouldFinishTransition({
      isDashboardReady: true,
      minVideoElapsed: false,
      videoFailed: false,
      hasLeftWhiteBeforeVideo: true,
      completedCycles: 1,
      isAtCycleBoundary: true,
    }),
    false
  );
  assert.equal(
    shouldFinishTransition({
      isDashboardReady: false,
      minVideoElapsed: true,
      videoFailed: false,
      hasLeftWhiteBeforeVideo: true,
      completedCycles: 1,
      isAtCycleBoundary: true,
    }),
    false
  );
  // Cierra únicamente en límite de ciclo completo + mínimo 6 s + dashboard listo
  assert.equal(
    shouldFinishTransition({
      isDashboardReady: true,
      minVideoElapsed: true,
      videoFailed: false,
      hasLeftWhiteBeforeVideo: true,
      completedCycles: 1,
      isAtCycleBoundary: true,
    }),
    true
  );

  // Verificar ausencia de playbackRate negativo y de loop nativo en los módulos
  const hookSrc = fs.readFileSync(
    path.join(ROOT_DIR, 'src', 'components', 'onboarding', 'useOnboardingTransitionVideo.ts'),
    'utf8'
  );
  const overlaySrc = fs.readFileSync(
    path.join(ROOT_DIR, 'src', 'components', 'onboarding', 'TransitionVideoOverlay.tsx'),
    'utf8'
  );
  const videoTag = overlaySrc.match(/<video[\s\S]*?\/>/)?.[0] || '';
  assert.ok(videoTag.length > 0, 'Debe existir la etiqueta <video>');
  assert.equal(/playbackRate\s*=\s*-/.test(hookSrc), false);
  assert.equal(/\bloop\b/.test(videoTag), false);

  const videoDiskPath = path.join(ROOT_DIR, 'public', ONBOARDING_TRANSITION_VIDEO_SRC.replace(/^\//, ''));
  assert.equal(fs.existsSync(videoDiskPath), true);
});

test('2. LoadingEllipsisText: palabra estática, 3 puntos normales alineados a línea base, #999494, 12px y reduced-motion', async () => {
  const { container, root, cleanup } = setupDom();
  try {
    await act(async () => {
      root.render(React.createElement(LoadingEllipsisText));
    });

    const el = container.querySelector('[data-transition-loading="true"]') as HTMLElement;
    assert.ok(el);
    assert.equal(el.textContent, 'Cargando...');
    assert.equal(el.style.color, 'rgb(153, 148, 148)');
    assert.match(el.className, /text-\[12px\]/);

    const dots = Array.from(el.querySelectorAll('[data-loading-dot]')) as HTMLElement[];
    assert.equal(dots.length, 3);
    for (const dot of dots) {
      assert.equal(dot.textContent, '.');
      assert.equal(dot.style.color, 'rgb(153, 148, 148)');
    }

    const css = fs.readFileSync(path.join(ROOT_DIR, 'src', 'index.css'), 'utf8');
    assert.match(css, /@keyframes jogoEllipsisWave/);
    assert.match(css, /vertical-align:\s*baseline/);
    assert.match(css, /@media\s*\(prefers-reduced-motion:\s*reduce\)/);
  } finally {
    await cleanup();
  }
});

test('3. Ping-pong [0,8 -> 6,0 -> 0,8], silencio total, sin loop nativo ni corte a mitad de ciclo y repetición continua', async (t) => {
  const { dom, container, root, cleanup, getPlayCalls, getPauseCalls, advanceVirtualNow } =
    setupDom();
  t.mock.timers.enable({ apis: ['setTimeout'] });

  const phases: TransitionPhase[] = [];
  let completeCalls = 0;

  try {
    // 1. Montar precargando el video
    await act(async () => {
      root.render(
        React.createElement(OnboardingTransitionOverlay, {
          active: false,
          isDashboardReady: false,
          onComplete: () => {
            completeCalls += 1;
          },
          onPhaseChange: (p) => phases.push(p),
        })
      );
    });

    const video = container.querySelector('[data-transition-video="true"]') as HTMLVideoElement;
    const canvas = container.querySelector('[data-transition-reverse-canvas="true"]') as HTMLCanvasElement;
    assert.ok(video);
    assert.ok(canvas);
    assert.equal(video.hasAttribute('loop'), false);
    assert.equal(video.muted, true);
    assert.equal(video.defaultMuted, true);
    assert.equal(video.volume, 0);
    assert.equal(video.hasAttribute('controls'), false);

    // Simular intento externo de desmutear
    video.muted = false;
    video.volume = 1;
    await act(async () => {
      video.dispatchEvent(new dom.window.Event('volumechange'));
    });
    assert.equal(video.muted, true);
    assert.equal(video.volume, 0);

    // Preparar en 0,8 s
    setVideoProps(video, { readyState: 2, duration: 10.027, currentTime: 0 });
    await act(async () => {
      video.dispatchEvent(new dom.window.Event('loadedmetadata'));
    });
    assert.equal(video.currentTime, 0.8);
    await act(async () => {
      video.dispatchEvent(new dom.window.Event('seeked'));
    });

    // 2. Activar secuencia
    await act(async () => {
      root.render(
        React.createElement(OnboardingTransitionOverlay, {
          active: true,
          isDashboardReady: false,
          onComplete: () => {
            completeCalls += 1;
          },
          onPhaseChange: (p) => phases.push(p),
        })
      );
    });

    const advance = async (ms: number) => {
      await act(async () => {
        advanceVirtualNow(ms);
        t.mock.timers.tick(ms);
        await Promise.resolve();
        await Promise.resolve();
      });
    };

    // Recorrer etapas 1 a 6 hasta iniciar video en 0,8 s
    await advance(16);
    await advance(300 + 200 + 300 + 600 + 300);
    assert.equal(getPlayCalls(), 0);
    await advance(200);
    await advance(30);
    assert.equal(getPlayCalls(), 1);
    assert.equal(phases.includes('white_to_video'), true);

    const getTransitionEl = () =>
      container.querySelector('[data-onboarding-transition="true"]') as HTMLElement;
    assert.equal(getTransitionEl().getAttribute('data-transition-direction'), 'forward');
    assert.equal(getTransitionEl().getAttribute('data-transition-cycles'), '0');

    await advance(300);
    assert.equal(phases.includes('video_playing'), true);

    // 3. Avanzar ida hasta 6,0 s -> debe invertir a reverse y pausar el video (sin saltar a 0,0)
    const pausesBeforeReverse = getPauseCalls();
    video.currentTime = 6.0;
    await act(async () => {
      video.dispatchEvent(new dom.window.Event('timeupdate'));
    });
    assert.equal(getTransitionEl().getAttribute('data-transition-direction'), 'reverse');
    assert.ok(getPauseCalls() > pausesBeforeReverse);

    // Verificar que el dashboard listo a mitad de la vuelta NO corta la transición
    await act(async () => {
      root.render(
        React.createElement(OnboardingTransitionOverlay, {
          active: true,
          isDashboardReady: false, // sigue no listo para probar ciclo 2
          onComplete: () => {
            completeCalls += 1;
          },
          onPhaseChange: (p) => phases.push(p),
        })
      );
    });

    // Avanzar vuelta de 6,0 a 0,8 (5200 ms) con dashboard aún NO listo -> inicia ciclo 2 (forward)
    const sampledReverseTimes: number[] = [];
    for (let i = 0; i < 60; i += 1) {
      await advance(95);
      sampledReverseTimes.push(video.currentTime);
      // En ningún momento debe mostrarse < 0,8 s ni > 6,0 s
      assert.ok(
        video.currentTime >= 0.8 - 1e-6 && video.currentTime <= 6.0 + 1e-6,
        `Tiempo fuera de [0,8, 6,0]: ${video.currentTime}`
      );
      if (getTransitionEl().getAttribute('data-transition-direction') === 'forward') {
        break;
      }
    }
    assert.equal(sampledReverseTimes.some((sec) => sec < 6.0 && sec > 0.8), true);
    assert.equal(getTransitionEl().getAttribute('data-transition-cycles'), '1');
    assert.equal(getTransitionEl().getAttribute('data-transition-direction'), 'forward');
    assert.equal(completeCalls, 0);
    assert.equal(video.muted, true);
    assert.equal(video.volume, 0);

    // 4. Durante ciclo 2, marcar dashboard listo y verificar que NO corta a mitad de camino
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
    await advance(1000); // pasado el mínimo de 6 s y dashboard listo, pero en mitad de ida
    assert.equal(completeCalls, 0);

    // Llegar a 6,0 s -> invertir a reverse (todavía NO debe cerrar)
    video.currentTime = 6.0;
    await act(async () => {
      video.dispatchEvent(new dom.window.Event('timeupdate'));
    });
    assert.equal(getTransitionEl().getAttribute('data-transition-direction'), 'reverse');
    assert.equal(completeCalls, 0);

    // Completar la vuelta hasta 0,8 s -> recién ahora cierra en el límite exacto del ciclo 2
    for (let i = 0; i < 65 && completeCalls === 0; i += 1) {
      await advance(95);
    }
    assert.equal(completeCalls, 1);
    assert.equal(phases[phases.length - 1], 'done');
  } finally {
    t.mock.timers.reset();
    await cleanup();
  }
});

test('4. Si el dashboard ya está listo antes del primer ciclo completo, espera hasta cerrar el ciclo 1 en 0,8 s', async (t) => {
  const { dom, container, root, cleanup, advanceVirtualNow } = setupDom();
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let completeCalls = 0;

  try {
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

    const video = container.querySelector('[data-transition-video="true"]') as HTMLVideoElement;
    setVideoProps(video, { readyState: 2, duration: 10.027, currentTime: 0.8 });
    await act(async () => {
      video.dispatchEvent(new dom.window.Event('loadedmetadata'));
      video.dispatchEvent(new dom.window.Event('canplay'));
    });

    const advance = async (ms: number) => {
      await act(async () => {
        advanceVirtualNow(ms);
        t.mock.timers.tick(ms);
        await Promise.resolve();
        await Promise.resolve();
      });
    };

    await advance(16);
    await advance(300 + 200 + 300 + 600 + 300);
    await advance(200);
    await advance(30);

    // Llegar a 6,0 s (primera mitad del ciclo 1)
    await advance(5200);
    video.currentTime = 6.0;
    await act(async () => {
      video.dispatchEvent(new dom.window.Event('timeupdate'));
    });
    // Avanzar más allá de 6 s totales de presentación (aún en vuelta del ciclo 1) -> NO debe cerrar
    await advance(1200);
    assert.equal(completeCalls, 0);

    // Completar el resto de la vuelta hasta 0,8 s -> cierra exactamente al completar el ciclo 1
    for (let i = 0; i < 60 && completeCalls === 0; i += 1) {
      await advance(95);
    }
    assert.equal(completeCalls, 1);
  } finally {
    t.mock.timers.reset();
    await cleanup();
  }
});

test('5. Si el video falla al cargar, nunca muestra pantalla negra ni bloquea la entrada al dashboard', async (t) => {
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

    const video = container.querySelector('[data-transition-video="true"]') as HTMLVideoElement;
    enforceVideoSilence(video);
    await act(async () => {
      video.dispatchEvent(new dom.window.Event('error'));
    });

    await act(async () => {
      t.mock.timers.tick(2000);
    });
    assert.equal(completeCalls, 0);
    assert.equal(
      container.querySelector('[data-transition-video-layer="true"]')?.getAttribute('aria-hidden'),
      'true'
    );
    assert.ok(container.querySelector('[data-transition-loading="true"]'));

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
    assert.equal(completeCalls, 1);
  } finally {
    t.mock.timers.reset();
    await cleanup();
  }
});
