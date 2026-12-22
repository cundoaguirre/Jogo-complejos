import React, { useState } from 'react';
import {
  ONBOARDING_LOGO_WHITE_FALLBACK_SRC,
  ONBOARDING_LOGO_WHITE_SRC,
  ONBOARDING_TRANSITION_VIDEO_SRC,
} from '../../lib/onboardingTransition';
import { LoadingEllipsisText } from './LoadingEllipsisText';

interface TransitionVideoOverlayProps {
  videoRef: React.RefObject<HTMLVideoElement | null>;
  canvasRef: React.RefObject<HTMLCanvasElement | null>;
  showReverseCanvas: boolean;
  isVisible: boolean;
  showChrome: boolean;
  onMediaError: () => void;
}

/**
 * Capa visual del video de carga a pantalla completa:
 * - Video estrictamente silencioso, sin loop nativo (controlado por ping-pong [0,8, 6,0]), sin controles y con object-fit: cover.
 * - Canvas auxiliar superpuesto únicamente durante la reproducción inversa fluida en móviles.
 * - Degradado superior e inferior simétricos y discretos (negro -> transparente).
 * - Logo blanco de Jogo centrado dentro del degradado superior.
 * - Texto estático «Cargando» con tres puntos animados dentro del degradado inferior.
 */
export const TransitionVideoOverlay: React.FC<TransitionVideoOverlayProps> = ({
  videoRef,
  canvasRef,
  showReverseCanvas,
  isVisible,
  showChrome,
  onMediaError,
}) => {
  const [logoFailed, setLogoFailed] = useState(false);

  return (
    <div
      data-transition-video-layer="true"
      aria-hidden={!isVisible}
      className={`fixed inset-0 overflow-hidden bg-white ${
        isVisible ? 'pointer-events-auto z-[120]' : 'pointer-events-none z-[-1]'
      }`}
      style={{
        opacity: isVisible ? 1 : 0,
        backgroundColor: '#FFFFFF',
      }}
    >
      {/* Video precargado a pantalla completa y estrictamente silencioso (sin loop nativo) */}
      <video
        ref={videoRef}
        src={ONBOARDING_TRANSITION_VIDEO_SRC}
        data-transition-video="true"
        muted
        playsInline
        preload="auto"
        controls={false}
        disablePictureInPicture
        disableRemotePlayback
        onError={onMediaError}
        className="absolute inset-0 w-full h-full object-cover select-none pointer-events-none"
      />

      {/* Canvas para reproducción inversa fluida [6,0 -> 0,8] en Android Chrome e iOS Safari */}
      <canvas
        ref={canvasRef}
        data-transition-reverse-canvas="true"
        aria-hidden="true"
        className="absolute inset-0 w-full h-full object-cover select-none pointer-events-none"
        style={{
          opacity: showReverseCanvas ? 1 : 0,
        }}
      />

      {showChrome && (
        <>
          {/* Degradado superior sutil + logo blanco de Jogo */}
          <div
            data-transition-gradient="top"
            className="pointer-events-none absolute inset-x-0 top-0 h-[clamp(110px,18dvh,155px)] flex items-start justify-center pt-[calc(env(safe-area-inset-top)+clamp(26px,4.5dvh,42px))]"
            style={{
              background:
                'linear-gradient(to bottom, rgba(0,0,0,0.52) 0%, rgba(0,0,0,0.20) 55%, rgba(0,0,0,0) 100%)',
            }}
          >
            {logoFailed ? (
              <span className="text-[28px] font-bold tracking-tight leading-none text-white select-none">
                Jogo
              </span>
            ) : (
              <img
                src={ONBOARDING_LOGO_WHITE_SRC}
                onError={(e) => {
                  const target = e.currentTarget;
                  if (!target.src.includes('logo-white.png')) {
                    target.src = ONBOARDING_LOGO_WHITE_FALLBACK_SRC;
                  } else {
                    setLogoFailed(true);
                  }
                }}
                alt="Jogo"
                draggable={false}
                referrerPolicy="no-referrer"
                data-transition-video-logo="white"
                className="w-[clamp(96px,26vw,118px)] h-auto object-contain select-none pointer-events-none"
              />
            )}
          </div>

          {/* Degradado inferior simétrico + indicador «Cargando...» */}
          <div
            data-transition-gradient="bottom"
            className="pointer-events-none absolute inset-x-0 bottom-0 h-[clamp(110px,18dvh,155px)] flex items-end justify-center pb-[calc(env(safe-area-inset-bottom)+clamp(22px,3.8dvh,34px))]"
            style={{
              background:
                'linear-gradient(to top, rgba(0,0,0,0.52) 0%, rgba(0,0,0,0.20) 55%, rgba(0,0,0,0) 100%)',
            }}
          >
            <LoadingEllipsisText />
          </div>
        </>
      )}
    </div>
  );
};
