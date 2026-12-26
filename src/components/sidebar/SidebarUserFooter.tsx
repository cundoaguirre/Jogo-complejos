import React, { useEffect, useRef, useState } from 'react';
import {
  Building2,
  Check,
  ChevronLeft,
  ChevronRight,
  LogOut,
  Moon,
  MoreVertical,
  Settings,
  ShieldCheck,
  Sun,
} from 'lucide-react';
import { APP_BRANDING } from '../../lib/appBranding';
import { cn } from '../../lib/utils';

export interface SidebarUserFooterProps {
  isOpen: boolean;
  isDarkMode?: boolean;
  onToggleDarkMode?: () => void;
  user?: {
    displayName?: string | null;
    email?: string | null;
    photoURL?: string | null;
  } | null;
  collaboratorData?: {
    firstName?: string | null;
    lastName?: string | null;
    name?: string | null;
  } | null;
  activeRole?: 'owner' | 'manager' | 'staff' | null;
  isOwner?: boolean;
  isManager?: boolean;
  isStaff?: boolean;
  isStagingAdmin?: boolean;
  onOpenStagingTesters?: () => void;
  onStartOnboarding?: () => void;
  onOpenPersonalInfo?: () => void;
  onRequestLogout?: () => void;
  onCloseSidebar: () => void;
}

const resolvePersonalFullName = (
  collaboratorData: SidebarUserFooterProps['collaboratorData'],
  user: SidebarUserFooterProps['user']
): string => {
  const combined = [collaboratorData?.firstName, collaboratorData?.lastName]
    .map((part) => (part || '').trim())
    .filter(Boolean)
    .join(' ')
    .trim();

  if (combined) return combined;
  if (collaboratorData?.name?.trim()) return collaboratorData.name.trim();
  if (user?.displayName?.trim()) return user.displayName.trim();
  if (user?.email?.trim()) return user.email.split('@')[0];
  return 'Usuario';
};

const resolveAvatarInitial = (fullName: string, email?: string | null): string => {
  const trimmed = fullName.trim();
  if (trimmed) return trimmed[0].toUpperCase();
  if (email?.trim()) return email.trim()[0].toUpperCase();
  return 'U';
};

const resolveRoleLabel = (
  activeRole?: 'owner' | 'manager' | 'staff' | null,
  isOwner?: boolean,
  isManager?: boolean,
  isStaff?: boolean
): string => {
  if (activeRole === 'owner' || isOwner) return 'Propietario';
  if (activeRole === 'staff' || isStaff) return 'Staff';
  if (activeRole === 'manager' || isManager) return 'Encargado';
  return 'Operador';
};

export const SidebarUserFooter: React.FC<SidebarUserFooterProps> = ({
  isOpen,
  isDarkMode = false,
  onToggleDarkMode,
  user,
  collaboratorData,
  activeRole,
  isOwner,
  isManager,
  isStaff,
  isStagingAdmin,
  onOpenStagingTesters,
  onStartOnboarding,
  onOpenPersonalInfo,
  onRequestLogout,
  onCloseSidebar,
}) => {
  const [openPopover, setOpenPopover] = useState<'appearance' | 'user' | null>(null);
  const [isConfigPressed, setIsConfigPressed] = useState(false);
  const [isLogoutPressed, setIsLogoutPressed] = useState(false);
  const footerRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!isOpen) {
      setOpenPopover(null);
      setIsConfigPressed(false);
      setIsLogoutPressed(false);
    }
  }, [isOpen]);

  useEffect(() => {
    if (!openPopover) return;

    const handleOutsideClick = (event: MouseEvent | TouchEvent) => {
      if (footerRef.current && !footerRef.current.contains(event.target as Node)) {
        setOpenPopover(null);
      }
    };

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.stopPropagation();
        setOpenPopover(null);
      }
    };

    document.addEventListener('mousedown', handleOutsideClick);
    document.addEventListener('touchstart', handleOutsideClick, { passive: true });
    document.addEventListener('keydown', handleKeyDown);

    return () => {
      document.removeEventListener('mousedown', handleOutsideClick);
      document.removeEventListener('touchstart', handleOutsideClick);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [openPopover]);

  const fullName = resolvePersonalFullName(collaboratorData, user);
  const avatarInitial = resolveAvatarInitial(fullName, user?.email);
  const roleLabel = resolveRoleLabel(activeRole, isOwner, isManager, isStaff);

  const handleSelectTheme = (targetDark: boolean) => {
    if (onToggleDarkMode && targetDark !== Boolean(isDarkMode)) {
      onToggleDarkMode();
    }
    setOpenPopover(null);
  };

  return (
    <div ref={footerRef} className="mt-auto shrink-0 select-none">
      {/* Utilidades exclusivas de Staging */}
      {APP_BRANDING.isStaging && (onStartOnboarding || (isStagingAdmin && onOpenStagingTesters)) && (
        <div className="px-3 pb-2.5 space-y-1">
          {onStartOnboarding && (
            <button
              type="button"
              onClick={(event) => {
                event.preventDefault();
                event.stopPropagation();
                onStartOnboarding();
                onCloseSidebar();
              }}
              className="w-full flex items-center justify-between px-2.5 py-2 rounded-md bg-transparent active:bg-slate-100 dark:active:bg-slate-800 text-[#129D44] text-[11px] font-bold transition-colors cursor-pointer"
            >
              <span className="flex items-center gap-2 min-w-0">
                <span className="w-4 h-4 flex items-center justify-center shrink-0">
                  <Building2 size={12} strokeWidth={2.5} fill="none" />
                </span>
                <span className="truncate">Crear complejo (Onboarding)</span>
              </span>
              <ChevronRight size={12} strokeWidth={2.5} fill="none" className="shrink-0" />
            </button>
          )}

          {isStagingAdmin && onOpenStagingTesters && (
            <button
              type="button"
              onClick={(event) => {
                event.preventDefault();
                event.stopPropagation();
                onOpenStagingTesters();
                onCloseSidebar();
              }}
              className="w-full flex items-center justify-between px-2.5 py-2 rounded-md bg-transparent active:bg-slate-100 dark:active:bg-slate-800 text-[#535353] dark:text-slate-200 text-[11px] font-bold transition-colors cursor-pointer"
            >
              <span className="flex items-center gap-2 min-w-0">
                <span className="w-4 h-4 flex items-center justify-center shrink-0">
                  <ShieldCheck size={12} strokeWidth={2.5} fill="none" />
                </span>
                <span className="truncate">Testers Staging</span>
              </span>
              <ChevronRight size={12} strokeWidth={2.5} fill="none" className="shrink-0 text-[#999494]" />
            </button>
          )}
        </div>
      )}

      {/* Apariencia */}
      <div className="relative border-t border-b border-slate-100 dark:border-slate-800">
        <button
          type="button"
          onClick={(event) => {
            event.preventDefault();
            event.stopPropagation();
            setOpenPopover((prev) => (prev === 'appearance' ? null : 'appearance'));
          }}
          aria-expanded={openPopover === 'appearance'}
          aria-haspopup="menu"
          className="w-full flex items-center justify-between px-4 py-3.5 bg-transparent active:bg-slate-100 dark:active:bg-slate-800 transition-colors cursor-pointer"
        >
          <span className="text-[12px] font-bold text-[#535353] dark:text-slate-200 leading-none">
            Apariencia
          </span>
          <span className="w-5 h-5 flex items-center justify-center shrink-0 text-[#535353] dark:text-slate-200">
            <ChevronRight
              size={13}
              strokeWidth={2.5}
              fill="none"
              className={cn(
                'transition-transform duration-200 ease-out',
                openPopover === 'appearance' ? 'rotate-180' : 'rotate-0'
              )}
            />
          </span>
        </button>

        {openPopover === 'appearance' && (
          <div
            role="menu"
            aria-label="Opciones de apariencia"
            data-no-drawer-swipe="true"
            onClick={(event) => event.stopPropagation()}
            className="absolute left-[calc(100%+8px)] bottom-0 z-[70] w-[134px] sm:w-[152px] bg-white dark:bg-slate-800 rounded-xl shadow-[0_8px_28px_rgba(0,0,0,0.14)] border border-slate-100 dark:border-slate-700 py-1.5"
          >
            {/* Indicador triangular lateral */}
            <span
              aria-hidden="true"
              className="absolute -left-1.5 bottom-4 w-3 h-3 rotate-45 bg-white dark:bg-slate-800 border-l border-b border-slate-100 dark:border-slate-700"
            />

            <button
              type="button"
              role="menuitemradio"
              aria-checked={!isDarkMode}
              onClick={() => handleSelectTheme(false)}
              className="relative w-full flex items-center justify-between gap-3 px-3.5 py-2.5 text-left active:bg-slate-100 dark:active:bg-slate-700/70 transition-colors cursor-pointer"
            >
              <span className="flex items-center gap-2.5">
                <span
                  className={cn(
                    'w-5 h-5 flex items-center justify-center shrink-0',
                    !isDarkMode
                      ? 'text-[#535353] dark:text-slate-100'
                      : 'text-[#999494] dark:text-slate-400'
                  )}
                >
                  <Sun size={13} strokeWidth={2.5} fill="none" />
                </span>
                <span
                  className={cn(
                    'text-[12px] leading-none',
                    !isDarkMode
                      ? 'font-bold text-[#535353] dark:text-slate-100'
                      : 'font-normal text-[#999494] dark:text-slate-400'
                  )}
                >
                  Claro
                </span>
              </span>
              {!isDarkMode && (
                <Check
                  size={12}
                  strokeWidth={2.5}
                  fill="none"
                  className="text-[#535353] dark:text-slate-100 shrink-0"
                />
              )}
            </button>

            <button
              type="button"
              role="menuitemradio"
              aria-checked={isDarkMode}
              onClick={() => handleSelectTheme(true)}
              className="relative w-full flex items-center justify-between gap-3 px-3.5 py-2.5 text-left active:bg-slate-100 dark:active:bg-slate-700/70 transition-colors cursor-pointer"
            >
              <span className="flex items-center gap-2.5">
                <span
                  className={cn(
                    'w-5 h-5 flex items-center justify-center shrink-0',
                    isDarkMode
                      ? 'text-[#535353] dark:text-slate-100'
                      : 'text-[#999494] dark:text-slate-400'
                  )}
                >
                  <Moon size={13} strokeWidth={2.5} fill="none" />
                </span>
                <span
                  className={cn(
                    'text-[12px] leading-none',
                    isDarkMode
                      ? 'font-bold text-[#535353] dark:text-slate-100'
                      : 'font-normal text-[#999494] dark:text-slate-400'
                  )}
                >
                  Oscuro
                </span>
              </span>
              {isDarkMode && (
                <Check
                  size={12}
                  strokeWidth={2.5}
                  fill="none"
                  className="text-[#535353] dark:text-slate-100 shrink-0"
                />
              )}
            </button>
          </div>
        )}
      </div>

      {/* Bloque del usuario */}
      <div className="relative px-3 py-2.5 flex items-center justify-between gap-1.5 border-b border-slate-100 dark:border-slate-800">
        <button
          type="button"
          data-open-personal-info="true"
          onClick={(event) => {
            event.preventDefault();
            event.stopPropagation();
            setOpenPopover(null);
            if (onOpenPersonalInfo) onOpenPersonalInfo();
          }}
          className="flex items-center gap-2.5 min-w-0 flex-1 text-left px-1 py-1 rounded-md bg-transparent active:bg-slate-100 dark:active:bg-slate-800 transition-colors cursor-pointer"
        >
          {user?.photoURL ? (
            <img
              src={user.photoURL}
              alt={fullName}
              className="w-8 h-8 rounded-full object-cover shrink-0 border border-slate-200 dark:border-slate-700"
            />
          ) : (
            <div className="w-8 h-8 rounded-full bg-slate-200 dark:bg-slate-700 flex items-center justify-center text-[#535353] dark:text-slate-100 font-bold text-[11px] shrink-0">
              {avatarInitial}
            </div>
          )}
          <div className="min-w-0">
            <div className="text-[10px] font-bold text-[#535353] dark:text-slate-100 leading-tight truncate">
              {fullName}
            </div>
            <div className="text-[10px] font-normal text-[#999494] dark:text-slate-400 leading-tight truncate mt-0.5">
              {roleLabel}
            </div>
          </div>
        </button>

        {onRequestLogout && (
          <button
            type="button"
            onClick={(event) => {
              event.preventDefault();
              event.stopPropagation();
              setOpenPopover((prev) => (prev === 'user' ? null : 'user'));
            }}
            aria-label="Opciones de sesión"
            aria-expanded={openPopover === 'user'}
            aria-haspopup="menu"
            className="w-7 h-7 flex items-center justify-center shrink-0 rounded-md text-[#535353] dark:text-slate-300 active:bg-slate-100 dark:active:bg-slate-800 transition-colors cursor-pointer"
          >
            <MoreVertical size={14} strokeWidth={2.1} fill="none" />
          </button>
        )}

        {openPopover === 'user' && onRequestLogout && (
          <div
            role="menu"
            aria-label="Opciones de usuario"
            data-no-drawer-swipe="true"
            onClick={(event) => event.stopPropagation()}
            className="absolute left-[calc(100%+8px)] bottom-2 z-[70] w-[144px] sm:w-[158px] bg-white dark:bg-slate-800 rounded-xl shadow-[0_8px_28px_rgba(0,0,0,0.14)] border border-slate-100 dark:border-slate-700 p-1"
          >
            <span
              aria-hidden="true"
              className="absolute -left-1.5 bottom-3 w-3 h-3 rotate-45 bg-white dark:bg-slate-800 border-l border-b border-slate-100 dark:border-slate-700"
            />
            <button
              type="button"
              role="menuitem"
              onPointerDown={() => setIsLogoutPressed(true)}
              onPointerUp={() => setIsLogoutPressed(false)}
              onPointerLeave={() => setIsLogoutPressed(false)}
              onPointerCancel={() => setIsLogoutPressed(false)}
              onClick={() => {
                setIsLogoutPressed(false);
                setOpenPopover(null);
                onRequestLogout();
              }}
              className={cn(
                'relative z-10 w-full flex items-center gap-2.5 px-3 py-2 rounded-lg text-left text-[12px] font-bold transition-colors cursor-pointer',
                isLogoutPressed
                  ? 'bg-red-50 text-red-600 dark:bg-red-950/40 dark:text-red-400'
                  : 'text-[#535353] dark:text-slate-100 hover:bg-red-50 hover:text-red-600 active:bg-red-50 active:text-red-600 dark:hover:bg-red-950/40 dark:hover:text-red-400 dark:active:bg-red-950/40 dark:active:text-red-400'
              )}
            >
              <LogOut size={13} strokeWidth={2.5} fill="none" className="shrink-0" />
              <span className="truncate">Cerrar sesión</span>
            </button>
          </div>
        )}
      </div>

      {/* Configuración (feedback visual únicamente, sin navegación) + flecha para ocultar el menú */}
      <div className="px-3 py-2.5 flex items-center justify-between gap-2">
        <button
          type="button"
          onPointerDown={() => setIsConfigPressed(true)}
          onPointerUp={() => setIsConfigPressed(false)}
          onPointerLeave={() => setIsConfigPressed(false)}
          onPointerCancel={() => setIsConfigPressed(false)}
          onClick={(event) => {
            event.preventDefault();
            event.stopPropagation();
            setIsConfigPressed(false);
          }}
          className={cn(
            'flex items-center gap-2.5 px-1.5 py-1.5 rounded-md flex-1 text-left transition-colors cursor-pointer',
            isConfigPressed
              ? 'bg-slate-100 dark:bg-slate-800'
              : 'bg-transparent active:bg-slate-100 dark:active:bg-slate-800'
          )}
        >
          <span
            className="w-5 h-5 flex items-center justify-center shrink-0 text-[#535353] dark:text-slate-200"
            aria-hidden="true"
          >
            <Settings size={14} strokeWidth={2.35} fill="none" />
          </span>
          <span className="text-[13px] font-bold text-[#535353] dark:text-slate-200 leading-none truncate">
            Configuración
          </span>
        </button>

        <button
          type="button"
          onClick={(event) => {
            event.preventDefault();
            event.stopPropagation();
            setOpenPopover(null);
            onCloseSidebar();
          }}
          aria-label="Ocultar menú"
          className="lg:hidden w-8 h-8 flex items-center justify-center shrink-0 rounded-md text-[#535353] dark:text-slate-200 active:bg-slate-100 dark:active:bg-slate-800 transition-colors cursor-pointer"
        >
          <ChevronLeft size={16} strokeWidth={2.2} fill="none" />
        </button>
      </div>
    </div>
  );
};
