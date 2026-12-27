import React, { useMemo, useState } from 'react';
import { X } from 'lucide-react';
import {
  doesCrossMidnightReal,
  resolveComplexTimeZone,
  type DayScheduleSaaS,
} from '../../../shared/temporal';
import { buildProfileTimezoneOptions } from '../constants/profileTimezones';
import type { ComplexHoursDraft, SaveProfileResult } from '../types/profile.types';
import { OpenClosedSegmented } from './OpenClosedSegmented';

export interface ProfileHoursEditModalProps {
  initialHours: DayScheduleSaaS[];
  initialTimeZone: string;
  isSaving: boolean;
  validationError: string | null;
  saveError: string | null;
  onClearErrors: () => void;
  onSave: (draft: ComplexHoursDraft) => Promise<SaveProfileResult>;
  onClose: () => void;
}

export const ProfileHoursEditModal: React.FC<ProfileHoursEditModalProps> = ({
  initialHours,
  initialTimeZone,
  isSaving,
  validationError,
  saveError,
  onClearErrors,
  onSave,
  onClose,
}) => {
  const [hoursDraft, setHoursDraft] = useState<DayScheduleSaaS[]>(() =>
    initialHours.map((entry) => ({ ...entry }))
  );
  const [timeZoneDraft, setTimeZoneDraft] = useState<string>(() =>
    resolveComplexTimeZone(initialTimeZone)
  );

  const timeZoneOptions = useMemo(
    () => buildProfileTimezoneOptions(timeZoneDraft),
    [timeZoneDraft]
  );

  const handleClose = () => {
    if (isSaving) return;
    onClearErrors();
    onClose();
  };

  const handleSubmit = async () => {
    const result = await onSave({
      hours: hoursDraft,
      timeZone: timeZoneDraft,
    });
    if (result.ok) {
      onClose();
    }
  };

  const displayedError = validationError || saveError;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/50 backdrop-blur-xs"
      onClick={handleClose}
    >
      <div
        className="bg-white dark:bg-slate-900 w-full max-w-md rounded-[28px] border border-gray-100 dark:border-slate-800 p-6 shadow-2xl relative space-y-5"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between pb-2 border-b border-gray-100 dark:border-slate-800">
          <div>
            <h3 className="text-xl font-bold text-[#535353] dark:text-slate-100 tracking-tight">
              Editar horario
            </h3>
            <p className="text-xs text-[#999494] mt-0.5">
              Días y franjas de apertura del complejo
            </p>
          </div>
          <button
            type="button"
            onClick={handleClose}
            disabled={isSaving}
            aria-label="Cerrar"
            className="p-1 rounded-full text-[#999494] hover:text-[#535353] dark:hover:text-slate-200 cursor-pointer disabled:opacity-50"
          >
            <X size={20} />
          </button>
        </div>

        <div className="space-y-3 max-h-[55vh] overflow-y-auto pr-1">
          {hoursDraft.map((h, i) => {
            const isOpen = Boolean(h.open);
            const startVal = h.start || '14:00';
            const endVal = h.end || '00:00';
            const crossesNextDay = isOpen && doesCrossMidnightReal(startVal, endVal);

            return (
              <div
                key={`edit-hour-row-${h.day || i}-${i}`}
                className="rounded-2xl bg-[#F9F9F9]/70 dark:bg-slate-800/50 px-3 py-2.5 space-y-2"
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="text-sm font-semibold text-[#535353] dark:text-slate-200 capitalize truncate">
                    {h.day}
                  </span>

                  <OpenClosedSegmented
                    isOpen={isOpen}
                    compact
                    ariaLabel={`Estado para ${h.day}`}
                    onChange={(nextOpen) => {
                      const nextHours = [...hoursDraft];
                      nextHours[i] = { ...nextHours[i], open: nextOpen };
                      onClearErrors();
                      setHoursDraft(nextHours);
                    }}
                  />
                </div>

                {isOpen && (
                  <div className="flex items-center justify-between gap-2 pt-0.5">
                    <span className="text-[11px] text-[#999494] dark:text-slate-400">
                      {crossesNextDay ? 'Cierra día siguiente' : 'Franja horaria'}
                    </span>
                    <div className="flex items-center gap-1.5 border-b border-[#999494]/60 dark:border-slate-500 pb-0.5 text-sm font-semibold text-[#535353] dark:text-slate-100">
                      <input
                        type="time"
                        aria-label={`Hora de apertura ${h.day}`}
                        value={startVal}
                        onChange={(e) => {
                          const nextHours = [...hoursDraft];
                          nextHours[i] = { ...nextHours[i], start: e.target.value };
                          onClearErrors();
                          setHoursDraft(nextHours);
                        }}
                        className="bg-transparent text-xs sm:text-sm font-semibold outline-none w-16 text-center cursor-pointer text-[#535353] dark:text-slate-100 tabular-nums"
                      />
                      <span className="text-[#999494]">-</span>
                      <input
                        type="time"
                        aria-label={`Hora de cierre ${h.day}`}
                        value={endVal}
                        onChange={(e) => {
                          const nextHours = [...hoursDraft];
                          nextHours[i] = { ...nextHours[i], end: e.target.value };
                          onClearErrors();
                          setHoursDraft(nextHours);
                        }}
                        className="bg-transparent text-xs sm:text-sm font-semibold outline-none w-16 text-center cursor-pointer text-[#535353] dark:text-slate-100 tabular-nums"
                      />
                    </div>
                  </div>
                )}
              </div>
            );
          })}
        </div>

        <div>
          <label className="block text-xs font-bold text-[#535353] dark:text-slate-300 mb-1">
            Zona horaria del complejo
          </label>
          <select
            value={resolveComplexTimeZone(timeZoneDraft)}
            onChange={(e) => {
              onClearErrors();
              setTimeZoneDraft(e.target.value);
            }}
            className="w-full px-3 py-2 bg-[#F9F9F9] dark:bg-slate-800 rounded-xl border border-gray-200 dark:border-slate-700 font-medium outline-none focus:ring-2 focus:ring-[#019F3A] text-xs text-[#535353] dark:text-white"
          >
            {timeZoneOptions.map((tz) => (
              <option key={tz} value={tz}>
                {tz}
              </option>
            ))}
          </select>
        </div>

        {displayedError && (
          <div
            role="alert"
            className="px-3 py-2 rounded-xl bg-red-50 dark:bg-red-950/40 border border-red-200 dark:border-red-900/60 text-xs font-semibold text-red-600 dark:text-red-400"
          >
            {displayedError}
          </div>
        )}

        <div className="pt-2 flex flex-col gap-2">
          <button
            type="button"
            onClick={handleSubmit}
            disabled={isSaving}
            className="w-full py-3 rounded-xl bg-[#019F3A] hover:bg-[#018530] text-white font-bold text-sm shadow-md transition-all active:scale-[0.98] cursor-pointer disabled:opacity-50"
          >
            {isSaving ? 'Guardando...' : 'Guardar'}
          </button>
          <button
            type="button"
            onClick={handleClose}
            disabled={isSaving}
            className="w-full py-2.5 rounded-xl text-[#999494] hover:text-[#535353] dark:text-slate-400 font-semibold text-sm cursor-pointer disabled:opacity-50"
          >
            Cancelar
          </button>
        </div>
      </div>
    </div>
  );
};
