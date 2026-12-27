import type { Court, ExpenseEntity, ExpenseEntityType, LegacyPhoneReviewStatus, Product, ProductBatch, ProductCategory } from '../../types';
import { normalizeUnifiedCourt, resolveUnifiedSchedule } from '../complexProfileSync';
import { areValidCoordinates } from '../geolocationProvider';
import {
  CatalogQueryError,
  type CatalogQueryOperation,
  type CatalogRawRecord,
  type VenueProfileRecord,
} from './catalogTypes';

export const DEFAULT_EXPENSE_RUBROS: string[] = [
  'Servicios',
  'Mantenimiento',
  'Proveedores',
  'Sueldos y Personal',
  'Limpieza',
  'Impuestos y Tasas',
  'Insumos y Mostrador',
  'Otros',
];

export function throwIfCatalogAborted(
  signal: AbortSignal | undefined,
  operation: CatalogQueryOperation,
  complexId?: string
): void {
  if (!signal?.aborted) return;
  throw new CatalogQueryError('La consulta de catálogos fue cancelada.', {
    code: 'query-aborted',
    operation,
    complexId,
  });
}

export function assertValidCatalogComplexId(
  complexId: string | null | undefined,
  operation: CatalogQueryOperation
): string {
  const clean = typeof complexId === 'string' ? complexId.trim() : '';
  if (!clean) {
    throw new CatalogQueryError('complexId requerido para consultar o mutar catálogos.', {
      code: 'invalid-complex-id',
      operation,
    });
  }
  return clean;
}

export function assertValidCatalogEntityId(
  entityId: string | null | undefined,
  operation: CatalogQueryOperation,
  complexId?: string
): string {
  const clean = typeof entityId === 'string' ? entityId.trim() : '';
  if (!clean) {
    throw new CatalogQueryError('ID de entidad de catálogo inválido o vacío.', {
      code: 'invalid-entity-id',
      operation,
      complexId,
    });
  }
  return clean;
}

export function normalizeCatalogText(raw: unknown): string {
  return String(raw ?? '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

export function normalizeRubroSlug(rubro: string): string {
  return String(rubro || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]/g, '_');
}

export function isCatalogDocOwnedByComplex(
  docData: Record<string, any> | null | undefined,
  targetComplexId: string
): boolean {
  if (!docData || typeof docData !== 'object') return false;
  const cleanTarget = String(targetComplexId || '').trim();
  if (!cleanTarget) return false;
  const docComplexId =
    docData.complexId !== undefined && docData.complexId !== null
      ? String(docData.complexId).trim()
      : '';
  return docComplexId !== '' && docComplexId === cleanTarget;
}

export function mapRawDocToCommercialProduct(
  complexId: string,
  docRecord: CatalogRawRecord
): Product {
  const rawBatches: ProductBatch[] = Array.isArray(docRecord.batches) ? docRecord.batches : [];
  return {
    id: docRecord.id,
    complexId: String(docRecord.complexId || complexId),
    name: docRecord.name || 'Sin nombre',
    categoryId: docRecord.categoryId || '',
    categoryName: docRecord.categoryName || docRecord.categoryId || '',
    purchasePrice: Number(docRecord.purchasePrice || 0),
    salePrice: Number(docRecord.salePrice || 0),
    stock: Number(docRecord.stock || 0),
    status: docRecord.status === 'inactivo' ? 'inactivo' : 'activo',
    catalogType: 'sale',
    batches: rawBatches,
    createdAt: docRecord.createdAt,
    updatedAt: docRecord.updatedAt,
  };
}

export function mapRawDocToExpenseItem(
  complexId: string,
  docRecord: CatalogRawRecord
): Product {
  return {
    id: docRecord.id,
    complexId: String(docRecord.complexId || complexId),
    name: docRecord.name || 'Sin nombre',
    categoryId: docRecord.categoryId || '',
    categoryName: docRecord.categoryName || docRecord.categoryId || '',
    purchasePrice: Number(docRecord.price || docRecord.purchasePrice || 0),
    salePrice: Number(docRecord.price || docRecord.salePrice || 0),
    stock: 0,
    status: docRecord.status === 'inactivo' ? 'inactivo' : 'activo',
    catalogType: 'expense',
    createdAt: docRecord.createdAt,
    updatedAt: docRecord.updatedAt,
  };
}

export function mapRawDocToExpenseCategory(
  complexId: string,
  docRecord: CatalogRawRecord
): ProductCategory {
  return {
    id: docRecord.id,
    complexId: String(docRecord.complexId || complexId),
    name: docRecord.name || '',
    description: docRecord.description || '',
    catalogType: 'expense',
    status: docRecord.status === 'inactivo' ? 'inactivo' : 'activo',
    createdAt: docRecord.createdAt,
    updatedAt: docRecord.updatedAt,
  };
}

export function mapRawDocToExpenseEntity(
  complexId: string,
  docRecord: CatalogRawRecord
): ExpenseEntity {
  return {
    id: docRecord.id,
    complexId: String(docRecord.complexId || complexId),
    name: docRecord.name || '',
    type: (docRecord.type as ExpenseEntityType) || 'Otro',
    location: docRecord.location || '',
    cuit: docRecord.cuit || '',
    phone: docRecord.phone || '',
    email: docRecord.email || '',
    notes: docRecord.notes || '',
    status: docRecord.status === 'inactivo' ? 'inactivo' : 'activo',
    createdAt: docRecord.createdAt,
    updatedAt: docRecord.updatedAt,
  };
}

export function sortExpenseEntitiesEs(entities: ExpenseEntity[]): ExpenseEntity[] {
  return [...entities].sort((a, b) =>
    a.name.localeCompare(b.name, 'es', { sensitivity: 'base' })
  );
}

export function mapComplejoDataToCourts(data: Record<string, any> | null | undefined): Court[] {
  if (!data || typeof data !== 'object') return [];
  const courtsArray = Array.isArray(data.courts)
    ? data.courts
    : Array.isArray(data.canchas)
    ? data.canchas
    : [];
  return courtsArray.map(
    (c: any, idx: number) => normalizeUnifiedCourt(c, idx) as unknown as Court
  );
}

export function mapComplejoDataToInventoryCategories(
  data: Record<string, any> | null | undefined
): string[] {
  if (!data || typeof data !== 'object') return [];
  return Array.isArray(data.inventoryCategories) ? [...data.inventoryCategories] : [];
}

export function mapComplejoDocToVenueProfile(
  id: string,
  data: Record<string, any>
): VenueProfileRecord {
  const { hours, weeklySchedule, openTime, closeTime, crossesMidnight, timeZone } =
    resolveUnifiedSchedule(data);
  const validReviewStatus: LegacyPhoneReviewStatus | undefined =
    data.legacyPhoneReviewStatus === 'confirmed_commercial' ||
    data.legacyPhoneReviewStatus === 'moved_to_personal_cleared' ||
    data.legacyPhoneReviewStatus === 'shared_explicit'
      ? data.legacyPhoneReviewStatus
      : undefined;

  return {
    id,
    name: data.name || data.company || '',
    company: data.company || data.name || '',
    phone: data.phone || '',
    email: data.email || '',
    address: data.address || '',
    country: typeof data.country === 'string' ? data.country : '',
    countryCode: typeof data.countryCode === 'string' ? data.countryCode : '',
    province: typeof data.province === 'string' ? data.province : '',
    locality:
      typeof data.locality === 'string' && data.locality.trim()
        ? data.locality
        : typeof data.city === 'string'
          ? data.city
          : '',
    city: typeof data.city === 'string' ? data.city : '',
    coordinates:
      data.coordinates && areValidCoordinates(data.coordinates)
        ? { lat: Number(data.coordinates.lat), lng: Number(data.coordinates.lng) }
        : null,
    ...(typeof data.locationSource === 'string' && data.locationSource.trim()
      ? { locationSource: data.locationSource.trim() }
      : {}),
    instagram: data.instagram || '',
    description: data.description || data.notes || '',
    alias: data.alias || '',
    ...(typeof data.ownerUid === 'string' && data.ownerUid.trim()
      ? { ownerUid: data.ownerUid.trim() }
      : {}),
    ownerName: data.ownerName || '',
    ownerPhone: data.ownerPhone || '',
    ownerEmail: data.ownerEmail || '',
    managerName: data.managerName || '',
    managerPhone: data.managerPhone || '',
    managerEmail: data.managerEmail || '',
    contactChannel: data.contactChannel || 'WhatsApp',
    hours,
    weeklySchedule,
    openTime,
    closeTime,
    crossesMidnight,
    timeZone,
    services: data.services || {},
    photos: Array.isArray(data.photos) ? data.photos : [],
    courts: Array.isArray(data.courts) ? (data.courts.map(normalizeUnifiedCourt) as unknown as Court[]) : [],
    ...(typeof data.onboardingSource === 'string' && data.onboardingSource.trim()
      ? { onboardingSource: data.onboardingSource.trim() }
      : {}),
    ...(validReviewStatus ? { legacyPhoneReviewStatus: validReviewStatus } : {}),
    ...(data.legacyPhoneReviewedAt !== undefined
      ? { legacyPhoneReviewedAt: data.legacyPhoneReviewedAt }
      : {}),
    ...(typeof data.legacyPhoneReviewedByUid === 'string' && data.legacyPhoneReviewedByUid.trim()
      ? { legacyPhoneReviewedByUid: data.legacyPhoneReviewedByUid.trim() }
      : {}),
  };
}
