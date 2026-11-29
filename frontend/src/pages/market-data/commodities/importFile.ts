// Additive JSON import of commodity entities: an array (or one object) of
// entity bodies; a name that exists already is kept as it is.
import { unwrapResult } from '../../../lib/api/apiError';
import type { OrchestratorResult } from '../../../lib/api/types';

const SERVER_KEYS = ['id', 'created_at', 'updated_at', 'deleted_at', 'version'];

/** Drop server-managed keys from an exported row. */
export function stripServerKeys<T extends Record<string, unknown>>(row: T): T {
  const out: Record<string, unknown> = { ...row };
  for (const k of SERVER_KEYS) delete out[k];
  return out as T;
}

export async function importEntityFile(
  file: File,
  thing: string,
  existing: Array<{ name: string }>,
  create: (body: Record<string, unknown>) => Promise<OrchestratorResult<unknown>>,
): Promise<{ created: number; present: number }> {
  let data: unknown;
  try {
    data = JSON.parse(await file.text());
  } catch {
    throw new Error(`${file.name} is not valid JSON.`);
  }
  const items = (Array.isArray(data) ? data : [data]).filter(
    (x): x is Record<string, unknown> => !!x && typeof x === 'object' && typeof (x as { name?: unknown }).name === 'string',
  );
  if (items.length === 0) throw new Error(`${file.name} has no ${thing}s (objects with a "name").`);
  const names = new Set(existing.map(e => e.name.trim().toLowerCase()));
  let created = 0;
  let present = 0;
  for (const item of items) {
    const key = String(item.name).trim().toLowerCase();
    if (names.has(key)) {
      present += 1;
      continue;
    }
    unwrapResult(await create(stripServerKeys(item)));
    names.add(key);
    created += 1;
  }
  return { created, present };
}
