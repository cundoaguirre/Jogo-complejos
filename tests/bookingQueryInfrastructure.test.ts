import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  BookingQueryError,
  fetchBookingById,
  fetchBookingsPage,
  getBookingsCacheStats,
  getCachedBookingsCoveringRange,
  invalidateBookingsCache,
  markBookingsCacheStale,
  resetBookingsQueryStateForTests,
  subscribeToBookingsInDateRange,
  type BookingQueryAdapter,
} from '../src/lib/bookings';
import {
  createSharedSubscription,
  formatBookingToMatch,
  isGenericClientPlaceholder,
  resolveClientName,
  resolveClientPhone,
} from '../src/lib/firestoreSync';
import * as firestoreSyncModule from '../src/lib/firestoreSync';

type StoredDoc = { id: string; data: Record<string, any> };

type RecordedCall =
  | { kind: 'onSnapshot'; constraints: Array<{ type: string; args: any[] }> }
  | { kind: 'getDocs'; constraints: Array<{ type: string; args: any[] }> }
  | { kind: 'getDoc'; id: string };

function createMockFirestoreAdapter(initialDocs: Array<{ id: string; data: Record<string, any> }> = []) {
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
      // En Firestore, orderBy excluye docs sin el campo ordenado y desempata implícitamente por __name__ en la misma dirección
      results = results.filter((entry) => entry.data[orderField] !== undefined && entry.data[orderField] !== null);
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
      const cursorData = typeof cursorSnap?.data === 'function' ? cursorSnap.data() : undefined;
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
      if (injectedGetDocError) {
        throw injectedGetDocError;
      }
      return makeDocSnapshot(docRef.id, docs.get(docRef.id)) as any;
    },
    getDocs: async (queryRef: any) => {
      const constraints = queryRef?.constraints ?? [];
      calls.push({ kind: 'getDocs', constraints });
      if (injectedGetDocsError) {
        throw injectedGetDocsError;
      }
      const matched = evaluateConstraints(constraints);
      return makeQuerySnapshot(matched) as any;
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
        const err = injectedOnSnapshotError;
        if (onError) onError(err);
        return () => {
          entry.unsubscribed = true;
          activeListeners.delete(listenerId);
        };
      }

      const matched = evaluateConstraints(constraints);
      onNext(makeQuerySnapshot(matched, false));

      return () => {
        entry.unsubscribed = true;
        activeListeners.delete(listenerId);
      };
    },
  };

  function pushAllSnapshots() {
    for (const entry of activeListeners.values()) {
      if (entry.unsubscribed) continue;
      const matched = evaluateConstraints(entry.queryConstraints);
      entry.onNext(makeQuerySnapshot(matched, false));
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
    emitListenerError(err: unknown) {
      for (const entry of Array.from(activeListeners.values())) {
        if (!entry.unsubscribed && entry.onError) {
          entry.onError(err);
        }
      }
    },
    setOnSnapshotError(err: unknown) {
      injectedOnSnapshotError = err;
    },
    setGetDocsError(err: unknown) {
      injectedGetDocsError = err;
    },
    setGetDocError(err: unknown) {
      injectedGetDocError = err;
    },
  };
}

function makeBookingRaw(id: string, complexId: string, date: string, extra: Record<string, any> = {}) {
  return {
    id,
    data: {
      complexId,
      date,
      startTime: '19:00',
      endTime: '20:00',
      courtId: 'cancha_1',
      courtName: 'Cancha 1',
      clientName: `Cliente ${id}`,
      price: 20000,
      deposit: 5000,
      status: 'confirmado',
      createdSource: 'complejo',
      ...extra,
    },
  };
}

test('ETAPA 1 — INFRAESTRUCTURA MODULAR DE CONSULTAS Y CACHÉ DE /bookings', async (t) => {
  t.beforeEach(() => {
    resetBookingsQueryStateForTests();
  });

  await t.test('1.1 Consultas y rangos: rango válido, bordes inclusivos, aislamiento entre complejos y rango vacío', () => {
    const mock = createMockFirestoreAdapter([
      makeBookingRaw('b_before', 'comp_a', '2026-04-30'),
      makeBookingRaw('b_start', 'comp_a', '2026-05-01'),
      makeBookingRaw('b_mid', 'comp_a', '2026-05-04'),
      makeBookingRaw('b_end', 'comp_a', '2026-05-07'),
      makeBookingRaw('b_after', 'comp_a', '2026-05-08'),
      makeBookingRaw('b_other_complex', 'comp_b', '2026-05-04'),
      // Reserva legacy sin campo date (ej. solo startAtMs)
      {
        id: 'b_legacy_nodate',
        data: {
          complexId: 'comp_a',
          startAtMs: Date.UTC(2026, 4, 4, 22, 0),
          clientName: 'Legacy Sin Date',
          status: 'confirmado',
        },
      },
    ]);

    const received: Array<{ ids: string[]; meta: any }> = [];
    const unsubA = subscribeToBookingsInDateRange(
      'comp_a',
      '2026-05-01',
      '2026-05-07',
      (bookings, meta) => {
        received.push({ ids: bookings.map((b) => String(b.id)), meta });
      },
      { adapter: mock.adapter }
    );

    assert.equal(received.length, 1);
    assert.deepEqual(received[0].ids.sort(), ['b_end', 'b_mid', 'b_start']);
    assert.equal(received[0].meta.coverage.status, 'complete');
    assert.equal(received[0].meta.coverage.isComplete, true);
    assert.equal(received[0].meta.coverage.queriedField, 'date');
    assert.equal(received[0].meta.coverage.excludesLegacyWithoutDate, true);
    assert.equal(received[0].meta.coverage.hasActiveListener, true);

    // Rango vacío válido en otro complejo
    const emptyReceived: Array<{ ids: string[]; meta: any }> = [];
    const unsubEmpty = subscribeToBookingsInDateRange(
      'comp_c',
      '2026-05-01',
      '2026-05-07',
      (bookings, meta) => {
        emptyReceived.push({ ids: bookings.map((b) => String(b.id)), meta });
      },
      { adapter: mock.adapter }
    );

    assert.equal(emptyReceived.length, 1);
    assert.deepEqual(emptyReceived[0].ids, []);
    assert.equal(emptyReceived[0].meta.coverage.status, 'complete');

    unsubA();
    unsubEmpty();
  });

  await t.test('1.2 Consultas y rangos: rechazo estricto de rangos inválidos, fechas malformadas y complexId inválido', () => {
    const mock = createMockFirestoreAdapter([]);

    assert.throws(
      () => subscribeToBookingsInDateRange('', '2026-05-01', '2026-05-07', () => {}, { adapter: mock.adapter }),
      (err: any) => err instanceof BookingQueryError && err.code === 'invalid-argument'
    );

    assert.throws(
      () => subscribeToBookingsInDateRange('comp/1', '2026-05-01', '2026-05-07', () => {}, { adapter: mock.adapter }),
      (err: any) => err instanceof BookingQueryError && err.code === 'invalid-argument'
    );

    assert.throws(
      () => subscribeToBookingsInDateRange('comp_a', '2026-05-10', '2026-05-01', () => {}, { adapter: mock.adapter }),
      (err: any) => err instanceof BookingQueryError && err.code === 'invalid-argument'
    );

    assert.throws(
      () => subscribeToBookingsInDateRange('comp_a', '2026-02-30', '2026-03-01', () => {}, { adapter: mock.adapter }),
      (err: any) => err instanceof BookingQueryError && err.code === 'invalid-argument'
    );

    assert.throws(
      () => subscribeToBookingsInDateRange('comp_a', '01-05-2026', '2026-05-07', () => {}, { adapter: mock.adapter }),
      (err: any) => err instanceof BookingQueryError && err.code === 'invalid-argument'
    );

    // Ninguna consulta de Firestore debe haberse ejecutado
    assert.equal(mock.calls.length, 0);
  });

  await t.test('2.1 Paginación por cursor: primera página, siguiente página, última página y cero duplicados con misma fecha', async () => {
    const mock = createMockFirestoreAdapter([
      makeBookingRaw('b1', 'comp_a', '2026-05-10'),
      makeBookingRaw('b2', 'comp_a', '2026-05-10'),
      makeBookingRaw('b3', 'comp_a', '2026-05-10'),
      makeBookingRaw('b4', 'comp_a', '2026-05-10'),
      makeBookingRaw('b5', 'comp_a', '2026-05-10'),
      makeBookingRaw('b6', 'comp_a', '2026-05-09'),
      makeBookingRaw('b_other', 'comp_b', '2026-05-10'),
      // Doc legacy sin date debe quedar excluido por orderBy('date')
      {
        id: 'b_legacy',
        data: { complexId: 'comp_a', startAtMs: 1778400000000, status: 'confirmado' },
      },
    ]);

    const seenAsc: string[] = [];
    let cursor: any = null;
    let pageCount = 0;

    do {
      const page = await fetchBookingsPage({
        complexId: 'comp_a',
        startDate: '2026-05-01',
        endDate: '2026-05-31',
        pageSize: 2,
        direction: 'asc',
        cursor,
        adapter: mock.adapter,
      });
      pageCount += 1;
      for (const item of page.items) {
        seenAsc.push(String(item.id));
      }
      assert.equal(page.coverage.excludesLegacyWithoutDate, true);
      cursor = page.nextCursor;
      if (!page.hasMore) {
        assert.equal(page.nextCursor, null);
      } else {
        assert.ok(page.nextCursor);
      }
    } while (cursor);

    assert.equal(pageCount, 3);
    assert.equal(seenAsc.length, 6);
    assert.equal(new Set(seenAsc).size, 6);
    assert.deepEqual(seenAsc, ['b6', 'b1', 'b2', 'b3', 'b4', 'b5']);

    // También en orden descendente sin saltos ni duplicados entre fechas iguales
    const seenDesc: string[] = [];
    cursor = null;
    do {
      const page = await fetchBookingsPage({
        complexId: 'comp_a',
        pageSize: 2,
        direction: 'desc',
        cursor,
        adapter: mock.adapter,
      });
      seenDesc.push(...page.items.map((i) => String(i.id)));
      cursor = page.nextCursor;
    } while (cursor);

    assert.deepEqual(seenDesc, ['b5', 'b4', 'b3', 'b2', 'b1', 'b6']);
  });

  await t.test('2.2 Paginación por cursor: rechazo de cursor inválido, de otro complejo, sin date o fuera de rango', async () => {
    const mock = createMockFirestoreAdapter([makeBookingRaw('b1', 'comp_a', '2026-05-10')]);

    await assert.rejects(
      () =>
        fetchBookingsPage({
          complexId: 'comp_a',
          cursor: { id: 'bad' } as any,
          adapter: mock.adapter,
        }),
      (err: any) => err instanceof BookingQueryError && err.code === 'invalid-argument'
    );

    const foreignCursor = {
      id: 'b_foreign',
      exists: () => true,
      data: () => ({ complexId: 'comp_b', date: '2026-05-10' }),
    } as any;
    await assert.rejects(
      () =>
        fetchBookingsPage({
          complexId: 'comp_a',
          cursor: foreignCursor,
          adapter: mock.adapter,
        }),
      (err: any) => err instanceof BookingQueryError && err.code === 'complex-mismatch'
    );

    const outOfRangeCursor = {
      id: 'b_old',
      exists: () => true,
      data: () => ({ complexId: 'comp_a', date: '2026-04-20' }),
    } as any;
    await assert.rejects(
      () =>
        fetchBookingsPage({
          complexId: 'comp_a',
          startDate: '2026-05-01',
          endDate: '2026-05-31',
          cursor: outOfRangeCursor,
          adapter: mock.adapter,
        }),
      (err: any) => err instanceof BookingQueryError && err.code === 'invalid-argument'
    );

    await assert.rejects(
      () =>
        fetchBookingsPage({
          complexId: 'comp_a',
          pageSize: 0,
          adapter: mock.adapter,
        }),
      (err: any) => err instanceof BookingQueryError && err.code === 'invalid-argument'
    );

    assert.equal(mock.calls.length, 0);
  });

  await t.test('3. Lectura puntual fetchBookingById: éxito, null si no existe, rechazo cross-tenant y cero escaneos', async () => {
    const mock = createMockFirestoreAdapter([
      makeBookingRaw('bk_1', 'comp_a', '2026-05-12', { clientName: 'Juan Pérez' }),
      makeBookingRaw('bk_2', 'comp_b', '2026-05-12', { clientName: 'Otro Complejo' }),
    ]);

    const found = await fetchBookingById('comp_a', 'bk_1', { adapter: mock.adapter });
    assert.ok(found);
    assert.equal(found.id, 'bk_1');
    assert.equal(found.clientName, 'Juan Pérez');

    const missing = await fetchBookingById('comp_a', 'bk_no_existe', { adapter: mock.adapter });
    assert.equal(missing, null);

    await assert.rejects(
      () => fetchBookingById('comp_a', 'bk_2', { adapter: mock.adapter }),
      (err: any) => err instanceof BookingQueryError && err.code === 'complex-mismatch'
    );

    await assert.rejects(
      () => fetchBookingById('comp_a', 'invalid/id', { adapter: mock.adapter }),
      (err: any) => err instanceof BookingQueryError && err.code === 'invalid-argument'
    );

    // Confirmar que únicamente ejecutó getDoc puntual y nunca getDocs/onSnapshot
    assert.equal(mock.calls.every((c) => c.kind === 'getDoc'), true);
    assert.equal(mock.calls.length, 3);
  });

  await t.test('4.1 Caché y suscripciones compartidas: reutiliza listener activo, replay inmediato y cierre al último unsub', () => {
    const mock = createMockFirestoreAdapter([
      makeBookingRaw('bk_a1', 'comp_a', '2026-05-02'),
      makeBookingRaw('bk_a2', 'comp_a', '2026-05-05'),
    ]);

    const sub1Updates: string[][] = [];
    const sub2Updates: string[][] = [];

    const unsub1 = subscribeToBookingsInDateRange(
      'comp_a',
      '2026-05-01',
      '2026-05-07',
      (bookings) => sub1Updates.push(bookings.map((b) => String(b.id))),
      { adapter: mock.adapter }
    );
    const unsub2 = subscribeToBookingsInDateRange(
      'comp_a',
      '2026-05-01',
      '2026-05-07',
      (bookings) => sub2Updates.push(bookings.map((b) => String(b.id))),
      { adapter: mock.adapter }
    );

    // Solo 1 onSnapshot en Firestore para 2 suscriptores locales
    assert.equal(mock.calls.filter((c) => c.kind === 'onSnapshot').length, 1);
    assert.equal(mock.activeListeners.size, 1);
    assert.equal(sub1Updates.length, 1);
    assert.equal(sub2Updates.length, 1);
    assert.deepEqual(sub2Updates[0].sort(), ['bk_a1', 'bk_a2']);

    let stats = getBookingsCacheStats('comp_a');
    assert.equal(stats.activeListenerCount, 1);
    assert.equal(stats.activeSubscriberCount, 2);

    // Sale el primer suscriptor: el listener de Firestore sigue activo para el segundo
    unsub1();
    assert.equal(mock.activeListeners.size, 1);
    mock.upsertDoc('bk_a3', makeBookingRaw('bk_a3', 'comp_a', '2026-05-06').data);
    assert.equal(sub1Updates.length, 1);
    assert.equal(sub2Updates.length, 2);
    assert.deepEqual(sub2Updates[1].sort(), ['bk_a1', 'bk_a2', 'bk_a3']);

    // Sale el último suscriptor: el listener de Firestore debe cerrarse inmediatamente (0 grace period)
    unsub2();
    assert.equal(mock.activeListeners.size, 0);
    stats = getBookingsCacheStats('comp_a');
    assert.equal(stats.activeListenerCount, 0);
    assert.equal(stats.activeSubscriberCount, 0);
    assert.equal(stats.retainedEntryCount, 1);

    // La caché pasiva conserva el último snapshot SIN listener activo
    const retainedLookup = getCachedBookingsCoveringRange('comp_a', '2026-05-02', '2026-05-05');
    assert.equal(retainedLookup.coverage.status, 'complete');
    assert.equal(retainedLookup.coverage.isComplete, true);
    assert.equal(retainedLookup.coverage.hasActiveListener, false);
    assert.equal(retainedLookup.coverage.source, 'retained_snapshot');
    assert.equal(retainedLookup.coverage.freshness, 'fresh');
    assert.deepEqual(retainedLookup.bookings.map((b) => String(b.id)).sort(), ['bk_a1', 'bk_a2']);
  });

  await t.test('4.2 Caché: cobertura completa vs parcial vs ausente vs stale, invalidación y aislamiento multi-complejo', () => {
    const mock = createMockFirestoreAdapter([
      makeBookingRaw('a1', 'comp_a', '2026-05-02'),
      makeBookingRaw('a2', 'comp_a', '2026-05-04'),
      makeBookingRaw('a3', 'comp_a', '2026-05-06'),
      makeBookingRaw('b1', 'comp_b', '2026-05-04'),
    ]);

    const nowBase = 1_780_000_000_000;
    const origNow = Date.now;
    Date.now = () => nowBase;

    try {
      const unsubA = subscribeToBookingsInDateRange(
        'comp_a',
        '2026-05-02',
        '2026-05-06',
        () => {},
        { adapter: mock.adapter }
      );

      // Subrango contenido completamente -> complete + live
      const coveredSub = getCachedBookingsCoveringRange('comp_a', '2026-05-03', '2026-05-05');
      assert.equal(coveredSub.coverage.status, 'complete');
      assert.equal(coveredSub.coverage.isComplete, true);
      assert.equal(coveredSub.coverage.freshness, 'live');
      assert.equal(coveredSub.coverage.excludesLegacyWithoutDate, true);
      assert.deepEqual(coveredSub.bookings.map((b) => String(b.id)), ['a2']);

      // Rango que excede al rango cacheado -> partial (nunca completo!)
      const partial = getCachedBookingsCoveringRange('comp_a', '2026-05-01', '2026-05-10');
      assert.equal(partial.coverage.status, 'partial');
      assert.equal(partial.coverage.isComplete, false);
      assert.deepEqual(partial.coverage.coveredRanges, [{ startDate: '2026-05-02', endDate: '2026-05-06' }]);
      assert.deepEqual(partial.coverage.missingRanges, [
        { startDate: '2026-05-01', endDate: '2026-05-01' },
        { startDate: '2026-05-07', endDate: '2026-05-10' },
      ]);

      // Aislamiento entre complejos: comp_b no ve nada del cache de comp_a
      const missingOtherComplex = getCachedBookingsCoveringRange('comp_b', '2026-05-02', '2026-05-06');
      assert.equal(missingOtherComplex.coverage.status, 'missing');
      assert.equal(missingOtherComplex.coverage.isComplete, false);
      assert.deepEqual(missingOtherComplex.bookings, []);

      // Desuscribir comp_a -> queda pasivo; vencer TTL -> stale
      unsubA();
      const staleByTtl = getCachedBookingsCoveringRange('comp_a', '2026-05-02', '2026-05-06', {
        nowMs: nowBase + 10 * 60 * 1000,
        freshnessTtlMs: 5 * 60 * 1000,
      });
      assert.equal(staleByTtl.coverage.status, 'stale');
      assert.equal(staleByTtl.coverage.isComplete, false);
      assert.equal(staleByTtl.coverage.freshness, 'stale');
      assert.deepEqual(staleByTtl.bookings, []);

      // markBookingsCacheStale también marca explícitamente como stale sin esperar TTL
      markBookingsCacheStale('comp_a');
      const staleForced = getCachedBookingsCoveringRange('comp_a', '2026-05-02', '2026-05-06', {
        nowMs: nowBase + 1000,
      });
      assert.equal(staleForced.coverage.status, 'stale');
      assert.equal(staleForced.coverage.isComplete, false);

      // Invalidación total del complejo -> missing
      invalidateBookingsCache('comp_a');
      const afterInvalidation = getCachedBookingsCoveringRange('comp_a', '2026-05-02', '2026-05-06', {
        nowMs: nowBase + 1000,
      });
      assert.equal(afterInvalidation.coverage.status, 'missing');
      assert.equal(afterInvalidation.coverage.isComplete, false);
    } finally {
      Date.now = origNow;
    }
  });

  await t.test('4.3 Caché: superposición de listener activo más reciente no resucita reserva borrada en snapshot pasivo viejo', () => {
    const mock = createMockFirestoreAdapter([
      makeBookingRaw('bk_keep', 'comp_a', '2026-05-02'),
      makeBookingRaw('bk_del', 'comp_a', '2026-05-04'),
    ]);

    const unsubOld = subscribeToBookingsInDateRange(
      'comp_a',
      '2026-05-01',
      '2026-05-05',
      () => {},
      { adapter: mock.adapter }
    );
    unsubOld(); // Queda en caché pasiva con bk_keep y bk_del

    const unsubLive = subscribeToBookingsInDateRange(
      'comp_a',
      '2026-05-03',
      '2026-05-06',
      () => {},
      { adapter: mock.adapter }
    );
    // Se elimina bk_del en Firestore mientras unsubLive está activo sobre 03..06
    mock.deleteDoc('bk_del');

    const lookup = getCachedBookingsCoveringRange('comp_a', '2026-05-01', '2026-05-06');
    assert.equal(lookup.coverage.status, 'complete');
    assert.deepEqual(
      lookup.bookings.map((b) => String(b.id)),
      ['bk_keep']
    );

    unsubLive();
  });

  await t.test('5. Errores reales sin fallback silencioso: failed-precondition, missing-index, permission-denied y unavailable', async () => {
    // 5a. subscribeToBookingsInDateRange con missing-index / failed-precondition
    const indexMock = createMockFirestoreAdapter([]);
    indexMock.setOnSnapshotError({
      code: 'failed-precondition',
      message: 'The query requires an index. You can create it here: https://console.firebase.google.com/v1/r/project/crm-jogo-76af9/indexes?create_composite=abc',
    });

    const listenerErrors: BookingQueryError[] = [];
    const listenerDataCalls: number[] = [];
    const unsub = subscribeToBookingsInDateRange(
      'comp_a',
      '2026-05-01',
      '2026-05-07',
      () => listenerDataCalls.push(1),
      {
        adapter: indexMock.adapter,
        onError: (err) => listenerErrors.push(err),
      }
    );

    assert.equal(listenerDataCalls.length, 0);
    assert.equal(listenerErrors.length, 1);
    assert.equal(listenerErrors[0] instanceof BookingQueryError, true);
    assert.equal(listenerErrors[0].code, 'failed-precondition');
    assert.equal(listenerErrors[0].isMissingIndex, true);
    assert.ok(listenerErrors[0].indexUrl?.includes('console.firebase.google.com'));
    // Nunca ejecuta ningún getDocs de fallback sin rango
    assert.equal(indexMock.calls.filter((c) => c.kind === 'getDocs').length, 0);
    assert.equal(getBookingsCacheStats('comp_a').activeListenerCount, 0);
    unsub();

    // 5b. fetchBookingsPage propaga permission-denied y unavailable sin fallback
    const pageMock = createMockFirestoreAdapter([]);
    pageMock.setGetDocsError({ code: 'permission-denied', message: 'Missing or insufficient permissions.' });
    await assert.rejects(
      () => fetchBookingsPage({ complexId: 'comp_a', adapter: pageMock.adapter }),
      (err: any) => err instanceof BookingQueryError && err.code === 'permission-denied'
    );
    assert.equal(pageMock.calls.filter((c) => c.kind === 'getDocs').length, 1);

    pageMock.setGetDocsError({ code: 'unavailable', message: 'Failed to get document because the client is offline.' });
    await assert.rejects(
      () => fetchBookingsPage({ complexId: 'comp_a', adapter: pageMock.adapter }),
      (err: any) => err instanceof BookingQueryError && err.code === 'unavailable'
    );

    // 5c. fetchBookingById propaga permission-denied y unavailable sin fingir null
    const pointMock = createMockFirestoreAdapter([]);
    pointMock.setGetDocError({ code: 'permission-denied', message: 'Permission denied on bookings/b1' });
    await assert.rejects(
      () => fetchBookingById('comp_a', 'b1', { adapter: pointMock.adapter }),
      (err: any) => err instanceof BookingQueryError && err.code === 'permission-denied'
    );
    assert.equal(pointMock.calls.filter((c) => c.kind === 'getDocs').length, 0);
  });

  await t.test('6. Compatibilidad: exports vigentes en firestoreSync.ts, retiro global Etapa 8, createSharedSubscription y firestore.indexes.json', () => {
    assert.equal((firestoreSyncModule as any).subscribeToBookings, undefined);
    assert.equal((firestoreSyncModule as any).getCachedBookingsForComplex, undefined);
    assert.equal(typeof formatBookingToMatch, 'function');
    assert.equal(typeof resolveClientName, 'function');
    assert.equal(typeof resolveClientPhone, 'function');
    assert.equal(typeof isGenericClientPlaceholder, 'function');

    // createSharedSubscription mantiene su semántica intacta
    let upstreamCount = 0;
    let unsubCount = 0;
    const shared = createSharedSubscription<string>((key, emit) => {
      upstreamCount += 1;
      emit(`val:${key}`);
      return () => {
        unsubCount += 1;
      };
    });
    const out1: string[] = [];
    const out2: string[] = [];
    const u1 = shared('k1', (v) => out1.push(v));
    const u2 = shared('k1', (v) => out2.push(v));
    assert.equal(upstreamCount, 1);
    assert.deepEqual(out1, ['val:k1']);
    assert.deepEqual(out2, ['val:k1']);
    assert.equal(shared.getCached('k1'), 'val:k1');
    u1();
    assert.equal(unsubCount, 0);
    u2();
    assert.equal(unsubCount, 1);
    assert.equal(shared.getCached('k1'), undefined);

    // Verificar que firestore.indexes.json existe en la raíz y conserva los 3 índices compuestos para bookings
    const indexesPath = path.resolve(process.cwd(), 'firestore.indexes.json');
    assert.equal(fs.existsSync(indexesPath), true);
    const parsedIndexes = JSON.parse(fs.readFileSync(indexesPath, 'utf8'));
    assert.equal(Array.isArray(parsedIndexes.indexes), true);
    const bookingIndexes = parsedIndexes.indexes.filter((idx: any) => idx.collectionGroup === 'bookings');
    assert.equal(bookingIndexes.length, 3);
    assert.deepEqual(bookingIndexes[0], {
      collectionGroup: 'bookings',
      queryScope: 'COLLECTION',
      fields: [
        { fieldPath: 'complexId', order: 'ASCENDING' },
        { fieldPath: 'date', order: 'ASCENDING' },
      ],
    });
    assert.deepEqual(bookingIndexes[1], {
      collectionGroup: 'bookings',
      queryScope: 'COLLECTION',
      fields: [
        { fieldPath: 'complexId', order: 'ASCENDING' },
        { fieldPath: 'date', order: 'DESCENDING' },
      ],
    });
    assert.deepEqual(bookingIndexes[2], {
      collectionGroup: 'bookings',
      queryScope: 'COLLECTION',
      fields: [
        { fieldPath: 'complexId', order: 'ASCENDING' },
        { fieldPath: 'status', order: 'ASCENDING' },
        { fieldPath: 'date', order: 'DESCENDING' },
      ],
    });

    // Verificar que permanentlyDeleteBookingInFirestore ya no hace fallback getDocs sin límite a bookings
    const fsSyncContent = fs.readFileSync(path.resolve(process.cwd(), 'src/lib/firestoreSync.ts'), 'utf8');
    const delFnStart = fsSyncContent.indexOf('export async function permanentlyDeleteBookingInFirestore');
    const delFnEnd = fsSyncContent.indexOf('export async function deleteBookingInFirestore');
    assert.ok(delFnStart >= 0 && delFnEnd > delFnStart);
    const delFnSlice = fsSyncContent.slice(delFnStart, delFnEnd);
    assert.equal(
      delFnSlice.includes("query(collection(db, BOOKINGS_COLLECTION), where('complexId', '==', cid))"),
      false,
      'permanentlyDeleteBookingInFirestore no debe tener fallback de escaneo completo a bookings'
    );
  });
});
