import test from 'node:test';
import assert from 'node:assert/strict';

import {
  consumeProductBatchesFifo,
  reduceProductBatchesFifo,
  resolveBatchCreatedAtSortMs,
} from '../../src/lib/inventoryFifo';
import type { ProductBatch } from '../../src/types';

const AR_TZ = 'America/Argentina/Buenos_Aires';
const MADRID_TZ = 'Europe/Madrid';

test('Inventario PEPS — Ordenamiento de lotes heredados (ISO naive y YYYY-MM-DD) según zona horaria del complejo', async (t) => {
  await t.test('1. reduceProductBatchesFifo interpreta YYYY-MM-DD, ISO naive e ISO UTC en la zona horaria del complejo', () => {
    // En Europe/Madrid (UTC+02:00 en octubre antes del cambio):
    // - b_ymd:     "2026-10-19"              -> 2026-10-19 00:00 Madrid (2026-10-18T22:00:00.000Z)
    // - b_utc:     "2026-10-19T01:00:00.000Z" -> 2026-10-19 03:00 Madrid
    // - b_naive:   "2026-10-19T16:15:00"      -> 2026-10-19 16:15 Madrid (2026-10-19T14:15:00.000Z)
    // - b_later:   "2026-10-20"              -> 2026-10-20 00:00 Madrid (2026-10-19T22:00:00.000Z)
    const batches: ProductBatch[] = [
      {
        id: 'b_later',
        quantity: 3,
        initialQuantity: 3,
        unitCost: 400,
        purchasePlace: 'Prov D',
        createdAt: '2026-10-20',
      },
      {
        id: 'b_naive',
        quantity: 3,
        initialQuantity: 3,
        unitCost: 300,
        purchasePlace: 'Prov C',
        createdAt: '2026-10-19T16:15:00',
      },
      {
        id: 'b_utc',
        quantity: 3,
        initialQuantity: 3,
        unitCost: 200,
        purchasePlace: 'Prov B',
        createdAt: '2026-10-19T01:00:00.000Z',
      },
      {
        id: 'b_ymd',
        quantity: 3,
        initialQuantity: 3,
        unitCost: 100,
        purchasePlace: 'Prov A',
        createdAt: '2026-10-19',
      },
    ];

    // Reducimos 7 unidades: debe consumir b_ymd (3), b_utc (3), y 1 de b_naive, dejando b_later intacto.
    const reducedMadrid = reduceProductBatchesFifo(batches, 7, MADRID_TZ);
    const byIdMadrid = new Map(reducedMadrid.map((b) => [b.id, b.quantity]));
    assert.equal(byIdMadrid.get('b_ymd'), 0);
    assert.equal(byIdMadrid.get('b_utc'), 0);
    assert.equal(byIdMadrid.get('b_naive'), 2);
    assert.equal(byIdMadrid.get('b_later'), 3);

    // En America/Argentina/Buenos_Aires (UTC-03:00) cambia el orden entre b_utc y b_ymd:
    // - "2026-10-19T01:00:00.000Z" es 2026-10-18 22:00 AR (anterior al día 2026-10-19!)
    // - "2026-10-19" es 2026-10-19 00:00 AR
    assert.ok(
      resolveBatchCreatedAtSortMs('2026-10-19T01:00:00.000Z', AR_TZ) <
        resolveBatchCreatedAtSortMs('2026-10-19', AR_TZ)
    );

    const reducedAr = reduceProductBatchesFifo(batches, 4, AR_TZ);
    const byIdAr = new Map(reducedAr.map((b) => [b.id, b.quantity]));
    assert.equal(byIdAr.get('b_utc'), 0);
    assert.equal(byIdAr.get('b_ymd'), 2);
    assert.equal(byIdAr.get('b_naive'), 3);
    assert.equal(byIdAr.get('b_later'), 3);
  });

  await t.test('2. Mantiene intacto el comportamiento PEPS de lotes modernos (ISO UTC, Timestamp-like y agotados)', () => {
    const batches: ProductBatch[] = [
      {
        id: 'empty_old',
        quantity: 0,
        initialQuantity: 5,
        unitCost: 50,
        purchasePlace: 'Agotado',
        createdAt: '2026-10-01T10:00:00.000Z',
      },
      {
        id: 'modern_second',
        quantity: 4,
        initialQuantity: 4,
        unitCost: 1500,
        purchasePlace: 'Compra 2',
        createdAt: '2026-10-19T19:20:00.000Z',
      },
      {
        id: 'modern_first',
        quantity: 2,
        initialQuantity: 2,
        unitCost: 1000,
        purchasePlace: 'Compra 1',
        createdAt: '2026-10-19T19:15:00.000Z',
      },
    ];

    const reduced = reduceProductBatchesFifo(batches, 3, AR_TZ);
    const byId = new Map(reduced.map((b) => [b.id, b.quantity]));
    assert.equal(byId.get('empty_old'), 0);
    assert.equal(byId.get('modern_first'), 0);
    assert.equal(byId.get('modern_second'), 3);

    // consumeProductBatchesFifo conserva el cálculo exacto de CMV sobre los mismos lotes
    const consumed = consumeProductBatchesFifo({ stock: 6, batches }, 'prod_test', 3);
    assert.equal(consumed.newStock, 3);
    assert.equal(consumed.totalCMV, 2 * 1000 + 1 * 1500);
  });
});
