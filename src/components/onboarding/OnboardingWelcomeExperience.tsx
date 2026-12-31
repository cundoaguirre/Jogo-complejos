import React, { useCallback, useEffect, useRef, useState } from 'react';
import { WelcomeIntroSlide } from './WelcomeIntroSlide';
import { WelcomeGiftSlide } from './WelcomeGiftSlide';
import { OnboardingTransitionOverlay } from './OnboardingTransitionOverlay';
import { ONBOARDING_WELCOME_ASSETS } from '../../lib/onboardingWelcome';
import {
  PROD_ENTRY_TIMINGS_MS,
  resolveEntryBackdropColor,
  STAGING_ENTRY_TIMINGS_MS,
  type EntryVisualTheme,
} from '../../lib/onboardingTransition';
import { APP_BRANDING } from '../../lib/appBranding';

export interface OnboardingWelcomeExperienceProps {
  ownerName?: string | null;
  trialEndsAtMs?: number | null;
  timeZone?: string | null;
  isDashboardReady?: boolean;
  onContinue: () => void;
  initialSlide?: 0 | 1;
  /** Cuando es false (miembros invitados), muestra solo la bienvenida con 1 indicador y dispara la transición desde la flecha. */
  showGiftSlide?: boolean;
  welcomeAriaLabel?: string;
  welcomeBodyLines?: string[];
  theme?: EntryVisualTheme;
}

const SWIPE_LOCK_PX = 8;
const SWIPE_VELOCITY_THRESHOLD = 0.35;
const EDGE_RESISTANCE_FACTOR = 0.18;

const NavigationArrowIcon: React.FC<{ strokeColor?: string }> = ({ strokeColor = '#999494' }) => (
  <svg
    width="34"
    height="18"
    viewBox="0 0 34 18"
    fill="none"
    xmlns="http://www.w3.org/2000/svg"
    aria-hidden="true"
  >
    <path
      d="M1 9H32M32 9L24.5 1.5M32 9L24.5 16.5"
      stroke={strokeColor}
      strokeWidth="1.9"
      strokeLinecap="round"
      strokeLinejoin="round"
    />
  </svg>
);

export const OnboardingWelcomeExperience: React.FC<OnboardingWelcomeExperienceProps> = ({
  ownerName,
  trialEndsAtMs,
  timeZone,
  isDashboardReady = true,
  onContinue,
  initialSlide = 0,
  showGiftSlide = true,
  welcomeAriaLabel,
  welcomeBodyLines,
  theme,
}) => {
  const effectiveTheme = theme ?? (APP_BRANDING.isStaging ? 'black' : 'green');
  const isBlackTheme = effectiveTheme === 'black';
  const isGreenTheme = effectiveTheme === 'green';
  const isSystemTheme = isBlackTheme || isGreenTheme;
  const welcomeBgColor = resolveEntryBackdropColor({ theme: effectiveTheme });
  const systemTimings = isGreenTheme ? PROD_ENTRY_TIMINGS_MS : STAGING_ENTRY_TIMINGS_MS;
  const slideCount = showGiftSlide ? 2 : 1;
  const resolvedInitialSlide: 0 | 1 = showGiftSlide ? initialSlide : 0;
  const [activeSlide, setActiveSlide] = useState<0 | 1>(resolvedInitialSlide);
  const [dragOffsetPx, setDragOffsetPx] = useState(0);
  const [isDragging, setIsDragging] = useState(false);
  const [isTransitionActive, setIsTransitionActive] = useState(false);
  const [logoFailed, setLogoFailed] = useState(false);

  const stageRef = useRef<HTMLDivElement | null>(null);
  const hasContinuedRef = useRef(false);
  const gestureRef = useRef<{
    active: boolean;
    pointerId: number | null;
    startX: number;
    startY: number;
    lastX: number;
    startTime: number;
    axis: 'none' | 'x' | 'y';
  }>({
    active: false,
    pointerId: null,
    startX: 0,
    startY: 0,
    lastX: 0,
    startTime: 0,
    axis: 'none',
  });

  const handleContinue = useCallback(() => {
    if (hasContinuedRef.current) return;
    hasContinuedRef.current = true;
    setIsDragging(false);
    setDragOffsetPx(0);
    setIsTransitionActive(true);
  }, []);

  const goToSlide = useCallback(
    (nextSlide: 0 | 1) => {
      if (isTransitionActive || !showGiftSlide) return;
      setIsDragging(false);
      setDragOffsetPx(0);
      setActiveSlide(nextSlide);
    },
    [isTransitionActive, showGiftSlide]
  );

  const handleArrowClick = useCallback(() => {
    if (isTransitionActive) return;
    if (!showGiftSlide) {
      handleContinue();
      return;
    }
    if (activeSlide === 0) {
      goToSlide(1);
    } else {
      handleContinue();
    }
  }, [activeSlide, goToSlide, handleContinue, isTransitionActive, showGiftSlide]);

  useEffect(() => {
    if (isTransitionActive || !showGiftSlide) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'ArrowRight') {
        goToSlide(1);
      } else if (event.key === 'ArrowLeft') {
        goToSlide(0);
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [goToSlide, isTransitionActive, showGiftSlide]);

  const resetGesture = useCallback(() => {
    gestureRef.current.active = false;
    gestureRef.current.pointerId = null;
    gestureRef.current.axis = 'none';
    setIsDragging(false);
    setDragOffsetPx(0);
  }, []);

  const handlePointerDown = (event: React.PointerEvent<HTMLDivElement>) => {
    if (isTransitionActive || !showGiftSlide) return;
    if (event.pointerType === 'mouse' && event.button !== 0) return;
    if ((event.target as HTMLElement | null)?.closest('button')) return;

    gestureRef.current = {
      active: true,
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      lastX: event.clientX,
      startTime: typeof performance !== 'undefined' ? performance.now() : Date.now(),
      axis: 'none',
    };
  };

  const handlePointerMove = (event: React.PointerEvent<HTMLDivElement>) => {
    const gesture = gestureRef.current;
    if (!gesture.active || gesture.pointerId !== event.pointerId) return;

    const dx = event.clientX - gesture.startX;
    const dy = event.clientY - gesture.startY;
    gesture.lastX = event.clientX;

    if (gesture.axis === 'none') {
      const absX = Math.abs(dx);
      const absY = Math.abs(dy);
      if (absX < SWIPE_LOCK_PX && absY < SWIPE_LOCK_PX) return;
      if (absY > absX * 1.15) {
        gesture.axis = 'y';
        return;
      }
      gesture.axis = 'x';
      setIsDragging(true);
      try {
        event.currentTarget.setPointerCapture?.(event.pointerId);
      } catch {
        // Algunos navegadores rechazan pointer capture si el puntero ya finalizó
      }
    }

    if (gesture.axis !== 'x') return;

    const stageWidth = stageRef.current?.clientWidth || 390;
    const clampedDx = Math.max(-stageWidth, Math.min(stageWidth, dx));
    const isPushingPastEdge =
      (activeSlide === 0 && clampedDx > 0) ||
      (activeSlide === slideCount - 1 && clampedDx < 0);

    setDragOffsetPx(isPushingPastEdge ? clampedDx * EDGE_RESISTANCE_FACTOR : clampedDx);
  };

  const handlePointerRelease = (event: React.PointerEvent<HTMLDivElement>) => {
    const gesture = gestureRef.current;
    if (!gesture.active || gesture.pointerId !== event.pointerId) return;

    const wasHorizontal = gesture.axis === 'x';
    const dx = gesture.lastX - gesture.startX;
    const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
    const elapsedMs = Math.max(now - gesture.startTime, 1);
    const velocityX = dx / elapsedMs;

    if (wasHorizontal && showGiftSlide) {
      const stageWidth = stageRef.current?.clientWidth || 390;
      const distanceThreshold = Math.min(stageWidth * 0.22, 85);

      if (
        activeSlide === 0 &&
        (dx <= -distanceThreshold || velocityX <= -SWIPE_VELOCITY_THRESHOLD)
      ) {
        setActiveSlide(1);
      } else if (
        activeSlide === 1 &&
        (dx >= distanceThreshold || velocityX >= SWIPE_VELOCITY_THRESHOLD)
      ) {
        setActiveSlide(0);
      }
    }

    try {
      if (event.currentTarget.hasPointerCapture?.(event.pointerId)) {
        event.currentTarget.releasePointerCapture(event.pointerId);
      }
    } catch {
      // No-op seguro si el pointer capture ya fue liberado
    }

    resetGesture();
  };

  const trackTransform = showGiftSlide
    ? `translate3d(calc(${activeSlide * -50}% + ${dragOffsetPx}px), 0, 0)`
    : 'translate3d(0, 0, 0)';

  return (
    <div
      translate="no"
      data-onboarding-welcome="true"
      data-welcome-theme={effectiveTheme}
      className={`notranslate fixed inset-0 z-[110] w-full h-[100dvh] overflow-hidden select-none font-['Source_Sans_3',system-ui,sans-serif] ${
        isBlackTheme ? 'bg-black' : isGreenTheme ? 'bg-[#019F38]' : 'bg-white'
      }`}
      style={{ backgroundColor: welcomeBgColor }}
    >
      <div
        ref={stageRef}
        data-welcome-stage="true"
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerRelease}
        onPointerCancel={handlePointerRelease}
        className={`relative w-full max-w-[430px] mx-auto h-full overflow-hidden touch-pan-y ${
          isBlackTheme ? 'bg-black' : isGreenTheme ? 'bg-[#019F38]' : 'bg-white'
        }`}
        style={{ backgroundColor: welcomeBgColor, touchAction: 'pan-y' }}
      >
        {/* Logo oficial de Jogo estático durante todo el desplazamiento */}
        <div
          data-welcome-logo="static"
          className="pointer-events-none select-none absolute inset-x-0 top-[calc(env(safe-area-inset-top)+clamp(44px,7.2dvh,64px))] z-20 flex justify-center"
        >
          {logoFailed ? (
            <span
              className="text-[28px] font-bold tracking-tight leading-none select-none"
              style={{ color: isSystemTheme ? '#FFFFFF' : '#019f3a' }}
            >
              Jogo
            </span>
          ) : (
            <img
              src={isSystemTheme ? '/assets/jogo-logo-white.png' : ONBOARDING_WELCOME_ASSETS.jogoLogoGreenSrc}
              onError={(e) => {
                const target = e.currentTarget;
                if (isSystemTheme) {
                  if (!target.src.includes('logo-white.png')) {
                    target.src = '/logo-white.png';
                  } else {
                    setLogoFailed(true);
                  }
                  return;
                }
                if (!target.src.includes('Logo-jogo-blanco.jpg')) {
                  target.src = ONBOARDING_WELCOME_ASSETS.jogoLogoGreenFallbackSrc;
                } else {
                  setLogoFailed(true);
                }
              }}
              alt="Jogo"
              draggable={false}
              referrerPolicy="no-referrer"
              className="w-[100px] sm:w-[106px] h-auto object-contain select-none pointer-events-none"
            />
          )}
        </div>

        {/* Pista horizontal: 2 diapositivas (propietario) o 1 diapositiva (miembro invitado) */}
        <div
          className={`flex ${showGiftSlide ? 'w-[200%]' : 'w-full'} h-full will-change-transform`}
          style={{
            transform: trackTransform,
            transition: isDragging ? 'none' : 'transform 260ms cubic-bezier(0.22, 1, 0.36, 1)',
          }}
        >
          <WelcomeIntroSlide
            ownerName={ownerName}
            isActive={activeSlide === 0}
            singleSlide={!showGiftSlide}
            ariaLabel={welcomeAriaLabel ?? (showGiftSlide ? 'Bienvenida 1 de 2' : 'Bienvenida 1 de 1')}
            bodyLines={welcomeBodyLines}
            theme={effectiveTheme}
          />
          {showGiftSlide && (
            <WelcomeGiftSlide
              trialEndsAtMs={trialEndsAtMs}
              timeZone={timeZone}
              isActive={activeSlide === 1}
              onContinue={handleContinue}
              theme={effectiveTheme}
            />
          )}
        </div>

        {/* Barra inferior fija: indicadores circulares centrados y flecha #999494 */}
        <div className="pointer-events-none absolute inset-x-0 bottom-[calc(env(safe-area-inset-bottom)+18px)] z-20 flex items-center justify-center h-[44px]">
          <nav
            aria-label="Progreso de bienvenida"
            className="pointer-events-auto flex items-center gap-[13px]"
          >
            {Array.from({ length: slideCount }, (_, index) => {
              const isCurrent = index === activeSlide;
              const isFilled = index <= activeSlide;
              return (
                <button
                  key={index}
                  type="button"
                  data-welcome-dot={index}
                  aria-label={`Ir a la diapositiva ${index + 1}`}
                  aria-current={isCurrent ? 'step' : undefined}
                  onClick={() => goToSlide(index as 0 | 1)}
                  className="relative flex items-center justify-center w-[9px] h-[9px] p-0 border-0 bg-transparent cursor-pointer before:content-[''] before:absolute before:-inset-[18px]"
                >
                  <span
                    className="block w-[9px] h-[9px] rounded-full transition-colors duration-200"
                    style={{
                      backgroundColor: isGreenTheme
                        ? isFilled
                          ? '#FFFFFF'
                          : 'rgba(255,255,255,0.42)'
                        : isFilled
                          ? '#019f3a'
                          : '#999494',
                    }}
                  />
                </button>
              );
            })}
          </nav>

          {activeSlide === 0 && (
            <button
              type="button"
              data-welcome-action="arrow"
              onClick={handleArrowClick}
              aria-label={showGiftSlide ? 'Siguiente diapositiva' : 'Ingresar a la aplicación'}
              style={{ color: isGreenTheme ? '#FFFFFF' : '#999494' }}
              className={`pointer-events-auto absolute right-[7.5%] flex items-center justify-center min-w-[44px] min-h-[44px] p-1 rounded-full bg-transparent active:scale-95 transition-[background-color,transform] cursor-pointer ${
                isGreenTheme
                  ? 'text-white hover:bg-white/[0.12]'
                  : 'text-[#999494] hover:bg-black/[0.04]'
              }`}
            >
              <NavigationArrowIcon strokeColor={isGreenTheme ? '#FFFFFF' : '#999494'} />
            </button>
          )}
        </div>
      </div>

      {/* Transición final modular: en Staging/Producción (Recorrido C) no repite logo inicial y ejecuta 250ms pausa -> 300ms fade-in -> 5000ms mín -> 300ms fade-out */}
      <OnboardingTransitionOverlay
        active={isTransitionActive}
        isDashboardReady={isDashboardReady}
        onComplete={onContinue}
        theme={effectiveTheme}
        skipWelcomeSequence={isSystemTheme}
        initialCurtainFadeIn={isSystemTheme}
        blackPauseMs={isSystemTheme ? systemTimings.blackPause : undefined}
        screenFadeInMs={isSystemTheme ? systemTimings.screenFadeIn : undefined}
        minLoadingPresentationMs={
          isSystemTheme ? systemTimings.minLoadingVisible : undefined
        }
        minLoadingCountFrom={isSystemTheme ? 'fully_visible' : 'reveal_start'}
        exitFadeMs={isSystemTheme ? systemTimings.screenFadeOut : undefined}
      />
    </div>
  );
};

export default OnboardingWelcomeExperience;
