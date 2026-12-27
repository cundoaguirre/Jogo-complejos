import { useCallback, useState } from 'react';
import { saveVenueProfileInFirestore } from '../../../lib/firestoreSync';
import {
  normalizePhoneCountryCode,
  resolveInitialPhoneCountry,
  toE164Phone,
  validateStructuredPhoneInput,
} from '../../../shared/phone';
import {
  DEFAULT_COMPLEX_TIMEZONE,
  resolveComplexTimeZone,
  validateComplexSchedule,
} from '../../../shared/temporal';
import type {
  ComplexHoursDraft,
  ComplexInfoDraft,
  SaveProfileResult,
} from '../types/profile.types';
import { PROFILE_DESCRIPTION_MAX_LENGTH } from '../utils/profileDerivations';
import { areValidCoordinates } from '../../../lib/geolocationProvider';

function extractSaveErrorMessage(error: unknown, fallbackMessage: string): string {
  const rawCode = String((error as any)?.code || '').toLowerCase();
  const rawMessage = error instanceof Error ? error.message : String(error || '');
  if (rawCode.includes('permission-denied') || rawMessage.toLowerCase().includes('permission')) {
    return 'No tenés permisos para guardar estos cambios.';
  }
  if (rawCode.includes('unavailable') || rawMessage.toLowerCase().includes('offline')) {
    return 'Sin conexión. Revisá tu internet e intentá de nuevo.';
  }
  return fallbackMessage;
}

export interface UseComplexProfileMutationsParams {
  complexId: string;
  isOwner: boolean;
  complexContext: Record<string, any> | null | undefined;
}

export interface SaveInfoMeta {
  initialPhone: string;
  phoneCountry: string;
  initialDescription?: string;
}

export function useComplexProfileMutations({
  complexId,
  isOwner,
  complexContext,
}: UseComplexProfileMutationsParams) {
  const targetId = String(complexId || '').trim();
  const [isSaving, setIsSaving] = useState(false);
  const [savingServiceKey, setSavingServiceKey] = useState<string | null>(null);
  const [servicesSaveError, setServicesSaveError] = useState<string | null>(null);
  const [infoPhoneError, setInfoPhoneError] = useState<string | null>(null);
  const [infoSaveError, setInfoSaveError] = useState<string | null>(null);
  const [hoursValidationError, setHoursValidationError] = useState<string | null>(null);
  const [hoursSaveError, setHoursSaveError] = useState<string | null>(null);

  const clearInfoErrors = useCallback(() => {
    setInfoPhoneError(null);
    setInfoSaveError(null);
  }, []);

  const clearHoursErrors = useCallback(() => {
    setHoursValidationError(null);
    setHoursSaveError(null);
  }, []);

  const saveInfo = useCallback(
    async (draft: ComplexInfoDraft, meta: SaveInfoMeta): Promise<SaveProfileResult> => {
      const cleanName = String(draft.name || '').trim();
      if (!cleanName) {
        const message = 'Ingresá el nombre del complejo.';
        setInfoSaveError(message);
        return { ok: false, error: message };
      }

      const cleanPhone = String(draft.phone || '').trim();
      const phoneEdited = cleanPhone !== meta.initialPhone;

      if (cleanPhone && phoneEdited) {
        const phoneValidation = validateStructuredPhoneInput({
          rawInput: cleanPhone,
          countryCode: meta.phoneCountry || null,
          complexContext,
        });
        if (!phoneValidation.isValid) {
          const message =
            phoneValidation.errorMessage || 'Ingresá un número de teléfono válido.';
          setInfoPhoneError(message);
          return { ok: false, error: message };
        }
      }

      const descriptionText = String(draft.description || '');
      const initialDescription = String(meta.initialDescription ?? '');
      const descriptionEdited = descriptionText !== initialDescription;
      if (descriptionEdited && descriptionText.length > PROFILE_DESCRIPTION_MAX_LENGTH) {
        const message = `La descripción no puede superar los ${PROFILE_DESCRIPTION_MAX_LENGTH} caracteres.`;
        setInfoSaveError(message);
        return { ok: false, error: message };
      }

      setInfoPhoneError(null);
      setInfoSaveError(null);

      if (!targetId) {
        const message = 'No se encontró el complejo activo para guardar los cambios.';
        setInfoSaveError(message);
        return { ok: false, error: message };
      }

      const resolvedPhoneCountry =
        normalizePhoneCountryCode(meta.phoneCountry) ??
        normalizePhoneCountryCode(draft.countryCode) ??
        resolveInitialPhoneCountry({
          existingPhone: cleanPhone,
          complexContext: {
            ...complexContext,
            countryCode: draft.countryCode || complexContext?.countryCode,
            country: draft.country || complexContext?.country,
          },
        });
      const persistedPhone =
        cleanPhone && phoneEdited
          ? toE164Phone(cleanPhone, resolvedPhoneCountry) || cleanPhone
          : cleanPhone;

      const cleanCountry = String(draft.country || '').trim();
      const cleanCountryCode = String(draft.countryCode || '').trim().toUpperCase();
      const cleanProvince = String(draft.province || '').trim();
      const cleanLocality = String(draft.locality || '').trim();
      const cleanAddress = String(draft.address || '').trim();

      const infoPayload: Record<string, any> = {
        name: String(draft.name || '').trim(),
        company: String(draft.name || '').trim(),
        address: cleanAddress,
        alias: String(draft.alias || '').trim(),
        phone: persistedPhone,
        description: descriptionText,
        country: cleanCountry,
        countryCode: cleanCountryCode,
        province: cleanProvince,
        locality: cleanLocality,
        city: cleanLocality,
      };

      if (draft.coordinates && areValidCoordinates(draft.coordinates)) {
        infoPayload.coordinates = {
          lat: draft.coordinates.lat,
          lng: draft.coordinates.lng,
        };
      }
      if (draft.locationSource) {
        infoPayload.locationSource = draft.locationSource;
      }

      setIsSaving(true);
      try {
        await saveVenueProfileInFirestore(
          targetId,
          infoPayload,
          {
            scope: 'info',
            isOwner,
            confirmCommercialPhone: Boolean(
              isOwner && phoneEdited && persistedPhone.length > 0
            ),
          }
        );
        return { ok: true };
      } catch (error) {
        console.warn('Error saving venue info to Firestore:', error);
        const message = extractSaveErrorMessage(
          error,
          'No se pudo guardar la información. Intentá nuevamente.'
        );
        setInfoSaveError(message);
        return { ok: false, error: message };
      } finally {
        setIsSaving(false);
      }
    },
    [complexContext, isOwner, targetId]
  );

  const saveHours = useCallback(
    async (draft: ComplexHoursDraft): Promise<SaveProfileResult> => {
      const validation = validateComplexSchedule({
        hours: draft.hours,
        timeZone: draft.timeZone || DEFAULT_COMPLEX_TIMEZONE,
      });
      if (!validation.valid) {
        const message = validation.issues[0]?.message || 'Horario inválido.';
        setHoursValidationError(message);
        return { ok: false, error: message };
      }

      setHoursValidationError(null);
      setHoursSaveError(null);

      if (!targetId) {
        const message = 'No se encontró el complejo activo para guardar el horario.';
        setHoursSaveError(message);
        return { ok: false, error: message };
      }

      setIsSaving(true);
      try {
        await saveVenueProfileInFirestore(
          targetId,
          {
            hours: draft.hours,
            timeZone: resolveComplexTimeZone(draft.timeZone),
          },
          { scope: 'hours', isOwner }
        );
        return { ok: true };
      } catch (error) {
        console.warn('Error saving venue hours to Firestore:', error);
        const message = extractSaveErrorMessage(
          error,
          'No se pudo guardar el horario. Intentá nuevamente.'
        );
        setHoursSaveError(message);
        return { ok: false, error: message };
      } finally {
        setIsSaving(false);
      }
    },
    [isOwner, targetId]
  );

  /**
   * Actualiza parcialmente el mapa `services` preservando todas las claves existentes
   * (incluidas históricas fuera de catálogo) mediante scope: 'info' con solo `services`.
   */
  const toggleService = useCallback(
    async (
      currentServices: Record<string, any>,
      targetKey: string,
      nextValue: boolean,
      busyId: string = targetKey
    ): Promise<SaveProfileResult> => {
      if (!targetId) {
        const message = 'No se encontró el complejo activo para actualizar las características.';
        setServicesSaveError(message);
        return { ok: false, error: message };
      }

      const nextServices: Record<string, any> = {
        ...currentServices,
        [targetKey]: nextValue,
      };

      setServicesSaveError(null);
      setSavingServiceKey(busyId);
      try {
        await saveVenueProfileInFirestore(
          targetId,
          { services: nextServices },
          { scope: 'info', isOwner }
        );
        return { ok: true };
      } catch (error) {
        console.warn('Error updating complex services in Firestore:', error);
        const message = extractSaveErrorMessage(
          error,
          'No se pudo actualizar la característica. Intentá nuevamente.'
        );
        setServicesSaveError(message);
        return { ok: false, error: message };
      } finally {
        setSavingServiceKey(null);
      }
    },
    [isOwner, targetId]
  );

  return {
    isSaving,
    savingServiceKey,
    servicesSaveError,
    infoPhoneError,
    setInfoPhoneError,
    infoSaveError,
    hoursValidationError,
    setHoursValidationError,
    hoursSaveError,
    clearInfoErrors,
    clearHoursErrors,
    saveInfo,
    saveHours,
    toggleService,
  };
}
