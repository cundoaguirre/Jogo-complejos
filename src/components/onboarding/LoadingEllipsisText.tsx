import React from 'react';

interface LoadingEllipsisTextProps {
  className?: string;
}

/**
 * Indicador «Cargando...» con palabra estática y tres caracteres de puntuación normales
 * alineados sobre la línea base del texto.
 *
 * Combina aparición secuencial y movimiento ondulatorio sutil en cada punto
 * mediante CSS (opacity + translateY), respetando prefers-reduced-motion.
 */
export const LoadingEllipsisText: React.FC<LoadingEllipsisTextProps> = ({ className = '' }) => {
  return (
    <p
      role="status"
      aria-live="polite"
      data-transition-loading="true"
      className={`m-0 font-['Source_Sans_3',system-ui,sans-serif] text-[12px] font-normal leading-[1.3] select-none ${className}`}
      style={{ color: '#999494' }}
    >
      <span>Cargando</span>
      <span aria-hidden="true" className="inline">
        <span
          data-loading-dot="0"
          className="jogo-ellipsis-dot jogo-ellipsis-dot-1"
          style={{ color: '#999494' }}
        >
          .
        </span>
        <span
          data-loading-dot="1"
          className="jogo-ellipsis-dot jogo-ellipsis-dot-2"
          style={{ color: '#999494' }}
        >
          .
        </span>
        <span
          data-loading-dot="2"
          className="jogo-ellipsis-dot jogo-ellipsis-dot-3"
          style={{ color: '#999494' }}
        >
          .
        </span>
      </span>
    </p>
  );
};
