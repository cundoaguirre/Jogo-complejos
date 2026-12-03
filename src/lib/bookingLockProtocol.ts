import {
  addDaysToYmd,
  getCalendarDatesInRange,
  getTodayYmdInTimeZone,
  isValidYmd,
  normalizeComplexSchedule,
  parseClockTime,
  resolveBookingTemporal,
  resolveOperationalWindow,
  timeToMinutes,
  utcMsToZonedParts,
  validateBookingAgainstWindow,
  intervalsOverlapMs,
  type NormalizedComplexSchedule,
  type OperationalWindow,
  type ResolvedBookingTemporal,
  type ZonedDateTimeParts,
} from '../shared/temporal';

export const BOOKING_LOCK_PROTOCOL_VERSION = 2;

export interface BookingLockEntry {
  bookingId: string;
  courtId: string;
  courtName: string;
  userName: string;
  status: string;
  startAtMs: number;
  endAtMs: number;
  date: string;
  startTime: string;
  endTime: string;
  startMin: number;
  endMin: number;
}

export interface LockKeyDescriptor {
  lockKey: string;
  complexId: string;
  courtId: string;
  calendarDate: string;
}

export interface ResolvedBookingPersistence {
  ok: true;
  temporal: ResolvedBookingTemporal;
  window: OperationalWindow;
  startParts: ZonedDateTimeParts;
  endParts: ZonedDateTimeParts;
  persistedDate: string;
  persistedStartTime: string;
  persistedEndTime: string;
  persistedDurationMinutes: number;
}

export interface RejectedBookingPersistence {
  ok: false;
  code:
    | 'INVALID_TEMPORAL'
    | 'COMPLEX_CLOSED'
    | 'OUTSIDE_OPENING_HOURS'
    | 'EXCEEDS_CLOSING_TIME';
  reason: string;
}

export function isResolvedBookingPersistence(
  res: ResolvedBookingPersistence | RejectedBookingPersistence | null | undefined
): res is ResolvedBookingPersistence {
  return Boolean(res && res.ok === true);
}

export function buildBookingLockDocId(
  complexId: string,
  courtId: string,
  calendarDate: string
): string {
  return `${complexId}__${courtId}__${calendarDate}`;
}

export function buildLockDescriptors(
  complexId: string,
  courtIds: string[],
  calendarDates: string[]
): LockKeyDescriptor[] {
  const uniqueCourts = Array.from(new Set(courtIds.map((c) => String(c).trim()).filter(Boolean)));
  const uniqueDates = Array.from(new Set(calendarDates.filter((d) => isValidYmd(d))));
  const result: LockKeyDescriptor[] = [];
  for (const courtId of uniqueCourts) {
    for (const calendarDate of uniqueDates) {
      result.push({
        lockKey: buildBookingLockDocId(complexId, courtId, calendarDate),
        complexId,
        courtId,
        calendarDate,
      });
    }
  }
  return result;
}

export function hasScheduleOrCourtOrStatusChange(patch: Record<string, any>): boolean {
  return Boolean(
    patch.date !== undefined ||
      patch.courtId !== undefined ||
      patch.court_id !== undefined ||
      patch.startTime !== undefined ||
      patch.endTime !== undefined ||
      patch.durationMinutes !== undefined ||
      patch.startAt !== undefined ||
      patch.endAt !== undefined ||
      patch.startAtMs !== undefined ||
      patch.endAtMs !== undefined ||
      patch.status !== undefined ||
      isBookingCancelledStatus(patch.paymentStatus) ||
      isBookingCancelledStatus(patch.payment_status)
  );
}

export function isBookingCancelledStatus(status: unknown): boolean {
  const st = String(status || '').toLowerCase().trim();
  return st === 'cancelado' || st === 'cancelled' || st === 'canceled';
}

/**
 * Combina el documento actual y el patch evitando que campos temporales previos
 * (como startAt, endAt, endTime o durationMinutes) prevalezcan sobre un cambio explícito de horario.
 */
export function buildUpdateBookingCandidateInput(
  curr: Record<string, any>,
  patch: Record<string, any>
): Record<string, any> {
  const merged: Record<string, any> = { ...curr, ...patch };

  const hasNewEpochMs =
    typeof patch.startAtMs === 'number' || typeof patch.endAtMs === 'number';
  const hasNewTimestamps = patch.startAt !== undefined || patch.endAt !== undefined;
  const hasWallPatch =
    patch.date !== undefined ||
    patch.startTime !== undefined ||
    patch.endTime !== undefined ||
    patch.durationMinutes !== undefined;

  if (hasNewTimestamps && !hasNewEpochMs) {
    delete merged.startAtMs;
    delete merged.endAtMs;
  }

  if (hasWallPatch && !hasNewEpochMs && !hasNewTimestamps) {
    delete merged.startAtMs;
    delete merged.endAtMs;
    delete merged.startAt;
    delete merged.endAt;
    delete merged.start_time;
    delete merged.end_time;

    if (patch.durationMinutes !== undefined && patch.endTime === undefined) {
      delete merged.endTime;
    } else if (patch.endTime !== undefined && patch.durationMinutes === undefined) {
      delete merged.durationMinutes;
    } else if (
      (patch.startTime !== undefined || patch.date !== undefined) &&
      patch.endTime === undefined &&
      patch.durationMinutes === undefined
    ) {
      if (merged.durationMinutes === undefined || !(Number(merged.durationMinutes) > 0)) {
        const currStart = curr.startTime || curr.time;
        const currEnd = curr.endTime;
        if (currStart && currEnd) {
          const sParsed = parseClockTime(currStart);
          const eParsed = parseClockTime(currEnd);
          if (sParsed.ok && eParsed.ok) {
            const sMin = sParsed.minutesFromMidnight;
            const eMin = eParsed.is2400 ? 1440 : eParsed.minutesFromMidnight;
            const diff = eMin <= sMin ? eMin + 1440 - sMin : eMin - sMin;
            if (diff > 0) merged.durationMinutes = diff;
          }
        }
      }
      if (Number(merged.durationMinutes) > 0) {
        delete merged.endTime;
      }
    } else if (
      (patch.startTime !== undefined || patch.date !== undefined) &&
      patch.endTime === undefined &&
      patch.durationMinutes !== undefined
    ) {
      delete merged.endTime;
    }
  }

  return merged;
}

export interface UpdateBookingTemporalPlan {
  hasTemporalPatch: boolean;
  slotChanged: boolean;
  courtChanged: boolean;
  wasReactivated: boolean;
  shouldCheckSlotAndWindow: boolean;
  resolvedPersistence: ResolvedBookingPersistence | null;
  errorReason?: string;
}

/**
 * Evalúa si una actualización de reserva modifica realmente el intervalo o la cancha,
 * permitiendo editar estado, notas o cobros de reservas históricas/legacy sin
 * bloquear por cierres posteriores del complejo ni exigir metadatos ausentes en el documento original.
 */
export function resolveUpdateBookingTemporalPlan(params: {
  curr: Record<string, any>;
  patch: Record<string, any>;
  schedule: NormalizedComplexSchedule;
  oldCourtId: string;
  newCourtId: string;
  wasCancelled: boolean;
  isCancelled: boolean;
}): UpdateBookingTemporalPlan {
  const { curr, patch, schedule, oldCourtId, newCourtId, wasCancelled, isCancelled } = params;

  const oldTemporal = resolveExistingBookingTemporal(curr, schedule);
  const effectiveOldTemporal =
    !oldTemporal.valid && oldTemporal.reason === 'MISSING_END_OR_DURATION'
      ? resolveExistingBookingTemporal({ ...curr, durationMinutes: 60 }, schedule)
      : oldTemporal;

  const candidateInput = buildUpdateBookingCandidateInput(curr, patch);
  const candidateResolved = resolveBookingForPersistence(candidateInput, schedule, {
    enforceOperationalWindow: false,
  });

  const hasTemporalPatch = Boolean(
    patch.date !== undefined ||
      patch.startTime !== undefined ||
      patch.endTime !== undefined ||
      patch.durationMinutes !== undefined ||
      patch.startAt !== undefined ||
      patch.endAt !== undefined ||
      patch.startAtMs !== undefined ||
      patch.endAtMs !== undefined
  );

  const courtChanged = oldCourtId !== newCourtId;
  const wasReactivated = wasCancelled && !isCancelled;

  const slotChanged = hasTemporalPatch
    ? !effectiveOldTemporal.valid ||
      !isResolvedBookingPersistence(candidateResolved) ||
      effectiveOldTemporal.startAtMs !== candidateResolved.temporal.startAtMs ||
      effectiveOldTemporal.endAtMs !== candidateResolved.temporal.endAtMs
    : false;

  const shouldCheckSlotAndWindow = !isCancelled && (slotChanged || courtChanged || wasReactivated);

  if (shouldCheckSlotAndWindow) {
    const strictResolved = resolveBookingForPersistence(candidateInput, schedule, {
      enforceOperationalWindow: true,
    });
    if (!isResolvedBookingPersistence(strictResolved)) {
      return {
        hasTemporalPatch,
        slotChanged,
        courtChanged,
        wasReactivated,
        shouldCheckSlotAndWindow,
        resolvedPersistence: null,
        errorReason:
          'reason' in strictResolved ? strictResolved.reason : 'Reserva temporalmente inválida.',
      };
    }
    return {
      hasTemporalPatch,
      slotChanged,
      courtChanged,
      wasReactivated,
      shouldCheckSlotAndWindow,
      resolvedPersistence: strictResolved,
    };
  }

  return {
    hasTemporalPatch,
    slotChanged,
    courtChanged,
    wasReactivated,
    shouldCheckSlotAndWindow,
    resolvedPersistence: isResolvedBookingPersistence(candidateResolved)
      ? candidateResolved
      : null,
  };
}

function findMatchingOperationalWindowForBooking(
  temporal: ResolvedBookingTemporal,
  preferredDate: string | null,
  schedule: NormalizedComplexSchedule
): OperationalWindow {
  const candidates: string[] = [];
  if (preferredDate && isValidYmd(preferredDate)) {
    candidates.push(preferredDate);
  }
  if (temporal.startCalendarDate && !candidates.includes(temporal.startCalendarDate)) {
    candidates.push(temporal.startCalendarDate);
  }
  if (temporal.startCalendarDate) {
    const prevDate = addDaysToYmd(temporal.startCalendarDate, -1);
    if (!candidates.includes(prevDate)) {
      candidates.push(prevDate);
    }
  }

  const primaryWindow = resolveOperationalWindow(
    schedule,
    candidates[0] || temporal.startCalendarDate!
  );

  for (const dateCandidate of candidates) {
    const win = resolveOperationalWindow(schedule, dateCandidate);
    const check = validateBookingAgainstWindow(temporal, win, schedule);
    if (check.valid) {
      return win;
    }
  }

  // Si excede el cierre en la jornada preferida abierta, devolver esa ventana para reportar EXCEEDS_CLOSING_TIME
  if (primaryWindow.isOpen) {
    return primaryWindow;
  }

  if (temporal.startCalendarDate) {
    const prevWin = resolveOperationalWindow(
      schedule,
      addDaysToYmd(temporal.startCalendarDate, -1)
    );
    if (
      prevWin.isOpen &&
      prevWin.crossesMidnight &&
      temporal.startAtMs !== null &&
      prevWin.openAtMs !== null &&
      temporal.startAtMs >= prevWin.openAtMs
    ) {
      return prevWin;
    }
  }

  return primaryWindow;
}

export interface ResolveBookingPersistenceOptions {
  enforceOperationalWindow?: boolean;
}

/**
 * Resuelve y valida una reserva para su persistencia en Firestore usando exclusivamente
 * el dominio temporal compartido y la configuración vigente del complejo.
 */
export function resolveBookingForPersistence(
  input: Record<string, any>,
  schedule: NormalizedComplexSchedule,
  options: ResolveBookingPersistenceOptions = {}
): ResolvedBookingPersistence | RejectedBookingPersistence {
  const enforceOperationalWindow = options.enforceOperationalWindow !== false;
  const hasExplicitInstant =
    typeof input.startAtMs === 'number' || input.startAt !== undefined;
  const hasExplicitOperationalDate = isValidYmd(input.operationalDate);

  let temporal: ResolvedBookingTemporal;

  if (!hasExplicitInstant && !hasExplicitOperationalDate && isValidYmd(input.date)) {
    const inputDate = String(input.date).trim();
    const rawStartStr = input.startTime || input.time || '';
    const parsedStart = parseClockTime(rawStartStr);
    const sameDayWin = resolveOperationalWindow(schedule, inputDate);
    const dayCfg = schedule.days[sameDayWin.weekday];

    const isOperationalPostMidnight =
      sameDayWin.isOpen &&
      dayCfg.crossesMidnight &&
      parsedStart.ok &&
      !parsedStart.is2400 &&
      parsedStart.minutesFromMidnight < dayCfg.openMinutes &&
      parsedStart.minutesFromMidnight <= dayCfg.closeTimeMinutes;

    if (isOperationalPostMidnight) {
      temporal = resolveBookingTemporal(
        {
          ...input,
          operationalDate: inputDate,
          date: addDaysToYmd(inputDate, 1),
        },
        schedule
      );
    } else {
      temporal = resolveBookingTemporal(input, schedule);
    }
  } else {
    temporal = resolveBookingTemporal(input, schedule);
  }

  if (!temporal.valid || temporal.startAtMs === null || temporal.endAtMs === null) {
    return {
      ok: false,
      code: 'INVALID_TEMPORAL',
      reason:
        temporal.reason ||
        'Los datos de fecha, horario o duración de la reserva son inválidos o están incompletos.',
    };
  }

  const preferredDate = isValidYmd(input.date) ? String(input.date).trim() : null;
  const window = findMatchingOperationalWindowForBooking(temporal, preferredDate, schedule);
  const validation = validateBookingAgainstWindow(temporal, window, schedule);

  if (enforceOperationalWindow && !validation.valid) {
    if (validation.reason === 'COMPLEX_CLOSED') {
      return {
        ok: false,
        code: 'COMPLEX_CLOSED',
        reason: `El complejo permanece cerrado para la jornada operativa ${window.operationalDate}.`,
      };
    }
    if (validation.reason === 'OUTSIDE_OPENING_HOURS') {
      return {
        ok: false,
        code: 'OUTSIDE_OPENING_HOURS',
        reason: `El turno inicia antes de la apertura del complejo (${window.openTime} hs).`,
      };
    }
    if (validation.reason === 'EXCEEDS_CLOSING_TIME') {
      return {
        ok: false,
        code: 'EXCEEDS_CLOSING_TIME',
        reason: `El turno supera el horario de cierre del complejo (${window.closeTime} hs).`,
      };
    }
    return {
      ok: false,
      code: 'INVALID_TEMPORAL',
      reason: 'La reserva no cumple con un intervalo temporal válido.',
    };
  }

  const startParts = utcMsToZonedParts(temporal.startAtMs, schedule.timeZone);
  const endParts = utcMsToZonedParts(temporal.endAtMs, schedule.timeZone);
  const persistedDurationMinutes = Math.max(
    1,
    Math.round((temporal.endAtMs - temporal.startAtMs) / 60_000)
  );

  // Conservar la semántica SaaS existente de `date` si fue provista;
  // en caso contrario derivar de startParts.ymd en la zona horaria del complejo.
  const persistedDate =
    !hasExplicitInstant && preferredDate ? preferredDate : startParts.ymd;

  return {
    ok: true,
    temporal,
    window,
    startParts,
    endParts,
    persistedDate,
    persistedStartTime: startParts.hhmm,
    persistedEndTime: endParts.hhmm,
    persistedDurationMinutes,
  };
}

export function buildPersistedBookingTemporalFields<TTimestamp>(
  resolved: ResolvedBookingPersistence,
  createTimestamp: (ms: number) => TTimestamp
): {
  startAt: TTimestamp;
  endAt: TTimestamp;
  durationMinutes: number;
  date: string;
  startTime: string;
  endTime: string;
} {
  return {
    startAt: createTimestamp(resolved.temporal.startAtMs!),
    endAt: createTimestamp(resolved.temporal.endAtMs!),
    durationMinutes: resolved.persistedDurationMinutes,
    date: resolved.persistedDate,
    startTime: resolved.persistedStartTime,
    endTime: resolved.persistedEndTime,
  };
}

export function buildBookingLockEntry(params: {
  bookingId: string;
  courtId: string;
  courtName: string;
  userName: string;
  status: string;
  resolved: ResolvedBookingPersistence;
}): BookingLockEntry {
  const { bookingId, courtId, courtName, userName, status, resolved } = params;
  const startTime = resolved.persistedStartTime;
  const endTime = resolved.persistedEndTime;
  return {
    bookingId,
    courtId,
    courtName,
    userName,
    status,
    startAtMs: resolved.temporal.startAtMs!,
    endAtMs: resolved.temporal.endAtMs!,
    date: resolved.persistedDate,
    startTime,
    endTime,
    startMin: timeToMinutes(startTime),
    endMin: timeToMinutes(endTime),
  };
}

/**
 * Normaliza una entrada almacenada en `booking_locks` (tanto v2 con epoch ms como legacy sin startAtMs/endAtMs).
 */
export function normalizeLockEntryTemporal(
  bookingId: string,
  entry: Record<string, any>,
  lockCalendarDate: string,
  schedule: NormalizedComplexSchedule
): ResolvedBookingTemporal {
  const candidateDate = isValidYmd(entry?.date)
    ? String(entry.date).trim()
    : lockCalendarDate;

  const candidate: Record<string, any> = {
    ...entry,
    id: bookingId,
    date: candidateDate,
  };

  if (
    candidate.durationMinutes === undefined &&
    !candidate.endTime &&
    typeof candidate.startMin === 'number' &&
    typeof candidate.endMin === 'number'
  ) {
    const diff =
      candidate.endMin <= candidate.startMin
        ? candidate.endMin + 1440 - candidate.startMin
        : candidate.endMin - candidate.startMin;
    if (diff > 0) {
      candidate.durationMinutes = diff;
    }
  }

  return resolveExistingBookingTemporal(candidate, schedule);
}

/**
 * Calcula las fechas de consulta acotadas necesarias para recuperar reservas legacy
 * (día previo por posibles cruces de medianoche + fechas calendario tocadas).
 */
export function computeBoundedLegacySeedDates(
  calendarDates: string[],
  compatibilityDate?: string | null
): string[] {
  const set = new Set<string>();
  for (const d of calendarDates) {
    if (isValidYmd(d)) {
      set.add(d);
      set.add(addDaysToYmd(d, -1));
    }
  }
  if (compatibilityDate && isValidYmd(compatibilityDate)) {
    set.add(compatibilityDate);
    set.add(addDaysToYmd(compatibilityDate, -1));
  }
  return Array.from(set).sort();
}

function isBookingDocCancelled(b: Record<string, any>): boolean {
  return isBookingCancelledStatus(b?.status);
}

export function resolveExistingBookingTemporal(
  booking: Record<string, any>,
  schedule: NormalizedComplexSchedule
): ResolvedBookingTemporal {
  const hasExplicitInstant =
    typeof booking.startAtMs === 'number' || booking.startAt !== undefined;
  const hasExplicitOperationalDate = isValidYmd(booking.operationalDate);
  if (!hasExplicitInstant && !hasExplicitOperationalDate && isValidYmd(booking.date)) {
    const bDate = String(booking.date).trim();
    const rawStart = booking.startTime || booking.time || '';
    const parsedStart = parseClockTime(rawStart);
    const sameDayWin = resolveOperationalWindow(schedule, bDate);
    const dayCfg = schedule.days[sameDayWin.weekday];
    if (
      sameDayWin.isOpen &&
      dayCfg.crossesMidnight &&
      parsedStart.ok &&
      !parsedStart.is2400 &&
      parsedStart.minutesFromMidnight < dayCfg.openMinutes &&
      parsedStart.minutesFromMidnight <= dayCfg.closeTimeMinutes
    ) {
      return resolveBookingTemporal(
        {
          ...booking,
          operationalDate: bDate,
          date: addDaysToYmd(bDate, 1),
        },
        schedule
      );
    }
  }
  return resolveBookingTemporal(booking, schedule);
}

/**
 * Construye el mapa de reservas activas para un documento lock, recuperando reservas legacy
 * desde una consulta acotada únicamente si el lock aún no fue inicializado con protocolo v2.
 */
export function buildEffectiveLockBookingsMap(params: {
  lockSnapExists: boolean;
  lockSnapData: Record<string, any> | null | undefined;
  lockCourtId: string;
  lockCalendarDate: string;
  affectedCourtIdsForLockCourt: string[];
  legacySeedBookings: Array<Record<string, any>>;
  schedule: NormalizedComplexSchedule;
}): Record<string, any> {
  const {
    lockSnapExists,
    lockSnapData,
    lockCalendarDate,
    affectedCourtIdsForLockCourt,
    legacySeedBookings,
    schedule,
  } = params;

  const existingBookings: Record<string, any> =
    lockSnapExists &&
    lockSnapData?.bookings &&
    typeof lockSnapData.bookings === 'object'
      ? { ...lockSnapData.bookings }
      : {};

  const isV2Initialized =
    lockSnapExists && lockSnapData?.lockProtocolVersion === BOOKING_LOCK_PROTOCOL_VERSION;

  if (!isV2Initialized && Array.isArray(legacySeedBookings) && legacySeedBookings.length > 0) {
    const affectedSet = new Set(affectedCourtIdsForLockCourt.map(String));
    for (const rawBooking of legacySeedBookings) {
      const bId = String(rawBooking?.id || '').trim();
      if (!bId || isBookingDocCancelled(rawBooking)) continue;
      if (existingBookings[bId]) continue;

      const bCourtId = String(rawBooking.courtId || rawBooking.court_id || '').trim();
      if (!bCourtId || !affectedSet.has(bCourtId)) continue;

      const resolved = resolveExistingBookingTemporal(rawBooking, schedule);
      if (!resolved.valid || resolved.startAtMs === null || resolved.endAtMs === null) {
        continue;
      }

      if (!resolved.calendarDatesSpanned.includes(lockCalendarDate)) {
        continue;
      }

      const startTime = resolved.startTime || rawBooking.startTime || '18:00';
      const endTime = resolved.endTime || rawBooking.endTime || '19:00';
      existingBookings[bId] = {
        bookingId: bId,
        courtId: bCourtId,
        courtName: rawBooking.courtName || rawBooking.court_name || 'Cancha',
        userName: rawBooking.userName || rawBooking.clientName || rawBooking.host_name || 'NN',
        status: rawBooking.status || 'confirmado',
        startAtMs: resolved.startAtMs,
        endAtMs: resolved.endAtMs,
        date: rawBooking.date || resolved.startCalendarDate || lockCalendarDate,
        startTime,
        endTime,
        startMin: timeToMinutes(startTime),
        endMin: timeToMinutes(endTime),
      };
    }
  }

  return existingBookings;
}

export interface LockMutationPlanItem {
  descriptor: LockKeyDescriptor;
  bookingsMap: Record<string, any>;
  lockProtocolVersion: number;
  shouldWrite: boolean;
}

export interface LockMutationPlanResult {
  conflictError?: string;
  mutations: LockMutationPlanItem[];
}

export function planBookingLockMutations(params: {
  bookingId: string;
  complexId: string;
  isCancelled: boolean;
  oldDescriptors: LockKeyDescriptor[];
  newDescriptors: LockKeyDescriptor[];
  newLockEntry: BookingLockEntry | null;
  targetStartAtMs: number | null;
  targetEndAtMs: number | null;
  targetCourtName: string;
  lockSnapshotsByKey: Record<string, { exists: boolean; data: Record<string, any> | null }>;
  affectedCourtsByLockCourtId: Record<string, string[]>;
  legacySeedBookings: Array<Record<string, any>>;
  schedule: NormalizedComplexSchedule;
  checkConflicts?: boolean;
}): LockMutationPlanResult {
  const {
    bookingId,
    isCancelled,
    oldDescriptors,
    newDescriptors,
    newLockEntry,
    targetStartAtMs,
    targetEndAtMs,
    targetCourtName,
    lockSnapshotsByKey,
    affectedCourtsByLockCourtId,
    legacySeedBookings,
    schedule,
    checkConflicts = true,
  } = params;

  const descriptorByKey = new Map<string, LockKeyDescriptor>();
  for (const d of oldDescriptors) descriptorByKey.set(d.lockKey, d);
  for (const d of newDescriptors) descriptorByKey.set(d.lockKey, d);

  const oldKeySet = new Set(oldDescriptors.map((d) => d.lockKey));
  const newKeySet = new Set(isCancelled ? [] : newDescriptors.map((d) => d.lockKey));

  const effectiveMapsByKey = new Map<string, Record<string, any>>();

  // 1. Reconciliar mapas y detectar conflictos sobre los locks destino
  for (const [lockKey, desc] of descriptorByKey.entries()) {
    const snap = lockSnapshotsByKey[lockKey] || { exists: false, data: null };
    const effectiveMap = buildEffectiveLockBookingsMap({
      lockSnapExists: snap.exists,
      lockSnapData: snap.data,
      lockCourtId: desc.courtId,
      lockCalendarDate: desc.calendarDate,
      affectedCourtIdsForLockCourt: affectedCourtsByLockCourtId[desc.courtId] || [desc.courtId],
      legacySeedBookings,
      schedule,
    });

    if (
      checkConflicts &&
      !isCancelled &&
      newKeySet.has(lockKey) &&
      targetStartAtMs !== null &&
      targetEndAtMs !== null
    ) {
      for (const [existingId, existingEntry] of Object.entries(effectiveMap)) {
        if (existingId === bookingId) continue;
        if (isBookingDocCancelled(existingEntry)) continue;

        const exTemporal = normalizeLockEntryTemporal(
          existingId,
          existingEntry,
          desc.calendarDate,
          schedule
        );
        if (
          exTemporal.valid &&
          exTemporal.startAtMs !== null &&
          exTemporal.endAtMs !== null &&
          intervalsOverlapMs(
            targetStartAtMs,
            targetEndAtMs,
            exTemporal.startAtMs,
            exTemporal.endAtMs
          )
        ) {
          const cName = existingEntry.courtName || targetCourtName;
          return {
            conflictError: `Conflicto de turno: La cancha "${cName}" ya se encuentra reservada para el ${desc.calendarDate} entre las ${exTemporal.startTime || existingEntry.startTime} y ${exTemporal.endTime || existingEntry.endTime} hs (${existingEntry.userName || 'Cliente'}).`,
            mutations: [],
          };
        }
      }
    }

    effectiveMapsByKey.set(lockKey, effectiveMap);
  }

  // 2. Generar mutaciones netas por lockKey (evitando colisiones si old y new comparten documento)
  const mutations: LockMutationPlanItem[] = [];
  for (const [lockKey, desc] of descriptorByKey.entries()) {
    const snap = lockSnapshotsByKey[lockKey] || { exists: false, data: null };
    const nextMap = { ...(effectiveMapsByKey.get(lockKey) || {}) };
    const snapVersion = snap.exists && typeof snap.data?.lockProtocolVersion === 'number'
      ? snap.data.lockProtocolVersion
      : 1;
    const isAlreadyV2 = snap.exists && snapVersion === BOOKING_LOCK_PROTOCOL_VERSION;

    if (!isCancelled && newKeySet.has(lockKey) && newLockEntry) {
      if (checkConflicts || isAlreadyV2) {
        nextMap[bookingId] = newLockEntry;
        mutations.push({
          descriptor: desc,
          bookingsMap: nextMap,
          lockProtocolVersion: BOOKING_LOCK_PROTOCOL_VERSION,
          shouldWrite: true,
        });
      } else if (snap.exists && nextMap[bookingId]) {
        nextMap[bookingId] = newLockEntry;
        mutations.push({
          descriptor: desc,
          bookingsMap: nextMap,
          lockProtocolVersion: snapVersion,
          shouldWrite: true,
        });
      }
    } else if (oldKeySet.has(lockKey) && (isCancelled || newKeySet.size > 0)) {
      const hadEntry = Boolean(nextMap[bookingId]);
      if (hadEntry) {
        delete nextMap[bookingId];
      }
      if (snap.exists && hadEntry) {
        mutations.push({
          descriptor: desc,
          bookingsMap: nextMap,
          lockProtocolVersion: isAlreadyV2 ? BOOKING_LOCK_PROTOCOL_VERSION : snapVersion,
          shouldWrite: true,
        });
      }
    }
  }

  return { mutations };
}

/**
 * Calcula las fechas calendario cuyos locks deben verificarse/liberarse para una reserva existente
 * (incluyendo reservas legacy cuyo `date` pudo ser fecha operativa o calendario).
 */
export function resolveLockCalendarDatesForBooking(
  booking: Record<string, any>,
  schedule: NormalizedComplexSchedule
): string[] {
  const dates = new Set<string>();
  const resolved = resolveExistingBookingTemporal(booking, schedule);
  if (resolved.valid && resolved.startAtMs !== null && resolved.endAtMs !== null) {
    for (const d of getCalendarDatesInRange(
      resolved.startAtMs,
      resolved.endAtMs,
      schedule.timeZone
    )) {
      dates.add(d);
    }
  }

  if (isValidYmd(booking?.date)) {
    const bDate = String(booking.date).trim();
    dates.add(bDate);
    // Si la reserva no tenía startAt/endAt, cubrir también D+1 por posibles locks v2/cruce de medianoche
    if (!booking?.startAt && typeof booking?.startAtMs !== 'number') {
      dates.add(addDaysToYmd(bDate, 1));
    }
  }

  return Array.from(dates).sort();
}

export function resolveBookingMatchTemporalFields(
  b: Record<string, any>,
  schedule: NormalizedComplexSchedule
): {
  dateStr: string;
  startHour: string;
  endHour: string;
  durationMinutes: number;
  startIsoDate: string;
  endIsoDate: string;
  startAtMs?: number;
  endAtMs?: number;
} {
  const fallbackStartHour =
    b.startTime ||
    (b.start_time && String(b.start_time).includes('T')
      ? String(b.start_time).split('T')[1].substring(0, 5)
      : '18:00');
  const fallbackEndHour =
    b.endTime ||
    (b.end_time && String(b.end_time).includes('T')
      ? String(b.end_time).split('T')[1].substring(0, 5)
      : '19:00');
  const fallbackDateStr =
    b.date ||
    (b.start_time && String(b.start_time).includes('T')
      ? String(b.start_time).split('T')[0]
      : getTodayYmdInTimeZone(schedule.timeZone));

  const parsedStart = parseClockTime(fallbackStartHour);
  const parsedEnd = parseClockTime(fallbackEndHour);
  const computedFallbackDuration =
    parsedStart.ok && parsedEnd.ok
      ? parsedEnd.minutesFromMidnight <= parsedStart.minutesFromMidnight
        ? parsedEnd.minutesFromMidnight + 1440 - parsedStart.minutesFromMidnight
        : parsedEnd.minutesFromMidnight - parsedStart.minutesFromMidnight
      : 60;
  const fallbackDuration = Number(b.durationMinutes) || computedFallbackDuration;

  const resolvedTemporal = resolveExistingBookingTemporal(b, schedule);
  const startHour =
    resolvedTemporal.valid && resolvedTemporal.startTime
      ? resolvedTemporal.startTime
      : fallbackStartHour;
  const endHour =
    resolvedTemporal.valid && resolvedTemporal.endTime
      ? resolvedTemporal.endTime
      : fallbackEndHour;
  const durationMinutes =
    resolvedTemporal.valid && resolvedTemporal.durationMinutes
      ? resolvedTemporal.durationMinutes
      : fallbackDuration;
  const startIsoDate =
    resolvedTemporal.valid && resolvedTemporal.startCalendarDate
      ? resolvedTemporal.startCalendarDate
      : fallbackDateStr;
  const endIsoDate =
    resolvedTemporal.valid && resolvedTemporal.endCalendarDate
      ? resolvedTemporal.endCalendarDate
      : startIsoDate;
  const dateStr = b.date || startIsoDate;

  return {
    dateStr,
    startHour,
    endHour,
    durationMinutes,
    startIsoDate,
    endIsoDate,
    ...(resolvedTemporal.valid && resolvedTemporal.startAtMs !== null
      ? { startAtMs: resolvedTemporal.startAtMs }
      : {}),
    ...(resolvedTemporal.valid && resolvedTemporal.endAtMs !== null
      ? { endAtMs: resolvedTemporal.endAtMs }
      : {}),
  };
}
