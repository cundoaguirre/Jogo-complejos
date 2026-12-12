import type { Booking, User } from '../../../types';
import type { ComplexDateRange } from '../../../shared/temporal';
import type { FinanceTrendBadgeState } from '../../finance/formatters/financeDisplayFormatters';

export type UsersPeriod = 'today' | 'this_week' | 'last_week' | 'this_month' | 'last_month' | 'total';

export type UsersStatsGrain = 'day' | 'week' | 'month' | 'total';

export type UsersCountFilter = 'total' | '0-5' | '6-10' | '11-20' | '21-50' | '50+';

export type UsersDaysInactiveFilter = 'total' | '0-15' | '16-30' | '31-60' | '60+';

export interface UsersBoardFiltersState {
  search: string;
  reservasFilter: UsersCountFilter;
  juegosFilter: UsersCountFilter;
  diasFilter: UsersDaysInactiveFilter;
}

export interface UsersPeriodOption {
  id: UsersPeriod;
  label: string;
}

export interface UsersPeriodResolution {
  period: UsersPeriod;
  grain: UsersStatsGrain;
  currentPeriodKey: string;
  previousPeriodKey: string;
  current: ComplexDateRange;
  previous: ComplexDateRange;
  compareLabel: string;
  timeZone: string;
}

export interface UsersBookingSummaryEntry {
  d: string | null;       // Canonical YYYY-MM-DD in complex timezone
  endMs: number | null;   // Booking end instant UTC ms
  st: string;             // Lowercased normalized status
  o: 0 | 1;               // Organized by this person
  p: 0 | 1;               // Played flag (explicit status jugado/completed or resolved played)
  c: 0 | 1;               // Cancelled flag (status cancelado/cancelled)
  a: 0 | 1;               // Associated flag (organizer or participant)
}

export interface ComplexUserDirectoryDoc {
  id: string;
  complexId: string;
  identityKey: string;
  kind: 'registered' | 'derived';
  clientId: string | null;
  canonicalId: string | null;
  canonicalUserId: string | null;
  personId: string | null;
  erpUserId: string | null;
  historicalIds: string[];
  lookupKeys: string[];
  name: string;
  nameLower: string;
  phone: string;
  normalizedPhone: string;
  email: string;
  searchTerms: string[];
  filterBuckets: string[];
  category: string;
  gender: string;
  birthDate: string;
  address: string;
  city: string;
  preferredFoot: string;
  acquisitionChannel: string;
  acquisitionDate: string;
  createdAtMs: number;
  hidden: boolean;
  status: 'activo' | 'inactivo';
  reservasCount: number;
  playedCount: number;
  associatedCount: number;
  organizedCount: number;
  lastPlayedYmd: string | null;
  lastPlayedAtMs: number | null;
  firstPlayedYmd: string | null;
  firstPlayedAtMs: number | null;
  sortActivityMs: number;
  bookingSummaries: Record<string, UsersBookingSummaryEntry>;
  updatedAtMs: number;
  projectionVersion: number;
  statsRegYmd?: string | null;
  statsRegActive?: boolean;
  membershipEligible?: boolean;
  provenanceSource?: string;
}

export interface UserDirectoryListItem {
  id: string;
  complexId: string;
  identityKey: string;
  kind: 'registered' | 'derived';
  clientId: string | null;
  canonicalId: string | null;
  name: string;
  phone: string;
  normalizedPhone: string;
  email: string;
  reservas: number;
  jugados: number;
  sinJugarDays: number | null;
  actividadDays: number | null;
  actividadFormatted: string;
  lastPlayedYmd: string | null;
  firstPlayedYmd: string | null;
  userForModal: User;
  rawDoc: ComplexUserDirectoryDoc;
}

export interface ComplexUserStatsBucketDoc {
  id: string;
  complexId: string;
  grain: UsersStatsGrain;
  periodKey: string;
  newUsersCount: number;
  activePlayersCount: number;
  organizersCount: number;
  updatedAtMs: number;
}

export interface ComplexUserStatsMemberDoc {
  id: string;
  complexId: string;
  grain: UsersStatsGrain;
  periodKey: string;
  identityKey: string;
  registeredRefCount: 0 | 1;
  playedBookingIds: string[];
  organizedBookingIds: string[];
  updatedAtMs: number;
}

export interface UsersKpiCardMetric {
  key: 'usuarios' | 'activos' | 'organizadores';
  label: 'Usuarios' | 'Activos' | 'Organizadores';
  value: number;
  previousValue: number;
  badge: FinanceTrendBadgeState | null;
  periodAdditions?: number | null;
  periodAdditionsLabel?: string;
}

export interface UsersKpiSnapshot {
  period: UsersPeriod;
  compareLabel: string;
  currentBucket: ComplexUserStatsBucketDoc;
  previousBucket: ComplexUserStatsBucketDoc;
  totalBucket?: ComplexUserStatsBucketDoc;
  cards: UsersKpiCardMetric[];
  timeZone: string;
}

export interface UsersDirectoryPageCursor {
  complexId: string;
  querySignature: string;
  pageIndex: number;
  docCursor: unknown | null;
  exhausted: boolean;
  bufferedDocs: ComplexUserDirectoryDoc[];
}

export interface UsersDirectoryPageResult {
  items: UserDirectoryListItem[];
  rawDocs: ComplexUserDirectoryDoc[];
  nextCursor: UsersDirectoryPageCursor | null;
  hasMore: boolean;
  pageSize: number;
  docsRead: number;
  fromCache: boolean;
}

export interface UsersProjectionBookingSnapshot {
  id: string;
  data: Booking | Record<string, any>;
}

export interface UsersProjectionTx {
  getDoc: (collectionName: string, docId: string) => Promise<{
    exists: boolean;
    id: string;
    data: Record<string, any> | null;
  }>;
  setDoc: (
    collectionName: string,
    docId: string,
    data: Record<string, any>,
    options?: { merge?: boolean }
  ) => void;
  deleteDoc: (collectionName: string, docId: string) => void;
}

export interface UsersProjectionWriteAdapter {
  db?: any;
  getDoc: (collectionName: string, docId: string) => Promise<{
    exists: boolean;
    id: string;
    data: Record<string, any> | null;
  }>;
  setDoc: (
    collectionName: string,
    docId: string,
    data: Record<string, any>,
    options?: { merge?: boolean }
  ) => Promise<void>;
  deleteDoc?: (collectionName: string, docId: string) => Promise<void>;
  queryByLookupKeys: (
    collectionName: string,
    complexId: string,
    lookupKeys: string[],
    limitCount?: number
  ) => Promise<Array<{ id: string; data: Record<string, any> }>>;
  findRegisteredClient?: (params: {
    complexId: string;
    clientId?: string | null;
    canonicalId?: string | null;
    normalizedPhone?: string | null;
    email?: string | null;
  }) => Promise<{ id: string; data: Record<string, any> } | null>;
  queryAllInComplex?: (
    collectionName: string,
    complexId: string
  ) => Promise<Array<{ id: string; data: Record<string, any> }>>;
  commitBatchWrites?: (
    writes: Array<{
      kind: 'set' | 'delete';
      collectionName: string;
      docId: string;
      data?: Record<string, any>;
      merge?: boolean;
    }>
  ) => Promise<void>;
  runTransaction?: <T>(fn: (tx: UsersProjectionTx) => Promise<T>) => Promise<T>;
  getComplexData?: (complexId: string) => Promise<Record<string, any> | null>;
}

export interface UsersDirectoryQueryAdapter {
  db: any;
  collection: (...args: any[]) => any;
  doc: (...args: any[]) => any;
  query: (...args: any[]) => any;
  where: (field: string, op: any, value: any) => any;
  orderBy: (field: any, direction?: 'asc' | 'desc') => any;
  limit: (n: number) => any;
  startAfter: (cursor: any) => any;
  documentId?: () => any;
  getDoc: (docRef: any) => Promise<any>;
  getDocs: (q: any) => Promise<any>;
}

export const USERS_DIRECTORY_COLLECTION = 'complex_user_directory';
export const USERS_STATS_BUCKETS_COLLECTION = 'complex_user_stats_buckets';
export const USERS_STATS_MEMBERS_COLLECTION = 'complex_user_stats_members';
export const USERS_PROJECTION_VERSION = 5;
export const DEFAULT_USERS_PAGE_SIZE = 10;
