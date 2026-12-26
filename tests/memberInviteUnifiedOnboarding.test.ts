import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import React, { act } from 'react';
import type { Root } from 'react-dom/client';
import { JSDOM } from 'jsdom';
import type { User as FirebaseUser } from 'firebase/auth';

import {
  clearInviteDraft,
  INVITE_DRAFT_STORAGE_KEY,
  loadInviteDraft,
  sanitizeInviteDraft,
  saveInviteDraft,
} from '../src/lib/inviteDraftStorage';
import {
  isOnboardingDashboardReady,
  isOwnerOfTargetComplex,
  normalizeInviteFullNameToParts,
  parseMemberInviteComplexId,
  resolveClaimProfileForVerifiedUser,
  resolveInviteIdentityState,
  validateMemberInviteProfileInput,
} from '../src/lib/memberInviteIdentity';
import { TRANSITION_TIMINGS_MS } from '../src/lib/onboardingTransition';

let cachedClientMod: typeof import('react-dom/client') | null = null;
let cachedWelcomeMod: typeof import('../src/components/onboarding/OnboardingWelcomeExperience') | null = null;
let cachedInviteMod: typeof import('../src/components/InviteView') | null = null;

const ROOT_DIR = path.resolve(process.cwd());

async function setupDom(url = 'http://localhost:3000/invite/member-comp_demo-tok123') {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
    url,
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
    localStorage: (globalThis as any).localStorage,
    sessionStorage: (globalThis as any).sessionStorage,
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
  (globalThis as any).localStorage = dom.window.localStorage;
  (globalThis as any).sessionStorage = dom.window.sessionStorage;
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

  if (!cachedClientMod) {
    cachedClientMod = await import('react-dom/client');
  }
  if (!cachedWelcomeMod) {
    cachedWelcomeMod = await import('../src/components/onboarding/OnboardingWelcomeExperience');
  }
  if (!cachedInviteMod) {
    cachedInviteMod = await import('../src/components/InviteView');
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
    (globalThis as any).SVGElement = prev.SVGElement;
    (globalThis as any).Event = prev.Event;
    (globalThis as any).KeyboardEvent = prev.KeyboardEvent;
    (globalThis as any).PointerEvent = prev.PointerEvent;
    (globalThis as any).localStorage = prev.localStorage;
    (globalThis as any).sessionStorage = prev.sessionStorage;
    (globalThis as any).IS_REACT_ACT_ENVIRONMENT = prev.IS_REACT_ACT_ENVIRONMENT;
  };

  return {
    dom,
    container,
    root,
    cleanup,
    InviteView: cachedInviteMod.InviteView,
    OnboardingWelcomeExperience: cachedWelcomeMod.OnboardingWelcomeExperience,
  };
}

function makeMockUser(overrides: Partial<FirebaseUser> & { uid: string; email: string }): FirebaseUser {
  return {
    displayName: '',
    photoURL: null,
    emailVerified: true,
    providerData: [{ providerId: 'google.com' } as any],
    reload: async () => {},
    getIdTokenResult: async () => ({ issuedAtTime: new Date().toUTCString() } as any),
    ...overrides,
  } as FirebaseUser;
}

function setInputValue(dom: JSDOM, selector: string, value: string) {
  const el = dom.window.document.querySelector(selector) as HTMLInputElement | null;
  assert.ok(el, `Input no encontrado: ${selector}`);
  const setter = Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, 'value')?.set;
  setter?.call(el, value);
  el.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
  el.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
}

function makeAuthDeps(dom: JSDOM, overrides: Record<string, any> = {}) {
  return {
    auth: { currentUser: null, languageCode: 'es' } as any,
    googleProvider: { setCustomParameters: () => {} } as any,
    signInWithPopupFn: async () => {
      throw new Error('unexpected popup');
    },
    signInWithRedirectFn: (async () => {}) as any,
    getRedirectResultFn: async () => null,
    createUserWithEmailAndPasswordFn: async () => {
      throw new Error('unexpected create');
    },
    signInWithEmailAndPasswordFn: async () => {
      throw new Error('unexpected signin');
    },
    sendPasswordResetEmailFn: async () => {},
    verifyPasswordResetCodeFn: async () => 'invitado@test.com',
    confirmPasswordResetFn: async () => {},
    applyActionCodeFn: async () => {},
    sendEmailVerificationFn: async () => {},
    updateProfileFn: async () => {},
    reloadFn: async () => {},
    signOutFn: async () => {},
    storage: dom.window.sessionStorage,
    isIframe: () => false,
    getActionOrigin: () => 'https://jogo-complejos.vercel.app',
    ...overrides,
  } as any;
}

test('1. memberInviteIdentity: parseo, bloqueo de propietario, mismatch, validación nombre único y dashboard readiness', () => {
  assert.equal(parseMemberInviteComplexId('member-comp_abc-tok99'), 'comp_abc');
  assert.equal(parseMemberInviteComplexId('member-my-complex-id-tok99'), 'my-complex-id');
  assert.equal(parseMemberInviteComplexId('saas-token-only'), null);

  const ownerUser = makeMockUser({ uid: 'uid-owner', email: 'dueno@club.com' });
  assert.equal(
    isOwnerOfTargetComplex({
      token: 'member-comp_abc-tok99',
      user: ownerUser,
      activeComplex: { id: 'comp_abc', ownerUid: 'uid-owner' },
    }),
    true
  );
  assert.equal(
    isOwnerOfTargetComplex({
      token: 'member-comp_abc-tok99',
      user: ownerUser,
      collaboratorData: {
        memberships: [{ complexId: 'comp_abc', complexName: 'Club', role: 'owner' }],
      },
    }),
    true
  );
  assert.equal(
    resolveInviteIdentityState({
      token: 'member-comp_abc-tok99',
      isMemberInvite: true,
      declaredEmail: 'nuevo@equipo.com',
      authenticatedUser: ownerUser,
      activeComplex: { id: 'comp_abc', ownerUid: 'uid-owner' },
    }),
    'owner_blocked'
  );

  // Otro correo distinto -> email_mismatch
  const otherUser = makeMockUser({ uid: 'uid-other', email: 'otro@club.com' });
  assert.equal(
    resolveInviteIdentityState({
      token: 'member-comp_abc-tok99',
      isMemberInvite: true,
      declaredEmail: 'nuevo@equipo.com',
      authenticatedUser: otherUser,
    }),
    'email_mismatch'
  );

  // Mismo correo verificado (no dueño) -> matched_verified
  const invitedUser = makeMockUser({ uid: 'uid-staff', email: 'nuevo@equipo.com', emailVerified: true });
  assert.equal(
    resolveInviteIdentityState({
      token: 'member-comp_abc-tok99',
      isMemberInvite: true,
      declaredEmail: 'nuevo@equipo.com',
      authenticatedUser: invitedUser,
    }),
    'matched_verified'
  );

  // Validación nombre único admite 1 palabra o nombre completo
  assert.equal(
    validateMemberInviteProfileInput({
      fullName: 'Lucía',
      email: 'lucia@equipo.com',
      phone: '+5493515551122',
      phoneCountryCode: 'AR',
    }).isValid,
    true
  );
  assert.equal(
    validateMemberInviteProfileInput({
      fullName: 'A',
      email: 'lucia@equipo.com',
      phone: '+5493515551122',
      phoneCountryCode: 'AR',
    }).isValid,
    false
  );
  assert.deepEqual(normalizeInviteFullNameToParts('Lucía Gómez'), {
    fullName: 'Lucía Gómez',
    firstName: 'Lucía',
    lastName: 'Gómez',
  });

  // resolveClaimProfileForVerifiedUser nunca toma collaboratorData si email no coincide o es owner_blocked
  const blockedProfile = resolveClaimProfileForVerifiedUser({
    formProfile: { fullName: 'Invitado Nuevo', email: 'inv@equipo.com', phone: '+5493510001111' },
    identityStatus: 'owner_blocked',
    collaboratorData: { email: 'dueno@club.com', name: 'Dueño Real', phone: '+5493519998888' },
    authenticatedUser: { email: 'dueno@club.com', displayName: 'Dueño Real' },
  });
  assert.equal(blockedProfile.fullName, 'Invitado Nuevo');
  assert.equal(blockedProfile.phone, '+5493510001111');

  // Dashboard readiness: propietario exige courtsLoadedForComplexId; staff/manager no quedan bloqueados
  assert.equal(
    isOnboardingDashboardReady({
      variant: 'owner',
      loading: false,
      hasAccess: true,
      activeComplexId: 'comp_1',
      activeComplexDocId: 'comp_1',
      courtsLoadedForComplexId: null,
      targetComplexId: 'comp_1',
    }),
    false
  );
  assert.equal(
    isOnboardingDashboardReady({
      variant: 'member',
      loading: false,
      hasAccess: true,
      activeComplexId: 'comp_1',
      activeComplexDocId: 'comp_1',
      courtsLoadedForComplexId: null,
      targetComplexId: 'comp_1',
    }),
    true
  );
});

test('2. inviteDraftStorage: migra en memoria borradores legacy firstName/lastName a fullName sin cambiar clave', async () => {
  const { dom, cleanup } = await setupDom();
  try {
    const legacy = {
      version: 1,
      token: 'member-comp_1-legacy1',
      step: 'profile',
      firstName: 'Martín',
      lastName: 'López',
      email: 'martin@club.com',
      phone: '+5493512223344',
      phoneCountryCode: 'AR',
      authSubmissionState: 'idle',
      lastAuthError: null,
      updatedAtMs: Date.now(),
    };
    dom.window.localStorage.setItem(INVITE_DRAFT_STORAGE_KEY, JSON.stringify(legacy));
    const loaded = loadInviteDraft('member-comp_1-legacy1', [dom.window.localStorage]);
    assert.ok(loaded);
    assert.equal(loaded.fullName, 'Martín López');
    assert.equal(loaded.firstName, 'Martín');
    assert.equal(loaded.lastName, 'López');

    const sanitized = sanitizeInviteDraft(legacy);
    assert.equal(sanitized?.fullName, 'Martín López');
    saveInviteDraft(
      { ...loaded, fullName: 'Martín Alejandro López' },
      [dom.window.localStorage]
    );
    assert.equal(
      loadInviteDraft('member-comp_1-legacy1', [dom.window.localStorage])?.fullName,
      'Martín Alejandro López'
    );
    clearInviteDraft([dom.window.localStorage]);
  } finally {
    await cleanup();
  }
});

test('3. InviteView unificado: diseño propietario, 2 pasos, 1 campo nombre, textos exactos y Google auth', async () => {
  const { dom, container, root, cleanup, InviteView } = await setupDom();
  const invitedUser = makeMockUser({
    uid: 'uid-member-1',
    email: 'camila@equipo.com',
    displayName: '',
    emailVerified: true,
  });

  let claimedArgs: any = null;
  let successMeta: any = null;

  try {
    await act(async () => {
      root.render(
        React.createElement(InviteView, {
          token: 'member-comp_demo-tok123',
          isStagingOverride: false,
          firebaseOverride: {
            user: null,
            collaboratorData: null,
            environmentAccessStatus: 'authorized',
            hasAccess: false,
            activeComplexId: null,
            loading: false,
            logout: async () => {},
            refreshCurrentUser: async () => invitedUser,
          },
          authDepsOverride: makeAuthDeps(dom, {
            signInWithPopupFn: async () => ({ user: invitedUser }),
          }),
          validateFnOverride: async () => ({
            valid: true,
            isMemberInvite: true,
            complexId: 'comp_demo',
            complexName: 'La Cancha Sur',
            complexCountryCode: 'AR',
            complexCountry: 'Argentina',
            complexTimeZone: 'America/Argentina/Buenos_Aires',
          }),
          claimFnOverride: async (tok, u, opts) => {
            claimedArgs = { tok, uid: u.uid, opts };
            return {
              success: true,
              complexId: 'comp_demo',
              complexName: 'La Cancha Sur',
              role: 'staff',
              isMemberInvite: true,
            };
          },
          onNavigateHome: () => {},
          onSuccess: (_cid, _cname, meta) => {
            successMeta = meta;
          },
        })
      );
    });

    // Esperar validación
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    // Diseño blanco unificado (sin fondo de cancha ni overlay verde)
    assert.equal(container.querySelector('img[src="/assets/invite-turf-bg.jpg"]'), null);
    assert.ok(container.querySelector('[data-invite-onboarding="true"]'));
    assert.match(container.textContent || '', /1 de 2/);
    assert.equal(container.querySelectorAll('[data-progress-segment]').length, 2);

    // Textos exactos Paso 1
    assert.match(container.textContent || '', /Te damos la bienvenida al complejo La Cancha Sur/);
    assert.match(container.textContent || '', /Desde hoy formás parte del equipo de trabajo\./);
    assert.match(container.textContent || '', /¡Éxitos en tu gestión diaria!/);

    // Exactamente 1 campo de nombre y apellido (sin campos separados de nombre/apellido ni datos de complejo)
    assert.ok(container.querySelector('#onboarding-owner-name'));
    assert.equal(container.querySelector('#invite-profile-firstname'), null);
    assert.equal(container.querySelector('#invite-profile-lastname'), null);
    assert.equal(container.querySelector('#onboarding-complex-name'), null);

    // Completar Paso 1 y avanzar a Paso 2
    await act(async () => {
      setInputValue(dom, '#onboarding-owner-name', 'Camila Pérez');
      setInputValue(dom, '#onboarding-owner-phone', '+5493515551234');
      setInputValue(dom, '#onboarding-owner-email', 'camila@equipo.com');
    });

    const nextBtn = container.querySelector(
      '[data-onboarding-action="advance-personal-data"]'
    ) as HTMLButtonElement;
    assert.equal(nextBtn.disabled, false);
    await act(async () => {
      nextBtn.click();
    });

    // Verificar Paso 2 de 2 y textos exactos (sin textos de propietario)
    assert.match(container.textContent || '', /2 de 2/);
    assert.match(container.textContent || '', /¡Ya casi estás en el equipo!/);
    assert.match(container.textContent || '', /Elegí cómo querés ingresar/);
    assert.match(container.textContent || '', /para empezar a trabajar en La Cancha Sur\./);
    assert.equal((container.textContent || '').includes('nuevo comienzo'), false);
    assert.equal((container.textContent || '').includes('🥹'), false);

    // Autenticar con Google -> dispara claim bajo UID del invitado
    const googleBtn = container.querySelector('[data-onboarding-submit="google"]') as HTMLButtonElement;
    await act(async () => {
      googleBtn.click();
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    assert.ok(claimedArgs);
    assert.equal(claimedArgs.uid, 'uid-member-1');
    assert.equal(claimedArgs.opts.profile.firstName, 'Camila');
    assert.equal(claimedArgs.opts.profile.lastName, 'Pérez');
    assert.equal(claimedArgs.opts.profile.email, 'camila@equipo.com');
    assert.equal(claimedArgs.opts.profile.phone, '+5493515551234');
    assert.equal(successMeta, null); // espera hasAccess && activeComplexId en FirebaseContext
  } finally {
    await cleanup();
  }
});

test('4. Sesión previa del propietario NO contamina campos y bloquea reclamo accidental sobre su UID', async () => {
  const { dom, container, root, cleanup, InviteView } = await setupDom();
  const ownerUser = makeMockUser({
    uid: 'uid-owner-session',
    email: 'dueno@complejo.com',
    displayName: 'Propietario Real',
    emailVerified: true,
  });

  let claimCalled = false;
  let logoutCalled = false;

  try {
    await act(async () => {
      root.render(
        React.createElement(InviteView, {
          token: 'member-comp_demo-tok123',
          isStagingOverride: false,
          firebaseOverride: {
            user: ownerUser,
            collaboratorData: {
              uid: 'uid-owner-session',
              email: 'dueno@complejo.com',
              name: 'Propietario Real',
              firstName: 'Propietario',
              lastName: 'Real',
              phone: '+5493519999999',
              photoURL: null,
              activeComplexId: 'comp_demo',
              complexIds: ['comp_demo'],
              memberships: [{ complexId: 'comp_demo', complexName: 'La Cancha Sur', role: 'owner' }],
            },
            activeComplex: { id: 'comp_demo', ownerUid: 'uid-owner-session' },
            authorizedComplexes: [{ complexId: 'comp_demo', role: 'owner' }],
            environmentAccessStatus: 'authorized',
            hasAccess: true,
            activeComplexId: 'comp_demo',
            loading: false,
            logout: async () => {
              logoutCalled = true;
            },
            refreshCurrentUser: async () => ownerUser,
          },
          authDepsOverride: makeAuthDeps(dom),
          validateFnOverride: async () => ({
            valid: true,
            isMemberInvite: true,
            complexId: 'comp_demo',
            complexName: 'La Cancha Sur',
          }),
          claimFnOverride: async () => {
            claimCalled = true;
            return {
              success: true,
              complexId: 'comp_demo',
              complexName: 'La Cancha Sur',
              role: 'staff',
              isMemberInvite: true,
            };
          },
          onNavigateHome: () => {},
          onSuccess: () => {},
        })
      );
    });

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    // Bloqueo inmediato del propietario, sin precargar datos ni permitir claim
    assert.ok(container.querySelector('[data-invite-state="owner-blocked"]'));
    assert.equal(claimCalled, false);
    assert.equal((container.textContent || '').includes('Propietario Real'), false);

    const switchBtn = container.querySelector('[data-invite-action="switch-from-owner"]') as HTMLButtonElement;
    assert.ok(switchBtn);
    await act(async () => {
      switchBtn.click();
    });
    assert.equal(logoutCalled, true);
  } finally {
    await cleanup();
  }
});

test('5. Bienvenida de miembro invitado: 1 sola diapositiva, 1 pelotita verde, sin regalo/prueba y flecha inicia la misma transición', async () => {
  const { container, root, cleanup, OnboardingWelcomeExperience } = await setupDom('http://localhost:3000/');
  let continueCalls = 0;

  try {
    await act(async () => {
      root.render(
        React.createElement(OnboardingWelcomeExperience, {
          ownerName: 'Camila Pérez',
          trialEndsAtMs: null,
          showGiftSlide: false,
          isDashboardReady: true,
          welcomeBodyLines: [
            'Explorá Jogo, conocé tus',
            'herramientas y comenzá a trabajar',
            'junto al equipo del complejo.',
          ],
          onContinue: () => {
            continueCalls += 1;
          },
        })
      );
    });

    // 1 sola diapositiva, sin WelcomeGiftSlide, sin texto de regalo ni prueba gratuita
    assert.ok(container.querySelector('[data-welcome-slide="0"]'));
    assert.equal(container.querySelector('[data-welcome-slide="1"]'), null);
    assert.equal(container.querySelector('[data-welcome-action="continue"]'), null);
    assert.equal((container.textContent || '').includes('Recibir regalo'), false);
    assert.equal((container.textContent || '').includes('7 días'), false);
    assert.equal(
      container.querySelector('[data-welcome-title="intro"]')?.textContent,
      'Ya sos parte de Jogo, Camila!'
    );

    // Exactamente 1 pelotita verde
    const dots = container.querySelectorAll('[data-welcome-dot]');
    assert.equal(dots.length, 1);
    assert.equal((dots[0].querySelector('span') as HTMLElement).style.backgroundColor, 'rgb(1, 159, 58)');

    // Flecha derecha visible e inicia directamente el mismo OnboardingTransitionOverlay del propietario
    const arrowBtn = container.querySelector('[data-welcome-action="arrow"]') as HTMLButtonElement;
    assert.ok(arrowBtn);
    await act(async () => {
      arrowBtn.click();
    });

    assert.equal(continueCalls, 0);
    const transitionEl = container.querySelector('[data-onboarding-transition="true"]');
    assert.ok(transitionEl, 'Debe iniciar la misma transición OnboardingTransitionOverlay');
    assert.equal(transitionEl.getAttribute('data-transition-phase'), 'gift_to_white');
    assert.equal(TRANSITION_TIMINGS_MS.giftToWhite, 300);
    assert.equal(TRANSITION_TIMINGS_MS.whiteBeforeLogo, 200);
    assert.equal(TRANSITION_TIMINGS_MS.whiteToLogo, 300);
    assert.equal(TRANSITION_TIMINGS_MS.logoHold, 600);
    assert.equal(TRANSITION_TIMINGS_MS.logoToWhite, 300);
    assert.equal(TRANSITION_TIMINGS_MS.whiteBeforeImage, 200);
    assert.equal(TRANSITION_TIMINGS_MS.whiteToImage, 300);
    assert.equal(TRANSITION_TIMINGS_MS.minLoadingPresentation, 6000);
    assert.equal(TRANSITION_TIMINGS_MS.exitFade, 300);
  } finally {
    await cleanup();
  }
});

test('6. Auditoría estática de reutilización y preservación de arquitectura de datos', () => {
  const inviteViewSrc = fs.readFileSync(path.join(ROOT_DIR, 'src', 'components', 'InviteView.tsx'), 'utf8');
  const appSrc = fs.readFileSync(path.join(ROOT_DIR, 'src', 'App.tsx'), 'utf8');
  const welcomeSrc = fs.readFileSync(
    path.join(ROOT_DIR, 'src', 'components', 'onboarding', 'OnboardingWelcomeExperience.tsx'),
    'utf8'
  );

  // InviteView reutiliza los componentes del onboarding de propietarios
  assert.equal(inviteViewSrc.includes('OnboardingHeader'), true);
  assert.equal(inviteViewSrc.includes('OnboardingProgressBar'), true);
  assert.equal(inviteViewSrc.includes('PersonalDataStep'), true);
  assert.equal(inviteViewSrc.includes('FinalizeRegistrationStep'), true);
  assert.equal(inviteViewSrc.includes('invite-turf-bg'), false);

  // Miembros usan exactamente OnboardingWelcomeExperience -> OnboardingTransitionOverlay
  assert.equal(appSrc.includes("variant: 'member'"), true);
  assert.equal(appSrc.includes('showGiftSlide={!isMemberWelcome}'), true);
  assert.equal(appSrc.includes('isOnboardingDashboardReady('), true);
  assert.equal(welcomeSrc.includes('<OnboardingTransitionOverlay'), true);
});
