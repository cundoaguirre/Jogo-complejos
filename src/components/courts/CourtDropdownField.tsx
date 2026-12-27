import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { ChevronRight } from 'lucide-react';
import { cn } from '../../lib/utils';

export interface CourtDropdownOption {
  value: string;
  label: string;
}

interface CourtDropdownFieldProps {
  id: string;
  label: string;
  required?: boolean;
  value: string;
  displayLabel: string;
  options: ReadonlyArray<CourtDropdownOption>;
  isOpen: boolean;
  disabled?: boolean;
  onToggle: () => void;
  onClose: () => void;
  onSelect: (value: string) => void;
  renderOption?: (option: CourtDropdownOption, isSelected: boolean) => React.ReactNode;
  panelClassName?: string;
}

export const CourtDropdownField: React.FC<CourtDropdownFieldProps> = ({
  id,
  label,
  required = false,
  value,
  displayLabel,
  options,
  isOpen,
  disabled = false,
  onToggle,
  onClose,
  onSelect,
  renderOption,
  panelClassName,
}) => {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const [openDirection, setOpenDirection] = useState<'down' | 'up'>('down');

  useLayoutEffect(() => {
    if (!isOpen || !triggerRef.current || typeof window === 'undefined') return;
    const rect = triggerRef.current.getBoundingClientRect();
    const spaceBelow = window.innerHeight - rect.bottom;
    const spaceAbove = rect.top;
    const desiredHeight = Math.min(280, options.length * 36 + 24);
    if (spaceBelow < desiredHeight && spaceAbove > spaceBelow) {
      setOpenDirection('up');
    } else {
      setOpenDirection('down');
    }
  }, [isOpen, options.length]);

  useEffect(() => {
    if (!isOpen) return;
    const handleOutside = (event: MouseEvent | TouchEvent) => {
      const target = event.target as Node | null;
      if (containerRef.current && target && !containerRef.current.contains(target)) {
        onClose();
      }
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.stopPropagation();
        onClose();
      }
    };
    document.addEventListener('mousedown', handleOutside);
    document.addEventListener('touchstart', handleOutside);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('mousedown', handleOutside);
      document.removeEventListener('touchstart', handleOutside);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [isOpen, onClose]);

  return (
    <div ref={containerRef} className="relative" data-court-dropdown={id}>
      <label
        htmlFor={id}
        className="block text-[12px] font-normal leading-[1.25] text-[#999494] mb-[6px]"
      >
        {label}
        {required ? ' *' : ''}
      </label>

      <button
        ref={triggerRef}
        id={id}
        type="button"
        disabled={disabled}
        aria-haspopup="listbox"
        aria-expanded={isOpen}
        onClick={onToggle}
        className={cn(
          'w-full h-[42px] px-3.5 rounded-[10px] bg-[#F4F5F7] dark:bg-slate-800 border border-transparent flex items-center justify-between gap-2 text-left transition-[border-color,box-shadow] cursor-pointer disabled:opacity-60 disabled:cursor-not-allowed',
          isOpen && 'border-[#019F3A] ring-2 ring-[#019F3A]/15'
        )}
      >
        <span className="text-[12px] font-normal text-[#535353] dark:text-slate-100 truncate">
          {displayLabel}
        </span>
        <ChevronRight
          size={15}
          strokeWidth={2}
          aria-hidden="true"
          data-dropdown-arrow="true"
          className={cn(
            'shrink-0 text-[#535353] dark:text-slate-200 transition-transform duration-150',
            isOpen ? 'rotate-90' : 'rotate-0'
          )}
        />
      </button>

      {isOpen && (
        <div
          role="listbox"
          aria-labelledby={id}
          data-court-dropdown-panel="true"
          className={cn(
            'absolute left-0 right-0 z-[70] bg-white dark:bg-slate-900 rounded-[12px] shadow-[0_10px_30px_rgba(0,0,0,0.16)] border border-slate-100 dark:border-slate-700 p-2 max-h-[260px] overflow-y-auto',
            openDirection === 'down' ? 'top-[calc(100%+8px)]' : 'bottom-[calc(100%+8px)]',
            panelClassName
          )}
        >
          {/* Pequeño indicador triangular conectado visualmente al selector */}
          <span
            aria-hidden="true"
            className={cn(
              'pointer-events-none absolute right-5 w-2.5 h-2.5 rotate-45 bg-white dark:bg-slate-900 border-slate-100 dark:border-slate-700',
              openDirection === 'down'
                ? '-top-[5px] border-l border-t'
                : '-bottom-[5px] border-r border-b'
            )}
          />

          <div className="relative z-10 flex flex-col gap-1">
            {options.map((option) => {
              const isSelected = option.value.toLowerCase() === value.toLowerCase();
              return (
                <button
                  key={option.value}
                  type="button"
                  role="option"
                  aria-selected={isSelected}
                  onClick={() => onSelect(option.value)}
                  className="w-full text-left cursor-pointer bg-transparent border-0 p-0 focus:outline-none"
                >
                  {renderOption ? (
                    renderOption(option, isSelected)
                  ) : (
                    <span
                      className={cn(
                        'block w-full px-3 py-2 rounded-[8px] text-[12px] transition-colors',
                        isSelected
                          ? 'bg-[#019F3A] text-white font-bold'
                          : 'bg-transparent text-[#999494] font-normal hover:bg-[#F4F5F7] dark:hover:bg-slate-800'
                      )}
                    >
                      {option.label}
                    </span>
                  )}
                </button>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
};
