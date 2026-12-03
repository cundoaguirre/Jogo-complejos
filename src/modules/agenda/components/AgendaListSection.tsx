import React from 'react';
import { ChevronDown } from 'lucide-react';
import { cn } from '../../../lib/utils';
import type { Match } from '../../../types';
import type { AgendaBookingMatchWithTemporal } from '../domain/agendaTemporalHelpers';
import type { AgendaMatchCategory, AgendaSectionCollapseState } from '../types/agenda.types';
import { MatchListCard } from './MatchListCard';

export interface AgendaListSectionProps {
  enJuego: AgendaBookingMatchWithTemporal[];
  proximos: AgendaBookingMatchWithTemporal[];
  jugados: AgendaBookingMatchWithTemporal[];
  cancelados: AgendaBookingMatchWithTemporal[];
  collapsedSections: AgendaSectionCollapseState;
  onToggleSection: (sectionKey: string) => void;
  courtsCount: number;
  getMatchHostDisplayName: (match: Match) => string;
  onMatchClick: (match: Match) => void;
}

interface SectionConfig {
  key: string;
  category: AgendaMatchCategory;
  title: string;
  emptyText: string;
  items: AgendaBookingMatchWithTemporal[];
  isMutedTitle?: boolean;
}

export const AgendaListSection: React.FC<AgendaListSectionProps> = ({
  enJuego,
  proximos,
  jugados,
  cancelados,
  collapsedSections,
  onToggleSection,
  courtsCount,
  getMatchHostDisplayName,
  onMatchClick,
}) => {
  const sections: SectionConfig[] = [
    {
      key: 'en_juego',
      category: 'en_juego',
      title: 'En juego',
      emptyText: 'No hay partidos en juego en este momento.',
      items: enJuego,
    },
    {
      key: 'proximos',
      category: 'proximos',
      title: 'Próximos',
      emptyText: 'No hay próximos partidos programados.',
      items: proximos,
    },
    {
      key: 'jugados',
      category: 'jugados',
      title: 'Jugados',
      emptyText: 'No hay partidos disputados registrados.',
      items: jugados,
    },
    {
      key: 'cancelados',
      category: 'cancelados',
      title: 'Cancelados',
      emptyText: 'No hay reservas canceladas.',
      items: cancelados,
      isMutedTitle: true,
    },
  ];

  return (
    <div className="space-y-3 pb-24 lg:pb-0">
      {sections.map((sec) => {
        const isCollapsed = Boolean(collapsedSections[sec.key]);
        return (
          <div
            key={sec.key}
            className="bg-[#FFFFFF] dark:bg-slate-900 rounded-[6px] border-0 shadow-[0_0_1px_rgba(0,0,0,0.05)] overflow-hidden"
          >
            <button
              type="button"
              onClick={() => onToggleSection(sec.key)}
              className="w-full px-4 py-3.5 flex items-center justify-between hover:bg-black/[0.02] dark:hover:bg-slate-800/50 transition-colors text-left cursor-pointer"
            >
              <h3
                className={cn(
                  'font-bold text-xs sm:text-sm',
                  sec.isMutedTitle
                    ? 'text-[#999494] dark:text-slate-400'
                    : 'text-[#535353] dark:text-white'
                )}
              >
                {sec.title} ({sec.items.length})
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
                {sec.items.length === 0 ? (
                  <p className="text-[11px] text-[#999494] dark:text-slate-500 py-3.5 text-center">
                    {sec.emptyText}
                  </p>
                ) : (
                  sec.items.map((item, idx) => (
                    <MatchListCard
                      key={`list-${sec.key}-${item.match.id || idx}-${idx}`}
                      match={item.match}
                      resolvedTemporal={item.temporal}
                      category={sec.category}
                      courtsCount={courtsCount}
                      displayClientName={getMatchHostDisplayName(item.match)}
                      onClick={() => onMatchClick(item.match)}
                    />
                  ))
                )}
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
};
