export type PublicOriginEnvironment = 'production' | 'staging';

export const STAGING_HOST_PREFIX = 'jogo-complejos-staging' as const;

export function normalizeOriginUrl(raw?: string | null): string {
  const val = (raw || '').trim();
  if (!val) return '';
  try {
    const withProtocol = /^https?:\/\//i.test(val) ? val : `https://${val}`;
    const parsed = new URL(withProtocol);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '';
    return parsed.origin.replace(/\/+$/, '');
  } catch {
    return '';
  }
}

export function isAiStudioOrLocalHostname(hostname?: string): boolean {
  const host = (
    hostname ??
    (typeof window !== 'undefined' ? window.location.hostname : '')
  )
    .toLowerCase()
    .trim();
  if (!host) return true;
  return (
    host === 'localhost' ||
    host === '127.0.0.1' ||
    host.endsWith('.run.app') ||
    host.endsWith('aistudio.google.com') ||
    host.endsWith('.googleusercontent.com') ||
    (!host.endsWith('.web.app') && host.includes('ais-'))
  );
}

export function isStagingHostingHostname(hostname?: string): boolean {
  const host = (hostname || '').toLowerCase().trim();
  if (!host) return false;
  return (
    host === `${STAGING_HOST_PREFIX}.web.app` ||
    host === `${STAGING_HOST_PREFIX}.firebaseapp.com` ||
    host.startsWith(`${STAGING_HOST_PREFIX}--`)
  );
}

/**
 * Pure client-safe allowlist/denylist check free of any Production identifiers
 * so Staging bundles never contain Production project IDs or Vercel domains.
 */
export function isAllowedPublicHostnameForEnvironment(
  hostname: string | undefined,
  environment: PublicOriginEnvironment
): boolean {
  const host = (hostname || '').toLowerCase().trim();
  if (!host || isAiStudioOrLocalHostname(host)) return false;
  if (environment === 'staging') {
    if (host.endsWith('.vercel.app')) return false;
    return isStagingHostingHostname(host);
  }
  return !isStagingHostingHostname(host);
}
