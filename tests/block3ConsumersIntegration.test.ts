import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { resetBookingsQueryStateForTests } from '../src/lib/bookings';
import {
  adjustProductStockWithAdapter,
  createCatalogSubscriptionHub,
  fetchCommercialProducts,
  getCachedCommercialProducts,
  getCachedExpenseCategories,
  getCachedExpenseEntities,
  invalidateCatalogCache,
  resetCatalogsQueryStateForTests,
  saveExpenseCategoryWithAdapter,
  saveExpenseEntityWithAdapter,
  saveInventoryCategoriesWithAdapter,
  saveProductWithAdapter,
  subscribeToCatalogsCacheInvalidation,
  type CatalogMutationAdapter,
  type CatalogQueryAdapter,
  type CatalogSubscriptionAdapter,
} from '../src/lib/catalogs';
import {
  deleteClientNonDestructiveWithAdapter,
  fetchClientById,
  fetchFullComplexClients,
  findClientByPhone,
  getCachedClientById,
  getClientsCacheStats,
  getHiddenClientsForComplexFromCache,
  isClientsScopeCompleteInMemory,
  listCachedClientsForComplex,
  patchClientDebtInCache,
  resetClientsQueryStateForTests,
  saveClientWithAdapter,
  subscribeToClientsCacheInvalidation,
  type ClientCacheInvalidationEvent,
  type ClientMutationAdapter,
  type ClientQueryAdapter,
  type ClientRawRecord,
} from '../src/lib/clients';
import { buildCrmActivityIndex } from '../src/lib/crmActivityIndex';
import { resetFinanceQueryStateForTests } from '../src/lib/financeQueries';
import {
  resetClientSessionState,
  resetSharedDataStoresForTests,
  sharedEntityStore,
  syncAuthenticatedSessionUid,
} from '../src/shared/data';

function resetAllStores(): void {
  resetSharedDataStoresForTests();
  resetBookingsQueryStateForTests();
  resetFinanceQueryStateForTests();
  resetClientsQueryStateForTests();
  resetCatalogsQueryStateForTests();
}

function readSource(relPath: string): string {
  return fs.readFileSync(path.join(process.cwd(), relPath), 'utf8');
}

function createFakeClientAdapter(
  seedDocs: ClientRawRecord[],
  counters = {
    queryPageCalls: 0,
    fetchByIdCalls: 0,
    phoneQueryCalls: 0,
    docsRead: 0,
  }
): {
  adapter: ClientQueryAdapter;
  mutationAdapter: ClientMutationAdapter;
  store: Map<string, ClientRawRecord>;
  counters: typeof counters;
} {
  const store = new Map<string, ClientRawRecord>();
  for (const d of seedDocs) {
    store.set(String(d.id), { ...d });
  }

  const adapter: ClientQueryAdapter = {
    async queryPage({ complexId, afterDocId, limitCount, signal }) {
      if (signal?.aborted) {
        const err = new Error('Aborted');
        err.name = 'AbortError';
        throw err;
      }
      counters.queryPageCalls += 1;
      const matching = Array.from(store.values())
        .filter((d) => String(d.complexId || '').trim() === complexId)
        .sort((a, b) => (String(a.id) < String(b.id) ? -1 : String(a.id) > String(b.id) ? 1 : 0));

      const filtered = afterDocId ? matching.filter((d) => String(d.id) > afterDocId) : matching;
      const page = filtered.slice(0, limitCount).map((d) => ({ ...d }));
      counters.docsRead += page.length;
      return page;
    },
    async fetchById(clientId, signal) {
      if (signal?.aborted) {
        const err = new Error('Aborted');
        err.name = 'AbortError';
        throw err;
      }
      counters.fetchByIdCalls += 1;
      const found = store.get(String(clientId));
      if (!found) return null;
      counters.docsRead += 1;
      return { ...found };
    },
    async queryByPhoneField({ complexId, value, limitCount, signal }) {
      if (signal?.aborted) {
        const err = new Error('Aborted');
        err.name = 'AbortError';
        throw err;
      }
      counters.phoneQueryCalls += 1;
      const matching = Array.from(store.values())
        .filter(
          (d) =>
            String(d.complexId || '').trim() === complexId &&
            String(d.phone || '').trim() === String(value || '').trim()
        )
        .slice(0, limitCount)
        .map((d) => ({ ...d }));
      counters.docsRead += matching.length;
      return matching;
    },
  };

  const mutationAdapter: ClientMutationAdapter = {
    queryAdapter: adapter,
    getCurrentAuthUid: () => 'uid_owner_test',
    generateNewClientId: () => `cli_${store.size + 100}`,
    fetchComplexTimeZone: async () => 'America/Argentina/Buenos_Aires',
    getNowParts: () => ({ ymd: '2026-12-08', hhmm: '10:00' }),
    async setClientDocument(clientId, payload) {
      store.set(
        String(clientId),
        { ...(store.get(String(clientId)) || {}), ...payload, id: String(clientId) } as ClientRawRecord
      );
    },
    async updateClientFields(clientId, patch) {
      const prev = store.get(String(clientId));
      if (!prev) {
        const e: any = new Error('Not found');
        e.code = 'not-found';
        throw e;
      }
      const next: any = { ...prev };
      for (const [k, v] of Object.entries(patch)) {
        if (v && typeof v === 'object' && '__op' in v) {
          const prevArr = Array.isArray(next[k]) ? next[k].map(String) : [];
          if (v.__op === 'union') {
            next[k] = Array.from(new Set([...prevArr, ...v.elements.map(String)]));
          } else if (v.__op === 'remove') {
            next[k] = prevArr.filter((el: string) => !v.elements.map(String).includes(el));
          }
        } else {
          next[k] = v;
        }
      }
      store.set(String(clientId), next);
    },
    arrayUnion: (...elements) => ({ __op: 'union', elements }),
    arrayRemove: (...elements) => ({ __op: 'remove', elements }),
    async queryCascadeTargets() {
      return {
        bookings: [],
        operations: [],
        transactions: [],
        financialMovements: [],
      };
    },
    async commitCascadeBatchChunk() {},
  };

  return { adapter, mutationAdapter, store, counters };
}

test('Escenario 1: Arranque de la app sin visitar Usuarios no suscribe a /users global ni descarga clientes', () => {
  resetAllStores();

  const appSrc = readSource('src/App.tsx');
  const financeSubsSrc = readSource('src/modules/finance/hooks/useFinanceSubscriptions.ts');
  const posViewSrc = readSource('src/components/POSView.tsx');
  const posModalSrc = readSource('src/components/POSModal.tsx');
  const ccSectionSrc = readSource('src/components/CuentasCorrientesSection.tsx');
  const opTicketSrc = readSource('src/components/OperationTicketCardModal.tsx');
  const pendingSettleSrc = readSource('src/components/PendingSettleModal.tsx');

  // Ningún consumidor UI debe usar subscribeToClients ni listenToFirestoreUsuarios
  const fsSyncSrc = readSource('src/lib/firestoreSync.ts');
  const crmIndexSrc = readSource('src/modules/crm/index.ts');
  assert.equal(/\bsubscribeToClients\s*\(/.test(appSrc), false, 'App.tsx no debe llamar a subscribeToClients');
  assert.equal(/\bsubscribeToClients\s*\(/.test(financeSubsSrc), false, 'useFinanceSubscriptions no debe llamar a subscribeToClients');
  assert.equal(/\bsubscribeToClients\s*\(/.test(posViewSrc), false, 'POSView no debe llamar a subscribeToClients');
  assert.equal(/\bsubscribeToClients\s*\(/.test(posModalSrc), false, 'POSModal no debe llamar a subscribeToClients');
  assert.equal(/\bsubscribeToClients\s*\(/.test(ccSectionSrc), false, 'CuentasCorrientesSection no debe llamar a subscribeToClients');
  assert.equal(/\bsubscribeToClients\s*\(/.test(opTicketSrc), false, 'OperationTicketCardModal no debe llamar a subscribeToClients');
  assert.equal(/\bsubscribeToClients\s*\(/.test(pendingSettleSrc), false, 'PendingSettleModal no debe llamar a subscribeToClients');

  // Consolidación Bloque 3.4: useComplexClients vive en src/lib/clients/ y los listeners legacy fueron retirados
  assert.equal(fs.existsSync(path.join(process.cwd(), 'src/lib/clients/useComplexClients.ts')), true);
  assert.equal(fs.existsSync(path.join(process.cwd(), 'src/modules/crm/useComplexClients.ts')), false);
  assert.equal(/\buseComplexClients\b/.test(crmIndexSrc), false);
  assert.equal(/\bexport function subscribeToClients\b/.test(fsSyncSrc), false);
  assert.equal(/\blistenToFirestoreUsuarios\b/.test(fsSyncSrc), false);

  // El arranque raíz usa modo cached_only hasta abrir Usuarios o modales de selección bajo demanda
  assert.match(appSrc, /mode:\s*shouldLoadFullClientsInApp\s*\?\s*'full'\s*:\s*'cached_only'/);
  assert.match(financeSubsSrc, /useComplexClients\([\s\S]*mode:\s*'cached_only'/);

  const stats = getClientsCacheStats('complex_boot');
  assert.equal(stats.activeChannelCount, 0);
  assert.equal(stats.entityStoreCount, 0);
  assert.equal(stats.queryPageCount, 0);
});

test('Escenario 2: Navegación secuencial Usuarios -> Analíticas -> Cohortes -> POS -> Cuentas Corrientes reutiliza caché compartida con 0 lecturas repetidas', async () => {
  resetAllStores();

  const { adapter, counters } = createFakeClientAdapter([
    { id: 'c1', complexId: 'cpx_a', name: 'Lucas', email: 'lucas@test.com', phone: '1150001111', status: 'activo', debt: 1500 },
    { id: 'c2', complexId: 'cpx_a', name: 'Martín', email: 'martin@test.com', phone: '1150002222', status: 'activo', debt: 0 },
    { id: 'c_other', complexId: 'cpx_b', name: 'Ajeno', email: 'ajeno@test.com', phone: '1199999999', status: 'activo', debt: 500 },
  ]);

  // 1. Primera vista (UsersView) descarga vía paginación compartida
  const rUsers = await fetchFullComplexClients({ complexId: 'cpx_a', adapter });
  assert.equal(rUsers.fromCache, false);
  assert.equal(rUsers.docsRead, 2);
  assert.equal(rUsers.clients.length, 2);
  const initialReads = counters.docsRead;
  const initialQueries = counters.queryPageCalls;

  // 2. Navegación a AnalyticsView, RetentionStats, POSView, POSModal y CuentasCorrientesSection
  const rAnalytics = await fetchFullComplexClients({ complexId: 'cpx_a', adapter });
  const rRetention = await fetchFullComplexClients({ complexId: 'cpx_a', adapter });
  const rPosView = await fetchFullComplexClients({ complexId: 'cpx_a', adapter });
  const rPosModal = await fetchFullComplexClients({ complexId: 'cpx_a', adapter });
  const rCuentas = await fetchFullComplexClients({ complexId: 'cpx_a', adapter });

  for (const res of [rAnalytics, rRetention, rPosView, rPosModal, rCuentas]) {
    assert.equal(res.fromCache, true);
    assert.equal(res.docsRead, 0);
    assert.equal(res.pagesFetched, 0);
    assert.equal(res.clients.length, 2);
  }

  assert.equal(counters.docsRead, initialReads);
  assert.equal(counters.queryPageCalls, initialQueries);

  // Además, lectura síncrona de EntityStore para Finanzas cached_only devuelve los mismos clientes sin lecturas
  assert.equal(listCachedClientsForComplex('cpx_a').length, 2);
  assert.equal(isClientsScopeCompleteInMemory('cpx_a'), true);
});

test('Escenario 3: Navegación y montaje simultáneo de consumidores de catálogos consolida listeners de /complejos/{id}, /products y /categories', () => {
  resetAllStores();

  const adapterCalls = {
    complejoSub: 0,
    complejoUnsub: 0,
    productsSub: 0,
    productsUnsub: 0,
    catExpenseSub: 0,
    catEntitySub: 0,
  };

  let pushComplejo: ((snap: { exists: boolean; id: string; data: Record<string, any> | null }) => void) | null = null;
  let pushProducts: ((docs: Array<Record<string, any> & { id: string }>) => void) | null = null;

  const catalogAdapter: CatalogSubscriptionAdapter = {
    subscribeComplejoDoc(_complexId, onData) {
      adapterCalls.complejoSub += 1;
      pushComplejo = onData;
      onData({
        exists: true,
        id: 'cpx_1',
        data: {
          name: 'Padel Central',
          courts: [{ id: 'court_1', name: 'Cancha 1', sport: 'padel', price: 20000 }],
          inventoryCategories: ['Bebidas', 'Paletas'],
        },
      });
      return () => {
        adapterCalls.complejoUnsub += 1;
      };
    },
    subscribeProducts(_complexId, onData) {
      adapterCalls.productsSub += 1;
      pushProducts = onData;
      onData([
        { id: 'p1', complexId: 'cpx_1', name: 'Agua 500ml', stock: 12, salePrice: 1500, status: 'activo' },
        { id: 'exp_1', complexId: 'cpx_1', name: 'Luz Edesur', catalogType: 'expense', status: 'activo' },
      ]);
      return () => {
        adapterCalls.productsUnsub += 1;
      };
    },
    subscribeCategoriesByType(_complexId, catalogType, onData) {
      if (catalogType === 'expense') adapterCalls.catExpenseSub += 1;
      if (catalogType === 'entity') adapterCalls.catEntitySub += 1;
      onData([{ id: `${catalogType}_1`, complexId: 'cpx_1', name: 'Servicios', catalogType, status: 'activo' }]);
      return () => {};
    },
    async getComplexCounterDoc() {
      return { exists: true, data: { expenseCategoriesInitialized: true } };
    },
    getCurrentAuthUid: () => 'uid_1',
  };

  const hub = createCatalogSubscriptionHub(() => catalogAdapter);

  const posViewProds: any[] = [];
  const posModalProds: any[] = [];
  const bottomSheetCats: any[] = [];
  const inventoryExpenseItems: any[] = [];
  const scheduleCourts: any[] = [];
  const profileUpdates: any[] = [];

  // Montar POSView, POSModal, MostradorBottomSheet, CatalogInventorySection, ScheduleView, FirebaseContext
  const unsubs = [
    hub.subscribeToProducts('cpx_1', (p) => posViewProds.push(p)),
    hub.subscribeToProducts('cpx_1', (p) => posModalProds.push(p)),
    hub.subscribeToInventoryCategories('cpx_1', (c) => bottomSheetCats.push(c)),
    hub.subscribeToExpenseItems('cpx_1', (e) => inventoryExpenseItems.push(e)),
    hub.subscribeToCourts('cpx_1', (courts) => scheduleCourts.push(courts)),
    hub.subscribeToVenueProfile('cpx_1', (prof) => profileUpdates.push(prof)),
    hub.subscribeToExpenseCategories('cpx_1', () => {}),
    hub.subscribeToExpenseEntities('cpx_1', () => {}),
  ];

  // Un solo listener por fuente consolidada independientemente de cuántos consumidores se suscriban
  assert.equal(adapterCalls.complejoSub, 1);
  assert.equal(adapterCalls.productsSub, 1);
  assert.equal(adapterCalls.catExpenseSub, 1);
  assert.equal(adapterCalls.catEntitySub, 1);

  assert.equal(posViewProds.at(-1).length, 1);
  assert.equal(posModalProds.at(-1).length, 1);
  assert.equal(inventoryExpenseItems.at(-1).length, 1);
  assert.deepEqual(bottomSheetCats.at(-1), ['Bebidas', 'Paletas']);
  assert.equal(scheduleCourts.at(-1).length, 1);
  assert.equal(profileUpdates.at(-1).name, 'Padel Central');

  // Un snapshot actualizado de /products propaga sin abrir otro listener
  pushProducts?.([
    { id: 'p1', complexId: 'cpx_1', name: 'Agua 500ml', stock: 9, salePrice: 1500, status: 'activo' },
  ]);
  assert.equal(posViewProds.at(-1)[0].stock, 9);
  assert.equal(posModalProds.at(-1)[0].stock, 9);
  assert.equal(adapterCalls.productsSub, 1);

  pushComplejo?.({
    exists: true,
    id: 'cpx_1',
    data: { name: 'Padel Central', courts: [{ id: 'court_1' }, { id: 'court_2' }], inventoryCategories: ['Bebidas'] },
  });
  assert.equal(scheduleCourts.at(-1).length, 2);
  assert.deepEqual(bottomSheetCats.at(-1), ['Bebidas']);

  for (const u of unsubs) u();
  assert.equal(adapterCalls.complejoUnsub, 1);
  assert.equal(adapterCalls.productsUnsub, 1);
  hub.clear();
});

test('Escenario 4: UsersView conserva unifiedCrmUsers (registrados + derived_*) y métricas históricas CRM', () => {
  resetAllStores();

  const registered = [
    { id: 'u1', complexId: 'cpx_crm', name: 'Ana Gómez', phone: '1144445555', email: 'ana@test.com', status: 'activo', createdAt: '2026-01-10T10:00:00Z' },
  ];
  const bookings = [
    {
      id: 'b1',
      complexId: 'cpx_crm',
      date: '2026-03-01',
      startTime: '18:00',
      endTime: '19:00',
      status: 'jugado',
      userId: 'u1',
      userName: 'Ana Gómez',
      userPhone: '1144445555',
      players: [
        { name: 'Ana Gómez', phone: '1144445555', isHost: true },
        { name: 'Invitado Derivado', phone: '1133332222', isHost: false },
      ],
    },
  ];

  const index = buildCrmActivityIndex(registered as any, bookings as any, 'cpx_crm', new Date('2026-03-15T12:00:00Z'));

  assert.equal(index.crmUsers.length, 2);
  const regUser = index.crmUsers.find((u) => u.id === 'u1');
  const derivedUser = index.crmUsers.find((u) => String(u.id).startsWith('derived_'));
  assert.ok(regUser);
  assert.ok(derivedUser);
  assert.equal(derivedUser.isDerived, true);
  assert.equal(index.userMetricsMap.get('u1')?.reservas, 1);
  assert.equal(index.userMetricsMap.get('u1')?.juegos, 1);
  assert.equal(index.userMetricsMap.get(String(derivedUser.id))?.juegos, 1);
});

test('Escenario 5: Apertura de UserDetailModal sobre derivado resuelve ficha por ID o teléfono puntual sin descargar /users completo', async () => {
  resetAllStores();

  const { adapter, counters } = createFakeClientAdapter([
    { id: 'reg_77', complexId: 'cpx_ud', name: 'Carlos Ruiz', phone: '1166667777', email: 'carlos@test.com', city: 'CABA', status: 'activo' },
    { id: 'reg_88', complexId: 'cpx_ud', name: 'Sofía Méndez', phone: '1177778888', email: 'sofia@test.com', status: 'activo' },
  ]);

  // Sin haber visitado Usuarios, queryPageCalls debe permanecer en 0
  const byId = await fetchClientById({ complexId: 'cpx_ud', clientId: 'reg_77', adapter });
  assert.equal(byId.found, true);
  assert.equal(byId.client?.city, 'CABA');
  assert.equal(counters.queryPageCalls, 0);
  assert.equal(counters.fetchByIdCalls, 1);

  // Re-apertura usa EntityStore con 0 lecturas extra
  const byIdCached = await fetchClientById({ complexId: 'cpx_ud', clientId: 'reg_77', adapter });
  assert.equal(byIdCached.fromCache, true);
  assert.equal(byIdCached.docsRead, 0);
  assert.equal(counters.fetchByIdCalls, 1);

  // Búsqueda puntual por teléfono cuando la reserva solo tiene phone
  const byPhone = await findClientByPhone({ complexId: 'cpx_ud', phone: '1177778888', adapter });
  assert.equal(byPhone.found, true);
  assert.equal(byPhone.client?.id, 'reg_88');
  assert.equal(counters.queryPageCalls, 0);
});

test('Escenario 6: Mutaciones de cliente (save, ocultar, deuda fiado) propagan eventos coherentes entre CRM, POS y Cuentas Corrientes', async () => {
  resetAllStores();

  const { adapter, mutationAdapter, counters } = createFakeClientAdapter([
    { id: 'c10', complexId: 'cpx_mut', name: 'Diego', email: 'diego@test.com', phone: '1122223333', debt: 0, status: 'activo' },
  ]);

  // Carga inicial compartida
  await fetchFullComplexClients({ complexId: 'cpx_mut', adapter });
  const readsAfterLoad = counters.docsRead;

  const events: ClientCacheInvalidationEvent[] = [];
  const unsubInv = subscribeToClientsCacheInvalidation('cpx_mut', (ev) => {
    if (ev) events.push(ev);
  });

  // 1. Parche de deuda fiado emite isPatchOnly sin invalidar ni releer de Firestore
  const debtPatched = patchClientDebtInCache('cpx_mut', 'c10', 4200);
  assert.equal(debtPatched, true);
  assert.equal(events.at(-1)?.isPatchOnly, true);
  assert.equal(events.at(-1)?.reason, 'client_debt_updated');
  assert.equal(getCachedClientById('cpx_mut', 'c10')?.debt, 4200);
  assert.equal(isClientsScopeCompleteInMemory('cpx_mut'), true);
  assert.equal(counters.docsRead, readsAfterLoad);

  // 2. Alta de nuevo cliente actualiza cache y notifica a consumidores
  const newId = await saveClientWithAdapter(
    'cpx_mut',
    { name: 'Valeria', phone: '1188889999', debt: 0 },
    mutationAdapter
  );
  assert.equal(getCachedClientById('cpx_mut', newId)?.name, 'Valeria');
  assert.equal(events.at(-1)?.reason, 'client_created_or_reactivated');

  // 3. Ocultamiento no destructivo marca hiddenForComplexIds e invalida consumidores
  await deleteClientNonDestructiveWithAdapter(newId, 'cpx_mut', mutationAdapter);
  assert.equal(listCachedClientsForComplex('cpx_mut').some((c) => c.id === newId), false);
  assert.equal(getHiddenClientsForComplexFromCache('cpx_mut').some((c) => c.id === newId), true);
  assert.equal(events.at(-1)?.reason, 'client_hidden');

  unsubInv();
});

test('Escenario 7: Mutaciones de catálogo (productos, stock, categorías, rubros, entidades) propagan sin particiones stale', async () => {
  resetAllStores();

  const productsStore = new Map<string, any>();
  const categoriesStore = new Map<string, any>();
  let complejoData: Record<string, any> = { name: 'Complejo Sur', inventoryCategories: ['Bebidas'] };

  const catQueryAdapter: CatalogQueryAdapter = {
    async fetchComplejoDoc(complexId) {
      return { id: complexId, ...complejoData };
    },
    async queryProductsByComplex(complexId) {
      return Array.from(productsStore.values()).filter((p) => p.complexId === complexId);
    },
    async fetchProductById(productId) {
      return productsStore.get(productId) || null;
    },
    async queryCategoriesByType({ complexId, catalogType }) {
      return Array.from(categoriesStore.values()).filter(
        (c) => c.complexId === complexId && c.catalogType === catalogType
      );
    },
    async fetchCategoryById(categoryId) {
      return categoriesStore.get(categoryId) || null;
    },
  };

  const catMutationAdapter: CatalogMutationAdapter = {
    queryAdapter: catQueryAdapter,
    getCurrentAuthUid: () => 'uid_cat',
    generateId: (prefix = 'cat') => `${prefix}_${categoriesStore.size + productsStore.size + 1}`,
    serverTimestamp: () => new Date().toISOString(),
    async setComplejoMerge(_complexId, payload) {
      complejoData = { ...complejoData, ...payload };
    },
    async updateComplejoFields(_complexId, patch) {
      complejoData = { ...complejoData, ...patch };
    },
    async fetchProductDoc(id) {
      return productsStore.get(id) || null;
    },
    async setProductDocMerge(id, payload) {
      productsStore.set(id, { ...(productsStore.get(id) || {}), ...payload, id });
    },
    async setProductDoc(id, payload) {
      productsStore.set(id, { ...(productsStore.get(id) || {}), ...payload, id });
    },
    async updateProductFields(id, patch) {
      productsStore.set(id, { ...(productsStore.get(id) || {}), ...patch, id });
    },
    async deleteProductDoc(id) {
      productsStore.delete(id);
    },
    async fetchCategoryDoc(id) {
      return categoriesStore.get(id) || null;
    },
    async setCategoryDocMerge(id, payload) {
      categoriesStore.set(id, { ...(categoriesStore.get(id) || {}), ...payload, id });
    },
    async updateCategoryFields(id, patch) {
      categoriesStore.set(id, { ...(categoriesStore.get(id) || {}), ...patch, id });
    },
    async deleteCategoryDoc(id) {
      categoriesStore.delete(id);
    },
    async setComplexCounterMerge() {},
    async commitDefaultExpenseCategoriesBatch() {},
    async checkProductHasHistoricalSales() {
      return false;
    },
    async appendInventoryMovement() {},
    async fetchComplexTimeZone() {
      return 'America/Argentina/Buenos_Aires';
    },
    getNowParts: () => ({ ymd: '2026-12-08', hhmm: '10:00' }),
  };

  const upsertEvents: Array<{ collection: string; documentId: string }> = [];
  const unsubUpsert = sharedEntityStore.onEntityUpserted((ev) => {
    if (ev.complexId === 'cpx_cat') {
      upsertEvents.push({ collection: ev.collection, documentId: ev.documentId });
    }
  });
  const catalogInvalidations: string[] = [];
  const unsubCatInv = subscribeToCatalogsCacheInvalidation('cpx_cat', (ev) => {
    if (ev?.reason) catalogInvalidations.push(ev.reason);
  });

  // Precalentamos consulta de productos para asegurar que luego las mutaciones mantienen intacta la partición completa
  await fetchCommercialProducts({ complexId: 'cpx_cat', adapter: catQueryAdapter });

  // Categoría de mostrador
  await saveInventoryCategoriesWithAdapter('cpx_cat', ['Bebidas', 'Snacks'], catMutationAdapter);
  const compCached = sharedEntityStore.getEntity<any>('cpx_cat', 'complejos', 'cpx_cat');
  assert.deepEqual(compCached?.inventoryCategories, ['Bebidas', 'Snacks']);

  // Producto + ajuste stock (sin invalidaciones destructivas ni lecturas adicionales)
  const prodId = await saveProductWithAdapter(
    'cpx_cat',
    { name: 'Gatorade', categoryId: 'Bebidas', stock: 10, salePrice: 2500, purchasePrice: 1200 },
    catMutationAdapter
  );
  const newStock = await adjustProductStockWithAdapter(
    { complexId: 'cpx_cat', productId: prodId, delta: 5, type: 'restock', typeLabel: 'Reposición' },
    catMutationAdapter
  );
  assert.equal(newStock, 15);
  assert.equal(sharedEntityStore.getEntity<any>('cpx_cat', 'products', prodId)?.stock, 15);
  const cachedProds = getCachedCommercialProducts('cpx_cat');
  assert.equal(cachedProds.find((p) => p.id === prodId)?.stock, 15);

  // Rubro de gastos y Entidad de gastos
  const rubroId = await saveExpenseCategoryWithAdapter('cpx_cat', { name: 'Mantenimiento' }, catMutationAdapter);
  const entitySaved = await saveExpenseEntityWithAdapter(
    'cpx_cat',
    { name: 'Distribuidora Norte', type: 'Empresa' },
    catMutationAdapter
  );
  assert.equal(sharedEntityStore.getEntity<any>('cpx_cat', 'categories', rubroId)?.name, 'Mantenimiento');
  assert.equal(sharedEntityStore.getEntity<any>('cpx_cat', 'categories', entitySaved.id)?.name, 'Distribuidora Norte');
  assert.equal(getCachedExpenseCategories('cpx_cat').some((c) => c.id === rubroId), true);
  assert.equal(getCachedExpenseEntities('cpx_cat').some((e) => e.id === entitySaved.id), true);

  // Todas las mutaciones propagaron al store compartido (complejos, products x2, categories x2)
  assert.ok(upsertEvents.some((e) => e.collection === 'complejos' && e.documentId === 'cpx_cat'));
  assert.ok(upsertEvents.filter((e) => e.collection === 'products' && e.documentId === prodId).length >= 2);
  assert.ok(upsertEvents.some((e) => e.collection === 'categories' && e.documentId === rubroId));
  assert.ok(upsertEvents.some((e) => e.collection === 'categories' && e.documentId === entitySaved.id));
  // Sin particiones marcadas como stale durante mutaciones coherentes; invalidación explícita sí notifica
  assert.equal(catalogInvalidations.length, 0);
  invalidateCatalogCache('cpx_cat', { reason: 'manual_refresh', collections: ['products'] });
  assert.deepEqual(catalogInvalidations, ['manual_refresh']);

  unsubUpsert();
  unsubCatInv();
});

test('Escenario 8: Cambio de complejo y cambio de sesión garantizan cero fugas entre sedes o usuarios y abortan in-flight obsoletos', async () => {
  resetAllStores();
  syncAuthenticatedSessionUid('user_a');

  const { adapter } = createFakeClientAdapter([
    { id: 'ca_1', complexId: 'cpx_alpha', name: 'Cliente Alpha', email: 'alpha@test.com', phone: '1110001000', status: 'activo' },
    { id: 'cb_1', complexId: 'cpx_beta', name: 'Cliente Beta', email: 'beta@test.com', phone: '1120002000', status: 'activo' },
  ]);

  await fetchFullComplexClients({ complexId: 'cpx_alpha', adapter });
  await fetchFullComplexClients({ complexId: 'cpx_beta', adapter });

  // Aislamiento estricto por complexId
  const alphaList = listCachedClientsForComplex('cpx_alpha');
  const betaList = listCachedClientsForComplex('cpx_beta');
  assert.deepEqual(alphaList.map((c) => c.id), ['ca_1']);
  assert.deepEqual(betaList.map((c) => c.id), ['cb_1']);
  assert.equal(getCachedClientById('cpx_alpha', 'cb_1'), null);

  // Abort de in-flight obsoleto al desmontar / cambiar complejo
  const abortCtrl = new AbortController();
  abortCtrl.abort();
  await assert.rejects(
    fetchFullComplexClients({ complexId: 'cpx_gamma', adapter, signal: abortCtrl.signal }),
    (err: any) => err?.name === 'AbortError' || err?.code === 'query-aborted'
  );

  // Cambio de sesión (logout / login con otra cuenta) limpia todos los stores compartidos
  syncAuthenticatedSessionUid('user_b');
  resetClientSessionState('account_switch');
  assert.equal(listCachedClientsForComplex('cpx_alpha').length, 0);
  assert.equal(listCachedClientsForComplex('cpx_beta').length, 0);
  assert.equal(isClientsScopeCompleteInMemory('cpx_alpha'), false);
  assert.equal(getClientsCacheStats().entityStoreCount, 0);
});
