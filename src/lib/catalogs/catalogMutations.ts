import { sharedEntityStore } from '../../shared/data';
import {
  DEFAULT_WEEKLY_HOURS,
  getComplexNowParts,
  normalizeComplexSchedule,
  resolveComplexTimeZone,
  resolveTemporalTimeZone,
} from '../../shared/temporal';
import { FIREBASE_ENVIRONMENT } from '../firebase';
import { reduceProductBatchesFifo, consumeProductBatchesFifo } from '../inventoryFifo';
import { getCourtPriceForDuration, sanitizePricesByDuration } from '../scheduleUtils';
import type {
  Court,
  ExpenseEntity,
  ExpenseEntityType,
  Product,
  ProductBatch,
  ProductCategory,
} from '../../types';
import {
  CatalogQueryError,
  type CatalogMutationAdapter,
  type CatalogRawRecord,
  type SaveExpenseEntityInput,
} from './catalogTypes';
import {
  DEFAULT_EXPENSE_RUBROS,
  assertValidCatalogComplexId,
  assertValidCatalogEntityId,
  isCatalogDocOwnedByComplex,
  mapRawDocToExpenseItem,
  normalizeCatalogText,
  normalizeRubroSlug,
} from './catalogValidation';
import {
  bumpCatalogsCacheEpoch,
  deleteCategoryFromCache,
  deleteProductFromCache,
  findCachedCatalogScopeForEntityId,
  getCachedCategoryById,
  getCachedComplejoDocSnapshot,
  getCachedExpenseEntities,
  getCachedExpenseItems,
  getCachedProductById,
  invalidateCatalogCache,
  isCategoriesScopeCompleteInMemory,
  isProductsScopeCompleteInMemory,
  markExpenseRubrosSeeded,
  patchCategoryInCache,
  patchComplejoDocInCache,
  patchProductStockInCache,
  syncCategoriesStreamSnapshot,
  upsertCategoryInCache,
  upsertProductInCache,
} from './catalogCache';
import {
  fetchExpenseEntities,
  fetchExpenseItems,
  resolveComplexTimeZoneWithCache,
} from './catalogQueries';

function fallbackGenerateId(prefix: string): string {
  const rand =
    typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID().slice(0, 8)
      : Math.random().toString(36).slice(2, 10);
  return `${prefix}_${Date.now()}_${rand}`;
}

const defaultMutationHours = DEFAULT_WEEKLY_HOURS.map((h) => ({ ...h }));

async function verifyOwnedProductOrThrow(params: {
  complexId: string;
  productId: string;
  adapter: CatalogMutationAdapter;
  requireExists?: boolean;
}): Promise<CatalogRawRecord | null> {
  const cached = getCachedProductById(params.complexId, params.productId, { allowStale: true });
  if (cached) {
    if (!isCatalogDocOwnedByComplex(cached, params.complexId)) {
      throw new CatalogQueryError(
        `Acceso bloqueado: el producto "${params.productId}" no pertenece al complejo "${params.complexId}".`,
        {
          code: 'cross-complex-blocked',
          operation: 'mutate_catalog',
          complexId: params.complexId,
        }
      );
    }
    return cached;
  }

  const remote = await params.adapter.fetchProductDoc(params.productId);
  if (!remote) {
    if (params.requireExists) {
      throw new CatalogQueryError('Producto no encontrado', {
        code: 'not-found',
        operation: 'mutate_catalog',
        complexId: params.complexId,
      });
    }
    return null;
  }

  if (!isCatalogDocOwnedByComplex(remote, params.complexId)) {
    throw new CatalogQueryError(
      `Acceso bloqueado: el producto "${params.productId}" pertenece a otro complejo y no a "${params.complexId}".`,
      {
        code: 'cross-complex-blocked',
        operation: 'mutate_catalog',
        complexId: params.complexId,
      }
    );
  }
  return remote;
}

async function verifyOwnedCategoryOrThrow(params: {
  complexId: string;
  categoryId: string;
  adapter: CatalogMutationAdapter;
}): Promise<CatalogRawRecord | null> {
  const cached = getCachedCategoryById(params.complexId, params.categoryId, { allowStale: true });
  if (cached) {
    if (!isCatalogDocOwnedByComplex(cached, params.complexId)) {
      throw new CatalogQueryError(
        `Acceso bloqueado: la categoría/entidad "${params.categoryId}" no pertenece al complejo "${params.complexId}".`,
        {
          code: 'cross-complex-blocked',
          operation: 'mutate_catalog',
          complexId: params.complexId,
        }
      );
    }
    return cached;
  }

  const remote = await params.adapter.fetchCategoryDoc(params.categoryId);
  if (!remote) return null;

  if (!isCatalogDocOwnedByComplex(remote, params.complexId)) {
    throw new CatalogQueryError(
      `Acceso bloqueado: la categoría/entidad "${params.categoryId}" pertenece a otro complejo y no a "${params.complexId}".`,
      {
        code: 'cross-complex-blocked',
        operation: 'mutate_catalog',
        complexId: params.complexId,
      }
    );
  }
  return remote;
}

export async function saveCourtWithAdapter(
  complexId: string,
  court: Partial<Court>,
  adapter: CatalogMutationAdapter
): Promise<string> {
  const targetId = assertValidCatalogComplexId(complexId, 'mutate_catalog');
  const courtId = court.id ? String(court.id) : `c_${Date.now()}`;

  const remoteDoc = await adapter.queryAdapter.fetchComplejoDoc(targetId);
  const existingData = remoteDoc ?? getCachedComplejoDocSnapshot(targetId)?.data ?? null;
  let existingCourts: any[] = [];
  if (existingData) {
    if (Array.isArray(existingData.courts)) {
      existingCourts = [...existingData.courts];
    } else if (Array.isArray(existingData.canchas)) {
      existingCourts = [...existingData.canchas];
    }
  }

  const normalizedBlockedCourts = Array.isArray((court as any).blockedCourts)
    ? (court as any).blockedCourts.map(String)
    : [];

  const cleanedPricesByDuration = sanitizePricesByDuration((court as any).pricesByDuration);
  const resolvedDefaultDuration =
    Number((court as any).defaultDurationMinutes ?? (court as any).defaultDuration) || 60;
  const resolvedHourPrice = cleanedPricesByDuration
    ? cleanedPricesByDuration[60] ??
      getCourtPriceForDuration(
        {
          defaultDurationMinutes: resolvedDefaultDuration,
          pricesByDuration: cleanedPricesByDuration,
        },
        60
      )
    : getCourtPriceForDuration(court, 60);

  const courtItem: Record<string, any> = {
    id: courtId,
    name: (court.name || 'Cancha').trim(),
    sport: court.sport || court.type || 'fútbol 5',
    type: court.sport || court.type || 'fútbol 5',
    surface: court.surface || 'sintético',
    price: Number(resolvedHourPrice || 0),
    price_per_hour: Number(resolvedHourPrice || 0),
    status: court.status === 'inactiva' ? 'inactiva' : 'activa',
    is_roofed: Boolean(court.is_roofed ?? (court as any).isCovered),
    isCovered: Boolean(court.is_roofed ?? (court as any).isCovered),
    blockedCourts: normalizedBlockedCourts,
    defaultDurationMinutes: resolvedDefaultDuration,
    ...(cleanedPricesByDuration ? { pricesByDuration: cleanedPricesByDuration } : {}),
  };

  const idx = existingCourts.findIndex((c) => String(c.id) === String(courtId));
  if (idx >= 0) {
    const mergedCourt = { ...existingCourts[idx], ...courtItem };
    if (!cleanedPricesByDuration) {
      delete mergedCourt.pricesByDuration;
    }
    existingCourts[idx] = mergedCourt;
  } else {
    existingCourts.push(courtItem);
  }

  existingCourts = existingCourts.map((otherCourt) => {
    const otherId = String(otherCourt.id);
    if (otherId === String(courtId)) return otherCourt;

    let otherBlocked: string[] = Array.isArray(otherCourt.blockedCourts)
      ? otherCourt.blockedCourts.map(String)
      : [];

    if (normalizedBlockedCourts.includes(otherId)) {
      if (!otherBlocked.includes(String(courtId))) {
        otherBlocked = [...otherBlocked, String(courtId)];
      }
    } else {
      otherBlocked = otherBlocked.filter((id) => id !== String(courtId));
    }

    return {
      ...otherCourt,
      blockedCourts: otherBlocked,
    };
  });

  const nowIso = new Date().toISOString();
  bumpCatalogsCacheEpoch(targetId, ['complejos']);
  await adapter.setComplejoMerge(targetId, {
    courts: existingCourts,
    updatedAt: nowIso,
  });

  patchComplejoDocInCache(targetId, {
    ...(existingData ?? {}),
    courts: existingCourts,
    updatedAt: nowIso,
  });
  return courtId;
}

export async function deleteCourtWithAdapter(
  courtId: string | number,
  complexId: string | undefined,
  adapter: CatalogMutationAdapter
): Promise<void> {
  const targetId = String(complexId || '').trim();
  if (!targetId) return;
  const strId = String(courtId);
  const remoteDoc = await adapter.queryAdapter.fetchComplejoDoc(targetId);
  if (!remoteDoc) return;

  let existingCourts = Array.isArray(remoteDoc.courts)
    ? [...remoteDoc.courts]
    : Array.isArray(remoteDoc.canchas)
    ? [...remoteDoc.canchas]
    : [];
  existingCourts = existingCourts
    .filter((c) => String(c.id) !== strId)
    .map((c) => ({
      ...c,
      blockedCourts: Array.isArray(c.blockedCourts)
        ? c.blockedCourts.filter((bId: any) => String(bId) !== strId)
        : [],
    }));

  const nowIso = new Date().toISOString();
  bumpCatalogsCacheEpoch(targetId, ['complejos']);
  await adapter.setComplejoMerge(targetId, {
    courts: existingCourts,
    updatedAt: nowIso,
  });

  patchComplejoDocInCache(targetId, {
    ...remoteDoc,
    courts: existingCourts,
    updatedAt: nowIso,
  });
}

export interface SaveVenueProfileOptions {
  scope?: 'photos' | 'hours' | 'info' | 'manager' | 'owner_identity' | 'full';
  isOwner?: boolean;
  confirmCommercialPhone?: boolean;
  environment?: 'staging' | 'production';
}

function isFieldDeleteSentinel(val: unknown): boolean {
  if (!val || typeof val !== 'object') return false;
  const candidate = val as Record<string, any>;
  return (
    candidate._methodName === 'deleteField' ||
    candidate.__fieldOp === 'delete' ||
    (typeof candidate.isEqual === 'function' &&
      typeof candidate.constructor?.name === 'string' &&
      candidate.constructor.name.toLowerCase().includes('deletefield'))
  );
}

export async function saveVenueProfileWithAdapter(
  complexId: string,
  profile: Record<string, any>,
  adapter: CatalogMutationAdapter,
  options?: SaveVenueProfileOptions
): Promise<void> {
  const targetId = assertValidCatalogComplexId(complexId, 'mutate_catalog');
  const isStagingEnv = (options?.environment ?? adapter.environment ?? FIREBASE_ENVIRONMENT) === 'staging';
  const nowIso = new Date().toISOString();
  const payload: Record<string, any> = {
    updatedAt: nowIso,
  };
  const privateOwnerPayload: Record<string, any> = {};
  const cachePatch: Record<string, any> = {
    updatedAt: nowIso,
  };
  const deleteFields: string[] = [];

  const hasOwn = (key: string): boolean =>
    Boolean(profile && Object.prototype.hasOwnProperty.call(profile, key) && profile[key] !== undefined);

  const scope = options?.scope;

  // Schedule fields (only when saving hours or explicitly provided in full/hours)
  const shouldIncludeSchedule =
    scope === 'hours' || (scope !== 'photos' && scope !== 'manager' && scope !== 'owner_identity' && scope !== 'info' && (hasOwn('hours') || hasOwn('timeZone')));
  if (shouldIncludeSchedule) {
    const rawHours =
      Array.isArray(profile.hours) && profile.hours.length > 0
        ? profile.hours
        : defaultMutationHours;
    const resolvedTimeZone = resolveComplexTimeZone(profile.timeZone);
    const normalizedSchedule = normalizeComplexSchedule({
      hours: rawHours,
      timeZone: resolvedTimeZone,
    });
    Object.assign(payload, {
      hours: normalizedSchedule.hours,
      weeklySchedule: normalizedSchedule.weeklySchedule,
      openTime: normalizedSchedule.openTime,
      closeTime: normalizedSchedule.closeTime,
      crossesMidnight: normalizedSchedule.crossesMidnight,
      timeZone: normalizedSchedule.timeZone,
      hoursUpdatedAt: nowIso,
    });
    Object.assign(cachePatch, {
      hours: normalizedSchedule.hours,
      weeklySchedule: normalizedSchedule.weeklySchedule,
      openTime: normalizedSchedule.openTime,
      closeTime: normalizedSchedule.closeTime,
      crossesMidnight: normalizedSchedule.crossesMidnight,
      timeZone: normalizedSchedule.timeZone,
      hoursUpdatedAt: nowIso,
    });
  }

  // Photos (only when saving photos or explicitly provided outside unrelated scopes)
  if (
    scope === 'photos' ||
    (scope !== 'hours' && scope !== 'manager' && scope !== 'owner_identity' && scope !== 'info' && hasOwn('photos'))
  ) {
    const cleanPhotos = Array.isArray(profile.photos) ? profile.photos : [];
    payload.photos = cleanPhotos;
    cachePatch.photos = cleanPhotos;
  }

  // Institutional complex info fields (never includes ownerPhone or managerPhone automatically)
  if (scope === 'info' || !scope || scope === 'full') {
    if (hasOwn('name')) {
      payload.name = profile.name || '';
      cachePatch.name = payload.name;
    }
    if (hasOwn('company') || hasOwn('name')) {
      payload.company = profile.name || profile.company || '';
      cachePatch.company = payload.company;
    }
    if (hasOwn('email')) {
      payload.email = profile.email || '';
      cachePatch.email = payload.email;
    }
    if (hasOwn('address')) {
      payload.address = profile.address || '';
      cachePatch.address = payload.address;
    }
    if (hasOwn('instagram')) {
      payload.instagram = profile.instagram || '';
      cachePatch.instagram = payload.instagram;
    }
    if (hasOwn('description')) {
      payload.description = profile.description || '';
      cachePatch.description = payload.description;
    }
    if (hasOwn('alias')) {
      payload.alias = profile.alias || '';
      cachePatch.alias = payload.alias;
    }
    if (hasOwn('services')) {
      payload.services = profile.services || {};
      cachePatch.services = payload.services;
    }
    if (typeof profile.city === 'string') {
      payload.city = profile.city;
      cachePatch.city = profile.city;
    }
    if (typeof profile.locality === 'string') {
      payload.locality = profile.locality;
      cachePatch.locality = profile.locality;
    }
    if (typeof profile.province === 'string') {
      payload.province = profile.province;
      cachePatch.province = profile.province;
    }
    if (typeof profile.country === 'string') {
      payload.country = profile.country;
      cachePatch.country = profile.country;
    }
    if (typeof profile.countryCode === 'string') {
      payload.countryCode = profile.countryCode;
      cachePatch.countryCode = profile.countryCode;
    }
    if (
      profile.coordinates &&
      typeof profile.coordinates.lat === 'number' &&
      typeof profile.coordinates.lng === 'number'
    ) {
      payload.coordinates = { lat: profile.coordinates.lat, lng: profile.coordinates.lng };
      cachePatch.coordinates = payload.coordinates;
    }
    if (profile.locationSource) {
      payload.locationSource = profile.locationSource;
      cachePatch.locationSource = profile.locationSource;
    }

    if (hasOwn('phone')) {
      if (isFieldDeleteSentinel(profile.phone)) {
        payload.phone = profile.phone;
        deleteFields.push('phone');
      } else {
        const cleanPhone = typeof profile.phone === 'string' ? profile.phone.trim() : '';
        if (cleanPhone === '') {
          if (adapter.deleteField) {
            payload.phone = adapter.deleteField();
            deleteFields.push('phone');
          } else {
            payload.phone = '';
            cachePatch.phone = '';
          }
        } else {
          payload.phone = cleanPhone;
          cachePatch.phone = cleanPhone;
          if (scope === 'info' && options?.isOwner && options?.confirmCommercialPhone) {
            const authUid = adapter.getCurrentAuthUid?.() || null;
            if (isStagingEnv) {
              privateOwnerPayload.legacyPhoneReviewStatus = 'confirmed_commercial';
              privateOwnerPayload.legacyPhoneReviewedAt = adapter.serverTimestamp();
              if (authUid) {
                privateOwnerPayload.legacyPhoneReviewedByUid = authUid;
              }
            } else {
              payload.legacyPhoneReviewStatus = 'confirmed_commercial';
              payload.legacyPhoneReviewedAt = adapter.serverTimestamp();
              cachePatch.legacyPhoneReviewStatus = 'confirmed_commercial';
              cachePatch.legacyPhoneReviewedAt = nowIso;
              if (authUid) {
                payload.legacyPhoneReviewedByUid = authUid;
                cachePatch.legacyPhoneReviewedByUid = authUid;
              }
            }
          }
        }
      }
    }
  }

  // Owner identity display fields (ownerName / ownerEmail only; NEVER writes ownerPhone back; in Staging isolated to private/owner)
  if (scope === 'owner_identity' || ((!scope || scope === 'full') && (hasOwn('ownerName') || hasOwn('ownerEmail')))) {
    const ownerTarget = isStagingEnv ? privateOwnerPayload : payload;
    if (hasOwn('ownerName')) {
      ownerTarget.ownerName = profile.ownerName || '';
      if (!isStagingEnv) cachePatch.ownerName = ownerTarget.ownerName;
    }
    if (hasOwn('ownerEmail')) {
      ownerTarget.ownerEmail = profile.ownerEmail || '';
      if (!isStagingEnv) cachePatch.ownerEmail = ownerTarget.ownerEmail;
    }
  }

  // Explicit deletion sentinel for ownerPhone only (never writes or clears via empty string)
  if (hasOwn('ownerPhone') && isFieldDeleteSentinel(profile.ownerPhone)) {
    payload.ownerPhone = profile.ownerPhone;
    deleteFields.push('ownerPhone');
  }

  // Manager fields (in Staging never written to shared complejos/{id})
  if (scope === 'manager' || ((!scope || scope === 'full') && (hasOwn('managerName') || hasOwn('managerPhone') || hasOwn('managerEmail')))) {
    const managerTarget = isStagingEnv ? privateOwnerPayload : payload;
    if (hasOwn('managerName')) {
      managerTarget.managerName = profile.managerName || '';
      if (!isStagingEnv) cachePatch.managerName = managerTarget.managerName;
    }
    if (hasOwn('managerPhone')) {
      if (isFieldDeleteSentinel(profile.managerPhone)) {
        managerTarget.managerPhone = profile.managerPhone;
        if (!isStagingEnv) deleteFields.push('managerPhone');
      } else {
        managerTarget.managerPhone = typeof profile.managerPhone === 'string' ? profile.managerPhone.trim() : '';
        if (!isStagingEnv) cachePatch.managerPhone = managerTarget.managerPhone;
      }
    }
    if (hasOwn('managerEmail')) {
      managerTarget.managerEmail = profile.managerEmail || '';
      if (!isStagingEnv) cachePatch.managerEmail = managerTarget.managerEmail;
    }
  }

  bumpCatalogsCacheEpoch(targetId, ['complejos']);
  if (Object.keys(payload).length > 1 || Object.keys(privateOwnerPayload).length === 0) {
    await adapter.setComplejoMerge(targetId, payload);
  }
  if (isStagingEnv && Object.keys(privateOwnerPayload).length > 0 && adapter.setComplexPrivateOwnerMerge) {
    const authUid = adapter.getCurrentAuthUid?.() || null;
    await adapter.setComplexPrivateOwnerMerge(targetId, {
      complexId: targetId,
      ...(authUid ? { ownerUid: authUid } : {}),
      ...privateOwnerPayload,
      updatedAt: adapter.serverTimestamp(),
    });
  }
  patchComplejoDocInCache(targetId, cachePatch, { deleteFields });
}

export async function saveInventoryCategoriesWithAdapter(
  complexId: string,
  categories: string[],
  adapter: CatalogMutationAdapter
): Promise<void> {
  const targetId = assertValidCatalogComplexId(complexId, 'mutate_catalog');
  const cleanCategories = Array.isArray(categories) ? [...categories] : [];
  bumpCatalogsCacheEpoch(targetId, ['complejos']);
  await adapter.updateComplejoFields(targetId, {
    inventoryCategories: cleanCategories,
  });
  patchComplejoDocInCache(targetId, {
    inventoryCategories: cleanCategories,
  });
}

export async function seedDefaultExpenseCategoriesWithAdapter(
  complexId: string,
  adapter: CatalogMutationAdapter
): Promise<ProductCategory[]> {
  const targetId = String(complexId || '').trim();
  if (!targetId) return [];

  const nowIso = new Date().toISOString();
  const entries: Array<{ id: string; payload: Record<string, any> }> = [];
  const defaults: ProductCategory[] = [];

  for (const rubro of DEFAULT_EXPENSE_RUBROS) {
    const rubroSlug = normalizeRubroSlug(rubro);
    const catId = `exp_rubro_${targetId}_${rubroSlug}`;
    entries.push({
      id: catId,
      payload: {
        complexId: targetId,
        name: rubro,
        description: `Rubro de egresos: ${rubro}`,
        catalogType: 'expense',
        status: 'activo',
        createdAt: adapter.serverTimestamp(),
        updatedAt: adapter.serverTimestamp(),
      },
    });
    defaults.push({
      id: catId,
      complexId: targetId,
      name: rubro,
      description: '',
      catalogType: 'expense',
      status: 'activo',
    });
  }

  bumpCatalogsCacheEpoch(targetId, ['categories']);
  await adapter.commitDefaultExpenseCategoriesBatch({
    complexId: targetId,
    entries,
    counterPayload: {
      expenseCategoriesInitialized: true,
      complexId: targetId,
      updatedAt: adapter.serverTimestamp(),
    },
  });

  markExpenseRubrosSeeded(targetId, adapter.getCurrentAuthUid?.() ?? null);
  for (const item of defaults) {
    upsertCategoryInCache(targetId, {
      ...item,
      createdAt: nowIso,
      updatedAt: nowIso,
    });
  }
  return defaults;
}

export async function saveExpenseCategoryWithAdapter(
  complexId: string,
  category: {
    id?: string;
    name: string;
    oldName?: string;
    status?: 'activo' | 'inactivo';
    description?: string;
  },
  adapter: CatalogMutationAdapter
): Promise<string> {
  const targetId = assertValidCatalogComplexId(complexId, 'mutate_catalog');
  const newName = category.name.trim();
  const providedId = category.id?.trim();
  if (providedId) {
    await verifyOwnedCategoryOrThrow({
      complexId: targetId,
      categoryId: providedId,
      adapter,
    });
  }

  const catId =
    providedId ||
    (adapter.generateId
      ? adapter.generateId('exp_rubro')
      : fallbackGenerateId('exp_rubro'));

  const nowIso = new Date().toISOString();
  bumpCatalogsCacheEpoch(targetId, ['categories']);
  await adapter.setCategoryDocMerge(catId, {
    complexId: targetId,
    name: newName,
    description: category.description || '',
    catalogType: 'expense',
    status: category.status || 'activo',
    updatedAt: adapter.serverTimestamp(),
    createdAt: adapter.serverTimestamp(),
  });

  try {
    await adapter.setComplexCounterMerge(targetId, {
      expenseCategoriesInitialized: true,
      complexId: targetId,
    });
  } catch {}
  markExpenseRubrosSeeded(targetId, adapter.getCurrentAuthUid?.() ?? null);

  upsertCategoryInCache(targetId, {
    id: catId,
    complexId: targetId,
    name: newName,
    description: category.description || '',
    catalogType: 'expense',
    status: category.status || 'activo',
    updatedAt: nowIso,
  });

  const previousName = category.oldName?.trim();
  if (previousName && previousName !== newName && adapter.cascadeRenameExpenseCategoryItems) {
    try {
      const updatedItemIds = await adapter.cascadeRenameExpenseCategoryItems({
        complexId: targetId,
        categoryId: catId,
        previousName,
        newName,
      });
      if (updatedItemIds.length > 0) {
        for (const itemId of updatedItemIds) {
          patchProductStockInCache(targetId, itemId, {
            categoryId: newName,
            categoryName: newName,
          });
        }
      }
    } catch (migErr) {
      console.warn('[Firestore] Error migrando conceptos asociados al renombrar categoría:', migErr);
    }
  }

  return catId;
}

export async function deleteExpenseCategoryWithAdapter(
  categoryId: string,
  complexId: string,
  _hardDelete: boolean,
  adapter: CatalogMutationAdapter
): Promise<{ deleted: boolean; status: 'deleted' | 'inactivo' }> {
  const targetId = assertValidCatalogComplexId(complexId, 'mutate_catalog');
  const cleanCatId = assertValidCatalogEntityId(categoryId, 'mutate_catalog', targetId);

  await verifyOwnedCategoryOrThrow({
    complexId: targetId,
    categoryId: cleanCatId,
    adapter,
  });

  markExpenseRubrosSeeded(targetId, adapter.getCurrentAuthUid?.() ?? null);
  try {
    adapter
      .setComplexCounterMerge(targetId, {
        expenseCategoriesInitialized: true,
        complexId: targetId,
      })
      .catch(() => {});
  } catch {}

  bumpCatalogsCacheEpoch(targetId, ['categories']);
  try {
    await adapter.deleteCategoryDoc(cleanCatId);
    deleteCategoryFromCache(targetId, cleanCatId);
    return { deleted: true, status: 'deleted' };
  } catch (err: any) {
    if (err instanceof CatalogQueryError && err.code === 'cross-complex-blocked') {
      throw err;
    }
    console.warn('[Firestore] Error eliminando rubro directamente, aplicando baja lógica:', err);
    await adapter.updateCategoryFields(cleanCatId, {
      status: 'inactivo',
      updatedAt: adapter.serverTimestamp(),
    });
    patchCategoryInCache(targetId, cleanCatId, {
      status: 'inactivo',
      updatedAt: new Date().toISOString(),
    });
    return { deleted: true, status: 'inactivo' };
  }
}

export async function toggleExpenseCategoryStatusWithAdapter(
  categoryId: string,
  status: 'activo' | 'inactivo',
  adapter: CatalogMutationAdapter,
  complexId?: string
): Promise<void> {
  const cleanCatId = assertValidCatalogEntityId(categoryId, 'mutate_catalog', complexId);
  let targetComplexId = complexId ? String(complexId).trim() : null;
  if (targetComplexId) {
    await verifyOwnedCategoryOrThrow({
      complexId: targetComplexId,
      categoryId: cleanCatId,
      adapter,
    });
  } else {
    targetComplexId = findCachedCatalogScopeForEntityId('categories', cleanCatId);
    if (!targetComplexId) {
      const remote = await adapter.fetchCategoryDoc(cleanCatId);
      if (remote && remote.complexId) {
        targetComplexId = String(remote.complexId).trim();
      }
    }
  }

  if (targetComplexId) {
    bumpCatalogsCacheEpoch(targetComplexId, ['categories']);
  }
  await adapter.updateCategoryFields(cleanCatId, {
    status,
    updatedAt: adapter.serverTimestamp(),
  });
  if (targetComplexId) {
    patchCategoryInCache(targetComplexId, cleanCatId, {
      status,
      updatedAt: new Date().toISOString(),
    });
  }
}

export async function saveExpenseItemWithAdapter(
  complexId: string,
  item: {
    id?: string;
    name: string;
    categoryId: string;
    categoryName?: string;
    price: number;
    status?: 'activo' | 'inactivo';
    isSupplier?: boolean;
  },
  adapter: CatalogMutationAdapter
): Promise<string> {
  const targetId = assertValidCatalogComplexId(complexId, 'mutate_catalog');
  const providedId = item.id?.trim();
  if (providedId) {
    await verifyOwnedProductOrThrow({
      complexId: targetId,
      productId: providedId,
      adapter,
    });
  }

  const itemId =
    providedId ||
    (adapter.generateId
      ? adapter.generateId('exp_item')
      : fallbackGenerateId('exp_item'));

  const cleanCategory = item.categoryId.trim();
  const cleanCategoryName = (item.categoryName || cleanCategory).trim();
  const cleanName = item.name.trim();
  const numericPrice = Number(item.price || 0);
  const nowIso = new Date().toISOString();

  bumpCatalogsCacheEpoch(targetId, ['products']);
  await adapter.setProductDocMerge(itemId, {
    complexId: targetId,
    name: cleanName,
    categoryId: cleanCategory,
    categoryName: cleanCategoryName,
    price: numericPrice,
    salePrice: numericPrice,
    purchasePrice: numericPrice,
    stock: 0,
    catalogType: 'expense',
    status: item.status || 'activo',
    isSupplier: Boolean(item.isSupplier),
    updatedAt: adapter.serverTimestamp(),
    createdAt: adapter.serverTimestamp(),
  });

  upsertProductInCache(targetId, {
    id: itemId,
    complexId: targetId,
    name: cleanName,
    categoryId: cleanCategory,
    categoryName: cleanCategoryName,
    price: numericPrice,
    salePrice: numericPrice,
    purchasePrice: numericPrice,
    stock: 0,
    catalogType: 'expense',
    status: item.status || 'activo',
    isSupplier: Boolean(item.isSupplier),
    updatedAt: nowIso,
  });

  return itemId;
}

export async function deleteExpenseItemWithAdapter(
  itemId: string,
  complexId: string,
  _hardDelete: boolean,
  adapter: CatalogMutationAdapter
): Promise<{ deleted: boolean; status: 'deleted' | 'inactivo' }> {
  const targetId = assertValidCatalogComplexId(complexId, 'mutate_catalog');
  const cleanItemId = assertValidCatalogEntityId(itemId, 'mutate_catalog', targetId);

  await verifyOwnedProductOrThrow({
    complexId: targetId,
    productId: cleanItemId,
    adapter,
  });

  bumpCatalogsCacheEpoch(targetId, ['products']);
  try {
    await adapter.deleteProductDoc(cleanItemId);
    deleteProductFromCache(targetId, cleanItemId);
    return { deleted: true, status: 'deleted' };
  } catch (err: any) {
    if (err instanceof CatalogQueryError && err.code === 'cross-complex-blocked') {
      throw err;
    }
    console.warn('[Firestore] Error eliminando concepto directamente, aplicando baja lógica:', err);
    await adapter.updateProductFields(cleanItemId, {
      status: 'inactivo',
      updatedAt: adapter.serverTimestamp(),
    });
    patchProductStockInCache(targetId, cleanItemId, {
      status: 'inactivo',
    });
    return { deleted: true, status: 'inactivo' };
  }
}

export async function toggleExpenseItemStatusWithAdapter(
  itemId: string,
  status: 'activo' | 'inactivo',
  adapter: CatalogMutationAdapter,
  complexId?: string
): Promise<void> {
  const cleanItemId = assertValidCatalogEntityId(itemId, 'mutate_catalog', complexId);
  let targetComplexId = complexId ? String(complexId).trim() : null;
  if (targetComplexId) {
    await verifyOwnedProductOrThrow({
      complexId: targetComplexId,
      productId: cleanItemId,
      adapter,
    });
  } else {
    targetComplexId = findCachedCatalogScopeForEntityId('products', cleanItemId);
    if (!targetComplexId) {
      const remote = await adapter.fetchProductDoc(cleanItemId);
      if (remote && remote.complexId) {
        targetComplexId = String(remote.complexId).trim();
      }
    }
  }

  if (targetComplexId) {
    bumpCatalogsCacheEpoch(targetComplexId, ['products']);
  }
  await adapter.updateProductFields(cleanItemId, {
    status,
    updatedAt: adapter.serverTimestamp(),
  });
  if (targetComplexId) {
    patchProductStockInCache(targetComplexId, cleanItemId, { status });
  }
}

export async function saveExpenseEntityWithAdapter(
  complexId: string,
  entity: SaveExpenseEntityInput,
  adapter: CatalogMutationAdapter
): Promise<ExpenseEntity> {
  const targetId = assertValidCatalogComplexId(complexId, 'mutate_catalog');
  const cleanName = (entity.name || '').trim();
  if (!cleanName) {
    throw new Error('El nombre de la entidad es obligatorio.');
  }
  if (entity.id) {
    await verifyOwnedCategoryOrThrow({
      complexId: targetId,
      categoryId: String(entity.id).trim(),
      adapter,
    });
  }

  const normalizedName = normalizeCatalogText(cleanName);
  const cleanCuit = (entity.cuit || '').replace(/\D/g, '');

  // Chequeo de duplicados: cache-first cuando el alcance está completo/vivo, sino consulta acotada con InFlightCoordinator
  let existingEntities: ExpenseEntity[];
  if (isCategoriesScopeCompleteInMemory(targetId, 'entity')) {
    existingEntities = getCachedExpenseEntities(targetId);
  } else {
    const res = await fetchExpenseEntities({
      complexId: targetId,
      adapter: adapter.queryAdapter,
    });
    existingEntities = res.entities;
  }

  for (const existing of existingEntities) {
    if (entity.id && existing.id === entity.id) continue;
    if (existing.name && normalizeCatalogText(existing.name) === normalizedName) {
      throw new Error(`Ya existe una entidad registrada con el nombre "${cleanName}".`);
    }
    if (cleanCuit.length >= 8 && existing.cuit) {
      const existingCuit = String(existing.cuit).replace(/\D/g, '');
      if (existingCuit === cleanCuit) {
        throw new Error(
          `Ya existe una entidad ("${existing.name}") con el mismo CUIT/CUIL (${entity.cuit}).`
        );
      }
    }
  }

  const isNew = !entity.id;
  const entityId =
    entity.id ||
    (adapter.generateId ? adapter.generateId('ent') : fallbackGenerateId('ent'));
  const nowIso = new Date().toISOString();

  const firestorePayload: Record<string, any> = {
    complexId: targetId,
    catalogType: 'entity',
    name: cleanName,
    type: entity.type,
    location: entity.location?.trim() || '',
    cuit: entity.cuit?.trim() || '',
    phone: entity.phone?.trim() || '',
    email: entity.email?.trim() || '',
    notes: entity.notes?.trim() || '',
    status: entity.status || 'activo',
    updatedAt: adapter.serverTimestamp(),
  };

  if (isNew) {
    firestorePayload.createdAt = adapter.serverTimestamp();
  }

  bumpCatalogsCacheEpoch(targetId, ['categories']);
  await adapter.setCategoryDocMerge(entityId, firestorePayload);

  const saved: ExpenseEntity = {
    id: entityId,
    complexId: targetId,
    name: cleanName,
    type: entity.type,
    location: firestorePayload.location,
    cuit: firestorePayload.cuit,
    phone: firestorePayload.phone,
    email: firestorePayload.email,
    notes: firestorePayload.notes,
    status: firestorePayload.status as 'activo' | 'inactivo',
    createdAt: isNew ? nowIso : entity.createdAt,
    updatedAt: nowIso,
  };

  upsertCategoryInCache(targetId, {
    ...saved,
    catalogType: 'entity',
  });

  return saved;
}

export async function toggleExpenseEntityStatusWithAdapter(
  entityId: string,
  currentStatus: 'activo' | 'inactivo',
  adapter: CatalogMutationAdapter,
  complexId?: string
): Promise<'activo' | 'inactivo'> {
  const cleanEntityId = assertValidCatalogEntityId(entityId, 'mutate_catalog', complexId);
  let targetComplexId = complexId ? String(complexId).trim() : null;
  if (targetComplexId) {
    await verifyOwnedCategoryOrThrow({
      complexId: targetComplexId,
      categoryId: cleanEntityId,
      adapter,
    });
  } else {
    targetComplexId = findCachedCatalogScopeForEntityId('categories', cleanEntityId);
    if (!targetComplexId) {
      const remote = await adapter.fetchCategoryDoc(cleanEntityId);
      if (remote && remote.complexId) {
        targetComplexId = String(remote.complexId).trim();
      }
    }
  }

  const nextStatus: 'activo' | 'inactivo' = currentStatus === 'activo' ? 'inactivo' : 'activo';
  if (targetComplexId) {
    bumpCatalogsCacheEpoch(targetComplexId, ['categories']);
  }
  await adapter.updateCategoryFields(cleanEntityId, {
    status: nextStatus,
    updatedAt: adapter.serverTimestamp(),
  });
  if (targetComplexId) {
    patchCategoryInCache(targetComplexId, cleanEntityId, {
      status: nextStatus,
      updatedAt: new Date().toISOString(),
    });
  }
  return nextStatus;
}

export async function deleteExpenseEntityWithAdapter(
  entityId: string,
  adapter: CatalogMutationAdapter,
  complexId?: string
): Promise<void> {
  const cleanEntityId = assertValidCatalogEntityId(entityId, 'mutate_catalog', complexId);
  let targetComplexId = complexId ? String(complexId).trim() : null;
  if (targetComplexId) {
    await verifyOwnedCategoryOrThrow({
      complexId: targetComplexId,
      categoryId: cleanEntityId,
      adapter,
    });
  } else {
    targetComplexId = findCachedCatalogScopeForEntityId('categories', cleanEntityId);
    if (!targetComplexId) {
      const remote = await adapter.fetchCategoryDoc(cleanEntityId);
      if (remote && remote.complexId) {
        targetComplexId = String(remote.complexId).trim();
      }
    }
  }

  if (targetComplexId) {
    bumpCatalogsCacheEpoch(targetComplexId, ['categories']);
  }
  await adapter.deleteCategoryDoc(cleanEntityId);
  if (targetComplexId) {
    deleteCategoryFromCache(targetComplexId, cleanEntityId);
  }
}

export async function saveSupplierConceptWithAdapter(
  complexId: string,
  supplier: {
    name: string;
    categoryName?: string;
    price?: number;
  },
  adapter: CatalogMutationAdapter
): Promise<Product> {
  const targetId = assertValidCatalogComplexId(complexId, 'mutate_catalog');
  const cleanName = supplier.name.trim();
  const categoryName = (supplier.categoryName || 'Proveedores').trim();
  const normNew = normalizeCatalogText(cleanName);

  let expenseItems: Product[];
  if (isProductsScopeCompleteInMemory(targetId, 'expense')) {
    expenseItems = getCachedExpenseItems(targetId);
  } else {
    const res = await fetchExpenseItems({
      complexId: targetId,
      adapter: adapter.queryAdapter,
    });
    expenseItems = res.products;
  }

  const existing = expenseItems.find((it) => normalizeCatalogText(it.name) === normNew);
  if (existing) {
    return existing;
  }

  const catSlug = normalizeRubroSlug(categoryName);
  const catId = `exp_cat_${targetId}_${catSlug}`;
  const nowIso = new Date().toISOString();

  bumpCatalogsCacheEpoch(targetId, ['categories', 'products']);
  await adapter.setCategoryDocMerge(catId, {
    complexId: targetId,
    name: categoryName,
    catalogType: 'expense',
    status: 'activo',
    updatedAt: adapter.serverTimestamp(),
  });
  upsertCategoryInCache(targetId, {
    id: catId,
    complexId: targetId,
    name: categoryName,
    catalogType: 'expense',
    status: 'activo',
    updatedAt: nowIso,
  });

  const itemId = adapter.generateId
    ? adapter.generateId('exp_supplier')
    : fallbackGenerateId('exp_supplier');
  const price = Number(supplier.price || 0);
  const newProduct: Product = {
    id: itemId,
    complexId: targetId,
    name: cleanName,
    categoryId: categoryName,
    categoryName,
    purchasePrice: price,
    salePrice: price,
    stock: 0,
    status: 'activo',
    catalogType: 'expense',
  };

  await adapter.setProductDoc(itemId, {
    complexId: targetId,
    name: cleanName,
    categoryId: categoryName,
    categoryName,
    price,
    purchasePrice: price,
    salePrice: price,
    stock: 0,
    catalogType: 'expense',
    status: 'activo',
    isSupplier: true,
    createdAt: adapter.serverTimestamp(),
    updatedAt: adapter.serverTimestamp(),
  });

  upsertProductInCache(targetId, {
    ...newProduct,
    price,
    isSupplier: true,
    createdAt: nowIso,
    updatedAt: nowIso,
  });

  return newProduct;
}

export async function saveProductWithAdapter(
  complexId: string,
  product: Partial<Product>,
  adapter: CatalogMutationAdapter
): Promise<string> {
  const targetId = assertValidCatalogComplexId(complexId, 'mutate_catalog');
  const isNew = !product.id;
  const prodId = product.id ? String(product.id).trim() : `prod_${Date.now()}`;

  let existingData: CatalogRawRecord | null = null;
  if (!isNew) {
    existingData = await adapter.fetchProductDoc(prodId);
    if (existingData && !isCatalogDocOwnedByComplex(existingData, targetId)) {
      throw new CatalogQueryError(
        `Acceso bloqueado: el producto "${prodId}" pertenece a otro complejo y no a "${targetId}".`,
        {
          code: 'cross-complex-blocked',
          operation: 'mutate_catalog',
          complexId: targetId,
        }
      );
    }
  }

  const newStock = Number(
    product.stock !== undefined ? product.stock : existingData?.stock || 0
  );
  const oldStock = existingData ? Number(existingData.stock || 0) : 0;
  const delta = newStock - oldStock;

  let resolvedComplexTz: string | null = null;
  const getComplexTz = async (): Promise<string> => {
    if (!resolvedComplexTz) {
      resolvedComplexTz = adapter.fetchComplexTimeZone
        ? await adapter.fetchComplexTimeZone(targetId)
        : await resolveComplexTimeZoneWithCache(targetId, { adapter: adapter.queryAdapter });
    }
    return resolvedComplexTz;
  };

  let batches: ProductBatch[] = Array.isArray(product.batches)
    ? [...product.batches]
    : existingData && Array.isArray(existingData.batches)
    ? [...existingData.batches]
    : [];

  if (isNew && newStock > 0 && batches.length === 0) {
    batches.push({
      id: adapter.generateId ? adapter.generateId('batch') : fallbackGenerateId('batch'),
      quantity: newStock,
      initialQuantity: newStock,
      unitCost: Number(product.purchasePrice || 0),
      purchasePlace: 'Inventario inicial',
      createdAt: new Date().toISOString(),
    });
  } else if (!isNew && delta !== 0 && !product.batches) {
    if (batches.length === 0 && oldStock > 0) {
      batches.push({
        id: `batch_compat_${prodId.slice(0, 8)}`,
        quantity: oldStock,
        initialQuantity: oldStock,
        unitCost: Number(existingData?.purchasePrice || product.purchasePrice || 0),
        purchasePlace: 'Inventario inicial',
        createdAt: existingData?.createdAt || new Date().toISOString(),
      });
    }

    if (delta > 0) {
      batches.push({
        id: adapter.generateId ? adapter.generateId('batch') : fallbackGenerateId('batch'),
        quantity: delta,
        initialQuantity: delta,
        unitCost: Number(product.purchasePrice || existingData?.purchasePrice || 0),
        purchasePlace: 'Ajuste manual',
        createdAt: new Date().toISOString(),
      });
    } else {
      const complexTz = await getComplexTz();
      batches = reduceProductBatchesFifo(batches, Math.abs(delta), complexTz);
    }
  }

  const nowIso = new Date().toISOString();
  const cleanName = (product.name || existingData?.name || '').trim();
  const cleanCatId = (product.categoryId || existingData?.categoryId || '').trim();
  const cleanCatName = (
    product.categoryName ||
    product.categoryId ||
    existingData?.categoryId ||
    ''
  ).trim();
  const purchasePrice = Number(
    product.purchasePrice !== undefined
      ? product.purchasePrice
      : existingData?.purchasePrice || 0
  );
  const salePrice = Number(
    product.salePrice !== undefined ? product.salePrice : existingData?.salePrice || 0
  );
  const status = product.status || existingData?.status || 'activo';
  const catalogType = product.catalogType || existingData?.catalogType || 'sale';

  const payload: Record<string, any> = {
    complexId: targetId,
    name: cleanName,
    categoryId: cleanCatId,
    categoryName: cleanCatName,
    purchasePrice,
    salePrice,
    stock: newStock,
    status,
    catalogType,
    batches,
    updatedAt: adapter.serverTimestamp(),
  };

  if (isNew) {
    payload.createdAt = adapter.serverTimestamp();
  }

  bumpCatalogsCacheEpoch(targetId, ['products']);
  await adapter.setProductDocMerge(prodId, payload);

  upsertProductInCache(targetId, {
    id: prodId,
    complexId: targetId,
    name: cleanName,
    categoryId: cleanCatId,
    categoryName: cleanCatName,
    purchasePrice,
    salePrice,
    stock: newStock,
    status,
    catalogType,
    batches,
    createdAt: isNew ? nowIso : existingData?.createdAt,
    updatedAt: nowIso,
  });

  const shouldLogInventoryMovement =
    (isNew && newStock > 0) || (!isNew && delta !== 0);
  if (shouldLogInventoryMovement && adapter.appendInventoryMovement) {
    const complexTz = await getComplexTz();
    const nowParts = adapter.getNowParts
      ? adapter.getNowParts(complexTz)
      : getComplexNowParts(complexTz);
    const dateStr = nowParts?.ymd || '';
    const hoursStr = nowParts?.hhmm || '';

    if (isNew && newStock > 0) {
      try {
        await adapter.appendInventoryMovement({
          productId: prodId,
          complexId: targetId,
          type: 'initial',
          typeLabel: 'Stock inicial',
          quantity: newStock,
          resultingStock: newStock,
          date: dateStr,
          time: hoursStr,
          actorName: 'Administrador',
          notes: 'Carga inicial de producto',
          createdAt: adapter.serverTimestamp(),
        });
      } catch (e) {
        console.warn('[Inventory] Error registrando stock inicial:', e);
      }
    } else if (!isNew && delta !== 0) {
      try {
        await adapter.appendInventoryMovement({
          productId: prodId,
          complexId: targetId,
          type: 'adjustment',
          typeLabel: 'Ajuste manual',
          quantity: delta,
          resultingStock: newStock,
          date: dateStr,
          time: hoursStr,
          actorName: 'Administrador',
          notes: 'Ajuste manual de inventario',
          createdAt: adapter.serverTimestamp(),
        });
      } catch (e) {
        console.warn('[Inventory] Error registrando ajuste manual:', e);
      }
    }
  }

  return prodId;
}

export async function adjustProductStockWithAdapter(
  params: {
    complexId: string;
    productId: string;
    delta: number;
    type: 'restock' | 'adjustment' | string;
    typeLabel: string;
    notes?: string;
    actorName?: string;
  },
  adapter: CatalogMutationAdapter
): Promise<number> {
  const targetId = assertValidCatalogComplexId(params.complexId, 'mutate_catalog');
  const cleanProdId = assertValidCatalogEntityId(params.productId, 'mutate_catalog', targetId);

  const prodData = await adapter.fetchProductDoc(cleanProdId);
  if (!prodData) {
    throw new Error('Producto no encontrado');
  }
  if (!isCatalogDocOwnedByComplex(prodData, targetId)) {
    throw new CatalogQueryError(
      `Acceso bloqueado: el producto "${cleanProdId}" pertenece a otro complejo y no a "${targetId}".`,
      {
        code: 'cross-complex-blocked',
        operation: 'mutate_catalog',
        complexId: targetId,
      }
    );
  }

  const currentStock = Number(prodData.stock || 0);
  let newStock = Math.max(0, currentStock + params.delta);
  let batches: ProductBatch[] = Array.isArray(prodData.batches)
    ? [...prodData.batches]
    : [];

  if (params.delta < 0) {
    const fifoResult = consumeProductBatchesFifo(
      prodData,
      cleanProdId,
      Math.abs(params.delta)
    );
    newStock = fifoResult.newStock;
    batches = fifoResult.updatedBatches;
  } else {
    if (batches.length === 0 && currentStock > 0) {
      batches.push({
        id: `batch_compat_${cleanProdId.slice(0, 8)}`,
        quantity: currentStock,
        initialQuantity: currentStock,
        unitCost: Number(prodData.purchasePrice || 0),
        purchasePlace: 'Inventario inicial',
        createdAt: prodData.createdAt || new Date().toISOString(),
      });
    }

    if (params.delta > 0) {
      batches.push({
        id: adapter.generateId ? adapter.generateId('batch') : fallbackGenerateId('batch'),
        quantity: params.delta,
        initialQuantity: params.delta,
        unitCost: Number(prodData.purchasePrice || 0),
        purchasePlace: 'Ajuste manual',
        createdAt: new Date().toISOString(),
      });
    }
  }

  bumpCatalogsCacheEpoch(targetId, ['products']);
  await adapter.updateProductFields(cleanProdId, {
    stock: newStock,
    batches,
    updatedAt: adapter.serverTimestamp(),
  });

  const patched = patchProductStockInCache(targetId, cleanProdId, {
    stock: newStock,
    batches,
  });
  if (!patched) {
    upsertProductInCache(targetId, {
      ...prodData,
      id: cleanProdId,
      complexId: targetId,
      stock: newStock,
      batches,
      updatedAt: new Date().toISOString(),
    });
  }

  if (adapter.appendInventoryMovement) {
    const complexTz = adapter.fetchComplexTimeZone
      ? await adapter.fetchComplexTimeZone(targetId)
      : await resolveComplexTimeZoneWithCache(targetId, { adapter: adapter.queryAdapter });
    const nowParts = adapter.getNowParts
      ? adapter.getNowParts(complexTz)
      : getComplexNowParts(complexTz);
    await adapter.appendInventoryMovement({
      productId: cleanProdId,
      complexId: targetId,
      type: params.type,
      typeLabel: params.typeLabel,
      quantity: params.delta,
      resultingStock: newStock,
      date: nowParts.ymd,
      time: nowParts.hhmm,
      actorName: params.actorName || 'Administrador',
      notes: params.notes || '',
      createdAt: adapter.serverTimestamp(),
    });
  }

  return newStock;
}

export async function deleteProductWithAdapter(
  productId: string,
  complexId: string,
  adapter: CatalogMutationAdapter
): Promise<void> {
  const targetId = assertValidCatalogComplexId(complexId, 'mutate_catalog');
  const cleanProdId = assertValidCatalogEntityId(productId, 'mutate_catalog', targetId);

  // Verificar pertenencia del producto antes de escanear historial o mutar
  await verifyOwnedProductOrThrow({
    complexId: targetId,
    productId: cleanProdId,
    adapter,
    requireExists: false,
  });

  // 1) Caché / EntityStore primero (0 lecturas)
  let hasSales = false;
  const cachedTxs = sharedEntityStore.listEntities<any>(targetId, 'transactions', undefined, {
    allowStale: true,
    touchAccess: false,
  });
  if (Array.isArray(cachedTxs) && cachedTxs.length > 0) {
    hasSales = cachedTxs.some(
      (tx: any) =>
        Array.isArray(tx.items) &&
        tx.items.some((it: any) => it.productId === cleanProdId || it.id === cleanProdId)
    );
  }

  if (!hasSales) {
    const cachedOps = sharedEntityStore.listEntities<any>(targetId, 'operations', undefined, {
      allowStale: true,
      touchAccess: false,
    });
    if (Array.isArray(cachedOps) && cachedOps.length > 0) {
      hasSales = cachedOps.some(
        (op: any) =>
          Array.isArray(op.items) &&
          op.items.some((it: any) => it.productId === cleanProdId || it.id === cleanProdId)
      );
    }
  }

  // 2) Consulta acotada de inventory_movements si no se detectó en memoria
  if (!hasSales && adapter.checkProductHasHistoricalSales) {
    hasSales = await adapter.checkProductHasHistoricalSales({
      complexId: targetId,
      productId: cleanProdId,
    });
  }

  bumpCatalogsCacheEpoch(targetId, ['products']);
  if (hasSales) {
    await adapter.updateProductFields(cleanProdId, {
      status: 'inactivo',
      updatedAt: adapter.serverTimestamp(),
    });
    patchProductStockInCache(targetId, cleanProdId, { status: 'inactivo' });
  } else {
    await adapter.deleteProductDoc(cleanProdId);
    deleteProductFromCache(targetId, cleanProdId);
  }
}

export { invalidateCatalogCache, mapRawDocToExpenseItem, resolveTemporalTimeZone };
