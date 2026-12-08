import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  BookingQueryError,
  LEGACY_DATE_LIMITATION_REASON,
  getBookingsCacheStats,
  getCachedBookingsCoveringRange,
  invalidateBookingsCache,
  resetBookingsQueryStateForTests,
  subscribeToBookingsCacheInvalidation,
  subscribeToBookingsInDateRange,
  type BookingQueryAdapter,
} from '../src/lib/bookings';
import {
  AGENDA_LIST_FUTURE_DAYS,
  AGENDA_LIST_PAST_DAYS,
  AgendaListSection,
  BookingStepOneForm,
  classifyAndSortAgendaMatches,
  createEmptyAgendaPagedSlice,
  executeAgendaPagedStep,
  getAvailableBookingHours,
  isAgendaRangeCoveredBy,
  isCourtOccupiedAtBookingTime,
  mergeAgendaBookingSources,
  resolveAgendaCalendarWeekRange,
  resolveAgendaListLiveWindow,
  resolveModalAvailabilityRange,
  subscribeToModalAvailability,
} from '../src/modules/agenda/index';
import { normalizeComplexSchedule } from '../src/shared/temporal';
import type { Match } from '../src/types';

type StoredDoc = { id: string; data: Record<string, any> };
type RecordedCall =
  | { kind: 'onSnapshot'; constraints: Array<{ type: string; args: any[] }> }
  | { kind: 'getDocs'; constraints: Array<{ type: string; args: any[] }> }
  | { kind: 'getDoc'; id: string };

function createMockFirestoreAdapter(
  initialDocs: Array<{ id: string; data: Record<string, any> }> = []
) {
  const docs = new Map<string, Record<string, any>>();
  for (const item of initialDocs) {
    docs.set(item.id, { ...item.data });
  }

  const calls: RecordedCall[] = [];
  const activeListeners = new Map<
    number,
    {
      queryConstraints: Array<{ type: string; args: any[] }>;
      onNext: (snap: any) => void;
      onError?: (err: unknown) => void;
      unsubscribed: boolean;
    }
  >();
  let nextListenerId = 1;

  let injectedOnSnapshotError: any = null;
  let injectedGetDocsError: any = null;
  let injectedGetDocError: any = null;

  function makeDocSnapshot(id: string, data: Record<string, any> | undefined) {
    return {
      id,
      exists: () => data !== undefined,
      data: () => (data !== undefined ? { ...data } : undefined),
    };
  }

  function evaluateConstraints(constraints: Array<{ type: string; args: any[] }>) {
    let results: StoredDoc[] = Array.from(docs.entries()).map(([id, data]) => ({
      id,
      data: { ...data },
    }));

    const wheres = constraints.filter((c) => c.type === 'where');
    const orders = constraints.filter((c) => c.type === 'orderBy');
    const startAfters = constraints.filter((c) => c.type === 'startAfter');
    const limits = constraints.filter((c) => c.type === 'limit');

    for (const w of wheres) {
      const [field, op, value] = w.args;
      results = results.filter((entry) => {
        const fieldVal = entry.data[field];
        if (fieldVal === undefined || fieldVal === null) return false;
        if (op === '==') return fieldVal === value;
        if (op === '>=') return fieldVal >= value;
        if (op === '<=') return fieldVal <= value;
        if (op === '>') return fieldVal > value;
        if (op === '<') return fieldVal < value;
        return false;
      });
    }

    if (orders.length > 0) {
      const [orderField, dir = 'asc'] = orders[0].args;
      results = results.filter(
        (entry) => entry.data[orderField] !== undefined && entry.data[orderField] !== null
      );
      const mult = dir === 'desc' ? -1 : 1;
      results.sort((a, b) => {
        const va = String(a.data[orderField]);
        const vb = String(b.data[orderField]);
        if (va < vb) return -1 * mult;
        if (va > vb) return 1 * mult;
        if (a.id < b.id) return -1 * mult;
        if (a.id > b.id) return 1 * mult;
        return 0;
      });
    }

    if (startAfters.length > 0) {
      const cursorSnap = startAfters[0].args[0];
      const cursorId = String(cursorSnap?.id || '');
      const cursorData =
        typeof cursorSnap?.data === 'function' ? cursorSnap.data() : undefined;
      if (orders.length > 0 && cursorData) {
        const [orderField, dir = 'asc'] = orders[0].args;
        const mult = dir === 'desc' ? -1 : 1;
        const cVal = String(cursorData[orderField]);
        results = results.filter((entry) => {
          const eVal = String(entry.data[orderField]);
          if (eVal !== cVal) {
            return eVal < cVal ? mult < 0 : mult > 0;
          }
          if (entry.id === cursorId) return false;
          return entry.id < cursorId ? mult < 0 : mult > 0;
        });
      }
    }

    if (limits.length > 0) {
      const limitCount = Number(limits[0].args[0]);
      results = results.slice(0, limitCount);
    }

    return results;
  }

  function makeQuerySnapshot(matched: StoredDoc[], fromCache = false) {
    const docSnaps = matched.map((m) => makeDocSnapshot(m.id, m.data));
    return {
      docs: docSnaps,
      empty: docSnaps.length === 0,
      size: docSnaps.length,
      metadata: { fromCache },
      forEach: (cb: (snap: any) => void) => docSnaps.forEach(cb),
    };
  }

  const adapter: BookingQueryAdapter = {
    db: { mockDb: true } as any,
    collection: (_db, name) => ({ kind: 'collection', name }) as any,
    doc: (_db, name, id) => ({ kind: 'doc', name, id }) as any,
    where: (field, op, val) => ({ type: 'where', args: [field, op, val] }) as any,
    orderBy: (field, dir = 'asc') => ({ type: 'orderBy', args: [field, dir] }) as any,
    limit: (n) => ({ type: 'limit', args: [n] }) as any,
    startAfter: (snap) => ({ type: 'startAfter', args: [snap] }) as any,
    query: (colRef: any, ...constraints: any[]) => ({
      kind: 'query',
      colRef,
      constraints,
    }) as any,
    getDoc: async (docRef: any) => {
      calls.push({ kind: 'getDoc', id: docRef.id });
      if (injectedGetDocError) throw injectedGetDocError;
      return makeDocSnapshot(docRef.id, docs.get(docRef.id)) as any;
    },
    getDocs: async (queryRef: any) => {
      const constraints = queryRef?.constraints ?? [];
      calls.push({ kind: 'getDocs', constraints });
      if (injectedGetDocsError) throw injectedGetDocsError;
      return makeQuerySnapshot(evaluateConstraints(constraints)) as any;
    },
    onSnapshot: (queryRef: any, onNext: (snap: any) => void, onError?: (err: unknown) => void) => {
      const constraints = queryRef?.constraints ?? [];
      calls.push({ kind: 'onSnapshot', constraints });

      const listenerId = nextListenerId++;
      const entry = {
        queryConstraints: constraints,
        onNext,
        onError,
        unsubscribed: false,
      };
      activeListeners.set(listenerId, entry);

      if (injectedOnSnapshotError) {
        if (onError) onError(injectedOnSnapshotError);
        return () => {
          entry.unsubscribed = true;
          activeListeners.delete(listenerId);
        };
      }

      onNext(makeQuerySnapshot(evaluateConstraints(constraints), false));

      return () => {
        entry.unsubscribed = true;
        activeListeners.delete(listenerId);
      };
    },
  };

  function pushAllSnapshots() {
    for (const entry of activeListeners.values()) {
      if (entry.unsubscribed) continue;
      entry.onNext(makeQuerySnapshot(evaluateConstraints(entry.queryConstraints), false));
    }
  }

  return {
    adapter,
    calls,
    activeListeners,
    upsertDoc(id: string, data: Record<string, any>) {
      docs.set(id, { ...data });
      pushAllSnapshots();
    },
    deleteDoc(id: string) {
      docs.delete(id);
      pushAllSnapshots();
    },
    setOnSnapshotError(err: unknown) {
      injectedOnSnapshotError = err;
    },
    setGetDocsError(err: unknown) {
      injectedGetDocsError = err;
    },
  };
}

function makeRawBooking(
  id: string,
  complexId: string,
  date: string,
  extra: Record<string, any> = {}
) {
  return {
    id,
    data: {
      complexId,
      date,
      startTime: '19:00',
      endTime: '20:00',
      durationMinutes: 60,
      courtId: 'c1',
      courtName: 'Cancha 1',
      clientName: `Cliente ${id}`,
      price: 25000,
      deposit: 5000,
      status: 'confirmado',
      createdSource: 'complejo',
      ...extra,
    },
  };
}

test('ETAPA 3 — OPTIMIZACIÓN INTEGRAL DE LECTURAS DE FIRESTORE EN AGENDA', async (t) => {
  t.beforeEach(() => {
    resetBookingsQueryStateForTests();
  });

  await t.test(
    '1. Calendario: rango semanal [lunes - 1, domingo + 1] estable dentro de la semana y caché al volver de otra semana',
    () => {
      const schedule = normalizeComplexSchedule({
        timeZone: 'America/Argentina/Buenos_Aires',
        openingTime: '18:00',
        closingTime: '02:00',
      });

      // Miércoles 2026-05-13 -> semana lun 2026-05-11 .. dom 2026-05-17 -> rango [2026-05-10, 2026-05-18]
      const wedRange = resolveAgendaCalendarWeekRange('2026-05-13', schedule);
      const monRange = resolveAgendaCalendarWeekRange('2026-05-11', schedule);
      const sunRange = resolveAgendaCalendarWeekRange('2026-05-17', schedule);

      assert.deepEqual(wedRange, { startDate: '2026-05-10', endDate: '2026-05-18' });
      assert.deepEqual(monRange, wedRange);
      assert.deepEqual(sunRange, wedRange);

      const mock = createMockFirestoreAdapter([
        makeRawBooking('w1_sun_prev', 'comp_a', '2026-05-10', { startTime: '23:00', endTime: '00:00' }),
        makeRawBooking('w1_wed', 'comp_a', '2026-05-13'),
        makeRawBooking('w1_mon_next', 'comp_a', '2026-05-18', { startTime: '00:30', endTime: '01:30' }),
        makeRawBooking('w2_mid', 'comp_a', '2026-05-20'),
        makeRawBooking('outside_old', 'comp_a', '2026-03-01'),
        makeRawBooking('other_complex', 'comp_b', '2026-05-13'),
      ]);

      const week1Events: string[][] = [];
      const unsubWeek1 = subscribeToBookingsInDateRange(
        'comp_a',
        wedRange.startDate,
        wedRange.endDate,
        (b) => week1Events.push(b.map((x) => String(x.id)).sort()),
        { adapter: mock.adapter, reuseCoveringListener: true }
      );

      assert.equal(mock.calls.filter((c) => c.kind === 'onSnapshot').length, 1);
      assert.equal(mock.activeListeners.size, 1);
      assert.deepEqual(week1Events[0], ['w1_mon_next', 'w1_sun_prev', 'w1_wed']);

      // Cambio a semana 2: desuscribe semana 1 y abre exactamente 1 listener acotado a semana 2
      unsubWeek1();
      assert.equal(mock.activeListeners.size, 0);

      const nextWeekRange = resolveAgendaCalendarWeekRange('2026-05-20', schedule);
      assert.deepEqual(nextWeekRange, { startDate: '2026-05-17', endDate: '2026-05-25' });

      const unsubWeek2 = subscribeToBookingsInDateRange(
        'comp_a',
        nextWeekRange.startDate,
        nextWeekRange.endDate,
        () => {},
        { adapter: mock.adapter, reuseCoveringListener: true }
      );
      assert.equal(mock.calls.filter((c) => c.kind === 'onSnapshot').length, 2);
      assert.equal(mock.activeListeners.size, 1);

      // Al volver a semana 1, la caché pasiva la cubre al instante sin espera
      const cachedBack = getCachedBookingsCoveringRange(
        'comp_a',
        wedRange.startDate,
        wedRange.endDate,
        { includeStaleData: false }
      );
      assert.equal(cachedBack.coverage.isComplete, true);
      assert.deepEqual(
        cachedBack.bookings.map((b) => String(b.id)).sort(),
        ['w1_mon_next', 'w1_sun_prev', 'w1_wed']
      );

      unsubWeek2();
      assert.equal(mock.activeListeners.size, 0);
    }
  );

  await t.test(
    '2. Lista: ventana viva [hoy - 7, hoy + 30] + paginación cursor desc/asc sin duplicados ni saltos en misma fecha + merge autoritativo',
    async () => {
      const schedule = normalizeComplexSchedule({
        timeZone: 'America/Argentina/Buenos_Aires',
      });
      const bounds = resolveAgendaListLiveWindow('2026-05-15', schedule);
      assert.equal(AGENDA_LIST_PAST_DAYS, 7);
      assert.equal(AGENDA_LIST_FUTURE_DAYS, 30);
      assert.deepEqual(bounds.liveRange, {
        startDate: '2026-05-08',
        endDate: '2026-06-14',
      });
      assert.equal(bounds.historyUpperEndDate, '2026-05-07');
      assert.equal(bounds.futureLowerStartDate, '2026-06-15');

      const mock = createMockFirestoreAdapter([
        // Pasado histórico (<= 2026-05-07), incluyendo 3 en la misma fecha 2026-05-05
        makeRawBooking('p1', 'comp_a', '2026-05-07', { status: 'jugado' }),
        makeRawBooking('p2', 'comp_a', '2026-05-05', { status: 'jugado' }),
        makeRawBooking('p3', 'comp_a', '2026-05-05', { status: 'cancelado' }),
        makeRawBooking('p4', 'comp_a', '2026-05-05', { status: 'jugado' }),
        makeRawBooking('p5', 'comp_a', '2026-05-01', { status: 'jugado' }),
        // Dentro de ventana viva [2026-05-08 .. 2026-06-14]
        makeRawBooking('live_1', 'comp_a', '2026-05-15'),
        // Futuro lejano (>= 2026-06-15)
        makeRawBooking('f1', 'comp_a', '2026-06-20'),
        makeRawBooking('f2', 'comp_a', '2026-06-20'),
        makeRawBooking('f3', 'comp_a', '2026-06-25'),
        // Otro complejo
        makeRawBooking('other_p', 'comp_b', '2026-05-05'),
      ]);

      // Paginación histórica (pageSize=2)
      let pastState = createEmptyAgendaPagedSlice();
      pastState = (await executeAgendaPagedStep({
        complexId: 'comp_a',
        direction: 'desc',
        endDate: bounds.historyUpperEndDate,
        prevState: pastState,
        reset: true,
        pageSize: 2,
        adapter: mock.adapter,
      }))!;
      assert.equal(pastState.status, 'partial');
      assert.equal(pastState.hasMore, true);
      assert.equal(pastState.items.length, 2);

      pastState = (await executeAgendaPagedStep({
        complexId: 'comp_a',
        direction: 'desc',
        endDate: bounds.historyUpperEndDate,
        prevState: pastState,
        pageSize: 2,
        adapter: mock.adapter,
      }))!;
      assert.equal(pastState.status, 'partial');
      assert.equal(pastState.items.length, 4);

      pastState = (await executeAgendaPagedStep({
        complexId: 'comp_a',
        direction: 'desc',
        endDate: bounds.historyUpperEndDate,
        prevState: pastState,
        pageSize: 2,
        adapter: mock.adapter,
      }))!;
      assert.equal(pastState.status, 'complete');
      assert.equal(pastState.hasMore, false);
      assert.deepEqual(
        pastState.items.map((i) => String(i.id)),
        ['p1', 'p4', 'p3', 'p2', 'p5']
      );

      // Paginación futura (pageSize=2)
      let futureState = createEmptyAgendaPagedSlice();
      futureState = (await executeAgendaPagedStep({
        complexId: 'comp_a',
        direction: 'asc',
        startDate: bounds.futureLowerStartDate,
        prevState: futureState,
        reset: true,
        pageSize: 2,
        adapter: mock.adapter,
      }))!;
      assert.equal(futureState.hasMore, true);
      futureState = (await executeAgendaPagedStep({
        complexId: 'comp_a',
        direction: 'asc',
        startDate: bounds.futureLowerStartDate,
        prevState: futureState,
        pageSize: 2,
        adapter: mock.adapter,
      }))!;
      assert.equal(futureState.hasMore, false);
      assert.deepEqual(
        futureState.items.map((i) => String(i.id)),
        ['f1', 'f2', 'f3']
      );

      // Protección contra race condition / cambio de complejo (isStale)
      const staleResult = await executeAgendaPagedStep({
        complexId: 'comp_a',
        direction: 'asc',
        startDate: bounds.futureLowerStartDate,
        pageSize: 2,
        adapter: mock.adapter,
        isStale: () => true,
      });
      assert.equal(staleResult, null);

      // mergeAgendaBookingSources: un item que fue movido/eliminado de liveRange no revive desde slices paginados
      const merged = mergeAgendaBookingSources({
        liveBookings: [makeRawBooking('live_1', 'comp_a', '2026-05-15').data as any].map((d) => ({
          ...d,
          id: 'live_1',
        })),
        liveRange: bounds.liveRange,
        pastItems: [
          ...pastState.items,
          { id: 'deleted_in_live', date: '2026-05-12' } as Match,
        ],
        futureItems: [
          ...futureState.items,
          { id: 'moved_into_live', date: '2026-05-20' } as Match,
        ],
      });
      const mergedIds = merged.map((m) => String(m.id)).sort();
      assert.equal(mergedIds.includes('deleted_in_live'), false);
      assert.equal(mergedIds.includes('moved_into_live'), false);
      assert.equal(mergedIds.includes('live_1'), true);
      assert.equal(mergedIds.includes('p5'), true);
      assert.equal(mergedIds.includes('f3'), true);
    }
  );

  await t.test(
    '3. Invalidación de caché y propagación ante crear/editar/cancelar/eliminar/cobrar sin fugas entre complejos',
    () => {
      const mock = createMockFirestoreAdapter([
        makeRawBooking('a1', 'comp_a', '2026-05-15'),
        makeRawBooking('b1', 'comp_b', '2026-05-15'),
      ]);

      const unsubA = subscribeToBookingsInDateRange(
        'comp_a',
        '2026-05-14',
        '2026-05-16',
        () => {},
        { adapter: mock.adapter }
      );
      const unsubB = subscribeToBookingsInDateRange(
        'comp_b',
        '2026-05-14',
        '2026-05-16',
        () => {},
        { adapter: mock.adapter }
      );
      unsubA();
      unsubB();

      let invalidationsA = 0;
      let invalidationsB = 0;
      const unsubInvA = subscribeToBookingsCacheInvalidation('comp_a', () => {
        invalidationsA += 1;
      });
      const unsubInvB = subscribeToBookingsCacheInvalidation('comp_b', () => {
        invalidationsB += 1;
      });

      invalidateBookingsCache('comp_a');
      assert.equal(invalidationsA, 1);
      assert.equal(invalidationsB, 0);
      assert.equal(
        getCachedBookingsCoveringRange('comp_a', '2026-05-14', '2026-05-16').coverage.isComplete,
        false
      );
      assert.equal(
        getCachedBookingsCoveringRange('comp_b', '2026-05-14', '2026-05-16').coverage.isComplete,
        true
      );

      unsubInvA();
      unsubInvB();

      // Verificar en firestoreSync.ts + módulos propietarios que todas las mutaciones de bookings invalidan la caché (incluyendo delete permanente temprano)
      const fsSyncSrc = fs.readFileSync(
        path.resolve(process.cwd(), 'src/lib/firestoreSync.ts'),
        'utf8'
      );
      const bookingMutSrc = fs.readFileSync(
        path.resolve(process.cwd(), 'src/lib/bookings/bookingMutations.ts'),
        'utf8'
      );
      const financeMutSrc = fs.readFileSync(
        path.resolve(process.cwd(), 'src/lib/financeQueries/financeMutations.ts'),
        'utf8'
      );

      const facadeDelStart = fsSyncSrc.indexOf('export async function permanentlyDeleteBookingInFirestore');
      assert.ok(facadeDelStart >= 0, 'Debe existir permanentlyDeleteBookingInFirestore en firestoreSync.ts');
      assert.match(
        fsSyncSrc.slice(facadeDelStart, facadeDelStart + 400),
        /permanentlyDeleteBookingWithAdapter\(/
      );

      const delStart = bookingMutSrc.indexOf('export async function permanentlyDeleteBookingWithAdapter');
      const delEnd = bookingMutSrc.indexOf('export async function registerBookingPaymentWithAdapter');
      const delFn = bookingMutSrc.slice(delStart, delEnd);
      assert.equal(
        (delFn.match(/invalidateBookingsCache\(/g) || []).length >= 2,
        true,
        'permanentlyDeleteBookingWithAdapter debe invalidar la caché en ambos caminos (early return y definitivo)'
      );

      const extractedChecks: Array<[string, string, string]> = [
        ['cancelBookingWithPolicy', 'cancelBookingWithPolicyWithAdapter', bookingMutSrc],
        ['createOperationWithInitialPayment', 'createOperationWithInitialPaymentWithAdapter', financeMutSrc],
        ['registerOperationPayment', 'registerOperationPaymentWithAdapter', financeMutSrc],
        ['cancelOperationWithSettlement', 'cancelOperationWithSettlementWithAdapter', financeMutSrc],
        ['registerOperationPaymentsBatch', 'registerOperationPaymentsBatchWithAdapter', financeMutSrc],
        ['settleLegacyOrVirtualDebt', 'settleLegacyOrVirtualDebtWithAdapter', financeMutSrc],
      ];
      for (const [facadeName, extractedName, ownerSrc] of extractedChecks) {
        const facadeIdx = fsSyncSrc.indexOf(`export async function ${facadeName}`);
        assert.ok(facadeIdx >= 0, `Debe existir ${facadeName}`);
        assert.ok(
          fsSyncSrc.slice(facadeIdx, facadeIdx + 1200).includes(`${extractedName}(`),
          `${facadeName} debe delegar en ${extractedName}`
        );
        const startIdx = ownerSrc.indexOf(`export async function ${extractedName}`);
        assert.ok(startIdx >= 0, `Debe existir ${extractedName}`);
        const slice = ownerSrc.slice(startIdx, startIdx + 28000);
        assert.ok(
          slice.includes('invalidateBookingsCache('),
          `${extractedName} debe invalidar la caché de bookings al modificar una reserva`
        );
      }
    }
  );

  await t.test(
    '4. Modal CreateMatchModal: rango acotado [D - 1, D + 1], reutilización de listener de Agenda, cruce de medianoche y bloqueo ante error',
    () => {
      const schedule = normalizeComplexSchedule({
        timeZone: 'America/Argentina/Buenos_Aires',
        openingTime: '18:00',
        closingTime: '02:00',
      });
      const modalRange = resolveModalAvailabilityRange('2026-05-15', schedule);
      assert.deepEqual(modalRange, { startDate: '2026-05-14', endDate: '2026-05-16' });

      const mock = createMockFirestoreAdapter([
        // Reserva del día anterior 2026-05-14 a las 23:30 por 90 min (invade 00:00..01:00 del 2026-05-15)
        makeRawBooking('prev_day_late', 'comp_a', '2026-05-14', {
          startTime: '23:30',
          endTime: '01:00',
          durationMinutes: 90,
          courtId: 'c1',
        }),
        // Reserva del día operativo 2026-05-15 a las 20:00..21:00
        makeRawBooking('same_day', 'comp_a', '2026-05-15', {
          startTime: '20:00',
          endTime: '21:00',
          durationMinutes: 60,
          courtId: 'c1',
        }),
      ]);

      // Caso A: Agenda tiene listener semanal abierto que ya cubre [2026-05-14, 2026-05-16]
      const weekRange = resolveAgendaCalendarWeekRange('2026-05-15', schedule);
      assert.equal(isAgendaRangeCoveredBy(weekRange, modalRange), true);

      const unsubAgenda = subscribeToBookingsInDateRange(
        'comp_a',
        weekRange.startDate,
        weekRange.endDate,
        () => {},
        { adapter: mock.adapter }
      );
      assert.equal(mock.calls.filter((c) => c.kind === 'onSnapshot').length, 1);

      let modalBookings: Match[] = [];
      const unsubModalReused = subscribeToModalAvailability({
        complexId: 'comp_a',
        targetDateStr: '2026-05-15',
        schedule,
        adapter: mock.adapter,
        onBookings: (b) => {
          modalBookings = b;
        },
        onError: () => {
          assert.fail('No debía emitir error en cobertura reutilizada');
        },
      });

      // Debe reutilizar el listener activo de Agenda con 0 lecturas/listeners adicionales
      assert.equal(mock.calls.filter((c) => c.kind === 'onSnapshot').length, 1);
      assert.equal(modalBookings.length, 2);

      // Verificación real de disponibilidad: 20:00 está bloqueada por same_day; 00:30 del 2026-05-16? no,
      // para fecha operativa 2026-05-14 23:30 ocupa 2026-05-14 23:30 y madrugada del 15 00:00
      const courts = [{ id: 'c1', name: 'Cancha 1', price: 25000 }];
      assert.equal(
        isCourtOccupiedAtBookingTime({
          courtId: 'c1',
          date: '2026-05-15',
          time: '20:00',
          durationMinutes: 60,
          existingBookings: modalBookings,
          courts,
          venue: schedule,
        }),
        true
      );
      const availHours = getAvailableBookingHours({
        allHalfHourSlots: ['18:00', '19:00', '20:00', '21:00'],
        durationMinutes: 60,
        date: '2026-05-15',
        courtId: 'c1',
        existingBookings: modalBookings,
        selectedCourt: courts[0],
        courts,
        venue: schedule,
      });
      assert.equal(availHours.includes('20:00'), false);
      assert.equal(availHours.includes('18:00'), true);
      assert.equal(availHours.includes('21:00'), true);

      unsubModalReused();
      unsubAgenda();
      assert.equal(mock.activeListeners.size, 0);

      // Caso B: Error en disponibilidad no se oculta ni abre horarios falsos
      const errorMock = createMockFirestoreAdapter([]);
      errorMock.setOnSnapshotError({
        code: 'failed-precondition',
        message: 'The query requires an index: https://console.firebase.google.com/v1/r/project/crm-jogo-76af9/indexes?create_composite=modal',
      });
      let receivedErr: BookingQueryError | null = null;
      const unsubErr = subscribeToModalAvailability({
        complexId: 'comp_a',
        targetDateStr: '2026-05-15',
        schedule,
        adapter: errorMock.adapter,
        onBookings: () => {
          assert.fail('No debe emitir lista vacía como disponible cuando falla Firestore');
        },
        onError: (err) => {
          receivedErr = err;
        },
      });
      assert.ok(receivedErr);
      assert.equal((receivedErr as BookingQueryError).isMissingIndex, true);
      assert.equal(errorMock.calls.filter((c) => c.kind === 'getDocs').length, 0);
      unsubErr();
      assert.equal(getBookingsCacheStats('comp_a').activeListenerCount, 0);
    }
  );

  await t.test(
    '5. Transición temporal automática en memoria (Próximos -> En juego -> Jugados) + compatibilidad DST sin lecturas extra',
    () => {
      const baSchedule = normalizeComplexSchedule({
        timeZone: 'America/Argentina/Buenos_Aires',
        openingTime: '18:00',
        closingTime: '02:00',
      });
      const booking: Match = {
        id: 'live_shift',
        complexId: 'comp_a',
        date: '2026-05-15',
        startTime: '20:00',
        endTime: '21:00',
        durationMinutes: 60,
        status: 'confirmado',
      } as Match;

      const tBefore = new Date('2026-05-15T19:59:00-03:00').getTime();
      const tDuring = new Date('2026-05-15T20:00:00-03:00').getTime();
      const tAfter = new Date('2026-05-15T21:00:00-03:00').getTime();

      const before = classifyAndSortAgendaMatches([booking], baSchedule, tBefore);
      assert.equal(before.proximos.length, 1);
      assert.equal(before.enJuego.length, 0);
      assert.equal(before.jugados.length, 0);

      const during = classifyAndSortAgendaMatches([booking], baSchedule, tDuring);
      assert.equal(during.enJuego.length, 1);
      assert.equal(during.proximos.length, 0);
      assert.equal(during.jugados.length, 0);

      const after = classifyAndSortAgendaMatches([booking], baSchedule, tAfter);
      assert.equal(after.jugados.length, 1);
      assert.equal(after.enJuego.length, 0);
      assert.equal(after.proximos.length, 0);
      // Nunca muta el objeto original en memoria
      assert.equal(booking.status, 'confirmado');

      // DST (America/New_York transición 2026-03-08 02:00 -> 03:00)
      const nySchedule = normalizeComplexSchedule({
        timeZone: 'America/New_York',
        openingTime: '18:00',
        closingTime: '02:00',
      });
      const dstWeek = resolveAgendaCalendarWeekRange('2026-03-08', nySchedule);
      assert.deepEqual(dstWeek, { startDate: '2026-03-01', endDate: '2026-03-09' });
    }
  );

  await t.test(
    '6. Documentos legacy sin campo date quedan explícitamente excluidos sin fallback de escaneo completo + índices verificados',
    () => {
      const mock = createMockFirestoreAdapter([
        makeRawBooking('with_date', 'comp_a', '2026-05-15'),
        {
          id: 'legacy_no_date',
          data: {
            complexId: 'comp_a',
            startAtMs: Date.UTC(2026, 4, 15, 22, 0),
            status: 'confirmado',
            clientName: 'Legacy Sin Date',
          },
        },
      ]);

      let coverageOut: any = null;
      let idsOut: string[] = [];
      const unsub = subscribeToBookingsInDateRange(
        'comp_a',
        '2026-05-14',
        '2026-05-16',
        (b, meta) => {
          idsOut = b.map((x) => String(x.id));
          coverageOut = meta.coverage;
        },
        { adapter: mock.adapter }
      );

      assert.deepEqual(idsOut, ['with_date']);
      assert.equal(coverageOut.excludesLegacyWithoutDate, true);
      assert.equal(coverageOut.legacyLimitationReason, LEGACY_DATE_LIMITATION_REASON);
      assert.equal(mock.calls.filter((c) => c.kind === 'getDocs').length, 0);
      unsub();
    }
  );

  await t.test(
    '7. UI honesta en errores, cargas, paginación y contadores con "+" (AgendaListSection y BookingStepOneForm)',
    () => {
      const schedule = normalizeComplexSchedule({
        timeZone: 'America/Argentina/Buenos_Aires',
      });
      const nowMs = new Date('2026-05-15T19:30:00-03:00').getTime();
      const { enJuego, proximos, jugados, cancelados } = classifyAndSortAgendaMatches(
        [
          makeRawBooking('m_next', 'comp_a', '2026-05-15', {
            startTime: '21:00',
            endTime: '22:00',
          }).data as any,
          makeRawBooking('m_past', 'comp_a', '2026-05-01', {
            startTime: '19:00',
            endTime: '20:00',
            status: 'jugado',
          }).data as any,
        ].map((d, idx) => ({ ...d, id: `m_${idx}` })),
        schedule,
        nowMs
      );

      // Estado de carga inicial no debe mostrar vacíos falsos
      const htmlLoading = renderToStaticMarkup(
        React.createElement(AgendaListSection, {
          enJuego: [],
          proximos: [],
          jugados: [],
          cancelados: [],
          courtsCount: 2,
          getMatchHostDisplayName: (m) => m.clientName || 'Cliente',
          onMatchClick: () => {},
          isLoading: true,
        })
      );
      assert.ok(htmlLoading.includes('Cargando reservas...'));
      assert.ok(!htmlLoading.includes('No hay partidos disputados registrados.'));

      // Secciones sin contadores numéricos y botones de paginación cuando hasMore* = true
      const htmlPartial = renderToStaticMarkup(
        React.createElement(AgendaListSection, {
          enJuego,
          proximos,
          jugados,
          cancelados,
          collapsedSections: {
            en_juego: false,
            proximos: false,
            jugados: false,
            cancelados: true,
          },
          courtsCount: 2,
          getMatchHostDisplayName: (m) => m.clientName || 'Cliente',
          onMatchClick: () => {},
          hasMorePast: true,
          hasMoreFuture: true,
          onLoadMorePast: () => {},
          onLoadMoreFuture: () => {},
        })
      );
      assert.ok(htmlPartial.includes('>En juego<'));
      assert.ok(htmlPartial.includes('>Próximos<'));
      assert.ok(htmlPartial.includes('>Finalizados<'));
      assert.ok(htmlPartial.includes('>Cancelados<'));
      assert.ok(!htmlPartial.includes('(0)'));
      assert.ok(!htmlPartial.includes('(1+)'));
      assert.ok(htmlPartial.includes('Cargar más próximos'));
      assert.ok(htmlPartial.includes('Cargar más anteriores'));

      // Error de Firestore sin datos cargados: muestra error real + link índice + Reintentar y oculta grupos vacíos
      const missingIndexErr = new BookingQueryError(
        'The query requires an index: https://console.firebase.google.com/v1/r/project/crm-jogo-76af9/indexes?create_composite=list',
        {
          code: 'failed-precondition',
          operation: 'subscribe_range',
          complexId: 'comp_a',
          isMissingIndex: true,
          indexUrl:
            'https://console.firebase.google.com/v1/r/project/crm-jogo-76af9/indexes?create_composite=list',
        }
      );
      const htmlError = renderToStaticMarkup(
        React.createElement(AgendaListSection, {
          enJuego: [],
          proximos: [],
          jugados: [],
          cancelados: [],
          courtsCount: 2,
          getMatchHostDisplayName: (m) => m.clientName || 'Cliente',
          onMatchClick: () => {},
          error: missingIndexErr,
          onRetry: () => {},
        })
      );
      assert.ok(htmlError.includes('role="alert"'));
      assert.ok(htmlError.includes('No se pudieron cargar las reservas de la lista'));
      assert.ok(htmlError.includes('Crear índice requerido en Firestore'));
      assert.ok(htmlError.includes('Reintentar'));
      assert.ok(!htmlError.includes('>En juego<'));

      // BookingStepOneForm con availabilityError bloquea selector de horarios y expone Reintentar
      const htmlFormErr = renderToStaticMarkup(
        React.createElement(BookingStepOneForm, {
          data: { court_id: 'c1', date: '2026-05-15', time: '' },
          setData: () => {},
          courts: [{ id: 'c1', name: 'Cancha 1', price: 25000 }] as any,
          selectedCourt: { id: 'c1', name: 'Cancha 1', price: 25000 } as any,
          priceTotal: 25000,
          selectedDuration: 60,
          durationOptions: [{ duration: 60, available: true, price: 25000 }] as any,
          selectedUserName: '',
          isSelectUserOpen: false,
          setIsSelectUserOpen: () => {},
          userSearch: '',
          setUserSearch: () => {},
          userSearchInputRef: { current: null },
          filteredUsers: [],
          onOpenNewUser: () => {},
          allHalfHourSlots: ['18:00', '19:00', '20:00'],
          displayHours: [],
          isCourtOccupiedForTime: () => false,
          onCourtChange: () => {},
          errorMessage: null,
          availabilityError: missingIndexErr,
          onRetryAvailability: () => {},
        })
      );
      assert.ok(htmlFormErr.includes('Error de disponibilidad'));
      assert.ok(htmlFormErr.includes('No se pudo verificar la disponibilidad horaria'));
      assert.ok(htmlFormErr.includes('Crear índice requerido en Firestore'));
      assert.ok(htmlFormErr.includes('Reintentar'));
    }
  );

  await t.test(
    '8. Desacoplamiento arquitectónico: Agenda y App.tsx ya no pasan/usan subscribeToBookings global',
    () => {
      const readSrc = (rel: string) =>
        fs.readFileSync(path.resolve(process.cwd(), rel), 'utf8');

      const scheduleSrc = readSrc('src/modules/agenda/components/ScheduleView.tsx');
      const useAgendaSrc = readSrc('src/modules/agenda/hooks/useAgendaBookings.ts');
      const useModalSrc = readSrc('src/modules/agenda/hooks/useCreateMatchModal.ts');
      const appSrc = readSrc('src/App.tsx');

      for (const [name, src] of [
        ['ScheduleView.tsx', scheduleSrc],
        ['useAgendaBookings.ts', useAgendaSrc],
        ['useCreateMatchModal.ts', useModalSrc],
      ] as const) {
        assert.equal(
          src.includes('subscribeToBookings(') || /\bsubscribeToBookings\b/.test(src),
          false,
          `${name} no debe importar ni llamar a subscribeToBookings global`
        );
        assert.equal(
          src.includes('getCachedBookingsForComplex'),
          false,
          `${name} no debe depender de getCachedBookingsForComplex global`
        );
      }

      // ScheduleView limpia su intervalo de reloj al desmontarse
      assert.ok(scheduleSrc.includes('clearInterval(timer)'));

      // App.tsx desacopló <ScheduleView /> y modales de Agenda de activeBookings
      assert.equal(
        appSrc.includes('initialBookings={activeBookings}') ||
          appSrc.includes('controlledBookings={activeBookings}'),
        false,
        'App.tsx no debe pasar activeBookings a ScheduleView'
      );
      assert.ok(
        appSrc.includes('fetchBookingById(') &&
          appSrc.includes('subscribeToBookingsCacheInvalidation('),
        'App.tsx debe refrescar selectedMatch bajo demanda vía fetchBookingById'
      );
      assert.ok(
        appSrc.includes('bookings={selectedMatch ? [selectedMatch] : []}'),
        'Los modales de detalle/cobro de Agenda en App.tsx deben recibir solo [selectedMatch]'
      );

      // Tras Etapa 8, la suscripción global subscribeToBookings y activeBookings fueron retiradas de App.tsx
      assert.ok(appSrc.includes('<FinanceView'));
      assert.equal(appSrc.includes('subscribeToBookings('), false);
      assert.equal(appSrc.includes('const [activeBookings, setActiveBookings]'), false);
    }
  );
});
