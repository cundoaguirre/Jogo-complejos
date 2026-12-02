import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useDragControls } from 'motion/react';
import { useFirebase } from '../../../components/FirebaseContext';
import { isUserHiddenForComplex } from '../../../lib/crmActivityIndex';
import { subscribeToBookings, subscribeToVenueProfile } from '../../../lib/firestoreSync';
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
  normalizeComplexSchedule,
  utcMsToZonedParts,
} from '../../../shared/temporal';
import type { FinancialPaymentMethod } from '../../../types';
import {
  getAvailableBookingHours,
  getAvailableDurationsForSlot,
  getVenueScheduleWindow,
  isCourtOccupiedAtBookingTime,
  resolveBookingTemporalForAgenda,
} from '../domain/bookingAvailability';
import { resolveBookingGridOperationalDate } from '../domain/agendaTemporalHelpers';
import { getTodayLocalYMD } from '../formatters/agendaDisplayFormatters';
import type {
  BookingPaymentMethod,
  BookingPaymentRow,
  CreateMatchModalProps,
} from '../types/agenda.types';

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

export function useCreateMatchModal({
  isOpen,
  onClose,
  courts,
  users,
  onCreate,
  onQuickAddUser,
  initialData,
  complexId = '',
}: CreateMatchModalProps) {
  const { isStaff } = useFirebase();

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

  const [existingBookings, setExistingBookings] = useState<any[]>([]);
  const [venue, setVenue] = useState<any>(null);

  const userSearchInputRef = useRef<HTMLInputElement | null>(null);
  const [userSearch, setUserSearch] = useState('');
  const [isSelectUserOpen, setIsSelectUserOpen] = useState(false);

  const [isAddingNewUser, setIsAddingNewUser] = useState(false);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const initialPaidOnOpenRef = useRef<number>(0);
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

  const complexSchedule = useMemo(() => normalizeComplexSchedule(venue), [venue]);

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

  // Suscripciones en tiempo real a Firestore para horarios del complejo y turnos existentes
  useEffect(() => {
    if (!isOpen || !complexId) return;
    const unsubVenue = subscribeToVenueProfile(complexId, (profile) => {
      if (profile) setVenue(profile);
    });
    const unsubBookings = subscribeToBookings(complexId, (bList) => {
      setExistingBookings(Array.isArray(bList) ? bList : []);
    });
    return () => {
      unsubVenue();
      unsubBookings();
    };
  }, [isOpen, complexId]);

  // Inicialización de datos al abrir o cambiar initialData
  useEffect(() => {
    if (!isOpen) return;

    const isEvent =
      initialData &&
      (initialData.nativeEvent ||
        initialData.target ||
        initialData._reactName ||
        typeof initialData.preventDefault === 'function');
    const isPrefilledSlot = Boolean(
      initialData?.isPrefilledFromSlot ||
        initialData?.fromSlot ||
        (!initialData?.id &&
          (initialData?.courtId || initialData?.court_id || initialData?.startTime))
    );
    const isRealMatch = !isEvent && Boolean(initialData && initialData.id && !isPrefilledSlot);

    const scheduleSnapshot = normalizeComplexSchedule(venue);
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
    (durationOverride?: number) =>
      getAvailableBookingHours({
        allHalfHourSlots,
        durationMinutes: durationOverride ?? selectedDuration,
        date: data.date,
        courtId: data.court_id,
        excludeBookingId: data.id,
        existingBookings,
        selectedCourt,
        courts,
        venue: complexSchedule,
      }),
    [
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

  // Sincronización reactiva cuando cambia fecha, cancha o configuración horaria del complejo
  useEffect(() => {
    if (!isOpen || !data.date || !data.court_id) return;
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
      // Buscar si alguna duración menor tiene disponibilidad en el día
      const fallback30 = getAvailableHours(30);
      if (fallback30.length > 0 && selectedDuration !== 30) {
        setData((prev: any) => ({
          ...prev,
          time: fallback30[0],
          durationMinutes: 30,
        }));
      } else if (data.time) {
        setData((prev: any) => ({ ...prev, time: '' }));
      }
    }
  }, [
    isOpen,
    data.date,
    data.court_id,
    data.time,
    selectedDuration,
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

    const selectedHost = users.find((u) => String(u.id) === String(data.host_id));
    const hasClient = Boolean(
      (selectedHost && selectedHost.id) ||
        (data.clientName && String(data.clientName).trim())
    );
    const hasPendingPayment = finalPayments.some(
      (p) => p.method === 'Pendiente' && (Number(p.amount) || 0) > 0
    );
    if (!isCancelled && hasPendingPayment && !hasClient) {
      setErrorMessage(
        'Es obligatorio seleccionar o ingresar un cliente cuando hay saldo pendiente.'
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
        clientPhone,
        userPhone: clientPhone,
        clientEmail,
        userEmail: clientEmail,
        userId: selectedHost?.id ? String(selectedHost.id) : '0',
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
          : endAtMs < Date.now()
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
    let realUserId = '';
    if (onQuickAddUser) {
      try {
        const res = await onQuickAddUser({
          name: userData.name,
          phone: userData.phone,
          email: userData.email,
          address: userData.address,
          city: userData.address,
          gender: userData.gender,
          acquisitionChannel: userData.acquisitionChannel || 'WhatsApp',
          category: userData.category || 'jugador',
          birthDate: userData.birthDate || '',
          notes: '',
          preferredFoot: '',
          status: 'activo',
        });
        if (res && typeof res === 'string') {
          realUserId = res;
        }
      } catch (err) {
        console.warn('Error al crear usuario rápido:', err);
      }
    }

    const assignedId = realUserId || `temp_${Date.now()}`;
    setData((prev: any) => ({
      ...prev,
      host_id: assignedId,
      userId: assignedId,
      clientName: userData.name,
      clientPhone: userData.phone,
      clientEmail: userData.email || '',
    }));
    setIsAddingNewUser(false);
  };

  const handleCourtChange = (newCourtId: string) => {
    if (isCourtOccupiedForTime(newCourtId)) return;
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

    const newPrice = getCourtPriceForDuration(court, nextDuration);
    setData((prev: any) => ({
      ...prev,
      court_id: newCourtId,
      ...(!prev.id ? { durationMinutes: nextDuration } : {}),
    }));
    if (data.id && initialPaidOnOpenRef.current <= 0 && bookingPayments.length <= 1) {
      setBookingPayments([
        { id: `bpay_${Date.now()}`, method: 'Pendiente', amount: newPrice },
      ]);
    }
  };

  const selectedHost = users.find((u) => String(u.id) === String(data.host_id));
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

  const filteredUsers = useMemo(
    () =>
      users.filter((u) => {
        if (!u || isUserHiddenForComplex(u, complexId)) return false;
        if (!userSearch) return true;
        const term = userSearch.toLowerCase();
        return (
          u.name.toLowerCase().includes(term) ||
          (u.canonicalName && u.canonicalName.toLowerCase().includes(term)) ||
          (u.phone && u.phone.includes(term))
        );
      }),
    [users, complexId, userSearch]
  );

  return {
    isStaff,
    step,
    setStep,
    data,
    setData,
    selectedCourt,
    selectedDuration,
    durationOptions,
    priceTotal,
    allHalfHourSlots,
    displayHours,
    isClosedDay,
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
