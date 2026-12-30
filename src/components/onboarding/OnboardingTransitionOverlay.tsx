import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  ONBOARDING_LOGO_GREEN_FALLBACK_SRC,
  ONBOARDING_LOGO_GREEN_SRC,
  shouldFinishTransition,
  STAGING_ENTRY_LOGO_SRC,
  TRANSITION_TIMINGS_MS,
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
   * - `'fully_visible'` (entrada diaria): una vez cargada la imagen y completada la apertura de la cortina (`loading_visible`).
   */
  minLoadingCountFrom?: 'reveal_start' | 'fully_visible';
  /**
   * Indica si al finalizar el intervalo blanco posterior al logo corresponde mostrar la imagen de carga.
   * Por defecto `true` (comportamiento original del onboarding).
   */
  showLoadingImage?: boolean;
  /**
   * Si es `true`, omite la secuencia de cortina blanca + logo verde y pasa directo a la preparación/revelación
   * de la imagen de carga reutilizando la misma capa visual, precarga, timeout y salida de 300 ms.
   * Por defecto `false`.
   */
  skipWelcomeSequence?: boolean;
  /**
   * Si es `true`, la cortina blanca comienza opaca (para entradas en frío sin diapositiva previa debajo),
   * ejecutando igualmente los tiempos exactos originales antes y durante el logo verde.
   * Por defecto `false`.
   */
  startWithOpaqueCurtain?: boolean;
  /**
   * Si es `true` mientras se espera resolución inicial de sesión en el intervalo blanco posterior al logo,
   * mantiene la cortina blanca limpia sin salir ni revelar la imagen hasta que se defina el destino.
   */
  holdBeforeDecision?: boolean;
  /**
   * Se invoca una única vez al finalizar la secuencia del logo verde (antes de revelar la imagen o salir).
   */
  onLogoSequenceComplete?: () => void;
  /**
   * Permite controlar si se mantiene montada la precarga oculta cuando `active` es `false`.
   * Por defecto `true` (comportamiento original del onboarding).
   */
  preloadImage?: boolean;
  /**
   * Clase Tailwind de z-index del wrapper raíz cuando está activo.
   * Por defecto `z-[125]` (onboarding original).
   */
  zIndexClassName?: string;
  /**
   * Contenido opcional de recuperación sobre la pantalla blanca (p. ej. botón Reintentar ante timeout de auth).
   */
  whiteScreenFallback?: React.ReactNode;
  /** Tema visual de la cortina y del logo central. Default 'white' (Producción intacta). */
  theme?: 'white' | 'black';
  /** Recurso opcional para el logo central (en Staging 'black' usa 1798604196591_5fde1a77.jpg). */
  centerLogoSrc?: string;
}

/**
 * Orquesta la transición final del onboarding en el orden exacto:
 * 1. Pantalla del regalo -> blanco (0,3 s fade)
 * 2. Pantalla blanca pura (0,2 s)
 * 3. Blanco -> logo verde de Jogo (0,3 s fade)
 * 4. Logo visible sobre blanco (0,6 s)
 * 5. Logo -> blanco (0,3 s fade)
 * 6. Segunda pantalla blanca pura (0,2 s, o hasta que la imagen esté precargada)
 * 7. Blanco -> imagen estática + degradados + logo blanco + «Cargando...» (0,3 s fade)
 * 8. Presentación mínima de 6 s sincronizada con la preparación real del dashboard;
 *    al cumplirse ambas condiciones, cierra mediante una disolución suave (0,3 s).
 *
 * Precarga la imagen desde el montaje (mientras el usuario lee las diapositivas de bienvenida).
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
  holdBeforeDecision = false,
  onLogoSequenceComplete,
  preloadImage = true,
  zIndexClassName = 'z-[125]',
  whiteScreenFallback,
  theme = 'white',
  centerLogoSrc,
}) => {
  const isBlackTheme = theme === 'black';
  const curtainColor = isBlackTheme ? '#000000' : '#FFFFFF';
  const effectiveCenterLogoSrc =
    centerLogoSrc ?? (isBlackTheme ? STAGING_ENTRY_LOGO_SRC : ONBOARDING_LOGO_GREEN_SRC);
  const instantLogoOnMount =
    active && isBlackTheme && startWithOpaqueCurtain && !skipWelcomeSequence;
  const instantCurtainOnMount = active && isBlackTheme && skipWelcomeSequence;

  const [phase, setPhase] = useState<TransitionPhase>(() => {
    if (instantLogoOnMount) return 'logo_hold';
    if (instantCurtainOnMount) return 'white_before_image';
    return 'idle';
  });
  const [imageStatus, setImageStatus] = useState<TransitionImageStatus>('loading');
  const [curtainOpaque, setCurtainOpaque] = useState(() => instantLogoOnMount || instantCurtainOnMount);
  const [curtainDurationMs, setCurtainDurationMs] = useState<number>(() =>
    instantLogoOnMount || instantCurtainOnMount ? 0 : TRANSITION_TIMINGS_MS.giftToWhite
  );
  const [logoVisible, setLogoVisible] = useState(() => instantLogoOnMount);
  const [logoDurationMs, setLogoDurationMs] = useState<number>(() =>
    instantLogoOnMount ? 0 : TRANSITION_TIMINGS_MS.whiteToLogo
  );
  const [logoFailed, setLogoFailed] = useState(false);
  const [minLoadingElapsed, setMinLoadingElapsed] = useState(false);
  const [minTimerArmed, setMinTimerArmed] = useState(false);
  const [whiteBeforeImageElapsed, setWhiteBeforeImageElapsed] = useState(() => instantCurtainOnMount);
  const [hasLeftWhiteBeforeImage, setHasLeftWhiteBeforeImage] = useState(false);
  const [overlayExiting, setOverlayExiting] = useState(false);
  const [skippedToExit, setSkippedToExit] = useState(false);
  const [imageRevealRequested, setImageRevealRequested] = useState(false);

  const imageRef = useRef<HTMLImageElement | null>(null);
  const mountedRef = useRef(true);
  const logoSequenceDoneRef = useRef(false);
  const exitStartedRef = useRef(false);
  const completedRef = useRef(false);
  const imageRevealStartedRef = useRef(false);
  const imageStatusRef = useRef<TransitionImageStatus>('loading');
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
    imageStatusRef.current = 'ready';
    setImageStatus('ready');
  }, []);

  const handleImageError = useCallback(() => {
    if (!mountedRef.current) return;
    imageStatusRef.current = 'failed';
    setImageStatus('failed');
    if (showLoadingImage && !holdBeforeDecision) {
      setHasLeftWhiteBeforeImage(true);
    }
  }, [holdBeforeDecision, showLoadingImage]);

  // Reiniciar estado interno cuando una instancia persistente vuelve a inactiva (`active: false`)
  useEffect(() => {
    if (active) return;
    logoSequenceDoneRef.current = false;
    exitStartedRef.current = false;
    completedRef.current = false;
    imageRevealStartedRef.current = false;
    setPhase('idle');
    setCurtainOpaque(false);
    setCurtainDurationMs(isBlackTheme ? 0 : TRANSITION_TIMINGS_MS.giftToWhite);
    setLogoVisible(false);
    setLogoDurationMs(isBlackTheme ? 0 : TRANSITION_TIMINGS_MS.whiteToLogo);
    setMinLoadingElapsed(false);
    setMinTimerArmed(false);
    setWhiteBeforeImageElapsed(false);
    setHasLeftWhiteBeforeImage(false);
    setOverlayExiting(false);
    setSkippedToExit(false);
    setImageRevealRequested(false);
  }, [active, isBlackTheme]);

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

  // Rastrear montaje real del componente
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // Secuencia determinista de las etapas 1 a 6 (gestiona su propia limpieza para sobrevivir a React StrictMode)
  useEffect(() => {
    if (!active || completedRef.current || exitStartedRef.current) return;

    if (skipWelcomeSequence) {
      if (imageRevealStartedRef.current) return;
      logoSequenceDoneRef.current = true;
      setLogoVisible(false);
      if (isBlackTheme) {
        setCurtainDurationMs(0);
      }
      setCurtainOpaque(true);
      setWhiteBeforeImageElapsed(true);
      setPhaseSafe('white_before_image');
      return;
    }

    if (logoSequenceDoneRef.current) {
      return;
    }

    let cancelled = false;
    const timers: number[] = [];
    const rafs: number[] = [];

    const scheduleTimeout = (fn: () => void, ms: number) => {
      const id = window.setTimeout(() => {
        if (cancelled || !mountedRef.current) return;
        fn();
      }, ms);
      timers.push(id);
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

    let elapsed = 0;

    if (isBlackTheme && startWithOpaqueCurtain) {
      // Continuidad directa desde el splash nativo negro: fondo negro opaco y logo ya visible sin fade-in ni movimiento.
      setCurtainDurationMs(0);
      setCurtainOpaque(true);
      setLogoDurationMs(0);
      setLogoVisible(true);
      setPhaseSafe('logo_hold');
      elapsed = TRANSITION_TIMINGS_MS.logoHold;
    } else {
      // Etapa 1: Pantalla previa -> cortina (0,3 s fade; o ya opaca en entradas en frío sin diapositiva debajo)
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

      // Etapa 2: Pausa de cortina pura (0,2 s)
      scheduleTimeout(() => {
        setPhaseSafe('white_before_logo');
      }, elapsed);
      elapsed += TRANSITION_TIMINGS_MS.whiteBeforeLogo;

      // Etapa 3: Cortina -> logo de Jogo (0,3 s fade)
      scheduleTimeout(() => {
        setPhaseSafe('white_to_logo');
        setLogoDurationMs(TRANSITION_TIMINGS_MS.whiteToLogo);
        setLogoVisible(true);
      }, elapsed);
      elapsed += TRANSITION_TIMINGS_MS.whiteToLogo;

      // Etapa 4: Logo visible sobre cortina (0,6 s)
      scheduleTimeout(() => {
        setPhaseSafe('logo_hold');
      }, elapsed);
      elapsed += TRANSITION_TIMINGS_MS.logoHold;
    }

    // Etapa 5: Logo -> cortina pura (0,3 s fade)
    scheduleTimeout(() => {
      setPhaseSafe('logo_to_white');
      setLogoDurationMs(TRANSITION_TIMINGS_MS.logoToWhite);
      setLogoVisible(false);
    }, elapsed);
    elapsed += TRANSITION_TIMINGS_MS.logoToWhite;

    // Etapa 6: Segunda pausa de cortina pura (0,2 s mínimo antes de la imagen o destino de auth)
    scheduleTimeout(() => {
      notifyLogoSequenceComplete();
      setPhaseSafe('white_before_image');

      scheduleTimeout(() => {
        setWhiteBeforeImageElapsed(true);
      }, TRANSITION_TIMINGS_MS.whiteBeforeImage);
    }, elapsed);

    return () => {
      cancelled = true;
      for (const id of timers) {
        window.clearTimeout(id);
      }
      for (const id of rafs) {
        if (typeof window.cancelAnimationFrame === 'function') {
          window.cancelAnimationFrame(id);
        }
      }
    };
  }, [
    active,
    isBlackTheme,
    notifyLogoSequenceComplete,
    setPhaseSafe,
    skipWelcomeSequence,
    startWithOpaqueCurtain,
  ]);

  // Resguardo de preparación de imagen (4 s) durante la etapa 6 cuando se espera mostrar la imagen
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

  // Decisión al salir del intervalo blanco posterior al logo (etapa 6 -> etapa 7 o salida directa a login)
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
      setCurtainDurationMs(TRANSITION_TIMINGS_MS.whiteToImage);
      if (minLoadingCountFrom === 'reveal_start') {
        setMinTimerArmed(true);
      }
    }
  }, [
    active,
    holdBeforeDecision,
    imageStatus,
    minLoadingCountFrom,
    phase,
    setPhaseSafe,
    showLoadingImage,
    whiteBeforeImageElapsed,
  ]);

  // Etapa 7: disolución de la cortina blanca sobre la imagen ya cargada (0,3 s) y paso a `loading_visible`
  useEffect(() => {
    if (!active || !imageRevealRequested) {
      return;
    }

    let cancelled = false;
    let rafId: number | null = null;
    let timerId: number | null = null;

    if (typeof window.requestAnimationFrame === 'function') {
      rafId = window.requestAnimationFrame(() => {
        if (cancelled || !mountedRef.current) return;
        setCurtainOpaque(false);
      });
    } else {
      timerId = window.setTimeout(() => {
        if (cancelled || !mountedRef.current) return;
        setCurtainOpaque(false);
      }, 0);
    }

    const visibleTimerId = window.setTimeout(() => {
      if (cancelled || !mountedRef.current) return;
      if (!exitStartedRef.current && !completedRef.current) {
        setPhaseSafe('loading_visible');
      }
      if (minLoadingCountFrom === 'fully_visible') {
        setMinTimerArmed(true);
      }
    }, TRANSITION_TIMINGS_MS.whiteToImage);

    return () => {
      cancelled = true;
      if (rafId !== null && typeof window.cancelAnimationFrame === 'function') {
        window.cancelAnimationFrame(rafId);
      }
      if (timerId !== null) {
        window.clearTimeout(timerId);
      }
      window.clearTimeout(visibleTimerId);
    };
  }, [active, imageRevealRequested, minLoadingCountFrom, setPhaseSafe]);

  // Temporizador dedicado de permanencia mínima de la imagen (6 s en onboarding, 1,5 s en entrada diaria)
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

  // Finalización sincronizada: al cumplir permanencia mínima y estar listo el dashboard,
  // si la imagen falló y el dashboard ya está listo, o si no correspondía mostrar imagen (p. ej. login).
  useEffect(() => {
    if (!active || exitStartedRef.current || completedRef.current) return;

    const readyToExit =
      (skippedToExit && isDashboardReady) ||
      (whiteBeforeImageElapsed && !holdBeforeDecision && !showLoadingImage && isDashboardReady) ||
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
    isDashboardReady,
    minLoadingElapsed,
    setPhaseSafe,
    showLoadingImage,
    skippedToExit,
    whiteBeforeImageElapsed,
  ]);

  // Temporizador dedicado al cierre suave de salida (0,3 s), idempotente bajo React StrictMode
  useEffect(() => {
    if (!active || !overlayExiting || completedRef.current) {
      return;
    }

    let cancelled = false;
    const id = window.setTimeout(() => {
      if (cancelled || !mountedRef.current || completedRef.current) return;
      completedRef.current = true;
      setPhaseSafe('done');
      onCompleteRef.current();
    }, TRANSITION_TIMINGS_MS.exitFade);

    return () => {
      cancelled = true;
      window.clearTimeout(id);
    };
  }, [active, overlayExiting, setPhaseSafe]);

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
      className={
        active && phase !== 'idle'
          ? `fixed inset-0 ${zIndexClassName} will-change-[opacity]`
          : undefined
      }
      style={
        active && phase !== 'idle'
          ? {
              opacity: overlayExiting ? 0 : 1,
              transition: overlayExiting
                ? `opacity ${TRANSITION_TIMINGS_MS.exitFade}ms ease-in-out`
                : undefined,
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
          onImageLoad={handleImageLoad}
          onImageError={handleImageError}
        />
      )}

      {active && phase !== 'idle' && (
        <div
          data-onboarding-transition="true"
          data-transition-phase={phase}
          data-transition-theme={theme}
          className="fixed inset-0 z-[130] pointer-events-auto select-none font-['Source_Sans_3',system-ui,sans-serif]"
        >
          {/* Cortina pura (#000000 en Staging, #FFFFFF en Producción) que controla las disoluciones */}
          <div
            data-transition-curtain={isBlackTheme ? 'black' : 'white'}
            className={`absolute inset-0 will-change-[opacity] ${isBlackTheme ? 'bg-black' : 'bg-white'}`}
            style={{
              backgroundColor: curtainColor,
              opacity: curtainOpaque ? 1 : 0,
              transition:
                curtainDurationMs > 0 ? `opacity ${curtainDurationMs}ms ease-in-out` : undefined,
              pointerEvents: curtainOpaque ? 'auto' : 'none',
            }}
          />

          {/* Logo grande centrado (en Staging: 1798604196591_5fde1a77.jpg exacto sobre negro, sin zoom ni movimiento) */}
          {!skipWelcomeSequence && (
            <div className="pointer-events-none absolute inset-0 flex items-center justify-center">
              {logoFailed ? (
                <span
                  data-transition-center-logo={isBlackTheme ? 'staging-black' : 'green'}
                  className="text-[40px] font-bold tracking-tight leading-none will-change-[opacity]"
                  style={{
                    color: isBlackTheme ? '#FFFFFF' : '#019f3a',
                    opacity: logoVisible ? 1 : 0,
                    transition:
                      logoDurationMs > 0 ? `opacity ${logoDurationMs}ms ease-in-out` : undefined,
                  }}
                >
                  Jogo
                </span>
              ) : (
                <img
                  src={effectiveCenterLogoSrc}
                  onError={(e) => {
                    if (isBlackTheme) {
                      setLogoFailed(true);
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
                  decoding={isBlackTheme ? 'sync' : 'async'}
                  draggable={false}
                  referrerPolicy="no-referrer"
                  data-transition-center-logo={isBlackTheme ? 'staging-black' : 'green'}
                  className={
                    isBlackTheme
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
              <LoadingEllipsisText tone={isBlackTheme ? 'light' : 'dark'} />
            </div>
          )}

          {/* Contenido opcional de recuperación sobre la pantalla blanca (p. ej. timeout de auth bootstrap) */}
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
