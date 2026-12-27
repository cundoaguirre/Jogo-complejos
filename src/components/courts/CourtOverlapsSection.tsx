import React from 'react';
import type { Court } from '../../types';
import { cn } from '../../lib/utils';
import { CourtInfoBadge } from './CourtInfoBadge';

const OVERLAPS_INFO_TEXT =
  'Seleccioná las canchas que comparten el mismo espacio físico. Si esta cancha tiene un turno confirmado, las seleccionadas quedarán bloqueadas automáticamente en ese horario.';

interface CourtOverlapsSectionProps {
  currentCourtId?: string | number;
  courts: Array<Partial<Court>>;
  blockedCourts: string[];
  isInfoOpen: boolean;
  disabled?: boolean;
  onToggleInfo: () => void;
  onCloseInfo: () => void;
  onToggleBlockedCourt: (courtId: string) => void;
}

export const CourtOverlapsSection: React.FC<CourtOverlapsSectionProps> = ({
  currentCourtId,
  courts,
  blockedCourts,
  isInfoOpen,
  disabled = false,
  onToggleInfo,
  onCloseInfo,
  onToggleBlockedCourt,
}) => {
  const candidates = (courts || []).filter(
    (c) =>
      c &&
      c.id !== undefined &&
      c.id !== null &&
      (currentCourtId === undefined ||
        currentCourtId === null ||
        String(c.id) !== String(currentCourtId))
  );

  return (
    <div>
      <div className="flex items-center gap-1.5 mb-2.5">
        <span className="text-[12px] font-normal leading-[1.25] text-[#999494]">
          Canchas superpuestas (Bloqueo mutuo)
        </span>
        <CourtInfoBadge
          id="overlaps"
          text={OVERLAPS_INFO_TEXT}
          isOpen={isInfoOpen}
          onToggle={onToggleInfo}
          onClose={onCloseInfo}
          align="right"
        />
      </div>

      {candidates.length > 0 ? (
        <div className="flex flex-wrap gap-2">
          {candidates.map((c, idx) => {
            const courtId = String(c.id);
            const isBlocked = blockedCourts.includes(courtId);
            return (
              <button
                key={`overlap-pill-${courtId}-${idx}`}
                type="button"
                disabled={disabled}
                data-overlap-court={courtId}
                aria-pressed={isBlocked}
                onClick={() => onToggleBlockedCourt(courtId)}
                className={cn(
                  'px-3 py-1.5 rounded-[8px] text-[12px] leading-none flex items-center gap-1.5 transition-colors cursor-pointer disabled:opacity-60 disabled:cursor-not-allowed',
                  isBlocked
                    ? 'bg-[#F59E0B] text-white font-semibold'
                    : 'bg-[#F4F5F7] text-[#999494] font-normal hover:bg-slate-200/70 dark:bg-slate-800 dark:hover:bg-slate-700'
                )}
              >
                <span>{c.name || `Cancha ${idx + 1}`}</span>
                {isBlocked && (
                  <span className="px-1.5 py-0.5 rounded-[5px] bg-[#D97706] text-white text-[10px] font-semibold leading-none">
                    Bloqueada
                  </span>
                )}
              </button>
            );
          })}
        </div>
      ) : (
        <p className="text-[11px] text-[#999494] font-normal m-0">
          No hay otras canchas creadas para vincular.
        </p>
      )}
    </div>
  );
};
