import React from 'react';
import { DURATION_OPTIONS } from '../../../lib/scheduleUtils';
import { cn } from '../../../lib/utils';
import type { DurationSelectorProps } from '../types/agenda.types';

const DURATION_LABELS: Record<number, string> = {
  30: '30 min',
  60: '1 hora',
  90: '1h 30m',
};

export const DurationSelector: React.FC<DurationSelectorProps> = ({
  durationMinutes,
  onChange,
  durationOptions,
}) => {
  return (
    <div>
      <label className="block text-xs font-bold text-slate-600 dark:text-slate-300 mb-1.5">
        Duración *
      </label>
      <div className="grid grid-cols-3 gap-2.5">
        {DURATION_OPTIONS.map((opt) => {
          const active = durationMinutes === opt;
          const optionMeta = durationOptions?.find((d) => d.duration === opt);
          const isDisabled = optionMeta ? !optionMeta.available : false;

          let disabledTitle: string | undefined;
          if (isDisabled && optionMeta?.reason === 'EXCEEDS_CLOSING_TIME') {
            disabledTitle = 'Esta duración excede el horario de cierre del complejo';
          } else if (isDisabled && optionMeta?.reason === 'COURT_OCCUPIED') {
            disabledTitle = 'La cancha se encuentra ocupada durante este tramo';
          } else if (isDisabled && optionMeta?.reason === 'COMPLEX_CLOSED') {
            disabledTitle = 'El complejo permanece cerrado en esta fecha';
          }

          return (
            <button
              key={opt}
              type="button"
              disabled={isDisabled}
              title={disabledTitle}
              onClick={() => {
                if (!isDisabled) onChange(opt);
              }}
              className={cn(
                'py-2.5 rounded-2xl text-xs sm:text-sm font-semibold transition-all shadow-2xs',
                isDisabled
                  ? 'bg-slate-100 dark:bg-slate-800/40 text-slate-300 dark:text-slate-600 line-through cursor-not-allowed shadow-none'
                  : active
                  ? 'bg-[#0f9d42] text-white cursor-pointer'
                  : 'bg-white dark:bg-slate-800 text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-700 cursor-pointer'
              )}
            >
              {DURATION_LABELS[opt] || `${opt} min`}
            </button>
          );
        })}
      </div>
    </div>
  );
};
