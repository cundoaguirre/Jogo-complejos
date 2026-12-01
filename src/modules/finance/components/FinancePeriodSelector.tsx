import React, { useEffect, useRef, useState } from 'react';
import { cn } from '../../../lib/utils';
import { FINANCE_PERIOD_OPTIONS } from '../domain/period';
import type { FinancePeriod } from '../types/finance.types';
import { FinanceDropdownArrow } from './FinanceIcons';

export interface FinancePeriodSelectorProps {
  value: FinancePeriod;
  onChange?: (period: FinancePeriod) => void;
  isOwner: boolean;
  className?: string;
}

export const FinancePeriodSelector: React.FC<FinancePeriodSelectorProps> = ({
  value,
  onChange,
  isOwner,
  className
}) => {
  const [isOpen, setIsOpen] = useState(false);
  const containerRef = useRef<HTMLDivElement>(null);

  const selectedLabel =
    FINANCE_PERIOD_OPTIONS.find((opt) => opt.id === value)?.label || 'Hoy';

  useEffect(() => {
    if (!isOpen) return;

    const handlePointerDown = (e: MouseEvent | TouchEvent) => {
      if (containerRef.current && !containerRef.current.contains(e.target as Node)) {
        setIsOpen(false);
      }
    };

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setIsOpen(false);
      }
    };

    document.addEventListener('mousedown', handlePointerDown);
    document.addEventListener('touchstart', handlePointerDown);
    document.addEventListener('keydown', handleKeyDown);

    return () => {
      document.removeEventListener('mousedown', handlePointerDown);
      document.removeEventListener('touchstart', handlePointerDown);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [isOpen]);

  if (!isOwner) {
    return (
      <div
        className={cn(
          'inline-flex items-center gap-1.5 text-[9.5px] md:text-xs font-normal text-[#999494] dark:text-slate-400 select-none py-1 px-1',
          className
        )}
      >
        <span>Hoy</span>
      </div>
    );
  }

  return (
    <div ref={containerRef} className={cn('relative inline-block', className)}>
      <button
        type="button"
        onClick={() => setIsOpen((prev) => !prev)}
        aria-haspopup="listbox"
        aria-expanded={isOpen}
        aria-label="Seleccionar período financiero"
        className="inline-flex items-center gap-1.5 text-[9.5px] md:text-xs font-normal text-[#999494] hover:text-[#535353] dark:text-slate-400 dark:hover:text-slate-200 transition-colors cursor-pointer py-1.5 px-1.5 -mr-1.5 rounded-lg whitespace-nowrap"
      >
        <span>{selectedLabel}</span>
        <FinanceDropdownArrow isOpen={isOpen} size={9} className="text-[#999494] dark:text-slate-400 shrink-0" />
      </button>

      {isOpen && (
        <div
          role="listbox"
          aria-label="Opciones de período financiero"
          className="absolute right-0 top-full mt-1 w-40 rounded-2xl bg-white dark:bg-slate-900 border-0 shadow-[0_4px_16px_rgba(0,0,0,0.08)] py-1.5 z-40"
        >
          {FINANCE_PERIOD_OPTIONS.map((opt) => {
            const isSelected = opt.id === value;
            return (
              <button
                key={opt.id}
                type="button"
                role="option"
                aria-selected={isSelected}
                onClick={() => {
                  onChange?.(opt.id);
                  setIsOpen(false);
                }}
                className={cn(
                  'w-full text-left px-3.5 py-2 text-xs transition-colors cursor-pointer flex items-center justify-between',
                  isSelected
                    ? 'font-bold text-black dark:text-white bg-black/[0.03] dark:bg-slate-800/70'
                    : 'font-normal text-[#535353] dark:text-slate-300 hover:bg-black/[0.02] dark:hover:bg-slate-800/40'
                )}
              >
                <span>{opt.label}</span>
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
};
