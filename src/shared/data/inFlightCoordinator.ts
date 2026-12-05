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
 */
export class InFlightCoordinator {
  private readonly scopes = new WeakMap<object, Map<string, ManagedInFlightEntry<any>>>();

  private getScopeMap(scope: object): Map<string, ManagedInFlightEntry<any>> {
    let map = this.scopes.get(scope);
    if (!map) {
      map = new Map<string, ManagedInFlightEntry<any>>();
      this.scopes.set(scope, map);
    }
    return map;
  }

  getActiveCount(scope: object = DEFAULT_INFLIGHT_SCOPE): number {
    return this.scopes.get(scope)?.size ?? 0;
  }

  hasInFlight(key: string, scope: object = DEFAULT_INFLIGHT_SCOPE): boolean {
    return Boolean(this.scopes.get(scope)?.has(key));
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
      const waiters = new Set<symbol>([waiterToken]);

      const context: InFlightRunContext = {
        signal: internalController.signal,
        hasActiveWaiters: () => waiters.size > 0,
        getWaiterCount: () => waiters.size,
      };

      const localEntry: ManagedInFlightEntry<T> = {
        key,
        waiters,
        internalController,
        promise: null as any,
      };

      localEntry.promise = (async () => {
        try {
          return await task(context);
        } finally {
          const currentMap = this.scopes.get(scope);
          if (currentMap?.get(key) === localEntry) {
            currentMap.delete(key);
          }
        }
      })();

      entry = localEntry;
      scopeMap.set(key, entry);
    } else {
      entry.waiters.add(waiterToken);
    }

    const releaseWaiter = () => {
      if (!entry) return;
      entry.waiters.delete(waiterToken);
      if (entry.waiters.size === 0) {
        const currentMap = this.scopes.get(scope);
        if (currentMap?.get(key) === entry) {
          currentMap.delete(key);
        }
        if (!entry.internalController.signal.aborted) {
          entry.internalController.abort();
        }
      }
    };

    if (!signal) {
      try {
        return await entry.promise;
      } finally {
        releaseWaiter();
      }
    }

    return new Promise<T>((resolve, reject) => {
      let settled = false;

      const onAbort = () => {
        if (settled) return;
        settled = true;
        releaseWaiter();
        reject(createAbortError(abortMessage));
      };

      signal.addEventListener('abort', onAbort, { once: true });

      entry!.promise.then(
        (value) => {
          if (settled) return;
          settled = true;
          signal.removeEventListener('abort', onAbort);
          entry!.waiters.delete(waiterToken);
          resolve(value);
        },
        (err) => {
          if (settled) return;
          settled = true;
          signal.removeEventListener('abort', onAbort);
          entry!.waiters.delete(waiterToken);
          reject(err);
        }
      );
    });
  }
}

export const sharedInFlightCoordinator = new InFlightCoordinator();
