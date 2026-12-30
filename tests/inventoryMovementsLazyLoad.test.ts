import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { createRequire } from 'node:module';
import ts from 'typescript';

const ROOT_DIR = path.resolve(import.meta.dirname, '..');
const MOSTRADOR_PATH = path.join(ROOT_DIR, 'src', 'components', 'MostradorBottomSheet.tsx');
const FIRESTORE_SYNC_PATH = path.join(ROOT_DIR, 'src', 'lib', 'firestoreSync.ts');

function readText(filePath: string): string {
  return fs.readFileSync(filePath, 'utf8');
}

function loadFirestoreSyncWithMockOnSnapshot(onSnapshotImpl: any): {
  firestoreSync: any;
  capturedQueries: Array<{ collection: string; wheres: Array<{ field: string; op: string; value: any }>; extras: any[] }>;
} {
  const capturedQueries: Array<{ collection: string; wheres: Array<{ field: string; op: string; value: any }>; extras: any[] }> = [];

  const firestoreMocks = {
    collection: (_db: any, name: string) => ({ name }),
    doc: (_db: any, ...segs: string[]) => ({ path: segs.join('/'), id: segs[segs.length - 1] }),
    where: (field: string, op: string, value: any) => ({ kind: 'where', field, op, value }),
    orderBy: (...args: any[]) => ({ kind: 'orderBy', args }),
    limit: (...args: any[]) => ({ kind: 'limit', args }),
    startAfter: (...args: any[]) => ({ kind: 'startAfter', args }),
    query: (col: { name: string }, ...constraints: any[]) => {
      const wheres = constraints
        .filter((c) => c && c.kind === 'where')
        .map(({ field, op, value }) => ({ field, op, value }));
      const extras = constraints.filter((c) => c && c.kind !== 'where');
      const q = { collection: col.name, wheres, extras };
      capturedQueries.push(q);
      return q;
    },
    onSnapshot: onSnapshotImpl,
    getDoc: async () => ({ exists: () => false, data: () => undefined }),
    getDocs: async () => ({ empty: true, docs: [] }),
    setDoc: async () => {},
    updateDoc: async () => {},
    deleteDoc: async () => {},
    addDoc: async () => ({ id: 'new' }),
    writeBatch: () => ({ set: () => {}, update: () => {}, delete: () => {}, commit: async () => {} }),
    runTransaction: async () => {},
    serverTimestamp: () => 'TS',
    increment: (n: number) => n,
    deleteField: () => '__DEL__',
    Timestamp: { fromDate: (d: Date) => d, now: () => new Date() },
  };

  const tsSource = readText(FIRESTORE_SYNC_PATH)
    .replace(/\(import\.meta as any\)/g, '({ env: {} })')
    .replace(/import\.meta/g, '({ env: {} })');
  const transpiled = ts.transpileModule(tsSource, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      esModuleInterop: true,
      allowSyntheticDefaultImports: true,
    },
    fileName: FIRESTORE_SYNC_PATH,
  });

  const mod = { exports: {} as any };
  const nodeRequire = createRequire(FIRESTORE_SYNC_PATH);
  const customRequire = (specifier: string) => {
    if (specifier === 'firebase/firestore') return firestoreMocks;
    if (specifier === './firebase' || specifier.endsWith('/firebase')) {
      return {
        db: { __mockDb: true },
        auth: { currentUser: null },
        app: {},
        FIRESTORE_DATABASE_ID: 'mock-db',
        OperationType: {},
      };
    }
    return nodeRequire(specifier);
  };

  const fn = vm.runInThisContext(`(function(exports, require, module, __filename, __dirname) { ${transpiled.outputText}\n})`, { filename: FIRESTORE_SYNC_PATH });
  fn(mod.exports, customRequire, mod, FIRESTORE_SYNC_PATH, path.dirname(FIRESTORE_SYNC_PATH));

  return { firestoreSync: mod.exports, capturedQueries };
}

/**
 * Extrae y ejecuta el useEffect real de movimientos de MostradorBottomSheet.tsx
 * con un harness determinista de React hooks para validar el ciclo de vida completo.
 */
function createMostradorMovementsEffectHarness(
  subscribeToProductMovements: (complexId: string, productId: string, cb: (movs: any[]) => void) => () => void
) {
  const src = readText(MOSTRADOR_PATH);
  const effectMatch = src.match(
    /(\/\/ Subscribe to movements of currently viewed product[\s\S]*?\},\s*\[isOpen,\s*targetId,\s*selectedProduct\?\.id,\s*isHistoryExpanded\]\);)/
  );
  assert.ok(effectMatch, 'Debe encontrarse el useEffect de carga diferida de movimientos en MostradorBottomSheet.tsx');

  // Asegura que isHistoryExpanded esté declarado antes del efecto (evita TDZ en runtime)
  const declIdx = src.indexOf('const [isHistoryExpanded');
  const effectIdx = src.indexOf(effectMatch[1]);
  assert.ok(declIdx >= 0 && declIdx < effectIdx, 'isHistoryExpanded debe declararse antes del useEffect de movimientos');

  const transpiled = ts.transpileModule(effectMatch[1], {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
    },
    fileName: MOSTRADOR_PATH,
  });

  const movementsSubscriptionGenRef = { current: 0 };
  const selectedProductIdRef: { current: string | null } = { current: null };
  const liveMovementsRef: { current: any[] } = { current: [] };
  const olderMovementsRef: { current: any[] } = { current: [] };
  const movementsCursorRef: { current: any | null } = { current: null };
  const isLoadingMoreMovementsRef: { current: boolean } = { current: false };
  let productMovements: any[] = [];
  let prevDeps: any[] | null = null;
  let cleanup: (() => void) | void;

  const setProductMovements = (next: any[]) => {
    productMovements = next;
  };
  const setHasMoreMovements = (_next: boolean) => {};
  const setIsLoadingMoreMovements = (_next: boolean) => {};
  const setMovementsLoadMoreError = (_next: string | null) => {};
  const mergeProductMovements = ({
    liveMovements,
    olderMovements,
  }: {
    complexId: string;
    productId: string;
    liveMovements: any[];
    olderMovements: any[];
  }) => {
    const byId = new Map<string, any>();
    for (const m of olderMovements) byId.set(String(m.id), m);
    for (const m of liveMovements) byId.set(String(m.id), m);
    return Array.from(byId.values());
  };

  const runEffect = vm.runInThisContext(
    `(function(depsState, depsHooks) {
      const { isOpen, targetId, selectedProduct, isHistoryExpanded } = depsState;
      const {
        useEffect,
        movementsSubscriptionGenRef,
        selectedProductIdRef,
        liveMovementsRef,
        olderMovementsRef,
        movementsCursorRef,
        isLoadingMoreMovementsRef,
        setProductMovements,
        setHasMoreMovements,
        setIsLoadingMoreMovements,
        setMovementsLoadMoreError,
        mergeProductMovements,
        collectEvictedLiveTail,
        subscribeToProductMovements,
      } = depsHooks;
      ${transpiled.outputText}
    })`
  );

  const render = (state: {
    isOpen: boolean;
    targetId: string;
    selectedProduct: { id: string } | null;
    isHistoryExpanded: boolean;
  }) => {
    selectedProductIdRef.current = state.selectedProduct?.id ? String(state.selectedProduct.id) : null;

    const useEffect = (effect: () => void | (() => void), deps: any[]) => {
      const changed =
        !prevDeps ||
        deps.length !== prevDeps.length ||
        deps.some((d, i) => !Object.is(d, prevDeps![i]));
      if (changed) {
        if (typeof cleanup === 'function') {
          cleanup();
        }
        prevDeps = deps;
        cleanup = effect();
      }
    };

    runEffect(state, {
      useEffect,
      movementsSubscriptionGenRef,
      selectedProductIdRef,
      liveMovementsRef,
      olderMovementsRef,
      movementsCursorRef,
      isLoadingMoreMovementsRef,
      setProductMovements,
      setHasMoreMovements,
      setIsLoadingMoreMovements,
      setMovementsLoadMoreError,
      mergeProductMovements,
      collectEvictedLiveTail: () => [],
      subscribeToProductMovements,
    });
  };

  const unmount = () => {
    if (typeof cleanup === 'function') {
      cleanup();
      cleanup = undefined;
      prevDeps = null;
    }
  };

  return {
    render,
    unmount,
    getMovements: () => productMovements,
  };
}

interface SubRecord {
  complexId: string;
  productId: string;
  unsubscribed: boolean;
  emit: (movs: any[]) => void;
}

function createMockSubscriber() {
  const subs: SubRecord[] = [];
  const subscribe = (complexId: string, productId: string, cb: (movs: any[]) => void) => {
    const rec: SubRecord = {
      complexId,
      productId,
      unsubscribed: false,
      emit: (movs) => cb(movs),
    };
    subs.push(rec);
    return () => {
      rec.unsubscribed = true;
    };
  };
  return {
    subscribe,
    subs,
    activeCount: () => subs.filter((s) => !s.unsubscribed).length,
  };
}

test('Intervención 4A — Carga diferida de inventory_movements', async (t) => {
  await t.test('1. Historial colapsado: cero suscripciones a inventory_movements', () => {
    const mock = createMockSubscriber();
    const harness = createMostradorMovementsEffectHarness(mock.subscribe);

    harness.render({
      isOpen: true,
      targetId: 'comp_1',
      selectedProduct: { id: 'prod_1' },
      isHistoryExpanded: false,
    });

    assert.equal(mock.subs.length, 0);
    assert.equal(mock.activeCount(), 0);
    assert.deepEqual(harness.getMovements(), []);
  });

  await t.test('2. Historial expandido: exactamente una suscripción', () => {
    const mock = createMockSubscriber();
    const harness = createMostradorMovementsEffectHarness(mock.subscribe);

    harness.render({
      isOpen: true,
      targetId: 'comp_1',
      selectedProduct: { id: 'prod_1' },
      isHistoryExpanded: true,
    });

    assert.equal(mock.subs.length, 1);
    assert.equal(mock.activeCount(), 1);
    assert.equal(mock.subs[0].complexId, 'comp_1');
    assert.equal(mock.subs[0].productId, 'prod_1');

    mock.subs[0].emit([{ id: 'm1', quantity: 10 }]);
    assert.deepEqual(harness.getMovements(), [{ id: 'm1', quantity: 10 }]);
  });

  await t.test('3 y 4. Colapsar cancela listener y volver a expandir crea una nueva sin duplicados', () => {
    const mock = createMockSubscriber();
    const harness = createMostradorMovementsEffectHarness(mock.subscribe);

    harness.render({
      isOpen: true,
      targetId: 'comp_1',
      selectedProduct: { id: 'prod_1' },
      isHistoryExpanded: true,
    });
    mock.subs[0].emit([{ id: 'm1' }]);
    assert.equal(mock.activeCount(), 1);
    assert.equal(harness.getMovements().length, 1);

    // Colapsar
    harness.render({
      isOpen: true,
      targetId: 'comp_1',
      selectedProduct: { id: 'prod_1' },
      isHistoryExpanded: false,
    });
    assert.equal(mock.subs[0].unsubscribed, true);
    assert.equal(mock.activeCount(), 0);
    assert.deepEqual(harness.getMovements(), []);

    // Callback tardío tras colapsar no repuebla estado
    mock.subs[0].emit([{ id: 'stale_after_collapse' }]);
    assert.deepEqual(harness.getMovements(), []);

    // Re-expandir repetidamente
    harness.render({
      isOpen: true,
      targetId: 'comp_1',
      selectedProduct: { id: 'prod_1' },
      isHistoryExpanded: true,
    });
    assert.equal(mock.subs.length, 2);
    assert.equal(mock.activeCount(), 1);
    assert.equal(mock.subs[0].unsubscribed, true);
    assert.equal(mock.subs[1].unsubscribed, false);

    // Colapsar de nuevo y volver a expandir
    harness.render({
      isOpen: true,
      targetId: 'comp_1',
      selectedProduct: { id: 'prod_1' },
      isHistoryExpanded: false,
    });
    assert.equal(mock.activeCount(), 0);

    harness.render({
      isOpen: true,
      targetId: 'comp_1',
      selectedProduct: { id: 'prod_1' },
      isHistoryExpanded: true,
    });
    assert.equal(mock.subs.length, 3);
    assert.equal(mock.activeCount(), 1);
    assert.equal(mock.subs[1].unsubscribed, true);
    assert.equal(mock.subs[2].unsubscribed, false);
  });

  await t.test('5. Cambio rápido de producto: movimientos anteriores no contaminan el nuevo', () => {
    const mock = createMockSubscriber();
    const harness = createMostradorMovementsEffectHarness(mock.subscribe);

    harness.render({
      isOpen: true,
      targetId: 'comp_1',
      selectedProduct: { id: 'prod_A' },
      isHistoryExpanded: true,
    });
    mock.subs[0].emit([{ id: 'mov_A1' }]);
    assert.deepEqual(harness.getMovements(), [{ id: 'mov_A1' }]);

    // Cambio rápido a prod_B
    harness.render({
      isOpen: true,
      targetId: 'comp_1',
      selectedProduct: { id: 'prod_B' },
      isHistoryExpanded: true,
    });
    assert.equal(mock.subs[0].unsubscribed, true);
    assert.equal(mock.activeCount(), 1);
    // Mientras prod_B no responde, no deben verse los movimientos de prod_A
    assert.deepEqual(harness.getMovements(), []);

    // Callback tardío de prod_A debe ser ignorado
    mock.subs[0].emit([{ id: 'mov_A_late' }]);
    assert.deepEqual(harness.getMovements(), []);

    // Respuesta válida de prod_B
    mock.subs[1].emit([{ id: 'mov_B1' }]);
    assert.deepEqual(harness.getMovements(), [{ id: 'mov_B1' }]);

    // Cambio rápido adicional a prod_C
    harness.render({
      isOpen: true,
      targetId: 'comp_1',
      selectedProduct: { id: 'prod_C' },
      isHistoryExpanded: true,
    });
    assert.equal(mock.subs[1].unsubscribed, true);
    assert.equal(mock.activeCount(), 1);
    mock.subs[1].emit([{ id: 'mov_B_late' }]);
    assert.deepEqual(harness.getMovements(), []);
    mock.subs[2].emit([{ id: 'mov_C1' }]);
    assert.deepEqual(harness.getMovements(), [{ id: 'mov_C1' }]);
  });

  await t.test('6 y 7. Cerrar BottomSheet cancela listener, reabrir y cambiar complejo o perder sesión funcionan correctamente', () => {
    const mock = createMockSubscriber();
    const harness = createMostradorMovementsEffectHarness(mock.subscribe);

    harness.render({
      isOpen: true,
      targetId: 'comp_1',
      selectedProduct: { id: 'prod_1' },
      isHistoryExpanded: true,
    });
    assert.equal(mock.activeCount(), 1);
    mock.subs[0].emit([{ id: 'mov_1' }]);

    // Cerrar BottomSheet
    harness.render({
      isOpen: false,
      targetId: 'comp_1',
      selectedProduct: { id: 'prod_1' },
      isHistoryExpanded: true,
    });
    assert.equal(mock.subs[0].unsubscribed, true);
    assert.equal(mock.activeCount(), 0);
    assert.deepEqual(harness.getMovements(), []);

    // Reabrir con historial colapsado: 0 suscripciones nuevas
    harness.render({
      isOpen: true,
      targetId: 'comp_1',
      selectedProduct: { id: 'prod_1' },
      isHistoryExpanded: false,
    });
    assert.equal(mock.subs.length, 1);
    assert.equal(mock.activeCount(), 0);

    // Reabrir con historial expandido: 1 suscripción activa
    harness.render({
      isOpen: true,
      targetId: 'comp_1',
      selectedProduct: { id: 'prod_1' },
      isHistoryExpanded: true,
    });
    assert.equal(mock.subs.length, 2);
    assert.equal(mock.activeCount(), 1);

    // Cambio de complejo: cancela listener de comp_1
    harness.render({
      isOpen: true,
      targetId: 'comp_2',
      selectedProduct: { id: 'prod_1' },
      isHistoryExpanded: true,
    });
    assert.equal(mock.subs[1].unsubscribed, true);
    assert.equal(mock.subs[2].complexId, 'comp_2');
    assert.equal(mock.activeCount(), 1);

    // Pérdida de sesión (targetId vacío)
    harness.render({
      isOpen: true,
      targetId: '',
      selectedProduct: { id: 'prod_1' },
      isHistoryExpanded: true,
    });
    assert.equal(mock.subs[2].unsubscribed, true);
    assert.equal(mock.activeCount(), 0);
    assert.deepEqual(harness.getMovements(), []);
  });

  await t.test('8. Query de subscribeToProductMovements aplica orderBy(createdAt desc) + limit(20) y conserva orden temporal descendente', () => {
    const docs = [
      { id: 'm_old', data: () => ({ complexId: 'comp_1', productId: 'prod_1', quantity: 2, type: 'restock', createdAt: '2026-10-01T09:00:00Z' }) },
      { id: 'm_new', data: () => ({ complexId: 'comp_1', productId: 'prod_1', quantity: -1, type: 'sale', createdAt: '2026-10-03T15:30:00Z' }) },
      { id: 'm_mid', data: () => ({ complexId: 'comp_1', productId: 'prod_1', quantity: 5, type: 'restock', createdAt: '2026-10-02T12:00:00Z' }) },
      { id: 'm_other_prod', data: () => ({ complexId: 'comp_1', productId: 'prod_2', quantity: 99, type: 'sale', createdAt: '2026-10-04T12:00:00Z' }) },
      { id: 'm_other_comp', data: () => ({ complexId: 'comp_2', productId: 'prod_1', quantity: 88, type: 'sale', createdAt: '2026-10-05T12:00:00Z' }) },
    ];

    const { firestoreSync, capturedQueries } = loadFirestoreSyncWithMockOnSnapshot(
      (q: any, onNext: (snap: any) => void) => {
        const filtered = docs.filter((d) => {
          const data = d.data();
          return q.wheres.every((w: any) => w.op === '==' && (data as any)[w.field] === w.value);
        });
        onNext({ docs: filtered, forEach: (cb: any) => filtered.forEach(cb) });
        return () => {};
      }
    );

    let received: any[] = [];
    const unsub = firestoreSync.subscribeToProductMovements('comp_1', 'prod_1', (movs: any[]) => {
      received = movs;
    });
    unsub();

    assert.equal(capturedQueries.length, 1);
    assert.equal(capturedQueries[0].collection, 'inventory_movements');
    assert.deepEqual(capturedQueries[0].wheres, [
      { field: 'complexId', op: '==', value: 'comp_1' },
      { field: 'productId', op: '==', value: 'prod_1' },
    ]);
    assert.deepEqual(capturedQueries[0].extras, [
      { kind: 'orderBy', args: ['createdAt', 'desc'] },
      { kind: 'limit', args: [20] },
    ]);
    assert.deepEqual(
      received.map((m) => m.id),
      ['m_new', 'm_mid', 'm_old']
    );
  });

  await t.test('9. No se altera la lógica de stock, ajustes ni checkProductHasHistoricalSales', () => {
    const mostradorSrc = readText(MOSTRADOR_PATH);
    const firestoreSyncSrc = readText(FIRESTORE_SYNC_PATH);
    const financeQueriesPath = path.join(ROOT_DIR, 'src', 'lib', 'financeQueries', 'financeQueries.ts');
    const financeQueriesSrc = readText(financeQueriesPath);

    assert.match(mostradorSrc, /subscribeToProducts\(targetId,/);
    assert.match(mostradorSrc, /adjustProductStockInFirestore/);
    assert.match(
      financeQueriesSrc,
      /export async function checkProductHasHistoricalSalesWithCache\s*\(/
    );
    assert.match(
      firestoreSyncSrc,
      /checkProductHasHistoricalSales:\s*async\s*\(\{\s*complexId,\s*productId\s*\}\)\s*=>\s*checkProductHasHistoricalSalesWithCache\(\{/
    );
    assert.match(
      firestoreSyncSrc,
      /queryInventoryMovementsFallback:\s*async\s*\(\)\s*=>/
    );
    assert.doesNotMatch(mostradorSrc, /setSelectedProduct\(null\)[\s\S]{0,60}isHistoryExpanded/);
  });
});
