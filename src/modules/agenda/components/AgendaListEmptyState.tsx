import React from 'react';
import type { AgendaListEmptyStateProps } from '../types/agenda.types';

export const AgendaListEmptyState: React.FC<AgendaListEmptyStateProps> = ({
  message,
}) => {
  return (
    <p className="text-[11px] text-[#999494] dark:text-slate-500 py-3.5 text-center">
      {message}
    </p>
  );
};
