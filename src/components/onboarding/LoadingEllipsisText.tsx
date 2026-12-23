import React from 'react';

interface LoadingEllipsisTextProps {
  className?: string;
  /** 'light' para superponer sobre la imagen de carga (blanco, 15px, negrita, sombra suave). 'dark' para fallback sobre fondo blanco. */
  tone?: 'light' | 'dark';
}

/**
 * Indicador «Cargando...» con palabra estática y tres caracteres de puntuación reales
 * alineados sobre la línea base del texto.
 *
 * Combina aparición secuencial y movimiento ondulatorio sutil en cada punto
 * mediante CSS (opacity + translateY), respetando prefers-reduced-motion.
 * Los puntos permanecen en flujo normal con ancho reservado para que «Cargando»
 * no cambie de posición horizontal mientras se animan.
 */
export const LoadingEllipsisText: React.FC<LoadingEllipsisTextProps> = ({
  className = '',
  tone = 'light',
}) => {
  const isLight = tone === 'light';
  const textColor = isLight ? '#FFFFFF' : '#999494';

  return (
    <p
      role="status"
      aria-live="polite"
      data-transition-loading="true"
      className={`m-0 font-['Source_Sans_3',system-ui,sans-serif] leading-[1.3] select-none text-center ${
        isLight ? 'text-[15px] font-bold' : 'text-[12px] font-normal'
      } ${className}`}
      style={{
        color: textColor,
        textShadow: isLight ? '0 1px 4px rgba(0, 0, 0, 0.45)' : undefined,
      }}
    >
      <span>Cargando</span>
      <span aria-hidden="true" className="inline">
        <span
          data-loading-dot="0"
          className="jogo-ellipsis-dot jogo-ellipsis-dot-1"
          style={{ color: textColor }}
        >
          .
        </span>
        <span
          data-loading-dot="1"
          className="jogo-ellipsis-dot jogo-ellipsis-dot-2"
          style={{ color: textColor }}
        >
          .
        </span>
        <span
          data-loading-dot="2"
          className="jogo-ellipsis-dot jogo-ellipsis-dot-3"
          style={{ color: textColor }}
        >
          .
        </span>
      </span>
    </p>
  );
};
