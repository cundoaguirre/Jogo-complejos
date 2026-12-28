import { beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  clearSessionNavigationState,
  getSessionGeneration,
  getUsersNavState,
  resetClientSessionState,
  resetSharedDataStoresForTests,
  setUsersNavState,
} from '../src/shared/data';
import { buildCrmActivityIndex } from '../src/lib/crmActivityIndex';
import {
  fetchFullComplexClients,
  resetClientsQueryStateForTests,
  type ClientQueryAdapter,
} from '../src/lib/clients';
import {
  backfillComplexUsersDirectoryAndAggregates,
  buildBackfillMarkerDocId,
  buildBookingSummaryEntry,
  buildDirectoryDocId,
  buildFilterBuckets,
  buildSearchTermsForDirectory,
  buildStatsBucketDocId,
  buildStatsMemberDocId,
  buildUsersKpiSnapshot,
  createStatsReadAdapterFromQueryAdapter,
  DEFAULT_USERS_PAGE_SIZE,
  ensureComplexUsersProjectionReady,
  extractResolvedBookingParticipantIdentities,
  fetchUsersDirectoryPage,
  fetchUsersPeriodKpis,
  findDirectoryUserByPhone,
  getStatsGrainKeysForYmd,
  getUsersCacheEpoch,
  hydrateDirectoryDocDynamicFields,
  invalidateUsersModuleCache,
  isClientSoftHiddenInComplex,
  markComplexUsersNeedsReconcile,
  matchesDirectoryItemFilters,
  recomputeDirectoryMetricsFromSummaries,
  resetUsersModuleStateForTests,
  resolveDaysInactiveLastPlayedRange,
  resolveRegisteredClientIdentity,
  resolveRegistrationYmd,
  resolveSearchQueryToken,
  resolveUsersPeriodToBuckets,
  syncBookingProjectionAndStats,
  syncClientProjectionAndStats,
  syncPlayedBookingsProjectionBatch,
  USERS_DIRECTORY_COLLECTION,
  USERS_STATS_BUCKETS_COLLECTION,
  USERS_STATS_MEMBERS_COLLECTION,
  USERS_TOTAL_PERIOD_KEY,
  type BackfillComplexUsersSourceAdapter,
  type UsersBootstrapAdapter,
  type UsersDirectoryQueryAdapter,
  type UsersProjectionWriteAdapter,
  type UsersStatsReadAdapter,
} from '../src/modules/users';

const ROOT_DIR = path.resolve(import.meta.dirname, '..');

function createInMemoryUsersHarness(complexConfigs: Record<string, { timeZone?: string }> = {}) {
  const store = new Map<string, Map<string, Record<string, any>>>();
  const counters = {
    getDocCalls: 0,
    getDocsCalls: 0,
    docsReturned: 0,
    writesCount: 0,
  };

  const getCol = (colName: string) => {
    let col = store.get(colName);
    if (!col) {
      col = new Map<string, Record<string, any>>();
      store.set(colName, col);
    }
    return col;
  };

  const resetCounters = () => {
    counters.getDocCalls = 0;
    counters.getDocsCalls = 0;
    counters.docsReturned = 0;
    counters.writesCount = 0;
  };

  const seed = (colName: string, docId: string, data: Record<string, any>) => {
    getCol(colName).set(docId, structuredClone({ id: docId, ...data }));
  };

  const readDoc = (colName: string, docId: string) => {
    const val = getCol(colName).get(docId);
    return val ? structuredClone(val) : null;
  };

  const writeAdapter: UsersProjectionWriteAdapter = {
    async getDoc(colName, docId) {
      counters.getDocCalls += 1;
      const found = getCol(colName).get(docId);
      if (found) counters.docsReturned += 1;
      return {
        exists: Boolean(found),
        id: docId,
        data: found ? structuredClone(found) : null,
      };
    },
    async setDoc(colName, docId, data, options) {
      counters.writesCount += 1;
      const col = getCol(colName);
      if (options?.merge) {
        const prev = col.get(docId) || {};
        col.set(docId, structuredClone({ ...prev, ...data, id: docId }));
      } else {
        col.set(docId, structuredClone({ ...data, id: docId }));
      }
    },
    async deleteDoc(colName, docId) {
      counters.writesCount += 1;
      getCol(colName).delete(docId);
    },
    async queryByLookupKeys(colName, complexId, lookupKeys, limitCount = 10) {
      counters.getDocsCalls += 1;
      const wanted = new Set(lookupKeys);
      const out: Array<{ id: string; data: Record<string, any> }> = [];
      for (const [id, data] of getCol(colName).entries()) {
        if (String(data.complexId || '').trim() !== complexId) continue;
        const keys: string[] = Array.isArray(data.lookupKeys) ? data.lookupKeys : [];
        if (keys.some((k) => wanted.has(k))) {
          out.push({ id, data: structuredClone(data) });
          if (out.length >= limitCount) break;
        }
      }
      counters.docsReturned += out.length;
      return out;
    },
    async queryAllInComplex(colName, complexId) {
      const out: Array<{ id: string; data: Record<string, any> }> = [];
      for (const [id, data] of getCol(colName).entries()) {
        if (String(data.complexId || '').trim() === complexId) {
          out.push({ id, data: structuredClone(data) });
        }
      }
      return out;
    },
    async commitBatchWrites(writes) {
      for (const w of writes) {
        if (w.kind === 'delete') {
          await writeAdapter.deleteDoc!(w.collectionName, w.docId);
        } else {
          await writeAdapter.setDoc(w.collectionName, w.docId, w.data || {}, { merge: w.merge });
        }
      }
    },
    async getComplexData(complexId) {
      return complexConfigs[complexId] || { timeZone: 'America/Argentina/Buenos_Aires' };
    },
    async findRegisteredClient({ complexId, clientId, normalizedPhone, email }) {
      const usersCol = getCol('users');
      const matchesComplex = (d: Record<string, any>) => String(d.complexId || '').trim() === complexId;
      if (clientId) {
        const direct = usersCol.get(clientId);
        if (direct && matchesComplex(direct)) {
          return { id: clientId, data: structuredClone(direct) };
        }
        for (const [id, d] of usersCol.entries()) {
          if (!matchesComplex(d)) continue;
          if (
            String(d.canonicalId || '').trim() === clientId ||
            String(d.canonicalUserId || '').trim() === clientId
          ) {
            return { id, data: structuredClone(d) };
          }
        }
      }
      if (normalizedPhone) {
        const wantedDigits = String(normalizedPhone).replace(/\D/g, '');
        for (const [id, d] of usersCol.entries()) {
          if (!matchesComplex(d)) continue;
          const docDigits = String(d.phone || '').replace(/\D/g, '');
          if (!docDigits || !wantedDigits) continue;
          if (
            docDigits === wantedDigits ||
            (docDigits.length >= 10 && wantedDigits.length >= 10 && docDigits.slice(-10) === wantedDigits.slice(-10))
          ) {
            return { id, data: structuredClone(d) };
          }
        }
      }
      const cleanEmail = String(email || '').trim().toLowerCase();
      if (cleanEmail && cleanEmail.includes('@') && !cleanEmail.includes('@sin-correo.com')) {
        const emailHits: Array<{ id: string; data: Record<string, any> }> = [];
        for (const [id, d] of usersCol.entries()) {
          if (!matchesComplex(d)) continue;
          if (String(d.email || '').trim().toLowerCase() === cleanEmail) {
            emailHits.push({ id, data: structuredClone(d) });
          }
        }
        if (emailHits.length === 1) {
          return emailHits[0];
        }
      }
      return null;
    },
    async runTransaction(fn) {
      const staged: Array<
        | { op: 'set'; col: string; id: string; data: Record<string, any>; merge?: boolean }
        | { op: 'delete'; col: string; id: string }
      > = [];
      let wroteAny = false;
      const result = await fn({
        async getDoc(colName, docId) {
          if (wroteAny) {
            throw new Error('Firestore transactions require all reads to be executed before all writes.');
          }
          return writeAdapter.getDoc(colName, docId);
        },
        setDoc(colName, docId, data, options) {
          wroteAny = true;
          staged.push({ op: 'set', col: colName, id: docId, data: structuredClone(data), merge: options?.merge });
        },
        deleteDoc(colName, docId) {
          wroteAny = true;
          staged.push({ op: 'delete', col: colName, id: docId });
        },
      });
      for (const s of staged) {
        if (s.op === 'delete') {
          await writeAdapter.deleteDoc!(s.col, s.id);
        } else {
          await writeAdapter.setDoc(s.col, s.id, s.data, { merge: s.merge });
        }
      }
      return result;
    },
  };

  type Constraint =
    | { kind: 'where'; field: string; op: string; value: any }
    | { kind: 'orderBy'; field: string; direction: 'asc' | 'desc' }
    | { kind: 'limit'; value: number }
    | { kind: 'startAfter'; cursor: any };

  const queryAdapter: UsersDirectoryQueryAdapter = {
    db: { kind: 'memory' },
    collection: (_db, colName: string) => ({ colName }),
    doc: (_db, colName: string, docId: string) => ({ colName, docId }),
    query: (colRef: { colName: string }, ...constraints: Constraint[]) => ({
      colName: colRef.colName,
      constraints,
    }),
    where: (field: string, op: string, value: any): Constraint => ({ kind: 'where', field, op, value }),
    orderBy: (field: any, direction: 'asc' | 'desc' = 'asc'): Constraint => ({
      kind: 'orderBy',
      field: String(field),
      direction,
    }),
    limit: (value: number): Constraint => ({ kind: 'limit', value }),
    startAfter: (cursor: any): Constraint => ({ kind: 'startAfter', cursor }),
    documentId: () => '__name__',
    async getDoc(docRef: { colName: string; docId: string }) {
      counters.getDocCalls += 1;
      const found = getCol(docRef.colName).get(docRef.docId);
      if (found) counters.docsReturned += 1;
      return {
        id: docRef.docId,
        exists: () => Boolean(found),
        data: () => (found ? structuredClone(found) : undefined),
      };
    },
    async getDocs(q: { colName: string; constraints: Constraint[] }) {
      counters.getDocsCalls += 1;
      const wheres = q.constraints.filter((c): c is Extract<Constraint, { kind: 'where' }> => c.kind === 'where');
      const orders = q.constraints.filter((c): c is Extract<Constraint, { kind: 'orderBy' }> => c.kind === 'orderBy');
      const startAfterC = q.constraints.find((c): c is Extract<Constraint, { kind: 'startAfter' }> => c.kind === 'startAfter');
      const limitC = q.constraints.find((c): c is Extract<Constraint, { kind: 'limit' }> => c.kind === 'limit');

      let rows = Array.from(getCol(q.colName).entries()).map(([id, data]) => ({ id, data }));

      rows = rows.filter(({ id, data }) => {
        for (const w of wheres) {
          const val = w.field === '__name__' ? id : data[w.field];
          if (w.op === '==') {
            if (val !== w.value) return false;
          } else if (w.op === '>=') {
            if (val == null || String(val) < String(w.value)) return false;
          } else if (w.op === '<=') {
            if (val == null || String(val) > String(w.value)) return false;
          } else if (w.op === 'array-contains') {
            if (!Array.isArray(val) || !val.includes(w.value)) return false;
          } else if (w.op === 'array-contains-any') {
            if (!Array.isArray(val) || !Array.isArray(w.value)) return false;
            if (!w.value.some((target: any) => val.includes(target))) return false;
          }
        }
        return true;
      });

      const compareValues = (aVal: any, bVal: any, dir: 'asc' | 'desc') => {
        const sign = dir === 'desc' ? -1 : 1;
        if (aVal === bVal) return 0;
        if (aVal == null) return -1 * sign;
        if (bVal == null) return 1 * sign;
        if (typeof aVal === 'number' && typeof bVal === 'number') {
          return (aVal - bVal) * sign;
        }
        return String(aVal).localeCompare(String(bVal)) * sign;
      };

      if (orders.length > 0) {
        rows.sort((a, b) => {
          for (const o of orders) {
            const av = o.field === '__name__' ? a.id : a.data[o.field];
            const bv = o.field === '__name__' ? b.id : b.data[o.field];
            const cmp = compareValues(av, bv, o.direction);
            if (cmp !== 0) return cmp;
          }
          return 0;
        });
      }

      if (startAfterC?.cursor) {
        const curId = String(startAfterC.cursor.id);
        const idx = rows.findIndex((r) => r.id === curId);
        if (idx >= 0) {
          rows = rows.slice(idx + 1);
        }
      }

      if (limitC) {
        rows = rows.slice(0, limitC.value);
      }

      counters.docsReturned += rows.length;
      return {
        docs: rows.map((r) => ({
          id: r.id,
          data: () => structuredClone(r.data),
        })),
      };
    },
  };

  const statsAdapter: UsersStatsReadAdapter = createStatsReadAdapterFromQueryAdapter(queryAdapter);

  return {
    store,
    counters,
    resetCounters,
    seed,
    readDoc,
    getCol,
    writeAdapter,
    queryAdapter,
    statsAdapter,
  };
}

beforeEach(() => {
  resetSharedDataStoresForTests();
  resetUsersModuleStateForTests();
  resetClientsQueryStateForTests();
});

test('1. Guardas arquitectónicos y límites: cero imports Firebase en UI, App desacoplado, reglas e índices exactos y navState por complejo', () => {
  const componentsDir = path.join(ROOT_DIR, 'src/modules/users/components');
  const componentFiles = fs.readdirSync(componentsDir).filter((f) => f.endsWith('.tsx'));
  assert.ok(componentFiles.length >= 7);

  for (const file of componentFiles) {
    const src = fs.readFileSync(path.join(componentsDir, file), 'utf8');
    assert.doesNotMatch(src, /from\s+['"]firebase\//, `${file} no debe importar SDK de Firebase`);
    assert.doesNotMatch(src, /\b(getDocs|onSnapshot|collection|query)\s*\(/, `${file} no debe ejecutar queries Firebase`);
  }

  const kpiCardsSrc = fs.readFileSync(path.join(componentsDir, 'UsersKpiCards.tsx'), 'utf8');
  assert.doesNotMatch(kpiCardsSrc, /\(Por periodo\)/i);

  const appSrc = fs.readFileSync(path.join(ROOT_DIR, 'src/App.tsx'), 'utf8');
  assert.match(appSrc, /<UsersModuleView\b/);
  assert.doesNotMatch(appSrc, /shouldLoadFullClientsInApp\s*=[^;]*activeTab\s*===\s*'users'/);
  assert.match(appSrc, /useCrmBookings\s*\([^)]*enabled:\s*false/);
  assert.match(appSrc, /export const ClientsView = UsersView;/);

  const rulesSrc = fs.readFileSync(path.join(ROOT_DIR, 'firestore.rules'), 'utf8');
  assert.match(rulesSrc, /match \/complex_user_directory\/\{docId\}/);
  assert.match(rulesSrc, /match \/complex_user_stats_buckets\/\{docId\}/);
  assert.match(rulesSrc, /match \/complex_user_stats_members\/\{docId\}/);

  const indexesJson = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, 'firestore.indexes.json'), 'utf8'));
  const dirIndexes = (indexesJson.indexes || []).filter((i: any) => i.collectionGroup === 'complex_user_directory');
  const bookingIndexes = (indexesJson.indexes || []).filter((i: any) => i.collectionGroup === 'bookings');
  assert.ok(dirIndexes.length >= 7);
  assert.ok(bookingIndexes.length >= 3);

  // Persistencia de estado de navegación de Usuarios aislada por complejo y limpia al cambiar sesión
  setUsersNavState('comp_a', {
    period: 'this_week',
    search: 'lucia',
    reservasFilter: '6-10',
    juegosFilter: '0-5',
    diasFilter: '0-15',
  });
  setUsersNavState('comp_b', {
    period: 'last_month',
    search: '',
    reservasFilter: 'total',
    juegosFilter: 'total',
    diasFilter: 'total',
  });
  assert.equal(getUsersNavState('comp_a').period, 'this_week');
  assert.equal(getUsersNavState('comp_a').search, 'lucia');
  assert.equal(getUsersNavState('comp_b').period, 'last_month');

  clearSessionNavigationState();
  assert.equal(getUsersNavState('comp_a').period, 'today');
  assert.equal(getUsersNavState('comp_a').search, '');
});

test('2. Resolución de identidades: jerarquía fuerte, cero fusiones por nombre, promoción derivado -> registrado y ocultos sin fantasma', () => {
  // Mismo nombre "Juan Perez" pero teléfonos fuertes distintos => identidades separadas (no fusión por nombre)
  const bookingTwoJuans = {
    id: 'bk_1',
    complexId: 'comp_a',
    date: '2026-11-15',
    startTime: '20:00',
    userName: 'Juan Perez',
    userPhone: '1155001111',
    players: [
      { name: 'Juan Perez', phone: '1155002222' },
    ],
  };
  const participants = extractResolvedBookingParticipantIdentities(bookingTwoJuans);
  assert.equal(participants.length, 2);
  assert.notEqual(participants[0].identityKey, participants[1].identityKey);

  // Ficha registrada solo pertenece a su complexId canónico (no bypasseable por associatedComplexIds)
  const crossComplexClient = {
    id: 'cli_other',
    name: 'Ajeno',
    phone: '1144445555',
    complexId: 'comp_b',
    associatedComplexIds: ['comp_a'],
  };
  assert.equal(resolveRegisteredClientIdentity(crossComplexClient, 'comp_a'), null);

  // Ficha oculta (hiddenForComplexIds o status inactivo) detectada correctamente
  assert.equal(
    isClientSoftHiddenInComplex({ id: 'u1', complexId: 'comp_a', hiddenForComplexIds: ['comp_a'] }, 'comp_a'),
    true
  );
  assert.equal(
    isClientSoftHiddenInComplex({ id: 'u2', complexId: 'comp_a', status: 'inactivo' }, 'comp_a'),
    true
  );
  assert.equal(
    isClientSoftHiddenInComplex({ id: 'u3', complexId: 'comp_a', hiddenForComplexIds: ['comp_b'] }, 'comp_a'),
    false
  );

  // Tokens de búsqueda normalizan tildes y prefijos de teléfono
  const searchNameParsed = resolveSearchQueryToken('Martín');
  assert.equal(searchNameParsed.queryToken, 'martin');
  const searchPhoneParsed = resolveSearchQueryToken('+54 9 11 5500-1122');
  assert.equal(searchPhoneParsed.queryToken, '1155001122');

  const docTerms = buildSearchTermsForDirectory({
    name: 'Martín Gómez',
    phone: '+54 9 11 5500-1122',
    normalizedPhone: '1155001122',
  });
  assert.ok(docTerms.includes('martin'));
  assert.ok(docTerms.includes('gomez'));
  assert.ok(docTerms.includes('1155'));
  assert.ok(docTerms.includes('1122'));
});

test('3. Promoción derivado -> registrado y ocultamiento preserva historial sin duplicar ni crear filas fantasma', async () => {
  const h = createInMemoryUsersHarness();
  const now = new Date('2026-11-17T15:00:00Z');

  // 1) Reserva crea jugador derivado con teléfono 1138032662
  await syncBookingProjectionAndStats({
    complexId: 'comp_a',
    bookingId: 'bk_100',
    afterBooking: {
      complexId: 'comp_a',
      date: '2026-11-10',
      startTime: '19:00',
      duration: 60,
      status: 'jugado',
      userName: 'Cundoaguirre',
      userPhone: '+5491138032662',
    },
    adapter: h.writeAdapter,
    now,
  });

  const derivedDirId = buildDirectoryDocId('comp_a', 'phone:1138032662');
  const afterDerived = h.readDoc(USERS_DIRECTORY_COLLECTION, derivedDirId);
  assert.ok(afterDerived);
  assert.equal(afterDerived.kind, 'derived');
  assert.equal(afterDerived.reservasCount, 1);
  assert.equal(afterDerived.playedCount, 1);

  // 2) Se registra ficha oficial en /users con el mismo teléfono y nombre local distinto
  await syncClientProjectionAndStats({
    complexId: 'comp_a',
    client: {
      id: 'cli_cundo',
      complexId: 'comp_a',
      name: 'Facundo Aguirre',
      phone: '1138032662',
      acquisitionDate: '2026-11-17',
    },
    adapter: h.writeAdapter,
    now,
  });

  const upgraded = h.readDoc(USERS_DIRECTORY_COLLECTION, derivedDirId);
  assert.ok(upgraded);
  assert.equal(upgraded.kind, 'registered');
  assert.equal(upgraded.clientId, 'cli_cundo');
  assert.equal(upgraded.name, 'Facundo Aguirre');
  assert.equal(upgraded.reservasCount, 1);
  assert.equal(upgraded.playedCount, 1);
  assert.equal(h.getCol(USERS_DIRECTORY_COLLECTION).size, 1);

  // 3) Ocultamiento lógico mantiene hidden: true sin resucitar derivado al editar otra reserva o reabrir
  await syncClientProjectionAndStats({
    complexId: 'comp_a',
    previousClient: {
      id: 'cli_cundo',
      complexId: 'comp_a',
      name: 'Facundo Aguirre',
      phone: '1138032662',
      acquisitionDate: '2026-11-17',
    },
    client: {
      id: 'cli_cundo',
      complexId: 'comp_a',
      name: 'Facundo Aguirre',
      phone: '1138032662',
      acquisitionDate: '2026-11-17',
      hiddenForComplexIds: ['comp_a'],
    },
    adapter: h.writeAdapter,
    now,
  });

  const hiddenDoc = h.readDoc(USERS_DIRECTORY_COLLECTION, derivedDirId);
  assert.ok(hiddenDoc);
  assert.equal(hiddenDoc.hidden, true);
  assert.equal(h.getCol(USERS_DIRECTORY_COLLECTION).size, 1);

  const page = await fetchUsersDirectoryPage({
    complexId: 'comp_a',
    adapter: h.queryAdapter,
    now,
  });
  assert.equal(page.items.length, 0);
});

test('4. KPIs por período: 5 períodos, <= 2 lecturas getDoc, deduplicación Activos/Organizadores, exclusión canceladas, límites TZ y caché tibio', async () => {
  const h = createInMemoryUsersHarness();
  const tz = { timeZone: 'America/Argentina/Buenos_Aires' };
  // 2026-11-17 15:00 ART (18:00Z) - Martes
  const now = new Date('2026-11-17T18:00:00Z');

  // Validar resolución de los 5 períodos
  assert.equal(resolveUsersPeriodToBuckets('today', now, tz).currentPeriodKey, '2026-11-17');
  assert.equal(resolveUsersPeriodToBuckets('today', now, tz).previousPeriodKey, '2026-11-16');
  assert.equal(resolveUsersPeriodToBuckets('this_week', now, tz).currentPeriodKey, '2026-11-16');
  assert.equal(resolveUsersPeriodToBuckets('last_week', now, tz).currentPeriodKey, '2026-11-09');
  assert.equal(resolveUsersPeriodToBuckets('this_month', now, tz).currentPeriodKey, '2026-11');
  assert.equal(resolveUsersPeriodToBuckets('last_month', now, tz).currentPeriodKey, '2026-10');

  // Límite de fin de mes AR: 2026-12-01T02:00:00Z es 2026-11-30 23:00 en ART -> pertenece a noviembre 2026
  await syncClientProjectionAndStats({
    complexId: 'comp_kpi',
    client: {
      id: 'cli_border',
      complexId: 'comp_kpi',
      name: 'Borde Mes',
      phone: '1155110001',
      created_at: '2026-12-01T02:00:00Z',
    },
    adapter: h.writeAdapter,
    temporalContext: tz,
    now,
  });

  // Un mismo jugador juega 2 partidos en noviembre y organiza ambos -> Activos = 1, Organizadores = 1
  await syncBookingProjectionAndStats({
    complexId: 'comp_kpi',
    bookingId: 'bk_m1',
    afterBooking: {
      complexId: 'comp_kpi',
      date: '2026-11-05',
      startTime: '18:00',
      duration: 60,
      status: 'jugado',
      userId: 'cli_border',
      userName: 'Borde Mes',
      userPhone: '1155110001',
      players: [{ name: 'Invitado Activo', phone: '1155110002' }],
    },
    adapter: h.writeAdapter,
    temporalContext: tz,
    now,
  });

  await syncBookingProjectionAndStats({
    complexId: 'comp_kpi',
    bookingId: 'bk_m2',
    afterBooking: {
      complexId: 'comp_kpi',
      date: '2026-11-12',
      startTime: '20:00',
      duration: 60,
      status: 'jugado',
      userId: 'cli_border',
      userName: 'Borde Mes',
      userPhone: '1155110001',
    },
    adapter: h.writeAdapter,
    temporalContext: tz,
    now,
  });

  // Reserva cancelada NO cuenta como activo ni organizador
  await syncBookingProjectionAndStats({
    complexId: 'comp_kpi',
    bookingId: 'bk_cancelled',
    afterBooking: {
      complexId: 'comp_kpi',
      date: '2026-11-15',
      startTime: '21:00',
      duration: 60,
      status: 'cancelado',
      userName: 'Solo Cancelado',
      userPhone: '1155110099',
    },
    adapter: h.writeAdapter,
    temporalContext: tz,
    now,
  });

  // Oct bucket anterior para comparar tendencias
  const octBucketId = buildStatsBucketDocId('comp_kpi', 'month', '2026-10');
  h.seed(USERS_STATS_BUCKETS_COLLECTION, octBucketId, {
    complexId: 'comp_kpi',
    grain: 'month',
    periodKey: '2026-10',
    newUsersCount: 1,
    activePlayersCount: 1,
    organizersCount: 2,
    updatedAtMs: now.getTime(),
  });

  h.resetCounters();
  const res1 = await fetchUsersPeriodKpis({
    complexId: 'comp_kpi',
    period: 'this_month',
    now,
    temporalContext: tz,
    adapter: h.statsAdapter,
  });

  assert.equal(res1.fromCache, false);
  assert.equal(res1.docsRead, 3); // cur(month) + prev(month) + total__all
  assert.equal(h.counters.getDocCalls, 3);
  assert.equal(h.counters.getDocsCalls, 0);

  const uCard = res1.snapshot.cards.find((c) => c.key === 'usuarios')!;
  const aCard = res1.snapshot.cards.find((c) => c.key === 'activos')!;
  const oCard = res1.snapshot.cards.find((c) => c.key === 'organizadores')!;

  assert.equal(uCard.label, 'Usuarios');
  assert.equal(aCard.label, 'Activos');
  assert.equal(oCard.label, 'Organizadores');
  // V5: cli_border (registered) + Invitado Activo (derived c/tel) + Solo Cancelado (derived c/tel en padrón) => 3
  assert.equal(uCard.value, 3);
  assert.equal(uCard.periodAdditions, 3); // Incorporados en noviembre (límite TZ AR)
  assert.equal(uCard.periodAdditionsLabel, 'incorporados este mes');
  assert.equal(uCard.badge, null);
  assert.equal(aCard.value, 2); // cli_border + Invitado Activo
  assert.equal(oCard.value, 1); // cli_border único organizador
  assert.equal(oCard.badge?.isFavorable, false); // bajó de 2 a 1

  // Hit tibio en memoria = 0 lecturas Firestore
  h.resetCounters();
  const resWarm = await fetchUsersPeriodKpis({
    complexId: 'comp_kpi',
    period: 'this_month',
    now,
    temporalContext: tz,
    adapter: h.statsAdapter,
  });
  assert.equal(resWarm.fromCache, true);
  assert.equal(resWarm.docsRead, 0);
  assert.equal(h.counters.getDocCalls, 0);

  // Cambiar a 'today' reutiliza total__all cacheado -> solo 2 lecturas (hoy + ayer)
  h.resetCounters();
  const resToday = await fetchUsersPeriodKpis({
    complexId: 'comp_kpi',
    period: 'today',
    now,
    temporalContext: tz,
    adapter: h.statsAdapter,
  });
  assert.equal(resToday.docsRead, 2);
  assert.equal(h.counters.getDocCalls, 2);
  const uToday = resToday.snapshot.cards.find((c) => c.key === 'usuarios')!;
  assert.equal(uToday.value, 3);
  assert.equal(uToday.periodAdditions, 0);
  assert.equal(uToday.periodAdditionsLabel, 'incorporados hoy');
});

test('5. Ciclo reactivo e idempotencia: editar fecha/jugadores, cancelar, eliminar y rollback exacto de lastPlayedYmd', async () => {
  const h = createInMemoryUsersHarness();
  const now = new Date('2026-11-20T15:00:00Z');

  const bookingNov10 = {
    complexId: 'comp_sync',
    date: '2026-11-10',
    startTime: '19:00',
    duration: 60,
    status: 'jugado',
    userId: 'u_main',
    userName: 'Lucas',
    userPhone: '1155331100',
  };
  const bookingNov18 = {
    complexId: 'comp_sync',
    date: '2026-11-18',
    startTime: '20:00',
    duration: 60,
    status: 'confirmado',
    userId: 'u_main',
    userName: 'Lucas',
    userPhone: '1155331100',
  };

  await syncBookingProjectionAndStats({
    complexId: 'comp_sync',
    bookingId: 'bk_a',
    afterBooking: bookingNov10,
    adapter: h.writeAdapter,
    now,
  });

  // Ejecutar la misma sincronización dos veces (idempotencia)
  await syncBookingProjectionAndStats({
    complexId: 'comp_sync',
    bookingId: 'bk_a',
    beforeBooking: bookingNov10,
    afterBooking: bookingNov10,
    adapter: h.writeAdapter,
    now,
  });

  // Lote automático confirmado -> jugado
  await syncPlayedBookingsProjectionBatch({
    complexId: 'comp_sync',
    bookings: [{ id: 'bk_b', beforeBooking: bookingNov18, afterBooking: bookingNov18 }],
    adapter: h.writeAdapter,
    now,
  });

  const dirId = buildDirectoryDocId('comp_sync', 'phone:1155331100');
  let doc = h.readDoc(USERS_DIRECTORY_COLLECTION, dirId)!;
  assert.equal(doc.reservasCount, 2);
  assert.equal(doc.playedCount, 2);
  assert.equal(doc.lastPlayedYmd, '2026-11-18');
  assert.equal(doc.firstPlayedYmd, '2026-11-10');

  // Reprograma bk_b de 2026-11-18 a 2026-11-25 (todavía futuro vs now=20)
  const bookingNov25 = { ...bookingNov18, date: '2026-11-25', status: 'confirmado' };
  await syncBookingProjectionAndStats({
    complexId: 'comp_sync',
    bookingId: 'bk_b',
    beforeBooking: { ...bookingNov18, status: 'jugado' },
    afterBooking: bookingNov25,
    adapter: h.writeAdapter,
    now,
  });

  // Bucket del 2026-11-18 debe volver a 0 activos/organizadores
  const nov18Bucket = h.readDoc(USERS_STATS_BUCKETS_COLLECTION, buildStatsBucketDocId('comp_sync', 'day', '2026-11-18'));
  assert.equal(nov18Bucket?.activePlayersCount, 0);
  assert.equal(nov18Bucket?.organizersCount, 0);

  // Al cancelar bk_b, lastPlayedYmd hace rollback exacto a 2026-11-10
  await syncBookingProjectionAndStats({
    complexId: 'comp_sync',
    bookingId: 'bk_b',
    beforeBooking: bookingNov25,
    afterBooking: { ...bookingNov25, status: 'cancelado' },
    adapter: h.writeAdapter,
    now,
  });

  doc = h.readDoc(USERS_DIRECTORY_COLLECTION, dirId)!;
  assert.equal(doc.playedCount, 1);
  assert.equal(doc.lastPlayedYmd, '2026-11-10');

  const item = hydrateDirectoryDocDynamicFields(doc as any, now, 'America/Argentina/Buenos_Aires');
  assert.equal(item.sinJugarDays, 10);
  assert.equal(item.actividadFormatted, '10d');

  // Si un jugador solo derivado queda sin reservas (ej. se elimina su única reserva), su doc se borra limpiamente
  await syncBookingProjectionAndStats({
    complexId: 'comp_sync',
    bookingId: 'bk_only_guest',
    afterBooking: {
      complexId: 'comp_sync',
      date: '2026-11-19',
      startTime: '18:00',
      duration: 60,
      status: 'jugado',
      userName: 'Temporal',
      userPhone: '1199990000',
    },
    adapter: h.writeAdapter,
    now,
  });
  const guestDocId = buildDirectoryDocId('comp_sync', 'phone:1199990000');
  assert.ok(h.readDoc(USERS_DIRECTORY_COLLECTION, guestDocId));

  await syncBookingProjectionAndStats({
    complexId: 'comp_sync',
    bookingId: 'bk_only_guest',
    beforeBooking: {
      complexId: 'comp_sync',
      date: '2026-11-19',
      startTime: '18:00',
      duration: 60,
      status: 'jugado',
      userName: 'Temporal',
      userPhone: '1199990000',
    },
    afterBooking: null,
    adapter: h.writeAdapter,
    now,
  });
  assert.equal(h.readDoc(USERS_DIRECTORY_COLLECTION, guestDocId), null);
});

test('6. Paginación infinita 10 + 10, filtros (búsqueda, Reservas, Jugados, Días sin jugar), aislamiento multi-tenant y zero descargas completas', async () => {
  const h = createInMemoryUsersHarness();
  const now = new Date('2026-11-20T15:00:00Z');

  // Poblar 23 jugadores en comp_page y 5 en comp_other (total 28 docs en la colección)
  for (let i = 1; i <= 23; i += 1) {
    const phone = `115500${String(1000 + i)}`;
    const day = String(Math.max(1, 20 - (i % 18))).padStart(2, '0');
    const reservasCount = i <= 5 ? 3 : i <= 15 ? 8 : 25;
    const playedCount = i <= 5 ? 2 : i <= 15 ? 7 : 22;
    const identityKey = `phone:${phone}`;
    const docId = buildDirectoryDocId('comp_page', identityKey);
    const name = i === 12 ? 'Facundo Aguirre' : `Jugador ${String(i).padStart(2, '0')}`;

    h.seed(USERS_DIRECTORY_COLLECTION, docId, {
      complexId: 'comp_page',
      identityKey,
      kind: 'registered',
      clientId: `cli_${i}`,
      lookupKeys: [`id:cli_${i}`, `phone:${phone}`],
      name,
      nameLower: name.toLowerCase(),
      phone,
      normalizedPhone: phone,
      email: '',
      searchTerms: buildSearchTermsForDirectory({ name, phone, normalizedPhone: phone }),
      filterBuckets: buildFilterBuckets(reservasCount, playedCount),
      hidden: false,
      status: 'activo',
      reservasCount,
      playedCount,
      associatedCount: reservasCount,
      organizedCount: reservasCount,
      lastPlayedYmd: i === 23 ? '2026-08-01' : `2026-11-${day}`,
      lastPlayedAtMs: now.getTime() - i * 86_400_000,
      firstPlayedYmd: '2026-09-01',
      firstPlayedAtMs: now.getTime() - 80 * 86_400_000,
      sortActivityMs: 2_000_000_000_000 - i * 1000,
      bookingSummaries: {
        [`bk_${i}`]: {
          d: i === 23 ? '2026-08-01' : `2026-11-${day}`,
          endMs: now.getTime() - i * 86_400_000,
          st: 'jugado',
          o: 1,
          p: 1,
          c: 0,
          a: 1,
        },
      },
      createdAtMs: now.getTime() - 90 * 86_400_000,
      updatedAtMs: now.getTime(),
      projectionVersion: 1,
    });
  }

  for (let j = 1; j <= 5; j += 1) {
    const phone = `116600${String(1000 + j)}`;
    h.seed(USERS_DIRECTORY_COLLECTION, buildDirectoryDocId('comp_other', `phone:${phone}`), {
      complexId: 'comp_other',
      identityKey: `phone:${phone}`,
      kind: 'registered',
      clientId: `other_${j}`,
      lookupKeys: [`id:other_${j}`, `phone:${phone}`],
      name: `Ajeno ${j}`,
      nameLower: `ajeno ${j}`,
      phone,
      normalizedPhone: phone,
      searchTerms: buildSearchTermsForDirectory({ name: `Ajeno ${j}`, phone, normalizedPhone: phone }),
      filterBuckets: buildFilterBuckets(2, 2),
      hidden: false,
      status: 'activo',
      reservasCount: 2,
      playedCount: 2,
      lastPlayedYmd: '2026-11-18',
      sortActivityMs: 2_000_000_000_000,
      bookingSummaries: {},
      createdAtMs: now.getTime(),
      updatedAtMs: now.getTime(),
      projectionVersion: 1,
    });
  }

  h.resetCounters();
  const page1 = await fetchUsersDirectoryPage({
    complexId: 'comp_page',
    pageSize: DEFAULT_USERS_PAGE_SIZE,
    now,
    adapter: h.queryAdapter,
  });
  assert.equal(page1.items.length, 10);
  assert.equal(page1.hasMore, true);
  assert.ok(page1.docsRead <= 11); // limit(10+1)

  const page2 = await fetchUsersDirectoryPage({
    complexId: 'comp_page',
    pageSize: DEFAULT_USERS_PAGE_SIZE,
    cursor: page1.nextCursor,
    now,
    adapter: h.queryAdapter,
  });
  assert.equal(page2.items.length, 10);
  assert.equal(page2.hasMore, true);

  const page3 = await fetchUsersDirectoryPage({
    complexId: 'comp_page',
    pageSize: DEFAULT_USERS_PAGE_SIZE,
    cursor: page2.nextCursor,
    now,
    adapter: h.queryAdapter,
  });
  assert.equal(page3.items.length, 3);
  assert.equal(page3.hasMore, false);
  assert.equal(page3.nextCursor, null);

  // Sin duplicados, sin faltantes, sin filtración de comp_other
  const allIds = [...page1.items, ...page2.items, ...page3.items].map((i) => i.id);
  assert.equal(new Set(allIds).size, 23);
  assert.ok([...page1.items, ...page2.items, ...page3.items].every((i) => i.complexId === 'comp_page'));

  // Búsqueda por nombre y teléfono
  const byName = await fetchUsersDirectoryPage({
    complexId: 'comp_page',
    search: 'Aguirre',
    now,
    adapter: h.queryAdapter,
  });
  assert.equal(byName.items.length, 1);
  assert.equal(byName.items[0].name, 'Facundo Aguirre');

  const byPhone = await fetchUsersDirectoryPage({
    complexId: 'comp_page',
    search: '1012',
    now,
    adapter: h.queryAdapter,
  });
  assert.equal(byPhone.items.length, 1);
  assert.equal(byPhone.items[0].clientId, 'cli_12');

  // Filtros combinados Reservas 0 a 5, Jugados 0 a 5, Días sin jugar 0-15
  const filtered = await fetchUsersDirectoryPage({
    complexId: 'comp_page',
    reservasFilter: '0-5',
    juegosFilter: '0-5',
    diasFilter: '0-15',
    now,
    adapter: h.queryAdapter,
  });
  assert.equal(filtered.items.length, 5);
  assert.ok(filtered.items.every((i) => i.reservas <= 5 && i.jugados <= 5 && i.sinJugarDays !== null && i.sinJugarDays <= 15));

  // Filtro 60+ días sin jugar (Jugador 23 -> 2026-08-01 = 111d)
  const inactive60Plus = await fetchUsersDirectoryPage({
    complexId: 'comp_page',
    diasFilter: '60+',
    now,
    adapter: h.queryAdapter,
  });
  assert.equal(inactive60Plus.items.length, 1);
  assert.equal(inactive60Plus.items[0].clientId, 'cli_23');

  // Lookup acotado de teléfono único
  const phoneLookup = await findDirectoryUserByPhone({
    complexId: 'comp_page',
    phone: '+54 9 11 5500-1012',
    adapter: h.queryAdapter,
  });
  assert.ok(phoneLookup);
  assert.equal(phoneLookup.clientId, 'cli_12');
});

test('7. AbortSignal e invalidación en cambio de sesión no contaminan caché entre complejos', async () => {
  const h = createInMemoryUsersHarness();
  const now = new Date('2026-11-17T15:00:00Z');
  h.seed(USERS_STATS_BUCKETS_COLLECTION, buildStatsBucketDocId('comp_a', 'month', '2026-11'), {
    complexId: 'comp_a',
    grain: 'month',
    periodKey: '2026-11',
    newUsersCount: 9,
    activePlayersCount: 4,
    organizersCount: 2,
  });

  const controller = new AbortController();
  controller.abort();
  await assert.rejects(
    () =>
      fetchUsersPeriodKpis({
        complexId: 'comp_a',
        period: 'this_month',
        now,
        signal: controller.signal,
        adapter: h.statsAdapter,
      }),
    (err: any) => err?.name === 'AbortError'
  );

  // Simular escritura durante ejecución + invalidación de sesión
  const genBefore = getSessionGeneration();
  const epochBefore = getUsersCacheEpoch('comp_a');
  invalidateUsersModuleCache('comp_a', { reason: 'test_mutation' });
  assert.equal(getUsersCacheEpoch('comp_a'), epochBefore + 1);

  resetClientSessionState('logout');
  assert.notEqual(getSessionGeneration(), genBefore);
  assert.equal(getUsersCacheEpoch('comp_a'), 0);
});

test('8. Backfill controlado: paridad 100% con buildCrmActivityIndex, aislamiento estricto e idempotencia', async () => {
  const h = createInMemoryUsersHarness();
  const now = new Date('2026-11-20T15:00:00Z');
  const tz = { timeZone: 'America/Argentina/Buenos_Aires' };

  const rawClients = [
    {
      id: 'c_1',
      data: {
        complexId: 'comp_bf',
        name: 'Ana Lopez',
        phone: '1155000001',
        acquisitionDate: '2026-11-01',
      },
    },
    {
      id: 'c_2',
      data: {
        complexId: 'comp_bf',
        name: 'Bruno Diaz',
        phone: '1155000002',
        acquisitionDate: '2026-11-05',
      },
    },
    {
      id: 'c_hidden',
      data: {
        complexId: 'comp_bf',
        name: 'Oculto',
        phone: '1155000003',
        hiddenForComplexIds: ['comp_bf'],
      },
    },
    {
      id: 'c_foreign',
      data: {
        complexId: 'comp_other',
        name: 'Ajeno',
        phone: '1155000009',
      },
    },
    {
      id: 'c_orphan',
      data: {
        name: 'Huerfano sin complexId',
        phone: '1155000010',
      },
    },
  ];

  const rawBookings = [
    {
      id: 'b_1',
      data: {
        complexId: 'comp_bf',
        date: '2026-11-10',
        startTime: '18:00',
        duration: 60,
        status: 'jugado',
        userId: 'c_1',
        userName: 'Ana Lopez',
        userPhone: '1155000001',
        players: [
          { userId: 'c_2', name: 'Bruno Diaz', phone: '1155000002' },
          { name: 'Invitado Carlos', phone: '1155000004' },
        ],
      },
    },
    {
      id: 'b_2',
      data: {
        complexId: 'comp_bf',
        date: '2026-11-18',
        startTime: '21:00',
        duration: 60,
        status: 'confirmado',
        userId: 'c_1',
        userName: 'Ana Lopez',
        userPhone: '1155000001',
      },
    },
    {
      id: 'b_3_hidden_guest',
      data: {
        complexId: 'comp_bf',
        date: '2026-11-12',
        startTime: '20:00',
        duration: 60,
        status: 'jugado',
        userId: 'c_hidden',
        userName: 'Oculto',
        userPhone: '1155000003',
      },
    },
    {
      id: 'b_foreign',
      data: {
        complexId: 'comp_other',
        date: '2026-11-14',
        startTime: '19:00',
        status: 'jugado',
        userName: 'Ajeno',
        userPhone: '1155000009',
      },
    },
  ];

  const sourceAdapter: BackfillComplexUsersSourceAdapter = {
    async paginateClients({ batchSize, onBatch }) {
      for (let i = 0; i < rawClients.length; i += batchSize) {
        await onBatch(rawClients.slice(i, i + batchSize));
      }
      return rawClients.length;
    },
    async paginateBookings({ batchSize, onBatch }) {
      for (let i = 0; i < rawBookings.length; i += batchSize) {
        await onBatch(rawBookings.slice(i, i + batchSize));
      }
      return rawBookings.length;
    },
  };

  // Primera ejecución del backfill
  const bf1 = await backfillComplexUsersDirectoryAndAggregates({
    complexId: 'comp_bf',
    sourceAdapter,
    writeAdapter: h.writeAdapter,
    temporalContext: tz,
    batchSize: 2,
    now,
  });

  assert.equal(bf1.unmigratedCount, 3); // c_foreign, c_orphan, b_foreign

  // Segunda ejecución idempotente con limpieza de huérfanos previa
  h.seed(USERS_DIRECTORY_COLLECTION, 'stale_old_doc', {
    complexId: 'comp_bf',
    name: 'Obsoleto',
    hidden: false,
  });

  const bf2 = await backfillComplexUsersDirectoryAndAggregates({
    complexId: 'comp_bf',
    sourceAdapter,
    writeAdapter: h.writeAdapter,
    temporalContext: tz,
    now,
  });
  assert.equal(bf2.directoryDocsRemoved, 1);
  assert.equal(h.readDoc(USERS_DIRECTORY_COLLECTION, 'stale_old_doc'), null);

  // Paridad contra buildCrmActivityIndex del núcleo CRM
  const crmIndex = buildCrmActivityIndex(
    rawClients.filter((c) => c.data.complexId === 'comp_bf').map((c) => ({ id: c.id, ...c.data } as any)),
    rawBookings.filter((b) => b.data.complexId === 'comp_bf').map((b) => ({ id: b.id, ...b.data } as any)),
    'comp_bf',
    now,
    [],
    rawClients
      .filter((c) => c.data.complexId === 'comp_bf' && Array.isArray(c.data.hiddenForComplexIds))
      .map((c) => ({ id: c.id, ...c.data } as any)),
    tz
  );

  const bfPage = await fetchUsersDirectoryPage({
    complexId: 'comp_bf',
    pageSize: 20,
    now,
    temporalContext: tz,
    adapter: h.queryAdapter,
  });

  assert.equal(bfPage.items.length, crmIndex.crmUsers.length);
  for (const crmUser of crmIndex.crmUsers) {
    const crmMetrics = crmIndex.userMetricsMap.get(String(crmUser.id))!;
    const bfItem = bfPage.items.find((i) => i.normalizedPhone === crmUser.phone.replace(/\D/g, ''));
    assert.ok(bfItem, `Falta usuario ${crmUser.name} en directorio backfill`);
    assert.equal(bfItem.reservas, crmMetrics.reservas);
    assert.equal(bfItem.jugados, crmMetrics.juegos);
  }

  // Verificar bucket KPI del mes noviembre
  const novKpis = await fetchUsersPeriodKpis({
    complexId: 'comp_bf',
    period: 'this_month',
    now,
    temporalContext: tz,
    adapter: h.statsAdapter,
  });
  // V5: c_1, c_2 + Invitado Carlos (derived con teléfono válido) => 3 (excluye c_hidden)
  assert.equal(novKpis.snapshot.cards.find((c) => c.key === 'usuarios')?.value, 3);
  assert.equal(novKpis.snapshot.cards.find((c) => c.key === 'activos')?.value, 3); // c_1, c_2, Invitado Carlos
  assert.equal(novKpis.snapshot.cards.find((c) => c.key === 'organizadores')?.value, 1); // solo c_1
});

test('9. Escenarios 1, 4 y 5: Usuarios preexistentes en /users, jugadores derivados sin duplicados y fallback sin índices/reglas', async () => {
  const h = createInMemoryUsersHarness();
  const now = new Date('2026-11-20T15:00:00Z');
  const tz = { timeZone: 'America/Argentina/Buenos_Aires' };
  const complexId = 'comp_live';

  const rawClients = [
    {
      id: 'usr_1',
      data: {
        complexId,
        name: 'Lucia Fernandez',
        phone: '+54 9 11 4000-1111',
        acquisitionDate: '2026-11-05',
      },
    },
    {
      id: 'usr_2',
      data: {
        complexId,
        name: 'Mateo Gomez',
        phone: '1140002222',
        acquisitionDate: '2026-10-12',
      },
    },
  ];

  const rawBookings = [
    {
      id: 'bk_1',
      data: {
        complexId,
        date: '2026-11-18',
        startTime: '19:00',
        duration: 60,
        status: 'jugado',
        userId: 'usr_1',
        userName: 'Lucia Fernandez',
        userPhone: '1140001111',
        players: [
          { userId: 'usr_1', name: 'Lucia Fernandez', phone: '1140001111' },
          { name: 'Invitado Sin Ficha', phone: '1140009999' },
        ],
      },
    },
  ];

  let markerState = { exists: false, projectionVersion: 0 };
  let backfillCalls = 0;

  const bootstrapAdapter: UsersBootstrapAdapter = {
    async readMarker() {
      return markerState;
    },
    async writeMarker(_cId, payload) {
      markerState = { exists: true, projectionVersion: Number(payload.projectionVersion || 1) };
    },
    sourceAdapter: {
      async paginateClients({ onBatch }) {
        backfillCalls += 1;
        await onBatch(rawClients);
        return rawClients.length;
      },
      async paginateBookings({ onBatch }) {
        await onBatch(rawBookings);
        return rawBookings.length;
      },
    },
    writeAdapter: h.writeAdapter,
  };

  // Escenario 1 + 4 + 5: al entrar a Usuarios en complejo sin backfill previo, auto-inicializa sin duplicados
  const dirPage = await fetchUsersDirectoryPage({
    complexId,
    now,
    temporalContext: tz,
    adapter: h.queryAdapter,
    bootstrapAdapter,
  });

  assert.equal(backfillCalls, 1);
  assert.equal(dirPage.items.length, 3); // Lucia, Mateo (0 reservas), Invitado Sin Ficha
  assert.equal(dirPage.items.filter((i) => i.normalizedPhone === '5491140001111' || i.normalizedPhone === '1140001111').length, 1);
  const mateo = dirPage.items.find((i) => i.clientId === 'usr_2');
  const lucia = dirPage.items.find((i) => i.clientId === 'usr_1');
  const guest = dirPage.items.find((i) => i.kind === 'derived');
  assert.ok(mateo && mateo.reservas === 0 && mateo.jugados === 0);
  assert.ok(lucia && lucia.reservas === 1 && lucia.jugados === 1);
  assert.ok(guest && guest.name === 'Invitado Sin Ficha' && guest.reservas === 0 && guest.jugados === 1);

  // Segunda carga en misma sesión: marker ya existe, no repite backfill
  const kpis = await fetchUsersPeriodKpis({
    complexId,
    period: 'this_month',
    now,
    temporalContext: tz,
    adapter: h.statsAdapter,
    bootstrapAdapter,
  });
  assert.equal(backfillCalls, 1);
  const uNovCard = kpis.snapshot.cards.find((c) => c.key === 'usuarios')!;
  // V5: Lucia + Mateo + Invitado Sin Ficha (derived con teléfono válido) => 3
  assert.equal(uNovCard.value, 3);
  assert.equal(uNovCard.periodAdditions, 2); // Lucia (Nov 5) + Invitado Sin Ficha (Nov 18)
  assert.equal(kpis.snapshot.cards.find((c) => c.key === 'activos')?.value, 2); // Lucia + Invitado Sin Ficha
  assert.equal(kpis.snapshot.cards.find((c) => c.key === 'organizadores')?.value, 1);

  // Escenario 1B: cuando Firestore responde permission-denied sobre complex_user_directory/stats, propaga error explícito sin memory_fallback
  resetSharedDataStoresForTests();
  resetUsersModuleStateForTests();
  const permDeniedBootstrap: UsersBootstrapAdapter = {
    async readMarker() {
      const err: any = new Error('Missing or insufficient permissions.');
      err.code = 'permission-denied';
      throw err;
    },
    async writeMarker() {
      throw new Error('should not write marker on permission-denied');
    },
    sourceAdapter: bootstrapAdapter.sourceAdapter,
    writeAdapter: h.writeAdapter,
  };
  await assert.rejects(
    () =>
      ensureComplexUsersProjectionReady({
        complexId: 'comp_perm_denied',
        now,
        temporalContext: tz,
        bootstrapAdapter: permDeniedBootstrap,
      }),
    /permission-denied|insufficient permissions/i
  );

  const permDeniedQueryAdapter: UsersDirectoryQueryAdapter = {
    ...h.queryAdapter,
    async getDocs() {
      const err: any = new Error('Missing or insufficient permissions.');
      err.code = 'permission-denied';
      throw err;
    },
  };
  await assert.rejects(
    () =>
      fetchUsersDirectoryPage({
        complexId: 'comp_perm_denied',
        now,
        temporalContext: tz,
        adapter: permDeniedQueryAdapter,
      }),
    /permission|permisos|PERMISSION_DENIED/i
  );

  // Escenario 1C: query compuesto falla con failed-precondition (índice faltante) -> propaga error sin scan completo
  resetSharedDataStoresForTests();
  resetUsersModuleStateForTests();
  let compositeAttempts = 0;
  let singleFieldFallbackAttempts = 0;
  const missingIndexQueryAdapter: UsersDirectoryQueryAdapter = {
    ...h.queryAdapter,
    async getDocs(q: any) {
      const orders = (q.constraints || []).filter((c: any) => c.kind === 'orderBy');
      const wheres = (q.constraints || []).filter((c: any) => c.kind === 'where');
      if (orders.length > 0 && wheres.length > 0) {
        compositeAttempts += 1;
        const err: any = new Error('The query requires an index.');
        err.code = 'failed-precondition';
        throw err;
      }
      singleFieldFallbackAttempts += 1;
      return h.queryAdapter.getDocs(q);
    },
  };
  await assert.rejects(
    () =>
      fetchUsersDirectoryPage({
        complexId,
        now,
        temporalContext: tz,
        adapter: missingIndexQueryAdapter,
        bootstrapAdapter,
      }),
    /requires an index|failed-precondition/i
  );
  assert.equal(compositeAttempts, 1);
  assert.equal(singleFieldFallbackAttempts, 0);
});

test('10. Escenarios 2, 3 y 6: Agenda (/users) funciona sin backfill previo, tolera índices faltantes y mantiene aislamiento estricto por complejo', async () => {
  const registeredUsers = [
    { id: 'c_a1', complexId: 'comp_a', name: 'Carlos A', phone: '1133330001', email: '' },
    { id: 'c_a2', complexId: 'comp_a', name: 'Valeria A', phone: '1133330002', email: '' },
    { id: 'c_b1', complexId: 'comp_b', name: 'Belen B', phone: '1133339999', email: '' },
    { id: 'c_orphan', name: 'Sin Complejo', phone: '1133337777', email: '' },
  ];

  // Adapter que simula el caso donde queryPage sin filtro orderBy compuesto funciona (fallback single-field)
  const agendaClientAdapter: ClientQueryAdapter = {
    async queryPage({ complexId, afterDocId, limitCount }) {
      return registeredUsers
        .filter((u) => u.complexId === complexId)
        .sort((a, b) => a.id.localeCompare(b.id))
        .filter((u) => !afterDocId || u.id.localeCompare(afterDocId) > 0)
        .slice(0, limitCount);
    },
    async fetchById(clientId) {
      return registeredUsers.find((u) => u.id === clientId) || null;
    },
    async queryByPhoneField({ complexId, field, value, limitCount }) {
      return registeredUsers
        .filter((u: any) => u.complexId === complexId && u[field] === value)
        .slice(0, limitCount);
    },
    async queryByCanonicalIdField({ complexId, field, value, limitCount }) {
      return registeredUsers
        .filter((u: any) => u.complexId === complexId && u[field] === value)
        .slice(0, limitCount);
    },
  };

  // Escenario 3: Entrar a Agenda ANTES que Usuarios (sin haber corrido backfill) recupera clientes de comp_a únicamente
  const fullA = await fetchFullComplexClients({
    complexId: 'comp_a',
    adapter: agendaClientAdapter,
  });
  assert.equal(fullA.clients.length, 2);
  assert.deepEqual(
    fullA.clients.map((c) => c.id).sort(),
    ['c_a1', 'c_a2']
  );

  // Escenario 2: Indexación para selector de CreateMatchModal mantiene los registrados incluso sin reservas
  const agendaIndex = buildCrmActivityIndex(fullA.clients as any, [], 'comp_a');
  assert.equal(agendaIndex.crmUsers.length, 2);
  assert.ok(agendaIndex.crmUsers.some((u) => u.name === 'Carlos A'));

  // Escenario 6: Aislamiento comp_b no recibe datos de comp_a ni documentos sin complexId
  const fullB = await fetchFullComplexClients({
    complexId: 'comp_b',
    adapter: agendaClientAdapter,
  });
  assert.equal(fullB.clients.length, 1);
  assert.equal(fullB.clients[0].id, 'c_b1');

  // Verificar que Agenda expone carga/error/reintento/paginación, clientQueries no hace scan full sin índice, y CreateMatchModal usa clientSourceMode="directory"
  const clientQueriesSrc = fs.readFileSync(path.join(ROOT_DIR, 'src/lib/clients/clientQueries.ts'), 'utf8');
  const stepOneSrc = fs.readFileSync(path.join(ROOT_DIR, 'src/modules/agenda/components/BookingStepOneForm.tsx'), 'utf8');
  const stepTwoSrc = fs.readFileSync(path.join(ROOT_DIR, 'src/modules/agenda/components/BookingStepTwoPayment.tsx'), 'utf8');
  const appSrc = fs.readFileSync(path.join(ROOT_DIR, 'src/App.tsx'), 'utf8');
  assert.doesNotMatch(clientQueriesSrc, /isMissingIndexError/);
  assert.match(stepOneSrc, /Cargando clientes registrados/);
  assert.match(stepOneSrc, /onRetryClients/);
  assert.match(stepOneSrc, /Cargar más clientes/);
  assert.match(stepTwoSrc, /onRetryClients/);
  assert.match(stepTwoSrc, /Cargar más clientes/);
  assert.match(appSrc, /clientSourceMode="directory"/);
});

test('11. Escenario 7: Paginación 10+10, filtros independientes y opción Total manteniendo clientes en 0', async () => {
  const h = createInMemoryUsersHarness();
  const now = new Date('2026-11-20T15:00:00Z');

  // Sembrar 15 usuarios incluyendo 2 clientes en 0 reservas / 0 jugados
  for (let idx = 1; idx <= 15; idx++) {
    const isZero = idx <= 2;
    const reservas = isZero ? 0 : idx;
    const played = isZero ? 0 : Math.min(idx, 6);
    const lastPlayedYmd = isZero ? null : idx <= 8 ? '2026-11-15' : '2026-09-01';
    h.seed(USERS_DIRECTORY_COLLECTION, buildDirectoryDocId('comp_filt', `id_${idx}`), {
      complexId: 'comp_filt',
      identityKey: `id_${idx}`,
      kind: 'registered',
      clientId: `cli_${idx}`,
      lookupKeys: [`id:cli_${idx}`],
      name: `Cliente ${String(idx).padStart(2, '0')}`,
      nameLower: `cliente ${String(idx).padStart(2, '0')}`,
      phone: `1177000${String(idx).padStart(3, '0')}`,
      normalizedPhone: `1177000${String(idx).padStart(3, '0')}`,
      email: '',
      searchTerms: [`cliente`, String(idx).padStart(2, '0'), `1177000${String(idx).padStart(3, '0')}`],
      filterBuckets: buildFilterBuckets(reservas, played),
      hidden: false,
      reservasCount: reservas,
      playedCount: played,
      lastPlayedYmd,
      firstPlayedYmd: lastPlayedYmd,
      sortActivityMs: 2_000_000 - idx * 1000,
    });
  }

  // Paginación de 10 + 5
  const p1 = await fetchUsersDirectoryPage({ complexId: 'comp_filt', pageSize: 10, now, adapter: h.queryAdapter });
  const p2 = await fetchUsersDirectoryPage({ complexId: 'comp_filt', pageSize: 10, cursor: p1.nextCursor, now, adapter: h.queryAdapter });
  assert.equal(p1.items.length, 10);
  assert.equal(p1.hasMore, true);
  assert.equal(p2.items.length, 5);
  assert.equal(p2.hasMore, false);

  // Filtro Reservas '0-5' (0 a 5) incluye clientes con 0 reservas
  const resUnder5 = await fetchUsersDirectoryPage({
    complexId: 'comp_filt',
    reservasFilter: '0-5',
    juegosFilter: 'total',
    diasFilter: 'total',
    pageSize: 20,
    now,
    adapter: h.queryAdapter,
  });
  assert.equal(resUnder5.items.length, 5); // idx 1..5
  assert.ok(resUnder5.items.some((i) => i.reservas === 0));

  // Volver Reservas a "total" manteniendo otro filtro activo (ej. diasFilter: '60+') no pierde independencia
  const onlyDays60Plus = await fetchUsersDirectoryPage({
    complexId: 'comp_filt',
    reservasFilter: 'total',
    juegosFilter: 'total',
    diasFilter: '60+',
    pageSize: 20,
    now,
    adapter: h.queryAdapter,
  });
  assert.equal(onlyDays60Plus.items.length, 7); // idx 9..15 (2026-09-01 => 80d)

  // Todos en "total" muestra los 15 completos incluyendo los 2 clientes en 0
  const allReset = await fetchUsersDirectoryPage({
    complexId: 'comp_filt',
    reservasFilter: 'total',
    juegosFilter: 'total',
    diasFilter: 'total',
    pageSize: 20,
    now,
    adapter: h.queryAdapter,
  });
  assert.equal(allReset.items.length, 15);
  assert.equal(allReset.items.filter((i) => i.reservas === 0).length, 2);
});

test('12. Escenario 8: Validación visual de KPIs, selector de período, fila única buscador+filtros y opciones de filtros', () => {
  const kpiCardsSrc = fs.readFileSync(path.join(ROOT_DIR, 'src/modules/users/components/UsersKpiCards.tsx'), 'utf8');
  const moduleViewSrc = fs.readFileSync(path.join(ROOT_DIR, 'src/modules/users/components/UsersModuleView.tsx'), 'utf8');
  const filtersSrc = fs.readFileSync(path.join(ROOT_DIR, 'src/modules/users/components/UsersBoardFilters.tsx'), 'utf8');
  const periodsSrc = fs.readFileSync(path.join(ROOT_DIR, 'src/modules/users/domain/userPeriods.ts'), 'utf8');

  // A: Paridad de padding y altura uniforme con FinanceSummaryCard (sin "(Por periodo)")
  assert.match(kpiCardsSrc, /px-2\.5 py-3 sm:px-3 sm:py-3\.5/);
  assert.match(kpiCardsSrc, /mt-3\.5 sm:mt-4 min-w-0/);
  assert.match(kpiCardsSrc, /min-h-\[16px\]/);
  assert.doesNotMatch(kpiCardsSrc, /\(Por periodo\)/i);

  // B: Selector de período alineado como FinanceView (pb-1.5 sm:pb-2 pr-4 sm:pr-5, sin -mb-1 ni space-y-3) + período Total
  assert.doesNotMatch(moduleViewSrc, /-mb-1/);
  assert.doesNotMatch(moduleViewSrc, /pb-0 space-y-3/);
  assert.match(moduleViewSrc, /pb-1\.5 sm:pb-2 pr-4 sm:pr-5/);
  assert.match(periodsSrc, /id:\s*'total',\s*label:\s*'Total'/);

  // C: Buscador y filtros en la misma fila horizontal en mobile y desktop
  assert.match(filtersSrc, /flex flex-row items-center justify-between/);
  assert.doesNotMatch(filtersSrc, /flex-col sm:flex-row/);

  // D: Etiquetas exactas en filtros (Todos, 0 a 5, 6 a 10, 11 a 20, 21 a 50, +50) y literal 'Jugados'
  assert.match(filtersSrc, /label:\s*'Todos'/);
  assert.match(filtersSrc, /label:\s*'0 a 5'/);
  assert.match(filtersSrc, /label:\s*'6 a 10'/);
  assert.match(filtersSrc, /label:\s*'11 a 20'/);
  assert.match(filtersSrc, /label:\s*'21 a 50'/);
  assert.match(filtersSrc, /label:\s*'\+50'/);
  assert.match(filtersSrc, /label="Jugados"/);

  // E: Valores numéricos de los 3 indicadores en #535353 (sin alterar títulos ni Dark Mode)
  assert.match(
    kpiCardsSrc,
    /font-bold text-\[#535353\] dark:text-white leading-none tabular-nums tracking-\[-0\.02em\] truncate/
  );
  assert.doesNotMatch(kpiCardsSrc, /\btext-black\b/);

  // F: Ícono compartido de menú con exactamente dos líneas horizontales (superior más larga) y sin duplicación
  const sharedMenuIconSrc = fs.readFileSync(path.join(ROOT_DIR, 'src/components/shared/MenuIcon.tsx'), 'utf8');
  const usersIconsSrc = fs.readFileSync(path.join(ROOT_DIR, 'src/modules/users/components/UsersIcons.tsx'), 'utf8');
  assert.doesNotMatch(usersIconsSrc, /UsersMenuIcon/, 'No debe duplicarse UsersMenuIcon en UsersIcons.tsx');
  const menuIconMatch = sharedMenuIconSrc.match(/export const MenuIcon[\s\S]*?<\/svg>/);
  assert.ok(menuIconMatch, 'MenuIcon debe existir en src/components/shared/MenuIcon.tsx');
  const lineMatches = Array.from(menuIconMatch[0].matchAll(/<line\b([^>]*)\/>/g));
  assert.equal(lineMatches.length, 2, 'MenuIcon debe tener exactamente dos líneas');
  const getLineCoords = (attrs: string) => ({
    x1: Number(attrs.match(/x1="([^"]+)"/)?.[1]),
    x2: Number(attrs.match(/x2="([^"]+)"/)?.[1]),
    y1: Number(attrs.match(/y1="([^"]+)"/)?.[1]),
    y2: Number(attrs.match(/y2="([^"]+)"/)?.[1]),
  });
  const topLine = getLineCoords(lineMatches[0][1]);
  const bottomLine = getLineCoords(lineMatches[1][1]);
  assert.equal(topLine.y1, topLine.y2, 'La primera línea debe ser horizontal');
  assert.equal(bottomLine.y1, bottomLine.y2, 'La segunda línea debe ser horizontal');
  assert.ok(bottomLine.y1 > topLine.y1, 'La segunda línea debe estar debajo de la primera');
  assert.ok(
    topLine.x2 - topLine.x1 > bottomLine.x2 - bottomLine.x1,
    'La primera línea debe ser visiblemente más larga que la segunda'
  );

  // G: App.tsx usa el MenuIcon compartido en #535353 en toda la aplicación sin ícono hamburguesa anterior
  const appSrc = fs.readFileSync(path.join(ROOT_DIR, 'src/App.tsx'), 'utf8');
  assert.match(appSrc, /import \{ MenuIcon \} from '\.\/components\/shared\/MenuIcon';/);
  assert.match(
    appSrc,
    /className="lg:hidden p-1 -ml-1 cursor-pointer transition-colors shrink-0 text-\[#535353\] dark:text-slate-100 hover:text-\[#535353\]\/80"/
  );
  assert.match(appSrc, /<MenuIcon size=\{24\} \/>/);
  assert.doesNotMatch(appSrc, /<Menu\b/, 'No debe quedar el ícono hamburguesa de tres líneas en App.tsx');
  assert.doesNotMatch(appSrc, /UsersMenuIcon/, 'App.tsx no debe importar UsersMenuIcon');
  assert.match(appSrc, /onClick=\{\(\) => setSidebarOpen\(true\)\}/);
});

test('13. Bootstrap concurrency, desacoplamiento de epoch, complejo 0 usuarios y self-healing por needsReconcile o total__all faltante', async () => {
  const h = createInMemoryUsersHarness();
  const now = new Date('2026-11-20T15:00:00Z');
  const tz = { timeZone: 'America/Argentina/Buenos_Aires' };
  const complexId = 'comp_boot';

  let readMarkerCalls = 0;
  let backfillExecutions = 0;
  let storedMarker: Record<string, any> | null = null;

  const makeAdapterInstance = (): UsersBootstrapAdapter => ({
    async readMarker() {
      readMarkerCalls += 1;
      if (!storedMarker) return { exists: false, projectionVersion: 0 };
      return {
        exists: true,
        projectionVersion: Number(storedMarker.projectionVersion || 0),
        status: storedMarker.status,
        needsReconcile: Boolean(storedMarker.needsReconcile),
      };
    },
    async writeMarker(_cId, payload) {
      storedMarker = { ...(storedMarker || {}), ...payload };
    },
    sourceAdapter: {
      async paginateClients({ onBatch }) {
        backfillExecutions += 1;
        await new Promise((r) => setTimeout(r, 15));
        await onBatch([]);
        return 0;
      },
      async paginateBookings({ onBatch }) {
        await onBatch([]);
        return 0;
      },
    },
    writeAdapter: h.writeAdapter,
  });

  // 1) Llamadas concurrentes con DISTINTAS instancias de bootstrapAdapter deduplican el backfill
  await Promise.all([
    fetchUsersPeriodKpis({
      complexId,
      period: 'today',
      now,
      temporalContext: tz,
      adapter: h.statsAdapter,
      bootstrapAdapter: makeAdapterInstance(),
    }),
    fetchUsersDirectoryPage({
      complexId,
      now,
      temporalContext: tz,
      adapter: h.queryAdapter,
      bootstrapAdapter: makeAdapterInstance(),
    }),
  ]);
  assert.equal(backfillExecutions, 1);
  assert.equal(readMarkerCalls, 1);

  // Complejo con 0 usuarios materializa igual total__all con 0
  const totalBucketId = buildStatsBucketDocId(complexId, 'total', USERS_TOTAL_PERIOD_KEY);
  const totalZero = h.readDoc(USERS_STATS_BUCKETS_COLLECTION, totalBucketId);
  assert.ok(totalZero);
  assert.equal(totalZero.newUsersCount, 0);

  // 2) invalidateUsersModuleCache NO dispara nueva lectura de marker en sesión verificada
  invalidateUsersModuleCache(complexId, { affectsStats: true, affectsDirectory: true, reason: 'edit' });
  await ensureComplexUsersProjectionReady({
    complexId,
    now,
    temporalContext: tz,
    bootstrapAdapter: makeAdapterInstance(),
  });
  assert.equal(readMarkerCalls, 1);
  assert.equal(backfillExecutions, 1);

  // 3) Si falta total__all tras borrar sesión, detecta pérdida de integridad y re-ejecuta backfill
  resetUsersModuleStateForTests();
  await h.writeAdapter.deleteDoc!(USERS_STATS_BUCKETS_COLLECTION, totalBucketId);
  await ensureComplexUsersProjectionReady({
    complexId,
    now,
    temporalContext: tz,
    bootstrapAdapter: makeAdapterInstance(),
  });
  assert.equal(backfillExecutions, 2);
  assert.ok(h.readDoc(USERS_STATS_BUCKETS_COLLECTION, totalBucketId));

  // 4) markComplexUsersNeedsReconcile fuerza reconciliación en siguiente entrada
  await markComplexUsersNeedsReconcile({
    complexId,
    reason: 'test_sync_error',
    bootstrapAdapter: makeAdapterInstance(),
  });
  assert.equal(storedMarker?.needsReconcile, true);
  await ensureComplexUsersProjectionReady({
    complexId,
    now,
    temporalContext: tz,
    bootstrapAdapter: makeAdapterInstance(),
  });
  assert.equal(backfillExecutions, 3);
  assert.equal(storedMarker?.needsReconcile, false);
});

test('14. Acompañantes registrados sin canonicalId, eliminación de stats_members en altas, placeholders rechazados y DD/MM/YYYY', async () => {
  const h = createInMemoryUsersHarness();
  const now = new Date('2026-11-20T15:00:00Z');
  const tz = { timeZone: 'America/Argentina/Buenos_Aires' };
  const complexId = 'comp_comp';

  // Parseo estricto DD/MM/YYYY vs ausencia de fecha
  assert.equal(resolveRegistrationYmd({ acquisitionDate: '17/11/2026' }, tz), '2026-11-17');
  assert.equal(resolveRegistrationYmd({ acquisitionDate: '31/02/2026' }, tz), null);
  assert.equal(resolveRegistrationYmd({ name: 'Sin fecha' }, tz), null);

  // Tres jugadores ya registrados en /users ANTES de haber corrido backfill o directorio
  h.seed('users', 'cli_org', {
    id: 'cli_org',
    complexId,
    name: 'Organizador Oficial',
    phone: '1155001001',
    acquisitionDate: '10/11/2026',
  });
  h.seed('users', 'cli_comp_1', {
    id: 'cli_comp_1',
    complexId,
    name: 'Acompañante Uno',
    phone: '1155001002',
    canonicalId: 'canon_comp_1',
    acquisitionDate: '12/11/2026',
  });
  h.seed('users', 'cli_comp_2', {
    id: 'cli_comp_2',
    complexId,
    name: 'Acompañante Dos',
    phone: '1155001003',
    acquisitionDate: '14/11/2026',
  });

  // Alta directa de cli_org: NO debe crear docs en complex_user_stats_members
  await syncClientProjectionAndStats({
    complexId,
    client: h.readDoc('users', 'cli_org')!,
    adapter: h.writeAdapter,
    temporalContext: tz,
    now,
  });
  assert.equal(h.getCol(USERS_STATS_MEMBERS_COLLECTION).size, 0);

  // Reserva con acompañantes registrados SIN canonicalId en players[] + slot inválido 'Jugador 4' + userId:'nn'
  await syncBookingProjectionAndStats({
    complexId,
    bookingId: 'bk_match',
    afterBooking: {
      complexId,
      date: '2026-11-18',
      startTime: '20:00',
      duration: 60,
      status: 'jugado',
      userId: 'cli_org',
      userName: 'Organizador Oficial',
      userPhone: '1155001001',
      players: [
        { id: 'cli_comp_1', userId: 'cli_comp_1', name: 'Acompañante Uno', phone: '' },
        { name: 'Acompañante Dos', phone: '1155001003' },
        { userId: 'nn', name: 'Jugador 4', phone: '' },
      ],
    },
    adapter: h.writeAdapter,
    temporalContext: tz,
    now,
  });

  const allDir = Array.from(h.getCol(USERS_DIRECTORY_COLLECTION).values());
  assert.equal(allDir.length, 3); // Organizador + Comp 1 + Comp 2 (cero derivados duplicados, cero Jugador 4)
  assert.ok(allDir.every((d) => d.kind === 'registered'));
  const comp1Doc = allDir.find((d) => d.clientId === 'cli_comp_1')!;
  const comp2Doc = allDir.find((d) => d.clientId === 'cli_comp_2')!;
  assert.equal(comp1Doc.playedCount, 1);
  assert.equal(comp1Doc.statsRegActive, true);
  assert.equal(comp1Doc.statsRegYmd, '2026-11-12');
  assert.equal(comp2Doc.playedCount, 1);

  // Si luego se sincroniza el alta formal de cli_comp_1, reutiliza su doc sin duplicar ni sumar dos veces
  await syncClientProjectionAndStats({
    complexId,
    client: h.readDoc('users', 'cli_comp_1')!,
    adapter: h.writeAdapter,
    temporalContext: tz,
    now,
  });
  assert.equal(h.getCol(USERS_DIRECTORY_COLLECTION).size, 3);
  const totalBucket = h.readDoc(
    USERS_STATS_BUCKETS_COLLECTION,
    buildStatsBucketDocId(complexId, 'total', USERS_TOTAL_PERIOD_KEY)
  )!;
  assert.equal(totalBucket.newUsersCount, 3);
  assert.equal(totalBucket.activePlayersCount, 3);
  assert.equal(totalBucket.organizersCount, 1);
});

test('15. Concurrencia transaccional y medición real de lecturas/escrituras', async () => {
  const h = createInMemoryUsersHarness();
  const now = new Date('2026-11-20T15:00:00Z');
  const tz = { timeZone: 'America/Argentina/Buenos_Aires' };
  const complexId = 'comp_tx';

  // Serializador realista de runTransaction con retry ante conflicto
  let txQueue = Promise.resolve();
  const serializingWriteAdapter: UsersProjectionWriteAdapter = {
    ...h.writeAdapter,
    async runTransaction(fn) {
      const next = txQueue.then(() => h.writeAdapter.runTransaction!(fn));
      txQueue = next.then(() => undefined, () => undefined);
      return next;
    },
  };

  h.resetCounters();
  await Promise.all([
    syncClientProjectionAndStats({
      complexId,
      client: {
        id: 'u_tx_1',
        complexId,
        name: 'Tx Uno',
        phone: '1155002001',
        acquisitionDate: '2026-11-20',
      },
      adapter: serializingWriteAdapter,
      temporalContext: tz,
      now,
    }),
    syncClientProjectionAndStats({
      complexId,
      client: {
        id: 'u_tx_2',
        complexId,
        name: 'Tx Dos',
        phone: '1155002002',
        acquisitionDate: '2026-11-20',
      },
      adapter: serializingWriteAdapter,
      temporalContext: tz,
      now,
    }),
  ]);

  const totalBucket = h.readDoc(
    USERS_STATS_BUCKETS_COLLECTION,
    buildStatsBucketDocId(complexId, 'total', USERS_TOTAL_PERIOD_KEY)
  )!;
  const dayBucket = h.readDoc(
    USERS_STATS_BUCKETS_COLLECTION,
    buildStatsBucketDocId(complexId, 'day', '2026-11-20')
  )!;
  assert.equal(totalBucket.newUsersCount, 2);
  assert.equal(dayBucket.newUsersCount, 2);
  assert.equal(h.getCol(USERS_STATS_MEMBERS_COLLECTION).size, 0);
  // 2 clientes => 0 writes/reads en stats_members
  assert.ok(h.counters.writesCount <= 10);
});


