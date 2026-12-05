import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  BookingQueryError,
  fetchBookingsPage,
  getCachedBookingPagedQuery,
  getCachedBookingsCoveringRange,
  LEGACY_DATE_LIMITATION_REASON,
  subscribeToBookingsCacheInvalidation,
  subscribeToBookingsInDateRange,
  type BookingPageCursor,
  type BookingQueryAdapter,
  type BookingQueryDateRange,
  type BookingRangeCoverage,
} from '../../../lib/bookings';
import { getTodayYmdInTimeZone, type NormalizedComplexSchedule } from '../../../shared/temporal';
import type { Match, User } from '../../../types';
import {
  AGENDA_LIST_PAGE_SIZE,
  appendDeduplicatedBookings,
  filterMatchesToDateRange,
  isAgendaRangeCoveredBy,
  mergeAgendaBookingSources,
  resolveAgendaCalendarWeekRange,
  resolveAgendaListLiveWindow,
} from '../domain/agendaQueryRanges';

export interface AgendaPagedSliceState {
  status: 'idle' | 'loading' | 'partial' | 'complete' | 'error';
  items: Match[];
  cursor: BookingPageCursor | null;
  hasMore: boolean;
  pagesLoaded: number;
  error: BookingQueryError | null;
}

export function createEmptyAgendaPagedSlice(): AgendaPagedSliceState {
  return {
    status: 'idle',
    items: [],
    cursor: null,
    hasMore: false,
    pagesLoaded: 0,
    error: null,
  };
}

export interface ExecuteAgendaPagedStepParams {
  complexId: string;
  direction: 'asc' | 'desc';
  startDate?: string;
  endDate?: string;
  prevState?: AgendaPagedSliceState;
  reset?: boolean;
  pageSize?: number;
  users?: User[];
  adapter?: BookingQueryAdapter;
  isStale?: () => boolean;
}

/**
 * Ejecuta una página acotada por cursor (`fetchBookingsPage`) para historial pasado (`desc`)
 * o futuro lejano (`asc`) de la Vista Lista, deduplicando IDs entre páginas con la misma fecha
 * y propagando errores estructurados sin degradar a escaneos completos.
 */
export async function executeAgendaPagedStep({
  complexId,
  direction,
  startDate,
  endDate,
  prevState: prevStateInput,
  reset = false,
  pageSize = AGENDA_LIST_PAGE_SIZE,
  users,
  adapter,
  isStale,
}: ExecuteAgendaPagedStepParams): Promise<AgendaPagedSliceState | null> {
  const cleanComplexId = String(complexId || '').trim();
  if (!cleanComplexId) {
    return createEmptyAgendaPagedSlice();
  }

  const prevState = reset
    ? createEmptyAgendaPagedSlice()
    : prevStateInput ?? createEmptyAgendaPagedSlice();

  if (!reset && prevState.status === 'complete') {
    return prevState;
  }

  if (isStale?.()) {
    return null;
  }

  try {
    const page = await fetchBookingsPage({
      complexId: cleanComplexId,
      startDate,
      endDate,
      pageSize,
      direction,
      cursor: reset ? null : prevState.cursor,
      users,
      adapter,
    });

    if (isStale?.()) {
      return null;
    }

    const mergedItems = appendDeduplicatedBookings(prevState.items, page.items);
    const hasMore = Boolean(page.hasMore && page.nextCursor);

    return {
      status: hasMore ? 'partial' : 'complete',
      items: mergedItems,
      cursor: hasMore ? page.nextCursor : null,
      hasMore,
      pagesLoaded: prevState.pagesLoaded + 1,
      error: null,
    };
  } catch (err) {
    if (isStale?.()) {
      return null;
    }
    const queryError =
      err instanceof BookingQueryError
        ? err
        : new BookingQueryError(
            err instanceof Error ? err.message : String(err ?? 'Error paginando reservas de Agenda'),
            {
              code: 'unknown',
              operation: 'fetch_page',
              complexId: cleanComplexId,
              range: {
                ...(startDate ? { startDate } : {}),
                ...(endDate ? { endDate } : {}),
              },
              cause: err,
            }
          );

    return {
      ...prevState,
      status: 'error',
      error: queryError,
    };
  }
}

export interface UseAgendaBookingsParams {
  complexId: string;
  selectedDateStr: string;
  schedule: NormalizedComplexSchedule;
  nowMs: number;
  isListVisible: boolean;
  isCalendarVisible?: boolean;
  controlledBookings?: Match[];
  users?: User[];
  adapter?: BookingQueryAdapter;
  listPageSize?: number;
}

export interface UseAgendaBookingsResult {
  calendarBookings: Match[];
  listBookings: Match[];
  calendarRange: BookingQueryDateRange;
  listLiveRange: BookingQueryDateRange;
  isLoadingCalendar: boolean;
  isLoadingList: boolean;
  calendarError: BookingQueryError | null;
  listError: BookingQueryError | null;
  hasMorePast: boolean;
  hasMoreFuture: boolean;
  isLoadingMorePast: boolean;
  isLoadingMoreFuture: boolean;
  loadMorePastBookings: () => Promise<void>;
  loadMoreFutureBookings: () => Promise<void>;
  refresh: () => void;
  calendarCoverage: BookingRangeCoverage | null;
  excludesLegacyWithoutDate: true;
  legacyLimitationReason: string;
}

export function useAgendaBookings({
  complexId,
  selectedDateStr,
  schedule,
  nowMs,
  isListVisible,
  isCalendarVisible = true,
  controlledBookings,
  users,
  adapter,
  listPageSize = AGENDA_LIST_PAGE_SIZE,
}: UseAgendaBookingsParams): UseAgendaBookingsResult {
  const cleanComplexId = String(complexId || '').trim();
  const isControlled = Array.isArray(controlledBookings);

  // Importante: solo recalculamos todayYmd cuando cambia el día en la TZ del complejo,
  // de modo que los ticks de `nowMs` (cada 30/60s) NO disparen consultas ni listeners.
  const todayYmd = useMemo(
    () => getTodayYmdInTimeZone(schedule.timeZone, nowMs),
    [schedule.timeZone, Math.floor(nowMs / 60_000)]
  );

  const calendarRange = useMemo(
    () => resolveAgendaCalendarWeekRange(selectedDateStr, schedule, nowMs),
    [selectedDateStr, schedule.timeZone, todayYmd]
  );

  const listWindow = useMemo(
    () => resolveAgendaListLiveWindow(todayYmd, schedule, nowMs),
    [todayYmd, schedule.timeZone]
  );

  const calendarCoveredByList = Boolean(
    isListVisible && isAgendaRangeCoveredBy(listWindow.liveRange, calendarRange)
  );

  const [reloadSeq, setReloadSeq] = useState<number>(0);

  const [calendarLiveBookings, setCalendarLiveBookings] = useState<Match[]>(() => {
    if (isControlled) return controlledBookings || [];
    if (!cleanComplexId || !isCalendarVisible) return [];
    const cached = getCachedBookingsCoveringRange(
      cleanComplexId,
      calendarRange.startDate,
      calendarRange.endDate,
      { users, includeStaleData: false }
    );
    return cached.coverage.isComplete ? cached.bookings : [];
  });
  const [isLoadingCalendar, setIsLoadingCalendar] = useState<boolean>(
    () => !isControlled && Boolean(cleanComplexId) && isCalendarVisible
  );
  const [calendarError, setCalendarError] = useState<BookingQueryError | null>(null);
  const [calendarCoverage, setCalendarCoverage] = useState<BookingRangeCoverage | null>(null);

  const [listLiveBookings, setListLiveBookings] = useState<Match[]>(() => {
    if (isControlled) return controlledBookings || [];
    if (!cleanComplexId || !isListVisible) return [];
    const cached = getCachedBookingsCoveringRange(
      cleanComplexId,
      listWindow.liveRange.startDate,
      listWindow.liveRange.endDate,
      { users, includeStaleData: false }
    );
    return cached.coverage.isComplete ? cached.bookings : [];
  });
  const [listLiveCoverage, setListLiveCoverage] = useState<BookingRangeCoverage | null>(null);
  const [isLoadingListLive, setIsLoadingListLive] = useState<boolean>(
    () => !isControlled && Boolean(cleanComplexId) && isListVisible
  );
  const [listLiveError, setListLiveError] = useState<BookingQueryError | null>(null);

  const [pastSlice, setPastSlice] = useState<AgendaPagedSliceState>(createEmptyAgendaPagedSlice);
  const [futureSlice, setFutureSlice] = useState<AgendaPagedSliceState>(createEmptyAgendaPagedSlice);
  const [isLoadingMorePast, setIsLoadingMorePast] = useState<boolean>(false);
  const [isLoadingMoreFuture, setIsLoadingMoreFuture] = useState<boolean>(false);

  const pastSeqRef = useRef<number>(0);
  const futureSeqRef = useRef<number>(0);
  const pastSliceRef = useRef<AgendaPagedSliceState>(pastSlice);
  const futureSliceRef = useRef<AgendaPagedSliceState>(futureSlice);
  pastSliceRef.current = pastSlice;
  futureSliceRef.current = futureSlice;

  const isMountedRef = useRef<boolean>(true);
  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
    };
  }, []);

  // Limpiar estado al cambiar de complejo para evitar fugas entre sedes
  useEffect(() => {
    pastSeqRef.current += 1;
    futureSeqRef.current += 1;
    setIsLoadingMorePast(false);
    setIsLoadingMoreFuture(false);
    if (isControlled) return;
    if (!cleanComplexId) {
      setCalendarLiveBookings([]);
      setListLiveBookings([]);
      setListLiveCoverage(null);
      setPastSlice(createEmptyAgendaPagedSlice());
      setFutureSlice(createEmptyAgendaPagedSlice());
      setCalendarError(null);
      setListLiveError(null);
      setCalendarCoverage(null);
      setIsLoadingCalendar(false);
      setIsLoadingListLive(false);
      return;
    }

    const cachedCal = getCachedBookingsCoveringRange(
      cleanComplexId,
      calendarRange.startDate,
      calendarRange.endDate,
      { users, includeStaleData: false }
    );
    setCalendarLiveBookings(cachedCal.coverage.isComplete ? cachedCal.bookings : []);
    setCalendarCoverage(cachedCal.coverage.isComplete ? cachedCal.coverage : null);

    if (isListVisible) {
      const cachedList = getCachedBookingsCoveringRange(
        cleanComplexId,
        listWindow.liveRange.startDate,
        listWindow.liveRange.endDate,
        { users, includeStaleData: false }
      );
      setListLiveBookings(cachedList.coverage.isComplete ? cachedList.bookings : []);
      setListLiveCoverage(cachedList.coverage.isComplete ? cachedList.coverage : null);
    } else {
      setListLiveBookings([]);
      setListLiveCoverage(null);
    }

    setCalendarError(null);
    setListLiveError(null);
    setPastSlice(createEmptyAgendaPagedSlice());
    setFutureSlice(createEmptyAgendaPagedSlice());
  }, [cleanComplexId, isControlled]);

  // 1. Suscripción acotada para Vista Lista (cuando Lista está activa o montada en desktop)
  useEffect(() => {
    if (isControlled || !cleanComplexId || !isListVisible) {
      if (!isControlled && !isListVisible) {
        setIsLoadingListLive(false);
      }
      return;
    }

    let cancelled = false;
    const { startDate, endDate } = listWindow.liveRange;

    const cached = getCachedBookingsCoveringRange(cleanComplexId, startDate, endDate, {
      users,
      includeStaleData: false,
    });
    if (cached.coverage.isComplete) {
      setListLiveBookings(cached.bookings);
      setIsLoadingListLive(false);
    } else {
      setIsLoadingListLive(true);
    }
    setListLiveError(null);

    try {
      const unsub = subscribeToBookingsInDateRange(
        cleanComplexId,
        startDate,
        endDate,
        (bookings, meta) => {
          if (cancelled || !isMountedRef.current) return;
          setListLiveBookings(bookings);
          setListLiveCoverage(meta.coverage);
          setListLiveError(null);
          setIsLoadingListLive(false);
        },
        {
          users,
          adapter,
          onError: (queryErr) => {
            if (cancelled || !isMountedRef.current) return;
            setListLiveError(queryErr);
            setIsLoadingListLive(false);
          },
        }
      );

      return () => {
        cancelled = true;
        unsub();
      };
    } catch (err) {
      const queryErr =
        err instanceof BookingQueryError
          ? err
          : new BookingQueryError(String(err), {
              code: 'unknown',
              operation: 'subscribe_range',
              complexId: cleanComplexId,
              range: listWindow.liveRange,
              cause: err,
            });
      setListLiveError(queryErr);
      setIsLoadingListLive(false);
      return () => {
        cancelled = true;
      };
    }
  }, [
    isControlled,
    cleanComplexId,
    isListVisible,
    listWindow.liveRange.startDate,
    listWindow.liveRange.endDate,
    reloadSeq,
    adapter,
  ]);

  // 2. Suscripción acotada de Calendario ([lunes - 1, domingo + 1]).
  // Solo se activa cuando Calendario está visible; si la ventana viva de Lista ya cubre la semana,
  // reutiliza esa única suscripción.
  useEffect(() => {
    if (isControlled || !cleanComplexId || !isCalendarVisible) {
      if (!isControlled && !isCalendarVisible) {
        setIsLoadingCalendar(false);
      }
      return;
    }
    if (calendarCoveredByList) {
      setCalendarError(listLiveError);
      setIsLoadingCalendar(isLoadingListLive);
      return;
    }

    let cancelled = false;
    const { startDate, endDate } = calendarRange;

    const cached = getCachedBookingsCoveringRange(cleanComplexId, startDate, endDate, {
      users,
      includeStaleData: false,
    });
    if (cached.coverage.isComplete) {
      setCalendarLiveBookings(cached.bookings);
      setCalendarCoverage(cached.coverage);
      setIsLoadingCalendar(false);
    } else {
      setIsLoadingCalendar(true);
    }
    setCalendarError(null);

    try {
      const unsub = subscribeToBookingsInDateRange(
        cleanComplexId,
        startDate,
        endDate,
        (bookings, meta) => {
          if (cancelled || !isMountedRef.current) return;
          setCalendarLiveBookings(bookings);
          setCalendarCoverage(meta.coverage);
          setCalendarError(null);
          setIsLoadingCalendar(false);
        },
        {
          users,
          adapter,
          reuseCoveringListener: true,
          onError: (queryErr) => {
            if (cancelled || !isMountedRef.current) return;
            setCalendarError(queryErr);
            setIsLoadingCalendar(false);
          },
        }
      );

      return () => {
        cancelled = true;
        unsub();
      };
    } catch (err) {
      const queryErr =
        err instanceof BookingQueryError
          ? err
          : new BookingQueryError(String(err), {
              code: 'unknown',
              operation: 'subscribe_range',
              complexId: cleanComplexId,
              range: calendarRange,
              cause: err,
            });
      setCalendarError(queryErr);
      setIsLoadingCalendar(false);
      return () => {
        cancelled = true;
      };
    }
  }, [
    isControlled,
    cleanComplexId,
    isCalendarVisible,
    calendarCoveredByList,
    calendarRange.startDate,
    calendarRange.endDate,
    reloadSeq,
    adapter,
  ]);

  // 3. Carga inicial acotada de límites históricos (<= hoy - 8) y futuro lejano (>= hoy + 31)
  // únicamente cuando Lista está activa/visible. Si QueryPageStore ya conserva páginas frescas
  // para la misma ventana, las restaura directamente con cursor y 0 lecturas adicionales.
  const fetchInitialListBoundaries = useCallback(async (forceReset = false) => {
    if (isControlled || !cleanComplexId || !isListVisible) return;

    const pastSeq = ++pastSeqRef.current;
    const futureSeq = ++futureSeqRef.current;

    const cachedPast = !forceReset
      ? getCachedBookingPagedQuery({
          complexId: cleanComplexId,
          direction: 'desc',
          endDate: listWindow.historyUpperEndDate,
          pageSize: listPageSize,
          users,
        })
      : null;

    const cachedFuture = !forceReset
      ? getCachedBookingPagedQuery({
          complexId: cleanComplexId,
          direction: 'asc',
          startDate: listWindow.futureLowerStartDate,
          pageSize: listPageSize,
          users,
        })
      : null;

    if (cachedPast) {
      setPastSlice({
        status: cachedPast.hasMore ? 'partial' : 'complete',
        items: cachedPast.items,
        cursor: cachedPast.nextCursor,
        hasMore: cachedPast.hasMore,
        pagesLoaded: cachedPast.pagesLoaded,
        error: null,
      });
    } else {
      setPastSlice((prev) => ({ ...prev, status: 'loading', error: null }));
    }

    if (cachedFuture) {
      setFutureSlice({
        status: cachedFuture.hasMore ? 'partial' : 'complete',
        items: cachedFuture.items,
        cursor: cachedFuture.nextCursor,
        hasMore: cachedFuture.hasMore,
        pagesLoaded: cachedFuture.pagesLoaded,
        error: null,
      });
    } else {
      setFutureSlice((prev) => ({ ...prev, status: 'loading', error: null }));
    }

    if (cachedPast && cachedFuture) {
      return;
    }

    const [pastRes, futureRes] = await Promise.all([
      cachedPast
        ? Promise.resolve(null)
        : executeAgendaPagedStep({
            complexId: cleanComplexId,
            direction: 'desc',
            endDate: listWindow.historyUpperEndDate,
            reset: true,
            pageSize: listPageSize,
            users,
            adapter,
            isStale: () => !isMountedRef.current || pastSeqRef.current !== pastSeq,
          }),
      cachedFuture
        ? Promise.resolve(null)
        : executeAgendaPagedStep({
            complexId: cleanComplexId,
            direction: 'asc',
            startDate: listWindow.futureLowerStartDate,
            reset: true,
            pageSize: listPageSize,
            users,
            adapter,
            isStale: () => !isMountedRef.current || futureSeqRef.current !== futureSeq,
          }),
    ]);

    if (pastRes && isMountedRef.current && pastSeqRef.current === pastSeq) {
      setPastSlice(pastRes);
    }
    if (futureRes && isMountedRef.current && futureSeqRef.current === futureSeq) {
      setFutureSlice(futureRes);
    }
  }, [
    isControlled,
    cleanComplexId,
    isListVisible,
    listWindow.historyUpperEndDate,
    listWindow.futureLowerStartDate,
    listPageSize,
    adapter,
  ]);

  const lastHandledReloadSeqRef = useRef<number>(0);
  useEffect(() => {
    const isExplicitRefresh = reloadSeq !== lastHandledReloadSeqRef.current;
    lastHandledReloadSeqRef.current = reloadSeq;
    void fetchInitialListBoundaries(isExplicitRefresh);
  }, [fetchInitialListBoundaries, reloadSeq]);

  // 4. Sincronización de slices paginados ante mutaciones locales (create/update/cancel/delete/pay)
  useEffect(() => {
    if (isControlled || !cleanComplexId || !isListVisible) return;
    return subscribeToBookingsCacheInvalidation(cleanComplexId, (event) => {
      void fetchInitialListBoundaries(!event?.range);
    });
  }, [isControlled, cleanComplexId, isListVisible, fetchInitialListBoundaries]);

  const loadMorePastBookings = useCallback(async () => {
    if (isControlled || !cleanComplexId || !isListVisible) return;
    const current = pastSliceRef.current;
    if (!current.hasMore || isLoadingMorePast) return;

    const seq = ++pastSeqRef.current;
    setIsLoadingMorePast(true);
    const nextState = await executeAgendaPagedStep({
      complexId: cleanComplexId,
      direction: 'desc',
      endDate: listWindow.historyUpperEndDate,
      prevState: current,
      reset: false,
      pageSize: listPageSize,
      users,
      adapter,
      isStale: () => !isMountedRef.current || pastSeqRef.current !== seq,
    });

    if (isMountedRef.current && pastSeqRef.current === seq) {
      if (nextState) setPastSlice(nextState);
      setIsLoadingMorePast(false);
    }
  }, [
    isControlled,
    cleanComplexId,
    isListVisible,
    isLoadingMorePast,
    listWindow.historyUpperEndDate,
    listPageSize,
    users,
    adapter,
  ]);

  const loadMoreFutureBookings = useCallback(async () => {
    if (isControlled || !cleanComplexId || !isListVisible) return;
    const current = futureSliceRef.current;
    if (!current.hasMore || isLoadingMoreFuture) return;

    const seq = ++futureSeqRef.current;
    setIsLoadingMoreFuture(true);
    const nextState = await executeAgendaPagedStep({
      complexId: cleanComplexId,
      direction: 'asc',
      startDate: listWindow.futureLowerStartDate,
      prevState: current,
      reset: false,
      pageSize: listPageSize,
      users,
      adapter,
      isStale: () => !isMountedRef.current || futureSeqRef.current !== seq,
    });

    if (isMountedRef.current && futureSeqRef.current === seq) {
      if (nextState) setFutureSlice(nextState);
      setIsLoadingMoreFuture(false);
    }
  }, [
    isControlled,
    cleanComplexId,
    isListVisible,
    isLoadingMoreFuture,
    listWindow.futureLowerStartDate,
    listPageSize,
    users,
    adapter,
  ]);

  const refresh = useCallback(() => {
    setReloadSeq((n) => n + 1);
  }, []);

  const calendarBookings = useMemo(() => {
    if (isControlled) return controlledBookings || [];
    if (calendarCoveredByList) {
      return filterMatchesToDateRange(listLiveBookings, calendarRange);
    }
    return calendarLiveBookings;
  }, [
    isControlled,
    controlledBookings,
    calendarCoveredByList,
    listLiveBookings,
    calendarRange,
    calendarLiveBookings,
  ]);

  const listBookings = useMemo(() => {
    if (isControlled) return controlledBookings || [];
    if (!isListVisible) return [];
    return mergeAgendaBookingSources({
      liveBookings: listLiveBookings,
      liveRange: listWindow.liveRange,
      pastItems: pastSlice.items,
      futureItems: futureSlice.items,
    });
  }, [
    isControlled,
    controlledBookings,
    isListVisible,
    listLiveBookings,
    listWindow.liveRange,
    pastSlice.items,
    futureSlice.items,
  ]);

  const listError = listLiveError || pastSlice.error || futureSlice.error;
  const effectiveCalendarError = calendarCoveredByList ? listLiveError : calendarError;
  const effectiveIsLoadingCalendar = calendarCoveredByList
    ? isLoadingListLive
    : isLoadingCalendar;
  const isLoadingList =
    isLoadingListLive ||
    (listBookings.length === 0 &&
      (pastSlice.status === 'loading' || futureSlice.status === 'loading'));

  const effectiveCalendarCoverage = useMemo<BookingRangeCoverage | null>(() => {
    if (calendarCoveredByList && listLiveCoverage) {
      return {
        ...listLiveCoverage,
        requestedRange: { ...calendarRange },
        coveredRanges: [{ ...calendarRange }],
        missingRanges: [],
      };
    }
    return calendarCoverage;
  }, [calendarCoveredByList, listLiveCoverage, calendarRange, calendarCoverage]);

  return {
    calendarBookings,
    listBookings,
    calendarRange,
    listLiveRange: listWindow.liveRange,
    isLoadingCalendar: isControlled ? false : effectiveIsLoadingCalendar,
    isLoadingList: isControlled ? false : isLoadingList,
    calendarError: isControlled ? null : effectiveCalendarError,
    listError: isControlled ? null : listError,
    hasMorePast: isControlled ? false : pastSlice.hasMore,
    hasMoreFuture: isControlled ? false : futureSlice.hasMore,
    isLoadingMorePast,
    isLoadingMoreFuture,
    loadMorePastBookings,
    loadMoreFutureBookings,
    refresh,
    calendarCoverage: effectiveCalendarCoverage,
    excludesLegacyWithoutDate: true,
    legacyLimitationReason: LEGACY_DATE_LIMITATION_REASON,
  };
}
