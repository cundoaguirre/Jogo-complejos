import React from 'react';

interface IconProps {
  className?: string;
  size?: number;
}

/**
 * Icono sólido de billetera para tarjeta Caja.
 */
export const FinanceWalletIcon: React.FC<IconProps> = ({ className = '', size = 20 }) => (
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
      d="M4 6.75C4 5.23122 5.23122 4 6.75 4H17.25C18.7688 4 20 5.23122 20 6.75V7.5H16.5C14.8431 7.5 13.5 8.84315 13.5 10.5V13.5C13.5 15.1569 14.8431 16.5 16.5 16.5H20V17.25C20 18.7688 18.7688 20 17.25 20H6.75C5.23122 20 4 18.7688 4 17.25V6.75Z"
      fill="currentColor"
    />
    <path
      d="M16.5 9C15.6716 9 15 9.67157 15 10.5V13.5C15 14.3284 15.6716 15 16.5 15H20.25C20.6642 15 21 14.6642 21 14.25V9.75C21 9.33579 20.6642 9 20.25 9H16.5ZM17.5 13C16.9477 13 16.5 12.5523 16.5 12C16.5 11.4477 16.9477 11 17.5 11C18.0523 11 18.5 11.4477 18.5 12C18.5 12.5523 18.0523 13 17.5 13Z"
      fill="currentColor"
    />
  </svg>
);

/**
 * Icono sólido de mostrador / caja registradora para el FAB de POS.
 */
export const FinanceCashRegisterIcon: React.FC<IconProps> = ({ className = '', size = 26 }) => (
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
      d="M15 3.5C14.4477 3.5 14 3.94772 14 4.5V6.5C14 7.05228 14.4477 7.5 15 7.5H16V9H14V8.5C14 7.94772 13.5523 7.5 13 7.5H6C5.44772 7.5 5 7.94772 5 8.5V11.2L3.3 14.35C3.10345 14.7145 3 15.1225 3 15.5368V16.5C3 17.0523 3.44772 17.5 4 17.5H20C20.5523 17.5 21 17.0523 21 16.5V15.5368C21 15.1225 20.8966 14.7145 20.7 14.35L19 11.2V9.5C19 9.22386 18.7761 9 18.5 9H17.5V7.5H19C19.5523 7.5 20 7.05228 20 6.5V4.5C20 3.94772 19.5523 3.5 19 3.5H15ZM7.25 10H11.75C12.1642 10 12.5 10.3358 12.5 10.75C12.5 11.1642 12.1642 11.5 11.75 11.5H7.25C6.83579 11.5 6.5 11.1642 6.5 10.75C6.5 10.3358 6.83579 10 7.25 10ZM6.75 13.25H8.25V14.5H6.75V13.25ZM9.75 13.25H11.25V14.5H9.75V13.25ZM12.75 13.25H14.25V14.5H12.75V13.25ZM15.75 13.25H17.25V14.5H15.75V13.25Z"
      fill="currentColor"
    />
    <path
      d="M3.5 18.75C3.5 18.3358 3.83579 18 4.25 18H19.75C20.1642 18 20.5 18.3358 20.5 18.75V20C20.5 20.5523 20.0523 21 19.5 21H4.5C3.94772 21 3.5 20.5523 3.5 20V18.75ZM10.5 19.25C10.2239 19.25 10 19.4739 10 19.75C10 20.0261 10.2239 20.25 10.5 20.25H13.5C13.7761 20.25 14 20.0261 14 19.75C14 19.4739 13.7761 19.25 13.5 19.25H10.5Z"
      fill="currentColor"
    />
  </svg>
);

/**
 * Icono sólido de tienda/mostrador (para ítems POS y métrica Mostrador).
 */
export const FinanceStoreSolidIcon: React.FC<IconProps> = ({ className = '', size = 19 }) => (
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
      d="M4.6 4.5C4.88 3.6 5.71 3 6.65 3H17.35C18.29 3 19.12 3.6 19.4 4.5L20.8 9C21.15 10.12 20.31 11.25 19.14 11.25C18.27 11.25 17.52 10.69 17.26 9.87C17 10.69 16.25 11.25 15.38 11.25C14.51 11.25 13.76 10.69 13.5 9.87C13.24 10.69 12.49 11.25 11.62 11.25C10.75 11.25 10 10.69 9.74 9.87C9.48 10.69 8.73 11.25 7.86 11.25C6.99 11.25 6.24 10.69 5.98 9.87C5.72 10.69 4.97 11.25 4.1 11.25C2.93 11.25 2.09 10.12 2.44 9L4.6 4.5Z"
      fill="currentColor"
    />
    <path
      d="M4.5 12.75H19.5V19C19.5 20.1046 18.6046 21 17.5 21H6.5C5.39543 21 4.5 20.1046 4.5 19V12.75ZM9.5 15.25C9.08579 15.25 8.75 15.5858 8.75 16V19.5H15.25V16C15.25 15.5858 14.9142 15.25 14.5 15.25H9.5Z"
      fill="currentColor"
    />
  </svg>
);

/**
 * Icono sólido de calendario/reserva para Agenda y movimientos de cancha.
 */
export const FinanceCalendarSolidIcon: React.FC<IconProps> = ({ className = '', size = 19 }) => (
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
      d="M3 10.5H21V18.5C21 19.8807 19.8807 21 18.5 21H5.5C4.11929 21 3 19.8807 3 18.5V10.5ZM15.5303 13.7803C15.8232 13.4874 15.8232 13.0126 15.5303 12.7197C15.2374 12.4268 14.7626 12.4268 14.4697 12.7197L11 16.1893L9.53033 14.7197C9.23744 14.4268 8.76256 14.4268 8.46967 14.7197C8.17678 15.0126 8.17678 15.4874 8.46967 15.7803L10.4697 17.7803C10.7626 18.0732 11.2374 18.0732 11.5303 17.7803L15.5303 13.7803Z"
      fill="currentColor"
    />
  </svg>
);

/**
 * Icono sólido de gasto / egreso administrativo (maletín).
 */
export const FinanceExpenseSolidIcon: React.FC<IconProps> = ({ className = '', size = 19 }) => (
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
      d="M9.5 3.5C8.67157 3.5 8 4.17157 8 5V6.5H5.5C4.11929 6.5 3 7.61929 3 9V11.5H21V9C21 7.61929 19.8807 6.5 18.5 6.5H16V5C16 4.17157 15.3284 3.5 14.5 3.5H9.5ZM9.5 5H14.5V6.5H9.5V5Z"
      fill="currentColor"
    />
    <path
      d="M3 13H10V13.75C10 14.4404 10.5596 15 11.25 15H12.75C13.4404 15 14 14.4404 14 13.75V13H21V18.5C21 19.8807 19.8807 21 18.5 21H5.5C4.11929 21 3 19.8807 3 18.5V13Z"
      fill="currentColor"
    />
  </svg>
);

/**
 * Icono sólido de compra de inventario / mercadería.
 */
export const FinancePurchaseSolidIcon: React.FC<IconProps> = ({ className = '', size = 19 }) => (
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
      d="M11.25 2.75L4 6.5V17.25L11.25 21.25V10.5L18.5 6.75L11.25 2.75Z"
      fill="currentColor"
      fillOpacity="0.92"
    />
    <path
      d="M12.75 10.5V21.25L20 17.25V6.75L12.75 10.5Z"
      fill="currentColor"
    />
  </svg>
);

/**
 * Icono sólido circular $ para Por cobrar.
 */
export const FinanceCoinCircleIcon: React.FC<IconProps> = ({ className = '', size = 14 }) => (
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
      d="M10 18C14.4183 18 18 14.4183 18 10C18 5.58172 14.4183 2 10 2C5.58172 2 2 5.58172 2 10C2 14.4183 5.58172 18 10 18ZM10.75 5.75C10.75 5.33579 10.4142 5 10 5C9.58579 5 9.25 5.33579 9.25 5.75V6.15836C8.11805 6.37464 7.25 7.25122 7.25 8.375C7.25 9.65401 8.32924 10.5174 9.76672 10.7685L10.312 10.8638C11.119 11.0048 11.5 11.3757 11.5 11.875C11.5 12.4267 10.9039 12.875 10 12.875C9.3279 12.875 8.83842 12.5961 8.63457 12.2758C8.41214 11.9263 7.94827 11.8232 7.59876 12.0456C7.24925 12.268 7.14615 12.7319 7.36858 13.0814C7.75231 13.6844 8.44267 14.1292 9.25 14.2895V14.75C9.25 15.1642 9.58579 15.5 10 15.5C10.4142 15.5 10.75 15.1642 10.75 14.75V14.2869C11.9693 14.0757 13 13.1539 13 11.875C13 10.453 11.8421 9.61029 10.5701 9.38807L10.0248 9.2928C9.0928 9.12998 8.75 8.77177 8.75 8.375C8.75 7.9182 9.21023 7.5 10 7.5C10.5471 7.5 10.9426 7.72146 11.153 7.97182C11.4193 8.28879 11.8923 8.32976 12.2093 8.06338C12.5263 7.797 12.5673 7.32404 12.3009 7.00707C11.9234 6.55794 11.3849 6.26365 10.75 6.13561V5.75Z"
      fill="currentColor"
    />
  </svg>
);

/**
 * Icono sólido de intercambio bidireccional para Por pagar.
 */
export const FinanceSwapArrowsIcon: React.FC<IconProps> = ({ className = '', size = 14 }) => (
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
      d="M12.2 3.2C12.55 2.85 13.12 2.85 13.47 3.2L16.7 6.43C17.05 6.78 17.05 7.35 16.7 7.7L13.47 10.93C13.12 11.28 12.55 11.28 12.2 10.93C11.85 10.58 11.85 10.01 12.2 9.66L13.86 8H4.5C3.95 8 3.5 7.55 3.5 7C3.5 6.45 3.95 6 4.5 6H13.86L12.2 4.34C11.85 3.99 11.85 3.55 12.2 3.2Z"
      fill="currentColor"
    />
    <path
      d="M7.8 9.07C7.45 8.72 6.88 8.72 6.53 9.07L3.3 12.3C2.95 12.65 2.95 13.22 3.3 13.57L6.53 16.8C6.88 17.15 7.45 17.15 7.8 16.8C8.15 16.45 8.15 15.88 7.8 15.53L6.14 13.87H15.5C16.05 13.87 16.5 13.42 16.5 12.87C16.5 12.32 16.05 11.87 15.5 11.87H6.14L7.8 10.21C8.15 9.86 8.15 9.42 7.8 9.07Z"
      fill="currentColor"
    />
  </svg>
);

/**
 * Flecha sólida de desplegable: hacia la derecha cuando cerrado, hacia abajo cuando abierto.
 */
export const FinanceDropdownArrow: React.FC<{ isOpen: boolean; className?: string; size?: number }> = ({
  isOpen,
  className = '',
  size = 10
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
