import React, { useEffect, useMemo, useRef, useState } from 'react';
import { AlertCircle, ArrowLeft, Database, Loader2, RefreshCw } from 'lucide-react';
import type { Match } from '../types';
import {
  subscribeToCourts,
  subscribeToVenueProfile,
} from '../lib/firestoreSync';
import type { BookingQueryAdapter, BookingQueryError } from '../lib/bookings';
import {
  COURT_COLOR_PALETTE,
  computeDemandAnalytics,
  type ChartAxisMode,
  type DistributionMode,
  type HeatmapCellDetail,
  type HeatmapMode,
  type PeriodFilter,
} from './demand/demandAnalytics';
import { useDemandBookings } from './demand/useDemandBookings';
import { DemandKpiCards } from './demand/DemandKpiCards';
import { DemandLineChart } from './demand/DemandLineChart';
import { DemandHeatmapGrid } from './demand/DemandHeatmapGrid';
import { DemandDistributionCard } from './demand/DemandDistributionCard';

export interface DemandHeatmapModalProps {
  onClose: () => void;
  complexId?: string;
  complexName?: string;
  bookings?: Match[];
  courts?: any[];
  venueProfile?: any;
  initialPeriod?: PeriodFilter;
  adapter?: BookingQueryAdapter;
}

function describeDemandError(error: BookingQueryError | null): string {
  if (!error) return 'Error al consultar reservas.';
  if (error.code === 'missing-index' || error.firestoreCode === 'failed-precondition') {
    return 'Falta un índice compuesto en Firestore para consultar este período.';
  }
  if (error.code === 'permission-denied') {
    return 'No tenés permisos suficientes para consultar las reservas de este complejo.';
  }
  if (error.code === 'unavailable') {
    return 'Firestore no está disponible temporalmente. Verificá tu conexión e intentá nuevamente.';
  }
  return error.message || 'No se pudieron cargar las reservas del período.';
}

export const DemandHeatmapModal: React.FC<DemandHeatmapModalProps> = ({
  onClose,
  complexId = '',
  complexName = 'Complejo',
  bookings: propBookings,
  courts: propCourts,
  venueProfile,
  initialPeriod,
  adapter,
}) => {
  const hasBookingsProp = propBookings !== undefined;
  const hasCourtsProp = propCourts !== undefined;
  const hasVenueProp = venueProfile !== undefined;

  const [filter, setFilter] = useState<PeriodFilter>(
    () => initialPeriod ?? (hasBookingsProp ? 'all' : 'month')
  );
  const [selectedSports, setSelectedSports] = useState<string[]>([]);
  const [selectedCourtIds, setSelectedCourtIds] = useState<string[]>([]);
  const [heatmapMode, setHeatmapMode] = useState<HeatmapMode>('count');
  const [chartAxisMode, setChartAxisMode] = useState<ChartAxisMode>('hour');
  const [distributionMode, setDistributionMode] =
    useState<DistributionMode>('courts');
  const [selectedPoint, setSelectedPoint] = useState<number | null>(null);
  const [selectedCourtKey, setSelectedCourtKey] = useState<string | null>(null);
  const [selectedCell, setSelectedCell] = useState<HeatmapCellDetail | null>(
    null
  );
  const [activeStatusBadge, setActiveStatusBadge] = useState<
    'played' | 'cancelled' | null
  >(null);

  const [venue, setVenue] = useState<any>(venueProfile ?? null);
  const [subCourts, setSubCourts] = useState<any[]>([]);

  const swipeRef = useRef({ active: false, startX: 0, startY: 0, lastDx: 0 });
  const [swipeOffset, setSwipeOffset] = useState(0);
  const [isSwiping, setIsSwiping] = useState(false);

  useEffect(() => {
    if (venueProfile !== undefined) {
      setVenue(venueProfile);
    }
  }, [venueProfile]);

  useEffect(() => {
    const unsubVenue =
      hasVenueProp || !complexId
        ? undefined
        : subscribeToVenueProfile(complexId, (data) => {
            if (data) setVenue(data);
          });
    const unsubCourts =
      hasCourtsProp || !complexId
        ? undefined
        : subscribeToCourts(complexId, (data) => {
            setSubCourts(Array.isArray(data) ? data : []);
          });
    return () => {
      unsubVenue?.();
      unsubCourts?.();
    };
  }, [complexId, hasVenueProp, hasCourtsProp]);

  const effectiveVenue = venue || venueProfile;
  const courts = hasCourtsProp ? propCourts : subCourts;

  const {
    bookings,
    dataState,
    loading,
    error,
    coverage,
    fromCache,
    periodRange,
    isHistoricalMode,
    historical,
    loadHistoricalBatch,
    refreshCurrentPeriod,
  } = useDemandBookings({
    complexId,
    filter,
    venue: effectiveVenue,
    propBookings,
    adapter,
  });

  const clearSelections = () => {
    setSelectedPoint(null);
    setSelectedCell(null);
    setSelectedCourtKey(null);
    setActiveStatusBadge(null);
  };

  const handleSwipeTouchStart = (e: React.TouchEvent<HTMLDivElement>) => {
    const touch = e.touches[0];
    if (touch && touch.clientX <= 36) {
      swipeRef.current = {
        active: true,
        startX: touch.clientX,
        startY: touch.clientY,
        lastDx: 0,
      };
    } else {
      swipeRef.current = { active: false, startX: 0, startY: 0, lastDx: 0 };
    }
  };

  const handleSwipeTouchMove = (e: React.TouchEvent<HTMLDivElement>) => {
    if (!swipeRef.current.active || !e.touches[0]) return;
    const dx = e.touches[0].clientX - swipeRef.current.startX;
    const dy = e.touches[0].clientY - swipeRef.current.startY;
    if (dx > 0 && dx > Math.abs(dy) * 1.2) {
      swipeRef.current.lastDx = dx;
      setIsSwiping(true);
      setSwipeOffset(dx);
    } else if (dx <= 0) {
      swipeRef.current.lastDx = 0;
      setSwipeOffset(0);
    } else if (Math.abs(dy) > 12 && Math.abs(dy) >= dx) {
      swipeRef.current = { active: false, startX: 0, startY: 0, lastDx: 0 };
      setIsSwiping(false);
      setSwipeOffset(0);
    }
  };

  const handleSwipeTouchEnd = () => {
    if (!swipeRef.current.active) return;
    const finalDx = swipeRef.current.lastDx;
    swipeRef.current = { active: false, startX: 0, startY: 0, lastDx: 0 };
    setIsSwiping(false);
    if (finalDx >= 80) onClose();
    else setSwipeOffset(0);
  };

  const effectiveCourts = useMemo(() => {
    const fromSub = Array.isArray(courts) ? courts : [];
    const fromVenue = Array.isArray(effectiveVenue?.courts)
      ? effectiveVenue.courts
      : [];
    return fromSub.length > 0 ? fromSub : fromVenue;
  }, [courts, effectiveVenue]);

  const courtColorMap = useMemo(() => {
    const map = new Map<string, string>();
    effectiveCourts.forEach((c: any, idx: number) => {
      const key = String(c?.name || c?.id || `cancha_${idx}`)
        .trim()
        .toLowerCase();
      if (key && !map.has(key)) {
        map.set(key, COURT_COLOR_PALETTE[idx % COURT_COLOR_PALETTE.length]);
      }
    });
    return map;
  }, [effectiveCourts]);

  const availableSports = useMemo(() => {
    const set = new Set<string>();
    effectiveCourts.forEach((c: any) => {
      const sp = String(c?.sport || c?.deporte || c?.type || '').trim();
      if (sp) set.add(sp);
    });
    return Array.from(set);
  }, [effectiveCourts]);

  const visibleCourts = useMemo(() => {
    if (selectedSports.length === 0) return effectiveCourts;
    return effectiveCourts.filter((c: any) =>
      selectedSports.includes(
        String(c?.sport || c?.deporte || c?.type || '').trim()
      )
    );
  }, [effectiveCourts, selectedSports]);

  const analytics = useMemo(
    () =>
      computeDemandAnalytics({
        bookings,
        effectiveCourts,
        visibleCourts,
        venue: effectiveVenue,
        filter,
        selectedSports,
        selectedCourtIds,
        courtColorMap,
        complexName,
      }),
    [
      bookings,
      effectiveCourts,
      visibleCourts,
      effectiveVenue,
      filter,
      selectedSports,
      selectedCourtIds,
      courtColorMap,
      complexName,
    ]
  );

  const shouldShowAnalytics = hasBookingsProp
    ? true
    : isHistoricalMode
      ? historical.items.length > 0 || historical.status === 'complete'
      : dataState === 'complete' || dataState === 'partial' || dataState === 'empty';

  return (
    <div
      onClick={clearSelections}
      onTouchStart={handleSwipeTouchStart}
      onTouchMove={handleSwipeTouchMove}
      onTouchEnd={handleSwipeTouchEnd}
      onTouchCancel={handleSwipeTouchEnd}
      style={{
        transform: swipeOffset > 0 ? `translateX(${swipeOffset}px)` : undefined,
      }}
      className={`fixed inset-0 z-[60] bg-white dark:bg-slate-900 flex flex-col w-full h-full overflow-hidden ${
        isSwiping ? '' : 'transition-transform duration-200'
      }`}
    >
      <div className="p-4 sm:p-5 border-b border-slate-100 dark:border-slate-800 space-y-2.5 shrink-0">
        <div className="flex items-center gap-2.5">
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              onClose();
            }}
            aria-label="Volver"
            className="p-1.5 -ml-1 rounded-full text-slate-500 hover:text-slate-800 dark:text-slate-400 dark:hover:text-slate-100 hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors cursor-pointer shrink-0"
          >
            <ArrowLeft size={20} />
          </button>
          <img
            src="/Jogo-icon-green.png"
            alt="Jogo"
            className="w-14 h-14 rounded-xl object-contain shrink-0"
          />
        </div>

        <div className="flex items-center justify-between gap-3">
          <h3 className="font-bold text-base sm:text-lg text-slate-900 dark:text-white leading-tight truncate">
            Análisis de Demanda
          </h3>

          <select
            value={filter}
            onClick={(e) => e.stopPropagation()}
            onChange={(e) => {
              setFilter(e.target.value as PeriodFilter);
              clearSelections();
            }}
            aria-label="Filtrar por período"
            className="shrink-0 rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 text-slate-700 dark:text-slate-200 text-xs font-bold px-2.5 py-1.5 focus:outline-none focus:ring-2 focus:ring-[#129D44]/40 cursor-pointer"
          >
            <option value="today">Hoy</option>
            <option value="week">Esta semana</option>
            <option value="prev_week">Semana anterior</option>
            <option value="month">Este mes</option>
            <option value="prev_month">Mes anterior</option>
            <option value="all">Todo (histórico)</option>
          </select>
        </div>
      </div>

      <div className="flex-1 overflow-y-auto p-4 sm:p-5 space-y-5">
        {(availableSports.length > 0 || visibleCourts.length > 0) && (
          <div className="space-y-3">
            {availableSports.length > 0 && (
              <div>
                <p className="text-[11px] font-semibold uppercase tracking-wide text-gray-500 mb-1.5">
                  Deportes
                </p>
                <div className="flex items-center gap-1.5 flex-wrap">
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      setSelectedSports([]);
                      setSelectedCourtIds([]);
                      clearSelections();
                    }}
                    className={`px-2.5 py-1 rounded-lg text-[11px] font-bold transition-all cursor-pointer ${
                      selectedSports.length === 0
                        ? 'bg-slate-900 dark:bg-white text-white dark:text-slate-900'
                        : 'bg-slate-100 dark:bg-slate-800 text-slate-500 dark:text-slate-300'
                    }`}
                  >
                    Todos
                  </button>
                  {availableSports.map((sp, spIdx) => {
                    const active = selectedSports.includes(sp);
                    return (
                      <button
                        key={`sport-${sp}-${spIdx}`}
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          clearSelections();
                          setSelectedSports((prev) =>
                            prev.includes(sp)
                              ? prev.filter((s) => s !== sp)
                              : [...prev, sp]
                          );
                          setSelectedCourtIds([]);
                        }}
                        className={`px-2.5 py-1 rounded-lg text-[11px] font-bold transition-all cursor-pointer ${
                          active
                            ? 'bg-slate-900 dark:bg-white text-white dark:text-slate-900'
                            : 'bg-slate-100 dark:bg-slate-800 text-slate-500 dark:text-slate-300'
                        }`}
                      >
                        {sp}
                      </button>
                    );
                  })}
                </div>
              </div>
            )}

            {visibleCourts.length > 0 && (
              <div>
                <p className="text-[11px] font-semibold uppercase tracking-wide text-gray-500 mb-1.5">
                  Canchas
                </p>
                <div className="flex items-center gap-1.5 flex-wrap">
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      setSelectedCourtIds([]);
                      clearSelections();
                    }}
                    className={`px-2.5 py-1 rounded-lg text-[11px] font-bold transition-all cursor-pointer ${
                      selectedCourtIds.length === 0
                        ? 'bg-emerald-100 dark:bg-emerald-950/60 text-[#129D44]'
                        : 'bg-slate-100 dark:bg-slate-800 text-slate-500 dark:text-slate-300'
                    }`}
                  >
                    Todas
                  </button>
                  {visibleCourts.map((c: any, cIdx: number) => {
                    const cid = String(c.id ?? cIdx);
                    const active = selectedCourtIds.includes(cid);
                    return (
                      <button
                        key={`court-chip-${cid}-${cIdx}`}
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          clearSelections();
                          setSelectedCourtIds((prev) =>
                            prev.includes(cid)
                              ? prev.filter((id) => id !== cid)
                              : [...prev, cid]
                          );
                        }}
                        className={`px-2.5 py-1 rounded-lg text-[11px] font-bold transition-all cursor-pointer ${
                          active
                            ? 'bg-emerald-100 dark:bg-emerald-950/60 text-[#129D44]'
                            : 'bg-slate-100 dark:bg-slate-800 text-slate-500 dark:text-slate-300'
                        }`}
                      >
                        {c.name}
                      </button>
                    );
                  })}
                </div>
              </div>
            )}
          </div>
        )}

        {!hasBookingsProp && isHistoricalMode && historical.status === 'idle' && (
          <div
            onClick={(e) => e.stopPropagation()}
            className="rounded-2xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800/60 p-5 text-center space-y-3"
          >
            <div className="mx-auto w-10 h-10 rounded-full bg-emerald-100 dark:bg-emerald-950/60 text-[#129D44] flex items-center justify-center">
              <Database size={20} />
            </div>
            <div className="space-y-1">
              <h4 className="font-bold text-sm text-slate-900 dark:text-white">
                Histórico completo bajo demanda
              </h4>
              <p className="text-xs text-slate-600 dark:text-slate-300 max-w-md mx-auto">
                Para evitar descargas masivas automáticas, el histórico completo se consulta en lotes paginados ordenados por fecha (excluye documentos legacy sin campo date).
              </p>
            </div>
            <button
              type="button"
              onClick={() => void loadHistoricalBatch()}
              className="inline-flex items-center gap-2 px-4 py-2 rounded-xl bg-[#129D44] hover:bg-[#0f863a] text-white text-xs font-bold transition-colors cursor-pointer"
            >
              Cargar historial
            </button>
          </div>
        )}

        {!hasBookingsProp && loading && (!isHistoricalMode || historical.items.length === 0) && (
          <div className="rounded-2xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800/40 p-8 flex flex-col items-center justify-center gap-2 text-slate-500 dark:text-slate-300">
            <Loader2 size={22} className="animate-spin text-[#129D44]" />
            <p className="text-xs font-semibold">
              {isHistoricalMode
                ? 'Cargando primer lote histórico...'
                : 'Consultando reservas del período...'}
            </p>
          </div>
        )}

        {!hasBookingsProp && dataState === 'error' && (
          <div
            onClick={(e) => e.stopPropagation()}
            role="alert"
            className="rounded-2xl border border-rose-200 dark:border-rose-900/60 bg-rose-50 dark:bg-rose-950/30 p-4 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3"
          >
            <div className="flex items-start gap-2.5 text-rose-800 dark:text-rose-200">
              <AlertCircle size={18} className="shrink-0 mt-0.5" />
              <div className="text-xs space-y-0.5">
                <p className="font-bold">No se pudo completar la consulta</p>
                <p>{describeDemandError(error)}</p>
              </div>
            </div>
            <button
              type="button"
              onClick={refreshCurrentPeriod}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-rose-600 hover:bg-rose-700 text-white text-xs font-bold shrink-0 cursor-pointer"
            >
              <RefreshCw size={13} />
              Reintentar
            </button>
          </div>
        )}

        {!hasBookingsProp && isHistoricalMode && historical.items.length > 0 && (
          <div
            onClick={(e) => e.stopPropagation()}
            className={`rounded-2xl border p-3.5 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3 ${
              historical.status === 'partial'
                ? 'border-amber-200 dark:border-amber-900/60 bg-amber-50 dark:bg-amber-950/30 text-amber-900 dark:text-amber-200'
                : 'border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800/50 text-slate-700 dark:text-slate-200'
            }`}
          >
            <div className="text-xs space-y-0.5">
              {historical.status === 'loading' ? (
                <p className="font-semibold flex items-center gap-2">
                  <Loader2 size={14} className="animate-spin text-[#129D44]" />
                  Cargando siguiente lote... ({historical.items.length.toLocaleString()} reservas acumuladas)
                </p>
              ) : historical.status === 'partial' ? (
                <>
                  <p className="font-bold">
                    Resultado histórico parcial: {historical.items.length.toLocaleString()} reservas cargadas ({historical.pagesLoaded} páginas).
                  </p>
                  <p className="opacity-85">
                    Todavía hay más reservas anteriores sin descargar (excluye docs legacy sin campo date).
                  </p>
                </>
              ) : (
                <p className="font-semibold">
                  Historial completo cargado: {historical.items.length.toLocaleString()} reservas ({historical.pagesLoaded} páginas). Excluye documentos legacy sin campo date.
                </p>
              )}
            </div>
            {historical.status === 'partial' && historical.hasMore && (
              <button
                type="button"
                onClick={() => void loadHistoricalBatch()}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-amber-600 hover:bg-amber-700 text-white text-xs font-bold shrink-0 cursor-pointer"
              >
                Cargar más
              </button>
            )}
          </div>
        )}

        {!hasBookingsProp && !isHistoricalMode && dataState === 'partial' && (
          <div
            onClick={(e) => e.stopPropagation()}
            className="rounded-2xl border border-amber-200 dark:border-amber-900/60 bg-amber-50 dark:bg-amber-950/30 p-3.5 flex items-center justify-between gap-3 text-amber-900 dark:text-amber-200"
          >
            <p className="text-xs font-semibold">
              Cobertura parcial de caché para este período. Los indicadores pueden estar incompletos.
            </p>
            <button
              type="button"
              onClick={refreshCurrentPeriod}
              className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-amber-600 hover:bg-amber-700 text-white text-xs font-bold shrink-0 cursor-pointer"
            >
              Actualizar
            </button>
          </div>
        )}

        {!hasBookingsProp && !isHistoricalMode && dataState === 'empty' && (
          <div className="rounded-2xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800/40 px-4 py-3 text-xs text-slate-600 dark:text-slate-300 font-medium">
            No se encontraron reservas con fecha en este período.
          </div>
        )}

        {shouldShowAnalytics && (
          <>
            <DemandKpiCards
              kpis={analytics.kpis}
              activeStatusBadge={activeStatusBadge}
              onSelectStatusBadge={setActiveStatusBadge}
            />

            <DemandLineChart
              chartAxisMode={chartAxisMode}
              onChangeAxisMode={setChartAxisMode}
              hourRows={analytics.hourRows}
              hourTotals={analytics.hourTotals}
              hourRevenues={analytics.hourRevenues}
              dayTotals={analytics.dayTotals}
              dayRevenues={analytics.dayRevenues}
              selectedPoint={selectedPoint}
              onSelectPoint={setSelectedPoint}
            />

            <DemandHeatmapGrid
              heatmapMode={heatmapMode}
              onChangeMode={setHeatmapMode}
              hourRows={analytics.hourRows}
              matrix={analytics.matrix}
              maxCellCount={analytics.maxCellCount}
              weekdayOccurrences={analytics.weekdayOccurrences}
              activeCourtsDenominator={analytics.activeCourtsDenominator}
              selectedCell={selectedCell}
              onSelectCell={setSelectedCell}
            />

            <DemandDistributionCard
              mode={distributionMode}
              onChangeMode={setDistributionMode}
              courtBreakdown={analytics.courtBreakdown}
              originBreakdown={analytics.originBreakdown}
              totalValid={analytics.kpis.validCount}
              selectedKey={selectedCourtKey}
              onSelectKey={setSelectedCourtKey}
            />

            {!hasBookingsProp && !isHistoricalMode && periodRange && (
              <p className="text-[11px] text-slate-400 dark:text-slate-500 text-center pb-2">
                Ventana consultada: {periodRange.startDate} al {periodRange.endDate} ({periodRange.timeZone})
                {fromCache ? ' · Reutilizado desde caché' : ' · Consulta acotada'}
                {coverage?.excludesLegacyWithoutDate ? ' · Excluye reservas legacy sin campo date' : ''}
              </p>
            )}
          </>
        )}
      </div>
    </div>
  );
};

export default DemandHeatmapModal;
