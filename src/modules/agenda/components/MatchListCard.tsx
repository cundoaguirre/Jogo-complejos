import React from 'react';
import { Clock } from 'lucide-react';
import { formatListCardDateTime } from '../formatters/agendaDisplayFormatters';
import type { MatchListCardProps } from '../types/agenda.types';

// Componente de Tarjeta de Turno en Lista (Grilla de Alineación 2 Columnas x 3 Filas)
export const MatchListCard: React.FC<MatchListCardProps> = ({
  match,
  category,
  courtsCount,
  onClick,
  displayClientName,
  resolvedTemporal,
}) => {
  const deposit = Number(match.deposit ?? match.amount_paid ?? 0);
  const totalPrice = Number(match.price_total ?? match.price ?? 0);
  const clientName = displayClientName || match.host_name || match.userName || (match as any).user_name || (match as any).clientName || 'Cliente';
  const courtName = match.courtName || match.court_name || 'Cancha';
  const showCourt = courtsCount > 1;

  const fallbackDate = match.date || (match.start_time ? String(match.start_time).split('T')[0] : '');
  const fallbackTime = match.startTime || (match.start_time && match.start_time.includes('T') ? match.start_time.split('T')[1].substring(0, 5) : '');

  const matchDate =
    resolvedTemporal?.valid && resolvedTemporal.startCalendarDate
      ? resolvedTemporal.startCalendarDate
      : fallbackDate;
  const matchTime =
    resolvedTemporal?.valid && resolvedTemporal.startTime
      ? resolvedTemporal.startTime
      : fallbackTime;

  return (
    <div
      onClick={onClick}
      className="p-3 sm:p-3.5 hover:bg-gray-50/70 dark:hover:bg-slate-800/40 transition-colors cursor-pointer flex flex-col justify-between gap-1 border-b border-gray-100 dark:border-slate-800 last:border-b-0"
    >
      {/* Fila 1 (Superior): Fecha y hora legible (izq.) <---> Badge de Estado (der.) */}
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-1.5 text-gray-500 dark:text-slate-400 text-xs sm:text-sm lg:text-base font-medium truncate">
          <Clock size={13} className="text-gray-400 shrink-0" />
          <span className="truncate">{formatListCardDateTime(matchDate, matchTime)}</span>
        </div>
        <div className="shrink-0">
          {category === 'en_juego' && (
            <div className="flex items-center gap-1.5 text-red-600 dark:text-red-400 font-bold text-xs lg:text-sm lg:px-2.5 lg:py-0.5 rounded-full animate-pulse">
              <span className="w-2 h-2 rounded-full bg-red-500" />
              <span>En juego</span>
            </div>
          )}
          {category === 'proximos' && (
            <span className="text-[#062EFC] dark:text-[#6680FF] font-bold text-xs lg:text-sm lg:px-2.5 lg:py-0.5 rounded-full">
              Próximo
            </span>
          )}
          {category === 'jugados' && (
            <span className="text-emerald-600 dark:text-emerald-400 font-bold text-xs lg:text-sm lg:px-2.5 lg:py-0.5 rounded-full">
              Jugado
            </span>
          )}
          {category === 'cancelados' && (
            <span className="text-gray-500 dark:text-slate-400 font-bold text-xs lg:text-sm lg:px-2.5 lg:py-0.5 rounded-full">
              Cancelado
            </span>
          )}
        </div>
      </div>

      {/* Fila 2 (Media): Nombre del cliente en negrita (izq.) <---> Monto total del turno (der.) */}
      <div className="flex items-center justify-between gap-2">
        <span className="font-extrabold text-gray-900 dark:text-white text-sm sm:text-base lg:text-lg truncate">
          {clientName}
        </span>
        <span className="font-extrabold text-gray-900 dark:text-white text-sm sm:text-base lg:text-lg font-mono shrink-0">
          ${totalPrice.toLocaleString()}
        </span>
      </div>

      {/* Fila 3 (Inferior): Nombre de la cancha (izq., visible solo si hay >1 cancha registrada) <---> Seña abonada (der.) */}
      <div className="flex items-center justify-between gap-2 min-h-[1.25rem]">
        <div className="text-xs lg:text-sm text-gray-500 dark:text-slate-400 font-semibold truncate">
          {showCourt ? courtName : ''}
        </div>
        <div className="text-xs lg:text-sm font-semibold shrink-0">
          {deposit > 0 ? (
            <span className="text-emerald-600 dark:text-emerald-400 font-semibold">
              Seña: ${deposit.toLocaleString()}
            </span>
          ) : (
            <span className="text-gray-400 dark:text-slate-500">
              Seña: $0
            </span>
          )}
        </div>
      </div>
    </div>
  );
};
