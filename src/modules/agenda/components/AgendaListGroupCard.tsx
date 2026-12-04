import React from 'react';
import { ChevronDown } from 'lucide-react';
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

      {!isCollapsed && (
        <div className="border-t border-black/[0.04] dark:border-slate-800 divide-y divide-black/[0.04] dark:divide-slate-800">
          {section.items.length === 0 ? (
            <AgendaListEmptyState message={section.emptyText} />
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
          )}
          {section.hasMore && section.onLoadMore && (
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
