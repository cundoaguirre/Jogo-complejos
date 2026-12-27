import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { Court } from '../../types';
import {
  areCourtFormsEqual,
  buildCourtSavePayload,
  courtToFormValues,
  createDefaultCourtFormValues,
  validateCourtForm,
  type CourtDurationOption,
  type CourtFormValues,
  type CourtStatusValue,
} from '../../lib/courts/courtFormValidation';
import { getSportDefinition, normalizeFootballSubtype } from '../../lib/courts/sportsConfig';

export const COURT_DELETE_COUNTDOWN_MS = 6000;

export type CourtDropdownId = 'sport' | 'type' | 'surface' | null;
export type CourtInfoBadgeId = 'pricing' | 'overlaps' | null;
export type CourtDeleteFlowState = 'idle' | 'confirm' | 'counting' | 'deleting' | 'error';

export interface UseCourtFormControllerParams {
  /** null o undefined para crear nueva cancha; objeto Court para editar. */
  court: Partial<Court> | null;
  courts: Array<Partial<Court>>;
  externalIsSaving?: boolean;
  onSave: (payload: Partial<Court>) => Promise<void> | void;
  onDelete: (id: number | string) => Promise<void> | void;
  onClose: () => void;
  deleteCountdownMs?: number;
}

export function useCourtFormController({
  court,
  courts,
  externalIsSaving = false,
  onSave,
  onDelete,
  onClose,
  deleteCountdownMs = COURT_DELETE_COUNTDOWN_MS,
}: UseCourtFormControllerParams) {
  const isEditing = Boolean(court && court.id !== undefined && court.id !== null && String(court.id) !== '');

  const initialValues = useMemo<CourtFormValues>(() => {
    if (isEditing && court) {
      return courtToFormValues(court);
    }
    return createDefaultCourtFormValues(courts);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isEditing ? String(court?.id ?? '') : '__new__']);

  const [values, setValues] = useState<CourtFormValues>(initialValues);
  const [openDropdown, setOpenDropdown] = useState<CourtDropdownId>(null);
  const [openInfoBadge, setOpenInfoBadge] = useState<CourtInfoBadgeId>(null);
  const [isActionsMenuOpen, setIsActionsMenuOpen] = useState(false);
  const [showDiscardConfirm, setShowDiscardConfirm] = useState(false);
  const [deleteFlowState, setDeleteFlowState] = useState<CourtDeleteFlowState>('idle');
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [showValidationErrors, setShowValidationErrors] = useState(false);

  const mountedRef = useRef(true);
  const deleteTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const deleteInFlightRef = useRef(false);
  const saveInFlightRef = useRef(false);

  const clearDeleteTimer = useCallback(() => {
    if (deleteTimerRef.current !== null) {
      clearTimeout(deleteTimerRef.current);
      deleteTimerRef.current = null;
    }
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      clearDeleteTimer();
    };
  }, [clearDeleteTimer]);

  useEffect(() => {
    setValues(initialValues);
    setOpenDropdown(null);
    setOpenInfoBadge(null);
    setIsActionsMenuOpen(false);
    setShowDiscardConfirm(false);
    setDeleteFlowState('idle');
    setDeleteError(null);
    setSaveError(null);
    setShowValidationErrors(false);
    clearDeleteTimer();
    deleteInFlightRef.current = false;
  }, [initialValues, clearDeleteTimer]);

  const isDirty = useMemo(
    () => !areCourtFormsEqual(values, initialValues),
    [values, initialValues]
  );

  const validation = useMemo(() => validateCourtForm(values), [values]);
  const isBusy = isSubmitting || externalIsSaving;
  const hasOverlayDialog = showDiscardConfirm || deleteFlowState !== 'idle';

  const closeAllFloatingMenus = useCallback(() => {
    setOpenDropdown(null);
    setOpenInfoBadge(null);
    setIsActionsMenuOpen(false);
  }, []);

  const toggleDropdown = useCallback((id: Exclude<CourtDropdownId, null>) => {
    setOpenInfoBadge(null);
    setIsActionsMenuOpen(false);
    setOpenDropdown((prev) => (prev === id ? null : id));
  }, []);

  const toggleInfoBadge = useCallback((id: Exclude<CourtInfoBadgeId, null>) => {
    setOpenDropdown(null);
    setIsActionsMenuOpen(false);
    setOpenInfoBadge((prev) => (prev === id ? null : id));
  }, []);

  const toggleActionsMenu = useCallback(() => {
    setOpenDropdown(null);
    setOpenInfoBadge(null);
    setIsActionsMenuOpen((prev) => !prev);
  }, []);

  // Handlers de campos
  const setName = useCallback((name: string) => {
    setSaveError(null);
    setValues((prev) => ({ ...prev, name }));
  }, []);

  const setStatus = useCallback((status: CourtStatusValue) => {
    setSaveError(null);
    setValues((prev) => ({ ...prev, status }));
  }, []);

  const setSport = useCallback((nextSport: string) => {
    setSaveError(null);
    setOpenDropdown(null);
    setValues((prev) => {
      if (prev.sport === nextSport) return prev;
      const sportDef = getSportDefinition(nextSport);
      const nextType = sportDef.hasSubtypes
        ? normalizeFootballSubtype(prev.sport === 'Fútbol' ? prev.type : 'fútbol 5')
        : nextSport;
      return {
        ...prev,
        sport: nextSport,
        type: nextType,
        defaultDurationMinutes: sportDef.defaultDurationMinutes,
      };
    });
  }, []);

  const setType = useCallback((nextType: string) => {
    setSaveError(null);
    setOpenDropdown(null);
    setValues((prev) => (prev.type === nextType ? prev : { ...prev, type: nextType }));
  }, []);

  const setSurface = useCallback((nextSurface: string) => {
    setSaveError(null);
    setOpenDropdown(null);
    setValues((prev) =>
      prev.surface === nextSurface ? prev : { ...prev, surface: nextSurface }
    );
  }, []);

  const setIsRoofed = useCallback((is_roofed: boolean) => {
    setSaveError(null);
    setValues((prev) => (prev.is_roofed === is_roofed ? prev : { ...prev, is_roofed }));
  }, []);

  const setDefaultDuration = useCallback((duration: CourtDurationOption) => {
    setSaveError(null);
    setValues((prev) =>
      prev.defaultDurationMinutes === duration
        ? prev
        : { ...prev, defaultDurationMinutes: duration }
    );
  }, []);

  const setPriceForDuration = useCallback((duration: CourtDurationOption, rawValue: string) => {
    setSaveError(null);
    const digitsOnly = rawValue.replace(/\D/g, '');
    const parsed: number | '' = digitsOnly === '' ? '' : Number(digitsOnly);
    setValues((prev) => ({
      ...prev,
      pricesByDuration: {
        ...prev.pricesByDuration,
        [duration]: parsed,
      },
    }));
  }, []);

  const toggleBlockedCourt = useCallback((targetCourtId: string) => {
    setSaveError(null);
    const strId = String(targetCourtId);
    setValues((prev) => {
      const exists = prev.blockedCourts.includes(strId);
      return {
        ...prev,
        blockedCourts: exists
          ? prev.blockedCourts.filter((id) => id !== strId)
          : [...prev.blockedCourts, strId],
      };
    });
  }, []);

  const executeSave = useCallback(async (): Promise<boolean> => {
    if (saveInFlightRef.current || externalIsSaving) return false;
    closeAllFloatingMenus();
    const check = validateCourtForm(values);
    if (!check.isValid) {
      setShowValidationErrors(true);
      setShowDiscardConfirm(false);
      return false;
    }

    saveInFlightRef.current = true;
    setIsSubmitting(true);
    setSaveError(null);
    try {
      const payload = buildCourtSavePayload(values, isEditing ? court : null);
      await onSave(payload);
      if (mountedRef.current) {
        setShowDiscardConfirm(false);
      }
      return true;
    } catch (err: any) {
      if (mountedRef.current) {
        setShowDiscardConfirm(false);
        setSaveError(
          err?.message || 'No pudimos guardar los cambios de la cancha. Intentá nuevamente.'
        );
      }
      return false;
    } finally {
      saveInFlightRef.current = false;
      if (mountedRef.current) {
        setIsSubmitting(false);
      }
    }
  }, [closeAllFloatingMenus, court, externalIsSaving, isEditing, onSave, values]);

  const requestClose = useCallback(() => {
    if (isBusy || deleteFlowState === 'counting' || deleteFlowState === 'deleting') {
      return;
    }
    closeAllFloatingMenus();
    if (!isDirty) {
      onClose();
      return;
    }
    setShowDiscardConfirm(true);
  }, [closeAllFloatingMenus, deleteFlowState, isBusy, isDirty, onClose]);

  const cancelDiscardConfirm = useCallback(() => {
    setShowDiscardConfirm(false);
  }, []);

  const confirmDiscardChanges = useCallback(() => {
    setShowDiscardConfirm(false);
    clearDeleteTimer();
    onClose();
  }, [clearDeleteTimer, onClose]);

  const handleSaveFromDiscard = useCallback(async () => {
    await executeSave();
  }, [executeSave]);

  // Flujo de eliminación con confirmación y período de cancelación de 6 segundos
  const requestDeleteConfirm = useCallback(() => {
    if (!isEditing || isBusy || deleteFlowState !== 'idle') return;
    closeAllFloatingMenus();
    setDeleteError(null);
    setDeleteFlowState('confirm');
  }, [closeAllFloatingMenus, deleteFlowState, isBusy, isEditing]);

  const cancelDeleteConfirm = useCallback(() => {
    if (deleteFlowState === 'deleting') return;
    clearDeleteTimer();
    deleteInFlightRef.current = false;
    setDeleteError(null);
    setDeleteFlowState('idle');
  }, [clearDeleteTimer, deleteFlowState]);

  const runRealDelete = useCallback(async () => {
    if (!isEditing || !court?.id || deleteInFlightRef.current) return;
    deleteInFlightRef.current = true;
    clearDeleteTimer();
    setDeleteFlowState('deleting');
    setDeleteError(null);
    try {
      await onDelete(court.id);
    } catch (err: any) {
      deleteInFlightRef.current = false;
      if (mountedRef.current) {
        setDeleteError(
          err?.message || 'No pudimos eliminar la cancha. Intentá nuevamente.'
        );
        setDeleteFlowState('error');
      }
    }
  }, [clearDeleteTimer, court?.id, isEditing, onDelete]);

  const confirmDeleteWithCountdown = useCallback(() => {
    if (!isEditing || !court?.id || deleteInFlightRef.current) return;
    clearDeleteTimer();
    setDeleteError(null);
    setDeleteFlowState('counting');
    deleteTimerRef.current = setTimeout(() => {
      deleteTimerRef.current = null;
      if (!mountedRef.current) return;
      void runRealDelete();
    }, deleteCountdownMs);
  }, [clearDeleteTimer, court?.id, deleteCountdownMs, isEditing, runRealDelete]);

  return {
    isEditing,
    values,
    isDirty,
    validation,
    showValidationErrors,
    isBusy,
    saveError,
    openDropdown,
    openInfoBadge,
    isActionsMenuOpen,
    showDiscardConfirm,
    deleteFlowState,
    deleteError,
    hasOverlayDialog,
    toggleDropdown,
    toggleInfoBadge,
    toggleActionsMenu,
    closeAllFloatingMenus,
    setOpenDropdown,
    setOpenInfoBadge,
    setIsActionsMenuOpen,
    setName,
    setStatus,
    setSport,
    setType,
    setSurface,
    setIsRoofed,
    setDefaultDuration,
    setPriceForDuration,
    toggleBlockedCourt,
    executeSave,
    requestClose,
    cancelDiscardConfirm,
    confirmDiscardChanges,
    handleSaveFromDiscard,
    requestDeleteConfirm,
    cancelDeleteConfirm,
    confirmDeleteWithCountdown,
    retryDelete: runRealDelete,
  };
}
