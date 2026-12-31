import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { createRequire } from 'node:module';
import ts from 'typescript';

const ROOT_DIR = path.resolve(import.meta.dirname, '..');
const FIRESTORE_SYNC_PATH = path.join(ROOT_DIR, 'src', 'lib', 'firestoreSync.ts');
const INDEXES_PATH = path.join(ROOT_DIR, 'firestore.indexes.json');

interface MockDoc {
  id: string;
  _data: Record<string, any>;
  data: () => Record<string, any>;
}

function makeDoc(id: string, data: Record<string, any>): MockDoc {
  return {
    id,
    _data: data,
    data: () => data,
  };
}

function parseSortableMs(val: any): number | null {
  if (val === undefined || val === null || val === '') return null;
  if (typeof val === 'number') return val;
  if (typeof val?.toMillis === 'function') return val.toMillis();
  const parsed = Date.parse(String(val));
  return Number.isFinite(parsed) ? parsed : null;
}

function executeQuery(docs: MockDoc[], q: any): MockDoc[] {
  let result = docs.filter((d) => {
    const data = d.data();
    return q.wheres.every((w: any) => w.op === '==' && data[w.field] === w.value);
  });

  if (q.orderBy) {
    // Emula la semántica real de Firestore: orderBy(createdAt) omite docs sin ese campo.
    const field = q.orderBy.field;
    const dir = q.orderBy.dir === 'asc' ? 1 : -1;
    result = result.filter((d) => d.data()[field] !== undefined && d.data()[field] !== null);
    result.sort((a, b) => {
      const tA = parseSortableMs(a.data()[field]) ?? 0;
      const tB = parseSortableMs(b.data()[field]) ?? 0;
      if (tA !== tB) return (tA - tB) * dir;
      return b.id.localeCompare(a.id);
    });
  }

  if (q.startAfter) {
    const cursorId = q.startAfter.cursor?.id;
    const idx = result.findIndex((d) => d.id === cursorId);
    result = idx >= 0 ? result.slice(idx + 1) : [];
  }

  if (typeof q.limit === 'number') {
    result = result.slice(0, q.limit);
  }

  return result;
}

function createMockFirestoreEnv(initialDocs: MockDoc[]) {
  let docs = [...initialDocs];
  const capturedQueries: any[] = [];
  const activeListeners: Array<{ q: any; onNext: (snap: any) => void; active: boolean }> = [];

  const emitAll = () => {
    for (const l of activeListeners) {
      if (!l.active) continue;
      const matched = executeQuery(docs, l.q);
      l.onNext({
        docs: matched,
        empty: matched.length === 0,
        forEach: (cb: (d: any) => void) => matched.forEach(cb),
      });
    }
  };

  const firestoreMocks = {
    collection: (_db: any, name: string) => ({ name }),
    doc: (_db: any, ...segs: string[]) => ({ path: segs.join('/'), id: segs[segs.length - 1] }),
    where: (field: string, op: string, value: any) => ({ kind: 'where', field, op, value }),
    orderBy: (field: string, dir = 'asc') => ({ kind: 'orderBy', field, dir }),
    limit: (value: number) => ({ kind: 'limit', value }),
    startAfter: (cursor: any) => ({ kind: 'startAfter', cursor }),
    documentId: () => '__name__',
    query: (col: { name: string }, ...constraints: any[]) => {
      const q: any = { collection: col.name, wheres: [], orderBy: null, limit: null, startAfter: null };
      for (const c of constraints) {
        if (!c) continue;
        if (c.kind === 'where') q.wheres.push(c);
        else if (c.kind === 'orderBy') q.orderBy = c;
        else if (c.kind === 'limit') q.limit = c.value;
        else if (c.kind === 'startAfter') q.startAfter = c;
      }
      capturedQueries.push(q);
      return q;
    },
    onSnapshot: (q: any, onNext: (snap: any) => void) => {
      const listener = { q, onNext, active: true };
      activeListeners.push(listener);
      const matched = executeQuery(docs, q);
      onNext({
        docs: matched,
        empty: matched.length === 0,
        forEach: (cb: (d: any) => void) => matched.forEach(cb),
      });
      return () => {
        listener.active = false;
      };
    },
    getDoc: async () => ({ exists: () => false, data: () => undefined }),
    getDocs: async (q: any) => {
      const matched = executeQuery(docs, q);
      return {
        docs: matched,
        empty: matched.length === 0,
        forEach: (cb: (d: any) => void) => matched.forEach(cb),
      };
    },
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

  const tsSource = fs
    .readFileSync(FIRESTORE_SYNC_PATH, 'utf8')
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

  const fn = vm.runInThisContext(
    `(function(exports, require, module, __filename, __dirname) { ${transpiled.outputText}\n})`,
    { filename: FIRESTORE_SYNC_PATH }
  );
  fn(mod.exports, customRequire, mod, FIRESTORE_SYNC_PATH, path.dirname(FIRESTORE_SYNC_PATH));

  return {
    firestoreSync: mod.exports,
    capturedQueries,
    pushDoc: (doc: MockDoc) => {
      docs = [doc, ...docs];
      emitAll();
    },
    upsertDoc: (doc: MockDoc) => {
      docs = [doc, ...docs.filter((d) => d.id !== doc.id)];
      emitAll();
    },
  };
}

function buildSequentialDocs(count: number, complexId = 'comp_1', productId = 'prod_1'): MockDoc[] {
  const baseMs = Date.parse('2026-10-01T00:00:00Z');
  return Array.from({ length: count }, (_, idx) => {
    const num = idx + 1;
    const iso = new Date(baseMs + num * 60_000).toISOString();
    return makeDoc(`mov_${String(num).padStart(3, '0')}`, {
      complexId,
      productId,
      type: num % 2 === 0 ? 'sale' : 'restock',
      quantity: num % 2 === 0 ? -1 : 2,
      resultingStock: 100 + num,
      date: iso.slice(0, 10),
      time: iso.slice(11, 16),
      createdAt: iso,
    });
  });
}

test('Intervención 2A — Límite, paginación y merge de movimientos de producto', async (t) => {
  await t.test('1. La consulta inicial nunca supera los 20 documentos y aplica orderBy(createdAt desc)', () => {
    const docs = buildSequentialDocs(120);
    const env = createMockFirestoreEnv(docs);

    let received: any[] = [];
    let meta: any = null;
    const unsub = env.firestoreSync.subscribeToProductMovements(
      'comp_1',
      'prod_1',
      (movs: any[]) => {
        received = movs;
      },
      {
        onMeta: (m: any) => {
          meta = m;
        },
      }
    );
    unsub();

    assert.equal(env.capturedQueries.length, 1);
    assert.equal(env.capturedQueries[0].collection, 'inventory_movements');
    assert.equal(env.capturedQueries[0].orderBy.field, 'createdAt');
    assert.equal(env.capturedQueries[0].orderBy.dir, 'desc');
    assert.equal(env.capturedQueries[0].limit, 20);
    assert.equal(received.length, 20);
    assert.equal(received[0].id, 'mov_120');
    assert.equal(received[19].id, 'mov_101');
    assert.equal(meta.hasMore, true);
    assert.equal(meta.docsRead, 20);
    assert.equal(meta.lastCursor.id, 'mov_101');

    // Opciones configurables mayores a 20 deben limitarse estrictamente a 20
    let clampedReceived: any[] = [];
    const unsubClamped = env.firestoreSync.subscribeToProductMovements(
      'comp_1',
      'prod_1',
      (movs: any[]) => {
        clampedReceived = movs;
      },
      { pageSize: 50 }
    );
    unsubClamped();
    assert.equal(env.capturedQueries[1].limit, 20);
    assert.equal(clampedReceived.length, 20);
  });

  await t.test('2 & 3. Segunda y tercera página usan startAfter con límite 20 y conservan orden descendente', async () => {
    const docs = buildSequentialDocs(50);
    const env = createMockFirestoreEnv(docs);

    let live: any[] = [];
    let meta: any = null;
    const unsub = env.firestoreSync.subscribeToProductMovements(
      'comp_1',
      'prod_1',
      (movs: any[]) => {
        live = movs;
      },
      { onMeta: (m: any) => { meta = m; } }
    );

    const page2 = await env.firestoreSync.fetchProductMovementsPage({
      complexId: 'comp_1',
      productId: 'prod_1',
      cursor: meta.lastCursor,
      pageSize: 100, // Debe recortarse a 20
    });
    assert.equal(env.capturedQueries[1].startAfter.cursor.id, 'mov_031');
    assert.equal(env.capturedQueries[1].limit, 20);
    assert.equal(page2.movements.length, 20);
    assert.equal(page2.movements[0].id, 'mov_030');
    assert.equal(page2.movements[19].id, 'mov_011');
    assert.equal(page2.hasMore, true);

    const page3 = await env.firestoreSync.fetchProductMovementsPage({
      complexId: 'comp_1',
      productId: 'prod_1',
      cursor: page2.lastCursor,
    });
    assert.equal(env.capturedQueries[2].limit, 20);
    assert.equal(page3.movements.length, 10);
    assert.equal(page3.movements[0].id, 'mov_010');
    assert.equal(page3.movements[9].id, 'mov_001');
    assert.equal(page3.hasMore, false);

    const combined = env.firestoreSync.mergeProductMovements({
      complexId: 'comp_1',
      productId: 'prod_1',
      liveMovements: live,
      olderMovements: [...page2.movements, ...page3.movements],
    });
    assert.equal(combined.length, 50);
    assert.equal(combined[0].id, 'mov_050');
    assert.equal(combined[49].id, 'mov_001');
    unsub();
  });

  await t.test('4, 5 & 6. Movimiento nuevo en vivo + carga concurrente de página: sin duplicados ni pérdidas', async () => {
    const docs = buildSequentialDocs(35);
    const env = createMockFirestoreEnv(docs);

    let live: any[] = [];
    let older: any[] = [];
    let meta: any = null;
    let isLoadingPage = false;

    const unsub = env.firestoreSync.subscribeToProductMovements(
      'comp_1',
      'prod_1',
      (movs: any[]) => {
        if (older.length > 0 || isLoadingPage) {
          const evicted = env.firestoreSync.collectEvictedLiveTail({
            complexId: 'comp_1',
            previousLive: live,
            nextLive: movs,
          });
          if (evicted.length > 0) {
            older = env.firestoreSync.mergeProductMovements({
              complexId: 'comp_1',
              productId: 'prod_1',
              liveMovements: evicted,
              olderMovements: older,
            });
          }
        }
        live = movs;
      },
      { onMeta: (m: any) => { meta = m; } }
    );

    const cursorPage1 = meta.lastCursor; // mov_016

    // Disparamos un movimiento nuevo ANTES de que termine la carga de página 2
    isLoadingPage = true;
    const page2Promise = env.firestoreSync.fetchProductMovementsPage({
      complexId: 'comp_1',
      productId: 'prod_1',
      cursor: cursorPage1,
    });

    env.pushDoc(
      makeDoc('mov_036', {
        complexId: 'comp_1',
        productId: 'prod_1',
        type: 'sale',
        quantity: -3,
        resultingStock: 132,
        date: '2026-10-01',
        time: '02:00',
        createdAt: '2026-10-01T02:00:00.000Z',
      })
    );

    // También actualizamos un documento que ya estaba en la ventana viva
    env.upsertDoc(
      makeDoc('mov_035', {
        complexId: 'comp_1',
        productId: 'prod_1',
        type: 'sale',
        quantity: -1,
        resultingStock: 135,
        notes: 'Actualizado en vivo',
        date: '2026-10-01',
        time: '00:35',
        createdAt: '2026-10-01T00:35:00.000Z',
      })
    );

    const page2 = await page2Promise;
    isLoadingPage = false;

    // Simula solapamiento explícito con el último doc de la ventana viva actual (mov_017)
    older = env.firestoreSync.mergeProductMovements({
      complexId: 'comp_1',
      productId: 'prod_1',
      liveMovements: [...page2.movements, live[live.length - 1]],
      olderMovements: older,
    });

    const merged = env.firestoreSync.mergeProductMovements({
      complexId: 'comp_1',
      productId: 'prod_1',
      liveMovements: live,
      olderMovements: older,
    });

    const ids = merged.map((m: any) => m.id);
    assert.equal(new Set(ids).size, ids.length, 'No debe haber duplicados');
    assert.equal(merged.length, 36, 'No debe perderse mov_036, mov_016 ni ninguno de página 2');
    assert.ok(ids.includes('mov_016'), 'mov_016 desplazado de la ventana viva debe conservarse');
    assert.equal(merged[0].id, 'mov_036');
    assert.equal(merged[1].id, 'mov_035');
    assert.equal(merged[1].notes, 'Actualizado en vivo', 'El listener en vivo debe prevalecer');
    assert.equal(merged[merged.length - 1].id, 'mov_001');

    // Verifica que un documento eliminado dentro de la ventana viva NO sea retenido como evicted tail
    const withoutTop = live.filter((m: any) => m.id !== 'mov_030');
    const evictedOnDelete = env.firestoreSync.collectEvictedLiveTail({
      complexId: 'comp_1',
      previousLive: live,
      nextLive: [...withoutTop, page2.movements[0]],
    });
    assert.equal(
      evictedOnDelete.some((m: any) => m.id === 'mov_030'),
      false,
      'Un borrado dentro de la ventana viva no debe resucitarse como tail desplazado'
    );
    unsub();
  });

  await t.test('7. Aislamiento estricto por complexId y productId (listener, paginación y merge)', async () => {
    const docs = [
      ...buildSequentialDocs(3, 'comp_a', 'prod_1'),
      ...buildSequentialDocs(3, 'comp_b', 'prod_1'),
      ...buildSequentialDocs(3, 'comp_a', 'prod_2'),
    ];
    const env = createMockFirestoreEnv(docs);

    let receivedA: any[] = [];
    const unsub = env.firestoreSync.subscribeToProductMovements('comp_a', 'prod_1', (movs: any[]) => {
      receivedA = movs;
    });
    assert.equal(receivedA.length, 3);
    assert.ok(receivedA.every((m) => m.complexId === 'comp_a' && m.productId === 'prod_1'));
    unsub();

    // mergeProductMovements descarta cualquier registro ajeno
    const merged = env.firestoreSync.mergeProductMovements({
      complexId: 'comp_a',
      productId: 'prod_1',
      liveMovements: [
        { id: 'ok_1', complexId: 'comp_a', productId: 'prod_1', createdAt: '2026-10-02T10:00:00Z' },
        { id: 'evil_comp', complexId: 'comp_b', productId: 'prod_1', createdAt: '2026-10-03T10:00:00Z' },
        { id: 'evil_prod', complexId: 'comp_a', productId: 'prod_2', createdAt: '2026-10-03T10:00:00Z' },
      ],
      olderMovements: [],
    });
    assert.deepEqual(merged.map((m: any) => m.id), ['ok_1']);

    // fetchProductMovementsPage sin cursor devuelve vacío sin consultar Firestore
    const beforeCount = env.capturedQueries.length;
    const emptyPage = await env.firestoreSync.fetchProductMovementsPage({
      complexId: 'comp_a',
      productId: 'prod_1',
      cursor: null,
    });
    assert.deepEqual(emptyPage, { movements: [], lastCursor: null, hasMore: false, docsRead: 0 });
    assert.equal(env.capturedQueries.length, beforeCount);
  });

  await t.test('8. Documentos legacy sin createdAt: orderBy(createdAt) los excluye y merge no inventa fechas', () => {
    const legacyDoc = makeDoc('mov_legacy', {
      complexId: 'comp_1',
      productId: 'prod_1',
      type: 'restock',
      quantity: 5,
      resultingStock: 5,
      date: '2025-05-01',
      time: '10:00',
      // Sin createdAt
    });
    const recentDoc = makeDoc('mov_recent', {
      complexId: 'comp_1',
      productId: 'prod_1',
      type: 'sale',
      quantity: -1,
      resultingStock: 4,
      date: '2026-10-01',
      time: '12:00',
      createdAt: '2026-10-01T12:00:00Z',
    });

    const env = createMockFirestoreEnv([legacyDoc, recentDoc]);
    let received: any[] = [];
    const unsub = env.firestoreSync.subscribeToProductMovements('comp_1', 'prod_1', (movs: any[]) => {
      received = movs;
    });
    unsub();

    // Comportamiento real de Firestore con orderBy('createdAt', 'desc')
    assert.deepEqual(received.map((m) => m.id), ['mov_recent']);

    // Si un doc legacy entra al merge, NO se le inventa createdAt y se ordena por date/time
    const merged = env.firestoreSync.mergeProductMovements({
      complexId: 'comp_1',
      productId: 'prod_1',
      liveMovements: [received[0]],
      olderMovements: [{ id: 'mov_legacy', complexId: 'comp_1', productId: 'prod_1', date: '2025-05-01', time: '10:00', createdAt: undefined }],
    });
    assert.deepEqual(merged.map((m: any) => m.id), ['mov_recent', 'mov_legacy']);
    assert.equal(merged[1].createdAt, undefined);
  });

  await t.test('9. firestore.indexes.json declara el índice compuesto exacto para inventory_movements', () => {
    const indexesJson = JSON.parse(fs.readFileSync(INDEXES_PATH, 'utf8'));
    const match = (indexesJson.indexes || []).find(
      (idx: any) =>
        idx.collectionGroup === 'inventory_movements' &&
        idx.queryScope === 'COLLECTION' &&
        Array.isArray(idx.fields) &&
        idx.fields.length === 3 &&
        idx.fields[0].fieldPath === 'complexId' &&
        idx.fields[0].order === 'ASCENDING' &&
        idx.fields[1].fieldPath === 'productId' &&
        idx.fields[1].order === 'ASCENDING' &&
        idx.fields[2].fieldPath === 'createdAt' &&
        idx.fields[2].order === 'DESCENDING'
    );
    assert.ok(match, 'Debe existir el índice (complexId ASC, productId ASC, createdAt DESC) en inventory_movements');
  });

  await t.test('10. Guardas de concurrencia/UI en Mostrador y createdAt: serverTimestamp() en los 7 escritores', () => {
    const mostradorSrc = fs.readFileSync(
      path.join(ROOT_DIR, 'src', 'components', 'MostradorBottomSheet.tsx'),
      'utf8'
    );
    // Protección de cursor frente a onMeta durante carga o con páginas anteriores cargadas
    assert.match(
      mostradorSrc,
      /if\s*\(olderMovementsRef\.current\.length\s*===\s*0\s*&&\s*!isLoadingMoreMovementsRef\.current\)/
    );
    // Prevención sincrónica de doble clic / solicitudes simultáneas
    assert.match(
      mostradorSrc,
      /isLoadingMoreMovementsRef\.current\s*\|\|\s*isLoadingMoreMovements/
    );
    // Descarte de respuestas obsoletas por generación y producto activo
    assert.match(
      mostradorSrc,
      /requestGen\s*!==\s*movementsSubscriptionGenRef\.current\s*\|\|\s*selectedProductIdRef\.current\s*!==\s*requestProductId/
    );
    // Estados visuales de carga discreta, error con reintento y ausencia de botón manual permanente
    assert.match(mostradorSrc, /movementsLoadMoreError/);
    assert.doesNotMatch(mostradorSrc, /Cargar más movimientos/);
    assert.match(mostradorSrc, /Cargando movimientos anteriores\.\.\./);
    assert.match(mostradorSrc, /Reintentar/);
    assert.match(mostradorSrc, /ref=\{movementsSentinelRef\}/);
    assert.match(mostradorSrc, /ref=\{productDetailScrollRef\}/);
    assert.match(mostradorSrc, /root:\s*productDetailScrollRef\.current/);
    assert.match(mostradorSrc, /observer\.disconnect\(\)/);

    // Verifica que los 3 escritores en catalogMutations.ts y los 4 en financeMutations.ts incluyan createdAt: adapter.serverTimestamp()
    const catalogMutationsSrc = fs.readFileSync(
      path.join(ROOT_DIR, 'src', 'lib', 'catalogs', 'catalogMutations.ts'),
      'utf8'
    );
    const catalogWrites = [...catalogMutationsSrc.matchAll(/adapter\.appendInventoryMovement\(\{[\s\S]*?\}\);/g)];
    assert.equal(catalogWrites.length, 3, 'Deben existir exactamente 3 escritores en catalogMutations.ts');
    for (const [block] of catalogWrites) {
      assert.match(block, /createdAt:\s*adapter\.serverTimestamp\(\)/);
      assert.doesNotMatch(block, /createdAt:\s*null\b/);
    }

    const financeMutationsSrc = fs.readFileSync(
      path.join(ROOT_DIR, 'src', 'lib', 'financeQueries', 'financeMutations.ts'),
      'utf8'
    );
    const financeWrites = [
      ...financeMutationsSrc.matchAll(/t\.setNewDoc\(INVENTORY_MOVEMENTS_COLLECTION,\s*\{[\s\S]*?\n\s*\}\);/g),
    ];
    assert.equal(financeWrites.length, 4, 'Deben existir exactamente 4 escritores en financeMutations.ts');
    for (const [block] of financeWrites) {
      assert.match(block, /createdAt:\s*adapter\.serverTimestamp\(\)/);
      assert.doesNotMatch(block, /createdAt:\s*null\b/);
    }
  });

  await t.test('11. Ciclo de vida real de IntersectionObserver: disparo, no duplicación, error y limpieza', () => {
    const mostradorPath = path.join(ROOT_DIR, 'src', 'components', 'MostradorBottomSheet.tsx');
    const mostradorSrc = fs.readFileSync(mostradorPath, 'utf8');
    const effectMatch = mostradorSrc.match(
      /(\/\/ Scroll infinito para cargar páginas anteriores[\s\S]*?productMovements\.length,\s*\]\);)/
    );
    assert.ok(effectMatch, 'Debe encontrarse el useEffect de scroll infinito en MostradorBottomSheet.tsx');

    const transpiled = ts.transpileModule(effectMatch[1], {
      compilerOptions: {
        module: ts.ModuleKind.CommonJS,
        target: ts.ScriptTarget.ES2022,
      },
      fileName: mostradorPath,
    });

    interface MockObserverRecord {
      callback: (entries: Array<{ isIntersecting: boolean }>) => void;
      options: any;
      observed: any[];
      disconnected: boolean;
    }

    const observers: MockObserverRecord[] = [];
    class MockIntersectionObserver {
      record: MockObserverRecord;
      constructor(
        callback: (entries: Array<{ isIntersecting: boolean }>) => void,
        options: any
      ) {
        this.record = { callback, options, observed: [], disconnected: false };
        observers.push(this.record);
      }
      observe(el: any) {
        this.record.observed.push(el);
      }
      disconnect() {
        this.record.disconnected = true;
      }
    }

    const scrollRootEl = { id: 'scroll-root' };
    const sentinelEl = { id: 'sentinel' };
    const productDetailScrollRef = { current: scrollRootEl };
    const movementsSentinelRef: { current: any } = { current: sentinelEl };
    let loadCalls = 0;
    const isLoadingMoreMovementsRef = { current: false };
    const handleLoadMoreMovementsRef = {
      current: async () => {
        if (isLoadingMoreMovementsRef.current) return;
        isLoadingMoreMovementsRef.current = true;
        loadCalls += 1;
      },
    };

    let prevDeps: any[] | null = null;
    let cleanup: (() => void) | void;

    const runEffect = vm.runInThisContext(
      `(function(state, depsHooks) {
        const {
          isOpen,
          targetId,
          selectedProduct,
          isHistoryExpanded,
          hasMoreMovements,
          movementsLoadMoreError,
          isLoadingMoreMovements,
          productMovements,
        } = state;
        const {
          useEffect,
          IntersectionObserver,
          productDetailScrollRef,
          movementsSentinelRef,
          handleLoadMoreMovementsRef,
        } = depsHooks;
        ${transpiled.outputText}
      })`
    );

    const render = (state: {
      isOpen: boolean;
      targetId: string;
      selectedProduct: { id: string } | null;
      isHistoryExpanded: boolean;
      hasMoreMovements: boolean;
      movementsLoadMoreError: string | null;
      isLoadingMoreMovements: boolean;
      productMovements: any[];
    }) => {
      const useEffect = (effect: () => void | (() => void), deps: any[]) => {
        const changed =
          !prevDeps ||
          deps.length !== prevDeps.length ||
          deps.some((d, i) => !Object.is(d, prevDeps![i]));
        if (changed) {
          if (typeof cleanup === 'function') cleanup();
          prevDeps = deps;
          cleanup = effect();
        }
      };

      runEffect(state, {
        useEffect,
        IntersectionObserver: MockIntersectionObserver,
        productDetailScrollRef,
        movementsSentinelRef,
        handleLoadMoreMovementsRef,
      });
    };

    const baseState = {
      isOpen: true,
      targetId: 'comp_1',
      selectedProduct: { id: 'prod_1' },
      isHistoryExpanded: true,
      hasMoreMovements: true,
      movementsLoadMoreError: null,
      isLoadingMoreMovements: false,
      productMovements: Array.from({ length: 20 }, (_, i) => ({ id: `m_${i}` })),
    };

    // 1) Sin hasMoreMovements o colapsado o cerrado -> no observa
    render({ ...baseState, hasMoreMovements: false });
    assert.equal(observers.length, 0);
    render({ ...baseState, isHistoryExpanded: false });
    assert.equal(observers.length, 0);
    render({ ...baseState, isOpen: false });
    assert.equal(observers.length, 0);

    // 2) Abierto, expandido y con más páginas -> observa centinela dentro del root del modal
    render(baseState);
    assert.equal(observers.length, 1);
    assert.equal(observers[0].options.root, scrollRootEl);
    assert.equal(observers[0].options.rootMargin, '0px 0px 240px 0px');
    assert.deepEqual(observers[0].observed, [sentinelEl]);
    assert.equal(observers[0].disconnected, false);

    // 3) Eventos sin intersección no disparan carga
    observers[0].callback([{ isIntersecting: false }]);
    assert.equal(loadCalls, 0);

    // 4) Múltiples eventos de intersección disparan una sola solicitud (guarda sincrónica)
    observers[0].callback([{ isIntersecting: true }]);
    observers[0].callback([{ isIntersecting: true }]);
    assert.equal(loadCalls, 1);

    // 5) Mientras carga, el observador se desconecta
    render({ ...baseState, isLoadingMoreMovements: true });
    assert.equal(observers[0].disconnected, true);
    assert.equal(observers.length, 1);

    // 6) Error detiene la observación automática (permite reintento manual sin loop)
    isLoadingMoreMovementsRef.current = false;
    render({ ...baseState, movementsLoadMoreError: 'Error de red' });
    assert.equal(observers.length, 1);

    // 7) Limpiar error y reanudar observación -> nuevo observer activo
    render({ ...baseState, movementsLoadMoreError: null });
    assert.equal(observers.length, 2);
    assert.equal(observers[1].disconnected, false);

    // 8) Cambio de producto desconecta el observer anterior y crea uno limpio
    render({ ...baseState, selectedProduct: { id: 'prod_2' } });
    assert.equal(observers[1].disconnected, true);
    assert.equal(observers.length, 3);

    // 9) Cambio de complejo o cierre o fin de páginas desconecta
    render({ ...baseState, selectedProduct: { id: 'prod_2' }, targetId: 'comp_2' });
    assert.equal(observers[2].disconnected, true);
    assert.equal(observers.length, 4);

    render({ ...baseState, selectedProduct: { id: 'prod_2' }, targetId: 'comp_2', hasMoreMovements: false });
    assert.equal(observers[3].disconnected, true);
    assert.equal(observers.length, 4);
  });
});
