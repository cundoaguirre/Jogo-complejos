import React, { useState } from 'react';
import { NewUserModal } from '../../../components/NewUserModal';
import type { User } from '../../../types';
import type { TemporalContext } from '../../../shared/temporal';
import { resolveComplexPhoneCountryCode } from '../../../shared/phone';
import { registerComplexClientWithValidation } from '../data/usersClientService';
import type { UsersStatsReadAdapter } from '../data/usersStatsRepository';
import { useUsersDirectory } from '../hooks/useUsersDirectory';
import { useUsersStats } from '../hooks/useUsersStats';
import type { UsersDirectoryQueryAdapter } from '../types/users.types';
import { UsersBoardFilters } from './UsersBoardFilters';
import { UsersDirectoryTable } from './UsersDirectoryTable';
import { UsersFab } from './UsersFab';
import { UsersKpiCards } from './UsersKpiCards';
import { UsersPeriodSelector } from './UsersPeriodSelector';

export interface UsersModuleViewProps {
  complexId?: string;
  complexDoc?: TemporalContext;
  onUserClick: (id: number | string, user?: User) => void;
  statsAdapter?: UsersStatsReadAdapter;
  directoryAdapter?: UsersDirectoryQueryAdapter;
}

export const UsersModuleView: React.FC<UsersModuleViewProps> = ({
  complexId = '',
  complexDoc,
  onUserClick,
  statsAdapter,
  directoryAdapter,
}) => {
  const [showNewUserModal, setShowNewUserModal] = useState(false);

  const {
    period,
    setPeriod,
    snapshot,
    loading: statsLoading,
    error: statsError,
    retry: retryStats,
  } = useUsersStats({
    complexId,
    temporalContext: complexDoc,
    adapter: statsAdapter,
  });

  const {
    items,
    search,
    setSearch,
    reservasFilter,
    setReservasFilter,
    juegosFilter,
    setJuegosFilter,
    diasFilter,
    setDiasFilter,
    loading: directoryLoading,
    loadingMore,
    hasMore,
    error: directoryError,
    loadMore,
    retry: retryDirectory,
  } = useUsersDirectory({
    complexId,
    temporalContext: complexDoc,
    adapter: directoryAdapter,
  });

  const handleCreateUser = async (userData: Record<string, any>): Promise<string> => {
    const createdId = await registerComplexClientWithValidation({
      complexId,
      userData,
      countryCode: resolveComplexPhoneCountryCode(complexDoc) || undefined,
    });
    setShowNewUserModal(false);
    return createdId;
  };

  return (
    <div className="w-full max-w-4xl lg:max-w-7xl mx-auto flex-1 flex flex-col relative pb-0">
      {/* 1. Selector de período independiente arriba a la derecha */}
      <div className="flex items-center justify-end pb-1.5 sm:pb-2 pr-4 sm:pr-5">
        <UsersPeriodSelector value={period} onChange={setPeriod} />
      </div>

      {/* 2. Tres tarjetas de KPIs (Usuarios, Activos, Organizadores) */}
      <UsersKpiCards
        snapshot={snapshot}
        loading={statsLoading}
        error={statsError}
        onRetry={retryStats}
      />

      {/* 3. Tablero unificado de usuarios con filtros y paginación infinita */}
      <div className="mt-3 bg-[#FFFFFF] dark:bg-slate-900 rounded-[6px] border-0 outline-none shadow-none flex-1 flex flex-col min-h-[380px]">
        <UsersBoardFilters
          search={search}
          onChangeSearch={setSearch}
          reservasFilter={reservasFilter}
          onChangeReservasFilter={setReservasFilter}
          juegosFilter={juegosFilter}
          onChangeJuegosFilter={setJuegosFilter}
          diasFilter={diasFilter}
          onChangeDiasFilter={setDiasFilter}
        />

        <UsersDirectoryTable
          items={items}
          loading={directoryLoading}
          loadingMore={loadingMore}
          hasMore={hasMore}
          error={directoryError}
          onSelectItem={(item) => onUserClick(item.userForModal.id, item.userForModal)}
          onLoadMore={loadMore}
          onRetry={retryDirectory}
        />
      </div>

      {/* 4. FAB inferior derecha */}
      <UsersFab onClick={() => setShowNewUserModal(true)} />

      {/* 5. Modal de alta de nuevo usuario */}
      <NewUserModal
        isOpen={showNewUserModal}
        complexId={complexId}
        countryCode={resolveComplexPhoneCountryCode(complexDoc)}
        onClose={() => setShowNewUserModal(false)}
        onSave={handleCreateUser}
      />
    </div>
  );
};
