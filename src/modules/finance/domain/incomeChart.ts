import {
  addDaysToYmd,
  DEFAULT_COMPLEX_TIMEZONE,
  diffCalendarDaysYmd,
  extractCalendarYmdInTimeZone,
  getComplexNowParts,
  getMonthBoundsYmd,
  isValidYmd,
  parseYmdParts,
  resolveTemporalTimeZone,
} from '../../../shared/temporal';
import type { Match } from '../../../types';

export type FinanceChartPeriod = 'today' | 'week' | 'month' | 'year';

export interface FinanceChartPoint {
  time: string;
  amount: number;
}

export interface FinanceChartDateBounds {
  startDate: string;
  endDate: string;
  timeZone: string;
  todayYmd: string;
}

export const MONTHS_SHORT_CAP = [
  'Ene',
  'Feb',
  'Mar',
  'Abr',
  'May',
  'Jun',
  'Jul',
  'Ago',
  'Sep',
  'Oct',
  'Nov',
  'Dic',
] as const;

/**
 * Resuelve los límites exactos `[startDate, endDate]` (YYYY-MM-DD) en la zona horaria del complejo
 * preservando exactamente las ventanas temporales originales de FinanceChartModal:
 * - today: [hoy, hoy]
 * - week: últimos 7 días calendario hasta hoy inclusive (`0 <= today - ymd <= 7`)
 * - month: mes calendario completo en curso
 * - year: año calendario en curso
 */
export function resolveFinanceChartPeriodRange(
  period: FinanceChartPeriod,
  complexTimeZone: string = DEFAULT_COMPLEX_TIMEZONE,
  nowMs: number = Date.now()
): FinanceChartDateBounds {
  const tz = resolveTemporalTimeZone(complexTimeZone);
  const nowParts = getComplexNowParts(tz, nowMs);
  const todayYmd = nowParts.ymd;

  if (period === 'today') {
    return { startDate: todayYmd, endDate: todayYmd, timeZone: tz, todayYmd };
  }

  if (period === 'week') {
    return {
      startDate: addDaysToYmd(todayYmd, -7),
      endDate: todayYmd,
      timeZone: tz,
      todayYmd,
    };
  }

  if (period === 'month') {
    const monthBounds = getMonthBoundsYmd(todayYmd);
    return {
      startDate: monthBounds.startYmd,
      endDate: monthBounds.endYmd,
      timeZone: tz,
      todayYmd,
    };
  }

  return {
    startDate: `${nowParts.year}-01-01`,
    endDate: `${nowParts.year}-12-31`,
    timeZone: tz,
    todayYmd,
  };
}

export interface ComputeFinanceIncomeChartParams {
  bookings: ReadonlyArray<Match>;
  period: FinanceChartPeriod;
  complexTimeZone?: string;
  nowMs?: number;
}

export interface ComputeFinanceIncomeChartResult {
  chartData: FinanceChartPoint[];
  totalAmount: number;
  includedBookingsCount: number;
  range: FinanceChartDateBounds;
}

/**
 * Calcula la serie del gráfico de ingresos preservando exactamente las reglas actuales
 * de FinanceChartModal (exclusión de canceladas, `paid > 0 ? paid : price`, agrupación y orden).
 */
export function computeFinanceIncomeChartData({
  bookings,
  period,
  complexTimeZone = DEFAULT_COMPLEX_TIMEZONE,
  nowMs = Date.now(),
}: ComputeFinanceIncomeChartParams): ComputeFinanceIncomeChartResult {
  const tz = resolveTemporalTimeZone(complexTimeZone);
  const range = resolveFinanceChartPeriodRange(period, tz, nowMs);
  const todayYmd = range.todayYmd;
  const todayMonthKey = todayYmd.slice(0, 7);
  const todayYearKey = todayYmd.slice(0, 4);

  let includedBookingsCount = 0;
  let incomeTx = bookings
    .filter((b) => b && b.status !== 'cancelled' && b.status !== 'cancelado')
    .map((b) => {
      const price = Number(b.price || b.price_total || 0);
      const isPaid = b.payment_status === 'paid' || (b as any).paymentStatus === 'paid';
      const paid = isPaid ? price : Number(b.amount_paid || b.deposit || 0);
      const ymd =
        extractCalendarYmdInTimeZone(b.date, tz) ||
        extractCalendarYmdInTimeZone(b.start_time || b.startAt, tz) ||
        todayYmd;
      return {
        ymd,
        time: b.startTime || '18:00',
        amount: paid > 0 ? paid : price,
      };
    });

  if (period === 'today') {
    incomeTx = incomeTx.filter((t) => t.ymd === todayYmd);
  } else if (period === 'week') {
    incomeTx = incomeTx.filter((t) => {
      if (!isValidYmd(t.ymd)) return false;
      const delta = diffCalendarDaysYmd(todayYmd, t.ymd);
      return delta >= 0 && delta <= 7;
    });
  } else if (period === 'month') {
    incomeTx = incomeTx.filter((t) => t.ymd.startsWith(todayMonthKey));
  } else if (period === 'year') {
    incomeTx = incomeTx.filter((t) => t.ymd.startsWith(todayYearKey));
  }

  includedBookingsCount = incomeTx.length;

  const grouped: Record<string, number> = {};
  incomeTx.forEach((tx) => {
    const ymdParts = parseYmdParts(tx.ymd);
    if (!ymdParts) return;
    let key = '';
    if (period === 'today') {
      key = tx.time.split(':')[0].padStart(2, '0') + ':00';
    } else if (period === 'week' || period === 'month') {
      key = `${String(ymdParts.day).padStart(2, '0')}/${String(ymdParts.month).padStart(2, '0')}`;
    } else if (period === 'year') {
      key = MONTHS_SHORT_CAP[ymdParts.month - 1];
    }
    grouped[key] = (grouped[key] || 0) + tx.amount;
  });

  if (period === 'today') {
    const hours: string[] = [];
    for (let i = 8; i <= 23; i++) hours.push(i.toString().padStart(2, '0') + ':00');
    hours.forEach((h) => {
      if (!grouped[h]) grouped[h] = 0;
    });
  } else if (period === 'year') {
    MONTHS_SHORT_CAP.forEach((m) => {
      if (!grouped[m]) grouped[m] = 0;
    });
  }

  const dataArray: FinanceChartPoint[] = Object.entries(grouped).map(([time, amount]) => ({
    time,
    amount,
  }));

  if (period === 'today' || period === 'week' || period === 'month') {
    dataArray.sort((a, b) => {
      if (period === 'today') return a.time.localeCompare(b.time);
      const [dA, mA] = a.time.split('/');
      const [dB, mB] = b.time.split('/');
      return Number(mA) !== Number(mB) ? Number(mA) - Number(mB) : Number(dA) - Number(dB);
    });
  } else {
    dataArray.sort(
      (a, b) =>
        MONTHS_SHORT_CAP.indexOf(a.time as (typeof MONTHS_SHORT_CAP)[number]) -
        MONTHS_SHORT_CAP.indexOf(b.time as (typeof MONTHS_SHORT_CAP)[number])
    );
  }

  const totalAmount = dataArray.reduce((acc, curr) => acc + curr.amount, 0);

  return {
    chartData: dataArray,
    totalAmount,
    includedBookingsCount,
    range,
  };
}
