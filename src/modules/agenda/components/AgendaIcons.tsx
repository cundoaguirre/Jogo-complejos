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
