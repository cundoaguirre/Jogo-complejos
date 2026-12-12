export {
  DataStoreError,
  type DataCollectionName,
  type EntityFidelity,
  type EntityProvenance,
  type EntityRef,
  type EntityRepresentation,
  type EntityRetentionPolicy,
  type EntityRetentionStats,
  type EntityStoreEvent,
  type EntityStoreStats,
  type EntityUpsertMode,
  type GetEntityOptions,
  type PatchEntityParams,
  type QueryCompleteness,
  type QueryCoverageDateRange,
  type QueryCoverageMetadata,
  type QueryEntry,
  type QueryIdentityDescriptor,
  type QueryInvalidationScope,
  type QueryPageRecord,
  type QueryPageStoreStats,
  type QuerySortSpec,
  type QueryStatus,
  type ResolveQueryItemsResult,
  type ResolveQueryPagesResult,
  type StoredEntityEntry,
  type StoredEntityMetadata,
  type UpsertEntitiesBatchParams,
  type UpsertEntityParams,
  type UpsertEntityResult,
} from './dataTypes';

export {
  DEFAULT_ENTITY_RETENTION_POLICY,
  EntityStore,
  assertValidScopeSegment,
  buildCollectionScopeKey,
  buildEntityKey,
  cloneEntityData,
  inspectExplicitClientOrigin,
  resolveExplicitClientOriginComplexId,
  resolveRelatedBookingId,
  resolveRelatedOperationId,
  sharedEntityStore,
  type ClientOriginResolution,
  type ProtectedEntityIdsProvider,
} from './entityStore';

export {
  QueryPageStore,
  buildCanonicalQueryKey,
  normalizeQueryFilters,
  sharedQueryPageStore,
  type AppendQueryPageParams,
  type SetCompleteResultParams,
} from './queryPageStore';

export {
  InFlightCoordinator,
  sharedInFlightCoordinator,
  type InFlightRunContext,
  type RunDedupedOptions,
} from './inFlightCoordinator';

export {
  DEFAULT_AGENDA_COLLAPSED_SECTIONS,
  clearNavigationStateForTests,
  clearSessionNavigationState,
  getAgendaNavState,
  getFinanceNavState,
  getUsersNavState,
  hasSavedAgendaNavState,
  setAgendaNavState,
  setFinanceNavState,
  setUsersNavState,
  type AgendaNavState,
  type AgendaNavViewMode,
  type FinanceNavSection,
  type FinanceNavState,
  type UsersNavCountFilter,
  type UsersNavDaysFilter,
  type UsersNavPeriod,
  type UsersNavState,
} from './navigationState';

export {
  getActiveSessionUid,
  getSessionGeneration,
  isSessionGenerationCurrent,
  registerSessionResetHandler,
  resetClientSessionState,
  syncAuthenticatedSessionUid,
  type SessionResetReason,
} from './sessionLifecycle';

export {
  computeGetDocsBillableReads,
  inferCollectionFromTarget,
  instrumentedGetDoc,
  instrumentedGetDocs,
  instrumentedOnSnapshot,
  readTelemetry,
  type FirestoreReadPrimitive,
  type InstrumentedSnapshotMeta,
  type ReadTelemetryEvent,
  type TelemetryCacheOutcome,
  type TelemetryRecordMeta,
  type TelemetrySummaryRow,
} from './readTelemetry';

import { sharedEntityStore } from './entityStore';
import { sharedInFlightCoordinator } from './inFlightCoordinator';
import { clearNavigationStateForTests } from './navigationState';
import { sharedQueryPageStore } from './queryPageStore';
import { readTelemetry } from './readTelemetry';
import { resetClientSessionState } from './sessionLifecycle';

/**
 * Reinicia los stores transversales compartidos (exclusivo para pruebas automatizadas).
 */
export function resetSharedDataStoresForTests(): void {
  sharedInFlightCoordinator.clearAll('Reset de pruebas automatizadas.');
  sharedQueryPageStore.clearScope();
  sharedEntityStore.clearScope();
  clearNavigationStateForTests();
  resetClientSessionState('test_reset');
  readTelemetry.reset();
}
