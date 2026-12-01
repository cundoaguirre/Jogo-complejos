import React, { useEffect, useState } from 'react';
import { differenceInDays, endOfWeek, format, isSameDay, isSameMonth, parseISO, startOfWeek } from 'date-fns';
import { es } from 'date-fns/locale';
import { X } from 'lucide-react';
import { motion } from 'motion/react';
import { Area, AreaChart, CartesianGrid, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts';
import { subscribeToBookings } from '../../../lib/firestoreSync';
import { cn } from '../../../lib/utils';
import type { Match } from '../../../types';

function parseChartDate(dateVal: any): Date | null {
  if (!dateVal) return null;
  try {
    if (dateVal instanceof Date) return isNaN(dateVal.getTime()) ? null : dateVal;
    if (typeof dateVal?.toDate === 'function') {
      const d = dateVal.toDate();
      return isNaN(d.getTime()) ? null : d;
    }
    if (typeof dateVal?.seconds === 'number') {
      const d = new Date(dateVal.seconds * 1000);
      return isNaN(d.getTime()) ? null : d;
    }
    const d = typeof dateVal === 'string' ? parseISO(dateVal) : new Date(dateVal);
    if (!isNaN(d.getTime())) return d;
    const fallback = new Date(dateVal);
    return isNaN(fallback.getTime()) ? null : fallback;
  } catch {
    return null;
  }
}

function formatChartDate(dateVal: any, formatStr: string, options?: any, fallback = '-'): string {
  const d = parseChartDate(dateVal);
  if (!d) return fallback;
  try {
    return format(d, formatStr, options);
  } catch {
    return fallback;
  }
}

export interface FinanceChartModalProps {
  isOpen: boolean;
  onClose: () => void;
  complexId?: string;
}

export const FinanceChartModal: React.FC<FinanceChartModalProps> = ({
  isOpen,
  onClose,
  complexId = ''
}) => {
  const [chartPeriod, setChartPeriod] = useState<'today' | 'week' | 'month' | 'year'>('month');
  const [chartData, setChartData] = useState<any[]>([]);
  const [bookings, setBookings] = useState<Match[]>([]);

  useEffect(() => {
    if (!isOpen || !complexId) return;
    const unsub = subscribeToBookings(complexId, (b) => setBookings(Array.isArray(b) ? b : []));
    return () => unsub();
  }, [isOpen, complexId]);

  useEffect(() => {
    if (!isOpen) return;
    const today = new Date();
    let incomeTx = bookings
      .filter((b) => b.status !== 'cancelled')
      .map((b) => {
        const price = Number(b.price || b.price_total || 0);
        const paid = b.payment_status === 'paid' ? price : Number(b.amount_paid || b.deposit || 0);
        return {
          date: b.date || (b.start_time ? String(b.start_time).split('T')[0] : new Date().toISOString().split('T')[0]),
          time: b.startTime || '18:00',
          amount: paid > 0 ? paid : price
        };
      });

    if (chartPeriod === 'today') {
      incomeTx = incomeTx.filter((t: any) => {
        const parsed = parseChartDate(t?.date);
        return parsed ? isSameDay(parsed, today) : false;
      });
    } else if (chartPeriod === 'week') {
      incomeTx = incomeTx.filter((t: any) => {
        const parsed = parseChartDate(t?.date);
        return parsed ? differenceInDays(today, parsed) <= 7 && differenceInDays(today, parsed) >= 0 : false;
      });
    } else if (chartPeriod === 'month') {
      incomeTx = incomeTx.filter((t: any) => {
        const parsed = parseChartDate(t?.date);
        return parsed ? isSameMonth(parsed, today) : false;
      });
    }

    const grouped: Record<string, number> = {};
    incomeTx.forEach((tx: any) => {
      const dateObj = new Date(tx.date);
      let key = '';
      if (chartPeriod === 'today') {
        key = tx.time.split(':')[0].padStart(2, '0') + ':00';
      } else if (chartPeriod === 'week' || chartPeriod === 'month') {
        key = `${dateObj.getDate().toString().padStart(2, '0')}/${(dateObj.getMonth() + 1).toString().padStart(2, '0')}`;
      } else if (chartPeriod === 'year') {
        const months = ['Ene', 'Feb', 'Mar', 'Abr', 'May', 'Jun', 'Jul', 'Ago', 'Sep', 'Oct', 'Nov', 'Dic'];
        key = months[dateObj.getMonth()];
      }
      grouped[key] = (grouped[key] || 0) + tx.amount;
    });

    if (chartPeriod === 'today') {
      const hours = [];
      for (let i = 8; i <= 23; i++) hours.push(i.toString().padStart(2, '0') + ':00');
      hours.forEach((h) => {
        if (!grouped[h]) grouped[h] = 0;
      });
    } else if (chartPeriod === 'year') {
      const months = ['Ene', 'Feb', 'Mar', 'Abr', 'May', 'Jun', 'Jul', 'Ago', 'Sep', 'Oct', 'Nov', 'Dic'];
      months.forEach((m) => {
        if (!grouped[m]) grouped[m] = 0;
      });
    }

    const dataArray = Object.entries(grouped).map(([time, amount]) => ({ time, amount }));
    if (chartPeriod === 'today' || chartPeriod === 'week' || chartPeriod === 'month') {
      dataArray.sort((a, b) => {
        if (chartPeriod === 'today') return a.time.localeCompare(b.time);
        const [dA, mA] = a.time.split('/');
        const [dB, mB] = b.time.split('/');
        const d1 = new Date(2024, Number(mA) - 1, Number(dA));
        const d2 = new Date(2024, Number(mB) - 1, Number(dB));
        return d1.getTime() - d2.getTime();
      });
    } else {
      const months = ['Ene', 'Feb', 'Mar', 'Abr', 'May', 'Jun', 'Jul', 'Ago', 'Sep', 'Oct', 'Nov', 'Dic'];
      dataArray.sort((a, b) => months.indexOf(a.time) - months.indexOf(b.time));
    }

    setChartData(dataArray);
  }, [isOpen, bookings, chartPeriod]);

  if (!isOpen) return null;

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
                ? `${formatChartDate(startOfWeek(new Date(), { weekStartsOn: 1 }), 'dd/MM')} al ${formatChartDate(endOfWeek(new Date(), { weekStartsOn: 1 }), 'dd/MM')}`
                : chartPeriod === 'month'
                ? formatChartDate(new Date(), 'MMMM', { locale: es }).replace(/^./, (c) => c.toUpperCase())
                : formatChartDate(new Date(), 'yyyy')}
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
                  onClick={() => setChartPeriod(tab.id as any)}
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
              ${chartData.reduce((acc, curr) => acc + curr.amount, 0).toLocaleString()}
            </div>
          </div>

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
        </div>
      </motion.div>
    </div>
  );
};
