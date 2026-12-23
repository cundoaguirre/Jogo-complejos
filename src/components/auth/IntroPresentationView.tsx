import React, { useCallback, useEffect, useRef, useState } from 'react';
import { ChevronLeft, ChevronRight } from 'lucide-react';

interface IntroPresentationViewProps {
  onStart: (currentSlide: 0 | 1) => void;
  initialSlide?: 0 | 1;
  onSlideChange?: (slide: 0 | 1) => void;
}

const INTRO_BACKGROUND_SRC = '/assets/aistudio/e94f9191adb49f03cefcb043b9c5aa3a_0b8084e3.jpg';
const JOGO_LOGO_WHITE_SRC = '/assets/jogo-logo-white.png';
const JOGO_LOGO_WHITE_FALLBACK_SRC = '/logo-white.png';

const SLIDE_COUNT = 2;
const SWIPE_LOCK_PX = 8;
const SWIPE_VELOCITY_THRESHOLD = 0.35;
const EDGE_RESISTANCE_FACTOR = 0.18;

export const IntroPresentationView: React.FC<IntroPresentationViewProps> = ({
  onStart,
  initialSlide = 0,
  onSlideChange,
}) => {
  const [activeSlide, setActiveSlide] = useState<0 | 1>(initialSlide);
  const [dragOffsetPx, setDragOffsetPx] = useState(0);
  const [isDragging, setIsDragging] = useState(false);

  const stageRef = useRef<HTMLDivElement | null>(null);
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

  const goToSlide = useCallback(
    (nextSlide: 0 | 1) => {
      setIsDragging(false);
      setDragOffsetPx(0);
      setActiveSlide(nextSlide);
      onSlideChange?.(nextSlide);
    },
    [onSlideChange]
  );

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'ArrowRight') {
        goToSlide(1);
      } else if (event.key === 'ArrowLeft') {
        goToSlide(0);
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [goToSlide]);

  const resetGesture = useCallback(() => {
    gestureRef.current.active = false;
    gestureRef.current.pointerId = null;
    gestureRef.current.axis = 'none';
    setIsDragging(false);
    setDragOffsetPx(0);
  }, []);

  const handlePointerDown = (event: React.PointerEvent<HTMLDivElement>) => {
    if (event.pointerType === 'mouse' && event.button !== 0) return;
    if ((event.target as HTMLElement | null)?.closest('button')) return;

    gestureRef.current = {
      active: true,
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      lastX: event.clientX,
      startTime: performance.now(),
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
        event.currentTarget.setPointerCapture(event.pointerId);
      } catch {
        // Some browsers may reject pointer capture if pointer is already released
      }
    }

    if (gesture.axis !== 'x') return;

    const stageWidth = stageRef.current?.clientWidth || 390;
    const clampedDx = Math.max(-stageWidth, Math.min(stageWidth, dx));
    const isPushingPastEdge =
      (activeSlide === 0 && clampedDx > 0) ||
      (activeSlide === SLIDE_COUNT - 1 && clampedDx < 0);

    setDragOffsetPx(isPushingPastEdge ? clampedDx * EDGE_RESISTANCE_FACTOR : clampedDx);
  };

  const handlePointerRelease = (event: React.PointerEvent<HTMLDivElement>) => {
    const gesture = gestureRef.current;
    if (!gesture.active || gesture.pointerId !== event.pointerId) return;

    const wasHorizontal = gesture.axis === 'x';
    const dx = gesture.lastX - gesture.startX;
    const elapsedMs = Math.max(performance.now() - gesture.startTime, 1);
    const velocityX = dx / elapsedMs;

    if (wasHorizontal) {
      const stageWidth = stageRef.current?.clientWidth || 390;
      const distanceThreshold = Math.min(stageWidth * 0.22, 85);

      if (activeSlide === 0 && (dx <= -distanceThreshold || velocityX <= -SWIPE_VELOCITY_THRESHOLD)) {
        setActiveSlide(1);
        onSlideChange?.(1);
      } else if (
        activeSlide === 1 &&
        (dx >= distanceThreshold || velocityX >= SWIPE_VELOCITY_THRESHOLD)
      ) {
        setActiveSlide(0);
        onSlideChange?.(0);
      }
    }

    try {
      if (event.currentTarget.hasPointerCapture(event.pointerId)) {
        event.currentTarget.releasePointerCapture(event.pointerId);
      }
    } catch {
      // Safe no-op if pointer capture was already released
    }

    resetGesture();
  };

  const trackTransform = `translate3d(calc(${activeSlide * -50}% + ${dragOffsetPx}px), 0, 0)`;

  return (
    <div
      translate="no"
      className="notranslate relative w-full min-h-[100dvh] h-[100dvh] bg-black overflow-hidden select-none font-['Plus_Jakarta_Sans',system-ui,sans-serif]"
      style={{ backgroundColor: '#000000' }}
    >
      {/* Controles sutiles de navegación solo en escritorio */}
      <button
        type="button"
        onClick={() => goToSlide(0)}
        disabled={activeSlide === 0}
        aria-label="Diapositiva anterior"
        className="hidden md:flex fixed left-[max(16px,calc(50%-276px))] top-1/2 -translate-y-1/2 z-30 w-11 h-11 items-center justify-center rounded-full text-white/45 hover:text-white/90 hover:bg-white/10 transition-colors cursor-pointer disabled:opacity-0 disabled:pointer-events-none"
      >
        <ChevronLeft size={24} />
      </button>

      <button
        type="button"
        onClick={() => goToSlide(1)}
        disabled={activeSlide === 1}
        aria-label="Siguiente diapositiva"
        className="hidden md:flex fixed right-[max(16px,calc(50%-276px))] top-1/2 -translate-y-1/2 z-30 w-11 h-11 items-center justify-center rounded-full text-white/45 hover:text-white/90 hover:bg-white/10 transition-colors cursor-pointer disabled:opacity-0 disabled:pointer-events-none"
      >
        <ChevronRight size={24} />
      </button>

      {/* Escenario principal (full-width en móvil, centrado sin deformar en escritorio) */}
      <div
        ref={stageRef}
        data-testid="intro-presentation-stage"
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerRelease}
        onPointerCancel={handlePointerRelease}
        className="relative w-full max-w-[430px] mx-auto h-full min-h-[100dvh] bg-black overflow-hidden touch-pan-y cursor-grab active:cursor-grabbing sm:cursor-default"
        style={{ backgroundColor: '#000000', touchAction: 'pan-y' }}
      >
        {/* CAPA 0: Fotografía de fondo única y estática, anclada arriba sin deformar */}
        <div className="pointer-events-none select-none absolute inset-x-0 top-0 z-0">
          <img
            src={INTRO_BACKGROUND_SRC}
            alt=""
            aria-hidden="true"
            draggable={false}
            className="block w-full h-auto max-w-none select-none pointer-events-none"
          />
          {/* Leve atenuación superior para contraste limpio del logo + degradado inferior hacia negro sólido */}
          <div
            className="absolute inset-0 pointer-events-none"
            style={{
              background:
                'linear-gradient(to bottom, rgba(0,0,0,0.22) 0%, rgba(0,0,0,0.12) 28%, rgba(0,0,0,0.08) 54%, rgba(0,0,0,0.42) 74%, rgba(0,0,0,0.88) 91%, #000000 100%)',
            }}
          />
          {/* Fundido lateral sutil en pantallas de escritorio para integrar con el fondo negro */}
          <div
            className="hidden sm:block absolute inset-y-0 left-0 w-10 pointer-events-none"
            style={{ background: 'linear-gradient(to right, #000000 0%, rgba(0,0,0,0) 100%)' }}
          />
          <div
            className="hidden sm:block absolute inset-y-0 right-0 w-10 pointer-events-none"
            style={{ background: 'linear-gradient(to left, #000000 0%, rgba(0,0,0,0) 100%)' }}
          />
        </div>

        {/* CAPA 1: Logo blanco oficial de Jogo (fijo durante toda la transición) */}
        <div className="pointer-events-none select-none absolute inset-x-0 top-[calc(env(safe-area-inset-top)+8dvh)] z-20 flex justify-center">
          <img
            src={JOGO_LOGO_WHITE_SRC}
            alt="Jogo"
            draggable={false}
            onError={(e) => {
              const target = e.currentTarget;
              if (!target.src.includes('logo-white.png')) {
                target.src = JOGO_LOGO_WHITE_FALLBACK_SRC;
              }
            }}
            className="w-[clamp(112px,30.5vw,130px)] h-auto object-contain select-none pointer-events-none"
          />
        </div>

        {/* CAPA 2: Pista horizontal deslizable (solo se mueve el contenido de las diapositivas) */}
        <div
          className="relative z-10 flex w-[200%] h-full will-change-transform"
          style={{
            transform: trackTransform,
            transition: isDragging ? 'none' : 'transform 300ms cubic-bezier(0.22, 1, 0.36, 1)',
          }}
        >
          {/* Diapositiva 1: contenedor interno de texto idéntico al de la diapositiva 2
              para que px-[9.5%] se calcule respecto del ancho de la diapositiva (100%) y no de la pista (200%) */}
          <section
            aria-label="Presentación 1 de 2"
            aria-hidden={activeSlide !== 0}
            className="w-1/2 shrink-0 h-full flex flex-col justify-end pb-[calc(env(safe-area-inset-bottom)+clamp(132px,22.5dvh,190px))]"
          >
            <div className="px-[9.5%]">
              <h1 className="m-0 font-bold text-white text-left leading-[1.15] tracking-[-0.015em] text-[clamp(22px,6.3vw,27px)]">
                Manejá tu
                <br />
                complejo deportivo
                <br />
                desde cualquier parte
                <br />
                con tu teléfono
              </h1>
            </div>
          </section>

          {/* Diapositiva 2: 3 espacios verticales exactamente iguales borde a borde */}
          <section
            aria-label="Presentación 2 de 2"
            aria-hidden={activeSlide !== 1}
            className="w-1/2 shrink-0 h-full flex flex-col justify-end pb-[calc(env(safe-area-inset-bottom)+18px+9px)]"
            style={{ gap: 'clamp(26px, 4.4dvh, 38px)' }}
          >
            <div className="px-[9.5%]">
              <h2 className="m-0 font-bold text-white text-left leading-[1.15] tracking-[-0.015em] text-[clamp(22px,6.3vw,27px)]">
                Reservas, ventas,
                <br />
                clientes, toda la
                <br />
                información de tu
                <br />
                negocio y más!
              </h2>
            </div>

            <div className="px-[9.5%]">
              <p className="m-0 font-bold text-white text-left leading-[1.2] text-[clamp(11.5px,3.2vw,13.5px)]">
                Siempre a mano y fácil de usar
              </p>
            </div>

            <div className="px-[6.5%]">
              <button
                type="button"
                data-intro-action="start"
                tabIndex={activeSlide === 1 ? 0 : -1}
                onClick={() => onStart(activeSlide)}
                className="w-full h-[clamp(48px,7dvh,54px)] rounded-[7px] bg-[#019f3a] hover:bg-[#018a33] active:scale-[0.99] text-white font-normal text-[clamp(18px,5vw,20px)] leading-none flex items-center justify-center transition-[background-color,transform] cursor-pointer"
                style={{ backgroundColor: '#019f3a' }}
              >
                Iniciar
              </button>
            </div>

            {/* Ancla vacía al borde superior de los puntos para garantizar que el 3er espacio sea idéntico */}
            <div className="h-0 shrink-0" aria-hidden="true" />
          </section>
        </div>

        {/* CAPA 3: Indicador de progreso fijo (2 puntos: blanco/gris en diap. 1, blanco/blanco en diap. 2) */}
        <nav
          aria-label="Progreso de presentación"
          className="absolute inset-x-0 bottom-[calc(env(safe-area-inset-bottom)+18px)] z-20 flex items-center justify-center h-[9px]"
        >
          <div className="flex items-center gap-[13px]">
            {[0, 1].map((index) => {
              const isFilled = index <= activeSlide;
              const isCurrent = index === activeSlide;
              return (
                <button
                  key={index}
                  type="button"
                  data-intro-dot={index}
                  aria-label={`Ir a la diapositiva ${index + 1}`}
                  aria-current={isCurrent ? 'step' : undefined}
                  onClick={() => goToSlide(index as 0 | 1)}
                  className="relative flex items-center justify-center w-[9px] h-[9px] p-0 border-0 bg-transparent cursor-pointer before:content-[''] before:absolute before:-inset-[14px]"
                >
                  <span
                    className="block w-[9px] h-[9px] rounded-full transition-colors duration-200"
                    style={{ backgroundColor: isFilled ? '#FFFFFF' : '#666666' }}
                  />
                </button>
              );
            })}
          </div>
        </nav>
      </div>
    </div>
  );
};
