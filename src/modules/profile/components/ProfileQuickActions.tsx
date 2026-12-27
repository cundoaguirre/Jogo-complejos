import React from 'react';
import { cn } from '../../../lib/utils';

export interface ProfileQuickActionsProps {
  isStaff: boolean;
  onOpenMostradorSheet?: (mode: 'mostrador' | 'gastos') => void;
}

export const ProfileQuickActions: React.FC<ProfileQuickActionsProps> = ({
  isStaff,
  onOpenMostradorSheet,
}) => {
  return (
    <div className={cn('grid gap-3', isStaff ? 'grid-cols-1' : 'grid-cols-2')}>
      <button
        type="button"
        onClick={() => onOpenMostradorSheet?.('mostrador')}
        className="rounded-[6px] border-0 outline-none shadow-none bg-[#FFFFFF] dark:bg-slate-900 py-3.5 px-4 text-center font-bold text-[17px] text-[#535353] dark:text-slate-100 cursor-pointer flex items-center justify-center active:scale-[0.97] hover:bg-[#F9F9F9] dark:hover:bg-slate-800 transition-[transform,background-color] duration-150 ease-out motion-reduce:active:scale-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#019F3A]/40"
      >
        Editar mostrador
      </button>

      {!isStaff && (
        <button
          type="button"
          onClick={() => onOpenMostradorSheet?.('gastos')}
          className="rounded-[6px] border-0 outline-none shadow-none bg-[#FFFFFF] dark:bg-slate-900 py-3.5 px-4 text-center font-bold text-[17px] text-[#535353] dark:text-slate-100 cursor-pointer flex items-center justify-center active:scale-[0.97] hover:bg-[#F9F9F9] dark:hover:bg-slate-800 transition-[transform,background-color] duration-150 ease-out motion-reduce:active:scale-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#019F3A]/40"
        >
          Editar gastos
        </button>
      )}
    </div>
  );
};
