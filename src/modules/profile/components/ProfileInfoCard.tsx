import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Landmark, MapPin, MoreHorizontal, Phone, Store } from 'lucide-react';
import type { Court } from '../../../types';
import { cn } from '../../../lib/utils';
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
  const [infoMenuOpen, setInfoMenuOpen] = useState(false);
  const [isEditInfoPressed, setIsEditInfoPressed] = useState(false);
  const copyTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const menuContainerRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    return () => {
      if (copyTimeoutRef.current) clearTimeout(copyTimeoutRef.current);
    };
  }, []);

  useEffect(() => {
    if (!infoMenuOpen) {
      setIsEditInfoPressed(false);
      return;
    }

    const handleOutside = (event: MouseEvent | TouchEvent) => {
      const target = event.target as Node | null;
      if (menuContainerRef.current && target && !menuContainerRef.current.contains(target)) {
        setInfoMenuOpen(false);
      }
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.stopPropagation();
        setInfoMenuOpen(false);
      }
    };

    document.addEventListener('mousedown', handleOutside);
    document.addEventListener('touchstart', handleOutside);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('mousedown', handleOutside);
      document.removeEventListener('touchstart', handleOutside);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [infoMenuOpen]);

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
    <section className="bg-[#FFFFFF] dark:bg-slate-900 rounded-[6px] border-0 outline-none shadow-none p-5 sm:p-6 relative">
      {/* Fotografía circular + Nombre + Deportes + Menú de opciones */}
      <div className="flex items-start gap-4">
        <div className="flex items-center gap-4 min-w-0 flex-1">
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

        {!isStaff && (
          <div ref={menuContainerRef} className="relative shrink-0">
            <button
              type="button"
              onClick={() => setInfoMenuOpen((prev) => !prev)}
              className="p-1.5 -mr-1.5 -mt-1 rounded-full text-[#999494] hover:text-[#535353] dark:hover:text-slate-200 hover:bg-[#F9F9F9] dark:hover:bg-slate-800 transition-colors cursor-pointer"
              title="Opciones del perfil"
              aria-label="Opciones del perfil"
              aria-haspopup="menu"
              aria-expanded={infoMenuOpen}
            >
              <MoreHorizontal size={22} />
            </button>

            {infoMenuOpen && (
              <div
                role="menu"
                className="absolute right-0 top-[calc(100%+4px)] z-30 min-w-[144px] bg-white dark:bg-slate-900 border-0 rounded-[12px] shadow-[0_8px_28px_rgba(0,0,0,0.14)] py-1.5 px-1.5"
              >
                <button
                  type="button"
                  role="menuitem"
                  data-profile-action="edit-info"
                  onPointerDown={() => setIsEditInfoPressed(true)}
                  onPointerUp={() => setIsEditInfoPressed(false)}
                  onPointerLeave={() => setIsEditInfoPressed(false)}
                  onPointerCancel={() => setIsEditInfoPressed(false)}
                  onClick={() => {
                    setIsEditInfoPressed(false);
                    setInfoMenuOpen(false);
                    onEditInfo();
                  }}
                  className={cn(
                    'w-full px-3 py-2 rounded-lg text-left text-[11px] font-bold text-[#535353] hover:text-[#535353] focus:text-[#535353] active:text-[#535353] dark:text-slate-200 dark:hover:text-slate-200 dark:focus:text-slate-200 dark:active:text-slate-200 transition-colors cursor-pointer whitespace-nowrap focus-visible:outline-none focus-visible:bg-[#F4F5F7] dark:focus-visible:bg-slate-800',
                    isEditInfoPressed
                      ? 'bg-[#F4F5F7] dark:bg-slate-800'
                      : 'bg-transparent hover:bg-[#F4F5F7] active:bg-[#F4F5F7] dark:hover:bg-slate-800 dark:active:bg-slate-800'
                  )}
                >
                  Editar perfil
                </button>
              </div>
            )}
          </div>
        )}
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
    </section>
  );
};
