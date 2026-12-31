import { FIREBASE_ENVIRONMENT } from './firebase';

export interface AppBranding {
  isStaging: boolean;
  appName: string;
  shortName: string;
  environmentBadge: string | null;
  loginLogoSrc: string;
  loginLogoFallbacks: string[];
  loginLogoHasWhiteCard: boolean;
  sidebarLogoSrc: string;
  sidebarLogoFallbacks: string[];
  headerIconSrc: string;
  headerIconFallbacks: string[];
  squareLogoSrc: string;
  squareLogoFallbacks: string[];
}

export function resolveAppBranding(
  environment: 'staging' | 'production' = FIREBASE_ENVIRONMENT
): AppBranding {
  if (environment === 'staging') {
    return {
      isStaging: true,
      appName: 'Jogo Test',
      shortName: 'Jogo Test',
      environmentBadge: null,
      loginLogoSrc: '/Logo-jogo-blanco.jpg',
      loginLogoFallbacks: ['/Jogo-icon-green.png'],
      loginLogoHasWhiteCard: true,
      sidebarLogoSrc: '/Logo-jogo-blanco.jpg',
      sidebarLogoFallbacks: ['/Jogo-icon-green.png'],
      headerIconSrc: '/Logo-jogo-blanco.jpg',
      headerIconFallbacks: ['/Jogo-icon-green.png'],
      squareLogoSrc: '/Logo-jogo-blanco.jpg',
      squareLogoFallbacks: ['/Jogo-icon-green.png'],
    };
  }

  return {
    isStaging: false,
    appName: 'Jogo',
    shortName: 'Jogo',
    environmentBadge: null,
    loginLogoSrc: '/assets/aistudio/Photoroom-20261027_123311_8fbc6431.png',
    loginLogoFallbacks: ['/assets/jogo-logo-white.png', '/logo-white.png'],
    loginLogoHasWhiteCard: false,
    sidebarLogoSrc: '/assets/jogo-logo-white.png',
    sidebarLogoFallbacks: ['/logo-white.png'],
    headerIconSrc: '/assets/jogo-logo-white.png',
    headerIconFallbacks: ['/logo-white.png'],
    squareLogoSrc: '/assets/aistudio/1798672253604_c12a3399.jpg',
    squareLogoFallbacks: ['/jogo-prod-512.png', '/assets/jogo-logo-white.png'],
  };
}

export const APP_BRANDING: AppBranding = resolveAppBranding(FIREBASE_ENVIRONMENT);
