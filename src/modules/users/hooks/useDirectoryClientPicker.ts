import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  fetchClientById,
  getCachedClientById,
  isClientAccessibleToComplex,
  isSyntheticClientId,
  subscribeToClientsCacheInvalidation,
  type ClientQueryAdapter,
} from '../../../lib/clients';
import { isUserHiddenForComplex } from '../../../lib/crmActivityIndex';
import type { TemporalContext } from '../../../shared/temporal';
import type { User } from '../../../types';
import { fetchUsersDirectoryPage } from '../data/usersDirectoryRepository';
import { subscribeToUsersCacheInvalidation } from '../data/usersSharedCache';
import type {
  UserDirectoryListItem,
  UsersDirectoryPageCursor,
  UsersDirectoryQueryAdapter,
} from '../types/users.types';

export interface UseDirectoryClientPickerParams {
  complexId: string;
  enabled?: boolean;
  pageSize?: number;
  onlyRegistered?: boolean;
  debounceMs?: number;
  freshnessTtlMs?: number;
  temporalContext?: TemporalContext;
  adapter?: UsersDirectoryQueryAdapter;
  clientLookupAdapter?: ClientQueryAdapter;
}

export interface VerifySelectedClientForCreditResult {
  ok: boolean;
  client: User | null;
  reason?:
    | 'missing_complex'
    | 'missing_local_client'
    | 'hidden_or_inactive'
    | 'cross_complex_blocked'
    | 'verification_failed';
  message?: string;
}

export interface UseDirectoryClientPickerResult {
  clients: User[];
  items: UserDirectoryListItem[];
  search: string;
  setSearch: (next: string) => void;
  loading: boolean;
  loadingMore: boolean;
  hasMore: boolean;
  error: { message: string } | null;
  loadMore: () => Promise<void>;
  retry: () => void;
  verifySelectedClientForCredit: (
    clientId: string | null | undefined,
    overrideAdapter?: ClientQueryAdapter
  ) => Promise<VerifySelectedClientForCreditResult>;
}

function mapDirectoryItemToPickerClient(
  item: UserDirectoryListItem,
  complexId: string
): User {
  const canonicalClientId =
    item.kind === 'registered' && item.clientId ? String(item.clientId) : String(item.id);
  const cachedClient =
    item.kind === 'registered' && item.clientId && complexId
      ? getCachedClientById(complexId, canonicalClientId, { allowStale: true })
      : null;

  const baseUser: User = {
    ...(item.userForModal || {}),
    id: canonicalClientId,
    complexId: item.complexId || complexId,
    name: cachedClient?.name || item.name || item.userForModal?.name || 'Cliente',
    phone: cachedClient?.phone ?? item.phone ?? item.userForModal?.phone ?? '',
    email: cachedClient?.email ?? item.email ?? item.userForModal?.email ?? '',
    canonicalId: item.canonicalId || cachedClient?.canonicalId || item.userForModal?.canonicalId,
    totalBookings: item.reservas,
    debt:
      typeof cachedClient?.debt === 'number'
        ? cachedClient.debt
        : Number(item.userForModal?.debt || 0),
    status: (cachedClient?.status as any) || item.rawDoc?.status || 'activo',
    isDerived: item.kind !== 'registered',
    kind: item.kind,
    clientId: item.clientId,
  } as User;

  return baseUser;
}

function mergeUniquePickerItems(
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

export function useDirectoryClientPicker(
  params: UseDirectoryClientPickerParams
): UseDirectoryClientPickerResult {
  const cleanComplexId = String(params.complexId || '').trim();
  const enabled = Boolean(params.enabled) && Boolean(cleanComplexId);
  const pageSize = Math.max(1, Math.min(50, Number(params.pageSize ?? 20)));
  const onlyRegistered = params.onlyRegistered !== false;
  const debounceMs = params.debounceMs ?? 200;

  const [search, setSearchState] = useState<string>('');
  const [debouncedSearch, setDebouncedSearch] = useState<string>('');
  const [items, setItems] = useState<UserDirectoryListItem[]>([]);
  const [loading, setLoading] = useState<boolean>(false);
  const [loadingMore, setLoadingMore] = useState<boolean>(false);
  const [hasMore, setHasMore] = useState<boolean>(false);
  const [error, setError] = useState<{ message: string } | null>(null);

  const nextCursorRef = useRef<UsersDirectoryPageCursor | null>(null);
  const requestIdRef = useRef<number>(0);
  const abortControllerRef = useRef<AbortController | null>(null);
  const loadingMoreRef = useRef<boolean>(false);
  const activeComplexRef = useRef<string>(cleanComplexId);
  const latestSearchRef = useRef<string>(debouncedSearch);
  const enabledRef = useRef<boolean>(enabled);
  enabledRef.current = enabled;

  useEffect(() => {
    if (activeComplexRef.current === cleanComplexId) return;
    activeComplexRef.current = cleanComplexId;
    if (abortControllerRef.current) {
      abortControllerRef.current.abort();
      abortControllerRef.current = null;
    }
    setSearchState('');
    setDebouncedSearch('');
    latestSearchRef.current = '';
    setItems([]);
    nextCursorRef.current = null;
    setHasMore(false);
    setLoading(false);
    setLoadingMore(false);
    setError(null);
  }, [cleanComplexId]);

  useEffect(() => {
    if (search === debouncedSearch) return;
    if (debounceMs <= 0) {
      setDebouncedSearch(search);
      return;
    }
    const timer = setTimeout(() => {
      setDebouncedSearch(search);
    }, debounceMs);
    return () => clearTimeout(timer);
  }, [search, debouncedSearch, debounceMs]);

  const loadFirstPage = useCallback(
    async (searchTerm: string, forceRefresh = false) => {
      if (!enabledRef.current || !cleanComplexId) {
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
        const res = await fetchUsersDirectoryPage({
          complexId: cleanComplexId,
          search: searchTerm,
          onlyRegistered,
          pageSize,
          cursor: null,
          temporalContext: params.temporalContext,
          freshnessTtlMs: params.freshnessTtlMs,
          forceRefresh,
          signal: controller.signal,
          adapter: params.adapter,
        });

        if (controller.signal.aborted || requestIdRef.current !== reqId) return;

        setItems(res.items);
        nextCursorRef.current = res.nextCursor;
        setHasMore(res.hasMore);
        setLoading(false);
      } catch (err: any) {
        if (
          controller.signal.aborted ||
          err?.name === 'AbortError' ||
          requestIdRef.current !== reqId
        ) {
          return;
        }
        setError({
          message: err?.message || 'No se pudieron cargar los clientes.',
        });
        setLoading(false);
      }
    },
    [
      cleanComplexId,
      onlyRegistered,
      pageSize,
      params.temporalContext,
      params.freshnessTtlMs,
      params.adapter,
    ]
  );

  useEffect(() => {
    latestSearchRef.current = debouncedSearch;
    if (!enabled || !cleanComplexId) {
      if (abortControllerRef.current) {
        abortControllerRef.current.abort();
        abortControllerRef.current = null;
      }
      setLoading(false);
      setLoadingMore(false);
      return;
    }

    void loadFirstPage(debouncedSearch, false);

    return () => {
      if (abortControllerRef.current) {
        abortControllerRef.current.abort();
        abortControllerRef.current = null;
      }
    };
  }, [enabled, cleanComplexId, debouncedSearch, loadFirstPage]);

  useEffect(() => {
    if (!cleanComplexId) return;
    const unsubUsers = subscribeToUsersCacheInvalidation(cleanComplexId, () => {
      if (enabledRef.current) {
        void loadFirstPage(latestSearchRef.current, true);
      }
    });
    const unsubClients = subscribeToClientsCacheInvalidation(cleanComplexId, () => {
      if (enabledRef.current) {
        void loadFirstPage(latestSearchRef.current, true);
      }
    });
    return () => {
      unsubUsers();
      unsubClients();
    };
  }, [cleanComplexId, loadFirstPage]);

  const loadMore = useCallback(async () => {
    if (
      !enabledRef.current ||
      !cleanComplexId ||
      loading ||
      loadingMoreRef.current ||
      !hasMore ||
      !nextCursorRef.current
    ) {
      return;
    }

    loadingMoreRef.current = true;
    setLoadingMore(true);
    setError(null);
    const reqId = requestIdRef.current;

    try {
      const res = await fetchUsersDirectoryPage({
        complexId: cleanComplexId,
        search: latestSearchRef.current,
        onlyRegistered,
        pageSize,
        cursor: nextCursorRef.current,
        temporalContext: params.temporalContext,
        freshnessTtlMs: params.freshnessTtlMs,
        signal: abortControllerRef.current?.signal,
        adapter: params.adapter,
      });

      if (requestIdRef.current !== reqId) return;

      setItems((prev) => mergeUniquePickerItems(prev, res.items));
      nextCursorRef.current = res.nextCursor;
      setHasMore(res.hasMore);
    } catch (err: any) {
      if (err?.name === 'AbortError' || requestIdRef.current !== reqId) return;
      setError({
        message: err?.message || 'No se pudieron cargar más clientes.',
      });
    } finally {
      if (requestIdRef.current === reqId) {
        loadingMoreRef.current = false;
        setLoadingMore(false);
      }
    }
  }, [
    cleanComplexId,
    loading,
    hasMore,
    onlyRegistered,
    pageSize,
    params.temporalContext,
    params.freshnessTtlMs,
    params.adapter,
  ]);

  const retry = useCallback(() => {
    if (!enabledRef.current || !cleanComplexId) return;
    void loadFirstPage(latestSearchRef.current, true);
  }, [cleanComplexId, loadFirstPage]);

  const setSearch = useCallback((next: string) => {
    setSearchState(String(next ?? ''));
  }, []);

  const verifySelectedClientForCredit = useCallback(
    async (
      clientId: string | null | undefined,
      overrideAdapter?: ClientQueryAdapter
    ): Promise<VerifySelectedClientForCreditResult> => {
      if (!cleanComplexId) {
        return {
          ok: false,
          client: null,
          reason: 'missing_complex',
          message: 'No hay un complejo activo para validar el cliente.',
        };
      }
      const cleanId = String(clientId ?? '').trim();
      if (!cleanId || isSyntheticClientId(cleanId)) {
        return {
          ok: false,
          client: null,
          reason: 'missing_local_client',
          message:
            'El cliente seleccionado no tiene una ficha comercial local registrada en este complejo para ventas en cuenta corriente.',
        };
      }

      try {
        const res = await fetchClientById({
          complexId: cleanComplexId,
          clientId: cleanId,
          allowHidden: false,
          freshnessTtlMs: params.freshnessTtlMs,
          adapter: overrideAdapter ?? params.clientLookupAdapter,
        });

        if (res.accessDeniedByTenant) {
          return {
            ok: false,
            client: null,
            reason: 'cross_complex_blocked',
            message: 'La ficha del cliente pertenece a otro complejo.',
          };
        }

        if (!res.found || !res.client || res.hiddenForComplex) {
          return {
            ok: false,
            client: null,
            reason: res.hiddenForComplex ? 'hidden_or_inactive' : 'missing_local_client',
            message:
              'La ficha local del cliente no existe o fue deshabilitada en este complejo. Registrá el cliente antes de imputar deuda en cuenta corriente.',
          };
        }

        if (
          !isClientAccessibleToComplex(res.client, cleanComplexId) ||
          isUserHiddenForComplex(res.client, cleanComplexId)
        ) {
          return {
            ok: false,
            client: null,
            reason: 'hidden_or_inactive',
            message: 'El cliente no está activo para operar en cuenta corriente en este complejo.',
          };
        }

        return {
          ok: true,
          client: res.client as User,
        };
      } catch (err: any) {
        return {
          ok: false,
          client: null,
          reason: 'verification_failed',
          message: err?.message || 'No se pudo verificar la ficha local del cliente.',
        };
      }
    },
    [cleanComplexId, params.freshnessTtlMs, params.clientLookupAdapter]
  );

  const clients = useMemo(
    () => items.map((item) => mapDirectoryItemToPickerClient(item, cleanComplexId)),
    [items, cleanComplexId]
  );

  return {
    clients,
    items,
    search,
    setSearch,
    loading,
    loadingMore,
    hasMore,
    error,
    loadMore,
    retry,
    verifySelectedClientForCredit,
  };
}
