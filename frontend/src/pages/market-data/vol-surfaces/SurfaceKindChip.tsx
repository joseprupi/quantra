import { surfaceFamily, surfaceTypeLabel, type VolSurfaceRow } from './volSurfaceRows';

/** Human label of a surface's kind, toned by family (swaption / equity). */
export default function SurfaceKindChip({ row }: { row: Pick<VolSurfaceRow, 'kind' | 'payload'> }) {
  const family = surfaceFamily(row);
  const tone =
    family === 'swaption'
      ? 'border-info-line bg-info-tint text-info'
      : family === 'equity'
        ? 'border-ok-line bg-ok-tint text-ok'
        : 'border-line bg-surface-sunken text-fg-secondary';
  return (
    <span className={`inline-flex whitespace-nowrap rounded-full border px-2 py-0.5 text-[11px] font-medium ${tone}`} data-testid="vs-kind-chip" title={row.kind}>
      {surfaceTypeLabel(row)}
    </span>
  );
}
