import React, { useMemo, useState } from 'react';
import { AlertCircle, Download, FileText, Loader2, RefreshCw, X } from 'lucide-react';
import { motion } from 'motion/react';
import type { BookingQueryAdapter } from '../../../lib/bookings';
import type { FinanceQueryAdapter } from '../../../lib/financeQueries';
import { useReportsModalData } from '../hooks/useReportsModalData';
import {
  addDaysToYmd,
  addMonthsToYmd,
  formatCalendarDateEs,
  getComplexNowParts,
  getDaysInMonth,
  getWeekBoundsYmd,
  resolveTemporalTimeZone
} from '../../../shared/temporal';

export interface ReportsModalProps {
  isOpen: boolean;
  onClose: () => void;
  complexId?: string;
  complexName?: string;
  bookings?: any[];
  courts?: any[];
  venueProfile?: any;
  operations?: any[];
  financialMovements?: any[];
  transactions?: any[];
  bookingAdapter?: BookingQueryAdapter;
  financeAdapter?: FinanceQueryAdapter;
}

export const ReportsModal: React.FC<ReportsModalProps> = ({
  isOpen,
  onClose,
  complexId = '',
  complexName = 'Mi Complejo',
  bookings,
  courts,
  venueProfile,
  operations,
  financialMovements,
  transactions,
  bookingAdapter,
  financeAdapter
}) => {
  const [activeTab, setActiveTab] = useState<'weekly' | 'monthly'>('weekly');
  const complexTimeZone = resolveTemporalTimeZone(venueProfile);

  const {
    activeRequestKey,
    activePeriodType,
    isLoading: isGeneratingReport,
    error: reportError,
    lastFailedRequest,
    downloadReport,
    retry: retryFailedReport,
    clearError
  } = useReportsModalData({
    isOpen,
    complexId,
    complexName,
    venueProfile,
    courts,
    bookings,
    operations,
    financialMovements,
    transactions,
    bookingAdapter,
    financeAdapter
  });

  const downloadingWeek = activePeriodType === 'weekly' ? activeRequestKey : null;
  const downloadingMonth = activePeriodType === 'monthly' ? activeRequestKey : null;

  // Generate last 8 weeks (Monday to Sunday) in the complex's IANA timezone
  const weeks = useMemo(() => {
    const list = [];
    const todayYmd = getComplexNowParts(complexTimeZone).ymd;
    const currentWeek = getWeekBoundsYmd(todayYmd, 1);
    for (let i = 0; i < 8; i++) {
      const startStr = addDaysToYmd(currentWeek.startYmd, -i * 7);
      const endStr = addDaysToYmd(startStr, 6);
      const key = `${startStr}_${endStr}`;

      let badgeLabel = '';
      let badgeColor = 'bg-slate-100 text-slate-700 dark:bg-slate-800 dark:text-slate-300';
      if (i === 0) {
        badgeLabel = 'Esta semana (En curso)';
        badgeColor = 'bg-[#129D44]/15 text-[#129D44] font-bold border border-[#129D44]/30';
      } else if (i === 1) {
        badgeLabel = 'Semana anterior';
        badgeColor = 'bg-[#062EFC]/10 text-[#062EFC] dark:bg-[#062EFC]/20 dark:text-[#6680FF] font-semibold';
      } else {
        badgeLabel = `Semana ${formatCalendarDateEs(startStr, 'dd_mm')}`;
      }

      list.push({
        key,
        startStr,
        endStr,
        label: `${formatCalendarDateEs(startStr, 'dd_mm')} al ${formatCalendarDateEs(endStr, 'dd_mm_yyyy')}`,
        badgeLabel,
        badgeColor,
        isCurrent: i === 0
      });
    }
    return list;
  }, [complexTimeZone]);

  // Generate last 6 months in the complex's IANA timezone
  const months = useMemo(() => {
    const list = [];
    const todayYmd = getComplexNowParts(complexTimeZone).ymd;
    const firstOfCurrentMonth = `${todayYmd.slice(0, 7)}-01`;
    for (let i = 0; i < 6; i++) {
      const monthFirstYmd = addMonthsToYmd(firstOfCurrentMonth, -i);
      const id = monthFirstYmd.slice(0, 7);
      list.push({
        id,
        label: formatCalendarDateEs(monthFirstYmd, 'month_year_heading').toLowerCase()
      });
    }
    return list;
  }, [complexTimeZone]);

  const handleDownloadWeeklyReport = async (w: { startStr: string; endStr: string; key: string }) => {
    if (isGeneratingReport || !complexId) return;
    await downloadReport({
      key: w.key,
      periodType: 'weekly',
      startDateStr: w.startStr,
      endDateStr: w.endStr
    });
  };

  const handleDownloadMonthly = async (monthId: string, monthLabel: string) => {
    if (isGeneratingReport || !complexId) return;
    const [year, month] = monthId.split('-').map(Number);
    const startDateStr = `${monthId}-01`;
    const lastDay = getDaysInMonth(year, month);
    const endDateStr = `${monthId}-${String(lastDay).padStart(2, '0')}`;

    await downloadReport({
      key: monthId,
      periodType: 'monthly',
      startDateStr,
      endDateStr,
      periodLabel: monthLabel
    });
  };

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
        exit={{ opacity: 0, scale: 0.95 }}
        onClick={(e) => e.stopPropagation()}
        className="bg-white dark:bg-slate-900 rounded-3xl shadow-2xl w-full max-w-md overflow-hidden border border-slate-100 dark:border-slate-800"
      >
        {/* Header */}
        <div className="flex justify-between items-start p-5 border-b border-gray-100 dark:border-slate-800">
          <div>
            <h2 className="text-xl font-bold text-gray-900 dark:text-white flex items-center gap-2">
              <span>Reportes de Gestión</span>
              <span className="text-[10px] font-black tracking-wider uppercase px-2 py-0.5 rounded-full bg-[#129D44]/15 text-[#129D44]">
                PDF Oficial
              </span>
            </h2>
            <p className="text-xs text-gray-500 dark:text-gray-400 mt-1">
              Descargá resúmenes ejecutivos con finanzas, ocupación y métricas
            </p>
          </div>
          <button
            type="button"
            onClick={(e) => {
              e.preventDefault();
              e.stopPropagation();
              onClose();
            }}
            className="p-2 bg-gray-100 dark:bg-slate-800 text-gray-500 rounded-full hover:bg-gray-200 dark:hover:bg-slate-700 transition-colors cursor-pointer"
          >
            <X size={18} />
          </button>
        </div>

        {/* Tab Selector */}
        <div className="px-5 pt-3">
          <div className="grid grid-cols-2 p-1 bg-gray-100 dark:bg-slate-800 rounded-xl">
            <button
              type="button"
              onClick={() => {
                clearError();
                setActiveTab('weekly');
              }}
              className={`py-2 text-xs font-bold rounded-lg transition-all ${
                activeTab === 'weekly'
                  ? 'bg-white dark:bg-slate-900 text-[#129D44] shadow-sm'
                  : 'text-gray-500 dark:text-gray-400 hover:text-gray-800'
              }`}
            >
              Reporte Semanal (Ejecutivo)
            </button>
            <button
              type="button"
              onClick={() => {
                clearError();
                setActiveTab('monthly');
              }}
              className={`py-2 text-xs font-bold rounded-lg transition-all ${
                activeTab === 'monthly'
                  ? 'bg-white dark:bg-slate-900 text-[#129D44] shadow-sm'
                  : 'text-gray-500 dark:text-gray-400 hover:text-gray-800'
              }`}
            >
              Resúmenes Mensuales
            </button>
          </div>
        </div>

        {reportError && (
          <div className="mx-5 mt-3 p-3 rounded-2xl bg-red-50 dark:bg-red-950/40 border border-red-200 dark:border-red-900/60 flex items-start justify-between gap-3">
            <div className="flex items-start gap-2 text-xs text-red-700 dark:text-red-300">
              <AlertCircle size={16} className="shrink-0 mt-0.5" />
              <span>
                {reportError.message || 'No se pudieron cargar los datos del reporte.'}
              </span>
            </div>
            {lastFailedRequest && (
              <button
                type="button"
                onClick={() => void retryFailedReport()}
                disabled={isGeneratingReport}
                className="shrink-0 inline-flex items-center gap-1 px-2.5 py-1 rounded-xl bg-red-600 text-white text-[11px] font-bold hover:bg-red-700 disabled:opacity-60 cursor-pointer"
              >
                <RefreshCw size={12} />
                <span>Reintentar</span>
              </button>
            )}
          </div>
        )}

        {/* Body content */}
        <div className="p-5 space-y-2 max-h-[60vh] overflow-y-auto">
          {activeTab === 'weekly' ? (
            <div className="space-y-2">
              <div className="text-[11px] font-medium text-gray-400 px-1 mb-2">
                Semanas de Lunes a Domingo (con desglose financiero, ocupación y Jogo):
              </div>
              {weeks.map((w, wIdx) => {
                const isLoading = downloadingWeek === w.key;
                return (
                  <button
                    type="button"
                    key={`report-week-${w.key}-${wIdx}`}
                    onClick={() => handleDownloadWeeklyReport(w)}
                    disabled={isGeneratingReport}
                    className="w-full flex items-center justify-between p-3.5 bg-gray-50 dark:bg-slate-800/60 hover:bg-[#129D44]/5 hover:border-[#129D44]/30 rounded-2xl border border-gray-100 dark:border-slate-800 transition-all text-left group disabled:opacity-60 cursor-pointer"
                  >
                    <div className="flex items-center gap-3">
                      <div className="p-2.5 bg-white dark:bg-slate-800 rounded-xl text-[#129D44] shadow-sm border border-gray-100 dark:border-slate-700 group-hover:bg-[#129D44] group-hover:text-white transition-colors">
                        <FileText size={18} />
                      </div>
                      <div>
                        <div className="flex items-center gap-2">
                          <span className="font-bold text-gray-800 dark:text-slate-100 text-sm">
                            {w.label}
                          </span>
                        </div>
                        <span className={`inline-block text-[10px] px-2 py-0.5 rounded-full mt-1 ${w.badgeColor}`}>
                          {w.badgeLabel}
                        </span>
                      </div>
                    </div>
                    <div className="flex items-center gap-2 pl-2">
                      {isLoading ? (
                        <div className="flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-[#129D44]/10 text-[#129D44] text-xs font-semibold">
                          <Loader2 size={16} className="animate-spin" />
                          <span>Generando...</span>
                        </div>
                      ) : (
                        <div className="p-2 rounded-xl text-gray-400 group-hover:text-[#129D44] group-hover:bg-[#129D44]/10 transition-colors">
                          <Download size={18} />
                        </div>
                      )}
                    </div>
                  </button>
                );
              })}
            </div>
          ) : (
            <div className="space-y-2">
              <div className="text-[11px] font-medium text-gray-400 px-1 mb-2">
                Resúmenes mensuales consolidados de ingresos y egresos:
              </div>
              {months.map((m, mIdx) => {
                const isLoading = downloadingMonth === m.id;
                return (
                  <button
                    type="button"
                    key={`report-month-${m.id || mIdx}-${mIdx}`}
                    onClick={() => handleDownloadMonthly(m.id, m.label)}
                    disabled={isGeneratingReport}
                    className="w-full flex items-center justify-between p-3.5 bg-gray-50 dark:bg-slate-800/60 hover:bg-[#129D44]/5 hover:border-[#129D44]/30 rounded-2xl border border-gray-100 dark:border-slate-800 transition-all text-left group disabled:opacity-60 cursor-pointer"
                  >
                    <div className="flex items-center gap-3">
                      <div className="p-2.5 bg-white dark:bg-slate-800 rounded-xl text-[#129D44] shadow-sm border border-gray-100 dark:border-slate-700 group-hover:bg-[#129D44] group-hover:text-white transition-colors">
                        <FileText size={18} />
                      </div>
                      <span className="font-bold text-gray-800 dark:text-slate-100 text-sm capitalize">
                        {m.label}
                      </span>
                    </div>
                    <div className="flex items-center gap-2 pl-2">
                      {isLoading ? (
                        <div className="flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-[#129D44]/10 text-[#129D44] text-xs font-semibold">
                          <Loader2 size={16} className="animate-spin" />
                          <span>Generando...</span>
                        </div>
                      ) : (
                        <div className="p-2 rounded-xl text-gray-400 group-hover:text-[#129D44] group-hover:bg-[#129D44]/10 transition-colors">
                          <Download size={18} />
                        </div>
                      )}
                    </div>
                  </button>
                );
              })}
            </div>
          )}
        </div>
      </motion.div>
    </div>
  );
};
