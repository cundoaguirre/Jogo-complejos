import React, { useState } from 'react';
import { AlertCircle } from 'lucide-react';
import { DEFAULT_AGENDA_COLLAPSED_SECTIONS } from '../../../shared/data/navigationState';
import type {
  AgendaListSectionConfig,
  AgendaListSectionProps,
  AgendaSectionCollapseState,
} from '../types/agenda.types';
import { AgendaListGroupCard } from './AgendaListGroupCard';

export type { AgendaListSectionProps };

export const AgendaListSection: React.FC<AgendaListSectionProps> = ({
  enJuego,
  proximos,
  jugados,
  cancelados,
  collapsedSections: controlledCollapsedSections,
  onToggleSection: controlledOnToggleSection,
  courtsCount,
  getMatchHostDisplayName,
  onMatchClick,
  timeZone,
  nowMs,
  isLoading = false,
  error = null,
  onRetry,
  hasMorePast = false,
  hasMoreFuture = false,
  isLoadingMorePast = false,
  isLoadingMoreFuture = false,
  onLoadMorePast,
  onLoadMoreFuture,
  sectionsPagination,
}) => {
  const [internalCollapsedSections, setInternalCollapsedSections] =
    useState<AgendaSectionCollapseState>(() => ({
      ...DEFAULT_AGENDA_COLLAPSED_SECTIONS,
    }));

  const collapsedSections = controlledCollapsedSections ?? internalCollapsedSections;
  const handleToggleSection =
    controlledOnToggleSection ??
    ((sectionKey: string) => {
      setInternalCollapsedSections((prev) => ({
        ...prev,
        [sectionKey]: !prev[sectionKey],
      }));
    });

  const totalLoadedItems =
    enJuego.length + proximos.length + jugados.length + cancelados.length;

  const enJuegoCtrl = sectionsPagination?.en_juego;
  const proximosCtrl = sectionsPagination?.proximos;
  const jugadosCtrl = sectionsPagination?.jugados;
  const canceladosCtrl = sectionsPagination?.cancelados;
  const hasIndependentSections = Boolean(sectionsPagination);

  const sections: AgendaListSectionConfig[] = [
    {
      key: 'en_juego',
      category: 'en_juego',
      title: 'En juego',
      emptyText: 'No hay partidos en juego en este momento.',
      items: enJuego,
      hasMore: hasIndependentSections ? Boolean(enJuegoCtrl?.hasMore) : false,
      isLoadingMore: Boolean(enJuegoCtrl?.isLoadingMore),
      error: enJuegoCtrl?.error ?? null,
      onLoadMore: enJuegoCtrl?.onLoadMore,
      onRetry: enJuegoCtrl?.onRetry,
      loadMoreLabel: enJuegoCtrl?.loadMoreLabel ?? 'Cargar más en juego',
    },
    {
      key: 'proximos',
      category: 'proximos',
      title: 'Próximos',
      emptyText: 'No hay próximos partidos programados.',
      items: proximos,
      hasMore: hasIndependentSections ? Boolean(proximosCtrl?.hasMore) : hasMoreFuture,
      isLoadingMore: hasIndependentSections ? Boolean(proximosCtrl?.isLoadingMore) : isLoadingMoreFuture,
      error: proximosCtrl?.error ?? null,
      onLoadMore: hasIndependentSections ? proximosCtrl?.onLoadMore : onLoadMoreFuture,
      onRetry: proximosCtrl?.onRetry,
      loadMoreLabel: proximosCtrl?.loadMoreLabel ?? 'Cargar más próximos',
    },
    {
      key: 'jugados',
      category: 'jugados',
      title: 'Finalizados',
      emptyText: 'No hay partidos disputados registrados.',
      items: jugados,
      hasMore: hasIndependentSections ? Boolean(jugadosCtrl?.hasMore) : hasMorePast,
      isLoadingMore: hasIndependentSections ? Boolean(jugadosCtrl?.isLoadingMore) : isLoadingMorePast,
      error: jugadosCtrl?.error ?? null,
      onLoadMore: hasIndependentSections ? jugadosCtrl?.onLoadMore : onLoadMorePast,
      onRetry: jugadosCtrl?.onRetry,
      loadMoreLabel: jugadosCtrl?.loadMoreLabel ?? 'Cargar más anteriores',
    },
    {
      key: 'cancelados',
      category: 'cancelados',
      title: 'Cancelados',
      emptyText: 'No hay reservas canceladas.',
      items: cancelados,
      hasMore: hasIndependentSections
        ? Boolean(canceladosCtrl?.hasMore)
        : hasMorePast || hasMoreFuture,
      isLoadingMore: hasIndependentSections
        ? Boolean(canceladosCtrl?.isLoadingMore)
        : hasMorePast
          ? isLoadingMorePast
          : isLoadingMoreFuture,
      error: canceladosCtrl?.error ?? null,
      onLoadMore: hasIndependentSections
        ? canceladosCtrl?.onLoadMore
        : hasMorePast
          ? onLoadMorePast
          : onLoadMoreFuture,
      onRetry: canceladosCtrl?.onRetry,
      loadMoreLabel: hasIndependentSections
        ? (canceladosCtrl?.loadMoreLabel ?? 'Cargar más cancelados')
        : hasMorePast
          ? 'Cargar más anteriores'
          : 'Cargar más próximos',
    },
  ];

  return (
    <div className="space-y-1 pb-24 lg:pb-0">
      {error && (
        <div
          role="alert"
          className="bg-[#FFFFFF] dark:bg-slate-900 rounded-[6px] border-0 outline-none shadow-none p-4 text-xs text-red-700 dark:text-red-300 flex items-start justify-between gap-3"
        >
          <div className="flex items-start gap-2.5 min-w-0">
            <AlertCircle size={16} className="shrink-0 mt-0.5 text-red-600 dark:text-red-400" />
            <div className="space-y-1 min-w-0">
              <p className="font-semibold text-[#535353] dark:text-white">
                No se pudieron cargar las reservas de la lista
              </p>
              <p className="text-[11px] text-[#999494] dark:text-slate-400 break-words">
                {error.message}
              </p>
              {error.isMissingIndex && error.indexUrl && (
                <a
                  href={error.indexUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-block text-[11px] font-semibold text-[#129D44] underline"
                >
                  Crear índice requerido en Firestore
                </a>
              )}
            </div>
          </div>
          {onRetry && (
            <button
              type="button"
              onClick={onRetry}
              className="shrink-0 px-3 py-1.5 rounded-[6px] bg-[#129D44] hover:bg-[#099309] text-white font-bold text-[11px] transition-colors cursor-pointer"
            >
              Reintentar
            </button>
          )}
        </div>
      )}

      {isLoading && totalLoadedItems === 0 && !error ? (
        <div className="bg-[#FFFFFF] dark:bg-slate-900 rounded-[6px] border-0 outline-none shadow-none p-6 text-center text-xs text-[#999494] dark:text-slate-400">
          Cargando reservas...
        </div>
      ) : error && totalLoadedItems === 0 ? null : (
        sections.map((section) => (
          <AgendaListGroupCard
            key={section.key}
            section={section}
            isCollapsed={Boolean(collapsedSections[section.key])}
            onToggle={() => handleToggleSection(section.key)}
            courtsCount={courtsCount}
            getMatchHostDisplayName={getMatchHostDisplayName}
            onMatchClick={onMatchClick}
            timeZone={timeZone}
            nowMs={nowMs}
          />
        ))
      )}
    </div>
  );
};
