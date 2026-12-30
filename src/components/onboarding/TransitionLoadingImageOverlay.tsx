import React, { useState } from 'react';
import {
  ONBOARDING_LOADING_IMAGE_SRC,
  ONBOARDING_LOGO_WHITE_FALLBACK_SRC,
  ONBOARDING_LOGO_WHITE_SRC,
} from '../../lib/onboardingTransition';
import { LoadingEllipsisText } from './LoadingEllipsisText';

interface TransitionLoadingImageOverlayProps {
  imageRef?: React.RefObject<HTMLImageElement | null>;
  isVisible: boolean;
  showChrome: boolean;
  backgroundColor?: string;
  onImageLoad: () => void;
  onImageError: () => void;
}

/**
 * Capa visual de la pantalla de carga con imagen estática a pantalla completa:
 * - Ilustración original 1000434785.jpg sin filtros, zoom ni animaciones (object-fit: cover).
 * - Degradados superior e inferior sutiles y de igual altura (negro -> transparente) en capas independientes.
 * - Logo blanco oficial de Jogo centrado y estrictamente por encima del degradado superior.
 * - Texto «Cargando...» (15px, Source Sans 3, negrita, blanco, sombra suave) estrictamente por encima del degradado inferior.
 */
export const TransitionLoadingImageOverlay: React.FC<TransitionLoadingImageOverlayProps> = ({
  imageRef,
  isVisible,
  showChrome,
  backgroundColor = '#FFFFFF',
  onImageLoad,
  onImageError,
}) => {
  const [logoFailed, setLogoFailed] = useState(false);

  return (
    <div
      data-transition-image-layer="true"
      aria-hidden={!isVisible}
      className={`fixed inset-0 overflow-hidden ${
        isVisible ? 'pointer-events-auto z-[120]' : 'pointer-events-none z-[-1]'
      }`}
      style={{
        opacity: isVisible ? 1 : 0,
        backgroundColor,
      }}
    >
      {/* Imagen de fondo original precargada y completamente estática */}
      <img
        ref={imageRef}
        src={ONBOARDING_LOADING_IMAGE_SRC}
        alt=""
        aria-hidden="true"
        data-transition-loading-image="true"
        draggable={false}
        loading="eager"
        decoding="async"
        onLoad={onImageLoad}
        onError={onImageError}
        className="absolute inset-0 w-full h-full object-cover object-center select-none pointer-events-none"
      />

      {showChrome && (
        <>
          {/* Degradado superior sutil (capa independiente detrás del logo) */}
          <div
            data-transition-gradient="top"
            aria-hidden="true"
            className="pointer-events-none absolute inset-x-0 top-0 h-[clamp(115px,19dvh,165px)]"
            style={{
              background:
                'linear-gradient(to bottom, rgba(0,0,0,0.50) 0%, rgba(0,0,0,0.20) 52%, rgba(0,0,0,0) 100%)',
            }}
          />

          {/* Degradado inferior simétrico y sutil (capa independiente detrás del texto) */}
          <div
            data-transition-gradient="bottom"
            aria-hidden="true"
            className="pointer-events-none absolute inset-x-0 bottom-0 h-[clamp(115px,19dvh,165px)]"
            style={{
              background:
                'linear-gradient(to top, rgba(0,0,0,0.52) 0%, rgba(0,0,0,0.20) 52%, rgba(0,0,0,0) 100%)',
            }}
          />

          {/* Logo blanco oficial de Jogo posicionado por encima del degradado superior */}
          <div className="pointer-events-none relative z-10 flex justify-center pt-[calc(env(safe-area-inset-top)+clamp(32px,5.2dvh,48px))]">
            {logoFailed ? (
              <span
                data-transition-loading-logo="white"
                className="text-[28px] font-bold tracking-tight leading-none text-white select-none"
              >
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
                data-transition-loading-logo="white"
                className="w-[clamp(80px,21vw,94px)] h-auto object-contain select-none pointer-events-none"
              />
            )}
          </div>

          {/* Indicador «Cargando...» posicionado por encima del degradado inferior */}
          <div className="pointer-events-none absolute inset-x-0 bottom-0 z-10 flex justify-center pb-[calc(env(safe-area-inset-bottom)+clamp(52px,8.2dvh,76px))]">
            <LoadingEllipsisText tone="light" />
          </div>
        </>
      )}
    </div>
  );
};
