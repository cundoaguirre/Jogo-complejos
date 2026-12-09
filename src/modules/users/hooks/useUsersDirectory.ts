import { useCallback, useEffect, useRef, useState } from 'react';
import { getUsersNavState, setUsersNavState } from '../../../shared/data';
import type { TemporalContext } from '../../../shared/temporal';
import { fetchUsersDirectoryPage } from '../data/usersDirectoryRepository';
import { subscribeToUsersCacheInvalidation } from '../data/usersSharedCache';
import {
  DEFAULT_USERS_PAGE_SIZE,
  type UserDirectoryListItem,
  type UsersCountFilter,
  type UsersDaysInactiveFilter,
  type UsersDirectoryPageCursor,
  type UsersDirectoryQueryAdapter,
} from '../types/users.types';

export interface UseUsersDirectoryParams {
  complexId: string;
  temporalContext?: TemporalContext;
  pageSize?: number;
  searchDebounceMs?: number;
  enabled?: boolean;
  adapter?: UsersDirectoryQueryAdapter;
}

export interface UseUsersDirectoryResult {
  items: UserDirectoryListItem[];
  search: string;
  setSearch: (nextSearch: string) => void;
  reservasFilter: UsersCountFilter;
  setReservasFilter: (next: UsersCountFilter) => void;
  juegosFilter: UsersCountFilter;
  setJuegosFilter: (next: UsersCountFilter) => void;
  diasFilter: UsersDaysInactiveFilter;
  setDiasFilter: (next: UsersDaysInactiveFilter) => void;
  loading: boolean;
  loadingMore: boolean;
  hasMore: boolean;
  error: { message: string } | null;
  loadMore: () => Promise<void>;
  retry: () => void;
}

function mergeUniqueDirectoryItems(
  existing: UserDirectoryListItem[],
  incoming: UserDirectoryListItem[]
): UserDirectoryListItem[] {
  const seen = new Set(existing.map((i) => i.id));
  const out = [...existing];
  for (const item of incoming) {
    if (!item || seen.has(item.id)) continue;
    seen.add(item.id);
    out.push(item);
  }
  return out;
}

export function useUsersDirectory(params: UseUsersDirectoryParams): UseUsersDirectoryResult {
  const cleanComplexId = String(params.complexId || '').trim();
  const pageSize = params.pageSize ?? DEFAULT_USERS_PAGE_SIZE;
  const searchDebounceMs = params.searchDebounceMs ?? 200;
  const enabled = params.enabled !== false && Boolean(cleanComplexId);

  const initialNav = cleanComplexId ? getUsersNavState(cleanComplexId) : null;

  const [search, setSearchState] = useState<string>(initialNav?.search ?? '');
  const [debouncedSearch, setDebouncedSearch] = useState<string>(initialNav?.search ?? '');
  const [reservasFilter, setReservasFilterState] = useState<UsersCountFilter>(
    initialNav?.reservasFilter ?? 'total'
  );
  const [juegosFilter, setJuegosFilterState] = useState<UsersCountFilter>(
    initialNav?.juegosFilter ?? 'total'
  );
  const [diasFilter, setDiasFilterState] = useState<UsersDaysInactiveFilter>(
    initialNav?.diasFilter ?? 'total'
  );

  const [items, setItems] = useState<UserDirectoryListItem[]>([]);
  const [loading, setLoading] = useState<boolean>(enabled);
  const [loadingMore, setLoadingMore] = useState<boolean>(false);
  const [hasMore, setHasMore] = useState<boolean>(false);
  const [error, setError] = useState<{ message: string } | null>(null);

  const nextCursorRef = useRef<UsersDirectoryPageCursor | null>(null);
  const requestIdRef = useRef(0);
  const abortControllerRef = useRef<AbortController | null>(null);
  const loadingMoreRef = useRef(false);
  const activeComplexRef = useRef(cleanComplexId);

  const latestFiltersRef = useRef({
    search: debouncedSearch,
    reservasFilter,
    juegosFilter,
    diasFilter,
  });

  useEffect(() => {
    if (activeComplexRef.current === cleanComplexId) return;
    activeComplexRef.current = cleanComplexId;
    const nav = cleanComplexId ? getUsersNavState(cleanComplexId) : null;
    const nextSearch = nav?.search ?? '';
    const nextRes = nav?.reservasFilter ?? 'total';
    const nextJue = nav?.juegosFilter ?? 'total';
    const nextDias = nav?.diasFilter ?? 'total';

    setSearchState(nextSearch);
    setDebouncedSearch(nextSearch);
    setReservasFilterState(nextRes);
    setJuegosFilterState(nextJue);
    setDiasFilterState(nextDias);
    latestFiltersRef.current = {
      search: nextSearch,
      reservasFilter: nextRes,
      juegosFilter: nextJue,
      diasFilter: nextDias,
    };
    setItems([]);
    nextCursorRef.current = null;
    setHasMore(false);
    setError(null);
  }, [cleanComplexId]);

  useEffect(() => {
    if (search === debouncedSearch) return;
    if (searchDebounceMs <= 0) {
      setDebouncedSearch(search);
      return;
    }
    const timer = setTimeout(() => {
      setDebouncedSearch(search);
    }, searchDebounceMs);
    return () => clearTimeout(timer);
  }, [search, debouncedSearch, searchDebounceMs]);

  const loadFirstPage = useCallback(
    async (
      filters: {
        search: string;
        reservasFilter: UsersCountFilter;
        juegosFilter: UsersCountFilter;
        diasFilter: UsersDaysInactiveFilter;
      },
      forceRefresh = false
    ) => {
      if (!enabled || !cleanComplexId) {
        setLoading(false);
        return;
      }

      if (abortControllerRef.current) {
        abortControllerRef.current.abort();
      }
      const controller = new AbortController();
      abortControllerRef.current = controller;
      const reqId = ++requestIdRef.current;

      loadingMoreRef.current = false;
      nextCursorRef.current = null;
      setHasMore(false);
      setLoadingMore(false);
      setLoading(true);
      setError(null);

      try {
        const result = await fetchUsersDirectoryPage({
          complexId: cleanComplexId,
          search: filters.search,
          reservasFilter: filters.reservasFilter,
          juegosFilter: filters.juegosFilter,
          diasFilter: filters.diasFilter,
          pageSize,
          cursor: null,
          temporalContext: params.temporalContext,
          forceRefresh,
          signal: controller.signal,
          adapter: params.adapter,
        });

        if (controller.signal.aborted || requestIdRef.current !== reqId) return;

        setItems(result.items);
        nextCursorRef.current = result.nextCursor;
        setHasMore(result.hasMore);
        setLoading(false);
      } catch (err: any) {
        if (controller.signal.aborted || err?.name === 'AbortError' || requestIdRef.current !== reqId) {
          return;
        }
        console.error('[useUsersDirectory] Error cargando usuarios:', err);
        setError({
          message: err?.message || 'No se pudo cargar el listado de usuarios.',
        });
        setLoading(false);
      }
    },
    [enabled, cleanComplexId, pageSize, params.temporalContext, params.adapter]
  );

  useEffect(() => {
    const nextFilters = {
      search: debouncedSearch,
      reservasFilter,
      juegosFilter,
      diasFilter,
    };
    latestFiltersRef.current = nextFilters;
    nextCursorRef.current = null;
    setHasMore(false);
    loadFirstPage(nextFilters, false);

    return () => {
      abortControllerRef.current?.abort();
    };
  }, [debouncedSearch, reservasFilter, juegosFilter, diasFilter, loadFirstPage]);

  useEffect(() => {
    if (!enabled || !cleanComplexId) return;
    return subscribeToUsersCacheInvalidation(cleanComplexId, (event) => {
      if (event.affectsDirectory) {
        loadFirstPage(latestFiltersRef.current, true);
      }
    });
  }, [enabled, cleanComplexId, loadFirstPage]);

  const loadMore = useCallback(async () => {
    if (!enabled || !cleanComplexId) return;
    if (loading || loadingMoreRef.current || !hasMore || !nextCursorRef.current) return;

    const controller = new AbortController();
    abortControllerRef.current = controller;
    const reqId = ++requestIdRef.current;

    loadingMoreRef.current = true;
    setLoadingMore(true);
    setError(null);

    try {
      const filters = latestFiltersRef.current;
      const result = await fetchUsersDirectoryPage({
        complexId: cleanComplexId,
        search: filters.search,
        reservasFilter: filters.reservasFilter,
        juegosFilter: filters.juegosFilter,
        diasFilter: filters.diasFilter,
        pageSize,
        cursor: nextCursorRef.current,
        temporalContext: params.temporalContext,
        signal: controller.signal,
        adapter: params.adapter,
      });

      if (controller.signal.aborted || requestIdRef.current !== reqId) return;

      setItems((prev) => mergeUniqueDirectoryItems(prev, result.items));
      nextCursorRef.current = result.nextCursor;
      setHasMore(result.hasMore);
    } catch (err: any) {
      if (controller.signal.aborted || err?.name === 'AbortError' || requestIdRef.current !== reqId) {
        return;
      }
      console.error('[useUsersDirectory] Error cargando más usuarios:', err);
      setError({
        message: err?.message || 'No se pudieron cargar más usuarios.',
      });
    } finally {
      if (requestIdRef.current === reqId) {
        loadingMoreRef.current = false;
        setLoadingMore(false);
      }
    }
  }, [enabled, cleanComplexId, loading, hasMore, pageSize, params.temporalContext, params.adapter]);

  const setSearch = useCallback(
    (nextSearch: string) => {
      setSearchState(nextSearch);
      if (cleanComplexId) {
        setUsersNavState(cleanComplexId, { search: nextSearch });
      }
    },
    [cleanComplexId]
  );

  const setReservasFilter = useCallback(
    (next: UsersCountFilter) => {
      setReservasFilterState(next);
      if (cleanComplexId) {
        setUsersNavState(cleanComplexId, { reservasFilter: next });
      }
    },
    [cleanComplexId]
  );

  const setJuegosFilter = useCallback(
    (next: UsersCountFilter) => {
      setJuegosFilterState(next);
      if (cleanComplexId) {
        setUsersNavState(cleanComplexId, { juegosFilter: next });
      }
    },
    [cleanComplexId]
  );

  const setDiasFilter = useCallback(
    (next: UsersDaysInactiveFilter) => {
      setDiasFilterState(next);
      if (cleanComplexId) {
        setUsersNavState(cleanComplexId, { diasFilter: next });
      }
    },
    [cleanComplexId]
  );

  const retry = useCallback(() => {
    loadFirstPage(latestFiltersRef.current, true);
  }, [loadFirstPage]);

  return {
    items,
    search,
    setSearch,
    reservasFilter,
    setReservasFilter,
    juegosFilter,
    setJuegosFilter,
    diasFilter,
    setDiasFilter,
    loading,
    loadingMore,
    hasMore,
    error,
    loadMore,
    retry,
  };
}
