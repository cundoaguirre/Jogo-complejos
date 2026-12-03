import React from 'react';
import { cn } from '../../../lib/utils';
import { AgendaUserSolidIcon } from './AgendaIcons';

export interface AgendaBookingCardProps {
  topPx: number;
  heightPx: number;
  hostName: string;
  paidAmount: number;
  isFullyPaid: boolean;
  isNarrowColumn?: boolean;
  onClick: () => void;
}

export const AgendaBookingCard: React.FC<AgendaBookingCardProps> = ({
  topPx,
  heightPx,
  hostName,
  paidAmount,
  isFullyPaid,
  isNarrowColumn = false,
  onClick,
}) => {
  return (
    <div
      role="button"
      tabIndex={0}
      onClick={(e) => {
        e.preventDefault();
        e.stopPropagation();
        onClick();
      }}
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          e.stopPropagation();
          onClick();
        }
      }}
      style={{ top: `${topPx}px`, height: `${heightPx}px` }}
      className={cn(
        'absolute left-0 right-0 rounded-[6px] border-0 shadow-none cursor-pointer transition-colors overflow-hidden select-none pointer-events-auto',
        isFullyPaid
          ? 'bg-[#129D44]/20 hover:bg-[#129D44]/25 dark:bg-[#129D44]/30'
          : 'bg-red-500/20 hover:bg-red-500/25 dark:bg-red-500/30'
      )}
    >
      <div
        className={cn(
          'flex items-center justify-between h-full w-full min-w-0 leading-none',
          isNarrowColumn ? 'gap-1 px-2' : 'gap-1.5 px-2.5 sm:px-3'
        )}
      >
        <div className="flex items-center gap-1.5 min-w-0 flex-1">
          <AgendaUserSolidIcon
            size={11}
            className="shrink-0 text-[#535353] dark:text-slate-200"
          />
          <span className="truncate text-[9.5px] md:text-xs font-normal text-[#535353] dark:text-slate-100">
            {hostName}
          </span>
        </div>
        <span className="text-[9.5px] md:text-xs font-normal text-[#535353] dark:text-slate-100 tabular-nums shrink-0 whitespace-nowrap">
          ${paidAmount.toLocaleString('es-AR')}
        </span>
      </div>
    </div>
  );
};
