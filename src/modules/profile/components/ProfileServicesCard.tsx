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
  Sparkles,
  Users,
  Utensils,
  Wifi,
} from 'lucide-react';
import { cn } from '../../../lib/utils';

export interface ProfileServicesCardProps {
  services: Record<string, any>;
  isStaff: boolean;
  savingServiceKey: string | null;
  saveError: string | null;
  onToggleService: (serviceKey: string, nextValue: boolean) => void;
}

function formatServiceLabel(rawKey: string): string {
  const cleaned = rawKey.replace(/[_-]+/g, ' ').trim();
  if (!cleaned) return rawKey;
  return cleaned.charAt(0).toUpperCase() + cleaned.slice(1);
}

function getServiceIcon(rawKey: string) {
  const norm = rawKey
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '');

  if (norm.includes('buffet') || norm.includes('comida') || norm.includes('bar')) return Utensils;
  if (norm.includes('estacionamiento') || norm.includes('parking') || norm.includes('cochera')) return Car;
  if (norm.includes('wifi') || norm.includes('wi-fi') || norm.includes('internet')) return Wifi;
  if (norm.includes('parrilla') || norm.includes('asador') || norm.includes('quincho')) return Flame;
  if (norm.includes('iluminacion') || norm.includes('luz') || norm.includes('luces')) return Lightbulb;
  if (norm.includes('tribuna') || norm.includes('grada')) return Users;
  if (norm.includes('vestuario')) return Shirt;
  if (norm.includes('auxilio') || norm.includes('medico') || norm.includes('botiquin')) return PlusSquare;
  if (norm.includes('locker') || norm.includes('casillero')) return Lock;
  if (norm.includes('ducha')) return ShowerHead;
  if (norm.includes('camara') || norm.includes('seguridad')) return Shield;
  return Sparkles;
}

function isServiceEnabled(rawValue: unknown): boolean {
  if (typeof rawValue === 'boolean') return rawValue;
  if (typeof rawValue === 'number') return rawValue > 0;
  if (typeof rawValue === 'string') {
    const clean = rawValue.trim().toLowerCase();
    return clean === 'true' || clean === '1' || clean === 'si' || clean === 'activo';
  }
  return Boolean(rawValue);
}

/**
 * Tarjeta de Características del complejo.
 * Renderiza únicamente las claves reales presentes en `services` (Record<string, any>)
 * sin inventar ni persistir valores arbitrarios hasta definir el catálogo canónico.
 */
export const ProfileServicesCard: React.FC<ProfileServicesCardProps> = ({
  services,
  isStaff,
  savingServiceKey,
  saveError,
  onToggleService,
}) => {
  const entries = Object.entries(services || {});

  return (
    <section className="bg-white dark:bg-slate-900 rounded-[24px] p-5 sm:p-6 shadow-xs">
      <h3 className="text-[17px] font-bold text-[#535353] dark:text-slate-100 leading-tight">
        Características
      </h3>

      {entries.length > 0 ? (
        <div className="grid grid-cols-2 sm:grid-cols-3 gap-2 mt-4">
          {entries.map(([serviceKey, rawValue]) => {
            const isSelected = isServiceEnabled(rawValue);
            const isBusy = savingServiceKey === serviceKey;
            const Icon = getServiceIcon(serviceKey);
            const label = formatServiceLabel(serviceKey);

            return (
              <button
                key={serviceKey}
                type="button"
                disabled={isStaff || isBusy}
                aria-pressed={isSelected}
                onClick={() => onToggleService(serviceKey, !isSelected)}
                className={cn(
                  'inline-flex items-center gap-2 rounded-lg px-3 py-2 text-[12px] leading-tight text-left transition-colors duration-150 min-w-0',
                  isSelected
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
                    isSelected ? 'text-[#019F3A]' : 'text-[#999494] dark:text-slate-400'
                  )}
                />
                <span className="truncate">{label}</span>
              </button>
            );
          })}
        </div>
      ) : (
        <p className="text-[12px] text-[#999494] dark:text-slate-400 mt-3 leading-relaxed">
          Sin características configuradas. El catálogo definitivo de características aún no está definido en la plataforma.
        </p>
      )}

      {saveError && (
        <div
          role="alert"
          className="mt-3 px-3 py-2 rounded-xl bg-red-50 dark:bg-red-950/40 border border-red-200 dark:border-red-900/60 text-[12px] font-semibold text-red-600 dark:text-red-400"
        >
          {saveError}
        </div>
      )}
    </section>
  );
};
