import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  ONBOARDING_LOGO_GREEN_FALLBACK_SRC,
  ONBOARDING_LOGO_GREEN_SRC,
  shouldFinishTransition,
  TRANSITION_TIMINGS_MS,
  type TransitionPhase,
} from '../../lib/onboardingTransition';
import { useOnboardingTransitionVideo } from './useOnboardingTransitionVideo';
import { TransitionVideoOverlay } from './TransitionVideoOverlay';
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
}

/**
 * Orquesta la transición final del onboarding en el orden exacto:
 * 1. Pantalla del regalo -> blanco (0,3 s fade)
 * 2. Pantalla blanca pura (0,2 s)
 * 3. Blanco -> logo grande de Jogo (0,3 s fade)
 * 4. Logo visible sobre blanco (0,6 s)
 * 5. Logo -> blanco (0,3 s fade)
 * 6. Segunda pantalla blanca pura (0,2 s, o hasta que el video esté listo en t = 0,8 s)
 * 7. Blanco -> video silencioso en loop + degradados + logo blanco + «Cargando...» (0,3 s fade)
 * 8. Presentación mínima de ~6 s sincronizada con la preparación real del dashboard.
 *
 * Precarga el video desde el montaje (mientras el usuario lee las diapositivas de bienvenida).
 */
export const OnboardingTransitionOverlay: React.FC<OnboardingTransitionOverlayProps> = ({
  active,
  isDashboardReady,
  onComplete,
  onPhaseChange,
}) => {
  const shouldFinishAtBoundaryRef = useRef(false);
  const completedCyclesRef = useRef(0);
  const isDashboardReadyRef = useRef(isDashboardReady);
  const minVideoElapsedRef = useRef(false);
  const finishOnceRef = useRef<() => void>(() => {});

  const handleCycleComplete = useCallback((nextCycles: number) => {
    completedCyclesRef.current = nextCycles;
    if (
      shouldFinishTransition({
        isDashboardReady: isDashboardReadyRef.current,
        minVideoElapsed: minVideoElapsedRef.current,
        videoFailed: false,
        hasLeftWhiteBeforeVideo: true,
        completedCycles: nextCycles,
        isAtCycleBoundary: true,
      })
    ) {
      finishOnceRef.current();
    }
  }, []);

  const {
    videoRef,
    canvasRef,
    status: videoStatus,
    direction,
    showReverseCanvas,
    completedCycles,
    startPlayback,
    markFailed,
  } = useOnboardingTransitionVideo({
    shouldFinishAtBoundaryRef,
    onCycleComplete: handleCycleComplete,
  });

  const [phase, setPhase] = useState<TransitionPhase>('idle');
  const [curtainOpaque, setCurtainOpaque] = useState(false);
  const [curtainDurationMs, setCurtainDurationMs] = useState<number>(
    TRANSITION_TIMINGS_MS.giftToWhite
  );
  const [logoVisible, setLogoVisible] = useState(false);
  const [logoDurationMs, setLogoDurationMs] = useState<number>(
    TRANSITION_TIMINGS_MS.whiteToLogo
  );
  const [logoFailed, setLogoFailed] = useState(false);
  const [minVideoElapsed, setMinVideoElapsed] = useState(false);
  const [whiteBeforeVideoElapsed, setWhiteBeforeVideoElapsed] = useState(false);
  const [hasLeftWhiteBeforeVideo, setHasLeftWhiteBeforeVideo] = useState(false);
  const [videoFailed, setVideoFailed] = useState(false);

  const mountedRef = useRef(true);
  const startedRef = useRef(false);
  const completedRef = useRef(false);
  const videoRevealStartedRef = useRef(false);
  const timersRef = useRef<number[]>([]);
  const rafsRef = useRef<number[]>([]);
  const videoStatusRef = useRef(videoStatus);
  const onCompleteRef = useRef(onComplete);
  const onPhaseChangeRef = useRef(onPhaseChange);

  videoStatusRef.current = videoStatus;
  onCompleteRef.current = onComplete;
  onPhaseChangeRef.current = onPhaseChange;
  isDashboardReadyRef.current = isDashboardReady;
  minVideoElapsedRef.current = minVideoElapsed;
  shouldFinishAtBoundaryRef.current = Boolean(isDashboardReady && minVideoElapsed);

  const setPhaseSafe = useCallback((next: TransitionPhase) => {
    if (!mountedRef.current) return;
    setPhase(next);
    onPhaseChangeRef.current?.(next);
  }, []);

  const clearScheduled = useCallback(() => {
    for (const id of timersRef.current) {
      window.clearTimeout(id);
    }
    timersRef.current = [];
    for (const id of rafsRef.current) {
      if (typeof window.cancelAnimationFrame === 'function') {
        window.cancelAnimationFrame(id);
      }
    }
    rafsRef.current = [];
  }, []);

  const scheduleTimeout = useCallback((fn: () => void, ms: number) => {
    const id = window.setTimeout(() => {
      if (!mountedRef.current) return;
      fn();
    }, ms);
    timersRef.current.push(id);
    return id;
  }, []);

  const scheduleFrame = useCallback((fn: () => void) => {
    if (typeof window.requestAnimationFrame === 'function') {
      const id = window.requestAnimationFrame(() => {
        if (!mountedRef.current) return;
        fn();
      });
      rafsRef.current.push(id);
      return;
    }
    scheduleTimeout(fn, 0);
  }, [scheduleTimeout]);

  const finishOnce = useCallback(() => {
    if (!mountedRef.current || completedRef.current) return;
    completedRef.current = true;
    clearScheduled();
    setPhaseSafe('done');
    onCompleteRef.current();
  }, [clearScheduled, setPhaseSafe]);

  finishOnceRef.current = finishOnce;

  const handleMediaError = useCallback(() => {
    markFailed();
    if (!mountedRef.current) return;
    setVideoFailed(true);
    setHasLeftWhiteBeforeVideo(true);
  }, [markFailed]);

  const revealVideoOrFallback = useCallback(async () => {
    if (!mountedRef.current || videoRevealStartedRef.current) return;
    videoRevealStartedRef.current = true;

    const ok = await startPlayback();
    if (!mountedRef.current) return;

    if (!ok) {
      setVideoFailed(true);
      setHasLeftWhiteBeforeVideo(true);
      return;
    }

    // Etapa 7: Blanco -> video (0,3 s fade) + inicio del conteo mínimo de ~6 s
    setHasLeftWhiteBeforeVideo(true);
    setPhaseSafe('white_to_video');
    setCurtainDurationMs(TRANSITION_TIMINGS_MS.whiteToVideo);
    scheduleFrame(() => {
      setCurtainOpaque(false);
    });

    // Cumplimiento de los ~6 s de presentación inicial del video
    scheduleTimeout(() => {
      setMinVideoElapsed(true);
    }, TRANSITION_TIMINGS_MS.minVideoPresentation);

    // Etapa 8: video en loop hasta que minVideoElapsed y isDashboardReady sean verdaderos
    scheduleTimeout(() => {
      setPhaseSafe('video_playing');
    }, TRANSITION_TIMINGS_MS.whiteToVideo);
  }, [scheduleFrame, scheduleTimeout, setPhaseSafe, startPlayback]);

  // Limpieza total al desmontarse
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      clearScheduled();
    };
  }, [clearScheduled]);

  // Secuencia determinista de las etapas 1 a 6 (se ejecuta una única vez por activación)
  useEffect(() => {
    if (!active || startedRef.current) return;
    startedRef.current = true;

    // Etapa 1: Pantalla del regalo -> blanco (0,3 s fade)
    setPhaseSafe('gift_to_white');
    setCurtainDurationMs(TRANSITION_TIMINGS_MS.giftToWhite);
    setCurtainOpaque(false);
    scheduleFrame(() => {
      setCurtainOpaque(true);
    });

    let elapsed = TRANSITION_TIMINGS_MS.giftToWhite;

    // Etapa 2: Pantalla blanca pura (0,2 s)
    scheduleTimeout(() => {
      setPhaseSafe('white_before_logo');
    }, elapsed);
    elapsed += TRANSITION_TIMINGS_MS.whiteBeforeLogo;

    // Etapa 3: Blanco -> logo de Jogo (0,3 s fade)
    scheduleTimeout(() => {
      setPhaseSafe('white_to_logo');
      setLogoDurationMs(TRANSITION_TIMINGS_MS.whiteToLogo);
      setLogoVisible(true);
    }, elapsed);
    elapsed += TRANSITION_TIMINGS_MS.whiteToLogo;

    // Etapa 4: Logo visible sobre blanco (0,6 s)
    scheduleTimeout(() => {
      setPhaseSafe('logo_hold');
    }, elapsed);
    elapsed += TRANSITION_TIMINGS_MS.logoHold;

    // Etapa 5: Logo -> blanco (0,3 s fade)
    scheduleTimeout(() => {
      setPhaseSafe('logo_to_white');
      setLogoDurationMs(TRANSITION_TIMINGS_MS.logoToWhite);
      setLogoVisible(false);
    }, elapsed);
    elapsed += TRANSITION_TIMINGS_MS.logoToWhite;

    // Etapa 6: Segunda pantalla blanca pura (0,2 s mínimo antes del video)
    scheduleTimeout(() => {
      setPhaseSafe('white_before_video');

      // Sub-temporizador para completar los 0,2 s mínimos de pantalla blanca antes de pasar al video
      scheduleTimeout(() => {
        setWhiteBeforeVideoElapsed(true);
        if (videoStatusRef.current === 'ready') {
          void revealVideoOrFallback();
        } else if (videoStatusRef.current === 'failed') {
          setVideoFailed(true);
          setHasLeftWhiteBeforeVideo(true);
        } else {
          // Resguardo para evitar quedar bloqueados indefinidamente si el video nunca termina de cargar
          scheduleTimeout(() => {
            if (videoRevealStartedRef.current) return;
            if (videoStatusRef.current === 'ready') {
              void revealVideoOrFallback();
            } else {
              setVideoFailed(true);
              setHasLeftWhiteBeforeVideo(true);
            }
          }, TRANSITION_TIMINGS_MS.videoPrepTimeout);
        }
      }, TRANSITION_TIMINGS_MS.whiteBeforeVideo);
    }, elapsed);
  }, [active, revealVideoOrFallback, scheduleFrame, scheduleTimeout, setPhaseSafe]);

  // Si ya cumplimos los 0,2 s mínimos de la etapa 6 y el video termina de prepararse en t = 0,8 s, revelar enseguida
  useEffect(() => {
    if (
      !active ||
      !whiteBeforeVideoElapsed ||
      phase !== 'white_before_video' ||
      videoRevealStartedRef.current
    ) {
      return;
    }
    if (videoStatus === 'ready') {
      void revealVideoOrFallback();
    } else if (videoStatus === 'failed') {
      setVideoFailed(true);
      setHasLeftWhiteBeforeVideo(true);
    }
  }, [active, phase, revealVideoOrFallback, videoStatus, whiteBeforeVideoElapsed]);

  // Finalización sincronizada:
  // - En reproducción normal, el cierre ocurre estrictamente en handleCycleComplete (límite 0,8 s tras ciclo completo).
  // - Ante fallo de video, permite salir apenas el dashboard esté listo para no bloquear al usuario.
  useEffect(() => {
    if (!active || completedRef.current) return;
    if (
      videoFailed &&
      shouldFinishTransition({
        isDashboardReady,
        minVideoElapsed,
        videoFailed,
        hasLeftWhiteBeforeVideo,
      })
    ) {
      finishOnce();
    }
  }, [
    active,
    finishOnce,
    hasLeftWhiteBeforeVideo,
    isDashboardReady,
    minVideoElapsed,
    videoFailed,
  ]);

  const showVideoLayer =
    active &&
    (phase === 'white_to_video' || phase === 'video_playing') &&
    !videoFailed;

  const showFallbackLoadingOnWhite =
    active &&
    videoFailed &&
    hasLeftWhiteBeforeVideo &&
    !isDashboardReady;

  return (
    <>
      {/* Precarga temprana del video desde el montaje de la pantalla de bienvenida */}
      <TransitionVideoOverlay
        videoRef={videoRef}
        canvasRef={canvasRef}
        showReverseCanvas={showReverseCanvas}
        isVisible={showVideoLayer}
        showChrome={showVideoLayer}
        onMediaError={handleMediaError}
      />

      {active && phase !== 'idle' && (
        <div
          data-onboarding-transition="true"
          data-transition-phase={phase}
          data-transition-direction={direction}
          data-transition-cycles={completedCycles}
          className="fixed inset-0 z-[130] pointer-events-auto select-none font-['Source_Sans_3',system-ui,sans-serif]"
        >
          {/* Cortina blanca pura que controla las disoluciones regalo->blanco y blanco->video */}
          <div
            data-transition-curtain="white"
            className="absolute inset-0 bg-white will-change-[opacity]"
            style={{
              backgroundColor: '#FFFFFF',
              opacity: curtainOpaque ? 1 : 0,
              transition: `opacity ${curtainDurationMs}ms ease-in-out`,
              pointerEvents: curtainOpaque ? 'auto' : 'none',
            }}
          />

          {/* Logo grande centrado sobre blanco puro (etapas 3, 4 y 5) */}
          <div className="pointer-events-none absolute inset-0 flex items-center justify-center">
            {logoFailed ? (
              <span
                data-transition-center-logo="green"
                className="text-[40px] font-bold tracking-tight leading-none will-change-[opacity]"
                style={{
                  color: '#019f3a',
                  opacity: logoVisible ? 1 : 0,
                  transition: `opacity ${logoDurationMs}ms ease-in-out`,
                }}
              >
                Jogo
              </span>
            ) : (
              <img
                src={ONBOARDING_LOGO_GREEN_SRC}
                onError={(e) => {
                  const target = e.currentTarget;
                  if (!target.src.includes('Logo-jogo-blanco.jpg')) {
                    target.src = ONBOARDING_LOGO_GREEN_FALLBACK_SRC;
                  } else {
                    setLogoFailed(true);
                  }
                }}
                alt="Jogo"
                draggable={false}
                referrerPolicy="no-referrer"
                data-transition-center-logo="green"
                className="w-[clamp(146px,40vw,182px)] h-auto object-contain will-change-[opacity]"
                style={{
                  opacity: logoVisible ? 1 : 0,
                  transition: `opacity ${logoDurationMs}ms ease-in-out`,
                }}
              />
            )}
          </div>

          {/* Si el video falla y el dashboard aún no terminó de cargar, mantener pantalla blanca limpia con Cargando... */}
          {showFallbackLoadingOnWhite && (
            <div className="pointer-events-none absolute inset-x-0 bottom-0 flex justify-center pb-[calc(env(safe-area-inset-bottom)+clamp(22px,3.8dvh,34px))]">
              <LoadingEllipsisText />
            </div>
          )}
        </div>
      )}
    </>
  );
};
