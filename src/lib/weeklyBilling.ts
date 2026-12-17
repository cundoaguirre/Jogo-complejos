/**
 * Módulo de Liquidación Semanal (10% sobre turnos jugados) y Configuración de Cobro Jogo SaaS
 * 
 * Zona horaria: 'America/Argentina/Buenos_Aires' (UTC-3).
 * Reglas de ciclo:
 * - Complejo 'active' con 'activatedAt' válido (en 'trial' no genera obligaciones).
 * - Primer período: desde 'activatedAt' hasta el domingo siguiente a las 23:59:59.
 * - Períodos siguientes: Lunes 00:00:00 a Domingo 23:59:59.
 * - Vencimiento: Lunes inmediato siguiente (YYYY-MM-DD).
 * - ID determinístico: obl_${complexId}_${startDateStr}_${endDateStr}
 */

import { collection, doc, onSnapshot, serverTimestamp, writeBatch } from 'firebase/firestore';
import { db, FIREBASE_ENVIRONMENT } from './firebase';
import { SUPPORT_CONFIG } from '../config/support';
import { resolveWhatsappDigits } from '../shared/phone';
import {
  addDaysToYmd,
  DEFAULT_COMPLEX_TIMEZONE,
  diffCalendarDaysYmd,
  extractCalendarYmdInTimeZone,
  formatCalendarDateEs,
  formatYmd,
  getComplexDayBoundsUtcMs,
  getTodayYmdInTimeZone,
  getWeekdayIndexFromYmd,
  isValidYmd,
  normalizeComplexSchedule,
  parseYmdParts,
  resolveTemporalTimeZone,
  utcMsToZonedParts,
  type BookingTemporalContext,
  type TemporalContext,
} from '../shared/temporal';
import { isBookingPlayed as isBookingPlayedTemporal } from './userMetrics';
import {
  getSessionGeneration,
  instrumentedOnSnapshot,
  isSessionGenerationCurrent,
  registerSessionResetHandler,
} from '../shared/data';
import { markBookingsCacheStale, patchBookingsInCache } from './bookings';
import type { Match } from '../types';
import jsPDF from 'jspdf';
import autoTable from 'jspdf-autotable';

export interface BillingConfig {
  accountHolder: string;
  alias: string;
  cvu: string;
  whatsappNumber: string;
  email?: string;
  appUrl?: string;
  publicAppUrl?: string;
  updatedAt?: string;
}

export type BillingNoticeTrack = 'subscription' | 'commission';

export interface WeeklyPaymentObligation {
  id: string; // obl_${complexId}_${startDateStr}_${endDateStr} o sub_${complexId}_...
  complexId: string;
  complexName: string;
  startDateStr: string; // YYYY-MM-DD
  endDateStr: string;   // YYYY-MM-DD
  dueDateStr: string;   // YYYY-MM-DD
  gmv: number;
  originalAmountDue: number;
  amountPaid: number;
  remainingBalance: number;
  status: 'paid' | 'pending' | 'partial';
  daysAfterDue: number;
  playedBookings: Match[];
  track?: BillingNoticeTrack;
  commissionPercent?: number;
}

export type NoticeModalType = 'trial' | 'monday' | 'tuesday' | 'wednesday';

export interface BillingNoticeState {
  type: NoticeModalType | null;
  noticeTrack: BillingNoticeTrack | null;
  obligation: WeeklyPaymentObligation | null;
  trialDaysRemaining: number | null;
  isBlockedByDebt: boolean;
  blockingObligation: WeeklyPaymentObligation | null;
  totalDebt: number;
  totalOverdueDebt: number;
  unpaidObligations: WeeklyPaymentObligation[];
  overdueObligations: WeeklyPaymentObligation[];
  subscriptionObligations: WeeklyPaymentObligation[];
  commissionObligations: WeeklyPaymentObligation[];
}

// ---------------------------------------------------------------------------
// Helpers de Fecha y Zona Horaria (delegados a src/shared/temporal)
// ---------------------------------------------------------------------------

/**
 * Obtiene los componentes de fecha y hora actuales en la zona horaria del complejo
 * (por defecto 'America/Argentina/Buenos_Aires').
 */
export function getArgentinaNowComponents(
  d: Date = new Date(),
  context: TemporalContext = DEFAULT_COMPLEX_TIMEZONE
) {
  const tz = resolveTemporalTimeZone(context);
  const utcMs = d instanceof Date && Number.isFinite(d.getTime()) ? d.getTime() : Date.now();
  const parts = utcMsToZonedParts(utcMs, tz);

  return {
    year: parts.year,
    month: parts.month,
    day: parts.day,
    hour: parts.hour,
    minute: parts.minute,
    second: parts.second,
    dateStr: parts.ymd,
    timeStr: parts.hhmm,
  };
}

/**
 * Devuelve la fecha actual en formato YYYY-MM-DD en la zona horaria indicada (por defecto Argentina).
 */
export function getArgentinaTodayStr(
  context: TemporalContext = DEFAULT_COMPLEX_TIMEZONE,
  nowMs: number = Date.now()
): string {
  return getTodayYmdInTimeZone(resolveTemporalTimeZone(context), nowMs);
}

/**
 * Formatea una fecha YYYY-MM-DD a DD/MM (ej: 12/10).
 */
export function formatDDMM(dateStr: string): string {
  if (!dateStr) return '';
  return formatCalendarDateEs(dateStr, 'dd_mm', dateStr);
}

/**
 * Formatea una fecha YYYY-MM-DD a DD/MM/YYYY (ej: 12/10/2026).
 */
export function formatDDMMYYYY(dateStr: string): string {
  if (!dateStr) return '';
  return formatCalendarDateEs(dateStr, 'dd_mm_yyyy', dateStr);
}

/**
 * Formatea un importe numérico en formato de moneda argentina (ej: $ 15.000).
 */
export function formatCurrencyARS(amount: number): string {
  const num = Math.round(Number(amount) || 0);
  return new Intl.NumberFormat('es-AR', {
    style: 'currency',
    currency: 'ARS',
    maximumFractionDigits: 0
  }).format(num);
}

/**
 * Convierte YYYY, MM, DD al timestamp UTC correspondiente a las 23:59:59.999
 * en la zona horaria del complejo (maneja DST de forma exacta vía shared/temporal).
 */
function argEndOfDayMs(
  y: number,
  m: number,
  d: number,
  context: TemporalContext = DEFAULT_COMPLEX_TIMEZONE
): number {
  return getComplexDayBoundsUtcMs(formatYmd(y, m, d), resolveTemporalTimeZone(context)).endMs;
}

/**
 * Suma días a una fecha (año, mes 1-indexed, día) de forma segura.
 */
function addDays(y: number, m: number, d: number, days: number) {
  const nextYmd = addDaysToYmd(formatYmd(y, m, d), days);
  return parseYmdParts(nextYmd)!;
}

function dateToStr(y: number, m: number, d: number): string {
  return formatYmd(y, m, d);
}

function getDayOfWeek(y: number, m: number, d: number): number {
  return getWeekdayIndexFromYmd(formatYmd(y, m, d)); // 0 = Sunday, 1 = Monday ...
}

/**
 * Calcula la diferencia en días enteros entre todayStr (YYYY-MM-DD) y dueStr (YYYY-MM-DD).
 */
export function diffInDays(todayStr: string, dueStr: string): number {
  if (!isValidYmd(todayStr) || !isValidYmd(dueStr)) {
    const [ty, tm, td] = todayStr.split('-').map(Number);
    const [dy, dm, dd] = dueStr.split('-').map(Number);
    return Math.round((Date.UTC(ty, tm - 1, td) - Date.UTC(dy, dm - 1, dd)) / 86400000);
  }
  return diffCalendarDaysYmd(todayStr, dueStr);
}

// ---------------------------------------------------------------------------
// 1. Fuente de Verdad de Datos de Cobro y WhatsApp (settings/billing_config)
// ---------------------------------------------------------------------------

export const DEFAULT_BILLING_CONFIG: BillingConfig = {
  accountHolder: '',
  alias: '',
  cvu: '',
  whatsappNumber: SUPPORT_CONFIG.whatsappNumber || '',
  email: SUPPORT_CONFIG.email || 'soporte@jogo.app',
};

type SharedBillingChannel<T> = ((key: string, cb: (value: T) => void) => () => void) & {
  getCached: (key: string) => T | undefined;
  clear: () => void;
};

const registeredBillingChannelClearers = new Set<() => void>();

function createBillingSharedChannel<T>(
  subscribeUpstream: (key: string, emit: (value: T) => void) => () => void
): SharedBillingChannel<T> {
  const channels = new Map<
    string,
    {
      listeners: Set<(value: T) => void>;
      hasValue: boolean;
      lastValue?: T;
      unsub?: () => void;
      sessionGeneration: number;
      disposed: boolean;
    }
  >();

  const subscribe = ((key: string, cb: (value: T) => void) => {
    const callerGen = getSessionGeneration();
    let ch = channels.get(key);
    if (ch && (ch.disposed || ch.sessionGeneration !== callerGen)) {
      ch = undefined;
    }

    if (!ch) {
      const owned = {
        listeners: new Set<(value: T) => void>(),
        hasValue: false,
        sessionGeneration: callerGen,
        disposed: false,
      } as {
        listeners: Set<(value: T) => void>;
        hasValue: boolean;
        lastValue?: T;
        unsub?: () => void;
        sessionGeneration: number;
        disposed: boolean;
      };
      ch = owned;
      channels.set(key, owned);

      const upstreamUnsub = subscribeUpstream(key, (value: T) => {
        const entry = channels.get(key);
        if (
          !entry ||
          entry !== owned ||
          entry.disposed ||
          !isSessionGenerationCurrent(entry.sessionGeneration)
        ) {
          return;
        }
        entry.hasValue = true;
        entry.lastValue = value;
        entry.listeners.forEach((listener) => {
          if (entry.disposed || !isSessionGenerationCurrent(entry.sessionGeneration)) {
            return;
          }
          try {
            listener(value);
          } catch (err) {
            console.warn('[Billing] Listener error:', err);
          }
        });
      });

      if (
        owned.disposed ||
        channels.get(key) !== owned ||
        !isSessionGenerationCurrent(owned.sessionGeneration)
      ) {
        try {
          upstreamUnsub?.();
        } catch {}
      } else {
        owned.unsub = upstreamUnsub;
      }
    }

    ch.listeners.add(cb);
    if (ch.hasValue && !ch.disposed && isSessionGenerationCurrent(ch.sessionGeneration)) {
      try {
        cb(ch.lastValue as T);
      } catch (err) {
        console.warn('[Billing] Replay error:', err);
      }
    }

    const captured = ch;
    return () => {
      captured.listeners.delete(cb);
      if (captured.listeners.size === 0) {
        captured.disposed = true;
        const upstream = captured.unsub;
        captured.unsub = undefined;
        if (channels.get(key) === captured) {
          channels.delete(key);
        }
        try {
          upstream?.();
        } catch {}
      }
    };
  }) as SharedBillingChannel<T>;

  subscribe.getCached = (key: string): T | undefined => {
    const ch = channels.get(key);
    if (!ch || ch.disposed || !ch.hasValue || !isSessionGenerationCurrent(ch.sessionGeneration)) {
      return undefined;
    }
    return ch.lastValue;
  };

  subscribe.clear = (): void => {
    const entries = Array.from(channels.entries());
    channels.clear();
    for (const [, entry] of entries) {
      entry.disposed = true;
      entry.listeners.clear();
      const upstream = entry.unsub;
      entry.unsub = undefined;
      try {
        upstream?.();
      } catch {}
    }
  };

  registeredBillingChannelClearers.add(subscribe.clear);
  return subscribe;
}

const sharedBillingConfigChannel = createBillingSharedChannel<BillingConfig>((_key, emit) => {
  const configRef = doc(db, 'settings', 'billing_config');
  return instrumentedOnSnapshot(
    configRef,
    (snap) => {
      if (!snap.exists()) {
        emit({
          accountHolder: '',
          alias: '',
          cvu: '',
          whatsappNumber: (SUPPORT_CONFIG.whatsappNumber || '').trim(),
          email: (SUPPORT_CONFIG.email || 'soporte@jogo.app').trim(),
        });
        return;
      }

      const data = snap.data() || {};
      const accountHolder = (data.accountHolder || '').toString().trim();
      const alias = (data.alias || '').toString().trim();
      const cvu = (data.cvu || data.cbu || '').toString().trim();
      const rawWa = (data.whatsappNumber || '').toString().trim();
      const whatsappNumber = rawWa || (SUPPORT_CONFIG.whatsappNumber || '').trim();
      const rawEmail = (data.email || '').toString().trim();
      const email = rawEmail || (SUPPORT_CONFIG.email || 'soporte@jogo.app').trim();
      const rawAppUrl = (data.publicAppUrl || data.appUrl || '').toString().trim();

      emit({
        accountHolder,
        alias,
        cvu,
        whatsappNumber,
        email,
        ...(rawAppUrl ? { appUrl: rawAppUrl, publicAppUrl: rawAppUrl } : {}),
        updatedAt: data.updatedAt ? String(data.updatedAt) : undefined,
      });
    },
    (err) => {
      console.warn('[Billing] Error listening to settings/billing_config:', err);
      emit({
        accountHolder: '',
        alias: '',
        cvu: '',
        whatsappNumber: (SUPPORT_CONFIG.whatsappNumber || '').trim(),
        email: (SUPPORT_CONFIG.email || 'soporte@jogo.app').trim(),
      });
    },
    {
      module: 'billing',
      operation: 'subscribe_billing_config',
      collection: 'settings',
      isDocumentRef: true,
      onSnapshotImpl: onSnapshot,
    }
  );
});

const sharedComplexPaymentObligationsChannel = createBillingSharedChannel<any[]>((targetId, emit) => {
  const cleanId = String(targetId || '').trim();
  if (!cleanId) {
    emit([]);
    return () => {};
  }
  const oblColRef = collection(db, 'complejos', cleanId, 'payment_obligations');
  return instrumentedOnSnapshot(
    oblColRef,
    (snapshot) => {
      const items = snapshot.docs.map((d) => ({
        id: d.id,
        ...d.data(),
      }));
      emit(items);
    },
    (err) => {
      console.warn('[Billing] Error listening to payment_obligations:', err);
      emit([]);
    },
    {
      module: 'billing',
      operation: 'subscribe_payment_obligations',
      collection: 'payment_obligations',
      complexId: cleanId,
      onSnapshotImpl: onSnapshot,
    }
  );
});

/**
 * Suscripción en tiempo real compartida y aislada por sesión al documento settings/billing_config.
 */
export function subscribeBillingConfig(onUpdate: (config: BillingConfig) => void): () => void {
  return sharedBillingConfigChannel('default', onUpdate);
}

export function getCachedBillingConfig(): BillingConfig | undefined {
  return sharedBillingConfigChannel.getCached('default');
}

/**
 * Suscripción en tiempo real compartida y aislada por sesión a complejos/{complexId}/payment_obligations.
 */
export function subscribeComplexPaymentObligations(
  complexId: string,
  onUpdate: (obligations: any[]) => void
): () => void {
  const cleanId = String(complexId || '').trim();
  if (!cleanId) {
    onUpdate([]);
    return () => {};
  }
  return sharedComplexPaymentObligationsChannel(cleanId, onUpdate);
}

export function getCachedComplexPaymentObligations(complexId: string): any[] | undefined {
  const cleanId = String(complexId || '').trim();
  if (!cleanId) return undefined;
  return sharedComplexPaymentObligationsChannel.getCached(cleanId);
}

export function resetWeeklyBillingSubscriptionsForTests(): void {
  registeredBillingChannelClearers.forEach((clearFn) => {
    try {
      clearFn();
    } catch {}
  });
}

// ---------------------------------------------------------------------------
// 2. Cálculo de Períodos Semanales y Liquidaciones Devengadas
// ---------------------------------------------------------------------------

interface RawPeriod {
  startDateStr: string;
  endDateStr: string;
  dueDateStr: string;
  endTimestampMs: number;
}

/**
 * Calcula todos los períodos semanales cerrados (cuyo domingo 23:59:59 en Argentina ya pasó)
 * desde activatedAt hasta la fecha actual.
 */
export function computeClosedWeeklyPeriods(
  activatedAt: any,
  now: Date = new Date(),
  context: TemporalContext = DEFAULT_COMPLEX_TIMEZONE
): RawPeriod[] {
  if (!activatedAt) return [];

  const tz = resolveTemporalTimeZone(context);
  const actYmd = extractCalendarYmdInTimeZone(activatedAt, tz);
  if (!actYmd) return [];
  const actComp = parseYmdParts(actYmd);
  if (!actComp) return [];

  const nowMs = now instanceof Date && Number.isFinite(now.getTime()) ? now.getTime() : Date.now();
  const periods: RawPeriod[] = [];

  // Encontrar el domingo de la semana en la que cayó activatedAt
  const dow = getDayOfWeek(actComp.year, actComp.month, actComp.day);
  const daysToSunday = (7 - dow) % 7;
  let curSunday = addDays(actComp.year, actComp.month, actComp.day, daysToSunday);

  // Evitamos loop infinito con salvaguarda máxima de 520 semanas (10 años)
  let loopCount = 0;
  while (loopCount < 520) {
    loopCount++;
    const endMs = argEndOfDayMs(curSunday.year, curSunday.month, curSunday.day, tz);
    if (endMs >= nowMs) {
      // El domingo de este período aún no cerró; la semana está en curso
      break;
    }

    // La semana corre canónicamente de lunes a domingo
    const curMonday = addDays(curSunday.year, curSunday.month, curSunday.day, -6);
    const dueMonday = addDays(curSunday.year, curSunday.month, curSunday.day, 1);
    periods.push({
      startDateStr: dateToStr(curMonday.year, curMonday.month, curMonday.day),
      endDateStr: dateToStr(curSunday.year, curSunday.month, curSunday.day),
      dueDateStr: dateToStr(dueMonday.year, dueMonday.month, dueMonday.day),
      endTimestampMs: endMs
    });

    // Siguiente período corre de lunes a domingo (próximo domingo)
    curSunday = addDays(dueMonday.year, dueMonday.month, dueMonday.day, 6);
  }

  return periods;
}

/**
 * Evalúa si un período semanal ya cerró en la zona horaria del complejo (el domingo a las 23:59:59.999 ya transcurrió).
 * Si la semana está en curso o en el futuro, devuelve false (la semana actual nunca se suma a la deuda vencida).
 */
export function isPeriodClosed(
  endDateStr: string,
  now: Date = new Date(),
  context: TemporalContext = DEFAULT_COMPLEX_TIMEZONE
): boolean {
  if (!endDateStr) return false;
  const tz = resolveTemporalTimeZone(context);
  if (isValidYmd(endDateStr.trim())) {
    const endMs = getComplexDayBoundsUtcMs(endDateStr.trim(), tz).endMs;
    const nowMs = now instanceof Date && Number.isFinite(now.getTime()) ? now.getTime() : Date.now();
    return endMs < nowMs;
  }
  const parts = endDateStr.split('-').map(Number);
  if (parts.length < 3 || isNaN(parts[0]) || isNaN(parts[1]) || isNaN(parts[2])) return false;
  const endMs = argEndOfDayMs(parts[0], parts[1], parts[2], tz);
  return endMs < now.getTime();
}

/**
 * Suma los saldos pendientes de todas las obligaciones semanales impagas del complejo.
 */
export function calculateTotalWeeklyDebt(obligations: WeeklyPaymentObligation[]): number {
  if (!Array.isArray(obligations)) return 0;
  return obligations.reduce((sum, o) => {
    const bal = Number(o?.remainingBalance || 0);
    return sum + (bal > 0 ? bal : 0);
  }, 0);
}

/**
 * Suma los saldos pendientes de las obligaciones vencidas (con daysAfterDue >= 3).
 */
export function calculateOverdueWeeklyDebt(obligations: WeeklyPaymentObligation[]): number {
  if (!Array.isArray(obligations)) return 0;
  return obligations.reduce((sum, o) => {
    if (o && Number(o.daysAfterDue) >= 3) {
      const bal = Number(o.remainingBalance || 0);
      return sum + (bal > 0 ? bal : 0);
    }
    return sum;
  }, 0);
}

export interface NormalizedErpPeriod {
  startDateStr: string;
  endDateStr: string;
  dueDateStr?: string;
  originalAmountDue?: number;
  amountPaid: number;
  remainingBalance?: number;
  status?: string;
  track?: BillingNoticeTrack;
  isExplicitTrack?: boolean;
  gmv?: number;
}

export function isSubscriptionErpItem(item: any, key?: string): boolean {
  const track = String(item?.track || '').toLowerCase().trim();
  const type = String(item?.type || item?.obligationType || item?.kind || item?.periodType || '').toLowerCase().trim();
  const idStr = String(item?.id || item?.periodId || key || '').toLowerCase().trim();
  return (
    track === 'subscription' ||
    type === 'subscription' ||
    type === 'monthly' ||
    type === 'plan_jogo' ||
    idStr.startsWith('sub_') ||
    idStr.startsWith('plan_') ||
    idStr.startsWith('monthly_')
  );
}

function isExplicitCommissionErpItem(item: any, key?: string): boolean {
  const track = String(item?.track || '').toLowerCase().trim();
  const type = String(item?.type || item?.obligationType || item?.kind || item?.periodType || '').toLowerCase().trim();
  const idStr = String(item?.id || item?.periodId || key || '').toLowerCase().trim();
  if (track && track !== 'commission') return false;
  return (
    track === 'commission' ||
    type === 'commission' ||
    idStr.startsWith('comm_') ||
    idStr.startsWith('obl_') ||
    item?.originalAmountDue !== undefined ||
    item?.amountDue !== undefined ||
    item?.monto !== undefined ||
    item?.total !== undefined ||
    item?.amount !== undefined ||
    item?.remainingBalance !== undefined ||
    item?.saldoPendiente !== undefined
  );
}

/**
 * Convierte cualquier representación de fecha (string YYYY-MM-DD, ISO, Timestamp Firestore, Date) a 'YYYY-MM-DD'
 * en la zona horaria del complejo (sin depender de la zona horaria del dispositivo).
 */
export function toYmdString(
  val: any,
  context: TemporalContext = DEFAULT_COMPLEX_TIMEZONE
): string | null {
  if (!val) return null;
  const tz = resolveTemporalTimeZone(context);
  const extracted = extractCalendarYmdInTimeZone(val, tz);
  if (extracted) return extracted;
  if (typeof val === 'string') {
    const trimmed = val.trim();
    if (/^\d{4}-\d{2}-\d{2}/.test(trimmed)) return trimmed.substring(0, 10);
  }
  return null;
}

/**
 * Determina de forma unívoca si un registro de período del ERP fue marcado como pagado.
 * Reconoce formatos actuales y heredados (status === 'paid'/'pagado', isPaid === true, paid === true,
 * remainingBalance === 0, saldoPendiente === 0, etc.).
 */
export function isErpItemPaid(item: any): boolean {
  if (!item) return false;
  if (item.isPaid === true || item.paid === true || item.pagado === true || item.saldado === true) {
    return true;
  }
  const rawStatus = String(item.status || item.estado || item.paymentStatus || item.payment_status || '').toLowerCase().trim();
  if (['paid', 'pagado', 'saldado', 'saldada', 'completed', 'completo', 'finalizado'].includes(rawStatus)) {
    return true;
  }
  const rem = item.remainingBalance ?? item.saldoPendiente ?? item.saldo ?? item.balance ?? item.pendingBalance;
  if (rem !== undefined && rem !== null && rem !== '' && Number(rem) === 0) {
    return true;
  }
  const paid = item.amountPaid ?? item.totalPaid ?? item.montoPagado ?? item.paidAmount;
  const due = item.originalAmountDue ?? item.amountDue ?? item.monto ?? item.total ?? item.amount;
  if (paid !== undefined && due !== undefined && Number(due) > 0 && Number(paid) >= Number(due)) {
    return true;
  }
  return false;
}

/**
 * Extrae y parsea fechas de inicio y fin (YYYY-MM-DD) de cualquier formato de registro ERP.
 * Si alguna fecha falta, deduce la contraparte asegurando semanas canónicas (lunes a domingo).
 */
export function parsePeriodDates(item: any, key?: string): { startDateStr: string; endDateStr: string } | null {
  if (!item && !key) return null;

  let start = toYmdString(
    item?.startDateStr || item?.startDate || item?.start || item?.from || item?.fechaInicio || item?.periodStart
  );
  let end = toYmdString(
    item?.endDateStr || item?.endDate || item?.end || item?.to || item?.fechaFin || item?.periodEnd
  );

  if (!start || !end) {
    const idOrKey = String(item?.id || item?.periodId || item?.period || key || '');
    const match = idOrKey.match(/(\d{4}-\d{2}-\d{2})[_\-/ ]+(\d{4}-\d{2}-\d{2})/);
    if (match) {
      start = start || match[1];
      end = end || match[2];
    }
  }

  // Si tenemos fecha fin (domingo) pero no fecha inicio, deducir lunes canónico 6 días antes
  if (!start && end) {
    const [ey, em, ed] = end.split('-').map(Number);
    if (!isNaN(ey) && !isNaN(em) && !isNaN(ed)) {
      const mon = addDays(ey, em, ed, -6);
      start = dateToStr(mon.year, mon.month, mon.day);
    }
  }

  // Si tenemos fecha inicio (lunes) pero no fecha fin, deducir domingo canónico 6 días después
  if (start && !end) {
    const [sy, sm, sd] = start.split('-').map(Number);
    if (!isNaN(sy) && !isNaN(sm) && !isNaN(sd)) {
      const sun = addDays(sy, sm, sd, 6);
      end = dateToStr(sun.year, sun.month, sun.day);
    }
  }

  if (start && end) {
    return { startDateStr: start.trim(), endDateStr: end.trim() };
  }
  return null;
}

/**
 * Normaliza y deduplica las obligaciones semanales (Carril B) registradas en el ERP
 * (en paymentObligations, paymentPeriods o subcolección payment_obligations),
 * excluyendo los registros mensuales de Plan Jogo (Carril A).
 */
export function extractNormalizedErpObligations(
  complexDoc: any,
  subcollectionObligations: any[] = []
): Map<string, NormalizedErpPeriod> {
  const map = new Map<string, NormalizedErpPeriod>();
  const mapByEnd = new Map<string, NormalizedErpPeriod>();
  if (!complexDoc && (!Array.isArray(subcollectionObligations) || subcollectionObligations.length === 0)) {
    return map;
  }

  const sources: Array<{ src: any; name: string }> = [
    { src: complexDoc?.paymentObligations, name: 'paymentObligations' },
    { src: complexDoc?.paymentPeriods, name: 'paymentPeriods' },
    { src: subcollectionObligations, name: 'payment_obligations' }
  ];

  for (const { src } of sources) {
    if (!src) continue;

    const entries: any[] = [];
    if (Array.isArray(src)) {
      for (const item of src) {
        if (item && typeof item === 'object') entries.push({ item, key: item.id || item.periodId });
      }
    } else if (typeof src === 'object') {
      for (const [k, v] of Object.entries(src)) {
        if (v && typeof v === 'object') entries.push({ item: v, key: k });
      }
    }

    for (const { item, key } of entries) {
      if (isSubscriptionErpItem(item, key)) continue;

      const dates = parsePeriodDates(item, key);
      if (!dates) continue;
      const periodKey = `${dates.startDateStr}_${dates.endDateStr}`;

      const rawDue = item.originalAmountDue ?? item.amountDue ?? item.monto ?? item.total ?? item.amount ?? item.totalAmount ?? item.montoTotal;
      const origDue = rawDue !== undefined && rawDue !== null && rawDue !== '' ? Number(rawDue) : undefined;

      const rawPaid = item.amountPaid ?? item.totalPaid ?? item.montoPagado ?? item.paidAmount ?? item.pagadoMonto;
      let paid = Math.max(0, Number(rawPaid || 0));

      const rawRem = item.remainingBalance ?? item.saldoPendiente ?? item.saldo ?? item.balance ?? item.pendingBalance;
      let rem = rawRem !== undefined && rawRem !== null && rawRem !== '' ? Math.max(0, Number(rawRem)) : undefined;

      const itemPaid = isErpItemPaid(item);
      const explicitTrack = isExplicitCommissionErpItem(item, key);
      const itemGmv = item.gmv !== undefined && item.gmv !== null ? Number(item.gmv) : undefined;

      if (itemPaid) {
        rem = 0;
        if (origDue !== undefined && origDue > 0 && paid < origDue) {
          paid = origDue;
        }
      } else if (rem === undefined && origDue !== undefined) {
        rem = Math.max(0, origDue - paid);
      }

      const itemStatus: 'paid' | 'pending' | 'partial' = itemPaid || rem === 0
        ? 'paid'
        : (paid > 0 ? 'partial' : (item.status ? String(item.status).toLowerCase().trim() as any : 'pending'));

      const existing = map.get(periodKey) || mapByEnd.get(dates.endDateStr);
      if (!existing) {
        const normalized: NormalizedErpPeriod = {
          startDateStr: dates.startDateStr,
          endDateStr: dates.endDateStr,
          dueDateStr: toYmdString(item.dueDateStr || item.dueDate || item.fechaVencimiento) || undefined,
          originalAmountDue: origDue,
          amountPaid: paid,
          remainingBalance: rem,
          status: itemStatus,
          track: 'commission',
          isExplicitTrack: explicitTrack,
          gmv: itemGmv
        };
        map.set(periodKey, normalized);
        mapByEnd.set(dates.endDateStr, normalized);
      } else {
        existing.isExplicitTrack = Boolean(existing.isExplicitTrack || explicitTrack);
        if (itemGmv !== undefined) existing.gmv = itemGmv;

        if (itemPaid || rem === 0 || existing.remainingBalance === 0 || existing.status === 'paid') {
          existing.remainingBalance = 0;
          existing.status = 'paid';
          existing.originalAmountDue = origDue ?? existing.originalAmountDue;
          const targetTotal = Math.max(existing.originalAmountDue || 0, origDue || 0, existing.amountPaid, paid);
          existing.amountPaid = targetTotal;
        } else {
          existing.originalAmountDue = origDue ?? existing.originalAmountDue;
          existing.amountPaid = Math.max(existing.amountPaid, paid);

          if (rem !== undefined && existing.remainingBalance !== undefined) {
            existing.remainingBalance = Math.min(existing.remainingBalance, rem);
          } else if (rem !== undefined) {
            existing.remainingBalance = rem;
          }

          if (existing.originalAmountDue !== undefined && existing.amountPaid > 0) {
            existing.remainingBalance = Math.min(
              existing.remainingBalance ?? Infinity,
              Math.max(0, existing.originalAmountDue - existing.amountPaid)
            );
          }

          if (existing.remainingBalance === 0) {
            existing.status = 'paid';
          } else if (existing.amountPaid > 0) {
            existing.status = 'partial';
          } else {
            existing.status = 'pending';
          }
        }
      }
    }
  }

  return map;
}

/**
 * Extrae y concilia las obligaciones mensuales de Plan Jogo (Carril A) escritas por el ERP
 * en complexDoc.paymentObligations, complexDoc.paymentPeriods o complejos/{id}/payment_obligations.
 */
export function extractSubscriptionObligations(
  complexId: string,
  complexDoc: any,
  subcollectionObligations: any[] = [],
  now: Date = new Date()
): WeeklyPaymentObligation[] {
  if (!complexId || !complexDoc) return [];

  const rawStatus = (complexDoc.clientStatus || '').toString().toLowerCase().trim();
  if (rawStatus !== 'active') return [];

  const tz = resolveTemporalTimeZone(complexDoc);
  const nowArg = getArgentinaNowComponents(now, tz);
  const complexName = complexDoc.name || complexDoc.company || 'Mi Complejo';
  const defaultFee = Math.max(0, Number(complexDoc.monthlySubscriptionFee || 0));

  const sources: any[] = [
    complexDoc.paymentObligations,
    complexDoc.paymentPeriods,
    subcollectionObligations
  ];

  const byKey = new Map<string, WeeklyPaymentObligation>();

  for (const src of sources) {
    if (!src) continue;

    const entries: Array<{ item: any; key?: string }> = [];
    if (Array.isArray(src)) {
      for (const item of src) {
        if (item && typeof item === 'object') entries.push({ item, key: item.id || item.periodId });
      }
    } else if (typeof src === 'object') {
      for (const [k, v] of Object.entries(src)) {
        if (v && typeof v === 'object') entries.push({ item: v, key: k });
      }
    }

    for (const { item, key } of entries) {
      if (!isSubscriptionErpItem(item, key)) continue;

      let startDateStr = toYmdString(
        item.startDateStr || item.startDate || item.start || item.from || item.fechaInicio || item.periodStart || item.cycleStart,
        tz
      );
      let endDateStr = toYmdString(
        item.endDateStr || item.endDate || item.end || item.to || item.fechaFin || item.periodEnd || item.cycleEnd,
        tz
      );
      let dueDateStr = toYmdString(
        item.dueDateStr || item.dueDate || item.fechaVencimiento || item.dueAt,
        tz
      );

      if (!startDateStr || !endDateStr) {
        const idOrKey = String(item.id || item.periodId || key || '');
        const match = idOrKey.match(/(\d{4}-\d{2}-\d{2})[_\-/ ]+(\d{4}-\d{2}-\d{2})/);
        if (match) {
          startDateStr = startDateStr || match[1];
          endDateStr = endDateStr || match[2];
        }
      }

      if (startDateStr && !endDateStr) {
        const [sy, sm, sd] = startDateStr.split('-').map(Number);
        if (!isNaN(sy) && !isNaN(sm) && !isNaN(sd)) {
          const endObj = addDays(sy, sm, sd, 29);
          endDateStr = dateToStr(endObj.year, endObj.month, endObj.day);
        }
      }

      if (!startDateStr && endDateStr) {
        const [ey, em, ed] = endDateStr.split('-').map(Number);
        if (!isNaN(ey) && !isNaN(em) && !isNaN(ed)) {
          const startObj = addDays(ey, em, ed, -29);
          startDateStr = dateToStr(startObj.year, startObj.month, startObj.day);
        }
      }

      if (!dueDateStr && endDateStr) {
        const [ey, em, ed] = endDateStr.split('-').map(Number);
        if (!isNaN(ey) && !isNaN(em) && !isNaN(ed)) {
          const dueObj = addDays(ey, em, ed, 1);
          dueDateStr = dateToStr(dueObj.year, dueObj.month, dueObj.day);
        }
      }

      if (!dueDateStr && startDateStr) {
        dueDateStr = startDateStr;
      }

      if (!dueDateStr) continue;
      if (!startDateStr) startDateStr = dueDateStr;
      if (!endDateStr) {
        const [sy, sm, sd] = startDateStr.split('-').map(Number);
        const endObj = addDays(sy, sm, sd, 29);
        endDateStr = dateToStr(endObj.year, endObj.month, endObj.day);
      }

      const rawDue = item.originalAmountDue ?? item.amountDue ?? item.monto ?? item.total ?? item.amount ?? item.totalAmount ?? item.montoTotal;
      const origDue = rawDue !== undefined && rawDue !== null && rawDue !== ''
        ? Math.max(0, Number(rawDue))
        : defaultFee;

      const rawPaid = item.amountPaid ?? item.totalPaid ?? item.montoPagado ?? item.paidAmount ?? item.pagadoMonto;
      let amountPaid = Math.max(0, Number(rawPaid || 0));

      const rawRem = item.remainingBalance ?? item.saldoPendiente ?? item.saldo ?? item.balance ?? item.pendingBalance;
      let remainingBalance = rawRem !== undefined && rawRem !== null && rawRem !== ''
        ? Math.max(0, Number(rawRem))
        : Math.max(0, origDue - amountPaid);

      const itemPaid = isErpItemPaid(item);
      if (itemPaid || remainingBalance === 0 || origDue <= 0) {
        remainingBalance = 0;
        if (origDue > 0 && amountPaid < origDue) {
          amountPaid = origDue;
        }
      } else if (amountPaid > 0 && remainingBalance > Math.max(0, origDue - amountPaid)) {
        remainingBalance = Math.max(0, origDue - amountPaid);
      }

      const status: 'paid' | 'pending' | 'partial' = remainingBalance === 0 || origDue <= 0 || itemPaid
        ? 'paid'
        : (amountPaid > 0 ? 'partial' : 'pending');

      const daysAfterDue = diffInDays(nowArg.dateStr, dueDateStr);
      const docId = String(item.id || item.periodId || key || `sub_${complexId}_${startDateStr}_${endDateStr}`);
      const dedupeKey = `${startDateStr}_${endDateStr}_${dueDateStr}`;

      const existing = byKey.get(dedupeKey);
      if (!existing) {
        byKey.set(dedupeKey, {
          id: docId,
          complexId,
          complexName,
          startDateStr,
          endDateStr,
          dueDateStr,
          gmv: 0,
          originalAmountDue: origDue,
          amountPaid,
          remainingBalance,
          status,
          daysAfterDue,
          playedBookings: [],
          track: 'subscription'
        });
      } else {
        if (status === 'paid' || existing.status === 'paid' || remainingBalance === 0 || existing.remainingBalance === 0) {
          existing.remainingBalance = 0;
          existing.status = 'paid';
          existing.originalAmountDue = Math.max(existing.originalAmountDue, origDue);
          existing.amountPaid = Math.max(existing.amountPaid, amountPaid, existing.originalAmountDue);
        } else {
          existing.originalAmountDue = Math.max(existing.originalAmountDue, origDue);
          existing.amountPaid = Math.max(existing.amountPaid, amountPaid);
          existing.remainingBalance = Math.min(existing.remainingBalance, remainingBalance);
          existing.status = existing.amountPaid > 0 ? 'partial' : 'pending';
        }
      }
    }
  }

  return Array.from(byKey.values()).sort((a, b) => b.dueDateStr.localeCompare(a.dueDateStr));
}

/**
 * Normaliza las obligaciones registradas en el ERP (para retrocompatibilidad).
 */
export function extractErpObligations(complexDoc: any): Record<string, any> {
  const normMap = extractNormalizedErpObligations(complexDoc);
  const out: Record<string, any> = {};
  for (const [k, v] of normMap.entries()) {
    out[k] = v;
  }
  return out;
}

/**
 * Evalúa si una reserva está jugada y transcurrida en Argentina.
 */
export function isBookingPlayed(booking: Match, nowArg: { dateStr: string; timeStr: string }): boolean {
  if (!booking) return false;
  const status = String(booking.status || '').toLowerCase().trim();
  if (status === 'cancelado' || status === 'cancelled') return false;

  if (['jugado', 'completed', 'finalizado'].includes(status)) {
    return true;
  }

  // Si no está marcada como cancelada y su horario de fin ya pasó:
  const bookingDate = String(booking.date || '').trim();
  const bookingEndTime = String(booking.endTime || booking.end_time || '23:59').trim();

  if (!bookingDate) return false;

  if (bookingDate < nowArg.dateStr) {
    return true;
  }

  if (bookingDate === nowArg.dateStr && bookingEndTime <= nowArg.timeStr) {
    return true;
  }

  return false;
}

/**
 * Calcula todas las obligaciones semanales del Carril B (Turnos traídos por Jogo: createdSource === 'jogo')
 * cruzando con /bookings y aplicando la conciliación soberana con el ERP.
 * Si una semana cerrada tuvo $0 en turnos de Jogo, no genera deuda ni se incluye como pendiente.
 */
export function calculateWeeklyObligations(
  complexId: string,
  complexDoc: any,
  bookings: Match[],
  now: Date = new Date(),
  subcollectionObligations: any[] = []
): WeeklyPaymentObligation[] {
  if (!complexId || !complexDoc) return [];

  const rawStatus = (complexDoc.clientStatus || '').toString().toLowerCase().trim();
  if (rawStatus !== 'active') {
    return [];
  }

  const activatedAt = complexDoc.activatedAt || complexDoc.activationDate || complexDoc.createdAt;
  if (!activatedAt && !complexDoc.paymentObligations && !complexDoc.paymentPeriods && subcollectionObligations.length === 0) {
    return [];
  }

  const tz = resolveTemporalTimeZone(complexDoc);
  const nowArg = getArgentinaNowComponents(now, tz);
  const erpMap = extractNormalizedErpObligations(complexDoc, subcollectionObligations);
  const complexName = complexDoc.name || complexDoc.company || 'Mi Complejo';
  const commissionPercent = Number(complexDoc?.weeklyCommissionPercent) || 10;
  const commissionRate = commissionPercent / 100;

  // Períodos semanales cerrados calculados desde activatedAt
  const closedPeriods = activatedAt ? computeClosedWeeklyPeriods(activatedAt, now, tz) : [];

  // Mapear períodos únicos por su clave canónica: ${startDateStr}_${endDateStr}
  const uniquePeriods = new Map<string, RawPeriod>();
  const endDateToKey = new Map<string, string>();

  for (const p of closedPeriods) {
    const key = `${p.startDateStr}_${p.endDateStr}`;
    uniquePeriods.set(key, p);
    endDateToKey.set(p.endDateStr, key);
  }

  // Incorporar períodos adicionales del ERP que ya estén cerrados
  for (const [periodKey, erpItem] of erpMap.entries()) {
    const existingKey = uniquePeriods.has(periodKey) ? periodKey : endDateToKey.get(erpItem.endDateStr);
    if (!existingKey) {
      if (isPeriodClosed(erpItem.endDateStr, now, tz)) {
        const [ey, em, ed] = erpItem.endDateStr.split('-').map(Number);
        const dueMonday = addDays(ey, em, ed, 1);
        const dueDateStr = erpItem.dueDateStr || dateToStr(dueMonday.year, dueMonday.month, dueMonday.day);
        const endMs = argEndOfDayMs(ey, em, ed, tz);

        const newPeriod = {
          startDateStr: erpItem.startDateStr,
          endDateStr: erpItem.endDateStr,
          dueDateStr,
          endTimestampMs: endMs
        };
        uniquePeriods.set(periodKey, newPeriod);
        endDateToKey.set(erpItem.endDateStr, periodKey);
      }
    } else if (existingKey !== periodKey) {
      const old = uniquePeriods.get(existingKey)!;
      uniquePeriods.delete(existingKey);
      uniquePeriods.set(periodKey, {
        startDateStr: erpItem.startDateStr,
        endDateStr: erpItem.endDateStr,
        dueDateStr: erpItem.dueDateStr || old.dueDateStr,
        endTimestampMs: old.endTimestampMs
      });
      endDateToKey.set(erpItem.endDateStr, periodKey);
    }
  }

  if (uniquePeriods.size === 0) return [];

  const results: WeeklyPaymentObligation[] = [];

  for (const period of uniquePeriods.values()) {
    if (!isPeriodClosed(period.endDateStr, now, tz)) {
      continue;
    }

    const periodKey = `${period.startDateStr}_${period.endDateStr}`;
    const periodId = `obl_${complexId}_${periodKey}`;

    // Filtrar ÚNICAMENTE reservas jugadas del complejo traídas por Jogo (createdSource === 'jogo')
    const playedInPeriod: Match[] = [];
    let periodGmv = 0;

    for (const b of bookings) {
      const bComplex = b.complexId;
      if (bComplex && bComplex !== complexId) continue;

      const source = b.createdSource === 'jogo' ? 'jogo' : 'complejo';
      if (source !== 'jogo') continue;

      const bDate = extractCalendarYmdInTimeZone(
        b.date || (b as any).operationalDate || (b as any).startAt || b.start_time || b.startTime,
        tz
      ) || '';
      if (!bDate || bDate < period.startDateStr || bDate > period.endDateStr) continue;

      const bStatus = String(b.status || '').toLowerCase().trim();
      const bPlayed = bStatus === 'finalizado' || isBookingPlayedTemporal(b, now, complexDoc);
      if (bPlayed) {
        playedInPeriod.push(b);
        const price = Number(b.price || b.price_total || 0);
        if (price > 0) {
          periodGmv += price;
        }
      }
    }

    const erpMatch = erpMap.get(periodKey) || Array.from(erpMap.values()).find(e => e.endDateStr === period.endDateStr);

    // Si la semana cerrada tuvo $0 en turnos de Jogo, no generar deuda ni incluirla como obligación pendiente
    if (periodGmv <= 0 && !erpMatch?.isExplicitTrack) {
      continue;
    }

    const calculatedCommission = Math.round(periodGmv * commissionRate);

    let originalAmountDue = calculatedCommission;
    let amountPaid = 0;

    if (erpMatch) {
      if (erpMatch.originalAmountDue !== undefined && erpMatch.originalAmountDue >= 0) {
        originalAmountDue = erpMatch.originalAmountDue;
      }
      amountPaid = erpMatch.amountPaid >= 0 ? erpMatch.amountPaid : 0;
    }

    // Conciliación soberana con el ERP
    let remainingBalance: number;
    if (erpMatch && (erpMatch.status === 'paid' || erpMatch.remainingBalance === 0)) {
      remainingBalance = 0;
      if (originalAmountDue > 0 && amountPaid < originalAmountDue) {
        amountPaid = originalAmountDue;
      }
    } else if (erpMatch && erpMatch.remainingBalance !== undefined) {
      remainingBalance = Math.max(0, erpMatch.remainingBalance);
    } else {
      remainingBalance = Math.max(0, originalAmountDue - amountPaid);
    }

    if (amountPaid > 0 && remainingBalance > Math.max(0, originalAmountDue - amountPaid)) {
      remainingBalance = Math.max(0, originalAmountDue - amountPaid);
    }

    if (originalAmountDue <= 0 && remainingBalance <= 0) {
      continue;
    }

    let status: 'paid' | 'pending' | 'partial';
    if (remainingBalance === 0 || originalAmountDue <= 0 || (erpMatch && erpMatch.status === 'paid')) {
      remainingBalance = 0;
      status = 'paid';
    } else if (amountPaid > 0) {
      status = 'partial';
    } else {
      status = 'pending';
    }

    const daysAfterDue = diffInDays(nowArg.dateStr, period.dueDateStr);

    results.push({
      id: periodId,
      complexId,
      complexName,
      startDateStr: period.startDateStr,
      endDateStr: period.endDateStr,
      dueDateStr: period.dueDateStr,
      gmv: periodGmv,
      originalAmountDue,
      amountPaid,
      remainingBalance,
      status,
      daysAfterDue,
      playedBookings: playedInPeriod,
      track: 'commission',
      commissionPercent
    });
  }

  return results.sort((a, b) => b.startDateStr.localeCompare(a.startDateStr));
}

// ---------------------------------------------------------------------------
// 3. Reglas de Frecuencia Anti-Spam y Determinación de Aviso / Bloqueo
// ---------------------------------------------------------------------------

const STORAGE_KEYS = {
  dismissedNoticeDaily: (complexId: string, type: string, todayStr: string) =>
    `jogo_notice_daily_${complexId}_${type}_${todayStr}`,
  dismissedNoticeSession: (complexId: string, obligationId: string, todayStr: string) =>
    `jogo_notice_session_${complexId}_${obligationId}_${todayStr}`,
};

export function markDailyNoticeDismissed(complexId: string, type: string, todayStr: string = getArgentinaTodayStr()) {
  try {
    localStorage.setItem(STORAGE_KEYS.dismissedNoticeDaily(complexId, type, todayStr), 'dismissed');
  } catch (e) {}
}

export function isDailyNoticeDismissed(complexId: string, type: string, todayStr: string = getArgentinaTodayStr()): boolean {
  try {
    return localStorage.getItem(STORAGE_KEYS.dismissedNoticeDaily(complexId, type, todayStr)) === 'dismissed';
  } catch (e) {
    return false;
  }
}

export function markSessionNoticeDismissed(complexId: string, obligationId: string, todayStr: string = getArgentinaTodayStr()) {
  try {
    sessionStorage.setItem(STORAGE_KEYS.dismissedNoticeSession(complexId, obligationId, todayStr), 'dismissed');
  } catch (e) {}
}

export function isSessionNoticeDismissed(complexId: string, obligationId: string, todayStr: string = getArgentinaTodayStr()): boolean {
  try {
    return sessionStorage.getItem(STORAGE_KEYS.dismissedNoticeSession(complexId, obligationId, todayStr)) === 'dismissed';
  } catch (e) {
    return false;
  }
}

/**
 * Evalúa el modelo híbrido (Carril A: Plan Jogo mensual + Carril B: Turnos de Jogo semanales)
 * con reglas de bloqueo cruzado al vencer el mes y avisos progresivos positivos.
 */
export function evaluateBillingNoticeState(
  complexId: string,
  complexDoc: any,
  obligations: WeeklyPaymentObligation[],
  now: Date = new Date(),
  subcollectionObligations: any[] = [],
  environment: 'staging' | 'production' = FIREBASE_ENVIRONMENT
): BillingNoticeState {
  if (environment === 'staging') {
    return {
      type: null,
      noticeTrack: null,
      obligation: null,
      trialDaysRemaining: null,
      isBlockedByDebt: false,
      blockingObligation: null,
      totalDebt: 0,
      totalOverdueDebt: 0,
      unpaidObligations: [],
      overdueObligations: [],
      subscriptionObligations: [],
      commissionObligations: [],
    };
  }

  const commissionObligations = (obligations || []).filter(o => o.track !== 'subscription');
  const subscriptionObligations = extractSubscriptionObligations(
    complexId,
    complexDoc,
    subcollectionObligations,
    now
  );

  const tz = resolveTemporalTimeZone(complexDoc);
  const nowArg = getArgentinaNowComponents(now, tz);
  const todayStr = nowArg.dateStr;
  const rawStatus = (complexDoc?.clientStatus || '').toString().toLowerCase().trim();
  const isBlockedFlag = complexDoc?.isSaaSBlockedByDebt === true;

  // Obligaciones de Plan Jogo ya exigibles (daysAfterDue >= 0) y con saldo > 0
  const unpaidSubDueOrGrace = subscriptionObligations.filter(
    o => o.remainingBalance > 0 && o.daysAfterDue >= 0
  );
  // Obligaciones de Plan Jogo vencidas tras los 3 días de gracia (daysAfterDue >= 3)
  const overdueSubscriptions = subscriptionObligations.filter(
    o => o.remainingBalance > 0 && o.daysAfterDue >= 3
  );
  const unpaidCommissions = commissionObligations.filter(o => o.remainingBalance > 0);

  // Bloqueo cruzado: solo cuando Plan Jogo entra en vencimiento/gracia (daysAfterDue >= 0) o isSaaSBlockedByDebt === true
  const isPlanInDueOrGrace = unpaidSubDueOrGrace.length > 0;
  const overdueCommissions = (isPlanInDueOrGrace || isBlockedFlag)
    ? unpaidCommissions.filter(o => o.daysAfterDue >= 1)
    : [];

  let unpaidObligations: WeeklyPaymentObligation[] = [
    ...unpaidSubDueOrGrace,
    ...unpaidCommissions
  ];

  // Si está bloqueado manualmente por ERP pero la obligación mensual aún tiene daysAfterDue < 0, incluir las impagas
  if (isBlockedFlag && unpaidSubDueOrGrace.length === 0) {
    const anyUnpaidSubs = subscriptionObligations.filter(o => o.remainingBalance > 0);
    if (anyUnpaidSubs.length > 0) {
      unpaidObligations = [...anyUnpaidSubs, ...unpaidCommissions];
    } else if (unpaidObligations.length === 0 && Number(complexDoc?.monthlySubscriptionFee || 0) > 0) {
      const fee = Number(complexDoc.monthlySubscriptionFee);
      const fallbackEnd = addDays(nowArg.year, nowArg.month, nowArg.day, 29);
      unpaidObligations = [{
        id: `sub_${complexId}_${todayStr}`,
        complexId,
        complexName: complexDoc?.name || complexDoc?.company || 'Mi Complejo',
        startDateStr: todayStr,
        endDateStr: dateToStr(fallbackEnd.year, fallbackEnd.month, fallbackEnd.day),
        dueDateStr: todayStr,
        gmv: 0,
        originalAmountDue: fee,
        amountPaid: 0,
        remainingBalance: fee,
        status: 'pending',
        daysAfterDue: 3,
        playedBookings: [],
        track: 'subscription'
      }];
    }
  }

  let overdueObligations: WeeklyPaymentObligation[] = [];
  if (isPlanInDueOrGrace || isBlockedFlag) {
    const subItemsForOverdue = unpaidSubDueOrGrace.length > 0
      ? unpaidSubDueOrGrace
      : (isBlockedFlag ? subscriptionObligations.filter(o => o.remainingBalance > 0) : []);
    overdueObligations = [...subItemsForOverdue, ...overdueCommissions];
    if (isBlockedFlag && overdueObligations.length === 0 && unpaidObligations.length > 0) {
      overdueObligations = [...unpaidObligations];
    }
  }

  const totalDebt = calculateTotalWeeklyDebt(unpaidObligations);
  const totalOverdueDebt = calculateTotalWeeklyDebt(overdueObligations);

  const result: BillingNoticeState = {
    type: null,
    noticeTrack: null,
    obligation: null,
    trialDaysRemaining: null,
    isBlockedByDebt: false,
    blockingObligation: null,
    totalDebt,
    totalOverdueDebt,
    unpaidObligations,
    overdueObligations,
    subscriptionObligations,
    commissionObligations
  };

  if (!complexId || !complexDoc) return result;

  // 1. Caso Complejo Activo
  if (rawStatus === 'active') {
    // Regla de acceso y pausa:
    // Durante los días 1–30 de un Plan Jogo pago, Turnos de Jogo NO pausan el acceso.
    // Solo se pausa si isSaaSBlockedByDebt === true o si Plan Jogo tiene daysAfterDue >= 3.
    if (isBlockedFlag || overdueSubscriptions.length > 0) {
      result.isBlockedByDebt = true;
      const sortedSubOverdue = [...overdueSubscriptions].sort((a, b) => a.dueDateStr.localeCompare(b.dueDateStr));
      const sortedOverdue = [...overdueObligations].sort((a, b) => a.startDateStr.localeCompare(b.startDateStr));
      result.blockingObligation = sortedSubOverdue[0] || sortedOverdue[0] || unpaidObligations[0] || null;
      return result;
    }

    // Avisos progresivos Carril A (Plan Jogo: días 0, 1, 2)
    if (unpaidSubDueOrGrace.length > 0) {
      const subTarget = [...unpaidSubDueOrGrace].sort((a, b) => b.daysAfterDue - a.daysAfterDue)[0];
      if (subTarget) {
        if (subTarget.daysAfterDue === 0) {
          if (!isSessionNoticeDismissed(complexId, 'sub_monday', todayStr)) {
            result.type = 'monday';
            result.noticeTrack = 'subscription';
            result.obligation = subTarget;
            return result;
          }
        } else if (subTarget.daysAfterDue === 1) {
          if (!isSessionNoticeDismissed(complexId, subTarget.id, todayStr)) {
            result.type = 'tuesday';
            result.noticeTrack = 'subscription';
            result.obligation = subTarget;
            return result;
          }
        } else if (subTarget.daysAfterDue === 2) {
          if (!isSessionNoticeDismissed(complexId, subTarget.id, todayStr)) {
            result.type = 'wednesday';
            result.noticeTrack = 'subscription';
            result.obligation = subTarget;
            return result;
          }
        }
      }
      return result;
    }

    // Avisos Carril B (Turnos de Jogo dentro del mes pago, sin amenaza de corte)
    if (unpaidCommissions.length > 0) {
      const commTarget = [...unpaidCommissions].sort((a, b) => b.startDateStr.localeCompare(a.startDateStr))[0];
      if (commTarget) {
        if (commTarget.daysAfterDue === 0) {
          if (!isSessionNoticeDismissed(complexId, 'comm_monday', todayStr)) {
            result.type = 'monday';
            result.noticeTrack = 'commission';
            result.obligation = commTarget;
            return result;
          }
        } else if (commTarget.daysAfterDue === 1 || commTarget.daysAfterDue === 2) {
          if (!isSessionNoticeDismissed(complexId, commTarget.id, todayStr)) {
            result.type = 'tuesday';
            result.noticeTrack = 'commission';
            result.obligation = commTarget;
            return result;
          }
        } else if (commTarget.daysAfterDue >= 3) {
          if (!isSessionNoticeDismissed(complexId, `comm_rem_${commTarget.id}`, todayStr)) {
            result.type = 'monday';
            result.noticeTrack = 'commission';
            result.obligation = commTarget;
            return result;
          }
        }
      }
    }

    return result;
  }

  // 2. Caso Prueba Gratuita (trial)
  if (rawStatus === 'trial') {
    const rawExp = complexDoc.trialEndsAt || complexDoc.trialEndDate;
    if (rawExp) {
      const expYmd = extractCalendarYmdInTimeZone(rawExp, tz);

      if (expYmd) {
        const daysLeft = diffInDays(expYmd, todayStr);

        // Últimos 3 días: quedan 3, 2 o 1 día
        if (daysLeft >= 1 && daysLeft <= 3) {
          if (!isSessionNoticeDismissed(complexId, 'trial', todayStr)) {
            result.type = 'trial';
            result.noticeTrack = null;
            result.trialDaysRemaining = daysLeft;
            return result;
          }
        }
      }
    }
  }

  return result;
}

// ---------------------------------------------------------------------------
// 4. Sincronización Automática de Reservas Transcurridas a 'jugado' en /bookings
// ---------------------------------------------------------------------------

const syncedBookingIds = new Set<string>();

registerSessionResetHandler(() => {
  syncedBookingIds.clear();
  resetWeeklyBillingSubscriptionsForTests();
});

export function getSyncedBookingIdsSet(): Set<string> {
  return syncedBookingIds;
}

export function resetSyncedBookingIdsForTests(): void {
  syncedBookingIds.clear();
}

/**
 * Selecciona los IDs de reservas del complejo activo cuyo estado es 'confirmado'/'confirmed'/'activa'
 * y cuyo instante real de finalización ya ocurrió según la zona horaria y ventana operativa del complejo
 * (incluyendo cruces de medianoche, turnos post-medianoche y reservas legacy sin endTime).
 */
export function selectPlayedBookingIdsToSync(
  complexId: string,
  bookings: Match[],
  temporalContext?: BookingTemporalContext | any,
  now: Date = new Date(),
  alreadySyncedIds?: ReadonlySet<string>
): string[] {
  if (!complexId || !Array.isArray(bookings) || bookings.length === 0) return [];

  const schedule = normalizeComplexSchedule(temporalContext);
  const toUpdate: string[] = [];

  for (const b of bookings) {
    if (!b) continue;
    const bComplex = b.complexId;
    if (bComplex && bComplex !== complexId) continue;

    const bId = String(b.id || '');
    if (!bId || alreadySyncedIds?.has(bId)) continue;

    const rawStatus = String(b.status || '').toLowerCase().trim();
    const rawPaymentStatus = String(b.payment_status || (b as any).paymentStatus || '').toLowerCase().trim();
    const isCancelled = rawStatus === 'cancelado' || rawStatus === 'cancelled' || rawPaymentStatus.includes('cancel');
    if (isCancelled) continue;

    if (rawStatus !== 'confirmado' && rawStatus !== 'confirmed' && rawStatus !== 'activa') continue;

    const hasDate = Boolean(
      String(b.date || '').trim() ||
      (b as any).startAt !== undefined ||
      typeof (b as any).startAtMs === 'number' ||
      (b as any).start_time
    );
    if (!hasDate) continue;

    if (isBookingPlayedTemporal(b as any, now, schedule)) {
      toUpdate.push(bId);
    }
  }

  return toUpdate;
}

/**
 * Detecta reservas del complejo activo en /bookings con status === 'confirmado'
 * cuyo horario de fin real ya pasó y las actualiza a 'jugado'.
 */
export async function syncPlayedBookings(
  complexId: string,
  bookings: Match[],
  temporalContext?: BookingTemporalContext | any,
  now: Date = new Date()
): Promise<number> {
  if (!complexId || !Array.isArray(bookings) || bookings.length === 0) return 0;

  const toUpdate = selectPlayedBookingIdsToSync(
    complexId,
    bookings,
    temporalContext,
    now,
    syncedBookingIds
  );

  if (toUpdate.length === 0) return 0;

  // Actualizar por lotes de hasta 400
  const chunk = toUpdate.slice(0, 400);
  const batch = writeBatch(db);

  for (const bId of chunk) {
    syncedBookingIds.add(bId);
    const bRef = doc(db, 'bookings', bId);
    batch.update(bRef, {
      status: 'jugado',
      updatedAt: serverTimestamp()
    });
  }

  try {
    await batch.commit();
    const patchRes = patchBookingsInCache(
      complexId,
      chunk.map((bId) => ({ id: bId, patch: { status: 'jugado' } }))
    );
    if (patchRes.affectedRanges.length > 0) {
      for (const affectedRange of patchRes.affectedRanges) {
        markBookingsCacheStale(complexId, affectedRange, { preserveEntityStore: true });
      }
    } else {
      markBookingsCacheStale(complexId, undefined, { preserveEntityStore: true });
    }
    console.log(`[WeeklyBilling] Sincronizadas ${chunk.length} reservas a estado 'jugado'.`);
    return chunk.length;
  } catch (err) {
    console.warn('[WeeklyBilling] Error sincronizando reservas a jugado:', err);
    // Eliminar del set si falló para permitir reintento
    for (const bId of chunk) {
      syncedBookingIds.delete(bId);
    }
    return 0;
  }
}

// ---------------------------------------------------------------------------
// 5. Generación de Mensajes y URLs de WhatsApp
// ---------------------------------------------------------------------------

function cleanPhoneNumber(raw: string): string {
  return resolveWhatsappDigits(raw) ?? '';
}

/**
 * Genera el enlace de WhatsApp con el mensaje oficial de pago transferido (Plan Jogo y/o Turnos de Jogo).
 */
export function getPaymentWhatsAppUrl(
  config: BillingConfig,
  obligation: WeeklyPaymentObligation | null,
  complexName: string,
  allObligations?: WeeklyPaymentObligation[],
  totalAmountOverride?: number
): string {
  const phone = cleanPhoneNumber(config.whatsappNumber);
  const name = complexName || obligation?.complexName || 'Mi Complejo';

  const items = allObligations && allObligations.length > 0
    ? allObligations.filter(o => o && o.remainingBalance > 0)
    : (obligation ? [obligation] : []);

  const total = totalAmountOverride !== undefined && totalAmountOverride > 0
    ? totalAmountOverride
    : items.reduce((sum, o) => sum + (o.remainingBalance || 0), 0);

  const amount = formatCurrencyARS(total);

  let message: string;
  if (items.length > 1) {
    const detailLines = items.map(o => {
      const label = o.track === 'subscription' ? 'Plan Jogo' : 'Turnos de Jogo';
      return `- ${label} (${formatDDMMYYYY(o.startDateStr)} al ${formatDDMMYYYY(o.endDateStr)}): ${formatCurrencyARS(o.remainingBalance)}`;
    }).join('\n');

    message = [
      'Hola, ya realicé el pago de Jogo.',
      '',
      `Complejo: ${name}`,
      `Total transferido: ${amount} (${items.length} períodos)`,
      'Detalle:',
      detailLines,
      '',
      '¿Podrían verificarlo y registrar el pago? Gracias.'
    ].join('\n');
  } else if (items.length === 1) {
    const single = items[0];
    const label = single.track === 'subscription' ? 'Plan Jogo' : 'Turnos de Jogo';
    const start = formatDDMMYYYY(single.startDateStr);
    const end = formatDDMMYYYY(single.endDateStr);
    message = [
      'Hola, ya realicé el pago de Jogo.',
      '',
      `Complejo: ${name}`,
      `Concepto: ${label}`,
      `Período: ${start} al ${end}`,
      `Importe transferido: ${amount}`,
      '',
      '¿Podrían verificarlo y registrar el pago? Gracias.'
    ].join('\n');
  } else {
    message = [
      'Hola, ya realicé el pago de Jogo.',
      '',
      `Complejo: ${name}`,
      `Importe transferido: ${amount}`,
      '',
      '¿Podrían verificarlo y registrar el pago? Gracias.'
    ].join('\n');
  }

  if (!phone) {
    return `https://wa.me/?text=${encodeURIComponent(message)}`;
  }
  return `https://wa.me/${phone}?text=${encodeURIComponent(message)}`;
}

/**
 * Genera el enlace de WhatsApp para solicitar la activación de cuenta desde la prueba gratuita.
 */
export function getTrialActivationWhatsAppUrl(
  config: BillingConfig,
  complexName: string
): string {
  const phone = cleanPhoneNumber(config.whatsappNumber);
  const name = complexName || 'Mi Complejo';

  const message = [
    'Hola equipo Jogo, finalizó la prueba gratuita y quiero activar la cuenta de mi complejo para seguir usando el sistema.',
    '',
    `Complejo: ${name}`,
    '',
    '¿Podrían indicarme los pasos a seguir? Gracias.'
  ].join('\n');

  if (!phone) {
    return `https://wa.me/?text=${encodeURIComponent(message)}`;
  }
  return `https://wa.me/${phone}?text=${encodeURIComponent(message)}`;
}

// ---------------------------------------------------------------------------
// 6. Generador de Reporte Semanal en PDF (jsPDF + jspdf-autotable)
// ---------------------------------------------------------------------------

export function downloadWeeklyBillingPdf(
  obligation: WeeklyPaymentObligation,
  complexNameOverride?: string,
  timeZoneContext?: TemporalContext
): void {
  const doc = new jsPDF({
    orientation: 'portrait',
    unit: 'mm',
    format: 'a4'
  });

  const complexName = complexNameOverride || obligation.complexName || 'Complejo Deportivo';
  const startStr = formatDDMMYYYY(obligation.startDateStr);
  const endStr = formatDDMMYYYY(obligation.endDateStr);
  const dueStr = formatDDMMYYYY(obligation.dueDateStr);

  // 1. Encabezado institucional Jogo SaaS
  doc.setFillColor(11, 167, 11); // #129D44 Verde Jogo
  doc.rect(0, 0, 210, 28, 'F');

  doc.setTextColor(255, 255, 255);
  doc.setFontSize(22);
  doc.setFont('helvetica', 'bold');
  doc.text('JOGO SaaS', 15, 15);

  const pct = obligation.commissionPercent || 10;
  const rate = pct / 100;

  doc.setFontSize(10);
  doc.setFont('helvetica', 'normal');
  doc.text(`Resumen Semanal · Turnos de Jogo (${pct}%)`, 15, 22);

  const todayArg = getArgentinaTodayStr(timeZoneContext);
  doc.setFontSize(9);
  doc.text(`Emitido: ${formatDDMMYYYY(todayArg)}`, 195, 22, { align: 'right' });

  // 2. Metadatos del Complejo y Período
  doc.setTextColor(30, 41, 59); // slate-800
  doc.setFontSize(14);
  doc.setFont('helvetica', 'bold');
  doc.text(complexName, 15, 38);

  doc.setFontSize(10);
  doc.setFont('helvetica', 'normal');
  doc.setTextColor(71, 85, 105); // slate-600
  doc.text(`Período: ${startStr} al ${endStr}`, 15, 45);
  doc.text(`Fecha de vencimiento: Lunes ${dueStr}`, 15, 51);
  doc.text(`Referencia: ${obligation.id}`, 15, 57);

  // 3. Tarjeta Resumen Económico
  doc.setFillColor(248, 250, 252); // slate-50
  doc.setDrawColor(226, 232, 240); // slate-200
  doc.roundedRect(15, 63, 180, 32, 3, 3, 'FD');

  doc.setFontSize(9);
  doc.setTextColor(100, 116, 139); // slate-500
  doc.text('Turnos de Jogo', 22, 72);
  doc.text('Total Canchas', 62, 72);
  doc.text(`Aporte Jogo (${pct}%)`, 108, 72);
  doc.text('Abonado', 148, 72);
  doc.text('Saldo Pendiente', 172, 72);

  doc.setFontSize(12);
  doc.setFont('helvetica', 'bold');
  doc.setTextColor(15, 23, 42); // slate-900
  doc.text(String(obligation.playedBookings.length), 22, 84);
  doc.text(formatCurrencyARS(obligation.gmv), 62, 84);
  doc.text(formatCurrencyARS(obligation.originalAmountDue), 108, 84);
  doc.text(formatCurrencyARS(obligation.amountPaid), 148, 84);

  // Saldo pendiente destacado
  if (obligation.remainingBalance > 0) {
    doc.setTextColor(185, 28, 28); // red-700
  } else {
    doc.setTextColor(21, 128, 61); // emerald-700
  }
  doc.text(formatCurrencyARS(obligation.remainingBalance), 172, 84);

  // 4. Detalle de Reservas Jugadas
  doc.setFontSize(11);
  doc.setFont('helvetica', 'bold');
  doc.setTextColor(15, 23, 42);
  doc.text('Detalle de turnos acercados por Jogo en el período', 15, 105);

  const tableRows = obligation.playedBookings.map((b) => {
    const bDate = formatDDMMYYYY(String(b.date || ''));
    const bTime = `${b.startTime || b.start_time || ''} - ${b.endTime || b.end_time || ''}`;
    const bCourt = String(b.courtName || b.court_name || 'Cancha');
    const bClient = String(b.userName || b.clientName || b.host_name || 'Particular');
    const price = Number(b.price || b.price_total || 0);
    const comm = Math.round(price * rate);

    return [
      bDate,
      bTime,
      bCourt,
      bClient,
      formatCurrencyARS(price),
      formatCurrencyARS(comm)
    ];
  });

  autoTable(doc, {
    startY: 110,
    margin: { left: 15, right: 15 },
    head: [['Fecha', 'Horario', 'Cancha', 'Cliente', 'Precio Cancha', `Aporte (${pct}%)`]],
    body: tableRows.length > 0 ? tableRows : [['-', '-', '-', 'Sin reservas registradas', '$ 0', '$ 0']],
    theme: 'striped',
    headStyles: {
      fillColor: [15, 23, 42],
      textColor: [255, 255, 255],
      fontSize: 8,
      fontStyle: 'bold'
    },
    bodyStyles: {
      fontSize: 8,
      textColor: [51, 65, 85]
    },
    columnStyles: {
      0: { cellWidth: 24 },
      1: { cellWidth: 24 },
      2: { cellWidth: 32 },
      3: { cellWidth: 42 },
      4: { cellWidth: 30, halign: 'right' },
      5: { cellWidth: 28, halign: 'right' }
    },
    foot: [[
      'Total',
      '',
      '',
      `${obligation.playedBookings.length} turnos`,
      formatCurrencyARS(obligation.gmv),
      formatCurrencyARS(obligation.originalAmountDue)
    ]],
    footStyles: {
      fillColor: [241, 245, 249],
      textColor: [15, 23, 42],
      fontSize: 8,
      fontStyle: 'bold'
    }
  });

  // 5. Pie de página
  const pageHeight = doc.internal.pageSize.getHeight();
  doc.setFontSize(8);
  doc.setFont('helvetica', 'normal');
  doc.setTextColor(148, 163, 184); // slate-400
  doc.text(
    'Resumen emitido automáticamente por Jogo SaaS. Por consultas o transferencias, contactate por WhatsApp.',
    15,
    pageHeight - 10
  );

  const safeName = complexName.replace(/[^a-zA-Z0-9_-]/g, '_');
  const filename = `Resumen_Jogo_${safeName}_${obligation.startDateStr}_al_${obligation.endDateStr}.pdf`;
  doc.save(filename);
}
