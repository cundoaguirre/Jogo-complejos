import React, { useEffect, useRef, useState } from 'react';
import { MoreHorizontal } from 'lucide-react';
import { cn } from '../../lib/utils';

interface CourtActionsMenuProps {
  isOpen: boolean;
  disabled?: boolean;
  onToggle: () => void;
  onClose: () => void;
  onSelectDelete: () => void;
}

/**
 * Menú de tres puntos ubicado en la esquina superior derecha del formulario
 * cuando se está editando una cancha existente.
 * Reutiliza el patrón de hover/pressed destructivo del menú hamburguesa (SidebarUserFooter).
 */
export const CourtActionsMenu: React.FC<CourtActionsMenuProps> = ({
  isOpen,
  disabled = false,
  onToggle,
  onClose,
  onSelectDelete,
}) => {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const [isDeletePressed, setIsDeletePressed] = useState(false);

  useEffect(() => {
    if (!isOpen) {
      setIsDeletePressed(false);
      return;
    }
    const handleOutside = (event: MouseEvent | TouchEvent) => {
      const target = event.target as Node | null;
      if (containerRef.current && target && !containerRef.current.contains(target)) {
        onClose();
      }
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.stopPropagation();
        onClose();
      }
    };
    document.addEventListener('mousedown', handleOutside);
    document.addEventListener('touchstart', handleOutside);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('mousedown', handleOutside);
      document.removeEventListener('touchstart', handleOutside);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [isOpen, onClose]);

  return (
    <div ref={containerRef} className="relative" data-court-no-drag="true">
      <button
        type="button"
        disabled={disabled}
        data-court-actions-trigger="true"
        aria-label="Opciones de la cancha"
        aria-haspopup="menu"
        aria-expanded={isOpen}
        onClick={onToggle}
        className="p-1.5 -mr-1.5 rounded-full text-[#535353] dark:text-slate-200 hover:bg-[#F4F5F7] dark:hover:bg-slate-800 transition-colors cursor-pointer disabled:opacity-50"
      >
        <MoreHorizontal size={20} strokeWidth={2.2} />
      </button>

      {isOpen && (
        <div
          role="menu"
          data-court-actions-menu="true"
          className="absolute right-0 top-[calc(100%+4px)] z-[75] min-w-[138px] bg-white dark:bg-slate-900 border border-slate-100 dark:border-slate-700 rounded-[12px] shadow-[0_8px_28px_rgba(0,0,0,0.14)] py-1.5 px-1.5"
        >
          <button
            type="button"
            role="menuitem"
            data-court-action="delete"
            onPointerDown={() => setIsDeletePressed(true)}
            onPointerUp={() => setIsDeletePressed(false)}
            onPointerLeave={() => setIsDeletePressed(false)}
            onPointerCancel={() => setIsDeletePressed(false)}
            onClick={() => {
              setIsDeletePressed(false);
              onSelectDelete();
            }}
            className={cn(
              'w-full px-3 py-2 rounded-lg text-left text-[11px] font-bold transition-colors cursor-pointer whitespace-nowrap',
              isDeletePressed
                ? 'bg-red-50 text-red-600 dark:bg-red-950/40 dark:text-red-400'
                : 'bg-transparent text-[#999494] dark:text-slate-400 hover:bg-red-50 hover:text-red-600 active:bg-red-50 active:text-red-600 dark:hover:bg-red-950/40 dark:hover:text-red-400 dark:active:bg-red-950/40 dark:active:text-red-400'
            )}
          >
            Eliminar cancha
          </button>
        </div>
      )}
    </div>
  );
};
