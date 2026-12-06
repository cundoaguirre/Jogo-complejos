import { useEffect, useState } from 'react';
import {
  subscribeToClients,
  subscribeToCourts,
  subscribeToExpenseCategories,
  subscribeToExpenseItems,
  subscribeToVenueProfile
} from '../../../lib/firestoreSync';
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
 * necesarias para el módulo Finanzas (canchas, clientes, perfil y gastos bajo demanda),
 * eliminando las suscripciones históricas globales a /operations, /financial_movements,
 * /transactions y /bookings.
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
  const [users, setUsers] = useState<any[]>([]);
  const [venueProfile, setVenueProfile] = useState<any>(null);
  const [expenseCategories, setExpenseCategories] = useState<ProductCategory[]>([]);
  const [expenseItems, setExpenseItems] = useState<Product[]>([]);

  useEffect(() => {
    if (!targetId) {
      setCourts([]);
      setUsers([]);
      setVenueProfile(null);
      return;
    }

    const unsubCourts = skipCourtsSubscription
      ? undefined
      : subscribeToCourts(targetId, (courtList) => {
          setCourts(Array.isArray(courtList) ? courtList : []);
        });

    const unsubClients = skipUsersSubscription
      ? undefined
      : subscribeToClients(targetId, (cList) => {
          setUsers(Array.isArray(cList) ? cList : []);
        });

    const unsubVenue = skipVenueProfileSubscription
      ? undefined
      : subscribeToVenueProfile(targetId, (prof) => {
          setVenueProfile(prof);
        });

    return () => {
      unsubCourts?.();
      unsubClients?.();
      unsubVenue?.();
    };
  }, [targetId, skipCourtsSubscription, skipUsersSubscription, skipVenueProfileSubscription]);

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
