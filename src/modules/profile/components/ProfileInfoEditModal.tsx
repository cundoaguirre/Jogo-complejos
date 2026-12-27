import React, { useEffect, useMemo, useRef, useState } from 'react';
import { AlertCircle, FileText, Loader2, LocateFixed, Store } from 'lucide-react';
import { PhoneInput } from '../../../components/shared/PhoneInput';
import { useSheetDragDismiss } from '../../../components/courts/useSheetDragDismiss';
import { GeoSearchSelect, type GeoSelectOption } from '../../../components/onboarding/GeoSearchSelect';
import {
  findGeoCountry,
  getSubdivisionLabel,
  loadGeoCities,
  loadGeoCountries,
  loadGeoSubdivisions,
  matchGeoSubdivisionKey,
  normalizeGeoSearchText,
  type GeoCityOption,
  type GeoCountryOption,
  type GeoSubdivisionOption,
} from '../../../lib/geoCatalog';
import { requestBrowserGeolocation } from '../../../lib/geolocationProvider';
import { resolveLocationFromCoordinates } from '../../../lib/locationResolution';
import { resolveInitialPhoneCountry } from '../../../shared/phone';
import { cn } from '../../../lib/utils';
import type {
  ComplexInfoDraft,
  ComplexProfileState,
  SaveProfileResult,
} from '../types/profile.types';
import type { SaveInfoMeta } from '../hooks/useComplexProfileMutations';
import {
  PROFILE_DESCRIPTION_MAX_LENGTH,
  areProfileInfoDraftsEqual,
} from '../utils/profileDerivations';

export interface ProfileInfoEditModalProps {
  profile: ComplexProfileState;
  complexContext: Record<string, any> | null | undefined;
  isSaving: boolean;
  phoneError: string | null;
  saveError: string | null;
  onClearPhoneError: () => void;
  onClearErrors: () => void;
  onSave: (draft: ComplexInfoDraft, meta: SaveInfoMeta) => Promise<SaveProfileResult>;
  onClose: () => void;
}

interface LocationFeedback {
  type: 'info' | 'warning' | 'success';
  text: string;
}

export const ProfileInfoEditModal: React.FC<ProfileInfoEditModalProps> = ({
  profile,
  complexContext,
  isSaving,
  phoneError,
  saveError,
  onClearPhoneError,
  onClearErrors,
  onSave,
  onClose,
}) => {
  const createInitialDraft = (): ComplexInfoDraft => ({
    name: profile.name || '',
    country: profile.country || '',
    countryCode: profile.countryCode || '',
    province: profile.province || '',
    locality: profile.locality || '',
    address: profile.address || '',
    coordinates: profile.coordinates ?? null,
    locationSource: profile.locationSource,
    alias: profile.alias || '',
    phone: profile.phone || '',
    description: profile.description || '',
  });

  const [baseline, setBaseline] = useState<ComplexInfoDraft>(() => createInitialDraft());
  const [initialPhone, setInitialPhone] = useState(() => String(profile.phone || '').trim());
  const [initialDescription, setInitialDescription] = useState(() =>
    String(profile.description || '')
  );
  const [nameTouched, setNameTouched] = useState(false);
  const [phoneCountry, setPhoneCountry] = useState<string>(
    () =>
      resolveInitialPhoneCountry({
        existingPhone: String(profile.phone || '').trim(),
        complexContext: {
          ...complexContext,
          countryCode: profile.countryCode || complexContext?.countryCode,
          country: profile.country || complexContext?.country,
        },
      }) || ''
  );

  const [draft, setDraft] = useState<ComplexInfoDraft>(() => createInitialDraft());

  // Catálogos geográficos compartidos con onboarding (sin lecturas Firestore)
  const [countries, setCountries] = useState<readonly GeoCountryOption[]>([]);
  const [countriesLoading, setCountriesLoading] = useState(false);
  const [subdivisions, setSubdivisions] = useState<readonly GeoSubdivisionOption[]>([]);
  const [subdivisionsLoading, setSubdivisionsLoading] = useState(false);
  const [cities, setCities] = useState<readonly GeoCityOption[]>([]);
  const [citiesLoading, setCitiesLoading] = useState(false);

  const [isLocating, setIsLocating] = useState(false);
  const [isReverseGeocoding, setIsReverseGeocoding] = useState(false);
  const [locationFeedback, setLocationFeedback] = useState<LocationFeedback | null>(null);
  const geocodeAbortRef = useRef<AbortController | null>(null);
  const scrollContainerRef = useRef<HTMLDivElement | null>(null);
  const activeGeoScrollTimerRef = useRef<number | null>(null);
  const [openGeoFieldId, setOpenGeoFieldId] = useState<string | null>(null);
  const [viewportMetrics, setViewportMetrics] = useState<{
    height: number | null;
    offsetTop: number;
    keyboardOpen: boolean;
  }>({ height: null, offsetTop: 0, keyboardOpen: false });

  useEffect(() => {
    return () => {
      if (geocodeAbortRef.current) {
        geocodeAbortRef.current.abort();
      }
      if (activeGeoScrollTimerRef.current !== null) {
        window.clearTimeout(activeGeoScrollTimerRef.current);
      }
    };
  }, []);

  // Adapta el bottom sheet al teclado móvil mediante visualViewport (sin encoger campos)
  useEffect(() => {
    if (typeof window === 'undefined' || !window.visualViewport) return;
    const vv = window.visualViewport;
    let baseHeight = window.innerHeight || vv.height;

    const syncViewport = () => {
      const currentInner = window.innerHeight || vv.height;
      if (currentInner > baseHeight) {
        baseHeight = currentInner;
      }
      const keyboardHeight = Math.max(0, baseHeight - (vv.height + vv.offsetTop));
      const keyboardOpen = keyboardHeight > 90;
      setViewportMetrics({
        height: keyboardOpen ? Math.round(vv.height) : null,
        offsetTop: keyboardOpen ? Math.round(vv.offsetTop) : 0,
        keyboardOpen,
      });
    };

    syncViewport();
    vv.addEventListener('resize', syncViewport);
    vv.addEventListener('scroll', syncViewport);
    return () => {
      vv.removeEventListener('resize', syncViewport);
      vv.removeEventListener('scroll', syncViewport);
    };
  }, []);

  const scrollFieldToTop = (fieldId: string) => {
    const scroller = scrollContainerRef.current;
    const targetEl = document.getElementById(fieldId);
    if (!scroller || !targetEl) return;
    const fieldWrapper = targetEl.closest('div.relative') || targetEl;
    const scrollerRect = scroller.getBoundingClientRect();
    const targetRect = fieldWrapper.getBoundingClientRect();
    const nextScrollTop = scroller.scrollTop + (targetRect.top - scrollerRect.top) - 16;
    if (typeof scroller.scrollTo === 'function') {
      scroller.scrollTo({ top: Math.max(0, nextScrollTop), behavior: 'smooth' });
    } else {
      scroller.scrollTop = Math.max(0, nextScrollTop);
    }
  };

  const handleGeoOpen = (fieldId: string) => {
    setOpenGeoFieldId(fieldId);
    if (activeGeoScrollTimerRef.current !== null) {
      window.clearTimeout(activeGeoScrollTimerRef.current);
    }
    activeGeoScrollTimerRef.current = window.setTimeout(() => {
      scrollFieldToTop(fieldId);
    }, 90);
  };

  useEffect(() => {
    if (!openGeoFieldId) return;
    const handleOutside = (event: MouseEvent | TouchEvent) => {
      const target = event.target as Element | null;
      if (!target) return;
      if (target.closest('[data-geo-select]') || target.closest('[data-geo-select-panel]')) {
        return;
      }
      setOpenGeoFieldId(null);
    };
    document.addEventListener('mousedown', handleOutside);
    document.addEventListener('touchstart', handleOutside);
    return () => {
      document.removeEventListener('mousedown', handleOutside);
      document.removeEventListener('touchstart', handleOutside);
    };
  }, [openGeoFieldId]);

  // Cuando el teclado termina de abrirse, asegurar que el selector o input activo siga visible
  useEffect(() => {
    if (!viewportMetrics.keyboardOpen) return;
    const timer = window.setTimeout(() => {
      if (openGeoFieldId) {
        scrollFieldToTop(openGeoFieldId);
        return;
      }
      const activeEl = document.activeElement as HTMLElement | null;
      if (activeEl && scrollContainerRef.current?.contains(activeEl)) {
        activeEl.scrollIntoView?.({ block: 'center', behavior: 'smooth' });
      }
    }, 60);
    return () => window.clearTimeout(timer);
  }, [viewportMetrics.keyboardOpen, viewportMetrics.height, openGeoFieldId]);

  useEffect(() => {
    let active = true;
    setCountriesLoading(true);
    void loadGeoCountries()
      .then((list) => {
        if (active) setCountries(list);
      })
      .catch(() => {
        if (active) setCountries([]);
      })
      .finally(() => {
        if (active) setCountriesLoading(false);
      });
    return () => {
      active = false;
    };
  }, []);

  const effectiveCountryCode = useMemo(() => {
    const direct = draft.countryCode.trim().toUpperCase();
    if (direct) return direct;
    const matched = findGeoCountry(countries, { countryName: draft.country });
    return matched?.code || '';
  }, [draft.countryCode, draft.country, countries]);

  useEffect(() => {
    if (!effectiveCountryCode) {
      setSubdivisions([]);
      setSubdivisionsLoading(false);
      return;
    }
    let active = true;
    setSubdivisionsLoading(true);
    void loadGeoSubdivisions(effectiveCountryCode)
      .then((list) => {
        if (active) setSubdivisions(list);
      })
      .catch(() => {
        if (active) setSubdivisions([]);
      })
      .finally(() => {
        if (active) setSubdivisionsLoading(false);
      });
    return () => {
      active = false;
    };
  }, [effectiveCountryCode]);

  const matchedSubdivision = useMemo(
    () => (draft.province ? matchGeoSubdivisionKey(subdivisions, draft.province) : null),
    [subdivisions, draft.province]
  );

  useEffect(() => {
    if (!effectiveCountryCode || !draft.province.trim()) {
      setCities([]);
      setCitiesLoading(false);
      return;
    }
    let active = true;
    setCitiesLoading(true);
    const targetKey = matchedSubdivision?.key || draft.province.trim();
    void loadGeoCities(effectiveCountryCode, targetKey)
      .then((list) => {
        if (active) setCities(list);
      })
      .catch(() => {
        if (active) setCities([]);
      })
      .finally(() => {
        if (active) setCitiesLoading(false);
      });
    return () => {
      active = false;
    };
  }, [effectiveCountryCode, draft.province, matchedSubdivision]);

  const subdivisionLabel = getSubdivisionLabel(effectiveCountryCode);

  const countryOptions = useMemo<GeoSelectOption[]>(
    () =>
      countries.map((item) => ({
        value: item.code,
        label: item.nameEs,
        secondaryLabel: item.code,
      })),
    [countries]
  );

  const subdivisionOptions = useMemo<GeoSelectOption[]>(
    () =>
      subdivisions.map((item) => ({
        value: item.key,
        label: item.label,
      })),
    [subdivisions]
  );

  const cityOptions = useMemo<GeoSelectOption[]>(
    () =>
      cities.map((item) => ({
        value: item.name,
        label: item.name,
      })),
    [cities]
  );

  const handleClose = () => {
    if (isSaving) return;
    if (geocodeAbortRef.current) {
      geocodeAbortRef.current.abort();
    }
    onClearErrors();
    onClose();
  };

  const drag = useSheetDragDismiss({
    disabled: isSaving || isLocating || isReverseGeocoding,
    onDismissRequest: handleClose,
    handoffFromScroll: true,
  });

  const handleRequestGeolocation = async () => {
    setIsLocating(true);
    setLocationFeedback(null);

    const geo = await requestBrowserGeolocation();
    setIsLocating(false);

    if (!geo.ok || !geo.coordinates) {
      setLocationFeedback({
        type: 'warning',
        text:
          geo.message ||
          'No pudimos acceder a tu ubicación. Podés completar los datos manualmente.',
      });
      return;
    }

    if (geocodeAbortRef.current) {
      geocodeAbortRef.current.abort();
    }
    const controller = new AbortController();
    geocodeAbortRef.current = controller;
    setIsReverseGeocoding(true);

    try {
      const resolved = await resolveLocationFromCoordinates(geo.coordinates, {
        coordinateSource: 'gps',
        signal: controller.signal,
        language: 'es',
      });
      if (controller.signal.aborted || resolved.reverseGeocodeErrorCode === 'aborted') {
        return;
      }

      if (resolved.reverseGeocodeOk) {
        let nextCountry = resolved.country;
        let nextCountryCode = resolved.countryCode;
        let nextProvince = resolved.province;

        if (resolved.country || resolved.countryCode) {
          try {
            const catalogCountries = await loadGeoCountries();
            const matchedCountry = findGeoCountry(catalogCountries, {
              countryCode: resolved.countryCode,
              countryName: resolved.country,
            });
            if (matchedCountry) {
              nextCountry = matchedCountry.nameEs;
              nextCountryCode = matchedCountry.code;
              if (resolved.province) {
                const catalogSubdivisions = await loadGeoSubdivisions(matchedCountry.code);
                const matchedSub = matchGeoSubdivisionKey(
                  catalogSubdivisions,
                  resolved.province
                );
                if (matchedSub) {
                  nextProvince = matchedSub.label;
                }
              }
            }
          } catch {
            // Conservar valores devueltos por geocodificación inversa si falla el catálogo local.
          }
        }

        setDraft((prev) => ({
          ...prev,
          country: nextCountry || prev.country,
          countryCode: nextCountryCode || prev.countryCode,
          province: nextProvince || prev.province,
          locality: resolved.locality || prev.locality,
          address: resolved.address || prev.address,
          coordinates: resolved.coordinates || geo.coordinates,
          locationSource: 'gps',
        }));

        setLocationFeedback(
          resolved.completeness === 'complete'
            ? {
                type: 'success',
                text: 'Ubicación actualizada. Podés ajustar cualquier campo manualmente.',
              }
            : {
                type: 'warning',
                text: 'Ubicación detectada de forma parcial. Revisá y completá los campos faltantes.',
              }
        );
      } else {
        setDraft((prev) => ({
          ...prev,
          coordinates: resolved.coordinates || geo.coordinates,
          locationSource: 'gps',
        }));
        setLocationFeedback({
          type: 'warning',
          text:
            resolved.reverseGeocodeMessage ||
            'No pudimos completar la dirección automáticamente. Podés hacerlo manualmente.',
        });
      }
    } finally {
      if (!controller.signal.aborted) {
        setIsReverseGeocoding(false);
      }
    }
  };

  const handleSelectCountry = (nextCountryName: string, nextCountryCode: string) => {
    const cleanCode = nextCountryCode.trim().toUpperCase();
    const countryChanged =
      cleanCode !== draft.countryCode.trim().toUpperCase() ||
      normalizeGeoSearchText(nextCountryName) !== normalizeGeoSearchText(draft.country);

    setOpenGeoFieldId(null);
    setLocationFeedback(null);
    setDraft((prev) => ({
      ...prev,
      country: nextCountryName,
      countryCode: cleanCode,
      ...(countryChanged
        ? {
            province: '',
            locality: '',
            coordinates: null,
            locationSource: 'manual',
          }
        : {}),
    }));
  };

  const handleSelectProvince = (nextProvince: string) => {
    const provinceChanged =
      normalizeGeoSearchText(nextProvince) !== normalizeGeoSearchText(draft.province);
    setOpenGeoFieldId(null);
    setLocationFeedback(null);
    setDraft((prev) => ({
      ...prev,
      province: nextProvince,
      ...(provinceChanged
        ? {
            locality: '',
            coordinates: null,
            locationSource: 'manual',
          }
        : {}),
    }));
  };

  const handleSelectCity = (nextCity: string) => {
    setOpenGeoFieldId(null);
    setLocationFeedback(null);
    setDraft((prev) => ({
      ...prev,
      locality: nextCity,
      locationSource: 'manual',
    }));
  };

  const isLegacyLongDescription = initialDescription.length > PROFILE_DESCRIPTION_MAX_LENGTH;
  const descriptionLength = draft.description.length;
  const isDescriptionOverLimit = descriptionLength > PROFILE_DESCRIPTION_MAX_LENGTH;
  const descriptionEdited = draft.description !== initialDescription;
  const isGpsBusy = isLocating || isReverseGeocoding;
  const hasCountry = Boolean(draft.country.trim() || effectiveCountryCode);
  const hasProvince = Boolean(draft.province.trim());
  const isNameValid = draft.name.trim().length > 0;
  const isDirty = !areProfileInfoDraftsEqual(draft, baseline);
  const canSave = isDirty && isNameValid && !isSaving;

  const handleSubmit = async () => {
    setNameTouched(true);
    if (!canSave) return;

    const result = await onSave(draft, {
      initialPhone,
      phoneCountry,
      initialDescription,
    });
    if (result.ok) {
      setBaseline({
        ...draft,
        coordinates: draft.coordinates ? { ...draft.coordinates } : null,
      });
      setInitialPhone(String(draft.phone || '').trim());
      setInitialDescription(String(draft.description || ''));
      onClose();
    }
  };

  return (
    <div
      data-profile-sheet-backdrop="true"
      data-no-drawer-swipe="true"
      style={
        viewportMetrics.height !== null
          ? {
              top: `${viewportMetrics.offsetTop}px`,
              height: `${viewportMetrics.height}px`,
              bottom: 'auto',
            }
          : undefined
      }
      className="fixed inset-0 z-50 flex items-end justify-center bg-black/45 backdrop-blur-[1px] overscroll-contain"
      onClick={handleClose}
    >
      <div
        ref={drag.sheetRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="profile-info-sheet-title"
        data-profile-sheet="true"
        data-no-drawer-swipe="true"
        onClick={(e) => e.stopPropagation()}
        style={{
          transform:
            drag.dragOffsetY > 0
              ? `translate3d(0, ${drag.dragOffsetY}px, 0)`
              : 'translate3d(0, 0, 0)',
          transition: drag.isDragging
            ? 'none'
            : 'transform 260ms cubic-bezier(0.22, 1, 0.36, 1)',
          maxHeight:
            viewportMetrics.height !== null
              ? `${Math.max(260, viewportMetrics.height - 12)}px`
              : undefined,
        }}
        className="w-full max-w-[480px] bg-white dark:bg-slate-900 rounded-t-[28px] shadow-[0_-10px_40px_rgba(0,0,0,0.16)] max-h-[92dvh] flex flex-col font-['Source_Sans_3',system-ui,sans-serif] overscroll-contain will-change-transform"
        {...drag.sheetHandlers}
      >
        {/* Barra superior de arrastre (mismo patrón que Editar/Agregar cancha) */}
        <div
          data-court-drag-handle="true"
          className="pt-3 pb-1 flex justify-center cursor-grab active:cursor-grabbing shrink-0 touch-none"
        >
          <span className="w-16 h-[4px] rounded-full bg-[#B5B5B5] dark:bg-slate-600" />
        </div>

        {/* Encabezado */}
        <div className="px-6 pt-2 pb-3 flex items-center justify-between gap-3 shrink-0 touch-none">
          <h3
            id="profile-info-sheet-title"
            className="m-0 text-[20px] font-bold leading-[1.2] text-[#535353] dark:text-slate-100"
          >
            Editar perfil
          </h3>
        </div>

        {/* Contenido scrollable */}
        <div
          ref={scrollContainerRef}
          onFocusCapture={(e) => {
            const target = e.target as HTMLElement | null;
            if (!target) return;
            const geoPanel = target.closest('[data-geo-select-panel]');
            if (geoPanel) {
              const panelId = geoPanel.getAttribute('data-geo-select-panel');
              const mapId =
                panelId === 'profile-country'
                  ? 'profile-country'
                  : panelId === 'profile-province'
                    ? 'profile-province'
                    : panelId === 'profile-city'
                      ? 'profile-locality'
                      : null;
              if (mapId) {
                window.setTimeout(() => scrollFieldToTop(mapId), 80);
              }
              return;
            }
            if (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA') {
              window.setTimeout(() => {
                target.scrollIntoView?.({ block: 'center', behavior: 'smooth' });
              }, 120);
            }
          }}
          className={cn(
            'flex-1 min-h-0 overflow-y-auto overflow-x-hidden overscroll-contain touch-pan-y px-6 space-y-5',
            openGeoFieldId || viewportMetrics.keyboardOpen
              ? 'pb-[280px]'
              : 'pb-[calc(env(safe-area-inset-bottom)+24px)]'
          )}
        >
          {saveError && (
            <div
              role="alert"
              className="flex items-start gap-2 rounded-[10px] bg-red-50 dark:bg-red-950/40 border border-red-200 dark:border-red-900/60 px-3 py-2.5 text-[11px] font-medium text-red-700 dark:text-red-300"
            >
              <AlertCircle size={14} className="shrink-0 mt-0.5" />
              <span>{saveError}</span>
            </div>
          )}

          {/* Fotografía de perfil (texto informativo simple fuera de contenedor editable) */}
          <div className="flex items-center gap-3.5">
            <div
              aria-label="Foto de perfil del complejo"
              className="w-12 h-12 rounded-full bg-[#F4F5F7] dark:bg-slate-800 flex items-center justify-center shrink-0"
            >
              <Store size={22} strokeWidth={1.75} className="text-[#999494] dark:text-slate-400" />
            </div>
            <p className="text-[12px] font-normal leading-snug text-[#999494] dark:text-slate-400">
              La carga de fotos de perfil aún no está disponible.
            </p>
          </div>

          {/* 1. Nombre del complejo *, 2. Descripción, 3. Alias bancario, 4. Teléfono comercial */}
          <div className="space-y-3.5">
            <div>
              <label
                htmlFor="venue-info-name"
                className="block text-[12px] font-normal leading-[1.25] text-[#999494] mb-[6px]"
              >
                Nombre del complejo <span aria-hidden="true">*</span>
              </label>
              <input
                id="venue-info-name"
                required
                aria-invalid={!isNameValid && nameTouched}
                value={draft.name}
                disabled={isSaving}
                onChange={(e) => {
                  setDraft({ ...draft, name: e.target.value });
                  if (!nameTouched) setNameTouched(true);
                  if (saveError) onClearErrors();
                }}
                onBlur={() => setNameTouched(true)}
                className={cn(
                  'w-full h-[42px] px-3.5 rounded-[10px] bg-[#F4F5F7] dark:bg-slate-800 border text-[12px] font-normal text-[#535353] dark:text-slate-100 placeholder:text-[#A3A3A3] outline-none focus:border-[#019F3A] focus:ring-2 focus:ring-[#019F3A]/15 transition-[border-color,box-shadow] disabled:opacity-60',
                  !isNameValid && nameTouched
                    ? 'border-red-400 dark:border-red-500'
                    : 'border-transparent'
                )}
                placeholder="Ej: Complejo Jogo"
              />
              {!isNameValid && nameTouched && (
                <p role="alert" className="mt-1 text-[11px] font-normal text-red-600 dark:text-red-400">
                  Ingresá el nombre del complejo.
                </p>
              )}
            </div>

            <div>
              <div className="flex items-center justify-between mb-[6px]">
                <label
                  htmlFor="venue-info-description"
                  className="block text-[12px] font-normal leading-[1.25] text-[#999494]"
                >
                  Descripción
                </label>
                <span
                  className={cn(
                    'text-[11px] font-normal tabular-nums',
                    isDescriptionOverLimit && descriptionEdited
                      ? 'text-red-600 dark:text-red-400'
                      : 'text-[#999494] dark:text-slate-400'
                  )}
                >
                  {descriptionLength} / {PROFILE_DESCRIPTION_MAX_LENGTH}
                </span>
              </div>
              <div className="relative">
                <FileText
                  size={15}
                  aria-hidden="true"
                  className="absolute left-3.5 top-3 text-amber-700/60 dark:text-amber-300/70 pointer-events-none"
                />
                <textarea
                  id="venue-info-description"
                  value={draft.description}
                  disabled={isSaving}
                  maxLength={isLegacyLongDescription ? undefined : PROFILE_DESCRIPTION_MAX_LENGTH}
                  onChange={(e) => {
                    setDraft({ ...draft, description: e.target.value });
                    if (saveError) onClearErrors();
                  }}
                  className="w-full pl-9 pr-3.5 py-2.5 rounded-[10px] bg-[#fef7d8] dark:bg-amber-950/30 border border-amber-200/60 dark:border-amber-900/40 text-[12px] font-normal text-amber-700/60 dark:text-amber-300/70 placeholder:text-amber-900/40 dark:placeholder:text-amber-200/40 outline-none focus:ring-2 focus:ring-amber-400/60 transition-[border-color,box-shadow] disabled:opacity-60"
                  rows={3}
                  placeholder="Contale a los jugadores qué hace único a tu complejo o datos útiles antes de reservar..."
                />
              </div>
              {isLegacyLongDescription && (
                <p className="mt-1 text-[11px] text-[#999494] dark:text-slate-400">
                  Tu descripción actual supera los {PROFILE_DESCRIPTION_MAX_LENGTH} caracteres y no se recorta automáticamente. Si la editás, deberás ajustarla a ese límite.
                </p>
              )}
            </div>

            <div>
              <label
                htmlFor="venue-info-alias"
                className="block text-[12px] font-normal leading-[1.25] text-[#999494] mb-[6px]"
              >
                Alias bancario
              </label>
              <input
                id="venue-info-alias"
                value={draft.alias}
                disabled={isSaving}
                onChange={(e) => setDraft({ ...draft, alias: e.target.value })}
                className="w-full h-[42px] px-3.5 rounded-[10px] bg-[#F4F5F7] dark:bg-slate-800 border border-transparent text-[12px] font-normal text-[#535353] dark:text-slate-100 placeholder:text-[#A3A3A3] outline-none focus:border-[#019F3A] focus:ring-2 focus:ring-[#019F3A]/15 transition-[border-color,box-shadow] disabled:opacity-60"
                placeholder="Ej: complejo.canchas.mp"
              />
            </div>

            <div>
              <label
                htmlFor="venue-info-phone"
                className="block text-[12px] font-normal leading-[1.25] text-[#999494] mb-[6px]"
              >
                Teléfono comercial
              </label>
              <PhoneInput
                id="venue-info-phone"
                variant="modal"
                value={draft.phone}
                countryCode={phoneCountry || null}
                complexContext={{
                  ...complexContext,
                  countryCode: draft.countryCode || complexContext?.countryCode,
                  country: draft.country || complexContext?.country,
                }}
                isHistoricalValue={Boolean(initialPhone)}
                historicalDirty={
                  Boolean(initialPhone) && String(draft.phone || '').trim() !== initialPhone
                }
                onChange={(nextValue, meta) => {
                  setDraft((prev) => ({ ...prev, phone: nextValue }));
                  if (meta.countryCode) {
                    setPhoneCountry(meta.countryCode);
                  }
                  if (phoneError) onClearPhoneError();
                }}
                onCountryChange={(nextCountryCode) => {
                  setPhoneCountry(nextCountryCode);
                  if (phoneError) onClearPhoneError();
                }}
                error={phoneError}
              />
            </div>
          </div>

          {/* 5. Ubicación reutilizando mecanismos de onboarding sin bloquear el arrastre del sheet */}
          <div className="space-y-3.5 [&_label]:!text-[#999494] [&_label]:!font-normal [&_label]:!mb-[6px] [&_button[data-geo-select]]:!h-[42px]">
            <div className="flex items-center justify-between gap-2">
              <span className="text-[12px] font-bold text-[#535353] dark:text-slate-200">
                Ubicación
              </span>
              <button
                type="button"
                disabled={isSaving || isGpsBusy}
                onClick={() => void handleRequestGeolocation()}
                className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-[8px] bg-[#019F3A]/10 hover:bg-[#019F3A]/15 text-[#019F3A] text-[11px] font-bold cursor-pointer disabled:opacity-60 disabled:cursor-wait transition-colors"
              >
                {isGpsBusy ? (
                  <Loader2 size={13} className="animate-spin shrink-0" aria-hidden="true" />
                ) : (
                  <LocateFixed size={13} strokeWidth={2} className="shrink-0" aria-hidden="true" />
                )}
                <span>
                  {isLocating
                    ? 'Obteniendo ubicación...'
                    : isReverseGeocoding
                      ? 'Completando...'
                      : 'Usar mi ubicación actual'}
                </span>
              </button>
            </div>

            {locationFeedback && (
              <p
                role={locationFeedback.type === 'warning' ? 'alert' : 'status'}
                className={cn(
                  'px-3 py-2 rounded-[8px] text-[11px] leading-[1.4]',
                  locationFeedback.type === 'success'
                    ? 'bg-[#E8F6EE] text-[#0E6A2F]'
                    : locationFeedback.type === 'warning'
                      ? 'bg-amber-50 text-amber-800 dark:bg-amber-950/40 dark:text-amber-300'
                      : 'bg-[#F4F5F7] text-[#535353] dark:bg-slate-800 dark:text-slate-300'
                )}
              >
                {locationFeedback.text}
              </p>
            )}

            <GeoSearchSelect
              id="profile-country"
              testId="profile-country"
              label="País"
              value={draft.country}
              options={countryOptions}
              disabled={isSaving}
              loading={countriesLoading}
              searchPlaceholder="Buscar país..."
              emptyMessage="No se encontraron países."
              onOpen={() => handleGeoOpen('profile-country')}
              onSelect={(option) => handleSelectCountry(option.label, option.value)}
            />

            <GeoSearchSelect
              id="profile-province"
              testId="profile-province"
              label={subdivisionLabel}
              value={draft.province}
              options={subdivisionOptions}
              disabled={isSaving || !hasCountry}
              loading={subdivisionsLoading}
              searchPlaceholder={`Buscar ${subdivisionLabel.toLowerCase()}...`}
              emptyMessage={`No se encontró en el catálogo de ${subdivisionLabel.toLowerCase()}s.`}
              allowCustomValue
              customValueHelperLabel={`Usar "${subdivisionLabel}" manual`}
              onOpen={() => handleGeoOpen('profile-province')}
              onSelect={(option) => handleSelectProvince(option.label)}
              onCustomValue={(custom) => handleSelectProvince(custom)}
            />

            <GeoSearchSelect
              id="profile-locality"
              testId="profile-city"
              label="Ciudad o localidad"
              value={draft.locality}
              options={cityOptions}
              disabled={isSaving || !hasCountry || !hasProvince}
              loading={citiesLoading}
              searchPlaceholder="Buscar ciudad..."
              emptyMessage="No encontramos esa ciudad en el catálogo."
              allowCustomValue
              customValueHelperLabel="Usar ciudad manual"
              onOpen={() => handleGeoOpen('profile-locality')}
              onSelect={(option) => handleSelectCity(option.label)}
              onCustomValue={(custom) => handleSelectCity(custom)}
            />

            <div>
              <label
                htmlFor="venue-info-address"
                className="block text-[12px] font-normal leading-[1.25] text-[#999494] mb-[6px]"
              >
                Dirección exacta
              </label>
              <input
                id="venue-info-address"
                type="text"
                autoComplete="street-address"
                value={draft.address}
                disabled={isSaving}
                onChange={(e) => setDraft({ ...draft, address: e.target.value })}
                className="w-full h-[42px] px-3.5 rounded-[10px] bg-[#F4F5F7] dark:bg-slate-800 border border-transparent text-[12px] font-normal text-[#535353] dark:text-slate-100 placeholder:text-[#A3A3A3] outline-none focus:border-[#019F3A] focus:ring-2 focus:ring-[#019F3A]/15 transition-[border-color,box-shadow] disabled:opacity-60"
                placeholder="Ej: Av. San Martín 1234"
              />
            </div>
          </div>

          {/* Botones inferiores (mismo patrón que Editar/Agregar cancha) */}
          <div className="pt-2 grid grid-cols-2 gap-3">
            <button
              type="button"
              onClick={handleClose}
              disabled={isSaving}
              className="h-[44px] rounded-[10px] bg-[#999494] text-white text-[13px] font-bold leading-none flex items-center justify-center cursor-pointer hover:opacity-90 active:scale-[0.99] transition-[opacity,transform] disabled:opacity-60"
            >
              Cancelar
            </button>
            <button
              type="button"
              onClick={() => void handleSubmit()}
              disabled={!canSave}
              className={cn(
                'h-[44px] rounded-[10px] text-white text-[13px] font-bold leading-none flex items-center justify-center transition-[background-color,opacity,transform]',
                canSave
                  ? 'bg-[#019F3A] hover:bg-[#018A33] cursor-pointer active:scale-[0.99]'
                  : 'bg-[#999494] cursor-not-allowed'
              )}
            >
              {isSaving ? 'Guardando...' : 'Guardar'}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
