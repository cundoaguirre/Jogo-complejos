import React, { useEffect, useMemo, useState } from 'react';
import { Loader2, LocateFixed } from 'lucide-react';
import {
  findGeoCountry,
  getSubdivisionLabel,
  loadGeoCities,
  loadGeoCountries,
  loadGeoSubdivisions,
  matchGeoSubdivisionKey,
  type GeoCityOption,
  type GeoCountryOption,
  type GeoSubdivisionOption,
} from '../../lib/geoCatalog';
import type { OnboardingValidationErrors } from '../../lib/complexOnboarding';
import { GeoSearchSelect, type GeoSelectOption } from './GeoSearchSelect';

export interface ComplexLocationFeedback {
  type: 'info' | 'warning' | 'success';
  text: string;
}

interface ComplexLocationStepProps {
  country: string;
  countryCode: string;
  province: string;
  locality: string;
  address: string;
  fieldErrors: OnboardingValidationErrors;
  isLocating: boolean;
  isReverseGeocoding: boolean;
  locationFeedback: ComplexLocationFeedback | null;
  isValid: boolean;
  onRequestGeolocation: () => void;
  onSelectCountry: (countryName: string, countryCode: string) => void;
  onSelectProvince: (provinceName: string) => void;
  onSelectCity: (cityName: string) => void;
  onChangeAddress: (address: string) => void;
  onContinue: () => void;
}

export const ComplexLocationStep: React.FC<ComplexLocationStepProps> = ({
  country,
  countryCode,
  province,
  locality,
  address,
  fieldErrors,
  isLocating,
  isReverseGeocoding,
  locationFeedback,
  isValid,
  onRequestGeolocation,
  onSelectCountry,
  onSelectProvince,
  onSelectCity,
  onChangeAddress,
  onContinue,
}) => {
  const [countries, setCountries] = useState<readonly GeoCountryOption[]>([]);
  const [countriesLoading, setCountriesLoading] = useState(false);

  const [subdivisions, setSubdivisions] = useState<readonly GeoSubdivisionOption[]>([]);
  const [subdivisionsLoading, setSubdivisionsLoading] = useState(false);

  const [cities, setCities] = useState<readonly GeoCityOption[]>([]);
  const [citiesLoading, setCitiesLoading] = useState(false);

  // Carga diferida del catálogo de países al ingresar al paso 2A (sin lecturas Firestore).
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
    const direct = countryCode.trim().toUpperCase();
    if (direct) return direct;
    const matched = findGeoCountry(countries, { countryName: country });
    return matched?.code || '';
  }, [countryCode, country, countries]);

  // Carga subdivisiones cuando hay país seleccionado.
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
    () => (province ? matchGeoSubdivisionKey(subdivisions, province) : null),
    [subdivisions, province]
  );

  // Carga ciudades bajo demanda por país únicamente cuando hay país + subdivisión.
  useEffect(() => {
    if (!effectiveCountryCode || !province.trim()) {
      setCities([]);
      setCitiesLoading(false);
      return;
    }
    let active = true;
    setCitiesLoading(true);
    const targetKey = matchedSubdivision?.key || province.trim();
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
  }, [effectiveCountryCode, province, matchedSubdivision]);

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

  const hasCountry = Boolean(country.trim() || effectiveCountryCode);
  const hasProvince = Boolean(province.trim());
  const isGpsBusy = isLocating || isReverseGeocoding;

  return (
    <div className="flex-1 flex flex-col w-full font-['Source_Sans_3',system-ui,sans-serif]">
      {/* Encabezado del formulario */}
      <div className="mt-[clamp(22px,4dvh,32px)] text-left">
        <h1
          className="m-0 text-[20px] font-bold leading-[1.25] text-[#545454]"
          style={{ color: '#545454' }}
        >
          Datos del complejo
        </h1>
        <p
          className="mt-[4px] mb-0 text-[12px] font-normal leading-[1.35] text-[#999494]"
          style={{ color: '#999494' }}
        >
          Creemos tu cuenta en un instante
        </p>
      </div>

      {/* Botón de ubicación actual */}
      <div className="mt-[clamp(22px,4dvh,34px)]">
        <button
          type="button"
          data-onboarding-action="use-current-location"
          disabled={isGpsBusy}
          onClick={onRequestGeolocation}
          style={{ backgroundColor: '#E8F6EE', color: '#019F3A' }}
          className="w-full h-[46px] px-4 rounded-[10px] bg-[#E8F6EE] hover:bg-[#DCF0E5] text-[#019F3A] text-[13px] font-bold flex items-center justify-center gap-2 transition-[background-color,transform] active:scale-[0.99] cursor-pointer disabled:opacity-70 disabled:cursor-wait"
        >
          {isGpsBusy ? (
            <Loader2 className="w-[17px] h-[17px] animate-spin shrink-0" aria-hidden="true" />
          ) : (
            <LocateFixed className="w-[17px] h-[17px] shrink-0" strokeWidth={2} aria-hidden="true" />
          )}
          <span className="whitespace-nowrap">
            {isLocating
              ? 'Obteniendo ubicación...'
              : isReverseGeocoding
              ? 'Completando datos...'
              : 'Usar mi ubicación actual'}
          </span>
        </button>

        {locationFeedback && (
          <p
            role={locationFeedback.type === 'warning' ? 'alert' : 'status'}
            data-onboarding-location-feedback={locationFeedback.type}
            className={`mt-2.5 px-3 py-2 rounded-[8px] text-[11px] leading-[1.4] ${
              locationFeedback.type === 'success'
                ? 'bg-[#E8F6EE] text-[#0E6A2F]'
                : locationFeedback.type === 'warning'
                ? 'bg-amber-50 text-amber-800'
                : 'bg-[#F4F5F7] text-[#545454]'
            }`}
          >
            {locationFeedback.text}
          </p>
        )}
      </div>

      {/* Campos en orden: 1. País*, 2. Provincia/Depto/Estado/Región*, 3. Ciudad*, 4. Ubicación* */}
      <div className="mt-[clamp(22px,3.8dvh,32px)] space-y-[16px]">
        <GeoSearchSelect
          id="onboarding-country"
          testId="country"
          label="País*"
          value={country}
          options={countryOptions}
          loading={countriesLoading}
          searchPlaceholder="Buscar país..."
          emptyMessage="No se encontraron países."
          error={fieldErrors.country || null}
          onSelect={(option) => onSelectCountry(option.label, option.value)}
        />

        <GeoSearchSelect
          id="onboarding-province"
          testId="province"
          label={`${subdivisionLabel}*`}
          value={province}
          options={subdivisionOptions}
          disabled={!hasCountry}
          loading={subdivisionsLoading}
          searchPlaceholder={`Buscar ${subdivisionLabel.toLowerCase()}...`}
          emptyMessage={`No se encontró en el catálogo de ${subdivisionLabel.toLowerCase()}s.`}
          allowCustomValue
          customValueHelperLabel={`Usar "${subdivisionLabel}" manual`}
          error={fieldErrors.province || null}
          onSelect={(option) => onSelectProvince(option.label)}
          onCustomValue={(custom) => onSelectProvince(custom)}
        />

        <GeoSearchSelect
          id="onboarding-locality"
          testId="city"
          label="Ciudad*"
          value={locality}
          options={cityOptions}
          disabled={!hasCountry || !hasProvince}
          loading={citiesLoading}
          searchPlaceholder="Buscar ciudad..."
          emptyMessage="No encontramos esa ciudad en el catálogo."
          allowCustomValue
          customValueHelperLabel="Usar ciudad manual"
          error={fieldErrors.locality || null}
          onSelect={(option) => onSelectCity(option.label)}
          onCustomValue={(custom) => onSelectCity(custom)}
        />

        <div>
          <label
            htmlFor="onboarding-address"
            className="block text-[12px] font-bold leading-[1.25] text-[#545454] mb-[7px]"
            style={{ color: '#545454' }}
          >
            Ubicación*
          </label>
          <input
            id="onboarding-address"
            type="text"
            autoComplete="street-address"
            value={address}
            onChange={(e) => onChangeAddress(e.target.value)}
            placeholder=""
            style={{ backgroundColor: '#F4F5F7', color: '#545454' }}
            className={`w-full h-[50px] px-4 rounded-[10px] border bg-[#F4F5F7] text-[12px] font-normal text-[#545454] placeholder:text-[#A3A3A3] focus:outline-none transition-[border-color,box-shadow] ${
              fieldErrors.address
                ? 'border-red-400 ring-2 ring-red-500/15'
                : 'border-transparent focus:border-[#019F3A] focus:ring-2 focus:ring-[#019F3A]/20'
            }`}
          />
          {fieldErrors.address && (
            <p className="text-[12px] text-red-600 mt-1 font-medium">
              {fieldErrors.address}
            </p>
          )}
          {fieldErrors.timeZone && (
            <p className="text-[12px] text-red-600 mt-1 font-medium">
              {fieldErrors.timeZone}
            </p>
          )}
        </div>
      </div>

      {/* Botón Continuar */}
      <div className="mt-auto pt-8 pb-2">
        <button
          type="button"
          data-onboarding-action="continue-complex-location"
          disabled={!isValid}
          onClick={onContinue}
          style={{ backgroundColor: isValid ? '#019F3A' : '#999494' }}
          className={`w-full h-[clamp(48px,7dvh,54px)] rounded-[7px] text-white font-normal text-[clamp(18px,5vw,20px)] leading-none flex items-center justify-center transition-[background-color,transform] ${
            isValid
              ? 'hover:!bg-[#018A33] active:scale-[0.99] cursor-pointer'
              : 'cursor-not-allowed'
          }`}
        >
          Continuar
        </button>
      </div>
    </div>
  );
};
