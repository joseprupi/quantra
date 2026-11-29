// The saved curves an option sheet references, by name with a link to the
// curve (`/curves/:id`); an id not among the caller's curves shows as such.
import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { ensureCurvesLoaded, getSavedCurves } from '../../../lib/storage/curves';
import type { Curve } from '../../../lib/types';

/** The saved curves by id (loaded once; empty until loaded). */
export function useCurvesById(): Map<string, Curve> | null {
  const [byId, setById] = useState<Map<string, Curve> | null>(null);
  useEffect(() => {
    let cancelled = false;
    void ensureCurvesLoaded()
      .then(() => {
        if (!cancelled) setById(new Map(getSavedCurves().map((c) => [c.id, c])));
      })
      .catch(() => {
        if (!cancelled) setById(new Map());
      });
    return () => {
      cancelled = true;
    };
  }, []);
  return byId;
}

export function CurveRefLink({
  id,
  curves,
  none = '—',
  testId,
}: {
  id: string | null | undefined;
  curves: Map<string, Curve> | null;
  /** Shown when the sheet references no curve. */
  none?: string;
  testId?: string;
}) {
  if (!id) return <span className="text-fg-muted" data-testid={testId}>{none}</span>;
  const curve = curves?.get(id);
  if (!curves) return <span className="font-mono text-fg-muted" data-testid={testId}>{id}</span>;
  if (!curve) return <span className="text-fg-muted" data-testid={testId}>{id} (not found)</span>;
  return (
    <Link
      to={`/curves/${encodeURIComponent(id)}`}
      className="text-accent hover:underline"
      onClick={(e) => e.stopPropagation()}
      title={`${curve.currency}${curve.reference_date ? ` · ${curve.reference_date}` : ''}`}
      data-testid={testId}
    >
      {curve.name}
    </Link>
  );
}
