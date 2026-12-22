import React from 'react';
import { PhoneInput, type PhoneInputChangeMeta } from '../shared/PhoneInput';
import type { OnboardingValidationErrors } from '../../lib/complexOnboarding';

interface ComplexDetailsStepProps {
  name: string;
  phone: string;
  phoneCountryCode: string;
  complexContext: {
    countryCode: string;
    country: string;
    timeZone: string;
  };
  fieldErrors: OnboardingValidationErrors;
  isValid: boolean;
  onChangeName: (value: string) => void;
  onChangePhone: (value: string, meta: PhoneInputChangeMeta) => void;
  onChangePhoneCountry: (countryCode: string) => void;
  onNext: () => void;
}

export const ComplexDetailsStep: React.FC<ComplexDetailsStepProps> = ({
  name,
  phone,
  phoneCountryCode,
  complexContext,
  fieldErrors,
  isValid,
  onChangeName,
  onChangePhone,
  onChangePhoneCountry,
  onNext,
}) => {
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

      {/* Campos en orden: 1. Nombre del complejo*, 2. Teléfono del complejo* */}
      <div className="mt-[clamp(34px,7.5dvh,64px)] space-y-[18px]">
        <div>
          <label
            htmlFor="onboarding-complex-name"
            className="block text-[12px] font-bold leading-[1.25] text-[#545454] mb-[7px]"
            style={{ color: '#545454' }}
          >
            Nombre del complejo*
          </label>
          <input
            id="onboarding-complex-name"
            type="text"
            autoComplete="organization"
            value={name}
            onChange={(e) => onChangeName(e.target.value)}
            placeholder="El Bernabela"
            style={{ backgroundColor: '#F4F5F7', color: '#545454' }}
            className={`w-full h-[50px] px-4 rounded-[10px] border bg-[#F4F5F7] text-[12px] font-normal text-[#545454] placeholder:text-[#A3A3A3] focus:outline-none transition-[border-color,box-shadow] ${
              fieldErrors.name
                ? 'border-red-400 ring-2 ring-red-500/15'
                : 'border-transparent focus:border-[#019F3A] focus:ring-2 focus:ring-[#019F3A]/20'
            }`}
          />
          {fieldErrors.name && (
            <p className="text-[12px] text-red-600 mt-1 font-medium">
              {fieldErrors.name}
            </p>
          )}
        </div>

        <div>
          <label
            htmlFor="onboarding-complex-phone"
            className="block text-[12px] font-bold leading-[1.25] text-[#545454] mb-[7px]"
            style={{ color: '#545454' }}
          >
            Teléfono del complejo*
          </label>
          <PhoneInput
            id="onboarding-complex-phone"
            name="complexPhone"
            variant="onboardingMinimal"
            value={phone}
            countryCode={phoneCountryCode || null}
            complexContext={complexContext}
            onChange={onChangePhone}
            onCountryChange={(nextCountryCode) => onChangePhoneCountry(nextCountryCode)}
            error={fieldErrors.phone || null}
          />
        </div>
      </div>

      {/* Botón Avanzar */}
      <div className="mt-auto pt-8 pb-2">
        <button
          type="button"
          data-onboarding-action="advance-complex-details"
          disabled={!isValid}
          onClick={onNext}
          style={{ backgroundColor: isValid ? '#019F3A' : '#999494' }}
          className={`w-full h-[clamp(48px,7dvh,54px)] rounded-[7px] text-white font-normal text-[clamp(18px,5vw,20px)] leading-none flex items-center justify-center transition-[background-color,transform] ${
            isValid
              ? 'hover:!bg-[#018A33] active:scale-[0.99] cursor-pointer'
              : 'cursor-not-allowed'
          }`}
        >
          Avanzar
        </button>
      </div>
    </div>
  );
};
