import React from 'react';
import { PhoneInput, type PhoneInputChangeMeta } from '../shared/PhoneInput';
import type { OnboardingValidationErrors } from '../../lib/complexOnboarding';

interface PersonalDataStepProps {
  ownerName: string;
  ownerPhone: string;
  ownerPhoneCountryCode: string;
  ownerEmail: string;
  complexContext: {
    countryCode: string;
    country: string;
    timeZone: string;
  };
  fieldErrors: OnboardingValidationErrors;
  isValid: boolean;
  title?: string;
  subtitle?: React.ReactNode;
  submitLabel?: string;
  namePlaceholder?: string;
  emailPlaceholder?: string;
  onChangeOwnerName: (value: string) => void;
  onChangeOwnerPhone: (value: string, meta: PhoneInputChangeMeta) => void;
  onChangeOwnerPhoneCountry: (countryCode: string) => void;
  onChangeOwnerEmail: (value: string) => void;
  onNext: () => void;
}

export const PersonalDataStep: React.FC<PersonalDataStepProps> = ({
  ownerName,
  ownerPhone,
  ownerPhoneCountryCode,
  ownerEmail,
  complexContext,
  fieldErrors,
  isValid,
  title = 'Datos personales',
  subtitle = 'Creemos tu cuenta en un instante',
  submitLabel = 'Avanzar',
  namePlaceholder = 'Juancito Perez',
  emailPlaceholder = 'Jogocomplejos@gmail.com',
  onChangeOwnerName,
  onChangeOwnerPhone,
  onChangeOwnerPhoneCountry,
  onChangeOwnerEmail,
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
          {title}
        </h1>
        <p
          className="mt-[4px] mb-0 text-[12px] font-normal leading-[1.35] text-[#999494]"
          style={{ color: '#999494' }}
        >
          {subtitle}
        </p>
      </div>

      {/* Campos en orden: 1. Nombre y apellido, 2. Teléfono personal, 3. Correo electrónico */}
      <div className="mt-[clamp(30px,6.5dvh,56px)] space-y-[18px]">
        {/* 1. Nombre y apellido */}
        <div>
          <label
            htmlFor="onboarding-owner-name"
            className="block text-[12px] font-bold leading-[1.25] text-[#545454] mb-[7px]"
            style={{ color: '#545454' }}
          >
            Nombre y apellido*
          </label>
          <input
            id="onboarding-owner-name"
            type="text"
            autoComplete="name"
            value={ownerName}
            onChange={(e) => onChangeOwnerName(e.target.value)}
            placeholder={namePlaceholder}
            style={{ backgroundColor: '#F4F5F7', color: '#545454' }}
            className="w-full h-[50px] px-4 rounded-[10px] border border-transparent bg-[#F4F5F7] text-[12px] font-normal text-[#545454] placeholder:text-[#A3A3A3] focus:outline-none focus:border-[#019F3A] focus:ring-2 focus:ring-[#019F3A]/20 transition-[border-color,box-shadow]"
          />
          {fieldErrors.ownerName && (
            <p className="text-[12px] text-red-600 mt-1 font-medium">
              {fieldErrors.ownerName}
            </p>
          )}
        </div>

        {/* 2. Teléfono personal (unificado con separador vertical blanco) */}
        <div>
          <label
            htmlFor="onboarding-owner-phone"
            className="block text-[12px] font-bold leading-[1.25] text-[#545454] mb-[7px]"
            style={{ color: '#545454' }}
          >
            Teléfono personal*
          </label>
          <PhoneInput
            id="onboarding-owner-phone"
            variant="onboardingMinimal"
            value={ownerPhone}
            countryCode={ownerPhoneCountryCode || null}
            complexContext={complexContext}
            onChange={onChangeOwnerPhone}
            onCountryChange={(nextCountryCode) => onChangeOwnerPhoneCountry(nextCountryCode)}
            error={fieldErrors.ownerPhone || null}
          />
        </div>

        {/* 3. Correo electrónico */}
        <div>
          <label
            htmlFor="onboarding-owner-email"
            className="block text-[12px] font-bold leading-[1.25] text-[#545454] mb-[7px]"
            style={{ color: '#545454' }}
          >
            Correo electrónico*
          </label>
          <input
            id="onboarding-owner-email"
            type="email"
            inputMode="email"
            autoComplete="email"
            value={ownerEmail}
            onChange={(e) => onChangeOwnerEmail(e.target.value)}
            placeholder={emailPlaceholder}
            style={{ backgroundColor: '#F4F5F7', color: '#545454' }}
            className="w-full h-[50px] px-4 rounded-[10px] border border-transparent bg-[#F4F5F7] text-[12px] font-normal text-[#545454] placeholder:text-[#A3A3A3] focus:outline-none focus:border-[#019F3A] focus:ring-2 focus:ring-[#019F3A]/20 transition-[border-color,box-shadow]"
          />
          {fieldErrors.ownerEmail && (
            <p className="text-[12px] text-red-600 mt-1 font-medium">
              {fieldErrors.ownerEmail}
            </p>
          )}
        </div>
      </div>

      {/* Botón Avanzar (mismas dimensiones estructurales que Iniciar y Continuar) */}
      <div className="mt-auto pt-8 pb-2">
        <button
          type="button"
          data-onboarding-action="advance-personal-data"
          disabled={!isValid}
          onClick={onNext}
          style={{ backgroundColor: isValid ? '#019F3A' : '#999494' }}
          className={`w-full h-[clamp(48px,7dvh,54px)] rounded-[7px] text-white font-normal text-[clamp(18px,5vw,20px)] leading-none flex items-center justify-center transition-[background-color,transform] ${
            isValid
              ? 'hover:!bg-[#018A33] active:scale-[0.99] cursor-pointer'
              : 'cursor-not-allowed'
          }`}
        >
          {submitLabel}
        </button>
      </div>
    </div>
  );
};
