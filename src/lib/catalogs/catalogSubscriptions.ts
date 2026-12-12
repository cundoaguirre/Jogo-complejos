import {
  collection,
  doc,
  query,
  where,
  writeBatch,
  serverTimestamp,
} from 'firebase/firestore';
import {
  getSessionGeneration,
  instrumentedGetDoc,
  instrumentedOnSnapshot,
  isSessionGenerationCurrent,
  registerSessionResetHandler,
  sharedInFlightCoordinator,
} from '../../shared/data';
import { auth, db } from '../firebase';
import type { Court, ExpenseEntity, Product, ProductCategory } from '../../types';
import type {
  CatalogRawRecord,
  CatalogSubscriptionAdapter,
  ComplejoDocSnapshot,
  VenueProfileRecord,
} from './catalogTypes';
import {
  DEFAULT_EXPENSE_RUBROS,
  mapComplejoDataToCourts,
  mapComplejoDataToInventoryCategories,
  mapComplejoDocToVenueProfile,
  normalizeRubroSlug,
} from './catalogValidation';
import {
  getCachedComplejoDocSnapshot,
  isExpenseRubrosMarkedSeeded,
  markExpenseRubrosSeeded,
  releaseCategoriesListenerSnapshot,
  releaseComplejoListenerSnapshot,
  releaseProductsListenerSnapshot,
  syncCategoriesStreamSnapshot,
  syncComplejoDocSnapshot,
  syncProductsStreamSnapshot,
} from './catalogCache';

const COMPLEJOS_COLLECTION = 'complejos';
const PRODUCTS_COLLECTION = 'products';
const CATEGORIES_COLLECTION = 'categories';
const COMPLEX_COUNTERS_COLLECTION = 'complex_counters';

const registeredChannelClearers = new Set<() => void>();

export interface CatalogSharedSubscriptionFn<T> {
  (complexId: string, cb: (val: T) => void): () => void;
  getCached: (complexId: string) => T | undefined;
  clear: () => void;
}

function createCatalogSharedChannel<T>(
  subscribeFn: (complexId: string, emit: (val: T) => void) => () => void
): CatalogSharedSubscriptionFn<T> {
  const channels = new Map<
    string,
    {
      listeners: Set<(val: T) => void>;
      hasValue: boolean;
      lastValue?: T;
      unsub?: () => void;
      sessionGeneration: number;
      disposed: boolean;
    }
  >();

  const subscribe = ((key: string, cb: (val: T) => void) => {
    const callerGen = getSessionGeneration();
    let ch = channels.get(key);
    if (ch && (ch.disposed || ch.sessionGeneration !== callerGen)) {
      ch = undefined;
    }

    if (!ch) {
      const ownedChannel = {
        listeners: new Set<(val: T) => void>(),
        hasValue: false,
        sessionGeneration: callerGen,
        disposed: false,
      } as {
        listeners: Set<(val: T) => void>;
        hasValue: boolean;
        lastValue?: T;
        unsub?: () => void;
        sessionGeneration: number;
        disposed: boolean;
      };
      ch = ownedChannel;
      channels.set(key, ownedChannel);

      const upstreamUnsub = subscribeFn(key, (val: T) => {
        const entry = channels.get(key);
        if (
          !entry ||
          entry !== ownedChannel ||
          entry.disposed ||
          !isSessionGenerationCurrent(entry.sessionGeneration)
        ) {
          return;
        }
        entry.hasValue = true;
        entry.lastValue = val;
        entry.listeners.forEach((fn) => {
          if (entry.disposed || !isSessionGenerationCurrent(entry.sessionGeneration)) {
            return;
          }
          try {
            fn(val);
          } catch (e) {
            console.warn('[CatalogSharedSub] Listener error:', e);
          }
        });
      });

      if (
        ownedChannel.disposed ||
        channels.get(key) !== ownedChannel ||
        !isSessionGenerationCurrent(ownedChannel.sessionGeneration)
      ) {
        try {
          upstreamUnsub?.();
        } catch {}
      } else {
        ownedChannel.unsub = upstreamUnsub;
      }
    }

    ch.listeners.add(cb);
    if (
      ch.hasValue &&
      !ch.disposed &&
      isSessionGenerationCurrent(ch.sessionGeneration)
    ) {
      try {
        cb(ch.lastValue as T);
      } catch (e) {
        console.warn('[CatalogSharedSub] Initial replay error:', e);
      }
    }

    const capturedChannel = ch;
    return () => {
      capturedChannel.listeners.delete(cb);
      if (capturedChannel.listeners.size === 0) {
        capturedChannel.disposed = true;
        const upstream = capturedChannel.unsub;
        capturedChannel.unsub = undefined;
        if (channels.get(key) === capturedChannel) {
          channels.delete(key);
        }
        try {
          upstream?.();
        } catch {}
      }
    };
  }) as CatalogSharedSubscriptionFn<T>;

  subscribe.getCached = (key: string): T | undefined => {
    const ch = channels.get(key);
    if (!ch || ch.disposed || !ch.hasValue || !isSessionGenerationCurrent(ch.sessionGeneration)) {
      return undefined;
    }
    return ch.lastValue;
  };

  subscribe.clear = (): void => {
    const snapshot = Array.from(channels.entries());
    channels.clear();
    for (const [, entry] of snapshot) {
      entry.disposed = true;
      entry.listeners.clear();
      const upstream = entry.unsub;
      entry.unsub = undefined;
      try {
        upstream?.();
      } catch {}
    }
  };

  registeredChannelClearers.add(subscribe.clear);
  return subscribe;
}

export function createDefaultCatalogSubscriptionAdapter(): CatalogSubscriptionAdapter {
  return {
    subscribeComplejoDoc(complexId, onData, onError) {
      const compRef = doc(db, COMPLEJOS_COLLECTION, complexId);
      return instrumentedOnSnapshot(
        compRef,
        (snap) => {
          onData({
            exists: snap.exists(),
            id: snap.id,
            data: snap.exists() ? snap.data() : null,
          });
        },
        onError,
        {
          module: 'catalogs',
          operation: 'subscribe_complejo_doc',
          collection: COMPLEJOS_COLLECTION,
          complexId,
          isDocumentRef: true,
        }
      );
    },
    subscribeProducts(complexId, onDocs, onError) {
      const q = query(collection(db, PRODUCTS_COLLECTION), where('complexId', '==', complexId));
      return instrumentedOnSnapshot(
        q,
        (snap) => {
          const docs: CatalogRawRecord[] = [];
          snap.forEach((d) => docs.push({ id: d.id, ...d.data() }));
          onDocs(docs);
        },
        onError,
        {
          module: 'catalogs',
          operation: 'subscribe_products',
          collection: PRODUCTS_COLLECTION,
          complexId,
        }
      );
    },
    subscribeCategoriesByType(complexId, catalogType, onDocs, onError) {
      const q = query(
        collection(db, CATEGORIES_COLLECTION),
        where('complexId', '==', complexId),
        where('catalogType', '==', catalogType)
      );
      return instrumentedOnSnapshot(
        q,
        (snap) => {
          const docs: CatalogRawRecord[] = [];
          snap.forEach((d) => docs.push({ id: d.id, ...d.data() }));
          onDocs(docs);
        },
        onError,
        {
          module: 'catalogs',
          operation: `subscribe_categories_${catalogType}`,
          collection: CATEGORIES_COLLECTION,
          complexId,
        }
      );
    },
    async getComplexCounterDoc(complexId) {
      const snap = await instrumentedGetDoc(doc(db, COMPLEX_COUNTERS_COLLECTION, complexId), {
        module: 'catalogs',
        operation: 'get_complex_counter_doc',
        collection: COMPLEX_COUNTERS_COLLECTION,
        complexId,
      });
      return {
        exists: snap.exists(),
        data: snap.exists() ? snap.data() : null,
      };
    },
    getCurrentAuthUid() {
      return auth.currentUser?.uid || null;
    },
    async seedDefaultExpenseCategories(complexId) {
      const batch = writeBatch(db);
      const defaults: ProductCategory[] = [];
      for (const rubro of DEFAULT_EXPENSE_RUBROS) {
        const slug = normalizeRubroSlug(rubro);
        const catId = `exp_rubro_${complexId}_${slug}`;
        const catDocRef = doc(db, CATEGORIES_COLLECTION, catId);
        batch.set(
          catDocRef,
          {
            complexId,
            name: rubro,
            description: `Rubro de egresos: ${rubro}`,
            catalogType: 'expense',
            status: 'activo',
            createdAt: serverTimestamp(),
            updatedAt: serverTimestamp(),
          },
          { merge: true }
        );
        defaults.push({
          id: catId,
          complexId,
          name: rubro,
          description: '',
          catalogType: 'expense',
          status: 'activo',
        });
      }
      const counterRef = doc(db, COMPLEX_COUNTERS_COLLECTION, complexId);
      batch.set(
        counterRef,
        {
          expenseCategoriesInitialized: true,
          complexId,
          updatedAt: serverTimestamp(),
        },
        { merge: true }
      );
      await batch.commit();
      return defaults;
    },
  };
}

export interface CatalogSubscriptionHub {
  subscribeToComplejoDoc: CatalogSharedSubscriptionFn<ComplejoDocSnapshot>;
  subscribeToCourts: (complexId: string, cb: (courts: Court[]) => void) => () => void;
  subscribeToVenueProfile: (complexId: string, cb: (profile: VenueProfileRecord) => void) => () => void;
  subscribeToInventoryCategories: (complexId: string, cb: (categories: string[]) => void) => () => void;
  getCachedVenueProfile: (complexId: string) => VenueProfileRecord | null;
  subscribeToProducts: CatalogSharedSubscriptionFn<Product[]>;
  subscribeToExpenseItems: CatalogSharedSubscriptionFn<Product[]>;
  subscribeToExpenseCategories: CatalogSharedSubscriptionFn<ProductCategory[]>;
  subscribeToExpenseEntities: CatalogSharedSubscriptionFn<ExpenseEntity[]>;
  clear: () => void;
}

export function createCatalogSubscriptionHub(
  adapterProvider: () => CatalogSubscriptionAdapter = createDefaultCatalogSubscriptionAdapter
): CatalogSubscriptionHub {
  const localClearers = new Set<() => void>();

  // 1. /complejos/{id} consolidado (Courts + VenueProfile + InventoryCategories + ComplexDoc)
  const subscribeToComplejoDoc = createCatalogSharedChannel<ComplejoDocSnapshot>((targetId, emit) => {
    const cleanId = String(targetId || '').trim();
    const subSessionGen = getSessionGeneration();
    let subDisposed = false;

    if (!cleanId) {
      emit({ exists: false, id: '', data: null });
      return () => {};
    }

    try {
      const adapter = adapterProvider();
      const unsub = adapter.subscribeComplejoDoc(
        cleanId,
        (snap) => {
          if (subDisposed || !isSessionGenerationCurrent(subSessionGen)) return;
          const synced = syncComplejoDocSnapshot(cleanId, snap, {
            sessionGeneration: subSessionGen,
            provenance: 'live_listener',
            fromActiveListener: true,
          });
          emit(synced);
        },
        (err) => {
          if (subDisposed || !isSessionGenerationCurrent(subSessionGen)) return;
          console.warn(`[Firestore] Error en snapshot compartido complejos/${cleanId}:`, err);
          emit({ exists: false, id: cleanId, data: null });
        }
      );

      return () => {
        subDisposed = true;
        releaseComplejoListenerSnapshot(cleanId);
        try {
          unsub();
        } catch {}
      };
    } catch (e) {
      console.warn(`[Firestore] Error al suscribir complejos/${cleanId}:`, e);
      if (!subDisposed && isSessionGenerationCurrent(subSessionGen)) {
        emit({ exists: false, id: cleanId, data: null });
      }
      return () => {
        subDisposed = true;
        releaseComplejoListenerSnapshot(cleanId);
      };
    }
  });
  localClearers.add(subscribeToComplejoDoc.clear);

  const wrappedSubscribeComplejoDoc = ((key: string, cb: (val: ComplejoDocSnapshot) => void) => {
    const cleanId = String(key || '').trim();
    if (!cleanId) {
      cb({ exists: false, id: '', data: null });
      return () => {};
    }
    return subscribeToComplejoDoc(cleanId, cb);
  }) as CatalogSharedSubscriptionFn<ComplejoDocSnapshot>;

  wrappedSubscribeComplejoDoc.getCached = (key: string) => {
    const cleanId = String(key || '').trim();
    if (!cleanId) return undefined;
    return getCachedComplejoDocSnapshot(cleanId, { allowStale: false }) ?? subscribeToComplejoDoc.getCached(cleanId);
  };
  wrappedSubscribeComplejoDoc.clear = () => subscribeToComplejoDoc.clear();

  function subscribeToCourts(complexId: string, onUpdate: (courts: Court[]) => void): () => void {
    const targetId = String(complexId || '').trim();
    if (!targetId) {
      onUpdate([]);
      return () => {};
    }
    return subscribeToComplejoDoc(targetId, ({ exists, data }) => {
      if (exists && data) {
        onUpdate(mapComplejoDataToCourts(data));
      } else {
        onUpdate([]);
      }
    });
  }

  function subscribeToVenueProfile(
    complexId: string,
    onUpdate: (profile: VenueProfileRecord) => void
  ): () => void {
    const targetId = String(complexId || '').trim();
    if (!targetId) {
      return () => {};
    }
    return subscribeToComplejoDoc(targetId, ({ exists, id, data }) => {
      if (exists && data) {
        onUpdate(mapComplejoDocToVenueProfile(id, data));
      }
    });
  }

  function subscribeToInventoryCategories(
    complexId: string,
    cb: (categories: string[]) => void
  ): () => void {
    const targetId = String(complexId || '').trim();
    if (!targetId) {
      cb([]);
      return () => {};
    }
    return subscribeToComplejoDoc(targetId, ({ exists, data }) => {
      if (exists && data) {
        cb(mapComplejoDataToInventoryCategories(data));
        return;
      }
      cb([]);
    });
  }

  function getCachedVenueProfile(complexId: string): VenueProfileRecord | null {
    const targetId = String(complexId || '').trim();
    if (!targetId) return null;
    const cached = wrappedSubscribeComplejoDoc.getCached(targetId);
    if (cached?.exists && cached.data) {
      return mapComplejoDocToVenueProfile(cached.id, cached.data);
    }
    return null;
  }

  // 2. /products consolidado: UN SOLO listener onSnapshot por complexId que alimenta
  //    simultáneamente productos comerciales (`catalogType !== 'expense'`) y conceptos de egreso (`catalogType === 'expense'`).
  type ProductsSplitState = {
    commercialProducts: Product[];
    expenseItems: Product[];
  };

  const sharedProductsSplitStream = createCatalogSharedChannel<ProductsSplitState>((targetId, emit) => {
    const cleanId = String(targetId || '').trim();
    const subSessionGen = getSessionGeneration();
    let subDisposed = false;

    if (!cleanId) {
      emit({ commercialProducts: [], expenseItems: [] });
      return () => {};
    }

    try {
      const adapter = adapterProvider();
      const unsub = adapter.subscribeProducts(
        cleanId,
        (rawDocs) => {
          if (subDisposed || !isSessionGenerationCurrent(subSessionGen)) return;
          const split = syncProductsStreamSnapshot(cleanId, rawDocs, {
            sessionGeneration: subSessionGen,
            provenance: 'live_listener',
            fromActiveListener: true,
          });
          emit(split);
        },
        (err) => {
          if (subDisposed || !isSessionGenerationCurrent(subSessionGen)) return;
          console.warn('[Firestore] Error escuchando productos compartidos:', err);
          emit({ commercialProducts: [], expenseItems: [] });
        }
      );

      return () => {
        subDisposed = true;
        releaseProductsListenerSnapshot(cleanId);
        try {
          unsub();
        } catch {}
      };
    } catch (e) {
      console.warn('[Firestore] Error al suscribir /products compartido:', e);
      if (!subDisposed && isSessionGenerationCurrent(subSessionGen)) {
        emit({ commercialProducts: [], expenseItems: [] });
      }
      return () => {
        subDisposed = true;
        releaseProductsListenerSnapshot(cleanId);
      };
    }
  });
  localClearers.add(sharedProductsSplitStream.clear);

  const subscribeToProducts = ((complexId: string, cb: (products: Product[]) => void) => {
    const targetId = String(complexId || '').trim();
    if (!targetId) {
      cb([]);
      return () => {};
    }
    return sharedProductsSplitStream(targetId, (split) => {
      cb(split.commercialProducts);
    });
  }) as CatalogSharedSubscriptionFn<Product[]>;
  subscribeToProducts.getCached = (complexId: string) =>
    sharedProductsSplitStream.getCached(String(complexId || '').trim())?.commercialProducts;
  subscribeToProducts.clear = () => sharedProductsSplitStream.clear();

  const subscribeToExpenseItems = ((complexId: string, cb: (items: Product[]) => void) => {
    const targetId = String(complexId || '').trim();
    if (!targetId) {
      cb([]);
      return () => {};
    }
    return sharedProductsSplitStream(targetId, (split) => {
      cb(split.expenseItems);
    });
  }) as CatalogSharedSubscriptionFn<Product[]>;
  subscribeToExpenseItems.getCached = (complexId: string) =>
    sharedProductsSplitStream.getCached(String(complexId || '').trim())?.expenseItems;
  subscribeToExpenseItems.clear = () => sharedProductsSplitStream.clear();

  // 3. /categories con filtro explícito por catalogType ('expense' vs 'entity')
  const sharedSubscribeExpenseCategories = createCatalogSharedChannel<ProductCategory[]>(
    (targetId, emit) => {
      const cleanId = String(targetId || '').trim();
      const subSessionGen = getSessionGeneration();
      let subDisposed = false;

      if (!cleanId) {
        emit([]);
        return () => {};
      }

      try {
        const adapter = adapterProvider();
        const unsub = adapter.subscribeCategoriesByType(
          cleanId,
          'expense',
          async (rawDocs) => {
            if (subDisposed || !isSessionGenerationCurrent(subSessionGen)) return;

            const categories = syncCategoriesStreamSnapshot(cleanId, 'expense', rawDocs, {
              sessionGeneration: subSessionGen,
              provenance: 'live_listener',
              fromActiveListener: true,
            }) as ProductCategory[];

            const authUid = adapter.getCurrentAuthUid?.() ?? null;
            if (categories.length === 0 && !isExpenseRubrosMarkedSeeded(cleanId, authUid)) {
              const seedKey = `catalogs::seed_expense_rubros::g${subSessionGen}::${cleanId}`;
              try {
                const seededList = await sharedInFlightCoordinator.run<ProductCategory[] | null>({
                  key: seedKey,
                  task: async () => {
                    if (subDisposed || !isSessionGenerationCurrent(subSessionGen)) {
                      return null;
                    }
                    const counterSnap = await adapter.getComplexCounterDoc(cleanId);
                    if (subDisposed || !isSessionGenerationCurrent(subSessionGen)) {
                      return null;
                    }
                    const alreadyInit = Boolean(
                      counterSnap.exists && counterSnap.data?.expenseCategoriesInitialized
                    );
                    if (alreadyInit) {
                      markExpenseRubrosSeeded(cleanId, authUid);
                      return null;
                    }
                    const seeded = adapter.seedDefaultExpenseCategories
                      ? await adapter.seedDefaultExpenseCategories(cleanId)
                      : [];
                    if (subDisposed || !isSessionGenerationCurrent(subSessionGen)) {
                      return null;
                    }
                    markExpenseRubrosSeeded(cleanId, authUid);
                    syncCategoriesStreamSnapshot(
                      cleanId,
                      'expense',
                      seeded.map((cat) => ({ ...cat })),
                      {
                        sessionGeneration: subSessionGen,
                        provenance: 'live_listener',
                        fromActiveListener: true,
                      }
                    );
                    return seeded;
                  },
                });
                if (subDisposed || !isSessionGenerationCurrent(subSessionGen)) return;
                if (seededList && seededList.length > 0) {
                  emit(seededList);
                  return;
                }
              } catch (seedErr) {
                if (subDisposed || !isSessionGenerationCurrent(subSessionGen)) return;
                // NO sembrar a ciegas ante errores de red/permisos para evitar escrituras espurias.
                console.warn(
                  '[Firestore] Error comprobando/sembrando rubros de gastos (se omite siembra automática):',
                  seedErr
                );
              }
            }

            if (!subDisposed && isSessionGenerationCurrent(subSessionGen)) {
              emit(categories);
            }
          },
          (err) => {
            if (subDisposed || !isSessionGenerationCurrent(subSessionGen)) return;
            console.warn('[Firestore] Error escuchando rubros de gastos:', err);
            emit([]);
          }
        );

        return () => {
          subDisposed = true;
          releaseCategoriesListenerSnapshot(cleanId, 'expense');
          try {
            unsub();
          } catch {}
        };
      } catch (e) {
        console.warn('[Firestore] Error al suscribir rubros de gastos:', e);
        if (!subDisposed && isSessionGenerationCurrent(subSessionGen)) {
          emit([]);
        }
        return () => {
          subDisposed = true;
          releaseCategoriesListenerSnapshot(cleanId, 'expense');
        };
      }
    }
  );
  localClearers.add(sharedSubscribeExpenseCategories.clear);

  const subscribeToExpenseCategories = ((
    complexId: string,
    cb: (categories: ProductCategory[]) => void
  ) => {
    const targetId = String(complexId || '').trim();
    if (!targetId) {
      cb([]);
      return () => {};
    }
    return sharedSubscribeExpenseCategories(targetId, cb);
  }) as CatalogSharedSubscriptionFn<ProductCategory[]>;
  subscribeToExpenseCategories.getCached = (complexId: string) =>
    sharedSubscribeExpenseCategories.getCached(String(complexId || '').trim());
  subscribeToExpenseCategories.clear = () => sharedSubscribeExpenseCategories.clear();

  const sharedSubscribeExpenseEntities = createCatalogSharedChannel<ExpenseEntity[]>(
    (targetId, emit) => {
      const cleanId = String(targetId || '').trim();
      const subSessionGen = getSessionGeneration();
      let subDisposed = false;

      if (!cleanId) {
        emit([]);
        return () => {};
      }

      try {
        const adapter = adapterProvider();
        const unsub = adapter.subscribeCategoriesByType(
          cleanId,
          'entity',
          (rawDocs) => {
            if (subDisposed || !isSessionGenerationCurrent(subSessionGen)) return;
            const entities = syncCategoriesStreamSnapshot(cleanId, 'entity', rawDocs, {
              sessionGeneration: subSessionGen,
              provenance: 'live_listener',
              fromActiveListener: true,
            }) as ExpenseEntity[];
            emit(entities);
          },
          (err) => {
            if (subDisposed || !isSessionGenerationCurrent(subSessionGen)) return;
            console.warn('[Firestore] Error escuchando expense entities:', err);
            emit([]);
          }
        );

        return () => {
          subDisposed = true;
          releaseCategoriesListenerSnapshot(cleanId, 'entity');
          try {
            unsub();
          } catch {}
        };
      } catch (e) {
        console.warn('[Firestore] Error al suscribir expense entities:', e);
        if (!subDisposed && isSessionGenerationCurrent(subSessionGen)) {
          emit([]);
        }
        return () => {
          subDisposed = true;
          releaseCategoriesListenerSnapshot(cleanId, 'entity');
        };
      }
    }
  );
  localClearers.add(sharedSubscribeExpenseEntities.clear);

  const subscribeToExpenseEntities = ((
    complexId: string,
    cb: (entities: ExpenseEntity[]) => void
  ) => {
    const targetId = String(complexId || '').trim();
    if (!targetId) {
      cb([]);
      return () => {};
    }
    return sharedSubscribeExpenseEntities(targetId, cb);
  }) as CatalogSharedSubscriptionFn<ExpenseEntity[]>;
  subscribeToExpenseEntities.getCached = (complexId: string) =>
    sharedSubscribeExpenseEntities.getCached(String(complexId || '').trim());
  subscribeToExpenseEntities.clear = () => sharedSubscribeExpenseEntities.clear();

  return {
    subscribeToComplejoDoc: wrappedSubscribeComplejoDoc,
    subscribeToCourts,
    subscribeToVenueProfile,
    subscribeToInventoryCategories,
    getCachedVenueProfile,
    subscribeToProducts,
    subscribeToExpenseItems,
    subscribeToExpenseCategories,
    subscribeToExpenseEntities,
    clear: () => {
      for (const clearFn of Array.from(localClearers)) {
        try {
          clearFn();
        } catch {}
      }
    },
  };
}

export const defaultCatalogSubscriptionHub = createCatalogSubscriptionHub();

export function clearCatalogSubscriptionsState(): void {
  for (const clearFn of Array.from(registeredChannelClearers)) {
    try {
      clearFn();
    } catch {}
  }
}

registerSessionResetHandler(() => {
  clearCatalogSubscriptionsState();
});
