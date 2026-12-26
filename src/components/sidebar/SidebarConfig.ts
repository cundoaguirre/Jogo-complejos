import type { LucideIcon } from 'lucide-react';
import { BarChart3, Briefcase, FileDown, RefreshCw, Users } from 'lucide-react';

export type SidebarSectionId = 'finance' | 'agenda' | 'users' | 'organization';

export type SidebarActionId =
  | 'chart'
  | 'reports'
  | 'demand'
  | 'retention'
  | 'team'
  | 'entities';

export interface SidebarNavOptionDef {
  id: SidebarActionId;
  label: string;
  icon: LucideIcon;
  ownerOnly?: boolean;
  ownerOrStagingAdminOnly?: boolean;
  hiddenForStaff?: boolean;
}

export interface SidebarNavSectionDef {
  id: SidebarSectionId;
  label: string;
  items: SidebarNavOptionDef[];
}

export const SIDEBAR_DEFAULT_OPEN_SECTIONS: Record<SidebarSectionId, boolean> = {
  finance: false,
  agenda: true,
  users: true,
  organization: true,
};

export const SIDEBAR_NAV_SECTIONS: SidebarNavSectionDef[] = [
  {
    id: 'finance',
    label: 'Finanzas',
    items: [
      {
        id: 'chart',
        label: 'Gráfico Financiero',
        icon: BarChart3,
        ownerOrStagingAdminOnly: true,
      },
      {
        id: 'reports',
        label: 'Descargar Resúmenes',
        icon: FileDown,
        ownerOrStagingAdminOnly: true,
      },
    ],
  },
  {
    id: 'agenda',
    label: 'Agenda',
    items: [
      {
        id: 'demand',
        label: 'Análisis de demanda',
        icon: BarChart3,
        ownerOrStagingAdminOnly: true,
      },
    ],
  },
  {
    id: 'users',
    label: 'Usuarios',
    items: [
      {
        id: 'retention',
        label: 'Retención',
        icon: RefreshCw,
        ownerOrStagingAdminOnly: true,
      },
    ],
  },
  {
    id: 'organization',
    label: 'Organización',
    items: [
      {
        id: 'team',
        label: 'Equipo',
        icon: Users,
        ownerOnly: true,
      },
      {
        id: 'entities',
        label: 'Entidades',
        icon: Briefcase,
        hiddenForStaff: true,
      },
    ],
  },
];
