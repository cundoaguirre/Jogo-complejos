import React from 'react';
import { cn } from '../../../lib/utils';
import type { Court } from '../../../types';

export interface AgendaCourtSelectorCardProps {
  courts: Court[];
  selectedCourtIds: Array<string | number>;
  onToggleCourt: (courtId: string | number) => void;
}

export const AgendaCourtSelectorCard: React.FC<AgendaCourtSelectorCardProps> = ({
  courts,
  selectedCourtIds,
  onToggleCourt,
}) => {
  return (
    <div className="shrink-0 bg-[#FFFFFF] dark:bg-slate-900 rounded-[6px] border-0 shadow-[0_0_1px_rgba(0,0,0,0.05)] px-2 py-1.5 flex items-center gap-1.5 overflow-x-auto no-scrollbar">
      {courts.map((court, cIdx) => {
        const isSelected = selectedCourtIds.some((id) => String(id) === String(court.id));
        return (
          <button
            type="button"
            key={`sched-court-tab-${court.id || cIdx}-${cIdx}`}
            onClick={() => onToggleCourt(court.id)}
            className={cn(
              'flex-1 py-1.5 px-3.5 lg:py-2 lg:px-4 rounded-full text-[9.5px] md:text-xs font-bold whitespace-nowrap flex items-center justify-center gap-1.5 cursor-pointer transition-colors',
              isSelected
                ? 'bg-[#129D44] text-white'
                : 'bg-transparent text-[#999494] hover:text-[#535353] dark:text-slate-400 dark:hover:text-slate-200'
            )}
            title={isSelected ? 'Toca para ocultar columna' : 'Toca para comparar columna'}
          >
            <span className="w-1 h-1 rounded-full bg-current shrink-0 opacity-90" aria-hidden="true" />
            <span className="truncate">{court.name}</span>
          </button>
        );
      })}
    </div>
  );
};
