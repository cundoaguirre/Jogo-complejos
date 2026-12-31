import { useCallback, useEffect, useState } from 'react';
import {
  hasPersistedSessionHint,
  markDailyWelcomeSeen,
  shouldShowDailyWelcome,
  type DailyEntryOverlayMode,
  type DailyEntryStorageLike,
} from '../../lib/dailyEntry';
import type { TransitionPhase } from '../../lib/onboardingTransition';

export interface UseDailyEntryControllerParams {
  isAuthenticated: boolean;
  isLoadingData: boolean;
  /** True cuando la ruta/flujo actual no debe mostrar la bienvenida diaria ni la pantalla de carga (p. ej. /onboarding, /auth/action, /invite). */
  bypass: boolean;
  /** Cuando es true (Staging), presenta el logo inicial en cada apertura en frío sin depender de la fecha diaria ni de si hay sesión; los logins posteriores en la misma sesión van directo a la imagen de carga. */
  coldStartEveryOpen?: boolean;
  /** Cuando es true (recarga del navegador en Staging), preserva el comportamiento compacto previo (~2–3 s) sin imponer 3 s de logo ni 6 s de carga. */
  isReload?: boolean;
  storage?: DailyEntryStorageLike | null;
  getNow?: () => Date;
}

export interface DailyEntryControllerState {
  /** True cuando el overlay visual compartido (OnboardingTransitionOverlay) debe estar ejecutando una secuencia. */
  active: boolean;
  /** True cuando la ruta actual está excluida de la experiencia diaria. */
  bypass: boolean;
  /** True mientras la secuencia activa no deba omitir la bienvenida blanca -> logo verde -> blanca. */
  skipWelcomeSequence: boolean;
  /** True cuando corresponde mostrar la imagen original de carga (sesión iniciada o recuperación de sesión previa). */
  showLoadingImage: boolean;
  /** True cuando Firebase todavía no confirmó si existe sesión y no hay sesión previa persistida. */
  holdBeforeDecision: boolean;
  /** True cuando Firebase terminó de preparar los datos del panel o determinó que no hay sesión. */
  isDashboardReady: boolean;
  /** Modo observable para accesibilidad y pruebas automatizadas. */
  mode: DailyEntryOverlayMode;
  /** True mientras no deba renderizarse el login subyacente antes de confirmar la sesión inicial. */
  isBlockingAuthBootstrap: boolean;
  /** True cuando la carga actual proviene de una recarga del navegador. */
  isReloadFlow: boolean;
  /** Callback cuando la secuencia del logo verde termina (persiste la marca diaria sin depender de cuenta/complejo). */
  onLogoSequenceComplete: () => void;
  /** Callback cuando la secuencia completa (incluido exitFade de 300 ms) concluye. */
  onSequenceComplete: () => void;
  /** Callback de fase real emitida por OnboardingTransitionOverlay. */
  onTransitionPhaseChange: (phase: TransitionPhase) => void;
}

interface ActiveRunState {
  active: boolean;
  skipWelcomeSequence: boolean;
}

function phaseToDailyMode(
  phase: TransitionPhase,
  params: {
    active: boolean;
    skipWelcomeSequence: boolean;
    holdBeforeDecision: boolean;
    showLoadingImage: boolean;
  }
): DailyEntryOverlayMode {
  if (!params.active) return 'hidden';
  if (phase === 'exiting') return 'exiting';
  if (phase === 'done') return 'hidden';
  if (phase === 'white_to_image' || phase === 'loading_visible') return 'loading_image';
  if (phase === 'white_before_image') {
    if (params.holdBeforeDecision) return 'auth_bootstrap_white';
    if (params.skipWelcomeSequence && params.showLoadingImage) return 'loading_image';
    return 'welcome';
  }
  if (params.skipWelcomeSequence) {
    return params.showLoadingImage ? 'loading_image' : 'auth_bootstrap_white';
  }
  return 'welcome';
}

/**
 * Controlador modular de estado para la experiencia de entrada diaria de Jogo.
 *
 * Delega la secuencia visual, los tiempos, la precarga, el timeout de preparación
 * y el fade de salida de 300 ms exclusivamente a `OnboardingTransitionOverlay`.
 *
 * No duplica máquinas de estados ni temporizadores de animación.
 */
export function useDailyEntryController({
  isAuthenticated,
  isLoadingData,
  bypass,
  coldStartEveryOpen = false,
  isReload = false,
  storage,
  getNow,
}: UseDailyEntryControllerParams): DailyEntryControllerState {
  const [welcomePending, setWelcomePending] = useState<boolean>(() => {
    if (bypass) return false;
    if (coldStartEveryOpen) return true;
    return shouldShowDailyWelcome({
      storage,
      now: getNow ? getNow() : new Date(),
    });
  });

  const [runState, setRunState] = useState<ActiveRunState>(() => {
    if (bypass) {
      return { active: false, skipWelcomeSequence: true };
    }
    const showWelcome = coldStartEveryOpen
      ? true
      : shouldShowDailyWelcome({
          storage,
          now: getNow ? getNow() : new Date(),
        });
    if (showWelcome) {
      return { active: true, skipWelcomeSequence: false };
    }
    const hasHint = hasPersistedSessionHint(storage);
    if (isAuthenticated || (isLoadingData && hasHint)) {
      return { active: true, skipWelcomeSequence: true };
    }
    return { active: false, skipWelcomeSequence: true };
  });

  const [transitionPhase, setTransitionPhase] = useState<TransitionPhase>('idle');

  const sessionHint = hasPersistedSessionHint(storage);
  const shouldStartLoadingSequence =
    !bypass &&
    !runState.active &&
    ((isAuthenticated && isLoadingData) || (!isAuthenticated && isLoadingData && sessionHint));

  // Activar una nueva ejecución cuando ocurre un login posterior o un cambio de cuenta durante el mismo día
  useEffect(() => {
    if (bypass) {
      setRunState({ active: false, skipWelcomeSequence: true });
      setTransitionPhase('idle');
      return;
    }

    if (runState.active) {
      return;
    }

    if (welcomePending) {
      setRunState({ active: true, skipWelcomeSequence: false });
      return;
    }

    if (isAuthenticated && isLoadingData) {
      setRunState({ active: true, skipWelcomeSequence: true });
      return;
    }

    if (!isAuthenticated && isLoadingData && sessionHint) {
      setRunState({ active: true, skipWelcomeSequence: true });
    }
  }, [bypass, isAuthenticated, isLoadingData, runState.active, sessionHint, welcomePending]);

  const onLogoSequenceComplete = useCallback(() => {
    if (!coldStartEveryOpen) {
      markDailyWelcomeSeen({
        storage,
        now: getNow ? getNow() : new Date(),
      });
    }
    setWelcomePending(false);
  }, [coldStartEveryOpen, getNow, storage]);

  const onSequenceComplete = useCallback(() => {
    setTransitionPhase('idle');
    setRunState({ active: false, skipWelcomeSequence: true });
  }, []);

  const onTransitionPhaseChange = useCallback((phase: TransitionPhase) => {
    setTransitionPhase(phase);
  }, []);

  const effectiveActive = !bypass && (runState.active || shouldStartLoadingSequence);
  const effectiveSkipWelcome = runState.active ? runState.skipWelcomeSequence : !welcomePending;
  const showLoadingImage = isAuthenticated || (isLoadingData && sessionHint);
  const holdBeforeDecision = !isAuthenticated && isLoadingData && !sessionHint;

  const mode = phaseToDailyMode(transitionPhase, {
    active: effectiveActive,
    skipWelcomeSequence: effectiveSkipWelcome,
    holdBeforeDecision,
    showLoadingImage,
  });

  return {
    active: effectiveActive,
    bypass,
    skipWelcomeSequence: effectiveSkipWelcome,
    showLoadingImage,
    holdBeforeDecision,
    isDashboardReady: !isLoadingData,
    mode,
    isBlockingAuthBootstrap: !bypass && isLoadingData && !isAuthenticated,
    isReloadFlow: isReload,
    onLogoSequenceComplete,
    onSequenceComplete,
    onTransitionPhaseChange,
  };
}
