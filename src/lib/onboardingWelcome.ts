/**
 * Utilidades puras para la experiencia de bienvenida y regalo posterior
 * al registro exitoso de un complejo en Jogo.
 *
 * No realiza lecturas ni escrituras en Firestore ni recalcula fechas de trial.
 */

export const ONBOARDING_WELCOME_ASSETS = {
  jogoLogoGreenSrc: '/assets/aistudio/Photoroom-20260208_161338_e1bc74ca.png',
  jogoLogoGreenFallbackSrc: '/Logo-jogo-blanco.jpg',
  welcomeSlideIllustrationSrc: '/assets/aistudio/1797811938293_ba0656f1.png',
  giftSlideIllustrationSrc: '/assets/aistudio/1797915847950_22a8610b.png',
} as const;

/**
 * Extrae únicamente el primer nombre del titular a partir de un nombre completo.
 * Ejemplo: "Juan Martín Pérez" -> "Juan".
 */
export function extractWelcomeFirstName(rawName?: string | null): string {
  if (typeof rawName !== 'string') return '';
  const normalized = rawName.trim().replace(/\s+/g, ' ');
  if (!normalized) return '';
  const firstToken = normalized.split(' ')[0] || '';
  return firstToken.replace(/[,;:!¡?¿]+$/g, '');
}

/**
 * Formatea la fecha real de finalización del período de prueba registrada por el sistema.
 * Devuelve null si no hay una marca de tiempo válida; nunca inventa ni reinicia fechas.
 *
 * Ejemplo de salida: "Finaliza el 19 de nov."
 */
export function formatTrialEndDateLabel(
  trialEndsAtMs?: number | null,
  timeZone?: string | null
): string | null {
  if (typeof trialEndsAtMs !== 'number' || !Number.isFinite(trialEndsAtMs) || trialEndsAtMs <= 0) {
    return null;
  }

  const date = new Date(trialEndsAtMs);
  if (Number.isNaN(date.getTime())) {
    return null;
  }

  let formatter: Intl.DateTimeFormat;
  try {
    formatter = new Intl.DateTimeFormat('es-AR', {
      day: 'numeric',
      month: 'short',
      ...(timeZone && timeZone.trim() ? { timeZone: timeZone.trim() } : {}),
    });
  } catch {
    formatter = new Intl.DateTimeFormat('es-AR', {
      day: 'numeric',
      month: 'short',
    });
  }

  const parts = formatter.formatToParts(date);
  const day = parts.find((p) => p.type === 'day')?.value;
  const rawMonth = parts.find((p) => p.type === 'month')?.value;

  if (!day || !rawMonth) {
    return `Finaliza el ${formatter.format(date)}`;
  }

  const normalizedMonth = rawMonth.toLowerCase().replace(/\.+$/, '');
  return `Finaliza el ${day} de ${normalizedMonth}.`;
}
