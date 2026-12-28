import test from 'node:test';
import assert from 'node:assert/strict';
import {
  resetSharedDataStoresForTests,
} from '../src/shared/data';
import {
  resetFinanceQueryStateForTests,
  type FinanceQueryAdapter,
} from '../src/lib/financeQueries';
import {
  MAX_IN_QUERY_VALUES,
  extractPlayerFinanceQueryKeys,
  fetchPlayerCommercialFinanceData,
  fetchPlayerFinanceKeyDelta,
  resetUserDetailFinanceCacheForTests,
} from '../src/lib/userDetailFinanceQueries';

class FakeTimestamp {
  constructor(private readonly ms: number) {}
  toMillis() {
    return this.ms;
  }
  toDate() {
    return new Date(this.ms);
  }
}

interface MockConstraint {
  type: 'where' | 'orderBy' | 'limit' | 'startAfter';
  field?: string;
  op?: string;
  value?: unknown;
  direction?: 'asc' | 'desc';
}

interface RecordedQuery {
  collection: string;
  constraints: MockConstraint[];
  docsReturned: number;
}

function createInGroupingMockAdapter(seed: {
  operations?: Array<{ id: string; data: Record<string, any> }>;
  transactions?: Array<{ id: string; data: Record<string, any> }>;
}) {
  const collections: Record<string, Map<string, Record<string, any>>> = {
    operations: new Map((seed.operations ?? []).map((d) => [d.id, { ...d.data }])),
    transactions: new Map((seed.transactions ?? []).map((d) => [d.id, { ...d.data }])),
    financial_movements: new Map(),
  };
  const queries: RecordedQuery[] = [];

  const makeDocSnap = (colName: string, id: string, data: Record<string, any>) => ({
    id,
    exists: () => true,
    data: () => ({ ...data }),
    ref: { id, path: `${colName}/${id}` },
  });

  const adapter: FinanceQueryAdapter = {
    db: {} as any,
    collection: (_db: any, name: string) => ({ name }) as any,
    doc: (_db: any, colName: string, id: string) => ({ colName, id }) as any,
    where: (field: string, op: string, value: unknown) =>
      ({ type: 'where', field, op, value }) as any,
    orderBy: (field: string, direction: 'asc' | 'desc' = 'asc') =>
      ({ type: 'orderBy', field, direction }) as any,
    limit: (limitCount: number) => ({ type: 'limit', limitCount }) as any,
    startAfter: () => ({ type: 'startAfter' }) as any,
    query: (col: any, ...constraints: any[]) => ({ col, constraints }) as any,
    getDocs: async (q: any) => {
      const colName = String(q?.col?.name || '');
      const constraints: MockConstraint[] = q?.constraints ?? [];
      const store = collections[colName] ?? new Map();
      let rows = Array.from(store.entries()).map(([id, data]) => ({ id, data: { ...data } }));

      for (const c of constraints) {
        if (c.type !== 'where' || !c.field) continue;
        if (c.op === 'in') {
          assert.ok(Array.isArray(c.value), 'in debe recibir un array');
          assert.ok(
            c.value.length >= 2 && c.value.length <= MAX_IN_QUERY_VALUES,
            `in debe tener entre 2 y ${MAX_IN_QUERY_VALUES} valores, recibió ${c.value.length}`
          );
        }
        rows = rows.filter((row) => {
          const val = row.data[c.field!];
          if (c.op === '==') return val === c.value;
          if (c.op === 'in' && Array.isArray(c.value)) return c.value.includes(val);
          if (c.op === '>') return typeof val === 'number' && typeof c.value === 'number' && val > c.value;
          return false;
        });
      }

      queries.push({ collection: colName, constraints, docsReturned: rows.length });
      return {
        docs: rows.map((r) => makeDocSnap(colName, r.id, r.data)),
      } as any;
    },
    getDoc: async (ref: any) => {
      const store = collections[ref.colName] ?? new Map();
      const data = store.get(ref.id);
      return {
        id: ref.id,
        exists: () => data !== undefined,
        data: () => (data ? { ...data } : undefined),
      } as any;
    },
    onSnapshot: () => () => {},
    timestampFromMillis: (ms: number) => new FakeTimestamp(ms) as any,
  };

  return { adapter, queries };
}

function resetAll() {
  resetSharedDataStoresForTests();
  resetUserDetailFinanceCacheForTests();
  resetFinanceQueryStateForTests();
}

/** Referencia funcional equivalente al comportamiento individual '==' previo a 6B. */
function runEqualityReference(
  seed: {
    operations: Array<{ id: string; data: Record<string, any> }>;
    transactions: Array<{ id: string; data: Record<string, any> }>;
  },
  complexId: string,
  candidateIds: string[],
  candidatePhones: string[]
) {
  const ops = new Map<string, Record<string, any>>();
  const txs = new Map<string, Record<string, any>>();
  const idSet = new Set(candidateIds);
  const phoneSet = new Set(candidatePhones);

  for (const row of seed.operations) {
    if (row.data.complexId !== complexId) continue;
    if (
      idSet.has(row.data.userId) ||
      idSet.has(row.data.clientId) ||
      phoneSet.has(row.data.userPhone) ||
      phoneSet.has(row.data.clientPhone)
    ) {
      ops.set(row.id, { id: row.id, ...row.data });
    }
  }
  for (const row of seed.transactions) {
    if (row.data.complexId !== complexId) continue;
    if (idSet.has(row.data.userId) || phoneSet.has(row.data.userPhone)) {
      txs.set(row.id, { id: row.id, ...row.data });
    }
  }

  return {
    opsIds: Array.from(ops.keys()).sort(),
    txIds: Array.from(txs.keys()).sort(),
    totalDebt: Array.from(ops.values()).reduce((s, o) => s + Number(o.amountPending || 0), 0),
  };
}

test('Intervención 6B — Agrupación mediante in (MAX_IN_QUERY_VALUES = 10)', async (t) => {
  t.after(() => resetAll());

  await t.test('A. Equivalencia exacta entre consultas individuales == y consultas agrupadas in', async () => {
    resetAll();
    assert.equal(MAX_IN_QUERY_VALUES, 10);

    const player = {
      id: 'u_main',
      canonicalId: 'canon_1',
      historicalIds: ['hist_1', 'hist_1'], // duplicado intencional
      phone: '1155550001',
    };
    const extraPhones = ['11-5555-0001', '1166669999']; // literal atípico + teléfono nuevo
    const keys = extractPlayerFinanceQueryKeys(player, extraPhones, { countryCode: 'AR' });

    const seed = {
      operations: [
        // Coincidencia simultánea por userId, clientId, userPhone y clientPhone
        {
          id: 'op_multi',
          data: {
            complexId: 'c1',
            userId: 'u_main',
            clientId: 'canon_1',
            userPhone: '1155550001',
            clientPhone: '+5491155550001',
            amountPending: 1200,
          },
        },
        // Solo clientId histórico
        { id: 'op_hist_client', data: { complexId: 'c1', userId: '', clientId: 'hist_1', amountPending: 0 } },
        // Saldada sin IDs, solo teléfono atípico literal (6A.1)
        { id: 'op_atyp_settled', data: { complexId: 'c1', userId: '', clientId: '', userPhone: '11-5555-0001', amountPending: 0 } },
        // Solo clientPhone de teléfono nuevo
        { id: 'op_new_phone', data: { complexId: 'c1', userId: '', clientId: '', clientPhone: '1166669999', amountPending: 800 } },
        // Otro complejo (no debe incluirse jamás)
        { id: 'op_other_complex', data: { complexId: 'c2', userId: 'u_main', userPhone: '11-5555-0001', amountPending: 9999 } },
      ],
      transactions: [
        { id: 'tx_uid', data: { complexId: 'c1', userId: 'canon_1', paymentStatus: 'paid', debtAmount: 0 } },
        { id: 'tx_atyp', data: { complexId: 'c1', userId: '', userPhone: '11-5555-0001', paymentStatus: 'paid', debtAmount: 0 } },
        { id: 'tx_other_complex', data: { complexId: 'c2', userId: 'u_main', paymentStatus: 'paid', debtAmount: 0 } },
      ],
    };

    const ref = runEqualityReference(seed, 'c1', keys.candidateIds, keys.candidatePhones);
    const mock = createInGroupingMockAdapter(seed);

    const res = await fetchPlayerCommercialFinanceData({
      complexId: 'c1',
      countryCode: 'AR',
      player,
      extraPhones,
      includePendingDebts: false,
      adapter: mock.adapter,
    });

    // 3 IDs (1 bloque -> 3 queries) + 8 teléfonos (1 bloque -> 3 queries) = 6 queries totales
    assert.equal(res.queriesExecuted, 6);
    assert.equal(mock.queries.length, 6);

    // Todas las queries conservan complexId == 'c1'
    for (const q of mock.queries) {
      assert.ok(
        q.constraints.some((c) => c.field === 'complexId' && c.op === '==' && c.value === 'c1'),
        'Toda consulta agrupada debe filtrar complexId == c1'
      );
    }

    // Verifica las 6 familias independientes
    const families = mock.queries
      .map((q) => {
        const keyCond = q.constraints.find((c) => c.field !== 'complexId');
        return `${q.collection}.${keyCond?.field}`;
      })
      .sort();
    assert.deepEqual(families, [
      'operations.clientId',
      'operations.clientPhone',
      'operations.userId',
      'operations.userPhone',
      'transactions.userId',
      'transactions.userPhone',
    ]);

    // Paridad exacta de documentos, deuda total y hasDebt
    const actualOpsIds = res.operations.map((o) => o.id).sort();
    const actualTxIds = res.legacyTransactions.map((tx) => tx.id).sort();
    const actualDebt = res.operations.reduce((s, o) => s + Number(o.amountPending || 0), 0);
    assert.deepEqual(actualOpsIds, ref.opsIds);
    assert.deepEqual(actualTxIds, ref.txIds);
    assert.equal(actualDebt, ref.totalDebt);
    assert.equal(actualDebt > 0, ref.totalDebt > 0);
  });

  await t.test('B. Chunking determinístico con 1, 2, 8, 10, 11, 12 y 35 valores (límite estricto 10)', async () => {
    const cases = [1, 2, 8, 10, 11, 12, 35];

    for (const count of cases) {
      resetAll();
      const ids = Array.from({ length: count }, (_, i) => `id_${String(i).padStart(2, '0')}`);
      // Insertar un duplicado y un string vacío para confirmar deduplicación y filtrado
      const noisyIds = [...ids, ids[0], '', '   '];
      const seed = {
        operations: ids.map((id, idx) => ({
          id: `op_${id}`,
          data: {
            complexId: 'c1',
            userId: idx % 2 === 0 ? id : '',
            clientId: idx % 2 === 1 ? id : '',
            amountPending: 10,
          },
        })),
        transactions: ids.map((id) => ({
          id: `tx_${id}`,
          data: { complexId: 'c1', userId: id, paymentStatus: 'paid' },
        })),
      };

      const mock = createInGroupingMockAdapter(seed);
      const res = await fetchPlayerFinanceKeyDelta({
        complexId: 'c1',
        candidateIds: noisyIds,
        candidatePhones: [],
        adapter: mock.adapter,
      });

      const expectedChunks = Math.ceil(count / MAX_IN_QUERY_VALUES);
      assert.equal(
        res.queriesExecuted,
        3 * expectedChunks,
        `Con ${count} IDs debe ejecutar ${3 * expectedChunks} queries, ejecutó ${res.queriesExecuted}`
      );
      assert.equal(res.operations.length, count, `No deben omitirse operations con ${count} IDs`);
      assert.equal(res.legacyTransactions.length, count, `No deben omitirse transactions con ${count} IDs`);

      // Verificar operadores exactos: '==' cuando el bloque tiene 1 valor, 'in' cuando tiene >= 2
      const txQueries = mock.queries.filter((q) => q.collection === 'transactions');
      assert.equal(txQueries.length, expectedChunks);
      const seenValues: string[] = [];
      for (const q of txQueries) {
        const cond = q.constraints.find((c) => c.field === 'userId')!;
        if (cond.op === '==') {
          seenValues.push(String(cond.value));
        } else {
          assert.equal(cond.op, 'in');
          const arr = cond.value as string[];
          assert.ok(arr.length >= 2 && arr.length <= MAX_IN_QUERY_VALUES);
          seenValues.push(...arr);
        }
      }
      assert.deepEqual(seenValues, [...ids].sort(), `Orden determinístico y sin duplicados para ${count} IDs`);

      // Para count === 1 debe usar '==', nunca 'in'
      if (count === 1) {
        assert.ok(mock.queries.every((q) => q.constraints.every((c) => c.op === '==')));
      }
      // Para count === 11 debe haber 1 bloque 'in' de 10 y 1 bloque '==' de 1
      if (count === 11) {
        const ops = txQueries.map((q) => q.constraints.find((c) => c.field === 'userId')!.op);
        assert.deepEqual(ops, ['in', '==']);
      }
    }
  });

  await t.test('C. Delta de 1 teléfono atípico usa == (3 queries) y delta de 2 teléfonos usa in (3 queries)', async () => {
    resetAll();
    const mock1 = createInGroupingMockAdapter({
      operations: [
        { id: 'op_atyp', data: { complexId: 'c1', userId: '', userPhone: '11-5555-0001', amountPending: 0 } },
      ],
    });
    const r1 = await fetchPlayerFinanceKeyDelta({
      complexId: 'c1',
      candidateIds: [],
      candidatePhones: ['11-5555-0001'],
      adapter: mock1.adapter,
    });
    assert.equal(r1.queriesExecuted, 3);
    assert.deepEqual(
      r1.operations.map((o) => o.id),
      ['op_atyp']
    );
    assert.ok(mock1.queries.every((q) => q.constraints.every((c) => c.op === '==')));

    const mock2 = createInGroupingMockAdapter({
      operations: [
        { id: 'op_p1', data: { complexId: 'c1', userId: '', userPhone: '11-5555-0001', amountPending: 0 } },
        { id: 'op_p2', data: { complexId: 'c1', userId: '', clientPhone: '1166669999', amountPending: 0 } },
      ],
    });
    const r2 = await fetchPlayerFinanceKeyDelta({
      complexId: 'c1',
      candidateIds: [],
      candidatePhones: ['1166669999', '11-5555-0001'],
      adapter: mock2.adapter,
    });
    assert.equal(r2.queriesExecuted, 3);
    assert.deepEqual(
      r2.operations.map((o) => o.id).sort(),
      ['op_p1', 'op_p2']
    );
    assert.ok(
      mock2.queries.every((q) => {
        const phoneCond = q.constraints.find((c) => c.field !== 'complexId');
        return phoneCond?.op === 'in' && Array.isArray(phoneCond.value) && phoneCond.value.length === 2;
      })
    );
  });
});
