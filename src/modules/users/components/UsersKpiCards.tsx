import React from 'react';
import { cn } from '../../../lib/utils';
import type { UsersKpiSnapshot } from '../types/users.types';

export interface UsersKpiCardsProps {
  snapshot: UsersKpiSnapshot;
  loading?: boolean;
  error?: { message: string } | null;
  onRetry?: () => void;
}

function formatCountDisplay(value: number): string {
  return Math.max(0, Math.round(Number(value) || 0)).toLocaleString('es-AR');
}

export const UsersKpiCards: React.FC<UsersKpiCardsProps> = ({
  snapshot,
  loading = false,
  error = null,
  onRetry,
}) => {
  return (
    <div className="space-y-2">
      <div
        className={cn(
          'grid grid-cols-3 gap-2 sm:gap-3 items-stretch transition-opacity duration-150',
          loading ? 'opacity-70' : 'opacity-100'
        )}
      >
        {snapshot.cards.map((card) => (
          <div
            key={card.key}
            className="bg-[#FFFFFF] dark:bg-slate-900 rounded-[6px] border-0 outline-none shadow-none px-2.5 py-3 sm:px-3 sm:py-3.5 flex flex-col justify-start min-w-0"
          >
            <div className="text-[9.5px] md:text-xs font-bold text-[#999494] dark:text-slate-400 leading-tight truncate">
              {card.label}
            </div>

            <div className="mt-3.5 sm:mt-4 min-w-0">
              <div className="text-[17px] sm:text-[18px] md:text-xl font-bold text-[#535353] dark:text-white leading-none tabular-nums tracking-[-0.02em] truncate">
                {formatCountDisplay(card.value)}
              </div>

              <div className="mt-1.5 flex items-center gap-1 flex-wrap leading-tight min-h-[16px]">
                {card.key === 'usuarios' ? (
                  snapshot.period !== 'total' && typeof card.periodAdditions === 'number' && (
                    <>
                      <span className="text-[8px] md:text-[9px] font-bold text-[#062EFC] dark:text-blue-400 tabular-nums">
                        +{formatCountDisplay(card.periodAdditions)}
                      </span>
                      {card.periodAdditionsLabel && (
                        <span className="text-[8px] md:text-[9px] font-normal text-[#999494] dark:text-slate-400">
                          {card.periodAdditionsLabel}
                        </span>
                      )}
                    </>
                  )
                ) : (
                  snapshot.period !== 'total' && snapshot.compareLabel && (
                    <>
                      <span className="text-[8px] md:text-[9px] font-normal text-[#999494] dark:text-slate-400">
                        {snapshot.compareLabel}
                      </span>
                      <span className="text-[8px] md:text-[9px] font-bold text-[#999494] dark:text-slate-300 tabular-nums">
                        {formatCountDisplay(card.previousValue)}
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
                    </>
                  )
                )}
              </div>
            </div>
          </div>
        ))}
      </div>

      {error && (
        <div className="px-3 py-2 rounded-[6px] bg-red-50 dark:bg-red-950/30 border border-red-200 dark:border-red-900/50 flex items-center justify-between gap-2 text-[11px] text-red-700 dark:text-red-300">
          <span>No se pudieron actualizar las métricas de usuarios.</span>
          {onRetry && (
            <button
              type="button"
              onClick={onRetry}
              className="px-2.5 py-1 rounded bg-red-600 hover:bg-red-700 text-white font-semibold cursor-pointer shrink-0"
            >
              Reintentar
            </button>
          )}
        </div>
      )}
    </div>
  );
};
