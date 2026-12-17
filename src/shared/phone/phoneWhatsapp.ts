import {
  normalizePhoneCountryCode,
  parsePhoneInput,
  parsePhoneInputFlexible,
} from './phoneEngine';
import type { WhatsappLinkInput, WhatsappLinkResult } from './types';

/**
 * Resuelve los dígitos internacionales listos para `https://wa.me/<digits>`.
 * - Respeta cualquier número internacional válido (`+598...`, `+56...`, `+55...`, `+34...`, `+44...`, `+1...`, etc.)
 *   sin aplicar prefijos argentinos.
 * - Para números argentinos válidos de 10 dígitos nacionales (ej. `11 3803 2662` o `0351 15 998-8776`),
 *   asegura el formato `549<10 dígitos>` requerido por WhatsApp en Argentina.
 * - Rechaza de forma segura números inválidos, ambiguos sin país explícito o incompletos devolviendo `null`.
 */
export function resolveWhatsappDigits(
  rawPhone: unknown,
  options: { countryCode?: string | null } = {}
): string | null {
  const explicitCountry = normalizePhoneCountryCode(options.countryCode) ?? undefined;
  const parsed = parsePhoneInputFlexible(rawPhone, explicitCountry);
  if (!parsed.isValid || !parsed.e164) {
    return null;
  }

  const e164Digits = parsed.e164.replace(/\D/g, '');
  if (!e164Digits) return null;

  if (parsed.countryCode === 'AR') {
    if (e164Digits.startsWith('549') && e164Digits.length === 13) {
      return e164Digits;
    }
    const nationalDigits = String(parsed.nationalNumber || '').replace(/\D/g, '');
    if (nationalDigits.length === 10) {
      return `549${nationalDigits}`;
    }
  }

  return e164Digits;
}

/**
 * Construye una URL `https://wa.me/...` lista para consumidores UI/servicios,
 * o `null` si el número es inválido, incompleto o no interpretable.
 */
export function buildWhatsappUrl(
  rawPhone: unknown,
  options: {
    countryCode?: string | null;
    message?: string | null;
  } = {}
): string | null {
  const digits = resolveWhatsappDigits(rawPhone, {
    countryCode: options.countryCode,
  });
  if (!digits) return null;

  const cleanMessage =
    typeof options.message === 'string' ? options.message.trim() : '';
  const query = cleanMessage ? `?text=${encodeURIComponent(cleanMessage)}` : '';
  return `https://wa.me/${digits}${query}`;
}

/**
 * Interfaz centralizada para construir enlaces de WhatsApp (`https://wa.me/...`)
 * a partir de números validados internacionalmente.
 */
export function buildWhatsappLink(input: WhatsappLinkInput): WhatsappLinkResult {
  const parsed = parsePhoneInput(input.phone, input.countryCode);

  if (parsed.status === 'empty') {
    return {
      ok: false,
      url: null,
      e164: null,
      whatsappDigits: null,
      countryCode: null,
      reason: 'empty_phone',
    };
  }

  if (!parsed.isValid || !parsed.e164 || !parsed.canFormatWhatsapp) {
    return {
      ok: false,
      url: null,
      e164: null,
      whatsappDigits: null,
      countryCode: parsed.countryCode,
      reason: 'invalid_phone',
    };
  }

  const whatsappDigits = parsed.e164.replace(/\D/g, '');
  if (!whatsappDigits) {
    return {
      ok: false,
      url: null,
      e164: null,
      whatsappDigits: null,
      countryCode: parsed.countryCode,
      reason: 'invalid_phone',
    };
  }

  const cleanMessage = typeof input.message === 'string' ? input.message.trim() : '';
  const query = cleanMessage ? `?text=${encodeURIComponent(cleanMessage)}` : '';

  return {
    ok: true,
    url: `https://wa.me/${whatsappDigits}${query}`,
    e164: parsed.e164,
    whatsappDigits,
    countryCode: parsed.countryCode,
  };
}

export function isWhatsappCallablePhone(
  rawPhone: unknown,
  countryCode?: string | null
): boolean {
  const result = buildWhatsappLink({
    phone: typeof rawPhone === 'string' ? rawPhone : '',
    countryCode,
  });
  return result.ok;
}
