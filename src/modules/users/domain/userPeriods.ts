import {
  DEFAULT_COMPLEX_TIMEZONE,
  addDaysToYmd,
  addMonthsToYmd,
  diffCalendarDaysYmd,
  extractCalendarYmdInTimeZone,
  getMonthBoundsYmd,
  getTodayYmdInTimeZone,
  getWeekBoundsYmd,
  parseTemporalValue,
  resolveComplexPeriodRange,
  resolveTemporalTimeZone,
  type TemporalContext,
} from '../../../shared/temporal';
import { computeTrend } from '../../finance/domain/period';
import { resolveTrendBadgeState } from '../../finance/formatters/financeDisplayFormatters';
import type {
  ComplexUserStatsBucketDoc,
  UsersKpiSnapshot,
  UsersPeriod,
  UsersPeriodOption,
  UsersPeriodResolution,
  UsersStatsGrain,
} from '../types/users.types';

export const USERS_PERIOD_OPTIONS: UsersPeriodOption[] = [
  { id: 'today', label: 'Hoy' },
  { id: 'this_week', label: 'Esta semana' },
  { id: 'last_week', label: 'Semana anterior' },
  { id: 'this_month', label: 'Este mes' },
  { id: 'last_month', label: 'Mes anterior' },
  { id: 'total', label: 'Total' },
];

export const USERS_TOTAL_PERIOD_KEY = 'all';

export function getTotalStatsGrainKey(): { grain: 'total'; periodKey: string } {
  return { grain: 'total', periodKey: USERS_TOTAL_PERIOD_KEY };
}

export function resolveUsersPeriodToBuckets(
  period: UsersPeriod,
  now: Date = new Date(),
  context: TemporalContext = DEFAULT_COMPLEX_TIMEZONE
): UsersPeriodResolution {
  const timeZone = resolveTemporalTimeZone(context);
  const nowMs = now instanceof Date && Number.isFinite(now.getTime()) ? now.getTime() : Date.now();

  if (period === 'total') {
    const todayRange = resolveComplexPeriodRange('today', timeZone, nowMs, 1);
    return {
      period: 'total',
      grain: 'total',
      currentPeriodKey: USERS_TOTAL_PERIOD_KEY,
      previousPeriodKey: USERS_TOTAL_PERIOD_KEY,
      current: todayRange.current,
      previous: todayRange.current,
      compareLabel: '',
      timeZone,
    };
  }

  const resolved = resolveComplexPeriodRange(period, timeZone, nowMs, 1);

  if (period === 'today') {
    return {
      period,
      grain: 'day',
      currentPeriodKey: resolved.current.startYmd,
      previousPeriodKey: resolved.previous.startYmd,
      current: resolved.current,
      previous: resolved.previous,
      compareLabel: resolved.compareLabel,
      timeZone,
    };
  }

  if (period === 'this_week' || period === 'last_week') {
    return {
      period,
      grain: 'week',
      currentPeriodKey: resolved.current.startYmd,
      previousPeriodKey: resolved.previous.startYmd,
      current: resolved.current,
      previous: resolved.previous,
      compareLabel: resolved.compareLabel,
      timeZone,
    };
  }

  return {
    period,
    grain: 'month',
    currentPeriodKey: resolved.current.startYmd.slice(0, 7),
    previousPeriodKey: resolved.previous.startYmd.slice(0, 7),
    current: resolved.current,
    previous: resolved.previous,
    compareLabel: resolved.compareLabel,
    timeZone,
  };
}

export function getStatsGrainKeysForYmd(
  ymd: string
): Array<{ grain: UsersStatsGrain; periodKey: string }> {
  const clean = String(ymd || '').trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(clean)) return [];
  const weekBounds = getWeekBoundsYmd(clean, 1);
  return [
    { grain: 'day', periodKey: clean },
    { grain: 'week', periodKey: weekBounds.startYmd },
    { grain: 'month', periodKey: clean.slice(0, 7) },
  ];
}

export function resolveRegistrationYmd(
  clientData: Record<string, any>,
  context: TemporalContext = DEFAULT_COMPLEX_TIMEZONE
): string | null {
  const timeZone = resolveTemporalTimeZone(context);
  const candidates = [
    clientData?.acquisitionDate,
    clientData?.created_at,
    clientData?.createdAt,
    clientData?.registeredAt,
  ];
  for (const cand of candidates) {
    if (!cand) continue;
    const ymd = extractCalendarYmdInTimeZone(cand, timeZone);
    if (ymd && /^\d{4}-\d{2}-\d{2}$/.test(ymd)) {
      return ymd;
    }
  }
  return null;
}

export function resolveCreatedAtMs(
  clientData: Record<string, any>,
  context: TemporalContext = DEFAULT_COMPLEX_TIMEZONE
): number {
  const timeZone = resolveTemporalTimeZone(context);
  const candidates = [
    clientData?.createdAt,
    clientData?.created_at,
    clientData?.acquisitionDate,
    clientData?.updatedAt,
  ];
  for (const cand of candidates) {
    if (!cand) continue;
    if (typeof cand === 'number' && Number.isFinite(cand) && cand > 0) return cand;
    const parsed = parseTemporalValue(cand, timeZone);
    if (parsed.valid && parsed.utcMs !== null) {
      return parsed.utcMs;
    }
  }
  return 0;
}

export function resolveDaysInactiveLastPlayedRange(
  diasFilter: 'total' | '0-15' | '16-30' | '31-60' | '60+',
  todayYmd: string
): { minYmd: string; maxYmd: string } | null {
  if (diasFilter === 'total') return null;
  if (diasFilter === '0-15') {
    return { minYmd: addDaysToYmd(todayYmd, -15), maxYmd: todayYmd };
  }
  if (diasFilter === '16-30') {
    return { minYmd: addDaysToYmd(todayYmd, -30), maxYmd: addDaysToYmd(todayYmd, -16) };
  }
  if (diasFilter === '31-60') {
    return { minYmd: addDaysToYmd(todayYmd, -60), maxYmd: addDaysToYmd(todayYmd, -31) };
  }
  // '60+' aligns with existing CRM filter (`days >= 61`)
  return { minYmd: '1900-01-01', maxYmd: addDaysToYmd(todayYmd, -61) };
}

export function buildEmptyStatsBucket(
  complexId: string,
  grain: UsersStatsGrain,
  periodKey: string,
  updatedAtMs = 0
): ComplexUserStatsBucketDoc {
  return {
    id: buildStatsBucketDocId(complexId, grain, periodKey),
    complexId,
    grain,
    periodKey,
    newUsersCount: 0,
    activePlayersCount: 0,
    organizersCount: 0,
    updatedAtMs,
  };
}

export function encodeComplexScopeKey(complexId: string): string {
  const clean = String(complexId || '').trim();
  const safe = clean.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 48);
  return `${safe}_${fnv1aHex(clean)}`;
}

export function fnv1aHex(input: string): string {
  let hash1 = 0x811c9dc5;
  let hash2 = 0x9e3779b9;
  for (let i = 0; i < input.length; i += 1) {
    const c = input.charCodeAt(i);
    hash1 ^= c;
    hash1 = Math.imul(hash1, 0x01000193);
    hash2 ^= c + ((i + 1) * 31);
    hash2 = Math.imul(hash2, 0x85ebca6b);
  }
  const h1 = (hash1 >>> 0).toString(16).padStart(8, '0');
  const h2 = (hash2 >>> 0).toString(16).padStart(8, '0');
  return `${h1}${h2}`;
}

export function buildStatsBucketDocId(
  complexId: string,
  grain: UsersStatsGrain,
  periodKey: string
): string {
  return `${encodeComplexScopeKey(complexId)}__${grain}__${String(periodKey).trim()}`;
}

export function buildStatsMemberDocId(
  complexId: string,
  grain: UsersStatsGrain,
  periodKey: string,
  identityKey: string
): string {
  return `${encodeComplexScopeKey(complexId)}__${grain}__${String(periodKey).trim()}__${fnv1aHex(identityKey)}`;
}

export function buildUsersKpiSnapshot(params: {
  resolution: UsersPeriodResolution;
  currentBucket: ComplexUserStatsBucketDoc;
  previousBucket: ComplexUserStatsBucketDoc;
}): UsersKpiSnapshot {
  const { resolution, currentBucket, previousBucket } = params;
  const isTotalPeriod = resolution.period === 'total' || resolution.grain === 'total';
  const compareLabel = isTotalPeriod ? '' : resolution.compareLabel;

  const makeCard = (
    key: 'usuarios' | 'activos' | 'organizadores',
    label: 'Usuarios' | 'Activos' | 'Organizadores',
    currentVal: number,
    previousVal: number
  ) => {
    const val = Math.max(0, Math.round(Number(currentVal) || 0));
    const prev = isTotalPeriod ? 0 : Math.max(0, Math.round(Number(previousVal) || 0));
    if (isTotalPeriod) {
      return {
        key,
        label,
        value: val,
        previousValue: 0,
        badge: null,
      };
    }
    const trend = computeTrend(val, prev);
    const badge = resolveTrendBadgeState({
      indicator: 'income',
      currentValue: val,
      previousValue: prev,
      trend,
      hasPreviousPeriod: true,
      isAmountsHidden: false,
    });
    return {
      key,
      label,
      value: val,
      previousValue: prev,
      badge,
    };
  };

  return {
    period: resolution.period,
    compareLabel,
    currentBucket,
    previousBucket,
    timeZone: resolution.timeZone,
    cards: [
      makeCard('usuarios', 'Usuarios', currentBucket.newUsersCount, previousBucket.newUsersCount),
      makeCard('activos', 'Activos', currentBucket.activePlayersCount, previousBucket.activePlayersCount),
      makeCard('organizadores', 'Organizadores', currentBucket.organizersCount, previousBucket.organizersCount),
    ],
  };
}

export {
  addDaysToYmd,
  addMonthsToYmd,
  diffCalendarDaysYmd,
  getMonthBoundsYmd,
  getTodayYmdInTimeZone,
  getWeekBoundsYmd,
};
