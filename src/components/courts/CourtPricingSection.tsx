import React from 'react';
import {
  DURATION_OPTIONS,
  getCourtPriceForDuration,
  sanitizePricesByDuration,
} from '../../lib/scheduleUtils';
import type { CourtDurationOption } from '../../lib/courts/courtFormValidation';
import { cn } from '../../lib/utils';
import { CourtInfoBadge } from './CourtInfoBadge';

const DURATION_LABELS: Record<number, string> = {
  30: '30 min',
  60: '1 hora',
  90: '1h 30m',
};

const PRICING_INFO_TEXT =
  'Solo el precio de la duración seleccionada es obligatorio. Los demás son opcionales y se prorratean solos si los dejás vacíos.';

interface CourtPricingSectionProps {
  defaultDurationMinutes: CourtDurationOption;
  pricesByDuration: Partial<Record<CourtDurationOption, number | ''>>;
  isInfoOpen: boolean;
  priceError?: string;
  disabled?: boolean;
  onToggleInfo: () => void;
  onCloseInfo: () => void;
  onSelectDuration: (duration: CourtDurationOption) => void;
  onChangePrice: (duration: CourtDurationOption, rawValue: string) => void;
}

function formatThousandsInput(raw: number | '' | undefined): string {
  if (raw === '' || raw === undefined || raw === null) return '';
  const num = Number(raw);
  if (!Number.isFinite(num) || num <= 0) return '';
  return `$${num.toLocaleString('es-AR')}`;
}

export const CourtPricingSection: React.FC<CourtPricingSectionProps> = ({
  defaultDurationMinutes,
  pricesByDuration,
  isInfoOpen,
  priceError,
  disabled = false,
  onToggleInfo,
  onCloseInfo,
  onSelectDuration,
  onChangePrice,
}) => {
  const cleanedForPreview = sanitizePricesByDuration(pricesByDuration);
  const previewCourt = {
    defaultDurationMinutes,
    pricesByDuration: cleanedForPreview,
  };

  return (
    <div>
      <div className="flex items-center gap-1.5 mb-2.5">
        <span className="text-[12px] font-normal leading-[1.25] text-[#999494]">
          Duración y precio predeterminado *
        </span>
        <CourtInfoBadge
          id="pricing"
          text={PRICING_INFO_TEXT}
          isOpen={isInfoOpen}
          onToggle={onToggleInfo}
          onClose={onCloseInfo}
        />
      </div>

      {/* Botones de duración */}
      <div className="grid grid-cols-3 gap-2.5 mb-2.5">
        {DURATION_OPTIONS.map((opt) => {
          const isSelected = defaultDurationMinutes === opt;
          return (
            <button
              key={`dur-btn-${opt}`}
              type="button"
              disabled={disabled}
              data-court-duration={opt}
              aria-pressed={isSelected}
              onClick={() => onSelectDuration(opt)}
              style={
                isSelected
                  ? { backgroundColor: '#019F3A', color: '#FFFFFF' }
                  : { backgroundColor: 'transparent', color: '#535353' }
              }
              className={cn(
                'h-[40px] rounded-[10px] text-[12px] leading-none flex items-center justify-center transition-colors cursor-pointer disabled:opacity-60 disabled:cursor-not-allowed',
                isSelected
                  ? 'font-bold'
                  : 'font-bold hover:bg-[#F4F5F7] dark:hover:bg-slate-800'
              )}
            >
              {DURATION_LABELS[opt] || `${opt} min`}
            </button>
          );
        })}
      </div>

      {/* Campos de precio por duración */}
      <div className="grid grid-cols-3 gap-2.5">
        {DURATION_OPTIONS.map((opt) => {
          const isSelected = defaultDurationMinutes === opt;
          const rawVal = pricesByDuration[opt];
          const hasExplicitPrice = rawVal !== '' && rawVal !== undefined && Number(rawVal) > 0;
          const proratedHint =
            !hasExplicitPrice && cleanedForPreview
              ? getCourtPriceForDuration(previewCourt, opt)
              : 0;
          const isHighlighted = isSelected || hasExplicitPrice;

          return (
            <div key={`price-field-${opt}`}>
              <input
                type="text"
                inputMode="numeric"
                disabled={disabled}
                data-court-price={opt}
                aria-label={`Precio para ${DURATION_LABELS[opt]}`}
                value={formatThousandsInput(rawVal)}
                onChange={(e) => onChangePrice(opt, e.target.value)}
                placeholder={
                  proratedHint > 0
                    ? `$${proratedHint.toLocaleString('es-AR')}`
                    : isSelected
                    ? '$0'
                    : 'Opcional'
                }
                style={{
                  backgroundColor: isHighlighted ? 'rgba(1, 159, 58, 0.08)' : '#F4F5F7',
                  color: isHighlighted ? '#019F3A' : '#535353',
                }}
                className={cn(
                  'w-full h-[42px] px-2.5 rounded-[10px] border border-transparent text-center text-[12px] outline-none transition-[border-color,box-shadow] focus:border-[#019F3A] focus:ring-2 focus:ring-[#019F3A]/15 disabled:opacity-60 disabled:cursor-not-allowed',
                  isHighlighted
                    ? 'font-bold placeholder:text-[#019F3A]/50 placeholder:font-normal'
                    : 'font-normal placeholder:text-[#999494] placeholder:font-normal'
                )}
              />
            </div>
          );
        })}
      </div>

      {priceError && (
        <p role="alert" className="mt-1.5 text-[11px] font-medium text-red-600">
          {priceError}
        </p>
      )}
    </div>
  );
};
