import React, { useEffect, useRef, useState } from 'react';
import { Search, X } from 'lucide-react';
import { cn } from '../../../lib/utils';
import type {
  UsersCountFilter,
  UsersDaysInactiveFilter,
} from '../types/users.types';
import { UsersDropdownArrow } from './UsersIcons';

export interface UsersBoardFiltersProps {
  search: string;
  onChangeSearch: (value: string) => void;
  reservasFilter: UsersCountFilter;
  onChangeReservasFilter: (value: UsersCountFilter) => void;
  juegosFilter: UsersCountFilter;
  onChangeJuegosFilter: (value: UsersCountFilter) => void;
  diasFilter: UsersDaysInactiveFilter;
  onChangeDiasFilter: (value: UsersDaysInactiveFilter) => void;
}

const COUNT_FILTER_OPTIONS: Array<{ value: UsersCountFilter; label: string }> = [
  { value: 'total', label: 'Todos' },
  { value: '0-5', label: '0 a 5' },
  { value: '6-10', label: '6 a 10' },
  { value: '11-20', label: '11 a 20' },
  { value: '21-50', label: '21 a 50' },
  { value: '50+', label: '+50' },
];

const DAYS_FILTER_OPTIONS: Array<{ value: UsersDaysInactiveFilter; label: string; short: string }> = [
  { value: 'total', label: 'Total', short: '' },
  { value: '0-15', label: '0 - 15 días', short: '0-15d' },
  { value: '16-30', label: '16 - 30 días', short: '16-30d' },
  { value: '31-60', label: '31 - 60 días', short: '31-60d' },
  { value: '60+', label: '+60 días', short: '60+d' },
];

interface FilterMenuProps<T extends string> {
  label: string;
  activeBadge?: string;
  value: T;
  options: Array<{ value: T; label: string }>;
  isOpen: boolean;
  onToggle: () => void;
  onSelect: (value: T) => void;
  alignRight?: boolean;
}

function FilterMenu<T extends string>({
  label,
  activeBadge,
  value,
  options,
  isOpen,
  onToggle,
  onSelect,
  alignRight = false,
}: FilterMenuProps<T>) {
  const isFiltered = value !== 'total';

  return (
    <div className="relative inline-block">
      <button
        type="button"
        onClick={onToggle}
        aria-haspopup="listbox"
        aria-expanded={isOpen}
        className={cn(
          'inline-flex items-center gap-0.5 sm:gap-1 text-[9.5px] md:text-xs transition-colors cursor-pointer py-1 px-0.5 sm:px-1 rounded-md whitespace-nowrap',
          isFiltered
            ? 'font-bold text-[#535353] dark:text-slate-100'
            : 'font-normal text-[#999494] hover:text-[#535353] dark:text-slate-400 dark:hover:text-slate-200'
        )}
      >
        <span>{activeBadge ? `${label} (${activeBadge})` : label}</span>
        <UsersDropdownArrow
          isOpen={isOpen}
          size={9}
          className="text-[#999494] dark:text-slate-400 shrink-0"
        />
      </button>

      {isOpen && (
        <div
          role="listbox"
          aria-label={`Filtrar por ${label}`}
          className={cn(
            'absolute top-full mt-1 w-36 rounded-2xl bg-white dark:bg-slate-900 border-0 shadow-[0_4px_16px_rgba(0,0,0,0.08)] py-1.5 z-40',
            alignRight ? 'right-0' : 'right-0 sm:right-0 sm:left-auto'
          )}
        >
          {options.map((opt) => {
            const isSelected = opt.value === value;
            return (
              <button
                key={opt.value}
                type="button"
                role="option"
                aria-selected={isSelected}
                onClick={() => onSelect(opt.value)}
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
}

export const UsersBoardFilters: React.FC<UsersBoardFiltersProps> = ({
  search,
  onChangeSearch,
  reservasFilter,
  onChangeReservasFilter,
  juegosFilter,
  onChangeJuegosFilter,
  diasFilter,
  onChangeDiasFilter,
}) => {
  const [openMenu, setOpenMenu] = useState<'reservas' | 'jugados' | 'dias' | null>(null);
  const filtersContainerRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!openMenu) return;

    const handlePointerDown = (e: MouseEvent | TouchEvent) => {
      if (filtersContainerRef.current && !filtersContainerRef.current.contains(e.target as Node)) {
        setOpenMenu(null);
      }
    };

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setOpenMenu(null);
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
  }, [openMenu]);

  const diasShort = DAYS_FILTER_OPTIONS.find((o) => o.value === diasFilter)?.short || '';
  const reservasLabel =
    reservasFilter !== 'total'
      ? COUNT_FILTER_OPTIONS.find((o) => o.value === reservasFilter)?.label || reservasFilter
      : undefined;
  const juegosLabel =
    juegosFilter !== 'total'
      ? COUNT_FILTER_OPTIONS.find((o) => o.value === juegosFilter)?.label || juegosFilter
      : undefined;

  return (
    <div className="px-3 sm:px-5 pt-4 pb-3 flex flex-row items-center justify-between gap-1.5 sm:gap-2.5 flex-nowrap">
      {/* Buscador compacto con bordes redondeados */}
      <div className="relative flex-1 min-w-0 max-w-[148px] xs:max-w-[170px] sm:max-w-[240px] md:max-w-[280px]">
        <Search
          size={13}
          className="absolute left-2.5 sm:left-3 top-1/2 -translate-y-1/2 text-[#999494] dark:text-slate-400 pointer-events-none"
        />
        <input
          type="text"
          value={search}
          onChange={(e) => onChangeSearch(e.target.value)}
          placeholder="Buscar por nombre o teléfono"
          aria-label="Buscar por nombre o teléfono"
          className="w-full h-8 sm:h-9 pl-7 sm:pl-8 pr-6 sm:pr-7 rounded-full bg-white dark:bg-slate-800/80 border border-black/[0.04] dark:border-slate-700/60 shadow-[0_1px_6px_rgba(0,0,0,0.04)] text-[10px] sm:text-xs text-[#535353] dark:text-slate-200 placeholder:text-[#999494]/80 focus:outline-none focus:ring-1 focus:ring-[#129D44]/40 transition-shadow"
        />
        {search.trim() !== '' && (
          <button
            type="button"
            onClick={() => onChangeSearch('')}
            aria-label="Limpiar búsqueda"
            className="absolute right-2 sm:right-2.5 top-1/2 -translate-y-1/2 text-[#999494] hover:text-[#535353] dark:text-slate-400 dark:hover:text-slate-200 cursor-pointer p-0.5"
          >
            <X size={12} />
          </button>
        )}
      </div>

      {/* Filtros independientes alineados a la derecha */}
      <div
        ref={filtersContainerRef}
        className="flex items-center justify-end gap-1 sm:gap-4 shrink-0 flex-nowrap"
      >
        <FilterMenu
          label="Reservas"
          activeBadge={reservasLabel}
          value={reservasFilter}
          options={COUNT_FILTER_OPTIONS}
          isOpen={openMenu === 'reservas'}
          onToggle={() => setOpenMenu((prev) => (prev === 'reservas' ? null : 'reservas'))}
          onSelect={(val) => {
            onChangeReservasFilter(val);
            setOpenMenu(null);
          }}
        />
        <FilterMenu
          label="Jugados"
          activeBadge={juegosLabel}
          value={juegosFilter}
          options={COUNT_FILTER_OPTIONS}
          isOpen={openMenu === 'jugados'}
          onToggle={() => setOpenMenu((prev) => (prev === 'jugados' ? null : 'jugados'))}
          onSelect={(val) => {
            onChangeJuegosFilter(val);
            setOpenMenu(null);
          }}
        />
        <FilterMenu
          label="Días sin jugar"
          activeBadge={diasShort || undefined}
          value={diasFilter}
          options={DAYS_FILTER_OPTIONS}
          isOpen={openMenu === 'dias'}
          onToggle={() => setOpenMenu((prev) => (prev === 'dias' ? null : 'dias'))}
          onSelect={(val) => {
            onChangeDiasFilter(val);
            setOpenMenu(null);
          }}
          alignRight
        />
      </div>
    </div>
  );
};
