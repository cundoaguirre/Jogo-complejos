/**
 * Funciones puras de dominio para resolución de períodos financieros y cálculo de tendencias.
 * Independiente de React y Firestore.
 */

import {
  startOfDay,
  endOfDay,
  startOfWeek,
  endOfWeek,
  startOfMonth,
  endOfMonth
} from 'date-fns';
import type {
  FinancePeriod,
  FinancePeriodOption,
  FinancePeriodRange,
  FinanceTrendResult
} from '../types/finance.types';

export const FINANCE_PERIOD_OPTIONS: FinancePeriodOption[] = [
  { id: 'today', label: 'Hoy' },
  { id: 'this_week', label: 'Esta semana' },
  { id: 'last_week', label: 'Semana anterior' },
  { id: 'this_month', label: 'Este mes' },
  { id: 'last_month', label: 'Mes anterior' }
];

export function getPeriodRange(
  period: FinancePeriod,
  now = new Date()
): FinancePeriodRange {
  const tStart = startOfDay(now);
  const tEnd = endOfDay(now);

  if (period === 'today') {
    const yDate = new Date(now.getTime() - 24 * 3600 * 1000);
    return {
      current: { start: tStart, end: tEnd },
      previous: { start: startOfDay(yDate), end: endOfDay(yDate) },
      compareLabel: 'ayer'
    };
  }
  if (period === 'this_week') {
    const cStart = startOfWeek(now, { weekStartsOn: 1 });
    const cEnd = endOfWeek(now, { weekStartsOn: 1 });
    const pRef = new Date(cStart.getTime() - 24 * 3600 * 1000);
    return {
      current: { start: cStart, end: cEnd },
      previous: {
        start: startOfWeek(pRef, { weekStartsOn: 1 }),
        end: endOfWeek(pRef, { weekStartsOn: 1 })
      },
      compareLabel: 'sem. ant.'
    };
  }
  if (period === 'last_week') {
    const thisWStart = startOfWeek(now, { weekStartsOn: 1 });
    const lRef = new Date(thisWStart.getTime() - 24 * 3600 * 1000);
    const cStart = startOfWeek(lRef, { weekStartsOn: 1 });
    const cEnd = endOfWeek(lRef, { weekStartsOn: 1 });
    const pRef = new Date(cStart.getTime() - 24 * 3600 * 1000);
    return {
      current: { start: cStart, end: cEnd },
      previous: {
        start: startOfWeek(pRef, { weekStartsOn: 1 }),
        end: endOfWeek(pRef, { weekStartsOn: 1 })
      },
      compareLabel: 'sem. ant.'
    };
  }
  if (period === 'this_month') {
    const cStart = startOfMonth(now);
    const cEnd = endOfMonth(now);
    const pRef = new Date(cStart.getTime() - 24 * 3600 * 1000);
    return {
      current: { start: cStart, end: cEnd },
      previous: { start: startOfMonth(pRef), end: endOfMonth(pRef) },
      compareLabel: 'mes ant.'
    };
  }
  // 'last_month'
  const thisMStart = startOfMonth(now);
  const lRef = new Date(thisMStart.getTime() - 24 * 3600 * 1000);
  const cStart = startOfMonth(lRef);
  const cEnd = endOfMonth(lRef);
  const pRef = new Date(cStart.getTime() - 24 * 3600 * 1000);
  return {
    current: { start: cStart, end: cEnd },
    previous: { start: startOfMonth(pRef), end: endOfMonth(pRef) },
    compareLabel: 'mes ant.'
  };
}

export function computeTrend(current: number, previous: number): FinanceTrendResult {
  if (previous === 0) {
    if (current > 0) return { pct: '+100%', isUp: true, rawPct: 100 };
    return { pct: '+0%', isUp: true, rawPct: 0 };
  }
  const pctNum = Math.round(((current - previous) / previous) * 100);
  if (pctNum >= 0) {
    return { pct: `+${pctNum}%`, isUp: true, rawPct: pctNum };
  }
  return { pct: `${pctNum}%`, isUp: false, rawPct: pctNum };
}
