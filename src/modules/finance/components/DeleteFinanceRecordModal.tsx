import React from 'react';
import { CheckCircle2, Trash2 } from 'lucide-react';
import { cn } from '../../../lib/utils';

export interface DeleteFinanceRecordTarget {
  type: 'movement' | 'operation' | 'pending';
  id: string;
  movementId?: string | null;
  operationId?: string | null;
  bookingId?: string | null;
  title: string;
  client: string;
  amount: number;
  isIncome: boolean;
}

export interface DeleteFinanceRecordModalProps {
  target: DeleteFinanceRecordTarget | null;
  isDeleting: boolean;
  errorMessage?: string | null;
  onCancel: () => void;
  onConfirm: () => void;
}

export const DeleteFinanceRecordModal: React.FC<DeleteFinanceRecordModalProps> = ({
  target,
  isDeleting,
  errorMessage,
  onCancel,
  onConfirm
}) => {
  if (!target) return null;

  return (
    <div
      className="fixed inset-0 z-[75] flex items-center justify-center bg-black/75 backdrop-blur-xs p-4 animate-in fade-in duration-150"
      onClick={() => {
        if (!isDeleting) onCancel();
      }}
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className="bg-white dark:bg-slate-900 rounded-3xl p-6 max-w-sm w-full shadow-2xl border border-gray-100 dark:border-slate-800 space-y-4"
      >
        <div className="w-12 h-12 rounded-2xl bg-red-100 dark:bg-red-950/60 text-red-600 dark:text-red-400 flex items-center justify-center mx-auto">
          <Trash2 size={24} />
        </div>

        <div className="text-center space-y-2.5">
          <h3 className="text-sm font-black text-gray-900 dark:text-white">
            ¿Estás seguro de eliminar este registro?
          </h3>

          <div className="p-3 bg-gray-50 dark:bg-slate-800/60 rounded-xl text-left space-y-1 font-mono text-xs border border-gray-100 dark:border-slate-700/60">
            <div className="flex justify-between items-center text-gray-800 dark:text-slate-200 font-bold">
              <span className="text-gray-400 font-sans text-[11px]">Concepto:</span>
              <span className="truncate max-w-[180px]">{target.title}</span>
            </div>
            {target.client && (
              <div className="flex justify-between items-center text-gray-600 dark:text-slate-400 text-[11px]">
                <span className="text-gray-400 font-sans">Cliente/Prov:</span>
                <span className="truncate max-w-[180px]">{target.client}</span>
              </div>
            )}
            <div className="flex justify-between items-center pt-1 border-t border-gray-200/60 dark:border-slate-700/60">
              <span className="text-gray-400 font-sans text-[11px]">Monto:</span>
              <span className={cn('font-black text-sm', target.isIncome ? 'text-emerald-600' : 'text-red-600')}>
                ${target.amount.toLocaleString('es-AR')}
              </span>
            </div>
          </div>

          <p className="text-[11px] text-gray-500 dark:text-slate-400 leading-relaxed text-left">
            Se eliminará absolutamente de todos lados (Finanzas, Agenda de reservas, Stock de productos, Cuenta corriente del usuario y base de datos en la nube) como si nunca hubiera existido. Esta acción no se puede deshacer.
          </p>

          {errorMessage && (
            <div className="p-2.5 rounded-xl bg-red-50 dark:bg-red-950/50 border border-red-200 dark:border-red-900/60 text-left text-[11px] font-medium text-red-700 dark:text-red-300">
              {errorMessage}
            </div>
          )}
        </div>

        <div className="flex items-center gap-2 pt-2">
          <button
            type="button"
            disabled={isDeleting}
            onClick={onCancel}
            className="flex-1 py-2.5 rounded-xl bg-gray-100 dark:bg-slate-800 hover:bg-gray-200 dark:hover:bg-slate-700 text-gray-700 dark:text-slate-300 text-xs font-bold transition-colors cursor-pointer"
          >
            Cancelar
          </button>
          <button
            type="button"
            disabled={isDeleting}
            onClick={onConfirm}
            className="flex-1 py-2.5 rounded-xl bg-red-600 hover:bg-red-700 active:scale-95 text-white text-xs font-bold transition-all shadow-md shadow-red-900/20 cursor-pointer flex items-center justify-center gap-1.5"
          >
            {isDeleting ? (
              <span>Eliminando...</span>
            ) : (
              <>
                <Trash2 size={14} />
                <span>Sí, eliminar definitivamente</span>
              </>
            )}
          </button>
        </div>
      </div>
    </div>
  );
};

export const FinanceDeleteToast: React.FC<{ message: string | null }> = ({ message }) => {
  if (!message) return null;

  return (
    <div className="fixed bottom-6 left-1/2 -translate-x-1/2 z-[80] bg-emerald-600 text-white px-5 py-3 rounded-2xl shadow-2xl font-bold text-xs sm:text-sm flex items-center gap-2.5 animate-in fade-in slide-in-from-bottom-3 duration-200 border border-emerald-500/50">
      <CheckCircle2 size={18} className="shrink-0 text-white" />
      <span>{message}</span>
    </div>
  );
};
