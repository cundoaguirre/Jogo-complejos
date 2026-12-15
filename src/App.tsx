import React, { Component, Suspense, lazy, useState, useEffect, useRef, useCallback, useMemo } from 'react';
import { motion, AnimatePresence, useMotionValue, useTransform, useSpring } from 'motion/react';
import { 
  LayoutDashboard, Users, Calendar, TrendingUp, TrendingDown, DollarSign, CalendarCheck, Percent, Clock, 
  Search, Bell, Menu, X, Phone, MapPin, Star, ChevronLeft, ChevronRight, ChevronDown, ChevronUp, List, Plus, Sparkles,
  ArrowLeft, ArrowRight, Wallet, ArrowUpRight, ArrowDownRight, ArrowDownLeft, Store, Instagram, Check, ShieldCheck, 
  Car, Utensils, Wifi, Coffee, Shirt, Camera, Edit3, Trash2, ShoppingBag, ShoppingBasket, Flame, Moon, Sun, Eye, EyeOff, User as UserIcon, UserCheck, UserPlus, BarChart2, MoreVertical, MoreHorizontal, FileText, Download,
  MessageSquare, MessageCircle, Send, Bug, Lightbulb, Headphones, MousePointer, Activity, Target, Trophy, Wrench, Package, Zap, LogOut, LogIn, AlertCircle, AlertTriangle,
  Coins, Receipt, CheckCircle2, Mail, Copy, Building2, CreditCard, Info, Pencil, Footprints, Share2,
  Loader2, FileDown
} from 'lucide-react';
import { cn, safeFormatDate, safeParseDate } from './lib/utils';
import { BarChart, Bar, XAxis, YAxis, CartesianGrid, Tooltip, ResponsiveContainer, LineChart, Line, PieChart, Pie, Cell, AreaChart, Area } from 'recharts';
import type { User, Match, Transaction, DashboardStats, Court } from './types';
import { logCrashReport } from './logger';
import { ContactSupportModal } from './components/ContactSupportModal';
import { useFirebase } from './components/FirebaseContext';
import { LandingAuthView, type LandingEntryMode } from './components/LandingAuthView';
import { PasswordResetConfirmView } from './components/auth/PasswordResetConfirmView';
import { EmailVerificationActionView } from './components/auth/EmailVerificationActionView';
import { AccessDeniedView } from './components/AccessDeniedView';
import { InviteView } from './components/InviteView';
import { WelcomeCelebrationModal } from './components/WelcomeCelebrationModal';
import { BillingNoticeModal } from './components/BillingNoticeModal';
import { PayBalanceModal } from './components/PayBalanceModal';
import { MembersModal } from './components/MembersModal';
import { StagingTestersModal } from './components/StagingTestersModal';
import { DemandHeatmapModal } from './components/DemandHeatmapModal';
import { APP_BRANDING } from './lib/appBranding';
import {
  resolvePostAuthActionReturnRoute,
  resolvePostAuthEntryRoute,
  type AuthEntryIntent,
} from './lib/authEntryResolution';
import { parseAuthActionParams } from './lib/authValidation';
import {
  clearOnboardingDraft,
  clearPendingOnboardingAuthFlags,
  hasPendingOnboardingAuthSubmission,
} from './lib/onboardingDraftStorage';
import {
  clearInviteDraft,
  getPendingInviteToken,
} from './lib/inviteDraftStorage';

const OnboardingComplexView = lazy(() => import('./components/OnboardingComplexView'));
import { 
  evaluateBillingNoticeState, 
  subscribeComplexPaymentObligations,
  type WeeklyPaymentObligation,
  type BillingNoticeState 
} from './lib/weeklyBilling';
import {
  usePlayedBookingsSync,
  useWeeklyBilling,
} from './modules/billing';
import { useCrmBookings, useUserDetailBookings, useUserDetailFinance } from './modules/crm';
import { useCohortDirectory } from './modules/analytics';
import { computeRetentionCohortsFromDirectory } from './lib/analyticsCohortQueries';
import { createSaasInvitation } from './lib/invitations';
import { calculateUserLifecycleMetrics, formatDDMMYY, parseYMD, differenceInCalendarDays, isBookingPlayed, type UserLifecycleMetrics } from './lib/userMetrics';
import { buildCrmActivityIndex, normalizePhoneNumber, isGenericPlaceholderName, findMatchingLocalUser, isUserHiddenForComplex } from './lib/crmActivityIndex';
import {
  FinanceView,
  ReportsModal,
  FinanceChartModal,
  buildPlayerCommercialOperations,
  type FinancePeriod
} from './modules/finance';
import {
  ScheduleView,
  CreateMatchModal,
} from './modules/agenda';
import {
  UsersModuleView,
  validateUniquePhoneForClient,
} from './modules/users';
import {
  fetchBookingById,
  subscribeToBookingsCacheInvalidation,
} from './lib/bookings';
import { auth, FIREBASE_ENVIRONMENT } from './lib/firebase';
import { getSessionGeneration, isSessionGenerationCurrent, readTelemetry } from './shared/data';
import { getCachedClientById, patchClientInCache, useComplexClients } from './lib/clients';
import { 
  getActiveComplexId,
  formatBookingToMatch,
  createBookingInFirestore,
  updateBookingInFirestore,
  deleteBookingInFirestore,
  subscribeToCourts,
  saveCourtInFirestore,
  deleteCourtInFirestore,
  fetchClientById,
  findClientByPhone,
  getHiddenClientsForComplex,
  persistClientRegistration,
  saveClientInFirestore,
  deleteClientInFirestore,
  subscribeToVenueProfile,
  getCachedVenueProfile,
  saveVenueProfileInFirestore,
  registerBookingPaymentInFirestore
} from './lib/firestoreSync';
import type { OperationDocument, FinancialMovementDocument, FinancialPaymentMethod } from './types';
import { POSView } from './components/POSView';
import { CatalogInventorySection } from './components/CatalogInventorySection';
import { CuentasCorrientesSection } from './components/CuentasCorrientesSection';
import { MostradorBottomSheet } from './components/MostradorBottomSheet';
import { POSCartProvider } from './components/POSCartContext';
import { TicketModal } from './components/TicketModal';
import { PendingSettleModal } from './components/PendingSettleModal';
import { OperationTicketCardModal } from './components/OperationTicketCardModal';
import { CancelBookingModal } from './components/CancelBookingModal';
import { DeleteBookingModal } from './components/DeleteBookingModal';
import { NewUserModal } from './components/NewUserModal';
import { requestNotificationPermissionAndGetToken, initForegroundNotificationListener } from './lib/notifications';
import {
  getCourtPriceForDuration,
  sanitizePricesByDuration,
} from './lib/scheduleUtils';
import {
  addDaysToYmd,
  addMonthsToYmd,
  DEFAULT_COMPLEX_TIMEZONE,
  DEFAULT_WEEKLY_HOURS,
  doesCrossMidnightReal,
  extractCalendarYmdInTimeZone,
  formatCalendarDateEs,
  formatTimelineGroupInTimeZone,
  getComplexNowParts,
  getTodayYmdInTimeZone,
  getWeekdayIndexFromYmd,
  parseTemporalValue,
  parseYmdParts,
  resolveBookingTemporal,
  resolveComplexTimeZone,
  resolveTemporalTimeZone,
  validateComplexSchedule,
  type TemporalContext,
} from './shared/temporal';
import { CourtEditModal } from './components/CourtEditModal';

// --- Components ---

interface ErrorBoundaryProps {
  children: React.ReactNode;
  sectionName?: string;
}

interface ErrorBoundaryState {
  hasError: boolean;
  error: Error | null;
  errorInfo: React.ErrorInfo | null;
}

class ErrorBoundary extends Component<ErrorBoundaryProps, ErrorBoundaryState> {
  public override state: ErrorBoundaryState = {
    hasError: false,
    error: null,
    errorInfo: null,
  };

  static getDerivedStateFromError(error: Error): Partial<ErrorBoundaryState> {
    return { hasError: true, error };
  }

  override componentDidCatch(error: Error, errorInfo: React.ErrorInfo) {
    // Log structured crash report to console with component hierarchy
    logCrashReport(error, errorInfo, { section: this.props.sectionName || 'SectionErrorBoundary' });
    this.setState({ errorInfo });
  }

  override render() {
    if (this.state.hasError) {
      return (
        <div className="p-6 text-center bg-white dark:bg-slate-800 rounded-3xl border border-red-100 dark:border-red-900/40 shadow-xl my-6 max-w-lg mx-auto">
          <div className="w-12 h-12 rounded-2xl bg-red-50 dark:bg-red-950/50 text-red-600 dark:text-red-400 flex items-center justify-center mx-auto mb-3 font-black text-xl">
            ⚠️
          </div>
          <h3 className="text-base font-bold text-gray-900 dark:text-white mb-1">
            Error en la sección {this.props.sectionName ? `"${this.props.sectionName}"` : ''}
          </h3>
          <p className="text-xs text-gray-500 dark:text-slate-400 mb-3 font-mono">
            {this.state.error?.name}: {this.state.error?.message || 'Error desconocido'}
          </p>
          <div className="flex gap-2 justify-center">
            <button 
              type="button"
              onClick={() => this.setState({ hasError: false, error: null, errorInfo: null })} 
              className="px-5 py-2.5 bg-emerald-600 hover:bg-emerald-700 active:scale-95 text-white rounded-xl text-xs font-bold shadow-md shadow-emerald-900/10 transition-all cursor-pointer"
            >
              Reintentar cargar sección
            </button>
          </div>
        </div>
      );
    }
    return this.props.children;
  }
}

export { safeFormatDate, safeParseDate };

export type NavTabId = 'finance' | 'schedule' | 'users' | 'profile' | 'analytics';

export interface NavItemDef {
  id: NavTabId;
  label: string;
  icon: any;
}

export const MAIN_NAV_ITEMS: NavItemDef[] = [
  { id: 'finance', label: 'Finanzas', icon: DollarSign },
  { id: 'schedule', label: 'Agenda', icon: Calendar },
  { id: 'users', label: 'Usuarios', icon: Users },
  { id: 'profile', label: 'Perfil', icon: Store },
];

const Sidebar = ({ 
  active, 
  onNavigate, 
  onAction, 
  isOpen, 
  onClose, 
  isDarkMode, 
  onToggleDarkMode,
  activeComplex,
  onOpenActivation,
  user,
  collaboratorData,
  onLogout,
  isOwner,
  onOpenMembers,
  isStagingAdmin,
  onOpenStagingTesters,
  authorizedComplexes,
  activeComplexId,
  onSelectComplex,
  onStartOnboarding
}: { 
  active: NavTabId | string, 
  onNavigate: (tab: NavTabId) => void, 
  onAction: (action: string) => void, 
  isOpen: boolean, 
  onClose: () => void, 
  isDarkMode?: boolean, 
  onToggleDarkMode?: () => void,
  activeComplex?: any | null,
  onOpenActivation?: () => void,
  user?: any,
  collaboratorData?: any,
  onLogout?: () => void,
  isOwner?: boolean,
  onOpenMembers?: () => void,
  isStagingAdmin?: boolean,
  onOpenStagingTesters?: () => void,
  authorizedComplexes?: Array<{ complexId: string; complexName: string; role: string }>,
  activeComplexId?: string | null,
  onSelectComplex?: (complexId: string) => void,
  onStartOnboarding?: () => void
}) => {
  // Context-sensitive menu items
  const getMenuItems = () => {
    switch (active) {
      case 'schedule':
        return [
          { id: 'demand', label: 'Análisis de Demanda', icon: Clock, action: 'demand' }
        ];
      case 'users':
        return [
          { id: 'retention', label: 'Cohortes de Retención', icon: Users, action: 'retention' }
        ];
      case 'finance':
        return [
          { id: 'chart', label: 'Gráfico Financiero', icon: BarChart2, action: 'chart' },
          { id: 'reports', label: 'Descargar Resúmenes', icon: FileText, action: 'reports' }
        ];
      case 'profile':
        return [
          { id: 'personal_info', label: 'Información personal', icon: UserIcon, action: 'personal_info' },
          { id: 'support', label: 'Mesa de Ayuda / Soporte', icon: MessageSquare, action: 'support' }
        ];
      default:
        return [];
    }
  };

  const menuItems = getMenuItems();

  return (
    <>
      {/* Overlay */}
      {isOpen && (
        <div 
          className="fixed inset-0 bg-black/50 z-40 lg:hidden" 
          onClick={(e) => {
            e.preventDefault();
            e.stopPropagation();
            onClose();
          }} 
        />
      )}
      
      {/* Sidebar Container */}
      <div 
        onClick={(e) => e.stopPropagation()}
        className={cn(
        "fixed lg:static inset-y-0 left-0 w-64 bg-slate-900 text-white z-50 transition-transform duration-300 transform flex flex-col shadow-2xl lg:shadow-none",
        isOpen ? "translate-x-0" : "-translate-x-full lg:translate-x-0"
      )}>
        <div className="p-6 border-b border-slate-800 flex justify-between items-center">
          {APP_BRANDING.isStaging ? (
            <div className="bg-white rounded-xl px-2.5 py-1.5 flex items-center justify-center shadow-xs">
              <img
                src={APP_BRANDING.sidebarLogoSrc}
                onError={(e) => {
                  const target = e.currentTarget;
                  const fallback = APP_BRANDING.sidebarLogoFallbacks[0];
                  if (fallback && !target.src.includes(fallback)) {
                    target.src = fallback;
                  }
                }}
                alt="Jogo"
                className="h-7 w-auto object-contain select-none pointer-events-none"
              />
            </div>
          ) : (
            <img
              src={APP_BRANDING.sidebarLogoSrc}
              onError={(e) => {
                const target = e.currentTarget;
                if (!target.src.includes('logo-white.png')) {
                  target.src = '/logo-white.png';
                }
              }}
              alt={APP_BRANDING.appName}
              className="h-7 w-auto object-contain select-none pointer-events-none"
            />
          )}
          <button 
            type="button" 
            onClick={(e) => {
              e.preventDefault();
              e.stopPropagation();
              onClose();
            }} 
            className="lg:hidden text-slate-400 hover:text-white cursor-pointer p-1 rounded-lg hover:bg-slate-800 transition-colors"
            aria-label="Cerrar menú"
          >
            <X size={20} />
          </button>
        </div>
        
        <div className="p-4 flex-1 overflow-y-auto space-y-6">
          {menuItems.length > 0 && (
            <div>
              <div className="text-xs font-bold text-slate-500 tracking-wider mb-3 px-2">
                {active === 'schedule' ? 'OPCIONES DE AGENDA' : 
                 active === 'users' ? 'OPCIONES DE USUARIOS' : 
                 active === 'finance' ? 'OPCIONES FINANCIERAS' : 'OPCIONES'}
              </div>
              
              <nav className="space-y-2">
                {menuItems.map((item, mIdx) => (
                  <button
                    type="button"
                    key={`sidebar-tool-${item.id}-${mIdx}`}
                    onClick={(e) => {
                      e.preventDefault();
                      e.stopPropagation();
                      onAction(item.action); 
                      onClose(); 
                    }}
                    className="w-full flex items-center gap-3 px-4 py-3 rounded-xl transition-all bg-slate-800 hover:bg-emerald-600/20 text-emerald-400 border border-slate-700/50 hover:border-emerald-500/40 text-sm font-medium cursor-pointer active:scale-[0.98]"
                  >
                    <item.icon size={20} />
                    <span>{item.label}</span>
                  </button>
                ))}
              </nav>
            </div>
          )}
        </div>

        <div className="mt-auto p-4 border-t border-slate-800 space-y-3">
          {/* Dark Mode Switch */}
          <div className="bg-slate-800/80 rounded-xl p-3 flex items-center justify-between">
            <div className="flex items-center gap-2.5">
              <div className={cn(
                "w-8 h-8 rounded-lg flex items-center justify-center transition-colors",
                isDarkMode ? "bg-emerald-500/20 text-emerald-400" : "bg-slate-700 text-slate-300"
              )}>
                {isDarkMode ? <Moon size={16} /> : <Sun size={16} />}
              </div>
              <div>
                <div className="text-xs font-bold text-white">Modo Nocturno</div>
                <div className="text-[10px] text-slate-400">
                  {isDarkMode ? 'Prendido' : 'Apagado'}
                </div>
              </div>
            </div>
            
            <button
              type="button"
              onClick={(e) => {
                e.preventDefault();
                e.stopPropagation();
                if (onToggleDarkMode) onToggleDarkMode();
              }}
              className={cn(
                "relative inline-flex h-6 w-11 shrink-0 cursor-pointer rounded-full border-2 border-transparent transition-colors duration-200 ease-in-out focus:outline-none",
                isDarkMode ? "bg-emerald-600" : "bg-slate-700"
              )}
              role="switch"
              aria-checked={isDarkMode}
              title={isDarkMode ? "Modo nocturno prendido (clic para apagar)" : "Modo nocturno apagado (clic para prender)"}
            >
              <span
                className={cn(
                  "pointer-events-none inline-block h-5 w-5 transform rounded-full bg-white shadow ring-0 transition duration-200 ease-in-out flex items-center justify-center text-[10px]",
                  isDarkMode ? "translate-x-5 text-emerald-600" : "translate-x-0 text-slate-600"
                )}
              >
                {isDarkMode ? <Moon size={10} strokeWidth={3} /> : <Sun size={10} strokeWidth={3} />}
              </span>
            </button>
          </div>

          {/* Opción de Miembros para el Propietario */}
          {isOwner && onOpenMembers && (
            <button
              type="button"
              onClick={(e) => {
                e.preventDefault();
                e.stopPropagation();
                onOpenMembers();
                onClose();
              }}
              className="w-full flex items-center justify-between px-3.5 py-2.5 rounded-xl transition-all bg-slate-800/90 hover:bg-slate-700/80 text-white border border-slate-700/60 text-xs font-semibold cursor-pointer active:scale-[0.98]"
            >
              <div className="flex items-center gap-2.5">
                <div className="w-7 h-7 rounded-lg bg-emerald-500/20 text-emerald-400 flex items-center justify-center">
                  <Users size={16} />
                </div>
                <span>Miembros</span>
              </div>
              <ChevronRight size={16} className="text-slate-400" />
            </button>
          )}

          {/* Selector de complejo en menú lateral cuando el usuario tiene múltiples complejos */}
          {authorizedComplexes && authorizedComplexes.length > 1 && onSelectComplex && (
            <div className="bg-slate-800/90 border border-slate-700/60 rounded-xl p-2.5 space-y-1.5">
              <div className="text-[10px] font-bold uppercase tracking-wider text-slate-400">
                Complejo activo
              </div>
              <select
                value={activeComplexId || ''}
                onChange={(e) => {
                  onSelectComplex(e.target.value);
                  onClose();
                }}
                className="w-full bg-slate-900 border border-slate-700 rounded-lg px-2.5 py-2 text-xs font-semibold text-white outline-none focus:border-emerald-500 cursor-pointer"
                aria-label="Cambiar complejo activo"
              >
                {authorizedComplexes.map((c, idx) => (
                  <option key={`${c.complexId}-${idx}`} value={c.complexId} className="bg-slate-900 text-white">
                    {c.complexName}
                  </option>
                ))}
              </select>
            </div>
          )}

          {/* Acceso directo a alta autónoma en Staging para pruebas de punta a punta */}
          {APP_BRANDING.isStaging && onStartOnboarding && (
            <button
              type="button"
              onClick={(e) => {
                e.preventDefault();
                e.stopPropagation();
                onStartOnboarding();
                onClose();
              }}
              className="w-full flex items-center justify-between px-3.5 py-2.5 rounded-xl transition-all bg-emerald-600/20 hover:bg-emerald-600/30 text-emerald-300 border border-emerald-500/40 text-xs font-semibold cursor-pointer active:scale-[0.98]"
            >
              <div className="flex items-center gap-2.5">
                <div className="w-7 h-7 rounded-lg bg-emerald-500/20 text-emerald-400 flex items-center justify-center">
                  <Building2 size={16} />
                </div>
                <span>Crear complejo (Onboarding)</span>
              </div>
              <ChevronRight size={16} className="text-emerald-400" />
            </button>
          )}

          {/* Gestión de Testers exclusivos de Staging (solo Admins de Jogo Test) */}
          {APP_BRANDING.isStaging && isStagingAdmin && onOpenStagingTesters && (
            <button
              type="button"
              onClick={(e) => {
                e.preventDefault();
                e.stopPropagation();
                onOpenStagingTesters();
                onClose();
              }}
              className="w-full flex items-center justify-between px-3.5 py-2.5 rounded-xl transition-all bg-slate-800/90 hover:bg-slate-700/80 text-white border border-slate-700/60 text-xs font-semibold cursor-pointer active:scale-[0.98]"
            >
              <div className="flex items-center gap-2.5">
                <div className="w-7 h-7 rounded-lg bg-emerald-500/20 text-emerald-400 flex items-center justify-center">
                  <ShieldCheck size={16} />
                </div>
                <span>Testers Staging</span>
              </div>
              <ChevronRight size={16} className="text-slate-400" />
            </button>
          )}

          <div className="flex items-center justify-between px-1">
            <div className="flex items-center gap-2.5 min-w-0">
              {user?.photoURL ? (
                <img src={user.photoURL} alt={user.displayName || 'Operador'} className="w-9 h-9 rounded-full object-cover border border-slate-700 flex-shrink-0" />
              ) : (
                <div className="w-9 h-9 rounded-full bg-emerald-900/80 flex items-center justify-center text-emerald-400 font-bold text-xs flex-shrink-0 border border-emerald-700/50">
                  {user?.displayName?.[0] || user?.email?.[0] || 'O'}
                </div>
              )}
              <div className="min-w-0">
                <div className="font-bold text-xs text-white truncate max-w-[120px]">
                  {activeComplex?.name || collaboratorData?.memberships?.[0]?.complexName || 'Mi Sede'}
                </div>
                <div className="text-[10px] text-slate-400 truncate max-w-[120px]">
                  {user?.email || 'Operador'}
                </div>
              </div>
            </div>
            {onLogout && (
              <button
                type="button"
                onClick={onLogout}
                title="Cerrar Sesión"
                className="p-1.5 rounded-lg text-slate-400 hover:text-red-400 hover:bg-slate-800 transition-colors cursor-pointer"
              >
                <LogOut size={16} />
              </button>
            )}
          </div>
        </div>
      </div>
    </>
  );
};

const StatCard = ({ title, value, trend, icon: Icon, color }: any) => (
  <div className="bg-white p-6 rounded-2xl border border-gray-100 shadow-sm">
    <div className="flex justify-between items-start mb-4">
      <div className={cn("p-3 rounded-xl", color)}>
        <Icon size={24} className="text-white" />
      </div>
      {trend && (
        <span className="text-xs font-bold text-emerald-600 bg-emerald-50 px-2 py-1 rounded-full">
          {trend}
        </span>
      )}
    </div>
    <div className="text-3xl font-bold text-gray-900 mb-1">{value}</div>
    <div className="text-sm text-gray-500">{title}</div>
  </div>
);

export function resolveGenderDisplay(gender?: string): 'Masculino' | 'Femenino' | '—' {
  if (!gender) return '—';
  const g = String(gender).toLowerCase().trim();
  if (g === 'hombre' || g === 'masculino') return 'Masculino';
  if (g === 'mujer' || g === 'femenino') return 'Femenino';
  return '—';
}

export function toCanonicalGender(gender?: string): 'masculino' | 'femenino' {
  if (!gender) return 'masculino';
  const g = String(gender).toLowerCase().trim();
  if (g === 'mujer' || g === 'femenino') return 'femenino';
  return 'masculino';
}

const TOOLTIP_DESCRIPTIONS: Record<string, string> = {
  canal: 'Canal de adquisición a través del cual el jugador conoció o contactó al complejo.',
  reservas: 'Cantidad total de reservas creadas por este jugador en el complejo.',
  juegos: 'Partidos completados y efectivamente jugados por el usuario.',
  cancelaciones: 'Número de turnos o reservas canceladas por el jugador.',
  ultimoJuego: 'Fecha del partido jugado más recientemente en el complejo.',
  diasSinJugar: 'Días transcurridos desde el último partido jugado hasta hoy.',
  creado: 'Fecha en la que se dio de alta la ficha del jugador en el complejo.',
  ttv: 'Días transcurridos desde el registro del jugador hasta jugar su primer partido.',
  primerPartido: 'Fecha del primer partido completado en el complejo.',
  semanaAct: 'Semana de cohorte en la que el usuario jugó su primer partido (S = Semana).',
  antiguedad: 'Días transcurridos desde el registro del jugador hasta hoy.',
  actividad: 'Período en días entre el primer partido y el último partido jugado.'
};

function formatSpanishDate(val: any): string {
  const ymd = parseYMD(val);
  if (!ymd) return '—';
  const months = ['enero', 'febrero', 'marzo', 'abril', 'mayo', 'junio', 'julio', 'agosto', 'septiembre', 'octubre', 'noviembre', 'diciembre'];
  return `${ymd.day} ${months[ymd.month - 1]}, ${ymd.year}`;
}

function formatCurrencyAmount(amount: number): string {
  const rounded = Math.round(Number(amount || 0));
  return rounded.toString().replace(/\B(?=(\d{3})+(?!\d))/g, '.');
}

function formatPendingDate(
  dateVal: any,
  timeFallback?: string,
  temporalContext?: TemporalContext
): string {
  if (!dateVal) return timeFallback || '—';
  const tz = resolveTemporalTimeZone(temporalContext);
  const parsed = parseTemporalValue(dateVal, tz);
  if (!parsed.valid || !parsed.calendarDate) return timeFallback || '—';
  const parts = parseYmdParts(parsed.calendarDate);
  if (!parts) return timeFallback || '—';
  const fullMonths = ['Enero', 'Febrero', 'Marzo', 'Abril', 'Mayo', 'Junio', 'Julio', 'Agosto', 'Septiembre', 'Octubre', 'Noviembre', 'Diciembre'];
  const timeStr = parsed.hasExplicitTime && parsed.clockTime
    ? parsed.clockTime
    : (timeFallback || '00:00');
  return `${parts.day} de ${fullMonths[parts.month - 1]}, ${timeStr}`;
}

function formatTimelineDate(
  dateVal: any,
  timeFallback?: string,
  temporalContext?: TemporalContext
): string {
  if (!dateVal) return timeFallback || '—';
  const tz = resolveTemporalTimeZone(temporalContext);
  const parsed = parseTemporalValue(dateVal, tz);
  if (!parsed.valid || !parsed.calendarDate) return timeFallback || '—';
  const timeStr = parsed.hasExplicitTime && parsed.clockTime
    ? parsed.clockTime
    : (timeFallback || '00:00');
  const group = formatTimelineGroupInTimeZone(dateVal, tz);
  if (group.key === 'hoy') return `Hoy, ${timeStr}`;
  if (group.key === 'ayer') return `Ayer, ${timeStr}`;
  const parts = parseYmdParts(parsed.calendarDate);
  if (!parts) return timeFallback || '—';
  const shortMonths = ['ene', 'feb', 'mar', 'abr', 'may', 'jun', 'jul', 'ago', 'sept', 'oct', 'nov', 'dic'];
  return `${parts.day} de ${shortMonths[parts.month - 1]}, ${timeStr}`;
}

function cleanPhoneForWa(phone: string): string {
  const digits = String(phone || '').replace(/\D/g, '');
  if (digits.startsWith('549')) return digits;
  if (digits.startsWith('54')) return `549${digits.slice(2)}`;
  if (digits.length === 10) return `549${digits}`;
  return digits;
}

function calculateAgeFromBirthDate(
  birthDateStr?: string,
  temporalContext?: TemporalContext
): number | null {
  if (!birthDateStr) return null;
  const ymd = parseYMD(birthDateStr, resolveTemporalTimeZone(temporalContext));
  if (!ymd) return null;
  const today = getComplexNowParts(temporalContext);
  let age = today.year - ymd.year;
  const m = today.month - ymd.month;
  if (m < 0 || (m === 0 && today.day < ymd.day)) {
    age--;
  }
  return age >= 0 ? age : null;
}

const UserDetailModal = ({ 
  user, 
  onClose, 
  onDelete,
  onUserUpdated,
  complexId = '',
  existingUsers = [],
  bookings,
  onSelectBooking
}: { 
  user: User | null; 
  onClose: () => void; 
  onDelete?: (id: any) => void;
  onUserUpdated?: (updatedUser: User) => void;
  complexId?: string;
  existingUsers?: User[];
  bookings?: Match[];
  onSelectBooking?: (booking: Match) => void;
}) => {
  const [activeSection, setActiveSection] = useState<'Datos' | 'Historial' | 'Información'>('Datos');
  const [isEditModalOpen, setIsEditModalOpen] = useState(false);
  const [currentUser, setCurrentUser] = useState<User | null>(user);
  const [venueProfile, setVenueProfile] = useState<any>(() =>
    complexId ? getCachedVenueProfile(String(complexId).trim()) : null
  );
  const [activeTooltip, setActiveTooltip] = useState<string | null>(null);
  const [pendingExpanded, setPendingExpanded] = useState(true);
  const [recentExpanded, setRecentExpanded] = useState(true);

  // States to open the exact same Operation Ticket / Settle modal as Finanzas
  const [ticketModalOperation, setTicketModalOperation] = useState<OperationDocument | null>(null);
  const [cardModalOperation, setCardModalOperation] = useState<OperationDocument | null>(null);
  const [ticketModalMovements, setTicketModalMovements] = useState<FinancialMovementDocument[]>([]);
  const [settleModalTarget, setSettleModalTarget] = useState<any | null>(null);

  const hasProvidedBookings = bookings !== undefined;
  const {
    bookings: fetchedUserDetailBookings,
    hasLoaded: hasLoadedUserDetailBookings,
    isLoading: isLoadingUserDetailBookings,
    error: userDetailBookingsError,
    retry: retryUserDetailBookings,
  } = useUserDetailBookings({
    complexId,
    complexDoc: venueProfile,
    user: currentUser,
    users: existingUsers,
    enabled: Boolean(currentUser && complexId && !hasProvidedBookings),
  });

  const resolvedBookings = hasProvidedBookings ? (bookings ?? []) : fetchedUserDetailBookings;
  const isInitialBookingsLoading =
    !hasProvidedBookings && isLoadingUserDetailBookings && !hasLoadedUserDetailBookings && !userDetailBookingsError;

  useEffect(() => {
    setCurrentUser(user);
    if (!user) return;

    // Los usuarios no derivados ya llegan completos desde sharedEntityStore / useComplexClients (0 lecturas extra)
    const isDerivedUser = Boolean(user.isDerived) || String(user.id || '').startsWith('derived_');
    const candidateLookupIds = [
      user.canonicalId,
      (user as any).userId,
      (user as any).personId,
      (user as any).erpUserId,
    ].filter(id => id && !String(id).startsWith('derived_'));

    if (isDerivedUser && candidateLookupIds.length > 0) {
      // Resolver primero en memoria contra existingUsers antes de consultar sharedEntityStore/Firestore
      const localMatch = existingUsers.find(u =>
        !u.isDerived && candidateLookupIds.some(cid => String(u.id) === String(cid) || String(u.canonicalId || '') === String(cid))
      );
      if (localMatch) {
        setCurrentUser(prev => {
          if (!prev) return prev;
          return {
            ...prev,
            gender: toCanonicalGender(prev.gender || localMatch.gender),
            birthDate: prev.birthDate || localMatch.birthDate || '',
            address: prev.address || localMatch.address || '',
            city: prev.city || localMatch.city || '',
            preferredFoot: prev.preferredFoot || localMatch.preferredFoot || '',
            phone: prev.phone || localMatch.phone || '',
            email: (prev.email && !prev.email.includes('@sin-correo.com')) ? prev.email : (localMatch.email || prev.email || ''),
          };
        });
        return;
      }

      const targetComplexId = String(complexId || '').trim();
      if (!targetComplexId) return;

      let isMounted = true;
      const startGen = getSessionGeneration();
      const targetUserKey = String(user.id || '');
      (async () => {
        try {
          const cleanPhone = String(user.phone || '').trim();
          const primaryCanonId = String(candidateLookupIds[0] || '').trim();
          if (cleanPhone || primaryCanonId) {
            const scopedRes = await findClientByPhone({
              complexId: targetComplexId,
              phone: cleanPhone,
              canonicalId: primaryCanonId || undefined,
              includeHidden: true,
            });
            if (!isMounted || !isSessionGenerationCurrent(startGen)) return;
            if (scopedRes.client) {
              const uData = scopedRes.client as Record<string, any>;
              setCurrentUser(prev => {
                if (!prev || String(prev.id || '') !== targetUserKey) return prev;
                return {
                  ...prev,
                  gender: toCanonicalGender(prev.gender || uData.gender || uData.sexo),
                  birthDate: prev.birthDate || uData.birthDate || uData.birthdate || uData.fechaNacimiento || '',
                  address: prev.address || uData.address || uData.direccion || '',
                  city: prev.city || uData.city || uData.ciudad || '',
                  preferredFoot: prev.preferredFoot || uData.preferredFoot || uData.pieHabil || uData.piernaHabil || '',
                  phone: prev.phone || uData.phone || '',
                  email: (prev.email && !prev.email.includes('@sin-correo.com')) ? prev.email : (uData.email || prev.email || ''),
                  acquisitionChannel: (prev.acquisitionChannel === 'Jogo' || uData.acquisitionChannel === 'Jogo' || uData.createdSource === 'jogo' || (prev as any)?.createdSource === 'jogo')
                    ? 'Jogo'
                    : (prev.acquisitionChannel && prev.acquisitionChannel !== 'Reserva' ? prev.acquisitionChannel : (uData.acquisitionChannel && uData.acquisitionChannel !== 'Reserva' ? uData.acquisitionChannel : prev.acquisitionChannel)),
                  acquisitionDate: prev.acquisitionDate || uData.acquisitionDate || uData.createdAt || prev.acquisitionDate,
                };
              });
            }
          }
        } catch (e) {
          console.warn('[UserDetailModal] Canonical user profile lookup:', e);
        }
      })();
      return () => {
        isMounted = false;
      };
    }
  }, [user, existingUsers, complexId]);

  const {
    operations,
    legacyTransactions,
    loadMovementsForOperation,
  } = useUserDetailFinance({
    complexId,
    user: currentUser,
    bookings: resolvedBookings,
    enabled: Boolean(currentUser && complexId),
  });

  // Reutilizar venueProfile desde caché en memoria y suscribir solo si modal está abierto y falta en caché
  useEffect(() => {
    const targetId = String(complexId || '').trim();
    if (!currentUser || !targetId) {
      return;
    }
    const cached = getCachedVenueProfile(targetId);
    if (cached) {
      setVenueProfile(cached);
      return;
    }
    const unsubVenue = subscribeToVenueProfile(targetId, (prof) => {
      setVenueProfile(prof);
    });
    return () => {
      unsubVenue();
    };
  }, [complexId, Boolean(currentUser)]);

  // Open the exact operation ticket modal used in Finanzas (lectura puntual bajo demanda)
  const handleOpenTicket = (op: OperationDocument) => {
    setTicketModalMovements([]);
    setTicketModalOperation(op);
    void loadMovementsForOperation(op).then((associatedMovements) => {
      setTicketModalMovements(associatedMovements);
    });
  };

  // Open the perforated operation card modal (lectura puntual bajo demanda)
  const handleOpenOperationCard = (op: OperationDocument) => {
    setTicketModalMovements([]);
    setCardModalOperation(op);
    void loadMovementsForOperation(op).then((associatedMovements) => {
      setTicketModalMovements(associatedMovements);
    });
  };

  if (!currentUser) return null;

  const normUserPhone = normalizePhoneNumber(currentUser?.phone || '');

  // Filter bookings belonging to this user in this active complex (used for Datos metrics and virtual operations)
  const userBookings = useMemo(() => {
    if (!currentUser) return [];
    const userIdStr = String(currentUser.id || '');
    const userCanonicalId = currentUser.canonicalId || (currentUser as any).personId || (currentUser as any).erpUserId;
    const userHistoricalIds = Array.isArray(currentUser.historicalIds) ? currentUser.historicalIds.map(String) : [];
    if (currentUser.historicalId) userHistoricalIds.push(String(currentUser.historicalId));

    return (resolvedBookings || []).filter((b: any) => {
      // 1. Direct ID match
      if (b.userId && String(b.userId) === userIdStr) return true;
      if (b.host_id && String(b.host_id) === userIdStr) return true;

      // 2. Canonical ID match
      if (userCanonicalId && b.canonicalId && String(b.canonicalId) === String(userCanonicalId)) return true;

      // 3. Historical IDs match
      if (b.historicalId && userHistoricalIds.includes(String(b.historicalId))) return true;
      if (Array.isArray(b.historicalIds) && b.historicalIds.some((hId: any) => userHistoricalIds.includes(String(hId)))) return true;

      // 4. Normalized phone match
      const bPhone = normalizePhoneNumber(b.userPhone || b.clientPhone || b.host_phone || '');
      if (normUserPhone && bPhone && bPhone === normUserPhone) return true;

      // 5. Name match fallback
      if (b.userName && currentUser.name && b.userName.trim().toLowerCase() === currentUser.name.trim().toLowerCase()) {
        return true;
      }

      return false;
    });
  }, [resolvedBookings, currentUser, normUserPhone]);

  // Filter bookings where user participated as host or guest in match.players (for Games/Lifecycle)
  const userParticipatedBookings = useMemo(() => {
    if (!currentUser) return [];
    const userIdStr = String(currentUser.id || '');
    const userCanonicalId = currentUser.canonicalId || (currentUser as any).personId || (currentUser as any).erpUserId;
    const userHistoricalIds = Array.isArray(currentUser.historicalIds) ? currentUser.historicalIds.map(String) : [];
    if (currentUser.historicalId) userHistoricalIds.push(String(currentUser.historicalId));

    return (resolvedBookings || []).filter((b: any) => {
      // 1. Host match
      if (b.userId && String(b.userId) === userIdStr) return true;
      if (b.host_id && String(b.host_id) === userIdStr) return true;
      if (userCanonicalId && b.canonicalId && String(b.canonicalId) === String(userCanonicalId)) return true;
      if (b.historicalId && userHistoricalIds.includes(String(b.historicalId))) return true;
      if (Array.isArray(b.historicalIds) && b.historicalIds.some((hId: any) => userHistoricalIds.includes(String(hId)))) return true;
      const bPhone = normalizePhoneNumber(b.userPhone || b.clientPhone || b.host_phone || '');
      if (normUserPhone && bPhone && bPhone === normUserPhone) return true;
      if (b.userName && currentUser.name && b.userName.trim().toLowerCase() === currentUser.name.trim().toLowerCase()) return true;

      // 2. Guest match in match.players
      if (Array.isArray(b.players)) {
        return b.players.some((p: any) => {
          if (!p) return false;
          const pId = String(p.id || p.userId || '');
          if (pId && (pId === userIdStr || (userCanonicalId && pId === String(userCanonicalId)) || userHistoricalIds.includes(pId))) return true;
          const pPhone = normalizePhoneNumber(p.phone || '');
          if (normUserPhone && pPhone && pPhone === normUserPhone) return true;
          if (p.name && currentUser.name && p.name.trim().toLowerCase() === currentUser.name.trim().toLowerCase()) return true;
          return false;
        });
      }

      return false;
    });
  }, [resolvedBookings, currentUser, normUserPhone]);

  const effectiveVenueContext = useMemo(
    () => venueProfile || (complexId ? getCachedVenueProfile(complexId) : null),
    [venueProfile, complexId]
  );

  // Commercial operations of the player in the active complex (unified Finance domain model)
  const playerCommercialOperations = useMemo(() => {
    return buildPlayerCommercialOperations({
      user: currentUser,
      complexId,
      operations,
      legacyTransactions,
      bookings: resolvedBookings,
      normUserPhone,
      formatDate: (d, tf) => formatTimelineDate(d, tf, effectiveVenueContext)
    });
  }, [currentUser, operations, legacyTransactions, resolvedBookings, complexId, normUserPhone, effectiveVenueContext]);

  // Exclusive pending operations with real pending balance > 0
  const pendingOperations = useMemo(() => {
    return playerCommercialOperations.filter(op => op.amountPending > 0 && op.isPending);
  }, [playerCommercialOperations]);

  const totalCalculatedDebt = useMemo(() => {
    const fromPending = pendingOperations.reduce((acc, it) => acc + it.amountPending, 0);
    const directDebt = Number(currentUser?.debt ?? (currentUser as any)?.currentDebt ?? 0);
    return Math.max(fromPending, directDebt);
  }, [pendingOperations, currentUser?.debt, (currentUser as any)?.currentDebt]);

  const hasDebt = totalCalculatedDebt > 0;

  const futureBookingsCount = useMemo(() => {
    const todayIso = getTodayYmdInTimeZone(resolveTemporalTimeZone(effectiveVenueContext));
    return userBookings.filter(b => {
      const st = String(b.status || '').toLowerCase();
      const paySt = String((b as any).paymentStatus || (b as any).payment_status || '').toLowerCase();
      if (st === 'cancelled' || st === 'cancelado' || paySt.includes('cancel')) return false;
      const bDate = extractCalendarYmdInTimeZone(
        b.date || (b as any).operationalDate || (b as any).startAt || b.startTime || b.start_time,
        effectiveVenueContext
      ) || '';
      return bDate >= todayIso;
    }).length;
  }, [userBookings, effectiveVenueContext]);

  // 12 Lifecycle Metrics for "Datos" tab
  const metricsData = useMemo(() => {
    const now = new Date();
    const todayYMD = parseYMD(now, effectiveVenueContext)!;
    const rawAdq = currentUser?.acquisitionDate || currentUser?.created_at || currentUser?.createdAt;
    const adqYMD = parseYMD(rawAdq, effectiveVenueContext) || todayYMD;

    // Reservas históricas organizadas: cuenta TODAS las reservas organizadas sin restar ni excluir canceladas
    const reservasCount = userBookings.length;
    const cancelledCount = userBookings.filter(b => {
      const st = String(b.status || '').toLowerCase();
      const paySt = String((b as any).paymentStatus || (b as any).payment_status || '').toLowerCase();
      return st === 'cancelled' || st === 'cancelado' || paySt.includes('cancel');
    }).length;

    // Partidos jugados, último partido, días sin jugar y time-to-value cuentan host + invitados en match.players
    const played = userParticipatedBookings.filter(b => isBookingPlayed(b, now, effectiveVenueContext));
    const sortedPlayed = [...played].sort((a, b) => {
      const aDate = a.date || (a as any).operationalDate || (a as any).startAt || a.startTime || a.start_time;
      const bDate = b.date || (b as any).operationalDate || (b as any).startAt || b.startTime || b.start_time;
      const aYMD = parseYMD(aDate, effectiveVenueContext);
      const bYMD = parseYMD(bDate, effectiveVenueContext);
      if (!aYMD || !bYMD) return 0;
      return Date.UTC(aYMD.year, aYMD.month - 1, aYMD.day) - Date.UTC(bYMD.year, bYMD.month - 1, bYMD.day);
    });

    const firstMatch = sortedPlayed[0];
    const lastMatch = sortedPlayed[sortedPlayed.length - 1];

    const firstMatchDateStr = firstMatch ? (firstMatch.date || (firstMatch as any).operationalDate || (firstMatch as any).startAt || firstMatch.startTime || firstMatch.start_time) : null;
    const lastMatchDateStr = lastMatch ? (lastMatch.date || (lastMatch as any).operationalDate || (lastMatch as any).startAt || lastMatch.startTime || lastMatch.start_time) : null;

    const firstMatchYMD = parseYMD(firstMatchDateStr, effectiveVenueContext);
    const lastMatchYMD = parseYMD(lastMatchDateStr, effectiveVenueContext);

    let ttvFormatted = '—';
    let semanaActFormatted = '—';
    if (firstMatchYMD && adqYMD) {
      const diff = Math.max(0, differenceInCalendarDays(firstMatchYMD, adqYMD));
      ttvFormatted = `${diff} días`;
      semanaActFormatted = `S${Math.floor(diff / 7)}`;
    }

    let sinJugarFormatted = '—';
    if (lastMatchYMD) {
      const diff = Math.max(0, differenceInCalendarDays(todayYMD, lastMatchYMD));
      sinJugarFormatted = `${diff} días`;
    }

    const antiguedadDays = Math.max(0, differenceInCalendarDays(todayYMD, adqYMD));
    const antiguedadFormatted = `${antiguedadDays} días`;

    let actividadFormatted = '—';
    if (firstMatchYMD && lastMatchYMD) {
      const diff = Math.max(0, differenceInCalendarDays(lastMatchYMD, firstMatchYMD));
      actividadFormatted = `${diff} días`;
    }

    return {
      canalAdquisicion: currentUser?.acquisitionChannel || 'WhatsApp',
      reservasCount,
      juegosCount: played.length,
      cancelacionesCount: cancelledCount,
      ultimoJuegoFormatted: lastMatchYMD ? formatSpanishDate(lastMatchYMD) : '—',
      diasSinJugarFormatted: sinJugarFormatted,
      creadoFormatted: formatSpanishDate(adqYMD),
      ttvFormatted,
      primerPartidoFormatted: firstMatchYMD ? formatSpanishDate(firstMatchYMD) : '—',
      semanaActFormatted,
      antiguedadFormatted,
      actividadFormatted,
    };
  }, [currentUser, userBookings, userParticipatedBookings, effectiveVenueContext]);

  // Calculated age & category for "Información"
  const calculatedAge = useMemo(() => {
    return calculateAgeFromBirthDate(currentUser?.birthDate || (currentUser as any)?.birthdate, effectiveVenueContext);
  }, [currentUser?.birthDate, (currentUser as any)?.birthdate, effectiveVenueContext]);

  const ageAndCategoryText = useMemo(() => {
    const parts: string[] = [];
    if (calculatedAge !== null) {
      parts.push(`${calculatedAge} años`);
    }
    if (currentUser?.category) {
      parts.push(currentUser.category);
    }
    return parts.length > 0 ? parts.join(' • ') : '—';
  }, [calculatedAge, currentUser?.category]);

  const cleanPhone = cleanPhoneForWa(currentUser?.phone || '');

  return (
    <>
      <div 
        className="fixed inset-0 z-[80] flex items-end justify-center bg-black/50 backdrop-blur-xs pointer-events-auto"
        onClick={(e) => {
          e.preventDefault();
          e.stopPropagation();
          onClose();
        }}
      >
        <motion.div 
          drag="y"
          dragConstraints={{ top: 0 }}
          dragElastic={0.2}
          onDragEnd={(_, info) => {
            if (info.offset.y > 100 || info.velocity.y > 350) {
              onClose();
            }
          }}
          initial={{ y: '100%' }}
          animate={{ y: 0 }}
          exit={{ y: '100%' }}
          transition={{ type: 'spring', damping: 28, stiffness: 300 }}
          onClick={(e) => e.stopPropagation()}
          className="bg-white w-full max-w-xl rounded-t-[36px] sm:rounded-t-[40px] shadow-2xl flex flex-col h-[85vh] max-h-[85vh] overflow-hidden relative pointer-events-auto"
        >
          {/* Top Drag Handle Bar */}
          <div className="w-full flex justify-center pt-3 pb-2 cursor-grab active:cursor-grabbing touch-none select-none">
            <div className="w-16 h-1.5 bg-gray-300 rounded-full" />
          </div>

          {/* Fixed Header */}
          <div className="px-6 pt-1 pb-3 shrink-0">
            <h2 className="text-xl sm:text-2xl font-bold text-gray-900 flex items-center flex-wrap">
              <span>{currentUser.name}</span>
              {hasDebt && (
                <span className="text-red-600 font-bold ml-1.5">(saldo pendiente)</span>
              )}
            </h2>
          </div>

          {/* Fixed Tabs */}
          <div className="px-6 pb-3 flex items-center gap-2 shrink-0">
            {(['Datos', 'Historial', 'Información'] as const).map((tab) => {
              const isActive = activeSection === tab;
              return (
                <button
                  key={tab}
                  type="button"
                  onClick={() => {
                    setActiveTooltip(null);
                    setActiveSection(tab);
                  }}
                  className={cn(
                    "px-4 py-1.5 text-sm font-semibold rounded-full transition-all cursor-pointer",
                    isActive 
                      ? "bg-gray-200 text-gray-800" 
                      : "text-gray-400 hover:text-gray-600"
                  )}
                >
                  {tab}
                </button>
              );
            })}
          </div>

          {/* Scrollable Content Body */}
          <div 
            className="flex-1 overflow-y-auto px-6 py-4 pb-24"
            onClick={() => setActiveTooltip(null)}
          >
            {userDetailBookingsError && (activeSection === 'Datos' || activeSection === 'Historial') && (
              <div className="mb-4 p-3.5 rounded-2xl bg-red-50 border border-red-200 flex items-center justify-between gap-3">
                <div className="flex items-center gap-2 text-xs text-red-700 font-medium">
                  <AlertCircle size={16} className="shrink-0" />
                  <span>{userDetailBookingsError.message || 'No se pudieron cargar las reservas del cliente.'}</span>
                </div>
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    retryUserDetailBookings();
                  }}
                  className="shrink-0 px-3 py-1.5 rounded-xl bg-red-600 text-white text-xs font-bold hover:bg-red-700 cursor-pointer"
                >
                  Reintentar
                </button>
              </div>
            )}

            {/* SECCIÓN 1: DATOS */}
            {activeSection === 'Datos' && isInitialBookingsLoading && (
              <div className="py-12 flex flex-col items-center justify-center gap-2 text-gray-500">
                <Loader2 size={24} className="animate-spin text-[#129D44]" />
                <span className="text-sm font-medium">Cargando métricas de reservas...</span>
              </div>
            )}
            {activeSection === 'Datos' && !isInitialBookingsLoading && (!userDetailBookingsError || hasLoadedUserDetailBookings || hasProvidedBookings) && (
              <div className="grid grid-cols-2 gap-x-6 gap-y-5">
                {/* Columna 1 */}
                <div className="space-y-5">
                  {/* 1. Canal de adquisición */}
                  <div className="relative">
                    <div className="flex items-center gap-1">
                      <span className="text-sm text-gray-500 font-medium">Canal de adquisición</span>
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          setActiveTooltip(prev => prev === 'canal' ? null : 'canal');
                        }}
                        className="text-gray-400 hover:text-gray-600 cursor-pointer p-0.5 rounded-full"
                        aria-label="Info Canal de adquisición"
                      >
                        <Info size={13} />
                      </button>
                    </div>
                    <div className="text-base font-bold text-gray-800 mt-0.5">{metricsData.canalAdquisicion}</div>
                    {activeTooltip === 'canal' && (
                      <div className="absolute z-30 left-0 top-full mt-1.5 bg-slate-900 text-white text-xs rounded-xl p-2.5 shadow-xl max-w-[220px] pointer-events-auto leading-relaxed">
                        {TOOLTIP_DESCRIPTIONS.canal}
                      </div>
                    )}
                  </div>

                  {/* 2. Reservas */}
                  <div className="relative">
                    <div className="flex items-center gap-1">
                      <span className="text-sm text-gray-500 font-medium">Reservas</span>
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          setActiveTooltip(prev => prev === 'reservas' ? null : 'reservas');
                        }}
                        className="text-gray-400 hover:text-gray-600 cursor-pointer p-0.5 rounded-full"
                        aria-label="Info Reservas"
                      >
                        <Info size={13} />
                      </button>
                    </div>
                    <div className="text-base font-bold text-gray-800 mt-0.5">{metricsData.reservasCount}</div>
                    {activeTooltip === 'reservas' && (
                      <div className="absolute z-30 left-0 top-full mt-1.5 bg-slate-900 text-white text-xs rounded-xl p-2.5 shadow-xl max-w-[220px] pointer-events-auto leading-relaxed">
                        {TOOLTIP_DESCRIPTIONS.reservas}
                      </div>
                    )}
                  </div>

                  {/* 3. Juegos */}
                  <div className="relative">
                    <div className="flex items-center gap-1">
                      <span className="text-sm text-gray-500 font-medium">Juegos</span>
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          setActiveTooltip(prev => prev === 'juegos' ? null : 'juegos');
                        }}
                        className="text-gray-400 hover:text-gray-600 cursor-pointer p-0.5 rounded-full"
                        aria-label="Info Juegos"
                      >
                        <Info size={13} />
                      </button>
                    </div>
                    <div className="text-base font-bold text-gray-800 mt-0.5">{metricsData.juegosCount}</div>
                    {activeTooltip === 'juegos' && (
                      <div className="absolute z-30 left-0 top-full mt-1.5 bg-slate-900 text-white text-xs rounded-xl p-2.5 shadow-xl max-w-[220px] pointer-events-auto leading-relaxed">
                        {TOOLTIP_DESCRIPTIONS.juegos}
                      </div>
                    )}
                  </div>

                  {/* 4. Cancelaciones */}
                  <div className="relative">
                    <div className="flex items-center gap-1">
                      <span className="text-sm text-gray-500 font-medium">Cancelaciones</span>
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          setActiveTooltip(prev => prev === 'cancelaciones' ? null : 'cancelaciones');
                        }}
                        className="text-gray-400 hover:text-gray-600 cursor-pointer p-0.5 rounded-full"
                        aria-label="Info Cancelaciones"
                      >
                        <Info size={13} />
                      </button>
                    </div>
                    <div className="text-base font-bold text-gray-800 mt-0.5">{metricsData.cancelacionesCount}</div>
                    {activeTooltip === 'cancelaciones' && (
                      <div className="absolute z-30 left-0 top-full mt-1.5 bg-slate-900 text-white text-xs rounded-xl p-2.5 shadow-xl max-w-[220px] pointer-events-auto leading-relaxed">
                        {TOOLTIP_DESCRIPTIONS.cancelaciones}
                      </div>
                    )}
                  </div>

                  {/* 5. Último juego */}
                  <div className="relative">
                    <div className="flex items-center gap-1">
                      <span className="text-sm text-gray-500 font-medium">Último juego</span>
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          setActiveTooltip(prev => prev === 'ultimoJuego' ? null : 'ultimoJuego');
                        }}
                        className="text-gray-400 hover:text-gray-600 cursor-pointer p-0.5 rounded-full"
                        aria-label="Info Último juego"
                      >
                        <Info size={13} />
                      </button>
                    </div>
                    <div className="text-base font-bold text-gray-800 mt-0.5">{metricsData.ultimoJuegoFormatted}</div>
                    {activeTooltip === 'ultimoJuego' && (
                      <div className="absolute z-30 left-0 top-full mt-1.5 bg-slate-900 text-white text-xs rounded-xl p-2.5 shadow-xl max-w-[220px] pointer-events-auto leading-relaxed">
                        {TOOLTIP_DESCRIPTIONS.ultimoJuego}
                      </div>
                    )}
                  </div>

                  {/* 6. Días sin jugar */}
                  <div className="relative">
                    <div className="flex items-center gap-1">
                      <span className="text-sm text-gray-500 font-medium">Días sin jugar</span>
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          setActiveTooltip(prev => prev === 'diasSinJugar' ? null : 'diasSinJugar');
                        }}
                        className="text-gray-400 hover:text-gray-600 cursor-pointer p-0.5 rounded-full"
                        aria-label="Info Días sin jugar"
                      >
                        <Info size={13} />
                      </button>
                    </div>
                    <div className="text-base font-bold text-gray-800 mt-0.5">{metricsData.diasSinJugarFormatted}</div>
                    {activeTooltip === 'diasSinJugar' && (
                      <div className="absolute z-30 left-0 top-full mt-1.5 bg-slate-900 text-white text-xs rounded-xl p-2.5 shadow-xl max-w-[220px] pointer-events-auto leading-relaxed">
                        {TOOLTIP_DESCRIPTIONS.diasSinJugar}
                      </div>
                    )}
                  </div>
                </div>

                {/* Columna 2 */}
                <div className="space-y-5">
                  {/* 1. creado */}
                  <div className="relative">
                    <div className="flex items-center gap-1">
                      <span className="text-sm text-gray-500 font-medium">creado</span>
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          setActiveTooltip(prev => prev === 'creado' ? null : 'creado');
                        }}
                        className="text-gray-400 hover:text-gray-600 cursor-pointer p-0.5 rounded-full"
                        aria-label="Info creado"
                      >
                        <Info size={13} />
                      </button>
                    </div>
                    <div className="text-base font-bold text-gray-800 mt-0.5">{metricsData.creadoFormatted}</div>
                    {activeTooltip === 'creado' && (
                      <div className="absolute z-30 left-0 top-full mt-1.5 bg-slate-900 text-white text-xs rounded-xl p-2.5 shadow-xl max-w-[220px] pointer-events-auto leading-relaxed">
                        {TOOLTIP_DESCRIPTIONS.creado}
                      </div>
                    )}
                  </div>

                  {/* 2. Time to value */}
                  <div className="relative">
                    <div className="flex items-center gap-1">
                      <span className="text-sm text-gray-500 font-medium">Time to value</span>
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          setActiveTooltip(prev => prev === 'ttv' ? null : 'ttv');
                        }}
                        className="text-gray-400 hover:text-gray-600 cursor-pointer p-0.5 rounded-full"
                        aria-label="Info Time to value"
                      >
                        <Info size={13} />
                      </button>
                    </div>
                    <div className="text-base font-bold text-gray-800 mt-0.5">{metricsData.ttvFormatted}</div>
                    {activeTooltip === 'ttv' && (
                      <div className="absolute z-30 left-0 top-full mt-1.5 bg-slate-900 text-white text-xs rounded-xl p-2.5 shadow-xl max-w-[220px] pointer-events-auto leading-relaxed">
                        {TOOLTIP_DESCRIPTIONS.ttv}
                      </div>
                    )}
                  </div>

                  {/* 3. Primer partido */}
                  <div className="relative">
                    <div className="flex items-center gap-1">
                      <span className="text-sm text-gray-500 font-medium">Primer partido</span>
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          setActiveTooltip(prev => prev === 'primerPartido' ? null : 'primerPartido');
                        }}
                        className="text-gray-400 hover:text-gray-600 cursor-pointer p-0.5 rounded-full"
                        aria-label="Info Primer partido"
                      >
                        <Info size={13} />
                      </button>
                    </div>
                    <div className="text-base font-bold text-gray-800 mt-0.5">{metricsData.primerPartidoFormatted}</div>
                    {activeTooltip === 'primerPartido' && (
                      <div className="absolute z-30 left-0 top-full mt-1.5 bg-slate-900 text-white text-xs rounded-xl p-2.5 shadow-xl max-w-[220px] pointer-events-auto leading-relaxed">
                        {TOOLTIP_DESCRIPTIONS.primerPartido}
                      </div>
                    )}
                  </div>

                  {/* 4. Semana de activación */}
                  <div className="relative">
                    <div className="flex items-center gap-1">
                      <span className="text-sm text-gray-500 font-medium">Semana de activación</span>
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          setActiveTooltip(prev => prev === 'semanaAct' ? null : 'semanaAct');
                        }}
                        className="text-gray-400 hover:text-gray-600 cursor-pointer p-0.5 rounded-full"
                        aria-label="Info Semana de activación"
                      >
                        <Info size={13} />
                      </button>
                    </div>
                    <div className="text-base font-bold text-gray-800 mt-0.5">{metricsData.semanaActFormatted}</div>
                    {activeTooltip === 'semanaAct' && (
                      <div className="absolute z-30 left-0 top-full mt-1.5 bg-slate-900 text-white text-xs rounded-xl p-2.5 shadow-xl max-w-[220px] pointer-events-auto leading-relaxed">
                        {TOOLTIP_DESCRIPTIONS.semanaAct}
                      </div>
                    )}
                  </div>

                  {/* 5. Antigüedad */}
                  <div className="relative">
                    <div className="flex items-center gap-1">
                      <span className="text-sm text-gray-500 font-medium">Antigüedad</span>
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          setActiveTooltip(prev => prev === 'antiguedad' ? null : 'antiguedad');
                        }}
                        className="text-gray-400 hover:text-gray-600 cursor-pointer p-0.5 rounded-full"
                        aria-label="Info Antigüedad"
                      >
                        <Info size={13} />
                      </button>
                    </div>
                    <div className="text-base font-bold text-gray-800 mt-0.5">{metricsData.antiguedadFormatted}</div>
                    {activeTooltip === 'antiguedad' && (
                      <div className="absolute z-30 left-0 top-full mt-1.5 bg-slate-900 text-white text-xs rounded-xl p-2.5 shadow-xl max-w-[220px] pointer-events-auto leading-relaxed">
                        {TOOLTIP_DESCRIPTIONS.antiguedad}
                      </div>
                    )}
                  </div>

                  {/* 6. Actividad */}
                  <div className="relative">
                    <div className="flex items-center gap-1">
                      <span className="text-sm text-gray-500 font-medium">Actividad</span>
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          setActiveTooltip(prev => prev === 'actividad' ? null : 'actividad');
                        }}
                        className="text-gray-400 hover:text-gray-600 cursor-pointer p-0.5 rounded-full"
                        aria-label="Info Actividad"
                      >
                        <Info size={13} />
                      </button>
                    </div>
                    <div className="text-base font-bold text-gray-800 mt-0.5">{metricsData.actividadFormatted}</div>
                    {activeTooltip === 'actividad' && (
                      <div className="absolute z-30 left-0 top-full mt-1.5 bg-slate-900 text-white text-xs rounded-xl p-2.5 shadow-xl max-w-[220px] pointer-events-auto leading-relaxed">
                        {TOOLTIP_DESCRIPTIONS.actividad}
                      </div>
                    )}
                  </div>
                </div>
              </div>
            )}

            {/* SECCIÓN 2: HISTORIAL */}
            {activeSection === 'Historial' && isInitialBookingsLoading && (
              <div className="py-12 flex flex-col items-center justify-center gap-2 text-gray-500">
                <Loader2 size={24} className="animate-spin text-[#129D44]" />
                <span className="text-sm font-medium">Cargando historial comercial...</span>
              </div>
            )}
            {activeSection === 'Historial' && !isInitialBookingsLoading && (!userDetailBookingsError || hasLoadedUserDetailBookings || hasProvidedBookings) && (
              <div className="space-y-6">
                {/* Saldos pendientes */}
                <div>
                  <button 
                    type="button" 
                    onClick={() => setPendingExpanded(prev => !prev)}
                    className="w-full flex items-center justify-between text-base font-bold text-gray-800 mb-3 cursor-pointer py-1"
                  >
                    <span>Saldos pendientes</span>
                    {pendingExpanded ? <ChevronUp size={20} className="text-gray-500" /> : <ChevronDown size={20} className="text-gray-500" />}
                  </button>

                  {pendingExpanded && (
                    <div className="space-y-3">
                      {pendingOperations.length === 0 ? (
                        <div className="text-sm text-gray-400 italic py-2 pl-1">
                          No hay saldos pendientes
                        </div>
                      ) : (
                        pendingOperations.map((item, idx) => (
                          <div 
                            key={`pending-${item.id}-${idx}`}
                            onClick={() => handleOpenOperationCard(item.originalDoc)}
                            className="flex items-center justify-between p-2 rounded-2xl hover:bg-gray-50/80 transition-colors cursor-pointer group"
                          >
                            <div className="flex items-center gap-3 min-w-0">
                              <div className="w-10 h-10 rounded-full bg-red-50 border border-red-200 flex items-center justify-center shrink-0 text-red-600 shadow-2xs">
                                {item.iconType === 'booking' ? (
                                  <Calendar size={18} />
                                ) : (
                                  <ShoppingBasket size={18} />
                                )}
                              </div>
                              <div className="min-w-0">
                                <div className="font-bold text-gray-800 text-sm truncate">{item.title}</div>
                                <div className="text-xs text-gray-400 mt-0.5">{formatPendingDate(item.rawDate, undefined, effectiveVenueContext)}</div>
                              </div>
                            </div>
                            <div className="flex items-center gap-2 shrink-0">
                              <span className="font-bold text-red-600 text-base">${formatCurrencyAmount(item.amountPending)}</span>
                              <button 
                                type="button" 
                                onClick={(e) => {
                                  e.stopPropagation();
                                  handleOpenOperationCard(item.originalDoc);
                                }}
                                className="p-1 text-gray-400 hover:text-gray-600 rounded-lg cursor-pointer"
                                title="Ver detalle"
                              >
                                <MoreVertical size={18} />
                              </button>
                            </div>
                          </div>
                        ))
                      )}
                    </div>
                  )}
                </div>

                {/* Actividad reciente */}
                <div>
                  <button 
                    type="button" 
                    onClick={() => setRecentExpanded(prev => !prev)}
                    className="w-full flex items-center justify-between text-base font-bold text-gray-800 mb-4 cursor-pointer py-1"
                  >
                    <span>Actividad reciente</span>
                    {recentExpanded ? <ChevronUp size={20} className="text-gray-500" /> : <ChevronDown size={20} className="text-gray-500" />}
                  </button>

                  {recentExpanded && (
                    <div className="relative pl-2 space-y-4">
                      {/* Vertical timeline connector line */}
                      <div className="absolute left-[26px] top-4 bottom-4 w-0.5 bg-gray-200 z-0" />

                      {playerCommercialOperations.length === 0 ? (
                        <div className="text-sm text-gray-400 italic py-2 pl-1 relative z-10">
                          Sin actividad registrada en este complejo
                        </div>
                      ) : (
                        playerCommercialOperations.map((item, idx) => {
                          const isCancelled = Boolean(
                            item.isCancelled || 
                            item.status === 'cancelado' || 
                            item.status === 'cancelled' || 
                            String(item.paymentStatus || '').toLowerCase().includes('cancel') || 
                            item.originalDoc?.status === 'cancelado' || 
                            item.originalDoc?.status === 'cancelled' || 
                            String(item.originalDoc?.paymentStatus || '').toLowerCase().includes('cancel')
                          );

                          return (
                            <div 
                              key={`recent-${item.id}-${idx}`}
                              onClick={() => handleOpenOperationCard(item.originalDoc)}
                              className="relative z-10 flex items-center justify-between gap-3 group cursor-pointer hover:bg-gray-50/80 p-1.5 -ml-1.5 rounded-xl transition-colors"
                            >
                              <div className="flex items-center gap-3 min-w-0">
                                {/* Circle icon on the timeline: Green if fully paid, Red if pending balance */}
                                <div className={cn(
                                  "w-10 h-10 rounded-full flex items-center justify-center shrink-0 shadow-2xs transition-colors",
                                  item.isPending
                                    ? "bg-red-50 border border-red-200 text-red-600"
                                    : "bg-white border border-gray-200 text-[#129D44]"
                                )}>
                                  {item.iconType === 'booking' ? (
                                    <Calendar size={18} />
                                  ) : (
                                    <ShoppingBasket size={18} />
                                  )}
                                </div>
                                <div className="min-w-0">
                                  {isCancelled ? (
                                    <div className="font-bold text-gray-800 text-sm truncate flex items-center gap-1.5">
                                      <span>{item.title}</span>
                                      <span className="font-normal text-xs text-slate-400 dark:text-slate-500">cancelado</span>
                                    </div>
                                  ) : (
                                    <div className="font-bold text-gray-800 text-sm truncate">{item.title}</div>
                                  )}
                                  <div className="text-xs text-gray-400 mt-0.5">{item.formattedDate}</div>
                                </div>
                              </div>
                            <div className="flex items-center gap-2 shrink-0">
                              <span className="font-bold text-gray-800 text-sm sm:text-base">
                                ${formatCurrencyAmount(item.contractualAmount)}
                              </span>
                              <button 
                                type="button" 
                                onClick={(e) => {
                                  e.stopPropagation();
                                  handleOpenOperationCard(item.originalDoc);
                                }}
                                className="p-1 text-gray-400 hover:text-gray-600 rounded-lg cursor-pointer"
                                title="Ver detalle"
                              >
                                <MoreVertical size={18} />
                              </button>
                            </div>
                          </div>
                        );
                      })
                      )}
                    </div>
                  )}
                </div>
              </div>
            )}

            {/* SECCIÓN 3: INFORMACIÓN */}
            {activeSection === 'Información' && (
              <div className="space-y-4 py-2">
                {/* 1. Género */}
                <div className="flex items-center gap-3.5 py-1">
                  <UserCheck size={18} className="text-gray-400 shrink-0" />
                  <span className="text-gray-500 font-medium text-sm">
                    {resolveGenderDisplay(currentUser.gender)}
                  </span>
                </div>

                {/* 2. Dirección / Ciudad */}
                <div className="flex items-center gap-3.5 py-1">
                  <MapPin size={18} className="text-gray-400 shrink-0" />
                  <span className="text-gray-500 font-medium text-sm">
                    {currentUser.address || currentUser.city || '—'}
                  </span>
                </div>

                {/* 3. Edad y Categoría */}
                <div className="flex items-center gap-3.5 py-1">
                  <UserIcon size={18} className="text-gray-400 shrink-0" />
                  <span className="text-gray-500 font-medium text-sm">
                    {ageAndCategoryText}
                  </span>
                </div>

                {/* 4. Teléfono (verde Jogo con enlace a WhatsApp) */}
                <div className="flex items-center gap-3.5 py-1">
                  <Phone size={18} className="text-gray-400 shrink-0" />
                  {currentUser.phone ? (
                    <a 
                      href={`https://wa.me/${cleanPhone}`}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="text-[#129D44] font-bold text-sm hover:underline cursor-pointer"
                    >
                      {currentUser.phone}
                    </a>
                  ) : (
                    <span className="text-gray-500 font-medium text-sm">—</span>
                  )}
                </div>

                {/* 5. Correo electrónico */}
                <div className="flex items-center gap-3.5 py-1">
                  <Mail size={18} className="text-gray-400 shrink-0" />
                  {currentUser.email ? (
                    <a 
                      href={`mailto:${currentUser.email}`}
                      className="text-gray-600 hover:text-[#129D44] hover:underline text-sm"
                    >
                      {currentUser.email}
                    </a>
                  ) : (
                    <span className="text-gray-500 font-medium text-sm">-</span>
                  )}
                </div>

                {/* 6. Pierna hábil */}
                <div className="flex items-center gap-3.5 py-1">
                  <Footprints size={18} className="text-gray-400 shrink-0" />
                  <span className="text-gray-500 font-medium text-sm">
                    {currentUser.preferredFoot || '—'}
                  </span>
                </div>
              </div>
            )}
          </div>

          {/* Floating Action Button (FAB) Bottom-Right: Verde Jogo con icono de lápiz blanco */}
          <button
            type="button"
            onClick={(e) => {
              e.preventDefault();
              e.stopPropagation();
              setIsEditModalOpen(true);
            }}
            aria-label="Editar perfil"
            className="absolute bottom-6 right-6 w-14 h-14 rounded-2xl bg-[#129D44] text-white flex items-center justify-center shadow-lg hover:bg-emerald-600 active:scale-95 transition-all z-20 cursor-pointer"
          >
            <Pencil size={24} className="text-white" />
          </button>
        </motion.div>
      </div>

      <AnimatePresence>
        {isEditModalOpen && (
          <NewUserModal 
            isOpen={isEditModalOpen}
            isEdit={true}
            initialData={currentUser}
            existingUsers={existingUsers}
            deleteWarningInfo={{
              hasDebt,
              debtAmount: totalCalculatedDebt,
              futureBookingsCount
            }}
            onClose={() => setIsEditModalOpen(false)}
            onDelete={async (uid) => {
              if (onDelete) {
                await onDelete(uid);
              } else if (!String(uid).startsWith('derived_')) {
                await deleteClientInFirestore(uid, complexId);
              }
              setIsEditModalOpen(false);
              onClose();
            }}
            onSave={async (updatedFields) => {
              const needsBoundedPhoneValidation =
                !Array.isArray(existingUsers) ||
                existingUsers.length === 0 ||
                Boolean(currentUser.isDerived) ||
                normalizePhoneNumber(updatedFields.phone) !== normalizePhoneNumber(currentUser.phone);
              if (needsBoundedPhoneValidation) {
                await validateUniquePhoneForClient({
                  complexId,
                  phone: updatedFields.phone,
                  excludeClientId: currentUser.isDerived ? null : String(currentUser.id),
                  excludeCanonicalId: currentUser.canonicalId || null,
                });
              }
              const clientToSave: any = {
                ...currentUser,
                ...updatedFields,
                id: currentUser.id,
                oldId: currentUser.id,
                oldPhone: currentUser.phone
              };
              const savedId = await saveClientInFirestore(complexId, clientToSave);
              const merged = { ...currentUser, ...updatedFields, id: savedId || currentUser.id } as User;
              setCurrentUser(merged);
              if (onUserUpdated) {
                onUserUpdated(merged);
              }
            }}
          />
        )}
      </AnimatePresence>

      {/* Tarjeta de Operación (Boleto Troquelado) */}
      <OperationTicketCardModal
        isOpen={Boolean(cardModalOperation)}
        onClose={() => setCardModalOperation(null)}
        zIndexClass="z-[85]"
        operation={cardModalOperation}
        movements={ticketModalMovements}
        users={existingUsers}
        bookings={resolvedBookings}
        complexId={complexId}
        onOpenFullTicket={(op) => {
          setTicketModalOperation(op);
        }}
        onOpenSettleModal={(op, player) => {
          setSettleModalTarget({
            id: op.id,
            ticketCode: op.ticketCode,
            clientName: player?.name || op.userName,
            userName: player?.name || op.userName,
            userPhone: player?.phone || op.userPhone,
            clientPhone: player?.phone || op.clientPhone,
            concept: op.notes || (op.operationType === 'court_booking' ? 'Alquiler Cancha' : 'Operación comercial'),
            contractualAmount: op.contractualAmount,
            amountPending: op.amountPending,
            totalCollected: op.totalCollected,
            isLegacy: (op as any).isLegacy,
            userId: player?.id || op.userId,
            bookingId: op.bookingId,
            originalDoc: op,
            targetPlayer: player
          });
        }}
        onEditBooking={(b) => {
          setCardModalOperation(null);
          onClose();
          onSelectBooking?.(b);
        }}
      />

      {/* Modal de Ticket de Venta / Detalle de Operación (Idéntico a Finanzas) */}
      <TicketModal
        isOpen={Boolean(ticketModalOperation)}
        onClose={() => setTicketModalOperation(null)}
        operation={ticketModalOperation}
        movements={ticketModalMovements}
        venueProfile={venueProfile}
        operatorName={auth.currentUser?.displayName || undefined}
        originSection="operations"
        users={existingUsers}
        bookings={resolvedBookings}
        complexId={complexId}
        onRegisterPayment={(op) => {
          setTicketModalOperation(null);
          setSettleModalTarget({
            id: op.id,
            ticketCode: op.ticketCode,
            clientName: op.userName,
            userName: op.userName,
            concept: op.notes || (op.operationType === 'court_booking' ? 'Alquiler Cancha' : 'Operación comercial'),
            contractualAmount: op.contractualAmount,
            amountPending: op.amountPending,
            totalCollected: op.totalCollected,
            isLegacy: (op as any).isLegacy,
            userId: op.userId,
            bookingId: op.bookingId,
            originalDoc: op
          });
        }}
      />

      {/* Modal de Cobro de Pendientes / Fiados (Idéntico a Finanzas) */}
      <PendingSettleModal
        isOpen={Boolean(settleModalTarget)}
        onClose={() => setSettleModalTarget(null)}
        preselectedPlayer={settleModalTarget?.targetPlayer}
        operation={settleModalTarget ? {
          id: settleModalTarget.id,
          ticketCode: settleModalTarget.ticketCode,
          userName: settleModalTarget.clientName || settleModalTarget.userName,
          clientName: settleModalTarget.clientName || settleModalTarget.userName,
          concept: settleModalTarget.concept,
          contractualAmount: settleModalTarget.contractualAmount,
          amountPending: settleModalTarget.amountPending,
          totalCollected: settleModalTarget.totalCollected,
          isLegacy: settleModalTarget.isLegacy,
          userId: settleModalTarget.userId,
          bookingId: settleModalTarget.bookingId,
          originalDoc: settleModalTarget.originalDoc
        } : null}
        complexId={complexId}
        operatorId={auth.currentUser?.uid || 'pos_operator'}
        users={existingUsers}
        bookings={resolvedBookings}
        onSuccess={() => {
          setSettleModalTarget(null);
        }}
      />
    </>
  );
};


const NotificationsModal = ({ isOpen, onClose }: { isOpen: boolean, onClose: () => void }) => {
  if (!isOpen) return null;
  const notifications: Array<{ id: number | string; text: string; time: string }> = [];

  return (
    <div 
      className="fixed inset-0 z-[60] flex items-center justify-center bg-black/50 backdrop-blur-sm p-4"
      onClick={(e) => {
        e.preventDefault();
        e.stopPropagation();
        onClose();
      }}
    >
      <motion.div 
        initial={{ opacity: 0, scale: 0.95 }}
        animate={{ opacity: 1, scale: 1 }}
        exit={{ opacity: 0, scale: 0.95 }}
        onClick={(e) => e.stopPropagation()}
        className="bg-white rounded-3xl shadow-2xl w-full max-w-md overflow-hidden flex flex-col max-h-[85vh]"
      >
        <div className="flex justify-between items-center p-6 border-b border-gray-100">
          <h2 className="text-xl font-bold text-gray-900 flex items-center gap-2">
            <Bell size={24} className="text-[#129D44]" />
            Notificaciones
          </h2>
          <button 
            type="button" 
            onClick={(e) => {
              e.preventDefault();
              e.stopPropagation();
              onClose();
            }} 
            className="p-2 bg-gray-100 text-gray-500 rounded-full hover:bg-gray-200 cursor-pointer"
          >
            <X size={20} />
          </button>
        </div>
        <div className="overflow-y-auto p-6 space-y-3">
          {notifications.length === 0 ? (
            <div className="py-10 text-center text-gray-400">
              <div className="w-12 h-12 rounded-2xl bg-gray-50 flex items-center justify-center mx-auto mb-3 text-gray-300">
                <Bell size={24} />
              </div>
              <p className="text-sm font-bold text-gray-700">No hay notificaciones</p>
              <p className="text-xs text-gray-400 mt-1 max-w-xs mx-auto">
                Las alertas de reservas confirmadas y pagos aparecerán aquí en tiempo real.
              </p>
            </div>
          ) : (
            notifications.map((n, nIdx) => (
              <div key={`notif-${n.id || nIdx}-${nIdx}`} className="p-4 bg-gray-50 rounded-xl border border-gray-100 flex items-start gap-3">
                <div className="mt-1 w-2 h-2 rounded-full bg-[#129D44] shrink-0" />
                <div>
                  <p className="text-sm text-gray-900 font-medium">{n.text}</p>
                  <p className="text-xs text-gray-500 mt-1">{n.time}</p>
                </div>
              </div>
            ))
          )}
        </div>
      </motion.div>
    </div>
  );
};

const MatchDetailModal = ({ 
  match, 
  onClose, 
  onUpdateStatus, 
  onUserClick, 
  onEdit, 
  onPaymentUpdate,
  onCancelBooking,
  onDeleteBooking,
  users
}: { 
  match: Match | null, 
  onClose: () => void, 
  onUpdateStatus?: (id: number | string, status: string) => void, 
  onUserClick?: (id: number | string, user?: User) => void, 
  onEdit?: () => void, 
  onPaymentUpdate?: () => void,
  onCancelBooking?: (booking: Match) => void,
  onDeleteBooking?: (booking: Match) => void,
  users?: User[]
}) => {
  const { isStaff } = useFirebase();
  const [showManualPayment, setShowManualPayment] = useState(false);
  const [manualAmount, setManualAmount] = useState('');
  const [isPaying, setIsPaying] = useState(false);
  const [confirmTotal, setConfirmTotal] = useState(false);
  const [confirmManual, setConfirmManual] = useState(false);

  if (!match) return null;

  const isJogoCreated = Boolean(match?.createdSource === 'jogo' || (match as any)?.originalDoc?.createdSource === 'jogo');
  const matchTemporalCtx = (match as any)?.complexId ? getCachedVenueProfile(String((match as any).complexId)) : null;
  const matchTemporal = resolveBookingTemporal(match, matchTemporalCtx);
  const isPast = matchTemporal.valid && matchTemporal.endAtMs !== null
    ? Date.now() > matchTemporal.endAtMs
    : ((safeParseDate(match.end_time, matchTemporalCtx)?.getTime() ?? Infinity) < Date.now());
  const matchDateTimeLabel = matchTemporal.valid && matchTemporal.startCalendarDate && matchTemporal.startTime
    ? `${formatCalendarDateEs(matchTemporal.startCalendarDate, 'weekday_day_month_long')}, ${matchTemporal.startTime}`
    : safeFormatDate(match.start_time, "EEEE d 'de' MMMM, HH:mm", matchTemporalCtx);

  return (
    <div 
      className="fixed inset-0 z-[60] flex items-center justify-center bg-black/50 backdrop-blur-sm p-4"
      onClick={(e) => {
        e.preventDefault();
        e.stopPropagation();
        onClose();
      }}
    >
      <motion.div 
        initial={{ opacity: 0, scale: 0.95 }}
        animate={{ opacity: 1, scale: 1 }}
        onClick={(e) => e.stopPropagation()}
        className="bg-white w-full max-w-lg rounded-3xl overflow-hidden shadow-2xl max-h-[90vh] overflow-y-auto"
      >
        <div className="bg-white p-6 text-gray-900 relative border-b border-gray-100">
          <div className="absolute top-4 right-4 flex items-center gap-1">
            {onDeleteBooking && !isStaff && !isJogoCreated && (
              <button 
                type="button" 
                onClick={(e) => {
                  e.preventDefault();
                  e.stopPropagation();
                  onDeleteBooking(match);
                }} 
                className="p-2 text-gray-400 hover:text-red-600 hover:bg-red-50 rounded-full transition-colors cursor-pointer"
                title="Eliminar reserva definitivamente"
              >
                <Trash2 size={18} />
              </button>
            )}
            <button 
              type="button" 
              onClick={(e) => {
                e.preventDefault();
                e.stopPropagation();
                onClose();
              }} 
              className="bg-gray-100 text-gray-500 p-2 rounded-full hover:bg-gray-200 transition-colors cursor-pointer"
            >
              <X size={20} />
            </button>
          </div>
          <div className="flex items-center gap-2 text-emerald-600 font-bold text-sm tracking-wider mb-2">
            <Calendar size={14} /> Reserva Confirmada
          </div>
          <h2 className="text-2xl font-bold mb-1">{match.court_name}</h2>
          <p className="text-gray-500 text-sm">
            {matchDateTimeLabel} hs
          </p>
          {match.mode && (
            <div className={cn(
              "inline-flex items-center mt-2 px-2 py-0.5 rounded text-[10px] font-bold uppercase",
              match.mode === 'complete' ? "bg-gray-100 text-gray-600" :
              match.mode === 'missing_players' ? "bg-emerald-100 text-emerald-700" :
              "bg-violet-100 text-violet-700"
            )}>
              {match.mode === 'complete' ? 'Clásico' : match.mode === 'missing_players' ? 'Faltan jugadores' : 'Desafío'}
            </div>
          )}
        </div>

        <div className="p-6">
          <div className="flex items-center justify-between mb-6 p-4 bg-gray-50 rounded-2xl border border-gray-100">
            <div>
              <div className="flex items-center gap-2 mb-1">
                <div className="text-xs text-gray-500 font-bold">Estado de Pago</div>
                {match.payment_status !== 'paid' && (
                  <div className={cn(
                    "inline-flex items-center px-2 py-0.5 rounded text-[10px] font-black uppercase",
                    match.payment_status === 'partial' ? (isPast ? "bg-red-100 text-red-700 animate-pulse" : "bg-orange-100 text-orange-700") :
                    (isPast ? "bg-red-100 text-red-700 animate-pulse" : "bg-red-100 text-red-700")
                  )}>
                    {match.payment_status === 'partial' ? `Seña (${match.price_total ? Math.round(((match.amount_paid || 0) / match.price_total) * 100) : 0}%)` : 'Pendiente'}
                  </div>
                )}
              </div>
              {(match.payment_status === 'partial' || match.payment_status === 'paid') && (
                <div className="text-sm font-bold text-gray-900">
                  Abonado: ${(match.amount_paid || 0).toLocaleString()}
                </div>
              )}
            </div>
            <div className="text-right">
              {match.payment_status === 'paid' ? (
                <div className="inline-flex items-center px-3 py-1 rounded text-[10px] font-black uppercase bg-emerald-100 text-emerald-700">
                  Pagado
                </div>
              ) : (
                <>
                  <div className="text-xs text-gray-500 font-bold mb-1">Falta Pagar</div>
                  <div className="text-xl font-black text-gray-900">
                    ${((match.price_total || 0) - (match.amount_paid || 0)).toLocaleString()}
                  </div>
                </>
              )}
            </div>
          </div>

          {((match.price_total || 0) - (match.amount_paid || 0)) > 0 && (
            <div className="mb-6 space-y-2">
              <div className="flex gap-2">
                <button type="button" 
                  disabled={isPaying}
                  onClick={async () => {
                    if (!confirmTotal) {
                      setConfirmTotal(true);
                      setTimeout(() => setConfirmTotal(false), 3000);
                      return;
                    }
                    setIsPaying(true);
                    const totalPrice = Number(match.price ?? match.price_total ?? 0);
                    const currentPaid = Number(match.amount_paid ?? match.deposit ?? 0);
                    const remaining = Math.max(0, totalPrice - currentPaid);
                    try {
                      if (remaining > 0) {
                        const resolvedComplexId = String((match as any).complexId || '').trim();
                        if (!resolvedComplexId) throw new Error('Complejo no identificado en la reserva.');
                        await registerBookingPaymentInFirestore({
                          bookingId: match.id,
                          complexId: resolvedComplexId,
                          amount: remaining,
                          paymentMethod: 'cash',
                          operatorId: auth.currentUser?.uid || 'pos_operator',
                          notes: `Liquidación total reserva ${match.court_name || ''}`
                        });
                      } else {
                        await updateBookingInFirestore(match.id, {
                          paymentStatus: 'pagado',
                          payment_status: 'paid'
                        });
                      }
                      if (onPaymentUpdate) onPaymentUpdate();
                    } catch (err) {
                      console.error('Error updating payment in Firestore:', err);
                    } finally {
                      setIsPaying(false);
                    }
                  }}
                  className="flex-1 bg-emerald-600 text-white font-bold text-xs py-3 rounded-xl hover:bg-emerald-700 transition-colors"
                >
                  {isPaying ? 'Procesando...' : confirmTotal ? '¿Confirmar pago?' : 'Finalizar pago'}
                </button>
                <button type="button" 
                  onClick={() => setShowManualPayment(!showManualPayment)}
                  className="px-4 bg-gray-100 text-gray-700 font-bold text-xs rounded-xl hover:bg-gray-200 transition-colors"
                >
                  Manual
                </button>
              </div>
              
              {showManualPayment && (
                <div className="flex gap-2 mt-2">
                  <div className="relative flex-1">
                    <span className="absolute left-3 top-1/2 -translate-y-1/2 text-gray-500 font-bold">$</span>
                    <input 
                      type="number" 
                      value={manualAmount}
                      onChange={(e) => setManualAmount(e.target.value)}
                      placeholder="Monto"
                      className="w-full pl-7 pr-3 py-2 bg-gray-50 border border-gray-200 rounded-lg text-sm font-bold focus:outline-none focus:ring-2 focus:ring-emerald-500"
                    />
                  </div>
                  <button type="button" 
                    disabled={isPaying || !manualAmount || Number(manualAmount) <= 0}
                    onClick={async () => {
                      if (!confirmManual) {
                        setConfirmManual(true);
                        setTimeout(() => setConfirmManual(false), 3000);
                        return;
                      }
                      setIsPaying(true);
                      try {
                        const addAmount = Number(manualAmount);
                        if (addAmount > 0) {
                          const resolvedComplexId = String((match as any).complexId || '').trim();
                          if (!resolvedComplexId) throw new Error('Complejo no identificado en la reserva.');
                          await registerBookingPaymentInFirestore({
                            bookingId: match.id,
                            complexId: resolvedComplexId,
                            amount: addAmount,
                            paymentMethod: 'cash',
                            operatorId: auth.currentUser?.uid || 'pos_operator',
                            notes: `Seña / cobro adicional reserva ${match.court_name || ''}`
                          });
                        }
                        setManualAmount('');
                        setShowManualPayment(false);
                        if (onPaymentUpdate) onPaymentUpdate();
                      } catch (err) {
                        console.error('Error updating manual payment in Firestore:', err);
                      } finally {
                        setIsPaying(false);
                      }
                    }}
                    className="bg-gray-900 text-white px-4 font-bold text-xs rounded-lg hover:bg-black disabled:opacity-50"
                  >
                    {confirmManual ? '¿Seguro?' : 'Cargar'}
                  </button>
                </div>
              )}
            </div>
          )}

          <div className="mb-6">
            <h3 className="font-bold text-gray-900 mb-4 flex items-center gap-2">
              <Users size={18} className="text-gray-400" />
              Jugadores ({match.players?.length || 1}/{match.max_players})
            </h3>
            <div className="space-y-3">
              {/* Host */}
              {(() => {
                const hostId = match.userId || match.host_id;
                const hostPhone = match.userPhone || match.clientPhone || match.host_phone || '';
                const hostNormPhone = normalizePhoneNumber(hostPhone);

                const hostCriteria = {
                  id: match.userId || match.host_id,
                  canonicalId: match.canonicalId || match.canonicalUserId,
                  canonicalUserId: match.canonicalUserId || match.canonicalId,
                  historicalId: match.historicalId,
                  historicalIds: match.historicalIds,
                  phone: hostPhone,
                  email: match.userEmail || match.clientEmail
                };

                const matchComplexScope = String((match as any)?.complexId || '').trim() || undefined;
                const resolvedHostUser = users && users.length > 0 ? findMatchingLocalUser(users, hostCriteria, matchComplexScope) : null;

                const displayHostName = resolvedHostUser?.name || match.host_name || match.userName || match.clientName || 'Cliente';
                const displayHostPhone = resolvedHostUser?.phone || hostPhone;

                return (
                  <div 
                    className="flex items-center gap-4 p-3 bg-emerald-50/50 border border-emerald-100 rounded-xl cursor-pointer hover:bg-emerald-100 transition-colors relative" 
                    onClick={() => { 
                      if (onUserClick) { 
                        const hostCandidate: Partial<User> = resolvedHostUser || {
                          id: hostId,
                          canonicalId: match.canonicalId,
                          canonicalUserId: match.canonicalUserId,
                          historicalIds: match.historicalIds,
                          name: displayHostName,
                          phone: displayHostPhone,
                          email: match.userEmail || match.clientEmail
                        };
                        onUserClick(resolvedHostUser?.id || hostId || hostNormPhone || match.id, hostCandidate as User); 
                        onClose(); 
                      } 
                    }}
                  >
                    <div className="w-10 h-10 rounded-full bg-emerald-100 flex items-center justify-center text-emerald-700 font-bold">
                      {displayHostName?.charAt(0)?.toUpperCase() || '?'}
                    </div>
                    <div className="flex-1">
                      <div className="font-bold text-sm text-gray-900 flex items-center gap-2">
                        <span>{displayHostName}</span>
                        <span className="text-[10px] bg-emerald-600 text-white px-1.5 py-0.5 rounded font-bold">Host</span>
                        {resolvedHostUser?.isDerived && (
                          <span className="text-[9px] bg-amber-50 text-amber-700 border border-amber-200 px-1.5 py-0.2 rounded font-medium">
                            Invitado
                          </span>
                        )}
                      </div>
                      <div className="text-xs text-gray-500">{displayHostPhone}</div>
                    </div>
                    {((match.players || []).find(p => p.id === match.host_id) as any)?.has_paid || ((match.amount_paid || 0) > 0 && (match.players || []).length <= 1) ? (
                      <div className="text-[10px] font-bold text-emerald-700 bg-emerald-50 border border-emerald-100 px-2 py-1 rounded mt-2 text-center w-fit">Pagó</div>
                    ) : null}
                    <button type="button" className="p-2 text-emerald-600 hover:bg-emerald-100 rounded-full absolute right-3 top-3">
                      <Phone size={16} />
                    </button>
                  </div>
                );
              })()}

              {/* Other Players */}
              {(() => {
                const hostId = match.userId || match.host_id;
                const hostPhone = match.userPhone || match.clientPhone || match.host_phone || '';
                const hostNormPhone = normalizePhoneNumber(hostPhone);

                const nonHostPlayers = (match.players || []).filter(p => {
                  if (!p) return false;
                  if (typeof p === 'string' || typeof p === 'number') {
                    if (isGenericPlaceholderName(String(p))) return false;
                    const pNorm = normalizePhoneNumber(String(p));
                    if (pNorm && hostNormPhone && pNorm === hostNormPhone) return false;
                    return true;
                  }
                  const pId = p.id ?? p.userId ?? p.uid ?? p.player_id ?? p.user_id;
                  if (pId && hostId && String(pId) === String(hostId)) return false;
                  const pPhone = p.phone ?? p.userPhone ?? p.clientPhone ?? p.user_phone;
                  const pNorm = normalizePhoneNumber(pPhone);
                  if (pNorm && hostNormPhone && pNorm === hostNormPhone) return false;
                  const pName = p.name ?? p.userName ?? p.clientName;
                  if (isGenericPlaceholderName(pName)) return false;
                  return true;
                });

                return nonHostPlayers.map((player, pIdx) => {
                  let pRawId = typeof player === 'object' ? (player.id ?? player.userId ?? player.uid ?? player.player_id ?? player.user_id) : undefined;
                  let pRawPhone = typeof player === 'object' ? (player.phone ?? player.userPhone ?? player.clientPhone ?? player.user_phone) : undefined;
                  let pRawName = typeof player === 'object' ? (player.name ?? player.userName ?? player.clientName ?? player.player_name) : String(player);
                  let pSkill = typeof player === 'object' ? (player.skill_level || 'Amateur') : 'Amateur';

                  const pNormPhone = normalizePhoneNumber(pRawPhone || (typeof player === 'string' ? player : ''));
                  if (pNormPhone && !pRawPhone) pRawPhone = pNormPhone;

                  const playerCriteria = {
                    id: pRawId,
                    canonicalId: typeof player === 'object' ? (player.canonicalId || player.canonicalUserId) : undefined,
                    canonicalUserId: typeof player === 'object' ? (player.canonicalUserId || player.canonicalId) : undefined,
                    historicalId: typeof player === 'object' ? player.historicalId : undefined,
                    historicalIds: typeof player === 'object' ? player.historicalIds : undefined,
                    phone: pRawPhone || pNormPhone,
                    email: typeof player === 'object' ? (player.email || player.userEmail) : undefined
                  };

                  const playerComplexScope = String((match as any)?.complexId || '').trim() || undefined;
                  const resolvedPlayerUser = users && users.length > 0 ? findMatchingLocalUser(users, playerCriteria, playerComplexScope) : null;

                  const displayPlayerName = resolvedPlayerUser?.name || (pRawName && !isGenericPlaceholderName(pRawName) ? pRawName.trim() : `Jugador ${pIdx + 1}`);
                  const displayPlayerPhone = resolvedPlayerUser?.phone || (pRawPhone ? String(pRawPhone).trim() : '');

                  return (
                    <div 
                      key={`player-${pRawId || pIdx}-${pIdx}`} 
                      className="flex items-center gap-4 p-3 hover:bg-gray-50 rounded-xl transition-colors cursor-pointer" 
                      onClick={() => { 
                        if (onUserClick) { 
                          const playerCandidate: Partial<User> = resolvedPlayerUser || {
                            id: pRawId,
                            name: displayPlayerName,
                            phone: displayPlayerPhone,
                            email: typeof player === 'object' ? (player.email || player.userEmail) : '',
                            skill_level: pSkill
                          };
                          onUserClick(pRawId || pNormPhone || `player_${match.id}_${pIdx}`, playerCandidate as User); 
                          onClose(); 
                        } 
                      }}
                    >
                      <div className="w-10 h-10 rounded-full bg-gray-100 flex items-center justify-center text-gray-500 font-bold">
                        {displayPlayerName?.charAt(0)?.toUpperCase() || '?'}
                      </div>
                      <div className="flex-1">
                        <div className="font-bold text-sm text-gray-900 flex items-center gap-2">
                          <span>{displayPlayerName}</span>
                          {resolvedPlayerUser?.isDerived && (
                            <span className="text-[9px] bg-amber-50 text-amber-700 border border-amber-200 px-1.5 py-0.2 rounded font-medium">
                              Invitado
                            </span>
                          )}
                        </div>
                        <div className="text-xs text-gray-500">
                          {displayPlayerPhone ? displayPlayerPhone : pSkill}
                        </div>
                      </div>
                      {(player as any)?.has_paid ? (
                        <div className="text-[10px] font-bold text-emerald-700 bg-emerald-50 border border-emerald-100 px-2 py-1 rounded">Pagó</div>
                      ) : null}
                    </div>
                  );
                });
              })()}

              {/* Empty Slots */}
              {Array.from({ length: Math.max(0, (match.max_players || 10) - ((match.players || []).length)) }).map((_, i) => (
                <div key={`empty-player-slot-${match.id || 'm'}-${i}`} className="flex items-center gap-4 p-3 hover:bg-gray-50 rounded-xl transition-colors opacity-50">
                  <div className="w-10 h-10 rounded-full bg-gray-100 flex items-center justify-center text-gray-400">
                    ?
                  </div>
                  <div className="flex-1">
                    <div className="font-bold text-sm text-gray-400 italic">Cupo Disponible</div>
                  </div>
                  <button type="button" className="text-xs font-bold text-emerald-600 hover:underline">Invitar</button>
                </div>
              ))}
            </div>
          </div>

          <div className="flex gap-3 pt-4 border-t border-gray-100">
            {onCancelBooking && !isJogoCreated && (
              <button 
                type="button"
                onClick={() => onCancelBooking(match)}
                className="flex-1 py-3 rounded-xl font-bold text-white bg-red-600 hover:bg-red-700 transition-colors cursor-pointer shadow-sm shadow-red-600/20"
              >
                Cancelar reserva
              </button>
            )}
            <button type="button" 
              onClick={() => {
                if (onEdit) onEdit();
              }}
              className="flex-1 py-3 rounded-xl font-bold text-white bg-slate-900 hover:bg-slate-800 transition-colors"
            >
              Editar Reserva
            </button>
          </div>
        </div>
      </motion.div>
    </div>
  );
};

const CreateUserModal = ({ isOpen, onClose, onCreate }: { isOpen: boolean, onClose: () => void, onCreate: (user: any) => Promise<any> | void }) => {
  const [formData, setFormData] = useState({
    name: '',
    phone: '',
    email: '',
    gender: '',
    city: '',
    category: 'jugador',
    status: 'activo',
    acquisitionChannel: '',
    notes: ''
  });
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  if (!isOpen) return null;

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (isSubmitting) return;
    setError(null);
    try {
      setIsSubmitting(true);
      await onCreate({
        name: formData.name.trim(),
        phone: formData.phone.trim(),
        email: formData.email.trim(),
        gender: formData.gender,
        address: formData.city.trim(),
        city: formData.city.trim(),
        category: formData.category,
        status: formData.status,
        acquisitionChannel: formData.acquisitionChannel || 'WhatsApp',
        notes: formData.notes.trim()
      });
      onClose();
    } catch (err: any) {
      setError(err?.message || 'Error al registrar el usuario.');
    } finally {
      setIsSubmitting(false);
    }
  };

  return (
    <div 
      className="fixed inset-0 z-[70] flex items-center justify-center bg-black/50 backdrop-blur-sm p-4 pointer-events-auto"
      onClick={(e) => {
        e.preventDefault();
        e.stopPropagation();
        onClose();
      }}
    >
      <motion.div 
        initial={{ opacity: 0, scale: 0.95 }}
        animate={{ opacity: 1, scale: 1 }}
        onClick={(e) => e.stopPropagation()}
        className="bg-white w-full max-w-lg rounded-2xl p-6 shadow-2xl max-h-[90vh] overflow-y-auto pointer-events-auto"
      >
        <div className="flex justify-between items-center mb-4">
          <div>
            <h2 className="text-xl font-bold text-gray-900">Nuevo Usuario</h2>
            <p className="text-xs text-gray-500">Alta de cliente según contrato canónico de producción</p>
          </div>
          <button 
            type="button" 
            onClick={(e) => {
              e.preventDefault();
              e.stopPropagation();
              onClose();
            }}
            className="text-gray-400 hover:text-gray-600 p-1 cursor-pointer"
          >
            <X size={20} />
          </button>
        </div>
        <form onSubmit={handleSubmit} className="space-y-3.5">
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label className="block text-xs font-bold text-gray-700 mb-1">Nombre y Apellido *</label>
              <input 
                required 
                type="text" 
                placeholder="Ej: Facundo Aguirre"
                value={formData.name}
                onChange={e => setFormData({...formData, name: e.target.value})}
                className="w-full p-2.5 text-sm bg-gray-50 border border-gray-200 rounded-xl outline-none focus:ring-2 focus:ring-emerald-500" 
              />
            </div>
            <div>
              <label className="block text-xs font-bold text-gray-700 mb-1">Teléfono *</label>
              <input 
                required 
                type="tel" 
                placeholder="Ej: +54 9 11 1234-5678"
                value={formData.phone}
                onChange={e => setFormData({...formData, phone: e.target.value})}
                className="w-full p-2.5 text-sm bg-gray-50 border border-gray-200 rounded-xl outline-none focus:ring-2 focus:ring-emerald-500" 
              />
            </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label className="block text-xs font-bold text-gray-700 mb-1">Email <span className="text-gray-400 font-normal">(Opcional)</span></label>
              <input 
                type="email" 
                placeholder="jugador@ejemplo.com"
                value={formData.email}
                onChange={e => setFormData({...formData, email: e.target.value})}
                className="w-full p-2.5 text-sm bg-gray-50 border border-gray-200 rounded-xl outline-none focus:ring-2 focus:ring-emerald-500" 
              />
            </div>
            <div>
              <label className="block text-xs font-bold text-gray-700 mb-1">Ciudad / Localidad</label>
              <input 
                type="text" 
                placeholder="Ej: CABA / Palermo"
                value={formData.city}
                onChange={e => setFormData({...formData, city: e.target.value})}
                className="w-full p-2.5 text-sm bg-gray-50 border border-gray-200 rounded-xl outline-none focus:ring-2 focus:ring-emerald-500" 
              />
            </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label className="block text-xs font-bold text-gray-700 mb-1">Género</label>
              <select 
                value={formData.gender} 
                onChange={e => setFormData({...formData, gender: e.target.value})}
                className="w-full p-2.5 text-sm bg-gray-50 border border-gray-200 rounded-xl outline-none focus:ring-2 focus:ring-emerald-500 font-medium"
              >
                <option value="">Seleccionar género...</option>
                <option value="masculino">Masculino</option>
                <option value="femenino">Femenino</option>
                <option value="mixto">Mixto</option>
                <option value="otro">Otro</option>
              </select>
            </div>
            <div>
              <label className="block text-xs font-bold text-gray-700 mb-1">Canal de Adquisición *</label>
              <select 
                required
                value={formData.acquisitionChannel} 
                onChange={e => setFormData({...formData, acquisitionChannel: e.target.value})}
                className="w-full p-2.5 text-sm bg-gray-50 border border-gray-200 rounded-xl outline-none focus:ring-2 focus:ring-emerald-500 font-medium"
              >
                <option value="">Seleccionar canal...</option>
                <option value="WhatsApp">WhatsApp</option>
                <option value="Referido">Referido</option>
                <option value="Ig">Instagram (Ig)</option>
                <option value="Fb">Facebook (Fb)</option>
                <option value="Tiktok">TikTok</option>
                <option value="inbound">Inbound</option>
                <option value="outbound">Outbound</option>
                <option value="Evento">Evento</option>
                <option value="Cliente">Cliente Presencial</option>
              </select>
            </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label className="block text-xs font-bold text-gray-700 mb-1">Categoría</label>
              <select 
                value={formData.category} 
                onChange={e => setFormData({...formData, category: e.target.value})}
                className="w-full p-2.5 text-sm bg-gray-50 border border-gray-200 rounded-xl outline-none focus:ring-2 focus:ring-emerald-500 font-medium"
              >
                <option value="jugador">Jugador</option>
                <option value="capitán">Capitán</option>
              </select>
            </div>
            <div>
              <label className="block text-xs font-bold text-gray-700 mb-1">Estado de Negocio</label>
              <select 
                value={formData.status} 
                onChange={e => setFormData({...formData, status: e.target.value})}
                className="w-full p-2.5 text-sm bg-gray-50 border border-gray-200 rounded-xl outline-none focus:ring-2 focus:ring-emerald-500 font-medium"
              >
                <option value="activo">Activo</option>
                <option value="nuevo">Nuevo</option>
                <option value="frecuente">Frecuente</option>
                <option value="inactivo">Inactivo</option>
              </select>
            </div>
          </div>

          <div>
            <label className="block text-xs font-bold text-gray-700 mb-1">Notas u Observaciones</label>
            <textarea 
              rows={2}
              placeholder="Preferencias de horario, observaciones..."
              value={formData.notes}
              onChange={e => setFormData({...formData, notes: e.target.value})}
              className="w-full p-2.5 text-sm bg-gray-50 border border-gray-200 rounded-xl outline-none focus:ring-2 focus:ring-emerald-500"
            />
          </div>

          {error && (
            <div className="p-2.5 rounded-xl bg-red-50 border border-red-200 text-red-700 text-xs font-medium">
              {error}
            </div>
          )}

          <button 
            type="submit" 
            disabled={isSubmitting || !formData.name || !formData.phone}
            className="w-full bg-emerald-600 text-white py-3 rounded-xl font-bold hover:bg-emerald-700 active:scale-[0.99] transition-all disabled:opacity-50 cursor-pointer shadow-md shadow-emerald-900/10 mt-2"
          >
            {isSubmitting ? 'Guardando...' : 'Guardar y Registrar Usuario'}
          </button>
        </form>
      </motion.div>
    </div>
  );
};

// --- Views ---

interface ExposureBadgeData {
  id: string;
  label: string;
  value: number;
  formatted: string;
  change: string;
  isPositive: boolean;
  unit: string;
}

interface ExposureStatsResponse {
  period: string;
  label: string;
  badges: {
    impresiones: ExposureBadgeData;
    visitas: ExposureBadgeData;
    clic_reservas: ExposureBadgeData;
    reservas: ExposureBadgeData;
  };
  bookingModes?: {
    clasico: { id: string; label: string; percentage: number; colorHex: string; count: number };
    falta_gente: { id: string; label: string; percentage: number; colorHex: string; count: number };
    desafio: { id: string; label: string; percentage: number; colorHex: string; count: number };
  };
  chartData: Array<{
    date: string;
    displayLabel: string;
    impresiones: number;
    visitas: number;
    clic_reservas: number;
    reservas: number;
  }>;
  demographicsSex: {
    men: { percentage: number; label: string; count: number };
    women: { percentage: number; label: string; count: number };
  };
  ageBrackets: Array<{
    bracket: string;
    totalPct: number;
    menPct: number;
    womenPct: number;
  }>;
  daysActivity: Array<{
    id: string;
    name: string;
    short: string;
    peakTime: string;
    peakOccupancy: number;
    hours: Array<{ hour: string; level: number }>;
  }>;
}

const ExposureStatsModal = ({ 
  isOpen, 
  onClose,
  isDarkMode 
}: { 
  isOpen: boolean; 
  onClose: () => void;
  isDarkMode?: boolean;
}) => {
  const { activeComplex } = useFirebase();
  const [period, setPeriod] = useState<'hoy' | '7d' | '14d' | '30d' | '60d' | '90d'>('30d');
  const [activeMetric, setActiveMetric] = useState<'impresiones' | 'visitas' | 'clic_reservas' | 'reservas'>('impresiones');
  const [selectedDayId, setSelectedDayId] = useState<string>('ju');
  const [data, setData] = useState<ExposureStatsResponse | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [showModesBubble, setShowModesBubble] = useState(false);
  const [activeAgeBracket, setActiveAgeBracket] = useState<string | null>(null);

  // Compute exposure stats client-side whenever period changes
  useEffect(() => {
    if (!isOpen) return;
    setIsLoading(true);

    let factor = 1.0;
    if (period === 'hoy') factor = 0.035;
    else if (period === '7d') factor = 0.24;
    else if (period === '14d') factor = 0.48;
    else if (period === '30d') factor = 1.0;
    else if (period === '60d') factor = 1.95;
    else if (period === '90d') factor = 2.85;

    const baseCount = 28;
    const baseImpressions = Math.round(baseCount * 20 * factor);
    const baseVisits = Math.round(baseCount * 8 * factor);
    const baseClicks = Math.round(baseCount * 3 * factor);
    const baseReservations = baseCount;

    const badges = {
      impresiones: {
        id: 'impresiones' as const,
        label: 'Impresiones',
        value: baseImpressions,
        formatted: baseImpressions.toLocaleString(),
        change: '+14.2%',
        isPositive: true,
        unit: 'vistas'
      },
      visitas: {
        id: 'visitas' as const,
        label: 'Visitas',
        value: baseVisits,
        formatted: baseVisits.toLocaleString(),
        change: '+8.6%',
        isPositive: true,
        unit: 'visitas al perfil'
      },
      clic_reservas: {
        id: 'clic_reservas' as const,
        label: 'Clic en reservas',
        value: baseClicks,
        formatted: baseClicks.toLocaleString(),
        change: '+12.4%',
        isPositive: true,
        unit: 'clics'
      },
      reservas: {
        id: 'reservas' as const,
        label: 'Reservas',
        value: baseReservations,
        formatted: baseReservations.toLocaleString(),
        change: '+18.1%',
        isPositive: true,
        unit: 'turnos confirmados'
      }
    };

    const bookingModes = {
      clasico: { id: 'clasico', label: 'Clásico', percentage: 54, colorHex: '#062EFC', count: Math.round(baseReservations * 0.54) },
      falta_gente: { id: 'falta_gente', label: 'Falta gente', percentage: 31, colorHex: '#129D44', count: Math.round(baseReservations * 0.31) },
      desafio: { id: 'desafio', label: 'Desafío', percentage: 15, colorHex: '#8B5CF6', count: Math.round(baseReservations * 0.15) }
    };

    const daysCount = period === 'hoy' ? 1 : period === '7d' ? 7 : period === '14d' ? 14 : period === '30d' ? 30 : period === '60d' ? 60 : 90;
    const chartData: any[] = [];
    const todayYmd = getTodayYmdInTimeZone(resolveTemporalTimeZone(activeComplex));

    if (period === 'hoy') {
      for (let h = 8; h <= 23; h++) {
        const isPeak = h >= 18 && h <= 22;
        const peakMultiplier = isPeak ? 2.8 : h >= 14 ? 1.5 : 0.7;
        chartData.push({
          date: `${h.toString().padStart(2, '0')}:00`,
          displayLabel: `${h.toString().padStart(2, '0')}:00`,
          impresiones: Math.round((baseImpressions / 16) * peakMultiplier),
          visitas: Math.round((baseVisits / 16) * peakMultiplier),
          clic_reservas: Math.round((baseClicks / 16) * peakMultiplier),
          reservas: Math.round((baseReservations / 16) * peakMultiplier)
        });
      }
    } else {
      for (let i = daysCount - 1; i >= 0; i--) {
        const ymd = addDaysToYmd(todayYmd, -i);
        const dow = getWeekdayIndexFromYmd(ymd);
        const parts = parseYmdParts(ymd)!;
        const isWeekend = dow === 0 || dow === 5 || dow === 6;
        const dayFactor = isWeekend ? 1.4 : 0.9;
        chartData.push({
          date: ymd,
          displayLabel: `${parts.day}/${parts.month}`,
          impresiones: Math.round((baseImpressions / daysCount) * dayFactor),
          visitas: Math.round((baseVisits / daysCount) * dayFactor),
          clic_reservas: Math.round((baseClicks / daysCount) * dayFactor),
          reservas: Math.round((baseReservations / daysCount) * dayFactor)
        });
      }
    }

    const demographicsSex = {
      men: { percentage: 78, label: 'Masculino', count: Math.round(baseReservations * 0.78) },
      women: { percentage: 22, label: 'Femenino', count: Math.round(baseReservations * 0.22) }
    };

    const ageBrackets = [
      { bracket: '18-24', totalPct: 28, menPct: 22, womenPct: 6 },
      { bracket: '25-34', totalPct: 46, menPct: 36, womenPct: 10 },
      { bracket: '35-44', totalPct: 18, menPct: 14, womenPct: 4 },
      { bracket: '45+', totalPct: 8, menPct: 6, womenPct: 2 }
    ];

    const daysActivity = [
      { id: 'lu', name: 'Lunes', short: 'Lu', peakTime: '19:00 - 22:00 hs', peakOccupancy: 82, hours: [{ hour: '18:00', level: 60 }, { hour: '19:00', level: 82 }, { hour: '20:00', level: 80 }, { hour: '21:00', level: 75 }, { hour: '22:00', level: 50 }] },
      { id: 'ma', name: 'Martes', short: 'Ma', peakTime: '19:00 - 22:00 hs', peakOccupancy: 86, hours: [{ hour: '18:00', level: 65 }, { hour: '19:00', level: 86 }, { hour: '20:00', level: 84 }, { hour: '21:00', level: 78 }, { hour: '22:00', level: 55 }] },
      { id: 'mi', name: 'Miércoles', short: 'Mi', peakTime: '20:00 - 23:00 hs', peakOccupancy: 91, hours: [{ hour: '18:00', level: 70 }, { hour: '19:00', level: 88 }, { hour: '20:00', level: 91 }, { hour: '21:00', level: 85 }, { hour: '22:00', level: 60 }] },
      { id: 'ju', name: 'Jueves', short: 'Ju', peakTime: '20:00 - 23:00 hs', peakOccupancy: 94, hours: [{ hour: '18:00', level: 75 }, { hour: '19:00', level: 90 }, { hour: '20:00', level: 94 }, { hour: '21:00', level: 88 }, { hour: '22:00', level: 65 }] },
      { id: 'vi', name: 'Viernes', short: 'Vi', peakTime: '18:00 - 23:00 hs', peakOccupancy: 98, hours: [{ hour: '18:00', level: 85 }, { hour: '19:00', level: 96 }, { hour: '20:00', level: 98 }, { hour: '21:00', level: 95 }, { hour: '22:00', level: 80 }] },
      { id: 'sa', name: 'Sábado', short: 'Sa', peakTime: '16:00 - 21:00 hs', peakOccupancy: 89, hours: [{ hour: '16:00', level: 80 }, { hour: '17:00', level: 85 }, { hour: '18:00', level: 89 }, { hour: '19:00', level: 87 }, { hour: '20:00', level: 75 }] },
      { id: 'do', name: 'Domingo', short: 'Do', peakTime: '17:00 - 21:00 hs', peakOccupancy: 74, hours: [{ hour: '16:00', level: 60 }, { hour: '17:00', level: 72 }, { hour: '18:00', level: 74 }, { hour: '19:00', level: 70 }, { hour: '20:00', level: 55 }] }
    ];

    const periodLabelMap: Record<string, string> = {
      'hoy': 'Hoy',
      '7d': 'Últimos 7 días',
      '14d': 'Últimos 14 días',
      '30d': 'Últimos 30 días',
      '60d': 'Últimos 60 días',
      '90d': 'Últimos 90 días'
    };

    setData({
      period,
      label: periodLabelMap[period] || 'Últimos 30 días',
      badges,
      bookingModes,
      chartData,
      demographicsSex,
      ageBrackets,
      daysActivity
    });
    setIsLoading(false);
  }, [period, isOpen, activeComplex]);

  if (!isOpen) return null;

  const currentBadge = data?.badges?.[activeMetric];
  const activeDayData = data?.daysActivity?.find(d => d.id === selectedDayId) || data?.daysActivity?.[4] || {
    id: 'ju',
    name: 'Jueves',
    short: 'Ju',
    peakTime: '20:00 - 23:00 hs',
    peakOccupancy: 94,
    hours: []
  };

  const metricColors: Record<string, { stroke: string; fill: string; gradientStart: string; gradientEnd: string; text: string; bg: string }> = {
    impresiones: {
      stroke: '#10B981',
      fill: 'rgba(16, 185, 129, 0.18)',
      gradientStart: '#10B981',
      gradientEnd: '#34D399',
      text: 'text-emerald-600 dark:text-emerald-400',
      bg: 'bg-emerald-50 dark:bg-emerald-950/30'
    },
    visitas: {
      stroke: '#062EFC',
      fill: 'rgba(6, 46, 252, 0.18)',
      gradientStart: '#062EFC',
      gradientEnd: '#5C78FF',
      text: 'text-[#062EFC] dark:text-[#6680FF]',
      bg: 'bg-[#062EFC]/10 dark:bg-[#062EFC]/20'
    },
    clic_reservas: {
      stroke: '#F59E0B',
      fill: 'rgba(245, 158, 11, 0.18)',
      gradientStart: '#F59E0B',
      gradientEnd: '#FBBF24',
      text: 'text-amber-600 dark:text-amber-400',
      bg: 'bg-amber-50 dark:bg-amber-950/30'
    },
    reservas: {
      stroke: '#8B5CF6',
      fill: 'rgba(139, 92, 246, 0.18)',
      gradientStart: '#8B5CF6',
      gradientEnd: '#A78BFA',
      text: 'text-purple-600 dark:text-purple-400',
      bg: 'bg-purple-50 dark:bg-purple-950/30'
    }
  };

  const currentTheme = metricColors[activeMetric];

  // Badges list definition
  const badgeItems = [
    { 
      id: 'impresiones' as const, 
      label: 'Impresiones', 
      icon: Eye, 
      badge: data?.badges?.impresiones 
    },
    { 
      id: 'visitas' as const, 
      label: 'Visitas', 
      icon: Users, 
      badge: data?.badges?.visitas 
    },
    { 
      id: 'clic_reservas' as const, 
      label: 'Clic en reservas', 
      icon: MousePointer, 
      badge: data?.badges?.clic_reservas 
    },
    { 
      id: 'reservas' as const, 
      label: 'Reservas', 
      icon: CalendarCheck, 
      badge: data?.badges?.reservas 
    }
  ];

  // Days list definition for activity selector (Do, Lu, Ma, Mi, Ju, Vi, Sa, Do)
  const dayTabs = [
    { id: 'do', label: 'Do' },
    { id: 'lu', label: 'Lu' },
    { id: 'ma', label: 'Ma' },
    { id: 'mi', label: 'Mi' },
    { id: 'ju', label: 'Ju' },
    { id: 'vi', label: 'Vi' },
    { id: 'sa', label: 'Sa' }
  ];

  const modesData = {
    clasico: { 
      label: 'Clásico', 
      percentage: data?.bookingModes?.clasico?.percentage ?? 54, 
      count: data?.bookingModes?.clasico?.count ?? 41,
      bgClass: 'bg-[#062EFC]', 
      textClass: 'text-[#062EFC] dark:text-[#6680FF]',
      borderClass: 'border-[#062EFC]',
      dotClass: 'bg-[#062EFC]'
    },
    falta_gente: { 
      label: 'Falta gente', 
      percentage: data?.bookingModes?.falta_gente?.percentage ?? 31, 
      count: data?.bookingModes?.falta_gente?.count ?? 23,
      bgClass: 'bg-[#129D44]', 
      textClass: 'text-[#129D44]',
      borderClass: 'border-[#129D44]',
      dotClass: 'bg-[#129D44]'
    },
    desafio: { 
      label: 'Desafío', 
      percentage: data?.bookingModes?.desafio?.percentage ?? 15, 
      count: data?.bookingModes?.desafio?.count ?? 11,
      bgClass: 'bg-purple-600 dark:bg-purple-500', 
      textClass: 'text-purple-600 dark:text-purple-400',
      borderClass: 'border-purple-500',
      dotClass: 'bg-purple-600'
    }
  };

  const formatDisplayDate = (label: string) => {
    if (!label) return '';
    if (label.includes(':')) return `${label} hs`;
    if (label.includes('/')) {
      const parts = label.split('/');
      const d = parseInt(parts[0], 10);
      const m = parseInt(parts[1], 10);
      const months = ['ene', 'feb', 'mar', 'abr', 'may', 'jun', 'jul', 'agos', 'sep', 'oct', 'nov', 'dic'];
      return `${d} ${months[(m - 1 + 12) % 12] || ''}`;
    }
    return label;
  };

  return (
    <div 
      className="fixed inset-0 z-[60] flex items-center justify-center bg-black/60 backdrop-blur-sm p-2 sm:p-4 overflow-y-auto"
      onClick={(e) => {
        e.preventDefault();
        e.stopPropagation();
        onClose();
      }}
    >
      <motion.div 
        initial={{ opacity: 0, scale: 0.95, y: 15 }}
        animate={{ opacity: 1, scale: 1, y: 0 }}
        exit={{ opacity: 0, scale: 0.95, y: 15 }}
        transition={{ duration: 0.2 }}
        onClick={(e) => {
          e.stopPropagation();
        }}
        className="bg-white dark:bg-slate-900 w-full max-w-3xl rounded-3xl overflow-hidden shadow-2xl border border-slate-100 dark:border-slate-800 flex flex-col max-h-[92vh] my-auto"
      >
        {/* Top Header: Title, Period selector & Close */}
        <div className="px-4 py-3.5 sm:px-6 sm:py-4 border-b border-slate-100 dark:border-slate-800 flex items-center justify-between gap-3 sticky top-0 bg-white/95 dark:bg-slate-900/95 backdrop-blur z-20">
          <div className="flex items-center gap-2.5">
            <div className="w-9 h-9 rounded-xl bg-emerald-500/10 text-emerald-600 dark:text-emerald-400 flex items-center justify-center font-bold">
              <TrendingUp size={20} />
            </div>
            <div>
              <h2 className="text-xl sm:text-2xl font-black tracking-tight text-slate-900 dark:text-white">
                Estadísticas
              </h2>
            </div>
          </div>

          <div className="flex items-center gap-3">
            {/* Minimal Period Selector: "30 días ▾" */}
            <div className="relative inline-flex items-center group cursor-pointer">
              <select
                id="exposure-period-select"
                aria-label="Seleccionar periodo"
                value={period}
                onChange={(e) => setPeriod(e.target.value as any)}
                className="appearance-none bg-transparent hover:text-emerald-600 dark:hover:text-emerald-400 text-slate-800 dark:text-slate-200 font-bold text-sm sm:text-base pr-5 py-1 outline-none cursor-pointer border-none transition-colors"
              >
                <option value="hoy">Hoy</option>
                <option value="7d">7 días</option>
                <option value="14d">14 días</option>
                <option value="30d">30 días</option>
                <option value="60d">60 días</option>
                <option value="90d">90 días</option>
              </select>
              <ChevronDown size={16} className="absolute right-0 pointer-events-none text-slate-500 group-hover:text-emerald-600 dark:group-hover:text-emerald-400 transition-colors" />
            </div>

            <button 
              type="button" 
              onClick={(e) => {
                e.preventDefault();
                e.stopPropagation();
                onClose();
              }}
              className="p-1.5 text-slate-400 hover:text-slate-600 dark:hover:text-white hover:bg-slate-100 dark:hover:bg-slate-800 rounded-full transition-colors cursor-pointer"
              aria-label="Cerrar"
            >
              <X size={19} />
            </button>
          </div>
        </div>

        {/* Scrollable Body without unnecessary gaps */}
        <div className="p-3.5 sm:p-5 overflow-y-auto space-y-3.5 flex-1">
          {/* Booking Modes Bar (Clásico: Azul, Falta gente: Verde Jogo, Desafío: Violeta) */}
          <div className="space-y-1.5 pt-1">
            <div className="flex items-center justify-between">
              <span className="text-xs sm:text-sm font-bold text-slate-900 dark:text-white">
                Modos de reserva
              </span>
            </div>

            {/* Segmented Bar - Non-interactive without popover */}
            <div className="w-full h-6 sm:h-7 rounded-xl overflow-hidden flex bg-slate-100 dark:bg-slate-800 p-0.5 border border-slate-200 dark:border-slate-700 select-none">
              {/* Clásico - Azul */}
              <div 
                style={{ width: `${modesData.clasico.percentage}%` }}
                className={`${modesData.clasico.bgClass} h-full rounded-l-lg flex items-center justify-center px-1.5 text-white font-bold text-[11px]`}
              >
                <span className="truncate">{modesData.clasico.percentage}%</span>
              </div>

              {/* Falta gente - Verde Jogo */}
              <div 
                style={{ width: `${modesData.falta_gente.percentage}%` }}
                className={`${modesData.falta_gente.bgClass} h-full flex items-center justify-center px-1.5 text-white font-bold text-[11px]`}
              >
                <span className="truncate">{modesData.falta_gente.percentage}%</span>
              </div>

              {/* Desafío - Violeta */}
              <div 
                style={{ width: `${modesData.desafio.percentage}%` }}
                className={`${modesData.desafio.bgClass} h-full rounded-r-lg flex items-center justify-center px-1.5 text-white font-bold text-[11px]`}
              >
                <span className="truncate">{modesData.desafio.percentage}%</span>
              </div>
            </div>

            {/* Legend with total person counts next to each mode */}
            <div className="flex items-center justify-between text-[11px] pt-0.5 px-0.5">
              <div className="flex items-center gap-1.5">
                <span className="w-2 h-2 rounded-full bg-[#062EFC]"></span>
                <span className="font-semibold text-slate-700 dark:text-slate-300">
                  Clásico <strong className="text-slate-900 dark:text-white">{modesData.clasico.count}</strong>
                </span>
              </div>
              <div className="flex items-center gap-1.5">
                <span className="w-2 h-2 rounded-full bg-[#129D44]"></span>
                <span className="font-semibold text-slate-700 dark:text-slate-300">
                  Falta gente <strong className="text-slate-900 dark:text-white">{modesData.falta_gente.count}</strong>
                </span>
              </div>
              <div className="flex items-center gap-1.5">
                <span className="w-2 h-2 rounded-full bg-purple-600 dark:bg-purple-500"></span>
                <span className="font-semibold text-slate-700 dark:text-slate-300">
                  Desafío <strong className="text-slate-900 dark:text-white">{modesData.desafio.count}</strong>
                </span>
              </div>
            </div>
          </div>

          {/* Slidable / Scrollable Metric Badges */}
          <div>
            <div className="text-xs font-bold text-slate-400 dark:text-slate-500 tracking-wider uppercase mb-1.5">
              Métricas de rendimiento
            </div>
            <div className="flex gap-2 overflow-x-auto no-scrollbar pb-0.5 pt-0.5 -mx-0.5 px-0.5 snap-x">
              {badgeItems.map((item) => {
                const isSelected = activeMetric === item.id;
                const IconComponent = item.icon;
                const theme = metricColors[item.id];
                const badgeData = item.badge;

                return (
                  <button
                    type="button"
                    key={`exposure-badge-${item.id}`}
                    onClick={() => setActiveMetric(item.id)}
                    className={cn(
                      "flex-shrink-0 min-w-[140px] sm:min-w-[160px] p-3 rounded-2xl border text-left transition-all duration-200 cursor-pointer snap-start select-none",
                      isSelected 
                        ? "bg-slate-900 text-white dark:bg-emerald-600 dark:text-white border-transparent shadow-md shadow-slate-900/20 dark:shadow-emerald-900/30 scale-[1.01]" 
                        : "bg-slate-50 dark:bg-slate-800/60 text-slate-700 dark:text-slate-200 border-slate-200/80 dark:border-slate-700/60 hover:bg-slate-100 dark:hover:bg-slate-800"
                    )}
                  >
                    <div className="flex items-center justify-between mb-1.5">
                      <div className={cn(
                        "w-6 h-6 rounded-lg flex items-center justify-center",
                        isSelected ? "bg-white/20 text-white" : `${theme.bg} ${theme.text}`
                      )}>
                        <IconComponent size={14} />
                      </div>
                      {badgeData?.change && (
                        <span className={cn(
                          "text-[10px] font-bold px-1.5 py-0.5 rounded-md",
                          isSelected 
                            ? "bg-emerald-400/25 text-emerald-300" 
                            : "bg-emerald-100 dark:bg-emerald-950/60 text-emerald-700 dark:text-emerald-400"
                        )}>
                          {badgeData.change}
                        </span>
                      )}
                    </div>
                    <div className="text-[11px] font-medium opacity-80 mb-0.5 whitespace-nowrap">
                      {item.label}
                    </div>
                    <div className="text-lg sm:text-xl font-black tracking-tight">
                      {isLoading ? '...' : (badgeData?.formatted || '0')}
                    </div>
                  </button>
                );
              })}
            </div>
          </div>

          {/* Interactive Chart with STRAIGHT lines (linear, not curved) without extra headers or backgrounds */}
          <div className="w-full pt-1">
            <div className="w-full h-[180px] sm:h-[210px]">
              {isLoading ? (
                <div className="w-full h-full flex items-center justify-center text-slate-400 text-sm">
                  Cargando gráfico...
                </div>
              ) : (
                <ResponsiveContainer width="100%" height="100%">
                  <AreaChart data={data?.chartData || []} margin={{ top: 6, right: 6, left: -22, bottom: 0 }}>
                    <defs>
                      <linearGradient id={`gradient-${activeMetric}`} x1="0" y1="0" x2="0" y2="1">
                        <stop offset="5%" stopColor={currentTheme.gradientStart} stopOpacity={0.35}/>
                        <stop offset="95%" stopColor={currentTheme.gradientEnd} stopOpacity={0.0}/>
                      </linearGradient>
                    </defs>
                    <CartesianGrid strokeDasharray="3 3" vertical={false} stroke={isDarkMode ? '#334155' : '#e2e8f0'} />
                    <XAxis 
                      dataKey="displayLabel" 
                      axisLine={false} 
                      tickLine={false} 
                      tick={{ fontSize: 10, fill: isDarkMode ? '#94a3b8' : '#64748b' }} 
                      dy={5}
                    />
                    <YAxis 
                      axisLine={false} 
                      tickLine={false} 
                      tick={{ fontSize: 10, fill: isDarkMode ? '#94a3b8' : '#64748b' }}
                      tickFormatter={(val) => val >= 1000 ? `${(val / 1000).toFixed(1)}k` : val}
                    />
                    {/* Minimal Centered Tooltip: Value (n) over Date formatted as "21 agos, 4 jul" */}
                    <Tooltip 
                      cursor={{ stroke: isDarkMode ? '#475569' : '#cbd5e1', strokeWidth: 1.5, strokeDasharray: '3 3' }}
                      content={({ active, payload, label }: any) => {
                        if (active && payload && payload.length) {
                          const val = payload[0].value;
                          return (
                            <div className="bg-slate-900/95 dark:bg-slate-800/95 text-white px-2.5 py-1 rounded-lg shadow-md border border-slate-700/60 flex flex-col items-center justify-center text-center pointer-events-none select-none">
                              <span className="text-xs sm:text-sm font-black leading-tight text-white">
                                {Number(val).toLocaleString()}
                              </span>
                              <span className="text-[10px] text-slate-300 font-medium leading-tight">
                                {formatDisplayDate(label)}
                              </span>
                            </div>
                          );
                        }
                        return null;
                      }}
                    />
                    {/* Linear straight line graph without curves */}
                    <Area 
                      type="linear" 
                      dataKey={activeMetric} 
                      stroke={currentTheme.stroke} 
                      strokeWidth={2.5} 
                      fillOpacity={1} 
                      fill={`url(#gradient-${activeMetric})`} 
                    />
                  </AreaChart>
                </ResponsiveContainer>
              )}
            </div>
          </div>

          {/* Sexo (Hombre y Mujer, cada uno con su barra individual y porcentaje a la derecha) */}
          <div className="space-y-2 pt-1">
            <h3 className="font-bold text-xs sm:text-sm text-slate-900 dark:text-white">
              Sexo
            </h3>

            {/* Hombre */}
            <div className="space-y-1">
              <div className="flex items-center justify-between text-xs font-semibold text-slate-700 dark:text-slate-300">
                <span>Hombre {data?.demographicsSex?.men?.count ? `(${data.demographicsSex.men.count})` : ''}</span>
              </div>
              <div className="flex items-center gap-2.5">
                <div className="flex-1 h-5 sm:h-5.5 rounded-lg bg-slate-100 dark:bg-slate-800 p-0.5 overflow-hidden">
                  <div 
                    style={{ width: `${data?.demographicsSex?.men?.percentage ?? 68}%` }}
                    className="bg-[#062EFC] h-full rounded transition-all duration-500"
                  />
                </div>
                <span className="text-xs font-black text-slate-900 dark:text-white w-12 text-right flex-shrink-0">
                  {data?.demographicsSex?.men?.percentage ?? 68}%
                </span>
              </div>
            </div>

            {/* Mujer */}
            <div className="space-y-1">
              <div className="flex items-center justify-between text-xs font-semibold text-slate-700 dark:text-slate-300">
                <span>Mujer {data?.demographicsSex?.women?.count ? `(${data.demographicsSex.women.count})` : ''}</span>
              </div>
              <div className="flex items-center gap-2.5">
                <div className="flex-1 h-5 sm:h-5.5 rounded-lg bg-slate-100 dark:bg-slate-800 p-0.5 overflow-hidden">
                  <div 
                    style={{ width: `${data?.demographicsSex?.women?.percentage ?? 32}%` }}
                    className="bg-pink-500 h-full rounded transition-all duration-500"
                  />
                </div>
                <span className="text-xs font-black text-slate-900 dark:text-white w-12 text-right flex-shrink-0">
                  {data?.demographicsSex?.women?.percentage ?? 32}%
                </span>
              </div>
            </div>
          </div>

          {/* Rango de Edad */}
          <div className="space-y-2 pt-1">
            <div className="flex items-center justify-between">
              <h3 className="font-bold text-xs sm:text-sm text-slate-900 dark:text-white">
                Rango de edad
              </h3>
              {/* Legend for Age bars */}
              <div className="flex items-center gap-2.5 text-[11px]">
                <div className="flex items-center gap-1">
                  <span className="w-2 h-2 rounded-full bg-[#062EFC]"></span>
                  <span className="text-slate-600 dark:text-slate-300 font-medium">Hombres</span>
                </div>
                <div className="flex items-center gap-1">
                  <span className="w-2 h-2 rounded-full bg-pink-500"></span>
                  <span className="text-slate-600 dark:text-slate-300 font-medium">Mujeres</span>
                </div>
              </div>
            </div>

            {/* Age Brackets List with Percentage to the Right and Floating Tooltip */}
            <div className="space-y-1.5">
              {(data?.ageBrackets || [
                { bracket: '15 a 18', totalPct: 8, menPct: 5.5, womenPct: 2.5 },
                { bracket: '19-25', totalPct: 28, menPct: 19.5, womenPct: 8.5 },
                { bracket: '26-35', totalPct: 38, menPct: 25.5, womenPct: 12.5 },
                { bracket: '36-45', totalPct: 16, menPct: 11.0, womenPct: 5.0 },
                { bracket: '46-55', totalPct: 7, menPct: 4.8, womenPct: 2.2 },
                { bracket: '56+', totalPct: 3, menPct: 2.0, womenPct: 1.0 }
              ]).map((ageRow, aIdx) => {
                const maxPct = 40; // Scale maximum for bar representation
                const barWidth = Math.min(100, (ageRow.totalPct / maxPct) * 100);
                const menFraction = (ageRow.menPct / ageRow.totalPct) * 100;
                const womenFraction = (ageRow.womenPct / ageRow.totalPct) * 100;

                const totalUserBase = (data?.demographicsSex?.men?.count || 82) + (data?.demographicsSex?.women?.count || 38);
                const menCount = Math.round(totalUserBase * (ageRow.menPct / 100));
                const womenCount = Math.round(totalUserBase * (ageRow.womenPct / 100));
                const isSelectedBracket = activeAgeBracket === ageRow.bracket;

                return (
                  <div key={`age-bracket-${ageRow.bracket}-${aIdx}`} className="relative space-y-0.5">
                    {/* Bracket Label */}
                    <div className="text-[11px] font-semibold text-slate-700 dark:text-slate-300">
                      {ageRow.bracket} años
                    </div>

                    {/* Bar + Percentage to the right */}
                    <div className="flex items-center gap-2.5 relative">
                      <div 
                        onClick={() => setActiveAgeBracket(isSelectedBracket ? null : ageRow.bracket)}
                        className="flex-1 h-4 sm:h-4.5 bg-slate-100 dark:bg-slate-700/60 rounded-md p-0.5 overflow-hidden flex items-center cursor-pointer hover:ring-1 hover:ring-emerald-500/50 transition-all select-none relative"
                        title="Presiona para ver desglose por sexo"
                      >
                        <div 
                          style={{ width: `${barWidth}%` }} 
                          className="h-full rounded overflow-hidden flex shadow-xs transition-all duration-500"
                        >
                          {/* Men segment (Azul) */}
                          <div 
                            style={{ width: `${menFraction}%` }} 
                            className="bg-[#062EFC] h-full transition-all"
                          />

                          {/* Women segment (Rosa) */}
                          <div 
                            style={{ width: `${womenFraction}%` }} 
                            className="bg-pink-500 h-full transition-all"
                          />
                        </div>
                      </div>

                      {/* Percentage next to the bar (to the right) */}
                      <span className="text-xs font-black text-slate-900 dark:text-white w-10 text-right flex-shrink-0">
                        {ageRow.totalPct}%
                      </span>

                      {/* Floating tooltip popover matching the chart bubble without altering surroundings */}
                      <AnimatePresence>
                        {isSelectedBracket && (
                          <motion.div
                            initial={{ opacity: 0, y: 4, scale: 0.95 }}
                            animate={{ opacity: 1, y: 0, scale: 1 }}
                            exit={{ opacity: 0, y: 4, scale: 0.95 }}
                            transition={{ duration: 0.12 }}
                            className="absolute -top-7 left-1/3 -translate-x-1/2 bg-slate-900/95 dark:bg-slate-800/95 text-white px-2.5 py-0.5 rounded-lg shadow-md border border-slate-700/60 flex items-center gap-2 text-[10px] whitespace-nowrap z-50 pointer-events-none select-none"
                          >
                            <span className="text-[#6680FF] font-bold">Hombres: {menCount} ({ageRow.menPct}%)</span>
                            <span className="text-slate-500">•</span>
                            <span className="text-pink-400 font-bold">Mujeres: {womenCount} ({ageRow.womenPct}%)</span>
                          </motion.div>
                        )}
                      </AnimatePresence>
                    </div>
                  </div>
                );
              })}
            </div>
          </div>

          {/* Momento con más actividad - Clean without background container */}
          <div className="space-y-2.5 pt-1">
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-1.5">
              <div>
                <h3 className="font-bold text-xs sm:text-sm text-slate-900 dark:text-white">
                  Momento con más actividad
                </h3>
                <div className="text-[11px] text-slate-500 dark:text-slate-400">
                  Selecciona el día para ver la afluencia y horario pico
                </div>
              </div>

              {/* Day of Week Selector: Do, Lu, Ma, Mi, Ju, Vi, Sa */}
              <div className="flex items-center gap-1 overflow-x-auto no-scrollbar py-0.5">
                {dayTabs.map((day, dIdx) => {
                  const isDaySelected = selectedDayId === day.id;
                  return (
                    <button
                      type="button"
                      key={`activity-day-${day.id}-${dIdx}`}
                      onClick={() => setSelectedDayId(day.id)}
                      className={cn(
                        "w-7 h-7 sm:w-8 sm:h-8 rounded-lg font-bold text-xs flex items-center justify-center transition-all cursor-pointer select-none",
                        isDaySelected
                          ? "bg-[#129D44] text-white shadow-xs scale-105"
                          : "bg-slate-100 dark:bg-slate-700/70 text-slate-600 dark:text-slate-300 hover:bg-slate-200 dark:hover:bg-slate-600"
                      )}
                    >
                      {day.label}
                    </button>
                  );
                })}
              </div>
            </div>

            {/* Peak Moment Highlight Card */}
            <div className="bg-emerald-50/80 dark:bg-emerald-950/30 border border-emerald-200/80 dark:border-emerald-800/60 rounded-xl p-2.5 sm:p-3 flex items-center justify-between">
              <div className="flex items-center gap-2.5">
                <div className="w-7 h-7 rounded-lg bg-emerald-500 text-white flex items-center justify-center flex-shrink-0 font-bold">
                  <Sparkles size={14} />
                </div>
                <div>
                  <div className="text-[11px] font-semibold text-emerald-800 dark:text-emerald-300">
                    Horario pico en {activeDayData.name}
                  </div>
                  <div className="text-xs sm:text-sm font-black text-emerald-950 dark:text-emerald-100">
                    {activeDayData.peakTime}
                  </div>
                </div>
              </div>
              <div className="text-right">
                <span className="text-[10px] font-medium text-emerald-700 dark:text-emerald-400">Ocupación pico</span>
                <div className="text-sm sm:text-base font-black text-emerald-600 dark:text-emerald-400">
                  {activeDayData.peakOccupancy}%
                </div>
              </div>
            </div>

            {/* Hourly Activity Visualizer (08:00 to 23:00) */}
            <div>
              <div className="text-[11px] font-bold text-slate-400 dark:text-slate-500 uppercase tracking-wider mb-1">
                Nivel de actividad (08:00 a 23:00 hs)
              </div>
              <div className="grid grid-cols-8 sm:grid-cols-16 gap-1 pt-1">
                {activeDayData.hours.map((hSlot, hIdx) => {
                  const isHigh = hSlot.level >= 80;
                  const isMedium = hSlot.level >= 50 && hSlot.level < 80;

                  return (
                    <div 
                      key={`hour-slot-${activeDayData.id}-${hSlot.hour}-${hIdx}`}
                      className="flex flex-col items-center gap-0.5 group relative cursor-pointer"
                    >
                      {/* Bar Container */}
                      <div className="w-full h-14 sm:h-16 bg-slate-100 dark:bg-slate-700/50 rounded-md p-0.5 flex flex-col justify-end overflow-hidden">
                        <div 
                          style={{ height: `${hSlot.level}%` }}
                          className={cn(
                            "w-full rounded transition-all duration-300",
                            isHigh 
                              ? "bg-[#129D44] dark:bg-emerald-500 shadow-xs" 
                              : isMedium 
                                ? "bg-emerald-400/80 dark:bg-emerald-600/80" 
                                : "bg-slate-300 dark:bg-slate-600"
                          )}
                        />
                      </div>
                      
                      {/* Hour Label */}
                      <span className="text-[9px] sm:text-[10px] font-semibold text-slate-500 dark:text-slate-400 group-hover:text-emerald-600 transition-colors">
                        {hSlot.hour.split(':')[0]}
                      </span>

                      {/* Tooltip on hover */}
                      <div className="absolute -top-7 left-1/2 -translate-x-1/2 hidden group-hover:flex bg-slate-900 text-white text-[10px] font-bold px-1.5 py-0.5 rounded-md whitespace-nowrap z-30 shadow-md pointer-events-none">
                        {hSlot.hour}: {hSlot.level}%
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          </div>
        </div>

        {/* Footer Actions */}
        <div className="p-3 sm:p-4 border-t border-slate-100 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-900/70 flex items-center justify-end gap-3">
          <button
            type="button"
            onClick={(e) => {
              e.preventDefault();
              e.stopPropagation();
              onClose();
            }}
            className="px-4 py-2 bg-slate-900 hover:bg-slate-800 dark:bg-emerald-600 dark:hover:bg-emerald-500 text-white font-bold text-xs sm:text-sm rounded-xl transition-all cursor-pointer active:scale-95 shadow-sm"
          >
            Cerrar
          </button>
        </div>
      </motion.div>
    </div>
  );
};

const RetentionStats = ({
  onClose,
  complexId = '',
  complexDoc,
}: {
  onClose: () => void;
  complexId?: string;
  complexDoc?: any;
}) => {
  const venueCtx = complexDoc ?? (complexId ? getCachedVenueProfile(complexId) : undefined);

  const {
    directoryDocs,
    isLoading: isDirectoryLoading,
    isPartial: isDirectoryPartial,
    error: retentionError,
    retry: retryDirectory,
  } = useCohortDirectory({
    complexId,
    complexDoc: venueCtx,
    enabled: Boolean(complexId),
  });

  const cohorts = useMemo(() => {
    return computeRetentionCohortsFromDirectory(directoryDocs, venueCtx);
  }, [directoryDocs, venueCtx]);

  return (
    <div 
      className="fixed inset-0 z-[60] flex items-center justify-center bg-black/50 backdrop-blur-sm p-4"
      onClick={(e) => {
        e.preventDefault();
        e.stopPropagation();
        onClose();
      }}
    >
      <motion.div 
        initial={{ opacity: 0, scale: 0.95 }}
        animate={{ opacity: 1, scale: 1 }}
        onClick={(e) => e.stopPropagation()}
        className="bg-white w-full max-w-4xl rounded-3xl overflow-hidden shadow-2xl flex flex-col max-h-[90vh]"
      >
        <div className="p-4 md:p-6 border-b border-gray-100 flex justify-between items-center flex-shrink-0">
          <div>
            <h3 className="font-bold text-lg md:text-xl text-gray-900">Cohortes de Retención</h3>
            <p className="text-xs md:text-sm text-gray-500">Basado en fecha de registro y última reserva</p>
          </div>
          <button 
            type="button" 
            onClick={(e) => {
              e.preventDefault();
              e.stopPropagation();
              onClose();
            }} 
            className="text-gray-400 hover:text-gray-600"
          >
            <X size={24} />
          </button>
        </div>
        
        <div className="p-4 md:p-6 overflow-auto flex-1 no-scrollbar">
          {retentionError && (
            <div className="mb-4 p-3.5 rounded-2xl bg-red-50 border border-red-200 flex items-center justify-between gap-3">
              <div className="flex items-center gap-2 text-xs text-red-700 font-medium">
                <AlertCircle size={16} className="shrink-0" />
                <span>{retentionError.message || 'No se pudieron cargar los datos para cohortes.'}</span>
              </div>
              <button
                type="button"
                onClick={retryDirectory}
                className="shrink-0 px-3 py-1.5 rounded-xl bg-red-600 text-white text-xs font-bold hover:bg-red-700 cursor-pointer"
              >
                Reintentar
              </button>
            </div>
          )}
          {(isDirectoryLoading || isDirectoryPartial) && (
            <div className="mb-3 flex items-center gap-2 text-xs text-gray-500">
              <Loader2 size={14} className="animate-spin text-[#129D44]" />
              <span>
                {isDirectoryPartial
                  ? 'Cargando lotes adicionales del directorio...'
                  : 'Cargando cohortes de usuarios...'}
              </span>
            </div>
          )}
          <div className="min-w-[600px]">
            <table className="w-full text-xs md:text-sm text-left">
              <thead className="bg-gray-50 text-gray-500 font-medium sticky top-0 z-10 shadow-sm">
                <tr>
                  <th className="px-3 py-2 md:py-3 rounded-l-lg">Mes (Alta)</th>
                  <th className="px-3 py-2 md:py-3">Nuevos Usuarios</th>
                  <th className="px-3 py-2 md:py-3">Mes 1</th>
                  <th className="px-3 py-2 md:py-3">Mes 2</th>
                  <th className="px-3 py-2 md:py-3">Mes 3</th>
                  <th className="px-3 py-2 md:py-3 rounded-r-lg">Mes 4</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-gray-100">
                {cohorts.map((cohort, i) => (
                  <tr key={`cohort-row-${cohort.month || i}-${i}`} className="hover:bg-gray-50 transition-colors">
                    <td className="px-3 py-3 md:py-4 font-bold text-gray-900 whitespace-nowrap">{cohort.month}</td>
                    <td className="px-3 py-3 md:py-4 text-gray-500">{cohort.newUsers} <span className="hidden md:inline">usuarios</span></td>
                    {[
                      { pct: cohort.m1, count: cohort.m1Count },
                      { pct: cohort.m2, count: cohort.m2Count },
                      { pct: cohort.m3, count: cohort.m3Count },
                      { pct: cohort.m4, count: cohort.m4Count },
                    ].map((cell, idx) => (
                      <td key={`cohort-cell-${i}-${idx}`} className="px-3 py-3 md:py-4">
                        {cell.pct !== null && cell.pct !== undefined ? (
                          <>
                            <div className="flex items-center gap-1.5 md:gap-2">
                              <div className="w-8 md:w-12 bg-gray-100 rounded-full h-1.5 overflow-hidden">
                                <div className={cn("h-full", idx === 0 ? "bg-emerald-500" : idx === 1 ? "bg-emerald-400" : idx === 2 ? "bg-emerald-300" : "bg-emerald-200")} style={{ width: `${Math.min(100, Math.max(0, Number(cell.pct) || 0))}%` }}></div>
                              </div>
                              <span className={cn("text-[10px] md:text-xs font-bold", idx === 0 ? "text-emerald-700" : idx === 1 ? "text-emerald-600" : idx === 2 ? "text-emerald-500" : "text-emerald-400")}>
                                {Math.round(Number(cell.pct) || 0)}%
                              </span>
                            </div>
                            <div className="text-[9px] md:text-[10px] text-gray-400 mt-0.5">{cell.count ?? 0} <span className="hidden md:inline">usuarios</span></div>
                          </>
                        ) : <span className="text-gray-300">-</span>}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      </motion.div>
    </div>
  );
};

const UsersView = ({
  onUserClick,
  complexId = '',
  complexDoc,
}: {
  onUserClick: (id: number | string, user?: User) => void;
  complexId?: string;
  complexDoc?: any;
  unifiedUsers?: User[];
  userMetrics?: Map<string, UserLifecycleMetrics>;
  isLoadingCrm?: boolean;
  crmError?: { message?: string } | null;
  onRetryCrm?: () => void;
}) => {
  const effectiveVenueCtx =
    complexDoc ?? (complexId ? getCachedVenueProfile(complexId) : undefined);

  return (
    <UsersModuleView
      complexId={complexId}
      complexDoc={effectiveVenueCtx}
      onUserClick={onUserClick}
    />
  );
};

export const ClientsView = UsersView;

const AnalyticsView = ({ complexId = '', complexDoc }: { complexId?: string; complexDoc?: any }) => {
  const venueCtx = complexDoc ?? (complexId ? getCachedVenueProfile(complexId) : undefined);

  const {
    directoryDocs,
    isLoading: isDirectoryLoading,
    isPartial: isDirectoryPartial,
    error: analyticsError,
    retry: retryDirectory,
  } = useCohortDirectory({
    complexId,
    complexDoc: venueCtx,
    enabled: Boolean(complexId),
  });

  const cohortsList = useMemo(() => {
    return computeRetentionCohortsFromDirectory(directoryDocs, venueCtx);
  }, [directoryDocs, venueCtx]);

  if (isDirectoryLoading && directoryDocs.length === 0 && !analyticsError) {
    return <div className="p-6 text-center text-gray-500">Cargando métricas...</div>;
  }

  return (
    <div className="space-y-6">
      <div className="bg-white p-6 rounded-2xl border border-gray-100 shadow-sm">
        <div className="flex items-center justify-between gap-3 mb-6">
          <h2 className="font-bold text-lg">Cohortes de Retención</h2>
          {(isDirectoryLoading || isDirectoryPartial) && (
            <div className="flex items-center gap-2 text-xs text-gray-500">
              <Loader2 size={14} className="animate-spin text-[#129D44]" />
              <span>
                {isDirectoryPartial
                  ? 'Cargando lotes adicionales del directorio...'
                  : 'Cargando datos de retención...'}
              </span>
            </div>
          )}
        </div>
        {analyticsError && (
          <div className="mb-4 p-3.5 rounded-2xl bg-red-50 border border-red-200 flex items-center justify-between gap-3">
            <div className="flex items-center gap-2 text-xs text-red-700 font-medium">
              <AlertCircle size={16} className="shrink-0" />
              <span>{analyticsError.message || 'No se pudieron cargar los datos para analíticas.'}</span>
            </div>
            <button
              type="button"
              onClick={retryDirectory}
              className="shrink-0 px-3 py-1.5 rounded-xl bg-red-600 text-white text-xs font-bold hover:bg-red-700 cursor-pointer"
            >
              Reintentar
            </button>
          </div>
        )}
        <div className="overflow-x-auto">
          <table className="w-full text-sm text-center">
            <thead>
              <tr>
                <th className="text-left p-3">Mes</th>
                <th className="p-3">Usuarios Nuevos</th>
                <th className="p-3 bg-emerald-50 text-emerald-700 rounded-t-lg">Mes 1</th>
                <th className="p-3 bg-emerald-50 text-emerald-700 rounded-t-lg">Mes 2</th>
                <th className="p-3 bg-emerald-50 text-emerald-700 rounded-t-lg">Mes 3</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-100">
              {cohortsList.map((row, i: number) => (
                <tr key={`cohort-table-row-${row.month || i}-${i}`}>
                  <td className="text-left p-3 font-medium">{row.month}</td>
                  <td className="p-3 text-gray-500">{row.newUsers}</td>
                  <td className="p-3 bg-emerald-50/30 font-bold text-emerald-600">{row.m1 !== null && row.m1 !== undefined ? `${row.m1}%` : '-'}</td>
                  <td className="p-3 bg-emerald-50/30 font-bold text-emerald-600">{row.m2 !== null && row.m2 !== undefined ? `${row.m2}%` : '-'}</td>
                  <td className="p-3 bg-emerald-50/30 font-bold text-emerald-600">{row.m3 !== null && row.m3 !== undefined ? `${row.m3}%` : '-'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
};

const ProfileView = ({ isDarkMode, onToggleDarkMode, complexId = '' }: { isDarkMode?: boolean, onToggleDarkMode?: () => void, complexId?: string }) => {
  const { user, activeComplex, collaboratorData, logout, isStaff, isOwner } = useFirebase();
  const targetId = String(complexId || '').trim();
  const [isLoading, setIsLoading] = useState(false);
  const [loading, setLoading] = useState(false);
  const [isEditing, setIsEditing] = useState(false);
  const [hasChanges, setHasChanges] = useState(false);

  const defaultHours = DEFAULT_WEEKLY_HOURS.map((h) => ({ ...h }));

  const initialProfile = {
    name: activeComplex?.name || activeComplex?.company || '',
    company: activeComplex?.company || activeComplex?.name || '',
    address: activeComplex?.address || '',
    phone: activeComplex?.phone || '',
    email: activeComplex?.email || '',
    instagram: activeComplex?.instagram || '',
    description: activeComplex?.description || activeComplex?.notes || '',
    alias: activeComplex?.alias || '',
    ownerName: activeComplex?.ownerName || '',
    ownerPhone: activeComplex?.ownerPhone || '',
    managerName: activeComplex?.managerName || '',
    managerPhone: activeComplex?.managerPhone || '',
    hours: Array.isArray(activeComplex?.hours) && activeComplex.hours.length > 0 ? activeComplex.hours : defaultHours,
    timeZone: resolveComplexTimeZone(activeComplex?.timeZone),
    services: activeComplex?.services || {},
    photos: Array.isArray(activeComplex?.photos) ? activeComplex.photos : []
  };

  const [profile, setProfile] = useState<any>(initialProfile);
  const safeHours: any[] = Array.isArray(profile?.hours) && profile.hours.length > 0 ? profile.hours : defaultHours;
  const [hoursValidationError, setHoursValidationError] = useState<string | null>(null);
  const [courts, setCourts] = useState<Court[]>([]);
  const [isSupportModalOpen, setIsSupportModalOpen] = useState(false);
  
  // Modals
  const [editSection, setEditSection] = useState<'info' | 'hours' | 'court' | null>(null);
  const [editingCourt, setEditingCourt] = useState<Court | null>(null);
  const [editingHourIndex, setEditingHourIndex] = useState<number | null>(null);
  const [photos, setPhotos] = useState<Array<{ id: string; url: string }>>(() => {
    if (Array.isArray(activeComplex?.photos)) {
      return activeComplex.photos.map((p: any, idx: number) => 
        typeof p === 'string' ? { id: `p_${idx}`, url: p } : { id: p.id || `p_${idx}`, url: p.url || '' }
      );
    }
    return [];
  });
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [createdInviteUrl, setCreatedInviteUrl] = useState<string | null>(null);
  const [isGeneratingInvite, setIsGeneratingInvite] = useState(false);
  const [inviteCopied, setInviteCopied] = useState(false);
  const [aliasCopied, setAliasCopied] = useState(false);

  const handleCopyAlias = () => {
    if (!profile?.alias) return;
    try {
      navigator.clipboard.writeText(profile.alias);
      setAliasCopied(true);
      setTimeout(() => setAliasCopied(false), 2000);
    } catch (e) {
      console.warn('Error copying alias:', e);
    }
  };

  const compressImage = (file: File, maxWidth: number = 720, quality: number = 0.75): Promise<string> => {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.readAsDataURL(file);
      reader.onload = (event) => {
        const img = new Image();
        img.src = event.target?.result as string;
        img.onload = () => {
          let width = img.width;
          let height = img.height;
          if (width > maxWidth) {
            height = Math.round((height * maxWidth) / width);
            width = maxWidth;
          }
          const canvas = document.createElement('canvas');
          canvas.width = width;
          canvas.height = height;
          const ctx = canvas.getContext('2d');
          if (!ctx) {
            resolve(event.target?.result as string);
            return;
          }
          ctx.drawImage(img, 0, 0, width, height);
          const dataUrl = canvas.toDataURL('image/jpeg', quality);
          resolve(dataUrl);
        };
        img.onerror = (err) => reject(err);
      };
      reader.onerror = (err) => reject(err);
    });
  };

  const handleUploadPhoto = async (e: React.ChangeEvent<HTMLInputElement>) => {
    if (e.target.files && e.target.files[0]) {
      const file = e.target.files[0];
      try {
        const compressedDataUrl = await compressImage(file, 720, 0.75);
        const newPhoto = { id: `photo_${Date.now()}`, url: compressedDataUrl };
        const updatedPhotos = [...photos, newPhoto];
        setPhotos(updatedPhotos);
        const updatedProfile = { ...profile, photos: updatedPhotos };
        setProfile(updatedProfile);
        await saveVenueProfileInFirestore(complexId, updatedProfile);
      } catch (err) {
        console.error('Error compressing or saving photo:', err);
      } finally {
        if (e.target) e.target.value = '';
      }
    }
  };

  const handleDeletePhoto = async (photoId: string) => {
    const updatedPhotos = photos.filter(p => p.id !== photoId);
    setPhotos(updatedPhotos);
    const updatedProfile = { ...profile, photos: updatedPhotos };
    setProfile(updatedProfile);
    try {
      await saveVenueProfileInFirestore(complexId, updatedProfile);
    } catch (err) {
      console.error('Error deleting photo:', err);
    }
  };

  useEffect(() => {
    if (!targetId) {
      setIsLoading(false);
      setLoading(false);
      return;
    }
    let isMounted = true;
    setIsLoading(true);
    setLoading(true);

    const unsubVenue = subscribeToVenueProfile(targetId, (vData) => {
      if (!isMounted) return;
      if (vData) {
        setProfile((prev: any) => ({
          ...prev,
          ...vData,
          name: vData.name || activeComplex?.name || prev?.name || '',
          address: vData.address || activeComplex?.address || prev?.address || '',
          phone: vData.phone || activeComplex?.phone || prev?.phone || '',
          instagram: vData.instagram || activeComplex?.instagram || prev?.instagram || '',
          description: vData.description || activeComplex?.description || prev?.description || '',
          hours: Array.isArray(vData.hours) && vData.hours.length > 0 ? vData.hours : (Array.isArray(prev?.hours) && prev.hours.length > 0 ? prev.hours : defaultHours),
          timeZone: resolveComplexTimeZone(vData.timeZone || activeComplex?.timeZone || prev?.timeZone),
          services: vData.services || prev?.services || ['Estacionamiento', 'Vestuarios', 'Buffet', 'Césped Sintético']
        }));
        if (Array.isArray(vData.photos)) {
          setPhotos(vData.photos.map((p: any, idx: number) =>
            typeof p === 'string' ? { id: `p_${idx}`, url: p } : { id: p.id || `p_${idx}`, url: p.url || '' }
          ));
        }
      }
      setIsLoading(false);
      setLoading(false);
    });

    const unsubCourts = subscribeToCourts(targetId, (cList) => {
      if (Array.isArray(cList) && isMounted) {
        setCourts(cList);
      }
    });

    return () => {
      isMounted = false;
      unsubVenue();
      unsubCourts();
    };
  }, [complexId]);

  const [isSaving, setIsSaving] = useState(false);
  const [mostradorSheetMode, setMostradorSheetMode] = useState<'mostrador' | 'gastos' | null>(null);
  const [courtMenuOpen, setCourtMenuOpen] = useState(false);

  // Formato del badge de deporte para las píldoras de canchas
  const formatCourtSportBadge = (court: Court) => {
    const typeStr = (court.type || (court as any).sport || 'Fútbol 5').toLowerCase();
    if (typeStr.includes('fútbol') || typeStr.includes('futbol')) {
      const numMatch = typeStr.match(/\d+/);
      return numMatch ? `Fut ${numMatch[0]}` : 'Fut 5';
    }
    if (typeStr.includes('pádel') || typeStr.includes('padel')) return 'Pádel';
    if (typeStr.includes('tenis')) return 'Tenis';
    if (typeStr.includes('vóley') || typeStr.includes('voley')) return 'Vóley';
    if (typeStr.includes('básquet') || typeStr.includes('basquet')) return 'Básquet';
    if (typeStr.includes('squash')) return 'Squash';
    if (typeStr.includes('pickleball')) return 'Pickleball';
    if (typeStr.includes('hockey')) return 'Hockey';
    if (typeStr.includes('handball')) return 'Handball';
    return court.type || 'Fut 5';
  };

  const handleSaveProfile = async () => {
    if (editSection === 'hours') {
      const validation = validateComplexSchedule({
        hours: safeHours,
        timeZone: profile?.timeZone || DEFAULT_COMPLEX_TIMEZONE,
      });
      if (!validation.valid) {
        setHoursValidationError(validation.issues[0]?.message || 'Horario inválido.');
        return;
      }
      setHoursValidationError(null);
    }

    setIsSaving(true);
    const profileToSave = {
      ...profile,
      hours: safeHours,
      timeZone: resolveComplexTimeZone(profile?.timeZone),
      photos,
    };
    try {
      await saveVenueProfileInFirestore(complexId, profileToSave);
    } catch (e) {
      console.warn('Error saving venue to Firestore:', e);
    }
    setIsSaving(false);
    setHasChanges(false);
    setEditSection(null);
  };

  const handleSaveCourt = async (court: any) => {
    setIsSaving(true);
    try {
      const cleanedPricesByDuration = sanitizePricesByDuration(court.pricesByDuration);
      const parsedPrice = cleanedPricesByDuration
        ? cleanedPricesByDuration[60] ??
          getCourtPriceForDuration(
            {
              defaultDurationMinutes: Number(court.defaultDurationMinutes) || 60,
              pricesByDuration: cleanedPricesByDuration,
            },
            60
          )
        : getCourtPriceForDuration(court, 60);

      const courtPayload = {
        ...court,
        id: court.id ? String(court.id) : `c_${Date.now()}`,
        name: (court.name || 'Cancha').trim(),
        sport: court.sport || court.type || 'Fútbol',
        type: court.sport === 'Fútbol' ? (court.type || 'fútbol 5') : (court.sport || court.type || 'fútbol 5'),
        surface: court.surface || 'sintético',
        price: parsedPrice,
        price_per_hour: parsedPrice,
        status: court.status === 'inactiva' ? 'inactiva' : 'activa',
        is_roofed: Boolean(court.is_roofed),
        blockedCourts: court.blockedCourts || [],
        defaultDurationMinutes: Number(court.defaultDurationMinutes) || 60,
        ...(cleanedPricesByDuration ? { pricesByDuration: cleanedPricesByDuration } : { pricesByDuration: undefined }),
      };
      await saveCourtInFirestore(complexId, courtPayload);
    } catch (e) {
      console.warn('Error saving court to Firestore:', e);
    }
    
    setIsSaving(false);
    setEditingCourt(null);
    setEditSection(null);
  };

  const handleDeleteCourt = async (id: number | string) => {
    try {
      await deleteCourtInFirestore(id, complexId);
    } catch (e) {
      console.warn('Error deleting court in Firestore:', e);
    }
    setEditingCourt(null);
    setEditSection(null);
  };

  return (
    <div className="bg-[#f4f5f7] dark:bg-slate-900 min-h-full pb-24 px-4 sm:px-6 pt-2 space-y-4 max-w-2xl mx-auto">
      {/* 1. Tarjeta de Información del Complejo */}
      <div className="bg-white dark:bg-slate-800 rounded-[28px] border border-gray-200/90 dark:border-slate-700/80 p-5 sm:p-6 shadow-2xs relative">
        {/* 3 puntos para editar información (oculto para Staff) */}
        {!isStaff && (
          <div className="absolute top-5 right-5">
            <button
              type="button"
              onClick={() => setEditSection('info')}
              className="p-1.5 rounded-full text-slate-400 hover:text-slate-600 dark:hover:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-700 transition-colors cursor-pointer"
              title="Editar información"
            >
              <MoreHorizontal size={22} />
            </button>
          </div>
        )}

        <h3 className="text-xl sm:text-2xl font-bold text-slate-700 dark:text-slate-100 tracking-tight leading-tight pr-10">
          {profile.name || activeComplex?.name || 'Mi Complejo'}
        </h3>

        <div className="flex items-center gap-1.5 text-xs sm:text-sm text-slate-500 dark:text-slate-400 mt-1">
          <MapPin size={16} className="text-slate-400 shrink-0" />
          <span className="truncate">{profile.address || 'Sin dirección'}</span>
        </div>

        <div className="grid grid-cols-3 gap-2 mt-6 pt-1 text-left">
          <div>
            <span className="text-[11px] font-medium text-slate-400 block">Alias</span>
            <div 
              onClick={handleCopyAlias}
              className="text-xs sm:text-sm font-bold text-slate-700 dark:text-slate-200 truncate mt-0.5 cursor-pointer hover:text-[#129D44] transition-colors"
              title="Tocar para copiar alias"
            >
              {aliasCopied ? '¡Copiado!' : (profile.alias || 'Sin alias')}
            </div>
          </div>

          <div>
            <span className="text-[11px] font-medium text-slate-400 block">Teléfono</span>
            <div className="text-xs sm:text-sm font-bold text-slate-700 dark:text-slate-200 truncate mt-0.5">
              {profile.phone || 'Sin teléfono'}
            </div>
          </div>

          <div>
            <span className="text-[11px] font-medium text-slate-400 block">Instagram</span>
            <div className="text-xs sm:text-sm font-bold text-slate-700 dark:text-slate-200 truncate mt-0.5">
              {profile.instagram || '—'}
            </div>
          </div>
        </div>
      </div>

      {/* 2. Tarjeta de Canchas */}
      <div className="bg-white dark:bg-slate-800 rounded-[28px] border border-gray-200/90 dark:border-slate-700/80 p-5 sm:p-6 shadow-2xs relative">
        <div className="flex items-start justify-between">
          <h3 className="text-lg sm:text-xl font-bold text-slate-700 dark:text-slate-100 tracking-tight">
            Canchas
          </h3>

          {!isStaff && (
            <div className="flex flex-col items-end relative">
              {/* 3 puntos con menú contextual para editar horario */}
              <button
                type="button"
                onClick={() => setCourtMenuOpen(!courtMenuOpen)}
                className="p-1.5 -mr-1.5 rounded-full text-slate-400 hover:text-slate-600 dark:hover:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-700 transition-colors cursor-pointer"
                title="Opciones de canchas"
              >
                <MoreHorizontal size={22} />
              </button>

              {courtMenuOpen && (
                <div 
                  className="absolute right-0 top-8 z-30 bg-white dark:bg-slate-900 border border-gray-100 dark:border-slate-700 rounded-xl shadow-lg py-1 w-36"
                  onClick={() => setCourtMenuOpen(false)}
                >
                  <button
                    type="button"
                    onClick={() => {
                      setCourtMenuOpen(false);
                      setHoursValidationError(null);
                      setEditSection('hours');
                    }}
                    className="w-full text-left px-3.5 py-2 text-xs font-semibold text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 cursor-pointer"
                  >
                    Editar horario
                  </button>
                </div>
              )}

              {/* Botón + nueva cancha debajo de los 3 puntos */}
              <button
                type="button"
                onClick={() => {
                  setEditingCourt({
                    name: '',
                    type: 'fútbol 5',
                    sport: 'Fútbol',
                    surface: 'sintético',
                    price: '',
                    price_per_hour: '',
                    is_roofed: false,
                    status: 'activa',
                    blockedCourts: [],
                    pricesByDuration: {},
                  } as any);
                  setEditSection('court');
                }}
                className="text-xs sm:text-sm font-bold text-[#129D44] hover:text-emerald-700 transition-colors cursor-pointer mt-0.5"
              >
                + nueva cancha
              </button>
            </div>
          )}
        </div>

        {/* Lista de píldoras de canchas */}
        <div className="space-y-2.5 mt-3">
          {courts.map((court, cIdx) => {
            const priceNum = Number(court.price_per_hour ?? (court as any).price ?? 0);
            const sportBadgeText = formatCourtSportBadge(court);
            const isInactive = court.status === 'inactiva';

            return (
              <div
                key={`profile-court-pill-${court.id || cIdx}-${cIdx}`}
                onClick={!isStaff ? () => {
                  setEditingCourt({
                    ...court,
                    sport: (court as any).sport || (court.type?.toLowerCase().includes('fútbol') ? 'Fútbol' : court.type) || 'Fútbol',
                    type: court.type || 'fútbol 5',
                    price: (court as any).price !== undefined && (court as any).price !== null ? (court as any).price : (court.price_per_hour ?? ''),
                    price_per_hour: court.price_per_hour !== undefined && court.price_per_hour !== null ? court.price_per_hour : ((court as any).price ?? ''),
                    blockedCourts: (court as any).blockedCourts || [],
                    pricesByDuration: (court as any).pricesByDuration,
                  });
                  setEditSection('court');
                } : undefined}
                className={cn(
                  "rounded-full border border-gray-200 dark:border-slate-700 px-4 py-2.5 flex items-center justify-between gap-3 bg-white dark:bg-slate-800/60 transition-all",
                  !isStaff ? "hover:border-[#129D44]/50 cursor-pointer" : "cursor-default"
                )}
              >
                {/* Lado izquierdo: Ícono + Nombre + Superficie */}
                <div className="flex items-center gap-3 min-w-0">
                  <div className="text-slate-400 dark:text-slate-500 shrink-0">
                    <LayoutDashboard size={18} />
                  </div>
                  <div className="flex flex-col min-w-0 text-left">
                    <div className="flex items-center gap-1.5 truncate">
                      <span className="text-sm font-bold text-slate-800 dark:text-slate-100 truncate">
                        {court.name}
                      </span>
                      {isInactive && (
                        <span className="text-[11px] text-red-500 font-semibold shrink-0">
                          (Inactiva)
                        </span>
                      )}
                    </div>
                    <span className="text-[11px] text-slate-400 dark:text-slate-400 capitalize -mt-0.5">
                      {court.surface || 'Sintético'}
                    </span>
                  </div>
                </div>

                {/* Lado derecho: Precio + Pill de Deporte */}
                <div className="flex flex-col items-end shrink-0">
                  <span className="text-xs font-bold text-slate-800 dark:text-slate-100">
                    ${priceNum.toLocaleString('es-AR')}<span className="font-normal text-slate-700 dark:text-slate-300">h</span>
                  </span>
                  <span className="px-2.5 py-0.5 rounded-full bg-[#129D44] text-white text-[10px] font-bold text-center mt-0.5">
                    {sportBadgeText}
                  </span>
                </div>
              </div>
            );
          })}

          {courts.length === 0 && (
            <div className="py-6 text-center text-xs text-slate-400">
              Aún no has registrado canchas en esta sede.
            </div>
          )}
        </div>
      </div>

      {/* Botones inferiores: Staff solo ve "Editar mostrador" a ancho completo */}
      <div className={cn("grid gap-3 sm:gap-4 mt-4", isStaff ? "grid-cols-1" : "grid-cols-2")}>
        <button
          type="button"
          onClick={() => setMostradorSheetMode('mostrador')}
          className="rounded-2xl border border-gray-200/90 dark:border-slate-700/80 bg-white dark:bg-slate-800 py-3.5 px-4 text-center font-bold text-sm text-slate-700 dark:text-slate-200 hover:bg-gray-50 dark:hover:bg-slate-750 transition-all shadow-2xs cursor-pointer flex items-center justify-center gap-2"
        >
          Editar mostrador
        </button>

        {!isStaff && (
          <button
            type="button"
            onClick={() => setMostradorSheetMode('gastos')}
            className="rounded-2xl border border-gray-200/90 dark:border-slate-700/80 bg-white dark:bg-slate-800 py-3.5 px-4 text-center font-bold text-sm text-slate-700 dark:text-slate-200 hover:bg-gray-50 dark:hover:bg-slate-750 transition-all shadow-2xs cursor-pointer flex items-center justify-center gap-2"
          >
            Editar gastos
          </button>
        )}
      </div>

      <button
        type="button"
        onClick={logout}
        className="w-full mt-3 rounded-2xl border border-red-200/80 dark:border-red-900/50 bg-white dark:bg-slate-800 py-3.5 px-4 text-center font-bold text-sm text-red-600 dark:text-red-400 hover:bg-red-50 dark:hover:bg-red-950/30 transition-all shadow-2xs cursor-pointer flex items-center justify-center gap-2"
      >
        <LogOut size={16} />
        <span>Cerrar sesión</span>
      </button>

      {/* Mostrador & Gastos Bottom Sheet */}
      <MostradorBottomSheet
        isOpen={mostradorSheetMode !== null}
        mode={mostradorSheetMode || 'mostrador'}
        onClose={() => setMostradorSheetMode(null)}
        complexId={targetId}
      />

      {/* Edit Info Modal */}
      {editSection === 'info' && !isStaff && (
        <div 
          className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/50 backdrop-blur-xs" 
          onClick={() => setEditSection(null)}
        >
          <div 
            className="bg-white dark:bg-slate-900 w-full max-w-md rounded-[28px] border border-gray-100 dark:border-slate-800 p-6 shadow-2xl relative space-y-4 max-h-[85vh] overflow-y-auto" 
            onClick={e => e.stopPropagation()}
          >
            <div className="flex justify-between items-center pb-2 border-b border-gray-100 dark:border-slate-800">
              <h3 className="font-bold text-xl text-slate-800 dark:text-slate-100">Editar Información</h3>
              <button 
                type="button" 
                onClick={() => setEditSection(null)} 
                className="text-slate-400 hover:text-slate-600 dark:hover:text-slate-200 cursor-pointer"
              >
                <X size={20} />
              </button>
            </div>
            <div className="space-y-3.5">
              <div>
                <label className="block text-xs font-bold text-slate-600 dark:text-slate-300 mb-1">Nombre</label>
                <input 
                  value={profile.name || ''} 
                  onChange={e => setProfile({...profile, name: e.target.value})}
                  className="w-full px-3.5 py-2.5 bg-slate-50 dark:bg-slate-800 rounded-xl border border-gray-200 dark:border-slate-700 font-medium outline-none focus:ring-2 focus:ring-[#129D44] text-sm text-slate-800 dark:text-white"
                  placeholder="Ej: Complejo Jogo"
                />
              </div>
              <div>
                <label className="block text-xs font-bold text-slate-600 dark:text-slate-300 mb-1">Dirección</label>
                <input 
                  value={profile.address || ''} 
                  onChange={e => setProfile({...profile, address: e.target.value})}
                  className="w-full px-3.5 py-2.5 bg-slate-50 dark:bg-slate-800 rounded-xl border border-gray-200 dark:border-slate-700 font-medium outline-none focus:ring-2 focus:ring-[#129D44] text-sm text-slate-800 dark:text-white"
                  placeholder="Ej: Av. San Martín 1234"
                />
              </div>
              <div>
                <label className="block text-xs font-bold text-slate-600 dark:text-slate-300 mb-1">Alias bancario del complejo</label>
                <input 
                  value={profile.alias || ''} 
                  onChange={e => setProfile({...profile, alias: e.target.value})}
                  className="w-full px-3.5 py-2.5 bg-slate-50 dark:bg-slate-800 rounded-xl border border-gray-200 dark:border-slate-700 font-medium outline-none focus:ring-2 focus:ring-[#129D44] text-sm text-slate-800 dark:text-white"
                  placeholder="Ej: complejo.canchas.mp"
                />
              </div>
              <div>
                <label className="block text-xs font-bold text-slate-600 dark:text-slate-300 mb-1">Teléfono general</label>
                <input 
                  value={profile.phone || ''} 
                  onChange={e => setProfile({...profile, phone: e.target.value})}
                  className="w-full px-3.5 py-2.5 bg-slate-50 dark:bg-slate-800 rounded-xl border border-gray-200 dark:border-slate-700 font-medium outline-none focus:ring-2 focus:ring-[#129D44] text-sm text-slate-800 dark:text-white"
                  placeholder="Ej: +54 9 11 1234-5678"
                />
              </div>
              <div>
                <label className="block text-xs font-bold text-slate-600 dark:text-slate-300 mb-1">Instagram</label>
                <input 
                  value={profile.instagram || ''} 
                  onChange={e => setProfile({...profile, instagram: e.target.value})}
                  className="w-full px-3.5 py-2.5 bg-slate-50 dark:bg-slate-800 rounded-xl border border-gray-200 dark:border-slate-700 font-medium outline-none focus:ring-2 focus:ring-[#129D44] text-sm text-slate-800 dark:text-white"
                  placeholder="Ej: @complejojogo"
                />
              </div>
              <div>
                <label className="block text-xs font-bold text-slate-600 dark:text-slate-300 mb-1">Correo electrónico</label>
                <input 
                  type="email"
                  value={profile.email || ''} 
                  onChange={e => setProfile({...profile, email: e.target.value})}
                  className="w-full px-3.5 py-2.5 bg-slate-50 dark:bg-slate-800 rounded-xl border border-gray-200 dark:border-slate-700 font-medium outline-none focus:ring-2 focus:ring-[#129D44] text-sm text-slate-800 dark:text-white"
                  placeholder="Ej: contacto@complejo.com"
                />
              </div>
              <div>
                <label className="block text-xs font-bold text-slate-600 dark:text-slate-300 mb-1">Descripción</label>
                <textarea 
                  value={profile.description || ''} 
                  onChange={e => setProfile({...profile, description: e.target.value})}
                  className="w-full px-3.5 py-2 bg-slate-50 dark:bg-slate-800 rounded-xl border border-gray-200 dark:border-slate-700 font-medium outline-none focus:ring-2 focus:ring-[#129D44] text-sm text-slate-800 dark:text-white"
                  rows={2}
                  placeholder="Descripción del complejo y sus instalaciones..."
                />
              </div>
              
              <div className="pt-2 flex flex-col gap-2">
                <button 
                  type="button" 
                  onClick={handleSaveProfile} 
                  disabled={isSaving} 
                  className="w-full bg-[#129D44] hover:bg-emerald-700 text-white py-3 rounded-xl font-bold transition-colors cursor-pointer disabled:opacity-50"
                >
                  {isSaving ? 'Guardando...' : 'Guardar'}
                </button>
                <button 
                  type="button" 
                  onClick={() => setEditSection(null)} 
                  className="w-full py-2.5 text-slate-500 hover:text-slate-700 dark:text-slate-400 font-semibold text-sm cursor-pointer"
                >
                  Cancelar
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Edit Hours Modal */}
      {editSection === 'hours' && !isStaff && (
        <div 
          className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/50 backdrop-blur-xs"
          onClick={() => {
            setHoursValidationError(null);
            setEditSection(null);
          }}
        >
          <div 
            className="bg-white dark:bg-slate-900 w-full max-w-md rounded-[28px] border border-gray-100 dark:border-slate-800 p-6 shadow-2xl relative space-y-5"
            onClick={e => e.stopPropagation()}
          >
            <div className="flex items-center justify-between pb-2 border-b border-gray-100 dark:border-slate-800">
              <div>
                <h3 className="text-xl font-bold text-slate-800 dark:text-slate-100 tracking-tight">Editar horario</h3>
                <p className="text-xs text-slate-400 mt-0.5">Días y franjas de apertura del complejo</p>
              </div>
              <button 
                type="button" 
                onClick={() => {
                  setHoursValidationError(null);
                  setEditSection(null);
                }} 
                className="p-1 rounded-full text-slate-400 hover:text-slate-600 dark:hover:text-slate-200 cursor-pointer"
              >
                <X size={20} />
              </button>
            </div>

            <div className="space-y-3.5 max-h-[55vh] overflow-y-auto pr-1">
              {safeHours.map((h: any, i: number) => {
                const isOpen = Boolean(h.open);
                const startVal = h.start || '14:00';
                const endVal = h.end || '00:00';
                const crossesNextDay = isOpen && doesCrossMidnightReal(startVal, endVal);
                return (
                  <div key={`edit-hour-row-${h.day || i}-${i}`} className="flex items-center justify-between py-1 gap-2">
                    {/* Botón circular verde/rojo + Nombre del día */}
                    <div className="flex items-center gap-3 min-w-0">
                      <button
                        type="button"
                        onClick={() => {
                          const newHours = [...safeHours];
                          newHours[i] = { ...newHours[i], open: !isOpen };
                          setHoursValidationError(null);
                          setProfile({ ...profile, hours: newHours });
                        }}
                        className={cn(
                          "w-4.5 h-4.5 rounded-full cursor-pointer transition-transform active:scale-90 shadow-2xs shrink-0",
                          isOpen ? "bg-[#129D44]" : "bg-[#e41e26]"
                        )}
                        title={isOpen ? "Abierto (tocar para cerrar)" : "Cerrado (tocar para abrir)"}
                      />
                      <span className="text-sm font-semibold text-slate-700 dark:text-slate-200 capitalize truncate">
                        {h.day}
                      </span>
                    </div>

                    {/* Horario o Cerrado */}
                    {isOpen ? (
                      <div className="flex flex-col items-end">
                        <div className="flex items-center gap-1.5 border-b border-slate-400 dark:border-slate-500 pb-0.5 text-sm font-semibold text-slate-800 dark:text-slate-100">
                          <input
                            type="time"
                            value={startVal}
                            onChange={e => {
                              const newHours = [...safeHours];
                              newHours[i] = { ...newHours[i], start: e.target.value };
                              setHoursValidationError(null);
                              setProfile({ ...profile, hours: newHours });
                            }}
                            className="bg-transparent text-xs sm:text-sm font-semibold outline-none w-16 text-center cursor-pointer text-slate-800 dark:text-slate-100"
                          />
                          <span className="text-slate-400">-</span>
                          <input
                            type="time"
                            value={endVal}
                            onChange={e => {
                              const newHours = [...safeHours];
                              newHours[i] = { ...newHours[i], end: e.target.value };
                              setHoursValidationError(null);
                              setProfile({ ...profile, hours: newHours });
                            }}
                            className="bg-transparent text-xs sm:text-sm font-semibold outline-none w-16 text-center cursor-pointer text-slate-800 dark:text-slate-100"
                          />
                        </div>
                        {crossesNextDay && (
                          <span className="text-[10px] font-medium text-amber-600 dark:text-amber-400 mt-0.5">
                            Cierra día siguiente
                          </span>
                        )}
                      </div>
                    ) : (
                      <span className="text-sm font-medium text-slate-400">
                        Cerrado
                      </span>
                    )}
                  </div>
                );
              })}
            </div>

            <div>
              <label className="block text-xs font-bold text-slate-600 dark:text-slate-300 mb-1">
                Zona horaria del complejo
              </label>
              <select
                value={resolveComplexTimeZone(profile?.timeZone)}
                onChange={e => {
                  setHoursValidationError(null);
                  setProfile({ ...profile, timeZone: e.target.value });
                }}
                className="w-full px-3 py-2 bg-slate-50 dark:bg-slate-800 rounded-xl border border-gray-200 dark:border-slate-700 font-medium outline-none focus:ring-2 focus:ring-[#129D44] text-xs text-slate-800 dark:text-white"
              >
                {Array.from(new Set([
                  DEFAULT_COMPLEX_TIMEZONE,
                  'America/Argentina/Cordoba',
                  'America/Argentina/Mendoza',
                  'America/Montevideo',
                  'America/Santiago',
                  'America/Asuncion',
                  'America/Sao_Paulo',
                  'America/Mexico_City',
                  'America/Bogota',
                  'America/Lima',
                  'Europe/Madrid',
                  'America/New_York',
                  resolveComplexTimeZone(profile?.timeZone),
                ])).map((tz) => (
                  <option key={tz} value={tz}>
                    {tz}
                  </option>
                ))}
              </select>
            </div>

            {hoursValidationError && (
              <div className="px-3 py-2 rounded-xl bg-red-50 dark:bg-red-950/40 border border-red-200 dark:border-red-900/60 text-xs font-semibold text-red-600 dark:text-red-400">
                {hoursValidationError}
              </div>
            )}

            <div className="pt-2 flex flex-col gap-2">
              <button
                type="button"
                onClick={handleSaveProfile}
                disabled={isSaving}
                className="w-full py-3 rounded-xl bg-[#129D44] hover:bg-emerald-700 text-white font-bold text-sm shadow-md transition-all active:scale-[0.98] cursor-pointer disabled:opacity-50"
              >
                {isSaving ? 'Guardando...' : 'Guardar'}
              </button>
              <button
                type="button"
                onClick={() => {
                  setHoursValidationError(null);
                  setEditSection(null);
                }}
                className="w-full py-2.5 rounded-xl text-slate-500 hover:text-slate-700 dark:text-slate-400 font-semibold text-sm cursor-pointer"
              >
                Cancelar
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Edit Court Modal */}
      {editSection === 'court' && editingCourt && !isStaff && (
        <CourtEditModal
          editingCourt={editingCourt}
          courts={courts}
          isSaving={isSaving}
          onChange={setEditingCourt}
          onSave={handleSaveCourt}
          onDelete={handleDeleteCourt}
          onClose={() => setEditSection(null)}
        />
      )}
    </div>
  );
};

const BottomNav = ({ active, onNavigate }: { active: NavTabId | string, onNavigate: (id: NavTabId) => void }) => {
  return (
    <nav 
      role="navigation" 
      aria-label="Navegación principal inferior"
      className="fixed bottom-0 left-0 right-0 bg-white dark:bg-slate-900 border-t border-gray-200 dark:border-slate-800 px-3 py-1.5 flex justify-around items-center z-40 pb-safe shadow-[0_-4px_12px_rgba(0,0,0,0.03)] lg:hidden"
    >
      {MAIN_NAV_ITEMS.map(item => {
        const isCurrent = active === item.id;
        const displayLabel = item.label;
        return (
          <button
            type="button"
            role="tab"
            aria-selected={isCurrent}
            aria-label={displayLabel}
            key={`bottom-nav-${item.id}`}
            onClick={(e) => {
              e.preventDefault();
              e.stopPropagation();
              onNavigate(item.id);
            }}
            className={cn(
              "flex-1 flex flex-col items-center justify-center gap-0.5 py-1 px-2 rounded-xl transition-all cursor-pointer select-none touch-manipulation",
              isCurrent 
                ? "text-[#129D44] dark:text-[#129D44] font-bold" 
                : "text-gray-400 dark:text-slate-400 hover:text-gray-600 dark:hover:text-slate-200 active:scale-95"
            )}
          >
            <div className="p-1 transition-all duration-200">
              <item.icon size={22} strokeWidth={isCurrent ? 2.5 : 1.8} className={isCurrent ? "text-[#129D44] dark:text-[#129D44]" : "text-gray-400 dark:text-slate-400"} />
            </div>
            <span className={cn(
              "text-[11px] leading-tight tracking-tight transition-colors",
              isCurrent ? "font-bold text-[#129D44] dark:text-[#129D44]" : "font-medium text-gray-400 dark:text-slate-400"
            )}>
              {displayLabel}
            </span>
          </button>
        );
      })}
    </nav>
  );
};

// --- Main Layout ---

/**
 * Modal de Información Personal (Dueño y Encargado del complejo)
 */
function PersonalInfoModal({
  isOpen,
  onClose,
  complexId
}: {
  isOpen: boolean;
  onClose: () => void;
  complexId: string;
}) {
  const [profile, setProfile] = useState<any>({});
  const [isSaving, setIsSaving] = useState(false);
  const [ownerName, setOwnerName] = useState('');
  const [ownerPhone, setOwnerPhone] = useState('');
  const [ownerEmail, setOwnerEmail] = useState('');
  const [managerName, setManagerName] = useState('');
  const [managerPhone, setManagerPhone] = useState('');
  const [managerEmail, setManagerEmail] = useState('');

  useEffect(() => {
    if (!complexId || !isOpen) return;
    const unsub = subscribeToVenueProfile(complexId, (data) => {
      if (data) {
        setProfile(data);
        setOwnerName(data.ownerName || '');
        setOwnerPhone(data.ownerPhone || '');
        setOwnerEmail(data.ownerEmail || '');
        setManagerName(data.managerName || '');
        setManagerPhone(data.managerPhone || '');
        setManagerEmail(data.managerEmail || '');
      }
    });
    return () => unsub();
  }, [complexId, isOpen]);

  if (!isOpen) return null;

  const handleSave = async () => {
    setIsSaving(true);
    try {
      await saveVenueProfileInFirestore(complexId, {
        ...profile,
        ownerName,
        ownerPhone,
        ownerEmail,
        managerName,
        managerPhone,
        managerEmail
      });
      onClose();
    } catch (e) {
      console.error('Error al guardar información personal:', e);
    } finally {
      setIsSaving(false);
    }
  };

  return (
    <div 
      className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/50 backdrop-blur-xs"
      onClick={(e) => {
        e.preventDefault();
        e.stopPropagation();
        onClose();
      }}
    >
      <div 
        className="bg-white dark:bg-slate-900 w-full max-w-md rounded-[28px] border border-gray-100 dark:border-slate-800 p-6 shadow-2xl relative space-y-5"
        onClick={e => e.stopPropagation()}
      >
        <div className="flex items-center justify-between pb-2 border-b border-gray-100 dark:border-slate-800">
          <div>
            <h3 className="text-xl font-bold text-slate-800 dark:text-slate-100 tracking-tight">Información personal</h3>
            <p className="text-xs text-slate-400 mt-0.5">Datos del dueño y encargado del complejo</p>
          </div>
          <button 
            type="button" 
            onClick={onClose} 
            className="p-1 rounded-full text-slate-400 hover:text-slate-600 dark:hover:text-slate-200 cursor-pointer"
          >
            <X size={20} />
          </button>
        </div>

        <div className="space-y-4 max-h-[65vh] overflow-y-auto pr-1">
          {/* Dueño */}
          <div className="space-y-2.5">
            <h4 className="text-xs font-bold uppercase tracking-wider text-slate-400">Dueño</h4>
            <div>
              <label className="block text-xs font-semibold text-slate-600 dark:text-slate-300 mb-1">Nombre y apellido</label>
              <input
                type="text"
                value={ownerName}
                onChange={e => setOwnerName(e.target.value)}
                placeholder="Nombre del dueño"
                className="w-full px-3.5 py-2.5 bg-slate-50 dark:bg-slate-800/80 rounded-xl border border-gray-200 dark:border-slate-700 text-sm font-medium text-slate-800 dark:text-white outline-none focus:ring-2 focus:ring-[#129D44]"
              />
            </div>
            <div>
              <label className="block text-xs font-semibold text-slate-600 dark:text-slate-300 mb-1">Teléfono</label>
              <input
                type="tel"
                value={ownerPhone}
                onChange={e => setOwnerPhone(e.target.value)}
                placeholder="+54 11 ..."
                className="w-full px-3.5 py-2.5 bg-slate-50 dark:bg-slate-800/80 rounded-xl border border-gray-200 dark:border-slate-700 text-sm font-medium text-slate-800 dark:text-white outline-none focus:ring-2 focus:ring-[#129D44]"
              />
            </div>
            <div>
              <label className="block text-xs font-semibold text-slate-600 dark:text-slate-300 mb-1">Email</label>
              <input
                type="email"
                value={ownerEmail}
                onChange={e => setOwnerEmail(e.target.value)}
                placeholder="dueno@complejo.com"
                className="w-full px-3.5 py-2.5 bg-slate-50 dark:bg-slate-800/80 rounded-xl border border-gray-200 dark:border-slate-700 text-sm font-medium text-slate-800 dark:text-white outline-none focus:ring-2 focus:ring-[#129D44]"
              />
            </div>
          </div>

          {/* Encargado */}
          <div className="space-y-2.5 pt-3 border-t border-gray-100 dark:border-slate-800">
            <h4 className="text-xs font-bold uppercase tracking-wider text-slate-400">Encargado</h4>
            <div>
              <label className="block text-xs font-semibold text-slate-600 dark:text-slate-300 mb-1">Nombre y apellido</label>
              <input
                type="text"
                value={managerName}
                onChange={e => setManagerName(e.target.value)}
                placeholder="Nombre del encargado"
                className="w-full px-3.5 py-2.5 bg-slate-50 dark:bg-slate-800/80 rounded-xl border border-gray-200 dark:border-slate-700 text-sm font-medium text-slate-800 dark:text-white outline-none focus:ring-2 focus:ring-[#129D44]"
              />
            </div>
            <div>
              <label className="block text-xs font-semibold text-slate-600 dark:text-slate-300 mb-1">Teléfono</label>
              <input
                type="tel"
                value={managerPhone}
                onChange={e => setManagerPhone(e.target.value)}
                placeholder="+54 11 ..."
                className="w-full px-3.5 py-2.5 bg-slate-50 dark:bg-slate-800/80 rounded-xl border border-gray-200 dark:border-slate-700 text-sm font-medium text-slate-800 dark:text-white outline-none focus:ring-2 focus:ring-[#129D44]"
              />
            </div>
            <div>
              <label className="block text-xs font-semibold text-slate-600 dark:text-slate-300 mb-1">Email</label>
              <input
                type="email"
                value={managerEmail}
                onChange={e => setManagerEmail(e.target.value)}
                placeholder="encargado@complejo.com"
                className="w-full px-3.5 py-2.5 bg-slate-50 dark:bg-slate-800/80 rounded-xl border border-gray-200 dark:border-slate-700 text-sm font-medium text-slate-800 dark:text-white outline-none focus:ring-2 focus:ring-[#129D44]"
              />
            </div>
          </div>
        </div>

        <div className="pt-2 flex flex-col gap-2">
          <button
            type="button"
            onClick={handleSave}
            disabled={isSaving}
            className="w-full py-3 rounded-xl bg-[#129D44] hover:bg-emerald-700 text-white font-bold text-sm shadow-md transition-all active:scale-[0.98] cursor-pointer disabled:opacity-50"
          >
            {isSaving ? 'Guardando...' : 'Guardar'}
          </button>
          <button
            type="button"
            onClick={onClose}
            className="w-full py-2.5 rounded-xl text-slate-500 hover:text-slate-700 dark:text-slate-400 font-semibold text-sm cursor-pointer"
          >
            Cancelar
          </button>
        </div>
      </div>
    </div>
  );
}

export default function App() {
  const [activeTab, setActiveTab] = useState<NavTabId>('finance');
  const [isSidebarOpen, setSidebarOpen] = useState(false);
  const [selectedUser, setSelectedUser] = useState<User | null>(null);
  const [selectedMatch, setSelectedMatch] = useState<Match | null>(null);
  const [agendaTicketModalOp, setAgendaTicketModalOp] = useState<OperationDocument | null>(null);
  const [agendaSettleModalTarget, setAgendaSettleTarget] = useState<any | null>(null);
  const [isCreateMatchOpen, setCreateMatchOpen] = useState(false);
  const [isCreateUserOpen, setCreateUserOpen] = useState(false);
  const [isNotificationsOpen, setNotificationsOpen] = useState(false);
  const [cancelModalBooking, setCancelModalBooking] = useState<any | null>(null);
  const [deleteModalBooking, setDeleteModalBooking] = useState<any | null>(null);

  // Estados de modales para soporte, reportes y facturación (control global y retroceso)
  const [showReportsModal, setShowReportsModal] = useState(false);
  const [showDemandStats, setShowDemandStats] = useState(false);
  const [showGlobalSupportModal, setShowGlobalSupportModal] = useState(false);
  const [showPersonalInfoModal, setShowPersonalInfoModal] = useState(false);
  const [isNoticeModalOpen, setIsNoticeModalOpen] = useState(false);
  const [dismissedNoticeKey, setDismissedNoticeKey] = useState<string | null>(null);
  const activeNoticeKeyRef = useRef<string | null>(null);
  const [isPayModalOpen, setIsPayModalOpen] = useState(false);
  const [isMembersModalOpen, setIsMembersModalOpen] = useState(false);
  const [isStagingTestersOpen, setIsStagingTestersOpen] = useState(false);
  const [welcomeCelebration, setWelcomeCelebration] = useState<{
    userName: string;
    complexName: string;
    mode?: 'invite' | 'onboarding';
    trialDays?: number;
  } | null>(null);

  // Unified navigation controller ensuring exact sync and widget reset
  const handleNavigate = useCallback((tabId: NavTabId | string) => {
    const validTab = tabId as NavTabId;
    setActiveTab(validTab);
    setSidebarOpen(false);

    // Reset container and window scroll immediately
    if (typeof window !== 'undefined') {
      window.scrollTo({ top: 0, left: 0, behavior: 'instant' as ScrollBehavior });
      const mainContainer = document.getElementById('main-scroll');
      if (mainContainer) {
        mainContainer.scrollTop = 0;
        mainContainer.scrollLeft = 0;
      }
    }
  }, []);

  // Ensure scroll is reset and read telemetry tracks the active screen when activeTab changes
  useEffect(() => {
    readTelemetry.setActiveScreen(activeTab);
    const mainContainer = document.getElementById('main-scroll');
    if (mainContainer) {
      mainContainer.scrollTop = 0;
      mainContainer.scrollLeft = 0;
    }
  }, [activeTab]);

  // ---------------------------------------------------------------------------
  // GESTO NATIVO DE RETROCESO (MOBILE BACK SWIPE / BACK BUTTON HANDLER)
  // ---------------------------------------------------------------------------
  const closeTopmostLayer = useCallback(() => {
    // Nivel 3: Modales secundarios (capa superior)
    if (isStagingTestersOpen) { setIsStagingTestersOpen(false); return true; }
    if (isMembersModalOpen) { setIsMembersModalOpen(false); return true; }
    if (deleteModalBooking) { setDeleteModalBooking(null); return true; }
    if (cancelModalBooking) { setCancelModalBooking(null); return true; }
    if (selectedUser && selectedMatch) { setSelectedUser(null); return true; }
    if (agendaTicketModalOp) { setAgendaTicketModalOp(null); return true; }
    if (agendaSettleModalTarget) { setAgendaSettleTarget(null); return true; }

    // Nivel 2: Modales y hojas principales
    if (selectedUser) { setSelectedUser(null); return true; }
    if (selectedMatch) { setSelectedMatch(null); return true; }
    if (isCreateMatchOpen) { setCreateMatchOpen(false); return true; }
    if (isCreateUserOpen) { setCreateUserOpen(false); return true; }
    if (isNotificationsOpen) { setNotificationsOpen(false); return true; }
    if (isSidebarOpen) { setSidebarOpen(false); return true; }
    if (showReportsModal) { setShowReportsModal(false); return true; }
    if (showDemandStats) { setShowDemandStats(false); return true; }
    if (showGlobalSupportModal) { setShowGlobalSupportModal(false); return true; }
    if (showPersonalInfoModal) { setShowPersonalInfoModal(false); return true; }
    if (isNoticeModalOpen) {
      if (activeNoticeKeyRef.current) setDismissedNoticeKey(activeNoticeKeyRef.current);
      setIsNoticeModalOpen(false);
      return true;
    }
    if (isPayModalOpen) { setIsPayModalOpen(false); return true; }

    // Nivel 1: Si está en otra pestaña (Agenda, Usuarios, Perfil), retrocede a Finanzas
    if (activeTab !== 'finance') {
      setActiveTab('finance');
      return true;
    }

    // Nivel 0: Todo cerrado y en Finanzas => Permite salir normalmente de la app
    return false;
  }, [
    isStagingTestersOpen, isMembersModalOpen, deleteModalBooking, cancelModalBooking, selectedUser, selectedMatch,
    agendaTicketModalOp, agendaSettleModalTarget, isCreateMatchOpen,
    isCreateUserOpen, isNotificationsOpen, isSidebarOpen, showReportsModal, showDemandStats,
    showGlobalSupportModal, showPersonalInfoModal, isNoticeModalOpen,
    isPayModalOpen, activeTab
  ]);

  const hasOpenLayer = Boolean(
    isStagingTestersOpen || isMembersModalOpen || deleteModalBooking || cancelModalBooking || selectedUser || selectedMatch ||
    agendaTicketModalOp || agendaSettleModalTarget || isCreateMatchOpen ||
    isCreateUserOpen || isNotificationsOpen || isSidebarOpen || showReportsModal || showDemandStats ||
    showGlobalSupportModal || showPersonalInfoModal || isNoticeModalOpen ||
    isPayModalOpen || activeTab !== 'finance'
  );

  const prevLayerRef = useRef(false);

  useEffect(() => {
    if (hasOpenLayer && !prevLayerRef.current) {
      window.history.pushState({ appLayer: true }, '');
    }
    prevLayerRef.current = hasOpenLayer;
  }, [hasOpenLayer]);

  useEffect(() => {
    const handlePopState = () => {
      const closed = closeTopmostLayer();
      if (closed) {
        // Si aún quedan capas abiertas debajo, aseguramos el estado para el siguiente gesto
        window.history.pushState({ appLayer: true }, '');
      }
    };

    window.addEventListener('popstate', handlePopState);
    return () => window.removeEventListener('popstate', handlePopState);
  }, [closeTopmostLayer]);
  
  // Firebase Auth, Active Complex & Database Hook
  const { 
    user, 
    loading,
    isAdmin, 
    environmentAccessStatus,
    isEnvironmentAdmin,
    hasAccess,
    expiredTrialComplex,
    authorizedComplexes,
    authError,
    clearAuthError,
    signInWithGoogle, 
    refreshCurrentUser,
    logout, 
    activeComplexId, 
    activeComplexName,
    activeComplex, 
    collaboratorData,
    billingConfig,
    activeRole,
    isOwner,
    isManager,
    isStaff,
    setActiveComplexId,
    reloadCollaboratorData
  } = useFirebase();

  // Router & URL parameters evaluation
  const [currentPath, setCurrentPath] = useState(() => {
    if (typeof window !== 'undefined') {
      return window.location.pathname;
    }
    return '/';
  });

  const [searchParams, setSearchParams] = useState(() => {
    if (typeof window !== 'undefined') {
      return new URLSearchParams(window.location.search);
    }
    return new URLSearchParams();
  });

  const [activationSuccessBanner, setActivationSuccessBanner] = useState<string | null>(null);
  const [authEntryIntent, setAuthEntryIntent] = useState<AuthEntryIntent>(null);
  const [landingReturnState, setLandingReturnState] = useState<{
    mode: LandingEntryMode;
    email: string;
  }>({ mode: 'options', email: '' });

  useEffect(() => {
    const handlePopState = () => {
      setCurrentPath(window.location.pathname);
      setSearchParams(new URLSearchParams(window.location.search));
    };
    window.addEventListener('popstate', handlePopState);
    return () => window.removeEventListener('popstate', handlePopState);
  }, []);

  const authActionRoute = useMemo(
    () => parseAuthActionParams(currentPath, searchParams),
    [currentPath, searchParams]
  );

  useEffect(() => {
    if (!authActionRoute.isActionPath || authActionRoute.kind !== 'none') return;
    if (!user) {
      setLandingReturnState((prev) => ({ ...prev, mode: 'email_login' }));
    }
    if (typeof window !== 'undefined') {
      window.history.replaceState({}, '', '/');
    }
    setCurrentPath('/');
    setSearchParams(new URLSearchParams());
  }, [authActionRoute.isActionPath, authActionRoute.kind, user]);

  // Detect invitation route /invite/{token}
  let inviteToken = '';
  if (currentPath.startsWith('/invite/')) {
    inviteToken = currentPath.replace('/invite/', '').split('/')[0].split('?')[0].trim();
  } else if (typeof window !== 'undefined' && window.location.hash.includes('/invite/')) {
    const hashPart = window.location.hash.split('/invite/')[1];
    if (hashPart) inviteToken = hashPart.split('?')[0].trim();
  } else if (searchParams.get('token') || searchParams.get('invite')) {
    inviteToken = (searchParams.get('token') || searchParams.get('invite') || '').trim();
  }

  const isOnboardingRoute =
    currentPath.startsWith('/onboarding') || searchParams.get('onboarding') === '1';

  const navigateToHome = useCallback(() => {
    if (typeof window !== 'undefined') {
      window.history.pushState({}, '', '/');
    }
    setCurrentPath('/');
    setSearchParams(new URLSearchParams());
  }, []);

  const handleExitPasswordResetToLogin = useCallback(
    async (email?: string) => {
      if (user) {
        try {
          await logout();
        } catch {}
      }
      const pendingInviteToken = getPendingInviteToken();
      const returnRoute = resolvePostAuthActionReturnRoute({
        hasPendingOnboarding: hasPendingOnboardingAuthSubmission(),
        pendingInviteToken,
      });
      if (returnRoute.startsWith('/invite/')) {
        setAuthEntryIntent(null);
        if (typeof window !== 'undefined') {
          window.history.replaceState({}, '', returnRoute);
        }
        setCurrentPath(returnRoute);
        setSearchParams(new URLSearchParams());
        return;
      }
      setLandingReturnState({
        mode: 'email_login',
        email: String(email || '').trim(),
      });
      setAuthEntryIntent(null);
      if (typeof window !== 'undefined') {
        window.history.replaceState({}, '', '/');
      }
      setCurrentPath('/');
      setSearchParams(new URLSearchParams());
    },
    [logout, user]
  );

  const handleContinueAfterEmailVerification = useCallback(async () => {
    const refreshedUser = await refreshCurrentUser().catch(() => null);
    const activeUser = refreshedUser || user;
    const returnRoute = resolvePostAuthActionReturnRoute({
      hasPendingOnboarding: Boolean(activeUser && hasPendingOnboardingAuthSubmission()),
      pendingInviteToken: getPendingInviteToken(),
    });
    if (returnRoute === '/onboarding') {
      setAuthEntryIntent('register');
      if (typeof window !== 'undefined') {
        window.history.replaceState({}, '', '/onboarding');
      }
      setCurrentPath('/onboarding');
      setSearchParams(new URLSearchParams());
      return;
    }
    if (returnRoute.startsWith('/invite/')) {
      setAuthEntryIntent(null);
      if (typeof window !== 'undefined') {
        window.history.replaceState({}, '', returnRoute);
      }
      setCurrentPath(returnRoute);
      setSearchParams(new URLSearchParams());
      return;
    }

    if (!activeUser) {
      setLandingReturnState({
        mode: 'email_login',
        email: '',
      });
    }
    setAuthEntryIntent(null);
    if (typeof window !== 'undefined') {
      window.history.replaceState({}, '', '/');
    }
    setCurrentPath('/');
    setSearchParams(new URLSearchParams());
  }, [refreshCurrentUser, user]);

  const navigateToOnboarding = useCallback(() => {
    setAuthEntryIntent('register');
    if (typeof window !== 'undefined') {
      window.history.pushState({}, '', '/onboarding');
    }
    setCurrentPath('/onboarding');
    setSearchParams(new URLSearchParams());
  }, []);

  const handleStartRegister = useCallback(() => {
    clearAuthError();
    setAuthEntryIntent('register');
    if (typeof window !== 'undefined') {
      window.history.pushState({}, '', '/onboarding');
    }
    setCurrentPath('/onboarding');
    setSearchParams(new URLSearchParams());
  }, [clearAuthError]);

  const handleLoginWithGoogle = useCallback(async () => {
    clearOnboardingDraft();
    setAuthEntryIntent('login');
    if (isOnboardingRoute) {
      navigateToHome();
    }
    const signedInUser = await signInWithGoogle('landing');
    if (!signedInUser) {
      setAuthEntryIntent(null);
    }
    return signedInUser;
  }, [isOnboardingRoute, navigateToHome, signInWithGoogle]);

  const handleBeforeEmailLogin = useCallback(() => {
    clearOnboardingDraft();
    setAuthEntryIntent('login');
    if (isOnboardingRoute) {
      navigateToHome();
    }
  }, [isOnboardingRoute, navigateToHome]);

  const hasPendingOnboardingSubmission =
    Boolean(user) && isOnboardingRoute && hasPendingOnboardingAuthSubmission();

  const postAuthEntryDestination = useMemo(
    () =>
      resolvePostAuthEntryRoute({
        environment: FIREBASE_ENVIRONMENT,
        isAuthenticated: Boolean(user),
        environmentAccessStatus,
        loading,
        hasAccess,
        activeComplexId,
        collaboratorData,
        expiredTrialComplex: expiredTrialComplex ? { id: expiredTrialComplex.complexId } : null,
        entryIntent: authEntryIntent,
        isOnboardingRoute,
        hasPendingOnboardingSubmission,
      }),
    [
      user,
      environmentAccessStatus,
      loading,
      hasAccess,
      activeComplexId,
      collaboratorData,
      expiredTrialComplex,
      authEntryIntent,
      isOnboardingRoute,
      hasPendingOnboardingSubmission,
    ]
  );

  useEffect(() => {
    if (!user) return;
    if (inviteToken) return;
    if (postAuthEntryDestination === 'loading') return;

    if (postAuthEntryDestination === 'staging_denied') {
      if (authEntryIntent !== null) {
        setAuthEntryIntent(null);
      }
      return;
    }

    if (postAuthEntryDestination === 'onboarding') {
      if (!isOnboardingRoute) {
        if (typeof window !== 'undefined') {
          window.history.pushState({}, '', '/onboarding');
        }
        setCurrentPath('/onboarding');
        setSearchParams(new URLSearchParams());
      }
      return;
    }

    if (postAuthEntryDestination === 'app' || postAuthEntryDestination === 'access_denied') {
      if (isOnboardingRoute) {
        navigateToHome();
      }
      if (authEntryIntent === 'register' && postAuthEntryDestination === 'app') {
        setActivationSuccessBanner(
          'Tu cuenta ya tiene un complejo asociado. Ingresaste con tu acceso actual.'
        );
      }
      if (authEntryIntent !== null) {
        setAuthEntryIntent(null);
      }
    }
  }, [user, postAuthEntryDestination, isOnboardingRoute, authEntryIntent, navigateToHome]);

  // Analytics States
  const [showRetentionStats, setShowRetentionStats] = useState(false);
  const [showFinanceChart, setShowFinanceChart] = useState(false);

  const [isDarkMode, setIsDarkMode] = useState(() => {
    if (typeof window !== 'undefined') {
      try {
        const saved = localStorage.getItem('theme');
        if (saved) return saved === 'dark';
      } catch (e) {}
      return document.documentElement.classList.contains('dark');
    }
    return false;
  });

  useEffect(() => {
    if (isDarkMode) {
      document.documentElement.classList.add('dark');
      try { localStorage.setItem('theme', 'dark'); } catch (e) {}
    } else {
      document.documentElement.classList.remove('dark');
      try { localStorage.setItem('theme', 'light'); } catch (e) {}
    }
  }, [isDarkMode]);

  const toggleDarkMode = () => {
    setIsDarkMode(prev => !prev);
  };

  const [courts, setCourts] = useState<Court[]>([]);
  const [dayBookingsCount, setDayBookingsCount] = useState<number>(0);
  const [financePeriod, setFinancePeriod] = useState<FinancePeriod>('today');
  const [isFinanceAmountsHidden, setIsFinanceAmountsHidden] = useState(false);

  // Enforce today-only view in Finance tab when active role is not owner
  useEffect(() => {
    if (!isOwner && financePeriod !== 'today') {
      setFinancePeriod('today');
    }
  }, [isOwner, financePeriod]);

  const capitalizedTodayDate = useMemo(() => {
    const todayYmd = getTodayYmdInTimeZone(resolveTemporalTimeZone(activeComplex));
    return formatCalendarDateEs(todayYmd, 'weekday_day_month_long');
  }, [activeComplex]);

  // Sincronización puntual (1 doc) de selectedMatch cuando ocurre una mutación mientras está abierto en Agenda
  const unifiedCrmUsersRef = useRef<User[]>([]);
  const selectedMatchId = selectedMatch?.id ? String(selectedMatch.id) : '';
  useEffect(() => {
    if (!activeComplexId || !selectedMatchId) return;
    let cancelled = false;
    return subscribeToBookingsCacheInvalidation(activeComplexId, (event) => {
      if (
        event?.bookingIds &&
        event.bookingIds.length > 0 &&
        !event.bookingIds.includes(selectedMatchId)
      ) {
        return;
      }
      void fetchBookingById(activeComplexId, selectedMatchId, {
        users: unifiedCrmUsersRef.current,
      })
        .then((fresh) => {
          if (cancelled) return;
          if (fresh) {
            setSelectedMatch((prev) =>
              prev && String(prev.id) === selectedMatchId ? fresh : prev
            );
          } else {
            setSelectedMatch((prev) =>
              prev && String(prev.id) === selectedMatchId ? null : prev
            );
          }
        })
        .catch(() => {});
    });
  }, [activeComplexId, selectedMatchId]);

  // Memoized OperationDocument for selectedMatch in Agenda (desacoplado de activeBookings global)
  const selectedMatchOperation = useMemo<OperationDocument | null>(() => {
    if (!selectedMatch || !selectedMatch.id) return null;
    const liveBooking = selectedMatch;
    const bId = String(liveBooking.id);
    const tot = Number(liveBooking.price_total ?? liveBooking.price ?? 0);
    const paid = Number(liveBooking.amount_paid ?? liveBooking.deposit ?? 0);
    const isCancelledBooking =
      liveBooking.status === 'cancelado' ||
      liveBooking.status === 'cancelled' ||
      String((liveBooking as any).paymentStatus || (liveBooking as any).payment_status || '').startsWith('cancelled');
    const pending = isCancelledBooking ? 0 : Math.max(0, tot - paid);
    const resolvedPaymentStatus = isCancelledBooking
      ? ((liveBooking as any).paymentStatus || (liveBooking as any).payment_status || 'cancelled')
      : (pending > 0 ? (paid > 0 ? 'partial' : 'unpaid') : 'paid');

    return {
      id: `${bId}-booking`,
      complexId: (liveBooking as any).complexId || activeComplexId || '',
      ticketCode: (liveBooking as any).ticketCode || `RES-${bId.slice(0, 6).toUpperCase()}`,
      operationType: 'court_booking',
      bookingId: bId,
      responsibleType: 'user',
      userId: (liveBooking as any).userId || liveBooking.host_id || null,
      clientId: (liveBooking as any).userId || liveBooking.host_id || null,
      userName: liveBooking.userName || liveBooking.host_name || 'Organizador',
      clientName: liveBooking.userName || liveBooking.host_name || 'Organizador',
      userPhone: liveBooking.userPhone || liveBooking.clientPhone || liveBooking.host_phone || '',
      clientPhone: liveBooking.userPhone || liveBooking.clientPhone || liveBooking.host_phone || '',
      contractualAmount: tot,
      totalCollected: paid,
      totalRefunded: Number((liveBooking as any).totalRefunded ?? 0),
      netCollected: paid - Number((liveBooking as any).totalRefunded ?? 0),
      retainedAmount: Number((liveBooking as any).retainedAmount ?? 0),
      amountPending: pending,
      paymentStatus: resolvedPaymentStatus as any,
      status: liveBooking.status,
      currentAccountAssigned: !isCancelledBooking && pending > 0,
      currentAccountDebtAmount: isCancelledBooking ? 0 : pending,
      notes: `Reserva · ${liveBooking.court_name || liveBooking.courtName || 'Cancha'}`,
      createdAt: (liveBooking as any).createdAt || liveBooking.date || getTodayYmdInTimeZone(resolveTemporalTimeZone(activeComplex)),
      updatedAt: (liveBooking as any).updatedAt || new Date(),
      createdBy: 'agenda',
      metadata: { originalDoc: liveBooking },
      originalDoc: liveBooking
    };
  }, [selectedMatch, activeComplexId, activeComplex]);

  const [subcollectionObligations, setSubcollectionObligations] = useState<any[]>([]);

  const isEnvironmentAuthorized = !APP_BRANDING.isStaging || environmentAccessStatus === 'authorized';

  // Sincronización en tiempo real estrictamente ligada al complejo asignado del operador autenticado
  useEffect(() => {
    if (!activeComplexId || !user || !isEnvironmentAuthorized) {
      setCourts([]);
      setSubcollectionObligations([]);
      return;
    }

    const unsubCourts = subscribeToCourts(activeComplexId, (firestoreCourts) => {
      setCourts(firestoreCourts);
    });

    // En Staging (Jogo Test) no existen bloqueos ni obligaciones comerciales del ERP
    const unsubObligations = APP_BRANDING.isStaging
      ? () => {}
      : subscribeComplexPaymentObligations(activeComplexId, (items) => {
          setSubcollectionObligations(items);
        });

    return () => {
      unsubCourts();
      unsubObligations();
    };
  }, [activeComplexId, user, isEnvironmentAuthorized]);

  // Aislamiento de estado UI/React en App al cerrar sesión o cambiar de cuenta autenticada
  const lastUiSessionUidRef = useRef<string>(user?.uid || '');
  useEffect(() => {
    const nextUid = user?.uid || '';
    if (lastUiSessionUidRef.current === nextUid) return;
    lastUiSessionUidRef.current = nextUid;

    setSelectedUser(null);
    setSelectedMatch(null);
    setAgendaTicketModalOp(null);
    setAgendaSettleTarget(null);
    setCreateMatchOpen(false);
    setCreateUserOpen(false);
    setNotificationsOpen(false);
    setCancelModalBooking(null);
    setDeleteModalBooking(null);
    setPayTargetObligation(null);
    setDismissedNoticeKey(null);
    setIsNoticeModalOpen(false);
    setIsPayModalOpen(false);
    setIsMembersModalOpen(false);
    setIsStagingTestersOpen(false);
    setForegroundNotification(null);
    setWelcomeCelebration(null);
    setActivationSuccessBanner(null);
    setAuthEntryIntent(null);
    setShowReportsModal(false);
    setShowDemandStats(false);
    setShowGlobalSupportModal(false);
    setShowPersonalInfoModal(false);
    setShowRetentionStats(false);
    setShowFinanceChart(false);
    setDayBookingsCount(0);
    setCourts([]);
    setSubcollectionObligations([]);
    setActiveTab('finance');
    setFinancePeriod('today');
  }, [user?.uid]);

  // ---------------------------------------------------------------------------
  // Notificaciones Push Web (FCM): registro de token y listener foreground
  // ---------------------------------------------------------------------------
  const [foregroundNotification, setForegroundNotification] = useState<{ title: string; body: string } | null>(null);

  useEffect(() => {
    if (!activeComplexId || !user || !isEnvironmentAuthorized) return;

    // Solicitar permiso de notificaciones y guardar token en Firestore
    requestNotificationPermissionAndGetToken(activeComplexId).catch((err) => {
      console.warn('[FCM] Error registrando token FCM:', err);
    });

    // Configurar listener para notificaciones en primer plano con feedback sonoro y visual
    let unsubscribeForeground: (() => void) | undefined;
    initForegroundNotificationListener((payload) => {
      const title = payload?.notification?.title || payload?.data?.title || APP_BRANDING.appName;
      const body = payload?.notification?.body || payload?.data?.body || 'Nueva actualización en tu complejo';

      setForegroundNotification({ title, body });

      // Reproducir sonido oficial de notificación
      try {
        const audio = new Audio('/sounds/efectosonidoexito.mp3');
        audio.play().catch(() => {
          const fallback = new Audio('/efectosonidoexito.mp3');
          fallback.play().catch(() => {});
        });
      } catch {
        // Silenciar si autoplay no está permitido en el navegador
      }

      // Auto-ocultar notificación emergente a los 6 segundos
      setTimeout(() => {
        setForegroundNotification((prev) => (prev?.title === title ? null : prev));
      }, 6000);
    }).then((unsub) => {
      if (typeof unsub === 'function') {
        unsubscribeForeground = unsub;
      }
    });

    return () => {
      if (unsubscribeForeground) unsubscribeForeground();
    };
  }, [activeComplexId, user, isEnvironmentAuthorized]);

  // Clientes compartidos en memoria (cached_only: los selectores usan useDirectoryClientPicker)
  const shouldLoadFullClientsInApp = false;
  const {
    clients: users,
    hiddenClients,
  } = useComplexClients({
    complexId: user && isEnvironmentAuthorized ? activeComplexId : '',
    enabled: Boolean(user && activeComplexId && isEnvironmentAuthorized),
    mode: shouldLoadFullClientsInApp ? 'full' : 'cached_only',
  });

  // Reservas acotadas y paginadas para CRM (el nuevo módulo Usuarios usa proyecciones agregadas)
  const {
    bookings: crmBookings,
    isLoading: isCrmBookingsLoading,
    error: crmBookingsError,
    retry: retryCrmBookings,
  } = useCrmBookings({
    complexId: user && isEnvironmentAuthorized ? activeComplexId : '',
    complexDoc: activeComplex,
    enabled: false,
  });

  // Índice de actividad unificado de jugadores del complejo activo (registrados + organizadores y participantes de reservas)
  const { crmUsers: unifiedCrmUsers, userMetricsMap: unifiedUserMetricsMap } = useMemo(() => {
    const effectiveHidden = hiddenClients.length > 0 ? hiddenClients : getHiddenClientsForComplex(activeComplexId);
    return buildCrmActivityIndex(users, crmBookings, activeComplexId, new Date(), [], effectiveHidden, activeComplex);
  }, [users, hiddenClients, crmBookings, activeComplexId, activeComplex]);
  unifiedCrmUsersRef.current = unifiedCrmUsers;

  // Cálculo desacoplado de obligaciones semanales (Carril B: Turnos de Jogo) sin depender de activeBookings global
  const { obligations: weeklyObligations } = useWeeklyBilling({
    complexId: !APP_BRANDING.isStaging && user && isEnvironmentAuthorized ? activeComplexId : '',
    complexDoc: APP_BRANDING.isStaging ? null : activeComplex,
    subcollectionObligations,
    users,
  });

  // Sincronización automática desacoplada de estado 'jugado' en /bookings mediante consultas acotadas
  usePlayedBookingsSync({
    complexId: user && isEnvironmentAuthorized ? activeComplexId : '',
    complexDoc: activeComplex,
    enabled: Boolean(user && activeComplexId && activeComplex && isEnvironmentAuthorized),
  });

  // Evaluar estado de aviso (Prueba, Carril A: Plan Jogo, Carril B: Turnos de Jogo) y pausa de cuenta
  const billingNoticeState = useMemo<BillingNoticeState>(() => {
    if (APP_BRANDING.isStaging || !activeComplexId || !activeComplex) {
      return {
        type: null,
        noticeTrack: null,
        obligation: null,
        trialDaysRemaining: null,
        isBlockedByDebt: false,
        blockingObligation: null,
        totalDebt: 0,
        totalOverdueDebt: 0,
        unpaidObligations: [],
        overdueObligations: [],
        subscriptionObligations: [],
        commissionObligations: []
      };
    }
    return evaluateBillingNoticeState(activeComplexId, activeComplex, weeklyObligations, new Date(), subcollectionObligations);
  }, [activeComplexId, activeComplex, weeklyObligations, subcollectionObligations]);

  // Estados de control para modales de aviso y pago
  const [payTargetObligation, setPayTargetObligation] = useState<WeeklyPaymentObligation | null>(null);

  const activeNoticeKey = useMemo(() => {
    if (!activeComplexId || !billingNoticeState.type || billingNoticeState.isBlockedByDebt) return null;
    return `${activeComplexId}:${billingNoticeState.type}:${billingNoticeState.noticeTrack || 'none'}:${billingNoticeState.obligation?.id || 'trial'}`;
  }, [activeComplexId, billingNoticeState.type, billingNoticeState.noticeTrack, billingNoticeState.obligation?.id, billingNoticeState.isBlockedByDebt]);

  activeNoticeKeyRef.current = activeNoticeKey;

  useEffect(() => {
    setDismissedNoticeKey(null);
  }, [activeComplexId, billingNoticeState.obligation?.id]);

  // Apertura reactiva del aviso correspondiente según estado en memoria (sin storage)
  useEffect(() => {
    if (activeNoticeKey && dismissedNoticeKey !== activeNoticeKey) {
      setIsNoticeModalOpen(true);
    } else {
      setIsNoticeModalOpen(false);
    }
  }, [activeNoticeKey, dismissedNoticeKey]);

  const handleSidebarAction = (action: string) => {
    if (action === 'demand') setShowDemandStats(true);
    if (action === 'retention') setShowRetentionStats(true);
    if (action === 'chart') setShowFinanceChart(true);
    if (action === 'reports') setShowReportsModal(true);
    if (action === 'support') setShowGlobalSupportModal(true);
    if (action === 'personal_info') setShowPersonalInfoModal(true);
  };

  const handleUserClick = (idOrIdentifier?: number | string | null, candidateObj?: Partial<User> | any) => {
    const strId = idOrIdentifier !== undefined && idOrIdentifier !== null ? String(idOrIdentifier).trim() : '';

    // 1. Si candidateObj ya pertenece explícitamente a la sede activa (o caché/listado unificado)
    if (candidateObj && candidateObj.id && candidateObj.complexId === activeComplexId) {
      const candidateId = String(candidateObj.id);
      const exactInList = unifiedCrmUsers.find(u => String(u.id) === candidateId);
      if (exactInList) {
        setSelectedUser(exactInList);
        return;
      }

      if (!candidateObj.isDerived && !candidateId.startsWith('derived_')) {
        const cachedClient = getCachedClientById(activeComplexId, candidateId);
        const initialUser: User = {
          ...(cachedClient || {}),
          ...candidateObj,
          id: candidateId,
          complexId: activeComplexId,
          isDerived: false,
        } as User;
        setSelectedUser(initialUser);

        if (!cachedClient && activeComplexId) {
          const startGen = getSessionGeneration();
          fetchClientById({
            complexId: activeComplexId,
            clientId: candidateId,
            allowHidden: true,
          })
            .then((res) => {
              if (!isSessionGenerationCurrent(startGen) || !res.client) return;
              const docData = res.client as Record<string, any>;
              setSelectedUser((prev) => {
                if (!prev || String(prev.id) !== candidateId) return prev;
                return {
                  ...prev,
                  ...docData,
                  id: candidateId,
                  complexId: activeComplexId,
                  isDerived: false,
                  gender: toCanonicalGender(docData.gender || docData.sexo || prev.gender),
                } as User;
              });
            })
            .catch((err) => console.warn('[handleUserClick] Registered user point hydration error:', err));
        }
        return;
      }
    }

    const rawPhone = candidateObj?.phone || candidateObj?.userPhone || candidateObj?.clientPhone || candidateObj?.host_phone || (strId.startsWith('phone_') ? strId.slice(6) : strId);
    const rawEmail = candidateObj?.email || candidateObj?.userEmail || candidateObj?.clientEmail;
    const normPhone = normalizePhoneNumber(rawPhone);
    const rawName = candidateObj?.name || candidateObj?.userName || candidateObj?.clientName || candidateObj?.host_name || (isGenericPlaceholderName(strId) ? '' : strId);
    const validName = (rawName && typeof rawName === 'string' && !isGenericPlaceholderName(rawName))
      ? rawName.trim()
      : (normPhone ? `Cliente (${rawPhone})` : 'Jugador');
    const validPhone = rawPhone && typeof rawPhone === 'string' && rawPhone !== validName && !rawPhone.startsWith('player_') ? rawPhone.trim() : '';
    const validEmail = rawEmail || '';

    // 2. Prioridad absoluta: resolver contra la ficha local de la sede activa mediante findMatchingLocalUser
    // (Local UID -> Canonical ERP ID -> Historical IDs -> Normalized Phone -> Clean Email)
    const matchedLocal = findMatchingLocalUser(unifiedCrmUsers, {
      id: strId || (candidateObj?.id ? String(candidateObj.id) : undefined),
      canonicalId: candidateObj?.canonicalId || candidateObj?.canonicalUserId || candidateObj?.personId || candidateObj?.erpUserId,
      historicalId: candidateObj?.historicalId,
      historicalIds: candidateObj?.historicalIds,
      phone: rawPhone,
      email: rawEmail,
    }, activeComplexId);

    const isFromJogoBooking = Boolean(
      candidateObj?.createdSource === 'jogo' ||
      candidateObj?.originSource === 'jogo' ||
      candidateObj?.acquisitionChannel === 'Jogo' ||
      (candidateObj as any)?.isExternalBooking ||
      (candidateObj as any)?.externalBooking ||
      (candidateObj as any)?.source === 'jogo'
    );

    const resolveAcquisitionChannel = (base?: string, cand?: string): string | undefined => {
      if (isFromJogoBooking) return 'Jogo';
      if (base === 'Jogo' || cand === 'Jogo') return 'Jogo';
      if (base && base !== 'Reserva') return base;
      if (cand && cand !== 'Reserva') return cand;
      return undefined;
    };

    if (matchedLocal) {
      const mergedUser: User = {
        ...matchedLocal,
        gender: toCanonicalGender(matchedLocal.gender || candidateObj?.gender || candidateObj?.sexo),
        birthDate: matchedLocal.birthDate || candidateObj?.birthDate || candidateObj?.birthdate || candidateObj?.fechaNacimiento || '',
        address: matchedLocal.address || candidateObj?.address || candidateObj?.direccion || '',
        city: matchedLocal.city || candidateObj?.city || candidateObj?.ciudad || '',
        preferredFoot: matchedLocal.preferredFoot || candidateObj?.preferredFoot || candidateObj?.pieHabil || candidateObj?.piernaHabil || '',
        phone: matchedLocal.phone || validPhone || '',
        email: matchedLocal.email || validEmail || '',
        acquisitionChannel: resolveAcquisitionChannel(matchedLocal.acquisitionChannel, candidateObj?.acquisitionChannel),
      };
      setSelectedUser(mergedUser);
      return;
    }

    // 3. Si no existe ficha en el padrón, construir ficha derivada en memoria usando únicamente los datos disponibles

    // ID estable para la ficha derivada en memoria
    const derivedId = normPhone
      ? `derived_phone_${normPhone}`
      : (strId && strId.startsWith('derived_') ? strId : `derived_player_${Date.now()}`);

    const derivedUser: User = {
      id: derivedId,
      name: validName,
      phone: validPhone,
      email: validEmail || (normPhone ? `${normPhone}@sin-correo.com` : ''),
      complexId: activeComplexId,
      isDerived: true,
      isActivated: true,
      category: candidateObj?.category || 'invitado',
      skill_level: candidateObj?.skill_level || 'Amateur',
      notes: 'Participante registrado en reservas del complejo',
      canonicalId: candidateObj?.canonicalId || candidateObj?.canonicalUserId || candidateObj?.personId || candidateObj?.erpUserId || (candidateObj?.userId ? String(candidateObj.userId) : undefined),
      canonicalName: candidateObj?.canonicalName,
      historicalId: candidateObj?.historicalId,
      historicalIds: candidateObj?.historicalIds,
      gender: toCanonicalGender(candidateObj?.gender || candidateObj?.sexo),
      birthDate: candidateObj?.birthDate || candidateObj?.birthdate || candidateObj?.fechaNacimiento || '',
      address: candidateObj?.address || candidateObj?.direccion || '',
      city: candidateObj?.city || candidateObj?.ciudad || '',
      preferredFoot: candidateObj?.preferredFoot || candidateObj?.pieHabil || candidateObj?.piernaHabil || '',
      acquisitionChannel: isFromJogoBooking ? 'Jogo' : ((candidateObj?.acquisitionChannel && candidateObj.acquisitionChannel !== 'Reserva') ? candidateObj.acquisitionChannel : undefined),
      acquisitionDate: candidateObj?.acquisitionDate || candidateObj?.createdAt || candidateObj?.date,
    };

    setSelectedUser(derivedUser);

    const targetComplexId = String(activeComplexId || '').trim();
    const candidateCanonId =
      candidateObj?.canonicalId ||
      candidateObj?.canonicalUserId ||
      candidateObj?.personId ||
      candidateObj?.erpUserId ||
      '';
    const lookupLocalDocId =
      !isFromJogoBooking &&
      !candidateObj?.isDerived &&
      strId &&
      !strId.startsWith('phone_') &&
      !strId.startsWith('derived_')
        ? strId
        : null;
    if ((lookupLocalDocId || validPhone || candidateCanonId) && targetComplexId) {
      const startGen = getSessionGeneration();
      const applyResolvedClient = (u: Record<string, any>) => {
        if (!isSessionGenerationCurrent(startGen)) return;
        setSelectedUser(prev => {
          if (!prev || String(prev.id) !== derivedId) return prev;
          return {
            ...prev,
            gender: toCanonicalGender(prev.gender || u.gender || u.sexo),
            birthDate: prev.birthDate || u.birthDate || u.birthdate || u.fechaNacimiento || '',
            address: prev.address || u.address || u.direccion || '',
            city: prev.city || u.city || u.ciudad || '',
            preferredFoot: prev.preferredFoot || u.preferredFoot || u.pieHabil || u.piernaHabil || '',
            phone: prev.phone || u.phone || '',
            email: (prev.email && !prev.email.includes('@sin-correo.com')) ? prev.email : (u.email || prev.email || ''),
            acquisitionChannel: (isFromJogoBooking || prev.acquisitionChannel === 'Jogo' || u.acquisitionChannel === 'Jogo' || u.createdSource === 'jogo')
              ? 'Jogo'
              : (prev.acquisitionChannel && prev.acquisitionChannel !== 'Reserva' 
                  ? prev.acquisitionChannel 
                  : (u.acquisitionChannel && u.acquisitionChannel !== 'Reserva' ? u.acquisitionChannel : prev.acquisitionChannel)),
            acquisitionDate: prev.acquisitionDate || u.acquisitionDate || u.createdAt || prev.acquisitionDate,
          };
        });
      };

      const runScopedPhoneOrCanonLookup = () =>
        validPhone || candidateCanonId
          ? findClientByPhone({
              complexId: targetComplexId,
              phone: validPhone || '',
              canonicalId: candidateCanonId ? String(candidateCanonId) : undefined,
              includeHidden: true,
            }).then(phoneRes => phoneRes.client)
          : Promise.resolve(null);

      const lookupPromise = lookupLocalDocId
        ? fetchClientById({
            complexId: targetComplexId,
            clientId: String(lookupLocalDocId),
            allowHidden: true,
          })
            .then(res => (res.client ? res.client : runScopedPhoneOrCanonLookup()))
            .catch(err => {
              const code = String(err?.code || '').toLowerCase();
              if (code.includes('permission-denied')) {
                return runScopedPhoneOrCanonLookup();
              }
              throw err;
            })
        : runScopedPhoneOrCanonLookup();

      lookupPromise
        .then(clientDoc => {
          if (clientDoc) {
            applyResolvedClient(clientDoc as Record<string, any>);
          }
        })
        .catch(err => console.warn('[handleUserClick] Canonical user lookup error:', err));
    }
  };

  const handleDeleteUser = async (id: number | string) => {
    try {
      if (String(id).startsWith('derived_')) {
        setSelectedUser(null);
        return;
      }
      await deleteClientInFirestore(id, activeComplexId);
      setSelectedUser(null);
    } catch (e) {
      console.error(e);
      throw e;
    }
  };

  const handleUserUpdated = (updatedUser: User) => {
    setSelectedUser(prev => prev ? { ...prev, ...updatedUser } : updatedUser);
    if (activeComplexId && updatedUser?.id && !String(updatedUser.id).startsWith('derived_')) {
      patchClientInCache(activeComplexId, String(updatedUser.id), updatedUser as Record<string, any>, {
        reason: 'user_detail_updated',
      });
    }
  };

  const handleCreateMatch = async (bookingData: any) => {
    try {
      const selectedCourt = courts.find(c => String(c.id) === String(bookingData.courtId || bookingData.court_id));
      const resolvedCourtId = String(bookingData.courtId || bookingData.court_id || selectedCourt?.id || '').trim();
      if (!resolvedCourtId) {
        throw new Error('Debes seleccionar una cancha válida antes de confirmar la reserva.');
      }

      const payload = {
        complexId: activeComplexId,
        complexName: activeComplexName || '',
        courtId: resolvedCourtId,
        court_id: resolvedCourtId,
        courtName: bookingData.courtName || selectedCourt?.name || 'Cancha 1',
        date: bookingData.date,
        startTime: bookingData.startTime || bookingData.time || '18:00',
        endTime: bookingData.endTime || '19:00',
        durationMinutes: Number(bookingData.durationMinutes) || 60,
        price: Number(bookingData.price ?? bookingData.price_total ?? selectedCourt?.price ?? selectedCourt?.price_per_hour ?? 0),
        deposit: Number(bookingData.deposit ?? bookingData.amount_paid ?? 0),
        amount_paid: Number(bookingData.amount_paid ?? bookingData.deposit ?? 0),
        hostAmountPaid: Number(bookingData.hostAmountPaid ?? bookingData.amount_paid ?? bookingData.deposit ?? 0),
        host_amount_paid: Number(bookingData.host_amount_paid ?? bookingData.amount_paid ?? bookingData.deposit ?? 0),
        status: bookingData.status || 'confirmado',
        paymentStatus: bookingData.paymentStatus || (Number(bookingData.deposit || 0) >= Number(bookingData.price || 0) && Number(bookingData.price || 0) > 0 ? 'pagado' : Number(bookingData.deposit || 0) > 0 ? 'seña' : 'pendiente'),
        userId: bookingData.userId ? String(bookingData.userId) : '0',
        userName: bookingData.userName || bookingData.clientName || 'Cliente',
        userPhone: bookingData.userPhone || bookingData.clientPhone || '',
        userEmail: bookingData.userEmail || bookingData.clientEmail || '',
        notes: bookingData.notes || '',
        ...(bookingData.payments ? { payments: bookingData.payments } : {}),
        ...(bookingData.canonicalId ? { canonicalId: bookingData.canonicalId } : {}),
        ...(bookingData.canonicalName ? { canonicalName: bookingData.canonicalName } : {}),
        ...(bookingData.historicalId ? { historicalId: bookingData.historicalId } : {}),
        ...(Array.isArray(bookingData.historicalIds) && bookingData.historicalIds.length > 0 ? { historicalIds: bookingData.historicalIds } : {}),
        ownerId: auth.currentUser?.uid || '',
        adminId: ''
      };

      // Direct write to canonical Firestore 'bookings' collection
      await createBookingInFirestore(payload);
    } catch (err) {
      console.error('[Firestore] Error creating booking:', err);
      throw err;
    }
  };

  const handleCreateUser = async (data: any): Promise<string> => {
    const complexIdTarget = String(activeComplexId || data?.complexId || '').trim();
    if (!complexIdTarget) {
      throw new Error('No hay un complejo activo seleccionado para registrar el usuario.');
    }
    const createdId = await persistClientRegistration(complexIdTarget, {
      ...data,
      complexName: activeComplexName || data?.complexName || '',
      ownerId: auth.currentUser?.uid || data?.ownerId || '',
    });
    return createdId;
  };

  const handleUpdateStatus = async (id: number | string, status: string) => {
    try {
      await updateBookingInFirestore(id, { 
        status: status as any,
        payment_status: status === 'paid' ? 'paid' : status === 'cancelled' ? 'cancelled' : 'pending'
      });
    } catch (e) {
      console.warn('Error updating booking in Firestore:', e);
    }
  };

  // 0. Enlaces de acción de Firebase Auth (recuperación de contraseña / verificación de correo)
  if (
    authActionRoute.kind === 'reset_password' ||
    authActionRoute.kind === 'invalid_reset_request'
  ) {
    return (
      <PasswordResetConfirmView
        oobCode={authActionRoute.oobCode}
        initialInvalid={authActionRoute.kind === 'invalid_reset_request'}
        onGoToLogin={handleExitPasswordResetToLogin}
      />
    );
  }

  if (authActionRoute.kind === 'verify_email') {
    return (
      <EmailVerificationActionView
        oobCode={authActionRoute.oobCode}
        onContinue={handleContinueAfterEmailVerification}
      />
    );
  }

  // 1. Pantalla de carga mientras se verifica el estado de autenticación de Firebase
  if (loading && !(isOnboardingRoute && !user)) {
    return (
      <div className="fixed inset-0 z-[100] w-full h-[100dvh] bg-[#129D44] flex items-center justify-center select-none">
        <div className="w-8 h-8 border-3 border-white/25 border-t-white rounded-full animate-spin" />
      </div>
    );
  }

  const effectivePendingInviteToken = inviteToken || getPendingInviteToken();

  // Gate estricto de entorno Staging previo a rutas protegidas o invitaciones
  if (APP_BRANDING.isStaging && user && environmentAccessStatus !== 'authorized') {
    return (
      <AccessDeniedView
        isDarkMode={isDarkMode}
        hasPendingOnboardingDraft={hasPendingOnboardingAuthSubmission()}
        pendingInviteToken={effectivePendingInviteToken}
        onReturnToOnboarding={() => {
          clearPendingOnboardingAuthFlags();
          navigateToOnboarding();
        }}
        onContinuePendingOnboarding={navigateToOnboarding}
        onPrepareSwitchAccountOnboarding={navigateToOnboarding}
        onReturnToInvite={() => {
          if (!effectivePendingInviteToken) return;
          const nextPath = `/invite/${effectivePendingInviteToken}`;
          if (typeof window !== 'undefined') {
            window.history.pushState({}, '', nextPath);
          }
          setCurrentPath(nextPath);
          setSearchParams(new URLSearchParams());
        }}
        onCancelPendingInvite={() => {
          clearInviteDraft();
          setAuthEntryIntent(null);
          navigateToHome();
        }}
        onExitToLanding={() => {
          clearOnboardingDraft();
          setAuthEntryIntent(null);
          navigateToHome();
        }}
      />
    );
  }

  // 1. Ruta /invite/{token} para primera vinculación segura
  if (inviteToken) {
    return (
      <InviteView
        token={inviteToken}
        isDarkMode={isDarkMode}
        onNavigateHome={() => {
          clearInviteDraft();
          window.history.pushState({}, '', '/');
          setCurrentPath('/');
          setSearchParams(new URLSearchParams());
        }}
        onSuccess={(newComplexId, complexName, meta) => {
          clearInviteDraft();
          try {
            localStorage.setItem('activeComplexId', newComplexId);
          } catch {}
          setActiveComplexId(newComplexId);
          window.history.pushState({}, '', '/');
          setCurrentPath('/');
          setSearchParams(new URLSearchParams());
          setActiveTab('schedule');
          if (meta?.isMemberInvite || (meta?.role && meta.role !== 'owner')) {
            setActivationSuccessBanner(`¡Te sumaste al equipo de "${complexName}"!`);
          } else {
            setActivationSuccessBanner(`¡Bienvenido! Has tomado el control del complejo "${complexName}".`);
            setWelcomeCelebration({
              userName: user?.displayName || user?.email?.split('@')[0] || 'Administrador',
              complexName: complexName || 'tu complejo'
            });
          }
        }}
      />
    );
  }

  // 2A. Flujo de alta autónoma (Mi complejo -> Mis datos -> Bienvenida -> Continuar con Google)
  if (postAuthEntryDestination === 'onboarding') {
    return (
      <Suspense
        fallback={
          <div className="fixed inset-0 z-[100] w-full h-[100dvh] bg-[#129D44] flex items-center justify-center select-none">
            <div className="w-8 h-8 border-3 border-white/25 border-t-white rounded-full animate-spin" />
          </div>
        }
      >
        <OnboardingComplexView
          user={user}
          environment={FIREBASE_ENVIRONMENT}
          environmentAccessStatus={environmentAccessStatus}
          authLoading={loading}
          authError={authError}
          collaboratorData={collaboratorData}
          expiredTrialComplex={expiredTrialComplex ? { id: expiredTrialComplex.complexId } : null}
          hasExistingAccess={Boolean(hasAccess && activeComplexId)}
          onAuthenticateWithGoogle={() => signInWithGoogle('onboarding')}
          onRefreshAuthUser={refreshCurrentUser}
          onLogout={logout}
          onClearAuthError={clearAuthError}
          onCancel={() => {
            clearOnboardingDraft();
            setAuthEntryIntent(null);
            navigateToHome();
          }}
          onSuccess={async (result) => {
            try {
              localStorage.setItem('activeComplexId', result.complexId);
            } catch {}
            clearOnboardingDraft();
            setAuthEntryIntent(null);
            await reloadCollaboratorData(result.complexId);
            navigateToHome();
            setActiveTab('schedule');
            setWelcomeCelebration({
              userName: user?.displayName || user?.email?.split('@')[0] || 'Propietario',
              complexName: result.complexName || 'tu complejo',
              mode: 'onboarding',
              trialDays: 7,
            });
          }}
        />
      </Suspense>
    );
  }

  // 2B. Si el usuario no está autenticado => Renderizar Landing / Login View
  if (!user) {
    return (
      <LandingAuthView
        key={`${landingReturnState.mode}:${landingReturnState.email}`}
        onStartRegister={handleStartRegister}
        onLoginWithGoogle={handleLoginWithGoogle}
        onSignInWithGoogle={signInWithGoogle}
        onBeforeEmailLogin={handleBeforeEmailLogin}
        initialEntryMode={landingReturnState.mode}
        initialEmail={landingReturnState.email}
        isDarkMode={isDarkMode}
        onToggleDarkMode={toggleDarkMode}
      />
    );
  }

  // 3. Usuario autenticado pero SIN ACCESO autorizada (sin memberships válidas, prueba finalizada o complex con clientStatus inactive/paused)
  if (!hasAccess || !activeComplexId) {
    return (
      <AccessDeniedView
        isDarkMode={isDarkMode}
        hasPendingOnboardingDraft={hasPendingOnboardingAuthSubmission()}
        pendingInviteToken={effectivePendingInviteToken}
        onStartOnboarding={navigateToOnboarding}
        onReturnToOnboarding={() => {
          clearPendingOnboardingAuthFlags();
          navigateToOnboarding();
        }}
        onContinuePendingOnboarding={navigateToOnboarding}
        onPrepareSwitchAccountOnboarding={navigateToOnboarding}
        onReturnToInvite={() => {
          if (!effectivePendingInviteToken) return;
          const nextPath = `/invite/${effectivePendingInviteToken}`;
          if (typeof window !== 'undefined') {
            window.history.pushState({}, '', nextPath);
          }
          setCurrentPath(nextPath);
          setSearchParams(new URLSearchParams());
        }}
        onCancelPendingInvite={() => {
          clearInviteDraft();
          setAuthEntryIntent(null);
          navigateToHome();
        }}
        onExitToLanding={() => {
          clearOnboardingDraft();
          setAuthEntryIntent(null);
          navigateToHome();
        }}
      />
    );
  }

  // CASO E: Cuenta en pausa (Plan Jogo vencido tras 3 días de gracia o bloqueo manual del ERP — nunca aplica en Staging)
  if (!APP_BRANDING.isStaging && billingNoticeState.isBlockedByDebt) {
    return (
      <>
        <AccessDeniedView
          isDarkMode={isDarkMode}
          isBlockedByDebt={billingNoticeState.isBlockedByDebt}
          blockingObligation={billingNoticeState.blockingObligation}
          overdueObligations={billingNoticeState.overdueObligations}
          totalOverdueDebt={billingNoticeState.totalOverdueDebt}
          unpaidObligations={billingNoticeState.unpaidObligations}
          totalDebt={billingNoticeState.totalDebt}
          billingConfig={billingConfig}
          complexName={activeComplexName}
          onOpenPayModal={() => {
            setPayTargetObligation(billingNoticeState.blockingObligation);
            setIsPayModalOpen(true);
          }}
        />
        {isPayModalOpen && (
          <PayBalanceModal
            isOpen={isPayModalOpen}
            onClose={() => setIsPayModalOpen(false)}
            obligation={payTargetObligation || billingNoticeState.blockingObligation}
            unpaidObligations={billingNoticeState.overdueObligations.length > 0 ? billingNoticeState.overdueObligations : billingNoticeState.unpaidObligations}
            totalDebt={billingNoticeState.totalOverdueDebt > 0 ? billingNoticeState.totalOverdueDebt : billingNoticeState.totalDebt}
            billingConfig={billingConfig}
            complexName={activeComplexName}
          />
        )}
      </>
    );
  }

  return (
    <POSCartProvider complexId={activeComplexId}>
      <div className={cn(
        "flex w-full h-[100dvh] overflow-hidden font-sans text-slate-900 dark:text-slate-100 transition-colors",
        (activeTab === 'finance' || activeTab === 'schedule' || activeTab === 'users')
          ? "bg-[#F4F5F7] dark:bg-slate-950"
          : "bg-white dark:bg-slate-950"
      )}>
      {(isOwner || (APP_BRANDING.isStaging && isEnvironmentAdmin)) && (
        <Sidebar 
          active={activeTab} 
          onNavigate={handleNavigate}
          onAction={handleSidebarAction} 
          isOpen={isSidebarOpen}
          onClose={() => setSidebarOpen(false)}
          isDarkMode={isDarkMode}
          onToggleDarkMode={toggleDarkMode}
          activeComplex={activeComplex}
          user={user}
          collaboratorData={collaboratorData}
          onLogout={logout}
          isOwner={isOwner}
          onOpenMembers={() => setIsMembersModalOpen(true)}
          isStagingAdmin={isEnvironmentAdmin}
          onOpenStagingTesters={() => setIsStagingTestersOpen(true)}
          authorizedComplexes={authorizedComplexes}
          activeComplexId={activeComplexId}
          onSelectComplex={setActiveComplexId}
          onStartOnboarding={navigateToOnboarding}
          onOpenActivation={() => {
            window.history.pushState({}, '', '/activar');
            setCurrentPath('/activar');
          }}
        />
      )}

      <div className="flex-1 flex flex-col overflow-hidden relative">
        {/* Header */}
        <header className={cn(
          "h-16 md:h-20 flex items-center justify-between px-4 md:px-6 transition-colors",
          (activeTab === 'finance' || activeTab === 'schedule' || activeTab === 'users')
            ? "absolute top-0 inset-x-0 z-30 pointer-events-none text-[#535353] dark:text-slate-100"
            : activeTab === 'profile'
              ? "relative z-20 bg-[#f4f5f7] dark:bg-slate-900 text-slate-700 dark:text-slate-100 border-b border-transparent"
              : "relative z-20 bg-[#129D44] dark:bg-[#129D44] text-white"
        )}>
          {(activeTab === 'finance' || activeTab === 'schedule' || activeTab === 'users') && (
            <div
              aria-hidden="true"
              className={cn(
                "pointer-events-none absolute inset-x-0 top-0 h-20 md:h-24 -z-10 backdrop-blur-[6px] [mask-image:linear-gradient(to_bottom,black_0%,black_58%,transparent_100%)] [-webkit-mask-image:linear-gradient(to_bottom,black_0%,black_58%,transparent_100%)]",
                "bg-[#F4F5F7]/95 dark:bg-slate-950/95"
              )}
            />
          )}
          <div className={cn("flex items-center gap-3 sm:gap-3.5 min-w-0", (activeTab === 'finance' || activeTab === 'schedule' || activeTab === 'users') && "pointer-events-auto")}>
            {(isOwner || (APP_BRANDING.isStaging && isEnvironmentAdmin)) && (
              <button 
                type="button" 
                onClick={() => setSidebarOpen(true)} 
                className={cn(
                  "lg:hidden p-1 -ml-1 cursor-pointer transition-colors shrink-0",
                  (activeTab === 'finance' || activeTab === 'schedule' || activeTab === 'users')
                    ? "text-[#111827] dark:text-slate-100 hover:text-black"
                    : activeTab === 'profile'
                      ? "text-slate-600 dark:text-slate-100 hover:text-slate-800"
                      : "text-white hover:text-white/80"
                )} 
                aria-label="Abrir menú lateral"
              >
                <Menu size={(activeTab === 'finance' || activeTab === 'schedule' || activeTab === 'users') ? 24 : activeTab === 'profile' ? 30 : 32} strokeWidth={2.5} />
              </button>
            )}
            {(activeTab === 'finance' || activeTab === 'schedule' || activeTab === 'users' || APP_BRANDING.isStaging) && (
              APP_BRANDING.isStaging ? (
                <div className="w-8 h-8 md:w-9 md:h-9 rounded-[6px] bg-white border border-slate-200 dark:border-slate-700 flex items-center justify-center p-0.5 shrink-0 select-none shadow-xs">
                  <img
                    src={APP_BRANDING.headerIconSrc}
                    onError={(e) => {
                      const target = e.currentTarget;
                      const fallback = APP_BRANDING.headerIconFallbacks[0];
                      if (fallback && !target.src.includes(fallback)) {
                        target.src = fallback;
                      }
                    }}
                    alt="Jogo"
                    className="w-full h-full object-contain rounded-[4px] pointer-events-none"
                  />
                </div>
              ) : (
                <div className="w-8 h-8 md:w-9 md:h-9 rounded-[6px] bg-[#129D44] flex items-center justify-center px-1.5 shrink-0 select-none">
                  <img
                    src={APP_BRANDING.headerIconSrc}
                    onError={(e) => {
                      const target = e.currentTarget;
                      if (!target.src.includes('logo-white.png')) {
                        target.src = '/logo-white.png';
                      }
                    }}
                    alt={APP_BRANDING.appName}
                    className="w-full h-auto object-contain pointer-events-none"
                  />
                </div>
              )
            )}
            <div className="flex flex-col min-w-0">
              {activeTab !== 'schedule' && (
                <h2 className={cn(
                  (activeTab === 'finance' || activeTab === 'users')
                    ? "text-[14px] md:text-base font-bold text-[#535353] dark:text-slate-100 tracking-tight leading-tight truncate"
                    : activeTab === 'profile'
                      ? "text-2xl sm:text-3xl font-bold text-slate-600 dark:text-slate-100 tracking-tight leading-tight"
                      : "text-[22px] md:text-[26px] font-bold tracking-tight leading-tight text-white"
                )}>
                  {
                    (activeTab === 'finance' || activeTab === 'users') ? capitalizedTodayDate :
                    activeTab === 'profile' ? 'Mí perfil' :
                    activeTab === 'analytics' ? 'Analíticas' : activeTab}
                </h2>
              )}
              {activeTab !== 'users' && activeTab !== 'schedule' && activeTab !== 'finance' && activeTab !== 'profile' && authorizedComplexes.length > 1 ? (
                <div className="relative inline-block mt-0.5">
                  <select
                    value={activeComplexId || ''}
                    onChange={(e) => setActiveComplexId(e.target.value)}
                    className="text-xs bg-black/25 hover:bg-black/35 text-white font-semibold rounded-lg px-2 py-0.5 pr-5 border border-white/20 outline-none cursor-pointer appearance-none"
                    title="Cambiar entre tus complejos deportivos autorizados"
                  >
                    {authorizedComplexes.map((c, cIdx) => (
                      <option key={`${c.complexId}-${cIdx}`} value={c.complexId} className="bg-slate-900 text-white">
                        {c.complexName}
                      </option>
                    ))}
                  </select>
                  <ChevronDown size={11} className="absolute right-1.5 top-1/2 -translate-y-1/2 text-white/80 pointer-events-none" />
                </div>
              ) : (activeTab !== 'users' && activeTab !== 'schedule' && activeTab !== 'finance' && activeTab !== 'profile' && activeComplex?.name) ? (
                <div className="flex items-center gap-1.5 text-xs text-emerald-100 font-medium">
                  <span className="w-1.5 h-1.5 rounded-full bg-emerald-200 animate-pulse" />
                  <span className="truncate max-w-[200px]">{activeComplex.name}</span>
                </div>
              ) : null}
            </div>
          </div>
          <div className={cn("flex items-center gap-2 sm:gap-4 shrink-0", (activeTab === 'finance' || activeTab === 'schedule' || activeTab === 'users') && "pointer-events-auto")}>
            {(activeTab === 'users' || activeTab === 'schedule') ? (
              null
            ) : activeTab === 'finance' ? (
              <button
                type="button"
                onClick={() => setIsFinanceAmountsHidden(prev => !prev)}
                aria-label={isFinanceAmountsHidden ? 'Mostrar montos financieros' : 'Ocultar montos financieros'}
                aria-pressed={isFinanceAmountsHidden}
                title={isFinanceAmountsHidden ? 'Mostrar montos' : 'Ocultar montos'}
                className="min-w-[40px] min-h-[40px] -mr-2 flex items-center justify-center rounded-full text-[#535353] hover:text-black dark:text-slate-300 dark:hover:text-white hover:bg-black/[0.04] dark:hover:bg-slate-800 transition-colors cursor-pointer"
              >
                {isFinanceAmountsHidden ? (
                  <EyeOff size={15} strokeWidth={2} />
                ) : (
                  <Eye size={15} strokeWidth={2} />
                )}
              </button>
            ) : activeTab === 'profile' ? (
              null
            ) : (
              <>
                {/* Perfil del operador autenticado & Cerrar Sesión */}
                <div className="flex items-center gap-2 bg-white/15 dark:bg-black/20 hover:bg-white/25 transition-all rounded-full py-1 pl-1.5 pr-2.5 border border-white/20 text-white shadow-sm">
                  {user?.photoURL ? (
                    <img src={user.photoURL} alt={user.displayName || 'Usuario'} className="w-7 h-7 rounded-full object-cover border border-white/40" />
                  ) : (
                    <div className="w-7 h-7 rounded-full bg-white/20 flex items-center justify-center font-bold text-xs uppercase text-white">
                      {user?.displayName?.[0] || user?.email?.[0] || 'U'}
                    </div>
                  )}
                  <div className="hidden md:flex flex-col text-left">
                    <span className="text-xs font-semibold leading-tight truncate max-w-[120px]">{user?.displayName || user?.email?.split('@')[0]}</span>
                    {isAdmin && <span className="text-[9px] uppercase tracking-wider text-emerald-200 font-bold">Admin</span>}
                  </div>
                  <button
                    type="button"
                    onClick={logout}
                    title="Cerrar sesión"
                    className="p-1 hover:text-red-200 transition-colors ml-0.5 cursor-pointer text-white/90"
                    aria-label="Cerrar sesión"
                  >
                    <LogOut size={16} />
                  </button>
                </div>

                {/* Night mode toggle button in Header */}
                <button 
                  type="button" 
                  onClick={(e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    toggleDarkMode();
                  }} 
                  title={isDarkMode ? "Modo nocturno: Prendido (clic para apagar)" : "Modo nocturno: Apagado (clic para prender)"}
                  className="text-white hover:bg-white/20 p-2 rounded-full transition-colors flex items-center justify-center cursor-pointer relative"
                  aria-label="Alternar modo nocturno"
                >
                  {isDarkMode ? (
                    <Moon size={22} className="text-yellow-300 fill-yellow-300/30" />
                  ) : (
                    <Sun size={22} className="text-white hover:text-yellow-200" />
                  )}
                </button>

                <button type="button" onClick={() => setNotificationsOpen(true)} className="text-white hover:bg-white/20 p-2 rounded-full transition-colors relative cursor-pointer" aria-label="Notificaciones">
                  <Bell size={24} />
                  <div className="absolute top-1 right-1 w-2.5 h-2.5 bg-red-500 rounded-full border-2 border-[#129D44]"></div>
                </button>
              </>
            )}
          </div>
        </header>

        {/* Content */}
        <main 
          id="main-scroll" 
          className={cn(
            "flex-1 relative", 
            (activeTab === 'finance' || activeTab === 'schedule' || activeTab === 'users')
              ? "bg-[#F4F5F7] dark:bg-slate-950 pt-16 md:pt-20 px-3 md:px-6 pb-0 overflow-y-auto flex flex-col"
              : "bg-[#f0f2f5] dark:bg-slate-900 pt-0 px-3 md:px-6 pb-24 lg:pb-6 overflow-y-auto" 
          )}
        >
          {activationSuccessBanner && (
            <div className="mt-3 p-4 bg-emerald-500/15 border border-emerald-500/40 rounded-2xl flex items-center justify-between text-emerald-950 dark:text-emerald-200">
              <div className="flex items-center gap-3">
                <div className="w-8 h-8 rounded-xl bg-[#129D44] text-white flex items-center justify-center font-bold shadow-md shadow-emerald-900/20 shrink-0">
                  ✓
                </div>
                <div>
                  <p className="font-bold text-sm leading-snug">{activationSuccessBanner}</p>
                  <p className="text-xs text-emerald-800/80 dark:text-emerald-300/80">Control total y sincronización en tiempo real con Firestore habilitados.</p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setActivationSuccessBanner(null)}
                className="p-1.5 hover:bg-emerald-500/20 rounded-xl transition-colors cursor-pointer text-emerald-900 dark:text-emerald-200"
                aria-label="Cerrar notificación"
              >
                <X size={18} />
              </button>
            </div>
          )}

          <ErrorBoundary key={`section-boundary-${activeTab}`} sectionName={activeTab}>
            <div className={cn("w-full", (activeTab === 'finance' || activeTab === 'schedule' || activeTab === 'users') ? "flex-1 flex flex-col pt-1 md:pt-2" : "pt-3 md:pt-5")}>
              {activeTab === 'schedule' && (
                <ScheduleView 
                  key="view-schedule"
                  complexId={activeComplexId}
                  initialCourts={courts}
                  users={unifiedCrmUsers}
                  onMatchClick={setSelectedMatch} 
                  onNewBooking={(prefillData?: any) => {
                    const isEvent = prefillData && (
                      prefillData.nativeEvent || 
                      prefillData.target || 
                      prefillData._reactName || 
                      typeof prefillData.preventDefault === 'function'
                    );
                    if (!isEvent && prefillData && (prefillData.courtId || prefillData.court_id || prefillData.start_time || prefillData.startTime || prefillData.date || prefillData.id)) {
                      setSelectedMatch(prefillData);
                    } else {
                      setSelectedMatch(null);
                    }
                    setCreateMatchOpen(true);
                  }}
                  onUpdateStatus={handleUpdateStatus}
                  onNavigate={handleNavigate}
                  onDayBookingsCountChange={setDayBookingsCount}
                />
              )}
              {activeTab === 'users' && (
                <UsersView 
                  key="view-users"
                  complexId={user ? activeComplexId : ''}
                  complexDoc={activeComplex}
                  onUserClick={handleUserClick} 
                />
              )}
              {activeTab === 'analytics' && <AnalyticsView key="view-analytics" complexId={activeComplexId} complexDoc={activeComplex} />}
              {activeTab === 'finance' && (
                <FinanceView 
                  key="view-finance" 
                  complexId={activeComplexId} 
                  courts={courts}
                  users={unifiedCrmUsers}
                  onNavigateToUserProfile={handleUserClick} 
                  financePeriod={financePeriod}
                  onPeriodChange={setFinancePeriod}
                  isAmountsHidden={isFinanceAmountsHidden}
                  onEditBooking={(b) => {
                    setSelectedMatch(b);
                    setCreateMatchOpen(true);
                  }}
                />
              )}
              {activeTab === 'profile' && (
                <ProfileView 
                  key="view-profile"
                  complexId={activeComplexId}
                  isDarkMode={isDarkMode}
                  onToggleDarkMode={toggleDarkMode}
                />
              )}
            </div>
          </ErrorBoundary>
        </main>
      </div>

      {/* Modals */}
      <AnimatePresence>
        {selectedUser && (
          <UserDetailModal 
            key="modal-user-detail" 
            user={selectedUser} 
            onClose={() => setSelectedUser(null)} 
            onDelete={handleDeleteUser}
            onUserUpdated={handleUserUpdated}
            complexId={activeComplexId}
            existingUsers={unifiedCrmUsers}
            onSelectBooking={(b) => setSelectedMatch(b)}
          />
        )}
        {selectedMatch && !isCreateMatchOpen && (
          <OperationTicketCardModal 
            key="modal-agenda-ticket-card"
            isOpen={Boolean(selectedMatch && !isCreateMatchOpen)} 
            onClose={() => setSelectedMatch(null)} 
            operation={selectedMatchOperation}
            users={unifiedCrmUsers}
            bookings={selectedMatch ? [selectedMatch] : []}
            complexId={activeComplexId}
            onOpenFullTicket={(op) => {
              setAgendaTicketModalOp(op);
            }}
            onOpenSettleModal={(op, player) => {
              setAgendaSettleTarget({
                id: op.id,
                ticketCode: op.ticketCode,
                clientName: player?.name || op.userName,
                userName: player?.name || op.userName,
                userPhone: player?.phone || op.userPhone,
                clientPhone: player?.phone || op.clientPhone,
                concept: op.notes || 'Alquiler Cancha',
                contractualAmount: op.contractualAmount,
                amountPending: op.amountPending,
                totalCollected: op.totalCollected,
                isLegacy: (op as any).isLegacy,
                userId: player?.id || op.userId,
                bookingId: op.bookingId,
                originalDoc: (op as any).originalDoc || selectedMatch,
                targetPlayer: player
              });
            }}
            onEditBooking={(resolvedBooking) => {
              if (resolvedBooking) {
                setSelectedMatch(resolvedBooking);
              }
              setCreateMatchOpen(true);
            }}
            onCancelBooking={(m) => {
              setCancelModalBooking(m || selectedMatch);
            }}
            onDeleteBooking={!isStaff ? ((m) => {
              setDeleteModalBooking(m || selectedMatch);
              setSelectedMatch(null);
            }) : undefined}
            onDeleted={() => {
              setSelectedMatch(null);
            }}
            onNavigateToUserProfile={handleUserClick}
          />
        )}

        {/* Modal de Ticket de Venta para reservas de la Agenda */}
        {agendaTicketModalOp && (
          <TicketModal
            key="modal-agenda-ticket"
            isOpen={Boolean(agendaTicketModalOp)}
            onClose={() => setAgendaTicketModalOp(null)}
            operation={agendaTicketModalOp}
            venueProfile={activeComplex ?? undefined}
            originSection="operations"
            users={unifiedCrmUsers}
            bookings={selectedMatch ? [selectedMatch] : []}
            complexId={activeComplexId}
            onRegisterPayment={(op) => {
              setAgendaTicketModalOp(null);
              setAgendaSettleTarget({
                id: op.id,
                ticketCode: op.ticketCode,
                clientName: op.userName,
                userName: op.userName,
                userPhone: op.userPhone,
                clientPhone: op.clientPhone,
                concept: op.notes || 'Alquiler Cancha',
                contractualAmount: op.contractualAmount,
                amountPending: op.amountPending,
                totalCollected: op.totalCollected,
                isLegacy: (op as any).isLegacy,
                userId: op.userId,
                bookingId: op.bookingId,
                originalDoc: op
              });
            }}
          />
        )}

        {/* Modal de Cobro de Pendientes para reservas de la Agenda */}
        {agendaSettleModalTarget && (
          <PendingSettleModal
            key="modal-agenda-settle"
            isOpen={Boolean(agendaSettleModalTarget)}
            onClose={() => setAgendaSettleTarget(null)}
            preselectedPlayer={agendaSettleModalTarget.targetPlayer}
            operation={agendaSettleModalTarget}
            complexId={activeComplexId}
            operatorId={auth.currentUser?.uid || 'pos_operator'}
            users={unifiedCrmUsers}
            bookings={selectedMatch ? [selectedMatch] : []}
            onSuccess={() => {
              setAgendaSettleTarget(null);
            }}
          />
        )}
        {isNotificationsOpen && (
          <NotificationsModal key="modal-notifications" isOpen={isNotificationsOpen} onClose={() => setNotificationsOpen(false)} />
        )}
        {isCreateMatchOpen && (
          <CreateMatchModal 
            key="modal-create-match"
            isOpen={isCreateMatchOpen} 
            onClose={() => { setCreateMatchOpen(false); }} 
            courts={courts}
            clientSourceMode="directory"
            complexId={activeComplexId}
            initialData={selectedMatch}
            onNavigate={handleNavigate}
            onCancelBooking={(b) => setCancelModalBooking(b)}
            onDeleteBooking={!isStaff ? ((b) => setDeleteModalBooking(b)) : undefined}
            onCreate={selectedMatch && selectedMatch.id ? async (data) => {
              const isCancelled = data.status === 'cancelado' || data.status === 'cancelled';
              const resolvedPaymentStatus = isCancelled ? 'cancelled' : (data.payment_status || data.paymentStatus || 'pending');
              await updateBookingInFirestore(selectedMatch.id, {
                ...data,
                status: isCancelled ? 'cancelado' : (data.status || 'confirmado'),
                payment_status: resolvedPaymentStatus,
                paymentStatus: resolvedPaymentStatus,
                complexId: activeComplexId
              });
              setCreateMatchOpen(false);
              setSelectedMatch(prev => {
                if (!prev) return null;
                const { startAt: _sa, endAt: _ea, startAtMs: _sam, endAtMs: _eam, ...restPrev } = prev as any;
                return { ...restPrev, ...data, status: isCancelled ? 'cancelado' : (data.status || 'confirmado') };
              });
            } : handleCreateMatch}
            onQuickAddUser={(userData) => handleCreateUser(userData)}
          />
        )}
        {cancelModalBooking && (
          <CancelBookingModal
            key="modal-cancel-booking"
            isOpen={Boolean(cancelModalBooking)}
            onClose={() => setCancelModalBooking(null)}
            booking={cancelModalBooking}
            complexId={activeComplexId}
            operatorId={auth.currentUser?.uid || 'pos_operator'}
            onSuccess={() => {
              setCreateMatchOpen(false);
              setCancelModalBooking(null);
              setSelectedMatch(prev => prev ? ({ ...prev, status: 'cancelado', paymentStatus: 'cancelled', payment_status: 'cancelled', amountPending: 0 }) : null);
            }}
          />
        )}
        {deleteModalBooking && (
          <DeleteBookingModal
            key="modal-delete-booking"
            isOpen={Boolean(deleteModalBooking)}
            onClose={() => setDeleteModalBooking(null)}
            booking={deleteModalBooking}
            onSuccess={() => {
              setSelectedMatch(null);
              setCreateMatchOpen(false);
              setDeleteModalBooking(null);
            }}
          />
        )}
        {isCreateUserOpen && (
          <CreateUserModal 
            key="modal-create-user"
            isOpen={isCreateUserOpen} 
            onClose={() => setCreateUserOpen(false)} 
            onCreate={handleCreateUser}
          />
        )}
        
        {/* Analytics Overlays */}
        {showDemandStats && <DemandHeatmapModal key="modal-demand-stats" onClose={() => setShowDemandStats(false)} complexId={activeComplexId} complexName={activeComplexName || activeComplex?.name || 'Complejo'} courts={courts} venueProfile={activeComplex ?? undefined} />}
        {showRetentionStats && <RetentionStats key="modal-retention-stats" onClose={() => setShowRetentionStats(false)} complexId={activeComplexId} complexDoc={activeComplex} />}
        {showFinanceChart && <FinanceChartModal key="modal-finance-chart" isOpen={showFinanceChart} onClose={() => setShowFinanceChart(false)} complexId={activeComplexId} />}
        {showReportsModal && <ReportsModal key="modal-reports" isOpen={showReportsModal} onClose={() => setShowReportsModal(false)} complexId={activeComplexId} complexName={activeComplexName} courts={courts} venueProfile={activeComplex ?? undefined} />}
        {showGlobalSupportModal && (
          <ContactSupportModal
            key="modal-global-support"
            isOpen={showGlobalSupportModal}
            onClose={() => setShowGlobalSupportModal(false)}
            venueName="Complejo Jogo"
            adminName="Administrador Jogo"
            isDarkMode={isDarkMode}
          />
        )}
        {showPersonalInfoModal && (
          <PersonalInfoModal
            key="modal-personal-info"
            isOpen={showPersonalInfoModal}
            onClose={() => setShowPersonalInfoModal(false)}
            complexId={activeComplexId}
          />
        )}
      </AnimatePresence>

      {/* Modal de Aviso (Plan Jogo / Turnos de Jogo / Fin de Prueba Gratuita — deshabilitado en Staging) */}
      {!APP_BRANDING.isStaging && (
        <>
          <BillingNoticeModal
            isOpen={isNoticeModalOpen}
            onClose={() => {
              if (activeNoticeKey) {
                setDismissedNoticeKey(activeNoticeKey);
              }
              setIsNoticeModalOpen(false);
            }}
            noticeType={billingNoticeState.type}
            noticeTrack={billingNoticeState.noticeTrack}
            obligation={billingNoticeState.obligation}
            unpaidObligations={billingNoticeState.unpaidObligations}
            totalDebt={billingNoticeState.totalDebt}
            totalOverdueDebt={billingNoticeState.totalOverdueDebt}
            trialDaysRemaining={billingNoticeState.trialDaysRemaining}
            billingConfig={billingConfig}
            complexId={activeComplexId}
            complexName={activeComplexName}
            onOpenPayModal={() => {
              if (billingNoticeState.obligation) {
                setPayTargetObligation(billingNoticeState.obligation);
                setIsPayModalOpen(true);
              }
            }}
          />

          {/* Modal Regularizá tu saldo */}
          <PayBalanceModal
            isOpen={isPayModalOpen}
            onClose={() => setIsPayModalOpen(false)}
            obligation={payTargetObligation || billingNoticeState.obligation}
            unpaidObligations={billingNoticeState.unpaidObligations}
            totalDebt={billingNoticeState.totalDebt}
            billingConfig={billingConfig}
            complexName={activeComplexName}
          />
        </>
      )}

      {/* Modal de Gestión de Miembros y Enlaces */}
      <MembersModal
        isOpen={isMembersModalOpen}
        onClose={() => setIsMembersModalOpen(false)}
        complexId={activeComplexId || ''}
        complexName={activeComplexName}
        isOwner={isOwner}
        currentUserId={user?.uid}
      />

      {/* Modal de Gestión de Testers autorizados (exclusivo de Jogo Test) */}
      {APP_BRANDING.isStaging && isEnvironmentAdmin && (
        <StagingTestersModal
          isOpen={isStagingTestersOpen}
          onClose={() => setIsStagingTestersOpen(false)}
        />
      )}

      {/* Modal de Bienvenida y Celebración */}
      {welcomeCelebration && (
        <WelcomeCelebrationModal
          userName={welcomeCelebration.userName}
          complexName={welcomeCelebration.complexName}
          mode={welcomeCelebration.mode}
          trialDays={welcomeCelebration.trialDays}
          onClose={() => setWelcomeCelebration(null)}
        />
      )}

      {/* Banner de Notificación en Primer Plano (FCM) */}
      {foregroundNotification && (
        <div className="fixed top-5 right-5 z-[9999] max-w-sm bg-white dark:bg-slate-900 border border-[#129D44]/40 rounded-2xl p-4 shadow-2xl flex items-start gap-3 backdrop-blur-md animate-in fade-in slide-in-from-top-3">
          <div className="w-10 h-10 rounded-xl bg-[#129D44]/15 text-[#129D44] flex items-center justify-center shrink-0 border border-[#129D44]/20 shadow-sm">
            <Bell size={20} />
          </div>
          <div className="flex-1 min-w-0 pr-1">
            <h4 className="text-sm font-bold text-slate-900 dark:text-white truncate">
              {foregroundNotification.title}
            </h4>
            <p className="text-xs text-slate-600 dark:text-slate-300 mt-0.5 leading-relaxed">
              {foregroundNotification.body}
            </p>
          </div>
          <button
            type="button"
            onClick={() => setForegroundNotification(null)}
            className="text-slate-400 hover:text-slate-600 dark:hover:text-slate-200 p-1 rounded-lg transition-colors cursor-pointer"
          >
            <X size={16} />
          </button>
        </div>
      )}

      {/* Mobile Bottom Navigation */}
      <BottomNav active={activeTab} onNavigate={handleNavigate} />
    </div>
  </POSCartProvider>
  );
}
