import React, { useState } from 'react';
import { AlertCircle, Loader2, RefreshCw, X } from 'lucide-react';
import { motion } from 'motion/react';
import { Area, AreaChart, CartesianGrid, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts';
import type { BookingQueryAdapter, BookingQueryError } from '../../../lib/bookings';
import { cn } from '../../../lib/utils';
import {
  formatCalendarDateEs,
  getComplexNowParts,
  getWeekBoundsYmd,
} from '../../../shared/temporal';
import type { FinanceChartPeriod } from '../domain/incomeChart';
import { useFinanceChartData, type VenueTimeZoneResolver } from '../hooks/useFinanceChartData';

export interface FinanceChartModalProps {
  isOpen: boolean;
  onClose: () => void;
  complexId?: string;
  initialPeriod?: FinanceChartPeriod;
  adapter?: BookingQueryAdapter;
  resolveTimeZone?: VenueTimeZoneResolver;
  nowMs?: number;
}

function describeFinanceChartError(error: BookingQueryError | null): string {
  if (!error) return 'No se pudieron cargar los datos de ingresos.';
  if (error.code === 'missing-index' || error.firestoreCode === 'failed-precondition') {
    return 'Falta un índice compuesto requerido en Firestore para consultar este período.';
  }
  if (error.code === 'permission-denied') {
    return 'No tenés permisos suficientes para consultar los ingresos de este complejo.';
  }
  if (error.code === 'unavailable') {
    return 'Firestore no está disponible temporalmente. Verificá tu conexión e intentá nuevamente.';
  }
  return error.message || 'No se pudieron cargar los datos de ingresos.';
}

export const FinanceChartModal: React.FC<FinanceChartModalProps> = ({
  isOpen,
  onClose,
  complexId = '',
  initialPeriod = 'month',
  adapter,
  resolveTimeZone,
  nowMs,
}) => {
  const [chartPeriod, setChartPeriod] = useState<FinanceChartPeriod>(initialPeriod);

  const {
    chartData,
    totalAmount,
    complexTimeZone,
    periodRange,
    coverage,
    fromCache,
    dataState,
    loading,
    error,
    reload,
  } = useFinanceChartData({
    isOpen,
    complexId,
    period: chartPeriod,
    adapter,
    resolveTimeZone,
    nowMs,
  });

  if (!isOpen) return null;

  const nowParts = getComplexNowParts(complexTimeZone, nowMs);
  const currentWeek = getWeekBoundsYmd(nowParts.ymd, 1);

  return (
    <div
      className="fixed inset-0 z-[60] flex items-center justify-center bg-black/50 backdrop-blur-sm p-4"
      onClick={(e) => {
        e.preventDefault();
        e.stopPropagation();
        onClose();
      }}
    >
      <motion.div
        initial={{ opacity: 0, scale: 0.95 }}
        animate={{ opacity: 1, scale: 1 }}
        onClick={(e) => e.stopPropagation()}
        className="bg-white w-full max-w-2xl rounded-3xl overflow-hidden shadow-2xl flex flex-col"
      >
        <div className="p-4 md:p-6 border-b border-gray-100 flex justify-between items-start">
          <div>
            <h3 className="font-bold text-lg md:text-xl text-gray-900">Gráfico de Ingresos</h3>
            <div className="text-xs sm:text-sm text-gray-500 font-medium mt-1">
              {chartPeriod === 'today'
                ? '24hs'
                : chartPeriod === 'week'
                ? `${formatCalendarDateEs(currentWeek.startYmd, 'dd_mm')} al ${formatCalendarDateEs(currentWeek.endYmd, 'dd_mm')}`
                : chartPeriod === 'month'
                ? formatCalendarDateEs(nowParts.ymd, 'month_year_heading').split(' ')[0]
                : String(nowParts.year)}
            </div>
          </div>
          <button
            type="button"
            onClick={(e) => {
              e.preventDefault();
              e.stopPropagation();
              onClose();
            }}
            className="text-gray-400 hover:text-gray-600"
          >
            <X size={24} />
          </button>
        </div>

        <div className="p-4 md:p-6 flex-1 min-h-[300px]">
          <div className="flex justify-between items-center mb-6">
            <div className="flex gap-2 overflow-x-auto no-scrollbar">
              {[
                { id: 'today', label: 'Hoy' },
                { id: 'week', label: 'Sem' },
                { id: 'month', label: 'Mes' }
              ].map((tab, tIdx) => (
                <button
                  type="button"
                  key={`chart-modal-tab-${tab.id}-${tIdx}`}
                  onClick={() => setChartPeriod(tab.id as FinanceChartPeriod)}
                  className={cn(
                    'px-4 py-2 rounded-full text-sm font-bold whitespace-nowrap transition-all',
                    chartPeriod === tab.id
                      ? 'bg-emerald-50 text-emerald-600 border border-emerald-200 shadow-sm'
                      : 'bg-gray-50 text-gray-500 hover:bg-gray-100'
                  )}
                >
                  {tab.label}
                </button>
              ))}
            </div>
            <div className="text-emerald-600 font-bold text-lg tracking-tight whitespace-nowrap pl-4">
              {loading
                ? 'Cargando...'
                : dataState === 'error'
                  ? '—'
                  : `$${totalAmount.toLocaleString()}`}
            </div>
          </div>

          {dataState === 'partial' && (
            <div className="mb-4 rounded-xl border border-amber-200 bg-amber-50 px-3.5 py-2.5 flex items-center justify-between gap-3 text-xs text-amber-900">
              <span className="font-medium">
                Cobertura parcial de caché para este período. El total puede estar incompleto.
              </span>
              <button
                type="button"
                onClick={reload}
                className="font-bold text-amber-800 hover:underline shrink-0"
              >
                Actualizar
              </button>
            </div>
          )}

          {loading ? (
            <div className="w-full h-[250px] md:h-[300px] flex flex-col items-center justify-center gap-2 text-gray-500">
              <Loader2 size={24} className="animate-spin text-emerald-600" />
              <p className="text-xs font-semibold">Consultando ingresos del período...</p>
            </div>
          ) : dataState === 'error' ? (
            <div
              role="alert"
              className="w-full h-[250px] md:h-[300px] flex flex-col items-center justify-center gap-3 text-center px-4"
            >
              <div className="w-10 h-10 rounded-full bg-rose-50 text-rose-600 flex items-center justify-center">
                <AlertCircle size={20} />
              </div>
              <div className="space-y-1 max-w-sm">
                <p className="text-sm font-bold text-gray-900">Error al consultar ingresos</p>
                <p className="text-xs text-gray-600">{describeFinanceChartError(error)}</p>
              </div>
              <button
                type="button"
                onClick={reload}
                className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-bold transition-colors"
              >
                <RefreshCw size={13} />
                Reintentar
              </button>
            </div>
          ) : (
            <>
              <div className="w-full h-[250px] md:h-[300px]">
                <ResponsiveContainer width="100%" height="100%">
                  <AreaChart data={chartData} margin={{ top: 10, right: 10, left: 0, bottom: 0 }}>
                    <defs>
                      <linearGradient id="colorIncome" x1="0" y1="0" x2="0" y2="1">
                        <stop offset="5%" stopColor="#10b981" stopOpacity={0.3} />
                        <stop offset="95%" stopColor="#10b981" stopOpacity={0} />
                      </linearGradient>
                    </defs>
                    <CartesianGrid strokeDasharray="3 3" vertical={false} stroke="#f3f4f6" />
                    <XAxis
                      dataKey="time"
                      axisLine={false}
                      tickLine={false}
                      tick={{ fontSize: 12, fill: '#9ca3af' }}
                      dy={10}
                      tickFormatter={(val) => {
                        if (chartPeriod === 'today') return val.split(':')[0];
                        if (chartPeriod === 'week' || chartPeriod === 'month') return val.split('/')[0];
                        return val;
                      }}
                    />
                    <YAxis
                      axisLine={false}
                      tickLine={false}
                      tick={{ fontSize: 12, fill: '#9ca3af' }}
                      tickFormatter={(value) => {
                        if (value >= 1000000) return (value / 1000000).toFixed(value % 1000000 === 0 ? 0 : 1) + 'M';
                        if (value >= 1000) return (value / 1000).toFixed(value % 1000 === 0 ? 0 : 1) + 'k';
                        return value;
                      }}
                      width={40}
                    />
                    <Tooltip
                      cursor={{ stroke: '#10b981', strokeWidth: 1, strokeDasharray: '4 4' }}
                      contentStyle={{
                        borderRadius: '12px',
                        border: 'none',
                        boxShadow: '0 4px 6px -1px rgba(0, 0, 0, 0.1)'
                      }}
                      formatter={(value: number) => [`${value.toLocaleString()}`, 'Ingresos']}
                      labelStyle={{ color: '#6b7280', fontWeight: 'bold', marginBottom: '4px' }}
                    />
                    <Area
                      type="monotone"
                      dataKey="amount"
                      stroke="#10b981"
                      strokeWidth={3}
                      fillOpacity={1}
                      fill="url(#colorIncome)"
                    />
                  </AreaChart>
                </ResponsiveContainer>
              </div>
              <div className="mt-2 flex items-center justify-between text-[11px] text-gray-400">
                <span>
                  {dataState === 'empty'
                    ? 'Sin reservas registradas en este período'
                    : `${periodRange.startDate} al ${periodRange.endDate}`}
                </span>
                <span>
                  {fromCache ? 'Caché local' : 'Consulta acotada'}
                  {coverage?.excludesLegacyWithoutDate ? ' · Excluye docs legacy sin date' : ''}
                </span>
              </div>
            </>
          )}
        </div>
      </motion.div>
    </div>
  );
};
