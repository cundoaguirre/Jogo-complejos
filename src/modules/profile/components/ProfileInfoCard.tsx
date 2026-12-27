import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Landmark, MapPin, Phone, Store } from 'lucide-react';
import type { Court } from '../../../types';
import type { ComplexProfileState } from '../types/profile.types';
import {
  extractUniqueComplexSports,
  formatComplexLocationLine,
} from '../utils/profileDerivations';

export interface ProfileInfoCardProps {
  profile: ComplexProfileState;
  courts: Court[];
  fallbackName?: string;
  isStaff: boolean;
  onEditInfo: () => void;
}

export const ProfileInfoCard: React.FC<ProfileInfoCardProps> = ({
  profile,
  courts,
  fallbackName,
  isStaff,
  onEditInfo,
}) => {
  const [aliasCopied, setAliasCopied] = useState(false);
  const copyTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (copyTimeoutRef.current) clearTimeout(copyTimeoutRef.current);
    };
  }, []);

  const uniqueSports = useMemo(() => extractUniqueComplexSports(courts), [courts]);
  const locationDisplay = useMemo(
    () =>
      formatComplexLocationLine({
        address: profile.address,
        locality: profile.locality,
        province: profile.province,
        country: profile.country,
      }),
    [profile.address, profile.locality, profile.province, profile.country]
  );

  const handleCopyAlias = () => {
    if (!profile.alias) return;
    try {
      navigator.clipboard.writeText(profile.alias);
      setAliasCopied(true);
      if (copyTimeoutRef.current) clearTimeout(copyTimeoutRef.current);
      copyTimeoutRef.current = setTimeout(() => setAliasCopied(false), 2000);
    } catch (error) {
      console.warn('Error copying alias:', error);
    }
  };

  return (
    <section className="bg-[#FFFFFF] dark:bg-slate-900 rounded-[6px] border-0 outline-none shadow-none p-5 sm:p-6">
      {/* Fotografía circular + Nombre + Deportes */}
      <div className="flex items-center gap-4">
        <div
          aria-label="Foto de perfil del complejo"
          className="w-16 h-16 sm:w-[72px] sm:h-[72px] rounded-full bg-[#F9F9F9] dark:bg-slate-800 flex items-center justify-center shrink-0 overflow-hidden"
        >
          <Store size={28} strokeWidth={1.75} className="text-[#999494] dark:text-slate-400" />
        </div>

        <div className="min-w-0 flex-1">
          <h3 className="text-[20px] font-bold text-[#535353] dark:text-slate-100 leading-tight truncate">
            {profile.name || fallbackName || 'Mi Complejo'}
          </h3>
          {uniqueSports.length > 0 && (
            <p className="text-[12px] font-bold text-[#019F3A] mt-0.5 leading-snug">
              {uniqueSports.join(', ')}
            </p>
          )}
        </div>
      </div>

      {/* Descripción */}
      {profile.description && (
        <p className="text-[13px] font-normal text-[#999494] dark:text-slate-400 leading-relaxed mt-4 whitespace-pre-line break-words">
          {profile.description}
        </p>
      )}

      {/* Información de contacto */}
      <div className="space-y-2.5 mt-4">
        <div className="flex items-start gap-2.5 text-[13px] text-[#999494] dark:text-slate-400 min-w-0">
          <MapPin
            size={15}
            strokeWidth={1.85}
            className="shrink-0 mt-0.5 text-[#999494] dark:text-slate-400"
          />
          <div className="min-w-0 leading-snug">
            <span className="block break-words">{locationDisplay.primary}</span>
            {locationDisplay.secondary && (
              <span className="block text-[11px] text-[#999494]/90 dark:text-slate-400/90 mt-0.5 break-words">
                {locationDisplay.secondary}
              </span>
            )}
          </div>
        </div>

        <button
          type="button"
          onClick={handleCopyAlias}
          disabled={!profile.alias}
          title={profile.alias ? 'Tocar para copiar alias' : undefined}
          className="flex items-center gap-2.5 text-[13px] text-[#999494] dark:text-slate-400 min-w-0 w-full text-left disabled:cursor-default enabled:cursor-pointer enabled:hover:text-[#019F3A] transition-colors"
        >
          <Landmark size={15} strokeWidth={1.85} className="shrink-0" />
          <span className={aliasCopied ? 'truncate font-bold text-[#019F3A]' : 'truncate'}>
            {aliasCopied ? '¡Copiado!' : profile.alias || 'Sin alias'}
          </span>
        </button>

        <div className="flex items-center gap-2.5 text-[13px] text-[#999494] dark:text-slate-400 min-w-0">
          <Phone size={15} strokeWidth={1.85} className="shrink-0 text-[#999494] dark:text-slate-400" />
          <span className="truncate tabular-nums">{profile.phone || 'Sin teléfono'}</span>
        </div>
      </div>

      {/* Botón Editar perfil (oculto para Staff) */}
      {!isStaff && (
        <button
          type="button"
          onClick={onEditInfo}
          className="w-full mt-5 py-2.5 px-4 rounded-[6px] border-0 shadow-none bg-[#999494]/35 hover:bg-[#999494]/45 dark:bg-slate-700 dark:hover:bg-slate-600 text-[#535353] dark:text-slate-100 text-[17px] font-bold cursor-pointer active:scale-[0.985] transition-[background-color,transform] duration-150 ease-out motion-reduce:active:scale-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#019F3A]/40"
        >
          Editar perfil
        </button>
      )}
    </section>
  );
};
