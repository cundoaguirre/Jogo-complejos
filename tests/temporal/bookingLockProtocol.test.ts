import test from 'node:test';
import assert from 'node:assert/strict';
import {
  normalizeComplexSchedule,
  zonedDateTimeToUtcMs,
} from '../../src/shared/temporal';
import {
  BOOKING_LOCK_PROTOCOL_VERSION,
  buildBookingLockDocId,
  buildBookingLockEntry,
  buildEffectiveLockBookingsMap,
  buildLockDescriptors,
  buildPersistedBookingTemporalFields,
  buildUpdateBookingCandidateInput,
  computeBoundedLegacySeedDates,
  hasScheduleOrCourtOrStatusChange,
  isResolvedBookingPersistence,
  normalizeLockEntryTemporal,
  planBookingLockMutations,
  resolveBookingForPersistence,
  resolveBookingMatchTemporalFields,
  resolveLockCalendarDatesForBooking,
} from '../../src/lib/bookingLockProtocol';

const AR_TZ = 'America/Argentina/Buenos_Aires';

function buildOvernightSchedule(timeZone: string = AR_TZ) {
  return normalizeComplexSchedule({
    timeZone,
    hours: [
      { day: 'Lunes', open: true, start: '09:00', end: '23:00' },
      { day: 'Martes', open: false, start: '09:00', end: '23:00' },
      { day: 'Miércoles', open: true, start: '14:00', end: '00:00' },
      { day: 'Jueves', open: true, start: '14:00', end: '02:00' },
      { day: 'Viernes', open: true, start: '14:00', end: '02:00' },
      { day: 'Sábado', open: true, start: '14:00', end: '02:00' },
      { day: 'Domingo', open: true, start: '10:00', end: '22:00' },
    ],
  });
}

function getOverlappingCourts(
  blockedMap: Record<string, string[]>,
  courtId: string
): string[] {
  const result = new Set<string>([courtId]);
  for (const id of blockedMap[courtId] || []) result.add(id);
  for (const [otherId, list] of Object.entries(blockedMap)) {
    if (list.includes(courtId)) result.add(otherId);
  }
  return Array.from(result);
}

/**
 * Almacén en memoria del protocolo de `booking_locks` (NO reemplaza pruebas
 * de contención distribuida real contra Firestore Emulator / producción).
 */
class InMemoryLockProtocolStore {
  locks = new Map<string, { lockProtocolVersion?: number; bookings: Record<string, any> }>();
  schedule = buildOvernightSchedule();
  blockedCourts: Record<string, string[]> = {};
  complexId = 'cx_test';

  private readSnapshot(lockKey: string) {
    const docData = this.locks.get(lockKey);
    return {
      exists: Boolean(docData),
      data: docData ? { ...docData, bookings: { ...docData.bookings } } : null,
    };
  }

  createBooking(params: {
    bookingId: string;
    courtId: string;
    courtName?: string;
    userName?: string;
    input: Record<string, any>;
    legacySeedBookings?: Array<Record<string, any>>;
  }) {
    const resolved = resolveBookingForPersistence(params.input, this.schedule);
    if (!isResolvedBookingPersistence(resolved)) {
      throw new Error('reason' in resolved ? resolved.reason : 'Invalid booking');
    }
    const affected = getOverlappingCourts(this.blockedCourts, params.courtId);
    const newDescriptors = buildLockDescriptors(
      this.complexId,
      affected,
      resolved.temporal.calendarDatesSpanned
    );
    const lockSnapshotsByKey: Record<string, { exists: boolean; data: Record<string, any> | null }> = {};
    const affectedByCourt: Record<string, string[]> = {};
    for (const d of newDescriptors) {
      lockSnapshotsByKey[d.lockKey] = this.readSnapshot(d.lockKey);
      affectedByCourt[d.courtId] = getOverlappingCourts(this.blockedCourts, d.courtId);
    }

    const newLockEntry = buildBookingLockEntry({
      bookingId: params.bookingId,
      courtId: params.courtId,
      courtName: params.courtName || `Cancha ${params.courtId}`,
      userName: params.userName || 'Jugador',
      status: 'confirmado',
      resolved,
    });

    const plan = planBookingLockMutations({
      bookingId: params.bookingId,
      complexId: this.complexId,
      isCancelled: false,
      oldDescriptors: [],
      newDescriptors,
      newLockEntry,
      targetStartAtMs: resolved.temporal.startAtMs,
      targetEndAtMs: resolved.temporal.endAtMs,
      targetCourtName: params.courtName || `Cancha ${params.courtId}`,
      lockSnapshotsByKey,
      affectedCourtsByLockCourtId: affectedByCourt,
      legacySeedBookings: params.legacySeedBookings || [],
      schedule: this.schedule,
      checkConflicts: true,
    });

    if (plan.conflictError) {
      throw new Error(plan.conflictError);
    }

    for (const m of plan.mutations) {
      if (!m.shouldWrite) continue;
      this.locks.set(m.descriptor.lockKey, {
        lockProtocolVersion: m.lockProtocolVersion,
        bookings: m.bookingsMap,
      });
    }

    const persistedFields = buildPersistedBookingTemporalFields(resolved, (ms) => ({
      toMillis: () => ms,
      seconds: Math.floor(ms / 1000),
    }));

    return { resolved, persistedFields, descriptors: newDescriptors };
  }

  updateBooking(params: {
    bookingId: string;
    currDoc: Record<string, any>;
    patch: Record<string, any>;
    legacySeedBookings?: Array<Record<string, any>>;
  }) {
    const oldCourtId = String(params.currDoc.courtId || 'c1');
    const newCourtId = String(params.patch.courtId || params.patch.court_id || oldCourtId);
    const oldDates = resolveLockCalendarDatesForBooking(params.currDoc, this.schedule);
    const oldAffected = getOverlappingCourts(this.blockedCourts, oldCourtId);
    const oldDescriptors = buildLockDescriptors(this.complexId, oldAffected, oldDates);

    const candidateInput = buildUpdateBookingCandidateInput(params.currDoc, params.patch);
    const newStatus = params.patch.status !== undefined ? params.patch.status : params.currDoc.status;
    const isCancelled = newStatus === 'cancelado' || newStatus === 'cancelled';

    const resolved = !isCancelled
      ? resolveBookingForPersistence(candidateInput, this.schedule)
      : null;
    if (resolved && !isResolvedBookingPersistence(resolved)) {
      throw new Error('reason' in resolved ? resolved.reason : 'Invalid booking');
    }

    const newAffected = !isCancelled ? getOverlappingCourts(this.blockedCourts, newCourtId) : [];
    const newDescriptors =
      isResolvedBookingPersistence(resolved)
        ? buildLockDescriptors(this.complexId, newAffected, resolved.temporal.calendarDatesSpanned)
        : [];

    const lockSnapshotsByKey: Record<string, { exists: boolean; data: Record<string, any> | null }> = {};
    const affectedByCourt: Record<string, string[]> = {};
    for (const d of [...oldDescriptors, ...newDescriptors]) {
      lockSnapshotsByKey[d.lockKey] = this.readSnapshot(d.lockKey);
      affectedByCourt[d.courtId] = getOverlappingCourts(this.blockedCourts, d.courtId);
    }

    const newLockEntry = isResolvedBookingPersistence(resolved)
      ? buildBookingLockEntry({
          bookingId: params.bookingId,
          courtId: newCourtId,
          courtName: params.patch.courtName || params.currDoc.courtName || 'Cancha',
          userName: params.patch.userName || params.currDoc.userName || 'Jugador',
          status: newStatus || 'confirmado',
          resolved,
        })
      : null;

    const plan = planBookingLockMutations({
      bookingId: params.bookingId,
      complexId: this.complexId,
      isCancelled,
      oldDescriptors,
      newDescriptors,
      newLockEntry,
      targetStartAtMs: isResolvedBookingPersistence(resolved) ? resolved.temporal.startAtMs : null,
      targetEndAtMs: isResolvedBookingPersistence(resolved) ? resolved.temporal.endAtMs : null,
      targetCourtName: params.patch.courtName || params.currDoc.courtName || 'Cancha',
      lockSnapshotsByKey,
      affectedCourtsByLockCourtId: affectedByCourt,
      legacySeedBookings: params.legacySeedBookings || [],
      schedule: this.schedule,
      checkConflicts: !isCancelled,
    });

    if (plan.conflictError) {
      throw new Error(plan.conflictError);
    }

    for (const m of plan.mutations) {
      if (!m.shouldWrite) continue;
      this.locks.set(m.descriptor.lockKey, {
        lockProtocolVersion: m.lockProtocolVersion,
        bookings: m.bookingsMap,
      });
    }

    return { resolved, mutations: plan.mutations };
  }
}

test('Etapa 2 — Persistencia temporal y contrato de campos', async (t) => {
  const schedule = buildOvernightSchedule();

  await t.test('1.1 Creación persiste startAt, endAt, durationMinutes y campos compatibles sin operationalDate/start_time/end_time', () => {
    const resolved = resolveBookingForPersistence(
      {
        date: '2026-05-09',
        startTime: '23:30',
        endTime: '00:30',
        durationMinutes: 60,
      },
      schedule
    );
    assert.equal(resolved.ok, true);
    if (!resolved.ok) return;

    const fields = buildPersistedBookingTemporalFields(resolved, (ms) => ({ ms }));
    const expectedStartMs = zonedDateTimeToUtcMs('2026-05-09', '23:30', AR_TZ).utcMs!;
    const expectedEndMs = expectedStartMs + 60 * 60_000;

    assert.deepEqual(fields.startAt, { ms: expectedStartMs });
    assert.deepEqual(fields.endAt, { ms: expectedEndMs });
    assert.equal(fields.durationMinutes, 60);
    assert.equal(fields.date, '2026-05-09');
    assert.equal(fields.startTime, '23:30');
    assert.equal(fields.endTime, '00:30');
    assert.equal('operationalDate' in fields, false);
    assert.equal('start_time' in fields, false);
    assert.equal('end_time' in fields, false);
  });

  await t.test('1.2 Validación contra ventana operativa: rechaza cierre excedido, apertura anticipada y día cerrado; acepta cierre exacto', () => {
    // Sábado 2026-05-09: 14:00 -> 02:00 (2026-05-10)
    const exceeds = resolveBookingForPersistence(
      { date: '2026-05-09', startTime: '01:30', durationMinutes: 60 },
      schedule
    );
    assert.equal(exceeds.ok, false);
    if (!exceeds.ok) assert.equal(exceeds.code, 'EXCEEDS_CLOSING_TIME');

    const exactClose = resolveBookingForPersistence(
      { date: '2026-05-09', startTime: '01:00', durationMinutes: 60 },
      schedule
    );
    assert.equal(exactClose.ok, true);

    // Miércoles 2026-05-06: 14:00 -> 00:00 (24:00)
    const exactMidnightClose = resolveBookingForPersistence(
      { date: '2026-05-06', startTime: '23:00', durationMinutes: 60 },
      schedule
    );
    assert.equal(exactMidnightClose.ok, true);

    const beforeOpen = resolveBookingForPersistence(
      { date: '2026-05-06', startTime: '13:30', durationMinutes: 60 },
      schedule
    );
    assert.equal(beforeOpen.ok, false);
    if (!beforeOpen.ok) assert.equal(beforeOpen.code, 'OUTSIDE_OPENING_HOURS');

    // Martes 2026-05-05: cerrado
    const closedDay = resolveBookingForPersistence(
      { date: '2026-05-05', startTime: '18:00', durationMinutes: 60 },
      schedule
    );
    assert.equal(closedDay.ok, false);
    if (!closedDay.ok) assert.equal(closedDay.code, 'COMPLEX_CLOSED');
  });

  await t.test('1.3 Edición de fecha/horario/duración recalcula startAt/endAt sin contaminarse con campos viejos', () => {
    const startMsOld = zonedDateTimeToUtcMs('2026-05-09', '21:00', AR_TZ).utcMs!;
    const endMsOld = startMsOld + 60 * 60_000;

    const curr = {
      id: 'b_edit',
      date: '2026-05-09',
      startTime: '21:00',
      endTime: '22:00',
      durationMinutes: 60,
      startAt: { toMillis: () => startMsOld },
      endAt: { toMillis: () => endMsOld },
    };

    // Caso A: cambia duración a 90m manteniendo startTime
    const candDuration = buildUpdateBookingCandidateInput(curr, { durationMinutes: 90 });
    const resA = resolveBookingForPersistence(candDuration, schedule);
    assert.equal(resA.ok, true);
    if (resA.ok) {
      assert.equal(resA.persistedDurationMinutes, 90);
      assert.equal(resA.persistedEndTime, '22:30');
      assert.equal(resA.temporal.endAtMs, startMsOld + 90 * 60_000);
    }

    // Caso B: reserva legacy SIN durationMinutes a la que solo se le cambia startTime -> conserva 60m y no envuelve 23h
    const currLegacyNoDur = {
      id: 'b_legacy_nodur',
      date: '2026-05-09',
      startTime: '18:00',
      endTime: '19:00',
    };
    const candStart = buildUpdateBookingCandidateInput(currLegacyNoDur, { startTime: '20:00' });
    const resB = resolveBookingForPersistence(candStart, schedule);
    assert.equal(resB.ok, true);
    if (resB.ok) {
      assert.equal(resB.persistedStartTime, '20:00');
      assert.equal(resB.persistedEndTime, '21:00');
      assert.equal(resB.persistedDurationMinutes, 60);
    }
  });

  await t.test('1.4 Ediciones no-temporales ni cancelatorias no disparan recálculo ni bloquean reservas históricas fuera de horario', () => {
    assert.equal(hasScheduleOrCourtOrStatusChange({ notes: 'Trae pelotas' }), false);
    assert.equal(hasScheduleOrCourtOrStatusChange({ price: 25000, deltaPaid: 5000 }), false);
    assert.equal(hasScheduleOrCourtOrStatusChange({ paymentStatus: 'pagado', payment_status: 'paid' }), false);
    assert.equal(hasScheduleOrCourtOrStatusChange({ players: [{ id: 'u1' }] }), false);

    assert.equal(hasScheduleOrCourtOrStatusChange({ durationMinutes: 90 }), true);
    assert.equal(hasScheduleOrCourtOrStatusChange({ startAtMs: Date.now() }), true);
    assert.equal(hasScheduleOrCourtOrStatusChange({ paymentStatus: 'cancelled' }), true);

    // Reserva histórica el Martes (hoy cerrado) sigue pudiendo resolver su temporalidad con enforceOperationalWindow: false
    const historicalOutside = resolveBookingForPersistence(
      { date: '2026-05-05', startTime: '18:00', durationMinutes: 60 },
      schedule,
      { enforceOperationalWindow: false }
    );
    assert.equal(historicalOutside.ok, true);
  });
});

test('Etapa 2 — Protocolo de concurrencia multi-día en memoria (separado de ejecución real en Firestore)', async (t) => {
  await t.test('2.1 Reserva 23:30–00:30 bloquea turno posterior 00:00–01:00 pero permite contiguo 00:30–01:30', () => {
    const store = new InMemoryLockProtocolStore();
    store.createBooking({
      bookingId: 'b1',
      courtId: 'c1',
      input: { date: '2026-05-09', startTime: '23:30', durationMinutes: 60 },
    });

    // Lock creado tanto para 2026-05-09 como para 2026-05-10
    assert.ok(store.locks.has('cx_test__c1__2026-05-09'));
    assert.ok(store.locks.has('cx_test__c1__2026-05-10'));

    // Reserva en la madrugada de esa misma jornada (date: 2026-05-09, startTime: 00:00) -> 2026-05-10 00:00–01:00
    assert.throws(() => {
      store.createBooking({
        bookingId: 'b2',
        courtId: 'c1',
        input: { date: '2026-05-09', startTime: '00:00', durationMinutes: 60 },
      });
    }, /Conflicto de turno/);

    // Reserva con startAt explícito en 2026-05-10 00:00–01:00 también colisiona
    const janStart = zonedDateTimeToUtcMs('2026-05-10', '00:00', AR_TZ).utcMs!;
    assert.throws(() => {
      store.createBooking({
        bookingId: 'b3',
        courtId: 'c1',
        input: {
          date: '2026-05-10',
          startTime: '00:00',
          startAtMs: janStart,
          durationMinutes: 60,
        },
      });
    }, /Conflicto de turno/);

    // Turno contiguo exacto 00:30–01:30 NO colisiona
    const contiguo = store.createBooking({
      bookingId: 'b4',
      courtId: 'c1',
      input: { date: '2026-05-09', startTime: '00:30', durationMinutes: 60 },
    });
    assert.equal(contiguo.persistedFields.startTime, '00:30');
    assert.equal(contiguo.persistedFields.endTime, '01:30');
  });

  await t.test('2.2 Dos creaciones concurrentes en el mismo intervalo (serialización lógica en memoria)', () => {
    const store = new InMemoryLockProtocolStore();
    const attempts = ['intent_A', 'intent_B'].map((id) => {
      try {
        store.createBooking({
          bookingId: id,
          courtId: 'c1',
          input: { date: '2026-05-09', startTime: '22:00', durationMinutes: 60 },
        });
        return { id, ok: true };
      } catch (err: any) {
        return { id, ok: false, error: err.message };
      }
    });

    assert.equal(attempts.filter((a) => a.ok).length, 1);
    assert.equal(attempts.filter((a) => !a.ok).length, 1);
    assert.match(attempts.find((a) => !a.ok)!.error, /Conflicto de turno/);
  });

  await t.test('2.3 Canchas mutuamente bloqueadas propagan locks multi-día', () => {
    const store = new InMemoryLockProtocolStore();
    store.blockedCourts = {
      c_big: ['c_small_1', 'c_small_2'],
    };

    // Reservar c_big de 23:30 a 00:30 debe bloquear c_small_1 y c_small_2 en 2026-05-09 y 2026-05-10
    store.createBooking({
      bookingId: 'b_big',
      courtId: 'c_big',
      input: { date: '2026-05-09', startTime: '23:30', durationMinutes: 60 },
    });

    assert.ok(store.locks.get('cx_test__c_small_1__2026-05-10')?.bookings['b_big']);
    assert.ok(store.locks.get('cx_test__c_small_2__2026-05-10')?.bookings['b_big']);

    // Intentar reservar c_small_2 de 00:00 a 01:00 falla por conflicto
    assert.throws(() => {
      store.createBooking({
        bookingId: 'b_small',
        courtId: 'c_small_2',
        input: { date: '2026-05-09', startTime: '00:00', durationMinutes: 60 },
      });
    }, /Conflicto de turno/);
  });

  await t.test('2.4 Edición que expande a D+1, edición que achica liberando D+1 y cancelación/eliminación completa', () => {
    const store = new InMemoryLockProtocolStore();

    // Crear turno 23:00–00:00 (solo toca 2026-05-09)
    const created = store.createBooking({
      bookingId: 'b_mod',
      courtId: 'c1',
      input: { date: '2026-05-09', startTime: '23:00', durationMinutes: 60 },
    });
    assert.deepEqual(created.resolved.temporal.calendarDatesSpanned, ['2026-05-09']);
    assert.equal(store.locks.has('cx_test__c1__2026-05-10'), false);

    // Expandir a 90 min (23:00–00:30) -> adquiere lock en 2026-05-10 sin autocolisionar
    let currDoc: Record<string, any> = {
      id: 'b_mod',
      courtId: 'c1',
      ...created.persistedFields,
    };
    const expanded = store.updateBooking({
      bookingId: 'b_mod',
      currDoc,
      patch: { durationMinutes: 90 },
    });
    assert.equal(expanded.resolved?.ok, true);
    assert.ok(store.locks.get('cx_test__c1__2026-05-09')?.bookings['b_mod']);
    assert.ok(store.locks.get('cx_test__c1__2026-05-10')?.bookings['b_mod']);

    // Otro turno en 00:00–01:00 ahora colisiona contra el lock expandido en D+1
    assert.throws(() => {
      store.createBooking({
        bookingId: 'b_other',
        courtId: 'c1',
        input: { date: '2026-05-09', startTime: '00:00', durationMinutes: 60 },
      });
    }, /Conflicto de turno/);

    // Achicar a 60 min (23:00–00:00) -> libera 2026-05-10
    assert.ok(isResolvedBookingPersistence(expanded.resolved));
    if (!isResolvedBookingPersistence(expanded.resolved)) return;
    currDoc = {
      id: 'b_mod',
      courtId: 'c1',
      ...buildPersistedBookingTemporalFields(expanded.resolved, (ms) => ({ toMillis: () => ms })),
    };
    const shrunk = store.updateBooking({
      bookingId: 'b_mod',
      currDoc,
      patch: { durationMinutes: 60 },
    });
    assert.ok(store.locks.get('cx_test__c1__2026-05-09')?.bookings['b_mod']);
    assert.equal(store.locks.get('cx_test__c1__2026-05-10')?.bookings['b_mod'], undefined);

    // Volver a expandir y luego cancelar -> libera ambos locks (D y D+1)
    assert.ok(isResolvedBookingPersistence(shrunk.resolved));
    if (!isResolvedBookingPersistence(shrunk.resolved)) return;
    currDoc = {
      id: 'b_mod',
      courtId: 'c1',
      ...buildPersistedBookingTemporalFields(shrunk.resolved, (ms) => ({ toMillis: () => ms })),
    };
    const reExpanded = store.updateBooking({
      bookingId: 'b_mod',
      currDoc,
      patch: { durationMinutes: 90 },
    });
    assert.ok(isResolvedBookingPersistence(reExpanded.resolved));
    if (!isResolvedBookingPersistence(reExpanded.resolved)) return;
    currDoc = {
      id: 'b_mod',
      courtId: 'c1',
      ...buildPersistedBookingTemporalFields(reExpanded.resolved, (ms) => ({ toMillis: () => ms })),
    };
    store.updateBooking({
      bookingId: 'b_mod',
      currDoc,
      patch: { status: 'cancelado' },
    });
    assert.equal(store.locks.get('cx_test__c1__2026-05-09')?.bookings['b_mod'], undefined);
    assert.equal(store.locks.get('cx_test__c1__2026-05-10')?.bookings['b_mod'], undefined);

    // Eliminación definitiva también calcula todas las fechas tocadas (incluye D y D+1 en legacy sin startAt)
    const deleteDatesV2 = resolveLockCalendarDatesForBooking(currDoc, store.schedule);
    assert.deepEqual(deleteDatesV2, ['2026-05-09', '2026-05-10']);

    const deleteDatesLegacy = resolveLockCalendarDatesForBooking(
      { date: '2026-05-09', startTime: '23:30', endTime: '00:30' },
      store.schedule
    );
    assert.deepEqual(deleteDatesLegacy, ['2026-05-09', '2026-05-10']);
  });
});

test('Etapa 2 — Compatibilidad legacy y recuperación acotada', async (t) => {
  const schedule = buildOvernightSchedule();

  await t.test('3.1 Lock legacy sin startAtMs/endAtMs detecta solapamiento con reserva nueva', () => {
    const legacyEntry = {
      bookingId: 'old_1',
      courtId: 'c1',
      courtName: 'Cancha 1',
      startTime: '23:30',
      endTime: '00:30',
      startMin: 1410,
      endMin: 30,
      userName: 'Pepe',
      status: 'confirmado',
    };

    const norm = normalizeLockEntryTemporal('old_1', legacyEntry, '2026-05-09', schedule);
    assert.equal(norm.valid, true);
    assert.deepEqual(norm.calendarDatesSpanned, ['2026-05-09', '2026-05-10']);

    const store = new InMemoryLockProtocolStore();
    // Lock v1 preexistente en 2026-05-09 (sin lockProtocolVersion: 2 y sin startAtMs/endAtMs)
    store.locks.set(buildBookingLockDocId('cx_test', 'c1', '2026-05-09'), {
      bookings: { old_1: legacyEntry },
    });

    assert.throws(() => {
      store.createBooking({
        bookingId: 'new_1',
        courtId: 'c1',
        input: { date: '2026-05-09', startTime: '23:00', durationMinutes: 60 },
      });
    }, /Conflicto de turno/);
  });

  await t.test('3.2 Lock faltante o v1 recupera reservas legacy acotadas, ignora canceladas y no resucita en v2', () => {
    const seedDates = computeBoundedLegacySeedDates(['2026-05-10'], '2026-05-09');
    assert.deepEqual(seedDates, ['2026-05-08', '2026-05-09', '2026-05-10']);

    const legacyBookings = [
      // Turno legacy que cruza medianoche desde 2026-05-09 (23:30 -> 00:30 del 2026-05-10)
      {
        id: 'leg_cross',
        courtId: 'c1',
        courtName: 'Cancha 1',
        date: '2026-05-09',
        startTime: '23:30',
        endTime: '00:30',
        status: 'confirmado',
        userName: 'Ana',
      },
      // Turno legacy en formato start_time ISO con offset
      {
        id: 'leg_iso',
        courtId: 'c1',
        courtName: 'Cancha 1',
        start_time: '2026-05-10T01:00:00-03:00',
        durationMinutes: 60,
        status: 'confirmado',
        userName: 'Luis',
      },
      // Turno legacy cancelado -> debe ignorarse
      {
        id: 'leg_cancelled',
        courtId: 'c1',
        courtName: 'Cancha 1',
        date: '2026-05-10',
        startTime: '00:00',
        endTime: '01:00',
        status: 'cancelado',
        userName: 'Cancelado',
      },
    ];

    // Lock inexistente en 2026-05-10 debe recuperar leg_cross y leg_iso, e ignorar leg_cancelled
    const seededMapV1 = buildEffectiveLockBookingsMap({
      lockSnapExists: false,
      lockSnapData: null,
      lockCourtId: 'c1',
      lockCalendarDate: '2026-05-10',
      affectedCourtIdsForLockCourt: ['c1'],
      legacySeedBookings: legacyBookings,
      schedule,
    });
    assert.ok(seededMapV1['leg_cross']);
    assert.ok(seededMapV1['leg_iso']);
    assert.equal(seededMapV1['leg_cancelled'], undefined);

    // Lock YA inicializado con lockProtocolVersion === 2 NO vuelve a rehidratar legacySeedBookings (evita resurrección fantasma)
    const mapV2 = buildEffectiveLockBookingsMap({
      lockSnapExists: true,
      lockSnapData: {
        lockProtocolVersion: BOOKING_LOCK_PROTOCOL_VERSION,
        bookings: {},
      },
      lockCourtId: 'c1',
      lockCalendarDate: '2026-05-10',
      affectedCourtIdsForLockCourt: ['c1'],
      legacySeedBookings: legacyBookings,
      schedule,
    });
    assert.deepEqual(mapV2, {});
  });

  await t.test('3.3 Actualización de estado o cancelación sin seeding previo no marca lock v1/inexistente como v2', () => {
    const planNoSeedStatus = planBookingLockMutations({
      bookingId: 'b_hist',
      complexId: 'cx_test',
      isCancelled: false,
      oldDescriptors: buildLockDescriptors('cx_test', ['c1'], ['2026-05-09']),
      newDescriptors: buildLockDescriptors('cx_test', ['c1'], ['2026-05-09']),
      newLockEntry: {
        bookingId: 'b_hist',
        courtId: 'c1',
        courtName: 'Cancha 1',
        userName: 'Hist',
        status: 'jugado',
        startAtMs: 1,
        endAtMs: 2,
        date: '2026-05-09',
        startTime: '18:00',
        endTime: '19:00',
        startMin: 1080,
        endMin: 1140,
      },
      targetStartAtMs: 1,
      targetEndAtMs: 2,
      targetCourtName: 'Cancha 1',
      lockSnapshotsByKey: {
        'cx_test__c1__2026-05-09': { exists: false, data: null },
      },
      affectedCourtsByLockCourtId: { c1: ['c1'] },
      legacySeedBookings: [],
      schedule,
      checkConflicts: false,
    });
    // Sin snapshot previo y sin checkConflicts/seeding, no debe crear lock v2 parcial
    assert.equal(planNoSeedStatus.mutations.length, 0);

    // Si existía v1 con la reserva y solo se cancela, libera sin promover a v2
    const planCancelV1 = planBookingLockMutations({
      bookingId: 'b_hist',
      complexId: 'cx_test',
      isCancelled: true,
      oldDescriptors: buildLockDescriptors('cx_test', ['c1'], ['2026-05-09']),
      newDescriptors: [],
      newLockEntry: null,
      targetStartAtMs: null,
      targetEndAtMs: null,
      targetCourtName: 'Cancha 1',
      lockSnapshotsByKey: {
        'cx_test__c1__2026-05-09': {
          exists: true,
          data: { bookings: { b_hist: { bookingId: 'b_hist', startTime: '18:00', endTime: '19:00' } } },
        },
      },
      affectedCourtsByLockCourtId: { c1: ['c1'] },
      legacySeedBookings: [],
      schedule,
      checkConflicts: false,
    });
    assert.equal(planCancelV1.mutations.length, 1);
    assert.equal(planCancelV1.mutations[0].lockProtocolVersion, 1);
    assert.equal(planCancelV1.mutations[0].bookingsMap['b_hist'], undefined);
  });

  await t.test('3.4 Compatibilidad de lectura (equivalente temporal de formatBookingToMatch) para v2 y legacy', () => {
    const startMs = zonedDateTimeToUtcMs('2026-05-09', '23:30', AR_TZ).utcMs!;
    const endMs = startMs + 60 * 60_000;

    // Documento v2 con startAt/endAt Timestamps
    const v2MatchFields = resolveBookingMatchTemporalFields(
      {
        date: '2026-05-09',
        startTime: '23:30',
        endTime: '00:30',
        durationMinutes: 60,
        startAt: { toMillis: () => startMs },
        endAt: { toMillis: () => endMs },
      },
      schedule
    );
    assert.equal(v2MatchFields.dateStr, '2026-05-09');
    assert.equal(v2MatchFields.startIsoDate, '2026-05-09');
    assert.equal(v2MatchFields.endIsoDate, '2026-05-10');
    assert.equal(v2MatchFields.startHour, '23:30');
    assert.equal(v2MatchFields.endHour, '00:30');
    assert.equal(v2MatchFields.durationMinutes, 60);
    assert.equal(v2MatchFields.startAtMs, startMs);
    assert.equal(v2MatchFields.endAtMs, endMs);

    // Documento legacy con start_time ISO naive sin startAt
    const legacyIsoFields = resolveBookingMatchTemporalFields(
      {
        start_time: '2026-05-09T23:30:00',
        end_time: '2026-05-10T00:30:00',
      },
      schedule
    );
    assert.equal(legacyIsoFields.dateStr, '2026-05-09');
    assert.equal(legacyIsoFields.startIsoDate, '2026-05-09');
    assert.equal(legacyIsoFields.endIsoDate, '2026-05-10');
    assert.equal(legacyIsoFields.durationMinutes, 60);
  });
});
