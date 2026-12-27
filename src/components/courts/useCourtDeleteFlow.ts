import { useCallback, useEffect, useRef, useState } from 'react';

export const COURT_DELETE_COUNTDOWN_MS = 6000;

export type CourtDeleteFlowState = 'idle' | 'confirm' | 'counting' | 'deleting' | 'error';

export interface UseCourtDeleteFlowParams {
  isEditing: boolean;
  courtId?: string | number | null;
  isBusy: boolean;
  onBeforeOpenConfirm?: () => void;
  onDelete: (id: number | string) => Promise<void> | void;
  deleteCountdownMs?: number;
  resetKey: string;
}

/**
 * Maquina de estados aislada para el borrado seguro de una cancha:
 * confirmacion -> espera cancelable (6 s por defecto) -> borrado real -> error/reintento.
 * No escribe ni invoca `onDelete` mientras dura la cuenta regresiva y limpia el timer al desmontar.
 */
export function useCourtDeleteFlow({
  isEditing,
  courtId,
  isBusy,
  onBeforeOpenConfirm,
  onDelete,
  deleteCountdownMs = COURT_DELETE_COUNTDOWN_MS,
  resetKey,
}: UseCourtDeleteFlowParams) {
  const [deleteFlowState, setDeleteFlowState] = useState<CourtDeleteFlowState>('idle');
  const [deleteError, setDeleteError] = useState<string | null>(null);

  const mountedRef = useRef(true);
  const deleteTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const deleteInFlightRef = useRef(false);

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
    setDeleteFlowState('idle');
    setDeleteError(null);
    clearDeleteTimer();
    deleteInFlightRef.current = false;
  }, [resetKey, clearDeleteTimer]);

  const requestDeleteConfirm = useCallback(() => {
    if (!isEditing || isBusy || deleteFlowState !== 'idle') return;
    onBeforeOpenConfirm?.();
    setDeleteError(null);
    setDeleteFlowState('confirm');
  }, [deleteFlowState, isBusy, isEditing, onBeforeOpenConfirm]);

  const cancelDeleteConfirm = useCallback(() => {
    if (deleteFlowState === 'deleting') return;
    clearDeleteTimer();
    deleteInFlightRef.current = false;
    setDeleteError(null);
    setDeleteFlowState('idle');
  }, [clearDeleteTimer, deleteFlowState]);

  const runRealDelete = useCallback(async () => {
    if (!isEditing || courtId === undefined || courtId === null || String(courtId) === '' || deleteInFlightRef.current) {
      return;
    }
    deleteInFlightRef.current = true;
    clearDeleteTimer();
    setDeleteFlowState('deleting');
    setDeleteError(null);
    try {
      await onDelete(courtId);
    } catch (err: any) {
      deleteInFlightRef.current = false;
      if (mountedRef.current) {
        setDeleteError(
          err?.message || 'No pudimos eliminar la cancha. Intentá nuevamente.'
        );
        setDeleteFlowState('error');
      }
    }
  }, [clearDeleteTimer, courtId, isEditing, onDelete]);

  const confirmDeleteWithCountdown = useCallback(() => {
    if (!isEditing || courtId === undefined || courtId === null || String(courtId) === '' || deleteInFlightRef.current) {
      return;
    }
    clearDeleteTimer();
    setDeleteError(null);
    setDeleteFlowState('counting');
    deleteTimerRef.current = setTimeout(() => {
      deleteTimerRef.current = null;
      if (!mountedRef.current) return;
      void runRealDelete();
    }, deleteCountdownMs);
  }, [clearDeleteTimer, courtId, deleteCountdownMs, isEditing, runRealDelete]);

  return {
    deleteFlowState,
    deleteError,
    isDeleteLocked: deleteFlowState === 'counting' || deleteFlowState === 'deleting',
    hasDeleteDialog: deleteFlowState !== 'idle',
    clearDeleteTimer,
    requestDeleteConfirm,
    cancelDeleteConfirm,
    confirmDeleteWithCountdown,
    retryDelete: runRealDelete,
  };
}
