import type { User } from '../../types';

export const CLIENT_QUERY_NAMESPACES = {
  PAGE: 'clients_page',
  FULL_COMPLEX: 'clients_full_complex',
  PHONE_LOOKUP: 'clients_phone_lookup',
  DEBTORS: 'clients_debtors',
} as const;

export const DEFAULT_CLIENT_CACHE_TTL_MS = 5 * 60 * 1000;
export const DEFAULT_CLIENT_PAGE_SIZE = 25;
export const MAX_CLIENT_PAGE_SIZE = 100;

export type ClientRawRecord = User & Record<string, any> & { id: string };

export type ClientQueryErrorCode =
  | 'invalid-complex-id'
  | 'invalid-page-size'
  | 'invalid-cursor'
  | 'invalid-phone'
  | 'invalid-client-id'
  | 'cross-complex-blocked'
  | 'query-aborted'
  | 'not-found'
  | 'permission-denied'
  | 'firestore-error';

export type ClientQueryOperation =
  | 'fetch_by_id'
  | 'find_by_phone'
  | 'fetch_page'
  | 'fetch_full_complex'
  | 'fetch_debtors'
  | 'cache_lookup'
  | 'mutate_client';

export class ClientQueryError extends Error {
  readonly code: ClientQueryErrorCode;
  readonly operation: ClientQueryOperation;
  readonly complexId?: string;
  readonly cause?: unknown;

  constructor(
    message: string,
    params: {
      code: ClientQueryErrorCode;
      operation: ClientQueryOperation;
      complexId?: string;
      cause?: unknown;
    }
  ) {
    super(message);
    this.name = 'ClientQueryError';
    this.code = params.code;
    this.operation = params.operation;
    this.complexId = params.complexId;
    this.cause = params.cause;
  }
}

export interface ClientPageCursor {
  version: 1;
  complexId: string;
  includeHidden: boolean;
  lastReturnedId: string;
  lastDocId: string;
}

export interface ClientQueryAdapter {
  queryPage(params: {
    complexId: string;
    afterDocId: string | null;
    limitCount: number;
    signal?: AbortSignal;
  }): Promise<ClientRawRecord[]>;
  fetchById(clientId: string, signal?: AbortSignal): Promise<ClientRawRecord | null>;
  queryByPhoneField(params: {
    complexId: string;
    field: 'phone';
    value: string;
    limitCount: number;
    signal?: AbortSignal;
  }): Promise<ClientRawRecord[]>;
  queryByCanonicalIdField?(params: {
    complexId: string;
    field: 'canonicalId' | 'canonicalUserId';
    value: string;
    limitCount: number;
    signal?: AbortSignal;
  }): Promise<ClientRawRecord[]>;
  queryDebtorsPage?(params: {
    complexId: string;
    afterCursor?: any;
    limitCount: number;
    signal?: AbortSignal;
  }): Promise<{ records: ClientRawRecord[]; nextCursor: any; hasMore: boolean }>;
}

export interface FetchClientByIdOptions {
  complexId: string;
  clientId: string;
  forceRefresh?: boolean;
  freshnessTtlMs?: number;
  allowHidden?: boolean;
  signal?: AbortSignal;
  adapter?: ClientQueryAdapter;
}

export interface FetchClientByIdResult {
  client: ClientRawRecord | null;
  found: boolean;
  hiddenForComplex: boolean;
  accessDeniedByTenant: boolean;
  fromCache: boolean;
  docsRead: number;
}

export interface FindClientByPhoneOptions {
  complexId: string;
  phone?: string | null;
  canonicalId?: string | null;
  countryCode?: string | null;
  includeHidden?: boolean;
  forceRefresh?: boolean;
  freshnessTtlMs?: number;
  signal?: AbortSignal;
  adapter?: ClientQueryAdapter;
}

export interface FindClientByPhoneResult {
  client: ClientRawRecord | null;
  found: boolean;
  fromCache: boolean;
  docsRead: number;
  queriesExecuted: number;
}

export interface FetchClientsPageParams {
  complexId: string;
  pageSize?: number;
  cursor?: ClientPageCursor | null;
  includeHidden?: boolean;
  forceRefresh?: boolean;
  freshnessTtlMs?: number;
  signal?: AbortSignal;
  adapter?: ClientQueryAdapter;
}

export interface FetchClientsPageResult {
  items: ClientRawRecord[];
  nextCursor: ClientPageCursor | null;
  hasMore: boolean;
  fromCache: boolean;
  docsRead: number;
  queriesExecuted: number;
}

export interface FetchFullComplexClientsParams {
  complexId: string;
  pageSize?: number;
  includeHidden?: boolean;
  forceRefresh?: boolean;
  freshnessTtlMs?: number;
  signal?: AbortSignal;
  adapter?: ClientQueryAdapter;
}

export interface FetchFullComplexClientsResult {
  clients: ClientRawRecord[];
  fromCache: boolean;
  docsRead: number;
  pagesFetched: number;
}

export interface FetchComplexDebtorsParams {
  complexId: string;
  pageSize?: number;
  includeHidden?: boolean;
  forceRefresh?: boolean;
  freshnessTtlMs?: number;
  signal?: AbortSignal;
  adapter?: ClientQueryAdapter;
}

export interface FetchComplexDebtorsResult {
  debtors: ClientRawRecord[];
  fromCache: boolean;
  docsRead: number;
  pagesFetched: number;
}

export interface ClientCacheInvalidationOptions {
  reason?: string;
  clientIds?: string[];
  invalidatePages?: boolean;
  invalidateFullComplex?: boolean;
  invalidatePhoneLookups?: boolean;
  bumpEpoch?: boolean;
}

export interface ClientCacheInvalidationEvent {
  complexId?: string;
  reason?: string;
  clientIds?: string[];
  isPatchOnly?: boolean;
  invalidatedAtMs: number;
}

export interface ClientCacheStats {
  activeChannelCount: number;
  entityStoreCount: number;
  queryPageCount: number;
  retainedScopeCount: number;
}
