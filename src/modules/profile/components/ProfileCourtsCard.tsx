import React, { useEffect, useRef, useState } from 'react';
import { MoreHorizontal } from 'lucide-react';
import type { Court } from '../../../types';
import { cn } from '../../../lib/utils';
import { getSportColor, getSurfaceLabel } from '../../../lib/courts/sportsConfig';
import {
  getCourtDefaultPriceDisplay,
  resolveCourtSport,
} from '../utils/profileDerivations';

export interface ProfileCourtsCardProps {
  courts: Court[];
  isStaff: boolean;
  onEditHours: () => void;
  onCreateCourt: () => void;
  onEditCourt: (court: Court) => void;
}

/**
 * Ícono lineal cenital de cancha deportiva (rectángulo con línea media,
 * círculo central y áreas), coherente con la iconografía Lucide de Jogo.
 */
const SportsCourtIcon: React.FC<{ className?: string }> = ({ className }) => (
  <svg
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="1.75"
    strokeLinecap="round"
    strokeLinejoin="round"
    className={className}
    aria-hidden="true"
  >
    <rect x="2.5" y="5.5" width="19" height="13" rx="2" />
    <line x1="12" y1="5.5" x2="12" y2="18.5" />
    <circle cx="12" cy="12" r="2.2" />
    <path d="M2.5 9.25h2.75v5.5H2.5" />
    <path d="M21.5 9.25h-2.75v5.5h2.75" />
  </svg>
);

export const ProfileCourtsCard: React.FC<ProfileCourtsCardProps> = ({
  courts,
  isStaff,
  onEditHours,
  onCreateCourt,
  onEditCourt,
}) => {
  const [courtMenuOpen, setCourtMenuOpen] = useState(false);
  const [isHoursPressed, setIsHoursPressed] = useState(false);
  const menuContainerRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!courtMenuOpen) {
      setIsHoursPressed(false);
      return;
    }

    const handleOutside = (event: MouseEvent | TouchEvent) => {
      const target = event.target as Node | null;
      if (menuContainerRef.current && target && !menuContainerRef.current.contains(target)) {
        setCourtMenuOpen(false);
      }
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.stopPropagation();
        setCourtMenuOpen(false);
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
  }, [courtMenuOpen]);

  return (
    <section className="bg-[#FFFFFF] dark:bg-slate-900 rounded-[6px] border-0 outline-none shadow-none p-5 sm:p-6 relative">
      <div className="flex items-center justify-between">
        <h3 className="text-[17px] font-bold text-[#535353] dark:text-slate-100 leading-tight">
          Canchas
        </h3>

        {!isStaff && (
          <div ref={menuContainerRef} className="relative">
            <button
              type="button"
              onClick={() => setCourtMenuOpen((prev) => !prev)}
              className="p-1.5 -mr-1.5 rounded-full text-[#999494] hover:text-[#535353] dark:hover:text-slate-200 hover:bg-[#F9F9F9] dark:hover:bg-slate-800 transition-colors cursor-pointer"
              title="Opciones de canchas"
              aria-label="Opciones de canchas"
              aria-haspopup="menu"
              aria-expanded={courtMenuOpen}
            >
              <MoreHorizontal size={22} />
            </button>

            {courtMenuOpen && (
              <div
                role="menu"
                className="absolute right-0 top-[calc(100%+4px)] z-30 min-w-[144px] bg-white dark:bg-slate-900 border-0 rounded-[12px] shadow-[0_8px_28px_rgba(0,0,0,0.14)] py-1.5 px-1.5"
              >
                <button
                  type="button"
                  role="menuitem"
                  data-profile-action="edit-hours"
                  onPointerDown={() => setIsHoursPressed(true)}
                  onPointerUp={() => setIsHoursPressed(false)}
                  onPointerLeave={() => setIsHoursPressed(false)}
                  onPointerCancel={() => setIsHoursPressed(false)}
                  onClick={() => {
                    setIsHoursPressed(false);
                    setCourtMenuOpen(false);
                    onEditHours();
                  }}
                  className={cn(
                    'w-full px-3 py-2 rounded-lg text-left text-[11px] font-bold text-[#535353] hover:text-[#535353] focus:text-[#535353] active:text-[#535353] dark:text-slate-200 dark:hover:text-slate-200 dark:focus:text-slate-200 dark:active:text-slate-200 transition-colors cursor-pointer whitespace-nowrap focus-visible:outline-none focus-visible:bg-[#F4F5F7] dark:focus-visible:bg-slate-800',
                    isHoursPressed
                      ? 'bg-[#F4F5F7] dark:bg-slate-800'
                      : 'bg-transparent hover:bg-[#F4F5F7] active:bg-[#F4F5F7] dark:hover:bg-slate-800 dark:active:bg-slate-800'
                  )}
                >
                  Editar horario
                </button>
              </div>
            )}
          </div>
        )}
      </div>

      <div className="space-y-2 mt-4">
        {courts.map((court, cIdx) => {
          const { price, durationLabel } = getCourtDefaultPriceDisplay(court);
          const sportDef = resolveCourtSport(court);
          const surfaceLabel = getSurfaceLabel(court.surface);
          const isInactive = court.status === 'inactiva';
          const stableKey = court.id
            ? `profile-court-pill-${court.id}`
            : `profile-court-pill-idx-${cIdx}`;

          return (
            <div
              key={stableKey}
              onClick={!isStaff ? () => onEditCourt(court) : undefined}
              className={cn(
                'rounded-[6px] bg-[#F9F9F9] dark:bg-slate-800/70 border-0 shadow-none px-3.5 py-2.5 flex items-center justify-between gap-3 transition-colors duration-150',
                !isStaff
                  ? 'hover:bg-[#F2F2F2] dark:hover:bg-slate-800 cursor-pointer'
                  : 'cursor-default'
              )}
            >
              {/* Izquierda: ícono de cancha deportiva alineado con el nombre en negrita + superficie debajo */}
              <div className="flex flex-col min-w-0 flex-1 text-left gap-0.5">
                <div className="flex items-center gap-2 min-w-0">
                  <SportsCourtIcon className="w-4 h-4 text-[#535353] dark:text-slate-300 shrink-0" />
                  <div className="flex items-center gap-1.5 min-w-0">
                    <span className="text-[12px] font-bold text-[#535353] dark:text-slate-100 leading-tight truncate">
                      {court.name}
                    </span>
                    {isInactive && (
                      <span className="text-[10px] font-normal text-[#999494] shrink-0">
                        (Inactiva)
                      </span>
                    )}
                  </div>
                </div>
                <span className="pl-[24px] text-[10px] font-normal text-[#999494] dark:text-slate-400 leading-tight">
                  {surfaceLabel}
                </span>
              </div>

              {/* Derecha: precio y duración predeterminados + badge de deporte real */}
              <div className="flex flex-col items-end shrink-0 gap-1">
                <span className="text-[12px] text-[#535353] dark:text-slate-100 tabular-nums whitespace-nowrap">
                  <span className="font-bold">${price.toLocaleString('es-AR')}</span>
                  <span className="font-normal">
                    {durationLabel === 'h' ? 'h' : ` ${durationLabel}`}
                  </span>
                </span>
                {sportDef && (
                  <span
                    style={{ backgroundColor: getSportColor(sportDef.value) }}
                    className="px-2.5 py-0.5 rounded-full text-white text-[10px] font-normal text-center whitespace-nowrap"
                  >
                    {sportDef.label}
                  </span>
                )}
              </div>
            </div>
          );
        })}

        {courts.length === 0 && (
          <div className="py-6 text-center text-[12px] text-[#999494] dark:text-slate-400">
            Aún no has registrado canchas en esta sede.
          </div>
        )}
      </div>

      {/* Botón + nueva cancha alineado a la derecha debajo de la última cancha */}
      {!isStaff && (
        <div className="flex justify-end mt-3">
          <button
            type="button"
            onClick={onCreateCourt}
            className="w-fit text-[12px] font-bold text-[#019F3A] hover:text-[#018530] cursor-pointer active:scale-[0.97] transition-[color,transform] duration-150 motion-reduce:active:scale-100"
          >
            + nueva cancha
          </button>
        </div>
      )}
    </section>
  );
};
