import React, { useState } from 'react';
import {
  extractWelcomeFirstName,
  ONBOARDING_WELCOME_ASSETS,
} from '../../lib/onboardingWelcome';
import {
  resolveEntryBackdropColor,
  type EntryVisualTheme,
} from '../../lib/onboardingTransition';

interface WelcomeIntroSlideProps {
  ownerName?: string | null;
  isActive: boolean;
  ariaLabel?: string;
  singleSlide?: boolean;
  bodyLines?: string[];
  theme?: EntryVisualTheme;
}

const DEFAULT_WELCOME_BODY_LINES = [
  'Explorá Jogo, conocé sus',
  'herramientas y descubrí una nueva',
  'forma de gestionar tu complejo.',
];

export const WelcomeIntroSlide: React.FC<WelcomeIntroSlideProps> = ({
  ownerName,
  isActive,
  ariaLabel = 'Bienvenida 1 de 2',
  singleSlide = false,
  bodyLines = DEFAULT_WELCOME_BODY_LINES,
  theme = 'white',
}) => {
  const isBlackTheme = theme === 'black';
  const isGreenTheme = theme === 'green';
  const isSystemTheme = isBlackTheme || isGreenTheme;
  const slideBgColor = resolveEntryBackdropColor({ theme });
  const [illustrationFailed, setIllustrationFailed] = useState(false);
  const firstName = extractWelcomeFirstName(ownerName);
  const headingText = firstName
    ? `Ya sos parte de Jogo, ${firstName}!`
    : 'Ya sos parte de Jogo!';

  return (
    <section
      aria-label={ariaLabel}
      aria-hidden={!isActive}
      data-welcome-slide="0"
      className={`${
        singleSlide ? 'w-full' : 'w-1/2'
      } shrink-0 h-full flex flex-col justify-between ${
        isBlackTheme ? 'bg-black' : isGreenTheme ? 'bg-[#019F38]' : 'bg-white'
      } px-[9.2%] pt-[calc(env(safe-area-inset-top)+clamp(44px,7.2dvh,64px))] pb-[calc(env(safe-area-inset-bottom)+74px)]`}
      style={{ backgroundColor: slideBgColor }}
    >
      {/* Espacio reservado para el logo verde estático ubicado fuera de la pista deslizable */}
      <div className="shrink-0 h-[45px] sm:h-[48px]" aria-hidden="true" />

      {/* Ilustración exclusiva de la primera diapositiva (1797811938293.png) */}
      <div className="flex-1 min-h-0 flex items-center justify-center my-[clamp(14px,2.5dvh,24px)]">
        {illustrationFailed ? (
          <div className="w-[220px] h-[220px] rounded-2xl bg-[#F4F5F7] flex items-center justify-center text-[13px] font-semibold text-[#545454]">
            Bienvenido a Jogo
          </div>
        ) : (
          <img
            src={ONBOARDING_WELCOME_ASSETS.welcomeSlideIllustrationSrc}
            onError={() => setIllustrationFailed(true)}
            alt="Mascotas de Jogo dando la bienvenida"
            draggable={false}
            referrerPolicy="no-referrer"
            data-welcome-image="intro"
            className="max-h-[clamp(240px,42dvh,380px)] w-auto max-w-[92%] object-contain select-none pointer-events-none"
          />
        )}
      </div>

      {/* Bloque textual alineado a la izquierda, respetando la composición de la referencia */}
      <div className="shrink-0 text-left mt-[clamp(8px,1.8dvh,18px)] mb-[clamp(20px,3.8dvh,36px)]">
        <p
          className="m-0 text-[12px] font-bold leading-[1.3]"
          style={{ color: isGreenTheme ? 'rgba(255,255,255,0.92)' : '#019f3a' }}
        >
          REGISTRO COMPLETADO
        </p>

        <h1
          data-welcome-title="intro"
          className="mt-[clamp(10px,1.8dvh,16px)] mb-0 text-[20px] font-bold leading-[1.25]"
          style={{ color: isSystemTheme ? '#FFFFFF' : '#545454' }}
        >
          {headingText}
        </h1>

        <p
          className="mt-[clamp(8px,1.4dvh,12px)] mb-0 text-[12px] font-normal leading-[1.4]"
          style={{
            color: isGreenTheme
              ? 'rgba(255,255,255,0.88)'
              : isBlackTheme
                ? 'rgba(255,255,255,0.72)'
                : '#999494',
          }}
        >
          {bodyLines.map((line, index) => (
            <React.Fragment key={index}>
              {line}
              {index < bodyLines.length - 1 && <br />}
            </React.Fragment>
          ))}
        </p>
      </div>
    </section>
  );
};
