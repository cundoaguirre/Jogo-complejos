import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  extractYmdDatePart,
  parseFinanceDate,
  resolveFinanceDateFromCandidates
} from '../../src/modules/finance/domain/dateParsing';

test('JOGO SAAS — FINANZAS: parseo de fechas, YMD y precedencia de candidatos', async (t) => {
  await t.test('parseFinanceDate soporta Date, Timestamp, seconds, epoch ms, ISO con TZ y YYYY-MM-DD local', () => {
    const d = new Date(2026, 3, 15, 18, 45, 0, 0);
    const parsedDate = parseFinanceDate(d);
    assert.ok(parsedDate);
    assert.equal(parsedDate.hasExplicitTime, true);
    assert.equal(parsedDate.date.getTime(), d.getTime());

    const tsObj = { toDate: () => new Date(2026, 3, 15, 19, 10, 0, 0) };
    const parsedTs = parseFinanceDate(tsObj);
    assert.ok(parsedTs);
    assert.equal(parsedTs.hasExplicitTime, true);
    assert.equal(parsedTs.date.getHours(), 19);

    const secMs = Date.UTC(2026, 3, 15, 15, 0, 0);
    const parsedSec = parseFinanceDate({ seconds: Math.floor(secMs / 1000) });
    assert.ok(parsedSec);
    assert.equal(parsedSec.hasExplicitTime, true);
    assert.equal(parsedSec.date.getTime(), secMs);

    const parsedMs = parseFinanceDate(secMs);
    assert.ok(parsedMs);
    assert.equal(parsedMs.hasExplicitTime, true);
    assert.equal(parsedMs.date.getTime(), secMs);

    const parsedIso = parseFinanceDate('2026-04-15T14:30:00-03:00');
    assert.ok(parsedIso);
    assert.equal(parsedIso.hasExplicitTime, true);
    assert.equal(parsedIso.date.toISOString(), '2026-04-15T17:30:00.000Z');

    const parsedYmd = parseFinanceDate('2026-04-15');
    assert.ok(parsedYmd);
    assert.equal(parsedYmd.hasExplicitTime, false);
    assert.equal(parsedYmd.date.getFullYear(), 2026);
    assert.equal(parsedYmd.date.getMonth(), 3);
    assert.equal(parsedYmd.date.getDate(), 15);
    assert.equal(parsedYmd.date.getHours(), 12);
    assert.equal(parsedYmd.date.getMinutes(), 0);
  });

  await t.test('parseFinanceDate y resolveFinanceDateFromCandidates rechazan inválidas sin fallback a new Date()', () => {
    assert.equal(parseFinanceDate('2026-02-31'), null);
    assert.equal(parseFinanceDate('no-es-fecha'), null);
    assert.equal(parseFinanceDate(''), null);
    assert.equal(parseFinanceDate(null), null);
    assert.equal(parseFinanceDate(undefined), null);
    assert.equal(parseFinanceDate(NaN), null);

    const unresolved = resolveFinanceDateFromCandidates([
      null,
      '',
      'basura',
      { toDate: () => new Date('bad') }
    ]);
    assert.equal(unresolved.date, null);
    assert.equal(unresolved.hasValidDate, false);
    assert.equal(unresolved.hasExplicitTime, false);

    const firstValid = resolveFinanceDateFromCandidates([
      null,
      '2026-02-30',
      '2026-04-10',
      '2026-04-20'
    ]);
    assert.equal(firstValid.hasValidDate, true);
    assert.equal(firstValid.hasExplicitTime, false);
    assert.equal(firstValid.date?.getDate(), 10);
  });

  await t.test('extractYmdDatePart normaliza prefijos YYYY-MM-DD y descarta entradas inválidas', () => {
    assert.equal(extractYmdDatePart('2026-04-15'), '2026-04-15');
    assert.equal(extractYmdDatePart(' 2026-04-15T21:30:00Z '), '2026-04-15');
    assert.equal(extractYmdDatePart(''), null);
    assert.equal(extractYmdDatePart('invalid-date'), null);
    assert.equal(extractYmdDatePart(null), null);
    assert.equal(extractYmdDatePart(undefined), null);
    assert.equal(extractYmdDatePart(12345), null);
  });
});
