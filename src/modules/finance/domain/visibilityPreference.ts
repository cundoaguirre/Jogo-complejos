/**
 * Persistencia local de la preferencia de visibilidad de montos en Finanzas.
 * Usa almacenamiento local del dispositivo para recordar la última elección
 * del usuario sin escribir en Firestore ni alterar documentos del complejo.
 */

export const FINANCE_AMOUNTS_HIDDEN_STORAGE_KEY = 'jogo_finance_amounts_hidden';

export interface FinancePreferenceStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

function resolveDefaultStorage(
  storage?: FinancePreferenceStorage | null
): FinancePreferenceStorage | null {
  if (storage !== undefined) {
    return storage;
  }
  if (typeof window === 'undefined') {
    return null;
  }
  try {
    return window.localStorage ?? null;
  } catch {
    return null;
  }
}

/**
 * Lee la preferencia guardada. Si no existe, es inválida o el almacenamiento
 * no está disponible, conserva el valor inicial por defecto (`false`: visible).
 */
export function loadFinanceAmountsHidden(
  storage?: FinancePreferenceStorage | null
): boolean {
  const target = resolveDefaultStorage(storage);
  if (!target) return false;
  try {
    return target.getItem(FINANCE_AMOUNTS_HIDDEN_STORAGE_KEY) === 'true';
  } catch {
    return false;
  }
}

/**
 * Guarda la elección del usuario (`'true'` oculto, `'false'` visible).
 * Si el almacenamiento falla o está bloqueado, degrada sin interrumpir la UI.
 */
export function saveFinanceAmountsHidden(
  hidden: boolean,
  storage?: FinancePreferenceStorage | null
): boolean {
  const target = resolveDefaultStorage(storage);
  if (!target) return false;
  try {
    target.setItem(FINANCE_AMOUNTS_HIDDEN_STORAGE_KEY, hidden ? 'true' : 'false');
    return true;
  } catch {
    return false;
  }
}
