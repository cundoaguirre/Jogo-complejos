import React from 'react';
import { cn } from '../../../lib/utils';
import type { ScheduleViewMode } from '../types/agenda.types';

export interface AgendaViewSelectorProps {
  viewMode: ScheduleViewMode;
  onChangeViewMode: (mode: ScheduleViewMode) => void;
  slotHeight: number;
  onZoomStep: (delta: number) => void;
}

export const AgendaViewSelector: React.FC<AgendaViewSelectorProps> = ({
  viewMode,
  onChangeViewMode,
  slotHeight,
  onZoomStep,
}) => {
  return (
    <div className="flex items-center justify-between px-0 relative lg:hidden">
      <div className="flex items-center gap-5 sm:gap-6">
        <button
          type="button"
          onClick={() => onChangeViewMode('calendar')}
          className={cn(
            'transition-colors cursor-pointer pb-1.5 border-b-[2.5px] whitespace-nowrap text-[14px] md:text-base leading-snug',
            viewMode === 'calendar'
              ? 'font-bold text-black dark:text-white border-black dark:border-white'
              : 'font-normal text-[#999494] hover:text-[#535353] dark:text-slate-400 border-transparent'
          )}
        >
          Calendario
        </button>
        <button
          type="button"
          onClick={() => onChangeViewMode('list')}
          className={cn(
            'transition-colors cursor-pointer pb-1.5 border-b-[2.5px] whitespace-nowrap text-[14px] md:text-base leading-snug',
            viewMode === 'list'
              ? 'font-bold text-black dark:text-white border-black dark:border-white'
              : 'font-normal text-[#999494] hover:text-[#535353] dark:text-slate-400 border-transparent'
          )}
        >
          Lista
        </button>
      </div>

      {viewMode === 'calendar' && (
        <div className="hidden sm:flex items-center gap-1 bg-[#FFFFFF] dark:bg-slate-900 rounded-[6px] border-0 shadow-[0_0_1px_rgba(0,0,0,0.05)] px-2 py-1">
          <button
            type="button"
            onClick={() => onZoomStep(-8)}
            className="w-6 h-6 flex items-center justify-center rounded-[4px] hover:bg-black/[0.04] dark:hover:bg-slate-800 text-[#999494] hover:text-[#535353] dark:text-slate-300 text-xs font-bold cursor-pointer transition-colors"
            title="Reducir altura (Zoom Out)"
            aria-label="Reducir altura de grilla"
          >
            -
          </button>
          <span className="text-[10px] font-mono text-[#999494] dark:text-slate-400 px-1 font-medium tabular-nums">
            {slotHeight}px
          </span>
          <button
            type="button"
            onClick={() => onZoomStep(8)}
            className="w-6 h-6 flex items-center justify-center rounded-[4px] hover:bg-black/[0.04] dark:hover:bg-slate-800 text-[#999494] hover:text-[#535353] dark:text-slate-300 text-xs font-bold cursor-pointer transition-colors"
            title="Aumentar altura (Zoom In)"
            aria-label="Aumentar altura de grilla"
          >
            +
          </button>
        </div>
      )}
    </div>
  );
};
