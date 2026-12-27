import type { Court } from '../../../types';
import type { DayScheduleSaaS } from '../../../shared/temporal';

export type ProfileEditSection = 'info' | 'hours' | 'court' | null;

export type ComplexProfileRole = 'owner' | 'manager' | 'staff';

export interface ComplexProfileState {
  name: string;
  company: string;
  address: string;
  phone: string;
  email: string;
  instagram: string;
  description: string;
  alias: string;
  hours: DayScheduleSaaS[];
  timeZone: string;
  services: Record<string, any>;
}

export interface ComplexInfoDraft {
  name: string;
  address: string;
  alias: string;
  phone: string;
  instagram: string;
  email: string;
  description: string;
}

export interface ComplexHoursDraft {
  hours: DayScheduleSaaS[];
  timeZone: string;
}

export interface SaveProfileResult {
  ok: boolean;
  error?: string;
}

export interface ProfileViewProps {
  complexId?: string;
  courts?: Court[];
  onOpenMostradorSheet?: (mode: 'mostrador' | 'gastos') => void;
}
