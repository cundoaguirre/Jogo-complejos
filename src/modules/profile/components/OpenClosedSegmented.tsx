import React from 'react';
import { cn } from '../../../lib/utils';

export interface OpenClosedSegmentedProps {
  isOpen: boolean;
  onChange?: (nextOpen: boolean) => void;
  readOnly?: boolean;
  ariaLabel?: string;
  title?: string;
  compact?: boolean;
}

/**
 * Control visual de dos estados mutuamente excluyentes: Abierto | Cerrado.
 * Reutilizado en modo lectura derivada (ProfileCourtsCard) y en modo edición
 * de horarios semanales (ProfileHoursEditModal).
 */
export const OpenClosedSegmented: React.FC<OpenClosedSegmentedProps> = ({
  isOpen,
  onChange,
  readOnly = false,
  ariaLabel = 'Estado de apertura',
  title,
  compact = false,
}) => {
  const sizeClass = compact ? 'text-[10px] px-2 py-0.5 gap-1' : 'text-[11px] px-2.5 py-1 gap-1.5';
  const dotClass = compact ? 'w-1.5 h-1.5' : 'w-2 h-2';

  const openClasses = isOpen
    ? 'bg-[#019F3A]/10 dark:bg-[#019F3A]/20 text-[#019F3A] font-bold'
    : 'text-[#999494] dark:text-slate-400 font-normal';

  const closedClasses = !isOpen
    ? 'bg-[#999494]/20 dark:bg-slate-700/80 ring-1 ring-inset ring-[#999494]/40 dark:ring-slate-500 text-[#535353] dark:text-slate-100 font-bold'
    : 'text-[#999494] dark:text-slate-400 font-normal';

  if (readOnly) {
    return (
      <div
        role="status"
        aria-label={`${ariaLabel}: ${isOpen ? 'Abierto' : 'Cerrado'}`}
        title={title}
        data-open-state={isOpen ? 'open' : 'closed'}
        className="inline-flex items-center rounded-lg bg-[#FFFFFF] dark:bg-slate-900/60 p-0.5 shrink-0 border border-[#999494]/15 dark:border-slate-700/60"
      >
        <span
          className={cn(
            'inline-flex items-center rounded-md whitespace-nowrap transition-colors',
            sizeClass,
            openClasses
          )}
        >
          <span
            aria-hidden="true"
            className={cn(
              'rounded-full shrink-0',
              dotClass,
              isOpen ? 'bg-[#019F3A]' : 'bg-[#999494]/50'
            )}
          />
          Abierto
        </span>
        <span
          className={cn(
            'inline-flex items-center rounded-md whitespace-nowrap transition-colors',
            sizeClass,
            closedClasses
          )}
        >
          <span
            aria-hidden="true"
            className={cn(
              'rounded-full shrink-0',
              dotClass,
              !isOpen ? 'bg-[#999494]' : 'bg-[#999494]/40'
            )}
          />
          Cerrado
        </span>
      </div>
    );
  }

  return (
    <div
      role="radiogroup"
      aria-label={ariaLabel}
      title={title}
      data-open-state={isOpen ? 'open' : 'closed'}
      className="inline-flex items-center rounded-lg bg-[#F9F9F9] dark:bg-slate-800 p-0.5 shrink-0"
    >
      <button
        type="button"
        role="radio"
        aria-checked={isOpen}
        onClick={() => {
          if (!isOpen) onChange?.(true);
        }}
        className={cn(
          'inline-flex items-center rounded-md whitespace-nowrap cursor-pointer transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#019F3A]/50',
          sizeClass,
          openClasses,
          !isOpen && 'hover:text-[#535353] dark:hover:text-slate-200'
        )}
      >
        <span
          aria-hidden="true"
          className={cn(
            'rounded-full shrink-0',
            dotClass,
            isOpen ? 'bg-[#019F3A]' : 'bg-[#999494]/50'
          )}
        />
        Abierto
      </button>
      <button
        type="button"
        role="radio"
        aria-checked={!isOpen}
        onClick={() => {
          if (isOpen) onChange?.(false);
        }}
        className={cn(
          'inline-flex items-center rounded-md whitespace-nowrap cursor-pointer transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#999494]/60',
          sizeClass,
          closedClasses,
          isOpen && 'hover:text-[#535353] dark:hover:text-slate-200'
        )}
      >
        <span
          aria-hidden="true"
          className={cn(
            'rounded-full shrink-0',
            dotClass,
            !isOpen ? 'bg-[#999494]' : 'bg-[#999494]/40'
          )}
        />
        Cerrado
      </button>
    </div>
  );
};
