import React, { useEffect, useRef, useState } from 'react';
import { AlertCircle, ExternalLink, Loader2, Receipt, RefreshCw, Search, X } from 'lucide-react';
import type { FinanceQueryError } from '../../../lib/financeQueries';
import { cn } from '../../../lib/utils';
import type { FinanceRowDisplay } from '../formatters/financeDisplayFormatters';
import type {
  FinanceSectionTab,
  FinanceTimelineGroup,
  FinanceTimelineItem,
  MovementFilterValue,
  OperationFilterValue
} from '../hooks/useFinanceData';
import {
  FinanceCalendarSolidIcon,
  FinanceDropdownArrow,
  FinanceExpenseSolidIcon,
  FinancePurchaseSolidIcon,
  FinanceStoreSolidIcon
} from './FinanceIcons';

export interface FinanceTimelineSectionProps {
  activeSection: FinanceSectionTab;
  onChangeSection: (section: FinanceSectionTab) => void;
  movementFilter: MovementFilterValue;
  onChangeMovementFilter: (filter: MovementFilterValue) => void;
  operationFilter: OperationFilterValue;
  onChangeOperationFilter: (filter: OperationFilterValue) => void;
  searchQuery: string;
  onChangeSearchQuery: (query: string) => void;
  groupedTimelineItems: FinanceTimelineGroup[];
  onSelectItem: (item: FinanceTimelineItem) => void;
  isLoading?: boolean;
  isLoadingMore?: boolean;
  error?: FinanceQueryError | null;
  hasMore?: boolean;
  onLoadMore?: () => void;
  onRetry?: () => void;
}

const MOVEMENT_FILTER_OPTIONS: Array<{ value: MovementFilterValue; label: string }> = [
  { value: 'all', label: 'Todo' },
  { value: 'reservas', label: 'Reservas' },
  { value: 'mostrador', label: 'Mostrador' },
  { value: 'income', label: 'Ingreso' },
  { value: 'expense', label: 'Egreso' }
];

const OPERATION_FILTER_OPTIONS: Array<{ value: OperationFilterValue; label: string }> = [
  { value: 'all', label: 'Todo' },
  { value: 'pending', label: 'Pendientes' },
  { value: 'mostrador', label: 'Mostrador' },
  { value: 'reservas', label: 'Reservas' },
  { value: 'income', label: 'Ingreso' },
  { value: 'expense', label: 'Egreso' }
];

function renderTimelineBadge(kind: FinanceRowDisplay['kind']) {
  if (kind === 'booking') {
    return (
      <div className="w-10 h-10 sm:w-11 sm:h-11 rounded-[6px] bg-[#129D44]/20 text-[#129D44] dark:bg-emerald-500/20 dark:text-emerald-400 flex items-center justify-center shrink-0 transition-transform group-hover:scale-105">
        <FinanceCalendarSolidIcon size={19} />
      </div>
    );
  }
  if (kind === 'purchase') {
    return (
      <div className="w-10 h-10 sm:w-11 sm:h-11 rounded-[6px] bg-purple-600/20 text-purple-600 dark:bg-purple-500/20 dark:text-purple-400 flex items-center justify-center shrink-0 transition-transform group-hover:scale-105">
        <FinancePurchaseSolidIcon size={19} />
      </div>
    );
  }
  if (kind === 'expense') {
    return (
      <div className="w-10 h-10 sm:w-11 sm:h-11 rounded-[6px] bg-red-500/20 text-red-500 dark:bg-red-500/20 dark:text-red-400 flex items-center justify-center shrink-0 transition-transform group-hover:scale-105">
        <FinanceExpenseSolidIcon size={19} />
      </div>
    );
  }
  return (
    <div className="w-10 h-10 sm:w-11 sm:h-11 rounded-[6px] bg-[#062EFC]/20 text-[#062EFC] dark:bg-[#062EFC]/25 dark:text-[#6680FF] flex items-center justify-center shrink-0 transition-transform group-hover:scale-105">
      <FinanceStoreSolidIcon size={19} />
    </div>
  );
}

export const FinanceTimelineSection: React.FC<FinanceTimelineSectionProps> = ({
  activeSection,
  onChangeSection,
  movementFilter,
  onChangeMovementFilter,
  operationFilter,
  onChangeOperationFilter,
  searchQuery,
  onChangeSearchQuery,
  groupedTimelineItems,
  onSelectItem,
  isLoading = false,
  isLoadingMore = false,
  error = null,
  hasMore = false,
  onLoadMore,
  onRetry
}) => {
  const [isFilterOpen, setIsFilterOpen] = useState(false);
  const filterMenuRef = useRef<HTMLDivElement>(null);

  const filterOptions =
    activeSection === 'movements' ? MOVEMENT_FILTER_OPTIONS : OPERATION_FILTER_OPTIONS;
  const activeFilterValue =
    activeSection === 'movements' ? movementFilter : operationFilter;
  const activeFilterLabel =
    filterOptions.find((opt) => opt.value === activeFilterValue)?.label || 'Todo';

  useEffect(() => {
    if (!isFilterOpen) return;

    const handlePointerDown = (e: MouseEvent | TouchEvent) => {
      if (filterMenuRef.current && !filterMenuRef.current.contains(e.target as Node)) {
        setIsFilterOpen(false);
      }
    };

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setIsFilterOpen(false);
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
  }, [isFilterOpen]);

  return (
    <div className="lg:col-span-7">
      <div className="bg-[#FFFFFF] dark:bg-slate-900 rounded-[6px] border-0 outline-none shadow-none p-4 sm:p-5 pb-36 flex flex-col space-y-4">
        {/* Fila Superior: Pestañas Movimientos | Operaciones y Filtro desplegable */}
        <div className="flex items-center justify-between gap-3">
          <div className="flex items-center gap-5 sm:gap-6">
            <button
              type="button"
              onClick={() => {
                onChangeSection('movements');
                setIsFilterOpen(false);
              }}
              className={cn(
                'transition-colors cursor-pointer pb-1.5 border-b-[2.5px] whitespace-nowrap text-[14px] md:text-base leading-snug',
                activeSection === 'movements'
                  ? 'font-bold text-[#535353] dark:text-white border-[#535353] dark:border-white'
                  : 'font-normal text-[#999494] hover:text-[#535353] dark:text-slate-400 border-transparent'
              )}
            >
              Movimientos
            </button>
            <button
              type="button"
              onClick={() => {
                onChangeSection('operations');
                setIsFilterOpen(false);
              }}
              className={cn(
                'transition-colors cursor-pointer pb-1.5 border-b-[2.5px] whitespace-nowrap text-[14px] md:text-base leading-snug',
                activeSection === 'operations'
                  ? 'font-bold text-[#535353] dark:text-white border-[#535353] dark:border-white'
                  : 'font-normal text-[#999494] hover:text-[#535353] dark:text-slate-400 border-transparent'
              )}
            >
              Operaciones
            </button>
          </div>

          {/* Desplegable de filtro lateral */}
          <div ref={filterMenuRef} className="relative inline-block shrink-0">
            <button
              type="button"
              onClick={() => setIsFilterOpen((prev) => !prev)}
              aria-haspopup="listbox"
              aria-expanded={isFilterOpen}
              aria-label="Filtrar registros financieros"
              className="inline-flex items-center gap-1.5 text-[9.5px] md:text-xs font-normal text-[#999494] hover:text-[#535353] dark:text-slate-400 dark:hover:text-slate-200 transition-colors cursor-pointer py-1.5 px-1.5 -mr-1.5 rounded-lg whitespace-nowrap"
            >
              <span>{activeFilterLabel}</span>
              <FinanceDropdownArrow
                isOpen={isFilterOpen}
                size={9}
                className="text-[#999494] dark:text-slate-400 shrink-0"
              />
            </button>

            {isFilterOpen && (
              <div
                role="listbox"
                aria-label="Opciones de filtro"
                className="absolute right-0 top-full mt-1 w-36 rounded-2xl bg-white dark:bg-slate-900 border-0 shadow-[0_4px_16px_rgba(0,0,0,0.08)] py-1.5 z-30"
              >
                {filterOptions.map((opt) => {
                  const isSelected = opt.value === activeFilterValue;
                  return (
                    <button
                      key={opt.value}
                      type="button"
                      role="option"
                      aria-selected={isSelected}
                      onClick={() => {
                        if (activeSection === 'movements') {
                          onChangeMovementFilter(opt.value as MovementFilterValue);
                        } else {
                          onChangeOperationFilter(opt.value as OperationFilterValue);
                        }
                        setIsFilterOpen(false);
                      }}
                      className={cn(
                        'w-full text-left px-3.5 py-2 text-xs transition-colors cursor-pointer',
                        isSelected
                          ? 'font-bold text-black dark:text-white bg-black/[0.03] dark:bg-slate-800/70'
                          : 'font-normal text-[#535353] dark:text-slate-300 hover:bg-black/[0.02] dark:hover:bg-slate-800/40'
                      )}
                    >
                      {opt.label}
                    </button>
                  );
                })}
              </div>
            )}
          </div>
        </div>

        {/* Buscador debajo de las pestañas */}
        <div className="relative w-full">
          <Search
            size={15}
            className="absolute left-3.5 top-1/2 -translate-y-1/2 text-[#999494]/70 dark:text-slate-500 pointer-events-none"
          />
          <input
            type="text"
            value={searchQuery}
            onChange={(e) => onChangeSearchQuery(e.target.value)}
            placeholder="Buscar ticket, usuario o categoría"
            className="w-full rounded-full bg-[#FAFAFA] dark:bg-slate-800/60 border-0 shadow-none py-2.5 pl-9 pr-8 text-xs sm:text-sm text-[#535353] dark:text-slate-200 placeholder:text-[#999494]/75 dark:placeholder:text-slate-500 outline-none focus:ring-2 focus:ring-[#129D44]/20 transition-shadow"
          />
          {searchQuery && (
            <button
              type="button"
              onClick={() => onChangeSearchQuery('')}
              className="absolute right-3 top-1/2 -translate-y-1/2 text-[#999494] hover:text-[#535353] p-0.5 cursor-pointer"
              title="Borrar búsqueda"
              aria-label="Borrar búsqueda"
            >
              <X size={14} />
            </button>
          )}
        </div>

        {/* Error explícito de consulta (nunca degradar silenciosamente a vacío) */}
        {error && (
          <div
            role="alert"
            className="rounded-xl bg-red-50 dark:bg-red-950/30 p-3.5 text-xs text-red-700 dark:text-red-300 flex flex-col gap-2"
          >
            <div className="flex items-start gap-2">
              <AlertCircle size={15} className="shrink-0 mt-0.5" />
              <div className="flex-1 min-w-0">
                <p className="font-bold leading-snug">Error al cargar Finanzas</p>
                <p className="mt-0.5 leading-snug break-words">{error.message}</p>
              </div>
            </div>
            <div className="flex flex-wrap items-center gap-3 pl-5">
              {error.isMissingIndex && error.indexUrl && (
                <a
                  href={error.indexUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center gap-1 font-bold underline hover:opacity-80"
                >
                  <span>Crear índice en Firebase</span>
                  <ExternalLink size={12} />
                </a>
              )}
              {onRetry && (
                <button
                  type="button"
                  onClick={onRetry}
                  className="inline-flex items-center gap-1 font-bold text-red-800 dark:text-red-200 hover:underline cursor-pointer"
                >
                  <RefreshCw size={12} />
                  <span>Reintentar</span>
                </button>
              )}
            </div>
          </div>
        )}

        {/* Timeline agrupado por fecha */}
        {isLoading && groupedTimelineItems.length === 0 && !error ? (
          <div className="text-center py-16 text-[#999494]" aria-live="polite">
            <Loader2 size={28} className="mx-auto mb-2 animate-spin opacity-60" />
            <p className="text-xs sm:text-sm font-normal text-[#999494] dark:text-slate-400">
              Cargando registros financieros...
            </p>
          </div>
        ) : !error && groupedTimelineItems.length === 0 ? (
          <div className="text-center py-16 text-[#999494]">
            <Receipt size={34} className="mx-auto mb-2 opacity-30" />
            <p className="text-sm font-bold text-[#535353] dark:text-slate-300">
              No hay {activeSection === 'movements' ? 'movimientos' : 'operaciones'} en esta vista
            </p>
            {searchQuery && (
              <p className="text-xs text-[#999494] mt-1">Intenta con otro término de búsqueda.</p>
            )}
          </div>
        ) : (
          <div className="space-y-4">
            {groupedTimelineItems.map((group, gIdx) => (
              <div key={`group-${group.key}-${gIdx}`} className="space-y-1">
                {/* Encabezado de Fecha: Hoy, Ayer, 23 Octubre */}
                <div className="text-[12px] md:text-sm font-bold text-[#999494] dark:text-slate-400 pt-1.5 pb-1 px-0.5">
                  {group.label}
                </div>

                <div className="space-y-0.5">
                  {group.items.map((item, idx) => {
                    const formattedAmount =
                      activeSection === 'movements'
                        ? item.flow === 'expense'
                          ? `-$${Math.round(item.amount).toLocaleString('es-AR')}`
                          : `+$${Math.round(item.amount).toLocaleString('es-AR')}`
                        : item.isExpense
                          ? `-$${Math.round(item.amount).toLocaleString('es-AR')}`
                          : `$${Math.round(item.amount).toLocaleString('es-AR')}`;

                    const amountColorClass =
                      activeSection === 'movements'
                        ? item.flow === 'expense'
                          ? 'text-black dark:text-white'
                          : 'text-[#129D44] dark:text-emerald-400'
                        : Number(item.amountPending || 0) > 0
                          ? 'text-red-600 dark:text-red-400'
                          : 'text-black dark:text-white';

                    return (
                      <div
                        key={`timeline-row-${group.key}-${item.id}-${idx}`}
                        role="button"
                        tabIndex={0}
                        onClick={() => onSelectItem(item)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter' || e.key === ' ') {
                            e.preventDefault();
                            onSelectItem(item);
                          }
                        }}
                        className="relative flex items-center justify-between gap-2.5 py-2 cursor-pointer group hover:bg-black/[0.02] dark:hover:bg-slate-800/40 rounded-2xl px-1.5 transition-colors select-none"
                      >
                        {/* Izquierda: Badge 20% opacidad + Título y Subtítulo */}
                        <div className="flex items-center gap-3 min-w-0 flex-1">
                          {renderTimelineBadge(item.kind)}

                          <div className="min-w-0 flex-1">
                            <div className="text-[9.5px] md:text-xs font-bold text-[#999494] dark:text-slate-200 truncate leading-snug">
                              {item.isCancelled ? (
                                <>
                                  <span>{item.title}</span>
                                  <span className="font-normal text-[#999494] ml-1">(cancelado)</span>
                                </>
                              ) : (
                                item.title
                              )}
                            </div>
                            <div className="text-[9.5px] md:text-[11px] font-normal text-[#999494] dark:text-slate-400 truncate mt-0.5 leading-snug">
                              {item.subtitle}
                            </div>
                          </div>
                        </div>

                        {/* Derecha: Monto + Hora */}
                        <div className="shrink-0 text-right">
                          <div
                            className={cn(
                              'font-bold text-xs sm:text-[13px] md:text-sm leading-tight tabular-nums',
                              amountColorClass
                            )}
                          >
                            {formattedAmount}
                          </div>
                          <div className="text-[9.5px] md:text-[11px] font-normal text-[#999494] dark:text-slate-400 mt-0.5 leading-tight tabular-nums">
                            {item.time}
                          </div>
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>
            ))}
          </div>
        )}

        {/* Paginación bajo demanda para historial financiero */}
        {hasMore && !error && onLoadMore && (
          <div className="pt-2 flex justify-center">
            <button
              type="button"
              disabled={isLoadingMore}
              onClick={onLoadMore}
              className="px-4 py-2 rounded-full bg-[#F4F5F7] hover:bg-[#EAECEF] dark:bg-slate-800 dark:hover:bg-slate-700 text-xs font-bold text-[#535353] dark:text-slate-200 transition-colors cursor-pointer disabled:opacity-60 disabled:cursor-not-allowed inline-flex items-center gap-2"
            >
              {isLoadingMore && <Loader2 size={13} className="animate-spin" />}
              <span>{isLoadingMore ? 'Cargando...' : 'Cargar más'}</span>
            </button>
          </div>
        )}
      </div>
    </div>
  );
};
