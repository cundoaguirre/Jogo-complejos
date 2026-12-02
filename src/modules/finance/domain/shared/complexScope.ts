/**
 * Reglas puras de aislamiento/alcance por complejo para el módulo de Finanzas.
 *
 * Contratos:
 * - `matchesStrictComplexScope`: fuente única de verdad para consumidores de dominio
 *   consolidados (`summary.ts`, `reportMetrics.ts`, alineado con `financialMath.ts`).
 *   Normaliza con `trim().toLowerCase()` y excluye registros sin `complexId`
 *   cuando se consulta un subconjunto específico de complejos (`targetIds` no vacío).
 * - `matchesComplexScope`: tolerancia controlada para registros sin `complexId`
 *   mientras normaliza `trim().toLowerCase()` sobre `complexId`.
 */

export interface ComplexScopedDoc {
  complexId?: string | null;
}

/**
 * Normaliza una lista de identificadores de complejo mediante `trim().toLowerCase()`,
 * descartando entradas vacías.
 */
export function normalizeTargetComplexIds(
  targetIds: ReadonlyArray<string>
): Set<string> {
  const normalized = new Set<string>();
  for (const id of targetIds) {
    if (id === null || id === undefined) continue;
    const clean = String(id).trim().toLowerCase();
    if (clean) {
      normalized.add(clean);
    }
  }
  return normalized;
}

function toAllowedSet(
  targetIds: ReadonlyArray<string> | ReadonlySet<string>
): ReadonlySet<string> {
  return targetIds instanceof Set
    ? targetIds
    : normalizeTargetComplexIds(targetIds as ReadonlyArray<string>);
}

function extractNormalizedComplexId(doc: ComplexScopedDoc): string {
  return doc.complexId ? String(doc.complexId).trim().toLowerCase() : '';
}

/**
 * Aislamiento estricto multi-complejo (fuente única de verdad para resumen financiero
 * y métricas operativas). Si `targetIds` está vacío, conserva la política global (`true`).
 */
export function matchesStrictComplexScope(
  doc: ComplexScopedDoc,
  targetIds: ReadonlyArray<string> | ReadonlySet<string>
): boolean {
  const allowedIds = toAllowedSet(targetIds);
  if (allowedIds.size === 0) return true;
  const c1 = extractNormalizedComplexId(doc);
  return Boolean(c1 && allowedIds.has(c1));
}

/**
 * Alcance por complejo tolerante a registros sin `complexId` asignado.
 */
export function matchesComplexScope(
  doc: ComplexScopedDoc,
  targetIds: ReadonlyArray<string>
): boolean {
  const allowedIds = normalizeTargetComplexIds(targetIds);
  if (allowedIds.size === 0) return true;
  const c1 = extractNormalizedComplexId(doc);
  if (!c1) return true;
  return allowedIds.has(c1);
}
