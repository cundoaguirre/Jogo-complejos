import React from 'react';
import { AlertCircle, ChevronDown } from 'lucide-react';
import { cn } from '../../../lib/utils';
import type { AgendaListGroupCardProps } from '../types/agenda.types';
import { AgendaListEmptyState } from './AgendaListEmptyState';
import { MatchListCard } from './MatchListCard';

export const AgendaListGroupCard: React.FC<AgendaListGroupCardProps> = ({
  section,
  isCollapsed,
  onToggle,
  courtsCount,
  getMatchHostDisplayName,
  onMatchClick,
}) => {
  const showBody = !isCollapsed || Boolean(section.error);

  return (
    <div className="bg-[#FFFFFF] dark:bg-slate-900 rounded-[6px] border-0 outline-none shadow-none overflow-hidden">
      <button
        type="button"
        onClick={onToggle}
        className="w-full px-4 py-3.5 flex items-center justify-between hover:bg-black/[0.02] dark:hover:bg-slate-800/50 transition-colors text-left cursor-pointer"
      >
        <h3
          className={cn(
            'font-bold text-xs sm:text-sm',
            section.isMutedTitle
              ? 'text-[#999494] dark:text-slate-400'
              : 'text-[#535353] dark:text-white'
          )}
        >
          {section.title} ({section.items.length}
          {section.hasMore ? '+' : ''})
        </h3>
        <ChevronDown
          size={16}
          className={cn(
            'text-[#999494] transition-transform duration-200',
            isCollapsed ? '-rotate-90' : 'rotate-0'
          )}
        />
      </button>

      {showBody && (
        <div className="border-t border-black/[0.04] dark:border-slate-800 divide-y divide-black/[0.04] dark:divide-slate-800">
          {section.error && (
            <div
              role="alert"
              className="p-3.5 text-xs text-red-700 dark:text-red-300 flex items-start justify-between gap-3 bg-red-50/60 dark:bg-red-950/30"
            >
              <div className="flex items-start gap-2 min-w-0">
                <AlertCircle size={15} className="shrink-0 mt-0.5 text-red-600 dark:text-red-400" />
                <div className="space-y-1 min-w-0">
                  <p className="font-semibold text-[#535353] dark:text-white">
                    No se pudieron cargar las reservas de {section.title}
                  </p>
                  <p className="text-[11px] text-[#999494] dark:text-slate-400 break-words">
                    {section.error.message}
                  </p>
                  {section.error.isMissingIndex && section.error.indexUrl && (
                    <a
                      href={section.error.indexUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="inline-block text-[11px] font-semibold text-[#129D44] underline"
                    >
                      Crear índice requerido en Firestore
                    </a>
                  )}
                </div>
              </div>
              {section.onRetry && (
                <button
                  type="button"
                  onClick={section.onRetry}
                  className="shrink-0 px-3 py-1.5 rounded-[6px] bg-[#129D44] hover:bg-[#099309] text-white font-bold text-[11px] transition-colors cursor-pointer"
                >
                  Reintentar
                </button>
              )}
            </div>
          )}

          {!isCollapsed &&
            (section.items.length === 0 ? (
              section.error ? null : <AgendaListEmptyState message={section.emptyText} />
            ) : (
              section.items.map((item, idx) => (
                <MatchListCard
                  key={`list-${section.key}-${item.match.id || idx}-${idx}`}
                  match={item.match}
                  resolvedTemporal={item.temporal}
                  category={section.category}
                  courtsCount={courtsCount}
                  displayClientName={getMatchHostDisplayName(item.match)}
                  onClick={() => onMatchClick(item.match)}
                />
              ))
            ))}

          {!isCollapsed && section.hasMore && section.onLoadMore && (
            <button
              type="button"
              onClick={section.onLoadMore}
              disabled={Boolean(section.isLoadingMore)}
              className="w-full py-3 px-4 text-center text-xs font-semibold text-[#129D44] hover:bg-black/[0.02] dark:hover:bg-slate-800/50 transition-colors cursor-pointer disabled:opacity-50"
            >
              {section.isLoadingMore
                ? 'Cargando...'
                : section.loadMoreLabel || 'Cargar más'}
            </button>
          )}
        </div>
      )}
    </div>
  );
};
