import React from 'react';

export interface MenuIconProps {
  className?: string;
  size?: number;
}

/**
 * Ícono compartido del menú de navegación principal: dos líneas horizontales
 * (superior más larga, inferior visiblemente más corta).
 */
export const MenuIcon: React.FC<MenuIconProps> = ({ className = '', size = 24 }) => (
  <svg
    width={size}
    height={size}
    viewBox="0 0 24 24"
    fill="none"
    xmlns="http://www.w3.org/2000/svg"
    className={className}
    aria-hidden="true"
  >
    <line
      x1="3"
      y1="8.5"
      x2="21"
      y2="8.5"
      stroke="currentColor"
      strokeWidth="2.5"
      strokeLinecap="round"
    />
    <line
      x1="3"
      y1="15.5"
      x2="13"
      y2="15.5"
      stroke="currentColor"
      strokeWidth="2.5"
      strokeLinecap="round"
    />
  </svg>
);
