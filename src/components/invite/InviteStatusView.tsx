import React from 'react';
import { AlertCircle, CheckCircle2, Loader2, LogOut, RefreshCw, ShieldAlert } from 'lucide-react';
import type { InvitationValidationResult } from '../../lib/invitations';

const GoogleIcon: React.FC = () => (
  <svg className="w-[19px] h-[19px] shrink-0" viewBox="0 0 24 24" aria-hidden="true">
    <path
      fill="#4285F4"
      d="M23.745 12.27c0-.7-.06-1.4-.19-2.07H12v4.51h6.6c-.29 1.52-1.14 2.82-2.4 3.68v3.05h3.88c2.27-2.09 3.66-5.17 3.66-9.17z"
    />
    <path
      fill="#34A853"
      d="M12 24c3.24 0 5.95-1.08 7.93-2.91l-3.88-3.05c-1.08.72-2.45 1.16-4.05 1.16-3.12 0-5.77-2.1-6.72-4.93H1.25v3.15C3.26 21.36 7.34 24 12 24z"
    />
    <path
      fill="#FBBC05"
      d="M5.28 14.27c-.25-.72-.38-1.49-.38-2.27s.13-1.55.38-2.27V6.58H1.25C.45 8.18 0 9.99 0 12s.45 3.82 1.25 5.42l4.03-3.15z"
    />
    <path
      fill="#EA4335"
      d="M12 4.77c1.77 0 3.35.61 4.6 1.8l3.42-3.42C17.95 1.19 15.24 0 12 0 7.34 0 3.26 2.64 1.25 6.58l4.03 3.15c.95-2.83 3.6-4.96 6.72-4.96z"
    />
  </svg>
);

export function getInvalidInviteMessage(validation: InvitationValidationResult | null): {
  title: string;
  description: string;
} {
  switch (validation?.reason) {
    case 'claimed':
      return {
        title: 'Invitación ya utilizada',
        description:
          'Este enlace de invitación ya fue utilizado. Cada enlace de administrador es de uso único.',
      };
    case 'expired':
      return {
        title: 'Invitación expirada',
        description:
          'El plazo de vigencia de esta invitación ha vencido. Solicitá al propietario un nuevo enlace.',
      };
    case 'revoked':
      return {
        title: 'Invitación revocada',
        description:
          validation.errorMessage ||
          'Este enlace fue cancelado o deshabilitado por el propietario del complejo.',
      };
    case 'not_found':
      return {
        title: 'Invitación no válida',
        description:
          validation.errorMessage ||
          'El enlace ingresado no corresponde a ninguna invitación activa registrada.',
      };
    default:
      return {
        title: 'Error de verificación',
        description:
          validation?.errorMessage || 'No se pudo verificar el enlace de invitación.',
      };
  }
}

export const InviteLoadingView: React.FC = () => (
  <div className="flex-1 flex flex-col items-center justify-center py-16 text-center gap-3">
    <Loader2 className="w-7 h-7 animate-spin text-[#019F3A]" />
    <p className="m-0 text-[14px] font-bold text-[#545454]">Verificando invitación...</p>
    <p className="m-0 text-[12px] font-normal text-[#999494]">Aguardá un instante</p>
  </div>
);

export const InviteInvalidView: React.FC<{
  validation: InvitationValidationResult | null;
  onBackHome: () => void;
}> = ({ validation, onBackHome }) => {
  const info = getInvalidInviteMessage(validation);
  return (
    <div className="flex-1 flex flex-col pt-8">
      <div
        role="alert"
        data-invite-state="invalid"
        className="rounded-[12px] border border-[#E5E7EB] bg-[#F4F5F7] p-5 text-left space-y-3"
      >
        <div className="flex items-start gap-2.5">
          <AlertCircle className="w-5 h-5 text-red-500 shrink-0 mt-0.5" />
          <h1 className="m-0 text-[18px] font-bold leading-[1.25] text-[#545454]">{info.title}</h1>
        </div>
        <p className="m-0 text-[13px] font-normal leading-[1.45] text-[#545454]">
          {info.description}
        </p>
      </div>
      <div className="mt-auto pt-8 pb-2">
        <button
          type="button"
          onClick={onBackHome}
          style={{ backgroundColor: '#019F3A' }}
          className="w-full h-[clamp(48px,7dvh,54px)] rounded-[7px] text-white font-normal text-[clamp(16px,4.8vw,18px)] leading-none flex items-center justify-center hover:!bg-[#018A33] active:scale-[0.99] transition-[background-color,transform] cursor-pointer"
        >
          Volver al inicio
        </button>
      </div>
    </div>
  );
};

export const InviteOwnerBlockedView: React.FC<{
  complexName: string;
  ownerEmail: string;
  onSwitchAccount: () => Promise<void>;
  onGoBack: () => void;
}> = ({ complexName, ownerEmail, onSwitchAccount, onGoBack }) => (
  <div className="flex-1 flex flex-col pt-6 font-['Source_Sans_3',system-ui,sans-serif]">
    <div
      role="alert"
      data-invite-state="owner-blocked"
      className="rounded-[12px] border border-amber-200 bg-amber-50 p-5 text-left space-y-3"
    >
      <div className="flex items-start gap-2.5">
        <ShieldAlert className="w-5 h-5 text-amber-600 shrink-0 mt-0.5" />
        <h1 className="m-0 text-[18px] font-bold leading-[1.25] text-[#545454]">
          Estás con la sesión del propietario
        </h1>
      </div>
      <p className="m-0 text-[13px] font-normal leading-[1.45] text-[#545454]">
        Iniciaste sesión como propietario de{' '}
        <span className="font-bold">{complexName || 'este complejo'}</span>
        {ownerEmail ? ` (${ownerEmail})` : ''}. Para evitar reclamar tu propia invitación por
        error, cerrá esta sesión e ingresá con la cuenta de la persona invitada.
      </p>
    </div>

    <div className="mt-auto pt-8 pb-2 space-y-2.5">
      <button
        type="button"
        data-invite-action="switch-from-owner"
        onClick={() => void onSwitchAccount()}
        style={{ backgroundColor: '#019F3A' }}
        className="w-full h-[clamp(48px,7dvh,54px)] rounded-[7px] text-white font-normal text-[16px] leading-none flex items-center justify-center gap-2 hover:!bg-[#018A33] active:scale-[0.99] transition-[background-color,transform] cursor-pointer"
      >
        <LogOut className="w-4 h-4 shrink-0" />
        <span>Cerrar sesión e ingresar como invitado</span>
      </button>
      <button
        type="button"
        onClick={onGoBack}
        style={{ backgroundColor: '#FFFFFF', color: '#545454' }}
        className="w-full h-[clamp(46px,6.5dvh,50px)] rounded-[7px] bg-white border border-[#C8C8C8] text-[#545454] font-bold text-[14px] leading-none flex items-center justify-center hover:bg-[#F8F9FA] active:scale-[0.99] transition-[background-color,transform] cursor-pointer"
      >
        Volver al inicio
      </button>
    </div>
  </div>
);

export const InviteEmailMismatchView: React.FC<{
  declaredEmail: string;
  authenticatedEmail: string;
  onSwitchAccount: () => Promise<void>;
  onEditProfile: () => void;
}> = ({ declaredEmail, authenticatedEmail, onSwitchAccount, onEditProfile }) => (
  <div className="flex-1 flex flex-col pt-6 font-['Source_Sans_3',system-ui,sans-serif]">
    <div
      role="alert"
      data-invite-state="email-mismatch"
      className="rounded-[12px] border border-[#E5E7EB] bg-[#F4F5F7] p-5 text-left space-y-3"
    >
      <div className="flex items-start gap-2.5">
        <AlertCircle className="w-5 h-5 text-amber-600 shrink-0 mt-0.5" />
        <h1 className="m-0 text-[18px] font-bold leading-[1.25] text-[#545454]">
          El correo no coincide
        </h1>
      </div>
      <p className="m-0 text-[13px] font-normal leading-[1.45] text-[#545454]">
        Tu navegador tiene una sesión activa con{' '}
        <span className="font-bold break-all">{authenticatedEmail}</span>, pero en tus datos
        ingresaste <span className="font-bold break-all">{declaredEmail}</span>.
      </p>
      <p className="m-0 text-[12px] font-normal leading-[1.4] text-[#999494]">
        Cerrá sesión para ingresar con la cuenta correcta o volvé al paso anterior para editar tu
        correo.
      </p>
    </div>

    <div className="mt-auto pt-8 pb-2 space-y-2.5">
      <button
        type="button"
        data-invite-action="switch-account"
        onClick={() => void onSwitchAccount()}
        style={{ backgroundColor: '#019F3A' }}
        className="w-full h-[clamp(48px,7dvh,54px)] rounded-[7px] text-white font-normal text-[16px] leading-none flex items-center justify-center gap-2 hover:!bg-[#018A33] active:scale-[0.99] transition-[background-color,transform] cursor-pointer"
      >
        <LogOut className="w-4 h-4 shrink-0" />
        <span>Cerrar sesión y usar otra cuenta</span>
      </button>
      <button
        type="button"
        data-invite-action="edit-profile"
        onClick={onEditProfile}
        style={{ backgroundColor: '#FFFFFF', color: '#545454' }}
        className="w-full h-[clamp(46px,6.5dvh,50px)] rounded-[7px] bg-white border border-[#C8C8C8] text-[#545454] font-bold text-[14px] leading-none flex items-center justify-center hover:bg-[#F8F9FA] active:scale-[0.99] transition-[background-color,transform] cursor-pointer"
      >
        Editar mis datos
      </button>
    </div>
  </div>
);

export const InviteClaimingView: React.FC<{
  complexName: string;
  isSuccess: boolean;
  showRetry: boolean;
  onRetryAccess: () => void;
}> = ({ complexName, isSuccess, showRetry, onRetryAccess }) => (
  <div className="flex-1 flex flex-col items-center justify-center py-14 text-center gap-3 font-['Source_Sans_3',system-ui,sans-serif]">
    {isSuccess ? (
      <CheckCircle2 className="w-10 h-10 text-[#019F3A]" />
    ) : (
      <Loader2 className="w-8 h-8 animate-spin text-[#019F3A]" />
    )}
    <h2 className="m-0 text-[18px] font-bold text-[#545454]">
      {isSuccess ? '¡Te uniste al equipo!' : 'Confirmando tu acceso...'}
    </h2>
    <p className="m-0 text-[12px] font-normal text-[#999494]">
      {complexName
        ? `Preparando tu bienvenida en ${complexName}.`
        : 'Preparando tu bienvenida.'}
    </p>
    {showRetry && (
      <button
        type="button"
        onClick={onRetryAccess}
        className="mt-4 inline-flex items-center gap-2 px-4 h-[42px] rounded-[7px] border border-[#C8C8C8] bg-white text-[13px] font-bold text-[#545454] hover:bg-[#F8F9FA] cursor-pointer"
      >
        <RefreshCw className="w-4 h-4" />
        <span>Reintentar acceso</span>
      </button>
    )}
  </div>
);

export const InviteLegacyOwnerAuthView: React.FC<{
  complexName: string;
  errorMessage: string | null;
  isSigningIn: boolean;
  onContinueWithGoogle: () => void;
}> = ({ complexName, errorMessage, isSigningIn, onContinueWithGoogle }) => (
  <div className="flex-1 flex flex-col font-['Source_Sans_3',system-ui,sans-serif]">
    <div className="mt-[clamp(22px,4dvh,32px)] text-left">
      <h1 className="m-0 text-[20px] font-bold leading-[1.25] text-[#545454]">
        {complexName ? `Activá tu complejo ${complexName}` : 'Activá tu complejo'}
      </h1>
      <p className="mt-[4px] mb-0 text-[12px] font-normal leading-[1.35] text-[#999494]">
        Iniciá sesión con Google para tomar el control de tu cuenta.
      </p>
    </div>

    {errorMessage && (
      <div
        role="alert"
        className="mt-4 p-3 rounded-[10px] bg-red-50 border border-red-200 text-[12px] text-red-700 font-medium flex items-start gap-2"
      >
        <AlertCircle className="w-4 h-4 text-red-500 shrink-0 mt-0.5" />
        <span>{errorMessage}</span>
      </div>
    )}

    <div className="mt-auto pt-8 pb-2">
      <button
        type="button"
        disabled={isSigningIn}
        onClick={onContinueWithGoogle}
        style={{ backgroundColor: '#FFFFFF' }}
        className="w-full h-[clamp(48px,7dvh,54px)] rounded-[7px] bg-white border border-[#C8C8C8] hover:bg-[#F8F9FA] active:scale-[0.99] px-4 flex items-center justify-center gap-3 transition-[background-color,transform] cursor-pointer disabled:opacity-60 disabled:cursor-not-allowed"
      >
        {isSigningIn ? (
          <>
            <Loader2 className="w-[18px] h-[18px] animate-spin text-[#545454] shrink-0" />
            <span className="text-[15px] font-normal text-[#545454]">Verificando cuenta...</span>
          </>
        ) : (
          <>
            <GoogleIcon />
            <span className="text-[15px] text-[#111111]">
              <span className="font-normal">Continuar con </span>
              <span className="font-bold">Google</span>
            </span>
          </>
        )}
      </button>
    </div>
  </div>
);
