import React, { useEffect, useMemo, useRef, useState } from 'react';
import { APP_BRANDING } from '../../lib/appBranding';
import { cn } from '../../lib/utils';
import { LogoutConfirmModal } from './LogoutConfirmModal';
import {
  SIDEBAR_DEFAULT_OPEN_SECTIONS,
  SIDEBAR_NAV_SECTIONS,
  type SidebarActionId,
  type SidebarSectionId,
} from './SidebarConfig';
import { SidebarNavSection } from './SidebarNavSection';
import { SidebarUserFooter } from './SidebarUserFooter';
import { useDrawerSwipe } from './useDrawerSwipe';

export interface SidebarProps {
  isOpen: boolean;
  onOpen: () => void;
  onClose: () => void;
  onAction: (action: SidebarActionId) => void;
  hasBlockingLayer?: boolean;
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
  onOpenPersonalInfo?: () => void;
  onLogout?: () => void | Promise<void>;
  isStagingAdmin?: boolean;
  onOpenStagingTesters?: () => void;
  authorizedComplexes?: Array<{
    complexId: string;
    complexName: string;
    role: string;
  }>;
  activeComplexId?: string | null;
  onSelectComplex?: (complexId: string) => void;
  onStartOnboarding?: () => void;
}

const DEFAULT_DRAWER_WIDTH_PX = 224;

export const Sidebar: React.FC<SidebarProps> = ({
  isOpen,
  onOpen,
  onClose,
  onAction,
  hasBlockingLayer = false,
  isDarkMode = false,
  onToggleDarkMode,
  user,
  collaboratorData,
  activeRole,
  isOwner,
  isManager,
  isStaff,
  onOpenPersonalInfo,
  onLogout,
  isStagingAdmin,
  onOpenStagingTesters,
  authorizedComplexes,
  activeComplexId,
  onSelectComplex,
  onStartOnboarding,
}) => {
  const drawerRef = useRef<HTMLDivElement>(null);
  const [drawerWidth, setDrawerWidth] = useState(DEFAULT_DRAWER_WIDTH_PX);
  const [openSections, setOpenSections] = useState<Record<SidebarSectionId, boolean>>(
    SIDEBAR_DEFAULT_OPEN_SECTIONS
  );
  const [isLogoutConfirmOpen, setIsLogoutConfirmOpen] = useState(false);
  const [isLoggingOut, setIsLoggingOut] = useState(false);

  useEffect(() => {
    const measure = () => {
      if (drawerRef.current?.offsetWidth) {
        setDrawerWidth(drawerRef.current.offsetWidth);
      }
    };
    measure();
    window.addEventListener('resize', measure);
    return () => window.removeEventListener('resize', measure);
  }, []);

  const { isDragging, translateX, progress } = useDrawerSwipe({
    isOpen,
    drawerWidth,
    enabled: !isLogoutConfirmOpen,
    hasBlockingLayer: hasBlockingLayer || isLogoutConfirmOpen,
    onOpen,
    onClose,
  });

  const canViewOwnerAnalytics = Boolean(
    isOwner || (APP_BRANDING.isStaging && isStagingAdmin)
  );

  const visibleSections = useMemo(
    () =>
      SIDEBAR_NAV_SECTIONS.map((section) => ({
        section,
        items: section.items.filter((item) => {
          if (item.ownerOnly && !isOwner) return false;
          if (item.ownerOrStagingAdminOnly && !canViewOwnerAnalytics) return false;
          if (item.hiddenForStaff && isStaff) return false;
          return true;
        }),
      })).filter((entry) => entry.items.length > 0),
    [isOwner, isStaff, canViewOwnerAnalytics]
  );

  const handleToggleSection = (sectionId: SidebarSectionId) => {
    setOpenSections((prev) => ({
      ...prev,
      [sectionId]: !prev[sectionId],
    }));
  };

  const handleSelectAction = (actionId: SidebarActionId) => {
    onAction(actionId);
    onClose();
  };

  const handleConfirmLogout = async () => {
    if (!onLogout || isLoggingOut) return;
    setIsLoggingOut(true);
    try {
      await onLogout();
      setIsLogoutConfirmOpen(false);
      onClose();
    } finally {
      setIsLoggingOut(false);
    }
  };

  const showOverlay = isOpen || isDragging;
  const overlayOpacity = isDragging ? progress * 0.45 : isOpen ? 0.45 : 0;

  return (
    <>
      {/* Overlay con opacidad sincronizada al gesto */}
      <div
        aria-hidden={!showOverlay}
        onClick={(event) => {
          event.preventDefault();
          event.stopPropagation();
          onClose();
        }}
        className={cn(
          'fixed inset-0 z-40 bg-black lg:hidden',
          showOverlay ? 'pointer-events-auto' : 'pointer-events-none',
          !isDragging && 'transition-opacity duration-250 ease-out'
        )}
        style={{ opacity: overlayOpacity }}
      />

      {/* Drawer lateral */}
      <aside
        ref={drawerRef}
        onClick={(event) => event.stopPropagation()}
        aria-label="Menú principal"
        className={cn(
          'fixed lg:static inset-y-0 left-0 z-50 w-[210px] sm:w-[244px] lg:w-60 bg-white dark:bg-slate-900 border-r border-slate-100 dark:border-slate-800 flex flex-col shadow-2xl lg:shadow-none lg:!transform-none',
          !isDragging && 'transition-transform duration-250 ease-out',
          !isOpen && !isDragging && 'pointer-events-none lg:pointer-events-auto'
        )}
        style={{
          transform: `translate3d(${translateX}px, 0, 0)`,
          willChange: isDragging ? 'transform' : undefined,
        }}
      >
        {/* Bloque superior: Logo + Menú */}
        <div className="px-4 pt-5 pb-4 flex items-center gap-3 shrink-0">
          <div
            className={cn(
              'w-9 h-9 rounded-[8px] flex items-center justify-center overflow-hidden shrink-0',
              APP_BRANDING.isStaging
                ? 'bg-white border border-slate-200 dark:border-slate-700 p-0.5'
                : 'bg-[#129D44]'
            )}
          >
            <img
              src={APP_BRANDING.isStaging ? APP_BRANDING.sidebarLogoSrc : APP_BRANDING.squareLogoSrc}
              onError={(event) => {
                const target = event.currentTarget;
                const fallbacks = APP_BRANDING.isStaging
                  ? APP_BRANDING.sidebarLogoFallbacks
                  : APP_BRANDING.squareLogoFallbacks;
                const next = fallbacks[0];
                if (next && !target.src.includes(next)) {
                  target.src = next;
                }
              }}
              alt={APP_BRANDING.appName}
              className="w-full h-full object-contain select-none pointer-events-none"
            />
          </div>

          <h2 className="text-[20px] font-bold text-[#535353] dark:text-slate-100 leading-none tracking-tight select-none">
            Menú
          </h2>
        </div>

        {/* Secciones permanentes desplegables */}
        <div className="flex-1 overflow-y-auto overflow-x-hidden py-1 space-y-2">
          {visibleSections.map(({ section, items }) => (
            <SidebarNavSection
              key={section.id}
              section={section}
              items={items}
              isExpanded={Boolean(openSections[section.id])}
              onToggle={() => handleToggleSection(section.id)}
              onSelectItem={handleSelectAction}
            />
          ))}
        </div>

        {/* Bloque inferior: Apariencia, Usuario y Configuración */}
        <SidebarUserFooter
          isOpen={isOpen}
          isDarkMode={isDarkMode}
          onToggleDarkMode={onToggleDarkMode}
          user={user}
          collaboratorData={collaboratorData}
          activeRole={activeRole}
          isOwner={isOwner}
          isManager={isManager}
          isStaff={isStaff}
          isStagingAdmin={isStagingAdmin}
          onOpenStagingTesters={onOpenStagingTesters}
          onStartOnboarding={onStartOnboarding}
          onOpenPersonalInfo={onOpenPersonalInfo}
          onRequestLogout={onLogout ? () => setIsLogoutConfirmOpen(true) : undefined}
          onCloseSidebar={onClose}
        />
      </aside>

      <LogoutConfirmModal
        isOpen={isLogoutConfirmOpen}
        isLoggingOut={isLoggingOut}
        onCancel={() => {
          if (!isLoggingOut) setIsLogoutConfirmOpen(false);
        }}
        onConfirm={handleConfirmLogout}
      />
    </>
  );
};
