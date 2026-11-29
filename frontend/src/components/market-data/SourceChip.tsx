import { providerLabel, isImported, isSyntheticLegacy } from '../../lib/provenance';

/**
 * Provenance chip for a market-data quote's `source` tag.
 *
 * Everything the platform serves is REAL public market data — Bank of England,
 * US Treasury, FRED and ECB — so all official feeds render identically (a green
 * dot + the publishing provider) to read as equally real. Two visually distinct
 * cases exist: user-supplied data (`manual`/`csv`) shows a neutral "Imported"
 * chip so it is clearly your own data, and leftover legacy `synthetic` rows
 * from older installs show an amber "Synthetic (legacy)" chip so they can
 * never pass for an official feed.
 */
export default function SourceChip({ source }: { source?: string | null }) {
  if (!source) return <span className="text-xs text-fg-disabled">—</span>;
  const label = providerLabel(source);
  if (isSyntheticLegacy(source)) {
    return (
      <span
        className="inline-flex px-2 py-0.5 text-xs font-medium rounded bg-warn-tint text-warn"
        title="Legacy synthetic demo data — not real market prices"
      >
        {label}
      </span>
    );
  }
  const imported = isImported(source);
  return (
    <span
      className={
        imported
          ? 'inline-flex px-2 py-0.5 text-xs font-medium rounded bg-surface-sunken text-fg-secondary'
          : 'inline-flex items-center gap-1 px-2 py-0.5 text-xs font-medium rounded border border-ok-line bg-ok-tint text-ok'
      }
      title={
        imported
          ? 'Imported by you — user-supplied data'
          : `Real public market data · ${label} · updated daily`
      }
    >
      {!imported && <span aria-hidden="true" className="text-ok">&#9679;</span>}
      {label}
    </span>
  );
}
