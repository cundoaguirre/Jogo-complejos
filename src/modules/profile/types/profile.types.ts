import type { Court } from '../../../types';
import type { GeoCoordinates } from '../../../lib/geolocationProvider';
import type { DayScheduleSaaS } from '../../../shared/temporal';

export type ProfileEditSection = 'info' | 'hours' | 'court' | null;

export type ComplexProfileRole = 'owner' | 'manager' | 'staff';

export interface ComplexProfileState {
  name: string;
  company: string;
  country: string;
  countryCode: string;
  province: string;
  locality: string;
  address: string;
  coordinates: GeoCoordinates | null;
  locationSource?: string;
  phone: string;
  description: string;
  alias: string;
  hours: DayScheduleSaaS[];
  timeZone: string;
  services: Record<string, any>;
}

export interface ComplexInfoDraft {
  name: string;
  country: string;
  countryCode: string;
  province: string;
  locality: string;
  address: string;
  coordinates: GeoCoordinates | null;
  locationSource?: string;
  alias: string;
  phone: string;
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
