import React from 'react';
import { ChevronLeft } from 'lucide-react';

interface OnboardingHeaderProps {
  currentStep: number;
  totalSteps?: number;
  onBack: () => void;
  disabled?: boolean;
}

const JOGO_LOGO_GREEN_SRC = '/assets/aistudio/Photoroom-20260208_161338_e1bc74ca.png';
const JOGO_LOGO_GREEN_FALLBACK_SRC = '/Logo-jogo-blanco.jpg';

export const OnboardingHeader: React.FC<OnboardingHeaderProps> = ({
  currentStep,
  totalSteps = 3,
  onBack,
  disabled = false,
}) => {
  return (
    <header className="w-full pt-[calc(env(safe-area-inset-top)+18px)] pb-3">
      {/* Logo verde original de Jogo centrado horizontalmente */}
      <div className="flex justify-center">
        <img
          src={JOGO_LOGO_GREEN_SRC}
          onError={(e) => {
            const target = e.currentTarget;
            if (!target.src.includes('Logo-jogo-blanco.jpg')) {
              target.src = JOGO_LOGO_GREEN_FALLBACK_SRC;
            }
          }}
          alt="Jogo"
          draggable={false}
          className="w-[78px] h-auto object-contain select-none pointer-events-none"
        />
      </div>

      {/* Fila de navegación: flecha a la izquierda e indicador "X de 3" a la derecha */}
      <div className="mt-2.5 flex items-center justify-between min-h-[36px]">
        <button
          type="button"
          data-onboarding-action="back"
          aria-label="Volver"
          disabled={disabled}
          onClick={onBack}
          className="w-10 h-10 -ml-2.5 inline-flex items-center justify-center rounded-full bg-transparent text-[#999494] hover:bg-black/[0.04] active:scale-95 transition-[background-color,transform] cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed"
          style={{ color: '#999494' }}
        >
          <ChevronLeft className="w-[22px] h-[22px]" strokeWidth={1.6} />
        </button>

        <span
          className="text-[12px] font-normal leading-none text-[#999494] tabular-nums select-none"
          style={{ color: '#999494' }}
        >
          {currentStep} de {totalSteps}
        </span>
      </div>
    </header>
  );
};
