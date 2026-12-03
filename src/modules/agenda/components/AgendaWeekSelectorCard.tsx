import React from 'react';
import { ChevronLeft, ChevronRight } from 'lucide-react';
import { cn } from '../../../lib/utils';
import type { AgendaWeekDayItem } from '../types/agenda.types';

export interface AgendaWeekSelectorCardProps {
  monthYearHeading: string;
  dayBookingsCount: number;
  weekDays: AgendaWeekDayItem[];
  selectedDateStr: string;
  onPrevWeek: () => void;
  onNextWeek: () => void;
  onSelectDate: (dateStr: string) => void;
}

export const AgendaWeekSelectorCard: React.FC<AgendaWeekSelectorCardProps> = ({
  monthYearHeading,
  dayBookingsCount,
  weekDays,
  selectedDateStr,
  onPrevWeek,
  onNextWeek,
  onSelectDate,
}) => {
  return (
    <div className="shrink-0 bg-[#FFFFFF] dark:bg-slate-900 rounded-[6px] border-0 shadow-[0_0_1px_rgba(0,0,0,0.05)] p-3.5 sm:p-4 space-y-3">
      <div className="flex items-center justify-between px-1">
        <button
          type="button"
          onClick={onPrevWeek}
          className="p-1.5 text-[#999494] hover:text-[#535353] dark:text-slate-400 dark:hover:text-slate-200 rounded-full transition-colors cursor-pointer"
          title="Semana anterior"
          aria-label="Semana anterior"
        >
          <ChevronLeft size={16} strokeWidth={1.9} />
        </button>

        <div className="text-center">
          <h3 className="text-[9.5px] md:text-xs font-bold text-[#999494] dark:text-slate-300 capitalize leading-tight">
            {monthYearHeading}
          </h3>
          <p className="text-[9.5px] md:text-xs font-normal text-[#999494] dark:text-slate-400 mt-0.5 tabular-nums leading-tight">
            {dayBookingsCount === 0
              ? 'Sin reservas confirmadas'
              : `${dayBookingsCount} ${
                  dayBookingsCount === 1 ? 'reserva confirmada' : 'reservas confirmadas'
                }`}
          </p>
        </div>

        <button
          type="button"
          onClick={onNextWeek}
          className="p-1.5 text-[#999494] hover:text-[#535353] dark:text-slate-400 dark:hover:text-slate-200 rounded-full transition-colors cursor-pointer"
          title="Semana siguiente"
          aria-label="Semana siguiente"
        >
          <ChevronRight size={16} strokeWidth={1.9} />
        </button>
      </div>

      <div className="grid grid-cols-7 gap-1 sm:gap-2">
        {weekDays.map((day, dIdx) => {
          const isSelected = day.dateStr === selectedDateStr;
          return (
            <button
              type="button"
              key={`weekday-${day.dateStr}-${dIdx}`}
              onClick={() => onSelectDate(day.dateStr)}
              className={cn(
                'flex flex-col items-center justify-center rounded-[6px] transition-colors cursor-pointer relative py-2 lg:py-2.5',
                isSelected
                  ? 'bg-[#129D44] text-white'
                  : 'hover:bg-black/[0.025] dark:hover:bg-slate-800/70'
              )}
            >
              <span
                className={cn(
                  'text-[9.5px] md:text-xs font-normal leading-tight mb-0.5',
                  isSelected ? 'text-white' : 'text-[#999494] dark:text-slate-400'
                )}
              >
                {day.dayLabel}
              </span>
              <span
                className={cn(
                  'text-[17px] md:text-xl font-bold leading-tight tabular-nums',
                  isSelected ? 'text-white' : 'text-[#999494] dark:text-slate-400'
                )}
              >
                {day.dayNumber}
              </span>
              {day.isToday ? (
                <span
                  className={cn(
                    'w-1.5 h-1.5 rounded-full mt-1',
                    isSelected ? 'bg-white' : 'bg-[#129D44]'
                  )}
                />
              ) : (
                <span className="w-1.5 h-1.5 mt-1" />
              )}
            </button>
          );
        })}
      </div>
    </div>
  );
};
