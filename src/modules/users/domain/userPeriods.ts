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

function tryParseSlashDmyToYmd(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const clean = raw.trim();
  const match = /^(\d{1,2})\/(\d{1,2})\/(\d{4})(?:[\s,T].*)?$/.exec(clean);
  if (!match) return null;
  const day = Number(match[1]);
  const month = Number(match[2]);
  const year = Number(match[3]);
  if (
    !Number.isInteger(day) ||
    !Number.isInteger(month) ||
    !Number.isInteger(year) ||
    year < 1900 ||
    year > 2100 ||
    month < 1 ||
    month > 12 ||
    day < 1 ||
    day > 31
  ) {
    return null;
  }
  const probe = new Date(Date.UTC(year, month - 1, day));
  if (
    probe.getUTCFullYear() !== year ||
    probe.getUTCMonth() !== month - 1 ||
    probe.getUTCDate() !== day
  ) {
    return null;
  }
  return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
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
    if (cand === undefined || cand === null || cand === '') continue;
    const slashYmd = tryParseSlashDmyToYmd(cand);
    if (slashYmd) {
      return slashYmd;
    }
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

export function formatUsersPeriodAdditionsLabel(period: UsersPeriod, count: number): string {
  const singular = Math.abs(Math.round(Number(count) || 0)) === 1;
  switch (period) {
    case 'today':
      return singular ? 'incorporado hoy' : 'incorporados hoy';
    case 'this_week':
      return singular ? 'incorporado esta semana' : 'incorporados esta semana';
    case 'last_week':
      return singular ? 'incorporado semana ant.' : 'incorporados semana ant.';
    case 'this_month':
      return singular ? 'incorporado este mes' : 'incorporados este mes';
    case 'last_month':
      return singular ? 'incorporado mes ant.' : 'incorporados mes ant.';
    case 'total':
    default:
      return '';
  }
}

export function buildUsersKpiSnapshot(params: {
  resolution: UsersPeriodResolution;
  currentBucket: ComplexUserStatsBucketDoc;
  previousBucket: ComplexUserStatsBucketDoc;
  totalBucket?: ComplexUserStatsBucketDoc;
}): UsersKpiSnapshot {
  const { resolution, currentBucket, previousBucket, totalBucket } = params;
  const isTotalPeriod = resolution.period === 'total' || resolution.grain === 'total';
  const compareLabel = isTotalPeriod ? '' : resolution.compareLabel;

  const totalRegisteredUsers = Math.max(
    0,
    Math.round(
      Number(totalBucket ? totalBucket.newUsersCount : currentBucket.newUsersCount) || 0
    )
  );
  const periodAdditions = isTotalPeriod
    ? null
    : Math.max(0, Math.round(Number(currentBucket.newUsersCount) || 0));
  const periodAdditionsLabel =
    periodAdditions === null ? '' : formatUsersPeriodAdditionsLabel(resolution.period, periodAdditions);

  const makeComparisonCard = (
    key: 'activos' | 'organizadores',
    label: 'Activos' | 'Organizadores',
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
    totalBucket,
    timeZone: resolution.timeZone,
    cards: [
      {
        key: 'usuarios',
        label: 'Usuarios',
        value: totalRegisteredUsers,
        previousValue: 0,
        badge: null,
        periodAdditions,
        periodAdditionsLabel,
      },
      makeComparisonCard('activos', 'Activos', currentBucket.activePlayersCount, previousBucket.activePlayersCount),
      makeComparisonCard('organizadores', 'Organizadores', currentBucket.organizersCount, previousBucket.organizersCount),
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
