import React from 'react';

interface IconProps {
  className?: string;
  size?: number;
}

/**
 * Icono sólido de usuario para bloques de reserva en la grilla de Agenda.
 */
export const AgendaUserSolidIcon: React.FC<IconProps> = ({
  className = '',
  size = 11,
}) => (
  <svg
    width={size}
    height={size}
    viewBox="0 0 20 20"
    fill="none"
    xmlns="http://www.w3.org/2000/svg"
    className={className}
    aria-hidden="true"
  >
    <circle cx="10" cy="6.25" r="3.5" fill="currentColor" />
    <path
      d="M3.75 16.5C3.75 13.4624 6.54822 11.25 10 11.25C13.4518 11.25 16.25 13.4624 16.25 16.5C16.25 17.0523 15.8023 17.5 15.25 17.5H4.75C4.19772 17.5 3.75 17.0523 3.75 16.5Z"
      fill="currentColor"
    />
  </svg>
);

/**
 * Icono sólido de calendario con cuadrícula limpia para el FAB de Agenda.
 */
export const AgendaCalendarSolidIcon: React.FC<IconProps> = ({
  className = '',
  size = 26,
}) => (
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
      d="M7.5 3C7.91421 3 8.25 3.33579 8.25 3.75V5H15.75V3.75C15.75 3.33579 16.0858 3 16.5 3C16.9142 3 17.25 3.33579 17.25 3.75V5H18.5C19.8807 5 21 6.11929 21 7.5V9H3V7.5C3 6.11929 4.11929 5 5.5 5H6.75V3.75C6.75 3.33579 7.08579 3 7.5 3Z"
      fill="currentColor"
    />
    <path
      fillRule="evenodd"
      clipRule="evenodd"
      d="M3 10.5H21V18.5C21 19.8807 19.8807 21 18.5 21H5.5C4.11929 21 3 19.8807 3 18.5V10.5ZM6.5 12.75C6.08579 12.75 5.75 13.0858 5.75 13.5V14.5C5.75 14.9142 6.08579 15.25 6.5 15.25H7.75C8.16421 15.25 8.5 14.9142 8.5 14.5V13.5C8.5 13.0858 8.16421 12.75 7.75 12.75H6.5ZM11.375 12.75C10.9608 12.75 10.625 13.0858 10.625 13.5V14.5C10.625 14.9142 10.9608 15.25 11.375 15.25H12.625C13.0392 15.25 13.375 14.9142 13.375 14.5V13.5C13.375 13.0858 13.0392 12.75 12.625 12.75H11.375ZM16.25 12.75C15.8358 12.75 15.5 13.0858 15.5 13.5V14.5C15.5 14.9142 15.8358 15.25 16.25 15.25H17.5C17.9142 15.25 18.25 14.9142 18.25 14.5V13.5C18.25 13.0858 17.9142 12.75 17.5 12.75H16.25ZM6.5 16.5C6.08579 16.5 5.75 16.8358 5.75 17.25V18.25C5.75 18.6642 6.08579 19 6.5 19H7.75C8.16421 19 8.5 18.6642 8.5 18.25V17.25C8.5 16.8358 8.16421 16.5 7.75 16.5H6.5ZM11.375 16.5C10.9608 16.5 10.625 16.8358 10.625 17.25V18.25C10.625 18.6642 10.9608 19 11.375 19H12.625C13.0392 19 13.375 18.6642 13.375 18.25V17.25C13.375 16.8358 13.0392 16.5 12.625 16.5H11.375ZM16.25 16.5C15.8358 16.5 15.5 16.8358 15.5 17.25V18.25C15.5 18.6642 15.8358 19 16.25 19H17.5C17.9142 19 18.25 18.6642 18.25 18.25V17.25C18.25 16.8358 17.9142 16.5 17.5 16.5H16.25Z"
      fill="currentColor"
    />
  </svg>
);

/**
 * Icono sólido de reloj para fila de horario en tarjetas de Lista de Agenda.
 */
export const AgendaClockSolidIcon: React.FC<IconProps> = ({
  className = '',
  size = 9.5,
}) => (
  <svg
    width={size}
    height={size}
    viewBox="0 0 20 20"
    fill="none"
    xmlns="http://www.w3.org/2000/svg"
    className={className}
    aria-hidden="true"
  >
    <path
      fillRule="evenodd"
      clipRule="evenodd"
      d="M10 18.5C14.6944 18.5 18.5 14.6944 18.5 10C18.5 5.30558 14.6944 1.5 10 1.5C5.30558 1.5 1.5 5.30558 1.5 10C1.5 14.6944 5.30558 18.5 10 18.5ZM10.8 5.25C10.8 4.80817 10.4418 4.45 10 4.45C9.55817 4.45 9.2 4.80817 9.2 5.25V10C9.2 10.2739 9.34014 10.5287 9.57128 10.6758L12.7713 12.7121C13.1441 12.9494 13.6386 12.8395 13.8758 12.4667C14.1131 12.0939 14.0033 11.5994 13.6305 11.3621L10.8 9.56091V5.25Z"
      fill="currentColor"
    />
  </svg>
);

/**
 * Icono sólido de cancha de fútbol para fila de cancha en tarjetas de Lista de Agenda.
 */
export const AgendaPitchSolidIcon: React.FC<IconProps> = ({
  className = '',
  size = 9.5,
}) => (
  <svg
    width={size}
    height={size}
    viewBox="0 0 20 20"
    fill="none"
    xmlns="http://www.w3.org/2000/svg"
    className={className}
    aria-hidden="true"
  >
    <path
      fillRule="evenodd"
      clipRule="evenodd"
      d="M2.2 3.8C1.53726 3.8 1 4.33726 1 5V15C1 15.6627 1.53726 16.2 2.2 16.2H17.8C18.4627 16.2 19 15.6627 19 15V5C19 4.33726 18.4627 3.8 17.8 3.8H2.2ZM9.4 5V7.78C8.36 8.05 7.6 8.94 7.6 10C7.6 11.06 8.36 11.95 9.4 12.22V15H10.6V12.22C11.64 11.95 12.4 11.06 12.4 10C12.4 8.94 11.64 8.05 10.6 7.78V5H9.4ZM10 8.85C9.36487 8.85 8.85 9.36487 8.85 10C8.85 10.6351 9.36487 11.15 10 11.15C10.6351 11.15 11.15 10.6351 11.15 10C11.15 9.36487 10.6351 8.85 10 8.85ZM2.2 7.1H4.8C5.24183 7.1 5.6 7.45817 5.6 7.9V12.1C5.6 12.5418 5.24183 12.9 4.8 12.9H2.2V11.8H4.5V8.2H2.2V7.1ZM17.8 7.1H15.2C14.7582 7.1 14.4 7.45817 14.4 7.9V12.1C14.4 12.5418 14.7582 12.9 15.2 12.9H17.8V11.8H15.5V8.2H17.8V7.1Z"
      fill="currentColor"
    />
  </svg>
);

/**
 * Flecha sólida de desplegable para secciones colapsables de Lista de Agenda:
 * apunta a la derecha cuando está colapsada y hacia abajo cuando está expandida.
 */
export const AgendaCaretSolidIcon: React.FC<{
  isCollapsed: boolean;
  className?: string;
  size?: number;
}> = ({ isCollapsed, className = '', size = 10 }) => (
  <svg
    width={size}
    height={size}
    viewBox="0 0 12 12"
    fill="none"
    xmlns="http://www.w3.org/2000/svg"
    className={`transition-transform duration-150 ${isCollapsed ? 'rotate-0' : 'rotate-90'} ${className}`}
    aria-hidden="true"
  >
    <path
      d="M4.2 2.4L8.4 6L4.2 9.6C3.85 9.9 3.3 9.65 3.3 9.18V2.82C3.3 2.35 3.85 2.1 4.2 2.4Z"
      fill="currentColor"
    />
  </svg>
);

