import React from 'react';
import { createPortal } from 'react-dom';
import { Loader2 } from 'lucide-react';
import type { CourtDeleteFlowState } from './useCourtFormController';

interface CourtConfirmDialogsProps {
  showDiscardConfirm: boolean;
  deleteFlowState: CourtDeleteFlowState;
  deleteError: string | null;
  isBusy: boolean;
  onCancelDiscard: () => void;
  onConfirmDiscard: () => void;
  onSaveFromDiscard: () => void;
  onCancelDelete: () => void;
  onConfirmDelete: () => void;
  onRetryDelete: () => void;
}

function renderInPortal(content: React.ReactNode) {
  if (typeof document !== 'undefined' && document.body) {
    return createPortal(content, document.body);
  }
  return content;
}

/**
 * Tarjetas modales limpias (sin X ni fondos decorativos) para:
 * 1. Confirmar cierre con cambios pendientes.
 * 2. Confirmar eliminación de la cancha.
 * 3. Estado intermedio de eliminación con cancelación durante 6 segundos (y manejo de error).
 */
export const CourtConfirmDialogs: React.FC<CourtConfirmDialogsProps> = ({
  showDiscardConfirm,
  deleteFlowState,
  deleteError,
  isBusy,
  onCancelDiscard,
  onConfirmDiscard,
  onSaveFromDiscard,
  onCancelDelete,
  onConfirmDelete,
  onRetryDelete,
}) => {
  if (!showDiscardConfirm && deleteFlowState === 'idle') {
    return null;
  }

  return (
    <>
      {showDiscardConfirm &&
        renderInPortal(
          <div
            role="dialog"
            aria-modal="true"
            aria-labelledby="court-discard-title"
            data-court-dialog="discard-confirm"
            className="fixed inset-0 z-[130] flex items-center justify-center bg-black/45 p-4"
            onClick={(e) => {
              e.stopPropagation();
              if (!isBusy) onCancelDiscard();
            }}
          >
            <div
              onClick={(e) => e.stopPropagation()}
              className="w-full max-w-[320px] bg-white dark:bg-slate-900 rounded-[24px] px-6 py-6 shadow-[0_14px_40px_rgba(0,0,0,0.18)] text-center font-['Source_Sans_3',system-ui,sans-serif]"
            >
              <h4
                id="court-discard-title"
                style={{ color: '#535353' }}
                className="m-0 text-[20px] font-bold leading-[1.25] dark:!text-slate-100"
              >
                ¿Estás seguro?
              </h4>
              <p
                style={{ color: '#999494' }}
                className="mt-2 mb-0 text-[12px] font-normal leading-[1.4]"
              >
                Hay cambios que no han sido guardados.
              </p>

              <div className="mt-6 flex items-center justify-center gap-8">
                <button
                  type="button"
                  disabled={isBusy}
                  data-court-dialog-action="discard"
                  onClick={onConfirmDiscard}
                  style={{ color: '#999494' }}
                  className="bg-transparent border-0 p-1 text-[13px] font-bold cursor-pointer hover:opacity-80 disabled:opacity-50"
                >
                  No guardar
                </button>
                <button
                  type="button"
                  disabled={isBusy}
                  data-court-dialog-action="save"
                  onClick={onSaveFromDiscard}
                  style={{ color: '#019F3A' }}
                  className="bg-transparent border-0 p-1 text-[13px] font-bold cursor-pointer hover:opacity-80 disabled:opacity-50"
                >
                  Guardar
                </button>
              </div>
            </div>
          </div>
        )}

      {deleteFlowState === 'confirm' &&
        renderInPortal(
          <div
            role="dialog"
            aria-modal="true"
            aria-labelledby="court-delete-confirm-title"
            data-court-dialog="delete-confirm"
            className="fixed inset-0 z-[130] flex items-center justify-center bg-black/45 p-4"
            onClick={(e) => {
              e.stopPropagation();
              onCancelDelete();
            }}
          >
            <div
              onClick={(e) => e.stopPropagation()}
              className="w-full max-w-[330px] bg-white dark:bg-slate-900 rounded-[24px] px-6 py-6 shadow-[0_14px_40px_rgba(0,0,0,0.18)] text-center font-['Source_Sans_3',system-ui,sans-serif]"
            >
              <h4
                id="court-delete-confirm-title"
                style={{ color: '#535353' }}
                className="m-0 text-[20px] font-bold leading-[1.25] dark:!text-slate-100"
              >
                ¿Estás seguro?
              </h4>
              <p
                style={{ color: '#999494' }}
                className="mt-2 mb-0 text-[12px] font-normal leading-[1.4]"
              >
                Eliminarás esta cancha de manera permanente y perderás toda su información.
              </p>

              <div className="mt-6 flex items-center justify-center gap-8">
                <button
                  type="button"
                  data-court-dialog-action="confirm-delete"
                  onClick={onConfirmDelete}
                  style={{ color: '#999494' }}
                  className="bg-transparent border-0 p-1 text-[13px] font-bold cursor-pointer hover:opacity-80"
                >
                  Eliminar cancha
                </button>
                <button
                  type="button"
                  data-court-dialog-action="cancel-delete-confirm"
                  onClick={onCancelDelete}
                  style={{ color: '#535353' }}
                  className="bg-transparent border-0 p-1 text-[13px] font-bold cursor-pointer hover:opacity-80 dark:!text-slate-100"
                >
                  Cancelar
                </button>
              </div>
            </div>
          </div>
        )}

      {(deleteFlowState === 'counting' || deleteFlowState === 'deleting') &&
        renderInPortal(
          <div
            role="dialog"
            aria-modal="true"
            aria-labelledby="court-deleting-title"
            data-court-dialog="delete-progress"
            data-delete-state={deleteFlowState}
            className="fixed inset-0 z-[135] flex items-center justify-center bg-black/50 p-4"
          >
            <div className="w-full max-w-[300px] bg-white dark:bg-slate-900 rounded-[24px] px-6 py-7 shadow-[0_14px_40px_rgba(0,0,0,0.18)] flex flex-col items-center text-center font-['Source_Sans_3',system-ui,sans-serif]">
              <h4
                id="court-deleting-title"
                style={{ color: '#535353' }}
                className="m-0 text-[20px] font-bold leading-[1.25] dark:!text-slate-100"
              >
                Eliminando cancha
              </h4>

              <Loader2
                size={28}
                strokeWidth={2.2}
                aria-hidden="true"
                className="mt-5 animate-spin text-[#535353] dark:text-slate-200"
              />

              {deleteFlowState === 'counting' && (
                <button
                  type="button"
                  data-court-dialog-action="cancel-delete-countdown"
                  onClick={onCancelDelete}
                  style={{ backgroundColor: '#535353', color: '#FFFFFF' }}
                  className="mt-6 px-6 py-2 rounded-full text-[12px] font-bold leading-none cursor-pointer hover:opacity-90 active:scale-[0.98] transition-[opacity,transform]"
                >
                  Cancelar
                </button>
              )}
            </div>
          </div>
        )}

      {deleteFlowState === 'error' &&
        renderInPortal(
          <div
            role="dialog"
            aria-modal="true"
            aria-labelledby="court-delete-error-title"
            data-court-dialog="delete-error"
            className="fixed inset-0 z-[135] flex items-center justify-center bg-black/50 p-4"
            onClick={(e) => {
              e.stopPropagation();
              onCancelDelete();
            }}
          >
            <div
              onClick={(e) => e.stopPropagation()}
              className="w-full max-w-[320px] bg-white dark:bg-slate-900 rounded-[24px] px-6 py-6 shadow-[0_14px_40px_rgba(0,0,0,0.18)] text-center font-['Source_Sans_3',system-ui,sans-serif]"
            >
              <h4
                id="court-delete-error-title"
                style={{ color: '#535353' }}
                className="m-0 text-[18px] font-bold leading-[1.25] dark:!text-slate-100"
              >
                No se pudo eliminar
              </h4>
              <p
                style={{ color: '#999494' }}
                className="mt-2 mb-0 text-[12px] font-normal leading-[1.4]"
              >
                {deleteError || 'Ocurrió un error al eliminar la cancha.'}
              </p>

              <div className="mt-6 flex items-center justify-center gap-8">
                <button
                  type="button"
                  data-court-dialog-action="cancel-delete-error"
                  onClick={onCancelDelete}
                  style={{ color: '#999494' }}
                  className="bg-transparent border-0 p-1 text-[13px] font-bold cursor-pointer hover:opacity-80"
                >
                  Volver
                </button>
                <button
                  type="button"
                  data-court-dialog-action="retry-delete"
                  onClick={onRetryDelete}
                  style={{ color: '#019F3A' }}
                  className="bg-transparent border-0 p-1 text-[13px] font-bold cursor-pointer hover:opacity-80"
                >
                  Reintentar
                </button>
              </div>
            </div>
          </div>
        )}
    </>
  );
};
