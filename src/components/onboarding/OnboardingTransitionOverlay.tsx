import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  ONBOARDING_LOGO_GREEN_FALLBACK_SRC,
  ONBOARDING_LOGO_GREEN_SRC,
  shouldFinishTransition,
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
}) => {
  const [phase, setPhase] = useState<TransitionPhase>('idle');
  const [imageStatus, setImageStatus] = useState<TransitionImageStatus>('loading');
  const [curtainOpaque, setCurtainOpaque] = useState(false);
  const [curtainDurationMs, setCurtainDurationMs] = useState<number>(
    TRANSITION_TIMINGS_MS.giftToWhite
  );
  const [logoVisible, setLogoVisible] = useState(false);
  const [logoDurationMs, setLogoDurationMs] = useState<number>(
    TRANSITION_TIMINGS_MS.whiteToLogo
  );
  const [logoFailed, setLogoFailed] = useState(false);
  const [minLoadingElapsed, setMinLoadingElapsed] = useState(false);
  const [whiteBeforeImageElapsed, setWhiteBeforeImageElapsed] = useState(false);
  const [hasLeftWhiteBeforeImage, setHasLeftWhiteBeforeImage] = useState(false);
  const [overlayExiting, setOverlayExiting] = useState(false);

  const imageRef = useRef<HTMLImageElement | null>(null);
  const mountedRef = useRef(true);
  const startedRef = useRef(false);
  const exitingRef = useRef(false);
  const completedRef = useRef(false);
  const imageRevealStartedRef = useRef(false);
  const timersRef = useRef<number[]>([]);
  const rafsRef = useRef<number[]>([]);
  const imageStatusRef = useRef<TransitionImageStatus>('loading');
  const onCompleteRef = useRef(onComplete);
  const onPhaseChangeRef = useRef(onPhaseChange);

  imageStatusRef.current = imageStatus;
  onCompleteRef.current = onComplete;
  onPhaseChangeRef.current = onPhaseChange;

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

  const scheduleFrame = useCallback(
    (fn: () => void) => {
      if (typeof window.requestAnimationFrame === 'function') {
        const id = window.requestAnimationFrame(() => {
          if (!mountedRef.current) return;
          fn();
        });
        rafsRef.current.push(id);
        return;
      }
      scheduleTimeout(fn, 0);
    },
    [scheduleTimeout]
  );

  const handleImageLoad = useCallback(() => {
    if (!mountedRef.current) return;
    imageStatusRef.current = 'ready';
    setImageStatus('ready');
  }, []);

  const handleImageError = useCallback(() => {
    if (!mountedRef.current) return;
    imageStatusRef.current = 'failed';
    setImageStatus('failed');
    setHasLeftWhiteBeforeImage(true);
  }, []);

  // Detectar imágenes ya cacheadas al montar
  useEffect(() => {
    const img = imageRef.current;
    if (img && img.complete) {
      if (img.naturalWidth > 0) {
        handleImageLoad();
      } else {
        handleImageError();
      }
    }
  }, [handleImageError, handleImageLoad]);

  const finishWithFade = useCallback(() => {
    if (!mountedRef.current || exitingRef.current || completedRef.current) return;
    exitingRef.current = true;
    setPhaseSafe('exiting');
    setOverlayExiting(true);

    scheduleTimeout(() => {
      if (!mountedRef.current || completedRef.current) return;
      completedRef.current = true;
      clearScheduled();
      setPhaseSafe('done');
      onCompleteRef.current();
    }, TRANSITION_TIMINGS_MS.exitFade);
  }, [clearScheduled, scheduleTimeout, setPhaseSafe]);

  const revealImageOrFallback = useCallback(() => {
    if (!mountedRef.current || imageRevealStartedRef.current) return;
    imageRevealStartedRef.current = true;

    if (imageStatusRef.current === 'failed') {
      setHasLeftWhiteBeforeImage(true);
      return;
    }

    // Etapa 7: Blanco -> imagen estática (0,3 s fade) + inicio del conteo mínimo de 6 s
    setHasLeftWhiteBeforeImage(true);
    setPhaseSafe('white_to_image');
    setCurtainDurationMs(TRANSITION_TIMINGS_MS.whiteToImage);
    scheduleFrame(() => {
      setCurtainOpaque(false);
    });

    scheduleTimeout(() => {
      setMinLoadingElapsed(true);
    }, TRANSITION_TIMINGS_MS.minLoadingPresentation);

    scheduleTimeout(() => {
      if (!exitingRef.current && !completedRef.current) {
        setPhaseSafe('loading_visible');
      }
    }, TRANSITION_TIMINGS_MS.whiteToImage);
  }, [scheduleFrame, scheduleTimeout, setPhaseSafe]);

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

    // Etapa 6: Segunda pantalla blanca pura (0,2 s mínimo antes de la imagen)
    scheduleTimeout(() => {
      setPhaseSafe('white_before_image');

      scheduleTimeout(() => {
        setWhiteBeforeImageElapsed(true);
        if (imageStatusRef.current === 'ready') {
          revealImageOrFallback();
        } else if (imageStatusRef.current === 'failed') {
          setHasLeftWhiteBeforeImage(true);
        } else {
          // Resguardo para evitar bloquear indefinidamente si la imagen demora demasiado
          scheduleTimeout(() => {
            if (imageRevealStartedRef.current) return;
            if (imageStatusRef.current === 'ready') {
              revealImageOrFallback();
            } else {
              imageStatusRef.current = 'failed';
              setImageStatus('failed');
              setHasLeftWhiteBeforeImage(true);
            }
          }, TRANSITION_TIMINGS_MS.imagePrepTimeout);
        }
      }, TRANSITION_TIMINGS_MS.whiteBeforeImage);
    }, elapsed);
  }, [active, revealImageOrFallback, scheduleFrame, scheduleTimeout, setPhaseSafe]);

  // Si ya se cumplieron los 0,2 s de la etapa 6 y la imagen termina de precargar, revelar enseguida
  useEffect(() => {
    if (
      !active ||
      !whiteBeforeImageElapsed ||
      phase !== 'white_before_image' ||
      imageRevealStartedRef.current
    ) {
      return;
    }
    if (imageStatus === 'ready') {
      revealImageOrFallback();
    } else if (imageStatus === 'failed') {
      setHasLeftWhiteBeforeImage(true);
    }
  }, [active, imageStatus, phase, revealImageOrFallback, whiteBeforeImageElapsed]);

  // Finalización sincronizada: al cumplir 6 s y estar listo el dashboard (sin esperar ciclos de video),
  // o inmediatamente si la imagen falló y el dashboard ya está listo.
  useEffect(() => {
    if (!active || exitingRef.current || completedRef.current) return;
    if (
      shouldFinishTransition({
        isDashboardReady,
        minLoadingElapsed,
        imageFailed: imageStatus === 'failed',
        hasLeftWhiteBeforeImage,
      })
    ) {
      finishWithFade();
    }
  }, [
    active,
    finishWithFade,
    hasLeftWhiteBeforeImage,
    imageStatus,
    isDashboardReady,
    minLoadingElapsed,
  ]);

  const imageFailed = imageStatus === 'failed';

  const showImageLayer =
    active &&
    (phase === 'white_to_image' || phase === 'loading_visible' || phase === 'exiting') &&
    !imageFailed;

  const showFallbackLoadingOnWhite =
    active &&
    imageFailed &&
    hasLeftWhiteBeforeImage &&
    !isDashboardReady;

  return (
    <div
      className={
        active && phase !== 'idle'
          ? 'fixed inset-0 z-[125] will-change-[opacity]'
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
      {/* Precarga temprana de la imagen desde el montaje de la pantalla de bienvenida */}
      <TransitionLoadingImageOverlay
        imageRef={imageRef}
        isVisible={showImageLayer}
        showChrome={showImageLayer}
        onImageLoad={handleImageLoad}
        onImageError={handleImageError}
      />

      {active && phase !== 'idle' && (
        <div
          data-onboarding-transition="true"
          data-transition-phase={phase}
          className="fixed inset-0 z-[130] pointer-events-auto select-none font-['Source_Sans_3',system-ui,sans-serif]"
        >
          {/* Cortina blanca pura que controla las disoluciones regalo->blanco y blanco->imagen */}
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

          {/* Si la imagen falla y el dashboard aún no terminó de cargar, mantener pantalla blanca limpia con Cargando... */}
          {showFallbackLoadingOnWhite && (
            <div className="pointer-events-none absolute inset-x-0 bottom-0 flex justify-center pb-[calc(env(safe-area-inset-bottom)+clamp(22px,3.8dvh,34px))]">
              <LoadingEllipsisText tone="dark" />
            </div>
          )}
        </div>
      )}
    </div>
  );
};
