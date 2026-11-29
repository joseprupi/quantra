import { useCallback, useEffect, useState } from 'react';
import { unwrapResult } from '../../lib/api/apiError';
import { buildBookTree, listBookTree, type BookNode } from '../../lib/api/portfolio';

/** The caller's book tree (`GET /v1/books?tree=true`); `nodes` is null while loading. */
export function useBookTree() {
  const [nodes, setNodes] = useState<BookNode[] | null>(null);
  const [error, setError] = useState<unknown>(null);
  const reload = useCallback(async () => {
    try {
      setNodes(buildBookTree(unwrapResult(await listBookTree())));
      setError(null);
    } catch (err) {
      setError(err);
      setNodes(prev => prev ?? []);
    }
  }, []);
  useEffect(() => {
    void reload();
  }, [reload]);
  return { nodes, error, reload };
}
