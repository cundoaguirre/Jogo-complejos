import React from 'react';

interface OnboardingProgressBarProps {
  currentStep: number;
  totalSteps?: number;
}

export const OnboardingProgressBar: React.FC<OnboardingProgressBarProps> = ({
  currentStep,
  totalSteps = 3,
}) => {
  const safeTotal = Math.max(1, totalSteps);
  const safeCurrent = Math.max(1, Math.min(safeTotal, currentStep));

  return (
    <div
      role="progressbar"
      aria-label={`Progreso de registro: paso ${safeCurrent} de ${safeTotal}`}
      aria-valuemin={1}
      aria-valuemax={safeTotal}
      aria-valuenow={safeCurrent}
      className="w-full grid gap-[10px]"
      style={{ gridTemplateColumns: `repeat(${safeTotal}, minmax(0, 1fr))` }}
    >
      {Array.from({ length: safeTotal }, (_, index) => {
        const isActive = index < safeCurrent;
        return (
          <div
            key={index}
            data-progress-segment={index + 1}
            data-progress-active={isActive ? 'true' : 'false'}
            className="h-[3px] w-full rounded-full transition-colors duration-200"
            style={{ backgroundColor: isActive ? '#019F3A' : '#999494' }}
          />
        );
      })}
    </div>
  );
};
