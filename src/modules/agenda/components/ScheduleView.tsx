import React, { useState, useEffect, useRef, useCallback, useMemo } from 'react';
import {
  AlertCircle,
  CalendarPlus,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Moon,
  Plus
} from 'lucide-react';
import { cn } from '../../../lib/utils';
import { findMatchingLocalUser, isGenericPlaceholderName } from '../../../lib/crmActivityIndex';
import {
  getCachedVenueProfile,
  subscribeToBookings,
  subscribeToCourts,
  subscribeToVenueProfile
} from '../../../lib/firestoreSync';
import { normalizeComplexSchedule } from '../../../shared/temporal';
import { AgendaGrid } from './AgendaGrid';
import type { Court, Match } from '../../../types';
import { MatchListCard } from './MatchListCard';
import {
  formatMonthYearHeading,
  getTodayLocalYMD,
  getWeekDaysArray,
  shiftDateYMD
} from '../formatters/agendaDisplayFormatters';
import {
  classifyAndSortAgendaMatches,
  getActiveMatchesForOperationalDate,
  resolveAgendaGridTimeline
} from '../domain/agendaTemporalHelpers';
import type {
  AgendaSectionCollapseState,
  ScheduleViewMode,
  ScheduleViewProps
} from '../types/agenda.types';

export const ScheduleView: React.FC<ScheduleViewProps> = ({
  onMatchClick,
  onNewBooking,
  complexId = '',
  onNavigate,
  users,
  onDayBookingsCountChange,
  initialCourts,
  initialBookings
}) => {
  // 1. Selector Dual de Vista: Calendario vs. Lista
  const [viewMode, setViewMode] = useState<ScheduleViewMode>('calendar');

  const getMatchHostDisplayName = useCallback((m: Match) => {
    if (users && users.length > 0) {
      const matched = findMatchingLocalUser(users, {
        id: m.userId || m.host_id,
        canonicalId: m.canonicalId || m.canonicalUserId,
        canonicalUserId: m.canonicalUserId || m.canonicalId,
        historicalId: m.historicalId,
        historicalIds: m.historicalIds,
        phone: m.host_phone || m.userPhone || m.clientPhone,
        email: m.userEmail || m.clientEmail
      });
      if (matched && matched.name && !isGenericPlaceholderName(matched.name)) {
        return matched.name;
      }
    }
    return m.host_name || m.userName || m.clientName || 'Cliente';
  }, [users]);

  const [venueProfile, setVenueProfile] = useState<any>(() =>
    complexId ? getCachedVenueProfile(complexId) : null
  );
  const complexSchedule = useMemo(
    () => normalizeComplexSchedule(venueProfile),
    [venueProfile]
  );

  // 2. Navegación Temporal Semanal en la zona horaria del complejo
  const hasUserSelectedDateRef = useRef<boolean>(false);
  const [selectedDateStr, setSelectedDateStr] = useState<string>(() =>
    getTodayLocalYMD(normalizeComplexSchedule(complexId ? getCachedVenueProfile(complexId) : null).timeZone)
  );

  // Firestore snapshots in memory - Inicializados con props para eliminar parpadeo
  const [matches, setMatches] = useState<Match[]>(() => Array.isArray(initialBookings) ? initialBookings : []);
  const [courts, setCourts] = useState<Court[]>(() => Array.isArray(initialCourts) ? initialCourts : []);
  const [isCourtsLoaded, setIsCourtsLoaded] = useState<boolean>(() => Array.isArray(initialCourts) && initialCourts.length > 0);

  // Sincronizar en memoria si llegan initialCourts/initialBookings
  useEffect(() => {
    if (Array.isArray(initialCourts) && initialCourts.length > 0 && courts.length === 0) {
      setCourts(initialCourts);
      setIsCourtsLoaded(true);
    }
    if (Array.isArray(initialBookings) && initialBookings.length > 0 && matches.length === 0) {
      setMatches(initialBookings);
    }
  }, [initialCourts, initialBookings]);

  // 1.3. Multiselección de Canchas en Grilla persistida en localStorage
  const [selectedCourtIds, setSelectedCourtIds] = useState<(string | number)[]>(() => {
    if (typeof window !== 'undefined') {
      try {
        const saved = localStorage.getItem('jogo_agenda_selected_courts');
        if (saved) {
          const parsed = JSON.parse(saved);
          if (Array.isArray(parsed) && parsed.length > 0) return parsed;
        }
      } catch (e) {}
    }
    if (Array.isArray(initialCourts) && initialCourts.length > 0) {
      return [initialCourts[0].id];
    }
    return [];
  });

  const [nowMs, setNowMs] = useState<number>(() => Date.now());

  // 3.4. Zoom persistido en localStorage (default: 64px, rango 32px a 120px)
  const [slotHeight, setSlotHeight] = useState<number>(() => {
    if (typeof window !== 'undefined') {
      try {
        const saved = localStorage.getItem('jogo_agenda_zoom');
        if (saved) {
          const val = parseInt(saved, 10);
          if (!isNaN(val) && val >= 32 && val <= 120) return val;
        }
      } catch (e) {}
    }
    return 64;
  });

  // Collapsible state for the 4 list sections (cancelados colapsado por defecto)
  const [collapsedSections, setCollapsedSections] = useState<AgendaSectionCollapseState>({
    cancelados: true
  });

  const toggleSection = (sectionKey: string) => {
    setCollapsedSections(prev => ({ ...prev, [sectionKey]: !prev[sectionKey] }));
  };

  // Pinch-to-zoom gesture refs and handlers
  const viewportRef = useRef<HTMLDivElement>(null);
  const initialPinchDist = useRef<number | null>(null);
  const initialSlotHeight = useRef<number | null>(null);

  const handleTouchStart = (e: React.TouchEvent) => {
    if (e.touches.length === 2) {
      const dist = Math.hypot(
        e.touches[0].clientX - e.touches[1].clientX,
        e.touches[0].clientY - e.touches[1].clientY
      );
      initialPinchDist.current = dist;
      initialSlotHeight.current = slotHeight;
    }
  };

  const handleTouchMove = (e: React.TouchEvent) => {
    if (e.touches.length === 2 && initialPinchDist.current !== null && initialSlotHeight.current !== null) {
      if (e.cancelable) e.preventDefault();
      const dist = Math.hypot(
        e.touches[0].clientX - e.touches[1].clientX,
        e.touches[0].clientY - e.touches[1].clientY
      );
      const scale = dist / initialPinchDist.current;
      const newHeight = Math.round(Math.max(32, Math.min(120, initialSlotHeight.current * scale)));
      setSlotHeight(newHeight);
    }
  };

  const handleTouchEnd = () => {
    if (initialPinchDist.current !== null) {
      initialPinchDist.current = null;
      initialSlotHeight.current = null;
      try {
        localStorage.setItem('jogo_agenda_zoom', String(slotHeight));
      } catch (e) {}
    }
  };

  const updateZoomStep = (delta: number) => {
    setSlotHeight(prev => {
      const next = Math.max(32, Math.min(120, prev + delta));
      try {
        localStorage.setItem('jogo_agenda_zoom', String(next));
      } catch (e) {}
      return next;
    });
  };

  // Firestore reactive subscriptions (Multi-tenant scoped to complexId)
  useEffect(() => {
    hasUserSelectedDateRef.current = false;
    if (!complexId) {
      setVenueProfile(null);
      return;
    }

    const cachedVenue = getCachedVenueProfile(complexId);
    if (cachedVenue) {
      setVenueProfile(cachedVenue);
      setSelectedDateStr(getTodayLocalYMD(normalizeComplexSchedule(cachedVenue).timeZone));
    }

    const unsubBookings = subscribeToBookings(complexId, (bookingsList) => {
      setMatches(Array.isArray(bookingsList) ? bookingsList : []);
    });

    const unsubCourts = subscribeToCourts(complexId, (courtsList) => {
      const validCourts = Array.isArray(courtsList) ? courtsList : [];
      setCourts(validCourts);
      setIsCourtsLoaded(true);
      if (validCourts.length > 0) {
        setSelectedCourtIds(prev => {
          const valid = prev.filter(id => validCourts.some(c => String(c.id) === String(id)));
          if (valid.length > 0) return valid;
          return [validCourts[0].id];
        });
      } else {
        setSelectedCourtIds([]);
      }
    });

    const unsubVenue = subscribeToVenueProfile(complexId, (venueData) => {
      setVenueProfile(venueData || null);
      if (venueData && !hasUserSelectedDateRef.current) {
        const resolvedTz = normalizeComplexSchedule(venueData).timeZone;
        setSelectedDateStr(getTodayLocalYMD(resolvedTz));
      }
    });

    return () => {
      unsubBookings();
      unsubCourts();
      unsubVenue();
    };
  }, [complexId]);

  // Persistir selección de canchas al cambiar
  useEffect(() => {
    if (selectedCourtIds.length > 0) {
      try {
        localStorage.setItem('jogo_agenda_selected_courts', JSON.stringify(selectedCourtIds));
      } catch (e) {}
    }
  }, [selectedCourtIds]);

  const toggleCourtSelection = (courtId: string | number) => {
    setSelectedCourtIds(prev => {
      const isSelected = prev.some(id => String(id) === String(courtId));
      if (isSelected) {
        if (prev.length <= 1) return prev;
        return prev.filter(id => String(id) !== String(courtId));
      } else {
        return [...prev, courtId];
      }
    });
  };

  useEffect(() => {
    const timer = setInterval(() => setNowMs(Date.now()), 60000);
    return () => clearInterval(timer);
  }, []);

  // Canchas activas filtradas para la proyección en paralelo
  const displayedCourts = useMemo(() => {
    const selected = courts.filter(c => selectedCourtIds.some(id => String(id) === String(c.id)));
    if (selected.length > 0) return selected;
    return courts.length > 0 ? [courts[0]] : [];
  }, [courts, selectedCourtIds]);

  const weekDays = useMemo(
    () => getWeekDaysArray(selectedDateStr, complexSchedule.timeZone, nowMs),
    [selectedDateStr, complexSchedule.timeZone, nowMs]
  );

  // Partidos activos del día operativo seleccionado bajo criterio temporal compartido
  const dayActiveMatches = useMemo(
    () => getActiveMatchesForOperationalDate(matches, selectedDateStr, complexSchedule),
    [matches, selectedDateStr, complexSchedule]
  );

  const dayBookingsCount = dayActiveMatches.length;

  useEffect(() => {
    onDayBookingsCountChange?.(dayBookingsCount);
  }, [dayBookingsCount, onDayBookingsCountChange]);

  // Línea temporal exacta de la grilla (sin Regla Opción B y preservando reservas históricas)
  const gridTimeline = useMemo(
    () =>
      resolveAgendaGridTimeline({
        schedule: complexSchedule,
        selectedDateStr,
        dayActiveMatches,
        nowMs,
        slotHeight,
      }),
    [complexSchedule, selectedDateStr, dayActiveMatches, nowMs, slotHeight]
  );

  // Clasificación cronológica unificada de partidos para la Vista Lista
  const { enJuego, proximos, jugados, cancelados } = useMemo(
    () => classifyAndSortAgendaMatches(matches, complexSchedule, nowMs),
    [matches, complexSchedule, nowMs]
  );

  return (
    <div className="w-full max-w-4xl lg:max-w-7xl mx-auto flex-1 flex flex-col space-y-3.5 relative pb-0">
      {/* 1.2. Selector de Vista: Montado directamente sobre el fondo general, alineado a la izquierda */}
      <div className="flex items-center justify-between px-1 relative lg:hidden">
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => setViewMode('calendar')}
            className={cn(
              "transition-all cursor-pointer",
              viewMode === 'calendar'
                ? "bg-gray-200/90 dark:bg-slate-800 text-gray-700 dark:text-white font-bold rounded-full px-5 py-1.5 text-xs sm:text-sm shadow-2xs"
                : "bg-transparent text-gray-400 hover:text-gray-600 dark:text-slate-400 font-semibold px-4 py-1.5 text-xs sm:text-sm"
            )}
          >
            Calendario
          </button>
          <button
            type="button"
            onClick={() => setViewMode('list')}
            className={cn(
              "transition-all cursor-pointer",
              viewMode === 'list'
                ? "bg-gray-200/90 dark:bg-slate-800 text-gray-700 dark:text-white font-bold rounded-full px-5 py-1.5 text-xs sm:text-sm shadow-2xs"
                : "bg-transparent text-gray-400 hover:text-gray-600 dark:text-slate-400 font-semibold px-4 py-1.5 text-xs sm:text-sm"
            )}
          >
            Lista
          </button>
        </div>

        {/* Zoom Controls (para escritorio / accesibilidad en vista Calendario) */}
        {viewMode === 'calendar' && (
          <div className="hidden sm:flex items-center gap-1 bg-white dark:bg-slate-800 rounded-xl px-2 py-1 border border-gray-200/60 dark:border-slate-700 shadow-xs">
            <button
              type="button"
              onClick={() => updateZoomStep(-8)}
              className="w-7 h-7 flex items-center justify-center rounded-lg hover:bg-gray-100 dark:hover:bg-slate-700 text-gray-600 dark:text-slate-300 text-sm font-bold cursor-pointer transition-colors"
              title="Reducir altura (Zoom Out)"
            >
              -
            </button>
            <span className="text-[11px] font-mono text-gray-400 dark:text-slate-500 px-1 font-semibold">
              {slotHeight}px
            </span>
            <button
              type="button"
              onClick={() => updateZoomStep(8)}
              className="w-7 h-7 flex items-center justify-center rounded-lg hover:bg-gray-100 dark:hover:bg-slate-700 text-gray-600 dark:text-slate-300 text-sm font-bold cursor-pointer transition-colors"
              title="Aumentar altura (Zoom In)"
            >
              +
            </button>
          </div>
        )}
      </div>

      {/* Manejo de Canchas Vacías */}
      {isCourtsLoaded && courts.length === 0 ? (
        <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-3xl p-8 md:p-12 text-center my-4 shadow-sm">
          <div className="w-16 h-16 rounded-3xl bg-amber-50 dark:bg-amber-950/40 text-amber-600 dark:text-amber-400 flex items-center justify-center mx-auto mb-4 border border-amber-200/60 dark:border-amber-800/40">
            <AlertCircle size={32} />
          </div>
          <h3 className="text-lg font-bold text-gray-900 dark:text-white mb-2">No hay canchas configuradas</h3>
          <p className="text-sm text-gray-500 dark:text-slate-400 max-w-md mx-auto mb-6">
            Este complejo deportivo aún no tiene canchas registradas en su sede. Para habilitar la grilla horaria y poder recibir reservas, agrega tu primera cancha desde la sección de Perfil.
          </p>
          {onNavigate && (
            <button
              type="button"
              onClick={() => onNavigate('profile')}
              className="inline-flex items-center gap-2 bg-emerald-600 hover:bg-emerald-700 text-white px-5 py-2.5 rounded-xl font-bold text-sm shadow-md transition-all active:scale-95 cursor-pointer"
            >
              <Plus size={16} /> Configurar Canchas en Perfil
            </button>
          )}
        </div>
      ) : (
      <div className="lg:grid lg:grid-cols-12 lg:gap-5 lg:items-start flex-1">

        {/* =================================================================== */}
        {/* COLUMNA IZQUIERDA: CALENDARIO (Mobile: si viewMode==='calendar' | PC: siempre visible col-span-7) */}
        {/* =================================================================== */}
        <div className={cn("space-y-3.5 lg:col-span-7", viewMode === 'calendar' ? "flex flex-col flex-1" : "hidden lg:flex lg:flex-col")}>
          {/* Tarjeta de Calendario Semanal */}
          <div className="shrink-0 bg-white dark:bg-slate-900 p-4 lg:p-5 rounded-3xl border border-gray-100 dark:border-slate-800 shadow-sm space-y-3">
            <div className="flex items-center justify-between px-1">
              <button
                type="button"
                onClick={() => {
                  hasUserSelectedDateRef.current = true;
                  setSelectedDateStr(prev => shiftDateYMD(prev, -7, complexSchedule.timeZone));
                }}
                className="p-2 text-gray-400 hover:text-gray-600 dark:text-slate-500 dark:hover:text-slate-300 rounded-full transition-colors cursor-pointer"
                title="Semana anterior"
                aria-label="Semana anterior"
              >
                <ChevronLeft size={20} />
              </button>

              <div className="text-center">
                <h3 className="font-bold text-base sm:text-lg lg:text-xl text-gray-700 dark:text-white capitalize">
                  {formatMonthYearHeading(selectedDateStr)}
                </h3>
                <p className="text-xs lg:text-sm text-gray-500 dark:text-slate-400 mt-0.5">
                  {dayBookingsCount === 0
                    ? 'Sin reservas confirmadas'
                    : `${dayBookingsCount} ${dayBookingsCount === 1 ? 'reserva confirmada' : 'reservas confirmadas'}`}
                </p>
              </div>

              <button
                type="button"
                onClick={() => {
                  hasUserSelectedDateRef.current = true;
                  setSelectedDateStr(prev => shiftDateYMD(prev, 7, complexSchedule.timeZone));
                }}
                className="p-2 text-gray-400 hover:text-gray-600 dark:text-slate-500 dark:hover:text-slate-300 rounded-full transition-colors cursor-pointer"
                title="Semana siguiente"
                aria-label="Semana siguiente"
              >
                <ChevronRight size={20} />
              </button>
            </div>

            {/* 7 Columnas: Lun a Dom */}
            <div className="grid grid-cols-7 gap-1 sm:gap-2">
              {weekDays.map((day, dIdx) => {
                const isSelected = day.dateStr === selectedDateStr;
                return (
                  <button
                    type="button"
                    key={`weekday-${day.dateStr}-${dIdx}`}
                    onClick={() => {
                      hasUserSelectedDateRef.current = true;
                      setSelectedDateStr(day.dateStr);
                    }}
                    className={cn(
                      "flex flex-col items-center justify-center rounded-2xl transition-all cursor-pointer relative py-2 lg:py-3",
                      isSelected
                        ? "bg-[#129D44] text-white shadow-sm"
                        : "hover:bg-gray-50 dark:hover:bg-slate-800/80"
                    )}
                  >
                    <span className={cn(
                      "text-xs lg:text-sm font-medium mb-0.5",
                      isSelected ? "text-white" : "text-gray-400 dark:text-slate-400"
                    )}>
                      {day.dayLabel}
                    </span>
                    <span className={cn(
                      "text-xl sm:text-2xl lg:text-3xl font-semibold leading-tight",
                      isSelected ? "text-white font-bold" : "text-gray-300 dark:text-slate-500"
                    )}>
                      {day.dayNumber}
                    </span>
                    {day.isToday ? (
                      <span className={cn(
                        "w-1.5 h-1.5 lg:w-2 lg:h-2 rounded-full mt-1 animate-pulse",
                        isSelected ? "bg-white" : "bg-[#129D44]"
                      )} />
                    ) : (
                      <span className="w-1.5 h-1.5 lg:w-2 lg:h-2 mt-1" />
                    )}
                  </button>
                );
              })}
            </div>
          </div>

          {/* Barra de Canchas con tipografía expandida en desktop */}
          <div className="shrink-0 bg-white dark:bg-slate-900 rounded-full border border-gray-100 dark:border-slate-800 shadow-sm p-1.5 flex items-center gap-1.5 overflow-x-auto no-scrollbar">
            {courts.map((court, cIdx) => {
              const isSelected = selectedCourtIds.some(id => String(id) === String(court.id));
              return (
                <button
                  type="button"
                  key={`sched-court-tab-${court.id || cIdx}-${cIdx}`}
                  onClick={() => toggleCourtSelection(court.id)}
                  className={cn(
                    "flex-1 py-2 px-4 lg:py-2.5 lg:px-5 rounded-full text-xs sm:text-sm lg:text-base whitespace-nowrap flex items-center justify-center cursor-pointer transition-colors",
                    isSelected
                      ? "bg-[#129D44] text-white font-bold shadow-xs"
                      : "bg-transparent text-gray-400 hover:text-gray-600 dark:text-slate-400 font-semibold"
                  )}
                  title={isSelected ? "Toca para ocultar columna" : "Toca para comparar columna"}
                >
                  <span className="truncate">{court.name}</span>
                </button>
              );
            })}
          </div>

          {/* Grilla Horaria */}
          <div
            id="reservations-grid-viewport"
            ref={viewportRef}
            onTouchStart={handleTouchStart}
            onTouchMove={handleTouchMove}
            onTouchEnd={handleTouchEnd}
            style={{ touchAction: 'pan-x pan-y' }}
            className="flex-1 bg-white dark:bg-slate-900 rounded-3xl border border-gray-100 dark:border-slate-800 shadow-sm p-3 sm:p-4 lg:p-5 pb-36 overflow-hidden select-none relative flex flex-col"
          >
            {/* Bordes con degradado sutil difuminado */}
            <div className="pointer-events-none absolute top-0 left-0 right-0 h-4 bg-gradient-to-b from-white dark:from-slate-900 to-transparent z-10 opacity-70" />
            <div className="pointer-events-none absolute bottom-0 left-0 right-0 h-6 bg-gradient-to-t from-white dark:from-slate-900 to-transparent z-10 opacity-80" />

            {(!gridTimeline.isOpenDay && !gridTimeline.isHistoricalClosedDay) || gridTimeline.hourRows.length === 0 ? (
              <div className="flex flex-col items-center justify-center py-20 text-gray-400">
                <Moon size={48} className="mb-4 opacity-50 text-gray-300 dark:text-slate-600" />
                <p className="font-bold text-lg text-gray-700 dark:text-slate-300">Cerrado este día</p>
                <p className="text-xs text-gray-500 dark:text-slate-400 mt-1">Configura los horarios en la sección de Perfil.</p>
              </div>
            ) : (
              <>
                {gridTimeline.isHistoricalClosedDay && (
                  <div className="mb-3 px-3 py-2 rounded-xl bg-amber-50 dark:bg-amber-950/40 border border-amber-200/70 dark:border-amber-900/50 text-amber-800 dark:text-amber-300 text-xs font-semibold">
                    Día cerrado según la configuración actual · Se muestran las reservas históricas existentes.
                  </div>
                )}
                <AgendaGrid
                  hourRows={gridTimeline.hourRows}
                  rangeStartMs={gridTimeline.rangeStartMs}
                  rangeEndMs={gridTimeline.rangeEndMs}
                  closingLabel={gridTimeline.closingLabel}
                  slotHeight={slotHeight}
                  displayedCourts={displayedCourts}
                  courts={courts}
                  dayActiveMatches={dayActiveMatches}
                  complexSchedule={complexSchedule}
                  operationalWindow={gridTimeline.opWindow}
                  currentTimePos={gridTimeline.currentTimePos}
                  currentTimeLabel={gridTimeline.currentTimeLabel}
                  getMatchHostDisplayName={getMatchHostDisplayName}
                  onMatchClick={onMatchClick}
                  onNewBooking={onNewBooking}
                />
              </>
            )}
          </div>
        </div>

        {/* =================================================================== */}
        {/* COLUMNA DERECHA: LISTA DE PARTIDOS (Mobile: si viewMode==='list' | PC: siempre visible col-span-5) */}
        {/* =================================================================== */}
        <div className={cn("space-y-4 pb-28 lg:pb-0 lg:col-span-5", viewMode === 'list' ? "block" : "hidden lg:block")}>
          {/* Sección 1: En juego */}
          <div className="bg-white dark:bg-slate-900 rounded-2xl border border-gray-100 dark:border-slate-800 shadow-sm overflow-hidden">
            <button
              type="button"
              onClick={() => toggleSection('en_juego')}
              className="w-full p-4 flex items-center justify-between hover:bg-gray-50/60 dark:hover:bg-slate-800/50 transition-colors text-left cursor-pointer"
            >
              <h3 className="font-bold text-sm sm:text-base text-gray-900 dark:text-white">
                En juego ({enJuego.length})
              </h3>
              <ChevronDown
                size={18}
                className={cn("text-gray-400 transition-transform duration-200", collapsedSections.en_juego ? "-rotate-90" : "rotate-0")}
              />
            </button>

            {!collapsedSections.en_juego && (
              <div className="border-t border-gray-100 dark:border-slate-800 divide-y divide-gray-100 dark:divide-slate-800">
                {enJuego.length === 0 ? (
                  <p className="text-xs text-gray-400 dark:text-slate-500 py-3 text-center italic">
                    No hay partidos en juego en este momento.
                  </p>
                ) : (
                  enJuego.map((item, idx) => (
                    <MatchListCard
                      key={`list-ej-${item.match.id || idx}-${idx}`}
                      match={item.match}
                      resolvedTemporal={item.temporal}
                      category="en_juego"
                      courtsCount={courts.length}
                      displayClientName={getMatchHostDisplayName(item.match)}
                      onClick={() => onMatchClick(item.match)}
                    />
                  ))
                )}
              </div>
            )}
          </div>

          {/* Sección 2: Próximos */}
          <div className="bg-white dark:bg-slate-900 rounded-2xl border border-gray-100 dark:border-slate-800 shadow-sm overflow-hidden">
            <button
              type="button"
              onClick={() => toggleSection('proximos')}
              className="w-full p-4 flex items-center justify-between hover:bg-gray-50/60 dark:hover:bg-slate-800/50 transition-colors text-left cursor-pointer"
            >
              <h3 className="font-bold text-sm sm:text-base text-gray-900 dark:text-white">
                Próximos ({proximos.length})
              </h3>
              <ChevronDown
                size={18}
                className={cn("text-gray-400 transition-transform duration-200", collapsedSections.proximos ? "-rotate-90" : "rotate-0")}
              />
            </button>

            {!collapsedSections.proximos && (
              <div className="border-t border-gray-100 dark:border-slate-800 divide-y divide-gray-100 dark:divide-slate-800">
                {proximos.length === 0 ? (
                  <p className="text-xs text-gray-400 dark:text-slate-500 py-3 text-center italic">
                    No hay próximos partidos programados.
                  </p>
                ) : (
                  proximos.map((item, idx) => (
                    <MatchListCard
                      key={`list-prox-${item.match.id || idx}-${idx}`}
                      match={item.match}
                      resolvedTemporal={item.temporal}
                      category="proximos"
                      courtsCount={courts.length}
                      displayClientName={getMatchHostDisplayName(item.match)}
                      onClick={() => onMatchClick(item.match)}
                    />
                  ))
                )}
              </div>
            )}
          </div>

          {/* Sección 3: Jugados */}
          <div className="bg-white dark:bg-slate-900 rounded-2xl border border-gray-100 dark:border-slate-800 shadow-sm overflow-hidden">
            <button
              type="button"
              onClick={() => toggleSection('jugados')}
              className="w-full p-4 flex items-center justify-between hover:bg-gray-50/60 dark:hover:bg-slate-800/50 transition-colors text-left cursor-pointer"
            >
              <h3 className="font-bold text-sm sm:text-base text-gray-900 dark:text-white">
                Jugados ({jugados.length})
              </h3>
              <ChevronDown
                size={18}
                className={cn("text-gray-400 transition-transform duration-200", collapsedSections.jugados ? "-rotate-90" : "rotate-0")}
              />
            </button>

            {!collapsedSections.jugados && (
              <div className="border-t border-gray-100 dark:border-slate-800 divide-y divide-gray-100 dark:divide-slate-800">
                {jugados.length === 0 ? (
                  <p className="text-xs text-gray-400 dark:text-slate-500 py-3 text-center italic">
                    No hay partidos disputados registrados.
                  </p>
                ) : (
                  jugados.map((item, idx) => (
                    <MatchListCard
                      key={`list-jug-${item.match.id || idx}-${idx}`}
                      match={item.match}
                      resolvedTemporal={item.temporal}
                      category="jugados"
                      courtsCount={courts.length}
                      displayClientName={getMatchHostDisplayName(item.match)}
                      onClick={() => onMatchClick(item.match)}
                    />
                  ))
                )}
              </div>
            )}
          </div>

          {/* Sección 4: Cancelados */}
          <div className="bg-white dark:bg-slate-900 rounded-2xl border border-gray-100 dark:border-slate-800 shadow-sm overflow-hidden">
            <button
              type="button"
              onClick={() => toggleSection('cancelados')}
              className="w-full p-4 flex items-center justify-between hover:bg-gray-50/60 dark:hover:bg-slate-800/50 transition-colors text-left cursor-pointer"
            >
              <h3 className="font-bold text-sm sm:text-base text-gray-700 dark:text-slate-300">
                Cancelados ({cancelados.length})
              </h3>
              <ChevronDown
                size={18}
                className={cn("text-gray-400 transition-transform duration-200", collapsedSections.cancelados ? "-rotate-90" : "rotate-0")}
              />
            </button>

            {!collapsedSections.cancelados && (
              <div className="border-t border-gray-100 dark:border-slate-800 divide-y divide-gray-100 dark:divide-slate-800">
                {cancelados.length === 0 ? (
                  <p className="text-xs text-gray-400 dark:text-slate-500 py-3 text-center italic">
                    No hay reservas canceladas.
                  </p>
                ) : (
                  cancelados.map((item, idx) => (
                    <MatchListCard
                      key={`list-canc-${item.match.id || idx}-${idx}`}
                      match={item.match}
                      resolvedTemporal={item.temporal}
                      category="cancelados"
                      courtsCount={courts.length}
                      displayClientName={getMatchHostDisplayName(item.match)}
                      onClick={() => onMatchClick(item.match)}
                    />
                  ))
                )}
              </div>
            )}
          </div>
        </div>
      </div>
      )}

      {/* Botón Flotante de Acción (FAB +) */}
      <button
        type="button"
        onClick={() => {
          const firstCourt = displayedCourts[0] || courts[0];
          onNewBooking({
            date: selectedDateStr,
            courtId: firstCourt?.id,
            court_id: firstCourt?.id,
            courtName: firstCourt?.name,
            isPrefilledFromSlot: false
          });
        }}
        aria-label="Crear Nueva Reserva"
        title="Crear Nueva Reserva"
        className="fixed bottom-20 right-4 sm:right-6 lg:bottom-8 lg:right-8 z-30 w-13 h-13 sm:w-14 sm:h-14 bg-[#129D44] hover:bg-[#099309] active:scale-95 text-white rounded-2xl shadow-lg shadow-emerald-950/20 flex items-center justify-center transition-all cursor-pointer"
      >
        <CalendarPlus size={26} strokeWidth={2.4} />
      </button>
    </div>
  );
};
