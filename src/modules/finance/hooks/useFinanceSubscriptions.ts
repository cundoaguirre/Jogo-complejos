import { useEffect, useState } from 'react';
import {
  subscribeToCourts,
  subscribeToExpenseCategories,
  subscribeToExpenseItems,
  subscribeToVenueProfile
} from '../../../lib/firestoreSync';
import { useComplexClients } from '../../../lib/clients';
import type {
  Court,
  Product,
  ProductCategory
} from '../../../types';

export interface PurgeLocalFinanceRecordParams {
  operationId?: string | null;
  movementId?: string | null;
  bookingId?: string | null;
}

export interface UseFinanceSubscriptionsOptions {
  includeExpenseCatalog?: boolean;
  skipCourtsSubscription?: boolean;
  skipUsersSubscription?: boolean;
  skipVenueProfileSubscription?: boolean;
}

/**
 * Encapsula únicamente las suscripciones livianas de configuración y catálogos
 * necesarias para el módulo Finanzas (canchas, perfil y gastos bajo demanda),
 * reutilizando clientes cacheados en memoria sin descarga global de `/users`.
 */
export function useFinanceSubscriptions(
  targetId: string,
  options: UseFinanceSubscriptionsOptions = {}
) {
  const {
    includeExpenseCatalog = true,
    skipCourtsSubscription = false,
    skipUsersSubscription = false,
    skipVenueProfileSubscription = false
  } = options;

  const [courts, setCourts] = useState<Court[]>([]);
  const [venueProfile, setVenueProfile] = useState<any>(null);
  const [expenseCategories, setExpenseCategories] = useState<ProductCategory[]>([]);
  const [expenseItems, setExpenseItems] = useState<Product[]>([]);

  const { clients: users } = useComplexClients({
    complexId: targetId,
    enabled: Boolean(targetId && !skipUsersSubscription),
    mode: 'cached_only',
  });

  useEffect(() => {
    if (!targetId) {
      setCourts([]);
      setVenueProfile(null);
      return;
    }

    const unsubCourts = skipCourtsSubscription
      ? undefined
      : subscribeToCourts(targetId, (courtList) => {
          setCourts(Array.isArray(courtList) ? courtList : []);
        });

    const unsubVenue = skipVenueProfileSubscription
      ? undefined
      : subscribeToVenueProfile(targetId, (prof) => {
          setVenueProfile(prof);
        });

    return () => {
      unsubCourts?.();
      unsubVenue?.();
    };
  }, [targetId, skipCourtsSubscription, skipVenueProfileSubscription]);

  useEffect(() => {
    if (!targetId || !includeExpenseCatalog) return;

    const unsubExpCats = subscribeToExpenseCategories(targetId, (cats) => {
      setExpenseCategories(cats);
    });

    const unsubExpItems = subscribeToExpenseItems(targetId, (items) => {
      setExpenseItems(items);
    });

    return () => {
      unsubExpCats();
      unsubExpItems();
    };
  }, [targetId, includeExpenseCatalog]);

  return {
    courts,
    users,
    venueProfile,
    expenseCategories,
    expenseItems
  };
}
