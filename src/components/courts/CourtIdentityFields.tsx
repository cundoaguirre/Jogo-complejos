import React from 'react';
import { Check } from 'lucide-react';
import {
  COURT_SURFACES,
  FOOTBALL_SUBTYPES,
  getSportDefinition,
  getSurfaceLabel,
} from '../../lib/courts/sportsConfig';
import type { CourtFormValues, CourtStatusValue } from '../../lib/courts/courtFormValidation';
import { cn } from '../../lib/utils';
import type { CourtDropdownId } from './useCourtFormController';
import { CourtDropdownField } from './CourtDropdownField';
import { CourtSportSelector } from './CourtSportSelector';

export interface CourtIdentityFieldsProps {
  values: CourtFormValues;
  nameError?: string;
  showValidationErrors: boolean;
  openDropdown: CourtDropdownId;
  disabled: boolean;
  onChangeName: (name: string) => void;
  onChangeStatus: (status: CourtStatusValue) => void;
  onChangeSport: (sport: string) => void;
  onChangeType: (type: string) => void;
  onChangeSurface: (surface: string) => void;
  onChangeRoofed: (isRoofed: boolean) => void;
  onToggleDropdown: (id: Exclude<CourtDropdownId, null>) => void;
  onCloseDropdown: () => void;
}

/**
 * Seccion visual de identidad y especificaciones basicas de la cancha:
 * Nombre, Estado, Deporte, Tipo de cancha, Superficie y si es techada.
 */
export const CourtIdentityFields: React.FC<CourtIdentityFieldsProps> = ({
  values,
  nameError,
  showValidationErrors,
  openDropdown,
  disabled,
  onChangeName,
  onChangeStatus,
  onChangeSport,
  onChangeType,
  onChangeSurface,
  onChangeRoofed,
  onToggleDropdown,
  onCloseDropdown,
}) => {
  const sportDef = getSportDefinition(values.sport);
  const currentSubtypeLabel =
    FOOTBALL_SUBTYPES.find((s) => s.value === values.type)?.label || 'Fútbol 5';

  return (
    <>
      {/* Fila 1: Nombre de cancha + Estado */}
      <div className="grid grid-cols-12 gap-3 items-start">
        <div className="col-span-7">
          <label
            htmlFor="court-name-input"
            className="block text-[12px] font-normal leading-[1.25] text-[#999494] mb-[6px]"
          >
            Nombre de cancha *
          </label>
          <input
            id="court-name-input"
            type="text"
            value={values.name}
            disabled={disabled}
            onChange={(e) => onChangeName(e.target.value)}
            placeholder="Cancha 1"
            style={{ color: '#535353' }}
            className="w-full h-[42px] px-3.5 rounded-[10px] bg-[#F4F5F7] dark:bg-slate-800 border border-transparent text-[12px] font-normal dark:!text-slate-100 placeholder:text-[#A3A3A3] outline-none focus:border-[#019F3A] focus:ring-2 focus:ring-[#019F3A]/15 transition-[border-color,box-shadow] disabled:opacity-60"
          />
          {showValidationErrors && nameError && (
            <p role="alert" className="mt-1 text-[11px] font-medium text-red-600">
              {nameError}
            </p>
          )}
        </div>

        <div className="col-span-5">
          <span className="block text-[12px] font-normal leading-[1.25] text-[#999494] mb-[6px]">
            Estado *
          </span>
          <div
            role="radiogroup"
            aria-label="Estado de la cancha"
            data-court-status-group="true"
            className="h-[42px] p-1 rounded-[10px] bg-[#F4F5F7] dark:bg-slate-800 grid grid-cols-2 gap-1"
          >
            <button
              type="button"
              role="radio"
              disabled={disabled}
              aria-checked={values.status === 'activa'}
              data-court-status="activa"
              onClick={() => onChangeStatus('activa')}
              style={
                values.status === 'activa'
                  ? { backgroundColor: '#019F3A', color: '#FFFFFF' }
                  : { backgroundColor: 'transparent', color: '#999494' }
              }
              className={cn(
                'rounded-[7px] text-[12px] leading-none flex items-center justify-center transition-colors cursor-pointer disabled:opacity-60',
                values.status === 'activa' ? 'font-bold' : 'font-normal'
              )}
            >
              Activo
            </button>
            <button
              type="button"
              role="radio"
              disabled={disabled}
              aria-checked={values.status === 'inactiva'}
              data-court-status="inactiva"
              onClick={() => onChangeStatus('inactiva')}
              style={
                values.status === 'inactiva'
                  ? { backgroundColor: '#999494', color: '#FFFFFF' }
                  : { backgroundColor: 'transparent', color: '#999494' }
              }
              className={cn(
                'rounded-[7px] text-[12px] leading-none flex items-center justify-center transition-colors cursor-pointer disabled:opacity-60',
                values.status === 'inactiva' ? 'font-bold' : 'font-normal'
              )}
            >
              Inactivo
            </button>
          </div>
        </div>
      </div>

      {/* Fila 2: Deporte + Tipo de cancha */}
      <div className="grid grid-cols-2 gap-3 items-start">
        <CourtSportSelector
          value={values.sport}
          isOpen={openDropdown === 'sport'}
          disabled={disabled}
          onToggle={() => onToggleDropdown('sport')}
          onClose={onCloseDropdown}
          onSelect={onChangeSport}
        />

        {sportDef.hasSubtypes ? (
          <CourtDropdownField
            id="court-type-select"
            label="Tipo de cancha"
            required
            value={values.type}
            displayLabel={currentSubtypeLabel}
            options={FOOTBALL_SUBTYPES.map((s) => ({ value: s.value, label: s.label }))}
            isOpen={openDropdown === 'type'}
            disabled={disabled}
            onToggle={() => onToggleDropdown('type')}
            onClose={onCloseDropdown}
            onSelect={onChangeType}
          />
        ) : (
          <div>
            <label
              htmlFor="court-type-readonly"
              className="block text-[12px] font-normal leading-[1.25] text-[#999494] mb-[6px]"
            >
              Tipo de cancha *
            </label>
            <input
              id="court-type-readonly"
              type="text"
              readOnly
              value={sportDef.label}
              style={{ color: '#535353' }}
              className="w-full h-[42px] px-3.5 rounded-[10px] bg-[#F4F5F7]/75 dark:bg-slate-800/60 border border-transparent text-[12px] font-normal dark:!text-slate-300 outline-none select-none cursor-default"
            />
          </div>
        )}
      </div>

      {/* Fila 3: Superficie + ¿Es techada? */}
      <div className="grid grid-cols-2 gap-3 items-end">
        <CourtDropdownField
          id="court-surface-select"
          label="Superficie"
          required
          value={values.surface}
          displayLabel={getSurfaceLabel(values.surface)}
          options={COURT_SURFACES}
          isOpen={openDropdown === 'surface'}
          disabled={disabled}
          onToggle={() => onToggleDropdown('surface')}
          onClose={onCloseDropdown}
          onSelect={onChangeSurface}
        />

        <div className="h-[42px] flex items-center">
          <button
            type="button"
            role="checkbox"
            id="is_roofed_checkbox"
            data-court-roofed="true"
            disabled={disabled}
            aria-checked={values.is_roofed}
            onClick={() => onChangeRoofed(!values.is_roofed)}
            className="flex items-center gap-2.5 bg-transparent border-0 p-0 cursor-pointer disabled:opacity-60"
          >
            <span
              aria-hidden="true"
              style={
                values.is_roofed
                  ? { backgroundColor: '#1D74C8', borderColor: '#1D74C8' }
                  : { backgroundColor: '#F4F5F7', borderColor: '#D1D5DB' }
              }
              className="w-[18px] h-[18px] rounded-[5px] border flex items-center justify-center shrink-0 transition-colors"
            >
              {values.is_roofed && <Check size={12} strokeWidth={3} className="text-white" />}
            </span>
            <span className="text-[12px] font-normal leading-none text-[#999494] select-none">
              ¿Es techada?
            </span>
          </button>
        </div>
      </div>
    </>
  );
};
