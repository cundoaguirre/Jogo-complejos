import React from 'react';
import { Clock } from 'lucide-react';
import { resolveMatchListCardDisplay } from '../formatters/agendaDisplayFormatters';
import type { MatchListCardProps } from '../types/agenda.types';
import { AgendaMatchStatusBadge } from './AgendaMatchStatusBadge';

// Componente de Tarjeta de Turno en Lista (Grilla de Alineación 2 Columnas x 3 Filas)
export const MatchListCard: React.FC<MatchListCardProps> = ({
  match,
  category,
  courtsCount,
  onClick,
  displayClientName,
  resolvedTemporal,
}) => {
  const {
    clientName,
    courtName,
    showCourt,
    deposit,
    totalPrice,
    formattedDateTime,
  } = resolveMatchListCardDisplay({
    match,
    courtsCount,
    displayClientName,
    resolvedTemporal,
  });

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
      className="px-3.5 py-3 hover:bg-black/[0.02] dark:hover:bg-slate-800/40 transition-colors cursor-pointer flex flex-col justify-between gap-1 border-b border-black/[0.04] dark:border-slate-800 last:border-b-0"
    >
      {/* Fila 1 (Superior): Fecha y hora legible (izq.) <---> Badge de Estado (der.) */}
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-1.5 text-[#999494] dark:text-slate-400 text-[11px] sm:text-xs font-normal truncate tabular-nums">
          <Clock size={12} className="text-[#999494] shrink-0" />
          <span className="truncate">{formattedDateTime}</span>
        </div>
        <div className="shrink-0">
          <AgendaMatchStatusBadge category={category} />
        </div>
      </div>

      {/* Fila 2 (Media): Nombre del cliente en negrita (izq.) <---> Monto total del turno (der.) */}
      <div className="flex items-center justify-between gap-2">
        <span className="font-bold text-[#535353] dark:text-white text-xs sm:text-sm truncate">
          {clientName}
        </span>
        <span className="font-bold text-black dark:text-white text-xs sm:text-sm tabular-nums shrink-0">
          ${totalPrice.toLocaleString('es-AR')}
        </span>
      </div>

      {/* Fila 3 (Inferior): Nombre de la cancha (izq., visible solo si hay >1 cancha registrada) <---> Seña abonada (der.) */}
      <div className="flex items-center justify-between gap-2 min-h-[1rem]">
        <div className="text-[11px] sm:text-xs text-[#999494] dark:text-slate-400 font-normal truncate">
          {showCourt ? courtName : ''}
        </div>
        <div className="text-[11px] sm:text-xs font-medium shrink-0 tabular-nums">
          {deposit > 0 ? (
            <span className="text-[#129D44] dark:text-emerald-400 font-semibold">
              Seña: ${deposit.toLocaleString('es-AR')}
            </span>
          ) : (
            <span className="text-[#999494] dark:text-slate-500">
              Seña: $0
            </span>
          )}
        </div>
      </div>
    </div>
  );
};
