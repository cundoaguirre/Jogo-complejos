/**
 * Punto de entrada público del módulo de Perfil del Complejo.
 * Expone la vista principal, subcomponentes, hooks, catálogos, helpers y contratos del módulo.
 */
export { ProfileView } from './components/ProfileView';
export { ProfileInfoCard, type ProfileInfoCardProps } from './components/ProfileInfoCard';
export {
  ProfileServicesCard,
  type ProfileServicesCardProps,
} from './components/ProfileServicesCard';
export { ProfileCourtsCard, type ProfileCourtsCardProps } from './components/ProfileCourtsCard';
export {
  OpenClosedSegmented,
  type OpenClosedSegmentedProps,
} from './components/OpenClosedSegmented';
export { ProfileQuickActions, type ProfileQuickActionsProps } from './components/ProfileQuickActions';
export { ProfileInfoEditModal, type ProfileInfoEditModalProps } from './components/ProfileInfoEditModal';
export { ProfileHoursEditModal, type ProfileHoursEditModalProps } from './components/ProfileHoursEditModal';
export { useComplexProfileData } from './hooks/useComplexProfileData';
export { useComplexProfileMutations } from './hooks/useComplexProfileMutations';
export { useComplexCourtsActions } from './hooks/useComplexCourtsActions';
export {
  COMPLEX_SERVICES_CATALOG,
  normalizeServiceKeyToken,
  isServiceValueEnabled,
  resolveServiceEntryState,
  type ComplexServiceCatalogItem,
} from './constants/complexServicesCatalog';
export {
  PROFILE_TIMEZONE_OPTIONS,
  buildProfileTimezoneOptions,
} from './constants/profileTimezones';
export {
  PROFILE_DESCRIPTION_MAX_LENGTH,
  resolveCourtSport,
  extractUniqueComplexSports,
  formatComplexLocationLine,
  formatCourtDurationLabel,
  getCourtDefaultPriceDisplay,
  deriveIsScheduleOpenNow,
  normalizeProfileInfoForCompare,
  areProfileInfoDraftsEqual,
  type NormalizedProfileInfoForCompare,
} from './utils/profileDerivations';
export type {
  ProfileEditSection,
  ComplexProfileRole,
  ComplexProfileState,
  ComplexInfoDraft,
  ComplexHoursDraft,
  SaveProfileResult,
  ProfileViewProps,
} from './types/profile.types';
