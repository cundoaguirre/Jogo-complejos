import React, { useMemo } from 'react';
import { utcMsToZonedParts } from '../../../shared/temporal';
import { areCourtsMutuallyBlocked } from '../../../lib/scheduleUtils';
import { cn } from '../../../lib/utils';
import { resolveGridEmptyCellPrefill } from '../domain/agendaTemporalHelpers';
import type { AgendaGridProps } from '../types/agenda.types';
import { AgendaBookingCard } from './AgendaBookingCard';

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
  const needsHorizontalScroll = displayedCourts.length >= 4;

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
    <div className={cn('relative', needsHorizontalScroll && 'overflow-x-auto no-scrollbar')}>
      <div className={cn(needsHorizontalScroll ? 'min-w-max' : 'w-full')}>
        {/* Encabezado de columnas de canchas */}
        <div className="flex items-center pb-2">
          <div
            className={cn(
              'w-11 sm:w-12 shrink-0',
              needsHorizontalScroll && 'sticky left-0 z-20 bg-[#FFFFFF] dark:bg-slate-900'
            )}
          />
          <div className="flex-1 flex gap-1">
            {displayedCourts.map((c, cIdx) => (
              <div
                key={`col-header-${c.id || cIdx}-${cIdx}`}
                className={cn(
                  'flex-1 text-center text-[9.5px] md:text-xs font-normal text-[#999494] dark:text-slate-400 truncate',
                  needsHorizontalScroll ? 'min-w-[96px] md:min-w-0' : 'min-w-0'
                )}
              >
                {c.name}
              </div>
            ))}
          </div>
        </div>

        {/* Cuerpo principal: Eje horario fijo a la izquierda + Grilla de columnas */}
        <div className="relative flex">
          {/* Eje de horas */}
          <div
            className={cn(
              'w-11 sm:w-12 shrink-0 relative',
              needsHorizontalScroll && 'sticky left-0 z-20 bg-[#FFFFFF] dark:bg-slate-900'
            )}
            style={{ height: `${totalHeightPx}px` }}
          >
            {hourRows.map((row, i) => (
              <div
                key={`hour-slot-lbl-${row.slotStartMs}-${i}`}
                className="absolute left-0 -translate-y-1/2 text-[9.5px] md:text-xs font-normal text-[#999494] dark:text-slate-400 tabular-nums select-none"
                style={{ top: `${i * slotHeight}px` }}
              >
                {row.label}
              </div>
            ))}

            {halfHourMarkers.map((mk, mkIdx) => (
              <div
                key={`half-lbl-${mk.startMs}-${mkIdx}`}
                className="absolute left-0 -translate-y-1/2 text-[9px] md:text-[10px] font-medium text-[#062EFC] dark:text-[#6680FF] tabular-nums select-none"
                style={{ top: `${mk.topPx}px` }}
              >
                {mk.label}
              </div>
            ))}

            {hourRows.length > 0 && (
              <div
                key="hour-slot-lbl-closing"
                className="absolute left-0 -translate-y-1/2 text-[9.5px] md:text-xs font-normal text-[#999494] dark:text-slate-400 tabular-nums select-none"
                style={{ top: `${totalHeightPx}px` }}
              >
                {closingLabel}
              </div>
            )}

            {currentTimePos !== null && (
              <div
                className="absolute left-0 right-1 -translate-y-1/2 text-[9px] font-semibold text-red-500 tabular-nums select-none pointer-events-none bg-[#FFFFFF]/90 dark:bg-slate-900/90 pr-0.5"
                style={{ top: `${currentTimePos}px` }}
              >
                {currentTimeLabel}
              </div>
            )}
          </div>

          {/* Columnas de celdas y bloques de reserva */}
          <div className="flex-1 relative">
            {currentTimePos !== null && (
              <div
                className="absolute left-0 right-0 z-20 flex items-center pointer-events-none -translate-y-1/2"
                style={{ top: `${currentTimePos}px` }}
              >
                <div className="w-2 h-2 rounded-full bg-red-500 shrink-0 -ml-1" />
                <div className="flex-1 h-[1.5px] bg-red-500" />
              </div>
            )}

            {/* Fondo de grilla fijo de 1 hora en 1 hora */}
            <div className="flex flex-col">
              {hourRows.map((row, hIdx) => (
                <div
                  key={`grid-slot-row-${row.slotStartMs}-${hIdx}`}
                  className="flex items-stretch gap-1 py-[2px]"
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
                        className={cn(
                          'flex-1 h-full rounded-[6px] transition-colors',
                          needsHorizontalScroll ? 'min-w-[96px] md:min-w-0' : 'min-w-0',
                          canBook
                            ? 'bg-[#F7F7F7] dark:bg-slate-800/70 hover:bg-[#EFEFEF] dark:hover:bg-slate-800 cursor-pointer'
                            : 'bg-slate-100/60 dark:bg-slate-900/40 border border-dashed border-slate-200/70 dark:border-slate-800/70 cursor-not-allowed'
                        )}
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
              className="absolute inset-0 flex gap-1 pointer-events-none z-10"
              style={{ height: `${totalHeightPx}px` }}
            >
              {displayedCourts.map((court, cIdx) => {
                const courtMatches = getMatchesForCourt(court);
                const courtBlockings = getBlockingMatchesForCourt(court);

                return (
                  <div
                    key={`overlay-col-${court.id || cIdx}-${cIdx}`}
                    className={cn(
                      'flex-1 relative h-full',
                      needsHorizontalScroll ? 'min-w-[96px] md:min-w-0' : 'min-w-0'
                    )}
                  >
                    {courtBlockings.map(({ match: bm, temporal }, bIdx) => {
                      if (!temporal.valid || temporal.startAtMs === null || temporal.endAtMs === null) {
                        return null;
                      }
                      const durationMin = Math.max(
                        15,
                        Math.round((temporal.endAtMs - temporal.startAtMs) / 60_000)
                      );
                      const topPx = ((temporal.startAtMs - rangeStartMs) / HOUR_MS) * slotHeight + 2;
                      const heightPx = Math.max(22, (durationMin / 60) * slotHeight - 4);
                      return (
                        <div
                          key={`block_${court.id || cIdx}_${cIdx}_${bm.id || bIdx}_${bIdx}`}
                          style={{ top: `${topPx}px`, height: `${heightPx}px` }}
                          className="absolute left-0 right-0 rounded-[6px] border-0 bg-amber-500/15 dark:bg-amber-950/60 flex items-center justify-center px-2 text-center select-none cursor-not-allowed pointer-events-auto"
                          title={`Bloqueada por turno confirmado en ${bm.courtName || bm.court_name || 'cancha superpuesta'}`}
                        >
                          <span className="text-[9.5px] md:text-xs font-normal text-amber-800 dark:text-amber-300 truncate">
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
                      const topPx = ((temporal.startAtMs - rangeStartMs) / HOUR_MS) * slotHeight + 2;
                      const heightPx = Math.max(22, (durationMin / 60) * slotHeight - 4);

                      const totalPrice = Number((match as any).price_total ?? match.price ?? 0);
                      const paidAmount =
                        match.payment_status === 'paid'
                          ? totalPrice
                          : Number((match as any).amount_paid ?? match.deposit ?? 0);
                      const isFullyPaid =
                        (totalPrice > 0 && paidAmount >= totalPrice) ||
                        match.payment_status === 'paid' ||
                        (match as any).paymentStatus === 'pagado';

                      return (
                        <AgendaBookingCard
                          key={`card_${court.id || cIdx}_${cIdx}_${match.id || mIdx}_${mIdx}`}
                          topPx={topPx}
                          heightPx={heightPx}
                          hostName={getMatchHostDisplayName(match)}
                          paidAmount={paidAmount}
                          isFullyPaid={isFullyPaid}
                          isNarrowColumn={isNarrowLayout || durationMin <= 30}
                          onClick={() => onMatchClick(match)}
                        />
                      );
                    })}
                  </div>
                );
              })}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
};
