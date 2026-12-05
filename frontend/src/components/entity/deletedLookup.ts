import { getVersion, listVersions } from '../../lib/api/crud';
import type { DeletedEntityInfo } from './useEntityEditor';

function nameOf(payload: unknown): string | null {
  if (!payload || typeof payload !== 'object') return null;
  const name = (payload as Record<string, unknown>).name;
  return typeof name === 'string' && name.length > 0 ? name : null;
}

/**
 * `EntityAdapter.findDeleted` from the entity's history: the entity at `id`
 * is deleted when its newest version is a delete (a deleted row still lists
 * its history; an unknown id is a 404). The name comes from the delete
 * snapshot, else from the first version.
 */
export function deletedFromVersions(entityPath: string) {
  return async (id: string): Promise<DeletedEntityInfo | null> => {
    const res = await listVersions(entityPath, id);
    if (!res.ok) return null;
    const items = [...(res.data.items ?? [])].sort((a, b) => b.version_no - a.version_no);
    const newest = items[0];
    if (!newest || newest.change_type !== 'delete') return null;
    let name: string | null = null;
    const atDelete = await getVersion(entityPath, id, newest.version_no);
    if (atDelete.ok) name = nameOf(atDelete.data.payload);
    if (!name && items.length > 1) {
      const first = await getVersion(entityPath, id, items[items.length - 1].version_no);
      if (first.ok) name = nameOf(first.data.payload);
    }
    return { name: name ?? '', deletedAt: newest.changed_at ?? null };
  };
}
