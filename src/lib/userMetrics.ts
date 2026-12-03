/**
 * ESPECIFICACIÓN ANALÍTICA Y MODELO MATEMÁTICO DE USUARIOS
 * Documento de Arquitectura y Persistencia Operativa: Módulo de Usuarios / CRM
 */

import {
  addDaysToYmd,
  classifyBookingTemporalState,
  extractCalendarYmdInTimeZone,
  isValidYmd,
  normalizeComplexSchedule,
  parseClockTime,
  parseYmdParts,
  resolveBookingTemporal,
  resolveOperationalWindow,
  resolveTemporalTimeZone,
  type BookingTemporalContext,
} from '../shared/temporal';

export interface RawBooking {
  id?: string | number;
  userId?: string | number;
  host_id?: string | number;
  userPhone?: string;
  clientPhone?: string;
  date?: string;
  startTime?: string;
  start_time?: string;
  status?: string;
  [key: string]: any;
}

export interface UserLifecycleMetrics {
  adquisicionFormatted: string; // DD/MM/YY
  activacionFormatted: string;  // DD/MM/YY o "-"
  ttvFormatted: string;         // ej. "2d", "14d", "0d" o "-"
  semanaActFormatted: string;   // ej. "W0", "W1", "W2" o "-"
  reservas: number;             // Total de reservas históricas (sin excluir canceladas)
  cancelaciones?: number;        // Reservas canceladas
  juegos: number;               // Entero puro (partidos ya finalizados)
  frecuencia: number;           // Entero (ej. 1, 0)
  ultimoJuegoFormatted: string; // DD/MM/YY o "-"
  sinJugarFormatted: string;    // ej. "3d", "2d" o "-"
  cicloFormatted: string;       // ej. "28d", "2d" o "-"
  
  // Raw values for filtering / sorting
  ttvDays: number | null;
  sinJugarDays: number | null;
  cicloDays: number | null;
  isActivated: boolean;
}

export interface ParsedYMD {
  year: number;
  month: number;
  day: number;
}

/**
 * Parsea con precisión fechas en strings ("YYYY-MM-DD", ISO o DD/MM/YYYY), Timestamp o Date
 * a tupla { year, month, day } en la zona horaria del complejo sin desfases horarios de dispositivo/DST.
 */
export function parseYMD(
  val: any,
  temporalContext?: BookingTemporalContext
): ParsedYMD | null {
  if (!val) return null;

  if (typeof val === 'object' && val !== null && 'year' in val && 'month' in val && 'day' in val) {
    return val as ParsedYMD;
  }

  const tz = resolveTemporalTimeZone(temporalContext);

  // DD/MM/YYYY o DD/MM/YY
  if (typeof val === 'string') {
    const trimmed = val.trim();
    const dmyMatch = trimmed.match(/^(\d{1,2})\/(\d{1,2})\/(\d{2,4})$/);
    if (dmyMatch) {
      let year = parseInt(dmyMatch[3], 10);
      if (year < 100) year += 2000;
      const month = parseInt(dmyMatch[2], 10);
      const day = parseInt(dmyMatch[1], 10);
      return { year, month, day };
    }
  }

  const calendarYmd = extractCalendarYmdInTimeZone(val, tz);
  if (calendarYmd) {
    const parts = parseYmdParts(calendarYmd);
    if (parts) return parts;
  }

  if (typeof val === 'string') {
    const trimmed = val.trim();
    // Compatibilidad con cadenas no padded YYYY-M-D sin offset ni sufijo de zona
    const ymdMatch = trimmed.match(/^(\d{4})-(\d{1,2})-(\d{1,2})(?:$|T|\s)/);
    if (ymdMatch && !/(?:Z|[+-]\d{2}:?\d{2})$/i.test(trimmed)) {
      return {
        year: parseInt(ymdMatch[1], 10),
        month: parseInt(ymdMatch[2], 10),
        day: parseInt(ymdMatch[3], 10),
      };
    }

    const parsedMs = Date.parse(trimmed);
    if (Number.isFinite(parsedMs)) {
      const fallbackYmd = extractCalendarYmdInTimeZone(parsedMs, tz);
      if (fallbackYmd) {
        const parts = parseYmdParts(fallbackYmd);
        if (parts) return parts;
      }
    }
  }

  return null;
}

/**
 * Convierte a timestamp UTC a medianoche para cálculo matemático de diferencia de días exacto.
 */
function toMidnightUtcMs(ymd: ParsedYMD): number {
  return Date.UTC(ymd.year, ymd.month - 1, ymd.day);
}

/**
 * Diferencia de días entre dos fechas (ymd1 - ymd2)
 */
export function differenceInCalendarDays(ymd1: ParsedYMD, ymd2: ParsedYMD): number {
  const ms1 = toMidnightUtcMs(ymd1);
  const ms2 = toMidnightUtcMs(ymd2);
  return Math.floor((ms1 - ms2) / (86400 * 1000));
}

/**
 * Formatea a "DD/MM/YY" (ej. "12/09/26")
 */
export function formatDDMMYY(
  val: any,
  temporalContext?: BookingTemporalContext
): string {
  const ymd = parseYMD(val, temporalContext);
  if (!ymd) return '-';
  const dd = String(ymd.day).padStart(2, '0');
  const mm = String(ymd.month).padStart(2, '0');
  const yy = String(ymd.year).slice(-2);
  return `${dd}/${mm}/${yy}`;
}

/**
 * Calcula todas las métricas del ciclo de vida del usuario conforme a la Especificación Matemática:
 * 
 * B_u = { b in bookings | b.userId == u.id || b.userPhone == u.phone }
 * A. Adquisición (T_adq): Fecha de alta del cliente
 * B. Activación (T_act): min_{b in B_u}(date(b))
 * C. Time to Value (TTV): floor((T_act - T_adq) / 86400000)
 * D. Semana de Activación (W_act): "W" + floor(TTV / 7)
 * E. Partidos Jugados (N_juegos): |{ b in B_u | status in {jugado, confirmado} }|
 * F. Último Juego (T_last): max_{b in B_u}(date(b))
 * G. Días sin Jugar (D_inactivo): floor((T_hoy - T_last) / 86400000)
 * H. Ciclo de Vida (LTV_días): floor((T_hoy - T_act) / 86400000)
 */
/**
 * Determina si una reserva califica estrictamente como partido finalizado/jugado:
 * a) status es 'jugado' o 'completed', O BIEN
 * b) la fecha/hora de finalización del turno es <= now.getTime() (contemplando cruce de medianoche).
 * Si el turno es futuro (endMs > now.getTime()) y su estado es 'confirmado' o 'scheduled', retorna false.
 */
export function isBookingPlayed(
  b: RawBooking,
  now: Date = new Date(),
  temporalContext?: BookingTemporalContext
): boolean {
  if (!b) return false;
  const st = String(b.status || '').toLowerCase().trim();
  const paySt = String((b as any).paymentStatus || (b as any).payment_status || '').toLowerCase().trim();
  const isCancelled = st === 'cancelled' || st === 'cancelado' || paySt.includes('cancel');
  if (isCancelled) return false;
  if (st === 'jugado' || st === 'completed') return true;

  const nowMs = now instanceof Date ? now.getTime() : Date.now();
  if (!Number.isFinite(nowMs)) return false;

  const schedule =
    temporalContext && typeof temporalContext === 'object'
      ? normalizeComplexSchedule(
          'schedule' in temporalContext && temporalContext.schedule
            ? temporalContext.schedule
            : temporalContext
        )
      : null;

  const hasExplicitInstant =
    typeof (b as any).startAtMs === 'number' ||
    (b as any).startAt !== undefined ||
    isValidYmd((b as any).operationalDate);

  let candidateBooking: any = b;
  if (!hasExplicitInstant && schedule && isValidYmd(b.date)) {
    const bDate = String(b.date).trim();
    const rawStart = String(b.startTime || (b as any).time || b.start_time || '');
    const parsedStart = parseClockTime(
      rawStart.includes('T') ? rawStart.split('T')[1].substring(0, 5) : rawStart
    );
    const sameDayWin = resolveOperationalWindow(schedule, bDate);
    const dayCfg = schedule.days[sameDayWin.weekday];
    if (
      sameDayWin.isOpen &&
      dayCfg.crossesMidnight &&
      parsedStart.ok &&
      !parsedStart.is2400 &&
      parsedStart.minutesFromMidnight < dayCfg.openMinutes &&
      parsedStart.minutesFromMidnight <= dayCfg.closeTimeMinutes
    ) {
      candidateBooking = {
        ...b,
        operationalDate: bDate,
        date: addDaysToYmd(bDate, 1),
      };
    }
  }

  const resolvedContext = schedule ?? temporalContext;
  const temporal = resolveBookingTemporal(candidateBooking, resolvedContext, {
    fallbackDurationMinutes: 60,
  });

  if (!temporal.valid || temporal.endAtMs === null) {
    return false;
  }

  return classifyBookingTemporalState(temporal, nowMs, resolvedContext) === 'jugado';
}

export function calculateUserLifecycleMetrics(
  user: any,
  associatedBookings: RawBooking[] = [],
  systemDate: Date = new Date(),
  organizedBookings?: RawBooking[],
  temporalContext?: BookingTemporalContext
): UserLifecycleMetrics {
  const todayYMD = parseYMD(systemDate, temporalContext) || parseYMD(Date.now(), temporalContext)!;

  // Reservas organizadas por el usuario (respetando la definición de reservas propias vs invitaciones)
  const targetOrganized = organizedBookings !== undefined
    ? organizedBookings
    : associatedBookings.filter(b => (b as any).isOrganizer !== false);

  // Total histórico de reservas organizadas (sin restar ni excluir canceladas)
  const reservas = targetOrganized.length;

  // Total de cancelaciones
  const cancelaciones = targetOrganized.filter(b => {
    const st = String(b.status || '').toLowerCase().trim();
    const paySt = String((b as any).paymentStatus || (b as any).payment_status || '').toLowerCase().trim();
    return st === 'cancelled' || st === 'cancelado' || paySt.includes('cancel');
  }).length;

  // Filtrar reservas no canceladas para cálculo de juegos y actividad
  const activeBookings = associatedBookings.filter(b => {
    const st = String(b.status || '').toLowerCase().trim();
    const paySt = String((b as any).paymentStatus || (b as any).payment_status || '').toLowerCase().trim();
    return st !== 'cancelled' && st !== 'cancelado' && !paySt.includes('cancel');
  });

  // Filtrar exclusivamente partidos que ya han sido jugados/finalizados
  const playedBookings = activeBookings.filter(b => isBookingPlayed(b, systemDate, temporalContext));
  const juegos = playedBookings.length;

  // A. Adquisición (T_adq)
  const rawAdq = user.acquisitionDate || user.acquisition_date || user.createdAt || user.created_at || user.registrationDate || user.registration_date;
  let adqYMD = parseYMD(rawAdq, temporalContext);

  // Si no hay partidos jugados, inicializar métricas según especificación
  if (playedBookings.length === 0) {
    if (!adqYMD) {
      adqYMD = todayYMD;
    }
    const adquisicionFormatted = formatDDMMYY(adqYMD);

    return {
      adquisicionFormatted,
      activacionFormatted: '-',
      ttvFormatted: '-',
      semanaActFormatted: '-',
      reservas,
      cancelaciones,
      juegos: 0,
      frecuencia: 0,
      ultimoJuegoFormatted: '-',
      sinJugarFormatted: '-',
      cicloFormatted: '-',
      ttvDays: null,
      sinJugarDays: null,
      cicloDays: null,
      isActivated: false
    };
  }

  // Fechas de partidos jugados ordenadas cronológicamente
  const tz = resolveTemporalTimeZone(temporalContext);
  const bookingDates: { raw: string; ymd: ParsedYMD; ms: number }[] = [];
  for (const b of playedBookings) {
    const cleanDate = typeof b.date === 'string' && isValidYmd(b.date.trim()) ? b.date.trim() : null;
    const resolvedTemporal = !cleanDate ? resolveBookingTemporal(b, temporalContext) : null;
    const dateStr =
      cleanDate ||
      resolvedTemporal?.operationalDate ||
      resolvedTemporal?.startCalendarDate ||
      extractCalendarYmdInTimeZone((b as any).startAt ?? b.startTime ?? b.start_time, tz);
    if (dateStr) {
      const ymd = parseYMD(dateStr, temporalContext);
      if (ymd) {
        bookingDates.push({ raw: dateStr, ymd, ms: toMidnightUtcMs(ymd) });
      }
    }
  }
  bookingDates.sort((a, b) => a.ms - b.ms);

  const firstBooking = bookingDates[0];
  const lastBooking = bookingDates[bookingDates.length - 1];

  if (!adqYMD && firstBooking) {
    adqYMD = firstBooking.ymd;
  }
  if (!adqYMD) {
    adqYMD = todayYMD;
  }
  const adquisicionFormatted = formatDDMMYY(adqYMD);

  // B. Activación (T_act): primer partido jugado
  const actYMD = firstBooking.ymd;
  const activacionFormatted = formatDDMMYY(actYMD);
  const isActivated = true;

  // C. Time to Value (TTV): floor((T_act - T_adq) / 86400000)
  let ttvDays: number | null = null;
  let ttvFormatted = '-';
  let semanaActFormatted = '-';

  if (actYMD && adqYMD) {
    const diff = differenceInCalendarDays(actYMD, adqYMD);
    ttvDays = Math.max(0, diff);
    ttvFormatted = `${ttvDays}d`;

    // D. Semana de Activación (W_act): "W" + floor(TTV / 7)
    const weekCohort = Math.floor(ttvDays / 7);
    semanaActFormatted = `W${weekCohort}`;
  }

  // F. Último Juego (T_last): max date de playedBookings
  const lastYMD = lastBooking.ymd;
  const ultimoJuegoFormatted = formatDDMMYY(lastYMD);

  // G. Días sin Jugar (D_inactivo): floor((T_hoy - T_last) / 86400000)
  const diffSinJugar = differenceInCalendarDays(todayYMD, lastYMD);
  const sinJugarDays = Math.max(0, diffSinJugar);
  const sinJugarFormatted = `${sinJugarDays}d`;

  // H. Ciclo de Vida (LTV_días): floor((T_hoy - T_act) / 86400000)
  const diffCiclo = differenceInCalendarDays(todayYMD, actYMD);
  const cicloDays = Math.max(0, diffCiclo);
  const cicloFormatted = `${cicloDays}d`;

  // Frecuencia (Frec)
  let frecuencia = 0;
  if (juegos > 0 && cicloDays !== null && cicloDays >= 7) {
    const weeks = Math.floor(cicloDays / 7);
    frecuencia = Math.floor(juegos / Math.max(1, weeks));
  }

  return {
    adquisicionFormatted,
    activacionFormatted,
    ttvFormatted,
    semanaActFormatted,
    reservas,
    cancelaciones,
    juegos,
    frecuencia,
    ultimoJuegoFormatted,
    sinJugarFormatted,
    cicloFormatted,
    ttvDays,
    sinJugarDays,
    cicloDays,
    isActivated
  };
}
