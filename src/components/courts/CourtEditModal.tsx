import React from 'react';
import { AlertCircle } from 'lucide-react';
import type { Court } from '../../types';
import { cn } from '../../lib/utils';
import { useCourtFormController } from './useCourtFormController';
import { useSheetDragDismiss } from './useSheetDragDismiss';
import { CourtActionsMenu } from './CourtActionsMenu';
import { CourtIdentityFields } from './CourtIdentityFields';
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
      data-no-drawer-swipe="true"
      className="fixed inset-0 z-50 flex items-end justify-center bg-black/45 backdrop-blur-[1px] overscroll-contain touch-none"
      onClick={handleBackdropClick}
    >
      <div
        ref={drag.sheetRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="court-sheet-title"
        data-court-sheet="true"
        data-no-drawer-swipe="true"
        data-court-mode={c.isEditing ? 'edit' : 'create'}
        data-court-dirty={c.isDirty ? 'true' : 'false'}
        onClick={(e) => e.stopPropagation()}
        style={{
          transform: drag.dragOffsetY > 0 ? `translate3d(0, ${drag.dragOffsetY}px, 0)` : 'translate3d(0, 0, 0)',
          transition: drag.isDragging ? 'none' : 'transform 260ms cubic-bezier(0.22, 1, 0.36, 1)',
        }}
        className="w-full max-w-[480px] bg-white dark:bg-slate-900 rounded-t-[28px] shadow-[0_-10px_40px_rgba(0,0,0,0.16)] max-h-[92dvh] flex flex-col font-['Source_Sans_3',system-ui,sans-serif] overscroll-contain select-none sm:select-auto will-change-transform"
        {...drag.sheetHandlers}
      >
        {/* Barra superior de arrastre */}
        <div
          data-court-drag-handle="true"
          className="pt-3 pb-1 flex justify-center cursor-grab active:cursor-grabbing shrink-0 touch-none"
        >
          <span className="w-16 h-[4px] rounded-full bg-[#B5B5B5] dark:bg-slate-600" />
        </div>

        {/* Encabezado */}
        <div className="px-6 pt-2 pb-3 flex items-center justify-between gap-3 shrink-0 touch-none">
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
        <div className="flex-1 overflow-y-auto overflow-x-hidden overscroll-contain touch-pan-y px-6 pb-[calc(env(safe-area-inset-bottom)+24px)] space-y-5">
          {c.saveError && (
            <div
              role="alert"
              className="flex items-start gap-2 rounded-[10px] bg-red-50 dark:bg-red-950/40 border border-red-200 dark:border-red-900/60 px-3 py-2.5 text-[11px] font-medium text-red-700 dark:text-red-300"
            >
              <AlertCircle size={14} className="shrink-0 mt-0.5" />
              <span>{c.saveError}</span>
            </div>
          )}

          {/* Identidad y especificaciones básicas */}
          <CourtIdentityFields
            values={c.values}
            nameError={c.validation.errors.name}
            showValidationErrors={c.showValidationErrors}
            openDropdown={c.openDropdown}
            disabled={c.isBusy}
            onChangeName={c.setName}
            onChangeStatus={c.setStatus}
            onChangeSport={c.setSport}
            onChangeType={c.setType}
            onChangeSurface={c.setSurface}
            onChangeRoofed={c.setIsRoofed}
            onToggleDropdown={c.toggleDropdown}
            onCloseDropdown={() => c.setOpenDropdown(null)}
          />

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
