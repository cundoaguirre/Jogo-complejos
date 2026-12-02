import React, { useMemo } from 'react';
import { User as UserIcon } from 'lucide-react';
import { utcMsToZonedParts } from '../../../shared/temporal';
import { areCourtsMutuallyBlocked } from '../../../lib/scheduleUtils';
import { resolveGridEmptyCellPrefill } from '../domain/agendaTemporalHelpers';
import type { AgendaGridProps } from '../types/agenda.types';

const HOUR_MS = 3_600_000;

export const AgendaGrid: React.FC<AgendaGridProps> = ({
  hourRows,
  rangeStartMs,
  closingLabel,
  slotHeight,
  displayedCourts,
  courts,
  dayActiveMatches,
  complexSchedule,
  operationalWindow,
  currentTimePos,
  currentTimeLabel,
  getMatchHostDisplayName,
  onMatchClick,
  onNewBooking,
}) => {
  const totalHeightPx = hourRows.length * slotHeight;
  const isNarrowLayout = displayedCourts.length >= 3;

  // Marcas :30 en el eje izquierdo si alguna reserva del día empieza a media hora
  const halfHourMarkers = useMemo(() => {
    const map = new Map<number, { startMs: number; label: string }>();
    for (const item of dayActiveMatches) {
      if (!item.temporal.valid || item.temporal.startAtMs === null) continue;
      const parts = utcMsToZonedParts(item.temporal.startAtMs, complexSchedule.timeZone);
      if (parts.minute === 30 && !map.has(item.temporal.startAtMs)) {
        map.set(item.temporal.startAtMs, {
          startMs: item.temporal.startAtMs,
          label: parts.hhmm,
        });
      }
    }
    return Array.from(map.values()).map((mk) => ({
      startMs: mk.startMs,
      label: mk.label,
      topPx: ((mk.startMs - rangeStartMs) / HOUR_MS) * slotHeight,
    }));
  }, [dayActiveMatches, complexSchedule.timeZone, rangeStartMs, slotHeight]);

  const getMatchesForCourt = (court: any) => {
    return dayActiveMatches.filter(({ match: m }) => {
      const cid = String(m.court_id ?? (m as any).courtId ?? '');
      return (
        cid === String(court.id) ||
        (court.name && (m.court_name === court.name || m.courtName === court.name))
      );
    });
  };

  const getBlockingMatchesForCourt = (court: any) => {
    return dayActiveMatches.filter(({ match: m }) => {
      const otherCourtId = (m as any).courtId || m.court_id;
      return areCourtsMutuallyBlocked(court.id, otherCourtId, courts);
    });
  };

  return (
    <div className="relative">
      <div className="flex items-center pb-2">
        <div className="w-14 shrink-0" />
        <div className="flex-1 flex gap-2">
          {displayedCourts.map((c, cIdx) => (
            <div
              key={`col-header-${c.id || cIdx}-${cIdx}`}
              className="flex-1 text-center text-sm font-medium text-gray-600 dark:text-slate-300 truncate"
            >
              {c.name}
            </div>
          ))}
        </div>
      </div>

      <div className="relative flex">
        <div className="w-14 shrink-0 relative" style={{ height: `${totalHeightPx}px` }}>
          {hourRows.map((row, i) => (
            <div
              key={`hour-slot-lbl-${row.slotStartMs}-${i}`}
              className="absolute left-0 -translate-y-1/2 text-xs font-medium text-gray-400 dark:text-slate-400 font-sans select-none"
              style={{ top: `${i * slotHeight}px` }}
            >
              {row.label}
            </div>
          ))}

          {halfHourMarkers.map((mk, mkIdx) => (
            <div
              key={`half-lbl-${mk.startMs}-${mkIdx}`}
              className="absolute left-0 -translate-y-1/2 text-[10px] font-semibold text-[#062EFC] dark:text-[#6680FF] font-sans select-none"
              style={{ top: `${mk.topPx}px` }}
            >
              {mk.label}
            </div>
          ))}

          {hourRows.length > 0 && (
            <div
              key="hour-slot-lbl-closing"
              className="absolute left-0 -translate-y-1/2 text-xs font-medium text-gray-400 dark:text-slate-400 font-sans select-none"
              style={{ top: `${totalHeightPx}px` }}
            >
              {closingLabel}
            </div>
          )}
        </div>

        <div className="flex-1 relative">
          {currentTimePos !== null && (
            <div
              className="absolute -left-14 right-0 z-20 flex items-center pointer-events-none -translate-y-1/2"
              style={{ top: `${currentTimePos}px` }}
            >
              <div className="w-14 shrink-0 text-left pl-0 text-[10px] font-semibold text-red-500">
                {currentTimeLabel}
              </div>
              <div className="w-2.5 h-2.5 rounded-full bg-red-500 shrink-0" />
              <div className="flex-1 h-[1.5px] bg-red-500" />
            </div>
          )}

          {/* Fondo de grilla fijo de 1 hora en 1 hora */}
          <div className="flex flex-col">
            {hourRows.map((row, hIdx) => (
              <div
                key={`grid-slot-row-${row.slotStartMs}-${hIdx}`}
                className="flex items-stretch gap-2 py-1"
                style={{ height: `${slotHeight}px` }}
              >
                {displayedCourts.map((court, cIdx) => {
                  const canBook = row.isBookable;
                  return (
                    <div
                      key={`grid-cell-${court.id || cIdx}-${cIdx}-${row.slotStartMs}-${hIdx}`}
                      onClick={() => {
                        if (!canBook) return;
                        const prefill = resolveGridEmptyCellPrefill({
                          court,
                          courts,
                          rowStartMs: row.slotStartMs,
                          opWindow: operationalWindow,
                          schedule: complexSchedule,
                          dayActiveMatches,
                        });
                        if (prefill) {
                          onNewBooking(prefill);
                        }
                      }}
                      className={
                        canBook
                          ? 'flex-1 h-full min-w-0 rounded-2xl bg-[#eeeeef] dark:bg-slate-800/70 hover:bg-gray-200/80 dark:hover:bg-slate-800 transition-colors cursor-pointer'
                          : 'flex-1 h-full min-w-0 rounded-2xl bg-slate-100/60 dark:bg-slate-900/40 border border-dashed border-slate-200/70 dark:border-slate-800/70 cursor-not-allowed'
                      }
                      title={
                        canBook
                          ? `Tocar para reservar ${court.name}`
                          : 'Horario fuera de la configuración operativa actual'
                      }
                    />
                  );
                })}
              </div>
            ))}
          </div>

          {/* Capa flotante de reservas y bloqueos posicionados por instante UTC real */}
          <div
            className="absolute inset-0 flex gap-2 pointer-events-none z-10"
            style={{ height: `${totalHeightPx}px` }}
          >
            {displayedCourts.map((court, cIdx) => {
              const courtMatches = getMatchesForCourt(court);
              const courtBlockings = getBlockingMatchesForCourt(court);

              return (
                <div key={`overlay-col-${court.id || cIdx}-${cIdx}`} className="flex-1 relative h-full min-w-0">
                  {courtBlockings.map(({ match: bm, temporal }, bIdx) => {
                    if (!temporal.valid || temporal.startAtMs === null || temporal.endAtMs === null) {
                      return null;
                    }
                    const durationMin = Math.max(
                      15,
                      Math.round((temporal.endAtMs - temporal.startAtMs) / 60_000)
                    );
                    const topPx = ((temporal.startAtMs - rangeStartMs) / HOUR_MS) * slotHeight + 4;
                    const heightPx = Math.max(22, (durationMin / 60) * slotHeight - 8);
                    return (
                      <div
                        key={`block_${court.id || cIdx}_${cIdx}_${bm.id || bIdx}_${bIdx}`}
                        style={{ top: `${topPx}px`, height: `${heightPx}px` }}
                        className="absolute left-0 right-0 rounded-2xl bg-amber-50/90 dark:bg-amber-950/60 border border-amber-200/80 dark:border-amber-900/60 flex items-center justify-center px-2 text-center select-none cursor-not-allowed pointer-events-auto"
                        title={`Bloqueada por turno confirmado en ${bm.courtName || bm.court_name || 'cancha superpuesta'}`}
                      >
                        <span className="text-[10px] sm:text-[11px] font-semibold text-amber-700 dark:text-amber-400 truncate">
                          Bloqueada ({bm.courtName || bm.court_name || 'Superpuesta'})
                        </span>
                      </div>
                    );
                  })}

                  {courtMatches.map(({ match, temporal }, mIdx) => {
                    if (!temporal.valid || temporal.startAtMs === null || temporal.endAtMs === null) {
                      return null;
                    }
                    const durationMin = Math.max(
                      15,
                      Math.round((temporal.endAtMs - temporal.startAtMs) / 60_000)
                    );
                    const topPx = ((temporal.startAtMs - rangeStartMs) / HOUR_MS) * slotHeight + 4;
                    const heightPx = Math.max(22, (durationMin / 60) * slotHeight - 8);

                    const totalPrice = Number((match as any).price_total ?? match.price ?? 0);
                    const paidAmount =
                      match.payment_status === 'paid'
                        ? totalPrice
                        : Number((match as any).amount_paid ?? match.deposit ?? 0);
                    const isFullyPaid =
                      (totalPrice > 0 && paidAmount >= totalPrice) ||
                      match.payment_status === 'paid' ||
                      (match as any).paymentStatus === 'pagado';
                    const isCompact = isNarrowLayout || durationMin <= 30;

                    return (
                      <div
                        key={`card_${court.id || cIdx}_${cIdx}_${match.id || mIdx}_${mIdx}`}
                        onClick={(e) => {
                          e.preventDefault();
                          e.stopPropagation();
                          onMatchClick(match);
                        }}
                        style={{ top: `${topPx}px`, height: `${heightPx}px` }}
                        className={`absolute left-0 right-0 rounded-2xl cursor-pointer transition-all hover:shadow-xs overflow-hidden select-none pointer-events-auto ${
                          isFullyPaid
                            ? 'bg-emerald-50/90 dark:bg-emerald-950/65 border border-emerald-200/80 dark:border-emerald-900/60 text-emerald-800 dark:text-emerald-300'
                            : 'bg-red-50/90 dark:bg-red-950/65 border border-red-200/80 dark:border-red-900/60 text-red-800 dark:text-red-300'
                        }`}
                      >
                        {isCompact ? (
                          <div className="flex items-center justify-between gap-1 px-2.5 h-full w-full leading-none min-w-0">
                            <div className="flex items-center gap-1 min-w-0 flex-1">
                              <UserIcon size={11} className="shrink-0 opacity-80" />
                              <span className="truncate text-[10px] sm:text-[11px] font-medium">
                                {getMatchHostDisplayName(match)}
                              </span>
                            </div>
                            <span className="text-[10px] font-bold shrink-0 whitespace-nowrap">
                              ${paidAmount.toLocaleString('es-AR')}
                            </span>
                          </div>
                        ) : (
                          <div className="flex items-center justify-between gap-2 px-3.5 h-full w-full min-w-0">
                            <div className="flex items-center gap-1.5 min-w-0 flex-1 truncate">
                              <UserIcon size={14} className="shrink-0 opacity-80" />
                              <span className="truncate font-medium text-xs sm:text-sm">
                                {getMatchHostDisplayName(match)}
                              </span>
                            </div>
                            <span className="font-semibold text-xs sm:text-sm shrink-0 whitespace-nowrap">
                              ${paidAmount.toLocaleString('es-AR')}
                            </span>
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              );
            })}
          </div>
        </div>
      </div>
    </div>
  );
};
