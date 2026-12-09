import React from 'react';
import { UsersSolidPersonIcon } from './UsersIcons';

export interface UsersFabProps {
  onClick: () => void;
}

export const UsersFab: React.FC<UsersFabProps> = ({ onClick }) => {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-label="Registrar nuevo usuario"
      title="Registrar nuevo usuario"
      className="fixed bottom-20 right-4 sm:right-6 lg:bottom-8 lg:right-8 z-30 w-13 h-13 sm:w-14 sm:h-14 bg-[#129D44] hover:bg-[#099309] active:scale-95 text-white rounded-2xl shadow-lg shadow-emerald-950/20 flex items-center justify-center transition-all cursor-pointer"
    >
      <div className="relative inline-flex items-center justify-center">
        <UsersSolidPersonIcon size={25} />
        <span
          aria-hidden="true"
          className="absolute -bottom-1 -right-1.5 w-4 h-4 rounded-full bg-[#129D44] text-white flex items-center justify-center"
        >
          <svg width="8" height="8" viewBox="0 0 10 10" fill="none" aria-hidden="true">
            <path
              d="M5 1.5V8.5M1.5 5H8.5"
              stroke="currentColor"
              strokeWidth="1.9"
              strokeLinecap="round"
            />
          </svg>
        </span>
      </div>
    </button>
  );
};
