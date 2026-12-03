import React, { useState, useEffect, useRef, useCallback, useMemo } from 'react';
import { AlertCircle, Moon, Plus } from 'lucide-react';
import { cn } from '../../../lib/utils';
import { findMatchingLocalUser, isGenericPlaceholderName } from '../../../lib/crmActivityIndex';
import {
  getCachedBookingsForComplex,
  getCachedVenueProfile,
  subscribeToBookings,
  subscribeToCourts,
  subscribeToVenueProfile
} from '../../../lib/firestoreSync';
import { normalizeComplexSchedule } from '../../../shared/temporal';
import type { Court, Match } from '../../../types';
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
import { AgendaCourtSelectorCard } from './AgendaCourtSelectorCard';
import { AgendaFloatingCreateButton } from './AgendaFloatingCreateButton';
import { AgendaGrid } from './AgendaGrid';
import { AgendaListSection } from './AgendaListSection';
import { AgendaViewSelector } from './AgendaViewSelector';
import { AgendaWeekSelectorCard } from './AgendaWeekSelectorCard';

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

  // Firestore snapshots en memoria inicializados con props o caché compartida
  const [matches, setMatches] = useState<Match[]>(() => {
    if (Array.isArray(initialBookings)) return initialBookings;
    return complexId ? getCachedBookingsForComplex(complexId) ?? [] : [];
  });
  const [courts, setCourts] = useState<Court[]>(() =>
    Array.isArray(initialCourts) ? initialCourts : []
  );
  const [isCourtsLoaded, setIsCourtsLoaded] = useState<boolean>(
    () => Array.isArray(initialCourts) && initialCourts.length > 0
  );

  // Sincronizar en memoria si llegan initialCourts/initialBookings desde App
  useEffect(() => {
    if (Array.isArray(initialCourts) && initialCourts.length > 0) {
      setCourts(initialCourts);
      setIsCourtsLoaded(true);
    }
    if (Array.isArray(initialBookings) && initialBookings.length > 0) {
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
      } catch {}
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
      } catch {}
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
      } catch {}
    }
  };

  const updateZoomStep = (delta: number) => {
    setSlotHeight(prev => {
      const next = Math.max(32, Math.min(120, prev + delta));
      try {
        localStorage.setItem('jogo_agenda_zoom', String(next));
      } catch {}
      return next;
    });
  };

  // Firestore reactive subscriptions (Multi-tenant scoped to complexId, compartidas sin duplicar lecturas)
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
      } catch {}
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

  const monthYearHeading = useMemo(
    () => formatMonthYearHeading(selectedDateStr),
    [selectedDateStr]
  );

  return (
    <div className="w-full max-w-4xl lg:max-w-7xl mx-auto flex-1 flex flex-col space-y-3 relative pb-0 lg:pb-8">
      {/* Selector de vista Calendario | Lista */}
      <AgendaViewSelector
        viewMode={viewMode}
        onChangeViewMode={setViewMode}
        slotHeight={slotHeight}
        onZoomStep={updateZoomStep}
      />

      {/* Manejo de Canchas Vacías */}
      {isCourtsLoaded && courts.length === 0 ? (
        <div className="bg-[#FFFFFF] dark:bg-slate-900 border-0 shadow-[0_0_1px_rgba(0,0,0,0.05)] rounded-[6px] p-8 md:p-12 text-center my-2">
          <div className="w-14 h-14 rounded-2xl bg-amber-50 dark:bg-amber-950/40 text-amber-600 dark:text-amber-400 flex items-center justify-center mx-auto mb-4">
            <AlertCircle size={28} />
          </div>
          <h3 className="text-base font-bold text-[#535353] dark:text-white mb-2">
            No hay canchas configuradas
          </h3>
          <p className="text-xs sm:text-sm text-[#999494] dark:text-slate-400 max-w-md mx-auto mb-6">
            Este complejo deportivo aún no tiene canchas registradas en su sede. Para habilitar la grilla horaria y poder recibir reservas, agrega tu primera cancha desde la sección de Perfil.
          </p>
          {onNavigate && (
            <button
              type="button"
              onClick={() => onNavigate('profile')}
              className="inline-flex items-center gap-2 bg-[#129D44] hover:bg-[#099309] text-white px-5 py-2.5 rounded-xl font-bold text-sm transition-all active:scale-95 cursor-pointer"
            >
              <Plus size={16} /> Configurar Canchas en Perfil
            </button>
          )}
        </div>
      ) : (
        <div className="flex flex-col lg:grid lg:grid-cols-12 lg:gap-5 lg:items-start flex-1">
          {/* COLUMNA IZQUIERDA: CALENDARIO */}
          <div
            className={cn(
              'space-y-3 lg:col-span-7',
              viewMode === 'calendar' ? 'flex flex-col flex-1' : 'hidden lg:flex lg:flex-col'
            )}
          >
            {/* Tarjeta de Calendario Semanal */}
            <AgendaWeekSelectorCard
              monthYearHeading={monthYearHeading}
              dayBookingsCount={dayBookingsCount}
              weekDays={weekDays}
              selectedDateStr={selectedDateStr}
              onPrevWeek={() => {
                hasUserSelectedDateRef.current = true;
                setSelectedDateStr(prev => shiftDateYMD(prev, -7, complexSchedule.timeZone));
              }}
              onNextWeek={() => {
                hasUserSelectedDateRef.current = true;
                setSelectedDateStr(prev => shiftDateYMD(prev, 7, complexSchedule.timeZone));
              }}
              onSelectDate={(dateStr) => {
                hasUserSelectedDateRef.current = true;
                setSelectedDateStr(dateStr);
              }}
            />

            {/* Tarjeta de Selector de Canchas */}
            <AgendaCourtSelectorCard
              courts={courts}
              selectedCourtIds={selectedCourtIds}
              onToggleCourt={toggleCourtSelection}
            />

            {/* Tarjeta de Grilla Horaria */}
            <div
              id="reservations-grid-viewport"
              ref={viewportRef}
              onTouchStart={handleTouchStart}
              onTouchMove={handleTouchMove}
              onTouchEnd={handleTouchEnd}
              style={{ touchAction: 'pan-x pan-y' }}
              className="flex-1 bg-[#FFFFFF] dark:bg-slate-900 rounded-[6px] border-0 shadow-[0_0_3px_rgba(0,0,0,0.05)] p-3 sm:p-4 pb-24 lg:pb-4 overflow-hidden select-none relative flex flex-col"
            >
              {(!gridTimeline.isOpenDay && !gridTimeline.isHistoricalClosedDay) || gridTimeline.hourRows.length === 0 ? (
                <div className="flex flex-col items-center justify-center py-20 text-[#999494]">
                  <Moon size={44} className="mb-4 opacity-40 text-[#999494] dark:text-slate-600" />
                  <p className="font-bold text-base text-[#535353] dark:text-slate-300">
                    Cerrado este día
                  </p>
                  <p className="text-xs text-[#999494] dark:text-slate-400 mt-1">
                    Configura los horarios en la sección de Perfil.
                  </p>
                </div>
              ) : (
                <>
                  {gridTimeline.isHistoricalClosedDay && (
                    <div className="mb-3 px-3 py-2 rounded-[6px] bg-amber-50 dark:bg-amber-950/40 text-amber-800 dark:text-amber-300 text-xs font-medium">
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

          {/* COLUMNA DERECHA: LISTA DE PARTIDOS */}
          <div className={cn('lg:col-span-5', viewMode === 'list' ? 'block' : 'hidden lg:block')}>
            <AgendaListSection
              enJuego={enJuego}
              proximos={proximos}
              jugados={jugados}
              cancelados={cancelados}
              collapsedSections={collapsedSections}
              onToggleSection={toggleSection}
              courtsCount={courts.length}
              getMatchHostDisplayName={getMatchHostDisplayName}
              onMatchClick={onMatchClick}
            />
          </div>
        </div>
      )}

      {/* Botón Flotante de Acción (FAB) idéntico en eje, tamaño y estilo al de Finanzas */}
      <AgendaFloatingCreateButton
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
      />
    </div>
  );
};
