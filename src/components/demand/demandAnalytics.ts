import type { Match } from '../../types';
import {
  extractCalendarYmdInTimeZone,
  formatTimeInTimeZone,
  getWeekdayIndexFromYmd,
  parseClockTime,
  resolveComplexPeriodRange,
  resolveTemporalTimeZone,
  type ComplexPeriodKey,
  type TemporalContext,
} from '../../shared/temporal';

export const DAYS_OF_WEEK = [
  { key: 1, label: 'Lun', full: 'Lunes' },
  { key: 2, label: 'Mar', full: 'Martes' },
  { key: 3, label: 'Mié', full: 'Miércoles' },
  { key: 4, label: 'Jue', full: 'Jueves' },
  { key: 5, label: 'Vie', full: 'Viernes' },
  { key: 6, label: 'Sáb', full: 'Sábado' },
  { key: 0, label: 'Dom', full: 'Domingo' },
];

export const COURT_COLOR_PALETTE = [
  '#129D44',
  '#062EFC',
  '#F59E0B',
  '#8B5CF6',
  '#EC4899',
  '#06B6D4',
  '#EF4444',
  '#84CC16',
  '#F97316',
  '#6366F1',
];

export type PeriodFilter =
  | 'all'
  | 'today'
  | 'week'
  | 'prev_week'
  | 'month'
  | 'prev_month';
export type HeatmapMode = 'count' | 'percent';
export type ChartAxisMode = 'hour' | 'day';
export type DistributionMode = 'courts' | 'origin';

export interface DemandKpis {
  totalReservations: number;
  playedCount: number;
  cancelledCount: number;
  validCount: number;
  totalRevenue: number;
  avgTicket: number;
  uniquePlayersCount: number;
}

export interface ChartPoint {
  key: string;
  shortLabel: string;
  fullLabel: string;
  count: number;
  revenue: number;
}

export interface HeatmapCellDetail {
  dayLabel: string;
  hour: number;
  rawHour: number;
  count: number;
  jogoCount: number;
  complexCount: number;
  pct: number;
}

export interface BreakdownItem {
  key: string;
  name: string;
  count: number;
  revenue: number;
  color: string;
}

export function extractStartMinutes(
  b: Match,
  context?: TemporalContext
): number | null {
  if (b.startTime) {
    const parsed = parseClockTime(String(b.startTime).trim());
    if (parsed.ok && !parsed.is2400) {
      return parsed.minutesFromMidnight;
    }
  }
  const resolvedTime = formatTimeInTimeZone(
    (b as any).startAt ?? b.start_time,
    context,
    ''
  );
  if (!resolvedTime) return null;
  const parsed = parseClockTime(resolvedTime);
  if (parsed.ok && !parsed.is2400) {
    return parsed.minutesFromMidnight;
  }
  return null;
}

export function extractStartHour(
  b: Match,
  context?: TemporalContext
): number | null {
  const mins = extractStartMinutes(b, context);
  return mins === null ? null : Math.floor(mins / 60);
}

export function extractDurationMinutes(
  b: Match,
  startMinutes: number | null,
  context?: TemporalContext
): number {
  const explicitDur = Number(
    (b as any).durationMinutes ??
      (b as any).duration ??
      (b as any).duration_minutes
  );
  if (Number.isFinite(explicitDur) && explicitDur > 0) {
    return explicitDur;
  }

  let rawEnd = (b as any).endTime ? String((b as any).endTime).trim() : '';
  if (!rawEnd && ((b as any).endAt !== undefined || (b as any).end_time)) {
    rawEnd = formatTimeInTimeZone(
      (b as any).endAt ?? (b as any).end_time,
      context,
      ''
    );
  }
  if (rawEnd && startMinutes !== null) {
    const parsedEnd = parseClockTime(rawEnd);
    if (parsedEnd.ok) {
      let endMin = parsedEnd.is2400 ? 24 * 60 : parsedEnd.minutesFromMidnight;
      if (endMin <= startMinutes) endMin += 24 * 60;
      const diff = endMin - startMinutes;
      if (diff > 0 && diff <= 12 * 60) {
        return diff;
      }
    }
  }

  return 60;
}

export function getBookingRevenue(b: Match): number {
  return Math.max(
    0,
    Number((b as any).totalPrice ?? b.price ?? b.price_total ?? 0) || 0
  );
}

export function computeNiceYAxis(maxValue: number): {
  maxTick: number;
  ticks: number[];
} {
  const safeMax = Math.max(1, maxValue);
  const steps = 4;
  const rawStep = safeMax / steps;
  const mag = Math.pow(10, Math.floor(Math.log10(rawStep)));
  const norm = rawStep / mag;
  let niceStep = 1;
  if (norm <= 1) niceStep = 1 * mag;
  else if (norm <= 2) niceStep = 2 * mag;
  else if (norm <= 3) niceStep = 3 * mag;
  else if (norm <= 5) niceStep = 5 * mag;
  else niceStep = 10 * mag;

  niceStep = Math.max(1, Math.round(niceStep));
  const maxTick = niceStep * steps;
  return {
    maxTick,
    ticks: [maxTick, niceStep * 3, niceStep * 2, niceStep, 0],
  };
}

const DEMAND_PERIOD_KEY_MAP: Partial<Record<PeriodFilter, ComplexPeriodKey>> = {
  today: 'today',
  week: 'this_week',
  prev_week: 'last_week',
  month: 'this_month',
  prev_month: 'last_month',
};

export function resolveDemandPeriodRange(
  filter: PeriodFilter,
  venue: any,
  nowMs?: number
): { startDate: string; endDate: string; timeZone: string } | null {
  const complexTz = resolveTemporalTimeZone(venue);
  const mappedPeriodKey = DEMAND_PERIOD_KEY_MAP[filter];
  if (!mappedPeriodKey) return null;

  const effectiveNowMs =
    typeof nowMs === 'number' && Number.isFinite(nowMs) ? nowMs : Date.now();
  const resolved = resolveComplexPeriodRange(mappedPeriodKey, complexTz, effectiveNowMs, 1).current;
  return {
    startDate: resolved.startYmd,
    endDate: resolved.endYmd,
    timeZone: complexTz,
  };
}

export function computeDemandAnalytics(params: {
  bookings: Match[];
  effectiveCourts: any[];
  visibleCourts: any[];
  venue: any;
  filter: PeriodFilter;
  selectedSports: string[];
  selectedCourtIds: string[];
  courtColorMap: Map<string, string>;
  complexName: string;
  now?: Date;
  nowMs?: number;
}) {
  const {
    bookings,
    effectiveCourts,
    visibleCourts,
    venue,
    filter,
    selectedSports,
    selectedCourtIds,
    courtColorMap,
    complexName,
    now,
    nowMs: nowMsParam,
  } = params;

  const complexTz = resolveTemporalTimeZone(venue);
  const nowMs =
    typeof nowMsParam === 'number' && Number.isFinite(nowMsParam)
      ? nowMsParam
      : now instanceof Date && Number.isFinite(now.getTime())
        ? now.getTime()
        : Date.now();

  const mappedPeriodKey = DEMAND_PERIOD_KEY_MAP[filter];
  const periodRange = mappedPeriodKey
    ? resolveComplexPeriodRange(mappedPeriodKey, complexTz, nowMs, 1).current
    : null;

  const byPeriodAll = bookings.filter((b) => {
    if (!b) return false;
    const bDateYmd = extractCalendarYmdInTimeZone(
      b.date || (b as any).operationalDate || (b as any).startAt || b.start_time || b.startTime,
      complexTz
    );
    if (!bDateYmd) return false;
    if (!periodRange) return true;
    return bDateYmd >= periodRange.startYmd && bDateYmd <= periodRange.endYmd;
  });

  const targetCourts =
    selectedCourtIds.length > 0
      ? visibleCourts.filter((c: any) => selectedCourtIds.includes(String(c.id)))
      : visibleCourts;

  const allowedCourtIds = new Set(targetCourts.map((c: any) => String(c.id)));
  const allowedCourtNames = new Set(
    targetCourts.map((c: any) => String(c.name || '').trim().toLowerCase())
  );

  const hasCourtOrSportFilter =
    selectedSports.length > 0 || selectedCourtIds.length > 0;

  const allPeriodBookings = !hasCourtOrSportFilter
    ? byPeriodAll
    : byPeriodAll.filter((b) => {
        const bCid = String(b.courtId || b.court_id || '');
        const bCname = String(b.courtName || b.court_name || '')
          .trim()
          .toLowerCase();
        return (
          (bCid && allowedCourtIds.has(bCid)) ||
          (bCname && allowedCourtNames.has(bCname))
        );
      });

  let playedCount = 0;
  let cancelledCount = 0;
  const filteredBookings: Match[] = [];

  allPeriodBookings.forEach((b) => {
    const st = String(b.status || '').toLowerCase().trim();
    if (st === 'cancelado' || st === 'cancelled') {
      cancelledCount += 1;
      return;
    }
    if (st === 'jugado' || st === 'completed') {
      playedCount += 1;
    }
    filteredBookings.push(b);
  });

  let totalRevenue = 0;
  const uniquePlayerKeys = new Set<string>();
  filteredBookings.forEach((b) => {
    totalRevenue += getBookingRevenue(b);
    const uid = String((b as any).userId || (b as any).host_id || '').trim();
    const phone = String((b as any).clientPhone || (b as any).userPhone || '')
      .replace(/\D/g, '')
      .trim();
    const name = String(b.clientName || (b as any).userName || '')
      .trim()
      .toLowerCase();
    if (uid && uid !== '0' && uid !== 'anon') {
      uniquePlayerKeys.add(`u_${uid}`);
    } else if (phone) {
      uniquePlayerKeys.add(`p_${phone}`);
    } else if (name) {
      uniquePlayerKeys.add(`n_${name}`);
    } else {
      uniquePlayerKeys.add(`b_${b.id}`);
    }
  });

  const kpis: DemandKpis = {
    totalReservations: allPeriodBookings.length,
    playedCount,
    cancelledCount,
    validCount: filteredBookings.length,
    totalRevenue,
    avgTicket:
      filteredBookings.length > 0 ? totalRevenue / filteredBookings.length : 0,
    uniquePlayersCount: uniquePlayerKeys.size,
  };

  let minHour = 24;
  let maxHour = -1;

  if (venue && Array.isArray(venue.hours)) {
    venue.hours.forEach((h: any) => {
      if (h?.open) {
        const s = parseInt(String(h.start || '18:00').split(':')[0], 10);
        const endParts = String(h.end || '23:00').split(':');
        let e = parseInt(endParts[0], 10);
        const eMin = parseInt(endParts[1] || '0', 10) || 0;
        if (e === 0 && eMin === 0) e = 24;
        else if (!isNaN(s) && !isNaN(e) && e < s) e = 24 + e;
        if (!isNaN(s) && s < minHour) minHour = s;
        if (!isNaN(e)) {
          const lastHour = eMin > 0 ? e : e - 1;
          if (lastHour > maxHour) maxHour = lastHour;
        }
      }
    });
  }

  const hasAfterHoursAnchor =
    (minHour > 4 && minHour < 24) ||
    maxHour >= 22 ||
    bookings.some((b) => {
      if (!b) return false;
      const st = String(b.status || '').toLowerCase().trim();
      if (st === 'cancelado' || st === 'cancelled') return false;
      const m = extractStartMinutes(b, complexTz);
      return m !== null && m >= 12 * 60;
    });

  const toDisplayStartMinutes = (startMin: number): number => {
    const startH = Math.floor(startMin / 60);
    return startH <= 4 && hasAfterHoursAnchor ? startMin + 24 * 60 : startMin;
  };

  bookings.forEach((b) => {
    if (!b) return;
    const st = String(b.status || '').toLowerCase().trim();
    if (st === 'cancelado' || st === 'cancelled') return;
    const startMin = extractStartMinutes(b, complexTz);
    if (startMin === null) return;
    const durMin = extractDurationMinutes(b, startMin, complexTz);
    const displayStart = toDisplayStartMinutes(startMin);
    const displayEnd = displayStart + durMin;
    const firstHour = Math.floor(displayStart / 60);
    const lastHour = Math.floor(Math.max(displayStart, displayEnd - 1) / 60);
    if (firstHour < minHour) minHour = firstHour;
    if (lastHour > maxHour) maxHour = lastHour;
  });

  if (minHour > maxHour) {
    minHour = 14;
    maxHour = 23;
  }

  const matrix = new Map<string, { total: number; jogo: number; complex: number }>();
  const hourTotals = new Map<number, number>();
  const hourRevenues = new Map<number, number>();
  const dayTotals = new Map<number, number>();
  const dayRevenues = new Map<number, number>();
  const dayDateSets = new Map<number, Set<string>>();
  const courtMap = new Map<string, BreakdownItem>();

  let jogoCount = 0;
  let jogoRev = 0;
  let complexCount = 0;
  let complexRev = 0;

  filteredBookings.forEach((b) => {
    const bDateStr = extractCalendarYmdInTimeZone(
      b.date || (b as any).operationalDate || (b as any).startAt || b.start_time || b.startTime,
      complexTz
    );
    const startMin = extractStartMinutes(b, complexTz);
    const isJogo = String(b.createdSource || '').toLowerCase() === 'jogo';
    const revenue = getBookingRevenue(b);

    if (isJogo) {
      jogoCount += 1;
      jogoRev += revenue;
    } else {
      complexCount += 1;
      complexRev += revenue;
    }

    if (bDateStr) {
      const dayKey = getWeekdayIndexFromYmd(bDateStr);
      dayTotals.set(dayKey, (dayTotals.get(dayKey) || 0) + 1);
      dayRevenues.set(dayKey, (dayRevenues.get(dayKey) || 0) + revenue);

      if (startMin !== null) {
        const durMin = extractDurationMinutes(b, startMin, complexTz);
        const displayStart = toDisplayStartMinutes(startMin);
        const displayEnd = displayStart + durMin;

        const firstHour = Math.floor(displayStart / 60);
        const lastHour = Math.floor(Math.max(displayStart, displayEnd - 1) / 60);
        if (firstHour < minHour) minHour = firstHour;
        if (lastHour > maxHour) maxHour = lastHour;

        // Half-hour slot key for the linear chart (e.g., 19:00 -> 19, 19:30 -> 19.5)
        const lineSlotHour = Math.floor(displayStart / 30) * 0.5;
        hourTotals.set(lineSlotHour, (hourTotals.get(lineSlotHour) || 0) + 1);
        hourRevenues.set(
          lineSlotHour,
          (hourRevenues.get(lineSlotHour) || 0) + revenue
        );

        // Exact fractional overlap across hourly heatmap slots
        for (let slotH = firstHour; slotH <= lastHour; slotH++) {
          const slotStart = slotH * 60;
          const slotEnd = (slotH + 1) * 60;
          const overlapMin = Math.max(
            0,
            Math.min(displayEnd, slotEnd) - Math.max(displayStart, slotStart)
          );
          if (overlapMin <= 0) continue;

          const weight = overlapMin / 60;
          const key = `${dayKey}_${slotH}`;
          const prev = matrix.get(key) || { total: 0, jogo: 0, complex: 0 };
          matrix.set(key, {
            total: prev.total + weight,
            jogo: prev.jogo + (isJogo ? weight : 0),
            complex: prev.complex + (isJogo ? 0 : weight),
          });
        }

        const dSet = dayDateSets.get(dayKey) || new Set<string>();
        dSet.add(bDateStr);
        dayDateSets.set(dayKey, dSet);
      }
    }

    const cId = String(b.courtId || b.court_id || '');
    const matchedCourt = effectiveCourts.find((c: any) => String(c.id) === cId);
    const cName =
      matchedCourt?.name ||
      b.courtName ||
      b.court_name ||
      `Cancha ${cId || '1'}`;
    const courtKey = cName.trim().toLowerCase();
    const prevC = courtMap.get(courtKey);
    if (prevC) {
      prevC.count += 1;
      prevC.revenue += revenue;
    } else {
      const mappedColor =
        courtColorMap.get(courtKey) ||
        COURT_COLOR_PALETTE[courtMap.size % COURT_COLOR_PALETTE.length];
      courtMap.set(courtKey, {
        key: courtKey,
        name: cName,
        count: 1,
        revenue,
        color: mappedColor,
      });
    }
  });

  const hourRows: number[] = [];
  for (let h = minHour; h <= maxHour; h++) hourRows.push(h);

  let maxCellCount = 0;
  matrix.forEach((v) => {
    if (v.total > maxCellCount) maxCellCount = v.total;
  });

  const activeCourtsDenominator = Math.max(
    1,
    selectedCourtIds.length > 0
      ? selectedCourtIds.length
      : visibleCourts.length || 1
  );

  const weekdayOccurrences = new Map<number, number>();
  DAYS_OF_WEEK.forEach((d) => {
    const uniqueDates = dayDateSets.get(d.key)?.size || 0;
    weekdayOccurrences.set(d.key, Math.max(1, uniqueDates));
  });

  const courtBreakdown = Array.from(courtMap.values()).sort((a, b) => {
    if (b.revenue !== a.revenue) return b.revenue - a.revenue;
    return b.count - a.count;
  });

  const originBreakdown: BreakdownItem[] = [
    {
      key: 'jogo',
      name: 'Jogo',
      count: jogoCount,
      revenue: jogoRev,
      color: '#129D44',
    },
    {
      key: 'complex',
      name: complexName || 'Complejo',
      count: complexCount,
      revenue: complexRev,
      color: '#062EFC',
    },
  ].sort((a, b) => b.count - a.count);

  return {
    kpis,
    filteredBookings,
    hourRows,
    hourTotals,
    hourRevenues,
    dayTotals,
    dayRevenues,
    matrix,
    maxCellCount,
    courtBreakdown,
    originBreakdown,
    activeCourtsDenominator,
    weekdayOccurrences,
  };
}
