/**
 * Server ids of the reference entities a trade references.
 *
 * The reference stores key credit curves, vol surfaces, swaption models and
 * indices by their business id (the name the user typed, also the row
 * `name`). The pricing API references them by row id, so a trade save maps
 * one to the other here, and an editor maps a saved reference back to the
 * business id its pickers use.
 */

import * as crud from '../../lib/api/crud';
import type { NamedCrudClient } from '../../lib/api/crud';

export type RefKind = 'credit_curve' | 'vol_surface' | 'swaption_model' | 'index';

const CLIENTS: Record<RefKind, { client: NamedCrudClient<any, any, any, any>; jsonKey: 'body' | 'payload' }> = {
  credit_curve: { client: crud.creditCurves, jsonKey: 'body' },
  vol_surface: { client: crud.volSurfaces, jsonKey: 'payload' },
  swaption_model: { client: crud.swaptionModels, jsonKey: 'payload' },
  index: { client: crud.indices, jsonKey: 'body' },
};

interface Row {
  id: string;
  name: string;
  body?: Record<string, unknown> | null;
  payload?: Record<string, unknown> | null;
}

async function listRows(kind: RefKind): Promise<Row[]> {
  const { client } = CLIENTS[kind];
  const rows: Row[] = [];
  for (let offset = 0; ; offset += 200) {
    const res = await client.list({ limit: 200, offset });
    if (!res.ok) throw new Error(res.envelope.error);
    const page = res.data as { items: Row[]; page: { has_more: boolean } };
    rows.push(...page.items);
    if (!page.page.has_more) break;
  }
  return rows;
}

function businessId(kind: RefKind, row: Row): string {
  const json = (row[CLIENTS[kind].jsonKey] ?? {}) as Record<string, unknown>;
  return typeof json.local_id === 'string' && json.local_id ? json.local_id : row.name;
}

/** Row id of the saved entity with this business id, or null. */
export async function rowIdOf(kind: RefKind, id: string | null | undefined): Promise<string | null> {
  if (!id) return null;
  const rows = await listRows(kind);
  return rows.find(r => businessId(kind, r) === id)?.id ?? null;
}

/** Business id of the saved entity with this row id, or null. */
export async function businessIdOf(kind: RefKind, rowId: string | null | undefined): Promise<string | null> {
  if (!rowId) return null;
  const rows = await listRows(kind);
  const row = rows.find(r => r.id === rowId);
  return row ? businessId(kind, row) : null;
}

/** The full saved row by row id (for a trade-owned row read back into the form). */
export async function getRow(kind: RefKind, rowId: string): Promise<Record<string, unknown> | null> {
  const res = await CLIENTS[kind].client.get(rowId);
  return res.ok ? (res.data as Record<string, unknown>) : null;
}
