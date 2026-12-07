import { sharedEntityStore } from './entityStore';
import { sharedInFlightCoordinator } from './inFlightCoordinator';
import { clearSessionNavigationState } from './navigationState';
import { sharedQueryPageStore } from './queryPageStore';

export type SessionResetReason =
  | 'logout'
  | 'account_switch'
  | 'auth_cleared'
  | 'manual_reset'
  | 'test_reset';

type SessionResetHandler = (reason: SessionResetReason) => void;

let currentSessionGeneration = 1;
let currentActiveSessionUid: string | null = null;
const registeredSessionResetHandlers = new Set<SessionResetHandler>();

/**
 * Devuelve la generación monotónica de sesión activa en memoria.
 * Se incrementa en cada cierre de sesión o cambio de cuenta autenticada.
 */
export function getSessionGeneration(): number {
  return currentSessionGeneration;
}

/**
 * Indica si una generación capturada al iniciar una operación async o suscripción
 * sigue correspondiendo a la sesión vigente.
 */
export function isSessionGenerationCurrent(expectedGeneration: number): boolean {
  return expectedGeneration === currentSessionGeneration;
}

/**
 * Devuelve el UID actualmente vinculado al ciclo de vida en memoria (o null si no hay sesión).
 */
export function getActiveSessionUid(): string | null {
  return currentActiveSessionUid;
}

/**
 * Registra limpiadores específicos de caché/suscripciones por módulo
 * (bookings, finanzas, firestoreSync, cobranza semanal) para evitar ciclos de importación.
 */
export function registerSessionResetHandler(handler: SessionResetHandler): () => void {
  registeredSessionResetHandlers.add(handler);
  return () => {
    registeredSessionResetHandlers.delete(handler);
  };
}

/**
 * Limpia de forma idempotente toda la infraestructura en memoria de la sesión actual
 * e invalida cualquier operación async / listener / promesa tardía de generaciones anteriores.
 * Nunca toca datos persistidos en Firestore.
 */
export function resetClientSessionState(reason: SessionResetReason = 'logout'): number {
  currentSessionGeneration += 1;
  if (reason === 'logout' || reason === 'auth_cleared' || reason === 'test_reset') {
    currentActiveSessionUid = null;
  }

  // 1. Invalidar y abortar toda operación en vuelo para que promesas tardías no contaminen ni sean reutilizadas
  sharedInFlightCoordinator.clearAll('Operación cancelada por cambio o cierre de sesión.');

  // 2. Limpiar estado de navegación en memoria y caches compartidas avanzando epochs monotónicos
  clearSessionNavigationState();
  sharedQueryPageStore.clearScope();
  sharedEntityStore.clearScope();

  // 3. Ejecutar limpiadores registrados por dominio (listeners activos, suscripciones compartidas, trackers)
  for (const handler of Array.from(registeredSessionResetHandlers)) {
    try {
      handler(reason);
    } catch (err) {
      console.warn('[SessionLifecycle] Error en reset handler de sesión:', err);
    }
  }

  return currentSessionGeneration;
}

/**
 * Sincroniza el UID autenticado con el ciclo de vida de caché en memoria.
 * - Si cambia de cuenta (`uidA -> uidB`) ejecuta limpieza total inmediata.
 * - Si pasa de autenticado a anónimo (`uidA -> null`) ejecuta limpieza total.
 */
export function syncAuthenticatedSessionUid(nextUid: string | null | undefined): {
  previousUid: string | null;
  currentUid: string | null;
  resetPerformed: boolean;
  generation: number;
} {
  const normalizedNext =
    typeof nextUid === 'string' && nextUid.trim().length > 0 ? nextUid.trim() : null;
  const previousUid = currentActiveSessionUid;

  if (previousUid !== null && normalizedNext === null) {
    currentActiveSessionUid = null;
    const generation = resetClientSessionState('auth_cleared');
    return {
      previousUid,
      currentUid: null,
      resetPerformed: true,
      generation,
    };
  }

  if (previousUid !== null && normalizedNext !== null && previousUid !== normalizedNext) {
    currentActiveSessionUid = normalizedNext;
    const generation = resetClientSessionState('account_switch');
    return {
      previousUid,
      currentUid: normalizedNext,
      resetPerformed: true,
      generation,
    };
  }

  currentActiveSessionUid = normalizedNext;
  return {
    previousUid,
    currentUid: normalizedNext,
    resetPerformed: false,
    generation: currentSessionGeneration,
  };
}
