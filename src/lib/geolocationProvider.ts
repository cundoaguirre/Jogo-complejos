export interface GeoCoordinates {
  lat: number;
  lng: number;
}

export type GeolocationFailureCode =
  | 'unsupported'
  | 'insecure_context'
  | 'permission_denied'
  | 'policy_blocked'
  | 'ambiguous'
  | 'position_unavailable'
  | 'timeout'
  | 'unknown';

export type GeolocationPermissionState =
  | 'granted'
  | 'prompt'
  | 'denied'
  | 'unavailable';

export type GeolocationStatus = 'granted' | GeolocationFailureCode;

export interface GeolocationResult {
  ok: boolean;
  status: GeolocationStatus;
  coordinates?: GeoCoordinates;
  accuracyMeters?: number;
  errorCode?: GeolocationFailureCode;
  permissionState?: GeolocationPermissionState;
  isSecureContext?: boolean;
  isInIframe?: boolean;
  policyAllowed?: boolean | null;
  message?: string;
  diagnosticDetail?: string;
}

export interface GeolocationPolicyLike {
  allowsFeature?: (feature: string) => boolean;
}

export interface GeolocationPermissionsLike {
  query?: (descriptor: { name: string }) => Promise<{ state?: string }>;
}

export interface GeolocationApiLike {
  getCurrentPosition: (
    successCallback: PositionCallback,
    errorCallback?: PositionErrorCallback | null,
    options?: PositionOptions
  ) => void;
}

export interface GeolocationProviderDependencies {
  geolocation?: GeolocationApiLike | null;
  permissions?: GeolocationPermissionsLike | null;
  permissionsPolicy?: GeolocationPolicyLike | null;
  isSecureContext?: boolean;
  isInIframe?: boolean;
}

export const DEFAULT_GEOLOCATION_OPTIONS: Readonly<PositionOptions> = {
  enableHighAccuracy: true,
  timeout: 10000,
  maximumAge: 60000,
};

export function areValidCoordinates(coords: unknown): coords is GeoCoordinates {
  if (!coords || typeof coords !== 'object') return false;
  const { lat, lng } = coords as { lat?: unknown; lng?: unknown };
  return (
    typeof lat === 'number' &&
    typeof lng === 'number' &&
    Number.isFinite(lat) &&
    Number.isFinite(lng) &&
    lat >= -90 &&
    lat <= 90 &&
    lng >= -180 &&
    lng <= 180
  );
}

export function roundCoordinate(value: number, precision: number = 6): number {
  const factor = Math.pow(10, precision);
  return Math.round(value * factor) / factor;
}

function resolveSecureContextFlag(deps: GeolocationProviderDependencies): boolean | undefined {
  if (typeof deps.isSecureContext === 'boolean') {
    return deps.isSecureContext;
  }
  if (typeof window !== 'undefined' && typeof window.isSecureContext === 'boolean') {
    return window.isSecureContext;
  }
  return undefined;
}

function resolveInIframeFlag(deps: GeolocationProviderDependencies): boolean {
  if (typeof deps.isInIframe === 'boolean') {
    return deps.isInIframe;
  }
  if (typeof window === 'undefined') {
    return false;
  }
  try {
    return window.self !== window.top;
  } catch {
    return true;
  }
}

function resolvePolicyAllowedFlag(deps: GeolocationProviderDependencies): boolean | null {
  const policyObj =
    deps.permissionsPolicy !== undefined
      ? deps.permissionsPolicy
      : typeof document !== 'undefined'
        ? ((document as any).permissionsPolicy || (document as any).featurePolicy || null)
        : null;

  if (policyObj && typeof policyObj.allowsFeature === 'function') {
    try {
      const allowed = policyObj.allowsFeature('geolocation');
      if (typeof allowed === 'boolean') {
        return allowed;
      }
    } catch {
      return null;
    }
  }
  return null;
}

function hasPermissionsPolicyMessageEvidence(rawMessage?: string | null): boolean {
  const msg = String(rawMessage || '').trim();
  if (!msg) return false;
  return /permissions[- ]policy|feature[- ]policy|disabled in this document|disallowed by permissions policy|blocked by permissions policy|allow="geolocation"/i.test(
    msg
  );
}

async function queryGeolocationPermissionState(
  permissions?: GeolocationPermissionsLike | null
): Promise<GeolocationPermissionState> {
  const targetPermissions =
    permissions !== undefined
      ? permissions
      : typeof navigator !== 'undefined'
        ? ((navigator as any).permissions as GeolocationPermissionsLike | undefined)
        : undefined;

  if (!targetPermissions || typeof targetPermissions.query !== 'function') {
    return 'unavailable';
  }

  try {
    const status = await targetPermissions.query({ name: 'geolocation' });
    const raw = status?.state;
    if (raw === 'granted' || raw === 'prompt' || raw === 'denied') {
      return raw;
    }
    return 'unavailable';
  } catch {
    return 'unavailable';
  }
}

function normalizePositionOptions(options: PositionOptions = {}): PositionOptions {
  const timeout =
    typeof options.timeout === 'number' &&
    Number.isFinite(options.timeout) &&
    options.timeout > 0
      ? Math.round(options.timeout)
      : DEFAULT_GEOLOCATION_OPTIONS.timeout;

  const maximumAge =
    typeof options.maximumAge === 'number' &&
    Number.isFinite(options.maximumAge) &&
    options.maximumAge >= 0
      ? Math.round(options.maximumAge)
      : DEFAULT_GEOLOCATION_OPTIONS.maximumAge;

  const enableHighAccuracy =
    typeof options.enableHighAccuracy === 'boolean'
      ? options.enableHighAccuracy
      : DEFAULT_GEOLOCATION_OPTIONS.enableHighAccuracy;

  return {
    enableHighAccuracy,
    timeout,
    maximumAge,
  };
}

function buildDiagnosticDetail(parts: Record<string, unknown>): string {
  return Object.entries(parts)
    .filter(([, value]) => value !== undefined && value !== '')
    .map(([key, value]) => `${key}=${String(value)}`)
    .join('; ');
}

export class GeolocationProvider {
  private readonly deps: GeolocationProviderDependencies;

  constructor(deps: GeolocationProviderDependencies = {}) {
    this.deps = deps;
  }

  async getCurrentPosition(options: PositionOptions = {}): Promise<GeolocationResult> {
    const isSecureContext = resolveSecureContextFlag(this.deps);
    const isInIframe = resolveInIframeFlag(this.deps);
    const policyAllowed = resolvePolicyAllowedFlag(this.deps);

    if (isSecureContext === false) {
      return {
        ok: false,
        status: 'insecure_context',
        errorCode: 'insecure_context',
        permissionState: 'unavailable',
        isSecureContext: false,
        isInIframe,
        policyAllowed,
        message:
          'La geolocalización automática requiere una conexión segura (HTTPS). Mové el marcador en el mapa o completá la dirección manualmente.',
        diagnosticDetail: buildDiagnosticDetail({
          reason: 'insecure_context',
          isSecureContext: false,
          isInIframe,
        }),
      };
    }

    if (policyAllowed === false) {
      return {
        ok: false,
        status: 'policy_blocked',
        errorCode: 'policy_blocked',
        permissionState: 'unavailable',
        isSecureContext,
        isInIframe,
        policyAllowed: false,
        message:
          'El entorno o marco actual restringe el acceso a la ubicación por política del navegador. Mové el marcador en el mapa o cargá la dirección manualmente.',
        diagnosticDetail: buildDiagnosticDetail({
          reason: 'permissions_policy_disallowed',
          policyAllowed: false,
          isSecureContext,
          isInIframe,
        }),
      };
    }

    const geolocationApi =
      this.deps.geolocation !== undefined
        ? this.deps.geolocation
        : typeof navigator !== 'undefined'
          ? navigator.geolocation
          : undefined;

    if (!geolocationApi || typeof geolocationApi.getCurrentPosition !== 'function') {
      return {
        ok: false,
        status: 'unsupported',
        errorCode: 'unsupported',
        permissionState: 'unavailable',
        isSecureContext,
        isInIframe,
        policyAllowed,
        message:
          'Tu navegador no permite geolocalización automática. Podés ubicar el marcador manualmente o ingresar la dirección.',
        diagnosticDetail: buildDiagnosticDetail({
          reason: 'geolocation_api_unavailable',
          isSecureContext,
          isInIframe,
        }),
      };
    }

    const initialPermissionState = await queryGeolocationPermissionState(this.deps.permissions);
    const resolvedOptions = normalizePositionOptions(options);
    const guardTimeoutMs = (resolvedOptions.timeout ?? 10000) + 1500;

    return new Promise<GeolocationResult>((resolve) => {
      let settled = false;
      const finish = (result: GeolocationResult) => {
        if (settled) return;
        settled = true;
        clearTimeout(guardTimer);
        resolve(result);
      };

      const guardTimer = setTimeout(() => {
        finish({
          ok: false,
          status: 'timeout',
          errorCode: 'timeout',
          permissionState: initialPermissionState,
          isSecureContext,
          isInIframe,
          policyAllowed,
          message:
            'La ubicación tardó demasiado en responder. Mové el marcador en el mapa o cargá la dirección manualmente.',
          diagnosticDetail: buildDiagnosticDetail({
            reason: 'safety_timeout_guard',
            timeoutMs: resolvedOptions.timeout,
            permissionState: initialPermissionState,
            isInIframe,
          }),
        });
      }, guardTimeoutMs);

      try {
        geolocationApi.getCurrentPosition(
          (position) => {
            const rawLat = position?.coords?.latitude;
            const rawLng = position?.coords?.longitude;
            if (!areValidCoordinates({ lat: rawLat, lng: rawLng })) {
              finish({
                ok: false,
                status: 'position_unavailable',
                errorCode: 'position_unavailable',
                permissionState: initialPermissionState,
                isSecureContext,
                isInIframe,
                policyAllowed,
                message: 'No pudimos obtener coordenadas válidas desde el dispositivo.',
                diagnosticDetail: buildDiagnosticDetail({
                  reason: 'invalid_coordinates',
                  rawLat,
                  rawLng,
                  permissionState: initialPermissionState,
                }),
              });
              return;
            }

            const lat = roundCoordinate(rawLat);
            const lng = roundCoordinate(rawLng);
            if (!areValidCoordinates({ lat, lng })) {
              finish({
                ok: false,
                status: 'position_unavailable',
                errorCode: 'position_unavailable',
                permissionState: initialPermissionState,
                isSecureContext,
                isInIframe,
                policyAllowed,
                message: 'No pudimos obtener coordenadas válidas desde el dispositivo.',
                diagnosticDetail: buildDiagnosticDetail({
                  reason: 'invalid_rounded_coordinates',
                  lat,
                  lng,
                }),
              });
              return;
            }

            const rawAccuracy = position?.coords?.accuracy;
            const accuracyMeters =
              typeof rawAccuracy === 'number' &&
              Number.isFinite(rawAccuracy) &&
              rawAccuracy >= 0
                ? Math.round(rawAccuracy)
                : undefined;

            finish({
              ok: true,
              status: 'granted',
              coordinates: { lat, lng },
              accuracyMeters,
              permissionState:
                initialPermissionState === 'unavailable' ? 'granted' : initialPermissionState,
              isSecureContext,
              isInIframe,
              policyAllowed,
            });
          },
          (err) => {
            void (async () => {
              const rawCode = err?.code;
              const rawMessage = typeof err?.message === 'string' ? err.message : '';

              if (rawCode === 1) {
                const refreshedPermissionState =
                  initialPermissionState === 'prompt' || initialPermissionState === 'unavailable'
                    ? await queryGeolocationPermissionState(this.deps.permissions)
                    : initialPermissionState;

                if (hasPermissionsPolicyMessageEvidence(rawMessage)) {
                  finish({
                    ok: false,
                    status: 'policy_blocked',
                    errorCode: 'policy_blocked',
                    permissionState: refreshedPermissionState,
                    isSecureContext,
                    isInIframe,
                    policyAllowed,
                    message:
                      'El marco o política del navegador bloqueó la geolocalización automática. Podés mover el marcador en el mapa o completar la dirección manualmente.',
                    diagnosticDetail: buildDiagnosticDetail({
                      code: rawCode,
                      rawMessage,
                      permissionState: refreshedPermissionState,
                      policyAllowed,
                      isInIframe,
                      isSecureContext,
                    }),
                  });
                  return;
                }

                // Solo reportar "permission_denied" cuando el navegador confirma explícitamente
                // que el permiso está denegado y no hay ambigüedad de política de iframe.
                const hasClearPermissionDenial =
                  refreshedPermissionState === 'denied' &&
                  (!isInIframe || policyAllowed === true);

                if (hasClearPermissionDenial) {
                  finish({
                    ok: false,
                    status: 'permission_denied',
                    errorCode: 'permission_denied',
                    permissionState: refreshedPermissionState,
                    isSecureContext,
                    isInIframe,
                    policyAllowed,
                    message:
                      'No diste permiso de ubicación. Podés habilitarlo en el navegador, mover el marcador en el mapa o completar la dirección manualmente.',
                    diagnosticDetail: buildDiagnosticDetail({
                      code: rawCode,
                      rawMessage,
                      permissionState: refreshedPermissionState,
                      policyAllowed,
                      isInIframe,
                      isSecureContext,
                    }),
                  });
                  return;
                }

                finish({
                  ok: false,
                  status: 'ambiguous',
                  errorCode: 'ambiguous',
                  permissionState: refreshedPermissionState,
                  isSecureContext,
                  isInIframe,
                  policyAllowed,
                  message:
                    'No pudimos acceder a la ubicación automática en este navegador o ventana. Verificá los permisos de ubicación o mové el marcador manualmente en el mapa.',
                  diagnosticDetail: buildDiagnosticDetail({
                    reason: 'cannot_distinguish_denial_vs_policy',
                    code: rawCode,
                    rawMessage,
                    permissionState: refreshedPermissionState,
                    policyAllowed,
                    isInIframe,
                    isSecureContext,
                  }),
                });
                return;
              }

              if (rawCode === 3) {
                finish({
                  ok: false,
                  status: 'timeout',
                  errorCode: 'timeout',
                  permissionState: initialPermissionState,
                  isSecureContext,
                  isInIframe,
                  policyAllowed,
                  message:
                    'La ubicación tardó demasiado en responder. Mové el marcador en el mapa o cargá la dirección manualmente.',
                  diagnosticDetail: buildDiagnosticDetail({
                    code: rawCode,
                    rawMessage,
                    permissionState: initialPermissionState,
                    isInIframe,
                  }),
                });
                return;
              }

              if (rawCode === 2) {
                finish({
                  ok: false,
                  status: 'position_unavailable',
                  errorCode: 'position_unavailable',
                  permissionState: initialPermissionState,
                  isSecureContext,
                  isInIframe,
                  policyAllowed,
                  message:
                    'No se pudo determinar tu ubicación actual. Probá moviendo el pin en el mapa.',
                  diagnosticDetail: buildDiagnosticDetail({
                    code: rawCode,
                    rawMessage,
                    permissionState: initialPermissionState,
                    isInIframe,
                  }),
                });
                return;
              }

              finish({
                ok: false,
                status: 'unknown',
                errorCode: 'unknown',
                permissionState: initialPermissionState,
                isSecureContext,
                isInIframe,
                policyAllowed,
                message:
                  'No pudimos obtener tu ubicación. Usá el mapa o ingresá la dirección manualmente.',
                diagnosticDetail: buildDiagnosticDetail({
                  code: rawCode,
                  rawMessage,
                  permissionState: initialPermissionState,
                  isInIframe,
                }),
              });
            })();
          },
          resolvedOptions
        );
      } catch (err: any) {
        finish({
          ok: false,
          status: 'unknown',
          errorCode: 'unknown',
          permissionState: initialPermissionState,
          isSecureContext,
          isInIframe,
          policyAllowed,
          message:
            'No pudimos iniciar la geolocalización automática. Usá el mapa o ingresá la dirección manualmente.',
          diagnosticDetail: buildDiagnosticDetail({
            reason: 'getCurrentPosition_threw',
            rawMessage: err?.message || String(err),
            isInIframe,
            isSecureContext,
          }),
        });
      }
    });
  }
}

export const defaultGeolocationProvider = new GeolocationProvider();

export function requestBrowserGeolocation(
  options: PositionOptions = {},
  deps?: GeolocationProviderDependencies
): Promise<GeolocationResult> {
  const provider = deps ? new GeolocationProvider(deps) : defaultGeolocationProvider;
  return provider.getCurrentPosition(options);
}
