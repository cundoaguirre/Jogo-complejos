import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  BookingQueryError,
  fetchAgendaSectionPage,
  fetchBookingsPage,
  getCachedAgendaSectionQuery,
  getCachedBookingsCoveringRange,
  LEGACY_DATE_LIMITATION_REASON,
  prefetchAgendaRecentWindow,
  subscribeToBookingsCacheInvalidation,
  subscribeToBookingsInDateRange,
  type AgendaRecentWindowPrefetchResult,
  type AgendaSectionCursor,
  type AgendaSectionKey,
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
  resolveAgendaCalendarWeekRange,
  resolveAgendaListLiveWindow,
} from '../domain/agendaQueryRanges';

export const AGENDA_SECTION_KEYS: readonly AgendaSectionKey[] = [
  'en_juego',
  'proximos',
  'jugados',
  'cancelados',
] as const;

export interface AgendaPagedSliceState {
  status: 'idle' | 'loading' | 'partial' | 'complete' | 'error';
  items: Match[];
  cursor: BookingPageCursor | null;
  hasMore: boolean;
  pagesLoaded: number;
  error: BookingQueryError | null;
}

export interface AgendaSectionSliceState {
  section: AgendaSectionKey;
  status: 'idle' | 'loading' | 'partial' | 'complete' | 'error';
  items: Match[];
  cursor: AgendaSectionCursor | null;
  hasMore: boolean;
  isLoadingMore: boolean;
  pagesLoaded: number;
  error: BookingQueryError | null;
}

export type AgendaSectionSlicesMap = Record<AgendaSectionKey, AgendaSectionSliceState>;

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

export function createEmptyAgendaSectionSlice(section: AgendaSectionKey): AgendaSectionSliceState {
  return {
    section,
    status: 'idle',
    items: [],
    cursor: null,
    hasMore: false,
    isLoadingMore: false,
    pagesLoaded: 0,
    error: null,
  };
}

export function createEmptyAgendaSectionsMap(): AgendaSectionSlicesMap {
  return {
    en_juego: createEmptyAgendaSectionSlice('en_juego'),
    proximos: createEmptyAgendaSectionSlice('proximos'),
    jugados: createEmptyAgendaSectionSlice('jugados'),
    cancelados: createEmptyAgendaSectionSlice('cancelados'),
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
 * Ejecuta una página acotada por cursor (`fetchBookingsPage`). Se mantiene exportado
 * por compatibilidad con utilidades y pruebas unitarias existentes.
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

export interface ExecuteAgendaSectionStepParams {
  complexId: string;
  section: AgendaSectionKey;
  schedule: NormalizedComplexSchedule;
  todayYmd: string;
  nowMs: number;
  prevState?: AgendaSectionSliceState;
  reset?: boolean;
  forceRefresh?: boolean;
  pageSize?: number;
  users?: User[];
  adapter?: BookingQueryAdapter;
  prefetchedRecentWindow?: AgendaRecentWindowPrefetchResult;
  isStale?: () => boolean;
}

/**
 * Ejecuta una página independiente de 10 registros por sección (`en_juego`, `proximos`, `jugados`, `cancelados`)
 * usando cursor real de Firestore (`DocumentSnapshot` + `startAfter`).
 */
export async function executeAgendaSectionStep({
  complexId,
  section,
  schedule,
  todayYmd,
  nowMs,
  prevState: prevStateInput,
  reset = false,
  forceRefresh = false,
  pageSize = AGENDA_LIST_PAGE_SIZE,
  users,
  adapter,
  prefetchedRecentWindow,
  isStale,
}: ExecuteAgendaSectionStepParams): Promise<AgendaSectionSliceState | null> {
  const cleanComplexId = String(complexId || '').trim();
  if (!cleanComplexId) {
    return createEmptyAgendaSectionSlice(section);
  }

  const prevState = reset
    ? createEmptyAgendaSectionSlice(section)
    : prevStateInput ?? createEmptyAgendaSectionSlice(section);

  if (!reset && prevState.status === 'complete') {
    return prevState;
  }

  if (isStale?.()) {
    return null;
  }

  try {
    const page = await fetchAgendaSectionPage({
      complexId: cleanComplexId,
      section,
      schedule,
      todayYmd,
      nowMs,
      pageSize,
      cursor: reset ? null : prevState.cursor,
      useCache: reset && !forceRefresh,
      forceRefresh,
      prefetchedRecentWindow,
      users,
      adapter,
    });

    if (isStale?.()) {
      return null;
    }

    const mergedItems = appendDeduplicatedBookings(prevState.items, page.items);
    const hasMore = Boolean(page.hasMore && page.nextCursor);

    return {
      section,
      status: hasMore ? 'partial' : 'complete',
      items: mergedItems,
      cursor: hasMore ? page.nextCursor : null,
      hasMore,
      isLoadingMore: false,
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
            err instanceof Error ? err.message : String(err ?? `Error paginando sección ${section}`),
            {
              code: 'unknown',
              operation: 'fetch_page',
              complexId: cleanComplexId,
              cause: err,
            }
          );

    return {
      ...prevState,
      status: 'error',
      isLoadingMore: false,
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
  sectionSlices: AgendaSectionSlicesMap;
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
  loadMoreSection: (section: AgendaSectionKey) => Promise<void>;
  retrySection: (section: AgendaSectionKey) => Promise<void>;
  loadMorePastBookings: () => Promise<void>;
  loadMoreFutureBookings: () => Promise<void>;
  refresh: () => void;
  calendarCoverage: BookingRangeCoverage | null;
  excludesLegacyWithoutDate: true;
  legacyLimitationReason: string;
}

function buildInitialSectionSlicesFromCache(params: {
  complexId: string;
  todayYmd: string;
  schedule: NormalizedComplexSchedule;
  pageSize: number;
  users?: User[];
  isListVisible: boolean;
  isControlled: boolean;
}): AgendaSectionSlicesMap {
  const empty = createEmptyAgendaSectionsMap();
  if (params.isControlled || !params.complexId || !params.isListVisible) {
    return empty;
  }

  for (const section of AGENDA_SECTION_KEYS) {
    const cached = getCachedAgendaSectionQuery({
      complexId: params.complexId,
      section,
      todayYmd: params.todayYmd,
      schedule: params.schedule,
      pageSize: params.pageSize,
      users: params.users,
    });
    if (cached) {
      empty[section] = {
        section,
        status: cached.hasMore ? 'partial' : 'complete',
        items: cached.items,
        cursor: cached.nextCursor,
        hasMore: cached.hasMore,
        isLoadingMore: false,
        pagesLoaded: cached.pagesLoaded,
        error: null,
      };
    } else {
      empty[section] = {
        ...empty[section],
        status: 'loading',
      };
    }
  }
  return empty;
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
  // de modo que los ticks de `nowMs` (cada 60s) NO disparen consultas ni listeners.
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

  const [reloadSeq, setReloadSeq] = useState<number>(0);

  // Calendario y Lista están estrictamente desacoplados:
  // - Calendario consulta únicamente `[lunes - 1, domingo + 1]` cuando `isCalendarVisible` es true.
  // - Lista consulta únicamente 4 secciones independientes paginadas de a 10 cuando `isListVisible` es true.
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

  const [sectionSlices, setSectionSlices] = useState<AgendaSectionSlicesMap>(() =>
    buildInitialSectionSlicesFromCache({
      complexId: cleanComplexId,
      todayYmd,
      schedule,
      pageSize: listPageSize,
      users,
      isListVisible,
      isControlled,
    })
  );

  const sectionSeqRef = useRef<Record<AgendaSectionKey, number>>({
    en_juego: 0,
    proximos: 0,
    jugados: 0,
    cancelados: 0,
  });
  const sectionSlicesRef = useRef<AgendaSectionSlicesMap>(sectionSlices);
  sectionSlicesRef.current = sectionSlices;
  const latestNowMsRef = useRef<number>(nowMs);
  latestNowMsRef.current = nowMs;
  const latestScheduleRef = useRef<NormalizedComplexSchedule>(schedule);
  latestScheduleRef.current = schedule;
  const latestUsersRef = useRef<User[] | undefined>(users);
  latestUsersRef.current = users;

  const scheduleSignature = useMemo(
    () =>
      JSON.stringify({
        tz: schedule.timeZone,
        open: schedule.openTime,
        close: schedule.closeTime,
        crossesMidnight: schedule.crossesMidnight,
        days: schedule.days,
      }),
    [schedule.timeZone, schedule.openTime, schedule.closeTime, schedule.crossesMidnight, schedule.days]
  );

  const isMountedRef = useRef<boolean>(true);
  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
    };
  }, []);

  // Restaurar desde caché compartida o limpiar estado al cambiar de complejo
  useEffect(() => {
    for (const s of AGENDA_SECTION_KEYS) {
      sectionSeqRef.current[s] += 1;
    }

    if (isControlled) return;
    if (!cleanComplexId) {
      setCalendarLiveBookings([]);
      setCalendarError(null);
      setCalendarCoverage(null);
      setIsLoadingCalendar(false);
      setSectionSlices(createEmptyAgendaSectionsMap());
      return;
    }

    if (isCalendarVisible) {
      const cachedCal = getCachedBookingsCoveringRange(
        cleanComplexId,
        calendarRange.startDate,
        calendarRange.endDate,
        { users: latestUsersRef.current, includeStaleData: false }
      );
      setCalendarLiveBookings(cachedCal.coverage.isComplete ? cachedCal.bookings : []);
      setCalendarCoverage(cachedCal.coverage.isComplete ? cachedCal.coverage : null);
    } else {
      setCalendarLiveBookings([]);
      setCalendarCoverage(null);
    }
    setCalendarError(null);

    setSectionSlices(
      buildInitialSectionSlicesFromCache({
        complexId: cleanComplexId,
        todayYmd,
        schedule: latestScheduleRef.current,
        pageSize: listPageSize,
        users: latestUsersRef.current,
        isListVisible,
        isControlled,
      })
    );
  }, [cleanComplexId, isControlled]);

  // 1. Suscripción acotada de Calendario ([lunes - 1, domingo + 1]).
  // Nunca se abre cuando Vista Lista está activa.
  useEffect(() => {
    if (isControlled || !cleanComplexId || !isCalendarVisible) {
      if (!isControlled && !isCalendarVisible) {
        setIsLoadingCalendar(false);
      }
      return;
    }

    let cancelled = false;
    const { startDate, endDate } = calendarRange;

    const cached = getCachedBookingsCoveringRange(cleanComplexId, startDate, endDate, {
      users: latestUsersRef.current,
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
          users: latestUsersRef.current,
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
    calendarRange.startDate,
    calendarRange.endDate,
    reloadSeq,
    adapter,
  ]);

  const loadSingleSectionFromFirestore = useCallback(
    async (
      section: AgendaSectionKey,
      seq: number,
      forceRefresh: boolean,
      prefetchedRecentWindow?: AgendaRecentWindowPrefetchResult
    ) => {
      const currentSchedule = latestScheduleRef.current;
      const nextSlice = await executeAgendaSectionStep({
        complexId: cleanComplexId,
        section,
        schedule: currentSchedule,
        todayYmd,
        nowMs: latestNowMsRef.current,
        reset: true,
        forceRefresh,
        pageSize: listPageSize,
        users: latestUsersRef.current,
        adapter,
        prefetchedRecentWindow,
        isStale: () => !isMountedRef.current || sectionSeqRef.current[section] !== seq,
      });

      if (nextSlice && isMountedRef.current && sectionSeqRef.current[section] === seq) {
        setSectionSlices((prev) => ({
          ...prev,
          [section]: nextSlice,
        }));
      }
    },
    [cleanComplexId, todayYmd, listPageSize, scheduleSignature, adapter]
  );

  // Carga/restauración coordinada para evitar lecturas redundantes de [hoy - 1, hoy + 1]
  // entre en_juego, proximos y jugados cuando comparten el mismo ciclo de inicialización.
  const initializeSections = useCallback(
    async (sections: readonly AgendaSectionKey[], forceRefresh = false) => {
      if (isControlled || !cleanComplexId || !isListVisible || sections.length === 0) return;

      const currentSchedule = latestScheduleRef.current;
      const currentUsers = latestUsersRef.current;
      const seqBySection = new Map<AgendaSectionKey, number>();
      const restoredUpdates: Partial<AgendaSectionSlicesMap> = {};
      const toFetch: AgendaSectionKey[] = [];

      for (const section of sections) {
        const seq = ++sectionSeqRef.current[section];
        seqBySection.set(section, seq);

        if (!forceRefresh) {
          const cached = getCachedAgendaSectionQuery({
            complexId: cleanComplexId,
            section,
            todayYmd,
            schedule: currentSchedule,
            pageSize: listPageSize,
            users: currentUsers,
          });
          if (cached) {
            restoredUpdates[section] = {
              section,
              status: cached.hasMore ? 'partial' : 'complete',
              items: cached.items,
              cursor: cached.nextCursor,
              hasMore: cached.hasMore,
              isLoadingMore: false,
              pagesLoaded: cached.pagesLoaded,
              error: null,
            };
            continue;
          }
        }
        toFetch.push(section);
      }

      if (isMountedRef.current && (Object.keys(restoredUpdates).length > 0 || toFetch.length > 0)) {
        setSectionSlices((prev) => {
          const next = { ...prev, ...restoredUpdates };
          for (const s of toFetch) {
            next[s] = {
              ...(forceRefresh ? createEmptyAgendaSectionSlice(s) : prev[s]),
              section: s,
              status: 'loading',
              isLoadingMore: false,
              error: null,
            };
          }
          return next;
        });
      }

      if (toFetch.length === 0) return;

      const tasks: Promise<void>[] = [];

      if (toFetch.includes('cancelados')) {
        tasks.push(
          loadSingleSectionFromFirestore('cancelados', seqBySection.get('cancelados')!, forceRefresh)
        );
      }

      const activeDateSections = toFetch.filter(
        (s): s is 'en_juego' | 'proximos' | 'jugados' => s !== 'cancelados'
      );
      if (activeDateSections.length > 0) {
        tasks.push(
          (async () => {
            let prefetchedRecentWindow: AgendaRecentWindowPrefetchResult | undefined;
            if (activeDateSections.length > 1 || activeDateSections.includes('en_juego')) {
              try {
                const prefetchRes = await prefetchAgendaRecentWindow({
                  complexId: cleanComplexId,
                  todayYmd,
                  schedule: currentSchedule,
                  forceRefresh,
                  adapter,
                });
                prefetchedRecentWindow = {
                  complexId: cleanComplexId,
                  todayYmd,
                  covered: prefetchRes.covered,
                  rawDocs: prefetchRes.rawDocs,
                  fromCache: prefetchRes.fromCache,
                  docsRead: prefetchRes.docsRead,
                };
              } catch {
                // Los errores individuales de consulta se capturan limpiamente en cada sección
                prefetchedRecentWindow = undefined;
              }
            }
            const activeStillCurrent = activeDateSections.filter(
              (s) => isMountedRef.current && sectionSeqRef.current[s] === seqBySection.get(s)
            );
            if (activeStillCurrent.length === 0) return;

            await Promise.all(
              activeStillCurrent.map((s) =>
                loadSingleSectionFromFirestore(
                  s,
                  seqBySection.get(s)!,
                  forceRefresh,
                  prefetchedRecentWindow
                )
              )
            );
          })()
        );
      }

      await Promise.all(tasks);
    },
    [
      isControlled,
      cleanComplexId,
      isListVisible,
      todayYmd,
      listPageSize,
      scheduleSignature,
      adapter,
      loadSingleSectionFromFirestore,
    ]
  );

  // 2. Carga inicial independiente de las 4 secciones de Vista Lista (10 registros máx c/u).
  // Si QueryPageStore conserva páginas frescas para esa sección, las restaura con 0 lecturas.
  const lastHandledReloadSeqRef = useRef<number>(0);
  useEffect(() => {
    if (isControlled || !cleanComplexId || !isListVisible) return;
    const isExplicitRefresh = reloadSeq !== lastHandledReloadSeqRef.current;
    lastHandledReloadSeqRef.current = reloadSeq;

    void initializeSections(AGENDA_SECTION_KEYS, isExplicitRefresh);
  }, [isControlled, cleanComplexId, isListVisible, reloadSeq, initializeSections]);

  // 3. Sincronización granular ante invalidaciones locales (create/update/cancel/delete/pay)
  useEffect(() => {
    if (isControlled || !cleanComplexId || !isListVisible) return;
    return subscribeToBookingsCacheInvalidation(cleanComplexId, () => {
      void initializeSections(AGENDA_SECTION_KEYS, false);
    });
  }, [isControlled, cleanComplexId, isListVisible, initializeSections]);

  const loadMoreSection = useCallback(
    async (section: AgendaSectionKey) => {
      if (isControlled || !cleanComplexId || !isListVisible) return;
      const current = sectionSlicesRef.current[section];
      if (!current || !current.hasMore || current.isLoadingMore) return;

      const seq = ++sectionSeqRef.current[section];
      setSectionSlices((prev) => ({
        ...prev,
        [section]: {
          ...prev[section],
          isLoadingMore: true,
          error: null,
        },
      }));

      const nextState = await executeAgendaSectionStep({
        complexId: cleanComplexId,
        section,
        schedule: latestScheduleRef.current,
        todayYmd,
        nowMs: latestNowMsRef.current,
        prevState: current,
        reset: false,
        pageSize: listPageSize,
        users: latestUsersRef.current,
        adapter,
        isStale: () => !isMountedRef.current || sectionSeqRef.current[section] !== seq,
      });

      if (isMountedRef.current && sectionSeqRef.current[section] === seq) {
        setSectionSlices((prev) => ({
          ...prev,
          [section]: nextState
            ? { ...nextState, isLoadingMore: false }
            : { ...prev[section], isLoadingMore: false },
        }));
      }
    },
    [isControlled, cleanComplexId, isListVisible, todayYmd, listPageSize, scheduleSignature, adapter]
  );

  const retrySection = useCallback(
    async (section: AgendaSectionKey) => {
      if (isControlled || !cleanComplexId || !isListVisible) return;
      const current = sectionSlicesRef.current[section];
      if (current && current.pagesLoaded > 0 && current.cursor) {
        await loadMoreSection(section);
      } else {
        await initializeSections([section], true);
      }
    },
    [isControlled, cleanComplexId, isListVisible, loadMoreSection, initializeSections]
  );

  // Aliases de compatibilidad para firmas legacy de paginación
  const loadMorePastBookings = useCallback(async () => {
    await loadMoreSection('jugados');
  }, [loadMoreSection]);

  const loadMoreFutureBookings = useCallback(async () => {
    await loadMoreSection('proximos');
  }, [loadMoreSection]);

  const refresh = useCallback(() => {
    setReloadSeq((n) => n + 1);
  }, []);

  const calendarBookings = useMemo(() => {
    if (isControlled) return controlledBookings || [];
    if (!isCalendarVisible) return [];
    return calendarLiveBookings;
  }, [isControlled, controlledBookings, isCalendarVisible, calendarLiveBookings]);

  const listBookings = useMemo(() => {
    if (isControlled) return controlledBookings || [];
    if (!isListVisible) return [];

    const byId = new Map<string, Match>();
    for (const key of AGENDA_SECTION_KEYS) {
      for (const item of sectionSlices[key].items) {
        if (!item || item.id === undefined || item.id === null) continue;
        const id = String(item.id);
        if (!byId.has(id)) {
          byId.set(id, item);
        }
      }
    }
    return Array.from(byId.values());
  }, [isControlled, controlledBookings, isListVisible, sectionSlices]);

  const anySectionHasData = AGENDA_SECTION_KEYS.some(
    (k) => sectionSlices[k].items.length > 0
  );
  const allSectionsErrored = AGENDA_SECTION_KEYS.every(
    (k) => sectionSlices[k].status === 'error' && sectionSlices[k].error !== null
  );
  const listError = allSectionsErrored
    ? sectionSlices.proximos.error ||
      sectionSlices.en_juego.error ||
      sectionSlices.jugados.error ||
      sectionSlices.cancelados.error
    : null;

  const isLoadingList =
    !anySectionHasData &&
    AGENDA_SECTION_KEYS.some((k) => sectionSlices[k].status === 'loading');

  return {
    calendarBookings,
    listBookings,
    sectionSlices: isControlled ? createEmptyAgendaSectionsMap() : sectionSlices,
    calendarRange,
    listLiveRange: listWindow.liveRange,
    isLoadingCalendar: isControlled ? false : isLoadingCalendar,
    isLoadingList: isControlled ? false : isLoadingList,
    calendarError: isControlled ? null : calendarError,
    listError: isControlled ? null : listError,
    hasMorePast: isControlled ? false : sectionSlices.jugados.hasMore,
    hasMoreFuture: isControlled ? false : sectionSlices.proximos.hasMore,
    isLoadingMorePast: sectionSlices.jugados.isLoadingMore,
    isLoadingMoreFuture: sectionSlices.proximos.isLoadingMore,
    loadMoreSection,
    retrySection,
    loadMorePastBookings,
    loadMoreFutureBookings,
    refresh,
    calendarCoverage,
    excludesLegacyWithoutDate: true,
    legacyLimitationReason: LEGACY_DATE_LIMITATION_REASON,
  };
}
