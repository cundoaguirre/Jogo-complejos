import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  getSessionGeneration,
  isSessionGenerationCurrent,
  sharedEntityStore,
} from '../../shared/data';
import type { User } from '../../types';
import { fetchFullComplexClients } from './clientQueries';
import {
  getHiddenClientsForComplexFromCache,
  isClientsScopeCompleteInMemory,
  listCachedClientsForComplex,
  subscribeToClientsCacheInvalidation,
} from './clientQueryCache';
import {
  DEFAULT_CLIENT_CACHE_TTL_MS,
  DEFAULT_CLIENT_PAGE_SIZE,
  type ClientQueryAdapter,
  type ClientQueryError,
} from './clientQueryTypes';

export type UseComplexClientsMode = 'full' | 'cached_only';

export interface UseComplexClientsParams {
  complexId?: string;
  enabled?: boolean;
  mode?: UseComplexClientsMode;
  includeHidden?: boolean;
  pageSize?: number;
  freshnessTtlMs?: number;
  adapter?: ClientQueryAdapter;
}

export interface UseComplexClientsResult {
  clients: User[];
  hiddenClients: User[];
  hasLoaded: boolean;
  isLoading: boolean;
  fromCache: boolean;
  error: ClientQueryError | Error | null;
  retry: () => void;
  refresh: (force?: boolean) => void;
}

interface ComplexClientsHookState {
  scopedComplexId: string;
  clients: User[];
  hiddenClients: User[];
  hasLoaded: boolean;
  fromCache: boolean;
}

function readCachedClientsSnapshot(
  complexId: string,
  options: { includeHidden: boolean; freshnessTtlMs: number }
): ComplexClientsHookState {
  const targetId = String(complexId || '').trim();
  if (!targetId) {
    return {
      scopedComplexId: '',
      clients: [],
      hiddenClients: [],
      hasLoaded: false,
      fromCache: false,
    };
  }

  const clients = listCachedClientsForComplex(targetId, {
    includeHidden: options.includeHidden,
    allowStale: true,
    freshnessTtlMs: options.freshnessTtlMs,
  }) as User[];
  const hiddenClients = getHiddenClientsForComplexFromCache(targetId) as User[];
  const complete = isClientsScopeCompleteInMemory(targetId, {
    includeHidden: options.includeHidden,
    freshnessTtlMs: options.freshnessTtlMs,
  });

  return {
    scopedComplexId: targetId,
    clients,
    hiddenClients,
    hasLoaded: complete,
    fromCache: complete,
  };
}

/**
 * Hook transversal compartido de lectura y sincronización de clientes (`/users`).
 * - Única vía compartida para lectura de clientes por complejo; evita suscripciones globales locales.
 * - Reutiliza `sharedEntityStore`, `sharedQueryPageStore` y `sharedInFlightCoordinator`
 *   vía `fetchFullComplexClients` para deduplicar lecturas entre pestañas y modales.
 * - En `mode: 'cached_only'` nunca dispara lecturas a Firestore (0 lecturas en arranque);
 *   solo refleja en vivo lo que exista en `sharedEntityStore` para la sede activa.
 */
export function useComplexClients({
  complexId = '',
  enabled = true,
  mode = 'full',
  includeHidden = false,
  pageSize = DEFAULT_CLIENT_PAGE_SIZE,
  freshnessTtlMs = DEFAULT_CLIENT_CACHE_TTL_MS,
  adapter,
}: UseComplexClientsParams): UseComplexClientsResult {
  const targetId = String(complexId || '').trim();

  const [state, setState] = useState<ComplexClientsHookState>(() =>
    readCachedClientsSnapshot(targetId, { includeHidden, freshnessTtlMs })
  );
  const [isLoading, setIsLoading] = useState<boolean>(false);
  const [error, setError] = useState<ClientQueryError | Error | null>(null);
  const [reloadNonce, setReloadNonce] = useState<number>(0);

  const requestIdRef = useRef<number>(0);
  const prevComplexIdRef = useRef<string>(targetId);
  const pendingForceRefreshRef = useRef<boolean>(false);
  const enabledRef = useRef<boolean>(enabled);
  enabledRef.current = enabled;
  const modeRef = useRef<UseComplexClientsMode>(mode);
  modeRef.current = mode;
  const syncScheduledRef = useRef<boolean>(false);
  const mountedRef = useRef<boolean>(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const syncFromEntityStore = useCallback(() => {
    if (!mountedRef.current) return;
    if (!targetId) {
      setState(readCachedClientsSnapshot('', { includeHidden, freshnessTtlMs }));
      return;
    }
    const nextSnap = readCachedClientsSnapshot(targetId, { includeHidden, freshnessTtlMs });
    setState((prev) => {
      if (prev.scopedComplexId !== targetId) {
        return nextSnap;
      }
      return {
        ...nextSnap,
        hasLoaded: prev.hasLoaded || nextSnap.hasLoaded,
      };
    });
  }, [targetId, includeHidden, freshnessTtlMs]);

  const scheduleSyncFromEntityStore = useCallback(() => {
    if (syncScheduledRef.current) return;
    syncScheduledRef.current = true;
    queueMicrotask(() => {
      syncScheduledRef.current = false;
      syncFromEntityStore();
    });
  }, [syncFromEntityStore]);

  const refresh = useCallback((force = false) => {
    if (force) {
      pendingForceRefreshRef.current = true;
    }
    setReloadNonce((prev) => prev + 1);
  }, []);

  const retry = useCallback(() => {
    setError(null);
    pendingForceRefreshRef.current = true;
    setReloadNonce((prev) => prev + 1);
  }, []);

  // Reaccionar a invalidaciones, parches de deuda/métricas y mutaciones en EntityStore
  useEffect(() => {
    if (!targetId) return;

    const unsubInvalidation = subscribeToClientsCacheInvalidation(targetId, (event) => {
      if (event?.isPatchOnly) {
        syncFromEntityStore();
        return;
      }
      syncFromEntityStore();
      if (enabledRef.current && modeRef.current === 'full') {
        refresh(false);
      }
    });

    const unsubUpsert = sharedEntityStore.onEntityUpserted((event) => {
      if (event.complexId === targetId && event.collection === 'clients') {
        scheduleSyncFromEntityStore();
      }
    });

    const unsubDelete = sharedEntityStore.onEntityDeleted((event) => {
      if (event.complexId === targetId && event.collection === 'clients') {
        scheduleSyncFromEntityStore();
      }
    });

    return () => {
      unsubInvalidation();
      unsubUpsert();
      unsubDelete();
    };
  }, [targetId, refresh, syncFromEntityStore, scheduleSyncFromEntityStore]);

  useEffect(() => {
    const requestId = ++requestIdRef.current;
    const startSessionGen = getSessionGeneration();

    if (prevComplexIdRef.current !== targetId) {
      prevComplexIdRef.current = targetId;
      pendingForceRefreshRef.current = false;
      setState(readCachedClientsSnapshot(targetId, { includeHidden, freshnessTtlMs }));
      setError(null);
    }

    if (!targetId) {
      setState(readCachedClientsSnapshot('', { includeHidden, freshnessTtlMs }));
      setIsLoading(false);
      setError(null);
      return;
    }

    // Siempre reflejar caché existente en EntityStore sin lecturas extra
    const warmSnap = readCachedClientsSnapshot(targetId, { includeHidden, freshnessTtlMs });
    if (warmSnap.clients.length > 0 || warmSnap.hiddenClients.length > 0 || warmSnap.hasLoaded) {
      setState((prev) =>
        prev.scopedComplexId === targetId
          ? { ...warmSnap, hasLoaded: prev.hasLoaded || warmSnap.hasLoaded }
          : warmSnap
      );
    }

    if (!enabled || mode === 'cached_only') {
      setIsLoading(false);
      return;
    }

    const forceRefresh = pendingForceRefreshRef.current;
    pendingForceRefreshRef.current = false;

    const controller = new AbortController();
    setIsLoading(!warmSnap.hasLoaded || forceRefresh);
    setError(null);

    const run = async () => {
      try {
        const res = await fetchFullComplexClients({
          complexId: targetId,
          pageSize,
          includeHidden,
          forceRefresh,
          freshnessTtlMs,
          signal: controller.signal,
          adapter,
        });

        if (
          controller.signal.aborted ||
          requestIdRef.current !== requestId ||
          !isSessionGenerationCurrent(startSessionGen)
        ) {
          return;
        }

        const latestHidden = getHiddenClientsForComplexFromCache(targetId) as User[];
        setState({
          scopedComplexId: targetId,
          clients: res.clients as User[],
          hiddenClients: latestHidden,
          hasLoaded: true,
          fromCache: res.fromCache,
        });
        setError(null);
      } catch (err: any) {
        if (
          controller.signal.aborted ||
          err?.name === 'AbortError' ||
          err?.code === 'query-aborted' ||
          requestIdRef.current !== requestId ||
          !isSessionGenerationCurrent(startSessionGen)
        ) {
          return;
        }
        console.warn('[Clients] Error cargando clientes compartidos:', err);
        setError(err instanceof Error ? err : new Error(String(err || 'Error cargando clientes')));
      } finally {
        if (
          !controller.signal.aborted &&
          requestIdRef.current === requestId &&
          isSessionGenerationCurrent(startSessionGen)
        ) {
          setIsLoading(false);
        }
      }
    };

    void run();

    return () => {
      controller.abort();
    };
  }, [targetId, enabled, mode, includeHidden, pageSize, freshnessTtlMs, reloadNonce, adapter]);

  const clients = useMemo(
    () => (state.scopedComplexId === targetId ? state.clients : []),
    [state.scopedComplexId, state.clients, targetId]
  );

  const hiddenClients = useMemo(
    () => (state.scopedComplexId === targetId ? state.hiddenClients : []),
    [state.scopedComplexId, state.hiddenClients, targetId]
  );

  const hasLoaded = state.scopedComplexId === targetId && state.hasLoaded;
  const fromCache = state.scopedComplexId === targetId && state.fromCache;

  return {
    clients,
    hiddenClients,
    hasLoaded,
    isLoading,
    fromCache,
    error,
    retry,
    refresh,
  };
}
