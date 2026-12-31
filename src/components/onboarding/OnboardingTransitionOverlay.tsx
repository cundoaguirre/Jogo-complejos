import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  decodeImageSafe,
  INTRO_BACKGROUND_IMAGE_SRC,
  ONBOARDING_LOGO_GREEN_FALLBACK_SRC,
  ONBOARDING_LOGO_GREEN_SRC,
  prefersReducedMotion,
  preloadAndDecodeImage,
  PROD_ENTRY_LOGO_SRC,
  PROD_ENTRY_TIMINGS_MS,
  resolveEntryBackdropColor,
  shouldFinishTransition,
  STAGING_ENTRY_LOGO_SRC,
  STAGING_ENTRY_TIMINGS_MS,
  TRANSITION_TIMINGS_MS,
  type EntryVisualTheme,
  type TransitionImageStatus,
  type TransitionPhase,
} from '../../lib/onboardingTransition';
import { TransitionLoadingImageOverlay } from './TransitionLoadingImageOverlay';
import { LoadingEllipsisText } from './LoadingEllipsisText';

export interface OnboardingTransitionOverlayProps {
  /** Cuando pasa a true (al tocar «Recibir regalo»), inicia la secuencia una única vez. */
  active: boolean;
  /** Estado real de preparación del dashboard (auth, complejo activo y canchas cargadas). */
  isDashboardReady: boolean;
  /** Se ejecuta una única vez cuando se cumplen las condiciones de cierre para ingresar al dashboard. */
  onComplete: () => void;
  /** Hook de observabilidad opcional para pruebas automatizadas. */
  onPhaseChange?: (phase: TransitionPhase) => void;
  /**
   * Duración mínima (ms) que la imagen de carga debe permanecer visible antes de salir.
   * Por defecto conserva exactamente TRANSITION_TIMINGS_MS.minLoadingPresentation (6000 ms) para el onboarding.
   */
  minLoadingPresentationMs?: number;
  /**
   * Define desde qué instante se cuenta `minLoadingPresentationMs`:
   * - `'reveal_start'` (default, onboarding original): al iniciar `white_to_image`.
   * - `'fully_visible'` (entrada diaria / Staging): una vez cargada la imagen y completado el fade-in (`loading_visible`).
   */
  minLoadingCountFrom?: 'reveal_start' | 'fully_visible';
  /**
   * Indica si al finalizar el intervalo posterior al logo corresponde mostrar la imagen de carga.
   * Por defecto `true` (comportamiento original del onboarding).
   */
  showLoadingImage?: boolean;
  /**
   * Si es `true`, omite la secuencia del logo inicial y pasa directo a la pausa negra + preparación/revelación
   * de la imagen de carga reutilizando la misma capa visual, precarga, timeout y salida.
   * Por defecto `false`.
   */
  skipWelcomeSequence?: boolean;
  /**
   * Si es `true`, la cortina comienza opaca (para entradas en frío sin diapositiva previa debajo).
   * Por defecto `false`.
   */
  startWithOpaqueCurtain?: boolean;
  /**
   * Si es `true` junto con `skipWelcomeSequence` en tema negro (Recorrido C),
   * realiza primero el fade-in de la cortina negra (0 -> 1) antes de la pausa negra.
   */
  initialCurtainFadeIn?: boolean;
  /**
   * Si es `true` mientras se espera resolución inicial de sesión en el intervalo posterior al logo,
   * mantiene la cortina limpia sin salir ni revelar la imagen hasta que se defina el destino.
   */
  holdBeforeDecision?: boolean;
  /**
   * Se invoca una única vez al finalizar la secuencia del logo inicial (antes de revelar la imagen o salir).
   */
  onLogoSequenceComplete?: () => void;
  /**
   * Permite controlar si se mantiene montada la precarga oculta cuando `active` es `false`.
   * Por defecto `true` (comportamiento original del onboarding).
   */
  preloadImage?: boolean;
  /**
   * Cuando es `true` en tema negro (Recorrido A), precarga y decodifica la imagen de fondo
   * de `IntroPresentationView` antes de iniciar el fade-in de 300 ms hacia el onboarding.
   */
  preloadIntroImage?: boolean;
  /** Overrides opcionales de temporización (usados por Staging frío vs. recarga). */
  logoHoldMs?: number;
  logoFadeOutMs?: number;
  blackPauseMs?: number;
  screenFadeInMs?: number;
  exitFadeMs?: number;
  logoPrepFallbackTimeoutMs?: number;
  /**
   * Clase Tailwind de z-index del wrapper raíz cuando está activo.
   * Por defecto `z-[125]` (onboarding original).
   */
  zIndexClassName?: string;
  /**
   * Contenido opcional de recuperación sobre la pantalla de espera (p. ej. botón Reintentar ante timeout de auth).
   */
  whiteScreenFallback?: React.ReactNode;
  /** Tema visual de la cortina y del logo central ('black' Staging, 'green' Producción, 'white' legacy). */
  theme?: EntryVisualTheme;
  /** Recurso opcional para el logo central. */
  centerLogoSrc?: string;
}

/**
 * Orquesta las secuencias de transición de Jogo:
 * - En Producción (`theme="white"`): conserva exactamente las 8 etapas originales.
 * - En Staging (`theme="black"`):
 *   - Recorridos A/D (apertura en frío): logo persistente sincronizado con `decode()` ->
 *     `logoHold` (3000 ms o 600 ms en recarga) -> `logoFadeOut` (300 ms) ->
 *     pausa negra (250 ms o 200 ms en recarga) -> precarga/reveal unificado (300 ms).
 *   - Recorridos B/C (login / alta sin repetir logo): pausa negra (250 ms) ->
 *     fade-in unificado de la composición completa de carga (300 ms) ->
 *     permanencia mínima (5000 ms) tras completar el fade-in -> fade-out completo (300 ms).
 */
export const OnboardingTransitionOverlay: React.FC<OnboardingTransitionOverlayProps> = ({
  active,
  isDashboardReady,
  onComplete,
  onPhaseChange,
  minLoadingPresentationMs = TRANSITION_TIMINGS_MS.minLoadingPresentation,
  minLoadingCountFrom = 'reveal_start',
  showLoadingImage = true,
  skipWelcomeSequence = false,
  startWithOpaqueCurtain = false,
  initialCurtainFadeIn = false,
  holdBeforeDecision = false,
  onLogoSequenceComplete,
  preloadImage = true,
  preloadIntroImage = false,
  logoHoldMs,
  logoFadeOutMs,
  blackPauseMs,
  screenFadeInMs,
  exitFadeMs,
  logoPrepFallbackTimeoutMs,
  zIndexClassName = 'z-[125]',
  whiteScreenFallback,
  theme = 'white',
  centerLogoSrc,
}) => {
  const isBlackTheme = theme === 'black';
  const isGreenTheme = theme === 'green';
  const isSystemTheme = isBlackTheme || isGreenTheme;
  const reducedMotion = prefersReducedMotion();
  const curtainColor = resolveEntryBackdropColor({ theme });
  const effectiveCenterLogoSrc =
    centerLogoSrc ??
    (isBlackTheme
      ? STAGING_ENTRY_LOGO_SRC
      : isGreenTheme
        ? PROD_ENTRY_LOGO_SRC
        : ONBOARDING_LOGO_GREEN_SRC);
  const systemTimings = isGreenTheme ? PROD_ENTRY_TIMINGS_MS : STAGING_ENTRY_TIMINGS_MS;

  const effLogoHoldMs =
    logoHoldMs ?? (isSystemTheme ? systemTimings.logoHold : TRANSITION_TIMINGS_MS.logoHold);
  const effLogoFadeOutMs =
    logoFadeOutMs ??
    (isSystemTheme ? systemTimings.logoFadeOut : TRANSITION_TIMINGS_MS.logoToWhite);
  const effBlackPauseMs =
    blackPauseMs ??
    (isSystemTheme ? systemTimings.blackPause : TRANSITION_TIMINGS_MS.whiteBeforeImage);
  const effScreenFadeInMs =
    screenFadeInMs ??
    (isSystemTheme ? systemTimings.screenFadeIn : TRANSITION_TIMINGS_MS.whiteToImage);
  const effExitFadeMs =
    exitFadeMs ??
    (isSystemTheme ? systemTimings.screenFadeOut : TRANSITION_TIMINGS_MS.exitFade);
  const effLogoPrepFallbackMs =
    logoPrepFallbackTimeoutMs ?? systemTimings.logoPrepFallbackTimeout;

  const cssLogoFadeOutMs = reducedMotion ? 0 : effLogoFadeOutMs;
  const cssScreenFadeInMs = reducedMotion ? 0 : effScreenFadeInMs;
  const cssExitFadeMs = reducedMotion ? 0 : effExitFadeMs;

  const instantLogoOnMount =
    active && isSystemTheme && startWithOpaqueCurtain && !skipWelcomeSequence;
  const instantCurtainOnMount =
    active && isSystemTheme && skipWelcomeSequence && !initialCurtainFadeIn;

  const [phase, setPhase] = useState<TransitionPhase>(() => {
    if (instantLogoOnMount) return 'logo_hold';
    if (instantCurtainOnMount) return 'white_before_image';
    return 'idle';
  });
  const [imageStatus, setImageStatus] = useState<TransitionImageStatus>('loading');
  const [introImageStatus, setIntroImageStatus] = useState<TransitionImageStatus>(() =>
    isSystemTheme && preloadIntroImage ? 'loading' : 'ready'
  );
  const [centerLogoReady, setCenterLogoReady] = useState<boolean>(() => !instantLogoOnMount);
  const [curtainOpaque, setCurtainOpaque] = useState(() => instantLogoOnMount || instantCurtainOnMount);
  const [curtainDurationMs, setCurtainDurationMs] = useState<number>(() =>
    instantLogoOnMount || instantCurtainOnMount ? 0 : TRANSITION_TIMINGS_MS.giftToWhite
  );
  const [logoVisible, setLogoVisible] = useState(() => instantLogoOnMount);
  const [logoDurationMs, setLogoDurationMs] = useState<number>(() =>
    instantLogoOnMount ? 0 : TRANSITION_TIMINGS_MS.whiteToLogo
  );
  const [logoFailed, setLogoFailed] = useState(false);
  const [compositionOpacity, setCompositionOpacity] = useState<number>(0);
  const [compositionFadeMs, setCompositionFadeMs] = useState<number>(0);
  const [minLoadingElapsed, setMinLoadingElapsed] = useState(false);
  const [minTimerArmed, setMinTimerArmed] = useState(false);
  const [whiteBeforeImageElapsed, setWhiteBeforeImageElapsed] = useState(
    () => !isSystemTheme && skipWelcomeSequence
  );
  const [hasLeftWhiteBeforeImage, setHasLeftWhiteBeforeImage] = useState(false);
  const [overlayExiting, setOverlayExiting] = useState(false);
  const [skippedToExit, setSkippedToExit] = useState(false);
  const [imageRevealRequested, setImageRevealRequested] = useState(false);

  const imageRef = useRef<HTMLImageElement | null>(null);
  const centerLogoRef = useRef<HTMLImageElement | null>(null);
  const rootWrapperRef = useRef<HTMLDivElement | null>(null);
  const mountedRef = useRef(true);
  const logoSequenceDoneRef = useRef(false);
  const logoFadeDoneRef = useRef(false);
  const revealFadeDoneRef = useRef(false);
  const exitDoneRef = useRef(false);
  const exitStartedRef = useRef(false);
  const completedRef = useRef(false);
  const imageRevealStartedRef = useRef(false);
  const imageStatusRef = useRef<TransitionImageStatus>('loading');
  const finishLogoFadeRef = useRef<(() => void) | null>(null);
  const finishRevealFadeRef = useRef<(() => void) | null>(null);
  const finishExitFadeRef = useRef<(() => void) | null>(null);
  const onCompleteRef = useRef(onComplete);
  const onPhaseChangeRef = useRef(onPhaseChange);
  const onLogoSequenceCompleteRef = useRef(onLogoSequenceComplete);

  imageStatusRef.current = imageStatus;
  onCompleteRef.current = onComplete;
  onPhaseChangeRef.current = onPhaseChange;
  onLogoSequenceCompleteRef.current = onLogoSequenceComplete;

  const setPhaseSafe = useCallback((next: TransitionPhase) => {
    if (!mountedRef.current) return;
    setPhase(next);
    onPhaseChangeRef.current?.(next);
  }, []);

  const notifyLogoSequenceComplete = useCallback(() => {
    if (!mountedRef.current || logoSequenceDoneRef.current) return;
    logoSequenceDoneRef.current = true;
    onLogoSequenceCompleteRef.current?.();
  }, []);

  const handleImageLoad = useCallback(() => {
    if (!mountedRef.current) return;
    if (isSystemTheme && imageRef.current) {
      void decodeImageSafe(imageRef.current).then(() => {
        if (!mountedRef.current) return;
        imageStatusRef.current = 'ready';
        setImageStatus('ready');
      });
      return;
    }
    imageStatusRef.current = 'ready';
    setImageStatus('ready');
  }, [isSystemTheme]);

  const handleImageError = useCallback(() => {
    if (!mountedRef.current) return;
    imageStatusRef.current = 'failed';
    setImageStatus('failed');
    if (showLoadingImage && !holdBeforeDecision) {
      setHasLeftWhiteBeforeImage(true);
    }
  }, [holdBeforeDecision, showLoadingImage]);

  const handleCenterLogoLoad = useCallback(() => {
    if (!mountedRef.current || !isSystemTheme) return;
    void decodeImageSafe(centerLogoRef.current).then(() => {
      if (!mountedRef.current) return;
      setCenterLogoReady(true);
    });
  }, [isSystemTheme]);

  // Reiniciar estado interno cuando una instancia persistente vuelve a inactiva (`active: false`)
  useEffect(() => {
    if (active) return;
    logoSequenceDoneRef.current = false;
    logoFadeDoneRef.current = false;
    revealFadeDoneRef.current = false;
    exitDoneRef.current = false;
    exitStartedRef.current = false;
    completedRef.current = false;
    imageRevealStartedRef.current = false;
    finishLogoFadeRef.current = null;
    finishRevealFadeRef.current = null;
    finishExitFadeRef.current = null;
    setPhase('idle');
    setCenterLogoReady(!isSystemTheme);
    setCurtainOpaque(false);
    setCurtainDurationMs(isSystemTheme ? 0 : TRANSITION_TIMINGS_MS.giftToWhite);
    setLogoVisible(false);
    setLogoDurationMs(isSystemTheme ? 0 : TRANSITION_TIMINGS_MS.whiteToLogo);
    setCompositionOpacity(0);
    setCompositionFadeMs(0);
    setMinLoadingElapsed(false);
    setMinTimerArmed(false);
    setWhiteBeforeImageElapsed(false);
    setHasLeftWhiteBeforeImage(false);
    setOverlayExiting(false);
    setSkippedToExit(false);
    setImageRevealRequested(false);
  }, [active, isSystemTheme]);

  // Detectar imágenes ya cacheadas al montar o al habilitar precarga
  useEffect(() => {
    if (!preloadImage && !active) return;
    const img = imageRef.current;
    if (img && img.complete) {
      if (img.naturalWidth > 0) {
        handleImageLoad();
      } else {
        handleImageError();
      }
    }
  }, [active, handleImageError, handleImageLoad, preloadImage]);

  // Detectar logo central ya cacheado + fallback para evitar bloqueos si load/error no llega
  useEffect(() => {
    if (!active || !isSystemTheme || !startWithOpaqueCurtain || skipWelcomeSequence || centerLogoReady) {
      return;
    }
    const img = centerLogoRef.current;
    if (img && img.complete) {
      if (img.naturalWidth > 0) {
        handleCenterLogoLoad();
      } else {
        setLogoFailed(true);
        setCenterLogoReady(true);
      }
      return;
    }
    const fallbackId = window.setTimeout(() => {
      if (mountedRef.current) {
        setCenterLogoReady(true);
      }
    }, effLogoPrepFallbackMs);
    return () => {
      window.clearTimeout(fallbackId);
    };
  }, [
    active,
    centerLogoReady,
    effLogoPrepFallbackMs,
    handleCenterLogoLoad,
    isSystemTheme,
    skipWelcomeSequence,
    startWithOpaqueCurtain,
  ]);

  // Precarga y decodificación de la imagen de introducción (Recorrido A) solo cuando no se requiere imagen de carga
  useEffect(() => {
    if (!active || !isSystemTheme || !preloadIntroImage) {
      setIntroImageStatus('ready');
      return;
    }
    let cancelled = false;
    setIntroImageStatus('loading');
    const timeoutId = window.setTimeout(() => {
      if (!cancelled && mountedRef.current) {
        setIntroImageStatus('failed');
      }
    }, systemTimings.imagePrepTimeout);

    void preloadAndDecodeImage(INTRO_BACKGROUND_IMAGE_SRC).then((status) => {
      if (cancelled || !mountedRef.current) return;
      window.clearTimeout(timeoutId);
      setIntroImageStatus(status);
    });

    return () => {
      cancelled = true;
      window.clearTimeout(timeoutId);
    };
  }, [active, isSystemTheme, preloadIntroImage, systemTimings.imagePrepTimeout]);

  // Rastrear montaje real del componente
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // Secuencia determinista de entrada (logo -> pausa negra -> preparación de destino)
  useEffect(() => {
    if (!active || completedRef.current || exitStartedRef.current) return;

    let cancelled = false;
    const timers: number[] = [];
    const rafs: number[] = [];

    const scheduleTimeout = (fn: () => void, ms: number) => {
      const id = window.setTimeout(() => {
        if (cancelled || !mountedRef.current) return;
        fn();
      }, ms);
      timers.push(id);
      return id;
    };

    const scheduleFrame = (fn: () => void) => {
      if (typeof window.requestAnimationFrame === 'function') {
        const id = window.requestAnimationFrame(() => {
          if (cancelled || !mountedRef.current) return;
          fn();
        });
        rafs.push(id);
        return;
      }
      scheduleTimeout(fn, 0);
    };

    // Caso 1: Skip de logo (Recorridos B y C en Staging; login/recuperación mismo día en Producción)
    if (skipWelcomeSequence) {
      if (imageRevealStartedRef.current) return;
      logoSequenceDoneRef.current = true;
      setLogoVisible(false);

      if (!isSystemTheme) {
        setCurtainOpaque(true);
        setWhiteBeforeImageElapsed(true);
        setPhaseSafe('white_before_image');
        return;
      }

      if (initialCurtainFadeIn) {
        // Recorrido C desde Welcome: fade-in cortina negra (300 ms) -> pausa negra (250 ms)
        setPhaseSafe('gift_to_white');
        setCurtainDurationMs(cssScreenFadeInMs);
        setCurtainOpaque(false);
        scheduleFrame(() => {
          setCurtainOpaque(true);
        });
        scheduleTimeout(() => {
          setPhaseSafe('white_before_image');
          scheduleTimeout(() => {
            setWhiteBeforeImageElapsed(true);
          }, effBlackPauseMs);
        }, effScreenFadeInMs);
      } else {
        // Recorrido B (login posterior): cortina negra opaca + pausa negra (250 ms)
        setCurtainDurationMs(0);
        setCurtainOpaque(true);
        setPhaseSafe('white_before_image');
        scheduleTimeout(() => {
          setWhiteBeforeImageElapsed(true);
        }, effBlackPauseMs);
      }

      return () => {
        cancelled = true;
        for (const id of timers) window.clearTimeout(id);
        for (const id of rafs) {
          if (typeof window.cancelAnimationFrame === 'function') {
            window.cancelAnimationFrame(id);
          }
        }
      };
    }

    if (logoSequenceDoneRef.current) {
      return;
    }

    // Caso 2: Continuidad directa desde el splash nativo (Staging negro / Producción verde)
    if (isSystemTheme && startWithOpaqueCurtain) {
      setCurtainDurationMs(0);
      setCurtainOpaque(true);
      setLogoDurationMs(0);
      setLogoVisible(true);
      setPhaseSafe('logo_hold');

      // Esperar decodificación del logo antes de iniciar el conteo de exposición (3000 ms / 600 ms reload)
      if (!centerLogoReady) {
        return;
      }

      const startBlackPause = () => {
        if (cancelled || !mountedRef.current || logoFadeDoneRef.current) return;
        logoFadeDoneRef.current = true;
        finishLogoFadeRef.current = null;
        notifyLogoSequenceComplete();
        setPhaseSafe('white_before_image');
        scheduleTimeout(() => {
          setWhiteBeforeImageElapsed(true);
        }, effBlackPauseMs);
      };

      scheduleFrame(() => {
        scheduleTimeout(() => {
          finishLogoFadeRef.current = startBlackPause;
          setPhaseSafe('logo_to_white');
          setLogoDurationMs(cssLogoFadeOutMs);
          setLogoVisible(false);
          scheduleTimeout(startBlackPause, effLogoFadeOutMs);
        }, effLogoHoldMs);
      });

      return () => {
        cancelled = true;
        finishLogoFadeRef.current = null;
        for (const id of timers) window.clearTimeout(id);
        for (const id of rafs) {
          if (typeof window.cancelAnimationFrame === 'function') {
            window.cancelAnimationFrame(id);
          }
        }
      };
    }

    // Caso 3: Secuencia clásica de Producción (`theme="white"`) o Welcome sin skip
    let elapsed = 0;

    setPhaseSafe('gift_to_white');
    setCurtainDurationMs(TRANSITION_TIMINGS_MS.giftToWhite);
    setLogoVisible(false);
    if (startWithOpaqueCurtain) {
      setCurtainOpaque(true);
    } else {
      setCurtainOpaque(false);
      scheduleFrame(() => {
        setCurtainOpaque(true);
      });
    }

    elapsed = TRANSITION_TIMINGS_MS.giftToWhite;

    scheduleTimeout(() => {
      setPhaseSafe('white_before_logo');
    }, elapsed);
    elapsed += TRANSITION_TIMINGS_MS.whiteBeforeLogo;

    scheduleTimeout(() => {
      setPhaseSafe('white_to_logo');
      setLogoDurationMs(TRANSITION_TIMINGS_MS.whiteToLogo);
      setLogoVisible(true);
    }, elapsed);
    elapsed += TRANSITION_TIMINGS_MS.whiteToLogo;

    scheduleTimeout(() => {
      setPhaseSafe('logo_hold');
    }, elapsed);
    elapsed += TRANSITION_TIMINGS_MS.logoHold;

    scheduleTimeout(() => {
      setPhaseSafe('logo_to_white');
      setLogoDurationMs(TRANSITION_TIMINGS_MS.logoToWhite);
      setLogoVisible(false);
    }, elapsed);
    elapsed += TRANSITION_TIMINGS_MS.logoToWhite;

    scheduleTimeout(() => {
      notifyLogoSequenceComplete();
      setPhaseSafe('white_before_image');

      scheduleTimeout(() => {
        setWhiteBeforeImageElapsed(true);
      }, TRANSITION_TIMINGS_MS.whiteBeforeImage);
    }, elapsed);

    return () => {
      cancelled = true;
      for (const id of timers) window.clearTimeout(id);
      for (const id of rafs) {
        if (typeof window.cancelAnimationFrame === 'function') {
          window.cancelAnimationFrame(id);
        }
      }
    };
  }, [
    active,
    centerLogoReady,
    cssLogoFadeOutMs,
    cssScreenFadeInMs,
    effBlackPauseMs,
    effLogoFadeOutMs,
    effLogoHoldMs,
    effScreenFadeInMs,
    initialCurtainFadeIn,
    isSystemTheme,
    notifyLogoSequenceComplete,
    setPhaseSafe,
    skipWelcomeSequence,
    startWithOpaqueCurtain,
  ]);

  // Resguardo de preparación de imagen (4 s) durante la pausa previa cuando se espera mostrar la imagen
  useEffect(() => {
    if (
      !active ||
      !whiteBeforeImageElapsed ||
      phase !== 'white_before_image' ||
      holdBeforeDecision ||
      !showLoadingImage ||
      imageRevealStartedRef.current ||
      imageStatus !== 'loading'
    ) {
      return;
    }

    let cancelled = false;
    const id = window.setTimeout(() => {
      if (cancelled || !mountedRef.current || imageRevealStartedRef.current) return;
      if (imageStatusRef.current !== 'ready') {
        imageStatusRef.current = 'failed';
        setImageStatus('failed');
        setHasLeftWhiteBeforeImage(true);
      }
    }, TRANSITION_TIMINGS_MS.imagePrepTimeout);

    return () => {
      cancelled = true;
      window.clearTimeout(id);
    };
  }, [active, holdBeforeDecision, imageStatus, phase, showLoadingImage, whiteBeforeImageElapsed]);

  // Decisión al salir de la pausa previa (hacia imagen de carga o hacia intro/login)
  useEffect(() => {
    if (
      !active ||
      !whiteBeforeImageElapsed ||
      phase !== 'white_before_image' ||
      exitStartedRef.current ||
      completedRef.current ||
      imageRevealStartedRef.current
    ) {
      return;
    }

    if (holdBeforeDecision) {
      return;
    }

    if (!showLoadingImage) {
      // En Staging/Producción (Recorrido A), esperar a que la imagen de intro esté precargada/decodificada antes del fade-in
      if (isSystemTheme && preloadIntroImage && introImageStatus === 'loading') {
        return;
      }
      setSkippedToExit(true);
      setHasLeftWhiteBeforeImage(true);
      return;
    }

    if (imageStatus === 'failed') {
      setHasLeftWhiteBeforeImage(true);
      return;
    }

    if (imageStatus === 'ready') {
      imageRevealStartedRef.current = true;
      setHasLeftWhiteBeforeImage(true);
      setImageRevealRequested(true);
      setPhaseSafe('white_to_image');
      if (isSystemTheme) {
        // Composición completa de carga (imagen + degradados + logo + «Cargando...» + puntos) hace fade-in unificado
        setCurtainDurationMs(0);
        setCurtainOpaque(false);
        setCompositionFadeMs(0);
        setCompositionOpacity(0);
      } else {
        setCurtainDurationMs(TRANSITION_TIMINGS_MS.whiteToImage);
      }
      if (minLoadingCountFrom === 'reveal_start') {
        setMinTimerArmed(true);
      }
    }
  }, [
    active,
    holdBeforeDecision,
    imageStatus,
    introImageStatus,
    isSystemTheme,
    minLoadingCountFrom,
    phase,
    preloadIntroImage,
    setPhaseSafe,
    showLoadingImage,
    whiteBeforeImageElapsed,
  ]);

  // Etapa de revelación (fade-in unificado 300 ms en Staging, o disolución de cortina en Producción)
  useEffect(() => {
    if (!active || !imageRevealRequested) {
      return;
    }

    let cancelled = false;
    let rafId: number | null = null;
    let timerId: number | null = null;

    const completeReveal = () => {
      if (cancelled || !mountedRef.current || revealFadeDoneRef.current) return;
      revealFadeDoneRef.current = true;
      finishRevealFadeRef.current = null;
      if (!exitStartedRef.current && !completedRef.current) {
        setPhaseSafe('loading_visible');
      }
      if (minLoadingCountFrom === 'fully_visible') {
        setMinTimerArmed(true);
      }
    };

    finishRevealFadeRef.current = completeReveal;

    const startReveal = () => {
      if (cancelled || !mountedRef.current) return;
      if (isSystemTheme) {
        setCompositionFadeMs(cssScreenFadeInMs);
        setCompositionOpacity(1);
      } else {
        setCurtainOpaque(false);
      }
    };

    if (typeof window.requestAnimationFrame === 'function') {
      rafId = window.requestAnimationFrame(startReveal);
    } else {
      timerId = window.setTimeout(startReveal, 0);
    }

    const visibleTimerId = window.setTimeout(completeReveal, effScreenFadeInMs);

    return () => {
      cancelled = true;
      finishRevealFadeRef.current = null;
      if (rafId !== null && typeof window.cancelAnimationFrame === 'function') {
        window.cancelAnimationFrame(rafId);
      }
      if (timerId !== null) {
        window.clearTimeout(timerId);
      }
      window.clearTimeout(visibleTimerId);
    };
  }, [
    active,
    cssScreenFadeInMs,
    effScreenFadeInMs,
    imageRevealRequested,
    isSystemTheme,
    minLoadingCountFrom,
    setPhaseSafe,
  ]);

  // Temporizador dedicado de permanencia mínima de la imagen (6 s en Staging/onboarding, 1,5 s en reload/Producción diaria)
  useEffect(() => {
    if (!active || !minTimerArmed || minLoadingElapsed) {
      return;
    }

    let cancelled = false;
    const id = window.setTimeout(() => {
      if (cancelled || !mountedRef.current) return;
      setMinLoadingElapsed(true);
    }, minLoadingPresentationMs);

    return () => {
      cancelled = true;
      window.clearTimeout(id);
    };
  }, [active, minLoadingElapsed, minLoadingPresentationMs, minTimerArmed]);

  // Finalización sincronizada
  useEffect(() => {
    if (!active || exitStartedRef.current || completedRef.current) return;

    const introReady = !isSystemTheme || !preloadIntroImage || introImageStatus !== 'loading';
    const readyToExit =
      (skippedToExit && isDashboardReady && introReady) ||
      (whiteBeforeImageElapsed && !holdBeforeDecision && !showLoadingImage && isDashboardReady && introReady) ||
      shouldFinishTransition({
        isDashboardReady,
        minLoadingElapsed,
        imageFailed: imageStatus === 'failed',
        hasLeftWhiteBeforeImage,
      });

    if (readyToExit) {
      exitStartedRef.current = true;
      setPhaseSafe('exiting');
      setOverlayExiting(true);
    }
  }, [
    active,
    hasLeftWhiteBeforeImage,
    holdBeforeDecision,
    imageStatus,
    introImageStatus,
    isSystemTheme,
    isDashboardReady,
    minLoadingElapsed,
    preloadIntroImage,
    setPhaseSafe,
    showLoadingImage,
    skippedToExit,
    whiteBeforeImageElapsed,
  ]);

  // Temporizador + transitionend para el fade-out completo (300 ms)
  useEffect(() => {
    if (!active || !overlayExiting || completedRef.current) {
      return;
    }

    let cancelled = false;
    const finishExit = () => {
      if (cancelled || !mountedRef.current || exitDoneRef.current || completedRef.current) return;
      exitDoneRef.current = true;
      completedRef.current = true;
      finishExitFadeRef.current = null;
      setPhaseSafe('done');
      onCompleteRef.current();
    };

    finishExitFadeRef.current = finishExit;
    const id = window.setTimeout(finishExit, effExitFadeMs);

    return () => {
      cancelled = true;
      finishExitFadeRef.current = null;
      window.clearTimeout(id);
    };
  }, [active, effExitFadeMs, overlayExiting, setPhaseSafe]);

  const handleLogoTransitionEnd = useCallback((e: React.TransitionEvent<HTMLElement>) => {
    if (e.target !== e.currentTarget || e.propertyName !== 'opacity') return;
    finishLogoFadeRef.current?.();
  }, []);

  const handleCompositionTransitionEnd = useCallback((e: React.TransitionEvent<HTMLDivElement>) => {
    if (e.target !== e.currentTarget || e.propertyName !== 'opacity') return;
    finishRevealFadeRef.current?.();
  }, []);

  const handleRootTransitionEnd = useCallback((e: React.TransitionEvent<HTMLDivElement>) => {
    if (e.target !== e.currentTarget || e.propertyName !== 'opacity') return;
    finishExitFadeRef.current?.();
  }, []);

  const imageFailed = imageStatus === 'failed';

  const showImageLayer =
    active &&
    showLoadingImage &&
    (phase === 'white_to_image' || phase === 'loading_visible' || phase === 'exiting') &&
    !imageFailed;

  const showFallbackLoadingOnWhite =
    active &&
    showLoadingImage &&
    imageFailed &&
    hasLeftWhiteBeforeImage &&
    !isDashboardReady;

  const shouldMountPreloadLayer = preloadImage || active;

  return (
    <div
      ref={rootWrapperRef}
      onTransitionEnd={handleRootTransitionEnd}
      className={
        active && phase !== 'idle'
          ? `fixed ${isSystemTheme ? '-inset-[2px]' : 'inset-0'} ${zIndexClassName} will-change-[opacity]`
          : undefined
      }
      style={
        active && phase !== 'idle'
          ? {
              opacity: overlayExiting ? 0 : 1,
              transition: overlayExiting ? `opacity ${cssExitFadeMs}ms ease-in-out` : undefined,
            }
          : undefined
      }
    >
      {/* Precarga temprana de la imagen desde el montaje */}
      {shouldMountPreloadLayer && (
        <TransitionLoadingImageOverlay
          imageRef={imageRef}
          isVisible={showImageLayer}
          showChrome={showImageLayer}
          backgroundColor={curtainColor}
          theme={theme}
          unifiedFade={isSystemTheme}
          compositionOpacity={isSystemTheme ? compositionOpacity : undefined}
          fadeDurationMs={isSystemTheme ? compositionFadeMs : 0}
          onCompositionTransitionEnd={isSystemTheme ? handleCompositionTransitionEnd : undefined}
          onImageLoad={handleImageLoad}
          onImageError={handleImageError}
        />
      )}

      {active && phase !== 'idle' && (
        <div
          data-onboarding-transition="true"
          data-transition-phase={phase}
          data-transition-theme={theme}
          className={`fixed ${isSystemTheme ? '-inset-[2px]' : 'inset-0'} z-[130] pointer-events-auto select-none font-['Source_Sans_3',system-ui,sans-serif]`}
        >
          {/* Cortina pura (#000000 en Staging, #019F38 en Producción, #FFFFFF legacy) */}
          <div
            data-transition-curtain={isBlackTheme ? 'black' : isGreenTheme ? 'green' : 'white'}
            className={`absolute inset-0 will-change-[opacity] ${
              isBlackTheme ? 'bg-black' : isGreenTheme ? 'bg-[#019F38]' : 'bg-white'
            }`}
            style={{
              backgroundColor: curtainColor,
              opacity: curtainOpaque ? 1 : 0,
              transition:
                curtainDurationMs > 0 ? `opacity ${curtainDurationMs}ms ease-in-out` : undefined,
              pointerEvents: curtainOpaque ? 'auto' : 'none',
            }}
          />

          {/* Logo grande centrado (Staging: negro; Producción: verde institucional 1798672253604_c12a3399.jpg) */}
          {!skipWelcomeSequence && (
            <div className="pointer-events-none absolute inset-0 flex items-center justify-center">
              {logoFailed ? (
                <span
                  data-transition-center-logo={
                    isBlackTheme ? 'staging-black' : isGreenTheme ? 'prod-green' : 'green'
                  }
                  onTransitionEnd={isSystemTheme ? handleLogoTransitionEnd : undefined}
                  className="text-[40px] font-bold tracking-tight leading-none will-change-[opacity]"
                  style={{
                    color: isSystemTheme ? '#FFFFFF' : '#019f3a',
                    opacity: logoVisible ? 1 : 0,
                    transition:
                      logoDurationMs > 0 ? `opacity ${logoDurationMs}ms ease-in-out` : undefined,
                  }}
                >
                  Jogo
                </span>
              ) : (
                <img
                  ref={centerLogoRef}
                  src={effectiveCenterLogoSrc}
                  onLoad={isSystemTheme ? handleCenterLogoLoad : undefined}
                  onTransitionEnd={isSystemTheme ? handleLogoTransitionEnd : undefined}
                  onError={(e) => {
                    if (isSystemTheme) {
                      setLogoFailed(true);
                      setCenterLogoReady(true);
                      return;
                    }
                    const target = e.currentTarget;
                    if (!target.src.includes('Logo-jogo-blanco.jpg')) {
                      target.src = ONBOARDING_LOGO_GREEN_FALLBACK_SRC;
                    } else {
                      setLogoFailed(true);
                    }
                  }}
                  alt="Jogo"
                  loading="eager"
                  decoding={isSystemTheme ? 'sync' : 'async'}
                  draggable={false}
                  referrerPolicy="no-referrer"
                  data-transition-center-logo={
                    isBlackTheme ? 'staging-black' : isGreenTheme ? 'prod-green' : 'green'
                  }
                  className={
                    isSystemTheme
                      ? 'w-[192px] h-[192px] max-w-[60vw] max-h-[60vw] object-contain will-change-[opacity]'
                      : 'w-[clamp(146px,40vw,182px)] h-auto object-contain will-change-[opacity]'
                  }
                  style={{
                    opacity: logoVisible ? 1 : 0,
                    transition:
                      logoDurationMs > 0 ? `opacity ${logoDurationMs}ms ease-in-out` : undefined,
                  }}
                />
              )}
            </div>
          )}

          {/* Si la imagen falla y el dashboard aún no terminó de cargar, mantener pantalla limpia con Cargando... */}
          {showFallbackLoadingOnWhite && (
            <div className="pointer-events-none absolute inset-x-0 bottom-0 flex justify-center pb-[calc(env(safe-area-inset-bottom)+clamp(22px,3.8dvh,34px))]">
              <LoadingEllipsisText tone={isSystemTheme ? 'light' : 'dark'} />
            </div>
          )}

          {/* Contenido opcional de recuperación sobre la pantalla de espera (p. ej. timeout de auth bootstrap) */}
          {whiteScreenFallback && curtainOpaque && (
            <div className="absolute inset-0 z-20 flex flex-col items-center justify-center px-6 text-center">
              {whiteScreenFallback}
            </div>
          )}
        </div>
      )}
    </div>
  );
};
