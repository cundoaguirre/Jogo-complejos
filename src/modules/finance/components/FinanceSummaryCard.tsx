import React from 'react';
import { KpiBreakdownTrigger } from '../../../components/finance/KpiBreakdownBadge';
import { cn } from '../../../lib/utils';
import { computeTrend } from '../domain/period';
import {
  resolveTrendBadgeState,
  type FinanceTrendIndicator
} from '../formatters/financeDisplayFormatters';
import type { FinanceViewSnapshot } from '../types/finance.types';
import {
  FinanceCoinCircleIcon,
  FinanceSwapArrowsIcon,
  FinanceWalletIcon
} from './FinanceIcons';

export interface FinanceSummaryCardProps {
  snapshot: FinanceViewSnapshot;
  isAmountsHidden?: boolean;
}

function formatMoneyDisplay(value: number, isHidden = false): string {
  if (isHidden) return '$••••';
  const rounded = Math.round(Number(value) || 0);
  if (rounded < 0) {
    return `-$${Math.abs(rounded).toLocaleString('es-AR')}`;
  }
  return `$${rounded.toLocaleString('es-AR')}`;
}

export const FinanceSummaryCard: React.FC<FinanceSummaryCardProps> = ({
  snapshot,
  isAmountsHidden = false
}) => {
  const {
    currentSummary: financialSummary,
    previousSummary,
    incomeTrend,
    cashTrend,
    porCobrarPct,
    porPagarPct,
    cajaBreakdown,
    range
  } = snapshot;

  const hasPreviousPeriod = Boolean(range?.previous && previousSummary);
  const compareLabel = range?.compareLabel ?? '';

  const expenseTrend = hasPreviousPeriod
    ? computeTrend(financialSummary.economicExpense, previousSummary.economicExpense)
    : null;
  const netTrend = hasPreviousPeriod
    ? computeTrend(financialSummary.netResult, previousSummary.netResult)
    : null;

  const topKpiCards: Array<{
    key: Extract<FinanceTrendIndicator, 'income' | 'expense' | 'net'>;
    label: string;
    value: number;
    previousValue: number;
    badge: ReturnType<typeof resolveTrendBadgeState>;
  }> = [
    {
      key: 'income',
      label: 'Ingresos',
      value: financialSummary.economicIncome,
      previousValue: previousSummary?.economicIncome ?? 0,
      badge: resolveTrendBadgeState({
        indicator: 'income',
        currentValue: financialSummary.economicIncome,
        previousValue: previousSummary?.economicIncome,
        trend: incomeTrend,
        hasPreviousPeriod,
        isAmountsHidden
      })
    },
    {
      key: 'expense',
      label: 'Egresos',
      value: financialSummary.economicExpense,
      previousValue: previousSummary?.economicExpense ?? 0,
      badge: resolveTrendBadgeState({
        indicator: 'expense',
        currentValue: financialSummary.economicExpense,
        previousValue: previousSummary?.economicExpense,
        trend: expenseTrend,
        hasPreviousPeriod,
        isAmountsHidden
      })
    },
    {
      key: 'net',
      label: 'Neto',
      value: financialSummary.netResult,
      previousValue: previousSummary?.netResult ?? 0,
      badge: resolveTrendBadgeState({
        indicator: 'net',
        currentValue: financialSummary.netResult,
        previousValue: previousSummary?.netResult,
        trend: netTrend,
        hasPreviousPeriod,
        isAmountsHidden
      })
    }
  ];

  const cashBadge = resolveTrendBadgeState({
    indicator: 'cash',
    currentValue: financialSummary.cashAvailable,
    previousValue: previousSummary?.cashAvailable,
    trend: cashTrend,
    hasPreviousPeriod,
    isAmountsHidden
  });

  return (
    <div className="lg:col-span-5 lg:sticky lg:top-20 space-y-3">
      {/* 1. Tres tarjetas superiores: Ingresos, Egresos, Neto */}
      <div className="grid grid-cols-3 gap-2 sm:gap-3 items-stretch">
        {topKpiCards.map((card) => (
          <div
            key={card.key}
            className="bg-[#FFFFFF] dark:bg-slate-900 rounded-[6px] border-0 outline-none shadow-none px-2.5 py-3 sm:px-3 sm:py-3.5 flex flex-col justify-start min-w-0"
          >
            {/* Grupo 1: Título */}
            <div className="text-[9.5px] md:text-xs font-bold text-[#999494] dark:text-slate-400 leading-tight truncate">
              {card.label}
            </div>

            {/* Grupo 2: Monto principal + Comparación cercana con badge semántico */}
            <div className="mt-3.5 sm:mt-4 min-w-0">
              <div className="text-[17px] sm:text-[18px] md:text-xl font-bold text-[#535353] dark:text-slate-100 leading-none tabular-nums tracking-[-0.02em] truncate">
                {formatMoneyDisplay(card.value, isAmountsHidden)}
              </div>

              {hasPreviousPeriod && (
                <div className="mt-1.5 flex items-center gap-1 flex-wrap leading-tight">
                  <span className="text-[8px] md:text-[9px] font-normal text-[#999494] dark:text-slate-400">
                    {compareLabel}
                  </span>
                  <span className="text-[8px] md:text-[9px] font-bold text-[#999494] dark:text-slate-300 tabular-nums">
                    {formatMoneyDisplay(card.previousValue, isAmountsHidden)}
                  </span>
                  {card.badge && (
                    <span
                      className={cn(
                        'inline-flex items-center px-1.5 py-[2px] rounded-full text-white text-[8px] md:text-[9px] font-normal leading-none tabular-nums shadow-none',
                        card.badge.isFavorable ? 'bg-[#062EFC]' : 'bg-red-600'
                      )}
                    >
                      {card.badge.text}
                    </span>
                  )}
                </div>
              )}
            </div>
          </div>
        ))}
      </div>

      {/* 2. Tarjeta horizontal Caja (manteniendo desglose interactivo al mantener presionado) */}
      <KpiBreakdownTrigger
        breakdown={cajaBreakdown}
        isAmountsHidden={isAmountsHidden}
        className="cursor-pointer block"
      >
        <div className="bg-[#FFFFFF] dark:bg-slate-900 rounded-[6px] border-0 outline-none shadow-none px-3.5 py-3.5 sm:px-4 sm:py-4 flex items-center justify-between gap-3">
          {/* Izquierda: Ícono billetera a la izquierda + bloque Caja / monto / comparación alineado a su columna */}
          <div className="min-w-0 flex-1 flex items-start gap-2.5 sm:gap-3">
            <div className="w-9 h-9 sm:w-10 sm:h-10 rounded-[6px] bg-[#062EFC]/20 text-[#062EFC] dark:bg-[#062EFC]/25 dark:text-[#6680FF] flex items-center justify-center shrink-0">
              <FinanceWalletIcon size={20} />
            </div>

            <div className="min-w-0 flex-1">
              <div className="text-[9.5px] md:text-xs font-bold text-[#999494] dark:text-slate-400 leading-tight">
                Caja
              </div>

              <div className="mt-2 text-[17px] sm:text-xl md:text-2xl font-bold text-black dark:text-white leading-none tabular-nums tracking-[-0.02em] truncate">
                {formatMoneyDisplay(financialSummary.cashAvailable, isAmountsHidden)}
              </div>

              {hasPreviousPeriod && (
                <div className="mt-1.5 flex items-center gap-1 flex-wrap leading-tight">
                  <span className="text-[8px] md:text-[10px] font-normal text-[#999494] dark:text-slate-400">
                    {compareLabel}
                  </span>
                  <span className="text-[8px] md:text-[10px] font-bold text-[#999494] dark:text-slate-300 tabular-nums">
                    {formatMoneyDisplay(previousSummary.cashAvailable, isAmountsHidden)}
                  </span>
                  {cashBadge && (
                    <span
                      className={cn(
                        'inline-flex items-center px-1.5 py-[2px] rounded-full text-white text-[8px] md:text-[9.5px] font-normal leading-none tabular-nums shadow-none',
                        cashBadge.isFavorable ? 'bg-[#062EFC]' : 'bg-red-600'
                      )}
                    >
                      {cashBadge.text}
                    </span>
                  )}
                </div>
              )}
            </div>
          </div>

          {/* Derecha: Por cobrar y Por pagar con íconos alineados horizontalmente (#999494) */}
          <div className="space-y-2.5 shrink-0">
            <div>
              <div className="flex items-center gap-1.5">
                <FinanceCoinCircleIcon
                  size={14}
                  className="text-[#999494] dark:text-slate-400 shrink-0"
                />
                <span className="text-[9.5px] md:text-xs font-bold text-[#999494] dark:text-slate-400 leading-tight whitespace-nowrap">
                  Por cobrar ({porCobrarPct}%)
                </span>
              </div>
              <div className="text-[8px] md:text-[10px] font-normal text-[#999494] dark:text-slate-400 mt-0.5 pl-[20px] tabular-nums">
                {formatMoneyDisplay(financialSummary.pendingToCollect, isAmountsHidden)}
              </div>
            </div>

            <div>
              <div className="flex items-center gap-1.5">
                <FinanceSwapArrowsIcon
                  size={14}
                  className="text-[#999494] dark:text-slate-400 shrink-0"
                />
                <span className="text-[9.5px] md:text-xs font-bold text-[#999494] dark:text-slate-400 leading-tight whitespace-nowrap">
                  Por pagar ({porPagarPct}%)
                </span>
              </div>
              <div className="text-[8px] md:text-[10px] font-normal text-[#999494] dark:text-slate-400 mt-0.5 pl-[20px] tabular-nums">
                {formatMoneyDisplay(financialSummary.pendingToPay, isAmountsHidden)}
              </div>
            </div>
          </div>
        </div>
      </KpiBreakdownTrigger>
    </div>
  );
};
