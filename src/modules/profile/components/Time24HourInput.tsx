import React from 'react';
import { parseClockTime } from '../../../shared/temporal';
import { cn } from '../../../lib/utils';

const HOURS_24 = Array.from({ length: 24 }, (_, idx) => String(idx).padStart(2, '0'));
const MINUTES_60 = Array.from({ length: 60 }, (_, idx) => String(idx).padStart(2, '0'));

export interface Time24HourInputProps {
  value: string;
  ariaLabel: string;
  disabled?: boolean;
  onChange: (nextHhmm: string) => void;
}

function resolveDisplayParts(raw: string): { hour: string; minute: string } {
  const parsed = parseClockTime(raw);
  if (parsed.ok) {
    const [hour, minute] = parsed.hhmm.split(':');
    return {
      hour: hour || '00',
      minute: minute || '00',
    };
  }
  return { hour: '00', minute: '00' };
}

/**
 * Selector horario estrictamente en formato 24 horas (HH:mm, 00:00–23:59).
 * Evita que <input type="time"> nativo adopte formato de 12 horas (AM/PM)
 * según la configuración regional del dispositivo o navegador.
 */
export const Time24HourInput: React.FC<Time24HourInputProps> = ({
  value,
  ariaLabel,
  disabled = false,
  onChange,
}) => {
  const { hour, minute } = resolveDisplayParts(value);
  const selectClassName = cn(
    'appearance-none bg-transparent text-xs sm:text-sm font-semibold tabular-nums text-center',
    'text-[#535353] dark:text-slate-100 rounded px-1 py-0.5 outline-none',
    'focus:bg-[#019F3A]/10 focus:text-[#019F3A] dark:focus:bg-[#019F3A]/20',
    disabled ? 'cursor-not-allowed opacity-60' : 'cursor-pointer hover:bg-black/5 dark:hover:bg-white/10'
  );

  return (
    <div
      role="group"
      aria-label={ariaLabel}
      data-time-format="24h"
      data-time-value={`${hour}:${minute}`}
      className="inline-flex items-center gap-0.5 tabular-nums"
    >
      <select
        aria-label={`${ariaLabel} (horas)`}
        value={hour}
        disabled={disabled}
        onChange={(e) => onChange(`${e.target.value}:${minute}`)}
        className={selectClassName}
      >
        {HOURS_24.map((hOption) => (
          <option key={hOption} value={hOption}>
            {hOption}
          </option>
        ))}
      </select>
      <span aria-hidden="true" className="text-xs sm:text-sm font-semibold text-[#535353] dark:text-slate-100 select-none">
        :
      </span>
      <select
        aria-label={`${ariaLabel} (minutos)`}
        value={minute}
        disabled={disabled}
        onChange={(e) => onChange(`${hour}:${e.target.value}`)}
        className={selectClassName}
      >
        {MINUTES_60.map((mOption) => (
          <option key={mOption} value={mOption}>
            {mOption}
          </option>
        ))}
      </select>
    </div>
  );
};
