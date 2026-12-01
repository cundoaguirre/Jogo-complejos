import { useCallback, useEffect, useState } from 'react';
import {
  subscribeToBookings,
  subscribeToClients,
  subscribeToCourts,
  subscribeToExpenseCategories,
  subscribeToExpenseItems,
  subscribeToFinancialMovements,
  subscribeToOperations,
  subscribeToTransactions,
  subscribeToVenueProfile
} from '../../../lib/firestoreSync';
import type {
  Court,
  FinancialMovementDocument,
  OperationDocument,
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
}

/**
 * Encapsula las suscripciones en tiempo real de Firestore necesarias para el módulo Finanzas
 * manteniendo aislamiento estricto por sede (`targetId`) y limpieza automática al desmontar.
 */
export function useFinanceSubscriptions(
  targetId: string,
  options: UseFinanceSubscriptionsOptions = {}
) {
  const { includeExpenseCatalog = true, skipCourtsSubscription = false } = options;

  const [operations, setOperations] = useState<OperationDocument[]>([]);
  const [financialMovements, setFinancialMovements] = useState<FinancialMovementDocument[]>([]);
  const [legacyTransactions, setLegacyTransactions] = useState<any[]>([]);
  const [rawBookings, setRawBookings] = useState<any[]>([]);
  const [courts, setCourts] = useState<Court[]>([]);
  const [users, setUsers] = useState<any[]>([]);
  const [venueProfile, setVenueProfile] = useState<any>(null);
  const [expenseCategories, setExpenseCategories] = useState<ProductCategory[]>([]);
  const [expenseItems, setExpenseItems] = useState<Product[]>([]);

  useEffect(() => {
    if (!targetId) return;

    const unsubOps = subscribeToOperations(targetId, (opList) => {
      setOperations(Array.isArray(opList) ? opList : []);
    });

    const unsubMovs = subscribeToFinancialMovements(targetId, (movList) => {
      setFinancialMovements(Array.isArray(movList) ? movList : []);
    });

    const unsubTxs = subscribeToTransactions(targetId, (txList) => {
      setLegacyTransactions(Array.isArray(txList) ? txList : []);
    });

    const unsubBookings = subscribeToBookings(targetId, (bList) => {
      setRawBookings(Array.isArray(bList) ? bList : []);
    });

    const unsubCourts = skipCourtsSubscription
      ? undefined
      : subscribeToCourts(targetId, (courtList) => {
          setCourts(Array.isArray(courtList) ? courtList : []);
        });

    const unsubClients = subscribeToClients(targetId, (cList) => {
      setUsers(Array.isArray(cList) ? cList : []);
    });

    const unsubVenue = subscribeToVenueProfile(targetId, (prof) => {
      setVenueProfile(prof);
    });

    return () => {
      unsubOps();
      unsubMovs();
      unsubTxs();
      unsubBookings();
      unsubCourts?.();
      unsubClients();
      unsubVenue();
    };
  }, [targetId, skipCourtsSubscription]);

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

  const purgeLocalRecord = useCallback(
    ({ operationId, movementId, bookingId }: PurgeLocalFinanceRecordParams) => {
      const resolvedBookingId =
        bookingId || (operationId && operationId.endsWith('-booking') ? operationId.replace('-booking', '') : null);

      if (operationId) {
        setOperations((prev) =>
          prev.filter((o) => o.id !== operationId && (!resolvedBookingId || o.bookingId !== resolvedBookingId))
        );
      }

      if (movementId || operationId || resolvedBookingId) {
        setFinancialMovements((prev) =>
          prev.filter(
            (m) =>
              (!movementId || m.id !== movementId) &&
              (!operationId ||
                (m.operationId !== operationId &&
                  (!resolvedBookingId || m.operationId !== `${resolvedBookingId}-booking`))) &&
              (!resolvedBookingId || m.bookingId !== resolvedBookingId)
          )
        );
      }

      if (resolvedBookingId) {
        setRawBookings((prev) => prev.filter((b) => String(b.id) !== String(resolvedBookingId)));
      }

      if (operationId || resolvedBookingId) {
        setLegacyTransactions((prev) =>
          prev.filter(
            (t) =>
              (!operationId || (t.id !== operationId && t.operationId !== operationId)) &&
              (!resolvedBookingId || t.bookingId !== resolvedBookingId)
          )
        );
      }
    },
    []
  );

  return {
    operations,
    financialMovements,
    legacyTransactions,
    rawBookings,
    courts,
    users,
    venueProfile,
    expenseCategories,
    expenseItems,
    purgeLocalRecord
  };
}
