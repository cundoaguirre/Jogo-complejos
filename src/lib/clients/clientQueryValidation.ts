import { isSameComplex, isUserHiddenForComplex, normalizePhoneNumber } from '../crmActivityIndex';
import { resolveExplicitClientOriginComplexId } from '../../shared/data';
import {
  ClientQueryError,
  DEFAULT_CLIENT_PAGE_SIZE,
  MAX_CLIENT_PAGE_SIZE,
  type ClientPageCursor,
  type ClientQueryOperation,
  type ClientRawRecord,
} from './clientQueryTypes';

export function throwIfClientQueryAborted(
  signal: AbortSignal | undefined,
  operation: ClientQueryOperation,
  complexId?: string
): void {
  if (!signal?.aborted) return;
  throw new ClientQueryError('Consulta de clientes abortada.', {
    code: 'query-aborted',
    operation,
    complexId,
  });
}

export function assertValidClientComplexId(
  complexId: unknown,
  operation: ClientQueryOperation
): string {
  const clean = typeof complexId === 'string' ? complexId.trim() : '';
  if (!clean) {
    throw new ClientQueryError('Identificador de complejo inválido o vacío.', {
      code: 'invalid-complex-id',
      operation,
    });
  }
  return clean;
}

export function assertValidClientPageSize(
  pageSize: unknown,
  operation: ClientQueryOperation,
  complexId?: string
): number {
  if (pageSize === undefined || pageSize === null) {
    return DEFAULT_CLIENT_PAGE_SIZE;
  }
  const parsed = Number(pageSize);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > MAX_CLIENT_PAGE_SIZE) {
    throw new ClientQueryError(
      `Tamaño de página de clientes inválido (${String(pageSize)}). Debe ser un entero entre 1 y ${MAX_CLIENT_PAGE_SIZE}.`,
      {
        code: 'invalid-page-size',
        operation,
        complexId,
      }
    );
  }
  return parsed;
}

export function isSyntheticClientId(rawId: unknown): boolean {
  if (rawId === undefined || rawId === null) return true;
  const clean = String(rawId).trim();
  if (!clean || clean === '0' || clean === 'anon' || clean === 'null' || clean === 'undefined') {
    return true;
  }
  return (
    clean.startsWith('derived_') ||
    clean.startsWith('temp_') ||
    clean.startsWith('phone_')
  );
}

/**
 * Un documento `/users/{id}` solo pertenece al complejo `complexId` si acredita pertenencia
 * explícita y no conflictiva (`complexId`, o campos legacy explícitos y consistentes como
 * `complejoId` / `originComplexId` / `originComplejoId`). Un documento sin pertenencia
 * demostrable no se asume propiedad del complejo que lo consulta.
 */
export function isClientAccessibleToComplex(
  docData: Record<string, any> | null | undefined,
  complexId: string
): boolean {
  if (!docData || typeof docData !== 'object') return false;
  const cleanComplexId = String(complexId ?? '').trim();
  if (!cleanComplexId) return false;

  const docOrigin = resolveExplicitClientOriginComplexId(docData);
  return Boolean(docOrigin && isSameComplex(docOrigin, cleanComplexId));
}

export function isClientVisibleInComplex(
  docData: Record<string, any> | null | undefined,
  complexId: string
): boolean {
  if (!docData || !isClientAccessibleToComplex(docData, complexId)) return false;
  return !isUserHiddenForComplex(docData, complexId);
}

export function validateClientPageCursor(
  cursor: unknown,
  expectedComplexId: string,
  expectedIncludeHidden: boolean,
  operation: ClientQueryOperation
): ClientPageCursor | null {
  if (cursor === undefined || cursor === null) return null;
  if (typeof cursor !== 'object') {
    throw new ClientQueryError('Cursor de paginación de clientes inválido.', {
      code: 'invalid-cursor',
      operation,
      complexId: expectedComplexId,
    });
  }
  const candidate = cursor as Record<string, any>;
  if (
    candidate.version !== 1 ||
    String(candidate.complexId ?? '').trim() !== expectedComplexId ||
    Boolean(candidate.includeHidden) !== expectedIncludeHidden ||
    typeof candidate.lastReturnedId !== 'string' ||
    !candidate.lastReturnedId.trim() ||
    typeof candidate.lastDocId !== 'string' ||
    !candidate.lastDocId.trim()
  ) {
    throw new ClientQueryError(
      'El cursor no pertenece a esta consulta de clientes o está corrupto.',
      {
        code: 'invalid-cursor',
        operation,
        complexId: expectedComplexId,
      }
    );
  }
  return candidate as ClientPageCursor;
}

export function areClientCursorsEqual(
  a: ClientPageCursor | null | undefined,
  b: ClientPageCursor | null | undefined
): boolean {
  if (!a && !b) return true;
  if (!a || !b) return false;
  return (
    a.version === b.version &&
    a.complexId === b.complexId &&
    Boolean(a.includeHidden) === Boolean(b.includeHidden) &&
    a.lastReturnedId === b.lastReturnedId &&
    a.lastDocId === b.lastDocId
  );
}

export function buildPhoneQueryVariants(rawPhone?: string | null): {
  trimmed: string;
  normalized: string;
  variants: string[];
} {
  const trimmed = typeof rawPhone === 'string' ? rawPhone.trim() : '';
  const normalized = normalizePhoneNumber(trimmed);
  const candidates: string[] = [];
  const pushUnique = (val: string) => {
    const clean = val.trim();
    if (clean && !candidates.includes(clean)) {
      candidates.push(clean);
    }
  };

  if (trimmed) pushUnique(trimmed);
  if (normalized) {
    pushUnique(normalized);
    pushUnique(`+549${normalized}`);
    pushUnique(`549${normalized}`);
    pushUnique(`+54${normalized}`);
    pushUnique(`54${normalized}`);
  }

  return {
    trimmed,
    normalized,
    variants: candidates.slice(0, 6),
  };
}

export function compareDocIdsAsc(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

export function mergeSortedClientRecords(
  records: ReadonlyArray<ClientRawRecord>
): ClientRawRecord[] {
  const byId = new Map<string, ClientRawRecord>();
  for (const rec of records) {
    if (!rec?.id) continue;
    const id = String(rec.id).trim();
    if (!id) continue;
    if (!byId.has(id)) {
      byId.set(id, { ...rec, id });
    }
  }
  return Array.from(byId.values()).sort((a, b) => compareDocIdsAsc(String(a.id), String(b.id)));
}

export function toClientQueryError(
  err: unknown,
  operation: ClientQueryOperation,
  complexId?: string
): ClientQueryError {
  if (err instanceof ClientQueryError) {
    return err;
  }
  const codeRaw = String((err as any)?.code ?? '').toLowerCase();
  if (codeRaw.includes('permission-denied')) {
    return new ClientQueryError(
      (err as any)?.message || 'Permiso denegado al consultar clientes.',
      {
        code: 'permission-denied',
        operation,
        complexId,
        cause: err,
      }
    );
  }
  if (codeRaw.includes('not-found')) {
    return new ClientQueryError(
      (err as any)?.message || 'Cliente no encontrado.',
      {
        code: 'not-found',
        operation,
        complexId,
        cause: err,
      }
    );
  }
  return new ClientQueryError(
    err instanceof Error ? err.message : 'Error al consultar clientes en Firestore.',
    {
      code: 'firestore-error',
      operation,
      complexId,
      cause: err,
    }
  );
}
