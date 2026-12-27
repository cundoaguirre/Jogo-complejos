import { useCallback, useState } from 'react';
import type { Court } from '../../../types';
import { deleteCourtInFirestore, saveCourtInFirestore } from '../../../lib/firestoreSync';

export function useComplexCourtsActions(complexId: string) {
  const targetId = String(complexId || '').trim();
  const [isSavingCourt, setIsSavingCourt] = useState(false);

  const saveCourt = useCallback(
    async (courtPayload: Partial<Court>) => {
      setIsSavingCourt(true);
      try {
        await saveCourtInFirestore(targetId, courtPayload);
      } catch (error) {
        console.warn('Error saving court to Firestore:', error);
        throw error;
      } finally {
        setIsSavingCourt(false);
      }
    },
    [targetId]
  );

  const deleteCourt = useCallback(
    async (id: number | string) => {
      try {
        await deleteCourtInFirestore(id, targetId);
      } catch (error) {
        console.warn('Error deleting court in Firestore:', error);
        throw error;
      }
    },
    [targetId]
  );

  return {
    isSavingCourt,
    saveCourt,
    deleteCourt,
  };
}
