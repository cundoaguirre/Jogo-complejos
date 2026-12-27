import React from 'react';
import { COURT_SPORTS, getSportColor, getSportDefinition } from '../../lib/courts/sportsConfig';
import { CourtDropdownField } from './CourtDropdownField';

interface CourtSportSelectorProps {
  value: string;
  isOpen: boolean;
  disabled?: boolean;
  onToggle: () => void;
  onClose: () => void;
  onSelect: (sport: string) => void;
}

/**
 * Selector de deporte reutilizando la configuración única de sportsConfig.ts.
 * - Opción seleccionada: fondo del color del deporte, texto blanco, 11px, negrita.
 * - Opciones no seleccionadas: sin fondo de color, texto #999494, 11px, sin negrita.
 */
export const CourtSportSelector: React.FC<CourtSportSelectorProps> = ({
  value,
  isOpen,
  disabled = false,
  onToggle,
  onClose,
  onSelect,
}) => {
  const currentDef = getSportDefinition(value);
  const options = COURT_SPORTS.map((s) => ({
    value: s.value,
    label: s.label,
  }));

  return (
    <CourtDropdownField
      id="court-sport-select"
      label="Deporte"
      required
      value={currentDef.value}
      displayLabel={currentDef.label}
      options={options}
      isOpen={isOpen}
      disabled={disabled}
      onToggle={onToggle}
      onClose={onClose}
      onSelect={onSelect}
      renderOption={(option, isSelected) => {
        const sportColor = getSportColor(option.value);
        return (
          <span
            data-sport-option={option.value}
            data-selected={isSelected ? 'true' : 'false'}
            style={
              isSelected
                ? { backgroundColor: sportColor, color: '#FFFFFF' }
                : { backgroundColor: 'transparent', color: '#999494' }
            }
            className={`block w-full px-3 py-1.5 rounded-[7px] text-[11px] leading-[1.3] transition-colors ${
              isSelected
                ? 'font-bold'
                : 'font-normal hover:bg-[#F4F5F7] dark:hover:bg-slate-800'
            }`}
          >
            {option.label}
          </span>
        );
      }}
    />
  );
};
