import React from 'react';
import { cn } from '../../../lib/utils';
import { resolveMatchListCardDisplay } from '../formatters/agendaDisplayFormatters';
import type { MatchListCardProps } from '../types/agenda.types';
import {
  AgendaClockSolidIcon,
  AgendaPitchSolidIcon,
  AgendaUserSolidIcon,
} from './AgendaIcons';

// Componente de Tarjeta de Turno en Lista (3 líneas izquierda + monto total y estado de pago derecha)
export const MatchListCard: React.FC<MatchListCardProps> = ({
  match,
  category,
  courtsCount,
  onClick,
  displayClientName,
  resolvedTemporal,
  timeZone,
  nowMs,
}) => {
  const {
    clientName,
    courtName,
    showCourt,
    deposit,
    totalPrice,
    isFullyPaid,
    formattedDateTime,
  } = resolveMatchListCardDisplay({
    match,
    courtsCount,
    displayClientName,
    resolvedTemporal,
    timeZone,
    nowMs,
  });

  const isCancelled = category === 'cancelados';

  return (
    <div
      role="button"
      tabIndex={0}
      onClick={onClick}
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          onClick();
        }
      }}
      className={cn(
        'px-7 py-3 transition-colors cursor-pointer flex flex-col gap-1 border-0 outline-none shadow-none select-none',
        isCancelled
          ? 'bg-[#FFEBEB] hover:bg-[#FCE0E0] dark:bg-red-950/30 dark:hover:bg-red-950/40'
          : 'bg-[#FFFFFF] hover:bg-black/[0.02] dark:bg-slate-900 dark:hover:bg-slate-800/40'
      )}
    >
      {/* Fila 1: Icono usuario sólido + Nombre (izq.) <---> Monto total (der.) */}
      <div className="flex items-center justify-between gap-2 min-w-0">
        <div className="flex items-center gap-1.5 min-w-0 flex-1">
          <AgendaUserSolidIcon
            size={9.5}
            className="text-[#999494] dark:text-slate-400 shrink-0"
          />
          <span className="font-bold text-[9.5px] leading-tight text-[#999494] dark:text-slate-200 truncate">
            {clientName}
          </span>
        </div>
        <span className="font-bold text-[9.5px] leading-tight text-[#999494] dark:text-slate-200 tabular-nums shrink-0">
          ${totalPrice.toLocaleString('es-AR')}
        </span>
      </div>

      {/* Fila 2: Icono reloj sólido + Fecha y horario */}
      <div className="flex items-center gap-1.5 min-w-0 text-[#999494] dark:text-slate-400 text-[8px] leading-tight font-normal tabular-nums">
        <AgendaClockSolidIcon
          size={9.5}
          className="text-[#999494] dark:text-slate-400 shrink-0"
        />
        <span className="truncate">{formattedDateTime}</span>
      </div>

      {/* Fila 3: Icono cancha sólido + Nombre de cancha (izq.) <---> Estado de pago real (der.) */}
      <div className="flex items-center justify-between gap-2 min-w-0">
        <div className="flex items-center gap-1.5 min-w-0 flex-1 text-[8px] leading-tight font-normal text-[#999494] dark:text-slate-400">
          {showCourt ? (
            <>
              <AgendaPitchSolidIcon
                size={9.5}
                className="text-[#999494] dark:text-slate-400 shrink-0"
              />
              <span className="truncate">{courtName}</span>
            </>
          ) : null}
        </div>
        <div className="shrink-0 flex items-center">
          {isFullyPaid ? (
            <span className="inline-flex items-center justify-center rounded-full bg-[#062EFC] text-white text-[8px] font-normal leading-none px-2.5 py-[3px] border-0 shadow-none">
              Pagado
            </span>
          ) : (
            <span className="text-[8px] leading-tight font-normal text-red-600 dark:text-red-400 tabular-nums">
              Seña: ${deposit.toLocaleString('es-AR')}
            </span>
          )}
        </div>
      </div>
    </div>
  );
};
