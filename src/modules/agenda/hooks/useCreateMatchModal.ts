import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useDragControls } from 'motion/react';
import { useFirebase } from '../../../components/FirebaseContext';
import { isUserHiddenForComplex } from '../../../lib/crmActivityIndex';
import {
  BookingQueryError,
  getCachedBookingsCoveringRange,
  subscribeToBookingsInDateRange,
  type BookingQueryAdapter,
  type BookingQueryDateRange,
} from '../../../lib/bookings';
import {
  getCachedVenueProfile,
  subscribeToVenueProfile,
} from '../../../lib/firestoreSync';
import {
  isResolvedBookingPersistence,
  resolveBookingForPersistence,
} from '../../../lib/bookingLockProtocol';
import {
  computeEndTime,
  getCourtDefaultDuration,
  getCourtPriceForDuration,
} from '../../../lib/scheduleUtils';
import {
  isValidYmd,
  normalizeComplexSchedule,
  utcMsToZonedParts,
  type NormalizedComplexSchedule,
} from '../../../shared/temporal';
import { resolveComplexPhoneCountryCode } from '../../../shared/phone';
import type { FinancialPaymentMethod, Match, User } from '../../../types';
import {
  getAvailableBookingHours,
  getAvailableDurationsForSlot,
  getVenueScheduleWindow,
  isCourtOccupiedAtBookingTime,
  resolveBookingTemporalForAgenda,
} from '../domain/bookingAvailability';
import { resolveModalAvailabilityRange } from '../domain/agendaQueryRanges';
import { resolveBookingGridOperationalDate } from '../domain/agendaTemporalHelpers';
import { getTodayLocalYMD } from '../formatters/agendaDisplayFormatters';
import type {
  BookingPaymentMethod,
  BookingPaymentRow,
  CreateMatchModalProps,
} from '../types/agenda.types';
import {
  fetchClientById,
  subscribeToClientsCacheInvalidation,
} from '../../../lib/clients';
import { fetchUsersDirectoryPage } from '../../users/data/usersDirectoryRepository';
import { validateUniquePhoneForClient } from '../../users/data/usersClientService';
import { subscribeToUsersCacheInvalidation } from '../../users/data/usersSharedCache';
import type { UsersBootstrapAdapter } from '../../users/data/usersBootstrap';
import type {
  UserDirectoryListItem,
  UsersDirectoryPageCursor,
} from '../../users/types/users.types';

export function mapDirectoryItemToSelectorUser(item: UserDirectoryListItem): User {
  const isRegistered = item.kind === 'registered' && Boolean(item.clientId);
  const resolvedId = isRegistered
    ? String(item.clientId)
    : item.normalizedPhone
    ? `derived_phone_${item.normalizedPhone}`
    : `derived_${item.identityKey || item.id}`;
  const historicalIds = Array.isArray(item.rawDoc?.historicalIds)
    ? item.rawDoc.historicalIds
    : Array.isArray(item.userForModal?.historicalIds)
    ? item.userForModal.historicalIds
    : [];
  const status = item.rawDoc?.status || item.userForModal?.status || 'activo';
  return {
    id: resolvedId,
    name: item.name || 'Cliente',
    phone: item.phone || '',
    email: item.email || '',
    status,
    canonicalId: item.canonicalId || undefined,
    canonicalName: item.name || undefined,
    historicalId: historicalIds[0] || item.userForModal?.historicalId || undefined,
    historicalIds,
    isDerived: !isRegistered,
  };
}

export interface ResolveModalInitialTemporalInput {
  initialData?: any;
  courts: any[];
  existingBookings: any[];
  venueProfile?: any;
}

export interface ResolveModalInitialTemporalResult {
  isEvent: boolean;
  isPrefilledSlot: boolean;
  isRealMatch: boolean;
  isEditingExisting: boolean;
  scheduleSnapshot: ReturnType<typeof normalizeComplexSchedule>;
  initialCourtId: string | number;
  currentCourt: any;
  initialDate: string;
  initialTime: string;
  initialDuration: number;
  courtPrice: number;
  initialHostId: string;
  initialClientName: string;
  initialClientPhone: string;
  initialClientEmail: string;
  initialStatus: string;
  initialPaymentStatus: string;
  initialAmountPaid: number;
  initialNotes: string;
}

export function isValidPersistedUserId(id: unknown): id is string {
  if (typeof id !== 'string') return false;
  const clean = id.trim();
  return Boolean(
    clean &&
      clean !== '0' &&
      !clean.startsWith('temp_') &&
      !clean.startsWith('derived_')
  );
}

export async function executeQuickAddUserFlow(params: {
  userData: Record<string, any>;
  onQuickAddUser?: (userData: any) => Promise<string | undefined | null | void> | any;
}): Promise<{ assignedId: string; userPayload: Record<string, any> }> {
  const { userData, onQuickAddUser } = params;
  if (typeof onQuickAddUser !== 'function') {
    throw new Error('No hay un flujo de persistencia disponible para registrar el cliente.');
  }

  const cleanName = String(userData?.name ?? '').trim();
  const cleanPhone = String(userData?.phone ?? '').trim();
  if (!cleanName) {
    throw new Error('El nombre y apellido del cliente es obligatorio.');
  }
  if (!cleanPhone) {
    throw new Error('El teléfono del cliente es obligatorio.');
  }

  const trimmedAddress = String(userData?.address ?? '').trim();
  const trimmedCity = String(userData?.city ?? '').trim();
  const resolvedAddress = userData?.address !== undefined ? trimmedAddress : trimmedCity;
  const resolvedCity = userData?.city !== undefined ? trimmedCity : trimmedAddress;

  const userPayload = {
    name: cleanName,
    phone: cleanPhone,
    email: String(userData?.email ?? '').trim(),
    address: resolvedAddress,
    city: resolvedCity,
    gender: userData?.gender || '',
    acquisitionChannel: userData?.acquisitionChannel || 'WhatsApp',
    category: userData?.category || 'jugador',
    birthDate: String(userData?.birthDate ?? '').trim(),
    notes: String(userData?.notes ?? '').trim(),
    preferredFoot: String(userData?.preferredFoot ?? '').trim(),
    status: userData?.status || 'activo',
  };

  const createdId = await onQuickAddUser(userPayload);
  if (!isValidPersistedUserId(createdId)) {
    throw new Error('No se pudo obtener un identificador válido del cliente persistido.');
  }

  return {
    assignedId: createdId.trim(),
    userPayload,
  };
}

export function resolveValidatedBookingHostId(params: {
  selectedHost?: Pick<User, 'id' | 'isDerived'> | null;
  hostId?: unknown;
  hasPendingPayment?: boolean;
  assignToCurrentAccount?: boolean;
  isCancelled?: boolean;
}): string {
  const selectedId =
    params.selectedHost?.id !== undefined && params.selectedHost?.id !== null
      ? String(params.selectedHost.id).trim()
      : '';
  const rawHostId =
    params.hostId !== undefined && params.hostId !== null ? String(params.hostId).trim() : '';

  if (selectedId.startsWith('temp_') || rawHostId.startsWith('temp_')) {
    throw new Error(
      'El cliente seleccionado tiene un identificador temporal inválido. Guardá o seleccioná nuevamente al cliente antes de confirmar la reserva.'
    );
  }

  const resolved = selectedId || (rawHostId && rawHostId !== '0' ? rawHostId : '0');

  if (!params.isCancelled && params.assignToCurrentAccount) {
    if (
      !resolved ||
      resolved === '0' ||
      resolved.startsWith('derived_') ||
      Boolean(params.selectedHost?.isDerived)
    ) {
      throw new Error(
        'Para asignar deuda a cuenta corriente es obligatorio asociar una ficha de cliente local válida.'
      );
    }
  }

  if (!params.isCancelled && params.hasPendingPayment && (!resolved || resolved === '0')) {
    throw new Error(
      'Es obligatorio asociar un cliente válido cuando la reserva tiene saldo pendiente.'
    );
  }

  return resolved;
}

export function resolveModalInitialTemporalState({
  initialData,
  courts,
  existingBookings,
  venueProfile,
}: ResolveModalInitialTemporalInput): ResolveModalInitialTemporalResult {
  const isEvent = Boolean(
    initialData &&
      (initialData.nativeEvent ||
        initialData.target ||
        initialData._reactName ||
        typeof initialData.preventDefault === 'function')
  );
  const isPrefilledSlot = Boolean(
    initialData?.isPrefilledFromSlot ||
      initialData?.fromSlot ||
      (!initialData?.id &&
        (initialData?.courtId || initialData?.court_id || initialData?.startTime))
  );
  const isRealMatch = !isEvent && Boolean(initialData && initialData.id && !isPrefilledSlot);

  const scheduleSnapshot = normalizeComplexSchedule(venueProfile);
  let initialCourtId = courts.length > 0 ? courts[0].id : '';
  let initialDate = getTodayLocalYMD(scheduleSnapshot.timeZone);
  let initialTime = '18:00';
  let initialHostId = '';
  let initialClientName = '';
  let initialClientPhone = '';
  let initialClientEmail = '';
  let initialStatus = 'confirmado';
  let initialPaymentStatus = 'pending';
  let initialAmountPaid = 0;
  let initialNotes = '';
  let resolvedMatchDuration: number | null = null;

  if (isRealMatch) {
    if (initialData.court_id || initialData.courtId) {
      initialCourtId = initialData.court_id || initialData.courtId;
    }

    const resolvedTemporal = resolveBookingTemporalForAgenda(initialData, scheduleSnapshot);
    const opDate = resolveBookingGridOperationalDate(
      initialData,
      scheduleSnapshot,
      resolvedTemporal
    );

    if (opDate) {
      initialDate = opDate;
    } else if (resolvedTemporal.valid && resolvedTemporal.startCalendarDate) {
      initialDate = resolvedTemporal.startCalendarDate;
    } else if (initialData.date) {
      initialDate = initialData.date;
    }

    if (resolvedTemporal.valid && resolvedTemporal.startTime) {
      initialTime = resolvedTemporal.startTime;
    } else if (initialData.startTime || initialData.time) {
      initialTime = String(initialData.startTime || initialData.time).substring(0, 5);
    }

    if (resolvedTemporal.valid && resolvedTemporal.durationMinutes) {
      resolvedMatchDuration = resolvedTemporal.durationMinutes;
    } else if (Number(initialData?.durationMinutes) > 0) {
      resolvedMatchDuration = Number(initialData.durationMinutes);
    }

    initialHostId = initialData.host_id || initialData.userId || '';
    initialClientName = initialData.userName || initialData.clientName || '';
    initialClientPhone = initialData.userPhone || initialData.clientPhone || '';
    initialClientEmail = initialData.userEmail || initialData.clientEmail || '';
    initialStatus = initialData.status || 'confirmado';
    initialPaymentStatus = initialData.payment_status || initialData.paymentStatus || 'pending';
    initialAmountPaid = Number(initialData.amount_paid ?? initialData.deposit ?? 0);
    initialNotes = initialData.notes || '';
  } else if (initialData && typeof initialData === 'object' && !isEvent) {
    if (initialData.date) initialDate = initialData.date;
    if (initialData.courtId || initialData.court_id) {
      initialCourtId = initialData.courtId || initialData.court_id;
    }
    if (initialData.startTime || initialData.time) {
      initialTime = String(initialData.startTime || initialData.time).substring(0, 5);
    } else {
      const win = getVenueScheduleWindow(scheduleSnapshot, initialDate);
      if (!win.isOpen || win.slots.length === 0) {
        initialTime = '';
      } else if (!win.slots.includes('18:00')) {
        initialTime = win.slots[0];
      }
    }
    initialAmountPaid = 0;
    initialPaymentStatus = 'pending';
  } else {
    const win = getVenueScheduleWindow(scheduleSnapshot, initialDate);
    if (!win.isOpen || win.slots.length === 0) {
      initialTime = '';
    } else if (!win.slots.includes('18:00')) {
      initialTime = win.slots[0];
    }
  }

  const currentCourt =
    courts.find((c) => String(c.id) === String(initialCourtId)) ||
    (courts.length > 0 ? courts[0] : null);
  let initialDuration =
    isRealMatch && resolvedMatchDuration
      ? resolvedMatchDuration
      : isPrefilledSlot && Number(initialData?.durationMinutes) > 0
      ? Number(initialData.durationMinutes)
      : getCourtDefaultDuration(currentCourt);

  // Si es nueva reserva con hora preseleccionada, adaptar duración al tiempo disponible hasta el cierre
  if (!isRealMatch && initialDate && initialTime && initialCourtId) {
    const durOptions = getAvailableDurationsForSlot({
      date: initialDate,
      time: initialTime,
      courtId: initialCourtId,
      existingBookings,
      selectedCourt: currentCourt,
      courts,
      venue: scheduleSnapshot,
    });
    const currentValid = durOptions.find((d) => d.duration === initialDuration && d.available);
    if (!currentValid) {
      const firstValid = [...durOptions]
        .sort((a, b) => b.duration - a.duration)
        .find((d) => d.available);
      if (firstValid) {
        initialDuration = firstValid.duration;
      }
    }
  }

  const courtPrice = Number(
    (isRealMatch ? initialData?.price ?? initialData?.price_total : undefined) ??
      getCourtPriceForDuration(currentCourt, initialDuration)
  );
  if (isRealMatch) {
    const hasExplicitPaid =
      initialData.amount_paid !== undefined || initialData.deposit !== undefined;
    if (
      !hasExplicitPaid &&
      initialPaymentStatus === 'partial' &&
      initialAmountPaid === 0 &&
      courtPrice > 0
    ) {
      initialAmountPaid = Math.round(courtPrice * 0.1);
    } else if (
      !hasExplicitPaid &&
      initialPaymentStatus === 'paid' &&
      initialAmountPaid === 0 &&
      courtPrice > 0
    ) {
      initialAmountPaid = courtPrice;
    }
  } else {
    initialAmountPaid = 0;
    initialPaymentStatus = 'pending';
  }

  const isEditingExisting = Boolean(isRealMatch && initialData?.id);
  return {
    isEvent,
    isPrefilledSlot,
    isRealMatch,
    isEditingExisting,
    scheduleSnapshot,
    initialCourtId,
    currentCourt,
    initialDate,
    initialTime,
    initialDuration,
    courtPrice,
    initialHostId,
    initialClientName,
    initialClientPhone,
    initialClientEmail,
    initialStatus,
    initialPaymentStatus,
    initialAmountPaid,
    initialNotes,
  };
}

export function canSwitchToCourtAtSlot(params: {
  date: string;
  time: string;
  courtId: string | number;
  excludeBookingId?: string | number;
  existingBookings: any[];
  courts: any[];
  venue: any;
}): boolean {
  if (!params.date || !params.time) return true;
  const targetCourt =
    params.courts.find((c) => String(c.id) === String(params.courtId)) || null;
  const opts = getAvailableDurationsForSlot({
    date: params.date,
    time: params.time,
    courtId: params.courtId,
    excludeBookingId: params.excludeBookingId,
    existingBookings: params.existingBookings,
    selectedCourt: targetCourt,
    courts: params.courts,
    venue: params.venue,
  });
  return opts.some((d) => d.available);
}

const DEFAULT_BOOKING_METHODS = ['Efectivo', 'Transferencia', 'Tarjeta', 'Pendiente'];

export function toBookingMethod(m?: string): BookingPaymentMethod {
  if (!m) return 'Efectivo';
  if (m === 'Tarjeta' || m === 'Credito' || m === 'Crédito') return 'Crédito';
  if (m === 'Transferencia') return 'Transferencia';
  if (m === 'Pendiente' || m === 'Fiado') return 'Pendiente';
  return 'Efectivo';
}

function loadStoredPaymentMethodsOrder(): string[] {
  if (typeof window !== 'undefined') {
    try {
      const saved = localStorage.getItem('jogo_payment_methods_order');
      if (saved) {
        const parsed = JSON.parse(saved);
        if (Array.isArray(parsed) && parsed.length > 0) {
          const normalized = parsed.map((m: string) =>
            m === 'Fiado' ? 'Pendiente' : m === 'Crédito' || m === 'Credito' ? 'Tarjeta' : m
          );
          DEFAULT_BOOKING_METHODS.forEach((d) => {
            if (!normalized.includes(d)) normalized.push(d);
          });
          return Array.from(new Set(normalized));
        }
      }
    } catch (e) {}
  }
  return [...DEFAULT_BOOKING_METHODS];
}

/**
 * Suscripción acotada a `[D - 1, D + 1]` para evaluación de disponibilidad y conflictos
 * en `CreateMatchModal`, reutilizando caché/listeners existentes y propagando errores explícitos.
 */
export function subscribeToModalAvailability(params: {
  complexId: string;
  targetDateStr: string;
  schedule: NormalizedComplexSchedule;
  users?: User[];
  adapter?: BookingQueryAdapter;
  onBookings: (bookings: Match[], range: BookingQueryDateRange) => void;
  onError: (error: BookingQueryError, range: BookingQueryDateRange) => void;
}): () => void {
  const cleanComplexId = String(params.complexId || '').trim();
  const range = resolveModalAvailabilityRange(params.targetDateStr, params.schedule);
  if (!cleanComplexId) {
    params.onBookings([], range);
    return () => {};
  }

  try {
    return subscribeToBookingsInDateRange(
      cleanComplexId,
      range.startDate,
      range.endDate,
      (bookings) => {
        params.onBookings(bookings, range);
      },
      {
        users: params.users,
        adapter: params.adapter,
        reuseCoveringListener: true,
        onError: (queryErr) => {
          params.onError(queryErr, range);
        },
      }
    );
  } catch (err) {
    const queryErr =
      err instanceof BookingQueryError
        ? err
        : new BookingQueryError(String(err), {
            code: 'unknown',
            operation: 'subscribe_range',
            complexId: cleanComplexId,
            range,
            cause: err,
          });
    params.onError(queryErr, range);
    return () => {};
  }
}

export function useCreateMatchModal({
  isOpen,
  onClose,
  courts,
  users = [],
  clientSourceMode,
  directoryQueryAdapter,
  bootstrapAdapter,
  onHydrateClientById,
  onValidateUniquePhone,
  isLoadingClients: propIsLoadingClients = false,
  clientsError: propClientsError = null,
  onRetryClients: propOnRetryClients,
  onCreate,
  onQuickAddUser,
  initialData,
  complexId = '',
  bookingQueryAdapter,
}: CreateMatchModalProps) {
  const { isStaff } = useFirebase();
  const providedUsers = Array.isArray(users) ? users : [];
  const cleanComplexId = String(complexId || '').trim();
  const resolvedClientSourceMode: 'directory' | 'provided' =
    clientSourceMode ??
    (Boolean(cleanComplexId) && providedUsers.length === 0 ? 'directory' : 'provided');
  const isDirectoryMode = resolvedClientSourceMode === 'directory' && Boolean(cleanComplexId);

  const [step, setStep] = useState<1 | 2>(1);
  const [bookingPayments, setBookingPayments] = useState<BookingPaymentRow[]>([
    { id: 'bpay_1', method: 'Pendiente', amount: '' },
  ]);

  const [data, setData] = useState<any>({
    court_id: '',
    host_id: '',
    clientName: '',
    clientPhone: '',
    clientEmail: '',
    date: '',
    time: '',
    status: 'confirmado',
    payment_status: 'pending',
    amount_paid: 0,
    notes: '',
  });

  const [venue, setVenue] = useState<any>(() =>
    complexId ? getCachedVenueProfile(complexId) : null
  );
  const complexSchedule = useMemo(() => normalizeComplexSchedule(venue), [venue]);

  const initialResolvedTemporal = useMemo(
    () =>
      resolveModalInitialTemporalState({
        initialData,
        courts,
        existingBookings: [],
        venueProfile: venue,
      }),
    [initialData, courts, venue]
  );

  const availabilityTargetDate = isValidYmd(data.date)
    ? String(data.date).trim()
    : initialResolvedTemporal.initialDate;

  const availabilityRange = useMemo(
    () => resolveModalAvailabilityRange(availabilityTargetDate, complexSchedule),
    [availabilityTargetDate, complexSchedule.timeZone]
  );

  const [existingBookings, setExistingBookings] = useState<any[]>(() => {
    if (!complexId) return [];
    const cached = getCachedBookingsCoveringRange(
      complexId,
      availabilityRange.startDate,
      availabilityRange.endDate,
      { users, includeStaleData: false }
    );
    return cached.coverage.isComplete ? cached.bookings : [];
  });
  const [isLoadingAvailability, setIsLoadingAvailability] = useState<boolean>(false);
  const [availabilityError, setAvailabilityError] = useState<BookingQueryError | null>(null);
  const [availabilityReloadSeq, setAvailabilityReloadSeq] = useState<number>(0);

  const retryAvailability = useCallback(() => {
    setAvailabilityReloadSeq((n) => n + 1);
  }, []);

  const userSearchInputRef = useRef<HTMLInputElement | null>(null);
  const [userSearch, setUserSearch] = useState('');
  const [debouncedUserSearch, setDebouncedUserSearch] = useState('');
  const [isSelectUserOpen, setIsSelectUserOpen] = useState(false);

  const [directoryItems, setDirectoryItems] = useState<UserDirectoryListItem[]>([]);
  const [directoryCursor, setDirectoryCursor] = useState<UsersDirectoryPageCursor | null>(null);
  const [hasMoreDirectoryClients, setHasMoreDirectoryClients] = useState(false);
  const [isLoadingDirectoryClients, setIsLoadingDirectoryClients] = useState(false);
  const [isLoadingMoreDirectoryClients, setIsLoadingMoreDirectoryClients] = useState(false);
  const [directoryClientsError, setDirectoryClientsError] = useState<Error | null>(null);
  const [directoryReloadSeq, setDirectoryReloadSeq] = useState(0);
  const [hydratedSelectedHost, setHydratedSelectedHost] = useState<User | null>(null);

  const [isAddingNewUser, setIsAddingNewUser] = useState(false);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const initialPaidOnOpenRef = useRef<number>(0);
  const hasUserEditedTemporalRef = useRef<boolean>(false);
  const lastSyncedVenueRef = useRef<any>(null);
  const originalSlotSignatureRef = useRef<{
    courtId: string;
    date: string;
    time: string;
    durationMinutes: number;
  } | null>(null);

  const [deleteBookingMenuRowId, setDeleteBookingMenuRowId] = useState<string | null>(null);
  const [isBookingPaymentSheetOpen, setIsBookingPaymentSheetOpen] = useState(false);
  const [editingBookingPaymentIndex, setEditingBookingPaymentIndex] = useState<number | null>(null);
  const [orderedBookingMethods, setOrderedBookingMethods] = useState<string[]>(
    loadStoredPaymentMethodsOrder
  );
  const [isBookingClientSearchOpen, setIsBookingClientSearchOpen] = useState(false);
  const bookingClientBoxRef = useRef<HTMLDivElement | null>(null);
  const bookingSheetDragControls = useDragControls();

  const retryDirectoryClients = useCallback(() => {
    setDirectoryReloadSeq((n) => n + 1);
  }, []);

  useEffect(() => {
    const trimmed = userSearch.trim();
    if (!trimmed) {
      setDebouncedUserSearch('');
      return;
    }
    const timer = setTimeout(() => {
      setDebouncedUserSearch(userSearch);
    }, 180);
    return () => clearTimeout(timer);
  }, [userSearch]);

  useEffect(() => {
    if (!isOpen || !isDirectoryMode || !cleanComplexId) {
      return;
    }
    const bump = () => setDirectoryReloadSeq((n) => n + 1);
    const unsubUsers = subscribeToUsersCacheInvalidation(cleanComplexId, bump);
    const unsubClients = subscribeToClientsCacheInvalidation(cleanComplexId, bump);
    return () => {
      unsubUsers();
      unsubClients();
    };
  }, [isOpen, isDirectoryMode, cleanComplexId]);

  useEffect(() => {
    if (!isOpen) {
      setDirectoryItems([]);
      setDirectoryCursor(null);
      setHasMoreDirectoryClients(false);
      setDirectoryClientsError(null);
      setIsLoadingDirectoryClients(false);
      setIsLoadingMoreDirectoryClients(false);
      setHydratedSelectedHost(null);
      return;
    }
  }, [isOpen]);

  useEffect(() => {
    if (!isOpen || !isDirectoryMode || !cleanComplexId) return;
    const shouldQueryDirectory =
      isSelectUserOpen || isBookingClientSearchOpen || debouncedUserSearch.trim().length > 0;
    if (!shouldQueryDirectory) return;

    const controller = new AbortController();
    setIsLoadingDirectoryClients(true);
    setDirectoryClientsError(null);
    setDirectoryCursor(null);
    setHasMoreDirectoryClients(false);

    fetchUsersDirectoryPage({
      complexId: cleanComplexId,
      search: debouncedUserSearch,
      pageSize: 15,
      forceRefresh: directoryReloadSeq > 0,
      temporalContext: venue ?? undefined,
      signal: controller.signal,
      adapter: directoryQueryAdapter,
      bootstrapAdapter,
    })
      .then((res) => {
        if (controller.signal.aborted) return;
        setDirectoryItems(res.items);
        setDirectoryCursor(res.nextCursor);
        setHasMoreDirectoryClients(res.hasMore);
        setIsLoadingDirectoryClients(false);
      })
      .catch((err: any) => {
        if (controller.signal.aborted || err?.name === 'AbortError') return;
        setDirectoryClientsError(
          err instanceof Error ? err : new Error(String(err || 'Error al cargar clientes'))
        );
        setIsLoadingDirectoryClients(false);
      });

    return () => {
      controller.abort();
    };
  }, [
    isOpen,
    isDirectoryMode,
    cleanComplexId,
    isSelectUserOpen,
    isBookingClientSearchOpen,
    debouncedUserSearch,
    directoryReloadSeq,
    directoryQueryAdapter,
    bootstrapAdapter,
    venue,
  ]);

  const handleLoadMoreDirectoryClients = useCallback(async () => {
    if (
      !isDirectoryMode ||
      !cleanComplexId ||
      !directoryCursor ||
      !hasMoreDirectoryClients ||
      isLoadingDirectoryClients ||
      isLoadingMoreDirectoryClients
    ) {
      return;
    }
    setIsLoadingMoreDirectoryClients(true);
    try {
      const res = await fetchUsersDirectoryPage({
        complexId: cleanComplexId,
        search: debouncedUserSearch,
        pageSize: 15,
        cursor: directoryCursor,
        temporalContext: venue ?? undefined,
        adapter: directoryQueryAdapter,
        bootstrapAdapter,
      });
      setDirectoryItems((prev) => {
        const seen = new Set(prev.map((item) => item.id));
        const next = [...prev];
        for (const item of res.items) {
          if (!seen.has(item.id)) {
            seen.add(item.id);
            next.push(item);
          }
        }
        return next;
      });
      setDirectoryCursor(res.nextCursor);
      setHasMoreDirectoryClients(res.hasMore);
    } catch (err: any) {
      if (err?.name !== 'AbortError') {
        setDirectoryClientsError(
          err instanceof Error ? err : new Error(String(err || 'Error al cargar más clientes'))
        );
      }
    } finally {
      setIsLoadingMoreDirectoryClients(false);
    }
  }, [
    isDirectoryMode,
    cleanComplexId,
    directoryCursor,
    hasMoreDirectoryClients,
    isLoadingDirectoryClients,
    isLoadingMoreDirectoryClients,
    debouncedUserSearch,
    venue,
    directoryQueryAdapter,
    bootstrapAdapter,
  ]);

  useEffect(() => {
    const cleanHostId = data?.host_id !== undefined && data?.host_id !== null ? String(data.host_id).trim() : '';
    const initialRawHostId = String(initialData?.host_id ?? initialData?.userId ?? '').trim();
    const isInitialExternalJogoHost = Boolean(
      initialData?.id &&
        initialData?.createdSource === 'jogo' &&
        cleanHostId &&
        cleanHostId === initialRawHostId
    );
    const matchingListedHost =
      directoryItems.find((item) => item.clientId === cleanHostId) || null;
    const isUnverifiedDerivedItem =
      matchingListedHost && matchingListedHost.kind === 'derived';

    if (
      !isOpen ||
      !isDirectoryMode ||
      !cleanComplexId ||
      !isValidPersistedUserId(cleanHostId) ||
      isInitialExternalJogoHost ||
      isUnverifiedDerivedItem
    ) {
      if (!cleanHostId || !isValidPersistedUserId(cleanHostId) || isInitialExternalJogoHost || isUnverifiedDerivedItem) {
        setHydratedSelectedHost(null);
      }
      return;
    }
    if (hydratedSelectedHost && String(hydratedSelectedHost.id) === cleanHostId) {
      return;
    }

    let cancelled = false;
    const hydratePromise = onHydrateClientById
      ? onHydrateClientById({ complexId: cleanComplexId, clientId: cleanHostId })
      : fetchClientById({ complexId: cleanComplexId, clientId: cleanHostId, allowHidden: true }).then(
          (res) => (res.client as User | null) ?? null
        );

    hydratePromise
      .then((client) => {
        if (cancelled || !client) return;
        setHydratedSelectedHost(client);
        setData((prev: any) => {
          if (!prev || String(prev.host_id || '').trim() !== cleanHostId) return prev;
          return {
            ...prev,
            clientName: client.name || prev.clientName || '',
            clientPhone: client.phone ?? prev.clientPhone ?? '',
            clientEmail: client.email ?? prev.clientEmail ?? '',
            canonicalId: client.canonicalId ?? prev.canonicalId,
            canonicalName: client.canonicalName ?? prev.canonicalName,
            historicalId: client.historicalId ?? prev.historicalId,
            historicalIds: client.historicalIds ?? prev.historicalIds,
          };
        });
      })
      .catch((err: any) => {
        if (!cancelled) {
          const code = String(err?.code || '').toLowerCase();
          if (!code.includes('permission-denied')) {
            console.warn('[useCreateMatchModal] Error hidratando cliente seleccionado:', err);
          }
        }
      });

    return () => {
      cancelled = true;
    };
  }, [
    isOpen,
    isDirectoryMode,
    cleanComplexId,
    data?.host_id,
    hydratedSelectedHost,
    onHydrateClientById,
    initialData?.id,
    initialData?.createdSource,
    initialData?.host_id,
    initialData?.userId,
    directoryItems,
  ]);

  // Escuchar cambios de orden de métodos emitidos globalmente
  useEffect(() => {
    const handleOrderChange = () => {
      const newOrder = loadStoredPaymentMethodsOrder();
      setOrderedBookingMethods(newOrder);
      setBookingPayments((prev) =>
        prev.length === 1 ? [{ ...prev[0], method: toBookingMethod(newOrder[0]) }] : prev
      );
    };
    window.addEventListener('jogo_payment_methods_order_changed', handleOrderChange);
    return () =>
      window.removeEventListener('jogo_payment_methods_order_changed', handleOrderChange);
  }, []);

  const handleSaveBookingMethodsOrder = (newOrder: string[]) => {
    const dedupedOrder = Array.from(new Set(newOrder));
    setOrderedBookingMethods(dedupedOrder);
    try {
      localStorage.setItem('jogo_payment_methods_order', JSON.stringify(dedupedOrder));
      window.dispatchEvent(new Event('jogo_payment_methods_order_changed'));
    } catch (e) {}
    setBookingPayments((prev) =>
      prev.length === 1 ? [{ ...prev[0], method: toBookingMethod(dedupedOrder[0]) }] : prev
    );
  };

  // Suscripción en tiempo real al perfil del complejo
  useEffect(() => {
    if (!complexId) {
      setVenue(null);
      return;
    }
    const cachedVenue = getCachedVenueProfile(complexId);
    setVenue(cachedVenue || null);
    if (!isOpen) return;
    const unsubVenue = subscribeToVenueProfile(complexId, (profile) => {
      if (profile) setVenue(profile);
    });
    return () => {
      unsubVenue();
    };
  }, [isOpen, complexId]);

  // Suscripción acotada [D - 1, D + 1] para disponibilidad y conflictos sin descargar historial completo
  useEffect(() => {
    const cleanComplexId = String(complexId || '').trim();
    if (!cleanComplexId) {
      setExistingBookings([]);
      setIsLoadingAvailability(false);
      setAvailabilityError(null);
      return;
    }

    const cached = getCachedBookingsCoveringRange(
      cleanComplexId,
      availabilityRange.startDate,
      availabilityRange.endDate,
      { users, includeStaleData: false }
    );
    if (cached.coverage.isComplete) {
      setExistingBookings(cached.bookings);
      setIsLoadingAvailability(false);
    } else {
      setExistingBookings([]);
      setIsLoadingAvailability(Boolean(isOpen));
    }
    setAvailabilityError(null);

    if (!isOpen) return;

    let cancelled = false;
    const unsubBookings = subscribeToModalAvailability({
      complexId: cleanComplexId,
      targetDateStr: availabilityTargetDate,
      schedule: complexSchedule,
      users,
      adapter: bookingQueryAdapter,
      onBookings: (bList) => {
        if (cancelled) return;
        setExistingBookings(Array.isArray(bList) ? bList : []);
        setAvailabilityError(null);
        setIsLoadingAvailability(false);
      },
      onError: (queryErr) => {
        if (cancelled) return;
        setAvailabilityError(queryErr);
        setIsLoadingAvailability(false);
      },
    });

    return () => {
      cancelled = true;
      unsubBookings();
    };
  }, [
    isOpen,
    complexId,
    availabilityRange.startDate,
    availabilityRange.endDate,
    availabilityReloadSeq,
    bookingQueryAdapter,
  ]);

  const setModalData: React.Dispatch<React.SetStateAction<any>> = useCallback((updater) => {
    setData((prev: any) => {
      const next = typeof updater === 'function' ? updater(prev) : updater;
      if (
        next &&
        prev &&
        (next.date !== prev.date ||
          next.time !== prev.time ||
          String(next.court_id) !== String(prev.court_id) ||
          Number(next.durationMinutes) !== Number(prev.durationMinutes))
      ) {
        hasUserEditedTemporalRef.current = true;
      }
      return next;
    });
  }, []);

  // Inicialización de datos al abrir o cambiar initialData
  useEffect(() => {
    if (!isOpen) return;
    hasUserEditedTemporalRef.current = false;

    const venueSnapshot = venue || (complexId ? getCachedVenueProfile(complexId) : null);
    lastSyncedVenueRef.current = venueSnapshot;
    const resolved = resolveModalInitialTemporalState({
      initialData,
      courts,
      existingBookings,
      venueProfile: venueSnapshot,
    });

    const {
      isRealMatch,
      isEditingExisting,
      initialCourtId,
      initialDate,
      initialTime,
      initialDuration,
      courtPrice,
      initialHostId,
      initialClientName,
      initialClientPhone,
      initialClientEmail,
      initialStatus,
      initialPaymentStatus,
      initialAmountPaid,
      initialNotes,
    } = resolved;

    initialPaidOnOpenRef.current = isEditingExisting
      ? Math.max(0, Number(initialAmountPaid) || 0)
      : 0;
    originalSlotSignatureRef.current = isEditingExisting
      ? {
          courtId: String(initialCourtId),
          date: initialDate,
          time: initialTime,
          durationMinutes: initialDuration,
        }
      : null;

    setErrorMessage(null);
    setData({
      id: isRealMatch ? initialData.id : undefined,
      court_id: initialCourtId,
      host_id: initialHostId,
      clientName: initialClientName,
      clientPhone: initialClientPhone,
      clientEmail: initialClientEmail,
      date: initialDate,
      time: initialTime,
      durationMinutes: initialDuration,
      status: initialStatus,
      payment_status: initialPaymentStatus,
      amount_paid: initialAmountPaid,
      notes: initialNotes,
    });

    if (!isEditingExisting) {
      setIsSelectUserOpen(true);
      setTimeout(() => {
        userSearchInputRef.current?.focus();
      }, 120);
    } else {
      setIsSelectUserOpen(false);
    }

    setUserSearch('');
    setStep(1);
    const defaultMethod = toBookingMethod(orderedBookingMethods[0]);
    if (isEditingExisting) {
      if (initialAmountPaid > 0 && initialAmountPaid < courtPrice) {
        setBookingPayments([
          { id: `bpay_${Date.now()}_1`, method: 'Efectivo', amount: initialAmountPaid },
          {
            id: `bpay_${Date.now()}_2`,
            method: 'Pendiente',
            amount: courtPrice - initialAmountPaid,
          },
        ]);
      } else if (
        (initialPaymentStatus === 'paid' || initialPaymentStatus === 'pagado') &&
        initialAmountPaid >= courtPrice
      ) {
        setBookingPayments([
          { id: `bpay_${Date.now()}`, method: 'Efectivo', amount: initialAmountPaid },
        ]);
      } else if (initialAmountPaid > 0) {
        setBookingPayments([
          { id: `bpay_${Date.now()}`, method: 'Efectivo', amount: initialAmountPaid },
        ]);
      } else {
        setBookingPayments([
          {
            id: `bpay_${Date.now()}`,
            method: 'Pendiente',
            amount: courtPrice > 0 ? courtPrice : '',
          },
        ]);
      }
    } else {
      setBookingPayments([
        { id: `bpay_${Date.now()}`, method: defaultMethod, amount: '' },
      ]);
    }
  }, [isOpen, initialData, courts]);

  // Re-sincronizar campos temporales cuando llega el perfil del complejo de forma asíncrona
  // sin pisar cambios manuales hechos por el usuario tras abrir el modal
  useEffect(() => {
    if (
      !isOpen ||
      !venue ||
      hasUserEditedTemporalRef.current ||
      lastSyncedVenueRef.current === venue
    ) {
      return;
    }
    lastSyncedVenueRef.current = venue;

    const resolved = resolveModalInitialTemporalState({
      initialData,
      courts,
      existingBookings,
      venueProfile: venue,
    });

    if (resolved.isEditingExisting) {
      originalSlotSignatureRef.current = {
        courtId: String(resolved.initialCourtId),
        date: resolved.initialDate,
        time: resolved.initialTime,
        durationMinutes: resolved.initialDuration,
      };
    }

    setData((prev: any) => {
      if (
        prev.date === resolved.initialDate &&
        prev.time === resolved.initialTime &&
        Number(prev.durationMinutes) === resolved.initialDuration
      ) {
        return prev;
      }
      return {
        ...prev,
        date: resolved.initialDate,
        time: resolved.initialTime,
        durationMinutes: resolved.initialDuration,
      };
    });

    if (resolved.isEditingExisting && initialPaidOnOpenRef.current <= 0) {
      setBookingPayments((prev) =>
        prev.length === 1 && prev[0].method === 'Pendiente'
          ? [{ ...prev[0], amount: resolved.courtPrice > 0 ? resolved.courtPrice : '' }]
          : prev
      );
    }
  }, [isOpen, venue, initialData, courts]);

  const isJogoCreated = Boolean(
    (initialData || data)?.createdSource === 'jogo' ||
      (initialData as any)?.originalDoc?.createdSource === 'jogo'
  );
  const selectedCourt =
    courts.find((c) => String(c.id) === String(data.court_id)) ||
    (courts.length > 0 ? courts[0] : null);
  const selectedDuration =
    Number(data.durationMinutes) || getCourtDefaultDuration(selectedCourt);
  const priceTotal = getCourtPriceForDuration(selectedCourt, selectedDuration);

  const scheduleWindow = useMemo(
    () => getVenueScheduleWindow(complexSchedule, data.date),
    [complexSchedule, data.date]
  );
  const allHalfHourSlots = scheduleWindow.slots;
  const isClosedDay = Boolean(data.date && !scheduleWindow.isOpen);

  const isUnchangedHistoricalSlot = useMemo(() => {
    if (!data.id || !originalSlotSignatureRef.current) return false;
    const orig = originalSlotSignatureRef.current;
    return (
      String(data.court_id) === orig.courtId &&
      data.date === orig.date &&
      data.time === orig.time &&
      selectedDuration === orig.durationMinutes
    );
  }, [data.id, data.court_id, data.date, data.time, selectedDuration]);

  const getAvailableHours = useCallback(
    (durationOverride?: number) => {
      if (availabilityError) return [];
      return getAvailableBookingHours({
        allHalfHourSlots,
        durationMinutes: durationOverride ?? selectedDuration,
        date: data.date,
        courtId: data.court_id,
        excludeBookingId: data.id,
        existingBookings,
        selectedCourt,
        courts,
        venue: complexSchedule,
      });
    },
    [
      availabilityError,
      allHalfHourSlots,
      selectedDuration,
      data.date,
      data.court_id,
      data.id,
      existingBookings,
      selectedCourt,
      courts,
      complexSchedule,
    ]
  );

  const availableHours = useMemo(() => getAvailableHours(), [getAvailableHours]);
  const displayHours = availableHours;

  const durationOptions = useMemo(
    () =>
      getAvailableDurationsForSlot({
        date: data.date,
        time: data.time,
        courtId: data.court_id,
        excludeBookingId: data.id,
        existingBookings,
        selectedCourt,
        courts,
        venue: complexSchedule,
      }),
    [
      data.date,
      data.time,
      data.court_id,
      data.id,
      existingBookings,
      selectedCourt,
      courts,
      complexSchedule,
    ]
  );

  const isCourtOccupiedForTime = useCallback(
    (courtId: string | number) =>
      isCourtOccupiedAtBookingTime({
        courtId,
        date: data.date,
        time: data.time,
        durationMinutes: selectedDuration,
        excludeBookingId: data.id,
        existingBookings,
        courts,
        venue: complexSchedule,
      }),
    [data.date, data.time, data.id, existingBookings, courts, selectedDuration, complexSchedule]
  );

  const isCourtSwitchDisabled = useCallback(
    (courtId: string | number) =>
      !canSwitchToCourtAtSlot({
        date: data.date,
        time: data.time,
        courtId,
        excludeBookingId: data.id,
        existingBookings,
        courts,
        venue: complexSchedule,
      }),
    [data.date, data.time, data.id, existingBookings, courts, complexSchedule]
  );

  // Sincronización reactiva cuando cambia fecha, cancha o configuración horaria del complejo
  useEffect(() => {
    if (!isOpen || !data.date || !data.court_id) return;
    if (isLoadingAvailability || availabilityError) return;
    if (isUnchangedHistoricalSlot) return;

    if (!scheduleWindow.isOpen || allHalfHourSlots.length === 0) {
      if (data.time) {
        setData((prev: any) => ({ ...prev, time: '' }));
      }
      return;
    }

    if (data.time && availableHours.includes(data.time)) {
      return;
    }

    // Si el horario elegido sigue dentro de la ventana pero no cabe la duración actual
    // (ej. 01:30 con cierre 02:00 cuando default era 60/90 min), intentar adaptar a una duración válida
    if (data.time && allHalfHourSlots.includes(data.time)) {
      const validForCurrentTime = [...durationOptions]
        .sort((a, b) => b.duration - a.duration)
        .find((opt) => opt.available);
      if (validForCurrentTime && validForCurrentTime.duration !== selectedDuration) {
        setData((prev: any) => ({
          ...prev,
          durationMinutes: validForCurrentTime.duration,
        }));
        return;
      }
    }

    if (availableHours.length > 0) {
      setData((prev: any) => ({ ...prev, time: availableHours[0] }));
    } else {
      // Buscar en orden descendente [60, 30] si alguna duración menor tiene disponibilidad en el día
      const fallbackDurations = [60, 30].filter((d) => d < selectedDuration);
      let adapted = false;
      for (const dur of fallbackDurations) {
        const fallbackHours = getAvailableHours(dur);
        if (fallbackHours.length > 0) {
          setData((prev: any) => ({
            ...prev,
            time: fallbackHours[0],
            durationMinutes: dur,
          }));
          adapted = true;
          break;
        }
      }
      if (!adapted && data.time) {
        setData((prev: any) => ({ ...prev, time: '' }));
      }
    }
  }, [
    isOpen,
    data.date,
    data.court_id,
    data.time,
    selectedDuration,
    isLoadingAvailability,
    availabilityError,
    isUnchangedHistoricalSlot,
    scheduleWindow.isOpen,
    allHalfHourSlots,
    availableHours,
    durationOptions,
    getAvailableHours,
  ]);

  // Cálculos reactivos de pagos mixtos para la reserva (Paso 2)
  const totalAssignedBookingPayments = useMemo(() => {
    return bookingPayments.reduce((sum, p) => sum + (Number(p.amount) || 0), 0);
  }, [bookingPayments]);

  const bookingDiff = totalAssignedBookingPayments - priceTotal;
  const isBookingSobra = priceTotal > 0 && bookingDiff > 0.01;
  const isBookingFalta = priceTotal > 0 && bookingDiff < -0.01;
  const bookingSobrante = Math.max(0, bookingDiff);
  const bookingFaltante = Math.max(0, -bookingDiff);
  const isBookingMathExact = priceTotal > 0 && Math.abs(bookingDiff) < 0.01;

  const handleAddNewBookingPaymentMethod = (
    methodToUse?: 'Efectivo' | 'Transferencia' | 'Crédito' | 'Pendiente'
  ) => {
    const available: Array<'Efectivo' | 'Transferencia' | 'Crédito' | 'Pendiente'> = [
      'Efectivo',
      'Transferencia',
      'Crédito',
      'Pendiente',
    ];
    let selMethod = methodToUse;
    if (!selMethod) {
      selMethod =
        available.find((m) => !bookingPayments.some((p) => p.method === m)) ||
        'Transferencia';
    }
    const newAmt = bookingFaltante > 0 ? bookingFaltante : 0;
    setBookingPayments((prev) => [
      ...prev,
      {
        id: `bpay_${Date.now()}_${Math.random().toString(36).substring(2, 6)}`,
        method: selMethod!,
        amount: newAmt,
      },
    ]);
  };

  const handleChangeBookingBlockMethod = (
    index: number,
    newMethod: 'Efectivo' | 'Transferencia' | 'Crédito' | 'Pendiente'
  ) => {
    setBookingPayments((prev) => {
      const copy = [...prev];
      if (copy[index]) {
        copy[index] = { ...copy[index], method: newMethod };
      }
      return copy;
    });
  };

  const handleRemoveBookingPaymentBlock = (id: string) => {
    if (bookingPayments.length <= 1) return;
    setBookingPayments((prev) => prev.filter((p) => p.id !== id));
  };

  const handleAutocorrectBookingSobrante = () => {
    if (bookingPayments.length === 1) {
      setBookingPayments([{ ...bookingPayments[0], amount: priceTotal }]);
    } else {
      setBookingPayments((prev) => {
        const copy = [...prev];
        const last = copy[copy.length - 1];
        const curAmt = Number(last.amount) || 0;
        copy[copy.length - 1] = {
          ...last,
          amount: Math.max(0, curAmt - bookingSobrante),
        };
        return copy;
      });
    }
  };

  const validateSlotSelection = (): string | null => {
    if (!data.date) return 'Por favor seleccioná una fecha.';
    if (!data.time) return 'Por favor seleccioná un horario.';
    if (!data.court_id) return 'Por favor seleccioná una cancha.';

    const isCancelled = data.status === 'cancelado' || data.status === 'cancelled';
    if (isCancelled || isUnchangedHistoricalSlot) {
      return null;
    }

    if (availabilityError) {
      return `No se pudo verificar la disponibilidad (${availabilityError.message}). Reintentá antes de guardar.`;
    }
    if (isLoadingAvailability) {
      return 'Verificando disponibilidad para la fecha seleccionada...';
    }

    const persistedCheck = resolveBookingForPersistence(
      {
        date: data.date,
        startTime: data.time,
        durationMinutes: selectedDuration,
      },
      complexSchedule,
      { enforceOperationalWindow: true }
    );

    if (!isResolvedBookingPersistence(persistedCheck)) {
      return 'reason' in persistedCheck
        ? persistedCheck.reason
        : 'Este horario está fuera de la franja horaria del complejo.';
    }

    if (isCourtOccupiedForTime(data.court_id)) {
      return 'La cancha seleccionada ya está ocupada en ese horario. Por favor elegí otra cancha.';
    }

    if (!availableHours.includes(data.time)) {
      return 'Este horario ya no está disponible. Elegí otro.';
    }

    return null;
  };

  const handleProceedToPayment = () => {
    setErrorMessage(null);
    if (!data.host_id && !data.clientName) {
      setErrorMessage('Por favor elegí o creá un cliente.');
      return;
    }

    const slotErr = validateSlotSelection();
    if (slotErr) {
      setErrorMessage(slotErr);
      return;
    }

    const defaultMethod = toBookingMethod(orderedBookingMethods[0]);
    if (!data.id) {
      if (
        bookingPayments.length <= 1 &&
        (bookingPayments[0]?.amount === '' || Number(bookingPayments[0]?.amount) === 0)
      ) {
        setBookingPayments([
          {
            id: bookingPayments[0]?.id || `bpay_${Date.now()}`,
            method: defaultMethod,
            amount: '',
          },
        ]);
      }
    } else {
      if (
        bookingPayments.length <= 1 &&
        (bookingPayments[0]?.amount === '' || Number(bookingPayments[0]?.amount) === 0)
      ) {
        setBookingPayments([
          {
            id: `bpay_${Date.now()}`,
            method: toBookingMethod(bookingPayments[0]?.method) || defaultMethod,
            amount: priceTotal,
          },
        ]);
      }
    }
    setStep(2);
  };

  const handleSubmit = async () => {
    setErrorMessage(null);
    if (!data.time) {
      setErrorMessage('Por favor elegí un horario.');
      return;
    }
    if (!data.court_id) {
      setErrorMessage('Por favor seleccioná una cancha.');
      return;
    }

    const isCancelled = data.status === 'cancelado' || data.status === 'cancelled';

    if (!isCancelled) {
      const slotErr = validateSlotSelection();
      if (slotErr) {
        setErrorMessage(slotErr);
        return;
      }
    }

    const finalPayments = [...bookingPayments];
    if (!isCancelled && priceTotal > 0) {
      if (isBookingFalta) {
        setErrorMessage(
          `Faltan $${bookingFaltante.toLocaleString()} por asignar para completar el total de la reserva ($${priceTotal.toLocaleString()}).`
        );
        return;
      }
      if (isBookingSobra) {
        const cashIdx = finalPayments.map((p) => p.method).lastIndexOf('Efectivo');
        const targetIdx = cashIdx >= 0 ? cashIdx : finalPayments.length - 1;
        const curAmt = Number(finalPayments[targetIdx]?.amount) || 0;
        finalPayments[targetIdx] = {
          ...finalPayments[targetIdx],
          amount: Math.max(0, curAmt - bookingSobrante),
        };
      }
    }

    const directorySelectorUsersList = directoryItems.map(mapDirectoryItemToSelectorUser);
    const activeUsersPool = isDirectoryMode ? directorySelectorUsersList : providedUsers;
    const selectedHost =
      (hydratedSelectedHost && String(hydratedSelectedHost.id) === String(data.host_id)
        ? hydratedSelectedHost
        : undefined) ||
      activeUsersPool.find((u) => String(u.id) === String(data.host_id)) ||
      providedUsers.find((u) => String(u.id) === String(data.host_id));
    const hasPendingPayment = finalPayments.some(
      (p) => p.method === 'Pendiente' && (Number(p.amount) || 0) > 0
    );

    let resolvedHostId: string;
    try {
      resolvedHostId = resolveValidatedBookingHostId({
        selectedHost,
        hostId: data.host_id,
        hasPendingPayment,
        isCancelled,
      });
    } catch (hostErr: any) {
      setErrorMessage(
        hostErr?.message || 'Es obligatorio asociar un cliente válido para confirmar la reserva.'
      );
      return;
    }

    const enforceWindow = !isCancelled && !isUnchangedHistoricalSlot;
    const temporalResolution = resolveBookingForPersistence(
      {
        date: data.date,
        startTime: data.time,
        durationMinutes: selectedDuration,
      },
      complexSchedule,
      { enforceOperationalWindow: enforceWindow }
    );

    if (!isResolvedBookingPersistence(temporalResolution)) {
      setErrorMessage(
        'reason' in temporalResolution
          ? temporalResolution.reason
          : 'Este horario no es válido para la configuración del complejo.'
      );
      return;
    }

    const clientName = selectedHost?.name || data.clientName || 'Cliente';
    const clientPhone = selectedHost?.phone || data.clientPhone || '';
    const clientEmail = selectedHost?.email || data.clientEmail || '';

    const startAtMs = temporalResolution.temporal.startAtMs!;
    const endAtMs = temporalResolution.temporal.endAtMs!;
    const endTimeStr = temporalResolution.persistedEndTime;
    const courtName = selectedCourt?.name || 'Cancha';

    const paidAmount = finalPayments
      .filter((p) => p.method !== 'Pendiente')
      .reduce((s, p) => s + (Number(p.amount) || 0), 0);
    const pendingAmount = finalPayments
      .filter((p) => p.method === 'Pendiente')
      .reduce((s, p) => s + (Number(p.amount) || 0), 0);

    const mapMethod = (m: string): FinancialPaymentMethod => {
      const lower = m.toLowerCase();
      if (lower.includes('transf') || lower === 'transfer') return 'transfer';
      if (lower.includes('crédito') || lower.includes('tarjeta') || lower === 'credit')
        return 'credit';
      return 'cash';
    };

    const paidPayments = finalPayments
      .filter((p) => p.method !== 'Pendiente' && (Number(p.amount) || 0) > 0)
      .map((p) => ({
        amount: Number(p.amount),
        paymentMethod: mapMethod(p.method),
        notes: `Cobro reserva (${p.method}) · ${clientName}`,
      }));

    const isEditing = Boolean(data.id);
    const previousDeposit = isEditing ? initialPaidOnOpenRef.current : 0;

    if (!isCancelled && isEditing && previousDeposit > 0) {
      if (priceTotal > 0 && priceTotal + 0.01 < previousDeposit) {
        setErrorMessage(
          `El nuevo precio ($${priceTotal.toLocaleString()}) no puede ser menor al importe ya cobrado ($${previousDeposit.toLocaleString()}). Para devolver dinero, usá Cancelar reserva.`
        );
        return;
      }
      if (paidAmount + 0.01 < previousDeposit) {
        setErrorMessage(
          `No podés reducir los cobros ya registrados ($${previousDeposit.toLocaleString()}). Para registrar una devolución, usá Cancelar reserva.`
        );
        return;
      }
    }

    const deltaPaid = isEditing
      ? Math.max(0, Number((paidAmount - previousDeposit).toFixed(2)))
      : paidAmount;

    let deltaPayments = paidPayments;
    if (isEditing) {
      let remainingToSkip = previousDeposit;
      deltaPayments = [];
      for (const p of paidPayments) {
        if (remainingToSkip >= p.amount) {
          remainingToSkip -= p.amount;
        } else if (remainingToSkip > 0) {
          deltaPayments.push({
            ...p,
            amount: Number((p.amount - remainingToSkip).toFixed(2)),
          });
          remainingToSkip = 0;
        } else {
          deltaPayments.push(p);
        }
      }
    }

    const effectiveTotalPaid = isEditing
      ? Math.max(previousDeposit, paidAmount)
      : paidAmount;
    const paymentStatus = isCancelled
      ? 'cancelled'
      : effectiveTotalPaid >= priceTotal && priceTotal > 0
      ? 'pagado'
      : effectiveTotalPaid > 0
      ? 'seña'
      : 'pendiente';

    setIsSubmitting(true);
    try {
      const resolvedCanonId = selectedHost?.canonicalId || data.canonicalId;
      const resolvedCanonName = selectedHost?.canonicalName || data.canonicalName;
      const resolvedHistId = selectedHost?.historicalId || data.historicalId;
      const resolvedHistIds = selectedHost?.historicalIds || data.historicalIds;

      const startParts = temporalResolution.startParts;
      const endParts = temporalResolution.endParts;

      await onCreate({
        ...data,
        courtId: data.court_id,
        courtName,
        clientName,
        userName: clientName,
        host_name: clientName,
        clientPhone,
        userPhone: clientPhone,
        host_phone: clientPhone,
        clientEmail,
        userEmail: clientEmail,
        userId: resolvedHostId,
        host_id: resolvedHostId,
        date: data.date,
        startTime: temporalResolution.persistedStartTime,
        endTime: endTimeStr,
        start_time: `${startParts.ymd}T${startParts.hhmm}:00`,
        end_time: `${endParts.ymd}T${endParts.hhmm}:00`,
        durationMinutes: temporalResolution.persistedDurationMinutes,
        price: priceTotal,
        price_total: priceTotal,
        deposit: effectiveTotalPaid,
        amount_paid: effectiveTotalPaid,
        hostAmountPaid: effectiveTotalPaid,
        host_amount_paid: effectiveTotalPaid,
        amountPending: pendingAmount,
        ...(isEditing
          ? {
              previousDeposit,
              deltaPaid,
              deltaPayments,
              ...(deltaPaid > 0
                ? { idempotencyKey: `booking_edit_${data.id}_${Date.now()}` }
                : {}),
            }
          : {
              payments: paidPayments,
            }),
        status: isCancelled
          ? 'cancelado'
          : endAtMs <= Date.now()
          ? 'jugado'
          : 'confirmado',
        paymentStatus,
        payment_status: paymentStatus,
        notes: data.notes || '',
        ...(resolvedCanonId ? { canonicalId: resolvedCanonId } : {}),
        ...(resolvedCanonName ? { canonicalName: resolvedCanonName } : {}),
        ...(resolvedHistId ? { historicalId: resolvedHistId } : {}),
        ...(Array.isArray(resolvedHistIds) && resolvedHistIds.length > 0
          ? { historicalIds: resolvedHistIds }
          : {}),
      });
      onClose();
    } catch (err: any) {
      console.error('Error al guardar la reserva:', err);
      setErrorMessage(err?.message || 'Este horario ya no está disponible. Elegí otro.');
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleSaveFromNewUserModal = async (userData: any) => {
    const resolvedModalCountryCode = resolveComplexPhoneCountryCode(
      venue || (cleanComplexId ? getCachedVenueProfile(cleanComplexId) : null)
    );
    if (isDirectoryMode && cleanComplexId) {
      if (onValidateUniquePhone) {
        await onValidateUniquePhone({
          complexId: cleanComplexId,
          phone: String(userData?.phone || ''),
          ...(resolvedModalCountryCode ? { countryCode: resolvedModalCountryCode } : {}),
        });
      } else {
        await validateUniquePhoneForClient({
          complexId: cleanComplexId,
          phone: String(userData?.phone || ''),
          countryCode: resolvedModalCountryCode || undefined,
          directoryAdapter: directoryQueryAdapter,
        });
      }
    }

    const { assignedId, userPayload } = await executeQuickAddUserFlow({
      userData,
      onQuickAddUser,
    });

    const createdUser: User = {
      id: assignedId,
      name: userPayload.name,
      phone: userPayload.phone,
      email: userPayload.email,
      status: userPayload.status || 'activo',
    };
    setHydratedSelectedHost(createdUser);
    if (isDirectoryMode) {
      setDirectoryReloadSeq((n) => n + 1);
    }

    setData((prev: any) => ({
      ...prev,
      host_id: assignedId,
      userId: assignedId,
      clientName: userPayload.name,
      clientPhone: userPayload.phone,
      clientEmail: userPayload.email,
    }));
    setIsAddingNewUser(false);
  };

  const handleCourtChange = (newCourtId: string) => {
    const court = courts.find((c) => String(c.id) === String(newCourtId));
    let nextDuration = !data.id ? getCourtDefaultDuration(court) : selectedDuration;

    if (data.date && data.time) {
      const nextDurOptions = getAvailableDurationsForSlot({
        date: data.date,
        time: data.time,
        courtId: newCourtId,
        excludeBookingId: data.id,
        existingBookings,
        selectedCourt: court,
        courts,
        venue: complexSchedule,
      });
      if (!nextDurOptions.some((d) => d.available)) {
        return;
      }
      const isNextValid = nextDurOptions.some(
        (d) => d.duration === nextDuration && d.available
      );
      if (!isNextValid) {
        const bestValid = [...nextDurOptions]
          .sort((a, b) => b.duration - a.duration)
          .find((d) => d.available);
        if (bestValid) {
          nextDuration = bestValid.duration;
        }
      }
    }

    hasUserEditedTemporalRef.current = true;
    const newPrice = getCourtPriceForDuration(court, nextDuration);
    setData((prev: any) => ({
      ...prev,
      court_id: newCourtId,
      durationMinutes: nextDuration,
    }));
    if (data.id && initialPaidOnOpenRef.current <= 0 && bookingPayments.length <= 1) {
      setBookingPayments([
        { id: `bpay_${Date.now()}`, method: 'Pendiente', amount: newPrice },
      ]);
    }
  };

  const directorySelectorUsers = useMemo(
    () => directoryItems.map(mapDirectoryItemToSelectorUser),
    [directoryItems]
  );

  const selectedHost =
    (hydratedSelectedHost && String(hydratedSelectedHost.id) === String(data.host_id)
      ? hydratedSelectedHost
      : undefined) ||
    (isDirectoryMode ? directorySelectorUsers : providedUsers).find(
      (u) => String(u.id) === String(data.host_id)
    ) ||
    providedUsers.find((u) => String(u.id) === String(data.host_id));

  const hasClient = Boolean(
    (selectedHost && selectedHost.id) ||
      (data.clientName && String(data.clientName).trim())
  );
  const clientDisplayName = selectedHost?.name || data.clientName || '';
  const clientDisplayPhone = selectedHost?.phone || data.clientPhone || '';
  const hasPendingBookingPayment = bookingPayments.some(
    (p) => p.method === 'Pendiente' && (Number(p.amount) || 0) > 0
  );
  const isBookingClientBlocked = hasPendingBookingPayment && !hasClient;
  const canConfirmBooking =
    (isBookingMathExact || isBookingSobra) &&
    !isBookingClientBlocked &&
    !isSubmitting &&
    priceTotal > 0;

  const endTimeStr = useMemo(() => {
    if (data.date && data.time) {
      const check = resolveBookingForPersistence(
        {
          date: data.date,
          startTime: data.time,
          durationMinutes: selectedDuration,
        },
        complexSchedule,
        { enforceOperationalWindow: false }
      );
      if (isResolvedBookingPersistence(check)) {
        return check.persistedEndTime;
      }
      const parts = utcMsToZonedParts(Date.now(), complexSchedule.timeZone);
      void parts;
    }
    return computeEndTime(data.time || '18:00', selectedDuration);
  }, [data.date, data.time, selectedDuration, complexSchedule]);

  const filteredUsers = useMemo(() => {
    if (isDirectoryMode) {
      return directorySelectorUsers;
    }
    return providedUsers.filter((u) => {
      if (!u || isUserHiddenForComplex(u, complexId)) return false;
      if (!userSearch) return true;
      const term = userSearch.toLowerCase();
      return (
        u.name.toLowerCase().includes(term) ||
        (u.canonicalName && u.canonicalName.toLowerCase().includes(term)) ||
        (u.phone && u.phone.includes(term))
      );
    });
  }, [isDirectoryMode, directorySelectorUsers, providedUsers, complexId, userSearch]);

  const effectiveIsLoadingClients = isDirectoryMode
    ? isLoadingDirectoryClients
    : Boolean(propIsLoadingClients);
  const effectiveClientsError = isDirectoryMode ? directoryClientsError : propClientsError ?? null;
  const effectiveRetryClients = isDirectoryMode ? retryDirectoryClients : propOnRetryClients;
  const hasMoreClients = isDirectoryMode ? hasMoreDirectoryClients : false;
  const isLoadingMoreClients = isDirectoryMode ? isLoadingMoreDirectoryClients : false;
  const onLoadMoreClients = isDirectoryMode ? handleLoadMoreDirectoryClients : undefined;

  return {
    isStaff,
    isDirectoryMode,
    step,
    setStep,
    data,
    setData: setModalData,
    selectedCourt,
    selectedDuration,
    durationOptions,
    priceTotal,
    allHalfHourSlots,
    displayHours,
    isClosedDay,
    isLoadingAvailability,
    availabilityError,
    retryAvailability,
    isJogoCreated,
    endTimeStr,
    errorMessage,
    setErrorMessage,
    isSubmitting,
    isSelectUserOpen,
    setIsSelectUserOpen,
    userSearch,
    setUserSearch,
    userSearchInputRef,
    filteredUsers,
    effectiveIsLoadingClients,
    effectiveClientsError,
    effectiveRetryClients,
    hasMoreClients,
    isLoadingMoreClients,
    onLoadMoreClients,
    isAddingNewUser,
    setIsAddingNewUser,
    hasClient,
    clientDisplayName,
    clientDisplayPhone,
    isBookingClientBlocked,
    isBookingClientSearchOpen,
    setIsBookingClientSearchOpen,
    bookingClientBoxRef,
    bookingPayments,
    setBookingPayments,
    bookingFaltante,
    bookingSobrante,
    isBookingFalta,
    isBookingMathExact,
    canConfirmBooking,
    deleteBookingMenuRowId,
    setDeleteBookingMenuRowId,
    isBookingPaymentSheetOpen,
    setIsBookingPaymentSheetOpen,
    editingBookingPaymentIndex,
    setEditingBookingPaymentIndex,
    orderedBookingMethods,
    bookingSheetDragControls,
    isCourtOccupiedForTime,
    isCourtSwitchDisabled,
    complexCountryCode: resolveComplexPhoneCountryCode(
      venue || (complexId ? getCachedVenueProfile(complexId) : null)
    ),
    handleCourtChange,
    handleProceedToPayment,
    handleSubmit,
    handleSaveFromNewUserModal,
    handleAddNewBookingPaymentMethod,
    handleChangeBookingBlockMethod,
    handleRemoveBookingPaymentBlock,
    handleAutocorrectBookingSobrante,
    handleSaveBookingMethodsOrder,
  };
}
