import React, { useEffect, useMemo, useRef, useState } from 'react';
import { MoreHorizontal } from 'lucide-react';
import type { Court } from '../../../types';
import type { DayScheduleSaaS } from '../../../shared/temporal';
import { cn } from '../../../lib/utils';
import {
  formatCourtSportBadge,
  getSportColor,
  getSurfaceLabel,
} from '../../../lib/courts/sportsConfig';
import {
  deriveIsScheduleOpenNow,
  getCourtDefaultPriceDisplay,
} from '../utils/profileDerivations';
import { OpenClosedSegmented } from './OpenClosedSegmented';

export interface ProfileCourtsCardProps {
  courts: Court[];
  hours: DayScheduleSaaS[];
  timeZone: string;
  isStaff: boolean;
  onEditHours: () => void;
  onCreateCourt: () => void;
  onEditCourt: (court: Court) => void;
}

const StadiumCourtIcon: React.FC<{ className?: string }> = ({ className }) => (
  <svg
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="1.8"
    strokeLinecap="round"
    strokeLinejoin="round"
    className={className}
    aria-hidden="true"
  >
    <ellipse cx="12" cy="9" rx="8.5" ry="3.5" />
    <path d="M3.5 9v5.5c0 1.93 3.8 3.5 8.5 3.5s8.5-1.57 8.5-3.5V9" />
    <path d="M8 12.2v4.8" />
    <path d="M12 12.5v5.5" />
    <path d="M16 12.2v4.8" />
  </svg>
);

export const ProfileCourtsCard: React.FC<ProfileCourtsCardProps> = ({
  courts,
  hours,
  timeZone,
  isStaff,
  onEditHours,
  onCreateCourt,
  onEditCourt,
}) => {
  const [courtMenuOpen, setCourtMenuOpen] = useState(false);
  const menuContainerRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!courtMenuOpen) return;

    const handlePointerDown = (event: MouseEvent) => {
      if (
        menuContainerRef.current &&
        !menuContainerRef.current.contains(event.target as Node)
      ) {
        setCourtMenuOpen(false);
      }
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setCourtMenuOpen(false);
      }
    };

    document.addEventListener('mousedown', handlePointerDown);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('mousedown', handlePointerDown);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [courtMenuOpen]);

  const isScheduleOpenNow = useMemo(
    () => deriveIsScheduleOpenNow({ hours, timeZone }),
    [hours, timeZone]
  );

  return (
    <section className="bg-white dark:bg-slate-900 rounded-[24px] p-5 sm:p-6 shadow-xs relative">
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
              aria-expanded={courtMenuOpen}
            >
              <MoreHorizontal size={22} />
            </button>

            {courtMenuOpen && (
              <div
                className="absolute right-0 top-9 z-30 bg-white dark:bg-slate-900 border border-gray-100 dark:border-slate-700 rounded-xl shadow-lg py-1 w-40"
                onClick={() => setCourtMenuOpen(false)}
              >
                <button
                  type="button"
                  onClick={() => {
                    setCourtMenuOpen(false);
                    onEditHours();
                  }}
                  className="w-full text-left px-3.5 py-2 text-xs font-semibold text-[#535353] dark:text-slate-200 hover:bg-[#F9F9F9] dark:hover:bg-slate-800 cursor-pointer"
                >
                  Editar horario
                </button>
              </div>
            )}
          </div>
        )}
      </div>

      <div className="space-y-2.5 mt-4">
        {courts.map((court, cIdx) => {
          const { price, durationLabel } = getCourtDefaultPriceDisplay(court);
          const sportBadgeText = formatCourtSportBadge(court);
          const surfaceLabel = getSurfaceLabel(court.surface);
          const isInactive = court.status === 'inactiva';
          const isCourtOpenNow = !isInactive && isScheduleOpenNow;
          const statusTitle = isInactive
            ? 'Cancha inactiva'
            : isScheduleOpenNow
              ? 'Abierto según horario del complejo'
              : 'Cerrado según horario del complejo';
          const stableKey = court.id
            ? `profile-court-pill-${court.id}`
            : `profile-court-pill-idx-${cIdx}`;

          return (
            <div
              key={stableKey}
              onClick={!isStaff ? () => onEditCourt(court) : undefined}
              className={cn(
                'rounded-2xl bg-[#F9F9F9] dark:bg-slate-800/70 px-3.5 py-2.5 flex items-start justify-between gap-3 transition-colors duration-150',
                !isStaff
                  ? 'hover:bg-[#F2F2F2] dark:hover:bg-slate-800 cursor-pointer'
                  : 'cursor-default'
              )}
            >
              {/* Izquierda: ícono + nombre + superficie + estado derivado Abierto | Cerrado */}
              <div className="flex items-start gap-2.5 min-w-0 flex-1">
                <StadiumCourtIcon className="w-[18px] h-[18px] text-[#535353] dark:text-slate-300 shrink-0 mt-0.5" />
                <div className="flex flex-col min-w-0 text-left gap-0.5">
                  <div className="flex items-center gap-1.5 min-w-0">
                    <span className="text-[12px] font-normal text-[#535353] dark:text-slate-100 truncate">
                      {court.name}
                    </span>
                    {isInactive && (
                      <span className="text-[10px] font-normal text-[#999494] shrink-0">
                        (Inactiva)
                      </span>
                    )}
                  </div>
                  <span className="text-[10px] font-normal text-[#999494] dark:text-slate-400">
                    {surfaceLabel}
                  </span>
                  <div className="mt-1">
                    <OpenClosedSegmented
                      isOpen={isCourtOpenNow}
                      readOnly
                      compact
                      ariaLabel={`Estado de ${court.name}`}
                      title={statusTitle}
                    />
                  </div>
                </div>
              </div>

              {/* Derecha: precio y duración predeterminados + badge de deporte */}
              <div className="flex flex-col items-end shrink-0 gap-1">
                <span className="text-[12px] text-[#535353] dark:text-slate-100 tabular-nums whitespace-nowrap">
                  <span className="font-bold">${price.toLocaleString('es-AR')}</span>
                  <span className="font-normal">
                    {durationLabel === 'h' ? 'h' : ` ${durationLabel}`}
                  </span>
                </span>
                <span
                  style={{ backgroundColor: getSportColor(court.sport || court.type) }}
                  className="px-2.5 py-0.5 rounded-full text-white text-[10px] font-normal text-center whitespace-nowrap"
                >
                  {sportBadgeText}
                </span>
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
