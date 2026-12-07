export interface InFlightRunContext {
  /** Signal shared across active waiters; aborts only when ALL waiters abort. */
  signal: AbortSignal;
  hasActiveWaiters: () => boolean;
  getWaiterCount: () => number;
}

export interface RunDedupedOptions<T> {
  scope?: object;
  key: string;
  signal?: AbortSignal;
  forceNew?: boolean;
  abortMessage?: string;
  task: (context: InFlightRunContext) => Promise<T>;
}

interface ManagedInFlightEntry<T> {
  key: string;
  waiters: Set<symbol>;
  internalController: AbortController;
  sessionAbortController: AbortController;
  abortedByReset: boolean;
  resetAbortMessage: string;
  promise: Promise<T>;
}

const DEFAULT_INFLIGHT_SCOPE = {};

function createAbortError(message: string): Error {
  const err = new Error(message);
  err.name = 'AbortError';
  return err;
}

/**
 * Coordinador transversal de deduplicación y concurrencia en vuelo:
 * - Deduplica solicitudes equivalentes simultáneas por `(scope, key)`.
 * - Si un consumidor cancela su `AbortSignal`, rechaza únicamente la promesa de ese consumidor
 *   sin cancelar la operación compartida mientras queden otros consumidores activos esperando.
 * - Solo señala aborto interno cuando abandona el último consumidor (`waiters.size === 0`).
 * - Limpia la ranura en `finally` para que errores transitorios habiliten reintentos limpios.
 * - Permite abortar y desvincular todas las operaciones activas al cerrar o cambiar de sesión (`clearAll`).
 */
export class InFlightCoordinator {
  private readonly scopes = new WeakMap<object, Map<string, ManagedInFlightEntry<any>>>();
  private readonly activeEntries = new Set<{ scope: object; entry: ManagedInFlightEntry<any> }>();

  private getScopeMap(scope: object): Map<string, ManagedInFlightEntry<any>> {
    let map = this.scopes.get(scope);
    if (!map) {
      map = new Map<string, ManagedInFlightEntry<any>>();
      this.scopes.set(scope, map);
    }
    return map;
  }

  getActiveCount(scope?: object): number {
    if (!scope) {
      return this.activeEntries.size;
    }
    return this.scopes.get(scope)?.size ?? 0;
  }

  hasInFlight(key: string, scope: object = DEFAULT_INFLIGHT_SCOPE): boolean {
    return Boolean(this.scopes.get(scope)?.has(key));
  }

  /**
   * Aborta todas las operaciones actualmente en vuelo y limpia los mapas de deduplicación
   * para impedir que la nueva sesión herede promesas pendientes o resultados tardíos.
   */
  clearAll(abortMessage = 'Operación cancelada por cierre o cambio de sesión.'): number {
    const items = Array.from(this.activeEntries);
    for (const item of items) {
      const { scope, entry } = item;
      const scopeMap = this.scopes.get(scope);
      if (scopeMap?.get(entry.key) === entry) {
        scopeMap.delete(entry.key);
      }
      this.activeEntries.delete(item);

      entry.abortedByReset = true;
      entry.resetAbortMessage = abortMessage;
      entry.waiters.clear();

      if (!entry.internalController.signal.aborted) {
        entry.internalController.abort();
      }
      if (!entry.sessionAbortController.signal.aborted) {
        entry.sessionAbortController.abort();
      }
    }
    return items.length;
  }

  async run<T>(options: RunDedupedOptions<T>): Promise<T> {
    const {
      scope = DEFAULT_INFLIGHT_SCOPE,
      key,
      signal,
      forceNew = false,
      abortMessage = 'Operación cancelada.',
      task,
    } = options;

    if (signal?.aborted) {
      throw createAbortError(abortMessage);
    }

    const scopeMap = this.getScopeMap(scope);
    const waiterToken = Symbol('waiter');

    let entry = forceNew ? undefined : (scopeMap.get(key) as ManagedInFlightEntry<T> | undefined);
    if (!entry) {
      const internalController = new AbortController();
      const sessionAbortController = new AbortController();
      const waiters = new Set<symbol>([waiterToken]);

      const context: InFlightRunContext = {
        signal: internalController.signal,
        hasActiveWaiters: () => !localEntry.abortedByReset && waiters.size > 0,
        getWaiterCount: () => (localEntry.abortedByReset ? 0 : waiters.size),
      };

      const localEntry: ManagedInFlightEntry<T> = {
        key,
        waiters,
        internalController,
        sessionAbortController,
        abortedByReset: false,
        resetAbortMessage: 'Operación cancelada por cierre o cambio de sesión.',
        promise: null as any,
      };

      const trackedRecord = { scope, entry: localEntry };
      this.activeEntries.add(trackedRecord);

      const rawPromise = (async () => {
        try {
          return await task(context);
        } finally {
          this.activeEntries.delete(trackedRecord);
          const currentMap = this.scopes.get(scope);
          if (currentMap?.get(key) === localEntry) {
            currentMap.delete(key);
          }
        }
      })();
      // Evitar unhandled rejection si la tarea subyacente falla después de que clearAll() ya rechazó a todos los waiters
      rawPromise.catch(() => {});
      localEntry.promise = rawPromise;

      entry = localEntry;
      scopeMap.set(key, entry);
    } else {
      entry.waiters.add(waiterToken);
    }

    const targetEntry = entry;
    const releaseWaiter = () => {
      if (targetEntry.abortedByReset) return;
      targetEntry.waiters.delete(waiterToken);
      if (targetEntry.waiters.size === 0) {
        const currentMap = this.scopes.get(scope);
        if (currentMap?.get(key) === targetEntry) {
          currentMap.delete(key);
        }
        for (const item of Array.from(this.activeEntries)) {
          if (item.entry === targetEntry) {
            this.activeEntries.delete(item);
          }
        }
        if (!targetEntry.internalController.signal.aborted) {
          targetEntry.internalController.abort();
        }
      }
    };

    return new Promise<T>((resolve, reject) => {
      if (targetEntry.abortedByReset || targetEntry.sessionAbortController.signal.aborted) {
        reject(createAbortError(targetEntry.resetAbortMessage));
        return;
      }

      let settled = false;

      const cleanupListeners = () => {
        signal?.removeEventListener('abort', onCallerAbort);
        targetEntry.sessionAbortController.signal.removeEventListener('abort', onSessionAbort);
      };

      const onCallerAbort = () => {
        if (settled) return;
        settled = true;
        cleanupListeners();
        releaseWaiter();
        reject(createAbortError(abortMessage));
      };

      const onSessionAbort = () => {
        if (settled) return;
        settled = true;
        cleanupListeners();
        reject(createAbortError(targetEntry.resetAbortMessage));
      };

      signal?.addEventListener('abort', onCallerAbort, { once: true });
      targetEntry.sessionAbortController.signal.addEventListener('abort', onSessionAbort, {
        once: true,
      });

      targetEntry.promise.then(
        (value) => {
          if (settled) return;
          settled = true;
          cleanupListeners();
          if (targetEntry.abortedByReset) {
            reject(createAbortError(targetEntry.resetAbortMessage));
            return;
          }
          releaseWaiter();
          resolve(value);
        },
        (err) => {
          if (settled) return;
          settled = true;
          cleanupListeners();
          if (targetEntry.abortedByReset) {
            reject(createAbortError(targetEntry.resetAbortMessage));
            return;
          }
          releaseWaiter();
          reject(err);
        }
      );
    });
  }
}

export const sharedInFlightCoordinator = new InFlightCoordinator();
