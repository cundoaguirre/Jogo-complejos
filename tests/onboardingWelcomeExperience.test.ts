import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { JSDOM } from 'jsdom';

import {
  extractWelcomeFirstName,
  formatTrialEndDateLabel,
  ONBOARDING_WELCOME_ASSETS,
} from '../src/lib/onboardingWelcome';
import { OnboardingWelcomeExperience } from '../src/components/onboarding/OnboardingWelcomeExperience';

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
    PointerEvent: (globalThis as any).PointerEvent,
    KeyboardEvent: globalThis.KeyboardEvent,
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
  (globalThis as any).KeyboardEvent = dom.window.KeyboardEvent;
  (globalThis as any).PointerEvent = dom.window.PointerEvent || dom.window.MouseEvent;
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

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
    (globalThis as any).KeyboardEvent = prev.KeyboardEvent;
    (globalThis as any).PointerEvent = prev.PointerEvent;
    (globalThis as any).IS_REACT_ACT_ENVIRONMENT = prev.IS_REACT_ACT_ENVIRONMENT;
  };

  return { dom, container, root, cleanup };
}

function dispatchPointer(
  dom: JSDOM,
  el: Element,
  type: 'pointerdown' | 'pointermove' | 'pointerup',
  clientX: number,
  clientY: number,
  pointerId = 1
) {
  const EventCtor = (dom.window as any).PointerEvent || dom.window.MouseEvent;
  const ev = new EventCtor(type, {
    bubbles: true,
    cancelable: true,
    clientX,
    clientY,
    button: 0,
  });
  Object.defineProperty(ev, 'pointerId', { value: pointerId, configurable: true });
  Object.defineProperty(ev, 'pointerType', { value: 'touch', configurable: true });
  el.dispatchEvent(ev);
}

test('1. Helpers de bienvenida: extrae solo el primer nombre y formatea fecha real sin inventarla', () => {
  assert.equal(extractWelcomeFirstName('Juan Martín Pérez'), 'Juan');
  assert.equal(extractWelcomeFirstName('  Lucía   Gómez '), 'Lucía');
  assert.equal(extractWelcomeFirstName('Sofía'), 'Sofía');
  assert.equal(extractWelcomeFirstName('   '), '');
  assert.equal(extractWelcomeFirstName(null), '');

  const nov19Ms = Date.UTC(2026, 10, 19, 15, 0, 0);
  const label = formatTrialEndDateLabel(nov19Ms, 'America/Argentina/Buenos_Aires');
  assert.equal(label, 'Finaliza el 19 de nov.');

  assert.equal(formatTrialEndDateLabel(null, 'America/Argentina/Buenos_Aires'), null);
  assert.equal(formatTrialEndDateLabel(0, 'America/Argentina/Buenos_Aires'), null);
  assert.equal(formatTrialEndDateLabel(Number.NaN, 'America/Argentina/Buenos_Aires'), null);
});

test('2. Diapositiva 1 y 2: imágenes exactas, textos exactos, primer nombre, fecha real, indicadores y flecha #999494', async () => {
  const { dom, container, root, cleanup } = setupDom();
  let continueCalls = 0;
  const trialEndMs = Date.UTC(2026, 10, 19, 15, 0, 0);

  try {
    await act(async () => {
      root.render(
        React.createElement(OnboardingWelcomeExperience, {
          ownerName: 'Juan Martín Pérez',
          trialEndsAtMs: trialEndMs,
          timeZone: 'America/Argentina/Buenos_Aires',
          onContinue: () => {
            continueCalls += 1;
          },
        })
      );
    });

    // Diapositiva 1 activa
    const slide0 = container.querySelector('[data-welcome-slide="0"]')!;
    const slide1 = container.querySelector('[data-welcome-slide="1"]')!;
    assert.equal(slide0.getAttribute('aria-hidden'), 'false');
    assert.equal(slide1.getAttribute('aria-hidden'), 'true');

    // Imágenes exclusivas en cada diapositiva (sin intercambiar)
    const introImg = slide0.querySelector('[data-welcome-image="intro"]') as HTMLImageElement;
    const giftImg = slide1.querySelector('[data-welcome-image="gift"]') as HTMLImageElement;
    assert.equal(introImg.getAttribute('src'), '/assets/aistudio/1797811938293_ba0656f1.png');
    assert.equal(giftImg.getAttribute('src'), '/assets/aistudio/1797915847950_22a8610b.png');
    assert.equal(slide0.querySelector('[data-welcome-image="gift"]'), null);
    assert.equal(slide1.querySelector('[data-welcome-image="intro"]'), null);

    // Logo verde oficial estático fuera de la pista deslizable (ninguna diapositiva duplica el logo)
    const staticLogo = container.querySelector('[data-welcome-logo="static"]');
    const track = container.querySelector('.will-change-transform');
    assert.ok(staticLogo, 'Debe existir el logo estático de Jogo');
    assert.ok(track, 'Debe existir la pista deslizable');
    assert.equal(track.contains(staticLogo), false, 'El logo debe estar fuera de la pista deslizable');
    assert.equal(slide0.querySelector('img[alt="Jogo"]'), null, 'Diapositiva 1 no debe duplicar el logo');
    assert.equal(slide1.querySelector('img[alt="Jogo"]'), null, 'Diapositiva 2 no debe duplicar el logo');

    // Textos diapositiva 1: solo primer nombre
    assert.match(slide0.textContent || '', /REGISTRO COMPLETADO/);
    assert.equal(slide0.querySelector('[data-welcome-title="intro"]')?.textContent, 'Ya sos parte de Jogo, Juan!');
    assert.equal((slide0.textContent || '').includes('Martín'), false);
    assert.equal((slide0.textContent || '').includes('Pérez'), false);
    assert.match(slide0.textContent || '', /Explorá Jogo, conocé sus/);
    assert.match(slide0.textContent || '', /herramientas y descubrí una nueva/);
    assert.match(slide0.textContent || '', /forma de gestionar tu complejo\./);

    // Indicadores diapositiva 1: primero verde #019f3a, segundo gris #999494
    const dot0Span = container.querySelector('[data-welcome-dot="0"] span') as HTMLElement;
    const dot1Span = container.querySelector('[data-welcome-dot="1"] span') as HTMLElement;
    assert.equal(dot0Span.style.backgroundColor, 'rgb(1, 159, 58)');
    assert.equal(dot1Span.style.backgroundColor, 'rgb(153, 148, 148)');

    // Flecha color #999494 avanza a diapositiva 2
    const arrowBtn = container.querySelector('[data-welcome-action="arrow"]') as HTMLButtonElement;
    assert.equal(arrowBtn.style.color, 'rgb(153, 148, 148)');
    assert.equal(arrowBtn.querySelector('path')?.getAttribute('stroke'), '#999494');

    await act(async () => {
      arrowBtn.click();
    });

    assert.equal(slide0.getAttribute('aria-hidden'), 'true');
    assert.equal(slide1.getAttribute('aria-hidden'), 'false');
    // Indicadores diapositiva 2: ambos puntos verdes #019f3a y sin flecha inferior derecha
    assert.equal(dot0Span.style.backgroundColor, 'rgb(1, 159, 58)');
    assert.equal(dot1Span.style.backgroundColor, 'rgb(1, 159, 58)');
    assert.equal(
      container.querySelector('[data-welcome-action="arrow"]'),
      null,
      'La flecha no debe renderizarse en la diapositiva 2'
    );

    // Textos diapositiva 2 y fecha real del período de prueba
    assert.equal(slide1.querySelector('[data-welcome-title="gift"]')?.textContent, 'Un regalito para comenzar');
    assert.match(slide1.textContent || '', /7 días de acceso gratuito/);
    assert.match(slide1.textContent || '', /Disfrutá de todas las funcionalidades Premium de Jogo/);
    assert.match(slide1.textContent || '', /durante esta primera etapa/);
    assert.match(slide1.querySelector('[data-welcome-trial-end="true"]')?.textContent || '', /Tu periodo de prueba ya comenzó\./);
    assert.match(slide1.querySelector('[data-welcome-trial-end="true"]')?.textContent || '', /Finaliza el 19 de nov\./);

    // Gestos horizontales: swipe derecha regresa a diapositiva 1
    const stage = container.querySelector('[data-welcome-stage="true"]')!;
    await act(async () => {
      dispatchPointer(dom, stage, 'pointerdown', 100, 300);
      dispatchPointer(dom, stage, 'pointermove', 240, 305);
      dispatchPointer(dom, stage, 'pointerup', 240, 305);
    });
    assert.equal(slide0.getAttribute('aria-hidden'), 'false');
    assert.equal(dot0Span.style.backgroundColor, 'rgb(1, 159, 58)');
    assert.equal(dot1Span.style.backgroundColor, 'rgb(153, 148, 148)');
    assert.ok(
      container.querySelector('[data-welcome-action="arrow"]'),
      'La flecha debe reaparecer al volver a la diapositiva 1'
    );

    // Gestos horizontales: swipe izquierda avanza a diapositiva 2
    await act(async () => {
      dispatchPointer(dom, stage, 'pointerdown', 280, 300);
      dispatchPointer(dom, stage, 'pointermove', 110, 304);
      dispatchPointer(dom, stage, 'pointerup', 110, 304);
    });
    assert.equal(slide1.getAttribute('aria-hidden'), 'false');
    assert.equal(dot0Span.style.backgroundColor, 'rgb(1, 159, 58)');
    assert.equal(dot1Span.style.backgroundColor, 'rgb(1, 159, 58)');
    assert.equal(container.querySelector('[data-welcome-action="arrow"]'), null);

    // Acción principal Recibir regalo inicia la transición final una sola vez (no salta directo al dashboard)
    const continueBtn = container.querySelector('[data-welcome-action="continue"]') as HTMLButtonElement;
    assert.match(continueBtn.textContent || '', /Recibir regalo/);
    await act(async () => {
      continueBtn.click();
      continueBtn.click();
    });
    assert.equal(continueCalls, 0);
    assert.ok(container.querySelector('[data-onboarding-transition="true"]'));
    assert.equal(
      container.querySelector('[data-onboarding-transition="true"]')?.getAttribute('data-transition-phase'),
      'gift_to_white'
    );

    // Sin fecha válida no se inventa una fecha de finalización
    await act(async () => {
      root.render(
        React.createElement(OnboardingWelcomeExperience, {
          ownerName: '',
          trialEndsAtMs: 0,
          initialSlide: 1,
          onContinue: () => {},
        })
      );
    });
    assert.equal(
      container.querySelector('[data-welcome-title="intro"]')?.textContent,
      'Ya sos parte de Jogo!'
    );
    assert.equal(
      container.querySelector('[data-welcome-trial-end="true"]')?.textContent,
      'Tu periodo de prueba ya comenzó.'
    );
  } finally {
    await cleanup();
  }
});

test('3. Integración estática y recursos: App.tsx muestra bienvenida directamente tras éxito y los PNG existen sin capturas Canva', () => {
  const appSrc = fs.readFileSync(path.join(ROOT_DIR, 'src', 'App.tsx'), 'utf8');
  const onboardingSrc = fs.readFileSync(
    path.join(ROOT_DIR, 'src', 'components', 'OnboardingComplexView.tsx'),
    'utf8'
  );
  const welcomeIdx = appSrc.indexOf('if (user && onboardingWelcome)');
  const onboardingIdx = appSrc.lastIndexOf("if (postAuthEntryDestination === 'onboarding')");
  assert.ok(welcomeIdx > 0 && onboardingIdx > welcomeIdx, 'onboardingWelcome debe renderizarse antes de onboarding/dashboard');
  assert.equal(appSrc.includes('<OnboardingWelcomeExperience'), true);
  assert.equal(appSrc.includes('parseTrialExpiration('), true);
  assert.equal(appSrc.includes('setOnboardingWelcome({'), true);
  assert.equal(appSrc.includes('setOnboardingWelcome(null)'), true);
  // Invite flow conserva WelcomeCelebrationModal
  assert.equal(appSrc.includes('<WelcomeCelebrationModal'), true);

  // Tanto correo/contraseña como Google confluyen en onSuccess(result) sin lógica duplicada
  assert.equal(onboardingSrc.includes('await onSuccess(result);'), true);

  // Verificar existencia de los dos PNG solicitados y ausencia de capturas Screenshot_*
  const introAssetPath = path.join(
    ROOT_DIR,
    'public',
    ONBOARDING_WELCOME_ASSETS.welcomeSlideIllustrationSrc.replace(/^\//, '')
  );
  const giftAssetPath = path.join(
    ROOT_DIR,
    'public',
    ONBOARDING_WELCOME_ASSETS.giftSlideIllustrationSrc.replace(/^\//, '')
  );
  assert.equal(fs.existsSync(introAssetPath), true);
  assert.equal(fs.existsSync(giftAssetPath), true);

  const aistudioFiles = fs.readdirSync(path.join(ROOT_DIR, 'public', 'assets', 'aistudio'));
  assert.equal(
    aistudioFiles.some((f) => /^Screenshot_/i.test(f)),
    false,
    'No deben quedar capturas Screenshot_* en public/assets/aistudio/'
  );
});
