import React, { useState } from 'react';
import type { Court } from '../../../types';
import { useFirebase } from '../../../components/FirebaseContext';
import { CourtEditModal } from '../../../components/courts/CourtEditModal';
import { useComplexProfileData } from '../hooks/useComplexProfileData';
import { useComplexProfileMutations } from '../hooks/useComplexProfileMutations';
import { useComplexCourtsActions } from '../hooks/useComplexCourtsActions';
import { ProfileInfoCard } from './ProfileInfoCard';
import { ProfileServicesCard } from './ProfileServicesCard';
import { ProfileCourtsCard } from './ProfileCourtsCard';
import { ProfileQuickActions } from './ProfileQuickActions';
import { ProfileInfoEditModal } from './ProfileInfoEditModal';
import { ProfileHoursEditModal } from './ProfileHoursEditModal';
import type { ProfileEditSection, ProfileViewProps } from '../types/profile.types';

export const ProfileView: React.FC<ProfileViewProps> = ({
  complexId = '',
  courts: externalCourts,
  onOpenMostradorSheet,
}) => {
  const { activeComplex, isStaff, isOwner } = useFirebase();
  const [editSection, setEditSection] = useState<ProfileEditSection>(null);
  const [editingCourt, setEditingCourt] = useState<Court | null>(null);

  const { profile, courts, safeHours } = useComplexProfileData({
    complexId,
    activeComplex,
    isOwner,
    isStaff,
    externalCourts,
  });

  const {
    isSaving,
    savingServiceKey,
    servicesSaveError,
    infoPhoneError,
    setInfoPhoneError,
    infoSaveError,
    hoursValidationError,
    hoursSaveError,
    clearInfoErrors,
    clearHoursErrors,
    saveInfo,
    saveHours,
    toggleService,
  } = useComplexProfileMutations({
    complexId,
    isOwner,
    complexContext: activeComplex || profile,
  });

  const { isSavingCourt, saveCourt, deleteCourt } = useComplexCourtsActions(complexId);

  const handleSaveCourt = async (courtPayload: Partial<Court>) => {
    await saveCourt(courtPayload);
    setEditingCourt(null);
    setEditSection(null);
  };

  const handleDeleteCourt = async (id: number | string) => {
    await deleteCourt(id);
    setEditingCourt(null);
    setEditSection(null);
  };

  return (
    <div className="w-full max-w-2xl mx-auto pb-24 pt-1 space-y-4">
      <ProfileInfoCard
        profile={profile}
        courts={courts}
        fallbackName={activeComplex?.name}
        isStaff={isStaff}
        onEditInfo={() => {
          clearInfoErrors();
          setEditSection('info');
        }}
      />

      <ProfileServicesCard
        services={profile.services}
        isStaff={isStaff}
        savingServiceKey={savingServiceKey}
        saveError={servicesSaveError}
        onToggleService={(serviceKey, nextValue) => {
          void toggleService(profile.services, serviceKey, nextValue);
        }}
      />

      <ProfileCourtsCard
        courts={courts}
        hours={safeHours}
        timeZone={profile.timeZone}
        isStaff={isStaff}
        onEditHours={() => {
          clearHoursErrors();
          setEditSection('hours');
        }}
        onCreateCourt={() => {
          setEditingCourt(null);
          setEditSection('court');
        }}
        onEditCourt={(court) => {
          setEditingCourt(court);
          setEditSection('court');
        }}
      />

      <ProfileQuickActions
        isStaff={isStaff}
        onOpenMostradorSheet={onOpenMostradorSheet}
      />

      {editSection === 'info' && !isStaff && (
        <ProfileInfoEditModal
          profile={profile}
          complexContext={activeComplex}
          isSaving={isSaving}
          phoneError={infoPhoneError}
          saveError={infoSaveError}
          onClearPhoneError={() => setInfoPhoneError(null)}
          onClearErrors={clearInfoErrors}
          onSave={saveInfo}
          onClose={() => setEditSection(null)}
        />
      )}

      {editSection === 'hours' && !isStaff && (
        <ProfileHoursEditModal
          initialHours={safeHours}
          initialTimeZone={profile.timeZone}
          isSaving={isSaving}
          validationError={hoursValidationError}
          saveError={hoursSaveError}
          onClearErrors={clearHoursErrors}
          onSave={saveHours}
          onClose={() => setEditSection(null)}
        />
      )}

      {editSection === 'court' && !isStaff && (
        <CourtEditModal
          editingCourt={editingCourt}
          courts={courts}
          isSaving={isSavingCourt}
          onSave={handleSaveCourt}
          onDelete={handleDeleteCourt}
          onClose={() => {
            setEditingCourt(null);
            setEditSection(null);
          }}
        />
      )}
    </div>
  );
};
