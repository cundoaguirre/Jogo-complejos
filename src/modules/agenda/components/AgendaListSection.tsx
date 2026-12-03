import React, { useState } from 'react';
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
}) => {
  const [internalCollapsedSections, setInternalCollapsedSections] =
    useState<AgendaSectionCollapseState>({
      cancelados: true,
    });

  const collapsedSections = controlledCollapsedSections ?? internalCollapsedSections;
  const handleToggleSection =
    controlledOnToggleSection ??
    ((sectionKey: string) => {
      setInternalCollapsedSections((prev) => ({
        ...prev,
        [sectionKey]: !prev[sectionKey],
      }));
    });

  const sections: AgendaListSectionConfig[] = [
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
      {sections.map((section) => (
        <AgendaListGroupCard
          key={section.key}
          section={section}
          isCollapsed={Boolean(collapsedSections[section.key])}
          onToggle={() => handleToggleSection(section.key)}
          courtsCount={courtsCount}
          getMatchHostDisplayName={getMatchHostDisplayName}
          onMatchClick={onMatchClick}
        />
      ))}
    </div>
  );
};
