import React from 'react';

interface IconProps {
  className?: string;
  size?: number;
}

/**
 * Flecha sólida de desplegable: hacia la derecha cuando cerrado, hacia abajo cuando abierto.
 */
export const UsersDropdownArrow: React.FC<{ isOpen: boolean; className?: string; size?: number }> = ({
  isOpen,
  className = '',
  size = 10,
}) => (
  <svg
    width={size}
    height={size}
    viewBox="0 0 12 12"
    fill="none"
    xmlns="http://www.w3.org/2000/svg"
    className={`transition-transform duration-150 ${isOpen ? 'rotate-90' : 'rotate-0'} ${className}`}
    aria-hidden="true"
  >
    <path
      d="M4.2 2.4L8.4 6L4.2 9.6C3.85 9.9 3.3 9.65 3.3 9.18V2.82C3.3 2.35 3.85 2.1 4.2 2.4Z"
      fill="currentColor"
    />
  </svg>
);

/**
 * Ícono sólido de usuario para el botón flotante de alta.
 */
export const UsersSolidPersonIcon: React.FC<IconProps> = ({ className = '', size = 25 }) => (
  <svg
    width={size}
    height={size}
    viewBox="0 0 24 24"
    fill="none"
    xmlns="http://www.w3.org/2000/svg"
    className={className}
    aria-hidden="true"
  >
    <path
      d="M12 12C14.4853 12 16.5 9.98528 16.5 7.5C16.5 5.01472 14.4853 3 12 3C9.51472 3 7.5 5.01472 7.5 7.5C7.5 9.98528 9.51472 12 12 12Z"
      fill="currentColor"
    />
    <path
      d="M4.5 19.25C4.5 15.9363 7.85786 13.75 12 13.75C16.1421 13.75 19.5 15.9363 19.5 19.25C19.5 19.9404 18.9404 20.5 18.25 20.5H5.75C5.05964 20.5 4.5 19.9404 4.5 19.25Z"
      fill="currentColor"
    />
  </svg>
);

/**
 * Ícono de menú de dos líneas (superior más larga, inferior más corta) exclusivo de la pantalla Usuarios.
 */
export const UsersMenuIcon: React.FC<IconProps> = ({ className = '', size = 24 }) => (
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
