import React from 'react';
import {
  Car,
  Flame,
  Lightbulb,
  Lock,
  PlusSquare,
  Shield,
  Shirt,
  ShowerHead,
  Users,
  Utensils,
  Wifi,
} from 'lucide-react';
import { cn } from '../../../lib/utils';
import {
  COMPLEX_SERVICES_CATALOG,
  resolveServiceEntryState,
} from '../constants/complexServicesCatalog';

export interface ProfileServicesCardProps {
  services: Record<string, any>;
  isStaff: boolean;
  savingServiceKey: string | null;
  saveError: string | null;
  onToggleService: (targetKey: string, nextValue: boolean, busyId: string) => void;
}

const SERVICE_ICONS: Record<string, React.ComponentType<{ size?: number; strokeWidth?: number; className?: string }>> = {
  buffet: Utensils,
  estacionamiento: Car,
  wifi: Wifi,
  parrilla: Flame,
  iluminacion: Lightbulb,
  tribuna: Users,
  vestuario: Shirt,
  primeros_auxilios: PlusSquare,
  lockers: Lock,
  ducha: ShowerHead,
  camaras_seguridad: Shield,
};

/**
 * Tarjeta de Características del complejo respaldada por el catálogo centralizado
 * de 11 características y compatible con alias históricos existentes en `services`.
 */
export const ProfileServicesCard: React.FC<ProfileServicesCardProps> = ({
  services,
  isStaff,
  savingServiceKey,
  saveError,
  onToggleService,
}) => {
  return (
    <section className="bg-[#FFFFFF] dark:bg-slate-900 rounded-[6px] border-0 outline-none shadow-none p-5 sm:p-6">
      <h3 className="text-[17px] font-bold text-[#535353] dark:text-slate-100 leading-tight">
        Características
      </h3>

      <div className="grid grid-cols-2 sm:grid-cols-3 gap-2 mt-4">
        {COMPLEX_SERVICES_CATALOG.map((item) => {
          const { targetKey, enabled } = resolveServiceEntryState(services, item);
          const isBusy = savingServiceKey === item.key || savingServiceKey === targetKey;
          const Icon = SERVICE_ICONS[item.key] || Shield;

          return (
            <button
              key={item.key}
              type="button"
              data-service-key={item.key}
              disabled={isStaff || isBusy}
              aria-pressed={enabled}
              onClick={() => onToggleService(targetKey, !enabled, item.key)}
              className={cn(
                'inline-flex items-center gap-2 rounded-[6px] border-0 shadow-none px-3 py-2 text-[12px] leading-tight text-left transition-colors duration-150 min-w-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#019F3A]/40',
                enabled
                  ? 'bg-[#019F3A]/10 dark:bg-[#019F3A]/20 text-[#019F3A] font-bold'
                  : 'bg-[#F9F9F9] dark:bg-slate-800 text-[#999494] dark:text-slate-400 font-normal',
                !isStaff && !isBusy ? 'cursor-pointer active:scale-[0.98]' : 'cursor-default',
                isBusy && 'opacity-70'
              )}
            >
              <Icon
                size={15}
                strokeWidth={1.85}
                className={cn(
                  'shrink-0',
                  enabled ? 'text-[#019F3A]' : 'text-[#999494] dark:text-slate-400'
                )}
              />
              <span className="truncate">{item.label}</span>
            </button>
          );
        })}
      </div>

      {saveError && (
        <div
          role="alert"
          className="mt-3 px-3 py-2 rounded-[6px] bg-red-50 dark:bg-red-950/40 text-[12px] font-semibold text-red-600 dark:text-red-400"
        >
          {saveError}
        </div>
      )}
    </section>
  );
};
