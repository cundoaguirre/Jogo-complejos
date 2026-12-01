import { format, isSameDay } from 'date-fns';
import { es } from 'date-fns/locale';
import type {
  CajaBreakdownBucketKey,
  CajaBreakdownResult
} from '../../../lib/financialMath';
import type { Court } from '../../../types';
import { computeTrend } from '../domain/period';
import type { FinanceTrendResult } from '../types/finance.types';

export interface FinanceRowDisplay {
  kind: 'booking' | 'pos' | 'expense' | 'purchase';
  title: string;
  subtitle: string;
  isCancelled?: boolean;
}

export function resolveFinanceCourtName(
  item?: any,
  linkedBooking?: any,
  linkedOp?: any,
  courts: Court[] = []
): string {
  // 1. Buscá primero la reserva vinculada (linkedBooking)
  if (linkedBooking) {
    const bName = linkedBooking.courtName || linkedBooking.court_name || linkedBooking.court;
    if (bName && typeof bName === 'string' && bName.trim() && bName.trim().toLowerCase() !== 'cancha') {
      return bName.trim();
    }
    const bCourtId = linkedBooking.courtId ?? linkedBooking.court_id;
    if (bCourtId) {
      const foundCourt = courts.find(c => String(c.id) === String(bCourtId));
      if (foundCourt?.name) return foundCourt.name;
    }
  }

  // 1.b Buscar por courtId en el ítem directamente
  const directCourtId = item?.courtId ?? item?.court_id ?? item?.originalDoc?.courtId;
  if (directCourtId) {
    const foundCourt = courts.find(c => String(c.id) === String(directCourtId));
    if (foundCourt?.name) return foundCourt.name;
  }

  // 2. Buscá en la operación vinculada (linkedOp)
  if (linkedOp) {
    const opName = linkedOp.courtName || linkedOp.metadata?.courtName;
    if (opName && typeof opName === 'string' && opName.trim() && opName.trim().toLowerCase() !== 'cancha') {
      return opName.trim();
    }
    const opCourtId = linkedOp.courtId || linkedOp.metadata?.courtId;
    if (opCourtId) {
      const foundCourt = courts.find(c => String(c.id) === String(opCourtId));
      if (foundCourt?.name) return foundCourt.name;
    }
  }

  // 3. Analizar textos (item.notes, item.category, item.concept, linkedOp?.notes, linkedBooking?.notes)
  const textCandidates = [
    item?.courtName,
    item?.notes,
    item?.concept,
    item?.category,
    linkedOp?.notes,
    linkedOp?.concept,
    linkedBooking?.notes
  ].filter(Boolean) as string[];

  for (const text of textCandidates) {
    // Buscar patrones específicos como "Alquiler Cancha (El Maracaná)" o "Reserva (Cancha 1)"
    const parenMatch = text.match(/(?:Alquiler\s+Cancha|Reserva|Cobro\s+reserva)\s*\(([^)]+)\)/i);
    if (parenMatch && parenMatch[1]?.trim() && parenMatch[1].trim().toLowerCase() !== 'cancha') {
      return parenMatch[1].trim();
    }

    // Buscar "Cancha X" o "Cancha <Nombre>"
    const canchaMatch = text.match(/Cancha\s+[A-Za-z0-9]+/i);
    if (canchaMatch) {
      return canchaMatch[0];
    }

    // Buscar "El <Nombre>" como "El Maracaná", "El Monumental", "El Cilindro"
    const elMatch = text.match(/El\s+[A-Za-z0-9áéíóúÁÉÍÓÚñÑ]+/i);
    if (elMatch) {
      return elMatch[0];
    }

    // Buscar nombres de canchas registradas en courts dentro del texto
    for (const c of courts) {
      if (c.name && c.name.toLowerCase() !== 'cancha' && text.toLowerCase().includes(c.name.toLowerCase())) {
        return c.name;
      }
    }
  }

  // Si la reserva vinculada tenía algún nombre aunque fuera genérico
  if (linkedBooking?.courtName) return linkedBooking.courtName;
  if (linkedBooking?.court_name) return linkedBooking.court_name;

  // 4. Fallback final
  return 'Cancha';
}

export function cleanFinanceText(raw?: string): string {
  if (!raw || typeof raw !== 'string') return '';
  let text = raw.trim();

  // 1. Quitar métodos de pago entre paréntesis: (cash), (Efectivo), (Transferencia), etc.
  text = text.replace(/\s*\((?:cash|efectivo|transferencia|tarjeta|débito|debito|crédito|credito|mercadopago|mp|fiado|cuenta corriente|otro)\)/gi, '');

  // 2. Quitar métodos de pago al inicio con guión, dos puntos o punto medio: "Efectivo - Luz" -> "Luz"
  text = text.replace(/^(?:cash|efectivo|transferencia|tarjeta|débito|debito|crédito|credito|mercadopago|mp)\s*[-–—·:]\s*/gi, '');

  // 3. Quitar métodos de pago al final con guión, dos puntos o punto medio: "Luz - Efectivo" -> "Luz"
  text = text.replace(/\s*[-–—·:]\s*(?:cash|efectivo|transferencia|tarjeta|débito|debito|crédito|credito|mercadopago|mp)$/gi, '');

  // 4. Quitar prefijos repetitivos de pagos/compras
  text = text.replace(/^(?:pago\s+de\s+gasto|pago\s+gasto|pago\s+de\s+compra\s+de\s+mercader[ií]a|pago\s+compra\s+de\s+mercader[ií]a|pago\s+compra\s+mercader[ií]a|pago\s+compra|compra\s+de\s+mercader[ií]a|compra\s+mercader[ií]a)\s*[-–—·:]*\s*/gi, '');

  // 5. Quitar etiquetas redundantes tipo "(Rubro - Concepto · Rubro)"
  text = text.replace(/\s*\(Rubro\s*-\s*Concepto\s*·\s*Rubro\)/gi, '');

  // 6. Limpiar signos de puntuación sueltos en bordes
  text = text.replace(/^[\s·\-–—:,]+|[\s·\-–—:,]+$/g, '').trim();

  return text;
}

export function isGenericExpenseCategory(cat?: string): boolean {
  if (!cat || typeof cat !== 'string') return true;
  const lower = cat.trim().toLowerCase();
  return (
    lower === '' ||
    lower === 'gasto' ||
    lower === 'gastos' ||
    lower === 'pago gasto' ||
    lower === 'pago gastos' ||
    lower === 'pago de gasto' ||
    lower === 'pago de gastos' ||
    lower === 'expense_payment' ||
    lower === 'expense' ||
    lower === 'expenses' ||
    lower === 'egreso' ||
    lower === 'egresos' ||
    lower === 'gasto operativo' ||
    lower === 'gastos operativos'
  );
}

export function resolveFinanceRowDisplay(
  rawItem: any,
  linkedOp?: any,
  linkedBooking?: any,
  courts: Court[] = [],
  _users: any[] = []
): FinanceRowDisplay {
  const isCancelled = Boolean(
    linkedBooking?.status === 'cancelado' ||
    linkedBooking?.status === 'cancelled' ||
    linkedOp?.status === 'cancelado' ||
    linkedOp?.status === 'cancelled' ||
    (rawItem as any)?.status === 'cancelado' ||
    (rawItem as any)?.status === 'cancelled' ||
    ['cancelled_unpaid', 'cancelled_retained', 'partial_refunded', 'fully_refunded', 'cancelled', 'cancelado'].includes(String(linkedOp?.paymentStatus || rawItem?.paymentStatus || (rawItem as any)?.originalDoc?.paymentStatus || ''))
  );

  const opType = rawItem?.originalDoc?.operationType || linkedOp?.operationType || rawItem?.operationType;
  const rawId = String(rawItem?.id || '');
  const opId = String(rawItem?.operationId || linkedOp?.id || '');
  const hasBookingId = Boolean(rawItem?.bookingId || (rawItem as any)?.booking_id || linkedOp?.bookingId || linkedBooking);
  const textCategory = String(rawItem?.category || rawItem?.originalDoc?.metadata?.category || linkedOp?.metadata?.category || '').toLowerCase();
  const textConcept = String(rawItem?.concept || rawItem?.notes || linkedOp?.notes || linkedOp?.concept || '').toLowerCase();

  const isReserva = (
    opType === 'court_booking' ||
    opType === 'booking' ||
    hasBookingId ||
    rawId.endsWith('-booking') ||
    opId.endsWith('-booking') ||
    textCategory.includes('alquiler cancha') ||
    textCategory.includes('seña alquiler') ||
    textCategory.includes('liquidación alquiler') ||
    textCategory.includes('reserva') ||
    (textConcept.includes('alquiler') && !rawItem?.isExpense && rawItem?.flow !== 'expense')
  );

  // 1. Reserva (booking)
  if (isReserva) {
    const courtName = resolveFinanceCourtName(rawItem, linkedBooking, linkedOp, courts);
    const title = `Reserva (${courtName})`;

    const rawClient =
      linkedBooking?.clientName ||
      linkedBooking?.client_name ||
      linkedBooking?.userName ||
      linkedBooking?.name ||
      linkedBooking?.responsibleName ||
      linkedOp?.clientName ||
      linkedOp?.customerName ||
      rawItem?.clientName ||
      rawItem?.responsibleName ||
      rawItem?.userName;

    let subtitle = 'NN';
    if (rawClient && typeof rawClient === 'string') {
      const trimmed = rawClient.trim();
      const lower = trimmed.toLowerCase();
      if (lower !== '' && lower !== 'nn' && lower !== 'cliente mostrador') {
        subtitle = trimmed;
      }
    }

    return {
      kind: 'booking',
      title,
      subtitle,
      isCancelled
    };
  }

  // 2. Compra de mercadería (purchase)
  const isPurchase = (
    opType === 'purchase' ||
    textCategory.includes('compra') ||
    textCategory.includes('mercader') ||
    textConcept.includes('compra') ||
    textConcept.includes('mercader')
  );

  if (isPurchase) {
    const title = 'Compra de mercadería';

    // Subtítulo: Nombre de la Entidad / Lugar de compra seleccionado en la tarjeta de compra
    const entityCandidates = [
      linkedOp?.entityName,
      rawItem?.entityName,
      rawItem?.originalDoc?.entityName,
      linkedOp?.supplierName,
      rawItem?.supplierName,
      rawItem?.originalDoc?.supplierName,
      linkedOp?.metadata?.purchasePlace,
      rawItem?.originalDoc?.metadata?.purchasePlace,
      linkedOp?.supplier,
      rawItem?.supplier
    ];

    let entityName = '';
    for (const cand of entityCandidates) {
      if (cand && typeof cand === 'string' && cand.trim()) {
        const trimmed = cand.trim();
        const lower = trimmed.toLowerCase();
        if (
          lower !== '' &&
          lower !== 'nn' &&
          lower !== 'cliente mostrador' &&
          lower !== 'compra de mercadería' &&
          lower !== 'compra'
        ) {
          entityName = trimmed;
          break;
        }
      }
    }

    let subtitle = '';
    if (entityName) {
      subtitle = entityName;
    } else {
      // Si no se cargó ninguna entidad, mostrar la Categoría del producto comprado
      const catCandidate =
        linkedOp?.metadata?.category ||
        rawItem?.originalDoc?.metadata?.category ||
        linkedOp?.category ||
        rawItem?.category;

      if (catCandidate && typeof catCandidate === 'string' && catCandidate.trim()) {
        const cleaned = cleanFinanceText(catCandidate);
        if (cleaned && cleaned.toLowerCase() !== 'compra de mercadería' && cleaned.toLowerCase() !== 'compra') {
          subtitle = cleaned;
        }
      }

      if (!subtitle) {
        const items = linkedOp?.items || rawItem?.originalDoc?.items || rawItem?.items;
        if (Array.isArray(items) && items.length > 0 && items[0]?.name) {
          subtitle = items[0].name;
        } else {
          subtitle = 'Mercadería';
        }
      }
    }

    return {
      kind: 'purchase',
      title,
      subtitle,
      isCancelled
    };
  }

  // 3. Gasto (expense)
  const isExpense = (
    rawItem?.flow === 'expense' ||
    rawItem?.isExpense ||
    opType === 'expense' ||
    textCategory.includes('gasto') ||
    textCategory.includes('egreso') ||
    textConcept.includes('gasto')
  );

  if (isExpense) {
    // Título: Rubro del gasto (si no tiene rubro, "Gasto")
    const rubroCandidates = [
      linkedOp?.metadata?.rubro,
      linkedOp?.metadata?.category,
      rawItem?.originalDoc?.metadata?.rubro,
      rawItem?.originalDoc?.metadata?.category,
      linkedOp?.category,
      rawItem?.category
    ].filter(c => c && !isGenericExpenseCategory(c) && c !== 'expense_payment' && c !== 'Pago Gasto') as string[];

    let rubro = rubroCandidates[0] ? cleanFinanceText(rubroCandidates[0]) : '';
    if (!rubro || rubro.toLowerCase() === 'gasto operativo') {
      rubro = 'Gasto';
    }
    const title = rubro;

    // Subtítulo: Nombre de la Entidad seleccionada en la tarjeta del gasto. Si no se cargó ninguna entidad, mostrar la Categoría / Concepto del gasto.
    const entityCandidates = [
      linkedOp?.entityName,
      rawItem?.entityName,
      rawItem?.originalDoc?.entityName,
      linkedOp?.supplierName,
      rawItem?.supplierName,
      rawItem?.originalDoc?.supplierName,
      linkedOp?.responsibleName,
      rawItem?.responsibleName
    ];

    let entityName = '';
    for (const cand of entityCandidates) {
      if (cand && typeof cand === 'string' && cand.trim()) {
        const trimmed = cand.trim();
        const lower = trimmed.toLowerCase();
        if (
          lower !== '' &&
          lower !== 'nn' &&
          lower !== 'cliente mostrador' &&
          lower !== 'administrador' &&
          lower !== 'pos_operator' &&
          lower !== 'gasto operativo'
        ) {
          entityName = trimmed;
          break;
        }
      }
    }

    let subtitle = '';
    if (entityName) {
      subtitle = entityName;
    } else {
      const conceptCandidates = [
        linkedOp?.concept,
        rawItem?.concept,
        rawItem?.originalDoc?.concept,
        linkedOp?.notes,
        rawItem?.notes,
        rawItem?.originalDoc?.notes,
        rawItem?.description,
        linkedOp?.description
      ].filter(Boolean) as string[];

      for (const d of conceptCandidates) {
        const cleaned = cleanFinanceText(d);
        if (cleaned && cleaned.toLowerCase() !== 'gasto' && cleaned.toLowerCase() !== 'pago gasto') {
          subtitle = cleaned;
          break;
        }
      }
      if (!subtitle) {
        subtitle = 'Gasto General';
      }
    }

    return {
      kind: 'expense',
      title,
      subtitle,
      isCancelled
    };
  }

  // 4. Default: Mostrador (pos)
  const title = 'Mostrador';
  const rawClient =
    rawItem?.clientName ||
    linkedOp?.clientName ||
    rawItem?.responsibleName ||
    rawItem?.customerName ||
    rawItem?.userName;

  let subtitle = 'NN';
  if (rawClient && typeof rawClient === 'string') {
    const trimmed = rawClient.trim();
    const lower = trimmed.toLowerCase();
    if (lower !== '' && lower !== 'nn' && lower !== 'cliente mostrador') {
      subtitle = trimmed;
    }
  }

  return {
    kind: 'pos',
    title,
    subtitle,
    isCancelled
  };
}

export function formatTimelineGroupDate(d: Date): { key: string; label: string } {
  const now = new Date();
  if (isSameDay(d, now)) {
    return { key: 'hoy', label: 'Hoy' };
  }
  const yesterday = new Date(now.getTime() - 24 * 3600 * 1000);
  if (isSameDay(d, yesterday)) {
    return { key: 'ayer', label: 'Ayer' };
  }
  const dayNum = d.getDate();
  const rawMonth = format(d, 'MMMM', { locale: es });
  const capitalizedMonth = rawMonth.charAt(0).toUpperCase() + rawMonth.slice(1);
  return { key: format(d, 'yyyy-MM-dd'), label: `${dayNum} ${capitalizedMonth}` };
}

export function formatPaymentMethodName(method?: string): string {
  if (!method) return 'Efectivo';
  const m = method.toLowerCase().trim();
  if (m === 'cash' || m.includes('efectivo')) return 'Efectivo';
  if (m === 'transfer' || m.includes('transferencia') || m.includes('transf')) return 'Transferencia';
  if (m === 'mercado_pago' || m === 'mercadopago' || m === 'mp') return 'Mercado Pago';
  if (m === 'credit' || m === 'debit' || m === 'card' || m.includes('tarjeta') || m.includes('crédito') || m.includes('credito') || m.includes('debito') || m.includes('débito')) return 'Tarjeta';
  if (m === 'fiado' || m.includes('pendiente') || m === 'pending') return 'Pendiente';
  if (m === 'mixed' || m === 'mixto') return 'Mixto';
  return method.charAt(0).toUpperCase() + method.slice(1);
}

export function formatMovementCategoryLabel(category: string, operationType?: string): string {
  if (category === 'sale_collection') return 'Cobro Venta Mostrador';
  if (category === 'booking_deposit') return 'Seña Alquiler Cancha';
  if (category === 'booking_settlement') return 'Liquidación Alquiler Cancha';
  if (category === 'historical_debt_payment') return 'Abono Deuda Histórica';
  if (category === 'refund') return 'Reintegro / Devolución';
  if (category === 'expense_payment') return 'Pago Gasto';
  if (category === 'booking_auto') {
    return operationType === 'court_booking' || operationType === 'booking'
      ? 'Cobro Alquiler Cancha'
      : 'Cobro Venta Mostrador';
  }
  return category;
}

export function formatMovementPaymentLabel(
  paymentMethod: string,
  paymentLines: Array<{ method: string; paymentMethod?: string; amount: number }>
): string {
  if (Array.isArray(paymentLines) && paymentLines.length > 0) {
    const nonZero = paymentLines.filter(l => Number(l.amount || 0) > 0);
    const active = nonZero.length > 0 ? nonZero : paymentLines;
    const unique = Array.from(
      new Set(active.map(l => formatPaymentMethodName(String(l.method || l.paymentMethod || ''))).filter(Boolean))
    );
    if (unique.length > 0) return unique.join(' + ');
  }
  return formatPaymentMethodName(paymentMethod) || 'Efectivo';
}

export type FinanceTrendIndicator = 'income' | 'expense' | 'net' | 'cash';

export interface FinanceTrendBadgeState {
  pct: string;
  text: string;
  rawPct: number;
  isFavorable: boolean;
}

export interface ResolveTrendBadgeParams {
  indicator: FinanceTrendIndicator;
  currentValue: number;
  previousValue: number;
  trend?: FinanceTrendResult | null;
  hasPreviousPeriod?: boolean;
  isAmountsHidden?: boolean;
}

export function resolveTrendBadgeState({
  indicator,
  currentValue,
  previousValue,
  trend,
  hasPreviousPeriod = true,
  isAmountsHidden = false
}: ResolveTrendBadgeParams): FinanceTrendBadgeState | null {
  if (!hasPreviousPeriod) return null;
  if (
    typeof currentValue !== 'number' ||
    typeof previousValue !== 'number' ||
    !Number.isFinite(currentValue) ||
    !Number.isFinite(previousValue)
  ) {
    return null;
  }

  const resolvedTrend = trend ?? computeTrend(currentValue, previousValue);
  if (!resolvedTrend || !Number.isFinite(resolvedTrend.rawPct)) {
    return null;
  }

  const normalizedPct = resolvedTrend.pct?.trim();
  if (
    resolvedTrend.rawPct === 0 ||
    normalizedPct === '0%' ||
    normalizedPct === '+0%' ||
    normalizedPct === '-0%'
  ) {
    return null;
  }

  const delta = currentValue - previousValue;
  const isPositiveChange = delta !== 0 ? delta > 0 : resolvedTrend.rawPct > 0;
  const isFavorable = indicator === 'expense' ? !isPositiveChange : isPositiveChange;

  return {
    pct: resolvedTrend.pct,
    text: isAmountsHidden ? '••%' : resolvedTrend.pct,
    rawPct: resolvedTrend.rawPct,
    isFavorable
  };
}

export interface CajaNetBreakdownRow {
  key: CajaBreakdownBucketKey;
  label: string;
  amount: number;
  income: number;
  expense: number;
}

export interface CajaNetBreakdownResult {
  rows: CajaNetBreakdownRow[];
  netTotal: number;
  hasMovements: boolean;
}

const CAJA_NET_BUCKET_ORDER: Array<{ key: CajaBreakdownBucketKey; label: string }> = [
  { key: 'cash', label: 'Efectivo' },
  { key: 'transfer', label: 'Transferencia' },
  { key: 'card', label: 'Tarjeta' },
  { key: 'mercado_pago', label: 'Mercado Pago' }
];

export function resolveCajaNetBreakdown(
  breakdown?: CajaBreakdownResult | null
): CajaNetBreakdownResult {
  if (!breakdown) {
    return {
      rows: [],
      netTotal: 0,
      hasMovements: false
    };
  }

  const incomeByKey = new Map<CajaBreakdownBucketKey, number>();
  const expenseByKey = new Map<CajaBreakdownBucketKey, number>();

  for (const item of breakdown.incomes || []) {
    incomeByKey.set(item.key, (incomeByKey.get(item.key) ?? 0) + (Number(item.amount) || 0));
  }

  for (const item of breakdown.expenses || []) {
    expenseByKey.set(item.key, (expenseByKey.get(item.key) ?? 0) + (Number(item.amount) || 0));
  }

  const rows: CajaNetBreakdownRow[] = [];
  let netTotal = 0;

  for (const bucket of CAJA_NET_BUCKET_ORDER) {
    const income = Math.round(incomeByKey.get(bucket.key) ?? 0);
    const expense = Math.round(expenseByKey.get(bucket.key) ?? 0);

    if (income !== 0 || expense !== 0) {
      const amount = income - expense;
      rows.push({
        key: bucket.key,
        label: bucket.label,
        amount,
        income,
        expense
      });
      netTotal += amount;
    }
  }

  return {
    rows,
    netTotal,
    hasMovements: Boolean(breakdown.hasMovements) && rows.length > 0
  };
}
