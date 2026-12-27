import React from 'react';
import { Check, AlertCircle } from 'lucide-react';
import type { Court } from '../../types';
import {
  COURT_SURFACES,
  FOOTBALL_SUBTYPES,
  getSportDefinition,
  getSurfaceLabel,
} from '../../lib/courts/sportsConfig';
import { cn } from '../../lib/utils';
import { useCourtFormController } from './useCourtFormController';
import { useSheetDragDismiss } from './useSheetDragDismiss';
import { CourtActionsMenu } from './CourtActionsMenu';
import { CourtDropdownField } from './CourtDropdownField';
import { CourtSportSelector } from './CourtSportSelector';
import { CourtPricingSection } from './CourtPricingSection';
import { CourtOverlapsSection } from './CourtOverlapsSection';
import { CourtConfirmDialogs } from './CourtConfirmDialogs';

export interface CourtEditModalProps {
  /** null o undefined para crear una nueva cancha; objeto Court para editar una existente. */
  editingCourt: Partial<Court> | null;
  courts: Array<Partial<Court>>;
  isSaving?: boolean;
  onSave: (court: Partial<Court>) => Promise<void> | void;
  onDelete: (id: number | string) => Promise<void> | void;
  onClose: () => void;
  /** Permite ajustar la duración de la cuenta regresiva en pruebas automatizadas. */
  deleteCountdownMs?: number;
}

export const CourtEditModal: React.FC<CourtEditModalProps> = ({
  editingCourt,
  courts,
  isSaving = false,
  onSave,
  onDelete,
  onClose,
  deleteCountdownMs,
}) => {
  const c = useCourtFormController({
    court: editingCourt,
    courts,
    externalIsSaving: isSaving,
    onSave,
    onDelete,
    onClose,
    deleteCountdownMs,
  });

  const drag = useSheetDragDismiss({
    disabled: c.hasOverlayDialog || c.isBusy,
    onDismissRequest: c.requestClose,
  });

  const sportDef = getSportDefinition(c.values.sport);
  const currentSubtypeLabel =
    FOOTBALL_SUBTYPES.find((s) => s.value === c.values.type)?.label || 'Fútbol 5';
  const canSave = c.isDirty && c.validation.isValid && !c.isBusy;

  const handleBackdropClick = () => {
    if (c.openDropdown || c.openInfoBadge || c.isActionsMenuOpen) {
      c.closeAllFloatingMenus();
      return;
    }
    c.requestClose();
  };

  return (
    <div
      data-court-sheet-backdrop="true"
      className="fixed inset-0 z-50 flex items-end justify-center bg-black/45 backdrop-blur-[1px]"
      onClick={handleBackdropClick}
    >
      <div
        ref={drag.sheetRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="court-sheet-title"
        data-court-sheet="true"
        data-court-mode={c.isEditing ? 'edit' : 'create'}
        data-court-dirty={c.isDirty ? 'true' : 'false'}
        onClick={(e) => e.stopPropagation()}
        style={{
          transform: drag.dragOffsetY > 0 ? `translate3d(0, ${drag.dragOffsetY}px, 0)` : 'translate3d(0, 0, 0)',
          transition: drag.isDragging ? 'none' : 'transform 260ms cubic-bezier(0.22, 1, 0.36, 1)',
        }}
        className="w-full max-w-[480px] bg-white dark:bg-slate-900 rounded-t-[28px] shadow-[0_-10px_40px_rgba(0,0,0,0.16)] max-h-[92dvh] flex flex-col font-['Source_Sans_3',system-ui,sans-serif] touch-pan-y select-none sm:select-auto will-change-transform"
        {...drag.sheetHandlers}
      >
        {/* Barra superior de arrastre */}
        <div
          data-court-drag-handle="true"
          className="pt-3 pb-1 flex justify-center cursor-grab active:cursor-grabbing shrink-0"
        >
          <span className="w-16 h-[4px] rounded-full bg-[#B5B5B5] dark:bg-slate-600" />
        </div>

        {/* Encabezado */}
        <div className="px-6 pt-2 pb-3 flex items-center justify-between gap-3 shrink-0">
          <h3
            id="court-sheet-title"
            style={{ color: '#535353' }}
            className="m-0 text-[20px] font-bold leading-[1.2] dark:!text-slate-100"
          >
            {c.isEditing ? 'Editar cancha' : 'Agregar cancha'}
          </h3>

          {c.isEditing && (
            <CourtActionsMenu
              isOpen={c.isActionsMenuOpen}
              disabled={c.isBusy}
              onToggle={c.toggleActionsMenu}
              onClose={() => c.setIsActionsMenuOpen(false)}
              onSelectDelete={c.requestDeleteConfirm}
            />
          )}
        </div>

        {/* Contenido scrollable */}
        <div className="flex-1 overflow-y-auto px-6 pb-[calc(env(safe-area-inset-bottom)+24px)] space-y-5">
          {c.saveError && (
            <div
              role="alert"
              className="flex items-start gap-2 rounded-[10px] bg-red-50 dark:bg-red-950/40 border border-red-200 dark:border-red-900/60 px-3 py-2.5 text-[11px] font-medium text-red-700 dark:text-red-300"
            >
              <AlertCircle size={14} className="shrink-0 mt-0.5" />
              <span>{c.saveError}</span>
            </div>
          )}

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
                value={c.values.name}
                disabled={c.isBusy}
                onChange={(e) => c.setName(e.target.value)}
                placeholder="Cancha 1"
                style={{ color: '#535353' }}
                className="w-full h-[42px] px-3.5 rounded-[10px] bg-[#F4F5F7] dark:bg-slate-800 border border-transparent text-[12px] font-normal dark:!text-slate-100 placeholder:text-[#A3A3A3] outline-none focus:border-[#019F3A] focus:ring-2 focus:ring-[#019F3A]/15 transition-[border-color,box-shadow] disabled:opacity-60"
              />
              {c.showValidationErrors && c.validation.errors.name && (
                <p role="alert" className="mt-1 text-[11px] font-medium text-red-600">
                  {c.validation.errors.name}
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
                  disabled={c.isBusy}
                  aria-checked={c.values.status === 'activa'}
                  data-court-status="activa"
                  onClick={() => c.setStatus('activa')}
                  style={
                    c.values.status === 'activa'
                      ? { backgroundColor: '#019F3A', color: '#FFFFFF' }
                      : { backgroundColor: 'transparent', color: '#999494' }
                  }
                  className={cn(
                    'rounded-[7px] text-[12px] leading-none flex items-center justify-center transition-colors cursor-pointer disabled:opacity-60',
                    c.values.status === 'activa' ? 'font-bold' : 'font-normal'
                  )}
                >
                  Activo
                </button>
                <button
                  type="button"
                  role="radio"
                  disabled={c.isBusy}
                  aria-checked={c.values.status === 'inactiva'}
                  data-court-status="inactiva"
                  onClick={() => c.setStatus('inactiva')}
                  style={
                    c.values.status === 'inactiva'
                      ? { backgroundColor: '#999494', color: '#FFFFFF' }
                      : { backgroundColor: 'transparent', color: '#999494' }
                  }
                  className={cn(
                    'rounded-[7px] text-[12px] leading-none flex items-center justify-center transition-colors cursor-pointer disabled:opacity-60',
                    c.values.status === 'inactiva' ? 'font-bold' : 'font-normal'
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
              value={c.values.sport}
              isOpen={c.openDropdown === 'sport'}
              disabled={c.isBusy}
              onToggle={() => c.toggleDropdown('sport')}
              onClose={() => c.setOpenDropdown(null)}
              onSelect={c.setSport}
            />

            {sportDef.hasSubtypes ? (
              <CourtDropdownField
                id="court-type-select"
                label="Tipo de cancha"
                required
                value={c.values.type}
                displayLabel={currentSubtypeLabel}
                options={FOOTBALL_SUBTYPES.map((s) => ({ value: s.value, label: s.label }))}
                isOpen={c.openDropdown === 'type'}
                disabled={c.isBusy}
                onToggle={() => c.toggleDropdown('type')}
                onClose={() => c.setOpenDropdown(null)}
                onSelect={c.setType}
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
              value={c.values.surface}
              displayLabel={getSurfaceLabel(c.values.surface)}
              options={COURT_SURFACES}
              isOpen={c.openDropdown === 'surface'}
              disabled={c.isBusy}
              onToggle={() => c.toggleDropdown('surface')}
              onClose={() => c.setOpenDropdown(null)}
              onSelect={c.setSurface}
            />

            <div className="h-[42px] flex items-center">
              <button
                type="button"
                role="checkbox"
                id="is_roofed_checkbox"
                data-court-roofed="true"
                disabled={c.isBusy}
                aria-checked={c.values.is_roofed}
                onClick={() => c.setIsRoofed(!c.values.is_roofed)}
                className="flex items-center gap-2.5 bg-transparent border-0 p-0 cursor-pointer disabled:opacity-60"
              >
                <span
                  aria-hidden="true"
                  style={
                    c.values.is_roofed
                      ? { backgroundColor: '#1D74C8', borderColor: '#1D74C8' }
                      : { backgroundColor: '#F4F5F7', borderColor: '#D1D5DB' }
                  }
                  className="w-[18px] h-[18px] rounded-[5px] border flex items-center justify-center shrink-0 transition-colors"
                >
                  {c.values.is_roofed && <Check size={12} strokeWidth={3} className="text-white" />}
                </span>
                <span className="text-[12px] font-normal leading-none text-[#999494] select-none">
                  ¿Es techada?
                </span>
              </button>
            </div>
          </div>

          {/* Sección Duración y precio predeterminado */}
          <CourtPricingSection
            defaultDurationMinutes={c.values.defaultDurationMinutes}
            pricesByDuration={c.values.pricesByDuration}
            isInfoOpen={c.openInfoBadge === 'pricing'}
            priceError={c.showValidationErrors ? c.validation.errors.price : undefined}
            disabled={c.isBusy}
            onToggleInfo={() => c.toggleInfoBadge('pricing')}
            onCloseInfo={() => c.setOpenInfoBadge(null)}
            onSelectDuration={c.setDefaultDuration}
            onChangePrice={c.setPriceForDuration}
          />

          {/* Sección Canchas superpuestas */}
          <CourtOverlapsSection
            currentCourtId={c.values.id}
            courts={courts}
            blockedCourts={c.values.blockedCourts}
            isInfoOpen={c.openInfoBadge === 'overlaps'}
            disabled={c.isBusy}
            onToggleInfo={() => c.toggleInfoBadge('overlaps')}
            onCloseInfo={() => c.setOpenInfoBadge(null)}
            onToggleBlockedCourt={c.toggleBlockedCourt}
          />

          {/* Botones inferiores */}
          <div className="pt-2 grid grid-cols-2 gap-3">
            <button
              type="button"
              disabled={c.isBusy}
              data-court-action="cancel"
              onClick={c.requestClose}
              style={{ backgroundColor: '#999494', color: '#FFFFFF' }}
              className="h-[44px] rounded-[10px] text-[13px] font-bold leading-none flex items-center justify-center cursor-pointer hover:opacity-90 active:scale-[0.99] transition-[opacity,transform] disabled:opacity-60"
            >
              Cancelar
            </button>
            <button
              type="button"
              disabled={!canSave}
              data-court-action="save"
              onClick={() => void c.executeSave()}
              style={{
                backgroundColor: canSave ? '#019F3A' : '#999494',
                color: '#FFFFFF',
              }}
              className={cn(
                'h-[44px] rounded-[10px] text-[13px] font-bold leading-none flex items-center justify-center transition-[background-color,opacity,transform]',
                canSave
                  ? 'cursor-pointer hover:!bg-[#018A33] active:scale-[0.99]'
                  : 'cursor-not-allowed'
              )}
            >
              {c.isBusy ? 'Guardando...' : 'Guardar'}
            </button>
          </div>
        </div>
      </div>

      <CourtConfirmDialogs
        showDiscardConfirm={c.showDiscardConfirm}
        deleteFlowState={c.deleteFlowState}
        deleteError={c.deleteError}
        isBusy={c.isBusy}
        onCancelDiscard={c.cancelDiscardConfirm}
        onConfirmDiscard={c.confirmDiscardChanges}
        onSaveFromDiscard={() => void c.handleSaveFromDiscard()}
        onCancelDelete={c.cancelDeleteConfirm}
        onConfirmDelete={c.confirmDeleteWithCountdown}
        onRetryDelete={() => void c.retryDelete()}
      />
    </div>
  );
};
