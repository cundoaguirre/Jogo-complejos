export {
  CLIENT_QUERY_NAMESPACES,
  ClientQueryError,
  DEFAULT_CLIENT_CACHE_TTL_MS,
  DEFAULT_CLIENT_PAGE_SIZE,
  MAX_CLIENT_PAGE_SIZE,
  type ClientCacheInvalidationEvent,
  type ClientCacheInvalidationOptions,
  type ClientCacheStats,
  type ClientPageCursor,
  type ClientQueryAdapter,
  type ClientQueryErrorCode,
  type ClientQueryOperation,
  type ClientRawRecord,
  type FetchClientByIdOptions,
  type FetchClientByIdResult,
  type FetchClientsPageParams,
  type FetchClientsPageResult,
  type FetchComplexDebtorsParams,
  type FetchComplexDebtorsResult,
  type FetchFullComplexClientsParams,
  type FetchFullComplexClientsResult,
  type FindClientByPhoneOptions,
  type FindClientByPhoneResult,
} from './clientQueryTypes';

export {
  areClientCursorsEqual,
  assertValidClientComplexId,
  assertValidClientPageSize,
  buildPhoneQueryVariants,
  compareDocIdsAsc,
  isClientAccessibleToComplex,
  isClientVisibleInComplex,
  isSyntheticClientId,
  mergeSortedClientRecords,
  throwIfClientQueryAborted,
  toClientQueryError,
  validateClientPageCursor,
} from './clientQueryValidation';

export {
  buildComplexDebtorsDescriptor,
  buildFullComplexClientsDescriptor,
  buildPhoneLookupDescriptor,
  buildClientsPageDescriptor,
  bumpClientsCacheEpoch,
  deleteClientFromCache,
  findHiddenOrExistingClientInCache,
  getCachedClientById,
  getClientsCacheEpoch,
  getClientsCacheStats,
  getHiddenClientsForComplexFromCache,
  invalidateClientsCache,
  isClientsScopeCompleteInMemory,
  listCachedClientsForComplex,
  markClientHiddenInCache,
  patchClientInCache,
  resetClientsQueryStateForTests,
  subscribeToClientsCacheInvalidation,
  upsertClientInCache,
} from './clientQueryCache';

export {
  defaultClientQueryAdapter,
  fetchClientById,
  fetchClientsPage,
  fetchComplexDebtors,
  fetchFullComplexClients,
  findClientByPhone,
} from './clientQueries';

export {
  buildUserReactivationPatch,
  deleteClientNonDestructiveWithAdapter,
  normalizeClientRegistrationInput,
  patchClientDebtInCache,
  persistClientRegistrationWithAdapter,
  saveClientWithAdapter,
  shouldRunClientCascade,
  type ClientCascadeCheckParams,
  type ClientCascadeWriteItem,
  type ClientMutationAdapter,
} from './clientMutations';

export {
  useComplexClients,
  type UseComplexClientsMode,
  type UseComplexClientsParams,
  type UseComplexClientsResult,
} from './useComplexClients';

