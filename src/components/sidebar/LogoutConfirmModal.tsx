import React, { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { Loader2 } from 'lucide-react';

export interface LogoutConfirmModalProps {
  isOpen: boolean;
  isLoggingOut?: boolean;
  onCancel: () => void;
  onConfirm: () => void | Promise<void>;
}

export const LogoutConfirmModal: React.FC<LogoutConfirmModalProps> = ({
  isOpen,
  isLoggingOut = false,
  onCancel,
  onConfirm,
}) => {
  const [confirmActive, setConfirmActive] = useState(false);

  useEffect(() => {
    if (!isOpen) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !isLoggingOut) {
        event.stopPropagation();
        onCancel();
      }
    };
    document.addEventListener('keydown', handleKeyDown);
    return () => document.removeEventListener('keydown', handleKeyDown);
  }, [isOpen, isLoggingOut, onCancel]);

  if (!isOpen) return null;

  const modalContent = (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="logout-confirm-title"
      className="fixed inset-0 z-[130] flex items-center justify-center bg-black/45 p-4 pointer-events-auto"
      onClick={(event) => {
        event.preventDefault();
        event.stopPropagation();
        if (!isLoggingOut) onCancel();
      }}
    >
      <div
        onClick={(event) => event.stopPropagation()}
        className="w-full max-w-[320px] bg-white dark:bg-slate-900 rounded-xl px-6 pt-6 pb-5 shadow-2xl pointer-events-auto"
      >
        <h3
          id="logout-confirm-title"
          className="text-[20px] font-bold text-[#535353] dark:text-slate-100 leading-tight"
        >
          ¿Cerrar sesión?
        </h3>

        <p className="mt-2.5 text-[12px] font-normal text-[#999494] dark:text-slate-400 leading-relaxed">
          Tendrás que volver a iniciar sesión para acceder a tu cuenta.
        </p>

        <div className="mt-6 flex items-center justify-end gap-2">
          <button
            type="button"
            disabled={isLoggingOut}
            onClick={(event) => {
              event.preventDefault();
              event.stopPropagation();
              if (!isLoggingOut) onCancel();
            }}
            className="px-3.5 py-2 rounded-[2px] border-0 outline-none text-[12px] font-semibold text-[#999494] dark:text-slate-400 hover:bg-slate-100 dark:hover:bg-slate-800 active:bg-slate-200/70 dark:active:bg-slate-700/70 transition-colors cursor-pointer disabled:opacity-50"
          >
            Cancelar
          </button>

          <button
            type="button"
            disabled={isLoggingOut}
            onPointerDown={() => setConfirmActive(true)}
            onPointerUp={() => setConfirmActive(false)}
            onPointerLeave={() => setConfirmActive(false)}
            onPointerCancel={() => setConfirmActive(false)}
            onClick={(event) => {
              event.preventDefault();
              event.stopPropagation();
              onConfirm();
            }}
            className={`px-3.5 py-2 rounded-[2px] border-0 outline-none text-[12px] font-bold text-[#535353] dark:text-slate-100 hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors cursor-pointer disabled:opacity-50 inline-flex items-center gap-1.5 ${
              confirmActive ? 'bg-slate-200/70 dark:bg-slate-700/70' : 'bg-transparent'
            }`}
          >
            {isLoggingOut ? (
              <>
                <Loader2 size={13} className="animate-spin" />
                <span>Cerrando...</span>
              </>
            ) : (
              'Cerrar sesión'
            )}
          </button>
        </div>
      </div>
    </div>
  );

  if (typeof document !== 'undefined' && document.body) {
    return createPortal(modalContent, document.body);
  }

  return modalContent;
};
