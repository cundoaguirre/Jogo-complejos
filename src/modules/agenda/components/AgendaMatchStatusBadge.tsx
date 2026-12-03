import React from 'react';
import type { AgendaMatchStatusBadgeProps } from '../types/agenda.types';

export const AgendaMatchStatusBadge: React.FC<AgendaMatchStatusBadgeProps> = ({
  category,
}) => {
  if (category === 'en_juego') {
    return (
      <div className="flex items-center gap-1.5 text-red-600 dark:text-red-400 font-bold text-[11px] sm:text-xs">
        <span className="w-1.5 h-1.5 rounded-full bg-red-500" />
        <span>En juego</span>
      </div>
    );
  }

  if (category === 'proximos') {
    return (
      <span className="text-[#062EFC] dark:text-[#6680FF] font-bold text-[11px] sm:text-xs">
        Próximo
      </span>
    );
  }

  if (category === 'jugados') {
    return (
      <span className="text-[#129D44] dark:text-emerald-400 font-bold text-[11px] sm:text-xs">
        Jugado
      </span>
    );
  }

  return (
    <span className="text-[#999494] dark:text-slate-400 font-bold text-[11px] sm:text-xs">
      Cancelado
    </span>
  );
};
