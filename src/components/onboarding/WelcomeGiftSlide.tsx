import React, { useState } from 'react';
import { Gift } from 'lucide-react';
import {
  formatTrialEndDateLabel,
  ONBOARDING_WELCOME_ASSETS,
} from '../../lib/onboardingWelcome';
import {
  resolveEntryBackdropColor,
  type EntryVisualTheme,
} from '../../lib/onboardingTransition';

interface WelcomeGiftSlideProps {
  trialEndsAtMs?: number | null;
  timeZone?: string | null;
  isActive: boolean;
  onContinue: () => void;
  theme?: EntryVisualTheme;
}

export const WelcomeGiftSlide: React.FC<WelcomeGiftSlideProps> = ({
  trialEndsAtMs,
  timeZone,
  isActive,
  onContinue,
  theme = 'white',
}) => {
  const isBlackTheme = theme === 'black';
  const isGreenTheme = theme === 'green';
  const isSystemTheme = isBlackTheme || isGreenTheme;
  const slideBgColor = resolveEntryBackdropColor({ theme });
  const [illustrationFailed, setIllustrationFailed] = useState(false);
  const formattedEndDate = formatTrialEndDateLabel(trialEndsAtMs, timeZone);

  return (
    <section
      aria-label="Regalo de bienvenida 2 de 2"
      aria-hidden={!isActive}
      data-welcome-slide="1"
      className={`w-1/2 shrink-0 h-full flex flex-col justify-between ${
        isBlackTheme ? 'bg-black' : isGreenTheme ? 'bg-[#019F38]' : 'bg-white'
      } px-[9.2%] pt-[calc(env(safe-area-inset-top)+clamp(44px,7.2dvh,64px))] pb-[calc(env(safe-area-inset-bottom)+74px)]`}
      style={{ backgroundColor: slideBgColor }}
    >
      {/* Espacio reservado para el logo verde estático ubicado fuera de la pista deslizable */}
      <div className="shrink-0 h-[45px] sm:h-[48px]" aria-hidden="true" />

      {/* Ilustración exclusiva de la segunda diapositiva (1797915847950.png) */}
      <div className="flex-1 min-h-0 flex items-center justify-center my-[clamp(10px,2dvh,20px)]">
        {illustrationFailed ? (
          <div className="w-[220px] h-[220px] rounded-2xl bg-[#F4F5F7] flex flex-col items-center justify-center gap-2 text-[#019f3a]">
            <Gift className="w-12 h-12" strokeWidth={1.75} />
            <span className="text-[13px] font-semibold text-[#545454]">
              7 días de acceso gratuito
            </span>
          </div>
        ) : (
          <img
            src={ONBOARDING_WELCOME_ASSETS.giftSlideIllustrationSrc}
            onError={() => setIllustrationFailed(true)}
            alt="Mascotas de Jogo entregando un regalo"
            draggable={false}
            referrerPolicy="no-referrer"
            data-welcome-image="gift"
            className="max-h-[clamp(210px,36dvh,320px)] w-auto max-w-[92%] object-contain select-none pointer-events-none"
          />
        )}
      </div>

      {/* Bloque centrado: título, subtítulo, descripción, CTA y fecha real del trial */}
      <div className="shrink-0 flex flex-col items-center text-center mb-[clamp(12px,2.4dvh,24px)]">
        <h2
          data-welcome-title="gift"
          className="m-0 text-[20px] font-bold leading-[1.25] text-center"
          style={{ color: isSystemTheme ? '#FFFFFF' : '#545454' }}
        >
          Un <span style={{ color: isGreenTheme ? '#FFFFFF' : '#019f3a' }}>regalito</span> para comenzar
        </h2>

        <p
          className="mt-[clamp(10px,1.8dvh,14px)] mb-0 text-[12px] font-bold leading-[1.3] text-center"
          style={{ color: isGreenTheme ? 'rgba(255,255,255,0.95)' : '#019f3a' }}
        >
          7 días de acceso gratuito
        </p>

        <p
          className="mt-[clamp(10px,1.8dvh,14px)] mb-0 text-[12px] font-normal leading-[1.4] text-center"
          style={{
            color: isGreenTheme
              ? 'rgba(255,255,255,0.88)'
              : isBlackTheme
                ? 'rgba(255,255,255,0.72)'
                : '#999494',
          }}
        >
          Disfrutá de todas las funcionalidades Premium de Jogo
          <br />
          durante esta primera etapa
        </p>

        <button
          type="button"
          data-welcome-action="continue"
          tabIndex={isActive ? 0 : -1}
          onClick={onContinue}
          style={
            isGreenTheme
              ? { backgroundColor: '#FFFFFF', color: '#019F38' }
              : { backgroundColor: '#019f3a' }
          }
          className={`mt-[clamp(22px,4dvh,36px)] w-full h-[clamp(50px,7.2dvh,56px)] rounded-[10px] active:scale-[0.99] font-bold text-[18px] leading-none flex items-center justify-center gap-2.5 transition-[background-color,transform] cursor-pointer whitespace-nowrap ${
            isGreenTheme
              ? 'bg-white hover:bg-white/95 text-[#019F38]'
              : 'bg-[#019f3a] hover:bg-[#018a33] text-white'
          }`}
        >
          <Gift className="w-[20px] h-[20px] shrink-0" strokeWidth={2} aria-hidden="true" />
          <span>Recibir regalo</span>
        </button>

        <p
          data-welcome-trial-end="true"
          className="mt-[clamp(8px,1.4dvh,12px)] mb-0 text-[9.5px] font-normal leading-[1.4] text-center"
          style={{
            color: isGreenTheme
              ? 'rgba(255,255,255,0.78)'
              : isBlackTheme
                ? 'rgba(255,255,255,0.62)'
                : '#999494',
          }}
        >
          Tu periodo de prueba ya comenzó.
          {formattedEndDate && (
            <>
              <br />
              {formattedEndDate}
            </>
          )}
        </p>
      </div>
    </section>
  );
};
