import { useEffect, useMemo, useRef, useState } from 'react';
import type { Court } from '../../../types';
import { sanitizeComplexDocForRole } from '../../../lib/complexPrivacy';
import { getCachedVenueProfile, subscribeToVenueProfile } from '../../../lib/firestoreSync';
import { areValidCoordinates, type GeoCoordinates } from '../../../lib/geolocationProvider';
import {
  DEFAULT_WEEKLY_HOURS,
  resolveComplexTimeZone,
  type DayScheduleSaaS,
} from '../../../shared/temporal';
import type { ComplexProfileRole, ComplexProfileState } from '../types/profile.types';

function createDefaultHours(): DayScheduleSaaS[] {
  return DEFAULT_WEEKLY_HOURS.map((entry) => ({ ...entry }));
}

function normalizeServicesMap(raw: unknown): Record<string, any> {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    return raw as Record<string, any>;
  }
  return {};
}

function normalizeCoordinates(raw: unknown): GeoCoordinates | null {
  if (raw && typeof raw === 'object' && areValidCoordinates(raw as GeoCoordinates)) {
    return {
      lat: Number((raw as GeoCoordinates).lat),
      lng: Number((raw as GeoCoordinates).lng),
    };
  }
  return null;
}

function mapSourceToProfileState(
  source: Record<string, any> | null | undefined,
  fallbackTimeZone?: string
): ComplexProfileState {
  const defaultHours = createDefaultHours();
  return {
    name: source?.name || source?.company || '',
    company: source?.company || source?.name || '',
    country: typeof source?.country === 'string' ? source.country : '',
    countryCode: typeof source?.countryCode === 'string' ? source.countryCode : '',
    province: typeof source?.province === 'string' ? source.province : '',
    locality:
      typeof source?.locality === 'string' && source.locality.trim()
        ? source.locality
        : typeof source?.city === 'string'
          ? source.city
          : '',
    address: source?.address || '',
    coordinates: normalizeCoordinates(source?.coordinates),
    locationSource: typeof source?.locationSource === 'string' ? source.locationSource : undefined,
    phone: source?.phone || '',
    description: source?.description || source?.notes || '',
    alias: source?.alias || '',
    hours:
      Array.isArray(source?.hours) && source.hours.length > 0
        ? source.hours
        : defaultHours,
    timeZone: resolveComplexTimeZone(source?.timeZone || fallbackTimeZone),
    services: normalizeServicesMap(source?.services),
  };
}

export interface UseComplexProfileDataParams {
  complexId: string;
  activeComplex: Record<string, any> | null | undefined;
  isOwner: boolean;
  isStaff: boolean;
  externalCourts?: Court[];
}

export interface UseComplexProfileDataResult {
  profile: ComplexProfileState;
  courts: Court[];
  safeHours: DayScheduleSaaS[];
  effectiveRole: ComplexProfileRole;
}

export function useComplexProfileData({
  complexId,
  activeComplex,
  isOwner,
  isStaff,
  externalCourts,
}: UseComplexProfileDataParams): UseComplexProfileDataResult {
  const targetId = String(complexId || '').trim();
  const effectiveRole: ComplexProfileRole = isOwner ? 'owner' : isStaff ? 'staff' : 'manager';

  const fallbackTimeZoneRef = useRef<string | undefined>(activeComplex?.timeZone);
  fallbackTimeZoneRef.current = activeComplex?.timeZone;
  const activeComplexRef = useRef(activeComplex);
  activeComplexRef.current = activeComplex;

  const [profile, setProfile] = useState<ComplexProfileState>(() => {
    const cached = targetId ? getCachedVenueProfile(targetId) : null;
    const rawInitial = cached ?? activeComplex ?? null;
    const sanitizedInitial = rawInitial
      ? sanitizeComplexDocForRole(rawInitial, effectiveRole)
      : null;
    return mapSourceToProfileState(sanitizedInitial, activeComplex?.timeZone);
  });

  // Solo se usa si no se reciben las canchas ya suscritas desde App.tsx
  const [embeddedCourts, setEmbeddedCourts] = useState<Court[]>(() => {
    if (externalCourts !== undefined) return [];
    const cached = targetId ? getCachedVenueProfile(targetId) : null;
    return Array.isArray(cached?.courts) ? cached.courts : [];
  });

  const hasExternalCourtsRef = useRef(externalCourts !== undefined);
  hasExternalCourtsRef.current = externalCourts !== undefined;

  // Resincronizar estado base al cambiar de complejo activo para no arrastrar datos previos
  useEffect(() => {
    if (!targetId) return;
    const cached = getCachedVenueProfile(targetId);
    const rawInitial = cached ?? activeComplexRef.current ?? null;
    if (rawInitial) {
      const role: ComplexProfileRole = isOwner ? 'owner' : isStaff ? 'staff' : 'manager';
      const sanitized = sanitizeComplexDocForRole(rawInitial, role);
      setProfile(mapSourceToProfileState(sanitized, fallbackTimeZoneRef.current));
    }
  }, [targetId, isOwner, isStaff]);

  useEffect(() => {
    if (!targetId) return;

    let isMounted = true;
    const unsubVenue = subscribeToVenueProfile(targetId, (rawVenueData) => {
      if (!isMounted) return;
      const role: ComplexProfileRole = isOwner ? 'owner' : isStaff ? 'staff' : 'manager';
      const vData = sanitizeComplexDocForRole(rawVenueData, role);
      if (!vData) return;

      const resolvedLocality =
        typeof vData.locality === 'string' && vData.locality.trim()
          ? vData.locality
          : typeof vData.city === 'string'
            ? vData.city
            : '';

      setProfile((prev) => ({
        ...prev,
        name: vData.name ?? '',
        company: vData.company ?? vData.name ?? '',
        country: typeof vData.country === 'string' ? vData.country : '',
        countryCode: typeof vData.countryCode === 'string' ? vData.countryCode : '',
        province: typeof vData.province === 'string' ? vData.province : '',
        locality: resolvedLocality,
        address: vData.address ?? '',
        coordinates: normalizeCoordinates(vData.coordinates),
        locationSource:
          typeof vData.locationSource === 'string' ? vData.locationSource : undefined,
        phone: vData.phone ?? '',
        alias: vData.alias ?? '',
        description: vData.description ?? '',
        hours:
          Array.isArray(vData.hours) && vData.hours.length > 0
            ? vData.hours
            : Array.isArray(prev.hours) && prev.hours.length > 0
              ? prev.hours
              : createDefaultHours(),
        timeZone: resolveComplexTimeZone(
          vData.timeZone || fallbackTimeZoneRef.current || prev.timeZone
        ),
        services:
          vData.services && typeof vData.services === 'object' && !Array.isArray(vData.services)
            ? vData.services
            : prev.services,
      }));

      if (!hasExternalCourtsRef.current && Array.isArray(vData.courts)) {
        setEmbeddedCourts(vData.courts);
      }
    });

    return () => {
      isMounted = false;
      unsubVenue();
    };
  }, [targetId, isOwner, isStaff]);

  const safeHours = useMemo<DayScheduleSaaS[]>(
    () => (Array.isArray(profile.hours) && profile.hours.length > 0 ? profile.hours : createDefaultHours()),
    [profile.hours]
  );

  const courts = externalCourts !== undefined ? externalCourts : embeddedCourts;

  return {
    profile,
    courts,
    safeHours,
    effectiveRole,
  };
}
